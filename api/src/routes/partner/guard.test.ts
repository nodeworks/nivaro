import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PartnerRefusal } from '../../services/partner/errors.js'
import {
  PARTNER_PROOF_HEADER,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../../services/partner-hosts.js'
import {
  partnerApiRateLimit,
  partnerErrorHandler,
  partnerHostOnly,
  requirePartnerCaller
} from './guard.js'
import { partnerApiRoutes } from './index.js'

// The partner API's gates: partner host only, the partner caller, and the fixed error envelope
// (never the error's own text).

const wall = vi.hoisted(() => ({
  answer: { kind: 'deny' } as unknown
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async () => wall.answer)
}))
const tracked = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))
vi.mock('../../services/error-tracking.js', () => ({
  trackError: vi.fn(async (opts: Record<string, unknown>) => {
    tracked.calls.push(opts)
  })
}))

/** What authenticate throws (middleware/authenticate.ts httpError). */
const httpError = (statusCode: number, message: string, code?: string) =>
  Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) })

const WS = '11111111-1111-4111-8111-111111111111'
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const onPartnerHost = { host: HOST, [PARTNER_PROOF_HEADER]: PROOF }

const caller = (workspaceId: string) => ({
  userId: '33333333-3333-4333-8333-333333333333',
  orgId: '22222222-2222-4222-8222-222222222222',
  orgItemId: '7',
  workspaceId,
  isOrgAdmin: false
})

let app: FastifyInstance
beforeAll(async () => {
  setStaticPartnerHostsForTest([{ host: HOST, workspace: WS, routes: [] }], PROOF)
  app = Fastify({ logger: false })
  await app.register(
    async (scope) => {
      scope.setErrorHandler(partnerErrorHandler)
      scope.get('/host-only', { preHandler: partnerHostOnly }, async () => ({ ok: true }))
      scope.get(
        '/caller',
        { preHandler: [partnerHostOnly, requirePartnerCaller] },
        async (req) => ({
          org: req.partnerCaller?.orgId
        })
      )
      scope.get('/forbidden', async () => {
        const { ForbiddenError } = await import('../../services/items.js')
        throw new ForbiddenError()
      })
      scope.get('/boom', async () => {
        throw new Error('SQLSTATE secret column x')
      })
      scope.get('/status/:n', async (req) => {
        throw httpError(Number((req.params as { n: string }).n), 'secret text', 'X_SECRET_CODE')
      })
      scope.get('/refuse', async () => {
        throw new PartnerRefusal('INVALID')
      })
      scope.get('/slow-down', async () => {
        throw Object.assign(new Error('rate limit details for 10.0.0.1'), { statusCode: 429 })
      })
      scope.post(
        '/validated',
        {
          schema: {
            body: {
              type: 'object',
              required: ['secret_field_name'],
              properties: { secret_field_name: { type: 'string' } }
            }
          }
        },
        async () => ({ ok: true })
      )
    },
    { prefix: '/t' }
  )
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  resetPartnerHostsForTest()
})

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found.' } }

describe('partnerHostOnly', () => {
  it('answers the 404 envelope on an internal request', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/host-only', headers: { host: HOST } })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('answers 404 on a strict host (a proof whose host matches no partner host)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/t/host-only',
      headers: { host: 'other.example.com', [PARTNER_PROOF_HEADER]: PROOF }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('lets a partner-host request through', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/host-only', headers: onPartnerHost })
    expect(res.statusCode).toBe(200)
  })
})

describe('requirePartnerCaller', () => {
  it('refuses NOT_FOUND while the wall says deny', async () => {
    wall.answer = { kind: 'deny' }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('refuses an internal caller', async () => {
    wall.answer = { kind: 'internal' }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it("refuses a partner of another workspace than the host's", async () => {
    wall.answer = { kind: 'partner', caller: caller('99999999-9999-4999-8999-999999999999') }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it("sets req.partnerCaller for a partner of the host's workspace", async () => {
    wall.answer = { kind: 'partner', caller: caller(WS.toUpperCase()) }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ org: '22222222-2222-4222-8222-222222222222' })
  })
})

describe('partnerErrorHandler', () => {
  it('turns any other error into BUSY, never echoing its text', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/boom' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ error: { code: 'BUSY', message: 'Busy. Try again shortly.' } })
    expect(res.body).not.toMatch(/SQLSTATE|secret|column|\bx\b/)
  })

  it('answers the items ForbiddenError (partner role policy gap) NOT_FOUND, filing nothing', async () => {
    tracked.calls = []
    const res = await app.inject({ method: 'GET', url: '/t/forbidden' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
    expect(tracked.calls).toEqual([])
  })

  it('answers a PartnerRefusal with its envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/refuse' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({
      error: { code: 'INVALID', message: 'That request is not valid.' }
    })
  })

  it('answers a validation error INVALID without naming the field', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/validated', payload: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('INVALID')
    expect(res.body).not.toContain('secret_field_name')
  })

  it('answers an unreadable body INVALID', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/t/validated',
      headers: { 'content-type': 'application/json' },
      payload: '{"secret_field_name":'
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('INVALID')
  })

  it('answers a 429 RATE_LIMITED', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/slow-down' })
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.' }
    })
    expect(res.body).not.toContain('10.0.0.1')
  })
})

describe('partnerErrorHandler: refusals by status (authenticate throws these)', () => {
  it('401 answers NOT_ALLOWED with HTTP 401, never the message or code, and files nothing', async () => {
    tracked.calls = []
    const res = await app.inject({ method: 'GET', url: '/t/status/401' })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } })
    expect(res.body).not.toContain('secret text')
    expect(res.body).not.toContain('X_SECRET_CODE')
    expect(tracked.calls).toEqual([])
  })

  it('403 answers NOT_ALLOWED 403', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/status/403' })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } })
  })

  it('404 answers NOT_FOUND 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/status/404' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('any other 4xx answers INVALID 400', async () => {
    for (const n of [400, 409, 413, 422]) {
      const res = await app.inject({ method: 'GET', url: `/t/status/${n}` })
      expect(res.statusCode, String(n)).toBe(400)
      expect(res.json().error.code).toBe('INVALID')
      expect(res.body).not.toContain('secret text')
    }
    expect(tracked.calls).toEqual([])
  })

  it('a 5xx answers BUSY 503 and is filed', async () => {
    tracked.calls = []
    const res = await app.inject({ method: 'GET', url: '/t/status/502' })
    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('BUSY')
    expect(res.body).not.toContain('secret text')
    expect(tracked.calls).toHaveLength(1)
  })

  it('a plain Error answers BUSY 503 and goes to trackError', async () => {
    tracked.calls = []
    const res = await app.inject({ method: 'GET', url: '/t/boom' })
    expect(res.statusCode).toBe(503)
    expect(tracked.calls).toHaveLength(1)
    expect(tracked.calls[0]).toMatchObject({ source: 'server', route: 'GET /t/boom' })
  })
})

describe('partnerApiRoutes', () => {
  it('answers NOT_FOUND for a path no route claims, on any host', async () => {
    for (const headers of [{ host: HOST }, onPartnerHost]) {
      const res = await app.inject({ method: 'GET', url: '/api/partner/nothing-here', headers })
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual(NOT_FOUND)
    }
  })

  it('runs partnerHostOnly as the first onRequest hook of every route under the prefix', async () => {
    const probe = Fastify({ logger: false })
    const seen = new Map<string, { onRequest: unknown[]; preHandler: unknown[] }>()
    const list = (v: unknown) => (v == null ? [] : Array.isArray(v) ? [...v] : [v])
    const parsed = { count: 0 }
    probe.removeContentTypeParser('application/json')
    probe.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      parsed.count++
      try {
        done(null, JSON.parse(String(body)))
      } catch (err) {
        done(Object.assign(err as Error, { statusCode: 400 }), undefined)
      }
    })
    await probe.register(
      async (scope) => {
        await partnerApiRoutes(scope)
        // Runs after the partner hook (same scope, added later): sees the final lists.
        scope.addHook('onRoute', (r) => {
          const methods = Array.isArray(r.method) ? r.method : [r.method]
          if (!methods.includes('GET') && !methods.includes('POST')) return
          seen.set(r.url, { onRequest: list(r.onRequest), preHandler: list(r.preHandler) })
        })
        scope.get('/plain', async () => ({}))
        scope.get('/listed', { preHandler: [requirePartnerCaller] }, async () => ({}))
        scope.get('/own-on-request', { onRequest: [requirePartnerCaller] }, async () => ({}))
        scope.post('/body', async () => ({ ok: true }))
        await scope.register(async (child) => {
          child.get('/nested', async () => ({}))
        })
      },
      { prefix: '/api/partner' }
    )
    await probe.ready()
    expect(seen.get('/api/partner/plain')).toEqual({ onRequest: [partnerHostOnly], preHandler: [] })
    expect(seen.get('/api/partner/listed')).toEqual({
      onRequest: [partnerHostOnly],
      preHandler: [requirePartnerCaller]
    })
    expect(seen.get('/api/partner/own-on-request')).toEqual({
      onRequest: [partnerHostOnly, requirePartnerCaller],
      preHandler: []
    })
    expect(seen.get('/api/partner/nested')).toEqual({
      onRequest: [partnerHostOnly],
      preHandler: []
    })
    const nested = await probe.inject({
      method: 'GET',
      url: '/api/partner/nested',
      headers: { host: HOST }
    })
    expect(nested.statusCode).toBe(404)
    expect(nested.json()).toEqual(NOT_FOUND)
    const res = await probe.inject({
      method: 'GET',
      url: '/api/partner/plain',
      headers: { host: HOST }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
    const ok = await probe.inject({
      method: 'GET',
      url: '/api/partner/plain',
      headers: onPartnerHost
    })
    expect(ok.statusCode).toBe(200)
    // Off a partner host the body is never read: a body that does not parse still answers
    // NOT_FOUND, and the parser never ran.
    const bad = await probe.inject({
      method: 'POST',
      url: '/api/partner/body',
      headers: { host: HOST, 'content-type': 'application/json' },
      payload: '{not json'
    })
    expect(bad.statusCode).toBe(404)
    expect(bad.json()).toEqual(NOT_FOUND)
    expect(parsed.count).toBe(0)
    const good = await probe.inject({
      method: 'POST',
      url: '/api/partner/body',
      headers: { ...onPartnerHost, 'content-type': 'application/json' },
      payload: '{}'
    })
    expect(good.statusCode).toBe(200)
    expect(parsed.count).toBe(1)
    await probe.close()
  })
})

describe('partnerApiRoutes: the per-user limit', () => {
  it('runs partnerApiRateLimit on every signed-in route (only POST /invites/accept is open)', async () => {
    const probe = Fastify({ logger: false })
    const routes: Array<{ key: string; pre: unknown[] }> = []
    probe.addHook('onRoute', (r) => {
      const pre = r.preHandler
      const list = pre == null ? [] : Array.isArray(pre) ? [...pre] : [pre]
      const methods = Array.isArray(r.method) ? r.method : [r.method]
      for (const m of methods)
        if (m !== 'HEAD' && m !== 'OPTIONS' && r.url.startsWith('/api/partner'))
          routes.push({ key: `${m} ${r.url}`, pre: list })
    })
    probe.decorate('redis', {} as never)
    await probe.register(partnerApiRoutes, { prefix: '/api/partner' })
    await probe.ready()
    await probe.close()
    expect(routes.length).toBeGreaterThan(10)
    // Two doorways run their OWN budget instead of the API budget: telemetry
    // (routes/partner/telemetry.ts) and chat + presence (routes/partner/chat.ts). A beacon storm or a
    // busy chat never spends the person's real work, and the other way round.
    const { partnerTelemetryRateLimit } = await import('./telemetry.js')
    const telemetry = routes.filter((r) => r.key.includes(' /api/partner/telemetry/'))
    expect(telemetry.length).toBeGreaterThan(5)
    for (const r of telemetry) {
      expect(r.pre, r.key).toContain(partnerTelemetryRateLimit)
      expect(r.pre, r.key).not.toContain(partnerApiRateLimit)
    }
    const { partnerChatRateLimit } = await import('./chat.js')
    const isChat = (key: string) =>
      key.includes(' /api/partner/chat/') || key.includes(' /api/partner/presence/')
    // Calls (routes/partner/chat-huddle.ts) have budgets of their own (review M-1): a busy
    // conversation must never spend the budget that keeps the person in their call.
    const { partnerHuddleCallLimit, partnerHuddleReadLimit } = await import('./chat-huddle.js')
    const isHuddle = (key: string) => key.includes(' /api/partner/chat/huddle/')
    const chat = routes.filter((r) => isChat(r.key) && !isHuddle(r.key))
    expect(chat.length).toBeGreaterThan(15)
    for (const r of chat) {
      expect(r.pre, r.key).toContain(partnerChatRateLimit)
      expect(r.pre, r.key).not.toContain(partnerApiRateLimit)
    }
    const huddle = routes.filter((r) => isHuddle(r.key))
    expect(huddle.length).toBe(7)
    for (const r of huddle) {
      const own = r.pre.includes(partnerHuddleCallLimit) || r.pre.includes(partnerHuddleReadLimit)
      expect(own, r.key).toBe(true)
      expect(r.pre, r.key).not.toContain(partnerChatRateLimit)
      expect(r.pre, r.key).not.toContain(partnerApiRateLimit)
    }
    const open = routes
      .filter((r) => !r.key.includes(' /api/partner/telemetry/') && !isChat(r.key))
      .filter((r) => !r.pre.includes(partnerApiRateLimit))
      .map((r) => r.key)
    expect(open).toEqual(['POST /api/partner/invites/accept'])
  })
})
