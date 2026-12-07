import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from '../test/unit/services/chat-outside-fixture.js'

// Partner chat Task 5: staff routes for outside rooms (/api/chat/outside/*), the outside facts
// on the room list and member rows, and the compliance view's outside filter.

const holder = vi.hoisted(() => ({ db: null as unknown, me: '', admin: false }))
vi.mock('../db/index.js', () => {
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
const logActivity = vi.hoisted(() => vi.fn(async (_o?: unknown) => 1))
vi.mock('../services/activity.js', () => ({
  logActivity,
  logActivityThrottled: vi.fn(async () => 1)
}))
vi.mock('../middleware/authenticate.js', () => ({
  authenticate: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: holder.me, role: null, first_name: 'X', last_name: 'Y' }
    req.isAdmin = holder.admin
  },
  requireAdmin: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: holder.me, role: null }
    req.isAdmin = true
  }
}))

const outside = await import('../services/chat-outside.js')
const chat = await import('../services/chat.js')
const reach = await import('../services/partner/reach.js')
const cfg = await import('../services/partner/config.js')
const { chatRoutes } = await import('./chat.js')
const { chatAdminRoutes } = await import('./chat-admin.js')

let d: Knex
let app: FastifyInstance
const opened: Knex[] = []
let hook: string[] = []
const U = (v: string) => v.toUpperCase()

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
  logActivity.mockClear()
  await d('nivaro_partner_workspaces')
    .where({ workspace_id: fx.WS })
    .update({ branding: JSON.stringify({ member_noun: 'Vendor', member_noun_plural: 'vendors' }) })
  app = Fastify()
  await app.register(chatRoutes, { prefix: '/api/chat' })
  await app.register(chatAdminRoutes, { prefix: '/api/chat/admin' })
  await app.ready()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const dm = (userId: string) =>
  app.inject({ method: 'POST', url: '/api/chat/outside/dm', payload: { user_id: userId } })

describe('staff outside routes', () => {
  it('a staff member on the vendor bid may start a DM', async () => {
    const r = await dm(fx.USER_A)
    expect(r.statusCode).toBe(201)
    const { room, created } = r.json().data
    expect(created).toBe(true)
    expect(room).toMatch(outside.OUTSIDE_ROOM_RE)
    const members = await d('nivaro_chat_memberships').where({ room })
    expect(members.map((m) => U(m.user)).sort()).toEqual([U(fx.STAFF), U(fx.USER_A)].sort())
  })

  it('the same DM twice answers created:false (and puts a leaver back)', async () => {
    const first = (await dm(fx.USER_A)).json().data.room
    await d('nivaro_chat_memberships')
      .where({ room: first, user: U(fx.STAFF) })
      .del()
    const again = await dm(fx.USER_A)
    expect(again.json().data).toEqual({ room: first, created: false })
    expect(await d('nivaro_chat_memberships').where({ room: first })).toHaveLength(2)
  })

  it('an admin with visibility off is told TURN_ON_VISIBILITY', async () => {
    holder.me = fx.ADMIN
    holder.admin = true
    const r = await dm(fx.USER_A)
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('TURN_ON_VISIBILITY')
    const reachR = await app.inject({
      method: 'GET',
      url: `/api/chat/outside/reach?org_item=s1&workspace=${fx.WS}`
    })
    expect(reachR.json().data).toMatchObject({
      org_name: 'Acme',
      noun: 'Vendor',
      noun_plural: 'vendors',
      may_start: false,
      reason: 'TURN_ON_VISIBILITY'
    })
    // admins see who is there anyway
    expect(
      reachR
        .json()
        .data.members.map((m: { user_id: string }) => m.user_id)
        .sort()
    ).toEqual([U(fx.USER_A), U(fx.USER_A3)].sort())
  })

  it('reach by the linked item alone finds the one organisation', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/chat/outside/reach?org_item=s1' })
    expect(r.json().data).toMatchObject({ org_id: U(fx.ORG_A), may_start: true, reason: null })
    expect(
      (await app.inject({ method: 'GET', url: '/api/chat/outside/reach?org_item=nope' })).statusCode
    ).toBe(404)
  })

  it('staff the org may not reach see no people and cannot start', async () => {
    holder.me = fx.STAFF2
    const r = await app.inject({ method: 'GET', url: `/api/chat/outside/reach?org_id=${fx.ORG_A}` })
    expect(r.json().data).toMatchObject({ may_start: false, reason: 'NOT_REACHABLE', members: [] })
    expect((await dm(fx.USER_A)).json().code).toBe('NOT_REACHABLE')
  })

  it('a partner caller gets 404 on /outside/*', async () => {
    holder.me = fx.USER_A
    for (const [method, url, payload] of [
      ['GET', `/api/chat/outside/reach?org_id=${fx.ORG_A}`, undefined],
      ['POST', '/api/chat/outside/dm', { user_id: fx.USER_A3 }],
      ['POST', '/api/chat/outside/group', { org_id: fx.ORG_A, user_ids: [fx.USER_A3] }],
      ['POST', '/api/chat/outside/team', { org_id: fx.ORG_A }]
    ] as const) {
      const r = await app.inject({ method, url, payload: payload as never })
      expect(r.statusCode).toBe(404)
    }
  })

  it('a group takes only allowed people; the team room joins the caller', async () => {
    let r = await app.inject({
      method: 'POST',
      url: '/api/chat/outside/group',
      payload: { org_id: fx.ORG_A, user_ids: [fx.USER_A, fx.USER_B] }
    })
    expect(r.statusCode).toBe(403)
    expect(r.json().code).toBe('OUTSIDE_MEMBER_NOT_ALLOWED')
    r = await app.inject({
      method: 'POST',
      url: '/api/chat/outside/group',
      payload: { org_id: fx.ORG_A, user_ids: [fx.USER_A, fx.USER_A3], name: 'Roof bid' }
    })
    expect(r.statusCode).toBe(201)
    r = await app.inject({
      method: 'POST',
      url: '/api/chat/outside/team',
      payload: { org_id: fx.ORG_A }
    })
    expect(r.statusCode).toBe(200)
    const team = r.json().data.room
    expect((await outside.outsideRoomOf(team))?.kind).toBe('outside_team')
    expect(await chat.canSeeRoom(fx.asUser(fx.STAFF), team)).toBe(true)
    // the self-join is logged naming the organisation, and starts the read mark now (review M-1)
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'chat-outside-team-join',
        comment: expect.stringContaining('Acme')
      })
    )
    const mine = await d('nivaro_chat_memberships')
      .where({ room: team, user: U(fx.STAFF) })
      .first()
    expect(mine.last_read_at).not.toBeNull()
  })

  it('GET /rooms lists the outside room with outside.kind, org_name and read_only', async () => {
    const room = (await dm(fx.USER_A)).json().data.room
    await d('chat_messages').insert({
      room,
      message: 'hi',
      sender: U(fx.USER_A),
      date_created: new Date()
    })
    let r = await app.inject({ method: 'GET', url: '/api/chat/rooms' })
    let row = r.json().data.find((x: { room: string }) => x.room === room)
    expect(row.outside).toEqual({
      kind: 'outside_dm',
      org_id: U(fx.ORG_A),
      org_name: 'Acme',
      noun: 'Vendor',
      noun_plural: 'vendors',
      read_only: false,
      read_only_reason: null
    })
    expect(row.label).toBe('Ann Acme')
    hook = []
    reach.forgetPartnerReach()
    r = await app.inject({ method: 'GET', url: '/api/chat/rooms' })
    row = r.json().data.find((x: { room: string }) => x.room === room)
    expect(row.outside.read_only).toBe(true)
    expect(row.outside.read_only_reason).toBe('no_reach')
  })

  it('members of an outside room mark the vendor person with partner.org_name', async () => {
    const room = (await dm(fx.USER_A)).json().data.room
    const r = await app.inject({
      method: 'GET',
      url: `/api/chat/rooms/${encodeURIComponent(room)}/members`
    })
    const rows = r.json().data as Array<{ id: string; partner: unknown }>
    const ann = rows.find((x) => U(x.id) === U(fx.USER_A))
    const sam = rows.find((x) => U(x.id) === U(fx.STAFF))
    expect(ann?.partner).toEqual({
      org_id: U(fx.ORG_A),
      org_name: 'Acme',
      noun: 'Vendor',
      noun_plural: 'vendors'
    })
    expect(sam?.partner).toBeNull()
    const c = await app.inject({
      method: 'GET',
      url: `/api/chat/channels/${room.slice(3)}/members`
    })
    const crow = (c.json().data as Array<{ user: string; partner: unknown }>).find(
      (x) => U(x.user) === U(fx.USER_A)
    )
    expect(crow?.partner).toMatchObject({ org_name: 'Acme' })
  })

  it('room info shows a vendor person online from their own heartbeat store', async () => {
    const room = (await dm(fx.USER_A)).json().data.room
    const info = async () => {
      const r = await app.inject({
        method: 'GET',
        url: `/api/chat/rooms/${encodeURIComponent(room)}/info`
      })
      if (r.statusCode !== 200) throw new Error(`${r.statusCode} ${r.body}`)
      return r.json().data as {
        members: Array<{ id: string; online: boolean }>
        online_count: number
      }
    }
    let got = await info()
    expect(got.members.find((m) => U(m.id) === U(fx.USER_A))?.online).toBe(false)
    await d('nivaro_partner_presence').insert({
      user_id: fx.USER_A,
      org_id: fx.ORG_A,
      is_online: true,
      is_idle: false,
      last_seen: new Date(),
      last_active: new Date()
    })
    got = await info()
    expect(got.members.find((m) => U(m.id) === U(fx.USER_A))?.online).toBe(true)
    expect(got.online_count).toBeGreaterThanOrEqual(1)
  })

  it('compliance view ?outside=1 returns org_team messages for an admin and logs chat-admin-search', async () => {
    const team = await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'org_team',
      name: 'Acme team',
      memberIds: [fx.USER_A, fx.USER_A3],
      createdBy: null
    })
    await d('chat_messages').insert([
      { room: team.room, message: 'just us', sender: U(fx.USER_A), date_created: new Date() },
      { room: 'global', message: 'internal', sender: U(fx.STAFF), date_created: new Date() }
    ])
    holder.me = fx.ADMIN
    const r = await app.inject({ method: 'GET', url: '/api/chat/admin/messages?outside=1' })
    expect(r.statusCode).toBe(200)
    const rows = r.json().data as Array<{ room: string; outside: unknown; message: string }>
    expect(rows.map((x) => x.message)).toEqual(['just us'])
    expect(rows[0].outside).toEqual({ kind: 'org_team', org_name: 'Acme' })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'chat-admin-search' })
    )
  })
})
