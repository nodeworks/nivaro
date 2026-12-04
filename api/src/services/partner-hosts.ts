import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { sessionSecretProblem } from '../auth/secret-policy.js'
import { isMultiTenant } from './deployment-mode.js'

/**
 * Partner hosts — a second, internet-facing host name for this app (e.g. a supplier-facing
 * portal domain) on which only a short list of routes answers.
 *
 *   PARTNER_HOSTS        JSON array of { host, workspace, routes }:
 *                        host = the partner host name (case, port and a trailing dot ignored);
 *                        workspace = the workspace the host pins (null = none); routes = path
 *                        prefixes that answer there, any method (a prefix ending in '/' matches
 *                        anything under it, one without matches itself and its sub-paths).
 *   PARTNER_HOST_PROOF   shared secret the edge proxy adds as `x-nivaro-partner-proof`; same
 *                        strength rules as SESSION_SECRET (>= 32 chars, >= 8 distinct, not a
 *                        published placeholder); PARTNER_HOST_PROOF_FILE works (secrets loader).
 *
 * A request carrying a VALID proof is ALWAYS a partner request (timing-safe compare): the proof
 * is set only by the partner edge, so partner traffic never reaches an internal route. Its host
 * (req.hostname: X-Forwarded-Host when TRUST_PROXY trusts the hop) only picks WHICH partner
 * host's list applies; a valid proof with no matching host gets the strictest policy — nothing
 * answers. Without the proof the request is internal, whatever its host. On a partner request
 * every route off the list answers 404 {error:'Not found'} from the FIRST root onRequest hook
 * (partnerHostGate, server.ts + realtime-server.ts); sockets and GraphQL never answer there,
 * listed or not (socket.io allowRequest, the graphql-ws upgrade). Off in cloud mode and on a Hub
 * shared deployment (the settings are per process, not per app).
 */

export type PartnerHost = {
  host: string
  workspace: string | null
  routes: string[]
  /** A valid proof whose host matched no configured partner host: nothing answers. */
  strict?: true
}

export const PARTNER_PROOF_HEADER = 'x-nivaro-partner-proof'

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

function parseHosts(raw: string): PartnerHost[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const out: PartnerHost[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as { host?: unknown; workspace?: unknown; routes?: unknown }
    if (typeof e.host !== 'string' || !normalizeHost(e.host)) continue
    out.push({
      host: normalizeHost(e.host),
      workspace: typeof e.workspace === 'string' && e.workspace.trim() ? e.workspace.trim() : null,
      routes: Array.isArray(e.routes) ? e.routes.filter(isPathPrefix) : []
    })
  }
  return out
}

/** The configured partner hosts; empty when PARTNER_HOSTS or a strong enough PARTNER_HOST_PROOF
 *  is missing, when PARTNER_HOSTS is not a JSON array, and in any multi-tenant mode. */
export function loadPartnerHosts(env: NodeJS.ProcessEnv = process.env): PartnerHost[] {
  const raw = (env.PARTNER_HOSTS ?? '').trim()
  if (!raw || !proofOf(env) || isMultiTenant(env)) return []
  return parseHosts(raw) ?? []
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
  const hosts = parseHosts(raw)
  if (hosts === null)
    return 'PARTNER_HOSTS is not a JSON array: every request carrying the proof is refused'
  if (hosts.length === 0)
    return 'PARTNER_HOSTS names no usable host: every request carrying the proof is refused'
  return null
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

function proofMatches(given: unknown, digest: Buffer): boolean {
  if (typeof given !== 'string' || !given) return false
  return timingSafeEqual(createHash('sha256').update(given).digest(), digest)
}

/** The partner host this request arrived on, or null (internal: no valid proof). A valid proof
 *  whose host matches nothing gets a strict entry (nothing answers, workspace null). Cached on
 *  req.partnerHost. */
export function partnerHostOf(req: FastifyRequest): PartnerHost | null {
  if (req.partnerHost !== undefined) return req.partnerHost
  const cfg = current()
  let found: PartnerHost | null = null
  if (cfg.proofDigest && proofMatches(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest)) {
    const name = normalizeHost(req.hostname ?? '')
    found = cfg.hosts.find((x) => x.host === name) ?? {
      host: name,
      workspace: null,
      routes: [],
      strict: true
    }
  }
  req.partnerHost = found
  return found
}

/** A raw Node request (socket.io handshake, websocket upgrade) that Fastify never routes:
 *  refused whenever it carries a valid proof — no host is read, sockets and GraphQL never answer
 *  on any partner host. */
export function partnerRawRequest(req: IncomingMessage): boolean {
  const cfg = current()
  return !!cfg.proofDigest && proofMatches(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest)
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

/** ctx.partnerHosts.allowRoutes: path prefixes an extension serves on every partner host. */
export function allowPartnerRoutes(prefixes: string[]): void {
  for (const p of Array.isArray(prefixes) ? prefixes : []) if (isPathPrefix(p)) extraRoutes.add(p)
}

/** Remove the proof from the request (headers and the raw header list) so nothing later — logs,
 *  traces, error reports, handlers, in-process calls copying headers — ever sees the secret. */
function dropProof(req: FastifyRequest): void {
  delete req.headers[PARTNER_PROOF_HEADER]
  const raw = req.raw?.rawHeaders
  if (!Array.isArray(raw)) return
  for (let i = raw.length - 2; i >= 0; i -= 2)
    if (String(raw[i]).toLowerCase() === PARTNER_PROOF_HEADER) raw.splice(i, 2)
}

/** Root onRequest hook — registered FIRST (before CORS, rate limits and every other hook that
 *  can answer): on a partner request, a route off the list (or no route at all) answers 404. */
export async function partnerHostGate(req: FastifyRequest, reply: FastifyReply) {
  if (!current().proofDigest) return
  const host = partnerHostOf(req)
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
