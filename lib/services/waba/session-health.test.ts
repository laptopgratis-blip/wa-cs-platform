// Uji kesehatan sesi Cloud API: klasifikasi "akses hilang", transisi ERROR +
// notifikasi sekali, pemulihan, dan cek akses cron. Tiruan DB & Graph API
// (tanpa Postgres/jaringan). `npm test`.
import assert from 'node:assert/strict'

import { decideAccountEvent, targetWabaId } from './account-update'
import type { MetaApiError } from './graph'
import {
  type DeliveryEvidence,
  SESSION_ERROR,
  type SessionHealthDb,
  checkSessionAccess,
  deliveryHealthAction,
  isAccessLostError,
  markSessionError,
  recoverAfterDelivery,
  recoverSessions,
} from './session-health'

let passed = 0
async function check(
  name: string,
  fn: () => void | Promise<void>,
): Promise<void> {
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

const PHONE_ID = '105105122608325'
// Pesan asli dari kasus ARLI 2026-12-03.
const LOST: MetaApiError = {
  code: 100,
  message: `Unsupported post request. Object with ID '${PHONE_ID}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api`,
}

interface Row {
  id: string
  userId: string
  wabaId: string
  status: string
  lastError: string | null
  displayName: string | null
  phoneNumber: string | null
  updatedAt: Date
}
const row = (o: Partial<Row> = {}): Row => ({
  id: 's1',
  userId: 'u1',
  wabaId: 'w1',
  status: 'CONNECTED',
  lastError: null,
  displayName: 'CS Bella',
  phoneNumber: '6285173055884',
  updatedAt: new Date('2026-12-07T09:43:00Z'),
  ...o,
})

function fakeDb(initial: Row[]) {
  let rows = initial
  // Meniru Prisma @updatedAt: baris yang ter-update maju ke jam ini.
  const clock = { now: new Date('2026-12-07T09:43:00Z') }
  const notifs: Array<{
    userId: string
    title: string
    message: string
    createdAt: Date
  }> = []
  const db: SessionHealthDb = {
    whatsappSession: {
      async updateMany({ where, data }) {
        const hit = (r: Row) =>
          (where.id === undefined || r.id === where.id) &&
          (where.wabaId === undefined || r.wabaId === where.wabaId) &&
          (where.lastError === undefined ||
            where.lastError.in.includes(r.lastError ?? '')) &&
          (where.updatedAt === undefined || r.updatedAt < where.updatedAt.lt) &&
          (where.OR === undefined ||
            where.OR.some((c) =>
              c.lastError === null
                ? r.lastError === null
                : r.lastError !== null && r.lastError !== c.lastError.not,
            )) &&
          (typeof where.status === 'string'
            ? r.status === where.status
            : !where.status.notIn.includes(r.status as never))
        const count = rows.filter(hit).length
        rows = rows.map((r) =>
          hit(r) ? { ...r, ...data, updatedAt: clock.now } : r,
        )
        return { count }
      },
      async findUnique({ where }) {
        return rows.find((r) => r.id === where.id) ?? null
      },
    },
    subscriptionNotification: {
      async findFirst({ where }) {
        return notifs.some(
          (n) =>
            n.userId === where.userId &&
            n.message === where.message &&
            n.createdAt >= where.createdAt.gte,
        )
          ? { id: 'n' }
          : null
      },
      async create({ data }) {
        notifs.push({ ...data, createdAt: new Date() })
        return data
      },
    },
  }
  return {
    db,
    notifs,
    clock,
    get: (id = 's1') => rows.find((r) => r.id === id),
  }
}

async function main() {
  console.log('session-health: isAccessLostError')

  await check('pesan asli Meta (code 100, ID nomor) → akses hilang', () => {
    assert.equal(isAccessLostError(LOST, PHONE_ID), true)
  })
  await check('subcode 33 → akses hilang walau teksnya lain', () => {
    assert.equal(
      isAccessLostError({ code: 100, subcode: 33, message: 'x' }, PHONE_ID),
      true,
    )
  })
  await check('code 100 biasa (parameter salah) → BUKAN akses hilang', () => {
    assert.equal(
      isAccessLostError({ code: 100, message: 'Invalid parameter' }, PHONE_ID),
      false,
    )
  })
  await check('objek LAIN yang tidak ada (mis. media) → BUKAN nomor', () => {
    assert.equal(isAccessLostError(LOST, '999'), false)
  })
  await check(
    '133010 (tidak terdaftar) & 33 (nomor dihapus) → akses hilang',
    () => {
      for (const code of [133010, 33]) {
        assert.equal(isAccessLostError({ code, message: 'x' }, PHONE_ID), true)
      }
    },
  )
  await check('kode level akun/izin/permintaan → BUKAN akses hilang', () => {
    for (const code of [131045, 131031, 131005, 10, 200, 131042]) {
      assert.equal(isAccessLostError({ code, message: 'x' }, PHONE_ID), false)
    }
  })
  await check('gangguan jaringan / 5xx → BUKAN akses hilang', () => {
    assert.equal(
      isAccessLostError({ message: 'timeout', httpStatus: 503 }, PHONE_ID),
      false,
    )
  })

  console.log('session-health: markSessionError')

  await check(
    'CONNECTED → ERROR + satu notifikasi menyebut nomor',
    async () => {
      const t = fakeDb([row()])
      await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
      assert.equal(t.get()?.status, 'ERROR')
      assert.equal(t.get()?.lastError, SESSION_ERROR.ACCESS_LOST)
      assert.equal(t.notifs.length, 1)
      assert.match(t.notifs[0].title, /CS Bella/)
      assert.match(t.notifs[0].message, /\+6285173055884/)
    },
  )
  await check(
    'alasan spesifik mengganti ACCESS_LOST, tanpa notifikasi',
    async () => {
      const t = fakeDb([
        row({ status: 'ERROR', lastError: SESSION_ERROR.ACCESS_LOST }),
      ])
      await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
      assert.equal(t.get()?.lastError, SESSION_ERROR.OFFBOARDED)
      assert.equal(t.notifs.length, 0)
    },
  )
  await check(
    'ACCESS_LOST tidak menimpa OFFBOARDED → RECONNECTED tetap memulihkan',
    async () => {
      const t = fakeDb([row()])
      await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
      await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
      await markSessionError('s1', SESSION_ERROR.TOKEN_EXPIRING, t.db)
      assert.equal(t.get()?.lastError, SESSION_ERROR.OFFBOARDED)
      await recoverSessions({ wabaId: 'w1' }, [SESSION_ERROR.OFFBOARDED], t.db)
      assert.equal(t.get()?.status, 'CONNECTED')
    },
  )
  await check('DISCONNECTED (diputus seller) tidak disentuh', async () => {
    const t = fakeDb([row({ status: 'DISCONNECTED' })])
    await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
    assert.equal(t.get()?.status, 'DISCONNECTED')
    assert.equal(t.notifs.length, 0)
  })
  await check('putus-sambung-putus → notifikasi tetap satu', async () => {
    const t = fakeDb([row()])
    await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
    await recoverSessions({ wabaId: 'w1' }, [SESSION_ERROR.OFFBOARDED], t.db)
    await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
    assert.equal(t.get()?.status, 'ERROR')
    assert.equal(t.notifs.length, 1)
  })
  await check(
    'hanya sesi yang dimaksud yang berubah (bukan sesi/tenant lain)',
    async () => {
      const t = fakeDb([
        row(),
        row({ id: 's2', userId: 'u2' }),
        row({ id: 's3', userId: 'u2', status: 'ERROR', lastError: 'lain' }),
      ])
      await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
      await markSessionError('s1', SESSION_ERROR.WABA_DISABLED, t.db)
      assert.equal(t.get('s1')?.lastError, SESSION_ERROR.WABA_DISABLED)
      assert.equal(t.get('s2')?.status, 'CONNECTED')
      assert.equal(t.get('s3')?.lastError, 'lain')
    },
  )
  await check('dua nomor bernama sama → dua notifikasi', async () => {
    const t = fakeDb([row(), row({ id: 's2', phoneNumber: '6285124988815' })])
    await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
    await markSessionError('s2', SESSION_ERROR.ACCESS_LOST, t.db)
    assert.equal(t.notifs.length, 2)
  })
  await check('sebab baru setelah pulih → notifikasi baru', async () => {
    const t = fakeDb([row()])
    await markSessionError('s1', SESSION_ERROR.OFFBOARDED, t.db)
    await recoverSessions({ id: 's1' }, [SESSION_ERROR.OFFBOARDED], t.db)
    await markSessionError('s1', SESSION_ERROR.PARTNER_REMOVED, t.db)
    assert.equal(t.notifs.length, 2)
  })
  await check(
    'notifikasi lama (> 24 jam) tidak menahan yang baru',
    async () => {
      const t = fakeDb([row()])
      await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
      t.notifs[0].createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000)
      await recoverSessions({ id: 's1' }, [SESSION_ERROR.ACCESS_LOST], t.db)
      await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, t.db)
      assert.equal(t.notifs.length, 2)
    },
  )
  await check(
    'TOKEN_REJECTED tidak menimpa sebab lain → tak hidup palsu',
    async () => {
      const t = fakeDb([
        row({ status: 'ERROR', lastError: SESSION_ERROR.WABA_DISABLED }),
      ])
      await markSessionError('s1', SESSION_ERROR.TOKEN_REJECTED, t.db)
      await markSessionError('s1', SESSION_ERROR.TOKEN_UNREADABLE, t.db)
      assert.equal(t.get()?.lastError, SESSION_ERROR.WABA_DISABLED)
    },
  )
  await check('DB error ditelan (dipanggil dari jalur kirim)', async () => {
    const broken = {
      whatsappSession: {
        updateMany: async () => {
          throw new Error('db down')
        },
      },
    } as unknown as SessionHealthDb
    await markSessionError('s1', SESSION_ERROR.ACCESS_LOST, broken)
  })

  console.log('session-health: recoverSessions')

  await check('hanya memulihkan ERROR dengan alasan yang sama', async () => {
    const t = fakeDb([
      row({ status: 'ERROR', lastError: SESSION_ERROR.OFFBOARDED }),
      row({
        id: 's2',
        status: 'ERROR',
        lastError: SESSION_ERROR.TOKEN_REJECTED,
      }),
    ])
    const n = await recoverSessions(
      { wabaId: 'w1' },
      [SESSION_ERROR.OFFBOARDED],
      t.db,
    )
    assert.equal(n, 1)
    assert.equal(t.get('s1')?.status, 'CONNECTED')
    assert.equal(t.get('s1')?.lastError, null)
    assert.equal(t.get('s2')?.status, 'ERROR')
  })

  console.log('session-health: akun dikunci Meta (131031)')

  // Kasus Eprom/Rolax 2026-12-07: 131031 datang ASINKRON lewat webhook
  // statuses (failed), bukan error saat kirim — sesi dulu tetap "Terhubung".
  const T_LOCK = new Date('2026-12-07T09:43:00Z')
  type Snap = DeliveryEvidence['session']
  type Msg = DeliveryEvidence['message']
  const msgAt = (iso: string, o: { templateId?: string; source?: string } = {}): Msg => ({
    createdAt: new Date(iso),
    templateId: o.templateId ?? null,
    source: o.source ?? 'AI',
  })
  const connected: Snap = { status: 'CONNECTED', lastError: null, updatedAt: T_LOCK }
  const locked: Snap = {
    status: 'ERROR',
    lastError: SESSION_ERROR.WABA_LOCKED,
    updatedAt: T_LOCK,
  }
  const failed = (message: Msg, session: Snap = connected, errorCode = 131031) =>
    deliveryHealthAction({ kind: 'failed', errorCode, message, session })
  const delivered = (message: Msg, session: Snap = locked, kind = 'delivered') =>
    deliveryHealthAction({ kind, message, session })

  await check('balasan free-form gagal 131031 → tandai sesi dikunci', () => {
    assert.equal(failed(msgAt('2026-12-07T09:45:00Z')), 'MARK_LOCKED')
  })
  await check('status failed kode lain → tidak menyentuh sesi', () => {
    assert.equal(failed(msgAt('2026-12-07T09:45:00Z'), connected, 131042), null)
    assert.equal(failed(msgAt('2026-12-07T09:45:00Z'), connected, 131026), null)
  })
  await check(
    '131031 pada TEMPLATE → tidak dicap terkunci (bisa pembatasan parsial)',
    () => {
      assert.equal(failed(msgAt('2026-12-07T09:45:00Z', { templateId: 't1' })), null)
    },
  )
  await check('131031 tanpa baris Message (jenis tak diketahui) → tidak menandai', () => {
    assert.equal(failed(null), null)
  })
  await check(
    'failed 131031 telat untuk pesan lebih tua dari pemulihan → diabaikan',
    () => {
      // Sesi pulih 09:43; status gagal pesan 09:20 baru datang (retry Meta).
      assert.equal(failed(msgAt('2026-12-07T09:20:00Z')), null)
    },
  )
  await check('sesi ERROR sebab lain + failed 131031 → tetap ditandai', () => {
    const offboarded: Snap = { ...locked, lastError: SESSION_ERROR.OFFBOARDED }
    assert.equal(failed(msgAt('2026-12-07T09:20:00Z'), offboarded), 'MARK_LOCKED')
  })
  await check('delivered/read kiriman hulao saat terkunci → kandidat pulih', () => {
    assert.equal(delivered(msgAt('2026-12-07T10:00:00Z')), 'RECOVER_LOCKED')
    assert.equal(delivered(msgAt('2026-12-07T10:00:00Z'), locked, 'read'), 'RECOVER_LOCKED')
  })
  await check('echo dari HP (coexistence) BUKAN bukti pulih', () => {
    assert.equal(delivered(msgAt('2026-12-07T10:00:00Z', { source: 'WA_DIRECT' })), null)
  })
  await check('delivered tanpa sesi terkunci / tanpa Message / sent → tidak ada aksi', () => {
    const at = msgAt('2026-12-07T10:00:00Z')
    assert.equal(delivered(at, connected), null)
    assert.equal(delivered(at, { ...locked, lastError: SESSION_ERROR.OFFBOARDED }), null)
    assert.equal(delivered(null), null)
    // 'sent' hanya "diterima server Meta"; kunci menolak sesudahnya.
    assert.equal(delivered(at, locked, 'sent'), null)
    assert.equal(delivered(at, locked, 'deleted'), null)
  })
  await check(
    'failed 131031 berulang tidak memajukan updatedAt → bukti pulih tidak hangus',
    async () => {
      const t = fakeDb([row({ status: 'ERROR', lastError: SESSION_ERROR.WABA_LOCKED })])
      // Webhook berisi [failed pesan lama, delivered pesan 10:00] diproses 10:05.
      t.clock.now = new Date('2026-12-07T10:05:00Z')
      await markSessionError('s1', SESSION_ERROR.WABA_LOCKED, t.db)
      assert.equal(t.get()?.updatedAt.toISOString(), '2026-12-07T09:43:00.000Z')
      assert.equal(
        await recoverAfterDelivery('s1', new Date('2026-12-07T10:00:00Z'), t.db),
        true,
      )
    },
  )
  await check('alasan kuat BERBEDA tetap menimpa ERROR yang ada', async () => {
    const t = fakeDb([row({ status: 'ERROR', lastError: SESSION_ERROR.OFFBOARDED })])
    await markSessionError('s1', SESSION_ERROR.WABA_LOCKED, t.db)
    assert.equal(t.get()?.lastError, SESSION_ERROR.WABA_LOCKED)
  })
  await check('131031 → sesi ERROR + notifikasi berisi jalan keluar', async () => {
    const t = fakeDb([row()])
    await markSessionError('s1', SESSION_ERROR.WABA_LOCKED, t.db)
    assert.equal(t.get()?.status, 'ERROR')
    assert.equal(t.get()?.lastError, SESSION_ERROR.WABA_LOCKED)
    assert.equal(t.notifs.length, 1)
    assert.match(t.notifs[0].message, /Business Support Home/)
  })
  await check('pesan yang dikirim SETELAH dikunci terkirim → pulih', async () => {
    const t = fakeDb([row({ status: 'ERROR', lastError: SESSION_ERROR.WABA_LOCKED })])
    const ok = await recoverAfterDelivery('s1', new Date('2026-12-07T10:00:00Z'), t.db)
    assert.equal(ok, true)
    assert.equal(t.get()?.status, 'CONNECTED')
    assert.equal(t.get()?.lastError, null)
  })
  await check(
    'status delivered telat untuk pesan SEBELUM dikunci → tetap ERROR',
    async () => {
      const t = fakeDb([row({ status: 'ERROR', lastError: SESSION_ERROR.WABA_LOCKED })])
      const ok = await recoverAfterDelivery('s1', new Date('2026-12-07T09:30:00Z'), t.db)
      assert.equal(ok, false)
      assert.equal(t.get()?.status, 'ERROR')
    },
  )
  await check('pesan terkirim TIDAK memulihkan ERROR sebab lain', async () => {
    const t = fakeDb([
      row({ status: 'ERROR', lastError: SESSION_ERROR.OFFBOARDED }),
      row({ id: 's2', status: 'ERROR', lastError: SESSION_ERROR.PARTNER_REMOVED }),
    ])
    const later = new Date('2026-12-07T10:00:00Z')
    assert.equal(await recoverAfterDelivery('s1', later, t.db), false)
    assert.equal(await recoverAfterDelivery('s2', later, t.db), false)
    assert.equal(t.get('s1')?.status, 'ERROR')
    assert.equal(t.get('s2')?.status, 'ERROR')
  })
  await check('cek akses per jam TIDAK memulihkan nomor yang dikunci', async () => {
    // Nomor yang dikunci tetap terbaca Graph API — bukan bukti boleh kirim.
    const t = fakeDb([row({ status: 'ERROR', lastError: SESSION_ERROR.WABA_LOCKED })])
    const r = await checkSessionAccess(
      { id: 's1', phoneNumberId: PHONE_ID, token: 't' },
      { db: t.db, fetchPhone: async () => ({ ok: true, data: { id: PHONE_ID } }) },
    )
    assert.equal(r, 'OK')
    assert.equal(t.get()?.status, 'ERROR')
  })
  await check('recoverAfterDelivery menelan error DB (jalur webhook)', async () => {
    const broken = {
      whatsappSession: {
        updateMany: async () => {
          throw new Error('db down')
        },
      },
    } as unknown as SessionHealthDb
    assert.equal(await recoverAfterDelivery('s1', new Date(), broken), false)
  })

  console.log('session-health: checkSessionAccess')

  const session = { id: 's1', phoneNumberId: PHONE_ID, token: 't' }
  await check('nomor terbaca & sehat → OK, status tetap', async () => {
    const t = fakeDb([row()])
    const r = await checkSessionAccess(session, {
      db: t.db,
      fetchPhone: async () => ({ ok: true, data: { id: PHONE_ID } }),
    })
    assert.equal(r, 'OK')
    assert.equal(t.get()?.status, 'CONNECTED')
  })
  await check('akses kembali → sesi ACCESS_LOST dipulihkan', async () => {
    const t = fakeDb([
      row({ status: 'ERROR', lastError: SESSION_ERROR.ACCESS_LOST }),
    ])
    const r = await checkSessionAccess(session, {
      db: t.db,
      fetchPhone: async () => ({ ok: true, data: { id: PHONE_ID } }),
    })
    assert.equal(r, 'RECOVERED')
    assert.equal(t.get()?.status, 'CONNECTED')
  })
  await check(
    'nomor OFFBOARDED tetap terbaca Graph API → JANGAN dipulihkan',
    async () => {
      const t = fakeDb([
        row({ status: 'ERROR', lastError: SESSION_ERROR.OFFBOARDED }),
      ])
      const r = await checkSessionAccess(session, {
        db: t.db,
        fetchPhone: async () => ({ ok: true, data: { id: PHONE_ID } }),
      })
      assert.equal(r, 'OK')
      assert.equal(t.get()?.status, 'ERROR')
    },
  )
  await check(
    'token diterima lagi → sesi TOKEN_REJECTED dipulihkan',
    async () => {
      const t = fakeDb([
        row({ status: 'ERROR', lastError: SESSION_ERROR.TOKEN_REJECTED }),
      ])
      const r = await checkSessionAccess(session, {
        db: t.db,
        fetchPhone: async () => ({ ok: true, data: { id: PHONE_ID } }),
      })
      assert.equal(r, 'RECOVERED')
    },
  )
  await check('akses hilang → ERROR', async () => {
    const t = fakeDb([row()])
    const r = await checkSessionAccess(session, {
      db: t.db,
      fetchPhone: async () => ({ ok: false, error: LOST }),
    })
    assert.equal(r, 'LOST')
    assert.equal(t.get()?.lastError, SESSION_ERROR.ACCESS_LOST)
  })
  await check('token ditolak (190) → ERROR TOKEN_REJECTED', async () => {
    const t = fakeDb([row()])
    const r = await checkSessionAccess(session, {
      db: t.db,
      fetchPhone: async () => ({
        ok: false,
        error: { code: 190, message: 'expired' },
      }),
    })
    assert.equal(r, 'LOST')
    assert.equal(t.get()?.lastError, SESSION_ERROR.TOKEN_REJECTED)
  })
  await check('gangguan sementara → UNKNOWN, status tidak diubah', async () => {
    const t = fakeDb([row()])
    const r = await checkSessionAccess(session, {
      db: t.db,
      fetchPhone: async () => ({ ok: false, error: { message: 'timeout' } }),
    })
    assert.equal(r, 'UNKNOWN')
    assert.equal(t.get()?.status, 'CONNECTED')
    assert.equal(t.notifs.length, 0)
  })

  console.log('account-update: decideAccountEvent')

  await check('ACCOUNT_OFFBOARDED → ERROR khusus sesi coexistence', () => {
    assert.deepEqual(decideAccountEvent('ACCOUNT_OFFBOARDED'), {
      action: 'ERROR',
      reason: SESSION_ERROR.OFFBOARDED,
      coexistenceOnly: true,
    })
  })
  await check('ACCOUNT_RECONNECTED → RECOVER', () => {
    assert.deepEqual(decideAccountEvent('ACCOUNT_RECONNECTED'), {
      action: 'RECOVER',
      reasons: [SESSION_ERROR.OFFBOARDED],
    })
  })
  await check('PARTNER_REMOVED tetap ERROR semua sesi WABA', () => {
    const d = decideAccountEvent('PARTNER_REMOVED')
    assert.equal(d.action, 'ERROR')
    assert.equal(d.action === 'ERROR' && d.coexistenceOnly, false)
  })
  await check('DISABLED_UPDATE mengikuti waba_ban_state', () => {
    const d = (waba_ban_state?: string) =>
      decideAccountEvent('DISABLED_UPDATE', { ban_info: { waba_ban_state } })
    assert.equal(d('DISABLE').action, 'ERROR')
    assert.equal(d(undefined).action, 'ERROR')
    // Kunci 131031 = WABA dibatasi/dinonaktifkan karena kebijakan, jadi
    // pemulihan WABA ikut membuka penanda kunci.
    assert.deepEqual(d('REINSTATE'), {
      action: 'RECOVER',
      reasons: [SESSION_ERROR.WABA_DISABLED, SESSION_ERROR.WABA_LOCKED],
    })
    assert.deepEqual(d('SCHEDULE_FOR_DISABLE'), { action: 'IGNORE' })
  })
  await check(
    'ACCOUNT_RESTRICTION hanya ERROR bila balasan ke customer diblokir',
    () => {
      const d = (...types: string[]) =>
        decideAccountEvent('ACCOUNT_RESTRICTION', {
          restriction_info: types.map((restriction_type) => ({
            restriction_type,
          })),
        }).action
      assert.equal(d('RESTRICTED_ADD_PHONE_NUMBER_ACTION'), 'IGNORE')
      assert.equal(d('RESTRICTED_BIZ_INITIATED_MESSAGING'), 'IGNORE')
      assert.equal(
        d(
          'RESTRICTED_BIZ_INITIATED_MESSAGING',
          'RESTRICTED_CUSTOMER_INITIATED_MESSAGING',
        ),
        'ERROR',
      )
    },
  )
  await check(
    'WABA sasaran: PARTNER_* dari waba_info, ACCOUNT_* dari entry.id',
    () => {
      // Contoh dok Meta: entry.id = portofolio bisnis partner, bukan WABA.
      assert.equal(
        targetWabaId('2949482758682047', {
          event: 'PARTNER_REMOVED',
          waba_info: { waba_id: '102290129340398' },
        }),
        '102290129340398',
      )
      assert.equal(
        targetWabaId('117423901366474', { event: 'ACCOUNT_OFFBOARDED' }),
        '117423901366474',
      )
    },
  )
  await check('event lain & nama properti objek → IGNORE', () => {
    assert.deepEqual(decideAccountEvent('PARTNER_ADDED'), { action: 'IGNORE' })
    assert.deepEqual(decideAccountEvent('toString'), { action: 'IGNORE' })
  })

  console.log(`session-health: ${passed} tes lolos`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
