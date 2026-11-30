import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, FileDiff, Loader2, Paperclip, Upload } from 'lucide-react'
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { toast } from 'sonner'
import { useItemEditAuth, useNivaroClient } from '../../context'
import { del, get, post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { queryKeys } from '../../lib/query-keys'
import { sanitizeHtml } from '../../lib/sanitize-html'
import { useUnsavedWork } from '../../lib/unsaved-work'
import { useStartsOpen } from '../../lib/use-starts-open'
import { titleCase } from '../../lib/utils'
import {
  type DocumentApplySelection,
  DocumentAutofillButton
} from '../import/DocumentAutofillButton'
import { FieldRenderer } from '../item-edit/FieldRenderer'
import { useFileDownload } from '../item-edit/file-download'
import { evalClientFormula } from '../item-edit/InlineTableField'
import {
  computeLiveRollup,
  isDerivedForRecord,
  matchesRollupFilter,
  parseRollupParentFilter,
  parseRollupSources
} from '../item-edit/live-rollups'
import type { O2MStagingCtx } from '../item-edit/O2MStagingContext'
import {
  LiveRowsContext,
  O2MStagingContext,
  useLiveRows,
  useLocalLiveRows
} from '../item-edit/O2MStagingContext'
import type { CMSField, CMSRelation } from '../item-edit/types'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '../ui/sheet'
import { Skeleton } from '../ui/skeleton'
import { Textarea } from '../ui/textarea'
import { AddendumCompare } from './AddendumCompare'
import { AddendumLinesDiff } from './AddendumLinesDiff'
import {
  type DraftChanges,
  draftHasWork,
  draftProposes,
  missingRequiredChanges,
  proposedFieldChanges,
  proposedLineChanges
} from './addendum-draft'
import { type AddendumAmounts, resolveAddendumAmounts } from './addendum-summary'

interface AddendumLayout {
  id: number
  name: string
  layout_type: string
  workflow_template_id: string | null
  single_active_addendum?: boolean | number
}

interface LayoutAssignment {
  field: string
  label_override: string | null
  is_visible: boolean | number
  sort: number
  overrides: Record<string, unknown> | string | null
}

interface Addendum {
  id: string
  title: string
  description: string | null
  status: string
  data: Record<string, unknown> | null
  workflow_template_id: string | null
  created_at: string
  cost_impact: number | null
  timeline_impact_days: number | null
  created_by: string | null
  approved_by: string | null
  approved_at: string | null
  previous_amount: number | null
  new_amount: number | null
  attachments: string[] | null
  /** Set on rows imported from the previous system — read-only history, never reverted. */
  legacy_id?: number | null
  /** Its pipeline's current state (GET /addendums/:collection/:itemId). */
  workflow_state?: { key: string; label: string; color: string | null } | null
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

/** Minimal HTML sanitizer for stored rich-text: drops active elements,
 *  on* handlers and javascript: URLs. Rich text here is internal-authored,
 *  but the create form's plain textarea also feeds description — never
 *  render that raw. */
const stripTags = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

function costImpactChip(v: number | null | undefined) {
  const n = Number(v)
  if (!v || Number.isNaN(n) || n === 0) return null
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums',
        n > 0
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
          : 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400'
      )}
    >
      {n > 0 ? '+' : '−'}
      {usd.format(Math.abs(n))}
    </span>
  )
}

/** Previous / New / Change for the addendum's money figure, as one meta strip. */
function AmountSummary({ amounts }: { amounts: AddendumAmounts }) {
  const { previous, next, change } = amounts
  const moved = change != null && change !== 0
  const cells: Array<{ label: string; value: ReactNode; className: string }> = [
    {
      label: 'Previous',
      value: previous == null ? '—' : usd.format(previous),
      className: 'text-slate-500 dark:text-slate-400'
    },
    {
      label: 'New',
      value: next == null ? '—' : usd.format(next),
      className: 'font-semibold text-foreground'
    },
    {
      label: 'Change',
      value:
        change == null
          ? '—'
          : moved
            ? `${change > 0 ? '+' : '−'}${usd.format(Math.abs(change))}`
            : 'No change',
      className: !moved
        ? 'text-slate-500 dark:text-slate-400'
        : change > 0
          ? 'font-semibold text-emerald-600 dark:text-emerald-400'
          : 'font-semibold text-red-600 dark:text-red-400'
    }
  ]
  return (
    <div className='flex flex-wrap items-start gap-x-8 gap-y-2'>
      {cells.map((c) => (
        <div key={c.label} className='min-w-0'>
          <p className={cn('text-[13px] leading-5 tabular-nums', c.className)}>{c.value}</p>
          <p className='text-[11px] leading-4 text-slate-400 dark:text-slate-500'>{c.label}</p>
        </div>
      ))}
    </div>
  )
}

/** Label / value list shared by every block of an expanded addendum. */
const DETAIL_DL =
  'grid grid-cols-1 items-baseline text-[12.5px] sm:grid-cols-[140px_minmax(0,1fr)] sm:gap-x-6 sm:gap-y-2.5'
const DETAIL_DT = 'text-[12px] text-slate-500 dark:text-slate-400'
const DETAIL_DD = 'mb-2.5 min-w-0 text-slate-700 sm:mb-0 dark:text-slate-200'

// ─── Helpers ───────────────────────────────────────────────────────────────────

function cn(...classes: (string | undefined | false | null)[]) {
  return classes.filter(Boolean).join(' ')
}

const STATUS_STYLES: Record<string, { badge: string; dot: string }> = {
  draft: {
    badge: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
    dot: 'bg-slate-400'
  },
  review: {
    badge: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
    dot: 'bg-amber-400'
  },
  approved: {
    badge: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400',
    dot: 'bg-emerald-500'
  },
  rejected: {
    badge: 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400',
    dot: 'bg-red-500'
  },
  reverted: {
    badge: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-400',
    dot: 'bg-amber-500'
  }
}

/** Money-grade comparison: a live sum of floats never exactly equals a stored
 *  decimal, so compare at cent precision or every total shows a +$0.00 delta. */
const sameToCents = (a: unknown, b: unknown): boolean =>
  Math.round(Number(a) * 100) === Math.round(Number(b) * 100)

/** Decorates a rollup field with its live total so FieldRenderer can show the
 *  original, the new figure and the difference. Returns the field untouched
 *  when there is nothing to compare — no live rows, or an unmoved total. */
function withLiveDelta(
  meta: CMSField,
  current: unknown,
  liveRows: ReturnType<typeof useLiveRows>
): CMSField {
  if (!liveRows || meta.computed_type !== 'rollup' || !meta.computed_formula) return meta
  const live = computeLiveRollup(parseRollupSources(meta.computed_formula), liveRows.rows)
  if (live === null) return meta
  if (current !== null && current !== undefined && sameToCents(current, live)) return meta
  return {
    ...meta,
    options: {
      ...((meta.options as Record<string, unknown> | null) ?? {}),
      __live_delta: { original: current, live }
    }
  }
}

// ─── DeltaAmountField ─────────────────────────────────────────────────────────
// Delta-style addendum entry: the reviewer types the amount to increase/decrease
// BY (negative decreases); the proposed value stored is current + delta, and
// the strip previews Current → New total live.

function DeltaAmountField({
  current,
  value,
  onChange,
  currentLabel,
  newLabel
}: {
  current: number
  value: unknown
  onChange: (v: unknown) => void
  currentLabel?: string
  newLabel?: string
}) {
  const [text, setText] = useState(() => {
    const v = Number(value)
    if (!Number.isFinite(v) || Math.round(v * 100) === Math.round(current * 100)) return ''
    return String(Math.round((v - current) * 100) / 100)
  })
  const delta = text.trim() === '' ? 0 : Number(text)
  const validDelta = Number.isFinite(delta)
  const proposed = validDelta ? Math.round((current + delta) * 100) / 100 : current
  const fmt = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
  return (
    <div className='space-y-1.5'>
      <div className='flex items-center gap-0'>
        <span className='flex h-9 items-center rounded-l-md border border-r-0 border-slate-200 bg-slate-50 px-2.5 text-[13px] text-slate-500 dark:border-border dark:bg-muted'>
          $
        </span>
        <Input
          value={text}
          onChange={(e) => {
            const t = e.target.value
            setText(t)
            const d = t.trim() === '' ? 0 : Number(t)
            if (!Number.isFinite(d)) return
            onChange(Math.round((current + d) * 100) / 100)
          }}
          placeholder='Negative numbers to decrease'
          className='h-9 rounded-l-none text-[13px]'
        />
      </div>
      <p className='text-[12px]'>
        <span className='font-medium text-slate-600 dark:text-slate-300'>
          {currentLabel ?? 'Current REQ Amount'}:
        </span>{' '}
        <span className='tabular-nums text-slate-700 dark:text-slate-200'>{fmt(current)}</span>
        <span className='mx-2 text-slate-300'>·</span>
        <span className='font-medium text-slate-600 dark:text-slate-300'>
          {newLabel ?? 'New REQ Total'}:
        </span>{' '}
        <span
          className={
            'tabular-nums font-semibold ' +
            (proposed > current
              ? 'text-emerald-600 dark:text-emerald-400'
              : proposed < current
                ? 'text-red-600 dark:text-red-400'
                : 'text-slate-700 dark:text-slate-200')
          }
        >
          {fmt(proposed)}
        </span>
        {!validDelta && <span className='ml-2 text-[11px] text-red-500'>Enter a number</span>}
      </p>
    </div>
  )
}

// ─── ProposedChangesForm ───────────────────────────────────────────────────────
// Isolated so title/description keystrokes don't re-render FieldRenderers.

const ProposedChangesForm = memo(function ProposedChangesForm({
  configuredFields,
  fieldMap,
  formData,
  onFieldChange,
  relations,
  collection,
  prefillParentId,
  parentData
}: {
  configuredFields: LayoutAssignment[]
  fieldMap: Record<string, CMSField>
  formData: Record<string, unknown>
  onFieldChange: (field: string, value: unknown) => void
  relations: CMSRelation[]
  collection: string
  prefillParentId: string
  parentData?: Record<string, unknown>
}) {
  // The addendum's own grid publishes its staged rows into the record form's
  // LiveRowsContext, so a rollup on the amendment can be totalled from the
  // lines being proposed — and shown as original → new, since the difference
  // is the whole point of the amendment.
  const liveRows = useLiveRows()

  if (configuredFields.length === 0) {
    return (
      <div className='rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-6 text-center dark:border-border dark:bg-muted/30'>
        <p className='text-[12px] text-slate-400 dark:text-slate-500'>
          No fields configured for addendum. Set up the field list in Data Model → Layouts →
          Addendum Form.
        </p>
      </div>
    )
  }
  return (
    <div className='border-t border-slate-100 dark:border-border pt-3'>
      <p className='mb-3 text-[11px] font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500'>
        Proposed changes
      </p>
      <div className='space-y-3'>
        {configuredFields.map((a) => {
          const meta = fieldMap[a.field]
          const label = a.label_override ?? titleCase(meta?.field ?? a.field)
          if (!meta) {
            return (
              <div key={a.field}>
                <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                  {label}
                </Label>
                <Input
                  value={String(formData[a.field] ?? '')}
                  onChange={(e) => onFieldChange(a.field, e.target.value)}
                  className='h-8 text-[12px]'
                />
              </div>
            )
          }
          // Delta entry (overrides.options.entry_mode = 'delta'): type the
          // change, not the new total.
          const aOv =
            typeof a.overrides === 'string'
              ? (() => {
                  try {
                    return JSON.parse(a.overrides) as Record<string, unknown>
                  } catch {
                    return {}
                  }
                })()
              : ((a.overrides ?? {}) as Record<string, unknown>)
          const aOvOpts = (aOv.options ?? {}) as Record<string, unknown>
          if (aOvOpts.entry_mode === 'delta') {
            const cur = Number(parentData?.[a.field] ?? 0)
            return (
              <div key={a.field}>
                <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                  {label}
                </Label>
                <DeltaAmountField
                  current={Number.isFinite(cur) ? cur : 0}
                  value={formData[a.field]}
                  onChange={(v) => onFieldChange(a.field, v)}
                  currentLabel={
                    typeof aOvOpts.current_label === 'string' ? aOvOpts.current_label : undefined
                  }
                  newLabel={typeof aOvOpts.new_label === 'string' ? aOvOpts.new_label : undefined}
                />
              </div>
            )
          }
          return (
            <div key={a.field}>
              <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                {label}
              </Label>
              <FieldRenderer
                field={withLiveDelta(meta, formData[a.field], liveRows)}
                value={formData[a.field]}
                onChange={(v) => onFieldChange(a.field, v)}
                relations={relations}
                collection={collection}
                itemId='new'
                prefillParentId={prefillParentId}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
})

// ─── AddendumWorkflowPanel ────────────────────────────────────────────────────

interface WfTransition {
  id: string
  label: string
  color: string | null
  to_state: string
  group_label: string | null
}
interface WfState {
  id: string
  key: string
  label: string
  color: string | null
  is_terminal: boolean
}
interface WfInstance {
  id: string
  current_state: string
  current_state_obj: WfState | null
  completed_at: string | null
}

// State only — the addendum's transitions live in the record's PipelinePanel
// at the top of the form (it drives the addendum shown in Viewing).
function AddendumWorkflowPanel({ addendumId }: { addendumId: string }) {
  const client = useNivaroClient()

  const { data: pd, isLoading } = useQuery<{
    instance: WfInstance | null
  } | null>({
    queryKey: ['pipeline-instance', 'nivaro_addendums', addendumId],
    queryFn: () =>
      client
        .request<{
          data: {
            instance: WfInstance | null
            available_transitions: WfTransition[]
            states: WfState[]
          } | null
        }>(get(`/pipelines/instance/nivaro_addendums/${addendumId}`))
        .then((r) => r.data),
    staleTime: 10_000
  })

  if (isLoading) return <Skeleton className='h-8 w-full' />
  if (!pd?.instance)
    return <p className='text-[12px] text-slate-400 italic'>No workflow instance found.</p>

  const { instance } = pd
  const state = instance.current_state_obj

  return (
    <div className='space-y-3'>
      {state && (
        <div className='flex items-center gap-2'>
          <span className='text-[11px] text-slate-500'>Current state:</span>
          <span
            className='inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium'
            style={{
              backgroundColor: state.color ? `${state.color}22` : '#f1f5f9',
              color: state.color ?? '#475569',
              border: `1px solid ${state.color ? `${state.color}44` : '#e2e8f0'}`
            }}
          >
            {state.label}
          </span>
        </div>
      )}

      {instance.completed_at && (
        <p className='text-[11px] text-slate-400 italic'>Workflow complete.</p>
      )}
    </div>
  )
}

// ─── AddendumCreateSheet ───────────────────────────────────────────────────────

function AddendumCreateSheet({
  collection,
  itemId,
  assignments,
  workflowTemplateId,
  resolvedLayoutId,
  fields,
  relations,
  parentData,
  onClose,
  onDone,
  onCreated,
  onWorkChange,
  confirmingClose,
  onKeepEditing,
  onDiscard
}: {
  collection: string
  itemId: string
  assignments: LayoutAssignment[]
  workflowTemplateId: string | null
  resolvedLayoutId: number | null
  fields: CMSField[]
  relations: CMSRelation[]
  parentData: Record<string, unknown>
  /** Cancel / the sheet's own close: the host asks first while the draft holds work. */
  onClose: () => void
  /** Closes without asking (after a create). */
  onDone: () => void
  onCreated: (addendumId: string | null) => void
  /** The draft holds work that closing would lose (typed text, files, proposed changes). */
  onWorkChange: (hasWork: boolean) => void
  /** The host is asking whether to drop the draft. */
  confirmingClose: boolean
  onKeepEditing: () => void
  onDiscard: () => void
}) {
  const client = useNivaroClient()

  const configuredFields = assignments.filter(
    (a) => !String(a.field).startsWith('__') && (a.is_visible || a.is_visible === 1)
  )

  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  // Supporting files: uploaded immediately (nivaro_files), ids ride the
  // create payload. An abandoned form leaves orphan files — same accepted
  // trade-off as the chat composer.
  const [attachments, setAttachments] = useState<Array<{ id: string; name: string }>>([])
  const [uploadingCount, setUploadingCount] = useState(0)
  const attachInputRef = useRef<HTMLInputElement | null>(null)
  const uploadAttachment = async (files: File[]) => {
    if (files.length === 0) return
    setUploadingCount((n) => n + files.length)
    for (const f of files) {
      try {
        const result = await (
          client as unknown as { upload: (f: File) => Promise<{ id: string }> }
        ).upload(f)
        setAttachments((prev) => [...prev, { id: String(result.id), name: f.name }])
      } catch {
        toast.error(`Failed to upload ${f.name}`)
      } finally {
        setUploadingCount((n) => n - 1)
      }
    }
  }
  const [formData, setFormData] = useState<Record<string, unknown>>(() => {
    const pre: Record<string, unknown> = {}
    for (const a of configuredFields) {
      const ov =
        typeof a.overrides === 'string'
          ? (() => {
              try {
                return JSON.parse(a.overrides)
              } catch {
                return {}
              }
            })()
          : (a.overrides ?? {})
      const prefill = (ov as Record<string, unknown>)?.prefill_from_parent !== false
      pre[a.field] = prefill ? (parentData[a.field] ?? null) : null
    }
    return pre
  })

  const fieldMap = useMemo(() => {
    const m: Record<string, CMSField> = {}
    for (const f of fields) m[f.field] = f
    return m
  }, [fields])

  const handleFieldChange = useCallback((field: string, value: unknown) => {
    setFormData((prev) => ({ ...prev, [field]: value }))
  }, [])

  // #786 — fill the addendum from a document: the proposal is built against
  // THIS addendum layout's fields (layout_id), values land in the draft and
  // proposed line rows stage beside the parent's prefilled ones.
  const applyDocumentToAddendum = useCallback(
    (sel: DocumentApplySelection) => {
      setFormData((prev) => ({ ...prev, ...sel.values }))
      if (!title.trim() && sel.summary) setTitle(sel.summary.slice(0, 120))
      for (const [alias, lines] of Object.entries(sel.lines_by_alias)) {
        const rel = relations.find(
          (r) =>
            r.one_collection === collection &&
            !r.junction_field &&
            (r.one_field === alias || r.many_collection === alias)
        )
        if (!rel?.many_collection || !rel.many_field) continue
        const fk = rel.many_field
        const key = `${rel.many_collection}.${fk}`
        setPendingO2MRows((prev) => {
          const next = new Map(prev)
          next.set(key, [
            ...(next.get(key) ?? []),
            ...lines.map((l) => ({ ...l.values, [fk]: itemId }))
          ])
          return next
        })
      }
      if (sel.file_id)
        setAttachments((prev) => [...prev, { id: sel.file_id!, name: sel.document_name }])
    },
    [collection, itemId, relations, title]
  )

  // ── O2M staging context (prefill from parent) ─────────────────────────────
  const [pendingO2MRows, setPendingO2MRows] = useState<Map<string, Record<string, unknown>[]>>(
    new Map()
  )
  const [pendingO2MEdits, setPendingO2MEdits] = useState<
    Map<string, Map<string, Record<string, unknown>>>
  >(new Map())
  const [pendingO2MDeletes, setPendingO2MDeletes] = useState<Map<string, Set<string>>>(new Map())
  const pendingO2MRowsRef = useRef(pendingO2MRows)
  useEffect(() => {
    pendingO2MRowsRef.current = pendingO2MRows
  }, [pendingO2MRows])
  // The record's lines as the sheet pre-filled them (per `<collection>.<fk>`): what the author
  // changed is read against these (addendum-draft.ts).
  const prefilledRowsRef = useRef<Map<string, Record<string, unknown>[]>>(new Map())

  // The sheet's grids publish live rows HERE, not into the record form —
  // see useLocalLiveRows for the loop that mounting both grids caused.
  const localLiveRows = useLocalLiveRows()
  const o2mStagingCtx = useMemo<O2MStagingCtx>(
    () => ({
      getPendingRows: (rc, mf) => pendingO2MRows.get(`${rc}.${mf}`) ?? [],
      queueRow: (rc, mf, data) => {
        if (data.__prefilled) {
          const key = `${rc}.${mf}`
          const seen = prefilledRowsRef.current.get(key) ?? []
          if (!seen.some((r) => data.id != null && String(r.id) === String(data.id)))
            prefilledRowsRef.current.set(key, [...seen, data])
        }
        setPendingO2MRows((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          next.set(key, [...(next.get(key) ?? []), data])
          return next
        })
      },
      removeRow: (rc, mf, idx) =>
        setPendingO2MRows((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const arr = [...(next.get(key) ?? [])]
          arr.splice(idx, 1)
          next.set(key, arr)
          return next
        }),
      updateRow: (rc, mf, idx, data) =>
        setPendingO2MRows((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const arr = [...(next.get(key) ?? [])]
          arr[idx] = { ...arr[idx], ...data }
          next.set(key, arr)
          return next
        }),
      reorderRows: (rc, mf, fromIdx, toIdx) =>
        setPendingO2MRows((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const arr = [...(next.get(key) ?? [])]
          const [moved] = arr.splice(fromIdx, 1)
          arr.splice(toIdx, 0, moved)
          next.set(key, arr)
          return next
        }),
      getPendingEdits: (rc, mf) => pendingO2MEdits.get(`${rc}.${mf}`) ?? new Map(),
      getPendingDeletes: (rc, mf) => pendingO2MDeletes.get(`${rc}.${mf}`) ?? new Set(),
      queueEdit: (rc, mf, rowId, changes) =>
        setPendingO2MEdits((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const inner = new Map(next.get(key) ?? [])
          inner.set(rowId, { ...(inner.get(rowId) ?? {}), ...changes })
          next.set(key, inner)
          return next
        }),
      queueDelete: (rc, mf, rowId) =>
        setPendingO2MDeletes((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          next.set(key, new Set([...(next.get(key) ?? []), rowId]))
          return next
        }),
      cancelPendingEdit: (rc, mf, rowId) =>
        setPendingO2MEdits((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const inner = new Map(next.get(key) ?? [])
          inner.delete(rowId)
          next.set(key, inner)
          return next
        }),
      cancelPendingDelete: (rc, mf, rowId) =>
        setPendingO2MDeletes((prev) => {
          const next = new Map(prev)
          const key = `${rc}.${mf}`
          const s = new Set(next.get(key) ?? [])
          s.delete(rowId)
          next.set(key, s)
          return next
        })
    }),
    [pendingO2MRows, pendingO2MEdits, pendingO2MDeletes]
  )

  // Derived FOR THIS RECORD: a rollup with a parent_filter the record fails is a typed
  // figure there (PUB's Requisition Amount: summed from lines except on workflow_type 2).
  // Judging computed_type alone dropped every PUB amount change from the create payload,
  // so the addendum stored data {} (prod 2026-11-25, CR27-81387 and 16 more).
  const isDerived = useCallback(
    (key: string) => {
      const meta = fieldMap[key]
      return !!meta && isDerivedForRecord(meta, parentData)
    },
    [fieldMap, parentData]
  )
  const lineRelations = useMemo(
    () =>
      configuredFields.flatMap((a) => {
        const rel = relations.find(
          (r) =>
            r.one_collection === collection &&
            !r.junction_field &&
            (r.one_field === a.field || r.many_collection === a.field)
        )
        return rel?.many_collection && rel.many_field
          ? [
              {
                field: a.field,
                key: `${rel.many_collection}.${rel.many_field}`,
                fk: rel.many_field
              }
            ]
          : []
      }),
    [configuredFields, relations, collection]
  )
  const changes = useMemo<DraftChanges>(() => {
    let lines = 0
    const changedFields: string[] = []
    for (const l of lineRelations) {
      const n =
        proposedLineChanges(
          pendingO2MRows.get(l.key) ?? [],
          prefilledRowsRef.current.get(l.key) ?? [],
          l.fk
        ) +
        (pendingO2MEdits.get(l.key)?.size ?? 0) +
        (pendingO2MDeletes.get(l.key)?.size ?? 0)
      lines += n
      if (n > 0) changedFields.push(l.field)
    }
    const lineFields = new Set(lineRelations.map((l) => l.field))
    const scalar = Object.fromEntries(Object.entries(formData).filter(([k]) => !lineFields.has(k)))
    const fields = proposedFieldChanges(scalar, parentData, isDerived)
    changedFields.push(...fields)
    return {
      fields: fields.length,
      changedFields,
      lines,
      typed: !!title.trim() || !!description.trim() || attachments.length > 0
    }
  }, [
    lineRelations,
    pendingO2MRows,
    pendingO2MEdits,
    pendingO2MDeletes,
    formData,
    parentData,
    isDerived,
    title,
    description,
    attachments
  ])
  const hasWork = draftHasWork(changes)
  useEffect(() => {
    onWorkChange(hasWork)
  }, [hasWork, onWorkChange])
  useUnsavedWork(hasWork, 'Unsaved addendum')
  // Fields this layout says must change (require_change): Create stays off until they do.
  const mustChange = useMemo(
    () => missingRequiredChanges(configuredFields, changes.changedFields, titleCase),
    [configuredFields, changes.changedFields]
  )
  // Create on a draft that changes nothing asks first (workflow 368943 went to review that way).
  const [askEmpty, setAskEmpty] = useState(false)
  useEffect(() => {
    if (draftProposes(changes)) setAskEmpty(false)
  }, [changes])

  const createMut = useMutation({
    mutationFn: () => {
      // Only REAL proposals are stored: a value equal to the parent's is not a
      // change (the form pre-fills every field), and a derived column
      // (rollup / write-computed) is never proposed — the server re-derives it
      // from the proposed rows, and storing the pre-filled figure showed the
      // OLD total as if it were the amendment.
      const mergedData: Record<string, unknown> = {}
      for (const key of proposedFieldChanges(formData, parentData, isDerived))
        mergedData[key] = formData[key]
      // Merge O2M staging rows into formData before submit
      for (const a of configuredFields) {
        const rel = relations.find(
          (r) =>
            r.one_collection === collection &&
            !r.junction_field &&
            (r.one_field === a.field || r.many_collection === a.field)
        )
        if (rel?.many_collection && rel.many_field) {
          const rows = (
            pendingO2MRowsRef.current.get(`${rel.many_collection}.${rel.many_field}`) ?? []
          ).map(({ __prefilled: _, ...rest }) => rest)
          if (rows.length > 0) mergedData[a.field] = rows
        }
      }
      return client.request<{ data?: { id?: string } }>(
        post('/addendums', {
          parent_collection: collection,
          parent_id: itemId,
          title: title.trim(),
          description: description.trim() || undefined,
          workflow_template_id: workflowTemplateId ?? undefined,
          addendum_layout_id: resolvedLayoutId,
          data: mergedData,
          fields_schema: configuredFields.map((a) => a.field),
          attachments: attachments.length > 0 ? attachments.map((a) => a.id) : undefined
        })
      )
    },
    onSuccess: (res) => {
      toast.success('Addendum created')
      onCreated(res?.data?.id != null ? String(res.data.id) : null)
      onDone()
    },
    onError: (err) => toastError(err, 'Failed to create addendum')
  })

  return (
    <LiveRowsContext.Provider value={localLiveRows}>
      <O2MStagingContext.Provider value={o2mStagingCtx}>
        <div className='flex h-full flex-col'>
          <SheetHeader className='shrink-0 border-b border-slate-200 px-5 py-4 dark:border-border'>
            <SheetTitle className='text-[14px] font-semibold text-slate-900 dark:text-slate-100'>
              New Addendum
            </SheetTitle>
            <p className='mt-0.5 text-[12px] text-slate-500 dark:text-slate-400'>
              Propose changes to this record. Fields are pre-filled with current values — edit
              what's changing.
            </p>
          </SheetHeader>

          <div className='flex-1 overflow-y-auto px-5 py-4 space-y-4'>
            <div className='space-y-3'>
              <div>
                <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                  Title <span className='text-red-500'>*</span>
                </Label>
                <Input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className='h-8 text-[12px]'
                  placeholder='Brief description of this addendum'
                  autoFocus
                />
              </div>
              <div>
                <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                  Notes
                </Label>
                <Textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  className='text-[12px]'
                  placeholder='Why is this change needed?'
                />
              </div>
              <div>
                <Label className='mb-1 block text-[11px] font-medium text-slate-600 dark:text-slate-400'>
                  Attachments
                </Label>
                <input
                  ref={attachInputRef}
                  type='file'
                  multiple
                  className='hidden'
                  onChange={(e) => {
                    void uploadAttachment(Array.from(e.target.files ?? []))
                    e.target.value = ''
                  }}
                />
                <div className='flex flex-wrap items-center gap-1.5'>
                  {attachments.map((a) => (
                    <span
                      key={a.id}
                      className='inline-flex max-w-[240px] items-center gap-1 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-700 dark:border-border dark:bg-muted dark:text-slate-200'
                    >
                      <Paperclip className='h-3 w-3 shrink-0 text-slate-400' />
                      <span className='truncate'>{a.name}</span>
                      <button
                        type='button'
                        onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                        className='shrink-0 text-slate-400 hover:text-red-500'
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button
                    type='button'
                    onClick={() => attachInputRef.current?.click()}
                    disabled={uploadingCount > 0}
                    className='inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:border-slate-300 hover:text-slate-800 disabled:opacity-50 dark:border-border dark:text-slate-300 dark:hover:text-slate-100'
                  >
                    {uploadingCount > 0 ? (
                      <Loader2 className='h-3 w-3 animate-spin' />
                    ) : (
                      <Upload className='h-3 w-3' />
                    )}
                    {uploadingCount > 0 ? 'Uploading…' : 'Upload'}
                  </button>
                  <DocumentAutofillButton
                    collection={collection}
                    layoutId={resolvedLayoutId}
                    label='Fill from document'
                    onApply={applyDocumentToAddendum}
                    className='h-7 px-2.5 text-[11px]'
                  />
                </div>
              </div>
            </div>

            <ProposedChangesForm
              parentData={parentData}
              configuredFields={configuredFields}
              fieldMap={fieldMap}
              formData={formData}
              onFieldChange={handleFieldChange}
              relations={relations}
              collection={collection}
              prefillParentId={itemId}
            />
          </div>

          {confirmingClose ? (
            <div
              className='shrink-0 flex flex-wrap items-center justify-end gap-2 border-t border-amber-200 bg-amber-50 px-5 py-3 dark:border-amber-900/60 dark:bg-amber-950/40'
              data-addendum-discard=''
              role='alertdialog'
              aria-label='Close without creating the addendum?'
            >
              <p className='mr-auto text-[12px] text-amber-900 dark:text-amber-200'>
                Close without creating the addendum? What you changed here will be lost.
              </p>
              <Button
                variant='outline'
                size='sm'
                className='h-8 text-[12px]'
                onClick={onKeepEditing}
                autoFocus
              >
                Keep editing
              </Button>
              <Button
                variant='outline'
                size='sm'
                className='h-8 border-red-300 text-[12px] text-red-700 hover:bg-red-50 hover:text-red-800 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40'
                onClick={onDiscard}
                data-addendum-discard-confirm=''
              >
                Discard
              </Button>
            </div>
          ) : askEmpty ? (
            <div
              className='shrink-0 flex flex-wrap items-center justify-end gap-2 border-t border-amber-200 bg-amber-50 px-5 py-3 dark:border-amber-900/60 dark:bg-amber-950/40'
              data-addendum-empty=''
              role='alertdialog'
              aria-label='This addendum changes nothing'
            >
              <p className='mr-auto text-[12px] text-amber-900 dark:text-amber-200'>
                This addendum changes nothing yet: the fields and lines match the record. Make the
                change first (for example Close Out Lines), or create it anyway.
              </p>
              <Button
                variant='outline'
                size='sm'
                className='h-8 text-[12px]'
                onClick={() => setAskEmpty(false)}
                autoFocus
              >
                Back to the form
              </Button>
              <Button
                variant='outline'
                size='sm'
                className='h-8 text-[12px]'
                disabled={createMut.isPending}
                onClick={() => createMut.mutate()}
                data-addendum-create-anyway=''
              >
                {createMut.isPending ? 'Creating…' : 'Create anyway'}
              </Button>
            </div>
          ) : (
            <div className='shrink-0 flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3 dark:border-border'>
              {mustChange.length > 0 && (
                <p
                  className='mr-auto text-[12px] text-amber-700 dark:text-amber-300'
                  data-addendum-must-change=''
                >
                  Change {mustChange.map((m) => m.label).join(', ')} to create this addendum.
                </p>
              )}
              <Button variant='outline' size='sm' className='h-8 text-[12px]' onClick={onClose}>
                Cancel
              </Button>
              <Button
                size='sm'
                className='h-8 bg-nvr-cyan text-[12px] font-medium text-white hover:bg-nvr-cyan/90'
                disabled={!title.trim() || createMut.isPending || mustChange.length > 0}
                onClick={() => (draftProposes(changes) ? createMut.mutate() : setAskEmpty(true))}
              >
                {createMut.isPending ? 'Creating…' : 'Create Addendum'}
              </Button>
            </div>
          )}
        </div>
      </O2MStagingContext.Provider>
    </LiveRowsContext.Provider>
  )
}

// ─── AddendumDetails ───────────────────────────────────────────────────────────
// Impact figures + audit trail for the expanded card. This is the ONLY body an
// imported legacy addendum has (data/fields_schema are null there), so it must
// carry the story on its own: net cost, timeline, full description, who/when.

function AddendumDetails({ addendum }: { addendum: Addendum }) {
  const client = useNivaroClient()
  const userIds = [addendum.created_by, addendum.approved_by].filter(Boolean) as string[]
  const { data: users = {} } = useQuery<Record<string, string>>({
    queryKey: ['addendum-users', ...userIds.sort()],
    queryFn: async () => {
      const rows = await client
        .request<{
          data: Array<{ id: string; first_name: string | null; last_name: string | null }>
        }>(
          get(`/items/nivaro_users`, {
            filter: JSON.stringify({ id: { _in: userIds } }),
            fields: 'id,first_name,last_name'
          })
        )
        .then((r) => r.data ?? [])
      return Object.fromEntries(
        rows.map((u) => [
          String(u.id).toUpperCase(),
          [u.first_name, u.last_name].filter(Boolean).join(' ')
        ])
      )
    },
    enabled: userIds.length > 0,
    staleTime: 300_000
  })
  const nameOf = (id: string | null) => (id ? users[String(id).toUpperCase()] || null : null)

  const fmtDate = (d: string | null) =>
    d
      ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })
      : null

  const createdBy = nameOf(addendum.created_by)
  const approvedBy = nameOf(addendum.approved_by)

  const cells: Array<{ label: string; value: ReactNode }> = []
  if (addendum.timeline_impact_days != null && Number(addendum.timeline_impact_days) !== 0)
    cells.push({
      label: 'Timeline impact',
      value: `${addendum.timeline_impact_days > 0 ? '+' : ''}${addendum.timeline_impact_days} days`
    })
  if (addendum.created_at)
    cells.push({
      label: 'Created',
      value: [fmtDate(addendum.created_at), createdBy].filter(Boolean).join(' · ')
    })
  if (addendum.status === 'approved' && (addendum.approved_at || approvedBy))
    cells.push({
      label: 'Approved',
      value: [fmtDate(addendum.approved_at), approvedBy].filter(Boolean).join(' · ')
    })

  if (cells.length === 0 && !addendum.description && !addendum.attachments?.length) return null
  return (
    <dl className={cn(DETAIL_DL, 'px-4 py-3.5')}>
      {cells.map((c) => (
        <Fragment key={c.label}>
          <dt className={DETAIL_DT}>{c.label}</dt>
          <dd className={DETAIL_DD}>{c.value}</dd>
        </Fragment>
      ))}
      {addendum.description && (
        <>
          <dt className={DETAIL_DT}>Justification</dt>
          <dd className={DETAIL_DD}>
            {/^\s*</.test(addendum.description) ? (
              <div
                className='nvr-addendum-reason max-w-[75ch] leading-relaxed [&_a]:text-nvr-cyan [&_a]:underline [&_li]:ml-4 [&_ol]:list-decimal [&_p]:mb-1 [&_ul]:list-disc'
                // biome-ignore lint/security/noDangerouslySetInnerHtml: internal rich-text (Tiptap/converted legacy HTML), same trust level as the rich_text editor rendering it
                dangerouslySetInnerHTML={{ __html: sanitizeHtml(addendum.description) }}
              />
            ) : (
              <p className='max-w-[75ch] whitespace-pre-wrap leading-relaxed'>
                {addendum.description}
              </p>
            )}
          </dd>
        </>
      )}
      <AddendumAttachments ids={addendum.attachments} />
    </dl>
  )
}

function AddendumAttachments({ ids }: { ids: string[] | null }) {
  const client = useNivaroClient()
  const downloadClick = useFileDownload()
  const fileIds = Array.isArray(ids) ? ids.filter(Boolean) : []
  const { data: metas = [] } = useQuery<
    Array<{
      id: string
      filename: string | null
      size: number | null
      type: string | null
      missing: boolean
    }>
  >({
    queryKey: ['addendum-files', ...fileIds],
    queryFn: () =>
      Promise.all(
        fileIds.map((id) =>
          client
            .request<{
              data: {
                id: string
                filename_download?: string
                filename?: string
                title?: string
                filesize?: number
                type?: string
                missing_at?: string | null
              }
            }>(get(`/files/${id}/meta`))
            .then((r) => ({
              id,
              filename: r.data?.filename_download ?? r.data?.filename ?? r.data?.title ?? null,
              size: r.data?.filesize ?? null,
              type: r.data?.type ?? null,
              missing: !!r.data?.missing_at
            }))
            .catch(() => ({ id, filename: null, size: null, type: null, missing: false }))
        )
      ),
    enabled: fileIds.length > 0,
    staleTime: 300_000
  })
  if (fileIds.length === 0) return null
  return (
    <>
      <dt className={DETAIL_DT}>Attachments</dt>
      <dd className={cn(DETAIL_DD, 'flex flex-wrap gap-x-4 gap-y-1')}>
        {metas.length === 0 && (
          <span className='text-slate-400 dark:text-slate-500'>
            {fileIds.length} {fileIds.length === 1 ? 'file' : 'files'}…
          </span>
        )}
        {metas.map((m) => (
          // Every file click downloads (2026-11-08): no in-app preview.
          <a
            key={m.id}
            href={`${client.fileUrl(m.id)}?download=1`}
            download={m.filename || true}
            onClick={downloadClick(`${client.fileUrl(m.id)}?download=1`, m.filename)}
            title='Download'
            className='inline-flex min-w-0 items-center gap-1.5 rounded text-slate-700 underline-offset-2 transition-colors hover:text-nvr-cyan hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/40 dark:text-slate-200'
          >
            {m.missing && (
              <span
                className='rounded bg-red-500/10 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-red-600 dark:text-red-400'
                title='The stored file is missing from storage — preview/download will fail. Re-upload it.'
              >
                missing
              </span>
            )}
            <Paperclip className='h-3 w-3 shrink-0 text-slate-400' />
            <span className='max-w-[320px] truncate'>
              {m.filename ?? `File ${m.id.slice(0, 8)}…`}
            </span>
          </a>
        ))}
      </dd>
    </>
  )
}

// ─── AddendumCard ──────────────────────────────────────────────────────────────

/** GET /addendums/:id/lines — one O2M alias, before → after. */
export interface AddendumLineSet {
  collection: string
  fk: string
  before: Record<string, unknown>[]
  after: Record<string, unknown>[]
  source: 'applied' | 'imported' | 'proposal'
}

function AddendumCard({
  addendum,
  configuredFields,
  onRefresh,
  isActive,
  relations = [],
  parentCollection,
  parentId,
  fieldMap = {}
}: {
  addendum: Addendum
  configuredFields: LayoutAssignment[]
  onRefresh: () => void
  isActive?: boolean
  relations?: CMSRelation[]
  parentCollection?: string
  parentId?: string
  fieldMap?: Record<string, CMSField>
}) {
  const client = useNivaroClient()
  const [expanded, setExpanded] = useState(false)
  // A workflow-driven addendum isn't a 'draft' anyone must submit — its
  // review IS the pipeline. Name where the pipeline stands ("Waiting on PO"),
  // never the storage status.
  const inPipeline =
    !!addendum.workflow_template_id && ['draft', 'review'].includes(addendum.status)
  const displayStatus = inPipeline
    ? (addendum.workflow_state?.label ?? 'in approvals')
    : addendum.status
  const styles = inPipeline
    ? STATUS_STYLES.review
    : (STATUS_STYLES[addendum.status] ?? STATUS_STYLES.draft)

  const proposedData = addendum.data ?? {}

  // For each O2M field in the proposed data, find its relation and fetch original rows
  // Keyed off the proposal itself, not the configured field list: a line alias
  // the form config no longer names still has its changes to show.
  const o2mFields = Object.keys(proposedData)
    .filter((k) => Array.isArray(proposedData[k]))
    .map((k) => configuredFields.find((a) => a.field === k) ?? ({ field: k } as LayoutAssignment))
  const o2mRelations = o2mFields
    .map((a) => {
      const rel = relations.find(
        (r) =>
          r.one_collection === parentCollection &&
          !r.junction_field &&
          (r.one_field === a.field || r.many_collection === a.field)
      )
      return { field: a.field, rel }
    })
    .filter((x) => x.rel?.many_collection && x.rel?.many_field)

  const o2mOriginalQueries = useQueries({
    queries: o2mRelations.map(({ rel }) => ({
      queryKey: ['o2m-rows', rel!.many_collection, rel!.many_field, parentId],
      queryFn: () =>
        client
          .request<{ data: Record<string, unknown>[] }>(
            get(`/items/${rel!.many_collection}`, {
              filter: JSON.stringify({ [rel!.many_field!]: { _eq: parentId } }),
              limit: 200
            })
          )
          .then((r) => r.data ?? []),
      staleTime: 30_000,
      enabled: !!parentId
    }))
  })

  // Approved / reverted / imported: the lines as the approval found and left
  // them (server snapshot) — the live lines already ARE the proposal, so a
  // diff against them would show nothing.
  const settled = ['approved', 'reverted'].includes(addendum.status)
  const { data: appliedLines } = useQuery<Record<string, AddendumLineSet>>({
    queryKey: ['addendum-lines', addendum.id],
    queryFn: () =>
      client
        .request<{ data: Record<string, AddendumLineSet> }>(get(`/addendums/${addendum.id}/lines`))
        .then((r) => r.data ?? {}),
    enabled: expanded && settled,
    staleTime: 60_000
  })

  const originalO2MMap = Object.fromEntries(
    o2mOriginalQueries.map((q: { data?: Record<string, unknown>[] | null }, i: number) => [
      o2mRelations[i].field,
      q.data ?? null
    ])
  )

  const approveMut = useMutation({
    mutationFn: () => client.request(post(`/addendums/${addendum.id}/approve`)),
    onSuccess: () => {
      onRefresh()
      toast.success('Addendum approved — changes applied to record')
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(msg ?? 'Failed to approve')
    }
  })

  const revertMut = useMutation({
    mutationFn: () => client.request(post(`/addendums/${addendum.id}/revert`)),
    onSuccess: () => {
      refreshEverything()
      toast.success('Addendum reverted — the record is back to its pre-approval values')
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(msg ?? 'Failed to revert', { duration: 10000 })
    }
  })
  const [confirmRevert, setConfirmRevert] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const qcCard = useQueryClient()
  // An addendum outcome (delete/revert/approve) changes more than the panel:
  // the Viewing switcher, item actions (a deleted closeout makes the button
  // applicable again), the approval chain, the record's own values and child
  // grids. Same breadth the create path refreshes.
  const refreshEverything = () => {
    onRefresh()
    void qcCard.invalidateQueries({ queryKey: ['addendums'] })
    void qcCard.invalidateQueries({ queryKey: ['item-actions'] })
    void qcCard.invalidateQueries({ queryKey: ['ext-item-actions'] })
    void qcCard.invalidateQueries({ queryKey: ['pipeline-all-owners'] })
    void qcCard.invalidateQueries({ queryKey: ['item'] })
    void qcCard.invalidateQueries({ queryKey: ['o2m-rows'] })
    void qcCard.invalidateQueries({ queryKey: ['pipeline-instance'] })
  }
  const deleteMut = useMutation({
    mutationFn: () => client.request(del(`/addendums/${addendum.id}`)),
    onSuccess: () => {
      refreshEverything()
      toast.success('Addendum deleted')
    },
    onError: (e: unknown) => {
      const msg = (e as { response?: { data?: { error?: string } } })?.response?.data?.error
      toast.error(msg ?? 'Failed to delete', { duration: 10000 })
    }
  })
  const { isAdmin } = useItemEditAuth()

  const rejectMut = useMutation({
    mutationFn: () => client.request(post(`/addendums/${addendum.id}/reject`)),
    onSuccess: () => {
      onRefresh()
      toast.success('Addendum rejected')
    },
    onError: () => toast.error('Failed to reject')
  })

  const submitMut = useMutation({
    mutationFn: () => client.request(post(`/addendums/${addendum.id}/submit`)),
    onSuccess: () => {
      onRefresh()
      toast.success('Submitted for review')
    },
    onError: () => toast.error('Failed to submit')
  })

  const changedFields = configuredFields.filter((a) => proposedData[a.field] !== undefined)

  // ── Derived rollups: a proposed line set moves the parent's rollups
  // (Requisition Amount) even though no stored column holds the new total
  // until approval — compute it from the proposed rows, exactly as the
  // header's live figure does.
  const rollupSourcesOf = (f: CMSField) =>
    f.computed_type === 'rollup' ? parseRollupSources(f.computed_formula) : []
  const aliasForSource = (src: { related_collection: string; fk_field: string }) => {
    const rel = relations.find(
      (r) =>
        r.one_collection === parentCollection &&
        r.many_collection === src.related_collection &&
        r.many_field === src.fk_field &&
        !r.junction_field
    )
    return rel ? (rel.one_field ?? rel.many_collection) : null
  }
  const derivedRollupFields = useMemo(
    () =>
      Object.values(fieldMap).filter((f) => {
        const srcs = rollupSourcesOf(f)
        return (
          srcs.length > 0 &&
          !srcs.some((s) => s.recursive) &&
          srcs.every((s) => {
            const alias = aliasForSource(s)
            return !!alias && Array.isArray(proposedData[alias])
          })
        )
      }),
    // biome-ignore lint/correctness/useExhaustiveDependencies: helpers close over relations/parentCollection
    [fieldMap, proposedData, relations, parentCollection]
  )
  const derivedChildCollections = useMemo(
    () => [
      ...new Set(
        derivedRollupFields.flatMap((f) => rollupSourcesOf(f).map((s) => s.related_collection))
      )
    ],
    [derivedRollupFields]
  )
  const derivedChildCfgs = useQueries({
    queries: derivedChildCollections.map((c) => ({
      queryKey: queryKeys.fieldConfig(c, null),
      queryFn: () =>
        client.request<{ data: CMSField[] }>(get(`/field-config/${c}`)).then((r) => r.data ?? []),
      staleTime: 60_000
    }))
  })
  const derivedCfgStamp = derivedChildCfgs.map((q) => q.dataUpdatedAt).join(',')

  // Current parent values for the changed SCALAR fields — lets the proposed
  // list render "current → proposed" with a +/- delta instead of a bare value.
  const scalarChanged = changedFields.filter((a) => {
    const v = proposedData[a.field]
    if (v != null && typeof v === 'object') return false
    if (v == null) return false
    // Alias fields (O2M/M2M) have no physical column — naming one in an
    // explicit readOne fields= is a 500, not an empty value. Covers both the
    // named-alias form (one_field) and the child-table-name form
    // (many_collection === field, one_field null — e.g. workflows_files).
    return !relations.some(
      (r) =>
        r.one_collection === parentCollection &&
        (r.one_field === a.field || r.many_collection === a.field)
    )
  })
  const { data: currentRecord } = useQuery<Record<string, unknown> | null>({
    queryKey: [
      'addendum-current',
      parentCollection,
      parentId,
      scalarChanged.map((a) => a.field).join(','),
      derivedRollupFields.map((f) => f.field).join(',')
    ],
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown> }>(
          get(`/items/${parentCollection}/${parentId}`, {
            fields: [
              ...new Set([
                'id',
                ...scalarChanged.map((a) => a.field),
                // A proposed scalar that is a rollup elsewhere (PUB's typed Requisition
                // Amount): its parent_filter columns decide whether it is derived here.
                ...scalarChanged.flatMap((a) =>
                  fieldMap[a.field]?.computed_type === 'rollup'
                    ? Object.keys(
                        parseRollupParentFilter(fieldMap[a.field]?.computed_formula) ?? {}
                      )
                    : []
                ),
                // The rollups themselves (current figure) plus any parent_filter
                // columns that decide whether the rollup applies to this record.
                ...derivedRollupFields.flatMap((f) => [
                  f.field,
                  ...Object.keys(parseRollupParentFilter(f.computed_formula) ?? {})
                ])
              ])
            ].join(',')
          })
        )
        .then((r) => r.data ?? null)
        .catch(() => null),
    enabled:
      !!parentCollection &&
      !!parentId &&
      (scalarChanged.length > 0 || derivedRollupFields.length > 0),
    staleTime: 15_000
  })
  const derivedRollupValues = useMemo(() => {
    const out = new Map<string, number>()
    const cfgByCollection = new Map(
      derivedChildCollections.map((c, i) => [
        c,
        derivedChildCfgs[i]?.data as CMSField[] | undefined
      ])
    )
    for (const f of derivedRollupFields) {
      const pf = parseRollupParentFilter(f.computed_formula)
      if (pf && currentRecord && !matchesRollupFilter(currentRecord, pf)) continue
      const rowsByRelation = new Map<string, Record<string, unknown>[]>()
      let ready = true
      for (const s of rollupSourcesOf(f)) {
        const alias = aliasForSource(s)
        const cfg = cfgByCollection.get(s.related_collection)
        if (!alias || !cfg) {
          ready = false
          break
        }
        const writes = cfg.filter((x) => x.computed_type === 'write' && !!x.computed_formula)
        const rows = (proposedData[alias] as Record<string, unknown>[]).map((row) => {
          const next = { ...row }
          for (const w of writes) {
            const v = evalClientFormula(String(w.computed_formula), next)
            if (v !== null) next[w.field] = v
          }
          return next
        })
        rowsByRelation.set(`${s.related_collection}.${s.fk_field}`, rows)
      }
      if (!ready) continue
      const v = computeLiveRollup(rollupSourcesOf(f), rowsByRelation)
      if (v !== null) out.set(f.field, Math.round(v * 100) / 100)
    }
    return out
    // biome-ignore lint/correctness/useExhaustiveDependencies: child configs ride in via derivedCfgStamp
  }, [derivedRollupFields, derivedChildCollections, derivedCfgStamp, proposedData, currentRecord])

  // What the card LISTS: real proposals only. A pre-filled value equal to the
  // parent's is not a change, an empty alias is nothing, and a derived column
  // shows as its recomputed figure instead of the stale stored one.
  const modifiedRowCount = (
    rawVal: Record<string, unknown>[],
    origArr: Record<string, unknown>[] | null | undefined
  ) =>
    !origArr
      ? rawVal.length
      : rawVal.filter((row) => {
          const orig = origArr.find((o) => String(o.id) === String(row.id))
          if (!orig) return true
          return Object.keys(row).some(
            (k) => k !== 'id' && String(row[k] ?? '') !== String(orig[k] ?? '')
          )
        }).length
  const visibleChanges = changedFields.filter((a) => {
    const v = proposedData[a.field]
    if (v == null || v === '') return false
    if (Array.isArray(v))
      return modifiedRowCount(v as Record<string, unknown>[], originalO2MMap[a.field]) > 0
    const meta = fieldMap[a.field]
    if (meta && isDerivedForRecord(meta, currentRecord ?? {})) return false
    if (
      currentRecord &&
      a.field in currentRecord &&
      String(currentRecord[a.field] ?? '') === String(v)
    )
      return false
    return true
  })
  const changeEntries: Array<{ field: string; label_override: string | null; value: unknown }> = [
    ...visibleChanges.map((a) => ({
      field: a.field,
      label_override: a.label_override ?? null,
      value: proposedData[a.field]
    })),
    ...derivedRollupFields.flatMap((f) =>
      derivedRollupValues.has(f.field) &&
      !(
        currentRecord &&
        currentRecord[f.field] != null &&
        Number(currentRecord[f.field]) === derivedRollupValues.get(f.field)
      )
        ? [
            {
              field: f.field,
              label_override: f.label ?? null,
              value: derivedRollupValues.get(f.field)
            }
          ]
        : []
    )
  ]
  const changeCount = changeEntries.length

  const isNumericField = (field: string, v: unknown) => {
    const t = fieldMap[field]?.type
    if (t && ['integer', 'bigInteger', 'decimal', 'float', 'number'].includes(t)) return true
    return v != null && v !== '' && !Array.isArray(v) && !Number.isNaN(Number(v))
  }
  const isCurrencyField = (field: string) => {
    const opts = fieldMap[field]?.options as Record<string, unknown> | null | undefined
    if (opts && typeof opts === 'object' && opts.format === 'currency') return true
    return /amount|cost|price|total|budget|spend/i.test(field)
  }
  const fmtNum = (field: string, v: unknown) =>
    isCurrencyField(field)
      ? usd.format(Number(v))
      : new Intl.NumberFormat('en-US').format(Number(v))

  // Collapsed-bar ± chip for data addendums (cost_impact only exists on
  // imports): first changed currency field's proposed − current.
  const barDelta = useMemo(() => {
    if (addendum.cost_impact != null && Number(addendum.cost_impact) !== 0) return null
    if (!currentRecord) return null
    for (const a of scalarChanged) {
      if (!isCurrencyField(a.field)) continue
      const proposed = Number(proposedData[a.field])
      const cur = Number(currentRecord[a.field])
      if (!Number.isNaN(proposed) && !Number.isNaN(cur) && proposed !== cur) return proposed - cur
    }
    return null
    // biome-ignore lint/correctness/useExhaustiveDependencies: helpers are stable per render
  }, [addendum.cost_impact, currentRecord, scalarChanged, proposedData])

  // Live previous → new for a pending addendum: first money field the proposal
  // moves (a changed column, else a recalculated rollup), against the record's
  // current value. `field` is the row the Amount summary stands in for.
  const liveAmounts = useMemo(() => {
    if (!currentRecord) return null
    const cands = [
      ...scalarChanged.map((a) => [a.field, Number(proposedData[a.field])] as const),
      ...[...derivedRollupValues.entries()]
    ].flatMap(([field, next]) => {
      const cur = currentRecord[field]
      if (!isCurrencyField(field) || cur == null || cur === '') return []
      if (Number.isNaN(Number(cur)) || Number.isNaN(next)) return []
      return [{ field, previous: Number(cur), next }]
    })
    return cands.find((c) => c.previous !== c.next) ?? cands[0] ?? null
    // biome-ignore lint/correctness/useExhaustiveDependencies: helpers are stable per render
  }, [currentRecord, scalarChanged, proposedData, derivedRollupValues])
  const amounts = resolveAddendumAmounts(addendum, liveAmounts)
  const hasAmounts = amounts.previous != null || amounts.next != null || amounts.change != null
  // The summary IS that field's row — listing it again would show it twice.
  const amountField = hasAmounts ? (liveAmounts?.field ?? null) : null
  const amountLabel = amountField
    ? (changeEntries.find((e) => e.field === amountField)?.label_override ??
      fieldMap[amountField]?.label ??
      titleCase(amountField))
    : 'Amount'

  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border bg-white transition-shadow hover:shadow-sm dark:bg-card',
        isActive
          ? 'border-amber-300 dark:border-amber-500/40'
          : 'border-slate-200 dark:border-border'
      )}
    >
      <button
        type='button'
        className='flex w-full items-start gap-3 px-4 py-3 text-left'
        onClick={() => setExpanded((x) => !x)}
      >
        <span className={cn('mt-0.5 h-2 w-2 shrink-0 rounded-full', styles.dot)} />
        <div className='flex-1 min-w-0'>
          <div className='flex items-center gap-2 flex-wrap'>
            <span className='text-[13px] font-semibold text-slate-800 dark:text-slate-100 truncate'>
              {addendum.title}
            </span>
            <span
              className={cn(
                'inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium',
                styles.badge
              )}
            >
              {displayStatus}
            </span>
            {changeCount > 0 && (
              <span className='text-[11px] text-slate-400 dark:text-slate-500'>
                {changeCount} field{changeCount !== 1 ? 's' : ''} changed
              </span>
            )}
            {costImpactChip(addendum.cost_impact) ?? costImpactChip(barDelta)}
          </div>
          {addendum.description && !expanded && (
            <p className='mt-0.5 text-[12px] text-slate-500 dark:text-slate-400 line-clamp-1'>
              {stripTags(addendum.description)}
            </p>
          )}
        </div>
        <span
          className={cn(
            'shrink-0 text-[10px] text-slate-400 transition-transform',
            expanded && 'rotate-180'
          )}
        >
          ▾
        </span>
      </button>

      {expanded && (
        <div className='border-t border-slate-100 dark:border-border'>
          <AddendumDetails addendum={addendum} />
          {(changeCount > 0 || hasAmounts) && (
            <section className='border-t border-slate-100 px-4 py-3.5 dark:border-border'>
              <h4 className='mb-3 text-[12.5px] font-semibold text-slate-800 dark:text-slate-100'>
                {settled ? 'Changes' : 'Proposed changes'}
              </h4>
              <dl className={DETAIL_DL}>
                {hasAmounts && (
                  <>
                    <dt className={DETAIL_DT}>{amountLabel}</dt>
                    <dd className={DETAIL_DD}>
                      <AmountSummary amounts={amounts} />
                    </dd>
                  </>
                )}
                {changeEntries.map((a) => {
                  const rawVal = a.value
                  if (a.field === amountField) return null
                  // Lines get their own line-by-line block below — the summary
                  // row would only repeat its heading.
                  if (Array.isArray(rawVal) && originalO2MMap[a.field]) return null
                  let displayVal: ReactNode
                  if (rawVal == null) {
                    displayVal = '—'
                  } else if (Array.isArray(rawVal)) {
                    displayVal = `${rawVal.length} row${rawVal.length === 1 ? '' : 's'}`
                  } else if (typeof rawVal === 'object') {
                    displayVal = JSON.stringify(rawVal).slice(0, 60)
                  } else if (isNumericField(a.field, rawVal)) {
                    const proposed = Number(rawVal)
                    const cur = currentRecord?.[a.field]
                    const curNum =
                      cur != null && cur !== '' && !Number.isNaN(Number(cur)) ? Number(cur) : null
                    const delta = curNum != null ? proposed - curNum : 0
                    displayVal = (
                      <span className='inline-flex flex-wrap items-baseline gap-x-1.5 tabular-nums'>
                        {curNum != null && curNum !== proposed && (
                          <span className='text-slate-400 line-through decoration-slate-300 dark:text-slate-500 dark:decoration-slate-600'>
                            {fmtNum(a.field, curNum)}
                          </span>
                        )}
                        <span className='font-medium text-foreground'>
                          {curNum != null && curNum !== proposed && (
                            <span className='mr-1 font-normal text-slate-400' aria-hidden='true'>
                              →
                            </span>
                          )}
                          {fmtNum(a.field, proposed)}
                        </span>
                        {delta !== 0 && (
                          <span
                            className={cn(
                              'rounded-full px-1.5 py-px text-[10px] font-medium',
                              delta > 0
                                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
                                : 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400'
                            )}
                          >
                            {delta > 0 ? '+' : '−'}
                            {fmtNum(a.field, Math.abs(delta))}
                          </span>
                        )}
                      </span>
                    )
                  } else {
                    displayVal = String(rawVal)
                  }
                  return (
                    <Fragment key={a.field}>
                      <dt className={DETAIL_DT}>
                        {a.label_override ?? fieldMap[a.field]?.label ?? titleCase(a.field)}
                      </dt>
                      <dd className={cn(DETAIL_DD, 'break-words')}>{displayVal}</dd>
                    </Fragment>
                  )
                })}
                {settled &&
                  Object.entries(appliedLines ?? {}).map(([alias, l]) => (
                    <Fragment key={`applied-${alias}`}>
                      <dt className={DETAIL_DT}>{fieldMap[alias]?.label ?? titleCase(alias)}</dt>
                      <dd className={DETAIL_DD}>
                        <AddendumLinesDiff
                          client={client}
                          childCollection={l.collection}
                          fkField={l.fk}
                          proposed={l.after}
                          original={l.before}
                          ignoreMissing
                          label={fieldMap[alias]?.label ?? titleCase(alias)}
                        />
                      </dd>
                    </Fragment>
                  ))}
                {o2mRelations.map(({ field, rel }) => {
                  const proposedRows = proposedData[field]
                  const qi = o2mRelations.findIndex((x) => x.field === field)
                  // A failed/empty load diffs against no rows; only wait while loading.
                  const orig =
                    originalO2MMap[field] ?? (o2mOriginalQueries[qi]?.isLoading ? null : [])
                  if (
                    settled ||
                    !Array.isArray(proposedRows) ||
                    !orig ||
                    !rel?.many_collection ||
                    !rel.many_field
                  )
                    return null
                  const a = configuredFields.find((x) => x.field === field)
                  const label = a?.label_override ?? fieldMap[field]?.label ?? titleCase(field)
                  return (
                    <Fragment key={`lines-${field}`}>
                      <dt className={DETAIL_DT}>{label}</dt>
                      <dd className={DETAIL_DD}>
                        <AddendumLinesDiff
                          client={client}
                          childCollection={rel.many_collection}
                          fkField={rel.many_field}
                          proposed={proposedRows as Record<string, unknown>[]}
                          original={orig}
                          label={label}
                        />
                      </dd>
                    </Fragment>
                  )
                })}
              </dl>
            </section>
          )}

          {addendum.workflow_template_id && (
            <div className='border-t border-slate-100 dark:border-border px-4 py-3.5'>
              <h4 className='mb-3 text-[12.5px] font-semibold text-slate-800 dark:text-slate-100'>
                Workflow
              </h4>
              <AddendumWorkflowPanel addendumId={addendum.id} />
              {isAdmin && (
                <div className='mt-2 flex items-center justify-end gap-2'>
                  {addendum.status === 'approved' ? (
                    addendum.legacy_id != null ? null : confirmRevert ? (
                      <span className='flex items-center gap-1.5'>
                        <span className='text-[11px] text-amber-600 dark:text-amber-400'>
                          Roll every applied change back?
                        </span>
                        <Button
                          size='sm'
                          className='h-6 bg-amber-600 px-2 text-[11px] text-white hover:bg-amber-700'
                          disabled={revertMut.isPending}
                          onClick={() => {
                            revertMut.mutate()
                            setConfirmRevert(false)
                          }}
                        >
                          {revertMut.isPending ? 'Reverting…' : 'Revert'}
                        </Button>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-6 px-2 text-[11px]'
                          onClick={() => setConfirmRevert(false)}
                        >
                          Cancel
                        </Button>
                      </span>
                    ) : (
                      <button
                        type='button'
                        data-tip='Admin only — restores the record to its pre-approval values through the normal revision trail; the addendum stays as a reverted record of what happened'
                        onClick={() => setConfirmRevert(true)}
                        className='text-[11px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-amber-600'
                      >
                        Revert…
                      </button>
                    )
                  ) : confirmDelete ? (
                    <span className='flex items-center gap-1.5'>
                      <span className='text-[11px] text-red-600 dark:text-red-400'>
                        Delete this addendum and its approval workflow?
                      </span>
                      <Button
                        size='sm'
                        className='h-6 bg-red-600 px-2 text-[11px] text-white hover:bg-red-700'
                        disabled={deleteMut.isPending}
                        onClick={() => {
                          deleteMut.mutate()
                          setConfirmDelete(false)
                        }}
                      >
                        {deleteMut.isPending ? 'Deleting…' : 'Delete'}
                      </Button>
                      <Button
                        size='sm'
                        variant='ghost'
                        className='h-6 px-2 text-[11px]'
                        onClick={() => setConfirmDelete(false)}
                      >
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <button
                      type='button'
                      data-tip='Admin only — removes the addendum and its approval workflow; nothing has applied to the record yet'
                      onClick={() => setConfirmDelete(true)}
                      className='text-[11px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-red-600'
                    >
                      Delete addendum…
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <div className='flex items-center justify-end gap-2 border-t border-slate-100 dark:border-border px-4 py-2.5'>
            {addendum.status === 'draft' && !addendum.workflow_template_id && (
              <Button
                size='sm'
                variant='outline'
                className='h-7 text-[11px]'
                onClick={() => submitMut.mutate()}
                disabled={submitMut.isPending}
              >
                {submitMut.isPending ? 'Submitting…' : 'Submit for Review'}
              </Button>
            )}
            {addendum.status === 'review' && !addendum.workflow_template_id && (
              <>
                <Button
                  size='sm'
                  variant='outline'
                  className='h-7 border-red-200 text-[11px] text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20'
                  onClick={() => rejectMut.mutate()}
                  disabled={rejectMut.isPending}
                >
                  Reject
                </Button>
                <Button
                  size='sm'
                  className='h-7 bg-emerald-600 text-[11px] text-white hover:bg-emerald-700'
                  onClick={() => approveMut.mutate()}
                  disabled={approveMut.isPending}
                >
                  {approveMut.isPending ? 'Approving…' : 'Approve'}
                </Button>
              </>
            )}
            {!addendum.workflow_template_id &&
              (addendum.status === 'approved' || addendum.status === 'rejected') && (
                <span className='text-[11px] text-slate-400 dark:text-slate-500 italic'>
                  {addendum.status === 'approved'
                    ? 'Changes applied to record'
                    : 'No changes applied'}
                </span>
              )}
            {addendum.status === 'reverted' && (
              <span className='text-[11px] italic text-amber-600 dark:text-amber-400'>
                Reverted — the applied changes were rolled back
              </span>
            )}
            {isAdmin &&
              addendum.status === 'approved' &&
              addendum.legacy_id == null &&
              (confirmRevert ? (
                <span className='ml-auto flex items-center gap-1.5'>
                  <span className='text-[11px] text-amber-600 dark:text-amber-400'>
                    Roll every applied change back?
                  </span>
                  <Button
                    size='sm'
                    className='h-7 bg-amber-600 text-[11px] text-white hover:bg-amber-700'
                    disabled={revertMut.isPending}
                    onClick={() => {
                      revertMut.mutate()
                      setConfirmRevert(false)
                    }}
                  >
                    {revertMut.isPending ? 'Reverting…' : 'Revert'}
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 text-[11px]'
                    onClick={() => setConfirmRevert(false)}
                  >
                    Cancel
                  </Button>
                </span>
              ) : (
                <button
                  type='button'
                  data-tip='Admin only — restores the record to its pre-approval values through the normal revision trail; the addendum stays as a reverted record of what happened'
                  onClick={() => setConfirmRevert(true)}
                  className='ml-auto text-[11px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-amber-600'
                >
                  Revert…
                </button>
              ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── AddendumPanel (exported) ─────────────────────────────────────────────────

export function AddendumPanel({
  collection,
  item,
  addendumLayoutId,
  canCreate = true,
  onActiveCountChange,
  onApplied,
  onCreated,
  defaultExpanded = true
}: {
  collection: string
  item: string
  addendumLayoutId?: number | null
  canCreate?: boolean
  onActiveCountChange?: (count: number) => void
  /** Fired after a NEW addendum lands, with the addendum layout's `__pdf__`
   *  slot overrides (if any) — ItemEditForm renders the amended document
   *  from them. Deliberately not onApplied: the record has not changed yet. */
  onCreated?: (created: { id: string | null; pdfSlot: Record<string, unknown> | null }) => void
  /** Fired after an addendum is approved/rejected/submitted — i.e. whenever the
   *  parent record may now read differently. ItemEditForm uses it to refresh a
   *  generated PDF so the attached document matches the amended record. */
  onApplied?: () => void
  defaultExpanded?: boolean
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [sheetOpen, setSheetOpen] = useState(false)
  // The X, Escape, a click outside and Cancel all ask first while the draft holds work
  // (prod 2026-11-24: a closed sheet dropped "Close Out Lines" and the re-made addendum
  // changed nothing).
  const [sheetHasWork, setSheetHasWork] = useState(false)
  const [confirmingClose, setConfirmingClose] = useState(false)
  const closeSheet = useCallback(() => {
    setSheetOpen(false)
    setConfirmingClose(false)
    setSheetHasWork(false)
  }, [])
  const requestCloseSheet = useCallback(() => {
    if (sheetHasWork) setConfirmingClose(true)
    else closeSheet()
  }, [sheetHasWork, closeSheet])
  const [expandedState, setExpandedState] = useStartsOpen(defaultExpanded, true)
  const collapsed = !expandedState
  const setCollapsed = (v: boolean | ((c: boolean) => boolean)) =>
    setExpandedState((open) => !(typeof v === 'function' ? v(!open) : v))
  const [compare, setCompare] = useState(false)

  const {
    data: addendums = [],
    isLoading,
    refetch
  } = useQuery<Addendum[]>({
    queryKey: ['addendums', collection, item],
    queryFn: () =>
      client
        .request<{ data: Addendum[] }>(get(`/addendums/${collection}/${item}`))
        .then((r) => r.data ?? []),
    // The form reads this key first (staleTime 30 s); with none here the panel,
    // mounting just after, counted that answer stale and fetched it again.
    // Live sync and the panel's own writes invalidate it.
    staleTime: 30_000
  })

  // Resolve the addendum layout: use provided ID or fall back to first addendum-type layout
  const { data: addendumLayout, isLoading: isLoadingLayout } = useQuery<AddendumLayout | null>({
    queryKey: ['addendum-layout', collection, addendumLayoutId ?? 'default'],
    queryFn: async () => {
      // The plain collection list, filtered here: the record form and the
      // host's New menu read the same list moments earlier, so the settled
      // answer is reused instead of a second request (cold record page).
      const layouts = await client
        .request<{ data: AddendumLayout[] }>(get('/collection-layouts', { collection }))
        .then((r) => (r.data ?? []).filter((l) => l.layout_type === 'addendum'))
      if (addendumLayoutId != null) {
        return layouts.find((l) => l.id === addendumLayoutId) ?? null
      }
      return layouts[0] ?? null
    },
    staleTime: 5 * 60 * 1000
  })

  const resolvedLayoutId = addendumLayoutId ?? addendumLayout?.id ?? null
  // The addendum form's fields and placements are needed to create one (the
  // sheet) or to show the addendums there are — not by every record that has
  // none: they waited on nothing and cost two requests per record opened.
  const needsFormConfig = !!resolvedLayoutId && (sheetOpen || addendums.length > 0)

  const { data: assignments = [], isPending: assignmentsPending } = useQuery<LayoutAssignment[]>({
    queryKey: ['addendum-layout-assignments', resolvedLayoutId],
    queryFn: () =>
      resolvedLayoutId
        ? client
            .request<{ data: LayoutAssignment[] }>(
              get(`/collection-layouts/${resolvedLayoutId}/assignments`)
            )
            .then((r) => r.data ?? [])
        : Promise.resolve([]),
    enabled: needsFormConfig,
    staleTime: 5 * 60 * 1000
  })

  const { data: collectionFields = [], isPending: collectionFieldsPending } = useQuery<CMSField[]>({
    queryKey: ['collection-fields', collection, resolvedLayoutId],
    queryFn: () =>
      client
        .request<{ data: CMSField[] }>(
          get(
            `/field-config/${collection}`,
            resolvedLayoutId ? { layout_id: String(resolvedLayoutId) } : undefined
          )
        )
        .then((r) => r.data ?? []),
    enabled: needsFormConfig,
    staleTime: 5 * 60 * 1000
  })
  // The create sheet opens on the form's own config, never on empty placeholders.
  const sheetConfigLoading =
    sheetOpen && resolvedLayoutId != null && (assignmentsPending || collectionFieldsPending)

  const { data: relations = [] } = useQuery<CMSRelation[]>({
    queryKey: ['relations', collection],
    queryFn: () =>
      client
        .request<{ data: CMSRelation[] }>(get(`/data-model/relations/for/${collection}`))
        .then((r) => r.data ?? []),
    staleTime: 5 * 60 * 1000
  })

  const { data: parentItem, isLoading: isParentLoading } = useQuery<Record<string, unknown>>({
    queryKey: ['item', collection, item],
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown> }>(get(`/items/${collection}/${item}`))
        .then((r) => r.data ?? {}),
    enabled: sheetOpen,
    staleTime: 0
  })

  const handleRefresh = () => {
    qc.invalidateQueries({ queryKey: ['addendums', collection, item] })
    refetch()
    onApplied?.()
  }
  const handleCreated = (id: string | null) => {
    qc.invalidateQueries({ queryKey: ['addendums', collection, item] })
    refetch()
    const slot = assignments.find((a) => String(a.field) === '__pdf__')
    let pdfSlot: Record<string, unknown> | null = null
    if (slot?.overrides) {
      try {
        pdfSlot =
          typeof slot.overrides === 'string'
            ? (JSON.parse(slot.overrides) as Record<string, unknown>)
            : (slot.overrides as Record<string, unknown>)
      } catch {
        pdfSlot = null
      }
    }
    onCreated?.({ id, pdfSlot })
  }

  const configuredFields = assignments.filter(
    (a) => !String(a.field).startsWith('__') && (a.is_visible || a.is_visible === 1)
  )
  const activeCount = addendums.filter(
    (a) => !['approved', 'rejected', 'reverted'].includes(a.status)
  ).length

  const onActiveCountChangeRef = useRef(onActiveCountChange)
  onActiveCountChangeRef.current = onActiveCountChange
  useEffect(() => {
    onActiveCountChangeRef.current?.(activeCount)
  }, [activeCount])

  // Hide the slot entirely unless there is something to show or do: existing
  // addendums, OR creation is allowed in the current state/role (canCreate is
  // computed by the host from addendum_allowed_states/roles). Held null while
  // loading so it can't flash in and then vanish.
  if (!canCreate && (isLoading || addendums.length === 0)) return null

  return (
    <>
      <div
        className={cn(
          'overflow-hidden rounded-xl border bg-white dark:bg-card',
          activeCount > 0
            ? 'border-amber-300 dark:border-amber-500/40'
            : 'border-slate-200 dark:border-border'
        )}
      >
        <div
          className={cn(
            'flex items-center justify-between px-4 py-3 cursor-pointer select-none',
            !collapsed &&
              (activeCount > 0
                ? 'border-b border-amber-200 dark:border-amber-500/30'
                : 'border-b border-slate-200 dark:border-border')
          )}
          onClick={() => setCollapsed((c) => !c)}
        >
          <div className='flex items-center gap-2'>
            <FileDiff className='h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500' />
            <h3 className='text-[13px] font-medium text-slate-800 dark:text-slate-200'>
              Addendums
            </h3>
            {activeCount > 0 && (
              <span className='inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-400 dark:border-amber-500/20'>
                <span className='h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse' />
                {activeCount} in review
              </span>
            )}
            {addendums.length >= 2 && !collapsed && (
              <button
                type='button'
                onClick={(e) => {
                  e.stopPropagation()
                  setCompare((v) => !v)
                }}
                className={cn(
                  'ml-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors',
                  compare
                    ? 'border-nvr-cyan bg-nvr-cyan/10 text-[#0b7ea6] dark:text-nvr-cyan'
                    : 'border-slate-200 text-slate-500 hover:border-slate-400 hover:text-slate-700 dark:border-border dark:text-slate-400'
                )}
                data-tip='Every addendum side by side — amount moved, fields touched, lines changed, running total'
                aria-pressed={compare}
              >
                {compare ? 'Cards' : 'Compare'}
              </button>
            )}
          </div>
          <div className='flex items-center gap-2'>
            {canCreate && (!addendumLayout?.single_active_addendum || activeCount === 0) && (
              <Button
                size='sm'
                variant='outline'
                className='h-7 text-[12px]'
                onClick={(e) => {
                  e.stopPropagation()
                  setSheetOpen(true)
                }}
              >
                + New Addendum
              </Button>
            )}
            <ChevronDown
              className={cn(
                'h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150',
                collapsed && '-rotate-90'
              )}
            />
          </div>
        </div>

        {!collapsed && !addendumLayout && !isLoadingLayout && (
          <div className='px-4 py-4 text-center'>
            <p className='text-[12px] text-slate-400'>No addendum form configured.</p>
            <p className='text-[11px] text-slate-300 dark:text-slate-600'>
              Create an "Addendum Form" layout in Data Model → Layouts to enable addendum creation.
            </p>
          </div>
        )}

        {!collapsed &&
          (addendumLayout || isLoadingLayout) &&
          (isLoading ? (
            <div className='p-4 space-y-2'>
              <Skeleton className='h-12 w-full' />
              <Skeleton className='h-12 w-full' />
            </div>
          ) : addendums.length === 0 ? (
            <div className='px-4 py-8 text-center'>
              <p className='text-[12px] text-slate-400 dark:text-slate-500'>
                No addendum attached to this record
              </p>
              <p className='mt-0.5 text-[11px] text-slate-300 dark:text-slate-600'>
                Addendums propose changes that go through a review process before being applied.
              </p>
            </div>
          ) : compare && addendums.length >= 2 ? (
            <div className='p-3'>
              <AddendumCompare
                client={client}
                addendums={addendums}
                parentCollection={collection}
                parentId={item}
                relations={relations}
                fieldMap={Object.fromEntries(collectionFields.map((f) => [f.field, f]))}
              />
            </div>
          ) : (
            <div className='p-3 space-y-2'>
              {addendums.map((a) => (
                <AddendumCard
                  key={a.id}
                  addendum={a}
                  configuredFields={configuredFields}
                  onRefresh={handleRefresh}
                  isActive={!['approved', 'rejected', 'reverted'].includes(a.status)}
                  relations={relations}
                  parentCollection={collection}
                  parentId={item}
                  fieldMap={Object.fromEntries(collectionFields.map((f) => [f.field, f]))}
                />
              ))}
            </div>
          ))}
      </div>

      <Sheet
        open={sheetOpen}
        onOpenChange={(open) => {
          if (open) setSheetOpen(true)
          else requestCloseSheet()
        }}
      >
        <SheetContent side='right' className='w-[80vw] sm:max-w-[80vw] p-0 flex flex-col'>
          {sheetOpen && (isParentLoading || sheetConfigLoading) ? (
            <div className='flex flex-col gap-3 p-6'>
              <Skeleton className='h-6 w-48' />
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-3/4' />
            </div>
          ) : sheetOpen && parentItem ? (
            <AddendumCreateSheet
              collection={collection}
              itemId={item}
              assignments={assignments}
              workflowTemplateId={addendumLayout?.workflow_template_id ?? null}
              resolvedLayoutId={resolvedLayoutId}
              fields={collectionFields}
              relations={relations}
              parentData={parentItem}
              onClose={requestCloseSheet}
              onDone={closeSheet}
              onCreated={handleCreated}
              onWorkChange={setSheetHasWork}
              confirmingClose={confirmingClose}
              onKeepEditing={() => setConfirmingClose(false)}
              onDiscard={closeSheet}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  )
}
