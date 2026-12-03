// Alasan gagal gabungan smartSend — PURE. Memilih kode & penjelasan yang
// paling berguna untuk seller dari kegagalan semua nomor yang dicoba.

import type { SmartSendAttempt, SmartSendCode } from './smart-send'

// Prioritas kode gabungan: yang paling "actionable" untuk user.
const CODE_PRIORITY: readonly SmartSendCode[] = [
  'INSUFFICIENT_CREDIT',
  'NO_TEMPLATE',
  'MARKETING_OPT_OUT',
  'BLACKLISTED',
  'WINDOW_CLOSED',
  'META_ERROR',
  'BAILEYS_ERROR',
  'NO_SESSION',
]

const SEND_ERROR_CODES: ReadonlySet<SmartSendCode> = new Set<SmartSendCode>([
  'META_ERROR',
  'BAILEYS_ERROR',
])

/**
 * Nomor yang sejak awal tidak punya template ini (ditolak sebelum mengirim,
 * permanen). Beda dengan TEMPLATE_PARAM_MISMATCH dkk — di situ templatenya
 * ada dan Meta/payload yang menolak.
 */
function neverEligible(a: SmartSendAttempt): boolean {
  return a.code === 'NO_TEMPLATE' && a.permanent === true
}

/**
 * Kode + alasan penentu. Bila ada nomor yang SUNGGUH mencoba mengirim lalu
 * ditolak, nomor cadangan yang memang tak punya templatenya tidak boleh
 * menutupi alasan itu (kasus 2026-12-01: nomor utama ditolak Meta, seller
 * malah melihat "template tertaut ke WABA lain").
 */
export function decisiveFailure(attempts: readonly SmartSendAttempt[]): {
  code: SmartSendCode
  detail?: string
} {
  const realSendFailed = attempts.some(
    (a) => a.smartCode !== undefined && SEND_ERROR_CODES.has(a.smartCode),
  )
  const considered = realSendFailed
    ? attempts.filter((a) => !neverEligible(a))
    : attempts
  const code =
    CODE_PRIORITY.find((c) => considered.some((a) => a.smartCode === c)) ??
    'NO_SESSION'
  return { code, detail: considered.find((a) => a.smartCode === code)?.error }
}
