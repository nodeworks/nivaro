import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PARTNER_PROOF_HEADER,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../../services/partner-hosts.js'
import * as fx from '../../test/unit/services/chat-outside-fixture.js'

// Vendor chat part 2 (Task 6): the partner huddle doorway /api/partner/chat/huddle/*, on a partner
// host, as a partner of org A (Ann). Every call re-judges the room; a seat is the caller's own or
// it does not exist; outside rooms are always on the outside media server, relay only.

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
  authenticate: vi.fn(async (req: { headers: Record<string, string>; user?: unknown }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
    req.user = { id, first_name: 'Ann', last_name: 'Acme', status: 'active' }
  }),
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
vi.mock('../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1),
  logActivityThrottled: vi.fn(async () => 1)
}))
const sfu = vi.hoisted(() => ({
  removed: [] as unknown[][],
  deleted: [] as unknown[][],
  created: [] as unknown[][],
  createFails: false
}))
vi.mock('../../services/huddle-sfu.js', async (orig) => ({
  ...(await orig<typeof import('../../services/huddle-sfu.js')>()),
  sfuRemoveParticipant: vi.fn(async (...a: unknown[]) => {
    sfu.removed.push(a)
  }),
  sfuCreateRoom: vi.fn(async (...a: unknown[]) => {
    if (sfu.createFails) throw new Error('refused')
    sfu.created.push(a)
  }),
  sfuDeleteRoom: vi.fn(async (...a: unknown[]) => {
    sfu.deleted.push(a)
  })
}))
const settingsHolder = vi.hoisted(() => ({ outside: true }))
vi.mock('../../services/huddle-settings.js', async (orig) => {
  const real = await orig<typeof import('../../services/huddle-settings.js')>()
  return {
    ...real,
    getHuddleSettings: async () =>
      real.normalizeHuddleSettings({
        livekit_url: 'wss://inside.example',
        livekit_api_key: 'ik',
        livekit_api_secret: 'is',
        ...(settingsHolder.outside
          ? {
              outside_livekit_url: 'wss://vendors.example',
              outside_livekit_api_key: 'ok',
              outside_livekit_api_secret: 'os'
            }
          : {})
      })
  }
})
const staffNotices = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
vi.mock('../../services/notification-channels.js', () => ({
  notifyUser: vi.fn(async (_app: unknown, id: string, n: Record<string, unknown>) => {
    staffNotices.push([id, n])
  })
}))
const partnerNotices = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
vi.mock('../../services/partner/notify.js', async (orig) => ({
  ...(await orig<typeof import('../../services/partner/notify.js')>()),
  notifyPartnerOrg: vi.fn(async (_app: unknown, orgId: string, ev: Record<string, unknown>) => {
    partnerNotices.push([orgId, ev])
    return 1
  })
}))

/** An in-memory ioredis slice: counters, strings, hashes, sorted sets. */
function fakeRedis() {
  const store = new Map<string, unknown>()
  const z = (k: string) => (store.get(k) as Map<string, number>) ?? new Map<string, number>()
  const h = (k: string) => (store.get(k) as Map<string, string>) ?? new Map<string, string>()
  return {
    store,
    async incr(k: string) {
      const n = Number(store.get(k) ?? 0) + 1
      store.set(k, String(n))
      return n
    },
    async ttl() {
      return 50
    },
    async expire() {
      return 1
    },
    async publish() {
      return 0
    },
    async zadd(k: string, score: number, m: string) {
      const s = z(k)
      s.set(m, score)
      store.set(k, s)
    },
    async zrem(k: string, m: string) {
      z(k).delete(m)
    },
    async zremrangebyscore(k: string, _min: unknown, max: number | string) {
      const s = z(k)
      for (const [m, sc] of s) if (sc <= Number(max)) s.delete(m)
    },
    async zrange(k: string) {
      return [...z(k).entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m)
    },
    async zcard(k: string) {
      return z(k).size
    },
    async hset(k: string, f: string, v: string) {
      const m = h(k)
      m.set(f, v)
      store.set(k, m)
    },
    async hget(k: string, f: string) {
      return h(k).get(f) ?? null
    },
    async hdel(k: string, f: string) {
      h(k).delete(f)
    },
    async hgetall(k: string) {
      return Object.fromEntries(h(k))
    },
    async set(k: string, v: string, ...opts: unknown[]) {
      if (opts.includes('NX') && store.has(k)) return null
      store.set(k, v)
      return 'OK'
    },
    async get(k: string) {
      const v = store.get(k)
      return typeof v === 'string' ? v : null
    },
    async mget(...ks: string[]) {
      return ks.map((k) => {
        const v = store.get(k)
        return typeof v === 'string' ? v : null
      })
    },
    async del(...ks: string[]) {
      for (const k of ks) store.delete(k)
      return ks.length
    }
  }
}

const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const redis = fakeRedis()
const sent: Array<[string, string, unknown]> = []
const io = {
  to: (room: string) => ({
    emit: (ev: string, payload: unknown) => {
      sent.push([room, ev, payload])
    }
  })
}

const outside = await import('../../services/chat-outside.js')
const chat = await import('../../services/chat.js')
const reach = await import('../../services/partner/reach.js')
const cfg = await import('../../services/partner/config.js')
const bus = await import('../../services/partner/bus.js')
const { verifyLiveKitToken } = await import('../../services/huddle-sfu.js')
const { clearRingTimersForTests } = await import('../../services/huddle-ring.js')
const { PARTNER_HUDDLE_RATE_MAX, PARTNER_HUDDLE_READ_MAX } = await import(
  '../../services/partner/huddle-rate.js'
)
const { PARTNER_CHAT_RATE_MAX } = await import('../../services/partner/chat-limit.js')

let app: FastifyInstance
let d: Knex
let hook: string[] = []
const hdr = (user?: string, host = HOST) => ({
  host,
  [PARTNER_PROOF_HEADER]: PROOF,
  ...(user ? { 'x-user': user } : {})
})
const events: unknown[] = []
let off: () => void = () => {}

beforeAll(async () => {
  setStaticPartnerHostsForTest([{ host: HOST, workspace: fx.WS, routes: [] }], PROOF)
  const { partnerErrorHandler, partnerHostOnly, partnerNotFound } = await import('./guard.js')
  const { partnerChatHuddleRoutes } = await import('./chat-huddle.js')
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  app.decorate('io', io as never)
  await app.register(
    async (scope) => {
      scope.setErrorHandler(partnerErrorHandler)
      scope.setNotFoundHandler(partnerNotFound)
      scope.addHook('onRoute', (r) => {
        const given = r.onRequest
        const list = given == null ? [] : Array.isArray(given) ? [...given] : [given]
        r.onRequest = [partnerHostOnly as never, ...list]
      })
      await scope.register(partnerChatHuddleRoutes)
    },
    { prefix: '/api/partner' }
  )
  await app.ready()
}, 60_000)
afterAll(async () => {
  off()
  clearRingTimersForTests()
  await app?.close()
  resetPartnerHostsForTest()
})

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  hook = [fx.STAFF]
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? hook : []))
  redis.store.clear()
  sent.length = 0
  sfu.removed.length = 0
  sfu.deleted.length = 0
  sfu.created.length = 0
  sfu.createFails = false
  staffNotices.length = 0
  partnerNotices.length = 0
  settingsHolder.outside = true
  clearRingTimersForTests()
  events.length = 0
  off()
  off = bus.onPartnerEvent((e) => events.push(e))
})

async function room(
  kind: 'outside_group' | 'outside_dm' | 'org_team',
  members: string[],
  orgId = fx.ORG_A
) {
  return (
    await outside.createOutsideRoom({
      orgId,
      kind,
      name: 'Roof',
      memberIds: members,
      createdBy: fx.STAFF
    })
  ).room
}
const base = '/api/partner/chat/huddle'
const post = (path: string, payload: unknown, user = fx.USER_A, host = HOST) =>
  app.inject({
    method: 'POST',
    url: `${base}${path}`,
    headers: hdr(user, host),
    payload: payload as never
  })
const get = (path: string, user = fx.USER_A) =>
  app.inject({ method: 'GET', url: `${base}${path}`, headers: hdr(user) })
const presence = async (r: string, user = fx.USER_A) =>
  ((await get(`/presence?room=${encodeURIComponent(r)}`, user)).json().data?.peers ?? []) as Array<{
    socket: string
    user: string
  }>

describe('only a relay-capable client may call (review I-2)', () => {
  it('a join or token without the relay signal is refused update-needed', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const old = await post('/join', { room: r })
    expect(old.statusCode).toBe(409)
    expect(old.json()).toEqual({
      error: { code: 'HUDDLE_REFUSED', message: 'Not available.', reason: 'update-needed' }
    })
    expect(await presence(r)).toEqual([])
    expect((await post('/join', { room: r, relay: 'yes' })).statusCode).toBe(409)
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    const tok = await get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}`)
    expect(tok.statusCode).toBe(409)
    expect(tok.json().error.reason).toBe('update-needed')
  })
})

describe('partner huddle doorway', () => {
  it('joins an outside room the vendor is a member of, always on the SFU', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const res = await post('/join', { room: r, relay: true })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      mode: 'sfu',
      peers: [],
      self: expect.stringMatching(/^partner:[0-9a-f-]{36}$/)
    })
    // Staff with the room open hear the roster; the vendor stream hears a chat_huddle event.
    expect(sent.some(([to, ev]) => to === `chat:${r}` && ev === 'huddle:peers')).toBe(true)
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: 'chat',
        orgId: fx.ORG_A.toUpperCase(),
        room: r,
        what: 'huddle'
      })
    )
    // No platform line ever posts into an outside room.
    expect(await d('chat_messages').where({ room: r })).toHaveLength(0)
    const peers = await presence(r)
    expect(peers.map((p) => p.socket)).toEqual([res.json().data.self])
  })

  it("404s an internal room and another org's room", async () => {
    await d('nivaro_chat_channels').insert({
      key: 'general-internal',
      name: 'G',
      visibility: 'open'
    })
    const other = await room('outside_group', [fx.USER_B, fx.STAFF], fx.ORG_B)
    for (const r of ['ch:general-internal', other, 'ch:out-bbbbbbbbbbbb', 'global', 'dm:A:B']) {
      const res = await post('/join', { room: r, relay: true })
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
    }
  })

  it('a refused join answers 409 HUDDLE_REFUSED with its reason', async () => {
    settingsHolder.outside = false
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const res = await post('/join', { room: r, relay: true })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({
      error: { code: 'HUDDLE_REFUSED', message: 'Not available.', reason: 'outside-media-off' }
    })
    expect(await presence(r)).toEqual([])
  })

  it("404s a seat that is not the caller's (ping, state, leave, token)", async () => {
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    const guessed = 'partner:00000000-0000-4000-8000-000000000000'
    for (const s of [seat, guessed]) {
      expect((await post('/ping', { room: r, seat: s }, fx.USER_A3)).statusCode).toBe(404)
      expect((await post('/state', { room: r, seat: s, muted: true }, fx.USER_A3)).statusCode).toBe(
        404
      )
      expect((await post('/leave', { room: r, seat: s }, fx.USER_A3)).statusCode).toBe(404)
      expect(
        (
          await get(
            `/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(s)}&relay=1`,
            fx.USER_A3
          )
        ).statusCode
      ).toBe(404)
    }
    // a staff socket id is never a partner seat
    expect((await post('/ping', { room: r, seat: 'S1' })).statusCode).toBe(404)
    const peers = await presence(r)
    expect(peers.map((p) => p.socket)).toEqual([seat])
    expect(peers[0]).toMatchObject({ muted: false })
  })

  it('pings, changes state and leaves its own seat', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    expect((await post('/ping', { room: r, seat })).statusCode).toBe(204)
    const st = await post('/state', {
      room: r,
      seat,
      muted: true,
      screen: true,
      camera: true,
      hand: true
    })
    expect(st.statusCode).toBe(204)
    const [me] = (await presence(r)) as Array<Record<string, unknown>>
    expect(me).toMatchObject({ muted: true, screen: true })
    expect(me.cam).toEqual(expect.any(String))
    expect(me.hand_at).toEqual(expect.any(Number))
    expect((await post('/state', { room: r, seat, camera: false, hand: false })).statusCode).toBe(
      204
    )
    const [again] = (await presence(r)) as Array<Record<string, unknown>>
    expect(again).toMatchObject({ cam: null, hand_at: null })
    expect((await post('/state', { room: r, seat, muted: 'yes' })).statusCode).toBe(400)
    expect((await post('/leave', { room: r, seat })).statusCode).toBe(204)
    expect(await presence(r)).toEqual([])
    // the huddle ended: its LiveKit room on the OUTSIDE server was closed
    expect(sfu.deleted.at(-1)?.[0]).toMatchObject({ livekit_url: 'wss://vendors.example' })
  })

  it('an access-loss eviction moves the call to a fresh media room (review I-A)', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    const a = (await post('/join', { room: r, relay: true })).json().data.self as string
    const b = (await post('/join', { room: r, relay: true }, fx.USER_A3)).json().data.self as string
    const tokenFor = (seat: string, user: string) =>
      get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`, user)
    const before = (await tokenFor(b, fx.USER_A3)).json().data.room as string
    sfu.deleted.length = 0
    await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
    chat.clearChatCaches()
    expect((await post('/ping', { room: r, seat: a })).statusCode).toBe(404)
    // The old media room is closed for everyone in it (the evicted person's kept token names it).
    expect(sfu.deleted.map((x) => x[1])).toContain(before)
    // The remaining seat gets a token for a NEW room; the evicted seat gets none.
    const after = await tokenFor(b, fx.USER_A3)
    expect(after.statusCode).toBe(200)
    expect(after.json().data.room).not.toBe(before)
    expect(after.json().data.room.slice(0, 16)).toBe(before.slice(0, 16)) // same nvr-o<tag>-
    expect((await tokenFor(a, fx.USER_A)).statusCode).toBe(404)
  })

  it('a tag change mid-call: the recorded old room is still the one closed on eviction', async () => {
    const { config } = await import('../../config.js')
    const was = config.ADMIN_URL
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    const a = (await post('/join', { room: r, relay: true })).json().data.self as string
    const b = (await post('/join', { room: r, relay: true }, fx.USER_A3)).json().data.self as string
    const tokenFor = (seat: string, user: string) =>
      get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`, user)
    const before = (await tokenFor(b, fx.USER_A3)).json().data.room as string
    try {
      // The environment's address (part of the tag) changes while the call runs.
      ;(config as { ADMIN_URL: string }).ADMIN_URL = 'https://moved.example'
      // The running call keeps its recorded room: a token now still names it.
      expect((await tokenFor(a, fx.USER_A)).json().data.room).toBe(before)
      sfu.deleted.length = 0
      await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
      chat.clearChatCaches()
      expect((await post('/ping', { room: r, seat: a })).statusCode).toBe(404)
      // The old-tag room is what gets closed; the call moves to a room under the new tag.
      expect(sfu.deleted.map((x) => x[1])).toContain(before)
      const after = (await tokenFor(b, fx.USER_A3)).json().data.room as string
      expect(after.slice(0, 16)).not.toBe(before.slice(0, 16))
    } finally {
      ;(config as { ADMIN_URL: string }).ADMIN_URL = was
    }
  })

  it('record lost + tag change mid-call: the eviction closes every room the call could be in', async () => {
    const { config } = await import('../../config.js')
    const was = config.ADMIN_URL
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    const a = (await post('/join', { room: r, relay: true })).json().data.self as string
    const b = (await post('/join', { room: r, relay: true }, fx.USER_A3)).json().data.self as string
    const tokenFor = (seat: string, user: string) =>
      get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`, user)
    const before = (await tokenFor(b, fx.USER_A3)).json().data.room as string
    try {
      ;(config as { ADMIN_URL: string }).ADMIN_URL = 'https://moved-again.example'
      // The record expired / was lost while the call ran.
      redis.store.delete('nvr:huddle:-:outside-rooms')
      sfu.deleted.length = 0
      await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
      chat.clearChatCaches()
      expect((await post('/ping', { room: r, seat: a })).statusCode).toBe(404)
      // No guess: the real (old-tag) room is closed, and the current-tag name too.
      const closed = sfu.deleted.map((x) => x[1] as string)
      expect(closed).toContain(before)
      expect(closed.some((n) => n.slice(0, 16) !== before.slice(0, 16))).toBe(true)
      // The call moved to a fresh, recorded room the remaining seat can get a token for.
      const after = await tokenFor(b, fx.USER_A3)
      expect(after.statusCode).toBe(200)
      expect(after.json().data.room).not.toBe(before)
    } finally {
      ;(config as { ADMIN_URL: string }).ADMIN_URL = was
    }
  })

  it('a token for a live call with no room record moves the call instead of guessing', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    await post('/join', { room: r, relay: true })
    const b = (await post('/join', { room: r, relay: true }, fx.USER_A3)).json().data.self as string
    const tokenFor = () =>
      get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(b)}&relay=1`, fx.USER_A3)
    const before = (await tokenFor()).json().data.room as string
    redis.store.delete('nvr:huddle:-:outside-rooms')
    sfu.deleted.length = 0
    const res = await tokenFor()
    expect(res.statusCode).toBe(200)
    expect(res.json().data.room).not.toBe(before)
    expect(sfu.deleted.map((x) => x[1])).toContain(before)
    // …and the new room is recorded: the next token names it again.
    expect((await tokenFor()).json().data.room).toBe(res.json().data.room)
  })

  it('a token is handed out only after its room was made on the media server (review I-B)', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    const url = `/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`
    const res = await get(url)
    expect(res.statusCode).toBe(200)
    expect(sfu.created.at(-1)?.[1]).toBe(res.json().data.room)
    sfu.createFails = true
    const refused = await get(url)
    expect(refused.statusCode).toBe(503)
    expect(JSON.stringify(refused.json())).not.toMatch(/"token"/)
  })

  it("presence names the call's current media room, so a vendor follows a move (review I-B)", async () => {
    const r = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    const a = (await post('/join', { room: r, relay: true })).json().data.self as string
    const b = (await post('/join', { room: r, relay: true }, fx.USER_A3)).json().data.self as string
    const tokenRoom = async () =>
      (
        await get(
          `/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(b)}&relay=1`,
          fx.USER_A3
        )
      ).json().data.room as string
    const mediaRoom = async () =>
      (await get(`/presence?room=${encodeURIComponent(r)}`, fx.USER_A3)).json().data.media_room
    const before = await tokenRoom()
    expect(await mediaRoom()).toBe(before)
    await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
    chat.clearChatCaches()
    expect((await post('/ping', { room: r, seat: a })).statusCode).toBe(404)
    const now = await mediaRoom()
    expect(now).not.toBe(before)
    expect(now).toBe(await tokenRoom())
  })

  it('evicts on the next ping once access is lost', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
    chat.clearChatCaches()
    expect((await post('/ping', { room: r, seat })).statusCode).toBe(404)
    expect(sfu.removed).toContainEqual([
      expect.objectContaining({ livekit_url: 'wss://vendors.example' }),
      expect.any(String),
      `${fx.USER_A}#${seat}`
    ])
    const staffPeers = (sent.filter(([, ev]) => ev === 'huddle:peers').at(-1)?.[2] ?? {}) as {
      peers?: unknown[]
    }
    expect(staffPeers.peers).toEqual([])
  })

  it('a second tab takes the seat; the first seat is gone from presence', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const first = (await post('/join', { room: r, relay: true })).json().data.self as string
    const second = (await post('/join', { room: r, relay: true })).json().data.self as string
    expect(second).not.toBe(first)
    expect((await presence(r)).map((p) => p.socket)).toEqual([second])
    // The old tab learns at once through chat_huddle, and its next ping says the seat is gone.
    expect(events.filter((e) => (e as { what?: string }).what === 'huddle').length).toBeGreaterThan(
      1
    )
    expect((await post('/ping', { room: r, seat: first })).statusCode).toBe(404)
    expect(sfu.removed.some((a) => a[2] === `${fx.USER_A}#${first}`)).toBe(true)
  })

  it('answers 429 HUDDLE_RATE_LIMITED past 60 calls a minute', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    let last = 0
    for (let i = 0; i < PARTNER_HUDDLE_RATE_MAX; i++)
      last = (await post('/ping', { room: r, seat })).statusCode
    expect(last).toBe(429)
    const res = await post('/ping', { room: r, seat })
    expect(res.statusCode).toBe(429)
    expect(res.json().error.code).toBe('HUDDLE_RATE_LIMITED')
  })

  it("mints a relay-only outside token only for the caller's own seat", async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    const res = await get(
      `/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`
    )
    expect(res.statusCode).toBe(200)
    const t = res.json().data
    expect(t).toMatchObject({
      url: 'wss://vendors.example',
      identity: `${fx.USER_A}#${seat}`,
      ttl_s: 120,
      relay_only: true
    })
    const claims = verifyLiveKitToken(t.token, 'os')
    expect(claims?.video.canPublishSources).toEqual(['microphone', 'camera', 'screen_share'])
    expect(claims?.video.roomAdmin).toBeUndefined()
    // never signed with the internal server's secret
    expect(verifyLiveKitToken(t.token, 'is')).toBeNull()
  })

  it('refuses on a non-partner host and for staff sessions', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    expect(
      (await post('/join', { room: r, relay: true }, fx.USER_A, 'efp.example.com')).statusCode
    ).toBe(404)
    expect((await post('/join', { room: r, relay: true }, fx.STAFF)).statusCode).toBe(404)
    expect((await post('/join', { room: r, relay: true }, '')).statusCode).toBe(401)
  })

  it('a vendor org team room is open to its members', async () => {
    const r = await room('org_team', [fx.USER_A, fx.USER_A3])
    const res = await post('/join', { room: r, relay: true })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.mode).toBe('sfu')
  })

  it('a malformed body is INVALID', async () => {
    expect((await post('/join', { room: 1 })).statusCode).toBe(400)
    expect((await post('/join', { room: 'ch:out-0123456789ab', extra: 1 })).statusCode).toBe(400)
  })

  it('a read-only outside DM takes no call: refused read-only on join, ping, state and token', async () => {
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    // Sam is no longer reachable staff for org A: the DM is read-only both ways.
    const readOnly = () => {
      hook = []
      reach._resetPartnerReach()
      reach._setPartnerReachEnabledCheck(async () => true)
      reach.registerPartnerReach('ext', async () => hook)
      chat.clearChatCaches()
    }
    const refusedReadOnly = (res: { statusCode: number; json(): { error: unknown } }) => {
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toEqual({
        code: 'HUDDLE_REFUSED',
        message: 'Not available.',
        reason: 'read-only'
      })
    }
    readOnly()
    refusedReadOnly(await post('/ping', { room: r, seat }))
    // the seat left and the media server dropped it
    expect(sfu.removed.some((a) => a[2] === `${fx.USER_A}#${seat}`)).toBe(true)
    expect(await presence(r)).toEqual([])
    refusedReadOnly(await post('/join', { room: r, relay: true }))
    // a seat taken before the room went read-only: state and token refuse it the same way
    hook = [fx.STAFF]
    reach._resetPartnerReach()
    reach._setPartnerReachEnabledCheck(async () => true)
    reach.registerPartnerReach('ext', async () => hook)
    chat.clearChatCaches()
    const s2 = (await post('/join', { room: r, relay: true })).json().data.self as string
    readOnly()
    refusedReadOnly(await post('/state', { room: r, seat: s2, muted: true }))
    const s3seat = s2
    expect((await post('/ping', { room: r, seat: s3seat })).statusCode).toBe(404) // already gone
  })

  it('a read-only room refuses the token with read-only', async () => {
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    hook = []
    reach._resetPartnerReach()
    reach._setPartnerReachEnabledCheck(async () => true)
    reach.registerPartnerReach('ext', async () => hook)
    chat.clearChatCaches()
    const res = await get(
      `/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toMatchObject({ code: 'HUDDLE_REFUSED', reason: 'read-only' })
  })

  it('real access loss stays a 404, not read-only', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
    chat.clearChatCaches()
    expect((await post('/state', { room: r, seat, muted: true })).statusCode).toBe(404)
  })

  it('staff hear vendor roster changes through the socket server that is live NOW', async () => {
    const { setIo } = await import('../../services/io-holder.js')
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    await post('/join', { room: r, relay: true })
    const later: Array<[string, string]> = []
    setIo({ to: (to: string) => ({ emit: (ev: string) => later.push([to, ev]) }) } as never)
    try {
      const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
      expect(later).toContainEqual([`chat:${r}`, 'huddle:peers'])
      later.length = 0
      await post('/leave', { room: r, seat })
      expect(later).toContainEqual([`chat:${r}`, 'huddle:peers'])
    } finally {
      setIo(null as never)
    }
  })

  it('a leave never spends the huddle limiter (a goodbye always lands)', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    for (let i = 0; i < PARTNER_HUDDLE_RATE_MAX; i++) await post('/ping', { room: r, seat })
    expect((await post('/ping', { room: r, seat })).statusCode).toBe(429)
    expect((await post('/leave', { room: r, seat })).statusCode).toBe(204)
    expect(await presence(r)).toEqual([])
  })

  it('presence reads never spend the huddle limiter', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    for (let i = 0; i < PARTNER_HUDDLE_RATE_MAX + 5; i++)
      expect((await get(`/presence?room=${encodeURIComponent(r)}`)).statusCode).toBe(200)
    expect((await post('/ping', { room: r, seat })).statusCode).toBe(204)
  })

  it('a live call never spends the chat budget (review M-1): chat cannot drop the call', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    // The person's chat budget is spent (a lively conversation).
    redis.store.set(`nvr:partner-chat::${fx.USER_A.toLowerCase()}`, String(PARTNER_CHAT_RATE_MAX))
    expect((await post('/ping', { room: r, seat })).statusCode).toBe(204)
    expect((await post('/state', { room: r, seat, muted: true })).statusCode).toBe(204)
    expect(
      (await get(`/token?room=${encodeURIComponent(r)}&seat=${encodeURIComponent(seat)}&relay=1`))
        .statusCode
    ).toBe(200)
    expect((await get(`/presence?room=${encodeURIComponent(r)}`)).statusCode).toBe(200)
    expect((await post('/leave', { room: r, seat })).statusCode).toBe(204)
    // …and the call's traffic never counted against chat.
    expect(redis.store.get(`nvr:partner-chat::${fx.USER_A.toLowerCase()}`)).toBe(
      String(PARTNER_CHAT_RATE_MAX)
    )
  })

  it('roster reads and leaves have their own budget (a loop still stops)', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    let last = 0
    for (let i = 0; i <= PARTNER_HUDDLE_READ_MAX; i++)
      last = (await get(`/presence?room=${encodeURIComponent(r)}`)).statusCode
    expect(last).toBe(429)
    expect(PARTNER_HUDDLE_READ_MAX).toBeGreaterThanOrEqual(120)
  })

  it('camera takes a stream id or false', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    expect((await post('/state', { room: r, seat, camera: '{abc-123}' })).statusCode).toBe(204)
    expect(((await presence(r))[0] as Record<string, unknown>).cam).toBe('{abc-123}')
    expect((await post('/state', { room: r, seat, camera: false })).statusCode).toBe(204)
    expect(((await presence(r))[0] as Record<string, unknown>).cam).toBeNull()
    expect((await post('/state', { room: r, seat, camera: 'bad id!' })).statusCode).toBe(400)
  })

  it('the room hears the seat go before the media server drops it', async () => {
    const r = await room('outside_group', [fx.USER_A, fx.STAFF])
    const seat = (await post('/join', { room: r, relay: true })).json().data.self as string
    events.length = 0
    const order: string[] = []
    const offOrder = bus.onPartnerEvent(() => order.push('frame'))
    const { sfuRemoveParticipant } = await import('../../services/huddle-sfu.js')
    vi.mocked(sfuRemoveParticipant).mockImplementationOnce(async () => {
      order.push('evict')
    })
    await post('/leave', { room: r, seat })
    offOrder()
    await vi.waitFor(() => expect(order).toContain('evict'))
    expect(order.indexOf('frame')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('frame')).toBeLessThan(order.indexOf('evict'))
  })
})

// Vendor chat part 2 (Task 7): ringing across the wall.
describe('ringing vendors and staff', () => {
  it('directMembersOf lists the members of an outside DM and an outside group', async () => {
    const { directMembersOf } = await import('../../services/huddle.js')
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    expect((await directMembersOf(dm))?.sort()).toEqual(
      [fx.USER_A.toUpperCase(), fx.STAFF.toUpperCase()].sort()
    )
    const group = await room('outside_group', [fx.USER_A, fx.USER_A3, fx.STAFF])
    expect(await directMembersOf(group)).toHaveLength(3)
  })

  it('rings a vendor with a partner-category notice and a chat_ring frame', async () => {
    const { fullHuddleDeps } = await import('../../services/huddle.js')
    const { ringUsers } = await import('../../services/huddle-ring.js')
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const staff = await d('nivaro_users').where({ id: fx.STAFF }).first()
    const deps = fullHuddleDeps(app)
    const rung = await ringUsers(deps.ring!, {
      tenant: null,
      room: r,
      from: staff,
      users: [fx.USER_A]
    })
    expect(rung.map((x) => x.id)).toEqual([fx.USER_A.toUpperCase()])
    await vi.waitFor(() => expect(partnerNotices).toHaveLength(1))
    expect(partnerNotices[0]).toEqual([
      fx.ORG_A.toUpperCase(),
      {
        kind: 'huddle_ring',
        userId: fx.USER_A.toUpperCase(),
        text: { subject: 'Sam Staff is calling', message: 'Open Messages to answer' },
        path: `/chat?room=${encodeURIComponent(r)}`
      }
    ])
    // never a staff-category notice to a partner account
    expect(staffNotices).toEqual([])
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        kind: 'chat_ring',
        orgId: fx.ORG_A.toUpperCase(),
        room: r,
        userId: fx.USER_A.toUpperCase()
      })
    )
  })

  it('a vendor starting an outside DM huddle rings the staff member as today', async () => {
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    expect((await post('/join', { room: r, relay: true })).statusCode).toBe(200)
    await vi.waitFor(() => expect(staffNotices).toHaveLength(1))
    expect(staffNotices[0][0]).toBe(fx.STAFF.toUpperCase())
    expect(staffNotices[0][1]).toMatchObject({ category: 'huddle', item: r })
    expect(sent).toContainEqual([
      `user:${fx.STAFF.toUpperCase()}`,
      'huddle:ring',
      expect.objectContaining({ room: r, from: fx.USER_A })
    ])
    expect(partnerNotices).toEqual([])
  })

  it('ring/answer re-checks canSeeRoom and answers the call', async () => {
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const { fullHuddleDeps } = await import('../../services/huddle.js')
    const { ringUsers } = await import('../../services/huddle-ring.js')
    const staff = await d('nivaro_users').where({ id: fx.STAFF }).first()
    await ringUsers(fullHuddleDeps(app).ring!, {
      tenant: null,
      room: r,
      from: staff,
      users: [fx.USER_A]
    })
    expect((await post('/ring/answer', { room: r, accept: 'yes' })).statusCode).toBe(400)
    expect((await post('/ring/answer', { room: r, accept: true })).statusCode).toBe(204)
    expect(sent).toContainEqual([
      `user:${fx.STAFF}`,
      'huddle:ring-result',
      expect.objectContaining({ room: r, accept: true })
    ])
    await d('nivaro_chat_memberships').where({ room: r, user: fx.USER_A.toUpperCase() }).del()
    chat.clearChatCaches()
    expect((await post('/ring/answer', { room: r, accept: false })).statusCode).toBe(404)
    // another org's member never answers here
    expect((await post('/ring/answer', { room: r, accept: true }, fx.USER_B)).statusCode).toBe(404)
  })

  it('a vendor whose DM is read-only is never rung', async () => {
    const { fullHuddleDeps } = await import('../../services/huddle.js')
    const { ringUsers } = await import('../../services/huddle-ring.js')
    const r = await room('outside_dm', [fx.USER_A, fx.STAFF])
    hook = []
    reach._resetPartnerReach()
    reach._setPartnerReachEnabledCheck(async () => true)
    reach.registerPartnerReach('ext', async () => hook)
    chat.clearChatCaches()
    const staff = await d('nivaro_users').where({ id: fx.STAFF }).first()
    expect(
      await ringUsers(fullHuddleDeps(app).ring!, {
        tenant: null,
        room: r,
        from: staff,
        users: [fx.USER_A]
      })
    ).toEqual([])
    expect(partnerNotices).toEqual([])
  })
})
