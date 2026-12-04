import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { sessionSecretProblem } from '../auth/secret-policy.js'
import { isMultiTenant } from './deployment-mode.js'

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
 * only picks WHICH partner host's list applies (partnerHostName, the ONE place that reads it):
 * the edge's `x-nivaro-partner-host` header when the request carries a VALID proof — the edge sets
 * it itself and overwrites any client copy, because a proxy between the edge and the API (Traefik
 * v3) rewrites X-Forwarded-Host from untrusted hops to the Host it received, the API's own name —
 * else req.hostname (X-Forwarded-Host when TRUST_PROXY trusts the hop). Without a valid proof that
 * header is ignored entirely; with one, an empty or unusable value (or duplicates) is an
 * unmatched host. A valid proof with no matching host gets the strictest policy — nothing
 * answers. Without a proof header the request is internal, whatever its host. On a partner request
 * every route off the list answers 404 {error:'Not found'} from the FIRST root onRequest hook
 * (partnerHostGate, server.ts + realtime-server.ts); sockets and GraphQL never answer there,
 * listed or not (socket.io allowRequest, the graphql-ws upgrade). Off in cloud mode and on a Hub
 * shared deployment (the settings are per process, not per app).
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
/** The partner host name the edge says the request arrived on. Read only beside a VALID proof
 *  (partnerHostName); dropped with the proof by partnerHostGate on every request. */
export const PARTNER_HOST_HEADER = 'x-nivaro-partner-host'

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

function normalizeHost(raw: string): string {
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
    return 'PARTNER_HOSTS / PARTNER_HOST_PROOF are ignored in cloud mode and on a Hub shared deployment: partner hosts are off'
  if (!proofOf(env))
    return 'PARTNER_HOST_PROOF is missing or weak (needs >= 32 characters, >= 8 distinct, not a placeholder; openssl rand -hex 32): partner hosts are off'
  if (!raw)
    return 'PARTNER_HOST_PROOF is set without PARTNER_HOSTS: every request carrying the proof is refused'
  const parsed = parseHosts(raw)
  if (parsed === null)
    return 'PARTNER_HOSTS is not a JSON array: every request carrying the proof is refused'
  const bad = parsed.refused.length
    ? `PARTNER_HOSTS entries refused for an unusable origin (needs https://<host>[:port], nothing else): ${parsed.refused.join(', ')}`
    : null
  if (parsed.hosts.length === 0)
    return `${bad ? `${bad}; ` : ''}PARTNER_HOSTS names no usable host: every request carrying the proof is refused`
  const many =
    parsed.hosts.length > 1
      ? `PARTNER_HOSTS names ${parsed.hosts.length} hosts sharing ONE proof: the host is chosen by ${PARTNER_HOST_HEADER} (else the request host), so the edge MUST set it itself and overwrite any client copy (never append or pass it through); per-host proofs are not supported yet`
      : null
  const lines = [bad ? `${bad} — a proof on those hosts is refused everywhere` : null, many]
  return lines.filter(Boolean).join('; ') || null
}

type Loaded = { hosts: PartnerHost[]; proofDigest: Buffer | null }
let loaded: Loaded | null = null
const extraRoutes = new Set<string>()

/** The proof is judged whenever a strong one is set (not multi-tenant), even when PARTNER_HOSTS
 *  is empty or broken: a request carrying it is then refused everywhere, never internal. */
function build(env: NodeJS.ProcessEnv): Loaded {
  const proof = isMultiTenant(env) ? null : proofOf(env)
  return {
    hosts: loadPartnerHosts(env),
    proofDigest: proof ? createHash('sha256').update(proof).digest() : null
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

/** What the proof header says. `absent` only when the header is not on the request at all; a
 *  present header (empty, junk, or duplicates joined as "a, b" by Node / sent as an array) is
 *  `valid` when ANY comma-separated element equals the proof (timing-safe), else `invalid`. A
 *  present header never makes a request internal: an edge that appends instead of overwriting
 *  must not turn a client-sent header into an internal pass. */
export function proofState(given: unknown, digest: Buffer): 'absent' | 'valid' | 'invalid' {
  if (given === undefined || given === null) return 'absent'
  const values = (Array.isArray(given) ? given : [given]).flatMap((v) => String(v).split(','))
  let valid = false
  for (const v of values) {
    const t = v.trim()
    if (t && timingSafeEqual(createHash('sha256').update(t).digest(), digest)) valid = true
  }
  return valid ? 'valid' : 'invalid'
}

/** The (normalized) host name a partner request names — the ONE place a partner decision reads
 *  the request's host. With a VALID proof, the edge's PARTNER_HOST_HEADER wins when present
 *  (an empty value, an array or a comma-joined duplicate names no host: '' matches nothing);
 *  otherwise req.hostname. `proofValid` false = the header is never read. */
function partnerHostName(
  req: Pick<FastifyRequest, 'headers' | 'hostname'>,
  proofValid: boolean
): string {
  if (proofValid) {
    const given = req.headers[PARTNER_HOST_HEADER]
    if (given !== undefined && given !== null) {
      if (typeof given !== 'string' || given.includes(',')) return ''
      return normalizeHost(given)
    }
  }
  return normalizeHost(req.hostname ?? '')
}

/** The partner host this request arrived on, or null (internal: no proof header at all). A
 *  valid proof picks the host's entry by name (partnerHostName: the edge's host header, else
 *  req.hostname); a valid proof whose host matches nothing, or a proof header that is present but
 *  not valid, gets a strict entry (nothing answers, workspace null). Cached on req.partnerHost. */
export function partnerHostOf(req: FastifyRequest): PartnerHost | null {
  if (req.partnerHost !== undefined) return req.partnerHost
  const cfg = current()
  let found: PartnerHost | null = null
  const state = cfg.proofDigest
    ? proofState(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest)
    : 'absent'
  if (state !== 'absent') {
    const name = partnerHostName(req, state === 'valid')
    const host = state === 'valid' && name ? cfg.hosts.find((x) => x.host === name) : undefined
    found = host ?? { host: name, workspace: null, routes: [], strict: true }
  }
  req.partnerHost = found
  return found
}

/** A raw Node request (socket.io handshake, websocket upgrade) that Fastify never routes:
 *  refused whenever the proof header is present at all — no host is read, sockets and GraphQL
 *  never answer on any partner host. */
export function partnerRawRequest(req: IncomingMessage): boolean {
  const cfg = current()
  return (
    !!cfg.proofDigest && proofState(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest) !== 'absent'
  )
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
 *  host's routes and the extension routes (any method) — never /socket.io or /api/graphql*, and
 *  nothing at all on a strict (unmatched) host. */
export function partnerRouteAllowed(host: PartnerHost, method: string, url: string): boolean {
  if (host.strict) return false
  const path = url.split('?')[0]
  if (PARTNER_NEVER.some((p) => path.startsWith(p))) return false
  if (PARTNER_ALWAYS.some((r) => alwaysAllows(r, method, path))) return true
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

const EDGE_HEADERS = [PARTNER_PROOF_HEADER, PARTNER_HOST_HEADER]

/** Remove the proof and the edge's host header from the request (headers and the raw header
 *  list) so nothing later — logs, traces, error reports, replays, handlers, in-process calls
 *  copying headers — ever sees the secret, and the host header never travels on (it is read only
 *  here, before the drop). */
function dropProof(req: FastifyRequest): void {
  for (const h of EDGE_HEADERS) delete req.headers[h]
  const raw = req.raw?.rawHeaders
  if (!Array.isArray(raw)) return
  for (let i = raw.length - 2; i >= 0; i -= 2)
    if (EDGE_HEADERS.includes(String(raw[i]).toLowerCase())) raw.splice(i, 2)
}

/** Root onRequest hook — registered FIRST (before CORS, rate limits and every other hook that
 *  can answer): drops the edge headers from every request; on a partner request, a route off the
 *  list (or no route at all) answers 404. */
export async function partnerHostGate(req: FastifyRequest, reply: FastifyReply) {
  // The edge headers are stripped from EVERY request, the feature on or off; the partner decision
  // (read before the strip, cached on the request) only exists when a strong proof is set.
  const host = current().proofDigest ? partnerHostOf(req) : null
  dropProof(req)
  if (!host) return
  const pattern = req.routeOptions?.url
  if (
    !req.is404 &&
    partnerRouteAllowed(host, req.method, req.url) &&
    (pattern == null || partnerRouteAllowed(host, req.method, pattern))
  )
    return
  return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' })
}
