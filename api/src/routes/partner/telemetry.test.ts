import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner telemetry doorway (routes/partner/telemetry.ts): partner host only, signed in as a
// partner, its own budget; rows written through services/telemetry-ingest.ts with the caller's
// organisation (real SQL on in-memory SQLite, migration 607 applied). The wall, the workspace's
// telemetry switches, the replay cost side effects and the crash filer are stand-ins.

const WS = '11111111-1111-4111-8111-111111111111'
const ME = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'

const state = vi.hoisted(() => ({
  db: null as unknown,
  signedIn: true,
  /** user id → org id of the partner caller the wall answers */
  orgs: new Map<string, string>(),
  settings: null as unknown,
  capReached: false
}))
vi.mock('../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../middleware/authenticate.js', async (orig) => ({
  ...(await orig<typeof import('../../middleware/authenticate.js')>()),
  authenticate: vi.fn(async (req: { headers: Record<string, unknown>; user?: unknown }) => {
    if (!state.signedIn) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    const id = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : ME
    req.user = {
      id,
      email: `${id.slice(0, 4)}@vendor.example`,
      first_name: 'Pat',
      last_name: 'Lee'
    }
  })
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async (user: { id: string }) => {
    const org = state.orgs.get(user.id)
    return org
      ? {
          kind: 'partner',
          caller: {
            userId: user.id,
            orgId: org,
            orgItemId: '1',
            workspaceId: WS,
            isOrgAdmin: false
          }
        }
      : { kind: 'internal' }
  }),
  partnerMayOn: vi.fn(async () => null)
}))
vi.mock('../../services/partner/telemetry-settings.js', async (orig) => {
  const real = await orig<typeof import('../../services/partner/telemetry-settings.js')>()
  return {
    ...real,
    partnerTelemetryFor: vi.fn(async () => real.normalizePartnerTelemetry(state.settings))
  }
})
vi.mock('../../services/session-replay-cost.js', () => ({
  chunkMeta: () => ({}),
  noteChunk: () => {},
  dailyCapStatus: async () => ({ cap_bytes: null, used_bytes: 0, reached: state.capReached }),
  readReplaySampling: async () => ({ default: 1, routes: {} })
}))
vi.mock('../../services/session-replay-index.js', () => ({ scheduleReplayIndex: () => {} }))
vi.mock('../../services/session-replay-stats.js', () => ({ recordChunkStats: async () => {} }))
const recordCrash = vi.hoisted(() => vi.fn(async (_i: Record<string, unknown>) => ({ issueId: 9 })))
vi.mock('../../services/crash-tracking.js', () => ({ recordCrash }))
// GET /me (the shared-budget probe): the person and the second factor are stand-ins.
vi.mock('../../services/users.js', () => ({
  getUser: vi.fn(async (id: string) => ({ id, email: 'p@vendor.example', totp_enabled: true })),
  updateUser: vi.fn()
}))
vi.mock('../../services/partner-accounts.js', async (orig) => ({
  ...(await orig<typeof import('../../services/partner-accounts.js')>()),
  partnerSecondFactor: vi.fn(async () => 'app')
}))
vi.mock('../../services/partner/audit.js', () => ({ partnerAudit: vi.fn(async () => {}) }))

const { sqliteAfterCreate, sqliteCompat } = await import('../../db/sqlite.js')
const { up: up607 } = await import('../../db/migrations/607_partner_telemetry.js')
const hosts = await import('../../services/partner-hosts.js')
const { resetColumnProbes } = await import('../../lib/column-probe.js')
const { currentTenantKey } = await import('../../services/tenant-rooms.js')
const { PARTNER_TELEMETRY_RATE_MAX } = await import('../../services/partner/telemetry-limit.js')
const { PARTNER_API_RATE_MAX } = await import('../../services/partner/rate-limit.js')
const { maintenanceExemptPath } = await import('../../services/maintenance-freeze.js')
const { partnerApiRoutes } = await import('./index.js')
const { resetAutoSignalsForTest } = await import('../../services/replay-auto-signals.js')
const { onPartnerEvent } = await import('../../services/partner/bus.js')

sqliteCompat()

const redis = {
  counters: new Map<string, number>(),
  throws: false,
  incr: async (k: string) => {
    if (redis.throws) throw new Error('connect ECONNREFUSED 10.0.0.5:6379')
    const n = (redis.counters.get(k) ?? 0) + 1
    redis.counters.set(k, n)
    return n
  },
  ttl: async () => 100,
  expire: async () => 1
}

let d: Knex
let app: FastifyInstance
const as = (user = ME) => ({ host: HOST, [hosts.PARTNER_PROOF_HEADER]: PROOF, 'x-test-user': user })
const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found.' } }
const INVALID = { error: { code: 'INVALID', message: 'That request is not valid.' } }
const post = (url: string, payload?: unknown, user = ME) =>
  app.inject({
    method: 'POST',
    url: `/api/partner/telemetry${url}`,
    headers: as(user),
    ...(payload === undefined ? {} : { payload: payload as never })
  })

beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('nivaro_rum_events', (t) => {
    t.increments('id')
    t.string('route', 300)
    t.string('kind', 20)
    t.integer('ttfb_ms')
    t.integer('fcp_ms')
    t.integer('lcp_ms')
    t.integer('duration_ms')
    t.string('app', 100)
    t.string('user', 36)
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_session_recordings', (t) => {
    t.string('id', 36).primary()
    t.string('user', 36)
    t.string('app', 100)
    t.string('origin', 255)
    t.text('meta')
    t.string('masquerade_admin', 36)
    t.dateTime('started_at')
    t.dateTime('ended_at')
    t.dateTime('last_event_at')
    t.integer('event_count').defaultTo(0)
    t.integer('byte_size').defaultTo(0)
    t.boolean('truncated').defaultTo(false)
  })
  await d.schema.createTable('nivaro_session_events', (t) => {
    t.increments('id')
    t.string('recording', 36)
    t.integer('seq')
    t.text('events')
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_page_views', (t) => {
    t.increments('id')
    t.string('session_id', 64)
    t.string('user_id', 128)
    t.string('user_email', 254)
    t.string('user_name', 128)
    t.string('page_url', 2048)
    t.string('page_title', 4096)
    t.string('referrer', 2048)
    t.string('device_type', 16)
    t.string('ip', 64)
    t.string('user_agent', 500)
    t.dateTime('viewed_at')
    t.integer('duration_seconds')
  })
  await d.schema.createTable('nivaro_issue_occurrences', (t) => t.increments('id'))
  await d.schema.createTable('nivaro_settings', (t) => {
    t.integer('id').primary()
    t.boolean('session_recording_enabled')
    t.boolean('error_replay_enabled')
    t.boolean('replay_auto_signals')
  })
  await d.schema.createTable('nivaro_partner_orgs', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await up607(d)
  await d('nivaro_settings').insert({
    id: 1,
    session_recording_enabled: true,
    error_replay_enabled: true,
    replay_auto_signals: true
  })
  await d('nivaro_partner_orgs').insert([
    { id: ORG_A, name: 'Org A' },
    { id: ORG_B, name: 'Org B' }
  ])
  resetColumnProbes()
  hosts.setStaticPartnerHostsForTest([{ host: HOST, workspace: WS, routes: [] }], PROOF)
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})
afterAll(async () => {
  await app?.close()
  hosts.resetPartnerHostsForTest()
  await d.destroy()
})
beforeEach(() => {
  state.signedIn = true
  state.settings = null
  state.capReached = false
  state.orgs.clear()
  state.orgs.set(ME, ORG_A)
  state.orgs.set(OTHER, ORG_B)
  redis.counters.clear()
  redis.throws = false
  recordCrash.mockClear()
  resetAutoSignalsForTest()
})

const startAs = async (user = ME, payload: unknown = {}) => {
  const res = await post('/replay/start', payload, user)
  expect(res.statusCode).toBe(200)
  return res.json().data.id as string
}

describe('partner telemetry doorway', () => {
  it('rum on an internal host answers NOT_FOUND', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/telemetry/rum',
      payload: { events: [{ kind: 'load', route: '/x' }] }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
    expect(await d('nivaro_rum_events')).toEqual([])
  })

  it('an internal (non-partner) person on the partner host gets NOT_FOUND', async () => {
    state.orgs.delete(ME)
    const res = await post('/rum', { events: [{ kind: 'load', route: '/x' }] })
    expect(res.statusCode).toBe(404)
  })

  it('rum stores rows with partner_org_id of the caller and app partner-portal even when the body says app efp-new', async () => {
    const res = await post('/rum', {
      events: [
        { kind: 'load', route: '/bids/:id', duration_ms: 800, app: 'efp-new' },
        { kind: 'rage', route: "/bids :: button 'Send'", app: 'efp-new' }
      ],
      app: 'efp-new',
      partner_org_id: ORG_B,
      user: OTHER
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ data: { accepted: 2 } })
    const rows = await d('nivaro_rum_events').where({ user: ME })
    expect(rows.map((r) => [r.app, r.partner_org_id])).toEqual([
      ['partner-portal', ORG_A],
      ['partner-portal', ORG_A]
    ])
  })

  it('rum with rum off answers accepted 0 and stores nothing', async () => {
    state.settings = { rum: false }
    const before = (await d('nivaro_rum_events')).length
    const res = await post('/rum', { events: [{ kind: 'load', route: '/x' }] })
    expect(res.json()).toEqual({ data: { accepted: 0 } })
    expect((await d('nivaro_rum_events')).length).toBe(before)
  })

  it('screen-timing and missed-update beacons answer 204 and store nothing', async () => {
    expect((await post('/rum/screen-timing', { app: 'x', samples: [] })).statusCode).toBe(204)
    expect((await post('/realtime/missed-updates', { n: 1 })).statusCode).toBe(204)
  })

  it('crash files with the caller org; a recording_id of another person links nothing', async () => {
    const others = await startAs(OTHER)
    const res = await post('/crash', {
      message: 'boom',
      app: 'efp-new',
      screen: '/bids/:id',
      recording_id: others
    })
    expect(res.statusCode).toBe(204)
    expect(recordCrash).toHaveBeenCalledTimes(1)
    expect(recordCrash.mock.calls[0][0]).toMatchObject({
      app: 'partner-portal',
      userId: ME,
      partnerOrgId: ORG_A,
      recordingId: null
    })
    const mine = await startAs(ME)
    await post('/crash', { message: 'again', recording_id: mine })
    expect(recordCrash.mock.calls[1][0].recordingId).toBe(mine)
  })

  it('a malformed recording_id files the crash unlinked; a malformed previousViewId is INVALID', async () => {
    const crash = await post('/crash', { message: 'x', recording_id: '-'.repeat(36) })
    expect(crash.statusCode).toBe(204)
    expect(recordCrash).toHaveBeenCalledTimes(1)
    expect(recordCrash.mock.calls[0][0].recordingId).toBeNull()
    const pv = await post('/pageview', {
      sessionId: 's7',
      pageUrl: '/x',
      previousViewId: 1.5,
      previousDuration: 3
    })
    expect(pv.statusCode).toBe(400)
  })

  it('crash with no message is INVALID; with crash off nothing is filed', async () => {
    const bad = await post('/crash', { stack: 'x' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toEqual(INVALID)
    state.settings = { crash: false }
    expect((await post('/crash', { message: 'quiet' })).statusCode).toBe(204)
    expect(recordCrash).not.toHaveBeenCalled()
  })

  it('events for a recording of another person or org answer NOT_FOUND', async () => {
    const theirs = await startAs(OTHER)
    const chunk = { seq: 1, events: [{ type: 2, timestamp: 1 }] }
    const res = await post(`/replay/${theirs}/events`, chunk)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
    // The same person, moved to another organisation since the recording started.
    const mine = await startAs(ME)
    state.orgs.set(ME, ORG_B)
    expect((await post(`/replay/${mine}/events`, chunk)).statusCode).toBe(404)
    expect((await post(`/replay/${mine}/end`)).statusCode).toBe(404)
    expect(await d('nivaro_session_events').whereIn('recording', [theirs, mine])).toEqual([])
    state.orgs.set(ME, ORG_A)
    expect((await post(`/replay/${mine}/events`, chunk)).json()).toEqual({ data: { ok: true } })
    expect((await post(`/replay/${mine}/end`)).json()).toEqual({ data: { ended: true } })
    // A forged id that is not a uuid is NOT_FOUND too.
    expect((await post('/replay/not-a-uuid/events', chunk)).statusCode).toBe(404)
  })

  it('a started recording is tagged with the caller org and app partner-portal', async () => {
    const id = await startAs(ME, { app: 'efp-new', origin: 'https://partners.example.com' })
    const row = await d('nivaro_session_recordings').where({ id }).first()
    expect([row.user, row.app, row.partner_org_id]).toEqual([ME, 'partner-portal', ORG_A])
  })

  it('replay/start refuses an auto token or any unknown key as INVALID', async () => {
    expect((await post('/replay/start', { auto_token: 'x' })).json()).toEqual(INVALID)
    expect((await post('/replay/start', { user: OTHER })).statusCode).toBe(400)
  })

  it('replay/enabled answers enabled false when the workspace says off though the instance records', async () => {
    state.settings = { replay: 'off' }
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/telemetry/replay/enabled',
      headers: as()
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      enabled: false,
      error_replay: false,
      cap_reached: false
    })
    expect(res.json().data.masking).toBeDefined()
    // A client that asks anyway is refused.
    const start = await post('/replay/start', {})
    expect(start.statusCode).toBe(403)
    expect(start.json().error.code).toBe('NOT_ALLOWED')
  })

  it('replay/enabled follows the instance, errors = clips only, full = on, cap reached = off', async () => {
    const enabled = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/api/partner/telemetry/replay/enabled',
          headers: as()
        })
      ).json().data
    expect(await enabled()).toMatchObject({ enabled: true, error_replay: true })
    state.settings = { replay: 'errors' }
    expect(await enabled()).toMatchObject({ enabled: false, error_replay: true })
    expect((await post('/replay/start', {})).statusCode).toBe(403)
    expect((await post('/replay/start', { clip: true })).statusCode).toBe(200)
    await d('nivaro_settings').update({ session_recording_enabled: false })
    state.settings = { replay: 'full' }
    expect(await enabled()).toMatchObject({ enabled: true })
    state.settings = null
    expect(await enabled()).toMatchObject({ enabled: false, error_replay: true })
    state.capReached = true
    expect(await enabled()).toMatchObject({
      enabled: false,
      error_replay: false,
      cap_reached: true
    })
    await d('nivaro_settings').update({ session_recording_enabled: true })
  })

  it('a daily cap on events answers ok:false (no 409), and replay turned off mid-session stops it', async () => {
    const id = await startAs(ME)
    state.capReached = true
    const res = await post(`/replay/${id}/events`, { seq: 1, events: [{ type: 2 }] })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ data: { ok: false, reason: 'daily_cap' } })
    state.capReached = false
    state.settings = { replay: 'off' }
    expect((await post(`/replay/${id}/events`, { seq: 1, events: [{ type: 2 }] })).json()).toEqual({
      data: { ok: false, reason: 'off' }
    })
    expect(await d('nivaro_session_events').where({ recording: id })).toEqual([])
  })

  it('pageview ignores a userId in the body (the key is INVALID)', async () => {
    const res = await post('/pageview', { sessionId: 's1', pageUrl: '/bids', userId: OTHER })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual(INVALID)
    expect(await d('nivaro_page_views')).toEqual([])
  })

  it('pageview stores the caller and org; PATCH closes only the caller’s own view', async () => {
    const res = await post('/pageview', { sessionId: 's1', pageUrl: '/bids', pageTitle: 'Bids' })
    expect(res.statusCode).toBe(201)
    const id = res.json().id
    const row = await d('nivaro_page_views').where({ id }).first()
    expect([row.user_id, row.user_name, row.partner_org_id]).toEqual([ME, 'Pat Lee', ORG_A])
    const patch = (user: string, payload: unknown) =>
      app.inject({
        method: 'PATCH',
        url: `/api/partner/telemetry/pageview/${id}`,
        headers: as(user),
        payload: payload as never
      })
    expect((await patch(OTHER, { sessionId: 's1', duration: 3 })).statusCode).toBe(204)
    expect((await d('nivaro_page_views').where({ id }).first()).duration_seconds).toBeNull()
    expect((await patch(ME, { sessionId: 's1', duration: 3, user: OTHER })).statusCode).toBe(400)
    expect((await patch(ME, { sessionId: 's1', duration: 3 })).statusCode).toBe(204)
    expect((await d('nivaro_page_views').where({ id }).first()).duration_seconds).toBe(3)
  })

  it('pageview with pageviews off stores nothing and answers id null', async () => {
    state.settings = { pageviews: false }
    const before = (await d('nivaro_page_views')).length
    const res = await post('/pageview', { sessionId: 's2', pageUrl: '/x' })
    expect(res.json()).toEqual({ id: null })
    expect((await d('nivaro_page_views')).length).toBe(before)
  })

  it('telemetry over its budget leaves the API budget untouched', async () => {
    const tkey = `nvr:partner-telemetry:${currentTenantKey()}:${ME}`
    const akey = `nvr:partner-api:${currentTenantKey()}:${ME}`
    redis.counters.set(tkey, PARTNER_TELEMETRY_RATE_MAX)
    const over = await post('/rum/screen-timing', {})
    expect(over.statusCode).toBe(429)
    expect(over.json().error.code).toBe('RATE_LIMITED')
    // Telemetry never counted toward the API budget …
    expect(redis.counters.get(akey) ?? 0).toBe(0)
    const me = await app.inject({ method: 'GET', url: '/api/partner/me', headers: as() })
    expect(me.statusCode).toBe(200)
    expect(redis.counters.get(akey)).toBe(1)
    // … and a spent API budget leaves telemetry alone.
    redis.counters.set(tkey, 0)
    redis.counters.set(akey, PARTNER_API_RATE_MAX)
    expect(
      (await app.inject({ method: 'GET', url: '/api/partner/me', headers: as() })).statusCode
    ).toBe(429)
    expect((await post('/rum', { events: [] })).statusCode).toBe(200)
  })

  it('601 telemetry calls: the 601st is RATE_LIMITED', async () => {
    let last = 0
    for (let i = 0; i < PARTNER_TELEMETRY_RATE_MAX + 1; i++)
      last = (await post('/rum/screen-timing', {})).statusCode
    expect(last).toBe(429)
    expect(
      (await app.inject({ method: 'GET', url: '/api/partner/me', headers: as() })).statusCode
    ).toBe(200)
  })

  it('no Redis answers BUSY', async () => {
    redis.throws = true
    const res = await post('/rum', { events: [] })
    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('BUSY')
  })

  it('signed out answers 401 NOT_ALLOWED', async () => {
    state.signedIn = false
    const res = await post('/rum', { events: [] })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.code).toBe('NOT_ALLOWED')
  })

  it('maintenance freeze lets /rum through (and the other beacons), never a new recording or a crash', () => {
    for (const p of [
      '/api/partner/telemetry/rum',
      '/api/partner/telemetry/rum/screen-timing',
      '/api/partner/telemetry/realtime/missed-updates',
      '/api/partner/telemetry/pageview',
      '/api/partner/telemetry/pageview/12',
      '/api/partner/telemetry/replay/aaaaaaaa-1111-4111-8111-111111111111/events',
      '/api/partner/telemetry/replay/aaaaaaaa-1111-4111-8111-111111111111/end'
    ])
      expect(maintenanceExemptPath(p), p).toBe(true)
    for (const p of [
      '/api/partner/telemetry/replay/start',
      '/api/partner/telemetry/replay/enabled',
      '/api/partner/telemetry/crash',
      '/api/partner/telemetry/rumx',
      '/api/partner/records/quotes',
      '/api/partner/telemetry/replay/x/events/more'
    ])
      expect(maintenanceExemptPath(p), p).toBe(false)
  })

  it('auto-start equivalent works on the partner route: a rage click signals, {auto:true} starts once', async () => {
    const seen: unknown[] = []
    const off = onPartnerEvent((e) => {
      if (e.kind === 'replay_record') seen.push(e)
    })
    try {
      expect((await post('/replay/start', { auto: true })).statusCode).toBe(403)
      const rum = await post('/rum', {
        events: [{ kind: 'rage', route: "/bids :: button 'Send'" }]
      })
      expect(rum.statusCode).toBe(200)
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toEqual([
        { kind: 'replay_record', userId: ME, signal: 'rage-click', minutes: 3 }
      ])
      // Another person has no waiting token.
      expect((await post('/replay/start', { auto: true }, OTHER)).statusCode).toBe(403)
      const res = await post('/replay/start', {
        auto: true,
        origin: 'https://partners.example.com'
      })
      expect(res.statusCode).toBe(200)
      const row = await d('nivaro_session_recordings').where({ id: res.json().data.id }).first()
      expect([row.user, row.app, row.partner_org_id]).toEqual([ME, 'auto:rage-click', ORG_A])
      // Single use.
      expect((await post('/replay/start', { auto: true })).statusCode).toBe(403)
      // A token is never sent by the client: the key is INVALID.
      expect((await post('/replay/start', { auto_token: 'a'.repeat(36) })).statusCode).toBe(400)
    } finally {
      off()
    }
  })

  it('with replay set to error clips only no auto recording starts (final review M-3)', async () => {
    const seen: unknown[] = []
    const off = onPartnerEvent((e) => {
      if (e.kind === 'replay_record') seen.push(e)
    })
    try {
      state.settings = { replay: 'errors' }
      await post('/rum', { events: [{ kind: 'rage', route: "/bids :: button 'Send'" }] })
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toEqual([])
      // a token signalled while replay followed the instance is refused once it is errors only
      state.settings = {}
      await post('/rum', { events: [{ kind: 'rage', route: "/bids :: button 'Send'" }] }, OTHER)
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toHaveLength(1)
      state.settings = { replay: 'errors' }
      expect((await post('/replay/start', { auto: true }, OTHER)).statusCode).toBe(403)
      expect(
        await d('nivaro_session_recordings').where({ user: OTHER, app: 'auto:rage-click' })
      ).toHaveLength(0)
    } finally {
      off()
    }
  })

  it('with replay off no auto signal fires and {auto:true} is refused', async () => {
    const seen: unknown[] = []
    const off = onPartnerEvent((e) => {
      if (e.kind === 'replay_record') seen.push(e)
    })
    try {
      state.settings = { replay: 'off' }
      await post('/rum', { events: [{ kind: 'dead', route: "/bids :: a 'Next'" }] })
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toEqual([])
      expect((await post('/replay/start', { auto: true })).statusCode).toBe(403)
    } finally {
      off()
    }
  })
})
