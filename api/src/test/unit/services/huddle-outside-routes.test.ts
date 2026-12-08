import Fastify, { type FastifyInstance } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Vendor chat part 2 (milestone 1 review, minors 1/2/5): the staff huddle routes in an outside
// room — the token is only ever signed by the outside media server, the admin's PATCH refuses
// the internal server as the outside one and closes calls on an outside server it clears, the
// outside test route.

const OUT = 'ch:out-0123456789ab'
const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  saved: [] as unknown[],
  closed: [] as unknown[],
  prefixes: [] as string[],
  probed: [] as unknown[],
  rooms: new Set<string>(),
  admin: true,
  readOnly: false,
  published: [] as Array<[string, string]>,
  noRecord: false,
  created: [] as string[],
  createFails: false
}))
vi.mock('../../../services/chat-outside-rules.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/chat-outside-rules.js')>()),
  outsideReadOnlyFor: async () => h.readOnly
}))
vi.mock('../../../db/index.js', () => ({ db: () => ({}) }))
vi.mock('../../../middleware/authenticate.js', () => ({
  authenticate: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'U-STAFF', first_name: 'Sam', last_name: null }
    req.isAdmin = h.admin
  },
  requireAdmin: async (
    req: { isAdmin?: boolean },
    reply: { code(n: number): { send(b: unknown): unknown } }
  ) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'no' })
  }
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/chat.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/chat.js')>()),
  canSeeRoom: async () => true
}))
vi.mock('../../../services/chat-outside.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/chat-outside.js')>()),
  outsideRoomOf: async (room: string) =>
    h.rooms.has(room)
      ? { room, channelId: 1, orgId: 'ORG', kind: 'outside_group', createdBy: null }
      : null
}))
vi.mock('../../../services/huddle-settings.js', async (orig) => {
  const real = await orig<typeof import('../../../services/huddle-settings.js')>()
  return {
    ...real,
    getHuddleSettings: async () => real.normalizeHuddleSettings(h.settings),
    bustHuddleSettingsCache: () => undefined,
    saveHuddleSettings: async (patch: unknown) => {
      h.saved.push(patch)
      const next = real.mergeHuddlePatch(real.normalizeHuddleSettings(h.settings), patch)
      h.settings = { ...next }
      return next
    }
  }
})
vi.mock('../../../services/huddle-sfu.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/huddle-sfu.js')>()),
  sfuCloseAllRooms: vi.fn(async (s: unknown, opts: { prefix: string }) => {
    h.closed.push(s)
    h.prefixes.push(opts.prefix)
    return 0
  }),
  sfuCreateRoom: vi.fn(async (_s: unknown, room: string) => {
    if (h.createFails) throw new Error('refused')
    h.created.push(room)
  }),
  probeLiveKit: vi.fn(async (s: unknown) => {
    h.probed.push(s)
    return { ok: true, ms: 1, rooms: 0 }
  })
}))

const { chatHuddleRoutes } = await import('../../../routes/chat-huddle.js')
const { chatHuddleSfuRoutes } = await import('../../../routes/chat-huddle-sfu.js')
const { outsideSfuRoomName, verifyLiveKitToken } = await import('../../../services/huddle-sfu.js')
const { outsideRoomTag } = await import('../../../services/huddle-outside.js')

const internal = {
  livekit_url: 'wss://inside.example',
  livekit_api_key: 'ik',
  livekit_api_secret: 'is'
}
const outsideSrv = {
  outside_livekit_url: 'wss://vendors.example',
  outside_livekit_api_key: 'ok',
  outside_livekit_api_secret: 'os'
}

/** The roster of one SFU huddle in OUT with the caller's socket S1 seated. */
function redisWithSeat() {
  const now = Date.now()
  const z = new Map([[`nvr:huddle:-:${OUT}`, new Map([['S1', now]])]])
  const hash = new Map([
    [`nvr:huddle:-:${OUT}:m`, new Map([['S1', JSON.stringify({ user: 'U-STAFF', name: 'Sam' })]])],
    // The call's room was recorded when it started (huddle-outside-rooms.ts).
    [
      'nvr:huddle:-:outside-rooms',
      new Map([
        [
          outsideSfuRoomName(outsideRoomTag(), null, OUT, 'SESSION'),
          JSON.stringify({ room: OUT, session: 'SESSION', at: Date.now() })
        ]
      ])
    ]
  ])
  const str = new Map([
    [`nvr:huddle:-:${OUT}:mode`, 'sfu'],
    [`nvr:huddle:-:${OUT}:s`, 'SESSION']
  ])
  return {
    zremrangebyscore: async () => 0,
    zrange: async (k: string) => [...(z.get(k)?.keys() ?? [])],
    hgetall: async (k: string) =>
      h.noRecord && k.endsWith(':outside-rooms') ? {} : Object.fromEntries(hash.get(k) ?? []),
    hdel: async () => 0,
    hset: async (k: string, f: string, v: string) => {
      const m = hash.get(k) ?? new Map<string, string>()
      m.set(f, v)
      hash.set(k, m)
      return 1
    },
    expire: async () => 1,
    get: async (k: string) => str.get(k) ?? null,
    publish: async (c: string, m: string) => {
      h.published.push([c, m])
      return 1
    }
  }
}

let app: FastifyInstance
beforeEach(async () => {
  h.settings = {}
  h.saved.length = 0
  h.closed.length = 0
  h.prefixes.length = 0
  h.probed.length = 0
  h.rooms = new Set([OUT])
  h.admin = true
  h.readOnly = false
  h.published.length = 0
  h.noRecord = false
  h.created.length = 0
  h.createFails = false
  vi.unstubAllEnvs()
  app = Fastify()
  app.decorate('redis', redisWithSeat() as never)
  await app.register(chatHuddleRoutes, { prefix: '/api/chat/huddle' })
  await app.register(chatHuddleSfuRoutes, { prefix: '/api/chat/huddle' })
})

const token = () =>
  app.inject({
    method: 'GET',
    url: `/api/chat/huddle/sfu-token?room=${encodeURIComponent(OUT)}&socket=S1&relay=1`
  })

describe('/sfu-token in an outside room', () => {
  it('the room is made on the media server before the token; a refusal is 503 (review I-B)', async () => {
    h.settings = { ...internal, ...outsideSrv }
    const ok = await token()
    expect(ok.statusCode).toBe(200)
    expect(h.created).toEqual([ok.json().data.room])
    h.createFails = true
    expect((await token()).statusCode).toBe(503)
  })

  it('a live call with no room record and no way to move it: 503, never a guessed room', async () => {
    h.settings = { ...internal, ...outsideSrv }
    h.noRecord = true
    const r = await token()
    expect(r.statusCode).toBe(503)
    expect(JSON.stringify(r.json())).not.toMatch(/token/)
  })

  it('an old client (no relay=1) is refused update-needed; an internal room is unchanged', async () => {
    h.settings = { ...internal, ...outsideSrv }
    const r = await app.inject({
      method: 'GET',
      url: `/api/chat/huddle/sfu-token?room=${encodeURIComponent(OUT)}&socket=S1`
    })
    expect(r.statusCode).toBe(409)
    expect(r.json()).toEqual({
      code: 'UPDATE_NEEDED',
      reason: 'update-needed',
      error: 'Update the app to join calls with vendors'
    })
  })

  it('only the internal server set: 404, never a token from it', async () => {
    h.settings = { ...internal }
    const r = await token()
    expect(r.statusCode).toBe(404)
    expect(r.json().error).toBe('Calls with vendors are not set up on this instance')
  })

  it('both set: the outside server signs, relay only, two minutes', async () => {
    h.settings = { ...internal, ...outsideSrv }
    const r = await token()
    expect(r.statusCode).toBe(200)
    const t = r.json().data
    expect(t).toMatchObject({ url: 'wss://vendors.example', ttl_s: 120, relay_only: true })
    expect(verifyLiveKitToken(t.token, 'os')).not.toBeNull()
    expect(verifyLiveKitToken(t.token, 'is')).toBeNull()
  })
})

describe('/sfu-token in a room that went read-only', () => {
  it('no fresh token for a DM that just went read-only', async () => {
    h.settings = { ...internal, ...outsideSrv }
    h.readOnly = true
    const r = await token()
    expect(r.statusCode).toBe(409)
    expect(r.json()).toEqual({
      code: 'OUTSIDE_READ_ONLY',
      error: 'Calls are off in this conversation'
    })
  })
})

describe('/ice for an outside-shaped key', () => {
  it('answers relay only without telling whether the room exists', async () => {
    h.settings = { ...internal, turn_urls: ['turn:t.example:3478'], turn_secret: 's' }
    const a = await app.inject({
      method: 'GET',
      url: `/api/chat/huddle/ice?room=${encodeURIComponent(OUT)}`
    })
    h.rooms = new Set()
    const b = await app.inject({
      method: 'GET',
      url: `/api/chat/huddle/ice?room=${encodeURIComponent(OUT)}`
    })
    expect(a.json()).toEqual(b.json())
    expect(a.json().data).toMatchObject({ iceServers: [], relay_only: true })
  })
})

describe('admin settings', () => {
  it('PATCH refuses the internal server as the outside one', async () => {
    h.settings = { ...internal }
    const r = await app.inject({
      method: 'PATCH',
      url: '/api/chat/huddle/settings',
      payload: {
        outside_livekit_url: 'wss://inside.example/',
        outside_livekit_api_key: 'k',
        outside_livekit_api_secret: 's'
      }
    })
    expect(r.statusCode).toBe(400)
    expect(r.json()).toEqual({
      code: 'OUTSIDE_MEDIA_SAME_SERVER',
      error: 'Calls with vendors need their own media server, not the internal one'
    })
    expect(h.saved).toEqual([])
  })

  it('clearing or changing the outside server closes the calls on the old one', async () => {
    h.settings = { ...internal, ...outsideSrv }
    const r = await app.inject({
      method: 'PATCH',
      url: '/api/chat/huddle/settings',
      payload: { outside_livekit_url: '' }
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ outside_livekit_url: null, outside_available: true })
    expect(h.closed).toEqual([
      { livekit_url: 'wss://vendors.example', livekit_api_key: 'ok', livekit_api_secret: 'os' }
    ])
    // only this instance's rooms: never every room on a shared vendor media server
    expect(h.prefixes).toEqual([expect.stringMatching(/^nvr-o[0-9a-f]{10}-$/)])
    // every other replica is told at once, by fingerprint only (nothing secret on the channel)
    expect(h.published).toHaveLength(1)
    expect(h.published[0][0]).toMatch(/nvr:huddle-settings$/)
    const msg = JSON.parse(h.published[0][1])
    expect(msg).toMatchObject({ t: '', o: expect.stringMatching(/^[0-9a-f]{16}$/) })
    expect(h.published[0][1]).not.toMatch(/vendors\.example|"os"|"ok"/)
    // an unrelated save closes nothing
    h.closed.length = 0
    h.prefixes.length = 0
    h.settings = { ...internal, ...outsideSrv }
    await app.inject({
      method: 'PATCH',
      url: '/api/chat/huddle/settings',
      payload: { switch_at: 6 }
    })
    expect(h.closed).toEqual([])
    // …but other replicas still drop their copy of the settings at once
    expect(JSON.parse(h.published.at(-1)![1])).toMatchObject({ o: null })
  })

  it('GET says whether calls with vendors can be set up here, secret masked', async () => {
    h.settings = { ...outsideSrv }
    const r = await app.inject({ method: 'GET', url: '/api/chat/huddle/settings' })
    expect(r.json().data).toMatchObject({
      outside_available: true,
      outside_livekit_api_secret: '••••••'
    })
  })

  it('test-outside-sfu: not configured, probed when set, 404 in cloud mode', async () => {
    const url = '/api/chat/huddle/settings/test-outside-sfu'
    expect((await app.inject({ method: 'GET', url })).json().data).toEqual({
      ok: false,
      reason: 'not-configured'
    })
    h.settings = { ...outsideSrv }
    expect((await app.inject({ method: 'GET', url })).json().data).toMatchObject({ ok: true })
    expect(h.probed).toEqual([
      { livekit_url: 'wss://vendors.example', livekit_api_key: 'ok', livekit_api_secret: 'os' }
    ])
    vi.stubEnv('CLOUD_META_DB_URL', 'mssql://meta')
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404)
    h.admin = false
    vi.unstubAllEnvs()
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(403)
  })
})
