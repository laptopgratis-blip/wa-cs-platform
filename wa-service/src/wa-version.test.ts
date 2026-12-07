// Uji pemilih versi WhatsApp Web untuk Baileys. Jalankan: npm run test (wa-service).
// Kasus 2026-12-06: fetch versi gagal → Baileys diam-diam memakai versi
// bawaan yang ditolak WhatsApp (close 405) → QR tidak pernah muncul.
import assert from 'node:assert/strict'

import { createWaVersionProvider, type FetchedVersion, type WaVersionSources } from './wa-version.js'

type Version = [number, number, number]

const GOOD: Version = [2, 3000, 1057620564]
const WEB: Version = [2, 3000, 1057656196]
const OLD: Version = [2, 3000, 1035194821]

const ok = (version: Version): FetchedVersion => ({ version, isLatest: true })
// Perilaku asli Baileys saat gagal: TIDAK throw, mengembalikan versi bawaan.
const fallback = (): FetchedVersion => ({ version: OLD, isLatest: false, error: new Error('fetch failed') })
const never = (): Promise<FetchedVersion> => new Promise(() => {})

type Step = () => FetchedVersion | Promise<FetchedVersion>

interface Harness {
  sources: WaVersionSources
  calls: { baileys: number; web: number }
  advance: (ms: number) => void
}

function harness(baileys: Step[], web: Step[] = []): Harness {
  let clock = 1_000_000
  const calls = { baileys: 0, web: 0 }
  const pick = (list: Step[], i: number) => list[Math.min(i, list.length - 1)]
  return {
    calls,
    advance: (ms) => {
      clock += ms
    },
    sources: {
      fetchBaileys: async () => pick(baileys, calls.baileys++)?.() ?? fallback(),
      fetchWeb: async () => pick(web, calls.web++)?.() ?? fallback(),
      now: () => clock,
    },
  }
}

const OPTS = { ttlMs: 60 * 60_000, retryMs: 60_000, timeoutMs: 20 }
const TOTAL = 16

let passed = 0
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

// Biarkan refresh latar belakang selesai.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function main(): Promise<void> {
  // Promise yang menggantung membuat Node keluar diam-diam dengan kode 0;
  // anggap gagal sampai semua pemeriksaan benar-benar selesai.
  process.exitCode = 1
  console.log('wa-version: createWaVersionProvider')

  await check('versi Baileys dipakai & di-cache selama TTL', async () => {
    const h = harness([() => ok(GOOD)])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.deepEqual(await p.get(), GOOD)
    assert.deepEqual(await p.get(), GOOD)
    assert.equal(h.calls.baileys, 1)
  })

  await check('Baileys & WA Web sama-sama sukses → versi Baileys, WA Web tidak ditanya', async () => {
    const h = harness([() => ok(GOOD)], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.deepEqual(await p.get(), GOOD)
    assert.equal(h.calls.web, 0)
  })

  await check('TTL habis → versi lama langsung dipakai, pembaruan di latar', async () => {
    const h = harness([() => ok(GOOD), () => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    await p.get()
    h.advance(OPTS.ttlMs + 1)
    assert.deepEqual(await p.get(), GOOD)
    await settle()
    assert.deepEqual(await p.get(), WEB)
    assert.equal(h.calls.baileys, 2)
  })

  await check('pembaruan TTL dengan versi sama memperpanjang cache', async () => {
    const h = harness([() => ok(GOOD)])
    const p = createWaVersionProvider(h.sources, OPTS)
    await p.get()
    h.advance(OPTS.ttlMs + 1)
    await p.get()
    await settle()
    h.advance(OPTS.ttlMs / 2)
    await p.get()
    assert.equal(h.calls.baileys, 2)
  })

  await check('fetch Baileys jatuh ke versi bawaan (isLatest:false) → TIDAK dipakai, coba versi WA Web', async () => {
    const h = harness([fallback], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.deepEqual(await p.get(), WEB)
    assert.equal(h.calls.web, 1)
  })

  await check('fetch Baileys menggantung → timeout, lanjut ke WA Web', async () => {
    const h = harness([never], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.deepEqual(await p.get(), WEB)
  })

  await check('semua sumber gagal tanpa versi lama → undefined (pemanggil memakai bawaan Baileys)', async () => {
    const h = harness([fallback], [fallback])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.equal(await p.get(), undefined)
  })

  await check('semua sumber gagal → pakai versi baik terakhir walau kedaluwarsa', async () => {
    const h = harness([() => ok(GOOD), fallback], [fallback])
    const p = createWaVersionProvider(h.sources, OPTS)
    await p.get()
    h.advance(OPTS.ttlMs + 1)
    assert.deepEqual(await p.get(), GOOD)
    await settle()
    assert.deepEqual(await p.get(), GOOD)
  })

  await check('kegagalan TIDAK di-cache 1 jam: dicoba lagi setelah retryMs', async () => {
    const h = harness([fallback, () => ok(GOOD)], [fallback])
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.equal(await p.get(), undefined)
    assert.equal(await p.get(), undefined)
    assert.equal(h.calls.baileys, 1, 'tidak menghantam GitHub di tiap connect')
    h.advance(OPTS.retryMs + 1)
    assert.deepEqual(await p.get(), GOOD)
  })

  await check('connect bersamaan berbagi satu fetch', async () => {
    const h = harness([() => ok(GOOD)])
    const p = createWaVersionProvider(h.sources, OPTS)
    const all = await Promise.all(Array.from({ length: 20 }, () => p.get()))
    for (const v of all) assert.deepEqual(v, GOOD)
    assert.equal(h.calls.baileys, 1)
  })

  await check('versi Baileys ditolak 405 → fetch ulang melewati versi itu, ke WA Web', async () => {
    // Baileys master tertinggal: GitHub terus memberi versi yang ditolak.
    const h = harness([() => ok(GOOD)], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    const used = await p.get()
    h.advance(OPTS.retryMs + 1)
    p.invalidate(used)
    assert.deepEqual(await p.get(), WEB)
    assert.equal(h.calls.web, 1)
  })

  await check('badai 405 dari ratusan sesi → satu fetch ulang', async () => {
    const h = harness([() => ok(GOOD)], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    const used = await p.get()
    h.advance(OPTS.retryMs + 1)
    for (let i = 0; i < 200; i += 1) p.invalidate(used)
    await Promise.all(Array.from({ length: 50 }, () => p.get()))
    // Socket lama yang masih memakai versi ditolak tidak meracuni versi baru.
    p.invalidate(used)
    h.advance(OPTS.retryMs + 1)
    assert.deepEqual(await p.get(), WEB)
    assert.equal(h.calls.baileys + h.calls.web, 3)
  })

  await check('pulih dari 405 lalu cache kembali penuh (bukan tiap retryMs)', async () => {
    const h = harness([() => ok(GOOD)], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    p.invalidate(await p.get())
    h.advance(OPTS.retryMs + 1)
    await p.get()
    const calls = h.calls.baileys + h.calls.web
    h.advance(OPTS.retryMs + 1)
    await p.get()
    assert.equal(h.calls.baileys + h.calls.web, calls)
  })

  await check('dalam retryMs setelah fetch, 405 tetap pakai versi baik sampai jeda lewat', async () => {
    const h = harness([() => ok(GOOD)], [() => ok(WEB)])
    const p = createWaVersionProvider(h.sources, OPTS)
    p.invalidate(await p.get())
    assert.deepEqual(await p.get(), GOOD)
    h.advance(OPTS.retryMs + 1)
    assert.deepEqual(await p.get(), WEB)
  })

  await check('semua kandidat ditolak/gagal → tetap versi baik terakhir (405 tak selalu soal versi)', async () => {
    const h = harness([() => ok(GOOD)], [fallback])
    const p = createWaVersionProvider(h.sources, OPTS)
    p.invalidate(await p.get())
    h.advance(OPTS.retryMs + 1)
    assert.deepEqual(await p.get(), GOOD)
  })

  await check('sumber melempar error / versi rusak → diabaikan', async () => {
    const h = harness(
      [() => Promise.reject(new Error('boom')), () => ({ version: [2, 3000] as unknown as Version, isLatest: true })],
      [() => Promise.reject(new Error('boom'))],
    )
    const p = createWaVersionProvider(h.sources, OPTS)
    assert.equal(await p.get(), undefined)
    h.advance(OPTS.retryMs + 1)
    assert.equal(await p.get(), undefined)
  })

  assert.equal(passed, TOTAL, 'jumlah pemeriksaan berubah — perbarui TOTAL')
  process.exitCode = 0
  console.log(`wa-version: ${passed} tes lolos`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
