import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../../../config.js', () => ({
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

// One database partner host (nivaro_partner_hosts), faked: active, a configured partner
// workspace, the SHA-256 of `proof`.
const dbHost = vi.hoisted(() => ({
  hostname: 'suppliers.test',
  workspace: '0a0b0c0d-0000-4000-8000-00000000beef',
  proofHash: '',
  proof: '7e2c9a4f1b8d3065e2c9a4f1b8d3065e2c9a4f1b'
}))
vi.mock('../../../services/partner/config.js', async (orig) => {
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

// The two modules that build their OWN access gates (no partner wall in them: Task 8 relies on
// the route guard). Every exported function records its calls here.
const ownGateCalls = vi.hoisted(() => {
  const list: string[] = []
  /** The real module with every exported function wrapped to record `label.name` first. */
  const counted = async (label: string, orig: () => Promise<unknown>) => {
    const real = (await orig()) as Record<string, unknown>
    const out: Record<string, unknown> = { ...real }
    for (const [k, v] of Object.entries(real))
      if (typeof v === 'function')
        out[k] = (...args: unknown[]) => {
          list.push(`${label}.${k}`)
          return (v as (...a: unknown[]) => unknown)(...args)
        }
    return out
  }
  return { list, counted }
})
vi.mock('../../../services/queue-access.js', (orig) => ownGateCalls.counted('queue-access', orig))
vi.mock('../../../services/graphql-nested-access.js', (orig) =>
  ownGateCalls.counted('graphql-nested-access', orig)
)

import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type RouteOptions
} from 'fastify'
import { registerJsonBodyParser } from '../../../lib/json-body.js'
import { authenticate } from '../../../middleware/authenticate.js'
import { partnerHostOnly, requirePartnerCaller } from '../../../routes/partner/guard.js'
import { partnerNamespaceGuard } from '../../../routes/partner/namespace.js'
import {
  allowPartnerRoutes,
  PARTNER_ALWAYS,
  PARTNER_PROOF_HEADER,
  partnerHostEarlyGate,
  partnerHostLateGate,
  resetPartnerHostsForTest
} from '../../../services/partner-hosts.js'

/**
 * Partner API route guard (partner workspaces, Task 16). Builds the REAL route table (every core
 * route under /api, the root public plugins, an extension's routes) the way the host guard does
 * (routes/partner-host-routes.guard.test.ts), and proves for the partner API:
 *
 *  1. on a DATABASE partner host only PARTNER_ALWAYS, /api/partner/* and the prefixes an
 *     extension opened answer — every route, every method, HEAD included; path tricks (trailing
 *     slash, case, percent-encoding, dot segments) never reach anything else, and neither GraphQL
 *     nor sockets open even when an extension lists them;
 *  2. every /api/partner/* route runs `partnerHostOnly` as its FIRST onRequest hook (before the
 *     body is read) and, except the invite accept, `authenticate` and then `requirePartnerCaller`
 *     as preHandlers (no route treats a missing user as internal);
 *  3. every /api/partner/* route answers 404 NOT_FOUND on an internal host — real handler chain,
 *     with no body, a JSON body and a body that does not parse;
 *  4. the /api/partner/* route list is written out here: a new route fails this test until it is
 *     reviewed and added;
 *  5. queue-access.ts and graphql-nested-access.ts (gates with no partner wall in them) are never
 *     reached from a partner host: the whole route table, real handler chain, no call.
 *
 * Hook order as server.ts: early gate, late gate, the JSON parser, then a terminator that answers
 * {route} without running any handler — unless the request carries `x-real-chain`, when the real
 * preHandlers and handlers run (the database is the global test stand-in).
 */

const INTERNAL = 'intranet.test'
const PROOF_HEADERS = { host: dbHost.hostname, [PARTNER_PROOF_HEADER]: dbHost.proof }
const REAL_CHAIN = 'x-real-chain'
/** Asks the terminator for the matched route's merged hook lists instead of an answer. */
const HOOKS = 'x-route-hooks'
type HookList = Array<(...a: never[]) => unknown> | null
type RouteHooks = Record<'onRequest' | 'preParsing' | 'preValidation' | 'preHandler', HookList>
const hooksSeen: { value: RouteHooks | null } = { value: null }
/** The harness's root onRequest hooks (server.ts's gates and the terminator). */
const HARNESS_ROOT_HOOKS = new Set<unknown>()

type Route = { method: string; url: string; path: string; options: RouteOptions }
let app: FastifyInstance
const routes: Route[] = []

/** A concrete path for a route pattern: every :param (regex included) → 1, a wildcard → x. */
function fill(url: string): string {
  return url.replace(/:[A-Za-z0-9_]+(\([^)]*\))?/g, '1').replace(/\*/g, 'x')
}

/** The partner API, written out: method + pattern. A new /api/partner/ route must be added here
 *  (after a review of its gates) or this test fails. */
const PARTNER_API = [
  'GET /api/partner/me',
  'PATCH /api/partner/me',
  'POST /api/partner/me/authenticator',
  'POST /api/partner/me/authenticator/confirm',
  'POST /api/partner/me/sessions/end-others',
  'GET /api/partner/workspace',
  'GET /api/partner/records/:collection',
  'POST /api/partner/records/:collection',
  'GET /api/partner/records/:collection/:id',
  'PATCH /api/partner/records/:collection/:id',
  'POST /api/partner/records/:collection/:id/move',
  'GET /api/partner/records/:collection/:id/form',
  'GET /api/partner/records/:collection/:id/files',
  'POST /api/partner/records/:collection/:id/files',
  'GET /api/partner/files/:id',
  'GET /api/partner/records/:collection/:id/comments',
  'POST /api/partner/records/:collection/:id/comments',
  'GET /api/partner/notifications',
  'POST /api/partner/notifications/read',
  'GET /api/partner/team',
  'POST /api/partner/team/invites',
  'PATCH /api/partner/team/:userId',
  'GET /api/partner/activity',
  'GET /api/partner/events',
  'POST /api/partner/invites/accept',
  // The telemetry doorway (routes/partner/telemetry.ts): its own budget (partnerTelemetryChain).
  'POST /api/partner/telemetry/rum',
  'POST /api/partner/telemetry/rum/screen-timing',
  'POST /api/partner/telemetry/realtime/missed-updates',
  'POST /api/partner/telemetry/crash',
  'GET /api/partner/telemetry/replay/enabled',
  'POST /api/partner/telemetry/replay/start',
  'POST /api/partner/telemetry/replay/:id/events',
  'POST /api/partner/telemetry/replay/:id/end',
  'POST /api/partner/telemetry/pageview',
  'PATCH /api/partner/telemetry/pageview/:id',
  // Team insights (routes/partner/insights.ts): the caller's own organisation, audience rule.
  'GET /api/partner/insights',
  // Partner chat (routes/partner/chat.ts, presence.ts): partner host, signed-in partner caller,
  // the chat budget; every room judged by canSeeRoom, every file by its chat message's room.
  'GET /api/partner/chat/rooms',
  'POST /api/partner/chat/rooms/dm',
  'POST /api/partner/chat/rooms/group',
  'GET /api/partner/chat/rooms/:room/members',
  'GET /api/partner/chat/rooms/:room/read-marks',
  'POST /api/partner/chat/rooms/:room/read',
  'GET /api/partner/chat/messages',
  'POST /api/partner/chat/messages',
  'PATCH /api/partner/chat/messages/:id',
  'DELETE /api/partner/chat/messages/:id',
  'POST /api/partner/chat/messages/:id/reactions',
  'POST /api/partner/chat/typing',
  'POST /api/partner/chat/files',
  'GET /api/partner/chat/files/:id',
  'GET /api/partner/chat/people',
  'POST /api/partner/presence/ping',
  'POST /api/partner/presence/disconnect',
  // Vendor chat part 2 (routes/partner/chat-huddle.ts): partner host, signed-in partner caller,
  // the chat budget + the huddle limiter; outside rooms only, canSeeRoom on every call, a seat
  // proven the caller's own on every call that names one.
  'POST /api/partner/chat/huddle/join',
  'POST /api/partner/chat/huddle/ping',
  'POST /api/partner/chat/huddle/state',
  'POST /api/partner/chat/huddle/leave',
  'GET /api/partner/chat/huddle/presence',
  'POST /api/partner/chat/huddle/ring/answer',
  'GET /api/partner/chat/huddle/token'
]
/** The one partner route with no signed-in caller: accepting an invite. */
const NO_SESSION = new Set(['POST /api/partner/invites/accept'])
/** GET routes with no HEAD twin: a HEAD on the event stream must never open a stream. */
const NO_HEAD = new Set(['GET /api/partner/events'])
const EXPECTED_PARTNER_API = new Set(
  PARTNER_API.flatMap((r) =>
    r.startsWith('GET ') && !NO_HEAD.has(r) ? [r, `HEAD ${r.slice(4)}`] : [r]
  )
)

/** What may answer on the database partner host besides the partner API, written out
 *  independently of PARTNER_ALWAYS (the host guard keeps the same list). */
const SIGN_IN_SET = new Set([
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
/** The extension prefix this test opens (ctx.partnerHosts.allowRoutes). */
const EXT_PREFIX = '/api/fake-ext/open/'

const savedEnv = { ...process.env }

beforeAll(async () => {
  // Partner hosts come from the database here; no static host.
  resetPartnerHostsForTest({})
  app = Fastify({ logger: false, trustProxy: true })
  // As server.ts: core owns /api/partner/ — the whole real table registers under the guard.
  app.addHook('onRoute', partnerNamespaceGuard)
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods)
      routes.push({ method, url: route.url, path: fill(route.url), options: route })
  })
  app.addHook('onRequest', partnerHostEarlyGate)
  app.addHook('onRequest', partnerHostLateGate)
  registerJsonBodyParser(app)
  const terminator = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers[HOOKS] === '1') {
      // The route's merged hook lists (scope-level and route-level), as Fastify runs them.
      const sym = Object.getOwnPropertySymbols(req).find((x) => x.description === 'fastify.context')
      hooksSeen.value = sym ? ((req as never)[sym] as RouteHooks) : null
      return reply.code(204).send()
    }
    if (req.headers[REAL_CHAIN] === '1') return
    const route = req.is404 ? null : (req.routeOptions.url ?? null)
    if (route) reply.header('x-test-route', route)
    return reply.code(200).send({ passed: true, route })
  }
  app.addHook('onRequest', terminator)
  for (const f of [partnerHostEarlyGate, partnerHostLateGate, terminator]) HARNESS_ROOT_HOOKS.add(f)
  const { registerRoutes } = await import('../../../routes/index.js')
  const { presencePublicRoutes } = await import('../../../routes/presence.js')
  const { legacyCompatRoutes } = await import('../../../plugins/legacy-compat.js')
  const { formRendererRoutes } = await import('../../../routes/form-renderer.js')
  const { sharePublicRoutes } = await import('../../../routes/share-links.js')
  const { formStatusPublicRoutes } = await import('../../../routes/form-status.js')
  const { oauthPublicRoutes } = await import('../../../routes/oauth.js')
  const { statusPublicRoutes } = await import('../../../routes/status.js')
  await app.register(presencePublicRoutes, { prefix: '/api/presence' })
  await app.register(registerRoutes, { prefix: '/api' })
  await app.register(legacyCompatRoutes)
  await app.register(formRendererRoutes)
  await app.register(sharePublicRoutes)
  await app.register(formStatusPublicRoutes)
  await app.register(oauthPublicRoutes)
  await app.register(statusPublicRoutes)
  // An extension's routes the way the loader mounts them: one prefix it opens on partner hosts,
  // one it does not, and stand-ins at the GraphQL paths (server.ts mounts the real plugin).
  await app.register(
    async (f) => {
      f.get('/fake-ext/open/records', async () => ({ ok: true }))
      f.post('/fake-ext/open/records', async () => ({ ok: true }))
      f.get('/fake-ext/closed/records', async () => ({ ok: true }))
      f.post('/graphql', async () => ({ ok: true }))
      f.get('/graphql/stream', async () => ({ ok: true }))
    },
    { prefix: '/api' }
  )
  allowPartnerRoutes([EXT_PREFIX, '/api/graphql', '/socket.io'])
  await app.ready()
}, 180_000)

afterAll(async () => {
  await app?.close()
  process.env = { ...savedEnv }
  resetPartnerHostsForTest()
})

type Answer = { status: number; body: string; route: string | null }

async function ask(
  method: string,
  url: string,
  headers: Record<string, string>,
  payload?: string
): Promise<Answer> {
  const res = await app.inject({
    method: method as never,
    url,
    headers: payload === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(payload === undefined ? {} : { payload })
  })
  const route = res.headers['x-test-route']
  return { status: res.statusCode, body: res.body, route: typeof route === 'string' ? route : null }
}

const GATE_404 = JSON.stringify({ error: 'Not found' })
const NOT_FOUND = JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
const NOT_ALLOWED = JSON.stringify({ error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } })
const INVALID = JSON.stringify({
  error: { code: 'INVALID', message: 'That request is not valid.' }
})
const isPartnerApi = (url: string) => url.startsWith('/api/partner/')

/** The merged hook lists Fastify runs for `method path` (asked on the internal host). */
async function hooksOf(method: string, path: string): Promise<RouteHooks | null> {
  hooksSeen.value = null
  const res = await app.inject({
    method: method as never,
    url: path,
    headers: { host: INTERNAL, [HOOKS]: '1' }
  })
  return res.statusCode === 204 ? hooksSeen.value : null
}
const key = (r: { method: string; url: string }) => `${r.method} ${r.url}`
const partnerRoutes = () => routes.filter((r) => isPartnerApi(r.url))

/** May `method url` (a matched pattern) answer on the database partner host? Written out here. */
function mayAnswer(method: string, url: string): boolean {
  return SIGN_IN_SET.has(`${method} ${url}`) || isPartnerApi(url) || url.startsWith(EXT_PREFIX)
}

describe('partner API route guard', () => {
  it('enumerates the real route table with the partner API and every PARTNER_ALWAYS path', () => {
    expect(routes.length).toBeGreaterThan(1000)
    expect(partnerRoutes().length).toBeGreaterThan(0)
    for (const r of PARTNER_ALWAYS)
      expect(
        routes.some((x) => x.url.startsWith(r.path)),
        `PARTNER_ALWAYS ${r.path} is a real route`
      ).toBe(true)
  })

  it('the /api/partner/ route list is exactly the reviewed one (a new route fails here)', () => {
    const actual = new Set(partnerRoutes().map(key))
    const added = [...actual].filter((r) => !EXPECTED_PARTNER_API.has(r))
    const gone = [...EXPECTED_PARTNER_API].filter((r) => !actual.has(r))
    expect(added, 'new /api/partner routes: review their gates, then list them').toEqual([])
    expect(gone, 'listed partner routes that no longer exist').toEqual([])
  })

  it('every partner route runs partnerHostOnly as its first onRequest hook, then authenticate → requirePartnerCaller', () => {
    const problems: string[] = []
    const asList = (v: unknown) => (v == null ? [] : Array.isArray(v) ? v : [v])
    for (const r of partnerRoutes()) {
      const onRequest = asList(r.options.onRequest)
      const list = asList(r.options.preHandler)
      if (onRequest[0] !== partnerHostOnly)
        problems.push(`${key(r)}: partnerHostOnly is not the first onRequest hook`)
      if (onRequest.length !== 1) problems.push(`${key(r)}: other onRequest hooks`)
      if (list.includes(partnerHostOnly))
        problems.push(`${key(r)}: partnerHostOnly as a preHandler`)
      for (const hook of ['preParsing', 'preValidation'] as const)
        if (asList(r.options[hook]).length > 0) problems.push(`${key(r)}: ${hook} hooks`)
      if (NO_SESSION.has(key(r))) {
        // The invite accept signs nobody in: never the caller check (it would read a missing
        // user). Global write guards (break-glass) may follow.
        if (list.includes(requirePartnerCaller as never))
          problems.push(`${key(r)}: requirePartnerCaller on a route with no session`)
        continue
      }
      const auth = list.indexOf(authenticate)
      const caller = list.indexOf(requirePartnerCaller)
      if (auth < 0) problems.push(`${key(r)}: no authenticate`)
      if (caller < 0) problems.push(`${key(r)}: no requirePartnerCaller`)
      if (auth >= 0 && caller >= 0 && caller < auth)
        problems.push(`${key(r)}: requirePartnerCaller before authenticate`)
      // Nothing runs before authenticate.
      if (auth > 0) problems.push(`${key(r)}: preHandlers before authenticate`)
    }
    expect(problems).toEqual([])
    expect(NO_SESSION.size).toBe(1)
  })

  it('every partner route, scope-level hooks included: the host gate first, nothing reads the body or the caller before authenticate', async () => {
    const { configWatchPreHandler, configTargetOf } = await import(
      '../../../services/config-watch.js'
    )
    const { breakGlassWriteGuard } = await import('../../../services/break-glass-guard.js')
    // Fastify binds every hook to its instance (`bound name`): compared by function name.
    const nameOf = (f: unknown) =>
      String((f as { name?: string }).name || 'anonymous').replace(/^(bound )+/, '')
    const names = (l: HookList) => (l ?? []).map(nameOf)
    // Hooks other scopes add that run on partner routes, each reviewed. The harness's own root
    // onRequest hooks (the two host gates, the terminator) stand in for server.ts's.
    const REVIEWED_BEFORE_AUTH = new Map<string, string>([
      [
        configWatchPreHandler.name,
        '/api scope (routes/index.ts): names a config object for a write to a config path — ' +
          'never a /api/partner/ path (asserted below); reads no body, never answers'
      ],
      [
        breakGlassWriteGuard.name,
        "every /api write's LAST preHandler (services/break-glass-guard.ts): acts only on a " +
          'break-glass session and only ever refuses; on the invite accept nothing follows it'
      ]
    ])
    const ROOT = new Set([...HARNESS_ROOT_HOOKS].map(nameOf))
    const [HOST_ONLY, AUTH, CALLER] = [partnerHostOnly, authenticate, requirePartnerCaller].map(
      nameOf
    )
    const problems: string[] = []
    for (const r of partnerRoutes()) {
      const ctx = await hooksOf(r.method, r.path)
      if (!ctx) {
        problems.push(`${key(r)}: no route context`)
        continue
      }
      const all = names(ctx.onRequest)
      const own = all.filter((n) => !ROOT.has(n))
      // The root gates come first (server.ts), then the partner gate and nothing else.
      if (own.length !== 1 || own[0] !== HOST_ONLY || all.indexOf(HOST_ONLY) !== ROOT.size)
        problems.push(`${key(r)}: onRequest = ${all}`)
      for (const hook of ['preParsing', 'preValidation'] as const)
        if (names(ctx[hook]).length > 0) problems.push(`${key(r)}: ${hook} = ${names(ctx[hook])}`)
      const pre = names(ctx.preHandler)
      const auth = pre.indexOf(AUTH)
      for (const n of auth < 0 ? pre : pre.slice(0, auth))
        if (!REVIEWED_BEFORE_AUTH.has(n))
          problems.push(`${key(r)}: unreviewed preHandler before authenticate: ${n}`)
      if (pre.includes(HOST_ONLY)) problems.push(`${key(r)}: partnerHostOnly as a preHandler`)
      if (NO_SESSION.has(key(r))) {
        if (pre.includes(CALLER))
          problems.push(`${key(r)}: requirePartnerCaller on a route with no session`)
      } else if (auth < 0 || pre.indexOf(CALLER) < auth)
        problems.push(`${key(r)}: authenticate → requirePartnerCaller missing or out of order`)
      if (configTargetOf(r.method, r.path) !== null)
        problems.push(`${key(r)}: config-watch names a target on a partner path`)
    }
    expect(problems).toEqual([])
  })

  it('HEAD /api/partner/events opens no stream (no HEAD route; the partner 404)', async () => {
    expect(routes.some((r) => r.method === 'HEAD' && r.url === '/api/partner/events')).toBe(false)
    for (const headers of [PROOF_HEADERS, { host: INTERNAL }]) {
      const a = await ask('HEAD', '/api/partner/events', { ...headers, [REAL_CHAIN]: '1' })
      // No route: the host gate's 404 or the partner NOT_FOUND — never a stream.
      expect(a.status).toBe(404)
      expect([GATE_404, NOT_FOUND]).toContain(a.body)
    }
  })

  it('on a database partner host only the sign-in set, the partner API and opened extension prefixes answer — every route, every method', async () => {
    const leaks: string[] = []
    const answered: string[] = []
    for (const r of routes) {
      const a = await ask(r.method, r.path, PROOF_HEADERS)
      if (mayAnswer(r.method, r.url)) {
        answered.push(key(r))
        if (a.status !== 200 || a.route !== r.url)
          leaks.push(`${key(r)}: listed but refused (${a.status})`)
      } else if (a.status !== 404 || (r.method !== 'HEAD' && a.body !== GATE_404)) {
        leaks.push(`${key(r)}: answered on the partner host (${a.status} ${a.route})`)
      }
    }
    expect(leaks).toEqual([])
    expect(answered.filter((a) => isPartnerApi(a.split(' ')[1])).length).toBe(
      EXPECTED_PARTNER_API.size
    )
    expect(answered).toContain('GET /api/fake-ext/open/records')
    expect(answered).toContain('HEAD /api/fake-ext/open/records')
    expect(answered).not.toContain('GET /api/fake-ext/closed/records')
  }, 240_000)

  it('path tricks on the partner host never reach a route outside the allowed set', async () => {
    const leaks: string[] = []
    const tricks = (path: string): string[] => {
      const rest = path.replace(/^\/api\//, '')
      return [
        `${path}/`,
        `${path}//`,
        path.toUpperCase(),
        `/api/%70${path.slice(6)}`,
        `/api/partner/../${rest}`,
        `/api/partner/%2e%2e/${rest}`,
        `/api/partner/%2E%2E%2F${rest}`,
        `/api/partner/..%2f${rest}`,
        `/api//${rest}`,
        `/api/./${rest}`,
        `${path}%00`,
        `${path};x=1`,
        `${path}?x=/api/partner/`
      ]
    }
    const seen = new Set<string>()
    for (const r of routes) {
      if (mayAnswer(r.method, r.url) || !r.path.startsWith('/api/')) continue
      for (const url of tricks(r.path)) {
        const k = `${r.method} ${url}`
        if (seen.has(k)) continue
        seen.add(k)
        const a = await ask(r.method, url, PROOF_HEADERS)
        if (a.status === 404) continue
        // Through the gate: only an allowed pattern may have matched.
        if (a.route === null || !mayAnswer(r.method, a.route))
          leaks.push(`${k}: ${a.status} route=${a.route}`)
      }
    }
    expect(leaks).toEqual([])
    expect(seen.size).toBeGreaterThan(1000)
  }, 300_000)

  it('GraphQL and sockets stay shut on the partner host even when an extension lists them', async () => {
    for (const [method, url] of [
      ['POST', '/api/graphql'],
      ['GET', '/api/graphql/stream'],
      ['GET', '/socket.io/?EIO=4&transport=polling'],
      ['POST', '/api/graphql/'],
      ['POST', '/API/GRAPHQL']
    ]) {
      const a = await ask(method, url, PROOF_HEADERS)
      expect(a.status, `${method} ${url}`).toBe(404)
      expect(a.body, `${method} ${url}`).toBe(GATE_404)
    }
    // The same stand-ins answer on the internal host (they exist).
    expect((await ask('POST', '/api/graphql', { host: INTERNAL })).status).toBe(200)
  })

  it('every partner route answers 404 NOT_FOUND on an internal host (real chain, any body)', async () => {
    const leaks: string[] = []
    const bodies: Array<string | undefined> = [
      undefined,
      '{}',
      '{"code":"x","text":"y"}',
      '{not json'
    ]
    for (const r of partnerRoutes()) {
      const variants: Array<Record<string, string>> = [
        { host: INTERNAL },
        // The edge's host header with no proof, a session-looking cookie: still internal.
        { host: INTERNAL, 'x-nivaro-partner-host': dbHost.hostname },
        { host: INTERNAL, cookie: 'sessionId=abc' }
      ]
      for (const headers of variants)
        for (const payload of r.method === 'GET' || r.method === 'HEAD' ? [undefined] : bodies) {
          const a = await ask(r.method, r.path, { ...headers, [REAL_CHAIN]: '1' }, payload)
          if (a.status !== 404 || (r.method !== 'HEAD' && a.body !== NOT_FOUND))
            leaks.push(
              `${key(r)} ${JSON.stringify(headers)} body=${payload ?? '-'}: ${a.status} ${a.body.slice(0, 80)}`
            )
        }
    }
    expect(leaks).toEqual([])
  }, 120_000)

  it('with no session on the partner host, no partner route runs its handler', async () => {
    const leaks: string[] = []
    for (const r of partnerRoutes()) {
      const a = await ask(r.method, r.path, { ...PROOF_HEADERS, [REAL_CHAIN]: '1' })
      if (NO_SESSION.has(key(r))) {
        if (a.status !== 400 || a.body !== INVALID) leaks.push(`${key(r)}: ${a.status} ${a.body}`)
        continue
      }
      // Signed out: authenticate refuses (401 NOT_ALLOWED) — never internal, never a handler.
      const ok =
        (a.status === 401 && (r.method === 'HEAD' || a.body === NOT_ALLOWED)) ||
        (a.status === 404 && (r.method === 'HEAD' || a.body === NOT_FOUND))
      if (!ok) leaks.push(`${key(r)}: ${a.status} ${a.body.slice(0, 80)}`)
    }
    expect(leaks).toEqual([])
  }, 60_000)

  it('queue-access and graphql-nested-access are never reached from a partner host (whole table, real chain)', async () => {
    ownGateCalls.list.length = 0
    let refused = 0
    for (const r of routes) {
      for (const headers of [
        PROOF_HEADERS,
        // A bearer token and a cookie on the partner host change nothing.
        { ...PROOF_HEADERS, authorization: 'Bearer abc', cookie: 'sessionId=abc' }
      ]) {
        const a = await ask(r.method, r.path, { ...headers, [REAL_CHAIN]: '1' })
        if (a.status === 404) refused++
        else if (!mayAnswer(r.method, r.url))
          ownGateCalls.list.push(`(answered) ${key(r)} ${a.status}`)
      }
    }
    expect(ownGateCalls.list).toEqual([])
    // The sweep ran the real chain: the table met the gate's 404.
    expect(refused).toBeGreaterThan(routes.length)
    expect(routes.some((r) => r.url.startsWith('/api/queues'))).toBe(true)
  }, 300_000)
})

describe('own-gate modules (source)', () => {
  const SRC = join(import.meta.dirname, '..', '..', '..')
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

  // Every file that uses a gate with no partner wall in it. Each is reached only through routes
  // the partner host gate refuses (proved above over the whole table) or background work; a new
  // importer must be reviewed (is it on a route a partner can reach?) and listed here.
  const OWN_GATE_IMPORTERS = [
    'routes/presence.ts',
    'routes/queues.ts',
    'routes/scheduled-reports.ts',
    'services/cache-warm.ts',
    'services/chat-app-card.ts',
    'services/graphql-nested-guard.ts',
    'services/journey-labels.ts',
    'services/list-viewer-access.ts',
    'services/overview/data.ts',
    'services/queue-materialization-read.ts',
    'services/queues.ts',
    'services/scheduled-reports.ts',
    'services/schema-builder.ts',
    'services/send-view.ts'
  ]

  it('the importers of queue-access / graphql-nested-access are the reviewed list', () => {
    const importers = sources(SRC)
      .filter((p) => /queue-access\.js|graphql-nested-access\.js/.test(readFileSync(p, 'utf8')))
      .map((p) => relative(SRC, p))
      .sort()
    expect(importers).toEqual(OWN_GATE_IMPORTERS)
  })

  it('no partner route or partner service imports them', () => {
    const partner = sources(join(SRC, 'routes', 'partner')).concat(
      sources(join(SRC, 'services', 'partner'))
    )
    const offenders = partner
      .filter((p) =>
        /queue-access|graphql-nested-access|queue-materialization-read|send-view|list-viewer-access/.test(
          readFileSync(p, 'utf8')
        )
      )
      .map((p) => relative(SRC, p))
    expect(offenders).toEqual([])
  })
})
