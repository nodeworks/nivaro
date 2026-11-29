import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  useSortable,
  verticalListSortingStrategy
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  BarChart3,
  Bell,
  Check,
  ChevronDown,
  Download,
  FileDiff,
  Flame,
  GripVertical,
  Group,
  Inbox,
  ListChecks,
  Loader2,
  Pin,
  Play,
  Plus,
  RefreshCw,
  Rows2,
  Rows3,
  Rows4,
  Save,
  SlidersHorizontal,
  Sparkles,
  Star
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import {
  type DrilldownTarget,
  type ItemLinkTarget,
  useItemEditAuth,
  useItemNavigation,
  useNavigation,
  useNivaroClient,
  useOverlayState
} from '../../context'
import { useDebounced } from '../../hooks/useDebounced'
import { useElapsedLoading } from '../../hooks/useElapsedLoading'
import { useSlowReason } from '../../hooks/useSlowReason'
import { useBulkProgressFeed } from '../../lib/bulk-progress'
import { del, get, patch, post, put } from '../../lib/commands'
import { useConfigUpdateRefresh } from '../../lib/config-update-refresh'
import { dueInText, liveDeadlineStatus, useDeadlineNow } from '../../lib/deadline-ticker'
import { deepenForLightSurface } from '../../lib/display-prefs'
import { evaluateExpression } from '../../lib/expression'
import {
  clauseFromControlValue,
  type FilterClause,
  filterSentence
} from '../../lib/filter-sentence'
import { deliverLive, releaseLiveOwner } from '../../lib/focus-mode'
import { type ColumnFormatConfig, formatMultiValue, formatValue } from '../../lib/format-value'
import { QUEUE_IN_STEP_COLUMN, queueServerSort } from '../../lib/in-step'
import { createCursorBook, noteNextCursor, pageRequest } from '../../lib/keyset-pager'
import {
  type InlineEditorKind,
  type InlineFieldMeta,
  type InlineRelationMeta,
  inlineChoices,
  inlineEditFor,
  inlineM2oTarget,
  nextInlineKey,
  normalizeInlineEdit
} from '../../lib/list-inline-edit'
import {
  dropListLinkParam,
  encodeListLink,
  type QueueLinkState,
  readListLinkFromLocation,
  replaceListLinkParam,
  sanitizeQueueLinkState
} from '../../lib/list-link'
import { arrivedByListReturn, ensureHistoryKey, historyKey } from '../../lib/list-page-memory'
import {
  type AwayLog,
  markReturnRow,
  noteListOpen,
  peekListAway,
  planListReturn,
  returnRowFor,
  standbyListAway,
  takeListAway
} from '../../lib/list-return'
import { expandCoalesced, LIVE_ASPECTS, useLiveEvent } from '../../lib/live'
import { movingRowTitle, useRowGlide, useSteadyGroups } from '../../lib/live-groups'
import { lockLabel, useRowChanges, useRowLocksByCollection } from '../../lib/live-list'
import {
  type BurstEvent,
  GONE_ROW_CLASS,
  GONE_ROW_TITLE,
  resumeAsRefetch,
  useLiveBurst,
  useLivePause,
  useSteadyRows
} from '../../lib/live-list-flow'
import { listTrailDetail, setTrailDetail } from '../../lib/nav-trail'
import { OPEN_IN_TABS_CAP, openInTabs, openInTabsMessage } from '../../lib/open-in-tabs'
import { isOwnWrite } from '../../lib/own-writes'
import { usePrefetchIntent } from '../../lib/prefetch'
import { rowPresenceKey, useRowPresence } from '../../lib/presence-hooks'
import { queryKeys } from '../../lib/query-keys'
import { buildGroups } from '../../lib/queue-grouping'
import {
  type CascadeSelection,
  cascadeFilter,
  fetchCascadeRelations
} from '../../lib/quick-filter-cascade'
import { useOptionalRealtime } from '../../lib/realtime'
import { copyIdText } from '../../lib/record-ref'
import { rowHighlightClass, rowHighlightTextClass } from '../../lib/row-highlight'
import { userErrorMessage } from '../../lib/safe-error'
import {
  selectionSums,
  splitSelKey,
  useSelectedRowMemory,
  useSelectionChanges,
  useSelectionLiveMarks,
  useSelectionPicks
} from '../../lib/selection-watch'
import { listViewInput } from '../../lib/send-view'
import { useTableDensity } from '../../lib/table-density'
import { matchScopeDimension, useMyScopes } from '../../lib/use-my-scopes'
import { useNewItemLayouts } from '../../lib/use-new-item-layouts'
import {
  cn,
  formatDate,
  formatDateTime,
  formatNumber,
  formatRelative,
  humanHours,
  titleCase
} from '../../lib/utils'
import { useAskRecordDrag, usePublishAskContext } from '../ai/ask-context'
import { BulkActionButtons, useBuiltinGate } from '../bulk/BulkActionButtons'
import { BulkCompareButton } from '../bulk/BulkCompareButton'
import { BulkFieldUpdateButton } from '../bulk/BulkFieldUpdateButton'
import { BulkRowMark } from '../bulk/BulkRowMark'
import {
  BulkSelectionNotices,
  type OpenInput,
  SelectionFigures
} from '../bulk/BulkSelectionNotices'
import { BulkMessageButton } from '../bulk/MessageStakeholders'
import { compareCell, RowActionsMenu, roleMayUpdate } from '../CollectionBrowserView'
import { ColumnHeaderMenu } from '../cbv/ColumnHeaderMenu'
import {
  formatTotal,
  isTotalFn,
  loadTotalOverridesAt,
  overridesAfterSave,
  rememberTotalOverridesAt,
  setOverride,
  shownTotals,
  type TotalFn,
  type TotalOverrides
} from '../cbv/column-totals'
import { type Column, DataTable, type FilterDef } from '../DataTable'
import { EmptyState } from '../EmptyState'
import { FocusModeToggle } from '../FocusModeToggle'
import { FULFILMENT_FILTER_OPTIONS, FulfilmentPill } from '../FulfilmentPill'
import { InStepCell } from '../InStep'
import { ImportFromFileButton } from '../import/ImportFromFileButton'
import { INTEGRATIONS_FILTER_OPTIONS, IntegrationDots } from '../integrations/IntegrationDots'
import { IntegrationsFilterPill } from '../integrations/IntegrationsFilterPill'
import { queueReturnApplies, readQueueReturn, writeQueueReturn } from '../item-edit/QueueReturnChip'
import { ListLoadError } from '../ListLoadError'
import { LiveCount } from '../LiveCount'
import { LiveBurstPill, LivePauseButton } from '../LiveListControls'
import { LiveRowMark, MovingRowChip } from '../LiveRowMark'
import { CopyListLinkButton } from '../list/CopyListLinkButton'
import { InlineEditCell, useInlineEdit } from '../list/InlineEdit'
import { ListViewers } from '../list/ListViewers'
import { OverflowRail } from '../OverflowRail'
import {
  PICKER_EXCLUDED_ROW_CLASS,
  PICKER_EXCLUDED_TITLE,
  usePickerExcludedRows
} from '../PickerExcludedRows'
import { RealtimeStaleMark } from '../RealtimeStatusBanner'
import { RecordDrilldownSheet } from '../RecordDrilldownSheet'
import { RowHighlightLegend } from '../RowHighlightLegend'
import { RowPresence } from '../RowPresence'
import { SendViewButton } from '../send-view/SendViewButton'
import { UnseenDot } from '../UnseenDot'
import { Badge } from '../ui/badge'
import { Checkbox } from '../ui/checkbox'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '../ui/command'
import { Label } from '../ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Skeleton } from '../ui/skeleton'
import { dedupeChooserKeys } from './column-chooser'
import { groupSumPathsFor } from './group-sums'
import { offscreenPill, stateAspectEffect, statsOutrunRows } from './live-state-aspect'
import { OwnerAvatars } from './OwnerAvatars'
import { pathHeader } from './path-label'
import { QueueBulkBar } from './QueueBulkBar'
import { QueueBulkMove } from './QueueBulkMove'
import { QueueItemSheet } from './QueueItemSheet'
import { QueueKanbanBoard } from './QueueKanbanBoard'
import { QueueQuickFilters } from './QueueQuickFilters'
import { QueueTeamStrip } from './QueueTeamStrip'
import { QueueWorkloadView } from './QueueWorkloadView'
import {
  formulaTotalFormat,
  type QueueTotalsAnswer,
  type QueueTotalsSupport,
  queueTotalColumns,
  queueTotalPaths,
  queueTotalsEligibleKey,
  queueTotalsStoreKey,
  queueTotalsSupport,
  queueTotalTip,
  queueTotalValue
} from './queue-totals'
import { needsTransitionNote, useTransitionNote } from './transition-note'
import { worklistCsv, worklistCsvName } from './worklist-csv'
import {
  atRiskBreakdown,
  extraChoiceText,
  extraValueText,
  formulaColumnKeys as formulaKeysOf,
  queuePinKeepRank,
  worklistKeyTarget
} from './worklist-helpers'

/** Root drill entry may pin a grouped layout; nested levels never do. */
type DrillEntry = DrilldownTarget & { rootLayoutSlug?: string | null }

// ─── Props ──────────────────────────────────────────────────────────────────

export interface QueueRealtimeAdapter {
  /** Subscribe to update events for these collections; call onUpdate per event (with the
   *  `collection:update` payload when the host has it); return unsubscribe. */
  subscribe: (
    collections: string[],
    onUpdate: (ev?: {
      collection?: string
      item?: unknown
      action?: string
      changed_fields?: string[]
    }) => void
  ) => () => void
}

export interface QueueWorklistProps {
  queueId: string
  realtime?: QueueRealtimeAdapter
  renderError?: (status: number) => React.ReactNode
  /** Hide the toolbar's New and Import-from-file buttons — for hosts whose
   *  own header already offers them (efp-new's New menu). `true` hides them
   *  everywhere; a list hides them only when every collection the queue can
   *  create in is on it (the header covers those, not the rest). */
  hideCreateActions?: boolean | string[]
  /** The host's header row shows who else has this queue open (admin queue page), so the
   *  toolbar keeps no slot for it. */
  viewersInHeader?: boolean
  /** Hosts with an Ask AI page pass this: the toolbar gains "Ask about this
   *  queue" (#1276), which hands the queue over so the host can open Ask AI
   *  with the question seeded. Absent = no button. */
  onAsk?: (queue: { id: string; name: string }) => void
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface QueueOwner {
  id: string
  name: string
  /** Set by the server for an owner who cannot act (army 8 b08-N4). */
  inactive?: 'suspended' | 'former'
}

export interface QueueItemRow {
  collection: string
  item_id: string
  label: string
  state: string | null
  state_color: string | null
  owners: QueueOwner[]
  sla_status: 'ok' | 'warning' | 'breached' | null
  at_risk: boolean
  at_risk_color?: string | null
  /** Matching highlight rule (live path; the cache carries colour only). */
  at_risk_rule?: { id: number; name: string } | null
  predicted_risk?: boolean
  predicted_note?: string | null
  aging_hours: number | null
  /** When the SLA clock turns amber / red (ISO) — the pill counts down to them live. */
  sla_warning_at?: string | null
  sla_due_at?: string | null
  /** When the record entered its current state (ISO; absent on older servers). */
  state_entered_at?: string | null
  claimed_by: QueueOwner | null
  extra?: Record<string, unknown>
  extra_ids?: Record<string, string[]>
  labels?: string[]
  /** State/owners come from this in-flight addendum's instance. */
  via_addendum?: { id: string; title: string | null } | null
  /** #643 — someone else changed the record after you last opened it. */
  unseen?: {
    changed_at: string
    by: string | null
    kinds: string[]
    since?: string | null
  } | null
  /** Addendum presence (collection sources with addendums enabled). */
  addendums?: {
    active: number
    total: number
    latest_title: string | null
    latest_status: string | null
    cost_impact: number | null
  } | null
  /** #7 — shipped / requested when the source collection declares fulfilment fields. */
  fulfilment?: {
    shipped: number
    requested: number
    status: 'none' | 'partial' | 'complete'
  } | null
  /** #85 — send-backs on the record's instance: count + the last one's reason. */
  send_backs?: {
    count: number
    last_reason: string | null
    last_at: string | null
    last_from: string | null
    last_to: string | null
  } | null
  url: string
}

/** #85 — "↩ 2 · <last reason>" — how many times the record bounced back.
 *  A record that never bounced reads as an empty cell, not a "0" (Rob,
 *  2026-09-23: zeros on rows with nothing to say read as data). The
 *  `send_backs=none` filter still selects those rows server-side. */
function SendBackPill({ summary }: { summary: QueueItemRow['send_backs'] }) {
  if (!summary || summary.count === 0) {
    return <span className='text-slate-300 dark:text-muted-foreground'>—</span>
  }
  const edge = [summary.last_from, summary.last_to].filter(Boolean).join(' → ')
  const tip = [
    edge ? `Last: ${edge}` : null,
    summary.last_at ? formatRelative(summary.last_at) : null,
    summary.last_reason ? `“${summary.last_reason}”` : 'no reason given'
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span
      className='inline-flex max-w-[260px] items-center gap-1.5 truncate rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:border-rose-900/40 dark:bg-rose-900/10 dark:text-rose-300'
      data-tip={tip}
      data-send-backs={summary.count}
    >
      <span className='tabular-nums'>↩ {summary.count}</span>
      {summary.last_reason && (
        <span className='truncate font-normal opacity-80'>· {summary.last_reason}</span>
      )}
    </span>
  )
}

interface QueueStats {
  total: number
  by_state: Record<string, number>
  unowned: number
  sla_warning: number
  sla_breached: number
  at_risk: number
  aging?: { d1: number; d3: number; d7: number; over: number }
  /** Rows an SLA rule applies to; 0 = no SLA here (Warning / Breached tiles hidden). */
  sla_tracked?: number
  /** At-risk rows per rule name (live path only). */
  at_risk_by_rule?: Record<string, number>
}

interface QueueSource {
  id: number
  type: 'collection' | 'tasks' | 'approvals' | 'owned_by_me' | 'addendums'
  collection: string | null
  drilldown?: Record<
    string,
    { enabled?: boolean; layout_id?: number | null; width?: number | string | null }
  >
  column_formats?: Record<string, ColumnFormatConfig>
}

interface ExtraFieldMeta {
  path: string
  kind: 'relation' | 'plain'
  relation_type?: 'm2o' | 'm2m' | 'o2m'
  target_collection?: string
  display_field?: string
  aggregate?: string
  /** The field's select choices — values show as their labels (army 11 Q1-2). */
  choices?: Array<{ value: string; text: string }>
  /** Totals row: one number per row / several values per row / a number with no total. */
  number?: boolean
  multi_value?: boolean
  no_total?: string
  /** How the numbers read (money / decimal / count / plain) — extraValueText. */
  number_kind?: 'money' | 'decimal' | 'count' | 'plain'
  currency?: string
  decimals?: number
}

interface QueueMeta {
  id: string
  name: string
  description: string | null
  owner?: string | null
  materialized: boolean
  claims_enabled: boolean
  column_aliases?: Record<string, string>
  sources?: QueueSource[]
  available_extra_fields?: string[]
  extra_field_meta?: ExtraFieldMeta[]
  display_config?: {
    views: Array<'table' | 'kanban' | 'workload'>
    default_view: 'table' | 'kanban' | 'workload'
    default_scope: 'mine' | 'unowned' | 'all'
    work_next: boolean
    bulk_actions: boolean
    bulk_action_keys?: string[] | null
    row_click: 'preview' | 'layout' | 'full'
    item_layout: string | null
    sheet_width: number | string | null
    default_columns?: string[] | null
    /** Columns only admins see (Lines Ready). */
    admin_only_columns?: string[] | null
    default_pins?: Record<string, 'left' | 'right'> | null
    priority_weights?: {
      sla_warning: number
      sla_breached: number
      at_risk: number
      age_hour_cap: number
      /** Weight per at-risk rule name (e.g. {"On hold": -5000} parks held records last). */
      at_risk_rule_weights?: Record<string, number> | null
    } | null
    formula_columns?: Array<{
      key: string
      label: string
      formula: string
      format?: 'currency' | 'number' | null
    }> | null
    /** #3224 — edit in the list: `{enabled, fields}` (plain extra-field paths); off by default. */
    inline_edit?: unknown
  }
}

type Scope = 'mine' | 'unowned' | 'all' | 'claimed'

interface QueueView {
  id: number
  name: string
  user: string
  is_shared: boolean
  is_default?: boolean
  state: {
    scope?: Scope
    filters?: Record<string, string>
    sort?: string
    group_by?: string | null
    view?: 'table' | 'kanban' | 'workload'
    /** Ordered visible columns; null/absent = follow the queue's default columns. */
    columns?: string[] | null
    /** Per-column pin sides; null/absent = default (first column pinned left). */
    pins?: Record<string, 'left' | 'right'> | null
    /** Totals row (2026-11-14): column → function, as the list showed when saved. */
    totals?: Record<string, TotalFn> | null
  } | null
}

/** Rows per server group request (#741); "Show more" adds another page. */
const GROUP_PAGE_SIZE = 50
/** An empty selection (stable, so the selection-watch hooks see no change). */
const NO_KEYS: string[] = []

/** #741 — a group header as the server sends it. */
interface ServerGroup {
  key: string
  count: number
  breached: number
  at_risk: number
  sums?: Record<string, number>
}

interface DisplayGroup {
  key: string
  rows: QueueItemRow[]
  breached: number
  atRisk: number
  count: number
  sums: Record<string, number>
}

/** Rows of an `addendums` source (#742) — each is an in-flight addendum. */
const ADDENDUM_ROW_COLLECTION = 'nivaro_addendums'

const SCOPE_TABS: { value: Scope; label: string }[] = [
  { value: 'mine', label: 'My Items' },
  { value: 'unowned', label: 'No Owners' },
  { value: 'claimed', label: 'Claimed by me' },
  { value: 'all', label: 'All Items' }
]

/** "1 in review · +$5.00" pill for the queue Addendums column; blank when none. */
function QueueAddendumPill({ summary }: { summary: QueueItemRow['addendums'] }) {
  if (!summary || summary.total === 0) return <span className='text-slate-300'>—</span>
  const active = summary.active > 0
  const status =
    summary.latest_status === 'review' ? 'in review' : (summary.latest_status ?? 'active')
  const cost = summary.cost_impact
  const costText =
    cost != null && cost !== 0
      ? `${cost > 0 ? '+' : '−'}$${Math.abs(cost).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
      : null
  return (
    <span
      title={summary.latest_title ?? undefined}
      className={cn(
        'inline-flex max-w-[220px] items-center gap-1.5 truncate rounded-full border px-2 py-0.5 text-[11px] font-medium',
        active
          ? 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/50 dark:bg-amber-500/10 dark:text-amber-300'
          : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-border dark:bg-muted dark:text-slate-300'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'h-1.5 w-1.5 shrink-0 rounded-full',
          active ? 'bg-amber-500' : 'bg-slate-400'
        )}
      />
      {active
        ? `${summary.active} ${summary.active === 1 ? 'addendum' : 'addendums'} ${status}`
        : `${summary.total} ${status}`}
      {costText && <span className='tabular-nums opacity-80'>· {costText}</span>}
    </span>
  )
}

function formatAging(hours: number | null): string {
  return humanHours(hours)
}

/**
 * The SLA cell. With the clock's instants (realtime round 2) it counts down on the page's shared
 * clock — "due in 1 h 59 m", amber and red at the rule's lines — without re-reading the list;
 * without them (an older server, a due-date basis) it shows the status the list was read with.
 */
function SlaPill({
  status: readStatus,
  warningAt,
  dueAt
}: {
  status: QueueItemRow['sla_status']
  warningAt?: string | null
  dueAt?: string | null
}) {
  const lines = { warning_at: warningAt ?? null, due_at: dueAt ?? null }
  const counting = !!readStatus && !!dueAt
  const now = useDeadlineNow(counting)
  const live = counting ? liveDeadlineStatus(lines, now) : null
  const status: QueueItemRow['sla_status'] = live ? (live === 'on_track' ? 'ok' : live) : readStatus
  if (!status) return <span className='text-slate-300'>—</span>
  const text = counting ? dueInText(lines, now) : null
  const cls =
    status === 'breached'
      ? 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400'
      : status === 'warning'
        ? 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400'
        : 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400'
  return (
    <span
      data-sla-pill={status}
      data-tip={text ? `SLA ${status === 'ok' ? 'on track' : status}` : undefined}
      className={cn(
        'whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors duration-500',
        cls
      )}
    >
      {text ?? status}
    </span>
  )
}

function Sparkline({ points, inline = false }: { points: number[]; inline?: boolean }) {
  if (points.length < 2) return null
  const w = inline ? 40 : 64
  const h = inline ? 14 : 18
  const max = Math.max(...points)
  const min = Math.min(...points)
  const range = max - min || 1
  const step = w / (points.length - 1)
  const path = points
    .map(
      (v, i) =>
        `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - 2 - ((v - min) / range) * (h - 4)).toFixed(1)}`
    )
    .join(' ')
  return (
    <svg
      width={w}
      height={h}
      className={inline ? 'opacity-40' : 'mt-1.5 opacity-40'}
      aria-hidden='true'
    >
      <path d={path} fill='none' stroke='currentColor' strokeWidth='1.5' />
    </svg>
  )
}

function StatTile({
  label,
  count,
  filteredCount,
  active,
  isLoading,
  tone,
  trend,
  delta,
  deltaBadIsUp,
  breakdown,
  onClick
}: {
  label: string
  /** What the count is made of, e.g. "On hold 144 · Sent back 4" (army 11 Q1-6). */
  breakdown?: string | null
  count: number
  /** Count over the active column filters — renders as "277 / 504" when set. */
  filteredCount?: number | null
  active: boolean
  isLoading?: boolean
  tone?: 'amber' | 'red'
  trend?: number[]
  delta?: number | null
  /** When true a rising delta renders red and a falling one green (breached/at-risk style). */
  deltaBadIsUp?: boolean
  onClick: () => void
}) {
  // Compact segment: "504 Total" on one line — number leads, label trails,
  // delta + sparkline inline. Zero-count segments dim so live signals carry
  // the visual weight.
  return (
    <button
      type='button'
      onClick={onClick}
      aria-pressed={active}
      // A spoken name, not "42Total↑2" (army 11 q1).
      aria-label={[
        filteredCount != null
          ? `${formatNumber(filteredCount)} of ${formatNumber(count)} ${label}`
          : `${formatNumber(count)} ${label}`,
        breakdown || null,
        delta != null && delta !== 0
          ? `${delta > 0 ? 'up' : 'down'} ${formatNumber(Math.abs(delta))} since the last daily count`
          : null
      ]
        .filter(Boolean)
        .join(', ')}
      className={cn(
        'nvr-section-enter flex items-center gap-1.5 bg-white px-3 py-2 text-left transition-colors hover:bg-slate-50 dark:bg-card dark:hover:bg-card/80',
        // Grows to fill its row when the strip wraps on a narrow screen (army 9 b08 N-R9-7).
        'grow justify-center sm:justify-start',
        active && 'bg-nvr-cyan/5 ring-1 ring-inset ring-nvr-cyan dark:bg-nvr-cyan/10'
      )}
    >
      {isLoading ? (
        <Skeleton className='h-5 w-16 rounded' />
      ) : (
        <>
          {/* A zero dims its number, never its label — opacity took the labels under
              4.5:1 in light (army 9 b08 N-R9-8). */}
          <span
            className={cn(
              'flex items-baseline gap-1 text-[15px] font-semibold leading-none tabular-nums',
              count === 0 && !active
                ? 'text-slate-500 dark:text-slate-400'
                : 'text-slate-900 dark:text-foreground'
            )}
          >
            {filteredCount != null ? (
              <>
                <span className='text-nvr-navy dark:text-nvr-cyan'>
                  <LiveCount value={filteredCount} format={(v) => formatNumber(Number(v))} />
                </span>
                <span className='text-[11px] font-medium text-slate-500 dark:text-slate-400'>
                  / <LiveCount value={count} format={(v) => formatNumber(Number(v))} />
                </span>
              </>
            ) : (
              <LiveCount value={count} format={(v) => formatNumber(Number(v))} />
            )}
          </span>
          <span
            className={cn(
              'whitespace-nowrap text-[11px] font-medium leading-none',
              tone === 'red'
                ? 'text-red-700 dark:text-red-400'
                : tone === 'amber'
                  ? 'text-amber-800 dark:text-amber-400'
                  : 'text-slate-500 dark:text-muted-foreground'
            )}
          >
            {label}
          </span>
          {breakdown && (
            <span
              data-stat-breakdown
              className='whitespace-nowrap text-[11px] leading-none text-slate-600 dark:text-slate-300'
            >
              {breakdown}
            </span>
          )}
          {delta != null && delta !== 0 && (
            <span
              className={cn(
                'text-[10px] font-medium leading-none',
                deltaBadIsUp
                  ? delta > 0
                    ? 'text-red-700 dark:text-red-400'
                    : 'text-emerald-700 dark:text-emerald-400'
                  : 'text-slate-500 dark:text-slate-400'
              )}
            >
              {delta > 0 ? '↑' : '↓'}
              {formatNumber(Math.abs(delta))}
            </span>
          )}
          {trend && count > 0 && <Sparkline points={trend} inline />}
        </>
      )}
    </button>
  )
}

function StateChip({
  label,
  count,
  filteredCount,
  color,
  active,
  onClick
}: {
  label: string
  count: number
  filteredCount?: number | null
  color: string | null
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors',
        active
          ? 'border-nvr-cyan bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50 dark:border-border dark:bg-card dark:text-slate-300'
      )}
    >
      <span
        className='h-2 w-2 shrink-0 rounded-full'
        style={{ backgroundColor: color ?? '#94a3b8' }}
      />
      {label}
      <span className='font-semibold tabular-nums text-slate-900 dark:text-foreground'>
        {filteredCount != null ? (
          <>
            <span className='text-nvr-navy dark:text-nvr-cyan'>{formatNumber(filteredCount)}</span>
            <span className='font-normal text-slate-400'> / {formatNumber(count)}</span>
          </>
        ) : (
          formatNumber(count)
        )}
      </span>
    </button>
  )
}

// No alias: plain words, never the raw path (army 7 N7) — shared with the Peek sheet.
const formatColumnHeader = pathHeader

function SortableColumnToggle({
  id,
  label,
  checked,
  onCheckedChange
}: {
  id: string
  label: string
  checked: boolean
  onCheckedChange: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id
  })
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : 1
  }
  const inputId = `col-toggle-${id}`
  return (
    <div ref={setNodeRef} style={style} className='flex items-center gap-2 text-[12px]'>
      <span
        {...attributes}
        {...listeners}
        className='cursor-grab text-slate-300 hover:text-slate-500 dark:text-muted-foreground'
      >
        <GripVertical className='h-3.5 w-3.5' />
      </span>
      <Checkbox id={inputId} checked={checked} onCheckedChange={onCheckedChange} />
      <Label htmlFor={inputId} className='cursor-pointer text-[12px] font-normal'>
        {label}
      </Label>
    </div>
  )
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function QueueWorklist({
  queueId,
  realtime,
  renderError,
  hideCreateActions = false,
  viewersInHeader = false,
  onAsk
}: QueueWorklistProps) {
  const qc = useQueryClient()
  const client = useNivaroClient()
  const { userId } = useItemEditAuth()
  const itemNav = useItemNavigation()
  const { navigate } = useNavigation()
  const [scope, setScope] = useState<Scope>('all')
  const [page, setPage] = useState(1)
  // #2447 — cursors that reach the next table pages of the current view.
  const cursorBookRef = useRef(createCursorBook())
  // Row density — shares the preference the collection browser uses (rt4 #19).
  const [density, setDensity] = useTableDensity()
  const [view, setView] = useState<'table' | 'kanban' | 'workload'>('table')
  const [sort, setSort] = useState('')
  const [filterValues, setFilterValues] = useState<Record<string, string | string[]>>({})
  const [hiddenByUser, setHiddenByUser] = useState<Set<string>>(() => new Set())

  // Single serializable value so Phase 3 saved views can persist it without rework.
  const [groupBy, setGroupBy] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [swimlaneBy, setSwimlaneBy] = useState<'collection' | 'owners' | null>(null)
  // Per-column pinning (CBV parity) — null = default (first column pinned left).
  // Session state, snapshotted into saved views as `pins`.
  const [columnPins, setColumnPins] = useState<Record<string, 'left' | 'right'> | null>(null)
  // Totals row (2026-11-14, the collection list's model): what shows = the open view's totals
  // with the person's OWN choices laid over them; the choices are remembered per queue in
  // this browser and never replaced by a view's; a saved view gets what is on screen.
  const [viewTotals, setViewTotals] = useState<Record<string, TotalFn>>({})
  const [totalOverrides, setTotalOverrides] = useState<TotalOverrides>(() =>
    loadTotalOverridesAt(queueTotalsStoreKey(queueId), queueTotalsEligibleKey)
  )
  const totalsLoadedFor = useRef(queueId)
  if (totalsLoadedFor.current !== queueId) {
    // Another queue in the same mounted worklist: its own remembered choices.
    totalsLoadedFor.current = queueId
    setTotalOverrides(loadTotalOverridesAt(queueTotalsStoreKey(queueId), queueTotalsEligibleKey))
    setViewTotals({})
  }
  const columnAggs = useMemo(
    () => shownTotals(viewTotals, totalOverrides),
    [viewTotals, totalOverrides]
  )
  // Stored when the person changes them, never from an effect.
  const setColumnTotal = (key: string, fn: TotalFn | null) =>
    setTotalOverrides((o) => {
      const next = setOverride(o, key, fn)
      rememberTotalOverridesAt(queueTotalsStoreKey(queueId), next)
      return next
    })
  // Socket-driven updates no longer refetch under the user — they accumulate here
  // and surface as a "N updates · Refresh" pill the user triggers explicitly.
  const [pendingUpdates, setPendingUpdates] = useState(0)
  // Off-screen changes waiting for the next stats read to say whether they touched this
  // view at all (army 9 b08 N-R9-3 — see offscreenPill).
  const offscreenPendingRef = useRef(0)
  // Live rows (#1743 #1828 #1872 #1932 #2125 #2386): flash + "changed by", new
  // rows marked, edit locks, stats tiles that tick, kanban that follows moves.
  const rowChanges = useRowChanges()
  const ctxRealtime = useOptionalRealtime()
  const liveOwner = useRef({}).current
  const visibleKeysRef = useRef<Set<string>>(new Set())
  const [lockTick, setLockTick] = useState(0)
  const [statsTick, setStatsTick] = useState(0)
  // Set while a live-triggered refetch is in flight: the table keeps its rows
  // (no enter replay), and the rows that changed / arrived flash when it lands.
  const liveRefetchRef = useRef(false)
  /** The live effect's quiet refetch (falls back to the pill mid-selection or mid-drag). */
  const scheduleRefetchRef = useRef<(() => void) | null>(null)
  const livePendingRef = useRef<Array<{ key: string; by: string | null }>>([])
  const prevKeysRef = useRef<Set<string> | null>(null)
  const draggingRef = useRef(false)
  const selectedCountRef = useRef(0)
  const viewRef = useRef<'table' | 'kanban' | 'workload'>('table')
  viewRef.current = view
  // A grouped table (round 9 #16) shows the whole set's group counts: any write may move one,
  // so it re-reads like the kanban does (one coalesced read per burst, as the viewer).
  const groupedRef = useRef(false)
  groupedRef.current = view === 'table' && !!groupBy
  // Realtime round 2 (2026-11-14, lib/live-list-flow.ts): an import or bulk change is one
  // quiet pill (#10); the list can be paused, and Resume applies what waited in one go (#11).
  const liveBurst = useLiveBurst()
  const liveBurstRef = useRef(liveBurst)
  liveBurstRef.current = liveBurst
  const liveApplyRef = useRef<((evs: BurstEvent[]) => void) | null>(null)
  const livePause = useLivePause<BurstEvent>(queueId ? `queue:${queueId}` : null, (held) => {
    if (!resumeAsRefetch(held) && liveApplyRef.current) return liveApplyRef.current(held)
    showLiveChanges()
  })
  const livePauseGate = livePause.gate
  const limit = 25

  const { data: queue, error: queueError } = useQuery<QueueMeta>({
    queryKey: ['queue-meta', queueId],
    queryFn: () =>
      client.request<{ data: QueueMeta }>(get(`/queues/${queueId}`)).then((r) => r.data),
    enabled: !!queueId
  })
  // A schema / layout push for one of the queue's sources (or naming none) re-reads its columns.
  useConfigUpdateRefresh(
    (queue?.sources ?? []).map((src) => src.collection),
    [['queue-meta', queueId]],
    { enabled: !!queueId }
  )

  // Seed relation extra-column filters from the user's scope defaults /
  // restrictions — same behavior CollectionBrowserView has: a Zone-restricted
  // user opens the queue already narrowed to their zone. Runs once, never
  // overrides values a saved view or the user already set. Queue filters
  // compare resolved DISPLAY values, so seed ids translate through the
  // column's own display field.
  const { scopes: myScopes, ready: myScopesReady } = useMyScopes()
  const scopeSeededRef = useRef(false)
  // The items query is GATED until scope seeding settles — the first fetch
  // must already carry the seeded restricted filters (CBV precedent), never
  // an unfiltered flash of everything.
  const [scopeGateOpen, setScopeGateOpen] = useState(false)
  // Restricted dimensions also NARROW the option lists (main filter rail AND
  // the column filter row share these defs) — a Zone-restricted user must not
  // even see other zones as choices. Keyed by extra path → allowed display values.
  const [allowedValuesByPath, setAllowedValuesByPath] = useState<Record<string, string[]>>({})
  // The seeded scope filters survive view switches: 'Default' resets back to
  // these, never to a truly empty filter set (that would drop the user's
  // default/restricted dimensions).
  const seededFiltersRef = useRef<Record<string, string[]>>({})
  useEffect(() => {
    if (scopeSeededRef.current || !myScopesReady || !queue) return
    scopeSeededRef.current = true
    const metas = (queue.extra_field_meta ?? []).filter(
      (m) => m.kind === 'relation' && m.target_collection && m.display_field
    )
    if (metas.length === 0 || !myScopes) {
      setScopeGateOpen(true)
      return
    }
    void (async () => {
      const patch: Record<string, string[]> = {}
      const allowed: Record<string, string[]> = {}
      const displayValuesFor = async (m: (typeof metas)[number], ids: Array<string | number>) => {
        const res = await client.request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${m.target_collection}`, {
            filter: JSON.stringify({ id: { _in: ids } }),
            fields: `id,${m.display_field}`,
            limit: '200'
          })
        )
        return [
          ...new Set(
            (res.data ?? []).map((r) => String(r[m.display_field as string] ?? '')).filter(Boolean)
          )
        ]
      }
      for (const m of metas) {
        const dim = matchScopeDimension(myScopes, { collection: m.target_collection })
        if (!dim) continue
        const key = `extra.${m.path}`
        try {
          // Narrowing: the RESTRICTED set (not defaults) bounds what's pickable
          const restrictedIds = myScopes.restricted[dim.name] ?? []
          if (restrictedIds.length > 0) {
            const vals = await displayValuesFor(m, restrictedIds)
            if (vals.length > 0) allowed[key.slice('extra.'.length)] = vals
          }
          // No seeding from the viewer's DEFAULT scopes (EFP 2026-11-07): a
          // queue opens on everything the person may see; restrictions are
          // applied by the server regardless and bound the pickable values above.
        } catch {
          /* scope seeding is best-effort — an unreadable target just skips */
        }
      }
      if (Object.keys(allowed).length > 0) setAllowedValuesByPath(allowed)
      if (Object.keys(patch).length > 0) {
        seededFiltersRef.current = patch
        setFilterValues((prev) => ({ ...prev, ...patch }))
      }
      setScopeGateOpen(true)
    })()
  }, [myScopesReady, myScopes, queue])

  // Import-from-file entry point targets the first collection-type source —
  // same rule the item_layout builder list uses (admin/src/pages/Queues.tsx).
  const importCollection = queue?.sources?.find((s) => s.type === 'collection')?.collection ?? null

  // The source collection's own quick filters (Data Model → Collection
  // Browser) — the queue's filter bar follows the same facets in the same
  // order, so a queue over workflows narrows like the workflows list does.
  const { data: browserQuickFilters = [] } = useQuery({
    queryKey: ['queue-browser-quick-filters', importCollection],
    queryFn: () =>
      client
        .request<{
          data: {
            browser_config?: {
              quick_filters?: Array<{
                key: string
                label?: string
                path?: string[]
                collection?: string
              }>
            } | null
          }
        }>(get(`/collections/${importCollection}`))
        .then((r) => r.data?.browser_config?.quick_filters ?? [])
        .catch(() => []),
    enabled: !!importCollection,
    staleTime: 300_000
  })

  // Collections this queue draws from, so someone can add work to it without
  // leaving for the collection browser. Curation, not security — the same
  // posture as the browser's own New button: the items service still enforces
  // create permission on save.
  const creatableCollections = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const src of queue?.sources ?? []) {
      if (src.type !== 'collection' || !src.collection) continue
      if (seen.has(src.collection)) continue
      seen.add(src.collection)
      out.push(src.collection)
    }
    return out
  }, [queue?.sources])
  // Layout choices for the single-collection New button (slug-opt-in) —
  // plain button when the collection has no alternative layouts.
  const newItemLayouts = useNewItemLayouts(
    creatableCollections.length === 1 ? creatableCollections[0] : null
  )

  // Every queue defaults to priority order — the table's default order IS the
  // triage order. Materialized queues serve priority sorts from a narrow scan
  // of the cache (computeSla in JS), not the old full live resolve.
  const createCoveredByHost =
    hideCreateActions === true ||
    (Array.isArray(hideCreateActions) &&
      creatableCollections.length > 0 &&
      creatableCollections.every((c) => hideCreateActions.includes(c)))
  const claimsEnabled = queue?.claims_enabled !== false
  const displayConfig = queue?.display_config
  const allowedViews = displayConfig?.views ?? ['table', 'kanban', 'workload']
  const workNextEnabled = displayConfig?.work_next !== false
  const bulkActionsEnabled = displayConfig?.bulk_actions !== false
  // Built-in bar operations (Claim / Release / Transition) can be switched off
  // or restricted per source collection in Data Model → Settings → Bulk actions.
  const builtinGate = useBuiltinGate(
    [
      ...new Set(
        (queue?.sources ?? [])
          .filter((sr) => sr.type === 'collection' && sr.collection)
          .map((sr) => sr.collection as string)
      )
    ],
    displayConfig?.bulk_action_keys ?? null
  )
  const aliasFor = (key: string, fallback: string): string =>
    queue?.column_aliases?.[key]?.trim() || fallback

  const defaultSortApplied = useRef(false)
  useEffect(() => {
    if (!queue || defaultSortApplied.current) return
    defaultSortApplied.current = true
    setSort('-priority')
  }, [queue])

  // Apply the queue's configured default view + scope once, when meta loads.
  // Until then the page holds chrome + the items query, so the configured
  // defaults never flash-in over the hard-coded initial state (and the items
  // query never fires once with the wrong scope only to refire).
  const [displayReady, setDisplayReady] = useState(false)
  // The load gate that applies the viewer's default saved view (or the queue's
  // general default) is defined below, after `views`/`applyView` are declared.

  // If the current view was removed from the queue's allowed views, snap back.
  useEffect(() => {
    if (queue?.display_config && !allowedViews.includes(view)) setView(allowedViews[0])
  }, [queue, view, allowedViews])

  // Live-refresh: subscribe to update events for this queue's collection-type
  // sources (the app's realtime context, else the host-injected adapter).
  // What the client can place without moving things under the cursor happens
  // by itself: a change to a row on screen, a new record, a kanban move or a
  // stats tick refetch quietly (the SERVER re-judges membership as the viewer)
  // and the rows that changed flash; everything else accumulates into the
  // "N updates · Refresh" pill. Focus mode holds the whole feed back.
  useEffect(() => {
    if (!queue?.sources) return
    const subscribe = ctxRealtime
      ? (cols: string[], cb: NonNullable<Parameters<QueueRealtimeAdapter['subscribe']>[1]>) =>
          ctxRealtime.subscribeCollections(cols, cb)
      : realtime?.subscribe
    if (!subscribe) return
    const collections = [
      ...new Set(
        queue.sources
          .filter((s) => s.type === 'collection' && s.collection)
          .map((s) => s.collection as string)
      )
    ]
    if (collections.length === 0) return
    type LiveEv = {
      collection?: string
      item?: unknown
      action?: string
      changed_fields?: string[]
    }
    // Aspect notices (`$tasks`, `$addendums`, `$integrations`, …) move a
    // row's counts and badges, not its columns (#1874): refresh those reads
    // in place, coalesced, instead of counting them as pending updates.
    const aspectKeys = new Set<string>()
    let aspectTimer: ReturnType<typeof setTimeout> | null = null
    let refetchTimer: ReturnType<typeof setTimeout> | null = null
    let statsTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleStats = () => {
      if (statsTimer) return
      statsTimer = setTimeout(() => {
        statsTimer = null
        setStatsTick((n) => n + 1)
      }, 2500)
    }
    const scheduleRefetch = () => {
      if (refetchTimer) return
      refetchTimer = setTimeout(() => {
        refetchTimer = null
        // The viewer is mid-selection or mid-drag: do not move rows under
        // them — fall back to the pill, which they apply when ready.
        if (selectedCountRef.current > 0 || draggingRef.current) {
          livePendingRef.current = []
          setPendingUpdates((n) => n + 1)
          return
        }
        liveRefetchRef.current = true
        void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
        void qc.invalidateQueries({ queryKey: ['queue-workload', queueId] })
      }, 900)
    }
    scheduleRefetchRef.current = scheduleRefetch
    const handle = (evs: LiveEv[]) => {
      let refresh = false
      let pill = 0
      let stats = false
      // A coalesced burst (#1681): one event per listed record (or one bulk '*').
      const flat = evs.flatMap((e) =>
        e ? (expandCoalesced(e as never) as unknown as LiveEv[]) : [e]
      )
      const aspectOnly = (ev: LiveEv | undefined) =>
        !!ev &&
        !ev.action &&
        !!ev.changed_fields?.length &&
        ev.changed_fields.every((f) => f.startsWith('$'))
      // An import or bulk change (#10): its rows wait for the pill's Show (one re-read) —
      // no refetch, flashes or stats ticks per batch. Records key by collection + id.
      const writes = flat
        .filter((ev) => ev && !aspectOnly(ev))
        .map((ev) => ({
          ...ev,
          item: String(ev?.item ?? '*') === '*' ? '*' : `${ev?.collection}:${String(ev?.item)}`
        }))
      const inBurst = writes.length > 0 && liveBurstRef.current.tracker.push(writes as never)
      if (inBurst) liveBurstRef.current.publish()
      for (const ev of flat) {
        const fields = ev?.changed_fields
        const key = ev?.collection != null ? `${ev.collection}:${String(ev.item)}` : null
        const visible = key != null && visibleKeysRef.current.has(key)
        if (inBurst && !aspectOnly(ev)) continue
        if (ev && !ev.action && fields?.length && fields.every((f) => f.startsWith('$'))) {
          if (fields.includes(LIVE_ASPECTS.tasks)) aspectKeys.add('queue-task-counts')
          if (fields.includes(LIVE_ASPECTS.integrations))
            aspectKeys.add('queue-integrations-summary')
          if (fields.includes(LIVE_ASPECTS.addendums)) aspectKeys.add('queue-collection-addendums')
          if (fields.includes(LIVE_ASPECTS.lock)) setLockTick((n) => n + 1)
          // A clock passed its line (server flip pass): the counts move; the row's pill has
          // already recoloured on the page clock, so the rows themselves are not re-read.
          if (fields.includes(LIVE_ASPECTS.sla)) stats = true
          // rt2 #17 — a row's owners moved: its owners cell (and "My items") on screen.
          if (fields.includes(LIVE_ASPECTS.owners) && visible) refresh = true
          if (fields.includes(LIVE_ASPECTS.state)) {
            // Off screen = the pill (a record entering by a pipeline start, army 4 a06-1).
            const fx = stateAspectEffect(
              visible,
              viewRef.current === 'kanban' || groupedRef.current
            )
            stats = true
            if (fx.refresh) refresh = true
            pill += fx.pill
          }
          if (!aspectTimer)
            aspectTimer = setTimeout(() => {
              aspectTimer = null
              for (const k of aspectKeys) void qc.invalidateQueries({ queryKey: [k] })
              aspectKeys.clear()
            }, 300)
          continue
        }
        stats = true
        const own = ev?.collection != null && isOwnWrite(ev.collection, ev.item as string)
        if (
          key &&
          (visible || ev?.action === 'create' || viewRef.current === 'kanban' || groupedRef.current)
        ) {
          refresh = true
          if (!own) livePendingRef.current.push({ key, by: null })
        } else pill += 1
      }
      if (pill > 0) offscreenPendingRef.current += pill
      if (refresh) scheduleRefetch()
      if (stats) scheduleStats()
    }
    // Paused (#11): held per queue until Resume; then focus mode decides as before.
    const apply = (held: BurstEvent[]) => deliverLive(liveOwner, held as LiveEv[], handle)
    liveApplyRef.current = apply
    const unsub = subscribe(collections, (ev) => livePauseGate([(ev ?? {}) as BurstEvent], apply))
    return () => {
      scheduleRefetchRef.current = null
      unsub()
      liveApplyRef.current = null
      releaseLiveOwner(liveOwner)
      if (aspectTimer) clearTimeout(aspectTimer)
      if (refetchTimer) clearTimeout(refetchTimer)
      if (statsTimer) clearTimeout(statsTimer)
    }
  }, [ctxRealtime, realtime, queue?.sources, qc, queueId, userId, liveOwner, livePauseGate])

  // rt2 #17 — who owns records changed without those records being written (owner matrix,
  // delegation, out of office): rows may enter or leave "My items" and owner cells move. A
  // materialized worklist waits for its owner rows to re-sync (`queues: true`); a live one
  // refetches now — quietly, as the viewer, never under a selection or a drag.
  useLiveEvent(
    'owners:changed',
    (p) => {
      if (queue?.materialized ? !p?.queues : p?.queues) return
      if (Array.isArray(p?.collections)) {
        const mine = (queue?.sources ?? []).some(
          (src) => src.type === 'collection' && p.collections.includes(src.collection)
        )
        if (!mine) return
      }
      scheduleRefetchRef.current?.()
    },
    { debounceMs: 600 }
  )

  // Inputs stay bound to filterValues (instant UI); the items query keys off
  // this trailing copy so text filters don't fire a request per keystroke.
  const debouncedFilterValues = useDebounced(filterValues, 350)
  const filtersSettled = JSON.stringify(debouncedFilterValues) === JSON.stringify(filterValues)
  const firstFetchedRef = useRef(false)

  // #741: grouping a TABLE is served by the server — headers (counts, SLA,
  // sums) in the items response, rows per group on expand. Kanban still groups
  // the full set client-side.
  const serverGrouped = view === 'table' && !!groupBy
  // Numeric extra columns get a per-group sum in the header — never ids or years.
  const groupSumPaths = groupSumPathsFor(queue)
  // Totals row (2026-11-14): which columns can carry a footer figure, and the extra-column
  // paths the items read asks the server to total over the WHOLE result (scope tab + column
  // filters, every page) — riding the read the rows already make, so no second fan-out.
  // A table only, ungrouped (a grouped table's headers carry their own sums).
  const totalsCtx = useMemo(
    () => ({
      meta: queue?.extra_field_meta ?? null,
      numberFormatPaths: new Set(
        (queue?.sources ?? []).flatMap((src) =>
          Object.entries(src.column_formats ?? {})
            .filter(([, cfg]) => cfg?.type === 'number')
            .map(([p]) => p)
        )
      ),
      formulas: queue?.display_config?.formula_columns ?? null
    }),
    [queue]
  )
  const totalsSupportOf = (key: string): QueueTotalsSupport | null =>
    queueTotalsSupport(key, totalsCtx)
  const totalCols = queueTotalColumns(columnAggs, totalsSupportOf)
  const totalsOn = view === 'table' && !serverGrouped && totalCols.length > 0
  const totalPaths = totalsOn ? queueTotalPaths(totalCols, totalsSupportOf) : []

  const apiFilters = (() => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(debouncedFilterValues)) {
      if (!value) continue
      if (Array.isArray(value)) {
        if (value.length > 0) out[key] = value
        continue
      }
      if (key === 'aging_hours') {
        const [min, max] = value.split(':')
        const range: { min?: number; max?: number } = {}
        if (min) range.min = Number(min)
        if (max) range.max = Number(max)
        if (range.min !== undefined || range.max !== undefined) out[key] = range
        continue
      }
      out[key] = value
    }
    return out
  })()

  function toggleTileFilter(key: string, value: string) {
    setFilterValues((prev) => ({ ...prev, [key]: prev[key] === value ? '' : value }))
    setPage(1)
  }

  // Multiselect-aware toggle for the state chips — membership in the array.
  function toggleStateChip(state: string) {
    setFilterValues((prev) => {
      const current = prev.state
      const list = Array.isArray(current) ? current : current ? [current] : []
      const next = list.includes(state) ? list.filter((v) => v !== state) : [...list, state]
      return { ...prev, state: next }
    })
    setPage(1)
  }

  const stateFilterList = Array.isArray(filterValues.state)
    ? filterValues.state
    : filterValues.state
      ? [filterValues.state]
      : []

  const isFilterEmpty = (v: string | string[] | undefined) =>
    !v || (Array.isArray(v) && v.length === 0)

  function clearAllTileFilters() {
    setFilterValues({ ...seededFiltersRef.current })
    setScope('all')
    setPage(1)
  }

  // The full breakdown (trend tiles, aging buckets, pace, states) opens on
  // demand; the attention numbers ride the quick-filter bar. Remembered per
  // browser, not per queue — it is a reading preference.
  const [insightsOpen, setInsightsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('nvr_queue_insights_open') === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem('nvr_queue_insights_open', insightsOpen ? '1' : '0')
    } catch {
      /* private mode */
    }
  }, [insightsOpen])

  // Saved-view arrival subscriptions (#379): my instant subs on this queue.
  const { data: myQueueSubs = [] } = useQuery<
    Array<{ id: number; queue_id: string | null; queue_view_id: number | null }>
  >({
    queryKey: ['queue-view-subs', queueId],
    queryFn: () =>
      client
        .request<{
          data: Array<{ id: number; queue_id: string | null; queue_view_id: number | null }>
        }>(get('/notification-subscriptions'))
        .then((r) => (r.data ?? []).filter((sub) => sub.queue_id === queueId))
        .catch(() => []),
    staleTime: 30_000
  })
  const viewSubFor = (viewId: number) => myQueueSubs.find((sub) => sub.queue_view_id === viewId)
  const toggleViewSub = (viewId: number) => {
    const existing = viewSubFor(viewId)
    const req = existing
      ? client.request(del(`/notification-subscriptions/${existing.id}`))
      : client.request(
          post('/notification-subscriptions', {
            queue_id: queueId,
            queue_view_id: viewId,
            digest_frequency: 'instant'
          })
        )
    void req
      .then(() => {
        toast.success(
          existing ? 'Unsubscribed' : 'Subscribed — new arrivals in this view notify you'
        )
        void qc.invalidateQueries({ queryKey: ['queue-view-subs', queueId] })
      })
      .catch((err: unknown) => toast.error(userErrorMessage(err, 'Failed')))
  }

  // Drillable aggregates (#394): which aggregate cell is open.
  const [aggDrill, setAggDrill] = useState<{
    row: QueueItemRow
    path: string
    value: string
  } | null>(null)

  // Custom actions (#125): per-collection registered actions surfaced in the
  // row menu; guards re-checked server-side at execute.
  const actionCollections = [
    ...new Set(
      (queue?.sources ?? [])
        .filter((sr) => sr.type === 'collection' && sr.collection)
        .map((sr) => sr.collection as string)
    )
  ]
  const { data: customActionsByCollection = {} } = useQuery<
    Record<string, Array<{ id: number; label: string }>>
  >({
    queryKey: ['queue-custom-actions', queueId, actionCollections.join(',')],
    queryFn: async () => {
      const out: Record<string, Array<{ id: number; label: string }>> = {}
      for (const c of actionCollections.slice(0, 6)) {
        try {
          const res = await client.request<{ data: Array<{ id: number; label: string }> }>(
            get('/custom-actions', { collection: c })
          )
          out[c] = res.data ?? []
        } catch {
          out[c] = []
        }
      }
      return out
    },
    enabled: actionCollections.length > 0,
    staleTime: 60_000
  })
  const customActionsFor = (collection: string) => customActionsByCollection[collection] ?? []
  const runCustomAction = (a: { id: number; label: string }, row: QueueItemRow) => {
    void client
      .request(post(`/custom-actions/${a.id}/execute`, { item: row.item_id }))
      .then(() => {
        toast.success(`${a.label} ran`)
        void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
      })
      .catch((err: unknown) => {
        const resp = (err as { response?: { error?: string } }).response
        toast.error(resp?.error ?? userErrorMessage(err, `${a.label} failed`))
      })
  }

  // Triage labels (#109): the queue's distinct label vocabulary.
  const { data: triageLabels = [] } = useQuery<string[]>({
    queryKey: ['queue-triage-labels', queueId],
    queryFn: () =>
      client
        .request<{ data: string[] }>(get(`/queues/${queueId}/triage-labels`))
        .then((r) => r.data ?? [])
        .catch(() => []),
    staleTime: 30_000
  })
  const toggleTriageLabel = (row: QueueItemRow, label: string) => {
    void client
      .request(
        post(`/queues/${queueId}/triage-labels/toggle`, {
          collection: row.collection,
          item_id: row.item_id,
          label
        })
      )
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
        void qc.invalidateQueries({ queryKey: ['queue-triage-labels', queueId] })
      })
      .catch((err: unknown) => toast.error(userErrorMessage(err, 'Label failed')))
  }

  type QueueItemsPage = {
    data: QueueItemRow[]
    /** #741: server-side group headers (table view, grouped). */
    groups?: ServerGroup[]
    stats: QueueStats
    filtered_stats: QueueStats | null
    /** Rows per state under every filter except State (absent on older servers). */
    state_counts?: Record<string, number>
    available_values: {
      collection: string[]
      state: string[]
      /** `label` tells look-alike names apart ("… (suspended)", "… · 2"). */
      owners?: Array<{ id: string; name: string; label?: string; inactive?: string }>
      /** Distinct values per extra column, already narrowed by the other
       *  active filters — absent when there are too many to enumerate. */
      extra?: Record<string, string[]>
    }
    truncated: boolean
    total: number
    /** #2447 — the next page's cursor, when the server read this page by cursor. */
    next_cursor?: string | null
    /** #502: why a view came back empty — nothing yours / filtered / unreadable. */
    empty?: { reason: string; message: string; unreadable: string[]; queue_total: number | null }
    /** Totals row: per asked path, over the whole result (not just this page). */
    totals?: QueueTotalsAnswer
    /** The live read stopped at its row ceiling — the totals cover the rows it read. */
    totals_partial?: boolean
  }
  // Back to the worklist keeps its place (realtime #16, lib/list-return.ts): when nothing in
  // its collections changed while the person was on a record, the cached rows stay as they are.
  const [queueAwayPeek] = useState(() => peekListAway(`queue:${queueId}`))
  // Any return holds the cache through the first settle (no dimmed mount refetch); what the
  // log says then decides whether a quiet re-read follows (see the return effect below).
  const [holdQueueCache, setHoldQueueCache] = useState(
    () => planListReturn(queueAwayPeek) !== 'fresh'
  )
  const {
    data,
    isLoading,
    isFetching,
    isPlaceholderData,
    dataUpdatedAt,
    isError: itemsFailed,
    error: itemsError,
    refetch: refetchItems
  } = useQuery<QueueItemsPage>({
    queryKey: [
      'queue-items',
      queueId,
      scope,
      sort,
      debouncedFilterValues,
      view === 'table' && !groupBy ? page : 'all',
      groupBy,
      totalPaths.join(',')
    ],
    queryFn: async () => {
      // #2447 — table pages walk forward by cursor when the server can (a materialized
      // queue on a plain-column sort); the page number always rides along as the fallback.
      const paged = !serverGrouped && view === 'table'
      const bookKey = JSON.stringify([queueId, scope, sort, apiFilters, limit])
      const after = paged ? pageRequest(cursorBookRef.current, bookKey, page, '').after : undefined
      const res = await client.request<QueueItemsPage>(
        get(`/queues/${queueId}/items`, {
          scope,
          // Last State Change is Aging read the other way round: the newest
          // move is the least aged.
          sort: queueServerSort(sort),
          filters: JSON.stringify(apiFilters),
          // Table + group: headers only (rows load per group on expand, #741).
          // Kanban renders the full matching set, grouped client-side.
          ...(serverGrouped
            ? {
                group_by: groupBy,
                ...(groupSumPaths.length ? { group_sums: groupSumPaths.join(',') } : {})
              }
            : view === 'table'
              ? { page, limit, ...(after ? { after } : {}) }
              : {}),
          ...(totalPaths.length ? { totals: totalPaths.join(',') } : {})
        })
      )
      if (after) noteNextCursor(cursorBookRef.current, bookKey, page, res.next_cursor)
      return res
    },
    // Wait for display_config AND scope seeding so the first fetch uses the
    // configured defaults and already carries the viewer's restricted filters.
    // #477: the key reads the DEBOUNCED filters (350ms) while seeding writes
    // the live ones — the gate opened before the debounce caught up, so the
    // first fetch went out WITHOUT the seeded scope and refired ~350ms later
    // with it (3.3s + 8.7s of work for one page). The first fetch now also
    // waits for the debounced copy to settle; later typing still debounces.
    enabled:
      !!queueId && displayReady && scopeGateOpen && (firstFetchedRef.current || filtersSettled),
    // Keep the previous page rendered while a sort/filter/page change refetches —
    // swapping to skeletons collapsed the table height and jittered the page.
    placeholderData: (prev) => prev,
    gcTime: 20 * 60_000,
    ...(holdQueueCache ? { staleTime: Number.POSITIVE_INFINITY } : {})
  })

  if (data && !firstFetchedRef.current) firstFetchedRef.current = true

  // An empty view narrowed by the viewer's DEFAULT scope filters (still as
  // seeded; restrictions excluded — the server applies those regardless)
  // says how many items the defaults hide: the dashboard read "10 yours" over
  // a worklist of 0 with no reason given.
  const softDefaultKeys = Object.entries(seededFiltersRef.current)
    .filter(
      ([k, v]) =>
        !allowedValuesByPath[k.slice('extra.'.length)]?.length &&
        JSON.stringify(apiFilters[k] ?? null) === JSON.stringify(v)
    )
    .map(([k]) => k)
  // When the defaults are the ONLY filters, the scope total (stats are never
  // column-filtered) less this view's total is exactly what they hide — no
  // extra read, so the hint can show on a narrowed list too, not only an
  // empty one. With other filters on, an empty view asks once (below).
  const onlyDefaultsFilter =
    softDefaultKeys.length > 0 && Object.keys(apiFilters).every((k) => softDefaultKeys.includes(k))
  const filtersWithoutDefaults = Object.fromEntries(
    Object.entries(apiFilters).filter(([k]) => !softDefaultKeys.includes(k))
  )
  const { data: hiddenByDefault } = useQuery({
    queryKey: ['queue-default-hidden', queueId, scope, filtersWithoutDefaults],
    enabled:
      !!queueId &&
      !!data &&
      !isFetching &&
      data.total === 0 &&
      data.empty?.reason === 'filters' &&
      softDefaultKeys.length > 0 &&
      !onlyDefaultsFilter,
    staleTime: 30_000,
    retry: false,
    queryFn: () =>
      client
        .request<{ total?: number }>(
          get(`/queues/${queueId}/items`, {
            scope,
            filters: JSON.stringify(filtersWithoutDefaults),
            page: 1,
            limit: 1
          })
        )
        .then((r) => Number(r.total ?? 0))
  })
  const defaultsHiding = onlyDefaultsFilter
    ? Math.max(0, (data?.stats?.total ?? 0) - (data?.total ?? 0))
    : (hiddenByDefault ?? 0)
  const defaultsLabel = (labelOf: (k: string) => string) =>
    softDefaultKeys.map(labelOf).join(' and ')
  const showWithoutDefaults = () => {
    setFilterValues((prev) => {
      const next = { ...prev }
      for (const k of softDefaultKeys) delete next[k]
      return next
    })
    setPage(1)
  }
  // Lifecycle trace (#477) — every items fetch this worklist makes, with the
  // gate state and filters it went out with, on window.__nvrQueueTrace. A
  // refetch within 2s of the first is logged as a duplicate first fetch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: records once per landed fetch; the rest is read at that moment
  useEffect(() => {
    if (typeof window === 'undefined' || !dataUpdatedAt) return
    const w = window as unknown as { __nvrQueueTrace?: Array<Record<string, unknown>> }
    if (!w.__nvrQueueTrace) w.__nvrQueueTrace = []
    const trace = w.__nvrQueueTrace
    const entry = {
      queue: queueId,
      at: dataUpdatedAt,
      scope,
      sort,
      filters: JSON.stringify(debouncedFilterValues),
      page
    }
    const first = trace.find((t) => t.queue === queueId)
    trace.push(entry)
    if (trace.length > 50) trace.shift()
    if (
      first &&
      first !== entry &&
      dataUpdatedAt - Number(first.at) < 2000 &&
      trace.filter((t) => t.queue === queueId).length === 2
    )
      // biome-ignore lint/suspicious/noConsole: deliberate diagnostic (#477)
      console.warn('[queue] duplicate first fetch', { first, second: entry })
  }, [dataUpdatedAt])

  const showLoading = (isLoading && !data) || !displayReady || (!scopeGateOpen && !data)
  // True while a sort/filter/page change is in flight over kept-previous data —
  // the table dims slightly instead of unmounting (no layout shift).
  // A live refetch (others changed rows) is invisible: no dimming, no spinner.
  const isRefetching =
    ((isFetching && !isLoading) || (isPlaceholderData && isFetching)) && !liveRefetchRef.current

  // Who has each row open (#272 → #2486): pushed through the presence room when the host has
  // a realtime adapter, a 30 s count poll otherwise. Per-node data — a hint, never truth.
  // ── Bulk selection state (declared here so presence can watch the selected rows too) ──
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  // Selecting rows is an explicit mode, as on the CBV (Rob 2026-10-26): off =
  // no checkboxes and no bulk bar; on = both, and each row's own Actions menu
  // is disabled. Leaving it clears the selection.
  const [bulkMode, setBulkMode] = useState(false)
  // rt8: plus selected rows that are not on this page, so the bulk bar can say who has them
  // open (≤ 200 watched in all; the server caps a socket at 300).
  const presenceRows = useMemo(() => {
    const onPage = (serverGrouped ? [] : (data?.data ?? []))
      .slice(0, 100)
      .map((r) => `${r.collection}:${r.item_id}`)
    const seen = new Set(onPage)
    const offPage = bulkMode ? selectedIds.filter((k) => !seen.has(k)).slice(0, 100) : []
    return [...onPage, ...offPage].map((k) => {
      const i = k.indexOf(':')
      return { collection: k.slice(0, i), item: k.slice(i + 1) }
    })
  }, [serverGrouped, data?.data, bulkMode, selectedIds])
  const rowViewers = useRowPresence(presenceRows)
  const transitionNote = useTransitionNote()
  // Long-request honesty (#370)
  const loadElapsed = useElapsedLoading(isFetching && !liveRefetchRef.current)
  // #3231 — and what it is waiting on: a queue's sources hold heavy-read slots, so a busy
  // server reads "Waiting for a free slot — busy right now (2 ahead of you)".
  const queueSlow = useSlowReason({
    pending: isFetching && !liveRefetchRef.current,
    request: queueId != null ? { method: 'GET', url: `/queues/${queueId}/items` } : null,
    noun: 'items'
  })
  // #3230 — resting on a row warms the record it opens (readOne + layout, never the queue).
  const rowIntent = usePrefetchIntent()

  async function performTransition(item: QueueItemRow, targetState: string) {
    const instanceRes = await client.request<{
      data: {
        states: Array<{ id: string; key: string }>
        available_transitions: Array<{
          id: string
          to_state: string
          label?: string | null
          comment_mode?: string | null
        }>
      } | null
    }>(get(`/pipelines/instance/${item.collection}/${item.item_id}`))
    const instanceData = instanceRes.data
    if (!instanceData || instanceData.states.length === 0) {
      throw new Error('This item has no workflow instance')
    }

    const targetStateRow = instanceData.states.find((s) => s.key === targetState)
    if (!targetStateRow) throw new Error('Target state not found')

    const transition = instanceData.available_transitions.find(
      (t) => t.to_state === targetStateRow.id
    )
    if (!transition) throw new Error('No transition available to move this item here')

    // Send Back / Cancel need a note (the server refuses them without one):
    // ask — once for a whole bulk run — instead of failing every row.
    let comment: string | null = null
    if (needsTransitionNote(transition)) {
      comment = await transitionNote.ask(transition.label?.trim() || 'Move')
      if (!comment) throw new Error('Not moved — this move needs a note')
    }
    await client.request(
      post(`/pipelines/instance/${item.collection}/${item.item_id}/transition`, {
        transition_id: transition.id,
        ...(comment ? { comment } : {})
      })
    )
  }

  const transitionMut = useMutation({
    mutationFn: async ({ item, targetState }: { item: QueueItemRow; targetState: string }) => {
      await performTransition(item, targetState)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['queue-items', queueId, scope] })
    },
    onError: (err: unknown) => {
      toast.error(userErrorMessage(err, 'Failed to move item'))
      qc.invalidateQueries({ queryKey: ['queue-items', queueId, scope] })
    }
  })

  const claimMut = useMutation({
    mutationFn: (item: QueueItemRow) =>
      client.request(
        post(`/queues/${queueId}/claim`, {
          source_collection: item.collection,
          item_id: item.item_id
        })
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['queue-items', queueId, scope] }),
    onError: () => toast.error('Failed to claim item')
  })

  const releaseMut = useMutation({
    mutationFn: (item: QueueItemRow) =>
      client.request(
        post(`/queues/${queueId}/release`, {
          source_collection: item.collection,
          item_id: item.item_id
        })
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['queue-items', queueId, scope] }),
    onError: () => toast.error('Failed to release item')
  })

  const { data: columnPrefs } = useQuery<{
    data: { visible_columns: string[] | null; default_view_id: number | null }
  }>({
    queryKey: ['queue-column-prefs', queueId],
    queryFn: () => client.request(get(`/queues/${queueId}/column-prefs`)),
    enabled: !!queueId
  })

  // Ephemeral column customization (visibility + order). Deliberately NOT
  // persisted per viewer: columns come from the queue's configured
  // default_columns, or from a saved view's snapshot — local tweaks last for
  // the session until saved into a view (same lifecycle as filters/sort).
  const [visibleColumns, setVisibleColumns] = useState<string[] | null>(null)

  // The viewer's default saved view id (null = general default). Synced from
  // server prefs, updated optimistically on toggle.
  const [defaultViewId, setDefaultViewId] = useState<number | null>(null)

  useEffect(() => {
    if (!columnPrefs) return
    setDefaultViewId(columnPrefs.data.default_view_id)
  }, [columnPrefs])

  // #741 — rows of each expanded server group, one request per loaded page
  // (the items route caps a page at 100, so "Show more" adds pages).
  const [groupPages, setGroupPages] = useState<Record<string, number>>({})
  const serverGroups = serverGrouped ? (data?.groups ?? null) : null
  const expandedGroupKeys = (serverGroups ?? [])
    .filter((g) => !collapsedGroups.has(g.key))
    .map((g) => g.key)
  const groupPageSpecs = expandedGroupKeys.flatMap((key) =>
    Array.from({ length: groupPages[key] ?? 1 }, (_, i) => ({ key, page: i + 1 }))
  )
  const groupRowQueries = useQueries({
    queries: groupPageSpecs.map(({ key, page: groupPage }) => ({
      queryKey: [
        'queue-items',
        queueId,
        'group-rows',
        scope,
        sort,
        debouncedFilterValues,
        groupBy,
        key,
        groupPage
      ],
      queryFn: () =>
        client
          .request(
            get(`/queues/${queueId}/items`, {
              scope,
              sort: queueServerSort(sort),
              filters: JSON.stringify(apiFilters),
              group_by: groupBy as string,
              group_key: key,
              page: groupPage,
              limit: GROUP_PAGE_SIZE
            })
          )
          .then((r) => ({ key, rows: (r as { data: QueueItemRow[] }).data })),
      enabled: !!data && serverGrouped,
      placeholderData: (prev: { key: string; rows: QueueItemRow[] } | undefined) => prev
    }))
  })
  // The open groups re-read together after a live change; their rows are drawn once every one
  // has landed, so a record moving from one group to another never blinks out between the two
  // reads (and can glide, lib/live-groups.ts).
  const anyGroupFetching = groupRowQueries.some((q) => q.isFetching)
  const settledGroupStampRef = useRef('')
  if (!anyGroupFetching || !settledGroupStampRef.current)
    settledGroupStampRef.current = groupRowQueries.map((q) => q.dataUpdatedAt).join(',')
  const groupRowsStamp = settledGroupStampRef.current
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stamp string is the dependency (useQueries results are a fresh array each render)
  const groupRows = useMemo(() => {
    const byKey = new Map<string, QueueItemRow[]>()
    groupRowQueries.forEach((q, i) => {
      if (!q.data) return
      const key = groupPageSpecs[i].key
      byKey.set(key, [...(byKey.get(key) ?? []), ...q.data.rows])
    })
    return byKey
  }, [groupRowsStamp, groupPageSpecs.map((g) => `${g.key}\u0000${g.page}`).join('\u0001')])
  const groupLoading = new Set(
    groupRowQueries.flatMap((q, i) => (q.isFetching ? [groupPageSpecs[i].key] : []))
  )

  const items = serverGroups ? [...groupRows.values()].flat() : (data?.data ?? [])
  // #1835 — Ask AI from this page: the queue, its scope and filters, and the
  // rows on screen. Ids and filters only; the server re-reads them.
  usePublishAskContext(
    queueId
      ? {
          queue: {
            id: queueId,
            label: queue?.name,
            scope,
            filters: JSON.stringify(apiFilters),
            items: items.slice(0, 100).map((i) => ({ collection: i.collection, id: i.item_id }))
          }
        }
      : null
  )
  const askDrag = useAskRecordDrag()
  // Server-declared per collection: the resolver sets `fulfilment` only when
  // the source collection declares fulfilment fields (#7), and `send_backs`
  // only for records with a workflow instance (#85).
  const fulfilmentEnabled = items.some((i) => i.fulfilment !== undefined)
  const sendBacksEnabled = items.some((i) => i.send_backs !== undefined)
  // Stats tiles tick live (#1932): after a burst of changes one stats-only
  // read (page 1, one row) re-counts totals / SLA / at-risk as the viewer; the
  // newer of that and the list's own read wins.
  const { data: liveStats, dataUpdatedAt: liveStatsAt } = useQuery<{
    total?: number
    stats: QueueStats
    filtered_stats: QueueStats | null
    state_counts?: Record<string, number>
    totals?: QueueTotalsAnswer
    totals_partial?: boolean
  }>({
    queryKey: ['queue-live-stats', queueId, scope, debouncedFilterValues, statsTick],
    // The totals row ticks with the tiles (#13): the same read totals the whole result as the
    // viewer (it reads every row for the stats already), coalesced by the stats tick.
    queryFn: () =>
      client.request(
        get(`/queues/${queueId}/items`, {
          scope,
          filters: JSON.stringify(apiFilters),
          page: 1,
          limit: 1,
          ...(totalPaths.length ? { totals: totalPaths.join(',') } : {})
        })
      ),
    enabled: statsTick > 0 && !!data,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: (prev) => prev,
    retry: false
  })
  const liveStatsNewer = !!liveStats && liveStatsAt > dataUpdatedAt
  const stats = liveStatsNewer ? liveStats.stats : data?.stats
  const filteredStats = liveStatsNewer
    ? (liveStats.filtered_stats ?? null)
    : (data?.filtered_stats ?? null)
  const liveStateCounts = liveStatsNewer ? liveStats.state_counts : data?.state_counts
  // The tiles never run ahead of the rows (army 7 N5): a stats read that counts a
  // different total re-reads the rows once, quietly, as the server judges them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the stats read landing
  useEffect(() => {
    if (!liveStatsNewer) return
    const busy = selectedCountRef.current > 0 || draggingRef.current
    const offscreen = offscreenPill({
      pending: offscreenPendingRef.current,
      liveTotal: liveStats.total,
      rowsTotal: data?.total,
      // Only a table re-reads its rows quietly; the other views keep the pill.
      busy: busy || view !== 'table'
    })
    offscreenPendingRef.current = 0
    if (offscreen > 0) setPendingUpdates((n) => n + offscreen)
    const outrun = statsOutrunRows({
      liveTotal: liveStats.total,
      rowsTotal: data?.total,
      // Grouped tables too (army 8 b08-N6): their headers count the whole set, and
      // nothing else re-read them — "37 of 38" with the strip at 38 for minutes.
      table: view === 'table',
      busy
    })
    if (!outrun) return
    liveRefetchRef.current = true
    // This scope's rows only; if nothing was refetched (query paused or not mounted) the
    // quiet flag must not linger into the next person-driven page change.
    // Grouped: the headers AND the open groups' rows (keyed 'group-rows').
    void qc
      .invalidateQueries({
        queryKey: serverGrouped ? ['queue-items', queueId] : ['queue-items', queueId, scope]
      })
      .finally(() => {
        liveRefetchRef.current = false
      })
  }, [liveStatsAt])
  // Aging chips follow the other active filters (army 6 L38). With an aging
  // chip itself on, the filtered buckets would zero the other chips, so they
  // keep the counts they had just before it was picked.
  const agingNow = (filteredStats ?? stats)?.aging
  const agingBasisRef = useRef<typeof agingNow>(undefined)
  if (!filterValues.aging_hours && agingNow) agingBasisRef.current = agingNow
  const agingShown = filterValues.aging_hours
    ? (agingBasisRef.current ?? stats?.aging)
    : (agingNow ?? stats?.aging)

  // Rows on screen (live events match against them) + edit locks on them.
  visibleKeysRef.current = new Set(items.map((r) => `${r.collection}:${r.item_id}`))
  const rowLocks = useRowLocksByCollection(
    items.map((r) => ({ collection: r.collection, id: r.item_id })),
    lockTick
  )
  // Rows never move under the pointer or keyboard focus (#12): a reorder from a live refetch
  // waits until the pointer leaves the table (≤ 10 s); values still update in place.
  const steadyItems = useSteadyRows(
    items,
    (r) => `${r.collection}:${r.item_id}`,
    rowChanges.rootRef,
    {
      enabled: view === 'table' && !serverGrouped,
      resetKey: JSON.stringify([queueId, scope, page, sort, debouncedFilterValues])
    }
  )
  // A stable enter key through live refetches, so rows that did not change
  // do not replay their enter animation.
  const enterKeyRef = useRef(dataUpdatedAt)
  const skipEnterForRef = useRef(0)
  if (!liveRefetchRef.current && dataUpdatedAt !== skipEnterForRef.current)
    enterKeyRef.current = dataUpdatedAt
  // When a live refetch lands: flash the rows others changed, mark the ones
  // that arrived (the server decided they belong), then go back to normal.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on data identity
  useEffect(() => {
    const keys = new Set(items.map((r) => `${r.collection}:${r.item_id}`))
    if (liveRefetchRef.current) {
      liveRefetchRef.current = false
      skipEnterForRef.current = dataUpdatedAt
      const notes = livePendingRef.current
      livePendingRef.current = []
      const prev = prevKeysRef.current
      const noted = new Set<string>()
      for (const n of notes) {
        if (!keys.has(n.key) || noted.has(n.key)) continue
        noted.add(n.key)
        rowChanges.note([n.key], n.by, prev && !prev.has(n.key) ? 'create' : 'update')
      }
      if (prev) {
        const arrived = [...keys].filter((k) => !prev.has(k) && !noted.has(k))
        if (arrived.length > 0 && arrived.length <= 20) rowChanges.note(arrived, null, 'create')
      }
    }
    prevKeysRef.current = keys
  }, [dataUpdatedAt])

  // ── Back to the worklist keeps its place (realtime #16, lib/list-return.ts) ──
  // A quiet standby subscription to the queue's collections records what changed while the
  // person was on a record. Coming back: nothing changed → the cached rows stay (no read);
  // anything changed → one quiet re-read (the server re-judges membership as the viewer) that
  // flashes only the rows that changed, like any live refresh.
  const queueAwayRef = useRef<AwayLog | null>(null)
  const awayCollectionsKey = [
    ...new Set(
      (queue?.sources ?? [])
        .filter((s) => s.type === 'collection' && s.collection)
        .map((s) => s.collection as string)
    )
  ].join(',')
  useEffect(() => {
    if (!awayCollectionsKey) return
    const log = takeListAway(`queue:${queueId}`)
    if (log && !queueAwayRef.current) queueAwayRef.current = log
    return standbyListAway(ctxRealtime, `queue:${queueId}`, awayCollectionsKey.split(','))
  }, [ctxRealtime, queueId, awayCollectionsKey])
  // Any completed refetch clears the pending-updates pill — the data on screen
  // is current again, however the refetch was triggered. Keyed on the fetch
  // time, not the data object (army 8 b08-N6): a re-read that came back equal
  // keeps the SAME object (structural sharing), so the pill outlived refreshes,
  // Clear and page turns.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on each completed read
  useEffect(() => {
    setPendingUpdates(0)
    liveBurstRef.current.clear()
  }, [dataUpdatedAt])

  function refreshPendingUpdates() {
    qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
    qc.invalidateQueries({ queryKey: ['queue-workload', queueId] })
    setPendingUpdates(0)
  }
  /** Show (burst pill) / a big Resume: one re-read of the rows, stats and totals. */
  function showLiveChanges() {
    liveBurstRef.current.clear()
    livePause.dropHeld()
    refreshPendingUpdates()
  }

  // ── Trends (daily snapshots → sparklines + deltas on the global tiles) ──
  interface TrendRow {
    snapshot_date: string
    total: number
    unowned: number
    sla_warning: number
    sla_breached: number
    at_risk: number
  }

  const { data: trends } = useQuery<{ data: TrendRow[] }>({
    queryKey: ['queue-trends', queueId],
    queryFn: () => client.request(get(`/queues/${queueId}/trends`, { days: 14 })),
    enabled: !!queueId,
    staleTime: 5 * 60 * 1000
  })

  const { data: mineTrends } = useQuery<{ data: TrendRow[] }>({
    queryKey: ['queue-trends', queueId, 'mine'],
    queryFn: () => client.request(get(`/queues/${queueId}/trends`, { days: 14, scope: 'mine' })),
    enabled: !!queueId && scope === 'mine',
    staleTime: 5 * 60 * 1000
  })

  function trendFor(metric: 'total' | 'unowned' | 'sla_warning' | 'sla_breached' | 'at_risk'): {
    trend?: number[]
    delta?: number | null
  } {
    // Queue-wide snapshots back the All Items scope; the viewer's own series
    // (nivaro_queue_owner_snapshots) backs My Items. unowned/claimed scopes
    // have no per-scope history — no trend shown there.
    const source = scope === 'all' ? trends?.data : scope === 'mine' ? mineTrends?.data : undefined
    const rows = source ?? []
    if (rows.length === 0) return {}
    // A filtered tile reads "104 / 301": an arrow beside it reads as the filtered
    // figure's trend, but the series is the whole queue's (army 11 Q1-1).
    if (filteredStats) return {}
    const series = rows.map((r) => r[metric])
    const last = rows[rows.length - 1]
    return { trend: series, delta: (stats?.[metric] ?? 0) - last[metric] }
  }

  // Burn-down forecast (#7): inflow vs completion from the daily snapshot
  // series — "at current pace this backlog clears in N days". Pace = average
  // net change per day over the window; a first/last-only slope would let one
  // spike day speak for the whole fortnight.
  const burnDown = useMemo(() => {
    const source = scope === 'all' ? trends?.data : scope === 'mine' ? mineTrends?.data : undefined
    const rows = source ?? []
    if (rows.length < 3 || !stats || filteredStats) return null
    const series = rows.map((r) =>
      scope === 'mine' ? ((r as unknown as { owned?: number }).owned ?? r.total) : r.total
    )
    const deltas = series.slice(1).map((v, i) => v - series[i])
    const pace = deltas.reduce((a, b) => a + b, 0) / deltas.length
    const current = stats.total
    if (Math.abs(pace) < 0.05) return { dir: 'flat' as const, pace, days: null }
    if (pace < 0) {
      return { dir: 'down' as const, pace, days: Math.max(1, Math.ceil(current / -pace)) }
    }
    return { dir: 'up' as const, pace, days: null }
  }, [trends?.data, mineTrends?.data, scope, stats, filteredStats])

  // ── Friendly labels: workflow state keys → state labels, collection names →
  // registry display names. Fallback: title-cased key.
  const sourceCollections = useMemo(
    () => [
      ...new Set(
        (queue?.sources ?? [])
          .filter((s) => s.type === 'collection' && s.collection)
          .map((s) => s.collection as string)
      )
    ],
    [queue?.sources]
  )

  // NOTE: shares the ['collections'] cache key with Queues.tsx and other pages —
  // the cached shape must stay the raw array (r.data.data), never the envelope.
  const { data: collectionsReg } = useQuery<
    Array<{ collection: string; display_name: string | null; plural: string | null }>
  >({
    queryKey: queryKeys.collections(),
    queryFn: () =>
      client
        .request<{
          data: Array<{ collection: string; display_name: string | null; plural: string | null }>
        }>(get('/collections'))
        .then((r) => r.data),
    staleTime: 5 * 60 * 1000
  })

  // Which source collections opted into addendums — adds the Addendums column
  // + filter only when at least one did.
  const addendumMetaQueries = useQueries({
    queries: sourceCollections.map((col) => ({
      queryKey: ['queue-collection-addendums', col],
      queryFn: () =>
        client
          .request<{ data: { addendums_enabled?: boolean | number | null } }>(
            get(`/collections/${col}`)
          )
          .then((r) => !!r.data?.addendums_enabled)
          .catch(() => false),
      staleTime: 5 * 60 * 1000
    }))
  })
  const addendumsEnabled = addendumMetaQueries.some((q) => q.data === true)
  // Integration obligations — the queue's items response is NOT extended
  // with this (unlike addendums/fulfilment, which the server resolver rides
  // onto every row for free), so it is probed and fetched client-side,
  // exactly the collection-browser's Integrations column. One global probe
  // (the registry rarely changes) decides whether ANY source collection
  // participates; then one summary query per collection actually present
  // among the CURRENTLY RENDERED rows, ids capped the same way the server
  // caps them.
  const { data: integrationsCollections = [] } = useQuery({
    queryKey: ['queue-integrations-collections'],
    queryFn: () =>
      client
        .request<{ data: string[] }>(get('/integration-obligations/collections'))
        .then((r) => r.data ?? [])
        .catch(() => [] as string[]),
    staleTime: 5 * 60 * 1000
  })
  const integrationsEnabled = sourceCollections.some((c) => integrationsCollections.includes(c))
  const integrationsIdsByCollection = useMemo(() => {
    const map: Record<string, string[]> = {}
    if (!integrationsEnabled) return map
    for (const it of items) {
      if (!integrationsCollections.includes(it.collection)) continue
      const bucket = (map[it.collection] ??= [])
      if (bucket.length < 500) bucket.push(it.item_id)
    }
    return map
  }, [items, integrationsCollections, integrationsEnabled])
  const integrationsQueryCollections = Object.keys(integrationsIdsByCollection)
  const integrationsSummaryQueries = useQueries({
    queries: integrationsQueryCollections.map((col) => ({
      queryKey: ['queue-integrations-summary', col, integrationsIdsByCollection[col].join(',')],
      queryFn: () =>
        client
          .request<{ data: Record<string, Array<{ api: string; outcome: string }>> }>(
            post('/integration-obligations/summary', {
              collection: col,
              ids: integrationsIdsByCollection[col]
            })
          )
          .then((r) => r.data ?? {})
          .catch(() => ({}) as Record<string, Array<{ api: string; outcome: string }>>),
      staleTime: 30_000
    }))
  })
  const integrationsSummaryStamp = integrationsSummaryQueries.map((q) => q.dataUpdatedAt).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stamp string is the dependency (useQueries results are a fresh array each render)
  const integrationsSummary = useMemo(() => {
    // Keyed `collection:item` — a queue can span several source collections,
    // and item ids are not unique across them.
    const out: Record<string, Array<{ api: string; outcome: string }>> = {}
    integrationsQueryCollections.forEach((col, i) => {
      const map = integrationsSummaryQueries[i]?.data ?? {}
      for (const [id, entries] of Object.entries(map)) out[`${col}:${id}`] = entries
    })
    return out
  }, [integrationsSummaryStamp])
  // Open tasks per rendered row (#1017): one count query per source
  // collection present on the page. Tasks-source rows are tasks themselves.
  const taskIdsByCollection = useMemo(() => {
    const map: Record<string, string[]> = {}
    for (const it of items) {
      if (!it.collection || it.collection === 'tasks' || it.collection.startsWith('nivaro_'))
        continue
      const bucket = (map[it.collection] ??= [])
      if (bucket.length < 500) bucket.push(it.item_id)
    }
    return map
  }, [items])
  const taskQueryCollections = Object.keys(taskIdsByCollection)
  const taskCountQueries = useQueries({
    queries: taskQueryCollections.map((col) => ({
      queryKey: ['queue-task-counts', col, taskIdsByCollection[col].join(',')],
      queryFn: () =>
        client
          .request<{ data: Record<string, { open: number; overdue: number }> }>(
            post('/tasks/counts', { collection: col, ids: taskIdsByCollection[col] })
          )
          .then((r) => r.data ?? {})
          .catch(() => ({}) as Record<string, { open: number; overdue: number }>),
      staleTime: 30_000
    }))
  })
  const taskCountStamp = taskCountQueries.map((q) => q.dataUpdatedAt).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stamp string is the dependency (useQueries results are a fresh array each render)
  const taskCounts = useMemo(() => {
    const out: Record<string, { open: number; overdue: number }> = {}
    taskQueryCollections.forEach((col, i) => {
      for (const [id, c] of Object.entries(taskCountQueries[i]?.data ?? {})) out[`${col}:${id}`] = c
    })
    return out
  }, [taskCountStamp])
  const tasksColumnEnabled = taskQueryCollections.length > 0
  // Active highlight rules across the source collections — a "Highlight rule"
  // filter (On hold / Sent back) that pairs with the row tint.
  const riskRuleQueries = useQueries({
    queries: sourceCollections.map((col) => ({
      queryKey: ['queue-collection-risk-rules', col],
      queryFn: () =>
        client
          .request<{ data: Array<{ id: number; name: string; highlight_color?: string | null }> }>(
            get('/at-risk/rules/active', { collection: col })
          )
          .then((r) => r.data ?? [])
          .catch(() => [] as Array<{ id: number; name: string; highlight_color?: string | null }>),
      staleTime: 5 * 60 * 1000
    }))
  })
  const riskRuleStamp = riskRuleQueries.map((q) => q.dataUpdatedAt).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: the stamp string is the dependency (useQueries results are a fresh array each render)
  const riskRuleOptions = useMemo(() => {
    const seen = new Map<string, { label: string; value: string }>()
    for (const q of riskRuleQueries) {
      for (const r of q.data ?? []) {
        const existing = seen.get(r.name)
        // Same-named rules on two source collections merge into one option
        // whose value carries both ids (the server matches any of them).
        seen.set(r.name, {
          label: r.name,
          value: existing ? `${existing.value},${r.id}` : String(r.id)
        })
      }
    }
    return [...seen.values()]
  }, [riskRuleStamp])
  const stateQueries = useQueries({
    queries: sourceCollections.map((col) => ({
      queryKey: ['queue-collection-states', col],
      queryFn: () =>
        client
          .request<{
            data: Array<{
              key: string
              label: string
              color: string | null
              stage_visibility?: string | null
            }>
          }>(get(`/queues/collection-states/${col}`))
          .then((r) => r.data),
      staleTime: 5 * 60 * 1000
    }))
  })

  const friendly = (v: string) => v.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on fetched data identity
  const stateMetaByKey = useMemo(() => {
    // The states endpoint returns rows ordered by workflow sort — array index
    // IS the pipeline position, used to order the state chip strip.
    const map: Record<
      string,
      { label: string; color: string | null; sort: number; hidden?: boolean }
    > = {}
    for (const q of stateQueries) {
      ;(q.data ?? []).forEach((st, i) => {
        map[st.key] = {
          label: st.label,
          color: st.color,
          sort: i,
          hidden: st.stage_visibility === 'hide'
        }
      })
    }
    return map
  }, [stateQueries.map((q) => q.data)])

  // Chips follow the workflow's state order (early states first); states the
  // meta lookup doesn't know — and the 'none' bucket — sink to the end.
  const stateEntries = stats
    ? Object.entries(stats.by_state).sort(
        (a, b) =>
          (stateMetaByKey[a[0]]?.sort ?? Number.MAX_SAFE_INTEGER) -
          (stateMetaByKey[b[0]]?.sort ?? Number.MAX_SAFE_INTEGER)
      )
    : []

  // State lists (filter options, bulk transition) follow the pipeline too.
  const statesInPipelineOrder = (keys: string[]) =>
    [...keys].sort(
      (a, b) =>
        (stateMetaByKey[a]?.sort ?? Number.MAX_SAFE_INTEGER) -
        (stateMetaByKey[b]?.sort ?? Number.MAX_SAFE_INTEGER)
    )

  const stateLabelByKey = useMemo(() => {
    const map: Record<string, string> = {}
    for (const [k, v] of Object.entries(stateMetaByKey)) map[k] = v.label
    return map
  }, [stateMetaByKey])

  const stateLabel = (key: string | null | undefined): string => {
    if (!key) return '—'
    if (key === 'none') return 'No State'
    return stateLabelByKey[key] ?? friendly(key)
  }

  const collectionLabel = (name: string): string => {
    if (name === ADDENDUM_ROW_COLLECTION) return 'Addendums'
    const row = (collectionsReg ?? []).find((c) => c.collection === name)
    return row?.display_name || row?.plural || friendly(name)
  }

  const groups = useMemo((): DisplayGroup[] | null => {
    if (!groupBy) return null
    if (serverGroups) {
      return serverGroups.map((g) => ({
        key: g.key,
        rows: groupRows.get(g.key) ?? [],
        breached: g.breached,
        atRisk: g.at_risk,
        count: g.count,
        sums: g.sums ?? {}
      }))
    }
    return buildGroups(items, groupBy).map((g) => ({ ...g, count: g.rows.length, sums: {} }))
  }, [items, groupBy, serverGroups, groupRows])

  // Spec: groups collapse by default when the grouped set exceeds 200 rows.
  // Re-derived only when the grouping attribute changes — a socket-driven
  // refetch must not blow away the user's manual expand state, so groups/items
  // stay out of the deps on purpose.
  // Server-grouped tables (#741) decide once the headers for the attribute
  // arrive: each expanded group is its own request, so a large set starts
  // folded and the reader opens what they need.
  const collapseDecidedFor = useRef<string | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only on attribute change, not data refetch
  useEffect(() => {
    if (!groupBy || !groups) {
      collapseDecidedFor.current = null
      return
    }
    if (serverGrouped && !serverGroups) return
    if (collapseDecidedFor.current === groupBy) return
    collapseDecidedFor.current = groupBy
    const total = groups.reduce((n, g) => n + g.count, 0)
    setCollapsedGroups(total > 200 ? new Set(groups.map((g) => g.key)) : new Set())
    setGroupPages({})
  }, [groupBy, serverGroups])

  function toggleGroup(key: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  // Rows visible in the table, flattened in render order — grouped mode walks
  // expanded groups only. Drives keyboard navigation and Work Next.
  const visibleRows = useMemo(() => {
    if (!groups) return items
    return groups.filter((g) => !collapsedGroups.has(g.key)).flatMap((g) => g.rows)
  }, [groups, items, collapsedGroups])

  const rowId = (row: QueueItemRow) => `${row.collection}:${row.item_id}`

  // ── Triage: side sheet, keyboard nav, Work Next ──
  const [sheetItem, setSheetItem] = useState<QueueItemRow | null>(null)
  const [workNext, setWorkNext] = useState(false)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  /** Row key to mark once the rows are on screen after a return (realtime #16). */
  const returnMarkRef = useRef<string | null>(null)

  // Item edit-page opener with the queue's configured layout pinned. Goes
  // through useItemNavigation so an embedding host's itemUrl/openItem
  // overrides apply (the admin default is the /collections/:col/:id shape).
  // Where a row opens. An addendum row (#742, collection nivaro_addendums)
  // opens its PARENT record with the addendum view pinned — the server's url
  // carries both, so it is read back instead of rebuilt.
  const rowTarget = (row: QueueItemRow): ItemLinkTarget => {
    if (row.collection === ADDENDUM_ROW_COLLECTION && row.url) {
      const m = row.url.match(/^\/collections\/([^/?]+)\/([^/?]+)(?:\?(.*))?$/)
      if (m) {
        const query: Record<string, string> = {}
        for (const [k, v] of new URLSearchParams(m[3] ?? '')) query[k] = v
        return {
          collection: decodeURIComponent(m[1]),
          itemId: decodeURIComponent(m[2]),
          layoutSlug: displayConfig?.item_layout ?? null,
          query
        }
      }
    }
    return {
      collection: row.collection,
      itemId: row.item_id,
      layoutSlug: displayConfig?.item_layout ?? null
    }
  }

  // #50 — remember where the queue was so the record's "Back to <queue>"
  // chip (and the browser's Back) returns here with the same filters, page and
  // scroll position. Every way out to a record goes through this (army 11 Q1-4:
  // the side sheet's Open record skipped it, so Back landed on My Items page 1).
  const rememberPlace = (opened?: { collection: string; id: string }) => {
    if (!queue) return
    // The rows in order, for the record's Previous / Next in list (realtime #16).
    if (opened) {
      // A paged table states the whole queue's count and where this page starts, so the record
      // says "3 of 49", never the page size (rt-nav review). Addendum rows are not records the
      // header walks, so a page holding them keeps "N of M shown".
      const paged = view === 'table' && !serverGrouped
      const pure = !items.some((r) => r.collection === ADDENDUM_ROW_COLLECTION)
      noteListOpen({
        list: `queue:${queueId}`,
        label: queue.name,
        rows: items
          .filter((r) => r.collection !== ADDENDUM_ROW_COLLECTION)
          .map((r) => ({ collection: r.collection, id: String(r.item_id) })),
        opened,
        entry: ensureHistoryKey(),
        ...(paged && pure && typeof data?.total === 'number'
          ? { total: data.total, offset: (page - 1) * limit }
          : {})
      })
    }
    writeQueueReturn({
      queue_id: queueId,
      name: queue.name,
      path: `${window.location.pathname}${window.location.search}`,
      at: Date.now(),
      scroll: scrollRef.current?.scrollTop ?? 0,
      state: { scope, page, sort, filters: filterValues, group_by: groupBy, view },
      entry: ensureHistoryKey()
    })
  }
  const openItemPage = (row: QueueItemRow) => {
    rememberPlace({ collection: row.collection, id: String(row.item_id) })
    itemNav.open(rowTarget(row))
  }
  /** "Open record" in a side sheet: the root record keeps the queue's pinned layout. */
  const openFromSheet = (target: { collection: string; itemId: string }) => {
    rememberPlace({ collection: target.collection, id: String(target.itemId) })
    const root = drillStack?.[0]
    const isRoot =
      !!root && root.collection === target.collection && String(root.itemId) === target.itemId
    itemNav.open({
      collection: target.collection,
      itemId: target.itemId,
      layoutSlug: isRoot ? (displayConfig?.item_layout ?? null) : null
    })
  }

  // Row context menu (#43, queues): right-click a table row for its actions.
  const [rowCtxMenu, setRowCtxMenu] = useState<{ x: number; y: number; row: QueueItemRow } | null>(
    null
  )
  useEffect(() => {
    if (!rowCtxMenu) return
    const close = () => setRowCtxMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [rowCtxMenu])

  // Open an item per the queue's row_click mode: 'full' navigates to the
  // (layout-pinned) item page; 'layout' opens the item's layout in a sidebar;
  // 'preview' opens the triage side sheet.
  const openItem = (row: QueueItemRow) => {
    setHighlightedId(rowId(row))
    const mode = displayConfig?.row_click ?? 'preview'
    // An addendum row has no record of its own to preview — it opens the
    // parent record with the addendum in view.
    if (mode === 'full' || row.collection === ADDENDUM_ROW_COLLECTION) {
      openItemPage(row)
      return
    }
    if (mode === 'layout') {
      setDrilldown({
        collection: row.collection,
        itemId: row.item_id,
        rootLayoutSlug: displayConfig?.item_layout ?? null,
        width: displayConfig?.sheet_width,
        title: row.label
      })
      return
    }
    setSheetItem(row)
  }

  // Keep the open sheet's item fresh across refetches (claim/transition update it).
  // biome-ignore lint/correctness/useExhaustiveDependencies: sync only when data changes
  useEffect(() => {
    if (!sheetItem) return
    const fresh = items.find((r) => rowId(r) === rowId(sheetItem))
    if (fresh && fresh !== sheetItem) setSheetItem(fresh)
  }, [items])

  const workNextEligible = (row: QueueItemRow) => !row.claimed_by || row.claimed_by.id === userId

  function startWorkNext(after?: QueueItemRow) {
    const startIdx = after ? visibleRows.findIndex((r) => rowId(r) === rowId(after)) + 1 : 0
    const next = visibleRows.slice(startIdx).find(workNextEligible)
    if (!next) {
      setWorkNext(false)
      setSheetItem(null)
      toast.info('Nothing left to work on — queue clear!')
      return
    }
    setHighlightedId(rowId(next))
    if (claimsEnabled && !next.claimed_by) claimMut.mutate(next)
    // 'full' mode: claim then navigate to the item page (no sheet loop).
    if (displayConfig?.row_click === 'full') {
      openItemPage(next)
      return
    }
    setWorkNext(true)
    setSheetItem(next)
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps intentionally limited to the values that should rebind the listener; rowId/openItem/itemUrlWithLayout are plain functions recreated each render and always current in the closure
  useEffect(() => {
    if (view !== 'table') return
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      // Army 11 N10: the list keys belong to the page or to a focused ROW only — a
      // focused button, link, menu or field keeps its own keys (Enter on "Insights"
      // opened the highlighted record instead). Enter itself is the focused row's
      // (DataTable runs onRowClick for it), never a window-wide shortcut.
      if (!worklistKeyTarget(e.target)) return
      const idx = highlightedId ? visibleRows.findIndex((r) => rowId(r) === highlightedId) : -1
      const focusRow = (row: QueueItemRow) => {
        setHighlightedId(rowId(row))
        // Roving focus: the row the keys moved to takes focus, so Enter / screen
        // readers act on what is highlighted.
        const key = rowId(row)
        const el = [...document.querySelectorAll<HTMLElement>('tr[data-row-key]')].find(
          (tr) => tr.getAttribute('data-row-key') === key
        )
        el?.focus()
      }
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault()
        const next = visibleRows[Math.min(idx + 1, visibleRows.length - 1)]
        if (next) focusRow(next)
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const prev = visibleRows[Math.max(idx - 1, 0)]
        if (prev) focusRow(prev)
      } else if (e.key === 'c' && idx >= 0 && claimsEnabled) {
        e.preventDefault()
        const row = visibleRows[idx]
        row.claimed_by?.id === userId ? releaseMut.mutate(row) : claimMut.mutate(row)
      } else if (e.key === 'o' && idx >= 0) {
        e.preventDefault()
        openItemPage(visibleRows[idx])
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [view, visibleRows, highlightedId, sheetItem, userId, claimMut, releaseMut, claimsEnabled])

  // ── Saved views ──
  const { data: views } = useQuery<{ data: QueueView[] }>({
    queryKey: ['queue-views', queueId],
    queryFn: () => client.request(get(`/queues/${queueId}/views`)),
    enabled: !!queueId
  })
  const [activeViewId, setActiveViewId] = useState<number | null>(null)
  const [saveOpen, setSaveOpen] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveShared, setSaveShared] = useState(false)
  const [saveAsDefault, setSaveAsDefault] = useState(false)

  function applyView(v: QueueView) {
    const s = v.state ?? {}
    // The queue default is layout only (CBV parity): its stored filters and scope tab
    // never land on anyone — the queue's own default scope and the person's seeded
    // filters do. A named view still brings its filters.
    if (v.is_default) {
      setScope(queue?.display_config?.default_scope ?? 'all')
      setFilterValues({ ...seededFiltersRef.current })
    } else {
      setScope(s.scope ?? 'all')
      setFilterValues({ ...seededFiltersRef.current, ...(s.filters ?? {}) })
    }
    setSort(s.sort ?? '')
    setGroupBy(s.group_by ?? null)
    // Full snapshot: a view without saved columns resets to the queue default.
    setVisibleColumns(s.columns ?? null)
    setColumnPins(s.pins ?? null)
    // The view's totals, under the person's own choices (which a view never replaces).
    setViewTotals(
      Object.fromEntries(
        Object.entries(s.totals ?? {}).filter(
          ([k, fn]) => queueTotalsEligibleKey(k) && isTotalFn(fn)
        )
      ) as Record<string, TotalFn>
    )
    if (s.view) setView(allowedViews.includes(s.view) ? s.view : allowedViews[0])
    setPage(1)
    setActiveViewId(v.id)
  }

  // Revert to the base everyone-default: the queue-wide default view when one
  // exists, else the queue's display_config baseline (CBV 'Default' parity).
  function resetToDefault() {
    const queueDefault = views?.data.find((v) => v.is_default)
    if (queueDefault) {
      applyView(queueDefault)
      return
    }
    setScope(queue?.display_config?.default_scope ?? 'all')
    setFilterValues({ ...seededFiltersRef.current })
    setSort('')
    setGroupBy(null)
    setVisibleColumns(null)
    setColumnPins(null)
    setViewTotals({})
    if (queue?.display_config?.default_view) setView(queue.display_config.default_view)
    setPage(1)
    setActiveViewId(null)
  }

  // Load gate: wait for display_config AND the viewer's prefs + saved views, then
  // apply the viewer's default saved view (if set and still present), else the
  // queue's general default scope/view. Firing once with the right state avoids a
  // flash + a double items fetch. Placed here so `views`/`applyView` are in scope.
  // biome-ignore lint/correctness/useExhaustiveDependencies: applyView reads state once at ready-time; deps intentionally minimal
  useEffect(() => {
    if (displayReady || !queue?.display_config) return
    if (columnPrefs === undefined || views === undefined) return
    const defId = columnPrefs.data.default_view_id
    const defView = defId != null ? views.data.find((v) => v.id === defId) : undefined
    const queueDefault = views.data.find((v) => v.is_default)
    if (defView) {
      applyView(defView)
    } else if (queueDefault) {
      // Queue-wide default (CBV is_default parity) — the base every viewer
      // gets until they pick their own default.
      applyView(queueDefault)
    } else {
      setView(queue.display_config.default_view)
      setScope(queue.display_config.default_scope)
    }
    setDisplayReady(true)
  }, [queue, columnPrefs, views, displayReady])

  // #50 — coming back from a record via its "Back to <queue>" chip: re-apply
  // the stashed filters / page / sort AFTER the default view landed, then
  // scroll to where the person was once the rows are back. Army 10: the browser's
  // Back to the entry the record was opened from, and a record's back arrow
  // (a "return to the list" navigation), restore it the same way.
  const scrollRef = useRef<HTMLDivElement>(null)
  const pendingScrollRef = useRef<number | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot when the view is ready; the drill stack is read as it is then
  useEffect(() => {
    if (!displayReady) return
    const stash = readQueueReturn()
    if (!stash || !queueReturnApplies(stash, queueId, historyKey(), arrivedByListReturn())) return
    writeQueueReturn({ ...stash, restore: false })
    const s = stash.state ?? {}
    if (s.scope) setScope(s.scope as Scope)
    if (s.filters) setFilterValues({ ...seededFiltersRef.current, ...s.filters })
    if (s.sort != null) setSort(s.sort)
    setGroupBy(s.group_by ?? null)
    if (s.view) setView(s.view as 'table' | 'kanban' | 'workload')
    if (s.page) setPage(s.page)
    pendingScrollRef.current = stash.scroll ?? 0
    // The row the person comes back to (opened, or walked to with Next) is the keyboard row
    // again and gets a brief quiet mark once the rows are on screen (realtime #16).
    const back = returnRowFor(`queue:${queueId}`)
    if (back) {
      const key = `${back.collection}:${back.id}`
      setHighlightedId(key)
      returnMarkRef.current = key
    }
    // Back from a record opened out of a side sheet lands on the sheet's history
    // entry: the list comes back as it was, the sheet does not (army 11 Q1-4).
    if (drillStack && drillStack.length > 0) drill.back(drillStack.length)
  }, [displayReady, queueId])
  // Once the restored view (scope, filters, page) is on screen — one render after the view is
  // ready, so the stash restore above has landed — decide what the return re-reads.
  const queueReturnDoneRef = useRef(false)
  const [queueReturnTick, setQueueReturnTick] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot once the restored page is on screen
  useEffect(() => {
    if (queueReturnDoneRef.current || !displayReady || !awayCollectionsKey) return
    if (queueReturnTick === 0) {
      setQueueReturnTick(1)
      return
    }
    if (!data || isPlaceholderData) return
    queueReturnDoneRef.current = true
    const log = queueAwayRef.current
    const fromCache = !!log && dataUpdatedAt > 0 && dataUpdatedAt <= log.leftAt
    const plan = fromCache ? planListReturn(log) : 'fresh'
    if (plan === 'replay' && log && livePause.paused) {
      // A paused queue (#11) holds what changed while away too; Resume applies it.
      livePauseGate(log.events.filter((e) => !e.own) as BurstEvent[], () => {})
    } else if (plan === 'replay' || plan === 'refetch') {
      livePendingRef.current = (log?.events ?? [])
        .filter((e) => !e.own)
        .map((e) => ({ key: `${e.collection}:${String(e.item)}`, by: null }))
      liveRefetchRef.current = true
      void qc
        .invalidateQueries({
          queryKey: serverGrouped ? ['queue-items', queueId] : ['queue-items', queueId, scope]
        })
        .finally(() => {
          liveRefetchRef.current = false
        })
    }
    setHoldQueueCache(false)
    const key = returnMarkRef.current
    returnMarkRef.current = null
    if (key) setTimeout(() => markReturnRow(rowChanges.rootRef.current, key), 260)
  }, [data, isPlaceholderData, displayReady, awayCollectionsKey, queueReturnTick])
  // army 5 b16-N3 — a dashboard link carries ?scope=all|mine so "Your
  // worklists" opens the scope the number was counted in (not an empty My
  // Items). Applied once after the default view landed, then dropped like
  // ?owner= so a reload or a saved view starts clean.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on ready
  useEffect(() => {
    if (!displayReady || typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const wanted = params.get('scope')
    // army 6 L76 — a dashboard per-state row also carries ?state=<key>, so
    // "Level 5 Approval 139" opens on those 139 rows. One-shot like ?scope=.
    const wantedState = params.get('state')?.trim() || null
    const scopeOk = wanted === 'all' || wanted === 'mine'
    if (!scopeOk && !wantedState) return
    params.delete('scope')
    params.delete('state')
    const qs = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`
    )
    if (scopeOk) setScope(wanted)
    if (wantedState) setFilterValues((prev) => ({ ...prev, state: [wantedState] }))
    setPage(1)
  }, [displayReady])
  // #638 — a link from someone's profile (Working on → Open in queue) arrives
  // as ?owner=<user id>: show every record in the queue that person owns.
  // Applied once after the default view landed, then dropped from the URL so
  // a reload or a saved view starts clean.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on ready
  useEffect(() => {
    if (!displayReady || typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const owner = params.get('owner')
    if (!owner) return
    params.delete('owner')
    const qs = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`
    )
    setScope('all')
    setFilterValues((prev) => ({ ...prev, owners: [owner] }))
    setActiveViewId(null)
    setPage(1)
  }, [displayReady])
  const sharedViewIdRef = useRef<number | null>(null)
  // #3233 — a shared queue link (`?lv=`): the view exactly as the sender saw it,
  // applied once over the default view. Settings only — the reader's own access applies.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one-shot on ready
  useEffect(() => {
    if (!displayReady) return
    const shared = sanitizeQueueLinkState(readListLinkFromLocation(`queue:${queueId}`))
    if (!shared) return
    dropListLinkParam()
    applyView({
      id: -1,
      name: '',
      user: '',
      is_shared: false,
      // Saved views type filters loosely as strings; multi-selects ride as arrays there too.
      state: shared as QueueView['state']
    })
    setActiveViewId(null)
    if (shared.page) setPage(shared.page)
    if (shared.view_id) sharedViewIdRef.current = shared.view_id
  }, [displayReady])
  // #21 — the saved view the link was on: its pill shows active again once the views are in,
  // only when this reader has that view. Re-run on displayReady: the link is read there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: displayReady sets the ref read here
  useEffect(() => {
    const want = sharedViewIdRef.current
    if (want == null || !views?.data) return
    sharedViewIdRef.current = null
    if (views.data.some((v) => v.id === want)) setActiveViewId(want)
  }, [views, displayReady])
  /** What "Copy link" puts in the URL — the worklist as on screen. */
  // Send my view: the tab and how many filters — the sender's settings, never row values.
  const queueViewSummary = (): string | null => {
    const parts: string[] = []
    const tab = SCOPE_TABS.find((t) => t.value === scope)?.label
    if (tab) parts.push(tab)
    const n = Object.values(filterValues).filter((v) =>
      Array.isArray(v) ? v.length > 0 : v !== '' && v != null
    ).length
    if (n > 0) parts.push(`${n} filter${n === 1 ? '' : 's'}`)
    return parts.length ? parts.join(', ') : null
  }
  const listLinkState = (): QueueLinkState => ({
    scope,
    filters: filterValues,
    sort,
    group_by: groupBy,
    view,
    columns: visibleColumns,
    pins: columnPins,
    ...(totalCols.length ? { totals: totalsOnScreen() } : {}),
    ...(page > 1 ? { page } : {}),
    ...(activeViewId != null && activeViewId > 0 ? { view_id: activeViewId } : {})
  })
  useEffect(() => {
    if (pendingScrollRef.current == null || items.length === 0 || !scrollRef.current) return
    scrollRef.current.scrollTop = pendingScrollRef.current
    pendingScrollRef.current = null
  }, [items])

  const { isAdmin } = useItemEditAuth()
  // Admins see which rows are left out of every relation picker (quiet eye-off mark).
  const pickerRowsKey = items.map((r) => `${r.collection}|${r.item_id}`).join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the rows' ids, not the array
  const pickerRows = useMemo(
    () => items.map((r) => ({ collection: r.collection, id: r.item_id })),
    [pickerRowsKey]
  )
  const isPickerExcluded = usePickerExcludedRows(pickerRows, isAdmin)
  const rowHighlight = (row: QueueItemRow) =>
    highlightedId === rowId(row)
      ? // Pinned sticky cells use bg-inherit — the highlight must be
        // OPAQUE (nvr-cyan/5-over-white equivalents) or horizontally
        // scrolled content bleeds through the pinned columns. Same
        // pair DataTable uses for selected rows when pins are active.
        'bg-[#f2fdff] dark:bg-[#20303a]'
      : row.at_risk
        ? rowHighlightClass(row.at_risk_color ?? 'red')
        : undefined
  const canManageQueueDefault = isAdmin || (queue?.owner != null && queue.owner === userId)
  const setQueueDefaultMut = useMutation({
    mutationFn: ({ viewId, on }: { viewId: number; on: boolean }) =>
      client.request(patch(`/queues/views/${viewId}`, { is_default: on })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['queue-views', queueId] })
      toast.success('Queue default view updated')
    },
    onError: () => toast.error('Could not update the queue default view')
  })

  const saveViewMut = useMutation({
    mutationFn: () =>
      client.request<{ data: { id: number } }>(
        post(`/queues/${queueId}/views`, {
          name: saveName.trim(),
          is_shared: canManageQueueDefault && (saveShared || saveAsDefault),
          is_default: saveAsDefault,
          state: {
            scope,
            filters: filterValues,
            sort,
            group_by: groupBy,
            view,
            columns: visibleColumns,
            pins: columnPins,
            totals: totalsOnScreen()
          }
        })
      ),
    onSuccess: (res) => {
      afterViewSaved(totalsOnScreen())
      setSaveOpen(false)
      setSaveName('')
      setSaveShared(false)
      setSaveAsDefault(false)
      setActiveViewId(res.data.id)
      qc.invalidateQueries({ queryKey: ['queue-views', queueId] })
      toast.success('View saved')
    },
    onError: () => toast.error('Failed to save view')
  })

  // Overwrite an existing saved view with the current scope/filters/sort/etc.
  const [viewJustSaved, setViewJustSaved] = useState<number | null>(null)
  const updateViewMut = useMutation({
    mutationFn: (v: QueueView) =>
      client.request(
        patch(`/queues/views/${v.id}`, {
          state: {
            // The queue default stores layout only (the server drops these too).
            ...(v.is_default ? {} : { scope, filters: filterValues }),
            sort,
            group_by: groupBy,
            view,
            columns: visibleColumns,
            pins: columnPins,
            totals: totalsOnScreen()
          }
        })
      ),
    onSuccess: (_r, v) => {
      if (v.id === activeViewId) afterViewSaved(totalsOnScreen())
      qc.invalidateQueries({ queryKey: ['queue-views', queueId] })
      setViewJustSaved(v.id)
      setTimeout(() => setViewJustSaved((cur) => (cur === v.id ? null : cur)), 2000)
      toast.success(
        v.is_default
          ? `Saved "${v.name}" with the current columns, sort and totals. Filters stay each person's own.`
          : `Saved "${v.name}" with the current filters, scope and sort`
      )
    },
    onError: () => toast.error('Failed to update view')
  })

  // Deleting a saved view asks once, inline (it went on one click — army 4).
  const [confirmDeleteViewId, setConfirmDeleteViewId] = useState<number | null>(null)
  useEffect(() => {
    if (confirmDeleteViewId == null) return
    const t = setTimeout(() => setConfirmDeleteViewId(null), 5000)
    return () => clearTimeout(t)
  }, [confirmDeleteViewId])
  const deleteViewMut = useMutation({
    mutationFn: (viewId: number) => client.request(del(`/queues/views/${viewId}`)),
    onSuccess: (_res, viewId) => {
      setConfirmDeleteViewId(null)
      qc.invalidateQueries({ queryKey: ['queue-views', queueId] })
      setActiveViewId(null)
      if (defaultViewId === viewId) setDefaultViewId(null)
    },
    onError: () => toast.error('Failed to delete view')
  })

  // Set (or clear, viewId=null) the viewer's default saved view for this queue.
  const setDefaultViewMut = useMutation({
    mutationFn: (viewId: number | null) =>
      client.request(put(`/queues/${queueId}/default-view`, { view_id: viewId })),
    onMutate: (viewId) => setDefaultViewId(viewId),
    onSuccess: (_res, viewId) => {
      qc.invalidateQueries({ queryKey: ['queue-column-prefs', queueId] })
      toast.success(
        viewId === null ? 'Reverted to the general default' : 'Set as your default view'
      )
    },
    onError: () => {
      qc.invalidateQueries({ queryKey: ['queue-column-prefs', queueId] })
      toast.error('Failed to update default view')
    }
  })

  // ── Bulk actions ── (selectedIds / bulkMode are declared above, beside presenceRows)
  const toggleBulkMode = () => {
    if (bulkMode) setSelectedIds([])
    setBulkMode(!bulkMode)
  }
  // Checkboxes live in the table view only: leaving it leaves bulk mode.
  useEffect(() => {
    if (view !== 'table' && bulkMode) {
      setBulkMode(false)
      setSelectedIds([])
    }
  }, [view, bulkMode])
  useBulkProgressFeed()
  selectedCountRef.current = selectedIds.length
  const [bulkBusy, setBulkBusy] = useState(false)

  async function runBulk(label: string, fn: (row: QueueItemRow) => Promise<unknown>) {
    const rows = items.filter((r) => selectedIds.includes(rowId(r)))
    setBulkBusy(true)
    transitionNote.beginBatch()
    const results = await Promise.allSettled(rows.map(fn))
    transitionNote.endBatch()
    const ok = results.filter((r) => r.status === 'fulfilled').length
    const fail = results.length - ok
    setBulkBusy(false)
    setSelectedIds([])
    qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
    if (fail) toast.warning(`${label}: ${ok} succeeded, ${fail} failed`)
    else toast.success(`${label}: ${ok} succeeded`)
  }

  const formatConfigFor = (path: string): ColumnFormatConfig | null => {
    for (const src of queue?.sources ?? []) {
      const cfg = src.column_formats?.[path]
      if (cfg) return cfg
    }
    return null
  }

  // ── The selection, watched while it is held (rt8 items 5–7, lib/selection-watch.ts) ──────
  // Row keys are already `collection:item` (rowId), the selection-watch key shape.
  const selectionKeys = bulkMode ? selectedIds : NO_KEYS
  const selPicks = useSelectionPicks(selectionKeys)
  const selCollections = useMemo(
    () => [...new Set(selectionKeys.map((k) => splitSelKey(k).collection))],
    [selectionKeys]
  )
  const selMarks = useSelectionLiveMarks(selCollections, selPicks.picks)
  // A bulk action was chosen: check every selected row, not only the ones a live event marked
  // (live updates Off sends no marks) — the collection list does the same when a form opens.
  // Held until the selection empties.
  const [selCheckAll, setSelCheckAll] = useState(false)
  if (selCheckAll && selectionKeys.length === 0) setSelCheckAll(false)
  const selCheckKeys = useMemo(
    () => (selCheckAll ? selectionKeys : selectionKeys.filter((k) => selMarks.marked.has(k))),
    [selCheckAll, selectionKeys, selMarks.marked]
  )
  const selChanges = useSelectionChanges(selCheckKeys, selPicks.picks)
  const selChangedRows = selChanges.rows.filter((r) => selPicks.picks.has(r.key))
  const selLocks = useRowLocksByCollection(
    selectionKeys.map((k) => {
      const { collection, id } = splitSelKey(k)
      return { collection, id }
    }),
    lockTick
  )
  const selOpen: OpenInput[] = selectionKeys
    .map((key) => {
      const { collection, id } = splitSelKey(key)
      const v = rowViewers[rowPresenceKey(collection, id)]
      const lock = selLocks.get(key)
      return {
        key,
        viewerIds: v?.ids ?? [],
        viewerCount: v?.count ?? 0,
        lockName: lock && !lock.is_mine ? (lock.locked_by_name ?? 'someone') : null
      }
    })
    .filter((o) => o.viewerCount > 0 || !!o.lockName)
  const selRows = useSelectedRowMemory(
    items as unknown as Array<Record<string, unknown>>,
    (r) => `${r.collection}:${r.item_id}`,
    selectionKeys
  )
  // The sums: the stored columns the totals row sums.
  const selSumCols = totalCols.filter(
    (k) =>
      columnAggs[k] === 'sum' && totalsSupportOf(k)?.kind === 'server' && k.startsWith('extra.')
  )
  const selSums = selectionSums(
    selRows,
    selSumCols,
    (r, k) => (r.extra as Record<string, unknown> | undefined)?.[k.slice('extra.'.length)]
  )

  const groupKeyLabel = (key: string): string => {
    if (groupBy === 'state') return key === 'No state' ? key : stateLabel(key)
    if (groupBy === 'collection') return collectionLabel(key)
    if (groupBy?.startsWith('extra.') && key !== '—') {
      const path = groupBy.slice('extra.'.length)
      const fmt = formatConfigFor(path)
      if (fmt) return formatMultiValue(key, fmt)
      return extraValueText(
        (queue?.extra_field_meta ?? []).find((m) => m.path === path),
        key
      )
    }
    return key
  }

  // Grouped table (round 9 #16): counts follow the data; a row whose group changed glides
  // there, or — while the pointer or focus rests in the table — holds and says where it goes.
  const steadyGroups = useSteadyGroups(
    (groups ?? []).map((g) => ({ ...g, rows: collapsedGroups.has(g.key) ? [] : g.rows })),
    rowId,
    rowChanges.rootRef,
    {
      enabled: view === 'table' && !!groupBy,
      resetKey: JSON.stringify([
        queueId,
        scope,
        sort,
        debouncedFilterValues,
        groupBy,
        [...collapsedGroups],
        groupPages
      ])
    }
  )
  useRowGlide(
    rowChanges.rootRef,
    steadyGroups.groups
      .map((g) => `\u00a7${g.key}\u0002${g.rows.map(rowId).join('\u0001')}`)
      .join('\u0003'),
    {
      enabled: view === 'table' && !!groupBy,
      resetKey: JSON.stringify([queueId, scope, sort, debouncedFilterValues, groupBy])
    }
  )
  const rowGone = (k: string) => steadyItems.isGone(k) || steadyGroups.isGone(k)
  const rowMovingTo = (k: string) => {
    const to = steadyGroups.movingTo(k)
    return to == null ? null : groupKeyLabel(to)
  }
  const steadyRowsOf = new Map(steadyGroups.groups.map((sg) => [sg.key, sg.rows]))
  const shownGroups: DisplayGroup[] | null = groups
    ? steadyGroups.groups.map(
        (sg) => sg.group ?? { key: sg.key, rows: [], breached: 0, atRisk: 0, count: 0, sums: {} }
      )
    : null
  const rowGroups = shownGroups?.map((g) => ({
    key: g.key,
    rows: steadyRowsOf.get(g.key) ?? [],
    header: (
      <>
        <span>{groupKeyLabel(g.key)}</span>
        <span className='font-normal text-slate-400'>({formatNumber(g.count)})</span>
        {Object.entries(g.sums).map(([path, total]) => {
          const fmt = formatConfigFor(path)
          return (
            <span
              key={path}
              className='font-normal tabular-nums text-slate-500 dark:text-slate-400'
              data-queue-group-sum={path}
            >
              {aliasFor(`extra.${path}`, formatColumnHeader(path))}:{' '}
              {fmt ? formatMultiValue(String(total), fmt) : formatNumber(total)}
            </span>
          )
        })}
        {serverGroups && !collapsedGroups.has(g.key) && groupLoading.has(g.key) && (
          <span className='font-normal text-slate-400'>loading…</span>
        )}
        {serverGroups &&
          !collapsedGroups.has(g.key) &&
          g.rows.length > 0 &&
          g.rows.length < g.count && (
            <button
              type='button'
              data-queue-group-more={g.key}
              onClick={(e) => {
                e.stopPropagation()
                setGroupPages((prev) => ({ ...prev, [g.key]: (prev[g.key] ?? 1) + 1 }))
              }}
              className='rounded px-1.5 py-0.5 text-[11px] font-medium text-nvr-navy hover:bg-nvr-cyan/10 dark:text-nvr-cyan'
            >
              Showing {formatNumber(g.rows.length)} of {formatNumber(g.count)} · Show more
            </button>
          )}
        {g.breached > 0 && (
          <span className='rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-600 dark:bg-red-500/10 dark:text-red-400'>
            {g.breached} breached
          </span>
        )}
        {g.atRisk > 0 && (
          <span className='rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:bg-amber-500/10 dark:text-amber-400'>
            {g.atRisk} at risk
          </span>
        )}
      </>
    )
  }))

  // Single-collection queues waste a column repeating the same badge on every
  // row — only offer/show Collection when the queue actually mixes collections.
  const multiCollection = (data?.available_values.collection?.length ?? 0) > 1
  const anyUnseen =
    items.some((r) => !!r.unseen) ||
    rowLocks.size > 0 ||
    items.some((r) => rowChanges.isNew(rowId(r)))

  const baseColumns: Column<QueueItemRow>[] = [
    ...(multiCollection
      ? [
          {
            key: 'collection',
            header: aliasFor('collection', 'Collection'),
            sortable: true,
            render: (row) => <Badge variant='outline'>{collectionLabel(row.collection)}</Badge>
          } satisfies Column<QueueItemRow>
        ]
      : []),
    {
      key: 'label',
      header: aliasFor('label', 'Item'),
      sortable: true,
      // Room in the left padding for the hanging unseen mark (#643).
      className: anyUnseen ? 'pl-[30px]' : undefined,
      headerClassName: anyUnseen ? 'pl-[30px]' : undefined,
      render: (row) => (
        // Underlined because clicking opens the item. The row is clickable as
        // a whole, but nothing on it said so — an underline is the one
        // convention people already read as "this goes somewhere".
        <span className='flex items-center gap-1.5'>
          {/* #643 — someone else changed this since you last opened it. The
            mark hangs in the column's widened left padding, so item names
            stay aligned with each other and with the header. */}
          {rowLocks.get(rowId(row)) ||
          rowChanges.isNew(rowId(row)) ||
          rowGone(rowId(row)) ||
          rowMovingTo(rowId(row)) != null ? (
            <LiveRowMark
              lock={rowLocks.get(rowId(row))}
              isNew={rowChanges.isNew(rowId(row))}
              gone={rowGone(rowId(row))}
              movingTo={rowMovingTo(rowId(row))}
              dataAttr='data-queue-live-mark'
              hang
            />
          ) : (
            <UnseenDot
              change={row.unseen}
              dataAttr='data-queue-unseen'
              hang
              collection={row.collection === ADDENDUM_ROW_COLLECTION ? undefined : row.collection}
              itemId={row.item_id}
              onOpen={() => openItem(row)}
              onSeen={() => void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })}
            />
          )}
          <span
            className='block max-w-[160px] truncate font-medium underline decoration-slate-300 decoration-dotted underline-offset-2 group-hover/row:decoration-nvr-cyan dark:decoration-slate-600'
            title={row.label}
          >
            {row.label}
          </span>
          {/* rt9 review: a held row in a grouped queue says where it goes, in words. */}
          {rowMovingTo(rowId(row)) != null && (
            <MovingRowChip to={rowMovingTo(rowId(row)) as string} />
          )}
          {(row.labels ?? []).slice(0, 3).map((l) => (
            <span
              key={l}
              className='shrink-0 rounded-full bg-violet-100 px-1.5 py-px text-[9.5px] font-medium text-violet-700 dark:bg-violet-500/15 dark:text-violet-300'
              data-tip={`Triage label: ${l}`}
            >
              {l}
            </span>
          ))}
          <RowPresence
            viewers={rowViewers[rowPresenceKey(row.collection, row.item_id)]}
            dataAttr='data-queue-presence'
          />
        </span>
      )
    },
    {
      key: 'state',
      header: aliasFor('state', 'State'),
      sortable: true,
      render: (row) =>
        row.state ? (
          <span
            // The state's own colour as ink in dark; darkened to 4.5:1 on the light tint
            // (amber read 2.2:1 — army 9 b08 N-R9-8).
            className={cn(
              'inline-block max-w-[190px] truncate whitespace-nowrap rounded px-1.5 py-0.5 align-middle text-[11px] font-medium',
              row.state_color &&
                'text-[color:var(--nvr-state-ink)] dark:text-[color:var(--nvr-state-ink-dark)]'
            )}
            style={
              row.state_color
                ? ({
                    backgroundColor: `${row.state_color}1a`,
                    '--nvr-state-ink': deepenForLightSurface(row.state_color),
                    '--nvr-state-ink-dark': row.state_color
                  } as React.CSSProperties)
                : undefined
            }
            title={
              row.via_addendum
                ? `Addendum "${row.via_addendum.title ?? ''}" — ${stateLabel(row.state)}`
                : stateLabel(row.state)
            }
          >
            {stateLabel(row.state)}
            {row.via_addendum && (
              <span className='ml-1 rounded-sm bg-amber-500/15 px-1 text-[9px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-300'>
                Addendum
              </span>
            )}
          </span>
        ) : (
          <span className='text-slate-300'>—</span>
        )
    },
    {
      key: 'owners',
      header: aliasFor('owners', 'Owners'),
      sortable: true,
      render: (row) => <OwnerAvatars owners={row.owners} />
    },
    {
      key: 'aging_hours',
      header: aliasFor('aging_hours', 'Aging'),
      sortable: true,
      render: (row) => formatAging(row.aging_hours)
    },
    {
      // rt8 — the step and how long it has been there, ticking on the page clock; sorts on
      // the server as Aging. Off unless the viewer adds it.
      key: QUEUE_IN_STEP_COLUMN,
      header: aliasFor(QUEUE_IN_STEP_COLUMN, 'In step'),
      sortable: true,
      // A bounded box: the table sizes columns to their content, so without a max width the
      // step name ran on under the pinned State column instead of ending in "…".
      render: (row) => (
        <div className='min-w-0 max-w-[240px]'>
          <InStepCell
            stepLabel={row.state ? stateLabel(row.state) : null}
            enteredAt={row.state_entered_at}
          />
        </div>
      )
    },
    {
      // When the record entered its current state — the same moment Aging
      // counts from (the pipeline history, not the legacy column).
      key: 'state_entered',
      header: aliasFor('state_entered', 'Last State Change'),
      sortable: true,
      render: (row) =>
        row.state_entered_at ? (
          formatDateTime(row.state_entered_at)
        ) : (
          <span className='text-slate-300 dark:text-slate-600'>—</span>
        )
    },
    {
      key: 'sla_status',
      header: aliasFor('sla_status', 'SLA'),
      sortable: true,
      render: (row) => (
        <SlaPill status={row.sla_status} warningAt={row.sla_warning_at} dueAt={row.sla_due_at} />
      )
    },
    {
      key: 'at_risk',
      header: aliasFor('at_risk', 'Risk'),
      sortable: true,
      render: (row) =>
        row.at_risk ? (
          <span className={rowHighlightTextClass(row.at_risk_color ?? 'red')}>
            ⚑ {row.at_risk_rule?.name ?? 'At risk'}
          </span>
        ) : row.predicted_risk ? (
          <span className='text-amber-500' title={row.predicted_note ?? undefined}>
            ⚑ Predicted
          </span>
        ) : null
    },
    ...(addendumsEnabled
      ? [
          {
            key: 'addendums',
            header: aliasFor('addendums', 'Addendums'),
            sortable: false,
            render: (row: QueueItemRow) => <QueueAddendumPill summary={row.addendums} />
          } satisfies Column<QueueItemRow>
        ]
      : []),
    ...(fulfilmentEnabled
      ? [
          {
            key: 'fulfilment',
            header: aliasFor('fulfilment', 'Shipped'),
            sortable: true,
            render: (row: QueueItemRow) => (
              <FulfilmentPill
                collection={row.collection}
                itemId={row.item_id}
                figures={row.fulfilment ?? null}
              />
            )
          } satisfies Column<QueueItemRow>
        ]
      : []),
    ...(integrationsEnabled
      ? [
          {
            key: 'integrations',
            header: aliasFor('integrations', 'Integrations'),
            sortable: false,
            render: (row: QueueItemRow) => (
              <IntegrationDots rows={integrationsSummary[`${row.collection}:${row.item_id}`]} />
            )
          } satisfies Column<QueueItemRow>
        ]
      : []),
    ...(tasksColumnEnabled
      ? [
          {
            key: 'tasks',
            header: aliasFor('tasks', 'Tasks'),
            sortable: false,
            render: (row: QueueItemRow) => {
              const tc = taskCounts[`${row.collection}:${row.item_id}`]
              if (!tc || tc.open === 0) return <span className='text-[11px] text-slate-400'>—</span>
              return (
                <span
                  data-queue-task-count={tc.open}
                  className={
                    tc.overdue > 0
                      ? 'rounded-full bg-red-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-red-600 dark:text-red-400'
                      : 'rounded-full bg-slate-500/10 px-1.5 py-0.5 text-[10.5px] font-semibold tabular-nums text-slate-600 dark:text-slate-300'
                  }
                >
                  {tc.open}
                  {tc.overdue > 0 ? ` · ${tc.overdue} overdue` : ''}
                </span>
              )
            }
          } satisfies Column<QueueItemRow>
        ]
      : []),
    ...(sendBacksEnabled
      ? [
          {
            key: 'send_backs',
            header: aliasFor('send_backs', 'Sent back'),
            sortable: true,
            render: (row: QueueItemRow) => <SendBackPill summary={row.send_backs} />
          } satisfies Column<QueueItemRow>
        ]
      : [])
  ]

  const claimColumn: Column<QueueItemRow> = {
    key: 'claim',
    header: '',
    render: (row) =>
      row.claimed_by ? (
        <button
          type='button'
          onClick={(e) => {
            e.stopPropagation()
            releaseMut.mutate(row)
          }}
          className='text-[11px] text-slate-400 underline hover:text-slate-600'
        >
          Release
        </button>
      ) : (
        <button
          type='button'
          onClick={(e) => {
            e.stopPropagation()
            claimMut.mutate(row)
          }}
          className='text-[11px] font-medium text-nvr-navy underline dark:text-nvr-cyan'
        >
          Claim
        </button>
      )
  }

  const extraFieldKeys = queue?.available_extra_fields ?? []

  // Drill-down target: clicking a relation extra-field value opens a detail
  // sheet for the related record. Config is per source column (enabled +
  // pinned detail layout); relation paths default to enabled.
  // The drill stack lives in the host's overlay history when one is provided,
  // so the browser's Back button steps down a level instead of abandoning the
  // worklist behind the sheet. Without a host adapter this is plain state and
  // behaves exactly as it did.
  const drill = useOverlayState<DrillEntry[]>('drill.queue')
  const drillStack = drill.value
  const setDrilldown = (entry: DrillEntry) => drill.push([entry])

  // Army 11 Q1-4: the worklist's state rides on the address (`?lv=`, replaced — never
  // pushed), so Back from a record, a reload and a copied address bar all come back
  // to the same scope / filters / sort / page. The state the view first settled on
  // (the person's default) keeps a clean address. Re-written after a side sheet opens
  // (that push carries the router's own, older address).
  const urlBaselineRef = useRef<{ queue: string; enc: string } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: listLinkState reads exactly these values
  useEffect(() => {
    if (!displayReady || !queueId) return
    const key = `queue:${queueId}`
    const state = listLinkState() as Record<string, unknown>
    const enc = encodeListLink(key, state)
    if (urlBaselineRef.current?.queue !== queueId) {
      urlBaselineRef.current = { queue: queueId, enc }
      return
    }
    replaceListLinkParam(key, enc === urlBaselineRef.current.enc ? null : state)
  }, [
    displayReady,
    queueId,
    scope,
    filterValues,
    sort,
    groupBy,
    view,
    visibleColumns,
    columnPins,
    page,
    activeViewId,
    drillStack
  ])
  // …and the crumb / back link that returns here names what it showed:
  // "Back to Pending approvals · My Items · page 3" (nav-trail setTrailDetail).
  const activeViewName = views?.data?.find((v) => v.id === activeViewId)?.name ?? null
  const trailDetail = listTrailDetail({
    view:
      activeViewName ??
      (scope !== 'all' ? (SCOPE_TABS.find((t) => t.value === scope)?.label ?? null) : null),
    filters: Object.values(filterValues).filter((v) =>
      Array.isArray(v) ? v.length > 0 : String(v ?? '').trim() !== ''
    ).length,
    page
  })
  useEffect(() => {
    if (displayReady && queueId) setTrailDetail(trailDetail)
  }, [displayReady, queueId, trailDetail])

  const drilldownConfigFor = (
    path: string
  ): { enabled: boolean; layout_id: number | null; width: number | string | null } => {
    for (const src of queue?.sources ?? []) {
      const cfg = src.drilldown?.[path]
      if (cfg)
        return {
          enabled: cfg.enabled !== false,
          layout_id: cfg.layout_id ?? null,
          width: cfg.width ?? null
        }
    }
    return { enabled: true, layout_id: null, width: null }
  }

  const mergedColumnFormats = useMemo(() => {
    const out: Record<string, ColumnFormatConfig> = {}
    for (const src of queue?.sources ?? []) {
      for (const [path, cfg] of Object.entries(src.column_formats ?? {})) {
        if (!(path in out)) out[path] = cfg
      }
    }
    return out
  }, [queue?.sources])

  // Compact cell text: emails show the local part, unformatted ISO datetimes
  // render as short dates — the full value always lives in the hover title.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:/
  function compactCell(display: string): { text: string; title: string } {
    if (EMAIL_RE.test(display)) return { text: display.split('@')[0], title: display }
    if (ISO_DATETIME_RE.test(display)) {
      const d = new Date(display)
      if (!Number.isNaN(d.getTime())) {
        return {
          // The one read-only date style (army 11), the full stamp on hover.
          text: formatDate(d),
          title: formatDateTime(d)
        }
      }
    }
    return { text: display, title: display }
  }

  // ── #3224 Edit in the list (display_config.inline_edit; off by default) ───
  // Plain extra fields of the row's own collection only (no dotted paths); the
  // commit is the record form's PATCH, so the server judges every rule.
  const inlineCfg = normalizeInlineEdit(displayConfig?.inline_edit)
  const inlineCollections = inlineCfg.enabled
    ? [
        ...new Set(
          (queue?.sources ?? [])
            .filter((sr) => sr.type === 'collection' && sr.collection)
            .map((sr) => sr.collection as string)
        )
      ]
    : []
  // Same key + cached shape as the collection browser's metadata read.
  const inlineMetaQueries = useQueries({
    queries: inlineCollections.map((c) => ({
      queryKey: ['cbv-collection-meta', c],
      queryFn: () =>
        client
          .request<{
            data: { fields?: InlineFieldMeta[]; relations?: InlineRelationMeta[] }
          }>(get(`/collections/${c}`))
          .then((r) => r.data),
      staleTime: 10 * 60_000,
      retry: false
    }))
  })
  const inlineMeta = new Map<
    string,
    { fields: Map<string, InlineFieldMeta>; relations: InlineRelationMeta[] }
  >()
  inlineCollections.forEach((c, i) => {
    const d = inlineMetaQueries[i]?.data as
      | { fields?: InlineFieldMeta[]; relations?: InlineRelationMeta[] }
      | undefined
    if (d)
      inlineMeta.set(c, {
        fields: new Map((d.fields ?? []).map((f) => [f.field, f])),
        relations: d.relations ?? []
      })
  })
  const { data: inlinePerms } = useQuery<{
    is_admin?: boolean
    collections?: Array<{ collection: string; actions: string[] }>
  }>({
    queryKey: ['my-permissions'],
    queryFn: () =>
      client
        .request<{
          data: {
            is_admin?: boolean
            collections?: Array<{ collection: string; actions: string[] }>
          }
        }>(get('/security/my/permissions'))
        .then((r) => r.data),
    enabled: inlineCfg.enabled && !isAdmin,
    staleTime: 5 * 60_000
  })
  const inlineEdit = useInlineEdit()
  const inlineKindFor = (row: QueueItemRow, field: string): InlineEditorKind | null => {
    if (field.includes('.')) return null
    const m = inlineMeta.get(row.collection)
    if (!m) return null
    const lock = rowLocks.get(rowId(row))
    if (lock && !lock.is_mine) return null
    return inlineEditFor({
      config: inlineCfg,
      key: field,
      field: m.fields.get(field),
      collection: row.collection,
      relations: m.relations,
      mayUpdate: isAdmin || roleMayUpdate(inlinePerms, row.collection)
    })
  }
  const inlineValueOf = (row: QueueItemRow, field: string, kind: InlineEditorKind) =>
    kind === 'm2o' ? (row.extra_ids?.[field]?.[0] ?? null) : (row.extra?.[field] ?? null)
  const commitQueueCell = (
    row: QueueItemRow,
    field: string,
    kind: InlineEditorKind,
    value: unknown,
    dir: 0 | 1 | -1
  ) => {
    const cellOf = (f: string) => `${rowId(row)}|${f}`
    const order = [...effectiveVisible]
      .filter((k) => k.startsWith('extra.'))
      .map((k) => k.slice('extra.'.length))
      .filter((f) => !!inlineKindFor(row, f))
    const nextField = dir === 0 ? null : nextInlineKey(order, field, dir)
    const same = (r: QueueItemRow) => r.collection === row.collection && r.item_id === row.item_id
    const patchRow = (r: QueueItemRow): QueueItemRow =>
      !same(r)
        ? r
        : kind === 'm2o'
          ? {
              ...r,
              extra_ids: { ...(r.extra_ids ?? {}), [field]: value == null ? [] : [String(value)] }
            }
          : { ...r, extra: { ...(r.extra ?? {}), [field]: value } }
    inlineEdit.commit({
      cellKey: cellOf(field),
      collection: row.collection,
      id: row.item_id,
      field,
      kind,
      before: inlineValueOf(row, field, kind),
      value,
      next: nextField ? cellOf(nextField) : null,
      optimistic: () => {
        const snaps = qc.getQueriesData({ queryKey: ['queue-items', queueId] })
        qc.setQueriesData({ queryKey: ['queue-items', queueId] }, (old: unknown) => {
          const o = old as { data?: QueueItemRow[]; rows?: QueueItemRow[] } | undefined
          if (Array.isArray(o?.data)) return { ...o, data: o.data.map(patchRow) }
          if (Array.isArray(o?.rows)) return { ...o, rows: o.rows.map(patchRow) }
          return old
        })
        return () => {
          for (const [k, d] of snaps) qc.setQueryData(k, d)
        }
      },
      // Labels, rollups and the row's place in the queue follow the server.
      onSaved: () => void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
    })
  }
  const wrapQueueInline = (row: QueueItemRow, field: string, node: React.ReactNode) => {
    const kind = inlineKindFor(row, field)
    if (!kind) return node
    const m = inlineMeta.get(row.collection)
    const f = m?.fields.get(field)
    return (
      <InlineEditCell
        controller={inlineEdit}
        cellKey={`${rowId(row)}|${field}`}
        kind={kind}
        value={inlineValueOf(row, field, kind)}
        label={aliasFor(`extra.${field}`, formatColumnHeader(field))}
        choices={f ? inlineChoices(f) : undefined}
        target={kind === 'm2o' && m ? inlineM2oTarget(m.relations, row.collection, field) : null}
        collection={row.collection}
        itemId={row.item_id}
        field={field}
        onCommit={(v, dir) => commitQueueCell(row, field, kind, v, dir)}
      >
        {node}
      </InlineEditCell>
    )
  }

  const extraColumns: Column<QueueItemRow>[] = extraFieldKeys.map((field) => ({
    key: `extra.${field}`,
    header: aliasFor(`extra.${field}`, formatColumnHeader(field)),
    sortable: true,
    render: (row) => wrapQueueInline(row, field, renderExtraCell(row, field))
  }))

  function renderExtraCell(row: QueueItemRow, field: string): React.ReactNode {
    {
      const value = row.extra?.[field]
      if (value == null || value === '') return <span className='text-slate-300'>—</span>
      const fmt = formatConfigFor(field)
      const meta = (queue?.extra_field_meta ?? []).find((m) => m.path === field)
      const display = fmt
        ? formatMultiValue(String(value), fmt)
        : extraValueText(meta, String(value))
      const { text, title } = compactCell(display)
      const targetIds = row.extra_ids?.[field] ?? []
      const cfg = drilldownConfigFor(field)
      if (
        meta?.kind === 'relation' &&
        meta.target_collection &&
        targetIds.length > 0 &&
        cfg.enabled &&
        !meta.aggregate
      ) {
        return (
          <button
            type='button'
            onClick={(e) => {
              e.stopPropagation()
              setDrilldown({
                collection: meta.target_collection as string,
                itemId: targetIds[0],
                layoutId: cfg.layout_id,
                width: cfg.width,
                title: display
              })
            }}
            title={title}
            className='block max-w-[200px] truncate text-left text-[12px] text-slate-700 underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-nvr-navy hover:decoration-nvr-cyan dark:text-slate-200 dark:hover:text-nvr-cyan'
          >
            {text}
          </button>
        )
      }
      if (meta?.kind === 'relation' && meta.aggregate) {
        return (
          <button
            type='button'
            onClick={(e) => {
              e.stopPropagation()
              setAggDrill({ row, path: field, value: display })
            }}
            title='Show the rows behind this number'
            className='block max-w-[200px] truncate text-left text-[12px] tabular-nums underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-nvr-navy hover:decoration-nvr-cyan dark:hover:text-nvr-cyan'
          >
            {text}
          </button>
        )
      }
      return (
        <span className='block max-w-[200px] truncate text-[12px]' title={title}>
          {text}
        </span>
      )
    }
  }

  const formulaColumnKeys = formulaKeysOf(displayConfig?.formula_columns)
  const TOGGLEABLE_KEYS = [
    ...(multiCollection ? ['collection'] : []),
    'state',
    'owners',
    'aging_hours',
    'state_entered',
    QUEUE_IN_STEP_COLUMN,
    'sla_status',
    'at_risk',
    ...(addendumsEnabled ? ['addendums'] : []),
    ...(fulfilmentEnabled ? ['fulfilment'] : []),
    ...(integrationsEnabled ? ['integrations'] : []),
    ...(sendBacksEnabled ? ['send_backs'] : []),
    ...(tasksColumnEnabled ? ['tasks'] : []),
    ...extraFieldKeys.map((f) => `extra.${f}`),
    // Formula columns (#133) were built but never offered here, so no one could show them
    // (found 2026-11-14 with the queue totals row).
    ...formulaColumnKeys
  ]

  const DEFAULT_VISIBLE_COLUMNS = [
    ...(multiCollection ? ['collection'] : []),
    'state',
    'owners',
    ...(addendumsEnabled ? ['addendums'] : []),
    ...(fulfilmentEnabled ? ['fulfilment'] : []),
    ...(integrationsEnabled ? ['integrations'] : []),
    ...(sendBacksEnabled ? ['send_backs'] : []),
    'aging_hours',
    'sla_status',
    'at_risk',
    ...extraFieldKeys.slice(0, 2).map((f) => `extra.${f}`)
  ]

  // Column resolution: the viewer's saved prefs win; a queue-level
  // display_config.default_columns (builder-defined visibility AND order)
  // seeds viewers who never customized; else the computed default.
  const queueDefaultColumns = displayConfig?.default_columns ?? null
  const effectiveColumns = visibleColumns ?? queueDefaultColumns

  const effectiveVisible = new Set(effectiveColumns ?? DEFAULT_VISIBLE_COLUMNS)
  // The Addendums column is informational and new: a builder-defined column
  // set that predates it (or a saved view) would hide it forever, so it is
  // auto-visible whenever a source collection opted into addendums. Toggling
  // it off in Customize Columns still works for the session.
  if (addendumsEnabled && !hiddenByUser.has('addendums')) effectiveVisible.add('addendums')
  // Same rule for the fulfilment column (#7): configured per collection,
  // informational, auto-visible until the viewer hides it.
  if (fulfilmentEnabled && !hiddenByUser.has('fulfilment')) effectiveVisible.add('fulfilment')
  // Same rule for Integrations: only exists once a source collection has a
  // registered obligation kind, auto-visible until the viewer hides it.
  if (integrationsEnabled && !hiddenByUser.has('integrations')) effectiveVisible.add('integrations')
  // Same rule for Sent back (#85): every pipeline-bound source has it, a
  // builder column set saved before it existed would hide it forever (Rob,
  // 2026-09-23: "doesn't seem to be enabled by default").
  if (sendBacksEnabled && !hiddenByUser.has('send_backs')) effectiveVisible.add('send_backs')
  // A formula column the queue's builder added shows until the viewer hides it — a column
  // set saved before it existed must not hide it forever (same rule as Sent back).
  for (const k of formulaColumnKeys) if (!hiddenByUser.has(k)) effectiveVisible.add(k)
  // Admin-only columns (display_config.admin_only_columns) never show for
  // anyone else, whatever the defaults or a saved view say.
  const adminOnlyColumns = new Set(isAdmin ? [] : (displayConfig?.admin_only_columns ?? []))
  for (const k of adminOnlyColumns) effectiveVisible.delete(k)

  // Render order of the middle (toggleable) columns follows visible_columns'
  // actual array order (the viewer's saved drag-reorder), falling back to
  // TOGGLEABLE_KEYS' order for any column not yet toggled on — so the
  // Customize Columns popover shows a stable, sensible position for a column
  // before it's ever been visible.
  const orderedToggleableKeys = [
    ...(effectiveColumns ?? []).filter((k) => TOGGLEABLE_KEYS.includes(k)),
    ...TOGGLEABLE_KEYS.filter((k) => !(effectiveColumns ?? []).includes(k))
  ]

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))

  function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIdx = orderedToggleableKeys.indexOf(String(active.id))
    const newIdx = orderedToggleableKeys.indexOf(String(over.id))
    if (oldIdx === -1 || newIdx === -1) return
    setVisibleColumns(
      arrayMove(orderedToggleableKeys, oldIdx, newIdx).filter((k) => effectiveVisible.has(k))
    )
  }

  const baseLabelColumn = baseColumns.find((c) => c.key === 'label') as Column<QueueItemRow>
  // #1827 — while a bulk action runs, each selected row shows its own spinner → tick/reason.
  const labelColumn: Column<QueueItemRow> = {
    ...baseLabelColumn,
    render: (row, ...rest) => (
      <span className='inline-flex min-w-0 items-center gap-1.5'>
        <BulkRowMark rowId={row.item_id} />
        {(baseLabelColumn.render as (...a: unknown[]) => React.ReactNode)(row, ...rest)}
      </span>
    )
  }
  // Formula columns (#133): display-only computed columns over base + extra
  // fields — {{aging_hours}}, {{extra.amount}} etc. Null on parse/type miss.
  const formulaColumns: Column<QueueItemRow>[] = (displayConfig?.formula_columns ?? []).map(
    (fc) => ({
      key: `formula.${fc.key}`,
      header: fc.label,
      render: (row) => {
        const scope: Record<string, unknown> = {
          ...row,
          ...(row.extra
            ? Object.fromEntries(Object.entries(row.extra).map(([k, v]) => [`extra.${k}`, v]))
            : {})
        }
        const v = evaluateExpression(fc.formula, (path) => {
          const raw = scope[path] ?? (row.extra ? row.extra[path] : undefined)
          const n = Number(raw)
          return Number.isFinite(n) ? n : ((raw as never) ?? null)
        })
        if (v == null || typeof v === 'boolean') return <span className='text-slate-300'>—</span>
        const n = Number(v)
        if (!Number.isFinite(n)) return <span>{String(v)}</span>
        return (
          <span className='tabular-nums'>
            {fc.format === 'currency'
              ? n.toLocaleString(undefined, { style: 'currency', currency: 'USD' })
              : n.toLocaleString()}
          </span>
        )
      }
    })
  )
  const allToggleable = [...baseColumns, ...extraColumns, ...formulaColumns]
  // One chooser entry per column name (a built-in and an extra field can share one).
  const chooserKeys = dedupeChooserKeys(
    orderedToggleableKeys,
    (k) => {
      const h = allToggleable.find((c) => c.key === k)?.header
      return typeof h === 'string' ? h : k
    },
    effectiveVisible
  )

  // CBV-parity per-row Actions menu (open / peek / transitions / copy / delete).
  // Hidden for 'tasks' sentinel rows — their item_id is a task PK, not a record.
  const actionsColumn: Column<QueueItemRow> = {
    key: '__actions__',
    header: '',
    render: (row) =>
      row.collection === 'tasks' || row.collection === ADDENDUM_ROW_COLLECTION ? null : (
        <span onClick={(e) => e.stopPropagation()}>
          <RowActionsMenu
            collection={row.collection}
            id={row.item_id}
            label={row.label}
            hasPipeline={row.state != null}
            onOpen={() => openItemPage(row)}
            onPeek={() => setSheetItem(row)}
            urlFor={itemNav.urlFor}
            onDeleted={() => {
              void client
                .request(del(`/items/${row.collection}/${row.item_id}`))
                .then(() => {
                  toast.success('Moved to trash')
                  void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
                })
                .catch((err: unknown) => toast.error(userErrorMessage(err, 'Delete failed')))
            }}
            onAfterTransition={() =>
              void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
            }
            bulkEnabledKeys={displayConfig?.bulk_action_keys ?? null}
            disabled={bulkMode}
          />
        </span>
      )
  }

  // Totals row: a number column's header menu offers Σ Sum / Average / Min / Max / Count / Off
  // (the collection list's menu); a formula column Sum alone, or why it has no total.
  const columnHeaderText = (c: Column<QueueItemRow>) =>
    typeof c.header === 'string' ? c.header : c.key
  const derivedText = (terms: Array<{ field: string; sign: 1 | -1 }>) =>
    terms
      .map((t, i) => {
        const label = aliasFor(`extra.${t.field}`, formatColumnHeader(t.field))
        return `${i === 0 ? (t.sign < 0 ? '− ' : '') : t.sign < 0 ? ' − ' : ' + '}${label}`
      })
      .join('')
  const withTotalsMenu = (c: Column<QueueItemRow>): Column<QueueItemRow> => {
    if (view !== 'table' || serverGrouped) return c
    const sup = totalsSupportOf(c.key)
    if (!sup) return c
    const onChange = (fn: TotalFn | null) => setColumnTotal(c.key, fn)
    const totals =
      sup.kind === 'none'
        ? { fn: null, onChange, unavailable: sup.why }
        : sup.kind === 'derived'
          ? {
              fn: columnAggs[c.key] === 'sum' ? ('sum' as TotalFn) : null,
              onChange,
              only: ['sum'] as TotalFn[],
              note: `Sum only: worked out as ${derivedText(sup.terms)}.`
            }
          : { fn: columnAggs[c.key] ?? null, onChange }
    return {
      ...c,
      headerMenu: <ColumnHeaderMenu label={columnHeaderText(c)} selectedCount={0} totals={totals} />
    }
  }
  const columns: Column<QueueItemRow>[] = [
    labelColumn,
    ...orderedToggleableKeys
      .filter((k) => effectiveVisible.has(k))
      .map((k) => allToggleable.find((c) => c.key === k))
      .filter((c): c is Column<QueueItemRow> => c !== undefined)
      .map(withTotalsMenu),
    ...(claimsEnabled ? [claimColumn] : []),
    actionsColumn
  ]
  // The footer: one figure per visible column with a total on, over the whole result. The
  // newer of the list read and the live stats read (#13) wins, per column.
  const liveTotalsNewer = liveStatsNewer && !!liveStats?.totals
  const totalsAnswer: QueueTotalsAnswer | undefined = liveTotalsNewer
    ? { ...data?.totals, ...liveStats?.totals }
    : data?.totals
  const totalsPartial = liveTotalsNewer
    ? liveStats?.totals_partial === true
    : data?.totals_partial === true
  const totalsRow = (() => {
    if (!totalsOn) return undefined
    const cells: Record<string, React.ReactNode> = {}
    let any = false
    for (const c of columns) {
      if (!totalCols.includes(c.key)) continue
      const sup = totalsSupportOf(c.key)
      const fn = columnAggs[c.key]
      if (!sup || sup.kind === 'none' || !fn) continue
      any = true
      const value = queueTotalValue(totalsAnswer, sup, fn)
      const fc = c.key.startsWith('formula.')
        ? (displayConfig?.formula_columns ?? []).find((f) => `formula.${f.key}` === c.key)
        : null
      const fmt = fc ? formulaTotalFormat(fc.format) : formatConfigFor(c.key.slice('extra.'.length))
      const format = (v: number) =>
        formatTotal(v, fn, (fmt?.type === 'number' ? fmt : null) as never)
      const short = { sum: 'Sum', avg: 'Avg', min: 'Min', max: 'Max', count: 'Count' }[fn]
      const loading = value === undefined
      const tip = loading
        ? undefined
        : queueTotalTip({
            fn,
            label: columnHeaderText(c),
            rows: data?.total ?? null,
            byCollection:
              sup.kind === 'server' ? totalsAnswer?.[sup.path]?.by_collection : undefined,
            collectionLabel,
            format,
            partial: totalsPartial,
            derivedText: sup.kind === 'derived' ? derivedText(sup.terms) : undefined
          })
      cells[c.key] = (
        <span className='inline-flex items-baseline gap-1.5' data-tip={tip} data-queue-total={fn}>
          <span className='text-[10px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500'>
            {short}
          </span>
          {loading ? (
            <Skeleton className='inline-block h-3 w-12 align-middle' />
          ) : (
            <span className='text-slate-700 dark:text-slate-200'>
              {value == null ? '—' : format(value)}
              {totalsPartial ? '*' : ''}
            </span>
          )}
        </span>
      )
    }
    if (!any) return undefined
    return {
      cells,
      label: (
        <span className='text-[10.5px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500'>
          Σ totals
        </span>
      )
    }
  })()
  // A view saved with the totals on screen states them from now on.
  const totalsOnScreen = (): Record<string, TotalFn> =>
    Object.fromEntries(totalCols.map((k) => [k, columnAggs[k] as TotalFn]))
  const afterViewSaved = (saved: Record<string, TotalFn>) => {
    setViewTotals(saved)
    setTotalOverrides((o) => {
      const next = overridesAfterSave(o, saved)
      rememberTotalOverridesAt(queueTotalsStoreKey(queueId), next)
      return next
    })
  }

  // Army 11 N9: worklist CSV — every row of this tab + filters + sort (paged reads,
  // capped), the columns on screen, the words on screen.
  const [csvBusy, setCsvBusy] = useState(false)
  async function exportCsv() {
    if (!queue || csvBusy) return
    setCsvBusy(true)
    try {
      const CAP = 10_000
      const rows: QueueItemRow[] = []
      for (let p = 1; rows.length < CAP; p++) {
        const res = await client.request<QueueItemsPage>(
          get(`/queues/${queueId}/items`, {
            scope,
            sort: queueServerSort(sort),
            filters: JSON.stringify(apiFilters),
            page: p,
            limit: 100
          })
        )
        const batch = (res.data ?? []) as QueueItemRow[]
        rows.push(...batch)
        if (batch.length < 100 || rows.length >= (res.total ?? 0)) break
      }
      const metaOf = (path: string) => (queue.extra_field_meta ?? []).find((m) => m.path === path)
      const text = worklistCsv(
        rows.slice(0, CAP),
        columns.map((c) => ({
          key: c.key,
          header: typeof c.header === 'string' ? c.header : c.key === 'label' ? 'Item' : ''
        })),
        {
          stateLabel,
          collectionLabel,
          extraText: (path, v) => {
            const fmt = formatConfigFor(path)
            return fmt && fmt.type !== 'number'
              ? formatMultiValue(v, fmt)
              : extraChoiceText(metaOf(path), v)
          },
          extraIsNumber: (path) => formatConfigFor(path)?.type === 'number'
        }
      )
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = worklistCsvName(queue.name)
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      toast.success(
        rows.length >= CAP
          ? `Exported the first ${CAP.toLocaleString('en-US')} rows`
          : `Exported ${rows.length.toLocaleString('en-US')} ${rows.length === 1 ? 'row' : 'rows'}`
      )
    } catch (err) {
      toast.error(userErrorMessage(err, 'Could not export this worklist'))
    } finally {
      setCsvBusy(false)
    }
  }

  // Effective pin map — user pins (saved view / session) win, then the queue's
  // builder-set display_config.default_pins, then the historic default of the
  // first data column (Item) pinned left. Pins for columns no longer visible
  // are dropped so stale saved-view pins can't wedge offsets.
  const effectivePins = useMemo<Record<string, 'left' | 'right'>>(() => {
    const configPins = displayConfig?.default_pins as
      | Record<string, 'left' | 'right'>
      | null
      | undefined
    const base =
      columnPins ??
      (configPins && Object.keys(configPins).length > 0
        ? configPins
        : { [columns[0]?.key ?? 'label']: 'left' as const })
    const valid = new Set(columns.map((c) => c.key))
    return Object.fromEntries(Object.entries(base).filter(([k]) => valid.has(k))) as Record<
      string,
      'left' | 'right'
    >
    // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the visible column keys, not column identity
  }, [columnPins, displayConfig?.default_pins, columns.map((c) => c.key).join('|')])

  const groupOptions: { value: string; label: string }[] = [
    { value: 'state', label: 'State' },
    { value: 'collection', label: 'Collection' },
    { value: 'sla_status', label: 'SLA status' },
    { value: 'at_risk', label: 'At risk' },
    { value: 'owners', label: 'Owner' },
    { value: 'aging', label: 'Aging' },
    ...extraFieldKeys
      .filter((f) => effectiveVisible.has(`extra.${f}`))
      .map((f) => ({ value: `extra.${f}`, label: aliasFor(`extra.${f}`, formatColumnHeader(f)) }))
  ]

  // Server-backed autocomplete for relation extra-fields: searches the FINAL
  // hop's target collection (e.g. project_types.name) so huge datasets stay
  // usable. The selected display value feeds the existing contains-match filter.
  const makeRelationLoader =
    (meta: ExtraFieldMeta) =>
    async (
      search: string,
      context?: { narrowBy: CascadeSelection[] }
    ): Promise<{ label: string; value: string }[]> => {
      if (!meta.target_collection || !meta.display_field) return []
      const params: Record<string, string | number> = {
        limit: 25,
        sort: meta.display_field,
        // Records hidden from pickers (a retired zone) are not offered.
        picker: '1'
      }
      // The other facets' picks cascade in (Zone 1 → only Zone 1's regions). A
      // dimension the person is RESTRICTED on cascades too, picked or not (army 11
      // Q2-2: a Zones 1-3 person was offered the National region).
      const picks = context?.narrowBy ?? []
      const restrictedNarrow: CascadeSelection[] = []
      for (const [path, values] of Object.entries(allowedValuesByPath)) {
        if (path === meta.path || values.length === 0) continue
        const m = extraFieldMetaByPath.get(path)
        if (!m?.target_collection || !m.display_field) continue
        if (picks.some((p) => p.collection === m.target_collection)) continue
        restrictedNarrow.push({ collection: m.target_collection, field: m.display_field, values })
      }
      const selections = [...picks, ...restrictedNarrow]
      const narrow = selections.length
        ? cascadeFilter(
            meta.target_collection,
            await fetchCascadeRelations(client, qc, meta.target_collection),
            selections
          )
        : null
      const clauses = [
        ...(search.trim() ? [{ [meta.display_field]: { _contains: search.trim() } }] : []),
        ...(narrow ? [narrow] : [])
      ]
      if (clauses.length > 0) {
        params.filter = JSON.stringify(clauses.length === 1 ? clauses[0] : { _and: clauses })
      }
      const res = await client.request<{ data: Record<string, unknown>[] }>(
        get(`/items/${meta.target_collection}`, params)
      )
      const rows = res.data ?? []
      // Option VALUES stay raw (the server contains-match compares raw display
      // values); only the label formats, so date/number columns offer readable
      // options instead of raw ISO strings.
      const fmt = formatConfigFor(meta.path)
      const allowedSet = allowedValuesByPath[meta.path]
        ? new Set(allowedValuesByPath[meta.path])
        : null
      const seen = new Set<string>()
      const out: { label: string; value: string }[] = []
      for (const row of rows) {
        const v = row[meta.display_field]
        if (v == null || v === '') continue
        const str = String(v)
        if (seen.has(str)) continue
        if (allowedSet && !allowedSet.has(str)) continue
        seen.add(str)
        out.push({ label: fmt ? formatMultiValue(str, fmt) : str, value: str })
      }
      return out
    }

  const extraFieldMetaByPath = new Map((queue?.extra_field_meta ?? []).map((m) => [m.path, m]))

  const allFilterDefs: FilterDef[] = [
    {
      key: 'collection',
      placeholder: aliasFor('collection', 'Collection'),
      type: 'combobox' as const,
      multi: true,
      options: (data?.available_values.collection ?? []).map((c) => ({
        label: collectionLabel(c),
        value: c
      }))
    },
    {
      key: 'state',
      placeholder: aliasFor('state', 'State'),
      type: 'combobox' as const,
      multi: true,
      // Until the rows land, the pipeline's own states (no counts yet) rather
      // than an empty list.
      // Steps set to "Always hidden from stages" are retired — left out unless picked.
      options: statesInPipelineOrder(
        (data ? (data.available_values.state ?? []) : Object.keys(stateMetaByKey)).filter(
          (s) => stateMetaByKey[s]?.hidden !== true || stateFilterList.includes(s)
        )
      ).map((s) => ({
        label: stateLabel(s),
        value: s,
        // How many rows sit in it under the other active filters (the State
        // filter itself left out, or every other state would read 0).
        count: liveStateCounts ? (liveStateCounts[s] ?? 0) : stats?.by_state?.[s]
      }))
    },
    {
      key: 'sla_status',
      placeholder: 'SLA',
      type: 'select' as const,
      options: [
        { label: 'OK', value: 'ok' },
        { label: 'Warning', value: 'warning' },
        { label: 'Breached', value: 'breached' }
      ]
    },
    {
      key: 'at_risk',
      placeholder: 'At risk',
      type: 'select' as const,
      options: [
        { label: 'Yes', value: 'yes' },
        { label: 'No', value: 'no' }
      ]
    },
    ...(riskRuleOptions.length > 0
      ? [
          {
            key: 'at_risk_rule',
            placeholder: 'Highlight rule',
            type: 'select' as const,
            options: riskRuleOptions
          }
        ]
      : []),
    {
      key: 'aging_hours',
      placeholder: aliasFor('aging_hours', 'Aging (hours)'),
      type: 'range' as const,
      range_unit: 'h'
    },
    ...(addendumsEnabled
      ? [
          {
            key: 'addendums',
            placeholder: 'Addendums',
            type: 'select' as const,
            options: [
              { label: 'Active addendum', value: 'active' },
              { label: 'No active addendum', value: 'none' }
            ]
          }
        ]
      : []),
    // #630 — integration partners; the queue read model filters on it
    // (live path in memory, materialized cache in SQL).
    ...(integrationsEnabled
      ? [
          {
            key: 'integrations',
            placeholder: aliasFor('integrations', 'Integrations'),
            type: 'select' as const,
            options: INTEGRATIONS_FILTER_OPTIONS.map((o) => ({ label: o.label, value: o.value }))
          }
        ]
      : []),
    ...(fulfilmentEnabled
      ? [
          {
            key: 'fulfilment',
            placeholder: 'Shipped',
            type: 'select' as const,
            options: FULFILMENT_FILTER_OPTIONS
          }
        ]
      : []),
    ...(sendBacksEnabled
      ? [
          {
            key: 'send_backs',
            placeholder: 'Sent back',
            type: 'select' as const,
            options: [
              { label: 'Sent back at least once', value: 'any' },
              { label: 'Sent back 2+ times', value: '2' },
              { label: 'Never sent back', value: 'none' }
            ]
          }
        ]
      : []),
    ...(triageLabels.length > 0
      ? [
          {
            key: 'labels',
            placeholder: 'Triage label',
            type: 'combobox' as const,
            multi: true,
            options: triageLabels.map((l) => ({ label: l, value: l }))
          }
        ]
      : []),
    {
      key: 'label',
      placeholder: aliasFor('label', 'Item'),
      type: 'combobox' as const,
      multi: true,
      loadOptions: async (search: string) => {
        const res = await client.request<{ data: string[] }>(
          get(`/queues/${queueId}/label-suggest`, search.trim() ? { q: search.trim() } : {})
        )
        return (res.data ?? []).map((l) => ({ label: l, value: l }))
      }
    },
    {
      key: 'owners',
      placeholder: aliasFor('owners', 'Owners'),
      type: 'combobox' as const,
      multi: true,
      options: (data?.available_values.owners ?? []).map((o) => ({
        // "Nisha Uprety (suspended)" / "Redacted Redacted (former user) · 2" (army 11 Q1-3).
        label: o.label ?? o.name,
        value: o.id
      }))
    },
    ...extraFieldKeys.map((f) => {
      const meta = extraFieldMetaByPath.get(f)
      const label = aliasFor(`extra.${f}`, formatColumnHeader(f))
      const base = { key: `extra.${f}`, placeholder: label }
      // What the column HOLDS decides how it is filtered — its configured
      // display format already says so, and it beats relation-ness (a unit
      // cost reached through a relation is still a number).
      const fmt = formatConfigFor(f)
      if (fmt?.type === 'datetime') return { ...base, type: 'date' as const }
      if (fmt?.type === 'number') return { ...base, type: 'number' as const }
      if (fmt?.type === 'boolean')
        return {
          ...base,
          type: 'select' as const,
          options: [
            { label: fmt.true_label ?? 'Yes', value: 'bool:true' },
            { label: fmt.false_label ?? 'No', value: 'bool:false' }
          ]
        }
      // Otherwise pick from what the column actually holds here. The server
      // narrows those values by the OTHER active filters, so choosing a zone
      // leaves the region list showing that zone's regions — the cascade a
      // record form does, without naming any pair of columns.
      const present = data?.available_values.extra?.[f]
      if (present?.length)
        return {
          ...base,
          type: 'combobox' as const,
          multi: true,
          // The "your access" mark follows the person's restriction on every tab,
          // not only on an empty one (army 11 Q2-1).
          restricted: Boolean(allowedValuesByPath[f]?.length),
          options: present.map((v) => ({
            label: fmt ? formatMultiValue(v, fmt) : extraChoiceText(meta, v),
            value: v
          }))
        }
      if (meta?.kind === 'relation')
        return {
          ...base,
          type: 'combobox' as const,
          multi: true,
          restricted: Boolean(allowedValuesByPath[f]?.length),
          loadOptions: makeRelationLoader(meta)
        }
      return { ...base, placeholder: `Search ${label}…`, type: 'text' as const }
    })
  ]
  const filterDefs = allFilterDefs.filter(
    (def) => effectiveVisible.has(def.key) || def.key === 'label' || def.key === 'owners'
  )
  // A filter's name in a sentence ("Project Type"), whatever its control's placeholder.
  const labelOfFilter = (k: string) =>
    (allFilterDefs.find((d) => d.key === k)?.placeholder ?? k)
      .replace(/^Search\s+/, '')
      .replace(/…$/, '')

  // Filter sentence (#20): one quiet line naming what the worklist shows, from
  // the option labels the filter controls already carry — never a fetch.
  const filterSentenceText = (() => {
    const clauses: FilterClause[] = []
    for (const [key, value] of Object.entries(debouncedFilterValues)) {
      if (!value || (Array.isArray(value) && value.length === 0)) continue
      const def = allFilterDefs.find((d) => d.key === key)
      const path = key.startsWith('extra.') ? key.slice('extra.'.length) : null
      const fmt = path ? formatConfigFor(path) : null
      const c = clauseFromControlValue({
        field: labelOfFilter(key),
        type: def?.type ?? 'select',
        value,
        optionLabel: (v) => def?.options?.find((o) => o.value === v)?.label,
        currency: fmt?.type === 'number' && fmt.prefix === '$',
        rangeUnit: def?.range_unit
      })
      if (c) clauses.push(c)
    }
    const shown = data?.total
    return filterSentence({
      noun: 'items',
      scope:
        scope === 'mine'
          ? 'you own'
          : scope === 'unowned'
            ? 'with no owners'
            : scope === 'claimed'
              ? 'you claimed'
              : null,
      viewName: views?.data?.find((v) => v.id === activeViewId)?.name ?? null,
      clauses,
      shown: typeof shown === 'number' ? shown : null,
      of: stats?.total ?? null
    })
  })()

  // Quick filters — the facets people narrow a queue by, in the collection
  // browser's bar: scope-seeded facets first (Zone, Funding Year), then the
  // other pick-from-a-list columns in column order, six at most. Every column
  // filter still lives in the table's header row.
  const seededKeys = new Set(Object.keys(seededFiltersRef.current))
  // Every queue's filter bar offers State, wherever the list page's own
  // quick filters put it (or don't). Dropped only once the queue has loaded and
  // holds no stateful rows at all (a tasks-only queue).
  const withStateFacet = (defs: FilterDef[]): FilterDef[] => {
    if (defs.some((d) => d.key === 'state')) return defs
    const state = allFilterDefs.find((d) => d.key === 'state')
    if (!state || (data && !data.available_values.state?.length)) return defs
    return [...defs, state]
  }
  const quickFilterDefs = withStateFacet(
    (() => {
      // A relation column is a facet whatever its display format: Funding Year
      // is a number-formatted relation, filtered by number in the header row
      // but picked from a list here, the way the collection browser offers it.
      const asFacet = (d: FilterDef): FilterDef | null => {
        if (!d.key.startsWith('extra.')) return null
        if (d.type === 'combobox') return d
        const path = d.key.slice('extra.'.length)
        const meta = extraFieldMetaByPath.get(path)
        const seeded = seededKeys.has(d.key)
        if (meta?.kind !== 'relation' && !seeded) return null
        const fmt = formatConfigFor(path)
        const present = data?.available_values.extra?.[path]
        const label = d.placeholder.replace(/^Search (.*)…$/, '$1')
        // Picks are display values of the relation's target: other facets cascade from them.
        const cascade =
          meta?.kind === 'relation' && meta.target_collection && meta.display_field
            ? { collection: meta.target_collection, field: meta.display_field }
            : undefined
        if (present?.length)
          return {
            key: d.key,
            placeholder: label,
            type: 'combobox',
            multi: true,
            cascade,
            restricted: Boolean(allowedValuesByPath[path]?.length),
            options: present.map((v) => ({
              label:
                fmt && fmt.type !== 'number' ? formatMultiValue(v, fmt) : extraChoiceText(meta, v),
              value: v
            }))
          }
        if (meta?.kind === 'relation')
          return {
            key: d.key,
            placeholder: label,
            type: 'combobox',
            multi: true,
            cascade,
            restricted: Boolean(allowedValuesByPath[path]?.length),
            loadOptions: makeRelationLoader(meta)
          }
        return null
      }
      // Follow the source collection's quick filters when it has any: each maps
      // to the queue column that reaches the same collection (Funding Year →
      // funding_years.id), under the list page's label.
      if (browserQuickFilters.length > 0) {
        const out: FilterDef[] = []
        const used = new Set<string>()
        for (const qf of browserQuickFilters) {
          const joined = (qf.path ?? []).join('.')
          let def: FilterDef | null | undefined
          if (qf.key === 'state' || /(^|_)state$/.test(qf.path?.[0] ?? '')) {
            def = allFilterDefs.find((d) => d.key === 'state')
          } else {
            const candidates = allFilterDefs.filter((d) => {
              if (!d.key.startsWith('extra.') || used.has(d.key)) return false
              const path = d.key.slice('extra.'.length)
              return extraFieldMetaByPath.get(path)?.target_collection === qf.collection
            })
            const best =
              candidates.find((d) => d.key.slice('extra.'.length).startsWith(`${joined}.`)) ??
              candidates[0]
            def = best ? asFacet(best) : null
          }
          if (!def || used.has(def.key)) continue
          used.add(def.key)
          out.push(qf.label ? { ...def, placeholder: qf.label } : def)
        }
        // A scope-seeded or restricted facet the list page doesn't carry still
        // shows — it holds a value the viewer should see and be able to change.
        for (const d of allFilterDefs.map(asFacet)) {
          if (d && !used.has(d.key) && (seededKeys.has(d.key) || d.restricted)) out.push(d)
        }
        if (out.length > 0) return out
      }
      const facets = filterDefs.map(asFacet).filter((d): d is FilterDef => d !== null)
      const ordered = [
        ...facets.filter((d) => seededKeys.has(d.key) || d.restricted),
        ...facets.filter((d) => !seededKeys.has(d.key) && !d.restricted)
      ]
      const picked = ordered.slice(0, 6)
      if (picked.length > 0) return picked
      // A queue with no list-style columns narrows by what it always has.
      return filterDefs.filter((d) => d.key === 'state' || d.key === 'owners')
    })()
  )
  // A worklist no SLA applies to shows no Warning / Breached tiles: "0 Breached" beside
  // hundreds of week-old rows read as "all on time" (army 9 b08 N-R9-4). An older server
  // (no sla_tracked) and an SLA filter someone has on keep them.
  const slaTilesShown =
    stats?.sla_tracked !== 0 ||
    filterValues.sla_status === 'warning' ||
    filterValues.sla_status === 'breached'
  // The attention numbers, as the filter bar's right-hand summary: the item
  // count always, the rest only when non-zero; each toggles its filter.
  const queueSummary = (() => {
    if (!stats) return null
    const shown = filteredStats ?? stats
    const bits: Array<{
      key: string
      n: number
      label: string
      tone: string
      on: boolean
      toggle: () => void
    }> = [
      {
        key: 'breached',
        n: shown.sla_breached,
        label: 'past SLA',
        tone: 'text-red-600 dark:text-red-400',
        on: filterValues.sla_status === 'breached',
        toggle: () => toggleTileFilter('sla_status', 'breached')
      },
      {
        key: 'warning',
        n: shown.sla_warning,
        label: 'SLA soon',
        tone: 'text-amber-700 dark:text-amber-400',
        on: filterValues.sla_status === 'warning',
        toggle: () => toggleTileFilter('sla_status', 'warning')
      },
      {
        key: 'at_risk',
        n: shown.at_risk,
        label: 'at risk',
        tone: 'text-red-600 dark:text-red-400',
        on: filterValues.at_risk === 'yes',
        toggle: () => toggleTileFilter('at_risk', 'yes')
      },
      {
        key: 'unowned',
        n: shown.unowned,
        label: 'unowned',
        tone: 'text-slate-600 dark:text-slate-300',
        on: scope === 'unowned',
        toggle: () => {
          setScope(scope === 'unowned' ? 'all' : 'unowned')
          setPage(1)
        }
      }
    ].filter((b) => b.n > 0 || b.on)
    return (
      <span
        className='flex flex-wrap items-center gap-x-2 text-[11px] text-slate-500 dark:text-slate-400'
        data-queue-summary
      >
        {bits.map((b) => (
          <button
            key={b.key}
            type='button'
            onClick={b.toggle}
            aria-pressed={b.on}
            className={cn(
              'rounded px-1 tabular-nums hover:bg-slate-100 dark:hover:bg-slate-800',
              b.on && 'bg-slate-100 dark:bg-slate-800'
            )}
            data-queue-summary-item={b.key}
          >
            <span className={cn('font-semibold', b.tone)}>{b.n.toLocaleString()}</span> {b.label}
          </button>
        ))}
        <span className='tabular-nums' data-queue-summary-total>
          {(data?.total ?? shown.total).toLocaleString()} item
          {(data?.total ?? shown.total) === 1 ? '' : 's'}
        </span>
      </span>
    )
  })()

  function handleToggleColumn(key: string) {
    const current = new Set(effectiveVisible)
    if (current.has(key)) {
      current.delete(key)
      if (key === 'addendums' || key === 'integrations')
        setHiddenByUser((prev) => new Set(prev).add(key))
    } else {
      current.add(key)
      if (key === 'addendums' || key === 'integrations')
        setHiddenByUser((prev) => {
          const next = new Set(prev)
          next.delete(key)
          return next
        })
    }
    setVisibleColumns([...current])
  }

  if (queueError) {
    return renderError?.((queueError as { status?: number })?.status ?? 500) ?? null
  }

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      {/* Pinned band — the collection browser's rhythm: toolbar, quick
          filters, saved views, each a thin full-width bar. The attention
          numbers ride the filter bar; the full breakdown (trend tiles, aging,
          pace, states) opens on demand. The view below gets the REMAINING
          viewport height with its own scrollbar. */}
      <div className='shrink-0'>
        {data?.truncated && (
          <div className='mx-4 mt-3 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-[12px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300'>
            <AlertTriangle className='h-4 w-4 shrink-0' />
            <span>
              This view hit the row safety limit — the table below may not include every matching
              item, but the totals above are exact. Narrow the filters (or clear the priority sort
              on a large queue) to browse everything.
            </span>
          </div>
        )}

        <div
          className='flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-700 dark:bg-slate-900'
          data-queue-toolbar
        >
          {/* Scope control waits for display_config so the configured default
        scope is active on first paint instead of flashing in. */}
          {!displayReady ? (
            <div className='h-8 w-64 animate-pulse rounded-md bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
          ) : (
            <div className='flex overflow-hidden rounded-md border border-slate-200 dark:border-border'>
              {SCOPE_TABS.filter((tab) => claimsEnabled || tab.value !== 'claimed').map(
                (tab, i) => (
                  <button
                    key={tab.value}
                    type='button'
                    onClick={() => {
                      setScope(tab.value)
                      setPage(1)
                    }}
                    className={cn(
                      'flex h-8 items-center px-3 text-[12px] font-medium transition-colors',
                      i > 0 && 'border-l border-slate-200 dark:border-border',
                      scope === tab.value
                        ? 'bg-nvr-cyan/10 text-slate-900 dark:text-white'
                        : 'bg-white text-slate-500 hover:text-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                    )}
                  >
                    {tab.label}
                  </button>
                )
              )}
            </div>
          )}
          {/* Hold the switcher until display_config applies — otherwise all
        three views flash before hidden ones disappear. */}
          {!displayReady ? (
            <div className='h-8 w-40 animate-pulse rounded-md bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
          ) : allowedViews.length <= 1 ? null : (
            // One allowed view means nothing to switch to — no button.
            <div className='flex overflow-hidden rounded-md border border-slate-200 dark:border-border'>
              {(
                [
                  { value: 'table', label: 'Table' },
                  { value: 'kanban', label: 'Kanban' },
                  { value: 'workload', label: 'Workload' }
                ] as const
              )
                .filter((v) => allowedViews.includes(v.value))
                .map((v, i) => (
                  <button
                    key={v.value}
                    type='button'
                    onClick={() => setView(v.value)}
                    className={cn(
                      'flex h-8 items-center px-3 text-[12px] font-medium transition-colors',
                      i > 0 && 'border-l border-slate-200 dark:border-border',
                      view === v.value
                        ? 'bg-nvr-cyan/10 text-slate-900 dark:text-white'
                        : 'bg-white text-slate-500 hover:text-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                    )}
                  >
                    {v.label}
                  </button>
                ))}
            </div>
          )}
          <RealtimeStaleMark className='h-8' />
          {pendingUpdates > 0 && !liveBurst.label && (
            <button
              type='button'
              onClick={refreshPendingUpdates}
              className='nvr-pop-in flex h-8 items-center gap-1 rounded-full border border-nvr-cyan/40 bg-nvr-cyan/[0.08] px-2.5 text-[12px] font-medium transition-colors text-nvr-navy hover:bg-nvr-cyan/20 dark:text-nvr-cyan'
            >
              <RefreshCw className='h-3 w-3' />
              {formatNumber(pendingUpdates)} update{pendingUpdates === 1 ? '' : 's'} · Refresh
            </button>
          )}
          {/* Actions: one line at any width; creating stays at the right, the rest folds into
              ⋯ as the toolbar narrows (measured, OverflowRail). */}
          <OverflowRail
            leadMinWidth='siblings'
            moreLabel='More queue actions'
            // The board view has no owners row: there the viewers lead the buttons (pinned,
            // never folded into ⋯). Elsewhere they sit on the Owners row (QueueTeamStrip).
            lead={
              !viewersInHeader && view === 'workload' ? (
                <ListViewers kind='queue' id={queueId} />
              ) : undefined
            }
            items={[
              {
                key: 'unseen',
                kind: 'filter' as const,
                priority: filterValues.unseen === 'yes' ? 90 : 48,
                active: filterValues.unseen === 'yes',
                node: (
                  <button
                    type='button'
                    aria-pressed={filterValues.unseen === 'yes'}
                    data-queue-unseen-filter
                    title='Only records someone else changed since you last opened them'
                    onClick={() =>
                      setFilterValues((prev) => {
                        const next = { ...prev }
                        if (next.unseen === 'yes') delete next.unseen
                        else next.unseen = 'yes'
                        return next
                      })
                    }
                    className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
                      filterValues.unseen === 'yes'
                        ? 'border-nvr-cyan/40 bg-[#f2fdff] text-nvr-navy dark:border-nvr-cyan/40 dark:bg-[#20303a] dark:text-nvr-cyan'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-border dark:bg-card dark:text-slate-300'
                    }`}
                  >
                    <span className='h-2 w-2 rounded-full bg-nvr-cyan' />
                    Unseen changes
                  </button>
                )
              },
              ...(addendumsEnabled
                ? [
                    {
                      key: 'addendums',
                      kind: 'filter' as const,
                      priority: filterValues.addendums === 'active' ? 90 : 40,
                      active: filterValues.addendums === 'active',
                      node: (
                        <button
                          type='button'
                          aria-pressed={filterValues.addendums === 'active'}
                          title='Only records with an addendum still in review'
                          onClick={() =>
                            setFilterValues((prev) => {
                              const next = { ...prev }
                              if (next.addendums === 'active') delete next.addendums
                              else next.addendums = 'active'
                              return next
                            })
                          }
                          className={`flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-[12px] font-medium transition-colors ${
                            filterValues.addendums === 'active'
                              ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-500/60 dark:bg-amber-500/10 dark:text-amber-300'
                              : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-border dark:bg-card dark:text-slate-300'
                          }`}
                        >
                          <FileDiff className='h-3.5 w-3.5' />
                          Active addendums
                        </button>
                      )
                    }
                  ]
                : []),
              ...(integrationsEnabled
                ? [
                    {
                      key: 'integrations',
                      kind: 'filter' as const,
                      priority: filterValues.integrations ? 90 : 38,
                      active: !!filterValues.integrations,
                      node: (
                        <IntegrationsFilterPill
                          label={aliasFor('integrations', 'Integrations')}
                          value={filterValues.integrations}
                          onChange={(v) =>
                            setFilterValues((prev) => {
                              const next = { ...prev }
                              if (v) next.integrations = v
                              else delete next.integrations
                              return next
                            })
                          }
                        />
                      )
                    }
                  ]
                : []),
              { key: 'focus', priority: 30, label: 'Focus mode', node: <FocusModeToggle /> },
              ...((ctxRealtime || realtime) && queueId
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
              ...(view === 'table'
                ? [
                    {
                      key: 'group',
                      priority: groupBy ? 80 : 52,
                      active: !!groupBy,
                      node: (
                        <Popover>
                          <PopoverTrigger asChild>
                            <button
                              type='button'
                              className={cn(
                                'flex h-8 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium',
                                groupBy
                                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                                  : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                              )}
                            >
                              <Group className='h-3.5 w-3.5' />
                              {groupBy
                                ? `Group: ${groupOptions.find((o) => o.value === groupBy)?.label ?? groupBy}`
                                : 'Group'}
                            </button>
                          </PopoverTrigger>
                          <PopoverContent className='w-[200px] p-0' align='start'>
                            <Command>
                              <CommandInput placeholder='Group by…' className='h-8 text-[12px]' />
                              <CommandList>
                                <CommandEmpty>No attribute found.</CommandEmpty>
                                <CommandItem value='__none__' onSelect={() => setGroupBy(null)}>
                                  <Check
                                    aria-hidden
                                    className={cn(
                                      'h-3.5 w-3.5 shrink-0 text-[#007a99] dark:text-nvr-cyan',
                                      groupBy && 'invisible'
                                    )}
                                  />
                                  No grouping
                                </CommandItem>
                                {groupOptions.map((opt) => (
                                  <CommandItem
                                    key={opt.value}
                                    value={opt.label}
                                    onSelect={() => setGroupBy(opt.value)}
                                  >
                                    <Check
                                      aria-hidden
                                      className={cn(
                                        'h-3.5 w-3.5 shrink-0 text-[#007a99] dark:text-nvr-cyan',
                                        groupBy !== opt.value && 'invisible'
                                      )}
                                    />
                                    {opt.label}
                                  </CommandItem>
                                ))}
                              </CommandList>
                            </Command>
                          </PopoverContent>
                        </Popover>
                      )
                    }
                  ]
                : []),
              ...(view === 'table'
                ? [
                    {
                      key: 'priority',
                      priority: sort === '-priority' ? 80 : 50,
                      active: sort === '-priority',
                      node: (
                        <button
                          type='button'
                          onClick={() => {
                            setSort(sort === '-priority' ? '' : '-priority')
                            setPage(1)
                          }}
                          aria-pressed={sort === '-priority'}
                          className={cn(
                            'flex h-8 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium',
                            sort === '-priority'
                              ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                              : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                          )}
                        >
                          <Flame className='h-3.5 w-3.5' />
                          Priority
                        </button>
                      )
                    }
                  ]
                : []),
              ...(view === 'table' && groupBy && groups
                ? [
                    {
                      key: 'expand',
                      priority: 40,
                      node: (
                        <button
                          type='button'
                          onClick={() =>
                            setCollapsedGroups(
                              collapsedGroups.size > 0
                                ? new Set()
                                : new Set(groups.map((g) => g.key))
                            )
                          }
                          className='flex h-8 items-center rounded-md px-2 text-[12px] text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'
                        >
                          {collapsedGroups.size > 0 ? 'Expand all' : 'Collapse all'}
                        </button>
                      )
                    }
                  ]
                : []),
              ...(view === 'kanban'
                ? [
                    {
                      key: 'lanes',
                      priority: 60,
                      node: (
                        <Popover>
                          <PopoverTrigger asChild>
                            <button
                              type='button'
                              className={cn(
                                'flex h-8 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium',
                                swimlaneBy
                                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                                  : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                              )}
                            >
                              <Rows3 className='h-3.5 w-3.5' />
                              {swimlaneBy
                                ? `Lanes: ${swimlaneBy === 'collection' ? 'Collection' : 'Owner'}`
                                : 'Lanes'}
                            </button>
                          </PopoverTrigger>
                          <PopoverContent className='w-[180px] p-0' align='start'>
                            <Command>
                              <CommandList>
                                <CommandItem value='none' onSelect={() => setSwimlaneBy(null)}>
                                  None
                                </CommandItem>
                                <CommandItem
                                  value='collection'
                                  onSelect={() => setSwimlaneBy('collection')}
                                >
                                  Collection
                                </CommandItem>
                                <CommandItem value='owner' onSelect={() => setSwimlaneBy('owners')}>
                                  Owner
                                </CommandItem>
                              </CommandList>
                            </Command>
                          </PopoverContent>
                        </Popover>
                      )
                    }
                  ]
                : []),
              ...(onAsk && queue
                ? [
                    {
                      key: 'ask',
                      priority: 50,
                      node: (
                        <button
                          type='button'
                          onClick={() => onAsk({ id: queue.id, name: queue.name })}
                          data-tip='Open Ask AI with a question about this queue'
                          className='flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                          data-queue-ask
                        >
                          <Sparkles className='h-3.5 w-3.5 text-nvr-cyan' />
                          Ask about this queue
                        </button>
                      )
                    }
                  ]
                : []),
              {
                key: 'copy-link',
                priority: 25,
                label: 'Copy link',
                node: <CopyListLinkButton listKey={`queue:${queueId}`} getState={listLinkState} />
              },
              {
                key: 'send-view',
                priority: 20,
                label: 'Send this view',
                node: (
                  <SendViewButton
                    getView={() =>
                      listViewInput(
                        'queue',
                        queueId,
                        `queue:${queueId}`,
                        listLinkState() as unknown as Record<string, unknown>,
                        queueViewSummary()
                      )
                    }
                    describe={() => {
                      const s = queueViewSummary()
                      const name = queue?.name ?? 'This queue'
                      return s ? `${name} — ${s}` : name
                    }}
                  />
                )
              },
              ...(view === 'table'
                ? [
                    {
                      key: 'export',
                      priority: 65,
                      active: csvBusy,
                      node: (
                        <button
                          type='button'
                          onClick={() => void exportCsv()}
                          disabled={csvBusy || !data || (data.total ?? 0) === 0}
                          data-tip='Download the rows on this tab, with these filters and columns, as a spreadsheet (CSV)'
                          aria-label={csvBusy ? 'Exporting to CSV' : 'Export to CSV'}
                          aria-busy={csvBusy || undefined}
                          className='flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                          data-queue-export
                        >
                          {/* Same width while it runs: a spinner, not a longer label. */}
                          {csvBusy ? (
                            <Loader2 className='h-3.5 w-3.5 animate-spin' />
                          ) : (
                            <Download className='h-3.5 w-3.5' />
                          )}
                          Export
                        </button>
                      )
                    }
                  ]
                : []),
              {
                key: 'insights',
                priority: insightsOpen ? 85 : 55,
                active: insightsOpen,
                node: (
                  <button
                    type='button'
                    onClick={() => setInsightsOpen((o) => !o)}
                    aria-expanded={insightsOpen}
                    title='Trends, aging, pace and states'
                    className={cn(
                      'flex h-8 items-center gap-1 rounded-md border px-2.5 text-[12px] font-medium',
                      insightsOpen
                        ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                    )}
                    data-queue-insights-toggle
                  >
                    <BarChart3 className='h-3.5 w-3.5' />
                    Insights
                  </button>
                )
              },
              ...(view === 'table'
                ? [
                    {
                      key: 'columns',
                      priority: 62,
                      node: (
                        <Popover>
                          <PopoverTrigger asChild>
                            <button
                              type='button'
                              className='flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                            >
                              <SlidersHorizontal className='h-3.5 w-3.5' />
                              Columns
                            </button>
                          </PopoverTrigger>
                          {/* Kept inside the screen on a phone: 16 px from every edge, scrolling
                            inside itself when the list is taller than the room left (it opened
                            off the left edge with every label cut, rt8 review). */}
                          <PopoverContent
                            className='max-h-[var(--radix-popover-content-available-height)] w-[min(240px,calc(100vw-2rem))] overflow-y-auto overscroll-contain p-2'
                            align='end'
                            collisionPadding={16}
                            data-queue-columns-chooser=''
                          >
                            <DndContext
                              sensors={sensors}
                              collisionDetection={closestCenter}
                              onDragEnd={handleDragEnd}
                            >
                              <SortableContext
                                items={chooserKeys}
                                strategy={verticalListSortingStrategy}
                              >
                                <div className='space-y-1.5'>
                                  {chooserKeys.map((key) => {
                                    const col = allToggleable.find((c) => c.key === key)
                                    return (
                                      <SortableColumnToggle
                                        key={key}
                                        id={key}
                                        label={typeof col?.header === 'string' ? col.header : key}
                                        checked={effectiveVisible.has(key)}
                                        onCheckedChange={() => handleToggleColumn(key)}
                                      />
                                    )
                                  })}
                                </div>
                              </SortableContext>
                            </DndContext>
                          </PopoverContent>
                        </Popover>
                      )
                    }
                  ]
                : []),
              ...(view === 'table' && bulkActionsEnabled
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
                          data-queue-bulk-mode={bulkMode ? 'on' : 'off'}
                          data-tip={
                            bulkMode
                              ? 'Leave bulk mode — clears the selection and turns row actions back on'
                              : 'Select rows to act on several at once'
                          }
                          className={`flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[12px] font-medium shadow-sm ${
                            bulkMode
                              ? 'border-nvr-cyan bg-nvr-cyan/10 text-slate-800 dark:text-slate-100'
                              : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50 hover:text-slate-700 dark:border-border dark:bg-card dark:text-slate-400 dark:hover:bg-muted'
                          }`}
                        >
                          <ListChecks className='h-3.5 w-3.5' />
                          {bulkMode ? 'Done' : 'Bulk select'}
                        </button>
                      )
                    }
                  ]
                : []),
              ...(view === 'table'
                ? [
                    {
                      key: 'density',
                      priority: 22,
                      label: density === 'compact' ? 'Comfortable rows' : 'Compact rows',
                      node: (
                        <button
                          type='button'
                          onClick={() => {
                            setDensity(density === 'compact' ? 'comfortable' : 'compact')
                          }}
                          aria-label='Row density'
                          title={
                            density === 'compact'
                              ? 'Switch to comfortable rows'
                              : 'Switch to compact rows'
                          }
                          className='flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 bg-white text-slate-500 shadow-sm hover:bg-slate-50 hover:text-slate-700 dark:border-border dark:bg-card dark:text-slate-400 dark:hover:bg-muted'
                        >
                          {density === 'compact' ? (
                            <Rows4 className='h-3.5 w-3.5' />
                          ) : (
                            <Rows2 className='h-3.5 w-3.5' />
                          )}
                        </button>
                      )
                    }
                  ]
                : []),
              ...(view === 'table' && workNextEnabled && visibleRows.length > 0
                ? [
                    {
                      key: 'work-next',
                      priority: 70,
                      node: (
                        <button
                          type='button'
                          onClick={() => startWorkNext()}
                          className='flex h-8 items-center gap-1.5 rounded-md bg-nvr-cyan px-3 text-[12px] font-semibold text-white hover:brightness-110'
                        >
                          <Play className='h-3 w-3 fill-current' />
                          Work Next
                        </button>
                      )
                    }
                  ]
                : [])
            ]}
            trail={
              <>
                {!createCoveredByHost &&
                  creatableCollections.length === 1 &&
                  (newItemLayouts ? (
                    <Popover>
                      <PopoverTrigger asChild>
                        <button
                          type='button'
                          className='flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                        >
                          <Plus className='h-3.5 w-3.5' />
                          New {titleCase(creatableCollections[0])}
                          <ChevronDown className='h-3 w-3 opacity-60' />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align='end' className='w-60 p-1'>
                        <button
                          type='button'
                          onClick={() =>
                            itemNav.open({
                              collection: creatableCollections[0],
                              itemId: 'new',
                              // Same layout the queue opens existing records with.
                              layoutSlug: displayConfig?.item_layout ?? null
                            })
                          }
                          className='flex w-full items-center rounded px-2 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-muted'
                        >
                          {newItemLayouts.active?.create_label ??
                            newItemLayouts.active?.name ??
                            'Default layout'}
                          <span className='ml-auto pl-3 text-[10px] text-slate-400 dark:text-slate-500'>
                            default
                          </span>
                        </button>
                        {newItemLayouts.options.map((l) => (
                          <button
                            key={l.id}
                            type='button'
                            onClick={() =>
                              itemNav.open({
                                collection: creatableCollections[0],
                                itemId: 'new',
                                layoutSlug: l.slug
                              })
                            }
                            className='flex w-full items-center rounded px-2 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-muted'
                          >
                            {l.create_label ?? l.name}
                          </button>
                        ))}
                      </PopoverContent>
                    </Popover>
                  ) : (
                    <button
                      type='button'
                      onClick={() =>
                        itemNav.open({
                          collection: creatableCollections[0],
                          itemId: 'new',
                          // Open a new record on the same layout the queue opens
                          // existing ones with, so creating and reviewing match.
                          layoutSlug: displayConfig?.item_layout ?? null
                        })
                      }
                      className='flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                    >
                      <Plus className='h-3.5 w-3.5' />
                      New {titleCase(creatableCollections[0])}
                    </button>
                  ))}
                {!createCoveredByHost && creatableCollections.length > 1 && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type='button'
                        className='flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                      >
                        <Plus className='h-3.5 w-3.5' />
                        New
                        <ChevronDown className='h-3 w-3 opacity-60' />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent align='end' className='w-56 p-1'>
                      {creatableCollections.map((c) => (
                        <button
                          key={c}
                          type='button'
                          onClick={() =>
                            itemNav.open({
                              collection: c,
                              itemId: 'new',
                              layoutSlug: displayConfig?.item_layout ?? null
                            })
                          }
                          className='flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-muted'
                        >
                          <Plus className='h-3 w-3 opacity-60' />
                          {titleCase(c)}
                        </button>
                      ))}
                    </PopoverContent>
                  </Popover>
                )}
                {!createCoveredByHost && importCollection && navigate && (
                  <ImportFromFileButton
                    collection={importCollection}
                    onParsed={(result, template) =>
                      navigate(`/collections/${importCollection}/new`, {
                        state: { importResult: result, importTemplateId: template.id }
                      })
                    }
                  />
                )}
              </>
            }
          />
        </div>
        {insightsOpen && (
          <div
            className='flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-100 bg-white px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900'
            data-queue-insights
          >
            {/* Wraps on a phone instead of clipping Unowned off-screen (army 9 b08 N-R9-7);
                1px gaps over the border colour draw the dividers on every row. */}
            <div className='nvr-stagger-direct flex max-w-full flex-wrap gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-border dark:bg-border'>
              <StatTile
                label='Total'
                count={stats?.total ?? 0}
                filteredCount={filteredStats ? filteredStats.total : null}
                active={Object.values(filterValues).every(isFilterEmpty) && scope === 'all'}
                isLoading={showLoading}
                {...trendFor('total')}
                onClick={clearAllTileFilters}
              />
              {slaTilesShown && (
                <>
                  <StatTile
                    label='Warning'
                    count={stats?.sla_warning ?? 0}
                    filteredCount={filteredStats ? filteredStats.sla_warning : null}
                    tone='amber'
                    active={filterValues.sla_status === 'warning'}
                    isLoading={showLoading}
                    deltaBadIsUp
                    {...trendFor('sla_warning')}
                    onClick={() => toggleTileFilter('sla_status', 'warning')}
                  />
                  <StatTile
                    label='Breached'
                    count={stats?.sla_breached ?? 0}
                    filteredCount={filteredStats ? filteredStats.sla_breached : null}
                    tone='red'
                    active={filterValues.sla_status === 'breached'}
                    isLoading={showLoading}
                    deltaBadIsUp
                    {...trendFor('sla_breached')}
                    onClick={() => toggleTileFilter('sla_status', 'breached')}
                  />
                </>
              )}
              <StatTile
                label='At Risk'
                breakdown={
                  filteredStats
                    ? atRiskBreakdown(filteredStats.at_risk_by_rule)
                    : atRiskBreakdown(stats?.at_risk_by_rule)
                }
                count={stats?.at_risk ?? 0}
                filteredCount={filteredStats ? filteredStats.at_risk : null}
                tone='red'
                active={filterValues.at_risk === 'yes'}
                isLoading={showLoading}
                deltaBadIsUp
                {...trendFor('at_risk')}
                onClick={() => toggleTileFilter('at_risk', 'yes')}
              />
              <StatTile
                label='Unowned'
                count={stats?.unowned ?? 0}
                filteredCount={filteredStats ? filteredStats.unowned : null}
                active={scope === 'unowned'}
                isLoading={showLoading}
                deltaBadIsUp
                {...trendFor('unowned')}
                onClick={() => {
                  setScope(scope === 'unowned' ? 'all' : 'unowned')
                  setPage(1)
                }}
              />
            </div>
            {agingShown && stats && stats.total > 0 && (
              <div className='flex items-center gap-1 text-[11px]' data-tip='Time in current state'>
                {(
                  [
                    ['0-1d', '0:24', agingShown.d1],
                    ['1-3d', '24:72', agingShown.d3],
                    ['3-7d', '72:168', agingShown.d7],
                    ['7d+', '168:', agingShown.over]
                  ] as Array<[string, string, number]>
                ).map(([label, range, count]) => (
                  <button
                    key={label}
                    type='button'
                    onClick={() => {
                      setFilterValues((prev) => ({
                        ...prev,
                        aging_hours: prev.aging_hours === range ? '' : range
                      }))
                      setPage(1)
                    }}
                    className={cn(
                      'rounded-md border px-2 py-1 tabular-nums transition-colors',
                      filterValues.aging_hours === range
                        ? 'border-nvr-cyan bg-nvr-cyan/10 font-medium text-[#0e7490] dark:text-[#67e8f9]'
                        : 'border-slate-200 text-slate-500 hover:bg-muted dark:border-border dark:text-muted-foreground',
                      count === 0 && 'opacity-45'
                    )}
                  >
                    {label} · {formatNumber(count)}
                  </button>
                ))}
              </div>
            )}
            {burnDown && (
              <span
                data-queue-burndown
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium ${
                  burnDown.dir === 'down'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-400'
                    : burnDown.dir === 'up'
                      ? 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-400'
                      : 'border-slate-200 bg-slate-50 text-slate-500 dark:border-border dark:bg-muted dark:text-muted-foreground'
                }`}
                data-tip='Average net change per day over the last 14 days of snapshots'
              >
                {burnDown.dir === 'down' ? (
                  <>
                    ▼ {Math.abs(burnDown.pace).toFixed(1)}/day — clears in ~{burnDown.days} day
                    {burnDown.days === 1 ? '' : 's'} at this pace
                  </>
                ) : burnDown.dir === 'up' ? (
                  <>▲ Growing {burnDown.pace.toFixed(1)}/day</>
                ) : (
                  <>→ Holding steady</>
                )}
              </span>
            )}

            {stateEntries.length > 0 && (
              <div className='flex min-w-0 flex-wrap items-center gap-1.5'>
                {stateEntries.map(([state, count]) => (
                  <StateChip
                    key={state}
                    label={stateLabel(state)}
                    count={count}
                    filteredCount={filteredStats ? (filteredStats.by_state[state] ?? 0) : null}
                    color={stateMetaByKey[state]?.color ?? null}
                    active={stateFilterList.includes(state)}
                    onClick={() => toggleStateChip(state)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {view !== 'workload' && (
          <QueueTeamStrip
            queueId={queueId}
            right={
              viewersInHeader ? undefined : (
                <ListViewers kind='queue' id={queueId} variant='header' />
              )
            }
          />
        )}
        {view !== 'workload' && (
          <QueueQuickFilters
            defs={quickFilterDefs}
            values={filterValues}
            seededKeys={seededKeys}
            onApply={(patchValues) => {
              setFilterValues((prev) => ({ ...prev, ...patchValues }))
              setPage(1)
            }}
            onClear={() => {
              setFilterValues({ ...seededFiltersRef.current })
              setPage(1)
            }}
            right={queueSummary}
          />
        )}
        <div
          className='flex shrink-0 flex-wrap items-center gap-1.5 border-b border-slate-100 bg-white px-4 py-1.5 dark:border-slate-800 dark:bg-slate-900'
          data-queue-saved-views
        >
          {/* A narrowed (not empty) view says what the viewer's defaults hide —
              the empty state carries its own copy of this. */}
          {(data?.total ?? 0) > 0 && defaultsHiding > 0 && (
            <span
              data-queue-default-hiding={defaultsHiding}
              className='inline-flex h-6 items-center gap-1 rounded-full border border-nvr-cyan/40 bg-nvr-cyan/[0.06] px-2.5 text-[12px] text-slate-700 dark:text-slate-200'
            >
              Your default {defaultsLabel(labelOfFilter)} filter is hiding{' '}
              {defaultsHiding.toLocaleString('en-US')} item{defaultsHiding === 1 ? '' : 's'} ·
              <button
                type='button'
                onClick={showWithoutDefaults}
                className='font-medium text-[#0284a8] underline-offset-2 hover:underline dark:text-nvr-cyan'
              >
                Show all
              </button>
            </span>
          )}
          {/* An owner filter has no quick-filter pill of its own (it usually
              arrives from a profile's "Open in queue"), so say it here. */}
          {Array.isArray(filterValues.owners) && filterValues.owners.length > 0 && (
            <span
              data-queue-owner-filter
              className='inline-flex h-6 items-center gap-1 rounded-full border border-nvr-cyan/40 bg-nvr-cyan/10 pl-2.5 pr-1 text-[12px] text-slate-900 dark:text-white'
            >
              Owner:{' '}
              {(filterValues.owners as string[])
                .map(
                  (id) =>
                    data?.available_values.owners?.find(
                      (o) => String(o.id).toUpperCase() === String(id).toUpperCase()
                    )?.name ?? 'someone'
                )
                .join(', ')}
              <button
                type='button'
                aria-label='Clear the owner filter'
                data-queue-owner-filter-clear
                onClick={() => {
                  setFilterValues((prev) => {
                    const { owners: _drop, ...rest } = prev
                    return rest
                  })
                  setPage(1)
                }}
                className='flex h-4 w-4 items-center justify-center rounded-full text-[10px] hover:bg-black/10 dark:hover:bg-white/10'
              >
                ✕
              </button>
            </span>
          )}
          {!(views?.data ?? []).some((v) => v.is_default) && (
            <button
              type='button'
              onClick={resetToDefault}
              title='Revert to the queue default (filters, columns and sort cleared)'
              className={cn(
                'inline-flex h-6 items-center rounded-full border px-2.5 text-[12px] transition-colors',
                activeViewId == null
                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
              )}
            >
              Default
            </button>
          )}
          {/* Hover-revealed pill actions keep their slot (`invisible`, never
                `hidden`): a pill that WIDENS on hover re-wraps a toolbar that sits
                at capacity (1080p), the cursor lands off the pill, it narrows,
                the row un-wraps — a hover flicker (queue report, 2026-09-11). */}
          {(views?.data ?? []).map((v) => (
            <span
              key={v.id}
              className={cn(
                'group inline-flex h-6 items-center gap-1 rounded-full border px-2.5 text-[12px] transition-colors',
                activeViewId === v.id
                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-slate-900 dark:text-white'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
              )}
            >
              <button
                type='button'
                title={
                  defaultViewId === v.id
                    ? 'Your default view — click to revert to the general default'
                    : 'Set as your default view'
                }
                onClick={() => setDefaultViewMut.mutate(defaultViewId === v.id ? null : v.id)}
                className={cn(
                  'shrink-0',
                  defaultViewId === v.id
                    ? 'text-amber-400'
                    : 'text-slate-300 hover:text-amber-400 dark:text-slate-600'
                )}
              >
                <Star
                  className={cn('h-3 w-3', defaultViewId === v.id && 'fill-current')}
                  aria-label={defaultViewId === v.id ? 'Default view' : 'Set as default'}
                />
              </button>
              <button type='button' onClick={() => applyView(v)}>
                {v.name}
                {v.is_default ? (
                  <span className='ml-1 text-nvr-navy/60 dark:text-nvr-cyan/70'>· default</span>
                ) : (
                  v.is_shared && <span className='ml-1 text-slate-400'>· shared</span>
                )}
              </button>
              {canManageQueueDefault && (
                <button
                  type='button'
                  onClick={() => setQueueDefaultMut.mutate({ viewId: v.id, on: !v.is_default })}
                  title={
                    v.is_default
                      ? 'Queue default — click to unset'
                      : 'Set as the default view for everyone on this queue'
                  }
                  className={cn(
                    'shrink-0',
                    v.is_default
                      ? 'text-nvr-cyan'
                      : 'invisible text-slate-300 hover:text-nvr-cyan group-hover:visible dark:text-slate-600'
                  )}
                  aria-label={v.is_default ? 'Unset queue default' : 'Set queue default'}
                >
                  <Pin className={cn('h-3 w-3', v.is_default && 'fill-current')} />
                </button>
              )}
              {(v.user === userId || isAdmin) && activeViewId === v.id && (
                <button
                  type='button'
                  onClick={() => updateViewMut.mutate(v)}
                  disabled={updateViewMut.isPending}
                  title='Update this view with the current filters, scope and sort'
                  className='shrink-0 text-slate-400 hover:text-nvr-navy disabled:opacity-50 dark:hover:text-nvr-cyan'
                  aria-label={`Update view ${v.name}`}
                  data-view-update-state={
                    updateViewMut.isPending ? 'saving' : viewJustSaved === v.id ? 'saved' : 'idle'
                  }
                >
                  {updateViewMut.isPending && updateViewMut.variables?.id === v.id ? (
                    <Loader2 className='h-3 w-3 animate-spin' />
                  ) : viewJustSaved === v.id ? (
                    <Check
                      className='h-3 w-3 text-emerald-600 dark:text-emerald-400'
                      strokeWidth={3}
                    />
                  ) : (
                    <Save className='h-3 w-3' />
                  )}
                </button>
              )}
              {activeViewId === v.id && (
                <button
                  type='button'
                  onClick={() => toggleViewSub(v.id)}
                  title={
                    viewSubFor(v.id)
                      ? 'Subscribed to new arrivals in this view — click to unsubscribe'
                      : 'Notify me when items enter this view (checked every 5 min)'
                  }
                  className={cn(
                    'shrink-0',
                    viewSubFor(v.id)
                      ? 'text-nvr-cyan'
                      : 'invisible text-slate-300 hover:text-nvr-cyan group-hover:visible dark:text-slate-600'
                  )}
                  aria-label={`Subscribe to view ${v.name}`}
                >
                  <Bell className={cn('h-3 w-3', viewSubFor(v.id) && 'fill-current')} />
                </button>
              )}
              {v.user === userId &&
                (confirmDeleteViewId === v.id ? (
                  <span
                    className='flex shrink-0 items-center gap-1'
                    data-view-delete-confirm={v.id}
                  >
                    <span className='text-red-600 dark:text-red-400'>Delete?</span>
                    <button
                      type='button'
                      onClick={() => deleteViewMut.mutate(v.id)}
                      disabled={deleteViewMut.isPending}
                      className='font-semibold text-red-600 hover:underline disabled:opacity-50 dark:text-red-400'
                      aria-label={`Yes, delete view ${v.name}`}
                    >
                      Yes
                    </button>
                    <button
                      type='button'
                      onClick={() => setConfirmDeleteViewId(null)}
                      className='text-slate-500 hover:underline dark:text-slate-400'
                      aria-label={`Keep view ${v.name}`}
                    >
                      No
                    </button>
                  </span>
                ) : (
                  <button
                    type='button'
                    onClick={() => setConfirmDeleteViewId(v.id)}
                    className='invisible text-slate-400 hover:text-red-500 group-hover:visible'
                    aria-label={`Delete view ${v.name}`}
                  >
                    ×
                  </button>
                ))}
            </span>
          ))}
          <Popover open={saveOpen} onOpenChange={setSaveOpen}>
            <PopoverTrigger asChild>
              <button
                type='button'
                className='text-[12px] font-medium text-slate-400 hover:text-[#00a5cc]'
                data-queue-save-view
              >
                ☆ Save view
              </button>
            </PopoverTrigger>
            <PopoverContent className='w-[240px] p-3' align='end'>
              {(() => {
                const active = views?.data.find((v) => v.id === activeViewId)
                if (!active || (active.user !== userId && !isAdmin)) return null
                return (
                  <button
                    type='button'
                    disabled={updateViewMut.isPending}
                    onClick={() => {
                      updateViewMut.mutate(active)
                      setSaveOpen(false)
                    }}
                    className='mb-2 w-full rounded-md border border-nvr-cyan/40 bg-nvr-cyan/5 px-2 py-1.5 text-[12px] font-medium text-nvr-navy hover:bg-nvr-cyan/10 disabled:opacity-50 dark:text-nvr-cyan'
                  >
                    Update “{active.name}” with current view
                  </button>
                )
              })()}
              <input
                value={saveName}
                onChange={(e) => setSaveName(e.target.value)}
                // Enter saves, like every other name box (army 8 b08-N2).
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  if (saveName.trim() && !saveViewMut.isPending) saveViewMut.mutate()
                }}
                placeholder='View name'
                aria-label='View name'
                className='mb-2 w-full rounded-md border border-slate-200 px-2 py-1.5 text-[12px] focus:border-nvr-cyan focus:outline-none dark:border-border dark:bg-card'
              />
              {/* Sharing a view with everyone is the queue owner's or an
                  administrator's call (army 6 L41) — the server refuses others. */}
              {canManageQueueDefault && (
                <label className='mb-2 flex items-center gap-2 text-[12px] text-slate-600 dark:text-slate-300'>
                  <Checkbox
                    checked={saveShared || saveAsDefault}
                    disabled={saveAsDefault}
                    onCheckedChange={(c) => setSaveShared(c === true)}
                  />
                  Share with everyone
                </label>
              )}
              {canManageQueueDefault && (
                <label className='mb-2 flex items-center gap-2 text-[12px] text-slate-600 dark:text-slate-300'>
                  <Checkbox
                    checked={saveAsDefault}
                    onCheckedChange={(c) => setSaveAsDefault(c === true)}
                  />
                  Set as queue default (everyone starts here)
                </label>
              )}
              {canManageQueueDefault && saveAsDefault && (
                <p className='-mt-1 mb-2 pl-6 text-[11px] text-slate-500 dark:text-slate-400'>
                  Saves columns, sort and totals. Filters stay each person's own.
                </p>
              )}
              <button
                type='button'
                disabled={!saveName.trim() || saveViewMut.isPending}
                onClick={() => saveViewMut.mutate()}
                className='w-full rounded-md bg-nvr-cyan px-2 py-1.5 text-[12px] font-semibold text-white hover:bg-nvr-cyan/90 disabled:opacity-50'
              >
                Save current view
              </button>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      <div ref={scrollRef} className='flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-4 pt-3'>
        {/* A failed read (list timeout, busy server) says so with Retry above
            the table — never "Nothing in this queue" for a list that did not load. */}
        {itemsFailed && (
          <ListLoadError error={itemsError} onRetry={() => void refetchItems()} className='mb-3' />
        )}
        {filterSentenceText && (
          <p
            data-filter-sentence
            data-tip={filterSentenceText}
            aria-live='polite'
            className='mb-1.5 shrink-0 truncate px-0.5 text-[11.5px] text-slate-500 dark:text-slate-400'
          >
            {filterSentenceText}
          </p>
        )}
        {view === 'table' ? (
          <>
            {/* Stretch row: the table card fills the remaining height and
                scrolls internally (DataTable fillHeight). */}
            <div className='flex min-h-0 flex-1'>
              <div
                ref={rowChanges.rootRef}
                className={cn(
                  'relative min-w-0 flex-1 transition-opacity duration-200',
                  isRefetching && 'pointer-events-none opacity-60'
                )}
                aria-busy={isRefetching || undefined}
              >
                {/* #10 — an import or bulk change: one pill over the table, never in the toolbar. */}
                {liveBurst.label && (
                  <LiveBurstPill
                    label={liveBurst.label}
                    onShow={showLiveChanges}
                    className='bottom-28'
                  />
                )}
                {loadElapsed != null && (
                  <span className='nvr-slide-up-centered absolute left-1/2 top-6 z-[6] -translate-x-1/2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-600 shadow-lg dark:border-border dark:bg-card dark:text-slate-300'>
                    {queueSlow.text ?? 'Still working'} — {loadElapsed}s
                  </span>
                )}
                <DataTable<QueueItemRow>
                  fillHeight
                  enterKey={enterKeyRef.current}
                  density={density}
                  minBodyHeight={360}
                  columns={columns}
                  rows={steadyItems.rows}
                  rowKey={(row) => `${row.collection}:${row.item_id}`}
                  total={data?.total ?? 0}
                  page={page}
                  limit={limit}
                  isLoading={showLoading}
                  onPageChange={setPage}
                  onRowClick={(row) => openItem(row)}
                  // One Tab stop per list, arrow keys between rows, Enter opens the
                  // focused row (army 11 N10).
                  onRowFocus={(row) => setHighlightedId(rowId(row))}
                  activeRowKey={highlightedId}
                  rowAriaLabel={(row) => row.label || undefined}
                  rowDragProps={(row) => ({
                    ...askDrag({ collection: row.collection, id: row.item_id }),
                    ...rowIntent.record(row.collection, row.item_id)
                  })}
                  onRowContextMenu={(row, e) => {
                    e.preventDefault()
                    setRowCtxMenu({ x: e.clientX, y: e.clientY, row })
                  }}
                  rowTitle={(row) => {
                    const lock = rowLocks.get(rowId(row))
                    return (
                      (rowGone(rowId(row)) ? GONE_ROW_TITLE : undefined) ??
                      (rowMovingTo(rowId(row)) != null
                        ? movingRowTitle(rowMovingTo(rowId(row)) as string)
                        : undefined) ??
                      rowChanges.titleFor(rowId(row)) ??
                      (lock && !lock.is_mine ? lockLabel(lock) : undefined) ??
                      (isPickerExcluded(row.collection, row.item_id)
                        ? PICKER_EXCLUDED_TITLE
                        : undefined)
                    )
                  }}
                  rowClassName={(row) =>
                    cn(
                      rowHighlight(row),
                      isPickerExcluded(row.collection, row.item_id) && PICKER_EXCLUDED_ROW_CLASS,
                      rowGone(rowId(row)) && GONE_ROW_CLASS
                    )
                  }
                  emptyMessage={
                    itemsFailed ? (
                      <span className='sr-only'>The list did not load.</span>
                    ) : (
                      <EmptyState
                        icon={Inbox}
                        title={
                          data?.empty?.reason === 'not_permitted'
                            ? 'You cannot read this queue’s records'
                            : data?.empty?.reason === 'scope_mine'
                              ? 'Nothing waiting on you'
                              : data?.empty?.reason === 'filters'
                                ? 'No records match these filters'
                                : 'Nothing in this queue'
                        }
                        detail={
                          data?.empty?.reason === 'filters' && defaultsHiding > 0
                            ? `Your default ${defaultsLabel(labelOfFilter)} filter is hiding ${defaultsHiding.toLocaleString('en-US')} item${defaultsHiding === 1 ? '' : 's'} here.`
                            : data?.empty?.reason === 'filters'
                              ? scope !== 'all'
                                ? 'Your filters and the current tab leave nothing to show. Widen a filter or look across all items.'
                                : 'Widen or clear a filter to see more of the queue.'
                              : (data?.empty?.message ??
                                'Records land here when they match the queue sources — a state change or new record can appear at any moment.')
                        }
                        action={
                          data?.empty?.reason === 'filters' ? (
                            <div className='flex items-center justify-center gap-2'>
                              {defaultsHiding > 0 && (
                                <button
                                  type='button'
                                  onClick={showWithoutDefaults}
                                  className='h-7 rounded-md bg-nvr-cyan px-2.5 text-[12px] font-semibold text-white hover:brightness-105'
                                  data-queue-empty-defaults
                                >
                                  Show all {defaultsHiding.toLocaleString('en-US')}
                                </button>
                              )}
                              <button
                                type='button'
                                onClick={() => {
                                  // Restricted scopes stay: the server applies
                                  // them anyway, and the chip says so.
                                  const keep: Record<string, string | string[]> = {}
                                  for (const [k, v] of Object.entries(seededFiltersRef.current)) {
                                    if (allowedValuesByPath[k.slice('extra.'.length)]?.length)
                                      keep[k] = v
                                  }
                                  setFilterValues(keep)
                                  setPage(1)
                                }}
                                className='h-7 rounded-md border border-slate-200 bg-white px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                                data-queue-empty-clear
                              >
                                Clear filters
                              </button>
                              {scope !== 'all' && (
                                <button
                                  type='button'
                                  onClick={() => {
                                    setScope('all')
                                    setPage(1)
                                  }}
                                  className='h-7 rounded-md border border-slate-200 bg-white px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
                                  data-queue-empty-all
                                >
                                  Show all items
                                </button>
                              )}
                            </div>
                          ) : undefined
                        }
                      />
                    )
                  }
                  sort={sort}
                  onSortChange={(next) => {
                    setSort(next)
                    setPage(1)
                  }}
                  filterDefs={filterDefs}
                  filterValues={filterValues}
                  onFilterChange={(key, value) => {
                    setFilterValues((prev) => ({ ...prev, [key]: value }))
                    setPage(1)
                  }}
                  rowGroups={rowGroups ?? undefined}
                  collapsedGroups={collapsedGroups}
                  onToggleGroup={toggleGroup}
                  selectedIds={bulkActionsEnabled && bulkMode ? selectedIds : undefined}
                  onSelectionChange={bulkActionsEnabled && bulkMode ? setSelectedIds : undefined}
                  hideFilterRow
                  nowrapCells
                  columnPins={effectivePins}
                  // Same give-way order as the record list on a narrow desktop: Owners
                  // first, then data columns, then State; Actions last.
                  pinKeepRank={queuePinKeepRank}
                  pinRightShare={0.45}
                  onColumnPinChange={(key, pin) => {
                    setColumnPins((prev) => {
                      const next = { ...(prev ?? effectivePins) }
                      if (pin) next[key] = pin
                      else delete next[key]
                      return next
                    })
                  }}
                  columnFilterRow
                  hScrollProxy
                  totalsRow={totalsRow}
                  footer={
                    <RowHighlightLegend
                      collections={sourceCollections}
                      selectedIds={String(filterValues.at_risk_rule ?? '')
                        .split(',')
                        .map((v) => Number(v))
                        .filter((n) => Number.isFinite(n) && n > 0)}
                      onToggle={(rule) => {
                        const value = rule.ids.join(',')
                        setFilterValues((prev) => ({
                          ...prev,
                          at_risk_rule: prev.at_risk_rule === value ? '' : value
                        }))
                        setPage(1)
                      }}
                      className='shrink-0 border-t border-slate-100 bg-white px-3 py-1.5 dark:border-slate-800 dark:bg-slate-900'
                    />
                  }
                />
              </div>
            </div>
          </>
        ) : view === 'kanban' ? (
          <QueueKanbanBoard
            items={items}
            onCardClick={(row) => openItem(row)}
            onDrop={(item, targetState) => transitionMut.mutate({ item, targetState })}
            onClaim={(row) => claimMut.mutate(row)}
            onRelease={(row) => releaseMut.mutate(row)}
            swimlaneBy={swimlaneBy}
            stateLabels={stateLabelByKey}
            laneLabel={swimlaneBy === 'collection' ? collectionLabel : undefined}
            claimsEnabled={claimsEnabled}
            onDraggingChange={(d) => {
              draggingRef.current = d
            }}
          />
        ) : (
          <QueueWorkloadView queueId={queueId} />
        )}
      </div>

      {bulkActionsEnabled && bulkMode && (
        <QueueBulkBar
          count={selectedIds.length}
          claimsEnabled={claimsEnabled}
          showClaim={builtinGate('claim')}
          showRelease={builtinGate('release')}
          showTransition={builtinGate('transition')}
          states={statesInPipelineOrder(data?.available_values.state ?? []).map((s) => ({
            value: s,
            label: stateLabel(s)
          }))}
          busy={bulkBusy}
          onClaim={() =>
            runBulk('Claim', (row) =>
              client.request(
                post(`/queues/${queueId}/claim`, {
                  source_collection: row.collection,
                  item_id: row.item_id
                })
              )
            )
          }
          onRelease={() =>
            runBulk('Release', (row) =>
              client.request(
                post(`/queues/${queueId}/release`, {
                  source_collection: row.collection,
                  item_id: row.item_id
                })
              )
            )
          }
          onTransition={(state) => runBulk('Transition', (row) => performTransition(row, state))}
          onClear={() => setSelectedIds([])}
          onActionIntent={() => setSelCheckAll(true)}
          figures={
            <SelectionFigures
              tone='light'
              total={selectedIds.length}
              sums={selSums.sums}
              known={selSums.known}
              noun='row'
              labelOf={(k) => {
                const c = columns.find((x) => x.key === k)
                return c ? columnHeaderText(c) : k
              }}
              format={(k, v) => {
                const fmt = formatConfigFor(k.slice('extra.'.length))
                return formatTotal(v, 'sum', (fmt?.type === 'number' ? fmt : null) as never)
              }}
            />
          }
          notices={
            <BulkSelectionNotices
              tone='light'
              framed
              total={selectedIds.length}
              open={selOpen}
              changed={selChangedRows}
              labelOf={(k) => items.find((r) => rowId(r) === k)?.label ?? null}
              onSkip={(keys) => setSelectedIds((s) => s.filter((k) => !keys.includes(k)))}
              onAcknowledgeChanged={(keys) => {
                selPicks.restamp(keys)
                selMarks.clear(keys)
              }}
              onOpenRecord={({ collection, id }) =>
                window.open(itemNav.urlFor({ collection, itemId: id }), '_blank', 'noopener')
              }
            />
          }
        >
          {selectedIds.length >= 2 && (
            <button
              type='button'
              onClick={() => {
                const r = openInTabs(
                  items
                    .filter((x) => selectedIds.includes(rowId(x)) && x.collection !== 'tasks')
                    .map((x) => itemNav.urlFor(rowTarget(x)))
                )
                if (r.blocked > 0 || r.capped > 0) toast.warning(openInTabsMessage(r))
                else toast.success(openInTabsMessage(r))
              }}
              data-bulk-open-tabs
              title={`Open the selected records in new tabs (up to ${OPEN_IN_TABS_CAP})`}
              className='h-8 rounded-md border border-white/20 px-3 text-[12.5px] font-medium hover:bg-white/10 dark:border-border dark:hover:bg-muted'
            >
              Open in tabs
            </button>
          )}
          {/* Move / Send Back with one note — the list bar's flow (2026-11-09). */}
          {builtinGate('transition') &&
            (() => {
              const picked = items.filter(
                (r) => selectedIds.includes(rowId(r)) && r.collection !== 'tasks'
              )
              const kinds = [...new Set(picked.map((r) => r.collection))]
              return picked.length > 0 ? (
                <QueueBulkMove
                  collection={kinds.length === 1 ? kinds[0] : null}
                  ids={picked.map((r) => r.item_id)}
                  disabled={bulkBusy}
                  onDone={() => {
                    setSelectedIds([])
                    void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
                  }}
                />
              ) : null
            })()}
          <BulkActionButtons
            targets={items
              .filter((r) => selectedIds.includes(rowId(r)) && r.collection !== 'tasks')
              .map((r) => ({ collection: r.collection, id: r.item_id, label: r.label }))}
            enabledKeys={displayConfig?.bulk_action_keys ?? null}
            tone='light'
            disabled={bulkBusy}
            onDone={(r) => {
              if (r.failed === 0) setSelectedIds([])
              void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })
            }}
          />
          {/* The list bar's Update Field, with the same form rules (army 11 N11). */}
          {builtinGate('update-field') && (
            <BulkFieldUpdateButton
              targets={items
                .filter((r) => selectedIds.includes(rowId(r)) && r.collection !== 'tasks')
                .map((r) => ({ collection: r.collection, id: r.item_id }))}
              disabled={bulkBusy}
              onDone={() => void qc.invalidateQueries({ queryKey: ['queue-items', queueId] })}
              className='rounded-md px-2.5 py-1 text-[12px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-muted'
            />
          )}
          {/* The list bar's Compare (2–3 records of one kind) and Message… (army 11 N11). */}
          {builtinGate('compare') && (
            <BulkCompareButton
              targets={items
                .filter((r) => selectedIds.includes(rowId(r)) && r.collection !== 'tasks')
                .map((r) => ({ collection: r.collection, id: r.item_id }))}
              renderValue={(rels, f, v, m) =>
                compareCell(
                  items.find((r) => selectedIds.includes(rowId(r)))?.collection ?? '',
                  rels,
                  f,
                  v,
                  m
                )
              }
              disabled={bulkBusy}
              className='rounded-md px-2.5 py-1 text-[12px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-muted'
            />
          )}
          {builtinGate('message') && (
            <BulkMessageButton
              targets={items
                .filter((r) => selectedIds.includes(rowId(r)) && r.collection !== 'tasks')
                .map((r) => ({ collection: r.collection, id: r.item_id }))}
              disabled={bulkBusy}
              className='rounded-md px-2.5 py-1 text-[12px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-muted'
            />
          )}
        </QueueBulkBar>
      )}

      {drillStack?.length ? (
        <RecordDrilldownSheet
          collection={drillStack[0].collection}
          itemId={drillStack[0].itemId}
          layoutId={drillStack[0].layoutId}
          rootLayoutSlug={drillStack[0].rootLayoutSlug}
          width={drillStack[0].width}
          title={drillStack[0].title}
          stack={drillStack}
          onPush={(target) => drill.push([...drillStack, target])}
          onPop={() => drill.back()}
          // Explicit dismissal unwinds every level in one go.
          onClose={() => drill.back(drillStack.length)}
          onOpenRecord={openFromSheet}
        />
      ) : null}

      {rowCtxMenu &&
        createPortal(
          <div
            style={{
              position: 'fixed',
              left: Math.min(rowCtxMenu.x, window.innerWidth - 200),
              top: Math.min(rowCtxMenu.y, window.innerHeight - 260),
              zIndex: 125
            }}
            className='w-48 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-xl dark:border-slate-700 dark:bg-slate-900'
            onMouseDown={(e) => e.stopPropagation()}
            data-queue-row-menu
          >
            {[
              { label: 'Open', run: () => openItem(rowCtxMenu.row) },
              {
                label: 'Open full record',
                run: () => openItemPage(rowCtxMenu.row)
              },
              { label: 'Peek', run: () => setSheetItem(rowCtxMenu.row) },
              ...(claimsEnabled
                ? [
                    rowCtxMenu.row.claimed_by?.id === userId
                      ? { label: 'Release claim', run: () => releaseMut.mutate(rowCtxMenu.row) }
                      : { label: 'Claim', run: () => claimMut.mutate(rowCtxMenu.row) }
                  ]
                : []),
              // The friendly id (PW26-76166), never the row id (army 6 M52);
              // a record with no number has nothing to copy.
              ...(copyIdText(rowCtxMenu.row)
                ? [
                    {
                      label: 'Copy ID',
                      run: () =>
                        void navigator.clipboard?.writeText(copyIdText(rowCtxMenu.row) ?? '')
                    }
                  ]
                : []),
              {
                label: 'Copy link',
                run: () =>
                  void navigator.clipboard?.writeText(
                    `${window.location.origin}${itemNav.urlFor(rowTarget(rowCtxMenu.row))}`
                  )
              },
              // Custom actions (#125): the record's registered actions, right here.
              ...customActionsFor(rowCtxMenu.row.collection).map((a) => ({
                label: a.label,
                run: () => runCustomAction(a, rowCtxMenu.row)
              }))
            ].map((a) => (
              <button
                key={a.label}
                type='button'
                onClick={() => {
                  a.run()
                  setRowCtxMenu(null)
                }}
                className='block w-full truncate px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
              >
                {a.label}
              </button>
            ))}
            {rowCtxMenu.row.collection !== 'tasks' && (
              <div className='mt-1 border-t border-slate-100 pt-1 dark:border-border/60'>
                <p className='px-3 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-400'>
                  Triage labels
                </p>
                {triageLabels.slice(0, 8).map((l) => {
                  const active = (rowCtxMenu.row.labels ?? []).includes(l)
                  return (
                    <button
                      key={l}
                      type='button'
                      onClick={() => {
                        toggleTriageLabel(rowCtxMenu.row, l)
                        setRowCtxMenu(null)
                      }}
                      className='flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                    >
                      <span
                        className={
                          active
                            ? 'h-1.5 w-1.5 rounded-full bg-violet-500'
                            : 'h-1.5 w-1.5 rounded-full border border-slate-300 dark:border-slate-600'
                        }
                      />
                      {l}
                    </button>
                  )
                })}
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    const input = (e.target as HTMLFormElement).elements.namedItem(
                      'newlabel'
                    ) as HTMLInputElement
                    const v = input.value.trim()
                    if (v) {
                      toggleTriageLabel(rowCtxMenu.row, v)
                      setRowCtxMenu(null)
                    }
                  }}
                  className='px-3 py-1'
                >
                  <input
                    name='newlabel'
                    placeholder='＋ New label…'
                    maxLength={60}
                    className='h-6 w-full rounded border border-slate-200 bg-transparent px-1.5 text-[11.5px] dark:border-border'
                    onMouseDown={(e) => e.stopPropagation()}
                  />
                </form>
              </div>
            )}
          </div>,
          document.body
        )}

      {aggDrill &&
        createPortal(
          <AggregateDrillPanel
            queueId={queueId}
            drill={aggDrill}
            onClose={() => setAggDrill(null)}
            onOpenRecord={(collection, id) => {
              setAggDrill(null)
              itemNav.open({ collection, itemId: id, layoutSlug: null })
            }}
          />,
          document.body
        )}
      <QueueItemSheet
        item={sheetItem}
        stateLabels={stateLabelByKey}
        collectionLabel={collectionLabel}
        claimsEnabled={claimsEnabled}
        columnFormats={mergedColumnFormats}
        extraMeta={queue?.extra_field_meta}
        fieldLabel={(field) => aliasFor(`extra.${field}`, formatColumnHeader(field))}
        width={displayConfig?.sheet_width}
        itemLayout={displayConfig?.item_layout}
        onOpenRecord={(row) => openItemPage(row as QueueItemRow)}
        onOpenChange={(open) => {
          if (!open) {
            setSheetItem(null)
            setWorkNext(false)
          }
        }}
        onClaim={(row) => claimMut.mutate(row as QueueItemRow)}
        onRelease={(row) => releaseMut.mutate(row as QueueItemRow)}
        workNextActive={workNext}
        onNext={() => sheetItem && startWorkNext(sheetItem)}
        refetchItems={() => qc.invalidateQueries({ queryKey: ['queue-items', queueId] })}
      />
      {transitionNote.dialog}
    </div>
  )
}

// ─── Drillable aggregates (#394) ─────────────────────────────────────────────
// The rows behind an aggregate cell — fetched on open, capped 200 server-side.
function AggregateDrillPanel({
  queueId,
  drill,
  onClose,
  onOpenRecord
}: {
  queueId: string
  drill: { row: QueueItemRow; path: string; value: string }
  onClose: () => void
  onOpenRecord: (collection: string, id: string) => void
}) {
  const client = useNivaroClient()
  const { data, isLoading } = useQuery<{
    rows: Array<{ id: string | number; leaf_value: unknown; label: string }>
    target: string | null
    value: unknown
  }>({
    queryKey: ['queue-agg-rows', queueId, drill.row.collection, drill.row.item_id, drill.path],
    queryFn: () =>
      client
        .request<{
          data: {
            rows: Array<{ id: string | number; leaf_value: unknown; label: string }>
            target: string | null
            value: unknown
          }
        }>(
          get(`/queues/${queueId}/aggregate-rows`, {
            collection: drill.row.collection,
            item_id: drill.row.item_id,
            path: drill.path
          })
        )
        .then((r) => r.data)
  })
  return (
    <div
      className='fixed inset-0 z-[130] flex items-center justify-center bg-black/30 p-6'
      onClick={onClose}
    >
      <div
        className='max-h-[70vh] w-[480px] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-2xl dark:border-border dark:bg-card'
        onClick={(e) => e.stopPropagation()}
      >
        <div className='mb-2 flex items-start justify-between gap-3'>
          <div>
            <p className='text-[13px] font-semibold'>{drill.row.label}</p>
            <p className='text-[11.5px] text-muted-foreground'>
              {formatColumnHeader(drill.path)} = <span className='tabular-nums'>{drill.value}</span>{' '}
              — the rows behind this number
            </p>
          </div>
          <button
            type='button'
            onClick={onClose}
            className='rounded-md px-2 py-1 text-[12px] text-slate-400 hover:bg-muted'
          >
            ✕
          </button>
        </div>
        {isLoading ? (
          <p className='py-6 text-center text-[12.5px] text-slate-400'>Loading…</p>
        ) : (data?.rows ?? []).length === 0 ? (
          <p className='py-6 text-center text-[12.5px] text-slate-400'>
            No contributing rows resolved.
          </p>
        ) : (
          <ul className='divide-y divide-slate-100 dark:divide-border/60'>
            {data?.rows.map((r) => (
              <li key={String(r.id)} className='flex items-center justify-between gap-3 py-1.5'>
                <button
                  type='button'
                  onClick={() => data.target && onOpenRecord(data.target, String(r.id))}
                  className='min-w-0 truncate text-left text-[12.5px] underline decoration-dotted underline-offset-2 hover:text-nvr-navy dark:hover:text-nvr-cyan'
                >
                  {r.label}
                </button>
                <span className='shrink-0 tabular-nums text-[12px] text-slate-600 dark:text-slate-300'>
                  {r.leaf_value == null ? '—' : String(r.leaf_value)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
