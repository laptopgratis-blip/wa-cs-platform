// Webhook `account_update` (level WABA). Yang relevan untuk sesi:
//   PARTNER_REMOVED  — user memutus akses hulao (mis. dari WA Business App
//                      di HP pada mode coexistence, atau Business Settings)
//   DISABLED_UPDATE  — WABA dinonaktifkan / dipulihkan Meta (waba_ban_state)
//   ACCOUNT_RESTRICTION — pembatasan; hanya ERROR bila balasan ke customer
//                      ikut diblokir (sisanya nomor masih bisa melayani chat)
//   ACCOUNT_OFFBOARDED / ACCOUNT_RECONNECTED — coexistence: nomor terlepas
//                      dari Cloud API karena ganti HP / instal ulang / daftar
//                      ulang, lalu (bila opsi Cloud API tercentang) tersambung
//                      lagi otomatis dalam beberapa menit
// Sesi hulao ditandai ERROR + alasan supaya UI tidak menampilkan "Terhubung"
// palsu. Catatan: field ini TIDAK bisa di-override per-WABA — hanya sampai
// bila callback level-App Meta App menunjuk ke hulao. Jaring pengaman tanpa
// webhook: cek akses per jam di cron waba-token-refresh (session-health.ts).

import { prisma } from '@/lib/prisma'
import { SESSION_ERROR, markSessionError, recoverSessions } from './session-health'
import type { WabaAccountUpdateValue, WabaChangeValue } from './types'

export type AccountEventDecision =
  | { action: 'ERROR'; reason: string; coexistenceOnly: boolean }
  | { action: 'RECOVER'; reasons: readonly string[] }
  | { action: 'IGNORE' }

const DECISIONS: ReadonlyMap<string, AccountEventDecision> = new Map([
  [
    'PARTNER_REMOVED',
    {
      action: 'ERROR',
      reason: SESSION_ERROR.PARTNER_REMOVED,
      coexistenceOnly: false,
    },
  ],
  [
    'DISABLED_UPDATE',
    {
      action: 'ERROR',
      reason: SESSION_ERROR.WABA_DISABLED,
      coexistenceOnly: false,
    },
  ],
  [
    'ACCOUNT_RESTRICTION',
    {
      action: 'ERROR',
      reason: SESSION_ERROR.WABA_RESTRICTED,
      coexistenceOnly: false,
    },
  ],
  [
    'ACCOUNT_OFFBOARDED',
    { action: 'ERROR', reason: SESSION_ERROR.OFFBOARDED, coexistenceOnly: true },
  ],
  ['ACCOUNT_RECONNECTED', { action: 'RECOVER', reasons: [SESSION_ERROR.OFFBOARDED] }],
] satisfies Array<[string, AccountEventDecision]>)

const REPLIES_BLOCKED = 'RESTRICTED_CUSTOMER_INITIATED_MESSAGING'

/** Keputusan untuk satu event account_update. PURE. */
export function decideAccountEvent(event: string, value: WabaAccountUpdateValue = {}): AccountEventDecision {
  // State tak dikenal / kosong tetap jatuh ke ERROR di bawah — jangan
  // menyembunyikan penonaktifan yang nyata.
  const banState = value.ban_info?.waba_ban_state
  if (event === 'DISABLED_UPDATE' && banState === 'REINSTATE') {
    // Kunci 131031 = WABA dibatasi/dinonaktifkan karena kebijakan; bila masih
    // terkunci, kiriman berikutnya menandainya lagi.
    return {
      action: 'RECOVER',
      reasons: [SESSION_ERROR.WABA_DISABLED, SESSION_ERROR.WABA_LOCKED],
    }
  }
  if (event === 'DISABLED_UPDATE' && banState === 'SCHEDULE_FOR_DISABLE') return { action: 'IGNORE' }
  if (
    event === 'ACCOUNT_RESTRICTION' &&
    !value.restriction_info?.some((r) => r.restriction_type === REPLIES_BLOCKED)
  ) {
    return { action: 'IGNORE' }
  }
  return DECISIONS.get(event) ?? { action: 'IGNORE' }
}

/**
 * WABA yang dimaksud event. Pada PARTNER_* `entry.id` = portofolio bisnis
 * partner (hulao), WABA-nya di waba_info; event lain memakai entry.id. PURE.
 */
export function targetWabaId(entryId: string, value: WabaAccountUpdateValue): string {
  return value.waba_info?.waba_id ?? entryId
}

export async function handleAccountUpdate(entryId: string, change: WabaChangeValue): Promise<void> {
  const value = change as WabaAccountUpdateValue
  const { event } = value
  if (!event) return
  const wabaId = targetWabaId(entryId, value)
  const decision = decideAccountEvent(event, value)
  const detail = [
    value.ban_info?.waba_ban_state,
    ...(value.restriction_info ?? []).map((r) => r.restriction_type),
  ].filter(Boolean)
  console.log(
    `[waba/account-update] entry=${entryId} WABA ${wabaId} event=${event}` +
      `${detail.length > 0 ? ` [${detail.join(',')}]` : ''}${decision.action === 'IGNORE' ? ' (diabaikan)' : ''}`,
  )
  if (decision.action === 'IGNORE') return
  if (decision.action === 'RECOVER') {
    await recoverSessions({ wabaId }, decision.reasons)
    return
  }

  const sessions = await prisma.whatsappSession.findMany({
    where: {
      wabaId,
      provider: 'CLOUD_API',
      isActive: true,
      status: { not: 'DISCONNECTED' },
      ...(decision.coexistenceOnly ? { isCoexistence: true } : {}),
    },
    select: { id: true },
  })
  for (const s of sessions) await markSessionError(s.id, decision.reason)
}
