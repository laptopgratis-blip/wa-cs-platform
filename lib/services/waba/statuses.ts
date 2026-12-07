// Update status pesan outbound dari webhook `statuses` Cloud API.
// Guard progresi: SENT → DELIVERED → READ hanya naik (webhook bisa datang
// out-of-order / dobel); FAILED hanya dari status non-READ.
// Trek 2B: rekonsiliasi Kredit Pesan dari `pricing` (sebelum early-return
// `sent`), opt-out 131050, dan progres BroadcastRecipient.
// Kesehatan sesi: failed 131031 = akun dikunci Meta → sesi ERROR; pesan yang
// dikirim sesudahnya sampai ke customer → pulih (session-health.ts).

import type { MessageStatus } from '@prisma/client'
import { prisma } from '@/lib/prisma'

import { applyRecipientStatusByMessage } from '@/lib/services/broadcast/recipient-status'

import { recordFollowUpDeliveryFailure } from '@/lib/services/followup-delivery-failure'

import { emitWebhookEvent } from '@/lib/services/webhooks/dispatch'

import { markMarketingOptOut, reconcileFromStatus } from './billing-reconcile'
import { relayEmit } from './realtime'
import {
  SESSION_ERROR,
  deliveryHealthAction,
  markSessionError,
  recoverAfterDelivery,
} from './session-health'
import type { WabaChangeValue, WabaStatusUpdate } from './types'

// Status yang boleh ditimpa oleh status baru (rank lebih rendah saja).
const OVERWRITABLE: Record<string, MessageStatus[]> = {
  delivered: ['SENT'],
  read: ['SENT', 'DELIVERED'],
  // Pesan yang sudah READ tidak mungkin gagal — jangan diturunkan.
  failed: ['SENT', 'DELIVERED'],
}

const TARGET: Record<string, MessageStatus> = {
  delivered: 'DELIVERED',
  read: 'READ',
  failed: 'FAILED',
}

// Customer memilih berhenti menerima pesan marketing.
const MARKETING_OPT_OUT_ERROR = 131050

// Webhook `failed` bisa mendahului pengirim yang masih menulis externalMsgId
// & log SENT follow-up; beri jeda supaya koreksinya tidak meleset.
const FOLLOWUP_SETTLE_MS = 5_000

export async function handleStatuses(
  phoneNumberId: string,
  value: WabaChangeValue,
): Promise<void> {
  const session = await prisma.whatsappSession.findUnique({
    where: { phoneNumberId },
    select: {
      id: true,
      userId: true,
      status: true,
      lastError: true,
      updatedAt: true,
    },
  })
  if (!session) return

  for (const status of value.statuses ?? []) {
    try {
      await processOne(session, status)
    } catch (err) {
      console.error(`[waba/statuses] gagal proses wamid=${status.id}:`, err)
    }
  }
}

interface StatusSession {
  id: string
  userId: string
  status: string
  lastError: string | null
  updatedAt: Date
}

async function processOne(
  session: StatusSession,
  status: WabaStatusUpdate,
): Promise<void> {
  const kind = status.status ?? ''

  // Rekonsiliasi biaya DULU — `pricing` biasanya ikut di event `sent`.
  try {
    await reconcileFromStatus(status)
  } catch (err) {
    console.error(`[waba/statuses] rekonsiliasi kredit wamid=${status.id} gagal:`, err)
  }

  // 'sent' = status awal saat create Message — tidak ada transisi yang perlu.
  if (kind === 'sent' || !TARGET[kind]) return

  const updated = await prisma.message.updateMany({
    where: { externalMsgId: status.id, status: { in: OVERWRITABLE[kind] } },
    data: { status: TARGET[kind] },
  })

  // Webhook keluar seller — hanya saat ada transisi nyata (dedup webhook
  // Meta yang dobel/berulang sudah ditapis oleh guard progresi di atas).
  if (updated.count > 0) {
    emitWebhookEvent({
      userId: session.userId,
      type: 'message.status.updated',
      data: { externalMsgId: status.id, status: TARGET[kind], sessionId: session.id },
    })
  }

  const errInfo = status.errors?.[0]
  const msg =
    kind === 'failed' || updated.count > 0
      ? await prisma.message.findUnique({
          where: { externalMsgId: status.id },
          select: {
            id: true,
            broadcastRecipientId: true,
            createdAt: true,
            templateId: true,
            source: true,
          },
        })
      : null
  const health = deliveryHealthAction({
    kind,
    errorCode: errInfo?.code,
    message: msg,
    session,
  })
  if (kind === 'failed') {
    console.error(
      `[waba/statuses] pesan gagal wamid=${status.id} code=${errInfo?.code ?? '-'} ${errInfo?.title ?? ''} ${errInfo?.error_data?.details ?? ''}`,
    )
    // Antrian follow-up sudah terlanjur SENT → koreksi jadi FAILED + notifikasi.
    // Pesan broadcast dilewati. Message boleh tidak ada: follow-up free-text
    // tidak menyimpan Message di jalur ini.
    if (!msg?.broadcastRecipientId) {
      setTimeout(() => {
        recordFollowUpDeliveryFailure({
          userId: session.userId,
          externalMsgId: status.id,
          error: errInfo,
        }).catch((err) => console.error('[waba/statuses] koreksi follow-up gagal:', err))
      }, FOLLOWUP_SETTLE_MS)
    }
    if (health === 'MARK_LOCKED') {
      await markSessionError(session.id, SESSION_ERROR.WABA_LOCKED)
    }
    if (errInfo?.code === MARKETING_OPT_OUT_ERROR && status.recipient_id) {
      await markMarketingOptOut({
        userId: session.userId,
        phone: status.recipient_id,
        source: 'META_ERROR_131050',
        optOut: true,
        detail: errInfo.error_data?.details ?? errInfo.title ?? null,
      }).catch((err) => console.error('[waba/statuses] opt-out 131050 gagal:', err))
    }
    if (updated.count > 0) {
      // Payload FAILED-only — kontrak existing frontend (InboxStatusPayload).
      void relayEmit('inbox:status', {
        sessionId: session.id,
        externalMsgId: status.id,
        status: 'FAILED',
      })
    }
  }

  // Query pemulihan hanya untuk sesi yang memang sedang dikunci.
  if (health === 'RECOVER_LOCKED' && msg) {
    await recoverAfterDelivery(session.id, msg.createdAt)
  }

  // Progres BroadcastRecipient (delivered/read/failed) — hanya bila Message
  // ini bagian broadcast Cloud API (no-op untuk yang lain).
  if (updated.count > 0 && msg?.broadcastRecipientId) {
    await applyRecipientStatusByMessage(msg.id, kind as 'delivered' | 'read' | 'failed', {
      code: errInfo?.code,
      message: errInfo?.error_data?.details ?? errInfo?.title ?? errInfo?.message,
    })
  }
}
