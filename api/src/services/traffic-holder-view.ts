/**
 * The Traffic Map as a `core.traffic_map.view` holder (not an administrator) sees it.
 *
 * Only administrators ever see that an administrator is viewing as someone, and the people and
 * security lenses stay theirs: for a holder the snapshot, an entity's tap details and every live
 * frame lose those taps' figures, and ticker events lose the `masquerade` chip and every tap's
 * `extra` fields (`as_admin` rides there). The map's own counts are unchanged.
 */

/** Taps whose figures name people, sessions or View-as (administrators only). */
export const TRAFFIC_HOLDER_HIDDEN_TAPS = Object.freeze([
  'masquerade',
  'auth-mix',
  'person-trail',
  'session-guard',
  'caller-geo',
  'auth-rejections',
  'misconfigured'
])

/** Event chips a holder never sees. */
const HIDDEN_TAGS = Object.freeze(['masquerade'])

/** A tap-figures object (`ext`) without the administrator-only taps. */
export function holderExt<T extends Record<string, unknown> | undefined>(ext: T): T {
  if (!ext || typeof ext !== 'object') return ext
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(ext)) if (!TRAFFIC_HOLDER_HIDDEN_TAPS.includes(k)) out[k] = v
  return out as T
}

/** A ticker event without the View-as chip and without tap extras. */
function holderEvent<E>(e: E): E {
  if (!e || typeof e !== 'object') return e
  const { extra: _extra, ...rest } = e as Record<string, unknown>
  const tags = Array.isArray(rest.tags)
    ? (rest.tags as unknown[]).filter((t) => !HIDDEN_TAGS.includes(String(t)))
    : undefined
  return { ...rest, ...(tags ? { tags } : {}) } as E
}

/**
 * A snapshot, frame, batch or merged cluster snapshot as a holder may see it: every `ext` (at
 * any depth: the snapshot's, each entity's) cut to the holder taps, every `events` list cleaned.
 * Returns a copy; the input is never changed (frames are shared with administrators).
 */
export function forTrafficHolder<T>(value: T, depth = 0): T {
  if (depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => forTrafficHolder(v, depth + 1)) as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'ext' && v && typeof v === 'object' && !Array.isArray(v))
      out[k] = holderExt(v as Record<string, unknown>)
    else if (k === 'events' && Array.isArray(v)) out[k] = v.map(holderEvent)
    else out[k] = forTrafficHolder(v, depth + 1)
  }
  return out as T
}
