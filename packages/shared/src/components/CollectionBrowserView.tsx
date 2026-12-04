import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient
} from '@tanstack/react-query'
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Download,
  FileDiff,
  FileText,
  Group,
  ListChecks,
  Loader2,
  Map as MapIcon,
  MoreHorizontal,
  Network,
  Pin,
  RotateCw,
  Rows2,
  Rows3,
  Search,
  SlidersHorizontal,
  Sparkles,
  Wand2,
  X
} from 'lucide-react'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import {
  type DrilldownTarget,
  useApiFetchConfig,
  useItemEditAuth,
  useItemNavigation,
  useNivaroClient,
  useOverlayState
} from '../context'
import { useDebounced } from '../hooks/useDebounced'
import { useElapsedLoading } from '../hooks/useElapsedLoading'
import { useSlowReason } from '../hooks/useSlowReason'
import { atRiskReferencedFields } from '../lib/at-risk-fields'
import { rowActionSentence } from '../lib/bulk-copy'
import {
  endBulkProgress,
  newBulkProgressId,
  startBulkProgress,
  useBulkProgressFeed
} from '../lib/bulk-progress'
import {
  type CbvVirtualKind,
  csvDateTime,
  csvNumber,
  readExportExtras,
  VIRTUAL_HEADERS,
  virtualExportCell
} from '../lib/cbv-export'
import { warmPageLookups } from '../lib/cbv-page-warm'
import { del, get, patch, post } from '../lib/commands'
import { type CompareFieldMeta, compareValueText } from '../lib/compare-value'
import { useConfigUpdateRefresh } from '../lib/config-update-refresh'
import {
  DATE_FILTER_OPS,
  type DateFilterOp,
  dateFilterBounds,
  describeDateFilter,
  formatDateFilter,
  parseDateFilter
} from '../lib/date-filter'
import { type DeleteOfferRun, rowDeleteOffered } from '../lib/delete-offer'
import { errorSentence } from '../lib/error-message'
import { errorToastOptions, toastError } from '../lib/error-toast'
import {
  downloadUrl,
  ExportCancelledError,
  followExportRun,
  isStartedExportRun,
  type StartedExportRun,
  startLocalExport,
  throwIfCancelled
} from '../lib/export-runs'
import { evaluateNumeric, extractExpressionTokens } from '../lib/expression'
import {
  clauseFromCondition,
  clauseFromControlValue,
  type FilterClause,
  filterSentence
} from '../lib/filter-sentence'
import { deliverLive, releaseLiveOwner } from '../lib/focus-mode'
import {
  type ColumnFormatConfig,
  countFromResolved,
  formatMultiValue,
  formatValue
} from '../lib/format-value'
import { IN_STEP_COLUMN, IN_STEP_SORT, inStepText } from '../lib/in-step'
import { dotsForRecord } from '../lib/integration-dots'
import type { JobProgressPayload } from '../lib/jobs-tray'
import { useKeepRowCheckboxFocus } from '../lib/keep-row-focus'
import {
  createCursorBook,
  isCursorRefusal,
  noteNextCursor,
  pageRequest,
  stopCursors
} from '../lib/keyset-pager'
import {
  type InlineFieldMeta,
  inlineChoices,
  inlineEditFor,
  inlineM2oTarget,
  nextInlineKey,
  normalizeInlineEdit
} from '../lib/list-inline-edit'
import {
  type CbvLinkState,
  encodeListLink,
  readListLinkFromLocation,
  replaceListLinkParam,
  sanitizeCbvLinkState
} from '../lib/list-link'
import {
  arrivedByListReturn,
  ensureHistoryKey,
  historyKey,
  pageWhileSettling,
  rememberedListPage,
  rememberListPage,
  restoreWindowOutcome
} from '../lib/list-page-memory'
import {
  type AwayLog,
  changedRowIds,
  markReturnRow,
  noteListOpen,
  peekListAway,
  planListReturn,
  readListReturn,
  rowInView,
  standbyListAway,
  takeListAway
} from '../lib/list-return'
import { expandCoalesced, LIVE_ASPECTS, useLiveEvent } from '../lib/live'
import { createCoalescer } from '../lib/live-counts'
import { movingRowTitle, useRowGlide, useSteadyGroups } from '../lib/live-groups'
import { useLiveLinkLabels } from '../lib/live-link-labels'
import {
  conditionFields,
  flashRows,
  lockLabel,
  mayAffectMatch,
  useRowChanges,
  useRowLocks,
  viewerMatches,
  writerOf
} from '../lib/live-list'
import {
  burstWriter,
  GONE_ROW_CLASS,
  GONE_ROW_TITLE,
  resumeAsRefetch,
  totalsMayMove,
  useKeptEntries,
  useLiveBurst,
  useLivePause,
  useSteadyRows
} from '../lib/live-list-flow'
import { listLoadErrorText, loadErrorStatus } from '../lib/load-error'
import { useShownRecords } from '../lib/missed-updates'
import { selectAllToggle, stateFilterStates } from '../lib/multi-filter-options'
import { listTrailDetail, setTrailDetail } from '../lib/nav-trail'
import { formatFieldNumber, numberKindOf, toFiniteNumber } from '../lib/number-format'
import { OPEN_IN_TABS_CAP, openInTabs, openInTabsMessage } from '../lib/open-in-tabs'
import { isOwnWrite } from '../lib/own-writes'
import { naturalCompare } from '../lib/picker-rank'
import { intentProps, prefetchRecord, useIdleNextPage } from '../lib/prefetch'
import { rowPresenceKey, useRowPresence } from '../lib/presence-hooks'
import { queryKeys } from '../lib/query-keys'
import {
  type CascadeSelection,
  cascadeFilter,
  fetchCascadeRelations
} from '../lib/quick-filter-cascade'
import { type CollectionUpdateEvent, useOptionalRealtime } from '../lib/realtime'
import {
  copyWhenReady,
  friendlyIdFieldOf,
  friendlyIdOf,
  recordRefLabel,
  rowMenuRef,
  shareableRecordId
} from '../lib/record-ref'
import { rowHighlightClass, rowHighlightDotClass } from '../lib/row-highlight'
import {
  PINNED_CELL_SURFACE,
  ROW_SURFACE,
  ROW_SURFACE_HOVER,
  ROW_SURFACE_SELECTED
} from '../lib/row-surface'
import { userErrorMessage } from '../lib/safe-error'
import { logSearch, logSearchOpen } from '../lib/search-log'
import {
  selectionSums,
  selKey,
  useSelectedRowMemory,
  useSelectionChanges,
  useSelectionLiveMarks,
  useSelectionPicks
} from '../lib/selection-watch'
import type { SendStatusFact } from '../lib/send-status'
import { listViewInput } from '../lib/send-view'
import { type CellShape, type SkeletonColumn, shapeForField } from '../lib/skeleton-shapes'
import { knownTotalFrom } from '../lib/slow-reason'
import { nextSortValue } from '../lib/sort-cycle'
import { approvalBadgeStates, normalizeSummaryModeRules } from '../lib/summary-mode'
import { isFileCollection } from '../lib/system-collections'
import { useTableDensity } from '../lib/table-density'
import { fitPins } from '../lib/table-pins'
import { templateRelationPaths } from '../lib/template-paths'
import { useBelowMd } from '../lib/use-below-md'
import {
  effectiveScopeSeedIds,
  matchScopeDimension,
  translateScopeValues,
  useMyScopes
} from '../lib/use-my-scopes'
import { useNewItemLayouts } from '../lib/use-new-item-layouts'
import { loadUserCard, userCardQuery } from '../lib/user-cards'
import { cn, formatDateTime, formatNumber, humanHours } from '../lib/utils'
import { useWatchActions } from '../lib/watch-list'
import { useAskRecordDrag, usePublishAskContext } from './ai/ask-context'
import {
  type AvailableBulkAction,
  BulkActionButtons,
  bulkActionEnabled,
  guardMatches,
  mergeBulkActions,
  useAvailableBulkActions,
  useBuiltinGate
} from './bulk/BulkActionButtons'
import { BulkCompareButton } from './bulk/BulkCompareButton'
import { BulkFieldUpdate } from './bulk/BulkFieldUpdate'
import { BulkRowMark } from './bulk/BulkRowMark'
import { BulkSelectionNotices, type OpenInput, SelectionFigures } from './bulk/BulkSelectionNotices'
import { type BulkUpdateAnswer, bulkUpdateOutcome } from './bulk/bulk-update-preview'
import { MessageStakeholdersForm } from './bulk/MessageStakeholders'
import { type RowPushOp, runRowPush, useRowPushActions } from './bulk/RowPushActions'
import { CellCopyLayer } from './CellCopyLayer'
import { CollectionImportBanner } from './CollectionImportBanner'
import { CopyAsButton } from './CopyAsButton'
import {
  APPROVAL_CHANGED_LABEL,
  approvalChangedEntry,
  isApprovalChangedFilter
} from './cbv/approval-changed'
import { CollectionTree, useTreeConfig } from './cbv/CollectionTree'
import { ColumnHeaderMenu } from './cbv/ColumnHeaderMenu'
import {
  ChangedByOthersChip,
  changedCondition,
  changedPhrase,
  isChangedFilter,
  viewChangedConditions,
  viewChangedTip
} from './cbv/changed-by-others'
import {
  combineTerms,
  formatTotal,
  isTotalFn,
  loadTotalOverrides,
  overridesAfterSave,
  readTotal,
  rememberTotalOverrides,
  setOverride,
  shownTotals,
  type TotalFn,
  type TotalOverrides,
  type TotalsSupport,
  totalsBatchParams,
  totalsEligibleKey,
  totalsSupport,
  totalTip
} from './cbv/column-totals'
import {
  EXPORT_MAX_ROWS,
  type ListPage,
  localYmd,
  type M2OLabelSpec,
  m2oLabel,
  m2oLabelPaths,
  type ResolvedRows,
  readExportRows,
  resolveAllPaths,
  stableSort,
  userLabel
} from './cbv/export-rows'
import { FormulaColumnAdder } from './cbv/FormulaColumnAdder'
import { FoundElsewhere } from './cbv/FoundElsewhere'
import { HierarchyScopePicker, useHierarchyScope } from './cbv/HierarchyScope'
import { rowFocusTarget, tabStopRowKey } from './cbv/row-focus'
import { riskFilterEntry, splitRiskFilter } from './cbv/saved-view-risk'
import { dropUnknownField, isFilterRefusal, unknownFieldsOf } from './cbv/unknown-fields'
import { ViewDefaultMenu } from './cbv/ViewDefaultMenu'
import { CbvFileLabel } from './cbv-file-label'
import { exactCountParams, lastPageFromCount } from './cbv-pager'
import { mergeFilterOptions, relationFilterRequests } from './cbv-relation-filter'
import { canOpenChatRoom, discussRecord, useRecordRoomTypes } from './chat/chat-core'
import { FilterControl } from './DataTable'
import { FocusModeToggle } from './FocusModeToggle'
import { FULFILMENT_FILTER_OPTIONS, FulfilmentPill, fulfilmentFigures } from './FulfilmentPill'
import { HScrollProxy } from './HScrollProxy'
import { InStepCell } from './InStep'
import { startDocumentExtraction, useDocumentAutofillConfig } from './import/DocumentAutofillButton'
import { INTEGRATIONS_FILTER_OPTIONS, IntegrationDots } from './integrations/IntegrationDots'
import { SendStatusMarks } from './integrations/SendStatus'
import { QuickPickerDialog, useQuickPickerSteps } from './item-edit/QuickPickerDialog'
import { usePickerExclusion } from './item-edit/RecordGrantTools'
import { invalidateRecordQueries } from './item-edit/RecordLiveSync'
import { relatedMissing } from './item-edit/related-missing'
import { UserChip, UserRosterCluster } from './item-edit/UserChip'
import { LiveCount } from './LiveCount'
import { LiveBurstPill, LivePauseButton } from './LiveListControls'
import { LiveRowMark, MovingRowChip } from './LiveRowMark'
import { CopyListLinkButton } from './list/CopyListLinkButton'
import { InlineEditCell, useInlineEdit } from './list/InlineEdit'
import { ListViewers } from './list/ListViewers'
import { PhonePager } from './list/PhonePager'
import { MapView } from './MapView'
import { MergeRecordsDialog } from './merge/MergeRecordsDialog'
import { useMergeAllowed } from './merge/MergeWithFlow'
import { OverflowRail } from './OverflowRail'
import {
  PICKER_EXCLUDED_ROW_CLASS,
  PICKER_EXCLUDED_TITLE,
  usePickerExcludedRows
} from './PickerExcludedRows'
import {
  AccessGrantedNote,
  ItemActionChoiceList,
  type ItemActionChoiceOption,
  itemActionChoiceStep,
  ListAccessDenied,
  RevisionsPanel,
  useAccessRegained
} from './panels'
import { ConfirmButton } from './profile/primitives'
import { pruneQuickSelection, type QuickFilterDef } from './quick-filters/config'
import { QuickFilterBarEditor, QuickFilterEditButton } from './quick-filters/QuickFilterBarEditor'
import { useQuickFilterEditing } from './quick-filters/useQuickFilterEditing'
import { RealtimeStaleMark } from './RealtimeStatusBanner'
import { RecordDrilldownSheet } from './RecordDrilldownSheet'
import { RecordHoverCard } from './RecordHoverCard'
import { RelativeTime } from './RelativeTime'
import { RowHighlightLegend } from './RowHighlightLegend'
import { RowPresence } from './RowPresence'
import { TableSkeletonRows } from './Skeletons'
import { SlowNoticeView } from './SlowNotice'
import { SendViewButton } from './send-view/SendViewButton'
import { TipLayer, useOverflowTip } from './TipLayer'
import { UnseenDot } from './UnseenDot'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { SimpleSelect, SimpleSelectXs } from './ui/SimpleSelect'
import { Skeleton } from './ui/skeleton'

/**
 * CollectionBrowserView — the admin `/collections/:collection` browser as an
 * embeddable component (counterpart to ItemEditForm / QueueWorklist).
 *
 * Mirrors the admin page's look and operation: field-config columns with
 * M2O display-template labels, the three-stage filter dropdown (field →
 * operator → value, relation drill-down to depth 3), server `search` +
 * `conditions` dialect, saved views, column picker, row selection with the
 * bulk bar (delete / update field / pipeline transition), pipeline state
 * badges, total-count pagination, and CSV export.
 *
 * It also carries the tree view (collections with a tree config), hierarchy
 * parent scope and Ask the table. Host apps add their own display modes
 * through `extraViews` (admin: spreadsheet, calendar, Gantt).
 */

// ─── Types ────────────────────────────────────────────────────────────────────

interface CMSField {
  field: string
  type: string | null
  interface?: string | null
  hidden: boolean
  /** Field options (format / currency / unit / precision) — how a number cell reads. */
  options?: unknown
  computed_type?: string | null
  computed_formula?: string | null
  computed_store?: boolean
  /** A calculated field the server can filter and sort in SQL. */
  sql_filterable?: boolean
  sql_kind?: 'number' | 'value'
}
export interface CollectionBrowserConfig {
  /** Row selection checkboxes + bulk bar (default true). */
  checkbox_selection?: boolean
  /** Per-row Actions menu column (default true). */
  show_actions?: boolean
  /** "+ New item" button (default true; the host's showCreate prop also gates it). */
  allow_create?: boolean
  /** The New item button's text (absent = "New item"). */
  create_label?: string
  /** The "Copy as…" (curl / SDK / GraphQL) button on the list and the record
   *  header. Administrators only; this switch removes it for them too
   *  (default true). */
  copy_as?: boolean
  /** Server page size (default 25, capped 200). */
  page_size?: number
  /** Quick-filter facet bar — same shape as the quickFilters prop; the prop
   *  wins when both are set. */
  quick_filters?: QuickFilterDef[]
  /** Default sort (#395), e.g. '-created' — applied when the viewer hasn't
   *  picked a sort, a view, or an initialSort prop. */
  default_sort?: string
  /** #7 — shipped / requested figures (plain columns, typically stored
   *  rollups over the record's lines) → a "Shipped n / m" column with a
   *  status filter; `remaining_field` lets "Shipped" filter server-side. */
  fulfilment?: {
    shipped_field: string
    requested_field: string
    remaining_field?: string | null
    label?: string | null
  } | null
  /** Export filename template (#412): {{collection}} / {{view}} / {{date}}. */
  export_filename?: string
  /** Registry bulk actions (keys) the bar shows; null/absent = every active
   *  action the viewer may run. Defined in Data Model → Settings → Bulk actions. */
  bulk_actions?: string[] | null
  /** #2490 — live record events: 'on' (default), 'batched' (one id list per 2 s window) or
   *  'off' (none — this list polls every 30 s instead). */
  live_events?: 'on' | 'batched' | 'off'
  /** #3224 — edit in the list: `{enabled, fields}`; off by default (see lib/list-inline-edit). */
  inline_edit?: unknown
}

interface CMSRelation {
  many_collection: string | null
  many_field: string | null
  one_collection: string | null
  one_field?: string | null
  junction_field: string | null
}

/** Relation behind an alias field on `collection` (O2M child set or M2M via
 *  junction). Returns the relation whose one-side alias is this field. */
function aliasRelationFor(
  relations: CMSRelation[],
  collection: string,
  field: string
): { kind: 'o2m' | 'm2m'; relation: CMSRelation } | undefined {
  const rel = relations.find((r) => r.one_collection === collection && r.one_field === field)
  if (!rel?.many_collection) return undefined
  return { kind: rel.junction_field ? 'm2m' : 'o2m', relation: rel }
}

/** A many-to-many alias's TARGET collection (the junction's other leg), or null. */
function m2mTargetOf(
  relations: Array<{
    many_collection: string | null
    many_field: string | null
    one_collection: string | null
  }>,
  alias: ReturnType<typeof aliasRelationFor>
): string | null {
  if (!alias || alias.kind !== 'm2m') return null
  const junction = alias.relation.many_collection
  const leg = alias.relation.junction_field
  if (!junction || !leg) return null
  return (
    relations.find((r) => r.many_collection === junction && r.many_field === leg)?.one_collection ??
    null
  )
}

/** Best label column for a collection: first {{token}} of its display
 *  template that is a real field, else the first LABEL_FALLBACK field, else id. */
function labelFieldFor(meta: CollectionMeta | undefined): string {
  if (!meta) return 'id'
  const fieldSet = new Set(meta.fields.map((f) => f.field))
  const tokens = [...(meta.display_template ?? '').matchAll(/\{\{(\w+)/g)].map((m) => m[1])
  for (const t of tokens) if (fieldSet.has(t)) return t
  for (const f of LABEL_FALLBACK_FIELDS) if (fieldSet.has(f)) return f
  return 'id'
}
interface CollectionMeta {
  singular?: string | null
  /** #620 — per-collection custom empty state (nivaro_collections.empty_state). */
  empty_state?: {
    title?: string | null
    message?: string | null
    cta_label?: string | null
    cta_url?: string | null
  } | null
  browser_config?: CollectionBrowserConfig | null
  /** Addendums opt-in — adds the Addendums column + 'Active addendums' filter. */
  addendums_enabled?: boolean | number | null
  collection: string
  color?: string | null
  display_name: string | null
  display_template: string | null
  singleton?: boolean
  fields: CMSField[]
  relations: CMSRelation[]
  /** #776 — the column that names a record to people (display only). */
  friendly_id_field?: string | null
  url_alias_fields?: string[] | null
}
interface PipelineInstancesMap {
  binding: { template: string } | null
  instances: Record<
    string,
    {
      state_key?: string
      state_label?: string
      state_color?: string
      /** State/owners belong to this in-flight addendum, not the record itself. */
      via_addendum?: { id: string; title: string | null } | null
      record_state_label?: string | null
      /** When the record entered its current state (page-scoped reads). */
      entered_at?: string | null
      completed_at?: string | null
    }
  >
}

export interface ActiveFilter {
  id: string
  path: string[]
  pathLabels: string[]
  fieldType: string
  op: string
  value: string | Array<string | number>
  /** Display labels for relation (_in) selections. */
  valueLabels?: string[]
  /** Target collection of a relation filter — lets chip-editing reopen the
   *  record checklist. */
  relTarget?: string
  /** Filter negation (#339): invert the operator at query-build time. */
  not?: boolean
}

type SavedViewColumn =
  | string
  | {
      key: string
      label?: string
      format?: ColumnFormatConfig
      /** 'none' = explicitly unpinned (overrides the first-column default). */
      pin?: 'left' | 'right' | 'none'
      tint?: TintRule[]
      width?: number
      /** Totals row figure — server-computed over the whole filtered set (2026-11-13:
       *  sum, avg, min, max or count; views saved before carry only 'sum'). */
      agg?: TotalFn
      /** Shown to admins only (curation: the value still rides the read). */
      admin_only?: boolean
      /** #644 — a formula column (`__f:` key): `{{a}} - {{b}}` over the row. */
      formula?: string
    }

interface SavedView {
  id: number
  name: string
  user: string
  is_shared: boolean
  is_default?: boolean
  /** #672 — the role this view is the default for (wins for its members). */
  default_for_role?: string | null
  default_for_role_name?: string | null
  /** The server's answer: this is the CALLER's role default. */
  role_default?: boolean
  filters: ActiveFilter[] | null
  sort: string | null
  columns: SavedViewColumn[] | null
}

const viewColumnKey = (c: SavedViewColumn) => (typeof c === 'string' ? c : c.key)

/** Conditional column formatting (#84): first matching rule tints the cell.
 *  Numeric ops compare numerically when both sides parse; view-persisted. */
export interface TintRule {
  op: 'gt' | 'lt' | 'eq' | 'neq' | 'contains' | 'empty' | 'nempty'
  value?: string
  color: 'red' | 'amber' | 'green' | 'blue'
}
export const TINT_TEXT: Record<TintRule['color'], string> = {
  red: 'text-red-600 dark:text-red-400 font-semibold',
  amber: 'text-amber-600 dark:text-amber-400 font-semibold',
  green: 'text-emerald-600 dark:text-emerald-400 font-semibold',
  blue: 'text-sky-600 dark:text-sky-400 font-semibold'
}
export function tintFor(raw: unknown, rules: TintRule[] | undefined): TintRule['color'] | null {
  if (!rules || rules.length === 0) return null
  const str = raw == null ? '' : String(raw)
  const num = Number(str)
  for (const r of rules) {
    const rv = Number(r.value)
    const bothNum = Number.isFinite(num) && Number.isFinite(rv)
    switch (r.op) {
      case 'gt':
        if (bothNum && num > rv) return r.color
        break
      case 'lt':
        if (bothNum && num < rv) return r.color
        break
      case 'eq':
        if (str.toLowerCase() === String(r.value ?? '').toLowerCase()) return r.color
        break
      case 'neq':
        if (str !== '' && str.toLowerCase() !== String(r.value ?? '').toLowerCase()) return r.color
        break
      case 'contains':
        if (str.toLowerCase().includes(String(r.value ?? '').toLowerCase())) return r.color
        break
      case 'empty':
        if (str === '') return r.color
        break
      case 'nempty':
        if (str !== '') return r.color
        break
    }
  }
  return null
}

const FORMAT_PRESETS: Array<{ label: string; cfg: ColumnFormatConfig | null }> = [
  { label: 'None', cfg: null },
  { label: 'Currency', cfg: { type: 'number', decimals: 2, thousands: true, prefix: '$' } },
  { label: 'Number', cfg: { type: 'number', thousands: true } },
  { label: 'Number (2dp)', cfg: { type: 'number', decimals: 2, thousands: true } },
  { label: 'Date', cfg: { type: 'datetime', template: 'MM/DD/YYYY' } },
  { label: 'Date + time', cfg: { type: 'datetime', template: 'MM/DD/YYYY hh:mm A' } },
  { label: 'Relative time', cfg: { type: 'datetime', template: 'relative' } },
  { label: 'Yes / No', cfg: { type: 'boolean', true_label: 'Yes', false_label: 'No' } },
  { label: 'Count (related)', cfg: { type: 'count' } }
]

/** One quick filter (`browser_config.quick_filters[]`) — the shape lives with its editors. */
export type { QuickFilterDef } from './quick-filters/config'

export interface CollectionBrowserViewProps {
  collection: string
  /** Persistent facet dropdowns above the table (multi-select + Apply/Clear);
   *  selections filter server-side over the entire record set. */
  quickFilters?: QuickFilterDef[]
  /** Initial visible columns (plain field keys). Defaults to the first 7
   *  non-hidden fields. */
  initialColumns?: string[]
  /** Default sort until a header is clicked (e.g. '-created'). */
  initialSort?: string
  pageSize?: number
  /** Initial quick-search value (deep links). */
  initialSearch?: string
  /** One-shot filter seed (e.g. an import batch's created ids — #128). */
  initialFilters?: ActiveFilter[]
  /** Contextual deep-link conditions (e.g. a dashboard tile linking to "my
   *  drafts"): ANDed into every fetch until the user clears the context chip.
   *  `label` is what the chip displays for that condition. */
  initialConditions?: Array<{ path: string[]; op: string; value: unknown; label?: string }>
  /** Override row-open behavior; defaults to NavigationContext itemUrl. */
  onOpenItem?: (id: string | number) => void
  /** Ask the table this question once on open (e.g. a command-palette
   *  hand-off, `?ai=` on the host route). */
  initialAiPrompt?: string
  /** Host-supplied display modes beside the table (e.g. a spreadsheet or
   *  calendar the host app owns). Each renders instead of the table. */
  extraViews?: Array<{
    key: string
    label: string
    icon?: React.ReactNode
    render: () => React.ReactNode
  }>
  showCreate?: boolean
  /** Host controls for the list toolbar (e.g. a link to a related admin page), drawn directly
   *  left of the Create button, on the same row at every width: like Create they never fold
   *  into ⋯ (the list's own tools fold first). With `showCreate` off they sit where Create
   *  would. Keep it short and secondary: the toolbar's outlined button style, h-8, icon + words. */
  toolbarActions?: React.ReactNode
  /** Host buttons in the selection bar (e.g. "Compare bids" when exactly two are picked), drawn
   *  before the registry actions. Keep them few and in the bar's own outlined style (the bar is
   *  navy in light mode: `h-8 rounded-md border border-white/20 px-3 text-[12.5px] font-medium
   *  hover:bg-white/10 dark:border-border dark:hover:bg-muted`). `clear` empties the selection,
   *  `refresh` re-reads the rows. */
  selectionActions?: (ctx: {
    ids: Array<string | number>
    clear: () => void
    refresh: () => void
  }) => React.ReactNode
  /** Host entries in a row's ⋯ menu (e.g. "Compare with…"), listed under Open / Peek. */
  rowMenuActions?: (ctx: {
    id: string | number
    row: Record<string, unknown> | null
  }) => RowMenuHostAction[]
  /** The host's header row shows who else has this list open (admin list page), so the
   *  toolbar keeps no slot for it. */
  viewersInHeader?: boolean
  className?: string
}

/** One host entry in a row's ⋯ menu (CollectionBrowserViewProps.rowMenuActions). */
export interface RowMenuHostAction {
  key: string
  label: string
  onSelect: () => void
}

// ─── Helpers (ports of admin lib/relations + lib/utils) ───────────────────────

const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

const LABEL_FALLBACK_FIELDS = ['name', 'title', 'label', 'display_name', 'subject', 'email', 'slug']

/** Narrow an option-list fetch to the columns the label actually needs.
 *  A relation filter only ever renders `id` + a label, but an unscoped
 *  `/items` read returns every column — 269KB for 500 vendors, measured.
 *  Dotted template tokens would need nested expansion (and 500 on a stale
 *  path), so those fall back to the full row rather than risk the request. */
function optionFieldsFor(template: string | null, labelField: string): string | null {
  // No template: the label column labelFieldFor picked from the collection's real fields. Never
  // the whole fallback list — the API refuses a projection naming columns the table lacks (prod
  // 2026-11-10: oracle_category has only `name`, 12 × 400 UNKNOWN_FIELD). No known label column
  // (metadata not loaded yet) = the full row, which renderDisplayTemplate reads from.
  if (!template) return labelField === 'id' ? null : `id,${labelField}`
  const tokens = [...template.matchAll(/\{\{([\w.]+)\}\}/g)].map((m) => m[1])
  if (tokens.some((t) => t.includes('.'))) return null
  return [...new Set(['id', labelField, ...tokens])].join(',')
}

function renderDisplayTemplate(template: string | null, item: Record<string, unknown>): string {
  if (!template) {
    for (const f of LABEL_FALLBACK_FIELDS) {
      const v = item[f]
      if (v != null && v !== '') return String(v)
    }
    return String(item.id ?? '')
  }
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, path: string) => {
    const v = path
      .split('.')
      .reduce<unknown>((acc, k) => (acc as Record<string, unknown> | null)?.[k], item)
    return v == null ? '' : String(v)
  })
}

function findM2ORelation(
  relations: CMSRelation[],
  collection: string,
  field: string
): CMSRelation | undefined {
  return relations.find(
    (r) =>
      r.many_collection === collection &&
      r.many_field === field &&
      // Loose: a relation list may omit junction_field rather than send null
      // (record compare showed a raw "124133", army 11 staging check).
      !r.junction_field &&
      !!r.one_collection
  )
}

function formatRelative(value: unknown): string {
  const d = new Date(String(value))
  if (Number.isNaN(d.getTime())) return String(value)
  const diff = Date.now() - d.getTime()
  const m = Math.floor(diff / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const days = Math.floor(h / 24)
  if (days < 7) return `${days}d ago`
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

const fmtNum = (n: number) => n.toLocaleString('en-US')

const USER_SYSTEM_COLS = new Set(['nivaro_users', 'directus_users'])
const isSystemCol = (c: string) => c.startsWith('directus_') || c.startsWith('nivaro_')

// ─── RelationLabel (admin components/relation-label.tsx port) ─────────────────

/** Coalesces the per-cell relation lookups a table page fires into one request
 *  per collection. Every M2O cell wants a different id, so each rendered its
 *  own `/items/<col>/<id>` — 25 rows of vendors meant 25 requests competing for
 *  the browser's 6 connections. Callers still key their query per id (so the
 *  cache stays per-record and survives paging); only the transport is shared. */
const relBatches = new Map<
  string,
  {
    ids: Set<string>
    waiters: Array<() => void>
    promise: Promise<Map<string, Record<string, unknown>>> | null
  }
>()

export { templateRelationPaths } from '../lib/template-paths'

function fetchRelationRow(
  client: ReturnType<typeof useNivaroClient>,
  collection: string,
  id: string,
  /** Template paths through the row's own links (templateRelationPaths) — read with the row. */
  nested: string[] = []
): Promise<Record<string, unknown> | null> {
  const batchKey = nested.length > 0 ? `${collection}\u0000${nested.join(',')}` : collection
  let batch = relBatches.get(batchKey)
  if (!batch) {
    batch = { ids: new Set(), waiters: [], promise: null }
    relBatches.set(batchKey, batch)
  }
  const current = batch
  current.ids.add(id)
  if (!current.promise) {
    current.promise = new Promise((resolve) => {
      // One tick of collection: every cell in the committed render lands here
      // before the request goes out.
      setTimeout(() => {
        relBatches.delete(batchKey)
        const ids = [...current.ids]
        // Chunked so a wide page can't blow past the bound-parameter ceiling.
        const chunks: string[][] = []
        for (let i = 0; i < ids.length; i += 200) chunks.push(ids.slice(i, i + 200))
        const read = (chunk: string[], withNested: boolean) =>
          client
            .request<{ data: Array<Record<string, unknown>> }>(
              get(`/items/${collection}`, {
                filter: JSON.stringify({ id: { _in: chunk } }),
                limit: chunk.length,
                // A template naming a linked record's field (categories:
                // "{{core_category.name}} - {{sub_category.name}}") reads those through
                // the link; a plain `*` row has only the ids and the label came out " - ".
                fields: withNested ? ['*', ...nested].join(',') : '*',
                // #2444 — a display-label lookup: the server may answer it from its
                // short-lived label row cache (busted by this collection's writes).
                ...(withNested ? {} : { labels: 1 })
              })
            )
            .then((r) => r.data ?? [])
        Promise.all(
          chunks.map((chunk) =>
            (nested.length > 0
              ? // A stale template path must not cost the whole label: the plain row then.
                read(chunk, true).catch(() => read(chunk, false))
              : read(chunk, false)
            ).catch(() => [])
          )
        ).then((results) => {
          const map = new Map<string, Record<string, unknown>>()
          for (const row of results.flat()) map.set(String(row.id), row)
          resolve(map)
        })
      }, 0)
    })
  }
  return current.promise.then((map) => map.get(id) ?? null)
}

type AddendumSummaryEntry = {
  active: number
  total: number
  latest: {
    id: string
    title: string | null
    status: string
    cost_impact: number | null
    /** Its pipeline's state — named instead of the storage status ('draft'). */
    workflow_state?: { key: string; label: string } | null
  } | null
}
const ADDENDUM_STATUS_LABEL: Record<string, string> = {
  draft: 'draft',
  submitted: 'submitted',
  review: 'in review',
  approved: 'approved',
  rejected: 'rejected'
}
/** "1 in review · +$5.00" pill for the Addendums column; blank when none. */
function AddendumSummaryPill({ summary }: { summary: AddendumSummaryEntry | undefined }) {
  if (!summary || summary.total === 0) return <span className='text-[12px] text-slate-300'>—</span>
  const latest = summary.latest
  const active = summary.active > 0
  const inPipeline =
    !!latest?.workflow_state && !['approved', 'rejected', 'reverted'].includes(latest.status)
  const status = latest
    ? inPipeline
      ? (latest.workflow_state?.label ?? '')
      : (ADDENDUM_STATUS_LABEL[latest.status] ?? latest.status)
    : ''
  const cost = latest?.cost_impact
  const costText =
    cost != null && cost !== 0
      ? `${cost > 0 ? '+' : '−'}$${Math.abs(cost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : null
  const tip = latest
    ? `${latest.title ?? 'Addendum'} — ${status}${summary.total > 1 ? ` (${summary.total} total)` : ''}`
    : undefined
  return (
    <span
      data-tip={tip}
      className={`inline-flex max-w-[220px] items-center gap-1.5 truncate rounded-full border px-2 py-0.5 text-[11px] font-medium ${
        active
          ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/50 dark:bg-amber-500/10 dark:text-amber-300'
          : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
      }`}
    >
      <span
        aria-hidden
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${active ? 'bg-amber-500' : 'bg-slate-400'}`}
      />
      {active
        ? `${summary.active} ${summary.active === 1 ? 'addendum' : 'addendums'}${inPipeline ? ` · ${status}` : ` ${status || 'active'}`}`
        : `${summary.total} ${status}`}
      {costText && <span className='tabular-nums opacity-80'>· {costText}</span>}
    </span>
  )
}

/** A link cell's label. A file target reads through /files (CbvFileLabel): it has no registry
 *  row and no /items read, so the record path below always came back empty and every file read
 *  "Not available to you" (production 2026-11-13, MWF Queue → File). */
function RelationLabel({ relatedCollection, id }: { relatedCollection: string; id: unknown }) {
  return isFileCollection(relatedCollection) ? (
    <CbvFileLabel id={id} />
  ) : (
    <RecordRelationLabel relatedCollection={relatedCollection} id={id} />
  )
}

function RecordRelationLabel({
  relatedCollection,
  id
}: {
  relatedCollection: string
  id: unknown
}) {
  const client = useNivaroClient()
  const userCol = USER_SYSTEM_COLS.has(relatedCollection)
  const hasId = id != null && id !== ''

  const { data: meta, isPending: metaPending } = useQuery({
    queryKey: ['cbv-collection-meta', relatedCollection],
    queryFn: () =>
      client
        .request<{ data: CollectionMeta }>(get(`/collections/${relatedCollection}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    enabled: !isSystemCol(relatedCollection),
    retry: false
  })
  // The row is read once the template is known, so its linked fields come with it.
  const nested = templateRelationPaths(meta?.display_template)
  const metaKnown = isSystemCol(relatedCollection) || !metaPending

  const { data: item, isLoading } = useQuery({
    queryKey: ['cbv-relation-item', relatedCollection, String(id), nested.join(',')],
    queryFn: () =>
      userCol
        ? client.request<{ data: Record<string, unknown> }>(get(`/users/${id}`)).then((r) => r.data)
        : fetchRelationRow(client, relatedCollection, String(id), nested),
    enabled: hasId && metaKnown && (userCol || !isSystemCol(relatedCollection)),
    staleTime: 30 * 60_000,
    retry: false
  })

  if (!hasId) return <span className='text-[12px] text-slate-300'>—</span>
  if (isLoading || !metaKnown)
    return (
      <span className='inline-block h-3.5 w-24 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
    )
  // A linked record the reader cannot read (zone-scoped projects, army 9 review M7) or
  // that is gone comes back as nothing: say so, never the bare id.
  if (!item) {
    const missing = relatedMissing(null)
    return (
      <span
        data-relation-missing
        data-tip={missing.tip}
        className='text-[12px] italic text-slate-500 dark:text-slate-400'
      >
        {missing.text}
      </span>
    )
  }
  const label = userCol
    ? String(
        [item.first_name, item.last_name].filter(Boolean).join(' ') || item.email || item.id || ''
      )
    : renderDisplayTemplate(meta?.display_template ?? null, item)
  // rt3 #16 — hover shows the linked record's current step, owners and amounts.
  return (
    // To the right of the cell: below it, the card covered the same column on the next rows.
    <RecordHoverCard collection={relatedCollection} id={id} disabled={userCol} side='right'>
      <span className='text-[12px] text-slate-700 dark:text-slate-200'>{label}</span>
    </RecordHoverCard>
  )
}

// ─── Cell renderer (admin CellValue port, same precedence) ────────────────────

/**
 * Copy a record's link — by its readable alias (#776) when that alias opens
 * this very record, else by id. Meta comes from the list's own cache.
 */
function copyRecordLink(
  client: ReturnType<typeof useNivaroClient>,
  qc: QueryClient,
  collection: string,
  row: Record<string, unknown> | null | undefined,
  id: string | number,
  urlFor: (t: { collection: string; itemId: string }) => string
): Promise<void> {
  const meta = qc.getQueryData<CollectionMeta>(['cbv-collection-meta', collection])
  return copyWhenReady(
    shareableRecordId(client, collection, meta, row, id).then(
      (itemId) => window.location.origin + urlFor({ collection, itemId })
    )
  ).catch(() => undefined)
}

/** Per-row Actions menu — labeled trigger (people know what "Actions" means),
 *  portal menu clamped to the viewport, with live pipeline transitions
 *  fetched lazily when opened. */
/**
 * Everything the browser derives PER PAGE OF ROWS — rows, pipeline state,
 * owners, the at-risk tint, addendum chips, resolved relation columns. Every
 * key but the rows is keyed on the page's ids, so after a write that keeps
 * the same rows on screen (On hold, a transition, a bulk update) only
 * invalidating `cbv-items` repaints the columns from cache and the highlight
 * lags 30s behind. One helper, every mutation path.
 */
export function invalidateCbvRowQueries(qc: QueryClient, collection: string): void {
  for (const key of [
    'cbv-items',
    'cbv-pipeline-instances',
    'cbv-owners',
    'cbv-risk',
    'cbv-addendum-summary',
    'cbv-resolved',
    'cbv-row-instance',
    'cbv-col-total'
  ])
    void qc.invalidateQueries({ queryKey: [key, collection] })
}

type MyPermissions = {
  is_admin?: boolean
  collections?: Array<{ collection: string; actions: string[] }>
}

/** Whether the person's role policies allow updating in this collection (#3224 —
 *  the inline cell editor's offer; the server judges each record and field). */
export function roleMayUpdate(
  perms: MyPermissions | null | undefined,
  collection: string
): boolean {
  if (!perms) return false
  if (perms.is_admin) return true
  return (perms.collections ?? []).some(
    (c) =>
      (c.collection === collection || c.collection === '*') &&
      (c.actions.includes('update') || c.actions.includes('*'))
  )
}

/** Whether the person's role policies allow deleting in this collection. */
export function roleMayDelete(
  perms: MyPermissions | null | undefined,
  collection: string
): boolean {
  if (!perms) return false
  if (perms.is_admin) return true
  return (perms.collections ?? []).some(
    (c) =>
      (c.collection === collection || c.collection === '*') &&
      (c.actions.includes('delete') || c.actions.includes('*'))
  )
}

export function RowActionsMenu({
  collection,
  id,
  hasPipeline,
  onOpen,
  onPeek,
  onAudit,
  urlFor,
  onDeleted,
  onAfterTransition,
  row,
  bulkEnabledKeys,
  disabled = false,
  label,
  hostActions
}: {
  collection: string
  id: string | number
  /** The host's own entries (CollectionBrowserViewProps.rowMenuActions), under Open / Peek. */
  hostActions?: RowMenuHostAction[]
  /** The host's friendly label for the record (a queue row's "PW26-76166"): what the
   *  menu names it by and Copy ID copies; else the row's friendly id (army 7 N7). */
  label?: string | null
  hasPipeline: boolean
  onOpen: () => void
  /** Optional — item hidden when absent (hosts without a peek sheet). */
  onPeek?: () => void
  /** Optional — item hidden when absent (hosts without an audit surface). */
  onAudit?: () => void
  urlFor: (t: { collection: string; itemId: string }) => string
  onDeleted: () => void
  /** Extra refresh after a transition or registry action lands (CBV query invalidations always run). */
  onAfterTransition?: () => void
  /** The record's current values when the host has them — registry actions whose
   *  guard the row already fails (e.g. "Put on hold" on a held record) are hidden;
   *  without a row every action shows and the server decides. */
  row?: Record<string, unknown> | null
  /** Surface allow-list for registry actions (browser_config.bulk_actions /
   *  display_config.bulk_action_keys); null = all. */
  bulkEnabledKeys?: string[] | null
  /** Bulk mode is on: the selection acts, so the row's own menu is shut. */
  disabled?: boolean
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const { isAdmin } = useItemEditAuth()
  const watch = useWatchActions()
  const ref = rowMenuRef({
    label,
    meta: qc.getQueryData<CollectionMeta>(['cbv-collection-meta', collection]),
    row,
    id,
    collection
  })
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ x: 0, y: 0 })
  const btnRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // Delete is offered only to people whose role may delete here (same answer
  // and cache as the profile's "What can I access?"); the server still judges
  // the record itself.
  // Bulk mode turned on while the menu was open: shut it.
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  const { data: myPermissions } = useQuery<MyPermissions>({
    queryKey: ['my-permissions'],
    queryFn: () =>
      client.request<{ data: MyPermissions }>(get('/security/my/permissions')).then((r) => r.data),
    enabled: open && !isAdmin,
    staleTime: 5 * 60_000
  })
  // Admin-only row tools: leave this record out of every relation picker, or offer it again.
  const pickerExclusion = usePickerExclusion(collection, String(id), {
    enabled: open && isAdmin,
    onDone: () => setOpen(false)
  })
  const [confirmDelete, setConfirmDelete] = useState(false)
  // "Discuss" (#968) only where chat is hosted and the collection has rooms.
  const roomTypes = useRecordRoomTypes(open)
  const discussable = canOpenChatRoom() && !!roomTypes?.some((t) => t.collection === collection)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (!panelRef.current?.contains(t) && !btnRef.current?.contains(t)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  type RowTransition = {
    id: string
    label: string
    color?: string | null
    group_label?: string | null
    to_state?: string | null
    /** Per-transition list-menu gate (nivaro_workflow_transitions.in_row_menu). */
    in_row_menu?: boolean
    /** 'required' = the move needs a note (Send Back, Cancel). */
    comment_mode?: string | null
  }
  type RowState = { id: string; label: string; color?: string | null }
  type RowInstance = {
    available_transitions?: RowTransition[]
    states?: RowState[]
  } & DeleteOfferRun
  const { data: instance } = useQuery<RowInstance | null>({
    queryKey: ['cbv-row-instance', collection, String(id)],
    queryFn: () =>
      client
        .request<{ data: RowInstance | null }>(get(`/pipelines/instance/${collection}/${id}`))
        .then((r) => r.data)
        .catch(() => null),
    enabled: open && hasPipeline,
    staleTime: 15_000
  })
  // The record form offers every available transition; a list row only the
  // ones flagged for it (approvals typically stay form-only, send-backs and
  // cancels show). An older server that omits the flag shows everything.
  const transitions = useMemo(
    () => (instance?.available_transitions ?? []).filter((t) => t.in_row_menu !== false),
    [instance]
  )
  // Registry bulk actions (On hold / Remove hold …) offered for this one row —
  // fetched only once the menu opens, one request per collection (react-query
  // dedupes across rows). Built-ins are the bar's own buttons, never listed.
  const { data: bulkData } = useAvailableBulkActions(open ? [collection] : [])
  // Delete (army 11 N12): the record page's rule — administrators, or a person
  // whose role may delete, where the collection's Delete built-in is open to
  // them, on a record that has never left its first step (the server refuses
  // the rest; lib/delete-offer.ts is its twin).
  const mayDelete = rowDeleteOffered({
    isAdmin,
    roleMayDelete: roleMayDelete(myPermissions, collection),
    builtinOpen: bulkData
      ? (bulkData[collection] ?? []).some((a) => a.source === 'builtin' && a.key === 'delete') &&
        bulkActionEnabled(bulkEnabledKeys, collection, 'delete')
      : undefined,
    hasPipeline,
    run: !hasPipeline ? null : instance === undefined ? undefined : instance
  })
  const rowCandidates = useMemo(
    () =>
      open
        ? mergeBulkActions(bulkData, [collection], bulkEnabledKeys).filter(
            // Transition-kind registry actions (Cancel / Uncancel) are the pipeline
            // transitions already listed above — never the same move twice.
            (a) => a.kind !== 'builtin' && a.kind !== 'transition'
          )
        : [],
    [open, bulkData, collection, bulkEnabledKeys]
  )
  // The fields those actions' guards read that the host's row does not carry
  // — a queue row carries none of the record's own columns, a list row only
  // its visible ones — are read for this one record when the menu opens, so
  // "On Hold" never offers itself on a held record (Rob 2026-10-26).
  const guardFields = useMemo(() => {
    const need = new Set<string>()
    for (const a of rowCandidates)
      for (const g of a.guard ?? [])
        if (g && typeof g.field === 'string' && !(row && g.field in row)) need.add(g.field)
    return [...need].sort()
  }, [rowCandidates, row])
  const { data: guardRow } = useQuery<Record<string, unknown>>({
    queryKey: ['row-action-guard', collection, String(id), guardFields.join(',')],
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown> | null }>(
          get(`/items/${encodeURIComponent(collection)}/${encodeURIComponent(String(id))}`, {
            fields: guardFields.join(',')
          })
        )
        .then((r) => r.data ?? {})
        // Unreadable here: every action shows and the server decides.
        .catch(() => ({})),
    enabled: open && guardFields.length > 0,
    staleTime: 0
  })
  const rowActions = useMemo(() => {
    // Until the guard fields arrive, a guarded action waits rather than flash.
    if (guardFields.length > 0 && !guardRow) return rowCandidates.filter((a) => !a.guard?.length)
    const values = { ...(guardRow ?? {}), ...(row ?? {}) }
    return rowCandidates.filter((a) => guardMatches(a.guard, values) !== false)
  }, [rowCandidates, guardFields, guardRow, row])
  // #622 — integration pushes for this row: registered item actions that
  // apply to the record, and a retry when a partner's latest push failed.
  const { pushActions, failedPartners } = useRowPushActions({
    collection,
    id,
    open,
    bulkData,
    bulkEnabledKeys
  })
  const stateById = useMemo(
    () => new Map((instance?.states ?? []).map((st) => [st.id, st])),
    [instance]
  )
  // Group by group_label, falling back to the transition LABEL — templates
  // often model multi-target routes as several transitions named "Send Back"
  // (PipelinePanel semantics). Options display their TARGET state.
  const stateOrder = useMemo(() => {
    const m = new Map<string, number>()
    ;(instance?.states ?? []).forEach((st, i) => m.set(st.id, i))
    return m
  }, [instance])
  const transitionEntries = useMemo(() => {
    const groups = new Map<string, RowTransition[]>()
    const out: Array<{ key: string; label: string; options: RowTransition[] }> = []
    for (const t of transitions) {
      const g = (t.group_label?.trim() || t.label).trim()
      if (groups.has(g)) {
        groups.get(g)!.push(t)
      } else {
        const list: RowTransition[] = [t]
        groups.set(g, list)
        out.push({ key: `g:${g}`, label: g, options: list })
      }
    }
    // Multi-target groups list options in PIPELINE ORDER (the states' own
    // sort), not the arbitrary transition-row order.
    for (const e of out) {
      if (e.options.length > 1)
        e.options.sort(
          (a, b) =>
            (stateOrder.get(a.to_state ?? '') ?? 999) - (stateOrder.get(b.to_state ?? '') ?? 999)
        )
    }
    return out
  }, [transitions, stateOrder])
  const optionLabel = (t: RowTransition) => {
    const target = t.to_state ? stateById.get(t.to_state) : null
    return target?.label ?? t.label
  }
  const optionColor = (t: RowTransition) => {
    const target = t.to_state ? stateById.get(t.to_state) : null
    return target?.color ?? t.color ?? '#94a3b8'
  }
  const [confirm, setConfirm] = useState<{
    label: string
    options: RowTransition[]
    picked: string | null
    /** Set when the confirm is for a registry action rather than a transition. */
    action?: AvailableBulkAction
    /** #622 — set when the confirm is an integration push / retry. */
    push?: RowPushOp
  } | null>(null)
  const [reason, setReason] = useState('')
  useEffect(() => {
    if (!open) {
      setConfirm(null)
      setReason('')
      setConfirmDelete(false)
    }
  }, [open])
  // A push with a choose step (e.g. which file to send): options load when
  // its confirm opens; two or more are listed, exactly one rides along.
  const pushChooseAction =
    confirm?.push?.kind === 'push' && confirm.push.action.choose ? confirm.push.action : null
  const pushChoicesQ = useQuery({
    queryKey: ['item-action-choices', pushChooseAction?.id ?? null, collection, String(id)],
    queryFn: () =>
      client
        .request<{ data: ItemActionChoiceOption[] }>(
          get(`/item-actions/${pushChooseAction!.id}/choices`, { collection, item: String(id) })
        )
        .then((r) => r.data ?? []),
    enabled: !!pushChooseAction,
    staleTime: 0
  })
  const [pushPick, setPushPick] = useState<string | null>(null)
  const pushChooseId = pushChooseAction?.id ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new push confirm starts unpicked
  useEffect(() => setPushPick(null), [pushChooseId])
  const pushChoiceStep = pushChoicesQ.data ? itemActionChoiceStep(pushChoicesQ.data) : null
  const pushChoiceValue = pushChoiceStep && !pushChoiceStep.ask ? pushChoiceStep.value : pushPick
  const pushChoiceBlocked =
    !!pushChooseAction && (!pushChoiceStep || (pushChoiceStep.ask && pushPick == null))
  // Clamp to viewport — re-runs when the panel grows (transitions load in,
  // the confirm view swaps in with options + textarea).
  // biome-ignore lint/correctness/useExhaustiveDependencies: content growth triggers
  React.useLayoutEffect(() => {
    if (!open) return
    const el = panelRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    let { x, y } = pos
    if (r.right > window.innerWidth - 8) x = Math.max(8, window.innerWidth - r.width - 8)
    if (r.bottom > window.innerHeight - 8) {
      const a = btnRef.current?.getBoundingClientRect()
      const above = (a?.top ?? y) - r.height - 4
      // Above the trigger when it fits, else pinned to the viewport bottom.
      y = above >= 8 ? above : Math.max(8, window.innerHeight - r.height - 8)
    }
    if (x !== pos.x || y !== pos.y) setPos({ x, y })
  }, [open, pos, confirm, transitions.length])

  const transitionMut = useMutation({
    mutationFn: ({ transitionId, comment }: { transitionId: string; comment?: string }) =>
      client.request(
        post(`/pipelines/instance/${collection}/${id}/transition`, {
          transition_id: transitionId,
          ...(comment?.trim() ? { comment: comment.trim() } : {})
        })
      ),
    onSuccess: (_d, vars) => {
      setOpen(false)
      const moved = transitions.find((t) => t.id === vars.transitionId)
      toast.success(moved ? `${ref.name} moved to ${optionLabel(moved)}` : `${ref.name} moved`)
      invalidateCbvRowQueries(qc, collection)
      invalidateRecordQueries(qc, collection, [id])
      onAfterTransition?.()
    },
    onError: (err: unknown) =>
      toast.error(
        userErrorMessage(err, 'Transition failed'),
        errorToastOptions(err, { action: 'Transition' })
      )
  })

  // One-record run of a registry action — the same endpoints the selection
  // bar uses, so guards, access and the reason rule are enforced server-side.
  const actionMut = useMutation({
    mutationFn: async ({ action, comment }: { action: AvailableBulkAction; comment?: string }) => {
      const body = { collection, ids: [id], reason: comment?.trim() || null }
      const res =
        action.source === 'db'
          ? await client.request<{
              data: {
                succeeded?: number
                skipped?: number
                failed?: number
                errors?: Array<{ error: string }>
                outcomes?: Array<{ outcome: string; reason?: string }>
              }
            }>(post('/bulk-actions/run', { ...body, key: action.key }))
          : await client.request<{
              data: {
                succeeded?: number
                skipped?: number
                failed?: number
                errors?: Array<{ error: string }>
                outcomes?: Array<{ outcome: string; reason?: string }>
              }
            }>(post(`/bulk-actions/${action.key}/execute`, body))
      return { action, result: res.data ?? {} }
    },
    onSuccess: ({ action, result }) => {
      setOpen(false)
      // Toasts name the record by its friendly id (army 11 N2), never "the selected records".
      if (result.failed) {
        toast.error(`${action.label} failed on ${ref.name}`, {
          description: result.errors?.[0]?.error
        })
        return
      }
      if (!result.succeeded && result.skipped) {
        const why = result.outcomes?.find((o) => o.outcome === 'skip')?.reason
        toast.info(`${ref.name}: ${why ?? 'nothing to change'}`)
        return
      }
      toast.success(`${action.label} — done on ${ref.name}`)
      invalidateCbvRowQueries(qc, collection)
      // The record page skips this tab's own writes: a record opened next must not show the
      // pre-action values from cache (#priority "Priority: No" right after setting it).
      invalidateRecordQueries(qc, collection, [id])
      onAfterTransition?.()
    },
    onError: (err: unknown) => {
      const resp = (err as { response?: { error?: string } }).response
      toast.error(resp?.error ?? userErrorMessage(err, 'Action failed'), errorToastOptions(err))
    }
  })

  // #622 — one-record push / retry through the bulk endpoints (the built-in
  // switch, access, update permission and per-record gates all apply).
  const pushMut = useMutation({
    mutationFn: ({ op, note, pick }: { op: RowPushOp; note?: string; pick?: string | null }) =>
      runRowPush(client, collection, id, op, note, pick).then((outcome) => ({ op, outcome })),
    onSuccess: ({ op, outcome }) => {
      setOpen(false)
      const label = op.kind === 'push' ? op.action.label : 'Retry'
      if (!outcome) toast.info(`${label}: nothing ran`)
      else if (outcome.outcome === 'fail')
        toast.error(`${label} failed`, { description: outcome.reason, duration: 10000 })
      else if (outcome.outcome === 'skip') toast.info(`${label}: ${outcome.reason ?? 'skipped'}`)
      else toast.success(outcome.reason ?? label)
      for (const key of [
        'row-push-state',
        'erp-submissions',
        'cbv-integrations-summary',
        'queue-integrations-summary',
        'integration-obligations',
        'item-actions'
      ])
        void qc.invalidateQueries({ queryKey: [key] })
      invalidateCbvRowQueries(qc, collection)
      onAfterTransition?.()
    },
    onError: (err: unknown) => {
      const resp = (err as { response?: { error?: string } }).response
      toast.error(resp?.error ?? userErrorMessage(err, 'Push failed'), errorToastOptions(err))
    }
  })

  // Why Confirm is dimmed, said under the box (army 11 N2).
  const reasonMissing =
    !!confirm &&
    !confirm.push &&
    reason.trim().length === 0 &&
    (confirm.action
      ? confirm.action.require_reason
      : transitions.find((t) => t.id === confirm.picked)?.comment_mode === 'required')
  const item = (label: string, onClick: () => void, danger = false) => (
    <button
      type='button'
      onClick={onClick}
      className={`block w-full px-3 py-1.5 text-left text-[12px] ${
        danger
          ? 'text-red-600 hover:bg-red-50 dark:hover:bg-red-950'
          : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
      }`}
    >
      {label}
    </button>
  )
  const divider = <div className='my-1 border-t border-slate-100 dark:border-slate-800' />

  return (
    <>
      <button
        ref={btnRef}
        type='button'
        disabled={disabled}
        onClick={() => {
          const r = btnRef.current?.getBoundingClientRect()
          if (r) setPos({ x: r.right - 176, y: r.bottom + 4 })
          setOpen((o) => !o)
        }}
        aria-label={`Actions for ${ref.name}`}
        data-tip={disabled ? 'Turn off bulk mode to use a row’s own actions' : undefined}
        className='inline-flex h-6 items-center gap-1 rounded border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-600 hover:border-slate-300 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-slate-200 disabled:hover:text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:text-slate-100 dark:disabled:hover:border-slate-700 dark:disabled:hover:text-slate-300'
      >
        Actions
        <ChevronDown aria-hidden className='h-3 w-3 text-slate-400' />
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            style={{ position: 'fixed', left: pos.x, top: pos.y, zIndex: 60 }}
            className={`nvr-pop-in ${confirm ? 'w-64' : 'w-44'} rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-slate-700 dark:bg-slate-900`}
          >
            {confirm ? (
              <div className='px-2 pb-2'>
                <button
                  type='button'
                  onClick={() => setConfirm(null)}
                  className='mb-1 flex w-full items-center gap-1 rounded px-1 py-1 text-left text-[11.5px] font-medium text-slate-500 hover:bg-slate-50 dark:hover:bg-slate-800'
                >
                  ‹ {confirm.label}
                </button>
                {confirm.action && (
                  <p
                    className='mb-1.5 px-1 text-[11.5px] leading-snug text-slate-500 dark:text-slate-400'
                    data-row-action-sentence
                  >
                    {rowActionSentence(confirm.action, ref.name)}
                  </p>
                )}
                {confirm.push && (
                  <p
                    className='mb-1.5 px-1 text-[11.5px] leading-snug text-slate-500 dark:text-slate-400'
                    data-row-push-confirm={confirm.push.kind}
                  >
                    {confirm.push.kind === 'push'
                      ? (confirm.push.action.confirm?.body ??
                        `Sends this record to the partner now — a real request, the same one the record’s ${confirm.push.action.label} button sends.`)
                      : `Re-sends the stored request to ${confirm.push.partners.join(', ')}.`}
                  </p>
                )}
                {pushChooseAction?.choose &&
                  (pushChoicesQ.isError ? (
                    <p className='mb-1.5 px-1 text-[11.5px] text-red-600 dark:text-red-400'>
                      Could not load the options.
                    </p>
                  ) : pushChoicesQ.isLoading ? (
                    <p className='mb-1.5 px-1 text-[11.5px] text-slate-500 dark:text-slate-400'>
                      Loading…
                    </p>
                  ) : pushChoiceStep?.ask ? (
                    <div className='mb-1.5 -mt-3 px-1'>
                      <ItemActionChoiceList
                        choose={pushChooseAction.choose}
                        options={pushChoicesQ.data ?? []}
                        value={pushPick}
                        onChange={setPushPick}
                      />
                    </div>
                  ) : null)}
                {confirm.options.length > 1 && (
                  <div className='mb-1.5 space-y-0.5'>
                    {confirm.options.map((t) => (
                      <button
                        key={t.id}
                        type='button'
                        onClick={() => setConfirm((c) => (c ? { ...c, picked: t.id } : c))}
                        className={`flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-[12px] ${
                          confirm.picked === t.id
                            ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] font-medium text-slate-800 dark:text-slate-100'
                            : 'border-slate-200 text-slate-600 hover:border-slate-300 dark:border-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <span
                          aria-hidden
                          className='h-1.5 w-1.5 shrink-0 rounded-full'
                          style={{ backgroundColor: optionColor(t) }}
                        />
                        {optionLabel(t)}
                      </button>
                    ))}
                  </div>
                )}
                {(!confirm.push ||
                  (confirm.push.kind === 'push' && confirm.push.action.confirm?.input)) && (
                  <textarea
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder={
                      confirm.push?.kind === 'push'
                        ? (confirm.push.action.confirm?.input?.placeholder ??
                          confirm.push.action.confirm?.input?.label ??
                          '')
                        : confirm.action?.require_reason ||
                            transitions.find((t) => t.id === confirm.picked)?.comment_mode ===
                              'required'
                          ? 'Reason (required — recorded on the record’s history)…'
                          : 'Reason (optional)…'
                    }
                    rows={2}
                    aria-label={
                      confirm.push?.kind === 'push'
                        ? (confirm.push.action.confirm?.input?.label ?? 'Note')
                        : 'Reason'
                    }
                    aria-describedby={reasonMissing ? `row-reason-hint-${String(id)}` : undefined}
                    className='w-full resize-none rounded-md border border-slate-200 bg-white px-2 py-1.5 text-[12px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                  />
                )}
                {reasonMissing && (
                  <p
                    id={`row-reason-hint-${String(id)}`}
                    className='mt-1 px-1 text-[11px] text-slate-500 dark:text-slate-400'
                    data-row-reason-hint
                  >
                    Add a reason to continue.
                  </p>
                )}
                <div className='mt-1.5 flex gap-1.5'>
                  <button
                    type='button'
                    disabled={
                      confirm.push
                        ? pushMut.isPending ||
                          pushChoiceBlocked ||
                          (confirm.push.kind === 'push' &&
                            !!confirm.push.action.confirm?.input?.required &&
                            reason.trim().length === 0)
                        : confirm.action
                          ? actionMut.isPending ||
                            (confirm.action.require_reason && reason.trim().length === 0)
                          : !confirm.picked ||
                            transitionMut.isPending ||
                            (transitions.find((t) => t.id === confirm.picked)?.comment_mode ===
                              'required' &&
                              reason.trim().length === 0)
                    }
                    onClick={() => {
                      if (confirm.push)
                        pushMut.mutate({ op: confirm.push, note: reason, pick: pushChoiceValue })
                      else if (confirm.action)
                        actionMut.mutate({ action: confirm.action, comment: reason })
                      else if (confirm.picked)
                        transitionMut.mutate({ transitionId: confirm.picked, comment: reason })
                    }}
                    data-row-action-confirm
                    className={`h-7 flex-1 rounded-md text-[12px] font-semibold text-white disabled:opacity-40 ${
                      confirm.action?.variant === 'danger' ? 'bg-red-600' : 'bg-nvr-cyan'
                    }`}
                  >
                    {transitionMut.isPending || actionMut.isPending || pushMut.isPending
                      ? 'Applying…'
                      : confirm.push?.kind === 'push'
                        ? (confirm.push.action.confirm?.confirm_label ?? 'Send')
                        : confirm.push
                          ? 'Retry'
                          : 'Confirm'}
                  </button>
                  <button
                    type='button'
                    onClick={() => setConfirm(null)}
                    className='h-7 rounded-md border border-slate-200 px-2.5 text-[12px] text-slate-500 dark:border-slate-700 dark:text-slate-400'
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                {item('Open', () => {
                  setOpen(false)
                  onOpen()
                })}
                {item('Open in new tab', () => {
                  setOpen(false)
                  window.open(urlFor({ collection, itemId: String(id) }), '_blank')
                })}
                {onPeek &&
                  item('Peek details', () => {
                    setOpen(false)
                    onPeek()
                  })}
                {hostActions?.map((a) => (
                  <button
                    key={`host:${a.key}`}
                    type='button'
                    data-row-host-action={a.key}
                    onClick={() => {
                      setOpen(false)
                      a.onSelect()
                    }}
                    className='block w-full px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                  >
                    {a.label}
                  </button>
                ))}
                {/* rt5: follow the record from the watch list dock. */}
                {watch.isPinned(collection, id)
                  ? item('Remove from watch list', () => {
                      setOpen(false)
                      void watch.unpin(collection, id).catch(() => {})
                    })
                  : !watch.full &&
                    item('Add to watch list', () => {
                      setOpen(false)
                      void watch.pin(collection, id).catch(() => {})
                    })}
                {discussable &&
                  item('Discuss in chat', () => {
                    setOpen(false)
                    void discussRecord(client, collection, String(id))
                      .then((ok) => {
                        if (!ok) toast.error('This record has no chat room you can open')
                      })
                      .catch(() => toast.error('Could not open the chat room'))
                  })}
                {onAudit &&
                  item('Audit log', () => {
                    setOpen(false)
                    onAudit()
                  })}
                {hasPipeline && transitionEntries.length > 0 && (
                  <>
                    {divider}
                    <p className='px-3 pb-0.5 pt-1 text-[9.5px] font-bold uppercase tracking-wider text-slate-400'>
                      Transitions
                    </p>
                    {transitionEntries.map((entry) => (
                      <button
                        key={entry.key}
                        type='button'
                        onClick={() =>
                          setConfirm({
                            label: entry.label,
                            options: entry.options,
                            picked: entry.options.length === 1 ? entry.options[0].id : null
                          })
                        }
                        className='flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                      >
                        <span
                          aria-hidden
                          className='h-1.5 w-1.5 shrink-0 rounded-full'
                          style={{ backgroundColor: entry.options[0]?.color ?? '#94a3b8' }}
                        />
                        <span className='min-w-0 flex-1 truncate'>{entry.label}</span>
                        {entry.options.length > 1 && (
                          <span aria-hidden className='text-[10px] text-slate-400'>
                            ▸ {entry.options.length}
                          </span>
                        )}
                      </button>
                    ))}
                  </>
                )}
                {rowActions.length > 0 && (
                  <>
                    {divider}
                    <p className='px-3 pb-0.5 pt-1 text-[9.5px] font-bold uppercase tracking-wider text-slate-400'>
                      Actions
                    </p>
                    {rowActions.map((a) => (
                      <button
                        key={`${a.source}:${a.key}`}
                        type='button'
                        data-row-action={a.key}
                        title={a.summary}
                        onClick={() =>
                          setConfirm({ label: a.label, options: [], picked: null, action: a })
                        }
                        className={`block w-full px-3 py-1.5 text-left text-[12px] ${
                          a.variant === 'danger'
                            ? 'text-red-600 hover:bg-red-50 dark:hover:bg-red-950'
                            : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                        }`}
                      >
                        {a.label}
                      </button>
                    ))}
                  </>
                )}
                {(pushActions.length > 0 || failedPartners.length > 0) && (
                  <>
                    {divider}
                    <p className='px-3 pb-0.5 pt-1 text-[9.5px] font-bold uppercase tracking-wider text-slate-400'>
                      Integrations
                    </p>
                    {pushActions.map((a) => (
                      <button
                        key={a.id}
                        type='button'
                        data-row-push-action={a.id}
                        disabled={!a.ready}
                        data-tip={
                          a.ready
                            ? `Send now — ${a.label}`
                            : 'Not ready to send from this record’s current step'
                        }
                        onClick={() =>
                          setConfirm({
                            label: a.label,
                            options: [],
                            picked: null,
                            push: { kind: 'push', action: a }
                          })
                        }
                        className='block w-full px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-400 disabled:hover:bg-transparent dark:text-slate-200 dark:hover:bg-slate-800 dark:disabled:text-slate-500'
                      >
                        {a.label}
                      </button>
                    ))}
                    {failedPartners.length > 0 && (
                      <button
                        type='button'
                        data-row-retry-push={failedPartners.join(',')}
                        title={`Latest push failed: ${failedPartners.join(', ')}`}
                        onClick={() =>
                          setConfirm({
                            label: 'Retry last failed push',
                            options: [],
                            picked: null,
                            push: { kind: 'retry', partners: failedPartners }
                          })
                        }
                        className='flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-red-700 hover:bg-red-50 dark:text-red-300 dark:hover:bg-red-950'
                      >
                        <span
                          aria-hidden
                          className='h-1.5 w-1.5 shrink-0 rounded-full bg-red-500'
                        />
                        <span className='min-w-0 flex-1 truncate'>Retry last failed push</span>
                      </button>
                    )}
                  </>
                )}
                {divider}
                {ref.copy != null &&
                  item('Copy ID', () => {
                    setOpen(false)
                    void navigator.clipboard?.writeText(ref.copy ?? '')
                    toast.success('ID copied')
                  })}
                {item('Copy link', () => {
                  setOpen(false)
                  void copyRecordLink(client, qc, collection, row, id, urlFor)
                  toast.success('Link copied')
                })}
                {isAdmin && (
                  <>
                    {divider}
                    <p
                      data-row-admin-actions
                      className='px-3 pb-0.5 pt-1 text-[9.5px] font-bold uppercase tracking-wider text-slate-400'
                    >
                      Admin only
                    </p>
                    <button
                      type='button'
                      data-row-picker-exclusion
                      data-excluded={pickerExclusion.excluded ? 'true' : 'false'}
                      disabled={pickerExclusion.isLoading || pickerExclusion.toggle.isPending}
                      onClick={() => pickerExclusion.toggle.mutate()}
                      data-tip={
                        pickerExclusion.excluded
                          ? 'Hidden from every picker — offer it again'
                          : 'Hide from every picker that would offer it'
                      }
                      className='block w-full px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 disabled:cursor-default disabled:opacity-50 dark:text-slate-200 dark:hover:bg-slate-800'
                    >
                      {pickerExclusion.isLoading
                        ? 'Checking pickers…'
                        : pickerExclusion.excluded
                          ? 'Show in pickers'
                          : 'Hide from pickers'}
                    </button>
                  </>
                )}
                {mayDelete && (
                  <>
                    {divider}
                    {confirmDelete ? (
                      <div className='px-3 py-1.5' data-row-delete-confirm>
                        <p className='text-[11.5px] leading-snug text-slate-600 dark:text-slate-300'>
                          Delete {ref.name}? It moves to the trash, where it can be restored.
                        </p>
                        <div className='mt-1.5 flex gap-1.5'>
                          <button
                            type='button'
                            onClick={() => {
                              setOpen(false)
                              onDeleted()
                            }}
                            className='h-7 flex-1 rounded-md bg-red-600 text-[12px] font-semibold text-white hover:bg-red-700'
                          >
                            Delete
                          </button>
                          <button
                            type='button'
                            onClick={() => setConfirmDelete(false)}
                            className='h-7 rounded-md border border-slate-200 px-2.5 text-[12px] text-slate-500 dark:border-slate-700 dark:text-slate-400'
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      item('Delete', () => setConfirmDelete(true), true)
                    )}
                  </>
                )}
              </>
            )}
          </div>,
          document.body
        )}
    </>
  )
}

/**
 * Mono is for machine values — identifiers, keys, tokens — not for prose.
 * Every string cell used to render in JetBrains Mono, which made a vendor name
 * or a status word ("good") read like terminal output. There is no semantic
 * type to test, so go by the field name: an id column earns mono, a name does
 * not.
 */
function isMachineValue(field: string): boolean {
  return field === 'id' || /(^|_)id$/i.test(field) || /(^|_)uuid$/i.test(field)
}

/** A text cell that shows its full value on hover whenever the column cuts it
 *  off — at any column width, not only past a fixed length. */
function OverflowTipText({ text, className }: { text: string; className?: string }) {
  const ref = useOverflowTip<HTMLSpanElement>(text)
  return (
    <span ref={ref} className={className}>
      {text}
    </span>
  )
}

function CellValue({
  collection,
  field,
  fieldType,
  fieldMeta,
  value,
  relations
}: {
  collection: string
  field: string
  fieldType: string | null
  /** The column's field definition: money / grouping follow it (lib/number-kind.ts). */
  fieldMeta?: CMSField | null
  value: unknown
  relations: CMSRelation[]
}) {
  const rel = findM2ORelation(relations, collection, field)
  if (rel?.one_collection)
    return <RelationLabel relatedCollection={rel.one_collection} id={value} />
  if (value == null) return <span className='text-[12px] text-slate-300'>—</span>
  // Numbers read grouped (money with its symbol); ids, PO numbers and years as stored.
  // A decimal column arrives as a string ("135297.6600") — it reads the same way.
  const numberMeta = fieldMeta ?? { field, type: fieldType }
  const numberKind = numberKindOf(numberMeta)
  if (
    (typeof value === 'number' || (typeof value === 'string' && numberKind)) &&
    numberKind !== 'plain' &&
    toFiniteNumber(value) != null
  ) {
    const shown = formatFieldNumber(value, numberMeta)
    if (shown && shown !== String(value).trim())
      return (
        <span className='text-[12px] tabular-nums text-slate-700 dark:text-slate-200'>{shown}</span>
      )
  }
  if (fieldType === 'boolean') {
    return (
      <span
        className={`inline-flex h-4 items-center rounded-full px-1.5 text-[10px] font-medium ${
          value
            ? 'bg-emerald-100 text-emerald-700'
            : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
        }`}
      >
        {value ? 'Yes' : 'No'}
      </span>
    )
  }
  if (fieldType === 'timestamp' || fieldType === 'datetime' || fieldType === 'date') {
    // A date-only value (bare yyyy-mm-dd, or the UTC-midnight ISO form MSSQL
    // `date` columns serialize to) must render its stored calendar day —
    // local conversion of UTC midnight shifts it a day back.
    const dm = String(value).match(/^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?Z)?$/)
    if (dm) {
      const label = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])).toLocaleDateString(
        'en-US',
        { month: 'short', day: 'numeric', year: 'numeric' }
      )
      return <span className='text-[12px] tabular-nums text-slate-400'>{label}</span>
    }
    // Rendered as human text ("2 days ago", "08/05/2026"), so it reads as prose;
    // tabular figures keep the column's digits aligned.
    return (
      <span className='text-[12px] tabular-nums text-slate-400'>
        <RelativeTime value={String(value)} format={formatRelative} />
      </span>
    )
  }
  if (typeof value === 'string') {
    // Long text (names, descriptions) ellipses at a sane width — the full
    // value rides the hover tooltip instead of stretching the column.
    return (
      <OverflowTipText
        text={value}
        className={cn(
          'block max-w-[var(--cbv-cell-max,240px)] truncate text-[12px] text-slate-700 dark:text-slate-200',
          isMachineValue(field) && 'font-mono',
          // An id cell opens the record. Underline it so that is legible
          // before you click rather than after.
          isMachineValue(field) &&
            'underline decoration-slate-300 decoration-dotted underline-offset-2 group-hover:decoration-nvr-cyan dark:decoration-slate-600'
        )}
      />
    )
  }
  if (typeof value === 'object') {
    // Genuinely machine output — the one place mono is the right answer.
    return (
      <span className='font-mono text-[12px] text-slate-400'>
        {JSON.stringify(value).slice(0, 40)}
      </span>
    )
  }
  return (
    <span
      className={cn(
        'text-[12px] tabular-nums text-slate-700 dark:text-slate-200',
        isMachineValue(field) && 'font-mono'
      )}
    >
      {String(value)}
    </span>
  )
}

// ─── Multi-select + column-filter primitives ─────────────────────────────────

/** "Select all / Select none" at the top of a MultiPick list — acts on the
 *  options shown (a search narrows it). `partial`: a server-paged list whose
 *  first page is not every value, so the row says it picks the ones shown. */
function SelectAllRow({
  shown,
  selected,
  onChange,
  partial
}: {
  shown: Array<string | number>
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
  partial?: boolean
}) {
  const boxRef = useRef<HTMLInputElement>(null)
  const { allSelected, next } = selectAllToggle(shown, selected)
  const picked = new Set(selected.map(String))
  const some = !allSelected && shown.some((v) => picked.has(String(v)))
  useEffect(() => {
    if (boxRef.current) boxRef.current.indeterminate = some
  }, [some])
  if (shown.length < 2) return null
  return (
    <label
      data-cbv-select-all
      className='mb-0.5 flex cursor-pointer items-center gap-1.5 rounded border-b border-slate-100 px-1.5 pb-1 pt-0.5 text-[11.5px] font-medium normal-case tracking-normal text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-800'
    >
      <input ref={boxRef} type='checkbox' checked={allSelected} onChange={() => onChange(next)} />
      <span className='min-w-0 flex-1 truncate'>
        {allSelected ? 'Select none' : partial ? 'Select all shown' : 'Select all'}
      </span>
      <span className='shrink-0 pl-2 text-[10.5px] tabular-nums text-slate-400 dark:text-slate-500'>
        {shown.length.toLocaleString()}
      </span>
    </label>
  )
}

export function MultiPick({
  label,
  options,
  selected,
  onChange,
  loading,
  block,
  onOpenChange,
  badge,
  onSearch
}: {
  label: string
  /** `count` shows right-aligned beside the option (how many rows hold it). */
  options: Array<{ value: string | number; label: string; count?: number }>
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
  loading?: boolean
  /** Server-driven search: the parent refetches `options` for the typed text
   *  and the list is shown as-is (no client narrowing) — for relation targets
   *  too big to page alphabetically (40k purchase orders). */
  onSearch?: (q: string) => void
  /** Full-width trigger (column filter rows). */
  block?: boolean
  /** Fires when the dropdown opens — lets the parent defer its option fetch
   *  until the control is actually used. A collection browser renders one
   *  filter per relation column, and eagerly fetching every option list put
   *  ~13 requests on the critical path that nobody had asked for yet. */
  onOpenChange?: (open: boolean) => void
  /** User-scope marker: 'default' (selection seeded from the user's default
   *  scopes) or 'restricted' (options narrowed to their restricted values). */
  badge?: { label: string; cls: string; title: string } | null
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    onOpenChange?.(open)
    // onOpenChange is a parent setter — re-running on identity churn would
    // fire an extra notification per render with no state change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const [q, setQ] = useState('')
  useEffect(() => {
    if (!onSearch) return
    const t = setTimeout(() => onSearch(q.trim()), 250)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])
  const shown =
    q && !onSearch
      ? options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase()))
      : options
  const selSet = new Set(selected.map(String))
  const firstLabel =
    options.find((o) => String(o.value) === String(selected[0]))?.label ?? String(selected[0] ?? '')
  const summary =
    selected.length === 0
      ? label
      : selected.length === 1
        ? firstLabel
        : `${firstLabel} +${selected.length - 1}`
  return (
    <div ref={ref} className={block ? 'relative w-full' : 'relative'}>
      <button
        type='button'
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
        title={label}
        className={`inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[11px] font-normal normal-case tracking-normal ${
          block ? 'w-full min-w-[64px]' : 'max-w-[150px]'
        } ${
          selected.length
            ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-slate-800 dark:text-slate-100'
            : 'border-slate-200 bg-white text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400'
        }`}
      >
        {badge && (
          <span
            title={badge.title}
            className={`shrink-0 rounded px-1 py-px text-[9px] font-semibold uppercase tracking-wide ${badge.cls}`}
          >
            {badge.label}
          </span>
        )}
        <span className='min-w-0 flex-1 truncate text-left'>{summary}</span>
        {selected.length > 0 && (
          <span
            role='button'
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation()
              onChange([])
            }}
            aria-label={`Clear ${label}`}
            className='text-slate-400 hover:text-slate-600'
          >
            ✕
          </span>
        )}
        <ChevronDown aria-hidden className='h-3 w-3 shrink-0 text-slate-400' />
      </button>
      {open && (
        <div className='nvr-pop-in absolute left-0 top-full z-50 mt-1 flex max-h-72 w-max min-w-[13rem] max-w-[22rem] flex-col overflow-hidden rounded-lg border border-slate-200 bg-white text-left shadow-lg dark:border-slate-700 dark:bg-slate-900'>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder='Search…'
            className='m-1.5 h-6 shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11px] font-normal normal-case outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
          />
          <div className='min-h-0 flex-1 overflow-y-auto p-1'>
            {loading ? (
              <p className='px-2 py-1 text-[11px] text-slate-400'>Loading…</p>
            ) : shown.length === 0 ? (
              <p className='px-2 py-1 text-[11px] text-slate-400'>No options</p>
            ) : (
              <>
                <SelectAllRow
                  shown={shown.slice(0, 300).map((o) => o.value)}
                  selected={selected}
                  onChange={onChange}
                  partial={!!onSearch && !q}
                />
                {shown.slice(0, 300).map((o) => (
                  <label
                    key={String(o.value)}
                    className='flex cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 text-[11.5px] font-normal normal-case tracking-normal text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                  >
                    <input
                      type='checkbox'
                      checked={selSet.has(String(o.value))}
                      onChange={() =>
                        onChange(
                          selSet.has(String(o.value))
                            ? selected.filter((v) => String(v) !== String(o.value))
                            : [...selected, o.value]
                        )
                      }
                    />
                    <span className='min-w-0 flex-1 truncate'>{o.label}</span>
                    {o.count != null && (
                      <span className='shrink-0 pl-2 text-[10.5px] tabular-nums text-slate-400 dark:text-slate-500'>
                        {o.count.toLocaleString()}
                      </span>
                    )}
                  </label>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** Options for a relation-target dropdown: id + rendered display label. */
function RelationColFilter({
  target,
  label,
  selected,
  onChange,
  preferIds
}: {
  target: string
  label?: string
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
  /** Ids present on the CURRENT page — offered first, so the dropdown opens
   *  on values the person is looking at; the rest of the related collection
   *  follows (cbv-relation-filter.ts). Typing searches the whole target
   *  server-side. */
  preferIds?: Array<string | number>
}) {
  const client = useNivaroClient()
  // Nothing here is needed until the dropdown opens — except when a value is
  // already selected, since MultiPick renders the raw id without its label.
  const [armed, setArmed] = useState(false)
  const active = armed || selected.length > 0
  const [search, setSearch] = useState('')
  const preferKey = (preferIds ?? []).map(String).sort().join(',')
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', target],
    queryFn: () =>
      client.request<{ data: CollectionMeta }>(get(`/collections/${target}`)).then((r) => r.data),
    staleTime: 10 * 60_000,
    enabled: active,
    retry: false
  })
  const labelField = labelFieldFor(meta)
  const template = meta?.display_template ?? null
  const { data: options = [], isLoading } = useQuery({
    // Own key shape (an array of {value,label}) — 'cbv-filter-options' held the
    // page-only list; a new name keeps an old cached entry from answering.
    queryKey: ['cbv-filter-options-all', target, labelField, template ?? '', search, preferKey],
    queryFn: async () => {
      // The WHOLE related collection (Rob 2026-11-10): the page's own values
      // first, then the rest of the related records (newest first, capped);
      // typing searches the whole table server-side. Each read runs as the
      // caller, so read access and User Scopes decide what is offered.
      const requests = relationFilterRequests({
        search,
        preferIds,
        labelField,
        fields: optionFieldsFor(template, labelField)
      })
      const toOptions = (rows: Array<Record<string, unknown>>) =>
        rows.map((row) => ({
          value: row.id as string | number,
          label:
            (template ? renderDisplayTemplate(template, row) : '') ||
            String(row[labelField] ?? row.id ?? '')
        }))
      const groups = await Promise.all(
        requests.map((params) =>
          client
            .request<{ data: Array<Record<string, unknown>> }>(get(`/items/${target}`, params))
            .then((r) => toOptions(r.data ?? []))
        )
      )
      return mergeFilterOptions(groups)
    },
    staleTime: 10 * 60_000,
    enabled: active && !!meta,
    retry: false
  })
  // Selected ids missing from the alphabetical options page would render as
  // raw internal ids — fetch their labels explicitly and merge them in.
  const missing = selected.filter((v) => !options.some((o) => String(o.value) === String(v)))
  const missingKey = missing.map(String).join(',')
  const { data: selectedOpts = [] } = useQuery({
    queryKey: ['cbv-filter-selected-labels', target, labelField, template ?? '', missingKey],
    queryFn: () => {
      const fields = optionFieldsFor(template, labelField)
      return client
        .request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${target}`, {
            limit: missing.length,
            filter: JSON.stringify({ id: { _in: missing } }),
            ...(fields ? { fields } : {})
          })
        )
        .then((r) =>
          (r.data ?? []).map((row) => ({
            value: row.id as string | number,
            label:
              (template ? renderDisplayTemplate(template, row) : '') ||
              String(row[labelField] ?? row.id ?? '')
          }))
        )
    },
    enabled: active && !!meta && !isLoading && missing.length > 0,
    staleTime: 10 * 60_000,
    retry: false
  })
  const mergedOptions =
    selectedOpts.length > 0
      ? [
          ...options,
          ...selectedOpts.filter((o) => !options.some((x) => String(x.value) === String(o.value)))
        ]
      : options
  return (
    <MultiPick
      block
      label={label ?? 'All'}
      options={mergedOptions}
      selected={selected}
      onChange={onChange}
      loading={isLoading}
      onSearch={setSearch}
      onOpenChange={(o) => {
        if (o) setArmed(true)
      }}
    />
  )
}

/** Distinct-values dropdown for enum-ish plain columns. */
function EnumColFilter({
  collection,
  field,
  selected,
  onChange
}: {
  collection: string
  field: string
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
}) {
  const client = useNivaroClient()
  // Distinct values label themselves (titleCase of the raw value), so unlike
  // the relation filter this can stay deferred even with a selection.
  const [armed, setArmed] = useState(false)
  const { data: values = [], isLoading } = useQuery({
    queryKey: ['cbv-distinct', collection, field],
    queryFn: () =>
      client
        .request<{ data: unknown[] }>(get(`/items/${collection}/distinct`, { field }))
        .then((r) => r.data ?? []),
    staleTime: 5 * 60_000,
    enabled: armed,
    retry: false
  })
  return (
    <MultiPick
      block
      label='All'
      options={values.map((v) => ({ value: String(v), label: titleCase(String(v)) }))}
      selected={selected}
      onChange={onChange}
      loading={isLoading}
      onOpenChange={(o) => {
        if (o) setArmed(true)
      }}
    />
  )
}

/** Date column filter: combobox-style dropdown — presets, a single day, or a
 *  custom range. Stored as a preset key or 'r:<from>..<to>'. */
function DateColFilter({
  value,
  onChange
}: {
  value: string
  onChange: (v: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open])
  useEffect(() => {
    if (open && value.startsWith('r:')) {
      const [a, b] = value.slice(2).split('..')
      setFrom(a ?? '')
      setTo(b ?? '')
    }
  }, [open, value])
  const fmtD = (d: string) => {
    const [y, m, dd] = d.split('-')
    return y && m && dd ? `${m}/${dd}/${y.slice(2)}` : d
  }
  const summary = (() => {
    if (!value) return 'All'
    const parsed = parseDateFilter(value)
    if (parsed) return describeDateFilter(parsed)
    return DATE_PRESETS.find((d) => d.value === value)?.label ?? value
  })()
  const [op, setOp] = useState<DateFilterOp>('between')
  useEffect(() => {
    if (open) setOp(parseDateFilter(value)?.op ?? 'between')
  }, [open, value])
  const applyRange = () => {
    const a = from || to
    if (!a) return
    onChange(formatDateFilter({ op, from: a, to: to || from || a }))
    setOpen(false)
  }
  return (
    <div ref={ref} className='relative w-full'>
      <button
        type='button'
        onClick={(e) => {
          e.stopPropagation()
          setOpen((o) => !o)
        }}
        className={`inline-flex h-6 w-full min-w-[64px] items-center gap-1 rounded border px-1.5 text-[11px] font-normal normal-case tracking-normal ${
          value
            ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-slate-800 dark:text-slate-100'
            : 'border-slate-200 bg-white text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400'
        }`}
      >
        <span className='min-w-0 flex-1 truncate text-left'>{summary}</span>
        {value && (
          <span
            role='button'
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation()
              onChange(null)
            }}
            aria-label='Clear date filter'
            className='text-slate-400 hover:text-slate-600'
          >
            ✕
          </span>
        )}
        <ChevronDown aria-hidden className='h-3 w-3 shrink-0 text-slate-400' />
      </button>
      {open && (
        <div className='nvr-pop-in absolute left-0 top-full z-50 mt-1 w-56 overflow-hidden rounded-lg border border-slate-200 bg-white text-left shadow-lg dark:border-slate-700 dark:bg-slate-900'>
          <div className='p-1'>
            {DATE_PRESETS.map((d) => (
              <button
                key={d.value || 'all'}
                type='button'
                onClick={() => {
                  onChange(d.value || null)
                  setOpen(false)
                }}
                className={`block w-full rounded px-2 py-1 text-left text-[11.5px] font-normal normal-case tracking-normal ${
                  value === d.value || (!value && !d.value)
                    ? 'bg-nvr-cyan/[0.08] font-medium text-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
          <div className='border-t border-slate-100 p-2 dark:border-slate-800'>
            <p className='pb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400'>
              Date or range
            </p>
            <div className='grid grid-cols-3 gap-1 pb-1.5'>
              {DATE_FILTER_OPS.map((o) => (
                <button
                  key={o.op}
                  type='button'
                  data-date-op={o.op}
                  aria-pressed={op === o.op}
                  onClick={() => setOp(o.op)}
                  className={`rounded border px-1 py-0.5 text-[10px] font-normal normal-case leading-tight tracking-normal ${
                    op === o.op
                      ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] font-medium text-slate-800 dark:text-slate-100'
                      : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <div className='flex items-center gap-1'>
              <input
                type='date'
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                aria-label='From date'
                className='h-6 min-w-0 flex-1 rounded border border-slate-200 bg-white px-1 text-[10.5px] font-normal dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
              />
              <span className={`text-[10px] text-slate-400 ${op === 'between' ? '' : 'hidden'}`}>
                –
              </span>
              <input
                type='date'
                value={to}
                onChange={(e) => setTo(e.target.value)}
                aria-label='To date'
                hidden={op !== 'between'}
                className='h-6 min-w-0 flex-1 rounded border border-slate-200 bg-white px-1 text-[10.5px] font-normal dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
              />
            </div>
            <button
              type='button'
              disabled={!from && !to}
              onClick={applyRange}
              className='mt-1.5 h-6 w-full rounded bg-nvr-cyan text-[11px] font-semibold text-white disabled:opacity-40'
            >
              Apply
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function QuickFilterSelect({
  def,
  selected,
  onChange,
  allowedIds,
  scopeDefault,
  narrowBy = []
}: {
  def: QuickFilterDef
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
  allowedIds?: Array<string | number>
  /** True when this chip's selection was seeded from the user's default scopes. */
  scopeDefault?: boolean
  /** The other filters' picks — they cascade into this one's options (Zone → its Regions). */
  narrowBy?: CascadeSelection[]
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const valueField = def.value_field ?? 'id'
  // Deferred like the column filters, but a scope-seeded selection needs its
  // labels immediately — an unlabelled chip would read as a raw id.
  const [armed, setArmed] = useState(false)
  const narrowKey = JSON.stringify(narrowBy.filter((n) => n.values.length > 0))
  const { data: options = [], isLoading } = useQuery({
    // The cascade rides at the END of the key so label lookups by the prefix
    // (the filter sentence) still find every option list.
    queryKey: [
      'cbv-quick-options',
      def.collection,
      valueField,
      def.label_field,
      def.sort ?? '',
      narrowKey,
      selected.map(String).sort().join(',')
    ],
    queryFn: async () => {
      const narrow =
        narrowKey !== '[]'
          ? cascadeFilter(
              def.collection,
              await fetchCascadeRelations(client, qc, def.collection),
              narrowBy
            )
          : null
      const rows = (filter: Record<string, unknown> | null, picker: boolean) =>
        client
          .request<{ data: Array<Record<string, unknown>> }>(
            get(`/items/${def.collection}`, {
              limit: 1000,
              // Records hidden from pickers (a retired zone) are not offered.
              ...(picker ? { picker: '1' } : {}),
              ...(def.sort ? { sort: def.sort } : {}),
              ...(filter ? { filter: JSON.stringify(filter) } : {}),
              fields: [...new Set(['id', valueField, def.label_field])].join(',')
            })
          )
          .then((r) =>
            (r.data ?? [])
              .map((row) => ({
                value: row[valueField] as string | number,
                label: String(row[def.label_field] ?? row[valueField] ?? ''),
                id: row.id as string | number
              }))
              .filter((o) => o.value != null && o.label !== '')
          )
      // Natural order (lib/picker-rank.ts) unless the filter sets its own sort.
      const offered = await rows(narrow, true).then((list) =>
        def.sort ? list : [...list].sort((a, b) => naturalCompare(a.label, b.label))
      )
      // Picks already made stay offered (and labelled) even when the cascade or
      // a picker exclusion would drop them — a saved view or default may hold one.
      const have = new Set(offered.map((o) => String(o.value)))
      const missing = selected.filter((v) => !have.has(String(v)))
      if (missing.length === 0) return offered
      return [...offered, ...(await rows({ [valueField]: { _in: missing } }, false))]
    },
    staleTime: 10 * 60_000,
    enabled: armed || selected.length > 0,
    retry: false
  })
  // Restricted scope values narrow the visible options (server enforces anyway)
  const visible = allowedIds?.length
    ? options.filter((o) => allowedIds.some((id) => String(id) === String(o.id)))
    : options
  // Restricted wins the badge slot — it's the harder constraint; the title
  // still mentions a default seed when both apply.
  const badge = allowedIds?.length
    ? {
        label: 'restricted',
        cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
        title: `Options limited to your restricted ${def.label} scope${scopeDefault ? '; selection seeded from your defaults' : ''}`
      }
    : scopeDefault && selected.length > 0
      ? {
          label: 'your default',
          cls: 'bg-nvr-cyan/[0.12] text-[#0284a8] dark:text-nvr-cyan',
          title: `Pre-selected from your default ${def.label} filter (Profile → Default filters) — adjust freely`
        }
      : null
  return (
    <MultiPick
      label={def.label}
      options={visible}
      selected={selected}
      onChange={onChange}
      loading={isLoading}
      badge={badge}
      onOpenChange={(o) => {
        if (o) setArmed(true)
      }}
    />
  )
}

const NUM_FILTER_OPS = [
  { value: '_eq', label: '=' },
  { value: '_neq', label: '≠' },
  { value: '_gt', label: '>' },
  { value: '_gte', label: '≥' },
  { value: '_lt', label: '<' },
  { value: '_lte', label: '≤' }
]
const DATE_PRESETS = [
  { value: '', label: 'All' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
  { value: 'year', label: 'This year' }
]
// Filter negation (#339): each operator's inverse. Ops without an inverse
// (presets resolved earlier) stay as-is — the NOT chip simply has no effect,
// which is visible rather than silently wrong.
const NEGATED_OPS: Record<string, string> = {
  _eq: '_neq',
  _neq: '_eq',
  _in: '_nin',
  _nin: '_in',
  _contains: '_ncontains',
  _ncontains: '_contains',
  _null: '_nnull',
  _nnull: '_null',
  _gt: '_lte',
  _gte: '_lt',
  _lt: '_gte',
  _lte: '_gt'
}

function dateRangeFor(preset: string): { from: string; to: string } | null {
  const now = new Date()
  const iso = (d: Date) => d.toISOString().slice(0, 10)
  const to = iso(now)
  if (preset === 'today') return { from: to, to }
  if (preset === '7d' || preset === '30d' || preset === '90d') {
    const days = Number(preset.slice(0, -1))
    return { from: iso(new Date(now.getTime() - days * 86_400_000)), to }
  }
  if (preset === 'year') return { from: `${now.getFullYear()}-01-01`, to }
  return null
}

/** A filter chip list compiled to the items route's `conditions` dialect. */
function filtersToConditions(
  filters: ActiveFilter[]
): Array<{ path: string[]; op: string; value: unknown }> {
  const conds: Array<{ path: string[]; op: string; value: unknown }> = []
  for (const f of filters) {
    // "Changed by others" (cbv/changed-by-others.tsx): the server reads the window.
    if (isChangedFilter(f)) {
      conds.push(changedCondition(f))
      continue
    }
    const isDateType =
      f.fieldType === 'date' || f.fieldType === 'datetime' || f.fieldType === 'timestamp'
    if (f.op === '_between') {
      const [a, b] = String(f.value).split('..')
      if (f.not) {
        const branches: Array<{ path: string[]; op: string; value: unknown }> = []
        if (a) branches.push({ path: f.path, op: '_lt', value: a })
        if (b) branches.push({ path: f.path, op: '_gt', value: isDateType ? `${b}T23:59:59` : b })
        if (branches.length) (conds as unknown[]).push({ or: branches })
        continue
      }
      if (a) conds.push({ path: f.path, op: '_gte', value: a })
      if (b) conds.push({ path: f.path, op: '_lte', value: isDateType ? `${b}T23:59:59` : b })
      continue
    }
    if (
      f.path[0]?.startsWith('$has_') ||
      f.path[0] === '$missing_required' ||
      f.path[0] === '$unseen' ||
      isApprovalChangedFilter(f)
    ) {
      // Presence filters (#397/#398): the server reads the VALUE's
      // truthiness, so NOT flips the value rather than the operator.
      conds.push({ path: f.path, op: '_eq', value: !f.not })
      continue
    }
    if (f.op === '_preset') {
      const r = dateRangeFor(String(f.value))
      if (r) {
        if (f.not) {
          ;(conds as unknown[]).push({
            or: [
              { path: f.path, op: '_lt', value: r.from },
              { path: f.path, op: '_gt', value: `${r.to}T23:59:59` }
            ]
          })
        } else {
          conds.push({ path: f.path, op: '_gte', value: r.from })
          conds.push({ path: f.path, op: '_lte', value: `${r.to}T23:59:59` })
        }
      }
      continue
    }
    let op = f.op.includes(':') ? f.op.split(':')[0] : f.op
    let value: unknown = f.op.includes(':') ? f.op.split(':')[1] : f.value || null
    if (f.fieldType === 'boolean' && (value === 'true' || value === 'false'))
      value = value === 'true'
    if (f.not) op = NEGATED_OPS[op] ?? op
    conds.push({ path: f.path, op, value })
  }
  return conds
}

type ColFilterVal =
  | { kind: 'in'; value: Array<string | number> }
  | { kind: 'text'; value: string; path: string[] }
  | { kind: 'num'; op: string; value: string }
  | { kind: 'bool'; value: 'true' | 'false' }
  | { kind: 'date'; value: string }
  | { kind: 'state'; value: string[] }
  | { kind: 'fulfilment'; value: 'none' | 'partial' | 'complete' }
  | { kind: 'integrations'; value: 'danger' | 'warning' | 'positive' | 'none' }
  /** Hours in the current pipeline state, 'min:max' (either side blank). */
  | { kind: 'aging'; value: string }
  /** Open tasks on the record (#1017). */
  | { kind: 'tasks'; value: 'open' | 'overdue' | 'none' }

// ─── FilterBar (admin components/filter-bar.tsx port) ─────────────────────────

interface OpDef {
  label: string
  value: string
}
const OPS_STRING: OpDef[] = [
  { label: 'Contains', value: '_contains' },
  { label: "Doesn't contain", value: '_ncontains' },
  { label: 'Equals', value: '_eq' },
  { label: 'Not equals', value: '_neq' },
  { label: 'Starts with', value: '_starts_with' },
  { label: 'Ends with', value: '_ends_with' },
  { label: 'Is empty', value: '_null' },
  { label: 'Is not empty', value: '_nnull' }
]
const OPS_NUMBER: OpDef[] = [
  { label: 'Equals', value: '_eq' },
  { label: 'Not equals', value: '_neq' },
  { label: 'Less than', value: '_lt' },
  { label: '≤', value: '_lte' },
  { label: 'Greater than', value: '_gt' },
  { label: '≥', value: '_gte' },
  { label: 'Is empty', value: '_null' },
  { label: 'Is not empty', value: '_nnull' }
]
const OPS_DATE: OpDef[] = [
  { label: 'Equals', value: '_eq' },
  { label: 'Before', value: '_lt' },
  { label: 'After', value: '_gt' },
  { label: 'Is empty', value: '_null' },
  { label: 'Is not empty', value: '_nnull' }
]
const OPS_BY_TYPE: Record<string, OpDef[]> = {
  string: OPS_STRING,
  text: OPS_STRING,
  integer: OPS_NUMBER,
  decimal: OPS_NUMBER,
  float: OPS_NUMBER,
  date: OPS_DATE,
  datetime: OPS_DATE,
  timestamp: OPS_DATE,
  boolean: [
    { label: 'Is true', value: '_eq:true' },
    { label: 'Is false', value: '_eq:false' },
    { label: 'Is empty', value: '_null' }
  ],
  uuid: [
    { label: 'Equals', value: '_eq' },
    { label: 'Not equals', value: '_neq' },
    { label: 'Is empty', value: '_null' },
    { label: 'Is not empty', value: '_nnull' }
  ]
}
const getOps = (type: string | null) => OPS_BY_TYPE[type ?? ''] ?? OPS_STRING
const needsNoValue = (op: string) => op === '_null' || op === '_nnull' || op.includes(':')
function opLabel(op: string): string {
  for (const list of Object.values(OPS_BY_TYPE)) {
    const hit = list.find((o) => o.value === op)
    if (hit) return hit.label
  }
  return op
}

function isM2OField(relations: CMSRelation[], collection: string, field: string) {
  return relations.find(
    (r) => r.many_collection === collection && r.many_field === field && r.one_collection
  )
}

function RelatedFieldRows({
  relatedCollection,
  depth,
  path,
  pathLabels,
  filterText,
  includeAliases = false,
  onPick
}: {
  relatedCollection: string
  depth: number
  path: string[]
  pathLabels: string[]
  filterText: string
  /** Also allow drilling through O2M/M2M alias fields (column picker mode). */
  includeAliases?: boolean
  onPick: (path: string[], pathLabels: string[], fieldType: string) => void
}) {
  const client = useNivaroClient()
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', relatedCollection],
    queryFn: () =>
      client
        .request<{ data: CollectionMeta }>(get(`/collections/${relatedCollection}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  if (!meta) {
    return (
      <div className='px-3 py-1.5' style={{ paddingLeft: `${0.5 + depth}rem` }}>
        <span className='inline-block h-3 w-20 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
      </div>
    )
  }
  const allowDeeper = depth < 2
  return (
    <>
      {meta.fields
        .filter((f) => !f.hidden && (!filterText || f.field.includes(filterText)))
        .map((f) => {
          const m2oRel = allowDeeper
            ? isM2OField(meta.relations, relatedCollection, f.field)
            : undefined
          const aliasRel =
            allowDeeper && includeAliases
              ? aliasRelationFor(meta.relations, relatedCollection, f.field)
              : undefined
          const expandTarget = m2oRel?.one_collection ?? null
          const isOpen = expanded.has(f.field)
          return (
            <div key={f.field}>
              <button
                type='button'
                onClick={() => {
                  if (expandTarget || aliasRel) {
                    setExpanded((s) => {
                      const next = new Set(s)
                      if (next.has(f.field)) next.delete(f.field)
                      else next.add(f.field)
                      return next
                    })
                  } else {
                    onPick(
                      [...path, f.field],
                      [...pathLabels, titleCase(f.field)],
                      f.type ?? 'string'
                    )
                  }
                }}
                className='flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[12.5px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                style={{ paddingLeft: `${0.5 + depth}rem` }}
              >
                {expandTarget || aliasRel ? (isOpen ? '▾ ' : '▸ ') : ''}
                {titleCase(f.field)}
                {aliasRel && <span className='text-[10px] text-slate-400'>{aliasRel.kind}</span>}
              </button>
              {expandTarget && isOpen && (
                <RelatedFieldRows
                  relatedCollection={expandTarget}
                  depth={depth + 1}
                  path={[...path, f.field]}
                  pathLabels={[...pathLabels, titleCase(f.field)]}
                  filterText=''
                  includeAliases={includeAliases}
                  onPick={onPick}
                />
              )}
              {aliasRel && isOpen && (
                <AliasChildRows
                  aliasInfo={aliasRel}
                  depth={depth + 1}
                  path={[...path, f.field]}
                  pathLabels={[...pathLabels, titleCase(f.field)]}
                  includeAliases={includeAliases}
                  onPick={onPick}
                />
              )}
            </div>
          )
        })}
    </>
  )
}

/** Drill into an alias (O2M/M2M) field: O2M children come straight from the
 *  child collection; M2M resolves the junction's sibling relation to find the
 *  real target collection first. */
function AliasChildRows({
  aliasInfo,
  depth,
  path,
  pathLabels,
  includeAliases,
  onPick
}: {
  aliasInfo: { kind: 'o2m' | 'm2m'; relation: CMSRelation }
  depth: number
  path: string[]
  pathLabels: string[]
  includeAliases: boolean
  onPick: (path: string[], pathLabels: string[], fieldType: string) => void
}) {
  const client = useNivaroClient()
  const junction = aliasInfo.relation.many_collection ?? ''
  const { data: junctionMeta } = useQuery({
    queryKey: ['cbv-collection-meta', junction],
    queryFn: () =>
      client.request<{ data: CollectionMeta }>(get(`/collections/${junction}`)).then((r) => r.data),
    staleTime: 10 * 60_000,
    enabled: aliasInfo.kind === 'm2m' && !!junction,
    retry: false
  })
  let target: string | null = null
  if (aliasInfo.kind === 'o2m') target = junction || null
  else {
    const sibling = junctionMeta?.relations.find(
      (r) => r.many_collection === junction && r.many_field === aliasInfo.relation.junction_field
    )
    target = sibling?.one_collection ?? null
  }
  if (!target) {
    return (
      <div className='px-3 py-1.5' style={{ paddingLeft: `${0.5 + depth}rem` }}>
        <span className='inline-block h-3 w-20 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
      </div>
    )
  }
  return (
    <RelatedFieldRows
      relatedCollection={target}
      depth={depth}
      path={path}
      pathLabels={pathLabels}
      filterText=''
      includeAliases={includeAliases}
      onPick={onPick}
    />
  )
}

// ─── FilterBar v2 — drillable, searchable, smart value editors ────────────────
//
// Field stage: search-as-you-type across this collection's fields AND
// one-level-nested related fields; relation rows (M2O + O2M/M2M alias) drill
// inline via the chevron, or click the row to filter by related records
// directly (multi-select of the target collection). Value stage adapts to the
// leaf: relation checklist, number/date ops incl. between, boolean one-click,
// date presets. Chips are editable in place. Everything compiles into server
// `conditions` — filters always cover the entire record set.

type PickedLeaf = {
  path: string[]
  pathLabels: string[]
  fieldType: string
  /** Set when the leaf itself is a relation — value stage shows a record
   *  checklist of this collection instead of a text input. */
  relTarget?: string
}

function fieldKindHint(f: CMSField, rel: CMSRelation | undefined, alias: boolean): string {
  if (rel) return 'relation'
  if (alias) return 'list'
  const t = f.type ?? 'string'
  if (t === 'integer' || t === 'decimal' || t === 'float') return 'number'
  if (t === 'datetime' || t === 'timestamp') return 'date'
  return t
}

/** One drill level of the field picker. */
function FieldLevel({
  collection,
  path,
  pathLabels,
  search,
  depth,
  onDrill,
  onPick
}: {
  collection: string
  path: string[]
  pathLabels: string[]
  search: string
  depth: number
  onDrill: (collection: string, path: string[], pathLabels: string[]) => void
  onPick: (leaf: PickedLeaf) => void
}) {
  const client = useNivaroClient()
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', collection],
    queryFn: () =>
      client
        .request<{ data: CollectionMeta }>(get(`/collections/${collection}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  // Pre-load first-level relation targets so search can surface nested fields.
  const relTargets = useMemo(() => {
    if (!meta) return []
    const out = new Set<string>()
    for (const f of meta.fields) {
      if (f.hidden) continue
      const rel = isM2OField(meta.relations, collection, f.field)
      if (rel?.one_collection && !isSystemCol(rel.one_collection)) out.add(rel.one_collection)
      const alias = aliasRelationFor(meta.relations, collection, f.field)
      if (alias) {
        const child = m2mTargetOf(meta.relations, alias) ?? alias.relation.many_collection
        if (child && !isSystemCol(child)) out.add(child)
      }
    }
    return [...out].slice(0, 12)
  }, [meta, collection])
  const relMetaQueries = useQueries({
    queries: relTargets.map((c) => ({
      queryKey: ['cbv-collection-meta', c],
      queryFn: () =>
        client.request<{ data: CollectionMeta }>(get(`/collections/${c}`)).then((r) => r.data),
      staleTime: 10 * 60_000,
      retry: false,
      enabled: !!search
    }))
  })
  const relMetaMapLocal = useMemo(() => {
    const m = new Map<string, CollectionMeta | undefined>()
    relTargets.forEach((c, i) => m.set(c, relMetaQueries[i]?.data))
    return m
  }, [relTargets, relMetaQueries])

  if (!meta)
    return (
      <div className='px-3 py-2'>
        <span className='inline-block h-3 w-24 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
      </div>
    )

  const q = search.trim().toLowerCase()
  const match = (label: string) =>
    !q || label.toLowerCase().includes(q) || label.toLowerCase().replace(/ /g, '_').includes(q)

  type Row = {
    key: string
    label: string
    breadcrumb?: string
    hint: string
    drillTo?: { collection: string; path: string[]; pathLabels: string[] }
    leaf?: PickedLeaf
  }
  const rows: Row[] = []
  for (const f of meta.fields) {
    if (f.hidden) continue
    const label = titleCase(f.field)
    const rel = isM2OField(meta.relations, collection, f.field)
    const alias = aliasRelationFor(meta.relations, collection, f.field)
    const fullPath = [...path, f.field]
    const fullLabels = [...pathLabels, label]
    if (rel?.one_collection && !isSystemCol(rel.one_collection)) {
      if (match(label))
        rows.push({
          key: f.field,
          label,
          hint: 'relation',
          drillTo:
            depth < 2
              ? { collection: rel.one_collection, path: fullPath, pathLabels: fullLabels }
              : undefined,
          leaf: {
            path: fullPath,
            pathLabels: fullLabels,
            fieldType: 'relation',
            relTarget: rel.one_collection
          }
        })
    } else if (alias) {
      // A many-to-many filters and drills on the RELATED collection (Purchase Orders), not
      // its junction: the server reads ['purchase_orders', 'number'] as a field of the PO.
      // The old text leaf compared a typed PO number with the junction's ids and answered
      // 400 VALUE_TYPE_MISMATCH (2026-11-09).
      const child = m2mTargetOf(meta.relations, alias) ?? alias.relation.many_collection
      if (match(label) && child)
        rows.push({
          key: f.field,
          label,
          hint: alias.kind === 'm2m' ? 'list' : 'items',
          drillTo:
            depth < 2 ? { collection: child, path: fullPath, pathLabels: fullLabels } : undefined,
          leaf:
            alias.kind === 'm2m' && m2mTargetOf(meta.relations, alias)
              ? {
                  path: fullPath,
                  pathLabels: fullLabels,
                  fieldType: 'relation',
                  relTarget: m2mTargetOf(meta.relations, alias) as string
                }
              : undefined
        })
    } else if (match(label)) {
      rows.push({
        key: f.field,
        label,
        hint: fieldKindHint(f, undefined, false),
        leaf: { path: fullPath, pathLabels: fullLabels, fieldType: f.type ?? 'string' }
      })
    }
  }
  // Deep search: nested fields of first-level relation targets.
  const nested: Row[] = []
  if (q) {
    for (const f of meta.fields) {
      if (f.hidden) continue
      const rel = isM2OField(meta.relations, collection, f.field)
      if (!rel?.one_collection || isSystemCol(rel.one_collection)) continue
      const childMeta = relMetaMapLocal.get(rel.one_collection)
      if (!childMeta) continue
      const parentLabel = titleCase(f.field)
      for (const cf of childMeta.fields) {
        if (cf.hidden) continue
        // A list on the related record (Vendor › Purchase Orders) is not a text field.
        if (aliasRelationFor(childMeta.relations, rel.one_collection, cf.field)) continue
        const childLabel = titleCase(cf.field)
        if (!match(childLabel)) continue
        const childRel = isM2OField(childMeta.relations, rel.one_collection, cf.field)
        nested.push({
          key: `${f.field}.${cf.field}`,
          label: childLabel,
          breadcrumb: parentLabel,
          hint: fieldKindHint(cf, childRel ?? undefined, false),
          leaf: {
            path: [...path, f.field, cf.field],
            pathLabels: [...pathLabels, parentLabel, childLabel],
            fieldType: childRel?.one_collection ? 'relation' : (cf.type ?? 'string'),
            relTarget: childRel?.one_collection ?? undefined
          }
        })
      }
    }
  }
  const shown = [...rows, ...nested.slice(0, 12)]
  if (shown.length === 0)
    return <p className='px-3 py-2 text-[12px] text-slate-400'>No matching fields</p>
  return (
    <>
      {shown.map((r) => (
        <div
          key={r.key}
          className='group/frow flex w-full items-center gap-1 px-1.5 hover:bg-slate-50 dark:hover:bg-slate-800'
        >
          <button
            type='button'
            onClick={() => {
              if (r.leaf) onPick(r.leaf)
              else if (r.drillTo)
                onDrill(r.drillTo.collection, r.drillTo.path, r.drillTo.pathLabels)
            }}
            className='flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1.5 text-left text-[12.5px] text-slate-700 dark:text-slate-200'
          >
            {r.breadcrumb && <span className='shrink-0 text-slate-400'>{r.breadcrumb} ›</span>}
            <span className='truncate'>{r.label}</span>
            <span className='ml-auto shrink-0 pl-2 text-[10px] text-slate-300 group-hover/frow:text-slate-400'>
              {r.hint}
            </span>
          </button>
          {r.drillTo && (
            <button
              type='button'
              onClick={() => onDrill(r.drillTo!.collection, r.drillTo!.path, r.drillTo!.pathLabels)}
              aria-label={`Drill into ${r.label}`}
              className='shrink-0 rounded px-1.5 py-1 text-[11px] text-slate-300 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700'
            >
              ▸
            </button>
          )}
        </div>
      ))}
    </>
  )
}

/** Inline record checklist for relation-valued filters. */
function RelationValueList({
  target,
  selected,
  labels,
  onToggle
}: {
  target: string
  selected: Array<string | number>
  labels: Record<string, string>
  onToggle: (id: string | number, label: string) => void
}) {
  const client = useNivaroClient()
  const [q, setQ] = useState('')
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', target],
    queryFn: () =>
      client.request<{ data: CollectionMeta }>(get(`/collections/${target}`)).then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  const labelField = labelFieldFor(meta)
  const template = meta?.display_template ?? null
  const { data: options = [], isLoading } = useQuery({
    queryKey: ['cbv-filter-options', target, labelField, template ?? ''],
    queryFn: () => {
      const fields = optionFieldsFor(template, labelField)
      return client
        .request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${target}`, {
            limit: 500,
            sort: labelField,
            picker: '1',
            ...(fields ? { fields } : {})
          })
        )
        .then((r) =>
          (r.data ?? [])
            .map((row) => ({
              value: row.id as string | number,
              label:
                (template ? renderDisplayTemplate(template, row) : '') ||
                String(row[labelField] ?? row.id ?? '')
            }))
            .filter((o) => o.value != null && o.label !== '')
        )
    },
    staleTime: 10 * 60_000,
    enabled: !!meta,
    retry: false
  })
  const selSet = new Set(selected.map(String))
  const shown = q ? options.filter((o) => o.label.toLowerCase().includes(q.toLowerCase())) : options
  return (
    <div className='flex max-h-64 flex-col'>
      <input
        autoFocus
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={`Search ${titleCase(target)}…`}
        className='mx-2 mb-1 h-7 shrink-0 rounded border border-slate-200 bg-slate-50 px-2 text-[12px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
      />
      <div className='min-h-0 flex-1 overflow-y-auto px-1 pb-1'>
        {isLoading ? (
          <p className='px-2 py-1 text-[11px] text-slate-400'>Loading…</p>
        ) : shown.length === 0 ? (
          <p className='px-2 py-1 text-[11px] text-slate-400'>No matches</p>
        ) : (
          shown.slice(0, 300).map((o) => (
            <label
              key={String(o.value)}
              className='flex cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
            >
              <input
                type='checkbox'
                checked={selSet.has(String(o.value))}
                onChange={() => onToggle(o.value, o.label)}
              />
              <span className='truncate'>{o.label}</span>
            </label>
          ))
        )}
      </div>
      {selected.length > 0 && (
        <p className='shrink-0 border-t border-slate-100 px-3 py-1 text-[11px] text-slate-400 dark:border-slate-800'>
          {selected.length} selected ·{' '}
          {selected
            .map((v) => labels[String(v)] ?? v)
            .slice(0, 3)
            .join(', ')}
          {selected.length > 3 ? '…' : ''}
        </p>
      )}
    </div>
  )
}

function filterChipText(f: ActiveFilter): { field: string; op: string; value: string } {
  const field = f.pathLabels.join(' › ')
  if (Array.isArray(f.value)) {
    const labels = f.valueLabels ?? f.value.map(String)
    return {
      field,
      op: 'any of',
      value: labels.length <= 2 ? labels.join(', ') : `${labels[0]} +${labels.length - 1}`
    }
  }
  if (f.op === '_between') {
    const [a, b] = String(f.value).split('..')
    return { field, op: 'between', value: `${a} – ${b}` }
  }
  if (f.op === '_preset') {
    const label = DATE_PRESETS.find((d) => d.value === f.value)?.label ?? String(f.value)
    return { field, op: 'in the', value: `${label} (rolling)` }
  }
  if (
    f.path[0]?.startsWith('$has_') ||
    f.path[0] === '$missing_required' ||
    isApprovalChangedFilter(f)
  ) {
    return { field, op: '', value: '' }
  }
  // A saved view may name its one value in words ("7 days" for 168 hours in the step).
  return {
    field,
    op: opLabel(f.op).toLowerCase(),
    value: f.valueLabels?.length === 1 ? f.valueLabels[0] : String(f.value ?? '')
  }
}

function FilterBar({
  collection,
  meta,
  search,
  onSearch,
  filters,
  onFiltersChange
}: {
  collection: string
  meta: CollectionMeta | undefined
  search: string
  onSearch: (v: string) => void
  filters: ActiveFilter[]
  onFiltersChange: (f: ActiveFilter[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [fieldFilter, setFieldFilter] = useState('')
  const [level, setLevel] = useState<{ collection: string; path: string[]; pathLabels: string[] }>({
    collection,
    path: [],
    pathLabels: []
  })
  const [picked, setPicked] = useState<PickedLeaf | null>(null)
  const [pickedOp, setPickedOp] = useState<string>('_contains')
  const [value, setValue] = useState('')
  const [value2, setValue2] = useState('')
  const [relSel, setRelSel] = useState<Array<string | number>>([])
  const [relLabels, setRelLabels] = useState<Record<string, string>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const reset = () => {
    setFieldFilter('')
    setLevel({ collection, path: [], pathLabels: [] })
    setPicked(null)
    setPickedOp('_contains')
    setValue('')
    setValue2('')
    setRelSel([])
    setRelLabels({})
    setEditingId(null)
  }
  const openFresh = () => {
    reset()
    setOpen(true)
  }
  const commit = (entry: Omit<ActiveFilter, 'id'>) => {
    if (editingId) {
      onFiltersChange(filters.map((f) => (f.id === editingId ? { ...entry, id: editingId } : f)))
    } else {
      onFiltersChange([...filters, { ...entry, id: crypto.randomUUID() }])
    }
    setOpen(false)
    reset()
  }
  const applyScalar = (op: string, val: string) => {
    if (!picked) return
    commit({
      path: picked.path,
      pathLabels: picked.pathLabels,
      fieldType: picked.fieldType,
      op,
      value: val
    })
  }
  const applyRelation = () => {
    if (!picked || relSel.length === 0) return
    commit({
      path: picked.path,
      pathLabels: picked.pathLabels,
      fieldType: 'relation',
      op: '_in',
      value: relSel,
      valueLabels: relSel.map((v) => relLabels[String(v)] ?? String(v)),
      relTarget: picked.relTarget
    })
  }
  const editChip = (f: ActiveFilter) => {
    setOpen(true)
    setFieldFilter('')
    setLevel({ collection, path: [], pathLabels: [] })
    setEditingId(f.id)
    if (Array.isArray(f.value)) {
      // Relation chip: reconstruct the target from the picked path — we stored
      // no target, so reopen as a fresh relation pick isn't possible; fall back
      // to keeping selection editable via labels only.
      setPicked({
        path: f.path,
        pathLabels: f.pathLabels,
        fieldType: 'relation',
        relTarget: f.relTarget
      })
      setRelSel(f.value)
      const labels: Record<string, string> = {}
      f.value.forEach((v, i) => {
        labels[String(v)] = f.valueLabels?.[i] ?? String(v)
      })
      setRelLabels(labels)
    } else {
      setPicked({ path: f.path, pathLabels: f.pathLabels, fieldType: f.fieldType })
      setPickedOp(f.op)
      if (f.op === '_between') {
        const [a, b] = String(f.value).split('..')
        setValue(a ?? '')
        setValue2(b ?? '')
      } else {
        setValue(String(f.value ?? ''))
      }
    }
  }

  const leafKind = (() => {
    if (!picked) return null
    if (picked.relTarget !== undefined) return 'relation'
    const t = picked.fieldType
    if (t === 'integer' || t === 'decimal' || t === 'float') return 'number'
    if (t === 'date' || t === 'datetime' || t === 'timestamp') return 'date'
    if (t === 'boolean') return 'boolean'
    return 'string'
  })()

  const numberOps = NUM_FILTER_OPS
  const stringOps = [
    { value: '_contains', label: 'Contains' },
    { value: '_ncontains', label: "Doesn't contain" },
    { value: '_eq', label: 'Equals' },
    { value: '_neq', label: 'Not equals' },
    { value: '_starts_with', label: 'Starts with' },
    { value: '_ends_with', label: 'Ends with' }
  ]

  return (
    // Min width = search + Add Filter on one line: on a narrow toolbar the bar wraps to a row of
    // its own instead of being squeezed to the search box's width. Search and Add Filter are one
    // non-wrapping pair (Add Filter always right of search; the search box gives way first), the
    // applied chips follow. No basis / responsive width pairs here: hosts load their own CSS after
    // full.css, so a host's plain flex-1 or w-full would win over them.
    <div className='flex min-w-[min(19rem,100%)] flex-1 flex-wrap items-center gap-2'>
      <div className='flex min-w-0 max-w-[24rem] flex-1 items-center gap-2'>
        {/* Search */}
        <div className='relative min-w-0 flex-1'>
          <Search
            aria-hidden
            className='pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400'
          />
          <input
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            placeholder='Search…'
            aria-label={`Search ${collection}`}
            className='h-8 w-full rounded-md border border-slate-200 bg-white pl-8 pr-3 text-[13px] outline-none focus:border-nvr-cyan/50 focus:ring-2 focus:ring-nvr-cyan/30 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
          />
        </div>
        {/* Add filter */}
        <div className='relative shrink-0' ref={rootRef}>
          <button
            type='button'
            onClick={() => (open ? setOpen(false) : openFresh())}
            className='inline-flex h-8 items-center gap-1 whitespace-nowrap rounded-md border border-dashed border-slate-300 px-2.5 text-[12.5px] text-slate-500 hover:border-slate-400 hover:text-slate-700 dark:border-slate-600 dark:text-slate-400'
          >
            + Add Filter
          </button>
          {open && (
            <div className='nvr-pop-in absolute left-0 top-full z-50 mt-1 w-80 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-slate-700 dark:bg-slate-900'>
              {picked == null ? (
                <>
                  {level.path.length > 0 && (
                    <button
                      type='button'
                      onClick={() => setLevel({ collection, path: [], pathLabels: [] })}
                      className='flex w-full items-center gap-1 border-b border-slate-100 px-3 py-2 text-left text-[12px] font-medium text-slate-500 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800'
                    >
                      ‹ {level.pathLabels.join(' › ')}
                    </button>
                  )}
                  <div className='p-2 pb-1'>
                    <input
                      autoFocus
                      value={fieldFilter}
                      onChange={(e) => setFieldFilter(e.target.value)}
                      placeholder='Find field…'
                      className='h-8 w-full rounded-lg border-2 border-nvr-cyan/50 bg-white px-2.5 text-[12.5px] outline-none placeholder:text-slate-400 focus:ring-2 focus:ring-nvr-cyan/20 dark:border-nvr-cyan/40 dark:bg-slate-800 dark:text-slate-100'
                    />
                  </div>
                  <div className='max-h-80 overflow-y-auto py-1'>
                    {level.path.length === 0 && !fieldFilter && (
                      <div className='mb-1 border-b border-slate-100 pb-1 dark:border-slate-800'>
                        {(
                          [
                            ['$has_files', 'Has attachments'],
                            ['$has_comments', 'Has comments'],
                            ['$has_tasks', 'Has open tasks'],
                            ['$has_failed_push', 'Has a failed integration push'],
                            ['$missing_required', 'Missing required fields'],
                            ['$unseen', 'Changed since I last looked']
                          ] as Array<[string, string]>
                        ).map(([pathKey, label]) => (
                          <button
                            key={pathKey}
                            type='button'
                            onClick={() => {
                              onFiltersChange([
                                ...filters.filter((x) => x.path[0] !== pathKey),
                                {
                                  id: `${pathKey}-${Date.now()}`,
                                  path: [pathKey],
                                  pathLabels: [label],
                                  fieldType: 'boolean',
                                  op: '_eq',
                                  value: 'true'
                                }
                              ])
                              setOpen(false)
                            }}
                            className='flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12.5px] text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                          >
                            <span className='text-[#00a5cc] dark:text-nvr-cyan'>◈</span>
                            {label}
                          </button>
                        ))}
                      </div>
                    )}
                    <FieldLevel
                      collection={level.collection}
                      path={level.path}
                      pathLabels={level.pathLabels}
                      search={fieldFilter}
                      depth={level.path.length}
                      onDrill={(c, pth, lbls) => {
                        setLevel({ collection: c, path: pth, pathLabels: lbls })
                        setFieldFilter('')
                      }}
                      onPick={(leaf) => {
                        setPicked(leaf)
                        setPickedOp(
                          leaf.fieldType === 'integer' ||
                            leaf.fieldType === 'decimal' ||
                            leaf.fieldType === 'float'
                            ? '_eq'
                            : '_contains'
                        )
                      }}
                    />
                  </div>
                </>
              ) : (
                <>
                  <button
                    type='button'
                    onClick={() => {
                      setPicked(null)
                      setRelSel([])
                      setValue('')
                      setValue2('')
                    }}
                    className='flex w-full items-center gap-1 border-b border-slate-100 px-3 py-2 text-left text-[12px] font-medium text-slate-500 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800'
                  >
                    ‹ {picked.pathLabels.join(' › ')}
                  </button>

                  {leafKind === 'relation' && picked.relTarget ? (
                    <div className='pt-2'>
                      <RelationValueList
                        target={picked.relTarget}
                        selected={relSel}
                        labels={relLabels}
                        onToggle={(id, label) => {
                          setRelSel((sel) =>
                            sel.map(String).includes(String(id))
                              ? sel.filter((v) => String(v) !== String(id))
                              : [...sel, id]
                          )
                          setRelLabels((l) => ({ ...l, [String(id)]: label }))
                        }}
                      />
                      <div className='border-t border-slate-100 p-2 dark:border-slate-800'>
                        <button
                          type='button'
                          disabled={relSel.length === 0}
                          onClick={applyRelation}
                          className='h-8 w-full rounded-md bg-nvr-cyan text-[13px] font-medium text-white disabled:opacity-40'
                        >
                          Apply{relSel.length > 0 ? ` (${relSel.length})` : ''}
                        </button>
                      </div>
                    </div>
                  ) : leafKind === 'boolean' ? (
                    <div className='flex gap-1.5 p-3'>
                      {[
                        { label: 'Yes', op: '_eq:true' },
                        { label: 'No', op: '_eq:false' },
                        { label: 'Empty', op: '_null' }
                      ].map((b) => (
                        <button
                          key={b.op}
                          type='button'
                          onClick={() =>
                            applyScalar(
                              b.op.includes(':') ? b.op.split(':')[0] : b.op,
                              b.op.includes(':') ? b.op.split(':')[1] : ''
                            )
                          }
                          className='h-8 flex-1 rounded-md border border-slate-200 text-[12.5px] text-slate-600 hover:border-nvr-cyan/40 hover:bg-nvr-cyan/5 dark:border-slate-700 dark:text-slate-300'
                        >
                          {b.label}
                        </button>
                      ))}
                    </div>
                  ) : leafKind === 'date' ? (
                    <div className='space-y-2 p-3'>
                      <div className='flex flex-wrap gap-1'>
                        {DATE_PRESETS.filter((d) => d.value).map((d) => (
                          <button
                            key={d.value}
                            type='button'
                            onClick={() => {
                              // Rolling (#196): the TOKEN is stored, resolved at
                              // query time — a saved view's "last 30 days" keeps
                              // rolling instead of freezing the pick-day range.
                              applyScalar('_preset', d.value)
                            }}
                            className='rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-600 hover:border-nvr-cyan/40 hover:bg-nvr-cyan/5 dark:border-slate-700 dark:text-slate-300'
                          >
                            {d.label}
                          </button>
                        ))}
                      </div>
                      <div className='flex items-center gap-1.5'>
                        <input
                          type='date'
                          value={value}
                          onChange={(e) => setValue(e.target.value)}
                          aria-label='From date'
                          className='h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2 text-[12px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                        />
                        <span className='text-[11px] text-slate-400'>to</span>
                        <input
                          type='date'
                          value={value2}
                          onChange={(e) => setValue2(e.target.value)}
                          aria-label='To date'
                          className='h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2 text-[12px] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                        />
                      </div>
                      <button
                        type='button'
                        disabled={!value && !value2}
                        onClick={() => {
                          if (value && value2) applyScalar('_between', `${value}..${value2}`)
                          else if (value) applyScalar('_gte', value)
                          else if (value2) applyScalar('_lte', value2)
                        }}
                        className='h-8 w-full rounded-md bg-nvr-cyan text-[13px] font-medium text-white disabled:opacity-40'
                      >
                        Apply
                      </button>
                    </div>
                  ) : (
                    <form
                      className='space-y-2 p-3'
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (leafKind === 'number' && pickedOp === '_between') {
                          if (value !== '' && value2 !== '')
                            applyScalar('_between', `${value}..${value2}`)
                        } else if (value.trim()) applyScalar(pickedOp, value.trim())
                      }}
                    >
                      <div className='flex flex-wrap gap-1'>
                        {(leafKind === 'number'
                          ? [...numberOps, { value: '_between', label: 'Between' }]
                          : stringOps
                        ).map((o) => (
                          <button
                            key={o.value}
                            type='button'
                            onClick={() => setPickedOp(o.value)}
                            className={`rounded-md border px-2 py-1 text-[11.5px] ${
                              pickedOp === o.value
                                ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] font-medium text-slate-800 dark:text-slate-100'
                                : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                            }`}
                          >
                            {o.label}
                          </button>
                        ))}
                        <button
                          type='button'
                          onClick={() => applyScalar('_null', '')}
                          className='rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                        >
                          Empty
                        </button>
                        <button
                          type='button'
                          onClick={() => applyScalar('_nnull', '')}
                          className='rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                        >
                          Not empty
                        </button>
                      </div>
                      <div className='flex items-center gap-1.5'>
                        <input
                          autoFocus
                          type={leafKind === 'number' ? 'number' : 'text'}
                          value={value}
                          onChange={(e) => setValue(e.target.value)}
                          placeholder='Value…'
                          className='h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-[13px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                        />
                        {leafKind === 'number' && pickedOp === '_between' && (
                          <>
                            <span className='text-[11px] text-slate-400'>to</span>
                            <input
                              type='number'
                              value={value2}
                              onChange={(e) => setValue2(e.target.value)}
                              placeholder='To…'
                              className='h-8 min-w-0 flex-1 rounded-md border border-slate-200 bg-white px-2.5 text-[13px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                            />
                          </>
                        )}
                      </div>
                      <button
                        type='submit'
                        disabled={
                          pickedOp === '_between' ? value === '' || value2 === '' : !value.trim()
                        }
                        className='h-8 w-full rounded-md bg-nvr-cyan text-[13px] font-medium text-white disabled:opacity-40'
                      >
                        {editingId ? 'Update' : 'Apply'}
                      </button>
                    </form>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Applied chips — click to edit in place ("Changed by others" is a toolbar pill of its
          own, beside the quick filters). */}
      {filters
        .filter((f) => !isChangedFilter(f) && !isApprovalChangedFilter(f))
        .map((f) => {
          const chip = filterChipText(f)
          return (
            <span
              key={f.id}
              className='nvr-pop-in inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-[12px] transition-colors hover:border-nvr-cyan/40 dark:border-slate-700 dark:bg-slate-900'
            >
              <button
                type='button'
                onClick={() =>
                  onFiltersChange(filters.map((x) => (x.id === f.id ? { ...x, not: !x.not } : x)))
                }
                data-tip={f.not ? 'Negated — click to restore' : 'Click to negate (NOT)'}
                className={
                  f.not
                    ? 'rounded bg-amber-100 px-1 text-[10.5px] font-bold text-amber-700 dark:bg-amber-400/15 dark:text-amber-400'
                    : 'rounded px-1 text-[10.5px] font-bold text-slate-300 hover:text-slate-500'
                }
              >
                NOT
              </button>
              <button
                type='button'
                onClick={() => editChip(f)}
                className='inline-flex items-center gap-1.5'
              >
                <span className='text-slate-500'>{chip.field}</span>
                <span className='font-semibold text-slate-700 dark:text-slate-200'>{chip.op}</span>
                {chip.value && (
                  <span className='text-[#00a5cc] dark:text-nvr-cyan'>{chip.value}</span>
                )}
              </button>
              <button
                type='button'
                onClick={() => onFiltersChange(filters.filter((x) => x.id !== f.id))}
                aria-label='Remove filter'
                className='text-slate-400 hover:text-red-500'
              >
                ✕
              </button>
            </span>
          )
        })}
    </div>
  )
}

// ─── Related-column drill (column picker: add dotted display columns) ────────

function RelatedColumnRoot({
  collection,
  meta,
  onPick
}: {
  collection: string
  meta: CollectionMeta
  onPick: (path: string[], pathLabels: string[]) => void
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const pick = (path: string[], pathLabels: string[]) => onPick(path, pathLabels)
  return (
    <div className='max-h-56 overflow-y-auto'>
      {meta.fields
        .filter((f) => !f.hidden)
        .map((f) => {
          const m2o = isM2OField(meta.relations, collection, f.field)
          const alias = aliasRelationFor(meta.relations, collection, f.field)
          if (!m2o?.one_collection && !alias) return null
          const isOpen = expanded.has(f.field)
          return (
            <div key={f.field}>
              <button
                type='button'
                onClick={() =>
                  setExpanded((s) => {
                    const next = new Set(s)
                    if (next.has(f.field)) next.delete(f.field)
                    else next.add(f.field)
                    return next
                  })
                }
                className='flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
              >
                {isOpen ? '▾' : '▸'} {titleCase(f.field)}
                {alias && <span className='text-[10px] text-slate-400'>{alias.kind}</span>}
              </button>
              {isOpen && m2o?.one_collection && (
                <RelatedFieldRows
                  relatedCollection={m2o.one_collection}
                  depth={1}
                  path={[f.field]}
                  pathLabels={[titleCase(f.field)]}
                  filterText=''
                  includeAliases
                  onPick={pick}
                />
              )}
              {isOpen && alias && (
                <AliasChildRows
                  aliasInfo={alias}
                  depth={1}
                  path={[f.field]}
                  pathLabels={[titleCase(f.field)]}
                  includeAliases
                  onPick={pick}
                />
              )}
            </div>
          )
        })}
    </div>
  )
}

// ─── Bulk bar (admin components/bulk-action-bar.tsx port) ─────────────────────

function BulkBar({
  collection,
  selectedIds,
  transitions,
  states = [],
  fields,
  relations,
  registryKeys,
  pointField,
  figures,
  notices,
  onFormOpen,
  onClear,
  onSuccess,
  hostActions
}: {
  collection: string
  selectedIds: Array<string | number>
  /** The host's own selection buttons (CollectionBrowserViewProps.selectionActions). */
  hostActions?: React.ReactNode
  /** rt8 — the count and live sums of the selection (replaces the plain count). */
  figures?: React.ReactNode
  /** rt8 — "open by Beth" / "changed since you picked them", a full-width line in the bar. */
  notices?: React.ReactNode
  /** rt8 — a bulk form (move, delete, message, merge) opened or closed. */
  onFormOpen?: (open: boolean) => void
  /** The column header's "Set <column> on N selected rows…" (2026-11-13). */
  pointField?: { field: string; nonce: number } | null
  transitions: Array<{
    id: string
    label: string
    comment_mode?: string | null
    to_state?: string | null
  }>
  /** Pipeline states, for "Send back to …" labels. */
  states?: Array<{ id: string; label: string; sort?: number | null }>
  fields: CMSField[]
  relations: CMSRelation[]
  /** browser_config.bulk_actions — null = all */
  registryKeys?: string[] | null
  onClear: () => void
  onSuccess: () => void
}) {
  const auth = useItemEditAuth()
  const client = useNivaroClient()
  const qc = useQueryClient()
  const itemNav = useItemNavigation()
  const [mode, setMode] = useState<'actions' | 'transition' | 'message' | 'confirm-delete'>(
    'actions'
  )
  // Merge records (2026-11-14): 2–5 selected records → the merge screen.
  const [mergeOpen, setMergeOpen] = useState(false)
  const mergedRef = useRef(false)
  const mergeAllowed = useMergeAllowed(collection, null, selectedIds.length >= 2)
  const onFormOpenRef = useRef(onFormOpen)
  onFormOpenRef.current = onFormOpen
  useEffect(() => {
    onFormOpenRef.current?.(mode !== 'actions')
  }, [mode])
  useEffect(() => () => onFormOpenRef.current?.(false), [])
  // Built-in operations are registry entries too (Data Model → Settings →
  // Bulk actions): a collection can switch them off or restrict who sees them.
  const builtin = useBuiltinGate([collection], registryKeys)

  // Saved bulk-action recipes (#26) — shared + own, run through the same
  // bulk endpoints as a hand-configured action.
  type Recipe = {
    id: number
    name: string
    action_type: 'update' | 'transition'
    config: { field?: string; value?: string; transition_label?: string } | null
    mine: boolean
  }
  const { data: recipes = [] } = useQuery<Recipe[]>({
    queryKey: ['bulk-recipes', collection],
    queryFn: () =>
      client
        .request<{ data: Recipe[] }>(get('/bulk-recipes', { collection }))
        .then((r) => r.data ?? [])
        .catch(() => []),
    staleTime: 60_000
  })
  // Styled inline naming (never a browser prompt): '☆ Save recipe' stages the
  // config, a name input replaces the row until saved or cancelled.
  const [recipeNaming, setRecipeNaming] = useState<{
    action_type: 'update' | 'transition'
    config: Record<string, unknown>
  } | null>(null)
  const [recipeName, setRecipeName] = useState('')
  const saveRecipe = async () => {
    if (!recipeNaming || !recipeName.trim()) return
    try {
      await client.request(
        post('/bulk-recipes', {
          collection,
          name: recipeName.trim(),
          action_type: recipeNaming.action_type,
          config: recipeNaming.config
        })
      )
      void qc.invalidateQueries({ queryKey: ['bulk-recipes', collection] })
      setNote(`Recipe "${recipeName.trim()}" saved`)
      setRecipeNaming(null)
      setRecipeName('')
      setMode('actions')
    } catch {
      setNote('Failed to save recipe')
    }
  }
  const runRecipe = (r: Recipe) => {
    if (r.action_type === 'update' && r.config?.field) {
      const cfg = r.config
      void run(async (pid) => {
        const res = await client.request<{ updated: number; skipped?: number; refused?: number }>(
          post(`/items/${collection}/bulk-update?progress=${pid}`, {
            ids: selectedIds,
            data: { [String(cfg.field)]: cfg.value ?? '' }
          })
        )
        return `${r.name}: updated ${formatNumber(res.updated)} items${res.skipped ? ` · ${formatNumber(res.skipped)} already there` : ''}${res.refused ? ` · ${formatNumber(res.refused)} locked on their form` : ''}`
      })
    } else if (r.action_type === 'transition' && r.config?.transition_label) {
      const t = transitions.find((x) => x.label === r.config?.transition_label)
      if (!t) {
        setNote(`"${r.config.transition_label}" is not an available transition here`)
        return
      }
      void run(async (pid) => {
        const res = await client.request<{ succeeded: number; failed: number }>(
          post(`/items/${collection}/bulk-transition?progress=${pid}`, {
            ids: selectedIds,
            transition_ids: transitions
              .filter((x) => x.label === r.config?.transition_label)
              .map((x) => x.id)
          })
        )
        return res.failed > 0
          ? `${r.name}: ${formatNumber(res.succeeded)} done, ${formatNumber(res.failed)} failed`
          : `${r.name}: transitioned ${formatNumber(res.succeeded)} items`
      })
    }
  }
  // One choice per transition LABEL: "Send Back" is a transition per from-state, and a bulk run
  // over records in different states needs all of them — each record takes its own (2026-11-09).
  const [transitionId, setTransitionId] = useState('')
  const [transitionNote, setTransitionNote] = useState('')
  // A label can lead to several states (Send Back → Started, Send Back → Level 1): the person
  // picks where they go, and only the transitions into that state are sent.
  const transitionGroups = useMemo(() => {
    const byLabel = new Map<
      string,
      { label: string; ids: string[]; noteRequired: boolean; targets: Map<string, string[]> }
    >()
    for (const t of transitions) {
      const label = t.label?.trim() || 'Move'
      const g = byLabel.get(label) ?? {
        label,
        ids: [] as string[],
        noteRequired: false,
        targets: new Map<string, string[]>()
      }
      g.ids.push(t.id)
      if (t.comment_mode === 'required') g.noteRequired = true
      const to = String(t.to_state ?? '')
      g.targets.set(to, [...(g.targets.get(to) ?? []), t.id])
      byLabel.set(label, g)
    }
    return [...byLabel.values()]
  }, [transitions])
  const chosenGroup = transitionGroups.find((g) => g.label === transitionId) ?? null
  const [transitionTarget, setTransitionTarget] = useState('')
  const stateOf = (id: string) =>
    states.find((st) => String(st.id).toUpperCase() === id.toUpperCase())
  const targetOptions = chosenGroup
    ? [...chosenGroup.targets.keys()]
        .filter(Boolean)
        .sort((a, b) => Number(stateOf(a)?.sort ?? 0) - Number(stateOf(b)?.sort ?? 0))
    : []
  const needsTarget = targetOptions.length > 1
  const chosenIds = !chosenGroup
    ? []
    : !needsTarget
      ? chosenGroup.ids
      : transitionTarget
        ? (chosenGroup.targets.get(transitionTarget) ?? [])
        : []
  // Before running: which of the selected records can make this move, and why the others can't
  // (another step, no such move from where they are, someone editing it, a requirement).
  const previewKey = chosenIds.length ? `${chosenIds.join(',')}|${selectedIds.join(',')}` : ''
  const { data: preview, isFetching: previewing } = useQuery({
    queryKey: ['bulk-transition-preview', collection, previewKey],
    queryFn: () =>
      client.request<{
        succeeded: number
        failed: number
        errors: Array<{ item: string; error: string; label?: string }>
      }>(
        post(`/items/${collection}/bulk-transition?dry_run=1`, {
          ids: selectedIds,
          transition_ids: chosenIds,
          comment: '(preview)'
        })
      ),
    enabled: mode === 'transition' && chosenIds.length > 0,
    staleTime: 15_000,
    retry: false
  })
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  // Each row of the selection shows its own spinner → tick/reason as the server reaches it
  // (#1827): the run is named by an id the server echoes on `bulk:rows` events.
  const run = async (fn: (progress: string) => Promise<string>) => {
    setBusy(true)
    setNote(null)
    const progress = newBulkProgressId()
    startBulkProgress(progress, selectedIds)
    try {
      const msg = await fn(progress)
      setNote(msg)
      onSuccess()
      onClear()
      setMode('actions')
    } catch (e) {
      // What happened and what to do, in one line (lib/error-message.ts).
      setNote(errorSentence(e, 'Bulk action failed'))
    } finally {
      endBulkProgress(progress)
      setBusy(false)
    }
  }
  // #2722: the bar offers the records' form fields; by_form makes the server
  // refuse, per record, a field its form locks for this person or does not show.
  const runFieldUpdate = (f: string, v: unknown) =>
    void run(async (pid) => {
      const res = await client.request<BulkUpdateAnswer>(
        post(`/items/${collection}/bulk-update?progress=${pid}`, {
          ids: selectedIds,
          data: { [f]: v ?? null },
          by_form: true
        })
      )
      // Every record that did not change is counted with why (locks, permissions, links).
      return bulkUpdateOutcome(res)
    })

  return (
    <div
      data-cbv-bulkbar
      className='nvr-slide-up flex shrink-0 flex-wrap items-center gap-3 border-t border-[#16233c] bg-[#0f1e2d] py-2.5 pl-4 pr-16 text-white dark:text-foreground shadow-[0_-2px_12px_rgba(0,0,0,0.25)] dark:border-border dark:bg-card dark:text-foreground dark:shadow-none'
    >
      <button
        type='button'
        onClick={onClear}
        aria-label='Clear selection'
        className='text-slate-400 hover:text-white dark:hover:text-foreground'
      >
        ✕
      </button>
      {figures ?? (
        <span className='text-[13px] font-medium text-nvr-cyan dark:text-nvr-cyan'>
          {selectedIds.length} item{selectedIds.length === 1 ? '' : 's'} selected
        </span>
      )}
      {note && (
        <span className='text-[12px] text-slate-300 dark:text-muted-foreground'>{note}</span>
      )}
      <span className='flex-1' />
      {mode === 'actions' && (
        // Wraps inside the bar instead of pushing the last actions (Delete) off the edge
        // or under the floating corner button (the bar keeps room for it on the right).
        <span className='flex min-w-0 shrink flex-wrap items-center justify-end gap-1.5'>
          {builtin('recipes') &&
            recipes.map((r) => (
              <span key={r.id} className='group/recipe relative inline-flex'>
                <button
                  type='button'
                  disabled={
                    busy ||
                    (r.action_type === 'transition' &&
                      !transitions.some((t) => t.label === r.config?.transition_label))
                  }
                  onClick={() => runRecipe(r)}
                  title={
                    r.action_type === 'update'
                      ? `Set ${r.config?.field} = ${r.config?.value}`
                      : `Transition: ${r.config?.transition_label}`
                  }
                  className='h-8 rounded-md border border-nvr-cyan/[0.33] bg-nvr-cyan/[0.08] px-3 text-[12.5px] font-medium text-[#7fe7ff] hover:bg-nvr-cyan/[0.13] disabled:opacity-40'
                >
                  {r.name}
                </button>
                {r.mine && (
                  <ConfirmButton
                    title={`Delete recipe ${r.name}`}
                    confirmLabel='Delete?'
                    confirmTitle={`Delete the recipe "${r.name}"?`}
                    onConfirm={() => {
                      void client
                        .request(del(`/bulk-recipes/${r.id}`))
                        .then(() =>
                          qc.invalidateQueries({ queryKey: ['bulk-recipes', collection] })
                        )
                    }}
                    className='absolute -right-1.5 -top-1.5 hidden h-4 w-4 items-center justify-center rounded-full bg-slate-600 text-[9px] text-white dark:text-foreground hover:bg-red-600 group-hover/recipe:flex'
                    armedClassName='flex w-auto bg-red-600 px-1.5 font-semibold text-white dark:text-white'
                  >
                    ✕
                  </ConfirmButton>
                )}
              </span>
            ))}
          {selectedIds.length >= 2 && (
            <button
              type='button'
              onClick={() => {
                const r = openInTabs(
                  selectedIds.map((id) => itemNav.urlFor({ collection, itemId: String(id) }))
                )
                if (r.blocked > 0 || r.capped > 0) toast.warning(openInTabsMessage(r))
                else toast.success(openInTabsMessage(r))
              }}
              data-bulk-open-tabs
              title={`Open the selected records in new tabs (up to ${OPEN_IN_TABS_CAP})`}
              className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted'
            >
              Open in tabs
            </button>
          )}
          {builtin('compare') && (
            <BulkCompareButton
              targets={selectedIds.map((id) => ({ collection, id }))}
              fields={fields}
              relations={relations}
              renderValue={(rels, f, v, m) => compareCell(collection, rels, f, v, m)}
              className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted'
            />
          )}
          {builtin('merge') &&
            mergeAllowed.data?.may_merge &&
            selectedIds.length >= 2 &&
            selectedIds.length <= 5 && (
              <button
                type='button'
                onClick={() => setMergeOpen(true)}
                data-tip='Merge these into one record: pick each value, keep one, discard the rest'
                className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted'
                data-bulk-merge
              >
                Merge…
              </button>
            )}
          {hostActions}
          {/* Registry bulk actions (Data Model → Settings → Bulk actions):
              On Hold / Cancel / … — access + guards enforced server-side. */}
          <BulkActionButtons
            targets={selectedIds.map((id) => ({ collection, id }))}
            enabledKeys={registryKeys}
            tone='dark'
            disabled={busy}
            onDone={(r) => {
              setNote(null)
              onSuccess()
              if (r.failed === 0) onClear()
            }}
          />
          {builtin('update-field') && (
            <BulkFieldUpdate
              collection={collection}
              selectedIds={selectedIds}
              disabled={busy}
              onApply={runFieldUpdate}
              pointAt={pointField}
              onSaveRecipe={(f, v) => {
                setRecipeName('')
                setRecipeNaming({ action_type: 'update', config: { field: f, value: v } })
              }}
              className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted disabled:opacity-40'
            />
          )}
          {builtin('transition') && transitions.length > 0 && (
            <button
              type='button'
              onClick={() => setMode('transition')}
              className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted'
            >
              Transition
            </button>
          )}
          {builtin('message') && (
            <button
              type='button'
              onClick={() => setMode('message')}
              className='h-8 rounded-md border border-white/20 dark:border-border px-3 text-[12.5px] font-medium hover:bg-white/10 dark:hover:bg-muted'
            >
              Message…
            </button>
          )}
          {builtin('delete') && (
            <button
              type='button'
              onClick={() => setMode('confirm-delete')}
              className='h-8 rounded-md bg-red-600 px-3 text-[12.5px] font-medium hover:bg-red-700'
            >
              Delete
            </button>
          )}
        </span>
      )}
      {mergeOpen && (
        <MergeRecordsDialog
          collection={collection}
          ids={selectedIds.slice(0, 5)}
          open
          onOpenChange={(o) => {
            if (o) return
            setMergeOpen(false)
            // The selection (and this bar) stays until the dialog closes, so its Done
            // step and Undo stay on screen.
            if (mergedRef.current) {
              mergedRef.current = false
              onSuccess()
              onClear()
            }
          }}
          onMerged={() => {
            mergedRef.current = true
          }}
        />
      )}
      {mode === 'message' && (
        <MessageStakeholdersForm
          collection={collection}
          selectedIds={selectedIds}
          onDone={(msg) => {
            setNote(msg)
            setMode('actions')
          }}
          onCancel={() => setMode('actions')}
        />
      )}
      {mode === 'transition' && (
        <form
          className='flex items-center gap-1.5'
          onSubmit={(e) => {
            e.preventDefault()
            if (!chosenGroup || chosenIds.length === 0) return
            if (chosenGroup.noteRequired && !transitionNote.trim()) return
            const note = transitionNote.trim()
            void run(async (pid) => {
              const res = await client.request<{
                succeeded: number
                failed: number
                errors?: Array<{ item: string; error: string; label?: string }>
              }>(
                post(`/items/${collection}/bulk-transition?progress=${pid}`, {
                  ids: selectedIds,
                  transition_ids: chosenIds,
                  ...(note ? { comment: note } : {})
                })
              )
              setTransitionNote('')
              return res.failed > 0
                ? `${chosenGroup.label}: ${formatNumber(res.succeeded)} done, ${formatNumber(res.failed)} not moved — ${(
                    res.errors ?? []
                  )
                    .slice(0, 3)
                    .map((e) => `${e.label ?? `#${e.item}`}: ${e.error}`)
                    .join('; ')}`
                : `${chosenGroup.label}: ${formatNumber(res.succeeded)} done`
            })
          }}
        >
          <SimpleSelect
            value={transitionId}
            onChange={(v) => {
              setTransitionId(v)
              setTransitionTarget('')
            }}
            options={[
              { value: '', label: 'Choose transition…' },
              ...transitionGroups.map((g) => ({ value: g.label, label: g.label }))
            ]}
            ariaLabel='Choose transition'
            className='h-8 w-auto rounded-md border-white/20 bg-[#16233c] px-2 text-[12.5px] text-white dark:text-foreground focus:ring-0 dark:border-border dark:bg-background dark:text-foreground'
          />
          {chosenGroup && needsTarget && (
            <SimpleSelect
              value={transitionTarget}
              onChange={setTransitionTarget}
              options={[
                { value: '', label: `${chosenGroup.label} to…` },
                ...targetOptions.map((id) => ({
                  value: id,
                  label: stateOf(id)?.label ?? 'another step'
                }))
              ]}
              ariaLabel={`${chosenGroup.label} to which step`}
              className='h-8 w-auto rounded-md border-white/20 bg-[#16233c] px-2 text-[12.5px] text-white dark:text-foreground focus:ring-0 dark:border-border dark:bg-background dark:text-foreground'
            />
          )}
          {chosenGroup && (
            <input
              value={transitionNote}
              onChange={(e) => setTransitionNote(e.target.value)}
              placeholder={
                chosenGroup.noteRequired
                  ? 'Note for every record (required)'
                  : 'Note for every record (optional)'
              }
              aria-label='Note for every selected record'
              maxLength={2000}
              className='h-8 w-64 rounded-md border border-white/20 bg-[#16233c] px-2 text-[12.5px] text-white placeholder:text-slate-400 focus:outline-none dark:border-border dark:bg-background dark:text-foreground'
            />
          )}
          <button
            type='submit'
            disabled={
              busy ||
              !chosenGroup ||
              chosenIds.length === 0 ||
              (preview != null && preview.succeeded === 0) ||
              (chosenGroup.noteRequired && !transitionNote.trim())
            }
            className='h-8 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-[#0f1e2d] disabled:opacity-50'
          >
            {preview && !previewing ? `Run (${preview.succeeded})` : 'Run'}
          </button>
          {chosenIds.length > 0 && (
            <span
              role='status'
              className='max-w-[420px] text-[12px] text-slate-300 dark:text-muted-foreground'
              data-bulk-transition-preview
            >
              {previewing || !preview ? (
                'Checking the selected records…'
              ) : preview.failed === 0 ? (
                `All ${preview.succeeded} can move.`
              ) : (
                <>
                  <span className='font-medium text-amber-300 dark:text-amber-400'>
                    {preview.succeeded} of {preview.succeeded + preview.failed} can move.{' '}
                    {formatNumber(preview.failed)} can’t:
                  </span>{' '}
                  {preview.errors
                    .slice(0, 4)
                    .map((e) => `${e.label ?? `#${e.item}`} — ${e.error}`)
                    .join('; ')}
                  {preview.errors.length > 4 ? `; and ${preview.errors.length - 4} more` : ''}
                </>
              )}
            </span>
          )}
          <button
            type='button'
            disabled={!transitionId}
            onClick={() => {
              const t = chosenGroup
              if (!t) return
              setRecipeName('')
              setRecipeNaming({ action_type: 'transition', config: { transition_label: t.label } })
            }}
            title='Save this transition as a reusable recipe'
            className='h-8 rounded-md border border-white/20 dark:border-border px-2.5 text-[12.5px] text-slate-300 dark:text-muted-foreground hover:bg-white/10 dark:hover:bg-muted disabled:opacity-40'
          >
            ☆ Save recipe
          </button>
          <button
            type='button'
            onClick={() => setMode('actions')}
            className='h-8 px-2 text-[12.5px] text-slate-300 dark:text-muted-foreground hover:text-white dark:hover:text-foreground'
          >
            Cancel
          </button>
        </form>
      )}
      {recipeNaming && (
        <form
          className='flex items-center gap-1.5'
          onSubmit={(e) => {
            e.preventDefault()
            void saveRecipe()
          }}
        >
          <span className='text-[12px] text-slate-300 dark:text-muted-foreground'>
            Recipe name:
          </span>
          <input
            // biome-ignore lint/a11y/noAutofocus: single purpose inline form
            autoFocus
            value={recipeName}
            onChange={(e) => setRecipeName(e.target.value)}
            placeholder='e.g. Close out — duplicate'
            className='h-8 w-56 rounded-md border border-white/20 dark:border-border bg-white/10 dark:bg-background px-2 text-[12.5px] text-white dark:text-foreground placeholder:text-slate-400 dark:placeholder:text-muted-foreground'
          />
          <button
            type='submit'
            disabled={!recipeName.trim()}
            className='h-8 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-[#0f1e2d] disabled:opacity-50'
          >
            Save
          </button>
          <button
            type='button'
            onClick={() => setRecipeNaming(null)}
            className='h-8 px-2 text-[12.5px] text-slate-300 dark:text-muted-foreground hover:text-white dark:hover:text-foreground'
          >
            Cancel
          </button>
        </form>
      )}
      {mode === 'confirm-delete' && (
        <span className='flex items-center gap-2'>
          <span className='text-[12.5px] text-slate-300 dark:text-muted-foreground'>
            Delete {formatNumber(selectedIds.length)} item{selectedIds.length === 1 ? '' : 's'}?
            Deleted records move to Trash for 30 days.
          </span>
          <button
            type='button'
            disabled={busy}
            onClick={() =>
              void run(async (pid) => {
                const res = await client.request<{ deleted: number }>(
                  post(`/items/${collection}/bulk-delete?progress=${pid}`, { ids: selectedIds })
                )
                return `Deleted ${formatNumber(res.deleted)} items`
              })
            }
            className='h-8 rounded-md bg-red-600 px-3 text-[12.5px] font-medium hover:bg-red-700 disabled:opacity-50'
          >
            {busy ? 'Deleting…' : 'Delete'}
          </button>
          <button
            type='button'
            onClick={() => setMode('actions')}
            className='h-8 px-2 text-[12.5px] text-slate-300 dark:text-muted-foreground hover:text-white dark:hover:text-foreground'
          >
            Cancel
          </button>
        </span>
      )}
      {notices}
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

/** #3229 — loading-row shape of each synthetic column. */
const CBV_KIND_SHAPE: Partial<Record<string, CellShape>> = {
  state: 'badge',
  entered: 'date',
  aging: 'short',
  owners: 'avatar',
  actions: 'bool',
  formula: 'number',
  fulfilment: 'badge',
  integrations: 'badge',
  tasks: 'short',
  addendums: 'short',
  in_step: 'short'
}

/** Rows changed since the person last opened the active view: a pale accent tint over the card
 *  (opaque, so pinned cells inherit it), a step under the hover wash. */
const VIEW_CHANGED_ROW_CLASS =
  'bg-[color:color-mix(in_srgb,hsl(var(--card))_97%,rgb(var(--nvr-cyan-rgb)))] dark:bg-[color:color-mix(in_srgb,hsl(var(--card))_94%,rgb(var(--nvr-cyan-rgb)))]'

/** The leading mark for such a row (the unseen dot's slot; a hollow ring, quieter than it). */
function ViewChangedMark() {
  const tip = 'Changed by someone else since you last opened this view'
  return (
    <span
      data-cbv-view-changed=''
      data-tip={tip}
      role='img'
      aria-label={tip}
      className='inline-flex h-4 w-4 shrink-0 cursor-default items-center justify-center'
    >
      <span className='h-[7px] w-[7px] rounded-full border-[1.5px] border-nvr-cyan' />
    </span>
  )
}

/** How often a live collection re-reads quietly in case a write was never announced. */
const CBV_SAFETY_MS = 2 * 60_000

/** True when a quiet re-read of the list cannot disturb the person: tab visible, nothing
 *  selected, no field focused in the table, pointer not over it. Exported for tests. */
export function cbvQuietNow(selectedCount: number): boolean {
  if (typeof document === 'undefined') return false
  if (document.visibilityState === 'hidden' || selectedCount > 0) return false
  const scroller = document.querySelector('[data-cbv-scroll]')
  if (!scroller) return true
  if (scroller.matches(':hover')) return false
  const active = document.activeElement
  if (active && scroller.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName || ''))
    return false
  return true
}

/** C4: the per-page reads that derive from the visible rows' columns (relation-path / alias
 *  values and the at-risk tint) — re-read when a live patch changed rows on screen. `which`
 *  narrows to one of them. */
export function isCbvDerivedQuery(
  collection: string,
  key: readonly unknown[],
  which?: 'cbv-resolved' | 'cbv-risk'
): boolean {
  const head = key[0]
  if (which ? head !== which : head !== 'cbv-resolved' && head !== 'cbv-risk') return false
  return key[1] === collection
}

/** C4: every field the active at-risk rules read — condition fields and `{{field}}`
 *  references in their values (the server's referencedFields). Exported for tests. */
export function cbvRiskInputs(rules: ReadonlyArray<unknown>): Set<string> {
  return new Set(
    rules.flatMap((r) =>
      atRiskReferencedFields(
        (r as { conditions?: Array<{ field?: unknown; value?: unknown }> }).conditions
      )
    )
  )
}

/** C4: which derived reads a live write can move — the resolved paths only when it named a
 *  field one of them starts from (the link), the at-risk tint only when it named a field a
 *  rule reads. An event naming no fields may have moved anything. Exported for tests. */
export function cbvDerivedTouched(
  changedFields: readonly string[] | undefined | null,
  inputs: { resolved: ReadonlySet<string>; risk: ReadonlySet<string> }
): { resolved: boolean; risk: boolean } {
  if (!changedFields || changedFields.length === 0)
    return { resolved: inputs.resolved.size > 0, risk: inputs.risk.size > 0 }
  const named = changedFields.filter((f) => !f.startsWith('$'))
  return {
    resolved: named.some((f) => inputs.resolved.has(f)),
    risk: named.some((f) => inputs.risk.has(f))
  }
}

/**
 * Takes the plain `$state` include picks (`_in` / `_eq`) out of a condition list and answers
 * their step keys, or null when there were none. With "Being amended" on they are asked of
 * the addendum's own pipeline instead of the record's.
 */
type StateCond = { path?: unknown; op?: unknown; value?: unknown; or?: unknown }

/**
 * Each plain `$state` include pick (`_in` / `_eq`) becomes "the record is in one of these
 * steps OR it has an open addendum in one of them", in place. Excludes and nested paths stay.
 */
export function widenStatePicksToAddenda(conds: StateCond[]): void {
  for (let i = 0; i < conds.length; i++) {
    const c = conds[i]
    if (!Array.isArray(c?.path) || c.path.length !== 1 || c.path[0] !== '$state') continue
    if (c.op !== '_in' && c.op !== '_eq') continue
    const raw = Array.isArray(c.value) ? c.value : [c.value]
    const keys = [...new Set(raw.filter((v) => v != null && v !== '').map(String))]
    if (keys.length === 0) continue
    conds[i] = {
      or: [
        { path: ['$state'], op: '_in', value: keys },
        { path: ['$addendums'], op: '_eq', value: { status: 'active', state: keys } }
      ]
    }
  }
}

export function takeStatePicks(conds: StateCond[]): string[] | null {
  const keys: string[] = []
  let took = false
  for (let i = conds.length - 1; i >= 0; i--) {
    const c = conds[i]
    if (!Array.isArray(c?.path) || c.path.length !== 1 || c.path[0] !== '$state') continue
    if (c.op !== '_in' && c.op !== '_eq') continue
    const vals = Array.isArray(c.value) ? c.value : [c.value]
    for (const v of vals) if (v != null && v !== '') keys.push(String(v))
    conds.splice(i, 1)
    took = true
  }
  return took ? [...new Set(keys)] : null
}

export function CollectionBrowserView({
  collection,
  quickFilters = [],
  initialColumns,
  initialSort,
  pageSize = 25,
  initialSearch = '',
  initialFilters,
  initialConditions,
  onOpenItem,
  initialAiPrompt,
  extraViews,
  showCreate = true,
  toolbarActions,
  selectionActions,
  rowMenuActions,
  viewersInHeader = false,
  className
}: CollectionBrowserViewProps) {
  const client = useNivaroClient()
  const watchList = useWatchActions()
  const qc = useQueryClient()
  const { open: openTarget, urlFor } = useItemNavigation()

  // #3233 — a shared list link (`?lv=`) opens the view exactly as the sender saw it:
  // it replaces the host's deep-link seeds, the default view and the scope-default
  // quick filters. Only view settings ride it — the reader's own access applies.
  const [sharedLink] = useState<CbvLinkState | null>(() =>
    sanitizeCbvLinkState(readListLinkFromLocation(`cbv:${collection}`))
  )
  const [sharedSplit] = useState(() =>
    sharedLink ? splitRiskFilter((sharedLink.f ?? []) as unknown as ActiveFilter[]) : null
  )
  // Back from a record lands on the page the person left (army 8 b14) — remembered per
  // history entry (lib/list-page-memory.ts); a shared link states its own page.
  const [restoredPage] = useState(() =>
    sharedLink ? null : rememberedListPage(`cbv:${collection}`)
  )
  const [page, setPage] = useState(sharedLink?.p ?? restoredPage ?? 1)
  // Back to the list keeps your place (realtime #16, lib/list-return.ts): what changed while
  // the list was away decides whether its cached rows stay as they are (nothing changed),
  // only the changed rows are re-read, or the page is read once more under the kept rows.
  const [awayPeek] = useState(() => peekListAway(`cbv:${collection}`))
  const [holdCache, setHoldCache] = useState(() => planListReturn(awayPeek) !== 'fresh')
  // Army 9 b14: the async scope seed (Funding Year / Zone defaults) changes the conditions
  // right after mount, and that automatic reset to page 1 deleted the remembered page.
  // Until the first settled page has loaded, a reset to 1 goes back to the restored page.
  const restorePendingRef = useRef<number | null>(restoredPage)
  useEffect(() => {
    const keep = pageWhileSettling(restorePendingRef.current, page)
    if (keep !== page) {
      setPage(keep)
      return
    }
    rememberListPage(`cbv:${collection}`, page)
  }, [collection, page])
  // #2447 — cursors that reach the next pages of the current list (forgotten on any change).
  const cursorBookRef = useRef(createCursorBook())
  const [search, setSearch] = useState(sharedLink ? (sharedLink.q ?? '') : initialSearch)
  const appliedSearch = useDebounced(search.trim(), 350)
  const [filters, setFilters] = useState<ActiveFilter[]>(
    sharedSplit ? sharedSplit.filters : (initialFilters ?? [])
  )
  const [sort, setSort] = useState<string>(sharedLink ? (sharedLink.s ?? '') : (initialSort ?? ''))
  const [displayColumns, setDisplayColumns] = useState<string[] | null>(initialColumns ?? null)
  const [columnLabels, setColumnLabels] = useState<Record<string, string>>({})
  // #644 formula columns: `__f:<n>` key → expression.
  const [columnFormulas, setColumnFormulas] = useState<Record<string, string>>({})
  const [renamingCol, setRenamingCol] = useState<string | null>(null)
  const [columnFormats, setColumnFormats] = useState<Record<string, ColumnFormatConfig>>({})
  // Totals row (2026-11-13): per column, the figure the footer shows. What shows = the open
  // view's totals with the person's OWN choices laid over them (2026-11-14): the choices are
  // remembered per list in this browser and never replaced by a view's; a saved view gets
  // what is on screen.
  const [viewAggs, setViewAggs] = useState<Record<string, TotalFn>>({})
  const [totalOverrides, setTotalOverrides] = useState<TotalOverrides>(() =>
    loadTotalOverrides(collection)
  )
  const columnAggs = useMemo(
    () => shownTotals(viewAggs, totalOverrides),
    [viewAggs, totalOverrides]
  )
  // Stored when the person changes them, never from an effect (an effect after a collection
  // switch would write the old list's choices under the new list's name).
  const updateTotalOverrides = (change: (o: TotalOverrides) => TotalOverrides) =>
    setTotalOverrides((o) => {
      const next = change(o)
      rememberTotalOverrides(collection, next)
      return next
    })
  const setColumnTotal = (key: string, fn: TotalFn | null) =>
    updateTotalOverrides((o) => setOverride(o, key, fn))
  // Column widths (#131): drag the header's right edge; persisted per view.
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({})
  const [columnTints, setColumnTints] = useState<Record<string, TintRule[]>>({})
  const [formattingCol, setFormattingCol] = useState<string | null>(null)
  const [presetOpen, setPresetOpen] = useState(false)
  const dragIdxRef = useRef<number | null>(null)
  const [quickSel, setQuickSel] = useState<Record<string, Array<string | number>>>(
    () => sharedLink?.qf ?? {}
  )
  const [appliedQuick, setAppliedQuick] = useState<Record<string, Array<string | number>>>(
    () => sharedLink?.qf ?? {}
  )
  // Deep-link context (dashboard tiles etc.) — ANDed into every fetch until
  // the user clears the chip; separate from user-built filters on purpose.
  const [linkConds, setLinkConds] = useState(
    sharedLink ? (sharedLink.lc ?? []) : (initialConditions ?? [])
  )
  // User Scopes: seed quick filters from the user's DEFAULTS once (skipped for
  // keys the user/view already set); RESTRICTED values narrow facet options.
  const { scopes: myScopes, ready: scopesReady } = useMyScopes()
  // Items query waits behind this gate so the first fetch already carries the
  // seeded default filters (no unfiltered flash-load + refetch).
  const [scopeGateOpen, setScopeGateOpen] = useState(false)
  // Which quick-filter keys got their selection from default scopes — drives
  // the chip's "default" badge so the seeding is visible, not silent.
  const [scopeSeededKeys, setScopeSeededKeys] = useState<ReadonlySet<string>>(new Set())
  const [colFilters, setColFilters] = useState<Record<string, ColFilterVal>>(
    () => (sharedLink?.cf ?? {}) as unknown as Record<string, ColFilterVal>
  )
  // The whole drill stack lives in the host's overlay history when one is
  // provided, so the browser's Back button steps down a level instead of
  // abandoning the browser behind the sheet. Without a host adapter this is
  // plain state and behaves exactly as it did. Named apart from the per-cell
  // `drill` (a resolved column target) further down, which it would shadow.
  const recordDrill = useOverlayState<DrilldownTarget[]>('drill.browser')
  const drillStack = recordDrill.value
  const [auditId, setAuditId] = useState<string | null>(null)
  const [colsOpen, setColsOpen] = useState(false)
  // Row density — shared by every table surface; follows the person between tabs and
  // devices (lib/table-density.ts, rt4 #19).
  const [density, setDensity] = useTableDensity()
  const toggleDensity = () => setDensity(density === 'compact' ? 'comfortable' : 'compact')
  // Group rows under collapsible section headers by one column's value.
  // Per-collection preference; grouping fetches up to 500 rows in one page so
  // sections cover the (filtered) set rather than one page of it.
  const [groupBy, setGroupBy] = useState<string | null>(() => {
    if (sharedLink) return sharedLink.g ?? null
    try {
      return localStorage.getItem(`nvr_cbv_group_${collection}`) || null
    } catch {
      return null
    }
  })
  const [groupOpen, setGroupOpen] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const pickGroupBy = (k: string | null) => {
    setGroupBy(k)
    setCollapsedGroups(new Set())
    setGroupOpen(false)
    setPage(1)
    try {
      if (k) localStorage.setItem(`nvr_cbv_group_${collection}`, k)
      else localStorage.removeItem(`nvr_cbv_group_${collection}`)
    } catch {
      /* private mode */
    }
  }
  // Ask the table — natural language → the server's /ai/query filter DSL,
  // rendered as a one-off overlay result set (same posture as the admin
  // classic browser's AI mode). Clearing the chip returns to the live query.
  const [aiOpen, setAiOpen] = useState(false)
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiResult, setAiResult] = useState<{
    rows: Array<Record<string, unknown>>
    interpreted: string
    total: number
  } | null>(null)
  const aiAsk = useMutation({
    mutationFn: (prompt: string) =>
      client.request<{
        data: Array<Record<string, unknown>>
        total: number
        interpreted: string
      }>(post('/ai/query', { collection, prompt, limit: 200 })),
    onSuccess: (res) => {
      setAiResult({
        rows: res.data ?? [],
        interpreted: res.interpreted ?? '',
        total: res.total ?? res.data?.length ?? 0
      })
      setSelectedIds([])
      setPage(1)
    },
    onError: (err) => {
      const status = (err as { status?: number }).status
      const msg = (err as { response?: { error?: string } }).response?.error
      if (status === 503) {
        toast.error('AI is not configured — add an Anthropic API key in Settings.')
      } else {
        toast.error(msg ?? 'Could not answer that question')
      }
    }
  })
  const clearAi = () => {
    setAiResult(null)
    setAiPrompt('')
  }
  // One-shot hand-off (command palette → `?ai=`): ask once, show the answer.
  const aiHandoffRan = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: run once per mount
  useEffect(() => {
    if (!initialAiPrompt || aiHandoffRan.current) return
    aiHandoffRan.current = true
    setAiOpen(true)
    setAiPrompt(initialAiPrompt)
    aiAsk.mutate(initialAiPrompt)
  }, [initialAiPrompt])
  // Right-click a cell → filter to / exclude / group by. Exclusions live in
  // their own list because MSSQL's _neq/_ncontains drop NULL rows — each one
  // compiles to an OR with _null so "everything except X" keeps blanks.
  const [cellMenu, setCellMenu] = useState<{
    x: number
    y: number
    key: string
    row: Record<string, unknown>
    cellText: string
  } | null>(null)
  const [cellExcludes, setCellExcludes] = useState<
    Array<{
      id: string
      path: string[]
      op: '_neq' | '_ncontains'
      value: unknown
      label: string
      field: string
    }>
  >(() => (sharedLink?.ex ?? []) as never)
  useEffect(() => {
    if (!cellMenu) return
    const close = () => setCellMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', close)
    }
  }, [cellMenu])
  const [selectedIds, setSelectedIds] = useState<Array<string | number>>([])
  useBulkProgressFeed()
  const [activeViewId, setActiveViewId] = useState<number | null>(null)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [exporting, setExporting] = useState(false)
  const [copiedTable, setCopiedTable] = useState(false)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const tableScrollRef = useRef<HTMLDivElement>(null)
  // The <tbody> re-keys on every refresh: a live update that removes another row must not
  // throw a keyboard user off the row checkbox they were on.
  useKeepRowCheckboxFocus(tableScrollRef)
  // The "No records match" panel sits in a cell as wide as every column; pinned to the
  // visible width it centres on screen like the queue's empty state (DataTable does the same).
  const [emptyViewport, setEmptyViewport] = useState<number | null>(null)
  const tableScroller = tableScrollRef.current
  useEffect(() => {
    if (!tableScroller) return
    const measure = () => setEmptyViewport(tableScroller.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(tableScroller)
    return () => ro.disconnect()
  }, [tableScroller])
  // A shared link IS the view: the collection / role default view never lands over it.
  // Same for a deep link's context (army 8 b16): a dashboard count opens the records it
  // counted, not those records further narrowed by a saved default view.
  // rt6 #19 — `?ids=` (an import batch, a catalog notice's "See which") is a deep link too.
  const deepLinked =
    !sharedLink && ((initialConditions?.length ?? 0) > 0 || (initialFilters?.length ?? 0) > 0)
  const defaultAppliedRef = useRef(!!sharedLink || deepLinked)
  const { isAdmin } = useItemEditAuth()

  // Reset ONLY when the collection actually changes. A plain [collection]
  // effect also fires on mount (twice under StrictMode), and that wiped the
  // deep-link initialConditions before the first fetch; a boolean "first run"
  // ref is not enough because StrictMode's second invoke sails past it.
  const prevCollectionRef = useRef(collection)
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset
  useEffect(() => {
    if (prevCollectionRef.current === collection) return
    prevCollectionRef.current = collection
    setPage(1)
    setSearch(initialSearch)
    setFilters([])
    setSort(initialSort ?? '')
    setDisplayColumns(initialColumns ?? null)
    setColumnLabels({})
    setColumnFormulas({})
    setColumnFormats({})
    setViewAggs({})
    setTotalOverrides(loadTotalOverrides(collection))
    setSelectedIds([])
    setActiveViewId(null)
    setQuickSel({})
    setAppliedQuick({})
    setColFilters({})
    setLinkConds([])
    // A sheet left open would be showing a record from the old collection.
    // Closing it is now an unwind of every level, not a single clear.
    if (drillStack?.length) recordDrill.back(drillStack.length)
    setAuditId(null)
    defaultAppliedRef.current = false
  }, [collection])

  // ── Collection metadata (fields + relations + display info) ───────────────
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', collection],
    queryFn: () =>
      client
        .request<{ data: CollectionMeta }>(get(`/collections/${collection}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  // A schema / layout push for this collection (or naming none) re-reads its columns, labels,
  // browser settings and row actions; the 10-minute cache kept them stale (2026-11-19).
  useConfigUpdateRefresh([collection], [['cbv-collection-meta', collection]])
  const nonHidden = useMemo(() => (meta?.fields ?? []).filter((f) => !f.hidden), [meta])
  // Per-collection browser settings (nivaro_collections.browser_config) —
  // editable via PATCH /collections/:collection {browser_config: {...}}.
  const bc = meta?.browser_config ?? {}
  // #7 — fulfilment column + filter when the collection declares the fields.
  const bcFulfilment =
    bc.fulfilment?.shipped_field && bc.fulfilment?.requested_field ? bc.fulfilment : null
  // Default sort (#395): one-shot seed once meta lands, only when nothing
  // else has claimed the sort (view application and user clicks both win).
  const defaultSortSeededRef = useRef(!!sharedLink)
  useEffect(() => {
    if (defaultSortSeededRef.current || !meta) return
    defaultSortSeededRef.current = true
    if (!initialSort && !sort && bc.default_sort) setSort(bc.default_sort)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta])
  const enableCheckboxes = bc.checkbox_selection !== false
  const enableActions = bc.show_actions !== false
  // Selecting rows is an explicit mode (Rob 2026-10-26). Off: no checkboxes
  // (the column keeps each row's live marks). On: checkboxes, select-all and
  // the bulk bar, and each row's own Actions menu is disabled so a one-row
  // action never runs beside a selection. Leaving it clears the selection.
  const [bulkMode, setBulkMode] = useState(false)
  const toggleBulkMode = () => {
    if (bulkMode) setSelectedIds([])
    setBulkMode(!bulkMode)
  }
  // A column header's "Set <column> on N selected rows…" opens the bulk bar's
  // Update field on that column (2026-11-13); a new nonce opens it again.
  const [pointField, setPointField] = useState<{ field: string; nonce: number } | null>(null)
  // A bar that mounts again for a new selection must not reopen an old request.
  useEffect(() => {
    if (selectedIds.length === 0) setPointField(null)
  }, [selectedIds.length])
  const headerBuiltin = useBuiltinGate(collection ? [collection] : [], bc.bulk_actions ?? null)
  const bulkSetUnavailable = !enableCheckboxes
    ? 'This list has no row selection.'
    : !headerBuiltin('update-field')
      ? 'Bulk update is switched off for this list.'
      : !bulkMode
        ? 'Turn on Select, then tick the rows to change.'
        : null
  const canCreate = showCreate && bc.allow_create !== false
  // Collection setting (browser_config.create_label): "New request" instead of "New item".
  const createLabel =
    (typeof bc.create_label === 'string' && bc.create_label.trim().slice(0, 40)) || 'New item'
  // Layout choices for the New-item button (slug-opt-in, same rules as the
  // classic admin browser) — plain button when none exist.
  const newItemLayouts = useNewItemLayouts(canCreate && !meta?.singleton ? collection : null)
  const [newItemMenuOpen, setNewItemMenuOpen] = useState(false)
  // Quick picker (layout.quick_picker): "+ New item" walks the dependency
  // tree in a dialog first, then opens the form prefilled.
  const [quickPick, setQuickPick] = useState<{ slug: string | null } | null>(null)
  const { steps: defaultQuickSteps } = useQuickPickerSteps(
    canCreate && !meta?.singleton ? collection : null,
    null
  )
  // Row click opens the form directly; the row's "Quick pick" affordance
  // (shown when the layout configures steps) walks the dependency chain first.
  const startNew = (slug: string | null) => {
    if (slug) openTarget({ collection, itemId: 'new', layoutSlug: slug })
    else openRow('new')
  }
  // #705 — "New from document…": upload, start the extraction, open the new
  // form on the proposal id (the form polls and shows the review dialog).
  const autofillCfg = useDocumentAutofillConfig(canCreate && !meta?.singleton ? collection : null)
  const autofillApi = useApiFetchConfig()
  const autofillInputRef = useRef<HTMLInputElement | null>(null)
  const [autofillSlug, setAutofillSlug] = useState<string | null>(null)
  const [autofillBusy, setAutofillBusy] = useState(false)
  const newFromDocument = (slug: string | null) => {
    setAutofillSlug(slug)
    autofillInputRef.current?.click()
  }
  const onAutofillFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (!files.length) return
    setAutofillBusy(true)
    try {
      const id = await startDocumentExtraction(autofillApi, files, collection)
      openTarget({ collection, itemId: 'new', layoutSlug: autofillSlug, query: { autofill: id } })
    } catch (err) {
      toastError(err, 'The document could not be read', { action: 'New from document' })
    } finally {
      setAutofillBusy(false)
    }
  }
  const stepsFor = (l: { quick_picker?: string[] | null } | null | undefined): string[] =>
    Array.isArray(l?.quick_picker) ? l.quick_picker.filter((x) => typeof x === 'string') : []
  const newItemMenuRef = useRef<HTMLDivElement | null>(null)
  const newItemBtnRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (!newItemMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (!newItemMenuRef.current?.contains(e.target as Node)) setNewItemMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [newItemMenuOpen])
  const effPageSize = sharedLink?.ps
    ? sharedLink.ps
    : bc.page_size && bc.page_size > 0
      ? Math.min(bc.page_size, 200)
      : pageSize
  const effQuickFilters = quickFilters.length > 0 ? quickFilters : (bc.quick_filters ?? [])
  // A person's default-scope picks for these filters (Profile → Default filters).
  const scopeSeedFor = async (defs: QuickFilterDef[]) => {
    const seedSel: Record<string, Array<string | number>> = {}
    if (!myScopes) return seedSel
    for (const qf of defs) {
      const dim = matchScopeDimension(myScopes, { key: qf.key, collection: qf.collection })
      if (!dim) continue
      const ids = effectiveScopeSeedIds(myScopes, dim.name)
      if (ids.length === 0) continue
      const vals = await translateScopeValues(client as never, dim, ids, qf.value_field).catch(
        () => [] as Array<string | number>
      )
      if (vals.length > 0) seedSel[qf.key] = vals
    }
    return seedSel
  }
  // Administrators edit the bar in place. Only a bar that comes from the
  // collection's config: a host's quickFilters prop wins over it, so an edit
  // there would never show.
  const canEditQuick = isAdmin && quickFilters.length === 0
  const quickEditBtnRef = useRef<HTMLButtonElement | null>(null)
  const quickEdit = useQuickFilterEditing({
    collection,
    filters: effQuickFilters,
    onApplied: (next, prev) => {
      // Picks of a removed filter, or of one that now reaches another field,
      // go; renames and moves keep them. A new filter that matches one of the
      // person's default scopes gets its default pick, as on a fresh load.
      const snap = { sel: quickSel, applied: appliedQuick, seeded: scopeSeededKeys }
      setQuickSel((sel) => pruneQuickSelection(sel, prev, next))
      setAppliedQuick((sel) => pruneQuickSelection(sel, prev, next))
      setScopeSeededKeys((keys) => {
        const kept = pruneQuickSelection(
          Object.fromEntries([...keys].map((k) => [k, [] as never[]])),
          prev,
          next
        )
        return new Set(Object.keys(kept))
      })
      setPage(1)
      const added = next.filter((f) => !prev.some((p) => p.key === f.key))
      if (added.length > 0 && !sharedLink && !deepLinked)
        void scopeSeedFor(added).then((seed) => {
          if (Object.keys(seed).length === 0) return
          const merge = (sel: Record<string, Array<string | number>>) => {
            const out = { ...sel }
            for (const [k, v] of Object.entries(seed)) if (!(out[k]?.length ?? 0)) out[k] = v
            return out
          }
          setQuickSel(merge)
          setAppliedQuick(merge)
          setScopeSeededKeys((keys) => new Set([...keys, ...Object.keys(seed)]))
        })
      window.setTimeout(() => quickEditBtnRef.current?.focus(), 0)
      return () => {
        setQuickSel(snap.sel)
        setAppliedQuick(snap.applied)
        setScopeSeededKeys(snap.seeded)
      }
    }
  })

  useEffect(() => {
    if (scopeGateOpen) return
    if (!scopesReady) return
    // quick-filter defs may come from browser_config — wait for meta unless the
    // host passed static quickFilters
    if (quickFilters.length === 0 && !meta) return
    const scopes = myScopes
    const hasSeedMaterial =
      Object.values(scopes?.defaults ?? {}).some((v) => v.length > 0) ||
      Object.values(scopes?.restricted ?? {}).some((v) => v.length > 0)
    // A shared link states its quick filters exactly — no scope defaults on top. A deep
    // link's context neither (its count was taken without them); RESTRICTED scopes still
    // apply server-side.
    if (!scopes || effQuickFilters.length === 0 || !hasSeedMaterial || sharedLink || deepLinked) {
      setScopeGateOpen(true)
      return
    }
    void (async () => {
      const seedSel = await scopeSeedFor(effQuickFilters)
      if (Object.keys(seedSel).length > 0) {
        const merge = (prev: Record<string, Array<string | number>>) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(seedSel)) {
            if (!((next[k]?.length ?? 0) > 0)) next[k] = v
          }
          return next
        }
        setQuickSel(merge)
        setAppliedQuick(merge)
        setScopeSeededKeys(new Set(Object.keys(seedSel)))
      }
      // batched with the seed setters — first items fetch is already filtered
      setScopeGateOpen(true)
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeGateOpen, scopesReady, myScopes, meta, effQuickFilters])

  const restrictedIdsFor = (qf: QuickFilterDef): Array<string | number> | undefined => {
    const dim = matchScopeDimension(myScopes, { key: qf.key, collection: qf.collection })
    const ids = dim ? (myScopes?.restricted[dim.name] ?? []) : []
    return ids.length > 0 ? ids : undefined
  }
  const fieldByName = useMemo(() => new Map(nonHidden.map((f) => [f.field, f])), [nonHidden])
  const relations = meta?.relations ?? []

  // ── #3224 Edit in the list (browser_config.inline_edit; off by default) ───
  // A commit is the record form's PATCH through the items service, so the
  // server judges every rule; this only decides which cells offer an editor.
  const inlineCfg = useMemo(() => normalizeInlineEdit(bc.inline_edit), [bc.inline_edit])
  const { data: inlinePerms } = useQuery<MyPermissions>({
    queryKey: ['my-permissions'],
    queryFn: () =>
      client.request<{ data: MyPermissions }>(get('/security/my/permissions')).then((r) => r.data),
    enabled: inlineCfg.enabled && !isAdmin,
    staleTime: 5 * 60_000
  })
  const inlineMayUpdate = isAdmin || roleMayUpdate(inlinePerms, collection)
  const inlineFieldMeta = useMemo(
    () => new Map(((meta?.fields ?? []) as unknown as InlineFieldMeta[]).map((f) => [f.field, f])),
    [meta]
  )
  const inlineEdit = useInlineEdit()
  const inlineKindOf = (key: string) =>
    // Ask-the-table answers are a one-off overlay, not the list's own rows.
    aiResult
      ? null
      : inlineEditFor({
          config: inlineCfg,
          key,
          field: inlineFieldMeta.get(key),
          collection,
          relations,
          mayUpdate: inlineMayUpdate
        })
  const commitInlineCell = (
    row: Record<string, unknown>,
    key: string,
    kind: NonNullable<ReturnType<typeof inlineKindOf>>,
    value: unknown,
    dir: 0 | 1 | -1
  ) => {
    const id = row.id as string | number
    const nextKey =
      dir === 0
        ? null
        : nextInlineKey(
            effectiveColumns.filter((k) => !!inlineKindOf(k)),
            key,
            dir
          )
    inlineEdit.commit({
      cellKey: `${String(id)}|${key}`,
      collection,
      id,
      field: key,
      kind,
      before: row[key],
      value,
      next: nextKey ? `${String(id)}|${nextKey}` : null,
      optimistic: () => {
        const snaps = qc.getQueriesData({ queryKey: ['cbv-items', collection] })
        qc.setQueriesData({ queryKey: ['cbv-items', collection] }, (old: unknown) => {
          const page = old as { data?: Array<Record<string, unknown>> } | undefined
          if (!page?.data) return old
          return {
            ...page,
            data: page.data.map((r) => (String(r.id) === String(id) ? { ...r, [key]: value } : r))
          }
        })
        return () => {
          for (const [k, d] of snaps) qc.setQueryData(k, d)
        }
      },
      // Rollups, computed columns and the row's position may follow the change.
      onSaved: () => void qc.invalidateQueries({ queryKey: ['cbv-items', collection] })
    })
  }
  const wrapInline = (
    row: Record<string, unknown>,
    key: string,
    lockedByOther: boolean,
    node: React.ReactNode
  ): React.ReactNode => {
    const kind = lockedByOther ? null : inlineKindOf(key)
    if (!kind) return node
    const f = inlineFieldMeta.get(key)
    return (
      <InlineEditCell
        controller={inlineEdit}
        cellKey={`${String(row.id)}|${key}`}
        kind={kind}
        value={row[key]}
        label={columnLabel(key)}
        choices={f ? inlineChoices(f) : undefined}
        target={kind === 'm2o' ? inlineM2oTarget(relations, collection, key) : null}
        collection={collection}
        itemId={row.id as string | number}
        field={key}
        onCommit={(v, dir) => commitInlineCell(row, key, kind, v, dir)}
      >
        {node}
      </InlineEditCell>
    )
  }
  const effectiveColumns = useMemo(() => {
    const wanted = displayColumns ?? nonHidden.slice(0, 7).map((f) => f.field)
    // Dotted keys are related-value columns resolved server-side; plain keys
    // must exist on the collection.
    return wanted.filter(
      (k) =>
        k.includes('.') ||
        fieldByName.has(k) ||
        k === IN_STEP_COLUMN ||
        (k.startsWith('__f:') && !!columnFormulas[k])
    )
  }, [displayColumns, nonHidden, fieldByName, columnFormulas])

  // ── Column pinning ─────────────────────────────────────────────────────────
  // Per-column pin (left/right/none), incl. the synthetic State / Owners /
  // Actions columns ('__state__' / '__owners__' / '__actions__'). null =
  // untouched → historic default of the first visible column pinned left.
  // Persisted in saved-view column entries as `pin` (synthetic keys ride as
  // {key, pin}-only entries — applyView drops them from displayColumns).
  const [columnPins, setColumnPins] = useState<Record<string, 'left' | 'right'> | null>(null)
  const effectivePins = useMemo<Record<string, 'left' | 'right'>>(
    () => columnPins ?? (effectiveColumns[0] ? { [effectiveColumns[0]]: 'left' } : {}),
    [columnPins, effectiveColumns]
  )
  // Below md the table pins only the record's identifier (the first column), whatever the
  // view says: pinned State / Owners / Actions blocks filled a 390 px phone and no row said
  // which record it was. The saved pins are untouched and come back on a wider screen.
  const compactPins = useBelowMd()
  const layoutPins = useMemo<Record<string, 'left' | 'right'>>(
    () =>
      compactPins ? (effectiveColumns[0] ? { [effectiveColumns[0]]: 'left' } : {}) : effectivePins,
    [compactPins, effectiveColumns, effectivePins]
  )
  // On a desktop the pins also fit the table's visible width (lib/table-pins.ts fitPins):
  // filled in below once the columns are known; until then the view's pins.
  let fittedPins: Record<string, 'left' | 'right'> = layoutPins
  const rightKeepRank = (k: string) =>
    k === '__actions__' ? 3 : k === '__state__' ? 2 : k === '__owners__' ? 0 : 1
  /** Where a column sits in the table now (layout); the view's own pin is `effectivePins`. */
  const pinOf = (k: string): 'left' | 'right' | undefined => fittedPins[k]
  const cyclePin = (k: string) => {
    const next = { ...effectivePins }
    const cur = next[k]
    if (!cur) next[k] = 'left'
    else if (cur === 'left') next[k] = 'right'
    else delete next[k]
    setColumnPins(next)
  }

  /** Header label: user rename → dotted breadcrumb → title-cased field. */
  const columnLabel = (key: string) =>
    columnLabels[key] ??
    (key === IN_STEP_COLUMN
      ? 'In step'
      : key.startsWith('__f:')
        ? (columnFormulas[key] ?? 'Formula')
        : key.includes('.')
          ? key.split('.').map(titleCase).join(' › ')
          : key === 'id'
            ? 'ID'
            : titleCase(key))

  // #644 — a formula column's value for one row. Plain tokens read the row;
  // dotted ones read the bulk resolve-paths answer. Numeric-looking strings
  // (decimals arrive as "1107.4400") count as numbers.
  const formulaRef = (row: Record<string, unknown>, ref: string): unknown => {
    const v = ref.includes('.')
      ? resolvedData?.rows?.[String(row.id)]?.[ref]?.value
      : (row as Record<string, unknown>)[ref]
    return typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v
  }
  const formulaValue = (row: Record<string, unknown>, key: string): number | null => {
    const f = columnFormulas[key]
    return f ? evaluateNumeric(f, (ref) => formulaRef(row, ref)) : null
  }
  const formulaTip = (row: Record<string, unknown>, key: string): string | undefined => {
    const f = columnFormulas[key]
    if (!f) return undefined
    return f.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, ref: string) => {
      const v = formulaRef(row, ref)
      return v == null || v === '' ? '—' : String(v)
    })
  }

  // ── Alias (O2M/M2M) + dotted related columns → bulk resolve-paths ─────────
  const aliasInfos = useMemo(
    () =>
      effectiveColumns
        .filter((k) => !k.includes('.'))
        .map((k) => ({ field: k, info: aliasRelationFor(relations, collection, k) }))
        .filter(
          (x): x is { field: string; info: NonNullable<ReturnType<typeof aliasRelationFor>> } =>
            !!x.info
        ),
    [effectiveColumns, fieldByName, relations, collection]
  )
  // Metas needed to derive each alias target's label field: the O2M child
  // collection directly, plus junction metas (to find the M2M sibling).
  const neededMetaCols = useMemo(
    () => [
      ...new Set(aliasInfos.map((a) => a.info.relation.many_collection ?? '').filter(Boolean))
    ],
    [aliasInfos]
  )
  const neededMetaQueries = useQueries({
    queries: neededMetaCols.map((c) => ({
      queryKey: ['cbv-collection-meta', c],
      queryFn: () =>
        client.request<{ data: CollectionMeta }>(get(`/collections/${c}`)).then((r) => r.data),
      staleTime: 10 * 60_000,
      retry: false
    }))
  })
  const metaMap = useMemo(() => {
    const m = new Map<string, CollectionMeta | undefined>()
    neededMetaCols.forEach((c, i) => m.set(c, neededMetaQueries[i]?.data))
    return m
  }, [neededMetaCols, neededMetaQueries])
  const m2mTargetCols = useMemo(
    () => [
      ...new Set(
        aliasInfos
          .filter((a) => a.info.kind === 'm2m')
          .map((a) => {
            const junction = a.info.relation.many_collection ?? ''
            const jm = metaMap.get(junction)
            const sibling = jm?.relations.find(
              (r) =>
                r.many_collection === junction && r.many_field === a.info.relation.junction_field
            )
            return sibling?.one_collection ?? ''
          })
          .filter(Boolean)
      )
    ],
    [aliasInfos, metaMap]
  )
  const targetMetaQueries = useQueries({
    queries: m2mTargetCols.map((c) => ({
      queryKey: ['cbv-collection-meta', c],
      queryFn: () =>
        client.request<{ data: CollectionMeta }>(get(`/collections/${c}`)).then((r) => r.data),
      staleTime: 10 * 60_000,
      retry: false
    }))
  })
  const targetMetaMap = useMemo(() => {
    const m = new Map<string, CollectionMeta | undefined>()
    m2mTargetCols.forEach((c, i) => m.set(c, targetMetaQueries[i]?.data))
    return m
  }, [m2mTargetCols, targetMetaQueries])
  /** alias field → dotted resolve path (`regions.short_name`). */
  const aliasPathByField = useMemo(() => {
    const out: Record<string, string> = {}
    for (const a of aliasInfos) {
      const junction = a.info.relation.many_collection ?? ''
      if (a.info.kind === 'o2m') {
        out[a.field] = `${a.field}.${labelFieldFor(metaMap.get(junction))}`
      } else {
        const jm = metaMap.get(junction)
        const sibling = jm?.relations.find(
          (r) => r.many_collection === junction && r.many_field === a.info.relation.junction_field
        )
        const target = sibling?.one_collection ?? ''
        out[a.field] = `${a.field}.${labelFieldFor(target ? targetMetaMap.get(target) : undefined)}`
      }
    }
    return out
  }, [aliasInfos, metaMap, targetMetaMap])
  /** alias field → filter target: M2M = related collection (id dropdown),
   *  O2M = text filter routed through the alias label path. */
  const aliasTargetByField = useMemo(() => {
    const out: Record<string, { kind: 'm2m'; target: string } | { kind: 'o2m' }> = {}
    for (const a of aliasInfos) {
      if (a.info.kind === 'o2m') {
        out[a.field] = { kind: 'o2m' }
      } else {
        const junction = a.info.relation.many_collection ?? ''
        const jm = metaMap.get(junction)
        const sibling = jm?.relations.find(
          (r) => r.many_collection === junction && r.many_field === a.info.relation.junction_field
        )
        if (sibling?.one_collection) out[a.field] = { kind: 'm2m', target: sibling.one_collection }
      }
    }
    return out
  }, [aliasInfos, metaMap])

  // ── Rows (admin dialect: search + conditions + total) ─────────────────────
  const debouncedColFilters = useDebounced(colFilters, 350)
  // Session-only toggle (not part of saved views): show only records being amended.
  const [addendumsOnly, setAddendumsOnly] = useState(sharedLink?.a === true)
  // #743 — hierarchy parent scope + alternate views (tree / host views).
  const [hierarchyParentId, setHierarchyParentId] = useState<string | number | null>(null)
  const hierarchy = useHierarchyScope(collection, hierarchyParentId)
  const [altView, setAltView] = useState<string | null>(null)
  const { data: treeConfig } = useTreeConfig(collection)
  // Highlight-rule pills ("On hold", "Sent back"): the same nivaro_at_risk_rules
  // rows that tint rows also FILTER the list through the `$at_risk` condition
  // (OR across picked rules). Session-only, like the addendums pill.
  const [riskFilter, setRiskFilter] = useState<number[]>(() => sharedSplit?.riskIds ?? [])
  const conditionsParam = useMemo(() => {
    const conds = filtersToConditions(filters)
    for (const qf of effQuickFilters) {
      const vals = appliedQuick[qf.key] ?? []
      if (vals.length === 0) continue
      if (qf.or_paths?.length) {
        ;(conds as unknown[]).push({
          or: qf.or_paths.map((p) => ({ path: p, op: '_in', value: vals }))
        })
      } else {
        conds.push({ path: qf.path, op: '_in', value: vals })
      }
    }
    for (const [key, f] of Object.entries(debouncedColFilters)) {
      if (!f) continue
      if (f.kind === 'in' && f.value.length) conds.push({ path: [key], op: '_in', value: f.value })
      else if (f.kind === 'state' && f.value.length)
        conds.push({ path: ['$state'], op: '_in', value: f.value })
      else if (f.kind === 'fulfilment' && bcFulfilment) {
        // #7 — none: nothing shipped; partial: shipped but remaining > 0;
        // complete: shipped and nothing remaining (needs remaining_field —
        // a column-vs-column compare has no filter op).
        const sf = bcFulfilment.shipped_field
        const rf = bcFulfilment.remaining_field ?? null
        if (f.value === 'none')
          (conds as unknown[]).push({
            or: [
              { path: [sf], op: '_null', value: true },
              { path: [sf], op: '_lte', value: 0 }
            ]
          })
        else if (f.value === 'partial') {
          conds.push({ path: [sf], op: '_gt', value: 0 })
          if (rf) conds.push({ path: [rf], op: '_gt', value: 0 })
        } else if (f.value === 'complete') {
          conds.push({ path: [sf], op: '_gt', value: 0 })
          if (rf) conds.push({ path: [rf], op: '_lte', value: 0 })
        }
      } else if (f.kind === 'integrations')
        conds.push({ path: ['$integrations'], op: '_eq', value: f.value })
      else if (f.kind === 'tasks')
        conds.push({
          path: ['$has_tasks'],
          op: '_eq',
          value: f.value === 'none' ? false : f.value === 'overdue' ? 'overdue' : true
        })
      else if (f.kind === 'aging' && f.value.replace(':', '') !== '') {
        const [min, max] = f.value.split(':')
        conds.push({ path: ['$aging'], op: '_between', value: `${min ?? ''}..${max ?? ''}` })
      } else if (f.kind === 'text' && f.value.trim())
        conds.push({ path: f.path, op: '_contains', value: f.value.trim() })
      else if (f.kind === 'num' && f.value !== '' && !Number.isNaN(Number(f.value)))
        conds.push({ path: [key], op: f.op, value: Number(f.value) })
      else if (f.kind === 'bool') conds.push({ path: [key], op: '_eq', value: f.value === 'true' })
      else if (f.kind === 'date' && f.value) {
        const parsed = parseDateFilter(f.value)
        const bounds = parsed ? dateFilterBounds(parsed) : null
        const r = bounds ?? dateRangeFor(f.value)
        if (r) {
          // An open-ended operator (before / after) pushes one bound only.
          if (r.from) conds.push({ path: [key], op: '_gte', value: r.from })
          if (r.to) conds.push({ path: [key], op: '_lte', value: `${r.to}T23:59:59` })
        }
      }
    }
    for (const c of linkConds) conds.push({ path: c.path, op: c.op, value: c.value })
    for (const ex of cellExcludes) {
      // OR with _null: MSSQL's != / NOT LIKE silently drop NULL rows, and an
      // exclusion must keep records that have no value at all.
      ;(conds as unknown[]).push({
        or: [
          { path: ex.path, op: ex.op, value: ex.value },
          { path: ex.path, op: '_null', value: true }
        ]
      })
    }
    // Records being amended: an addendum still in flight (draft/submitted/review). The
    // addendum runs its own pipeline while the record stays put (an amended EFP workflow is
    // Completed), so with this on a state pick means the ADDENDUM's step: "being amended,
    // waiting on Level 1 approval" (services/virtual-filters.ts applyAddendumsFilter).
    if (addendumsOnly) {
      const addendumSteps = takeStatePicks(conds)
      conds.push({
        path: ['$addendums'],
        op: '_eq',
        value: addendumSteps ? { status: 'active', state: addendumSteps } : 'active'
      })
    } else if (meta?.addendums_enabled) {
      // Without the switch a step pick means "waiting on this step": the record's own step OR
      // an open addendum's (an approver filtering on Level 1 wants both, Rob 2026-11-25).
      widenStatePicksToAddenda(conds as unknown as StateCond[])
    }
    if (hierarchy.condition) conds.push(hierarchy.condition)
    if (riskFilter.length === 1) conds.push({ path: ['$at_risk'], op: '_eq', value: riskFilter[0] })
    else if (riskFilter.length > 1)
      (conds as unknown[]).push({
        or: riskFilter.map((id) => ({ path: ['$at_risk'], op: '_eq', value: id }))
      })
    return conds.length > 0 ? JSON.stringify(conds) : undefined
  }, [
    filters,
    effQuickFilters,
    appliedQuick,
    debouncedColFilters,
    linkConds,
    cellExcludes,
    addendumsOnly,
    meta?.addendums_enabled,
    hierarchy.condition,
    riskFilter
  ])
  // Any filter change resets to page 1 (the query key already refetches).
  // Map display mode (#19): available when the collection carries lat/long
  // columns; the map consumes the SAME compiled conditions as the table.
  const geo = useMemo(() => {
    const names = (meta?.fields ?? []).map((f) => f.field)
    const latField = names.find((n) => /^(latitude|lat)$/i.test(n)) ?? null
    const lngField = names.find((n) => /^(longitude|lng|long|lon)$/i.test(n)) ?? null
    if (!latField || !lngField) return null
    const labelField =
      names.find((n) => ['name', 'title', 'label', 'short_name'].includes(n.toLowerCase())) ?? null
    return { latField, lngField, labelField }
  }, [meta])
  const [mapMode, setMapMode] = useState(false)
  const [accessRequested, setAccessRequested] = useState(false)

  const prevCondRef = useRef(conditionsParam)
  useEffect(() => {
    if (prevCondRef.current !== conditionsParam) {
      prevCondRef.current = conditionsParam
      // Judged NOW, not when the update lands (army 10): Back within the cache window has
      // the rows at once, so the default view's conditions change in the same commit that
      // closes the restore window below, and a plain setPage(1) then landed on page 1.
      setPage(pageWhileSettling(restorePendingRef.current, 1))
    }
  }, [conditionsParam])

  const itemsPageKey = (p: number) => [
    'cbv-items',
    collection,
    appliedSearch,
    sort,
    groupBy ? 'grouped' : p,
    groupBy ? 500 : effPageSize,
    conditionsParam
  ]
  const fetchItemsPage = async (p: number) => {
    type Page = {
      data: Array<Record<string, unknown>>
      total: number
      total_approx?: boolean
      total_timed_out?: boolean
      next_cursor?: string | null
    }
    const base = {
      limit: groupBy ? 500 : effPageSize,
      ...(appliedSearch ? { search: appliedSearch } : {}),
      ...(conditionsParam ? { conditions: conditionsParam } : {}),
      // #2443 — the total may be a few seconds old (shown as "about"); rows are always fresh.
      count: 'approx'
    }
    const byNumber = (n: number) =>
      client.request<Page>(
        get(`/items/${collection}`, { ...base, page: n, ...(sort ? { sort } : {}) })
      )
    if (groupBy) return byNumber(1)
    // #2447 — forward pages walk by cursor (page 200 costs what page 1 does).
    const bookKey = JSON.stringify([collection, appliedSearch, sort, effPageSize, conditionsParam])
    const book = cursorBookRef.current
    const ask = pageRequest(book, bookKey, p, sort)
    if (ask.after === undefined && ask.sort === sort) return byNumber(p)
    try {
      const res = await client.request<Page>(
        get(`/items/${collection}`, {
          ...base,
          ...(ask.after !== undefined ? { after: ask.after } : { page: p }),
          ...(ask.sort ? { sort: ask.sort } : {})
        })
      )
      if (ask.after !== undefined) noteNextCursor(book, bookKey, p, res.next_cursor)
      return res
    } catch (err) {
      if (!isCursorRefusal(err)) throw err
      stopCursors(book, bookKey)
      return byNumber(p)
    }
  }
  const {
    data: itemsRes,
    isLoading,
    isFetching,
    isPlaceholderData,
    dataUpdatedAt,
    refetch,
    error
  } = useQuery({
    queryKey: itemsPageKey(page),
    queryFn: () => fetchItemsPage(page),
    enabled: !!collection && scopeGateOpen,
    placeholderData: (prev) => prev,
    // A list someone comes back to within the away window shows its cached page at once
    // (realtime #16): kept as long as the away log can vouch for it (see the return effect).
    gcTime: 20 * 60_000,
    ...(holdCache ? { staleTime: Number.POSITIVE_INFINITY } : {}),
    // #2490 — a collection whose live record events are off polls instead (visible tabs only).
    refetchInterval: bc.live_events === 'off' ? 30_000 : false,
    retry: false
  })
  // rt4 #11: the list answered 403 and now reads (an access request granted while it stayed
  // open — access:changed refetched it): the rows appear with one quiet line saying so.
  const listAccessRegained = useAccessRegained(
    (error as { status?: number } | null)?.status === 403 && !isFilterRefusal(error),
    !!itemsRes && !error,
    collection
  )
  // Live collections keep a slow, quiet safety read for writes nothing announces (a procedure
  // or a script that wrote set-based). It never runs while the person has rows selected, a field
  // focused in the table, or the pointer over it, so rows never move under them; a hidden tab
  // does not read at all.
  const selectedIdsRef = useRef<Array<string | number>>([])
  selectedIdsRef.current = selectedIds
  const refetchRef = useRef(refetch)
  refetchRef.current = refetch
  const livePolling = !!collection && bc.live_events !== 'off'
  useEffect(() => {
    if (!livePolling) return
    const t = setInterval(() => {
      if (cbvQuietNow(selectedIdsRef.current.length)) void refetchRef.current()
    }, CBV_SAFETY_MS)
    return () => clearInterval(t)
  }, [livePolling])
  // The prefetched page's relation labels + dotted columns are warmed with it, or Next paints the
  // rows, then their placeholders fill a second later (assigned below, once the columns are known).
  const warmPageRef = useRef<(pageRows: Array<Record<string, unknown>>) => void>(() => {})
  // #2448 — idle next page: once this page is in and another exists, fetch it while the
  // browser is idle so paging forward paints at once (the normal refetch replaces it).
  // Not while a search is applied: a searched page is a scan of every searched column, so
  // fetching ahead ran each search twice (EFP workflows, 2026-10-24 load test) for a page
  // a search rarely gets to.
  useIdleNextPage({
    qc,
    enabled:
      !!collection &&
      scopeGateOpen &&
      !groupBy &&
      !appliedSearch &&
      !isFetching &&
      !!itemsRes &&
      page * effPageSize < (itemsRes.total ?? 0),
    queryKey: itemsPageKey(page + 1),
    queryFn: () =>
      fetchItemsPage(page + 1).then((res) => {
        warmPageRef.current(res.data ?? [])
        return res
      })
  })
  // The first page that loads with the settled conditions ends the restore window; a
  // restored page past the end (records closed since) moves to the last page.
  useEffect(() => {
    const out = restoreWindowOutcome({
      pending: restorePendingRef.current,
      gateOpen: scopeGateOpen,
      fetching: isFetching,
      failed: !!error,
      placeholder: isPlaceholderData,
      loaded: !!itemsRes,
      total: itemsRes?.total,
      totalUnknown: itemsRes?.total_timed_out === true,
      pageSize: effPageSize,
      page
    })
    if (!out) return
    restorePendingRef.current = null
    if (out.page != null) setPage(out.page)
  }, [scopeGateOpen, itemsRes, isFetching, isPlaceholderData, page, effPageSize, error])
  const rows = aiResult ? aiResult.rows : (itemsRes?.data ?? [])
  // Realtime idea 14: after a reload, were these rows really stale? (hashes only, first 200)
  useShownRecords(() =>
    !aiResult && collection && !isPlaceholderData && dataUpdatedAt > 0
      ? rows
          .slice(0, 200)
          .filter((r) => r && r.id != null)
          .map((r) => ({
            collection,
            id: r.id as string | number,
            values: r as Record<string, unknown>,
            loadedAt: dataUpdatedAt
          }))
      : null
  )
  const total = aiResult ? aiResult.total : (itemsRes?.total ?? 0)
  // The rows are complete but the count gave up (200 + total_timed_out): no total to state.
  const totalUnknown =
    !aiResult && !!itemsRes && (itemsRes.total_timed_out === true || itemsRes.total == null)
  // #2443 — the total came from the short-lived count cache (or the table's row count).
  const totalApprox = !aiResult && itemsRes?.total_approx === true
  // Totals row (2026-11-13): one aggregate read per visible column with a total on,
  // over the whole filtered result as the viewer (GET /items/:c/aggregate runs the
  // list's own gated query: search, conditions, row filters, User Scopes, field list).
  // Filters settle first (debounced) so typing in a column filter asks once.
  const totalsConditions = useDebounced(conditionsParam, 400)
  const totalsSearch = useDebounced(appliedSearch, 400)
  // How each column can be totalled (2026-11-14): a stored column by the server; a calculated
  // field that only adds and subtracts stored number columns from those columns' sums; any
  // other calculated field not at all (the menu says why, a view's `agg` on it is ignored).
  const totalsSupportOf = (key: string): TotalsSupport | null => {
    if (!totalsEligibleKey(key)) return null
    const f = fieldByName.get(key)
    if (!f) return null
    return totalsSupport(f as never, (n) => fieldByName.get(n) as never)
  }
  /** "Requisition Amount − Forecast Total": how a calculated column's sum is worked out. */
  const derivedFormulaText = (terms: Array<{ field: string; sign: 1 | -1 }>) =>
    terms
      .map(
        (t, i) =>
          `${i === 0 ? (t.sign < 0 ? '− ' : '') : t.sign < 0 ? ' − ' : ' + '}${columnLabel(t.field)}`
      )
      .join('')
  const derivedTotalNote = (terms: Array<{ field: string; sign: 1 | -1 }>) =>
    `Sum only: worked out as ${derivedFormulaText(terms)}.`
  const totalCols = effectiveColumns.filter((k) => {
    const fn = columnAggs[k]
    if (!fn) return false
    const s = totalsSupportOf(k)
    return s?.kind === 'server' || (s?.kind === 'derived' && fn === 'sum')
  })
  // One read per (column, function) the footer needs — a derived sum asks its inputs' sums,
  // shared with those columns' own Sum when they show one.
  const totalReads: Array<{ key: string; fn: TotalFn }> = []
  for (const k of totalCols) {
    const s = totalsSupportOf(k)
    const needs =
      s?.kind === 'derived'
        ? s.terms.map((t) => ({ key: t.field, fn: 'sum' as TotalFn }))
        : [{ key: k, fn: columnAggs[k] as TotalFn }]
    for (const n of needs)
      if (!totalReads.some((r) => r.key === n.key && r.fn === n.fn)) totalReads.push(n)
  }
  // ONE aggregate read for every total on screen (prod 2026-11-16: one read per column meant
  // four full scans of the filtered rows on each search keystroke, and all four timed out
  // together). It waits for the list itself: a search the list cannot finish, the totals
  // cannot either.
  const totalsBatch = useQuery({
    queryKey: [
      'cbv-col-totals',
      collection,
      totalsSearch,
      totalsConditions,
      totalReads.map((r) => `${r.fn}.${r.key}`).join(',')
    ],
    queryFn: () =>
      client.request<{ data?: Array<Record<string, Record<string, unknown>>> }>(
        get(
          `/items/${collection}/aggregate`,
          totalsBatchParams(totalReads, { search: totalsSearch, conditions: totalsConditions })
        )
      ),
    enabled:
      !!collection &&
      totalReads.length > 0 &&
      scopeGateOpen &&
      !aiResult &&
      !groupBy &&
      !!itemsRes &&
      !isPlaceholderData &&
      !error,
    staleTime: 30_000,
    retry: false
  })
  const totalQueries = totalReads.map(({ key, fn }) => ({
    data: totalsBatch.data ? readTotal(totalsBatch.data as never, key, fn) : undefined,
    isLoading: totalsBatch.isLoading,
    isError: totalsBatch.isError
  }))
  const columnTotals: Record<string, { value: number | null; loading: boolean; failed: boolean }> =
    {}
  const readOf = (key: string, fn: TotalFn) =>
    totalQueries[totalReads.findIndex((r) => r.key === key && r.fn === fn)]
  for (const key of totalCols) {
    const s = totalsSupportOf(key)
    if (s?.kind === 'derived') {
      const qs = s.terms.map((t) => readOf(t.field, 'sum'))
      const sums = qs.map((q) => q?.data as number | null | undefined)
      // An input with nothing filled in sums to nothing = 0 here (the row formula reads an
      // empty value as 0 too); only when every input is empty is there no figure.
      columnTotals[key] = {
        value:
          sums.some((v) => v === undefined) || sums.every((v) => v == null)
            ? null
            : combineTerms(s.terms, (f) => (readOf(f, 'sum')?.data as number | null) ?? 0),
        loading: qs.some((q) => !!q?.isLoading),
        failed: qs.some((q) => !!q?.isError)
      }
      continue
    }
    const q = readOf(key, columnAggs[key] as TotalFn)
    columnTotals[key] = {
      value: (q?.data as number | null | undefined) ?? null,
      loading: !!q?.isLoading,
      failed: !!q?.isError
    }
  }
  const showTotals = totalCols.length > 0 && !groupBy && !aiResult
  const totalPages = totalUnknown
    ? page + (rows.length >= effPageSize ? 1 : 0)
    : Math.max(1, Math.ceil(total / effPageSize))
  // Last page (Rob 2026-11-10): an "about" or missing total can point short of
  // the end or past it, so Last asks for an exact count first (cbv-pager.ts).
  const [findingLast, setFindingLast] = useState(false)
  const goLastPage = async () => {
    if (!totalApprox && !totalUnknown) {
      setPage(totalPages)
      return
    }
    setFindingLast(true)
    try {
      const res = await client.request<{ total?: number | null; total_timed_out?: boolean }>(
        get(
          `/items/${collection}`,
          exactCountParams({ search: appliedSearch, conditions: conditionsParam })
        )
      )
      const last = lastPageFromCount(res, effPageSize)
      if (last == null) {
        toast('This list is too big to count right now', {
          description: 'Use Next to keep going, or narrow the list with a filter.'
        })
        return
      }
      setPage(last)
    } catch (err) {
      toastError(err, 'Could not find the last page', { retry: () => void goLastPage() })
    } finally {
      setFindingLast(false)
    }
  }

  // A list narrowed by the person's DEFAULT scope filter (never a restriction
  // — the server applies those anyway) that comes back empty says so, and how
  // many records the default hides: the dashboard said "10 yours" while the
  // list, and a search for one's own record, came back empty with no reason.
  const softDefaultQuick = effQuickFilters.filter(
    (qf) =>
      scopeSeededKeys.has(qf.key) &&
      (appliedQuick[qf.key]?.length ?? 0) > 0 &&
      !restrictedIdsFor(qf)
  )
  const softDefaultSig = softDefaultQuick.map((qf) => qf.key).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: softDefaultSig is the content signature of softDefaultQuick
  const conditionsWithoutDefaults = useMemo(() => {
    if (!softDefaultSig || !conditionsParam) return conditionsParam
    const drop = new Set(
      softDefaultQuick.map((qf) => {
        const vals = appliedQuick[qf.key] ?? []
        return JSON.stringify(
          qf.or_paths?.length
            ? { or: qf.or_paths.map((p) => ({ path: p, op: '_in', value: vals })) }
            : { path: qf.path, op: '_in', value: vals }
        )
      })
    )
    const kept = (JSON.parse(conditionsParam) as unknown[]).filter(
      (c) => !drop.has(JSON.stringify(c))
    )
    return kept.length > 0 ? JSON.stringify(kept) : undefined
  }, [softDefaultSig, conditionsParam, appliedQuick])
  const { data: hiddenByDefault } = useQuery({
    queryKey: ['cbv-default-hidden', collection, appliedSearch, conditionsWithoutDefaults],
    enabled:
      !!collection &&
      !aiResult &&
      !!itemsRes &&
      !isFetching &&
      total === 0 &&
      softDefaultQuick.length > 0,
    staleTime: 30_000,
    retry: false,
    queryFn: () =>
      client
        .request<{ total?: number }>(
          get(`/items/${collection}`, {
            limit: 1,
            fields: 'id',
            count: 'approx',
            ...(appliedSearch ? { search: appliedSearch } : {}),
            ...(conditionsWithoutDefaults ? { conditions: conditionsWithoutDefaults } : {})
          })
        )
        .then((r) => Number(r.total ?? 0))
  })
  const showWithoutDefaults = () => {
    const keys = softDefaultQuick.map((qf) => qf.key)
    const strip = (sel: Record<string, Array<string | number>>) => {
      const next = { ...sel }
      for (const k of keys) next[k] = []
      return next
    }
    setQuickSel(strip)
    setAppliedQuick(strip)
    setPage(1)
  }

  // #1581 — log what was searched (text, count, time; never the rows) and, in
  // openRow, which row was opened from it.
  const searchStartRef = useRef(Date.now())
  const searchLogRef = useRef<{ key: string; id: Promise<number | null> } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: restart the clock when the search changes
  useEffect(() => {
    searchStartRef.current = Date.now()
  }, [collection, appliedSearch])
  useEffect(() => {
    if (!collection || appliedSearch.length < 2 || !itemsRes || isFetching || aiResult) return
    const key = `${collection}\u0000${appliedSearch}`
    if (searchLogRef.current?.key === key) return
    searchLogRef.current = {
      key,
      id: logSearch(client, {
        surface: 'collection',
        collection,
        query: appliedSearch,
        result_count: itemsRes.total ?? itemsRes.data?.length ?? 0,
        duration_ms: Date.now() - searchStartRef.current
      })
    }
  }, [client, collection, appliedSearch, itemsRes, isFetching, aiResult])

  // #1835 — Ask AI from this page: the list, its filters and the rows on
  // screen ("which of these are late?"). Ids and filters only.
  usePublishAskContext(
    collection
      ? {
          list: {
            collection,
            label:
              (meta as { display_name?: string | null } | undefined)?.display_name || collection,
            ids: rows.slice(0, 100).map((r) => String(r.id)),
            filters: filters.map((f) => ({
              path: f.path.join('.'),
              op: f.op,
              value: f.value,
              ...(f.not ? { not: true } : {})
            })),
            search: appliedSearch || null,
            total
          }
        }
      : null
  )
  const askDrag = useAskRecordDrag()

  // ── Live rows (#267, #1743, #1828, #1872, #2029, #2386) ──────────────────
  // When the host provides a RealtimeAdapter, a batch of changes is judged by
  // the SERVER as the viewer: one normal /items read with this list's own
  // conditions plus `id in (…)` says which of the changed records belong in
  // the list now (RBAC / RLS / User Scopes apply — the client never re-runs
  // filters). Visible rows that still match are patched in place and flash
  // ("changed by Beth just now"); one that stopped matching is removed; a
  // newly created / newly matching record is placed at the top, marked new
  // (page 1, ungrouped). Anything the client cannot place falls back to the
  // "N updates · Refresh" pill. Focus mode holds the whole feed back.
  // Long-request honesty (#370): after 3s the loading pill starts counting.
  const loadElapsed = useElapsedLoading(isFetching)
  // #3231 — past ~3 s the list says what it is waiting on (a free slot, the rows themselves).
  const listSlow = useSlowReason({
    pending: isFetching,
    request: collection ? { method: 'GET', url: `/items/${collection}` } : null,
    noun: (meta?.display_name ?? collection ?? '').replace(/_/g, ' ').toLowerCase() || null,
    // Only a total this person has already been shown (never a raw table count).
    knownRows: isFetching
      ? knownTotalFrom(qc.getQueriesData({ queryKey: ['cbv-items', collection] }))
      : null
  })
  const realtime = useOptionalRealtime()
  const { userId: selfUserId } = useItemEditAuth()
  // A saved view changes only for its owner or an administrator (the server's rule,
  // routes/saved-views.ts) — 4 people hit 403 on the shared Default view (2026-11-09).
  const canChangeView = (v: SavedView) =>
    isAdmin ||
    (!!selfUserId && String(v.user ?? '').toUpperCase() === String(selfUserId).toUpperCase())
  const rowChanges = useRowChanges()
  const visibleIdsRef = useRef<Set<string>>(new Set())
  visibleIdsRef.current = new Set(rows.map((r) => String(r.id)))
  // Who has each row open (#2486): pushed through the presence room; the mark slot shows it.
  // rt8: plus selected rows that are not on this page, so the bulk bar can say who has them
  // open (≤ 200 watched in all; the server caps a socket at 300).
  const presenceRows = useMemo(() => {
    const onPage = rows.slice(0, 100).map((r) => String(r.id))
    const seen = new Set(onPage)
    const offPage = bulkMode
      ? selectedIds
          .map(String)
          .filter((id) => !seen.has(id))
          .slice(0, 100)
      : []
    return [...onPage, ...offPage].map((item) => ({ collection, item }))
  }, [rows, collection, bulkMode, selectedIds])
  const rowViewers = useRowPresence(presenceRows)
  const itemsKeyRef = useRef<unknown[]>([])
  itemsKeyRef.current = [
    'cbv-items',
    collection,
    appliedSearch,
    sort,
    groupBy ? 'grouped' : page,
    groupBy ? 500 : effPageSize,
    conditionsParam
  ]
  const liveCtxRef = useRef({
    conditions: conditionsParam,
    search: appliedSearch,
    page,
    grouped: !!groupBy,
    allLoaded: false
  })
  liveCtxRef.current = {
    conditions: conditionsParam,
    search: appliedSearch,
    page,
    grouped: !!groupBy,
    // A grouped list holding every row (≤ 500): a new record can join its group in place.
    allLoaded: !!groupBy && !aiResult && total <= 500
  }
  const liveOwner = useRef({}).current
  // rt2 #17 — owners of this collection's records may have moved without a write to them
  // (owner matrix, delegation, out of office): the owners column refetches as the viewer.
  useLiveEvent(
    'owners:changed',
    (p) => {
      if (!collection || p?.queues) return
      if (Array.isArray(p?.collections) && !p.collections.includes(collection)) return
      void qc.invalidateQueries({ queryKey: ['cbv-owners', collection] })
    },
    { debounceMs: 600 }
  )
  const [lockTick, setLockTick] = useState(0)
  // Live pill (#240): changes the client cannot place (off-page, bulk writes)
  // count into a pill the viewer clicks to refresh — a paging table that
  // silently reshuffles rows under the cursor reads as a glitch, not freshness.
  const [pendingLive, setPendingLive] = useState(0)
  // Realtime round 2 (2026-11-14, lib/live-list-flow.ts): an import or bulk change is one
  // quiet pill (#10), the list can be paused (#11), totals follow the rows (#13).
  const liveBurst = useLiveBurst()
  const liveBurstRef = useRef(liveBurst)
  liveBurstRef.current = liveBurst
  const liveApplyRef = useRef<((evs: CollectionUpdateEvent[]) => void) | null>(null)
  const totalFieldsRef = useRef<Set<string>>(new Set())
  totalFieldsRef.current = new Set(totalReads.map((r) => r.key))
  /** C4: the fields the resolved-path and at-risk reads depend on (set further down). */
  const derivedInputsRef = useRef<{ resolved: Set<string>; risk: Set<string> }>({
    resolved: new Set(),
    risk: new Set()
  })
  const refreshTotals = () => void qc.invalidateQueries({ queryKey: ['cbv-col-total', collection] })
  const livePause = useLivePause<CollectionUpdateEvent>(
    collection ? `cbv:${collection}` : null,
    (held) => {
      // Resume applies what waited in one go: record by record when it is a few, else one read.
      if (!resumeAsRefetch(held) && liveApplyRef.current) return liveApplyRef.current(held)
      liveBurstRef.current.clear()
      setPendingLive(0)
      void refetch()
      refreshTotals()
    }
  )
  const livePauseGate = livePause.gate
  /** Show (burst pill) / Refresh: one re-read of the rows and their totals. */
  const showLiveChanges = () => {
    liveBurst.clear()
    livePause.dropHeld()
    setPendingLive(0)
    void refetch()
    refreshTotals()
  }
  // The live handler, for replaying what changed while the list was away (realtime #16).
  const replayRef = useRef<((evs: CollectionUpdateEvent[]) => void) | null>(null)
  useEffect(() => {
    if (!realtime || !collection) return
    const countPill = (n = 1) => setPendingLive((c) => c + n)
    // Totals rows (#13): re-asked as the viewer at most every 2 s while changes keep coming.
    const totals = createCoalescer(
      () => void qc.invalidateQueries({ queryKey: ['cbv-col-total', collection] }),
      { quietMs: 2000, maxWaitMs: 6000 }
    )
    // Aspect notices (#1874/#1873/#1825/#1824 — `$tasks`, `$addendums`, …)
    // say a row's related counts/badges moved, not its columns: refresh just
    // those per-page reads, coalesced, and never count them into the pill.
    const aspectKeys = new Map<string, unknown[]>()
    let aspectTimer: ReturnType<typeof setTimeout> | null = null
    const noteAspects = (fields: string[]) => {
      const add = (k: unknown[]) => aspectKeys.set(JSON.stringify(k), k)
      if (fields.includes(LIVE_ASPECTS.tasks)) add(['cbv-task-counts', collection])
      if (fields.includes(LIVE_ASPECTS.addendums)) add(['cbv-addendum-summary', collection])
      if (fields.includes(LIVE_ASPECTS.integrations)) {
        add(['cbv-integrations-summary', collection])
        add(['cbv-send-status', collection])
      }
      if (fields.includes(LIVE_ASPECTS.comments)) add(['row-comment-counts', collection])
      if (fields.includes(LIVE_ASPECTS.state)) {
        add(['cbv-pipeline-instances', collection])
        add(['cbv-owners', collection])
        // A state move can put a record into / out of a saved view (coalesced with the rest).
        viewCountCo.poke()
      }
      if (fields.includes(LIVE_ASPECTS.lock)) setLockTick((n) => n + 1)
      // rt2 #17 — a row's owners moved (owner matrix, delegation): its owners cell.
      if (fields.includes(LIVE_ASPECTS.owners)) add(['cbv-owners', collection])
      if (aspectTimer) return
      aspectTimer = setTimeout(() => {
        aspectTimer = null
        for (const k of aspectKeys.values()) void qc.invalidateQueries({ queryKey: k })
        aspectKeys.clear()
      }, 300)
    }

    const patchItems = (
      fn: (prev: { data: Array<Record<string, unknown>>; total: number }) => {
        data: Array<Record<string, unknown>>
        total: number
      }
    ) =>
      qc.setQueryData(
        itemsKeyRef.current,
        (prev: { data: Array<Record<string, unknown>>; total: number } | undefined) =>
          prev ? { ...prev, ...fn(prev) } : prev
      )

    let buf: CollectionUpdateEvent[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    // Saved-view pill counts: one re-read per 3 s quiet window (never later than 15 s into a
    // steady stream of writes), however many writes the feed delivers.
    const viewCountCo = createCoalescer(
      () => void qc.invalidateQueries({ queryKey: ['cbv-view-count', collection] }),
      { quietMs: 3000, maxWaitMs: 15_000 }
    )
    // C4: alias / dotted columns (`project.region`) and the at-risk tint are separate reads
    // over the visible ids — a patched row keeps the old ones unless they re-read too. One
    // re-read per quiet window, however many rows a burst patches.
    const derivedOwed = { resolved: false, risk: false }
    const derivedCo = createCoalescer(
      () => {
        const owed = { ...derivedOwed }
        derivedOwed.resolved = false
        derivedOwed.risk = false
        if (owed.resolved)
          void qc.invalidateQueries({
            predicate: (q) => isCbvDerivedQuery(collection, q.queryKey, 'cbv-resolved')
          })
        if (owed.risk)
          void qc.invalidateQueries({
            predicate: (q) => isCbvDerivedQuery(collection, q.queryKey, 'cbv-risk')
          })
      },
      { quietMs: 1500, maxWaitMs: 8000 }
    )
    let disposed = false

    const flush = async () => {
      flushTimer = null
      const events = buf
      buf = []
      if (events.length === 0 || disposed) return
      // Saved-view pills count as the viewer; re-ask once the burst settles.
      viewCountCo.poke()
      // An import or bulk change (#10): no row patches or flashes — one pill, Show = one read.
      // The writer comes from ONE viewer read of a few of its rows, once per burst.
      const burst = liveBurstRef.current
      if (burst.tracker.push(events as never)) {
        burst.publish()
        const sample = burst.tracker.current()?.sample ?? []
        if (sample.length > 0 && burst.claimWriterRead())
          void viewerMatches(client, collection, sample, undefined)
            .then((rows) => {
              const w = burstWriter(rows.values())
              const self = !!w && !!selfUserId && w.toUpperCase() === selfUserId.toUpperCase()
              if (!disposed && w && !self) liveBurstRef.current.setWriter(w)
            })
            .catch(() => {})
        return
      }
      if (
        totalsMayMove(
          events,
          totalFieldsRef.current,
          conditionFields(liveCtxRef.current.conditions)
        )
      )
        totals.poke()
      const latest = new Map<string, CollectionUpdateEvent>()
      let bulk = false
      for (const ev of events) {
        const id = String(ev.item)
        if (id === '*') {
          bulk = true
          continue
        }
        const prior = latest.get(id)
        // A create followed by updates stays a create; a delete is final.
        const action =
          prior?.action === 'delete' || ev.action === 'delete'
            ? 'delete'
            : prior?.action === 'create'
              ? 'create'
              : ev.action
        const fields = new Set([...(prior?.changed_fields ?? []), ...(ev.changed_fields ?? [])])
        latest.set(id, {
          ...ev,
          action,
          changed_fields: ev.changed_fields || prior?.changed_fields ? [...fields] : undefined
        })
      }
      if (bulk) countPill()
      const visible = visibleIdsRef.current
      // A replayed away event carries whether it was the viewer's own save when it arrived.
      const own = (ev: CollectionUpdateEvent) =>
        (ev as { own?: boolean }).own === true || isOwnWrite(collection, ev.item as string)
      // The writer is only ever read back from the viewer's own /items read
      // (user_updated, field-permission checked) — events never name them.
      const byOf = (row?: Record<string, unknown> | null) => {
        const w = writerOf(row)
        return w && selfUserId && w.toUpperCase() === selfUserId.toUpperCase() ? 'self' : w
      }

      // Deleted: gone from a visible page; elsewhere only the total moved.
      const deletedVisible: string[] = []
      for (const [id, ev] of latest) {
        if (ev.action !== 'delete') continue
        if (visible.has(id)) deletedVisible.push(id)
        else countPill()
        latest.delete(id)
      }
      if (deletedVisible.length > 0) {
        const gone = new Set(deletedVisible)
        patchItems((prev) => ({
          data: prev.data.filter((r) => !gone.has(String(r.id))),
          total: Math.max(0, prev.total - deletedVisible.length)
        }))
        rowChanges.forget(deletedVisible)
      }
      if (latest.size === 0) return

      const ctx = liveCtxRef.current
      let matched: Map<string, Record<string, unknown>>
      try {
        matched = await viewerMatches(
          client,
          collection,
          [...latest.keys()],
          ctx.conditions,
          ctx.search
        )
      } catch {
        // Could not ask the server: patch what is on screen, pill the rest.
        for (const [id, ev] of latest) {
          if (!visible.has(id)) {
            countPill()
            continue
          }
          client
            .request<{ data: Record<string, unknown> }>(get(`/items/${collection}/${id}`))
            .then((res) => {
              const fresh = res?.data
              if (!fresh) return
              patchItems((prev) => ({
                ...prev,
                data: prev.data.map((r) => (String(r.id) === id ? { ...r, ...fresh } : r))
              }))
              if (!own(ev)) rowChanges.note([id], byOf(fresh))
            })
            .catch(() => countPill())
        }
        return
      }
      if (disposed) return
      const condFields = conditionFields(ctx.conditions)
      const canPlace = (ctx.page === 1 && !ctx.grouped) || ctx.allLoaded
      const patches = new Map<string, Record<string, unknown>>()
      const removed: string[] = []
      const added: Array<{ row: Record<string, unknown>; ev: CollectionUpdateEvent }> = []
      for (const [id, ev] of latest) {
        const row = matched.get(id)
        if (visible.has(id)) {
          if (row) patches.set(id, row)
          else removed.push(id)
        } else if (row) {
          const newlyHere =
            ev.action === 'create' || (!!ctx.conditions && mayAffectMatch(ev, condFields))
          if (newlyHere && canPlace) added.push({ row, ev })
          else countPill()
        }
      }
      if (patches.size > 0 || removed.length > 0 || added.length > 0) {
        const gone = new Set(removed)
        patchItems((prev) => {
          const kept = prev.data
            .filter((r) => !gone.has(String(r.id)))
            .map((r) => {
              const fresh = patches.get(String(r.id))
              return fresh ? { ...r, ...fresh } : r
            })
          return {
            data: [...added.map((a) => a.row), ...kept],
            total: Math.max(0, prev.total - removed.length + added.length)
          }
        })
      }
      for (const id of patches.keys()) {
        const t = cbvDerivedTouched(latest.get(id)?.changed_fields, derivedInputsRef.current)
        if (t.resolved) derivedOwed.resolved = true
        if (t.risk) derivedOwed.risk = true
      }
      if (derivedOwed.resolved || derivedOwed.risk) derivedCo.poke()
      if (removed.length > 0) rowChanges.forget(removed)
      for (const [id] of patches) {
        const ev = latest.get(id)
        const by = byOf(patches.get(id))
        if (ev && !own(ev) && by !== 'self') rowChanges.note([id], by)
      }
      for (const { row, ev } of added) {
        const id = String(row.id)
        // The writer's own new record is theirs to find; others' is marked.
        if (byOf(row) !== 'self') rowChanges.note([id], byOf(row), 'create')
      }
    }

    const handle = (evs: CollectionUpdateEvent[]) => {
      // A coalesced burst (#1681) arrives as one message listing ids (or "many"): one event
      // per record (or one bulk '*') from here on, like single writes.
      for (const ev of evs.flatMap((e) => expandCoalesced(e as never) as CollectionUpdateEvent[])) {
        const fields = ev.changed_fields
        if (!ev.action && fields?.length && fields.every((f) => f.startsWith('$'))) {
          if (String(ev.item) === '*' || visibleIdsRef.current.has(String(ev.item)))
            noteAspects(fields)
          continue
        }
        buf.push(ev)
      }
      if (buf.length > 0 && !flushTimer) flushTimer = setTimeout(() => void flush(), 300)
    }

    // Paused (#11): held per list until Resume; then focus mode decides as before.
    const apply = (evs: CollectionUpdateEvent[]) => deliverLive(liveOwner, evs, handle)
    liveApplyRef.current = apply
    const unsub = realtime.subscribeCollections([collection], (ev) => livePauseGate([ev], apply))
    // Back-to-list replay (#16) runs the handler itself (no focus-mode hold), but a paused list
    // holds the replayed changes too until Resume.
    const replay = (evs: CollectionUpdateEvent[]) => livePauseGate(evs, handle)
    replayRef.current = replay
    return () => {
      disposed = true
      if (replayRef.current === replay) replayRef.current = null
      unsub()
      liveApplyRef.current = null
      releaseLiveOwner(liveOwner)
      totals.cancel()
      if (aspectTimer) clearTimeout(aspectTimer)
      if (flushTimer) clearTimeout(flushTimer)
      viewCountCo.cancel()
      derivedCo.cancel()
    }
  }, [realtime, collection, qc, client, selfUserId, rowChanges, liveOwner, livePauseGate])

  // ── Back to the list keeps your place (realtime #16, lib/list-return.ts) ──
  // While mounted, a quiet standby subscription waits; once the list unmounts it records what
  // changed (ids + field names) until the list comes back and takes the log.
  const awayLogRef = useRef<AwayLog | null>(null)
  useEffect(() => {
    if (!collection) return
    const log = takeListAway(`cbv:${collection}`)
    if (log && !awayLogRef.current) awayLogRef.current = log
    return standbyListAway(realtime, `cbv:${collection}`, [collection])
  }, [realtime, collection])
  // Once the page on screen settles: nothing changed → leave it; a few rows changed → re-read
  // only those (the live handler, as the viewer); the log cannot vouch → read the page once
  // under the kept rows and fade only the rows that came back different.
  const returnRef = useRef<{
    phase: 'wait' | 'refetching' | 'done'
    before?: Array<Record<string, unknown>>
  }>({ phase: 'wait' })
  // biome-ignore lint/correctness/useExhaustiveDependencies: a one-shot settle step; refetch, rowChanges and the refs are read as they are then
  useEffect(() => {
    const r = returnRef.current
    if (r.phase === 'done' || !scopeGateOpen || !itemsRes || isPlaceholderData) return
    if (r.phase === 'refetching') {
      if (isFetching) return
      r.phase = 'done'
      flashRows(rowChanges.rootRef.current, changedRowIds(r.before, itemsRes.data))
      return
    }
    const log = awayLogRef.current
    const fromCache = !!log && dataUpdatedAt > 0 && dataUpdatedAt <= log.leftAt
    const plan = fromCache ? planListReturn(log) : 'fresh'
    if (plan === 'replay' && log && replayRef.current) {
      replayRef.current(log.events)
    } else if (plan === 'refetch' || (plan === 'replay' && !replayRef.current)) {
      r.phase = 'refetching'
      r.before = itemsRes.data
      if (!isFetching) void refetch()
      setHoldCache(false)
      return
    }
    r.phase = 'done'
    setHoldCache(false)
  }, [scopeGateOpen, itemsRes, isPlaceholderData, isFetching, dataUpdatedAt])
  // The row the person comes back to (the one they opened, or walked to with Next) gets a
  // brief quiet mark — on a Back to this list's own history entry or a "return to the list".
  const returnMarkRef = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on the first settled page
  useEffect(() => {
    if (returnMarkRef.current || !scopeGateOpen || !itemsRes || isPlaceholderData) return
    returnMarkRef.current = true
    const stash = readListReturn()
    if (!stash || stash.list !== `cbv:${collection}`) return
    const entry = historyKey()
    if (!((stash.entry && entry && stash.entry === entry) || arrivedByListReturn())) return
    const id = String(stash.current.id)
    const walked = String(stash.opened?.id ?? id) !== id
    // After the restored scroll has landed (nav-trail puts it back as soon as rows are there).
    setTimeout(() => {
      const root = rowChanges.rootRef.current
      if (!markReturnRow(root, id) || !walked) return
      const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id
      const row = root?.querySelector(`[data-row-key="${esc}"]`)
      // Walked to a row further down with Next: bring it into view, once, on arrival.
      if (row && !rowInView(row, null)) row.scrollIntoView?.({ block: 'nearest' })
    }, 260)
  }, [scopeGateOpen, itemsRes, isPlaceholderData, collection])
  const rowLocks = useRowLocks(
    collection,
    rows.map((r) => String(r.id)),
    lockTick
  )
  // Rows never move under the pointer or keyboard focus (#12): a reorder waits until the
  // pointer leaves the list (≤ 10 s); values still update in place.
  const steadyRows = useSteadyRows(rows, (r) => String(r.id), rowChanges.rootRef, {
    enabled: !groupBy && !aiResult,
    resetKey: JSON.stringify(itemsKeyRef.current)
  })

  // ── At-risk row highlighting (nivaro_at_risk_rules) ───────────────────────
  // One rules probe per collection; when any active rule exists, the visible
  // page's ids run through POST /at-risk/evaluate (cap 500 ≫ page size) and
  // matching rows tint via the rule's highlight_color.
  const { data: riskRules = [] } = useQuery({
    queryKey: ['cbv-risk-rules', collection],
    queryFn: () =>
      client
        .request<{ data: Array<{ id: number; name: string; highlight_color?: string | null }> }>(
          get('/at-risk/rules/active', { collection })
        )
        .then((r) => r.data ?? [])
        .catch(() => [] as Array<{ id: number; name: string; highlight_color?: string | null }>),
    enabled: !!collection,
    staleTime: 60_000,
    retry: false
  })
  const riskIdsKey = rows.map((r) => String(r.id)).join(',')
  const {
    data: riskMap = {} as Record<string, { at_risk: boolean; rule: string; color: string }>
  } = useQuery({
    queryKey: ['cbv-risk', collection, riskIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, { at_risk: boolean; rule: string; color: string }> }>(
          post('/at-risk/evaluate', {
            collection,
            ids: rows.map((r) => String(r.id))
          })
        )
        .then((r) => r.data ?? {})
        .catch(() => ({}) as Record<string, { at_risk: boolean; rule: string; color: string }>),
    enabled: !!collection && riskRules.length > 0 && rows.length > 0,
    staleTime: 30_000,
    retry: false
  })

  // Ids of the rows currently rendered — pipeline state, owners and at-risk
  // are all resolved for just this page rather than the whole collection.
  const pageIdsKey = rows.map((r) => String(r.id)).join(',')
  // Admins see which rows are left out of every relation picker (quiet eye-off mark).
  const pickerRows = useMemo(
    () => rows.map((r) => ({ collection, id: r.id as string | number })),
    [rows, collection]
  )
  const isPickerExcluded = usePickerExcludedRows(pickerRows, isAdmin)

  // ── Pipeline state column + bulk transitions ──────────────────────────────
  // Scoped to the visible page's ids: the unscoped endpoint returns every
  // instance in the collection (13s on an 88k-row collection) to fill 25 state badges.
  // Addendum presence for the visible page — one batched call, only when the
  // collection opted in. Drives the Addendums column.
  const addendumsEnabled = !!meta?.addendums_enabled
  // Round 7, item 21 — "Changed after approval" quick filter where the badge is on.
  const approvalFilterOn = useMemo(
    () =>
      !!approvalBadgeStates(
        normalizeSummaryModeRules(
          (meta as { summary_mode_rules?: unknown } | undefined)?.summary_mode_rules
        )
      ),
    [meta]
  )
  const { data: addendumSummary } = useQuery({
    queryKey: ['cbv-addendum-summary', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, AddendumSummaryEntry> }>(
          post('/addendums/summary', { collection, ids: pageIdsKey.split(',') })
        )
        .then((r) => r.data ?? {}),
    enabled: !!collection && addendumsEnabled && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  // Open tasks per record (#1017) — the column shows once the collection has
  // ever carried a task (one cheap probe), then one batched count per page.
  const { data: tasksUsed = false } = useQuery({
    queryKey: ['cbv-tasks-used', collection],
    queryFn: () =>
      client
        .request<{ data: unknown[] }>(get('/tasks', { collection, limit: 1 }))
        .then((r) => (r.data ?? []).length > 0)
        .catch(() => false),
    enabled: !!collection && !collection.startsWith('nivaro_'),
    staleTime: 5 * 60_000,
    retry: false
  })
  const { data: taskCounts } = useQuery({
    queryKey: ['cbv-task-counts', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, { open: number; overdue: number }> }>(
          post('/tasks/counts', { collection, ids: pageIdsKey.split(',') })
        )
        .then((r) => r.data ?? {}),
    enabled: !!collection && tasksUsed && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  // #643 — rows someone else changed since this viewer last opened them.
  // One batched read per page; a record they never opened carries no mark.
  const { data: unseenMap } = useQuery({
    queryKey: ['cbv-unseen', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{
          data: Record<string, { changed_at: string; by: string | null; kinds: string[] }>
        }>(post('/record-views/unseen', { collection, ids: pageIdsKey.split(',') }))
        .then((r) => r.data ?? {})
        .catch(
          () => ({}) as Record<string, { changed_at: string; by: string | null; kinds: string[] }>
        ),
    enabled: !!collection && !collection.startsWith('nivaro_') && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  // Integration obligations — probed ONCE (long-lived, unscoped by collection:
  // the registry rarely changes) so the column never asks per row, the same
  // shape as the at-risk rules probe. The Integrations column only exists
  // once THIS collection is in that list.
  const { data: integrationsCollections = [] } = useQuery({
    queryKey: ['cbv-integrations-collections'],
    queryFn: () =>
      client
        .request<{ data: string[] }>(get('/integration-obligations/collections'))
        .then((r) => r.data ?? [])
        .catch(() => [] as string[]),
    staleTime: 60_000,
    retry: false
  })
  const integrationsEnabled = integrationsCollections.includes(collection)
  const { data: integrationsSummary } = useQuery({
    queryKey: ['cbv-integrations-summary', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, Array<{ api: string; outcome: string }>> }>(
          post('/integration-obligations/summary', { collection, ids: pageIdsKey.split(',') })
        )
        .then((r) => r.data ?? {})
        .catch(() => ({}) as Record<string, Array<{ api: string; outcome: string }>>),
    enabled: !!collection && integrationsEnabled && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  const { data: pipelineRead } = useQuery({
    queryKey: ['cbv-pipeline-instances', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: PipelineInstancesMap | null }>(
          get(`/pipelines/instances/${collection}`, pageIdsKey ? { ids: pageIdsKey } : undefined)
        )
        .then((r) => r.data),
    enabled: !!collection && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  // A row held in place after it left the list keeps its state badge (lib/live-list-flow.ts).
  const keptInstances = useKeptEntries(pipelineRead?.instances)
  const pipelineData = useMemo(
    () => (pipelineRead ? { ...pipelineRead, instances: keptInstances ?? null } : pipelineRead),
    [pipelineRead, keptInstances]
  )
  const templateId = pipelineData?.binding?.template
  // Admins read the whole template; everyone else its outline (states + the
  // transitions their role may run) — GET /pipelines/:id answers them 403.
  const { data: pipelineTemplate } = useQuery({
    queryKey: ['cbv-pipeline-template', templateId, isAdmin ? 'full' : 'outline'],
    queryFn: () =>
      client
        .request<{
          data: {
            transitions: Array<{
              id: string
              label: string
              comment_mode?: string | null
              to_state?: string | null
            }>
            states?: Array<{
              id: string
              key: string
              label: string
              color?: string | null
              stage_visibility?: string | null
            }>
          }
        }>(get(isAdmin ? `/pipelines/${templateId}` : `/pipelines/${templateId}/outline`))
        .then((r) => r.data),
    enabled: !!templateId,
    retry: false
  })

  // ── Owners column (pipeline-bound collections): one batched engine pass ───
  const hasPipelineBinding = !!pipelineData?.binding
  // rt4 #10 — each row's latest send per partner ("Sending to … now", "… accepted it").
  const { data: sendStatus } = useQuery({
    queryKey: ['cbv-send-status', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, SendStatusFact[]> }>(
          get('/erp-submissions/send-status', { collection, ids: pageIdsKey })
        )
        .then((r) => r.data ?? {})
        .catch(() => ({}) as Record<string, SendStatusFact[]>),
    enabled:
      !!collection &&
      // Lists with partner sends: the integrations column, or a pipeline (moves send).
      (integrationsEnabled || hasPipelineBinding) &&
      pageIdsKey.length > 0 &&
      pageIdsKey.split(',').length <= 100,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  const { data: ownersRead } = useQuery({
    queryKey: ['cbv-owners', collection, pageIdsKey],
    queryFn: () =>
      client
        .request<{ data: Record<string, Array<{ id: string; name: string }>> }>(
          post(`/pipelines/instance/${collection}/owners/batch`, {
            ids: pageIdsKey.split(',').filter(Boolean)
          })
        )
        .then((r) => r.data ?? {}),
    enabled: hasPipelineBinding && pageIdsKey.length > 0,
    // A live insert/remove changes the id set: keep the names on screen until the new read lands.
    placeholderData: (prev) => prev,
    staleTime: 60_000,
    retry: false
  })
  const ownersByItem = useKeptEntries(ownersRead)

  // ── Bulk resolve of dotted + alias column values for the current page ─────
  const dottedCols = useMemo(
    () => effectiveColumns.filter((k) => k.includes('.')),
    [effectiveColumns]
  )
  // Dotted references inside formula columns (#644) ride the same bulk read.
  const formulaPaths = useMemo(
    () =>
      effectiveColumns
        .filter((k) => k.startsWith('__f:'))
        .flatMap((k) => extractExpressionTokens(columnFormulas[k] ?? ''))
        .filter((t) => t.includes('.')),
    [effectiveColumns, columnFormulas]
  )
  const resolveList = useMemo(
    () =>
      [...new Set([...dottedCols, ...Object.values(aliasPathByField), ...formulaPaths])].slice(
        0,
        20
      ),
    [dottedCols, aliasPathByField, formulaPaths]
  )
  const rowIdsKey = rows.map((r) => String(r.id)).join(',')
  derivedInputsRef.current = {
    resolved: new Set(resolveList.map((p) => p.split('.')[0])),
    risk: cbvRiskInputs(riskRules)
  }
  const fetchResolved = (idsKey: string) =>
    client
      .request<{
        data: {
          rows: Record<string, Record<string, { value: string; ids?: string[] }>>
          targets?: Record<string, string | null>
        }
      }>(
        get(`/items/${collection}/resolve-paths`, {
          ids: idsKey,
          paths: resolveList.join(',')
        })
      )
      .then((r) => r.data ?? { rows: {}, targets: {} })
  const { data: resolvedRead } = useQuery({
    queryKey: ['cbv-resolved', collection, rowIdsKey, resolveList.join(',')],
    queryFn: () => fetchResolved(rowIdsKey),
    enabled: rows.length > 0 && resolveList.length > 0,
    // Same: related labels stay while a live change re-reads them for the new id set.
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  const keptResolvedRows = useKeptEntries(resolvedRead?.rows)
  const resolvedData = useMemo(
    () => (resolvedRead ? { ...resolvedRead, rows: keptResolvedRows ?? {} } : resolvedRead),
    [resolvedRead, keptResolvedRows]
  )
  // rt9 #8: link cells and dotted columns follow renames of the records they name.
  useLiveLinkLabels()
  const resolvedFor = (rowId: unknown, key: string): string | null => {
    const path = key.includes('.') ? key : aliasPathByField[key]
    if (!path) return null
    const v = resolvedData?.rows?.[String(rowId)]?.[path]?.value
    return v == null || v === '' ? '—' : v
  }
  const resolvedTargetFor = (key: string): string | null => {
    const path = key.includes('.') ? key : aliasPathByField[key]
    return path ? (resolvedData?.targets?.[path] ?? null) : null
  }
  const resolvedDrill = (rowId: unknown, key: string): { target: string; id: string } | null => {
    const path = key.includes('.') ? key : aliasPathByField[key]
    if (!path) return null
    const target = resolvedData?.targets?.[path]
    const ids = resolvedData?.rows?.[String(rowId)]?.[path]?.ids ?? []
    if (!target || isSystemCol(target) || ids.length === 0) return null
    return { target, id: String(ids[0]) }
  }
  const isResolvedCol = (key: string) => key.includes('.') || key in aliasPathByField
  warmPageRef.current = (pageRows) =>
    warmPageLookups({
      qc,
      collection,
      rows: pageRows,
      columns: effectiveColumns,
      relations,
      resolveList,
      isResolvedCol,
      fetchResolved,
      fetchRelation: (target, id) => fetchRelationRow(client, target, id),
      userCardQuery: (id) => userCardQuery(client, id)
    })

  // ── Column-level filters (all server-side via conditions) ─────────────────
  type ColFilterKind =
    | { kind: 'in'; target: string }
    | { kind: 'text'; path: string[] }
    | { kind: 'num' }
    | { kind: 'bool' }
    | { kind: 'date' }
    | { kind: 'enum' }
    | null
  const classifyColFilter = (key: string): ColFilterKind => {
    if (key.includes('.')) return { kind: 'text', path: key.split('.') }
    const rel = isM2OField(relations, collection, key)
    if (rel?.one_collection) {
      if (isSystemCol(rel.one_collection) && rel.one_collection !== 'nivaro_users') return null
      return { kind: 'in', target: rel.one_collection }
    }
    const at = aliasTargetByField[key]
    if (at) {
      if (at.kind === 'm2m') return { kind: 'in', target: at.target }
      const path = aliasPathByField[key]
      return path ? { kind: 'text', path: path.split('.') } : null
    }
    const f = fieldByName.get(key)
    if (!f) return null
    // Virtual computed fields have no physical column — not SQL-filterable.
    // Stored ones (computed_store) are real columns: filter/sort freely.
    if (f.computed_formula && !f.computed_store) {
      // Arithmetic / coalesce over the record's own columns compiles to SQL
      // on the server; anything else only exists after the rows are read.
      if (!f.sql_filterable) return null
      return f.sql_kind === 'number' ? { kind: 'num' } : { kind: 'text', path: [key] }
    }
    if (f.type === 'integer' || f.type === 'decimal' || f.type === 'float') return { kind: 'num' }
    if (f.type === 'boolean') return { kind: 'bool' }
    if (f.type === 'date' || f.type === 'datetime' || f.type === 'timestamp')
      return { kind: 'date' }
    if (f.interface === 'select-dropdown') return { kind: 'enum' }
    if (f.type === 'string' || f.type === 'text') return { kind: 'text', path: [key] }
    return null
  }
  const setColFilter = (key: string, v: ColFilterVal | null) =>
    setColFilters((s) => {
      const next = { ...s }
      if (v) next[key] = v
      else delete next[key]
      return next
    })
  /** "Filter to this value" from a right-clicked cell — routes through the
   *  column-filter machinery so each column kind keeps its own semantics. */
  const filterToCell = (m: NonNullable<typeof cellMenu>) => {
    const { key, row, cellText } = m
    const id = row.id as string | number
    if (key === '__state__') {
      const st = pipelineData?.instances?.[String(id)]
      if (!st?.state_key) return
      const cur = colFilters.__state__
      const existing = cur?.kind === 'state' ? cur.value : []
      setColFilter('__state__', { kind: 'state', value: [...new Set([...existing, st.state_key])] })
      return
    }
    const cls = classifyColFilter(key)
    if (!cls) return
    if (cls.kind === 'in') {
      const rel = isM2OField(relations, collection, key)
      const vals: Array<string | number> = rel
        ? row[key] != null
          ? [row[key] as string | number]
          : []
        : ((resolvedData?.rows?.[String(id)]?.[aliasPathByField[key]]?.ids ?? []) as Array<
            string | number
          >)
      if (vals.length === 0) return
      const cur = colFilters[key]
      const existing = cur?.kind === 'in' ? cur.value : []
      setColFilter(key, { kind: 'in', value: [...new Set([...existing, ...vals])] })
      return
    }
    if (cls.kind === 'enum') {
      if (row[key] == null || row[key] === '') return
      const cur = colFilters[key]
      const existing = cur?.kind === 'in' ? cur.value : []
      setColFilter(key, { kind: 'in', value: [...new Set([...existing, row[key] as string])] })
      return
    }
    if (cls.kind === 'text') {
      const v =
        key.includes('.') || key in aliasPathByField ? resolvedFor(id, key) : String(row[key] ?? '')
      if (v && v !== '—') setColFilter(key, { kind: 'text', value: v, path: cls.path })
      return
    }
    if (cls.kind === 'num') {
      if (row[key] == null || row[key] === '') return
      setColFilter(key, { kind: 'num', op: '_eq', value: String(row[key]) })
      return
    }
    if (cls.kind === 'bool') {
      if (row[key] == null) return
      setColFilter(key, { kind: 'bool', value: row[key] ? 'true' : 'false' })
      return
    }
    if (cls.kind === 'date') {
      const d = String(row[key] ?? '').slice(0, 10)
      if (d) setColFilter(key, { kind: 'date', value: `r:${d}..${d}` })
    }
    void cellText
  }
  /** Which cells can offer "Exclude" — value-equality kinds only. */
  const canExcludeCell = (key: string, row: Record<string, unknown>): boolean => {
    if (key === '__state__') return false
    const cls = classifyColFilter(key)
    if (!cls) return false
    if (cls.kind === 'in') return !!isM2OField(relations, collection, key) && row[key] != null
    if (cls.kind === 'enum' || cls.kind === 'num') return row[key] != null && row[key] !== ''
    if (cls.kind === 'text') return true
    return false
  }
  const excludeCell = (m: NonNullable<typeof cellMenu>) => {
    const { key, row, cellText } = m
    const id = row.id as string | number
    const cls = classifyColFilter(key)
    if (!cls) return
    let entry: (typeof cellExcludes)[number] | null = null
    const eid = `${key}:${Date.now().toString(36)}`
    if (cls.kind === 'in' && isM2OField(relations, collection, key) && row[key] != null) {
      entry = { id: eid, path: [key], op: '_neq', value: row[key], label: cellText, field: key }
    } else if ((cls.kind === 'enum' || cls.kind === 'num') && row[key] != null && row[key] !== '') {
      entry = { id: eid, path: [key], op: '_neq', value: row[key], label: cellText, field: key }
    } else if (cls.kind === 'text') {
      const v =
        key.includes('.') || key in aliasPathByField ? resolvedFor(id, key) : String(row[key] ?? '')
      if (v && v !== '—')
        entry = { id: eid, path: cls.path, op: '_ncontains', value: v, label: v, field: key }
    }
    if (entry) setCellExcludes((prev) => [...prev, entry])
  }
  const renderColFilter = (key: string) => {
    const cls = classifyColFilter(key)
    if (!cls) return null
    const cur = colFilters[key]
    if (cls.kind === 'in') {
      // Values on this page: an M2O column's FK per row, or an alias column's
      // resolved related ids.
      const pageIds = new Set<string | number>()
      const aliasPath = aliasPathByField[key]
      for (const r of rows as Array<Record<string, unknown>>) {
        if (aliasPath) {
          for (const id of (resolvedData?.rows?.[String(r.id)]?.[aliasPath]?.ids ?? []) as Array<
            string | number
          >)
            pageIds.add(id)
        } else if (r[key] != null && r[key] !== '' && typeof r[key] !== 'object') {
          pageIds.add(r[key] as string | number)
        }
      }
      return (
        <RelationColFilter
          target={cls.target}
          selected={cur?.kind === 'in' ? cur.value : []}
          onChange={(vals) => setColFilter(key, vals.length ? { kind: 'in', value: vals } : null)}
          preferIds={[...pageIds]}
        />
      )
    }
    if (cls.kind === 'enum')
      return (
        <EnumColFilter
          collection={collection}
          field={key}
          selected={cur?.kind === 'in' ? cur.value : []}
          onChange={(vals) => setColFilter(key, vals.length ? { kind: 'in', value: vals } : null)}
        />
      )
    if (cls.kind === 'text')
      return (
        <input
          value={cur?.kind === 'text' ? cur.value : ''}
          onChange={(e) =>
            setColFilter(
              key,
              e.target.value ? { kind: 'text', value: e.target.value, path: cls.path } : null
            )
          }
          placeholder='Filter…'
          aria-label={`Filter ${key}`}
          className='h-6 w-full min-w-[64px] rounded border border-slate-200 bg-white px-1.5 text-[11px] font-normal normal-case tracking-normal outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
        />
      )
    if (cls.kind === 'num') {
      const op = cur?.kind === 'num' ? cur.op : '_eq'
      const val = cur?.kind === 'num' ? cur.value : ''
      return (
        <span className='flex items-center gap-0.5'>
          <SimpleSelectXs
            value={op}
            onChange={(v) => setColFilter(key, { kind: 'num', op: v, value: val })}
            options={NUM_FILTER_OPS.map((o) => ({ value: o.value, label: o.label }))}
            ariaLabel={`Filter operator ${key}`}
          />
          <input
            type='number'
            value={val}
            onChange={(e) =>
              setColFilter(key, e.target.value ? { kind: 'num', op, value: e.target.value } : null)
            }
            aria-label={`Filter value ${key}`}
            className='h-6 w-full min-w-[52px] rounded border border-slate-200 bg-white px-1.5 text-[11px] font-normal outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
          />
        </span>
      )
    }
    if (cls.kind === 'bool')
      return (
        <SimpleSelectXs
          value={cur?.kind === 'bool' ? cur.value : ''}
          onChange={(v) =>
            setColFilter(key, v ? { kind: 'bool', value: v as 'true' | 'false' } : null)
          }
          options={[
            { value: '', label: 'All' },
            { value: 'true', label: 'Yes' },
            { value: 'false', label: 'No' }
          ]}
          ariaLabel={`Filter ${key}`}
          className='w-full'
        />
      )
    if (cls.kind === 'date')
      return (
        <DateColFilter
          value={cur?.kind === 'date' ? cur.value : ''}
          onChange={(v) => setColFilter(key, v ? { kind: 'date', value: v } : null)}
        />
      )
    return null
  }
  const anyColFilterable = effectiveColumns.some((k) => classifyColFilter(k) != null)
  const isNumericCol = (key: string) => {
    if (columnFormats[key]?.type === 'number') return true
    if (key.includes('.') || key in aliasPathByField) return false
    // Relation FKs are integers but render labels — never right-align those.
    if (isM2OField(relations, collection, key)) return false
    const t = fieldByName.get(key)?.type
    return t === 'integer' || t === 'decimal' || t === 'float'
  }
  /** A plain timestamp / date column (the CSV writes it sortable, army 11 N8). */
  const isDateCol = (key: string) => {
    if (key.includes('.') || key in aliasPathByField) return false
    const t = String(fieldByName.get(key)?.type ?? '').toLowerCase()
    return t === 'timestamp' || t === 'datetime' || t === 'date'
  }
  /** Apply a column's ColumnFormatConfig to a resolved display string
   *  (multi-value aware — preserves ', ' joins and '+N more'). */
  const fmtCell = (val: string, key: string, rowId?: unknown) => {
    const cfg = columnFormats[key]
    if (cfg?.type === 'count') {
      // Relation-count column (#142): count the related records, not their labels.
      const path = key.includes('.') ? key : aliasPathByField[key]
      const ids =
        rowId != null && path ? resolvedData?.rows?.[String(rowId)]?.[path]?.ids : undefined
      const n = countFromResolved(val === '—' ? '' : val, ids)
      return formatNumber(n)
    }
    return cfg && val && val !== '—' ? formatMultiValue(val, cfg) : val
  }
  /** Attachment columns (#193): a count column whose drill target is the
   *  files junction renders with a paperclip. */
  const isFilesCol = (key: string) => {
    const t = resolvedTargetFor(key)
    return !!t && (t === 'nivaro_files' || /_files$/.test(t))
  }

  // ── Saved views ───────────────────────────────────────────────────────────
  const { data: views = [], isFetched: viewsFetched } = useQuery({
    queryKey: ['cbv-views', collection],
    queryFn: () =>
      client
        .request<{ data: SavedView[] }>(get('/saved-views', { collection }))
        .then((r) => r.data ?? []),
    staleTime: 30_000
  })
  const invalidateViews = () => qc.invalidateQueries({ queryKey: ['cbv-views', collection] })
  // Live counts on the view pills (#2029): how many records match each view,
  // asked as the viewer (limit 1 — only the total matters). The live feed
  // invalidates ['cbv-view-count', collection] once a burst of changes settles.
  const viewCountQueries = useQueries({
    queries: views.slice(0, 12).map((v) => {
      const conds = filtersToConditions(v.filters ?? [])
      return {
        queryKey: ['cbv-view-count', collection, v.id, JSON.stringify(conds)],
        queryFn: () =>
          client
            .request<{ total?: number }>(
              get(`/items/${collection}`, {
                limit: 1,
                ...(conds.length > 0 ? { conditions: JSON.stringify(conds) } : {})
              })
            )
            .then((r) => (typeof r.total === 'number' ? r.total : null))
            .catch(() => null),
        enabled: !!collection && scopeGateOpen,
        staleTime: 60_000,
        retry: false,
        placeholderData: (prev: number | null | undefined) => prev
      }
    })
  })
  const viewCounts = new Map<number, number | null>()
  views.slice(0, 12).forEach((v, i) => {
    viewCounts.set(v.id, viewCountQueries[i]?.data ?? null)
  })
  // "N changed since you last opened this view" (realtime 2026-11-14, item 10): per person per
  // view, counted as the viewer — the view's own filter plus "changed by someone else since I
  // last opened it". Keys sit under ['cbv-view-count', collection] so the live feed's coalesced
  // re-count moves them with the totals. The open view itself carries no changed pill.
  const { data: viewOpened } = useQuery({
    queryKey: ['cbv-view-opened', collection],
    queryFn: () =>
      client
        .request<{ data: Record<string, string> }>(get('/saved-views/opened', { collection }))
        .then((r) => r.data ?? {})
        .catch(() => ({}) as Record<string, string>),
    enabled: !!collection && views.length > 0,
    staleTime: 60_000,
    retry: false
  })
  const viewChangedQueries = useQueries({
    queries: views.slice(0, 12).map((v) => {
      const since = viewOpened?.[String(v.id)] ?? ''
      const conds = viewChangedConditions(filtersToConditions(v.filters ?? []), since)
      return {
        queryKey: ['cbv-view-count', collection, v.id, 'changed', since, JSON.stringify(conds)],
        queryFn: () =>
          client
            .request<{ total?: number }>(
              get(`/items/${collection}`, { limit: 1, conditions: JSON.stringify(conds) })
            )
            .then((r) => (typeof r.total === 'number' ? r.total : null))
            .catch(() => null),
        enabled: !!collection && scopeGateOpen && !!since && v.id !== activeViewId,
        staleTime: 60_000,
        retry: false,
        placeholderData: (prev: number | null | undefined) => prev
      }
    })
  })
  const viewChanged = new Map<number, number>()
  views.slice(0, 12).forEach((v, i) => {
    const n = viewChangedQueries[i]?.data
    if (v.id !== activeViewId && viewOpened?.[String(v.id)] && typeof n === 'number' && n > 0)
      viewChanged.set(v.id, n)
  })
  // Opening a view stamps it (any way it opens: a click, the default, a link) and answers when it
  // was opened before; the rows that changed in between carry a quiet mark while it stays open.
  const viewClickRef = useRef(false)
  const viewStampRef = useRef<{ id: number; at: number; p: Promise<string | null> } | null>(null)
  const [viewHighlight, setViewHighlight] = useState<{ viewId: number; since: string } | null>(null)
  const activeViewKnown = activeViewId != null && views.some((v) => v.id === activeViewId)
  useEffect(() => {
    const id = activeViewId
    if (id == null || id <= 0 || !collection || !activeViewKnown) {
      setViewHighlight(null)
      return
    }
    const clicked = viewClickRef.current
    viewClickRef.current = false
    // One stamp per open: a re-run straight after (StrictMode, a views refetch) reuses it, or
    // the second stamp would answer the first one's time and nothing would be marked.
    const held = viewStampRef.current
    const p =
      held && held.id === id && Date.now() - held.at < 5000
        ? held.p
        : client
            .request<{ data?: { previous?: string | null } }>(
              // Only a click feeds the config review's "views nobody opens" (#2020).
              post(`/saved-views/${id}/opened`, clicked ? {} : { auto: true })
            )
            .then((r) => r?.data?.previous ?? null)
            .catch(() => null)
    viewStampRef.current = { id, at: held?.id === id ? held.at : Date.now(), p }
    let gone = false
    setViewHighlight(null)
    void p.then((previous) => {
      if (gone) return
      if (previous) setViewHighlight({ viewId: id, since: previous })
      void qc.invalidateQueries({ queryKey: ['cbv-view-opened', collection] })
    })
    return () => {
      gone = true
    }
  }, [activeViewId, activeViewKnown, collection, client, qc])
  const highlightSince =
    viewHighlight && viewHighlight.viewId === activeViewId ? viewHighlight.since : null
  const { data: viewChangedRows } = useQuery({
    queryKey: ['cbv-view-changed-rows', collection, highlightSince, pageIdsKey],
    queryFn: () => {
      const ids = pageIdsKey.split(',')
      return client
        .request<{ data: Array<{ id: unknown }> }>(
          get(`/items/${collection}`, {
            fields: 'id',
            limit: ids.length,
            conditions: JSON.stringify(
              viewChangedConditions([{ path: ['id'], op: '_in', value: ids }], highlightSince ?? '')
            )
          })
        )
        .then((r) => new Set((r.data ?? []).map((x) => String(x.id))))
        .catch(() => new Set<string>())
    },
    enabled: !!collection && !!highlightSince && pageIdsKey.length > 0,
    placeholderData: (prev) => prev,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false
  })
  const viewChangedSet = highlightSince ? viewChangedRows : undefined
  // Columns a view marks admin-only (Lines Ready): hidden from everyone else.
  const [columnAdminOnly, setColumnAdminOnly] = useState<Set<string>>(() => new Set())
  const applyView = (v: SavedView) => {
    setActiveViewId(v.id)
    const split = splitRiskFilter(v.filters ?? [])
    setFilters(split.filters)
    setRiskFilter(split.riskIds)
    setSort(v.sort ?? '')
    if (v.columns?.length) {
      const adminOnly = new Set(
        v.columns.filter((c) => typeof c !== 'string' && c.admin_only).map(viewColumnKey)
      )
      setColumnAdminOnly(adminOnly)
      const keys = v.columns.map(viewColumnKey).filter((k) => isAdmin || !adminOnly.has(k))
      const formulas: Record<string, string> = {}
      for (const c of v.columns)
        if (typeof c !== 'string' && c.formula && c.key.startsWith('__f:'))
          formulas[c.key] = c.formula
      setColumnFormulas(formulas)
      const valid = keys.filter(
        (k) => k.includes('.') || fieldByName.has(k) || k === IN_STEP_COLUMN || !!formulas[k]
      )
      if (valid.length > 0) setDisplayColumns(valid)
      const labels: Record<string, string> = {}
      const formats: Record<string, ColumnFormatConfig> = {}
      const pins: Record<string, 'left' | 'right'> = {}
      // Any pin entry — 'none' included — means the view states its pins
      // exactly; a view with none at all predates pins and keeps the default.
      let pinsStated = false
      const tints: Record<string, TintRule[]> = {}
      const widths: Record<string, number> = {}
      const aggs: Record<string, TotalFn> = {}
      for (const c of v.columns) {
        if (typeof c !== 'string' && c.label) labels[c.key] = c.label
        if (typeof c !== 'string' && c.format) formats[c.key] = c.format
        if (typeof c !== 'string' && c.pin) {
          pinsStated = true
          if (c.pin !== 'none') pins[c.key] = c.pin
        }
        if (typeof c !== 'string' && c.tint?.length) tints[c.key] = c.tint
        if (typeof c !== 'string' && c.width) widths[c.key] = c.width
        if (typeof c !== 'string' && isTotalFn(c.agg)) aggs[c.key] = c.agg
      }
      // The view's totals, under the person's own choices (which a view never replaces).
      setViewAggs(aggs)
      setColumnLabels(labels)
      setColumnFormats(formats)
      setColumnTints(tints)
      setColumnWidths(widths)
      setColumnPins(pinsStated ? pins : null)
    } else {
      setViewAggs({})
      setColumnPins(null)
    }
    setPage(1)
  }
  // "Default" = the collection's server-set default view when one exists,
  // else the built-in baseline (initialColumns / first-N fields).
  const clearView = () => {
    const def = views.find((v) => v.role_default) ?? views.find((v) => v.is_default)
    if (def) {
      applyView(def)
      return
    }
    setActiveViewId(null)
    setFilters([])
    setRiskFilter([])
    setSort(initialSort ?? '')
    setDisplayColumns(initialColumns ?? null)
    setColumnLabels({})
    setColumnFormulas({})
    setColumnFormats({})
    setViewAggs({})
    setColumnPins(null)
    setPage(1)
  }
  const viewState = () => ({
    // The pressed highlight pills ride along as one `$at_risk` filter entry.
    filters: [...filters, ...[riskFilterEntry(riskFilter, riskRules)].filter((f) => f !== null)],
    sort,
    columns: [
      ...effectiveColumns.map((k, i) => {
        const label = columnLabels[k]
        const format = columnFormats[k]
        // The first column is pinned left by default when a view states no
        // pins, so unpinning it has to be written down or it comes back.
        const pin: 'left' | 'right' | 'none' | undefined =
          effectivePins[k] ?? (i === 0 && columnPins !== null ? 'none' : undefined)
        const tint = columnTints[k]
        const width = columnWidths[k]
        // The totals on screen — only ones the list can show (never one it would drop).
        const agg = totalCols.includes(k) ? columnAggs[k] : undefined
        const formula = columnFormulas[k]
        if (
          !label &&
          !format &&
          !pin &&
          !tint?.length &&
          !width &&
          !agg &&
          !formula &&
          !columnAdminOnly.has(k)
        )
          return k
        return {
          key: k,
          ...(formula ? { formula } : {}),
          ...(label ? { label } : {}),
          ...(format ? { format } : {}),
          ...(pin ? { pin } : {}),
          ...(tint?.length ? { tint } : {}),
          ...(width ? { width } : {}),
          ...(agg ? { agg } : {}),
          ...(columnAdminOnly.has(k) ? { admin_only: true } : {})
        }
      }),
      // Synthetic columns (State/Owners/Actions) persist pins as pin-only
      // entries; applyView drops them from the display-column list.
      ...[
        '__state__',
        '__entered__',
        '__aging__',
        '__owners__',
        '__addendums__',
        '__fulfilment__',
        '__integrations__',
        '__tasks__',
        '__actions__'
      ]
        .filter((k) => effectivePins[k])
        .map((k) => ({ key: k, pin: effectivePins[k] }))
    ]
  })
  // Auto-apply the collection's server-set default view once per mount —
  // admin edits it via POST/PATCH /saved-views with is_default.
  useEffect(() => {
    if (defaultAppliedRef.current || views.length === 0 || nonHidden.length === 0) return
    defaultAppliedRef.current = true
    // A default for the viewer's role (#672) wins over the collection default.
    const def = views.find((v) => v.role_default) ?? views.find((v) => v.is_default)
    if (def && activeViewId == null) {
      applyView(def)
      // The default view landing on a restored list keeps the page Back returned to.
      if (restoredPage) setPage(restoredPage)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [views, nonHidden])
  // ── Export presets (#85): named server-side exports (xlsx/csv) ────────────
  const { data: exportPresets = [] } = useQuery<
    Array<{ id: number; name: string; config: { format: string } | null }>
  >({
    queryKey: ['cbv-export-presets', collection],
    queryFn: () =>
      client
        .request<{ data: Array<{ id: number; name: string; config: { format: string } | null }> }>(
          get('/export-presets', { collection })
        )
        .then((r) => r.data ?? []),
    staleTime: 60_000
  })
  const [presetName, setPresetName] = useState('')
  const saveExportPreset = async () => {
    if (!presetName.trim()) return
    await client.request(
      post('/export-presets', {
        collection,
        name: presetName.trim(),
        config: {
          format: 'xlsx',
          columns: effectiveColumns.map((k) => ({ key: k, label: columnLabel(k) }))
        },
        is_shared: true
      })
    )
    setPresetName('')
    void qc.invalidateQueries({ queryKey: ['cbv-export-presets', collection] })
  }
  // #2122 — a preset export asks the server first: a small one downloads at once through
  // GET …/run; a big (or usually slow) one runs as a background job — progress and Cancel in
  // the Jobs tray, the file downloads here when ready (and a notice carries the link). The
  // menu's "Background" sends it to the background whatever its size.
  const runExportPreset = (id: number, name: string, background: 'auto' | 'always' = 'auto') => {
    void client
      .request<{ data: { mode: 'instant'; rows: number | null } | StartedExportRun }>(
        post(`/export-presets/${id}/run-async`, {
          background,
          ...(appliedSearch ? { search: appliedSearch } : {}),
          ...(conditionsParam ? { conditions: conditionsParam } : {}),
          ...(sort ? { sort } : {})
        })
      )
      .then((r) => {
        const started = r.data
        if (isStartedExportRun(started)) {
          followExportRun(started, {
            read: () =>
              client
                .request<{ data: JobProgressPayload }>(get(`/export-runs/${started.run_id}`))
                .then((x) => x.data)
          })
          return
        }
        const params = new URLSearchParams()
        if (appliedSearch) params.set('search', appliedSearch)
        if (conditionsParam) params.set('conditions', conditionsParam)
        if (sort) params.set('sort', sort)
        downloadUrl(`/api/export-presets/${id}/run?${params.toString()}`)
      })
      .catch((e: unknown) =>
        toastError(e, `Could not start the “${name}” export`, {
          retry: () => runExportPreset(id, name, background)
        })
      )
  }

  // #3233 — the shared link's columns (labels, formats, pins, widths…) go through
  // the saved-view path once the collection's fields are known; filters, sort,
  // search and paging were already seeded into state so the first read is right.
  const sharedColumnsApplied = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot once fields land
  useEffect(() => {
    if (sharedColumnsApplied.current || !sharedLink || nonHidden.length === 0) return
    sharedColumnsApplied.current = true
    if (sharedLink.c?.length) {
      applyView({
        id: -1,
        name: '',
        user: '',
        is_shared: false,
        filters: (sharedLink.f ?? []) as unknown as ActiveFilter[],
        sort: sharedLink.s ?? null,
        columns: sharedLink.c as SavedViewColumn[]
      })
      setActiveViewId(null)
      setPage(sharedLink.p ?? 1)
    }
  }, [nonHidden])
  // The saved view the link was on: its pill shows active again once the views are in —
  // only a view this reader has (another person's private view is just its settings).
  const sharedViewApplied = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot once views + fields land
  useEffect(() => {
    if (sharedViewApplied.current || !sharedLink?.v || !viewsFetched) return
    if (!sharedColumnsApplied.current) return
    sharedViewApplied.current = true
    if (views.some((v) => v.id === sharedLink.v)) setActiveViewId(sharedLink.v)
  }, [views, viewsFetched, nonHidden])
  /** What "Copy link" puts in the URL — the view exactly as on screen. */
  const listLinkState = (): CbvLinkState => {
    const vs = viewState()
    return {
      ...(activeViewId != null && activeViewId > 0 ? { v: activeViewId } : {}),
      q: appliedSearch,
      f: vs.filters as unknown as Array<Record<string, unknown>>,
      s: sort,
      c: vs.columns as Array<string | Record<string, unknown>>,
      qf: appliedQuick,
      cf: colFilters as unknown as Record<string, Record<string, unknown>>,
      lc: linkConds,
      ex: cellExcludes as unknown as Array<Record<string, unknown>>,
      ...(groupBy ? { g: groupBy } : {}),
      ps: effPageSize,
      ...(page > 1 ? { p: page } : {}),
      ...(addendumsOnly ? { a: true } : {})
    }
  }

  // Send my view: the sender's own words for this view (saved view, filter chips, search) —
  // settings only, the recipient's list reads its rows as them.
  const sendViewSummary = (): string | null => {
    const parts: string[] = []
    const viewName = views.find((v) => v.id === activeViewId)?.name
    if (viewName) parts.push(viewName)
    for (const f of filters) {
      const c = filterChipText(f)
      parts.push(c.value ? `${c.field}: ${c.value}` : c.field)
    }
    if (appliedSearch) parts.push(`“${appliedSearch}”`)
    return parts.length ? parts.join(', ').slice(0, 160) : null
  }

  // #21 Back to the exact list — the list's state rides on the address (`?lv=`, replaced,
  // never pushed), so Back from a record, a crumb, a record's back arrow (efp-new reads the
  // address through LIST_ADDRESS_EVENT), a reload and a copied address bar all come back to
  // the same view, filters, search, sort, columns and page (the queue worklist's army 11
  // rule, now on every list). The state the list first SETTLED on (default view applied,
  // scope defaults seeded) keeps a clean address; a shared link is always written back.
  // Re-written after a drill sheet opens: that push carries the router's own, older address.
  const listSettled =
    scopeGateOpen &&
    nonHidden.length > 0 &&
    viewsFetched &&
    (defaultAppliedRef.current || views.length === 0)
  const urlBaselineRef = useRef<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: listLinkState reads exactly these values
  useEffect(() => {
    if (!listSettled || !collection) return
    const key = `cbv:${collection}`
    const state = listLinkState() as Record<string, unknown>
    const enc = encodeListLink(key, state)
    if (urlBaselineRef.current == null) {
      urlBaselineRef.current = sharedLink ? '' : enc
      if (!sharedLink) return
    }
    replaceListLinkParam(key, enc === urlBaselineRef.current ? null : state)
  }, [
    listSettled,
    collection,
    appliedSearch,
    filters,
    riskFilter,
    sort,
    displayColumns,
    columnLabels,
    columnFormats,
    columnWidths,
    columnPins,
    // Totals, tints and list formulas ride the address too: missing here, a reload re-applied
    // an address written before they changed (and the view pill came back active on it, so
    // its ↺ saved the stale totals over the view — 2026-11-14).
    columnAggs,
    columnTints,
    columnFormulas,
    appliedQuick,
    colFilters,
    linkConds,
    cellExcludes,
    groupBy,
    effPageSize,
    page,
    addendumsOnly,
    activeViewId,
    drillStack
  ])
  // …and the crumb / back link that returns here names what it showed:
  // "Back to Workflows · My open · page 3" (nav-trail setTrailDetail).
  const trailDetail = listTrailDetail({
    view: views.find((v) => v.id === activeViewId)?.name ?? null,
    search: appliedSearch,
    filters:
      filters.length +
      riskFilter.length +
      Object.entries(appliedQuick).filter(([k, v]) => v.length > 0 && !scopeSeededKeys.has(k))
        .length +
      Object.keys(colFilters).length +
      cellExcludes.length +
      linkConds.length +
      (addendumsOnly ? 1 : 0),
    page
  })
  useEffect(() => {
    if (listSettled) setTrailDetail(trailDetail)
  }, [listSettled, trailDetail])

  // A view saved with the totals on screen states them from now on: while it is the open
  // view, the person's choices that say the same follow it again (2026-11-14).
  const totalsOnScreen = (): Record<string, TotalFn> =>
    Object.fromEntries(totalCols.map((k) => [k, columnAggs[k] as TotalFn]))
  const adoptSavedTotals = (aggs: Record<string, TotalFn>) => {
    setViewAggs(aggs)
    updateTotalOverrides((o) => overridesAfterSave(o, aggs))
  }
  const saveView = useMutation({
    mutationFn: async () => {
      const aggs = totalsOnScreen()
      const r = await client.request<{ data: SavedView }>(
        post('/saved-views', { collection, name: saveName.trim(), ...viewState() })
      )
      return { r, aggs }
    },
    onSuccess: ({ r, aggs }) => {
      setSaveOpen(false)
      setSaveName('')
      setActiveViewId(r.data.id)
      adoptSavedTotals(aggs)
      invalidateViews()
    }
  })
  // The ↺ on a view pill overwrites it with what is on screen: spinner while
  // it saves, a check for a moment after, and a toast naming the view.
  const [viewJustSaved, setViewJustSaved] = useState<number | null>(null)
  const updateView = useMutation({
    mutationFn: async (id: number) => {
      const aggs = totalsOnScreen()
      await client.request(patch(`/saved-views/${id}`, viewState()))
      return { aggs }
    },
    onSuccess: ({ aggs }, id) => {
      if (id === activeViewId) adoptSavedTotals(aggs)
      invalidateViews()
      setViewJustSaved(id)
      setTimeout(() => setViewJustSaved((cur) => (cur === id ? null : cur)), 2000)
      const name = views.find((v) => v.id === id)?.name
      toast.success(name ? `Saved "${name}" with the current columns and filters` : 'View saved')
    },
    onError: (err) => toast.error(`Could not save the view: ${(err as Error).message}`)
  })
  const setDefaultView = useMutation({
    mutationFn: ({ id, on }: { id: number; on: boolean }) =>
      client.request(patch(`/saved-views/${id}`, { is_default: on })),
    onSuccess: invalidateViews
  })
  const setRoleDefault = useMutation({
    mutationFn: ({ id, role }: { id: number; role: string | null }) =>
      client.request(patch(`/saved-views/${id}`, { default_for_role: role })),
    onSuccess: invalidateViews,
    onError: (err) => toast.error(`Could not set the role default: ${(err as Error).message}`)
  })
  // "Set default" in the column picker: write the CURRENT state onto the
  // collection's is_default view (creating one named "Default" if none).
  const upsertDefault = useMutation({
    mutationFn: async () => {
      const def = views.find((v) => v.is_default)
      const aggs = totalsOnScreen()
      if (def)
        await client.request(patch(`/saved-views/${def.id}`, { ...viewState(), is_default: true }))
      else
        await client.request<{ data: SavedView }>(
          post('/saved-views', { collection, name: 'Default', is_default: true, ...viewState() })
        )
      return { aggs, id: def?.id ?? null }
    },
    onSuccess: ({ aggs, id }) => {
      if (id != null && id === activeViewId) adoptSavedTotals(aggs)
      setColsOpen(false)
      invalidateViews()
    }
  })
  const deleteRow = useMutation({
    mutationFn: (id: string | number) => client.request(del(`/items/${collection}/${id}`)),
    onSuccess: () => {
      toast.success('Moved to the trash')
      void qc.invalidateQueries({ queryKey: ['cbv-items', collection] })
    },
    // The server's own sentence (a submitted record is cancelled, not deleted — army 11 N12).
    onError: (err: unknown) =>
      toast.error(
        userErrorMessage(err, 'Could not delete this record'),
        errorToastOptions(err, { action: 'Delete' })
      )
  })
  const deleteView = useMutation({
    mutationFn: (id: number) => client.request(del(`/saved-views/${id}`)),
    onSuccess: (_d, id) => {
      if (activeViewId === id) clearView()
      invalidateViews()
    }
  })

  // ── View subscriptions — "tell me what enters this view" ──────────────────
  // Backed by /view-subscriptions (migration 209): the nightly digest diffs
  // the view's matched-id set and reports records that entered since the last
  // run. The bell on an active view pill toggles it.
  const { data: viewSubs = [] } = useQuery({
    queryKey: ['cbv-view-subs'],
    queryFn: () =>
      client
        .request<{ data: Array<{ id: number; view_id: number }> }>(get('/view-subscriptions'))
        .then((r) => r.data ?? [])
        .catch(() => []),
    staleTime: 60_000
  })
  const subForView = (viewId: number) => viewSubs.find((s) => s.view_id === viewId)
  const toggleViewSub = useMutation({
    mutationFn: async (viewId: number) => {
      const existing = subForView(viewId)
      if (existing) return client.request(del(`/view-subscriptions/${existing.id}`))
      return client.request(post('/view-subscriptions', { view_id: viewId, digest: 'daily' }))
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['cbv-view-subs'] })
  })

  // ── CSV export (current filter, every row up to the instance's browser_rows export limit,
  //    GET /export-limits; EXPORT_MAX_ROWS when that read fails) ───────────
  const exportCsv = async () => {
    if (exporting) return
    setExporting(true)
    // null = no limit on this instance; an older API (no route) keeps the built-in cap.
    const maxRows = await client
      .request<{ data?: { browser_rows?: number | null } }>(get('/export-limits'))
      .then((r) => {
        const v = r?.data?.browser_rows
        if (v === null) return Number.POSITIVE_INFINITY
        return Number(v) > 0 ? Number(v) : EXPORT_MAX_ROWS
      })
      .catch(() => EXPORT_MAX_ROWS)
    // A row in the Jobs tray: rows read of the total, Cancel between reads (#2122 follow-up).
    // It keeps going when the person moves to another page of the app.
    const job = startLocalExport(
      (meta as { display_name?: string | null } | undefined)?.display_name || titleCase(collection),
      total > 0 ? Math.min(total, maxRows) : null
    )
    const stop = () => throwIfCancelled(job.signal)
    try {
      // Paged to the end: one list read serves 1,000 rows, whatever it asks.
      const { rows: all, truncated } = await readExportRows((offset, limit) => {
        stop()
        return client
          .request<ListPage>(
            get(`/items/${collection}`, {
              limit,
              offset,
              ...(appliedSearch ? { search: appliedSearch } : {}),
              sort: stableSort(sort),
              ...(conditionsParam ? { conditions: conditionsParam } : {})
            })
          )
          .then((page) => {
            job.progress(offset + (page.data?.length ?? 0))
            return page
          })
      }, maxRows)
      stop()
      job.progress(all.length, all.length, 'Reading related values')
      const cols = effectiveColumns
      // Plain M2O columns export what the table shows (the target's display
      // template, a person's name), never the raw key.
      const m2oSpecs: M2OLabelSpec[] = []
      const userCols: string[] = []
      for (const c of cols) {
        if (c.includes('.') || c.startsWith('__') || c in aliasPathByField) continue
        const target = isM2OField(relations, collection, c)?.one_collection
        if (!target) continue
        if (USER_SYSTEM_COLS.has(target)) {
          userCols.push(c)
          continue
        }
        if (isSystemCol(target)) continue
        const tm = await qc
          .fetchQuery({
            queryKey: ['cbv-collection-meta', target],
            queryFn: () =>
              client
                .request<{ data: CollectionMeta }>(get(`/collections/${target}`))
                .then((r) => r.data),
            staleTime: 10 * 60_000
          })
          .catch(() => undefined)
        m2oSpecs.push({
          column: c,
          template: tm?.display_template ?? null,
          labelField: labelFieldFor(tm)
        })
      }
      // Related-value columns for EVERY exported row, chunked to the
      // resolve-paths caps (500 ids, 20 paths a call).
      const paths = [...new Set([...resolveList, ...m2oSpecs.flatMap(m2oLabelPaths)])]
      const exportResolved = await resolveAllPaths(
        all.map((r) => String(r.id)),
        paths,
        (ids, chunkPaths) =>
          // A cancelled export stops asking (the chunk reads blank; the file is never written).
          job.signal.aborted
            ? Promise.resolve({} as ResolvedRows)
            : client
                .request<{ data: { rows: ResolvedRows } }>(
                  get(`/items/${collection}/resolve-paths`, {
                    ids: ids.join(','),
                    paths: chunkPaths.join(',')
                  })
                )
                .then((r) => r.data?.rows ?? {})
      )
      const userIds = [
        ...new Set(
          userCols.flatMap((c) => all.map((r) => r[c]).filter((v) => v != null && v !== ''))
        )
      ].map(String)
      const userNames = new Map<string, string>()
      await Promise.all(
        userIds.map((id) =>
          loadUserCard(client, id)
            .then((card) => userNames.set(id.toUpperCase(), userLabel(card, id)))
            .catch(() => userNames.set(id.toUpperCase(), id))
        )
      )
      const m2oByCol = new Map(m2oSpecs.map((m) => [m.column, m]))
      const userColSet = new Set(userCols)
      const esc = (v: unknown) => {
        const s = v == null ? '' : String(typeof v === 'object' ? JSON.stringify(v) : v)
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
      }
      const cellFor = (r: Record<string, unknown>, c: string) => {
        const cfg = columnFormats[c]
        if (c === IN_STEP_COLUMN) {
          // Known for the rows the list has read the steps of (the page on screen).
          const inst = pipelineData?.instances?.[String(r.id)]
          return inst && !inst.completed_at
            ? (inStepText(inst.state_label, inst.entered_at, Date.now()) ?? '')
            : ''
        }
        if (c.startsWith('__f:')) {
          const f = columnFormulas[c]
          const num = f
            ? evaluateNumeric(f, (ref) => {
                const v = ref.includes('.')
                  ? exportResolved[String(r.id)]?.[ref]?.value
                  : (r as Record<string, unknown>)[ref]
                return typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v
              })
            : null
          return num == null ? '' : Math.round(num * 100) / 100
        }
        if (c.includes('.') || c in aliasPathByField) {
          const path = c.includes('.') ? c : aliasPathByField[c]
          const v = exportResolved[String(r.id)]?.[path]?.value ?? ''
          return cfg && v ? formatMultiValue(v, cfg) : v
        }
        const v = r[c]
        const m2o = m2oByCol.get(c)
        if (m2o && v != null && v !== '') return m2oLabel(m2o, exportResolved[String(r.id)]) || v
        if (userColSet.has(c) && v != null && v !== '')
          return userNames.get(String(v).toUpperCase()) ?? v
        // Numbers and dates stay what a spreadsheet can sum and sort (army 11 N8).
        if (v != null && v !== '' && (cfg?.type === 'number' || isNumericCol(c)))
          return csvNumber(v)
        if (v != null && v !== '' && (cfg?.type === 'datetime' || isDateCol(c)))
          return csvDateTime(v)
        if (c === 'id') return friendlyIdOf(meta, r) ?? v
        return cfg && v != null ? formatValue(String(v), cfg) : v
      }
      // The columns on screen, in their order — the State / Owners / Aging …
      // columns included; never the row's internal id (army 11 N8).
      const exportCols = orderedCols.filter((c) => c.kind !== 'actions')
      const kinds = new Set(
        exportCols.filter((c) => c.kind !== 'data' && c.kind !== 'formula').map((c) => c.kind)
      ) as Set<CbvVirtualKind>
      const ids = all.map((r) => String(r.id))
      stop()
      const extras = await readExportExtras(ids, kinds, {
        instances: (chunk) =>
          client
            .request<{ data: PipelineInstancesMap | null }>(
              get(`/pipelines/instances/${collection}`, { ids: chunk.join(',') })
            )
            .then((r) => r.data?.instances ?? {}),
        owners: (chunk) =>
          client
            .request<{ data: Record<string, Array<{ id: string; name: string }>> }>(
              post(`/pipelines/instance/${collection}/owners/batch`, { ids: chunk })
            )
            .then((r) => r.data ?? {}),
        addendums: (chunk) =>
          client
            .request<{ data: Record<string, AddendumSummaryEntry> }>(
              post('/addendums/summary', { collection, ids: chunk })
            )
            .then((r) => r.data ?? {}),
        integrations: (chunk) =>
          client
            .request<{ data: Record<string, Array<{ api: string; outcome: string }>> }>(
              post('/integration-obligations/summary', { collection, ids: chunk })
            )
            .then((r) => r.data ?? {}),
        tasks: (chunk) =>
          client
            .request<{ data: Record<string, { open: number; overdue: number }> }>(
              post('/tasks/counts', { collection, ids: chunk })
            )
            .then((r) => r.data ?? {})
      })
      // A collection with no friendly id keeps its id (it IS what people quote);
      // one with a friendly id leads with it when it is not already a column.
      const friendlyField = friendlyIdFieldOf(meta)
      const lead: Array<{ header: string; cell: (r: Record<string, unknown>) => unknown }> =
        !friendlyField
          ? cols.includes('id')
            ? []
            : [{ header: 'ID', cell: (r) => r.id }]
          : cols.includes(friendlyField) || cols.includes('id')
            ? []
            : [{ header: columnLabel(friendlyField), cell: (r) => r[friendlyField] }]
      const headerOf = (c: CbvColDesc) =>
        c.kind === 'data' || c.kind === 'formula'
          ? columnLabel(c.key)
          : c.kind === 'fulfilment' && bcFulfilment?.label
            ? `${bcFulfilment.label} shipped`
            : VIRTUAL_HEADERS[c.kind as CbvVirtualKind]
      const now = Date.now()
      const lines = [
        [...lead.map((l) => l.header), ...exportCols.map(headerOf)].map(esc).join(','),
        ...all.map((r) =>
          [
            ...lead.map((l) => l.cell(r)),
            ...exportCols.map((c) =>
              c.kind === 'data' || c.kind === 'formula'
                ? cellFor(r, c.key)
                : virtualExportCell(c.kind as CbvVirtualKind, String(r.id), extras, r, {
                    now,
                    fulfilment: bcFulfilment
                  })
            )
          ]
            .map(esc)
            .join(',')
        )
      ]
      // Past the stated ceiling the file itself says it is not everything.
      if (truncated) {
        lines.push('')
        lines.push(
          esc(
            `First ${all.length.toLocaleString()} of ${total.toLocaleString()} rows — narrow the filter to export the rest`
          )
        )
      }
      // Opt-in watermark (collection setting): the file itself says who
      // exported it and when — the audit row alone can't travel with the CSV.
      if ((meta as { export_watermark?: boolean } | undefined)?.export_watermark) {
        lines.push('')
        lines.push(
          esc(`Exported ${new Date().toISOString()} · ${all.length} rows · ${collection} · Nivaro`)
        )
      }
      // Data-egress audit — fire-and-forget; the download must not wait on it.
      void client
        .request(
          post('/activity/export-log', {
            collection,
            row_count: all.length,
            format: 'csv',
            filters: conditionsParam ? JSON.parse(conditionsParam) : undefined
          })
        )
        .catch(() => {})
      stop()
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      // Export filename templates (#412): browser_config.export_filename with
      // {{collection}} / {{view}} / {{date}} tokens.
      const tmpl = (bc as { export_filename?: string }).export_filename
      const viewName = views.find((v) => v.id === activeViewId)?.name ?? 'all'
      a.download = tmpl
        ? `${tmpl
            .replace(/\{\{\s*collection\s*\}\}/g, collection)
            .replace(/\{\{\s*view\s*\}\}/g, viewName)
            .replace(/\{\{\s*date\s*\}\}/g, localYmd())
            .replace(/[^A-Za-z0-9 ._-]/g, '')}.csv`
        : `${collection}.csv`
      a.click()
      // Revoked after the browser has taken the download, not under it.
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      job.finish(
        `${truncated ? 'First ' : ''}${all.length.toLocaleString()} ${all.length === 1 ? 'row' : 'rows'} · ${a.download}`
      )
      if (truncated)
        toast.warning(`Exported the first ${all.length.toLocaleString()} rows`, {
          description: `${total.toLocaleString()} match — narrow the filter to export the rest.`
        })
    } catch (err) {
      if (err instanceof ExportCancelledError || job.signal.aborted) job.cancelled()
      else job.fail(err)
    } finally {
      setExporting(false)
    }
  }

  // Hover prefetch (#210, #2448, #3230): resting on a row (or focusing it) warms the record
  // page's readOne AND its layout so opening it paints instantly; leaving the row before
  // pressing it cancels what has not been picked up. The shared limiter keeps at most two in
  // flight and the per-minute budget caps a sweeping cursor.
  const rowIntent = (id: unknown) => {
    const group = `record:${collection}:${String(id)}`
    return intentProps(group, () => prefetchRecord(qc, client, collection, String(id), { group }))
  }
  // A row opens like a link (army 8 b14: rows had no link — no keyboard open, no Cmd/
  // middle-click new tab): Enter opens it, Cmd/Ctrl-click and middle-click open the
  // record's own address in a new tab (Shift-click is left alone — on a list with bulk
  // selection people expect it to extend a selection, army8 review M9). Clicks inside a
  // cell control (a checkbox, a filter chip, a menu) stop at that control as before.
  // ONE row is in the tab order (roving tab stop, see tabRowKey): Tab reaches the list
  // once and moves on to the pager; Arrow Up/Down, Home and End move between rows.
  const rowOpenProps = (id: string | number) => {
    const intent = rowIntent(id)
    return {
      ...intent,
      tabIndex: String(id) === tabRowKey ? 0 : -1,
      'data-row-open': '',
      onFocus: (e: React.FocusEvent<HTMLElement>) => {
        intent.onFocus()
        if (e.target === e.currentTarget) setRowFocusKey(String(id))
      },
      onClick: (e: React.MouseEvent<HTMLElement>) => {
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault()
          window.open(urlFor({ collection, itemId: String(id) }), '_blank', 'noopener')
          return
        }
        openRow(id)
      },
      onAuxClick: (e: React.MouseEvent<HTMLElement>) => {
        if (e.button !== 1) return
        e.preventDefault()
        window.open(urlFor({ collection, itemId: String(id) }), '_blank', 'noopener')
      },
      onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter') {
          e.preventDefault()
          openRow(id)
          return
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        const rows = [
          ...(e.currentTarget.parentElement?.querySelectorAll<HTMLElement>(
            ':scope > [data-row-open]'
          ) ?? [])
        ]
        const to = rowFocusTarget(rows.length, rows.indexOf(e.currentTarget), e.key)
        const next = to === null ? null : rows[to]
        if (next) {
          next.focus()
          next.scrollIntoView?.({ block: 'nearest' })
        }
      }
    }
  }
  const openRow = (id: string | number) => {
    if (searchLogRef.current?.key === `${collection}\u0000${appliedSearch}`) {
      void logSearchOpen(client, searchLogRef.current.id, {
        type: 'record',
        collection,
        item: id === 'new' ? null : id
      })
    }
    // Keep the page's order so the record can offer Previous / Next in list, and the list can
    // mark this row when the person comes back (realtime #16).
    if (id !== 'new')
      noteListOpen({
        list: `cbv:${collection}`,
        label: meta?.display_name ?? titleCase(collection),
        rows: rows.map((r) => ({ collection, id: String(r.id) })),
        opened: { collection, id: String(id) },
        entry: ensureHistoryKey(),
        // The whole list's count and where this page starts, so the record says "3 of 49",
        // never the page size (rt-nav review). A grouped list holds every row it shows.
        ...(totalUnknown ? {} : { total, totalApprox }),
        offset: groupBy || aiResult ? 0 : (page - 1) * effPageSize
      })
    if (onOpenItem) onOpenItem(id)
    else openTarget({ collection, itemId: String(id) })
  }

  const nextSort = (field: string) => {
    // Sort by label (#396): an M2O column sorts by the TARGET's display label
    // (server LEFT-JOIN dotted sort), never the raw FK id — ordering by id is
    // meaningless to a reader. Falls back to the FK when no label resolves.
    const rel = isM2OField(relations, collection, field)
    const applyCycle = (key: string) => {
      setSort(nextSortValue(sort, key, bc.default_sort ?? ''))
      setPage(1)
    }
    if (rel?.one_collection && !isSystemCol(rel.one_collection)) {
      const target = rel.one_collection
      void qc
        .fetchQuery({
          queryKey: queryKeys.collectionMeta(target),
          queryFn: () =>
            client
              .request<{
                data: {
                  display_template?: string | null
                  fields?: Array<{ field: string; type?: string }>
                }
              }>(get(`/collections/${target}`))
              .then((r) => r.data),
          staleTime: 60_000
        })
        .then((meta2) => {
          const tmpl = meta2?.display_template ?? ''
          const plain = tmpl.match(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/)?.[1]
          const names = (meta2?.fields ?? []).map((f) => f.field)
          const labelField =
            (plain && names.includes(plain) ? plain : null) ??
            names.find((n) =>
              ['name', 'title', 'label', 'short_name', 'subject'].includes(n.toLowerCase())
            ) ??
            null
          applyCycle(labelField ? `${field}.${labelField}` : field)
        })
        .catch(() => applyCycle(field))
      return
    }
    applyCycle(field)
  }

  const allSelected = rows.length > 0 && rows.every((r) => selectedIds.includes(r.id as string))
  const toggleAll = () =>
    setSelectedIds(
      allSelected
        ? selectedIds.filter((id) => !rows.some((r) => r.id === id))
        : [...new Set([...selectedIds, ...rows.map((r) => r.id as string | number)])]
    )
  const toggleRow = (id: string | number) =>
    setSelectedIds((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))

  // ── The selection, watched while it is held (rt8 items 5–7, lib/selection-watch.ts) ──────
  const selectionKeys = useMemo(
    () => (bulkMode && collection ? selectedIds.map((id) => selKey(collection, String(id))) : []),
    [bulkMode, collection, selectedIds]
  )
  const selPicks = useSelectionPicks(selectionKeys)
  const selMarks = useSelectionLiveMarks(collection ? [collection] : [], selPicks.picks)
  // A bulk form (move, delete, message…) is open: check every selected row once, not only
  // the ones a live event marked (live updates Off sends no marks).
  const [bulkFormOpen, setBulkFormOpen] = useState(false)
  const selCheckKeys = useMemo(
    () => (bulkFormOpen ? selectionKeys : selectionKeys.filter((k) => selMarks.marked.has(k))),
    [bulkFormOpen, selectionKeys, selMarks.marked]
  )
  const selChanges = useSelectionChanges(selCheckKeys, selPicks.picks)
  const selChangedRows = selChanges.rows.filter((r) => selPicks.picks.has(r.key))
  const selLocks = useRowLocks(
    bulkMode ? collection : null,
    bulkMode ? selectedIds.map(String) : [],
    lockTick
  )
  const selOpen: OpenInput[] = selectionKeys
    .map((key) => {
      const id = key.slice(collection.length + 1)
      const v = rowViewers[rowPresenceKey(collection, id)]
      const lock = selLocks.get(id)
      return {
        key,
        viewerIds: v?.ids ?? [],
        viewerCount: v?.count ?? 0,
        lockName: lock && !lock.is_mine ? (lock.locked_by_name ?? 'someone') : null
      }
    })
    .filter((o) => o.viewerCount > 0 || !!o.lockName)
  const selRows = useSelectedRowMemory(
    rows as Array<Record<string, unknown>>,
    (r) => String(r.id),
    bulkMode ? selectedIds.map(String) : []
  )
  // The sums: the columns the totals row sums, else the money / decimal columns on screen.
  const sumCols = (() => {
    const summed = effectiveColumns.filter(
      (k) =>
        columnAggs[k] === 'sum' && (isNumericCol(k) || k.startsWith('__f:')) && !k.includes('.')
    )
    if (summed.length) return summed
    return effectiveColumns
      .filter((k) => {
        if (k.includes('.') || k === 'id' || k.startsWith('__')) return false
        if (columnFormats[k]?.type === 'number' && columnFormats[k]?.prefix === '$') return true
        const t = fieldByName.get(k)?.type
        return (t === 'decimal' || t === 'float') && !isM2OField(relations, collection, k)
      })
      .slice(0, 2)
  })()
  const selSums = selectionSums(selRows, sumCols, (r, k) =>
    k.startsWith('__f:') ? formulaValue(r, k) : r[k]
  )

  // Select every row the CURRENT filters match, not just this page (#77) —
  // an id-only fetch capped at 2000 so the selection stays a real id list the
  // existing bulk endpoints already understand.
  const SELECT_ALL_CAP = 2000
  const [selectingAll, setSelectingAll] = useState(false)
  const selectAllMatching = async () => {
    setSelectingAll(true)
    try {
      const res = await client.request<{ data: Array<{ id: string | number }> }>(
        get(`/items/${collection}`, {
          limit: SELECT_ALL_CAP,
          fields: 'id',
          ...(appliedSearch ? { search: appliedSearch } : {}),
          ...(conditionsParam ? { conditions: conditionsParam } : {})
        })
      )
      setSelectedIds(res.data.map((r) => r.id))
    } finally {
      setSelectingAll(false)
    }
  }

  const start = total === 0 && !totalUnknown ? 0 : (page - 1) * effPageSize + 1
  const end = totalUnknown
    ? (page - 1) * effPageSize + rows.length
    : Math.min(page * effPageSize, total)
  const hasPipeline = !!pipelineData?.instances
  const extraCols = (enableCheckboxes ? 1 : 0) + (hasPipeline ? 2 : 0) + (enableActions ? 1 : 0)

  // ── Pinned-column layout ───────────────────────────────────────────────────
  // Left-pinned columns render first (checkbox always hard-left), right-pinned
  // last; sticky offsets come from live header-cell width measurement.
  type CbvColDesc = {
    key: string
    kind:
      | 'data'
      | 'state'
      | 'entered'
      | 'aging'
      | 'owners'
      | 'addendums'
      | 'fulfilment'
      | 'integrations'
      | 'tasks'
      | 'actions'
      | 'formula'
      | 'in_step'
  }
  const baseColDescs: CbvColDesc[] = [
    ...effectiveColumns.map((k) =>
      k.startsWith('__f:')
        ? { key: k, kind: 'formula' as const }
        : k === IN_STEP_COLUMN
          ? { key: k, kind: 'in_step' as const }
          : { key: k, kind: 'data' as const }
    ),
    ...(hasPipeline
      ? [
          { key: '__state__', kind: 'state' as const },
          // When the record entered its current state, and how long it has
          // sat there (the queue's Last State Change and Aging).
          { key: '__entered__', kind: 'entered' as const },
          { key: '__aging__', kind: 'aging' as const },
          { key: '__owners__', kind: 'owners' as const }
        ]
      : []),
    ...(addendumsEnabled ? [{ key: '__addendums__', kind: 'addendums' as const }] : []),
    ...(bcFulfilment ? [{ key: '__fulfilment__', kind: 'fulfilment' as const }] : []),
    ...(integrationsEnabled ? [{ key: '__integrations__', kind: 'integrations' as const }] : []),
    ...(tasksUsed ? [{ key: '__tasks__', kind: 'tasks' as const }] : []),
    ...(enableActions ? [{ key: '__actions__', kind: 'actions' as const }] : [])
  ]
  const pinCellRefs = useRef(new Map<string, HTMLTableCellElement>())
  const [pinWidths, setPinWidths] = useState<Record<string, number>>({})
  // Measure every render, set state only on real change — offsets stay correct
  // as data/labels change column widths.
  useLayoutEffect(() => {
    const next: Record<string, number> = {}
    for (const [k, el] of pinCellRefs.current) {
      // getBoundingClientRect, not offsetWidth: the latter rounds to an integer,
      // and table cells lay out at fractional widths. Summing rounded widths
      // drifts the pin offset a fraction of a pixel off the real edge, which
      // opens a hairline between two adjacent pinned columns for the scrolled
      // content to show through.
      if (el?.isConnected) next[k] = el.getBoundingClientRect().width
    }
    const keys = new Set([...Object.keys(next), ...Object.keys(pinWidths)])
    for (const k of keys) {
      if (Math.abs((next[k] ?? -1) - (pinWidths[k] ?? -1)) > 0.5) {
        setPinWidths(next)
        return
      }
    }
  })
  // The table's visible width, for fitting the pins (re-measured on resize).
  const [tableViewport, setTableViewport] = useState(0)
  const viewportRo = useRef<{ el: Element | null; ro: ResizeObserver | null }>({
    el: null,
    ro: null
  })
  useLayoutEffect(() => {
    const el = tableScrollRef.current
    const w = el?.clientWidth ?? 0
    if (Math.abs(w - tableViewport) > 1) setTableViewport(w)
    if (viewportRo.current.el === el || typeof ResizeObserver === 'undefined') return
    viewportRo.current.ro?.disconnect()
    const ro = el ? new ResizeObserver(() => setTableViewport(el.clientWidth)) : null
    if (el && ro) ro.observe(el)
    viewportRo.current = { el: el ?? null, ro }
  })
  useEffect(() => () => viewportRo.current.ro?.disconnect(), [])
  // Pins that cover too much of a narrow desktop table leave Name out of sight (1280 px):
  // right-hand pins keep at most 45% of the visible width (Owners gives way first, then
  // data columns, then State), all pins at most 60% (lib/table-pins.ts). Phones pin only the
  // identifier (layoutPins). Dropped columns keep their place and scroll.
  if (!compactPins && tableViewport > 0) {
    const fit = fitPins(
      baseColDescs.filter((c) => layoutPins[c.key] === 'left').map((c) => c.key),
      // Kept from the end of this list inward: Actions, then State (what a row is waiting
      // on), then data columns; Owners gives way first (often "—" on a whole page).
      baseColDescs
        .filter((c) => layoutPins[c.key] === 'right')
        .map((c) => c.key)
        .sort((a, b) => rightKeepRank(a) - rightKeepRank(b)),
      (k) => pinWidths[k] ?? 120,
      enableCheckboxes ? (pinWidths.__checkbox__ ?? 52) : 0,
      tableViewport,
      { rightShare: 0.45 }
    )
    fittedPins = Object.fromEntries([
      ...fit.left.map((k) => [k, 'left' as const]),
      ...fit.right.map((k) => [k, 'right' as const])
    ])
  }
  const orderedCols: CbvColDesc[] = [
    ...baseColDescs.filter((c) => pinOf(c.key) === 'left'),
    ...baseColDescs.filter((c) => !pinOf(c.key)),
    ...baseColDescs.filter((c) => pinOf(c.key) === 'right')
  ]
  // #3229 — the loading rows take the real columns' shapes (dates date-wide, numbers right).
  const skeletonCols: SkeletonColumn[] = orderedCols.map((c) => {
    if (c.kind === 'data') {
      const f = fieldByName.get(c.key.split('.')[0])
      return { key: c.key, shape: shapeForField(f?.type, f?.interface) }
    }
    return { key: c.key, shape: CBV_KIND_SHAPE[c.kind] ?? 'short' }
  })
  // Which columns make sense as group headers: the State pill, resolved
  // relation columns (already display labels), and plain non-FK data columns.
  // Raw M2O FK columns are excluded — the header would show an internal id;
  // add the resolved related column and group by that instead.
  const groupableCols: Array<{ key: string; label: string }> = [
    ...(hasPipeline ? [{ key: '__state__', label: 'State' }] : []),
    ...effectiveColumns
      .filter((k) => isResolvedCol(k) || !isM2OField(relations, collection, k))
      .map((k) => ({ key: k, label: columnLabel(k) }))
  ]
  const groupValueOf = (row: Record<string, unknown>): string => {
    if (!groupBy) return ''
    const id = row.id as string | number
    if (groupBy === '__state__') {
      const st = pipelineData?.instances?.[String(id)]
      return st?.state_label ?? st?.state_key ?? '(no state)'
    }
    if (isResolvedCol(groupBy)) return resolvedFor(id, groupBy) || '(empty)'
    const v = row[groupBy]
    if (v === null || v === undefined || v === '') return '(empty)'
    if (typeof v === 'boolean') return v ? 'Yes' : 'No'
    return fmtCell(String(v), groupBy) || String(v)
  }
  type CbvEntry =
    | { kind: 'header'; gkey: string; label: string; count: number }
    | { kind: 'row'; row: Record<string, unknown> }
  // Grouped (round 9 #16): the counts follow the data at once; a row whose grouping field
  // changed glides to its new group — unless the pointer or focus rests in the list, then the
  // arrangement holds (lib/live-groups.ts) and the row says where it is going.
  const groupedNext = (() => {
    if (!groupBy) return []
    const buckets = new Map<string, Array<Record<string, unknown>>>()
    for (const row of rows) {
      const g = groupValueOf(row)
      const arr = buckets.get(g) ?? []
      arr.push(row)
      buckets.set(g, arr)
    }
    const keys = [...buckets.keys()].sort((a, b) => {
      if (a === '(empty)') return 1
      if (b === '(empty)') return -1
      return a.localeCompare(b, undefined, { numeric: true })
    })
    return keys.map((g) => {
      const bucket = buckets.get(g) ?? []
      return { key: g, count: bucket.length, rows: collapsedGroups.has(g) ? [] : bucket }
    })
  })()
  const groupsResetKey = `${JSON.stringify(itemsKeyRef.current)}|${groupBy}|${[...collapsedGroups].join('\u0001')}`
  const steadyGroups = useSteadyGroups(groupedNext, (r) => String(r.id), rowChanges.rootRef, {
    enabled: !!groupBy && !aiResult,
    resetKey: groupsResetKey
  })
  const rowGone = (k: string) => steadyRows.isGone(k) || steadyGroups.isGone(k)
  const renderList: CbvEntry[] = (() => {
    if (!groupBy) return steadyRows.rows.map((row) => ({ kind: 'row' as const, row }))
    const out: CbvEntry[] = []
    for (const g of steadyGroups.groups) {
      out.push({ kind: 'header', gkey: g.key, label: g.key, count: g.group?.count ?? 0 })
      for (const row of g.rows) out.push({ kind: 'row', row })
    }
    return out
  })()
  useRowGlide(
    rowChanges.rootRef,
    renderList
      .map((e) => (e.kind === 'header' ? `\u00a7${e.gkey}` : String(e.row.id)))
      .join('\u0001'),
    { enabled: !!groupBy && !aiResult, resetKey: groupsResetKey }
  )
  // The row that holds the list's one tab stop: the last row focused while it is still
  // listed, else the first row (army8 review M9: every row was a Tab stop, 50 before the pager).
  const [rowFocusKey, setRowFocusKey] = useState<string | null>(null)
  const tabRowKey = tabStopRowKey(renderList, rowFocusKey)

  const leftPinnedKeys = orderedCols.filter((c) => pinOf(c.key) === 'left').map((c) => c.key)
  const rightPinnedKeys = orderedCols.filter((c) => pinOf(c.key) === 'right').map((c) => c.key)

  const CHECKBOX_W = 52
  /**
   * Offsets FLOOR on both sides so adjacent pinned cells overlap by a sub-pixel
   * instead of meeting exactly — meeting on a fractional boundary is what let a
   * sliver of the scrolling content show between them. Both are floor because
   * the offset always measures from the container edge the cells stack away
   * from: a smaller `left` starts the cell earlier, and a smaller `right` ends
   * it further right, so in both directions less offset means more overlap with
   * the neighbour. The overlap is invisible — both paint the same opaque row
   * background.
   */
  const pinOffset = (key: string): number => {
    const pin = pinOf(key)
    if (pin === 'left') {
      let x = enableCheckboxes ? (pinWidths.__checkbox__ ?? CHECKBOX_W) : 0
      for (const k of leftPinnedKeys) {
        if (k === key) break
        x += pinWidths[k] ?? 0
      }
      return Math.floor(x)
    }
    let x = 0
    for (const k of [...rightPinnedKeys].reverse()) {
      if (k === key) break
      x += pinWidths[k] ?? 0
    }
    return Math.floor(x)
  }
  /** Sticky class + inline offset for a pinned column's cells. */
  const pinCls = (key: string, z: string, bg: string): string => {
    const pin = pinOf(key)
    if (!pin) return ''
    const seam =
      pin === 'left' && leftPinnedKeys[leftPinnedKeys.length - 1] === key
        ? 'border-r border-slate-200 dark:border-slate-700'
        : pin === 'right' && rightPinnedKeys[0] === key
          ? 'border-l border-slate-200 dark:border-slate-700'
          : ''
    return `sticky ${z} ${bg} ${seam}`
  }
  const pinStyle = (key: string): React.CSSProperties | undefined => {
    const pin = pinOf(key)
    if (!pin) return undefined
    return pin === 'left' ? { left: pinOffset(key) } : { right: pinOffset(key) }
  }
  const pinRef = (key: string) => (el: HTMLTableCellElement | null) => {
    if (el) pinCellRefs.current.set(key, el)
    else pinCellRefs.current.delete(key)
  }
  const PIN_TITLES: Record<string, string> = {
    left: 'Pinned left — click to pin right',
    right: 'Pinned right — click to unpin',
    none: 'Pin column left'
  }
  // Column resize (#131) + auto-fit on double-click (#143). Widths live in
  // component state and persist through saved views; drag writes on pointerup.
  const resizeRef = useRef<{ key: string; startX: number; startW: number } | null>(null)
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const r = resizeRef.current
      if (!r) return
      const w = Math.max(60, Math.min(1200, r.startW + (e.clientX - r.startX)))
      setColumnWidths((prev) => ({ ...prev, [r.key]: w }))
    }
    const onUp = () => {
      resizeRef.current = null
      document.body.style.cursor = ''
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [])
  const autoFit = (key: string) => {
    // Content-width heuristic: longest visible value at ~6.6px/char + padding.
    let maxLen = columnLabel(key).length
    for (const r of rows) {
      const v = isResolvedCol(key)
        ? (resolvedFor(r.id, key) ?? '')
        : fmtCell(String(r[key] ?? ''), key, r.id)
      if (v.length > maxLen) maxLen = Math.min(v.length, 90)
    }
    setColumnWidths((prev) => ({ ...prev, [key]: Math.max(60, Math.round(maxLen * 6.6) + 28) }))
  }
  const resizeHandle = (key: string) => (
    <span
      onPointerDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
        // Start from the width the column really has: a guessed 140 against a
        // 240 px column made the first part of every drag do nothing.
        const cell = (e.currentTarget as HTMLElement).closest('th')
        const startW =
          columnWidths[key] ?? (cell ? Math.round(cell.getBoundingClientRect().width) : 140)
        resizeRef.current = { key, startX: e.clientX, startW }
        document.body.style.cursor = 'col-resize'
      }}
      onDoubleClick={(e) => {
        e.stopPropagation()
        autoFit(key)
      }}
      onClick={(e) => e.stopPropagation()}
      title='Drag to resize · double-click to fit content'
      className='absolute right-0 top-0 h-full w-1.5 cursor-col-resize opacity-0 transition-opacity hover:bg-nvr-cyan/40 hover:opacity-100 group-hover/hcell:opacity-60'
    />
  )
  // A set width also sets --cbv-cell-max (the width less the cell's px-3
  // padding): text cells cap at it instead of their fixed 240/260 px, so
  // wider shows more of the text and narrower can actually shrink the column.
  const widthStyle = (key: string): React.CSSProperties | undefined =>
    columnWidths[key]
      ? ({
          width: columnWidths[key],
          minWidth: columnWidths[key],
          maxWidth: columnWidths[key],
          '--cbv-cell-max': `${Math.max(36, columnWidths[key] - 24)}px`
        } as React.CSSProperties)
      : undefined

  const pinButton = (key: string) => {
    const pin = effectivePins[key]
    return (
      <button
        type='button'
        onClick={(e) => {
          e.stopPropagation()
          cyclePin(key)
        }}
        title={PIN_TITLES[pin ?? 'none']}
        aria-label={PIN_TITLES[pin ?? 'none']}
        className={`ml-1 inline-flex align-middle transition-opacity ${
          pin
            ? 'text-[#00a5cc] opacity-100'
            : 'text-slate-300 opacity-0 group-hover/hcell:opacity-100 dark:text-slate-600'
        }`}
      >
        <Pin
          className='h-3 w-3'
          style={pin === 'right' ? { transform: 'scaleX(-1)' } : undefined}
        />
      </button>
    )
  }

  // ── Filter sentence (#20) — one quiet line naming what the list shows, from
  // labels the list already has (field labels, option lists in the query
  // cache). Never a fetch per filter: an unlabelled pick reads "one of 2 picked".
  const sentenceNarrowed = !!(appliedSearch || conditionsParam || activeViewId != null)
  // `approx`: the unfiltered total came from the approximate count, so the sentence says
  // "1 of about 85,607" — the same words the pager uses for that figure.
  const { data: grandTotalRes } = useQuery({
    queryKey: ['cbv-grand-total', collection, 'with-approx'],
    queryFn: () =>
      client
        .request<{ total?: number | null; total_approx?: boolean }>(
          get(`/items/${collection}`, { limit: 1, fields: 'id', count: 'approx' })
        )
        .then((r) =>
          typeof r.total === 'number' ? { n: r.total, approx: r.total_approx === true } : null
        ),
    enabled: !!collection && scopeGateOpen && !aiResult && sentenceNarrowed,
    staleTime: 5 * 60_000,
    retry: false
  })
  // Option lists land after the list does: re-read the sentence when one the
  // sentence is still missing a label from arrives (and only then).
  const sentenceNeedsLabelsRef = useRef(false)
  const [, setSentenceLabelTick] = useState(0)
  useEffect(
    () =>
      qc.getQueryCache().subscribe((e) => {
        if (!sentenceNeedsLabelsRef.current) return
        if (e.type !== 'updated' || e.action.type !== 'success') return
        const head = String(e.query.queryKey[0] ?? '')
        if (
          head === 'cbv-quick-options' ||
          head === 'cbv-filter-options' ||
          head === 'cbv-filter-selected-labels'
        )
          setSentenceLabelTick((t) => t + 1)
      }),
    [qc]
  )
  const cachedOptionLabel = (prefix: unknown[], value: unknown): string | undefined => {
    for (const [, data] of qc.getQueriesData<Array<{ value?: unknown; label?: string }>>({
      queryKey: prefix
    })) {
      if (!Array.isArray(data)) continue
      const hit = data.find((o) => o && String(o.value) === String(value))
      if (hit?.label) return hit.label
    }
    return undefined
  }
  const filterSentenceText = (() => {
    if (aiResult) return null
    let missing = false
    const pick = (
      field: string,
      values: Array<string | number>,
      label: (v: string | number) => string | undefined,
      not = false
    ): FilterClause => {
      const labels = values.map(label)
      if (labels.every((l): l is string => !!l)) return { kind: 'is', field, values: labels, not }
      missing = true
      return { kind: 'is', field, values: [], count: values.length, not }
    }
    const clauses: FilterClause[] = []
    for (const f of filters) {
      const field = f.pathLabels.join(' › ') || f.path.join('.')
      if (
        f.path[0]?.startsWith('$has_') ||
        f.path[0] === '$missing_required' ||
        f.path[0] === '$unseen' ||
        isApprovalChangedFilter(f)
      ) {
        clauses.push({ kind: 'phrase', text: `${f.not ? 'not ' : ''}${field.toLowerCase()}` })
        continue
      }
      if (isChangedFilter(f)) {
        clauses.push({ kind: 'phrase', text: changedPhrase(f) })
        continue
      }
      const t = f.fieldType ?? ''
      const c = clauseFromCondition({
        field,
        op: f.op,
        value: f.value,
        valueLabels: f.valueLabels,
        not: f.not,
        kind:
          t === 'boolean'
            ? 'boolean'
            : t === 'date' || t === 'datetime' || t === 'timestamp'
              ? 'date'
              : ['integer', 'decimal', 'float', 'bigInteger'].includes(t)
                ? 'number'
                : 'text'
      })
      if (c) clauses.push(c)
    }
    for (const qf of effQuickFilters) {
      const vals = appliedQuick[qf.key] ?? []
      if (vals.length === 0) continue
      const prefix = ['cbv-quick-options', qf.collection, qf.value_field ?? 'id', qf.label_field]
      clauses.push(pick(qf.label, vals, (v) => cachedOptionLabel(prefix, v)))
    }
    for (const [key, f] of Object.entries(debouncedColFilters)) {
      if (!f) continue
      const field =
        key === '__state__'
          ? 'State'
          : key === '__fulfilment__'
            ? (bcFulfilment?.label ?? 'Shipped')
            : key === '__integrations__'
              ? 'Integrations'
              : key === '__aging__'
                ? 'Time in state'
                : columnLabel(key)
      const fmtCfg = columnFormats[key]
      const currency = fmtCfg?.type === 'number' && fmtCfg.prefix === '$'
      if (f.kind === 'in' && f.value.length) {
        const rel = findM2ORelation(relations, collection, key)
        const target = rel?.one_collection ?? null
        const alias = aliasTargetByField[key]
        const relTarget = target ?? (alias?.kind === 'm2m' ? alias.target : null)
        clauses.push(
          relTarget
            ? pick(
                field,
                f.value,
                (v) =>
                  cachedOptionLabel(['cbv-filter-options', relTarget], v) ??
                  cachedOptionLabel(['cbv-filter-selected-labels', relTarget], v)
              )
            : { kind: 'is', field, values: f.value.map((v) => titleCase(String(v))) }
        )
      } else if (f.kind === 'state' && f.value.length) {
        clauses.push({
          kind: 'is',
          field,
          values: f.value.map(
            (k) => pipelineTemplate?.states?.find((s) => s.key === k)?.label ?? titleCase(k)
          )
        })
      } else if (f.kind === 'fulfilment' && bcFulfilment) {
        const l = FULFILMENT_FILTER_OPTIONS.find((o) => o.value === f.value)?.label
        if (l) clauses.push({ kind: 'phrase', text: l.toLowerCase() })
      } else if (f.kind === 'integrations') {
        const l = INTEGRATIONS_FILTER_OPTIONS.find((o) => o.value === f.value)?.label
        if (l) clauses.push({ kind: 'is', field, values: [l.toLowerCase()] })
      } else if (f.kind === 'tasks') {
        clauses.push({
          kind: 'phrase',
          text:
            f.value === 'none'
              ? 'with no open tasks'
              : f.value === 'overdue'
                ? 'with overdue tasks'
                : 'with open tasks'
        })
      } else if (f.kind === 'aging') {
        const c = clauseFromControlValue({ field, type: 'range', value: f.value, rangeUnit: 'h' })
        if (c) clauses.push(c)
      } else if (f.kind === 'text' && f.value.trim()) {
        clauses.push({ kind: 'text', field, text: f.value })
      } else if (f.kind === 'num' && f.value !== '') {
        const c = clauseFromCondition({
          field,
          op: f.op,
          value: f.value,
          kind: currency ? 'currency' : 'number'
        })
        if (c) clauses.push(c)
      } else if (f.kind === 'bool') {
        clauses.push({
          kind: 'is',
          field,
          values: [
            fmtCfg?.type === 'boolean'
              ? f.value === 'true'
                ? fmtCfg.true_label
                : fmtCfg.false_label
              : f.value === 'true'
                ? 'yes'
                : 'no'
          ]
        })
      } else if (f.kind === 'date' && f.value) {
        const parsed = parseDateFilter(f.value)
        const c = parsed
          ? ({ kind: 'date', field, op: parsed.op, from: parsed.from, to: parsed.to } as const)
          : clauseFromCondition({ field, op: '_preset', value: f.value, kind: 'date' })
        if (c) clauses.push(c)
      }
    }
    for (const c of linkConds) {
      const label = (c as { label?: string }).label
      if (label) clauses.push({ kind: 'phrase', text: label })
    }
    for (const ex of cellExcludes) {
      clauses.push({ kind: 'is', field: columnLabel(ex.field), values: [ex.label], not: true })
    }
    if (addendumsOnly) clauses.push({ kind: 'phrase', text: 'being amended' })
    if (riskFilter.length > 0) {
      const names = riskFilter
        .map((id) => riskRules.find((r) => r.id === id)?.name)
        .filter((n): n is string => !!n)
      if (names.length > 0) clauses.push({ kind: 'phrase', text: `flagged ${names.join(' or ')}` })
    }
    sentenceNeedsLabelsRef.current = missing
    return filterSentence({
      noun: meta?.display_name || titleCase(collection),
      viewName: views.find((v) => v.id === activeViewId)?.name ?? null,
      search: appliedSearch,
      clauses,
      shown: totalUnknown ? null : total,
      of: grandTotalRes?.n ?? null,
      ofApprox: grandTotalRes?.approx === true,
      approx: totalApprox
    })
  })()

  // rt4 review: a list the person may not read shows the lock card in place of the grid,
  // filters and totals (an empty table under a red bar read as broken). Rows kept from an
  // earlier read (placeholderData) still show with the bar below.
  if (!itemsRes && (error as { status?: number } | null)?.status === 403 && !isFilterRefusal(error))
    return (
      <div
        data-cbv
        data-cbv-denied
        className={
          className ?? 'flex h-full min-h-0 flex-col bg-slate-50 text-[13px] dark:bg-slate-950'
        }
      >
        <div className='flex min-h-0 flex-1 flex-col overflow-y-auto'>
          <ListAccessDenied
            collection={collection}
            label={meta?.display_name || titleCase(collection)}
          />
        </div>
      </div>
    )

  return (
    <div
      data-cbv
      className={
        className ?? 'flex h-full min-h-0 flex-col bg-slate-50 text-[13px] dark:bg-slate-950'
      }
    >
      {/* Persistent, prominent scrollbars for the table region — custom
          WebKit scrollbars opt out of the OS overlay auto-hide, so the
          horizontal bar stays visible whenever columns overflow. */}
      <style>{`
        /* Horizontal overflow is hidden (HScrollProxy is the only h-bar);
           vertical stays native, styled on WebKit. */
        [data-cbv-scroll]::-webkit-scrollbar { width: 11px; }
        [data-cbv-scroll]::-webkit-scrollbar-track { background: #f1f5f9; }
        [data-cbv-scroll]::-webkit-scrollbar-thumb {
          background: #94a3b8; border-radius: 8px;
          border: 2px solid #f1f5f9; background-clip: padding-box;
        }
        [data-cbv-scroll]::-webkit-scrollbar-thumb:hover { background-color: #64748b; }
        [data-cbv-scroll]::-webkit-scrollbar-corner { background: transparent; }
        .dark [data-cbv-scroll]::-webkit-scrollbar-track { background: #1e293b; }
        .dark [data-cbv-scroll]::-webkit-scrollbar-thumb {
          background: #475569; border-color: #1e293b;
        }
        .dark [data-cbv-scroll]::-webkit-scrollbar-thumb:hover { background-color: #64748b; }
        @keyframes cbv-shimmer {
          0% { background-position: -400px 0; }
          100% { background-position: 400px 0; }
        }
        /* Token-driven so the dark ramp is neutral — the hardcoded #1e293b /
           #263449 pair here was slate-800, which rendered loading rows blue. */
        [data-cbv] .cbv-shimmer {
          background: linear-gradient(
            90deg,
            hsl(var(--nvr-skeleton)) 25%,
            hsl(var(--nvr-skeleton-hi)) 37%,
            hsl(var(--nvr-skeleton)) 63%
          );
          background-size: 800px 100%;
          animation: cbv-shimmer 1.4s ease-in-out infinite;
        }
        @keyframes cbv-progress {
          0% { left: -35%; width: 35%; }
          60% { left: 55%; width: 45%; }
          100% { left: 105%; width: 30%; }
        }
        [data-cbv] .cbv-progress::after {
          content: '';
          position: absolute;
          top: 0; bottom: 0;
          border-radius: 2px;
          background: rgb(var(--nvr-cyan-rgb, 0 206 255));
          animation: cbv-progress 1.1s cubic-bezier(0.4, 0, 0.2, 1) infinite;
        }
        @keyframes cbv-overlay-in {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        [data-cbv] .cbv-overlay {
          opacity: 0;
          animation: cbv-overlay-in 0.2s ease-out 0.18s forwards;
        }
        @media (prefers-reduced-motion: reduce) {
          [data-cbv] .cbv-shimmer { animation: none; }
          [data-cbv] .cbv-progress::after { animation: none; left: 0; width: 100%; opacity: 0.5; }
          [data-cbv] .cbv-overlay { animation: none; opacity: 1; }
        }
      `}</style>
      <TipLayer />
      <CellCopyLayer />
      {/* #1826 — a procedure-mode staged import writing this collection right now. */}
      <CollectionImportBanner collection={collection} className='mx-4 mt-3 shrink-0' />
      {cellMenu &&
        createPortal(
          <div
            style={{
              position: 'fixed',
              left: Math.min(cellMenu.x, window.innerWidth - 236),
              top: Math.min(cellMenu.y, window.innerHeight - 380),
              zIndex: 125
            }}
            className='nvr-pop-in w-56 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-slate-700 dark:bg-slate-900'
            onMouseDown={(e) => e.stopPropagation()}
          >
            {(cellMenu.key === '__state__' || classifyColFilter(cellMenu.key)) &&
              cellMenu.cellText &&
              cellMenu.cellText !== '—' && (
                <button
                  type='button'
                  onClick={() => {
                    filterToCell(cellMenu)
                    setCellMenu(null)
                  }}
                  className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                >
                  Filter: <span className='font-medium'>{cellMenu.cellText.slice(0, 40)}</span>
                </button>
              )}
            {canExcludeCell(cellMenu.key, cellMenu.row) &&
              cellMenu.cellText &&
              cellMenu.cellText !== '—' && (
                <button
                  type='button'
                  onClick={() => {
                    excludeCell(cellMenu)
                    setCellMenu(null)
                  }}
                  className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                >
                  Exclude: <span className='font-medium'>{cellMenu.cellText.slice(0, 40)}</span>
                </button>
              )}
            {(cellMenu.key === '__state__' || groupableCols.some((g) => g.key === cellMenu.key)) &&
              groupBy !== cellMenu.key && (
                <button
                  type='button'
                  onClick={() => {
                    pickGroupBy(cellMenu.key)
                    setCellMenu(null)
                  }}
                  className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                >
                  Group by {cellMenu.key === '__state__' ? 'State' : columnLabel(cellMenu.key)}
                </button>
              )}
            {/* Row actions (#43): the ⋯ menu's core actions, reachable by
              right-click anywhere on the row. */}
            {cellMenu.row.id != null && (
              <>
                <div className='my-1 border-t border-slate-100 dark:border-slate-700' />
                {[
                  {
                    label: 'Open',
                    run: () => openRow(cellMenu.row.id as string | number)
                  },
                  {
                    label: 'Open in new tab',
                    run: () =>
                      window.open(urlFor({ collection, itemId: String(cellMenu.row.id) }), '_blank')
                  },
                  {
                    label: 'Peek',
                    run: () => recordDrill.push([{ collection, itemId: String(cellMenu.row.id) }])
                  },
                  // rt5: follow the record from the watch list dock.
                  ...(watchList.isPinned(collection, cellMenu.row.id as string | number)
                    ? [
                        {
                          label: 'Remove from watch list',
                          run: () =>
                            void watchList
                              .unpin(collection, cellMenu.row.id as string | number)
                              .catch(() => {})
                        }
                      ]
                    : watchList.full
                      ? []
                      : [
                          {
                            label: 'Add to watch list',
                            run: () =>
                              void watchList
                                .pin(collection, cellMenu.row.id as string | number)
                                .catch(() => {})
                          }
                        ]),
                  // The friendly id, never the row id (army 7 N7); none = nothing to copy.
                  ...(rowMenuRef({
                    meta,
                    row: cellMenu.row,
                    id: cellMenu.row.id as string | number
                  }).copy != null
                    ? [
                        {
                          label: 'Copy ID',
                          run: () => {
                            void navigator.clipboard?.writeText(
                              rowMenuRef({
                                meta,
                                row: cellMenu.row,
                                id: cellMenu.row.id as string | number
                              }).copy ?? ''
                            )
                            toast.success('ID copied')
                          }
                        }
                      ]
                    : []),
                  {
                    label: 'Copy link',
                    run: () => {
                      void copyRecordLink(
                        client,
                        qc,
                        collection,
                        cellMenu.row,
                        String(cellMenu.row.id),
                        urlFor
                      )
                      toast.success('Link copied')
                    }
                  }
                ].map((a) => (
                  <button
                    key={a.label}
                    type='button'
                    onClick={() => {
                      a.run()
                      setCellMenu(null)
                    }}
                    className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                  >
                    {a.label}
                  </button>
                ))}
                <ConfirmButton
                  confirmLabel='Delete this record? It moves to Trash for 30 days.'
                  onConfirm={() => {
                    deleteRow.mutate(cellMenu.row.id as string | number)
                    setCellMenu(null)
                  }}
                  className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20'
                  armedClassName='whitespace-normal bg-red-50 font-semibold dark:bg-red-900/20'
                >
                  Delete
                </ConfirmButton>
              </>
            )}
          </div>,
          document.body
        )}
      {/* Toolbar */}
      <div className='flex shrink-0 flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-700 dark:bg-slate-900'>
        <FilterBar
          collection={collection}
          meta={meta}
          search={search}
          onSearch={(v) => {
            setSearch(v)
            setPage(1)
          }}
          filters={filters}
          onFiltersChange={(f) => {
            setFilters(f)
            setPage(1)
          }}
        />
        {aiOpen && (
          <div className='order-last flex w-full items-center gap-2'>
            <Sparkles className='h-4 w-4 shrink-0 text-[#00a5cc]' />
            <input
              autoFocus
              value={aiPrompt}
              onChange={(e) => setAiPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && aiPrompt.trim() && !aiAsk.isPending) {
                  aiAsk.mutate(aiPrompt.trim())
                }
                if (e.key === 'Escape') setAiOpen(false)
              }}
              placeholder='Ask in plain language — "over 50k in Zone 1 still waiting on approval"'
              className='h-8 flex-1 rounded-md border border-slate-200 bg-white px-3 text-[12.5px] outline-none focus:border-nvr-cyan/50 focus:ring-2 focus:ring-nvr-cyan/30 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
            />
            <button
              type='button'
              disabled={!aiPrompt.trim() || aiAsk.isPending}
              onClick={() => aiAsk.mutate(aiPrompt.trim())}
              className='flex h-8 items-center gap-1.5 rounded-md bg-nvr-cyan px-3 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-40'
            >
              {aiAsk.isPending ? <RotateCw className='h-3.5 w-3.5 animate-spin' /> : 'Ask'}
            </button>
          </div>
        )}
        {cellExcludes.map((ex) => (
          <span
            key={ex.id}
            className='order-last inline-flex max-w-full items-center gap-1.5 rounded-full border border-red-200 bg-red-50 py-1 pl-2.5 pr-1.5 text-[12px] text-red-700 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300'
          >
            <span className='min-w-0 truncate'>
              {columnLabel(ex.field)} ≠ {ex.label}
            </span>
            <button
              type='button'
              onClick={() => setCellExcludes((prev) => prev.filter((e2) => e2.id !== ex.id))}
              aria-label='Remove exclusion'
              className='rounded-full p-0.5 hover:bg-red-100 dark:hover:bg-red-500/20'
            >
              <X className='h-3 w-3' />
            </button>
          </span>
        ))}
        {aiResult && (
          <span className='order-last inline-flex max-w-full items-center gap-1.5 rounded-full border border-nvr-cyan/40 bg-nvr-cyan/[0.08] py-1 pl-2.5 pr-1.5 text-[12px] text-[#007a99] dark:text-nvr-cyan'>
            <Sparkles className='h-3 w-3 shrink-0' />
            <span className='min-w-0 truncate'>
              {aiResult.interpreted || 'AI result'} · {fmtNum(aiResult.total)} match
              {aiResult.total === 1 ? '' : 'es'}
              {aiResult.total > aiResult.rows.length
                ? ` (showing first ${aiResult.rows.length})`
                : ''}
            </span>
            <button
              type='button'
              onClick={clearAi}
              aria-label='Clear AI result'
              className='rounded-full p-0.5 hover:bg-nvr-cyan/[0.16]'
            >
              <X className='h-3 w-3' />
            </button>
          </span>
        )}
        {/* The actions: one line at any width. The primary action stays at the right; lower
            priority ones move into ⋯ as the toolbar narrows (measured, OverflowRail). */}
        <OverflowRail
          moreLabel='More list actions'
          // Who else is on this list: pinned before the buttons, never folded into ⋯ (its
          // kept-empty slot reads as free space there, not a gap between buttons).
          // With a quick-filter row the avatars sit beside the item count there instead (Rob,
          // 2026-11-19: "next to the 3,136 items").
          lead={
            viewersInHeader ||
            (effQuickFilters.length > 0 && !(canEditQuick && quickEdit.editing)) ? undefined : (
              <ListViewers kind='list' id={collection} />
            )
          }
          items={[
            {
              key: 'changed',
              kind: 'filter' as const,
              priority: filters.some(isChangedFilter) ? 90 : 48,
              active: filters.some(isChangedFilter),
              node: (
                <>
                  {/* Changed by others (realtime 2026-11-14): a pill with a period picker, kept in the
            list's filters so saved views and links carry it. */}
                  <ChangedByOthersChip
                    filter={filters.find(isChangedFilter)}
                    onChange={(next) => {
                      const rest = filters.filter((x) => !isChangedFilter(x))
                      setFilters(next ? [...rest, next] : rest)
                      setPage(1)
                    }}
                  />
                </>
              )
            },
            ...(approvalFilterOn
              ? [
                  {
                    key: 'approval',
                    kind: 'filter' as const,
                    priority: filters.some(isApprovalChangedFilter) ? 90 : 40,
                    active: filters.some(isApprovalChangedFilter),
                    node: (() => {
                      const active = filters.find(isApprovalChangedFilter)
                      return (
                        <button
                          type='button'
                          data-approval-changed-filter
                          onClick={() => {
                            const rest = filters.filter((x) => !isApprovalChangedFilter(x))
                            setFilters(active ? rest : [...rest, approvalChangedEntry()])
                            setPage(1)
                          }}
                          aria-pressed={!!active}
                          data-tip={
                            active
                              ? 'Showing records changed in the app after they were approved. Click to show all.'
                              : 'Only records changed in the app after they were approved'
                          }
                          className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
                            active
                              ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/10 dark:text-amber-300'
                              : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                          }`}
                        >
                          <FileDiff className='h-3.5 w-3.5' />
                          {active?.not
                            ? `Not ${APPROVAL_CHANGED_LABEL.toLowerCase()}`
                            : APPROVAL_CHANGED_LABEL}
                        </button>
                      )
                    })()
                  }
                ]
              : []),
            ...(addendumsEnabled
              ? [
                  {
                    key: 'addendums',
                    kind: 'filter' as const,
                    priority: addendumsOnly ? 90 : 40,
                    active: addendumsOnly,
                    node: (
                      <button
                        type='button'
                        onClick={() => setAddendumsOnly((v) => !v)}
                        aria-pressed={addendumsOnly}
                        title='Only records with an addendum still in review'
                        className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
                          addendumsOnly
                            ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/10 dark:text-amber-300'
                            : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                        }`}
                      >
                        <FileDiff className='h-3.5 w-3.5' />
                        Active addendums
                      </button>
                    )
                  }
                ]
              : []),
            ...riskRules.map((rule) => {
              const on = riskFilter.includes(rule.id)
              return {
                key: `risk-${rule.id}`,
                kind: 'filter' as const,
                priority: on ? 90 : 35,
                active: on,
                node: (
                  <button
                    key={rule.id}
                    type='button'
                    onClick={() => {
                      setRiskFilter((v) =>
                        on ? v.filter((id) => id !== rule.id) : [...v, rule.id]
                      )
                      setPage(1)
                    }}
                    aria-pressed={on}
                    data-cbv-risk-pill={rule.id}
                    title={`Only records highlighted by "${rule.name}"`}
                    className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
                      on
                        ? 'border-slate-400 bg-slate-100 text-slate-900 dark:border-slate-500 dark:bg-slate-700 dark:text-slate-100'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${rowHighlightDotClass(rule.highlight_color ?? 'red')}`}
                    />
                    {rule.name}
                  </button>
                )
              }
            }),
            {
              key: 'stale',
              priority: 95,
              node: <RealtimeStaleMark className='h-8' />
            },
            {
              key: 'focus',
              priority: 30,
              label: 'Focus mode',
              node: <FocusModeToggle />
            },
            ...(realtime && collection
              ? [
                  {
                    key: 'live-pause',
                    priority: livePause.paused ? 90 : 45,
                    active: livePause.paused,
                    node: (
                      <LivePauseButton
                        paused={livePause.paused}
                        held={livePause.held}
                        onToggle={livePause.toggle}
                      />
                    )
                  }
                ]
              : []),
            ...(pendingLive > 0 && !liveBurst.label
              ? [
                  {
                    key: 'pending-live',
                    priority: 100,
                    node: (
                      <button
                        type='button'
                        onClick={showLiveChanges}
                        className='flex h-8 items-center gap-1 rounded-full border border-nvr-cyan/40 bg-nvr-cyan/[0.08] px-2.5 text-[12px] font-medium text-[#007a99] dark:text-nvr-cyan'
                      >
                        {formatNumber(pendingLive)} update{pendingLive === 1 ? '' : 's'} · Refresh
                      </button>
                    )
                  }
                ]
              : []),
            {
              key: 'refresh',
              priority: 60,
              label: 'Refresh',
              node: (
                <button
                  type='button'
                  onClick={showLiveChanges}
                  aria-label='Refresh'
                  title='Refresh'
                  className='flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
                >
                  <RotateCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
                </button>
              )
            },
            {
              key: 'copy-link',
              priority: 25,
              label: 'Copy link',
              node: <CopyListLinkButton listKey={`cbv:${collection}`} getState={listLinkState} />
            },
            {
              key: 'send-view',
              priority: 20,
              label: 'Send this view',
              node: (
                <SendViewButton
                  getView={() =>
                    listViewInput(
                      'list',
                      collection,
                      `cbv:${collection}`,
                      listLinkState() as unknown as Record<string, unknown>,
                      sendViewSummary()
                    )
                  }
                  describe={() => {
                    const name = meta?.display_name || titleCase(collection)
                    const s = sendViewSummary()
                    return s ? `${name} — ${s}` : name
                  }}
                />
              )
            },
            ...(isAdmin && bc.copy_as !== false
              ? [
                  {
                    key: 'copy-as',
                    priority: 15,
                    label: 'Copy as code',
                    node: (
                      <CopyAsButton
                        collection={collection}
                        list={{
                          conditions: conditionsParam,
                          search: appliedSearch || undefined,
                          sort: sort || undefined,
                          limit: effPageSize,
                          page
                        }}
                        fields={effectiveColumns}
                      />
                    )
                  }
                ]
              : []),
            ...(hierarchy.parent
              ? [
                  {
                    key: 'hierarchy',
                    kind: 'filter' as const,
                    priority: 75,
                    node: (
                      <HierarchyScopePicker
                        parent={hierarchy.parent}
                        value={hierarchyParentId}
                        onChange={(id) => {
                          setHierarchyParentId(id)
                          setPage(1)
                        }}
                      />
                    )
                  }
                ]
              : []),
            ...[
              ...(treeConfig
                ? [{ key: 'tree', label: 'Tree', icon: <Network className='h-3.5 w-3.5' /> }]
                : []),
              ...(extraViews ?? []).map((v) => ({ key: v.key, label: v.label, icon: v.icon }))
            ].map((v) => ({
              key: `view-${v.key}`,
              priority: altView === v.key ? 85 : 55,
              active: altView === v.key,
              node: (
                <button
                  key={v.key}
                  type='button'
                  onClick={() => {
                    setMapMode(false)
                    setAltView((cur) => (cur === v.key ? null : v.key))
                  }}
                  aria-pressed={altView === v.key}
                  data-cbv-view-toggle={v.key}
                  title={
                    altView === v.key ? 'Back to the table' : `Show as ${v.label.toLowerCase()}`
                  }
                  className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium ${
                    altView === v.key
                      ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-[#007a99] dark:text-nvr-cyan'
                      : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  {v.icon}
                  {v.label}
                </button>
              )
            })),
            ...(geo
              ? [
                  {
                    key: 'map',
                    priority: mapMode ? 85 : 55,
                    active: mapMode,
                    node: (
                      <button
                        type='button'
                        onClick={() => {
                          setAltView(null)
                          setMapMode((v) => !v)
                        }}
                        aria-pressed={mapMode}
                        title={mapMode ? 'Back to the table' : 'Show these records on a map'}
                        className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium ${
                          mapMode
                            ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-[#007a99] dark:text-nvr-cyan'
                            : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                        }`}
                        data-cbv-map-toggle
                      >
                        <MapIcon className='h-3.5 w-3.5' />
                        Map
                      </button>
                    )
                  }
                ]
              : []),
            {
              key: 'ask',
              priority: aiOpen || aiResult ? 85 : 50,
              active: !!(aiOpen || aiResult),
              node: (
                <button
                  type='button'
                  onClick={() => setAiOpen((o) => !o)}
                  title='Ask the table a question'
                  className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium ${
                    aiOpen || aiResult
                      ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-[#007a99] dark:text-nvr-cyan'
                      : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                  }`}
                >
                  <Sparkles className='h-3.5 w-3.5' />
                  Ask
                </button>
              )
            },
            {
              key: 'group',
              priority: groupBy ? 80 : 52,
              active: !!groupBy,
              node: (
                <Popover open={groupOpen} onOpenChange={setGroupOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      className={`flex h-8 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium ${
                        groupBy
                          ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-[#007a99] dark:text-nvr-cyan'
                          : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                      }`}
                    >
                      <Group className='h-3.5 w-3.5' />
                      {groupBy
                        ? `Group: ${groupBy === '__state__' ? 'State' : columnLabel(groupBy)}`
                        : 'Group'}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='end'
                    collisionPadding={16}
                    className='max-h-[min(360px,var(--radix-popover-content-available-height))] w-56 overflow-y-auto rounded-xl border-slate-200 p-1.5 shadow-lg dark:border-slate-700'
                    data-cbv-group-menu=''
                  >
                    <button
                      type='button'
                      onClick={() => pickGroupBy(null)}
                      aria-pressed={groupBy === null}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] ${
                        groupBy === null
                          ? 'bg-nvr-cyan/[0.08] font-semibold text-slate-800 dark:text-slate-100'
                          : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                      }`}
                    >
                      <Check
                        aria-hidden
                        className={cn(
                          'h-3.5 w-3.5 shrink-0 text-[#007a99] dark:text-nvr-cyan',
                          groupBy !== null && 'invisible'
                        )}
                      />
                      No grouping
                    </button>
                    {groupableCols.map((c) => (
                      <button
                        key={c.key}
                        type='button'
                        onClick={() => pickGroupBy(c.key)}
                        aria-pressed={groupBy === c.key}
                        className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] ${
                          groupBy === c.key
                            ? 'bg-nvr-cyan/[0.08] font-semibold text-slate-800 dark:text-slate-100'
                            : 'text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        <Check
                          aria-hidden
                          className={cn(
                            'h-3.5 w-3.5 shrink-0 text-[#007a99] dark:text-nvr-cyan',
                            groupBy !== c.key && 'invisible'
                          )}
                        />
                        <span className='min-w-0 truncate'>{c.label}</span>
                      </button>
                    ))}
                  </PopoverContent>
                </Popover>
              )
            },
            ...(enableCheckboxes
              ? [
                  {
                    key: 'bulk',
                    priority: bulkMode ? 95 : 58,
                    active: bulkMode,
                    node: (
                      <button
                        type='button'
                        onClick={toggleBulkMode}
                        aria-pressed={bulkMode}
                        data-cbv-bulk-mode={bulkMode ? 'on' : 'off'}
                        data-tip={
                          bulkMode
                            ? 'Leave bulk mode — clears the selection and turns row actions back on'
                            : 'Select rows to act on several at once'
                        }
                        className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium ${
                          bulkMode
                            ? 'border-nvr-cyan bg-nvr-cyan/10 text-slate-800 dark:text-slate-100'
                            : 'border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
                        }`}
                      >
                        <ListChecks className='h-3.5 w-3.5' />
                        {bulkMode ? 'Done' : 'Bulk select'}
                      </button>
                    )
                  }
                ]
              : []),
            {
              key: 'density',
              priority: 22,
              label: density === 'compact' ? 'Comfortable rows' : 'Compact rows',
              node: (
                <button
                  type='button'
                  onClick={toggleDensity}
                  aria-label='Row density'
                  title={
                    density === 'compact' ? 'Switch to comfortable rows' : 'Switch to compact rows'
                  }
                  className='flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 text-slate-500 hover:bg-slate-100 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
                >
                  {density === 'compact' ? (
                    <Rows3 className='h-4 w-4' />
                  ) : (
                    <Rows2 className='h-4 w-4' />
                  )}
                </button>
              )
            },
            {
              key: 'columns',
              priority: 62,
              node: (
                <Popover open={colsOpen} onOpenChange={setColsOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      className='flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
                    >
                      <SlidersHorizontal className='h-3.5 w-3.5' />
                      Columns
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='end'
                    collisionPadding={16}
                    className='flex max-h-[min(440px,var(--radix-popover-content-available-height))] w-72 flex-col overflow-hidden rounded-xl border-slate-200 p-0 shadow-lg dark:border-slate-700'
                    data-cbv-columns-menu=''
                  >
                    <div className='min-h-0 flex-1 overflow-y-auto p-1.5'>
                      <p className='px-1.5 pb-1 pt-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                        Visible columns
                      </p>
                      {effectiveColumns.map((k, idx) => (
                        <div key={k}>
                          <div
                            draggable={renamingCol !== k}
                            onDragStart={() => {
                              dragIdxRef.current = idx
                            }}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => {
                              e.preventDefault()
                              const from = dragIdxRef.current
                              dragIdxRef.current = null
                              if (from == null || from === idx) return
                              const next = [...effectiveColumns]
                              const [moved] = next.splice(from, 1)
                              next.splice(idx, 0, moved)
                              setDisplayColumns(next)
                            }}
                            className='group flex items-center gap-1.5 rounded px-1.5 py-1 hover:bg-slate-50 dark:hover:bg-slate-800'
                          >
                            <span
                              aria-hidden
                              className='cursor-grab text-[10px] leading-none text-slate-300 group-hover:text-slate-400'
                            >
                              ⠿
                            </span>
                            {renamingCol === k ? (
                              <input
                                autoFocus
                                value={columnLabels[k] ?? ''}
                                placeholder={
                                  k.includes('.')
                                    ? k.split('.').map(titleCase).join(' › ')
                                    : titleCase(k)
                                }
                                onChange={(e) =>
                                  setColumnLabels((l) => {
                                    const next = { ...l }
                                    if (e.target.value) next[k] = e.target.value
                                    else delete next[k]
                                    return next
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === 'Escape') setRenamingCol(null)
                                }}
                                onBlur={() => setRenamingCol(null)}
                                className='h-5 w-full min-w-0 flex-1 rounded border border-slate-200 bg-slate-50 px-1 text-[11.5px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                              />
                            ) : (
                              <span className='min-w-0 flex-1 truncate text-[12px] text-slate-700 dark:text-slate-200'>
                                {columnLabel(k)}
                              </span>
                            )}
                            {renamingCol !== k && (
                              <button
                                type='button'
                                onClick={() => setRenamingCol(k)}
                                title='Rename column'
                                aria-label={`Rename ${k}`}
                                className='text-slate-300 opacity-0 hover:text-slate-500 group-hover:opacity-100'
                              >
                                ✎
                              </button>
                            )}
                            <button
                              type='button'
                              onClick={() => setFormattingCol(formattingCol === k ? null : k)}
                              title='Format column'
                              aria-label={`Format ${k}`}
                              className={
                                columnFormats[k]
                                  ? 'text-[11px] font-bold text-[#00a5cc]'
                                  : 'text-[11px] text-slate-300 opacity-0 hover:text-slate-500 group-hover:opacity-100'
                              }
                            >
                              $
                            </button>
                            {(() => {
                              // Only where the list can show the figure (2026-11-14): a number
                              // column it totals on the server, or a calculated sum of them.
                              const s = isNumericCol(k) ? totalsSupportOf(k) : null
                              return s?.kind === 'server' || s?.kind === 'derived'
                            })() && (
                              <button
                                type='button'
                                onClick={() => setColumnTotal(k, columnAggs[k] ? null : 'sum')}
                                title='Sum this column in a footer row (across all matching records)'
                                aria-label={`Toggle sum for ${k}`}
                                className={
                                  columnAggs[k]
                                    ? 'text-[11px] font-bold text-[#00a5cc]'
                                    : 'text-[11px] text-slate-300 opacity-0 hover:text-slate-500 group-hover:opacity-100'
                                }
                              >
                                Σ
                              </button>
                            )}
                            <button
                              type='button'
                              onClick={() =>
                                setDisplayColumns(effectiveColumns.filter((x) => x !== k))
                              }
                              title='Remove column'
                              aria-label={`Remove ${k}`}
                              className='text-slate-300 hover:text-slate-500'
                            >
                              ✕
                            </button>
                          </div>
                          {formattingCol === k && (
                            <div className='mb-1 ml-5 mr-1 rounded-md border border-slate-100 bg-slate-50 p-1.5 dark:border-slate-800 dark:bg-slate-800/60'>
                              <div className='flex flex-wrap gap-1'>
                                {FORMAT_PRESETS.map((pz) => {
                                  const active =
                                    JSON.stringify(columnFormats[k] ?? null) ===
                                    JSON.stringify(pz.cfg)
                                  return (
                                    <button
                                      key={pz.label}
                                      type='button'
                                      onClick={() => {
                                        setColumnFormats((f) => {
                                          const next = { ...f }
                                          if (pz.cfg) next[k] = pz.cfg
                                          else delete next[k]
                                          return next
                                        })
                                        setFormattingCol(null)
                                      }}
                                      className={`rounded border px-1.5 py-0.5 text-[10.5px] ${
                                        active
                                          ? 'border-nvr-cyan/40 bg-nvr-cyan/[0.08] text-slate-800 dark:text-slate-100'
                                          : 'border-slate-200 bg-white text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400'
                                      }`}
                                    >
                                      {pz.label}
                                    </button>
                                  )
                                })}
                              </div>
                              <input
                                placeholder='Custom date… e.g. DD MMM YY hh:mm A — Enter'
                                defaultValue={
                                  columnFormats[k]?.type === 'datetime'
                                    ? (columnFormats[k] as { template: string }).template
                                    : ''
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    const t = (e.target as HTMLInputElement).value.trim()
                                    if (t)
                                      setColumnFormats((f) => ({
                                        ...f,
                                        [k]: { type: 'datetime', template: t }
                                      }))
                                    setFormattingCol(null)
                                  }
                                  if (e.key === 'Escape') setFormattingCol(null)
                                }}
                                className='mt-1 h-5 w-full rounded border border-slate-200 bg-white px-1 text-[10.5px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
                              />
                              {/* Conditional tint (#84): first matching rule colors the cell. */}
                              <div className='mt-1.5 border-t border-slate-100 pt-1.5 dark:border-slate-800'>
                                <p className='mb-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400'>
                                  Conditional color
                                </p>
                                {(columnTints[k] ?? []).map((r, ri) => (
                                  <div
                                    // biome-ignore lint/suspicious/noArrayIndexKey: positional rule list
                                    key={ri}
                                    className='mb-1 flex items-center gap-1'
                                  >
                                    <SimpleSelectXs
                                      ariaLabel='Rule operator'
                                      value={r.op}
                                      onChange={(v) =>
                                        setColumnTints((t) => ({
                                          ...t,
                                          [k]: (t[k] ?? []).map((x, i) =>
                                            i === ri ? { ...x, op: v as TintRule['op'] } : x
                                          )
                                        }))
                                      }
                                      options={[
                                        { value: 'gt', label: '>' },
                                        { value: 'lt', label: '<' },
                                        { value: 'eq', label: '=' },
                                        { value: 'neq', label: '≠' },
                                        { value: 'contains', label: 'contains' },
                                        { value: 'empty', label: 'is empty' },
                                        { value: 'nempty', label: 'is set' }
                                      ]}
                                    />
                                    {!['empty', 'nempty'].includes(r.op) && (
                                      <input
                                        value={r.value ?? ''}
                                        onChange={(e) =>
                                          setColumnTints((t) => ({
                                            ...t,
                                            [k]: (t[k] ?? []).map((x, i) =>
                                              i === ri ? { ...x, value: e.target.value } : x
                                            )
                                          }))
                                        }
                                        placeholder='value'
                                        className='h-5 w-16 rounded border border-slate-200 bg-white px-1 text-[10.5px] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
                                      />
                                    )}
                                    {(['red', 'amber', 'green', 'blue'] as const).map((c) => (
                                      <button
                                        key={c}
                                        type='button'
                                        aria-label={c}
                                        onClick={() =>
                                          setColumnTints((t) => ({
                                            ...t,
                                            [k]: (t[k] ?? []).map((x, i) =>
                                              i === ri ? { ...x, color: c } : x
                                            )
                                          }))
                                        }
                                        className={cn(
                                          'h-3.5 w-3.5 rounded-full border',
                                          c === 'red' && 'bg-red-500',
                                          c === 'amber' && 'bg-amber-400',
                                          c === 'green' && 'bg-emerald-500',
                                          c === 'blue' && 'bg-sky-500',
                                          r.color === c
                                            ? 'border-slate-700 ring-1 ring-slate-400 dark:border-white'
                                            : 'border-transparent opacity-50'
                                        )}
                                      />
                                    ))}
                                    <button
                                      type='button'
                                      aria-label='Remove rule'
                                      onClick={() =>
                                        setColumnTints((t) => ({
                                          ...t,
                                          [k]: (t[k] ?? []).filter((_, i) => i !== ri)
                                        }))
                                      }
                                      className='ml-auto text-slate-300 hover:text-slate-500'
                                    >
                                      ✕
                                    </button>
                                  </div>
                                ))}
                                <button
                                  type='button'
                                  onClick={() =>
                                    setColumnTints((t) => ({
                                      ...t,
                                      [k]: [...(t[k] ?? []), { op: 'gt', value: '', color: 'red' }]
                                    }))
                                  }
                                  className='text-[10.5px] text-slate-400 hover:text-slate-600'
                                >
                                  ＋ Add color rule
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                      <p className='mt-2 border-t border-slate-100 px-1.5 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 dark:border-slate-800'>
                        Add column
                      </p>
                      {hasPipeline && !effectiveColumns.includes(IN_STEP_COLUMN) && (
                        <button
                          type='button'
                          data-cbv-add-in-step=''
                          onClick={() => setDisplayColumns([...effectiveColumns, IN_STEP_COLUMN])}
                          className='flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12px] text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                        >
                          <span aria-hidden className='text-slate-400'>
                            ＋
                          </span>
                          <span className='truncate'>In step</span>
                          <span className='ml-auto shrink-0 text-[10.5px] text-slate-400'>
                            step · time there
                          </span>
                        </button>
                      )}
                      {nonHidden
                        .filter((f) => !effectiveColumns.includes(f.field))
                        .map((f) => (
                          <button
                            key={f.field}
                            type='button'
                            onClick={() => setDisplayColumns([...effectiveColumns, f.field])}
                            className='flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12px] text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                          >
                            <span aria-hidden className='text-slate-400'>
                              ＋
                            </span>
                            <span className='truncate'>{titleCase(f.field)}</span>
                          </button>
                        ))}
                      {meta && (
                        <div className='mt-1 border-t border-slate-100 pt-1.5 dark:border-slate-800'>
                          <p className='px-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                            ＋ Related column
                          </p>
                          <RelatedColumnRoot
                            collection={collection}
                            meta={meta}
                            onPick={(path) => {
                              const key = path.join('.')
                              if (!effectiveColumns.includes(key)) {
                                setDisplayColumns([...effectiveColumns, key])
                              }
                              setColsOpen(false)
                            }}
                          />
                        </div>
                      )}
                      <div className='mt-1 border-t border-slate-100 pt-1.5 dark:border-slate-800'>
                        <p className='px-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                          ＋ Formula column
                        </p>
                        <FormulaColumnAdder
                          fields={nonHidden.map((f) => f.field)}
                          onAdd={(label, formula) => {
                            let n = 1
                            while (columnFormulas[`__f:${n}`]) n++
                            const key = `__f:${n}`
                            setColumnFormulas((m) => ({ ...m, [key]: formula }))
                            setColumnLabels((l) => ({ ...l, [key]: label }))
                            setDisplayColumns([...effectiveColumns, key])
                          }}
                        />
                      </div>
                    </div>
                    {/* Presets footer — save current layout, or write it as the collection default */}
                    <div className='shrink-0 border-t border-slate-100 p-1.5 dark:border-slate-800'>
                      <p className='px-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                        Presets
                      </p>
                      {presetOpen ? (
                        <div className='flex items-center gap-1.5 px-1.5 pb-0.5'>
                          <input
                            autoFocus
                            value={saveName}
                            placeholder='Preset name…'
                            onChange={(e) => setSaveName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && saveName.trim()) {
                                saveView.mutate()
                                setPresetOpen(false)
                              }
                              if (e.key === 'Escape') setPresetOpen(false)
                            }}
                            className='h-6 w-full min-w-0 flex-1 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11.5px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
                          />
                          <button
                            type='button'
                            disabled={!saveName.trim() || saveView.isPending}
                            onClick={() => {
                              saveView.mutate()
                              setPresetOpen(false)
                            }}
                            className='text-[11.5px] font-medium text-[#00a5cc] disabled:opacity-40'
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <div className='flex items-center justify-between px-1.5 pb-0.5'>
                          <button
                            type='button'
                            onClick={() => setPresetOpen(true)}
                            className='inline-flex items-center gap-1 text-[11.5px] text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
                          >
                            <span aria-hidden>🖫</span> Save as preset…
                          </button>
                          {isAdmin && (
                            <button
                              type='button'
                              onClick={() => upsertDefault.mutate()}
                              disabled={upsertDefault.isPending}
                              title='Save the current columns/filters/sort as the collection default view'
                              className='inline-flex items-center gap-1 text-[11.5px] text-slate-500 hover:text-[#00a5cc] disabled:opacity-40 dark:text-slate-400'
                            >
                              <span aria-hidden>☆</span> Set default
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </PopoverContent>
                </Popover>
              )
            },
            {
              key: 'export',
              priority: 65,
              active: exporting,
              node: (
                <Popover open={exportMenuOpen} onOpenChange={setExportMenuOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      disabled={exporting}
                      className='flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-500 hover:text-slate-700 disabled:opacity-50 dark:border-slate-700 dark:text-slate-400'
                    >
                      {/* Same width while it runs: a spinner, not a longer label. */}
                      {exporting ? (
                        <Loader2 className='h-3.5 w-3.5 animate-spin' />
                      ) : (
                        <Download className='h-3.5 w-3.5' />
                      )}
                      Export
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align='end'
                    collisionPadding={16}
                    className='w-[240px] rounded-lg border-slate-200 p-1 shadow-xl dark:border-border'
                    data-cbv-export-menu=''
                  >
                    <button
                      type='button'
                      onClick={() => {
                        setExportMenuOpen(false)
                        void exportCsv()
                      }}
                      className='block w-full rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-slate-700 hover:bg-muted dark:text-slate-200'
                    >
                      CSV — visible columns
                    </button>
                    <button
                      type='button'
                      onClick={() => {
                        setExportMenuOpen(false)
                        // Copy to clipboard (#202): current page, visible columns,
                        // TSV — pastes straight into Excel/Sheets as cells.
                        const cols = effectiveColumns
                        const header = cols.map((c) => columnLabel(c)).join('\t')
                        const body = rows
                          .map((r) =>
                            cols
                              .map((c) => {
                                const v = isResolvedCol(c)
                                  ? fmtCell(resolvedFor(r.id, c) ?? '', c, r.id)
                                  : fmtCell(String(r[c] ?? ''), c, r.id)
                                return String(v ?? '').replace(/[\t\n]/g, ' ')
                              })
                              .join('\t')
                          )
                          .join('\n')
                        void navigator.clipboard?.writeText(`${header}\n${body}`).then(() => {
                          setCopiedTable(true)
                          setTimeout(() => setCopiedTable(false), 2000)
                        })
                      }}
                      className='block w-full rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-slate-700 hover:bg-muted dark:text-slate-200'
                    >
                      {copiedTable ? 'Copied ✓' : 'Copy table to clipboard'}
                    </button>
                    {exportPresets.length > 0 && (
                      <p className='border-t border-slate-100 px-2.5 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:border-border/60'>
                        Presets (server, current filters apply)
                      </p>
                    )}
                    {exportPresets.map((pr) => (
                      <div key={pr.id} className='flex items-center'>
                        <button
                          type='button'
                          onClick={() => {
                            setExportMenuOpen(false)
                            runExportPreset(pr.id, pr.name)
                          }}
                          className='block min-w-0 flex-1 rounded-md px-2.5 py-1.5 text-left text-[12.5px] text-slate-700 hover:bg-muted dark:text-slate-200'
                        >
                          {pr.name}
                          <span className='ml-1.5 text-[10px] uppercase text-slate-400'>
                            {pr.config?.format ?? 'xlsx'}
                          </span>
                        </button>
                        <button
                          type='button'
                          data-export-background={pr.id}
                          data-tip='Run in the background — a download appears in the Jobs tray'
                          onClick={() => {
                            setExportMenuOpen(false)
                            runExportPreset(pr.id, pr.name, 'always')
                          }}
                          className='mr-1 shrink-0 rounded px-1.5 py-1 text-[10.5px] font-medium text-slate-500 hover:bg-muted hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'
                        >
                          Background
                        </button>
                      </div>
                    ))}
                    <div className='mt-0.5 flex items-center gap-1 border-t border-slate-100 px-1.5 pb-1 pt-1.5 dark:border-border/60'>
                      <input
                        value={presetName}
                        onChange={(e) => setPresetName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void saveExportPreset()
                        }}
                        placeholder='Save columns as preset…'
                        className='h-6 min-w-0 flex-1 rounded border border-slate-200 bg-background px-1.5 text-[11.5px] dark:border-border'
                      />
                      <button
                        type='button'
                        disabled={!presetName.trim()}
                        onClick={() => void saveExportPreset()}
                        className='h-6 shrink-0 rounded bg-nvr-cyan px-2 text-[11px] font-semibold text-white disabled:opacity-40'
                      >
                        Save
                      </button>
                    </div>
                  </PopoverContent>
                </Popover>
              )
            }
          ]}
          // The host's own control sits directly left of Create and, like Create, never folds
          // into ⋯ (phones keep it beside Create); with no Create it takes Create's place.
          trail={
            <>
              {toolbarActions != null && toolbarActions !== false && (
                <div className='flex shrink-0 items-center gap-2' data-cbv-toolbar-actions=''>
                  {toolbarActions}
                </div>
              )}
              {canCreate &&
                !meta?.singleton &&
                (newItemLayouts ? (
                  <div className='relative' data-cbv-newitem-menu ref={newItemMenuRef}>
                    <button
                      type='button'
                      onClick={() => setNewItemMenuOpen((v) => !v)}
                      className='flex h-8 items-center gap-1 rounded-md bg-nvr-cyan px-3 text-[12.5px] font-semibold text-white hover:brightness-105'
                    >
                      + {createLabel}
                      <ChevronDown className='h-3.5 w-3.5' />
                    </button>
                    {newItemMenuOpen && (
                      <div className='nvr-pop-in absolute right-0 top-9 z-[60] w-64 rounded-md border border-slate-200 bg-white p-1 shadow-lg dark:border-border dark:bg-card'>
                        {[
                          {
                            key: 'default',
                            slug: null as string | null,
                            label:
                              newItemLayouts.active?.create_label ??
                              newItemLayouts.active?.name ??
                              'Default layout',
                            isDefault: true,
                            steps: defaultQuickSteps
                          },
                          ...newItemLayouts.options.map((l) => ({
                            key: String(l.id),
                            slug: l.slug,
                            label: l.create_label ?? l.name,
                            isDefault: false,
                            steps: stepsFor(l)
                          }))
                        ].map((row) => (
                          <div
                            key={row.key}
                            className='group/newrow flex items-center rounded hover:bg-slate-100 dark:hover:bg-muted'
                          >
                            <button
                              type='button'
                              onClick={() => {
                                setNewItemMenuOpen(false)
                                // Goes through openTarget (not onOpenItem) so the
                                // layout slug rides the host's itemUrl mapping.
                                startNew(row.slug)
                              }}
                              className='flex min-w-0 flex-1 items-center px-2 py-1.5 text-left text-[12px] text-slate-700 dark:text-slate-200'
                            >
                              <span className='truncate'>{row.label}</span>
                              {row.isDefault && (
                                <span className='ml-auto pl-3 text-[10px] text-slate-400 dark:text-slate-500'>
                                  default
                                </span>
                              )}
                            </button>
                            {row.steps.length > 0 && (
                              <button
                                type='button'
                                data-cbv-quick-pick={row.slug ?? 'default'}
                                title='Quick pick — choose the related fields step by step, then open the form prefilled'
                                onClick={() => {
                                  setNewItemMenuOpen(false)
                                  setQuickPick({ slug: row.slug })
                                }}
                                className='mr-1 flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-slate-400 hover:bg-nvr-cyan/10 hover:text-nvr-navy dark:hover:text-nvr-cyan'
                              >
                                <Wand2 className='h-3 w-3' />
                                Quick pick
                              </button>
                            )}
                          </div>
                        ))}
                        {autofillCfg.data?.enabled && (
                          <>
                            <div className='my-1 border-t border-slate-100 dark:border-border' />
                            <button
                              type='button'
                              data-cbv-new-from-document
                              disabled={autofillBusy}
                              onClick={() => {
                                setNewItemMenuOpen(false)
                                newFromDocument(null)
                              }}
                              className='flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-100 disabled:opacity-60 dark:text-slate-200 dark:hover:bg-muted'
                              title='Upload a SOW, quote or spreadsheet — the new record opens with what it says proposed'
                            >
                              <FileText className='h-3.5 w-3.5 text-slate-400' />
                              New from document…
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className='flex items-stretch' data-cbv-newitem-split>
                    <button
                      type='button'
                      ref={newItemBtnRef}
                      onClick={() => startNew(null)}
                      className={cn(
                        'h-8 bg-nvr-cyan px-3 text-[12.5px] font-semibold text-white hover:brightness-105',
                        defaultQuickSteps.length > 0 || autofillCfg.data?.enabled
                          ? 'rounded-l-md'
                          : 'rounded-md'
                      )}
                    >
                      + {createLabel}
                    </button>
                    {defaultQuickSteps.length > 0 && (
                      <button
                        type='button'
                        data-cbv-quick-pick='default'
                        title='Quick pick — choose the related fields step by step, then open the form prefilled'
                        aria-label='Quick pick'
                        onClick={() => setQuickPick({ slug: null })}
                        className={cn(
                          'flex h-8 items-center border-l border-white/30 bg-nvr-cyan px-2 text-white hover:brightness-105',
                          !autofillCfg.data?.enabled && 'rounded-r-md'
                        )}
                      >
                        <Wand2 className='h-3.5 w-3.5' />
                      </button>
                    )}
                    {autofillCfg.data?.enabled && (
                      <button
                        type='button'
                        data-cbv-new-from-document
                        disabled={autofillBusy}
                        title='New from document — upload a SOW, quote or spreadsheet and review what it proposes'
                        aria-label='New from document'
                        onClick={() => newFromDocument(null)}
                        className='flex h-8 items-center rounded-r-md border-l border-white/30 bg-nvr-cyan px-2 text-white hover:brightness-105 disabled:opacity-60'
                      >
                        <FileText className='h-3.5 w-3.5' />
                      </button>
                    )}
                  </div>
                ))}
            </>
          }
        />
        <input
          ref={autofillInputRef}
          type='file'
          accept={(autofillCfg.data?.accept ?? []).join(',')}
          multiple
          className='hidden'
          onChange={onAutofillFile}
          data-cbv-autofill-input
        />
      </div>
      {quickPick && (
        <QuickPickerDialog
          collection={collection}
          layoutSlug={quickPick.slug}
          open
          onOpenChange={(o) => {
            if (!o) setQuickPick(null)
          }}
          noun={meta?.singular ?? 'record'}
          anchorEl={newItemMenuRef.current ?? newItemBtnRef.current}
          onDone={(prefill) => {
            setQuickPick(null)
            openTarget({ collection, itemId: 'new', layoutSlug: quickPick.slug, prefill })
          }}
        />
      )}

      {/* Deep-link context (dashboard tiles etc.) — visible + dismissable so a
          contextual landing never reads as "the list is mysteriously short". */}
      {linkConds.length > 0 && (
        <div className='flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-100 bg-nvr-cyan/[0.03] px-4 py-1.5 dark:border-slate-800'>
          <span className='text-[11px] font-medium text-slate-500 dark:text-slate-400'>
            Showing:
          </span>
          {linkConds.map((c, i) => (
            <span
              key={i}
              className='rounded border border-nvr-cyan/40 bg-nvr-cyan/[0.08] px-1.5 py-px text-[11px] text-slate-800 dark:text-slate-100'
            >
              {c.label ?? c.path.join('.')}
            </span>
          ))}
          <button
            type='button'
            onClick={() => setLinkConds([])}
            className='ml-1 text-[11px] text-slate-500 underline-offset-2 hover:text-slate-700 hover:underline dark:text-slate-400 dark:hover:text-slate-200'
          >
            Show all
          </button>
        </div>
      )}

      {/* Quick filters — persistent facet dropdowns; Apply commits to the
          server query (entire record set), Clear resets facets + column filters */}
      {canEditQuick && quickEdit.editing && (
        <QuickFilterBarEditor ctl={quickEdit} collection={collection} />
      )}
      {effQuickFilters.length > 0 && !(canEditQuick && quickEdit.editing) && (
        <div className='flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-100 bg-white px-4 py-1.5 dark:border-slate-800 dark:bg-slate-900'>
          {effQuickFilters.map((qf) => (
            <QuickFilterSelect
              key={qf.key}
              def={qf}
              allowedIds={restrictedIdsFor(qf)}
              scopeDefault={scopeSeededKeys.has(qf.key)}
              narrowBy={effQuickFilters
                .filter((o) => o.key !== qf.key && o.collection)
                .map((o) => ({
                  collection: o.collection,
                  field: o.value_field ?? 'id',
                  values: quickSel[o.key] ?? []
                }))}
              selected={quickSel[qf.key] ?? []}
              onChange={(vals) => {
                setQuickSel((sel) => ({ ...sel, [qf.key]: vals }))
                // Emptying a facet (its ✕) applies at once; picking still waits for Apply.
                if (vals.length === 0 && (appliedQuick[qf.key]?.length ?? 0) > 0) {
                  setAppliedQuick((a) => ({ ...a, [qf.key]: [] }))
                  setPage(1)
                }
              }}
            />
          ))}
          <button
            type='button'
            onClick={() => {
              setAppliedQuick(quickSel)
              setPage(1)
            }}
            className='h-6 rounded bg-nvr-cyan px-2.5 text-[11px] font-semibold text-white'
          >
            Apply
          </button>
          <button
            type='button'
            onClick={() => {
              setQuickSel({})
              setAppliedQuick({})
              setColFilters({})
              setPage(1)
            }}
            className='h-6 rounded border border-slate-200 px-2 text-[11px] text-slate-500 hover:text-slate-700 dark:border-slate-700 dark:text-slate-400'
          >
            Clear
          </button>
          {canEditQuick && (
            <QuickFilterEditButton
              ref={quickEditBtnRef}
              ctl={quickEdit}
              className='ml-0.5 border-l border-slate-200 pl-2 dark:border-slate-700'
            />
          )}
          <span className='ml-auto flex items-center gap-2'>
            {/* Who else is on this list, beside how many items it holds. */}
            {!viewersInHeader && <ListViewers kind='list' id={collection} className='h-6' />}
            {/* Phones show the count once, in the pager — not here as well. */}
            <span className='hidden text-[11px] text-slate-400 md:inline'>
              {totalUnknown ? (
                'count unavailable'
              ) : (
                <>
                  {totalApprox ? 'about ' : ''}
                  {fmtNum(total)} item{total === 1 ? '' : 's'}
                </>
              )}
            </span>
          </span>
        </div>
      )}

      {/* Saved views — the baseline "Default" pill only renders while no
          is_default view exists (once one does, its own ★ pill IS the default) */}
      <div className='flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-100 bg-white px-4 py-1.5 dark:border-slate-800 dark:bg-slate-900'>
        {!views.some((v) => v.is_default || v.role_default) && (
          <button
            type='button'
            onClick={clearView}
            className={`inline-flex h-6 items-center rounded-full border px-2.5 text-[12px] transition-colors ${
              activeViewId == null
                ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            Default
          </button>
        )}
        {views.map((v) => (
          <span
            key={v.id}
            data-view-pill={v.id}
            data-active={activeViewId === v.id ? 'true' : undefined}
            className={`inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[12px] transition-colors ${
              activeViewId === v.id
                ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
            }`}
          >
            {/* The leading ★ says "default"; for an admin on the active pill the default menu's
                own ★ says it, so it is not shown twice (rt-screens review). */}
            {(v.is_default || v.role_default) && !(isAdmin && activeViewId === v.id) && (
              <span
                title={
                  v.role_default
                    ? `Default for your role (${v.default_for_role_name ?? 'role'})`
                    : 'Collection default view'
                }
                className='text-[#00a5cc]'
              >
                ★
              </span>
            )}
            {v.is_shared && !v.is_default && !v.role_default && <span title='Shared'>⚭</span>}
            <button
              type='button'
              onClick={() => {
                // The open stamp (and the config review's "views nobody opens", #2020) follows
                // the active view; this marks it as the person's own choice.
                if (activeViewId !== v.id) viewClickRef.current = true
                applyView(v)
              }}
            >
              {v.name}
            </button>
            {viewChanged.has(v.id) && (
              <span
                data-view-changed={v.id}
                data-tip={viewChangedTip(viewChanged.get(v.id) as number)}
                aria-label={viewChangedTip(viewChanged.get(v.id) as number)}
                role='img'
                className='inline-flex items-center gap-1 rounded-full bg-nvr-cyan/15 px-1.5 text-[10.5px] font-semibold tabular-nums text-[#04516b] dark:bg-nvr-cyan/20 dark:text-nvr-cyan'
              >
                <span aria-hidden className='h-[5px] w-[5px] rounded-full bg-nvr-cyan' />
                <LiveCount
                  value={viewChanged.get(v.id) as number}
                  format={(n) => Number(n).toLocaleString()}
                />
              </span>
            )}
            {viewCounts.get(v.id) != null && (
              <span
                data-view-count={v.id}
                data-tip='Records matching this view right now (as you see them)'
                className='rounded-full bg-slate-100 px-1.5 text-[11.5px] font-medium tabular-nums text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              >
                <LiveCount
                  value={viewCounts.get(v.id) as number}
                  format={(n) => Number(n).toLocaleString()}
                />
              </span>
            )}
            {v.default_for_role && (
              <span
                data-view-role-default={v.default_for_role}
                title={`Default view for ${v.default_for_role_name ?? 'a role'}`}
                className='rounded bg-nvr-cyan/10 px-1 text-[10.5px] text-[#04516b] dark:text-nvr-cyan'
              >
                {v.default_for_role_name ?? 'role'} default
              </span>
            )}
            {activeViewId === v.id && (
              <>
                {/* Digest and "update with the current state" live in one ⋯ menu: four icons
                    inside the pill were too dense (rt-screens review). */}
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type='button'
                      aria-label={`More for the view ${v.name}`}
                      data-tip='Digest, update the view'
                      data-view-more={v.id}
                      className='inline-flex h-4 w-4 items-center justify-center rounded text-slate-500 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:text-slate-400 dark:hover:text-white'
                    >
                      {updateView.isPending && updateView.variables === v.id ? (
                        <Loader2 className='h-3 w-3 animate-spin' />
                      ) : viewJustSaved === v.id ? (
                        <Check
                          className='h-3 w-3 text-emerald-600 dark:text-emerald-400'
                          strokeWidth={3}
                        />
                      ) : (
                        <MoreHorizontal className='h-3.5 w-3.5' />
                      )}
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align='start' className='w-72 p-1'>
                    <button
                      type='button'
                      onClick={() => toggleViewSub.mutate(v.id)}
                      aria-label={`Toggle digest subscription for ${v.name}`}
                      className='flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-[12.5px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan'
                    >
                      {subForView(v.id) ? (
                        <Bell
                          className='mt-0.5 h-3.5 w-3.5 shrink-0 text-[#00a5cc]'
                          fill='currentColor'
                        />
                      ) : (
                        <BellOff className='mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500' />
                      )}
                      <span className='min-w-0'>
                        {subForView(v.id) ? 'Stop the daily digest' : 'Get a daily digest'}
                        <span className='block text-[11.5px] text-muted-foreground'>
                          {subForView(v.id)
                            ? 'You hear once a day about records that entered this view.'
                            : 'Once a day, hear about records that entered this view.'}
                        </span>
                      </span>
                    </button>
                    {canChangeView(v) && (
                      <button
                        type='button'
                        onClick={() => updateView.mutate(v.id)}
                        disabled={updateView.isPending && updateView.variables === v.id}
                        aria-label={`Update ${v.name}`}
                        data-view-update={v.id}
                        data-view-update-state={
                          updateView.isPending && updateView.variables === v.id
                            ? 'saving'
                            : viewJustSaved === v.id
                              ? 'saved'
                              : 'idle'
                        }
                        className='flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-[12.5px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:opacity-60'
                      >
                        <RotateCw className='mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500' />
                        <span className='min-w-0'>
                          {updateView.isPending && updateView.variables === v.id
                            ? 'Saving…'
                            : viewJustSaved === v.id
                              ? 'Saved'
                              : 'Update with the current filters and columns'}
                        </span>
                      </button>
                    )}
                  </PopoverContent>
                </Popover>
                {isAdmin && (
                  <ViewDefaultMenu
                    name={v.name}
                    isDefault={!!v.is_default}
                    roleId={v.default_for_role ?? null}
                    onCollectionDefault={(on) => setDefaultView.mutate({ id: v.id, on })}
                    onRoleDefault={(role) => setRoleDefault.mutate({ id: v.id, role })}
                  />
                )}
                {/* Two presses: one stray click deleted the shared workflows Default
                    view on prod (2026-11-09) and every list lost its columns. */}
                {canChangeView(v) && (isAdmin || !(v.is_default || v.default_for_role)) && (
                  <ConfirmButton
                    title={`Delete view ${v.name}`}
                    confirmLabel='Delete?'
                    confirmTitle={
                      v.is_default || v.default_for_role
                        ? `Delete "${v.name}"? Everyone who uses it as their default loses it`
                        : `Delete the view "${v.name}"?`
                    }
                    onConfirm={() => deleteView.mutate(v.id)}
                    className='hover:text-red-500'
                    // Armed inside the light view chip: a soft red pill with its own hover, so the
                    // cursor still on it after the first press never paints red text on solid red
                    // (Rob 2026-11-13, light and dark).
                    armedClassName='rounded bg-red-50 px-1.5 text-[11px] font-semibold text-red-700 ring-1 ring-inset ring-red-200 hover:bg-red-100 hover:text-red-800 dark:bg-red-500/15 dark:text-red-300 dark:ring-red-500/30 dark:hover:bg-red-500/25 dark:hover:text-red-200'
                  >
                    ✕
                  </ConfirmButton>
                )}
              </>
            )}
          </span>
        ))}
        {saveOpen ? (
          <form
            className='flex items-center gap-1'
            onSubmit={(e) => {
              e.preventDefault()
              if (saveName.trim()) saveView.mutate()
            }}
          >
            <input
              autoFocus
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              placeholder='View name…'
              className='h-6 w-32 rounded border border-slate-200 bg-slate-50 px-1.5 text-[11.5px] outline-none focus:border-nvr-cyan/50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
            />
            <button
              type='submit'
              disabled={!saveName.trim()}
              className='rounded bg-nvr-cyan px-2 py-0.5 text-[11px] font-semibold text-white disabled:opacity-40'
            >
              Save
            </button>
            <button
              type='button'
              onClick={() => setSaveOpen(false)}
              aria-label='Cancel'
              className='text-slate-400'
            >
              ✕
            </button>
          </form>
        ) : (
          <button
            type='button'
            onClick={() => setSaveOpen(true)}
            className='text-[12px] font-medium text-slate-400 hover:text-[#00a5cc]'
          >
            ☆ Save view
          </button>
        )}
        {/* No quick filters yet: administrators start the bar from here. */}
        {canEditQuick && effQuickFilters.length === 0 && !quickEdit.editing && (
          <QuickFilterEditButton
            ref={quickEditBtnRef}
            ctl={quickEdit}
            label='Add quick filters'
            className='ml-auto'
          />
        )}
      </div>

      {listAccessRegained && !error && (
        <AccessGrantedNote collection={collection} className='mx-4 mt-3' />
      )}
      {/* Error — a permission wall offers the access-request path (#55). */}
      {error != null && (
        <div className='mx-4 mt-3 flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-[13px] text-red-700 dark:border-red-900/40 dark:bg-red-900/10 dark:text-red-400'>
          <span className='min-w-0 flex-1'>
            {loadErrorStatus(error) === 503
              ? listLoadErrorText(error)
              : userErrorMessage(error, 'Failed to load records')}
          </span>
          {(error as { status?: number })?.status === 403 && !isFilterRefusal(error) && (
            <button
              type='button'
              disabled={accessRequested}
              onClick={() =>
                void client
                  .request(post('/access-requests', { collection }))
                  .then(() => setAccessRequested(true))
                  .catch(() => {})
              }
              className='h-7 shrink-0 rounded-md border border-red-300 px-2.5 text-[12px] font-medium hover:bg-red-100 disabled:opacity-60 dark:border-red-500/40 dark:hover:bg-red-900/20'
              data-request-access
            >
              {accessRequested ? 'Requested — an admin was notified' : 'Request access'}
            </button>
          )}
          {unknownFieldsOf(error).map((field) => (
            <button
              key={field}
              type='button'
              onClick={() => {
                const next = dropUnknownField(field, { filters, sort, colFilters })
                setFilters(next.filters)
                setSort(next.sort)
                setColFilters(next.colFilters)
                setPage(1)
              }}
              title={`Remove the filter or sort on "${field}" — this list cannot filter on it`}
              className='inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-red-300 bg-white px-2 text-[12px] font-medium line-through decoration-red-400 hover:bg-red-100 dark:border-red-500/40 dark:bg-transparent dark:hover:bg-red-900/20'
              data-cbv-broken-filter={field}
            >
              {field}
              <X aria-hidden className='h-3 w-3 no-underline' />
            </button>
          ))}
          {(error as { status?: number })?.status !== 403 &&
            unknownFieldsOf(error).length === 0 && (
              <button
                type='button'
                onClick={() => void refetch()}
                className='h-7 shrink-0 rounded-md border border-red-300 px-2.5 text-[12px] font-medium hover:bg-red-100 dark:border-red-500/40 dark:hover:bg-red-900/20'
                data-cbv-retry
              >
                Retry
              </button>
            )}
        </div>
      )}

      {altView === 'tree' && treeConfig ? (
        <div className='flex min-h-0 flex-1 flex-col p-4 pt-3'>
          <div className='flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'>
            <CollectionTree
              collection={collection}
              config={treeConfig}
              onOpen={(id) => openRow(id)}
              onAddChild={
                showCreate && bc.allow_create !== false
                  ? (parentId) =>
                      openTarget({
                        collection,
                        itemId: 'new',
                        prefill: { [treeConfig.parent_field]: parentId }
                      })
                  : undefined
              }
            />
          </div>
        </div>
      ) : altView && extraViews?.some((v) => v.key === altView) ? (
        <div className='flex min-h-0 flex-1 flex-col p-4 pt-3' data-cbv-extra-view={altView}>
          {extraViews.find((v) => v.key === altView)?.render()}
        </div>
      ) : null}
      {mapMode && geo ? (
        <div className='flex min-h-0 flex-1 flex-col p-4 pt-3'>
          <MapView
            collection={collection}
            latField={geo.latField}
            lngField={geo.lngField}
            labelField={geo.labelField}
            conditions={conditionsParam ?? null}
            search={appliedSearch}
            onOpen={(id) => openRow(id)}
          />
        </div>
      ) : null}
      {/* Table card — fills the remaining page height; the table scrolls
          inside it with sticky headers, pagination pinned at the bottom */}
      <div
        className={
          (mapMode && geo) ||
          (altView === 'tree' && treeConfig) ||
          (altView && extraViews?.some((v) => v.key === altView))
            ? 'hidden'
            : 'flex min-h-0 flex-1 flex-col p-4 pt-3'
        }
      >
        {filterSentenceText && (
          <p
            data-filter-sentence
            data-tip={filterSentenceText}
            aria-live='polite'
            className='mb-1.5 line-clamp-2 shrink-0 break-words px-0.5 text-[11.5px] text-slate-500 dark:text-slate-400'
          >
            {filterSentenceText}
          </p>
        )}
        <div
          ref={rowChanges.rootRef}
          className='nvr-fade-in relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900'
        >
          {/* #10 — an import or bulk change: one pill over the list, never in the toolbar. */}
          {liveBurst.label && (
            <LiveBurstPill label={liveBurst.label} onShow={showLiveChanges} className='bottom-28' />
          )}
          {/* Refetch overlay — rows stay visible (placeholderData) but dim so
              paginate/sort/filter visibly does something. Only while the rows on screen are
              the PREVIOUS key's: a page already painted from cache (the idle-prefetched next
              page, a poll, a live refresh) refreshes under the progress bar alone — dimming it
              made Next/Prev flash twice. */}
          {isFetching && !isLoading && (
            <div className='cbv-progress pointer-events-none absolute inset-x-0 top-0 z-[6] h-[3px] overflow-hidden' />
          )}
          {isFetching && !isLoading && isPlaceholderData && (
            <>
              <div className='cbv-overlay nvr-fade-in pointer-events-none absolute inset-0 z-[5] flex items-start justify-center bg-white/40 pt-24 dark:bg-slate-950/35'>
                <span className='nvr-pop-in flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-600 shadow-lg dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'>
                  <RotateCw aria-hidden className='h-3.5 w-3.5 animate-spin text-[#00a5cc]' />
                  {loadElapsed != null
                    ? `${listSlow.text ?? 'Still working'} — ${loadElapsed}s`
                    : 'Loading…'}
                </span>
              </div>
            </>
          )}
          {/* #3231 — a first load that is slow says why, floating (no layout shift). */}
          {isLoading && listSlow.slow && (
            <div className='pointer-events-none absolute inset-x-0 top-12 z-[6] flex justify-center px-4'>
              <SlowNoticeView reason={listSlow} variant='pill' />
            </div>
          )}
          <div
            ref={tableScrollRef}
            data-cbv-scroll
            className='min-h-0 flex-1 overflow-y-auto overflow-x-hidden'
          >
            {effectiveColumns.length === 0 ? (
              <div className='p-0'>
                <div className='flex h-8 items-center gap-6 border-b border-slate-200 bg-slate-50 px-4 dark:border-slate-700 dark:bg-slate-800'>
                  {[64, 90, 140, 80, 110, 70, 96, 120].map((w, i) => (
                    <span key={i} className='cbv-shimmer h-2.5 rounded' style={{ width: w }} />
                  ))}
                </div>
                {Array.from({ length: 14 }, (_, r) => (
                  <div
                    key={r}
                    className='flex h-8 items-center gap-6 border-b border-slate-100 px-4 dark:border-slate-800'
                  >
                    {[64, 90, 140, 80, 110, 70, 96, 120].map((w, i) => (
                      <span
                        key={i}
                        className='cbv-shimmer h-3 rounded'
                        style={{ width: w * (0.6 + ((r * 7 + i * 3) % 5) * 0.12) }}
                      />
                    ))}
                  </div>
                ))}
              </div>
            ) : (
              <table
                data-copy-cells=''
                // Separate borders, drawn per cell: a collapsed row border is
                // painted by the table, and on fractional row heights a pinned
                // (sticky, composited) cell covers it, so some rows lost their
                // line in the pinned columns. Each row's border-b class still
                // picks the colour; the cells inherit it. The last body row
                // drops its line above the totals row so the two don't stack.
                className={`w-full border-separate border-spacing-0 [&>thead>tr.border-b>th]:border-b [&>thead>tr.border-b>th]:[border-bottom-color:inherit] [&>tbody>tr.border-b>td]:border-b [&>tbody>tr.border-b>td]:[border-bottom-color:inherit] [&>tbody:has(+tfoot)>tr:last-child>td]:border-b-0 [&>tfoot>tr>td]:border-t-2 [&>tfoot>tr>td]:[border-top-color:inherit] ${density === 'comfortable' ? '[&_tbody_td]:py-2.5 [&_tbody_tr]:h-11 [&_tbody]:text-[12.5px]' : ''}`}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                <thead>
                  <tr className='border-b border-slate-200 dark:border-slate-700'>
                    {enableCheckboxes && (
                      <th
                        // Measured like any other pinned column — a hardcoded 36
                        // would drift from the real width and reopen the gap.
                        ref={pinRef('__checkbox__')}
                        className='sticky left-0 top-0 z-[4] h-8 w-11 bg-slate-50 py-0 pl-1.5 pr-3 dark:bg-slate-800'
                      >
                        {/* Same 16px leading slot the rows reserve for the
                          unseen mark, so the checkboxes stack in one column. */}
                        <span className='flex items-center gap-1'>
                          <UnseenDot change={null} />
                          {bulkMode && (
                            <input
                              type='checkbox'
                              checked={allSelected}
                              onChange={toggleAll}
                              aria-label='Select all'
                            />
                          )}
                        </span>
                      </th>
                    )}
                    {orderedCols.map((col) => {
                      const key = col.key
                      const pinned = !!pinOf(key)
                      const baseTh = `group/hcell sticky top-0 h-8 select-none whitespace-nowrap bg-slate-50 px-3 py-0 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:bg-slate-800 dark:text-slate-400 ${pinned ? 'z-[4]' : 'z-[2]'}`
                      const pinPart = pinCls(key, '', '')
                      // rt8 — In step sorts on the server by time in the current step.
                      if (col.kind === 'in_step') {
                        const active = sort === IN_STEP_SORT || sort === `-${IN_STEP_SORT}`
                        const desc = sort === `-${IN_STEP_SORT}`
                        return (
                          <th
                            key={key}
                            ref={pinned || layoutPins[key] ? pinRef(key) : undefined}
                            style={{ ...widthStyle(key), ...pinStyle(key) }}
                            onClick={() => nextSort(IN_STEP_SORT)}
                            aria-sort={active ? (desc ? 'descending' : 'ascending') : 'none'}
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                nextSort(IN_STEP_SORT)
                              }
                            }}
                            data-tip='How long each record has been in its current step. Sort: shortest first, then longest.'
                            className={`${baseTh} relative cursor-pointer text-left hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan ${pinPart}`}
                          >
                            {columnLabel(key)}
                            <span
                              aria-hidden
                              className={`ml-1 inline-block transition-colors duration-200 ${
                                active ? 'text-[#00a5cc]' : 'text-slate-300 dark:text-slate-500'
                              }`}
                            >
                              {active ? (desc ? '▼' : '▲') : '⇅'}
                            </span>
                            {pinButton(key)}
                          </th>
                        )
                      }
                      if (col.kind !== 'data') {
                        const label =
                          col.kind === 'state'
                            ? 'State'
                            : col.kind === 'entered'
                              ? 'Last State Change'
                              : col.kind === 'aging'
                                ? 'Aging'
                                : col.kind === 'owners'
                                  ? 'Owners'
                                  : col.kind === 'addendums'
                                    ? 'Addendums'
                                    : col.kind === 'fulfilment'
                                      ? bcFulfilment?.label
                                        ? `${bcFulfilment.label} shipped`
                                        : 'Shipped'
                                      : col.kind === 'integrations'
                                        ? 'Integrations'
                                        : col.kind === 'tasks'
                                          ? 'Tasks'
                                          : col.kind === 'formula'
                                            ? columnLabel(key)
                                            : ''
                        return (
                          <th
                            key={key}
                            ref={pinned || layoutPins[key] ? pinRef(key) : undefined}
                            style={pinStyle(key)}
                            className={`${baseTh} text-left ${col.kind === 'actions' ? 'w-20 px-2' : ''} ${pinPart}`}
                          >
                            {label}
                            {/* The actions column has no visible header; name it for a
                                screen reader (a11y A11Y-17). */}
                            {!label && <span className='sr-only'>Actions</span>}
                            {pinButton(key)}
                          </th>
                        )
                      }
                      const f0 = fieldByName.get(key)
                      const readOnlyComputed = !!(
                        f0?.computed_formula &&
                        !f0.computed_store &&
                        !f0.sql_filterable
                      )
                      const resolved = isResolvedCol(key) || readOnlyComputed
                      const active =
                        !resolved &&
                        (sort === key ||
                          sort === `-${key}` ||
                          sort.replace(/^-/, '').startsWith(`${key}.`))
                      const desc = sort.startsWith('-') && active
                      const f = fieldByName.get(key)
                      const label = columnLabel(key)
                      return (
                        <th
                          key={key}
                          ref={pinned || layoutPins[key] ? pinRef(key) : undefined}
                          style={{ ...widthStyle(key), ...pinStyle(key) }}
                          onClick={() => {
                            if (!resolved) nextSort(key)
                          }}
                          // Sortable headers say their order and answer the keyboard (army 11 N6).
                          aria-sort={
                            resolved
                              ? undefined
                              : active
                                ? desc
                                  ? 'descending'
                                  : 'ascending'
                                : 'none'
                          }
                          tabIndex={resolved ? undefined : 0}
                          onKeyDown={(e) => {
                            if (resolved || e.target !== e.currentTarget) return
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              nextSort(key)
                            }
                          }}
                          className={`${baseTh} relative ${isNumericCol(key) ? 'text-right' : 'text-left'} ${resolved ? '' : 'cursor-pointer hover:text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan'} ${pinPart}`}
                        >
                          {label}
                          {f?.computed_formula && (
                            <span
                              data-cbv-computed={readOnlyComputed ? 'read-only' : 'filterable'}
                              data-tip={
                                readOnlyComputed
                                  ? 'Calculated when the list is read, so it cannot be filtered or sorted.'
                                  : 'Calculated field.'
                              }
                              className='ml-1 text-violet-500 dark:text-violet-300'
                            >
                              ƒ
                            </span>
                          )}
                          {!resolved && (
                            <span
                              aria-hidden
                              className={`ml-1 inline-block transition-colors duration-200 ${
                                active ? 'text-[#00a5cc]' : 'text-slate-300 dark:text-slate-500'
                              }`}
                            >
                              {active ? (desc ? '▼' : '▲') : '⇅'}
                            </span>
                          )}
                          {pinButton(key)}
                          <ColumnHeaderMenu
                            label={label}
                            selectedCount={bulkMode ? selectedIds.length : 0}
                            setUnavailable={bulkSetUnavailable}
                            onSetSelected={
                              // A to-many column (an alias the list resolves) is offered too: the
                              // panel adds / replaces / removes its links.
                              f && !key.includes('.') && !f.computed_formula
                                ? () => setPointField({ field: key, nonce: Date.now() })
                                : undefined
                            }
                            totals={(() => {
                              const s = isNumericCol(key) && f ? totalsSupportOf(key) : null
                              if (!s) return undefined
                              const onChange = (fn: TotalFn | null) => setColumnTotal(key, fn)
                              if (s.kind === 'none')
                                return { fn: null, onChange, unavailable: s.why }
                              if (s.kind === 'derived')
                                return {
                                  fn: columnAggs[key] === 'sum' ? 'sum' : null,
                                  onChange,
                                  only: ['sum'] as TotalFn[],
                                  note: derivedTotalNote(s.terms)
                                }
                              return { fn: columnAggs[key] ?? null, onChange }
                            })()}
                          />
                          {resizeHandle(key)}
                        </th>
                      )
                    })}
                  </tr>
                  {/* Column-level filters — every control commits to the server
                    conditions, so filtering covers the entire record set */}
                  {(anyColFilterable || hasPipeline) && (
                    <tr className='border-b border-slate-200 dark:border-slate-700'>
                      {enableCheckboxes && (
                        <th className='sticky left-0 top-8 z-[4] w-11 bg-slate-50 py-1 pl-1.5 pr-3 dark:bg-slate-800'>
                          <span className='sr-only'>Filters</span>
                        </th>
                      )}
                      {orderedCols.map((col) => {
                        const key = col.key
                        const pinned = !!pinOf(key)
                        const baseTh = `sticky top-8 bg-slate-50 px-2 py-1 text-left font-normal dark:bg-slate-800 ${pinned ? 'z-[4]' : 'z-[2]'} ${pinCls(key, '', '')}`
                        if (col.kind === 'state') {
                          return (
                            <th key={key} style={pinStyle(key)} className={baseTh}>
                              <MultiPick
                                block
                                label='All'
                                options={stateFilterStates(
                                  pipelineTemplate?.states ?? [],
                                  colFilters.__state__?.kind === 'state'
                                    ? colFilters.__state__.value
                                    : []
                                ).map((st) => ({
                                  value: st.key,
                                  label: st.label ?? st.key
                                }))}
                                selected={
                                  colFilters.__state__?.kind === 'state'
                                    ? colFilters.__state__.value
                                    : []
                                }
                                onChange={(vals) =>
                                  setColFilter(
                                    '__state__',
                                    vals.length ? { kind: 'state', value: vals.map(String) } : null
                                  )
                                }
                              />
                            </th>
                          )
                        }
                        if (col.kind === 'fulfilment') {
                          const cur = colFilters.__fulfilment__
                          return (
                            <th key={key} style={pinStyle(key)} className={baseTh}>
                              <SimpleSelectXs
                                ariaLabel='Shipped filter'
                                value={cur?.kind === 'fulfilment' ? cur.value : ''}
                                options={[
                                  { value: '', label: 'All' },
                                  ...FULFILMENT_FILTER_OPTIONS.filter(
                                    (o) => o.value !== 'complete' || !!bcFulfilment?.remaining_field
                                  )
                                ]}
                                onChange={(v: string) =>
                                  setColFilter(
                                    '__fulfilment__',
                                    v
                                      ? {
                                          kind: 'fulfilment',
                                          value: v as 'none' | 'partial' | 'complete'
                                        }
                                      : null
                                  )
                                }
                              />
                            </th>
                          )
                        }
                        if (col.kind === 'aging') {
                          const cur = colFilters.__aging__
                          return (
                            <th
                              key={key}
                              style={pinStyle(key)}
                              className={baseTh}
                              data-aging-filter
                            >
                              <FilterControl
                                layout='cell'
                                def={{
                                  key: '__aging__',
                                  placeholder: 'Aging (hours)',
                                  type: 'range',
                                  range_unit: 'h'
                                }}
                                value={cur?.kind === 'aging' ? cur.value : ''}
                                onChange={(v) => {
                                  const val = typeof v === 'string' ? v : ''
                                  setColFilter(
                                    '__aging__',
                                    val.replace(':', '') ? { kind: 'aging', value: val } : null
                                  )
                                }}
                              />
                            </th>
                          )
                        }
                        if (col.kind === 'integrations') {
                          const cur = colFilters.__integrations__
                          const curVal = cur?.kind === 'integrations' ? cur.value : ''
                          return (
                            <th
                              key={key}
                              style={pinStyle(key)}
                              className={baseTh}
                              data-integration-filter={curVal}
                            >
                              <SimpleSelectXs
                                ariaLabel='Integrations filter'
                                value={curVal}
                                options={[
                                  { value: '', label: 'All' },
                                  ...INTEGRATIONS_FILTER_OPTIONS
                                ]}
                                onChange={(v: string) =>
                                  setColFilter(
                                    '__integrations__',
                                    v
                                      ? {
                                          kind: 'integrations',
                                          value: v as 'danger' | 'warning' | 'positive' | 'none'
                                        }
                                      : null
                                  )
                                }
                              />
                            </th>
                          )
                        }
                        if (col.kind === 'tasks') {
                          const cur = colFilters.__tasks__
                          const curVal = cur?.kind === 'tasks' ? cur.value : ''
                          return (
                            <th
                              key={key}
                              style={pinStyle(key)}
                              className={baseTh}
                              data-cbv-tasks-filter={curVal}
                            >
                              <SimpleSelectXs
                                ariaLabel='Tasks filter'
                                value={curVal}
                                options={[
                                  { value: '', label: 'All' },
                                  { value: 'open', label: 'Has open tasks' },
                                  { value: 'overdue', label: 'Overdue tasks' },
                                  { value: 'none', label: 'No open tasks' }
                                ]}
                                onChange={(v: string) =>
                                  setColFilter(
                                    '__tasks__',
                                    v
                                      ? { kind: 'tasks', value: v as 'open' | 'overdue' | 'none' }
                                      : null
                                  )
                                }
                              />
                            </th>
                          )
                        }
                        if (col.kind !== 'data') {
                          return (
                            <th
                              key={key}
                              style={pinStyle(key)}
                              className={`${baseTh} ${col.kind === 'actions' ? 'w-20' : ''}`}
                            >
                              <span className='sr-only'>No filter</span>
                            </th>
                          )
                        }
                        return (
                          <th key={key} style={pinStyle(key)} className={baseTh}>
                            {renderColFilter(key)}
                          </th>
                        )
                      })}
                    </tr>
                  )}
                </thead>
                {/* Tabular figures (proportional ones leave numeric columns ragged)
                  and an explicit 12px base — cells with no size of their own were
                  inheriting the table's 13px and reading a step larger than the rest. */}
                <tbody key={dataUpdatedAt} className='text-[12px] tabular-nums'>
                  {isLoading ? (
                    // #3229 — one placeholder per real column, real row height (h-8, or the
                    // table's comfortable h-11), real pins/widths: nothing moves on arrival.
                    <TableSkeletonRows
                      columns={skeletonCols}
                      rows={Math.min(effPageSize, 20)}
                      rowClassName='h-8'
                      cellClassName='px-3 py-1.5'
                      leadingCells={enableCheckboxes ? 1 : 0}
                      cellStyle={(k) => ({ ...widthStyle(k), ...pinStyle(k) })}
                      barClassName='cbv-shimmer'
                    />
                  ) : rows.length === 0 ? (
                    <tr>
                      <td colSpan={effectiveColumns.length + extraCols} className='nvr-fade-in p-0'>
                        <div
                          className='sticky left-0 py-16'
                          style={emptyViewport ? { width: emptyViewport } : undefined}
                          data-cbv-empty
                        >
                          {(() => {
                            // #620 — a collection with zero rows and no active
                            // narrowing shows its configured empty state (what this
                            // collection is for + where to start), not a search tip.
                            const noNarrowing =
                              filters.length === 0 &&
                              Object.keys(colFilters).length === 0 &&
                              !Object.values(appliedQuick).some((v) => v.length > 0) &&
                              !appliedSearch
                            const es = meta?.empty_state
                            if (noNarrowing && es && (es.title || es.message)) {
                              const ctaHref = es.cta_url ?? ''
                              const internal = ctaHref.startsWith('/')
                              const safeExternal = /^https?:\/\//.test(ctaHref)
                              return (
                                <div className='flex flex-col items-center gap-2 text-center'>
                                  <p className='text-[14px] font-semibold text-slate-700 dark:text-slate-200'>
                                    {es.title || 'Nothing here yet'}
                                  </p>
                                  {es.message && (
                                    <p className='max-w-[52ch] text-[12.5px] leading-relaxed text-slate-500 dark:text-muted-foreground'>
                                      {es.message}
                                    </p>
                                  )}
                                  {es.cta_label && (internal || safeExternal) && (
                                    <a
                                      href={ctaHref}
                                      target={internal ? undefined : '_blank'}
                                      rel={internal ? undefined : 'noreferrer'}
                                      className='mt-1 inline-flex h-8 items-center rounded-md bg-nvr-cyan px-3.5 text-[12.5px] font-semibold text-white'
                                    >
                                      {es.cta_label}
                                    </a>
                                  )}
                                </div>
                              )
                            }
                            // A failed read has no rows to be "no match" for: the banner above says why.
                            if (error != null) return null
                            const foundElsewhereShown = total === 0 && !aiResult && !!appliedSearch
                            return (
                              <div className='flex flex-col items-center gap-2 text-center'>
                                <span className='flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800'>
                                  <Search
                                    aria-hidden
                                    className='h-4.5 w-4.5 h-5 w-5 text-slate-400'
                                  />
                                </span>
                                <p className='text-[13.5px] font-medium text-slate-600 dark:text-slate-300'>
                                  No records match
                                </p>
                                {total === 0 && (hiddenByDefault ?? 0) > 0 && (
                                  <p
                                    className='max-w-[52ch] text-[12px] text-slate-600 dark:text-slate-300'
                                    data-cbv-default-hiding={hiddenByDefault}
                                  >
                                    Your default{' '}
                                    {softDefaultQuick.map((qf) => qf.label).join(' and ')} filter is
                                    hiding {fmtNum(hiddenByDefault ?? 0)} record
                                    {hiddenByDefault === 1 ? '' : 's'} ·{' '}
                                    <button
                                      type='button'
                                      onClick={showWithoutDefaults}
                                      className='font-medium text-[#0284a8] underline-offset-2 hover:underline dark:text-nvr-cyan'
                                    >
                                      Show all
                                    </button>
                                  </p>
                                )}
                                {/* An id typed into the wrong list (or hidden by this list's
                                  filters): say where the record is. One lookup, only here.
                                  The answer takes the place of the usual hint, so "Clear all
                                  filters" below does not move when it arrives; a background
                                  refetch of the list asks nothing and leaves it where it is. */}
                                <FoundElsewhere
                                  term={appliedSearch}
                                  collection={collection}
                                  show={foundElsewhereShown}
                                  ask={foundElsewhereShown && !isFetching}
                                  fallback={
                                    total === 0 && (hiddenByDefault ?? 0) > 0 ? null : (
                                      <p className='text-[12px] text-slate-400'>
                                        Try adjusting your search or filters.
                                      </p>
                                    )
                                  }
                                />
                                {(filters.length > 0 ||
                                  Object.keys(colFilters).length > 0 ||
                                  Object.values(appliedQuick).some((v) => v.length > 0) ||
                                  appliedSearch) && (
                                  <button
                                    type='button'
                                    onClick={() => {
                                      setFilters([])
                                      setColFilters({})
                                      setQuickSel({})
                                      setAppliedQuick({})
                                      setSearch('')
                                      setPage(1)
                                    }}
                                    className='mt-1 h-7 rounded-md border border-slate-200 px-3 text-[12px] font-medium text-slate-600 hover:border-nvr-cyan/40 hover:text-[#00a5cc] dark:border-slate-700 dark:text-slate-300'
                                  >
                                    Clear all filters
                                  </button>
                                )}
                              </div>
                            )
                          })()}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    renderList.map((entry, rowIdx) => {
                      const enterStyle = { animationDelay: `${Math.min(rowIdx, 14) * 16}ms` }
                      if (entry.kind === 'header') {
                        return (
                          <tr
                            key={`__group__${entry.gkey}`}
                            data-group-key={entry.gkey}
                            onClick={() =>
                              setCollapsedGroups((prev) => {
                                const next = new Set(prev)
                                if (next.has(entry.gkey)) next.delete(entry.gkey)
                                else next.add(entry.gkey)
                                return next
                              })
                            }
                            style={enterStyle}
                            className='nvr-row-enter cursor-pointer border-b border-slate-200 bg-slate-50/80 transition-colors hover:bg-slate-100/80 dark:border-slate-700 dark:bg-muted/40'
                          >
                            <td
                              className='px-3 py-1.5'
                              colSpan={effectiveColumns.length + extraCols}
                            >
                              <span className='flex items-center gap-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-200'>
                                <ChevronDown
                                  className={`h-3.5 w-3.5 text-slate-400 transition-transform duration-200 ${
                                    collapsedGroups.has(entry.gkey) ? '-rotate-90' : ''
                                  }`}
                                />
                                {entry.label}
                                <span className='rounded-full bg-slate-200/70 px-1.5 text-[10.5px] font-semibold tabular-nums text-slate-500 dark:bg-muted dark:text-slate-400'>
                                  {entry.count}
                                </span>
                              </span>
                            </td>
                          </tr>
                        )
                      }
                      const row = entry.row
                      const id = row.id as string | number
                      const isSelected = selectedIds.includes(id)
                      const state = pipelineData?.instances?.[String(id)]
                      const risk = riskMap[String(id)]
                      const unseen = unseenMap?.[String(id)]
                      const rowLock = rowLocks.get(String(id)) ?? null
                      const pickerExcluded = isPickerExcluded(collection, id)
                      // Changed since the person last opened this view (item 10): an
                      // opaque pale tint (pinned cells copy it), under risk and selection.
                      const viewChangedRow = !!viewChangedSet?.has(String(id))
                      const riskTint =
                        !isSelected && risk
                          ? rowHighlightClass(risk.color)
                          : !isSelected && viewChangedRow
                            ? VIEW_CHANGED_ROW_CLASS
                            : undefined
                      // Every row state paints an OPAQUE colour on the row itself and the
                      // pinned cells inherit it (lib/row-surface.ts), so pinned columns
                      // match the row in every state, hovered or not, light and dark.
                      const rowBg = isSelected
                        ? ROW_SURFACE_SELECTED
                        : risk
                          ? (riskTint ?? ROW_SURFACE)
                          : viewChangedRow
                            ? `${VIEW_CHANGED_ROW_CLASS} ${ROW_SURFACE_HOVER}`
                            : `${ROW_SURFACE} ${ROW_SURFACE_HOVER}`
                      const stickyBg = PINNED_CELL_SURFACE
                      const movingChip = steadyGroups.movingTo(String(id))
                      // Where the chip sits: over the tail of the row's longest text (a name,
                      // already truncated), never over a short identifier it would hide.
                      const movingChipKey = movingChip
                        ? (orderedCols
                            .map((c) => ({ k: c.key, n: String(row[c.key] ?? '').length }))
                            .sort((a, b) => b.n - a.n)[0]?.k ?? orderedCols[0]?.key)
                        : null
                      return (
                        <tr
                          key={String(id)}
                          {...askDrag({ collection, id: String(id) })}
                          {...rowOpenProps(id)}
                          data-row-key={String(id)}
                          title={
                            (rowGone(String(id)) ? GONE_ROW_TITLE : undefined) ??
                            (steadyGroups.movingTo(String(id)) != null
                              ? movingRowTitle(steadyGroups.movingTo(String(id)) as string)
                              : undefined) ??
                            rowChanges.titleFor(String(id)) ??
                            (rowLock && !rowLock.is_mine ? lockLabel(rowLock) : undefined) ??
                            (risk ? `At risk — ${risk.rule}` : undefined) ??
                            (pickerExcluded ? PICKER_EXCLUDED_TITLE : undefined)
                          }
                          data-picker-excluded={pickerExcluded ? '' : undefined}
                          data-row-gone={rowGone(String(id)) ? '' : undefined}
                          style={enterStyle}
                          className={`nvr-row-enter group h-8 cursor-pointer border-b border-slate-100 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan dark:border-slate-800 ${rowBg} ${pickerExcluded ? PICKER_EXCLUDED_ROW_CLASS : ''} ${
                            rowGone(String(id)) ? GONE_ROW_CLASS : ''
                          }`}
                        >
                          {/* stopPropagation only — the checkbox's own onChange
                            toggles; toggling here too would double-toggle. */}
                          {enableCheckboxes && (
                            <td
                              className={`sticky left-0 z-[1] w-11 py-1.5 pl-1.5 pr-3 ${stickyBg}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span className='flex items-center gap-1'>
                                {rowLock ||
                                rowChanges.isNew(String(id)) ||
                                rowGone(String(id)) ||
                                steadyGroups.movingTo(String(id)) != null ? (
                                  <LiveRowMark
                                    lock={rowLock}
                                    isNew={rowChanges.isNew(String(id))}
                                    gone={rowGone(String(id))}
                                    movingTo={steadyGroups.movingTo(String(id))}
                                    dataAttr='data-cbv-live-mark'
                                  />
                                ) : rowViewers[rowPresenceKey(collection, String(id))] ? (
                                  <RowPresence
                                    viewers={rowViewers[rowPresenceKey(collection, String(id))]}
                                    dataAttr='data-cbv-presence'
                                  />
                                ) : !unseen && viewChangedRow ? (
                                  <ViewChangedMark />
                                ) : (
                                  <UnseenDot
                                    change={unseen}
                                    dataAttr='data-cbv-unseen'
                                    collection={collection}
                                    itemId={String(id)}
                                    onOpen={() => openRow(id)}
                                  />
                                )}
                                <BulkRowMark rowId={id} />
                                {bulkMode && (
                                  <input
                                    type='checkbox'
                                    checked={isSelected}
                                    onChange={() => toggleRow(id)}
                                    // Named as people know the record (army 11 N5), never its row id.
                                    aria-label={`Select ${recordRefLabel(meta, row, id, collection) || 'this record'}`}
                                  />
                                )}
                              </span>
                            </td>
                          )}
                          {orderedCols.map((col) => {
                            const key = col.key
                            if (col.kind === 'state') {
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  onContextMenu={(e) => {
                                    e.preventDefault()
                                    setCellMenu({
                                      x: e.clientX,
                                      y: e.clientY,
                                      key,
                                      row,
                                      cellText: (e.currentTarget as HTMLElement).innerText.trim()
                                    })
                                  }}
                                  className={`whitespace-nowrap px-3 py-1.5 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  {/* rt6 — the pill gives way (truncates) before the send marks
                                      do: the marks never run under the next column. */}
                                  <div className='flex min-w-0 items-center'>
                                    {state ? (
                                      <span
                                        className='inline-flex min-w-0 items-center gap-1.5 rounded-full py-0.5 pl-2 pr-2.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200'
                                        style={{
                                          backgroundColor: `${state.state_color ?? '#6b7280'}1f`
                                        }}
                                      >
                                        <span
                                          aria-hidden
                                          className='h-1.5 w-1.5 shrink-0 rounded-full'
                                          style={{
                                            backgroundColor: state.state_color ?? '#6b7280'
                                          }}
                                        />
                                        <span className='truncate'>
                                          {state.state_label ?? state.state_key ?? '?'}
                                        </span>
                                        {state.via_addendum && (
                                          <span
                                            data-tip={`Addendum "${state.via_addendum.title ?? ''}" in approval — record itself is ${state.record_state_label ?? 'unchanged'}`}
                                            className='ml-0.5 rounded-sm bg-amber-500/15 px-1 text-[9px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-300'
                                          >
                                            Addendum
                                          </span>
                                        )}
                                      </span>
                                    ) : integrationsEnabled ||
                                      !(sendStatus?.[String(id)]?.length ?? 0) ? (
                                      <span className='text-[12px] text-slate-300'>—</span>
                                    ) : null}
                                    {/* rt4 #10 — the row's sends, beside its state when the list has
                                      no integrations column to carry them. */}
                                    {!integrationsEnabled && (
                                      <SendStatusMarks
                                        facts={sendStatus?.[String(id)]}
                                        className='ml-1.5'
                                      />
                                    )}
                                  </div>
                                </td>
                              )
                            }
                            if (col.kind === 'in_step') {
                              const inst = pipelineData?.instances?.[String(id)]
                              return (
                                <td
                                  key={key}
                                  style={{ ...widthStyle(key), ...pinStyle(key) }}
                                  className={`whitespace-nowrap px-3 py-1.5 text-[12px] ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  <InStepCell
                                    stepLabel={inst?.state_label}
                                    enteredAt={inst?.entered_at}
                                    done={!!inst?.completed_at}
                                  />
                                </td>
                              )
                            }
                            if (col.kind === 'entered') {
                              const inst = pipelineData?.instances?.[String(id)]
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1.5 text-[12px] tabular-nums text-slate-600 dark:text-slate-300 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  {inst?.entered_at ? (
                                    formatValue(inst.entered_at, {
                                      type: 'datetime',
                                      template: 'MM/DD/YYYY - h:mmA'
                                    })
                                  ) : (
                                    <span className='text-slate-300 dark:text-slate-600'>—</span>
                                  )}
                                </td>
                              )
                            }
                            if (col.kind === 'aging') {
                              const inst = pipelineData?.instances?.[String(id)]
                              const at = inst?.entered_at
                                ? new Date(inst.entered_at).getTime()
                                : NaN
                              const hours =
                                inst?.completed_at || !Number.isFinite(at)
                                  ? null
                                  : (Date.now() - at) / 3_600_000
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  data-tip={
                                    hours != null && inst?.entered_at
                                      ? `In ${inst.state_label ?? 'this state'} since ${formatDateTime(inst.entered_at)}`
                                      : undefined
                                  }
                                  className={`whitespace-nowrap px-3 py-1.5 text-[12px] tabular-nums text-slate-600 dark:text-slate-300 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  {hours == null ? (
                                    <span className='text-slate-300 dark:text-slate-600'>—</span>
                                  ) : (
                                    humanHours(hours)
                                  )}
                                </td>
                              )
                            }
                            if (col.kind === 'owners') {
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <UserRosterCluster
                                    users={ownersByItem?.[String(id)] ?? []}
                                    showSingleName={false}
                                  />
                                </td>
                              )
                            }
                            if (col.kind === 'addendums') {
                              const a = addendumSummary?.[String(id)]
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1.5 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  <AddendumSummaryPill summary={a} />
                                </td>
                              )
                            }
                            if (col.kind === 'fulfilment' && bcFulfilment) {
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1.5 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <FulfilmentPill
                                    collection={collection}
                                    itemId={String(id)}
                                    figures={fulfilmentFigures(
                                      row[bcFulfilment.shipped_field],
                                      row[bcFulfilment.requested_field]
                                    )}
                                    label={bcFulfilment.label}
                                  />
                                </td>
                              )
                            }
                            if (col.kind === 'integrations') {
                              const sendFacts = sendStatus?.[String(id)]
                              const dotRows = integrationsSummary?.[String(id)]
                              // The empty dash only when nothing else is in the cell: never "— ⊗".
                              const showDots =
                                dotsForRecord(dotRows ?? []).length > 0 ||
                                !Array.isArray(sendFacts) ||
                                sendFacts.length === 0
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1.5 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  <span className='inline-flex items-center gap-2'>
                                    {showDots && <IntegrationDots rows={dotRows} />}
                                    <SendStatusMarks facts={sendFacts} />
                                  </span>
                                </td>
                              )
                            }
                            if (col.kind === 'tasks') {
                              const tc = taskCounts?.[String(id)]
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`whitespace-nowrap px-3 py-1.5 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                  data-cbv-task-count={tc?.open ?? 0}
                                >
                                  {tc && tc.open > 0 ? (
                                    <span
                                      className={
                                        tc.overdue > 0
                                          ? 'rounded-full bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-red-600 dark:text-red-400'
                                          : 'rounded-full bg-slate-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-slate-600 dark:text-slate-300'
                                      }
                                      data-tip={
                                        tc.overdue > 0
                                          ? `${tc.open} open task${tc.open === 1 ? '' : 's'}, ${tc.overdue} overdue`
                                          : `${tc.open} open task${tc.open === 1 ? '' : 's'}`
                                      }
                                    >
                                      {tc.open}
                                      {tc.overdue > 0 ? ` · ${tc.overdue} overdue` : ''}
                                    </span>
                                  ) : (
                                    <span className='text-[11px] text-slate-400'>—</span>
                                  )}
                                </td>
                              )
                            }
                            if (col.kind === 'formula') {
                              const value = formulaValue(row, key)
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  data-cbv-formula-cell={key}
                                  data-tip={formulaTip(row, key)}
                                  className={`whitespace-nowrap px-3 py-1.5 text-right tabular-nums text-slate-700 dark:text-slate-200 ${pinCls(key, 'z-[1]', stickyBg)}`}
                                >
                                  {value == null ? (
                                    <span className='text-slate-300 dark:text-slate-600'>—</span>
                                  ) : columnFormats[key] ? (
                                    formatValue(String(value), columnFormats[key])
                                  ) : (
                                    fmtNum(Math.round(value * 100) / 100)
                                  )}
                                </td>
                              )
                            }
                            if (col.kind === 'actions') {
                              return (
                                <td
                                  key={key}
                                  style={pinStyle(key)}
                                  className={`w-20 whitespace-nowrap px-2 py-1 text-right ${pinCls(key, 'z-[1]', stickyBg)}`}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <RowActionsMenu
                                    collection={collection}
                                    id={id}
                                    hasPipeline={hasPipeline}
                                    onOpen={() => openRow(id)}
                                    onPeek={() =>
                                      recordDrill.push([{ collection, itemId: String(id) }])
                                    }
                                    onAudit={() => setAuditId(String(id))}
                                    urlFor={urlFor}
                                    onDeleted={() => deleteRow.mutate(id)}
                                    row={row}
                                    bulkEnabledKeys={bc.bulk_actions ?? null}
                                    disabled={bulkMode}
                                    hostActions={rowMenuActions?.({ id, row: row ?? null })}
                                  />
                                </td>
                              )
                            }
                            const drill = isResolvedCol(key) ? resolvedDrill(id, key) : null
                            const m2oRel = !isResolvedCol(key)
                              ? isM2OField(relations, collection, key)
                              : null
                            return (
                              <td
                                key={key}
                                style={{ ...widthStyle(key), ...pinStyle(key) }}
                                onContextMenu={(e) => {
                                  e.preventDefault()
                                  setCellMenu({
                                    x: e.clientX,
                                    y: e.clientY,
                                    key,
                                    row,
                                    cellText: (e.currentTarget as HTMLElement).innerText.trim()
                                  })
                                }}
                                className={`whitespace-nowrap px-3 py-1.5 ${isNumericCol(key) ? 'text-right' : ''} ${pinCls(key, 'z-[1]', stickyBg)}${movingChip && key === movingChipKey ? ' relative' : ''}`}
                              >
                                {/* rt9 review: a held row in a grouped list says where it goes, in
                                    words (the counts above already moved). */}
                                {movingChip && key === movingChipKey && (
                                  <MovingRowChip
                                    to={movingChip}
                                    className='absolute right-2 top-1/2 z-[2] -translate-y-1/2 shadow-sm'
                                  />
                                )}
                                {wrapInline(
                                  row,
                                  key,
                                  !!rowLock && !rowLock.is_mine,
                                  isResolvedCol(key) ? (
                                    resolvedTargetFor(key) === 'nivaro_users' ? (
                                      (() => {
                                        const upath = key.includes('.')
                                          ? key
                                          : aliasPathByField[key]
                                        const uids =
                                          resolvedData?.rows?.[String(id)]?.[upath]?.ids ?? []
                                        const val = resolvedFor(id, key) ?? ''
                                        if (uids.length === 0 || !val || val === '—')
                                          return (
                                            <span className='text-[12px] text-slate-300'>—</span>
                                          )
                                        if (uids.length === 1)
                                          return (
                                            <span onClick={(e) => e.stopPropagation()}>
                                              <UserChip userId={String(uids[0])} size='compact' />
                                            </span>
                                          )
                                        const names = val.split(', ')
                                        return (
                                          <UserRosterCluster
                                            users={uids.map((uid, i) => ({
                                              id: String(uid),
                                              name: names[i] ?? String(uid)
                                            }))}
                                            showSingleName={false}
                                          />
                                        )
                                      })()
                                    ) : drill && resolvedFor(id, key) !== '—' ? (
                                      <button
                                        type='button'
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          recordDrill.push([
                                            { collection: drill.target, itemId: drill.id }
                                          ])
                                        }}
                                        data-tip={resolvedFor(id, key) ?? undefined}
                                        className='block max-w-[var(--cbv-cell-max,260px)] truncate text-left text-[12px] font-medium text-slate-700 underline decoration-slate-300 underline-offset-2 transition-colors hover:text-[#0284c7] hover:decoration-[#0284c7] dark:text-slate-200 dark:decoration-slate-600 dark:hover:text-[#38bdf8]'
                                      >
                                        {columnFormats[key]?.type === 'count' && isFilesCol(key)
                                          ? '📎 '
                                          : ''}
                                        {fmtCell(resolvedFor(id, key) ?? '', key, id)}
                                      </button>
                                    ) : (
                                      <span
                                        className='block max-w-[var(--cbv-cell-max,260px)] truncate text-[12px] text-slate-700 dark:text-slate-200'
                                        data-tip={resolvedFor(id, key) ?? undefined}
                                      >
                                        {resolvedFor(id, key) != null ? (
                                          `${columnFormats[key]?.type === 'count' && isFilesCol(key) ? '📎 ' : ''}${fmtCell(resolvedFor(id, key) ?? '', key, id)}`
                                        ) : (
                                          <span className='inline-block h-3.5 w-16 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
                                        )}
                                      </span>
                                    )
                                  ) : m2oRel?.one_collection === 'nivaro_users' &&
                                    row[key] != null ? (
                                    <span onClick={(e) => e.stopPropagation()}>
                                      <UserChip userId={String(row[key])} size='compact' />
                                    </span>
                                  ) : m2oRel?.one_collection &&
                                    row[key] != null &&
                                    !isSystemCol(m2oRel.one_collection) ? (
                                    <button
                                      type='button'
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        recordDrill.push([
                                          {
                                            collection: m2oRel.one_collection as string,
                                            itemId: String(row[key])
                                          }
                                        ])
                                      }}
                                      className='text-left text-[12px] font-medium text-slate-700 underline decoration-slate-300 underline-offset-2 transition-colors hover:text-[#0284c7] hover:decoration-[#0284c7] dark:text-slate-200 dark:decoration-slate-600 dark:hover:text-[#38bdf8]'
                                    >
                                      <RelationLabel
                                        relatedCollection={m2oRel.one_collection as string}
                                        id={row[key]}
                                      />
                                    </button>
                                  ) : key === 'id' && friendlyIdOf(meta, row) ? (
                                    // #776 — the readable id; the internal one on hover.
                                    <span
                                      data-record-ref
                                      data-tip={`#${String(row.id)}`}
                                      className='font-mono text-[12px] text-slate-700 dark:text-slate-200'
                                    >
                                      {friendlyIdOf(meta, row)}
                                    </span>
                                  ) : columnFormats[key] && row[key] != null ? (
                                    <span
                                      className={cn(
                                        'text-[12px] tabular-nums text-slate-700 dark:text-slate-200',
                                        tintFor(row[key], columnTints[key]) &&
                                          TINT_TEXT[tintFor(row[key], columnTints[key])!]
                                      )}
                                    >
                                      {formatValue(String(row[key]), columnFormats[key])}
                                    </span>
                                  ) : tintFor(row[key], columnTints[key]) ? (
                                    <span
                                      className={cn(
                                        'text-[12px]',
                                        TINT_TEXT[tintFor(row[key], columnTints[key])!]
                                      )}
                                    >
                                      <CellValue
                                        collection={collection}
                                        field={key}
                                        fieldType={fieldByName.get(key)?.type ?? null}
                                        fieldMeta={fieldByName.get(key)}
                                        value={row[key]}
                                        relations={relations}
                                      />
                                    </span>
                                  ) : (
                                    <CellValue
                                      collection={collection}
                                      field={key}
                                      fieldType={fieldByName.get(key)?.type ?? null}
                                      fieldMeta={fieldByName.get(key)}
                                      value={row[key]}
                                      relations={relations}
                                    />
                                  )
                                )}
                              </td>
                            )
                          })}
                        </tr>
                      )
                    })
                  )}
                </tbody>
                {showTotals && (
                  <tfoot className='text-[12px] tabular-nums' data-cbv-totals>
                    <tr className='sticky bottom-0 z-[2] border-t-2 border-slate-200 bg-slate-50 font-medium dark:border-slate-700 dark:bg-slate-800'>
                      {enableCheckboxes && (
                        <td className='sticky left-0 z-[3] w-11 bg-slate-50 py-1.5 pl-1.5 pr-3 dark:bg-slate-800' />
                      )}
                      {orderedCols.map((col, ci) => {
                        const key = col.key
                        const fn = columnAggs[key]
                        const t = fn ? columnTotals[key] : undefined
                        const short = fn
                          ? { sum: 'Sum', avg: 'Avg', min: 'Min', max: 'Max', count: 'Count' }[fn]
                          : ''
                        return (
                          <td
                            key={key}
                            data-cbv-total-cell={t ? key : undefined}
                            className={`whitespace-nowrap px-3 py-1.5 ${t ? 'text-right' : ''} ${pinCls(key, 'z-[3]', 'bg-slate-50 dark:bg-slate-800')}`}
                            style={pinStyle(key)}
                            data-tip={
                              t && fn
                                ? t.failed
                                  ? `This ${short.toLowerCase()} could not be worked out`
                                  : (() => {
                                      const tip = totalTip(
                                        fn,
                                        columnLabel(key),
                                        totalUnknown ? null : total
                                      )
                                      const s = totalsSupportOf(key)
                                      return s?.kind === 'derived'
                                        ? `${tip}, worked out as ${derivedFormulaText(s.terms)}`
                                        : tip
                                    })()
                                : undefined
                            }
                          >
                            {t && fn ? (
                              <span className='inline-flex items-baseline gap-1.5'>
                                <span className='text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500'>
                                  {short}
                                </span>
                                {t.loading ? (
                                  <Skeleton className='inline-block h-3 w-12 align-middle' />
                                ) : (
                                  <span className='text-slate-700 dark:text-slate-200'>
                                    {t.value == null || t.failed
                                      ? '—'
                                      : formatTotal(
                                          t.value,
                                          fn,
                                          columnFormats[key],
                                          fieldByName.get(key)
                                        )}
                                  </span>
                                )}
                              </span>
                            ) : ci === 0 ? (
                              <span className='text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                                Σ totals
                              </span>
                            ) : null}
                          </td>
                        )
                      })}
                    </tr>
                  </tfoot>
                )}
              </table>
            )}
          </div>
          <HScrollProxy scrollerRef={tableScrollRef} />
          <RowHighlightLegend
            collections={collection ? [collection] : []}
            selectedIds={riskFilter}
            onToggle={(rule) => {
              setRiskFilter((v) =>
                rule.ids.some((id) => v.includes(id))
                  ? v.filter((id) => !rule.ids.includes(id))
                  : [...v, ...rule.ids]
              )
              setPage(1)
            }}
            className='shrink-0 border-t border-slate-100 bg-white px-3 py-1.5 dark:border-slate-800 dark:bg-slate-900'
          />
          {groupBy && total > 500 && (
            <p className='shrink-0 border-t border-slate-100 bg-white px-3 py-2 text-[12px] text-slate-500 dark:border-slate-800 dark:bg-slate-900'>
              Grouping the first {fmtNum(500)} of {fmtNum(total)} records — narrow the filters to
              group everything.
            </p>
          )}
          {/* Pagination */}
          {!groupBy &&
            !aiResult &&
            (totalUnknown ? page > 1 || rows.length >= effPageSize : total > effPageSize) && (
              <div
                className='flex shrink-0 items-center justify-between border-t border-slate-100 bg-white py-1.5 pl-2 dark:border-slate-800 dark:bg-slate-900 md:py-2 md:pl-3'
                // A host's corner float (admin's bug button) would cover Last.
                style={{ paddingRight: 'calc(0.5rem + var(--nvr-corner-float, 0px))' }}
              >
                <PhonePager
                  className='w-full'
                  range={
                    <>
                      <span className='font-semibold text-slate-700 dark:text-slate-200'>
                        {fmtNum(start)}–{fmtNum(end)}
                      </span>{' '}
                      of {totalApprox ? 'about ' : ''}
                      {totalUnknown ? 'many' : fmtNum(total)}
                    </>
                  }
                  prevDisabled={page <= 1}
                  nextDisabled={page >= totalPages}
                  onPrev={() => setPage((p) => Math.max(1, p - 1))}
                  onNext={() => setPage((p) => p + 1)}
                />
                <p className='hidden text-[12px] tabular-nums text-slate-500 dark:text-slate-400 md:block'>
                  <span className='font-semibold text-slate-700 dark:text-slate-200'>
                    {fmtNum(start)}–{fmtNum(end)}
                  </span>{' '}
                  of{' '}
                  {totalApprox && (
                    <>
                      <span
                        className='cursor-help underline decoration-dotted underline-offset-2'
                        data-tip='Counted a few seconds ago. The rows on screen are current.'
                      >
                        about
                      </span>{' '}
                    </>
                  )}
                  {totalUnknown ? (
                    <span data-tip='The count took too long. The rows on screen are complete.'>
                      many
                    </span>
                  ) : (
                    <span key={total} className='nvr-value-pulse-bg rounded-sm'>
                      {fmtNum(total)}
                    </span>
                  )}{' '}
                  records
                </p>
                <span className='hidden items-center gap-0.5 md:flex'>
                  <button
                    type='button'
                    disabled={page <= 1}
                    onClick={() => setPage(1)}
                    aria-label='First page'
                    data-tip='First page'
                    className='inline-flex h-7 items-center gap-1 rounded px-2 text-[12px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
                  >
                    <ChevronsLeft className='h-3.5 w-3.5' aria-hidden />
                    <span className='hidden sm:inline'>First</span>
                  </button>
                  <button
                    type='button'
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className='h-7 rounded px-2.5 text-[12px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
                  >
                    ← Prev
                  </button>
                  <span className='min-w-[64px] text-center text-[12px] tabular-nums text-slate-500'>
                    {fmtNum(page)} / {fmtNum(totalPages)}
                  </span>
                  <button
                    type='button'
                    disabled={page >= totalPages}
                    onClick={() => setPage((p) => p + 1)}
                    className='h-7 rounded px-2.5 text-[12px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
                  >
                    Next →
                  </button>
                  <button
                    type='button'
                    disabled={page >= totalPages || findingLast}
                    onClick={() => void goLastPage()}
                    aria-label='Last page'
                    aria-busy={findingLast || undefined}
                    data-tip={
                      totalApprox || totalUnknown ? 'Last page (counts first)' : 'Last page'
                    }
                    className='inline-flex h-7 items-center gap-1 rounded px-2 text-[12px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
                  >
                    <span className='hidden sm:inline'>Last</span>
                    {findingLast ? (
                      <Loader2 className='h-3.5 w-3.5 animate-spin' aria-hidden />
                    ) : (
                      <ChevronsRight className='h-3.5 w-3.5' aria-hidden />
                    )}
                  </button>
                </span>
              </div>
            )}
        </div>
      </div>

      {/* Drill-down sheet — 85% panel; detail layout when the target
          collection has one, read-only grouped layout otherwise */}
      {drillStack?.length ? (
        <RecordDrilldownSheet
          collection={drillStack[0].collection}
          itemId={drillStack[0].itemId}
          width='85%'
          stack={drillStack}
          onPush={(target) => recordDrill.push([...drillStack, target])}
          onPop={() => recordDrill.back()}
          // Explicit dismissal unwinds every level in one go.
          onClose={() => recordDrill.back(drillStack.length)}
        />
      ) : null}

      {/* Audit log sheet (revision history for one row) */}
      {auditId && (
        <RevisionsPanel
          collection={collection}
          item={auditId}
          open
          onOpenChange={(o) => {
            if (!o) setAuditId(null)
          }}
        />
      )}

      {/* Select-all-matching strip (#77): the whole page is checked and more
          rows match the filter — offer the full set. */}
      {enableCheckboxes &&
        bulkMode &&
        allSelected &&
        !groupBy &&
        total > rows.length &&
        selectedIds.length < Math.min(total, SELECT_ALL_CAP) && (
          <div className='nvr-slide-up-centered fixed bottom-16 left-1/2 z-40 -translate-x-1/2 rounded-full border border-slate-200 bg-white px-4 py-2 text-[12.5px] shadow-lg dark:border-border dark:bg-card'>
            <span className='text-slate-600 dark:text-muted-foreground'>
              All {rows.length} rows on this page are selected.
            </span>{' '}
            <button
              type='button'
              disabled={selectingAll}
              onClick={() => void selectAllMatching()}
              className='font-semibold text-nvr-navy underline decoration-dotted hover:text-nvr-cyan dark:text-nvr-cyan'
            >
              {selectingAll
                ? 'Selecting…'
                : total > SELECT_ALL_CAP
                  ? `Select the first ${SELECT_ALL_CAP.toLocaleString()} of ${total.toLocaleString()} matching`
                  : `Select all ${total.toLocaleString()} matching rows`}
            </button>
          </div>
        )}

      {/* Bulk bar */}
      {enableCheckboxes && bulkMode && selectedIds.length > 0 && (
        <BulkBar
          collection={collection}
          selectedIds={selectedIds}
          transitions={pipelineTemplate?.transitions ?? []}
          states={pipelineTemplate?.states ?? []}
          fields={meta?.fields ?? []}
          relations={meta?.relations ?? []}
          registryKeys={bc.bulk_actions ?? null}
          pointField={pointField}
          onFormOpen={setBulkFormOpen}
          figures={
            <SelectionFigures
              tone='dark'
              total={selectedIds.length}
              sums={selSums.sums}
              known={selSums.known}
              labelOf={columnLabel}
              format={(k, v) => formatTotal(v, 'sum', columnFormats[k], fieldByName.get(k))}
            />
          }
          notices={
            <BulkSelectionNotices
              tone='dark'
              total={selectedIds.length}
              open={selOpen}
              changed={selChangedRows}
              onSkip={(keys) => {
                const drop = new Set(keys.map((k) => k.slice(collection.length + 1)))
                setSelectedIds((s) => s.filter((id) => !drop.has(String(id))))
              }}
              onAcknowledgeChanged={(keys) => {
                selPicks.restamp(keys)
                selMarks.clear(keys)
              }}
              onOpenRecord={({ id }) =>
                window.open(urlFor({ collection, itemId: id }), '_blank', 'noopener')
              }
            />
          }
          onClear={() => setSelectedIds([])}
          onSuccess={() => invalidateCbvRowQueries(qc, collection)}
          hostActions={selectionActions?.({
            ids: selectedIds,
            clear: () => setSelectedIds([]),
            refresh: () => invalidateCbvRowQueries(qc, collection)
          })}
        />
      )}
    </div>
  )
}

/** How a value reads in record compare (#2723): relations as labels, dates local.
 *  Exported for the worklist bar's Compare (army 11 N11). */
export function compareCell(
  collection: string,
  relations: CMSRelation[],
  field: string,
  v: unknown,
  meta?: CompareFieldMeta
): React.ReactNode {
  // A link reads as the linked record's label, looked up as the viewer.
  const m2o = findM2ORelation(relations, collection, field)
  if (m2o?.one_collection) return <RelationLabel relatedCollection={m2o.one_collection} id={v} />
  // Choices by their label, yes/no, money, dates (lib/compare-value.ts, army 11).
  return compareValueText(v, meta)
}

/** @deprecated Column model changed to plain field keys — kept for source
 *  compatibility with early adopters; maps `path` to a field key. */
export interface CollectionBrowserColumn {
  path: string
  label?: string
  format?: 'currency' | 'date' | 'datetime' | 'text'
  filterable?: boolean
}
