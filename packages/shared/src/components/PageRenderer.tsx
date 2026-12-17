import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import {
  createContext,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import {
  DrilldownContext,
  type DrilldownTarget,
  useDrilldown,
  useItemEditAuth,
  useItemNavigation,
  useNivaroClient,
  useOverlayState
} from '../context'
import { useDebounced } from '../hooks/useDebounced'
import { get, post } from '../lib/commands'
import { describeError } from '../lib/error-message'
import { type LiveQueryMeta, liveQueryMeta } from '../lib/live-queries'
import { useLiveFade } from '../lib/live-screen'
import { formatFieldNumber, formatNumberAs, toFiniteNumber } from '../lib/number-format'
import { visiblePageWidgets } from '../lib/page-widget-access'
import {
  explicitAllUrlParams,
  filterSelectionToSearch,
  initialFilterSelection
} from '../lib/query-filter-seed'
import { userErrorMessage } from '../lib/safe-error'
import { safeLinkKind } from '../lib/safe-href'
import { resolveSheetDef, type SheetDefInput, type SheetHeaderAsOf } from '../lib/sheet-def'
import { uniqueByValue } from '../lib/unique-options'
import {
  effectiveScopeSeedIds,
  matchScopeDimension,
  translateScopeValues,
  useMyScopes
} from '../lib/use-my-scopes'
import { formatNumber, formatRelative, titleCase } from '../lib/utils'
import { type CustomQueryEnvelope, LiveCacheStamp } from './CacheStamp'
import { RelationCombobox } from './item-edit/RelationCombobox'
import { MatrixEditor, type MatrixEditorConfig } from './MatrixEditor'
import { QueryStatStrip, type QueryWidgetStat } from './QueryStatStrip'
import {
  type PivotCellClick,
  type PivotCellDrill,
  QueryTable,
  type QueryTableConfig
} from './QueryTable'
import { RecordDrilldownSheet } from './RecordDrilldownSheet'
import { RecordGridEditor, type RecordGridEditorConfig } from './RecordGridEditor'
import { SheetHeaderBody } from './SheetHeaderBody'

// Headless page-builder renderer: draws a nivaro_pages layout (widget grid)
// through the SDK client, so external apps render pages the same way they
// render forms (LayoutForm) and layouts. Mirrors the admin's PageView widget
// surface: table / kpi / markdown / iframe / recent-activity / query (with
// param filters + row_click picker/drill/matrix) / matrix (inline + drawer).
//
// Host requirements: NivaroProvider (SDK client) + a react-query
// QueryClientProvider. Optional: NavigationContext (row links), an outer
// DrilldownContext (record drills — PageRenderer hosts its own sheet when
// none is provided).

export interface PageRendererWidget {
  id: string
  type: string
  x: number
  y: number
  w: number
  h: number
  config?: Record<string, unknown>
}

export interface PageRendererPage {
  slug: string
  name: string
  layout?: { columns?: number; widgets?: PageRendererWidget[] } | null
}

const ROW_HEIGHT = 76

// ─── Small shared bits ────────────────────────────────────────────────────────

function LoadingRows() {
  return (
    <div className='space-y-1.5 p-3'>
      {[1, 2, 3].map((k) => (
        <div
          key={k}
          className='h-5 w-full animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]'
        />
      ))}
    </div>
  )
}

function WidgetError({ error, unresolved }: { error: unknown; unresolved?: string[] }) {
  // A refusal for a parameter the view needed reads as what is missing, never
  // as the server's "Missing required parameter: projects" (M12).
  const msg =
    missingRowParamMessage(error, unresolved) ??
    userErrorMessage(error, 'Failed to load widget data')
  return (
    <div className='flex h-full items-center justify-center p-3 text-[12px] text-amber-600 dark:text-amber-500'>
      {msg}
    </div>
  )
}

function cellText(v: unknown, key?: string, number?: WidgetNumberFormat): string {
  if (v == null) return '—'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  // Numbers read grouped (money with its symbol); ids / PO numbers / years as stored.
  const n = toFiniteNumber(v)
  if (n != null && number) return widgetNumberText(n, number)
  if (typeof v === 'number') return formatFieldNumber(v, { field: key }) || String(v)
  const s = String(v)
  return s.length > 80 ? `${s.slice(0, 80)}…` : s
}

// ─── Markdown (safe subset: headings, lists, bold/italic/code, links) ─────────

function mdInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g
  text.split(re).forEach((part, i) => {
    const key = `${keyPrefix}-${i}`
    if (!part) return
    if (part.startsWith('**') && part.endsWith('**')) {
      nodes.push(<strong key={key}>{part.slice(2, -2)}</strong>)
    } else if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      nodes.push(<em key={key}>{part.slice(1, -1)}</em>)
    } else if (part.startsWith('`') && part.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          className='rounded bg-slate-100 px-1 py-0.5 font-mono text-[0.9em] dark:bg-muted'
        >
          {part.slice(1, -1)}
        </code>
      )
    } else {
      const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
      if (link && safeLinkKind(link[2]) !== null) {
        nodes.push(
          <a key={key} href={link[2]} className='text-nvr-cyan underline-offset-2 hover:underline'>
            {link[1]}
          </a>
        )
      } else {
        nodes.push(part)
      }
    }
  })
  return nodes
}

function MarkdownBody({ content }: { content: string }) {
  const blocks: ReactNode[] = []
  let para: string[] = []
  let listItems: string[] = []
  let listOrdered = false
  const flushPara = (key: string) => {
    if (!para.length) return
    blocks.push(
      <p key={key} className='leading-relaxed'>
        {mdInline(para.join(' '), key)}
      </p>
    )
    para = []
  }
  const flushList = (key: string) => {
    if (!listItems.length) return
    const items = listItems.map((li, i) => (
      <li key={`${key}-${i}`}>{mdInline(li, `${key}-${i}`)}</li>
    ))
    blocks.push(
      listOrdered ? (
        <ol key={key} className='list-decimal space-y-0.5 pl-5'>
          {items}
        </ol>
      ) : (
        <ul key={key} className='list-disc space-y-0.5 pl-5'>
          {items}
        </ul>
      )
    )
    listItems = []
  }
  content.split('\n').forEach((line, idx) => {
    const key = `md-${idx}`
    const heading = line.match(/^(#{1,3})\s+(.*)$/)
    const ul = line.match(/^[-*]\s+(.*)$/)
    const ol = line.match(/^\d+\.\s+(.*)$/)
    if (heading) {
      flushList(`${key}-fl`)
      flushPara(`${key}-fp`)
      const level = heading[1].length
      const cls =
        level === 1
          ? 'text-[17px] font-semibold'
          : level === 2
            ? 'text-[15px] font-semibold'
            : 'text-[13.5px] font-semibold'
      blocks.push(
        <div key={key} className={`${cls} text-slate-900 dark:text-slate-100`}>
          {mdInline(heading[2], `${key}-h`)}
        </div>
      )
    } else if (ul || ol) {
      flushPara(`${key}-fp`)
      const ordered = !!ol
      if (listItems.length && listOrdered !== ordered) flushList(`${key}-fl`)
      listOrdered = ordered
      listItems.push((ul?.[1] ?? ol?.[1]) as string)
    } else if (line.trim() === '') {
      flushList(`${key}-fl`)
      flushPara(`${key}-fp`)
    } else {
      flushList(`${key}-fl`)
      para.push(line.trim())
    }
  })
  flushList('md-end-l')
  flushPara('md-end-p')
  return (
    <div className='space-y-2 p-4 text-[13px] text-slate-700 dark:text-slate-300'>{blocks}</div>
  )
}

// ─── Live figures (realtime screens 2026-11-14) ───────────────────────────────

/**
 * The collections a page's figures come from (`liveReads` on PageRenderer). A write to one of
 * them — another person's save, an announced import — refetches the page's query and widget
 * reads through their normal (cached, permission-checked) routes, coalesced and spread out.
 * Editors (matrix, record grid) keep their own reads, so a cell someone is typing in is never
 * replaced.
 */
const PageLiveContext = createContext<LiveQueryMeta | null>(null)

function usePageLiveMeta(): { live: LiveQueryMeta } | undefined {
  const live = useContext(PageLiveContext)
  return live ? liveQueryMeta(live) : undefined
}

const PAGE_LIVE_HEADS = new Set(['page-renderer-query', 'page-renderer-widget-data'])

// ─── Widget data (table / kpi / recent-activity) ──────────────────────────────

/** How a number field reads (server: services/number-kind.ts). */
type WidgetNumberFormat = {
  kind: 'money' | 'decimal' | 'count'
  currency?: string
  decimals?: number
  unit?: string
}
type WidgetData = {
  rows?: Record<string, unknown>[]
  value?: number | null
  label?: string | null
  /** Table: column → number format (absent = shown as stored). */
  numbers?: Record<string, WidgetNumberFormat>
  /** KPI: the summed / averaged field's number format. */
  number?: WidgetNumberFormat | null
}

function widgetNumberText(n: number, f: WidgetNumberFormat): string {
  return formatNumberAs(n, f.kind, {
    options: { currency: f.currency, precision: f.decimals, unit: f.unit }
  })
}

function useWidgetData(slug: string, widget: PageRendererWidget, enabled: boolean) {
  const client = useNivaroClient()
  return useQuery<WidgetData>({
    queryKey: ['page-renderer-widget-data', slug, widget.id],
    queryFn: () =>
      client
        .request<{ data: WidgetData }>(post(`/pages/${slug}/widget-data`, { widget_id: widget.id }))
        .then((r) => r.data),
    enabled,
    retry: false,
    staleTime: 30_000,
    meta: usePageLiveMeta()
  })
}

function TableWidgetBody({ slug, widget }: { slug: string; widget: PageRendererWidget }) {
  const cfg = (widget.config ?? {}) as { collection?: string; columns?: string[] }
  const { data, isLoading, error } = useWidgetData(slug, widget, !!cfg.collection)
  const nav = useItemNavigation()
  if (!cfg.collection)
    return <div className='p-3 text-[12px] text-slate-400'>Select a collection</div>
  if (isLoading) return <LoadingRows />
  if (error) return <WidgetError error={error} />
  const rows = data?.rows ?? []
  if (!rows.length) return <div className='p-3 text-[12px] text-slate-400'>No records</div>
  const cols = cfg.columns?.length
    ? cfg.columns
    : Object.keys(rows[0])
        .filter((k) => {
          const v = rows[0][k]
          return v === null || ['string', 'number', 'boolean'].includes(typeof v)
        })
        .slice(0, 5)
  return (
    <div className='h-full overflow-auto'>
      <table className='w-full text-[12px]'>
        <thead>
          <tr className='border-b border-slate-100 dark:border-border'>
            {cols.map((c) => (
              <th
                key={c}
                className='whitespace-nowrap px-3 py-1.5 text-left font-medium text-slate-400'
              >
                {titleCase(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={row.id != null ? `${row.id}-${i}` : i}
              onClick={
                row.id != null
                  ? () => nav.open({ collection: cfg.collection as string, itemId: String(row.id) })
                  : undefined
              }
              className={`border-b border-slate-50 last:border-0 dark:border-border/50 ${
                row.id != null ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-muted/40' : ''
              }`}
            >
              {cols.map((c) => (
                <td
                  key={c}
                  className='whitespace-nowrap px-3 py-1.5 text-slate-700 dark:text-slate-300'
                >
                  {cellText(row[c], c, data?.numbers?.[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function KpiWidgetBody({ slug, widget }: { slug: string; widget: PageRendererWidget }) {
  const cfg = (widget.config ?? {}) as { collection?: string; label?: string; aggregate?: string }
  const { data, isLoading, error } = useWidgetData(slug, widget, !!cfg.collection)
  if (!cfg.collection)
    return <div className='p-3 text-[12px] text-slate-400'>Select a collection</div>
  if (error) return <WidgetError error={error} />
  return (
    <div className='flex h-full flex-col items-start justify-center px-4'>
      {isLoading ? (
        <div className='h-9 w-24 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
      ) : (
        <span className='text-[32px] font-semibold leading-none tracking-tight text-slate-900 dark:text-slate-100'>
          {data?.value != null
            ? data.number
              ? widgetNumberText(Number(data.value), data.number)
              : formatNumber(Number(data.value))
            : '—'}
        </span>
      )}
      <span className='mt-1.5 text-[12px] text-slate-400'>
        {cfg.label || `${cfg.aggregate ?? 'count'} of ${cfg.collection}`}
      </span>
    </div>
  )
}

function ActivityWidgetBody({ slug, widget }: { slug: string; widget: PageRendererWidget }) {
  const { data, isLoading, error } = useWidgetData(slug, widget, true)
  if (isLoading) return <LoadingRows />
  if (error) return <WidgetError error={error} />
  const rows = (data?.rows ?? []) as Array<{
    id: number
    action: string
    collection: string | null
    item: string | null
    timestamp: string
  }>
  if (!rows.length) return <div className='p-3 text-[12px] text-slate-400'>No activity</div>
  return (
    <div className='h-full overflow-auto px-3 py-1.5'>
      {rows.map((a) => (
        <div
          key={a.id}
          className='flex items-center gap-2 border-b border-slate-50 py-1.5 text-[12px] last:border-0 dark:border-border/50'
        >
          <span className='font-medium text-slate-700 dark:text-slate-300'>{a.action}</span>
          {a.collection && (
            <span className='truncate font-mono text-[11px] text-slate-400'>
              {a.collection}
              {a.item ? ` · ${a.item}` : ''}
            </span>
          )}
          <span className='ml-auto shrink-0 text-[11px] text-slate-400'>
            {formatRelative(a.timestamp)}
          </span>
        </div>
      ))}
    </div>
  )
}

function IframeWidgetBody({ widget }: { widget: PageRendererWidget }) {
  const url = String((widget.config as { url?: string })?.url ?? '')
  if (!url) return <div className='p-3 text-[12px] text-slate-400'>Set an iframe URL</div>
  if (!/^https?:\/\//i.test(url)) {
    return <div className='p-3 text-[12px] text-amber-600'>URL must start with http(s)://</div>
  }
  return (
    <iframe
      src={url}
      title={`widget-${widget.id}`}
      sandbox='allow-scripts allow-forms allow-popups'
      className='h-full w-full border-0'
    />
  )
}

// ─── Matrix sheet (drawer host) ───────────────────────────────────────────────

function MatrixSheet({
  config,
  initialScope,
  width,
  title,
  onClose
}: {
  config: MatrixEditorConfig
  initialScope?: Record<string, unknown>
  width?: number | string
  title?: string
  onClose: () => void
}) {
  const w = typeof width === 'number' ? `${width}px` : (width ?? '85%')
  // Every drawer here fills a phone (max-sm:!w-full beats the inline width): a part-width sheet
  // left cut-off fragments of the page beside a cramped grid (rt8 review).
  return (
    <div className='fixed inset-0 z-50 flex justify-end bg-black/30' onClick={onClose}>
      <div
        data-page-drawer
        className='flex h-full flex-col border-l border-slate-200 max-sm:!w-full max-sm:!max-w-full max-sm:border-l-0 bg-white shadow-2xl dark:border-border dark:bg-background'
        style={{ width: w, maxWidth: '96%' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className='flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-2.5 dark:border-border'>
          <p className='text-[13px] font-semibold text-slate-700 dark:text-slate-200'>
            {title ?? config.title ?? 'Manage'}
          </p>
          <button
            type='button'
            onClick={onClose}
            className='rounded px-2 py-1 text-[12px] text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-muted'
          >
            Close
          </button>
        </div>
        <div className='min-h-0 flex-1 overflow-auto'>
          <MatrixEditor config={config} initialScope={initialScope} />
        </div>
      </div>
    </div>
  )
}

function MatrixWidgetBody({ widget }: { widget: PageRendererWidget }) {
  const cfg = (widget.config ?? {}) as Partial<MatrixEditorConfig> & {
    display?: 'inline' | 'drawer'
    button_label?: string
    sheet_width?: number | string
  }
  const [open, setOpen] = useState(false)
  if (!cfg.target_collection || !cfg.option_collection || !cfg.key_field || !cfg.value_field) {
    return <div className='p-3 text-[12px] text-slate-400'>Matrix editor not configured</div>
  }
  if (cfg.display === 'drawer') {
    return (
      <div className='flex h-full items-center'>
        <button
          type='button'
          onClick={() => setOpen(true)}
          className='inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 text-[12.5px] font-medium text-slate-700 shadow-sm transition-colors hover:border-nvr-cyan hover:text-nvr-navy dark:border-border dark:bg-card dark:text-slate-200 dark:hover:text-nvr-cyan'
        >
          {cfg.button_label ?? cfg.title ?? 'Manage'}
        </button>
        {open && (
          <MatrixSheet
            config={cfg as MatrixEditorConfig}
            width={cfg.sheet_width}
            onClose={() => setOpen(false)}
          />
        )}
      </div>
    )
  }
  return <MatrixEditor config={cfg as MatrixEditorConfig} />
}

// ─── Query widget (param filters + row_click picker/drill/matrix) ─────────────

type QueryWidgetFilter = {
  param: string
  label?: string
  collection: string
  value_field?: string
  label_field?: string
  /** A second field shown muted beside the label (a project's name next to
   *  its number) and searched with it. */
  secondary_field?: string
  sort?: string
  /** Option fetch cap (default 500) — bump for big pick lists (projects).
   *  The API answers at most 1,000 rows a page; when the collection holds
   *  more, typing in the search box asks the server for matches instead of
   *  searching the first page only (army 9 b04 N-1: no 2026 project could be
   *  picked from the first 1,000 project numbers). */
  limit?: number
  /** Pre-selected values on load. '$current_year' resolves to the current
   *  calendar year (default-year behavior). */
  default_values?: Array<string | number>
  /** Query-string key that pre-selects this filter when the page URL carries
   *  it (`?fy=2026`, a comma list for several values, compared on
   *  value_field). Beats default_values and the user-scope seeding; when the
   *  URL lacks it, those apply as before. A change made on the page is
   *  written back to the address (an emptied filter as `?fy=`, "All"), so a
   *  reload or a shared link keeps it. */
  url_param?: string
  /** One value at a time: picking another replaces it (a per-year query that
   *  would silently sum two years). */
  single?: boolean
}

function defaultFilterSelection(
  filters: QueryWidgetFilter[] | undefined
): Record<string, Array<Record<string, unknown>>> {
  return initialFilterSelection(
    filters,
    typeof window === 'undefined' ? '' : window.location.search
  )
}

/** A row-click drill: open `collection` / row[id_field ?? 'id']. `by_kind`
 *  overrides the target per row, keyed by the string value of row[field]. */
export type RowDrill = {
  collection?: string
  id_field?: string
  layout_id?: number
  width?: number | string
  by_kind?: {
    field: string
    map: Record<string, { collection: string; id_field?: string }>
  }
}

/** Where a clicked row drills to; null when the row has no id to open. */
export function resolveRowDrill(
  drill: RowDrill,
  row: Record<string, unknown>
): { collection: string; itemId: string } | null {
  const kind = drill.by_kind ? row[drill.by_kind.field] : undefined
  const over = drill.by_kind && kind != null ? drill.by_kind.map[String(kind)] : undefined
  const collection = over?.collection ?? drill.collection ?? ''
  const id = row[over ? (over.id_field ?? 'id') : (drill.id_field ?? 'id')]
  if (id == null || id === '') return null
  return { collection, itemId: String(id) }
}

type QueryRowClick = {
  picker?: { collection: string; filter?: Record<string, unknown>; title?: string }
  drill?: RowDrill
  matrix?: {
    config: MatrixEditorConfig
    scope_field: string
    width?: number | string
    title?: string
  }
  /** Open a nested query sheet for the clicked row. */
  sheet?: QuerySheetDef
}

/** A right-hand sheet hosting one (or tabbed) nested query views. Nested
 *  config `params` values may use '$row.<field>' (clicked row), '$rows.<field>'
 *  (comma-join over all visible rows — footer/'View All' drills),
 *  '$param.<name>' (parent widget's effective params) and '$filters.<param>'
 *  (parent filter selections, comma-joined). Title supports {{field}} tokens
 *  from the clicked row. */
export interface QuerySheetDef {
  title?: string
  /** What one row of the opening table is, plural ("projects"): a sheet
   *  opened from the totals row is titled "Total of 9 projects". */
  row_noun?: string
  width?: number | string
  config?: QueryWidgetConfig
  /** Figures above the tabs from a query of their own (same param tokens as a tab). */
  header?: {
    query_slug: string
    params?: Record<string, unknown>
    stats: QueryWidgetStat[]
    /** "As of" line under the tiles: label + the latest value of field. */
    as_of?: SheetHeaderAsOf
    /** What the tiles cover, under them ("Project lifetime"); `{{param}}` tokens. */
    note?: string
  }
  /** Zero-based tab to open first (clamped into range). */
  initial_tab?: number
  /** A tab is a nested query view OR a MatrixEditor (`matrix`): its scope is
   *  seeded from the clicked row — `scope: {project: '$row.id'}` — and those
   *  fields render as fixed context, not pickers. */
  tabs?: Array<{
    label: string
    /** What the tab's view covers, above it ("Spend dated in {{funding_years}}"). */
    note?: string
    config?: QueryWidgetConfig
    matrix?: { config: MatrixEditorConfig; scope: Record<string, string> }
  }>
}

type ResolvedSheetTab = {
  label: string
  note?: string
  config?: QueryWidgetConfig
  matrix?: { config: MatrixEditorConfig; initialScope: Record<string, unknown> }
}

export interface QueryWidgetConfig {
  query_slug?: string
  params?: Record<string, unknown>
  table?: QueryTableConfig
  row_click?: QueryRowClick
  filters?: QueryWidgetFilter[]
  stats?: QueryWidgetStat[]
  /** Sentence shown, as written, when the query returns no rows. */
  empty_label?: string
  /** One line under the filters saying what the figures count (army 11 o1 F5:
   *  Calendar Year Spend opened from Budget & Spend showed another total with
   *  nothing saying why). Plain text. */
  note?: string
  /** Set by a sheet opener (never stored): params whose '$row.' / '$rows.'
   *  token found nothing in the opening row(s). A refusal naming one of them
   *  reads as "this row has no …", never the server's raw parameter text. */
  unresolved_params?: string[]
  /** Trailing action buttons per row (and totals row) opening nested sheets. */
  row_actions?: Array<{ label: string; sheet: QuerySheetDef }>
  /** Toolbar action buttons running a (write) custom query — params support
   *  the same tokens as sheets ('$filters.<param>' / '$param.<name>' /
   *  '$rows.<field>'); an unresolved param blocks the run with a message
   *  (e.g. a "recalculate" stored-procedure button). */
  actions?: Array<{
    label: string
    query_slug: string
    params?: Record<string, unknown>
    confirm?: string
    success_message?: string
  }>
}

/** Distinct non-empty `field` values of `rows`, comma-joined (undefined when none). */
function joinRowField(rows: Array<Record<string, unknown>>, field: string): string | undefined {
  const vals = [...new Set(rows.map((r) => r[field]).filter((x) => x != null && x !== ''))]
  return vals.length ? vals.map(String).join(',') : undefined
}

export function resolveSheetValue(
  v: unknown,
  row: Record<string, unknown> | null,
  rows: Array<Record<string, unknown>>,
  effectiveParams: Record<string, unknown>,
  filterSel: Record<string, Array<Record<string, unknown>>>,
  filterDefs: QueryWidgetFilter[] | undefined,
  /** Totals-row drill: the rows the total adds up (what is on screen). A
   *  '$row.<field>' token then reads every one of them, comma-joined, so the
   *  sheet covers exactly the rows the total covers (M12). */
  totalOf?: Array<Record<string, unknown>> | null
): unknown {
  if (typeof v !== 'string') return v
  if (v.startsWith('$row.')) {
    const f = v.slice('$row.'.length)
    if (!row && totalOf) return joinRowField(totalOf, f)
    return row?.[f]
  }
  if (v.startsWith('$rows.')) return joinRowField(rows, v.slice('$rows.'.length))
  if (v.startsWith('$param.')) return effectiveParams[v.slice('$param.'.length)]
  if (v.startsWith('$filters.')) {
    const p = v.slice('$filters.'.length)
    const def = filterDefs?.find((f) => f.param === p)
    const sel = filterSel[p] ?? []
    return sel.length
      ? sel.map((r) => String(r[def?.value_field ?? 'id'] ?? '')).join(',')
      : undefined
  }
  return v
}

/** Resolve a nested sheet config's params against the opening context;
 *  unresolved tokens are dropped (proc-side NULL = unfiltered). Row tokens
 *  that found nothing are named in `unresolved_params`. */
export function resolveSheetConfig(
  config: QueryWidgetConfig,
  row: Record<string, unknown> | null,
  rows: Array<Record<string, unknown>>,
  effectiveParams: Record<string, unknown>,
  filterSel: Record<string, Array<Record<string, unknown>>>,
  filterDefs: QueryWidgetFilter[] | undefined,
  totalOf?: Array<Record<string, unknown>> | null
): QueryWidgetConfig {
  const params: Record<string, unknown> = {}
  const unresolved: string[] = []
  for (const [k, v] of Object.entries(config.params ?? {})) {
    const r = resolveSheetValue(v, row, rows, effectiveParams, filterSel, filterDefs, totalOf)
    if (r !== undefined) params[k] = r
    else if (typeof v === 'string' && (v.startsWith('$row.') || v.startsWith('$rows.')))
      unresolved.push(k)
  }
  return { ...config, params, ...(unresolved.length ? { unresolved_params: unresolved } : {}) }
}

/** The tray a pivot amount click opens (`pivot.cell_drill`): its title, note
 *  and the query view with params resolved. `$cell.period` and the other
 *  `$cell.<name>` tokens read the click (`period`, `period_label`, `column`,
 *  `row`, or a key field the cell's rows share); every other token goes
 *  through `resolveOther` (the sheet resolver). A param that resolved to
 *  nothing is left out, so the query treats it as unfiltered. */
export function cellDrillView(
  drill: PivotCellDrill,
  cell: PivotCellClick,
  resolveOther: (v: unknown) => unknown
): { title: string; note?: string; config: QueryWidgetConfig } {
  const value = Number(cell.value)
  const ctx: Record<string, unknown> = {
    ...cell.keys,
    'cell.row': cell.rowLabel,
    'cell.column': cell.columnLabel,
    'cell.period': cell.period,
    'cell.period_label': cell.periodLabel,
    'cell.value': Number.isFinite(value)
      ? value.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
      : ''
  }
  const cellToken = (name: string): unknown => {
    if (name === 'period') return cell.period
    if (name === 'period_label') return cell.periodLabel
    if (name === 'column') return cell.columnLabel
    if (name === 'row') return cell.rowLabel
    return cell.keys[name]
  }
  const params: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(drill.params ?? {})) {
    const r =
      typeof v === 'string' && v.startsWith('$cell.')
        ? cellToken(v.slice('$cell.'.length))
        : resolveOther(v)
    if (r !== undefined && r !== null && r !== '') params[k] = r
  }
  const fill = (t: string) =>
    t.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, f: string) => {
      const v = ctx[f]
      return v == null ? '' : String(v)
    })
  return {
    title: fill(drill.title ?? '{{cell.row}} · {{cell.period_label}}'),
    ...(drill.note ? { note: fill(drill.note) } : {}),
    config: {
      query_slug: drill.query_slug,
      params,
      ...(drill.table ? { table: drill.table } : {}),
      ...(drill.row_click ? { row_click: drill.row_click as QueryRowClick } : {}),
      ...(drill.empty_label ? { empty_label: drill.empty_label } : {})
    }
  }
}

/** "Total of 9 projects": the title of a sheet opened from a totals row. The
 *  noun is the sheet's `row_noun`, else read off its title's first
 *  `{{<noun>_…}}` token (`{{project_id}}` → projects), else "rows". */
export function totalSheetTitle(def: { title?: string; row_noun?: string }, count: number): string {
  let plural = def.row_noun?.trim()
  if (!plural) {
    const tok = /\{\{\s*([a-z]+)_[\w.]*\s*\}\}/i.exec(def.title ?? '')?.[1]
    plural = tok ? `${tok.toLowerCase()}s` : 'rows'
  }
  const noun = count === 1 && plural.endsWith('s') ? plural.slice(0, -1) : plural
  return `Total of ${count.toLocaleString('en-US')} ${noun}`
}

/** A sheet tab's query refused for a parameter the opening row could not
 *  fill: the plain sentence to show instead of the server's parameter text. */
export function missingRowParamMessage(
  error: unknown,
  unresolved: string[] | undefined
): string | null {
  const d = describeError(error)
  const text = [d.title, d.technical ?? ''].join(' ')
  const m = /Missing required parameter:\s*([\w]+)/i.exec(text)
  if (!m) return null
  const what = titleCase(m[1]).toLowerCase()
  return unresolved?.includes(m[1])
    ? `Nothing to show: the row you opened has no ${what}.`
    : `Choose ${what} to see this view.`
}

function SheetHeader({
  config,
  stats,
  asOf,
  note
}: {
  config: QueryWidgetConfig
  stats: QueryWidgetStat[]
  asOf?: SheetHeaderAsOf
  note?: string
}) {
  const client = useNivaroClient()
  const pageLive = usePageLiveMeta()
  const params = (config.params ?? {}) as Record<string, unknown>
  const { data, isPending, isError } = useQuery<CustomQueryEnvelope>({
    queryKey: ['page-renderer-query', config.query_slug, JSON.stringify(params)],
    queryFn: () =>
      client.request<CustomQueryEnvelope>(
        post(`/custom-queries/${config.query_slug}/execute`, { params })
      ),
    enabled: !!config.query_slug,
    staleTime: 60_000,
    meta: pageLive
  })
  return (
    <div
      className='shrink-0 border-b border-slate-200 bg-white px-4 py-3 dark:border-border dark:bg-card'
      data-sheet-header
    >
      <SheetHeaderBody
        stats={stats}
        rows={data?.data ?? []}
        params={params}
        loading={isPending && !isError}
        error={isError}
        asOf={asOf}
        note={note}
      />
    </div>
  )
}

type SheetRuntimeDef = Omit<QuerySheetDef, 'header'> & {
  resolvedTabs: ResolvedSheetTab[]
  header?: {
    config: QueryWidgetConfig
    stats: QueryWidgetStat[]
    asOf?: SheetHeaderAsOf
    note?: string
  } | null
  initialTab?: number
}

function QuerySheet({
  def,
  row,
  totalCount,
  onClose
}: {
  def: SheetRuntimeDef
  row: Record<string, unknown> | null
  /** Opened from the totals row: how many rows the total covers. */
  totalCount?: number | null
  onClose: () => void
}) {
  const [tab, setTab] = useState(def.initialTab ?? 0)
  const title =
    !row && totalCount != null
      ? totalSheetTitle(def, totalCount)
      : def.title
        ? def.title.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, f: string) => {
            const v = row?.[f]
            return v == null ? '' : String(v)
          })
        : 'Details'
  const w = typeof def.width === 'number' ? `${def.width}px` : (def.width ?? '90%')
  const active = def.resolvedTabs[tab]
  return (
    <div className='fixed inset-0 z-50 flex justify-end bg-black/30' onClick={onClose}>
      <div
        data-page-drawer
        className='flex h-full flex-col border-l border-slate-200 max-sm:!w-full max-sm:!max-w-full max-sm:border-l-0 bg-slate-50 shadow-2xl dark:border-border dark:bg-background'
        style={{ width: w, maxWidth: '96%' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className='flex shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5 dark:border-border dark:bg-card'>
          <div className='flex items-center gap-3'>
            <p className='text-[13px] font-semibold text-slate-700 dark:text-slate-200'>{title}</p>
            {def.resolvedTabs.length > 1 && (
              <div className='flex gap-1'>
                {def.resolvedTabs.map((t, i) => (
                  <button
                    key={t.label}
                    type='button'
                    onClick={() => setTab(i)}
                    className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors ${
                      i === tab
                        ? 'bg-nvr-cyan/10 text-slate-800 dark:text-slate-100'
                        : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type='button'
            onClick={onClose}
            className='rounded px-2 py-1 text-[12px] text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-muted'
          >
            Close
          </button>
        </div>
        {def.header && (
          <SheetHeader
            config={def.header.config}
            stats={def.header.stats}
            asOf={def.header.asOf}
            note={def.header.note}
          />
        )}
        <div className='min-h-0 flex-1 overflow-auto'>
          {active?.matrix ? (
            <MatrixEditor
              key={tab}
              config={active.matrix.config}
              initialScope={active.matrix.initialScope}
              lockScope
            />
          ) : active?.config ? (
            <>
              {active.note && (
                <p
                  className='border-b border-slate-200 bg-white px-4 py-1.5 text-[11.5px] text-slate-500 dark:border-border dark:bg-card dark:text-slate-400'
                  data-sheet-tab-note
                >
                  {active.note}
                </p>
              )}
              <QueryWidgetView key={tab} config={active.config} />
            </>
          ) : (
            <p className='p-4 text-[12px] text-slate-400'>Sheet not configured</p>
          )}
        </div>
      </div>
    </div>
  )
}

/** '$row.<field>' tokens resolve from the clicked row; '$filters.<param>' /
 *  '$filters.<param>.<field>' resolve to arrays off the active filter
 *  selections. Empty selection → the containing top-level `_and` entry is
 *  pruned; any remaining unresolved token drops the whole filter. */
function resolveRowTokens(
  filter: Record<string, unknown> | undefined,
  row: Record<string, unknown>,
  filterSel?: Record<string, Array<Record<string, unknown>>>,
  filterDefs?: QueryWidgetFilter[]
): Record<string, unknown> | undefined {
  if (!filter) return undefined
  const filterToken = (token: string): unknown => {
    const m = /^\$filters\.(\w+)(?:\.(\w+))?$/.exec(token)
    if (!m) return undefined
    const def = filterDefs?.find((f) => f.param === m[1])
    const rows = filterSel?.[m[1]] ?? []
    if (rows.length === 0) return undefined
    const field = m[2] ?? def?.value_field ?? 'id'
    return rows.map((r) => r[field])
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string' && v.startsWith('$row.')) return row[v.slice('$row.'.length)]
    if (typeof v === 'string' && v.startsWith('$filters.')) return filterToken(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)])
      )
    return v
  }
  const hasUndef = (v: unknown): boolean => {
    if (v === undefined) return true
    if (Array.isArray(v)) return v.some(hasUndef)
    if (v && typeof v === 'object') return Object.values(v).some(hasUndef)
    return false
  }
  const resolved = walk(filter) as Record<string, unknown>
  if (Array.isArray(resolved._and)) {
    resolved._and = (resolved._and as unknown[]).filter((entry) => !hasUndef(entry))
  }
  return hasUndef(resolved) ? undefined : resolved
}

/** How long a filter edit settles before the query runs; longer while an option list is open. */
const FILTER_SETTLE_MS = 400
const FILTER_OPEN_SETTLE_MS = 2500

/** Order-free identity of a filter selection (its sent values). */
export function selectionSignature(
  rows: Array<Record<string, unknown>>,
  valueField: string
): string {
  return rows
    .map((r) => String(r[valueField] ?? ''))
    .sort()
    .join('\u0000')
}

function QueryFilterSelect({
  filter,
  selected,
  onChange,
  allowedIds,
  scopeDefault,
  onOpenChange
}: {
  filter: QueryWidgetFilter
  selected: Array<Record<string, unknown>>
  onChange: (rows: Array<Record<string, unknown>>) => void
  /** Told when the option list opens/closes — the widget holds its query while one is open. */
  onOpenChange?: (open: boolean) => void
  /** Restricted-scope ids for this dimension — narrows visible options
   *  (the items service enforces the restriction server-side regardless). */
  allowedIds?: Array<string | number>
  /** True while the selection is still the one seeded from the user's default scopes. */
  scopeDefault?: boolean
}) {
  const client = useNivaroClient()
  const [open, setOpen] = useState(false)
  const openChangeRef = useRef(onOpenChange)
  openChangeRef.current = onOpenChange
  useEffect(() => {
    openChangeRef.current?.(open)
  }, [open])
  const [search, setSearch] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const valueField = filter.value_field ?? 'id'
  const labelField = filter.label_field ?? valueField
  const secondaryField = filter.secondary_field
  const fields = [...new Set(['id', valueField, labelField, secondaryField ?? ''])]
    .filter(Boolean)
    .join(',')
  const { data: page } = useQuery<{ rows: Array<Record<string, unknown>>; more: boolean }>({
    queryKey: [
      'page-renderer-filter',
      filter.collection,
      valueField,
      labelField,
      secondaryField ?? '',
      filter.sort
    ],
    queryFn: () =>
      client
        .request<{ data: Array<Record<string, unknown>>; total?: number | null }>(
          get(`/items/${filter.collection}`, {
            fields,
            limit: filter.limit ?? 500,
            ...(filter.sort ? { sort: filter.sort } : {})
          })
        )
        .then((r) => {
          const rows = r.data ?? []
          // The server has more than it handed back (its page cap or the
          // filter's own limit): searching needs the server's help.
          const more =
            (typeof r.total === 'number' && r.total > rows.length) ||
            rows.length >= (filter.limit ?? 500)
          return { rows, more }
        }),
    staleTime: 60_000
  })
  const options = page?.rows ?? []
  const needsServerSearch = page?.more === true
  const searchTerm = search.trim()
  const deferredTerm = useDeferredValue(searchTerm)
  const { data: searched = [] } = useQuery<Array<Record<string, unknown>>>({
    queryKey: ['page-renderer-filter-search', filter.collection, fields, deferredTerm],
    enabled: needsServerSearch && deferredTerm.length > 0,
    queryFn: () =>
      client
        .request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${filter.collection}`, {
            fields,
            limit: 100,
            search: deferredTerm,
            search_fields: [...new Set([valueField, labelField, secondaryField ?? ''])]
              .filter(Boolean)
              .join(','),
            ...(filter.sort ? { sort: filter.sort } : {})
          })
        )
        .then((r) => r.data ?? []),
    staleTime: 60_000
  })
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])
  const label = filter.label ?? titleCase(filter.param)
  // Restricted scope narrows the option list before the search filter; then
  // one option per value sent (uniqueByValue says why that never drops records).
  // Typed text against a capped list: the server's matches (plus whatever is
  // already picked, so a selection never vanishes from under the person).
  const source = needsServerSearch && searchTerm ? [...selected, ...searched] : options
  const scoped = uniqueByValue(
    allowedIds?.length
      ? source.filter((o) => allowedIds.some((id) => String(id) === String(o.id)))
      : source,
    (o) => String(o[valueField] ?? '')
  )
  // Value, label and the secondary field: a server hit on the value alone
  // (a project number when the label is its name) must survive the local pass.
  const optionText = (o: Record<string, unknown>) =>
    [o[valueField], o[labelField], secondaryField ? o[secondaryField] : null]
      .filter((v) => v != null && v !== '')
      .join(' ')
      .toLowerCase()
  const visible = scoped.filter((o) =>
    searchTerm ? optionText(o).includes(searchTerm.toLowerCase()) : true
  )
  const searching = needsServerSearch && searchTerm.length > 0 && deferredTerm !== searchTerm
  const badge = allowedIds?.length
    ? {
        label: 'restricted',
        cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        title: `Options limited to your restricted ${label} scope${scopeDefault ? '; selection seeded from your defaults' : ''}`
      }
    : scopeDefault && selected.length > 0
      ? {
          label: 'your default',
          cls: 'bg-nvr-cyan/[0.12] text-[#0284a8] dark:text-nvr-cyan',
          title: `Pre-selected from your default ${label} scope — adjust freely`
        }
      : null
  return (
    <div ref={rootRef} className='relative'>
      <button
        type='button'
        onClick={() => setOpen((p) => !p)}
        className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] transition-colors ${
          selected.length > 0
            ? 'border-nvr-cyan bg-nvr-cyan/10 text-slate-700 dark:text-slate-200'
            : 'border-slate-200 bg-white text-slate-600 hover:border-slate-400 dark:border-border dark:bg-card dark:text-slate-300'
        }`}
      >
        <span className='font-medium'>{label}</span>
        {badge && (
          <span
            title={badge.title}
            className={`rounded px-1 py-px text-[9px] font-semibold uppercase tracking-wide ${badge.cls}`}
          >
            {badge.label}
          </span>
        )}
        <span className='text-slate-400'>
          {selected.length === 0
            ? 'All'
            : selected.length === 1
              ? String(selected[0][labelField] ?? selected[0][valueField] ?? '')
              : `${selected.length} selected`}
        </span>
        <span className='text-slate-400'>⌃</span>
      </button>
      {open && (
        <div className='absolute left-0 top-9 z-40 w-56 rounded-md border border-slate-200 bg-white p-1 shadow-md dark:border-border dark:bg-popover'>
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Search…'
            className='mb-1 h-7 w-full rounded border border-slate-200 bg-white px-2 text-[12px] outline-none dark:border-border dark:bg-background'
          />
          <div className='max-h-64 overflow-y-auto'>
            {selected.length > 0 && (
              <button
                type='button'
                onClick={() => onChange([])}
                className='flex w-full items-center rounded px-2 py-1 text-left text-[12px] text-slate-500 hover:bg-slate-100 dark:hover:bg-muted'
              >
                Clear selection
              </button>
            )}
            {visible.map((o) => {
              const v = String(o[valueField] ?? '')
              const on = selected.some((s) => String(s[valueField] ?? '') === v)
              return (
                <button
                  key={v}
                  type='button'
                  onClick={() => {
                    if (filter.single) {
                      onChange(on ? [] : [o])
                      setOpen(false)
                      return
                    }
                    onChange(
                      on
                        ? selected.filter((s) => String(s[valueField] ?? '') !== v)
                        : [...selected, o]
                    )
                  }}
                  className='flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[12px] text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-muted'
                >
                  <span className={`w-3.5 shrink-0 text-nvr-cyan ${on ? '' : 'invisible'}`}>✓</span>
                  <span className='truncate'>{String(o[labelField] ?? v)}</span>
                  {secondaryField && o[secondaryField] != null && o[secondaryField] !== '' && (
                    <span className='min-w-0 truncate text-[11px] text-slate-400'>
                      {String(o[secondaryField])}
                    </span>
                  )}
                </button>
              )
            })}
            {visible.length === 0 && (
              <p className='px-2 py-1.5 text-[12px] text-slate-400' aria-live='polite'>
                {searching
                  ? 'Searching…'
                  : searchTerm
                    ? `No matches for “${searchTerm}”`
                    : 'No options'}
              </p>
            )}
            {needsServerSearch && !searchTerm && (
              <p className='px-2 py-1.5 text-[11px] text-slate-400'>
                Showing the first {options.length.toLocaleString('en-US')} — type to search all
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function QueryWidgetBody({ widget }: { widget: PageRendererWidget }) {
  return <QueryWidgetView config={(widget.config ?? {}) as QueryWidgetConfig} />
}

/** Editable record grid widget — 'drawer' display renders a lone button
 *  opening the editor in a right sheet (Manage Production Numbers pattern). */
export function RecordGridWidgetBody({ widget }: { widget: PageRendererWidget }) {
  const cfg = (widget.config ?? {}) as unknown as RecordGridEditorConfig & {
    display?: 'inline' | 'drawer'
    button_label?: string
    sheet_width?: number | string
  }
  const [open, setOpen] = useState(false)
  if (!cfg.collection) {
    return (
      <div className='p-3 text-[12px] text-slate-400'>Configure the record grid (collection)</div>
    )
  }
  if (cfg.display === 'drawer') {
    return (
      <div className='flex h-full items-center'>
        <button
          type='button'
          onClick={() => setOpen(true)}
          className='inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 text-[12.5px] font-medium text-slate-700 shadow-sm transition-colors hover:border-nvr-cyan hover:text-nvr-navy dark:border-border dark:bg-card dark:text-slate-200 dark:hover:text-nvr-cyan'
        >
          {cfg.button_label ?? cfg.title ?? 'Manage'}
        </button>
        {open && (
          <div
            className='fixed inset-0 z-50 flex justify-end bg-black/30'
            onClick={() => setOpen(false)}
          >
            <div
              data-page-drawer
              className='flex h-full flex-col border-l border-slate-200 max-sm:!w-full max-sm:!max-w-full max-sm:border-l-0 bg-white shadow-2xl dark:border-border dark:bg-background'
              style={{
                width:
                  typeof cfg.sheet_width === 'number'
                    ? `${cfg.sheet_width}px`
                    : (cfg.sheet_width ?? '92%'),
                maxWidth: '96%'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className='flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-2.5 dark:border-border'>
                <p className='text-[13px] font-semibold text-slate-700 dark:text-slate-200'>
                  {cfg.button_label ?? cfg.title ?? 'Manage'}
                </p>
                <button
                  type='button'
                  onClick={() => setOpen(false)}
                  className='rounded px-2 py-1 text-[12px] text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-muted'
                >
                  Close
                </button>
              </div>
              <div className='min-h-0 flex-1 overflow-auto'>
                <RecordGridEditor config={cfg} />
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }
  return <RecordGridEditor config={cfg} />
}

/** Drawer-display query widgets render a lone button that opens the query
 *  view in a right sheet (chromeless in the grid, like drawer matrix
 *  widgets). Handled inside QueryWidgetView so every host gets it. */
function QueryDrawerButton({
  cfg
}: {
  cfg: QueryWidgetConfig & { button_label?: string; sheet_width?: number | string; label?: string }
}) {
  const [open, setOpen] = useState(false)
  const inner: QueryWidgetConfig = { ...cfg }
  delete (inner as { display?: string }).display
  return (
    <div className='flex h-full items-center'>
      <button
        type='button'
        onClick={() => setOpen(true)}
        className='inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-slate-200 bg-white px-3 text-[12.5px] font-medium text-slate-700 shadow-sm transition-colors hover:border-nvr-cyan hover:text-nvr-navy dark:border-border dark:bg-card dark:text-slate-200 dark:hover:text-nvr-cyan'
      >
        {cfg.button_label ?? cfg.label ?? 'View'}
      </button>
      {open && (
        <div
          className='fixed inset-0 z-50 flex justify-end bg-black/30'
          onClick={() => setOpen(false)}
        >
          <div
            data-page-drawer
            className='flex h-full flex-col border-l border-slate-200 max-sm:!w-full max-sm:!max-w-full max-sm:border-l-0 bg-slate-50 shadow-2xl dark:border-border dark:bg-background'
            style={{
              width:
                typeof cfg.sheet_width === 'number'
                  ? `${cfg.sheet_width}px`
                  : (cfg.sheet_width ?? '90%'),
              maxWidth: '96%'
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4 py-2.5 dark:border-border dark:bg-card'>
              <p className='text-[13px] font-semibold text-slate-700 dark:text-slate-200'>
                {cfg.button_label ?? cfg.label ?? 'View'}
              </p>
              <button
                type='button'
                onClick={() => setOpen(false)}
                className='rounded px-2 py-1 text-[12px] text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-muted'
              >
                Close
              </button>
            </div>
            <div className='min-h-0 flex-1 overflow-auto'>
              <QueryWidgetInner config={inner} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** The full query-widget surface (filters, stats, table, row actions, drill
 *  sheets) — shared by page renderers and nested drill sheets. A config with
 *  display:'drawer' renders as a lone trigger button instead. */
export function QueryWidgetView({ config }: { config: QueryWidgetConfig }) {
  if ((config as { display?: string }).display === 'drawer') {
    return <QueryDrawerButton cfg={config} />
  }
  return <QueryWidgetInner config={config} />
}

function QueryWidgetInner({ config: cfg }: { config: QueryWidgetConfig }) {
  const client = useNivaroClient()
  const drill = useDrilldown()
  const [pickerRow, setPickerRow] = useState<Record<string, unknown> | null>(null)
  const [matrixScopeId, setMatrixScopeId] = useState<unknown>(null)
  const [sheetState, setSheetState] = useState<{
    def: SheetRuntimeDef
    row: Record<string, unknown> | null
    totalCount?: number | null
  } | null>(null)
  const [filterSel, setFilterSel] = useState<Record<string, Array<Record<string, unknown>>>>(() =>
    defaultFilterSelection(cfg.filters)
  )
  // Filters the address set to "All" on purpose (`?fy=`) — scope seeding
  // leaves them alone, as default_values already did.
  const [urlAll] = useState(() =>
    explicitAllUrlParams(cfg.filters, typeof window === 'undefined' ? '' : window.location.search)
  )
  // A person's filter change goes into the address for url_param filters —
  // replaceState keeps the router's own history entry (its state) intact.
  const changeFilter = (param: string, rows: Array<Record<string, unknown>>) => {
    const next = { ...filterSel, [param]: rows }
    setFilterSel(next)
    if (typeof window === 'undefined' || !(cfg.filters ?? []).some((f) => f.url_param)) return
    const search = filterSelectionToSearch(cfg.filters, next, window.location.search)
    if (search !== window.location.search)
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${search}${window.location.hash}`
      )
  }
  const [actionStatus, setActionStatus] = useState<string | null>(null)
  const [actionRun, setActionRun] = useState<ActionRunState | null>(null)
  const actionBusy = actionRun?.phase === 'running'
  const qcRef = useQueryClient()
  const pageLive = usePageLiveMeta()
  // Live elapsed ticker while an action runs — visible progress for the long
  // stored-proc actions (a recalculation can run for tens of seconds).
  useEffect(() => {
    if (actionRun?.phase !== 'running') return
    const t = window.setInterval(() => {
      setActionRun((cur) =>
        cur?.phase === 'running' ? { ...cur, elapsedMs: Date.now() - cur.startedAt } : cur
      )
    }, 250)
    return () => window.clearInterval(t)
  }, [actionRun?.phase])

  // Seed filters from the user's scope defaults/restrictions (Phase-2
  // semantics, same as CollectionBrowserView quick filters): config
  // default_values win, untouched filters matching a scope dimension pre-fill
  // once, and the first data fetch waits for seeding so it is already scoped.
  const { scopes, ready: scopesReady } = useMyScopes()
  const scopeSeededRef = useRef(false)
  const [scopeGateOpen, setScopeGateOpen] = useState(false)
  // Params whose selection came from default scopes, with the values seeded —
  // drives the visible "default" badge on the filter chip so seeding isn't
  // silent, and only while the selection is still that default.
  const [scopeSeeded, setScopeSeeded] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (scopeSeededRef.current) return
    if (!scopesReady) return
    scopeSeededRef.current = true
    const specs = (cfg.filters ?? []).filter(
      (f) => !(filterSel[f.param] ?? []).length && !urlAll.has(f.param)
    )
    if (!scopes || !specs.length) {
      setScopeGateOpen(true)
      return
    }
    void (async () => {
      try {
        const patch: Record<string, Array<Record<string, unknown>>> = {}
        for (const f of specs) {
          const dim = matchScopeDimension(scopes, { key: f.param, collection: f.collection })
          if (!dim) continue
          const ids = effectiveScopeSeedIds(scopes, dim.name)
          if (!ids.length) continue
          const vf = f.value_field ?? 'id'
          const values = await translateScopeValues(
            client as unknown as { request: (c: unknown) => Promise<unknown> },
            dim,
            ids,
            vf
          )
          if (values.length) {
            const rows = values.map((v, i) => ({ [vf]: v, id: ids[i] }))
            patch[f.param] = f.single ? rows.slice(0, 1) : rows
          }
        }
        if (Object.keys(patch).length) {
          setFilterSel((p) => {
            const next = { ...p }
            for (const [k, v] of Object.entries(patch)) {
              if (!(next[k] ?? []).length) next[k] = v
            }
            return next
          })
          setScopeSeeded(
            new Map(
              Object.entries(patch).map(([k, rows]) => {
                const vf = (cfg.filters ?? []).find((f) => f.param === k)?.value_field ?? 'id'
                return [k, selectionSignature(rows, vf)]
              })
            )
          )
        }
      } finally {
        setScopeGateOpen(true)
      }
    })()
  }, [scopesReady, scopes, cfg.filters, filterSel, client, urlAll])
  const liveParams = useMemo(() => {
    const p: Record<string, unknown> = { ...(cfg.params ?? {}) }
    for (const f of cfg.filters ?? []) {
      const sel = filterSel[f.param] ?? []
      if (sel.length > 0)
        p[f.param] = sel.map((r) => String(r[f.value_field ?? 'id'] ?? '')).join(',')
    }
    return p
  }, [cfg.params, cfg.filters, filterSel])
  // A person's filter edits settle before the query runs: unticking one type
  // and ticking another was two full runs (5–18 s each on the forecast grid).
  // While an option list is open the query waits for the list to close (or a
  // long pause); the first, seeded load runs at once.
  const [openFilters, setOpenFilters] = useState<ReadonlySet<string>>(new Set())
  const editedRef = useRef(false)
  const liveParamsJson = JSON.stringify(liveParams)
  const settledParamsJson = useDebounced(
    liveParamsJson,
    !editedRef.current ? 0 : openFilters.size > 0 ? FILTER_OPEN_SETTLE_MS : FILTER_SETTLE_MS
  )
  // Before any edit (defaults, scope seeding) the query follows at once.
  const queryParamsJson = editedRef.current ? settledParamsJson : liveParamsJson
  // What the shown data was asked with — the stat strip, pivots and sheets read it.
  const effectiveParams = useMemo(
    () => JSON.parse(queryParamsJson) as Record<string, unknown>,
    [queryParamsJson]
  )
  // isPending, NOT isLoading: while the scope gate holds `enabled: false`,
  // isLoading is false (pending-but-not-fetching), so the widget fell through
  // and flashed "No data" before the gate opened and the loader appeared.
  // isPending stays true from mount until data actually lands; the gate always
  // settles (it opens on scope errors too), so this cannot spin forever.
  // The whole envelope is kept, not just the rows: a cached figure has to be
  // able to say how old it is, otherwise the viewer cannot tell a live number
  // from one several minutes stale.
  const forceRefreshRef = useRef(false)
  const {
    data: envelope,
    isPending,
    error,
    refetch,
    isFetching,
    isPlaceholderData
  } = useQuery<CustomQueryEnvelope>({
    queryKey: ['page-renderer-query', cfg.query_slug, queryParamsJson],
    queryFn: () => {
      const refresh = forceRefreshRef.current
      forceRefreshRef.current = false
      return client.request<CustomQueryEnvelope>(
        post(`/custom-queries/${cfg.query_slug}/execute`, {
          params: effectiveParams,
          ...(refresh ? { refresh: true } : {})
        })
      )
    },
    enabled: !!cfg.query_slug && scopeGateOpen,
    staleTime: 60_000,
    meta: pageLive,
    // A filter change (FY, zone) keeps the table on screen, dimmed, until the
    // new answer lands: swapping it for the loader unmounted QueryTable and
    // reset its view state — "Hide empty rows" switched itself off (L13).
    // Only the same query's answer stands in; another slug starts fresh.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === cfg.query_slug ? prev : undefined
  })
  const data = envelope?.data
  const refetching = isPlaceholderData && isFetching
  const refreshNow = useCallback(() => {
    forceRefreshRef.current = true
    void refetch()
  }, [refetch])
  const isLoading = isPending
  if (!cfg.query_slug) return <div className='p-3 text-[12px] text-slate-400'>Set a query slug</div>
  // Widget actions (e.g. "Run recalculation") run through a styled dialog:
  // confirm → live run timer → result summary — replacing window.confirm and
  // giving long stored-proc runs visible progress instead of a frozen button.
  const runAction = (a: NonNullable<QueryWidgetConfig['actions']>[number]) => {
    const params: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(a.params ?? {})) {
      const r = resolveSheetValue(v, null, data ?? [], effectiveParams, filterSel, cfg.filters)
      if (r === undefined) {
        setActionStatus(`Select a value for "${k}" first`)
        return
      }
      params[k] = r
    }
    const confirmText = a.confirm?.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''))
    const run: ActionRunState = {
      action: a,
      params,
      phase: confirmText ? 'confirm' : 'running',
      confirmText: confirmText ?? null,
      startedAt: Date.now(),
      elapsedMs: 0
    }
    setActionRun(run)
    if (!confirmText) void executeAction(run)
  }
  const executeAction = async (run: ActionRunState) => {
    const startedAt = Date.now()
    setActionRun({ ...run, phase: 'running', startedAt, elapsedMs: 0 })
    try {
      const res = (await client.request(
        post(`/custom-queries/${run.action.query_slug}/execute`, { params: run.params })
      )) as { data?: Array<Record<string, unknown>> }
      const rows = Array.isArray(res?.data) ? res.data : []
      setActionRun((cur) =>
        cur && cur.action === run.action
          ? {
              ...cur,
              phase: 'done',
              elapsedMs: Date.now() - startedAt,
              resultRows: rows.length,
              resultSample: rows[0] ?? null
            }
          : cur
      )
      setActionStatus(
        `${run.action.success_message ?? `${run.action.label} completed`} · ${fmtElapsed(Date.now() - startedAt)}`
      )
      // A run typically mutates what the widget shows — refresh it.
      void qcRef.invalidateQueries({ queryKey: ['page-renderer-query', cfg.query_slug] })
    } catch (err) {
      const message = userErrorMessage(err, 'unknown error')
      setActionRun((cur) =>
        cur && cur.action === run.action
          ? { ...cur, phase: 'error', elapsedMs: Date.now() - startedAt, error: message }
          : cur
      )
      setActionStatus(`${run.action.label} failed: ${message}`)
    }
  }
  const cacheStamp = (
    <LiveCacheStamp
      scope={`query:${cfg.query_slug}`}
      envelope={envelope}
      onRefresh={refreshNow}
      refreshing={isFetching && !isPending}
      className='ml-auto'
    />
  )
  const filterBar =
    (cfg.filters && cfg.filters.length > 0) || cfg.actions?.length || envelope?.cache_ttl ? (
      <div className='flex flex-wrap items-center gap-2 pb-2'>
        {(cfg.filters ?? []).map((f) => {
          const dim = matchScopeDimension(scopes, { key: f.param, collection: f.collection })
          const restrictedIds = dim ? (scopes?.restricted[dim.name] ?? []) : []
          return (
            <QueryFilterSelect
              key={f.param}
              filter={f}
              selected={filterSel[f.param] ?? []}
              allowedIds={restrictedIds.length > 0 ? restrictedIds : undefined}
              scopeDefault={
                scopeSeeded.has(f.param) &&
                scopeSeeded.get(f.param) ===
                  selectionSignature(filterSel[f.param] ?? [], f.value_field ?? 'id')
              }
              onChange={(rows) => {
                editedRef.current = true
                changeFilter(f.param, rows)
              }}
              onOpenChange={(isOpen) =>
                setOpenFilters((cur) => {
                  if (cur.has(f.param) === isOpen) return cur
                  const next = new Set(cur)
                  if (isOpen) next.add(f.param)
                  else next.delete(f.param)
                  return next
                })
              }
            />
          )
        })}
        {(cfg.actions ?? []).map((a) => (
          <button
            key={a.label}
            type='button'
            disabled={actionBusy}
            onClick={() => void runAction(a)}
            className='ml-auto inline-flex h-8 items-center rounded-md bg-nvr-cyan px-3 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50'
          >
            {actionBusy ? 'Running…' : a.label}
          </button>
        ))}
        {actionStatus && <span className='text-[12px] text-slate-500'>{actionStatus}</span>}
        {cacheStamp}
      </div>
    ) : null
  const statStrip = cfg.stats?.length ? (
    <QueryStatStrip
      stats={cfg.stats}
      rows={data ?? []}
      effectiveParams={effectiveParams}
      loading={isLoading || refetching}
      zeroDash={!!cfg.table?.zero_dash}
    />
  ) : null
  if (isLoading)
    return (
      <div className='p-3'>
        {filterBar}
        {statStrip}
        <LoadingRows />
      </div>
    )
  if (error)
    return (
      <div className='p-3'>
        {filterBar}
        <WidgetError error={error} unresolved={cfg.unresolved_params} />
      </div>
    )
  const rc = cfg.row_click
  const openSheet = (
    def: QuerySheetDef,
    row: Record<string, unknown> | null,
    // Totals-row drill: the rows on screen (searched / hide-empty) the total
    // adds up. Without them (an older caller) the whole result stands in.
    visibleRows?: Array<Record<string, unknown>>
  ) => {
    const totalOf = row ? null : (visibleRows ?? data ?? [])
    const resolve = (c: Record<string, unknown>) =>
      resolveSheetConfig(
        c as QueryWidgetConfig,
        row,
        data ?? [],
        effectiveParams,
        filterSel,
        cfg.filters,
        totalOf
      ) as Record<string, unknown>
    const r = resolveSheetDef(def as SheetDefInput, resolve)
    const resolvedTabs: ResolvedSheetTab[] = r.resolvedTabs.map((t) => {
      if ('matrix' in t) {
        const initialScope: Record<string, unknown> = {}
        for (const [field, src] of Object.entries(t.matrix.scope)) {
          initialScope[field] = src.startsWith('$row.') ? row?.[src.slice('$row.'.length)] : src
        }
        return {
          label: t.label,
          matrix: { config: t.matrix.config as unknown as MatrixEditorConfig, initialScope }
        }
      }
      return { label: t.label, note: t.note, config: t.config as QueryWidgetConfig }
    })
    setSheetState({
      def: {
        ...def,
        resolvedTabs,
        header: r.header
          ? {
              config: r.header.config as QueryWidgetConfig,
              stats: r.header.stats as QueryWidgetStat[],
              asOf: r.header.asOf,
              note: r.header.note
            }
          : null,
        initialTab: r.initialTab
      },
      row,
      totalCount: totalOf ? totalOf.length : null
    })
  }
  const handleRow = rc
    ? (row: Record<string, unknown>) => {
        if (rc.picker) setPickerRow(row)
        else if (rc.sheet) openSheet(rc.sheet, row)
        else if (rc.matrix && row.id != null) setMatrixScopeId(row.id)
        else if (rc.drill) {
          const target = resolveRowDrill(rc.drill, row)
          if (target)
            drill?.open({
              collection: target.collection,
              itemId: target.itemId,
              layoutId: rc.drill.layout_id,
              width: rc.drill.width
            })
        }
      }
    : undefined
  const cellDrill = cfg.table?.pivot?.cell_drill
  const openCellDrill = cellDrill
    ? (cell: PivotCellClick) => {
        const view = cellDrillView(cellDrill, cell, (v) =>
          resolveSheetValue(v, cell.row, data ?? [], effectiveParams, filterSel, cfg.filters)
        )
        setSheetState({
          def: {
            title: view.title,
            width: cellDrill.width ?? 640,
            resolvedTabs: [{ label: 'Detail', note: view.note, config: view.config }],
            header: null,
            initialTab: 0
          },
          row: null
        })
      }
    : undefined
  const rowActions = cfg.row_actions?.length
    ? cfg.row_actions.map((a) => ({
        label: a.label,
        onClick: (
          row: Record<string, unknown> | null,
          visibleRows?: Array<Record<string, unknown>>
        ) => openSheet(a.sheet, row, visibleRows)
      }))
    : undefined
  return (
    <div
      className={
        cfg.table?.sticky
          ? // Sticky grids own their scroll: filters/stats stay pinned above a
            // scrolling table region (header/first-column/totals pin inside it).
            'flex h-full min-h-0 flex-col overflow-hidden p-3'
          : 'h-full overflow-auto p-3'
      }
    >
      {filterBar}
      {cfg.note?.trim() && (
        <p
          data-query-note
          className='mb-2 shrink-0 text-[11.5px] leading-snug text-slate-500 dark:text-slate-400'
        >
          {cfg.note}
        </p>
      )}
      {statStrip}
      <div
        data-qt-refetching={refetching ? '' : undefined}
        aria-busy={refetching || undefined}
        className={`transition-opacity ${refetching ? 'opacity-60' : ''} ${cfg.table?.sticky ? 'flex min-h-0 flex-1 flex-col' : ''}`.trim()}
      >
        <QueryTable
          rows={data ?? []}
          config={
            // Current-month highlight only applies when the selected year param
            // IS the current year — otherwise strip it.
            cfg.table?.highlight_group && cfg.table.highlight_year_param
              ? Number(
                  String(effectiveParams[cfg.table.highlight_year_param] ?? '').split(',')[0]
                ) === new Date().getFullYear()
                ? cfg.table
                : { ...cfg.table, highlight_group: undefined }
              : cfg.table
          }
          onRowClick={handleRow}
          rowActions={rowActions}
          onCellClick={openCellDrill}
          emptyText={cfg.empty_label}
          pivotYear={
            cfg.table?.pivot?.year_param
              ? Number(String(effectiveParams[cfg.table.pivot.year_param] ?? '').split(',')[0]) ||
                undefined
              : undefined
          }
        />
      </div>
      {rc?.picker && pickerRow && (
        <div
          className='fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-32'
          onClick={() => setPickerRow(null)}
        >
          <div
            className='w-[420px] rounded-lg border border-slate-200 bg-white p-4 shadow-xl dark:border-border dark:bg-background'
            onClick={(e) => e.stopPropagation()}
          >
            <p className='mb-2 text-[13px] font-semibold text-slate-700 dark:text-slate-200'>
              {rc.picker.title ?? 'Choose a record'}
            </p>
            <RelationCombobox
              collection={rc.picker.collection}
              value={null}
              onChange={(id: unknown) => {
                setPickerRow(null)
                if (id == null) return
                if (rc.matrix) {
                  setMatrixScopeId(id)
                  return
                }
                drill?.open({
                  collection: rc.drill?.collection ?? rc.picker?.collection ?? '',
                  itemId: String(id),
                  layoutId: rc.drill?.layout_id,
                  width: rc.drill?.width
                })
              }}
              extraFilter={resolveRowTokens(rc.picker.filter, pickerRow, filterSel, cfg.filters)}
              placeholder='Search…'
            />
            <button
              type='button'
              onClick={() => setPickerRow(null)}
              className='mt-3 h-7 rounded px-2 text-[12px] text-slate-500 hover:text-slate-700'
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {rc?.matrix && matrixScopeId != null && (
        <MatrixSheet
          config={rc.matrix.config}
          initialScope={{ [rc.matrix.scope_field]: matrixScopeId }}
          width={rc.matrix.width}
          title={rc.matrix.title}
          onClose={() => setMatrixScopeId(null)}
        />
      )}
      {sheetState && (
        <QuerySheet
          def={sheetState.def}
          row={sheetState.row}
          totalCount={sheetState.totalCount}
          onClose={() => setSheetState(null)}
        />
      )}
      {actionRun && (
        <ActionRunDialog
          run={actionRun}
          onConfirm={() => void executeAction(actionRun)}
          onClose={() => {
            // Running actions keep going server-side; closing just hides the
            // dialog — the inline status line still reports the outcome.
            setActionRun(null)
          }}
        />
      )}
    </div>
  )
}

// ─── Widget action run dialog ─────────────────────────────────────────────────

interface ActionRunState {
  action: { label: string; query_slug: string; success_message?: string }
  params: Record<string, unknown>
  confirmText: string | null
  phase: 'confirm' | 'running' | 'done' | 'error'
  startedAt: number
  elapsedMs: number
  resultRows?: number
  resultSample?: Record<string, unknown> | null
  error?: string
}

const fmtElapsed = (ms: number) =>
  ms < 60_000
    ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
    : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`

function ActionRunDialog({
  run,
  onConfirm,
  onClose
}: {
  run: ActionRunState
  onConfirm: () => void
  onClose: () => void
}) {
  const paramEntries = Object.entries(run.params)
  return createPortal(
    <>
      <div
        role='presentation'
        className='fixed inset-0 z-40 bg-slate-950/40'
        onClick={run.phase === 'running' ? undefined : onClose}
      />
      <div
        role='dialog'
        aria-label={run.action.label}
        aria-busy={run.phase === 'running'}
        className='fixed left-1/2 top-[24vh] z-50 w-[min(400px,92vw)] -translate-x-1/2 rounded-xl border border-slate-200 bg-white p-4 shadow-2xl dark:border-border dark:bg-card'
      >
        <p className='text-[13.5px] font-semibold text-slate-900 dark:text-foreground'>
          {run.action.label}
        </p>

        {paramEntries.length > 0 && (
          <dl className='mt-2 space-y-0.5 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11.5px] dark:bg-muted'>
            {paramEntries.map(([k, v]) => (
              <div key={k} className='flex gap-2'>
                <dt className='text-slate-500 dark:text-slate-400'>{titleCase(k)}</dt>
                <dd className='ml-auto font-medium tabular-nums text-slate-800 dark:text-slate-100'>
                  {typeof v === 'number'
                    ? formatFieldNumber(v, { field: k }) || String(v)
                    : String(v)}
                </dd>
              </div>
            ))}
          </dl>
        )}

        {run.phase === 'confirm' && (
          <>
            <p className='mt-2 text-[12.5px] text-slate-600 dark:text-slate-300'>
              {run.confirmText}
            </p>
            <div className='mt-3 flex gap-2'>
              <button
                type='button'
                onClick={onConfirm}
                className='h-8 flex-1 rounded-md bg-nvr-cyan text-[12.5px] font-semibold text-white hover:opacity-90'
              >
                Run
              </button>
              <button
                type='button'
                onClick={onClose}
                className='h-8 rounded-md border border-slate-200 px-3 text-[12.5px] font-medium text-slate-600 dark:border-border dark:text-slate-300'
              >
                Cancel
              </button>
            </div>
          </>
        )}

        {run.phase === 'running' && (
          <div className='mt-3 flex items-center gap-2.5 text-[12.5px] text-slate-600 dark:text-slate-300'>
            <span className='h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-nvr-cyan border-t-transparent' />
            Running… <span className='tabular-nums'>{fmtElapsed(run.elapsedMs)}</span>
          </div>
        )}

        {run.phase === 'done' && (
          <>
            <p className='mt-2 text-[12.5px] font-medium text-emerald-600 dark:text-emerald-400'>
              {run.action.success_message ?? 'Completed'} · {fmtElapsed(run.elapsedMs)}
            </p>
            {run.resultRows != null && run.resultRows > 0 && run.resultSample && (
              <dl className='mt-2 max-h-40 space-y-0.5 overflow-y-auto rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11.5px] dark:bg-muted'>
                {Object.entries(run.resultSample)
                  .slice(0, 8)
                  .map(([k, v]) => (
                    <div key={k} className='flex gap-2'>
                      <dt className='text-slate-500 dark:text-slate-400'>{titleCase(k)}</dt>
                      <dd className='ml-auto font-medium tabular-nums text-slate-800 dark:text-slate-100'>
                        {typeof v === 'number'
                          ? formatFieldNumber(v, { field: k }) || String(v)
                          : String(v ?? '—')}
                      </dd>
                    </div>
                  ))}
                {run.resultRows > 1 && (
                  <p className='pt-0.5 text-slate-400'>
                    …{formatNumber(run.resultRows)} result rows
                  </p>
                )}
              </dl>
            )}
            <button
              type='button'
              onClick={onClose}
              className='mt-3 h-8 w-full rounded-md border border-slate-200 text-[12.5px] font-medium text-slate-600 dark:border-border dark:text-slate-300'
            >
              Close
            </button>
          </>
        )}

        {run.phase === 'error' && (
          <>
            <p className='mt-2 text-[12.5px] font-medium text-red-600 dark:text-red-400'>
              Failed after {fmtElapsed(run.elapsedMs)}: {run.error}
            </p>
            <div className='mt-3 flex gap-2'>
              <button
                type='button'
                onClick={onConfirm}
                className='h-8 flex-1 rounded-md bg-nvr-cyan text-[12.5px] font-semibold text-white hover:opacity-90'
              >
                Retry
              </button>
              <button
                type='button'
                onClick={onClose}
                className='h-8 rounded-md border border-slate-200 px-3 text-[12.5px] font-medium text-slate-600 dark:border-border dark:text-slate-300'
              >
                Close
              </button>
            </div>
          </>
        )}
      </div>
    </>,
    document.body
  )
}

// ─── Widget body dispatch ─────────────────────────────────────────────────────

function WidgetBody({ slug, widget }: { slug: string; widget: PageRendererWidget }) {
  switch (widget.type) {
    case 'table':
      return <TableWidgetBody slug={slug} widget={widget} />
    case 'kpi':
      return <KpiWidgetBody slug={slug} widget={widget} />
    case 'markdown':
      return (
        <MarkdownBody content={String((widget.config as { content?: string })?.content ?? '')} />
      )
    case 'iframe':
      return <IframeWidgetBody widget={widget} />
    case 'query':
      return <QueryWidgetBody widget={widget} />
    case 'matrix':
      return <MatrixWidgetBody widget={widget} />
    case 'record-grid':
      return <RecordGridWidgetBody widget={widget} />
    case 'recent-activity':
      return <ActivityWidgetBody slug={slug} widget={widget} />
    default:
      return <div className='p-3 text-[12px] text-slate-400'>Unknown widget</div>
  }
}

// ─── Page renderer ────────────────────────────────────────────────────────────

export interface PageRendererProps {
  /** nivaro_pages slug to render. */
  slug: string
  /** Hide the page-name header row (host renders its own chrome). */
  hideHeader?: boolean
  className?: string
  /**
   * Collections the page's figures are computed from. Set, the query and widget figures
   * refresh when one of them changes (coalesced, at most every `liveGapMs`, spread over a few
   * seconds across viewers) and changed figures fade in. Absent: no live refresh (as before).
   */
  liveReads?: string[]
  /** Least time between two live refreshes of one figure (default 15 s). */
  liveGapMs?: number
}

export function PageRenderer({
  slug,
  hideHeader,
  className,
  liveReads,
  liveGapMs
}: PageRendererProps) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const readsKey = (liveReads ?? []).filter(Boolean).join(',')
  const liveMeta = useMemo<LiveQueryMeta | null>(
    () =>
      readsKey
        ? {
            reads: readsKey.split(','),
            minGapMs: liveGapMs ?? 15_000,
            // Server-cached figures are dropped a moment after the write (a few seconds'
            // window): read after that, and spread the viewers out.
            delayMs: 3500,
            jitterMs: 3000
          }
        : null,
    [readsKey, liveGapMs]
  )
  // Changed figures fade in after a live refresh (never on first load, never in an editor).
  const [liveArm, setLiveArm] = useState(0)
  useEffect(() => {
    if (!liveMeta) return
    return qc.getQueryCache().subscribe((e) => {
      if (e.type !== 'updated' || e.action.type !== 'success') return
      const q = e.query
      if (!PAGE_LIVE_HEADS.has(String(q.queryKey[0])) || q.state.dataUpdateCount < 2) return
      setLiveArm(Date.now())
    })
  }, [qc, liveMeta])
  const fadeRef = useLiveFade(liveArm, { enabled: !!liveMeta })
  const { isAdmin } = useItemEditAuth()
  const outerDrill = useDrilldown()
  // The stack for the sheet PageRenderer hosts itself (see the outerDrill guard
  // below). It lives in the host's overlay history when one is provided, so the
  // browser's Back button steps down a drill level instead of abandoning the
  // page behind the sheet; without a host adapter this is plain state and
  // behaves exactly as it did.
  const drill = useOverlayState<DrilldownTarget[]>('drill.page')
  const drillStack = drill.value
  const {
    data: page,
    isLoading,
    error
  } = useQuery<PageRendererPage>({
    queryKey: ['page-renderer', slug],
    queryFn: () =>
      client.request<{ data: PageRendererPage }>(get(`/pages/${slug}`)).then((r) => r.data),
    enabled: !!slug,
    retry: false
  })

  if (isLoading) {
    return (
      <div className={className ?? 'p-6'}>
        <LoadingRows />
      </div>
    )
  }
  if (error || !page) {
    return (
      <div
        className={`flex flex-col items-center justify-center p-10 text-center ${className ?? ''}`}
      >
        <p className='text-sm font-medium text-slate-600 dark:text-slate-300'>Page not found</p>
        <p className='mt-1 text-xs text-slate-400'>
          This page does not exist or you do not have access to it.
        </p>
      </div>
    )
  }

  const columns = page.layout?.columns ?? 12
  // `admin_only` widgets (budget setup editors) are for administrators only.
  const widgets = visiblePageWidgets(page.layout?.widgets ?? [], isAdmin)

  // Bands occupied only by chromeless drawer buttons collapse out of the
  // fixed-height grid into a compact flex toolbar row (mirrors PageView).
  const isToolbarBtn = (w: PageRendererWidget) =>
    (w.type === 'matrix' || w.type === 'query' || w.type === 'record-grid') &&
    (w.config as { display?: string })?.display === 'drawer'
  const toolbarYs = [...new Set(widgets.filter(isToolbarBtn).map((w) => w.y))]
    .filter((y) => widgets.every((w) => isToolbarBtn(w) || y < w.y || y >= w.y + Math.max(w.h, 1)))
    .sort((a, b) => a - b)
  const toolbarRows = toolbarYs.map((y) => ({
    y,
    items: widgets.filter((w) => w.y === y && isToolbarBtn(w)).sort((a, b) => a.x - b.x)
  }))
  const gridWidgets = widgets.filter((w) => !(isToolbarBtn(w) && toolbarYs.includes(w.y)))
  const yShift = (y: number) => y - toolbarYs.filter((ty) => ty < y).length

  const fillWidget = gridWidgets.find((w) => (w.config as { full_height?: boolean })?.full_height)

  const body = (
    <div ref={fadeRef} className={`flex h-full min-h-0 flex-col ${className ?? ''}`}>
      {!hideHeader && (
        <div className='shrink-0 pb-4'>
          <h1 className='text-lg font-semibold text-slate-900 dark:text-slate-100'>{page.name}</h1>
        </div>
      )}
      <div className={`min-h-0 flex-1 overflow-y-auto ${fillWidget ? 'flex flex-col' : ''}`}>
        {widgets.length === 0 ? (
          <p className='p-6 text-center text-[13px] text-slate-400'>
            This page has no widgets yet.
          </p>
        ) : (
          <>
            {toolbarRows.map((row) => (
              <div key={row.y} className='mb-3 flex shrink-0 flex-wrap items-center gap-2'>
                {row.items.map((w) => (
                  <WidgetBody key={w.id} slug={page.slug} widget={w} />
                ))}
              </div>
            ))}
            <div
              // Same sizing rules as the admin PageView: a full_height widget
              // needs a DEFINITE grid height so its final 1fr band resolves to
              // leftover space instead of growing to content.
              className={fillWidget ? 'grid min-h-0 flex-1 gap-4' : 'grid gap-4'}
              style={{
                gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                // repeat(0, …) is INVALID CSS (count must be ≥1) and drops the
                // whole declaration — a fill widget in the first row band emits
                // just the stretching track.
                ...(fillWidget
                  ? {
                      gridTemplateRows: `${yShift(fillWidget.y) > 0 ? `repeat(${yShift(fillWidget.y)}, ${ROW_HEIGHT}px) ` : ''}minmax(${ROW_HEIGHT * 3}px, 1fr)`
                    }
                  : {}),
                gridAutoRows: `${ROW_HEIGHT}px`
              }}
            >
              {gridWidgets.map((w) => {
                const chromeless =
                  (w.type === 'matrix' || w.type === 'query' || w.type === 'record-grid') &&
                  (w.config as { display?: string })?.display === 'drawer'
                const fills = w === fillWidget
                return (
                  <div
                    key={w.id}
                    className={
                      chromeless
                        ? 'flex min-h-0 flex-col'
                        : 'flex min-h-0 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm dark:border-border dark:bg-card'
                    }
                    style={{
                      gridColumn: `${Math.min(w.x, columns - 1) + 1} / span ${Math.min(w.w, columns)}`,
                      gridRow: fills
                        ? `${yShift(w.y) + 1} / -1`
                        : `${yShift(w.y) + 1} / span ${Math.max(w.h, 1)}`
                    }}
                  >
                    {!chromeless &&
                      w.type !== 'kpi' &&
                      w.type !== 'markdown' &&
                      (w.config as { hide_label?: boolean })?.hide_label !== true && (
                        <div className='shrink-0 border-b border-slate-100 px-3 py-1.5 text-[11px] font-medium uppercase tracking-wide text-slate-400 dark:border-border'>
                          {String((w.config as { label?: string })?.label ?? '') ||
                            (typeof (w.config as { collection?: string })?.collection === 'string'
                              ? titleCase(String((w.config as { collection?: string }).collection))
                              : titleCase(w.type))}
                        </div>
                      )}
                    <div className='min-h-0 flex-1'>
                      <WidgetBody slug={page.slug} widget={w} />
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )

  const livePage = <PageLiveContext.Provider value={liveMeta}>{body}</PageLiveContext.Provider>
  // Host a drill sheet when the consumer didn't provide one.
  if (outerDrill) return livePage
  return (
    <DrilldownContext.Provider value={{ open: (t) => drill.push([t]) }}>
      {drillStack?.length ? (
        <RecordDrilldownSheet
          collection={drillStack[0].collection}
          itemId={drillStack[0].itemId}
          layoutId={drillStack[0].layoutId}
          width={drillStack[0].width}
          title={drillStack[0].title}
          stack={drillStack}
          onPush={(target) => drill.push([...drillStack, target])}
          onPop={() => drill.back()}
          // Explicit dismissal unwinds every level in one go.
          onClose={() => drill.back(drillStack.length)}
        />
      ) : null}
      {livePage}
    </DrilldownContext.Provider>
  )
}
