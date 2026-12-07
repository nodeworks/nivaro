import { beforeEach, describe, expect, it, vi } from 'vitest'

// services/partner/replay-auto.ts: the partner auto-record signal keeps its token on the server;
// the relayed bus event carries the signal only, in an exact shape.

const settings = vi.hoisted(() => ({ on: true }))
vi.mock('../../../db/index.js', () => ({
  db: () => ({
    where: () => ({ first: async () => ({ replay_auto_signals: settings.on }) })
  })
}))

const { parseEvent, onPartnerEvent } = await import('../../../services/partner/bus.js')
const { firePartnerReplaySignal, takePartnerAutoToken } = await import(
  '../../../services/partner/replay-auto.js'
)
const {
  memoryStore,
  resetAutoSignalsForTest,
  consumeAutoToken,
  takeHourSlot,
  fireReplaySignal,
  AUTO_MAX_PER_HOUR
} = await import('../../../services/replay-auto-signals.js')

const caller = (userId: string) => ({
  userId,
  orgId: 'a0000000-0000-4000-8000-00000000000a',
  orgItemId: '1',
  workspaceId: 'w',
  isOrgAdmin: false
})
const ME = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'

beforeEach(() => {
  resetAutoSignalsForTest()
  settings.on = true
})

describe('partner auto-record signal', () => {
  it('keeps the token for the person only; the event names the signal, never the token', async () => {
    const store = memoryStore()
    const events: unknown[] = []
    const off = onPartnerEvent((e) => events.push(e))
    try {
      expect((await firePartnerReplaySignal(caller(ME), 'rage-click', { store })).sent).toBe(1)
      await new Promise((r) => setTimeout(r, 5))
      expect(events).toEqual([
        { kind: 'replay_record', userId: ME, signal: 'rage-click', minutes: 3 }
      ])
      expect(await takePartnerAutoToken(caller(OTHER), { store })).toBeNull()
      const token = await takePartnerAutoToken(caller(ME), { store })
      expect(token).toMatch(/^[0-9a-f]{36}$/)
      expect(await takePartnerAutoToken(caller(ME), { store })).toBeNull()
      expect(await consumeAutoToken(store, token, ME)).toBe('rage-click')
      // One per person per ten minutes, as for staff.
      expect((await firePartnerReplaySignal(caller(ME), 'dead-click', { store })).sent).toBe(0)
    } finally {
      off()
    }
  })

  it('two tabs taking at once: exactly one gets the token, the other null', async () => {
    const store = memoryStore()
    expect((await firePartnerReplaySignal(caller(ME), 'rage-click', { store })).sent).toBe(1)
    await new Promise((r) => setTimeout(r, 5))
    const taken = await Promise.all([
      takePartnerAutoToken(caller(ME), { store }),
      takePartnerAutoToken(caller(ME), { store })
    ])
    expect(taken.filter((t) => t != null)).toHaveLength(1)
    expect(taken.filter((t) => t == null)).toHaveLength(1)
  })

  it('two parallel consumes of one token: exactly one gets the signal', async () => {
    const store = memoryStore()
    expect((await firePartnerReplaySignal(caller(ME), 'rage-click', { store })).sent).toBe(1)
    await new Promise((r) => setTimeout(r, 5))
    const token = await takePartnerAutoToken(caller(ME), { store })
    const got = await Promise.all([
      consumeAutoToken(store, token, ME),
      consumeAutoToken(store, token, ME)
    ])
    expect(got.filter((g) => g === 'rage-click')).toHaveLength(1)
    expect(got.filter((g) => g == null)).toHaveLength(1)
  })

  it('nothing fires while the instance has auto signals off', async () => {
    settings.on = false
    expect(
      await firePartnerReplaySignal(caller(ME), 'rage-click', { store: memoryStore() })
    ).toEqual({ sent: 0, reason: 'off' })
  })

  it('partners have their own hourly cap: a busy portal never spends staff auto recordings (final review M-4)', async () => {
    const store = memoryStore()
    // the staff hour is spent: partner signals still fire
    for (let i = 0; i < AUTO_MAX_PER_HOUR; i++) await takeHourSlot(store)
    expect(await takeHourSlot(store)).toBe(false)
    expect((await firePartnerReplaySignal(caller(ME), 'rage-click', { store })).sent).toBe(1)

    // a fresh store: partners spend their own hour; staff still have theirs
    const other = memoryStore()
    for (let i = 0; i < AUTO_MAX_PER_HOUR; i++) {
      const id = `55555555-5555-4555-8555-${String(i).padStart(12, '0')}`
      expect((await firePartnerReplaySignal(caller(id), 'rage-click', { store: other })).sent).toBe(
        1
      )
    }
    expect(await firePartnerReplaySignal(caller(OTHER), 'rage-click', { store: other })).toEqual({
      sent: 0,
      reason: 'cap'
    })
    const staff = await fireReplaySignal(
      'rage-click',
      { userIds: ['66666666-6666-4666-8666-666666666666'] },
      { store: other, emit: () => {} }
    )
    expect(staff.sent).toBe(1)
  })

  it('the waiting token lives under an nvr: key that names the app, so the credential guard checks it (final review M-7)', async () => {
    const inner = memoryStore()
    const keys: string[] = []
    const store = {
      ...inner,
      set: (k: string, ...rest: Array<string | number>) => {
        keys.push(k)
        return inner.set(k, ...(rest as [string]))
      }
    }
    expect((await firePartnerReplaySignal(caller(ME), 'rage-click', { store })).sent).toBe(1)
    await new Promise((r) => setTimeout(r, 5))
    const pending = keys.filter((k) => k.toUpperCase().endsWith(ME.toUpperCase()))
    expect(pending.some((k) => k.startsWith('nvr:replay-auto-partner:'))).toBe(true)
    expect(await takePartnerAutoToken(caller(ME), { store })).toMatch(/^[0-9a-f]{36}$/)
  })

  it('a relayed replay_record must have the exact shape', () => {
    expect(
      parseEvent({ kind: 'replay_record', userId: ME, signal: 'rage-click', minutes: 3 })
    ).toEqual({ kind: 'replay_record', userId: ME, signal: 'rage-click', minutes: 3 })
    expect(parseEvent({ kind: 'replay_record', userId: ME, signal: 'x y', minutes: 3 })).toBeNull()
    expect(
      parseEvent({ kind: 'replay_record', userId: ME, signal: 'rage-click', minutes: 99 })
    ).toBeNull()
    expect(parseEvent({ kind: 'replay_record', signal: 'rage-click', minutes: 3 })).toBeNull()
  })
})
