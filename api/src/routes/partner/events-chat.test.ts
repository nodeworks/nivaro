import { randomBytes } from 'node:crypto'
import http from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  PARTNER_PROOF_HEADER,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../../services/partner-hosts.js'
import * as fx from '../../test/unit/services/chat-outside-fixture.js'

// Partner chat Task 6: chat and presence frames on GET /api/partner/events, over a real socket.
// Frames carry kinds and ids only, reach members of the room in the same organisation, never
// echo the caller's own typing, and presence lists only people the organisation may see.

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../db/index.js', () => {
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
vi.mock('../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(
    async (req: {
      headers: Record<string, string>
      user?: unknown
      authMethod?: string
      session?: unknown
    }) => {
      const id = req.headers['x-user']
      if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
      req.user = { id }
      req.authMethod = 'session'
      req.session = { sessionId: `sid-${id}` }
    }
  ),
  requireAuth: vi.fn()
}))
const ORGS: Record<string, string> = {
  [fx.USER_A]: fx.ORG_A,
  [fx.USER_A3]: fx.ORG_A,
  [fx.USER_B]: fx.ORG_B
}
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async (user: { id: string } | undefined) => {
    const org = user ? ORGS[user.id] : undefined
    return org
      ? {
          kind: 'partner',
          caller: {
            userId: user!.id,
            orgId: org,
            orgItemId: org === fx.ORG_A ? 's1' : 's2',
            workspaceId: fx.WS,
            isOrgAdmin: false
          }
        }
      : { kind: 'internal' }
  }),
  partnerMayOn: vi.fn(async () => null)
}))
vi.mock('../../services/socket-access.js', () => ({
  bindFromRequest: vi.fn(() => ({ kind: 'session', sid: 'sid' })),
  checkBind: vi.fn(async () => null)
}))
vi.mock('../../services/traffic-taps/realtime.js', () => ({ trackSse: vi.fn() }))

const redis = {
  incr: async () => 1,
  ttl: async () => 100,
  expire: async () => 1
}
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'

let app: FastifyInstance
let d: Knex
let port = 0
let room = ''
const bus = await import('../../services/partner/bus.js')
const live = await import('../../services/partner/chat-live.js')
const outside = await import('../../services/chat-outside.js')
const reach = await import('../../services/partner/reach.js')
const { PARTNER_FRAME_KEYS } = await import('../../services/partner/events.js')

beforeAll(async () => {
  d = await fx.chatFixtureDb()
  holder.db = d
  reach._setPartnerReachEnabledCheck(async () => true)
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? [fx.STAFF] : []))
  room = (
    await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_group',
      name: 'Roof',
      memberIds: [fx.USER_A, fx.STAFF],
      createdBy: fx.STAFF
    })
  ).room
  setStaticPartnerHostsForTest([{ host: HOST, workspace: fx.WS, routes: [] }], PROOF)
  const { partnerApiRoutes } = await import('./index.js')
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  port = (app.server.address() as { port: number }).port
}, 60_000)
afterAll(async () => {
  await app?.close()
  resetPartnerHostsForTest()
  await d.destroy()
})

function open(user: string) {
  const s = { text: '', req: null as http.ClientRequest | null }
  s.req = http.get(
    {
      host: '127.0.0.1',
      port,
      path: '/api/partner/events',
      headers: { host: HOST, [PARTNER_PROOF_HEADER]: PROOF, 'x-user': user }
    },
    (res) => {
      res.setEncoding('utf8')
      res.on('data', (c: string) => {
        s.text += c
      })
    }
  )
  return s
}

function frames(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>)
}

describe('chat frames on the partner stream', () => {
  it('a chat_message frame reaches a member of the same org only, with no text, sender or name', async () => {
    const ann = open(fx.USER_A)
    const amy = open(fx.USER_A3)
    const bob = open(fx.USER_B)
    await vi.waitFor(() => {
      for (const s of [ann, amy, bob]) expect(s.text).toContain(': connected')
    })
    await live.announceOutsideChat(room, 'message', fx.STAFF)
    await vi.waitFor(() => expect(ann.text).toContain('chat_message'))
    expect(ann.text).toContain(
      `event: chat_message\ndata: {"kind":"chat_message","room":"${room}","user":"${fx.STAFF.toUpperCase()}"}`
    )
    await live.announceOutsideChat(room, 'read', fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain('chat_read'))
    expect(frames(ann.text).find((f) => f.kind === 'chat_read')).toEqual({
      kind: 'chat_read',
      room,
      user: fx.USER_A.toUpperCase()
    })
    for (const f of frames(ann.text))
      for (const k of Object.keys(f)) expect(PARTNER_FRAME_KEYS).toContain(k)
    // the non-member and the other organisation heard nothing
    await new Promise((r) => setTimeout(r, 100))
    expect(amy.text).not.toContain('chat_')
    expect(bob.text).not.toContain('chat_')
    for (const s of [ann, amy, bob]) s.req?.destroy()
  })

  it("two people's messages merged in one batch never carry only the caller's own id", async () => {
    const ann = open(fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain(': connected'))
    const org = fx.ORG_A.toUpperCase()
    const msg = (userId: string) =>
      bus.emitPartnerEvent({ kind: 'chat', orgId: org, room, what: 'message', userId })
    // The first is taken by the drain at once; the next two wait together and merge.
    msg(fx.STAFF.toUpperCase())
    msg(fx.STAFF2.toUpperCase())
    msg(fx.USER_A.toUpperCase())
    await vi.waitFor(() =>
      expect(frames(ann.text).filter((f) => f.kind === 'chat_message')).toHaveLength(2)
    )
    const got = frames(ann.text).filter((f) => f.kind === 'chat_message')
    expect(got[0]).toEqual({ kind: 'chat_message', room, user: fx.STAFF.toUpperCase() })
    expect(got[1]).toEqual({ kind: 'chat_message', room })
    for (const f of got) expect(f.user).not.toBe(fx.USER_A.toUpperCase())
    ann.req?.destroy()
  })

  it('a person the caller may not reach: no read frame, no typing, no user on a message (review I-1)', async () => {
    const ann = open(fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain(': connected'))
    await live.announceOutsideChat(room, 'read', fx.STAFF2)
    await live.announceOutsideTyping(room, fx.STAFF2, 'start')
    await live.announceOutsideChat(room, 'message', fx.STAFF2)
    await vi.waitFor(() => expect(ann.text).toContain('chat_message'))
    await new Promise((r) => setTimeout(r, 50))
    const got = frames(ann.text)
    expect(got.filter((f) => f.kind === 'chat_read' || f.kind === 'chat_typing')).toEqual([])
    expect(got.find((f) => f.kind === 'chat_message')).toEqual({ kind: 'chat_message', room })
    ann.req?.destroy()
  })

  it('more than 200 waiting presence ids become one id-less frame (review M-4)', async () => {
    const ann = open(fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain(': connected'))
    const many = (n: number, p: string) =>
      Array.from({ length: n }, (_, i) => `${p}${String(i).padStart(4, '0')}`)
    // the first is taken by the drain at once; the next two wait together and merge past 200
    bus.emitPartnerEvent({ kind: 'presence', userIds: [fx.STAFF.toUpperCase()] })
    bus.emitPartnerEvent({ kind: 'presence', userIds: many(150, 'A') })
    bus.emitPartnerEvent({ kind: 'presence', userIds: many(150, 'B') })
    await vi.waitFor(() =>
      expect(frames(ann.text).filter((f) => f.kind === 'presence')).toHaveLength(2)
    )
    expect(frames(ann.text).filter((f) => f.kind === 'presence')[1]).toEqual({ kind: 'presence' })
    ann.req?.destroy()
  })

  it('rooms clears the membership memo', async () => {
    const amy = open(fx.USER_A3)
    await vi.waitFor(() => expect(amy.text).toContain(': connected'))
    await live.announceOutsideChat(room, 'message')
    await new Promise((r) => setTimeout(r, 80))
    expect(amy.text).not.toContain('chat_message')
    // Amy joins the room: the room list change makes the stream ask again
    await d('nivaro_chat_memberships').insert({ user: fx.USER_A3.toUpperCase(), room })
    await live.announceOutsideChat(room, 'rooms')
    await vi.waitFor(() => expect(amy.text).toContain('chat_rooms'))
    expect(amy.text).toContain('data: {"kind":"chat_rooms"}')
    await live.announceOutsideChat(room, 'message')
    await vi.waitFor(() => expect(amy.text).toContain('chat_message'))
    await d('nivaro_chat_memberships').where({ user: fx.USER_A3.toUpperCase(), room }).del()
    amy.req?.destroy()
  })

  it('typing from the caller is not echoed; others hear it', async () => {
    const ann = open(fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain(': connected'))
    await live.announceOutsideTyping(room, fx.USER_A, 'start')
    await live.announceOutsideTyping(room, fx.STAFF, 'start')
    await vi.waitFor(() => expect(ann.text).toContain('chat_typing'))
    const typing = frames(ann.text).filter((f) => f.kind === 'chat_typing')
    expect(typing).toEqual([
      { kind: 'chat_typing', room, user: fx.STAFF.toUpperCase(), state: 'start' }
    ])
    ann.req?.destroy()
  })

  it('presence frames list only allowed staff and own-org members', async () => {
    const ann = open(fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain(': connected'))
    live.announcePresenceToPartners([fx.STAFF2, fx.USER_B, fx.USER_A])
    await new Promise((r) => setTimeout(r, 80))
    expect(ann.text).not.toContain('presence')
    live.announcePresenceToPartners([fx.STAFF, fx.USER_A3, fx.STAFF2, fx.USER_B, fx.USER_A])
    await vi.waitFor(() => expect(ann.text).toContain('event: presence'))
    expect(frames(ann.text).find((f) => f.kind === 'presence')).toEqual({
      kind: 'presence',
      users: [fx.USER_A3.toUpperCase(), fx.STAFF.toUpperCase()].sort()
    })
    ann.req?.destroy()
  })

  it('an event for a room the bus cannot parse never reaches a stream', () => {
    expect(
      bus.parseEvent({ kind: 'chat', orgId: fx.ORG_A, room: 'global', what: 'message' })
    ).toBeNull()
  })

  // Vendor chat part 2 (Task 5): huddles and ringing, value-free.
  it('a chat_huddle frame reaches members of the same org only, keys {kind, room}', async () => {
    const ann = open(fx.USER_A)
    const amy = open(fx.USER_A3)
    const bob = open(fx.USER_B)
    await vi.waitFor(() => {
      for (const s of [ann, amy, bob]) expect(s.text).toContain(': connected')
    })
    await live.announceOutsideChat(room, 'huddle')
    await vi.waitFor(() => expect(ann.text).toContain('chat_huddle'))
    expect(frames(ann.text).filter((f) => f.kind === 'chat_huddle')).toEqual([
      { kind: 'chat_huddle', room }
    ])
    await new Promise((r) => setTimeout(r, 80))
    expect(amy.text).not.toContain('chat_huddle')
    expect(bob.text).not.toContain('chat_huddle')
    for (const s of [ann, amy, bob]) s.req?.destroy()
  })

  it('chat_ring reaches only the rung person, and only while a member', async () => {
    const ann = open(fx.USER_A)
    const amy = open(fx.USER_A3)
    await vi.waitFor(() => {
      for (const s of [ann, amy]) expect(s.text).toContain(': connected')
    })
    await live.announceOutsideRing(room, fx.USER_A)
    await vi.waitFor(() => expect(ann.text).toContain('chat_ring'))
    expect(frames(ann.text).filter((f) => f.kind === 'chat_ring')).toEqual([
      { kind: 'chat_ring', room }
    ])
    // Amy is not a member: a ring addressed to her is never sent.
    await live.announceOutsideRing(room, fx.USER_A3)
    // an internal room is never announced
    await live.announceOutsideRing('ch:general', fx.USER_A)
    await new Promise((r) => setTimeout(r, 80))
    expect(amy.text).not.toContain('chat_ring')
    expect(frames(ann.text).filter((f) => f.kind === 'chat_ring')).toHaveLength(1)
    for (const s of [ann, amy]) s.req?.destroy()
  })
})
