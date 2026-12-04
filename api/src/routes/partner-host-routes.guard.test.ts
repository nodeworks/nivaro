import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../config.js', () => ({
  config: {
    NODE_ENV: 'test',
    DB_DATABASE: 'testdb',
    DB_HOST: 'localhost',
    REDIS_URL: 'redis://localhost:6379',
    ENCRYPTION_KEY: null,
    PUBLIC_URL: 'http://localhost:3055',
    ADMIN_URL: 'http://localhost:3056',
    SESSION_SECRET: 'x'.repeat(32),
    OIDC_ISSUER: 'https://login.example.com',
    OIDC_CLIENT_ID: 'test',
    OIDC_CLIENT_SECRET: 'test',
    OIDC_REDIRECT_URI: 'http://localhost:3055/api/auth/callback',
    STORAGE_LOCAL_ROOT: '/tmp'
  }
}))

import fastifyCors from '@fastify/cors'
import Fastify, { type FastifyInstance } from 'fastify'
import {
  PARTNER_PROOF_HEADER,
  type PartnerHost,
  partnerHostGate,
  partnerRouteAllowed,
  resetPartnerHostsForTest
} from '../services/partner-hosts.js'

/**
 * Partner hosts guard: every route this API registers (core routes under /api and the root
 * public plugins server.ts mounts, plus an extension-registered route) is asked for on a partner
 * host. Only the partner list may answer there; everything else must meet the gate's 404. A
 * valid proof on an unknown host, or a proof header that is present but invalid (wrong, junk,
 * empty), gets nothing at all. The partner host NAME alone (Host or X-Forwarded-Host, with no
 * proof header) is internal: nothing is refused.
 *
 * Hook order as in server.ts: the gate first, then CORS (so a preflight on the partner host meets
 * the gate, not CORS), then a terminator that answers {passed, route} — no handler runs, so the
 * test judges the gate over the real route table without a database. The source-order test at
 * the end keeps the gate the FIRST hook of server.ts and realtime-server.ts.
 */

const PROOF = '9f3b7c1d5e8a2f604b9c3d7e1a5f8b2c'
const HOST: PartnerHost = {
  host: 'portal.test',
  workspace: null,
  routes: ['/api/partner-portal/']
}
const ENV = {
  PARTNER_HOSTS: JSON.stringify([HOST]),
  PARTNER_HOST_PROOF: PROOF
} as NodeJS.ProcessEnv
const INTERNAL = 'intranet.test'

type Route = { method: string; url: string; path: string }
let app: FastifyInstance
const routes: Route[] = []

/** A concrete path for a route pattern: every :param (regex included) → 1, a wildcard → x. */
function fill(url: string): string {
  return url.replace(/:[A-Za-z0-9_]+(\([^)]*\))?/g, '1').replace(/\*/g, 'x')
}

const savedEnv = { ...process.env }

beforeAll(async () => {
  resetPartnerHostsForTest(ENV)
  // Configured, so routes/index.ts mounts the partner sign-in routes (routes/partner-auth.ts).
  Object.assign(process.env, ENV)
  app = Fastify({ logger: false, trustProxy: true })
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) routes.push({ method, url: route.url, path: fill(route.url) })
  })
  app.addHook('onRequest', partnerHostGate)
  // As server.ts: CORS answers preflights in its own root onRequest hook, after the gate.
  await app.register(fastifyCors, { origin: '*', credentials: false })
  app.addHook('onRequest', async (req, reply) => {
    const route = req.is404 ? null : (req.routeOptions.url ?? null)
    // The matched route also rides a header: a HEAD answer has no body.
    if (route) reply.header('x-test-route', route)
    return reply.code(200).send({ passed: true, route })
  })
  const { registerRoutes } = await import('./index.js')
  const { presencePublicRoutes } = await import('./presence.js')
  const { legacyCompatRoutes } = await import('../plugins/legacy-compat.js')
  const { formRendererRoutes } = await import('./form-renderer.js')
  const { sharePublicRoutes } = await import('./share-links.js')
  const { formStatusPublicRoutes } = await import('./form-status.js')
  const { oauthPublicRoutes } = await import('./oauth.js')
  const { statusPublicRoutes } = await import('./status.js')
  await app.register(presencePublicRoutes, { prefix: '/api/presence' })
  await app.register(registerRoutes, { prefix: '/api' })
  await app.register(legacyCompatRoutes)
  await app.register(formRendererRoutes)
  await app.register(sharePublicRoutes)
  await app.register(formStatusPublicRoutes)
  await app.register(oauthPublicRoutes)
  await app.register(statusPublicRoutes)
  // An extension's routes, the way the loader mounts them (ctx.app.register under /api).
  await app.register(
    async (f) => {
      f.get('/fake-ext/records', async () => ({ ok: true }))
    },
    { prefix: '/api' }
  )
  await app.ready()
}, 180_000)

afterAll(async () => {
  await app?.close()
  process.env = { ...savedEnv }
  resetPartnerHostsForTest()
})

type Answer = { status: number; body: string; route: string | null }

async function ask(method: string, url: string, headers: Record<string, string>): Promise<Answer> {
  const res = await app.inject({ method: method as never, url, headers })
  const route = res.headers['x-test-route']
  return { status: res.statusCode, body: res.body, route: typeof route === 'string' ? route : null }
}

const REFUSED = JSON.stringify({ error: 'Not found' })
const partner = { host: 'portal.test', [PARTNER_PROOF_HEADER]: PROOF }

/** What may answer on the partner host, written out independently of the module's own list. */
const MAY_ANSWER = new Set([
  'POST /api/auth/login/password',
  'POST /api/auth/totp',
  'POST /api/two-factor/setup',
  'POST /api/two-factor/verify',
  'GET /api/two-factor/status',
  'HEAD /api/two-factor/status',
  'POST /api/auth/email-code/send',
  'POST /api/auth/email-code/verify',
  'POST /api/auth/password-reset/request',
  'POST /api/auth/password-reset/complete',
  'POST /api/auth/logout',
  'GET /api/auth/me',
  'HEAD /api/auth/me',
  'GET /api/version',
  'HEAD /api/version'
])

describe('partner host route guard', () => {
  it('enumerates the real route table, partner sign-in paths included', () => {
    expect(routes.length).toBeGreaterThan(1000)
    const has = (method: string, url: string) =>
      routes.some((r) => r.method === method && r.url === url)
    // Every PARTNER_ALWAYS entry is a real route (email-code and password-reset are mounted
    // only where partner hosts are configured, as here).
    for (const key of MAY_ANSWER) {
      const [method, url] = key.split(' ')
      expect(has(method, url), key).toBe(true)
    }
  })

  it('on the partner host, only listed routes answer; every other route gets the 404', async () => {
    const leaks: string[] = []
    const answered: string[] = []
    for (const r of routes) {
      const inside = await ask(r.method, r.path, { host: INTERNAL })
      const outside = await ask(r.method, r.path, partner)
      const expected =
        inside.route !== null &&
        partnerRouteAllowed(HOST, r.method, r.path) &&
        partnerRouteAllowed(HOST, r.method, inside.route)
      if (expected) {
        answered.push(`${r.method} ${r.url}`)
        if (outside.status !== 200 || outside.route !== inside.route)
          leaks.push(`${r.method} ${r.url}: listed but refused (${outside.status})`)
      } else if (outside.status !== 404 || (r.method !== 'HEAD' && outside.body !== REFUSED)) {
        leaks.push(`${r.method} ${r.url}: answered on the partner host (${outside.status})`)
      }
    }
    expect(leaks).toEqual([])
    // Exactly the sign-in / identity set answers among core routes, nothing more.
    expect(answered.filter((a) => !MAY_ANSWER.has(a))).toEqual([])
    expect(answered.length).toBeGreaterThan(0)
    expect(answered).not.toContain('PATCH /api/auth/me')
  }, 180_000)

  it('a valid proof on an unconfigured host, or a present but invalid proof, gets nothing', async () => {
    const leaks: string[] = []
    for (const headers of [
      { host: INTERNAL, [PARTNER_PROOF_HEADER]: PROOF } as Record<string, string>,
      // A spoofed X-Forwarded-Host naming the internal host keeps the request a partner one.
      { host: 'portal.test', 'x-forwarded-host': INTERNAL, [PARTNER_PROOF_HEADER]: PROOF },
      // A proof header that is present but wrong, junk-only or empty is never internal.
      { host: 'portal.test', [PARTNER_PROOF_HEADER]: 'x'.repeat(48) },
      { host: 'portal.test', [PARTNER_PROOF_HEADER]: 'junk, more' },
      { host: 'portal.test', [PARTNER_PROOF_HEADER]: '' }
    ])
      for (const r of routes) {
        const a = await ask(r.method, r.path, headers)
        if (a.status !== 404 || (r.method !== 'HEAD' && a.body !== REFUSED))
          leaks.push(`${r.method} ${r.url} ${JSON.stringify(headers)}: ${a.status}`)
      }
    expect(leaks).toEqual([])
  }, 180_000)

  it('refuses CORS preflights, sockets, GraphQL, the SPA and unknown paths on the partner host', async () => {
    const preflight = {
      origin: 'https://elsewhere.test',
      'access-control-request-method': 'POST'
    }
    // Internal: CORS answers the preflight.
    const inside = await app.inject({
      method: 'OPTIONS',
      url: '/api/items/x',
      headers: { host: INTERNAL, ...preflight }
    })
    expect(inside.statusCode).toBe(204)
    for (const url of ['/api/items/x', '/api/auth/login/password', '/api/partner-portal/x']) {
      const res = await app.inject({
        method: 'OPTIONS',
        url,
        headers: { ...partner, ...preflight }
      })
      expect(res.statusCode, url).toBe(404)
      expect(res.headers['access-control-allow-origin'], url).toBeUndefined()
    }
    for (const [method, url] of [
      ['GET', '/socket.io/?EIO=4&transport=polling'],
      ['POST', '/api/graphql'],
      ['GET', '/api/graphql/stream'],
      ['GET', '/'],
      ['GET', '/index.html'],
      ['GET', '/api/partner-portal/nothing-here'],
      ['GET', '/api/no-such-route']
    ]) {
      const res = await ask(method, url, partner)
      expect(res.status, url).toBe(404)
      expect(res.body, url).toBe(REFUSED)
    }
  })

  it('treats the partner host name with no proof header as internal (Host or X-Forwarded-Host)', async () => {
    const differences: string[] = []
    for (const r of routes) {
      const inside = await ask(r.method, r.path, { host: INTERNAL })
      const byHost = await ask(r.method, r.path, { host: 'portal.test' })
      const byForward = await ask(r.method, r.path, {
        host: 'api:3055',
        'x-forwarded-host': 'portal.test'
      })
      for (const [label, a] of [
        ['host', byHost],
        ['x-forwarded-host', byForward]
      ] as const)
        if (a.status !== inside.status || a.body !== inside.body)
          differences.push(`${r.method} ${r.url} (${label}): ${a.status} vs ${inside.status}`)
    }
    expect(differences).toEqual([])
  }, 180_000)

  // Last: it widens the process-wide extension list.
  it('an extension route answers there only once ctx.partnerHosts.allowRoutes lists it', async () => {
    const before = await ask('GET', '/api/fake-ext/records', partner)
    expect(before.status).toBe(404)
    expect(before.body).toBe(REFUSED)
    const { registrationMembers } = await import('../extensions/loader.js')
    const m = registrationMembers(
      'fake-ext',
      {
        app: {} as never,
        logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
        database: {} as never
      },
      { note: () => {}, own: () => {}, cronPrefix: 'ext:fake-ext:' }
    )
    m.partnerHosts?.allowRoutes(['/api/fake-ext/'])
    const after = await ask('GET', '/api/fake-ext/records', partner)
    expect(after.status).toBe(200)
    expect(after.route).toBe('/api/fake-ext/records')
    // A strict (unconfigured) host still gets nothing.
    const strict = await ask('GET', '/api/fake-ext/records', {
      host: INTERNAL,
      [PARTNER_PROOF_HEADER]: PROOF
    })
    expect(strict.status).toBe(404)
  }, 60_000)
})

describe('partner host gate order (source)', () => {
  const SRC = join(import.meta.dirname, '..')
  /** Every call that can add a hook able to answer a request, or register a plugin/route. */
  const CAN_ANSWER =
    /app\.addHook\(\s*'(onRequest|preParsing|preValidation|preHandler)'|app\.register\(|\b(?:register|start)[A-Z]\w*\(app\b/g

  for (const [file, fn] of [
    ['server.ts', 'export async function buildServer'],
    ['realtime-server.ts', 'export async function buildRealtimeServer']
  ] as const) {
    it(`${file}: the partner gate is the first hook that can answer a request`, () => {
      const src = readFileSync(join(SRC, file), 'utf8')
      const body = src.slice(src.indexOf(fn))
      const gate = body.indexOf("app.addHook('onRequest', partnerHostGate)")
      expect(gate, 'gate registered').toBeGreaterThan(0)
      const earlier = [...body.matchAll(CAN_ANSWER)]
        .filter((m) => (m.index ?? 0) < gate)
        .map((m) => m[0])
      expect(earlier).toEqual([])
    })
  }
})
