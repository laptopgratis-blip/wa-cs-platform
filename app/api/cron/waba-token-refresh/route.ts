// GET/POST /api/cron/waba-token-refresh?secret=...
// Pemeliharaan sesi Cloud API. Jadwal: TIAP JAM via cron-job.org.
//
// 1) Penjaga webhook (semua sesi cloud aktif): pastikan override_callback_uri
//    per-WABA masih menunjuk ke hulao. Platform lain di Meta App yang sama
//    (kirimchat: onboarding ulang / cron re-subscribe per jam dengan body
//    kosong) MENGHAPUS override kita diam-diam → pesan berhenti tanpa jejak.
// 2) Refresh token yang mendekati kedaluwarsa (long-lived ±60 hari): refresh
//    saat sisa < 14 hari; gagal & sisa < 3 hari → sesi ERROR actionable.
// 3) Polling status template (Trek 2B): WABA yang punya template PENDING/
//    IN_APPEAL > 10 menit atau lastSyncedAt > 6 jam → sync dari Meta. Jaring
//    pengaman bila webhook template (App-level) tidak sampai.
// 4) Cek akses nomor: tanya Meta apakah tiap nomor masih bisa diakses. Hilang
//    → sesi ERROR + notifikasi seller; kembali → dipulihkan. Jaring pengaman
//    bila webhook account_update (App-level) tidak sampai.
import { NextResponse } from 'next/server'

import { requireCronAuth } from '@/lib/cron-auth'
import { encrypt, decrypt } from '@/lib/crypto'
import { prisma } from '@/lib/prisma'
import { relinkForWaba } from '@/lib/services/followup-meta-relink'
import { refreshLongLivedToken } from '@/lib/services/waba/oauth'
import { ensureWebhookOverride } from '@/lib/services/waba/resources'
import {
  READABLE_RECOVERS,
  SESSION_ERROR,
  checkSessionAccess,
  markSessionError,
  recoverSessions,
} from '@/lib/services/waba/session-health'
import { syncTemplatesFromMeta } from '@/lib/services/waba/templates-sync'

const REFRESH_BEFORE_MS = 14 * 24 * 60 * 60 * 1000
const ERROR_BEFORE_MS = 3 * 24 * 60 * 60 * 1000
const TEMPLATE_PENDING_POLL_MS = 10 * 60 * 1000
const TEMPLATE_STALE_SYNC_MS = 6 * 60 * 60 * 1000
const TEMPLATE_SYNC_MAX_WABA = 20

/** WABA yang perlu disinkron status templatenya (lihat catatan 3). */
async function syncStaleTemplates(): Promise<{ wabas: number; ok: number; failed: number }> {
  const now = Date.now()
  const pendingSince = new Date(now - TEMPLATE_PENDING_POLL_MS)
  const staleSince = new Date(now - TEMPLATE_STALE_SYNC_MS)
  const rows = await prisma.wabaTemplate.findMany({
    where: {
      status: { notIn: ['DRAFT', 'DELETED'] },
      OR: [
        { status: { in: ['PENDING', 'IN_APPEAL'] }, updatedAt: { lte: pendingSince } },
        { lastSyncedAt: null },
        { lastSyncedAt: { lte: staleSince } },
      ],
    },
    select: { wabaId: true, userId: true },
    distinct: ['wabaId'],
    take: TEMPLATE_SYNC_MAX_WABA,
  })
  let ok = 0
  let failed = 0
  for (const r of rows) {
    const res = await syncTemplatesFromMeta({ wabaId: r.wabaId, userId: r.userId })
    if (res.ok) {
      ok += 1
      // Status template berubah (mis. PENDING → APPROVED) → relink follow-up
      // pemilik sesi WABA ini yang masih basi. Never-throw.
      await relinkForWaba(r.wabaId, 'cron waba-token-refresh')
    } else {
      failed += 1
      console.error(`[cron/waba] sync template WABA ${r.wabaId} gagal: ${res.error}`)
    }
  }
  return { wabas: rows.length, ok, failed }
}

/**
 * Cek akses tiap nomor (lihat catatan 4). Hanya sesi CONNECTED dan sesi ERROR
 * yang memang bisa dibuktikan pulih oleh cek ini (akses hilang, token
 * ditolak) — PAUSED / OFFBOARDED / ERROR sebab lain bukan urusannya.
 */
async function checkPhoneAccess(): Promise<{ checked: number; lost: number; recovered: number; unknown: number }> {
  const sessions = await prisma.whatsappSession.findMany({
    where: {
      provider: 'CLOUD_API',
      isActive: true,
      wabaTokenEnc: { not: null },
      phoneNumberId: { not: null },
      OR: [{ status: 'CONNECTED' }, { status: 'ERROR', lastError: { in: [...READABLE_RECOVERS] } }],
    },
    select: { id: true },
    take: 200,
  })
  let lost = 0
  let recovered = 0
  let unknown = 0
  for (const { id } of sessions) {
    try {
      // Token dibaca tepat sebelum cek: seller bisa menghubungkan ulang nomor
      // selagi loop berjalan — token lama akan salah menandai sesi barunya.
      const s = await prisma.whatsappSession.findUnique({
        where: { id },
        select: { phoneNumberId: true, wabaTokenEnc: true },
      })
      if (!s?.phoneNumberId || !s.wabaTokenEnc) continue
      const access = await checkSessionAccess({
        id,
        phoneNumberId: s.phoneNumberId,
        token: decrypt(s.wabaTokenEnc),
      })
      if (access === 'LOST') lost += 1
      else if (access === 'RECOVERED') recovered += 1
      else if (access === 'UNKNOWN') unknown += 1
    } catch (err) {
      unknown += 1
      console.error(`[cron/waba] cek akses nomor sesi ${id} gagal:`, err)
    }
  }
  return { checked: sessions.length, lost, recovered, unknown }
}

async function handle(req: Request) {
  const authErr = requireCronAuth(req)
  if (authErr) return authErr

  try {
    // ── 1) Penjaga webhook ──
    const active = await prisma.whatsappSession.findMany({
      where: {
        provider: 'CLOUD_API',
        isActive: true,
        wabaTokenEnc: { not: null },
        wabaId: { not: null },
        status: { not: 'DISCONNECTED' },
      },
      select: { id: true, wabaId: true, wabaTokenEnc: true },
      take: 200,
    })
    let webhookChecked = 0
    let webhookRepaired = 0
    let webhookFailed = 0
    const seenWaba = new Set<string>()
    for (const s of active) {
      const wabaId = s.wabaId as string
      if (seenWaba.has(wabaId)) continue // satu WABA cukup dicek sekali
      seenWaba.add(wabaId)
      let token: string
      try {
        token = decrypt(s.wabaTokenEnc as string)
      } catch {
        webhookFailed += 1
        continue
      }
      webhookChecked += 1
      const r = await ensureWebhookOverride(wabaId, token)
      if (!r.ok) {
        webhookFailed += 1
        console.error(`[cron/waba] webhook override WABA ${wabaId} gagal dipastikan: ${r.error}`)
      } else if (r.repaired) {
        webhookRepaired += 1
        console.warn(`[cron/waba] webhook override WABA ${wabaId} HILANG → dipasang ulang`)
      }
    }

    // ── 2) Refresh token ──
    const threshold = new Date(Date.now() + REFRESH_BEFORE_MS)
    const sessions = await prisma.whatsappSession.findMany({
      where: {
        provider: 'CLOUD_API',
        isActive: true,
        wabaTokenEnc: { not: null },
        // NULL = never-expire → tidak pernah jadi kandidat refresh.
        wabaTokenExpiresAt: { not: null, lte: threshold },
      },
      select: { id: true, wabaTokenEnc: true, wabaTokenExpiresAt: true },
      take: 50,
    })

    let refreshed = 0
    let failed = 0

    for (const session of sessions) {
      let currentToken: string
      try {
        currentToken = decrypt(session.wabaTokenEnc as string)
      } catch {
        failed += 1
        await markSessionError(session.id, SESSION_ERROR.TOKEN_UNREADABLE)
        continue
      }

      const result = await refreshLongLivedToken(currentToken)
      if (result.ok && result.accessToken) {
        refreshed += 1
        await prisma.whatsappSession.update({
          where: { id: session.id },
          data: {
            wabaTokenEnc: encrypt(result.accessToken),
            wabaTokenExpiresAt: result.expiresIn
              ? new Date(Date.now() + result.expiresIn * 1000)
              : null, // never-expire
          },
        })
        await recoverSessions({ id: session.id }, [SESSION_ERROR.TOKEN_EXPIRING, SESSION_ERROR.TOKEN_UNREADABLE])
      } else {
        failed += 1
        console.error(
          `[cron/waba-token-refresh] refresh gagal sesi ${session.id}: ${result.error}`,
        )
        const expiresAt = session.wabaTokenExpiresAt?.getTime() ?? 0
        if (expiresAt - Date.now() < ERROR_BEFORE_MS) {
          // Detail kegagalan (raw, sering Inggris) sudah di console.error
          // di atas — user cukup tahu aksinya.
          await markSessionError(session.id, SESSION_ERROR.TOKEN_EXPIRING)
        }
      }
    }

    // ── 3) Polling status template ──
    const templates = await syncStaleTemplates().catch((err) => {
      console.error('[cron/waba] polling template gagal:', err)
      return { wabas: 0, ok: 0, failed: 1 }
    })

    // ── 4) Cek akses nomor ──
    const access = await checkPhoneAccess().catch((err) => {
      console.error('[cron/waba] cek akses nomor gagal:', err)
      return { checked: 0, lost: 0, recovered: 0, unknown: 0 }
    })

    return NextResponse.json({
      success: true,
      data: {
        webhook: { checked: webhookChecked, repaired: webhookRepaired, failed: webhookFailed },
        token: { candidates: sessions.length, refreshed, failed },
        templates,
        access,
      },
    })
  } catch (err) {
    console.error('[cron/waba-token-refresh] gagal:', err)
    return NextResponse.json(
      { success: false, error: 'internal error' },
      { status: 500 },
    )
  }
}

export async function GET(req: Request) {
  return handle(req)
}
export async function POST(req: Request) {
  return handle(req)
}
