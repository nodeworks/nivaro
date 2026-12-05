import { randomBytes } from 'node:crypto'
import http from 'node:http'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PARTNER_PROOF_HEADER, resetPartnerHostsForTest } from '../../services/partner-hosts.js'
import { partnerApiRoutes } from './index.js'

// GET /api/partner/events over a real socket: partner host only, signed in as a partner, the
// event-stream headers, the connected comment and a named event on the wire.

const WS = '11111111-1111-4111-8111-111111111111'
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'

const h = vi.hoisted(() => ({ signedIn: true }))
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
vi.mock('../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(async (req: { user?: unknown; authMethod?: string; session?: unknown }) => {
    if (!h.signedIn) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id: '33333333-3333-4333-8333-333333333333' }
    req.authMethod = 'session'
    req.session = { sessionId: 'sid-1' }
  }),
  requireAuth: vi.fn()
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async () => ({
    kind: 'partner',
    caller: {
      userId: '33333333-3333-4333-8333-333333333333',
      orgId: 'org-a',
      orgItemId: '1',
      workspaceId: WS,
      isOrgAdmin: false
    }
  })),
  partnerMayOn: vi.fn(async () => 'read')
}))
vi.mock('../../services/partner/config.js', () => ({
  partnerViewFor: vi.fn(async () => ({ readable: ['title'] })),
  partnerConfig: vi.fn(async () => ({ workspaces: new Map(), hosts: [], views: new Map() })),
  partnerTablesPresent: vi.fn(async () => true)
}))
vi.mock('../../services/socket-access.js', () => ({
  bindFromRequest: vi.fn(() => ({ kind: 'session', sid: 'sid-1' })),
  checkBind: vi.fn(async () => null)
}))
vi.mock('../../services/traffic-taps/realtime.js', () => ({ trackSse: vi.fn() }))

let app: FastifyInstance
let base = ''
beforeAll(async () => {
  resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([{ host: HOST, workspace: WS, routes: [] }]),
    PARTNER_HOST_PROOF: PROOF
  })
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})
afterAll(async () => {
  await app.close()
})

const partnerHeaders = { host: HOST, [PARTNER_PROOF_HEADER]: PROOF }

describe('GET /api/partner/events rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    const { PARTNER_API_RATE_MAX } = await import('./guard.js')
    const { currentTenantKey } = await import('../../services/tenant-rooms.js')
    const get = () =>
      app.inject({ method: 'GET', url: '/api/partner/events', headers: partnerHeaders })
    redis.counters.set(
      `nvr:partner-api:${currentTenantKey()}:33333333-3333-4333-8333-333333333333`,
      PARTNER_API_RATE_MAX
    )
    const over = await get()
    expect(over.statusCode).toBe(429)
    expect(over.json().error.code).toBe('RATE_LIMITED')
    redis.counters.clear()
    redis.throws = true
    const busy = await get()
    redis.throws = false
    expect(busy.statusCode).toBe(503)
    expect(busy.json().error.code).toBe('BUSY')
    redis.counters.clear()
  })
})

describe('GET /api/partner/events', () => {
  it('answers NOT_FOUND off a partner host', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/partner/events' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
  })

  it('HEAD opens no stream: the partner NOT_FOUND, signed in on the partner host', async () => {
    const res = await app.inject({
      method: 'HEAD',
      url: '/api/partner/events',
      headers: partnerHeaders
    })
    expect(res.statusCode).toBe(404)
    expect(String(res.headers['content-type'])).not.toContain('text/event-stream')
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
  })

  it('answers 401 NOT_ALLOWED when signed out', async () => {
    h.signedIn = false
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/events',
      headers: partnerHeaders
    })
    h.signedIn = true
    expect(res.statusCode).toBe(401)
    expect(res.json().error.code).toBe('NOT_ALLOWED')
  })

  it('opens an event stream that carries a named event, ids only', async () => {
    const { emitPartnerEvent } = await import('../../services/partner/bus.js')
    const port = (app.server.address() as { port: number }).port
    let text = ''
    let status = 0
    let headers: Record<string, unknown> = {}
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/partner/events', headers: partnerHeaders },
      (res) => {
        status = res.statusCode ?? 0
        headers = res.headers
        res.setEncoding('utf8')
        res.on('data', (d: string) => {
          text += d
        })
      }
    )
    await vi.waitFor(() => expect(text).toContain(': connected'))
    expect(status).toBe(200)
    expect(String(headers['content-type'])).toContain('text/event-stream')
    expect(headers['content-encoding']).toBeUndefined()
    emitPartnerEvent({
      kind: 'record_changed',
      collection: 'quotes',
      item: '7',
      changedFields: ['title']
    })
    await vi.waitFor(() => expect(text).toContain('record_changed'))
    expect(text).toContain(
      'event: record_changed\ndata: {"kind":"record_changed","collection":"quotes","id":"7"}'
    )
    req.destroy()
  })
})
