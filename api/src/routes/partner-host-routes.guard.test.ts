import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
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

// A partner host from the database (nivaro_partner_hosts), judged by the late gate: its row is
// faked here (active, a configured partner workspace, the SHA-256 of DB_PROOF).
const dbHost = vi.hoisted(() => ({
  hostname: 'suppliers.test',
  workspace: '0a0b0c0d-0000-4000-8000-00000000beef',
  // sha256('5d1c8e2a7f4b9036e1d5c8a2f7b4e9036c1d5a8e')
  proofHash: '',
  proof: '5d1c8e2a7f4b9036e1d5c8a2f7b4e9036c1d5a8e'
}))
vi.mock('../services/partner/config.js', async (orig) => {
  const real = (await orig()) as Record<string, unknown>
  const { createHash } = await import('node:crypto')
  dbHost.proofHash = createHash('sha256').update(dbHost.proof).digest('hex')
  return {
    ...real,
    partnerConfig: async () => ({
      workspaces: new Map([[dbHost.workspace, { workspaceId: dbHost.workspace }]]),
      hosts: [
        {
          id: 1,
          workspaceId: dbHost.workspace,
          hostname: dbHost.hostname,
          origin: null,
          proofHash: dbHost.proofHash,
          status: 'active'
        }
      ],
      views: new Map()
    }),
    // The no-proof host gate (finding F1) reads the active host names, not partnerConfig.
    partnerActiveHostsSync: () => new Set([dbHost.hostname]),
    partnerActiveHosts: async () => new Set([dbHost.hostname])
  }
})

import fastifyCors from '@fastify/cors'
import Fastify, { type FastifyInstance } from 'fastify'
import {
  PARTNER_HOST_HEADER,
  PARTNER_PROOF_HEADER,
  type PartnerHost,
  partnerHostEarlyGate,
  partnerHostLateGate,
  partnerRouteAllowed,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../services/partner-hosts.js'

/**
 * Partner hosts guard: every route this API registers (core routes under /api and the root
 * public plugins server.ts mounts, plus an extension-registered route) is asked for on a partner
 * host. Only the partner list may answer there; everything else must meet the gate's 404. A
 * valid proof on an unknown host, or a proof header that is present but invalid (wrong, junk,
 * empty), gets nothing at all. The partner host NAME alone (Host, X-Forwarded-Host or the edge's
 * x-nivaro-partner-host, with no proof header) is internal: nothing is refused. With a valid
 * proof the edge's host header picks the host even when a proxy rewrote X-Forwarded-Host to the
 * API's own name.
 *
 * Hook order as in a self-hosted server.ts: the early gate first, the late gate (database hosts)
 * right after it, then CORS (so a preflight on the partner host meets the gate, not CORS), then a
 * terminator that answers {passed, route} — no handler runs, so the test judges the gates over
 * the real route table without a database (the partner host rows are faked). The source-order
 * test at the end keeps the early gate the FIRST hook of server.ts and realtime-server.ts.
 */

const PROOF = '9f3b7c1d5e8a2f604b9c3d7e1a5f8b2c'
const HOST: PartnerHost = {
  host: 'portal.test',
  workspace: null,
  routes: ['/api/partner-portal/']
}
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
  setStaticPartnerHostsForTest([HOST], PROOF)
  app = Fastify({ logger: false, trustProxy: true })
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods) routes.push({ method, url: route.url, path: fill(route.url) })
  })
  app.addHook('onRequest', partnerHostEarlyGate)
  app.addHook('onRequest', partnerHostLateGate)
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
  // The partner API (/api/partner/*) is the real one, mounted by registerRoutes
  // (routes/partner/index.ts); test/unit/partner/partner-routes.guard.test.ts pins its route list.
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
const onDbHost = () => ({ host: dbHost.hostname, [PARTNER_PROOF_HEADER]: dbHost.proof })
const DB_HOST: PartnerHost = { host: dbHost.hostname, workspace: dbHost.workspace, routes: [] }

/** The partner API answers on every non-strict partner host, any method (written out here). */
const isPartnerApi = (url: string) => url.startsWith('/api/partner/')
/** The real deployment shape: the edge adds the proof and its host header, a proxy in between
 *  (Traefik v3) overwrote X-Forwarded-Host with the API's own name. */
const API_HOST = 'efp-staging-api.example.com'
const viaEdge = {
  host: API_HOST,
  'x-forwarded-host': API_HOST,
  [PARTNER_HOST_HEADER]: 'portal.test',
  [PARTNER_PROOF_HEADER]: PROOF
}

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
    // Exactly the sign-in / identity set and the partner API answer among core routes.
    expect(answered.filter((a) => !MAY_ANSWER.has(a) && !isPartnerApi(a.split(' ')[1]))).toEqual([])
    expect(answered.length).toBeGreaterThan(0)
    expect(answered).not.toContain('PATCH /api/auth/me')
    // The real partner API is in the table and answers there.
    expect(answered).toContain('GET /api/partner/records/:collection')
    expect(answered).toContain('POST /api/partner/invites/accept')
  }, 180_000)

  it('on a database partner host, only the sign-in set and the partner API answer', async () => {
    const leaks: string[] = []
    const answered: string[] = []
    for (const r of routes) {
      const inside = await ask(r.method, r.path, { host: INTERNAL })
      const outside = await ask(r.method, r.path, onDbHost())
      const expected =
        inside.route !== null &&
        (MAY_ANSWER.has(`${r.method} ${r.url}`) || isPartnerApi(r.url)) &&
        partnerRouteAllowed(DB_HOST, r.method, inside.route)
      if (expected) {
        answered.push(`${r.method} ${r.url}`)
        if (outside.status !== 200 || outside.route !== inside.route)
          leaks.push(`${r.method} ${r.url}: listed but refused (${outside.status})`)
      } else if (outside.status !== 404 || (r.method !== 'HEAD' && outside.body !== REFUSED)) {
        leaks.push(
          `${r.method} ${r.url}: answered on the database partner host (${outside.status})`
        )
      }
    }
    expect(leaks).toEqual([])
    expect(answered.some((a) => isPartnerApi(a.split(' ')[1]))).toBe(true)
    expect(answered).toContain('GET /api/auth/me')
    // A wrong proof, or the right proof on another host: nothing at all.
    for (const headers of [
      { host: dbHost.hostname, [PARTNER_PROOF_HEADER]: 'w'.repeat(40) },
      { host: INTERNAL, [PARTNER_PROOF_HEADER]: dbHost.proof }
    ])
      for (const r of routes) {
        const a = await ask(r.method, r.path, headers)
        if (a.status !== 404 || (r.method !== 'HEAD' && a.body !== REFUSED))
          leaks.push(`${r.method} ${r.url} ${JSON.stringify(headers)}: ${a.status}`)
      }
    expect(leaks).toEqual([])
  }, 240_000)

  it('with the proof, the edge host header picks the partner host over X-Forwarded-Host', async () => {
    const differences: string[] = []
    let answered = 0
    for (const r of routes) {
      const direct = await ask(r.method, r.path, partner)
      const edge = await ask(r.method, r.path, viaEdge)
      if (edge.status === 200) answered++
      if (edge.status !== direct.status || edge.body !== direct.body)
        differences.push(`${r.method} ${r.url}: ${edge.status} vs ${direct.status}`)
    }
    expect(differences).toEqual([])
    expect(answered).toBeGreaterThan(0)
    // A listed route answers (not the 404 a strict host gets); an internal one does not.
    const listed = await ask('POST', '/api/auth/login/password', viaEdge)
    expect(listed.status).toBe(200)
    expect(listed.route).toBe('/api/auth/login/password')
    expect((await ask('GET', '/api/items/x', viaEdge)).status).toBe(404)
    // Without the edge header, the same request is strict: nothing answers (the staging bug).
    const { [PARTNER_HOST_HEADER]: _h, ...noHeader } = viaEdge
    expect((await ask('POST', '/api/auth/login/password', noHeader)).status).toBe(404)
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
      { host: 'portal.test', [PARTNER_PROOF_HEADER]: '' },
      // The edge's host header naming an unknown host, empty, or a duplicate: strict, even on
      // the partner host name.
      { ...viaEdge, host: 'portal.test', [PARTNER_HOST_HEADER]: INTERNAL },
      { ...viaEdge, [PARTNER_HOST_HEADER]: '' },
      { ...viaEdge, [PARTNER_HOST_HEADER]: 'portal.test, portal.test' },
      // An invalid proof never lets the edge's host header pick a host.
      { ...viaEdge, [PARTNER_PROOF_HEADER]: 'junk' }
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
      // The edge's host header with no proof is ignored entirely.
      const byEdgeHeader = await ask(r.method, r.path, {
        host: INTERNAL,
        [PARTNER_HOST_HEADER]: 'portal.test'
      })
      for (const [label, a] of [
        ['host', byHost],
        ['x-forwarded-host', byForward],
        [PARTNER_HOST_HEADER, byEdgeHeader]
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

  for (const [file, fn, multiTenant] of [
    ['server.ts', 'export async function buildServer', 'if (!isMultiTenant())'],
    ['realtime-server.ts', 'export async function buildRealtimeServer', 'if (!shared)']
  ] as const) {
    it(`${file}: the early partner gate is the first hook that can answer a request`, () => {
      const src = readFileSync(join(SRC, file), 'utf8')
      const body = src.slice(src.indexOf(fn))
      const gate = body.indexOf("app.addHook('onRequest', partnerHostEarlyGate)")
      expect(gate, 'gate registered').toBeGreaterThan(0)
      const earlier = [...body.matchAll(CAN_ANSWER)]
        .filter((m) => (m.index ?? 0) < gate)
        .map((m) => m[0])
      expect(earlier).toEqual([])
    })

    it(`${file}: the late gate follows the early gate (single app) or the tenant hook`, () => {
      const src = readFileSync(join(SRC, file), 'utf8')
      const body = src.slice(src.indexOf(fn))
      const early = body.indexOf("app.addHook('onRequest', partnerHostEarlyGate)")
      // Single app: the very next hook registration.
      const single = body.indexOf(`${multiTenant} app.addHook('onRequest', partnerHostLateGate)`)
      expect(single, 'late gate right after the early gate').toBeGreaterThan(early)
      const between = [...body.slice(early + 1, single).matchAll(CAN_ANSWER)].map((m) => m[0])
      expect(between).toEqual([])
      // Multi-tenant: the line right after the tenant hook.
      const tenant = body.indexOf("app.addHook('onRequest', tenantHook)")
      expect(tenant).toBeGreaterThan(early)
      const next = [...body.slice(tenant + 1).matchAll(CAN_ANSWER)][0]?.[0]
      expect(next).toBe("app.addHook('onRequest'")
      expect(body.slice(tenant + 1).match(/app\.addHook\('onRequest', (\w+)\)/)?.[1]).toBe(
        'partnerHostLateGate'
      )
    })
  }
})

describe('partner host name (source)', () => {
  const SRC = join(import.meta.dirname, '..')
  function sources(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        if (name !== 'test' && name !== 'node_modules') sources(p, out)
      } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts'))
        out.push(p)
    }
    return out
  }
  const files = sources(SRC).map((p) => ({ rel: relative(SRC, p), src: readFileSync(p, 'utf8') }))

  it('only services/partner-hosts.ts reads the edge host header', () => {
    const readers = files
      .filter((f) => /x-nivaro-partner-host|PARTNER_HOST_HEADER/.test(f.src))
      .map((f) => f.rel)
    expect(readers).toEqual(['services/partner-hosts.ts'])
  })

  it('partnerHostNameOf stays private to partner-hosts.ts', () => {
    const src = files.find((f) => f.rel === 'services/partner-hosts.ts')?.src ?? ''
    expect(src).not.toMatch(/export\s+(async\s+)?function\s+partnerHostNameOf\b/)
    expect(src).not.toMatch(/export\s*\{[^}]*\bpartnerHostNameOf\b/)
    const callers = files
      .filter((f) => f.rel !== 'services/partner-hosts.ts' && /\bpartnerHostNameOf\(/.test(f.src))
      .map((f) => f.rel)
    expect(callers).toEqual([])
  })

  it('partner-hosts.ts reads the request host in partnerHostNameOf only', () => {
    // Code only: the comments describe req.hostname.
    const src = (files.find((f) => f.rel === 'services/partner-hosts.ts')?.src ?? '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    const start = src.indexOf('function partnerHostNameOf(')
    const end = src.indexOf('\n}\n', start)
    expect(start).toBeGreaterThan(0)
    const reads = [...src.matchAll(/req\.hostname|headers\.host\b|x-forwarded-host'?\]/g)]
    expect(reads.length).toBeGreaterThan(0)
    for (const m of reads) {
      const at = m.index ?? 0
      expect(at > start && at < end, `${m[0]} outside partnerHostNameOf`).toBe(true)
    }
  })

  /** Every file that makes a partner decision on a request resolves the host through
   *  partnerHostOf (cached on the request) — never by reading the host itself. Files that read a
   *  host for something else are listed with the reason. */
  const HOST_READ_FOR_OTHER_REASONS: Record<string, string> = {
    'plugins/graphql.ts': 'builds a URL base for the upgrade path; partner check = proof only',
    'services/socket-handshake-session.ts': 'Origin check of the socket handshake',
    'services/partner/invites.ts':
      'reads the STORED nivaro_partner_hosts.hostname for mailed-link origins; the request host comes from partnerHostOf',
    'routes/admin-partner/validate.ts':
      'builds a REFUSAL list of the instance’s own names (PUBLIC_URL, ADMIN_URL, trustedRequestHost, every raw X-Forwarded-Host entry and Host) that a partner host or front-end origin may not be; more names only refuse more admin input, and it never judges a request',
    'routes/admin-partner.ts':
      'reads the STORED nivaro_partner_hosts.hostname and the admin body field `hostname` (validated by admin-partner/validate.ts); it never reads the request host',
    'routes/admin/provision.ts':
      'normalises the STORED nivaro_partner_hosts.hostname to find the row the control plane provisions; it never reads the request host'
  }
  it('partner code never reads the request host itself', () => {
    const PARTNER = /partner-hosts\.js|partner-accounts\.js|partner-auth\.js|\.partnerHost\b/
    const HOST_READ =
      /\.hostname\b|headers\.host\b|headers\[['"]host['"]\]|x-forwarded-host|trustedRequestHost\(/
    const offenders = files
      .filter((f) => f.rel !== 'services/partner-hosts.ts')
      .filter((f) => PARTNER.test(f.src) && HOST_READ.test(f.src))
      .map((f) => f.rel)
      .filter((rel) => !(rel in HOST_READ_FOR_OTHER_REASONS))
    expect(offenders).toEqual([])
    for (const rel of Object.keys(HOST_READ_FOR_OTHER_REASONS))
      expect(
        files.some((f) => f.rel === rel && PARTNER.test(f.src) && HOST_READ.test(f.src)),
        `stale entry ${rel}`
      ).toBe(true)
  })

  it('the call sites that resolve a request partner host', () => {
    const callers = files
      .filter((f) => f.rel !== 'services/partner-hosts.ts' && /\bpartnerHostOf\(/.test(f.src))
      .map((f) => f.rel)
      .sort()
    expect(callers).toEqual([
      'middleware/authenticate.ts',
      'middleware/workspace.ts',
      'routes/auth.ts',
      'routes/partner-auth.ts',
      'routes/partner/guard.ts',
      // The password re-check counts failures on this host's own sign-in counters.
      'services/partner/authenticator.ts',
      'services/partner/extension-api.ts',
      'services/partner/invites.ts'
    ])
  })
})
