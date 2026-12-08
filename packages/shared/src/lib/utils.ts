import { type ClassValue, clsx } from 'clsx'
import * as LucideIcons from 'lucide-react'
import { twMerge } from 'tailwind-merge'
import { serverNow } from './server-clock'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// ── User timezone preference (#31) ──────────────────────────────────────────
// Hosts call setDisplayTimezone from the user's preferences at startup; the
// shared date formatters then render wall-clock times in that zone. Null =
// the browser's own zone (historic behavior). getDisplayTimezone drives the
// "times shown in <zone>" badge when it differs from the browser.
let displayTimezone: string | null = null
export function setDisplayTimezone(tz: string | null): void {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz })
    } catch {
      return // invalid zone — keep the browser default rather than throwing
    }
  }
  displayTimezone = tz
}
export function getDisplayTimezone(): string | null {
  return displayTimezone
}
export function displayTimezoneDiffers(): boolean {
  if (!displayTimezone) return false
  try {
    return displayTimezone !== Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return false
  }
}

/** The "no date" zeros legacy imports store — the OLE/Excel zero
 *  (1899-12-30) and SQL Server's datetime zero (1900-01-01). Shown as empty,
 *  never as a real day ("Created 12/29/1899"). */
const NULL_DATE_DAYS = new Set(['1899-12-30', '1900-01-01'])
export function isNullDate(value: unknown): boolean {
  if (value == null || value === '') return false
  const s =
    value instanceof Date
      ? Number.isNaN(value.getTime())
        ? ''
        : value.toISOString()
      : String(value)
  return NULL_DATE_DAYS.has(s.slice(0, 10))
}

export function formatDate(date: string | Date, opts?: Intl.DateTimeFormatOptions) {
  if (isNullDate(date)) return ''
  // Date-only strings (bare yyyy-mm-dd or ISO at UTC midnight) anchor to
  // their stored calendar day — converting UTC midnight to local time shifts
  // them a day back for any viewer west of UTC.
  const dm =
    typeof date === 'string'
      ? date.match(/^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?Z)?$/)
      : null
  const d = dm ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) : new Date(date)
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    // Calendar-day values never shift zones; real timestamps follow the
    // user's preferred zone when one is set.
    ...(dm || !displayTimezone ? {} : { timeZone: displayTimezone }),
    ...opts
  }).format(d)
}

/**
 * `new Date(v).toLocaleDateString()` that keeps a calendar date on its day:
 * `'2026-11-15'` (and UTC midnight) parses as UTC, so for any viewer west of
 * UTC the plain call shows the 14th. Real timestamps render as before.
 */
export function toLocalDateString(value: unknown): string {
  if (isNullDate(value)) return ''
  const s = value instanceof Date ? null : String(value)
  const dm = s?.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ]00:00:00(?:\.0+)?(?:Z|[+-]00:?00)?)?$/)
  const d = dm
    ? new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]))
    : value instanceof Date
      ? value
      : new Date(String(value))
  if (Number.isNaN(d.getTime())) return String(value)
  if (dm) d.setFullYear(Number(dm[1]))
  // THE read-only date format, same as formatDate ("Jun 30, 2026" — army 11:
  // "6/30/2026" in the Summary rail beside "Nov 8, 2026" elsewhere).
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...(dm || !displayTimezone ? {} : { timeZone: displayTimezone })
  }).format(d)
}

/**
 * THE date-time format ("Nov 8, 2026, 3:14 PM", the viewer's local time or
 * their chosen zone). Every date-time a person reads — worklists, record
 * history, activity, comments, invoice tables — goes through this, never an
 * ad hoc toLocaleString (army 11: the worklist and the history disagreed).
 * Empty → ''; a value that is not a date comes back as written.
 */
export function formatDateTime(date: string | Date | number | null | undefined) {
  if (date === null || date === undefined || date === '') return ''
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return String(date)
  return new Intl.DateTimeFormat('en-US', {
    ...(displayTimezone ? { timeZone: displayTimezone } : {}),
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  }).format(d)
}

/**
 * A compact date-time for a dense list column ("Dec 8, 11:30 AM"; the year only when it is not
 * this year), in the same zone as formatDateTime. Pair it with formatDateTime as the tooltip.
 */
export function formatDateTimeShort(
  date: string | Date | number | null | undefined,
  now: Date = new Date()
) {
  if (date === null || date === undefined || date === '') return ''
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return String(date)
  const zone = displayTimezone ? { timeZone: displayTimezone } : {}
  const year = (x: Date) => new Intl.DateTimeFormat('en-US', { ...zone, year: 'numeric' }).format(x)
  return new Intl.DateTimeFormat('en-US', {
    ...zone,
    month: 'short',
    day: 'numeric',
    ...(year(d) === year(now) ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit'
  }).format(d)
}

// Display preference setters (#229/#230/#411) — hosts hydrate from the
// user's preferences at startup; formatters below honor them.
let _timeDisplay: 'relative' | 'exact' = 'relative'
let _numberLocale = 'en-US'
let _compactNumbers = false
export function setTimeDisplay(mode: string | null | undefined): void {
  _timeDisplay = mode === 'exact' ? 'exact' : 'relative'
}
export function setNumberFormat(
  opts: { locale?: string; compact?: boolean } | null | undefined
): void {
  if (opts?.locale) {
    try {
      new Intl.NumberFormat(opts.locale)
      _numberLocale = opts.locale
    } catch {
      /* unknown locale keeps the default */
    }
  } else {
    _numberLocale = 'en-US'
  }
  _compactNumbers = opts?.compact === true
}
/** The person's number locale (Profile → number format), for formatters outside this file. */
export function numberLocale(): string {
  return _numberLocale
}

/** Hours → the largest sensible unit: "45m", "18h", "3d 7h", "26d", "1mo 5d".
 *  "845h" is not a duration anyone can read — past a couple of days, people
 *  think in days; past a month, in months. */

/** Case-insensitive token match: every whitespace-separated word of the query
 *  must appear somewhere in the text. "lee robert" matches "Robert Lee". */
export function matchesAllTokens(text: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const t = text.toLowerCase()
  return q.split(/\s+/).every((tok) => t.includes(tok))
}

export function humanHours(hours: number | null | undefined): string {
  if (hours == null || Number.isNaN(hours)) return '—'
  const h = Math.max(0, hours)
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`
  if (h < 48) return `${Math.round(h)}h`
  const days = h / 24
  if (days < 7) {
    const d = Math.floor(days)
    const rem = Math.round(h - d * 24)
    return rem > 0 ? `${d}d ${rem}h` : `${d}d`
  }
  if (days < 60) return `${Math.round(days)}d`
  const months = Math.floor(days / 30)
  const remDays = Math.round(days - months * 30)
  return remDays > 0 ? `${months}mo ${remDays}d` : `${months}mo`
}

export function formatRelative(date: string | Date) {
  // Timestamp pref (#229): 'exact' renders the full stamp everywhere the
  // relative form would have appeared.
  if (_timeDisplay === 'exact') return formatDateTime(date)
  const d = new Date(date)
  // Server time (#2132): a drifting machine clock must not say "3m ago" for a fresh write.
  const diff = serverNow() - d.getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d ago`
  // A timestamp past a week shows its date AND time (army 11: comment stamps
  // read only "Jun 8, 2026").
  return formatDateTime(d)
}

export function titleCase(str: string) {
  return str.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export function truncate(str: string, len = 60) {
  return str.length > len ? `${str.slice(0, len)}…` : str
}

/**
 * Options filter for every nivaro_users picker: mirrors listUsers() — redacted
 * accounts never appear, and suspended users cannot be PICKED (existing values
 * still display, since current-value lookups fetch by id with no filter).
 * Null-safe on status so a fresh install with unset statuses keeps working.
 */
export const ACTIVE_USER_OPTION_FILTER = {
  _and: [
    { is_redacted: { _eq: false } },
    { _or: [{ status: { _neq: 'suspended' } }, { status: { _null: true } }] }
  ]
}

/**
 * The same, minus machine identities (bots, integrations, service accounts,
 * placeholders — `account_kind` set). A person picking a contact or an
 * assignee should only ever be offered people; admins keep the machine
 * accounts because they occasionally configure one on purpose.
 */
export const PEOPLE_USER_OPTION_FILTER = {
  _and: [...ACTIVE_USER_OPTION_FILTER._and, { account_kind: { _null: true } }]
}

/** The user-picker option filter for this viewer (#732). */
export function userOptionFilter(isAdmin: boolean) {
  return isAdmin ? ACTIVE_USER_OPTION_FILTER : PEOPLE_USER_OPTION_FILTER
}

/**
 * Select-choice display text. Legacy Directus schema imports store choice
 * labels as i18n keys ('$t:published') that Directus resolved through its own
 * translation bundle — Nivaro has no such bundle, so the raw key leaked into
 * dropdowns and read views. Strip the marker and humanize; plain labels pass
 * through untouched.
 */
export function choiceLabel(text: string | null | undefined): string {
  const s = String(text ?? '')
  if (!s.startsWith('$t:')) return s
  return titleCase(s.slice(3).replace(/-/g, '_'))
}

export function formatNumber(n: number | null | undefined): string {
  if (n == null) return '—'
  // Number prefs (#230/#411): per-user locale + compact notation.
  if (_compactNumbers && Math.abs(n) >= 10_000) {
    return new Intl.NumberFormat(_numberLocale, {
      notation: 'compact',
      maximumFractionDigits: 1
    }).format(n)
  }
  return n.toLocaleString(_numberLocale)
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes == null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function resolveCollectionIcon(
  iconName: string | null | undefined
): React.ElementType | null {
  if (!iconName) return null
  const pascal = iconName
    .split('-')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('')
  return (LucideIcons as Record<string, unknown>)[pascal] as React.ElementType | null
}
