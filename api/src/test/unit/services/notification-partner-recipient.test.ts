import { beforeEach, describe, expect, it, vi } from 'vitest'

// Partner workspaces: a partner account (services/partner-accounts.ts partnerAccountState not
// null) receives ONLY `category: 'partner'` notifications. Anything else addressed to it by user
// id (a flow or transition action naming the actor, a role audience, a watcher) is dropped for
// that person on every channel (in-app row, socket, push, Teams, email, SMS) by the one decision
// notifyUser runs (decideDelivery). A check that fails ('unknown') drops too (fail closed). Staff
// are unaffected.

const state = vi.hoisted(() => ({
  verdicts: new Map<string, unknown>(),
  inserts: [] as Array<Record<string, unknown>>
}))

vi.mock('../../../db/index.js', () => {
  const builder = (table: string) => {
    const b: Record<string, unknown> = {}
    const self = () => b
    for (const m of ['leftJoin', 'where', 'whereNull', 'whereIn', 'orderBy', 'limit']) b[m] = self
    b.first = async () =>
      table === 'nivaro_users'
        ? { status: 'active', is_redacted: 0, email: 'p@x.test', preferences: null, role: null }
        : undefined
    b.select = async () => []
    return b
  }
  return { db: builder }
})
vi.mock('../../../db/dialect/ef.js', () => ({
  insertReturningRow: vi.fn(async (_db: unknown, _t: string, row: Record<string, unknown>) => {
    state.inserts.push(row)
    return { id: state.inserts.length }
  })
}))
vi.mock('../../../plugins/socketio.js', () => ({
  emitNotification: vi.fn(),
  isUserViewing: () => false
}))
vi.mock('../../../services/teams-bot/config.js', () => ({
  getTeamsBotConfig: async () => ({ enabled: false })
}))
vi.mock('../../../services/notification-fold.js', () => ({
  foldIntoRecent: vi.fn(async () => null)
}))
vi.mock('../../../services/notification-snapshot.js', () => ({
  snapshotRevisionFor: vi.fn(async () => null)
}))
vi.mock('../../../services/chain-columns.js', () => ({ chainFields: vi.fn(async () => ({})) }))
vi.mock('../../../services/web-push.js', () => ({ sendDevicePush: vi.fn(async () => 0) }))
vi.mock('../../../services/mail.js', () => ({
  sendMail: vi.fn(async () => ({ status: 'sent', log_id: 1 }))
}))
vi.mock('../../../services/outbox.js', () => ({ enqueueOutbox: vi.fn(async () => undefined) }))
vi.mock('../../../services/partner-accounts.js', () => ({
  partnerAccountState: vi.fn(async (id: string) =>
    state.verdicts.has(id) ? state.verdicts.get(id) : null
  ),
  partnerAccountsActive: vi.fn(async () => true)
}))

const { decideDelivery, notifyUser } = await import('../../../services/notification-channels.js')
const { sendMail } = await import('../../../services/mail.js')
const { sendDevicePush } = await import('../../../services/web-push.js')
const { emitNotification } = await import('../../../plugins/socketio.js')

const PARTNER = 'a0000000-0000-4000-8000-00000000000a'
const STAFF = 'c0000000-0000-4000-8000-0000000000ff'
const UNKNOWN = 'b0000000-0000-4000-8000-00000000000b'
const app = { io: undefined } as never

beforeEach(() => {
  state.verdicts.clear()
  state.verdicts.set(PARTNER, 'active')
  state.verdicts.set(UNKNOWN, 'unknown')
  state.inserts.length = 0
  vi.mocked(sendMail).mockClear()
  vi.mocked(sendDevicePush).mockClear()
  vi.mocked(emitNotification).mockClear()
})

describe('decideDelivery: partner accounts get partner notifications only', () => {
  it('an internal category to a partner account is dropped on every channel', async () => {
    for (const category of ['mentions', 'workflow', 'system', undefined] as const) {
      const d = await decideDelivery(PARTNER, {
        subject: 'Approved by Sam Insider',
        collection: 'quotes',
        item: '1',
        ...(category ? { category } : {}),
        channels: { inapp: true, email: true, sms: true }
      })
      expect(d.dropped, String(category)).toBe(true)
      expect(d.reasons[0].code).toBe('partner_account')
      expect(d.inapp || d.push || d.teams || d.sms).toBe(false)
    }
  })

  it("category 'partner' to a partner account is delivered", async () => {
    const d = await decideDelivery(PARTNER, {
      subject: 'A quote was shared with you',
      category: 'partner',
      channels: { inapp: true }
    })
    expect(d.dropped).toBe(false)
    expect(d.inapp).toBe(true)
  })

  it('a check that failed drops it (fail closed); staff are unchanged', async () => {
    expect((await decideDelivery(UNKNOWN, { subject: 'x', category: 'mentions' })).dropped).toBe(
      true
    )
    const staff = await decideDelivery(STAFF, { subject: 'x', category: 'mentions' })
    expect(staff.dropped).toBe(false)
    expect(staff.inapp).toBe(true)
  })
})

describe('notifyUser: nothing stored or sent to a partner account outside the partner category', () => {
  it('internal category: no inbox row, no socket, no push, no mail', async () => {
    const res = await notifyUser(app, PARTNER, {
      subject: 'You were mentioned by Sam Insider',
      message: 'internal text',
      category: 'mentions',
      channels: { inapp: true, email: true }
    })
    expect(res.id).toBeNull()
    expect(state.inserts).toEqual([])
    expect(emitNotification).not.toHaveBeenCalled()
    expect(sendDevicePush).not.toHaveBeenCalled()
    expect(sendMail).not.toHaveBeenCalled()
  })

  it("category 'partner': the inbox row is written", async () => {
    await notifyUser(app, PARTNER, {
      subject: 'A quote was shared with you',
      message: 'Roof repair',
      category: 'partner',
      channels: { inapp: true }
    })
    expect(state.inserts).toHaveLength(1)
    expect(state.inserts[0]).toMatchObject({ recipient: PARTNER, category: 'partner' })
  })

  it('staff still get an internal notification', async () => {
    await notifyUser(app, STAFF, {
      subject: 'You were mentioned',
      message: 'x',
      category: 'mentions',
      channels: { inapp: true }
    })
    expect(state.inserts).toHaveLength(1)
    expect(state.inserts[0]).toMatchObject({ recipient: STAFF })
  })
})
