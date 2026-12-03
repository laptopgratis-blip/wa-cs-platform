// Kesehatan sesi Cloud API — satu pintu untuk menandai sesi ERROR saat Meta
// memutus akses, memberi tahu seller, dan memulihkannya kembali.
//
// Latar (kasus 2026-12-03): nomor seller terlepas dari Cloud API tapi hulao
// tetap menampilkan "Terhubung" dua hari; follow-up gagal senyap. Sumber
// deteksi: webhook account_update, error saat kirim, dan cek akses per jam
// (cron waba-token-refresh). Dua sumber terakhir tidak bergantung pada
// callback level-App Meta yang bisa salah arah.

import { prisma } from '@/lib/prisma'
import { type GraphResult, type MetaApiError, graphRequest } from './graph'

/**
 * Alasan ERROR (WhatsappSession.lastError, tampil di tooltip kartu sesi).
 * Nilainya juga penanda pemulihan: sesi hanya dipulihkan otomatis bila
 * alasannya sama persis, jadi ERROR karena sebab lain tidak ikut hidup.
 */
export const SESSION_ERROR = {
  ACCESS_LOST:
    'Hulao tidak bisa lagi mengakses nomor ini di Meta — cek status akun & tagihan di WhatsApp Manager, lalu hubungkan ulang nomor',
  OFFBOARDED:
    'Nomor terlepas dari Cloud API (biasanya karena ganti HP, instal ulang, atau daftar ulang di WhatsApp Business) — selesaikan pendaftaran di HP dengan opsi Cloud API tercentang; bila tidak pulih dalam beberapa menit, hubungkan ulang nomor',
  TOKEN_REJECTED:
    'Token Meta ditolak — hubungkan ulang nomor via Embedded Signup',
  TOKEN_EXPIRING:
    'Token Meta hampir kedaluwarsa & refresh gagal — hubungkan ulang via Embedded Signup',
  TOKEN_UNREADABLE: 'Token WABA tidak bisa didekripsi — hubungkan ulang nomor',
  PARTNER_REMOVED:
    'Akses hulao dicabut dari WhatsApp Business Account (partner removed) — hubungkan ulang',
  WABA_DISABLED: 'WhatsApp Business Account dinonaktifkan oleh Meta',
  WABA_RESTRICTED:
    'WhatsApp Business Account dibatasi Meta — cek WhatsApp Manager',
} as const

// Alasan yang pulih hanya karena Graph API bisa dibaca / token tersegarkan.
// Tidak boleh menimpa alasan lain: nomor OFFBOARDED tetap TERBACA walau tak
// bisa mengirim, jadi penimpaan akan menghidupkannya lagi secara palsu.
const WEAK_REASONS: ReadonlySet<string> = new Set([
  SESSION_ERROR.ACCESS_LOST,
  SESSION_ERROR.TOKEN_REJECTED,
  SESSION_ERROR.TOKEN_EXPIRING,
  SESSION_ERROR.TOKEN_UNREADABLE,
])

export const SESSION_ERROR_NOTIF_TYPE = 'WA_SESSION_ERROR'

const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000
const TOKEN_ERROR_CODE = 190
const INVALID_PARAMETER_CODE = 100
// Dok Meta: 133010 = nomor tidak terdaftar di Cloud API, 33 = nomor dihapus.
// Kode level akun/izin (131031, 131005, 10, 200) sengaja TIDAK di sini —
// bisa muncul pada nomor sehat.
const NUMBER_GONE_CODES: ReadonlySet<number> = new Set([133010, 33])
const OBJECT_MISSING_SUBCODE = 33
const OBJECT_MISSING_TEXT =
  /does not exist, cannot be loaded due to missing permissions/i

/** Potongan klien Prisma yang dipakai modul ini — `prisma` memenuhinya. */
export interface SessionHealthDb {
  whatsappSession: {
    updateMany(args: {
      where: {
        id?: string
        wabaId?: string
        provider: 'CLOUD_API'
        lastError?: { in: string[] }
        status: 'ERROR' | { notIn: Array<'ERROR' | 'DISCONNECTED'> }
      }
      data: { status: 'ERROR' | 'CONNECTED'; lastError: string | null }
    }): PromiseLike<{ count: number }>
    findUnique(args: {
      where: { id: string }
      select: { userId: true; displayName: true; phoneNumber: true }
    }): PromiseLike<{
      userId: string
      displayName: string | null
      phoneNumber: string | null
    } | null>
  }
  subscriptionNotification: {
    findFirst(args: {
      where: {
        userId: string
        type: string
        message: string
        createdAt: { gte: Date }
      }
      select: { id: true }
    }): PromiseLike<{ id: string } | null>
    create(args: {
      data: {
        userId: string
        type: string
        channel: string
        title: string
        message: string
        link: string
        sentAt: Date
      }
    }): PromiseLike<unknown>
  }
}

/**
 * Meta menyatakan nomor tidak ada / akses dicabut. Code 100 sendiri
 * generik (parameter salah), jadi wajib disertai subcode 33, atau teks khas
 * yang menyebut ID objek itu sendiri — bukan objek lain (mis. media).
 */
export function isAccessLostError(
  error: MetaApiError,
  objectId: string,
): boolean {
  if (error.code !== undefined && NUMBER_GONE_CODES.has(error.code)) return true
  if (error.code !== INVALID_PARAMETER_CODE) return false
  if (error.subcode === OBJECT_MISSING_SUBCODE) return true
  return (
    OBJECT_MISSING_TEXT.test(error.message) && error.message.includes(objectId)
  )
}

/**
 * Tandai sesi ERROR. Notifikasi bell hanya saat transisi ke ERROR (klaim
 * atomik) dan dedupe 24 jam. Sesi DISCONNECTED (sengaja diputus) dibiarkan.
 * NEVER throw — dipanggil dari jalur kirim, webhook, dan cron.
 */
export async function markSessionError(
  sessionId: string,
  reason: string,
  db: SessionHealthDb = prisma,
): Promise<void> {
  try {
    const data = { status: 'ERROR', lastError: reason } as const
    const transition = await db.whatsappSession.updateMany({
      where: {
        id: sessionId,
        provider: 'CLOUD_API',
        status: { notIn: ['ERROR', 'DISCONNECTED'] },
      },
      data,
    })
    if (transition.count === 0) {
      if (WEAK_REASONS.has(reason)) return
      await db.whatsappSession.updateMany({
        where: { id: sessionId, provider: 'CLOUD_API', status: 'ERROR' },
        data,
      })
      return
    }
    console.warn(`[waba/session-health] sesi ${sessionId} ERROR: ${reason}`)
    await notifySessionError(sessionId, reason, db)
  } catch (err) {
    console.error(
      `[waba/session-health] gagal menandai sesi ${sessionId}:`,
      err,
    )
  }
}

async function notifySessionError(
  sessionId: string,
  reason: string,
  db: SessionHealthDb,
): Promise<void> {
  const session = await db.whatsappSession.findUnique({
    where: { id: sessionId },
    select: { userId: true, displayName: true, phoneNumber: true },
  })
  if (!session) return
  const number = session.phoneNumber ? `+${session.phoneNumber}` : null
  const label = session.displayName ?? number ?? 'Cloud API'
  const message = `${number ? `Nomor ${number}: ` : ''}${reason}. Balasan, follow-up, dan broadcast dari nomor ini tertahan sampai terhubung lagi.`
  // Dedupe per ISI (memuat nomor + alasan), bukan judul: dua nomor bernama
  // sama, atau sebab baru pada nomor yang sama, tetap diberitahukan.
  const recent = await db.subscriptionNotification.findFirst({
    where: {
      userId: session.userId,
      type: SESSION_ERROR_NOTIF_TYPE,
      message,
      createdAt: { gte: new Date(Date.now() - DEDUPE_WINDOW_MS) },
    },
    select: { id: true },
  })
  if (recent) return
  await db.subscriptionNotification.create({
    data: {
      userId: session.userId,
      type: SESSION_ERROR_NOTIF_TYPE,
      channel: 'IN_APP',
      title: `Nomor WhatsApp terputus: ${label}`,
      message,
      link: '/whatsapp',
      sentAt: new Date(),
    },
  })
}

/** Pulihkan sesi yang ERROR karena salah satu `reasons` (sama persis). */
export async function recoverSessions(
  target: { id: string } | { wabaId: string },
  reasons: readonly string[],
  db: SessionHealthDb = prisma,
): Promise<number> {
  const { count } = await db.whatsappSession.updateMany({
    where: {
      ...target,
      provider: 'CLOUD_API',
      status: 'ERROR',
      lastError: { in: [...reasons] },
    },
    data: { status: 'CONNECTED', lastError: null },
  })
  return count
}

/** Alasan ERROR yang gugur bila nomor terbaca lagi dengan token tersimpan. */
export const READABLE_RECOVERS: readonly string[] = [
  SESSION_ERROR.ACCESS_LOST,
  SESSION_ERROR.TOKEN_REJECTED,
]

export type SessionAccess = 'OK' | 'RECOVERED' | 'LOST' | 'UNKNOWN'

type FetchPhone = (
  phoneNumberId: string,
  token: string,
) => Promise<GraphResult<{ id: string }>>

const fetchPhoneFromMeta: FetchPhone = (phoneNumberId, token) =>
  graphRequest<{ id: string }>(`/${phoneNumberId}?fields=id`, { token })

/**
 * Cek langsung ke Meta apakah nomor masih bisa DIBACA dengan token sesi.
 * Membuktikan akses & token, BUKAN kemampuan kirim: nomor coexistence yang
 * OFFBOARDED tetap terbaca, jadi alasan itu tidak dipulihkan di sini.
 * Gangguan jaringan / error lain → UNKNOWN tanpa mengubah status.
 */
export async function checkSessionAccess(
  session: { id: string; phoneNumberId: string; token: string },
  deps: { db?: SessionHealthDb; fetchPhone?: FetchPhone } = {},
): Promise<SessionAccess> {
  const db = deps.db ?? prisma
  const fetchPhone = deps.fetchPhone ?? fetchPhoneFromMeta
  const res = await fetchPhone(session.phoneNumberId, session.token)
  if (res.ok) {
    const recovered = await recoverSessions(
      { id: session.id },
      READABLE_RECOVERS,
      db,
    )
    return recovered > 0 ? 'RECOVERED' : 'OK'
  }
  if (res.error.code === TOKEN_ERROR_CODE) {
    await markSessionError(session.id, SESSION_ERROR.TOKEN_REJECTED, db)
    return 'LOST'
  }
  if (isAccessLostError(res.error, session.phoneNumberId)) {
    await markSessionError(session.id, SESSION_ERROR.ACCESS_LOST, db)
    return 'LOST'
  }
  return 'UNKNOWN'
}
