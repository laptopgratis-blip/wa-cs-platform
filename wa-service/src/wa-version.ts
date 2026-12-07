// Versi WhatsApp Web yang dipakai Baileys saat membuka koneksi.
//
// Kasus 2026-12-06: QR tidak pernah muncul karena WhatsApp menolak koneksi
// baru dengan close 405 ("Connection Failure"). Penyebabnya,
// fetchLatestBaileysVersion() TIDAK throw saat gagal: ia diam-diam
// mengembalikan versi bawaan Baileys (isLatest:false), dan versi bawaan rc13
// sudah ditolak WhatsApp. Hasil itu dulu di-cache 1 jam, jadi satu kali fetch
// gagal membuat semua pairing & reconnect selama sejam kena 405.
//
// Aturan di sini:
// - hanya versi hasil fetch yang sah (isLatest, tanpa error) yang dipakai;
// - sumber kedua: versi WA Web langsung dari web.whatsapp.com;
// - semua gagal → versi baik terakhir (walau kedaluwarsa), atau undefined =
//   pemanggil membiarkan Baileys memakai versi bawaannya;
// - kegagalan tidak di-cache lama: dicoba lagi setelah retryMs (fetch apa pun
//   paling sering sekali per retryMs, jadi ratusan sesi yang ditolak
//   bersamaan tidak memicu badai fetch);
// - TTL habis → versi lama langsung dipakai, pembaruan berjalan di latar
//   (connect tidak menunggu sumber yang lambat);
// - close 405 → invalidate(versiDipakai) mencatat versi itu DITOLAK dan memaksa
//   fetch ulang yang melewatinya. Perlu karena Baileys master bisa tertinggal:
//   GitHub terus memberi versi yang sama padahal WhatsApp sudah menolaknya.

import { fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from 'baileys'

export interface FetchedVersion {
  version: readonly number[]
  isLatest: boolean
  error?: unknown
}

export interface WaVersionSources {
  fetchBaileys: () => Promise<FetchedVersion>
  fetchWeb: () => Promise<FetchedVersion>
  now: () => number
}

export interface WaVersionOptions {
  /** Umur versi hasil fetch sebelum diambil ulang. */
  ttlMs: number
  /** Jeda minimal antar-fetch (setelah gagal, atau setelah invalidate). */
  retryMs: number
  /** Batas waktu satu sumber. */
  timeoutMs: number
}

export interface WaVersionProvider {
  /** Versi untuk makeWASocket; undefined = pakai versi bawaan Baileys. */
  get: () => Promise<WAVersion | undefined>
  /**
   * WhatsApp menolak koneksi (405) yang dibuka dengan `used` → versi itu
   * dilewati pada fetch berikutnya. Socket lama dengan versi yang sudah
   * diganti diabaikan.
   */
  invalidate: (used: WAVersion | undefined) => void
}

const DEFAULT_OPTIONS: WaVersionOptions = {
  ttlMs: 60 * 60 * 1000,
  retryMs: 60 * 1000,
  timeoutMs: 5000,
}

// Batas daftar versi yang ditolak (versi berganti jarang; ini pengaman memori).
const MAX_REJECTED = 20

const DEFAULT_SOURCES: WaVersionSources = {
  // fetchLatestBaileysVersion hanya meneruskan dispatcher/headers, jadi tidak
  // bisa dibatalkan; batas waktunya dari tryFetch.
  fetchBaileys: () => fetchLatestBaileysVersion(),
  fetchWeb: () => fetchLatestWaWebVersion({ signal: AbortSignal.timeout(DEFAULT_OPTIONS.timeoutMs) }),
  // Jam monoton: jam dinding yang mundur (sinkron NTP pasca-reboot) bisa
  // membekukan retry berjam-jam.
  now: () => performance.now(),
}

const keyOf = (v: WAVersion): string => v.join('.')

function isValidVersion(v: unknown): v is WAVersion {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => Number.isInteger(n) && n >= 0)
  )
}

/** Versi sah dari satu sumber, atau null (gagal / timeout / fallback bawaan). */
async function tryFetch(
  fetcher: () => Promise<FetchedVersion>,
  timeoutMs: number,
): Promise<WAVersion | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    const res = await Promise.race([fetcher(), timeout])
    if (!res || !res.isLatest || res.error || !isValidVersion(res.version)) return null
    return [res.version[0], res.version[1], res.version[2]]
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createWaVersionProvider(
  sources: WaVersionSources = DEFAULT_SOURCES,
  options: WaVersionOptions = DEFAULT_OPTIONS,
): WaVersionProvider {
  let good: { version: WAVersion; fetchedAt: number } | null = null
  let stale = false
  let lastAttemptAt = Number.NEGATIVE_INFINITY
  let inflight: Promise<WAVersion | undefined> | null = null
  const rejected = new Set<string>()

  async function candidate(fetcher: () => Promise<FetchedVersion>): Promise<WAVersion | null> {
    const v = await tryFetch(fetcher, options.timeoutMs)
    return v && !rejected.has(keyOf(v)) ? v : null
  }

  async function refresh(): Promise<WAVersion | undefined> {
    lastAttemptAt = sources.now()
    const fresh = (await candidate(sources.fetchBaileys)) ?? (await candidate(sources.fetchWeb))
    if (fresh) {
      if (!good || keyOf(good.version) !== keyOf(fresh)) {
        console.log(`[wa-version] versi WhatsApp Web: ${keyOf(fresh)}`)
      }
      good = { version: fresh, fetchedAt: sources.now() }
      stale = false
    } else {
      console.warn(
        `[wa-version] versi terbaru gagal diambil — ${good ? `tetap ${keyOf(good.version)}` : 'pakai versi bawaan Baileys'}`,
      )
    }
    return good?.version
  }

  function startRefresh(): Promise<WAVersion | undefined> {
    inflight ??= refresh().finally(() => {
      inflight = null
    })
    return inflight
  }

  return {
    get() {
      const now = sources.now()
      const canFetch = now - lastAttemptAt >= options.retryMs
      if (good && !stale) {
        if (now - good.fetchedAt >= options.ttlMs && canFetch) void startRefresh()
        return Promise.resolve(good.version)
      }
      if (inflight) return inflight
      if (!canFetch) return Promise.resolve(good?.version)
      return startRefresh()
    },
    invalidate(used) {
      if (good && used && keyOf(used) !== keyOf(good.version)) return
      if (used) {
        rejected.add(keyOf(used))
        if (rejected.size > MAX_REJECTED) {
          const oldest = rejected.values().next().value
          if (oldest !== undefined) rejected.delete(oldest)
        }
      }
      stale = true
    },
  }
}
