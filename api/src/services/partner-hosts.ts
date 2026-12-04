import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { isMultiTenant } from './deployment-mode.js'

/**
 * Partner hosts — a second, internet-facing host name for this app (e.g. a vendor portal domain)
 * on which only a short list of routes answers.
 *
 *   PARTNER_HOSTS        JSON array of { host, workspace, routes }:
 *                        host = the partner host name (case and port ignored); workspace = the
 *                        workspace the host pins (later tasks; null = none); routes = path
 *                        prefixes that answer there (a prefix ending in '/' matches anything
 *                        under it, one without matches itself and its sub-paths).
 *   PARTNER_HOST_PROOF   shared secret (>= 32 characters; PARTNER_HOST_PROOF_FILE works through
 *                        the secrets loader) the edge proxy adds as `x-nivaro-partner-proof`.
 *
 * A request is a partner request ONLY when its host (req.hostname: X-Forwarded-Host when
 * TRUST_PROXY trusts the hop) matches a configured host AND the proof header equals the secret
 * (timing-safe). The host alone never counts: without the proof the request is internal. On a
 * partner request every route off the list answers 404 {error:'Not found'} from one root
 * onRequest hook (partnerHostGate, server.ts + realtime-server.ts); sockets and GraphQL never
 * answer there, listed or not (socket.io allowRequest, the graphql-ws upgrade). Off in cloud mode
 * and on a Hub shared deployment (the settings are per process, not per app).
 */

export type PartnerHost = { host: string; workspace: string | null; routes: string[] }

export const PARTNER_PROOF_HEADER = 'x-nivaro-partner-proof'
export const PARTNER_PROOF_MIN_LENGTH = 32

/** Sign-in, second factor, sign-out and identity: what every partner host needs. Real paths:
 *  POST /api/auth/login/password, POST /api/auth/totp (pending second factor after sign-in),
 *  /api/two-factor/{setup,verify,status} (TOTP enrolment — never /disable: the second factor is
 *  mandatory there and only staff reset it), POST /api/auth/logout, GET/PATCH /api/auth/me.
 *  email-code and password-reset are added by the partner sign-in work. */
export const PARTNER_ALWAYS = [
  '/api/auth/login/password',
  '/api/auth/totp',
  '/api/two-factor/setup',
  '/api/two-factor/verify',
  '/api/two-factor/status',
  '/api/auth/email-code',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/password-reset',
  '/api/version'
]

/** Never answer on a partner host, even when a host or an extension lists them. */
const PARTNER_NEVER = ['/socket.io', '/api/graphql']

function normalizeHost(raw: string): string {
  const h = raw.trim().toLowerCase()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return end > 0 ? h.slice(0, end + 1) : h
  }
  const colon = h.indexOf(':')
  return colon >= 0 && colon === h.lastIndexOf(':') ? h.slice(0, colon) : h
}

function isPathPrefix(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('/') && v.length > 1
}

function proofOf(env: NodeJS.ProcessEnv): string | null {
  const p = (env.PARTNER_HOST_PROOF ?? '').trim()
  return p.length >= PARTNER_PROOF_MIN_LENGTH ? p : null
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

/** The configured partner hosts; empty when PARTNER_HOSTS or a long enough PARTNER_HOST_PROOF
 *  is missing, when PARTNER_HOSTS is not a JSON array, and in any multi-tenant mode. */
export function loadPartnerHosts(env: NodeJS.ProcessEnv = process.env): PartnerHost[] {
  const raw = (env.PARTNER_HOSTS ?? '').trim()
  if (!raw || !proofOf(env) || isMultiTenant(env)) return []
  return parseHosts(raw) ?? []
}

/** A line for the boot log when the settings are present but unusable; null otherwise. */
export function partnerHostsProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.PARTNER_HOSTS ?? '').trim()
  if (!raw) return null
  if (isMultiTenant(env))
    return 'PARTNER_HOSTS is ignored in cloud mode and on a Hub shared deployment: partner hosts are off'
  if (!proofOf(env))
    return `PARTNER_HOSTS is set but PARTNER_HOST_PROOF is missing or shorter than ${PARTNER_PROOF_MIN_LENGTH} characters: partner hosts are off`
  const hosts = parseHosts(raw)
  if (hosts === null) return 'PARTNER_HOSTS is not a JSON array: partner hosts are off'
  if (hosts.length === 0) return 'PARTNER_HOSTS names no usable host: partner hosts are off'
  return null
}

type Loaded = { hosts: PartnerHost[]; proofDigest: Buffer | null }
let loaded: Loaded | null = null
const extraRoutes = new Set<string>()

function current(): Loaded {
  if (loaded) return loaded
  const hosts = loadPartnerHosts()
  const proof = proofOf(process.env)
  loaded = {
    hosts,
    proofDigest: hosts.length && proof ? createHash('sha256').update(proof).digest() : null
  }
  return loaded
}

/** Tests: re-read the settings (from `env` when given) and drop extension routes. */
export function resetPartnerHostsForTest(env?: NodeJS.ProcessEnv): void {
  extraRoutes.clear()
  if (!env) {
    loaded = null
    return
  }
  const hosts = loadPartnerHosts(env)
  const proof = proofOf(env)
  loaded = {
    hosts,
    proofDigest: hosts.length && proof ? createHash('sha256').update(proof).digest() : null
  }
}

/** Whether any partner host is configured on this process. */
export function partnerHostsOn(): boolean {
  return current().hosts.length > 0
}

function proofMatches(given: unknown, digest: Buffer): boolean {
  if (typeof given !== 'string' || !given) return false
  return timingSafeEqual(createHash('sha256').update(given).digest(), digest)
}

function hostFor(name: string | undefined, cfg: Loaded): PartnerHost | null {
  if (!name) return null
  const h = normalizeHost(name)
  return cfg.hosts.find((x) => x.host === h) ?? null
}

/** The partner host this request arrived on, or null (internal). Cached on req.partnerHost. */
export function partnerHostOf(req: FastifyRequest): PartnerHost | null {
  if (req.partnerHost !== undefined) return req.partnerHost
  const cfg = current()
  let found: PartnerHost | null = null
  if (cfg.proofDigest) {
    const host = hostFor(req.hostname, cfg)
    if (host && proofMatches(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest)) found = host
  }
  req.partnerHost = found
  return found
}

/** A raw Node request (socket.io handshake, websocket upgrade) that Fastify never routes: the
 *  proof plus a configured Host OR first X-Forwarded-Host. Either header counts here: this only
 *  ever refuses, so reading it wider than req.hostname is the safe side. */
export function partnerRawRequest(req: IncomingMessage): boolean {
  const cfg = current()
  if (!cfg.proofDigest) return false
  if (!proofMatches(req.headers[PARTNER_PROOF_HEADER], cfg.proofDigest)) return false
  const xfh = req.headers['x-forwarded-host']
  const forwarded = (Array.isArray(xfh) ? xfh[0] : xfh)?.split(',')[0]
  return hostFor(req.headers.host, cfg) !== null || hostFor(forwarded, cfg) !== null
}

function prefixMatches(prefix: string, path: string): boolean {
  if (prefix.endsWith('/')) return path.startsWith(prefix)
  return path === prefix || path.startsWith(`${prefix}/`)
}

/** Whether `url` (query ignored) answers on `host`: its routes, the extension routes and
 *  PARTNER_ALWAYS — never /socket.io or /api/graphql*. `method` is reserved for per-method
 *  lists; every method of a listed path answers today. */
export function partnerRouteAllowed(host: PartnerHost, _method: string, url: string): boolean {
  const path = url.split('?')[0]
  if (PARTNER_NEVER.some((p) => path.startsWith(p))) return false
  for (const list of [PARTNER_ALWAYS, host.routes, extraRoutes])
    for (const p of list) if (prefixMatches(p, path)) return true
  return false
}

/** ctx.partnerHosts.allowRoutes: path prefixes an extension serves on every partner host. */
export function allowPartnerRoutes(prefixes: string[]): void {
  for (const p of Array.isArray(prefixes) ? prefixes : []) if (isPathPrefix(p)) extraRoutes.add(p)
}

/** Root onRequest hook: on a partner host, a route off the list (or no route at all) answers
 *  404 before anything else runs. The proof header is removed once judged, so nothing later
 *  (logs, traces, error reports, handlers) ever sees the secret. */
export async function partnerHostGate(req: FastifyRequest, reply: FastifyReply) {
  if (!current().proofDigest) return
  const host = partnerHostOf(req)
  delete req.headers[PARTNER_PROOF_HEADER]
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
