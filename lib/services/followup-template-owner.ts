// Template Meta hanya bisa dikirim dari nomor di WABA-nya sendiri. Bila nomor
// pemilik template sedang putus, nomor lain pasti ditolak "tertaut ke WABA
// lain" — alasan yang permanen & menyesatkan. Di sini kasus itu dikenali
// supaya follow-up DITUNDA sampai nomor pemiliknya terhubung lagi.

import { prisma } from '@/lib/prisma'
import { normalizeCsNumber } from '@/lib/services/orders/order-cs'
import type { SmartSendResult } from '@/lib/services/wa-send/smart-send'
import { SESSION_ERROR } from '@/lib/services/waba/session-health'

/** Potongan klien Prisma yang dipakai modul ini — `prisma` memenuhinya. */
export interface TemplateOwnerDb {
  whatsappSession: {
    findMany(args: {
      where: {
        userId: string
        wabaId: string
        provider: 'CLOUD_API'
        isActive: true
        status: { not: 'DISCONNECTED' }
      }
      select: { status: true; phoneNumber: true; lastError: true }
      orderBy: { updatedAt: 'desc' }
      take: number
    }): PromiseLike<
      Array<{
        status: string
        phoneNumber: string | null
        lastError: string | null
      }>
    >
  }
}

const MAX_SESSIONS_PER_WABA = 20

/** Semua nomor yang dicoba ditolak SEBELUM kirim karena tak punya template. */
export function rejectedOnlyForMissingTemplate(
  result: SmartSendResult,
): boolean {
  return (
    result.code === 'NO_TEMPLATE' &&
    result.permanent === true &&
    result.attempts
      .filter((a) => a.smartCode !== undefined)
      .every((a) => a.code === 'NO_TEMPLATE')
  )
}

/**
 * Nomor milik user di WABA template yang terputus TANPA sengaja (ERROR/PAUSED
 * dst). null = WABA itu tidak sedang "putus sementara":
 * - ada nomor lain di WABA itu yang terhubung, atau
 * - nomornya sengaja diputus seller (DISCONNECTED / akses hulao dicabut), atau
 * - nomor yang sama sudah terhubung di WABA lain (`connectedNumbers`) —
 *   seller pindah WABA, template harus dipilih ulang, bukan ditunggu.
 */
export async function loadOfflineTemplateOwner(
  input: {
    userId: string
    wabaId: string
    connectedNumbers: readonly (string | null)[]
  },
  db: TemplateOwnerDb = prisma,
): Promise<{ number: string | null } | null> {
  const { userId, wabaId, connectedNumbers } = input
  const sessions = await db.whatsappSession.findMany({
    where: {
      userId,
      wabaId,
      provider: 'CLOUD_API',
      isActive: true,
      status: { not: 'DISCONNECTED' },
    },
    select: { status: true, phoneNumber: true, lastError: true },
    orderBy: { updatedAt: 'desc' },
    take: MAX_SESSIONS_PER_WABA,
  })
  if (sessions.some((s) => s.status === 'CONNECTED')) return null
  const live = new Set(connectedNumbers.map(normalizeCsNumber))
  const offline = sessions
    .filter((s) => s.lastError !== SESSION_ERROR.PARTNER_REMOVED)
    .map((s) => normalizeCsNumber(s.phoneNumber))
    .filter((n) => n === null || !live.has(n))
  return offline.length > 0 ? { number: offline[0] } : null
}

/** Ubah kegagalan permanen jadi transien: tunggu nomor pemilik terhubung. */
export function templateOwnerOfflineFailure(input: {
  number: string | null
  templateName: string
  result: SmartSendResult
}): SmartSendResult {
  const who = input.number ? `Nomor +${input.number}` : 'Nomor WhatsApp'
  const detail =
    `${who} (pemilik Template Meta "${input.templateName}") belum terhubung. ` +
    'Hubungkan lagi nomor itu, atau pilih ulang Template Meta di pengaturan ' +
    'follow-up — dicoba lagi otomatis'
  // `error` ikut diganti: teks mentah per-sesi ("tertaut ke WABA lain")
  // bertentangan dengan alasan ini; rinciannya tetap ada di `attempts`.
  return {
    ...input.result,
    code: 'NO_SESSION',
    permanent: false,
    detail,
    error: detail,
  }
}
