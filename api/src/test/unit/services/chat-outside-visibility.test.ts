import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Partner chat Task 2: outside rooms (services/chat-outside.ts) and canSeeRoom for partner
// callers (services/chat.ts computeVisibility).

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
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  vi.restoreAllMocks()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const ann = fx.asUser(fx.USER_A)
const bob = fx.asUser(fx.USER_B)
const sam = fx.asUser(fx.STAFF, fx.STAFF_ROLE)
const ada = fx.asUser(fx.ADMIN, fx.ADMIN_ROLE)

async function roomOf(orgId: string, members: string[], kind = 'outside_group' as const) {
  return (
    await outside.createOutsideRoom({
      orgId,
      kind,
      name: 'Talk',
      memberIds: members,
      createdBy: fx.STAFF
    })
  ).room
}

describe('canSeeRoom for partner callers', () => {
  it('a partner never sees global, a dm with them, an open channel or an entity room', async () => {
    await d('nivaro_chat_channels').insert({ key: 'open-one', name: 'Open', visibility: 'open' })
    await d('nivaro_chat_memberships').insert({ user: fx.USER_A, room: 'ch:open-one' })
    expect(await chat.canSeeRoom(ann, 'global')).toBe(false)
    expect(
      await chat.canSeeRoom(ann, `dm:${fx.STAFF.toUpperCase()}:${fx.USER_A.toUpperCase()}`)
    ).toBe(false)
    expect(await chat.canSeeRoom(ann, 'ch:open-one')).toBe(false)
    expect(await chat.canSeeRoom(ann, 'wf:CR26-1')).toBe(false)
    // staff still see the open channel and General
    expect(await chat.canSeeRoom(sam, 'ch:open-one')).toBe(true)
    expect(await chat.canSeeRoom(sam, 'global')).toBe(true)
  })

  it('a partner sees an outside room of their own org only as a member', async () => {
    const mine = await roomOf(fx.ORG_A, [fx.USER_A, fx.STAFF])
    const notMine = await roomOf(fx.ORG_A, [fx.USER_A3, fx.STAFF])
    expect(await chat.canSeeRoom(ann, mine)).toBe(true)
    expect(await chat.canSeeRoom(ann, notMine)).toBe(false)
    // a member row in a room tagged with another org
    const other = await roomOf(fx.ORG_B, [fx.USER_B])
    await d('nivaro_chat_memberships').insert({ user: fx.USER_A, room: other })
    expect(await chat.canSeeRoom(ann, other)).toBe(false)
    expect(await chat.canSeeRoom(bob, other)).toBe(true)
  })

  it('a disabled or pending partner, or a partner of a disabled org, sees nothing', async () => {
    const room = await roomOf(fx.ORG_A, [fx.USER_A, fx.USER_A2, fx.USER_A3])
    expect(await chat.canSeeRoom(fx.asUser(fx.USER_A2), room)).toBe(false) // disabled member
    await d('nivaro_partner_members').where({ user_id: fx.USER_A3 }).update({ status: 'pending' })
    expect(await chat.canSeeRoom(fx.asUser(fx.USER_A3), room)).toBe(false)
    await d('nivaro_partner_orgs').where({ id: fx.ORG_A }).update({ status: 'disabled' })
    chat.clearChatCaches()
    expect(await chat.canSeeRoom(ann, room)).toBe(false)
  })

  it('staff see an outside room only as a member; admin without membership false', async () => {
    const room = await roomOf(fx.ORG_A, [fx.USER_A, fx.STAFF])
    expect(await chat.canSeeRoom(sam, room)).toBe(true)
    expect(await chat.canSeeRoom(ada, room)).toBe(false)
    expect(await chat.canSeeRoom(fx.asUser(fx.STAFF2, fx.STAFF_ROLE), room)).toBe(false)
    // even if someone made the channel open, staff without a membership stay out
    await d('nivaro_chat_channels')
      .where({ key: room.slice(3) })
      .update({ visibility: 'open' })
    chat.clearChatCaches()
    expect(await chat.canSeeRoom(ada, room)).toBe(false)
  })

  it('a lookup failure fails closed', async () => {
    const room = await roomOf(fx.ORG_A, [fx.USER_A, fx.STAFF])
    chat.clearChatCaches()
    const spy = vi.spyOn(d.client, 'acquireConnection').mockRejectedValue(new Error('db down'))
    expect(await chat.canSeeRoom(ann, room)).toBe(false)
    expect(await chat.canSeeRoom(sam, room)).toBe(false)
    spy.mockRestore()
  })

  it('a key shaped like an outside room without its side row is an ordinary channel', async () => {
    await d('nivaro_chat_channels').insert({
      key: 'out-0123456789ab',
      name: 'Plain',
      visibility: 'open'
    })
    expect(await chat.canSeeRoom(sam, 'ch:out-0123456789ab')).toBe(true)
    expect(await chat.canSeeRoom(ann, 'ch:out-0123456789ab')).toBe(false)
  })
})

describe('createOutsideRoom', () => {
  it('createOutsideRoom twice with the same uniqueKey answers the same room', async () => {
    const key = outside.outsideDmKey(fx.ORG_A, fx.STAFF, fx.USER_A)
    const input = {
      orgId: fx.ORG_A,
      kind: 'outside_dm' as const,
      name: 'Sam and Ann',
      memberIds: [fx.STAFF, fx.USER_A],
      createdBy: fx.STAFF,
      uniqueKey: key
    }
    const first = await outside.createOutsideRoom(input)
    const second = await outside.createOutsideRoom(input)
    expect(first.created).toBe(true)
    expect(first.room).toMatch(outside.OUTSIDE_ROOM_RE)
    expect(second).toEqual({ room: first.room, created: false })
    const ch = await d('nivaro_chat_channels')
      .where({ key: first.room.slice(3) })
      .first()
    expect(ch.visibility).toBe('private')
    expect(Boolean(ch.is_direct)).toBe(true)
    const members = await d('nivaro_chat_memberships').where({ room: first.room })
    expect(members.map((m) => String(m.user).toUpperCase()).sort()).toEqual(
      [fx.STAFF, fx.USER_A].map((v) => v.toUpperCase()).sort()
    )
    expect(outside.outsideDmKey(fx.ORG_A, fx.USER_A, fx.STAFF)).toBe(key)
  })

  it('outsideRoomOf reads the side row and answers null without a read for other keys', async () => {
    const room = await roomOf(fx.ORG_A, [fx.USER_A], 'outside_group')
    expect(await outside.outsideRoomOf(room)).toMatchObject({
      room,
      orgId: fx.ORG_A.toUpperCase(),
      kind: 'outside_group'
    })
    expect(await outside.outsideRoomOf('ch:general-stuff')).toBeNull()
    expect((await outside.outsideRoomsOfOrg(fx.ORG_A)).map((r) => r.room)).toEqual([room])
  })

  it('chatPartnerOf tells partners from staff', async () => {
    expect(await outside.chatPartnerOf(fx.STAFF)).toBeNull()
    expect(await outside.chatPartnerOf(fx.USER_A)).toEqual({
      state: 'active',
      orgId: fx.ORG_A.toUpperCase(),
      orgActive: true
    })
    expect((await outside.chatPartnerOf(fx.USER_A2))?.state).toBe('disabled')
  })
})
