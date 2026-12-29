import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ChevronRight,
  ClipboardPaste,
  Clock,
  Copy,
  FileUp,
  GripHorizontal,
  GripVertical,
  History,
  ListChecks,
  Loader2,
  Lock,
  PanelBottomOpen,
  Rows3,
  SquarePen,
  Trash2,
  Undo2,
  X,
  Zap
} from 'lucide-react'
import type React from 'react'
import {
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import {
  type ChangeReasonChallenge,
  ChangeReasonDialog,
  changeReasonChallenge
} from './ChangeReasonDialog'
import { gridMinWidth, useGridColumnWidths } from './grid-column-widths'
import { OverflowCellText } from './OverflowCellText'

/** A per-row consistency check: when `when` matches, `expect` must too.
 *  Ops: eq | neq | in | null | nnull; values compared as strings (ids for M2O). */
export interface RowLint {
  label: string
  when: { field: string; op?: 'eq' | 'neq' | 'in' | 'null' | 'nnull'; value?: unknown }
  expect: { field: string; op?: 'eq' | 'neq' | 'in' | 'null' | 'nnull'; value?: unknown }
}

function lintCondition(row: Record<string, unknown>, c: RowLint['when']): boolean {
  const v = row[c.field]
  const empty = v === null || v === undefined || v === ''
  const op = c.op ?? 'eq'
  if (op === 'null') return empty
  if (op === 'nnull') return !empty
  if (empty) return false
  const sv =
    typeof v === 'object' && v ? String((v as Record<string, unknown>).id ?? '') : String(v)
  if (op === 'in') {
    const list = Array.isArray(c.value) ? c.value : String(c.value ?? '').split(',')
    return list.map((x) => String(x).trim()).includes(sv)
  }
  const cv = String(c.value ?? '')
  return op === 'neq' ? sv !== cv : sv === cv
}

/** Labels of the lints a row fails. */
export function failingLints(
  row: Record<string, unknown>,
  lints: RowLint[] | null | undefined
): string[] {
  if (!lints?.length) return []
  const out: string[] = []
  for (const l of lints) {
    if (!l?.when?.field || !l?.expect?.field) continue
    if (!lintCondition(row, l.when)) continue
    if (lintCondition(row, l.expect)) continue
    out.push(l.label || `${l.when.field} vs ${l.expect.field}`)
  }
  return out
}

export interface RowRule {
  trigger_field?: string | null
  /** Additional trigger fields — any of them changing fires the rule. */
  trigger_fields?: string[] | null
  trigger_op?: string
  trigger_value?: string | null
  target_field: string
  target_type: 'set' | 'clear' | 'relation_field' | 'precedence' | 'pick' | 'lock'
  target_value?: string | null
  only_if_empty?: boolean
  seed_only?: boolean
  sort?: number
}
export interface ColumnPreset {
  name: string
  columns: string[]
}
export type MatchedDrawerConfig = {
  /** Rows selected by filter instead of an FK to the child row — values may be
   *  '$parent.id', '$parent.<field>', '$row.<field>', or literals; dotted keys
   *  become nested relation filters. Creates are seeded with `defaults`
   *  (same token resolution, plain columns only). */
  collection: string
  filters: Record<string, unknown>
  defaults?: Record<string, unknown>
}

export type DrawerRelationConfig =
  | string
  | { field: string; hint?: { sum_field: string; cap_field: string }; match?: MatchedDrawerConfig }

export type AutoAllocateConfig = {
  /** Button label; defaults to 'Auto allocate'. */
  label?: string
  /** drawer_relations entry (by field name) whose `match` supplies the
   *  existing-allocation query + create defaults for this grid's rows. */
  relation: string
  /** Grid row column holding the required quantity. */
  row_qty_field: string
  /** Quantity column on the allocation rows. */
  alloc_qty_field: string
  /** FK column on allocation rows pointing at a candidate record. */
  fk_field: string
  candidates: {
    collection: string
    /** Same '$parent.*' / '$row.*' token semantics as matched drawer filters. */
    filters: Record<string, unknown>
    /** Server sort, e.g. 'date' for FIFO. */
    sort?: string
    /** Gross capacity per candidate row, e.g. '0 - {{quantity}}'. */
    capacity_formula: string
    /** Candidates with net capacity below this are skipped (default 1). */
    min_capacity?: number
  }
}

import { toast } from 'sonner'
import {
  fieldDrilldownConfig,
  useDrilldown,
  useItemEditAuth,
  useNivaroClient,
  useParentDraft,
  useReimportHandler
} from '../../context'
import { del, get, patch, post } from '../../lib/commands'
import { useAfterIdle } from '../../lib/defer'
import { ERROR_HINTS } from '../../lib/error-hints'
import { describeError } from '../../lib/error-message'
import { errorToastOptions } from '../../lib/error-toast'
import { evaluateBoolean, evaluateNumeric } from '../../lib/expression'
import { numericIntlOptions, precisionOf } from '../../lib/format-value'
import { createCellAnnouncer, personInitials } from '../../lib/grid-cursors'
import { LineLockContext, lineLockMoves, useLineLocks } from '../../lib/line-locks'
import {
  formatCurrency,
  formatFieldNumber,
  formatGrouped,
  numberCurrencyOf,
  numberKindOf
} from '../../lib/number-format'
import { parentFigure } from '../../lib/pending-increase'
import { isOwnWrite } from '../../lib/own-writes'
import { fetchCollectionRelations, queryKeys } from '../../lib/query-keys'
import { useOptionalRealtime } from '../../lib/realtime'
import { useRecordReader } from '../../lib/record-loader'
import { midairCollisionOf } from '../../lib/record-outbox'
import { restoreSkippedNote } from '../../lib/restore-skipped'
import type { RuleProvenance } from '../../lib/rule-provenance'
import { userErrorMessage } from '../../lib/safe-error'
import { isFileCollection } from '../../lib/system-collections'
import { useBelowSm } from '../../lib/use-below-md'
import { useMyAccess } from '../../lib/use-permission'
import { cn, formatNumber, formatRelative, titleCase, toLocalDateString } from '../../lib/utils'
import { formulaInputsChanged } from '../../lib/write-formula'
import { ImportFromFileButton } from '../import/ImportFromFileButton'
import { OWN_RECORD_WRITES_EVENT, type OwnRecordWrites } from '../panels/RecordIntegrityBanner'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../ui/sheet'
import { useAddendumO2M, useAddendumView } from './AddendumFieldContext'
import { rowValues } from './bulk-multiply'
import {
  CompareCell,
  type CompareProposal,
  CompareProposalBanner,
  type CompareSeriesConfig,
  CompareStripChips,
  compareColumnClosed,
  compareColumnSum,
  compareRowFor,
  fmtMoney,
  GridStatChip,
  ReconcileAction,
  resolveCompareEndpoint,
  useCompareSeries
} from './CompareSeries'
import { FieldRenderer, resolveOptionFilterTokens } from './FieldRenderer'
import { nameFieldControl, primaryControl } from './field-a11y'
import { GridBulkEditDialog } from './GridBulkEditDialog'
import { type PasteKind, type PasteRowsConfig, pasteKindOf } from './grid-paste'
import {
  cellSearchTexts,
  extraSearchRows,
  GRID_READ_LIMIT,
  GRID_SEARCH_HIGHLIGHT_CSS,
  GRID_SEARCH_MIN_ROWS,
  GRID_SEARCH_ROOT_ATTR,
  GridSearchBox,
  pendingRowVisibility,
  searchWords,
  textMatchesWords,
  useDebouncedValue,
  useGridChildTotal,
  useGridSearchHighlight,
  useGridSearchShortcut,
  useGridServerSearch
} from './grid-search'
import {
  changedSince,
  duplicateValues,
  type GridTools,
  type GroupView,
  groupNameOf,
  offeredGroupViews,
  peekUndo,
  popUndo,
  pushUndo,
  type RowLimit,
  relatedIdOf,
  rowLimitErrors,
  subscribeUndo,
  type UndoEntry,
  undoKey
} from './grid-tools'
import {
  applyDisplayTemplate,
  type ChoiceTone,
  EMPTY_NESTED_OPS,
  fieldChoiceLabel,
  fieldChoiceTone,
  parseJson,
  SENTINEL_FIELDS,
  SYSTEM_FIELDS
} from './helpers'
import {
  incrementGuarded,
  type LineConflict,
  lineConflictKey,
  lineLabelOf,
  resolveLineCollision,
  rowBaseBookFor,
  snapshotRowBases,
  writeLineGuarded
} from './line-midair'
import {
  changedRowFields,
  checkNumberEntry,
  computedColumnErrors,
  dropRevertedFields,
  isRealLineEdit,
  lineRuleErrors,
  NUMBER_FIELD_TYPES,
  zeroQtyColumn
} from './line-qty'
import { LineCollisionDialog } from './MidairCollisionDialog'
import { NestedRelationEditor } from './NestedRelationEditor'
import {
  type LiveRowsCtx,
  type OpenEditorCommit,
  type StagedRelOps,
  useLiveRows,
  useO2MStaging,
  useStagedRelations
} from './O2MStagingContext'
import { PasteRowsDialog, type PasteWriteResult } from './PasteRowsDialog'
import { PhoneRowEditorSheet } from './PhoneRowEditorSheet'
import {
  isEmptyValue,
  type PartnerLineReport,
  PartnerNeedBadge,
  PartnerNeedCellMark,
  usePartnerNeeds
} from './partner-needs'
import { RelationCombobox } from './RelationCombobox'
import { RemovedLineNote, type RemovedLineState } from './RemovedLineNote'
import { RowCommentButton, useRowCommentCounts } from './RowComments'
import {
  parseImportStamp,
  type RestoreContext,
  RowHistorySheet,
  type RowRevisionEntry
} from './RowHistorySheet'
import {
  RowMatchDot,
  RowMatchPanel,
  type RowMatchPanelConfig,
  rowFromCandidate,
  useRowMatches
} from './RowMatchPanel'
import { RowWatchButton } from './RowWatchButton'
import { RuleProvenanceChip } from './RuleProvenancePopover'
import {
  cleanLineLabel,
  type LineRemovedBy,
  nextLineAfter,
  removedLineName,
  restorableLine,
  unsavedLineChanges
} from './removed-line'
import { sortRowsByField } from './row-sort'
import { type GridSetAllConfig, normalizeSetAllRows, SetAllRowsButton } from './SetAllRowsButton'
import { SplitLinesButton } from './SplitLinesButton'
import type { CMSField, CMSRelation, NestedOps } from './types'
import { useFillSpacer, useFillViewport } from './use-fill-viewport'

// ── ERP error-blob mining (submission_errors) ────────────────────────────────
// Oracle-style ERPs wrap a JSON fragment ("o:errorDetails": [{ detail: … }]) in an
// XML element whose content is HTML-entity-escaped — decode and pull every
// "detail" value; fall back to a tag-stripped copy of the message. Mirrors
// extractErpErrorDetails on the server.
const ERP_XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  amp: '&',
  '#39': "'"
}
/** Copied lines without the values this record does not offer (army6 M5):
 *  per M2O column, `available` holds the ids the target's cascade/option
 *  filter allows; a value outside it is dropped. `dropped[i]` names the
 *  fields row i lost. A column with no entry in `available` is not judged. */
export function dropUnavailableValues(
  rows: Array<Record<string, unknown>>,
  available: Map<string, Set<string>>
): { rows: Array<Record<string, unknown>>; dropped: string[][] } {
  const dropped: string[][] = []
  const out = rows.map((row) => {
    const lost: string[] = []
    const next = { ...row }
    for (const [field, ok] of available) {
      const v = row[field]
      if (v == null || v === '') continue
      if (!ok.has(String(v))) {
        delete next[field]
        lost.push(field)
      }
    }
    dropped.push(lost)
    return next
  })
  return { rows: out, dropped }
}

/** The line's × — labelled, and for a SAVED line a two-step: the first click arms it for 3 s,
 *  the second deletes (b09-N7). A staged (unsaved) line goes at once. Armed, it says so in words:
 *  a solid red "Delete?" pill that grows left over the row's other icons from the same spot, so
 *  the second press lands on it (bids walk L1: a faint tint on a 12 px × read as nothing). */
export function DeleteLineButton({
  saved,
  onDelete
}: {
  saved: boolean
  onDelete: (e: React.MouseEvent) => void
}) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(t)
  }, [armed])
  return (
    <span className='relative inline-flex'>
      <button
        type='button'
        aria-label={armed ? 'Click again to delete this line' : 'Delete line'}
        data-tip={armed ? undefined : 'Delete line'}
        data-armed={armed ? '' : undefined}
        onClick={(e) => {
          e.stopPropagation()
          if (saved && !armed) {
            setArmed(true)
            return
          }
          setArmed(false)
          onDelete(e)
        }}
        onKeyDown={(e) => {
          if (armed && e.key === 'Escape') {
            e.stopPropagation()
            setArmed(false)
          }
        }}
        className={
          armed
            ? 'absolute right-0 top-1/2 z-10 inline-flex -translate-y-1/2 items-center gap-1 whitespace-nowrap rounded-md bg-red-600 py-1 pl-1.5 pr-2 text-[11px] font-semibold leading-none text-white shadow-[0_2px_8px_-2px_rgba(185,28,28,0.55)] outline-none ring-2 ring-red-600/25 transition-colors hover:bg-red-700 focus-visible:ring-red-400 dark:bg-red-500 dark:hover:bg-red-600'
            : 'rounded p-0.5 text-slate-300 hover:text-red-500 focus-visible:text-red-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300 dark:text-slate-500 dark:hover:text-red-400'
        }
      >
        {armed ? (
          <>
            <Trash2 className='h-3 w-3' aria-hidden />
            Delete?
          </>
        ) : (
          <X className='h-3 w-3' aria-hidden />
        )}
      </button>
      {/* Keeps the ×'s slot while the pill floats over it, so nothing beside it moves. */}
      {armed && <span className='block h-4 w-4' aria-hidden />}
    </span>
  )
}

/** Amber outline + triangle around a display value the cascade sweep flagged
 *  stale, with an INSTANT hover tooltip (pointer-events-none body portal —
 *  native `title` waits on the OS timer, inline text squishes in cells). */
function StaleValueFlag({ children }: { children: React.ReactNode }) {
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null)
  return (
    <span
      data-stale-flag
      className='inline-flex max-w-full items-center gap-1 rounded border border-amber-300 bg-amber-50/70 px-1.5 py-0.5 dark:border-amber-500/50 dark:bg-amber-500/10'
      onMouseEnter={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        const flipUp = window.innerHeight - r.bottom < 80
        setTip({ x: r.left, y: flipUp ? r.top - 54 : r.bottom + 4 })
      }}
      onMouseLeave={() => setTip(null)}
    >
      <AlertTriangle className='h-3 w-3 shrink-0 text-amber-500' />
      <span className='min-w-0 truncate'>{children}</span>
      {tip &&
        createPortal(
          <div
            style={{ position: 'fixed', left: tip.x, top: tip.y, zIndex: 130 }}
            className='pointer-events-none max-w-[300px] rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11.5px] leading-snug text-amber-800 shadow-md dark:border-amber-500/40 dark:bg-[#2a2113] dark:text-amber-300'
          >
            Not an available option for the current form values — edit the row to pick another
          </div>,
          document.body
        )}
    </span>
  )
}

function mineErpDetails(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const decoded = raw.replace(
    /&(lt|gt|quot|amp|#39);/g,
    (_, e: string) => ERP_XML_ENTITIES[e] ?? ''
  )
  const out: string[] = []
  const re = /"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let m: RegExpExecArray | null = re.exec(decoded)
  while (m) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string)
    } catch {
      out.push(m[1])
    }
    m = re.exec(decoded)
  }
  if (out.length === 0) {
    const flat = decoded
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (flat) out.push(flat.slice(0, 400))
  }
  return out
}

interface RowRevision {
  id: number
  delta: Record<string, unknown> | null
  data: Record<string, unknown>
  timestamp?: string
  action?: string
  comment?: string | null
  first_name?: string | null
  last_name?: string | null
  user_email?: string | null
}

interface O2MRevisionEntry {
  item_id: string
  action: string
  timestamp: string
  comment?: string | null
  first_name?: string | null
  last_name?: string | null
  user_email?: string | null
  revision_id: number
  data: Record<string, unknown>
  delta: Record<string, unknown> | null
}

/** Per (row, field): who last changed it and when — the cell-history entry. */
type CellProvenance = Record<
  string,
  Record<string, { at: string; who: string; revision_id: number; reason?: string | null }>
>

const NON_DISPLAY_TYPES = new Set([
  'alias',
  'o2m',
  'm2m',
  'm2a',
  'presentation',
  'group',
  'divider'
])
// Built-in preset sentinel: shows every displayCols entry, no relation summary columns.
// Not a real ColumnPreset — never appears in columnPresets, only in activePreset/default_preset.
const ALL_PRESET_SENTINEL = '__all__'

/**
 * A one-click rewrite of every row in the grid, driven by an aggregate of a
 * related collection.
 *
 * A "Close Out Lines" action is one instance of this shape: for each request
 * line, sum `open_unbilled_amount` across the PO lines pointing at it and, where
 * the line covers that remainder, subtract it. Expressed as config rather than
 * host code so any collection can do the same:
 *
 *   {label:'Close Out Lines', relation:'po_line_items',
 *    aggregate:{field:'open_unbilled_amount', op:'sum'},
 *    guard:'{{amount}} >= {{__agg__}}',
 *    set:{amount:'{{amount}} - {{__agg__}}'}}
 *
 * `{{__agg__}}` is the aggregate for that row (same token match-agg-column
 * uses); every other `{{field}}` reads the row's current value. Rows failing
 * the guard are left exactly as they are.
 *
 * Writes go through the SAME paths a manual cell edit uses, so a staged grid
 * (new record, addendum, save_mode 'pending') stages the change and an
 * immediate grid PATCHes it — the action never invents its own persistence.
 */
/** options.open_rows: the drill-down sheet a read-only grid's row opens in. */
export interface GridOpenRowsConfig {
  layout_id?: number | null
  width?: number | string | null
}

export interface GridStatConfig {
  label: string
  /** Expression — `{{$parent.amount}} - {{$sum.total}}`. */
  value: string
  format?: 'currency' | 'number'
  /** 'danger' paints a negative result red (the "over" state). */
  negative?: 'danger'
}

/** Row-editor action: spread a remaining amount across a row's empty fields
 *  (a forecast year's open months). `remaining` is a grid-token expression —
 *  `{{$parent.amount}} - {{$sum.total}}` — evaluated with the row
 *  being edited included in the sums, so spreading once lands the balance on
 *  the target fields and a second click has nothing left. */
export interface GridSpreadConfig {
  fields: string[]
  remaining: string
  label?: string
  /** Fill only empty/zero targets (default true); false = overwrite all. */
  only_empty?: boolean
  format?: 'currency' | 'number'
  /** Shapes offered beside the button (default all: even, front-loaded,
   *  back-loaded, and "like the previous row" when one exists). */
  presets?: SpreadPreset[]
  /** Also offer a grid-level spread over every row's empty targets
   *  (default true). */
  across_rows?: boolean
}

export type SpreadPreset = 'even' | 'front' | 'back' | 'shape'

/** `amount` over `n` slots by shape, cent-rounded with the dust on the last
 *  slot. `shape` weights drive 'shape' (an all-zero shape falls back to even). */
export function spreadAmounts(
  amount: number,
  n: number,
  preset: SpreadPreset,
  shape?: number[]
): number[] {
  if (n <= 0) return []
  let w: number[]
  if (preset === 'front') w = Array.from({ length: n }, (_, i) => n - i)
  else if (preset === 'back') w = Array.from({ length: n }, (_, i) => i + 1)
  else if (preset === 'shape' && shape && shape.some((x) => x > 0))
    w = shape.slice(0, n).map((x) => Math.max(0, x))
  else w = Array.from({ length: n }, () => 1)
  while (w.length < n) w.push(0)
  const total = w.reduce((a, b) => a + b, 0) || 1
  const out: number[] = []
  let used = 0
  for (let i = 0; i < n; i++) {
    if (i === n - 1) {
      out.push(Math.round((amount - used) * 100) / 100)
    } else {
      const v = Math.floor(((amount * w[i]) / total) * 100) / 100
      out.push(v)
      used += v
    }
  }
  return out
}

export interface GridSumCapConfig {
  /** Column summed over the grid (write-computed columns are derived per row). */
  field: string
  /** Expression for the ceiling — `{{$parent.amount}}`. */
  cap: string
  format?: 'currency' | 'number'
  label?: string
  message?: string
}

export interface RowBulkActionConfig {
  label: string
  /** O2M alias on the ROW's collection pointing at the rows to aggregate. */
  relation: string
  aggregate: { field: string; op?: 'sum' | 'count' | 'min' | 'max' }
  /** Optional per-row condition; rows that fail are skipped untouched. */
  guard?: string
  /** field → formula. */
  set: Record<string, string>
  confirm?: string
  variant?: 'default' | 'danger'
}

/** Rows a grid loads for one parent. Also the point past which a live rollup
 *  refuses to sum, since the set on screen is no longer the whole set. */
const O2M_ROW_LIMIT = 1000

function hashString(v: string): number {
  let h = 0
  for (let i = 0; i < v.length; i++) h = (h * 31 + v.charCodeAt(i)) | 0
  return h
}

/**
 * Numeric client-side formula for a grid row.
 *
 * Delegates to the shared expression engine (lib/expression.ts) rather than
 * substituting values into the string and `eval`ing the result, which is what
 * this did before: a token whose value was not a bare number could change the
 * shape of the expression instead of just its inputs. `missing: 'zero'` keeps
 * the previous behaviour for every formula already configured — an unset
 * `allocated_total` still reads as 0, not as nothing.
 */
/** A short human handle for one grid row — the watch subscription's label
 *  ("line 3", "2026"); the server names the row properly when it notifies. */
function rowLabelOf(row: Record<string, unknown>): string | null {
  if (row.line_number != null && row.line_number !== '') return `line ${row.line_number}`
  for (const k of ['year', 'name', 'title', 'label', 'number']) {
    const v = row[k]
    if (v != null && v !== '' && typeof v !== 'object') return String(v).slice(0, 60)
  }
  return null
}

export function evalClientFormula(formula: string, row: Record<string, unknown>): number | null {
  return evaluateNumeric(formula, row)
}

/** A parent→child picker cascade. `on_unavailable` opts a rule into the
 *  swap: when the USER changes the parent this session and a row's current
 *  value is no longer offered under the new parent, the row is re-pointed to
 *  the target row that keeps the `keep` columns of the old value and takes
 *  the `replace` columns from the parent's defaults (same entry shape as
 *  pinned_options — `when` gates read parent fields only). The swap runs the
 *  grid's row rules with the child field as the changed field, so every
 *  downstream derivation (category type, ERP category, task…) follows. */
type CascadeSwapConfig = {
  keep?: string[]
  replace: Record<string, PinnedCfg[]>
  label?: string
}
type CascadeRule = { parent_field: string; child_field: string; on_unavailable?: CascadeSwapConfig }
type PinnedCfg = {
  when?: { field: string; op?: string; value?: string | string[] }
  parent_field: string
  parent_collection: string
  source_field: string
  tag?: string
}
type CascadeResolution =
  | { type: 'none'; reason?: string }
  | { type: 'direct_fk'; filter_column: string }
  | { type: 'm2m_junction'; table: string; self_fk: string; filter_fk: string }

function getUniqueKey(row: Record<string, unknown>, fields: string[]): string {
  return fields
    .map((f) => {
      const staged = row[`__m2m_${f}`]
      return String(staged !== undefined ? (staged ?? '') : (row[f] ?? ''))
    })
    .join('\x00')
}

function resolveMatchToken(
  token: unknown,
  rowData: Record<string, unknown>,
  parentId: string | null,
  parentDraft: Record<string, unknown> | undefined
): unknown {
  if (typeof token !== 'string') return token
  if (token === '$parent.id') return parentId
  if (token.startsWith('$parent.')) return parentDraft?.[token.slice('$parent.'.length)]
  if (token.startsWith('$row.')) return rowData[token.slice('$row.'.length)]
  return token
}

/** Build {filter, seed} for a matched drawer relation; null when any filter
 *  token is unresolved (editor renders its saved-row hint instead). */
function buildMatchedDrawer(
  match: MatchedDrawerConfig,
  rowData: Record<string, unknown>,
  parentId: string | null,
  parentDraft: Record<string, unknown> | undefined
): { query: Record<string, unknown>; seed: Record<string, unknown> } | null {
  const query: Record<string, unknown> = {}
  for (const [path, token] of Object.entries(match.filters ?? {})) {
    const v = resolveMatchToken(token, rowData, parentId, parentDraft)
    if (v === null || v === undefined || v === '') return null
    // Logical-operator keys (_or/_and) pass their resolved value through raw
    if (path.startsWith('_')) {
      query[path] = v
      continue
    }
    // Operator objects ({_neq: true}) pass through as the clause itself
    const clause =
      typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { _eq: v }
    if (path.includes('.')) {
      const segs = path.split('.')
      let nested: Record<string, unknown> = clause
      for (let i = segs.length - 1; i >= 1; i--) nested = { [segs[i]]: nested }
      query[segs[0]] = nested
    } else {
      query[path] = clause
    }
  }
  const seed: Record<string, unknown> = {}
  for (const [col, token] of Object.entries(match.defaults ?? {})) {
    const v = resolveMatchToken(token, rowData, parentId, parentDraft)
    if (v !== null && v !== undefined && v !== '') seed[col] = v
  }
  return { query, seed }
}

export type AllocateDrawerConfig = {
  /** Option collection browsed in the drawer (e.g. request_lines). */
  collection: string
  /** Grid FK column that receives the picked option's id. */
  target_field: string
  /** Grid column that receives the entered amount. */
  value_field: string
  title?: string
  value_label?: string
  /** Option filter — same '$parent.<field>' token semantics as option_filter. */
  filter?: Record<string, unknown>
  /** Display columns over the option rows: dotted paths resolve via nested
   *  field expansion; formula entries compute from the option row's values. */
  columns?: Array<
    string | { path?: string; label?: string; format?: string; formula?: string; width?: number }
  >
  /** Group option rows under collapsible headers by this (dotted) path —
   *  e.g. allocation lines grouped by their parent record. Groups start collapsed;
   *  groups containing an existing allocation start expanded. */
  group_by?: string
  /** Per-row allocation ceiling formula (same tokens as column formulas incl.
   *  {{__saved__}} = this row's saved amount): inputs clamp to it on commit
   *  and show invalid state while exceeding it. */
  value_max?: string
}

function walkPath(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (cur, seg) =>
        cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined,
      obj
    )
}

function fmtDrawerVal(v: unknown, format?: string, colOptions?: unknown, path?: string): string {
  if (format === 'presence')
    return v !== null && v !== undefined && String(v).trim() !== '' ? 'Yes' : 'No'
  if (v === null || v === undefined || v === '') return '—'
  if (format === 'currency' && Number.isFinite(Number(v)))
    return Number(v).toLocaleString('en-US', numericIntlOptions(colOptions, 'currency'))
  // A number reads grouped unless the path names a reference (an id, a PO number).
  if (typeof v === 'number' || typeof v === 'string')
    return formatFieldNumber(v, { field: (path ?? '').split('.').pop() }) || String(v)
  return String(v)
}

/** Allocate-cost-style drawer: browse every eligible option row with
 *  context columns, type an amount per row → grid rows are created/updated/
 *  removed live. Generic over any O2M grid via options.allocate_drawer. */
function AllocateDrawer({
  config,
  relatedCollection,
  manyField,
  parentId,
  rows,
  rowDefaults,
  parentDraft,
  invalidate,
  onLocalWrite,
  staging,
  stagingActive,
  pendingRows,
  pendingEdits,
  pendingDeletes,
  writeRow,
  stagedBase
}: {
  config: AllocateDrawerConfig
  relatedCollection: string
  manyField: string
  parentId: string
  rows: Record<string, unknown>[]
  rowDefaults: Record<string, unknown>
  parentDraft: Record<string, unknown> | undefined
  invalidate: () => void
  /** A live write landed for this grid row (null = a row was created). */
  onLocalWrite?: (rowId: string | null) => void
  /** When stagingActive, drawer edits queue into O2M staging and land with the
   *  outer form's Save — nothing writes immediately. */
  staging?: ReturnType<typeof useO2MStaging>
  stagingActive?: boolean
  pendingRows?: Record<string, unknown>[]
  pendingEdits?: Map<string, Record<string, unknown>>
  pendingDeletes?: Set<string>
  /** The grid's guarded write of one saved row (H4): against the base the
   *  grid read it at; false = a mid-air collision, shown in the chooser. */
  writeRow?: (rowId: string, body: Record<string, unknown>) => Promise<boolean>
  /** Keys a staged edit of a saved row carries (its read-time base). */
  stagedBase?: (rowId: string) => Record<string, unknown>
}) {
  const client = useNivaroClient()
  const [open, setOpen] = useState(false)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [expandedGroups, setExpandedGroups] = useState<Set<string> | null>(null)

  const columns = useMemo(
    () =>
      (config.columns ?? []).map((c) =>
        typeof c === 'string'
          ? {
              path: c,
              label: undefined as string | undefined,
              format: undefined as string | undefined,
              formula: undefined as string | undefined,
              width: undefined as number | undefined
            }
          : c
      ),
    [config.columns]
  )
  const resolvedFilter = useMemo(
    () => resolveOptionFilterTokens(config.filter, parentDraft, parentId),
    [config.filter, parentDraft, parentId]
  )
  const fetchFields = useMemo(() => {
    const set = new Set<string>(['id'])
    if (config.group_by) set.add(config.group_by)
    const addRef = (ref: string) => {
      // Live tokens ({{__input__}}/{{__saved__}}) are computed client-side,
      // never fetched as columns.
      if (!/^__\w+__$/.test(ref)) set.add(ref)
    }
    for (const c of columns) {
      if (c.path) addRef(c.path)
      for (const m of (c.formula ?? '').matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) addRef(m[1])
    }
    return [...set].join(',')
  }, [columns, config.group_by])

  const { data: options = [], isLoading: optionsLoading } = useQuery<Record<string, unknown>[]>({
    queryKey: [
      'allocate-options',
      config.collection,
      JSON.stringify(resolvedFilter ?? null),
      fetchFields
    ],
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown>[] }>(
          get(`/items/${config.collection}`, {
            ...(resolvedFilter ? { filter: JSON.stringify(resolvedFilter) } : {}),
            fields: fetchFields,
            limit: 500
          })
        )
        .then((r) => r.data ?? []),
    enabled: open,
    staleTime: 0,
    // Low (seamless) 2: a refetch (or a filter change) keeps the table — and the amount input
    // the person is typing in — on screen; the spinner is for the first load only.
    placeholderData: (prev) => prev
  })

  const rowByOption = useMemo(() => {
    const map = new Map<string, Record<string, unknown>>()
    for (const r of rows) {
      const t = r[config.target_field]
      if (t != null) map.set(String(t), r)
    }
    return map
  }, [rows, config.target_field])

  /** Effective allocation for an option, staging-aware: pending edits win over
   *  saved values, queued deletes read as no allocation, queued new rows count. */
  function effectiveFor(optId: string): {
    savedRow: Record<string, unknown> | undefined
    pendingIdx: number
    amount: number
    deleted: boolean
  } {
    const savedRow = rowByOption.get(optId)
    const savedId = savedRow?.id != null ? String(savedRow.id) : null
    const deleted = !!(savedId && pendingDeletes?.has(savedId))
    const pendingIdx = (pendingRows ?? []).findIndex(
      (r) => String(r[config.target_field]) === optId
    )
    let amount = 0
    if (pendingIdx >= 0) amount = Number((pendingRows ?? [])[pendingIdx][config.value_field]) || 0
    else if (savedRow && !deleted) {
      const edit = savedId ? pendingEdits?.get(savedId) : undefined
      amount =
        Number(
          edit && config.value_field in edit
            ? edit[config.value_field]
            : savedRow[config.value_field]
        ) || 0
    }
    return { savedRow, pendingIdx, amount, deleted }
  }

  async function commit(optionId: string, raw: string, option?: Record<string, unknown>) {
    let amount = raw.trim() === '' ? null : Number(raw)
    if (amount !== null && !Number.isFinite(amount)) return
    if (amount !== null && option) {
      const max = rowMax(option)
      if (max !== null && amount > max) {
        amount = Math.max(0, Math.round(max * 100) / 100)
        setDrafts((d) => ({ ...d, [optionId]: String(amount) }))
      }
    }

    // Staged mode: queue into O2M staging — lands with the outer form's Save
    if (stagingActive && staging) {
      const { savedRow, pendingIdx, deleted } = effectiveFor(optionId)
      const savedId = savedRow?.id != null ? String(savedRow.id) : null
      if (amount === null || amount === 0) {
        if (pendingIdx >= 0) staging.removeRow(relatedCollection, manyField, pendingIdx)
        else if (savedId && !deleted) {
          staging.cancelPendingEdit(relatedCollection, manyField, savedId)
          staging.queueDelete(relatedCollection, manyField, savedId)
        }
      } else if (pendingIdx >= 0) {
        staging.updateRow(relatedCollection, manyField, pendingIdx, {
          ...(pendingRows ?? [])[pendingIdx],
          [config.value_field]: amount
        })
      } else if (savedId) {
        if (deleted) staging.cancelPendingDelete(relatedCollection, manyField, savedId)
        staging.queueEdit(relatedCollection, manyField, savedId, {
          [config.value_field]: amount,
          ...(stagedBase?.(savedId) ?? {})
        })
      } else {
        staging.queueRow(relatedCollection, manyField, {
          ...rowDefaults,
          [config.target_field]: optionId,
          [config.value_field]: amount
        })
      }
      return
    }

    const existing = rowByOption.get(optionId)
    setSavingId(optionId)
    try {
      if (amount === null || amount === 0) {
        if (existing?.id != null)
          await client.request(del(`/items/${relatedCollection}/${existing.id}`))
      } else if (existing?.id != null) {
        if (Number(existing[config.value_field]) !== amount) {
          const body = { [config.value_field]: amount }
          if (writeRow) await writeRow(String(existing.id), body)
          else await client.request(patch(`/items/${relatedCollection}/${existing.id}`, body))
        }
      } else {
        await client.request(
          post(`/items/${relatedCollection}`, {
            ...rowDefaults,
            [config.target_field]: optionId,
            [config.value_field]: amount,
            [manyField]: parentId
          })
        )
      }
      onLocalWrite?.(existing?.id != null ? String(existing.id) : null)
      invalidate()
    } catch {
      /* row save errors surface via grid refresh */
    } finally {
      setSavingId(null)
    }
  }

  function evalFormulaNumeric(
    formula: string,
    option: Record<string, unknown>,
    extras: Record<string, number>
  ): number | null {
    // `extras` (__input__ / __saved__ / __agg__) are resolved ahead of the
    // option's own fields, which is what makes an Available-style column react
    // as the user types.
    return evaluateNumeric(formula, (ref) => (ref in extras ? extras[ref] : walkPath(option, ref)))
  }

  // {{__input__}} = the row's live input (draft, else saved); {{__saved__}} =
  // the row's saved amount — lets Available-style columns react as you type.
  function rowExtras(optId: string): Record<string, number> {
    const existing = rowByOption.get(optId)
    const saved = Number(existing?.[config.value_field] ?? 0) || 0
    const draftRaw = drafts[optId]
    const effective = stagingActive ? effectiveFor(optId).amount : saved
    const input = draftRaw !== undefined && draftRaw !== '' ? Number(draftRaw) || 0 : effective
    return { __input__: input, __saved__: saved }
  }

  function evalFormula(formula: string, option: Record<string, unknown>): string {
    const v = evalFormulaNumeric(formula, option, rowExtras(String(option.id)))
    return v === null ? '—' : v.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  }

  function rowMax(option: Record<string, unknown>): number | null {
    if (!config.value_max) return null
    // Ceiling excludes the live input itself — use saved-only extras
    const existing = rowByOption.get(String(option.id))
    const saved = Number(existing?.[config.value_field] ?? 0) || 0
    return evalFormulaNumeric(config.value_max, option, { __input__: saved, __saved__: saved })
  }

  return (
    <>
      <button
        type='button'
        onClick={() => setOpen(true)}
        className='h-6 rounded border border-nvr-cyan/50 bg-nvr-cyan/5 px-2.5 text-nvr-navy transition-colors hover:border-nvr-cyan hover:bg-nvr-cyan/10 dark:text-nvr-cyan'
      >
        Allocate…
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side='right' className='w-[92vw] sm:max-w-[1200px] overflow-y-auto p-0'>
          <SheetHeader className='border-b border-slate-200 px-5 py-3'>
            <SheetTitle className='text-[14px]'>{config.title ?? 'Allocate'}</SheetTitle>
          </SheetHeader>
          <div className='p-4'>
            <p className='mb-2 text-[11px] text-slate-400'>
              Enter an amount to allocate a line — clearing it removes the allocation.
            </p>
            {optionsLoading ? (
              <div className='py-10 text-center'>
                <Loader2 className='inline h-4 w-4 animate-spin text-slate-400' />
              </div>
            ) : options.length === 0 ? (
              <p className='py-10 text-center text-[12px] text-slate-400'>
                No eligible rows for the current record's filters.
              </p>
            ) : (
              <div className='overflow-x-auto rounded-lg border border-slate-200'>
                <table className='w-full text-left text-[12px]'>
                  <thead>
                    <tr className='border-b border-slate-200 bg-slate-50'>
                      {columns.map((c, i) => (
                        <th
                          key={i}
                          className='whitespace-nowrap px-2.5 py-1.5 text-[11px] font-medium text-slate-500'
                        >
                          {c.label ?? titleCase((c.path ?? '').split('.').pop() ?? '')}
                        </th>
                      ))}
                      <th className='whitespace-nowrap px-2.5 py-1.5 text-[11px] font-medium text-slate-500'>
                        {config.value_label ?? 'Allocate'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className='divide-y divide-slate-100'>
                    {(() => {
                      // Grouping: ordered unique group values; expanded set defaults
                      // to groups holding an existing allocation.
                      const groupOf = (o: Record<string, unknown>) =>
                        config.group_by ? String(walkPath(o, config.group_by) ?? '—') : ''
                      let orderedOptions = options
                      let groupsInOrder: string[] = []
                      if (config.group_by) {
                        groupsInOrder = [...new Set(options.map(groupOf))]
                        orderedOptions = groupsInOrder.flatMap((g) =>
                          options.filter((o) => groupOf(o) === g)
                        )
                      }
                      const expanded =
                        expandedGroups ??
                        new Set(
                          options.filter((o) => effectiveFor(String(o.id)).amount > 0).map(groupOf)
                        )
                      const toggle = (g: string) =>
                        setExpandedGroups((prev) => {
                          const next = new Set(prev ?? expanded)
                          if (next.has(g)) next.delete(g)
                          else next.add(g)
                          return next
                        })
                      const out: React.ReactNode[] = []
                      let lastGroup: string | null = null
                      for (const opt of orderedOptions) {
                        const optId = String(opt.id)
                        const g = groupOf(opt)
                        if (config.group_by && g !== lastGroup) {
                          lastGroup = g
                          const members = options.filter((o) => groupOf(o) === g)
                          const allocatedIn = members.filter(
                            (o) => effectiveFor(String(o.id)).amount > 0
                          ).length
                          // Per-column numeric sums in the header row: currency
                          // path columns and formula columns sum across members;
                          // the input column sums live drafts/saved amounts.
                          const summable = columns.map(
                            (c) => !!c.formula || c.format === 'currency'
                          )
                          const firstSum = summable.indexOf(true)
                          const labelSpan = firstSum === -1 ? columns.length : Math.max(1, firstSum)
                          const sumFor = (ci: number): string => {
                            const c = columns[ci]
                            let total = 0
                            for (const m of members) {
                              const v = c.formula
                                ? evalFormulaNumeric(c.formula, m, rowExtras(String(m.id)))
                                : Number(walkPath(m, c.path ?? ''))
                              if (v !== null && Number.isFinite(v)) total += v
                            }
                            return total.toLocaleString('en-US', {
                              style: 'currency',
                              currency: 'USD'
                            })
                          }
                          const inputSum = members.reduce(
                            (t, m) => t + rowExtras(String(m.id)).__input__,
                            0
                          )
                          out.push(
                            <tr
                              key={`__group_${g}`}
                              className='border-b border-slate-200 bg-slate-100/80'
                            >
                              <td colSpan={labelSpan} className='px-2 py-1'>
                                <button
                                  type='button'
                                  onClick={() => toggle(g)}
                                  className='flex w-full items-center gap-1.5 text-left'
                                >
                                  <ChevronRight
                                    className={cn(
                                      'h-3 w-3 shrink-0 text-slate-400 transition-transform',
                                      expanded.has(g) && 'rotate-90'
                                    )}
                                  />
                                  <span className='text-[11.5px] font-semibold text-slate-600'>
                                    {g}
                                  </span>
                                  <span className='rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500'>
                                    {members.length} line{members.length !== 1 ? 's' : ''}
                                  </span>
                                  {allocatedIn > 0 && (
                                    <span className='rounded-full bg-nvr-cyan/15 px-1.5 py-0.5 text-[10px] font-medium text-[#0891b2]'>
                                      {allocatedIn} allocated
                                    </span>
                                  )}
                                </button>
                              </td>
                              {columns.slice(labelSpan).map((c, i) => (
                                <td
                                  key={i}
                                  className='whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold tabular-nums text-slate-600'
                                >
                                  {summable[labelSpan + i] ? sumFor(labelSpan + i) : ''}
                                </td>
                              ))}
                              <td className='whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold tabular-nums text-[#0891b2]'>
                                {inputSum > 0
                                  ? inputSum.toLocaleString('en-US', {
                                      style: 'currency',
                                      currency: 'USD'
                                    })
                                  : ''}
                              </td>
                            </tr>
                          )
                        }
                        if (config.group_by && !expanded.has(g)) continue
                        const eff = effectiveFor(optId)
                        const existing = eff.amount > 0 ? (eff.savedRow ?? {}) : undefined
                        const current = drafts[optId] ?? (eff.amount > 0 ? String(eff.amount) : '')
                        out.push(
                          <tr key={optId} className={cn(existing && 'bg-nvr-cyan/5')}>
                            {columns.map((c, i) => {
                              const text = c.formula
                                ? evalFormula(c.formula, opt)
                                : fmtDrawerVal(
                                    walkPath(opt, c.path ?? ''),
                                    c.format,
                                    undefined,
                                    c.path
                                  )
                              return (
                                <td
                                  key={i}
                                  title={c.width ? text : undefined}
                                  style={c.width ? { maxWidth: c.width } : undefined}
                                  className={cn(
                                    'px-2.5 py-1.5 text-slate-700',
                                    c.width ? 'truncate' : 'whitespace-nowrap'
                                  )}
                                >
                                  {text}
                                </td>
                              )
                            })}
                            <td className='px-2.5 py-1'>
                              <div className='flex items-center gap-1.5'>
                                {(() => {
                                  const max = rowMax(opt)
                                  const exceeds =
                                    max !== null && current !== '' && Number(current) > max
                                  return (
                                    <input
                                      type='number'
                                      min={0}
                                      value={current}
                                      title={
                                        max !== null
                                          ? `Max ${max.toLocaleString('en-US', { style: 'currency', currency: 'USD' })}`
                                          : undefined
                                      }
                                      onChange={(e) =>
                                        setDrafts((d) => ({ ...d, [optId]: e.target.value }))
                                      }
                                      onBlur={() => {
                                        if (drafts[optId] !== undefined)
                                          commit(optId, drafts[optId], opt)
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' && drafts[optId] !== undefined)
                                          commit(optId, drafts[optId], opt)
                                      }}
                                      placeholder='0'
                                      className={cn(
                                        'h-7 w-28 rounded border px-2 text-[12px] tabular-nums focus:outline-none focus:ring-1',
                                        exceeds
                                          ? 'border-red-400 bg-red-50 text-red-700 focus:ring-red-400 dark:border-red-700 dark:bg-red-950/30 dark:text-red-300'
                                          : 'border-slate-200 focus:ring-nvr-cyan'
                                      )}
                                    />
                                  )
                                })()}
                                {savingId === optId && (
                                  <Loader2 className='h-3 w-3 animate-spin text-slate-400' />
                                )}
                              </div>
                            </td>
                          </tr>
                        )
                      }
                      return out
                    })()}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}

/** Greedy FIFO auto-allocation: for each grid row still short of its required
 *  quantity, walk candidate records in sort order and create/increment
 *  allocation rows until the requirement is met or candidates run dry.
 *  Live writes only (same posture as matched drawer relations). */
/**
 * Toolbar button for a RowBulkActionConfig. Aggregates in ONE query for the
 * whole grid (never one per row), then applies each row's new values through
 * the caller-supplied writer so staging vs immediate stays the grid's call.
 */
function RowBulkActionButton({
  config,
  rows,
  relatedCollection,
  computedWriteFields,
  applyRow
}: {
  config: RowBulkActionConfig
  rows: Record<string, unknown>[]
  relatedCollection: string
  /** Child fields whose value is derived on every write; see run(). */
  computedWriteFields: Map<string, string>
  applyRow: (row: Record<string, unknown>, changes: Record<string, unknown>) => void | Promise<void>
}) {
  const client = useNivaroClient()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)

  const run = async () => {
    setConfirming(false)
    // A write-computed field is recalculated from its formula on every render
    // and again server-side on save, so a value written here would be silently
    // discarded — the row would look untouched and the intended change would be
    // lost. Refuse, and name the inputs to drive instead.
    const derived = Object.keys(config.set).filter((f) => computedWriteFields.has(f))
    if (derived.length > 0) {
      const f = derived[0]
      toast.error(
        `${config.label}: "${f}" is calculated from ${computedWriteFields.get(f)} and cannot be set directly — target those fields instead`,
        { duration: 12000 }
      )
      return
    }
    setBusy(true)
    try {
      // Resolve the alias once: which collection holds the rows to aggregate,
      // and which column points back at this grid's rows.
      const meta = await client
        .request<{ data: { relations?: CMSRelation[] } }>(get(`/collections/${relatedCollection}`))
        .then((r) => r.data)
      const rel = (meta?.relations ?? []).find(
        (r) => r.one_collection === relatedCollection && r.one_field === config.relation
      )
      if (!rel?.many_collection || !rel?.many_field) {
        toast.error(
          `${config.label}: "${config.relation}" is not a relation on ${relatedCollection}`
        )
        return
      }

      const ids = rows.map((r) => r.id).filter((id) => id != null)
      if (ids.length === 0) {
        toast.message(`${config.label}: no saved rows to update`)
        return
      }
      const children = await client
        .request<{ data: Record<string, unknown>[] }>(
          get(`/items/${rel.many_collection}`, {
            filter: JSON.stringify({ [rel.many_field]: { _in: ids } }),
            fields: `id,${rel.many_field},${config.aggregate.field}`,
            limit: '2000'
          })
        )
        .then((r) => r.data ?? [])

      const op = config.aggregate.op ?? 'sum'
      const byParent = new Map<string, number[]>()
      for (const c of children) {
        const key = String(c[rel.many_field!] ?? '')
        const n = Number(c[config.aggregate.field])
        if (!key || Number.isNaN(n)) continue
        byParent.set(key, [...(byParent.get(key) ?? []), n])
      }
      const aggFor = (rowId: unknown) => {
        const vals = byParent.get(String(rowId)) ?? []
        if (op === 'count') return vals.length
        if (vals.length === 0) return 0
        if (op === 'min') return Math.min(...vals)
        if (op === 'max') return Math.max(...vals)
        return vals.reduce((a, b) => a + b, 0)
      }

      let changed = 0
      let skipped = 0
      for (const row of rows) {
        const ctx = { ...row, __agg__: aggFor(row.id) }
        // The guard is evaluated as a real comparison now. It used to be
        // split on an operator regex and each half evaluated separately,
        // because the old arithmetic-only evaluator could not compare — which
        // silently failed on any guard the regex did not match (an `&&`, a
        // parenthesised comparison, a `!=`) by treating it as no guard at all.
        if (config.guard && !evaluateBoolean(config.guard, ctx)) {
          skipped++
          continue
        }
        const changes: Record<string, unknown> = {}
        for (const [field, formula] of Object.entries(config.set)) {
          const val = evalClientFormula(formula, ctx)
          // Round to cents: 400 - 275.04 is 124.95999999999998 in binary
          // floating point, and that dust would be written to the record.
          // Non-finite means the formula divided by a zero or missing field —
          // writing Infinity/NaN would corrupt the row, so leave it alone.
          if (val != null && Number.isFinite(val)) changes[field] = Math.round(val * 100) / 100
        }
        if (Object.keys(changes).length === 0) {
          skipped++
          continue
        }
        await applyRow(row, changes)
        changed++
      }
      toast.success(
        `${config.label}: ${formatNumber(changed)} row${changed === 1 ? '' : 's'} updated` +
          (skipped > 0 ? `, ${skipped} unchanged` : '')
      )
    } catch {
      toast.error(`${config.label} failed`)
    } finally {
      setBusy(false)
    }
  }

  if (confirming) {
    return (
      <span className='inline-flex items-center gap-1.5 text-[11px]'>
        <span className='text-slate-600 dark:text-slate-300'>
          {config.confirm ?? 'Apply to all rows?'}
        </span>
        <button
          type='button'
          onClick={() => void run()}
          className='rounded border border-red-200 px-1.5 py-0.5 font-medium text-red-600 hover:bg-red-50 dark:border-red-800 dark:hover:bg-red-900/20'
        >
          Yes
        </button>
        <button
          type='button'
          onClick={() => setConfirming(false)}
          className='rounded border border-slate-200 px-1.5 py-0.5 text-slate-500 hover:bg-slate-50 dark:border-border'
        >
          Cancel
        </button>
      </span>
    )
  }

  return (
    <button
      type='button'
      disabled={busy}
      onClick={() => (config.confirm ? setConfirming(true) : void run())}
      className={cn(
        'rounded px-2 py-0.5 text-[11px] font-medium disabled:opacity-50',
        config.variant === 'danger'
          ? 'border border-red-200 text-red-600 hover:bg-red-50 dark:border-red-800 dark:hover:bg-red-900/20'
          : 'border border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-border dark:hover:bg-muted'
      )}
    >
      {busy ? 'Working…' : config.label}
    </button>
  )
}

function AutoAllocateButton({
  config,
  matchCfg,
  rows,
  parentId,
  parentDraft,
  relatedCollection,
  manyField
}: {
  config: AutoAllocateConfig
  matchCfg: MatchedDrawerConfig
  rows: Record<string, unknown>[]
  parentId: string | null
  parentDraft: Record<string, unknown> | undefined
  relatedCollection: string
  manyField: string
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [running, setRunning] = useState(false)
  const [summary, setSummary] = useState<string | null>(null)

  const run = async () => {
    if (running) return
    setRunning(true)
    setSummary(null)
    const fk = config.fk_field
    const qtyF = config.alloc_qty_field
    const minCap = config.candidates.min_capacity ?? 1
    const formulaRefs = [
      ...config.candidates.capacity_formula.matchAll(/\{\{\s*(\w+)\s*\}\}/g)
    ].map((m) => m[1])
    // Allocations made THIS run also consume candidate capacity — two grid rows
    // drawing from the same candidate must not both take its full remainder.
    const runningByCandidate: Record<string, number> = {}
    let totalAllocated = 0
    let rowsTouched = 0
    let conflicted = 0
    const short: number[] = []
    const addToAllocation = (id: string, take: number) =>
      incrementGuarded(client, matchCfg.collection, id, qtyF, take)
    try {
      for (let ri = 0; ri < rows.length; ri++) {
        const row = rows[ri]
        const rowQty = Number(row[config.row_qty_field])
        if (!Number.isFinite(rowQty) || rowQty <= 0) continue
        const built = buildMatchedDrawer(matchCfg, row, parentId, parentDraft)
        if (!built) continue
        const existing = await client
          .request<{ data: Record<string, unknown>[] }>(
            get(`/items/${matchCfg.collection}`, {
              filter: JSON.stringify(built.query),
              fields: `id,${fk},${qtyF}`,
              limit: 500
            })
          )
          .then((r) => r.data ?? [])
        const already = existing.reduce((sum, e) => sum + (Number(e[qtyF]) || 0), 0)
        let left = rowQty - already
        if (left <= 0) continue
        const candQ = buildMatchedDrawer(
          {
            collection: config.candidates.collection,
            filters: config.candidates.filters,
            defaults: {}
          },
          row,
          parentId,
          parentDraft
        )
        if (!candQ) continue
        const cands = await client
          .request<{ data: Record<string, unknown>[] }>(
            get(`/items/${config.candidates.collection}`, {
              filter: JSON.stringify(candQ.query),
              fields: ['id', ...formulaRefs].join(','),
              ...(config.candidates.sort ? { sort: config.candidates.sort } : {}),
              limit: 500
            })
          )
          .then((r) => r.data ?? [])
        if (cands.length === 0) {
          short.push(ri + 1)
          continue
        }
        // Capacity already consumed by allocations across ALL parents.
        const candIds = cands.map((c) => String(c.id))
        const allocRows = await client
          .request<{ data: Record<string, unknown>[] }>(
            get(`/items/${matchCfg.collection}`, {
              filter: JSON.stringify({ [fk]: { _in: candIds } }),
              fields: `${fk},${qtyF}`,
              limit: 2000
            })
          )
          .then((r) => r.data ?? [])
        const allocByCand: Record<string, number> = {}
        for (const a of allocRows) {
          const k = String(a[fk])
          allocByCand[k] = (allocByCand[k] ?? 0) + (Number(a[qtyF]) || 0)
        }
        const before = left
        for (const c of cands) {
          if (left <= 0) break
          const cid = String(c.id)
          const gross = evalClientFormula(config.candidates.capacity_formula, c) ?? 0
          const capacity = gross - (allocByCand[cid] ?? 0) - (runningByCandidate[cid] ?? 0)
          if (capacity < minCap) continue
          const take = Math.min(left, capacity)
          const mine = existing.find((e) => String(e[fk]) === cid)
          if (mine) {
            // An increment, never a blind read-modify-write (H4): the add
            // lands on the value as it is now, guarded by the mid-air check.
            const added = await addToAllocation(String(mine.id), take)
            if (!added) {
              conflicted++
              continue
            }
          } else {
            await client.request(
              post(`/items/${matchCfg.collection}`, { ...built.seed, [fk]: c.id, [qtyF]: take })
            )
          }
          runningByCandidate[cid] = (runningByCandidate[cid] ?? 0) + take
          left -= take
          totalAllocated += take
        }
        if (left < before) rowsTouched++
        if (left > 0) short.push(ri + 1)
      }
      const parts: string[] = []
      parts.push(
        totalAllocated > 0
          ? `Allocated ${totalAllocated.toLocaleString('en-US', { maximumFractionDigits: 2 })} across ${rowsTouched} row${rowsTouched === 1 ? '' : 's'}`
          : 'Nothing to allocate'
      )
      if (short.length > 0)
        parts.push(`short on row${short.length === 1 ? '' : 's'} ${short.join(', ')}`)
      if (conflicted > 0)
        parts.push(
          `${conflicted} allocation${conflicted === 1 ? '' : 's'} kept changing while this ran — left as saved; run again`
        )
      setSummary(parts.join(' — '))
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      qc.invalidateQueries({ queryKey: ['match-agg'] })
    } catch (err) {
      setSummary(`Auto-allocate failed: ${userErrorMessage(err, 'unknown error')}`)
    } finally {
      setRunning(false)
    }
  }

  return (
    <span className='inline-flex items-center gap-2'>
      <button
        type='button'
        disabled={running}
        onClick={() => void run()}
        className='h-6 px-2.5 rounded border border-nvr-cyan text-nvr-cyan hover:bg-nvr-cyan/10 transition-colors disabled:opacity-50'
      >
        {running ? 'Allocating…' : (config.label ?? 'Auto allocate')}
      </button>
      {summary && <span className='text-[11px] text-slate-500'>{summary}</span>}
    </span>
  )
}

/** The apply-values form's columns: configured for it, displayable and writable by the
 *  viewer (field config answers `readonly` per caller). Exported for tests. */
export function applyValueColumns(cols: CMSField[]): CMSField[] {
  return cols.filter(
    (c) =>
      c.group_key === '__apply_values__' &&
      !NON_DISPLAY_TYPES.has(c.type ?? '') &&
      !SENTINEL_FIELDS.has(c.field) &&
      !c.readonly &&
      !(c.computed_type === 'write' && !!c.computed_formula) &&
      c.interface !== 'formula-column' &&
      c.interface !== 'match-agg-column' &&
      c.interface !== 'relation-path'
  )
}

export function InlineTableField({
  relatedCollection,
  manyField,
  parentId,
  parentCollection,
  layoutId,
  showRowRevisions,
  rowComments,
  allowRevisionRestore = true,
  saveMode = 'immediate',
  showLineNumbers = false,
  enableReorder = true,
  parentCascades,
  rowRules,
  columnPresets,
  defaultPreset,
  drawerRelations,
  parentContextFields,
  uniqueBy,
  sortField,
  sortDir = 'asc',
  sectionGroupBy: sectionGroupByProp,
  freezeFirstColumn = false,
  fillViewport = false,
  rowFilter,
  rowDefaults,
  allocateDrawer,
  autoAllocate,
  rowBulkActions,
  uploadTemplate,
  rowMatchPanel,
  lineSla,
  rowLints,
  stats,
  compareSeries,
  sumCap,
  spreadRemaining,
  setAllRows,
  pasteRows,
  tools,
  submissionErrors,
  prefillParentId,
  parentFieldKey,
  readOnly: readOnlyProp = false,
  openRows = null,
  lockedNote,
  emptyLabel,
  editorMode
}: {
  relatedCollection: string
  manyField: string
  parentId: string
  /** options.editor_mode — where a row's editor renders: 'drawer' (under the
   *  row, the default) or 'split' (docked below the table, arrow keys walk the
   *  rows). A per-user toolbar toggle (localStorage) wins over this. */
  editorMode?: 'drawer' | 'split'
  /** Same table display, but no editing: hides the Add toolbar, + Add row,
   *  row delete/undo, and blocks cell edit entry. */
  readOnly?: boolean
  /** options.open_rows — on a read-only grid a click on a saved row opens that record in the
   *  host's drill-down sheet (on by default where the host has one; `false` turns it off, an
   *  object picks the sheet's form and width). An editable grid keeps its row editor. */
  openRows?: GridOpenRowsConfig | false | null
  /** The form locked this grid (a placement lock rule): the sentence shown above the rows. */
  lockedNote?: string
  /** Names the empty state ("No deployments yet") instead of a bare "No rows". */
  emptyLabel?: string
  parentCollection?: string
  layoutId?: number | null
  showRowRevisions?: boolean
  /** Layout-local `row_comments` option — per-row comment threads (#11). */
  rowComments?: boolean
  allowRevisionRestore?: boolean
  saveMode?: 'immediate' | 'pending'
  showLineNumbers?: boolean
  enableReorder?: boolean
  parentCascades?: CascadeRule[]
  rowRules?: RowRule[]
  columnPresets?: ColumnPreset[]
  /** Initial view before the user picks one: a preset name or '__all__'. */
  defaultPreset?: string
  drawerRelations?: DrawerRelationConfig[]
  parentContextFields?: string[]
  uniqueBy?: string[]
  sortField?: string
  sortDir?: 'asc' | 'desc'
  /** Dotted relation path on the child collection (e.g. 'item.category.name'):
   *  saved rows render grouped into collapsible sections by the resolved value. */
  sectionGroupBy?: string
  /** #459 — pin the leading cells + first data column while the grid h-scrolls. */
  freezeFirstColumn?: boolean
  /** options.fill_viewport — the grid's box takes the rest of the viewport height and
   *  its rows scroll inside it under a sticky header row (natural height on phones). */
  fillViewport?: boolean
  /** Static filter narrowing which child rows this grid shows — flat {col: value}
   *  entries become _eq, object values pass through as filter operators. Lets two
   *  grids on the same relation show disjoint views (e.g. is_osp split). */
  rowFilter?: Record<string, unknown>
  /** Values seeded onto every NEW row created from this grid (e.g. {is_osp: true}). */
  rowDefaults?: Record<string, unknown>
  /** Allocate drawer: browse all eligible options, type amounts. */
  allocateDrawer?: AllocateDrawerConfig
  autoAllocate?: AutoAllocateConfig
  /** Toolbar buttons that rewrite EVERY row in one go from an aggregate of a
   *  related collection — the generic form of a "Close Out Lines" action (reduce
   *  each request line by the open unbilled amount across its PO lines). */
  rowBulkActions?: RowBulkActionConfig[]
  /** Import template NAME — renders that template's upload button in this
   *  grid's toolbar (existing records; wired to ItemEditForm's reimport flow). */
  uploadTemplate?: string
  /** "Which related record is this row matched to, and if not, why" — see
   *  RowMatchPanel (options.row_match_panel). Rendered in the row editor. */
  rowMatchPanel?: RowMatchPanelConfig
  /** options.line_sla — OFF unless enabled; the server reads the real config. */
  lineSla?: { enabled?: boolean; field?: string } | null
  /** options.row_lints — "when X, expect Y" checks judged per row on the client. */
  rowLints?: RowLint[] | null
  /** options.stats — a figure strip above the grid (both modes). Each value is
   *  an expression over `{{$parent.<field>}}` (the parent record's draft),
   *  `{{$sum.<column>}}` (that column summed over the rows on screen, staged
   *  edits and the row being typed into included) and `{{$count}}`. A
   *  negative result reads red when `negative` is 'danger'. */
  stats?: GridStatConfig[] | null
  /** options.compare_series — a second, read-only line of figures under the
   *  cells ("what actually happened" beside the plan) fetched from an endpoint
   *  the layout names; closed columns shade, a verdict chip leads the strip,
   *  each figure opens the rows behind it. See CompareSeries.tsx. */
  compareSeries?: CompareSeriesConfig | null
  /** options.sum_cap — refuse to save/stage a row when `field` summed over the
   *  grid (this row's draft included) would exceed `cap` (same tokens as
   *  stats). The client twin of the server's sum_cap validation rule. */
  sumCap?: GridSumCapConfig | null
  spreadRemaining?: GridSpreadConfig | null
  /** options.paste_rows — a "Paste rows" button: a block pasted from a spreadsheet becomes
   *  one new row per line (grid-paste.ts); lines that cannot become a row are listed, never
   *  written. */
  pasteRows?: PasteRowsConfig
  /** options.group_views / row_duplicate / row_limits / undo_last (grid-tools.ts). */
  tools?: GridTools
  /** options.set_all_rows — header buttons that write one value (or blank = clear) into a
   *  column on every line or the ticked lines; admin-only unless admin_only: false. */
  setAllRows?: GridSetAllConfig[] | null
  /** Flag rows a failed ERP push rejected (options.submission_errors) — the
   *  latest failed nivaro_erp_submissions row for the PARENT record is parsed
   *  for "LineNumber N: reason" entries and matching rows tint red with the
   *  reason beneath. `line_field` = the row column holding the pushed line
   *  number (default 'line_number'). Mirrors CatalogPickerField's
   *  submission_errors for catalog grids. */
  submissionErrors?: { line_field?: string }
  prefillParentId?: string
  parentFieldKey?: string
}) {
  const client = useNivaroClient()
  const readRow = useRecordReader()
  const drill = useDrilldown()
  const qc = useQueryClient()
  const staging = useO2MStaging()
  // A read-only preview of a new record (ItemEditForm `preview`) draws its line grids read-only:
  // no Add toolbar, no + Add row, no row delete, no "line changes wait for Save" chip.
  const readOnly = readOnlyProp || staging?.preview === true
  const liveRows = useLiveRows()
  const stagedRels = useStagedRelations()
  const addendumO2MEntries = useAddendumO2M()[parentFieldKey ?? ''] ?? []
  const isNew = parentId === 'new'
  // A read-only grid's saved rows open their record in the host's side sheet (options.open_rows).
  const openRow =
    drill && readOnly && openRows !== false && !isNew
      ? (row: Record<string, unknown>) => {
          const id = row.id
          if (id == null || id === '' || String(id).startsWith('pending:')) return
          drill.open({
            collection: relatedCollection,
            itemId: String(id),
            layoutId: openRows?.layout_id ?? null,
            width: openRows?.width ?? null
          })
        }
      : null
  const parentDraftCtx = useParentDraft()
  const reimportHandler = useReimportHandler()
  const realtime = useOptionalRealtime()

  // ── Editor placement (backlog #4): drawer under the row vs a docked split
  // panel below the table. The per-user choice (localStorage) beats the
  // option; the option beats the default. When the host didn't pass the
  // option through, the PARENT field's own config is consulted (field-level
  // options.editor_mode) — one cached field-config read, shared with the form.
  const editorPrefKey = `nvr_grid_editor_${relatedCollection}_${parentFieldKey ?? manyField}`
  const [editorPref, setEditorPref] = useState<'drawer' | 'split' | null>(() => {
    if (typeof localStorage === 'undefined') return null
    try {
      const v = localStorage.getItem(editorPrefKey)
      return v === 'split' || v === 'drawer' ? v : null
    } catch {
      return null
    }
  })
  const { data: parentFieldCfg } = useQuery<CMSField[]>({
    queryKey: queryKeys.fieldConfig(parentCollection ?? '', null),
    queryFn: () =>
      client
        .request<{ data: CMSField[] }>(get(`/field-config/${parentCollection}`))
        .then((r) => r.data ?? []),
    enabled: editorMode === undefined && !!parentCollection && !!parentFieldKey,
    staleTime: 5 * 60_000
  })
  const configuredEditorMode = useMemo<'drawer' | 'split'>(() => {
    if (editorMode) return editorMode
    const f = parentFieldCfg?.find((c) => c.field === parentFieldKey)
    const opts = f?.options
      ? typeof f.options === 'string'
        ? (() => {
            try {
              return JSON.parse(f.options as string) as Record<string, unknown>
            } catch {
              return {}
            }
          })()
        : (f.options as Record<string, unknown>)
      : {}
    return opts?.editor_mode === 'split' ? 'split' : 'drawer'
  }, [editorMode, parentFieldCfg, parentFieldKey])
  const splitMode = !readOnly && (editorPref ?? configuredEditorMode) === 'split'
  const setEditorPlacement = (mode: 'drawer' | 'split') => {
    setEditorPref(mode)
    try {
      localStorage.setItem(editorPrefKey, mode)
    } catch {
      /* private mode */
    }
  }
  const splitHeightKey = `nvr_grid_split_h_${relatedCollection}`
  const [splitHeight, setSplitHeight] = useState<number>(() => {
    if (typeof localStorage === 'undefined') return 320
    try {
      const n = Number(localStorage.getItem(splitHeightKey))
      return Number.isFinite(n) && n >= 160 ? Math.min(n, 900) : 320
    } catch {
      return 320
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(splitHeightKey, String(splitHeight))
    } catch {
      /* private mode */
    }
  }, [splitHeight, splitHeightKey])
  const splitDragRef = useRef<{ startY: number; startH: number } | null>(null)
  const tableWrapRef = useRef<HTMLDivElement | null>(null)
  // A phone opens the row editor as a bottom sheet (renderRowEditorPanel; bids walk I4).
  const isPhone = useBelowSm()
  // Columns a person dragged wider or narrower, kept per grid in this browser.
  const gridCols = useGridColumnWidths(`${relatedCollection}:${parentFieldKey ?? manyField}`)
  // Assigned below once the row helpers exist (they sit past the loading
  // early-return); the key listener reads the latest through the ref.
  const moveSelectionRef = useRef<(delta: 1 | -1) => Promise<void>>(async () => {})
  const applyFieldToAllRef = useRef<(target: string, value: unknown) => Promise<void>>(
    async () => {}
  )
  // An apply that arrives while the grid is still loading its rows (the host
  // jumped to this step and asked right away) waits here until they land.
  const pendingApplyRef = useRef<{ target: string; value: unknown } | null>(null)
  const gridReadyRef = useRef(false)
  // "Apply header field to all lines" (backlog #5): a host dispatches window
  // event `nvr:grid-apply-field` {collection: PARENT collection, grid: the
  // O2M field key on the parent (or the child collection name), target: child
  // column, value}. A grid answers only when the parent collection matches
  // (when it knows its parent) AND the grid key is its own field key
  // (parentFieldKey ?? manyField) or its child collection.
  useEffect(() => {
    if (readOnly || typeof window === 'undefined') return
    const onApply = (e: Event) => {
      const d = (
        e as CustomEvent<{
          collection?: string
          grid?: string
          target?: string
          value?: unknown
          handled?: boolean
        }>
      ).detail
      if (!d || typeof d.target !== 'string' || !d.target) return
      if (parentCollection && d.collection !== parentCollection) return
      const gridKey = parentFieldKey ?? manyField
      if (d.grid !== gridKey && d.grid !== relatedCollection) return
      d.handled = true
      if (!gridReadyRef.current) {
        pendingApplyRef.current = { target: d.target, value: d.value ?? null }
        return
      }
      void applyFieldToAllRef.current(d.target, d.value ?? null)
    }
    window.addEventListener('nvr:grid-apply-field', onApply)
    return () => window.removeEventListener('nvr:grid-apply-field', onApply)
  }, [readOnly, parentCollection, parentFieldKey, manyField, relatedCollection])
  // Split mode: ↑/↓ with focus inside the TABLE (never inside an input, a
  // picker or a dialog) walk the selection. Native listener on the wrapper so
  // the rows themselves stay plain table rows.
  useEffect(() => {
    const el = tableWrapRef.current
    if (!el || !splitMode) return
    const onKey = (e: KeyboardEvent) => {
      if (!editStateRef.current) return
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const t = e.target as HTMLElement | null
      if (!t) return
      const tag = t.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || t.isContentEditable) return
      if (t.closest('[role="listbox"],[role="combobox"],[data-nvr-combobox-panel],[role="dialog"]'))
        return
      e.preventDefault()
      void moveSelectionRef.current(e.key === 'ArrowDown' ? 1 : -1)
    }
    el.addEventListener('keydown', onKey)
    return () => el.removeEventListener('keydown', onKey)
  }, [splitMode])

  // ── Row selection + bulk edit (backlog #11) ────────────────────────────────
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkEditOpen, setBulkEditOpen] = useState(false)
  const [pasteOpen, setPasteOpen] = useState(false)
  const toggleSelected = (key: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  // Per-line submission errors — shares the failure banner's query key/cache.
  const subErrLineField = submissionErrors ? (submissionErrors.line_field ?? 'line_number') : null
  const { data: subErrData } = useQuery<
    Array<{ status: string; last_error: string | null; response?: unknown }>
  >({
    queryKey: ['erp-submissions', parentCollection ?? '', String(parentId)],
    queryFn: () =>
      client
        .request<{
          data: Array<{ status: string; last_error: string | null; response?: unknown }>
        }>(get(`/erp-submissions/${parentCollection}/${encodeURIComponent(String(parentId))}`))
        .then((r) => r.data ?? []),
    enabled: !!submissionErrors && !!parentCollection && !isNew && !!parentId,
    staleTime: 15_000
  })
  const submissionErrorByLine = useMemo(() => {
    const map = new Map<string, string>()
    const latest = subErrData?.[0]
    if (!latest || latest.status !== 'failed') return map
    // PRIMARY source: the stored full response body — last_error is a capped
    // summary and truncates on many-line failures. Oracle repeats the whole
    // detail set in every line's message; the "LineNumber N:" prefix picks
    // each line's own entry.
    const body = latest.response as Record<string, unknown> | null
    const odr =
      body && typeof body === 'object' && Array.isArray(body.orderDetailResponse)
        ? (body.orderDetailResponse as Array<Record<string, unknown>>)
        : []
    for (const d of odr) {
      if (!Array.isArray(d?.orderLineDetails)) continue
      for (const l of d.orderLineDetails as Array<Record<string, unknown>>) {
        const status = typeof l?.lineStatus === 'string' ? l.lineStatus.trim().toUpperCase() : ''
        if (!['ERROR', 'FAILED'].includes(status)) continue
        const n = String(l?.lineNumber ?? '')
        if (!n || map.has(n)) continue
        const mined = mineErpDetails(l?.lineDetailedMessage)
        const own = mined.find((x) =>
          new RegExp(`^Line(?:Number)?\\s*${n}\\s*:`, 'i').test(x.trim())
        )
        const msg = own ?? mined[0]
        if (msg) map.set(n, msg.replace(/^Line(?:Number)?\s*\d+\s*:\s*/i, ''))
      }
    }
    if (map.size > 0 || !latest.last_error) return map
    // Fallback: parse the summary text ("LineNumber N: …" segments joined ' · ').
    for (const seg of latest.last_error.split(' · ')) {
      const m = seg.trim().match(/^Line(?:Number)?\s+(\d+)\s*:\s*(.*)$/i)
      if (m && !map.has(m[1])) map.set(m[1], m[2] || seg.trim())
    }
    return map
  }, [subErrData])

  // Prefill: when rendering inside addendum create form (isNew + prefillParentId),
  // seed staging with the parent record's existing rows once on mount.
  const hasPrefilled = useRef(false)
  const [isPrefilling, setIsPrefilling] = useState(isNew && !!prefillParentId)
  useEffect(() => {
    // hasPrefilled guard: already fetching/fetched — don't touch isPrefilling, let the in-flight fetch resolve it
    if (hasPrefilled.current) return
    if (!isNew || !prefillParentId || !staging) {
      setIsPrefilling(false)
      return
    }
    hasPrefilled.current = true
    client
      .request<{ data: Record<string, unknown>[] }>(
        get(`/items/${relatedCollection}`, {
          filter: JSON.stringify({ [manyField]: { _eq: prefillParentId } }),
          limit: O2M_ROW_LIMIT
        })
      )
      .then((r) => {
        for (const row of r.data ?? [])
          staging.queueRow(relatedCollection, manyField, { __prefilled: true, ...row })
        setIsPrefilling(false)
      })
      .catch(() => setIsPrefilling(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Copy lines from another record (#91): pick a sibling parent record, its
  // rows on THIS relation queue in as pending rows (land on parent save).
  // Audit stamps, ids and the FK are stripped; everything else copies.
  const [copyFromOpen, setCopyFromOpen] = useState(false)
  const COPY_STRIP = useMemo(
    () =>
      new Set([
        'id',
        manyField,
        'user_created',
        'user_updated',
        'date_created',
        'date_updated',
        'created',
        'changed',
        'creator'
      ]),
    [manyField]
  )
  // Copied lines whose value had to be dropped (army6 M5): the staged row
  // object → the fields that ask "Pick again". Keyed by the object itself, so
  // an edit of the row (a new object) clears it.
  const pickAgainRef = useRef(new WeakMap<object, Set<string>>())
  /** Per cascaded / option-filtered M2O column: which of the copied values
   *  this record offers (the stale sweep's filter, judged before staging).
   *  A column whose check fails is left out (its values are kept). */
  const availableCopyValues = async (
    batch: Array<Record<string, unknown>>
  ): Promise<Map<string, Set<string>>> => {
    const out = new Map<string, Set<string>>()
    const fields = new Set([
      ...Object.keys(fieldCascadeFilters),
      ...Object.keys(fieldOptionFilters)
    ])
    await Promise.all(
      [...fields].map(async (field) => {
        const rel = m2oRelMap.get(field)
        if (!rel?.one_collection) return
        const ids = [
          ...new Set(
            batch
              .map((r) => r[field])
              .filter((v) => v != null && v !== '')
              .map(String)
          )
        ]
        if (ids.length === 0) return
        const parts = [fieldCascadeFilters[field], fieldOptionFilters[field]].filter(
          (f): f is Record<string, unknown> => !!f
        )
        const filter = parts.length === 1 ? parts[0] : { _and: parts }
        try {
          const res = await client.request<{ data: Array<{ id: unknown }> }>(
            get(`/items/${rel.one_collection}`, {
              filter: JSON.stringify({ _and: [filter, { id: { _in: ids } }] }),
              fields: 'id',
              limit: ids.length
            })
          )
          const ok = new Set((res.data ?? []).map((x) => String(x.id)))
          // A pinned default (the project's generic item) is offered outside
          // the filter on purpose — never dropped.
          for (const r of batch) {
            const pin = pinnedOptionFor(field, r)
            if (pin?.id != null) ok.add(String(pin.id))
          }
          out.set(field, ok)
        } catch {
          /* unknown: keep the copied values */
        }
      })
    )
    return out
  }
  const copyLinesFrom = async (sourceParentId: string) => {
    if (!staging) return
    try {
      const r = await client.request<{ data: Record<string, unknown>[] }>(
        get(`/items/${relatedCollection}`, {
          filter: JSON.stringify({ [manyField]: { _eq: sourceParentId } }),
          limit: O2M_ROW_LIMIT
        })
      )
      const rows = r.data ?? []
      const cleaned = rows.map((row) => {
        const clean: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(row)) {
          if (!COPY_STRIP.has(k) && v != null && typeof v !== 'object') clean[k] = v
        }
        return clean
      })
      // army6 M5: a copied value this record does not offer (a Power line's
      // Category on a CMTS project) is dropped and the cell asks to be picked
      // again — the copy used to carry it in, and Save took it.
      const available = await availableCopyValues(cleaned)
      const { rows: kept, dropped } = dropUnavailableValues(cleaned, available)
      const batch = withNextOrders(kept)
      batch.forEach((row, i) => {
        if (dropped[i]?.length) pickAgainRef.current.set(row, new Set(dropped[i]))
        staging.queueRow(relatedCollection, manyField, row)
      })
      const fixLines = dropped.filter((d) => d.length > 0).length
      const fixFields = [...new Set(dropped.flat())].map(
        (f) => cols.find((c) => c.field === f)?.label || titleCase(f)
      )
      if (rows.length === 0) toast.success('That record has no lines on this table')
      else if (fixLines > 0)
        toast.warning(
          `${rows.length} line(s) copied in — ${fixLines} need ${fixFields.join(', ')} picked again: the copied value is not available on this record`
        )
      else toast.success(`${rows.length} line(s) copied in — they save with this record`)
      setCopyFromOpen(false)
    } catch {
      toast.error('Could not copy lines')
    }
  }

  // appended to mutation URLs so the API can log activity on the parent record
  const pCtx =
    parentCollection && !isNew
      ? `?parent_collection=${encodeURIComponent(parentCollection)}&parent_id=${encodeURIComponent(parentId)}`
      : ''

  // Row revision history sheet — holds the saved row whose history is open
  const [historyRow, setHistoryRow] = useState<Record<string, unknown> | null>(null)
  const [historyFocus, setHistoryFocus] = useState<number | null>(null)
  const [timelineOpen, setTimelineOpen] = useState(false)
  // Field-level restore sheet
  const [restoringAll, setRestoringAll] = useState(false)
  // Rows deleted this session not yet in server query (pending-mode race condition buffer)

  // Persistent deleted-row query — survives page reload
  const { data: rowRevisions = [], isLoading: revLoading } = useQuery<RowRevision[]>({
    queryKey: ['o2m-row-revisions', relatedCollection, historyRow?.id],
    queryFn: () =>
      client
        .request<{ data: RowRevision[] }>(
          get('/revisions', { collection: relatedCollection, item: String(historyRow?.id) })
        )
        .then((r) => r.data ?? []),
    enabled: !!historyRow?.id,
    staleTime: 15_000
  })

  const { data: timelineResp, isLoading: timelineLoading } = useQuery<{
    data: O2MRevisionEntry[]
    truncated?: boolean
  }>({
    queryKey: ['o2m-field-snapshots', relatedCollection, manyField, parentId],
    queryFn: () =>
      client.request<{ data: O2MRevisionEntry[]; truncated?: boolean }>(
        get('/revisions/o2m-snapshots', {
          collection: relatedCollection,
          many_field: manyField,
          parent_id: parentId
        })
      ),
    enabled: timelineOpen && !isNew,
    staleTime: 15_000
  })
  const timelineEntries = useMemo<RowRevisionEntry[]>(
    () =>
      (timelineResp?.data ?? []).map((e) => ({
        id: e.revision_id,
        delta: e.delta ?? null,
        data: e.data ?? {},
        timestamp: e.timestamp,
        action: e.action,
        comment: e.comment ?? null,
        first_name: e.first_name,
        last_name: e.last_name,
        user_email: e.user_email,
        item_id: String(e.item_id)
      })),
    [timelineResp]
  )

  async function restoreAllTo(timestamp: string) {
    setRestoringAll(true)
    try {
      const res = await client.request(
        post('/revisions/o2m-restore', {
          collection: relatedCollection,
          many_field: manyField,
          parent_id: parentId,
          target_timestamp: timestamp
        })
      )
      const skipped = restoreSkippedNote(res)
      if (skipped) toast.warning(skipped, { duration: 10_000 })
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      qc.invalidateQueries({
        queryKey: ['o2m-field-snapshots', relatedCollection, manyField, parentId]
      })
      setTimelineOpen(false)
    } catch {
      /* surfaced by the sheet staying open */
    } finally {
      setRestoringAll(false)
    }
  }

  // { rowId, draft } — null = no row editing, 'new' = adding new row
  // Read-only mode also disables row reordering.
  if (readOnly) enableReorder = false
  // biome-ignore lint/style/noParameterAssign: intentional prop override
  // locks = fields the layout's 'lock' row rules currently make read-only for
  // this row (server-evaluated, so they can follow M2O hops like
  // category → sub_category → entity). Refreshed on open and on every edit.
  type LockReason = {
    field: string | null
    related_field: string | null
    op: string
    value: string | null
    reason?: string | null
  }
  type GridEditState = {
    rowId: string
    draft: Record<string, unknown>
    locks?: string[]
    /** Per locked field: the trigger that locked it (server-evaluated). */
    lockReasons?: Record<string, LockReason>
    /** Lock rules exist but their first evaluation for this row hasn't
     *  answered yet — lock TARGETS render disabled until it does, so a field
     *  that is about to lock never accepts a keystroke it will then drop. */
    locksPending?: boolean
    /** What every rule target WOULD be if derived from scratch for the
     *  current draft (server `probe`). Drives the auto / overridden chips and
     *  reset-to-auto; refreshed with every evaluate response. */
    expected?: Record<string, unknown>
    /** Per rule target: WHERE `expected` came from — the rule and, for a
     *  precedence chain, every source it tried (server `probe`). */
    provenance?: Record<string, RuleProvenance>
    /** Required columns the last save attempt found empty — highlighted until filled. */
    missing?: string[]
    /** Cells the last save attempt refused for their VALUE (a bad number, a
     *  validation rule, a computed total too large) — highlighted like a
     *  missing one but never labelled "required" (army6 L2). */
    invalid?: string[]
    /** Why each `invalid` cell was refused — said under the cell, tied to its
     *  input (army11 f1/f3: "Quantity can't be negative" printed under the
     *  grid's SUM row, far from QTY, or not seen at all). */
    messages?: Record<string, string>
  }
  /** Fields a 'lock' rule can make read-only — the ones that wait on the
   *  first lock evaluation before accepting input. */
  const lockTargets = useMemo(
    () =>
      new Set(
        (rowRules ?? [])
          .filter((r) => (r as { target_type?: string }).target_type === 'lock')
          .map((r) => (r as { target_field: string }).target_field)
      ),
    [rowRules]
  )
  const [editState, setEditState] = useState<GridEditState | null>(null)
  // Ids for the line editor's cells: each caption names its control and each
  // refusal message describes it (army11 f3: no editor field had a name).
  const editorIdBase = useId()
  const lineCellId = (field: string, part: 'cell' | 'label' | 'error') =>
    `${editorIdBase}-${field}-${part}`
  const editStateRef = useRef<GridEditState | null>(null)
  // Row presence: tell the host which SAVED row this user is editing right
  // now (window event — the record-presence hook relays it into the record
  // room as a `row:<collection>:<id>` focus, and marks the same row for
  // co-viewers). Pending/new rows have no shared identity yet.
  // #69 — shared cursors: a cell wrapper is tagged `<collection>:<row>:<field>`
  // and its focus/blur rides window `nvr:cell-editing` for the presence host
  // to relay as a `cell:` field, which marks the same cell on co-editors'
  // screens (admin use-record-presence + globals.css).
  const cellKey = (rowId: string | undefined, field: string) =>
    rowId && rowId !== 'new' && !rowId.startsWith('pending:')
      ? `${relatedCollection}:${rowId}:${field}`
      : undefined
  // Throttled (realtime item 25): one start for the cell the person stops on.
  const cellAnnouncer = useMemo(() => createCellAnnouncer(), [])
  const onCellFocusCapture = (e: React.FocusEvent) => {
    cellAnnouncer.focus(
      (e.target as HTMLElement | null)
        ?.closest?.('[data-grid-cell]')
        ?.getAttribute('data-grid-cell') ?? null
    )
  }
  const onCellBlurCapture = (e: React.FocusEvent) => {
    const next = (e.relatedTarget as HTMLElement | null)?.closest?.('[data-grid-cell]')
    if (next) return
    cellAnnouncer.blur()
  }
  useEffect(() => () => cellAnnouncer.flush(), [cellAnnouncer])
  const lastEditingRowRef = useRef<string | null>(null)
  useEffect(() => {
    const id = editState?.rowId
    const key =
      id && id !== 'new' && !id.startsWith('pending:') ? `${relatedCollection}:${id}` : null
    if (key === lastEditingRowRef.current) return
    if (typeof window === 'undefined') return
    if (lastEditingRowRef.current)
      window.dispatchEvent(
        new CustomEvent('nvr:row-editing', {
          detail: { row: lastEditingRowRef.current, state: 'end' }
        })
      )
    if (key)
      window.dispatchEvent(
        new CustomEvent('nvr:row-editing', { detail: { row: key, state: 'start' } })
      )
    lastEditingRowRef.current = key
  }, [editState?.rowId, relatedCollection])
  useEffect(
    () => () => {
      if (lastEditingRowRef.current && typeof window !== 'undefined')
        window.dispatchEvent(
          new CustomEvent('nvr:row-editing', {
            detail: { row: lastEditingRowRef.current, state: 'end' }
          })
        )
    },
    []
  )
  // Stale-response guard for /field-rules/evaluate. Every setDraftField bumps
  // the sequence and stamps the edited key; a response only writes a key whose
  // stamp is not NEWER than the request that produced it. Without this a slow
  // evaluate fired by an earlier trigger (category → task autofill, ~2.7s)
  // landed AFTER the user had already re-picked the target and overwrote it.
  const ruleEvalSeqRef = useRef(0)
  const draftKeySeqRef = useRef<{ rowId: string | null; seqs: Map<string, number> }>({
    rowId: null,
    seqs: new Map()
  })
  useEffect(() => {
    editStateRef.current = editState
    if (!editState) editorTypedRef.current = null
  }, [editState])
  // army11 f1 — the record's moves (Submit, Approve…) commit an open line
  // editor first: a typed-but-unstaged line used to stay in its editor while
  // the record moved on the old amount. Only an editor the person typed in
  // counts; an untouched open editor holds nothing.
  const editorTypedRef = useRef<string | null>(null)
  const saveEditFlightRef = useRef<Promise<boolean> | null>(null)
  const commitOpenEditorRef = useRef<() => Promise<OpenEditorCommit>>(async () => ({
    ok: true,
    committed: false
  }))
  commitOpenEditorRef.current = async () => {
    const st = editStateRef.current
    if (!st) {
      // Its outside-click commit may still be running.
      const flight = saveEditFlightRef.current
      return flight ? { ok: await flight, committed: true } : { ok: true, committed: false }
    }
    if (editorTypedRef.current !== st.rowId && !saveEditFlightRef.current)
      return { ok: true, committed: false }
    const label =
      st.rowId === 'new'
        ? 'The new line'
        : st.rowId.startsWith('pending:')
          ? `Line ${Number(st.rowId.slice('pending:'.length)) + rows.length + 1}`
          : lineLabelOf(rows, st.rowId, rowOrderField)
    const ok = await saveEdit()
    return { ok, committed: ok, label }
  }
  // army 11 f4 L1: while the row editor holds a typed change (or the bulk
  // dialog was typed in and is still open), the form keeps the edit lock.
  const noteLineDraft = staging?.noteLineDraft
  const editorHolding = !!editState && editorTypedRef.current === (editState.rowId ?? null)
  useEffect(() => {
    if (!noteLineDraft) return
    noteLineDraft(`${editorIdBase}:row`, editorHolding)
  }, [noteLineDraft, editorIdBase, editorHolding])
  const [bulkTyped, setBulkTyped] = useState(false)
  useEffect(() => {
    if (!bulkEditOpen) setBulkTyped(false)
  }, [bulkEditOpen])
  useEffect(() => {
    if (!noteLineDraft) return
    noteLineDraft(`${editorIdBase}:bulk`, bulkEditOpen && bulkTyped)
  }, [noteLineDraft, editorIdBase, bulkEditOpen, bulkTyped])
  useEffect(
    () => () => {
      noteLineDraft?.(`${editorIdBase}:row`, false)
      noteLineDraft?.(`${editorIdBase}:bulk`, false)
    },
    [noteLineDraft, editorIdBase]
  )
  const registerOpenEditor = staging?.registerOpenEditor
  useEffect(() => {
    if (!registerOpenEditor) return
    registerOpenEditor(editorIdBase, () => commitOpenEditorRef.current())
    return () => registerOpenEditor(editorIdBase, null)
  }, [registerOpenEditor, editorIdBase])
  // Clicking anywhere outside the row editor commits it — same as Save.
  // Portaled layers (combobox panels, Radix poppers, dialogs, overlays) are
  // part of the interaction even though they live outside the table's DOM.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-registers per editState change, so saveEdit's closure is always current
  useEffect(() => {
    if (!editState || readOnly) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (!t) return
      // A DETACHED target means React re-rendered between the click and this
      // listener (a cell swapping display→input on focus does exactly that) —
      // its closest() walks the orphaned subtree and can never find the
      // editor, so an in-editor click read as "outside" and closed the row.
      // Whatever re-rendered under the pointer was part of the interaction.
      if (!t.isConnected) {
        lastDownInsideRef.current = true
        return
      }
      if (
        t.closest('[data-o2m-editing]') ||
        t.closest('[data-radix-popper-content-wrapper]') ||
        t.closest('[data-nvr-combobox-panel]') ||
        t.closest('[role="dialog"]') ||
        t.closest('[data-omx-overlay]')
      ) {
        lastDownInsideRef.current = true
        return
      }
      lastDownInsideRef.current = false
      if (blurTimerRef.current) {
        clearTimeout(blurTimerRef.current)
        blurTimerRef.current = null
      }
      void saveEdit()
    }
    // CAPTURE phase, not bubble: an inner widget calling stopPropagation() on
    // mousedown (pickers, drag handles) swallows a bubble listener entirely —
    // lastDownInsideRef then held a stale `false` and the Windows blur timer
    // (null relatedTarget on non-focusable clicks) closed the row anyway.
    // Capture also runs before React's discrete-event state flush, so the
    // target is still attached when we classify it.
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [editState, readOnly])
  const [saving, setSaving] = useState(false)
  const [uniqueError, setUniqueError] = useState<string | null>(null)
  // #736 — nested members that did not save after their line was created.
  const [nestedSaveError, setNestedSaveError] = useState<NestedSaveFailure | null>(null)
  const [nestedRetrying, setNestedRetrying] = useState(false)
  async function retryNestedMembers() {
    if (!nestedSaveError) return
    setNestedRetrying(true)
    const left: NestedSaveFailure['groups'] = []
    let firstError = ''
    for (const g of nestedSaveError.groups) {
      const rest: Record<string, unknown>[] = []
      for (const member of g.members) {
        try {
          await client.request(post(`/items/${g.collection}`, { ...member, [g.fkField]: g.rowId }))
        } catch (err) {
          rest.push(member)
          if (!firstError) firstError = serverErrorText(err)
        }
      }
      if (rest.length) left.push({ ...g, members: rest })
    }
    setNestedRetrying(false)
    qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
    const n = left.reduce((a, g) => a + g.members.length, 0)
    setNestedSaveError(
      n > 0
        ? {
            text: `${n} ${left.map((g) => g.label).join(', ')} row${n === 1 ? '' : 's'} still did not save — ${firstError}`,
            groups: left
          }
        : null
    )
  }
  const [crChallenge, setCrChallenge] = useState<{
    challenge: ChangeReasonChallenge
    retry: (reason: string) => Promise<void>
  } | null>(null)
  const activeView = useAddendumView()
  // Column view preset selection — session-only. Always initializes to the
  // configured default view (then first preset); a clicked preset must NOT
  // stick across reloads.
  const [activePreset, setActivePreset] = useState<string | undefined>(() => {
    if (defaultPreset === ALL_PRESET_SENTINEL) return ALL_PRESET_SENTINEL
    if (defaultPreset && columnPresets?.some((p) => p.name === defaultPreset)) return defaultPreset
    return columnPresets?.[0]?.name
  })
  function selectPreset(name: string) {
    setActivePreset(name)
  }
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Whether the most recent pointer-down landed inside the editing
  // interaction (row, portaled picker panels, dialogs). The blur timer
  // consults this: on Windows, clicking a NON-FOCUSABLE part of the row blurs
  // the input with relatedTarget null, which read as leaving the editor.
  const lastDownInsideRef = useRef(false)
  const isEditorNode = (n: Node | null): boolean => {
    const el = n as HTMLElement | null
    if (!el || !(el instanceof HTMLElement)) return false
    if (!el.isConnected) return true
    return !!(
      el.closest('[data-o2m-editing]') ||
      el.closest('[data-radix-popper-content-wrapper]') ||
      el.closest('[data-nvr-combobox-panel]') ||
      el.closest('[role="dialog"]') ||
      el.closest('[data-omx-overlay]')
    )
  }

  // Auto-detect table-type layout for the related collection when no explicit layoutId is given.
  // This lets Apply Values / Create-with-Defaults zones work without manually linking a layout_id
  // to the O2M field options.
  const { data: autoTableLayout } = useQuery<{ id: number; layout_type: string } | null>({
    queryKey: ['auto-table-layout', relatedCollection],
    queryFn: () =>
      client
        .request<{ data: Array<{ id: number; layout_type: string }> }>(
          get(`/collection-layouts`, { collection: relatedCollection })
        )
        .then((r) => (r.data ?? []).find((l) => l.layout_type === 'table') ?? null),
    enabled: !layoutId,
    staleTime: 5 * 60_000
  })

  const effectiveLayoutId: number | null = layoutId ?? autoTableLayout?.id ?? null

  // Columns ordered by layout assignment when effectiveLayoutId is available
  const { data: cols = [], isLoading: colsLoading } = useQuery<CMSField[]>({
    queryKey: queryKeys.fieldConfig(relatedCollection, effectiveLayoutId),
    queryFn: () =>
      client
        .request<{ data: CMSField[] }>(
          get(
            `/field-config/${relatedCollection}`,
            effectiveLayoutId ? { layout_id: String(effectiveLayoutId) } : undefined
          )
        )
        .then((r) => r.data ?? []),
    staleTime: 60_000
  })

  // Relations for FieldRenderer M2O pickers
  const { data: childRelationsRaw } = useQuery<CMSRelation[]>({
    // Its own key: other readers keep the WHOLE meta object under ['collection-meta', c], and
    // whichever filled the cache first decided the shape here (prod 2026-11-13: relations.find
    // is not a function).
    queryKey: queryKeys.collectionRelations(relatedCollection),
    queryFn: () => fetchCollectionRelations(client, relatedCollection),
    staleTime: 10 * 60_000
  })
  const childRelations: CMSRelation[] = Array.isArray(childRelationsRaw) ? childRelationsRaw : []

  // Fetch layout metadata to get row_order_field
  const { data: layoutMeta } = useQuery<{ row_order_field?: string | null }>({
    queryKey: ['layout-meta', effectiveLayoutId],
    queryFn: () =>
      client
        .request<{ data: { row_order_field?: string | null } }>(
          get(`/collection-layouts/${effectiveLayoutId}`)
        )
        .then((r) => r.data ?? {}),
    enabled: !!effectiveLayoutId,
    staleTime: 5 * 60_000
  })

  const rowOrderField = layoutMeta?.row_order_field ?? null

  const rowFilterClause = useMemo(() => {
    if (!rowFilter || Object.keys(rowFilter).length === 0) return null
    const clauses: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rowFilter)) {
      clauses[k] = v !== null && typeof v === 'object' ? v : { _eq: v }
    }
    return clauses
  }, [rowFilter])

  const rowDefaultSeed = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(rowDefaults ?? {}).filter(
          ([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v)
        )
      ),
    [rowDefaults]
  )

  const {
    data: rawRows = [],
    isLoading: rowsLoading,
    dataUpdatedAt: rowsUpdatedAt
  } = useQuery<Record<string, unknown>[]>({
    queryKey: [
      'o2m-rows',
      relatedCollection,
      manyField,
      parentId,
      rowFilterClause ? JSON.stringify(rowFilterClause) : ''
    ],
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown>[] }>(
          get(`/items/${relatedCollection}`, {
            filter: JSON.stringify(
              rowFilterClause
                ? { _and: [{ [manyField]: { _eq: parentId } }, rowFilterClause] }
                : { [manyField]: { _eq: parentId } }
            ),
            limit: GRID_READ_LIMIT
          })
        )
        .then((r) => r.data ?? []),
    enabled: !isNew,
    staleTime: 30_000
  })

  // Mid-air for lines (H4 / M1): every saved row's base revision is taken
  // from the READ that showed it — one batched `/revisions/latest` per read
  // of new or changed rows — and every write to a saved row carries it, so a
  // newer save by someone else of the same field is a 409 (the Theirs / Mine
  // chooser below), never a silent overwrite. A read-only grid writes nothing.
  const rowBases = useMemo(
    () => rowBaseBookFor(client, relatedCollection),
    [client, relatedCollection]
  )
  useEffect(() => {
    if (!isNew && !readOnly) rowBases.noteRows(rawRows)
  }, [rawRows, rowBases, isNew, readOnly])
  // Line locks (realtime item 7): with the parent's line locks on, each saved line
  // is locked while one person edits it — someone else's line is read-only here
  // until they leave it, and two people can edit different lines at once.
  const lineLocksWanted = useContext(LineLockContext) && !readOnly && !isNew
  const savedLineIds = useMemo(
    () => (lineLocksWanted ? rawRows.map((r) => String(r.id ?? '')).filter(Boolean) : []),
    [rawRows, lineLocksWanted]
  )
  const lineLocks = useLineLocks({
    collection: relatedCollection,
    rowIds: savedLineIds,
    enabled: lineLocksWanted
  })
  const lineLocksRef = useRef(lineLocks)
  lineLocksRef.current = lineLocks
  // Take the line's lock when its editor opens, let it go (after a short pause) when
  // the editor closes or moves to another line. A refused claim closes the editor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows the open line only
  useEffect(() => {
    const ll = lineLocksRef.current
    if (!ll.enabled) return
    const editing = editState?.rowId ?? null
    const move = lineLockMoves(ll.held, editing)
    if (move.claim) {
      const id = move.claim
      void ll.claim(id).then((ok) => {
        if (!ok && editStateRef.current?.rowId === id) setEditState(null)
      })
    } else if (move.release) ll.release()
  }, [editState?.rowId, lineLocks.enabled])
  /** Extra keys a staged edit of a saved row carries: the base from the read
   *  that showed it, which the form sends on the record Save. */
  const stagedBase = (rowId: string): Record<string, unknown> => {
    if (isNew) return {}
    const b = rowBases.settled(rowId)
    return typeof b === 'number' && b > 0 ? { __base_revision: b } : {}
  }
  // Immediate writes that met someone else's newer save, waiting on the
  // person's Theirs / Mine pick (same chooser as the record form's lines).
  const [lineConflicts, setLineConflicts] = useState<LineConflict[] | null>(null)
  /** Write one saved row now, against its read-time base. True = written;
   *  false = refused as a mid-air collision (queued for the chooser, nothing
   *  overwritten). Any other error is thrown as before. */
  const writeRowRef = useRef<
    (
      url: string,
      rowId: string,
      body: Record<string, unknown>,
      /** A base pinned when the person's editor OPENED (snapshotRowBases) —
       *  beats the book's current one, which a live refresh may have moved. */
      base?: Promise<number | null> | number | null
    ) => Promise<boolean>
  >(async () => false)
  /** Collisions met during one action, shown together when it ends. */
  const conflictBatchRef = useRef<LineConflict[]>([])
  const flushConflicts = () => {
    const list = conflictBatchRef.current
    conflictBatchRef.current = []
    if (list.length === 0) return
    setLineConflicts((prev) => {
      const byRow = new Map((prev ?? []).map((c) => [c.rowId, c]))
      for (const c of list) byRow.set(c.rowId, c)
      return [...byRow.values()]
    })
  }
  // Cell marks decorate rows that already render — the read waits for the
  // grid's own rows and the form's reads to settle first.
  const provenanceSettled = useAfterIdle(2000)
  // Who last changed each cell — deltas only, one small map per grid. Keyed
  // on the rows query's freshness so a save refreshes it without every
  // write site having to remember to.
  const { data: provenanceResp } = useQuery<{
    data: CellProvenance
    created: Record<string, { at: string; who: string; comment: string }>
  }>({
    queryKey: ['o2m-cell-provenance', relatedCollection, manyField, parentId, rowsUpdatedAt],
    queryFn: () =>
      client
        .request<{
          data: CellProvenance
          created?: Record<string, { at: string; who: string; comment: string }>
        }>(
          get('/revisions/o2m-cell-provenance', {
            collection: relatedCollection,
            many_field: manyField,
            parent_id: parentId
          })
        )
        .then((r) => ({ data: r.data ?? {}, created: r.created ?? {} })),
    enabled: provenanceSettled && !!showRowRevisions && !isNew && rawRows.length > 0,
    staleTime: 60_000,
    placeholderData: (prev) => prev
  })
  // Line-level SLA (opt-in): which rows still lack the required field and
  // whether the record's clock is past the threshold. Config is read on the
  // server from the grid's own options — the client only asks.
  const lineSlaOn = !!lineSla?.enabled && typeof lineSla?.field === 'string'
  const { data: lineAging } = useQuery<{
    started_at: string | null
    days: number
    overdue: boolean
    missing_ids: string[]
    overdue_ids: string[]
    threshold_days: number
    label: string
  } | null>({
    queryKey: [
      'line-aging',
      parentCollection ?? '',
      parentFieldKey ?? manyField,
      parentId,
      rowsUpdatedAt
    ],
    queryFn: () =>
      client
        .request<{
          data: {
            started_at: string | null
            days: number
            overdue: boolean
            missing_ids: string[]
            overdue_ids: string[]
            threshold_days: number
            label: string
          } | null
        }>(
          get('/sla/line-aging', {
            collection: parentCollection ?? '',
            field: parentFieldKey ?? manyField,
            parent_id: parentId
          })
        )
        .then((r) => r.data ?? null),
    enabled: lineSlaOn && !isNew && !!parentCollection,
    staleTime: 60_000,
    placeholderData: (prev) => prev
  })
  const lineOverdue = useMemo(
    () => new Set(lineAging?.overdue ? lineAging.overdue_ids : []),
    [lineAging]
  )
  const lineOverdueTip = lineAging?.overdue
    ? `${lineAging.label} still missing · ${lineAging.days} ${lineAging.days === 1 ? 'day' : 'days'} on the clock (limit ${lineAging.threshold_days})`
    : undefined
  const cellProvenance: CellProvenance = provenanceResp?.data ?? {}
  const rowOrigins = provenanceResp?.created ?? {}
  /** "From Bid Import · Sep 8 by Robert" for a line an import created. */
  const importOriginTip = (id: string): string | null => {
    const o = rowOrigins[id]
    if (!o) return null
    const imp = parseImportStamp(o.comment)
    if (!imp) return null
    return `From ${imp.template} · ${formatRelative(o.at)} by ${o.who}`
  }

  // ── Cascade parent → child field filters ──────────────────────────────────
  const cascadeRules = parentCascades ?? []
  const cascadeResolutions = useQueries({
    queries: cascadeRules.map((rule) => ({
      queryKey: [
        'resolve-cascade',
        parentDraftCtx?.collection,
        rule.parent_field,
        relatedCollection,
        rule.child_field
      ],
      queryFn: () =>
        client
          .request<{ data: CascadeResolution }>(
            get('/data-model/resolve-cascade', {
              parent_collection: parentDraftCtx!.collection,
              parent_field: rule.parent_field,
              child_collection: relatedCollection,
              child_field: rule.child_field
            })
          )
          .then((r) => r.data),
      enabled: !!parentDraftCtx?.collection && !!rule.parent_field && !!rule.child_field,
      staleTime: 300_000
    }))
  })

  const fieldCascadeFilters = useMemo(() => {
    const filters: Record<string, Record<string, unknown>> = {}
    if (!parentDraftCtx || !cascadeRules.length) return filters
    cascadeRules.forEach((rule, i) => {
      const resolution = cascadeResolutions[i]?.data
      if (!resolution || resolution.type === 'none') return
      const parentValue = parentDraftCtx.draft[rule.parent_field]
      if (parentValue == null || parentValue === '') return
      if (resolution.type === 'direct_fk') {
        filters[rule.child_field] = { [resolution.filter_column]: { _eq: parentValue } }
      } else if (resolution.type === 'm2m_junction') {
        filters[rule.child_field] = {
          _exists_junction: {
            table: resolution.table,
            self_fk: resolution.self_fk,
            filter_fk: resolution.filter_fk,
            value: parentValue
          }
        }
      }
    })
    return filters
  }, [cascadeRules, cascadeResolutions, parentDraftCtx])
  // Which header fields narrow each line picker — named by an empty picker
  // ("Nothing set up for this Project yet", army9 b01) instead of "No results".
  const fieldCascadeNarrowed = useMemo(() => {
    const out: Record<string, { labels: string[]; keys: string[] }> = {}
    for (const rule of cascadeRules) {
      if (!fieldCascadeFilters[rule.child_field]) continue
      const label = parentDraftCtx?.fieldLabels?.[rule.parent_field] ?? titleCase(rule.parent_field)
      const cur = (out[rule.child_field] ??= { labels: [], keys: [] })
      cur.labels.push(label)
      cur.keys.push(rule.parent_field)
    }
    return out
  }, [cascadeRules, fieldCascadeFilters, parentDraftCtx?.fieldLabels])

  const isPendingMode = saveMode === 'pending'
  const pendingRows = staging ? staging.getPendingRows(relatedCollection, manyField) : []

  const pendingEdits =
    isPendingMode && staging
      ? staging.getPendingEdits(relatedCollection, manyField)
      : new Map<string, Record<string, unknown>>()

  /** Live drawer snapshots, keyed `${rowKey}|${relationField}` — the full
   *  member list a row's nested editor last reported (staged overlay
   *  included). Feeds rollup/formula overlays and summary columns. */
  const [drawerLiveRows, setDrawerLiveRows] = useState<
    Record<string, Array<Record<string, unknown>>>
  >({})
  // A fresh rows fetch means stored rollups are current again (queued edits
  // flushed / drawer writes recalced) — retire the snapshots so external
  // changes can't be shadowed. Never mid-edit: the open panel's live sums
  // must survive a background refetch.
  useEffect(() => {
    if (!editStateRef.current) setDrawerLiveRows({})
  }, [rowsUpdatedAt])

  const pendingDeletes =
    isPendingMode && staging
      ? staging.getPendingDeletes(relatedCollection, manyField)
      : new Set<string>()

  // ── Search inside the grid (2026-11-13, grid-search.tsx) ──────────────────
  // Filters the rows by the text their visible cells show; a grid holding a
  // partial set (GRID_READ_LIMIT) also asks the server — the list search, as
  // the viewer — and the children it finds join the grid while the search is
  // on (they are real rows: editable, labelled, mid-air-guarded like the rest,
  // but never counted in the grid's totals or "all rows" actions).
  const [gridSearch, setGridSearch] = useState('')
  const gridSearchInputRef = useRef<HTMLInputElement | null>(null)
  const deferredGridSearch = useDeferredValue(gridSearch)
  const debouncedGridSearch = useDebouncedValue(gridSearch.trim(), 300)
  const gridSearchWords = useMemo(() => searchWords(deferredGridSearch), [deferredGridSearch])
  const gridPartial = !isNew && rawRows.length >= GRID_READ_LIMIT
  const gridBaseFilter = useMemo(
    () =>
      rowFilterClause
        ? { _and: [{ [manyField]: { _eq: parentId } }, rowFilterClause] }
        : { [manyField]: { _eq: parentId } },
    [rowFilterClause, manyField, parentId]
  )
  const serverSearch = useGridServerSearch({
    client,
    collection: relatedCollection,
    filter: gridBaseFilter,
    query: debouncedGridSearch,
    enabled: gridPartial,
    version: rowsUpdatedAt
  })
  const gridChildTotal = useGridChildTotal({
    client,
    collection: relatedCollection,
    filter: gridBaseFilter,
    enabled: gridPartial,
    version: rowsUpdatedAt
  })
  // A found row the person is editing (or has a staged edit on) stays in the
  // grid after the search moves on, so the edit is never orphaned off screen.
  const heldSearchRowsRef = useRef(new Map<string, Record<string, unknown>>())
  const pendingEditKeysSig = [...pendingEdits.keys()].sort().join(',')
  const editingRowId = editState?.rowId ?? null
  const searchExtraSig = (serverSearch.rows ?? []).map((r) => String(r.id)).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the id signatures stand in for the arrays/maps they summarise
  const searchExtraRows = useMemo(() => {
    const held = heldSearchRowsRef.current
    for (const id of [...held.keys()])
      if (id !== editingRowId && !pendingEdits.has(id)) held.delete(id)
    for (const r of serverSearch.rows ?? []) {
      const id = String(r.id)
      if (id === editingRowId || pendingEdits.has(id)) held.set(id, r)
    }
    return extraSearchRows(rawRows, serverSearch.rows, [...held.values()])
  }, [rawRows, searchExtraSig, editingRowId, pendingEditKeysSig])
  const searchExtraIds = useMemo(
    () => new Set(searchExtraRows.map((r) => String(r.id))),
    [searchExtraRows]
  )
  const loadedRows = useMemo(
    () => (searchExtraRows.length ? [...rawRows, ...searchExtraRows] : rawRows),
    [rawRows, searchExtraRows]
  )
  useEffect(() => {
    if (!isNew && !readOnly && searchExtraRows.length) rowBases.noteRows(searchExtraRows)
  }, [searchExtraRows, rowBases, isNew, readOnly])
  // Adding a row KEEPS the search: unsaved rows always stay in view, and a
  // line this grid saves (live mode) while the search is on stays shown until
  // the search changes — the person sees what they just added.
  const searchKeepIdsRef = useRef(new Set<string>())
  const prevRawIdsRef = useRef<Set<string> | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the search text; the set itself is a ref
  useEffect(() => {
    searchKeepIdsRef.current = new Set()
  }, [deferredGridSearch])

  // Relation-path columns ('purchase_order.workflow.workflow_id'): read-only
  // values resolved server-side in one bulk call and merged into each row for
  // display. Never editable, never saved.
  /** field -> formula, for every child field the server recomputes on write. */
  const computedWriteFields = useMemo(
    () =>
      new Map(
        cols
          .filter((c) => c.computed_type === 'write' && !!c.computed_formula)
          .map((c) => [c.field, String(c.computed_formula)])
      ),
    [cols]
  )
  const relationPathCols = useMemo(
    () =>
      cols
        .filter((c) => c.interface === 'relation-path' && c.field.includes('.'))
        .map((c) => c.field),
    [cols]
  )
  // Matched-aggregate columns ('match-agg-column'): aggregate rows of another
  // collection matched to each grid row by filters ($parent tokens fetch-scope
  // the query once; $row tokens group the fetched rows client-side — the
  // "allocated qty per material by item" pattern). options:
  // { match: {collection, filters}, aggregate?: 'sum'|'count', value_field,
  //   formula?: '{{quantity}} - {{__agg__}}', format?: 'currency' }
  const matchAggCols = useMemo(() => cols.filter((c) => c.interface === 'match-agg-column'), [cols])
  const matchAggConfigs = useMemo(
    () =>
      matchAggCols.map((c) => {
        const opts = c.options
          ? ((typeof c.options === 'string'
              ? (() => {
                  try {
                    return JSON.parse(c.options as string)
                  } catch {
                    return {}
                  }
                })()
              : c.options) as Record<string, unknown>)
          : {}
        const match = (opts.match ?? {}) as {
          collection?: string
          filters?: Record<string, unknown>
        }
        const parentClauses: Record<string, unknown> = {}
        const rowKeys: Array<[string, string]> = []
        let unresolved = false
        for (const [path, token] of Object.entries(match.filters ?? {})) {
          if (typeof token === 'string' && token.startsWith('$row.')) {
            rowKeys.push([path, token.slice('$row.'.length)])
            continue
          }
          const v = resolveMatchToken(token, {}, parentId, parentDraftCtx?.draft)
          if (v === null || v === undefined || v === '') {
            unresolved = true
            continue
          }
          if (path.startsWith('_')) {
            parentClauses[path] = v
            continue
          }
          const clause =
            typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { _eq: v }
          if (path.includes('.')) {
            const segs = path.split('.')
            let nested: Record<string, unknown> = clause
            for (let i = segs.length - 1; i >= 1; i--) nested = { [segs[i]]: nested }
            parentClauses[segs[0]] = nested
          } else {
            parentClauses[path] = clause
          }
        }
        return {
          field: c.field,
          collection: match.collection ?? '',
          parentClauses,
          rowKeys,
          unresolved,
          aggregate: (opts.aggregate as string) ?? 'sum',
          valueField: (opts.value_field as string) ?? '',
          formula: typeof opts.formula === 'string' ? opts.formula : null,
          format: (opts.format as string) ?? null
        }
      }),
    [matchAggCols, parentId, parentDraftCtx?.draft]
  )
  const matchAggResults = useQueries({
    queries: matchAggConfigs.map((cfg) => ({
      queryKey: [
        'match-agg',
        cfg.collection,
        JSON.stringify(cfg.parentClauses),
        cfg.valueField,
        cfg.rowKeys.map(([p]) => p).join('|')
      ],
      queryFn: () =>
        client
          .request<{ data: Record<string, unknown>[] }>(
            get(`/items/${cfg.collection}`, {
              filter: JSON.stringify(cfg.parentClauses),
              fields: [
                'id',
                ...(cfg.valueField ? [cfg.valueField] : []),
                ...cfg.rowKeys.map(([p]) => p)
              ].join(','),
              limit: 1000
            })
          )
          .then((r) => r.data ?? []),
      enabled: !cfg.unresolved && !!cfg.collection && !isNew,
      staleTime: 30_000
    }))
  })
  const matchAggData = useMemo(() => {
    const map = new Map<
      string,
      { cfg: (typeof matchAggConfigs)[number]; rows: Record<string, unknown>[] }
    >()
    matchAggConfigs.forEach((cfg, i) => {
      map.set(cfg.field, {
        cfg,
        rows: (matchAggResults[i]?.data as Record<string, unknown>[] | undefined) ?? []
      })
    })
    return map
  }, [matchAggConfigs, matchAggResults])

  // Formula columns ({{a.b.c}} refs) piggyback the same bulk resolve-paths call
  const formulaCols = useMemo(() => cols.filter((c) => c.interface === 'formula-column'), [cols])
  const formulaPathRefs = useMemo(() => {
    const out = new Set<string>()
    for (const c of formulaCols) {
      const opts = c.options
        ? ((typeof c.options === 'string'
            ? (() => {
                try {
                  return JSON.parse(c.options as string)
                } catch {
                  return {}
                }
              })()
            : c.options) as Record<string, unknown>)
        : {}
      const formula = typeof opts.column_formula === 'string' ? opts.column_formula : ''
      for (const m of formula.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
        if (m[1].includes('.')) out.add(m[1])
      }
    }
    return [...out]
  }, [formulaCols])
  // ── Group views (options.group_views, grid-tools.ts) ──────────────────────
  // A "Group" switch: None (the default) or one named view; the choice is remembered per
  // browser for this grid. A chosen view replaces section_group_by while it is on.
  // Options are re-parsed every render: the views' JSON is their identity.
  const groupViewsKey = JSON.stringify(tools?.groupViews ?? [])
  const groupViews = useMemo<GroupView[]>(() => JSON.parse(groupViewsKey), [groupViewsKey])
  const groupPrefKey = `nvr_grid_group:${relatedCollection}:${parentFieldKey ?? manyField}`
  const [groupChoice, setGroupChoice] = useState<string | null>(() => {
    if (typeof localStorage === 'undefined') return null
    try {
      return localStorage.getItem(groupPrefKey)
    } catch {
      return null
    }
  })
  const chooseGroup = (by: string | null) => {
    setGroupChoice(by)
    try {
      if (by) localStorage.setItem(groupPrefKey, by)
      else localStorage.removeItem(groupPrefKey)
    } catch {
      /* private mode — the choice lasts for this page */
    }
  }
  // Undo the last line change (options.undo_last): this tab's list for this grid.
  const undoGridKey = undoKey(relatedCollection, manyField, String(parentId))
  const lastUndo = useSyncExternalStore(
    subscribeUndo,
    () => peekUndo(undoGridKey),
    () => null
  )
  const [undoing, setUndoing] = useState(false)
  const chosenGroupView: GroupView | null = groupViews.find((v) => v.by === groupChoice) ?? null
  // Section grouping resolves its dotted path in the same bulk resolve-paths call; every
  // group view's path rides along so the switch knows how many groups each would make.
  const resolvePathList = useMemo(() => {
    const base = new Set(relationPathCols)
    for (const p of formulaPathRefs) base.add(p)
    if (sectionGroupByProp?.includes('.')) base.add(sectionGroupByProp)
    for (const v of groupViews) if (v.by.includes('.')) base.add(v.by)
    return [...base]
  }, [relationPathCols, formulaPathRefs, sectionGroupByProp, groupViews])
  // Every row on screen that EXISTS in the child table resolves its relation
  // paths: the saved rows, pending rows that carry a real id (an addendum's
  // prefilled proposals keep their source id — the create form is `isNew`
  // yet every line is a real, PO-linked record), and the active addendum
  // view's proposed rows. A brand-new parent's staged rows have no id and
  // resolve nothing, which is why the query keys on the id list rather than
  // on `isNew`.
  const pendingIdsKey = pendingRows
    .map((r) => String((r as Record<string, unknown>).id ?? ''))
    .join(',')
  const resolvePathIds = useMemo(() => {
    const ids = new Set<string>()
    const add = (v: unknown) => {
      const s = v == null ? '' : String(v)
      if (s && !s.startsWith('pending:') && s !== 'new') ids.add(s)
    }
    for (const r of loadedRows) add(r.id)
    for (const r of pendingRows) add((r as Record<string, unknown>).id)
    if (activeView !== 'original') {
      const entry = addendumO2MEntries.find((e) => e.addendumId === activeView)
      for (const r of entry?.rows ?? []) add((r as Record<string, unknown>).id)
    }
    return [...ids]
    // biome-ignore lint/correctness/useExhaustiveDependencies: pendingRows is a fresh array per render — its id list is the identity that matters here
  }, [loadedRows, pendingIdsKey, activeView, addendumO2MEntries])
  const { data: resolvedPathData } = useQuery<{
    rows: Record<string, Record<string, { value: string; ids: string[] }>>
    targets: Record<string, string | null>
  }>({
    queryKey: [
      'o2m-resolve-paths',
      relatedCollection,
      manyField,
      parentId,
      resolvePathList.join(','),
      resolvePathIds.join(',')
    ],
    queryFn: () =>
      client
        .request<{
          data: {
            rows: Record<string, Record<string, { value: string; ids: string[] }>>
            targets: Record<string, string | null>
          }
        }>(
          get(`/items/${relatedCollection}/resolve-paths`, {
            ids: resolvePathIds.join(','),
            paths: resolvePathList.join(',')
          })
        )
        .then((r) => r.data ?? { rows: {}, targets: {} }),
    enabled: resolvePathList.length > 0 && resolvePathIds.length > 0,
    staleTime: 30_000
  })
  const resolvedPathRows = useMemo(() => {
    if (!resolvedPathData) return undefined
    const flat: Record<string, Record<string, string>> = {}
    for (const [rowId, paths] of Object.entries(resolvedPathData.rows)) {
      flat[rowId] = {}
      for (const [path, pv] of Object.entries(paths)) flat[rowId][path] = pv.value
    }
    return flat
  }, [resolvedPathData])

  // The views this grid's lines would make enough groups for; a chosen view whose paths are
  // not resolved yet stays on (its groups are not known yet, not missing).
  const offeredViews = useMemo(
    () =>
      offeredGroupViews(
        groupViews,
        loadedRows,
        (r) => resolvedPathRows?.[String(r.id)] ?? null,
        !!resolvedPathRows || resolvePathIds.length === 0
      ),
    [groupViews, loadedRows, resolvedPathRows, resolvePathIds.length]
  )

  const activeGroupView: GroupView | null =
    chosenGroupView &&
    (offeredViews.includes(chosenGroupView) ||
      (chosenGroupView.by.includes('.') && !resolvedPathRows))
      ? chosenGroupView
      : null
  const sectionGroupBy = activeGroupView?.by ?? sectionGroupByProp
  // A plain field groups by the row's own value; a dotted path waits for the resolved values.
  const sectionValuesReady =
    !!sectionGroupBy && (!sectionGroupBy.includes('.') || !!resolvedPathRows)

  const rows = useMemo(() => {
    let sorted = resolvedPathRows
      ? loadedRows.map((r) => ({ ...r, ...(resolvedPathRows[String(r.id)] ?? {}) }))
      : loadedRows
    if (rowOrderField) {
      const getOrder = (r: Record<string, unknown>): number => {
        const pe = isPendingMode ? pendingEdits.get(String(r.id)) : undefined
        const val = pe?.[rowOrderField] ?? r[rowOrderField]
        return Number(val ?? -1)
      }
      sorted = [...sorted].sort((a, b) => getOrder(a) - getOrder(b))
    }
    if (sortField) {
      sorted = sortRowsByField(sorted, sortField, sortDir, (r, f) => {
        const pe = isPendingMode ? pendingEdits.get(String(r.id)) : undefined
        return pe?.[f] ?? r[f]
      })
    }
    if (sectionGroupBy && sectionValuesReady) {
      // Stable group sort applied last: keeps inner ordering, clusters rows by
      // section label (alpha), empty values last
      const sec = (r: Record<string, unknown>) => String(r[sectionGroupBy] ?? '').trim()
      sorted = [...sorted].sort((a, b) => {
        const sa = sec(a)
        const sb = sec(b)
        if (sa === sb) return 0
        if (!sa) return 1
        if (!sb) return -1
        return sa.localeCompare(sb, undefined, { sensitivity: 'base' })
      })
    }
    return sorted
  }, [
    loadedRows,
    resolvedPathRows,
    rowOrderField,
    isPendingMode,
    pendingEdits,
    sortField,
    sortDir,
    sectionGroupBy,
    sectionValuesReady
  ])

  // Section grouping (sectionGroupBy): active once resolved values are in
  const sectionsActive = sectionValuesReady
  // Collapse state is remembered per browser for this grid (collection +
  // field), so a long lines list opens the way it was left.
  const sectionMemoryKey = sectionGroupBy
    ? `nvr_grid_sections:${relatedCollection}:${parentFieldKey ?? manyField}${activeGroupView ? `:${activeGroupView.by}` : ''}`
    : null
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => {
    if (!sectionMemoryKey || typeof localStorage === 'undefined') return new Set()
    try {
      const raw = localStorage.getItem(sectionMemoryKey)
      const arr = raw ? (JSON.parse(raw) as unknown) : null
      return new Set(Array.isArray(arr) ? arr.map(String) : [])
    } catch {
      return new Set()
    }
  })
  // A group view's sections open with the sections it remembers (switching views reads them).
  const loadedSectionKeyRef = useRef(sectionMemoryKey)
  useEffect(() => {
    if (loadedSectionKeyRef.current === sectionMemoryKey) return
    loadedSectionKeyRef.current = sectionMemoryKey
    let next = new Set<string>()
    try {
      const raw = sectionMemoryKey ? localStorage.getItem(sectionMemoryKey) : null
      const arr = raw ? (JSON.parse(raw) as unknown) : null
      if (Array.isArray(arr)) next = new Set(arr.map(String))
    } catch {
      /* memory is a convenience */
    }
    setCollapsedSections(next)
  }, [sectionMemoryKey])
  const sectionOf = (r: Record<string, unknown>): string =>
    groupNameOf(
      r,
      { by: sectionGroupBy ?? '', empty_label: activeGroupView?.empty_label },
      r as Record<string, string>
    )
  const toggleSection = (name: string) =>
    setCollapsedSections((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      if (sectionMemoryKey) {
        try {
          localStorage.setItem(sectionMemoryKey, JSON.stringify([...next]))
        } catch {
          /* private mode etc. — memory is a convenience */
        }
      }
      return next
    })
  /** Per-section aggregates for the columns that carry `options.aggregate`,
   *  same math as the footer, over the section's live rows. */
  const sectionSummary = (sectionRows: Record<string, unknown>[]) => {
    const out: Array<{ label: string; text: string }> = []
    for (const c of effectiveCols) {
      const opts = parseJson<Record<string, unknown>>(c.options) ?? {}
      const agg = opts.aggregate as string | undefined
      if (!agg || c.interface === 'formula-column' || c.interface === 'match-agg-column') continue
      const nums = sectionRows
        .map((r) => {
          const rid = String(r.id)
          const merged = pendingEdits.has(rid) ? { ...r, ...pendingEdits.get(rid) } : r
          return Number(applyComputedFields(merged as Record<string, unknown>)[c.field])
        })
        .filter((n) => !Number.isNaN(n))
      let result: number | null = null
      if (agg === 'count') result = sectionRows.length
      else if (nums.length > 0) {
        if (agg === 'sum') result = nums.reduce((a, b) => a + b, 0)
        else if (agg === 'avg') result = nums.reduce((a, b) => a + b, 0) / nums.length
        else if (agg === 'min') result = Math.min(...nums)
        else if (agg === 'max') result = Math.max(...nums)
      }
      if (result === null) continue
      const text =
        opts.format === 'currency'
          ? result.toLocaleString('en-US', {
              ...numericIntlOptions(opts, 'currency'),
              currency: (opts.currency as string) || 'USD'
            })
          : result.toLocaleString(
              'en-US',
              numericIntlOptions(opts, opts.format as string | undefined)
            )
      out.push({ label: c.label || titleCase(c.field), text })
    }
    return out
  }

  const computedWriteCols = useMemo(
    () =>
      cols.filter(
        (c) =>
          c.computed_type === 'write' &&
          typeof c.computed_formula === 'string' &&
          c.computed_formula.trim()
      ),
    [cols]
  )

  /** Write-computed columns over a row (line amount = price × quantity).
   *  An EXISTING row keeps its stored value until one of the formula's inputs
   *  differs from the saved row — a legacy line whose amount is not
   *  price × quantity (371349: 1 × $1 lines holding $13,665) reads and saves
   *  as stored, like the server (lib/write-formula.ts on both sides; Rob,
   *  2026-10-12, reinstating 9a713028). The base defaults to the saved row
   *  with the same id; pass one to compare against another row, or `null` to
   *  always derive. A row with no saved twin (new / pending) always derives. */
  function applyComputedFields(
    draft: Record<string, unknown>,
    base?: Record<string, unknown> | null
  ): Record<string, unknown> {
    if (!computedWriteCols.length) return draft
    const saved = base === undefined ? savedRowFor(draft.id) : base
    const next = { ...draft }
    for (const cf of computedWriteCols) {
      const formula = cf.computed_formula as string
      if (saved && !formulaInputsChanged(formula, next, saved)) continue
      const result = evalClientFormula(formula, next)
      if (result !== null) next[cf.field] = result
    }
    return next
  }
  /** The saved row behind an id (undefined for new / pending rows). */
  function savedRowFor(id: unknown): Record<string, unknown> | undefined {
    if (id === null || id === undefined || id === '') return undefined
    const key = String(id)
    if (key.startsWith('pending:') || key === 'new') return undefined
    return rows.find((r) => String(r.id) === key) as Record<string, unknown> | undefined
  }

  const SPECIAL_GROUP_KEYS = new Set(['__apply_values__', '__create_with_defaults__'])
  const isM2MIface = (iface: string | null | undefined) =>
    iface === 'select-multiple-m2m' || (iface ?? '').endsWith('-m2m')

  function resolveM2MTarget(c: CMSField): {
    targetCollection: string
    junctionCollection: string
    junctionManyField: string
    junctionOtherField: string
  } | null {
    const r = childRelations.find(
      (rel) =>
        rel.one_collection === relatedCollection &&
        (rel.one_field === c.field ||
          (rel.junction_field != null && rel.many_collection === c.field))
    )
    if (!r) return null
    const companion = childRelations.find(
      (cr) => cr.many_collection === r.many_collection && cr.id !== r.id
    )
    if (!companion?.one_collection || !r.many_collection || !r.many_field || !companion.many_field)
      return null
    return {
      targetCollection: companion.one_collection,
      junctionCollection: r.many_collection,
      junctionManyField: r.many_field,
      junctionOtherField: companion.many_field
    }
  }
  // Rows exactly as shown: saved rows minus staged deletes, with staged edits
  // merged, plus staged new rows — each through applyComputedFields so a
  // derived column (amount = price x quantity) reflects an in-flight edit.
  // Staged state is small (only what the user has touched), so stringifying it
  // per render is cheap — and it is what makes the memo below stable.
  const stagedSignature =
    JSON.stringify([...pendingEdits.entries()]) +
    '|' +
    [...pendingDeletes].sort().join(',') +
    '|' +
    JSON.stringify(pendingRows)

  // ── Row order for NEW rows ─────────────────────────────────────────────
  // A staged row that carries no order value (or one another row already
  // holds) gets the next free number, so the sequence the user built is the
  // sequence the layout's row_order_field sort renders after save. Without
  // this every new line landed as line_number 1 and the server's completion
  // order decided the list (three parallel POSTs came back shuffled).
  const withNextOrder = (
    rowData: Record<string, unknown>,
    extraTaken: number[] = []
  ): Record<string, unknown> => {
    if (!rowOrderField) return rowData
    const taken = new Set<number>(extraTaken)
    for (const r of rows) {
      const v = Number(
        (isPendingMode ? pendingEdits.get(String(r.id))?.[rowOrderField] : undefined) ??
          r[rowOrderField]
      )
      if (Number.isFinite(v)) taken.add(v)
    }
    for (const r of pendingRows) {
      const v = Number(r[rowOrderField])
      if (Number.isFinite(v)) taken.add(v)
    }
    const own = Number(rowData[rowOrderField])
    if (Number.isFinite(own) && own > 0 && !taken.has(own)) return rowData
    let next = 1
    for (const v of taken) if (v >= next) next = v + 1
    return { ...rowData, [rowOrderField]: next }
  }
  /** Stamp a whole batch so each row takes the next free number in turn. */
  const withNextOrders = (batch: Record<string, unknown>[]): Record<string, unknown>[] => {
    const assigned: number[] = []
    return batch.map((rd) => {
      const stamped = withNextOrder(rd, assigned)
      if (rowOrderField) assigned.push(Number(stamped[rowOrderField]))
      return stamped
    })
  }

  const effectiveRowsForRollup = useMemo(() => {
    const base = [
      ...(rows ?? [])
        // Rows a grid search brought in are never part of the grid's figures.
        .filter((r) => !pendingDeletes.has(String(r.id)) && !searchExtraIds.has(String(r.id)))
        .map((r) => {
          const rid = String(r.id)
          const merged = pendingEdits.has(rid) ? { ...r, ...pendingEdits.get(rid) } : r
          return applyComputedFields(merged as Record<string, unknown>)
        }),
      ...pendingRows.map((r) => applyComputedFields(r as Record<string, unknown>))
    ]
    // Fold in the row being typed into RIGHT NOW, so a total tracks the number
    // under the cursor instead of waiting for the edit to be committed — which
    // is what "live" means to someone watching both figures at once.
    if (editState) {
      const draft = applyComputedFields({ ...editState.draft })
      const pendingIdx = editState.rowId.startsWith('pending:')
        ? Number(editState.rowId.slice('pending:'.length))
        : -1
      const at =
        pendingIdx >= 0
          ? base.length - pendingRows.length + pendingIdx
          : base.findIndex((r) => String(r.id) === editState.rowId)
      if (at >= 0 && at < base.length) base[at] = draft
    }
    return base
    // biome-ignore lint/correctness/useExhaustiveDependencies: staged state rides in via stagedSignature; the getters return fresh objects each render
  }, [rows, stagedSignature, editState, searchExtraIds])

  // Addendum view: the rows on screen are the addendum's PROPOSED set, so the
  // live total must sum those — publishing the record's current rows here made
  // a header rollup (Requisition Amount) read the same in every view. A field
  // the addendum does not touch keeps the current rows, matching what renders.
  const rowsForRollup = useMemo(() => {
    if (activeView === 'original') return effectiveRowsForRollup
    const entry = addendumO2MEntries.find((e) => e.addendumId === activeView)
    if (!entry) return effectiveRowsForRollup
    return entry.rows.map((r) =>
      applyComputedFields(
        { ...r } as Record<string, unknown>,
        entry.baseRows ? (r as Record<string, unknown>) : undefined
      )
    )
    // biome-ignore lint/correctness/useExhaustiveDependencies: applyComputedFields is a stable closure over field config
  }, [activeView, addendumO2MEntries, effectiveRowsForRollup])

  // The grid fetches at most GRID_READ_LIMIT rows. Past that it holds a PARTIAL
  // set, and a total summed from it would be confidently wrong — worse than the
  // stored figure it would replace. Withhold rows instead. (This compared with
  // O2M_ROW_LIMIT, 1000, which the 200-row read never reached — so a 2,000-row
  // grid published the sum of its first 200 rows.)
  const rowsTruncated = rawRows.length >= GRID_READ_LIMIT

  // Token resolver for `options.stats` / `options.sum_cap` expressions:
  // `$parent.<field>` reads the parent record's draft, `$sum.<col>` sums the
  // rows on screen (staged edits + the row being typed into — the same set the
  // live rollups read), `$count` = their number.
  const parentDraftForStats = parentDraftCtx?.draft
  const resolveGridToken = useCallback(
    (path: string): unknown => {
      // An unset parent figure (a rollup with no rows yet) reads as 0, not
      // '—': "PO amount $0" is the honest strip for a workflow with no PO.
      const parent = parentFigure(parentDraftCtx, path)
      if (parent !== undefined) return parent
      if (path.startsWith('$sum.')) {
        const col = path.slice('$sum.'.length)
        return rowsForRollup.reduce((a, r) => a + (Number(r[col]) || 0), 0)
      }
      if (path === '$count') return rowsForRollup.length
      return parentDraftForStats?.[path]
    },
    [parentDraftCtx, parentDraftForStats, rowsForRollup]
  )
  const gridStatValues = useMemo(() => {
    if (!stats?.length) return null
    return stats.map((st) => ({ ...st, result: evaluateNumeric(st.value, resolveGridToken) }))
  }, [stats, resolveGridToken])

  // Comparison series (options.compare_series): the endpoint's `$parent`
  // tokens read the parent draft, so a new record (no id yet) never asks.
  const compareEndpoint = useMemo(
    () =>
      compareSeries?.endpoint
        ? resolveCompareEndpoint(compareSeries.endpoint, parentDraftForStats)
        : null,
    [compareSeries?.endpoint, parentDraftForStats]
  )
  const compareQ = useCompareSeries({
    client,
    endpoint: compareEndpoint,
    enabled: !!compareSeries && !isNew
  })
  const compareData = compareSeries && !isNew ? (compareQ.data ?? null) : null
  const compareLoading = !!compareSeries && !isNew && !!compareEndpoint && compareQ.isLoading
  const compareError = !!compareSeries && !isNew && compareQ.isError
  const compareLabelFor = useCallback(
    (c: { field: string; label?: string | null }) => c.label || titleCase(c.field),
    []
  )
  const { isAdmin: viewerIsAdmin } = useItemEditAuth()
  // core.fields.edit_admin_only: its holder edits admin-only columns (the server keeps them).
  const editsAdminOnly = useMyAccess({ enabled: !viewerIsAdmin }).permissions.has(
    'core.fields.edit_admin_only'
  )
  /** A column marked `options.admin_only_edit` is read-only for non-admins without
   *  core.fields.edit_admin_only — the server drops their writes to it (dropServerSetFields). */
  const adminOnlyLocked = useCallback(
    (c: CMSField) =>
      !viewerIsAdmin &&
      !editsAdminOnly &&
      parseJson<{ admin_only_edit?: boolean }>(c.options)?.admin_only_edit === true,
    [viewerIsAdmin, editsAdminOnly]
  )
  /** A closed column the endpoint marks locked is read-only for non-admins —
   *  the writer refuses anything but the actual there (the reconcile actions
   *  set exactly that, so they keep working). */
  const closedLockedCell = useCallback(
    (field: string, draft: Record<string, unknown>) =>
      !!compareData?.closed_locked &&
      !viewerIsAdmin &&
      compareData.columns.includes(field) &&
      compareColumnClosed(compareData, draft[compareData.key_field], field),
    [compareData, viewerIsAdmin]
  )
  /** Stage (pending grid) or write (immediate grid) a patch to ONE row with a
   *  change reason — the reconcile / carry-forward / proposal paths. Pending
   *  rows are rewritten in place; the reason rides the row so the form's
   *  change-reason preflight does not ask again for it. */
  const stageAdjust = useCallback(
    async (rowId: string, patchValues: Record<string, unknown>, reason: string) => {
      if (rowId.startsWith('pending:')) {
        const idx = Number(rowId.slice('pending:'.length))
        const cur = pendingRows[idx]
        if (cur && staging)
          staging.updateRow(
            relatedCollection,
            manyField,
            idx,
            applyComputedFields({ ...cur, ...patchValues })
          )
        return
      }
      if (isPendingMode && staging) {
        staging.queueEdit(relatedCollection, manyField, rowId, {
          ...patchValues,
          _change_reason: reason,
          ...stagedBase(rowId)
        })
        return
      }
      try {
        await writeRowNow(`/items/${relatedCollection}/${rowId}`, rowId, {
          ...patchValues,
          _change_reason: reason
        })
        qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      } catch (err) {
        toast.error(`Could not save: ${userErrorMessage(err, 'unknown error')}`)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingRows, staging, isPendingMode, relatedCollection, manyField, client, qc, parentId]
  )
  // Endpoint proposals (options.compare_series → data.proposals): dismissed
  // per browser, per endpoint + proposal id.
  const dismissKey = compareEndpoint ? `nvr_compare_dismiss:${compareEndpoint}` : null
  const [dismissedProposals, setDismissedProposals] = useState<Set<string>>(() => {
    try {
      if (!dismissKey || typeof window === 'undefined') return new Set()
      return new Set(JSON.parse(window.localStorage.getItem(dismissKey) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  const visibleProposals = useMemo(
    // `add` proposals need the plan grid's per-period arithmetic; the flat grid only fills.
    () =>
      (compareData?.proposals ?? []).filter(
        (p) => p.mode !== 'add' && !dismissedProposals.has(p.id)
      ),
    [compareData?.proposals, dismissedProposals]
  )
  /** Dismiss = remembered in this browser; an APPLIED proposal only hides for
   *  the session (a discarded save must bring it back on the next load). */
  const dismissProposal = useCallback(
    (p: CompareProposal, persist = true) => {
      setDismissedProposals((prev) => {
        const next = new Set(prev)
        next.add(p.id)
        try {
          if (persist && dismissKey && typeof window !== 'undefined')
            window.localStorage.setItem(dismissKey, JSON.stringify([...next]))
        } catch {
          /* private mode */
        }
        return next
      })
    },
    [dismissKey]
  )
  /** Apply a proposal: empty, open cells only; a key with no grid row becomes
   *  a staged new row. Filled cells and closed columns are never touched. */
  const applyProposal = useCallback(
    (p: CompareProposal) => {
      if (!compareData) return
      const key = compareData.key_field
      const reason = p.change_reason ?? p.label
      const isBlank = (v: unknown) => v == null || v === '' || Number(v) === 0
      let touched = 0
      const pendingEdits = staging?.getPendingEdits(relatedCollection, manyField) ?? new Map()
      for (const pr of p.rows) {
        // Category lines belong to the plan grid; this grid has one row per key.
        if (pr.category != null) continue
        const saved = rows.find((r) => String(r[key]) === String(pr.key))
        const pendingIdx = pendingRows.findIndex((r) => String(r[key]) === String(pr.key))
        const base = saved
          ? { ...saved, ...(pendingEdits.get(String(saved.id)) ?? {}) }
          : pendingIdx >= 0
            ? pendingRows[pendingIdx]
            : null
        const values: Record<string, number> = {}
        for (const [col, v] of Object.entries(pr.values)) {
          if (compareColumnClosed(compareData, pr.key, col)) continue
          if (base && !isBlank(base[col])) continue
          values[col] = v
        }
        if (Object.keys(values).length === 0) continue
        touched++
        if (saved) void stageAdjust(String(saved.id), values, reason)
        else if (pendingIdx >= 0) void stageAdjust(`pending:${pendingIdx}`, values, reason)
        else if (staging)
          staging.queueRow(
            relatedCollection,
            manyField,
            withNextOrder(applyComputedFields({ [key]: pr.key, ...values, _change_reason: reason }))
          )
      }
      toast.success(
        touched
          ? `${p.label}: staged on ${touched} ${touched === 1 ? 'row' : 'rows'} — save to keep it`
          : 'Nothing to apply — every suggested cell is already filled or closed'
      )
      dismissProposal(p, false)
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      compareData,
      rows,
      pendingRows,
      staging,
      relatedCollection,
      manyField,
      stageAdjust,
      dismissProposal
    ]
  )
  /** Grid-level spread: "Left to forecast" over every row's empty, open
   *  targets in row order (rows by the series key when one exists). */
  const spreadAcrossRows = useCallback(
    (preset: SpreadPreset) => {
      if (!spreadRemaining?.fields?.length) return
      const remaining = evaluateNumeric(spreadRemaining.remaining, resolveGridToken)
      const amount =
        remaining == null || !Number.isFinite(remaining) ? 0 : Math.round(remaining * 100) / 100
      if (amount <= 0) return
      const onlyEmpty = spreadRemaining.only_empty !== false
      const isBlank = (v: unknown) => v == null || v === '' || Number(v) === 0
      const pendingEdits = staging?.getPendingEdits(relatedCollection, manyField) ?? new Map()
      const pendingDeletes = staging?.getPendingDeletes(relatedCollection, manyField) ?? new Set()
      const key = compareData?.key_field
      const entries: Array<{ id: string; row: Record<string, unknown> }> = []
      for (const r of rows) {
        const id = String(r.id)
        if (pendingDeletes.has(id)) continue
        entries.push({ id, row: { ...r, ...(pendingEdits.get(id) ?? {}) } })
      }
      pendingRows.forEach((r, i) => entries.push({ id: `pending:${i}`, row: r }))
      if (key) entries.sort((a, b) => Number(a.row[key] ?? 0) - Number(b.row[key] ?? 0))
      const slots: Array<{ id: string; field: string }> = []
      const shape: number[] = []
      for (const e of entries) {
        for (const f of spreadRemaining.fields) {
          if (onlyEmpty && !isBlank(e.row[f])) continue
          if (compareData && compareColumnClosed(compareData, e.row[compareData.key_field], f))
            continue
          slots.push({ id: e.id, field: f })
          shape.push(0)
        }
      }
      if (slots.length === 0) {
        toast.message('Nothing to spread into — every target is filled or closed')
        return
      }
      const amounts = spreadAmounts(
        amount,
        slots.length,
        preset === 'shape' ? 'even' : preset,
        shape
      )
      const perRow = new Map<string, Record<string, number>>()
      slots.forEach((s, i) => {
        const cur = perRow.get(s.id) ?? {}
        cur[s.field] = amounts[i]
        perRow.set(s.id, cur)
      })
      for (const [id, values] of perRow)
        void stageAdjust(
          id,
          values,
          `${spreadRemaining.label ?? 'Spread remaining'} across ${perRow.size} rows`
        )
      toast.success(
        `Spread ${fmtMoney(amount)} over ${slots.length} cells on ${perRow.size} ${perRow.size === 1 ? 'row' : 'rows'}`
      )
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      spreadRemaining,
      resolveGridToken,
      staging,
      relatedCollection,
      manyField,
      compareData,
      rows,
      pendingRows,
      stageAdjust
    ]
  )

  const reportLiveRows = liveRows?.report
  useEffect(() => {
    if (!reportLiveRows) return
    // No cleanup here on purpose. An effect's cleanup runs before EVERY re-run,
    // not just on unmount, so withdrawing the rows here made this alternate
    // set -> delete -> set and never settle ("Maximum update depth exceeded").
    // Withdrawal belongs to the unmount-only effect below.
    if (rowsTruncated || rowsLoading) {
      reportLiveRows(relatedCollection, manyField, null)
      return
    }
    reportLiveRows(relatedCollection, manyField, rowsForRollup)
  }, [reportLiveRows, relatedCollection, manyField, rowsForRollup, rowsTruncated, rowsLoading])

  // Idea 43 ("Needed by <partner>"): the lines this grid shows — saved rows with their staged
  // edits, new rows as `pending:<n>`, the row being typed into — with the columns the answer
  // depends on, so each line is judged on what it holds now. Signature-guarded by the form.
  const partnerNeeds = usePartnerNeeds()
  const partnerRelKey = `${relatedCollection}.${manyField}`
  const partnerCols = partnerNeeds?.lineInputs(partnerRelKey)
  const reportPartnerLines = partnerNeeds?.reportLines
  useEffect(() => {
    if (!reportPartnerLines || !partnerCols) return
    const pick = (r: Record<string, unknown>) => {
      const v: Record<string, unknown> = {}
      for (const c of partnerCols) if (c in r) v[c] = r[c]
      return v
    }
    const out: PartnerLineReport[] = []
    for (const r of rows ?? []) {
      const id = String(r.id)
      if (pendingDeletes.has(id) || searchExtraIds.has(id)) continue
      const merged = { ...r, ...(pendingEdits.get(id) ?? {}) } as Record<string, unknown>
      out.push({
        key: id,
        values: pick(editState?.rowId === id ? { ...merged, ...editState.draft } : merged)
      })
    }
    pendingRows.forEach((r, i) => {
      const key = `pending:${i}`
      const row = r as Record<string, unknown>
      out.push({
        key,
        values: pick(editState?.rowId === key ? { ...row, ...editState.draft } : row)
      })
    })
    reportPartnerLines(partnerRelKey, out)
  })
  const partnerWithdrawRef = useRef<() => void>(() => {})
  partnerWithdrawRef.current = () => reportPartnerLines?.(partnerRelKey, null)
  useEffect(() => () => partnerWithdrawRef.current(), [])
  /** The mark an EMPTY, not-being-edited cell of this line carries, else null. */
  const partnerMarkFor = (rowKey: string, field: string, value: unknown, editing: boolean) => {
    if (editing || !isEmptyValue(value)) return null
    return partnerNeeds?.lines[partnerRelKey]?.rows[rowKey]?.[field] ?? null
  }

  // Unmount only (a tab closed, the field hidden): stop contributing, so a
  // rollup falls back to the stored value instead of a stale snapshot.
  const withdrawRef = useRef<() => void>(() => {})
  withdrawRef.current = () => reportLiveRows?.(relatedCollection, manyField, null)
  useEffect(() => () => withdrawRef.current(), [])

  // ── Floating picker defaults (options.pinned_options) ─────────────────────
  // [{when:{field,op,value}, parent_field, parent_collection, source_field,
  //   tag}] — when the ROW matches `when` (category_type eq 2 = a materials
  // line), the value the PARENT's linked record holds in `source_field`
  // (workflow.project → projects.default_materials_cifa) is pinned at the top
  // of that column's picker. The parent records are fetched once per grid
  // (shared with the cascade-swap `replace` entries below).
  const pinnedConfigByField = useMemo(() => {
    const out = new Map<string, PinnedCfg[]>()
    for (const c of cols) {
      let o: Record<string, unknown> | null = null
      if (c.options && typeof c.options === 'object') o = c.options as Record<string, unknown>
      else if (typeof c.options === 'string') {
        try {
          o = JSON.parse(c.options) as Record<string, unknown>
        } catch {
          o = null
        }
      }
      const list = Array.isArray(o?.pinned_options) ? (o.pinned_options as PinnedCfg[]) : []
      const valid = list.filter(
        (x) =>
          x &&
          typeof x.parent_field === 'string' &&
          typeof x.parent_collection === 'string' &&
          typeof x.source_field === 'string'
      )
      if (valid.length) out.set(c.field, valid)
    }
    return out
  }, [cols])
  const cascadeSwapCfgs = useMemo(() => {
    const out: PinnedCfg[] = []
    for (const rule of parentCascades ?? []) {
      const rep = rule.on_unavailable?.replace
      if (!rep || typeof rep !== 'object') continue
      for (const list of Object.values(rep))
        if (Array.isArray(list))
          out.push(
            ...list.filter(
              (x) =>
                x &&
                typeof x.parent_field === 'string' &&
                typeof x.parent_collection === 'string' &&
                typeof x.source_field === 'string'
            )
          )
    }
    return out
  }, [parentCascades])
  const pinnedParents = useMemo(() => {
    const want = new Map<string, { collection: string; id: string; fields: Set<string> }>()
    for (const list of [...pinnedConfigByField.values(), cascadeSwapCfgs]) {
      for (const cfg of list) {
        const pid = parentDraftCtx?.draft?.[cfg.parent_field]
        if (pid == null || pid === '' || typeof pid === 'object') continue
        const key = `${cfg.parent_collection}|${String(pid)}`
        if (!want.has(key))
          want.set(key, {
            collection: cfg.parent_collection,
            id: String(pid),
            fields: new Set(['id'])
          })
        want.get(key)?.fields.add(cfg.source_field)
      }
    }
    return [...want.entries()]
  }, [pinnedConfigByField, cascadeSwapCfgs, parentDraftCtx?.draft])
  const pinnedParentQueries = useQueries({
    queries: pinnedParents.map(([key, p]) => ({
      queryKey: ['pinned-parent', p.collection, p.id, [...p.fields].sort().join(',')],
      queryFn: () =>
        readRow(p.collection, p.id, [...p.fields])
          .then((row) => [key, row] as const)
          .catch(() => [key, null] as const),
      staleTime: 60_000
    }))
  })
  const pinnedParentRows = useMemo(() => {
    const m = new Map<string, Record<string, unknown> | null>()
    for (const q of pinnedParentQueries) if (q.data) m.set(q.data[0], q.data[1])
    return m
  }, [pinnedParentQueries])
  /** First entry whose `when` matches (row fields off `draft`, `$parent.*`
   *  off the parent draft) AND whose parent record holds a value. */
  const resolveParentDefault = (list: PinnedCfg[], draft: Record<string, unknown>) => {
    for (const cfg of list) {
      if (cfg.when?.field) {
        const v = cfg.when.field.startsWith('$parent.')
          ? parentDraftCtx?.draft?.[cfg.when.field.slice(8)]
          : draft[cfg.when.field]
        const op = cfg.when.op ?? 'eq'
        const want = cfg.when.value
        const sv = v == null ? '' : String(v)
        const hit =
          op === 'nnull'
            ? sv !== ''
            : op === 'null'
              ? sv === ''
              : op === 'neq'
                ? sv !== String(want ?? '')
                : op === 'in'
                  ? (Array.isArray(want)
                      ? want.map(String)
                      : String(want ?? '')
                          .split(',')
                          .map((x) => x.trim())
                    ).includes(sv)
                  : sv === String(want ?? '')
        if (!hit) continue
      }
      const pid = parentDraftCtx?.draft?.[cfg.parent_field]
      if (pid == null || pid === '') continue
      const parent = pinnedParentRows.get(`${cfg.parent_collection}|${String(pid)}`)
      const id = parent?.[cfg.source_field]
      if (id == null || id === '') continue
      return { id, tag: cfg.tag ?? 'Default' }
    }
    return null
  }
  const pinnedOptionFor = (field: string, draft: Record<string, unknown>) => {
    const list = pinnedConfigByField.get(field)
    return list ? resolveParentDefault(list, draft) : null
  }

  const displayCols = cols.filter(
    (c) =>
      !c.hidden &&
      (!NON_DISPLAY_TYPES.has(c.type) || isM2MIface(c.interface)) &&
      c.field !== manyField &&
      c.field !== 'id' &&
      (!effectiveLayoutId || c.layout_assigned === true) &&
      !SENTINEL_FIELDS.has(c.field) &&
      !SPECIAL_GROUP_KEYS.has(c.group_key ?? '')
  )

  // Column view preset: which named subset of displayCols is currently shown.
  // Presets can only FILTER displayCols — they never reveal a column the layout hid.
  // ALL_PRESET_SENTINEL is a built-in view (not a real preset): resolvedPreset stays
  // undefined for it, same as the existing stale-name fallback — both end up showing
  // full displayCols below, but the switcher highlight distinguishes the two (see
  // presetSwitcher: stale names still highlight columnPresets[0], unchanged).
  const resolvedPreset =
    columnPresets && columnPresets.length >= 2 && activePreset !== ALL_PRESET_SENTINEL
      ? columnPresets.find((p) => p.name === activePreset)
      : undefined
  // Membership filter in LAYOUT order — stored preset column order is ignored for
  // child columns; unknown/stale names in preset.columns are silently skipped.
  // A dotted token is EITHER a relation-path / formula column the layout
  // carries as its own field ("po_lines.amount" — kept, filtered like any
  // child column) OR a drawer summary token ("allocations.unit" — rendered
  // synthetically below). Dropping every dotted token hid relation-path
  // columns from every named view; they only ever showed under "All".
  const drawerRelationFields = new Set(
    (drawerRelations ?? []).map((dr) => (typeof dr === 'string' ? dr : dr.field))
  )
  const presetChildFieldSet = resolvedPreset
    ? new Set(
        resolvedPreset.columns.filter((token) => {
          const dot = token.indexOf('.')
          if (dot < 0) return true
          return !drawerRelationFields.has(token.slice(0, dot))
        })
      )
    : null
  const presetCols = presetChildFieldSet
    ? displayCols.filter((c) => presetChildFieldSet.has(c.field))
    : []

  // Relation summary columns: dot tokens ("relationField.memberField") in the ACTIVE
  // preset only, resolved against drawerRelations. Preserve stored pick order.
  const activePresetDotTokens = useMemo(() => {
    if (!resolvedPreset) return [] as { relationField: string; memberField: string }[]
    const tokens: { relationField: string; memberField: string }[] = []
    for (const token of resolvedPreset.columns) {
      const dot = token.indexOf('.')
      if (dot < 0) continue
      const relationField = token.slice(0, dot)
      const memberField = token.slice(dot + 1)
      const inDrawer = drawerRelations?.some(
        (dr) => (typeof dr === 'string' ? dr : dr.field) === relationField
      )
      if (inDrawer) tokens.push({ relationField, memberField })
    }
    return tokens
  }, [resolvedPreset, drawerRelations])

  const summaryRelationFields = useMemo(
    () => [...new Set(activePresetDotTokens.map((t) => t.relationField))],
    [activePresetDotTokens]
  )

  // Resolve each summary relation's grandchild collection/fk the same way
  // NestedRelationEditor does — reusing the already-fetched childRelations.
  const summaryGrandRels = useMemo(() => {
    const map = new Map<string, { grandCollection: string; fkField: string } | null>()
    for (const relationField of summaryRelationFields) {
      const rel = childRelations.find(
        (r) => r.one_collection === relatedCollection && r.one_field === relationField
      )
      map.set(
        relationField,
        rel?.many_collection && rel?.many_field
          ? { grandCollection: rel.many_collection, fkField: rel.many_field }
          : null
      )
    }
    return map
  }, [summaryRelationFields, childRelations, relatedCollection])

  const summaryGrandCollections = useMemo(
    () => [
      ...new Set(
        [...summaryGrandRels.values()]
          .filter((v): v is { grandCollection: string; fkField: string } => !!v)
          .map((v) => v.grandCollection)
      )
    ],
    [summaryGrandRels]
  )

  // Grandchild field-config + relations, batched per distinct grandchild collection.
  // Same query key shape as NestedRelationEditor — shares its cache when a drawer is open.
  const summaryFieldConfigQueries = useQueries({
    queries: summaryGrandCollections.map((gc) => ({
      queryKey: queryKeys.fieldConfig(gc, null),
      queryFn: () =>
        client.request<{ data: CMSField[] }>(get(`/field-config/${gc}`)).then((r) => r.data ?? []),
      staleTime: 60_000
    }))
  })
  const summaryRelationsQueries = useQueries({
    queries: summaryGrandCollections.map((gc) => ({
      queryKey: queryKeys.collectionRelations(gc),
      queryFn: () => fetchCollectionRelations(client, gc),
      staleTime: 10 * 60_000
    }))
  })
  const summaryFieldsByCollection = useMemo(() => {
    const map = new Map<string, CMSField[]>()
    summaryGrandCollections.forEach((gc, i) => {
      map.set(gc, summaryFieldConfigQueries[i]?.data ?? [])
    })
    return map
  }, [summaryGrandCollections, summaryFieldConfigQueries])
  const summaryRelationsByCollection = useMemo(() => {
    const map = new Map<string, CMSRelation[]>()
    summaryGrandCollections.forEach((gc, i) => {
      map.set(gc, summaryRelationsQueries[i]?.data ?? [])
    })
    return map
  }, [summaryGrandCollections, summaryRelationsQueries])

  // Member field → grandchild M2O relation, per summary relation (for label resolution).
  const grandM2oRelMaps = useMemo(() => {
    const map = new Map<string, Map<string, CMSRelation>>()
    for (const relationField of summaryRelationFields) {
      const grandInfo = summaryGrandRels.get(relationField)
      if (!grandInfo) continue
      const grelations = summaryRelationsByCollection.get(grandInfo.grandCollection) ?? []
      const fieldMap = new Map<string, CMSRelation>()
      for (const t of activePresetDotTokens) {
        if (t.relationField !== relationField) continue
        const rel = grelations.find(
          (r) =>
            r.many_collection === grandInfo.grandCollection &&
            r.many_field === t.memberField &&
            !r.junction_field
        )
        if (rel?.one_collection) fieldMap.set(t.memberField, rel)
      }
      map.set(relationField, fieldMap)
    }
    return map
  }, [summaryRelationFields, summaryGrandRels, summaryRelationsByCollection, activePresetDotTokens])

  // ONE batched members query per distinct summary relation: grandchild rows whose fk
  // matches a visible SAVED row. Nested under the ['o2m-rows', ...] prefix so every
  // existing invalidation call site (incl. NestedRelationEditor's outerGridInvalidateKey)
  // refreshes it for free — staleness matches the grid's own o2m-rows refetch behavior.
  const visibleRowIds = useMemo(() => rows.map((r) => String(r.id)), [rows])
  // Grid virtualization (#205): grids past 150 rows render incrementally — a
  // sentinel row extends the window as it scrolls into view, so a 1,000-row
  // child set never mounts 1,000 rows of inputs at once. Editing/summing are
  // unaffected (they read `rows`, not the DOM).
  // Grid column freeze (#459, opt-in options.freeze_first_column): the grid
  // becomes horizontally scrollable (min-w-max instead of table-fixed) and
  // the leading utility cells + FIRST data column pin left via generated
  // nth-child CSS — one style block instead of touching every row renderer.
  // Pinned cells get an OPAQUE background (the documented pinned-bleed rule);
  // tinted rows lose their tint on pinned cells, a deliberate v1 trade.
  const frozenClass = useMemo(
    () =>
      `nvr-gf-${Math.abs(hashString(`${relatedCollection}:${parentFieldKey ?? manyField}`)) % 100000}`,
    [relatedCollection, parentFieldKey, manyField]
  )
  const frozenCss = useMemo(() => {
    if (!freezeFirstColumn) return null
    const widths: number[] = []
    if (enableReorder && (rowOrderField || isNew || isPendingMode)) widths.push(24)
    if (showLineNumbers) widths.push(32)
    if (isNew || isPendingMode) widths.push(80)
    widths.push(220) // first data column
    let left = 0
    const rules: string[] = []
    widths.forEach((w, i) => {
      rules.push(
        `.${frozenClass} tr > *:nth-child(${i + 1}){position:sticky;left:${left}px;z-index:2;min-width:${w}px;max-width:${i === widths.length - 1 ? 320 : w}px;background:hsl(var(--card, 0 0% 100%))}`
      )
      left += w
    })
    rules.push(`.${frozenClass} thead tr > *:nth-child(-n+${widths.length}){z-index:3}`)
    rules.push(
      `.${frozenClass} tr > *:nth-child(${widths.length}){box-shadow:2px 0 0 0 rgba(100,116,139,0.18)}`
    )
    return rules.join('\n')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    freezeFirstColumn,
    frozenClass,
    enableReorder,
    rowOrderField,
    isNew,
    isPendingMode,
    showLineNumbers
  ])

  const [renderCap, setRenderCap] = useState(150)
  const renderSentinelRef = useRef<HTMLTableRowElement | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-observe whenever the sentinel may have (re)mounted — the list, the window or the search moved
  useEffect(() => {
    // The sentinel row renders only while more rows wait (the whole list, or a
    // search's matches) — its presence is the condition.
    const el = renderSentinelRef.current
    if (!el) return
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setRenderCap((c) => c + 150)
      },
      { rootMargin: '400px' }
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [rows.length, renderCap, deferredGridSearch])
  const rowIdsHash = visibleRowIds.join(',')
  const rowCommentCounts = useRowCommentCounts(
    relatedCollection,
    visibleRowIds,
    !!rowComments && !isNew
  )
  const summaryMembersQueries = useQueries({
    queries: summaryRelationFields.map((relationField) => {
      const grandInfo = summaryGrandRels.get(relationField)
      return {
        queryKey: [
          'o2m-rows',
          relatedCollection,
          manyField,
          parentId,
          'summary-members',
          relationField,
          rowIdsHash
        ],
        queryFn: () => {
          if (!grandInfo) return Promise.resolve([] as Record<string, unknown>[])
          return client
            .request<{ data: Record<string, unknown>[] }>(
              get(`/items/${grandInfo.grandCollection}`, {
                filter: JSON.stringify({ [grandInfo.fkField]: { _in: visibleRowIds } }),
                limit: 1000
              })
            )
            .then((r) => r.data ?? [])
        },
        enabled: !!grandInfo && visibleRowIds.length > 0,
        staleTime: 30_000
      }
    })
  })
  const summaryMembersByRelation = useMemo(() => {
    const map = new Map<string, Map<string, Record<string, unknown>[]>>()
    summaryRelationFields.forEach((relationField, i) => {
      const grandInfo = summaryGrandRels.get(relationField)
      const byRow = new Map<string, Record<string, unknown>[]>()
      if (grandInfo) {
        for (const m of summaryMembersQueries[i]?.data ?? []) {
          const pid = String(m[grandInfo.fkField])
          if (!byRow.has(pid)) byRow.set(pid, [])
          byRow.get(pid)!.push(m)
        }
      }
      map.set(relationField, byRow)
    })
    return map
  }, [summaryRelationFields, summaryGrandRels, summaryMembersQueries])

  // Publish staged GRANDCHILD changes (unit allocations under pending/queued
  // lines) so record-scoped widgets (the Deployments rollup) reflect them
  // before the parent record saves. Created members under an UNSAVED line
  // carry the line's own values as literal dotted keys ('workflow_line.x') —
  // the server resolves those instead of an FK it doesn't have yet.
  const reportStagedRels = stagedRels?.report
  useEffect(() => {
    if (!reportStagedRels || !drawerRelations || drawerRelations.length === 0) return
    const gridKey = `${relatedCollection}.${manyField}`
    const primitiveEntries = (
      row: Record<string, unknown>,
      fk: string
    ): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(row)) {
        if (k.startsWith('__') || k === 'id') continue
        if (v !== null && typeof v === 'object') continue
        out[`${fk}.${k}`] = v
      }
      return out
    }
    const byCollection: Record<string, StagedRelOps> = {}
    for (const dr of drawerRelations) {
      const relField = typeof dr === 'string' ? dr : dr.field
      const grandRel = childRelations.find(
        (r) => r.one_collection === relatedCollection && r.one_field === relField
      )
      if (!grandRel?.many_collection || !grandRel.many_field) continue
      const fk = grandRel.many_field
      const ops: StagedRelOps = { created: [], updated: [], deleted: [] }
      // New (pending) lines: their staged members + the line draft as context.
      for (const row of pendingRows) {
        const members = row[`__o2m_${relField}`]
        if (!Array.isArray(members)) continue
        const lineCtx = primitiveEntries(applyComputedFields(row as Record<string, unknown>), fk)
        for (const m of members as Record<string, unknown>[]) ops.created.push({ ...m, ...lineCtx })
      }
      // Queued edits on saved lines: nested ops ride the queued change set.
      for (const [rowId, changes] of pendingEdits) {
        const nested = changes[`__nested_ops_${relField}`] as NestedOps | undefined
        if (!nested) continue
        const baseRow = rows.find((r) => String(r.id) === rowId)
        const lineCtx = primitiveEntries(
          applyComputedFields({ ...(baseRow ?? {}), ...changes }),
          fk
        )
        for (const m of nested.created ?? []) ops.created.push({ ...m, [fk]: rowId, ...lineCtx })
        for (const u of nested.updated ?? []) ops.updated.push({ id: u.id, values: u.changes })
        for (const d of nested.deleted ?? []) ops.deleted.push(d)
      }
      // Queued line DELETES: drop their members (ids from the summary batch
      // when it's loaded — best effort, the flush makes it exact).
      if (pendingDeletes.size > 0) {
        const byRow = summaryMembersByRelation.get(relField)
        for (const rid of pendingDeletes) {
          for (const m of byRow?.get(String(rid)) ?? []) {
            if (m.id != null) ops.deleted.push(m.id as string | number)
          }
        }
      }
      if (ops.created.length || ops.updated.length || ops.deleted.length) {
        byCollection[grandRel.many_collection] = ops
      }
    }
    reportStagedRels(gridKey, Object.keys(byCollection).length > 0 ? byCollection : null)
    // biome-ignore lint/correctness/useExhaustiveDependencies: pendingRows/pendingEdits/pendingDeletes are fresh getters per render; the report is signature-guarded upstream
  })
  // No unmount withdrawal here (unlike live rows): the report mirrors QUEUED
  // staging, which survives the grid unmounting on a tab switch — the widget
  // must keep reflecting it. ItemEditForm clears the registry when staging
  // flushes or is discarded.

  // Batched M2O label resolution for summary member fields — same batched/shared-cache
  // approach as m2oDisplays below, scoped to grandchild collections + pending-row drafts.
  const summaryM2oLookupIds = useMemo(() => {
    const result = new Map<string, string[]>()
    const push = (oneCollection: string, id: unknown) => {
      if (id == null || id === '') return
      // A file column: the files table is read through /files, never as a collection. Its
      // label read could only 404, and one failed read loses every other column's labels.
      if (isFileCollection(oneCollection)) return
      if (!result.has(oneCollection)) result.set(oneCollection, [])
      result.get(oneCollection)!.push(String(id))
    }
    for (const [relationField, byRow] of summaryMembersByRelation) {
      const fieldMap = grandM2oRelMaps.get(relationField)
      if (!fieldMap || fieldMap.size === 0) continue
      for (const members of byRow.values()) {
        for (const m of members) {
          for (const [memberField, rel] of fieldMap) {
            if (rel.one_collection) push(rel.one_collection, m[memberField])
          }
        }
      }
      for (const row of pendingRows) {
        const staged = row[`__o2m_${relationField}`]
        if (!Array.isArray(staged)) continue
        for (const m of staged as Record<string, unknown>[]) {
          for (const [memberField, rel] of fieldMap) {
            if (rel.one_collection) push(rel.one_collection, m[memberField])
          }
        }
      }
      // Staged member changes on SAVED rows (queued nested ops + live drawer
      // snapshots) may reference records the fetched members never did —
      // their labels must resolve too.
      for (const [, changes] of pendingEdits) {
        const ops = changes[`__nested_ops_${relationField}`] as NestedOps | undefined
        if (!ops) continue
        for (const m of [...(ops.created ?? []), ...(ops.updated ?? []).map((u) => u.changes)]) {
          for (const [memberField, rel] of fieldMap) {
            if (rel.one_collection)
              push(rel.one_collection, (m as Record<string, unknown>)[memberField])
          }
        }
      }
      for (const [key, snapRows] of Object.entries(drawerLiveRows)) {
        if (!key.endsWith(`|${relationField}`)) continue
        for (const m of snapRows) {
          for (const [memberField, rel] of fieldMap) {
            if (rel.one_collection) push(rel.one_collection, m[memberField])
          }
        }
      }
    }
    for (const [k, ids] of result) result.set(k, [...new Set(ids)].sort())
    return result
  }, [summaryMembersByRelation, grandM2oRelMaps, pendingRows, pendingEdits, drawerLiveRows])

  const { data: summaryM2oDisplays = {} } = useQuery<Record<string, Record<string, string>>>({
    queryKey: [
      'summary-m2o-display',
      relatedCollection,
      ...Array.from(summaryM2oLookupIds.entries()).flat(2)
    ],
    queryFn: async () => {
      const result: Record<string, Record<string, string>> = {}
      await Promise.all(
        [...summaryM2oLookupIds.entries()].map(async ([oneCollection, ids]) => {
          const [metaRes, itemsRes] = await Promise.all([
            client.request<{ data: { display_template?: string | null } }>(
              get(`/collections/${oneCollection}`)
            ),
            client.request<{ data: Record<string, unknown>[] }>(
              get(`/items/${oneCollection}`, {
                filter: JSON.stringify({ id: { _in: ids } }),
                limit: ids.length
              })
            )
          ])
          result[oneCollection] = {}
          for (const item of itemsRes.data ?? []) {
            result[oneCollection][String(item.id)] = applyDisplayTemplate(
              metaRes.data?.display_template,
              item
            )
          }
        })
      )
      return result
    },
    enabled: summaryM2oLookupIds.size > 0,
    staleTime: 60_000
  })

  // The child collection's OWN display template is the authoritative name for
  // a row — a forecast is "2026", not "#6423129". Same key and shape as the
  // M2O label lookups above, so it costs one shared fetch.
  const { data: ownCollectionMeta } = useQuery<{ display_template?: string | null }>({
    queryKey: ['collection-display-meta', relatedCollection],
    queryFn: () =>
      client
        .request<{ data: { display_template?: string | null } }>(
          get(`/collections/${relatedCollection}`)
        )
        .then((r) => r.data),
    enabled: !!relatedCollection,
    staleTime: 10 * 60_000
  })

  // Synthetic read-only columns appended AFTER child columns. field = "relationField.memberField"
  // (the dot is the discriminator effectiveCols.map() sites use to detect a summary column —
  // real CMSField.field values are plain identifiers and never contain one).
  const summaryCols = useMemo<CMSField[]>(
    () =>
      activePresetDotTokens.map(({ relationField, memberField }) => {
        const grandInfo = summaryGrandRels.get(relationField)
        const grandFields = grandInfo
          ? (summaryFieldsByCollection.get(grandInfo.grandCollection) ?? [])
          : []
        const grandField = grandFields.find((f) => f.field === memberField)
        return {
          field: `${relationField}.${memberField}`,
          type: 'presentation',
          interface: null,
          label: grandField?.label ?? titleCase(memberField),
          required: false,
          hidden: false,
          readonly: true,
          sort: 0,
          group_key: null,
          options: null,
          computed_formula: null,
          computed_type: null,
          note: null,
          placeholder: null,
          repeater_schema: null,
          dependency_config: null
        }
      }),
    [activePresetDotTokens, summaryGrandRels, summaryFieldsByCollection]
  )

  // Synthetic preset summary columns only (type 'presentation') — relation-path
  // layout columns also carry dotted fields but render through renderCell.
  function isSummaryCol(c: CMSField): boolean {
    return c.type === 'presentation' && c.field.includes('.')
  }

  /** A row's CURRENT member list for a relation, staged-aware: pending rows
   *  read their `__o2m_` draft, saved rows prefer the live drawer snapshot,
   *  then the fetched members overlaid with any queued `__nested_ops_`
   *  (created/updated/deleted) — so the Deployment summary columns reflect
   *  unit/allocation changes before the parent saves. */
  function effectiveMembersFor(
    relationField: string,
    sourceRow: Record<string, unknown>,
    isPendingRow: boolean
  ): Record<string, unknown>[] {
    if (isPendingRow) {
      const staged = sourceRow[`__o2m_${relationField}`]
      return Array.isArray(staged) ? (staged as Record<string, unknown>[]) : []
    }
    const rid = String(sourceRow.id)
    const snap = drawerLiveRows[`${rid}|${relationField}`]
    if (snap) return snap
    const base = summaryMembersByRelation.get(relationField)?.get(rid) ?? []
    const ops = pendingEdits.get(rid)?.[`__nested_ops_${relationField}`] as NestedOps | undefined
    if (!ops) return base
    const deleted = new Set((ops.deleted ?? []).map(String))
    const updatedById = new Map((ops.updated ?? []).map((u) => [String(u.id), u.changes]))
    return [
      ...base
        .filter((m) => !deleted.has(String(m.id)))
        .map((m) =>
          updatedById.has(String(m.id)) ? { ...m, ...updatedById.get(String(m.id)) } : m
        ),
      ...(ops.created ?? [])
    ]
  }

  // Joined ', ' display for a summary column against one row. Saved rows read the batched
  // members query; pending (unsaved) rows read their staged `__o2m_<relationField>` draft.
  function summaryCellValue(
    c: CMSField,
    sourceRow: Record<string, unknown>,
    isPendingRow: boolean
  ): string {
    const dot = c.field.indexOf('.')
    if (dot < 0) return '—'
    const relationField = c.field.slice(0, dot)
    const memberField = c.field.slice(dot + 1)
    const members = effectiveMembersFor(relationField, sourceRow, isPendingRow)
    if (members.length === 0) return '—'
    const rel = grandM2oRelMaps.get(relationField)?.get(memberField)
    const parts = members
      .map((m) => {
        const v = m[memberField]
        if (v == null || v === '') return null
        if (rel?.one_collection)
          return summaryM2oDisplays[rel.one_collection]?.[String(v)] ?? String(v)
        return String(v)
      })
      .filter((v): v is string => !!v)
    return parts.length > 0 ? parts.join(', ') : '—'
  }

  /** Saved-row summary cell with drill-down: members whose field is a grandchild
   *  M2O render as links opening the target record's detail sheet (e.g. the
   *  Deployment view's Unit column → the unit form). Falls back to plain text
   *  when no drilldown host or the member isn't an M2O. */
  function summaryCellContent(c: CMSField, sourceRow: Record<string, unknown>): React.ReactNode {
    const dot = c.field.indexOf('.')
    if (dot < 0) return '—'
    const relationField = c.field.slice(0, dot)
    const memberField = c.field.slice(dot + 1)
    const members = effectiveMembersFor(relationField, sourceRow, false)
    if (members.length === 0) return '—'
    const rel = grandM2oRelMaps.get(relationField)?.get(memberField)
    if (!rel?.one_collection || !drill) return summaryCellValue(c, sourceRow, false)
    const target = rel.one_collection
    const items = members
      .map((m) => {
        const v = m[memberField]
        if (v == null || v === '') return null
        return { id: String(v), label: summaryM2oDisplays[target]?.[String(v)] ?? String(v) }
      })
      .filter((x): x is { id: string; label: string } => !!x)
    if (items.length === 0) return '—'
    return (
      <span className='inline-flex flex-wrap gap-x-1.5'>
        {items.map((it, i) => (
          <button
            key={`${it.id}:${i}`}
            type='button'
            onClick={(e) => {
              e.stopPropagation()
              drill.open({ collection: target, itemId: it.id, title: it.label, width: '80%' })
            }}
            className='truncate text-left underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-[#172940] hover:decoration-nvr-cyan dark:hover:text-nvr-cyan'
          >
            {it.label}
          </button>
        ))}
      </span>
    )
  }

  // Empty-result guard: a preset whose stored columns have ALL gone stale (fields
  // unassigned from the layout, drawer relation removed) must not render a zero-column
  // grid — fall back to the full display set. A dot-token-only preset that RESOLVES
  // still shows just its summary columns.
  const effectiveCols =
    resolvedPreset && (presetCols.length > 0 || summaryCols.length > 0)
      ? [...presetCols, ...summaryCols]
      : displayCols

  // ── "Since you opened" (backlog #13) ──────────────────────────────────────
  // A baseline copy of the SAVED rows this grid first loaded (whole rows; the diff
  // compares only the columns shown at the time it runs). Every later rows fetch is diffed against it: rows
  // the baseline lacks were added, rows now missing were removed, rows whose
  // shown values moved were changed — unless THIS tab wrote them (its own
  // saves, deletes, bulk writes and staged-batch flushes are stamped for 10s
  // and absorbed into the baseline as they land). Staged edits live in
  // staging and never touch this: a refetch simply re-merges over them.
  const baselineRef = useRef<Map<string, Record<string, unknown>> | null>(null)
  const [baselineVersion, setBaselineVersion] = useState(0)
  const localWritesRef = useRef<Map<string, number>>(new Map())
  const localCreateAtRef = useRef(0)
  const LOCAL_WRITE_GRACE_MS = 10_000
  const stampLocalWrite = (id: string | number) =>
    localWritesRef.current.set(String(id), Date.now())
  // Grid search: a line this tab creates while a search is on is kept in view
  // (searchKeepIdsRef, reset when the search changes) — rows that arrive in
  // the read right after a local create are this person's new lines.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per rows read; the rest are refs
  useEffect(() => {
    const ids = new Set(rawRows.map((r) => String(r.id)))
    const prev = prevRawIdsRef.current
    prevRawIdsRef.current = ids
    if (!prev || !gridSearch.trim()) return
    if (Date.now() - localCreateAtRef.current > LOCAL_WRITE_GRACE_MS) return
    for (const id of ids) if (!prev.has(id)) searchKeepIdsRef.current.add(id)
  }, [rowsUpdatedAt])
  // A record-level Fix (integrity banner) writes lines through the API, not
  // this grid: stamp them as this tab's own (army6 M5 — the grid said "changed
  // by others · changed by <the person who clicked Fix>").
  useEffect(() => {
    const onOwn = (e: Event) => {
      const writes = (e as CustomEvent<OwnRecordWrites>).detail?.writes ?? []
      for (const w of writes) if (w.collection === relatedCollection) stampLocalWrite(w.id)
    }
    window.addEventListener(OWN_RECORD_WRITES_EVENT, onOwn)
    return () => window.removeEventListener(OWN_RECORD_WRITES_EVENT, onOwn)
    // biome-ignore lint/correctness/useExhaustiveDependencies: stampLocalWrite only writes a ref
  }, [relatedCollection])
  writeRowRef.current = async (url, rowId, body, base) => {
    const r = await writeLineGuarded(client, rowBases, url, rowId, body, {
      key: `${relatedCollection}.${manyField}`,
      label: lineLabelOf(rows, rowId, rowOrderField),
      ...(base !== undefined ? { base } : {})
    })
    if (!r.ok) {
      conflictBatchRef.current.push(r.conflict)
      return false
    }
    stampLocalWrite(rowId)
    return true
  }
  /** One immediate write outside a bulk run: written, or shown in the chooser. */
  const writeRowNow = async (url: string, rowId: string, body: Record<string, unknown>) => {
    const ok = await writeRowRef.current(url, rowId, body)
    if (!ok) flushConflicts()
    return ok
  }
  /** The person picked Theirs / Mine: "Mine" fields save against the newer
   *  revision (a second collision asks again); "Theirs" fields are left as
   *  the other person saved them. */
  const resolveLineConflicts = async (theirsKeys: Set<string>) => {
    const list = lineConflicts ?? []
    setLineConflicts(null)
    let kept = 0
    for (const lc of list) {
      const theirs = new Set(
        lc.conflicts.filter((c) => theirsKeys.has(lineConflictKey(lc, c.field))).map((c) => c.field)
      )
      const next = resolveLineCollision(lc.mine, theirs)
      if (!next) continue
      if (lc.latest > 0) rowBases.set(lc.rowId, lc.latest)
      try {
        if (await writeRowRef.current(lc.url, lc.rowId, next)) kept++
      } catch (err) {
        toast.error(`${lc.label}: ${userErrorMessage(err, 'could not save')}`)
      }
    }
    flushConflicts()
    qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
    if (kept === 0 && list.length > 0) toast.success('Kept the newer values')
  }
  const displayKeysSig = displayCols
    .map((c) => c.field)
    .filter((f) => !f.includes('.'))
    .join(',')
  const snapshotRow = useCallback(
    (r: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {}
      for (const k of displayKeysSig ? displayKeysSig.split(',') : []) {
        const v = r[k]
        out[k] = v === undefined || (v !== null && typeof v === 'object') ? null : v
      }
      return out
    },
    [displayKeysSig]
  )
  const snapshotsEqual = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    for (const k of Object.keys(b)) if (String(a[k] ?? '') !== String(b[k] ?? '')) return false
    return true
  }
  const wroteRecently = (id: string, now: number) => {
    const ts = localWritesRef.current.get(id)
    if (ts && now - ts < LOCAL_WRITE_GRACE_MS) return true
    // A write this TAB made outside the grid (the Submit dialog setting a line's Category,
    // army 8 b09) is this person's own too — never "changed by others".
    return isOwnWrite(relatedCollection, id)
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per rows fetch (rowsUpdatedAt); the rest are read fresh from refs/closure
  useEffect(() => {
    if (isNew || rowsLoading || !displayKeysSig) return
    if (!baselineRef.current) {
      baselineRef.current = new Map(rawRows.map((r) => [String(r.id), { ...r }]))
      setBaselineVersion((v) => v + 1)
      return
    }
    // Absorb this tab's own writes into the baseline as they land.
    const base = baselineRef.current
    const now = Date.now()
    const idsNow = new Set<string>()
    let touched = false
    for (const r of rawRows) {
      const id = String(r.id)
      idsNow.add(id)
      if (wroteRecently(id, now)) {
        base.set(id, { ...r })
        touched = true
      } else if (!base.has(id) && now - localCreateAtRef.current < LOCAL_WRITE_GRACE_MS) {
        base.set(id, { ...r })
        touched = true
      }
    }
    for (const id of [...base.keys()]) {
      if (!idsNow.has(id) && wroteRecently(id, now)) {
        base.delete(id)
        touched = true
      }
    }
    if (touched) setBaselineVersion((v) => v + 1)
  }, [rowsUpdatedAt, isNew, rowsLoading, displayKeysSig])
  // biome-ignore lint/correctness/useExhaustiveDependencies: stagedSignature stands in for the staged maps it serialises; pendingEdits is read fresh
  const sinceOpened = useMemo(() => {
    const base = baselineRef.current
    if (!base || isNew) return null
    const now = Date.now()
    const added = new Set<string>()
    const changed = new Set<string>()
    const removed: string[] = []
    const idsNow = new Set<string>()
    for (const r of rawRows) {
      const id = String(r.id)
      idsNow.add(id)
      const b = base.get(id)
      if (!b) {
        added.add(id)
        continue
      }
      // A write this tab made moments ago is not "remote". A row with a
      // staged edit still counts (a10-3): the saved row moving under it means
      // someone else saved it — the row says "Changed by others" and Save
      // asks which value wins. (Staged values never reach rawRows.)
      if (wroteRecently(id, now)) continue
      // Both sides cut to the columns shown NOW: the baseline keeps the whole row, so columns
      // that arrive after the first read (the line collection's field config loads later)
      // never read as "changed by others" on every row (CMTS Projects, 2026-11-19).
      if (!snapshotsEqual(snapshotRow(r), snapshotRow(b))) changed.add(id)
    }
    for (const id of base.keys()) if (!idsNow.has(id)) removed.push(id)
    if (added.size === 0 && changed.size === 0 && removed.length === 0) return null
    return { added, changed, removed, total: added.size + changed.size + removed.length }
  }, [rawRows, baselineVersion, stagedSignature, isNew, snapshotRow])
  const dismissSinceOpened = () => {
    baselineRef.current = new Map(rawRows.map((r) => [String(r.id), { ...r }]))
    setBaselineVersion((v) => v + 1)
  }
  // Who changed them, when the grid already knows (cell provenance is only
  // fetched for revision-enabled grids): the newest delta per changed row.
  // #16 — someone else changed the row THIS editor has open: fields whose
  // fresh value differs from the snapshot taken at open (own writes and the
  // fields the user already set to the same value excluded).
  const editBaseRef = useRef<{ rowId: string; snap: Record<string, unknown> } | null>(null)
  const [remoteDismissed, setRemoteDismissed] = useState<Record<string, unknown>>({})
  const remoteRowChanges = useMemo(() => {
    const base = editBaseRef.current
    const id = editState?.rowId
    if (!base || !id || base.rowId !== id || id === 'new' || id.startsWith('pending:')) return []
    const fresh = rawRows.find((r) => String(r.id) === id)
    if (!fresh || wroteRecently(id, Date.now())) return []
    const snap = snapshotRow(fresh)
    const out: Array<{ field: string; label: string; theirs: unknown; was: unknown }> = []
    for (const k of Object.keys(snap)) {
      if (String(snap[k] ?? '') === String(base.snap[k] ?? '')) continue
      if (String(remoteDismissed[k] ?? '\u0000') === String(snap[k] ?? '')) continue
      if (String(editState?.draft[k] ?? '') === String(snap[k] ?? '')) continue
      const col = cols.find((c) => c.field === k)
      // A write-computed column follows its inputs (amount = price × qty);
      // listing it would double the same change.
      if (col?.computed_type === 'write' && col.computed_formula) continue
      out.push({ field: k, label: col?.label || titleCase(k), theirs: snap[k], was: base.snap[k] })
    }
    return out
    // biome-ignore lint/correctness/useExhaustiveDependencies: editState.draft is read for the "already equal" check; rawRows is the trigger
  }, [rawRows, editState?.rowId, editState?.draft, remoteDismissed, snapshotRow, cols])
  // ── Realtime round 7 #6 — a line removed under you ──────────────────────
  // Someone else (or a procedure) deletes the line whose editor is open here, or that has
  // focus: focus goes to the next line, a calm note says who removed it, and what the person
  // typed into it and had not saved is kept in a chip (Copy / Restore as a new line).
  const [removedLine, setRemovedLine] = useState<RemovedLineState | null>(null)
  const lineOrderRef = useRef<string[]>([])
  const lineRowsRef = useRef(new Map<string, Record<string, unknown>>())
  const focusedLineRef = useRef<string | null>(null)
  useEffect(() => {
    if (typeof document === 'undefined') return
    const prefix = `${relatedCollection}:`
    const onIn = (e: FocusEvent) => {
      const key = (e.target as HTMLElement | null)
        ?.closest?.('[data-o2m-row]')
        ?.getAttribute('data-o2m-row')
      focusedLineRef.current = key?.startsWith(prefix) ? key.slice(prefix.length) : null
    }
    document.addEventListener('focusin', onIn)
    return () => document.removeEventListener('focusin', onIn)
  }, [relatedCollection])
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per rows fetch; the rest is read from refs
  useEffect(() => {
    if (isNew || rowsLoading) return
    const order = loadedRows.map((r) => String(r.id))
    const now = new Set(order)
    const prevOrder = lineOrderRef.current
    const prevRows = lineRowsRef.current
    lineOrderRef.current = order
    lineRowsRef.current = new Map(loadedRows.map((r) => [String(r.id), r]))
    if (prevOrder.length === 0) return
    const s = editStateRef.current
    const editing = s && s.rowId !== 'new' && !s.rowId.startsWith('pending:') ? s.rowId : null
    const focused = focusedLineRef.current
    const at = Date.now()
    for (const id of [editing, focused]) {
      if (!id || now.has(id) || !prevOrder.includes(id)) continue
      // Our own delete (staged or just sent) is not "removed under you".
      if (pendingDeletes.has(id) || wroteRecently(id, at)) continue
      const stored = prevRows.get(id) ?? {}
      const changes = unsavedLineChanges(
        stored,
        id === editing ? (s?.draft ?? null) : null,
        pendingEdits.get(id) ?? null,
        new Set([manyField])
      )
      if (id === editing) {
        setEditState(null)
        setUniqueError(null)
      }
      if (pendingEdits.has(id)) staging?.cancelPendingEdit(relatedCollection, manyField, id)
      const next = nextLineAfter(prevOrder, now, id)
      const hadFocus =
        typeof document !== 'undefined' &&
        (document.activeElement === document.body || document.activeElement == null)
      if (next && (focused === id || hadFocus))
        window.setTimeout(() => {
          document
            .querySelector<HTMLElement>(`[data-o2m-row="${relatedCollection}:${next}"]`)
            ?.focus({ preventScroll: true })
        }, 0)
      if (focused === id) focusedLineRef.current = next
      setRemovedLine({
        rowId: id,
        label: rowIdentityLabel(stored),
        lineNumber: prevOrder.indexOf(id) + 1,
        row: restorableLine(stored, changes),
        changes,
        by: null,
        at
      })
      client
        .request<{ data: LineRemovedBy | null }>(
          get('/revisions/o2m-removed', {
            collection: relatedCollection,
            many_field: manyField,
            parent_id: String(parentId),
            item: id
          })
        )
        .then((r) =>
          setRemovedLine((cur) => (cur && cur.rowId === id ? { ...cur, by: r.data ?? null } : cur))
        )
        .catch(() => {})
      break
    }
  }, [rowsUpdatedAt, loadedRows])
  // A note with nothing kept goes quietly after a while; a chip with input waits for the person.
  useEffect(() => {
    if (!removedLine || Object.keys(removedLine.changes).length > 0) return
    const t = setTimeout(() => setRemovedLine(null), 10_000)
    return () => clearTimeout(t)
  }, [removedLine])
  const { userId: removedSelfId } = useItemEditAuth()
  const renderRemovedLineNote = () =>
    removedLine ? (
      <RemovedLineNote
        state={removedLine}
        labelOf={(f) => cols.find((c) => c.field === f)?.label || titleCase(f)}
        selfId={removedSelfId}
        readOnly={readOnly}
        onRestore={(row) => {
          restoreFromHistory(row, { rowDeleted: true, itemId: null })
          setRemovedLine(null)
        }}
        onDismiss={() => setRemovedLine(null)}
      />
    ) : null

  const renderRemoteRowStrip = (rowId: string | undefined) => {
    if (!rowId || remoteRowChanges.length === 0 || editState?.rowId !== rowId) return null
    const fmt = (v: unknown) => (v == null || v === '' ? '∅' : String(v).slice(0, 40))
    const takeTheirs = (only?: string) => {
      const next: Record<string, unknown> = { ...remoteDismissed }
      // One batched draft write — setDraftField reads the draft from a ref,
      // so two calls in a row would build the second from the stale first.
      const patch: Record<string, unknown> = {}
      for (const c of remoteRowChanges) {
        if (only && c.field !== only) continue
        patch[c.field] = c.theirs
        next[c.field] = c.theirs
        if (editBaseRef.current) editBaseRef.current.snap[c.field] = c.theirs
      }
      setDraftFields(patch)
      setRemoteDismissed(next)
      // Every remote change settled: the save is a choice made against them.
      if (!only || remoteRowChanges.length === 1) noteEditorBase(rowId)
    }
    const keepMine = () => {
      const next: Record<string, unknown> = { ...remoteDismissed }
      for (const c of remoteRowChanges) {
        next[c.field] = c.theirs
        if (editBaseRef.current) editBaseRef.current.snap[c.field] = c.theirs
      }
      setRemoteDismissed(next)
      noteEditorBase(rowId)
    }
    return (
      <div
        data-row-remote-change=''
        role='status'
        className='mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-sky-300 bg-sky-50 px-3 py-1.5 text-[11.5px] text-sky-900 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-100'
      >
        <span className='min-w-0 flex-1'>
          Changed by others while you edit:{' '}
          {remoteRowChanges.map((c, i) => (
            <span key={c.field} data-row-remote-field={c.field}>
              {i > 0 && ' · '}
              <span className='font-medium'>{c.label}</span> {fmt(c.was)} → {fmt(c.theirs)}
              <button
                type='button'
                onClick={() => takeTheirs(c.field)}
                className='ml-1 rounded border border-sky-300 px-1 text-[10px] hover:bg-sky-100 dark:border-sky-500/40 dark:hover:bg-sky-500/15'
              >
                take
              </button>
            </span>
          ))}
        </span>
        <button
          type='button'
          onClick={() => takeTheirs()}
          data-row-remote-take
          className='rounded-md bg-sky-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-sky-700'
        >
          Take theirs
        </button>
        <button
          type='button'
          onClick={keepMine}
          data-row-remote-keep
          className='rounded-md border border-sky-300 px-2 py-0.5 text-[11px] font-medium hover:bg-sky-100 dark:border-sky-500/40 dark:hover:bg-sky-500/15'
        >
          Keep mine
        </button>
      </div>
    )
  }
  const sinceOpenedWho = useMemo(() => {
    if (!sinceOpened) return []
    const names = new Set<string>()
    for (const id of sinceOpened.changed) {
      const entries = Object.values(cellProvenance[id] ?? {})
      if (entries.length === 0) continue
      const newest = entries.reduce((a, b) => (String(b.at) > String(a.at) ? b : a))
      if (newest.who) names.add(newest.who)
    }
    return [...names]
  }, [sinceOpened, cellProvenance])
  // ── Row presence: soft locks + "who is editing which line" ───────────────
  // Presence hosts stamp `data-remote-editor="<name>"` (and .nvr-remote-editing)
  // on a saved row's [data-o2m-row] element while someone else has that row's
  // editor open. The DOM attribute is the contract (FieldAffordances'
  // usePresenceSoftLock reads the same thing per field): opening such a row
  // asks once — "edit anyway?" — and the since-opened strip lists the editors.
  const [rowSoftLock, setRowSoftLock] = useState<{ rowKey: string; editor: string } | null>(null)
  // (rowKey, editor) pairs the local user already said "Edit anyway" to; a
  // pair drops the moment that editor leaves the row, so a return re-asks.
  const softLockConfirmedRef = useRef<Set<string>>(new Set())
  const softLockPairKey = (rowKey: string, editor: string) => JSON.stringify([rowKey, editor])
  const [remoteRowEditors, setRemoteRowEditors] = useState<Map<string, string>>(() => new Map())
  const remoteRowEditorsSigRef = useRef('')
  const readRemoteRowEditorsRef = useRef<() => void>(() => {})
  /** The remote editor stamped on one saved row RIGHT NOW — a DOM read, never state. */
  const remoteEditorOfRow = (rowKey: string): string | null => {
    const wrap = tableWrapRef.current
    if (!wrap) return null
    const want = `${relatedCollection}:${rowKey}`
    for (const el of wrap.querySelectorAll<HTMLElement>('[data-o2m-row]')) {
      if (el.getAttribute('data-o2m-row') !== want) continue
      const who = el.getAttribute('data-remote-editor')
      return who?.trim() ? who : null
    }
    return null
  }
  // The wrapper only mounts past the loading early-return, so the observer
  // attaches once the grid's DOM exists (and re-attaches per collection).
  const gridDomReady = !colsLoading && (isNew || !rowsLoading)
  const fillHeight = useFillViewport(tableWrapRef, fillViewport, gridDomReady)
  // Filled box: header pinned at the top, + Add row bar at the bottom and the totals just
  // above it; a spacer row takes what the rows leave so the table reaches the bar.
  const fillSpacerRef = useRef<HTMLTableRowElement | null>(null)
  const fillFootRef = useRef<HTMLDivElement | null>(null)
  useFillSpacer(tableWrapRef, fillSpacerRef, fillFootRef, fillHeight != null, activeView)
  useEffect(() => {
    const wrap = tableWrapRef.current
    if (!wrap || !gridDomReady || typeof MutationObserver === 'undefined') return
    const prefix = `${relatedCollection}:`
    const read = () => {
      const next = new Map<string, string>()
      for (const el of wrap.querySelectorAll<HTMLElement>('[data-o2m-row][data-remote-editor]')) {
        const key = el.getAttribute('data-o2m-row') ?? ''
        const who = el.getAttribute('data-remote-editor')
        if (!key.startsWith(prefix) || !who?.trim()) continue
        const rowKey = key.slice(prefix.length)
        if (rowKey.startsWith('pending:')) continue
        next.set(rowKey, who)
      }
      const sig = [...next.entries()]
        .map(([k, v]) => `${k}\u0000${v}`)
        .sort()
        .join('\n')
      if (sig === remoteRowEditorsSigRef.current) return
      remoteRowEditorsSigRef.current = sig
      setRemoteRowEditors(next)
    }
    readRemoteRowEditorsRef.current = read
    read()
    // childList too: a row that mounts already stamped, or unmounts while
    // stamped, changes the answer without an attribute mutation.
    const mo = new MutationObserver(read)
    mo.observe(wrap, {
      attributes: true,
      attributeFilter: ['data-remote-editor'],
      subtree: true,
      childList: true
    })
    return () => {
      mo.disconnect()
      readRemoteRowEditorsRef.current = () => {}
    }
  }, [gridDomReady, relatedCollection])
  // A remote editor leaving a row ends the local "Edit anyway" for that pair
  // and closes a strip still waiting on it.
  useEffect(() => {
    const confirmed = softLockConfirmedRef.current
    for (const key of [...confirmed]) {
      const [rowKey, editor] = JSON.parse(key) as [string, string]
      if (remoteRowEditors.get(rowKey) !== editor) confirmed.delete(key)
    }
    if (rowSoftLock && remoteRowEditors.get(rowSoftLock.rowKey) !== rowSoftLock.editor)
      setRowSoftLock(null)
  }, [remoteRowEditors, rowSoftLock])
  // Escape = Leave it.
  useEffect(() => {
    if (!rowSoftLock || typeof window === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRowSoftLock(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [rowSoftLock])
  // "Jane is editing line 3 · Sam is editing line 7" — saved rows only, in
  // display order; the line is the row's line_number, else its position.
  const remoteEditorLines = useMemo(() => {
    if (remoteRowEditors.size === 0) return []
    const out: string[] = []
    rows.forEach((r, i) => {
      const who = remoteRowEditors.get(String(r.id))
      if (!who) return
      const ln = r.line_number
      const hasLn = typeof ln === 'number' || (typeof ln === 'string' && ln.trim() !== '')
      out.push(`${who} is editing line ${hasLn ? String(ln) : String(i + 1)}`)
    })
    return out
  }, [remoteRowEditors, rows])
  // Any write to the child collection (by anyone) refreshes the rows, debounced.
  useEffect(() => {
    if (!realtime || isNew) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = realtime.subscribeCollections([relatedCollection], () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      }, 1500)
    })
    return () => {
      unsub()
      if (timer) clearTimeout(timer)
    }
  }, [realtime, relatedCollection, manyField, parentId, isNew, qc])
  // A staged batch that just FLUSHED (parent save) or was discarded shrinks
  // staging — stamp what it covered as this tab's own writes, so the rows
  // that come back changed are not reported as someone else's.
  const prevStagedRef = useRef<{
    edits: Set<string>
    deletes: Set<string>
    pending: number
  } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: stagedSignature serialises the three staged structures read here
  useEffect(() => {
    const cur = {
      edits: new Set(pendingEdits.keys()),
      deletes: new Set(pendingDeletes),
      pending: pendingRows.length
    }
    const prev = prevStagedRef.current
    prevStagedRef.current = cur
    if (!prev) return
    for (const id of prev.edits) if (!cur.edits.has(id)) stampLocalWrite(id)
    for (const id of prev.deletes) if (!cur.deletes.has(id)) stampLocalWrite(id)
    if (cur.pending < prev.pending) localCreateAtRef.current = Date.now()
  }, [stagedSignature])

  // Fields configured for the apply values form (group_key === '__apply_values__') — only
  // the ones this person can write: a read-only or derived column (EFP's REQ ID) can't take
  // a value, so a form offering only those did nothing, and the button stays away.
  const applyValuesCols = useMemo(() => applyValueColumns(cols), [cols])

  // Fields configured for the create-with-defaults form (group_key === '__create_with_defaults__')
  // Falls back to displayCols if none configured
  const defaultsCols = useMemo(
    () =>
      cols.filter(
        (c) =>
          c.group_key === '__create_with_defaults__' &&
          !NON_DISPLAY_TYPES.has(c.type ?? '') &&
          !SENTINEL_FIELDS.has(c.field)
      ),
    [cols]
  )

  // Map field → M2O relation for display value lookup
  const m2oRelMap = useMemo(() => {
    const map = new Map<string, CMSRelation>()
    for (const c of displayCols) {
      const rel = childRelations.find(
        (r) =>
          r.many_collection === relatedCollection && r.many_field === c.field && !r.junction_field
      )
      if (rel?.one_collection) map.set(c.field, rel)
    }
    return map
  }, [displayCols, childRelations, relatedCollection])

  // ── Row limits (options.row_limits, grid-tools.ts) ──────────────────────────
  // The related rows that hold each limited line's limits, read as the person, for every row
  // on screen and the one being edited; a line Save is judged against them (the server judges
  // every write as well).
  const rowLimitsKey = JSON.stringify(tools?.limits ?? [])
  const rowLimits = useMemo<RowLimit[]>(() => JSON.parse(rowLimitsKey), [rowLimitsKey])
  const limitSources = useMemo(() => {
    const out: Array<{ from: string; collection: string; fields: string[] }> = []
    for (const lim of rowLimits) {
      const rel = childRelations.find(
        (r) =>
          r.many_collection === relatedCollection && r.many_field === lim.from && !r.junction_field
      )
      if (!rel?.one_collection) continue
      const fields = [lim.min, lim.max, lim.whole, lim.name].filter((f): f is string => !!f)
      const have = out.find((o) => o.from === lim.from)
      if (have) have.fields = [...new Set([...have.fields, ...fields])]
      else out.push({ from: lim.from, collection: rel.one_collection, fields })
    }
    return out
  }, [rowLimits, childRelations, relatedCollection])
  const limitIdsKey = limitSources
    .map((src) => {
      const ids = new Set<string>()
      for (const r of loadedRows) {
        const id = relatedIdOf(r[src.from])
        if (id) ids.add(id)
      }
      for (const r of pendingRows) {
        const id = relatedIdOf((r as Record<string, unknown>)[src.from])
        if (id) ids.add(id)
      }
      const editing = relatedIdOf(editState?.draft?.[src.from])
      if (editing) ids.add(editing)
      return `${src.from}=${[...ids].sort().join(',')}`
    })
    .join('|')
  const { data: limitRows } = useQuery<Record<string, Record<string, Record<string, unknown>>>>({
    queryKey: ['grid-row-limits', relatedCollection, limitIdsKey],
    queryFn: async () => {
      const out: Record<string, Record<string, Record<string, unknown>>> = {}
      for (const src of limitSources) {
        const ids = (limitIdsKey.split('|').find((p) => p.startsWith(`${src.from}=`)) ?? '')
          .slice(src.from.length + 1)
          .split(',')
          .filter(Boolean)
        out[src.from] = {}
        for (let i = 0; i < ids.length; i += 200) {
          const chunk = ids.slice(i, i + 200)
          const res = await client
            .request<{ data: Array<Record<string, unknown>> }>(
              get(`/items/${src.collection}`, {
                filter: JSON.stringify({ id: { _in: chunk } }),
                fields: ['id', ...src.fields].join(','),
                limit: chunk.length
              })
            )
            .catch(() => ({ data: [] as Array<Record<string, unknown>> }))
          for (const r of res.data ?? []) out[src.from][String(r.id)] = r
        }
      }
      return out
    },
    enabled: limitSources.length > 0 && /=\S/.test(limitIdsKey),
    staleTime: 60_000,
    placeholderData: (prev) => prev
  })

  // ── Stale-value sweep ───────────────────────────────────────────────────────
  // Parent cascades narrow each M2O column's valid options by the PARENT's
  // current values, but the amber "not an available option" flag only showed
  // once a row entered EDIT mode (the cell picker's own probe). Sweep every
  // row's value against the resolved cascade filter — ONE query per cascaded
  // column ({_and: [cascadeFilter, {id: {_in: distinct values}}]}) — so
  // out-of-range values highlight at a glance across the whole grid.
  // The column's own option_filter narrows the picker too (a CIFA column
  // that hides catalogue defaults, an active-only picker): the row editor's
  // combobox judged a value against cascade ∧ option_filter, so the collapsed
  // row must judge by the same filter or the flag appears only once a row is
  // opened. `$parent.<field>` tokens resolve off the parent draft; a filter
  // whose tokens are unresolved is dropped, exactly as the picker drops it.
  const fieldOptionFilters = useMemo(() => {
    const out: Record<string, Record<string, unknown>> = {}
    for (const c of displayCols) {
      const o =
        c.options && typeof c.options === 'object'
          ? (c.options as Record<string, unknown>)
          : typeof c.options === 'string'
            ? (() => {
                try {
                  return JSON.parse(c.options as string) as Record<string, unknown>
                } catch {
                  return null
                }
              })()
            : null
      const raw = o?.option_filter
      if (!raw || typeof raw !== 'object') continue
      const resolved = resolveOptionFilterTokens(
        raw as Record<string, unknown>,
        parentDraftCtx?.draft,
        parentDraftCtx?.draft?.id != null ? String(parentDraftCtx.draft.id) : ''
      )
      if (resolved) out[c.field] = resolved
    }
    return out
  }, [displayCols, parentDraftCtx?.draft])
  const staleSweepInput = useMemo(() => {
    const entries: Array<{
      field: string
      target: string
      filter: Record<string, unknown>
      ids: string[]
    }> = []
    const fields = new Set([
      ...Object.keys(fieldCascadeFilters),
      ...Object.keys(fieldOptionFilters)
    ])
    for (const field of fields) {
      const rel = m2oRelMap.get(field)
      if (!rel?.one_collection) continue
      const parts = [fieldCascadeFilters[field], fieldOptionFilters[field]].filter(
        (f): f is Record<string, unknown> => !!f
      )
      const filter = parts.length === 1 ? parts[0] : { _and: parts }
      const ids = [
        ...new Set(
          [...rows, ...pendingRows]
            .map((r) => r[field])
            .filter((v) => v != null && v !== '')
            .map(String)
        )
      ].sort()
      if (ids.length) entries.push({ field, target: rel.one_collection, filter, ids })
    }
    return entries
  }, [fieldCascadeFilters, fieldOptionFilters, m2oRelMap, rows, pendingRows])
  const staleSweepResults = useQueries({
    queries: staleSweepInput.map((e) => ({
      queryKey: [
        'cascade-stale-sweep',
        relatedCollection,
        e.field,
        JSON.stringify(e.filter),
        e.ids.join(',')
      ],
      queryFn: () =>
        client
          .request<{ data: Array<{ id: unknown }> }>(
            get(`/items/${e.target}`, {
              filter: JSON.stringify({ _and: [e.filter, { id: { _in: e.ids } }] }),
              fields: 'id',
              limit: e.ids.length
            })
          )
          .then((r) => new Set((r.data ?? []).map((x) => String(x.id)))),
      staleTime: 30_000
    }))
  })
  const staleCellValues = useMemo(() => {
    const map = new Map<string, Set<string>>()
    staleSweepInput.forEach((e, i) => {
      const available = staleSweepResults[i]?.data
      if (!available) return // still loading / errored — no flags
      // A pinned default (the project's generic item) is offered outside the
      // filter on purpose — the picker never flags it, so neither does the row.
      const pinned = new Set<string>()
      if (pinnedConfigByField.has(e.field)) {
        for (const r of [...rows, ...pendingRows]) {
          const pin = pinnedOptionFor(e.field, r)
          if (pin?.id != null) pinned.add(String(pin.id))
        }
      }
      const bad = e.ids.filter((id) => !available.has(id) && !pinned.has(id))
      if (bad.length) map.set(e.field, new Set(bad))
    })
    return map
    // pinnedOptionFor is a stable closure over pinnedParentRows + parent draft
    // biome-ignore lint/correctness/useExhaustiveDependencies: pinnedOptionFor reads pinnedParentRows + the parent draft, both listed
  }, [
    staleSweepInput,
    staleSweepResults,
    pinnedConfigByField,
    pinnedParentRows,
    parentDraftCtx?.draft,
    rows,
    pendingRows
  ])

  // ── Cascade swap ───────────────────────────────────────────────────────────
  // A parent field the USER changed this session (dirtyFields — a record that
  // LOADED with a stale value only gets the amber flag) orphaned some rows'
  // values: re-point each to the target row that keeps the old value's `keep`
  // columns and takes `replace` from the parent's defaults, then run the row
  // rules as if the user had picked it. Each (field, value, filter) is
  // attempted once — a value with no matching option stays flagged.
  const swapDoneRef = useRef(new Set<string>())
  const swapBusyRef = useRef(false)
  type SwapJob = {
    rule: CascadeRule
    cfg: CascadeSwapConfig
    target: string
    filter: Record<string, unknown>
    filterKey: string
    ids: string[]
    replaceValues: Record<string, unknown>
  }
  /** The swap jobs for every cascade with `on_unavailable` whose child has
   *  values no longer offered. `onlyParents` limits it to parents the user
   *  changed (the live swap); the re-run takes every cascade. `noDefault`
   *  lists the rules with stale values but no default on the parent. */
  function collectSwapJobs(onlyParents: Set<string> | null): {
    jobs: SwapJob[]
    noDefault: Array<{ rule: CascadeRule; cfg: CascadeSwapConfig; ids: string[] }>
  } {
    const jobs: SwapJob[] = []
    const noDefault: Array<{ rule: CascadeRule; cfg: CascadeSwapConfig; ids: string[] }> = []
    for (const rule of cascadeRules) {
      const cfg = rule.on_unavailable
      if (!cfg?.replace) continue
      if (onlyParents && !onlyParents.has(rule.parent_field)) continue
      const stale = staleCellValues.get(rule.child_field)
      const filter = fieldCascadeFilters[rule.child_field]
      const rel = m2oRelMap.get(rule.child_field)
      if (!stale?.size || !filter || !rel?.one_collection) continue
      const replaceValues: Record<string, unknown> = {}
      let resolved = true
      for (const [col, list] of Object.entries(cfg.replace)) {
        const v = Array.isArray(list) ? resolveParentDefault(list, {}) : null
        if (!v) {
          resolved = false
          break
        }
        replaceValues[col] = v.id
      }
      if (!resolved) {
        noDefault.push({ rule, cfg, ids: [...stale] })
        continue
      }
      jobs.push({
        rule,
        cfg,
        target: rel.one_collection,
        filter,
        filterKey: JSON.stringify(filter),
        ids: [...stale],
        replaceValues
      })
    }
    return { jobs, noDefault }
  }
  /** old value → replacement for one job: the target row that keeps the old
   *  value's `keep` columns and takes `replace` from the parent's defaults. */
  async function resolveSwapReplacements(
    job: SwapJob
  ): Promise<{ map: Map<string, unknown>; unresolved: number }> {
    const map = new Map<string, unknown>()
    let unresolved = 0
    if (!client) return { map, unresolved: job.ids.length }
    const keep = (job.cfg.keep ?? []).filter((k) => typeof k === 'string' && k)
    const current = await client
      .request<{ data: Array<Record<string, unknown>> }>(
        get(`/items/${job.target}`, {
          filter: JSON.stringify({ id: { _in: job.ids } }),
          fields: ['id', ...keep].join(','),
          limit: job.ids.length
        })
      )
      .then((r) => r.data ?? [])
      .catch(() => [] as Array<Record<string, unknown>>)
    for (const old of current) {
      const clauses: Record<string, unknown>[] = [
        job.filter,
        ...Object.entries(job.replaceValues).map(([c, v]) => ({ [c]: { _eq: v } })),
        ...keep.map((k) =>
          old[k] == null || old[k] === '' ? { [k]: { _null: true } } : { [k]: { _eq: old[k] } }
        )
      ]
      const found = await client
        .request<{ data: Array<{ id: unknown }> }>(
          get(`/items/${job.target}`, {
            filter: JSON.stringify({ _and: clauses }),
            fields: 'id',
            limit: 1,
            sort: 'id'
          })
        )
        .then((r) => r.data?.[0]?.id ?? null)
        .catch(() => null)
      if (found == null) unresolved++
      else map.set(String(old.id), found)
    }
    return { map, unresolved }
  }
  useEffect(() => {
    if (readOnly || !client || swapBusyRef.current) return
    const dirty = parentDraftCtx?.dirtyFields
    if (!dirty || dirty.size === 0) return
    type Job = SwapJob
    const jobs: Job[] = []
    for (const rule of cascadeRules) {
      const cfg = rule.on_unavailable
      if (!cfg?.replace || !dirty.has(rule.parent_field)) continue
      const stale = staleCellValues.get(rule.child_field)
      const filter = fieldCascadeFilters[rule.child_field]
      const rel = m2oRelMap.get(rule.child_field)
      if (!stale?.size || !filter || !rel?.one_collection) continue
      const filterKey = JSON.stringify(filter)
      const ids = [...stale].filter(
        (id) => !swapDoneRef.current.has(`${rule.child_field}|${id}|${filterKey}`)
      )
      if (!ids.length) continue
      const replaceValues: Record<string, unknown> = {}
      let resolved = true
      for (const [col, list] of Object.entries(cfg.replace)) {
        const v = Array.isArray(list) ? resolveParentDefault(list, {}) : null
        if (!v) {
          resolved = false
          break
        }
        replaceValues[col] = v.id
      }
      // No default on this parent (or its record still loading): leave the
      // rows flagged and try again when the parent rows land. Once the parent
      // rows HAVE landed and still yield nothing, say so once — a parent whose
      // only default is gated on a condition the record fails looks exactly
      // like a broken swap otherwise (reported 2026-09-11).
      if (!resolved) {
        const parentsLanded = Object.values(cfg.replace)
          .flat()
          .every((c) => {
            const pid = parentDraftCtx?.draft?.[c.parent_field]
            return (
              pid == null ||
              pid === '' ||
              pinnedParentRows.has(`${c.parent_collection}|${String(pid)}`)
            )
          })
        const hintKey = `hint|${rule.child_field}|${filterKey}`
        if (parentsLanded && !swapDoneRef.current.has(hintKey)) {
          swapDoneRef.current.add(hintKey)
          const parentLabel =
            parentDraftCtx?.fieldLabels?.[rule.parent_field] ?? titleCase(rule.parent_field)
          toast.message(
            `${cfg.label ?? 'Value'} on ${ids.length} ${ids.length === 1 ? 'line is' : 'lines are'} not available for this ${parentLabel} — no default ${(cfg.label ?? 'value').toLowerCase()} is set on it (or its type), so nothing was switched`
          )
        }
        continue
      }
      jobs.push({ rule, cfg, target: rel.one_collection, filter, filterKey, ids, replaceValues })
    }
    if (!jobs.length) return
    swapBusyRef.current = true
    void (async () => {
      let swapped = 0
      let unresolved = 0
      let failed = 0
      let conflicted = 0
      for (const job of jobs) {
        for (const id of job.ids)
          swapDoneRef.current.add(`${job.rule.child_field}|${id}|${job.filterKey}`)
        const field = job.rule.child_field
        const resolved = await resolveSwapReplacements(job)
        unresolved += resolved.unresolved
        const replacementByOld = resolved.map
        if (replacementByOld.size === 0) continue
        const parentCtx = buildParentCtx()
        const derive = async (base: Record<string, unknown>) => {
          const next: Record<string, unknown> = {
            ...base,
            [field]: replacementByOld.get(String(base[field]))
          }
          let changes: Record<string, unknown> = { [field]: next[field] }
          if (rowRules && rowRules.length > 0) {
            // Values the rules had derived for the OLD state (equal to the
            // from-scratch probe) are AUTO, not the user's — blank them so
            // only-if-empty rules (e.g. a type or item seed) re-derive for
            // the new value instead of keeping the old answer and reading as
            // "overridden" afterwards. A hand-picked value (≠ probe) stays.
            const probe = await client
              .request<{
                expected?: Record<string, unknown>
                provenance?: Record<string, RuleProvenance>
              }>(
                post('/field-rules/evaluate', {
                  collection: relatedCollection,
                  data: base,
                  locks_only: true,
                  probe: true,
                  parent_context: parentCtx,
                  row_rules: rowRules
                })
              )
              .catch(() => null)
            const autoFields = autoTargetsFor(field, base, probe?.expected)
            for (const k of autoFields) next[k] = null
            const res = await client
              .request<{ updates?: Record<string, unknown> }>(
                post('/field-rules/evaluate', {
                  collection: relatedCollection,
                  data: next,
                  changed_field: field,
                  parent_context: parentCtx,
                  row_rules: rowRules
                })
              )
              .catch(() => null)
            if (res?.updates) changes = { ...changes, ...res.updates }
            // An auto field the rules no longer derive is empty now, the same
            // answer a from-scratch re-run gives — never the old value.
            for (const k of autoFields) if (!(k in changes)) changes[k] = null
          }
          return changes
        }
        const pendingHits = pendingRows
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r[field] != null && replacementByOld.has(String(r[field])))
        for (const { r, i } of pendingHits) {
          const changes = await derive(r)
          staging?.updateRow(relatedCollection, manyField, i, { ...r, ...changes })
          swapped++
        }
        const savedHits = rows.filter((r) => {
          const id = String(r.id)
          if (pendingDeletes.has(id)) return false
          const v = pendingEdits.get(id)?.[field] ?? r[field]
          return v != null && replacementByOld.has(String(v))
        })
        for (const r of savedHits) {
          const id = String(r.id)
          const changes = await derive({ ...r, ...(pendingEdits.get(id) ?? {}) })
          if ((isPendingMode || isNew) && staging) {
            staging.queueEdit(relatedCollection, manyField, id, { ...changes, ...stagedBase(id) })
          } else {
            const ok = await writeRowRef
              .current(`/items/${relatedCollection}/${id}`, id, changes)
              .then((written) => (written ? 'ok' : 'conflict'))
              .catch(() => 'failed' as const)
            if (ok === 'conflict') {
              conflicted++
              continue
            }
            if (ok !== 'ok') {
              failed++
              continue
            }
          }
          swapped++
          if (editStateRef.current?.rowId === id)
            setEditState((st) =>
              st && st.rowId === id
                ? { ...st, draft: applyComputedFields({ ...st.draft, ...changes }) }
                : st
            )
        }
        if (savedHits.length && !((isPendingMode || isNew) && staging))
          await qc.invalidateQueries({
            queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
          })
      }
      const label = jobs[0]?.cfg.label ?? 'Value'
      const parentLabel =
        parentDraftCtx?.fieldLabels?.[jobs[0]?.rule.parent_field ?? ''] ??
        titleCase(jobs[0]?.rule.parent_field ?? 'parent')
      if (swapped)
        toast.message(
          `${label} switched to the default on ${swapped} ${swapped === 1 ? 'line' : 'lines'} — the previous one is not available for this ${parentLabel}${
            (isPendingMode || isNew) && staging ? ' (saved with the record)' : ''
          }`
        )
      if (unresolved || failed)
        toast.warning(
          `${unresolved + failed} ${unresolved + failed === 1 ? 'line' : 'lines'} could not be switched — no matching default option${failed ? ' / save failed' : ''}`
        )
      // Lines someone else changed meanwhile: the chooser, nothing overwritten.
      if (conflicted) flushConflicts()
    })().finally(() => {
      swapBusyRef.current = false
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staleCellValues, fieldCascadeFilters, parentDraftCtx?.dirtyFields, pinnedParentRows])

  // Collect unique FK ids per one_collection from all rows (incl. pending edits + addendum rows)
  const m2oLookupIds = useMemo(() => {
    const result = new Map<string, string[]>()
    const allRows = [...rows, ...pendingRows]
    const pendingEditRows = [...pendingEdits.values()]
    const addendumRows = addendumO2MEntries.flatMap((e) => e.rows)
    // The open line editor's draft too: a NEW line's auto-filled relation
    // fields (Oracle Cat., Exp. Type) showed their raw ids ("3", "1") until
    // the line was saved (army8 b01).
    if (editState?.draft) addendumRows.push(editState.draft)
    for (const [field, rel] of m2oRelMap) {
      // No label read for a file column (see summaryM2oLookupIds).
      if (!rel.one_collection || isFileCollection(rel.one_collection)) continue
      const rowIds = allRows
        .map((r) => r[field])
        .filter((v) => v != null)
        .map(String)
      const editIds = pendingEditRows
        .map((r) => r[field])
        .filter((v) => v != null)
        .map(String)
      const addIds = addendumRows
        .map((r) => r[field])
        .filter((v) => v != null)
        .map(String)
      const ids = [...new Set([...rowIds, ...editIds, ...addIds])].sort()
      if (ids.length) result.set(rel.one_collection, ids)
    }
    return result
  }, [rows, pendingRows, pendingEdits, m2oRelMap, addendumO2MEntries, editState?.draft])

  // For relation-grouped fields, track which collection needs group/option expansion
  const m2oGroupedConfig = useMemo(() => {
    const map = new Map<string, { groupField: string; optionField: string }>()
    for (const c of displayCols) {
      const rel = m2oRelMap.get(c.field)
      if (!rel?.one_collection) continue
      if (c.interface === 'relation-grouped') {
        const opts = parseJson<{ group_field?: string; option_field?: string }>(c.options)
        if (opts?.group_field && opts?.option_field) {
          map.set(rel.one_collection, {
            groupField: opts.group_field,
            optionField: opts.option_field
          })
        }
      }
    }
    return map
  }, [displayCols, m2oRelMap])

  const m2oQueryKey = useMemo(
    () => ['m2o-display', relatedCollection, ...Array.from(m2oLookupIds.entries()).flat(2)],
    [relatedCollection, m2oLookupIds]
  )

  // Batch-fetch display values: { oneCollection: { id: displayString } }
  const { data: m2oDisplays = {}, isFetching: m2oFetching } = useQuery<
    Record<string, Record<string, string>>
  >({
    queryKey: m2oQueryKey,
    queryFn: async () => {
      const result: Record<string, Record<string, string>> = {}
      // Fetch all collection metas first so we know which fields to expand
      // Collection meta is shared across every grid/picker on the page and
      // changes rarely — served from the query cache when warm, so the label
      // fetch is ONE round trip per collection instead of two.
      const colMetas = await Promise.all(
        [...m2oLookupIds.keys()].map((oneCollection) =>
          qc
            .fetchQuery({
              queryKey: ['collection-display-meta', oneCollection],
              queryFn: () =>
                client
                  .request<{ data: { display_template?: string | null } }>(
                    get(`/collections/${oneCollection}`)
                  )
                  .then((r) => r.data),
              staleTime: 10 * 60_000
            })
            .then((meta) => ({ collection: oneCollection, meta }))
        )
      )
      await Promise.all(
        colMetas.map(async ({ collection: oneCollection, meta: colMeta }) => {
          const ids = m2oLookupIds.get(oneCollection)!
          const grouped = m2oGroupedConfig.get(oneCollection)
          let fieldsParam: string | undefined
          if (grouped) {
            fieldsParam = `id,${grouped.groupField}.*,${grouped.optionField}.*`
          } else {
            const tmpl = colMeta?.display_template ?? undefined
            const tmplFields = tmpl ? [...tmpl.matchAll(/\{\{([\w.]+)\}\}/g)].map((m) => m[1]) : []
            // Explicit fields only needed when the template traverses a relation; must
            // include the template's PLAIN columns too or they render empty.
            fieldsParam = tmplFields.some((f) => f.includes('.'))
              ? ['id', ...tmplFields].join(',')
              : undefined
          }
          const data = await client
            .request<{ data: Record<string, unknown>[] }>(
              get(`/items/${oneCollection}`, {
                filter: JSON.stringify({ id: { _in: ids } }),
                limit: ids.length,
                ...(fieldsParam ? { fields: fieldsParam } : {}),
                // #2444 — display labels: may come from the server's label row cache.
                labels: 1
              })
            )
            .then((r) => r.data ?? [])
          result[oneCollection] = {}
          for (const item of data) {
            if (grouped) {
              const gSub = item[grouped.groupField] as Record<string, unknown> | null
              const oSub = item[grouped.optionField] as Record<string, unknown> | null
              const gLabel = gSub ? applyDisplayTemplate(null, gSub) : null
              const oLabel = oSub ? applyDisplayTemplate(null, oSub) : null
              result[oneCollection][String(item.id)] =
                [gLabel, oLabel].filter(Boolean).join(' — ') || String(item.id)
            } else {
              const tmpl = colMeta?.display_template ?? undefined
              result[oneCollection][String(item.id)] = applyDisplayTemplate(tmpl, item)
            }
          }
        })
      )
      return result
    },
    enabled: m2oLookupIds.size > 0,
    // A new id joining the set (a line editor auto-fill) keeps the labels
    // already known on screen while the new one loads.
    placeholderData: (prev) => prev,
    staleTime: 60_000
  })

  // Row ↔ related-record matching (options.row_match_panel): resolved once
  // for every saved row so the grid can show a per-row dot and the editor the
  // full reason; no-op when the option is absent.
  const stagedRowsForMatch = useMemo(
    () =>
      rowMatchPanel?.unmatched_banner
        ? pendingRows.map((r) => applyComputedFields({ ...r }))
        : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rowMatchPanel?.unmatched_banner, pendingRows]
  )
  const rowMatches = useRowMatches({
    config: rowMatchPanel,
    rows,
    stagedRows: stagedRowsForMatch,
    relatedCollection,
    childRelations,
    parentDraft: parentDraftCtx?.draft,
    m2oRelMap,
    m2oDisplays,
    client
  })

  async function rerunRules(dryRun: boolean) {
    if (!client || !rowRules?.length) return
    if (isNew && pendingRows.length === 0) return
    setRerunBusy(dryRun ? 'preview' : 'apply')
    // A staged grid (save_mode 'pending') never writes on its own: the
    // re-derived values are QUEUED as row edits and land with the record's
    // Save, so they show as "Edited" first and can still be cancelled.
    const stageIt = isPendingMode && !!staging
    // Unsaved rows (new record, staged additions) ride along under a client
    // key; the server plans them but never writes them — their patches are
    // staged here. Staged edits on saved rows overlay the DB values so the
    // plan judges what the grid shows.
    const pendingPayload = pendingRows.map((r, i) => ({ ...r, id: `pending:${i}` }))
    const savedOverrides: Record<string, Record<string, unknown>> = {}
    if (staging) {
      for (const [id, patch] of staging.getPendingEdits(relatedCollection, manyField)) {
        savedOverrides[String(id)] = patch
      }
    }
    try {
      // Re-derive everything also re-points a value no longer offered under
      // the parent (a line's Category after the Project / Project Type
      // changed) to the parent's default — the same swap the form runs when
      // someone changes the parent live. Sent as forced patches: the server
      // plans every rule off the new value and writes it with them.
      const forcedPatches: Record<string, Record<string, unknown>> = {}
      const swapNotes: string[] = []
      if (rerunMode === 'all') {
        const parentLabelOf = (f: string) => parentDraftCtx?.fieldLabels?.[f] ?? titleCase(f)
        const { jobs, noDefault } = collectSwapJobs(null)
        for (const job of jobs) {
          const field = job.rule.child_field
          const { map, unresolved } = await resolveSwapReplacements(job)
          let hit = 0
          const visit = (key: string, value: unknown) => {
            if (value == null || !map.has(String(value))) return
            forcedPatches[key] = { ...(forcedPatches[key] ?? {}), [field]: map.get(String(value)) }
            hit++
          }
          for (const r of rows) {
            const id = String(r.id)
            if (pendingDeletes.has(id)) continue
            visit(id, savedOverrides[id]?.[field] ?? pendingEdits.get(id)?.[field] ?? r[field])
          }
          for (const [i, r] of pendingRows.entries()) visit(`pending:${i}`, r[field])
          const label =
            job.cfg.label ?? cols.find((c) => c.field === field)?.label ?? titleCase(field)
          if (hit)
            swapNotes.push(
              `${label} on ${hit} ${hit === 1 ? 'line' : 'lines'} switches to the default — the current one is not available for this ${parentLabelOf(job.rule.parent_field)}.`
            )
          if (unresolved)
            swapNotes.push(
              `${unresolved} ${label.toLowerCase()} ${unresolved === 1 ? 'value has' : 'values have'} no matching default option and stay as they are.`
            )
        }
        for (const nd of noDefault) {
          const label =
            nd.cfg.label ??
            cols.find((c) => c.field === nd.rule.child_field)?.label ??
            titleCase(nd.rule.child_field)
          swapNotes.push(
            `${label} is not available for this ${parentLabelOf(nd.rule.parent_field)} on some lines, but no default ${label.toLowerCase()} is set on it (or its type) — those lines stay as they are.`
          )
        }
      }
      const forcedBody = Object.keys(forcedPatches).length ? { forced_patches: forcedPatches } : {}
      const res = await client.request<{
        data: {
          rows: number
          fields: Record<string, number>
          changes: Array<{ id: string; patch: Record<string, unknown> }>
          applied: number
          failed: Array<{ id: string; error: string }>
          truncated?: boolean
        }
      }>(
        post('/field-rules/apply', {
          collection: relatedCollection,
          fk_field: manyField,
          ...(isNew ? {} : { parent_id: parentId }),
          parent_context: buildParentCtx(),
          parent_collection: parentCollection,
          row_rules: rowRules,
          mode: rerunMode,
          dry_run: dryRun || stageIt || pendingPayload.length > 0,
          all_changes: stageIt || pendingPayload.length > 0,
          rows: pendingPayload,
          saved_overrides: savedOverrides,
          ...forcedBody
        })
      )
      const d = res.data
      if (dryRun) {
        setRerunPreview({
          rows: d.rows,
          fields: d.fields,
          changes: d.changes,
          truncated: d.truncated,
          notes: swapNotes
        })
        return
      }
      // Unsaved rows: write the patches back into staging in place.
      const pendingChanges = d.changes.filter((c) => String(c.id).startsWith('pending:'))
      const savedChanges = d.changes.filter((c) => !String(c.id).startsWith('pending:'))
      if (staging) {
        for (const c of pendingChanges) {
          const idx = Number(String(c.id).slice('pending:'.length))
          const cur = pendingRows[idx]
          if (!Number.isFinite(idx) || !cur) continue
          staging.updateRow(relatedCollection, manyField, idx, { ...cur, ...c.patch })
        }
      }
      if (stageIt || (isNew && staging)) {
        for (const c of savedChanges) {
          if (pendingDeletes.has(String(c.id))) continue
          staging!.queueEdit(relatedCollection, manyField, String(c.id), c.patch)
        }
        const n = pendingChanges.length + savedChanges.length
        toast.success(`Rules staged on ${n} ${n === 1 ? 'line' : 'lines'} — saved with the record`)
        setRerunPreview(null)
        setRerunOpen(false)
        return
      }
      if (pendingChanges.length > 0 && savedChanges.length === 0) {
        toast.success(
          `Rules applied to ${pendingChanges.length} pending ${pendingChanges.length === 1 ? 'line' : 'lines'}`
        )
        setRerunPreview(null)
        setRerunOpen(false)
        return
      }
      // Immediate-mode grids with BOTH saved and pending rows: the pending
      // ones were staged above; the saved ones still need the real run.
      if (pendingChanges.length > 0) {
        const res2 = await client.request<{
          data: { applied: number; failed: Array<{ id: string; error: string }> }
        }>(
          post('/field-rules/apply', {
            collection: relatedCollection,
            fk_field: manyField,
            parent_id: parentId,
            parent_context: buildParentCtx(),
            parent_collection: parentCollection,
            row_rules: rowRules,
            mode: rerunMode,
            dry_run: false,
            saved_overrides: savedOverrides,
            ...forcedBody
          })
        )
        d.applied = res2.data.applied + pendingChanges.length
        d.failed = res2.data.failed
      }
      for (const c of savedChanges) stampLocalWrite(String(c.id))
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      qc.invalidateQueries({
        queryKey: ['o2m-field-snapshots', relatedCollection, manyField, parentId]
      })
      if (d.failed.length) {
        toast.error(
          `Rules applied to ${d.applied} ${d.applied === 1 ? 'line' : 'lines'} — ${d.failed.length} failed: ${d.failed
            .slice(0, 3)
            .map((f) => `${lineLabelOf(rows, String(f.id), rowOrderField)}: ${f.error}`)
            .join('; ')}`
        )
      } else {
        toast.success(`Rules applied to ${d.applied} ${d.applied === 1 ? 'line' : 'lines'}`)
      }
      setRerunPreview(null)
      setRerunOpen(false)
    } catch (err) {
      toast.error(`Re-run rules failed: ${userErrorMessage(err, 'unknown error')}`)
    } finally {
      setRerunBusy(null)
    }
  }

  function buildParentCtx(): Record<string, unknown> {
    const parentCtx: Record<string, unknown> = {}
    if (parentDraftCtx?.draft) {
      if (parentContextFields?.length) {
        for (const f of parentContextFields) parentCtx[f] = parentDraftCtx.draft[f] ?? null
      }
      for (const rule of rowRules ?? []) {
        const tf = (rule as { trigger_field?: unknown }).trigger_field
        if (typeof tf === 'string' && tf.startsWith('$parent.')) {
          const key = tf.slice(8)
          if (!(key in parentCtx)) parentCtx[key] = parentDraftCtx.draft[key] ?? null
        }
      }
    }
    return parentCtx
  }

  /** On row-editor open: ask the server which fields the layout's lock rules
   *  make read-only right now (lock rules only — no value changes) AND what
   *  every rule target would be if derived from scratch (`expected`, for the
   *  auto/overridden chips). One request, no writes to the draft. */
  function refreshRuleState(rowId: string, draft: Record<string, unknown>) {
    if (!client || !rowRules || rowRules.length === 0) return
    client
      .request<{
        locks?: string[]
        lock_reasons?: Record<string, LockReason>
        expected?: Record<string, unknown>
        provenance?: Record<string, RuleProvenance>
      }>(
        post('/field-rules/evaluate', {
          collection: relatedCollection,
          data: draft,
          locks_only: true,
          probe: true,
          parent_context: buildParentCtx(),
          parent_collection: parentCollection,
          row_rules: rowRules
        })
      )
      .then((res) => {
        setEditState((s) =>
          s && s.rowId === rowId
            ? {
                ...s,
                locks: res.locks ?? [],
                lockReasons: res.lock_reasons ?? s.lockReasons,
                locksPending: false,
                expected: res.expected ?? s.expected,
                provenance: res.provenance ?? s.provenance
              }
            : s
        )
      })
      .catch(() => {
        setEditState((s) => (s && s.rowId === rowId ? { ...s, locksPending: false } : s))
      })
  }

  // Mid-air for lines (a10-3): the revision a row's editor opened on. The
  // row's save carries it (`_base_revision` on an immediate PATCH; handed to
  // the form's staging as `__base_revision`, which the form sends on the
  // record Save), so the server refuses a write over someone else's newer
  // save of the same field (409) instead of silently overwriting it.
  const editorBaseRef = useRef<Map<string, Promise<number | null>>>(new Map())
  function noteEditorBase(id: string) {
    if (isNew || id === 'new' || id.startsWith('pending:')) return
    // An already staged row keeps the base it was first staged on (the form).
    if (isPendingMode && pendingEdits.has(id)) {
      editorBaseRef.current.delete(id)
      return
    }
    // The base of the row AS THE GRID SHOWS IT (M1): taken from the read
    // that brought this row, not at open — someone else's save between the
    // read and the open must not become the base. Unknown = fetched now.
    editorBaseRef.current.set(id, rowBases.baseOf(id))
  }
  /** The editor-open base for a row, settled (null when unknown). */
  const editorBaseOf = async (id: string): Promise<number | null> =>
    (await editorBaseRef.current.get(id)) ?? null

  function startEdit(row: Record<string, unknown>) {
    if (readOnly) return
    const id = String(row.id)
    if (editState?.rowId === id) return
    // Someone else is editing this line (line locks): it stays read-only here.
    if (lineLocks.view(id).readOnly) return
    // Row soft lock: someone else has this line's editor open right now —
    // ask before opening ours, once per (row, editor) presence.
    readRemoteRowEditorsRef.current()
    const remoteEditor = remoteEditorOfRow(id)
    if (remoteEditor && !softLockConfirmedRef.current.has(softLockPairKey(id, remoteEditor))) {
      setRowSoftLock({ rowKey: id, editor: remoteEditor })
      return
    }
    if (rowSoftLock) setRowSoftLock(null)
    const draft = applyComputedFields({ ...row })
    // #16 — remember what the row held when its editor opened, so a write by
    // someone else while it is open shows up as a per-field ghost. The STORED
    // row, never the row with this tab's staged edit over it (army6 H4): a
    // staged 10,000,000,000 against the saved 3 read as "Changed by others
    // … 10000000000 → 3" with the person's own stored value as "theirs".
    const storedRow = rawRows.find((r) => String(r.id) === id) ?? row
    editBaseRef.current = { rowId: id, snap: snapshotRow(storedRow) }
    noteEditorBase(id)
    setEditState({ rowId: id, draft, locksPending: lockTargets.size > 0 })
    refreshRuleState(id, draft)
  }

  // A header chip (or anything else) can ask this grid to open one row:
  // window event 'nvr:grid-open-row' {collection, field, rowId}. The row
  // opens in its editor and scrolls into view; a rowId the grid doesn't
  // hold (filtered out, deleted) is ignored.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<{ collection?: string; field?: string; rowId?: string }>).detail
      if (!d || d.collection !== relatedCollection || d.field !== manyField || !d.rowId) return
      const row = rows.find((r) => String(r.id) === String(d.rowId))
      if (!row) return
      startEdit(row)
      window.setTimeout(() => {
        const el = document.querySelector<HTMLElement>(
          `[data-o2m-row="${relatedCollection}:${String(d.rowId)}"]`
        )
        if (!el) return
        el.scrollIntoView({ block: 'center', behavior: 'smooth' })
        el.classList.add('nvr-row-flash')
        window.setTimeout(() => el.classList.remove('nvr-row-flash'), 2500)
      }, 120)
    }
    window.addEventListener('nvr:grid-open-row', onOpen)
    return () => window.removeEventListener('nvr:grid-open-row', onOpen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relatedCollection, manyField, rows])

  function startPendingEdit(row: Record<string, unknown>, ri: number) {
    if (readOnly) return
    const rowId = `pending:${ri}`
    if (editState?.rowId === rowId) return
    if (rowSoftLock) setRowSoftLock(null)
    const draft = applyComputedFields({ ...row })
    setEditState({ rowId, draft, locksPending: lockTargets.size > 0 })
    refreshRuleState(rowId, draft)
  }

  /** "Locked — Category is Labor": the trigger that locked a field on this
   *  row, with the trigger field labelled and an M2O value shown by label. */
  function lockReasonText(field: string): string {
    const r = editStateRef.current?.lockReasons?.[field]
    if (!r) return 'Set automatically for this row'
    if (r.reason) return `Locked — ${r.reason}`
    const col = r.field ? cols.find((c) => c.field === r.field) : undefined
    const triggerLabel = col?.label || (r.field ? titleCase(r.field) : 'a rule')
    // The lock fired for THIS row, so the row's own trigger value (shown by
    // label) explains it better than the rule's raw comparison value.
    const rowVal = r.field ? editStateRef.current?.draft[r.field] : undefined
    const rel = r.field ? m2oRelMap.get(r.field) : undefined
    const shown =
      rowVal == null || rowVal === ''
        ? null
        : rel?.one_collection
          ? (m2oDisplays[rel.one_collection]?.[String(rowVal)] ?? String(rowVal))
          : String(rowVal)
    if (shown) return `Locked — ${triggerLabel} is ${shown}`
    const opWord =
      r.op === 'neq'
        ? 'is not'
        : r.op === 'null'
          ? 'is empty'
          : r.op === 'nnull'
            ? 'is set'
            : r.op === 'in'
              ? 'is one of'
              : r.op === 'contains'
                ? 'contains'
                : 'is'
    return `Locked — ${triggerLabel} ${opWord}${r.op === 'null' || r.op === 'nnull' ? '' : ` ${r.value ?? ''}`}`
  }

  /** Provenance of a rule-target value in the open editor: 'auto' when it
   *  equals what the rules would derive, 'overridden' when the user (or an
   *  import) holds a different non-empty value, null when not a rule target
   *  or empty. */
  function ruleProvenance(field: string): 'auto' | 'overridden' | null {
    const exp = editState?.expected
    if (!exp || !(field in exp)) return null
    const cur = editState?.draft[field]
    const curEmpty = cur === null || cur === undefined || cur === ''
    if (curEmpty) return null
    const want = exp[field]
    const wantEmpty = want === null || want === undefined || want === ''
    // The rules would derive NOTHING here (e.g. the price rule only fires
    // for labor lines) — the user's value is just a value, not an override.
    if (wantEmpty) return null
    return String(cur) === String(want) ? 'auto' : 'overridden'
  }

  /** Re-derive ONE field from its rules (the target is treated as empty so
   *  only-if-empty rules fire) and write the answer — the undo for a manual
   *  override. Goes through the same sequence guard as live edits. */
  function resetToAuto(field: string) {
    const cur = editStateRef.current
    if (!cur || !client || !rowRules || rowRules.length === 0) return
    const rowId = cur.rowId
    if (draftKeySeqRef.current.rowId !== rowId) draftKeySeqRef.current = { rowId, seqs: new Map() }
    const seq = ++ruleEvalSeqRef.current
    draftKeySeqRef.current.seqs.set(field, seq)
    client
      .request<{
        updates: Record<string, unknown>
        locks?: string[]
        expected?: Record<string, unknown>
        provenance?: Record<string, RuleProvenance>
      }>(
        post('/field-rules/evaluate', {
          collection: relatedCollection,
          data: cur.draft,
          target_fields: [field],
          probe: true,
          parent_context: buildParentCtx(),
          parent_collection: parentCollection,
          row_rules: rowRules
        })
      )
      .then((res) =>
        applyEvalResponse(rowId, seq, { ...res, updates: { [field]: null, ...res.updates } })
      )
      .catch(() => {})
  }

  /** Merge an evaluate response into the open editor, honoring the stale-
   *  response guard: a key touched since `seq` (by the user, or by a newer
   *  response) keeps the later write. */
  /** Rule targets whose current value is AUTO — equal to what the rules derive
   *  from scratch (`expected`) — among the rules `changedKey` triggers. Blank
   *  these before a rule pass so only-if-empty rules re-derive them for the
   *  new trigger value; a hand-picked value (≠ expected) is never listed and
   *  keeps the 2026-09-08 protection. Rules the change doesn't trigger are
   *  left alone — a quantity edit must not blank an auto-derived type. */
  function autoTargetsFor(
    changedKey: string,
    draft: Record<string, unknown>,
    expected: Record<string, unknown> | undefined
  ): string[] {
    if (!expected || !rowRules?.length) return []
    const triggered = new Set<string>()
    for (const r of rowRules) {
      if (r.target_type === 'lock') continue
      const triggers = [r.trigger_field, ...(r.trigger_fields ?? [])].filter(
        (t): t is string => typeof t === 'string' && t.length > 0
      )
      if (triggers.includes(changedKey)) triggered.add(r.target_field)
    }
    return [...triggered].filter((f) => {
      if (f === changedKey || !(f in expected)) return false
      const cur = draft[f]
      const want = expected[f]
      if (cur == null || cur === '' || want == null || want === '') return false
      return String(cur) === String(want)
    })
  }

  function applyEvalResponse(
    rowId: string,
    seq: number,
    res: {
      updates?: Record<string, unknown>
      locks?: string[]
      lock_reasons?: Record<string, LockReason>
      expected?: Record<string, unknown>
      provenance?: Record<string, RuleProvenance>
    },
    autoFields: string[] = []
  ) {
    if (editStateRef.current?.rowId !== rowId || draftKeySeqRef.current.rowId !== rowId) return
    const seqs = draftKeySeqRef.current.seqs
    const fresh: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(res.updates ?? {})) {
      if ((seqs.get(key) ?? 0) > seq) continue
      fresh[key] = val
      seqs.set(key, seq)
    }
    // An auto field the rules no longer derive for the new state is empty
    // now — the same answer a from-scratch re-run gives, never the old value.
    for (const key of autoFields) {
      if (key in fresh || (seqs.get(key) ?? 0) > seq) continue
      fresh[key] = null
      seqs.set(key, seq)
    }
    const hasUpdates = Object.keys(fresh).length > 0
    setEditState((s) => {
      if (!s || s.rowId !== rowId) return s
      return {
        ...s,
        draft: hasUpdates ? applyComputedFields({ ...s.draft, ...fresh }) : s.draft,
        locks: res.locks ?? s.locks,
        lockReasons: res.lock_reasons ?? s.lockReasons,
        locksPending: false,
        expected: res.expected ?? s.expected,
        provenance: res.provenance ?? s.provenance
      }
    })
  }

  /** A history version lands in the row editor — never saved until the user
   *  saves the row. A deleted line comes back as a NEW row pre-filled with
   *  what it held (so staging / immediate mode both apply as usual). */
  function restoreFromHistory(snapshot: Record<string, unknown>, ctx: RestoreContext) {
    if (readOnly) return
    const draft: Record<string, unknown> = { ...snapshot }
    if (ctx.rowDeleted || !ctx.itemId) {
      delete draft.id
      for (const k of Object.keys(draft)) if (SYSTEM_FIELDS.has(k)) delete draft[k]
      delete draft[manyField]
      setEditState({
        rowId: 'new',
        draft: withNextOrder(draft),
        locksPending: lockTargets.size > 0
      })
      refreshRuleState('new', draft)
    } else {
      setEditState({ rowId: String(ctx.itemId), draft })
    }
    setHistoryRow(null)
    setHistoryFocus(null)
    setTimelineOpen(false)
  }

  /** A line Save refused for cell VALUES: each message goes under its cell
   *  (aria-invalid + describedby), and focus goes to the first one. The bar
   *  under the grid is kept for refusals no single cell owns. */
  function refuseLineCells(errs: Array<{ field: string; message: string }>) {
    setUniqueError(null)
    setEditState((s) =>
      s
        ? {
            ...s,
            invalid: errs.map((b) => b.field),
            messages: Object.fromEntries(errs.map((b) => [b.field, b.message])),
            missing: undefined
          }
        : s
    )
    if (typeof document === 'undefined' || errs.length === 0) {
      setUniqueError(errs.map((b) => b.message).join(' · ') || null)
      return
    }
    requestAnimationFrame(() => {
      // A refused cell the editor does not show (a computed total kept off the
      // panel) still needs its words: those go to the bar under the grid.
      const unshown = errs.filter((b) => !document.getElementById(lineCellId(b.field, 'cell')))
      if (unshown.length) setUniqueError(unshown.map((b) => b.message).join(' · '))
      const first = errs.find((b) => !unshown.includes(b))
      if (first) primaryControl(document.getElementById(lineCellId(first.field, 'cell')))?.focus()
    })
  }

  function startNew() {
    if (readOnly) return
    setEditState({ rowId: 'new', draft: { ...rowDefaultSeed }, locksPending: lockTargets.size > 0 })
    refreshRuleState('new', { ...rowDefaultSeed })
  }

  function cancelEdit() {
    const canceled = editStateRef.current?.rowId
    setEditState(null)
    setUniqueError(null)
    // Cancel discards this row's staged drawer changes — its live snapshot
    // must die with them. Other rows' snapshots stay (they still describe
    // queued edits waiting on the parent save).
    setDrawerLiveRows((prev) => {
      const next: typeof prev = {}
      for (const [k, v] of Object.entries(prev)) {
        if (canceled && k.startsWith(`${canceled}|`)) continue
        if (k.startsWith('__new__|')) continue
        next[k] = v
      }
      return next
    })
  }

  /** Several fields at once (the spread action) — one state write, no rule
   *  pass; calling setDraftField in a loop would read a stale editStateRef
   *  and keep only the last key. */
  function setDraftFields(patch: Record<string, unknown>) {
    staging?.noteEditIntent?.()
    const cur = editStateRef.current
    const rowId = cur?.rowId ?? null
    editorTypedRef.current = rowId
    if (draftKeySeqRef.current.rowId !== rowId) draftKeySeqRef.current = { rowId, seqs: new Map() }
    for (const k of Object.keys(patch)) draftKeySeqRef.current.seqs.set(k, ++ruleEvalSeqRef.current)
    const nextDraft = applyComputedFields({ ...(cur?.draft ?? {}), ...patch })
    setEditState((st) => (st ? { ...st, draft: nextDraft } : st))
  }
  function setDraftField(k: string, v: unknown) {
    // Typing in a line editor is edit intent: the form claims the record's
    // edit lock now, as a header field does — not only when the row is
    // staged (army9 b09: the other person could edit the same line freely).
    staging?.noteEditIntent?.()
    const cur = editStateRef.current
    const rowId = cur?.rowId ?? null
    editorTypedRef.current = rowId
    if (draftKeySeqRef.current.rowId !== rowId) draftKeySeqRef.current = { rowId, seqs: new Map() }
    const seq = ++ruleEvalSeqRef.current
    draftKeySeqRef.current.seqs.set(k, seq)
    const nextDraft = cur
      ? applyComputedFields({ ...cur.draft, [k]: v })
      : applyComputedFields({ [k]: v })
    const filled = v !== null && v !== undefined && v !== ''
    // a02-8: a cell flagged by the last Save (required, a bad number, a rule)
    // stops being red once it changes — filled, or emptied when the column is
    // not required — and the message goes with the last flagged cell. It used
    // to stay red after "-5" was cleared, and the row grew under the cursor.
    const required = !!displayCols.find((c) => c.field === k)?.required
    const leaves = (filled || !required) && !!cur?.missing?.includes(k)
    const nextMissing = leaves ? (cur?.missing ?? []).filter((f) => f !== k) : cur?.missing
    // A cell refused for its value leaves the list on any change (army6 L2).
    // A computed column (Amount) is flagged too: it follows its inputs.
    const computedFlagged = (cur?.invalid ?? []).filter((f) =>
      cols.some((c) => c.field === f && c.computed_type === 'write')
    )
    const invalidLeaves = !!cur?.invalid?.includes(k) || computedFlagged.length > 0
    const nextInvalid = invalidLeaves
      ? (cur?.invalid ?? []).filter((f) => f !== k && !computedFlagged.includes(f))
      : cur?.invalid
    if (
      (leaves || invalidLeaves) &&
      (nextMissing?.length ?? 0) === 0 &&
      (nextInvalid?.length ?? 0) === 0
    )
      setUniqueError(null)
    setEditState((s) =>
      s
        ? {
            ...s,
            draft: nextDraft,
            missing:
              (filled || !required) && s.missing?.includes(k)
                ? s.missing.filter((f) => f !== k)
                : s.missing,
            invalid: s.invalid?.length
              ? s.invalid.filter(
                  (f) => f !== k && !cols.some((c) => c.field === f && c.computed_type === 'write')
                )
              : s.invalid
          }
        : s
    )

    if (rowRules && rowRules.length > 0 && client) {
      const parentCtx = buildParentCtx()
      // Auto values follow their triggers (2026-09-11): a category change
      // re-derives an auto-filled dependent field; a hand-picked one stays.
      const autoFields = autoTargetsFor(k, cur?.draft ?? {}, cur?.expected)
      const evalData: Record<string, unknown> = { ...nextDraft }
      for (const f of autoFields) evalData[f] = null
      client
        .request<{
          updates: Record<string, unknown>
          locks?: string[]
          lock_reasons?: Record<string, LockReason>
          expected?: Record<string, unknown>
          provenance?: Record<string, RuleProvenance>
        }>(
          post('/field-rules/evaluate', {
            collection: relatedCollection,
            data: evalData,
            changed_field: k,
            probe: true,
            parent_context: parentCtx,
            row_rules: rowRules
          })
        )
        .then((res) => applyEvalResponse(rowId ?? '', seq, res, autoFields))
        .catch(() => {})
    }
  }

  /** Resolves true when the row COMMITTED (saved, staged, or closed as a
   *  no-op) and false when it stayed open — a required field missing, a
   *  unique conflict, a change-reason challenge, or a failed write. */
  // One line commit at a time: the outside-click commit (mousedown on the
  // header's Submit) and the move's own commit (the form asks every open
  // editor first) must not stage the same line twice.
  function saveEdit(): Promise<boolean> {
    if (saveEditFlightRef.current) return saveEditFlightRef.current
    const p = saveEditNow().finally(() => {
      if (saveEditFlightRef.current === p) saveEditFlightRef.current = null
    })
    saveEditFlightRef.current = p
    return p
  }
  async function saveEditNow(): Promise<boolean> {
    if (!editState) return false
    // If the user opened ANOTHER row while this save was in flight (outside
    // click commits, then the click lands on the next row), finishing must
    // not close the editor they just opened.
    const savedRowId = editState.rowId
    const clearIfStillEditing = () => {
      if (editStateRef.current?.rowId === savedRowId) setEditState(null)
    }

    if (uniqueBy?.length) {
      const isPendingIdx = editState.rowId.startsWith('pending:')
      const pendingIdx = isPendingIdx ? parseInt(editState.rowId.split(':')[1], 10) : null
      const editingId = editState.rowId === 'new' || isPendingIdx ? null : editState.rowId
      const draftKey = getUniqueKey(editState.draft, uniqueBy)

      const conflict =
        rows.some((r) => {
          if (String(r.id) === editingId) return false
          if (pendingDeletes.has(String(r.id))) return false
          const merged = pendingEdits.has(String(r.id))
            ? { ...r, ...pendingEdits.get(String(r.id)) }
            : r
          return getUniqueKey(merged, uniqueBy) === draftKey
        }) || pendingRows.some((r, i) => i !== pendingIdx && getUniqueKey(r, uniqueBy) === draftKey)

      if (conflict) {
        setUniqueError(`A row with the same ${uniqueBy.join(' + ')} already exists.`)
        return false
      }
    }
    // Required columns (field-level or layout override) must hold a value
    // before the row can be saved or staged. Locked / read-only columns are
    // exempt — the user cannot type into them, a rule owns their value.
    const isEmptyValue = (v: unknown) => v === null || v === undefined || v === ''
    const missingRequired = displayCols.filter(
      (c) =>
        c.required &&
        !isPanelReadOnly(c) &&
        !editState.locks?.includes(c.field) &&
        isEmptyValue(editState.draft[c.field])
    )
    if (missingRequired.length > 0) {
      setUniqueError(
        `Required: ${missingRequired.map((c) => c.label || titleCase(c.field)).join(', ')}`
      )
      setEditState((s) =>
        s ? { ...s, missing: missingRequired.map((c) => c.field), invalid: undefined } : s
      )
      return false
    }
    // Numbers the column cannot hold (1.5 in an integer column, 1e308 in a
    // bigint) are refused here, not by the driver after the record's Save.
    // Only values this edit typed — a stored figure is never re-judged.
    const savedForCheck = savedRowFor(editState.rowId)
    const badNumbers = displayCols.flatMap((c) => {
      if (isPanelReadOnly(c) || editState.locks?.includes(c.field)) return []
      if (!NUMBER_FIELD_TYPES.has(c.type ?? '')) return []
      if (
        savedForCheck &&
        String(savedForCheck[c.field] ?? '') === String(editState.draft[c.field] ?? '')
      )
        return []
      const check = checkNumberEntry(editState.draft[c.field], {
        type: c.type,
        label: c.label || titleCase(c.field)
      })
      return check.ok ? [] : [{ field: c.field, message: check.message }]
    })
    if (badNumbers.length > 0) {
      refuseLineCells(badNumbers)
      return false
    }
    // The line collection's validation_rules (min 0 on a quantity, …), judged
    // here the way the server judges the write: a saved row only on the cells
    // this edit changes (a legacy value nobody touched never blocks), a new
    // row on everything it carries.
    const ruleSent = savedForCheck
      ? changedRowFields(editState.draft, savedForCheck, new Set(Object.keys(editState.draft)))
      : editState.draft
    const ruleErrs = lineRuleErrors(
      cols.map((c) => ({
        field: c.field,
        label: c.label || titleCase(c.field),
        type: c.type,
        validation_rules: c.validation_rules
      })),
      ruleSent,
      savedForCheck ? { ...savedForCheck, ...editState.draft } : editState.draft
    )
    if (ruleErrs.length > 0) {
      refuseLineCells(ruleErrs)
      return false
    }
    // Row limits (options.row_limits): judged when this edit sets the value or its source.
    if (rowLimits.length > 0) {
      const judged = rowLimits.filter(
        (l) => !savedForCheck || l.field in ruleSent || l.from in ruleSent
      )
      const limitErrs = rowLimitErrors(
        savedForCheck ? { ...savedForCheck, ...editState.draft } : editState.draft,
        judged,
        (from, id) => limitRows?.[from]?.[id],
        (f) => {
          const c = cols.find((x) => x.field === f)
          return c ? c.label || titleCase(f) : titleCase(f)
        }
      )
      if (limitErrs.length > 0) {
        refuseLineCells(limitErrs)
        return false
      }
    }
    // army6 M4: the line's computed money columns (Amount = qty × price) are
    // judged at the LINE Save — 1,000,000,000 × $100 was taken here and only
    // the record's Create refused it, with nothing highlighted.
    const computedErrs = computedColumnErrors(
      cols,
      applyComputedFields({ ...editState.draft }),
      savedForCheck,
      editState.rowId === 'new'
        ? 'New line'
        : editState.rowId.startsWith('pending:')
          ? `Line ${Number(editState.rowId.slice('pending:'.length)) + rows.length + 1}`
          : lineLabelOf(rows, editState.rowId, rowOrderField)
    )
    if (computedErrs.length > 0) {
      refuseLineCells(computedErrs)
      return false
    }
    // Sum cap (options.sum_cap): the grid's total for `field` — with this
    // row's draft in place of its stored values — must stay within the cap.
    // rowsForRollup already folds the draft in for saved/pending rows; a row
    // being ADDED is not in it yet, so its own figure is added here.
    if (sumCap?.field && sumCap.cap) {
      // An increase addendum in approval already counts towards the limit.
      const capValue = evaluateNumeric(
        sumCap.cap,
        (path: string) => (parentFigure(parentDraftCtx, path, true) ?? resolveGridToken(path)) as never
      )
      if (capValue != null) {
        const col = sumCap.field
        const draftComputed = applyComputedFields({ ...editState.draft })
        const pendingIdx = editState.rowId.startsWith('pending:')
          ? Number(editState.rowId.slice('pending:'.length))
          : -1
        const isSaved = (rows ?? []).some((r) => String(r.id) === editState.rowId)
        // Every OTHER row as it stands (staged edits applied), plus this row's
        // stored figure = the total before this edit; plus its draft = after.
        const others =
          (rows ?? [])
            .filter((r) => !pendingDeletes.has(String(r.id)) && String(r.id) !== editState.rowId)
            .reduce((a, r) => {
              const rid = String(r.id)
              const merged = pendingEdits.has(rid) ? { ...r, ...pendingEdits.get(rid) } : r
              return a + (Number(applyComputedFields(merged as Record<string, unknown>)[col]) || 0)
            }, 0) +
          pendingRows.reduce(
            (a, r, i) =>
              i === pendingIdx
                ? a
                : a + (Number(applyComputedFields(r as Record<string, unknown>)[col]) || 0),
            0
          )
        const storedThis = isSaved
          ? (() => {
              const r = (rows ?? []).find((x) => String(x.id) === editState.rowId) as Record<
                string,
                unknown
              >
              const merged = pendingEdits.has(editState.rowId)
                ? { ...r, ...pendingEdits.get(editState.rowId) }
                : r
              return Number(applyComputedFields(merged)[col]) || 0
            })()
          : pendingIdx >= 0
            ? Number(
                applyComputedFields(pendingRows[pendingIdx] as Record<string, unknown>)[col]
              ) || 0
            : 0
        const before = others + storedThis
        const sum = others + (Number(draftComputed[col]) || 0)
        // Over the cap AND raising the total: refuse. An already-over grid
        // (legacy data) stays editable as long as the edit does not add to it.
        if (sum > capValue + 0.005 && sum > before + 0.005) {
          const fmt = (n: number) =>
            sumCap.format === 'currency'
              ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
              : n.toLocaleString('en-US', { maximumFractionDigits: 2 })
          setUniqueError(
            `${sumCap.message ?? `${sumCap.label ?? 'Total'} cannot exceed ${fmt(capValue)}`} — this would make it ${fmt(sum)} (${fmt(sum - capValue)} over).`
          )
          return false
        }
      }
    }
    setUniqueError(null)
    // army6 L1: a quantity of 0 is allowed (close-out lines) but never silent;
    // a line that was already 0 is not warned again.
    const zeroQty = zeroQtyColumn(cols, editState.draft)
    if (zeroQty && !(savedForCheck && zeroQtyColumn(cols, savedForCheck)))
      toast.warning(`${zeroQty} is 0 — this is a $0 line. Remove it if it is not needed.`)
    setSaving(true)
    try {
      if (editState.rowId.startsWith('pending:')) {
        const ri = parseInt(editState.rowId.split(':')[1], 10)
        const existingRow = pendingRows[ri]
        staging?.updateRow(relatedCollection, manyField, ri, editState.draft)
        if (existingRow?.__prefilled && existingRow?.id != null) {
          setEditedPendingIds((prev) => new Set([...prev, existingRow.id as string | number]))
        }
        clearIfStillEditing()
        setSaving(false)
        return true
      }
      if (editState.rowId === 'new') {
        if ((isNew || isPendingMode) && staging) {
          staging.queueRow(relatedCollection, manyField, withNextOrder({ ...editState.draft }))
          clearIfStillEditing()
          return true
        }
        // Strip __m2m_*/__o2m_* staging keys before POST — those are handled separately below
        const m2mEntries = Object.entries(editState.draft).filter(([k]) => k.startsWith('__m2m_'))
        const o2mEntries = Object.entries(editState.draft).filter(([k]) => k.startsWith('__o2m_'))
        const cleanDraft = Object.fromEntries(
          Object.entries(editState.draft).filter(
            ([k]) => !k.startsWith('__m2m_') && !k.startsWith('__o2m_')
          )
        )
        const createBody = { ...withNextOrder(cleanDraft), [manyField]: parentId }
        let newRowRes: { data: { id: unknown } } | null = null
        try {
          newRowRes = await client.request<{ data: { id: unknown } }>(
            post(`/items/${relatedCollection}${pCtx}`, createBody)
          )
        } catch (err) {
          // A create can demand a change reason too (a new forecast year):
          // prompt, then retry the same create with the reason attached.
          const challenge = changeReasonChallenge(err)
          if (challenge) {
            setCrChallenge({
              challenge,
              retry: async (reason: string) => {
                const created = await client.request<{ data?: { id?: unknown } }>(
                  post(`/items/${relatedCollection}${pCtx}`, {
                    ...createBody,
                    _change_reason: reason
                  })
                )
                localCreateAtRef.current = Date.now()
                if (created?.data?.id != null) stampLocalWrite(String(created.data.id))
                qc.invalidateQueries({
                  queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
                })
                clearIfStillEditing()
              }
            })
            setSaving(false)
            return false
          }
          throw err
        }
        const newRowId = newRowRes?.data?.id
        localCreateAtRef.current = Date.now()
        if (newRowId != null) stampLocalWrite(String(newRowId))
        if (newRowId != null) noteUndo({ kind: 'add', id: String(newRowId), label: 'Added a line' })
        if (newRowId != null && m2mEntries.length) {
          await Promise.all(
            m2mEntries.map(([key, relatedId]) => {
              if (relatedId == null) return Promise.resolve()
              const fieldName = key.slice('__m2m_'.length)
              const target = resolveM2MTarget({
                field: fieldName,
                interface: 'select-multiple-m2m'
              } as CMSField)
              if (!target) return Promise.resolve()
              return client.request(
                post(`/items/${target.junctionCollection}`, {
                  [target.junctionManyField]: newRowId,
                  [target.junctionOtherField]: relatedId
                })
              )
            })
          )
        }
        // Grandchild members (#736): a member that fails is kept and named in
        // the grid's error line with a Retry — never dropped in silence.
        if (o2mEntries.length) {
          const failed: NestedSaveFailure['groups'] = []
          let firstError = ''
          let total = 0
          let lost = 0
          for (const [key, members] of o2mEntries) {
            const fieldName = key.slice('__o2m_'.length)
            const memberList = Array.isArray(members) ? (members as Record<string, unknown>[]) : []
            if (memberList.length === 0) continue
            total += memberList.length
            const grandRel = childRelations.find(
              (r) => r.one_collection === relatedCollection && r.one_field === fieldName
            )
            if (newRowId == null || !grandRel?.many_collection || !grandRel.many_field) {
              lost += memberList.length
              continue
            }
            const rest: Record<string, unknown>[] = []
            for (const member of memberList) {
              try {
                await client.request(
                  post(`/items/${grandRel.many_collection}`, {
                    ...member,
                    [grandRel.many_field]: newRowId
                  })
                )
              } catch (err) {
                rest.push(member)
                if (!firstError) firstError = serverErrorText(err)
              }
            }
            if (rest.length)
              failed.push({
                label: titleCase(fieldName),
                collection: grandRel.many_collection,
                fkField: grandRel.many_field,
                rowId: newRowId,
                members: rest
              })
          }
          const unsaved = failed.reduce((n, g) => n + g.members.length, 0)
          if (lost > 0) {
            setNestedSaveError({
              text: `The line saved, but ${lost} of ${total} nested row${total === 1 ? '' : 's'} could not be attached — the server did not return the new line's id. Open the line and add them again.`,
              groups: []
            })
          } else if (unsaved > 0) {
            setNestedSaveError({
              text: `${unsaved} of ${total} ${failed.map((g) => g.label).join(', ')} row${total === 1 ? '' : 's'} did not save — ${firstError}`,
              groups: failed
            })
          }
        }
        qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      } else {
        // Filter to display columns — draft includes full API row (id, system fields, etc.).
        // Deliberately the FULL layout-gated set, not preset-effective: row rules may autofill
        // preset-hidden fields, and a mid-edit preset switch must not drop typed values.
        // Rule TARGETS ride along even when the layout doesn't display them
        // (category_type is derived from the picked category but sits on no
        // column) — otherwise the autofill the editor just showed is silently
        // dropped at save and the record disagrees with the form.
        const ruleTargetKeys = (rowRules ?? [])
          .filter((r) => (r as { target_type?: string }).target_type !== 'lock')
          .map((r) => (r as { target_field: string }).target_field)
          .filter((k) => typeof k === 'string' && k.length > 0 && k !== 'id')
        const writableKeys = new Set([
          ...displayCols.map((c) => c.field).filter((k) => !k.startsWith('__m2m_')),
          ...ruleTargetKeys,
          // A reason an editor action prefilled (carry-forward) rides the row:
          // the server stores it on the activity row, never in a column.
          '_change_reason'
        ])
        // Only values that actually CHANGED vs the saved row — the full draft
        // would make every column look edited (change-reason preflight would
        // name all of them, the flush PATCH would re-write untouched columns)
        // and would have the server judge validation rules on stored values
        // nobody touched (a legacy negative qty blocking a price edit).
        const baseRow = rows.find((r) => String(r.id) === editState.rowId) as
          | Record<string, unknown>
          | undefined
        const rowPayload = changedRowFields(editState.draft, baseRow, writableKeys)
        if (isPendingMode && staging) {
          // __nested_ops_* keys ride along here (exempt from the writableKeys filter) so the
          // batch flush can apply them — the immediate PATCH branch below still strips them.
          const nestedOpsEntries = Object.entries(editState.draft).filter(([k]) =>
            k.startsWith('__nested_ops_')
          )
          const queuedPayload = rowPayload
          // H4 (army6): a staged field put back to its STORED value (a refused
          // 10,000,000,000 corrected to the saved 3) leaves the staged edit —
          // `rowPayload` drops it as "no change", and merging that into the
          // staged edit kept re-sending the refused value on every Save.
          const { rest: stagedRest, reverted } = dropRevertedFields(
            pendingEdits.get(editState.rowId),
            editState.draft,
            baseRow
          )
          if (reverted.length > 0) {
            staging.cancelPendingEdit(relatedCollection, manyField, editState.rowId)
            const remaining = {
              ...stagedRest,
              ...queuedPayload,
              ...Object.fromEntries(nestedOpsEntries)
            }
            if (isRealLineEdit(remaining)) {
              // No editor base for an already staged row: the form takes the
              // read-time base of the row again (rowBaseBookFor peek).
              const base = await editorBaseOf(editState.rowId)
              staging.queueEdit(relatedCollection, manyField, editState.rowId, {
                ...remaining,
                ...(base != null ? { __base_revision: base } : {})
              })
            }
            editorBaseRef.current.delete(editState.rowId)
            clearIfStillEditing()
            return true
          }
          // Opening a row and clicking away is not an edit. An EMPTY queued
          // payload still registered the row as pending ("Edited" badge, a
          // flush PATCH with no fields) — close without queueing instead.
          if (Object.keys(queuedPayload).length === 0 && nestedOpsEntries.length === 0) {
            clearIfStillEditing()
            return true
          }
          const base = await editorBaseOf(editState.rowId)
          staging.queueEdit(relatedCollection, manyField, editState.rowId, {
            ...queuedPayload,
            ...Object.fromEntries(nestedOpsEntries),
            ...(base != null ? { __base_revision: base } : {})
          })
          editorBaseRef.current.delete(editState.rowId)
          clearIfStillEditing()
          return true
        }
        if (Object.keys(rowPayload).length === 0) {
          clearIfStillEditing()
          return true
        }
        const base = await editorBaseOf(editState.rowId)
        const withBase = (body: Record<string, unknown>) =>
          base != null ? { ...body, _base_revision: base } : body
        try {
          await client.request(
            patch(`/items/${relatedCollection}/${editState.rowId}${pCtx}`, withBase(rowPayload))
          )
        } catch (err) {
          const challenge = changeReasonChallenge(err)
          if (challenge) {
            const url = `/items/${relatedCollection}/${editState.rowId}${pCtx}`
            setCrChallenge({
              challenge,
              retry: async (reason: string) => {
                await client.request(
                  patch(url, withBase({ ...rowPayload, _change_reason: reason }))
                )
                editorBaseRef.current.delete(savedRowId)
                rowBases.forget(savedRowId)
                stampLocalWrite(savedRowId)
                qc.invalidateQueries({
                  queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
                })
                clearIfStillEditing()
              }
            })
            setSaving(false)
            return false
          }
          const coll = midairCollisionOf(err)
          if (coll) {
            // Someone else saved this line after the editor opened. The fresh
            // row brings the "Changed by others while you edit" strip (Take
            // theirs / Keep mine per field); the next Save writes what is in
            // the editor then, as a choice made against the newer save.
            editorBaseRef.current.set(savedRowId, Promise.resolve(coll.latest || null))
            if (coll.latest > 0) rowBases.set(savedRowId, coll.latest)
            qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
            toast.warning(
              'Someone else changed this line while you edited it — take their values or keep yours, then save again'
            )
            setSaving(false)
            return false
          }
          throw err
        }
        editorBaseRef.current.delete(savedRowId)
        rowBases.forget(savedRowId)
        stampLocalWrite(savedRowId)
        if (undoOn) {
          const keys = Object.keys(rowPayload).filter((k) => !k.startsWith('_'))
          if (keys.length > 0)
            noteUndo({
              kind: 'edit',
              rows: [
                {
                  id: savedRowId,
                  before: Object.fromEntries(
                    keys.map((k) => [k, plainCellValue((baseRow ?? {})[k])])
                  ),
                  after: Object.fromEntries(keys.map((k) => [k, rowPayload[k]]))
                }
              ],
              label: `Edited ${lineLabelOf(rows, savedRowId, rowOrderField).toLowerCase()}`
            })
        }
        qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      }
      clearIfStillEditing()
      return true
    } catch (err) {
      // A refused write (a closed record, a rule, a lost connection) says why — never silent.
      // The line stays open with what was typed.
      toastLineRefusal(
        err,
        editState.rowId === 'new' ? 'Could not add the line' : 'Could not save the line'
      )
      return false
    } finally {
      setSaving(false)
    }
  }

  const [editedPendingIds, setEditedPendingIds] = useState<Set<string | number>>(new Set())
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [dropIdx, setDropIdx] = useState<number | null>(null)
  const [reordering, setReordering] = useState(false)
  const [bulkCount, setBulkCount] = useState(1)
  const [bulkAdding, setBulkAdding] = useState(false)
  const [defaultsOpen, setDefaultsOpen] = useState(false)
  const [defaultValues, setDefaultValues] = useState<Record<string, unknown>>({})
  const [applyOpen, setApplyOpen] = useState(false)
  // Bulk re-derive ("Re-run rules on all lines"): preview → apply.
  const [rerunOpen, setRerunOpen] = useState(false)
  const [rerunMode, setRerunMode] = useState<'empty-only' | 'all'>('empty-only')
  const [rerunBusy, setRerunBusy] = useState<'preview' | 'apply' | null>(null)
  const [rerunPreview, setRerunPreview] = useState<{
    rows: number
    fields: Record<string, number>
    changes: Array<{ id: string; patch: Record<string, unknown> }>
    truncated?: boolean
    /** Values switched to the parent's default (or that could not be). */
    notes?: string[]
  } | null>(null)
  const [applyValues, setApplyValues] = useState<Record<string, unknown>>({})
  const [applying, setApplying] = useState(false)

  function setDefaultField(k: string, v: unknown) {
    setDefaultValues((prev) => ({ ...prev, [k]: v }))
  }

  async function applyValuesToAllRows() {
    const hasValues = Object.keys(applyValues).some(
      (k) => applyValues[k] !== null && applyValues[k] !== undefined
    )
    if (!hasValues) return
    setApplying(true)
    try {
      if (rows.length) {
        if (isPendingMode && staging) {
          rows
            .filter((r) => !pendingDeletes.has(String(r.id)))
            .forEach((row) =>
              staging.queueEdit(relatedCollection, manyField, String(row.id), {
                ...applyValues,
                ...stagedBase(String(row.id))
              })
            )
        } else {
          // Each line against the base the grid read it at (H4): a line
          // someone else changed meanwhile goes to the chooser, not over.
          try {
            await Promise.all(
              rows.map((row) =>
                writeRowRef.current(
                  `/items/${relatedCollection}/${row.id}${pCtx}`,
                  String(row.id),
                  applyValues
                )
              )
            )
          } finally {
            flushConflicts()
            qc.invalidateQueries({
              queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
            })
          }
        }
      }
      if (pendingRows.length && staging) {
        pendingRows.forEach((row, i) =>
          staging.updateRow(relatedCollection, manyField, i, { ...row, ...applyValues })
        )
      }
      setApplyOpen(false)
      setApplyValues({})
    } catch (err) {
      toastLineRefusal(err, 'Could not change the lines')
    } finally {
      setApplying(false)
    }
  }

  // Line generators (#336): N rows with a date column advancing one month per
  // row — the "12 monthly lines" ask, without a bespoke dialog.
  async function addPatternedRows(dateField: string) {
    const n = Math.max(1, Math.min(24, bulkCount))
    const base = new Date()
    const rowsData = Array.from({ length: n }, (_, i) => {
      const d = new Date(base.getFullYear(), base.getMonth() + 1 + i, 1)
      const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`
      return { ...rowDefaultSeed, ...defaultValues, [dateField]: iso }
    })
    if ((isNew || isPendingMode) && staging) {
      for (const rd of withNextOrders(rowsData)) staging.queueRow(relatedCollection, manyField, rd)
      return
    }
    setBulkAdding(true)
    try {
      // Sequential: ids then follow the pattern order, which is the only
      // order a layout without a row_order_field can render.
      for (const rd of withNextOrders(rowsData)) {
        await client.request(
          post(`/items/${relatedCollection}${pCtx}`, { ...rd, [manyField]: parentId })
        )
      }
    } catch (err) {
      toastLineRefusal(err, 'Could not add the lines')
    } finally {
      // Lines written before a refusal are real: the grid shows exactly what was saved.
      localCreateAtRef.current = Date.now()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      setBulkAdding(false)
    }
  }

  /** One new row per unmatched candidate (PO line with no workflow line),
   *  built from the banner's field_map — staged in pending/new mode,
   *  written now otherwise. Same order stamping as any bulk add. */
  async function addUnmatchedCandidates() {
    const cfg = rowMatchPanel?.unmatched_banner
    if (!cfg || rowMatches.unmatchedCandidates.length === 0) return
    const rowsData = rowMatches.unmatchedCandidates.map((c) => ({
      ...rowDefaultSeed,
      ...rowFromCandidate(cfg, c as Record<string, unknown>)
    }))
    if ((isNew || isPendingMode) && staging) {
      for (const rd of withNextOrders(rowsData)) staging.queueRow(relatedCollection, manyField, rd)
      return
    }
    setBulkAdding(true)
    try {
      for (const rd of withNextOrders(rowsData)) {
        await client.request(
          post(`/items/${relatedCollection}${pCtx}`, { ...rd, [manyField]: parentId })
        )
      }
    } catch (err) {
      toastLineRefusal(err, 'Could not add the lines')
    } finally {
      localCreateAtRef.current = Date.now()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      setBulkAdding(false)
    }
  }

  // ── Paste rows (options.paste_rows, grid-paste.ts) ────────────────────────
  const pasteKinds: Record<string, PasteKind> = {}
  const pasteLabels: Record<string, string> = {}
  for (const f of pasteRows?.columns ?? []) {
    const col = cols.find((c) => c.field === f)
    pasteKinds[f] = pasteKindOf(col?.type, !!pasteRows?.match?.[f])
    pasteLabels[f] = col ? compareLabelFor(col) : titleCase(f)
  }
  /** The related rows a pasted code may name: only those the column's picker offers (its
   *  option filter and cascade), read as the person, in chunks. */
  async function lookupPasted(field: string, texts: string[]) {
    const relField = pasteRows?.match?.[field]
    const rel = m2oRelMap.get(field)
    if (!relField || !rel?.one_collection) return []
    const parts = [fieldCascadeFilters[field], fieldOptionFilters[field]].filter(
      (f): f is Record<string, unknown> => !!f
    )
    const out: Array<Record<string, unknown>> = []
    for (let i = 0; i < texts.length; i += 200) {
      const chunk = texts.slice(i, i + 200)
      const res = await client.request<{ data: Array<Record<string, unknown>> }>(
        get(`/items/${rel.one_collection}`, {
          filter: JSON.stringify({ _and: [...parts, { [relField]: { _in: chunk } }] }),
          fields: `id,${relField}`,
          limit: chunk.length * 4 + 20
        })
      )
      out.push(...(res.data ?? []))
    }
    return out
  }
  /** The pasted rows through the grid's own write path: staged in pending / new mode,
   *  written one by one now otherwise (a refusal is answered per line, the rest go on). */
  async function addPastedRows(
    ready: Array<{ line: number; row: Record<string, unknown> }>
  ): Promise<PasteWriteResult> {
    const batch = withNextOrders(ready.map((r) => ({ ...rowDefaultSeed, ...r.row })))
    if ((isNew || isPendingMode) && staging) {
      for (const rd of batch) staging.queueRow(relatedCollection, manyField, rd)
      return ready.map((r) => ({ line: r.line, error: null }))
    }
    const out: PasteWriteResult = []
    setBulkAdding(true)
    try {
      for (let i = 0; i < batch.length; i++) {
        try {
          await client.request(
            post(`/items/${relatedCollection}${pCtx}`, { ...batch[i], [manyField]: parentId })
          )
          out.push({ line: ready[i].line, error: null })
        } catch (err) {
          out.push({ line: ready[i].line, error: err })
        }
      }
    } finally {
      localCreateAtRef.current = Date.now()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      setBulkAdding(false)
    }
    const added = out.filter((r) => r.error == null).length
    if (added) toast.success(`Added ${added} ${added === 1 ? 'line' : 'lines'}`)
    return out
  }

  // ── Undo the last line change (options.undo_last, grid-tools.ts) ──────────
  // Live grids only: a grid that waits for the record's Save has its own per-row undo.
  const undoOn = !!tools?.undo && !isNew && !isPendingMode && !readOnly
  const noteUndo = (e: UndoEntry) => {
    if (undoOn) pushUndo(undoGridKey, e)
  }
  /** Undoes the newest change through the same writes — an edit only while every line it
   *  wrote still holds what it wrote (someone else's later save is never put back). */
  async function undoLastChange() {
    const e = peekUndo(undoGridKey)
    if (!e || undoing) return
    setUndoing(true)
    try {
      if (e.kind === 'edit') {
        const fresh = await Promise.all(
          e.rows.map((r) =>
            client
              .request<{ data?: Record<string, unknown> }>(
                get(`/items/${relatedCollection}/${r.id}`, {
                  fields: ['id', ...Object.keys(r.after)].join(',')
                })
              )
              .then((x) => x.data ?? null)
              .catch(() => null)
          )
        )
        const moved = e.rows.filter((r, i) => {
          const f = fresh[i]
          return !f || changedSince(f, r.after).length > 0
        })
        if (moved.length > 0) {
          popUndo(undoGridKey)
          toast.warning(
            moved.length === e.rows.length && moved.length === 1
              ? 'Not undone — this line was changed or removed since.'
              : `Not undone — ${moved.length} of the lines were changed or removed since.`
          )
          return
        }
        for (const r of e.rows) {
          await client.request(patch(`/items/${relatedCollection}/${r.id}${pCtx}`, r.before))
          stampLocalWrite(r.id)
        }
      } else if (e.kind === 'add') {
        try {
          await client.request(del(`/items/${relatedCollection}/${e.id}${pCtx}`))
        } catch (err) {
          // Already gone: nothing left to undo.
          if ((err as { status?: number })?.status !== 404) throw err
        }
        stampLocalWrite(e.id)
      } else {
        const [values] = withNextOrders([{ ...rowDefaultSeed, ...e.values }])
        const res = await client.request<{ data?: { id?: unknown } }>(
          post(`/items/${relatedCollection}${pCtx}`, { ...values, [manyField]: parentId })
        )
        if (res?.data?.id != null) stampLocalWrite(String(res.data.id))
      }
      popUndo(undoGridKey)
      localCreateAtRef.current = Date.now()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      toast.success(`Undone: ${e.label}`)
    } catch (err) {
      toastLineRefusal(err, 'Could not undo the change')
    } finally {
      setUndoing(false)
    }
  }
  /** The values a line carries that a person typed: what a duplicate copies and what an undone
   *  delete puts back (server-owned and read-only columns are left to the server). */
  function typedValuesOf(row: Record<string, unknown>, omit: string[] = []) {
    return duplicateValues(
      row,
      cols.map((c) => ({
        field: c.field,
        locked:
          !!c.readonly ||
          (c.computed_type === 'write' && !!c.computed_formula) ||
          c.interface === 'formula-column' ||
          c.interface === 'match-agg-column' ||
          c.interface === 'relation-path' ||
          NON_DISPLAY_TYPES.has(c.type ?? '') ||
          SENTINEL_FIELDS.has(c.field)
      })),
      [manyField, ...(rowOrderField ? [rowOrderField] : []), ...omit]
    )
  }

  // ── Duplicate a line (options.row_duplicate, grid-tools.ts) ───────────────
  async function duplicateRow(row: Record<string, unknown>) {
    if (readOnly || !tools?.duplicate) return
    const rid = String(row.id ?? '')
    const merged = pendingEdits.has(rid) ? { ...row, ...pendingEdits.get(rid) } : row
    const values = { ...rowDefaultSeed, ...typedValuesOf(merged, tools.duplicate.omit) }
    const [batchRow] = withNextOrders([values])
    if ((isNew || isPendingMode) && staging) {
      staging.queueRow(relatedCollection, manyField, batchRow)
      return
    }
    setBulkAdding(true)
    try {
      const res = await client.request<{ data?: { id?: unknown } }>(
        post(`/items/${relatedCollection}${pCtx}`, { ...batchRow, [manyField]: parentId })
      )
      const newId = res?.data?.id
      localCreateAtRef.current = Date.now()
      if (newId != null) {
        stampLocalWrite(String(newId))
        noteUndo({
          kind: 'add',
          id: String(newId),
          label: `Duplicated ${lineLabelOf(rows, rid, rowOrderField).toLowerCase()}`
        })
      }
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      toast.success('Line duplicated')
    } catch (err) {
      toastLineRefusal(err, 'Could not duplicate the line')
    } finally {
      setBulkAdding(false)
    }
  }

  async function addBulkRows(useDefaults: boolean) {
    const n = Math.max(1, Math.min(100, bulkCount))
    const rowData = useDefaults ? { ...rowDefaultSeed, ...defaultValues } : { ...rowDefaultSeed }
    if ((isNew || isPendingMode) && staging) {
      const batch = withNextOrders(Array.from({ length: n }, () => ({ ...rowData })))
      for (const rd of batch) staging.queueRow(relatedCollection, manyField, rd)
      return
    }
    setBulkAdding(true)
    try {
      for (const rd of withNextOrders(Array.from({ length: n }, () => ({ ...rowData })))) {
        await client.request(
          post(`/items/${relatedCollection}${pCtx}`, { ...rd, [manyField]: parentId })
        )
      }
    } catch (err) {
      // Rob 2026-12-03: a refused blank row (a bid sent to the vendor) showed nothing at all.
      toastLineRefusal(err, n === 1 ? 'Could not add the line' : 'Could not add the lines')
    } finally {
      localCreateAtRef.current = Date.now()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      setBulkAdding(false)
    }
  }

  function handleDragStart(ri: number) {
    setDragIdx(ri)
  }
  function handleDragOver(e: React.DragEvent, ri: number) {
    e.preventDefault()
    setDropIdx(ri)
  }
  function handleDragEnd() {
    setDragIdx(null)
    setDropIdx(null)
  }

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    if (dragIdx === null || dropIdx === null || dragIdx === dropIdx) {
      handleDragEnd()
      return
    }
    const reordered = [...rows]
    const [moved] = reordered.splice(dragIdx, 1)
    reordered.splice(dropIdx, 0, moved)
    const changed = reordered
      .map((row, i) => ({ row, newOrder: i }))
      .filter(({ row, newOrder }) => {
        const pe = isPendingMode ? pendingEdits.get(String(row.id)) : undefined
        const current = pe?.[rowOrderField!] ?? row[rowOrderField!]
        return Number(current ?? -1) !== newOrder
      })

    if (isPendingMode && staging) {
      changed.forEach(({ row, newOrder }) =>
        staging.queueEdit(relatedCollection, manyField, String(row.id), {
          [rowOrderField!]: newOrder
        })
      )
      handleDragEnd()
      return
    }

    setReordering(true)
    try {
      await Promise.all(
        changed.map(({ row, newOrder }) =>
          client.request(
            patch(`/items/${relatedCollection}/${row.id}${pCtx}`, { [rowOrderField!]: newOrder })
          )
        )
      )
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
    } catch (err) {
      // rows stay in their stored order
      toastLineRefusal(err, 'Could not change the order of the lines')
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
    } finally {
      setReordering(false)
      handleDragEnd()
    }
  }

  async function deleteRow(row: Record<string, unknown>, e: React.MouseEvent) {
    e.stopPropagation()
    const id = row.id
    if (isPendingMode && staging) {
      staging.queueDelete(relatedCollection, manyField, String(id))
      if (editState?.rowId === String(id)) {
        setEditState(null)
      }
      return
    }
    try {
      await client.request(del(`/items/${relatedCollection}/${id}${pCtx}`))
      stampLocalWrite(String(id))
      noteUndo({
        kind: 'delete',
        values: typedValuesOf(row),
        label: `Removed ${lineLabelOf(rows, String(id), rowOrderField).toLowerCase()}`
      })
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      if (editState?.rowId === String(id)) {
        setEditState(null)
      }
      if (showRowRevisions)
        qc.invalidateQueries({
          queryKey: ['o2m-field-snapshots', relatedCollection, manyField, parentId]
        })
    } catch (err) {
      toastLineRefusal(err, 'Could not delete the line')
    }
  }

  function renderCell(
    col: CMSField,
    val: unknown,
    rowId?: string,
    rowData?: Record<string, unknown>
  ) {
    const colOpts = col.options
      ? ((typeof col.options === 'string'
          ? (() => {
              try {
                return JSON.parse(col.options as string)
              } catch {
                return {}
              }
            })()
          : col.options) as Record<string, unknown>)
      : {}

    // Formula column: arithmetic over {{col}} (row values) + {{dotted.path}}
    // (bulk-resolved path values) — display-only, computed at render. An
    // unsaved (pending) row isn't in `rows`, so its caller passes the row
    // object directly via rowData.
    if (col.interface === 'formula-column') {
      const formula = typeof colOpts.column_formula === 'string' ? colOpts.column_formula : ''
      if (!formula || (!rowId && !rowData)) return <span className='text-slate-300'>—</span>
      const row = rowData ?? rows.find((r) => String(r.id) === rowId) ?? {}
      // A dotted reference comes from the bulk resolve-paths response; a bare
      // one is a plain column on the row.
      // Addendum / staged rows carry decimals as STRINGS ("1107.4400"); the
      // formula engine refuses a non-number, so a numeric-looking string is
      // coerced here rather than rendering "—".
      const asNumeric = (v: unknown) =>
        typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v
      const result = evaluateNumeric(formula, (ref) =>
        asNumeric(
          ref.includes('.')
            ? rowId
              ? resolvedPathData?.rows[rowId]?.[ref]?.value
              : undefined
            : (row as Record<string, unknown>)[ref]
        )
      )
      if (result === null) return <span className='text-slate-300'>—</span>
      const formatted = result.toLocaleString(
        'en-US',
        numericIntlOptions(colOpts, colOpts.format as string | undefined)
      )
      // Formula tooltip (#204): the formula with each token replaced by its
      // current value, so the reader can check the math without hunting.
      const substituted = formula.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, ref: string) => {
        const v = ref.includes('.')
          ? rowId
            ? resolvedPathData?.rows[rowId]?.[ref]?.value
            : undefined
          : (row as Record<string, unknown>)[ref]
        return v == null || v === '' ? '0' : String(v)
      })
      return (
        <span className='tabular-nums' data-tip={`${formula} = ${substituted} = ${formatted}`}>
          {formatted}
        </span>
      )
    }

    // Matched-aggregate column
    if (col.interface === 'match-agg-column') {
      const entry = matchAggData.get(col.field)
      if (!entry || !rowId) return <span className='text-slate-300'>—</span>
      const gridRow = rows.find((r) => String(r.id) === rowId) ?? {}
      const walk = (obj: unknown, path: string): unknown =>
        path
          .split('.')
          .reduce<unknown>(
            (cur, seg) =>
              cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined,
            obj
          )
      const matched = entry.rows.filter((r) =>
        entry.cfg.rowKeys.every(([path, rowField]) => {
          const a = walk(r, path)
          const b = (gridRow as Record<string, unknown>)[rowField]
          if (a === null || a === undefined || b === null || b === undefined) return false
          return String(a) === String(b)
        })
      )
      let agg =
        entry.cfg.aggregate === 'count'
          ? matched.length
          : matched.reduce((sum, r) => sum + (Number(r[entry.cfg.valueField]) || 0), 0)
      if (entry.cfg.formula) {
        // `__agg__` is just another field to the expression engine, so the
        // formula no longer needs its own regex, its own sanitizer and its own
        // `new Function` — all of which substituted the aggregate's VALUE into
        // the source text before parsing it.
        const v = evaluateNumeric(entry.cfg.formula, {
          ...(gridRow as Record<string, unknown>),
          __agg__: agg
        })
        if (v === null) return <span className='text-slate-300'>—</span>
        agg = v
      }
      const formatted = agg.toLocaleString(
        'en-US',
        numericIntlOptions(colOpts, entry.cfg.format as string | undefined)
      )
      return <span className='tabular-nums'>{formatted}</span>
    }

    // Type-agnostic currency formatting (options.format: 'currency') — covers
    // relation-path columns whose resolved values arrive as strings, and any
    // other column regardless of declared type. Numeric-typed columns keep
    // their existing int/decimal/currency handling further down.
    if (
      colOpts.format === 'currency' &&
      val !== null &&
      val !== undefined &&
      val !== '' &&
      Number.isFinite(Number(val))
    ) {
      val = Number(val).toLocaleString('en-US', {
        ...numericIntlOptions(colOpts, 'currency'),
        currency: (colOpts.currency as string) || 'USD'
      })
    }
    // Same for options.format: 'number' — a relation-path column's resolved
    // value is a string ("135297.66") and would otherwise print raw, ignoring
    // the layout's precision.
    if (
      colOpts.format === 'number' &&
      col.interface === 'relation-path' &&
      val !== null &&
      val !== undefined &&
      val !== '' &&
      Number.isFinite(Number(val))
    ) {
      val = Number(val).toLocaleString('en-US', numericIntlOptions(colOpts, 'number'))
    }

    // Presence display: relation-path column configured display:'presence'
    // renders linked/none instead of the joined values (e.g. "PO Linked").
    if (col.interface === 'relation-path' && colOpts.display === 'presence') {
      const has = val !== null && val !== undefined && String(val).trim() !== ''
      return (
        <span
          className={cn(
            'inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium',
            has
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400'
              : 'bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500'
          )}
        >
          {has ? 'Yes' : 'No'}
        </span>
      )
    }

    if (val === null || val === undefined) return <span className='text-slate-300'>—</span>
    // Relation-path cells configured for drill-down open the final entity.
    if (col.interface === 'relation-path' && drill && rowId) {
      const cfg = fieldDrilldownConfig(col)
      const rowMeta = resolvedPathData?.rows[rowId]?.[col.field]
      const target = resolvedPathData?.targets[col.field]
      if (cfg && rowMeta && target && rowMeta.ids.length > 0) {
        return (
          <button
            type='button'
            onClick={(e) => {
              e.stopPropagation()
              drill.open({
                collection: target,
                itemId: rowMeta.ids[0],
                layoutId: cfg.layout_id,
                width: cfg.width,
                title: String(val)
              })
            }}
            className='block max-w-full text-left underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-[#172940] hover:decoration-nvr-cyan dark:hover:text-nvr-cyan'
          >
            <OverflowCellText text={String(val)} />
          </button>
        )
      }
    }
    const m2oRel = m2oRelMap.get(col.field)
    if (m2oRel?.one_collection) {
      const display = m2oDisplays[m2oRel.one_collection]?.[String(val)]
      if (!display && m2oFetching)
        return <Loader2 className='h-3 w-3 animate-spin text-slate-300' />
      const cfg = drill ? fieldDrilldownConfig(col) : null
      const isStaleVal = val != null && staleCellValues.get(col.field)?.has(String(val)) === true
      let inner: React.ReactNode
      if (cfg && drill) {
        inner = (
          <button
            type='button'
            onClick={(e) => {
              e.stopPropagation()
              drill.open({
                collection: m2oRel.one_collection as string,
                itemId: String(val),
                layoutId: cfg.layout_id,
                width: cfg.width,
                title: display ?? String(val)
              })
            }}
            className='block max-w-full text-left underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-[#172940] hover:decoration-nvr-cyan dark:hover:text-nvr-cyan'
          >
            <OverflowCellText text={display ?? String(val)} />
          </button>
        )
      } else {
        inner = <OverflowCellText text={display ?? String(val)} />
      }
      return isStaleVal ? <StaleValueFlag>{inner}</StaleValueFlag> : inner
    }
    // A select field shows its choice's label, never the stored value (bids walk L2: `matrix`).
    const choiceText = fieldChoiceLabel(col.options, val)
    if (choiceText != null) {
      // A choice with a `tone` is drawn as a chip (EFP bid lines: Pricing "Overridden").
      const tone = fieldChoiceTone(col.options, val)
      if (tone)
        return (
          <span
            data-choice-tone={tone}
            className={cn(
              'inline-flex max-w-full items-center truncate rounded-full px-2 py-0.5 text-[10.5px] font-medium',
              CHOICE_TONE_CLASS[tone]
            )}
          >
            {choiceText}
          </span>
        )
      return <OverflowCellText text={choiceText} />
    }
    if (col.type === 'boolean')
      return (
        <span className={val ? 'text-emerald-600' : 'text-slate-400'}>{val ? 'Yes' : 'No'}</span>
      )
    if (col.type === 'datetime' || col.type === 'date') {
      try {
        return <OverflowCellText text={toLocalDateString(val)} />
      } catch {
        /* fall */
      }
    }
    const NUMERIC_TYPES = [
      'integer',
      'bigInteger',
      'decimal',
      'float',
      'money',
      'smallmoney',
      'tinyint',
      'smallint',
      'bigint',
      'int',
      'numeric',
      'real',
      'double',
      'number'
    ]
    if (NUMERIC_TYPES.includes(col.type ?? '')) {
      const num = Number(val)
      if (!Number.isNaN(num)) {
        try {
          const opts = col.options
            ? ((typeof col.options === 'string' ? JSON.parse(col.options) : col.options) as Record<
                string,
                unknown
              >)
            : {}
          const fmt = opts.format as string | undefined
          if (fmt === 'int') {
            return (
              <span className='block truncate tabular-nums'>
                {new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(num)}
              </span>
            )
          }
          if (fmt === 'decimal') {
            const prec = typeof opts.precision === 'number' ? opts.precision : 2
            return (
              <span className='block truncate tabular-nums'>
                {new Intl.NumberFormat(undefined, {
                  minimumFractionDigits: prec,
                  maximumFractionDigits: prec
                }).format(num)}
              </span>
            )
          }
          if (fmt === 'currency') {
            const curr = (opts.currency as string) || 'USD'
            return (
              <span className='block truncate tabular-nums'>
                {new Intl.NumberFormat(undefined, {
                  ...numericIntlOptions(colOpts, 'currency'),
                  currency: curr
                }).format(num)}
              </span>
            )
          }
          // No format of its own: the one number rule — money (unit '$', currency)
          // with its symbol, decimals and counts grouped, ids / PO numbers as stored.
          if (!fmt) {
            const shown = formatFieldNumber(val, col)
            if (shown) return <span className='block truncate tabular-nums'>{shown}</span>
          }
        } catch {
          /* fall through to default */
        }
      }
    }
    return <OverflowCellText text={String(val)} />
  }

  // Live rows per drawer relation — feeds the panel strip's rollup/formula
  // values so Allocated / Available react to allocation edits in real time.
  // MUST sit above the loading early-return, or the hook order shifts once
  // data arrives.

  // Hooks above the loading early-return (React #310 on prod 0.3.82).
  /** The selected saved rows' bases, pinned when the bulk dialog OPENS (army9
   *  b09 HIGH): the dialog can sit open while someone else saves one of those
   *  lines; a live refresh then moves the grid's read-time base forward and
   *  the Apply would have passed the mid-air check — Sudharsan's 6 overwritten
   *  by Bernard's 8, "Changes saved", nothing said to either. */
  const bulkBasesRef = useRef<Map<string, Promise<number | null>>>(new Map())

  // Grid search marks: every match inside the shown rows' DATA cells (the
  // leading select / drag / # / status cells and the actions cell skipped;
  // the row being edited is inputs, never marked).
  const gridSearchKey = useId()
  const gridLeadCells =
    (selectMode && activeView === 'original' && !readOnly ? 1 : 0) +
    (enableReorder && (rowOrderField || isNew || isPendingMode) ? 1 : 0) +
    (showLineNumbers ? 1 : 0) +
    (isNew || isPendingMode ? 1 : 0)
  useGridSearchHighlight(
    gridSearchKey,
    tableWrapRef,
    activeView === 'original' ? gridSearchWords : [],
    `tr[data-o2m-row]:not([data-o2m-editing]) > td:nth-child(n+${gridLeadCells + 1}):not(:last-child)`
  )
  // "/" while in this grid jumps to its search box (the root carries the marker only while
  // the box shows, so an inner grid without one hands the key to the grid around it).
  const gridRootRef = useRef<HTMLDivElement | null>(null)
  useGridSearchShortcut(gridRootRef, gridSearchInputRef, activeView === 'original')

  if (colsLoading || (!isNew && rowsLoading))
    return (
      <div className='py-3 text-center text-[12px] text-slate-400'>
        <Loader2 className='h-4 w-4 animate-spin inline' />
      </div>
    )

  const isEditingNew = editState?.rowId === 'new'

  // Same arithmetic as the empty-state colSpan below — reused for the nested
  // relation editor's expandable section row so it spans the full grid width.
  // EXACT header column count — every full-width row (editor panel, nested
  // rows, empty states) must span precisely this many cells. Under
  // `table-fixed` an overshooting colSpan is NOT clamped: the browser invents
  // a phantom column with the leftover width and no header cell, which reads
  // as a darker strip on the right of the header (reported from a host's dark theme).
  // Selection column renders only on the record's own rows (never in the
  // addendum view, which draws its own cells) — and it counts here.
  const selectColOn = selectMode && activeView === 'original' && !readOnly
  // Fixed columns: select 28, reorder 24, # 32, status 80, actions 80.
  const sizedGridMin = gridMinWidth(
    effectiveCols.map((c) => c.field),
    gridCols.widths,
    (selectColOn ? 28 : 0) +
      (enableReorder && (rowOrderField || isNew || isPendingMode) ? 24 : 0) +
      (showLineNumbers ? 32 : 0) +
      (isNew || isPendingMode ? 80 : 0) +
      80
  )
  const nestedColSpan =
    (selectColOn ? 1 : 0) +
    (enableReorder && (rowOrderField || isNew || isPendingMode) ? 1 : 0) +
    (showLineNumbers ? 1 : 0) +
    (isNew || isPendingMode ? 1 : 0) +
    effectiveCols.length +
    1
  // Which leading cell renders FIRST in a saved row — the "since you opened"
  // tick sits in it. Mirrors the header's cell order exactly.
  const firstLeadCell: 'select' | 'reorder' | 'num' | 'status' | 'data' = selectColOn
    ? 'select'
    : enableReorder && (rowOrderField || isPendingMode)
      ? 'reorder'
      : showLineNumbers
        ? 'num'
        : isPendingMode
          ? 'status'
          : 'data'
  const sinceTick = (id: string): ReactNode => {
    if (!sinceOpened) return null
    const tone = sinceOpened.added.has(id)
      ? 'bg-emerald-500'
      : sinceOpened.changed.has(id)
        ? 'bg-amber-500'
        : null
    if (!tone) return null
    return (
      <span
        aria-hidden='true'
        className={cn('pointer-events-none absolute inset-y-0 left-0 w-0.5', tone)}
      />
    )
  }

  /** The rows a person can SEE right now, in render order: saved rows within
   *  the render cap and not in a collapsed section (staged edits merged, staged
   *  deletes skipped), then the staged new rows. Drives arrow-key navigation,
   *  select-all and the bulk edit. */
  type RowTarget = {
    key: string
    kind: 'saved' | 'pending'
    row: Record<string, unknown>
    idx: number
  }

  // ── Grid search: which rows show ─────────────────────────────────────────
  // A row matches when every word appears in the text its visible cells
  // show (grid-search.tsx cellSearchTexts mirrors renderCell). Saved rows
  // that do not match hide; rows the server search found (partial grids)
  // show as found; the row being edited and lines added during the search
  // always show; unsaved rows follow pendingRowVisibility.
  const gridSearching = gridSearchWords.length > 0 && activeView === 'original'
  const formulaColumnText = (c: CMSField, row: Record<string, unknown>): string => {
    const o = parseJson<Record<string, unknown>>(c.options) ?? {}
    const formula = typeof o.column_formula === 'string' ? o.column_formula : ''
    if (!formula) return ''
    const rid = row.id != null ? String(row.id) : ''
    const asNumeric = (v: unknown) =>
      typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v
    const result = evaluateNumeric(formula, (ref) =>
      asNumeric(ref.includes('.') ? resolvedPathData?.rows[rid]?.[ref]?.value : row[ref])
    )
    if (result === null) return ''
    return `${result}\n${result.toLocaleString('en-US', numericIntlOptions(o, o.format as string | undefined))}`
  }
  const rowMatchesGridSearch = (row: Record<string, unknown>): boolean => {
    const parts: string[] = []
    for (const c of effectiveCols) {
      if (isSummaryCol(c)) continue
      if (c.interface === 'formula-column') {
        parts.push(formulaColumnText(c, row))
        continue
      }
      let val = row[c.field]
      if (c.computed_type === 'write' && c.computed_formula)
        val = evalClientFormula(c.computed_formula as string, row) ?? val
      const rel = m2oRelMap.get(c.field)
      const label =
        rel?.one_collection && val != null
          ? m2oDisplays[rel.one_collection]?.[String(val)]
          : undefined
      parts.push(...cellSearchTexts(c, val, { m2oLabel: label }))
    }
    return textMatchesWords(parts.join('\n'), gridSearchWords)
  }
  /** Saved rows that show, in render order, with their index in `rows` (line numbers). */
  const savedRowsShown: Array<{ row: Record<string, unknown>; ri: number }> = []
  let savedMatchCount = 0
  if (!isNew && activeView === 'original') {
    rows.forEach((row, ri) => {
      if (!gridSearching) {
        savedRowsShown.push({ row, ri })
        return
      }
      const id = String(row.id)
      const displayRow = pendingEdits.has(id) ? { ...row, ...pendingEdits.get(id) } : row
      const matches = searchExtraIds.has(id) || rowMatchesGridSearch(displayRow)
      if (matches) savedMatchCount++
      if (matches || editState?.rowId === id || searchKeepIdsRef.current.has(id))
        savedRowsShown.push({ row, ri })
    })
  }
  const pendingRowsVis = pendingRows.map((r, i) =>
    gridSearching
      ? pendingRowVisibility(r as Record<string, unknown>, {
          searching: true,
          matches: rowMatchesGridSearch(r as Record<string, unknown>),
          editing: editState?.rowId === `pending:${i}`
        })
      : ('show' as const)
  )
  const pendingMatchCount = gridSearching
    ? pendingRows.filter((r) => rowMatchesGridSearch(r as Record<string, unknown>)).length
    : 0
  const keptUnsavedCount = pendingRowsVis.filter((v) => v === 'dim').length
  const savedRowsRendered = savedRowsShown.slice(0, renderCap)
  const gridSavedTotal = gridPartial ? (gridChildTotal ?? rawRows.length) : rawRows.length
  const gridSearchAvailable =
    activeView === 'original' &&
    (gridPartial ||
      rawRows.length + pendingRows.length > GRID_SEARCH_MIN_ROWS ||
      gridSearch.trim() !== '')
  const gridSearchBox = gridSearchAvailable ? (
    <GridSearchBox
      value={gridSearch}
      onChange={setGridSearch}
      inputRef={gridSearchInputRef}
      searching={gridSearching}
      shown={savedMatchCount + pendingMatchCount}
      total={gridSavedTotal + pendingRows.length}
      loaded={gridPartial ? rawRows.length : null}
      loadedOf={gridPartial ? gridSavedTotal : null}
      loading={serverSearch.loading}
      error={serverSearch.error}
      onRetry={serverSearch.retry}
      moreMatches={
        serverSearch.total != null && serverSearch.rows
          ? serverSearch.total - serverSearch.rows.length
          : null
      }
      keptUnsaved={keptUnsavedCount}
    />
  ) : null

  const visibleRowTargets = (): RowTarget[] => {
    const out: RowTarget[] = []
    if (activeView !== 'original') return out
    if (!isNew) {
      for (const { row: r, ri } of savedRowsRendered) {
        const id = String(r.id)
        if (pendingDeletes.has(id)) continue
        if (sectionsActive && !gridSearching) {
          const sec = sectionOf(r)
          if (sec !== null && collapsedSections.has(sec)) continue
        }
        out.push({
          key: id,
          kind: 'saved',
          row: pendingEdits.has(id) ? { ...r, ...pendingEdits.get(id) } : r,
          idx: ri
        })
      }
    }
    pendingRows.forEach((r, i) => {
      if (pendingRowsVis[i] === 'hide') return
      out.push({ key: `pending:${i}`, kind: 'pending', row: r, idx: i })
    })
    return out
  }
  const selectableKeys = selectColOn ? visibleRowTargets().map((t) => t.key) : []
  const allVisibleSelected =
    selectableKeys.length > 0 && selectableKeys.every((k) => selectedIds.has(k))
  const selectedTargets = selectColOn
    ? visibleRowTargets().filter((t) => selectedIds.has(t.key))
    : []

  /** Does the open editor hold anything the row doesn't? Computed columns are
   *  ignored (startEdit re-derives them); staged relation keys count when
   *  they carry something. */
  const editDraftDirty = (): boolean => {
    const cur = editStateRef.current
    if (!cur) return false
    if (cur.rowId === 'new') return true
    const base = visibleRowTargets().find((t) => t.key === cur.rowId)?.row ?? {}
    for (const [k, v] of Object.entries(cur.draft)) {
      if (k.startsWith('__')) {
        if (Array.isArray(v) ? v.length > 0 : v != null && typeof v === 'object')
          if (JSON.stringify(v) !== JSON.stringify(EMPTY_NESTED_OPS)) return true
        continue
      }
      if (computedWriteFields.has(k)) continue
      if (!displayCols.some((c) => c.field === k)) continue
      if (String(v ?? '') !== String(base[k] ?? '')) return true
    }
    return false
  }

  /** Split mode: ArrowUp/ArrowDown walk the rows. A dirty editor commits
   *  first (exactly like the outside-click commit); a row that refuses to
   *  close — missing required field, unique conflict — keeps the selection. */
  const moveSelection = async (delta: 1 | -1) => {
    const cur = editStateRef.current
    if (!cur || cur.rowId === 'new') return
    const targets = visibleRowTargets()
    const i = targets.findIndex((t) => t.key === cur.rowId)
    if (i < 0) return
    const j = i + delta
    if (j < 0 || j >= targets.length) return
    if (editDraftDirty()) {
      const ok = await saveEdit()
      if (!ok) return
    } else {
      cancelEdit()
    }
    const next = targets[j]
    if (next.kind === 'pending') startPendingEdit(next.row, next.idx)
    else startEdit(next.row)
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-o2m-row="${relatedCollection}:${next.key}"]`
      )
      if (!el) return
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'nearest' })
    }, 0)
  }
  moveSelectionRef.current = moveSelection

  /** Bulk lines edit: the touched values land on every selected row, each
   *  row's rules re-run per touched field exactly as a live edit would
   *  (probe → changed_field passes, auto targets blanked, locks honoured), and
   *  the result goes out through the grid's OWN write path for its mode. */
  async function applyBulkEdit(
    touched: Record<string, unknown>,
    more?: { multiply?: Record<string, number> }
  ) {
    const pinned = bulkBasesRef.current
    await applyValuesToTargets(
      touched,
      visibleRowTargets().filter((t) => selectedIds.has(t.key)),
      {
        clearSelection: true,
        noun: 'row',
        baseOf: (id) => pinned.get(id),
        multiply: more?.multiply
      }
    )
    bulkBasesRef.current = new Map()
  }
  function openBulkEdit() {
    bulkBasesRef.current =
      isNew || readOnly
        ? new Map()
        : snapshotRowBases(
            rowBases,
            [...selectedIds].filter((k) => !k.startsWith('pending:'))
          )
    setBulkEditOpen(true)
  }
  /** Every row the grid holds (saved minus staged deletes, then pending) —
   *  collapsed sections and rows past the render cap included. */
  const allRowTargets = (): RowTarget[] => {
    const out: RowTarget[] = []
    if (activeView !== 'original') return out
    if (!isNew) {
      rows.forEach((r, ri) => {
        const id = String(r.id)
        // A row a grid search brought in is not one of "all" the loaded rows.
        if (pendingDeletes.has(id) || searchExtraIds.has(id)) return
        out.push({
          key: id,
          kind: 'saved',
          row: pendingEdits.has(id) ? { ...r, ...pendingEdits.get(id) } : r,
          idx: ri
        })
      })
    }
    pendingRows.forEach((r, i) => {
      out.push({ key: `pending:${i}`, kind: 'pending', row: r, idx: i })
    })
    return out
  }
  async function applyValuesToTargets(
    touchedAll: Record<string, unknown>,
    targets: RowTarget[],
    opts: {
      clearSelection: boolean
      noun: 'row' | 'line'
      /** Per saved row, the base its write is judged against — pinned when
       *  the person's dialog opened (army9 b09 HIGH). Absent = the base of the
       *  read the grid shows now (an instant action, nothing held open). */
      baseOf?: (rowId: string) => Promise<number | null> | undefined
      /** Number fields scaled per row (bulk-multiply.ts): each row's own figure × the factor. */
      multiply?: Record<string, number>
    }
  ) {
    const allKeys = [...new Set([...Object.keys(touchedAll), ...Object.keys(opts.multiply ?? {})])]
    if (allKeys.length === 0 || targets.length === 0) return
    const typeOf = (f: string) => cols.find((c) => c.field === f)?.type
    const ruleTargetKeys = (rowRules ?? [])
      .filter((r) => (r as { target_type?: string }).target_type !== 'lock')
      .map((r) => (r as { target_field: string }).target_field)
      .filter((k) => typeof k === 'string' && k.length > 0 && k !== 'id')
    const writableKeys = new Set([
      ...displayCols.map((c) => c.field).filter((k) => !k.includes('.') && !k.startsWith('__')),
      ...ruleTargetKeys
    ])
    const plan: Array<{ t: RowTarget; changes: Record<string, unknown> }> = []
    for (const t of targets) {
      // This row's values: the set ones, plus its own figures multiplied (a row with no figure
      // in a multiplied field leaves that field as it is).
      const touched = rowValues(touchedAll, opts.multiply, t.row, typeOf)
      const keys = Object.keys(touched)
      let cur = applyComputedFields({ ...t.row, ...touched })
      let locks: string[] = []
      let expected: Record<string, unknown> | undefined
      if (rowRules?.length) {
        try {
          const probe = await client.request<{
            locks?: string[]
            expected?: Record<string, unknown>
            provenance?: Record<string, RuleProvenance>
          }>(
            post('/field-rules/evaluate', {
              collection: relatedCollection,
              data: t.row,
              locks_only: true,
              probe: true,
              parent_context: buildParentCtx(),
              parent_collection: parentCollection,
              row_rules: rowRules
            })
          )
          locks = probe.locks ?? []
          expected = probe.expected
        } catch {
          /* rules stay unknown for this row — the server still enforces locks */
        }
        for (const k of keys) {
          if (locks.includes(k)) continue
          const autoFields = autoTargetsFor(k, { ...t.row }, expected)
          const evalData: Record<string, unknown> = { ...cur }
          for (const f of autoFields) evalData[f] = null
          try {
            const res = await client.request<{
              updates?: Record<string, unknown>
              locks?: string[]
              expected?: Record<string, unknown>
              provenance?: Record<string, RuleProvenance>
            }>(
              post('/field-rules/evaluate', {
                collection: relatedCollection,
                data: evalData,
                changed_field: k,
                probe: true,
                parent_context: buildParentCtx(),
                parent_collection: parentCollection,
                row_rules: rowRules
              })
            )
            const fresh: Record<string, unknown> = {}
            for (const [uk, uv] of Object.entries(res.updates ?? {})) {
              if (uk in touched) continue
              fresh[uk] = uv
            }
            for (const f of autoFields) if (!(f in fresh) && !(f in touched)) fresh[f] = null
            cur = applyComputedFields({ ...cur, ...fresh })
            locks = res.locks ?? locks
            expected = res.expected ?? expected
          } catch {
            /* a rule pass that fails leaves the touched value as typed */
          }
        }
      }
      const changes: Record<string, unknown> = {}
      for (const k of keys) if (!locks.includes(k)) changes[k] = touched[k] ?? null
      for (const [k, v] of Object.entries(cur)) {
        if (k in changes || k === 'id' || k === manyField) continue
        if (computedWriteFields.has(k) || !writableKeys.has(k)) continue
        if (String(v ?? '') !== String(t.row[k] ?? '')) changes[k] = v
      }
      plan.push({ t, changes })
    }
    const finish = (applied: number, failed: string[]) => {
      if (opts.clearSelection) setSelectedIds(new Set())
      const noun = applied === 1 ? opts.noun : `${opts.noun}s`
      if (failed.length)
        toast.error(
          `Applied to ${applied} ${noun} — ${failed.length} failed: ${failed.slice(0, 3).join('; ')}`
        )
      else toast.success(`Applied to ${applied} ${noun}`)
    }
    if ((isNew || isPendingMode) && staging) {
      let applied = 0
      for (const { t, changes } of plan) {
        if (Object.keys(changes).length === 0) continue
        if (t.kind === 'pending')
          staging.updateRow(relatedCollection, manyField, t.idx, {
            ...(pendingRows[t.idx] ?? t.row),
            ...changes
          })
        else {
          // The base the record Save judges this line against: the one pinned
          // when the dialog opened, else the read the grid shows. A save by
          // someone else while the dialog was open is then a 409 on Save —
          // the Theirs / Mine chooser — never a silent overwrite.
          const pinned = (await opts.baseOf?.(t.key)) ?? null
          staging.queueEdit(relatedCollection, manyField, t.key, {
            ...changes,
            ...(pinned != null && pinned > 0 ? { __base_revision: pinned } : stagedBase(t.key))
          })
        }
        applied++
      }
      finish(applied, [])
      return
    }
    // Immediate mode: one PATCH per saved row, in order. A change-reason
    // challenge pauses the run; the reason then rides every remaining write.
    let applied = 0
    const failed: string[] = []
    const undoRows: Array<{
      id: string
      before: Record<string, unknown>
      after: Record<string, unknown>
    }> = []
    const writeFrom = async (start: number, reason?: string): Promise<void> => {
      for (let i = start; i < plan.length; i++) {
        const { t, changes } = plan[i]
        if (Object.keys(changes).length === 0) continue
        if (t.kind === 'pending') {
          staging?.updateRow(relatedCollection, manyField, t.idx, {
            ...(pendingRows[t.idx] ?? t.row),
            ...changes
          })
          applied++
          continue
        }
        try {
          // Against the base the grid read the line at (H4): a line someone
          // else changed meanwhile waits in the chooser, not overwritten.
          const written = await writeRowRef.current(
            `/items/${relatedCollection}/${t.key}${pCtx}`,
            t.key,
            reason ? { ...changes, _change_reason: reason } : changes,
            opts.baseOf?.(t.key)
          )
          if (written) {
            applied++
            undoRows.push({
              id: t.key,
              before: Object.fromEntries(
                Object.keys(changes).map((k) => [k, plainCellValue(t.row[k])])
              ),
              after: changes
            })
          }
        } catch (err) {
          const challenge = reason ? null : changeReasonChallenge(err)
          if (challenge) {
            // writeFrom(i, reason) resumes here and finishes the run itself;
            // rows written before the challenge are already on the server.
            setCrChallenge({ challenge, retry: (r: string) => writeFrom(i, r) })
            qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
            return
          }
          failed.push(`#${t.key} ${userErrorMessage(err, 'failed')}`)
        }
      }
      flushConflicts()
      qc.invalidateQueries({ queryKey: ['o2m-rows', relatedCollection, manyField, parentId] })
      if (undoRows.length > 0)
        noteUndo({
          kind: 'edit',
          rows: undoRows,
          label:
            undoRows.length === 1
              ? `Edited ${lineLabelOf(rows, undoRows[0].id, rowOrderField).toLowerCase()}`
              : `Edited ${undoRows.length} ${opts.noun}s`
        })
      finish(applied, failed)
    }
    await writeFrom(0)
  }
  applyFieldToAllRef.current = (target, value) =>
    applyValuesToTargets({ [target]: value }, allRowTargets(), {
      clearSelection: false,
      noun: 'line'
    })
  gridReadyRef.current = true
  if (pendingApplyRef.current) {
    const p = pendingApplyRef.current
    pendingApplyRef.current = null
    // Past the loading early-return: rows are here. Run after this render
    // commits so the staging state updates land on a settled grid.
    window.setTimeout(() => void applyFieldToAllRef.current(p.target, p.value), 0)
  }

  /**
   * Wide grids are unreadable to edit in place: a dozen columns squeezed into
   * table cells leaves each input a few characters wide, with the header row as
   * the only clue to what you are typing into. When a row is being edited it is
   * lifted out of the table into a full-width panel — every field labelled, at
   * a workable size, in the row's own space.
   *
   * The SAME field components render in both modes, so validation, cascades,
   * pickers and blur-to-save behave identically; only the container changes.
   * Narrow grids keep the inline editor, where tabbing across a row is faster
   * than reading a form.
   */
  // Threshold, not configuration: the panel earns its place exactly when a row
  // stops fitting readably across the table, which is what column count tells
  // us. Narrow grids keep the inline editor.
  // A phone always gets the panel, which it opens as a bottom sheet: a row of inputs across a
  // sideways-scrolling grid puts most of them, and Save, off screen (bids walk I4).
  const rowEditorMode: 'panel' | 'inline' | 'split' = splitMode
    ? 'split'
    : isPhone || effectiveCols.filter((c) => !isSummaryCol(c)).length >= 6
      ? 'panel'
      : 'inline'

  /** Short human handle for the row being edited, for the panel header — the
   *  first text-ish column that has a value, else the row id. */
  const rowIdentityLabel = (row: Record<string, unknown>): string => {
    // The collection's display template wins: it is what an admin configured
    // this row to be called, and the heuristic below deliberately skips bare
    // numbers (an FK id or an amount reads as a mystery), which would
    // otherwise reduce a perfectly good "2026" to "#6423129".
    const tmpl = ownCollectionMeta?.display_template
    if (tmpl) {
      // An empty template part leaves bare separators ("Line 1 · · Line 1", "· Line"): drop them.
      const rendered = cleanLineLabel(applyDisplayTemplate(tmpl, row))
      if (rendered && rendered !== '-' && rendered !== String(row.id ?? ''))
        return rendered.length > 60 ? `${rendered.slice(0, 60)}…` : rendered
    }
    for (const c of effectiveCols) {
      if (isSummaryCol(c)) continue
      const v = row[c.field]
      // A bare number is an FK id or a typed amount, not an identity —
      // showing it reads as a mystery ("Line 1 · 2").
      if (typeof v === 'string' && v.trim() !== '' && !/^-?\d+(\.\d+)?$/.test(v.trim()))
        return v.length > 60 ? `${v.slice(0, 60)}…` : v
    }
    return row.id != null ? `#${row.id}` : 'New line'
  }

  /** Derived or non-editable in the panel: shown as a value, ordered last. */
  /**
   * The row's nested relation editors (e.g. a line's unit allocations). Same
   * markup whether it sits in its own table row (inline mode) or inside the
   * elevated panel — a row's children belong with the row being edited, not
   * stranded in a strip below it.
   */
  /** Overlay the draft with LIVE values: client-side rollups summed from the
   *  drawer's current rows, so dependent formulas recompute per keystroke.
   *  `useLive: false` (collapsed rows) reads only the row's OWN staged
   *  `__o2m_<field>` members — drawerLiveRows belongs to whichever row's
   *  drawer is currently mounted and would leak across rows. */
  const liveOverlayDraft = (
    draft: Record<string, unknown>,
    opts?: { rowKey?: string }
  ): Record<string, unknown> => {
    const rowKey = opts?.rowKey ?? '__new__'
    const overlay = { ...draft }
    for (const c of effectiveCols) {
      if (c.computed_type !== 'rollup' || !c.computed_formula) continue
      let cfg: {
        sources?: Array<{ related_collection?: string; aggregate?: string; value_field?: string }>
      } | null = null
      try {
        const parsed = JSON.parse(String(c.computed_formula))
        cfg = parsed?.sources ? parsed : { sources: [parsed] }
      } catch {
        continue
      }
      let total: number | null = null
      for (const src of cfg?.sources ?? []) {
        // Heuristic match: the drawer field usually IS the related collection
        // name; a single-drawer grid matches by default.
        const relFields = (drawerRelations ?? []).map((d) => (typeof d === 'string' ? d : d.field))
        const relField =
          relFields.find((f) => f === src.related_collection) ??
          (relFields.length === 1 ? relFields[0] : undefined)
        const staged = relField
          ? (draft[`__o2m_${relField}`] as Array<Record<string, unknown>> | undefined)
          : undefined
        const liveRows = (relField ? drawerLiveRows[`${rowKey}|${relField}`] : undefined) ?? staged
        if (!liveRows) continue
        const agg = src.aggregate ?? 'sum'
        if (agg === 'count') total = (total ?? 0) + liveRows.length
        else {
          const vals = liveRows
            .map((r) => Number(r[src.value_field ?? ''] ?? 0))
            .filter(Number.isFinite)
          if (agg === 'sum') total = (total ?? 0) + vals.reduce((a, b) => a + b, 0)
          else if (agg === 'avg')
            total = (total ?? 0) + (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0)
          else if (agg === 'min') total = (total ?? 0) + (vals.length ? Math.min(...vals) : 0)
          else if (agg === 'max') total = (total ?? 0) + (vals.length ? Math.max(...vals) : 0)
        }
      }
      if (total != null) overlay[c.field] = total
    }
    // Computed-write fields feed dependent formulas at their LIVE value too
    // (amount = price × quantity must move before Available can).
    for (const c of effectiveCols) {
      if (c.computed_type === 'write' && c.computed_formula) {
        const v = evalClientFormula(c.computed_formula as string, overlay)
        if (v != null) overlay[c.field] = v
      }
    }
    return overlay
  }

  const renderDrawerRelations = (rowId: string | undefined, draft: Record<string, unknown>) => {
    if (!drawerRelations || drawerRelations.length === 0) return null
    return (
      <div className='mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-border'>
        {drawerRelations.map((dr) => {
          const relField = typeof dr === 'string' ? dr : dr.field
          const relHint = typeof dr === 'string' ? undefined : dr.hint
          const relMatch = typeof dr === 'string' ? undefined : dr.match
          const matched = relMatch
            ? buildMatchedDrawer(relMatch, draft, parentId, parentDraftCtx?.draft)
            : null
          return (
            <NestedRelationEditor
              key={relField}
              parentCollection={relatedCollection}
              relationField={relField}
              parentRowId={rowId ?? null}
              parentDraft={draft}
              hint={relHint}
              onRowsChange={(liveRows) =>
                setDrawerLiveRows((prev) => ({
                  ...prev,
                  [`${rowId ?? '__new__'}|${relField}`]: liveRows
                }))
              }
              outerGridInvalidateKey={['o2m-rows', relatedCollection, manyField, parentId]}
              {...(relMatch
                ? {
                    matchCollection: relMatch.collection,
                    matchQuery: matched?.query ?? null,
                    matchSeed: matched?.seed ?? {},
                    // #735 — a saved line in a pending grid stages its matched
                    // rows with the line's queued edit, like the FK mode.
                    ...(rowId && isPendingMode
                      ? {
                          deferred: true,
                          stagedOps:
                            (draft[`__nested_ops_${relField}`] as NestedOps | undefined) ??
                            EMPTY_NESTED_OPS,
                          onStagedOpsChange: (ops: NestedOps) =>
                            setDraftField(`__nested_ops_${relField}`, ops)
                        }
                      : {})
                  }
                : !rowId
                  ? {
                      // UNSAVED row: members stage under __o2m_<field> in the
                      // row draft — the null-parentRowId path the editor
                      // actually reads. deferred/stagedOps is the SAVED-row
                      // pending mechanism; passing it here made Add silently
                      // drop entries (save() fell into the stagedMembers
                      // branch with no callback wired).
                      stagedMembers:
                        (draft[`__o2m_${relField}`] as Record<string, unknown>[] | undefined) ?? [],
                      onStagedChange: (members: Record<string, unknown>[]) =>
                        setDraftField(`__o2m_${relField}`, members)
                    }
                  : isPendingMode
                    ? {
                        deferred: true,
                        stagedOps:
                          (draft[`__nested_ops_${relField}`] as NestedOps | undefined) ??
                          EMPTY_NESTED_OPS,
                        onStagedOpsChange: (ops: NestedOps) =>
                          setDraftField(`__nested_ops_${relField}`, ops)
                      }
                    : {})}
            />
          )
        })}
      </div>
    )
  }

  const isPanelReadOnly = (c: CMSField): boolean =>
    (c.computed_type === 'write' && !!c.computed_formula) ||
    c.interface === 'formula-column' ||
    c.interface === 'match-agg-column' ||
    c.interface === 'relation-path' ||
    !!c.readonly ||
    adminOnlyLocked(c) ||
    isSummaryCol(c)

  type RowEditorArgs = {
    identity: ReactNode
    draft: Record<string, unknown>
    rowId?: string
    saveLabel: string
    drawer?: ReactNode
    onDelete?: (e: React.MouseEvent) => void
    /** Docked (split) placement: the container owns the chrome. */
    bare?: boolean
    /** Inside the phone sheet (PhoneRowEditorSheet): it owns the title and the buttons. */
    phone?: boolean
  }
  const renderRowEditorBody = (args: RowEditorArgs) => (
    <div
      className={
        args.phone
          ? undefined
          : args.bare
            ? 'px-4 py-3'
            : 'my-1.5 rounded-lg border border-nvr-cyan/40 bg-white px-4 py-3 shadow-[0_6px_24px_-8px_rgba(15,23,42,0.35)] ring-1 ring-nvr-cyan/15 dark:border-nvr-cyan/30 dark:bg-card'
      }
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className={cn(
          'mb-3 flex items-center justify-between gap-3 border-b border-slate-100 pb-2 dark:border-border',
          args.phone && 'hidden'
        )}
      >
        <div className='min-w-0 truncate text-[12px] font-medium text-slate-700 dark:text-slate-200'>
          {args.identity}
        </div>
        <div className='flex shrink-0 items-center gap-1.5'>
          {args.onDelete && (
            <button
              type='button'
              onClick={args.onDelete}
              className='rounded px-2 py-1 text-[11px] text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/20'
            >
              Delete
            </button>
          )}
          <button
            type='button'
            onClick={cancelEdit}
            className='rounded px-2 py-1 text-[11px] text-slate-500 transition-colors hover:bg-slate-100 dark:hover:bg-muted'
          >
            Cancel
          </button>
          <button
            type='button'
            disabled={saving}
            onClick={saveEdit}
            className='rounded bg-nvr-cyan px-3 py-1 text-[11px] font-medium text-white transition-[filter] hover:brightness-110 disabled:opacity-50'
          >
            {saving ? 'Saving…' : args.saveLabel}
          </button>
        </div>
      </div>
      {/* Derived values are what this row COMPUTES TO, not something to fill
            in — as inputs' neighbours they read like fields left blank. They
            get their own strip above the form, the way a record's header
            summarises it. */}
      {(() => {
        // The derived-values strip is PRESET-INDEPENDENT: a preset narrows
        // the table's columns, but the panel always summarises what the row
        // computes to (Line $, Allocated, Available) — hiding Allocated
        // from the "Line" view must not strip it from the editor.
        const stripCols = [
          ...displayCols.filter(isPanelReadOnly),
          ...effectiveCols.filter((c) => isSummaryCol(c))
        ]
        return (
          stripCols.length > 0 &&
          (() => {
            const overlay = liveOverlayDraft(args.draft, { rowKey: args.rowId ?? '__new__' })
            return (
              <div className='mb-3 flex flex-wrap items-stretch gap-x-6 gap-y-2 rounded-md bg-slate-50/80 px-3 py-2 dark:bg-muted/40'>
                {stripCols.map((c) => {
                  const label = c.label || titleCase(c.field)
                  const isComputedWrite = c.computed_type === 'write' && !!c.computed_formula
                  // options may arrive as a JSON string — parse like renderCell does
                  const colOpts = c.options
                    ? ((typeof c.options === 'string'
                        ? (() => {
                            try {
                              return JSON.parse(c.options as string)
                            } catch {
                              return {}
                            }
                          })()
                        : c.options) as Record<string, unknown>)
                    : {}
                  const colFormula =
                    typeof colOpts.column_formula === 'string' ? colOpts.column_formula : ''
                  const liveFormulaVal =
                    c.interface === 'formula-column' && colFormula
                      ? evaluateNumeric(colFormula, (ref) =>
                          ref.includes('.')
                            ? resolvedPathData?.rows[args.rowId ?? '']?.[ref]?.value
                            : overlay[ref]
                        )
                      : null
                  return (
                    <div key={c.field} className='flex min-w-0 flex-col justify-start'>
                      <span className='text-[10px] font-medium uppercase tracking-wide text-slate-400'>
                        {label}
                      </span>
                      <span className='mt-0.5 truncate text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                        {isComputedWrite ? (
                          renderCell(c, overlay[c.field] ?? args.draft[c.field])
                        ) : liveFormulaVal != null ? (
                          <span className='tabular-nums'>
                            {liveFormulaVal.toLocaleString(
                              'en-US',
                              numericIntlOptions(colOpts, colOpts.format as string | undefined)
                            )}
                          </span>
                        ) : c.computed_type === 'rollup' ? (
                          renderCell(c, overlay[c.field] ?? args.draft[c.field], args.rowId)
                        ) : isSummaryCol(c) ? (
                          summaryCellValue(c, args.draft, true)
                        ) : (
                          renderCell(c, args.draft[c.field], args.rowId)
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
            )
          })()
        )
      })()}
      {renderRemoteRowStrip(args.rowId)}
      <div
        className='grid items-start gap-x-4 gap-y-3'
        style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}
      >
        {effectiveCols
          .filter((c) => !isPanelReadOnly(c))
          .map((c) => {
            const isComputedWrite = c.computed_type === 'write' && !!c.computed_formula
            // A raw column name (LINE_TYPE, SUPPLIER_ITEM) is the table's
            // shorthand; a labelled form should read like prose.
            const label = c.label || titleCase(c.field)
            // Interfaces that only ever DISPLAY a derived value: rendering an
            // input for them offers an edit that goes nowhere.
            const displayOnlyIface =
              c.interface === 'formula-column' ||
              c.interface === 'match-agg-column' ||
              c.interface === 'relation-path'
            if (isSummaryCol(c)) {
              return (
                <div key={c.field} className='flex min-w-0 flex-col gap-1'>
                  <span className='text-[10px] font-medium uppercase tracking-wide text-slate-400'>
                    {label}
                  </span>
                  <div className='text-[12px] text-slate-500'>
                    {summaryCellValue(c, args.draft, true)}
                  </div>
                </div>
              )
            }
            const isRequiredMiss = !!editState?.missing?.includes(c.field)
            const isMissing = isRequiredMiss || !!editState?.invalid?.includes(c.field)
            const cellMessage = editState?.invalid?.includes(c.field)
              ? editState?.messages?.[c.field]
              : undefined
            const labelId = lineCellId(c.field, 'label')
            const errorId = lineCellId(c.field, 'error')
            const a11y = {
              required: !!c.required,
              hasError: isMissing,
              errorId,
              describe: !!cellMessage
            }
            return (
              <div
                key={c.field}
                id={lineCellId(c.field, 'cell')}
                ref={(el) => nameFieldControl(el, labelId, a11y)}
                data-grid-cell={cellKey(args.rowId, c.field)}
                className={cn(
                  'flex min-w-0 flex-col gap-1',
                  isMissing &&
                    'rounded-md [&_input]:border-red-400 [&_input]:ring-1 [&_input]:ring-red-300 [&_button]:border-red-400 [&_button]:ring-1 [&_button]:ring-red-300 dark:[&_input]:border-red-600 dark:[&_input]:ring-red-800 dark:[&_button]:border-red-600 dark:[&_button]:ring-red-800'
                )}
              >
                <span
                  className={cn(
                    'flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide',
                    isMissing ? 'text-red-600 dark:text-red-400' : 'text-slate-400'
                  )}
                >
                  <span id={labelId}>{label}</span>
                  {(() => {
                    const m =
                      args.rowId && partnerMarkFor(args.rowId, c.field, args.draft[c.field], false)
                    return m ? (
                      <span className='normal-case tracking-normal'>
                        <PartnerNeedBadge field={c.field} mark={m} />
                      </span>
                    ) : null
                  })()}
                  {isRequiredMiss && (
                    <span className='ml-1 normal-case tracking-normal'>· required</span>
                  )}
                  {(() => {
                    const prov = ruleProvenance(c.field)
                    if (!prov) return null
                    const rel = m2oRelMap.get(c.field)
                    const labelOf = (v: unknown) =>
                      (rel?.one_collection
                        ? m2oDisplays[rel.one_collection]?.[String(v)]
                        : undefined) ?? String(v)
                    const fieldLabel = (f: string) =>
                      displayCols.find((x) => x.field === f)?.label ?? f.replace(/_/g, ' ')
                    return (
                      <RuleProvenanceChip
                        kind={prov}
                        provenance={editState?.provenance?.[c.field]}
                        labelOf={labelOf}
                        fieldLabel={fieldLabel}
                        relatedCollection={rel?.one_collection ?? null}
                        onReset={
                          prov === 'overridden' && !readOnly && !editState?.locks?.includes(c.field)
                            ? () => resetToAuto(c.field)
                            : undefined
                        }
                      />
                    )
                  })()}
                </span>
                {isComputedWrite ? (
                  <div className='text-[12px] italic text-slate-500'>
                    {renderCell(
                      c,
                      evalClientFormula(c.computed_formula as string, args.draft) ??
                        args.draft[c.field]
                    )}
                  </div>
                ) : displayOnlyIface ||
                  c.readonly ||
                  adminOnlyLocked(c) ||
                  editState?.locks?.includes(c.field) ||
                  closedLockedCell(c.field, args.draft) ? (
                  <div
                    className='text-[12px] text-slate-500'
                    data-compare-locked={
                      closedLockedCell(c.field, args.draft) ? c.field : undefined
                    }
                    data-tip={
                      editState?.locks?.includes(c.field)
                        ? lockReasonText(c.field)
                        : closedLockedCell(c.field, args.draft)
                          ? compareData?.closed_locked_message ||
                            'This month is closed — only reconciling it to the actual is allowed'
                          : undefined
                    }
                  >
                    {renderCell(c, args.draft[c.field], args.rowId)}
                  </div>
                ) : editState?.locksPending && lockTargets.has(c.field) ? (
                  // A lock rule may apply to this field; its first evaluation
                  // hasn't answered yet. Hold input for that beat rather than
                  // accept a value the lock would then silently drop.
                  <div
                    className='h-9 animate-pulse rounded-md border border-dashed border-border bg-[hsl(var(--nvr-skeleton))] px-2 text-[11px] leading-9 text-slate-400'
                    data-tip='Checking whether this field is locked for this row…'
                  >
                    {renderCell(c, args.draft[c.field], args.rowId)}
                  </div>
                ) : (
                  <FieldRenderer
                    field={
                      { ...c, sort: c.sort ?? 0 } as Parameters<typeof FieldRenderer>[0]['field']
                    }
                    value={args.draft[c.field] ?? null}
                    onChange={(v) => setDraftField(c.field, v)}
                    relations={childRelations}
                    collection={relatedCollection}
                    itemId={args.rowId ?? 'new'}
                    cascadeFilter={fieldCascadeFilters[c.field]}
                    narrowedBy={fieldCascadeNarrowed[c.field]}
                    pinnedOption={pinnedOptionFor(c.field, args.draft)}
                  />
                )}
                {/* What actually landed for this cell, while the plan is being typed. */}
                {compareData &&
                  compareData.columns.includes(c.field) &&
                  (() => {
                    const cmpRow = compareRowFor(compareData, args.draft)
                    const actual = cmpRow?.values[c.field]
                    const closed = compareColumnClosed(
                      compareData,
                      args.draft[compareData.key_field],
                      c.field
                    )
                    return (
                      <div
                        data-compare-editor-hint={c.field}
                        className='mt-1 flex items-center gap-1 text-[11px] text-slate-500 dark:text-muted-foreground'
                      >
                        <span className='font-mono text-[9px] uppercase tracking-wide text-slate-400'>
                          {compareData.label}
                        </span>
                        <span className='tabular-nums font-medium text-slate-700 dark:text-slate-200'>
                          {actual == null ? '—' : fmtMoney(actual)}
                        </span>
                        {closed && (
                          <span
                            className='inline-flex items-center gap-0.5 text-[10px] uppercase tracking-wide text-slate-400'
                            data-tip={
                              compareData.closed_locked && viewerIsAdmin
                                ? `${compareData.closed_rule ?? ''} A change here needs a reason.`.trim()
                                : compareData.closed_rule
                            }
                          >
                            <Lock className='h-2.5 w-2.5' aria-hidden='true' /> closed
                          </span>
                        )}
                        {closed && !readOnly && (
                          <ReconcileAction
                            data={compareData}
                            rowKey={args.draft[compareData.key_field]}
                            column={c.field}
                            columnLabel={compareLabelFor(c)}
                            plannedRow={args.draft}
                            actual={actual ?? 0}
                            variant='button'
                            onApply={(patchValues, reason) =>
                              setDraftFields({ ...patchValues, _change_reason: reason })
                            }
                          />
                        )}
                      </div>
                    )
                  })()}
                {cellMessage && (
                  <p
                    id={errorId}
                    role='alert'
                    data-line-cell-error={c.field}
                    className='text-[11.5px] leading-snug text-red-600 dark:text-red-400'
                  >
                    {cellMessage}
                  </p>
                )}
              </div>
            )
          })}
      </div>
      {spreadRemaining && spreadRemaining.fields?.length > 0 && !readOnly && (
        <SpreadRemainingAction
          config={spreadRemaining}
          draft={args.draft}
          remaining={evaluateNumeric(spreadRemaining.remaining, resolveGridToken)}
          onApply={setDraftFields}
          closedFields={
            compareData
              ? new Set(
                  spreadRemaining.fields.filter((f) =>
                    compareColumnClosed(compareData, args.draft[compareData.key_field], f)
                  )
                )
              : undefined
          }
          shapeSource={(() => {
            // "Like <previous key>": the grid row whose series key is one
            // below this row's (the previous year), when it has any shape.
            if (!compareData) return null
            const k = Number(args.draft[compareData.key_field])
            if (!Number.isFinite(k)) return null
            const prev = rows.find((r) => Number(r[compareData.key_field]) === k - 1)
            if (!prev) return null
            const values: Record<string, number> = {}
            let any = false
            for (const f of spreadRemaining.fields) {
              const v = Number(prev[f]) || 0
              values[f] = v
              if (v > 0) any = true
            }
            return any ? { label: `Like ${k - 1}`, values } : null
          })()}
        />
      )}
      {rowMatchPanel &&
        args.rowId &&
        !args.rowId.startsWith('pending:') &&
        args.rowId !== 'new' && (
          <RowMatchPanel config={rowMatchPanel} result={rowMatches.byRow.get(args.rowId)} />
        )}
      {args.drawer}
    </div>
  )
  // Spans EVERY column — the leading grip/number/status cells are hidden
  // while the panel renders (the panel header already says "Line N · …"),
  // so nothing pushes the form to the right.
  // On a phone the panel would be a row of a grid that scrolls sideways at the grid's full width
  // (bids walk I4: Save at x=1012 on a 390 px screen) — it opens as a bottom sheet instead, and
  // the row keeps only its name behind it.
  const renderRowEditorPanel = (args: RowEditorArgs) =>
    isPhone ? (
      <td colSpan={nestedColSpan} className='p-0'>
        <div className='sticky left-0 w-fit max-w-[calc(100vw-4rem)] truncate px-3 py-2 text-[12px] font-medium text-nvr-navy dark:text-nvr-cyan'>
          {args.identity}
        </div>
        <PhoneRowEditorSheet
          title={args.identity}
          saveLabel={args.saveLabel}
          saving={saving}
          onSave={() => void saveEdit()}
          onCancel={cancelEdit}
          onDelete={args.onDelete}
        >
          {renderRowEditorBody({ ...args, phone: true })}
        </PhoneRowEditorSheet>
      </td>
    ) : (
      <td colSpan={nestedColSpan} className='p-0'>
        {renderRowEditorBody(args)}
      </td>
    )
  // The row soft-lock prompt: rendered where the editor would have opened
  // (full-width row under the line, or the docked area in split mode).
  const renderRowSoftLockStrip = (
    lock: { rowKey: string; editor: string },
    placement: 'row' | 'docked'
  ) => {
    const initials = lock.editor
      .split(/\s+/)
      .map((p) => p[0])
      .filter(Boolean)
      .slice(0, 2)
      .join('')
      .toUpperCase()
    const confirm = () => {
      softLockConfirmedRef.current.add(softLockPairKey(lock.rowKey, lock.editor))
      setRowSoftLock(null)
      const row = rows.find((r) => String(r.id) === lock.rowKey)
      if (!row) return
      startEdit(pendingEdits.has(lock.rowKey) ? { ...row, ...pendingEdits.get(lock.rowKey) } : row)
    }
    return (
      <div
        data-row-soft-lock=''
        role='status'
        className={cn(
          'flex flex-wrap items-center gap-2 border-amber-300 bg-amber-50 px-3 py-1.5 text-[11.5px] text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100',
          placement === 'docked' ? 'rounded-lg border' : 'border-b'
        )}
      >
        <span className='inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-200 text-[9px] font-semibold text-amber-900 dark:bg-amber-500/40 dark:text-amber-50'>
          {initials || '?'}
        </span>
        <span className='min-w-0 flex-1'>{lock.editor} is editing this line — edit anyway?</span>
        <button
          type='button'
          onClick={confirm}
          className='rounded-md bg-amber-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-amber-700'
        >
          Edit anyway
        </button>
        <button
          type='button'
          onClick={() => setRowSoftLock(null)}
          className='rounded-md border border-amber-300 px-2 py-0.5 text-[11px] font-medium hover:bg-amber-100 dark:border-amber-500/40 dark:hover:bg-amber-500/15'
        >
          Leave it
        </button>
      </div>
    )
  }

  const isAllPresetActive = activePreset === ALL_PRESET_SENTINEL
  // Stale stored names keep highlighting columnPresets[0] (unchanged prior behavior);
  // the All chip only highlights on the explicit sentinel, never as a fallback.
  const activePresetHighlightName = isAllPresetActive
    ? null
    : (resolvedPreset?.name ?? columnPresets?.[0]?.name)
  const presetSwitcher = columnPresets && columnPresets.length >= 2 && (
    <div className='flex items-center gap-1 text-[11px]'>
      <button
        type='button'
        onClick={() => selectPreset(ALL_PRESET_SENTINEL)}
        className={cn(
          'h-6 px-2.5 rounded border transition-colors',
          isAllPresetActive
            ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
            : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
        )}
      >
        All
      </button>
      {columnPresets.map((p) => (
        <button
          key={p.name}
          type='button'
          onClick={() => selectPreset(p.name)}
          className={cn(
            'h-6 px-2.5 rounded border transition-colors',
            activePresetHighlightName === p.name
              ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
              : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
          )}
        >
          {p.name}
        </button>
      ))}
    </div>
  )

  // Undo (options.undo_last): the newest line change made here, named on the button.
  const undoButton =
    undoOn && lastUndo ? (
      <button
        type='button'
        onClick={() => void undoLastChange()}
        disabled={undoing}
        data-grid-undo=''
        data-tip={`Undo: ${lastUndo.label}`}
        aria-label={`Undo: ${lastUndo.label}`}
        className='inline-flex h-6 max-w-[220px] items-center gap-1 rounded border border-slate-200 px-2 text-[11px] text-slate-600 transition-colors hover:border-slate-400 hover:text-slate-800 disabled:opacity-50 dark:border-border dark:text-slate-300'
      >
        <Undo2 className='h-3 w-3 shrink-0' aria-hidden='true' />
        <span className='shrink-0 font-medium'>{undoing ? 'Undoing…' : 'Undo'}</span>
        {!undoing && (
          <span className='truncate text-slate-500 dark:text-slate-400'>· {lastUndo.label}</span>
        )}
      </button>
    ) : null

  // The Group switch (options.group_views): None, then each view these lines make groups for.
  const groupSwitcher =
    offeredViews.length > 0 && activeView === 'original' && rows.length + pendingRows.length > 1 ? (
      <fieldset
        aria-label='Group lines'
        data-grid-group-views=''
        className='m-0 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0 text-[11px]'
      >
        <span aria-hidden='true' className='text-slate-500 dark:text-muted-foreground'>
          Group
        </span>
        {[null, ...offeredViews].map((v) => {
          const on = v ? activeGroupView?.by === v.by : !activeGroupView
          return (
            <button
              key={v?.by ?? '__none__'}
              type='button'
              aria-pressed={on}
              onClick={() => chooseGroup(v?.by ?? null)}
              className={cn(
                'h-6 rounded border px-2.5 transition-colors',
                on
                  ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
                  : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800 dark:border-border dark:text-slate-300'
              )}
            >
              {v?.label ?? 'None'}
            </button>
          )
        })}
      </fieldset>
    ) : null

  return (
    // Advertises which child collection this grid holds, so the summary can
    // jump to it by collection rather than by field name (the two differ for
    // relations that never got an alias field on the layout).
    <div
      ref={gridRootRef}
      className='space-y-1.5'
      data-o2m-collection={relatedCollection}
      {...(gridSearchAvailable ? { [GRID_SEARCH_ROOT_ATTR]: '' } : {})}
      onFocusCapture={onCellFocusCapture}
      onBlurCapture={onCellBlurCapture}
    >
      <ChangeReasonDialog
        challenge={crChallenge?.challenge ?? null}
        onCancel={() => setCrChallenge(null)}
        onSubmit={(reason) => {
          const pending = crChallenge
          setCrChallenge(null)
          void pending?.retry(reason)
        }}
      />
      {lineConflicts && lineConflicts.length > 0 && (
        <LineCollisionDialog
          lines={lineConflicts.map((l) => ({
            ...l,
            // Merge recomputes these from the merged inputs (Rob, army 11).
            derived: computedWriteCols.map((c) => ({
              field: c.field,
              formula: String(c.computed_formula)
            }))
          }))}
          hideField={(_l, f) =>
            childRelations.some(
              (r) => r.many_collection === relatedCollection && r.many_field === f
            ) || !!cols.find((c) => c.field === f)?.hidden
          }
          intro='Someone else saved these line values after this table loaded, so your change was not written. Pick which value wins for each.'
          cancelLabel='Keep theirs'
          fieldLabel={(f) => cols.find((c) => c.field === f)?.label || titleCase(f)}
          onCancel={() => {
            setLineConflicts(null)
            qc.invalidateQueries({
              queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
            })
          }}
          onResolve={(theirs) => void resolveLineConflicts(theirs)}
        />
      )}
      {!readOnly && (
        <div className='flex flex-wrap items-center gap-2 text-[11px]'>
          <span className='text-slate-400'>Add</span>
          <input
            type='number'
            min={1}
            max={100}
            value={bulkCount}
            onChange={(e) =>
              setBulkCount(Math.max(1, Math.min(100, parseInt(e.target.value, 10) || 1)))
            }
            className='w-14 h-6 rounded border border-slate-200 px-2 text-[11px] text-slate-700 text-center focus:outline-none focus:ring-1 focus:ring-nvr-cyan'
          />
          <button
            type='button'
            disabled={bulkAdding}
            onClick={() => addBulkRows(false)}
            className='h-6 px-2.5 rounded border border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800 disabled:opacity-40 transition-colors'
          >
            blank {bulkCount === 1 ? 'row' : 'rows'}
          </button>
          {/* Line generators (#336): patterned rows — monthly dates, {n} labels. */}
          {(() => {
            const dateCols = displayCols.filter(
              (c) => !c.field.includes('.') && (c.type === 'date' || c.type === 'datetime')
            )
            if (dateCols.length === 0) return null
            return (
              <button
                type='button'
                disabled={bulkAdding}
                onClick={() => addPatternedRows(dateCols[0].field)}
                data-tip={`Generate ${bulkCount} rows with ${dateCols[0].field} advancing one month per row (starting next month)`}
                className='h-6 px-2.5 rounded border border-dashed border-slate-300 text-slate-500 hover:border-nvr-cyan/60 hover:text-slate-700 disabled:opacity-40 transition-colors'
              >
                monthly {bulkCount === 1 ? 'row' : 'rows'}
              </button>
            )
          })()}
          {allocateDrawer && (!isNew || staging) && (
            <AllocateDrawer
              config={allocateDrawer}
              relatedCollection={relatedCollection}
              manyField={manyField}
              parentId={parentId}
              rows={isNew ? [] : rows}
              rowDefaults={rowDefaultSeed}
              parentDraft={parentDraftCtx?.draft}
              invalidate={() =>
                qc.invalidateQueries({
                  queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
                })
              }
              onLocalWrite={(id) => {
                if (id) stampLocalWrite(id)
                else localCreateAtRef.current = Date.now()
              }}
              staging={staging}
              stagingActive={(isNew || isPendingMode) && !!staging}
              pendingRows={pendingRows}
              pendingEdits={pendingEdits}
              pendingDeletes={pendingDeletes}
              writeRow={(rowId, body) =>
                writeRowNow(`/items/${relatedCollection}/${rowId}`, rowId, body)
              }
              stagedBase={stagedBase}
            />
          )}
          {autoAllocate &&
            !isNew &&
            !readOnly &&
            (() => {
              const entry = (drawerRelations ?? []).find(
                (d): d is { field: string; match?: MatchedDrawerConfig } =>
                  typeof d === 'object' && d.field === autoAllocate.relation && !!d.match
              )
              if (!entry?.match) return null
              return (
                <AutoAllocateButton
                  config={autoAllocate}
                  matchCfg={entry.match}
                  rows={rows}
                  parentId={parentId}
                  parentDraft={parentDraftCtx?.draft}
                  relatedCollection={relatedCollection}
                  manyField={manyField}
                />
              )
            })()}
          {(rowBulkActions ?? []).map((action) => (
            <RowBulkActionButton
              key={action.label}
              config={action}
              // Staged rows count: an addendum's grid is entirely PREFILLED
              // pending rows (they keep their source id), and those are exactly
              // the rows the action is meant to rewrite.
              rows={[...rows, ...pendingRows.map((r, i) => ({ ...r, __pendingIndex: i }))]}
              relatedCollection={relatedCollection}
              computedWriteFields={computedWriteFields}
              applyRow={async (row, changes) => {
                const pendingIndex = (row as Record<string, unknown>).__pendingIndex
                if (typeof pendingIndex === 'number' && staging) {
                  staging.updateRow(relatedCollection, manyField, pendingIndex, changes)
                  return
                }
                const rowId = String(row.id)
                // Otherwise reuse the grid's own write paths: a pending-mode grid
                // queues the edit for the parent save, an immediate grid PATCHes.
                if (isPendingMode && staging) {
                  staging.queueEdit(relatedCollection, manyField, rowId, {
                    ...changes,
                    ...stagedBase(rowId)
                  })
                  return
                }
                // Against the line's read-time base (H4); a collision opens
                // the chooser instead of overwriting.
                await writeRowNow(`/items/${relatedCollection}/${rowId}`, rowId, changes)
                await qc.invalidateQueries({
                  queryKey: ['o2m-rows', relatedCollection, manyField, parentId]
                })
              }}
            />
          ))}
          {uploadTemplate && !isNew && !readOnly && reimportHandler && parentCollection && (
            <ImportFromFileButton
              collection={parentCollection}
              templateFilter={(t) => t.name === uploadTemplate && t.reimport?.enabled === true}
              getLabel={(t) => t.reimport?.button_label ?? t.button_label}
              onParsed={(result, template) => reimportHandler(result, template)}
              compact
            />
          )}
          {parentCollection && staging && !readOnly && (
            <span className='relative inline-flex'>
              <button
                type='button'
                onClick={() => setCopyFromOpen((v) => !v)}
                title='Copy this table’s lines from another record'
                className='h-6 rounded border border-slate-200 px-2.5 text-slate-600 transition-colors hover:border-slate-400 hover:text-slate-800 dark:border-border dark:text-slate-300'
              >
                Copy from…
              </button>
              {copyFromOpen && (
                <span className='absolute left-0 top-full z-[70] mt-1 w-[300px] rounded-lg border border-slate-200 bg-white p-2 shadow-xl dark:border-border dark:bg-card'>
                  <RelationCombobox
                    collection={parentCollection}
                    value={null}
                    onChange={(id) => {
                      if (id != null) void copyLinesFrom(String(id))
                    }}
                    placeholder='Pick the record to copy from…'
                  />
                </span>
              )}
            </span>
          )}
          {defaultsCols.length > 0 && (
            <button
              type='button'
              onClick={() => setDefaultsOpen((v) => !v)}
              className={cn(
                'h-6 px-2.5 rounded border transition-colors',
                defaultsOpen
                  ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
                  : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
              )}
            >
              with defaults…
            </button>
          )}
          {applyValuesCols.length > 0 && (
            <button
              type='button'
              onClick={() => setApplyOpen((v) => !v)}
              className={cn(
                'h-6 px-2.5 rounded border transition-colors',
                applyOpen
                  ? 'border-amber-400 bg-amber-50 text-amber-700 dark:border-amber-600 dark:bg-amber-950/30 dark:text-amber-300'
                  : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
              )}
            >
              apply values…
            </button>
          )}
          {spreadRemaining &&
            spreadRemaining.fields?.length > 0 &&
            spreadRemaining.across_rows !== false &&
            rows.length + pendingRows.length > 1 && (
              <SpreadAcrossRowsButton
                config={spreadRemaining}
                remaining={evaluateNumeric(spreadRemaining.remaining, resolveGridToken)}
                rowNoun={compareData ? titleCase(compareData.key_field).toLowerCase() : 'row'}
                onApply={spreadAcrossRows}
              />
            )}
          {!!rowRules?.length && rows.length + pendingRows.length > 0 && (
            <button
              type='button'
              onClick={() => {
                setRerunOpen((v) => !v)
                setRerunPreview(null)
              }}
              className={cn(
                'h-6 px-2.5 rounded border transition-colors',
                rerunOpen
                  ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
                  : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
              )}
              data-tip='Re-run this grid&apos;s auto-fill rules over every line, saved or not yet saved'
            >
              re-run rules…
            </button>
          )}
          {!readOnly &&
            activeView === 'original' &&
            rows.length + pendingRows.length > 0 &&
            normalizeSetAllRows(setAllRows)
              .filter((e) => !e.admin_only || viewerIsAdmin)
              .map((e) => {
                const targets = selectedTargets.length > 0 ? selectedTargets : allRowTargets()
                const col = cols.find((c) => c.field === e.field)
                const label = e.label ?? (col ? compareLabelFor(col) : titleCase(e.field))
                const vals = new Set(targets.map((t) => String(t.row[e.field] ?? '')))
                const common = vals.size === 1 ? [...vals][0] || null : null
                return (
                  <SetAllRowsButton
                    key={`set-all:${e.field}`}
                    label={label}
                    count={targets.length}
                    scope={selectedTargets.length > 0 ? 'selected' : 'all'}
                    commonValue={common}
                    onApply={(value) =>
                      applyValuesToTargets({ [e.field]: value }, targets, {
                        clearSelection: selectedTargets.length > 0,
                        noun: 'line'
                      })
                    }
                  />
                )
              })}
          {!readOnly && activeView === 'original' && pasteRows && (
            <button
              type='button'
              onClick={() => setPasteOpen(true)}
              disabled={bulkAdding}
              data-tip='Paste rows copied from a spreadsheet; you see what each line becomes first'
              className='inline-flex h-6 items-center gap-1 rounded border border-slate-200 px-2 text-slate-600 transition-colors hover:border-slate-400 hover:text-slate-800 disabled:opacity-50 dark:border-border dark:text-slate-300'
            >
              <ClipboardPaste className='h-3 w-3' aria-hidden='true' />
              {pasteRows.label ?? 'Paste rows'}
            </button>
          )}
          {activeView === 'original' && rows.length + pendingRows.length > 0 && (
            <button
              type='button'
              aria-label={selectMode ? 'Hide row selection' : 'Select rows'}
              aria-pressed={selectMode}
              data-tip={
                selectMode
                  ? 'Hide the selection checkboxes'
                  : 'Tick rows to edit several lines at once'
              }
              onClick={() => {
                setSelectMode((v) => !v)
                setSelectedIds(new Set())
              }}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded border px-2 transition-colors',
                selectMode
                  ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
                  : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800 dark:border-border dark:text-slate-300'
              )}
            >
              <ListChecks className='h-3 w-3' aria-hidden='true' />
              {selectMode ? 'Selecting' : 'Select rows'}
            </button>
          )}
          {selectColOn && selectedIds.size > 0 && (
            <button
              type='button'
              onClick={openBulkEdit}
              data-tip='Set the same values on every selected line'
              className='inline-flex h-6 items-center gap-1 rounded border border-amber-400 bg-amber-50 px-2 font-medium text-amber-700 transition-colors hover:border-amber-500 dark:border-amber-600 dark:bg-amber-950/30 dark:text-amber-300'
            >
              <SquarePen className='h-3 w-3' aria-hidden='true' />
              Edit {selectedIds.size} selected…
            </button>
          )}
          {selectColOn && selectedIds.size > 0 && !isNew && !!parentCollection && (
            // Idea 4: the ticked lines leave for a new record (off unless the
            // parent collection turns it on for this line list).
            <SplitLinesButton
              parentCollection={parentCollection}
              parentId={String(parentId)}
              lineCollection={relatedCollection}
              linkField={manyField}
              selectedIds={[...selectedIds].filter((k) => !k.startsWith('pending:'))}
              selectedUnsaved={[...selectedIds].filter((k) => k.startsWith('pending:')).length}
              totalSaved={Math.max(0, rows.length - pendingDeletes.size)}
              unsavedEdits={isPendingMode && (pendingEdits.size > 0 || pendingDeletes.size > 0)}
              onMoved={() => {
                setSelectedIds(new Set())
                setSelectMode(false)
              }}
            />
          )}
          <button
            type='button'
            aria-label={splitMode ? 'Switch to inline editor' : 'Switch to split editor'}
            aria-pressed={splitMode}
            data-tip={
              splitMode
                ? 'Edit each line where it sits in the table'
                : 'Edit lines in a panel docked under the table — ↑/↓ walk the rows'
            }
            onClick={() => setEditorPlacement(splitMode ? 'drawer' : 'split')}
            className={cn(
              'inline-flex h-6 w-6 items-center justify-center rounded border transition-colors',
              splitMode
                ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
                : 'border-slate-200 text-slate-500 hover:border-slate-400 hover:text-slate-800 dark:border-border dark:text-slate-300'
            )}
          >
            {splitMode ? (
              <Rows3 className='h-3 w-3' aria-hidden='true' />
            ) : (
              <PanelBottomOpen className='h-3 w-3' aria-hidden='true' />
            )}
          </button>
          {bulkAdding && <Loader2 className='h-3 w-3 animate-spin text-slate-400' />}
          {(() => {
            // #522: which kind of grid this is was coherent but invisible —
            // a person could not tell whether the line they just changed was
            // already saved or waiting for the record's Save.
            const staged = (isNew || isPendingMode) && !!staging
            if (!staged)
              return (
                <span
                  className='inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[10.5px] text-slate-400 dark:text-slate-500'
                  data-grid-save-mode='live'
                  data-tip='Every change to a line here is saved the moment you make it — no Save needed'
                >
                  <Zap className='h-3 w-3' aria-hidden='true' />
                  Saves as you go
                </span>
              )
            const waiting = pendingRows.length + pendingEdits.size + pendingDeletes.size
            return (
              <span
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 text-[10.5px]',
                  waiting > 0
                    ? 'bg-[#fffbeb] font-medium text-[#92400e] dark:bg-[#3a2e14] dark:text-[#f5d58a]'
                    : 'text-slate-400 dark:text-slate-500'
                )}
                data-grid-save-mode='staged'
                data-grid-waiting={waiting}
                data-tip={
                  isNew
                    ? 'Lines are kept with this new record and saved when you create it'
                    : 'Changes to lines here wait for the record’s Save — Cancel discards them'
                }
              >
                <Clock className='h-3 w-3' aria-hidden='true' />
                {waiting > 0
                  ? `${waiting} line change${waiting === 1 ? '' : 's'} wait for Save`
                  : 'Saved with the record'}
              </span>
            )
          })()}
          {presetSwitcher}
          {groupSwitcher}
          {undoButton}
          {gridSearchBox && <div className='ml-auto'>{gridSearchBox}</div>}
          {showRowRevisions && !isNew && (
            <button
              type='button'
              data-tip='Lines timeline — every line added, changed or removed on this record'
              onClick={() => setTimelineOpen(true)}
              className={cn(
                'rounded p-1 text-slate-300 hover:text-nvr-cyan',
                !gridSearchBox && 'ml-auto'
              )}
            >
              <History className='h-3.5 w-3.5' />
            </button>
          )}
        </div>
      )}

      {applyOpen && applyValuesCols.length > 0 && (
        <div className='rounded-lg border border-amber-200 bg-amber-50/60 p-3 space-y-2 dark:border-amber-500/30 dark:bg-amber-400/10'>
          <p className='text-[11px] font-medium text-amber-700 dark:text-amber-300'>
            Apply values to all {rows.length + pendingRows.length} rows
          </p>
          <div className='flex flex-wrap gap-2 items-end'>
            {applyValuesCols.map((c) => (
              <div key={c.field} className='min-w-[160px]'>
                <p className='text-[10px] text-slate-500 mb-0.5 dark:text-slate-400'>
                  {c.label ?? titleCase(c.field)}
                </p>
                <FieldRenderer
                  field={c}
                  value={applyValues[c.field] ?? null}
                  onChange={(v) => setApplyValues((prev) => ({ ...prev, [c.field]: v }))}
                  relations={childRelations}
                  collection={relatedCollection}
                  itemId='new'
                />
              </div>
            ))}
            <button
              type='button'
              disabled={applying || !(rows.length + pendingRows.length)}
              onClick={applyValuesToAllRows}
              className='h-9 rounded px-3 bg-amber-500 text-white text-[11px] font-medium hover:brightness-110 disabled:opacity-50 whitespace-nowrap'
            >
              {applying
                ? 'Applying…'
                : `Apply to all ${formatNumber(rows.length + pendingRows.length)} rows`}
            </button>
          </div>
        </div>
      )}

      {rerunOpen && !!rowRules?.length && (
        <div className='rounded-lg border border-nvr-cyan/40 bg-nvr-cyan/5 p-3 space-y-2 dark:bg-nvr-cyan/5'>
          <p className='text-[11px] font-medium text-slate-700 dark:text-slate-200'>
            Re-run rules on {rows.length + pendingRows.length}{' '}
            {rows.length + pendingRows.length === 1 ? 'line' : 'lines'}
            {pendingRows.length > 0 && (
              <span className='font-normal text-slate-500'>
                {' '}
                ({rows.length} saved, {pendingRows.length} not yet saved)
              </span>
            )}
          </p>
          <p className='text-[11px] text-slate-500'>
            Rules edited after these lines were created never touched them. Preview first — nothing
            is written until you{' '}
            {isPendingMode && staging
              ? 'stage them: staged lines show as Edited and land with Save.'
              : 'apply, and every applied change lands in each line\u2019s history.'}
          </p>
          <div className='flex flex-wrap items-center gap-3 text-[11px]'>
            {(
              [
                [
                  'empty-only',
                  'Fill blanks only',
                  'Empty fields are written, plus any field a rule locks on that line (those belong to the rules).'
                ],
                [
                  'all',
                  'Re-derive everything',
                  'Rule targets are re-derived even where a value was typed by hand, and a value no longer available for the record (e.g. a Category after the Project changed) switches to its default.'
                ]
              ] as const
            ).map(([m, label, tip]) => (
              <label
                key={m}
                className='inline-flex items-center gap-1.5 cursor-pointer'
                data-tip={tip}
              >
                <input
                  type='radio'
                  name={`rerun-mode-${manyField}`}
                  checked={rerunMode === m}
                  onChange={() => {
                    setRerunMode(m)
                    setRerunPreview(null)
                  }}
                  className='accent-nvr-cyan'
                />
                {label}
              </label>
            ))}
            <button
              type='button'
              disabled={rerunBusy !== null}
              onClick={() => void rerunRules(true)}
              className='h-7 rounded border border-slate-300 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:border-slate-400 disabled:opacity-50 dark:bg-card dark:text-slate-200'
            >
              {rerunBusy === 'preview' ? 'Previewing…' : 'Preview'}
            </button>
            {rerunPreview && rerunPreview.changes.length > 0 && (
              <button
                type='button'
                disabled={rerunBusy !== null}
                onClick={() => void rerunRules(false)}
                className='h-7 rounded bg-nvr-cyan px-3 text-[11px] font-medium text-white hover:brightness-110 disabled:opacity-50'
              >
                {rerunBusy === 'apply'
                  ? isPendingMode && staging
                    ? 'Staging…'
                    : 'Applying…'
                  : `${isPendingMode && staging ? 'Stage for' : 'Apply to'} ${rerunPreview.changes.length} ${rerunPreview.changes.length === 1 ? 'line' : 'lines'}`}
              </button>
            )}
          </div>
          {rerunPreview && !!rerunPreview.notes?.length && (
            <ul className='space-y-0.5 text-[11px] text-amber-700 dark:text-amber-400'>
              {rerunPreview.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          {rerunPreview && (
            <div className='text-[11px] text-slate-600 dark:text-slate-300'>
              {rerunPreview.changes.length === 0 ? (
                <span>Every line already matches its rules — nothing to change.</span>
              ) : (
                <ul className='flex flex-wrap gap-x-4 gap-y-1'>
                  {Object.entries(rerunPreview.fields).map(([f, count]) => {
                    const col = cols.find((c) => c.field === f)
                    return (
                      <li key={f}>
                        <span className='font-medium text-foreground'>
                          {col?.label || titleCase(f)}
                        </span>{' '}
                        on {count} {count === 1 ? 'line' : 'lines'}
                      </li>
                    )
                  })}
                  {rerunPreview.truncated && (
                    <li className='text-amber-700'>Preview shows the first 200 lines.</li>
                  )}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {rowMatchPanel?.unmatched_banner &&
        !readOnly &&
        rowMatches.unmatchedCandidates.length > 0 &&
        (() => {
          const n = rowMatches.unmatchedCandidates.length
          const noun = rowMatchPanel.unmatched_banner?.label ?? 'related line'
          const plural = n === 1 ? noun : `${noun}s`
          const primary =
            rowMatchPanel.candidates?.primary ?? rowMatchPanel.candidates?.keys?.[0]?.row
          const primaryCandidate = rowMatchPanel.candidates?.keys?.find(
            (k) => k.row === primary
          )?.candidate
          const numbers = primaryCandidate
            ? rowMatches.unmatchedCandidates
                .map((c) => String((c as Record<string, unknown>)[primaryCandidate] ?? ''))
                .filter(Boolean)
                .slice(0, 8)
            : []
          return (
            <div className='flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200'>
              <AlertTriangle className='h-3.5 w-3.5 shrink-0' aria-hidden='true' />
              <span>
                <span className='font-medium'>
                  {n} {plural} {n === 1 ? 'has' : 'have'} no matching row here
                </span>
                {numbers.length > 0 && (
                  <span className='text-amber-700/80 dark:text-amber-300/80'>
                    {' '}
                    · line{numbers.length === 1 ? '' : 's'} {numbers.join(', ')}
                    {n > numbers.length ? ` +${n - numbers.length}` : ''}
                  </span>
                )}
              </span>
              <button
                type='button'
                disabled={bulkAdding}
                onClick={() => void addUnmatchedCandidates()}
                className='ml-auto h-6 rounded border border-amber-300 bg-white px-2.5 text-[11px] font-medium text-amber-800 hover:border-amber-400 disabled:opacity-50 dark:border-amber-500/50 dark:bg-transparent dark:text-amber-200'
                data-tip={
                  isNew || isPendingMode
                    ? 'Stages one row per missing line — saved with the record'
                    : 'Adds one row per missing line now'
                }
              >
                {bulkAdding
                  ? 'Adding…'
                  : `Add ${n === 1 ? 'it' : `all ${n}`} as ${n === 1 ? 'a row' : 'rows'}`}
              </button>
            </div>
          )
        })()}

      {!isNew && renderRemovedLineNote()}
      {(sinceOpened || remoteEditorLines.length > 0) &&
        !isNew &&
        activeView === 'original' &&
        (() => {
          // The editors line rides in the same strip but never in the counts.
          const diff = sinceOpened
          const n = diff?.total ?? 0
          const parts: string[] = []
          if (diff?.added.size) parts.push(`${diff.added.size} added`)
          if (diff?.changed.size) parts.push(`${diff.changed.size} changed`)
          if (diff?.removed.length) parts.push(`${diff.removed.length} removed`)
          // Named like the removed-line note does ("Line 3 · 27\" monitor"), never a bare "Line":
          // the number is the row's place when this person opened the grid.
          // The line the removed-line note above already names is not repeated here.
          const baseOrder = [...(baselineRef.current?.keys() ?? [])]
          const otherRemoved = (diff?.removed ?? []).filter((id) => id !== removedLine?.rowId)
          const removedLabels = otherRemoved
            .slice(0, 5)
            .map((id) =>
              removedLineName(
                rowIdentityLabel(baselineRef.current?.get(id) ?? { id }),
                baseOrder.indexOf(id) + 1 || null
              )
            )
          return (
            <div
              data-grid-since-opened=''
              className='flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-1.5 text-[11px] text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200'
            >
              {diff && (
                <>
                  <span className='font-medium'>
                    {n} {n === 1 ? 'line' : 'lines'} changed by others since you opened
                  </span>
                  <span className='text-amber-700/80 dark:text-amber-300/80'>
                    {parts.join(' · ')}
                    {sinceOpenedWho.length > 0 && ` · changed by ${sinceOpenedWho.join(', ')}`}
                  </span>
                  {removedLabels.length > 0 && (
                    <span className='text-amber-700/80 dark:text-amber-300/80'>
                      removed: {removedLabels.join(', ')}
                      {otherRemoved.length > removedLabels.length
                        ? ` +${otherRemoved.length - removedLabels.length}`
                        : ''}
                    </span>
                  )}
                  <button
                    type='button'
                    onClick={dismissSinceOpened}
                    className='ml-auto h-6 rounded border border-amber-300 bg-white px-2.5 text-[11px] font-medium text-amber-800 hover:border-amber-400 dark:border-amber-500/50 dark:bg-transparent dark:text-amber-200'
                    data-tip='Take the current rows as the new baseline'
                  >
                    Dismiss
                  </button>
                </>
              )}
              {remoteEditorLines.length > 0 && (
                <span
                  data-remote-editors=''
                  className={
                    diff ? 'basis-full text-amber-700/80 dark:text-amber-300/80' : 'font-medium'
                  }
                >
                  {remoteEditorLines.join(' · ')}
                </span>
              )}
            </div>
          )
        })()}
      {isPrefilling && (
        <div className='rounded-lg border border-slate-200 p-3 space-y-1.5'>
          <div className='h-8 rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))] animate-pulse' />
          <div className='h-8 rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))] animate-pulse' />
          <div className='h-8 rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))] animate-pulse' />
        </div>
      )}
      {!readOnly && visibleProposals.length > 0 && (
        <CompareProposalBanner
          proposals={visibleProposals}
          onApply={applyProposal}
          onDismiss={(p) => dismissProposal(p, true)}
        />
      )}
      {((gridStatValues && gridStatValues.length > 0) ||
        (compareSeries && !isNew && (compareData || compareLoading || compareError))) && (
        <div data-o2m-stats className='mb-2 flex flex-wrap items-stretch gap-1.5'>
          {/* The verdict leads: what the reader came for, then the figures it rests on. */}
          <CompareStripChips data={compareData} loading={compareLoading} error={compareError} />
          {(gridStatValues ?? []).map((st) => (
            <GridStatChip
              key={st.label}
              label={st.label}
              value={st.result}
              format={st.format}
              negative={st.result != null && st.result < -0.005 && st.negative === 'danger'}
            />
          ))}
        </div>
      )}
      {/* A grid the form locked says why where its Add toolbar would be. */}
      {readOnly && lockedNote && (
        <p
          data-grid-locked-note=''
          className='flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300'
        >
          <Lock className='h-3 w-3 shrink-0' aria-hidden='true' />
          {lockedNote}
        </p>
      )}
      {/* readOnly grids skip the !readOnly toolbar above, so the preset switcher gets its own strip */}
      {readOnly &&
        (gridSearchBox || groupSwitcher ? (
          <div className='flex flex-wrap items-center gap-2'>
            {presetSwitcher}
            {groupSwitcher}
            {gridSearchBox && <div className='ml-auto'>{gridSearchBox}</div>}
          </div>
        ) : (
          presetSwitcher
        ))}
      {gridSearching && <style>{GRID_SEARCH_HIGHLIGHT_CSS}</style>}
      <div
        ref={tableWrapRef}
        data-fill-viewport={fillViewport ? '' : undefined}
        className={
          isPrefilling
            ? 'hidden'
            : // A phone scrolls the grid sideways instead of squeezing every column to a sliver.
              // fill_viewport: the box is the grid's scroll area both ways.
              `relative rounded-lg border border-slate-200 text-[12px]${fillHeight != null ? ' overflow-auto' : freezeFirstColumn || sizedGridMin != null ? ' overflow-x-auto' : ' max-sm:overflow-x-auto'}`
        }
        style={fillHeight != null ? { height: fillHeight } : undefined}
      >
        {reordering && (
          <div className='absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-white/60 backdrop-blur-[1px] dark:bg-black/40'>
            <div className='flex items-center gap-2 rounded-md border border-slate-200 bg-white px-3 py-1.5 shadow-sm text-[12px] text-slate-500'>
              <Loader2 className='h-3.5 w-3.5 animate-spin' />
              Saving order…
            </div>
          </div>
        )}
        {frozenCss && <style>{frozenCss}</style>}
        <table
          className={
            freezeFirstColumn
              ? `w-full min-w-max ${frozenClass}`
              : 'w-full table-fixed max-sm:min-w-[var(--nvr-grid-min)]'
          }
          // Phone floor: ~6.5rem per data column plus the fixed ones (select, #, status, actions).
          style={
            {
              '--nvr-grid-min': `${effectiveCols.length * 104 + 200}px`,
              // Sized columns: the table grows past its box and the grid scrolls sideways.
              ...(sizedGridMin != null ? { minWidth: sizedGridMin } : {})
            } as React.CSSProperties
          }
        >
          <thead
            className={`bg-slate-50 border-b border-slate-200 [&>tr>th:first-child]:rounded-tl-lg [&>tr>th:last-child]:rounded-tr-lg${
              // Rows scroll under the header; its rule rides a shadow (a collapsed
              // border scrolls away with the rows).
              fillHeight != null
                ? ' sticky top-0 z-[3] shadow-[inset_0_-1px_0_hsl(var(--border))]'
                : ''
            }`}
          >
            <tr>
              {selectColOn && (
                <th className='w-7 px-1.5 py-2 align-middle'>
                  <input
                    type='checkbox'
                    aria-label='Select all rows'
                    className='accent-nvr-cyan'
                    checked={allVisibleSelected}
                    onChange={(e) =>
                      setSelectedIds(e.target.checked ? new Set(selectableKeys) : new Set())
                    }
                  />
                </th>
              )}
              {enableReorder && (rowOrderField || isNew || isPendingMode) && <th className='w-6' />}
              {showLineNumbers && (
                <th className='w-8 px-2 py-2 text-left font-medium text-slate-400 text-[11px]'>
                  #
                </th>
              )}
              {(isNew || isPendingMode) && (
                <th className='px-3 py-2 text-left font-medium text-slate-400 text-[11px] w-20'>
                  Status
                </th>
              )}
              {effectiveCols.map((c) => {
                const label = c.label ?? titleCase(c.field)
                const w = gridCols.widths[c.field]
                return (
                  <th
                    key={c.field}
                    style={w ? { width: w } : undefined}
                    className='group/gh relative px-3 py-2 text-left text-[11px] font-medium text-slate-500'
                  >
                    <OverflowCellText text={label} />
                    {/* biome-ignore lint/a11y/useSemanticElements: a column resize grip, not a section divider */}
                    <span
                      role='separator'
                      aria-orientation='vertical'
                      aria-label={`Resize ${label} column`}
                      aria-valuenow={w ?? 0}
                      aria-valuemin={0}
                      aria-valuemax={1200}
                      tabIndex={0}
                      data-grid-col-resize={c.field}
                      data-tip='Drag to resize · double-click to reset'
                      onPointerDown={(e) => gridCols.startResize(c.field, e)}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        gridCols.resetWidth(c.field)
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                        e.preventDefault()
                        const th = (e.currentTarget as HTMLElement).closest('th')
                        gridCols.nudge(
                          c.field,
                          e.key === 'ArrowRight' ? 16 : -16,
                          th ? th.getBoundingClientRect().width : 160
                        )
                      }}
                      className='absolute -right-px top-0 z-[1] h-full w-2 cursor-col-resize touch-none select-none border-r-2 border-transparent hover:border-nvr-cyan/60 focus-visible:border-nvr-cyan focus-visible:outline-none group-hover/gh:border-slate-300 dark:group-hover/gh:border-slate-600'
                    />
                  </th>
                )
              })}
              <th className='w-20' />
            </tr>
          </thead>
          <tbody>
            {/* Defaults row */}
            {defaultsOpen && (
              <tr className='border-b border-nvr-cyan/20 bg-nvr-cyan/5'>
                {selectColOn && <td className='w-7' />}
                {enableReorder && (rowOrderField || isNew || isPendingMode) && (
                  <td className='w-6' />
                )}
                {showLineNumbers && <td className='w-8' />}
                {(isNew || isPendingMode) && (
                  <td className='px-3 py-0.5 align-middle w-20'>
                    <span className='text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-muted-foreground'>
                      Defaults
                    </span>
                  </td>
                )}
                {defaultsCols.map((c) => (
                  <td
                    key={c.field}
                    className='px-2 py-0.5 align-middle text-[11px] [&_button]:h-7 [&_button]:min-h-0 [&_button]:text-[11px] [&_input]:h-7 [&_input]:text-[11px] [&_textarea]:min-h-[28px] [&_label]:hidden'
                  >
                    <FieldRenderer
                      field={c}
                      value={defaultValues[c.field] ?? null}
                      onChange={(v) => setDefaultField(c.field, v)}
                      relations={childRelations}
                      collection={relatedCollection}
                      itemId='new'
                    />
                  </td>
                ))}
                <td className='px-1 py-0.5 align-middle'>
                  <button
                    type='button'
                    disabled={bulkAdding}
                    onClick={() => addBulkRows(true)}
                    className='rounded px-2 h-7 bg-nvr-cyan text-white text-[11px] font-medium hover:brightness-110 disabled:opacity-50 whitespace-nowrap'
                  >
                    {bulkAdding ? '…' : `Add ${bulkCount}`}
                  </button>
                </td>
              </tr>
            )}

            {/* Saved rows */}
            {!isNew &&
              activeView === 'original' &&
              savedRowsRendered.map(({ row, ri }, si) => {
                const id = String(row.id)
                const section = sectionsActive ? sectionOf(row) : null
                // Against the row rendered just above (a search hides rows between).
                const isSectionStart =
                  section !== null &&
                  (si === 0 || sectionOf(savedRowsRendered[si - 1].row) !== section)
                // A search shows its matches in collapsed sections too.
                const sectionCollapsed =
                  section !== null && !gridSearching && collapsedSections.has(section)
                const sectionHeader =
                  isSectionStart && section !== null ? (
                    <tr
                      data-grid-section={section}
                      className='border-b border-slate-200 bg-slate-100/80 dark:border-border dark:bg-muted'
                    >
                      <td colSpan={nestedColSpan} className='px-2 py-1'>
                        <button
                          type='button'
                          aria-expanded={!sectionCollapsed}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleSection(section)
                          }}
                          className='flex w-full items-center gap-1.5 text-left'
                        >
                          <ChevronRight
                            className={cn(
                              'h-3 w-3 shrink-0 text-slate-400 transition-transform',
                              !sectionCollapsed && 'rotate-90'
                            )}
                          />
                          <span className='text-[11px] font-semibold text-slate-600 dark:text-slate-300'>
                            {section}
                          </span>
                          <span className='rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:border-border dark:bg-background dark:text-slate-400'>
                            {rows.reduce((n, r) => n + (sectionOf(r) === section ? 1 : 0), 0)}
                          </span>
                          {(() => {
                            const sums = sectionSummary(
                              rows.filter(
                                (r) => sectionOf(r) === section && !pendingDeletes.has(String(r.id))
                              )
                            )
                            if (sums.length === 0) return null
                            return (
                              <span className='ml-auto flex flex-wrap items-baseline gap-x-3 pr-1 text-[10.5px] tabular-nums'>
                                {sums.map((sm) => (
                                  <span
                                    key={sm.label}
                                    className='text-slate-500 dark:text-slate-400'
                                  >
                                    {sm.label}{' '}
                                    <span className='font-semibold text-slate-700 dark:text-slate-200'>
                                      {sm.text}
                                    </span>
                                  </span>
                                ))}
                              </span>
                            )
                          })()}
                        </button>
                      </td>
                    </tr>
                  ) : null
                if (sectionCollapsed) return <Fragment key={id}>{sectionHeader}</Fragment>
                const isEditing = editState?.rowId === id
                // Split mode edits in the docked panel: the row only highlights.
                const inlineEdit = isEditing && !splitMode
                const lineLock = lineLocks.view(id)
                const isDragging = dragIdx === ri
                const isDropTarget = dropIdx === ri && dragIdx !== ri
                const isPendingEdit = pendingEdits.has(id)
                const isPendingDelete = pendingDeletes.has(id)
                // Merge pending edit changes into display values
                const displayRow = isPendingEdit ? { ...row, ...pendingEdits.get(id) } : row
                const lineError =
                  subErrLineField && !isPendingDelete
                    ? (submissionErrorByLine.get(String(displayRow[subErrLineField] ?? '')) ?? null)
                    : null
                return (
                  <Fragment key={id}>
                    {sectionHeader}
                    <tr
                      data-o2m-row={`${relatedCollection}:${id}`}
                      data-o2m-editing={isEditing ? '' : undefined}
                      data-line-locked={lineLock.readOnly ? (lineLock.by ?? '') : undefined}
                      data-tip={
                        lineLock.readOnly
                          ? `${lineLock.by ?? 'Someone'} is editing this line — it opens for you when they leave it`
                          : undefined
                      }
                      aria-readonly={lineLock.readOnly || undefined}
                      tabIndex={splitMode ? -1 : openRow ? 0 : undefined}
                      draggable={
                        enableReorder &&
                        !!rowOrderField &&
                        !isEditing &&
                        !isPendingDelete &&
                        !gridSearching
                      }
                      onDragStart={() => handleDragStart(ri)}
                      onDragOver={(e) => handleDragOver(e, ri)}
                      onDrop={handleDrop}
                      onDragEnd={handleDragEnd}
                      onClick={() => {
                        if (openRow) openRow(displayRow)
                        else if (!isEditing && !isPendingDelete) startEdit(displayRow)
                      }}
                      onKeyDown={
                        openRow
                          ? (e) => {
                              if (e.key !== 'Enter' || e.target !== e.currentTarget) return
                              e.preventDefault()
                              openRow(displayRow)
                            }
                          : undefined
                      }
                      data-open-row={openRow ? '' : undefined}
                      onBlur={(e) => {
                        if (!isEditing || saving || isPendingDelete) return
                        if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node))
                          return
                        // Focus moving into a PORTALED editor layer (picker panel,
                        // dialog) is still the same interaction; and a null
                        // relatedTarget (clicking non-focusable row chrome — the
                        // Windows report) defers to the pointer handler, which
                        // already knows whether the press was inside.
                        if (isEditorNode(e.relatedTarget as Node | null)) return
                        blurTimerRef.current = setTimeout(() => {
                          if (lastDownInsideRef.current) return
                          if (isEditorNode(document.activeElement)) return
                          void saveEdit()
                        }, 150)
                      }}
                      onFocus={() => {
                        if (blurTimerRef.current) {
                          clearTimeout(blurTimerRef.current)
                          blurTimerRef.current = null
                        }
                      }}
                      className={cn(
                        'group/row border-b border-slate-100 transition-[color,background-color,opacity] duration-300',
                        isDragging ? 'opacity-40' : '',
                        isDropTarget ? 'border-t-2 border-t-nvr-cyan' : '',
                        openRow ? 'outline-none focus-visible:bg-nvr-cyan/10' : '',
                        isPendingDelete
                          ? 'opacity-50 bg-red-50/40 cursor-default line-through dark:bg-red-900/10'
                          : '',
                        !isPendingDelete && isEditing
                          ? splitMode
                            ? 'bg-[#e6f8ff] outline-none dark:bg-nvr-cyan/15 cursor-default'
                            : 'bg-[#f0fbff] dark:bg-nvr-cyan/5 cursor-default'
                          : '',
                        !isPendingDelete && !isEditing
                          ? lineLock.readOnly
                            ? 'cursor-not-allowed bg-amber-50/50 text-slate-500 dark:bg-amber-400/[0.05] dark:text-slate-400'
                            : lineError
                              ? 'bg-red-50/70 hover:bg-red-50 cursor-pointer dark:bg-red-900/15 dark:hover:bg-red-900/25'
                              : ri % 2 === 0
                                ? 'bg-white hover:bg-slate-50/80 dark:bg-card dark:hover:bg-muted cursor-pointer'
                                : 'bg-slate-50/50 hover:bg-slate-100/60 dark:bg-white/[0.03] dark:hover:bg-muted cursor-pointer'
                          : ''
                      )}
                    >
                      {!(isEditing && !isPendingDelete && rowEditorMode === 'panel') && (
                        <>
                          {selectColOn && (
                            <td
                              className='relative w-7 px-1.5 align-middle'
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              {sinceTick(id)}
                              <input
                                type='checkbox'
                                aria-label={`Select line ${ri + 1}`}
                                className='accent-nvr-cyan'
                                checked={selectedIds.has(id)}
                                disabled={isPendingDelete}
                                onChange={() => toggleSelected(id)}
                              />
                            </td>
                          )}
                          {enableReorder && (rowOrderField || isPendingMode) && (
                            <td
                              className='relative w-6 px-1 align-middle'
                              onClick={(e) => e.stopPropagation()}
                            >
                              {firstLeadCell === 'reorder' && sinceTick(id)}
                              {rowOrderField && (
                                <GripVertical className='h-3 w-3 text-slate-300 cursor-grab' />
                              )}
                            </td>
                          )}
                          {showLineNumbers && (
                            <td className='relative w-8 px-2 align-middle text-slate-400 text-[11px] select-none'>
                              {firstLeadCell === 'num' && sinceTick(id)}
                              <span className='inline-flex items-center gap-1'>
                                {searchExtraIds.has(id) ? (
                                  // Found by the search past the rows loaded here: its
                                  // place in the full list is not known, so no number.
                                  <span
                                    className='text-slate-300 dark:text-slate-600'
                                    data-tip='Found by the search — beyond the rows this table loads'
                                  >
                                    ·
                                  </span>
                                ) : (
                                  ri + 1
                                )}
                                {rowMatchPanel && (
                                  <RowMatchDot
                                    result={rowMatches.byRow.get(id)}
                                    title={rowMatchPanel.title}
                                  />
                                )}
                                {importOriginTip(id) && (
                                  <FileUp
                                    className='h-2.5 w-2.5 text-slate-300 dark:text-slate-500'
                                    aria-label='Imported line'
                                    data-tip={importOriginTip(id) ?? undefined}
                                  />
                                )}
                                {lineOverdue.has(id) && (
                                  <Clock
                                    className='h-2.5 w-2.5 text-amber-500'
                                    aria-label='Line overdue'
                                    data-tip={lineOverdueTip}
                                  />
                                )}
                                {(() => {
                                  const fails = failingLints(displayRow, rowLints)
                                  return fails.length ? (
                                    <AlertTriangle
                                      className='h-2.5 w-2.5 text-amber-500'
                                      aria-label='Line needs attention'
                                      data-tip={fails.join(' · ')}
                                    />
                                  ) : null
                                })()}
                              </span>
                            </td>
                          )}
                          {isPendingMode && (
                            <td className='relative px-3 py-1 align-middle w-20'>
                              {firstLeadCell === 'status' && sinceTick(id)}
                              {!showLineNumbers && rowMatchPanel && (
                                <RowMatchDot
                                  result={rowMatches.byRow.get(id)}
                                  title={rowMatchPanel.title}
                                />
                              )}
                              {!showLineNumbers && importOriginTip(id) && (
                                <FileUp
                                  className='mr-1 inline h-2.5 w-2.5 text-slate-300 dark:text-slate-500'
                                  aria-label='Imported line'
                                  data-tip={importOriginTip(id) ?? undefined}
                                />
                              )}
                              {!showLineNumbers && lineOverdue.has(id) && (
                                <Clock
                                  className='mr-1 inline h-2.5 w-2.5 text-amber-500'
                                  aria-label='Line overdue'
                                  data-tip={lineOverdueTip}
                                />
                              )}
                              {!showLineNumbers &&
                                (() => {
                                  const fails = failingLints(displayRow, rowLints)
                                  return fails.length ? (
                                    <AlertTriangle
                                      className='mr-1 inline h-2.5 w-2.5 text-amber-500'
                                      aria-label='Line needs attention'
                                      data-tip={fails.join(' · ')}
                                    />
                                  ) : null
                                })()}
                              {isPendingDelete ? (
                                <span className='inline-flex text-[10px] font-medium text-red-600 bg-red-50 border border-red-200 rounded px-1.5 py-0.5 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300'>
                                  Delete
                                </span>
                              ) : isPendingEdit && sinceOpened?.changed.has(id) ? (
                                <span
                                  data-row-changed-by-others=''
                                  data-tip='Someone else saved this line after you changed it. Save asks which value wins.'
                                  className='nvr-pop inline-flex whitespace-nowrap text-[10px] font-medium text-red-700 bg-red-50 border border-red-200 dark:text-red-300 dark:bg-red-500/10 dark:border-red-500/40 rounded px-1.5 py-0.5'
                                >
                                  Changed by others
                                </span>
                              ) : isPendingEdit ? (
                                <span className='nvr-pop inline-flex text-[10px] font-medium text-amber-600 bg-amber-50 border border-amber-200 dark:text-amber-400 dark:bg-amber-500/10 dark:border-amber-500/40 rounded px-1.5 py-0.5'>
                                  Edited
                                </span>
                              ) : null}
                            </td>
                          )}
                        </>
                      )}
                      {isEditing && !isPendingDelete && rowEditorMode === 'panel'
                        ? renderRowEditorPanel({
                            identity: `${showLineNumbers ? `Line ${ri + 1} · ` : ''}${rowIdentityLabel(displayRow)}`,
                            draft: editState?.draft ?? displayRow,
                            rowId: id,
                            saveLabel: 'Save',
                            onDelete: (e) => deleteRow(row, e),
                            drawer: renderDrawerRelations(id, editState?.draft ?? displayRow)
                          })
                        : (() => {
                            // Staged drawer edits (pending mode) haven't reached the
                            // stored rollup yet — overlay this row's live drawer
                            // snapshot so Allocated / Available read true.
                            const rowOverlay = liveOverlayDraft(displayRow, { rowKey: id })
                            return effectiveCols.map((c, ci) => {
                              if (isSummaryCol(c)) {
                                return (
                                  <td key={c.field} className='px-2 py-1 align-top'>
                                    <div className='py-0.5 overflow-hidden text-slate-500'>
                                      {summaryCellContent(c, displayRow)}
                                    </div>
                                  </td>
                                )
                              }
                              const isComputedWrite =
                                c.computed_type === 'write' && !!c.computed_formula
                              const computedDisplayVal = isComputedWrite
                                ? (evalClientFormula(
                                    c.computed_formula as string,
                                    isEditing ? (editState?.draft ?? displayRow) : displayRow
                                  ) ?? displayRow[c.field])
                                : null
                              // Cell history: a value someone CHANGED after the
                              // line was created carries who/when on hover and
                              // a glyph that opens the row's history on that
                              // very version. Creation values stay quiet.
                              const prov =
                                showRowRevisions && !isEditing && !isPendingDelete
                                  ? cellProvenance[id]?.[c.field]
                                  : undefined
                              const provTip = prov
                                ? `${c.label || titleCase(c.field)} · changed ${formatRelative(prov.at)} by ${prov.who}${
                                    prov.reason ? `\nReason: “${prov.reason}”` : ''
                                  }`
                                : undefined
                              return (
                                <td
                                  key={c.field}
                                  className={cn(
                                    'px-2 py-1 align-top',
                                    (prov ||
                                      (ci === 0 && firstLeadCell === 'data') ||
                                      partnerMarkFor(
                                        id,
                                        c.field,
                                        displayRow[c.field],
                                        inlineEdit
                                      )) &&
                                      'relative',
                                    compareData &&
                                      compareColumnClosed(
                                        compareData,
                                        displayRow[compareData.key_field],
                                        c.field
                                      ) &&
                                      'bg-slate-50/80 dark:bg-white/[0.035]'
                                  )}
                                  data-compare-closed={
                                    compareData &&
                                    compareColumnClosed(
                                      compareData,
                                      displayRow[compareData.key_field],
                                      c.field
                                    )
                                      ? ''
                                      : undefined
                                  }
                                  data-tip={provTip}
                                >
                                  {ci === 0 && firstLeadCell === 'data' && sinceTick(id)}
                                  {(() => {
                                    const m = partnerMarkFor(
                                      id,
                                      c.field,
                                      displayRow[c.field],
                                      inlineEdit
                                    )
                                    return m ? (
                                      <PartnerNeedCellMark field={c.field} mark={m} />
                                    ) : null
                                  })()}
                                  {prov?.reason && (
                                    // #513: a change made FOR a stated reason carries a
                                    // corner mark, like a spreadsheet comment — the
                                    // reason itself rides the cell's tip.
                                    <span
                                      aria-hidden='true'
                                      data-cell-reason
                                      className='pointer-events-none absolute left-0 top-0 h-0 w-0 border-r-[6px] border-t-[6px] border-r-transparent border-t-nvr-cyan'
                                    />
                                  )}
                                  {prov && (
                                    <button
                                      type='button'
                                      aria-label={`History of ${c.label || titleCase(c.field)}`}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setHistoryFocus(prov.revision_id)
                                        setHistoryRow(row)
                                      }}
                                      className='absolute right-0.5 top-0.5 rounded p-px text-slate-300 opacity-0 transition-opacity duration-150 hover:text-nvr-cyan focus-visible:opacity-100 group-hover/row:opacity-100 dark:text-slate-500'
                                    >
                                      <History className='h-2.5 w-2.5' aria-hidden='true' />
                                    </button>
                                  )}
                                  {isComputedWrite ? (
                                    <div className='py-0.5 overflow-hidden text-slate-500 italic'>
                                      {renderCell(c, computedDisplayVal)}
                                    </div>
                                  ) : (inlineEdit && !isPendingDelete) ||
                                    isM2MIface(c.interface) ? (
                                    // A field a rule LOCKS on this row is read-only here too
                                    // (the server drops the write anyway) and says why on hover.
                                    <div
                                      onClick={(e) => e.stopPropagation()}
                                      data-tip={
                                        inlineEdit && editState?.locks?.includes(c.field)
                                          ? lockReasonText(c.field)
                                          : adminOnlyLocked(c)
                                            ? 'Only administrators can change this field'
                                            : undefined
                                      }
                                      data-grid-cell={inlineEdit ? cellKey(id, c.field) : undefined}
                                    >
                                      <FieldRenderer
                                        field={
                                          { ...c, sort: c.sort ?? 0 } as Parameters<
                                            typeof FieldRenderer
                                          >[0]['field']
                                        }
                                        value={editState?.draft[c.field] ?? null}
                                        onChange={(v) => setDraftField(c.field, v)}
                                        relations={childRelations}
                                        collection={relatedCollection}
                                        itemId={id}
                                        cascadeFilter={fieldCascadeFilters[c.field]}
                                        narrowedBy={fieldCascadeNarrowed[c.field]}
                                        pinnedOption={pinnedOptionFor(
                                          c.field,
                                          editState?.draft ?? {}
                                        )}
                                        displayOnly={
                                          !inlineEdit ||
                                          isPendingDelete ||
                                          adminOnlyLocked(c) ||
                                          (inlineEdit && !!editState?.locks?.includes(c.field))
                                        }
                                      />
                                    </div>
                                  ) : c.interface === 'formula-column' ? (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(
                                        c,
                                        rowOverlay[c.field],
                                        row.id != null ? String(row.id) : undefined,
                                        rowOverlay
                                      )}
                                    </div>
                                  ) : c.computed_type === 'rollup' ? (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(
                                        c,
                                        rowOverlay[c.field] ?? displayRow[c.field],
                                        row.id != null ? String(row.id) : undefined
                                      )}
                                    </div>
                                  ) : (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(
                                        c,
                                        displayRow[c.field],
                                        row.id != null ? String(row.id) : undefined
                                      )}
                                    </div>
                                  )}
                                  {compareData && (
                                    <CompareCell
                                      data={compareData}
                                      row={compareRowFor(compareData, displayRow)}
                                      rowKey={displayRow[compareData.key_field]}
                                      column={c.field}
                                      planned={
                                        inlineEdit && !isPendingDelete
                                          ? editState?.draft[c.field]
                                          : displayRow[c.field]
                                      }
                                      columnLabel={compareLabelFor(c)}
                                      plannedRow={displayRow}
                                      onAdjust={
                                        !readOnly && !isPendingDelete && row.id != null
                                          ? (patchValues, reason) =>
                                              void stageAdjust(String(row.id), patchValues, reason)
                                          : undefined
                                      }
                                    />
                                  )}
                                </td>
                              )
                            })
                          })()}
                      {!(isEditing && !isPendingDelete && rowEditorMode === 'panel') && (
                        <td className='px-1 py-1 align-middle'>
                          {inlineEdit && !isPendingDelete ? (
                            <div
                              className='flex items-stretch gap-1'
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type='button'
                                disabled={saving}
                                onClick={saveEdit}
                                className='rounded px-2 h-9 bg-nvr-cyan text-white text-[11px] font-medium hover:brightness-110 disabled:opacity-50'
                              >
                                {saving ? '…' : 'Save'}
                              </button>
                              <button
                                type='button'
                                onClick={cancelEdit}
                                className='rounded px-1.5 h-9 text-slate-400 hover:text-slate-700 text-[11px]'
                              >
                                ✕
                              </button>
                            </div>
                          ) : (
                            <div className='flex items-center justify-end gap-0.5'>
                              {isPendingDelete ? (
                                <button
                                  type='button'
                                  title='Undo delete'
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    staging?.cancelPendingDelete(relatedCollection, manyField, id)
                                  }}
                                  className='rounded px-1.5 py-0.5 text-[10px] text-red-500 hover:text-red-700 border border-red-200 hover:border-red-400'
                                >
                                  Undo
                                </button>
                              ) : (
                                <>
                                  {/* Who holds this line, without hovering (touch has no hover). */}
                                  {lineLock.readOnly && (
                                    <span
                                      data-line-lock-holder
                                      aria-label={`${lineLock.by ?? 'Someone'} is editing this line`}
                                      className='mr-0.5 inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-amber-300 bg-amber-50 pl-1 pr-1.5 text-[10px] font-semibold text-amber-800 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-200'
                                    >
                                      <Lock className='h-2.5 w-2.5' aria-hidden />
                                      {personInitials(lineLock.by ?? '?')}
                                    </span>
                                  )}
                                  {isPendingEdit && (
                                    <button
                                      type='button'
                                      title='Undo edit'
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        staging?.cancelPendingEdit(relatedCollection, manyField, id)
                                        // The queued edit carried this row's staged unit/allocation
                                        // ops — undoing it must revert those overlays too.
                                        setDrawerLiveRows((prev) => {
                                          const next: typeof prev = {}
                                          for (const [k, v] of Object.entries(prev))
                                            if (!k.startsWith(`${id}|`)) next[k] = v
                                          return next
                                        })
                                      }}
                                      className='rounded p-0.5 text-amber-400 hover:text-amber-600 text-[10px]'
                                    >
                                      ↩
                                    </button>
                                  )}
                                  {tools?.duplicate && !readOnly && id != null && (
                                    <button
                                      type='button'
                                      title={tools.duplicate.label}
                                      aria-label={`${tools.duplicate.label} ${lineLabelOf(rows, String(id), rowOrderField).toLowerCase()}`}
                                      data-row-duplicate={String(id)}
                                      disabled={bulkAdding}
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        void duplicateRow(row)
                                      }}
                                      className='rounded p-0.5 text-slate-300 hover:text-nvr-cyan disabled:opacity-50'
                                    >
                                      <Copy className='h-3 w-3' />
                                    </button>
                                  )}
                                  {rowComments && id != null && (
                                    <RowCommentButton
                                      collection={relatedCollection}
                                      rowId={String(id)}
                                      count={rowCommentCounts[String(id)] ?? 0}
                                      parent={
                                        parentCollection && !isNew
                                          ? { collection: parentCollection, item: String(parentId) }
                                          : undefined
                                      }
                                    />
                                  )}
                                  {showRowRevisions && (
                                    <button
                                      type='button'
                                      title='Row history'
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setHistoryRow(row)
                                      }}
                                      className='rounded p-0.5 text-slate-300 hover:text-nvr-cyan'
                                    >
                                      <History className='h-3 w-3' />
                                    </button>
                                  )}
                                  {id != null && !String(id).startsWith('pending') && (
                                    <RowWatchButton
                                      collection={relatedCollection}
                                      rowId={String(id)}
                                      rowLabel={rowLabelOf(row)}
                                    />
                                  )}
                                  {!readOnly && (
                                    <DeleteLineButton
                                      saved={id != null && !String(id).startsWith('pending')}
                                      onDelete={(e) => deleteRow(row, e)}
                                    />
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                    {!splitMode && rowSoftLock?.rowKey === id && (
                      <tr data-row-soft-lock-row=''>
                        <td colSpan={nestedColSpan} className='p-0'>
                          {renderRowSoftLockStrip(rowSoftLock, 'row')}
                        </td>
                      </tr>
                    )}
                    {isEditing && rowEditorMode === 'inline' && remoteRowChanges.length > 0 && (
                      <tr data-row-remote-change-row=''>
                        <td colSpan={nestedColSpan} className='px-2 pt-2'>
                          {renderRemoteRowStrip(id)}
                        </td>
                      </tr>
                    )}
                    {lineError && (
                      <tr>
                        <td
                          colSpan={nestedColSpan}
                          className='border-b border-red-100 bg-red-50/60 px-3 py-1 text-[11px] leading-snug text-red-700 dark:border-red-900/30 dark:bg-red-900/10 dark:text-red-400'
                        >
                          ⚠ {lineError}
                        </td>
                      </tr>
                    )}
                    {isEditing &&
                      !isPendingDelete &&
                      rowEditorMode === 'inline' &&
                      drawerRelations &&
                      drawerRelations.length > 0 && (
                        <tr
                          data-o2m-editing
                          className='border-b border-slate-100 bg-[#f0fbff]/60 dark:bg-nvr-cyan/5'
                        >
                          <td colSpan={nestedColSpan} className='px-3 py-2'>
                            <div className='space-y-2'>
                              {drawerRelations.map((dr) => {
                                const relField = typeof dr === 'string' ? dr : dr.field
                                const relHint = typeof dr === 'string' ? undefined : dr.hint
                                const relMatch = typeof dr === 'string' ? undefined : dr.match
                                const rowData = (editState?.draft ?? displayRow) as Record<
                                  string,
                                  unknown
                                >
                                const matched = relMatch
                                  ? buildMatchedDrawer(
                                      relMatch,
                                      rowData,
                                      parentId,
                                      parentDraftCtx?.draft
                                    )
                                  : null
                                return (
                                  <NestedRelationEditor
                                    key={relField}
                                    parentCollection={relatedCollection}
                                    relationField={relField}
                                    parentRowId={id}
                                    parentDraft={editState?.draft ?? displayRow}
                                    hint={relHint}
                                    outerGridInvalidateKey={[
                                      'o2m-rows',
                                      relatedCollection,
                                      manyField,
                                      parentId
                                    ]}
                                    {...(relMatch
                                      ? {
                                          matchCollection: relMatch.collection,
                                          matchQuery: matched?.query ?? null,
                                          matchSeed: matched?.seed ?? {}
                                        }
                                      : isPendingMode
                                        ? {
                                            deferred: true,
                                            stagedOps:
                                              (editState?.draft[`__nested_ops_${relField}`] as
                                                | NestedOps
                                                | undefined) ?? EMPTY_NESTED_OPS,
                                            onStagedOpsChange: (ops: NestedOps) =>
                                              setDraftField(`__nested_ops_${relField}`, ops)
                                          }
                                        : {})}
                                  />
                                )
                              })}
                            </div>
                          </td>
                        </tr>
                      )}
                  </Fragment>
                )
              })}

            {/* New row being entered. Distinct from both the saved rows and the
              staged pending ones: this is the row currently being typed. */}
            {isEditingNew && splitMode && (
              <tr
                data-o2m-editing
                className='border-b border-slate-100 bg-[#e6f8ff] dark:bg-nvr-cyan/15'
              >
                <td
                  colSpan={nestedColSpan}
                  className='px-3 py-1.5 text-[11px] text-slate-500 dark:text-slate-400'
                >
                  {showLineNumbers ? `Line ${rows.length + pendingRows.length + 1} · ` : ''}
                  New line — fill it in below
                </td>
              </tr>
            )}
            {isEditingNew && !splitMode && (
              <tr
                data-o2m-editing
                className='border-b border-slate-100 bg-[#f0fbff] dark:bg-nvr-cyan/5'
              >
                {rowEditorMode !== 'panel' && (
                  <>
                    {selectColOn && <td className='w-7' />}
                    {(rowOrderField || isNew || isPendingMode) && <td className='w-6' />}
                    {/* This row had no number cell at all, so every column after it
                      sat one place left of its header. It also shows the number the
                      row is about to take, continuing past the saved and staged
                      rows, rather than nothing. */}
                    {showLineNumbers && (
                      <td className='w-8 px-2 align-middle text-slate-400 text-[11px] select-none'>
                        {rows.length + pendingRows.length + 1}
                      </td>
                    )}
                    {(isNew || isPendingMode) && <td className='px-3 py-1.5' />}
                  </>
                )}
                {rowEditorMode === 'panel'
                  ? renderRowEditorPanel({
                      identity: `${showLineNumbers ? `Line ${rows.length + pendingRows.length + 1} · ` : ''}New line`,
                      draft: editState!.draft,
                      rowId: undefined,
                      saveLabel: 'Save',
                      drawer: renderDrawerRelations(undefined, editState!.draft)
                    })
                  : effectiveCols.map((c) => {
                      if (isSummaryCol(c)) {
                        return (
                          <td key={c.field} className='px-2 py-1 align-top'>
                            <div className='py-0.5 overflow-hidden text-slate-500'>
                              {summaryCellValue(c, editState!.draft, true)}
                            </div>
                          </td>
                        )
                      }
                      const isComputedWrite = c.computed_type === 'write' && !!c.computed_formula
                      const isMM = isM2MIface(c.interface)
                      const m2mKey = `__m2m_${c.field}`
                      const m2mTarget = isMM ? resolveM2MTarget(c) : null
                      return (
                        <td key={c.field} className='px-2 py-1 align-top'>
                          {isComputedWrite ? (
                            <div className='py-0.5 overflow-hidden text-slate-500 italic'>
                              {renderCell(
                                c,
                                evalClientFormula(c.computed_formula as string, editState!.draft) ??
                                  null
                              )}
                            </div>
                          ) : isMM && m2mTarget ? (
                            <div onClick={(e) => e.stopPropagation()}>
                              <RelationCombobox
                                collection={m2mTarget.targetCollection}
                                value={editState!.draft[m2mKey] ?? null}
                                onChange={(v) => setDraftField(m2mKey, v)}
                                extraFilter={fieldCascadeFilters[c.field]}
                              />
                            </div>
                          ) : (
                            <div onClick={(e) => e.stopPropagation()}>
                              <FieldRenderer
                                field={
                                  { ...c, sort: c.sort ?? 0 } as Parameters<
                                    typeof FieldRenderer
                                  >[0]['field']
                                }
                                value={editState!.draft[c.field] ?? null}
                                onChange={(v) => setDraftField(c.field, v)}
                                relations={childRelations}
                                collection={relatedCollection}
                                itemId='new'
                                cascadeFilter={fieldCascadeFilters[c.field]}
                                narrowedBy={fieldCascadeNarrowed[c.field]}
                                pinnedOption={pinnedOptionFor(c.field, editState!.draft)}
                              />
                            </div>
                          )}
                        </td>
                      )
                    })}
                {rowEditorMode !== 'panel' && (
                  <td className='px-1 py-1 align-middle'>
                    <div className='flex items-stretch gap-1'>
                      <button
                        type='button'
                        disabled={saving}
                        onClick={saveEdit}
                        className='rounded px-2 h-9 bg-nvr-cyan text-white text-[11px] font-medium hover:brightness-110 disabled:opacity-50'
                      >
                        {saving ? '…' : 'Add'}
                      </button>
                      <button
                        type='button'
                        onClick={cancelEdit}
                        className='rounded px-1.5 h-9 text-slate-400 hover:text-slate-700 text-[11px]'
                      >
                        ✕
                      </button>
                    </div>
                  </td>
                )}
              </tr>
            )}

            {rows.length === 0 && pendingRows.length === 0 && !isEditingNew && (
              <tr>
                <td colSpan={nestedColSpan} className='px-3 py-14 text-center text-slate-400'>
                  {emptyLabel
                    ? `No ${emptyLabel.toLowerCase()} yet`
                    : isNew
                      ? 'No pending rows'
                      : 'No rows yet'}
                </td>
              </tr>
            )}

            {/* Addendum view rows */}
            {!isNew &&
              activeView !== 'original' &&
              (() => {
                const entry = addendumO2MEntries.find((e) => e.addendumId === activeView)
                const colCount =
                  (enableReorder && (rowOrderField || isPendingMode) ? 1 : 0) +
                  (showLineNumbers ? 1 : 0) +
                  (isPendingMode ? 1 : 0) +
                  effectiveCols.length +
                  1
                // Field untouched by this addendum → show the record's CURRENT rows
                // read-only, so the form stays complete in addendum view. Only an
                // entry that exists but is EMPTY means "addendum proposes no rows".
                if (!entry) {
                  if (rows.length === 0)
                    return (
                      <tr>
                        <td
                          colSpan={colCount}
                          className='px-3 py-8 text-center text-[11px] text-slate-400'
                        >
                          {emptyLabel ? `No ${emptyLabel.toLowerCase()} yet` : 'No rows'}
                        </td>
                      </tr>
                    )
                  return rows.map((row, ri) => (
                    <tr key={ri} className='border-b border-slate-100'>
                      {enableReorder && (rowOrderField || isPendingMode) && <td className='w-6' />}
                      {showLineNumbers && (
                        <td className='w-8 px-2 align-middle text-[11px] text-slate-400 select-none'>
                          {ri + 1}
                        </td>
                      )}
                      {isPendingMode && <td className='w-20' />}
                      {effectiveCols.map((c) => (
                        <td key={c.field} className='px-2 py-1.5 text-[11px] text-slate-700'>
                          {isSummaryCol(c)
                            ? summaryCellContent(c, row)
                            : renderCell(
                                c,
                                row[c.field],
                                row.id != null ? String(row.id) : undefined
                              )}
                        </td>
                      ))}
                      <td className='w-20' />
                    </tr>
                  ))
                }
                // What the rows are compared against: a settled addendum's
                // lines BEFORE it (server snapshot), else the live lines.
                const baseList = entry.baseRows ?? rows
                const proposedIds = new Set(
                  entry.rows.filter((r) => r.id != null).map((r) => String(r.id))
                )
                const removedRows = sortRowsByField(baseList, sortField, sortDir).filter(
                  (r) => r.id != null && !proposedIds.has(String(r.id))
                )
                if (entry.rows.length === 0 && removedRows.length === 0)
                  return (
                    <tr>
                      <td
                        colSpan={colCount}
                        className='px-3 py-8 text-center text-[11px] text-amber-500'
                      >
                        No proposed rows in this addendum
                      </td>
                    </tr>
                  )
                const removedTrs = removedRows.map((rawRow, ri) => {
                  const row = applyComputedFields(
                    { ...rawRow } as Record<string, unknown>,
                    rawRow as Record<string, unknown>
                  )
                  return (
                    <tr
                      key={`removed-${String(rawRow.id ?? ri)}`}
                      className='border-b border-red-100 bg-red-50/40 dark:border-red-500/25 dark:bg-red-500/10'
                    >
                      {enableReorder && (rowOrderField || isPendingMode) && <td className='w-6' />}
                      {showLineNumbers && (
                        <td className='w-8 px-2 align-middle text-[11px] text-red-300 select-none'>
                          –
                        </td>
                      )}
                      {isPendingMode && <td className='w-20' />}
                      {effectiveCols.map((c) => (
                        <td
                          key={c.field}
                          className='px-2 py-1.5 text-[11px] text-red-700/70 line-through dark:text-red-300/70'
                        >
                          {isSummaryCol(c)
                            ? summaryCellContent(c, row)
                            : renderCell(
                                c,
                                row[c.field],
                                row.id != null ? String(row.id) : undefined
                              )}
                        </td>
                      ))}
                      <td className='w-20 px-2 py-1.5 text-right'>
                        <span className='text-[10px] font-medium uppercase tracking-wide text-red-400'>
                          Removed
                        </span>
                      </td>
                    </tr>
                  )
                })
                // Proposed rows are stored in the order the addendum was drafted
                // (record id order), so they follow the grid's own sort rule like
                // the record's rows do — a line list must read in line order.
                const proposedTrs = sortRowsByField(entry.rows, sortField, sortDir).map(
                  (rawRow, ri) => {
                    // Derived columns must be recomputed on BOTH sides before the
                    // diff. An addendum that changes a quantity changes the line's
                    // money too, and a reviewer reading a stale stored total would
                    // approve a figure the save then recalculates to something else.
                    // Proposed rows are stored WITHOUT their relation-path
                    // columns (PO #, Qty Billed …) — those resolve by row id.
                    const row = applyComputedFields(
                      {
                        ...rawRow,
                        ...(rawRow.id != null ? (resolvedPathRows?.[String(rawRow.id)] ?? {}) : {})
                      } as Record<string, unknown>,
                      // A settled snapshot row IS what was stored — never re-derive it.
                      entry.baseRows ? (rawRow as Record<string, unknown>) : undefined
                    )
                    const rawOrig =
                      row.id != null
                        ? baseList.find((r) => String(r.id) === String(row.id))
                        : undefined
                    const origRow = rawOrig
                      ? applyComputedFields(
                          { ...rawOrig } as Record<string, unknown>,
                          rawOrig as Record<string, unknown>
                        )
                      : undefined
                    const isNewRow = !origRow
                    const changedFields = new Set(
                      isNewRow
                        ? displayCols.map((c) => c.field)
                        : displayCols
                            // A snapshot that never carried a column (an imported
                            // one predates it) says nothing about it — not a change.
                            .filter((c) => !entry.baseRows || c.field in origRow!)
                            .filter(
                              (c) => String(row[c.field] ?? '') !== String(origRow![c.field] ?? '')
                            )
                            .map((c) => c.field)
                    )
                    const rowChanged = isNewRow || changedFields.size > 0
                    return (
                      <tr
                        key={ri}
                        className={
                          rowChanged
                            ? 'border-b border-amber-100 bg-amber-50/40 dark:border-amber-500/25 dark:bg-amber-400/10'
                            : 'border-b border-slate-100'
                        }
                      >
                        {enableReorder && (rowOrderField || isPendingMode) && (
                          <td className='w-6' />
                        )}
                        {showLineNumbers && (
                          <td
                            className={`w-8 px-2 align-middle text-[11px] select-none ${rowChanged ? 'text-amber-400' : 'text-slate-400'}`}
                          >
                            {ri + 1}
                          </td>
                        )}
                        {isPendingMode && <td className='w-20' />}
                        {effectiveCols.map((c) => (
                          <td
                            key={c.field}
                            className={`px-2 py-1.5 text-[11px] ${changedFields.has(c.field) ? 'bg-amber-50 text-amber-900 dark:bg-amber-400/15 dark:text-amber-300' : 'text-slate-700 dark:text-slate-300'}`}
                          >
                            {isSummaryCol(c)
                              ? summaryCellContent(c, row)
                              : renderCell(
                                  c,
                                  row[c.field],
                                  row.id != null ? String(row.id) : undefined
                                )}
                          </td>
                        ))}
                        <td className='w-20 px-2 py-1.5 text-right'>
                          {rowChanged && (
                            <span className='text-[10px] font-medium uppercase tracking-wide text-amber-400'>
                              {isNewRow ? 'New' : 'Modified'}
                            </span>
                          )}
                        </td>
                      </tr>
                    )
                  }
                )
                return [...proposedTrs, ...removedTrs]
              })()}
            {/* Pending rows render AFTER saved ones: a row added to an
              existing record belongs at the end of the list, not above
              lines that already exist. */}
            {/* Pending rows (new parent OR pending-save mode) */}
            {!isNew && activeView === 'original' && savedRowsShown.length > renderCap && (
              <tr ref={renderSentinelRef}>
                <td
                  colSpan={nestedColSpan}
                  className='px-3 py-2 text-center text-[11px] text-slate-400'
                >
                  Showing {formatNumber(renderCap)} of {formatNumber(savedRowsShown.length)}{' '}
                  {gridSearching ? 'matching rows' : 'rows'} — scroll to load more
                </td>
              </tr>
            )}
            {gridSearching &&
              savedRowsShown.length === 0 &&
              // Unsaved rows kept in view (dimmed) are not matches either.
              pendingRowsVis.every((v) => v !== 'show') &&
              !isEditingNew && (
                <tr data-grid-search-empty=''>
                  <td
                    colSpan={nestedColSpan}
                    className='px-3 py-8 text-center text-[12px] text-slate-400 dark:text-slate-500'
                  >
                    {serverSearch.loading ? (
                      <span className='inline-flex items-center gap-1.5'>
                        <Loader2 className='h-3.5 w-3.5 animate-spin' aria-hidden='true' />
                        Searching all {gridSavedTotal.toLocaleString('en-US')} rows…
                      </span>
                    ) : (
                      <>
                        No rows match “{deferredGridSearch.trim()}”
                        {gridPartial && !serverSearch.error
                          ? ` in all ${gridSavedTotal.toLocaleString('en-US')} rows`
                          : ''}
                        .{' '}
                        <button
                          type='button'
                          onClick={() => {
                            setGridSearch('')
                            gridSearchInputRef.current?.focus()
                          }}
                          className='font-medium text-nvr-cyan underline-offset-2 hover:underline'
                        >
                          Clear search
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              )}
            {/* Series rows with NO grid row: spend that landed under a key nobody
                planned for must never be invisible — it renders as a read-only
                ghost row the reader can turn into a real one. */}
            {compareData &&
              activeView === 'original' &&
              (() => {
                const seen = new Set<string>()
                for (const r of rows ?? []) seen.add(String(r[compareData.key_field] ?? ''))
                for (const r of pendingRows) seen.add(String(r[compareData.key_field] ?? ''))
                const ghosts = compareData.rows.filter((r) => !seen.has(String(r.key)))
                if (ghosts.length === 0) return null
                return ghosts.map((g) => (
                  <tr
                    key={`compare-ghost:${String(g.key)}`}
                    data-o2m-compare-ghost={String(g.key)}
                    className='border-b border-dashed border-slate-200 bg-slate-50/60 dark:border-border dark:bg-white/[0.025]'
                  >
                    {selectColOn && <td />}
                    {enableReorder && (rowOrderField || isNew || isPendingMode) && <td />}
                    {showLineNumbers && <td />}
                    {(isNew || isPendingMode) && (
                      <td className='px-3 py-1 align-top'>
                        <span className='text-[10px] font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400'>
                          {compareData.label} only
                        </span>
                      </td>
                    )}
                    {effectiveCols.map((c) =>
                      c.field === compareData.key_field ? (
                        <td key={c.field} className='px-2 py-1 align-top'>
                          <div className='py-0.5 text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                            {String(g.key)}
                          </div>
                          <div
                            className='mt-0.5 text-[10.5px] text-slate-600 dark:text-slate-300'
                            data-tip={`${compareData.label} recorded for ${String(g.key)} with no ${
                              emptyLabel ? emptyLabel.toLowerCase() : 'row'
                            } to compare against — add a row for ${String(g.key)} to plan against it`}
                          >
                            No plan for this {titleCase(compareData.key_field).toLowerCase()}
                          </div>
                        </td>
                      ) : (
                        <td
                          key={c.field}
                          className={cn(
                            'px-2 py-1 align-top',
                            compareColumnClosed(compareData, g.key, c.field) &&
                              'bg-slate-100/70 dark:bg-white/[0.035]'
                          )}
                        >
                          {compareData.columns.includes(c.field) && (
                            <div className='py-0.5 text-[12px] text-slate-300 dark:text-slate-600'>
                              —
                            </div>
                          )}
                          <CompareCell
                            data={compareData}
                            row={g}
                            rowKey={g.key}
                            column={c.field}
                            planned={0}
                            columnLabel={compareLabelFor(c)}
                          />
                        </td>
                      )
                    )}
                    <td />
                  </tr>
                ))
              })()}
            {pendingRows.length > 0 &&
              pendingRows.map((row, ri) => {
                const pendingRowId = `pending:${ri}`
                const searchVis = pendingRowsVis[ri] ?? 'show'
                if (searchVis === 'hide') return null
                const isEditing = editState?.rowId === pendingRowId
                const inlineEdit = isEditing && !splitMode
                const isPDragging = dragIdx === ri
                const isPDropTarget = dropIdx === ri && dragIdx !== ri
                const isPrefilled = !!row.__prefilled
                return (
                  <Fragment key={ri}>
                    <tr
                      // THE pending-row close bug: without this attribute the
                      // outside-click classifier can't recognize its own editor, so
                      // every click INSIDE an open pending-row form classified as
                      // outside and committed it shut. Saved rows always had it.
                      data-o2m-editing={isEditing ? '' : undefined}
                      data-o2m-row={`${relatedCollection}:${pendingRowId}`}
                      data-grid-search-dim={searchVis === 'dim' ? '' : undefined}
                      data-tip={
                        searchVis === 'dim'
                          ? 'Not saved yet — kept in view while you search'
                          : undefined
                      }
                      tabIndex={splitMode ? -1 : undefined}
                      draggable={enableReorder && !isEditing && !gridSearching}
                      onDragStart={() => handleDragStart(ri)}
                      onDragOver={(e) => handleDragOver(e, ri)}
                      onDrop={(e) => {
                        e.preventDefault()
                        if (dragIdx !== null && dropIdx !== null && dragIdx !== dropIdx) {
                          staging?.reorderRows(relatedCollection, manyField, dragIdx, dropIdx)
                        }
                        handleDragEnd()
                      }}
                      onDragEnd={handleDragEnd}
                      onClick={() => !isEditing && startPendingEdit(row, ri)}
                      onBlur={(e) => {
                        if (!isEditing || saving) return
                        if ((e.currentTarget as HTMLElement).contains(e.relatedTarget as Node))
                          return
                        if (isEditorNode(e.relatedTarget as Node | null)) return
                        blurTimerRef.current = setTimeout(() => {
                          if (lastDownInsideRef.current) return
                          if (isEditorNode(document.activeElement)) return
                          void saveEdit()
                        }, 150)
                      }}
                      onFocus={() => {
                        if (blurTimerRef.current) {
                          clearTimeout(blurTimerRef.current)
                          blurTimerRef.current = null
                        }
                      }}
                      className={cn(
                        'nvr-rise-in border-b border-slate-100 transition-colors',
                        isPDragging ? 'opacity-40' : '',
                        isPDropTarget ? 'border-t-2 border-t-nvr-cyan' : '',
                        isEditing
                          ? splitMode
                            ? 'bg-[#e6f8ff] outline-none dark:bg-nvr-cyan/15 cursor-default'
                            : 'bg-[#f0fbff] dark:bg-nvr-cyan/5 cursor-default'
                          : isPrefilled
                            ? 'hover:bg-slate-50 dark:hover:bg-muted cursor-pointer'
                            : 'bg-amber-50/40 hover:bg-amber-50/70 dark:bg-amber-400/10 dark:hover:bg-amber-400/15 cursor-pointer',
                        searchVis === 'dim' && 'opacity-50 hover:opacity-100'
                      )}
                    >
                      {!(isEditing && rowEditorMode === 'panel') && (
                        <>
                          {selectColOn && (
                            <td
                              className='w-7 px-1.5 align-middle'
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => e.stopPropagation()}
                            >
                              <input
                                type='checkbox'
                                aria-label={`Select line ${rows.length + ri + 1}`}
                                className='accent-nvr-cyan'
                                checked={selectedIds.has(pendingRowId)}
                                onChange={() => toggleSelected(pendingRowId)}
                              />
                            </td>
                          )}
                          {enableReorder && (
                            <td
                              className='w-6 px-1 align-middle'
                              onClick={(e) => e.stopPropagation()}
                            >
                              <GripVertical className='h-3 w-3 text-slate-300 cursor-grab' />
                            </td>
                          )}
                          {/* Continue the sequence rather than restarting: a new row
                        showed "1" beside the saved row already numbered 1. */}
                          {showLineNumbers && (
                            <td className='w-8 px-2 align-middle text-slate-400 text-[11px] select-none'>
                              <span className='inline-flex items-center gap-1'>
                                {rows.length + ri + 1}
                                {(() => {
                                  const fails = failingLints(
                                    isEditing ? (editState?.draft ?? row) : row,
                                    rowLints
                                  )
                                  return fails.length ? (
                                    <AlertTriangle
                                      className='h-2.5 w-2.5 text-amber-500'
                                      aria-label='Line needs attention'
                                      data-tip={fails.join(' · ')}
                                    />
                                  ) : null
                                })()}
                              </span>
                            </td>
                          )}
                          <td className='px-3 py-1 align-middle w-16'>
                            {!isEditing && !isPrefilled && (
                              <span className='nvr-pop inline-flex text-[10px] font-medium text-amber-600 bg-amber-50 border border-amber-200 dark:text-amber-400 dark:bg-amber-500/10 dark:border-amber-500/40 rounded px-1.5 py-0.5'>
                                Pending
                              </span>
                            )}
                            {!isEditing &&
                              isPrefilled &&
                              row.id != null &&
                              editedPendingIds.has(row.id as string | number) && (
                                <span className='inline-flex text-[10px] font-medium text-blue-600 bg-blue-50 border border-blue-200 rounded px-1.5 py-0.5'>
                                  Edited
                                </span>
                              )}
                          </td>
                        </>
                      )}
                      {isEditing && rowEditorMode === 'panel'
                        ? renderRowEditorPanel({
                            identity: `${showLineNumbers ? `Line ${rows.length + ri + 1} · ` : ''}${rowIdentityLabel(isEditing ? editState!.draft : row)}`,
                            draft: editState?.draft ?? row,
                            rowId: pendingRowId,
                            saveLabel: 'Save',
                            onDelete: (e) => {
                              e.stopPropagation()
                              staging?.removeRow(relatedCollection, manyField, ri)
                            },
                            // Grandchild rows for an unsaved row stage against the
                            // draft, so there is no row id to pass yet.
                            drawer: renderDrawerRelations(undefined, editState?.draft ?? row)
                          })
                        : (() => {
                            // Collapsed pending row: rollups/formulas have no stored
                            // value yet — derive them from the row's own staged data so
                            // Allocated / Available read true before the parent saves.
                            const rowOverlay = liveOverlayDraft(
                              isEditing ? editState!.draft : row,
                              { rowKey: pendingRowId }
                            )
                            return effectiveCols.map((c) => {
                              if (isSummaryCol(c)) {
                                return (
                                  <td key={c.field} className='px-2 py-1 align-top'>
                                    <div className='py-0.5 overflow-hidden text-slate-500'>
                                      {summaryCellValue(
                                        c,
                                        isEditing ? editState!.draft : row,
                                        true
                                      )}
                                    </div>
                                  </td>
                                )
                              }
                              const isComputedWrite =
                                c.computed_type === 'write' && !!c.computed_formula
                              const isMM = isM2MIface(c.interface)
                              const m2mKey = `__m2m_${c.field}`
                              const m2mTarget = isMM && inlineEdit ? resolveM2MTarget(c) : null
                              // A prefilled pending row (addendum proposals keep
                              // their source id) has its relation paths resolved
                              // like a saved row — read them from the resolve
                              // map, since the staged object never carries them.
                              const resolvedCell =
                                c.interface === 'relation-path' && row.id != null
                                  ? resolvedPathRows?.[String(row.id)]?.[c.field]
                                  : undefined
                              const displayVal = isComputedWrite
                                ? (evalClientFormula(
                                    c.computed_formula as string,
                                    isEditing ? editState!.draft : row
                                  ) ?? row[c.field])
                                : isEditing
                                  ? (editState!.draft[c.field] ?? resolvedCell)
                                  : (row[c.field] ?? resolvedCell)
                              // A staged import line: cells an auto-fill rule wrote
                              // (not the file) say so on hover.
                              const ruleSet = Array.isArray(row.__rule_set)
                                ? (row.__rule_set as string[]).includes(c.field)
                                : false
                              return (
                                <td
                                  key={c.field}
                                  className={cn(
                                    'px-2 py-1 align-top',
                                    partnerMarkFor(pendingRowId, c.field, displayVal, isEditing) &&
                                      'relative',
                                    ruleSet &&
                                      !isEditing &&
                                      '[&>div]:underline [&>div]:decoration-dotted [&>div]:decoration-amber-400 [&>div]:underline-offset-2'
                                  )}
                                  data-tip={
                                    ruleSet && !isEditing
                                      ? `${c.label || titleCase(c.field)} · set by an auto-fill rule, not the file`
                                      : undefined
                                  }
                                >
                                  {(() => {
                                    const m = partnerMarkFor(
                                      pendingRowId,
                                      c.field,
                                      displayVal,
                                      isEditing
                                    )
                                    return m ? (
                                      <PartnerNeedCellMark field={c.field} mark={m} />
                                    ) : null
                                  })()}
                                  {isComputedWrite ? (
                                    <div className='py-0.5 overflow-hidden text-slate-500 italic'>
                                      {renderCell(c, displayVal)}
                                    </div>
                                  ) : isMM && inlineEdit && m2mTarget ? (
                                    <div onClick={(e) => e.stopPropagation()}>
                                      <RelationCombobox
                                        collection={m2mTarget.targetCollection}
                                        value={editState!.draft[m2mKey] ?? null}
                                        onChange={(v) => setDraftField(m2mKey, v)}
                                        extraFilter={fieldCascadeFilters[c.field]}
                                      />
                                    </div>
                                  ) : isMM ? (
                                    <span className='text-slate-300 text-[11px]'>—</span>
                                  ) : inlineEdit ? (
                                    <div onClick={(e) => e.stopPropagation()}>
                                      <FieldRenderer
                                        field={
                                          { ...c, sort: c.sort ?? 0 } as Parameters<
                                            typeof FieldRenderer
                                          >[0]['field']
                                        }
                                        value={editState!.draft[c.field] ?? null}
                                        onChange={(v) => setDraftField(c.field, v)}
                                        relations={childRelations}
                                        collection={relatedCollection}
                                        itemId='new'
                                        cascadeFilter={fieldCascadeFilters[c.field]}
                                        narrowedBy={fieldCascadeNarrowed[c.field]}
                                        pinnedOption={pinnedOptionFor(c.field, editState!.draft)}
                                      />
                                    </div>
                                  ) : c.interface === 'formula-column' ? (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(c, rowOverlay[c.field], undefined, rowOverlay)}
                                    </div>
                                  ) : c.computed_type === 'rollup' ? (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(
                                        c,
                                        rowOverlay[c.field] ?? row[c.field],
                                        String(row.id)
                                      )}
                                    </div>
                                  ) : !isEditing &&
                                    (displayVal == null || displayVal === '') &&
                                    pickAgainRef.current.get(row)?.has(c.field) ? (
                                    <div
                                      className='py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300'
                                      data-pick-again={c.field}
                                      data-tip='The copied value is not available on this record'
                                    >
                                      Pick again
                                    </div>
                                  ) : (
                                    <div className='py-0.5 overflow-hidden'>
                                      {renderCell(c, displayVal, String(row.id))}
                                    </div>
                                  )}
                                  {compareData && (
                                    <CompareCell
                                      data={compareData}
                                      row={compareRowFor(
                                        compareData,
                                        isEditing ? editState!.draft : row
                                      )}
                                      rowKey={
                                        (isEditing ? editState!.draft : row)[compareData.key_field]
                                      }
                                      column={c.field}
                                      planned={isEditing ? editState!.draft[c.field] : row[c.field]}
                                      columnLabel={compareLabelFor(c)}
                                    />
                                  )}
                                </td>
                              )
                            })
                          })()}
                      {!(isEditing && rowEditorMode === 'panel') && (
                        <td className='px-1 py-1 align-middle'>
                          {inlineEdit ? (
                            <div
                              className='flex items-stretch gap-1'
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type='button'
                                disabled={saving}
                                onClick={saveEdit}
                                className='rounded px-2 h-9 bg-nvr-cyan text-white text-[11px] font-medium hover:brightness-110 disabled:opacity-50'
                              >
                                {saving ? '…' : 'Save'}
                              </button>
                              <button
                                type='button'
                                onClick={cancelEdit}
                                className='rounded px-1.5 h-9 text-slate-400 hover:text-slate-700 text-[11px]'
                              >
                                ✕
                              </button>
                            </div>
                          ) : (
                            <div className='flex items-center justify-end gap-0.5'>
                              {showRowRevisions && isPrefilled && row.id != null && (
                                <button
                                  type='button'
                                  title='Row history'
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setHistoryRow(row)
                                  }}
                                  className='rounded p-0.5 text-slate-300 hover:text-nvr-cyan'
                                >
                                  <History className='h-3 w-3' />
                                </button>
                              )}
                              <DeleteLineButton
                                saved={false}
                                onDelete={(e) => {
                                  e.stopPropagation()
                                  staging?.removeRow(relatedCollection, manyField, ri)
                                }}
                              />
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                    {/* Panel mode renders the drawer INSIDE the panel — this strip is
                  the inline-mode placement only, or the editors double up. */}
                    {isEditing &&
                      rowEditorMode === 'inline' &&
                      drawerRelations &&
                      drawerRelations.length > 0 && (
                        <tr
                          data-o2m-editing
                          className='border-b border-slate-100 bg-[#f0fbff]/60 dark:bg-nvr-cyan/5'
                        >
                          <td colSpan={nestedColSpan} className='px-3 py-2'>
                            <div className='space-y-2'>
                              {drawerRelations.map((dr) => {
                                const relField = typeof dr === 'string' ? dr : dr.field
                                const relHint = typeof dr === 'string' ? undefined : dr.hint
                                return (
                                  <NestedRelationEditor
                                    key={relField}
                                    parentCollection={relatedCollection}
                                    relationField={relField}
                                    parentRowId={null}
                                    stagedMembers={
                                      (editState!.draft[`__o2m_${relField}`] as
                                        | Record<string, unknown>[]
                                        | undefined) ?? []
                                    }
                                    onStagedChange={(next) =>
                                      setDraftField(`__o2m_${relField}`, next)
                                    }
                                    parentDraft={editState!.draft}
                                    hint={relHint}
                                  />
                                )
                              })}
                            </div>
                          </td>
                        </tr>
                      )}
                  </Fragment>
                )
              })}
            {fillHeight != null && (
              <tr ref={fillSpacerRef} data-grid-fill-spacer=''>
                <td colSpan={nestedColSpan} className='p-0' />
              </tr>
            )}
          </tbody>
          {activeView === 'original' &&
            (() => {
              const aggCols = effectiveCols.filter((c) => {
                const opts = c.options
                  ? ((typeof c.options === 'string'
                      ? (() => {
                          try {
                            return JSON.parse(c.options as string)
                          } catch {
                            return {}
                          }
                        })()
                      : c.options) as Record<string, unknown>)
                  : {}
                return !!opts.aggregate
              })
              if (aggCols.length === 0) return null
              const allRows = [
                ...(rows ?? [])
                  .filter((r) => !pendingDeletes.has(String(r.id)))
                  .map((r) => {
                    const rid = String(r.id)
                    const merged = pendingEdits.has(rid) ? { ...r, ...pendingEdits.get(rid) } : r
                    return liveOverlayDraft(
                      applyComputedFields(merged as Record<string, unknown>),
                      { rowKey: rid }
                    )
                  }),
                // Pending rows have no stored rollup values — derive them from
                // their staged members so Allocated sums true before save.
                ...pendingRows.map((r, i) =>
                  liveOverlayDraft(applyComputedFields(r as Record<string, unknown>), {
                    rowKey: `pending:${i}`
                  })
                )
              ]
              return (
                <tfoot
                  className={
                    // Filled box: the totals sit just above the + Add row bar while rows scroll.
                    fillHeight != null
                      ? 'sticky bottom-[var(--nvr-fill-foot,0px)] z-[3] bg-card shadow-[inset_0_1px_0_hsl(var(--border))]'
                      : undefined
                  }
                >
                  <tr className='border-t border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-white/[0.03] dark:text-slate-300'>
                    {/* Leading cells must mirror the header exactly: reorder, line #, status */}
                    {selectColOn && <td />}
                    {enableReorder && (rowOrderField || isNew || isPendingMode) && <td />}
                    {showLineNumbers && <td />}
                    {(isNew || isPendingMode) && <td />}
                    {effectiveCols.map((c) => {
                      const opts = c.options
                        ? ((typeof c.options === 'string'
                            ? (() => {
                                try {
                                  return JSON.parse(c.options as string)
                                } catch {
                                  return {}
                                }
                              })()
                            : c.options) as Record<string, unknown>)
                        : {}
                      const agg = opts.aggregate as string | undefined
                      const cmpSum = compareColumnSum(compareData, c.field)
                      // Footer lines WRAP inside their column (label, then the
                      // figure on its own line when the column is narrow) — a
                      // month grid has 15 columns, and "SUM $250,583.75" ran
                      // straight into the neighbouring cell.
                      const cmpLine =
                        cmpSum != null ? (
                          <div
                            data-compare-footer={c.field}
                            className='mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1 text-[11px] font-normal leading-4 text-slate-500 dark:text-slate-400'
                          >
                            <span className='font-mono text-[9px] uppercase tracking-wide text-slate-500 dark:text-slate-400'>
                              {compareData?.label}
                            </span>
                            <span className='tabular-nums'>{fmtMoney(cmpSum)}</span>
                          </div>
                        ) : null
                      if (!agg)
                        return (
                          <td key={c.field} className='px-2 py-1.5 align-top'>
                            {cmpLine}
                          </td>
                        )
                      // A formula column has no stored value — evaluate it per row
                      // (bare refs off the row, dotted refs off resolve-paths).
                      const colFormula =
                        c.interface === 'formula-column' && typeof opts.column_formula === 'string'
                          ? opts.column_formula
                          : null
                      const nums = allRows
                        .map((r) => {
                          if (colFormula) {
                            const v = evaluateNumeric(colFormula, (ref) =>
                              ref.includes('.')
                                ? resolvedPathData?.rows[String(r.id)]?.[ref]?.value
                                : r[ref]
                            )
                            return v == null ? NaN : v
                          }
                          return Number(r[c.field])
                        })
                        .filter((n) => !Number.isNaN(n))
                      let result: number | null = null
                      if (agg === 'count') result = allRows.length
                      else if (nums.length > 0) {
                        if (agg === 'sum') result = nums.reduce((a, b) => a + b, 0)
                        else if (agg === 'avg')
                          result = nums.reduce((a, b) => a + b, 0) / nums.length
                        else if (agg === 'min') result = Math.min(...nums)
                        else if (agg === 'max') result = Math.max(...nums)
                      }
                      const fmt = opts.format as string | undefined
                      const display =
                        result === null
                          ? '—'
                          : (() => {
                              try {
                                if (fmt === 'currency')
                                  return new Intl.NumberFormat(undefined, {
                                    ...numericIntlOptions(opts, 'currency'),
                                    currency: (opts.currency as string) || 'USD'
                                  }).format(result)
                                if (fmt === 'decimal') {
                                  const p = typeof opts.precision === 'number' ? opts.precision : 2
                                  return new Intl.NumberFormat(undefined, {
                                    minimumFractionDigits: p,
                                    maximumFractionDigits: p
                                  }).format(result)
                                }
                                if (fmt === 'int' || agg === 'count')
                                  return new Intl.NumberFormat(undefined, {
                                    maximumFractionDigits: 0
                                  }).format(result)
                                // A sum of a money column is money; the rest grouped, no float
                                // drift (0.30000000000000004).
                                if (numberKindOf(c) === 'money')
                                  return formatCurrency(result, {
                                    currency: numberCurrencyOf(c) ?? 'USD',
                                    decimals: precisionOf(opts)
                                  })
                                return formatGrouped(result, precisionOf(opts))
                              } catch {
                                return String(result)
                              }
                            })()
                      return (
                        <td key={c.field} className='px-2 py-1.5 align-top'>
                          <div className='flex min-w-0 flex-wrap items-baseline gap-x-1 leading-4'>
                            <span className='font-mono text-[10px] text-slate-500 dark:text-slate-400'>
                              {agg.toUpperCase()}
                            </span>
                            <span className='tabular-nums'>{display}</span>
                          </div>
                          {cmpLine}
                        </td>
                      )
                    })}
                    <td />
                  </tr>
                </tfoot>
              )
            })()}
        </table>

        {/* Filled box: errors and + Add row stay on the box's bottom edge. */}
        <div
          ref={fillFootRef}
          className={fillHeight != null ? 'sticky bottom-0 left-0 z-[4] bg-card' : 'contents'}
        >
          {uniqueError && (
            <div className='border-t border-red-100 bg-red-50 px-3 py-1.5 text-[11px] text-red-600 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300'>
              {uniqueError}
            </div>
          )}
          {nestedSaveError && (
            <div
              data-grid-nested-save-error=''
              className='flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-red-100 bg-red-50 px-3 py-1.5 text-[11px] text-red-600 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300'
            >
              <span className='min-w-0 flex-1'>{nestedSaveError.text}</span>
              {nestedSaveError.groups.length > 0 && (
                <button
                  type='button'
                  data-grid-nested-retry=''
                  disabled={nestedRetrying}
                  onClick={() => void retryNestedMembers()}
                  className='font-semibold underline-offset-2 hover:underline disabled:opacity-50'
                >
                  {nestedRetrying ? 'Retrying…' : 'Retry'}
                </button>
              )}
              <button
                type='button'
                onClick={() => setNestedSaveError(null)}
                className='text-red-500/80 hover:text-red-700 dark:text-red-300/80 dark:hover:text-red-200'
              >
                Dismiss
              </button>
            </div>
          )}
          {activeView === 'original' && !isEditingNew && !readOnly && (
            <div className='border-t border-slate-100 px-3 py-1.5'>
              <button
                type='button'
                onClick={startNew}
                className='text-[11px] font-medium text-nvr-cyan hover:underline'
              >
                + Add row
              </button>
            </div>
          )}
        </div>
      </div>

      {splitMode && rowSoftLock && activeView === 'original' && (
        <div data-grid-split-editor-lock=''>{renderRowSoftLockStrip(rowSoftLock, 'docked')}</div>
      )}
      {splitMode &&
        editState &&
        activeView === 'original' &&
        (() => {
          const rowId = editState.rowId
          const isPendingRow = rowId.startsWith('pending:')
          const pIdx = isPendingRow ? parseInt(rowId.split(':')[1], 10) : -1
          const savedIdx =
            !isPendingRow && rowId !== 'new' ? rows.findIndex((r) => String(r.id) === rowId) : -1
          const savedRow = savedIdx >= 0 ? rows[savedIdx] : undefined
          const lineNo =
            rowId === 'new'
              ? rows.length + pendingRows.length + 1
              : isPendingRow
                ? rows.length + pIdx + 1
                : savedIdx + 1
          const prefix = showLineNumbers ? `Line ${lineNo} · ` : ''
          const identity =
            rowId === 'new' ? `${prefix}New line` : `${prefix}${rowIdentityLabel(editState.draft)}`
          return (
            <div
              data-o2m-editing=''
              data-grid-split-editor=''
              className='flex flex-col rounded-lg border border-nvr-cyan/40 bg-white shadow-[0_6px_24px_-8px_rgba(15,23,42,0.35)] ring-1 ring-nvr-cyan/15 dark:border-nvr-cyan/30 dark:bg-card'
              style={{ height: splitHeight }}
            >
              {/* Drag handle: pull down for a taller editor; the height sticks per browser. */}
              <button
                type='button'
                aria-label='Resize editor panel'
                data-tip='Drag to resize · ↑/↓ nudge'
                className='flex h-3 w-full shrink-0 cursor-row-resize touch-none select-none items-center justify-center rounded-t-lg border-b border-nvr-cyan/20 text-slate-300 hover:bg-nvr-cyan/10 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-nvr-cyan dark:text-slate-500'
                onPointerDown={(e) => {
                  splitDragRef.current = { startY: e.clientY, startH: splitHeight }
                  e.currentTarget.setPointerCapture(e.pointerId)
                }}
                onPointerMove={(e) => {
                  const d = splitDragRef.current
                  if (!d) return
                  setSplitHeight(Math.max(160, Math.min(900, d.startH + (e.clientY - d.startY))))
                }}
                onPointerUp={() => {
                  splitDragRef.current = null
                }}
                onPointerCancel={() => {
                  splitDragRef.current = null
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault()
                    setSplitHeight((h) =>
                      Math.max(160, Math.min(900, h + (e.key === 'ArrowDown' ? 24 : -24)))
                    )
                  }
                }}
              >
                <GripHorizontal className='h-3 w-3' aria-hidden='true' />
              </button>
              <div className='min-h-0 flex-1 overflow-y-auto'>
                {renderRowEditorBody({
                  identity,
                  draft: editState.draft,
                  rowId: rowId === 'new' ? undefined : rowId,
                  saveLabel: rowId === 'new' ? 'Add' : 'Save',
                  bare: true,
                  onDelete: savedRow
                    ? (e) => deleteRow(savedRow, e)
                    : isPendingRow
                      ? (e) => {
                          e.stopPropagation()
                          staging?.removeRow(relatedCollection, manyField, pIdx)
                        }
                      : undefined,
                  // Grandchild rows of an unsaved row stage against the draft.
                  drawer: renderDrawerRelations(savedRow ? rowId : undefined, editState.draft)
                })}
              </div>
            </div>
          )
        })()}

      {pasteRows && !readOnly && (
        <PasteRowsDialog
          open={pasteOpen}
          onOpenChange={setPasteOpen}
          config={pasteRows}
          kinds={pasteKinds}
          labels={pasteLabels}
          lookup={lookupPasted}
          onAdd={addPastedRows}
        />
      )}

      <GridBulkEditDialog
        open={bulkEditOpen}
        onOpenChange={setBulkEditOpen}
        columns={displayCols.filter(
          (c) =>
            !isPanelReadOnly(c) &&
            !c.field.includes('.') &&
            !isM2MIface(c.interface) &&
            !SYSTEM_FIELDS.has(c.field)
        )}
        rows={selectedTargets.map((t) => t.row)}
        relations={childRelations}
        collection={relatedCollection}
        cascadeFilters={fieldCascadeFilters}
        onApply={applyBulkEdit}
        onEditIntent={() => {
          staging?.noteEditIntent?.()
          setBulkTyped(true)
        }}
      />

      <RowHistorySheet
        mode='timeline'
        open={timelineOpen}
        onOpenChange={setTimelineOpen}
        rowTitle={`${rows.length} ${rows.length === 1 ? 'line' : 'lines'} on this record`}
        revisions={timelineEntries}
        loading={timelineLoading}
        truncated={!!timelineResp?.truncated}
        fields={cols}
        displayCols={displayCols}
        parentField={manyField}
        m2oRelMap={m2oRelMap}
        relations={childRelations}
        collection={relatedCollection}
        m2oDisplays={m2oDisplays}
        client={client}
        allowRestore={!!allowRevisionRestore && !readOnly}
        rowLabel={(itemId, data) => {
          const n = rowOrderField ? data[rowOrderField] : data.line_number
          // Never the row id: its place in the grid, or "A removed line".
          const pos = rows.findIndex((r) => String(r.id) === String(itemId)) + 1
          const title =
            n !== null && n !== undefined && n !== ''
              ? `Line ${String(n)}`
              : pos > 0
                ? `Line ${pos}`
                : 'A removed line'
          const textCol = displayCols.find(
            (c) =>
              c.field !== 'id' &&
              !m2oRelMap.get(c.field) &&
              /^(string|text)$/i.test(c.type ?? '') &&
              typeof data[c.field] === 'string' &&
              (data[c.field] as string).trim() !== ''
          )
          const sub = textCol ? String(data[textCol.field]) : null
          return { title, subtitle: sub && sub.length > 48 ? `${sub.slice(0, 48)}…` : sub }
        }}
        onRestore={(snapshot, ctx) => restoreFromHistory(snapshot, ctx)}
        onRestoreAllTo={restoreAllTo}
        restoringAll={restoringAll}
      />

      <RowHistorySheet
        open={!!historyRow}
        onOpenChange={(o) => {
          if (o) return
          setHistoryRow(null)
          setHistoryFocus(null)
        }}
        rowTitle={(() => {
          const n = rowOrderField ? historyRow?.[rowOrderField] : historyRow?.line_number
          return n !== null && n !== undefined && n !== '' ? `Line ${String(n)}` : 'This row'
        })()}
        rowSubtitle={(() => {
          if (!historyRow) return null
          const textCol = displayCols.find(
            (c) =>
              c.field !== 'id' &&
              !m2oRelMap.get(c.field) &&
              /^(string|text)$/i.test(c.type ?? '') &&
              typeof historyRow[c.field] === 'string' &&
              (historyRow[c.field] as string).trim() !== ''
          )
          return textCol ? String(historyRow[textCol.field]) : null
        })()}
        revisions={rowRevisions}
        loading={revLoading}
        fields={cols}
        displayCols={displayCols}
        parentField={manyField}
        m2oRelMap={m2oRelMap}
        relations={childRelations}
        collection={relatedCollection}
        m2oDisplays={m2oDisplays}
        client={client}
        allowRestore={!!allowRevisionRestore && !readOnly}
        focusRevisionId={historyFocus}
        onRestore={(snapshot, ctx) =>
          restoreFromHistory(snapshot, { ...ctx, itemId: ctx.itemId ?? String(historyRow!.id) })
        }
      />
    </div>
  )
}

/** "Spread left to forecast · $1,234.00" — puts the remaining amount evenly
 *  onto the row's empty target fields (cent-rounded, the last field takes the
 *  rounding dust). Disabled with the reason when there is nothing left or
 *  nowhere to put it. */
const PRESET_LABEL: Record<SpreadPreset, string> = {
  even: 'Evenly',
  front: 'Front-loaded',
  back: 'Back-loaded',
  shape: 'Like previous'
}

/** The shape chips shared by the row action and the grid-level spread. */
function SpreadPresetChips(props: {
  presets: SpreadPreset[]
  value: SpreadPreset
  onChange: (p: SpreadPreset) => void
  shapeLabel?: string | null
}) {
  if (props.presets.length < 2) return null
  return (
    <span className='inline-flex items-center gap-0.5' data-o2m-spread-presets>
      {props.presets.map((p) => (
        <button
          key={p}
          type='button'
          data-o2m-spread-preset={p}
          aria-pressed={props.value === p}
          onClick={() => props.onChange(p)}
          className={cn(
            'rounded-full border px-2 py-px text-[10.5px]',
            props.value === p
              ? 'border-nvr-cyan bg-nvr-cyan/10 font-semibold text-slate-800 dark:text-slate-100'
              : 'border-slate-200 text-slate-500 hover:bg-muted dark:border-border dark:text-slate-400'
          )}
        >
          {p === 'shape' ? (props.shapeLabel ?? PRESET_LABEL.shape) : PRESET_LABEL[p]}
        </button>
      ))}
    </span>
  )
}

function SpreadRemainingAction({
  config,
  draft,
  remaining,
  onApply,
  closedFields,
  shapeSource
}: {
  config: GridSpreadConfig
  draft: Record<string, unknown>
  remaining: number | null
  onApply: (patch: Record<string, unknown>) => void
  /** Targets the comparison series marks CLOSED — never spread into. */
  closedFields?: Set<string>
  /** "Like <previous row>": that row's values over the same fields. */
  shapeSource?: { label: string; values: Record<string, number> } | null
}) {
  const onlyEmpty = config.only_empty !== false
  const isBlank = (v: unknown) => v == null || v === '' || Number(v) === 0
  const closedSkipped = config.fields.filter(
    (f) => closedFields?.has(f) && (!onlyEmpty || isBlank(draft[f]))
  ).length
  const targets = config.fields.filter(
    (f) => !closedFields?.has(f) && (!onlyEmpty || isBlank(draft[f]))
  )
  const presets = useMemo<SpreadPreset[]>(() => {
    const base = config.presets ?? ['even', 'front', 'back', 'shape']
    return base.filter((p) => p !== 'shape' || !!shapeSource)
  }, [config.presets, shapeSource])
  const [preset, setPreset] = useState<SpreadPreset>('even')
  const effectivePreset = presets.includes(preset) ? preset : (presets[0] ?? 'even')
  const amount =
    remaining == null || !Number.isFinite(remaining) ? 0 : Math.round(remaining * 100) / 100
  const fmt = (n: number) =>
    config.format === 'number'
      ? n.toLocaleString(undefined, { maximumFractionDigits: 2 })
      : n.toLocaleString(undefined, { style: 'currency', currency: 'USD' })
  const reason =
    amount <= 0
      ? amount < 0
        ? `${fmt(-amount)} over — nothing to spread`
        : 'Nothing left to spread'
      : targets.length === 0
        ? closedSkipped > 0
          ? 'Every open target field already holds a value'
          : 'Every target field already holds a value'
        : null
  const apply = () => {
    if (reason) return
    const shape = shapeSource ? targets.map((f) => shapeSource.values[f] ?? 0) : undefined
    const amounts = spreadAmounts(amount, targets.length, effectivePreset, shape)
    const patch: Record<string, unknown> = {}
    targets.forEach((f, i) => {
      patch[f] = amounts[i]
    })
    onApply(patch)
  }
  return (
    <div className='mt-2 flex flex-wrap items-center gap-2' data-o2m-spread>
      <button
        type='button'
        onClick={apply}
        disabled={!!reason}
        title={
          reason ??
          `${fmt(amount)} across ${targets.length} ${targets.length === 1 ? 'field' : 'fields'}`
        }
        className='inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-border dark:bg-background dark:text-slate-200 dark:hover:bg-white/5'
      >
        {config.label ?? 'Spread remaining'}
        <span className='tabular-nums text-slate-500 dark:text-slate-400'>{fmt(amount)}</span>
      </button>
      {!reason && (
        <SpreadPresetChips
          presets={presets}
          value={effectivePreset}
          onChange={setPreset}
          shapeLabel={shapeSource?.label}
        />
      )}
      {!reason && (
        <span className='text-[11px] text-slate-400 dark:text-slate-500'>
          across {targets.length} empty {targets.length === 1 ? 'field' : 'fields'}
          {closedSkipped > 0 && (
            <span data-o2m-spread-skipped={closedSkipped}>
              {' '}
              · {closedSkipped} closed {closedSkipped === 1 ? 'month' : 'months'} skipped
            </span>
          )}
        </span>
      )}
      {reason && <span className='text-[11px] text-slate-400 dark:text-slate-500'>{reason}</span>}
    </div>
  )
}

/** Toolbar twin of the row action: the remaining amount over EVERY row's
 *  empty, open targets in one go (the parent's "spread across years"). */
function SpreadAcrossRowsButton(props: {
  config: GridSpreadConfig
  remaining: number | null
  rowNoun: string
  onApply: (preset: SpreadPreset) => void
}) {
  const [open, setOpen] = useState(false)
  const [preset, setPreset] = useState<SpreadPreset>('even')
  const amount =
    props.remaining == null || !Number.isFinite(props.remaining)
      ? 0
      : Math.round(props.remaining * 100) / 100
  const fmt = (n: number) =>
    props.config.format === 'number'
      ? n.toLocaleString(undefined, { maximumFractionDigits: 2 })
      : n.toLocaleString(undefined, { style: 'currency', currency: 'USD' })
  if (amount <= 0) return null
  const presets: SpreadPreset[] = (props.config.presets ?? ['even', 'front', 'back']).filter(
    (p) => p !== 'shape'
  )
  return (
    <span className='relative inline-flex items-center' data-o2m-spread-rows>
      <button
        type='button'
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'h-6 px-2.5 rounded border transition-colors',
          open
            ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-cyan'
            : 'border-slate-200 text-slate-600 hover:border-slate-400 hover:text-slate-800'
        )}
        data-tip={`Put the remaining ${fmt(amount)} onto every empty open month across all ${props.rowNoun}s at once`}
      >
        spread across {props.rowNoun}s…
      </button>
      {open && (
        <div
          className='absolute left-0 top-7 z-30 w-[300px] rounded-md border border-slate-200 bg-white p-2.5 text-[12px] shadow-md dark:border-border dark:bg-card'
          data-o2m-spread-rows-panel
        >
          <div className='text-slate-700 dark:text-slate-200'>
            Spread <b className='tabular-nums'>{fmt(amount)}</b> over every empty open month, oldest{' '}
            {props.rowNoun} first.
          </div>
          <div className='mt-2'>
            <SpreadPresetChips
              presets={presets}
              value={presets.includes(preset) ? preset : presets[0]}
              onChange={setPreset}
            />
          </div>
          <div className='mt-2.5 flex justify-end gap-1.5'>
            <button
              type='button'
              onClick={() => setOpen(false)}
              className='h-7 rounded-md px-2.5 text-[12px] text-slate-600 hover:bg-muted dark:text-slate-300'
            >
              Cancel
            </button>
            <button
              type='button'
              data-o2m-spread-rows-apply
              onClick={() => {
                props.onApply(presets.includes(preset) ? preset : presets[0])
                setOpen(false)
              }}
              className='h-7 rounded-md bg-nvr-cyan px-3 text-[12px] font-semibold text-white hover:opacity-90'
            >
              Stage the spread
            </button>
          </div>
        </div>
      )}
    </span>
  )
}

interface NestedSaveFailure {
  text: string
  groups: Array<{
    label: string
    collection: string
    fkField: string
    rowId: unknown
    members: Record<string, unknown>[]
  }>
}

/** The server's own words for a refused write (SDK errors carry the body as `response`). */
/**
 * A refused line write, said through the shared error path: the server's sentence as the
 * title, the code only in Details for support. A coded 409 the server explained in its own
 * words (a bid sent to the vendor: "its lines can no longer be changed") is a rule, not
 * someone else's edit — no "Reload, then try again" there, reloading changes nothing.
 */
/** A stored cell as a write sends it back: an expanded relation as its id. */
/** Chip colours of a select choice's `tone` (solid in light mode, tinted in dark). */
const CHOICE_TONE_CLASS: Record<ChoiceTone, string> = {
  amber: 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300',
  sky: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300',
  emerald: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300',
  rose: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300',
  slate: 'bg-slate-100 text-slate-700 dark:bg-slate-700/40 dark:text-slate-300'
}

function plainCellValue(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v) && 'id' in (v as Record<string, unknown>))
    return relatedIdOf(v)
  return v === undefined ? null : v
}

function toastLineRefusal(err: unknown, fallback: string): void {
  const d = describeError(err, fallback)
  if (d.status === 409 && d.code && !ERROR_HINTS[d.code] && d.title !== fallback) {
    delete d.hint
    delete d.action
  }
  toast.error(d.title, errorToastOptions(d))
}

function serverErrorText(err: unknown): string {
  const e = err as { response?: { error?: string; message?: string }; message?: string }
  return e?.response?.error ?? e?.response?.message ?? e?.message ?? 'the server refused it'
}
