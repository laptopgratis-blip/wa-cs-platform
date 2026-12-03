// Uji pemilihan alasan gagal gabungan smartSend. `npm test`.
import assert from 'node:assert/strict'

import { decisiveFailure } from './failure-code'
import type { SmartSendAttempt } from './smart-send'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

const attempt = (o: Partial<SmartSendAttempt>): SmartSendAttempt => ({
  sessionId: 's',
  via: 'CLOUD_TEMPLATE',
  error: 'x',
  permanent: false,
  ...o,
})
// Nomor yang memang tidak punya template ini (keputusan sebelum kirim).
const noTemplateHere = attempt({
  error: 'tertaut ke WABA lain',
  code: 'NO_TEMPLATE',
  smartCode: 'NO_TEMPLATE',
  permanent: true,
})

console.log('failure-code: decisiveFailure')

check(
  'kasus ARLI: error Meta di nomor utama tidak ditutupi nomor cadangan',
  () => {
    const meta = attempt({ error: 'Meta menolak', smartCode: 'META_ERROR' })
    assert.deepEqual(decisiveFailure([meta, noTemplateHere]), {
      code: 'META_ERROR',
      detail: 'Meta menolak',
    })
  },
)
check('error Baileys juga tidak ditutupi', () => {
  const b = attempt({
    via: 'BAILEYS',
    error: 'putus',
    smartCode: 'BAILEYS_ERROR',
  })
  assert.equal(decisiveFailure([noTemplateHere, b]).code, 'BAILEYS_ERROR')
})
check('semua nomor tanpa template → tetap NO_TEMPLATE', () => {
  assert.deepEqual(decisiveFailure([noTemplateHere]), {
    code: 'NO_TEMPLATE',
    detail: 'tertaut ke WABA lain',
  })
})
check(
  'template menunggu review (transien) tetap menang atas META_ERROR',
  () => {
    const pending = attempt({
      error: 'menunggu review',
      code: 'NO_TEMPLATE',
      smartCode: 'NO_TEMPLATE',
    })
    const meta = attempt({ smartCode: 'META_ERROR' })
    assert.equal(decisiveFailure([meta, pending]).code, 'NO_TEMPLATE')
  },
)
check('jumlah parameter ditolak (template ADA) tetap menang', () => {
  const mismatch = attempt({
    code: 'TEMPLATE_PARAM_MISMATCH',
    smartCode: 'NO_TEMPLATE',
    permanent: true,
  })
  const meta = attempt({ smartCode: 'META_ERROR' })
  assert.equal(decisiveFailure([meta, mismatch]).code, 'NO_TEMPLATE')
})
check('opt-out customer tetap menang atas error kirim', () => {
  const opt = attempt({
    code: 'MARKETING_OPT_OUT',
    smartCode: 'MARKETING_OPT_OUT',
    permanent: true,
  })
  const meta = attempt({ smartCode: 'META_ERROR' })
  assert.equal(decisiveFailure([meta, opt]).code, 'MARKETING_OPT_OUT')
})
check(
  'percobaan free-text tanpa smartCode diabaikan; kosong → NO_SESSION',
  () => {
    assert.equal(
      decisiveFailure([attempt({ via: 'CLOUD_TEXT' })]).code,
      'NO_SESSION',
    )
    assert.equal(decisiveFailure([]).code, 'NO_SESSION')
  },
)

check(
  'free-text gagal kirim di nomor tanpa template → error kirim menang',
  () => {
    const text = attempt({
      via: 'CLOUD_TEXT',
      error: 'Meta menolak',
      smartCode: 'META_ERROR',
    })
    assert.equal(decisiveFailure([text, noTemplateHere]).code, 'META_ERROR')
  },
)

console.log(`failure-code: ${passed} tes lolos`)
