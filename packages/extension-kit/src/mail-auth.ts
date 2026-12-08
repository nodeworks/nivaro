/**
 * Which `Authentication-Results` header of an inbound message may be believed — ONE rule for the
 * core's inbound mail (replies posted as their sender, delivery reports) and for extensions that
 * verify mail themselves (efp-ops bid reply filing).
 *
 * Anyone can write an Authentication-Results header into a message they send. A receiving server
 * PREPENDS its own, so only the TOPMOST one can be ours, and only when it names a receiving
 * service we trust:
 *
 *  - by its authserv-id (RFC 8601: the first `;` segment, e.g. `mx.example.com`), when that id
 *    is in the trusted list; or
 *  - `exchange-online` (opt-in): older Exchange Online headers carry NO authserv-id
 *    (`spf=pass … ; dmarc=pass … header.from=…;compauth=pass reason=100`). It is believed only
 *    when it is the topmost header, carries exactly one `compauth=` clause (Microsoft's own
 *    composite result) and the message also carries `X-MS-Exchange-Organization-AuthAs`, a header
 *    Exchange strips from every message at its edge and then stamps itself — so its presence
 *    proves the message came in through our Exchange, which put its own header on top.
 *
 * Any other topmost header (no id, an id not in the list) = no usable header at all; headers
 * below the topmost are never read. The trusted list: env INBOUND_MAIL_AUTHSERV_IDS (comma list,
 * lower-case ids and/or `exchange-online`); unset = DEFAULT_AUTHSERV_IDS (`mx.microsoft.com`,
 * what Exchange Online stamps today).
 */

export const AUTHSERV_IDS_ENV = 'INBOUND_MAIL_AUTHSERV_IDS'
/** The pseudo-id for Exchange Online's id-less header (see the rule above). */
export const EXCHANGE_ONLINE_AUTHSERV = 'exchange-online'
/** Exchange Online's receiving service names itself `mx.microsoft.com` (the real portal mailbox:
 *  2,686 of 2,687 messages, dry run 2026-12-08). The id-less `exchange-online` form is opt-in. */
export const DEFAULT_AUTHSERV_IDS: readonly string[] = ['mx.microsoft.com']

/** A header as Graph (`internetMessageHeaders`) or a MIME parser hands it over. */
export interface MailHeaderLike {
  name: string
  value: string
}
export type MailHeaders = MailHeaderLike[] | Map<string, string[]>

/** Every value of a header (case-insensitive name), top of the message first. */
export function mailHeaderValues(headers: MailHeaders, name: string): string[] {
  const n = name.toLowerCase()
  if (headers instanceof Map) return headers.get(n) ?? []
  return headers.filter((h) => h.name.toLowerCase() === n).map((h) => h.value)
}

export function trustedAuthservIds(
  env: Record<string, string | undefined> = process.env
): string[] {
  const raw = String(env[AUTHSERV_IDS_ENV] ?? '').trim()
  if (!raw) return [...DEFAULT_AUTHSERV_IDS]
  const out: string[] = []
  for (const part of raw.split(',')) {
    const id = part.trim().toLowerCase()
    if (/^[a-z0-9][a-z0-9.-]{0,252}$/.test(id) && !out.includes(id)) out.push(id)
  }
  return out
}

/** The authserv-id of one header value, lower-case; null when it has none (the first segment is
 *  already a `method=result` clause, as Exchange Online writes it). */
export function authservIdOf(value: string): string | null {
  const first =
    String(value ?? '')
      .split(';')[0]
      ?.trim() ?? ''
  if (!first || first.includes('=')) return null
  const id = first.split(/\s+/)[0]?.toLowerCase() ?? ''
  return /^[a-z0-9][a-z0-9.-]{0,252}$/.test(id) ? id : null
}

/** The `;`-separated clauses of a header value, the authserv-id segment left out. */
export function authClauses(value: string): string[] {
  const parts = String(value ?? '')
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean)
  return authservIdOf(value) ? parts.slice(1) : parts
}

/** The clauses of one method (`dmarc`, `spf`, `compauth`, …). */
export function authMethodClauses(value: string, method: string): string[] {
  const re = new RegExp(`^${method}=`, 'i')
  return authClauses(value).filter((c) => re.test(c))
}

/** The result of ONE method (`pass`, `fail`, …), lower-case; null when the header has none of
 *  it or more than one (a second clause smuggled into free text is never chosen between). */
export function authMethodResult(value: string, method: string): string | null {
  const clauses = authMethodClauses(value, method)
  if (clauses.length !== 1) return null
  return new RegExp(`^${method}=([a-z]+)`, 'i').exec(clauses[0])?.[1]?.toLowerCase() ?? null
}

/** One property of a method's single clause (`header.from`, `smtp.mailfrom`, `smtp.helo`). */
export function authMethodProperty(value: string, method: string, prop: string): string | null {
  const clauses = authMethodClauses(value, method)
  if (clauses.length !== 1) return null
  const esc = prop.replace(/\./g, '\\.')
  const found = [...clauses[0].matchAll(new RegExp(`(?:^|\\s)${esc}=([^\\s;]+)`, 'gi'))].map(
    (m) => m[1]
  )
  if (found.length !== 1) return null
  const v = found[0].toLowerCase().replace(/[,;]$/, '')
  return /^[\x21-\x7e]+$/.test(v) ? v : null
}

export interface TrustedAuthResults {
  value: string
  /** The trusted id it matched: a real authserv-id, or `exchange-online`. */
  authservId: string
}

/**
 * The one Authentication-Results header that may be believed, or null (see the file comment).
 */
export function trustedAuthenticationResults(
  headers: MailHeaders,
  trusted: readonly string[] = trustedAuthservIds()
): TrustedAuthResults | null {
  const top = mailHeaderValues(headers, 'authentication-results')[0]
  if (!top) return null
  const id = authservIdOf(top)
  if (id) return trusted.includes(id) ? { value: top, authservId: id } : null
  if (!trusted.includes(EXCHANGE_ONLINE_AUTHSERV)) return null
  if (authMethodClauses(top, 'compauth').length !== 1) return null
  if (mailHeaderValues(headers, 'x-ms-exchange-organization-authas').length === 0) return null
  return { value: top, authservId: EXCHANGE_ONLINE_AUTHSERV }
}

/** `X-MS-Exchange-Organization-AuthAs: Internal` — stripped at Exchange's edge, so only our own
 *  Exchange can have written it. */
export function exchangeAuthAsInternal(headers: MailHeaders): boolean {
  const v = mailHeaderValues(headers, 'x-ms-exchange-organization-authas')[0]
  return (
    String(v ?? '')
      .trim()
      .toLowerCase() === 'internal'
  )
}
