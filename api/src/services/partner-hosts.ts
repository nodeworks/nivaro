import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { sessionSecretProblem } from '../auth/secret-policy.js'
import { cloudEdgeAuthPasses } from '../lib/edge-auth.js'
import { isMultiTenant, isNivaroCloud } from './deployment-mode.js'
import type { PartnerHostRow } from './partner/types.js'

/**
 * Partner hosts — a second, internet-facing host name for this app (e.g. a supplier-facing
 * portal domain) on which only a short list of routes answers.
 *
 *   PARTNER_HOSTS        JSON array of { host, workspace, routes, origin? }:
 *                        host = the partner host name (case, port and a trailing dot ignored);
 *                        workspace = the workspace the host pins (null = none); routes = path
 *                        prefixes that answer there, any method (a prefix ending in '/' matches
 *                        anything under it, one without matches itself and its sub-paths);
 *                        origin = the public origin mailed links use (`https://<host>[:port]`,
 *                        no path / query; default `https://<host>`). Links NEVER take anything
 *                        from the request. An entry with an unusable origin is refused (boot
 *                        warning; a proof on that host then gets the strict policy).
 *   PARTNER_HOST_PROOF   shared secret the edge proxy adds as `x-nivaro-partner-proof`; same
 *                        strength rules as SESSION_SECRET (>= 32 chars, >= 8 distinct, not a
 *                        published placeholder); PARTNER_HOST_PROOF_FILE works (secrets loader).
 *
 * A request carrying a VALID proof is ALWAYS a partner request (timing-safe compare): the proof
 * is set only by the partner edge, so partner traffic never reaches an internal route. A proof
 * header that is present but not valid (empty, junk, duplicates without the proof) is a partner
 * request too, with the strict policy: only a request with NO proof header is internal. Its host
 * only picks WHICH partner host's list applies (partnerHostNameOf, the ONE place that reads it):
 * the edge's `x-nivaro-partner-host` header when the request carries a VALID proof — the edge sets
 * it itself and overwrites any client copy, because a proxy between the edge and the API (Traefik
 * v3) rewrites X-Forwarded-Host from untrusted hops to the Host it received, the API's own name —
 * else req.hostname (X-Forwarded-Host when TRUST_PROXY trusts the hop). Without a valid proof that
 * header is ignored entirely (valid = the env proof for a host PARTNER_HOSTS names, the named
 * host's own stored proof for a database host, below); with one, an empty or unusable value (or
 * duplicates) is an unmatched host. A valid proof with no matching host gets the strictest policy — nothing
 * answers. Without a proof header the request is internal, whatever its host. On a partner request
 * every route off the list answers 404 {error:'Not found'} from the FIRST root onRequest hook
 * (partnerHostEarlyGate, server.ts + realtime-server.ts); sockets and GraphQL never answer there,
 * listed or not (socket.io allowRequest, the graphql-ws upgrade). The env settings are ignored in
 * cloud mode and on a Hub shared deployment (they are per process, not per app).
 *
 * Partner hosts from the database (nivaro_partner_hosts, migration 603; services/partner/config.ts):
 * each host carries its own proof, stored as its SHA-256 only (rotatePartnerHostProof shows the
 * proof once). The env settings stay an override: a host named in PARTNER_HOSTS is judged by the
 * env proof alone, exactly as before, and its database row is never read. Every other request
 * carrying a proof header is a CANDIDATE, judged in two steps because a tenant's database is
 * readable only after the tenant hook (cloud):
 *
 *   partnerHostEarlyGate  the first root onRequest (synchronous judgement): a candidate gets a
 *                         provisional STRICT entry, the proof header is removed, and 404 unless the
 *                         path could answer on some partner host (PARTNER_ALWAYS, /api/partner/,
 *                         extension routes) — no database read for anything else.
 *   partnerHostLateGate   right after the tenant hook (cloud / Hub shared) or right after the early
 *                         gate (self-hosted): the candidate's host must be an ACTIVE row of a
 *                         configured partner workspace whose proof hash matches (timing-safe);
 *                         otherwise it stays strict (404). A failed config read is a 404.
 *
 * Cloud: the Cloudflare Worker is the edge. It strips the client's copies, names the partner domain
 * in `x-tenant-partner-host` (beside X-Tenant-Host, which still picks the tenant) and adds the
 * proof. Those headers are believed only in cloud mode and only from the edge (the X-Edge-Auth
 * rule, lib/edge-auth.ts cloudEdgeAuthPasses, the same function tenantHook calls); a cloud
 * request carrying either that FAILS the edge check gets the strict entry (404), never internal.
 * Self-hosted, the Worker header is dropped by the early gate and means nothing. The control plane pushes each domain's proof hash to the tenant
 * (PUT /admin/provision/partner-hosts/:hostname/proof-hash, routes/admin/provision.ts).
 */

export type PartnerHost = {
  host: string
  workspace: string | null
  routes: string[]
  /** The public origin mailed links use (validated: https, this host, optional port, nothing
   *  else); unset = `https://<host>`. */
  origin?: string
  /** A valid proof whose host matched no configured partner host: nothing answers. */
  strict?: true
}

export const PARTNER_PROOF_HEADER = 'x-nivaro-partner-proof'
/** The partner host name the edge says the request arrived on. Honoured only beside a VALID
 *  proof (partnerHostNameOf: the env proof for an env host, the named host's own stored proof for
 *  a database host); dropped with the proof by partnerHostEarlyGate on every request. */
export const PARTNER_HOST_HEADER = 'x-nivaro-partner-host'

/** The partner domain a request came in on, set by Nivaro Cloud's Worker (trusted only there). */
export const PARTNER_EDGE_HOST_HEADER = 'x-tenant-partner-host'

/** The partner API (routes/partner/): answers on every non-strict partner host, any method. */
export const PARTNER_API_PREFIX = '/api/partner/'

/** One sign-in / identity route every partner host needs, with the methods it answers.
 *  `exact` = the path itself only, else the path and its sub-paths. HEAD follows GET. */
export type PartnerAlwaysRoute = { path: string; methods: string[]; exact?: true }

/** Sign-in, second factor, sign-out and identity — method-aware. Real paths: POST
 *  /api/auth/login/password; POST /api/auth/totp (pending second factor after sign-in); POST
 *  /api/two-factor/setup|verify + GET /api/two-factor/status (TOTP enrolment — never /disable:
 *  the second factor is mandatory there and only staff reset it); POST /api/auth/logout; GET
 *  /api/auth/me (never PATCH: it writes the user row through an internal call); GET
 *  /api/version. email-code and password-reset come with the partner sign-in work. */
export const PARTNER_ALWAYS: readonly PartnerAlwaysRoute[] = [
  { path: '/api/auth/login/password', methods: ['POST'], exact: true },
  { path: '/api/auth/totp', methods: ['POST'], exact: true },
  { path: '/api/two-factor/setup', methods: ['POST'], exact: true },
  { path: '/api/two-factor/verify', methods: ['POST'], exact: true },
  { path: '/api/two-factor/status', methods: ['GET'], exact: true },
  { path: '/api/auth/email-code', methods: ['POST'] },
  { path: '/api/auth/logout', methods: ['POST'], exact: true },
  { path: '/api/auth/me', methods: ['GET'], exact: true },
  { path: '/api/auth/password-reset', methods: ['POST'] },
  { path: '/api/version', methods: ['GET'], exact: true }
]

/** Never answer on a partner host, even when a host or an extension lists them. */
const PARTNER_NEVER = ['/socket.io', '/api/graphql']

/** A host name as partner hosts compare it: lower case, no port, no trailing dot (an IPv6
 *  literal keeps its brackets). Every lookup of a partner host by name uses it. */
export function normalizeHost(raw: string): string {
  let h = raw.trim().toLowerCase()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 0 ? h.slice(0, end + 1) : h
  }
  const colon = h.indexOf(':')
  if (colon >= 0 && colon === h.lastIndexOf(':')) h = h.slice(0, colon)
  // A fully qualified name ('partner.example.com.') is the same host.
  while (h.endsWith('.')) h = h.slice(0, -1)
  return h
}

function isPathPrefix(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('/') && v.length > 1
}

function proofOf(env: NodeJS.ProcessEnv): string | null {
  const p = (env.PARTNER_HOST_PROOF ?? '').trim()
  return p && sessionSecretProblem(p) === null ? p : null
}

/** An entry's `origin`: undefined = not given, null = unusable, else the canonical
 *  `https://<host>[:port]` (https only, hostname equal to the entry's host, optional port, no
 *  user, path, query or fragment). */
export function partnerOrigin(host: string, raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string' || /[?#\s]/.test(raw)) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null
  if (u.pathname !== '/' && u.pathname !== '') return null
  if (normalizeHost(u.hostname) !== host) return null
  return u.port ? `https://${host}:${u.port}` : `https://${host}`
}

function parseHosts(raw: string): { hosts: PartnerHost[]; refused: string[] } | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const out: PartnerHost[] = []
  const refused: string[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as { host?: unknown; workspace?: unknown; routes?: unknown; origin?: unknown }
    if (typeof e.host !== 'string' || !normalizeHost(e.host)) continue
    const host = normalizeHost(e.host)
    const origin = partnerOrigin(host, e.origin)
    if (origin === null) {
      refused.push(host)
      continue
    }
    out.push({
      host,
      workspace: typeof e.workspace === 'string' && e.workspace.trim() ? e.workspace.trim() : null,
      routes: Array.isArray(e.routes) ? e.routes.filter(isPathPrefix) : [],
      ...(origin ? { origin } : {})
    })
  }
  return { hosts: out, refused }
}

/** The configured partner hosts; empty when PARTNER_HOSTS or a strong enough PARTNER_HOST_PROOF
 *  is missing, when PARTNER_HOSTS is not a JSON array, and in any multi-tenant mode. */
export function loadPartnerHosts(env: NodeJS.ProcessEnv = process.env): PartnerHost[] {
  const raw = (env.PARTNER_HOSTS ?? '').trim()
  if (!raw || !proofOf(env) || isMultiTenant(env)) return []
  return parseHosts(raw)?.hosts ?? []
}

/** A line for the boot log when the settings are present but unusable; null otherwise. */
export function partnerHostsProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.PARTNER_HOSTS ?? '').trim()
  const proofSet = !!(env.PARTNER_HOST_PROOF ?? '').trim()
  if (!raw && !proofSet) return null
  if (isMultiTenant(env))
    return "PARTNER_HOSTS / PARTNER_HOST_PROOF are ignored in cloud mode and on a Hub shared deployment: partner hosts come from each app's own partner workspace settings there"
  if (!proofOf(env))
    return 'PARTNER_HOST_PROOF is missing or weak (needs >= 32 characters, >= 8 distinct, not a placeholder; openssl rand -hex 32): the PARTNER_HOSTS hosts are off (database partner hosts, each with its own proof, are unaffected)'
  if (!raw)
    return 'PARTNER_HOST_PROOF is set without PARTNER_HOSTS: the env proof opens no host (database partner hosts, each with its own proof, are unaffected)'
  // A request whose host PARTNER_HOSTS does not (usably) name is judged against the database:
  // the env proof matches no stored hash there, but a database host's own proof still works.
  const dbStill = 'database partner hosts, each with its own proof, still work'
  const parsed = parseHosts(raw)
  if (parsed === null)
    return `PARTNER_HOSTS is not a JSON array: every request carrying PARTNER_HOST_PROOF is refused (${dbStill})`
  const bad = parsed.refused.length
    ? `PARTNER_HOSTS entries refused for an unusable origin (needs https://<host>[:port], nothing else): ${parsed.refused.join(', ')}`
    : null
  if (parsed.hosts.length === 0)
    return `${bad ? `${bad}; ` : ''}PARTNER_HOSTS names no usable host: every request carrying PARTNER_HOST_PROOF is refused (${dbStill})`
  const many =
    parsed.hosts.length > 1
      ? `PARTNER_HOSTS names ${parsed.hosts.length} hosts sharing ONE proof: the host is chosen by ${PARTNER_HOST_HEADER} (else the request host), so the edge MUST set it itself and overwrite any client copy (never append or pass it through); per-host proofs are not supported in PARTNER_HOSTS (database partner hosts each carry their own)`
      : null
  const lines = [
    bad ? `${bad} — PARTNER_HOST_PROOF on those hosts is refused (${dbStill})` : null,
    many
  ]
  return lines.filter(Boolean).join('; ') || null
}

type Loaded = {
  hosts: PartnerHost[]
  proofDigest: Buffer | null
  /** Nivaro Cloud: the Worker's x-tenant-partner-host names the partner domain. */
  cloud: boolean
  /** The settings the edge rule reads per request (process.env in production): EDGE_AUTH_SECRET
   *  is judged by lib/edge-auth.ts's cloudEdgeAuthPasses (tenantHook's rule), never copied here. */
  env: NodeJS.ProcessEnv
}
let loaded: Loaded | null = null
const extraRoutes = new Set<string>()

/** The proof is judged whenever a strong one is set (not multi-tenant), even when PARTNER_HOSTS
 *  is empty or broken: a request carrying the env proof is then refused (strict), never internal;
 *  a database partner host's own proof is judged by the late gate as always. */
function build(env: NodeJS.ProcessEnv): Loaded {
  const proof = isMultiTenant(env) ? null : proofOf(env)
  const cloud = isNivaroCloud(env)
  return {
    hosts: loadPartnerHosts(env),
    proofDigest: proof ? createHash('sha256').update(proof).digest() : null,
    cloud,
    env
  }
}

function current(): Loaded {
  if (!loaded) loaded = build(process.env)
  return loaded
}

/** Tests: re-read the settings (from `env` when given) and drop extension routes. */
export function resetPartnerHostsForTest(env?: NodeJS.ProcessEnv): void {
  extraRoutes.clear()
  loaded = env ? build(env) : null
}

const sha256 = (v: string) => createHash('sha256').update(v).digest()

/** The non-empty, trimmed elements of a proof header (duplicates joined "a, b" by Node, or sent
 *  as an array by some stacks). */
function proofValues(given: unknown): string[] {
  return (Array.isArray(given) ? given : [given])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean)
}

/** What the proof header says. `absent` only when the header is not on the request at all; a
 *  present header (empty, junk, or duplicates joined as "a, b" by Node / sent as an array) is
 *  `valid` when ANY comma-separated element equals the proof (timing-safe), else `invalid`. A
 *  present header never makes a request internal: an edge that appends instead of overwriting
 *  must not turn a client-sent header into an internal pass. */
export function proofState(given: unknown, digest: Buffer): 'absent' | 'valid' | 'invalid' {
  if (given === undefined || given === null) return 'absent'
  let valid = false
  for (const v of proofValues(given)) if (timingSafeEqual(sha256(v), digest)) valid = true
  return valid ? 'valid' : 'invalid'
}

const present = (v: unknown) => v !== undefined && v !== null

/** The partner headers a request may be judged by: the proof (self-hosted always; cloud only from
 *  the edge) and, in cloud from the edge, the Worker's partner domain. `offEdge`: cloud, a partner
 *  header (proof or Worker domain) is present, and the request FAILS the edge check
 *  (lib/edge-auth.ts's cloudEdgeAuthPasses, the one edge rule) — a strict partner request. */
function partnerHeaders(
  headers: Record<string, unknown>,
  cfg: Loaded
): { proof: unknown; edgeHost: unknown; offEdge: boolean } {
  if (!cfg.cloud)
    return { proof: headers[PARTNER_PROOF_HEADER], edgeHost: undefined, offEdge: false }
  const proof = headers[PARTNER_PROOF_HEADER]
  const edgeHost = headers[PARTNER_EDGE_HOST_HEADER]
  if (cloudEdgeAuthPasses(headers, cfg.env)) return { proof, edgeHost, offEdge: false }
  return { proof: undefined, edgeHost: undefined, offEdge: present(proof) || present(edgeHost) }
}

/** The partner host NAME a request names — the ONE place it is picked (both gates use it, via
 *  judge). Normalised (case, port, trailing dot); read before the early gate drops the headers.
 *    claimed   the name the request's proof must then prove. Cloud: only the Worker's
 *              x-tenant-partner-host from the edge (the Host is the tenant's;
 *              x-nivaro-partner-host is never read there). Otherwise the edge's
 *              x-nivaro-partner-host when present — an empty value, an array or a comma-joined
 *              duplicate names no host ('' matches nothing) — else req.hostname
 *              (X-Forwarded-Host when TRUST_PROXY trusts the hop).
 *    plain     the name WITHOUT the edge host header: what a request whose proof does not prove
 *              `claimed` is reported as — the header is honoured only beside a valid proof (the
 *              env proof for an env host, the host's own stored proof for a database host). */
function partnerHostNameOf(
  req: FastifyRequest,
  edgeHost: unknown
): { claimed: string; plain: string } {
  if (current().cloud) {
    // `edgeHost` is the Worker header partnerHeaders already proved came from the edge.
    const name = normalizeHost(typeof edgeHost === 'string' ? edgeHost : '')
    return { claimed: name, plain: name }
  }
  const plain = normalizeHost(req.hostname ?? '')
  const given = req.headers[PARTNER_HOST_HEADER]
  if (!present(given)) return { claimed: plain, plain }
  if (typeof given !== 'string' || given.includes(',')) return { claimed: '', plain }
  return { claimed: normalizeHost(given), plain }
}

/** A candidate the late gate judges against the database: the claimed host name, the name it is
 *  reported as when unproven, and the SHA-256 of each proof value (the proof itself is never kept
 *  on the request). */
type Pending = { name: string; plain: string; digests: Buffer[] }
const PENDING = Symbol('nivaro.partnerHostPending')
type PendingRequest = FastifyRequest & { [PENDING]?: Pending }

function strictEntry(name: string): PartnerHost {
  return { host: name, workspace: null, routes: [], strict: true }
}

/** Synchronous judgement: internal (null), an env host's final answer, or a provisional strict
 *  entry with what the late gate needs. The edge's host header is never honoured here for a
 *  database host: the entry stays strict under the plain name until the late gate proves it. */
function judge(req: FastifyRequest): { entry: PartnerHost | null; pending: Pending | null } {
  const cfg = current()
  // A request object with no headers at all (an in-process caller's stand-in) carries no proof:
  // internal, as before database hosts (no header read can throw here).
  if (req.headers == null) return { entry: null, pending: null }
  const { proof, edgeHost, offEdge } = partnerHeaders(req.headers as Record<string, unknown>, cfg)
  // Cloud: partner headers that did not come through the edge are never internal: strict.
  if (offEdge) return { entry: strictEntry(''), pending: null }
  if (!present(proof) && !present(edgeHost)) return { entry: null, pending: null }
  const { claimed, plain } = partnerHostNameOf(req, edgeHost)
  // The env override: a host PARTNER_HOSTS names is judged by the env proof alone, at once.
  const envHost = cfg.proofDigest && claimed ? cfg.hosts.find((x) => x.host === claimed) : undefined
  if (envHost && cfg.proofDigest)
    return {
      entry: proofState(proof, cfg.proofDigest) === 'valid' ? envHost : strictEntry(plain),
      pending: null
    }
  const digests = present(proof) ? proofValues(proof).map(sha256) : []
  return { entry: strictEntry(plain), pending: { name: claimed, plain, digests } }
}

/** The partner host this request arrived on, or null (internal: no proof header at all, and in
 *  cloud no Worker partner header). Synchronous: an env host's entry, or a STRICT entry (nothing
 *  answers, workspace null) — for a database host that stays the answer until the late gate has
 *  read its row. Cached on req.partnerHost: once the early gate ran it never computes again. */
export function partnerHostOf(req: FastifyRequest): PartnerHost | null {
  if (req.partnerHost !== undefined) return req.partnerHost
  const { entry, pending } = judge(req)
  if (pending) (req as PendingRequest)[PENDING] = pending
  else delete (req as PendingRequest)[PENDING]
  req.partnerHost = entry
  return entry
}

/** A raw Node request (socket.io handshake, websocket upgrade) that Fastify never routes:
 *  refused whenever the proof header is present at all (or, in cloud, the Worker's partner
 *  header) — no host is read, sockets and GraphQL never answer on any partner host. */
export function partnerRawRequest(req: IncomingMessage): boolean {
  const cfg = current()
  const headers = req.headers as Record<string, unknown>
  if (present(headers[PARTNER_PROOF_HEADER])) return true
  return cfg.cloud && present(headers[PARTNER_EDGE_HOST_HEADER])
}

function prefixMatches(prefix: string, path: string): boolean {
  if (prefix.endsWith('/')) return path.startsWith(prefix)
  return path === prefix || path.startsWith(`${prefix}/`)
}

function alwaysAllows(r: PartnerAlwaysRoute, method: string, path: string): boolean {
  const m = method.toUpperCase()
  if (!r.methods.includes(m) && !(m === 'HEAD' && r.methods.includes('GET'))) return false
  return r.exact ? path === r.path : prefixMatches(r.path, path)
}

/** Whether `method url` (query ignored) answers on `host`: the method-aware PARTNER_ALWAYS, the
 *  partner API (PARTNER_API_PREFIX, any method), the host's routes and the extension routes (any
 *  method) — never /socket.io or /api/graphql*, and nothing at all on a strict host. */
export function partnerRouteAllowed(host: PartnerHost, method: string, url: string): boolean {
  if (host.strict) return false
  const path = url.split('?')[0]
  if (PARTNER_NEVER.some((p) => path.startsWith(p))) return false
  if (PARTNER_ALWAYS.some((r) => alwaysAllows(r, method, path))) return true
  if (path.startsWith(PARTNER_API_PREFIX)) return true
  for (const list of [host.routes, extraRoutes])
    for (const p of list) if (prefixMatches(p, path)) return true
  return false
}

/** What a SETUP-ONLY partner session (signed in with a password, second factor not set up yet,
 *  or an account still 'pending') may call: TOTP enrolment, the email-code routes, sign-out and
 *  "who am I". Method-aware like PARTNER_ALWAYS; HEAD follows GET. */
export const PARTNER_SETUP_ALWAYS: readonly PartnerAlwaysRoute[] = [
  { path: '/api/two-factor/setup', methods: ['POST'], exact: true },
  { path: '/api/two-factor/verify', methods: ['POST'], exact: true },
  { path: '/api/two-factor/status', methods: ['GET'], exact: true },
  { path: '/api/auth/email-code/send', methods: ['POST'], exact: true },
  { path: '/api/auth/email-code/verify', methods: ['POST'], exact: true },
  { path: '/api/auth/logout', methods: ['POST'], exact: true },
  { path: '/api/auth/me', methods: ['GET'], exact: true }
]

/** Whether a setup-only partner session may call `method url` on `host`: PARTNER_SETUP_ALWAYS,
 *  or anything under `<prefix>/setup/` of the host's or an extension's route prefixes (e.g.
 *  `/api/portal/setup/...` for the prefix `/api/portal/`). Everything else is refused
 *  (authenticate answers 401 PARTNER_SETUP_INCOMPLETE). Never on a strict host. */
export function partnerSetupRouteAllowed(host: PartnerHost, method: string, url: string): boolean {
  if (host.strict) return false
  const path = url.split('?')[0]
  if (PARTNER_SETUP_ALWAYS.some((r) => alwaysAllows(r, method, path))) return true
  for (const list of [host.routes, extraRoutes])
    for (const p of list) {
      const base = p.endsWith('/') ? p : `${p}/`
      if (path.startsWith(`${base}setup/`)) return true
    }
  return false
}

/** ctx.partnerHosts.allowRoutes: path prefixes an extension serves on every partner host. */
export function allowPartnerRoutes(prefixes: string[]): void {
  for (const p of Array.isArray(prefixes) ? prefixes : []) if (isPathPrefix(p)) extraRoutes.add(p)
}

/** Every partner edge header: the proof, the edge's host name, the cloud Worker's partner domain. */
const EDGE_HEADERS = [PARTNER_PROOF_HEADER, PARTNER_HOST_HEADER, PARTNER_EDGE_HOST_HEADER]

/** Remove the partner edge headers from the request (headers and the raw header list) so nothing
 *  later — logs, traces, error reports, replays, handlers, in-process calls copying headers — ever
 *  sees the secret, and a client-sent copy of a host header never means anything (they are read
 *  only by the early gate, before the drop). */
function dropPartnerHeaders(req: FastifyRequest): void {
  for (const h of EDGE_HEADERS) delete req.headers[h]
  const raw = req.raw?.rawHeaders
  if (!Array.isArray(raw)) return
  for (let i = raw.length - 2; i >= 0; i -= 2)
    if (EDGE_HEADERS.includes(String(raw[i]).toLowerCase())) raw.splice(i, 2)
}

/** A candidate's provisional policy: what could answer on SOME partner host (no host routes). */
const CANDIDATE: PartnerHost = { host: '', workspace: null, routes: [] }

function notFound(reply: FastifyReply) {
  return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' })
}

/** The URL and the matched route pattern both answer on `host` (a request with no route never). */
function routeAnswers(req: FastifyRequest, host: PartnerHost): boolean {
  const pattern = req.routeOptions?.url
  return (
    !req.is404 &&
    partnerRouteAllowed(host, req.method, req.url) &&
    (pattern == null || partnerRouteAllowed(host, req.method, pattern))
  )
}

/** Root onRequest hook — registered FIRST (before CORS, rate limits and every other hook that
 *  can answer). Synchronous judgement only: an env host gets its final entry; a database
 *  candidate a provisional strict one, and 404 unless its path could answer on a partner host
 *  (the late gate then decides). Drops every partner edge header from EVERY request, the feature
 *  on or off. */
export async function partnerHostEarlyGate(req: FastifyRequest, reply: FastifyReply) {
  const host = partnerHostOf(req)
  dropPartnerHeaders(req)
  if (!host) return
  const candidate = (req as PendingRequest)[PENDING] !== undefined
  if (routeAnswers(req, candidate ? CANDIDATE : host)) return
  delete (req as PendingRequest)[PENDING]
  return notFound(reply)
}

/** The database host a candidate proves, or null: an ACTIVE row with this name, of a configured
 *  partner workspace, a usable origin, and a stored hash equal (timing-safe) to the SHA-256 of
 *  one of the proof values. */
function databaseEntry(
  cfg: { hosts: PartnerHostRow[]; workspaces: Map<string, unknown> },
  pending: Pending
): PartnerHost | null {
  if (!pending.name || pending.digests.length === 0) return null
  for (const row of cfg.hosts) {
    if (row.status !== 'active' || normalizeHost(row.hostname) !== pending.name) continue
    if (!row.workspaceId || !cfg.workspaces.has(row.workspaceId.toLowerCase())) continue
    if (!row.proofHash || !/^[0-9a-f]{64}$/i.test(row.proofHash)) continue
    const stored = Buffer.from(row.proofHash, 'hex')
    let match = false
    for (const d of pending.digests) if (timingSafeEqual(d, stored)) match = true
    if (!match) continue
    const origin = partnerOrigin(pending.name, row.origin)
    if (origin === null) continue
    return {
      host: pending.name,
      workspace: row.workspaceId.toLowerCase(),
      routes: [],
      ...(origin ? { origin } : {})
    }
  }
  return null
}

/** onRequest hook right after the tenant hook (cloud / Hub shared) or right after the early gate
 *  (self-hosted): a candidate becomes its database host's entry when it proves one, and stays
 *  strict otherwise (404). A failed config read is a 404 (fail closed). Not a candidate: no-op. */
export async function partnerHostLateGate(req: FastifyRequest, reply: FastifyReply) {
  const pending = (req as PendingRequest)[PENDING]
  if (!pending) return
  delete (req as PendingRequest)[PENDING]
  let entry: PartnerHost = strictEntry(pending.plain)
  try {
    const { partnerConfig } = await import('./partner/config.js')
    entry = databaseEntry(await partnerConfig(), pending) ?? entry
  } catch {
    // fail closed: stays strict
  }
  req.partnerHost = entry
  if (routeAnswers(req, entry)) return
  return notFound(reply)
}

/** Both gates in one hook, for a server with no tenant hook between them (tests, tools). */
export async function partnerHostGate(req: FastifyRequest, reply: FastifyReply) {
  await partnerHostEarlyGate(req, reply)
  if (reply.sent) return
  return partnerHostLateGate(req, reply)
}

/** A new proof for database host `hostId`: 32 random bytes as hex, returned once; only its
 *  SHA-256 is stored. Throws when there is no such host. */
export async function rotatePartnerHostProof(hostId: number): Promise<string> {
  const proof = randomBytes(32).toString('hex')
  const hash = createHash('sha256').update(proof).digest('hex')
  const { db } = await import('../db/index.js')
  const n = await db('nivaro_partner_hosts')
    .where({ id: hostId })
    .update({ proof_hash: hash, updated_at: new Date() })
  if (!Number(n)) throw new Error('Partner host not found')
  const { forgetPartnerConfig } = await import('./partner/config.js')
  forgetPartnerConfig()
  return proof
}
