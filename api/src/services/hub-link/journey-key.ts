/**
 * Hub browser journeys, APP side: what a journey's temporary key may do (pure, no imports — the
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

/**
 * The caller's address as an allow-list entry the key check can match, or null when it cannot be
 * bound — the API-key address check (authenticate.ts cidrMatch) matches IPv4 only, so an IPv6
 * caller is refused (JOURNEY_KEY_UNBINDABLE), never given an unbound key.
 */
export function journeyKeyAllowlist(ip: string | null | undefined): string[] | null {
  const v = String(ip ?? '').replace(/^::ffff:/i, '')
  return /^(\d{1,3})(\.\d{1,3}){3}$/.test(v) && v.split('.').every((x) => Number(x) <= 255)
    ? [`${v}/32`]
    : null
}

const PRIVATE_V4 = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/

/**
 * Why the caller's address cannot bind a journey key, or null. Refused: not IPv4 (no binding the
 * key check can enforce), or a private/loopback address while the request carries an
 * X-Forwarded-For the app did not trust (req.ip is then the proxy every client shares).
 */
export function journeyKeyUnbindable(o: {
  ip: string | null | undefined
  socketIp: string | null | undefined
  forwardedFor: unknown
}): string | null {
  if (!journeyKeyAllowlist(o.ip))
    return 'The Hub’s address cannot be bound to a journey key (only IPv4 addresses can)'
  const ip = String(o.ip ?? '').replace(/^::ffff:/i, '')
  const sock = String(o.socketIp ?? '').replace(/^::ffff:/i, '')
  if (o.forwardedFor && ip === sock && PRIVATE_V4.test(ip))
    return 'This app sits behind a proxy it does not trust (TRUST_PROXY), so the Hub’s own address is not known'
  return null
}
