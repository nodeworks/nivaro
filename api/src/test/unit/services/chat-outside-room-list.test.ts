import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Final review I-1 / M-6: a staff room list over many partner organisations reads the read-only
// state of every outside room with shared reads, a reach hook at most once per organisation and
// a few at a time, and the cheap sources (visible admin, team staff) before any hook. Every
// fail-closed rule holds: a failed hook or read leaves the room read-only, never sendable.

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

const outside = await import('../../../services/chat-outside.js')
const chat = await import('../../../services/chat.js')
const rules = await import('../../../services/chat-outside-rules.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []
const U = (v: string) => v.toUpperCase()

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const orgId = (i: number) => `33333333-0000-4000-8000-${String(i).padStart(12, '0')}`

/** `n` more active organisations (items `o<i>`), each with `rooms` outside rooms holding `member`. */
async function orgsWithRooms(
  n: number,
  member: string,
  kind: 'outside_team' | 'outside_group' = 'outside_group',
  rooms = 1
): Promise<string[]> {
  await d('nivaro_partner_orgs').insert(
    Array.from({ length: n }, (_, i) => ({
      id: orgId(i),
      workspace_id: fx.WS,
      linked_item: `o${i}`,
      name: `Org ${i}`,
      status: 'active'
    }))
  )
  const made: string[] = []
  for (let i = 0; i < n; i++)
    for (let k = 0; k < rooms; k++)
      made.push(
        (
          await outside.createOutsideRoom({
            orgId: orgId(i),
            kind,
            name: `Room ${i}.${k}`,
            memberIds: [member],
            createdBy: null
          })
        ).room
      )
  return made
}

function slowHook(ms: number, answer: (item: string) => string[]) {
  const seen: string[] = []
  let inFlight = 0
  let maxInFlight = 0
  const fn = vi.fn(async (item: string) => {
    seen.push(item)
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((r) => setTimeout(r, ms))
    inFlight--
    return answer(item)
  })
  return { fn, seen, max: () => maxInFlight }
}

describe('staff room list over many organisations (review I-1)', () => {
  it('a visible admin in every org team room never calls the hook', async () => {
    const hook = slowHook(5, () => [])
    reach.registerPartnerReach('ext', hook.fn)
    await d('nivaro_partner_staff_visibility').insert({
      user_id: fx.ADMIN,
      visible: true,
      set_at: new Date()
    })
    const made = await orgsWithRooms(30, fx.ADMIN, 'outside_team')
    const list = await chat.listRooms(fx.asUser(fx.ADMIN, fx.ADMIN_ROLE))
    const rows = list.filter((r) => made.includes(r.room))
    expect(rows).toHaveLength(30)
    expect(rows.every((r) => r.outside?.read_only === false)).toBe(true)
    expect(hook.fn).not.toHaveBeenCalled()
  })

  it('team staff of an org need no hook for that org', async () => {
    const hook = slowHook(5, () => [])
    reach.registerPartnerReach('ext', hook.fn)
    const made = await orgsWithRooms(3, fx.STAFF2)
    await d('nivaro_partner_team_staff').insert({
      partner_org_id: orgId(1),
      user_id: fx.STAFF2,
      added_at: new Date()
    })
    const states = await rules.outsideReadOnlyStates(
      [...(await outside.outsideRoomsOf(made)).values()],
      fx.STAFF2
    )
    expect(hook.seen.sort()).toEqual(['o0', 'o2'])
    expect(states.get(made[1]!)).toEqual({ read_only: false, reason: null })
    expect(states.get(made[0]!)).toEqual({ read_only: true, reason: 'no_reach' })
  })

  it('calls the hook at most once per org and a few at a time with a slow hook', async () => {
    const n = 24
    const ms = 40
    // reach holds the staff person for even orgs only
    const hook = slowHook(ms, (item) => (Number(item.slice(1)) % 2 === 0 ? [fx.STAFF2] : []))
    reach.registerPartnerReach('ext', hook.fn)
    const made = await orgsWithRooms(n, fx.STAFF2, 'outside_group', 2)
    const started = Date.now()
    const list = await chat.listRooms(fx.asUser(fx.STAFF2, fx.STAFF_ROLE))
    const took = Date.now() - started
    expect(hook.fn).toHaveBeenCalledTimes(n)
    expect(new Set(hook.seen).size).toBe(n)
    expect(hook.max()).toBeLessThanOrEqual(reach.REACH_BATCH_CONCURRENCY)
    expect(hook.max()).toBeGreaterThan(1)
    // one org at a time would take n × ms; four at a time about a quarter of it
    expect(took).toBeLessThan(n * ms * 0.6)
    const byRoom = new Map(list.map((r) => [r.room, r]))
    for (const [i, room] of made.entries()) {
      const org = Math.floor(i / 2)
      expect(byRoom.get(room)?.outside?.read_only).toBe(org % 2 !== 0)
    }
  })

  it('a hook that fails leaves its org read-only, never sendable; other orgs unaffected', async () => {
    reach.registerPartnerReach('ext', async (item) => {
      if (item === 'o1') throw new Error('down')
      return [fx.STAFF2]
    })
    const made = await orgsWithRooms(3, fx.STAFF2)
    const states = await rules.outsideReadOnlyStates(
      [...(await outside.outsideRoomsOf(made)).values()],
      fx.STAFF2
    )
    expect(states.get(made[0]!)?.read_only).toBe(false)
    expect(states.get(made[1]!)).toEqual({ read_only: true, reason: 'no_reach' })
    expect(states.get(made[2]!)?.read_only).toBe(false)
  })

  it('a failed read makes every room read-only', async () => {
    reach.registerPartnerReach('ext', async () => [fx.STAFF2])
    const made = await orgsWithRooms(2, fx.STAFF2)
    const rooms = [...(await outside.outsideRoomsOf(made)).values()]
    await d.schema.dropTable('nivaro_partner_team_staff')
    const states = await rules.outsideReadOnlyStates(rooms, fx.STAFF2)
    for (const r of made) expect(states.get(r)).toEqual({ read_only: true, reason: 'no_reach' })
  })

  it('outside DMs keep their rules in the batch (peer off, staff out of reach)', async () => {
    reach.registerPartnerReach('ext', async (item) => (item === 's1' ? [fx.STAFF] : []))
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'active' })
    const dmOk = (
      await outside.createOutsideRoom({
        orgId: fx.ORG_A,
        kind: 'outside_dm',
        name: 'Ann',
        memberIds: [fx.STAFF, fx.USER_A],
        createdBy: null
      })
    ).room
    const dmOff = (
      await outside.createOutsideRoom({
        orgId: fx.ORG_A,
        kind: 'outside_dm',
        name: 'Al',
        memberIds: [fx.STAFF, fx.USER_A2],
        createdBy: null
      })
    ).room
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'disabled' })
    chat.clearChatCaches()
    const rooms = [...(await outside.outsideRoomsOf([dmOk, dmOff])).values()]
    const states = await rules.outsideReadOnlyStates(rooms, fx.STAFF)
    expect(states.get(dmOk)).toEqual({ read_only: false, reason: null })
    expect(states.get(dmOff)).toEqual({ read_only: true, reason: 'peer_off' })
    // the batch answers what the one-room check answers
    for (const r of [dmOk, dmOff])
      expect(states.get(r)).toEqual(await rules.outsideReadOnlyState(r, fx.STAFF))
    // staff out of reach: read-only from the staff side
    const states2 = await rules.outsideReadOnlyStates(rooms, fx.STAFF2)
    expect(states2.get(dmOk)?.read_only).toBe(true)
    expect(U(fx.STAFF2)).not.toBe(U(fx.STAFF))
  })
})

describe('reachableOrgsFor (review M-6)', () => {
  it('asks each org at most once, a few at a time, and skips the hook for a visible admin', async () => {
    const hook = slowHook(30, (item) => (item === 'o3' ? [fx.STAFF2] : []))
    reach.registerPartnerReach('ext', hook.fn)
    await orgsWithRooms(12, fx.STAFF2)
    const orgs = Array.from({ length: 12 }, (_, i) => orgId(i))
    const got = await reach.reachableOrgsFor(fx.STAFF2, [...orgs, ...orgs])
    expect([...got]).toEqual([U(orgId(3))])
    expect(hook.fn).toHaveBeenCalledTimes(12)
    expect(hook.max()).toBeLessThanOrEqual(reach.REACH_BATCH_CONCURRENCY)
    hook.fn.mockClear()
    await d('nivaro_partner_staff_visibility').insert({
      user_id: fx.ADMIN,
      visible: true,
      set_at: new Date()
    })
    reach.forgetPartnerReach()
    expect((await reach.reachableOrgsFor(fx.ADMIN, orgs)).size).toBe(12)
    expect(hook.fn).not.toHaveBeenCalled()
  })
})

describe('boundedSlots (re-review nit: the limit is exact)', () => {
  it('never runs more than the limit, even when a newcomer arrives as a place is handed over', async () => {
    // A newcomer whose microtask lands between a finished job and the woken waiter must wait.
    for (let hops = 0; hops < 12; hops++) {
      const slot = reach.boundedSlots(1)
      let now = 0
      let max = 0
      const job = (wait: Promise<void>) => async () => {
        now++
        max = Math.max(max, now)
        await wait
        now--
      }
      let open = () => {}
      const gate = new Promise<void>((r) => {
        open = r
      })
      const a = slot(job(gate))
      const b = slot(job(Promise.resolve()))
      open()
      let p: Promise<unknown> = Promise.resolve()
      for (let i = 0; i < hops; i++) p = p.then(() => {})
      const c = p.then(() => slot(job(Promise.resolve())))
      await Promise.all([a, b, c])
      expect(max, `hops ${hops}`).toBe(1)
    }
  })

  it('runs every job, in order of arrival, up to the limit at once', async () => {
    const slot = reach.boundedSlots(2)
    const order: number[] = []
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        slot(async () => {
          order.push(n)
          await new Promise((r) => setTimeout(r, 5))
        })
      )
    )
    expect(order).toEqual([1, 2, 3, 4, 5])
  })
})
