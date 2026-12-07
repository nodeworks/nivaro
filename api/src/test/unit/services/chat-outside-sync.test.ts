import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Partner chat Task 4: outside-room membership sync (services/chat-outside-sync.ts).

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

const sync = await import('../../../services/chat-outside-sync.js')
const outside = await import('../../../services/chat-outside.js')
const chat = await import('../../../services/chat.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []
const app = { log: { warn: () => {}, info: () => {} } } as never
const U = (v: string) => v.toUpperCase()
let hook: string[] | 'throw' = []
const announced: string[][] = []
const rechecked: string[][] = []

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  sync._resetOutsideSync()
  hook = []
  reach.registerPartnerReach('ext', async () => {
    if (hook === 'throw') throw new Error('boom')
    return hook
  })
  announced.length = 0
  sync._setOutsideSyncAnnounce((rooms) => announced.push(rooms))
  rechecked.length = 0
  sync._setOutsideSyncRecheck((ids) => rechecked.push(ids))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

async function members(room: string): Promise<string[]> {
  return ((await d('nivaro_chat_memberships').where({ room })) as Array<{ user: string }>)
    .map((m) => U(m.user))
    .sort()
}
async function roomOfKind(kind: string): Promise<string> {
  const r = (await outside.outsideRoomsOfOrg(fx.ORG_A)).find((x) => x.kind === kind)
  if (!r) throw new Error(`no ${kind}`)
  return r.room
}
const visible = (id: string, on = true) => reach.setPartnerVisibility(id, on, fx.ADMIN)

describe('syncOutsideRooms', () => {
  it('creates org_team and outside_team once', async () => {
    await visible(fx.ADMIN)
    const first = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(first.created).toHaveLength(2)
    const again = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(again.created).toHaveLength(0)
    const orgTeam = await roomOfKind('org_team')
    const team = await roomOfKind('outside_team')
    expect(await members(orgTeam)).toEqual([U(fx.USER_A), U(fx.USER_A3)].sort())
    expect(await members(team)).toEqual([U(fx.ADMIN), U(fx.USER_A), U(fx.USER_A3)].sort())
    const teamCh = await d('nivaro_chat_channels')
      .where({ key: team.slice(3) })
      .first()
    expect(teamCh.name).toBe('EFP team')
    const orgCh = await d('nivaro_chat_channels')
      .where({ key: orgTeam.slice(3) })
      .first()
    expect(orgCh.name).toBe('Acme team')
    expect(announced.flat().sort()).toEqual([orgTeam, team].sort())
  })

  it('outside_team gains a newly visible admin and loses one switched off', async () => {
    await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    const team = await roomOfKind('outside_team')
    expect(await members(team)).not.toContain(U(fx.ADMIN2))
    await visible(fx.ADMIN2)
    let r = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(r.added).toBe(1)
    expect(r.changed).toEqual([team])
    expect(await members(team)).toContain(U(fx.ADMIN2))
    await visible(fx.ADMIN2, false)
    r = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(r.removed).toBe(1)
    expect(await members(team)).not.toContain(U(fx.ADMIN2))
    // their open sockets are re-judged at once (they leave the room's socket rooms)
    expect(rechecked).toEqual([[U(fx.ADMIN2)]])
    // the org's people stay
    expect(await members(team)).toEqual([U(fx.USER_A), U(fx.USER_A3)].sort())
  })

  it('outside_group drops a staff member who is no longer reachable, keeps vendor members', async () => {
    hook = [fx.STAFF, fx.STAFF2]
    const { room } = await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_group',
      name: 'Roof',
      memberIds: [fx.USER_A, fx.USER_A2, fx.STAFF, fx.STAFF2],
      createdBy: fx.STAFF
    })
    hook = [fx.STAFF]
    reach.forgetPartnerReach()
    const r = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(r.removed).toBe(1)
    expect(rechecked).toEqual([[U(fx.STAFF2)]])
    // the disabled vendor person keeps their row; nobody is added
    expect(await members(room)).toEqual([U(fx.STAFF), U(fx.USER_A), U(fx.USER_A2)].sort())
  })

  it('a failed reach hook never removes anyone from a group', async () => {
    const { room } = await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_group',
      name: 'Roof',
      memberIds: [fx.USER_A, fx.STAFF],
      createdBy: fx.STAFF
    })
    hook = 'throw'
    await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(await members(room)).toEqual([U(fx.STAFF), U(fx.USER_A)].sort())
  })

  it('a reach run aborted at its timeout and answering later never removes anyone', async () => {
    hook = [fx.STAFF, fx.STAFF2]
    const { room } = await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_group',
      name: 'Roof',
      memberIds: [fx.USER_A, fx.STAFF, fx.STAFF2],
      createdBy: fx.STAFF
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let finish!: (ids: string[]) => void
      // A hook stuck in SQL past core's 5 s; once aborted it answers WITHOUT the owners it skipped.
      reach.registerPartnerReach(
        'ext',
        () =>
          new Promise<string[]>((r) => {
            finish = r
          })
      )
      const first = sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
      await vi.advanceTimersByTimeAsync(reach.PARTNER_REACH_HOOK_TIMEOUT_MS + 10)
      await first
      // Past the short retry window the sync asks again and waits on the SAME (aborted) run.
      await vi.advanceTimersByTimeAsync(11_000)
      const second = sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
      await vi.advanceTimersByTimeAsync(10)
      finish([fx.STAFF])
      await vi.advanceTimersByTimeAsync(10)
      const r = await second
      expect(r.removed).toBe(0)
      expect(await members(room)).toEqual([U(fx.STAFF), U(fx.STAFF2), U(fx.USER_A)].sort())
      expect((await reach.reachableStaffInfo(fx.ORG_A)).complete).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('outside_dm membership never changes', async () => {
    const { room } = await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_dm',
      name: 'DM',
      memberIds: [fx.USER_A, fx.STAFF],
      createdBy: fx.STAFF,
      uniqueKey: outside.outsideDmKey(fx.ORG_A, fx.USER_A, fx.STAFF)
    })
    await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(await members(room)).toEqual([U(fx.STAFF), U(fx.USER_A)].sort())
  })

  it('throttled to once a minute unless force', async () => {
    await sync.syncOutsideRooms(app, fx.ORG_A)
    const team = await roomOfKind('outside_team')
    await visible(fx.ADMIN2)
    const skipped = await sync.syncOutsideRooms(app, fx.ORG_A)
    expect(skipped).toEqual({ added: 0, removed: 0, created: [], changed: [] })
    expect(await members(team)).not.toContain(U(fx.ADMIN2))
    await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(await members(team)).toContain(U(fx.ADMIN2))
  })

  it('a disabled org keeps its rooms but loses admins switched off from the team room', async () => {
    await visible(fx.ADMIN)
    await visible(fx.ADMIN2)
    await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    const team = await roomOfKind('outside_team')
    await d('nivaro_partner_orgs').where({ id: fx.ORG_A }).update({ status: 'disabled' })
    await visible(fx.ADMIN2, false)
    const r = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(r.removed).toBe(1)
    expect(await members(team)).toEqual([U(fx.ADMIN), U(fx.USER_A), U(fx.USER_A3)].sort())
    expect(rechecked).toEqual([[U(fx.ADMIN2)]])
  })

  it('a disabled org is left as it is', async () => {
    await d('nivaro_partner_orgs').where({ id: fx.ORG_A }).update({ status: 'disabled' })
    const r = await sync.syncOutsideRooms(app, fx.ORG_A, { force: true })
    expect(r.created).toEqual([])
    expect(await outside.outsideRoomsOfOrg(fx.ORG_A)).toEqual([])
  })

  it('syncAllOutsideRooms walks every org with people or rooms', async () => {
    expect(await sync.syncAllOutsideRooms(app, { force: true })).toBe(2)
    expect((await outside.outsideRoomsOfOrg(fx.ORG_B)).map((r) => r.kind).sort()).toEqual([
      'org_team',
      'outside_team'
    ])
  })
})
