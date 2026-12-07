import type { Knex } from 'knex'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Partner chat Task 3: who a partner organisation may reach (services/partner/reach.ts).

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (holder.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = holder.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

const reach = await import('../../../services/partner/reach.js')
const stamp = await import('../../../services/access-stamp.js')
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []
const U = (v: string) => v.toUpperCase()

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

async function visible(id: string, on = true) {
  await d('nivaro_partner_staff_visibility').insert({
    user_id: id,
    visible: on,
    set_at: new Date()
  })
}

describe('reachableStaff', () => {
  it('unions hook, visible admins and team staff, minus partner and machine accounts', async () => {
    reach.registerPartnerReach('ext', async (orgItem, ws) => {
      expect(orgItem).toBe('s1')
      expect(ws).toBe(fx.WS)
      return [fx.STAFF, fx.USER_B, fx.MACHINE, 'not-a-uuid']
    })
    await visible(fx.ADMIN)
    await visible(fx.MACHINE)
    await d('nivaro_partner_team_staff').insert({
      partner_org_id: fx.ORG_A,
      user_id: fx.STAFF2,
      added_at: new Date()
    })
    const got = await reach.reachableStaff(fx.ORG_A)
    expect([...got].sort()).toEqual([U(fx.ADMIN), U(fx.STAFF), U(fx.STAFF2)].sort())
  })

  it('an admin with visibility off is not reachable; role lost → not reachable', async () => {
    await visible(fx.ADMIN)
    await visible(fx.ADMIN2, false)
    expect([...(await reach.reachableStaff(fx.ORG_A))]).toEqual([U(fx.ADMIN)])
    await d('nivaro_users').where({ id: fx.ADMIN }).update({ role: fx.STAFF_ROLE })
    stamp.bumpAccessStamp()
    await expect(reach.partnerVisibleAdmins()).resolves.toEqual(new Set())
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(0)
  })

  it('a hook that throws or exceeds 5 s adds nobody but admins stay', async () => {
    await visible(fx.ADMIN)
    reach.registerPartnerReach('broken', async () => {
      throw new Error('boom')
    })
    expect([...(await reach.reachableStaff(fx.ORG_A))]).toEqual([U(fx.ADMIN)])

    reach._resetPartnerReach()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    reach.registerPartnerReach('slow', () => new Promise(() => {}))
    const p = reach.reachableStaff(fx.ORG_A)
    await vi.advanceTimersByTimeAsync(reach.PARTNER_REACH_HOOK_TIMEOUT_MS + 10)
    expect([...(await p)]).toEqual([U(fx.ADMIN)])
  })

  it('two concurrent asks for one org run the hook once (single flight)', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const hook = vi.fn(async () => {
      await gate
      return [fx.STAFF]
    })
    reach.registerPartnerReach('ext', hook)
    const a = reach.reachableStaff(fx.ORG_A)
    const b = reach.reachableStaffInfo(fx.ORG_A)
    await new Promise((r) => setTimeout(r, 20))
    release()
    const [ga, gb] = await Promise.all([a, b])
    expect(hook).toHaveBeenCalledTimes(1)
    expect([...ga]).toEqual([U(fx.STAFF)])
    expect([...gb.ids]).toEqual([U(fx.STAFF)])
    expect(gb.complete).toBe(true)
  })

  it('a hook run abandoned at the timeout is aborted and never started again while it runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let signal: AbortSignal | undefined
    let finish!: (ids: string[]) => void
    const hook = vi.fn(
      (_o: string, _w: string, opts?: { signal?: AbortSignal }) =>
        new Promise<string[]>((r) => {
          signal = opts?.signal
          finish = r
        })
    )
    reach.registerPartnerReach('slow', hook)
    const p1 = reach.reachableStaffInfo(fx.ORG_A)
    await vi.advanceTimersByTimeAsync(reach.PARTNER_REACH_HOOK_TIMEOUT_MS + 10)
    expect((await p1).complete).toBe(false)
    expect(signal?.aborted).toBe(true)
    // Past the short retry window: the next ask waits on the SAME run, it does not start one.
    await vi.advanceTimersByTimeAsync(11_000)
    const p2 = reach.reachableStaffInfo(fx.ORG_A)
    await vi.advanceTimersByTimeAsync(10)
    finish([fx.STAFF])
    const got = await p2
    expect(hook).toHaveBeenCalledTimes(1)
    // The ids an aborted run answers count, but the answer is never complete (it may be partial).
    expect([...got.ids]).toEqual([U(fx.STAFF)])
    expect(got.complete).toBe(false)
  })

  it('a run older than the 60 s cache window is never reused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const finishers: Array<(ids: string[]) => void> = []
    const hook = vi.fn(
      () =>
        new Promise<string[]>((r) => {
          finishers.push(r)
        })
    )
    reach.registerPartnerReach('slow', hook)
    const p1 = reach.reachableStaffInfo(fx.ORG_A)
    await vi.advanceTimersByTimeAsync(reach.PARTNER_REACH_HOOK_TIMEOUT_MS + 10)
    await p1
    // Still hung a minute later: the next ask starts a fresh run.
    await vi.advanceTimersByTimeAsync(reach.PARTNER_REACH_TTL_MS)
    const p2 = reach.reachableStaffInfo(fx.ORG_A)
    await vi.advanceTimersByTimeAsync(10)
    expect(hook).toHaveBeenCalledTimes(2)
    finishers[1]?.([fx.STAFF2])
    finishers[0]?.([fx.STAFF])
    const got = await p2
    expect([...got.ids]).toEqual([U(fx.STAFF2)])
    expect(got.complete).toBe(true)
  })

  it('a run started before an access change is never reused, cached or returned', async () => {
    const signals: AbortSignal[] = []
    const finishers: Array<(ids: string[]) => void> = []
    const hook = vi.fn(
      (_o: string, _w: string, opts?: { signal?: AbortSignal }) =>
        new Promise<string[]>((r) => {
          if (opts?.signal) signals.push(opts.signal)
          finishers.push(r)
        })
    )
    reach.registerPartnerReach('ext', hook)
    const p1 = reach.reachableStaffInfo(fx.ORG_A)
    await new Promise((r) => setTimeout(r, 20))
    expect(hook).toHaveBeenCalledTimes(1)
    // Access changes while the first run is still going (e.g. visibility switched off).
    reach.forgetPartnerReach()
    expect(signals[0]?.aborted).toBe(true)
    const p2 = reach.reachableStaffInfo(fx.ORG_A)
    await new Promise((r) => setTimeout(r, 20))
    expect(hook).toHaveBeenCalledTimes(2)
    finishers[1]?.([])
    // The stale run answers a WIDER set after the change: nobody may see it.
    finishers[0]?.([fx.STAFF])
    const [a, b] = await Promise.all([p1, p2])
    expect([...a.ids]).toEqual([])
    expect([...b.ids]).toEqual([])
    expect([...(await reach.reachableStaff(fx.ORG_A))]).toEqual([])
    expect(hook).toHaveBeenCalledTimes(2)

    // An access-stamp bump alone also starts a fresh run (the stamp is in the run key).
    stamp.bumpAccessStamp()
    const p3 = reach.reachableStaffInfo(fx.ORG_A)
    await new Promise((r) => setTimeout(r, 20))
    expect(hook).toHaveBeenCalledTimes(3)
    finishers[2]?.([fx.STAFF2])
    expect([...(await p3).ids]).toEqual([U(fx.STAFF2)])
  })

  it('caches per org for 60 s and drops on accessStamp change', async () => {
    const hook = vi.fn(async () => [fx.STAFF])
    reach.registerPartnerReach('ext', hook)
    await reach.reachableStaff(fx.ORG_A)
    await reach.reachableStaff(fx.ORG_A)
    expect(hook).toHaveBeenCalledTimes(1)
    stamp.bumpAccessStamp()
    await reach.reachableStaff(fx.ORG_A)
    expect(hook).toHaveBeenCalledTimes(2)
  })

  it('a disabled org reaches nobody', async () => {
    await visible(fx.ADMIN)
    reach.registerPartnerReach('ext', async () => [fx.STAFF])
    await d('nivaro_partner_orgs').where({ id: fx.ORG_A }).update({ status: 'disabled' })
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(0)
  })

  it('reachableOrgsFor returns only orgs whose set holds the user', async () => {
    reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? [fx.STAFF] : []))
    expect([...(await reach.reachableOrgsFor(fx.STAFF, [fx.ORG_A, fx.ORG_B]))]).toEqual([
      U(fx.ORG_A)
    ])
    expect(await reach.staffMayReach(fx.STAFF, fx.ORG_B)).toBe(false)
    expect(await reach.staffMayReach(fx.STAFF, fx.ORG_A)).toBe(true)
  })

  it('a disabled extension adds nobody; unregistering drops its answer', async () => {
    reach.registerPartnerReach('ext', async () => [fx.STAFF])
    reach._setPartnerReachEnabledCheck(async () => false)
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(0)
    reach._setPartnerReachEnabledCheck(async () => true)
    reach.forgetPartnerReach()
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(1)
    reach.unregisterPartnerReach('ext')
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(0)
  })
})

describe('visibility and team staff', () => {
  it('setPartnerVisibility refuses a non-admin and switches an admin', async () => {
    await expect(reach.setPartnerVisibility(fx.STAFF, true, fx.ADMIN)).rejects.toMatchObject({
      code: 'NOT_AN_ADMIN',
      statusCode: 409
    })
    await reach.setPartnerVisibility(fx.STAFF, false, fx.ADMIN)
    await reach.setPartnerVisibility(fx.ADMIN2, true, fx.ADMIN)
    expect(await reach.partnerVisibilityOf(fx.ADMIN2)).toBe(true)
    expect([...(await reach.reachableStaff(fx.ORG_A))]).toEqual([U(fx.ADMIN2)])
    await reach.setPartnerVisibility(fx.ADMIN2, false, fx.ADMIN)
    expect((await reach.reachableStaff(fx.ORG_A)).size).toBe(0)
  })

  it('setTeamStaff adds once, removes, and changes reach at once', async () => {
    await reach.setTeamStaff(fx.ORG_A, fx.STAFF, true, fx.ADMIN)
    await reach.setTeamStaff(fx.ORG_A, fx.STAFF, true, fx.ADMIN)
    expect(await reach.teamStaffOf(fx.ORG_A)).toEqual([U(fx.STAFF)])
    expect(await reach.staffMayReach(fx.STAFF, fx.ORG_A)).toBe(true)
    await reach.setTeamStaff(fx.ORG_A, fx.STAFF, false, fx.ADMIN)
    expect(await reach.staffMayReach(fx.STAFF, fx.ORG_A)).toBe(false)
  })
})
