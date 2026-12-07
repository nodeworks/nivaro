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
