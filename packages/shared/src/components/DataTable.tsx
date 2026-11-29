import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronsUpDown,
  ChevronUp,
  Inbox,
  Pin,
  Search,
  X
} from 'lucide-react'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DATE_FILTER_OPS,
  type DateFilterOp,
  describeDateFilter,
  formatDateFilter,
  parseDateFilter
} from '../lib/date-filter'
import { useKeepRowCheckboxFocus } from '../lib/keep-row-focus'
import { selectAllToggle } from '../lib/multi-filter-options'
import {
  describeNumberFilter,
  formatNumberFilter,
  NUMBER_FILTER_OPS,
  type NumberFilterOp,
  parseNumberFilter
} from '../lib/number-filter'
import type { CascadeSelection } from '../lib/quick-filter-cascade'
import { ROW_SURFACE, ROW_SURFACE_HOVER, ROW_SURFACE_SELECTED } from '../lib/row-surface'
import { fitPins } from '../lib/table-pins'
import { useBelowMd } from '../lib/use-below-md'
import { cn, formatNumber } from '../lib/utils'
import { CellCopyLayer } from './CellCopyLayer'
import { EmptyState } from './EmptyState'
import { HScrollProxy } from './HScrollProxy'
import { PhonePager } from './list/PhonePager'
import { TableSkeletonRows } from './Skeletons'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from './ui/command'
import { Input } from './ui/input'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table'

// ─── Constants ────────────────────────────────────────────────────────────────

const SKELETON_ROWS = [1, 2, 3, 4, 5, 6, 7, 8]

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Column<T = Record<string, unknown>> {
  key: string
  header: React.ReactNode
  sortable?: boolean
  className?: string
  headerClassName?: string
  render?: (row: T, index: number) => React.ReactNode
  /** A column menu beside the header (e.g. the totals row choice, cbv/ColumnHeaderMenu); it
   *  stops its own clicks, and shows on header hover (`group/hcell`). */
  headerMenu?: React.ReactNode
}

/** Plain text of a header node (strings, numbers, nested elements). */
function nodeText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (typeof node === 'object' && 'props' in node)
    return nodeText((node as { props?: { children?: React.ReactNode } }).props?.children)
  return ''
}

/**
 * What a column's pin button calls it for a screen reader — the header a
 * person sees ("REQ $"), never the field path ("extra.requisition_amount",
 * army 8 b08-N3). A header with no text falls back to the path's last part
 * in words. Pure.
 */
export function pinColumnName(col: { key: string; header: React.ReactNode }): string {
  const text = nodeText(col.header).replace(/\s+/g, ' ').trim()
  if (text) return text
  const leaf = col.key.split('.').pop() ?? col.key
  const words = leaf.replace(/_/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : col.key
}

export interface FilterDef {
  key: string
  placeholder: string
  /** Defaults to 'select' — every existing FilterDef without this field keeps its current dropdown behavior unchanged. */
  type?: 'select' | 'text' | 'range' | 'combobox' | 'date' | 'number'
  /** Required when type is 'select' or omitted; static options for 'combobox'; ignored for 'text'/'range'. */
  /** `count` (optional) shows beside the option in facet dropdowns. */
  options?: { label: string; value: string; count?: number }[]
  /** 'combobox' only: server-backed autocomplete. Called (debounced) with the search
   *  text; overrides `options` when provided. */
  loadOptions?: (
    search: string,
    context?: { narrowBy: CascadeSelection[] }
  ) => Promise<{ label: string; value: string }[]>
  /** What this facet's values are (rows of `collection` by `field`): other facets' options
   *  cascade from its picks (Zone → its Regions). */
  cascade?: { collection: string; field: string }
  /** 'combobox' only: allow selecting multiple values (filter matches ANY of them). */
  multi?: boolean
  /** Options are narrowed to the viewer's restricted scope — renders an amber badge. */
  restricted?: boolean
  /** 'range' only: suffix shown in the summary ("38d", "12h"). */
  range_unit?: string
}

export interface DataTableProps<T = Record<string, unknown>> {
  columns: Column<T>[]
  rows: T[]
  rowKey?: (row: T, i: number) => string
  total: number
  page: number
  limit?: number
  isLoading?: boolean
  /** The rows are the previous query's answer (keepPreviousData) while the new one loads: the
   *  table body dims and is marked busy; the toolbar (search, filters) stays as it is. */
  isStale?: boolean
  isError?: boolean
  errorMessage?: string
  /** Shown as "Try again" on the error banner. */
  onRetry?: () => void
  sort?: string
  onSortChange?: (sort: string) => void
  onPageChange: (page: number) => void
  onRowClick?: (row: T) => void
  /** Right-click a row for its actions menu (host renders the menu). */
  onRowContextMenu?: (row: T, e: React.MouseEvent) => void
  searchValue?: string
  onSearchChange?: (val: string) => void
  searchPlaceholder?: string
  filterDefs?: FilterDef[]
  filterValues?: Record<string, string | string[]>
  onFilterChange?: (key: string, value: string | string[]) => void
  toolbarRight?: React.ReactNode
  emptyMessage?: React.ReactNode
  /** Suppress the inline filter-control row while keeping filterDefs available
   *  to the host (e.g. a page rendering its own filter rail). */
  hideFilterRow?: boolean
  /** Force single-line cells (whitespace-nowrap on every body cell) — hosts
   *  pair this with per-column truncation for dense, scannable tables. */
  nowrapCells?: boolean
  /** Row density: 'comfortable' (default, py-2 cells) or 'compact' (py-1). */
  density?: 'comfortable' | 'compact'
  /** Pin the selection checkbox (when present) and the first data column so
   *  they stay visible while the table scrolls horizontally. */
  pinFirstColumn?: boolean
  /** Per-column pinning (CollectionBrowserView parity). When provided (even
   *  empty), replaces `pinFirstColumn`: left-pinned columns render first,
   *  right-pinned last, sticky offsets come from live header-cell width
   *  measurement, and (with `onColumnPinChange`) every header grows a
   *  hover-revealed pin button cycling none → left → right → none. */
  columnPins?: Record<string, 'left' | 'right'>
  onColumnPinChange?: (key: string, pin: 'left' | 'right' | null) => void
  /** On a narrow desktop table, which right pins give way first (lib/table-pins.ts
   *  fitPins `rank`): lower ranks are released first. A pinned column whose cells on
   *  this page are all empty ("—", blank, or text marked `data-cell-empty`) is released
   *  before any other. Released columns scroll with the data columns; the view's
   *  pins are untouched. */
  pinKeepRank?: (key: string) => number
  /** Cap on the right pins alone, as a share of the visible width (fitPins `rightShare`). */
  pinRightShare?: number
  /** Render a compact per-column filter row under the headers — each column
   *  whose key matches a FilterDef gets that def's control inline (the
   *  CollectionBrowserView column-filter pattern). Independent of the
   *  toolbar/rail rendering controlled by `hideFilterRow`. */
  columnFilterRow?: boolean
  /** Always-visible draggable horizontal scrollbar under the table (the
   *  CollectionBrowserView HScrollProxy) — the native x-scrollbar is hidden
   *  and trackpad panning is translated by the proxy. */
  hScrollProxy?: boolean
  /** Minimum height for the table body region — keeps empty/short tables from
   *  collapsing to a sliver (empty message centers in the space). */
  minBodyHeight?: number
  /** Fill the parent's (bounded) height: rows scroll INSIDE the card under a
   *  sticky header, so the h-scroll proxy and pagination stay pinned in view
   *  instead of sitting below a page-tall table. Parent must give the card a
   *  definite height (flex chain with min-h-0). */
  fillHeight?: boolean
  /** Rendered inside the card, under the rows and the scroll proxy, above
   *  pagination — e.g. the row-colour legend (CollectionBrowserView parity). */
  footer?: React.ReactNode
  selectedIds?: string[]
  onSelectionChange?: (ids: string[]) => void
  /** Optional per-row class — e.g. at-risk background tinting. */
  rowClassName?: (row: T) => string | undefined
  /** Optional per-row drag props — rows dragged into Ask AI (#1886). */
  rowDragProps?: (row: T) => { draggable?: boolean; onDragStart?: (e: React.DragEvent) => void }
  /** Optional per-row tooltip — e.g. "Changed by Beth just now". */
  rowTitle?: (row: T) => string | undefined
  /** Grouped rendering: when set, `rows` is ignored for the body; each group renders
   *  a full-width header row followed by its rows (unless collapsed). Pagination hides. */
  rowGroups?: Array<{ key: string; header: React.ReactNode; rows: T[] }>
  collapsedGroups?: Set<string>
  onToggleGroup?: (key: string) => void
  /** Changes whenever a fresh result set lands (e.g. the query's dataUpdatedAt);
   *  the body remounts so rows replay their staggered enter animation. */
  enterKey?: string | number
  /** Keyboard rows (army 11 N10): set to make each row ONE Tab stop (roving — the
   *  active row is tabbable, the others are reached with the arrow keys the host
   *  handles), announced as current; Enter on the focused row runs onRowClick. */
  onRowFocus?: (row: T) => void
  /** rowKey of the active (highlighted) row for the roving tab stop. */
  activeRowKey?: string | null
  /** Accessible name of a focusable row (e.g. its record id and title). */
  rowAriaLabel?: (row: T) => string | undefined
  /**
   * Totals row (2026-11-14): a footer row that stays at the bottom of the scrolling rows,
   * one cell per column (`cells[key]`, absent = empty); `label` fills the first empty data
   * cell ("Σ totals"). Hidden while grouped, loading or empty.
   */
  totalsRow?: { cells: Record<string, React.ReactNode>; label?: React.ReactNode }
}

// ─── Sort helpers ─────────────────────────────────────────────────────────────

function getSortField(sort: string): string {
  return sort.startsWith('-') ? sort.slice(1) : sort
}

function getSortDir(sort: string): 'asc' | 'desc' | null {
  if (!sort) return null
  return sort.startsWith('-') ? 'desc' : 'asc'
}

function nextSort(current: string, field: string): string {
  const currentField = getSortField(current)
  const currentDir = getSortDir(current)
  if (currentField !== field || !current) return field // not sorted by this field → asc
  if (currentDir === 'asc') return `-${field}` // asc → desc
  return '' // desc → clear
}

/**
 * Value lists match by contains, every typed word somewhere in the label — cmdk's
 * default fuzzy score listed 23 names without "ARMY" in them for "ARMY" (army 9 b08
 * N-R9-5); the global search and pickers already match this way.
 */
export function containsFilter(value: string, search: string): number {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return 1
  const hay = value.toLowerCase()
  return terms.every((t) => hay.includes(t)) ? 1 : 0
}

/** aria-sort for a sortable column under the current sort string (`field` / `-field`). */
export function ariaSortFor(sort: string, field: string): 'ascending' | 'descending' | 'none' {
  if (!sort || getSortField(sort) !== field) return 'none'
  return getSortDir(sort) === 'desc' ? 'descending' : 'ascending'
}

/** A header that is plain text can sit inside a sort button (no nested controls). */
function sortHeaderIsText(header: unknown): boolean {
  return typeof header === 'string' || typeof header === 'number'
}

// ─── Sort icon ────────────────────────────────────────────────────────────────

function SortIcon({ field, sort }: { field: string; sort: string }) {
  const currentField = getSortField(sort)
  const dir = getSortDir(sort)
  if (currentField !== field || !sort) {
    return <ChevronsUpDown className='ml-1 inline h-3 w-3 shrink-0 text-slate-300' />
  }
  // One glyph that rotates between asc/desc, instead of swapping icons.
  return (
    <ChevronUp
      className={cn(
        'ml-1 inline h-3 w-3 shrink-0 text-nvr-cyan transition-transform duration-200',
        dir === 'desc' && 'rotate-180'
      )}
    />
  )
}

// ─── Filter combobox ──────────────────────────────────────────────────────────
// Searchable single-select filter. Static `options` filter client-side via cmdk;
// `loadOptions` swaps to server-backed autocomplete (250ms debounce) for large
// datasets (relation targets). Value is the option value; label is remembered so
// an async-selected option still displays after its options page is gone.

function FilterCombobox({
  def,
  value,
  onChange
}: {
  def: FilterDef
  value: string | string[]
  onChange: (value: string | string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [asyncOptions, setAsyncOptions] = useState<{ label: string; value: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [labelCache, setLabelCache] = useState<Record<string, string>>({})
  const requestSeq = useRef(0)

  const isAsync = !!def.loadOptions
  const selected = Array.isArray(value) ? value : value === '' ? [] : [value]

  useEffect(() => {
    if (!isAsync || !open) return
    const seq = ++requestSeq.current
    setLoading(true)
    const timer = setTimeout(
      () => {
        def
          .loadOptions?.(search)
          .then((opts) => {
            if (requestSeq.current === seq) setAsyncOptions(opts)
          })
          .catch(() => {
            if (requestSeq.current === seq) setAsyncOptions([])
          })
          .finally(() => {
            if (requestSeq.current === seq) setLoading(false)
          })
      },
      search ? 250 : 0
    )
    return () => clearTimeout(timer)
    // biome-ignore lint/correctness/useExhaustiveDependencies: def identity is unstable per render; keyed on search/open
  }, [search, open, isAsync])

  const options = isAsync ? asyncOptions : (def.options ?? [])
  const labelFor = (v: string) =>
    options.find((o) => o.value === v)?.label ??
    (def.options ?? []).find((o) => o.value === v)?.label ??
    labelCache[v] ??
    v
  const currentLabel =
    selected.length === 0
      ? null
      : selected.length === 1
        ? labelFor(selected[0])
        : `${labelFor(selected[0])} +${selected.length - 1}`

  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o)
        if (!o) setSearch('')
      }}
    >
      <PopoverTrigger asChild>
        <button
          type='button'
          className={cn(
            'flex h-8 w-40 items-center justify-between rounded-md border border-slate-200 bg-slate-50 px-2.5 text-[13px] dark:border-border dark:bg-muted/40',
            currentLabel ? 'text-slate-800 dark:text-foreground' : 'text-slate-500'
          )}
        >
          <span className='truncate'>{currentLabel ?? def.placeholder}</span>
          <span className='ml-1 flex shrink-0 items-center gap-0.5'>
            {selected.length > 0 && (
              // biome-ignore lint/a11y/useKeyWithClickEvents: auxiliary clear affordance; Esc + reselect cover keyboard
              <span
                role='button'
                tabIndex={-1}
                aria-label='Clear filter'
                onClick={(e) => {
                  e.stopPropagation()
                  onChange(def.multi ? [] : '')
                }}
                className='rounded p-0.5 text-slate-400 hover:text-slate-600'
              >
                <X className='h-3 w-3' />
              </span>
            )}
            <ChevronsUpDown className='h-3 w-3 text-slate-400' />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent className='w-[240px] p-0' align='start'>
        <Command shouldFilter={!isAsync} filter={containsFilter}>
          <CommandInput
            placeholder='Search…'
            className='h-8 text-[12px]'
            value={search}
            onValueChange={setSearch}
          />
          {def.multi &&
            (() => {
              // Acts on the options shown: cmdk narrows static lists by the
              // same contains test, a loadOptions list is the server's answer.
              const shown = isAsync
                ? options
                : options.filter((o) => !search || containsFilter(o.label, search) > 0)
              if (shown.length < 2) return null
              const { allSelected, next } = selectAllToggle(
                shown.map((o) => o.value),
                selected
              )
              return (
                // A plain button, not a cmdk item: Enter keeps picking the top match.
                <button
                  type='button'
                  data-filter-select-all
                  onClick={() => {
                    setLabelCache((prev) => {
                      const add: Record<string, string> = {}
                      for (const o of shown) add[o.value] = o.label
                      return { ...prev, ...add }
                    })
                    onChange(next)
                  }}
                  className='flex w-full items-center border-b border-slate-100 px-2 py-1.5 text-left text-[12px] font-medium hover:bg-accent dark:border-border'
                >
                  <Check
                    className={cn('mr-2 h-3 w-3', allSelected ? 'opacity-100' : 'opacity-0')}
                  />
                  <span className='flex-1'>{allSelected ? 'Select none' : 'Select all'}</span>
                  <span className='pl-2 text-[11px] tabular-nums text-slate-400'>
                    {shown.length.toLocaleString()}
                  </span>
                </button>
              )
            })()}
          <CommandList>
            <CommandEmpty className='py-3 text-center text-[12px] text-slate-400'>
              {loading ? 'Searching…' : 'No results'}
            </CommandEmpty>
            {options.map((opt) => {
              const isSelected = selected.includes(opt.value)
              return (
                <CommandItem
                  key={opt.value}
                  value={isAsync ? opt.value : opt.label}
                  onSelect={() => {
                    setLabelCache((prev) => ({ ...prev, [opt.value]: opt.label }))
                    if (def.multi) {
                      onChange(
                        isSelected
                          ? selected.filter((v) => v !== opt.value)
                          : [...selected, opt.value]
                      )
                      // stays open — multiselect flows pick several values in a row
                    } else {
                      onChange(isSelected ? '' : opt.value)
                      setOpen(false)
                    }
                  }}
                  className='text-[12px]'
                >
                  <Check className={cn('mr-2 h-3 w-3', isSelected ? 'opacity-100' : 'opacity-0')} />
                  {opt.label}
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

// ─── FilterControl ────────────────────────────────────────────────────────────
// One filter def rendered as its control. 'inline' = the classic compact
// toolbar chip; 'stacked' = label above a full-width control, for filter rails.

/** A date column asks a question with an operator: on, before, after, on or
 *  before, on or after, between. The value carries the operator with it
 *  (`before:2026-09-19`), so a saved view reads the same everywhere. */
function OpDateFilter({
  value,
  placeholder,
  onChange
}: {
  value: string
  placeholder: string
  onChange: (v: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const parsed = parseDateFilter(value)
  const [op, setOp] = useState<DateFilterOp>(parsed?.op ?? 'on')
  const [from, setFrom] = useState(parsed?.from ?? '')
  const [to, setTo] = useState(parsed?.to ?? '')
  useEffect(() => {
    if (!open) return
    const p = parseDateFilter(value)
    setOp(p?.op ?? 'on')
    setFrom(p?.from ?? '')
    setTo(p?.to ?? '')
  }, [open, value])

  const apply = (nextOp: DateFilterOp, a: string, b: string) => {
    if (!a) return
    onChange(formatDateFilter({ op: nextOp, from: a, to: b || a }))
    if (nextOp !== 'between' || b) setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          data-date-filter
          className='flex h-8 w-full items-center justify-between gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 text-left text-[12px] dark:border-border dark:bg-muted'
        >
          <span className={cn('truncate', !parsed && 'text-slate-500 dark:text-muted-foreground')}>
            {parsed ? describeDateFilter(parsed) : placeholder}
          </span>
          {parsed ? (
            <X
              className='h-3 w-3 shrink-0 text-slate-400 hover:text-slate-700'
              onClick={(e) => {
                e.stopPropagation()
                onChange(null)
              }}
            />
          ) : (
            <CalendarDays className='h-3.5 w-3.5 shrink-0 text-slate-400' />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[248px] space-y-2 p-2'>
        <div className='grid grid-cols-3 gap-1'>
          {DATE_FILTER_OPS.map((o) => (
            <button
              key={o.op}
              type='button'
              data-date-op={o.op}
              aria-pressed={op === o.op}
              onClick={() => {
                setOp(o.op)
                if (from) apply(o.op, from, to)
              }}
              className={cn(
                'rounded border px-1 py-1 text-[11px] leading-tight transition-colors',
                op === o.op
                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 font-medium'
                  : 'border-slate-200 text-slate-600 hover:bg-muted dark:border-border dark:text-muted-foreground'
              )}
            >
              {o.label}
            </button>
          ))}
        </div>
        <div className='flex items-center gap-1'>
          <input
            type='date'
            value={from}
            onChange={(e) => {
              setFrom(e.target.value)
              if (op !== 'between') apply(op, e.target.value, '')
            }}
            className='h-7 flex-1 rounded border border-slate-200 bg-background px-1 text-[12px] dark:border-border'
          />
          {op === 'between' && (
            <>
              <span className='text-[11px] text-slate-400'>to</span>
              <input
                type='date'
                value={to}
                onChange={(e) => {
                  setTo(e.target.value)
                  apply('between', from, e.target.value)
                }}
                className='h-7 flex-1 rounded border border-slate-200 bg-background px-1 text-[12px] dark:border-border'
              />
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** A min/max range behind one button: the header cell has room for a summary
 *  ("30d+", "1–30d"), not for two number inputs. */
function RangePopoverFilter({
  value,
  placeholder,
  unit,
  onChange
}: {
  value: string
  placeholder: string
  unit?: string
  onChange: (v: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [min, max] = value.split(':')
  const u = unit ?? ''
  const summary =
    min && max ? `${min}–${max}${u}` : min ? `${min}${u}+` : max ? `≤ ${max}${u}` : placeholder
  const set = (a: string, b: string) => onChange(a === '' && b === '' ? null : `${a}:${b}`)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          data-range-filter
          className='flex h-8 w-full items-center justify-between gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 text-left text-[12px] dark:border-border dark:bg-muted'
        >
          <span
            className={cn('truncate', !min && !max && 'text-slate-500 dark:text-muted-foreground')}
          >
            {summary}
          </span>
          {min || max ? (
            <X
              className='h-3 w-3 shrink-0 text-slate-400 hover:text-slate-700'
              onClick={(e) => {
                e.stopPropagation()
                onChange(null)
              }}
            />
          ) : (
            <ChevronsUpDown className='h-3.5 w-3.5 shrink-0 text-slate-400' />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[200px] p-2'>
        <p className='pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400'>
          {placeholder}
        </p>
        <div className='flex items-center gap-1'>
          <Input
            type='number'
            aria-label={`Minimum ${placeholder}`}
            placeholder='Min'
            value={min ?? ''}
            onChange={(e) => set(e.target.value, max ?? '')}
            className='h-7 text-[12px]'
          />
          <span className='text-[11px] text-slate-400'>–</span>
          <Input
            type='number'
            aria-label={`Maximum ${placeholder}`}
            placeholder='Max'
            value={max ?? ''}
            onChange={(e) => set(min ?? '', e.target.value)}
            className='h-7 text-[12px]'
          />
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Same shape for a numeric column: =, ≠, >, ≥, <, ≤, between. */
function OpNumberFilter({
  value,
  placeholder,
  onChange
}: {
  value: string
  placeholder: string
  onChange: (v: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const parsed = parseNumberFilter(value)
  const [op, setOp] = useState<NumberFilterOp>(parsed?.op ?? 'eq')
  const [a, setA] = useState(parsed ? String(parsed.a) : '')
  const [b, setB] = useState(parsed?.b != null ? String(parsed.b) : '')
  useEffect(() => {
    if (!open) return
    const p = parseNumberFilter(value)
    setOp(p?.op ?? 'eq')
    setA(p ? String(p.a) : '')
    setB(p?.b != null ? String(p.b) : '')
  }, [open, value])

  const apply = (nextOp: NumberFilterOp, x: string, y: string) => {
    if (x === '' || Number.isNaN(Number(x))) return
    if (nextOp === 'between' && (y === '' || Number.isNaN(Number(y)))) return
    onChange(formatNumberFilter({ op: nextOp, a: Number(x), b: y === '' ? undefined : Number(y) }))
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          data-number-filter
          className='flex h-8 w-full items-center justify-between gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 text-left text-[12px] dark:border-border dark:bg-muted'
        >
          <span className={cn('truncate', !parsed && 'text-slate-500 dark:text-muted-foreground')}>
            {parsed ? describeNumberFilter(parsed) : placeholder}
          </span>
          {parsed ? (
            <X
              className='h-3 w-3 shrink-0 text-slate-400 hover:text-slate-700'
              onClick={(e) => {
                e.stopPropagation()
                onChange(null)
              }}
            />
          ) : (
            <ChevronsUpDown className='h-3.5 w-3.5 shrink-0 text-slate-400' />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[220px] space-y-2 p-2'>
        <div className='grid grid-cols-4 gap-1'>
          {NUMBER_FILTER_OPS.map((o) => (
            <button
              key={o.op}
              type='button'
              data-number-op={o.op}
              aria-pressed={op === o.op}
              onClick={() => {
                setOp(o.op)
                apply(o.op, a, b)
              }}
              className={cn(
                'rounded border px-1 py-1 text-[11px] transition-colors',
                op === o.op
                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 font-medium'
                  : 'border-slate-200 text-slate-600 hover:bg-muted dark:border-border dark:text-muted-foreground'
              )}
            >
              {o.symbol}
            </button>
          ))}
        </div>
        <div className='flex items-center gap-1'>
          <Input
            type='number'
            value={a}
            onChange={(e) => {
              setA(e.target.value)
              apply(op, e.target.value, b)
            }}
            className='h-7 text-[12px]'
          />
          {op === 'between' && (
            <>
              <span className='text-[11px] text-slate-400'>–</span>
              <Input
                type='number'
                value={b}
                onChange={(e) => {
                  setB(e.target.value)
                  apply(op, a, e.target.value)
                }}
                className='h-7 text-[12px]'
              />
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function FilterControl({
  def,
  value,
  onChange,
  layout = 'inline'
}: {
  def: FilterDef
  value: string | string[]
  onChange: (value: string | string[]) => void
  layout?: 'inline' | 'stacked' | 'cell'
}) {
  const stacked = layout === 'stacked'
  const cell = layout === 'cell'

  const currentVal = typeof value === 'string' ? value : ''
  const widthCls = stacked || cell ? 'w-full' : 'w-40'
  const heightCls = cell ? 'h-7 text-[12px]' : 'text-[13px]'

  let control: React.ReactNode
  if (def.type === 'text') {
    control = (
      <Input
        className={cn('h-8 border-slate-200 bg-slate-50', heightCls, widthCls)}
        placeholder={def.placeholder}
        value={currentVal}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  } else if (def.type === 'combobox') {
    control = (
      <div
        className={cn(
          (stacked || cell) && '[&>button]:w-full',
          cell && '[&>button]:h-7 [&>button]:min-w-[88px] [&>button]:px-1.5 [&>button]:text-[12px]'
        )}
      >
        <FilterCombobox def={def} value={value} onChange={onChange} />
      </div>
    )
  } else if (def.type === 'date') {
    control = (
      <div className={cn(cell && '[&>div>button]:h-7 [&>div>button]:text-[12px]', widthCls)}>
        <OpDateFilter
          value={currentVal}
          placeholder={def.placeholder}
          onChange={(v) => onChange(v ?? '')}
        />
      </div>
    )
  } else if (def.type === 'number') {
    control = (
      <div className={cn(cell && '[&>div>button]:h-7 [&>div>button]:text-[12px]', widthCls)}>
        <OpNumberFilter
          value={currentVal}
          placeholder={def.placeholder}
          onChange={(v) => onChange(v ?? '')}
        />
      </div>
    )
  } else if (def.type === 'range' && cell) {
    // Two number inputs do not fit a header cell — they clip to "M – M" and
    // the value is unreadable. Same question behind one summary button.
    control = (
      <div className='[&>div>button]:h-7 [&>div>button]:text-[12px] w-full'>
        <RangePopoverFilter
          value={currentVal}
          placeholder={def.placeholder}
          unit={def.range_unit}
          onChange={(v) => onChange(v ?? '')}
        />
      </div>
    )
  } else if (def.type === 'range') {
    const [minVal, maxVal] = currentVal.split(':')
    control = (
      <div className='flex items-center gap-1'>
        <Input
          type='number'
          className={cn(
            'h-8 border-slate-200 bg-slate-50',
            heightCls,
            stacked || cell ? 'w-full min-w-[48px]' : 'w-20'
          )}
          placeholder='Min'
          value={minVal ?? ''}
          onChange={(e) => onChange(`${e.target.value}:${maxVal ?? ''}`)}
        />
        <span className='text-[12px] text-slate-400'>–</span>
        <Input
          type='number'
          className={cn(
            'h-8 border-slate-200 bg-slate-50',
            heightCls,
            stacked || cell ? 'w-full min-w-[48px]' : 'w-20'
          )}
          placeholder='Max'
          value={maxVal ?? ''}
          onChange={(e) => onChange(`${minVal ?? ''}:${e.target.value}`)}
        />
      </div>
    )
  } else {
    // Radix crashes on empty string value — use __all__ as sentinel
    const selectVal = currentVal === '' ? '__all__' : currentVal
    control = (
      <Select value={selectVal} onValueChange={(v) => onChange(v === '__all__' ? '' : v)}>
        <SelectTrigger
          aria-label={filterDefLabel(def)}
          className={cn('h-8 border-slate-200 bg-slate-50', heightCls, widthCls)}
        >
          <SelectValue placeholder={def.placeholder} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='__all__'>{def.placeholder}</SelectItem>
          {/* An empty-valued option throws inside Radix; the sentinel above
              already IS the clear-selection entry, so drop any caller's. */}
          {(def.options ?? [])
            .filter((opt) => opt.value !== '')
            .map((opt) => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
        </SelectContent>
      </Select>
    )
  }

  if (!stacked)
    // Restricted scope in the compact layouts = amber outline on the control
    // itself (a floating chip overflows the tight header cells).
    return def.restricted ? (
      <div
        title='Options limited to your restricted scope'
        className='[&_button]:!border-amber-400 [&_input]:!border-amber-400 dark:[&_button]:!border-amber-500/60 dark:[&_input]:!border-amber-500/60'
      >
        {control}
      </div>
    ) : (
      <>{control}</>
    )
  return (
    <div className='space-y-1'>
      <span className='flex items-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>
        {filterDefLabel(def)}
        {def.restricted && (
          <span
            title='Options limited to your restricted scope'
            className='rounded bg-amber-500/15 px-1 text-[8.5px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300'
          >
            restricted
          </span>
        )}
      </span>
      {control}
    </div>
  )
}

// Placeholders double as labels in stacked rails and summary pills — drop the
// input-affordance words ("Search …", trailing ellipsis) so they read as nouns.
export function filterDefLabel(def: FilterDef): string {
  return def.placeholder.replace(/^Search\s+/i, '').replace(/[…]|\.{3}$/g, '')
}

/** Human display for an applied filter value — option labels for comboboxes
 * (ids → names), ≥/≤ for ranges, first two entries + count for multiselects. */
export function filterValueDisplay(def: FilterDef, value: string | string[]): string {
  const optLabel = (v: string) => def.options?.find((o) => o.value === v)?.label ?? v
  if (Array.isArray(value)) {
    const names = value.map(optLabel)
    return names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '')
  }
  if (def.type === 'range') {
    const [min, max] = value.split(':')
    return [min && `≥${min}`, max && `≤${max}`].filter(Boolean).join(' ')
  }
  return optLabel(value)
}

// ─── DataTable ────────────────────────────────────────────────────────────────

export function DataTable<T = Record<string, unknown>>({
  columns,
  rows,
  rowKey,
  total,
  page,
  limit = 25,
  isLoading,
  isStale,
  isError,
  errorMessage,
  onRetry,
  sort = '',
  onSortChange,
  onPageChange,
  onRowClick,
  onRowContextMenu,
  searchValue,
  onSearchChange,
  searchPlaceholder = 'Search…',
  filterDefs,
  filterValues = {},
  onFilterChange,
  toolbarRight,
  emptyMessage = 'No records found.',
  minBodyHeight,
  fillHeight = false,
  footer,
  hideFilterRow = false,
  nowrapCells = false,
  density = 'comfortable',
  pinFirstColumn = false,
  columnPins,
  onColumnPinChange,
  pinKeepRank,
  pinRightShare,
  columnFilterRow = false,
  hScrollProxy = false,
  selectedIds,
  onSelectionChange,
  rowClassName,
  rowDragProps,
  rowTitle,
  enterKey,
  rowGroups,
  collapsedGroups,
  onToggleGroup,
  onRowFocus,
  activeRowKey,
  rowAriaLabel,
  totalsRow
}: DataTableProps<T>) {
  const totalPages = Math.ceil(total / limit)
  const start = (page - 1) * limit + 1
  const end = Math.min(page * limit, total)

  const showFilterRow = !hideFilterRow && filterDefs && filterDefs.length > 0
  const hasToolbar = searchValue !== undefined || showFilterRow || toolbarRight !== undefined

  const handleHeaderClick = (col: Column<T>) => {
    if (!col.sortable || !onSortChange) return
    onSortChange(nextSort(sort, col.key))
  }

  // ── Per-column pinning ──────────────────────────────────────────────────────
  // `columnPins` (even {}) supersedes pinFirstColumn: left pins render first,
  // right pins last, offsets from live header-cell measurement (guarded — only
  // sets state when values actually change, so the every-render effect is safe).
  const pinsActive = columnPins !== undefined
  // Right pins the width fit let go of (pinKeepRank): they join the scrolling columns so
  // the kept right pins stay one block against the edge. Set by the measuring effect.
  const [releasedRight, setReleasedRight] = useState<string[]>([])
  const orderedColumns = useMemo(() => {
    if (!pinsActive || !columnPins) return columns
    const released = new Set(releasedRight)
    const isRight = (k: string) => columnPins[k] === 'right' && !released.has(k)
    const left = columns.filter((c) => columnPins[c.key] === 'left')
    const right = columns.filter((c) => isRight(c.key))
    const mid = columns.filter((c) => columnPins[c.key] !== 'left' && !isRight(c.key))
    return [...left, ...mid, ...right]
  }, [columns, columnPins, pinsActive, releasedRight])

  const headCellRefs = useRef<Record<string, HTMLTableCellElement | null>>({})
  const hScrollRef = useRef<HTMLDivElement | null>(null)
  // The <tbody> re-keys on enterKey: keep a focused row checkbox through a live refresh.
  useKeepRowCheckboxFocus(hScrollRef)
  const checkboxHeadRef = useRef<HTMLTableCellElement | null>(null)
  // The empty message spans every column, so on a wide table centring it in
  // the cell puts it right of the visible middle. It is pinned to the visible
  // width of the table instead, and stays put when the columns scroll.
  const isEmpty = !isLoading && (rowGroups ? rowGroups.length === 0 : rows.length === 0)
  const [emptyViewport, setEmptyViewport] = useState<number | null>(null)
  useEffect(() => {
    const el = hScrollRef.current
    if (!isEmpty || !el) return
    const measure = () => setEmptyViewport(el.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [isEmpty])
  const [pinPos, setPinPos] = useState<
    Record<string, { side: 'left' | 'right'; offset: number; seam: boolean }>
  >({})
  // The pin budget depends on the visible width, which changes without a
  // render (window resize, a rail collapsing) — re-render on it.
  const [, setViewportWidth] = useState(0)
  // Below md only the identifier (first left pin) stays pinned (lib/table-pins.ts).
  const compactPins = useBelowMd()
  // A bounded table on a phone gets whatever height its card has: a minimum body height
  // there pushed the pager out of the card's bottom (clipped, under the corner button).
  const bodyMinHeight = fillHeight && compactPins ? undefined : minBodyHeight
  // biome-ignore lint/correctness/useExhaustiveDependencies: isLoading swaps the skeleton for the scroll box — re-attach to the new element
  useEffect(() => {
    const el = hScrollRef.current
    if (!pinsActive || !el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setViewportWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [pinsActive, isLoading])
  // biome-ignore lint/correctness/useExhaustiveDependencies: measures live DOM every render, guarded by value compare
  useLayoutEffect(() => {
    if (!pinsActive || !columnPins) return
    const widthOf = (key: string) => headCellRefs.current[key]?.getBoundingClientRect().width ?? 120
    const checkboxWidth = onSelectionChange
      ? (checkboxHeadRef.current?.getBoundingClientRect().width ?? 40)
      : 0
    // A pinned column with nothing in it on this page ("—" in every row) gives way first.
    let bodyCells: HTMLElement[] | null = null
    const emptyOnPage = (key: string) => {
      bodyCells ??= [
        ...(hScrollRef.current?.querySelectorAll<HTMLElement>('tbody td[data-dt-col]') ?? [])
      ]
      const cells = bodyCells.filter((td) => td.dataset.dtCol === key)
      if (cells.length === 0) return false
      for (const td of cells) {
        // A cell may say it is empty in words ("No owners") by marking that text.
        if (td.querySelector('[data-cell-empty]')) continue
        if (td.querySelector('img, svg, button, input, a')) return false
        const text = (td.textContent ?? '').trim()
        if (text !== '' && text !== '—' && text !== '-') return false
      }
      return true
    }
    const rightKeys = columns.filter((c) => columnPins[c.key] === 'right').map((c) => c.key)
    const { left, right } = fitPins(
      orderedColumns.filter((c) => columnPins[c.key] === 'left').map((c) => c.key),
      rightKeys,
      widthOf,
      checkboxWidth,
      hScrollRef.current?.clientWidth ?? 0,
      {
        compact: compactPins,
        rightShare: pinRightShare,
        rank: pinKeepRank ? (k) => (emptyOnPage(k) ? -1e6 : pinKeepRank(k)) : undefined
      }
    )
    // Only a ranked fit moves columns: unranked, a dropped right pin is always the inner
    // end of the block and simply scrolls in place (phones drop them all).
    const released = pinKeepRank && !compactPins ? rightKeys.filter((k) => !right.includes(k)) : []
    setReleasedRight((prev) => (prev.join('|') === released.join('|') ? prev : released))
    const next: Record<string, { side: 'left' | 'right'; offset: number; seam: boolean }> = {}
    let acc = checkboxWidth
    // Floor so adjacent pinned cells overlap by a sub-pixel instead of meeting
    // exactly on a fractional boundary — an exact meeting leaves a hairline for
    // the scrolling content to show through (see CollectionBrowserView).
    left.forEach((key, i) => {
      next[key] = { side: 'left', offset: Math.floor(acc), seam: i === left.length - 1 }
      acc += widthOf(key)
    })
    let racc = 0
    for (let i = right.length - 1; i >= 0; i--) {
      const key = right[i]
      next[key] = { side: 'right', offset: Math.floor(racc), seam: i === 0 }
      racc += widthOf(key)
    }
    setPinPos((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
  })

  const pinStyle = (key: string): React.CSSProperties | undefined => {
    const p = pinPos[key]
    if (!pinsActive || !p) return undefined
    return p.side === 'left' ? { left: p.offset } : { right: p.offset }
  }
  const pinCls = (key: string, header: boolean): string | undefined => {
    const p = pinPos[key]
    if (!pinsActive || !p) return undefined
    return cn(
      // dt-pinned: pinned headers offset via inline style (not left-0), so the
      // fillHeight wrapper's z variants need a CLASS to elevate them above the
      // other header cells — same-z siblings paint in DOM order and a later
      // header scrolls OVER the pinned one otherwise.
      header ? 'dt-pinned sticky z-[2]' : 'sticky z-[1] bg-inherit',
      p.side === 'left' && p.seam && 'border-r border-slate-200 dark:border-border',
      p.side === 'right' && p.seam && 'border-l border-slate-200 dark:border-border'
    )
  }
  const cyclePin = (key: string) => {
    if (!onColumnPinChange) return
    const cur = columnPins?.[key] ?? null
    onColumnPinChange(key, cur === null ? 'left' : cur === 'left' ? 'right' : null)
  }
  const filterDefByKey = useMemo(() => {
    const m = new Map<string, FilterDef>()
    for (const d of filterDefs ?? []) m.set(d.key, d)
    return m
  }, [filterDefs])
  const showColumnFilterRow = columnFilterRow && (filterDefs?.length ?? 0) > 0

  // Roving rows: the ONE tabbable row is the active one while it is on screen, else
  // the first shown row — a page / filter change must never leave the table with no
  // Tab stop (rev11-ui #6).
  const rovingKey = (() => {
    if (!onRowFocus) return null
    const shown = rowGroups
      ? rowGroups.flatMap((g) => (collapsedGroups?.has(g.key) ? [] : g.rows))
      : rows
    const keyAt = (r: T, i: number) => (rowKey ? rowKey(r, i) : String(i))
    if (activeRowKey && shown.some((r, i) => keyAt(r, i) === activeRowKey)) return activeRowKey
    return shown.length > 0 ? keyAt(shown[0], 0) : null
  })()
  const renderRow = (row: T, i: number) => {
    const rowId = rowKey ? rowKey(row, i) : String(i)
    const isSelected = selectedIds?.includes(rowId) ?? false
    const roving = !!onRowFocus
    const isActive = roving && rowId === rovingKey
    // Pinned cells use bg-inherit, so the row carries an opaque base bg (and a
    // solid hover) for the pinned column to cover horizontally scrolled content.
    return (
      <TableRow
        key={rowId}
        {...rowDragProps?.(row)}
        className={cn(
          // NAMED group: queue cells already use bare `group-hover:` against
          // their own local group, and claiming the unnamed one here would
          // make those reveal on row hover instead.
          'group/row nvr-row-enter border-slate-100 transition-colors duration-150',
          onRowFocus &&
            'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-nvr-cyan',
          // Pinned: opaque surface AND opaque hover (the base row's hover:bg-muted/50 is
          // translucent, so the pinned cells would go see-through under the pointer).
          (pinFirstColumn || pinsActive) && `${ROW_SURFACE} ${ROW_SURFACE_HOVER}`,
          onRowClick &&
            (pinFirstColumn || pinsActive
              ? 'cursor-pointer'
              : 'cursor-pointer hover:bg-slate-50/80'),
          rowClassName?.(row),
          // Pinned sticky cells use bg-inherit, so a selected row's bg must be
          // OPAQUE or horizontally-scrolled content bleeds through the pinned
          // column (lib/row-surface.ts: the accent mixed over the card).
          isSelected && (pinFirstColumn || pinsActive ? ROW_SURFACE_SELECTED : 'bg-nvr-cyan/5')
        )}
        style={{ animationDelay: `${Math.min(i, 14) * 16}ms` }}
        data-row-key={rowId}
        title={rowTitle?.(row)}
        onClick={() => onRowClick?.(row)}
        onContextMenu={onRowContextMenu ? (e) => onRowContextMenu(row, e) : undefined}
        {...(roving
          ? {
              tabIndex: isActive ? 0 : -1,
              'aria-current': isActive && activeRowKey === rowId ? ('true' as const) : undefined,
              'aria-label': rowAriaLabel?.(row),
              onFocus: (e: React.FocusEvent<HTMLTableRowElement>) => {
                if (e.target === e.currentTarget) onRowFocus?.(row)
              },
              onKeyDown: (e: React.KeyboardEvent<HTMLTableRowElement>) => {
                // Only the row itself: Enter on a button inside it stays that button's.
                if (e.key !== 'Enter' || e.target !== e.currentTarget || !onRowClick) return
                e.preventDefault()
                onRowClick(row)
              }
            }
          : {})}
      >
        {onSelectionChange && (
          <TableCell
            className={cn(
              'w-9 px-3',
              density === 'compact' ? 'py-1' : 'py-2',
              (pinFirstColumn || pinsActive) && 'sticky left-0 z-[1] min-w-[40px] bg-inherit'
            )}
            onClick={(e) => {
              e.stopPropagation()
              if (isSelected) {
                onSelectionChange(selectedIds?.filter((id) => id !== rowId) ?? [])
              } else {
                onSelectionChange([...(selectedIds ?? []), rowId])
              }
            }}
          >
            <Checkbox checked={isSelected} aria-label='Select row' />
          </TableCell>
        )}
        {orderedColumns.map((col, colIdx) => (
          <TableCell
            key={col.key}
            data-dt-col={col.key}
            style={pinStyle(col.key)}
            className={cn(
              'px-3',
              density === 'compact' ? 'py-1' : 'py-2',
              nowrapCells && 'whitespace-nowrap',
              !pinsActive &&
                pinFirstColumn &&
                colIdx === 0 &&
                cn(
                  'sticky z-[1] border-r border-slate-100 bg-inherit dark:border-border',
                  onSelectionChange ? 'left-[39px]' : 'left-0'
                ),
              pinCls(col.key, false),
              col.className
            )}
          >
            {col.render
              ? col.render(row, i)
              : String((row as Record<string, unknown>)[col.key] ?? '—')}
          </TableCell>
        ))}
      </TableRow>
    )
  }

  return (
    <>
      <CellCopyLayer />
      {/* Error banner */}
      {isError && errorMessage && (
        <div
          role='alert'
          className='mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-[13px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
        >
          <span>
            {errorMessage}
            {rows.length > 0 && ' Showing the last list that loaded.'}
          </span>
          {onRetry && (
            <button
              type='button'
              onClick={onRetry}
              className='font-medium underline underline-offset-2 hover:text-red-900 dark:hover:text-red-200'
            >
              Try again
            </button>
          )}
        </div>
      )}

      {/* Card */}
      <div
        className={cn(
          'overflow-hidden rounded-lg border border-slate-200 bg-white',
          fillHeight && 'flex h-full min-h-0 flex-col'
        )}
      >
        {/* Toolbar */}
        {hasToolbar && (
          <div className='flex flex-wrap items-center gap-2 border-b border-slate-100 px-3 py-2.5'>
            {onSearchChange !== undefined && (
              <div className='relative min-w-0 max-w-full'>
                <Search className='absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
                <Input
                  className='h-8 w-56 max-w-full border-slate-200 bg-slate-50 pl-8 text-[13px]'
                  placeholder={searchPlaceholder}
                  value={searchValue ?? ''}
                  onChange={(e) => onSearchChange(e.target.value)}
                />
              </div>
            )}

            {showFilterRow &&
              filterDefs?.map((def) => (
                <FilterControl
                  key={def.key}
                  def={def}
                  value={filterValues[def.key] ?? ''}
                  onChange={(v) => onFilterChange?.(def.key, v)}
                />
              ))}

            <div className='flex-1' />

            {toolbarRight}
          </div>
        )}

        {/* Table */}
        {isLoading ? (
          // #3229 — the real header (same labels, h-9) over rows with the real cell padding
          // and line height for this density, in the body's real minimum height: the table
          // keeps its shape when the rows land.
          <div
            data-skeleton='table'
            aria-busy='true'
            className={cn(fillHeight && 'min-h-0 flex-1 overflow-hidden')}
            style={bodyMinHeight ? { minHeight: bodyMinHeight } : undefined}
          >
            <Table className='border-separate border-spacing-0'>
              <TableHeader>
                <TableRow className='border-b border-slate-200 hover:bg-transparent'>
                  {onSelectionChange && (
                    <TableHead className='h-9 w-9 border-b border-slate-200 bg-slate-50 px-3 py-0 dark:border-border dark:bg-muted' />
                  )}
                  {orderedColumns.map((col) => (
                    <TableHead
                      key={col.key}
                      className={cn(
                        'h-9 whitespace-nowrap border-b border-slate-200 bg-slate-50 px-3 py-0 text-[11px] font-medium text-slate-500 dark:border-border dark:bg-muted',
                        col.headerClassName
                      )}
                    >
                      {col.header}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableSkeletonRows
                  columns={orderedColumns.map((col) => ({ key: col.key }))}
                  rows={Math.min(Math.max(limit ?? SKELETON_ROWS.length, 1), 15)}
                  rowClassName=''
                  cellClassName={cn('px-3', density === 'compact' ? 'py-1' : 'py-2')}
                  leadingCells={onSelectionChange ? 1 : 0}
                />
              </TableBody>
            </Table>
          </div>
        ) : (
          <>
            {/* With the proxy active this wrapper is the horizontal scroll
                container (overflow-x hidden = single-bar guarantee; the ui
                Table's internal overflow-auto wrapper is neutralized). */}
            <div
              ref={hScrollRef}
              data-stale={isStale ? '' : undefined}
              aria-busy={isStale || undefined}
              className={cn(
                'transition-opacity',
                isStale && 'opacity-60',
                hScrollProxy && 'overflow-x-hidden [&>div]:overflow-visible',
                // Bounded mode: rows scroll here under a sticky header. Header
                // cells sit above pinned body cells (z-[1/2]); the pinned
                // header corner (left-0) tops the other header cells so
                // horizontal scroll cannot bleed through it.
                fillHeight &&
                  'min-h-0 flex-1 overflow-y-auto [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-[5] [&_thead_th.left-0]:z-[6] [&_thead_th.dt-pinned]:z-[6]'
              )}
              style={bodyMinHeight ? { minHeight: bodyMinHeight } : undefined}
            >
              {/* Separate borders, drawn per cell: a collapsed row border is
                  painted by the table, and on fractional row heights a pinned
                  (sticky, composited) cell covers it, so some rows lost their
                  line in the pinned columns. Each row's border classes still
                  pick the colour; the cells inherit it. The last body row stays
                  borderless, as TableBody's last-child rule has it. */}
              <Table
                data-copy-cells=''
                className='border-separate border-spacing-0 [&>tbody>tr.border-b:not(:last-child)>td]:border-b [&>tbody>tr.border-b:not(:last-child)>td]:[border-bottom-color:inherit] [&>thead>tr.border-b>th]:border-b [&>thead>tr.border-b>th]:[border-bottom-color:inherit]'
              >
                <TableHeader>
                  <TableRow className='border-b border-slate-200 hover:bg-transparent'>
                    {onSelectionChange && (
                      <TableHead
                        ref={checkboxHeadRef}
                        className={cn(
                          'h-9 w-9 bg-slate-50 px-3 py-0',
                          (pinFirstColumn || pinsActive) && 'sticky left-0 z-[2] min-w-[40px]'
                        )}
                      >
                        <Checkbox
                          checked={
                            rows.length > 0 &&
                            rows.every((row, i) => {
                              const id = rowKey ? rowKey(row, i) : String(i)
                              return selectedIds?.includes(id)
                            })
                          }
                          onCheckedChange={(checked) => {
                            if (checked) {
                              onSelectionChange(
                                rows.map((row, i) => (rowKey ? rowKey(row, i) : String(i)))
                              )
                            } else {
                              onSelectionChange([])
                            }
                          }}
                          aria-label='Select all'
                        />
                      </TableHead>
                    )}
                    {orderedColumns.map((col, colIdx) => (
                      <TableHead
                        key={col.key}
                        ref={(el) => {
                          headCellRefs.current[col.key] = el
                        }}
                        style={pinStyle(col.key)}
                        className={cn(
                          'group/th group/hcell h-9 whitespace-nowrap bg-slate-50 px-3 py-0 text-[11px] font-medium text-slate-500',
                          col.sortable &&
                            onSortChange &&
                            'cursor-pointer select-none hover:text-slate-600',
                          !pinsActive &&
                            pinFirstColumn &&
                            colIdx === 0 &&
                            cn(
                              'sticky z-[2] border-r border-slate-200 dark:border-border',
                              onSelectionChange ? 'left-[39px]' : 'left-0'
                            ),
                          pinsActive && 'bg-slate-50 dark:bg-muted',
                          pinCls(col.key, true),
                          col.headerClassName
                        )}
                        onClick={() => handleHeaderClick(col)}
                        // Sorting is reachable from the keyboard and says its order (army 9
                        // b08 N-R9-6): a plain-text header is a button (Enter / Space click
                        // through to this cell's handler); any other header makes the cell
                        // itself the stop. aria-sort sits on the column header.
                        aria-sort={
                          col.sortable && onSortChange ? ariaSortFor(sort, col.key) : undefined
                        }
                        tabIndex={
                          col.sortable && onSortChange && !sortHeaderIsText(col.header)
                            ? 0
                            : undefined
                        }
                        onKeyDown={
                          col.sortable && onSortChange && !sortHeaderIsText(col.header)
                            ? (e) => {
                                if (e.target !== e.currentTarget) return
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  handleHeaderClick(col)
                                }
                              }
                            : undefined
                        }
                      >
                        <span className='inline-flex items-center'>
                          {col.sortable && onSortChange && sortHeaderIsText(col.header) ? (
                            <button
                              type='button'
                              className='inline-flex items-center rounded-sm text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan'
                              data-dt-sort={col.key}
                            >
                              {col.header}
                              <SortIcon field={col.key} sort={sort} />
                            </button>
                          ) : (
                            <>
                              {col.header}
                              {/* A header with no text (an actions column) still names
                                  its column for a screen reader (a11y A11Y-17). */}
                              {!nodeText(col.header).trim() && (
                                <span className='sr-only'>{pinColumnName(col)}</span>
                              )}
                              {col.sortable && onSortChange && (
                                <SortIcon field={col.key} sort={sort} />
                              )}
                            </>
                          )}
                          {pinsActive && onColumnPinChange && col.key !== 'claim' && (
                            <button
                              type='button'
                              onClick={(e) => {
                                e.stopPropagation()
                                cyclePin(col.key)
                              }}
                              aria-label={`Pin column ${pinColumnName(col)}`}
                              title={
                                columnPins?.[col.key] === 'left'
                                  ? 'Pinned left — click to pin right'
                                  : columnPins?.[col.key] === 'right'
                                    ? 'Pinned right — click to unpin'
                                    : 'Pin column'
                              }
                              className={cn(
                                'ml-1 rounded p-0.5 transition-opacity',
                                columnPins?.[col.key]
                                  ? 'text-nvr-cyan opacity-100'
                                  : 'text-slate-300 opacity-0 hover:text-slate-500 group-hover/th:opacity-100'
                              )}
                            >
                              <Pin
                                className={cn(
                                  'h-3 w-3',
                                  columnPins?.[col.key] === 'right' && 'rotate-90'
                                )}
                              />
                            </button>
                          )}
                          {col.headerMenu}
                        </span>
                      </TableHead>
                    ))}
                  </TableRow>
                  {showColumnFilterRow && (
                    <TableRow className='border-b border-slate-200 hover:bg-transparent'>
                      {onSelectionChange && (
                        <TableHead
                          className={cn(
                            'h-9 w-9 bg-slate-50 px-3 py-1',
                            (pinFirstColumn || pinsActive) && 'sticky left-0 z-[2] min-w-[40px]'
                          )}
                        >
                          <span className='sr-only'>Filters</span>
                        </TableHead>
                      )}
                      {orderedColumns.map((col) => {
                        const def = filterDefByKey.get(col.key)
                        return (
                          <TableHead
                            key={col.key}
                            style={pinStyle(col.key)}
                            className={cn(
                              'h-9 bg-slate-50 px-1.5 py-1 align-middle',
                              pinsActive && 'bg-slate-50 dark:bg-muted',
                              pinCls(col.key, true)
                            )}
                          >
                            <span className='sr-only'>
                              {def && onFilterChange
                                ? `Filter ${pinColumnName(col)}`
                                : `${pinColumnName(col)}: no filter`}
                            </span>
                            {def && onFilterChange ? (
                              <FilterControl
                                def={def}
                                value={filterValues[def.key] ?? ''}
                                onChange={(v) => onFilterChange(def.key, v)}
                                layout='cell'
                              />
                            ) : null}
                          </TableHead>
                        )
                      })}
                    </TableRow>
                  )}
                </TableHeader>
                {/* Tabular figures: DM Sans is proportional by default, which
                  leaves numeric columns visibly ragged. Letters are unaffected. */}
                <TableBody key={enterKey} className='tabular-nums'>
                  {rowGroups
                    ? rowGroups.map((group) => {
                        const collapsed = collapsedGroups?.has(group.key) ?? false
                        return (
                          <React.Fragment key={group.key}>
                            <TableRow
                              data-group-key={group.key}
                              className='nvr-row-enter cursor-pointer border-slate-200 bg-slate-50/80 transition-colors hover:bg-slate-100/80 dark:bg-muted/40'
                              onClick={() => onToggleGroup?.(group.key)}
                            >
                              <TableCell
                                colSpan={columns.length + (onSelectionChange ? 1 : 0)}
                                className='px-3 py-1.5'
                              >
                                <span className='flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-foreground'>
                                  <ChevronDown
                                    className={cn(
                                      'h-3.5 w-3.5 text-slate-400 transition-transform duration-200',
                                      collapsed && '-rotate-90'
                                    )}
                                  />
                                  {group.header}
                                </span>
                              </TableCell>
                            </TableRow>
                            {!collapsed && group.rows.map((row, i) => renderRow(row, i))}
                          </React.Fragment>
                        )
                      })
                    : rows.map((row, i) => renderRow(row, i))}

                  {(rowGroups ? rowGroups.length === 0 : rows.length === 0) && (
                    <TableRow>
                      <TableCell
                        colSpan={columns.length + (onSelectionChange ? 1 : 0)}
                        className='nvr-fade-in p-0 text-center align-middle text-[13px] text-slate-400'
                        style={
                          bodyMinHeight ? { height: Math.max(96, bodyMinHeight - 56) } : undefined
                        }
                      >
                        <div
                          className='sticky left-0 py-12'
                          style={emptyViewport ? { width: emptyViewport } : undefined}
                          data-table-empty
                        >
                          {typeof emptyMessage === 'string' ? (
                            <EmptyState icon={Inbox} title={emptyMessage} />
                          ) : (
                            emptyMessage
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
                {totalsRow && !rowGroups && rows.length > 0 && (
                  // Sticky per cell (not per row): a pinned cell sticks left/right AND bottom.
                  <tfoot className='text-[12px] tabular-nums' data-dt-totals>
                    <tr>
                      {onSelectionChange && (
                        <td
                          className={cn(
                            'sticky bottom-0 z-[3] border-t-2 border-slate-200 bg-slate-50 px-3 py-1.5 dark:border-border dark:bg-muted',
                            (pinFirstColumn || pinsActive) && 'left-0 z-[4]'
                          )}
                        />
                      )}
                      {(() => {
                        const labelAt = orderedColumns.findIndex(
                          (c) => totalsRow.cells[c.key] == null
                        )
                        return orderedColumns.map((col, i) => {
                          const pinned = pinsActive && !!pinPos[col.key]
                          const content = totalsRow.cells[col.key]
                          return (
                            <td
                              key={col.key}
                              style={pinStyle(col.key)}
                              data-dt-total-cell={content != null ? col.key : undefined}
                              className={cn(
                                'sticky bottom-0 z-[3] whitespace-nowrap border-t-2 border-slate-200 bg-slate-50 px-3 py-1.5 font-medium dark:border-border dark:bg-muted',
                                pinned && 'z-[4]',
                                pinned &&
                                  pinPos[col.key]?.seam &&
                                  (pinPos[col.key]?.side === 'left' ? 'border-r' : 'border-l'),
                                !pinsActive && pinFirstColumn && i === 0 && 'z-[4]',
                                !pinsActive &&
                                  pinFirstColumn &&
                                  i === 0 &&
                                  (onSelectionChange ? 'left-[39px]' : 'left-0')
                              )}
                            >
                              {content ??
                                (i === labelAt && totalsRow.label != null ? totalsRow.label : null)}
                            </td>
                          )
                        })
                      })()}
                    </tr>
                  </tfoot>
                )}
              </Table>
            </div>
            {hScrollProxy && <HScrollProxy scrollerRef={hScrollRef} />}
            {footer}

            {/* Pagination */}
            {!rowGroups && total > limit && (
              <div
                className='flex items-center justify-between border-t border-slate-100 py-1.5 pl-2 dark:border-border md:py-2.5 md:pl-4'
                // A host's corner float (admin's bug button) would cover Next / Last.
                style={{ paddingRight: 'calc(0.5rem + var(--nvr-corner-float, 0px))' }}
              >
                <PhonePager
                  className='w-full'
                  range={
                    <>
                      <span className='font-semibold text-slate-700 dark:text-slate-200'>
                        {formatNumber(start)}–{formatNumber(end)}
                      </span>{' '}
                      of {formatNumber(total)}
                    </>
                  }
                  prevDisabled={page <= 1}
                  nextDisabled={page >= totalPages}
                  onPrev={() => onPageChange(page - 1)}
                  onNext={() => onPageChange(page + 1)}
                />
                <p className='hidden text-[12px] text-slate-400 md:block'>
                  {formatNumber(start)}–{formatNumber(end)} of {formatNumber(total)} records
                </p>
                <div className='hidden items-center gap-1 md:flex'>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 px-2 text-[12px] text-slate-600'
                    disabled={page <= 1}
                    onClick={() => onPageChange(1)}
                    aria-label='First page'
                    data-tip='First page'
                  >
                    «
                  </Button>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 px-2.5 text-[12px] text-slate-600'
                    disabled={page <= 1}
                    onClick={() => onPageChange(page - 1)}
                  >
                    ← Prev
                  </Button>
                  <span className='px-2 text-[12px] text-slate-400'>
                    {formatNumber(page)} / {formatNumber(totalPages)}
                  </span>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 px-2.5 text-[12px] text-slate-600'
                    disabled={page >= totalPages}
                    onClick={() => onPageChange(page + 1)}
                  >
                    Next →
                  </Button>
                  <Button
                    variant='ghost'
                    size='sm'
                    className='h-7 px-2 text-[12px] text-slate-600'
                    disabled={page >= totalPages}
                    onClick={() => onPageChange(totalPages)}
                    aria-label='Last page'
                    data-tip='Last page'
                  >
                    »
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}
