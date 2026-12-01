/**
 * core.api_keys.create_own: a holder (not an administrator) changing their own key may only
 * TIGHTEN what is set on it — an administrator may have narrowed it. Pure; routes/api-keys.ts
 * PATCH asks it before writing. Null = allowed, else the field it would loosen.
 */

type Scope = { collection: string; actions: string[] }
type Restriction = { dimension: string; values: Array<string | number> }

function parse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

const ALL: Scope[] = [{ collection: '*', actions: ['*'] }]

/** Is every scope in `next` inside one of `had`? */
function scopesWithin(next: Scope[], had: Scope[]): boolean {
  return next.every((n) =>
    had.some((h) => {
      if (h.collection !== '*' && h.collection !== n.collection) return false
      if (h.actions.includes('*')) return true
      if (n.actions.includes('*')) return false
      return n.actions.every((a) => h.actions.includes(a))
    })
  )
}

/** Does `next` keep every restriction of `had`, each with no value `had` did not allow? */
function restrictionsWithin(next: Restriction[], had: Restriction[]): boolean {
  return had.every((h) => {
    const n = next.find((x) => x.dimension === h.dimension)
    if (!n || !Array.isArray(n.values) || n.values.length === 0) return false
    const allowed = new Set(h.values.map(String))
    return n.values.every((v) => allowed.has(String(v)))
  })
}

/**
 * The shape check that runs BEFORE apiKeyLoosening and the write, for every caller: each field
 * the tighten check judges must already be the exact value that will be stored (no 1 / 'true' /
 * '60' standing in for a boolean or a number). Null = fine, else the 400 message.
 */
export function apiKeyFieldShapeError(body: Record<string, unknown>): string | null {
  for (const f of ['is_active', 'sandbox'] as const)
    if (body[f] !== undefined && typeof body[f] !== 'boolean') return `${f} must be true or false`
  const rate = body.rate_limit_per_minute
  if (
    rate !== undefined &&
    rate !== null &&
    !(typeof rate === 'number' && Number.isInteger(rate) && rate >= 0)
  )
    return 'rate_limit_per_minute must be a whole number or null'
  const exp = body.expires_at
  if (
    exp !== undefined &&
    exp !== null &&
    !(typeof exp === 'string' && Number.isFinite(new Date(exp).getTime()))
  )
    return 'expires_at must be a date or null'
  const ips = body.ip_allowlist
  if (
    ips !== undefined &&
    ips !== null &&
    !(Array.isArray(ips) && ips.every((ip) => typeof ip === 'string' && ip.trim() !== ''))
  )
    return 'ip_allowlist must be a list of addresses or null'
  const sr = body.scope_restrictions
  if (
    sr !== undefined &&
    sr !== null &&
    !(
      Array.isArray(sr) &&
      sr.every(
        (r) =>
          r &&
          typeof r === 'object' &&
          typeof (r as Restriction).dimension === 'string' &&
          Array.isArray((r as Restriction).values) &&
          (r as Restriction).values.every((v) => typeof v === 'string' || typeof v === 'number')
      )
    )
  )
    return 'scope_restrictions must be a list of { dimension, values[] }'
  const sc = body.scopes
  if (
    sc !== undefined &&
    !(
      Array.isArray(sc) &&
      sc.every(
        (s) =>
          s &&
          typeof s === 'object' &&
          typeof (s as Scope).collection === 'string' &&
          (s as Scope).collection !== '' &&
          Array.isArray((s as Scope).actions) &&
          (s as Scope).actions.every((a) => typeof a === 'string')
      )
    )
  )
    return 'scopes must be a list of { collection, actions[] }'
  return null
}

export function apiKeyLoosening(
  existing: Record<string, unknown>,
  body: Record<string, unknown>
): string | null {
  if (body.scopes !== undefined) {
    const had = parse<Scope[]>(existing.scopes, ALL)
    const next = Array.isArray(body.scopes) ? (body.scopes as Scope[]) : []
    if (next.length === 0 || !scopesWithin(next, had.length ? had : ALL)) return 'scopes'
  }
  if (body.scope_restrictions !== undefined) {
    const had = parse<Restriction[]>(existing.scope_restrictions, [])
    const next = Array.isArray(body.scope_restrictions)
      ? (body.scope_restrictions as Restriction[])
      : []
    if (had.length > 0 && !restrictionsWithin(next, had)) return 'scope_restrictions'
  }
  if (body.ip_allowlist !== undefined) {
    const had = parse<string[]>(existing.ip_allowlist, [])
    const next = Array.isArray(body.ip_allowlist) ? (body.ip_allowlist as string[]) : []
    if (had.length > 0 && (next.length === 0 || !next.every((ip) => had.includes(ip))))
      return 'ip_allowlist'
  }
  if (body.rate_limit_per_minute !== undefined) {
    const had = Number(existing.rate_limit_per_minute ?? 0)
    const next = Number(body.rate_limit_per_minute ?? 0)
    if (had > 0 && !(next > 0 && next <= had)) return 'rate_limit_per_minute'
  }
  if (body.expires_at !== undefined && existing.expires_at != null) {
    const had = new Date(existing.expires_at as string).getTime()
    const next = body.expires_at ? new Date(String(body.expires_at)).getTime() : Number.NaN
    if (!Number.isFinite(next) || next > had) return 'expires_at'
  }
  if (body.sandbox !== undefined) {
    const had = existing.sandbox === true || existing.sandbox === 1
    if (had && body.sandbox !== true) return 'sandbox'
  }
  if (body.is_active !== undefined) {
    const had = existing.is_active === true || existing.is_active === 1
    if (!had && body.is_active === true) return 'is_active'
  }
  return null
}
