import { isEmbeddedSecret } from './config-promote-secrets.js'

/**
 * Hub config promotion — addresses and secrets inside FORM and PIPELINE JSON (hubx cfg). Pure.
 *
 * Form / pipeline JSON is full of ordinary field names (`order_url`, `auth_status`, `token_count`,
 * `session_type` …), so — unlike flow step options — nothing is taken off by a name substring.
 * Taken off, at every depth:
 *   - a container that holds credentials whole: headers, header, auth, auth_config, credentials,
 *     cookies;
 *   - a value under an exact secret key (token, secret, password, api_key, apikey, client_secret,
 *     access_token, refresh_token, private_key, bearer, signature) unless it is a template
 *     (`{{ … }}`) or empty;
 *   - a string VALUE shaped like an address (scheme://…), an embedded credential (userinfo URL,
 *     auth-scheme token) or a query string carrying a secret (`?api_key=…`, `&token=…`).
 * `found` gets each dotted path taken off.
 *
 * Target side (`restoreOwnPaths`): ONLY the paths the source took off are filled, each from the
 * TARGET's own value at the same place — and an array element is the same place only when its
 * identity matches: a move's action by type + external API + endpoint + payload template + target
 * collection, any other element by uid / id / key / name / field, unique on both sides. Never by
 * list position: an action inserted, removed or reordered on the source never borrows another
 * action's address or secret. A path that cannot be filled that way is `missing`.
 */

const CONTAINERS = new Set(['headers', 'header', 'auth', 'auth_config', 'credentials', 'cookies'])
const SECRET_KEYS = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'api_key',
  'apikey',
  'client_secret',
  'access_token',
  'refresh_token',
  'private_key',
  'bearer',
  'signature'
])
const ADDRESS = /^\s*[a-z][a-z0-9+.-]*:\/\/\S/i
const QUERY_SECRET =
  /[?&](?:api_?key|apikey|key|token|access_token|secret|password|sig|signature)=[^&\s{]/i
const TEMPLATE = /\{\{|\{%/

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** A string value that is an address or carries a credential (never a `{{ template }}` alone). */
export function isOutboundValue(v: unknown): boolean {
  if (typeof v !== 'string' || !v.trim()) return false
  return ADDRESS.test(v) || isEmbeddedSecret(v) || QUERY_SECRET.test(v)
}

function takenOff(k: string, v: unknown): boolean {
  const lk = k.toLowerCase()
  if (CONTAINERS.has(lk) && v != null) return true
  if (SECRET_KEYS.has(lk) && typeof v === 'string' && v.trim() && !TEMPLATE.test(v)) return true
  return isOutboundValue(v)
}

function strip(v: unknown, path: string[], found: string[]): unknown {
  if (Array.isArray(v))
    return v.map((x, i) => {
      if (isOutboundValue(x)) {
        found.push([...path, String(i)].join('.'))
        return null
      }
      return strip(x, [...path, String(i)], found)
    })
  if (!isObj(v)) return v
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v)) {
    if (takenOff(k, x)) {
      found.push([...path, k].join('.'))
      continue
    }
    out[k] = strip(x, [...path, k], found)
  }
  return out
}

/**
 * A form / pipeline JSON column (or a plain text value) as it leaves the source. JSON text in,
 * JSON text out; a plain string that is itself an address or credential becomes null (`(value)`);
 * unreadable JSON becomes null (`(unreadable JSON)`).
 */
export function stripFormJson(v: unknown, found: string[] = []): unknown {
  if (v === null || v === undefined) return v
  if (typeof v !== 'string') return strip(v, [], found)
  const t = v.trim()
  if (!t) return v
  if (t[0] !== '{' && t[0] !== '[') {
    if (isOutboundValue(t)) {
      found.push('(value)')
      return null
    }
    return v
  }
  try {
    return JSON.stringify(strip(JSON.parse(t), [], found))
  } catch {
    found.push('(unreadable JSON)')
    return null
  }
}

// ── target: put the target's own values back, by identity ────────────────────

const ELEMENT_ID = ['uid', 'id', 'key', 'name', 'field', 'label'] as const

/** A move's action: what it is and where it goes (external API already mapped to the target). */
export function actionIdentity(a: unknown): string | null {
  if (!isObj(a) || typeof a.type !== 'string') return null
  const part = (k: string) => (a[k] == null ? '' : String(a[k]).trim().toLowerCase())
  const where = [
    a.type,
    part('external_api'),
    part('endpoint_path'),
    part('payload_template_key'),
    part('target_collection')
  ].join('|')
  // A `uid` narrows the match, never widens it: the same uid with another destination is a
  // CHANGED action (no values put back), never "the same one".
  return typeof a.uid === 'string' && a.uid ? `uid:${a.uid}|${where}` : where
}

function elementIdentity(e: unknown): string | null {
  if (!isObj(e)) return null
  for (const k of ELEMENT_ID) {
    const v = e[k]
    if ((typeof v === 'string' && v) || typeof v === 'number') return `${k}:${String(v)}`
  }
  return null
}

/**
 * The target's element that IS the incoming element: identities unique on both sides, exactly one
 * match. `null` = none or ambiguous (never fall back to position).
 */
function sameElement(
  incoming: unknown[],
  i: number,
  own: unknown[],
  identity: (e: unknown) => string | null
): unknown {
  const id = identity(incoming[i])
  if (!id) return undefined
  if (incoming.filter((x) => identity(x) === id).length !== 1) return undefined
  const hits = own.filter((x) => identity(x) === id)
  return hits.length === 1 ? hits[0] : undefined
}

export interface RestoreResult {
  value: unknown
  /** Paths the source took off that the target has no value of its own for (by identity). */
  missing: string[]
}

/**
 * Fills each path the source took off with the TARGET's own value at the same place (by identity,
 * see the header). `column` picks the identity of top-level elements (`actions` = actionIdentity).
 * `incoming` / `own` are parsed JSON; `value` is a new parsed value.
 */
export function restoreOwnPaths(
  column: string,
  incoming: unknown,
  own: unknown,
  paths: string[]
): RestoreResult {
  const value = incoming == null ? incoming : JSON.parse(JSON.stringify(incoming))
  const missing: string[] = []
  for (const path of paths) {
    if (path.startsWith('(') || value == null || own == null) {
      missing.push(path)
      continue
    }
    const segs = path.split('.')
    let cur: unknown = value
    let mine: unknown = own
    let ok = true
    for (let d = 0; d < segs.length - 1 && ok; d++) {
      const s = segs[d]
      if (Array.isArray(cur)) {
        const i = Number(s)
        const ident = d === 0 && column === 'actions' ? actionIdentity : elementIdentity
        mine = Array.isArray(mine) ? sameElement(cur, i, mine, ident) : undefined
        cur = cur[i]
      } else if (isObj(cur)) {
        mine = isObj(mine) ? mine[s] : undefined
        cur = cur[s]
      } else ok = false
      if (cur == null || mine == null) ok = false
    }
    const last = segs[segs.length - 1]
    // A key of the same element only. A whole list element taken off (a bare address in a list)
    // has no identity to match by: it is never refilled (never by position) and stays missing.
    const found = ok && isObj(cur) && isObj(mine) && last in mine ? mine[last] : undefined
    if (found === undefined) {
      missing.push(path)
      continue
    }
    ;(cur as Record<string, unknown>)[last] = found
  }
  return { value, missing }
}
