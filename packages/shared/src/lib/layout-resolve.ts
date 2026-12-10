/**
 * Form resolution and edit rules a layout keeps in its `conditions` JSON
 * beside `role_ids` and `testing` — the client half of
 * api/src/services/layout-resolve-rules.ts (the server decides; these read
 * and write the settings and phrase them):
 *
 *  - `active_window` {from?, until?} (#2714): the form resolves only on those days.
 *  - `phone_of` (#2715): this form is the phone version of that form.
 *  - `tablet_of` (#3183): this form is the tablet version of that form.
 *  - `summary_for` (Summary layouts): the record forms this Summary is pinned to.
 *  - `freeze` {until, reason, by?, by_name?, at?} (#2717): edits refused before `until`.
 *  - `lazy_sections` (#2713): sections whose pickers, grids and widgets wait until opened.
 *  - `quiet_hidden_sections` (#3228): sections whose "Shows when …" line is turned off.
 *  - `first_tab` {label?, sections?}: tab mode's first tab — its name (else "General")
 *    and, with `sections: true`, the layout's section cards and panels on it as in
 *    section mode (other tabs then hold their own fields only).
 */

export interface ActiveWindow {
  from: string | null
  until: string | null
}

export interface LayoutFreeze {
  until: string
  reason: string
  by?: string | null
  by_name?: string | null
  at?: string | null
}

/** Layout `conditions` with every key kept (role_ids, testing, the keys above). */
export type LayoutConditionsBag = ({ role_ids?: string[] } & Record<string, unknown>) | null

const DAY = /^\d{4}-\d{2}-\d{2}$/
const isDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v)

export function conditionsObject(raw: unknown): Record<string, unknown> | null {
  let v = raw
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** `conditions` with one key set (null removes it), every other key kept. */
export function conditionsWithKey(
  conditions: unknown,
  key: string,
  value: unknown
): LayoutConditionsBag {
  const next: Record<string, unknown> = { ...(conditionsObject(conditions) ?? {}) }
  if (value == null) delete next[key]
  else next[key] = value
  return Object.keys(next).length > 0 ? next : null
}

/** Today on this device, yyyy-mm-dd (the server reads the instance zone; a day apart at most). */
export function localDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function activeWindowOf(conditions: unknown): ActiveWindow | null {
  const w = conditionsObject(conditionsObject(conditions)?.active_window)
  if (!w) return null
  const from = isDay(w.from) ? w.from : null
  const until = isDay(w.until) ? w.until : null
  return from || until ? { from, until } : null
}

export type WindowState = 'before' | 'open' | 'after'

export function windowState(win: ActiveWindow | null, today: string): WindowState | null {
  if (!win) return null
  if (win.from && today < win.from) return 'before'
  if (win.until && today > win.until) return 'after'
  return 'open'
}

/** "15 Dec 2026" — a stored day, never shifted by the device zone. */
export function dayWords(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC'
  })
}

/** "15 Dec 2026 – 15 Jan 2027", "from 15 Dec 2026", "until 15 Jan 2027". */
export function windowWords(win: ActiveWindow): string {
  if (win.from && win.until) return `${dayWords(win.from)} – ${dayWords(win.until)}`
  if (win.from) return `from ${dayWords(win.from)}`
  return `until ${dayWords(win.until as string)}`
}

/** The `conditions` patch for the active dates (both empty = no window). */
export function activeWindowPatch(conditions: unknown, win: ActiveWindow) {
  const from = win.from || null
  const until = win.until || null
  return {
    conditions: conditionsWithKey(
      conditions,
      'active_window',
      from || until ? { ...(from ? { from } : {}), ...(until ? { until } : {}) } : null
    )
  }
}

export function phoneOf(conditions: unknown): number | null {
  const v = Number(conditionsObject(conditions)?.phone_of)
  return Number.isInteger(v) && v > 0 ? v : null
}

export function phoneOfPatch(conditions: unknown, desktopId: number | null) {
  return { conditions: conditionsWithKey(conditions, 'phone_of', desktopId) }
}

export function tabletOf(conditions: unknown): number | null {
  const v = Number(conditionsObject(conditions)?.tablet_of)
  return Number.isInteger(v) && v > 0 ? v : null
}

export function tabletOfPatch(conditions: unknown, desktopId: number | null) {
  return { conditions: conditionsWithKey(conditions, 'tablet_of', desktopId) }
}

/** The record forms a Summary layout is pinned to: positive integers, deduped, order kept. */
export function summaryForOf(conditions: unknown): number[] {
  const raw = conditionsObject(conditions)?.summary_for
  if (!Array.isArray(raw)) return []
  const out: number[] = []
  for (const x of raw) {
    const v = Number(x)
    if (Number.isInteger(v) && v > 0 && !out.includes(v)) out.push(v)
  }
  return out
}

/** The `conditions` patch that pins a Summary to these forms (empty list removes the key). */
export function summaryForPatch(conditions: unknown, ids: number[]) {
  return { conditions: conditionsWithKey(conditions, 'summary_for', ids.length ? ids : null) }
}

/** The form this one stands in for on a smaller screen (phone or tablet version), or null. */
export function screenVersionOf(conditions: unknown): number | null {
  return phoneOf(conditions) ?? tabletOf(conditions)
}

export function freezeOf(conditions: unknown): LayoutFreeze | null {
  const f = conditionsObject(conditionsObject(conditions)?.freeze)
  if (!f || !isDay(f.until)) return null
  return {
    until: f.until,
    reason: typeof f.reason === 'string' ? f.reason : '',
    by: typeof f.by === 'string' ? f.by : null,
    by_name: typeof f.by_name === 'string' ? f.by_name : null,
    at: typeof f.at === 'string' ? f.at : null
  }
}

/** The freeze in force on `today` (it lifts on its `until` day), or null. */
export function activeFreeze(conditions: unknown, today: string = localDay()): LayoutFreeze | null {
  const f = freezeOf(conditions)
  return f && today < f.until ? f : null
}

export function freezePatch(conditions: unknown, freeze: LayoutFreeze | null) {
  return { conditions: conditionsWithKey(conditions, 'freeze', freeze) }
}

/** What a refused save says (the server's words arrive with code LAYOUT_FROZEN). */
export const LAYOUT_FROZEN = 'LAYOUT_FROZEN'

export function lazySectionsOf(conditions: unknown): string[] {
  const v = conditionsObject(conditions)?.lazy_sections
  return Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === 'string'))] : []
}

/** The `conditions` patch that turns "load when opened" on or off for one section. */
export function lazySectionPatch(conditions: unknown, key: string, on: boolean) {
  const cur = lazySectionsOf(conditions).filter((k) => k !== key)
  const next = on ? [...cur, key] : cur
  return { conditions: conditionsWithKey(conditions, 'lazy_sections', next.length ? next : null) }
}

/**
 * #3228: sections/steps whose "Shows when …" line is turned off — they vanish
 * quietly while their show-when rule hides them, as before. The line is on by default.
 */
export function quietHiddenSectionsOf(conditions: unknown): string[] {
  const v = conditionsObject(conditions)?.quiet_hidden_sections
  return Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === 'string'))] : []
}

/** The `conditions` patch that turns one section's hidden-rule line on (`say` true) or off. */
export function quietHiddenSectionPatch(conditions: unknown, key: string, say: boolean) {
  const cur = quietHiddenSectionsOf(conditions).filter((k) => k !== key)
  const next = say ? cur : [...cur, key]
  return {
    conditions: conditionsWithKey(conditions, 'quiet_hidden_sections', next.length ? next : null)
  }
}

/** Tab mode's first tab (`conditions.first_tab`). Unset = "General", every section's fields in one grid. */
export interface FirstTab {
  /** The tab's name; null = "General". */
  label: string | null
  /** The first tab renders the section cards and panels as section mode does. */
  sections: boolean
  /** The loose tab it follows (its group key); null = it leads the strip. A key no tab
   *  carries (a renamed or removed tab) leaves it first. */
  after?: string | null
}

export const FIRST_TAB_LABEL_MAX = 60
export const FIRST_TAB_AFTER_MAX = 100

export function firstTabOf(conditions: unknown): FirstTab {
  const v = conditionsObject(conditionsObject(conditions)?.first_tab)
  const label =
    typeof v?.label === 'string' && v.label.trim()
      ? v.label.trim().slice(0, FIRST_TAB_LABEL_MAX)
      : null
  const after =
    typeof v?.after === 'string' && v.after.trim() && v.after.length <= FIRST_TAB_AFTER_MAX
      ? v.after
      : null
  return { label, sections: v?.sections === true, after }
}

/** Tab mode's strip with the first tab placed: after the tab `after` names, else first. */
export function placeFirstTab<T extends { key: string }>(
  tabs: readonly T[],
  first: T | null,
  after: string | null | undefined
): T[] {
  if (!first) return [...tabs]
  const at = after ? tabs.findIndex((t) => t.key === after) : -1
  return [...tabs.slice(0, at + 1), first, ...tabs.slice(at + 1)]
}

/** The `conditions` patch for the first tab: only what differs from today is stored. */
export function firstTabPatch(conditions: unknown, next: FirstTab) {
  const label = next.label?.trim().slice(0, FIRST_TAB_LABEL_MAX) || null
  const value =
    label || next.sections || next.after
      ? {
          ...(label ? { label } : {}),
          ...(next.sections ? { sections: true } : {}),
          ...(next.after ? { after: next.after } : {})
        }
      : null
  return { conditions: conditionsWithKey(conditions, 'first_tab', value) }
}

/** The screen class the record page reports to /active: phones get a form's phone version. */
export const PHONE_QUERY = '(max-width: 639px)'
/**
 * Tablets (#3183) get a form's tablet version: 640–1023 px wide, or a touch-first
 * screen (no hover, coarse pointer) up to 1366 px — an iPad in landscape.
 */
export const TABLET_QUERY =
  '(min-width: 640px) and (max-width: 1023px), (min-width: 640px) and (max-width: 1366px) and (hover: none) and (pointer: coarse)'

export type ScreenViewport = 'phone' | 'tablet' | null

export function currentViewport(): ScreenViewport {
  try {
    if (typeof window === 'undefined' || !window.matchMedia) return null
    if (window.matchMedia(PHONE_QUERY).matches) return 'phone'
    return window.matchMedia(TABLET_QUERY).matches ? 'tablet' : null
  } catch {
    return null
  }
}
