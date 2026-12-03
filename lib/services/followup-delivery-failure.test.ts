// Uji penanganan status `failed` Meta yang datang SETELAH follow-up tercatat
// terkirim (webhook). Tiruan DB, tanpa Postgres. `npm test`.
import assert from 'node:assert/strict'

import {
  type DeliveryFailureDb,
  classifyDeliveryFailure,
  recordFollowUpDeliveryFailure,
} from './followup-delivery-failure'
import type { FollowUpFailureAlertInput } from './followup-alert'
import { buildFollowUpFailureNotification } from './followup-failure-policy'

let passed = 0
async function check(
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

function fakeDb(
  opts: { status?: string; logs?: number; loseRace?: boolean } = {},
) {
  let status = opts.status ?? 'SENT'
  let failedReason: string | null = null
  let sentLogs = opts.logs ?? 1
  const failedLogs: Array<{ errorMessage?: string | null }> = []
  const db: DeliveryFailureDb = {
    followUpQueue: {
      async findFirst({ where }) {
        if (where.externalMsgId !== 'wamid.1' || where.userId !== 'u1')
          return null
        if (status !== where.status) return null
        return {
          id: 'q1',
          userId: 'u1',
          orderId: 'o1',
          liveLeadId: null,
          templateId: 't1',
          customerPhone: '628',
          resolvedMessage: 'halo',
          template: { name: 'welcome' },
        }
      },
      async updateMany({ where, data }) {
        assert.deepEqual(where, {
          id: 'q1',
          status: 'SENT',
          externalMsgId: 'wamid.1',
        })
        if (status !== 'SENT' || opts.loseRace) return { count: 0 }
        status = data.status
        failedReason = data.failedReason
        return { count: 1 }
      },
    },
    followUpLog: {
      async updateMany({ where, data }) {
        // userId + orderId wajib: hanya kolom itu yang ber-index.
        assert.deepEqual(where, {
          userId: 'u1',
          orderId: 'o1',
          queueId: 'q1',
          status: 'SENT',
        })
        const count = sentLogs
        sentLogs = 0
        for (let i = 0; i < count; i += 1) failedLogs.push(data)
        return { count }
      },
      async create({ data }) {
        failedLogs.push(data)
        return data
      },
    },
  }
  const alerts: FollowUpFailureAlertInput[] = []
  const notify = async (i: FollowUpFailureAlertInput) => {
    alerts.push(i)
    return true
  }
  return {
    db,
    notify,
    alerts,
    failedLogs,
    state: () => ({ status, failedReason }),
  }
}

const unpaid = {
  code: 131042,
  title: 'Business eligibility payment issue',
  error_data: { details: 'unsettled payments' },
}

async function main() {
  console.log('followup-delivery-failure: classifyDeliveryFailure')

  await check('131042 → tagihan Meta, alasan menyuruh ke Billing', () => {
    const r = classifyDeliveryFailure(unpaid)
    assert.equal(r.scope, 'META_BILLING')
    assert.match(r.reason, /WhatsApp Manager > Billing/)
    assert.match(r.reason, /131042/)
  })
  await check('131026 (nomor tak bisa dikirimi) → khusus pelanggan', () => {
    assert.equal(classifyDeliveryFailure({ code: 131026 }).scope, 'CUSTOMER')
  })
  await check('kode tak dikenal → OTHER dengan detail Meta', () => {
    const r = classifyDeliveryFailure({ code: 1, title: 'Aneh' })
    assert.deepEqual(r, {
      scope: 'OTHER',
      reason: 'Meta gagal mengirim pesan: Aneh (code 1)',
    })
  })
  await check('tanpa info error → alasan generik', () => {
    assert.deepEqual(classifyDeliveryFailure(undefined), {
      scope: 'OTHER',
      reason: 'Meta gagal mengirim pesan',
    })
  })

  console.log('followup-delivery-failure: recordFollowUpDeliveryFailure')

  const input = { userId: 'u1', externalMsgId: 'wamid.1', error: unpaid }
  await check('SENT palsu → FAILED, log jadi FAILED, notifikasi', async () => {
    const t = fakeDb()
    assert.equal(await recordFollowUpDeliveryFailure(input, t), true)
    assert.equal(t.state().status, 'FAILED')
    assert.match(t.state().failedReason ?? '', /Billing/)
    assert.equal(t.failedLogs.length, 1)
    assert.equal(t.alerts.length, 1)
    assert.equal(t.alerts[0].scope, 'META_BILLING')
  })
  await check('log SENT belum ada → log FAILED dibuat', async () => {
    const t = fakeDb({ logs: 0 })
    await recordFollowUpDeliveryFailure(input, t)
    assert.equal(t.failedLogs.length, 1)
  })
  await check('webhook dobel → hanya diproses sekali', async () => {
    const t = fakeDb()
    await recordFollowUpDeliveryFailure(input, t)
    assert.equal(await recordFollowUpDeliveryFailure(input, t), false)
    assert.equal(t.failedLogs.length, 1)
    assert.equal(t.alerts.length, 1)
  })
  await check(
    'dua webhook bersamaan: yang kalah klaim tidak menulis apa pun',
    async () => {
      const t = fakeDb({ loseRace: true })
      assert.equal(await recordFollowUpDeliveryFailure(input, t), false)
      assert.equal(t.failedLogs.length, 0)
      assert.equal(t.alerts.length, 0)
    },
  )
  await check('wamid bukan follow-up / milik user lain → no-op', async () => {
    const t = fakeDb()
    assert.equal(
      await recordFollowUpDeliveryFailure({ ...input, externalMsgId: 'z' }, t),
      false,
    )
    assert.equal(
      await recordFollowUpDeliveryFailure({ ...input, userId: 'u2' }, t),
      false,
    )
    assert.equal(t.state().status, 'SENT')
  })

  await check('notifikasi META_BILLING tidak menyuruh top up hulao', () => {
    const n = buildFollowUpFailureNotification({
      followUpTemplateId: 't1',
      templateName: 'welcome',
      reason: 'x',
      scope: 'META_BILLING',
    })
    assert.equal(n?.link, '/whatsapp')
    assert.match(n?.message ?? '', /WhatsApp Manager/)
    assert.doesNotMatch(n?.message ?? '', /Kredit Pesan/)
  })

  console.log(`followup-delivery-failure: ${passed} tes lolos`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
