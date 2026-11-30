import { BlockList, isIP } from 'node:net'

/**
 * Hub browser journeys, APP side: what a journey's temporary key may do (pure, node:net only — the
 * authenticate middleware reads it on every API-key request, and the isolated journey child reads
 * READ_POSTS for its production read-only rule).
 *
 * The key belongs to the app's Hub smoke identity (read-only role) and carries the name
 * BROWSER_KEY_NAME. authenticate.ts applies journeyKeyRefusal to every request made with such a
 * key (and only when its account IS the smoke identity). It is an ALLOW-list: plain GET reads of
 * the routes a signed-in screen needs and a handful of read POSTs; everything else — GraphQL, MCP,
 * files, export, every write, stream/socket tickets, huddle tokens, credential and Hub-link routes,
 * and any route added later — answers 403 JOURNEY_KEY_REFUSED. A socket cannot sign in with it
 * (socket sign-in takes a ws-token, minted under /api/auth, which is refused).
 */

/** The name every browser-journey key carries (the end call deletes only rows with it). */
export const BROWSER_KEY_NAME = 'Hub journey check (temporary)'
/** Longest a journey key lives (a journey runs at most 120 s; the Hub asks for less). */
export const BROWSER_KEY_MAX_TTL_S = 150
export const BROWSER_KEY_MIN_TTL_S = 20
/** Live journey keys at once (a Hub runs at most 2 journeys at a time). */
export const MAX_LIVE_BROWSER_KEYS = 10
/** Requests per minute one journey key may make. */
export const BROWSER_KEY_RATE_PER_MIN = 600

/** POSTs that only read (a body carries the question). Every other non-GET is refused. */
export const READ_POSTS: readonly string[] = [
  '/api/users/cards',
  '/api/batch-get',
  '/api/activity/labels',
  '/api/activity/feed',
  '/api/picker-badges',
  '/api/cell-locks/read',
  '/api/items/batch-read'
]
export const READ_POST_RE = /^\/api\/field-config\/[^/]+\/project$/

/**
 * The GET reads a signed-in app screen makes: the shell, collection lists, record pages, their
 * layouts, rules and history, dashboards, queues, search. Anything not here is refused — new
 * routes included — and so is any address under these that mints, streams, shares, exports or
 * downloads (BAD_SEGMENT, BAD_QUERY).
 */
export const GET_EXACT: readonly string[] = [
  '/api/auth/me',
  '/api/users/me',
  '/api/app-info',
  '/api/version',
  '/api/settings'
]
export const GET_PREFIXES: readonly string[] = [
  '/api/items',
  '/api/collections',
  '/api/fields',
  '/api/field-config',
  '/api/field-rules',
  '/api/collection-layouts',
  '/api/relations',
  '/api/data-model/relations',
  '/api/presence',
  '/api/notifications',
  '/api/nav-layout',
  '/api/collection-pins',
  '/api/workspaces',
  '/api/pipelines',
  '/api/workflows',
  '/api/comments',
  '/api/activity',
  '/api/revisions',
  '/api/dashboards',
  '/api/queues',
  '/api/global-search',
  '/api/record-views',
  '/api/tasks',
  '/api/sla'
]
/** Path segments that mint, stream, share, export or download — refused even under an allowed prefix. */
const BAD_SEGMENT =
  /\/(export|exports|download|downloads|csv|xlsx|pdf|print|render|token|tokens|ticket|tickets|devices|credentials|secret|secrets|share|shares|share-links|kiosk|kiosk-links|stream|streams|events|sse|live|subscribe|presign|presigned|upload|uploads|raw|run|execute)(\/|$)/
const BAD_QUERY = /(^|&)(format|export|download|token|ticket|live)=/

/** Every refusal says the same: the key is for reading the app's screens. */
const REFUSED = 'A browser journey key only reads the app’s screens'

function bare(url: string): { path: string; query: string } {
  const [p, ...q] = String(url ?? '').split('?')
  let path = p || '/'
  try {
    path = decodeURIComponent(path)
  } catch {
    path = '/__bad__'
  }
  path = path.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  return { path: path.toLowerCase(), query: q.join('?').toLowerCase() }
}

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)

/** Whether a POST to this path only reads (shared with the journey child's read-only rule). */
export function isReadPost(url: string): boolean {
  const { path } = bare(url)
  return READ_POSTS.includes(path) || READ_POST_RE.test(path)
}

/** Why a request with a journey key is refused, or null (allowed). Fails closed. */
export function journeyKeyRefusal(method: string, url: string): string | null {
  const m = String(method ?? 'GET').toUpperCase()
  const { path, query } = bare(url)
  if (/(^|\/)\.\.?(\/|$)/.test(path) || /[\\\s]/.test(path)) return REFUSED
  if (m === 'POST') return isReadPost(url) ? null : REFUSED
  if (m !== 'GET' && m !== 'HEAD') return REFUSED
  if (BAD_QUERY.test(query)) return REFUSED
  if (GET_EXACT.includes(path)) return null
  if (!GET_PREFIXES.some((p) => under(path, p))) return REFUSED
  return BAD_SEGMENT.test(path) ? REFUSED : null
}

/** A requested lifetime in seconds, clamped to [MIN, MAX]; unknown = MAX. */
export function journeyKeyTtlSeconds(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) return BROWSER_KEY_MAX_TTL_S
  return Math.min(BROWSER_KEY_MAX_TTL_S, Math.max(BROWSER_KEY_MIN_TTL_S, Math.round(n)))
}

/** An address without the IPv4-mapped IPv6 prefix. */
function plainAddress(ip: string | null | undefined): string {
  return String(ip ?? '')
    .trim()
    .replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
}

/**
 * Whether `ip` lies in `cidr` (`a.b.c.d[/n]` or an IPv6 address[/n]); node:net BlockList does the
 * arithmetic for both families. A family mismatch or anything malformed is false. The API-key
 * address check (authenticate.ts cidrMatch) uses it for IPv6.
 */
export function ipInCidr(ip: string, cidr: string): boolean {
  const addr = plainAddress(ip)
  const [range, bitsStr, extra] = String(cidr ?? '')
    .trim()
    .split('/')
  if (extra !== undefined) return false
  const fam = isIP(range)
  if (!fam || fam !== isIP(addr)) return false
  const max = fam === 4 ? 32 : 128
  const bits = bitsStr === undefined ? max : Number(bitsStr)
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return false
  try {
    const list = new BlockList()
    list.addSubnet(range, bits, fam === 4 ? 'ipv4' : 'ipv6')
    return list.check(addr, fam === 4 ? 'ipv4' : 'ipv6')
  } catch {
    return false
  }
}

/**
 * The caller's address as a key allow-list entry — IPv4 `/32`, IPv6 `/128` (the key check matches
 * both) — or null when it is not an address at all.
 */
export function journeyKeyAllowlist(ip: string | null | undefined): string[] | null {
  const v = plainAddress(ip)
  const fam = isIP(v)
  if (fam === 4) return [`${v}/32`]
  if (fam === 6) return [`${v.toLowerCase()}/128`]
  return null
}

/**
 * HUB_EGRESS_IPS on the APP: the addresses its Hub calls from, a comma list of IPv4/IPv6
 * addresses or CIDRs set by the app's own operator. Null when unset (or nothing in it is valid).
 */
export function egressEntries(raw: string | null | undefined): string[] | null {
  const out: string[] = []
  for (const part of String(raw ?? '').split(',')) {
    const t = part.trim()
    if (!t) continue
    const [range, bitsStr, extra] = t.split('/')
    const fam = isIP(range)
    if (!fam || extra !== undefined) continue
    const max = fam === 4 ? 32 : 128
    const bits = bitsStr === undefined ? max : Number(bitsStr)
    if (!Number.isInteger(bits) || bits < 0 || bits > max) continue
    out.push(`${fam === 6 ? range.toLowerCase() : range}/${bits}`)
  }
  return out.length ? out : null
}

/**
 * What a journey key binds to, or why it cannot be bound (JOURNEY_KEY_UNBINDABLE):
 *  - an X-Forwarded-For the app did not trust (req.ip is the socket's own address, whatever its
 *    range — a public proxy too): refused, the Hub's own address is not known;
 *  - HUB_EGRESS_IPS set on this app: the key binds to exactly those entries, and the caller must be
 *    one of them (an address the Hub sends is never trusted on its own);
 *  - otherwise the caller's own address (/32 or /128).
 * Never an empty list.
 */
export function journeyKeyBinding(o: {
  ip: string | null | undefined
  socketIp: string | null | undefined
  forwardedFor: unknown
  egress: string[] | null
}): { allow: string[] } | { refusal: string } {
  const ip = plainAddress(o.ip)
  const untrustedProxy = !!o.forwardedFor && ip === plainAddress(o.socketIp)
  if (untrustedProxy)
    return {
      refusal:
        'This app sits behind a proxy it does not trust (TRUST_PROXY), so the Hub’s own address is not known'
    }
  if (o.egress?.length) {
    if (!o.egress.some((c) => ipInCidr(ip, c)))
      return { refusal: 'The caller is not one of this app’s HUB_EGRESS_IPS' }
    return { allow: o.egress }
  }
  const allow = journeyKeyAllowlist(ip)
  return allow
    ? { allow }
    : { refusal: 'The Hub’s address is not known, so no key can be bound to it' }
}
