import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Pencil } from 'lucide-react'
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DrilldownContext, useApiFetchConfig, useDrilldown, useNivaroClient } from '../context'
import { useDebounced } from '../hooks/useDebounced'
import { parseAllowedCollections } from '../lib/allowed-collections'
import { get, patch } from '../lib/commands'
import { toastError } from '../lib/error-toast'
import {
  isEmptyValue as isBlank,
  isFolded,
  planFieldGrid,
  type RowGroup,
  readGroupStructure
} from '../lib/form-structure'
import { quietHiddenSectionsOf } from '../lib/layout-resolve'
import { useLiveRecord } from '../lib/live'
import {
  formatCurrency,
  formatFieldNumber,
  formatGrouped,
  numberCurrencyOf,
  numberKindOf
} from '../lib/number-format'
import {
  displayFormulaOf,
  formatDisplayValue,
  isDisplayFormulaField,
  isHostDisplayField,
  resolvePlacementText
} from '../lib/placement-behaviour'
import { invalidateRecordRow, useRecordReader } from '../lib/record-loader'
import { sanitizeHtml } from '../lib/sanitize-html'
import { formatRelative, titleCase } from '../lib/utils'
import { matchesVisibleWhen } from '../lib/visible-when'
import { InboundRequestPopover } from './integrations/InboundRequest'
import { FileM2MField } from './item-edit/FilePickerField'
import { useFieldTouches } from './item-edit/HeaderFreshness'
import { richTextToPlain } from './item-edit/helpers'
import { isNamelessLabel, NAMELESS_LABEL } from './item-edit/option-disambiguate'
import { PersonalDefaultMark } from './item-edit/PersonalDefaultControl'
import {
  evaluateDisplayFormula,
  isHostBlockField,
  useHostDisplay,
  usePlacementTextContext
} from './item-edit/placement-behaviour'
import { RuleHiddenNotes } from './item-edit/RuleHiddenNotes'
import { RELATED_LOADING_CLASS, RelatedMissingLabel } from './item-edit/related-missing'
import { groupHasReadableField, ruleHiddenGroups } from './item-edit/rule-hidden'
import type { CMSRelation } from './item-edit/types'
import { UserChip } from './item-edit/UserChip'
import { DesignNode } from './layout-editor/DesignNode'
import { DesignCanvas } from './layout-editor/design-canvas'
import {
  type DesignTarget,
  type LayoutDesignProp,
  revealGroupKey
} from './layout-editor/design-context'
import { choiceLabelsFrom } from './layout-editor/overview/describe-conditions'
import { integrityByField, useRecordIntegrity } from './panels/RecordIntegrityBanner'
import { RecordHoverCard } from './RecordHoverCard'
import { RelativeTime } from './RelativeTime'
import { SimpleSelectXs } from './ui/SimpleSelect'
import { type InputBinding, WidgetSlot } from './WidgetSlot'

// Read-only record presentation for drill-down sheets (display_mode='read'
// detail layouts): section groups render as definition grids, tab groups as a
// tab strip of child tables. No form inputs anywhere — editing happens on the
// full record page, not in a peek.

interface LayoutGroup {
  key: string
  label: string
  type: string | null
  sort: number
  id?: number
  container_id?: number | null
  is_collapsed?: boolean | number | null
  visibility_mode?: string | null
  /** Migration 311 — read-board width: full | half | third | null (auto). */
  read_width?: string | null
  /** Rows of fields and the empty-section text ride here (lib/form-structure.ts). */
  swap_config?: string | null
  /** The edit form's group gates, honoured here too: rules the record must meet
   *  (lib/visible-when.ts) and "hide this section while everything in it is empty". */
  visible_when?: string | null
  hide_when_empty?: boolean | number | null
  /** #3195: values a collapsed section shows in its heading (the edit form's summary strip). */
  summary_fields?:
    | string
    | string[]
    | Array<string | { field?: string; label?: string | null }>
    | null
  summary_hide_empty?: boolean | number | null
}
interface LayoutAssignment {
  field: string
  group_key: string | null
  sort: number
  label_override: string | null
  is_visible: boolean | number
  overrides?: string | Record<string, unknown> | null
  widget_id?: number | null
  input_bindings?: string | null
  default_expanded?: boolean | number | null
}
export interface ReadViewLayout {
  layout: {
    id: number
    name: string
    /** Identity band rendered above the cards (first entry = the title). */
    header_fields?: string[] | null
    /** Collapse empty values instead of rendering "—" walls. */
    hide_empty?: boolean | number | null
    sheet_width?: number | null
  }
  groups: LayoutGroup[]
  assignments: LayoutAssignment[]
}
interface FieldMeta {
  field: string
  type: string | null
  interface?: string | null
  hidden?: boolean
  label?: string | null
  layout_assigned?: boolean
  options?: unknown
}
interface RelationRow {
  many_collection: string | null
  many_field: string | null
  one_collection: string | null
  one_field?: string | null
  junction_field?: string | null
  one_collection_field?: string | null
  /** Array from the API, or JSON / comma text — read with parseAllowedCollections. */
  one_allowed_collections?: string | string[] | null
}

const parseOverrides = (o: LayoutAssignment['overrides']): Record<string, unknown> => {
  if (!o) return {}
  if (typeof o === 'object') return o
  try {
    return JSON.parse(o) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** #3195: how many values a collapsed heading shows before it would crowd the title. */
export const COLLAPSED_SUMMARY_MAX = 3

/** A group's summary_fields (JSON text or a list of names / {field, label}) as entries. */
export function collapsedSummaryEntries(
  raw: LayoutGroup['summary_fields']
): Array<{ field: string; label: string | null }> {
  let v: unknown = raw
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      v = v ? (v as string).split(',').map((x) => x.trim()) : []
    }
  }
  if (!Array.isArray(v)) return []
  const out: Array<{ field: string; label: string | null }> = []
  for (const e of v) {
    if (typeof e === 'string' && e) out.push({ field: e, label: null })
    else if (e && typeof e === 'object' && typeof (e as { field?: unknown }).field === 'string') {
      const label = (e as { label?: unknown }).label
      out.push({
        field: (e as { field: string }).field,
        label: typeof label === 'string' && label.trim() ? label.trim() : null
      })
    }
  }
  return out.filter((e) => !e.field.startsWith('__'))
}

const fmtDate = (v: unknown) => {
  // A calendar date (bare, or stored at UTC midnight) stays on its day — the
  // local conversion showed 07/20 for a stored 07/21 west of UTC.
  const dm = String(v).match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ]00:00:00(?:\.0+)?(?:Z|[+-]00:?00)?)?$/)
  if (dm) return `${dm[2]}/${dm[3]}/${dm[1]}`
  const d = new Date(String(v))
  if (Number.isNaN(d.getTime())) return String(v)
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`
}
const fmtNumber = (v: unknown) => {
  const n = Number(v)
  return Number.isNaN(n) ? String(v) : n.toLocaleString('en-US')
}

/** A fact's label on the read board: sentence case, and dark enough to read (the
 *  old 10px uppercase slate-400 fell under 3:1 on white). */
const FACT_LABEL = 'text-[11.5px] font-medium text-slate-500 dark:text-slate-400'
/** A field's label line: one line, always. The "changed by" tag beside the label shrinks
 *  (and cuts with …) before the label does, so it never wraps and pushes the value down. */
const FACT_LABEL_ROW = `${FACT_LABEL} flex min-w-0 items-center whitespace-nowrap`

/**
 * The words of a field's "changed by" tag. With room: "Nuvolo (legacy LinX) · Oct 3, 2025…".
 * Without: the date goes first, so the source reads whole ("Nuvolo (legacy LinX)"); only a
 * column too narrow even for that cuts the name with …. The tip and popover keep the whole
 * line. Measured (not CSS) so the amber pill hugs its words instead of stretching to the
 * column edge.
 */
function TouchTagText({ name, at }: { name: string; at: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [short, setShort] = useState(false)
  const fullRef = useRef(0)
  useEffect(() => {
    const el = ref.current
    const tag = el?.parentElement
    const row = tag?.parentElement
    if (!el || !tag || !row || typeof ResizeObserver === 'undefined') return
    const check = () => {
      if (!short) {
        // The words truncate inside the tag (the tag itself never overflows): compare the
        // words' own box. The width the full line needs = the tag now + what is cut off.
        const cut = el.scrollWidth - el.clientWidth
        if (cut > 0.5) {
          fullRef.current = tag.getBoundingClientRect().width + cut
          setShort(true)
        }
        return
      }
      const room = row.getBoundingClientRect().right - tag.getBoundingClientRect().left
      if (fullRef.current && room >= fullRef.current + 1) setShort(false)
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(row)
    return () => ro.disconnect()
  }, [short])
  return (
    <span
      ref={ref}
      data-field-touch-text
      data-short={short || undefined}
      className='min-w-0 truncate'
    >
      {name}
      {!short && (
        <>
          {' · '}
          <RelativeTime value={at} />
        </>
      )}
    </span>
  )
}
const Empty = () => <span className='text-slate-300 dark:text-slate-600'>—</span>

/** How many of the board's 6 tracks a section takes (its data-read-width). */
function boardSpan(el: HTMLElement): number {
  const w = el.dataset.readWidth
  return w === 'half' ? 3 : w === 'third' ? 2 : 6
}

/**
 * The board packs sections in order, 6 tracks a row. A half or third section with nothing
 * beside it (a half before a full one, the last of an odd run) left the rest of its row
 * empty: the last section of each short row now stretches to the row's end. Re-run when a
 * section shows, hides or the board resizes; only where the board is 6 tracks wide.
 * Exported for tests.
 */
export function fillBoardRowsNow(board: HTMLElement): void {
  const kids = [...board.children].filter(
    (c): c is HTMLElement => c instanceof HTMLElement && c.dataset.readWidth != null
  )
  for (const k of kids) {
    k.style.gridColumn = ''
    const dl = k.querySelector<HTMLElement>('[data-read-dl]')
    if (dl?.dataset.readDlOwn) dl.dataset.readDl = dl.dataset.readDlOwn
  }
  const tracks = getComputedStyle(board).gridTemplateColumns.split(' ').filter(Boolean).length
  if (tracks < 6) return
  let row: HTMLElement[] = []
  let used = 0
  const close = () => {
    const last = row[row.length - 1]
    if (last && used < 6) {
      const span = boardSpan(last) + 6 - used
      last.style.gridColumn = `span ${span} / span ${span}`
      // Its facts take the width it now has (a half's 3 tracks across a whole row read sparse).
      const dl = last.querySelector<HTMLElement>('[data-read-dl]')
      if (dl && span === 6 && dl.dataset.readDl !== 'full') {
        dl.dataset.readDlOwn = dl.dataset.readDl ?? ''
        dl.dataset.readDl = 'full'
      }
    }
    row = []
    used = 0
  }
  for (const k of kids) {
    if (k.hidden) continue
    const span = boardSpan(k)
    if (used + span > 6) close()
    row.push(k)
    used += span
  }
  close()
}

/** Ref callback for the board: fills short rows now and whenever the board changes. */
function fillBoardRows(board: HTMLDivElement | null) {
  if (!board) return
  const run = () => fillBoardRowsNow(board)
  run()
  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(run)
  ro?.observe(board)
  const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(run)
  mo?.observe(board, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'data-read-width']
  })
  return () => {
    ro?.disconnect()
    mo?.disconnect()
  }
}

/** A list of links takes two tracks from 4 links and the whole row above this many. */
const M2M_ROW_AT = 10

/** Rich text with no words in it (null, '', '<p></p>'). */
export function isBlankRich(v: unknown): boolean {
  if (v == null) return true
  return (
    String(v)
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;/g, ' ')
      .trim() === ''
  )
}

/**
 * Read-board grid rules, attribute-scoped so a host app's Tailwind sheet can
 * never outrank them (same specificity, but ours is a later <style>). The
 * board is 6 tracks from lg; a section spans its read_width; a section's
 * facts (`data-read-dl`) sit on 2 → 3 → 4 → 6 tracks for a full card, 2 → 3
 * for a half, 2 for a third — the same cell size for a fact everywhere.
 */
const READ_BOARD_CSS = `
[data-read-board]{grid-template-columns:minmax(0,1fr)}
[data-read-dl]{grid-template-columns:repeat(2,minmax(0,1fr))}
@media (min-width:640px){[data-read-dl="full"]{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (min-width:1024px){
[data-read-board]{grid-template-columns:repeat(6,minmax(0,1fr))}
[data-read-width="full"]{grid-column:span 6 / span 6}
[data-read-width="half"]{grid-column:span 3 / span 3}
[data-read-width="third"]{grid-column:span 2 / span 2}
[data-read-dl="full"]{grid-template-columns:repeat(4,minmax(0,1fr))}
[data-read-dl="half"]{grid-template-columns:repeat(3,minmax(0,1fr))}
[data-read-dl="third"]{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (min-width:1536px){[data-read-dl="full"]{grid-template-columns:repeat(6,minmax(0,1fr))}}
`

function BoolPill({
  value,
  trueTone = 'positive'
}: {
  value: unknown
  trueTone?: 'positive' | 'danger'
}) {
  const yes = value === true || value === 1 || value === '1' || value === 'true'
  // trueTone 'danger': for flags where "Yes" is the bad outcome (on hold,
  // past due) — a green Yes there reads as reassurance.
  const yesCls =
    trueTone === 'danger'
      ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400'
      : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
  return (
    <span
      className={`inline-flex h-[18px] items-center rounded-full px-1.5 text-[10.5px] font-semibold ${
        yes ? yesCls : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
      }`}
    >
      {yes ? 'Yes' : 'No'}
    </span>
  )
}

/** The dotted paths a display template reads through links, comma-joined ('' = none). */
export function nestedTemplatePaths(template: string | null | undefined): string {
  if (!template) return ''
  const out = new Set<string>()
  for (const m of template.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g))
    if (m[1].includes('.')) out.add(m[1])
  return [...out].join(',')
}

/** Label for a related record — display template else name-ish fallback. */
function HostReadValue(props: {
  field: string
  draft: Record<string, unknown>
  itemId: string | null
  collection: string
}) {
  const Host = useHostDisplay(props.field)
  return Host ? <Host {...props} /> : <Empty />
}

function RelatedValue({ collection, id }: { collection: string; id: unknown }) {
  const client = useNivaroClient()
  const readRow = useRecordReader()
  const drill = useDrilldown()
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', collection],
    queryFn: () =>
      client
        .request<{ data: { display_template?: string | null; fields: FieldMeta[] } }>(
          get(`/collections/${collection}`)
        )
        .then((r) => r.data)
        // A target with no registry row (nivaro_files) still has a record to
        // label — without this the row query never ran and files rendered as
        // an empty skeleton forever.
        .catch(() => ({ display_template: null, fields: [] as FieldMeta[] })),
    staleTime: 10 * 60_000,
    retry: false
  })
  const {
    data: row,
    isPending,
    error
  } = useQuery({
    // A template that names a linked record's field ({{core_category.name}}) needs that
    // field read through the link; the plain row only holds the link's id.
    queryKey: ['rrv-related', collection, String(id), nestedTemplatePaths(meta?.display_template)],
    queryFn: () => {
      const nested = nestedTemplatePaths(meta?.display_template)
      return readRow(collection, id as string | number, nested ? ['*', ...nested.split(',')] : null)
    },
    enabled: id != null && !!meta,
    staleTime: 60_000,
    retry: false
  })
  if (id == null) return <Empty />
  if (!row && !error && (isPending || !meta))
    // The same placeholder the missing label waits with: one look for the whole wait.
    return <span className={RELATED_LOADING_CLASS} />
  // Never the raw id (army8 b01 "Find a Unit #273025"); a gone or failed read
  // is not worded as an access problem (army8 review M8).
  if (!row) return <RelatedMissingLabel error={error} collection={collection} id={id} />
  let label = ''
  const template = meta?.display_template
  if (template) {
    label = template
      .replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, path: string) => {
        const v = path
          .split('.')
          .reduce<unknown>((acc, seg) => (acc as Record<string, unknown> | null)?.[seg], row)
        return v == null ? '' : String(v)
      })
      .trim()
  }
  if (!label) {
    for (const k of [
      'name',
      'title',
      'label',
      'number',
      'subject',
      'email',
      'filename_download',
      'filename'
    ]) {
      if (row[k]) {
        label = String(row[k])
        break
      }
    }
  }
  if (isNamelessLabel(label)) label = NAMELESS_LABEL
  // rt3 #16 — hover shows the linked record's current step, owners and amounts.
  if (!drill)
    return (
      <RecordHoverCard collection={collection} id={id}>
        {label}
      </RecordHoverCard>
    )
  return (
    <RecordHoverCard collection={collection} id={id}>
      <button
        type='button'
        onClick={() => drill.open({ collection, itemId: String(id) })}
        className='inline-block max-w-full truncate text-left align-bottom underline decoration-slate-300 underline-offset-2 transition-colors hover:text-[#007a99] hover:decoration-[#007a99] dark:decoration-slate-600 dark:hover:text-nvr-cyan dark:hover:decoration-nvr-cyan'
      >
        {label}
      </button>
    </RecordHoverCard>
  )
}

/** A file reference: nivaro_files has no registry row and no /items read, so
 *  the label comes from /files/:id/meta (title, else download name) and the
 *  click opens the file itself. */
function FileValue({ id }: { id: unknown }) {
  const client = useNivaroClient()
  const { apiBase } = useApiFetchConfig()
  const { data: meta, isPending } = useQuery({
    queryKey: ['rrv-file-meta', String(id)],
    queryFn: () =>
      client
        .request<{ data: { title?: string | null; filename_download?: string | null } }>(
          get(`/files/${id}/meta`)
        )
        .then((r) => r.data)
        .catch(() => null),
    enabled: id != null,
    staleTime: 5 * 60_000,
    retry: false
  })
  if (id == null) return <Empty />
  if (!meta && isPending)
    return (
      <span className='inline-block h-3.5 w-24 animate-pulse rounded bg-slate-100 align-middle dark:bg-[hsl(var(--nvr-skeleton))]' />
    )
  const label = meta?.title || meta?.filename_download || `#${String(id)}`
  return (
    <a
      href={`${apiBase}/files/${id}`}
      target='_blank'
      rel='noreferrer'
      className='underline decoration-slate-300 underline-offset-2 transition-colors hover:text-[#007a99] hover:decoration-[#007a99] dark:decoration-slate-600 dark:hover:text-nvr-cyan dark:hover:decoration-nvr-cyan'
    >
      {label}
    </a>
  )
}

/** RelatedValue, except a file target resolves through the files API. */
const RelatedOrFile = ({ collection, id }: { collection: string; id: unknown }) =>
  collection === 'nivaro_files' ? (
    <FileValue id={id} />
  ) : (
    <RelatedValue collection={collection} id={id} />
  )

/** An M2M alias reads as the linked records' labels, not a table of junction
 *  rows: the junction's companion leg names the target collection, each
 *  linked id resolves through RelatedValue (display template + drill). */
function M2MValue({
  junction,
  parentFk,
  junctionField,
  parentId,
  onCount,
  onTarget,
  relation
}: {
  junction: string
  parentFk: string
  junctionField: string
  parentId: string
  /** Reports how many records are linked — hide_empty hides the field at 0. */
  onCount?: (n: number) => void
  /** Reports the resolved target collection (files render as a block). */
  onTarget?: (collection: string) => void
  /** The alias relation row — lets a files alias render the file list. */
  relation?: RelationRow
}) {
  const client = useNivaroClient()
  const { data: jMeta } = useQuery({
    queryKey: ['cbv-collection-meta', junction],
    queryFn: () =>
      client
        .request<{ data: { relations: RelationRow[] } }>(get(`/collections/${junction}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  // The junction's companion leg names the target. An M2A leg (e.g. a contact
  // alias through `<junction>.item`) has NO one_collection —
  // each junction row carries its own collection in `one_collection_field`
  // ('collection'), drawn from one_allowed_collections ('additional_emails,
  // directus_users'). Before this branch the read view waited forever for a
  // target that never came (reported: an M2A contact field stuck loading).
  const companion = (jMeta?.relations ?? []).find(
    (r) => r.many_collection === junction && r.many_field === junctionField
  )
  const allowed = parseAllowedCollections(companion?.one_allowed_collections)
  const isM2A =
    !!companion &&
    !companion.one_collection &&
    (allowed.length > 0 || !!companion.one_collection_field)
  const discField = companion?.one_collection_field ?? 'collection'
  // Legacy Directus rows name the user table 'directus_users' — same uuid
  // space as nivaro_users, which is where the labels live.
  const mapTarget = (c: string | null | undefined): string | null =>
    !c ? null : c === 'directus_users' ? 'nivaro_users' : c
  const staticTarget =
    companion?.one_collection ??
    (isM2A
      ? allowed.some((c) => c === 'directus_users' || c === 'nivaro_users')
        ? 'nivaro_users'
        : mapTarget(allowed[0])
      : null)
  const { data: rows } = useQuery({
    // Under the edit form's ['m2m-items', junction, parentFk, parentId] prefix (a longer key,
    // so never the same cache entry): every link write that refreshes the form's list —
    // a file upload, a picker change, the save itself — refreshes Summary's too. Its own
    // 'rrv-m2m' key heard none of them, so a file added this session never showed here.
    queryKey: [
      'm2m-items',
      junction,
      parentFk,
      parentId,
      'rrv',
      junctionField,
      isM2A ? discField : ''
    ],
    queryFn: () =>
      client
        .request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${junction}`, {
            filter: JSON.stringify({ [parentFk]: { _eq: parentId } }),
            fields: isM2A ? `id,${junctionField},${discField}` : `id,${junctionField}`,
            limit: 200
          })
        )
        .then((r) =>
          (r.data ?? [])
            .filter((row) => row[junctionField] != null)
            .map((row) => {
              const v = row[junctionField]
              return {
                id: String(typeof v === 'object' ? (v as { id?: unknown }).id : v),
                collection: isM2A ? mapTarget(row[discField] as string | null) : null
              }
            })
        )
        .catch(() => [] as Array<{ id: string; collection: string | null }>),
    // The fields list depends on the companion leg — wait for it.
    enabled: !!jMeta,
    staleTime: 30_000,
    retry: false
  })
  const ids = rows?.map((r) => r.id)
  // An M2A leg whose allowed list did not come through still names each
  // row's collection on the row itself — take the target from the data.
  const target =
    staticTarget ?? (isM2A ? (rows?.find((r) => r.collection)?.collection ?? null) : null)
  const linked = ids?.length
  useEffect(() => {
    if (linked !== undefined) onCount?.(linked)
  }, [linked, onCount])
  useEffect(() => {
    if (target) onTarget?.(target)
  }, [target, onTarget])
  // No companion leg at all once the meta is in = nothing to resolve; say so
  // instead of pulsing forever.
  if (jMeta && !target && (!isM2A || rows)) return <Empty />
  if (!ids || !target)
    return (
      <span className='inline-block h-3.5 w-20 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
    )
  if (ids.length === 0) return <Empty />
  // Files read as the edit form's file rows (icon, name, type, size, date,
  // uploader, missing badge, download) minus remove/upload — a name list
  // says less and looks worse (user report).
  if (target === 'nivaro_files' && relation)
    return (
      <div className='mt-1'>
        <FileM2MField
          relation={relation as unknown as CMSRelation}
          parentId={parentId}
          allRelations={[]}
          disabled
        />
      </div>
    )
  return (
    <span className='flex flex-wrap gap-x-1.5 gap-y-0.5'>
      {(rows ?? []).map(({ id, collection }, i) => (
        <span
          key={`${collection ?? target}:${id}`}
          className='inline-flex items-center whitespace-nowrap'
        >
          <RelatedOrFile collection={collection ?? target} id={id} />
          {i < ids.length - 1 && <span className='text-slate-300 dark:text-slate-600'>,</span>}
        </span>
      ))}
    </span>
  )
}

/** Read-only child list for an O2M alias field — curated columns from a
 *  table layout when the grid assignment pins one. */
type ColumnPreset = { name: string; columns: string[] }

function ChildTable({
  collection,
  fkField,
  parentId,
  layoutId,
  presets,
  defaultPreset,
  onCount
}: {
  collection: string
  fkField: string
  parentId: string
  layoutId?: number | null
  /** The grid's named column views ('Line' / 'Deployment') — same membership
   *  rule as the edit grid: a preset filters the layout's columns, never widens. */
  presets?: ColumnPreset[]
  defaultPreset?: string | null
  /** Reports the row count once known — hide_empty hides the grid at 0. */
  onCount?: (n: number) => void
}) {
  const client = useNivaroClient()
  const drill = useDrilldown()
  const presetList = (presets ?? []).filter((p) => p && Array.isArray(p.columns))
  const [activePreset, setActivePreset] = useState<string>(() =>
    presetList.length >= 2
      ? (presetList.find((p) => p.name === defaultPreset)?.name ?? presetList[0].name)
      : '__all__'
  )
  const { data: childMeta } = useQuery({
    queryKey: ['cbv-collection-meta', collection],
    queryFn: () =>
      client
        .request<{ data: { relations: RelationRow[] } }>(get(`/collections/${collection}`))
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  const m2oOf = (field: string) =>
    (childMeta?.relations ?? []).find(
      (r) => r.many_collection === collection && r.many_field === field && r.one_collection
    )?.one_collection ?? null
  const { data: colsRes } = useQuery({
    queryKey: ['rrv-cols', collection, layoutId ?? null],
    queryFn: () =>
      client
        .request<{ data: FieldMeta[] }>(
          get(`/field-config/${collection}`, layoutId ? { layout_id: layoutId } : {})
        )
        .then((r) => ({
          // Lines carry their own number — sort by it and show it first.
          lineNo: (r.data ?? []).some((f) => f.field === 'line_number'),
          cols: (r.data ?? [])
            .filter(
              (f) =>
                !f.hidden &&
                !f.field.startsWith('__') &&
                (!f.field.includes('.') || f.interface === 'relation-path') &&
                f.field !== fkField &&
                ((layoutId ? (f as { layout_assigned?: boolean }).layout_assigned : true) ??
                  true) &&
                (f.interface === 'relation-path' ||
                  [
                    'string',
                    'text',
                    'integer',
                    'decimal',
                    'float',
                    'boolean',
                    'date',
                    'datetime',
                    'timestamp',
                    'uuid'
                  ].includes(f.type ?? ''))
            )
            .filter((f, i, arr) => arr.findIndex((x) => x.field === f.field) === i)
        })),
    staleTime: 5 * 60_000,
    retry: false
  })
  const allCols = colsRes?.cols ?? []
  const lineNoField = !!colsRes?.lineNo
  const presetSet =
    activePreset !== '__all__' ? presetList.find((p) => p.name === activePreset) : null
  const cols = useMemo(() => {
    if (!presetSet) return allCols
    const want = new Set(presetSet.columns)
    const kept = allCols.filter((c) => want.has(c.field))
    return kept.length > 0 ? kept : allCols
  }, [allCols, presetSet])
  // Sort / per-column filters / pagination — all server-side (same
  // conditions dialect as the collection browser).
  const [sort, setSort] = useState('')
  const [page, setPage] = useState(1)
  const [filters, setFilters] = useState<Record<string, { op: string; value: string }>>({})
  const debFilters = useDebounced(filters, 350)
  const conditions = useMemo(() => {
    const conds: Array<{ path: string[]; op: string; value: unknown }> = [
      { path: [fkField], op: '_eq', value: parentId }
    ]
    for (const [field, f] of Object.entries(debFilters)) {
      if (!f?.value.trim()) continue
      const raw = f.value.trim()
      const num = Number(raw)
      const value =
        f.op === '_contains'
          ? raw
          : raw === 'true' || raw === 'false'
            ? raw === 'true'
            : Number.isNaN(num)
              ? raw
              : num
      conds.push({ path: [field], op: f.op, value })
    }
    return JSON.stringify(conds)
  }, [debFilters, fkField, parentId])
  const PAGE = 25
  const {
    data: rowsRes,
    isLoading,
    isFetching
  } = useQuery({
    queryKey: ['rrv-rows', collection, fkField, parentId, sort, lineNoField, page, conditions],
    queryFn: () =>
      client.request<{ data: Array<Record<string, unknown>>; total?: number }>(
        get(`/items/${collection}`, {
          limit: PAGE,
          page,
          ...(sort ? { sort } : lineNoField ? { sort: 'line_number' } : {}),
          conditions
        })
      ),
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    retry: false
  })
  const rows = rowsRes?.data ?? []
  const total = rowsRes?.total ?? rows.length
  // The unfiltered count is the honest "does this grid have rows" answer — a
  // column filter narrowing to zero must not make the whole grid vanish.
  const userFiltered = Object.values(debFilters).some((f) => !!f?.value.trim())
  useEffect(() => {
    if (rowsRes && !userFiltered) onCount?.(total)
  }, [rowsRes, userFiltered, total, onCount])
  const dottedCols = cols.filter((c) => c.field.includes('.'))
  const rowIds = rows.map((r) => String(r.id))
  const { data: resolved } = useQuery<{
    rows: Record<string, Record<string, { value: string; ids: string[] }>>
    targets: Record<string, string | null>
  }>({
    queryKey: [
      'rrv-resolve-paths',
      collection,
      dottedCols.map((c) => c.field).join(','),
      rowIds.join(',')
    ],
    queryFn: () =>
      client
        .request<{
          data: {
            rows: Record<string, Record<string, { value: string; ids: string[] }>>
            targets: Record<string, string | null>
          }
        }>(
          get(`/items/${collection}/resolve-paths`, {
            ids: rowIds.join(','),
            paths: dottedCols.map((c) => c.field).join(',')
          })
        )
        .then((r) => r.data ?? { rows: {}, targets: {} })
        .catch(() => ({ rows: {}, targets: {} })),
    enabled: dottedCols.length > 0 && rowIds.length > 0,
    staleTime: 30_000
  })
  // Lines carry their own number — show it first, the way the grid does.
  const hasLineNo = lineNoField && rows.some((r) => r.line_number != null)
  const totalPages = Math.max(1, Math.ceil(total / PAGE))
  const setFilter = (field: string, op: string, value: string) => {
    setPage(1)
    setFilters((f) => {
      const next = { ...f }
      if (value) next[field] = { op, value }
      else delete next[field]
      return next
    })
  }
  const toggleSort = (field: string) => {
    setPage(1)
    setSort((cur) => (cur === field ? `-${field}` : cur === `-${field}` ? '' : field))
  }
  if (isLoading)
    return (
      <div className='space-y-1.5 py-2'>
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className='h-6 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]'
          />
        ))}
      </div>
    )
  if (rows.length === 0 && Object.keys(debFilters).length === 0)
    return <p className='py-3 text-[12px] text-slate-400'>No records</p>
  const cell = (row: Record<string, unknown>, f: FieldMeta) => {
    if (f.field.includes('.')) {
      const pv = resolved?.rows[String(row.id)]?.[f.field]
      if (!resolved)
        return (
          <span className='inline-block h-3 w-14 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
        )
      if (!pv || pv.value === '') return <Empty />
      const target = resolved.targets[f.field]
      const id = pv.ids?.[0]
      if (drill && target && id)
        return (
          <RecordHoverCard collection={target} id={id}>
            <button
              type='button'
              onClick={(e) => {
                e.stopPropagation()
                drill.open({ collection: target, itemId: String(id) })
              }}
              className='inline-block max-w-full truncate text-left align-bottom underline decoration-slate-300 underline-offset-2 hover:text-[#007a99] dark:decoration-slate-600 dark:hover:text-nvr-cyan'
            >
              {pv.value}
            </button>
          </RecordHoverCard>
        )
      return pv.value
    }
    const v = row[f.field]
    // An unset yes/no reads "No", as its switch on the form does.
    if (f.type === 'boolean' && v == null) return <BoolPill value={false} />
    if (v == null || v === '') return <Empty />
    const target = m2oOf(f.field)
    if (target === 'nivaro_users')
      return (
        <span className='inline-block'>
          <UserChip userId={String(v)} size='compact' />
        </span>
      )
    if (target) return <RelatedOrFile collection={target} id={v} />
    if (f.type === 'boolean') return <BoolPill value={v} />
    // Money only when the field says so (a quantity of 2.5 is not $2.50); ids / PO
    // numbers as stored; the rest grouped (lib/number-kind.ts).
    if (f.type === 'decimal' || f.type === 'float' || f.type === 'integer')
      return formatFieldNumber(v, f) || String(v)
    if (f.type === 'date' || f.type === 'datetime' || f.type === 'timestamp') return fmtDate(v)
    const s = String(v)
    return s.length > 48 ? `${s.slice(0, 48)}…` : s
  }
  const numeric = (f: FieldMeta) =>
    ['decimal', 'float', 'integer'].includes(f.type ?? '') &&
    !m2oOf(f.field) &&
    !f.field.includes('.')
  // Aggregate footer — the same `options.aggregate` the edit grid honours
  // (sum / avg / min / max / count), over the rows on screen.
  const optsOf = (f: FieldMeta): Record<string, unknown> => {
    const raw = f.options
    if (!raw) return {}
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as Record<string, unknown>
      } catch {
        return {}
      }
    }
    return raw as Record<string, unknown>
  }
  const aggOf = (f: FieldMeta) => {
    const a = optsOf(f).aggregate
    return typeof a === 'string' && ['sum', 'avg', 'min', 'max', 'count'].includes(a) ? a : null
  }
  const hasFooter = cols.some((f) => aggOf(f))
  const footerCell = (f: FieldMeta) => {
    const agg = aggOf(f)
    if (!agg) return null
    const nums = rows.map((r) => Number(r[f.field])).filter((n) => !Number.isNaN(n))
    let result: number | null = null
    if (agg === 'count') result = rows.length
    else if (nums.length > 0) {
      if (agg === 'sum') result = nums.reduce((a, b) => a + b, 0)
      else if (agg === 'avg') result = nums.reduce((a, b) => a + b, 0) / nums.length
      else if (agg === 'min') result = Math.min(...nums)
      else if (agg === 'max') result = Math.max(...nums)
    }
    if (result === null) return '—'
    const fmt = optsOf(f).format
    if (agg === 'count' || fmt === 'int') return fmtNumber(Math.round(result))
    if (numberKindOf(f) === 'money')
      return formatCurrency(result, { currency: numberCurrencyOf(f) ?? 'USD' })
    return formatGrouped(result, 2)
  }
  const sortable = (f: FieldMeta) => !m2oOf(f.field) && !f.field.includes('.')
  const filterKind = (f: FieldMeta): 'text' | 'num' | 'bool' | null => {
    if (m2oOf(f.field) || f.field.includes('.')) return null
    if (f.type === 'boolean') return 'bool'
    if (['integer', 'decimal', 'float'].includes(f.type ?? '')) return 'num'
    if (['string', 'text'].includes(f.type ?? '')) return 'text'
    return null
  }
  const anyFilterable = cols.some((f) => filterKind(f) != null)
  return (
    <div>
      {presetList.length >= 2 && (
        <div className='mb-1.5 flex flex-wrap items-center gap-1' data-read-presets>
          {[
            { name: '__all__', label: 'All' },
            ...presetList.map((p) => ({ name: p.name, label: p.name }))
          ].map((p) => (
            <button
              key={p.name}
              type='button'
              onClick={() => setActivePreset(p.name)}
              aria-pressed={activePreset === p.name}
              className={`rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                activePreset === p.name
                  ? 'border-nvr-cyan bg-nvr-cyan/10 text-[#007a99] dark:text-nvr-cyan'
                  : 'border-slate-200 text-slate-500 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
      <div
        className={`overflow-x-auto rounded-md border border-slate-200 dark:border-slate-700 ${isFetching && !isLoading ? 'opacity-70' : ''}`}
      >
        <table className='w-full' style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr className='border-b border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800'>
              {hasLineNo && (
                <th className='h-7 w-8 px-2 text-right text-[9.5px] font-bold uppercase tracking-wider text-slate-400'>
                  #
                </th>
              )}
              {cols.map((f) => {
                const active = sort === f.field || sort === `-${f.field}`
                return (
                  <th
                    key={f.field}
                    onClick={() => sortable(f) && toggleSort(f.field)}
                    className={`h-7 select-none whitespace-nowrap px-2.5 text-[9.5px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 ${numeric(f) ? 'text-right' : 'text-left'} ${sortable(f) ? 'cursor-pointer hover:text-slate-700 dark:hover:text-slate-200' : ''}`}
                  >
                    {f.label || titleCase(f.field)}
                    {sortable(f) && (
                      <span className={active ? 'ml-0.5 text-[#00a5cc]' : 'ml-0.5 text-slate-300'}>
                        {active ? (sort.startsWith('-') ? '▼' : '▲') : '⇅'}
                      </span>
                    )}
                  </th>
                )
              })}
            </tr>
            {anyFilterable && (
              <tr className='border-b border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800'>
                {hasLineNo && <th className='px-1.5 py-1' />}
                {cols.map((f) => {
                  const kind = filterKind(f)
                  const cur = filters[f.field]
                  return (
                    <th key={f.field} className='px-1.5 py-1 font-normal'>
                      {kind === 'text' && (
                        <input
                          value={cur?.value ?? ''}
                          onChange={(e) => setFilter(f.field, '_contains', e.target.value)}
                          placeholder='Filter…'
                          aria-label={`Filter ${f.field}`}
                          className='h-6 w-full min-w-[56px] rounded border border-slate-200 bg-white px-1.5 text-[10.5px] font-normal normal-case tracking-normal outline-none focus:border-nvr-cyan/50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100'
                        />
                      )}
                      {kind === 'num' && (
                        <span className='flex items-center gap-0.5'>
                          <SimpleSelectXs
                            value={cur?.op ?? '_eq'}
                            onChange={(v) => setFilter(f.field, v, cur?.value ?? '')}
                            options={[
                              { value: '_eq', label: '=' },
                              { value: '_gte', label: '≥' },
                              { value: '_lte', label: '≤' }
                            ]}
                            ariaLabel={`Filter op ${f.field}`}
                          />
                          <input
                            type='number'
                            value={cur?.value ?? ''}
                            onChange={(e) => setFilter(f.field, cur?.op ?? '_eq', e.target.value)}
                            aria-label={`Filter ${f.field}`}
                            className='h-6 w-full min-w-[48px] rounded border border-slate-200 bg-white px-1 text-[10.5px] font-normal outline-none focus:border-nvr-cyan/50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100'
                          />
                        </span>
                      )}
                      {kind === 'bool' && (
                        <SimpleSelectXs
                          value={cur?.value ?? ''}
                          onChange={(v) => setFilter(f.field, '_eq', v)}
                          options={[
                            { value: '', label: 'All' },
                            { value: 'true', label: 'Yes' },
                            { value: 'false', label: 'No' }
                          ]}
                          ariaLabel={`Filter ${f.field}`}
                          className='w-full'
                        />
                      )}
                    </th>
                  )
                })}
              </tr>
            )}
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={cols.length + (hasLineNo ? 1 : 0)}
                  className='py-4 text-center text-[12px] text-slate-400'
                >
                  No matches — adjust filters
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr
                key={String(row.id)}
                onClick={
                  drill ? () => drill.open({ collection, itemId: String(row.id) }) : undefined
                }
                className={`border-b border-slate-100 last:border-0 dark:border-slate-800 ${
                  drill ? 'cursor-pointer hover:bg-nvr-cyan/5 dark:hover:bg-nvr-cyan/10' : ''
                }`}
              >
                {hasLineNo && (
                  <td className='px-2 py-1.5 text-right text-[11px] tabular-nums text-slate-400'>
                    {row.line_number == null ? '' : String(row.line_number)}
                  </td>
                )}
                {cols.map((f) => (
                  <td
                    key={f.field}
                    className={`whitespace-nowrap px-2.5 py-1.5 text-[12px] text-slate-700 dark:text-slate-200 ${numeric(f) ? 'text-right' : ''}`}
                  >
                    {cell(row, f)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {hasFooter && rows.length > 0 && (
            <tfoot>
              <tr
                data-read-grid-footer
                className='border-t border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-600 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-300'
              >
                {hasLineNo && <td />}
                {cols.map((f) => {
                  const agg = aggOf(f)
                  return (
                    <td
                      key={f.field}
                      className={`whitespace-nowrap px-2.5 py-1.5 ${numeric(f) ? 'text-right' : ''}`}
                    >
                      {agg && (
                        <>
                          <span className='mr-1 font-mono text-[10px] text-slate-400'>
                            {agg.toUpperCase()}
                          </span>
                          <span className='tabular-nums'>{footerCell(f)}</span>
                        </>
                      )}
                    </td>
                  )
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {total > PAGE && (
        <div className='mt-1.5 flex items-center justify-between'>
          <p className='text-[11px] tabular-nums text-slate-400'>
            {((page - 1) * PAGE + 1).toLocaleString('en-US')}–
            {Math.min(page * PAGE, total).toLocaleString('en-US')} of{' '}
            {total.toLocaleString('en-US')}
          </p>
          <span className='flex items-center gap-0.5'>
            <button
              type='button'
              disabled={page <= 1}
              onClick={() => setPage(1)}
              aria-label='First page'
              data-tip='First page'
              className='h-6 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
            >
              «
            </button>
            <button
              type='button'
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className='h-6 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
            >
              ← Prev
            </button>
            <span className='min-w-[48px] text-center text-[11px] tabular-nums text-slate-500'>
              {page} / {totalPages.toLocaleString('en-US')}
            </span>
            <button
              type='button'
              disabled={page >= totalPages}
              onClick={() => setPage((p) => p + 1)}
              className='h-6 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
            >
              Next →
            </button>
            <button
              type='button'
              disabled={page >= totalPages}
              onClick={() => setPage(totalPages)}
              aria-label='Last page'
              data-tip='Last page'
              className='h-6 rounded px-2 text-[11px] text-slate-600 hover:bg-slate-100 disabled:opacity-30 dark:text-slate-300 dark:hover:bg-slate-800'
            >
              »
            </button>
          </span>
        </div>
      )}
    </div>
  )
}

function RecordReadViewBody({
  collection,
  itemId: itemIdProp,
  layoutData: layoutDataProp,
  design,
  flush,
  renderSlot,
  integrityMarks,
  renderGrid,
  onEditSection,
  gridCounts
}: {
  collection: string
  /** Required outside design mode. */
  itemId?: string
  /** Required outside design mode. */
  layoutData?: ReadViewLayout
  /** Layout editor canvas (spec §7.3): render this draft layout with the
   *  preview record's values; no layout, record or field-config reads, no
   *  live updates, every section/field/header item/slot selectable. */
  design?: LayoutDesignProp
  /** Host already pads and scrolls the body (the record form's Summary mode). */
  flush?: boolean
  /**
   * Page-slot sentinels (`__comments__`, `__tasks__`, …) the host wants to
   * keep LIVE inside the read view — Summary mode is read-only for the
   * record's fields, but notes and tasks stay editable. Return null to
   * skip a slot. A slot placed in a section renders inside that card; the
   * rest render full-width under the cards, in layout order.
   */
  renderSlot?: (key: string, assignment: LayoutAssignment) => ReactNode
  /** Summary-mode hosts: a pencil on every section header that hands back the
   *  group key + its first field so the host can flip to Edit and land there
   *  (whole-form flip + scroll was the only way in). */
  onEditSection?: (groupKey: string, firstField: string | null) => void
  /**
   * Summary mode hides the data-integrity banner but must not hide the
   * problem: with this on, every field (or child grid) that carries a
   * finding gets an amber mark whose tip lists the messages.
   */
  integrityMarks?: boolean
  /**
   * Host-rendered child grid for an O2M alias — the record form passes its
   * real inline grid in read-only mode so Summary keeps everything the edit
   * grid decorates (PO match dots, row lints, submission errors, presets,
   * aggregate footer). Return null to fall back to the plain child table.
   */
  renderGrid?: (assignment: LayoutAssignment) => ReactNode
  /** Row counts per O2M alias when the host renders the grids (hide_empty). */
  gridCounts?: Record<string, number>
}) {
  const client = useNivaroClient()
  // #2703: labels that change with the record's state or the reader's role.
  const placementText = usePlacementTextContext()
  // Design mode: the passed draft layout and preview record replace the
  // fetched ones; "show everything" keeps hidden and empty placements on the
  // canvas so they can still be selected.
  const designRecord = design ? (design.record ?? {}) : null
  const showAll = !!design?.context.showHidden
  const itemId = design ? String(design.record?.id ?? '') : (itemIdProp ?? '')
  const layoutData = useMemo<ReadViewLayout>(
    () =>
      design
        ? ({
            ...design.layout,
            layout: design.layout.layout ?? { id: 0, name: '' }
          } as unknown as ReadViewLayout)
        : (layoutDataProp as ReadViewLayout),
    [design, layoutDataProp]
  )
  const fieldTarget = (a: LayoutAssignment): DesignTarget => ({
    kind: isDisplayFormulaField(a.field) ? 'slot' : 'field',
    field: a.field,
    group_key: a.group_key ?? null
  })
  const shell = (target: DesignTarget, node: ReactNode, hidden = false) =>
    design ? (
      <DesignNode target={target}>
        {hidden ? (
          <div data-design-hidden className='opacity-40'>
            {node}
          </div>
        ) : (
          node
        )}
      </DesignNode>
    ) : (
      node
    )
  // #23 — "changed 2h ago by X" on every scalar label: one field-touch read
  // over every plain field the board shows (the header chips share the key
  // shape, react-query dedupes).
  const touchFields = useMemo(
    () =>
      [
        ...new Set(
          (design ? [] : (layoutData?.assignments ?? []))
            .map((a) => a.field)
            .filter((f) => f && !f.startsWith('__') && !f.includes('.'))
        )
      ].sort(),
    [layoutData, design]
  )
  const { data: touches } = useFieldTouches(collection, itemId, touchFields)
  // Called as a function, not mounted as <TouchMark/>: a component declared
  // in render remounts every render, which would close the request popover.
  const touchMark = (field: string) => {
    const t = touches?.[field]
    if (!t) return null
    const machine = t.via !== 'user'
    // #617 — an inbound write names its caller; the dot opens the request.
    if (t.caller && t.activity_id) {
      return (
        <InboundRequestPopover
          activityId={t.activity_id}
          callerName={t.caller.name}
          collection={collection}
          itemId={itemId}
        >
          <button
            type='button'
            data-field-touch={field}
            data-field-touch-caller={t.caller.key}
            data-tip={`Changed ${formatRelative(t.at)} by ${t.caller.name} (through the API) — click for the request`}
            aria-label={`Changed ${formatRelative(t.at)} by ${t.caller.name} through the API`}
            className='ml-1 inline-flex min-w-0 items-center gap-1 overflow-hidden rounded-full bg-amber-50 px-1.5 align-middle text-[9.5px] font-medium leading-4 text-amber-800 hover:bg-amber-100 dark:bg-amber-400/10 dark:text-amber-300 dark:hover:bg-amber-400/20'
          >
            <span className='h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400' aria-hidden />
            <TouchTagText name={t.caller.name} at={t.at} />
          </button>
        </InboundRequestPopover>
      )
    }
    return (
      <span
        data-field-touch={field}
        data-tip={`Changed ${formatRelative(t.at)} by ${t.who}${machine ? ` · ${t.via}` : ''}`}
        role='img'
        aria-label={`Changed ${formatRelative(t.at)} by ${t.who}`}
        className={`ml-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full align-middle ${machine ? 'bg-amber-400' : 'bg-slate-300 dark:bg-slate-600'}`}
      />
    )
  }
  const { data: integrity } = useRecordIntegrity(collection, itemId, !!integrityMarks && !design)
  const integrityMap = useMemo(
    () => (integrityMarks && integrity?.enabled ? integrityByField(integrity.findings) : null),
    [integrityMarks, integrity]
  )
  const IntegrityMark = ({ field }: { field: string }) => {
    const list = integrityMap?.get(field)
    if (!list || list.length === 0) return null
    const tip = list.map((f) => f.message || f.rule).join('\n')
    return (
      <span
        data-integrity-mark={field}
        data-tip={tip}
        role='img'
        aria-label={`${list.length} data integrity issue${list.length === 1 ? '' : 's'}: ${tip}`}
        className='ml-1.5 inline-flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-amber-400/90 px-1 align-middle text-[9px] font-bold leading-none text-amber-950 dark:bg-amber-400 dark:text-amber-950'
      >
        {list.length > 1 ? list.length : '!'}
      </span>
    )
  }
  const { data: meta } = useQuery({
    queryKey: ['cbv-collection-meta', collection],
    queryFn: () =>
      client
        .request<{ data: { fields: FieldMeta[]; relations: RelationRow[] } }>(
          get(`/collections/${collection}`)
        )
        .then((r) => r.data),
    staleTime: 10 * 60_000,
    retry: false
  })
  const qc = useQueryClient()
  // Summary keeps its own copy (it diffs refetches to highlight what moved),
  // but its FIRST copy is the record form's: the host has just read the same
  // `GET /items/<c>/<id>` under ['item', …]. Seeding from it (with its age,
  // so staleTime still applies) saves a second read of the record per load.
  const { data: fetchedRecord } = useQuery({
    queryKey: ['rrv-record', collection, itemId],
    enabled: !design,
    queryFn: () =>
      client
        .request<{ data: Record<string, unknown> }>(get(`/items/${collection}/${itemId}`))
        .then((r) => r.data),
    initialData: () =>
      qc.getQueryData<Record<string, unknown>>(['item', collection, itemId]) ?? undefined,
    initialDataUpdatedAt: () => qc.getQueryState(['item', collection, itemId])?.dataUpdatedAt,
    staleTime: 30_000,
    retry: false
  })
  // Relation-path placements ('funding_authorization.funding_available') have no column on the
  // record: one batched read resolves them, as the record form does, and they merge in by path.
  const pathFields = useMemo(
    () =>
      [
        ...new Set(
          (layoutData?.assignments ?? [])
            .map((a) => a.field)
            .filter((f) => f && !f.startsWith('__') && f.includes('.'))
        )
      ].sort(),
    [layoutData]
  )
  const { data: resolvedPaths } = useQuery({
    queryKey: ['resolve-paths', collection, itemId, pathFields.join(',')],
    enabled: !design && !!itemId && pathFields.length > 0,
    queryFn: () =>
      client
        .request<{
          data: Record<string, { value: string; ids: string[]; target_collection: string | null }>
        }>(get(`/items/${collection}/${itemId}/resolve-paths`, { paths: pathFields.join(',') }))
        .then((r) => r.data ?? {}),
    staleTime: 30_000,
    retry: false
  })
  const record = useMemo(() => {
    const base = designRecord ?? fetchedRecord
    if (!base || !resolvedPaths || design) return base
    const merged: Record<string, unknown> = { ...base }
    for (const [path, pv] of Object.entries(resolvedPaths)) merged[path] = pv.value
    return merged
  }, [designRecord, fetchedRecord, resolvedPaths, design])
  // #1869 — Summary refreshes when someone else writes the record, and the
  // values that moved briefly highlight (edit mode shows its own ghosts).
  useLiveRecord(collection, design ? null : itemId, (batch) => {
    if (batch.aspectsOnly || batch.deleted) return
    void qc.invalidateQueries({ queryKey: ['rrv-record', collection, itemId] })
    void qc.invalidateQueries({ queryKey: ['field-touch', collection, itemId] })
  })
  const prevRecordRef = useRef<Record<string, unknown> | null>(null)
  const [flashFields, setFlashFields] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    const prev = prevRecordRef.current
    prevRecordRef.current = record ?? null
    if (design || !prev || !record || prev === record) return
    const moved = Object.keys(record).filter(
      (k) => !k.startsWith('__') && JSON.stringify(prev[k]) !== JSON.stringify(record[k])
    )
    if (moved.length === 0) return
    setFlashFields(new Set(moved))
    const t = setTimeout(() => setFlashFields(new Set()), 2400)
    return () => clearTimeout(t)
  }, [record, design])
  const flashClass = (field: string) =>
    flashFields.has(field) ? ' nvr-value-pulse-bg rounded-sm' : ''
  // The layout's field-config merges assignment overrides (hidden, labels,
  // interfaces) the way the edit form sees them — the raw registry does not.
  // Design mode reads the draft's overrides directly (the server's merge is of
  // the saved layout), so it skips this read.
  const { data: layoutFields } = useQuery({
    queryKey: ['rrv-field-config', collection, layoutData.layout.id],
    enabled: !design,
    queryFn: () =>
      client
        .request<{ data: FieldMeta[] }>(
          get(`/field-config/${collection}`, { layout_id: layoutData.layout.id })
        )
        .then((r) => r.data ?? [])
        .catch(() => null),
    staleTime: 5 * 60_000,
    retry: false
  })
  const fieldByName = useMemo(
    () => new Map((layoutFields ?? meta?.fields ?? []).map((f) => [f.field, f])),
    [layoutFields, meta]
  )
  const relations = meta?.relations ?? []
  const m2oTarget = (field: string) =>
    relations.find(
      (r) => r.many_collection === collection && r.many_field === field && r.one_collection
    )?.one_collection ?? null
  // Same alias rule as the edit form: an O2M/M2M assignment is keyed by the
  // alias field OR by the child table's own name (the `workflows_files` form
  // a second grid on one relation has to use).
  const aliasChild = (field: string) =>
    relations.find(
      (r) =>
        r.one_collection === collection && (r.one_field === field || r.many_collection === field)
    ) ?? null

  // Same gate as the edit form: assignment visibility, the layout's hidden
  // override, and the field's own hidden flag.
  const isHiddenAssignment = (a: LayoutAssignment) =>
    !(
      (a.is_visible === undefined || !!a.is_visible) &&
      parseOverrides(a.overrides).hidden !== true &&
      !fieldByName.get(a.field)?.hidden
    )
  const visible = layoutData.assignments.filter(
    (a) =>
      (!a.field.startsWith('__') ||
        isDisplayFormulaField(a.field) ||
        // A host block (a whole panel the host draws on the form) has no read-view face.
        (isHostDisplayField(a.field) && !isHostBlockField(a.field))) &&
      (showAll || !isHiddenAssignment(a))
  )
  // Widget slots (statistics / query tables) render in read views too — the
  // slot itself is read-only by nature, and a drill-down without its numbers
  // is just a field list.
  const widgetSlots = layoutData.assignments.filter(
    (a) =>
      a.field.startsWith('__widget_') &&
      a.widget_id != null &&
      (showAll || a.is_visible === undefined || !!a.is_visible)
  )
  const slotBindings = (a: LayoutAssignment): InputBinding[] => {
    if (!a.input_bindings) return []
    try {
      return JSON.parse(String(a.input_bindings)) as InputBinding[]
    } catch {
      return []
    }
  }
  // Non-widget sentinel slots the host chose to render (see `renderSlot`).
  const liveSlots =
    renderSlot || design
      ? layoutData.assignments
          .filter(
            (a) =>
              a.field.startsWith('__') &&
              !a.field.startsWith('__widget_') &&
              !isDisplayFormulaField(a.field) &&
              !isHostDisplayField(a.field) &&
              (showAll || a.is_visible === undefined || !!a.is_visible)
          )
          .sort((a, b) => a.sort - b.sort)
      : []
  // Only slots the host actually renders count as content — a `__pdf__` or
  // `__pipeline__` slot the host declines must not keep an empty card alive.
  // Ungrouped slots split by what they are: the pipeline slot (state track,
  // owners, approval chain) LEADS the board — where the record stands is the
  // first thing a reader wants — while the conversation slots (notes, tasks)
  // follow the facts.
  // The addendums slot follows the pipeline: an addendum in approval is the
  // other half of "where the record stands".
  const LEADING_ORDER = ['__pipeline__', '__addendums__']
  const LEADING_SLOTS = new Set(LEADING_ORDER)
  // On the design canvas a slot the host does not render still shows, as a
  // named placeholder card, so it can be selected and moved.
  const slotNode = (a: LayoutAssignment): ReactNode =>
    renderSlot?.(a.field, a) ??
    (design ? (
      <div className='rounded-xl border border-dashed border-slate-300 bg-white px-5 py-3 text-[12px] font-medium text-slate-500 dark:border-slate-600 dark:bg-slate-900/40 dark:text-slate-400'>
        {a.label_override || titleCase(a.field.replace(/^_+|_+$/g, ''))}
      </div>
    ) : null)
  const liveNodes = (groupKey: string | null, position: 'leading' | 'trailing' = 'trailing') =>
    renderSlot || design
      ? liveSlots
          .filter((a) =>
            groupKey === null
              ? a.group_key == null && (position === 'leading') === LEADING_SLOTS.has(a.field)
              : a.group_key === groupKey
          )
          .sort((a, b) =>
            position === 'leading' && groupKey === null
              ? LEADING_ORDER.indexOf(a.field) - LEADING_ORDER.indexOf(b.field)
              : 0
          )
          .map((a) => ({ key: a.field, a, node: slotNode(a) }))
          .filter((s) => s.node != null)
      : []
  const renderLiveSlots = (
    groupKey: string | null,
    position: 'leading' | 'trailing' = 'trailing'
  ) => {
    const nodes = liveNodes(groupKey, position)
    if (nodes.length === 0) return null
    return (
      <div
        className={position === 'leading' ? 'mb-4 space-y-4' : 'mt-3 space-y-4'}
        data-read-live-slots={position}
      >
        {nodes.map((s) => (
          <div key={s.key}>
            {shell(
              { kind: 'slot', field: s.a.field, group_key: s.a.group_key ?? null },
              s.node,
              isHiddenAssignment(s.a)
            )}
          </div>
        ))}
      </div>
    )
  }
  // A read view is for reading — a widget with nothing to show ("No
  // items yet") is pure chrome here (empty slots just take up
  // space). Widgets report content through onContentChange; unreported =
  // empty, so a slot only appears once it has something. The slot stays
  // MOUNTED (hidden) so its fetch and report keep running.
  const [widgetContent, setWidgetContent] = useState<Record<string, boolean>>({})
  const widgetHasContent = (key: string) => showAll || widgetContent[key] === true
  // Related-record counts (child grids, M2M chips) reported by their renderers
  // — under hide_empty a grid with no rows or an alias with no links is as
  // empty as a blank scalar, and a "Files" section with nothing in it goes.
  const [relCounts, setRelCounts] = useState<Record<string, number>>({})
  const countReporter = useCallback(
    (field: string) => (n: number) =>
      setRelCounts((cur) => (cur[field] === n ? cur : { ...cur, [field]: n })),
    []
  )
  const [relTargets, setRelTargets] = useState<Record<string, string>>({})
  const targetReporter = useCallback(
    (field: string) => (t: string) =>
      setRelTargets((cur) => (cur[field] === t ? cur : { ...cur, [field]: t })),
    []
  )
  const renderWidgets = (groupKey: string | null) => {
    const slots = widgetSlots
      .filter((w) => w.group_key === groupKey)
      .sort((a, b) => a.sort - b.sort)
    if (slots.length === 0) return null
    const anyShown = slots.some((w) => widgetHasContent(w.field))
    return (
      <div className={anyShown ? 'mt-3 space-y-4' : 'hidden'} data-read-widgets>
        {slots.map((w) => (
          <div key={w.field} hidden={!widgetHasContent(w.field)}>
            {shell(
              { kind: 'slot', field: w.field, group_key: w.group_key ?? null },
              <WidgetSlot
                widgetId={w.widget_id as number}
                inputBindings={slotBindings(w)}
                itemDraft={record ?? {}}
                itemCollection={collection}
                ready={!!record}
                label={w.label_override ?? undefined}
                defaultExpanded={w.default_expanded == null ? true : !!w.default_expanded}
                onContentChange={(has) =>
                  setWidgetContent((cur) =>
                    cur[w.field] === has ? cur : { ...cur, [w.field]: has }
                  )
                }
              />,
              isHiddenAssignment(w)
            )}
          </div>
        ))}
      </div>
    )
  }
  // #3228: sections a show-when rule hides say why ("Unit Selection shows when Type is
  // Capital") and may be shown anyway — this view is read-only already. Never a section
  // whose fields the reader may not read (the record read leaves those out), never one
  // the layout keeps quiet (conditions.quiet_hidden_sections).
  const [shownAnyway, setShownAnyway] = useState<ReadonlySet<string>>(() => new Set())
  const ruleHidden =
    showAll || !record
      ? []
      : ruleHiddenGroups({
          groups: layoutData.groups.filter(
            (g) => g.type !== 'container' && g.visibility_mode !== 'new_only'
          ),
          values: record,
          fields: [...fieldByName.values()],
          choices: choiceLabelsFrom([...fieldByName.values()]),
          quiet: quietHiddenSectionsOf((layoutData.layout as { conditions?: unknown }).conditions),
          readable: (key) =>
            groupHasReadableField(
              layoutData.assignments.filter((a) => a.group_key === key).map((a) => a.field),
              record,
              !!design
            )
        })
  const toggleShownAnyway = (key: string) =>
    setShownAnyway((cur) => {
      const next = new Set(cur)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  // Read mode has no wizard: a steps/tabs container is an INPUT pattern.
  // Every group renders as a card in layout order — a container expands into
  // its child steps in place, so the whole record reads top to bottom.
  const groups = [...layoutData.groups]
    .sort((a, b) => a.sort - b.sort)
    // The edit form's group gate: a new-record-only group never shows on a
    // saved record (read mode only ever renders saved records).
    .filter((g) => showAll || g.visibility_mode !== 'new_only')
    // …and a section whose visible_when rules the record fails (a Unit Selection step on a
    // Non-Unit request) — the same evaluator the form's conditional steps use.
    .filter(
      (g) =>
        showAll || !record || shownAnyway.has(g.key) || matchesVisibleWhen(g.visible_when, record)
    )
  // Sections the layout collapses by default start collapsed here too — the
  // same first impression as the form; the header expands them.
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set())
  const isOpen = (g: LayoutGroup) => !g.is_collapsed || openKeys.has(g.key)
  const toggleOpen = (key: string) =>
    setOpenKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  // Layout editor: Expand all / Collapse all (#2627) and Find (#2620).
  const fold = design?.context.fold ?? null
  const reveal = design?.context.reveal ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: one fold per press (seq)
  useEffect(() => {
    if (fold) setOpenKeys(fold.open ? new Set(layoutData.groups.map((g) => g.key)) : new Set())
  }, [fold?.seq])
  // biome-ignore lint/correctness/useExhaustiveDependencies: one reveal per request (seq)
  useEffect(() => {
    const key = reveal ? revealGroupKey(reveal.target) : null
    if (key) setOpenKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)))
  }, [reveal?.seq])
  const sectionGroups: LayoutGroup[] = []
  for (const g of groups) {
    if (g.type === 'container') {
      for (const c of groups.filter((x) => x.container_id != null && x.container_id === g.id))
        sectionGroups.push(c)
      continue
    }
    if (g.container_id != null) continue
    sectionGroups.push(g)
  }

  const isM2M = (a: LayoutAssignment) => !!aliasChild(a.field)?.junction_field
  const isRich = (a: LayoutAssignment) => {
    const iface = String(
      (parseOverrides(a.overrides).interface as string | undefined) ??
        fieldByName.get(a.field)?.interface ??
        ''
    )
    return /rich|wysiwyg|editorjs/i.test(iface)
  }
  const renderValue = (a: LayoutAssignment) => {
    const f = fieldByName.get(a.field)
    const ov = parseOverrides(a.overrides)
    // A yes/no the layout lets people switch from Summary (placement `summary_toggle`).
    if (ov.summary_toggle === true && !design && itemId && record)
      return (
        <SummaryToggle
          collection={collection}
          itemId={String(itemId)}
          field={a.field}
          value={record[a.field]}
          label={labelFor(a)}
        />
      )
    // A host display: the host app draws it from the stored record (lib/host-displays.ts).
    if (isHostDisplayField(a.field))
      return (
        <HostReadValue
          field={a.field}
          draft={record ?? {}}
          itemId={itemId || null}
          collection={collection}
        />
      )
    // #2712: computed here from the record's values; never stored.
    if (isDisplayFormulaField(a.field)) {
      const df = displayFormulaOf(ov)
      const r = evaluateDisplayFormula(df?.expr ?? '', record ?? {})
      return (
        <span data-display-formula={a.field} className='tabular-nums'>
          {r.error ? '—' : formatDisplayValue(r.value, df ?? { format: '', currency: null })}
        </span>
      )
    }
    const m2m = aliasChild(a.field)
    // Design canvas without a preview record: no parent to read links for.
    if (design && !itemId && m2m?.junction_field) return <Empty />
    if (m2m?.junction_field && m2m.many_collection && m2m.many_field)
      return (
        <M2MValue
          junction={m2m.many_collection}
          parentFk={m2m.many_field}
          junctionField={m2m.junction_field}
          parentId={itemId}
          onCount={countReporter(a.field)}
          onTarget={targetReporter(a.field)}
          relation={m2m}
        />
      )
    const v = record?.[a.field]
    const target = m2oTarget(a.field)
    if (target === 'nivaro_users' && v != null)
      return (
        <span className='inline-block'>
          <UserChip userId={String(v)} size='compact' />
        </span>
      )
    if (target) return <RelatedOrFile collection={target} id={v} />
    // An unset yes/no reads "No", as its switch on the form does.
    if (f?.type === 'boolean' && (v == null || v === '')) return <BoolPill value={false} />
    if (v == null || v === '') return <Empty />
    if (f?.type === 'boolean')
      return (
        <BoolPill
          value={v}
          trueTone={
            ((ov.options ?? {}) as { trueTone?: 'positive' | 'danger' }).trueTone ?? 'positive'
          }
        />
      )
    const ovOpts = (ov.options ?? {}) as { format?: string }
    if (isRich(a) && typeof v === 'string') {
      // Legacy EditorJS docs render as their plain words; HTML renders as HTML.
      if (/^\s*\{/.test(v))
        return (
          <div className='min-w-0 whitespace-pre-wrap font-normal [overflow-wrap:anywhere]'>
            {richTextToPlain(v)}
          </div>
        )
      return (
        <div
          className='rrv-prose min-w-0 font-normal leading-relaxed [overflow-wrap:anywhere] [&_a]:underline [&_h1]:text-[15px] [&_h1]:font-semibold [&_h2]:text-[14px] [&_h2]:font-semibold [&_h3]:font-semibold [&_li]:ml-4 [&_ol]:list-decimal [&_p]:my-1 [&_ul]:list-disc'
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized above
          dangerouslySetInnerHTML={{ __html: sanitizeHtml(v) }}
        />
      )
    }
    if (ovOpts.format === 'currency')
      return (
        <span className='tabular-nums'>
          {formatCurrency(v, { currency: numberCurrencyOf(f) ?? 'USD' }) || String(v)}
        </span>
      )
    // The field's own format: money with its symbol, decimals and counts grouped,
    // ids / PO numbers / years as stored (lib/number-kind.ts).
    if (f && numberKindOf(f) && numberKindOf(f) !== 'plain')
      return <span className='tabular-nums'>{formatFieldNumber(v, f) || String(v)}</span>
    if (f?.type === 'date' || f?.type === 'datetime' || f?.type === 'timestamp') return fmtDate(v)
    return String(v)
  }

  const renderGridAssignment = (a: LayoutAssignment) => {
    const ov = parseOverrides(a.overrides)
    const rel = aliasChild(a.field)
    if (!rel?.many_collection || !rel.many_field) return null
    if (design && !itemId) return <p className='py-3 text-[12px] text-slate-400'>No records</p>
    const ovOpts = (ov.options ?? {}) as {
      layout_id?: number
      column_presets?: ColumnPreset[]
      default_preset?: string | null
    }
    const fOpts = (() => {
      const raw = fieldByName.get(a.field)?.options
      if (!raw) return {} as { column_presets?: ColumnPreset[]; default_preset?: string | null }
      if (typeof raw === 'string') {
        try {
          return JSON.parse(raw) as {
            column_presets?: ColumnPreset[]
            default_preset?: string | null
          }
        } catch {
          return {}
        }
      }
      return raw as { column_presets?: ColumnPreset[]; default_preset?: string | null }
    })()
    const layoutId = ovOpts.layout_id ?? null
    return (
      <ChildTable
        key={a.field}
        collection={rel.many_collection}
        fkField={rel.many_field}
        parentId={itemId}
        layoutId={layoutId}
        presets={ovOpts.column_presets ?? fOpts.column_presets}
        defaultPreset={ovOpts.default_preset ?? fOpts.default_preset ?? null}
        onCount={countReporter(a.field)}
      />
    )
  }

  // Only O2M aliases are tables; M2M aliases read as linked labels.
  const isGrid = (a: LayoutAssignment) => !!aliasChild(a.field) && !isM2M(a)

  // Sections render as cards on a two-column board (single column when
  // narrow); a card whose section holds a child-record grid spans the full
  // width so the table breathes. Inside a card the definition grid is capped
  // at compact columns, so facts cluster instead of scattering across the
  // whole sheet. An assignment override {"options":{"emphasis":true}} renders
  // its value display-sized — the one or two numbers a reader came for.
  const hideEmpty = !!layoutData.layout.hide_empty
  const headerFieldKeys = Array.isArray(layoutData.layout.header_fields)
    ? layoutData.layout.header_fields.filter((f): f is string => typeof f === 'string')
    : []
  const headerSet = new Set(headerFieldKeys)
  const isEmptyValue = (a: LayoutAssignment) => {
    if (!record || isM2M(a)) return false
    const v = record[a.field]
    return v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)
  }
  const assignmentFor = (field: string) => visible.find((a) => a.field === field)
  // The form's label order: layout override → column override → field label.
  const labelFor = (a: LayoutAssignment) => {
    const ovLabel = parseOverrides(a.overrides).label
    const ruled = placementText ? resolvePlacementText(a.overrides, placementText).label : undefined
    if (ruled !== undefined) return ruled
    if (isDisplayFormulaField(a.field))
      return typeof ovLabel === 'string' && ovLabel.trim() ? ovLabel : 'Formula'
    if (isHostDisplayField(a.field))
      return typeof ovLabel === 'string' && ovLabel.trim() ? ovLabel : 'Value'
    if (typeof ovLabel === 'string' && ovLabel.trim()) return ovLabel
    // Alias fields carry an EMPTY label, not null — `||` so they still get a name.
    return a.label_override || fieldByName.get(a.field)?.label || titleCase(a.field)
  }

  const renderSection = (g: LayoutGroup) => {
    // hide_empty hides SLOTS whose content is truly empty — a widget that
    // reported nothing, a grid with no rows, an alias with no links — and
    // the section when only such slots remain. Plain fields are the record's
    // shape, not content that comes and goes: an "Additional" card with every
    // value blank still says what the record could hold, so it stays, dashes
    // and all.
    const structure = readGroupStructure(g.swap_config)
    // #2698: an empty field behind "Show more" is left out of the read view.
    const items = visible
      .filter((a) => a.group_key === g.key && !headerSet.has(a.field))
      .filter((a) => showAll || !record || !isFolded(a.overrides) || !isBlank(record[a.field]))
      .sort((a, b) => a.sort - b.sort)
    const groupWidgets = widgetSlots.filter((w) => w.group_key === g.key)
    const groupLive = liveNodes(g.key)
    const groupEmpty = items.length === 0 && groupWidgets.length === 0 && groupLive.length === 0
    // An empty section is a drop zone on the design canvas.
    if (groupEmpty && !design) return null
    // A grid with no rows / an alias with no links is empty too (once its
    // count has reported); it stays mounted so the count keeps reporting.
    const relEmptyByLayout = (a: LayoutAssignment) =>
      hideEmpty &&
      !showAll &&
      (isGrid(a) || isM2M(a)) &&
      (gridCounts?.[a.field] ?? relCounts[a.field]) === 0
    const scalars = items.filter((a) => !isGrid(a))
    const grids = items.filter(isGrid)
    const shownWidgets = groupWidgets.filter((w) => widgetHasContent(w.field))
    // The layout's hide_empty trims empty grids / links / files out of a section that still
    // has something to show; it never removes a whole section on its own. Whether a section
    // goes when everything in it is empty is the section's own "Hide when all its fields are
    // empty" (hide_when_empty, below) — so a Files tab with that off stays and says it has no
    // files, rather than vanishing.
    const keepEmptyRels =
      !g.hide_when_empty &&
      groupLive.length === 0 &&
      shownWidgets.length === 0 &&
      items.length > 0 &&
      items.some((a) => isGrid(a) || isM2M(a)) &&
      items.every(relEmptyByLayout)
    const relEmpty = (a: LayoutAssignment) => !keepEmptyRels && relEmptyByLayout(a)
    const shownItems = items.filter((a) => !relEmpty(a))
    // A section whose visible content is gone (empty widgets, empty grids,
    // empty links) collapses; everything stays mounted inside so it can
    // still report.
    const relCountOf = (a: LayoutAssignment) => gridCounts?.[a.field] ?? relCounts[a.field]
    // The section's own hide_when_empty (the edit form's GroupSection rule): every value blank,
    // every grid / alias reported empty, no widget or live slot showing anything. A count not
    // in yet is not empty — the card stays until it says so.
    const flaggedEmpty =
      !!g.hide_when_empty &&
      !design &&
      !showAll &&
      !!record &&
      groupLive.length === 0 &&
      shownWidgets.length === 0 &&
      items.every((a) => (isGrid(a) || isM2M(a) ? relCountOf(a) === 0 : isBlank(record[a.field])))
    const sectionHidden =
      flaggedEmpty ||
      (!groupEmpty &&
        shownItems.length === 0 &&
        groupLive.length === 0 &&
        shownWidgets.length === 0)
    // #2700: nothing in the section filled — its own words instead of a wall of dashes.
    const relCount = (a: LayoutAssignment) => gridCounts?.[a.field] ?? relCounts[a.field]
    const nothingFilled =
      !!structure.emptyText &&
      !!record &&
      !design &&
      groupLive.length === 0 &&
      shownWidgets.length === 0 &&
      items.every((a) => (isGrid(a) || isM2M(a) ? relCount(a) === 0 : isBlank(record[a.field])))
    // #2697: fields side by side under one label read as one fact.
    const scalarUnits = planFieldGrid(scalars, { rows: structure.rows }).units
    // #3195: the values a collapsed section shows in its heading — the section's own
    // fields only, in the order the layout lists them, at most three.
    const collapsedSummary = g.is_collapsed
      ? collapsedSummaryEntries(g.summary_fields)
          .map((e) => {
            const a = items.find((x) => x.field === e.field)
            return a ? { a, label: e.label || labelFor(a) } : null
          })
          .filter((x): x is { a: LayoutAssignment; label: string } => !!x)
          .filter(
            ({ a }) =>
              !g.summary_hide_empty ||
              !record ||
              (isGrid(a) || isM2M(a) ? relCountOf(a) !== 0 : !isBlank(record[a.field]))
          )
          .slice(0, COLLAPSED_SUMMARY_MAX)
      : []
    // Board width is CONFIGURATION (group.read_width, Table Editor), never a
    // function of what loaded. Auto = half for a short fact list, full when
    // the section holds a grid, a widget, a live slot or many fields.
    const configured =
      g.read_width === 'full' || g.read_width === 'half' || g.read_width === 'third'
    const width = configured
      ? (g.read_width as 'full' | 'half' | 'third')
      : grids.length > 0 || groupWidgets.length > 0 || groupLive.length > 0 || scalars.length > 4
        ? 'full'
        : 'half'
    // Spans and field tracks come from READ_BOARD_CSS (attribute selectors in
    // a style block of our own) — Tailwind responsive utilities lost to host
    // apps whose own sheet emits the same class names later (a host's
    // `.grid-cols-1` / `.lg:grid-cols-4` outranked ours at equal specificity).
    const renderFact = (a: LayoutAssignment): ReactNode => {
      // An alias with no links stays MOUNTED (hidden) so its count keeps reporting — a link
      // added later (a file uploaded this session) must bring the fact and its card back.
      const emptyRel = relEmpty(a)
      const ov = parseOverrides(a.overrides)
      const emphasis = !!((ov.options ?? {}) as { emphasis?: boolean }).emphasis
      const rawV = record?.[a.field]
      // Long text takes a whole row only when there is text: an empty one is a dash in one
      // track (six empty justification fields were six empty rows).
      const long =
        (isRich(a) || !!fieldByName.get(a.field)?.interface?.includes('rich-text')) &&
        !isBlankRich(rawV)
      // Free text that would truncate in one track (a description,
      // a textarea) takes two tracks and wraps to a few lines —
      // "SIT_beaverfalls.pa_KEY_Q2_…" is a value, not a summary.
      const wide =
        !long &&
        !isM2M(a) &&
        !m2oTarget(a.field) &&
        (String(fieldByName.get(a.field)?.interface ?? '').includes('textarea') ||
          (typeof rawV === 'string' && rawV.length > 36))
      return (
        <div
          key={a.field}
          hidden={emptyRel}
          // A file list, or a long list of links, is a row rather
          // than a fact and takes the whole width; a two-value
          // alias (Zone, Region) stays a fact in one track.
          className={`min-w-0 ${
            long ||
            (
              isM2M(a) &&
                (relTargets[a.field] === 'nivaro_files' || (relCounts[a.field] ?? 0) > M2M_ROW_AT)
            )
              ? 'col-span-full'
              : emphasis || wide || (isM2M(a) && (relCounts[a.field] ?? 0) > 3)
                ? 'col-span-2'
                : ''
          }`}
        >
          {shell(
            fieldTarget(a),
            <>
              <dt className={FACT_LABEL_ROW} data-fact-label>
                <span className='max-w-full shrink-0 truncate'>{labelFor(a)}</span>
                <IntegrityMark field={a.field} />
                <PersonalDefaultMark field={a.field} />
                {touchMark(a.field)}
              </dt>
              <dd
                // Session replay masking hook (#1361) — the value, not its label.
                data-replay-field={a.field}
                data-field-collection={collection}
                data-remote-changed={flashFields.has(a.field) || undefined}
                className={`mt-1 min-w-0${flashClass(a.field)} ${
                  emphasis
                    ? 'text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-white'
                    : `${isM2M(a) || long ? '' : wide ? 'line-clamp-3 break-words ' : 'truncate '}text-[13px] font-medium text-slate-800 dark:text-slate-100`
                }`}
              >
                {record ? (
                  renderValue(a)
                ) : (
                  <span className='inline-block h-3.5 w-20 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
                )}
              </dd>
            </>,
            isHiddenAssignment(a)
          )}
        </div>
      )
    }
    const renderRowFact = (row: RowGroup, members: LayoutAssignment[]) => {
      const shown = record && !design ? members.filter((m) => !isBlank(record[m.field])) : members
      return (
        <div
          key={`row:${row.key}`}
          data-read-row={row.key}
          className={`min-w-0 ${members.length > 2 ? 'col-span-full' : 'col-span-2'}`}
        >
          <dt className={FACT_LABEL}>{row.label.trim() || members.map(labelFor).join(' / ')}</dt>
          <dd className='mt-1 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[13px] font-medium text-slate-800 dark:text-slate-100'>
            {!record ? (
              <span className='inline-block h-3.5 w-28 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
            ) : shown.length === 0 ? (
              <Empty />
            ) : (
              shown.map((m, i) => (
                <Fragment key={m.field}>
                  {i > 0 && (
                    <span aria-hidden className='text-slate-300 dark:text-slate-600'>
                      ·
                    </span>
                  )}
                  {shell(
                    fieldTarget(m),
                    <span
                      data-replay-field={m.field}
                      data-field-collection={collection}
                      className={`min-w-0 break-words${flashClass(m.field)}`}
                    >
                      {renderValue(m)}
                    </span>,
                    isHiddenAssignment(m)
                  )}
                </Fragment>
              ))
            )}
          </dd>
        </div>
      )
    }
    return (
      <section
        key={g.key}
        hidden={sectionHidden}
        data-read-section={g.key}
        data-read-width={width}
        className='min-w-0 rounded-xl border border-slate-200 bg-white dark:border-slate-700/60 dark:bg-slate-900/40'
      >
        {shell(
          { kind: 'group', key: g.key },
          <>
            <h2
              data-read-head=''
              className={`group/rs relative flex items-center justify-between gap-2 px-5 py-2.5 text-[12.5px] font-semibold text-slate-700 dark:text-slate-200 ${
                isOpen(g) ? 'border-b border-slate-100 dark:border-slate-800' : ''
              }`}
            >
              {/* A collapsible heading reads label · edit · chevron: the chevron stays on the
              card's right edge like every other section's, and the toggle's hit area
              (after:inset-0) still covers the whole heading, chevron included. */}
              {g.is_collapsed ? (
                <>
                  <button
                    type='button'
                    onClick={() => toggleOpen(g.key)}
                    aria-expanded={isOpen(g)}
                    className={`min-w-0 text-left after:absolute after:inset-0 group-hover/rs:text-slate-900 dark:group-hover/rs:text-white ${
                      collapsedSummary.length > 0 && !isOpen(g) ? 'shrink-0' : 'flex-1'
                    }`}
                  >
                    {g.label}
                  </button>
                  {!isOpen(g) && collapsedSummary.length > 0 && (
                    // #3195: two or three values while the section is closed. Not
                    // interactive: the heading's toggle covers the whole row.
                    <span
                      data-read-collapsed-summary={g.key}
                      className='pointer-events-none flex min-w-0 flex-1 items-baseline gap-x-3 overflow-hidden whitespace-nowrap text-[12px] font-normal'
                    >
                      {collapsedSummary.map(({ a, label }) => (
                        <span key={a.field} className='flex min-w-0 shrink items-baseline gap-1'>
                          <span className='shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500'>
                            {label}
                          </span>
                          <span className='min-w-0 truncate font-medium text-slate-700 dark:text-slate-300'>
                            {!record ? (
                              '…'
                            ) : isGrid(a) || isM2M(a) ? (
                              relCountOf(a) == null ? (
                                '…'
                              ) : (
                                `${relCountOf(a)} ${isGrid(a) ? (relCountOf(a) === 1 ? 'row' : 'rows') : relCountOf(a) === 1 ? 'item' : 'items'}`
                              )
                            ) : isBlank(record[a.field]) ? (
                              <span className='text-slate-300 dark:text-slate-600'>—</span>
                            ) : (
                              renderValue(a)
                            )}
                          </span>
                        </span>
                      ))}
                    </span>
                  )}
                </>
              ) : (
                <span className='min-w-0 flex-1'>{g.label}</span>
              )}
              {onEditSection && (scalars.length > 0 || grids.length > 0) && (
                <button
                  type='button'
                  data-read-edit-section={g.key}
                  onClick={() => onEditSection(g.key, scalars[0]?.field ?? grids[0]?.field ?? null)}
                  title={`Edit ${g.label}`}
                  aria-label={`Edit ${g.label}`}
                  className='relative -my-1 rounded p-1 text-slate-400 opacity-0 transition-opacity hover:bg-slate-100 hover:text-slate-700 focus-visible:opacity-100 group-hover/rs:opacity-100 dark:hover:bg-white/5 dark:hover:text-slate-200 motion-reduce:transition-none'
                >
                  <Pencil className='h-3 w-3' />
                </button>
              )}
              {g.is_collapsed && (
                <ChevronDown
                  aria-hidden='true'
                  className={`pointer-events-none h-3.5 w-3.5 shrink-0 transition-transform group-hover/rs:text-slate-700 dark:group-hover/rs:text-slate-200 ${isOpen(g) ? '' : '-rotate-90'}`}
                />
              )}
            </h2>
            {/* The body stays MOUNTED while collapsed (hidden, not unrendered): a
            collapsed section's widgets, grids and links must still fetch and
            report, or an "Invoice Approvals" card holding only a review
            widget could never say it has content and hide_empty would drop
            it for good. */}
            <div data-read-body='' className='px-5 pb-5 pt-4' hidden={!isOpen(g)}>
              {nothingFilled && (
                <p
                  data-read-empty={g.key}
                  className='text-[13px] text-slate-500 dark:text-slate-400'
                >
                  {structure.emptyText}
                </p>
              )}
              {scalars.length > 0 && (
                // One column rhythm for the whole page: every section's facts sit
                // on the same 2 / 3 / 4 / 6 tracks, so values line up card to
                // card instead of each card auto-filling its own grid. Hidden, not
                // unrendered, under the empty text: its link facts must keep reporting.
                <dl
                  className='grid gap-x-6 gap-y-5'
                  data-read-dl={width}
                  // Inline: the `grid` utility outranks the [hidden] attribute.
                  style={nothingFilled ? { display: 'none' } : undefined}
                >
                  {scalarUnits.map((u) =>
                    u.kind === 'row' ? renderRowFact(u.row, u.members) : renderFact(u.field)
                  )}
                </dl>
              )}
              {grids.map((a) => (
                <div
                  key={a.field}
                  className={scalars.length > 0 ? 'mt-3' : ''}
                  hidden={relEmpty(a) || nothingFilled}
                >
                  {shell(
                    fieldTarget(a),
                    <>
                      {integrityMap?.get(a.field)?.length ? (
                        <div className='mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300'>
                          <span>{labelFor(a)}</span>
                          <IntegrityMark field={a.field} />
                          <span className='font-normal text-amber-700/80 dark:text-amber-300/80'>
                            — {integrityMap.get(a.field)!.length} line issue
                            {integrityMap.get(a.field)!.length === 1 ? '' : 's'}; switch to Edit to
                            fix
                          </span>
                        </div>
                      ) : null}
                      {(renderGrid ? renderGrid(a) : null) ?? renderGridAssignment(a)}
                    </>,
                    isHiddenAssignment(a)
                  )}
                </div>
              ))}
              {renderWidgets(g.key)}
              {renderLiveSlots(g.key)}
              {groupEmpty && design && (
                <div
                  data-design-drop={g.key}
                  className='rounded-lg border border-dashed border-slate-300 px-4 py-6 text-center text-[12px] text-slate-400 dark:border-slate-600 dark:text-slate-500'
                >
                  Drop fields here
                </div>
              )}
            </div>
          </>,
          g.visibility_mode === 'new_only'
        )}
      </section>
    )
  }
  // Top-level slots (no group) sit under the cards, full width. The edit form
  // orders them in its unified group order; here they follow the cards, which
  // is where a reviewer looks for the conversation after the facts.
  const trailingSlots = renderLiveSlots(null)
  const leadingSlots = renderLiveSlots(null, 'leading')

  // Header band: the layout's identity fields above the cards — first one as
  // the title, the rest as compact label/value pairs. Empty ones drop out.
  const headerAssignments = headerFieldKeys
    .map((f) => assignmentFor(f))
    .filter((a): a is LayoutAssignment => !!a && !isGrid(a))
    .filter((a) => showAll || !isEmptyValue(a))
  const [titleAssignment, ...headerRest] = headerAssignments

  const view = (
    <div
      className={
        flush
          ? 'min-h-0 flex-1'
          : 'min-h-0 flex-1 overflow-y-auto bg-slate-50/60 px-5 py-4 dark:bg-transparent'
      }
    >
      {leadingSlots}
      {headerAssignments.length > 0 && (
        <div
          data-read-header
          className='mb-4 rounded-xl border border-slate-200 bg-white px-5 py-4 dark:border-slate-700/60 dark:bg-slate-900/40'
        >
          {titleAssignment &&
            shell(
              { kind: 'header', field: titleAssignment.field },
              <div className='min-w-0'>
                <p className={FACT_LABEL}>
                  {labelFor(titleAssignment)}
                  <IntegrityMark field={titleAssignment.field} />
                </p>
                <p
                  data-replay-field={titleAssignment.field}
                  data-field-collection={collection}
                  className={`truncate text-[22px] font-semibold leading-tight tracking-[-0.015em] text-slate-900 dark:text-white${flashClass(titleAssignment.field)}`}
                >
                  {record ? renderValue(titleAssignment) : '…'}
                </p>
              </div>,
              isHiddenAssignment(titleAssignment)
            )}
          {headerRest.length > 0 && (
            <dl className='mt-3 flex flex-wrap gap-x-8 gap-y-2'>
              {headerRest.map((a) => (
                <div key={a.field} className='min-w-0'>
                  {shell(
                    { kind: 'header', field: a.field },
                    <>
                      <dt className={FACT_LABEL_ROW}>
                        <span className='max-w-full shrink-0 truncate'>{labelFor(a)}</span>
                        <IntegrityMark field={a.field} />
                        <PersonalDefaultMark field={a.field} />
                        {touchMark(a.field)}
                      </dt>
                      <dd
                        data-replay-field={a.field}
                        data-field-collection={collection}
                        data-remote-changed={flashFields.has(a.field) || undefined}
                        className={`mt-0.5 truncate text-[13px] font-medium text-slate-800 dark:text-slate-100${flashClass(a.field)}`}
                      >
                        {record ? renderValue(a) : '…'}
                      </dd>
                    </>,
                    isHiddenAssignment(a)
                  )}
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
      {/* The board needs the collection's relations to know which cards hold
          child grids (full width) — until they arrive every grid card would
          render at half width and jump. Hold a skeleton board instead. */}
      {/* Sections stack in layout order, full width — the same top-to-bottom
          reading the edit form has. A two-column board of unequal cards left
          pockets beside every short section and read as splayed. */}
      {/* No base `grid-cols-1` on the board: a host app's own Tailwind sheet
          loads after ours and its .grid-cols-1 outranks our media-scoped
          lg:grid-cols-6 (one host did exactly that — two half sections rendered
          76/23); a grid with no template is one column anyway. Sections
          STRETCH to their row (no row where one element is shorter). */}
      <style>{READ_BOARD_CSS}</style>
      {meta && ruleHidden.length > 0 && (
        <div className='mb-3'>
          <RuleHiddenNotes items={ruleHidden} revealed={shownAnyway} onToggle={toggleShownAnyway} />
        </div>
      )}
      {meta ? (
        <div className='grid items-stretch gap-4' data-read-board ref={fillBoardRows}>
          {sectionGroups.map(renderSection)}
        </div>
      ) : (
        <div className='flex flex-col gap-4' data-read-board-pending>
          <div className='h-32 animate-pulse rounded-xl bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
          <div className='h-32 animate-pulse rounded-xl bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
          <div className='h-56 animate-pulse rounded-xl bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
        </div>
      )}
      {/* Same 16px as the board's gap-4 between sections: the trailing slots
          (Comments, Tasks) are more cards in the same column, not a footnote.
          The inner mt-3 collapses into this. */}
      {trailingSlots && <div className='mt-4'>{trailingSlots}</div>}
    </div>
  )
  return view
}

/**
 * Read-only record presentation. With `design` (the layout editor's canvas)
 * the whole view — its own hooks included — runs inside DesignCanvas: a
 * client that cannot write, no realtime, inert inputs, selectable shells.
 */
export function RecordReadView(props: Parameters<typeof RecordReadViewBody>[0]) {
  if (!props.design) return <RecordReadViewBody {...props} />
  return (
    <DesignCanvas design={props.design.context} onRefusedWrite={props.design.onRefusedWrite}>
      {/* No drilling from the canvas: relation values render as plain labels. */}
      <DrilldownContext.Provider value={null}>
        <RecordReadViewBody {...props} />
      </DrilldownContext.Provider>
    </DesignCanvas>
  )
}

/** A yes/no switched straight from Summary view: one PATCH of that field as the reader (access,
 *  edit lock and validation are the server's, as for any save). */
function SummaryToggle({
  collection,
  itemId,
  field,
  value,
  label
}: {
  collection: string
  itemId: string
  field: string
  value: unknown
  label: ReactNode
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [pending, setPending] = useState<boolean | null>(null)
  const on = pending ?? (value === true || value === 1 || value === '1' || value === 'true')
  const flip = async () => {
    if (pending !== null) return
    const next = !on
    setPending(next)
    try {
      await client.request(patch(`/items/${collection}/${itemId}`, { [field]: next }))
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['rrv-record', collection, itemId] }),
        qc.invalidateQueries({ queryKey: ['item', collection, itemId] })
      ])
      invalidateRecordRow(qc, collection, itemId)
    } catch (err) {
      toastError(err, 'Could not save that change')
    } finally {
      setPending(null)
    }
  }
  return (
    <button
      type='button'
      role='switch'
      aria-checked={on}
      aria-label={typeof label === 'string' ? label : field}
      disabled={pending !== null}
      onClick={() => void flip()}
      data-summary-toggle={field}
      className='group inline-flex items-center gap-2 rounded-md py-0.5 text-[13px] font-medium text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:opacity-60 dark:text-slate-100'
    >
      <span
        aria-hidden
        className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors ${
          on ? 'bg-nvr-cyan' : 'bg-slate-300 dark:bg-slate-600'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${
            on ? 'translate-x-[16px]' : 'translate-x-[2px]'
          }`}
        />
      </span>
      {on ? 'Yes' : 'No'}
    </button>
  )
}
