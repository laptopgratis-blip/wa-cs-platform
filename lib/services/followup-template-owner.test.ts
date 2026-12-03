// Uji "nomor pemilik Template Meta sedang putus": follow-up ditunda, bukan
// gagal permanen dengan alasan "template tertaut ke WABA lain". `npm test`.
import assert from 'node:assert/strict'

import { decideFollowUpFailure } from './followup-failure-policy'
import {
  type TemplateOwnerDb,
  loadOfflineTemplateOwner,
  rejectedOnlyForMissingTemplate,
  templateOwnerOfflineFailure,
} from './followup-template-owner'
import type { SmartSendAttempt, SmartSendResult } from './wa-send/smart-send'
import { SESSION_ERROR } from './waba/session-health'

let passed = 0
async function check(
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

const wheres: unknown[] = []
const dbWith = (
  rows: Array<{
    status: string
    phoneNumber: string | null
    lastError?: string | null
  }>,
): TemplateOwnerDb => ({
  whatsappSession: {
    async findMany({ where }) {
      wheres.push(where)
      assert.equal(where.wabaId, 'w1')
      return rows
        .filter((r) => r.status !== where.status.not)
        .map((r) => ({ lastError: null, ...r }))
    },
  },
})
const owner = { userId: 'u1', wabaId: 'w1', connectedNumbers: ['628999000111'] }

const noTemplate: SmartSendAttempt = {
  sessionId: 'adira',
  via: 'CLOUD_TEMPLATE',
  error: 'tertaut ke WABA lain',
  code: 'NO_TEMPLATE',
  smartCode: 'NO_TEMPLATE',
  permanent: true,
}
const result = (o: Partial<SmartSendResult> = {}): SmartSendResult => ({
  success: false,
  code: 'NO_TEMPLATE',
  permanent: true,
  error: 'gabungan',
  attempts: [noTemplate],
  ...o,
})

async function main() {
  console.log('followup-template-owner')

  await check('pemilik WABA template putus → kembalikan nomornya', async () => {
    const r = await loadOfflineTemplateOwner(
      owner,
      dbWith([{ status: 'ERROR', phoneNumber: '6285173055884' }]),
    )
    assert.deepEqual(r, { number: '6285173055884' })
  })
  await check(
    'ada nomor lain CONNECTED di WABA itu → bukan masalah putus',
    async () => {
      const r = await loadOfflineTemplateOwner(
        owner,
        dbWith([
          { status: 'ERROR', phoneNumber: '1' },
          { status: 'CONNECTED', phoneNumber: '2' },
        ]),
      )
      assert.equal(r, null)
    },
  )
  await check(
    'WABA tak punya nomor terdaftar lagi → null (memang harus relink)',
    async () => {
      assert.equal(await loadOfflineTemplateOwner(owner, dbWith([])), null)
    },
  )

  await check(
    'nomor sengaja diputus seller → null (gagal cepat, pilih ulang template)',
    async () => {
      const r = await loadOfflineTemplateOwner(
        owner,
        dbWith([{ status: 'DISCONNECTED', phoneNumber: '6285124988815' }]),
      )
      assert.equal(r, null)
    },
  )
  await check(
    'nomor yang sama sudah terhubung di WABA lain → null (pindah WABA)',
    async () => {
      const r = await loadOfflineTemplateOwner(
        { ...owner, connectedNumbers: [null, '+6285173055884'] },
        dbWith([{ status: 'ERROR', phoneNumber: '6285173055884' }]),
      )
      assert.equal(r, null)
    },
  )
  await check(
    'campuran nomor pindah & benar-benar putus → yang putus',
    async () => {
      const r = await loadOfflineTemplateOwner(
        { ...owner, connectedNumbers: ['6285173055884'] },
        dbWith([
          { status: 'ERROR', phoneNumber: '6285173055884' },
          { status: 'ERROR', phoneNumber: '6285124988815' },
        ]),
      )
      assert.deepEqual(r, { number: '6285124988815' })
    },
  )
  await check(
    'akses hulao dicabut seller (PARTNER_REMOVED) → null (gagal cepat)',
    async () => {
      const r = await loadOfflineTemplateOwner(
        owner,
        dbWith([
          {
            status: 'ERROR',
            phoneNumber: '6285173055884',
            lastError: SESSION_ERROR.PARTNER_REMOVED,
          },
        ]),
      )
      assert.equal(r, null)
    },
  )
  await check('connectedNumbers tidak bocor ke where Prisma', () => {
    assert.ok(wheres.length > 0)
    for (const w of wheres) {
      assert.deepEqual(Object.keys(w as object).sort(), [
        'isActive',
        'provider',
        'status',
        'userId',
        'wabaId',
      ])
    }
  })

  await check(
    'hanya berlaku bila SEMUA nomor ditolak karena tak punya template',
    () => {
      assert.equal(rejectedOnlyForMissingTemplate(result()), true)
      assert.equal(
        rejectedOnlyForMissingTemplate(result({ permanent: false })),
        false,
      )
      assert.equal(
        rejectedOnlyForMissingTemplate(result({ code: 'META_ERROR' })),
        false,
      )
      assert.equal(
        rejectedOnlyForMissingTemplate(
          result({
            attempts: [{ ...noTemplate, code: 'TEMPLATE_PARAM_MISMATCH' }],
          }),
        ),
        false,
      )
    },
  )

  await check(
    'cron menunda 30 menit; habis → menyalahkan nomor, bukan template',
    () => {
      const f = templateOwnerOfflineFailure({
        number: '6285173055884',
        templateName: 'welcomekelasprodusen',
        result: result(),
      })
      const retry = decideFollowUpFailure({ ...f, retryCount: 0 })
      assert.equal(retry.action, 'RETRY')
      const final = decideFollowUpFailure({ ...f, retryCount: 12 })
      assert.equal(final.action, 'FAIL_FINAL')
      assert.equal(final.action === 'FAIL_FINAL' && final.scope, 'SENDER')
      assert.match(
        final.action === 'FAIL_FINAL' ? final.reason : '',
        /\+6285173055884/,
      )
      assert.doesNotMatch(
        final.action === 'FAIL_FINAL' ? final.reason : '',
        /dicoba lagi/,
      )
      assert.deepEqual(f.attempts, [noTemplate])
      // Log & UI tidak menampilkan teks mentah 'tertaut ke WABA lain'.
      assert.equal(f.error, f.detail)
      assert.match(f.detail ?? '', /pilih ulang Template Meta/)
    },
  )

  console.log(`followup-template-owner: ${passed} tes lolos`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
