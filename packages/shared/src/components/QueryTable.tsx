import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Download,
  Search
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { evaluateNumeric } from '../lib/expression'
import { formatFieldNumber } from '../lib/number-format'

// Generic tabular renderer for custom-query rows (widget slots + page builder).
// Config-driven: column labels/formats, computed formula columns, optional
// client-side group_by aggregation (numeric columns summed per group), and a
// totals footer. Formulas are sanitized arithmetic over {{col}} refs.

/** A dark-mode reading of a light-mode accent when the config names only one
 *  color: mixed toward white so a saturated light-theme hex (#4f46e5) does not
 *  sink into a dark surface. Configs may still pin an explicit *_dark. */
export function darkVariant(color: string): string {
  return `color-mix(in srgb, ${color} 55%, white)`
}

/** Named colour roles a column / stat may use instead of a hex. `accent`,
 *  `ink` and `muted` read the HOST's theme tokens (so a host's own brand
 *  colour and the admin's cyan both look native); the semantic roles carry their own
 *  light / dark pair. A hex still works and gets `darkVariant` for dark. */
export const COLOR_ROLES: Record<string, [light: string, dark: string]> = {
  // Brand ink for TEXT: the raw brand (cyan on white ≈ 1.6:1) is a fill
  // colour, not a text colour — mix toward black in light mode, raw in dark.
  accent: ['color-mix(in srgb, rgb(var(--nvr-cyan-rgb)) 56%, black)', 'rgb(var(--nvr-cyan-rgb))'],
  ink: ['hsl(var(--foreground))', 'hsl(var(--foreground))'],
  muted: ['hsl(var(--muted-foreground))', 'hsl(var(--muted-foreground))'],
  // Semantic hues ride CSS vars (--nvr-role-<name>[-dark]) so a host theme
  // can re-point them; the fallbacks are deliberately DESATURATED in dark —
  // neon green / lavender on charcoal read as foreign (reported 2026-09-13).
  positive: ['var(--nvr-role-positive, #15803d)', 'var(--nvr-role-positive-dark, #9fbf8a)'],
  negative: ['var(--nvr-role-negative, #dc2626)', 'var(--nvr-role-negative-dark, #e08383)'],
  warning: ['var(--nvr-role-warning, #b45309)', 'var(--nvr-role-warning-dark, #d4936a)'],
  info: ['var(--nvr-role-info, #4f46e5)', 'var(--nvr-role-info-dark, #8fa6c9)']
}

/** Resolve a configured colour (role name or hex) to a [light, dark] pair. */
export function colorPair(color: string, dark?: string): [string, string] {
  const role = COLOR_ROLES[color.trim().toLowerCase()]
  if (role) return [role[0], dark ? (COLOR_ROLES[dark]?.[1] ?? dark) : role[1]]
  return [color, dark ? (COLOR_ROLES[dark]?.[1] ?? dark) : darkVariant(color)]
}

/** Empty and zero cells read muted no matter what colour the column carries —
 *  a column of indigo dashes or green $0s is noise, not data. */
const ZERO_TEXT = /^[-+−]?\$?0(?:\.0+)?%?$/
const dashed = (v: string): ReactNode =>
  v === '—' ? (
    <span className='text-slate-300 dark:text-slate-600'>—</span>
  ) : ZERO_TEXT.test(v) ? (
    <span className='text-slate-500 dark:text-slate-400'>{v}</span>
  ) : (
    v
  )

export interface QueryTableColumn {
  /** Row key. Omit for pure formula columns. */
  field?: string
  label?: string
  format?: 'currency' | 'number' | 'percent' | 'text'
  /** Arithmetic over {{col}} refs, e.g. '{{carAmount}} - {{allocated}}' or
   *  '{{allocated}} / {{carAmount}} * 100'. Evaluated per row (and over the
   *  totals row for the footer). */
  formula?: string
  /** Include in the totals footer (plain fields sum; formula columns re-run
   *  the formula over the summed values — weighted, not averaged). */
  sum?: boolean
  /** 'progress' renders the value with a bar underneath, filled to
   *  value / progress_max (spend-vs-budget style). Over 100% turns red. */
  display?: 'progress'
  /** Denominator for display 'progress': a row field name or a {{col}} formula. */
  progress_max?: string
  /** Column group label. When any column has one, the header renders two
   *  rows — group cells spanning their children ('Jan' over Fcst/Act) — and
   *  alternating groups get a faint band so wide grids stay scannable. */
  group?: string
  /** Cell text color (any CSS color) — e.g. forecast/actual column tinting.
   *  color_dark overrides in dark mode (defaults to color). Either may be a
   *  role name — accent | ink | muted | positive | negative | warning | info —
   *  instead of a hex; roles follow the host theme (see COLOR_ROLES). */
  color?: string
  color_dark?: string
  /** Colour (role or hex) used instead of `color` when the cell's value is
   *  negative — a Remaining Budget column reads green until it goes red. */
  color_negative?: string
  /** Second field rendered as a stacked line under the main value in the SAME
   *  cell (e.g. month cells: Fcst over Act — halves the column count). Toggles
   *  hide individual lines; the column collapses when both lines hide. */
  stack?: string
  stack_color?: string
  stack_color_dark?: string
  /** Sparkline column (#248): mini trend from these row fields, in order
   *  (e.g. the twelve month columns). Renders instead of a value. */
  sparkline_fields?: string[]
  /** Percent-of-total (#249): append this row's share of the column sum. */
  percent_of_total?: boolean
  /** What a cell with NO value shows ('—' by default). '' leaves it blank —
   *  with zero_dash on, a dash then means zero and a blank means no figure. */
  empty_label?: string
  /** Draw the value as a link: it opens what a row click opens. Ignored on a table
   *  whose rows open nothing. */
  link?: boolean
  /** Cap a long text column (px); the full text shows on hover. */
  max_width?: number
  /** Totals footer: when NO row holds a number in this column, the total is
   *  "no figure" (—), not 0. Default on for currency columns — a column of
   *  missing CAPEX targets totalled "$0" beside rows that said "—" (army 5
   *  b04-N-1). false keeps the 0. */
  null_when_empty?: boolean
}

export interface QueryTableConfig {
  columns?: QueryTableColumn[]
  /** Group rows by this field, summing every numeric column per group. */
  group_by?: string
  /** Render the totals footer row. */
  totals?: boolean
  /** Collapsible section rows: one header row per distinct value of this
   *  field (per-column sums on the header), child rows listed under it.
   *  Unlike group_by (which REPLACES rows with aggregates), children stay. */
  tree_group_by?: string
  /** Sections start collapsed (default false = expanded). */
  tree_collapsed?: boolean
  /** SECOND tree level inside each section, derived by splitting `field` on
   *  its LAST `separator` (default ' - '): left side = collapsible summed
   *  sub-section (category), right side = the leaf's label (Labor/Materials).
   *  Rows without the separator stay directly under the section. */
  tree_sub_split?: { field: string; separator?: string }
  /** Sub-sections start collapsed (default true). */
  tree_sub_collapsed?: boolean
  /** Leaf rows strip a leading '<section name> - ' from the first column —
   *  de-duplicates labels when the section field is the label's prefix. */
  tree_strip_section_prefix?: boolean
  /** Per-row numeric format override: name of a row field holding
   *  'currency' | 'number' — lets unit-count rows sit alongside dollar rows
   *  (forecasting-style grids). Falls back to the column format. */
  row_format_field?: string
  /** Pin the first column and the header row while the grid scrolls — wide
   *  month grids keep their row labels in view. */
  sticky?: boolean
  /** Render zeroes as an em dash — de-noises mostly-empty month grids. */
  zero_dash?: boolean
  /** Header clicks sort the rows (asc → desc → data order). Flat tables only:
   *  ignored with tree_group_by. Off by default. */
  sortable?: boolean
  /** A search box above the table — shows the rows whose text (any column,
   *  raw or formatted) contains what was typed. Off by default. */
  search?: boolean
  /** A CSV button above the table: the rows and columns as shown (search,
   *  sort and hidden rows applied). Off by default. */
  export_csv?: boolean | { filename?: string }
  /** A "Hide empty rows" pill: hides rows whose `fields` are all blank or 0.
   *  Off by default; `default_on` starts with the rows hidden. */
  hide_empty?: { fields: string[]; label?: string; default_on?: boolean }
  /** Column show/hide toggle pills above the table (e.g. Actuals / Forecasts /
   *  Calendar Year). A toggle turned OFF hides columns matched by exact
   *  `fields` or a field-name `suffix` — unless `hide_when_on` inverts it
   *  (Calendar Year ON hides the Prior/Carryover columns). */
  toggles?: Array<{
    label: string
    fields?: string[]
    suffix?: string
    default_on?: boolean
    hide_when_on?: boolean
  }>
  /** Tint every column of this group (header + cells + totals). The sentinel
   *  '$current_month' resolves to the current month's short label (Jan…Dec).
   *  Pair with highlight_year_param so it only applies on the current year. */
  highlight_group?: string
  /** Widget-layer guard: name of the effective param holding the selected
   *  year — highlight_group is dropped unless it equals the current year. */
  highlight_year_param?: string
  /** Tiny colored line-name legend under stacked-column headers, e.g.
   *  ['Fcst', 'Act']. */
  stack_legend?: [string, string]
  /** Pivot long rows into month columns BEFORE rendering. Rows sharing the
   *  same key fields merge into one row with Jan…Dec (+ optional
   *  prior/later-year buckets and a total) from `value_field`, driven by a
   *  'yyyy-MM' `date_field` and the `year` param/prop. */
  pivot?: {
    date_field: string
    value_field: string
    /** Fields that identify a row (everything else is dropped). */
    key_fields: string[]
    /** Which year's months to expand; other years fold into per-year columns.
     *  Resolved from the widget's effective params when `year_param` set. */
    year?: number
    year_param?: string
    /** Add a Total column summing every pivoted cell. */
    total?: boolean
    /** Render a Months/Quarters toggle above the table (quarterly view).
     *  Quarter columns sum their three months — same drill/total math. */
    quarter_toggle?: boolean
    /** Colour role/hex for the generated period + year columns, an optional
     *  below-zero flip, and a separate colour for the Total column. */
    color?: string
    color_negative?: string
    total_color?: string
    /** A year selector above the table listing every year the rows hold
     *  (plus the starting year). Starts on `year_param` / `year` / the
     *  current year; the choice is view state. */
    year_picker?: boolean
    /** Sum the years before / after the shown year into ONE "Prior years"
     *  column before the first period and ONE "Later years" column after the
     *  last, instead of one column per other year. Labels are configurable. */
    before_after?: boolean | { before_label?: string; after_label?: string }
    /** 'year+all' adds a total of the shown year beside the all-years total
     *  (default 'all' = the all-years total only). */
    totals?: 'all' | 'year+all'
    /** Label of the shown year's total; `{year}` reads the year (default "{year} total"). */
    year_total_label?: string
    /** Label of the all-years total column (default "Total"). */
    total_label?: string
    /** Clicking an amount opens a tray listing what makes it up. The host
     *  (PageRenderer) runs `query_slug` with `params`, where `$cell.period`
     *  is the clicked column's period (see PivotCellClick) and
     *  `$cell.<key_field>` the row's key value; `$param.` / `$row.` /
     *  `$filters.` tokens work as in a sheet. A key the cell's rows do not
     *  share is left out (the cell covers every value of it). Without it,
     *  clicks keep their old meaning (a section row toggles). */
    cell_drill?: PivotCellDrill
  }
  /** Section order for tree_group_by: names listed here come first, in this
   *  order; any other section follows alphabetically. */
  tree_section_order?: string[]
}

/** What a pivot amount click opens (see `pivot.cell_drill`). */
export interface PivotCellDrill {
  query_slug: string
  params?: Record<string, unknown>
  /** Tray title; `{{cell.row}}`, `{{cell.column}}`, `{{cell.period_label}}`,
   *  `{{cell.value}}` and `{{<key_field>}}` tokens (default "{{cell.row}} · {{cell.period_label}}"). */
  title?: string
  /** One quiet line above the tray's table, same tokens as the title. */
  note?: string
  /** Tray width (px number or CSS length; default 640). */
  width?: number | string
  table?: QueryTableConfig
  row_click?: Record<string, unknown>
  empty_label?: string
}

/** One amount click. `period` grammar: 'yyyy-MM' (a month), 'yyyy-Qn' (a
 *  quarter), 'year:yyyy', 'before:yyyy' (every earlier year), 'after:yyyy'
 *  (every later year), 'undated', 'all'. */
export interface PivotCellClick {
  period: string
  periodLabel: string
  columnLabel: string
  rowLabel: string
  /** Key-field values every row of the cell shares. */
  keys: Record<string, unknown>
  value: unknown
  /** The leaf row clicked (null for section and totals cells). */
  row: Record<string, unknown> | null
}

const MONTH_KEYS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec'
]
const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec'
]

/** The spend-date key the spend procedures give rows with no usable date. */
export const UNDATED_KEY = 'Undated'

/** Pivot long (key…, 'yyyy-MM', value) rows into one row per key tuple with
 *  month columns for `year`, one folded column per other year (or Prior /
 *  Later years with `before_after`), and totals. `periods` names each
 *  generated column's period (PivotCellClick grammar) for amount drills;
 *  `years` lists every year a dated row falls in. */
export function pivotQueryRows(
  rows: Array<Record<string, unknown>>,
  pivot: NonNullable<QueryTableConfig['pivot']>,
  resolvedYear: number,
  granularity: 'month' | 'quarter' = 'month'
): {
  rows: Array<Record<string, unknown>>
  columns: QueryTableColumn[]
  periods: Record<string, { period: string; label: string }>
  years: number[]
} {
  const byKey = new Map<string, Record<string, unknown>>()
  const otherYears = new Set<string>()
  const seenYears = new Set<number>()
  const beforeAfter = !!pivot.before_after
  const yearAndAll = pivot.totals === 'year+all'
  let hasUndated = false
  for (const r of rows) {
    const key = pivot.key_fields.map((f) => String(r[f] ?? '')).join('|')
    let out = byKey.get(key)
    if (!out) {
      out = {}
      for (const f of pivot.key_fields) out[f] = r[f]
      byKey.set(key, out)
    }
    const date = String(r[pivot.date_field] ?? '')
    const m = /^(\d{4})-(\d{2})/.exec(date)
    if (!m) {
      // Spend the procedures bucket 'Undated' (other spend with no year) gets
      // its own column and counts in the total — it used to drop out of the
      // grid entirely (army 5 b05-N6). Any other non-date key still skips.
      if (date !== UNDATED_KEY) continue
      const v = Number(r[pivot.value_field]) || 0
      hasUndated = true
      out.undated = (Number(out.undated) || 0) + v
      if (pivot.total !== false) out.total = (Number(out.total) || 0) + v
      continue
    }
    const val = Number(r[pivot.value_field]) || 0
    const rowYear = Number(m[1])
    seenYears.add(rowYear)
    if (rowYear === resolvedYear) {
      const monthIdx = Number(m[2]) - 1
      const valid = monthIdx >= 0 && monthIdx < 12
      const mk = !valid
        ? undefined
        : granularity === 'quarter'
          ? `q${Math.floor(monthIdx / 3) + 1}`
          : MONTH_KEYS[monthIdx]
      if (mk) out[mk] = (Number(out[mk]) || 0) + val
      if (yearAndAll && valid) out.year_total = (Number(out.year_total) || 0) + val
    } else if (beforeAfter) {
      const k = rowYear < resolvedYear ? 'prior' : 'later'
      out[k] = (Number(out[k]) || 0) + val
    } else {
      otherYears.add(m[1])
      out[`y${m[1]}`] = (Number(out[`y${m[1]}`]) || 0) + val
    }
    if (pivot.total !== false) out.total = (Number(out.total) || 0) + val
  }
  const yearsBefore = [...otherYears].filter((y) => Number(y) < resolvedYear).sort()
  const yearsAfter = [...otherYears].filter((y) => Number(y) > resolvedYear).sort()
  const ba = typeof pivot.before_after === 'object' ? pivot.before_after : {}
  const periodCols: QueryTableColumn[] =
    granularity === 'quarter'
      ? [1, 2, 3, 4].map((q) => ({
          field: `q${q}`,
          label: `Q${q}`,
          format: 'currency' as const,
          sum: true
        }))
      : MONTH_KEYS.map((mk, i) => ({
          field: mk,
          label: MONTH_LABELS[i],
          format: 'currency' as const,
          sum: true
        }))
  const tint = pivot.color ? { color: pivot.color, color_negative: pivot.color_negative } : {}
  const money = (field: string, label: string): QueryTableColumn => ({
    field,
    label,
    format: 'currency' as const,
    sum: true,
    ...tint
  })
  const totalTint = pivot.total_color
    ? { color: pivot.total_color, color_negative: pivot.color_negative }
    : tint
  const yearTotalLabel = (pivot.year_total_label ?? '{year} total').replace(
    /\{year\}/g,
    String(resolvedYear)
  )
  const columns: QueryTableColumn[] = [
    ...(beforeAfter
      ? [money('prior', ba.before_label ?? 'Prior years')]
      : yearsBefore.map((y) => money(`y${y}`, y))),
    ...periodCols.map((c) => ({ ...c, ...tint })),
    ...(beforeAfter
      ? [money('later', ba.after_label ?? 'Later years')]
      : yearsAfter.map((y) => money(`y${y}`, y))),
    ...(hasUndated ? [money('undated', 'Undated')] : []),
    ...(yearAndAll ? [{ ...money('year_total', yearTotalLabel), ...totalTint }] : []),
    ...(pivot.total !== false
      ? [{ ...money('total', pivot.total_label ?? 'Total'), ...totalTint }]
      : [])
  ]
  // What each generated column covers, for amount drills (PivotCellClick).
  const Y = String(resolvedYear)
  const periods: Record<string, { period: string; label: string }> = {
    prior: { period: `before:${Y}`, label: `Before ${Y}` },
    later: { period: `after:${Y}`, label: `After ${Y}` },
    undated: { period: 'undated', label: 'Undated' },
    year_total: { period: `year:${Y}`, label: Y },
    total: { period: 'all', label: 'All years' }
  }
  MONTH_KEYS.forEach((mk, i) => {
    periods[mk] = {
      period: `${Y}-${String(i + 1).padStart(2, '0')}`,
      label: `${MONTH_LABELS[i]} ${Y}`
    }
  })
  for (const q of [1, 2, 3, 4]) periods[`q${q}`] = { period: `${Y}-Q${q}`, label: `Q${q} ${Y}` }
  for (const y of otherYears) periods[`y${y}`] = { period: `year:${y}`, label: y }
  return {
    rows: [...byKey.values()],
    columns,
    periods,
    years: [...seenYears].sort((a, b) => a - b)
  }
}

/** A cell value that counts as a number in a total (null / '' never do —
 *  Number(null) is 0). */
const isNumericValue = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))

/**
 * The totals footer's values: every column's field (and stack) summed over the
 * rows. A column no row holds a number in totals to null when it is money (or
 * opts in with `null_when_empty`), so the footer says "—" like its rows; a
 * formula over it (`{{carAmount}} * 100 / {{budget}}`) then reads no figure too.
 */
export function queryTableTotals(
  rows: Array<Record<string, unknown>>,
  columns: QueryTableColumn[]
): Record<string, unknown> {
  const t: Record<string, unknown> = {}
  const sum = (f: string, nullWhenEmpty: boolean) => {
    let any = false
    let acc = 0
    for (const r of rows) {
      if (!isNumericValue(r[f])) continue
      any = true
      acc += Number(r[f])
    }
    // A field shared by two columns stays a number if either keeps its 0.
    t[f] = any || !nullWhenEmpty || t[f] === 0 ? acc : null
  }
  for (const c of columns) {
    const nullWhenEmpty = c.null_when_empty ?? c.format === 'currency'
    if (c.field) sum(c.field, nullWhenEmpty)
    if (c.stack) sum(c.stack, nullWhenEmpty)
  }
  return t
}

/**
 * Column formulas delegate to the shared expression engine (lib/expression.ts).
 *
 * This file used to carry its own recursive-descent arithmetic parser, one of
 * five separate dialects in the codebase. Worse, it still substituted token
 * VALUES into the expression string before parsing, so a value that was not a
 * bare number could change the expression's shape rather than just its inputs.
 * `missing: 'zero'` keeps the behaviour every configured report formula relies
 * on — a column with no value in a row still reads as 0.
 */
function evalRowFormula(formula: string, row: Record<string, unknown>): number | null {
  return evaluateNumeric(formula, row)
}

function fmt(v: unknown, format?: QueryTableColumn['format'], key?: string): string {
  if (v === null || v === undefined || v === '') return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return String(v)
  switch (format) {
    case 'currency': {
      // numeral-style '$0,0[.]00': whole dollars stay whole, cents show as a
      // full pair (never '$128,308.6').
      const whole = Number.isInteger(n)
      return n.toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: whole ? 0 : 2,
        maximumFractionDigits: 2
      })
    }
    case 'percent':
      return `${n.toLocaleString('en-US', { maximumFractionDigits: 1 })}%`
    case 'number':
      return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
    default:
      // No format: a number column reads grouped; ids / PO numbers / years (by the
      // column's key) and text as sent (lib/number-kind.ts).
      if (!format && typeof v === 'number') return formatFieldNumber(v, { field: key }) || String(v)
      return String(v)
  }
}

function titleize(s: string): string {
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

export function QueryTable({
  rows,
  config,
  onRowClick,
  pivotYear,
  rowActions,
  emptyLabel,
  emptyText,
  onCellClick
}: {
  rows: Array<Record<string, unknown>>
  config?: QueryTableConfig
  /** Pivot amount clicks (`pivot.cell_drill`): a month / year / total cell
   *  whose rows can be named exactly. Section rows then toggle from their
   *  label only. */
  onCellClick?: (cell: PivotCellClick) => void
  /** Makes rows clickable (hover highlight); receives the (post-grouping) row. */
  onRowClick?: (row: Record<string, unknown>) => void
  /** Resolved pivot year (from the widget's params) — overrides config.pivot.year. */
  pivotYear?: number
  /** Names the empty state ("No deployments yet") instead of a bare "No data". */
  emptyLabel?: string
  /** The whole empty-state sentence, rendered as written (beats emptyLabel). */
  emptyText?: string
  /** Trailing action buttons per row. On the totals row `row` is null and
   *  `visibleRows` carries the rows the total adds up (after search,
   *  hide-empty and grouping), so a drill covers exactly what is on screen. */
  rowActions?: Array<{
    label: string
    onClick: (
      row: Record<string, unknown> | null,
      visibleRows?: Array<Record<string, unknown>>
    ) => void
  }>
}) {
  // Sections whose open/closed state the user flipped away from the default.
  const [toggled, setToggled] = useState<Set<string>>(() => new Set())
  const [granularity, setGranularity] = useState<'month' | 'quarter'>('month')
  // pivot.year_picker: the year the person picked (null = the starting year).
  const [pickedYear, setPickedYear] = useState<number | null>(null)
  const startYear = pivotYear ?? config?.pivot?.year ?? new Date().getFullYear()
  // A new starting year from the host (a page filter changed) wins again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on startYear only
  useEffect(() => setPickedYear(null), [startYear])
  // sortable / search / hide_empty (army4 a04-4, a12-7): view state only.
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null)
  const [query, setQuery] = useState('')
  const [hideEmpty, setHideEmpty] = useState(!!config?.hide_empty?.default_on)
  // Column-visibility toggles the user turned OFF (default_on: false starts off).
  const [togglesOff, setTogglesOff] = useState<Set<string>>(
    () => new Set((config?.toggles ?? []).filter((t) => t.default_on === false).map((t) => t.label))
  )
  // Horizontal overflow of the table scroller: `overflows` widens the pinned
  // actions column's edge, `canScrollRight` shows the right-edge fade cue, and
  // `cueInset` keeps the cue clear of the pinned actions column and scrollbars.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const [scrollState, setScrollState] = useState({
    overflows: false,
    canScrollRight: false,
    cueInset: { right: 0, bottom: 0 }
  })
  useEffect(() => {
    if (!scrollEl) return
    const measure = () => {
      const overflows = scrollEl.scrollWidth > scrollEl.clientWidth + 1
      const canScrollRight = scrollEl.scrollWidth > scrollEl.clientWidth + scrollEl.scrollLeft + 1
      const actions = scrollEl.querySelector<HTMLElement>('[data-qt-actions-head]')
      const pinned = config?.sticky && actions ? actions.offsetWidth : 0
      const right = scrollEl.offsetWidth - scrollEl.clientWidth + pinned
      const bottom = scrollEl.offsetHeight - scrollEl.clientHeight
      setScrollState((p) =>
        p.overflows === overflows &&
        p.canScrollRight === canScrollRight &&
        p.cueInset.right === right &&
        p.cueInset.bottom === bottom
          ? p
          : { overflows, canScrollRight, cueInset: { right, bottom } }
      )
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(scrollEl)
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild)
    scrollEl.addEventListener('scroll', measure, { passive: true })
    return () => {
      ro.disconnect()
      scrollEl.removeEventListener('scroll', measure)
    }
  }, [scrollEl, config?.sticky])
  if (!rows || rows.length === 0) {
    return (
      <p className='px-1 py-2 text-[12px] italic text-slate-400'>
        {emptyText || (emptyLabel ? `No ${emptyLabel.toLowerCase()} yet` : 'No data')}
      </p>
    )
  }

  // Pivot long month rows into columns when configured.
  let pivotCols: QueryTableColumn[] | null = null
  let pivotPeriods: Record<string, { period: string; label: string }> = {}
  let pivotYearList: number[] = []
  const shownYear = pickedYear ?? startYear
  if (config?.pivot) {
    const res = pivotQueryRows(rows, config.pivot, shownYear, granularity)
    rows = res.rows
    pivotCols = res.columns
    pivotPeriods = res.periods
    pivotYearList = [...new Set([...res.years, startYear, shownYear])].sort((a, b) => a - b)
  }
  // Every pivoted row (before search / hide-empty): an amount drill is offered
  // only when the cell's shared keys name exactly the rows it adds up.
  const pivotedRows = rows
  const pivotKeyFields = config?.pivot?.key_fields ?? []
  const drillOn = !!onCellClick && !!pivotCols && !config?.group_by
  const drillFields = new Set(drillOn ? (pivotCols ?? []).map((c) => c.field as string) : [])
  const drillTarget = (covered: Array<Record<string, unknown>>): Record<string, unknown> | null => {
    if (!covered.length) return null
    const keys: Record<string, unknown> = {}
    for (const f of pivotKeyFields) {
      const first = String(covered[0][f] ?? '')
      if (covered.every((r) => String(r[f] ?? '') === first)) keys[f] = covered[0][f]
    }
    const matching = pivotedRows.filter((r) =>
      Object.entries(keys).every(([f, v]) => String(r[f] ?? '') === String(v ?? ''))
    ).length
    return matching === covered.length ? keys : null
  }

  // Group + sum numeric columns when configured.
  let effective = rows
  if (config?.group_by) {
    const key = config.group_by
    const groups = new Map<string, Record<string, unknown>>()
    for (const row of rows) {
      const k = String(row[key] ?? '—')
      const agg = groups.get(k)
      if (!agg) {
        groups.set(k, { ...row, [key]: k })
        continue
      }
      for (const [f, v] of Object.entries(row)) {
        if (f === key) continue
        const n = Number(v)
        if (Number.isFinite(n) && typeof v !== 'boolean') {
          agg[f] = (Number(agg[f]) || 0) + n
        }
      }
    }
    effective = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v)
  }

  const allColumns: QueryTableColumn[] = pivotCols
    ? [
        // Key columns first (configured, else the pivot's key fields), then
        // the generated year/month/total columns.
        ...(config?.columns?.length
          ? config.columns
          : (config?.pivot?.key_fields ?? []).map((f) => ({ field: f }))),
        ...pivotCols
      ]
    : config?.columns && config.columns.length > 0
      ? config.columns
      : Object.keys(effective[0]).map((f) => ({ field: f }))

  // Apply column-visibility toggles: matched FIELDS hide everywhere (headers,
  // cells, totals, tree sums). A stacked column loses just the matched line
  // and only collapses when both of its lines are hidden.
  const hiddenFields = new Set<string>()
  {
    const names: string[] = []
    for (const c of allColumns) {
      if (c.field) names.push(c.field)
      if (c.stack) names.push(c.stack)
    }
    for (const t of config?.toggles ?? []) {
      const isOn = !togglesOff.has(t.label)
      const hiding = t.hide_when_on ? isOn : !isOn
      if (!hiding) continue
      for (const f of names) {
        if (t.fields?.includes(f) || (t.suffix && f.endsWith(t.suffix))) hiddenFields.add(f)
      }
    }
  }
  const columns = allColumns.filter((c) => {
    if (!c.field) return true
    const topHidden = hiddenFields.has(c.field)
    const stackHidden = c.stack ? hiddenFields.has(c.stack) : true
    return !(topHidden && stackHidden)
  })
  const showTop = (c: QueryTableColumn) => !!c.field && !hiddenFields.has(c.field)
  const showStack = (c: QueryTableColumn) => !!c.stack && !hiddenFields.has(c.stack)

  // Group highlight (e.g. the current-month column): tint + top accent on the
  // matched group's header and cells.
  const MONTH_SHORT = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec'
  ]
  const highlightGroup =
    config?.highlight_group === '$current_month'
      ? MONTH_SHORT[new Date().getMonth()]
      : (config?.highlight_group ?? null)
  // Match by group, or by label for ungrouped stacked columns (single-row
  // header month grids).
  const isHighlighted = (c: QueryTableColumn) =>
    !!highlightGroup && (c.group === highlightGroup || (!c.group && c.label === highlightGroup))
  const hlCls = (c: QueryTableColumn) =>
    isHighlighted(c) ? 'bg-[#6366f10f] dark:bg-[#a5b4fc12]' : ''

  // Per-column cell color (e.g. forecast indigo / actual emerald). Runtime hex
  // rides CSS vars so the dark override stays a static Tailwind class.
  const colorStyle = (c: QueryTableColumn, value?: unknown): Record<string, string> | undefined => {
    if (!c.color) return undefined
    const neg = c.color_negative && typeof value === 'number' && value < 0
    const [l, d] = neg ? colorPair(c.color_negative as string) : colorPair(c.color, c.color_dark)
    return { '--qtc': l, '--qtcd': d } as unknown as Record<string, string>
  }
  const colorCls = (c: QueryTableColumn, fallback: string) =>
    c.color ? 'text-[color:var(--qtc)] dark:text-[color:var(--qtcd)]' : fallback

  const stackStyle = (c: QueryTableColumn): Record<string, string> | undefined => {
    if (!c.stack_color) return undefined
    const [l, d] = colorPair(c.stack_color, c.stack_color_dark)
    return { '--qts': l, '--qtsd': d } as unknown as Record<string, string>
  }

  const cellValue = (row: Record<string, unknown>, c: QueryTableColumn): unknown =>
    c.formula ? evalRowFormula(c.formula, row) : c.field ? row[c.field] : null

  // Percent-of-total (#249): per-column sums. Plain code, not a hook: this
  // runs after the empty-rows early return, and the table now stays mounted
  // while its query refetches (L13), so rows → none → rows must not change
  // the hook count.
  const colTotals = new Map<string, number>()
  for (const c of config?.columns ?? []) {
    if (!c.percent_of_total || !c.field) continue
    colTotals.set(
      c.field,
      rows.reduce((a, r) => a + (Number(r[c.field as string]) || 0), 0)
    )
  }

  const progressCell = (row: Record<string, unknown>, c: QueryTableColumn) => {
    const value = Number(cellValue(row, c))
    const max = c.progress_max
      ? c.progress_max.includes('{{')
        ? evalRowFormula(c.progress_max, row)
        : Number(row[c.progress_max])
      : null
    const pct =
      max && Number.isFinite(max) && max > 0 && Number.isFinite(value) ? (value / max) * 100 : null
    // Single-line: value, thin bar, pct — a stacked bar doubles the row height
    // and made every row ~48px (the "tall table" complaint on budget pages).
    return (
      <div
        className='flex min-w-[130px] items-center justify-end gap-1.5'
        title={
          pct === null
            ? undefined
            : `${pct.toLocaleString('en-US', { maximumFractionDigits: 1 })}% of ${fmt(max, c.format)}`
        }
      >
        {/* fmtCell, not fmt: zero_dash reaches progress cells too (a type with
            no CAR tagged read "$0" beside the "—" of its other columns). */}
        <span>{fmtCell(cellValue(row, c), c.format, c.field)}</span>
        <div className='h-1 w-10 shrink-0 overflow-hidden rounded-full bg-slate-100 dark:bg-muted'>
          <div
            className={`h-full rounded-full ${pct !== null && pct > 100 ? 'bg-red-500' : 'bg-nvr-cyan'}`}
            style={{ width: `${pct === null ? 0 : Math.min(pct, 100)}%` }}
          />
        </div>
        <span className='w-9 shrink-0 text-right text-[10px] tabular-nums text-slate-400'>
          {pct === null ? '—' : `${pct.toLocaleString('en-US', { maximumFractionDigits: 0 })}%`}
        </span>
      </div>
    )
  }

  // hide_empty / search / sort — before the totals, so the footer adds up
  // the rows on screen.
  const hideEmptyFields = config?.hide_empty?.fields ?? []
  if (hideEmptyFields.length > 0 && hideEmpty) {
    effective = effective.filter((r) =>
      hideEmptyFields.some((f) => {
        const v = r[f]
        return v != null && v !== '' && Number(v) !== 0
      })
    )
  }
  const q = config?.search ? query.trim().toLowerCase() : ''
  if (q) {
    effective = effective.filter((r) =>
      columns.some((c) => {
        const v = cellValue(r, c)
        if (v == null || v === '') return false
        return (
          String(v).toLowerCase().includes(q) || fmt(v, c.format, c.field).toLowerCase().includes(q)
        )
      })
    )
  }
  const canSort = !!config?.sortable && !config?.tree_group_by
  const sortKey = (c: QueryTableColumn, i: number) => c.field ?? c.label ?? String(i)
  if (canSort && sort) {
    const idx = columns.findIndex((c, i) => sortKey(c, i) === sort.key)
    const col = idx >= 0 ? columns[idx] : null
    if (col) {
      effective = [...effective].sort((a, b) =>
        sortCompare(cellValue(a, col), cellValue(b, col), sort.dir)
      )
    }
  }
  const nextSort = (key: string) =>
    setSort((cur) =>
      !cur || cur.key !== key ? { key, dir: 1 } : cur.dir === 1 ? { key, dir: -1 } : null
    )

  // Totals: sum plain numeric columns, then run formulas over the sums.
  let totals: Record<string, unknown> | null = null
  if (config?.totals) totals = queryTableTotals(effective, columns)

  const isNumeric = (c: QueryTableColumn) => c.format && c.format !== 'text'

  const rowFormat = (row: Record<string, unknown>, c: QueryTableColumn) => {
    if (!config?.row_format_field || !isNumeric(c)) return c.format
    const f = row[config.row_format_field]
    return f === 'currency' || f === 'number' ? f : c.format
  }

  // Zero-dash: mostly-empty month grids read far better with — than $0.00.
  const fmtCell = (v: unknown, format?: QueryTableColumn['format'], key?: string): string =>
    config?.zero_dash && Number(v) === 0 ? '—' : fmt(v, format, key)

  /** Value-cell body: progress bar, stacked Fcst/Act pair, or plain value. */
  const cellBody = (src: Record<string, unknown>, c: QueryTableColumn): ReactNode => {
    if (c.sparkline_fields?.length) {
      // Sparkline column (#248): a 60×18 polyline over the named row fields.
      const vals = c.sparkline_fields.map((f) => Number(src[f]) || 0)
      const maxV = Math.max(...vals, 1)
      const minV = Math.min(...vals, 0)
      const span = Math.max(maxV - minV, 1)
      const pts = vals
        .map(
          (v, i) => `${(i / Math.max(vals.length - 1, 1)) * 60},${17 - ((v - minV) / span) * 15}`
        )
        .join(' ')
      return (
        <svg
          viewBox='0 0 60 18'
          className='inline-block h-[18px] w-[60px]'
          data-tip={vals.map((v) => fmt(v, c.format, c.field)).join(' · ')}
        >
          <polyline
            points={pts}
            fill='none'
            stroke='#00a5cc'
            strokeWidth='1.5'
            vectorEffect='non-scaling-stroke'
          />
        </svg>
      )
    }
    if (c.percent_of_total && c.field) {
      const v = Number(cellValue(src, c))
      const total = colTotals.get(c.field) ?? 0
      const share = total > 0 && Number.isFinite(v) ? (v / total) * 100 : null
      return (
        <span className='inline-flex items-baseline gap-1'>
          {fmtCell(cellValue(src, c), c.format, c.field)}
          {share != null && (
            <span className='text-[9.5px] text-slate-400'>
              {share.toLocaleString('en-US', { maximumFractionDigits: 1 })}%
            </span>
          )}
        </span>
      )
    }
    if (c.display === 'progress') return progressCell(src, c)
    if (c.stack) {
      return (
        <span className='inline-flex flex-col items-end leading-[15px]' style={stackStyle(c)}>
          {showTop(c) && (
            <span>{dashed(fmtCell(cellValue(src, c), rowFormat(src, c), c.field))}</span>
          )}
          {showStack(c) && (
            <span
              className={`text-[10.5px] ${c.stack_color ? 'text-[color:var(--qts)] dark:text-[color:var(--qtsd)]' : 'text-slate-400'}`}
            >
              {dashed(fmtCell(src[c.stack as string], rowFormat(src, c)))}
            </span>
          )}
        </span>
      )
    }
    const v = cellValue(src, c)
    if (c.empty_label !== undefined && (v === null || v === undefined || v === '')) {
      return c.empty_label ? (
        <span className='text-slate-500 dark:text-slate-400'>{c.empty_label}</span>
      ) : null
    }
    return dashed(fmtCell(v, rowFormat(src, c), c.field))
  }

  // Column-group banding: contiguous same-group runs alternate a faint tint so
  // 24-column month grids stay scannable. Ungrouped columns are never banded.
  const hasGroups = columns.some((c) => c.group)
  const bandIndex: number[] = []
  {
    let band = -1
    let prev: string | undefined
    for (const c of columns) {
      if (c.group && c.group !== prev) band++
      bandIndex.push(c.group ? band : -1)
      prev = c.group
    }
  }
  const bandCls = (j: number) =>
    hasGroups && bandIndex[j] >= 0 && bandIndex[j] % 2 === 1
      ? 'bg-slate-50/70 dark:bg-muted/20'
      : ''
  const sticky = !!config?.sticky
  // Right edge on the pinned column so half-scrolled cells don't merge into it.
  const STICKY_EDGE = 'border-r border-slate-200 dark:border-border'
  const stickyFirstCls = (j: number, bg: string) =>
    sticky && j === 0 ? `sticky left-0 z-[1] ${STICKY_EDGE} ${bg}` : ''
  /** Header cells: top-pinned; the first one pins both axes. The pinned
   *  column carries a faint tint so it reads as the row-label rail. */
  const stickyHeaderCls = (j: number) =>
    sticky
      ? j === 0
        ? `sticky left-0 top-0 z-[3] ${STICKY_EDGE} bg-slate-50 dark:bg-muted`
        : 'sticky top-0 z-[2] bg-white dark:bg-card'
      : ''
  /** Pinned-rail padding: the rail itself gets horizontal inset, and the
   *  column right after it stops sitting flush against the rail's border. */
  const afterRailPad = (j: number) => (sticky && (j === 0 || j === 1) ? 'pl-3' : '')
  /** Row-actions column pins to the right edge on sticky tables so the drill
   *  buttons stay reachable when the data columns overflow the card. The left
   *  edge only shows while the table actually scrolls sideways. */
  const ACTIONS_EDGE = scrollState.overflows ? 'border-l border-slate-200 dark:border-border' : ''
  const stickyActionsCls = (bg: string) =>
    sticky ? `sticky right-0 z-[2] ${ACTIONS_EDGE} ${bg}` : ''

  /** An amount that opens what makes it up (pivot.cell_drill): only pivot
   *  columns, only non-zero figures, only when the cell's rows can be named. */
  const drillCell = (
    c: QueryTableColumn,
    value: unknown,
    covered: Array<Record<string, unknown>>,
    rowLabel: string,
    leafRow: Record<string, unknown> | null,
    content: ReactNode
  ): ReactNode => {
    if (!drillOn || !c.field || !drillFields.has(c.field)) return content
    if (!isNumericValue(value) || Number(value) === 0) return content
    const p = pivotPeriods[c.field]
    if (!p) return content
    const keys = drillTarget(covered)
    if (!keys) return content
    const columnLabel = c.label ?? titleize(c.field)
    return (
      <button
        type='button'
        data-qt-cell-drill={c.field}
        aria-label={`What makes up ${fmt(value, c.format)} — ${rowLabel}, ${p.label}`}
        onClick={(e) => {
          e.stopPropagation()
          onCellClick?.({
            period: p.period,
            periodLabel: p.label,
            columnLabel,
            rowLabel,
            keys,
            value,
            row: leafRow
          })
        }}
        className='-mx-1 cursor-pointer rounded px-1 tabular-nums decoration-1 underline-offset-[3px] transition-colors hover:bg-nvr-cyan/10 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60'
      >
        {content}
      </button>
    )
  }

  /** Section label as its own expand button (drill mode: the amounts on the
   *  row open what makes them up, so only the label toggles). */
  const treeToggleLabel = (label: string, collapsed: boolean, onToggle: () => void) => (
    <button
      type='button'
      aria-expanded={!collapsed}
      data-qt-tree-label=''
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className='-ml-1 inline-flex max-w-full cursor-pointer items-center gap-1 rounded px-1 text-left hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:hover:text-slate-50'
    >
      <ChevronRight
        aria-hidden
        className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 dark:text-slate-500 ${collapsed ? '' : 'rotate-90'}`}
      />
      <span className='truncate'>{label}</span>
    </button>
  )

  const renderRow = (
    row: Record<string, unknown>,
    key: string,
    depth: number | boolean = 0,
    firstColOverride?: string
  ) => {
    const d = depth === true ? 1 : depth === false ? 0 : depth
    return (
      <tr
        key={key}
        onClick={onRowClick ? () => onRowClick(row) : undefined}
        // Depth-2 leaves (Labor/Materials under a category) get a faint wash so
        // the nesting reads at a glance: section > sub-section > leaf.
        className={`group/qtr border-b border-slate-100 dark:border-border/50 ${onRowClick ? 'cursor-pointer' : ''} ${
          d >= 2
            ? 'bg-sky-50/70 hover:bg-sky-100/60 dark:bg-sky-500/10 dark:hover:bg-sky-500/15'
            : 'hover:bg-slate-50 dark:hover:bg-muted/40'
        }`}
      >
        {columns.map((c, j) => (
          <td
            key={c.field ?? c.label ?? j}
            className={`whitespace-nowrap py-1.5 pr-3 ${c.max_width ? 'overflow-hidden text-ellipsis' : ''} ${afterRailPad(j)} ${colorCls(c, 'text-slate-700 dark:text-slate-200')} ${isNumeric(c) ? 'text-right tabular-nums' : ''} ${c.group ? 'min-w-[58px]' : ''} ${hlCls(c) || bandCls(j)} ${stickyFirstCls(j, 'bg-slate-50 group-hover/qtr:bg-slate-100 dark:bg-muted dark:group-hover/qtr:bg-muted')}`}
            style={{
              ...(d > 0 && j === 0 ? { paddingLeft: 2 + d * 16 } : {}),
              ...(c.max_width ? { maxWidth: c.max_width } : {}),
              ...(colorStyle(c, Number(cellValue(row, c))) ?? {})
            }}
            title={c.max_width ? String(cellValue(row, c) ?? '') : undefined}
          >
            {j === 0 && firstColOverride !== undefined
              ? firstColOverride
              : drillCell(
                  c,
                  cellValue(row, c),
                  [row],
                  String((columns[0] && cellValue(row, columns[0])) ?? ''),
                  row,
                  c.link && onRowClick && String(cellValue(row, c) ?? '') !== '' ? (
                    <button
                      type='button'
                      data-qt-link={c.field}
                      onClick={(e) => {
                        e.stopPropagation()
                        onRowClick(row)
                      }}
                      className='rounded font-medium text-sky-700 underline decoration-sky-700/40 underline-offset-[3px] hover:decoration-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:text-sky-300 dark:decoration-sky-300/40 dark:hover:decoration-sky-300'
                    >
                      {cellBody(row, c)}
                    </button>
                  ) : (
                    cellBody(row, c)
                  )
                )}
          </td>
        ))}
        {rowActions && (
          <td
            className={`py-1 pl-2 pr-3 text-right ${stickyActionsCls(
              d >= 2
                ? 'bg-[#f3f9fe] group-hover/qtr:bg-[#e7f3fd] dark:bg-card dark:group-hover/qtr:bg-muted'
                : 'bg-white group-hover/qtr:bg-slate-50 dark:bg-card dark:group-hover/qtr:bg-muted'
            )}`}
          >
            {/* flex-nowrap + nowrap buttons: wrapped action chips doubled every
              row's height when the actions column got squeezed. */}
            <span className='inline-flex flex-nowrap gap-1'>
              {rowActions.map((a) => (
                <button
                  key={a.label}
                  type='button'
                  onClick={(e) => {
                    e.stopPropagation()
                    a.onClick(row)
                  }}
                  className='whitespace-nowrap rounded border border-nvr-cyan/40 bg-nvr-cyan/10 px-1.5 py-0.5 text-[11px] text-slate-700 hover:brightness-105 dark:text-slate-200'
                >
                  {a.label}
                </button>
              ))}
            </span>
          </td>
        )}
      </tr>
    )
  }

  // Tree sections: header row per distinct tree_group_by value with column
  // sums, child rows underneath, collapse toggling per section.
  let body: ReactNode
  // Every section and sub-section key the tree renders, for Expand all /
  // Collapse all (Rob 2026-10-26: budget detail opens on its categories).
  const treeKeys: Array<{ key: string; startsCollapsed: boolean }> = []
  if (config?.tree_group_by) {
    const field = config.tree_group_by
    // Rows with an EMPTY section value render flat, in data order, above the
    // sections (e.g. summary rows that sit outside the expandable groups).
    const flatRows = effective.filter((row) => !String(row[field] ?? '').trim())
    const sections = new Map<string, Array<Record<string, unknown>>>()
    for (const row of effective) {
      const k = String(row[field] ?? '').trim()
      if (!k) continue
      const list = sections.get(k) ?? []
      list.push(row)
      sections.set(k, list)
    }
    const order = config.tree_section_order ?? []
    const rank = (n: string) => {
      const i = order.indexOf(n)
      return i < 0 ? order.length : i
    }
    const sectionRows = [...sections.entries()]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([name, children]) => {
        const isCollapsed = config.tree_collapsed ? !toggled.has(name) : toggled.has(name)
        treeKeys.push({ key: name, startsCollapsed: !!config.tree_collapsed })
        const sums: Record<string, unknown> = { [field]: name }
        const sumInto = (f: string) => {
          sums[f] = children.reduce((s, r) => {
            const n = Number(r[f])
            return Number.isFinite(n) ? s + n : s
          }, 0)
        }
        for (const c of columns) {
          if (c.field && c.field !== field) sumInto(c.field)
          if (c.stack) sumInto(c.stack)
        }
        const toggleSection = () =>
          setToggled((p) => {
            const n = new Set(p)
            if (n.has(name)) n.delete(name)
            else n.add(name)
            return n
          })
        return (
          <FragmentRows
            key={name}
            header={
              <tr
                className={`${drillOn ? '' : 'cursor-pointer '}border-b border-slate-200 bg-slate-100/80 dark:border-border dark:bg-muted`}
                onClick={drillOn ? undefined : toggleSection}
              >
                {columns.map((c, j) => (
                  <td
                    key={c.field ?? c.label ?? j}
                    className={`whitespace-nowrap py-1.5 pr-3 ${afterRailPad(j)} text-[11.5px] font-semibold ${colorCls(c, 'text-slate-600 dark:text-slate-300')} ${isNumeric(c) ? 'text-right tabular-nums' : ''} ${hlCls(c)} ${sticky && j === 0 ? `sticky left-0 z-[1] ${STICKY_EDGE} bg-slate-100 dark:bg-muted` : ''}`}
                    style={colorStyle(
                      c,
                      Number(c.formula ? evalRowFormula(c.formula, sums) : sums[c.field ?? ''])
                    )}
                  >
                    {j === 0
                      ? drillOn
                        ? treeToggleLabel(name, isCollapsed, toggleSection)
                        : `${isCollapsed ? '▸' : '▾'} ${name}`
                      : c.formula
                        ? fmtCell(evalRowFormula(c.formula, sums), c.format)
                        : c.field && c.field !== field && isNumeric(c)
                          ? drillCell(c, sums[c.field], children, name, null, cellBody(sums, c))
                          : ''}
                  </td>
                ))}
                {rowActions && <td className={stickyActionsCls('bg-slate-100 dark:bg-muted')} />}
              </tr>
            }
          >
            {!isCollapsed &&
              (() => {
                const split = config.tree_sub_split
                if (!split) {
                  return children.map((row, i) => {
                    let override: string | undefined
                    if (config.tree_strip_section_prefix && columns[0]?.field) {
                      const v = String(row[columns[0].field] ?? '')
                      if (v.startsWith(`${name} - `)) override = v.slice(name.length + 3)
                    }
                    return renderRow(row, `${name}-${i}`, 1, override)
                  })
                }
                // Nested level: split the field on its LAST separator —
                // 'Power Cable - Removal - Labor' → sub 'Power Cable - Removal',
                // leaf 'Labor'. Rows without the separator stay at depth 1.
                const sep = split.separator ?? ' - '
                const flatKids: Array<Record<string, unknown>> = []
                const subs = new Map<string, Array<Record<string, unknown>>>()
                for (const row of children) {
                  const v = String(row[split.field] ?? '')
                  const idx = v.lastIndexOf(sep)
                  if (idx <= 0) {
                    flatKids.push(row)
                    continue
                  }
                  const parent = v.slice(0, idx)
                  const list = subs.get(parent) ?? []
                  list.push(row)
                  subs.set(parent, list)
                }
                return [
                  ...flatKids.map((row, i) => renderRow(row, `${name}-flat-${i}`, 1)),
                  ...[...subs.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([sub, kids]) => {
                      const subKey = `s:${name}|${sub}`
                      treeKeys.push({
                        key: subKey,
                        startsCollapsed: config.tree_sub_collapsed ?? true
                      })
                      const subCollapsed =
                        (config.tree_sub_collapsed ?? true)
                          ? !toggled.has(subKey)
                          : toggled.has(subKey)
                      const subSums: Record<string, unknown> = {}
                      const subSum = (f: string) => {
                        subSums[f] = kids.reduce((s, r) => {
                          const n = Number(r[f])
                          return Number.isFinite(n) ? s + n : s
                        }, 0)
                      }
                      for (const c of columns) {
                        if (c.field && c.field !== field) subSum(c.field)
                        if (c.stack) subSum(c.stack)
                      }
                      const toggleSub = () =>
                        setToggled((p) => {
                          const n = new Set(p)
                          if (n.has(subKey)) n.delete(subKey)
                          else n.add(subKey)
                          return n
                        })
                      return (
                        <FragmentRows
                          key={subKey}
                          header={
                            <tr
                              className={`${drillOn ? '' : 'cursor-pointer '}border-b border-slate-200/80 bg-slate-100/70 dark:border-border/60 dark:bg-muted/50`}
                              onClick={drillOn ? undefined : toggleSub}
                            >
                              {columns.map((c, j) => (
                                <td
                                  key={c.field ?? c.label ?? j}
                                  className={`whitespace-nowrap py-1.5 pr-3 ${afterRailPad(j)} text-[11.5px] font-medium text-slate-600 dark:text-slate-300 ${isNumeric(c) ? 'text-right tabular-nums' : ''} ${sticky && j === 0 ? `sticky left-0 z-[1] ${STICKY_EDGE} bg-slate-100/80 dark:bg-muted` : ''}`}
                                  style={j === 0 ? { paddingLeft: 18 } : undefined}
                                >
                                  {j === 0
                                    ? drillOn
                                      ? treeToggleLabel(sub, subCollapsed, toggleSub)
                                      : `${subCollapsed ? '▸' : '▾'} ${sub}`
                                    : c.formula
                                      ? fmtCell(evalRowFormula(c.formula, subSums), c.format)
                                      : c.field && c.field !== field && isNumeric(c)
                                        ? drillCell(
                                            c,
                                            subSums[c.field],
                                            kids,
                                            sub,
                                            null,
                                            cellBody(subSums, c)
                                          )
                                        : ''}
                                </td>
                              ))}
                              {rowActions && (
                                <td className={stickyActionsCls('bg-slate-100 dark:bg-muted')} />
                              )}
                            </tr>
                          }
                        >
                          {!subCollapsed &&
                            kids.map((row, i) => {
                              const v = String(row[split.field] ?? '')
                              const leaf = v.slice(v.lastIndexOf(sep) + sep.length)
                              const override = columns[0]?.field === split.field ? leaf : undefined
                              return renderRow(row, `${subKey}-${i}`, 2, override)
                            })}
                        </FragmentRows>
                      )
                    })
                ]
              })()}
          </FragmentRows>
        )
      })
    body = [...flatRows.map((row, i) => renderRow(row, `flat-${i}`)), ...sectionRows]
  } else {
    body = effective.map((row, i) => renderRow(row, String(i)))
  }

  // A key is open when it starts open and was not flipped, or starts closed
  // and was. Expand all / Collapse all set every key's flip to match.
  const isOpen = (k: { key: string; startsCollapsed: boolean }) =>
    k.startsCollapsed ? toggled.has(k.key) : !toggled.has(k.key)
  const allOpen = treeKeys.length > 0 && treeKeys.every(isOpen)
  const setAll = (open: boolean) =>
    setToggled(
      new Set(
        treeKeys.filter((k) => (open ? k.startsCollapsed : !k.startsCollapsed)).map((k) => k.key)
      )
    )
  const treeToggle =
    treeKeys.length > 0 ? (
      <button
        type='button'
        data-query-tree-toggle={allOpen ? 'collapse' : 'expand'}
        onClick={() => setAll(!allOpen)}
        className='inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 px-2 text-[11.5px] font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-800 dark:border-border dark:text-slate-300 dark:hover:bg-muted dark:hover:text-slate-100'
      >
        {allOpen ? (
          <ChevronsDownUp className='h-3.5 w-3.5' aria-hidden />
        ) : (
          <ChevronsUpDown className='h-3.5 w-3.5' aria-hidden />
        )}
        {allOpen ? 'Collapse all' : 'Expand all'}
      </button>
    ) : null

  // pivot.year_picker: which year's months are broken out. Lists every year
  // the rows hold (and the starting year), oldest first.
  const yearPicker =
    config?.pivot?.year_picker && pivotYearList.length > 1 ? (
      <fieldset
        aria-label='Year shown by month'
        data-qt-year-picker=''
        className='m-0 flex min-w-0 max-w-full items-center gap-2 border-0 p-0'
      >
        <span className='shrink-0 text-[11.5px] font-medium text-slate-500 dark:text-slate-400'>
          Months of
        </span>
        <div className='inline-flex min-w-0 gap-0.5 overflow-x-auto rounded-md border border-slate-200 bg-slate-50 p-0.5 dark:border-border dark:bg-muted/40'>
          {pivotYearList.map((y) => {
            const on = y === shownYear
            return (
              <button
                key={y}
                type='button'
                aria-pressed={on}
                data-qt-year={y}
                onClick={() => setPickedYear(y === startYear ? null : y)}
                className={`shrink-0 whitespace-nowrap rounded px-2.5 py-1 text-[11.5px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 ${
                  on
                    ? 'bg-nvr-cyan text-white shadow-sm'
                    : 'text-slate-500 hover:bg-white hover:text-slate-700 dark:text-slate-400 dark:hover:bg-card dark:hover:text-slate-200'
                }`}
              >
                {y}
              </button>
            )
          })}
        </div>
      </fieldset>
    ) : null

  const csvName =
    typeof config?.export_csv === 'object' && config.export_csv.filename
      ? config.export_csv.filename
      : 'export.csv'
  const viewTools =
    config?.search || config?.export_csv || hideEmptyFields.length > 0 ? (
      <div className='flex flex-wrap items-center gap-2'>
        {config?.search && (
          <label className='relative inline-flex items-center'>
            <Search
              className='pointer-events-none absolute left-2 h-3.5 w-3.5 text-slate-400'
              aria-hidden
            />
            <input
              type='search'
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder='Search rows'
              aria-label='Search rows'
              data-qt-search=''
              className='h-7 w-48 rounded-md border border-slate-200 bg-white pl-7 pr-2 text-[12px] text-slate-700 outline-none placeholder:text-slate-400 focus:border-nvr-cyan dark:border-border dark:bg-background dark:text-slate-200'
            />
          </label>
        )}
        {hideEmptyFields.length > 0 && (
          <button
            type='button'
            aria-pressed={hideEmpty}
            data-qt-hide-empty={hideEmpty ? 'on' : 'off'}
            onClick={() => setHideEmpty((v) => !v)}
            className={`h-7 whitespace-nowrap rounded-md border px-2.5 text-[11.5px] font-medium transition-colors ${
              hideEmpty
                ? 'border-nvr-cyan bg-nvr-cyan text-white'
                : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-border dark:text-slate-300 dark:hover:bg-muted'
            }`}
          >
            {config?.hide_empty?.label ?? 'Hide empty rows'}
          </button>
        )}
        {(q || (hideEmpty && hideEmptyFields.length > 0)) && (
          <span
            className='text-[11.5px] tabular-nums text-slate-500 dark:text-slate-400'
            data-qt-shown=''
          >
            {effective.length.toLocaleString('en-US')} of {rows.length.toLocaleString('en-US')} rows
          </span>
        )}
        {config?.export_csv && (
          <button
            type='button'
            data-qt-csv=''
            onClick={() =>
              downloadCsv(
                csvName,
                queryTableCsv(
                  columns.filter((c) => showTop(c) || !c.field),
                  effective,
                  cellValue,
                  (c) => c.label ?? titleize(c.field ?? '')
                )
              )
            }
            className='inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 px-2 text-[11.5px] font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-800 dark:border-border dark:text-slate-300 dark:hover:bg-muted dark:hover:text-slate-100'
          >
            <Download className='h-3.5 w-3.5' aria-hidden />
            CSV
          </button>
        )}
      </div>
    ) : null

  return (
    <div className={sticky ? 'flex min-h-0 flex-1 flex-col' : undefined}>
      {viewTools && <div className='shrink-0 pb-2'>{viewTools}</div>}
      {(config?.pivot?.quarter_toggle ||
        (config?.toggles?.length ?? 0) > 0 ||
        treeToggle ||
        yearPicker) && (
        <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2'>
          {yearPicker}
          {(config?.toggles?.length ?? 0) > 0 ? (
            <div className='inline-flex gap-0.5 rounded-md border border-slate-200 bg-slate-50 p-0.5 dark:border-border dark:bg-muted/40'>
              {config!.toggles!.map((t) => {
                const on = !togglesOff.has(t.label)
                return (
                  <button
                    key={t.label}
                    type='button'
                    aria-pressed={on}
                    onClick={() =>
                      setTogglesOff((p) => {
                        const n = new Set(p)
                        if (n.has(t.label)) n.delete(t.label)
                        else n.add(t.label)
                        return n
                      })
                    }
                    className={`whitespace-nowrap rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                      on
                        ? 'bg-nvr-cyan text-white shadow-sm'
                        : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
                    }`}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>
          ) : yearPicker ? null : (
            <span />
          )}
          <div className='ml-auto flex items-center gap-2'>
            {treeToggle}
            {config?.pivot?.quarter_toggle && (
              <div className='inline-flex gap-0.5 rounded-md border border-slate-200 p-0.5 dark:border-border'>
                {(['month', 'quarter'] as const).map((g) => (
                  <button
                    key={g}
                    type='button'
                    onClick={() => setGranularity(g)}
                    className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      granularity === g
                        ? 'bg-nvr-cyan/10 text-slate-800 dark:text-slate-100'
                        : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
                    }`}
                  >
                    {g === 'month' ? 'Monthly' : 'Quarterly'}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      <div className={sticky ? 'relative flex min-h-0 flex-1 flex-col' : 'relative'}>
        <div
          ref={setScrollEl}
          className={sticky ? 'min-h-0 flex-1 overflow-auto' : 'overflow-x-auto'}
        >
          {/* Separate borders, drawn per cell: a collapsed row border is
              painted by the table, and on fractional row heights a pinned
              (sticky, composited) cell covers it, so some rows lost their line
              in the pinned column. Header cells already carry their own
              borders; body and totals rows pass their colour down. The last
              body row drops its line above the totals row so the two don't
              stack into a double rule. */}
          <table className='w-full border-separate border-spacing-0 text-[12px] [&>tbody>tr.border-b>td]:border-b [&>tbody>tr.border-b>td]:[border-bottom-color:inherit] [&>tbody:has(+tfoot)>tr:last-child>td]:border-b-0 [&>tfoot>tr.border-t>td]:border-t [&>tfoot>tr.border-t>td]:[border-top-color:inherit]'>
            <thead>
              {hasGroups ? (
                <>
                  <tr>
                    {(() => {
                      // Runs of consecutive same-group columns → one spanning cell;
                      // ungrouped columns span both header rows.
                      const cells: ReactNode[] = []
                      let i = 0
                      while (i < columns.length) {
                        const c = columns[i]
                        if (!c.group) {
                          cells.push(
                            <th
                              key={`u-${c.field ?? i}`}
                              rowSpan={2}
                              className={`whitespace-nowrap border-b border-slate-200 py-1.5 pr-3 align-bottom text-[10.5px] font-semibold uppercase tracking-wider text-slate-500 dark:border-border dark:text-slate-400 ${isNumeric(c) ? 'text-right' : 'text-left'} ${stickyHeaderCls(i)}`}
                            >
                              {c.label ?? titleize(c.field ?? '')}
                            </th>
                          )
                          i++
                          continue
                        }
                        let span = 1
                        while (i + span < columns.length && columns[i + span].group === c.group)
                          span++
                        cells.push(
                          <th
                            key={`g-${c.group}-${i}`}
                            colSpan={span}
                            className={`whitespace-nowrap border-b border-slate-100 py-1 pr-3 text-center text-[11px] font-semibold dark:border-border/60 ${c.group === highlightGroup ? 'border-t-2 border-t-[#6366f1] bg-[#6366f10f] text-[#4f46e5] dark:border-t-[#a5b4fc] dark:bg-[#a5b4fc12] dark:text-[#a5b4fc]' : `text-slate-600 dark:text-slate-300 ${bandCls(i)}`} ${sticky ? 'sticky top-0 z-[2] bg-white dark:bg-card' : ''}`.trim()}
                          >
                            {c.group}
                          </th>
                        )
                        i += span
                      }
                      return cells
                    })()}
                    {rowActions && (
                      <th
                        rowSpan={2}
                        aria-label='Actions'
                        data-qt-actions-head=''
                        className={`border-b border-slate-200 dark:border-border ${sticky ? `sticky right-0 top-0 z-[3] ${ACTIONS_EDGE} bg-white dark:bg-card` : ''}`}
                      />
                    )}
                  </tr>
                  <tr>
                    {columns.map((c, i) =>
                      c.group ? (
                        <th
                          key={c.field ?? c.label ?? i}
                          // min-w keeps dash-only month columns from collapsing to
                          // uneven slivers across the pivot grid
                          className={`min-w-[58px] whitespace-nowrap border-b border-slate-200 py-1 pr-3 ${afterRailPad(i)} text-[11px] font-medium text-slate-500 dark:border-border dark:text-slate-400 ${isNumeric(c) ? 'text-right' : 'text-left'} ${hlCls(c) || bandCls(i)} ${sticky ? 'sticky top-[26px] z-[2] bg-white dark:bg-card' : ''}`}
                        >
                          {c.label ?? titleize(c.field ?? '')}
                        </th>
                      ) : null
                    )}
                  </tr>
                </>
              ) : (
                <tr className='border-b border-slate-200 dark:border-border'>
                  {columns.map((c, i) => (
                    <th
                      key={c.field ?? c.label ?? i}
                      className={`whitespace-nowrap border-b border-slate-200 py-1.5 pr-3 ${afterRailPad(i)} text-[10.5px] font-semibold uppercase tracking-wider dark:border-border ${
                        isHighlighted(c)
                          ? 'border-t-2 border-t-[#6366f1] bg-[#6366f10f] text-[#4f46e5] dark:border-t-[#a5b4fc] dark:bg-[#a5b4fc12] dark:text-[#a5b4fc]'
                          : 'text-slate-500 dark:text-slate-400'
                      } ${c.stack ? 'min-w-[64px]' : ''} ${isNumeric(c) ? 'text-right' : 'text-left'} ${stickyHeaderCls(i)}`}
                      aria-sort={
                        canSort && sort?.key === sortKey(c, i)
                          ? sort.dir === 1
                            ? 'ascending'
                            : 'descending'
                          : undefined
                      }
                    >
                      {canSort ? (
                        <button
                          type='button'
                          data-qt-sort={sortKey(c, i)}
                          onClick={() => nextSort(sortKey(c, i))}
                          className={`inline-flex items-center gap-0.5 font-semibold uppercase tracking-wider hover:text-slate-800 dark:hover:text-slate-100 ${isNumeric(c) ? 'flex-row-reverse' : ''}`}
                        >
                          {c.label ?? titleize(c.field ?? '')}
                          {sort?.key === sortKey(c, i) &&
                            (sort.dir === 1 ? (
                              <ArrowUp className='h-3 w-3' aria-hidden />
                            ) : (
                              <ArrowDown className='h-3 w-3' aria-hidden />
                            ))}
                        </button>
                      ) : (
                        (c.label ?? titleize(c.field ?? ''))
                      )}
                      {c.stack && config?.stack_legend && (
                        <span
                          className='flex justify-end gap-1.5 text-[9px] font-medium normal-case tracking-normal'
                          style={
                            stackStyle(c)
                              ? { ...stackStyle(c), ...(colorStyle(c) ?? {}) }
                              : colorStyle(c)
                          }
                        >
                          {showTop(c) && (
                            <span
                              className={
                                c.color
                                  ? 'text-[color:var(--qtc)] dark:text-[color:var(--qtcd)]'
                                  : ''
                              }
                            >
                              {config.stack_legend[0]}
                            </span>
                          )}
                          {showStack(c) && (
                            <span
                              className={
                                c.stack_color
                                  ? 'text-[color:var(--qts)] dark:text-[color:var(--qtsd)]'
                                  : ''
                              }
                            >
                              {config.stack_legend[1]}
                            </span>
                          )}
                        </span>
                      )}
                    </th>
                  ))}
                  {rowActions && (
                    <th
                      aria-label='Actions'
                      data-qt-actions-head=''
                      className={
                        sticky
                          ? `sticky right-0 top-0 z-[3] ${ACTIONS_EDGE} bg-white dark:bg-card`
                          : undefined
                      }
                    />
                  )}
                </tr>
              )}
            </thead>
            <tbody>{body}</tbody>
            {totals && (
              <tfoot>
                <tr className='border-t border-slate-300 font-semibold dark:border-border'>
                  {columns.map((c, i) => (
                    <td
                      key={c.field ?? c.label ?? i}
                      className={`whitespace-nowrap py-1.5 pr-3 ${afterRailPad(i)} ${colorCls(c, '')} ${isNumeric(c) ? 'text-right tabular-nums' : ''} ${hlCls(c)} ${sticky ? `sticky bottom-0 border-t border-slate-300 dark:border-border ${i === 0 ? `left-0 z-[3] ${STICKY_EDGE} bg-slate-50 dark:bg-muted` : 'z-[2] bg-white dark:bg-card'}` : ''}`}
                      style={colorStyle(
                        c,
                        Number(
                          c.formula ? evalRowFormula(c.formula, totals) : totals[c.field ?? '']
                        )
                      )}
                    >
                      {i === 0 && !c.sum && !c.formula
                        ? 'Total'
                        : c.sum || c.formula
                          ? c.formula
                            ? fmtCell(evalRowFormula(c.formula, totals), c.format)
                            : drillCell(
                                c,
                                c.field ? totals[c.field] : null,
                                effective,
                                'Total',
                                null,
                                cellBody(totals, c)
                              )
                          : ''}
                    </td>
                  ))}
                  {rowActions && (
                    <td
                      // Pins with the rest of the totals row — an unpinned actions
                      // cell scrolled away while its row stayed.
                      className={`py-1.5 pr-3 text-right ${sticky ? `sticky bottom-0 right-0 z-[3] border-t border-slate-300 ${ACTIONS_EDGE} bg-white dark:border-border dark:bg-card` : ''}`}
                    >
                      <span className='inline-flex flex-nowrap gap-1.5'>
                        {rowActions.map((a) => (
                          <button
                            key={a.label}
                            type='button'
                            data-qt-total-action={a.label}
                            onClick={() => a.onClick(null, effective)}
                            className='whitespace-nowrap rounded border border-[#a13ffb66] bg-[#a13ffb1a] px-1.5 py-0.5 text-[11px] text-slate-700 hover:brightness-105 dark:text-slate-200'
                          >
                            {a.label}
                          </button>
                        ))}
                      </span>
                    </td>
                  )}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        {scrollState.canScrollRight && (
          // More columns to the right: fade the edge so readers know the
          // table scrolls sideways (the native scrollbar is often invisible).
          <div
            aria-hidden
            data-qt-scroll-cue=''
            className='pointer-events-none absolute top-0 w-10 bg-gradient-to-r from-transparent to-white dark:to-card'
            style={{ right: scrollState.cueInset.right, bottom: scrollState.cueInset.bottom }}
          />
        )}
      </div>
    </div>
  )
}

/** Sort order for a column's values (`dir` 1 = ascending, -1 = descending):
 *  numbers by value, text naturally, blanks last either way. */
export function sortCompare(a: unknown, b: unknown, dir: 1 | -1 = 1): number {
  const blank = (v: unknown) => v == null || v === ''
  if (blank(a) && blank(b)) return 0
  if (blank(a)) return 1
  if (blank(b)) return -1
  const na = typeof a === 'number' ? a : Number(a)
  const nb = typeof b === 'number' ? b : Number(b)
  if (Number.isFinite(na) && Number.isFinite(nb)) return (na - nb) * dir
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }) * dir
}

/** The rows as CSV text — raw values (numbers unformatted), RFC 4180 quoting. */
export function queryTableCsv(
  columns: QueryTableColumn[],
  rows: Array<Record<string, unknown>>,
  value: (row: Record<string, unknown>, c: QueryTableColumn) => unknown,
  label: (c: QueryTableColumn) => string
): string {
  const cell = (v: unknown) => {
    if (v == null) return ''
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    // A leading = + - @ would run as a formula in a spreadsheet.
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }
  const lines = [columns.map((c) => cell(label(c))).join(',')]
  for (const r of rows) lines.push(columns.map((c) => cell(value(r, c))).join(','))
  return `${lines.join('\r\n')}\r\n`
}

function downloadCsv(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([`\ufeff${text}`], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** Key-stable wrapper letting a section render a header row + child rows. */
function FragmentRows({ header, children }: { header: ReactNode; children?: ReactNode }) {
  return (
    <>
      {header}
      {children}
    </>
  )
}
