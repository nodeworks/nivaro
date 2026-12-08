import Fastify from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Partner chat Task 4: the outside-room rules on the staff chat paths
// (services/chat-outside-rules.ts, chat-send.ts postInner / upsertMembership, routes/chat.ts,
// the huddle routes, the assistant).

const holder = vi.hoisted(() => ({ db: null as unknown, me: '', admin: false }))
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
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1),
  logActivityThrottled: vi.fn(async () => 1)
}))
vi.mock('../../../middleware/authenticate.js', () => ({
  authenticate: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: holder.me, role: null, first_name: 'X', last_name: 'Y' }
    req.isAdmin = holder.admin
  },
  requireAdmin: async () => undefined
}))
const bot = vi.hoisted(() => ({ handle: vi.fn(async (..._a: unknown[]) => undefined) }))
vi.mock('../../../services/chat-bot.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/chat-bot.js')>()),
  chatBotName: async () => 'Nova',
  botUserId: async () => 'B0000000-0000-4000-8000-0000000000b0',
  handleBotMention: bot.handle
}))

const outside = await import('../../../services/chat-outside.js')
const rules = await import('../../../services/chat-outside-rules.js')
const send = await import('../../../services/chat-send.js')
const chat = await import('../../../services/chat.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')
const { chatRoutes } = await import('../../../routes/chat.js')
const { chatHuddleRoutes } = await import('../../../routes/chat-huddle.js')
const { chatHuddleSfuRoutes } = await import('../../../routes/chat-huddle-sfu.js')

let d: Knex
const opened: Knex[] = []
const noop = () => {}
// The flow trigger at the very end of a fan-out logs an error here (no nivaro_flows table): a
// fan-out has finished once logError was called for it.
const logError = vi.fn()
const app = { log: { warn: noop, info: noop, error: logError, debug: noop } } as never
let hook: string[] = []

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  holder.me = fx.STAFF
  holder.admin = false
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  hook = [fx.STAFF]
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? hook : []))
  bot.handle.mockClear()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const staff = fx.asUser(fx.STAFF, fx.STAFF_ROLE)
const ann = fx.asUser(fx.USER_A)

function post(user: unknown, room: string, message: string, extra: Record<string, unknown> = {}) {
  const partner = (user as { id: string }).id.startsWith('a0')
  return send.postChatMessage(
    app,
    { user: user as never, isAdmin: false, ...(partner ? { partner: { orgId: fx.ORG_A } } : {}) },
    { room, message, ...extra }
  )
}

async function group(members: string[], kind: 'outside_group' | 'outside_dm' = 'outside_group') {
  return (
    await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind,
      name: 'Talk',
      memberIds: members,
      createdBy: fx.STAFF
    })
  ).room
}

const rows = (room: string) => d('chat_messages').where({ room })
const flush = () => new Promise((r) => setTimeout(r, 60))

describe('sends', () => {
  it('staff cannot post to dm:<staff>:<partner>', async () => {
    const room = `dm:${fx.STAFF.toUpperCase()}:${fx.USER_A.toUpperCase()}`
    await expect(post(staff, room, 'hi')).rejects.toMatchObject({
      code: 'PARTNER_USE_OUTSIDE_ROOM',
      statusCode: 409
    })
    expect(await rows(room)).toHaveLength(0)
  })

  it('a partner is never named in an internal room', async () => {
    await d('nivaro_chat_channels').insert({ key: 'open-one', name: 'Open', visibility: 'open' })
    await expect(
      post(staff, 'ch:open-one', 'see @Ann', { mentions: [fx.USER_A] })
    ).rejects.toMatchObject({ code: 'PARTNER_NOT_IN_INTERNAL_ROOMS', statusCode: 403 })
    expect(await rows('ch:open-one')).toHaveLength(0)
  })

  it('an unreachable staff member cannot send into an outside group', async () => {
    const room = await group([fx.USER_A, fx.STAFF2])
    await expect(post(fx.asUser(fx.STAFF2, fx.STAFF_ROLE), room, 'hi')).rejects.toMatchObject({
      code: 'OUTSIDE_NOT_REACHABLE'
    })
    expect(await rows(room)).toHaveLength(0)
    // a reachable one can
    await d('nivaro_chat_memberships').insert({ user: fx.STAFF, room })
    await post(staff, room, 'hello')
    expect(await rows(room)).toHaveLength(1)
  })

  it('an outside DM with staff no longer reachable is read-only both ways', async () => {
    const room = await group([fx.STAFF, fx.USER_A], 'outside_dm')
    await post(ann, room, 'question')
    await post(staff, room, 'answer')
    hook = []
    reach.forgetPartnerReach()
    await expect(post(ann, room, 'again?')).rejects.toMatchObject({ code: 'OUTSIDE_READ_ONLY' })
    await expect(post(staff, room, 'again!')).rejects.toMatchObject({ code: 'OUTSIDE_READ_ONLY' })
    expect(await rules.outsideReadOnlyFor(room, fx.USER_A)).toBe(true)
    expect(await rules.outsideReadOnlyFor(room, fx.STAFF)).toBe(true)
    expect(await rules.outsideReadOnlyState(room, fx.STAFF)).toEqual({
      read_only: true,
      reason: 'no_reach'
    })
    expect(await rows(room)).toHaveLength(2)
  })

  it('a DM whose partner side is disabled is read-only for staff', async () => {
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'active' })
    const room = await group([fx.STAFF, fx.USER_A2], 'outside_dm')
    await post(staff, room, 'hi')
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'disabled' })
    chat.clearChatCaches()
    await expect(post(staff, room, 'there?')).rejects.toMatchObject({
      code: 'OUTSIDE_PEER_INACTIVE'
    })
    expect(await rules.outsideReadOnlyState(room, fx.STAFF)).toEqual({
      read_only: true,
      reason: 'peer_off'
    })
  })

  it('a disabled org freezes every outside room', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    await d('nivaro_partner_orgs').where({ id: fx.ORG_A }).update({ status: 'disabled' })
    chat.clearChatCaches()
    await expect(post(staff, room, 'hi')).rejects.toMatchObject({ code: 'OUTSIDE_ORG_DISABLED' })
    // the partner cannot even see it
    await expect(post(ann, room, 'hi')).rejects.toMatchObject({ statusCode: 403 })
    // staff still read it
    expect(await chat.canSeeRoom(staff, room)).toBe(true)
    expect(await rules.outsideReadOnlyState(room, fx.STAFF)).toEqual({
      read_only: true,
      reason: 'org_off'
    })
  })

  it('a partner send never triggers the bot, a command or a poll', {
    timeout: 20_000
  }, async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    logError.mockClear()
    const row = await post(ann, room, '/poll x @Nova what is the margin?')
    expect(row.message).toBe('/poll x @Nova what is the margin?')
    expect(row.no_preview).toBe(true)
    await expect(post(ann, room, 'now', { urgent: true })).rejects.toMatchObject({
      code: 'URGENT_NOT_ALLOWED'
    })
    await vi.waitFor(() => expect(logError).toHaveBeenCalled(), { timeout: 15_000 })
    expect(bot.handle).not.toHaveBeenCalled()
    expect(await d('chat_messages').where({ room }).count({ n: '*' })).toEqual([{ n: 1 }])
  })

  it('the bot never answers in an outside room even when mentioned by staff', {
    timeout: 20_000
  }, async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    logError.mockClear()
    await post(staff, room, '@Nova what is the margin?')
    await vi.waitFor(() => expect(logError).toHaveBeenCalled(), { timeout: 15_000 })
    expect(bot.handle).not.toHaveBeenCalled()
    // control: in an internal channel the same mention reaches the assistant
    await d('nivaro_chat_channels').insert({ key: 'open-two', name: 'Open', visibility: 'open' })
    await post(staff, 'ch:open-two', '@Nova what is the margin?')
    await vi.waitFor(() => expect(bot.handle).toHaveBeenCalledTimes(1), { timeout: 15_000 })
    await flush()
    expect(bot.handle).toHaveBeenCalledTimes(1)
    expect(bot.handle.mock.calls[0]?.[2]).toBe('ch:open-two')
  })

  it('a platform line never posts into an outside room', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    await expect(
      send.postChatMessage(
        app,
        { user: null, system: true, skipVisibility: true, senderId: null },
        { room, message: 'Record changed' }
      )
    ).rejects.toMatchObject({ code: 'OUTSIDE_NOT_REACHABLE' })
  })

  it('outside room mentions are kept to its members', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    const row = await post(staff, room, 'hi', { mentions: [fx.USER_A, fx.STAFF2] })
    expect(row.mentions).toEqual([fx.USER_A.toUpperCase()])
  })
})

describe('memberships', () => {
  it('a partner id cannot join a group DM or an internal channel', async () => {
    expect(await rules.outsideMemberRefusal('', [fx.STAFF2, fx.USER_A])).toEqual({
      code: 'PARTNER_NOT_IN_INTERNAL_ROOMS',
      userIds: [fx.USER_A.toUpperCase()]
    })
    await d('nivaro_chat_channels').insert({ key: 'grp-1', name: 'G', visibility: 'private' })
    await expect(send.upsertMembership(fx.USER_A, 'ch:grp-1', {})).rejects.toMatchObject({
      code: 'PARTNER_NOT_IN_INTERNAL_ROOMS'
    })
    expect(await d('nivaro_chat_memberships').where({ room: 'ch:grp-1' })).toHaveLength(0)
    // group DM route
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const r = await a.inject({
      method: 'POST',
      url: '/api/chat/group-dm',
      payload: { user_ids: [fx.STAFF2, fx.USER_A] }
    })
    expect(r.statusCode).toBe(403)
    expect(r.json().code).toBe('PARTNER_NOT_IN_INTERNAL_ROOMS')
  })

  it('an outside room takes its org members and reachable staff only; org_team members only', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    expect(await rules.outsideMemberRefusal(room, [fx.USER_A3, fx.STAFF])).toBeNull()
    expect(await rules.outsideMemberRefusal(room, [fx.USER_B, fx.STAFF2, fx.USER_A2])).toEqual({
      code: 'OUTSIDE_MEMBER_NOT_ALLOWED',
      userIds: [fx.USER_B, fx.STAFF2, fx.USER_A2].map((v) => v.toUpperCase())
    })
    const team = (
      await outside.createOutsideRoom({
        orgId: fx.ORG_A,
        kind: 'org_team',
        name: 'Acme team',
        memberIds: [fx.USER_A],
        createdBy: null
      })
    ).room
    expect((await rules.outsideMemberRefusal(team, [fx.STAFF]))?.code).toBe(
      'OUTSIDE_MEMBER_NOT_ALLOWED'
    )
    // another org's person never gets a row
    await expect(send.upsertMembership(fx.USER_B, room, {})).rejects.toMatchObject({
      code: 'OUTSIDE_MEMBER_NOT_ALLOWED'
    })
  })

  it('the member routes refuse what the rules refuse and lock outside DMs', async () => {
    holder.admin = true
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const room = await group([fx.USER_A, fx.STAFF])
    const key = room.slice(3)
    let r = await a.inject({
      method: 'POST',
      url: `/api/chat/channels/${key}/members`,
      payload: { user_id: fx.STAFF2 }
    })
    expect(r.statusCode).toBe(403)
    expect(r.json().code).toBe('OUTSIDE_MEMBER_NOT_ALLOWED')
    // an admin who is not a member cannot touch it at all
    holder.me = fx.ADMIN
    r = await a.inject({
      method: 'POST',
      url: `/api/chat/channels/${key}/members`,
      payload: { user_id: fx.ADMIN }
    })
    expect(r.statusCode).toBe(403)
    expect(await chat.canSeeRoom(fx.asUser(fx.ADMIN, fx.ADMIN_ROLE), room)).toBe(false)
    holder.me = fx.STAFF
    const dm = await group([fx.STAFF, fx.USER_A], 'outside_dm')
    r = await a.inject({
      method: 'POST',
      url: `/api/chat/channels/${dm.slice(3)}/members`,
      payload: { user_id: fx.USER_A3 }
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('OUTSIDE_ROOM_LOCKED')
  })

  it('PATCH visibility on an outside channel is refused', async () => {
    holder.admin = true
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const room = await group([fx.USER_A, fx.STAFF])
    for (const body of [
      { visibility: 'open' },
      { role: fx.STAFF_ROLE },
      { default_roles: [fx.STAFF_ROLE] },
      { announce: true },
      { mention_policy: 'members' }
    ]) {
      const r = await a.inject({
        method: 'PATCH',
        url: `/api/chat/channels/${room.slice(3)}`,
        payload: body
      })
      expect(r.statusCode).toBe(409)
      expect(r.json().code).toBe('OUTSIDE_ROOM_LOCKED')
    }
    const ok = await a.inject({
      method: 'PATCH',
      url: `/api/chat/channels/${room.slice(3)}`,
      payload: { name: 'Roof quote' }
    })
    expect(ok.statusCode).toBe(200)
    const ch = await d('nivaro_chat_channels')
      .where({ key: room.slice(3) })
      .first()
    expect(ch.name).toBe('Roof quote')
    expect(ch.visibility).toBe('private')
  })

  it('a staff channel key shaped like an outside room is reserved', async () => {
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const r = await a.inject({
      method: 'POST',
      url: '/api/chat/channels',
      payload: { name: 'x', key: 'out-0123456789ab', visibility: 'private' }
    })
    expect(r.statusCode).toBe(409)
  })

  it('an admin adding staff to the team room keeps them on its staff list', async () => {
    holder.admin = true
    holder.me = fx.ADMIN
    const team = (
      await outside.createOutsideRoom({
        orgId: fx.ORG_A,
        kind: 'outside_team',
        name: 'EFP team',
        memberIds: [fx.USER_A, fx.ADMIN],
        createdBy: null
      })
    ).room
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const r = await a.inject({
      method: 'POST',
      url: `/api/chat/channels/${team.slice(3)}/members`,
      payload: { user_id: fx.STAFF2 }
    })
    expect(r.statusCode).toBe(201)
    expect(await reach.teamStaffOf(fx.ORG_A)).toEqual([fx.STAFF2.toUpperCase()])
    const rm = await a.inject({
      method: 'DELETE',
      url: `/api/chat/channels/${team.slice(3)}/members/${fx.STAFF2}`
    })
    expect(rm.statusCode).toBe(200)
    expect(await reach.teamStaffOf(fx.ORG_A)).toEqual([])
    // the org's own people stay
    const locked = await a.inject({
      method: 'DELETE',
      url: `/api/chat/channels/${team.slice(3)}/members/${fx.USER_A}`
    })
    expect(locked.statusCode).toBe(409)
  })
})

describe('edits, reactions and deletes (review M-1, M-8)', () => {
  it('a read-only outside DM refuses edits and reactions; an admin outside it cannot delete', async () => {
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const room = await group([fx.STAFF, fx.USER_A], 'outside_dm')
    const row = await post(staff, room, 'draft')
    hook = []
    reach.forgetPartnerReach()
    let r = await a.inject({
      method: 'PATCH',
      url: `/api/chat/messages/${row.id}`,
      payload: { message: 'changed' }
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('OUTSIDE_READ_ONLY')
    r = await a.inject({
      method: 'POST',
      url: `/api/chat/messages/${row.id}/reactions`,
      payload: { emoji: '👍' }
    })
    expect(r.statusCode).toBe(409)
    holder.me = fx.ADMIN
    holder.admin = true
    r = await a.inject({ method: 'DELETE', url: `/api/chat/messages/${row.id}` })
    expect(r.statusCode).toBe(403)
    expect((await d('chat_messages').where({ id: row.id }).first()).deleted_at).toBeNull()
  })
})

describe('deletes in a read-only outside DM (final review M-2)', () => {
  it('staff cannot delete their own message once the DM is read-only', async () => {
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const room = await group([fx.STAFF, fx.USER_A], 'outside_dm')
    const row = await post(staff, room, 'history')
    hook = []
    reach.forgetPartnerReach()
    const r = await a.inject({ method: 'DELETE', url: `/api/chat/messages/${row.id}` })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('OUTSIDE_READ_ONLY')
    expect((await d('chat_messages').where({ id: row.id }).first()).deleted_at).toBeNull()
    // reach back: the delete works
    hook = [fx.STAFF]
    reach.forgetPartnerReach()
    const ok = await a.inject({ method: 'DELETE', url: `/api/chat/messages/${row.id}` })
    expect(ok.statusCode).toBe(200)
  })
})

describe('huddles and polls', () => {
  // Vendor chat part 2 (Task 4) replaced part 1's OUTSIDE_HUDDLE_NOT_YET: an outside room's
  // huddle runs on the outside media server only, relay only.
  it('huddle start on an outside room: relay only, never the internal servers', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    const { isOutsideRoom } = await import('../../../services/huddle-outside.js')
    expect(await isOutsideRoom(room)).toBe(true)
    expect(await isOutsideRoom('ch:open-one')).toBe(false)
    const a = Fastify()
    await a.register(chatHuddleRoutes, { prefix: '/api/chat/huddle' })
    await a.register(chatHuddleSfuRoutes, { prefix: '/api/chat/huddle' })
    const r = await a.inject({
      method: 'GET',
      url: `/api/chat/huddle/ice?room=${encodeURIComponent(room)}`
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ iceServers: [], relay_only: true })
    // No outside media server on this instance: no token, and never the internal server's.
    const t = await a.inject({
      method: 'GET',
      url: `/api/chat/huddle/sfu-token?room=${encodeURIComponent(room)}&socket=S1`
    })
    expect(t.statusCode).toBe(404)
    expect(t.json().error).toBe('Calls with vendors are not set up on this instance')
  })

  it('a poll in an outside room is refused', async () => {
    const room = await group([fx.USER_A, fx.STAFF])
    const a = Fastify()
    await a.register(chatRoutes, { prefix: '/api/chat' })
    const r = await a.inject({
      method: 'POST',
      url: '/api/chat/polls',
      payload: { room, question: 'Q?', options: ['a', 'b'] }
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('OUTSIDE_ROOM_LOCKED')
  })
})
