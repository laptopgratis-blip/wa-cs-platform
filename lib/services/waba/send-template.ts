// Kirim pesan TEMPLATE via Cloud API — satu-satunya jalur kirim template.
// Alur: assertCanSendCloud → (header media CDN Meta → media id) →
// buildSendComponents → Graph POST messages →
// error map (+ efek samping) → simpan Message (+ jejak billing) →
// chargeMessageCredit (reference wamid, idempoten) → relay realtime.
// Kontrak: NEVER throw.

import { prisma } from '@/lib/prisma'
import { saveMessage, isDuplicateExternalMessageError } from '@/lib/services/cs-pipeline/message-store'
import { chargeMessageCredit } from '@/lib/services/message-credits'

import { markMarketingOptOut } from './billing-reconcile'
import { assertCanSendCloud, type CloudComplianceCode } from './compliance'
import { getWabaCredentialsBySession } from './credentials'
import { graphRequest } from './graph'
import { headerMediaFailureSendCode, mediaKindForHeader } from './header-media'
import { resolveTemplateHeaderMedia } from './header-media-resolver'
import { relayEmit } from './realtime'
import { SESSION_ERROR, isAccessLostError, markSessionError } from './session-health'
import {
  buildSendComponents,
  hasExplicitHeaderMedia,
  renderTemplateText,
  TemplateParamError,
  type TemplateSendParams,
} from './template-payload'
import { TEMPLATE_SEND_ERROR_MAP } from './templates'
import { syncTemplatesFromMeta } from './templates-sync'

export type TemplateSendPurpose = 'CS' | 'BROADCAST' | 'FOLLOWUP' | 'OTP' | 'NOTIF' | 'TEST' | 'HANDOFF' | 'LMS'

export type CloudTemplateSendCode =
  | CloudComplianceCode
  | 'META_ERROR'
  | 'RATE_LIMIT'
  | 'TEMPLATE_PARAM_MISMATCH'
  /** Media header gagal disiapkan karena gangguan sementara — boleh dicoba lagi. */
  | 'HEADER_MEDIA_TEMPORARY'
  | 'TOKEN_INVALID'
  | 'PAYMENT_REQUIRED'

export interface SendCloudTemplateInput {
  sessionId: string
  to: string
  templateId: string
  params: TemplateSendParams
  purpose: TemplateSendPurpose
  /** Message.source: 'TEMPLATE' | 'BROADCAST' | 'FOLLOWUP' | 'SYSTEM' | 'WEB_DASHBOARD' */
  source: string
  contactId?: string
  broadcastRecipientId?: string
  pushName?: string | null
}

export interface SendCloudTemplateResult {
  success: boolean
  data?: {
    sessionId: string
    phoneNumber: string
    messageId: string | null // wamid
    messageDbId: string | null
    contactId: string | null
    chargedRp: number
    category: string
  }
  error?: string
  code?: CloudTemplateSendCode
}

interface CloudMessagesResponse {
  messages?: { id: string; message_status?: string }[]
}

// Purpose yang tampil di inbox realtime (pesan CS langsung ke kontak).
const REALTIME_PURPOSES: TemplateSendPurpose[] = ['CS', 'TEST']

export async function sendCloudTemplate(input: SendCloudTemplateInput): Promise<SendCloudTemplateResult> {
  try {
    const check = await assertCanSendCloud({
      sessionId: input.sessionId,
      to: input.to,
      intent: { kind: 'template', templateId: input.templateId },
    })
    if (!check.ok) return { success: false, error: check.message, code: check.code }
    const { session, template, to, expectedChargeRp, creditUserId } = check
    if (!template) return { success: false, error: 'Template tidak ditemukan', code: 'TEMPLATE_NOT_APPROVED' }

    const credRes = await getWabaCredentialsBySession(session.id)
    if (!credRes.ok) return { success: false, error: credRes.error, code: 'SESSION_UNAVAILABLE' }

    // Header media yang URL-nya CDN Meta (hasil sync) DITOLAK pengunduh Meta
    // (131053) → ubah jadi media id SEBELUM kirim. Gagal → berhenti di sini
    // (tanpa wamid, tanpa charge). Gagal permanen → PARAM_MISMATCH (broadcast
    // di-PAUSE, follow-up final); gangguan sementara (timeout/5xx Meta) →
    // HEADER_MEDIA_TEMPORARY (broadcast di-PAUSE, follow-up di-retry).
    let params = input.params
    if (mediaKindForHeader(template.headerType) && !hasExplicitHeaderMedia(input.params.header)) {
      const media = await resolveTemplateHeaderMedia({
        template,
        phoneNumberId: session.phoneNumberId,
        token: credRes.creds.token,
      })
      if (!media.ok) {
        // Upload ditolak karena token mati / nomor putus → tangani seperti
        // kirim pesan (sesi ERROR), jangan menyalahkan media template.
        const up = media.uploadError
        const accessLost = up ? isAccessLostError(up, session.phoneNumberId) : false
        if (up && (accessLost || up.code === 190 || up.httpStatus === 401)) {
          return handleMetaError({
            code: up.code,
            httpStatus: up.httpStatus,
            message: up.message,
            accessLost,
            sessionId: session.id,
            userId: session.userId,
            wabaId: session.wabaId,
            templateId: template.id,
            to,
          })
        }
        return { success: false, error: media.error, code: headerMediaFailureSendCode(media.transient) }
      }
      if (media.header) params = { ...input.params, header: media.header }
    }

    let components: unknown[]
    try {
      components = buildSendComponents(template, params)
    } catch (err) {
      if (err instanceof TemplateParamError) {
        return { success: false, error: err.message, code: 'TEMPLATE_PARAM_MISMATCH' }
      }
      throw err
    }

    const res = await graphRequest<CloudMessagesResponse>(`/${session.phoneNumberId}/messages`, {
      method: 'POST',
      token: credRes.creds.token,
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: template.name,
          language: { code: template.language },
          ...(components.length > 0 ? { components } : {}),
        },
      },
    })

    if (!res.ok) {
      return handleMetaError({
        code: res.error.code,
        httpStatus: res.error.httpStatus,
        message: res.error.message,
        accessLost: isAccessLostError(res.error, session.phoneNumberId),
        sessionId: session.id,
        userId: session.userId,
        wabaId: session.wabaId,
        templateId: template.id,
        to,
      })
    }

    const wamid = res.data.messages?.[0]?.id ?? null
    const content = renderTemplateText(template, input.params)
    const category = template.category

    // Simpan Message (+ jejak billing). Kontak dibuat bila belum ada.
    let messageDbId: string | null = null
    let contactId: string | null = input.contactId ?? null
    try {
      const saved = await saveMessage({
        sessionId: session.id,
        phoneNumber: to,
        pushName: input.pushName ?? null,
        content,
        role: 'AGENT',
        source: input.source,
        externalMsgId: wamid,
        status: 'SENT',
        billing: {
          templateId: template.id,
          creditUserId,
          // Tanpa penagih (billing Kredit Pesan nonaktif / sesi admin) → 0,
          // supaya /api/v1/messages/{id}/status tidak melaporkan biaya palsu.
          creditChargedRp: creditUserId ? expectedChargeRp : 0,
          pricingCategory: category.toLowerCase(),
          broadcastRecipientId: input.broadcastRecipientId ?? null,
        },
        // OTP/notif platform dari sesi admin: jangan REPIN kontak user lain.
        skipRepin: session.ownerRole === 'ADMIN' && input.purpose !== 'CS',
      })
      if (saved) {
        messageDbId = saved.messageId
        contactId = saved.contactId
      }
    } catch (err) {
      if (isDuplicateExternalMessageError(err) && wamid) {
        const existing = await prisma.message.findUnique({
          where: { externalMsgId: wamid },
          select: { id: true, contactId: true },
        })
        messageDbId = existing?.id ?? null
        contactId = existing?.contactId ?? contactId
      } else {
        // Pesan SUDAH terkirim — jangan laporkan gagal; catat saja.
        console.error('[waba/send-template] simpan Message gagal (pesan sudah terkirim):', err)
      }
    }

    // Potong kredit SETELAH Meta menerima (idempoten by wamid).
    let chargedRp = 0
    if (creditUserId && expectedChargeRp > 0 && wamid) {
      const ch = await chargeMessageCredit({
        userId: creditUserId,
        amountRp: expectedChargeRp,
        category,
        reference: wamid,
        messageId: messageDbId,
        description: `Template ${template.name} (${input.purpose.toLowerCase()})`,
      })
      if (ch.ok) {
        chargedRp = expectedChargeRp
      } else {
        console.error('[waba/send-template] charge kredit gagal:', ch.error)
        // Ledger tidak terpotong → nolkan jejak di Message supaya rekonsiliasi/
        // refund tidak mengkredit uang yang tidak pernah dipotong.
        if (messageDbId) {
          await prisma.message
            .updateMany({ where: { id: messageDbId }, data: { creditChargedRp: 0 } })
            .catch(() => undefined)
        }
      }
    }

    if (REALTIME_PURPOSES.includes(input.purpose) && contactId) {
      void relayEmit('inbox:message', {
        sessionId: session.id,
        contactId,
        phoneNumber: to,
        name: input.pushName ?? null,
        message: {
          id: messageDbId,
          content,
          role: 'AGENT',
          status: 'SENT',
          source: input.source,
          createdAt: new Date().toISOString(),
        },
      })
    }

    return {
      success: true,
      data: {
        sessionId: session.id,
        phoneNumber: to,
        messageId: wamid,
        messageDbId,
        contactId,
        chargedRp,
        category,
      },
    }
  } catch (err) {
    console.error('[waba/send-template] gagal:', err)
    return { success: false, error: `Gagal kirim template: ${(err as Error).message}`, code: 'META_ERROR' }
  }
}

async function handleMetaError(ctx: {
  code?: number
  httpStatus?: number
  message: string
  accessLost: boolean
  sessionId: string
  userId: string
  wabaId: string
  templateId: string
  to: string
}): Promise<SendCloudTemplateResult> {
  const mapped = ctx.code !== undefined ? TEMPLATE_SEND_ERROR_MAP[ctx.code] : undefined
  const suffix = ctx.code ? ` (code ${ctx.code})` : ''

  if ((ctx.code !== undefined && ctx.code === 190) || ctx.httpStatus === 401) {
    // lastError tampil di tooltip kartu sesi — copy ramah; raw Meta ke log.
    console.error(`[waba/send-template] token ditolak sesi ${ctx.sessionId}: ${ctx.message}`)
    await markSessionError(ctx.sessionId, SESSION_ERROR.TOKEN_REJECTED)
    return { success: false, error: SESSION_ERROR.TOKEN_REJECTED, code: 'TOKEN_INVALID' }
  }
  if (ctx.accessLost) {
    console.error(`[waba/send-template] akses nomor hilang sesi ${ctx.sessionId}: ${ctx.message}`)
    await markSessionError(ctx.sessionId, SESSION_ERROR.ACCESS_LOST)
    return { success: false, error: SESSION_ERROR.ACCESS_LOST, code: 'SESSION_UNAVAILABLE' }
  }
  // 131031 pada template sengaja TIDAK meng-ERROR-kan sesi: bisa pembatasan
  // parsial (inisiasi bisnis saja) — lihat deliveryHealthAction.
  if (ctx.code === 132015) {
    await prisma.wabaTemplate
      .update({ where: { id: ctx.templateId }, data: { status: 'PAUSED' } })
      .catch(() => undefined)
  } else if (ctx.code === 132001 || ctx.code === 132016) {
    // Status lokal basi → sinkron di latar belakang.
    void syncTemplatesFromMeta({ wabaId: ctx.wabaId, userId: ctx.userId })
  } else if (ctx.code === 131050) {
    await markMarketingOptOut({
      userId: ctx.userId,
      phone: ctx.to,
      source: 'META_ERROR_131050',
      optOut: true,
      detail: ctx.message,
    }).catch(() => undefined)
  }

  if (mapped) {
    return { success: false, error: `${mapped.message}${suffix}`, code: mapped.code }
  }
  console.error(`[waba/send-template] ditolak sesi ${ctx.sessionId} code=${ctx.code ?? '-'}: ${ctx.message}`)
  return { success: false, error: `Meta menolak pesan: ${ctx.message}${suffix}`, code: 'META_ERROR' }
}
