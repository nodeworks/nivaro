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

import Fastify, { type FastifyInstance } from 'fastify'
import {
  PARTNER_ALWAYS,
  PARTNER_PROOF_HEADER,
  type PartnerHost,
  partnerHostGate,
  partnerRouteAllowed,
  resetPartnerHostsForTest
} from '../services/partner-hosts.js'

/**
 * Partner hosts guard: every route this API registers (core routes under /api and the root
 * public plugins server.ts mounts) is asked for on a partner host. Only the partner list may
 * answer there; everything else must meet the gate's 404. And the partner host NAME alone
 * (Host or X-Forwarded-Host, no edge proof) is internal: nothing is refused.
 *
 * No handler runs: a terminator hook right after the gate answers {passed, route}, so the test
 * judges the gate alone, over the real route table, without a database.
 */

const PROOF = 'proof-'.repeat(8)
const HOST: PartnerHost = { host: 'vendors.test', workspace: null, routes: ['/api/vendor/'] }
const ENV = {
  PARTNER_HOSTS: JSON.stringify([HOST]),
  PARTNER_HOST_PROOF: PROOF
} as NodeJS.ProcessEnv

type Route = { method: string; url: string; path: string }
let app: FastifyInstance
const routes: Route[] = []

/** A concrete path for a route pattern: every :param (regex included) → 1, a wildcard → x. */
function fill(url: string): string {
  return url.replace(/:[A-Za-z0-9_]+(\([^)]*\))?/g, '1').replace(/\*/g, 'x')
}

beforeAll(async () => {
  resetPartnerHostsForTest(ENV)
  app = Fastify({ logger: false, trustProxy: true })
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) routes.push({ method, url: route.url, path: fill(route.url) })
  })
  app.addHook('onRequest', partnerHostGate)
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
  await app.ready()
}, 180_000)

afterAll(async () => {
  await app?.close()
  resetPartnerHostsForTest()
})

type Answer = { status: number; body: string; route: string | null }

async function ask(method: string, url: string, headers: Record<string, string>): Promise<Answer> {
  const res = await app.inject({ method: method as never, url, headers })
  const route = res.headers['x-test-route']
  return { status: res.statusCode, body: res.body, route: typeof route === 'string' ? route : null }
}

const REFUSED = JSON.stringify({ error: 'Not found' })
const partner = { host: 'vendors.test', [PARTNER_PROOF_HEADER]: PROOF }

describe('partner host route guard', () => {
  it('enumerates the real route table, partner sign-in paths included', () => {
    expect(routes.length).toBeGreaterThan(1000)
    const has = (method: string, url: string) =>
      routes.some((r) => r.method === method && r.url === url)
    // The PARTNER_ALWAYS entries that exist today are real routes (email-code and
    // password-reset come with partner sign-in).
    expect(has('POST', '/api/auth/login/password')).toBe(true)
    expect(has('POST', '/api/auth/totp')).toBe(true)
    expect(has('POST', '/api/two-factor/setup')).toBe(true)
    expect(has('POST', '/api/two-factor/verify')).toBe(true)
    expect(has('GET', '/api/two-factor/status')).toBe(true)
    expect(has('POST', '/api/auth/logout')).toBe(true)
    expect(has('GET', '/api/auth/me')).toBe(true)
    expect(has('GET', '/api/version')).toBe(true)
  })

  it('on the partner host, only listed routes answer; every other route gets the 404', async () => {
    const internal = { host: 'efp.internal' }
    const leaks: string[] = []
    const answered: string[] = []
    for (const r of routes) {
      const inside = await ask(r.method, r.path, internal)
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
    // Whatever answers is on the partner list, nothing more.
    for (const a of answered) {
      const path = a.split(' ')[1]
      expect(
        [...PARTNER_ALWAYS, ...HOST.routes].some(
          (p) => path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`)
        ),
        a
      ).toBe(true)
    }
    // …and, independent of the module's own list, only sign-in / identity / the host's routes.
    const GUARD = ['/api/auth/', '/api/two-factor/', '/api/version', '/api/vendor/']
    const NEVER = [
      'POST /api/auth/login/token',
      'POST /api/auth/masquerade',
      'GET /api/auth/ws-token',
      'POST /api/two-factor/disable',
      'POST /api/auth/setup'
    ]
    for (const a of answered) {
      expect(
        GUARD.some((g) => a.split(' ')[1].startsWith(g)),
        a
      ).toBe(true)
      expect(NEVER.includes(a), a).toBe(false)
    }
    expect(answered.length).toBeGreaterThan(0)
  }, 180_000)

  it('refuses sockets, GraphQL, the SPA and unknown paths on the partner host', async () => {
    for (const [method, url] of [
      ['GET', '/socket.io/?EIO=4&transport=polling'],
      ['POST', '/api/graphql'],
      ['GET', '/api/graphql/stream'],
      ['GET', '/'],
      ['GET', '/index.html'],
      ['GET', '/api/vendor/nothing-here'],
      ['GET', '/api/no-such-route']
    ]) {
      const res = await ask(method, url, partner)
      expect(res.status, url).toBe(404)
      expect(res.body, url).toBe(REFUSED)
    }
  })

  it('treats the partner host name without the proof as internal (Host or X-Forwarded-Host)', async () => {
    const differences: string[] = []
    for (const r of routes) {
      const inside = await ask(r.method, r.path, { host: 'efp.internal' })
      const byHost = await ask(r.method, r.path, { host: 'vendors.test' })
      const byForward = await ask(r.method, r.path, {
        host: 'api:3055',
        'x-forwarded-host': 'vendors.test'
      })
      const wrongProof = await ask(r.method, r.path, {
        host: 'vendors.test',
        [PARTNER_PROOF_HEADER]: 'x'.repeat(48)
      })
      for (const [label, a] of [
        ['host', byHost],
        ['x-forwarded-host', byForward],
        ['wrong proof', wrongProof]
      ] as const)
        if (a.status !== inside.status || a.body !== inside.body)
          differences.push(`${r.method} ${r.url} (${label}): ${a.status} vs ${inside.status}`)
    }
    expect(differences).toEqual([])
  }, 180_000)
})
