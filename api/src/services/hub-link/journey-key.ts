/**
 * Hub browser journeys, APP side: what a journey's temporary key may do (pure, no imports — the
 * authenticate middleware reads it on every API-key request).
 *
 * The key belongs to the app's Hub smoke identity (read-only role) and carries the name
 * BROWSER_KEY_NAME. authenticate.ts applies journeyKeyRefusal to every request made with such a
 * key (and only when its account IS the smoke identity), so a leaked key cannot export, download
 * files, use GraphQL or MCP, write anything (bulk/batch included), mint or read credentials, or
 * reach the Hub links — it can open the app's screens and their reads, which is all a journey does.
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

/** POSTs that only read (a body carries the question); everything else that is not a GET is refused. */
const READ_POSTS = new Set([
  '/api/users/cards',
  '/api/batch-get',
  '/api/activity/labels',
  '/api/activity/feed',
  '/api/picker-badges',
  '/api/cell-locks/read',
  '/api/items/batch-read'
])
const READ_POST_RE = /^\/api\/field-config\/[^/]+\/project$/

/** Never, whatever the method. */
const REFUSED_PREFIXES = [
  '/api/graphql',
  '/api/mcp',
  '/api/files',
  '/api/export',
  '/api/api-keys',
  '/api/oauth',
  '/api/auth',
  '/api/scim',
  '/api/push',
  '/api/hub',
  '/api/hub-link',
  '/api/hub-deployment',
  '/api/hub-transfer',
  '/api/internal',
  '/api/batch',
  '/api/bulk',
  '/api/mcp-connections',
  '/api/agent-triggers',
  '/api/mail-log',
  '/api/env',
  '/api/ops-console'
]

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

/** Why a request with a journey key is refused, or null. */
export function journeyKeyRefusal(method: string, url: string): string | null {
  const m = String(method ?? 'GET').toUpperCase()
  const { path, query } = bare(url)
  // The one identity read the app's shell needs.
  if (m === 'GET' && path === '/api/auth/me') return null
  if (/(^|\/)\.\.?(\/|$)/.test(path)) return 'A browser journey key cannot use this address'
  for (const p of REFUSED_PREFIXES)
    if (path === p || path.startsWith(`${p}/`) || (p === '/api/hub' && path.startsWith('/api/hub')))
      return 'A browser journey key cannot use this part of the API'
  if (
    /\/(export|exports|download|downloads|token|tokens|devices|credentials|secret|secrets)(\/|$)/.test(
      path
    )
  )
    return 'A browser journey key cannot export, download or reach credentials'
  if (/(^|&)(format|export)=/.test(query)) return 'A browser journey key cannot export'
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  if (m === 'POST' && (READ_POSTS.has(path) || READ_POST_RE.test(path))) return null
  return 'A browser journey key only reads'
}

/** A requested lifetime in seconds, clamped to [MIN, MAX]; unknown = MAX. */
export function journeyKeyTtlSeconds(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) return BROWSER_KEY_MAX_TTL_S
  return Math.min(BROWSER_KEY_MAX_TTL_S, Math.max(BROWSER_KEY_MIN_TTL_S, Math.round(n)))
}

/** The caller's address as an allow-list entry the key check can match (IPv4 only), or null. */
export function journeyKeyAllowlist(ip: string | null | undefined): string[] | null {
  const v = String(ip ?? '').replace(/^::ffff:/i, '')
  return /^(\d{1,3})(\.\d{1,3}){3}$/.test(v) && v.split('.').every((x) => Number(x) <= 255)
    ? [`${v}/32`]
    : null
}
