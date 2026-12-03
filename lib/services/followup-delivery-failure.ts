// Follow-up yang DITERIMA Meta saat kirim tapi gagal diantar belakangan
// (webhook `statuses` = failed, mis. 131042 tagihan WABA belum lunas).
// Tanpa ini antrian tetap SENT dan seller mengira pesannya sampai.
// Tidak dikirim ulang otomatis: penyebabnya butuh tindakan seller, dan kirim
// ulang template = biaya baru.

import { prisma } from '@/lib/prisma'
import {
  type FollowUpFailureAlertInput,
  notifyFollowUpFailure,
} from '@/lib/services/followup-alert'
import type { FollowUpFailureScope } from '@/lib/services/followup-failure-policy'
import { TEMPLATE_SEND_ERROR_MAP } from '@/lib/services/waba/templates'
import type { WabaError } from '@/lib/services/waba/types'

const UNPAID_CODE = 131042
const MEDIA_HEADER_CODE = 131053
// Khusus satu pelanggan (nomor tak bisa dikirimi, batas frekuensi marketing,
// opt-out, window tutup) — bukan masalah nomor/template, tanpa notifikasi.
const CUSTOMER_CODES: ReadonlySet<number> = new Set([
  131026, 131047, 131049, 131050, 131056,
])

const FALLBACK_REASON = 'Meta gagal mengirim pesan'

function scopeOf(code: number | undefined): FollowUpFailureScope {
  if (code === undefined) return 'OTHER'
  if (code === UNPAID_CODE) return 'META_BILLING'
  if (code === MEDIA_HEADER_CODE) return 'TEMPLATE'
  return CUSTOMER_CODES.has(code) ? 'CUSTOMER' : 'OTHER'
}

/** Alasan ramah + lingkup notifikasi dari error webhook Meta. PURE. */
export function classifyDeliveryFailure(error: WabaError | undefined): {
  reason: string
  scope: FollowUpFailureScope
} {
  const code = error?.code
  const friendly =
    code === undefined ? undefined : TEMPLATE_SEND_ERROR_MAP[code]?.message
  const raw = error?.error_data?.details ?? error?.title ?? error?.message
  const text =
    friendly ?? (raw ? `${FALLBACK_REASON}: ${raw}` : FALLBACK_REASON)
  return {
    reason: code === undefined ? text : `${text} (code ${code})`,
    scope: scopeOf(code),
  }
}

interface QueueRow {
  id: string
  userId: string
  orderId: string | null
  liveLeadId: string | null
  templateId: string
  customerPhone: string
  resolvedMessage: string
  template: { name: string }
}

/** Potongan klien Prisma yang dipakai modul ini — `prisma` memenuhinya. */
export interface DeliveryFailureDb {
  followUpQueue: {
    findFirst(args: {
      where: { userId: string; status: 'SENT'; externalMsgId: string }
      select: {
        id: true
        userId: true
        orderId: true
        liveLeadId: true
        templateId: true
        customerPhone: true
        resolvedMessage: true
        template: { select: { name: true } }
      }
    }): PromiseLike<QueueRow | null>
    updateMany(args: {
      where: { id: string; status: 'SENT'; externalMsgId: string }
      data: { status: 'FAILED'; failedReason: string }
    }): PromiseLike<{ count: number }>
  }
  followUpLog: {
    updateMany(args: {
      where: {
        userId: string
        orderId: string | null
        queueId: string
        status: 'SENT'
      }
      data: { status: 'FAILED'; errorMessage: string }
    }): PromiseLike<{ count: number }>
    create(args: {
      data: {
        userId: string
        orderId: string | null
        liveLeadId: string | null
        templateId: string
        queueId: string
        customerPhone: string
        message: string
        status: 'FAILED'
        errorMessage: string
        source: 'AUTOMATIC'
      }
    }): PromiseLike<unknown>
  }
}

/**
 * Catat gagal antar untuk wamid follow-up. Idempoten: klaim atomik SENT →
 * FAILED, webhook dobel no-op. Return true bila antrian benar-benar diubah.
 * `userId` (pemilik sesi penerima webhook) ikut jadi filter — pengaman
 * kepemilikan sekaligus membuat query memakai index [userId, status].
 */
export async function recordFollowUpDeliveryFailure(
  input: {
    userId: string
    externalMsgId: string
    error: WabaError | undefined
  },
  deps: {
    db?: DeliveryFailureDb
    notify?: (input: FollowUpFailureAlertInput) => Promise<boolean>
  } = {},
): Promise<boolean> {
  const db: DeliveryFailureDb = deps.db ?? prisma
  const notify = deps.notify ?? notifyFollowUpFailure
  const { externalMsgId } = input

  const item = await db.followUpQueue.findFirst({
    where: { userId: input.userId, status: 'SENT', externalMsgId },
    select: {
      id: true,
      userId: true,
      orderId: true,
      liveLeadId: true,
      templateId: true,
      customerPhone: true,
      resolvedMessage: true,
      template: { select: { name: true } },
    },
  })
  if (!item) return false

  const { reason, scope } = classifyDeliveryFailure(input.error)
  const claim = await db.followUpQueue.updateMany({
    where: { id: item.id, status: 'SENT', externalMsgId },
    data: { status: 'FAILED', failedReason: reason },
  })
  if (claim.count === 0) return false

  // Log SENT yang sama dikoreksi (bukan ditambah) supaya riwayat pesanan
  // tidak menampilkan "terkirim" dan "gagal" untuk satu pesan.
  const log = await db.followUpLog.updateMany({
    // userId + orderId = kolom ber-index; queueId sendiri = full scan.
    where: {
      userId: item.userId,
      orderId: item.orderId,
      queueId: item.id,
      status: 'SENT',
    },
    data: { status: 'FAILED', errorMessage: reason },
  })
  if (log.count === 0) {
    await db.followUpLog.create({
      data: {
        userId: item.userId,
        orderId: item.orderId,
        liveLeadId: item.liveLeadId,
        templateId: item.templateId,
        queueId: item.id,
        customerPhone: item.customerPhone,
        message: item.resolvedMessage,
        status: 'FAILED',
        errorMessage: reason,
        source: 'AUTOMATIC',
      },
    })
  }

  await notify({
    userId: item.userId,
    followUpTemplateId: item.templateId,
    templateName: item.template.name,
    reason,
    scope,
  })
  return true
}
