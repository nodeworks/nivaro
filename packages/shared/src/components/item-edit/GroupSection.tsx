import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as LucideIcons from 'lucide-react'
import { ChevronDown, ChevronRight, Loader2, Mail, User } from 'lucide-react'
import React, { memo, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import {
  type FieldDrilldownConfig,
  fieldDrilldownConfig,
  RelationPathDataContext,
  useDrilldown,
  useNavigation,
  useOptionalNivaroClient
} from '../../context'
import { OPEN_SECTION_EVENT } from '../../lib/co-edit'
import { get, post } from '../../lib/commands'
import { countLabel, useCountStep } from '../../lib/count-step'
import { isEmptyValue, isFolded, planFieldGrid, readGroupStructure } from '../../lib/form-structure'
import { reportSectionUse } from '../../lib/form-usage-beacon'
import { extSlotKey, getLayoutSlot } from '../../lib/layout-slots'
import { formatFieldNumber, numberKindOf } from '../../lib/number-format'
import { useRecordReader } from '../../lib/record-loader'
import { useStartsOpen } from '../../lib/use-starts-open'
import {
  choiceLabel,
  cn,
  formatDate,
  formatDateTime,
  formatNumber,
  titleCase,
  toLocalDateString
} from '../../lib/utils'
import { LiveCount } from '../LiveCount'
import { DesignDropZone, designWrap } from '../layout-editor/DesignNode'
import { type DesignTarget, revealGroupKey, useLayoutDesign } from '../layout-editor/design-context'
import { GridGuides } from '../layout-editor/grid-guides'
import { UserAvatar } from '../UserAvatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { type InputBinding, WidgetSlot } from '../WidgetSlot'
import { ExtLayoutSlot } from './ExtLayoutSlot'
import { FieldRow } from './FieldRow'
import { FormHelpVideoButton, useFormHelpVideos } from './FormHelpVideoButton'
import { FoldArea, RowGroupCell, rowMemberField } from './form-structure-ui'
import { applyDisplayTemplate, resolveColSpan, useContainerWidth } from './helpers'
import { SectionIntro } from './LayoutContentBlock'
import { invalidateM2MFor } from './m2m-invalidate'
import { isHostBlockField } from './placement-behaviour'
import { groupSectionPropsEqual } from './render-stability'
import { SectionPresence } from './SectionPresence'
import { SwapToggleChips } from './SwapToggleChips'
import type {
  CMSField,
  CMSRelation,
  FieldGroup,
  RenderFieldProps,
  SlotAssignment,
  SummaryAggConfig,
  SummaryEntry
} from './types'
import { OwnersInline, OwnersInlineCompact, UserChip } from './UserChip'

export { OwnersInline, OwnersInlineCompact, UserChip, UserRosterCluster } from './UserChip'

// ── Inline display ────────────────────────────────────────────────────────────

export type InlineDisplayEntry = {
  field: string
  label: string | null
  format: string | null
  line_break?: boolean
}

// input_bindings arrives as a JSON string from the layout API — parse like the
// header widget path does, or inputs resolve empty.
function parseBindings(raw: unknown): InputBinding[] {
  if (typeof raw !== 'string') return (raw ?? []) as InputBinding[]
  try {
    return JSON.parse(raw) as InputBinding[]
  } catch {
    return []
  }
}

export function InlineDisplay({
  relCollection,
  relId,
  entries,
  separator
}: {
  relCollection: string
  relId: string | number
  entries: InlineDisplayEntry[]
  separator?: string | null
}) {
  const client = useOptionalNivaroClient()
  const readRow = useRecordReader()
  const idStr = String(relId)
  // Dotted entry fields (e.g. 'project_type.name') resolve via the single-read
  // endpoint's nested expansion — request exactly the configured paths.
  const hasDotted = entries.some((e) => e.field.includes('.'))
  const fieldsParam = hasDotted ? ['id', ...entries.map((e) => e.field)].join(',') : null
  const { data: record } = useQuery<Record<string, unknown> | null>({
    queryKey: ['inline-display', relCollection, idStr, fieldsParam],
    queryFn: () => readRow(relCollection, idStr as string, fieldsParam),
    enabled: !!client && !!idStr,
    staleTime: 60_000
  })
  if (!record) return null
  const valueOf = (path: string): unknown => {
    let cur: unknown = record
    for (const seg of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[seg]
    }
    return cur
  }

  if (separator != null) {
    const resolveDisplay = (e: InlineDisplayEntry): string | null => {
      const val = valueOf(e.field)
      if (val === null || val === undefined || val === '') return null
      const fmt = e.format ?? 'text'
      if (fmt === 'date' || fmt === 'datetime') {
        try {
          return toLocalDateString(val)
        } catch {
          return String(val)
        }
      }
      if (fmt === 'boolean') return val ? 'Yes' : 'No'
      return String(val)
    }
    // Group entries into visual lines via line_break markers
    const lines: InlineDisplayEntry[][] = []
    let cur: InlineDisplayEntry[] = []
    for (const e of entries) {
      if (e.line_break && cur.length > 0) {
        lines.push(cur)
        cur = [e]
      } else cur.push(e)
    }
    if (cur.length > 0) lines.push(cur)
    type Token = { label: string | null; display: string }
    const renderedLines: Token[][] = lines
      .map(
        (line) =>
          line
            .map((e) => {
              const d = resolveDisplay(e)
              return d ? { label: e.label ?? null, display: d } : null
            })
            .filter(Boolean) as Token[]
      )
      .filter((l) => l.length > 0)
    if (renderedLines.length === 0) return null
    return (
      <div className='mt-1'>
        {renderedLines.map((tokens, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: stable line order
          <p key={i} className='text-[12px] text-slate-500 dark:text-slate-400'>
            {tokens.map((t, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: stable token order
              <React.Fragment key={j}>
                {j > 0 && separator}
                {t.label && (
                  <span className='font-semibold text-slate-600 dark:text-slate-300'>
                    {t.label}:
                  </span>
                )}
                {t.label ? ' ' : ''}
                {t.display}
              </React.Fragment>
            ))}
          </p>
        ))}
      </div>
    )
  }

  const rows = entries
    .map((e) => {
      const val = valueOf(e.field)
      if (val === null || val === undefined || val === '') return null
      const fmt = e.format ?? 'text'
      let display: string
      if (fmt === 'date' || fmt === 'datetime') {
        try {
          display = toLocalDateString(val)
        } catch {
          display = String(val)
        }
      } else if (fmt === 'boolean') {
        display = val ? 'Yes' : 'No'
      } else {
        display = String(val)
      }
      return { label: e.label, display }
    })
    .filter(Boolean) as Array<{ label: string | null; display: string }>
  if (rows.length === 0) return null
  return (
    <div className='mt-1 rounded border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/50 px-3 py-1.5 space-y-0.5'>
      {rows.map((row, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: stable order from config
        <div key={i} className='flex items-baseline gap-2'>
          {row.label && (
            <span className='shrink-0 min-w-[56px] text-[10px] font-medium text-slate-400'>
              {row.label}
            </span>
          )}
          <span className='text-[12px] text-slate-700 dark:text-slate-300 truncate'>
            {row.display}
          </span>
        </div>
      ))}
    </div>
  )
}

function resolveIcon(name: string | null | undefined): React.ElementType | null {
  if (!name) return null
  const pascal = name.replace(/(^|-)([a-z])/g, (_, _sep, c: string) => c.toUpperCase())
  const icon = (LucideIcons as Record<string, unknown>)[pascal]
  return icon ? (icon as React.ElementType) : null
}

function parseFieldOpts(field: CMSField): Record<string, unknown> {
  if (!field.options) return {}
  if (typeof field.options === 'object') return field.options as Record<string, unknown>
  try {
    return JSON.parse(field.options as string) as Record<string, unknown>
  } catch {
    return {}
  }
}

function formatDisplayValue(value: unknown, field?: CMSField): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'

  const iface = field?.interface ?? ''

  // Per-field display formats (#350): options.display_format overrides the
  // default rendering — 'currency', 'percent', a number precision ('0.00'),
  // or a compact date ('date'/'datetime').
  const df = (() => {
    try {
      // options arrive as an object from the field-config route, as text elsewhere
      const raw = field?.options
      const o = (raw == null ? null : typeof raw === 'string' ? JSON.parse(raw) : raw) as {
        display_format?: string
      } | null
      return o?.display_format ?? null
    } catch {
      return null
    }
  })()
  if (df) {
    const n = Number(value)
    if (df === 'currency' && Number.isFinite(n))
      return n.toLocaleString(undefined, { style: 'currency', currency: 'USD' })
    if (df === 'percent' && Number.isFinite(n)) return `${(n * 100).toFixed(1)}%`
    if (/^0\.0+$/.test(df) && Number.isFinite(n))
      return n.toLocaleString(undefined, {
        minimumFractionDigits: df.length - 2,
        maximumFractionDigits: df.length - 2
      })
    if (df === 'date' && typeof value === 'string') {
      const d = value.length === 10 ? new Date(`${value}T00:00:00`) : new Date(value)
      if (!Number.isNaN(d.getTime())) return formatDate(value)
    }
    if (df === 'datetime' && typeof value === 'string') {
      const d = new Date(value)
      if (!Number.isNaN(d.getTime())) return d.toLocaleString()
    }
  }

  // Structured interface displays (Field Types sprint)
  if (iface === 'duration' && Number.isFinite(Number(value))) {
    const mins = Number(value)
    return `${Math.floor(mins / 60)}:${String(Math.round(mins % 60)).padStart(2, '0')}`
  }
  if (iface === 'rating' && Number.isFinite(Number(value)))
    return `${'★'.repeat(Number(value))} (${value}/5)`
  if (iface === 'checklist' && typeof value === 'string') {
    try {
      const items = JSON.parse(value) as Array<{ done?: boolean }>
      if (Array.isArray(items)) return `${items.filter((x) => x?.done).length}/${items.length} done`
    } catch {
      /* fall through */
    }
  }
  if (iface === 'address' && typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const a = JSON.parse(value) as Record<string, string>
      return [a.street, a.city, a.state, a.zip].filter(Boolean).join(', ') || '—'
    } catch {
      /* fall through */
    }
  }

  // Boolean-like interfaces
  if (iface === 'toggle' || iface === 'boolean') {
    return value ? 'Yes' : 'No'
  }

  if (typeof value === 'object') {
    if (Array.isArray(value)) return value.length ? `${value.length} items` : '—'
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }

  const s = String(value)

  // ISO datetime → locale string. Date-only when the value carries no time,
  // or the field is configured date-only (options.date_mode: 'date').
  if (
    iface === 'datetime' ||
    iface === 'date' ||
    /^\d{4}-\d{2}-\d{2}T/.test(s) ||
    /^\d{4}-\d{2}-\d{2}$/.test(s)
  ) {
    try {
      let dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(s) || iface === 'date'
      if (!dateOnly && field?.options) {
        try {
          const o = typeof field.options === 'string' ? JSON.parse(field.options) : field.options
          if (o && (o as Record<string, unknown>).date_mode === 'date') dateOnly = true
        } catch {
          /* noop */
        }
      }
      // Bare yyyy-mm-dd — and ISO strings at exactly UTC midnight, which is
      // how MSSQL `date` columns serialize — parse as UTC midnight; local
      // conversion would shift them a day (and first-of-month values a whole
      // MONTH) back. Render the stored calendar day from the string parts.
      // One date style across read-only values ("Nov 8, 2026" — army 11 f2);
      // formatDate keeps a calendar day on its stored day.
      const dm = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.000)?Z)?$/)
      if (dm) return formatDate(`${dm[1]}-${dm[2]}-${dm[3]}`)
      return dateOnly ? formatDate(s) : formatDateTime(s)
    } catch {
      /* noop */
    }
  }

  // Select / radio: resolve choice label from options.choices
  if ((iface === 'select-dropdown' || iface === 'radio-buttons') && field) {
    const opts = parseFieldOpts(field)
    const choices = opts.choices as Array<{ text: string; value: string }> | undefined
    if (Array.isArray(choices)) {
      const match = choices.find((c) => String(c.value) === s)
      if (match) return choiceLabel(match.text)
    }
  }

  // Numeric formatting (options.format: 'int' | 'decimal' | 'currency')
  const num = Number(s)
  if (!Number.isNaN(num) && s !== '' && field) {
    const opts = parseFieldOpts(field)
    const fmt = opts.format as string | undefined
    // Unit declarations (#451): a field declares its unit ONCE
    // (options.unit: '$' | '%' | 'days' | 'hrs' | any suffix) and every render
    // formats consistently. '$' implies currency; '%' suffixes; anything else
    // is a plain suffix with a space.
    const unit = typeof opts.unit === 'string' ? opts.unit.trim() : ''
    if (unit && !fmt) {
      const n = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(num)
      if (unit === '$') {
        try {
          return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(
            num
          )
        } catch {
          return `$${n}`
        }
      }
      if (unit === '%') return `${n}%`
      return `${n} ${unit}`
    }
    if (fmt === 'currency') {
      try {
        return new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency: (opts.currency as string) || 'USD'
        }).format(num)
      } catch {
        /* noop */
      }
    }
    if (fmt === 'int') {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(num)
    }
    if (fmt === 'decimal') {
      const precision = typeof opts.precision === 'number' ? opts.precision : 2
      return new Intl.NumberFormat(undefined, {
        minimumFractionDigits: precision,
        maximumFractionDigits: precision
      }).format(num)
    }
    // No format of its own: the one number rule (lib/number-kind.ts) — money with
    // its symbol, decimals and counts grouped, ids / PO numbers / years as stored.
    const kind = numberKindOf(field)
    if ((kind && kind !== 'plain') || (!kind && typeof value === 'number'))
      return formatFieldNumber(value, field) || s
  }

  // Slug/enum-like value (no spaces, not a UUID, not purely numeric) → titleCase
  if (
    !s.includes(' ') &&
    !s.includes('@') &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) &&
    !/^\d+$/.test(s) &&
    (s.includes('_') || s.includes('-') || /^[a-z]/.test(s))
  ) {
    return titleCase(s)
  }

  return s
}

export { formatDisplayValue }

// Tiny inline user pill — used in SummaryStrip only
function SummaryUserName({ userId }: { userId: string }) {
  const client = useOptionalNivaroClient()
  const { navigate, userUrl } = useNavigation()
  // Host-aware profile route: absent = admin's /users/:id, null = no page.
  const profileUrl = userUrl ? userUrl(userId) : `/users/${userId}`
  const { data: user } = useQuery<{
    first_name: string | null
    last_name: string | null
    email: string
  } | null>({
    queryKey: ['user-chip', userId],
    queryFn: () =>
      client!
        .request<{ data: { first_name: string | null; last_name: string | null; email: string } }>(
          get(`/users/${userId}`)
        )
        .then((r) => r.data ?? null),
    enabled: !!client && !!userId,
    staleTime: 120_000
  })
  const name = user
    ? [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email
    : userId
  const initials = name
    .split(' ')
    .map((p: string) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <span className='inline-flex cursor-pointer items-center gap-1 rounded-full bg-slate-100 py-px pl-0.5 pr-2 hover:bg-slate-200 transition-colors'>
          <UserAvatar
            userId={userId}
            className='h-4 w-4'
            fallback={
              <span className='flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-nvr-cyan/20 text-[9px] font-bold text-nvr-navy dark:text-nvr-cyan'>
                {initials}
              </span>
            }
          />
          <span className='text-[11px] text-slate-600'>{name}</span>
        </span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='start' className='text-[12px]'>
        {profileUrl && (
          <DropdownMenuItem
            className='gap-2 text-[12px] cursor-pointer'
            onSelect={() => navigate(profileUrl)}
          >
            <User className='h-3.5 w-3.5' /> View profile
          </DropdownMenuItem>
        )}
        {user?.email && (
          <DropdownMenuItem
            className='gap-2 text-[12px] cursor-pointer'
            onSelect={() => {
              window.location.href = `mailto:${user.email}`
            }}
          >
            <Mail className='h-3.5 w-3.5' /> Send email
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Async M2O display cell — fetches related record + collection display_template
function PdfGenerateButton({
  collection,
  itemId,
  layoutId,
  attachField,
  filenameTemplate,
  label
}: {
  collection: string
  itemId: string
  layoutId: number
  attachField: string | null
  filenameTemplate?: string | null
  label: string
}) {
  const client = useOptionalNivaroClient()
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const handleGenerate = async () => {
    if (!client || busy || !attachField) return
    setBusy(true)
    try {
      await client.request(
        post(`/collection-layouts/${layoutId}/generate-and-attach`, {
          collection,
          item_id: itemId,
          attach_field: attachField,
          filename_template: filenameTemplate ?? undefined
        })
      )
      invalidateM2MFor(qc, [itemId])
      qc.invalidateQueries({ queryKey: ['item', collection, itemId] })
    } catch {
      // silent — API errors surface via existing error handling
    } finally {
      setBusy(false)
    }
  }
  const notConfigured = !attachField
  return (
    <button
      type='button'
      onClick={handleGenerate}
      disabled={busy || notConfigured}
      title={notConfigured ? 'Configure PDF field in Data Model → Layouts' : undefined}
      className='inline-flex items-center gap-1.5 rounded-md border border-nvr-cyan/40 bg-nvr-cyan/10 px-3 py-1.5 text-[12px] font-medium text-nvr-navy hover:bg-nvr-cyan/20 disabled:cursor-not-allowed disabled:opacity-40 dark:text-nvr-cyan'
    >
      <svg
        xmlns='http://www.w3.org/2000/svg'
        className='h-3.5 w-3.5'
        viewBox='0 0 24 24'
        fill='none'
        stroke='currentColor'
        strokeWidth='2'
        strokeLinecap='round'
        strokeLinejoin='round'
      >
        <path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' />
        <polyline points='14 2 14 8 20 8' />
      </svg>
      {busy ? 'Generating…' : label}
    </button>
  )
}

export function RelationCell({
  relCollection,
  id,
  className
}: {
  relCollection: string
  id: unknown
  className?: string
}) {
  const client = useOptionalNivaroClient()
  const readRow = useRecordReader()
  const idStr = id != null && id !== '' ? String(id) : null
  const { data: colMeta } = useQuery<{ display_template?: string | null }>({
    queryKey: ['col-meta-dt', relCollection],
    queryFn: () =>
      client!
        .request<{ data: { display_template?: string | null } }>(
          get(`/collections/${relCollection}`)
        )
        .then((r) => r.data)
        .catch(() => ({}) as { display_template?: string | null }),
    enabled: !!client && !!idStr,
    staleTime: 300_000
  })
  // A template with dotted tokens ({{core_category.name}}) needs the nested
  // rows expanded — a flat read renders every such token empty (" - ").
  const nestedFields = (colMeta?.display_template?.match(/\{\{\s*[^}]+?\s*\}\}/g) ?? [])
    .map((t) => t.replace(/[{}\s]/g, ''))
    .filter((t) => t.includes('.'))
  const fieldsParam = nestedFields.length ? ['id', ...nestedFields].join(',') : null
  const { data: record, isLoading } = useQuery<Record<string, unknown> | null>({
    queryKey: ['rel-display', relCollection, idStr, fieldsParam],
    queryFn: () => readRow(relCollection, idStr as string, fieldsParam),
    enabled: !!client && !!idStr && colMeta !== undefined,
    staleTime: 60_000
  })
  if (!idStr) return <span>—</span>
  // The record read waits for the collection meta; while either is in flight
  // the cell is a skeleton — never the raw id (that flashed "1099" for a
  // vendor in the changes tray until the label arrived).
  if (isLoading || (!!client && colMeta === undefined))
    return (
      <span className='animate-pulse h-3 w-20 rounded bg-slate-200 dark:bg-[hsl(var(--nvr-skeleton))] inline-block' />
    )
  const textCls = className ?? 'text-[13px] text-slate-700'
  if (!record) return <span className={textCls}>{idStr}</span>
  const label = colMeta?.display_template
    ? applyDisplayTemplate(colMeta.display_template, record)
    : String(record.name ?? record.title ?? record.label ?? record.display_name ?? idStr)
  return <span className={textCls}>{label}</span>
}

// Compact user pill for the header strip — smaller trigger, same contact card popover as UserChip
function StripUserChip({ userId }: { userId: string }) {
  return <UserChip userId={userId} size='compact' />
}

// Header-strip relation value: renders the related record's display template
// and, when the host provides a DrilldownContext, opens it in the record
// drill-down sheet on click (same target shape the layout field drills use).
function StripRelationCell({
  relCollection,
  id,
  drillConfig
}: {
  relCollection: string
  id: unknown
  drillConfig: FieldDrilldownConfig | null
}) {
  const drill = useDrilldown()
  const plain = <RelationCell relCollection={relCollection} id={id} />
  if (!drill || id == null || id === '') return plain
  // The underline lives on the text span itself: text-decoration set on the
  // wrapping button does not reliably paint through RelationCell's own span.
  const cell = (
    <RelationCell
      relCollection={relCollection}
      id={id}
      className='text-[13px] text-slate-700 underline decoration-slate-300 underline-offset-[3px] group-hover/drill:decoration-[#0284c7] group-hover/drill:text-[#0284c7] dark:text-slate-200 dark:decoration-slate-600'
    />
  )
  return (
    <button
      type='button'
      onClick={(e) => {
        e.stopPropagation()
        drill.open({
          collection: relCollection,
          itemId: String(id),
          layoutId: drillConfig?.layout_id ?? null,
          // Header drills open wide by default — the sheet renders the target's
          // full detail layout, which is unreadable in a narrow panel.
          width: drillConfig?.width ?? '85%'
        })
      }}
      className='group/drill cursor-pointer text-left transition-colors'
    >
      {cell}
    </button>
  )
}

// ─── StripFieldValue ──────────────────────────────────────────────────────────
// Used by ItemEditForm header strip — same rendering logic as SummaryStrip

/** Class that pulses once whenever `value` changes AFTER the first render. */
export function useChangePulse(value: unknown): string {
  const [flash, setFlash] = useState(false)
  const first = useRef(true)
  const prev = useRef(JSON.stringify(value ?? null))
  useEffect(() => {
    const now = JSON.stringify(value ?? null)
    if (first.current) {
      first.current = false
      prev.current = now
      return
    }
    if (now === prev.current) return
    prev.current = now
    // Drop and re-add the class so a second change re-runs the animation.
    setFlash(false)
    const raise = window.setTimeout(() => setFlash(true), 0)
    const clear = window.setTimeout(() => setFlash(false), 1200)
    return () => {
      window.clearTimeout(raise)
      window.clearTimeout(clear)
    }
  }, [value])
  return flash ? 'nvr-value-pulse' : ''
}

export function StripFieldValue({
  field,
  val,
  relations,
  collection,
  displayFormat,
  textClassName
}: {
  field: CMSField
  val: unknown
  relations: CMSRelation[]
  collection: string
  displayFormat?: string
  textClassName?: string
}) {
  const pulse = useChangePulse(val)
  // A relation-path tile ("Unit" = unit.name) opens the record it reads from
  // (army 11 f2: the unit name was dead text beside a linked MWF ID).
  const pathData = useContext(RelationPathDataContext)?.[field.field]
  const pathDrill = useDrilldown()
  // The host sets the size (a stat-band tile passes 13px or the 15px hero);
  // the default is the ordinary 13px figure.
  const base = cn(textClassName ?? 'text-[13px] text-slate-900 dark:text-slate-100', pulse)
  // Header relations drill by default (the strip is read-only — clicking a
  // related record to inspect it is the only sensible interaction); an explicit
  // drilldown override still supplies the layout/width.
  const drillCfg = fieldDrilldownConfig(field) ?? { enabled: true, layout_id: null, width: null }

  // M2M alias (e.g. orders.tags): the value is a list of RELATED
  // record ids resolved from the junction — never a column on the record, so it
  // has to be matched on the alias relation, not many_field. Without this the
  // header renders '—' for every M2M field even when links exist.
  const m2mRel = relations.find(
    (r) => r.one_collection === collection && r.one_field === field.field && r.junction_field
  )
  if (m2mRel) {
    const companion = relations.find(
      (r) => r.many_collection === m2mRel.many_collection && r.many_field === m2mRel.junction_field
    )
    const target = companion?.one_collection
    const ids = Array.isArray(val) ? val : val != null && val !== '' ? [val] : []
    if (!target || ids.length === 0) {
      return <span className='text-slate-300 dark:text-slate-600'>—</span>
    }
    if (target === 'nivaro_users') {
      return (
        <span className='inline-flex flex-wrap gap-x-1 gap-y-0.5'>
          {ids.map((id) => (
            <StripUserChip key={String(id)} userId={String(id)} />
          ))}
        </span>
      )
    }
    return (
      <span className='inline-flex flex-wrap gap-x-1.5'>
        {ids.map((id) => (
          <StripRelationCell
            key={String(id)}
            relCollection={target}
            id={id}
            drillConfig={drillCfg}
          />
        ))}
      </span>
    )
  }

  const m2oRel = relations.find(
    (r) => r.many_collection === collection && r.many_field === field.field && !r.junction_field
  )

  if (m2oRel?.one_collection) {
    const ids = Array.isArray(val) ? val : val != null && val !== '' ? [val] : []
    if (ids.length === 0) return <span className='text-slate-300 dark:text-slate-600'>—</span>
    if (m2oRel.one_collection === 'nivaro_users') {
      return (
        <span className='inline-flex flex-wrap gap-x-1 gap-y-0.5'>
          {ids.map((id) => (
            <StripUserChip key={String(id)} userId={String(id)} />
          ))}
        </span>
      )
    }
    return (
      <span className='inline-flex flex-wrap gap-x-1.5'>
        {ids.map((id) => (
          <StripRelationCell
            key={String(id)}
            relCollection={m2oRel.one_collection!}
            id={id}
            drillConfig={drillCfg}
          />
        ))}
      </span>
    )
  }

  if (val === null || val === undefined || val === '') {
    return <span className='text-slate-300 dark:text-slate-600'>—</span>
  }

  // Display format override from layout assignment (currency/integer/decimal/percent/date/datetime)
  if (displayFormat && displayFormat !== 'text') {
    const num = Number(val)
    if (displayFormat === 'currency' && !isNaN(num)) {
      return (
        <span className={`font-semibold ${base}`}>
          {new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency: 'USD',
            minimumFractionDigits: 2
          }).format(num)}
        </span>
      )
    }
    if (displayFormat === 'integer' && !isNaN(num)) {
      return (
        <span className={`font-semibold ${base}`}>
          {new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(Math.round(num))}
        </span>
      )
    }
    if (displayFormat === 'decimal' && !isNaN(num)) {
      return (
        <span className={`font-semibold ${base}`}>
          {new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(num)}
        </span>
      )
    }
    if (displayFormat === 'percent' && !isNaN(num)) {
      return (
        <span className={`font-semibold ${base}`}>
          {new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(
            num / 100
          )}
        </span>
      )
    }
    if (displayFormat === 'date') {
      try {
        // One date style in the header ("Nov 8, 2026" — army 11 f2).
        return (
          <span className={`font-semibold ${base}`}>
            {formatDate(val as string) || toLocalDateString(val)}
          </span>
        )
      } catch {
        /* fall through */
      }
    }
    if (displayFormat === 'datetime') {
      try {
        return <span className={`font-semibold ${base}`}>{formatDateTime(String(val))}</span>
      } catch {
        /* fall through */
      }
    }
  }

  const text = <span className={`font-semibold ${base}`}>{formatDisplayValue(val, field)}</span>
  const target = pathData?.target_collection
  if (pathDrill && target && pathData?.ids.length === 1) {
    const id = pathData.ids[0]
    return (
      <button
        type='button'
        data-header-path-link=''
        onClick={(e) => {
          e.stopPropagation()
          pathDrill.open({ collection: target, itemId: String(id), layoutId: null, width: '85%' })
        }}
        className='cursor-pointer text-left underline decoration-slate-300 underline-offset-[3px] hover:text-[#0284c7] hover:decoration-[#0284c7] dark:decoration-slate-600 dark:hover:text-sky-400'
      >
        {text}
      </button>
    )
  }
  return text
}

/** "12 → 13" for a few seconds after the count moved while folded, then "13" (rt8 #20). */
function FoldedLineCount({ value }: { value: number }) {
  const step = useCountStep(value)
  return (
    <span
      className='shrink-0 text-[12px] tabular-nums text-slate-500 dark:text-slate-400'
      data-folded-line-count={value}
      aria-label={`${value} row${value === 1 ? '' : 's'}`}
    >
      {step && (
        <span
          aria-hidden
          data-folded-line-step
          className='nvr-fade-in text-slate-400 dark:text-slate-500'
        >
          {countLabel(step.from)}
          <span className='px-1'>→</span>
        </span>
      )}
      <LiveCount value={value} format={(v) => countLabel(Number(v))} />
    </span>
  )
}

function SummaryStrip({
  summaryFields,
  fields,
  draft,
  relations,
  collection,
  itemId,
  ownersCollection,
  ownersItemId,
  ownersAssignment,
  m2mCounts,
  o2mCounts,
  o2mAggValues,
  summaryAggConfigs,
  o2mLoading,
  hideEmpty
}: {
  summaryFields: SummaryEntry[]
  fields: CMSField[]
  draft: Record<string, unknown>
  relations: CMSRelation[]
  collection: string
  itemId: string
  /** The pipeline instance the owners slot reads — an addendum's own instance
   *  while its view is selected; defaults to the record. */
  ownersCollection?: string
  ownersItemId?: string
  ownersAssignment?: SlotAssignment | null
  m2mCounts?: Record<string, number>
  o2mCounts?: Record<string, number>
  o2mAggValues?: Record<string, number>
  summaryAggConfigs?: Record<string, SummaryAggConfig>
  o2mLoading?: Set<string>
  hideEmpty?: boolean
}) {
  const summaryKeys = summaryFields.map((e) => (typeof e === 'string' ? e : e.field))
  const visibleFields = hideEmpty
    ? summaryKeys.filter((key) => {
        if (key === '__owners__') return true
        if (o2mLoading?.has(key)) return true
        if (o2mAggValues && key in o2mAggValues) return true
        if (m2mCounts && key in m2mCounts) return (m2mCounts[key] ?? 0) > 0
        if (o2mCounts && key in o2mCounts) return (o2mCounts[key] ?? 0) > 0
        const v = draft[key]
        return v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)
      })
    : summaryKeys
  if (visibleFields.length === 0) return null

  const LBL =
    'text-[9px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 shrink-0'
  const VAL = 'text-[12px] font-semibold text-slate-700 dark:text-slate-300'
  const EMPTY = 'text-[12px] text-slate-300 dark:text-slate-600'
  const ROW = 'flex items-baseline gap-1.5'

  const renderItem = (key: string): React.ReactNode => {
    if (key === '__owners__') {
      const ownersLabel = ownersAssignment?.label_override || 'Owners'
      return (
        <div className='flex items-center gap-1.5'>
          <span className={LBL}>{ownersLabel}</span>
          <OwnersInlineCompact
            collection={ownersCollection ?? collection}
            itemId={ownersItemId ?? itemId}
          />
        </div>
      )
    }

    const entry = summaryFields.find((e) => (typeof e === 'string' ? e : e.field) === key)
    const customLabel = entry && typeof entry !== 'string' ? entry.label : undefined
    const f = fields.find((x) => x.field === key)
    const label =
      customLabel || f?.label || key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

    if (o2mLoading?.has(key)) {
      return (
        <div className='flex items-center gap-1.5'>
          <span className={LBL}>{label}</span>
          <Loader2 className='h-3 w-3 animate-spin text-slate-300' />
        </div>
      )
    }

    if (o2mAggValues && key in o2mAggValues) {
      const cfg = summaryAggConfigs?.[key]
      const displayLabel = cfg?.label || label
      const n = o2mAggValues[key]
      let formatted: string
      if (cfg?.agg === 'count') {
        formatted = formatNumber(n)
      } else {
        const fieldOpts = cfg?.field_options
          ? (() => {
              try {
                return JSON.parse(cfg.field_options)
              } catch {
                return {}
              }
            })()
          : {}
        const fmt = fieldOpts.format as string | undefined
        if (fmt === 'currency') {
          try {
            formatted = new Intl.NumberFormat(undefined, {
              style: 'currency',
              currency: (fieldOpts.currency as string) || 'USD'
            }).format(n)
          } catch {
            formatted = n.toLocaleString(undefined, { maximumFractionDigits: 2 })
          }
        } else if (fmt === 'int') {
          formatted = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(n)
        } else if (fmt === 'decimal') {
          const precision = typeof fieldOpts.precision === 'number' ? fieldOpts.precision : 2
          formatted = new Intl.NumberFormat(undefined, {
            minimumFractionDigits: precision,
            maximumFractionDigits: precision
          }).format(n)
        } else {
          formatted = n.toLocaleString(undefined, { maximumFractionDigits: 2 })
        }
      }
      return (
        <div className={ROW}>
          <span className={LBL}>{displayLabel}</span>
          <span className={VAL}>{formatted}</span>
        </div>
      )
    }

    if (m2mCounts && key in m2mCounts) {
      const n = m2mCounts[key]
      return (
        <div className={ROW}>
          <span className={LBL}>{label}</span>
          <span className={VAL}>
            {n} item{n !== 1 ? 's' : ''}
          </span>
        </div>
      )
    }

    if (o2mCounts && key in o2mCounts) {
      const n = o2mCounts[key]
      return (
        <div className={ROW}>
          <span className={LBL}>{label}</span>
          <span className={VAL}>
            <LiveCount value={n} format={(v) => countLabel(Number(v))} /> row{n !== 1 ? 's' : ''}
          </span>
        </div>
      )
    }

    const v = draft[key]
    const m2oRel = relations.find(
      (r) => r.many_collection === collection && r.many_field === key && !r.junction_field
    )

    if (m2oRel?.one_collection) {
      const ids = Array.isArray(v) ? v : v != null && v !== '' ? [v] : []
      return (
        <div className={ROW}>
          <span className={LBL}>{label}</span>
          {ids.length === 0 ? (
            <span className={EMPTY}>—</span>
          ) : m2oRel.one_collection === 'nivaro_users' ? (
            <span className='inline-flex flex-wrap gap-x-1.5 gap-y-0.5'>
              {ids.map((id) => (
                <SummaryUserName key={String(id)} userId={String(id)} />
              ))}
            </span>
          ) : (
            <span className='inline-flex flex-wrap gap-x-1.5'>
              {ids.map((id) => (
                <RelationCell key={String(id)} relCollection={m2oRel.one_collection!} id={id} />
              ))}
            </span>
          )}
        </div>
      )
    }

    if (Array.isArray(v)) {
      const m2mRel = relations.find((r) => r.many_field === key && r.junction_field)
      const targetCol = m2mRel?.one_collection
      return (
        <div className={ROW}>
          <span className={LBL}>{label}</span>
          {v.length === 0 ? (
            <span className={EMPTY}>—</span>
          ) : targetCol ? (
            <span className='inline-flex flex-wrap gap-x-1.5 gap-y-0.5'>
              {v.map((id) =>
                targetCol === 'nivaro_users' ? (
                  <SummaryUserName key={String(id)} userId={String(id)} />
                ) : (
                  <RelationCell key={String(id)} relCollection={targetCol} id={id} />
                )
              )}
            </span>
          ) : (
            <span className={VAL}>
              {v.length} item{v.length !== 1 ? 's' : ''}
            </span>
          )}
        </div>
      )
    }

    return (
      <div className={ROW}>
        <span className={LBL}>{label}</span>
        {v === null || v === undefined || v === '' ? (
          <span className={EMPTY}>—</span>
        ) : (
          <span className={VAL}>{formatDisplayValue(v, f)}</span>
        )}
      </div>
    )
  }

  return (
    <div
      data-summary-strip=''
      className='flex flex-wrap items-baseline gap-x-5 gap-y-1.5 border-t border-slate-100 dark:border-border/60 bg-slate-50/50 dark:bg-white/[0.015] px-5 py-2.5'
    >
      {visibleFields.map((key) => (
        <React.Fragment key={key}>{renderItem(key)}</React.Fragment>
      ))}
    </div>
  )
}

/** One section of the record form. Memoized with a content comparator
 *  (groupSectionPropsEqual): the form rebuilds several of its props on every
 *  render, so identity alone would never skip. */
export const GroupSection = memo(function GroupSection({
  group,
  fields,
  draft,
  onChange,
  relations,
  collection,
  itemId,
  errors,
  visibleFields,
  lockedFields,
  layoutAiEnabled,
  displayOnly,
  renderField,
  onCountChange,
  isNew,
  fieldValues,
  isOpen,
  onToggle,
  summaryFields,
  m2mCounts,
  o2mCounts,
  o2mAggValues,
  summaryAggConfigs,
  o2mLoading,
  footerSlot,
  ownersCollection,
  ownersItemId,
  ownersAssignment,
  pdfAssignment,
  pdfAttachField,
  pdfFilenameTemplate,
  layoutId,
  hideEmptySummary,
  widgetAssignments,
  extAssignments,
  widgetApiBase,
  fieldInlineDisplay,
  swapConfig,
  swapped,
  onSwapToggle,
  alternateFields,
  alternateWidths,
  deferred,
  onFirstOpen
}: {
  group: FieldGroup
  fields: CMSField[]
  draft: Record<string, unknown>
  onChange: (field: string, value: unknown) => void
  relations: CMSRelation[]
  collection: string
  itemId: string
  errors: Record<string, string>
  visibleFields: Set<string>
  lockedFields: Set<string>
  layoutAiEnabled?: boolean
  displayOnly?: boolean
  renderField?: (props: RenderFieldProps) => ReactNode
  onCountChange?: (field: string, count: number) => void
  isNew?: boolean
  fieldValues?: unknown[]
  isOpen?: boolean
  onToggle?: () => void
  summaryFields?: SummaryEntry[]
  m2mCounts?: Record<string, number>
  o2mCounts?: Record<string, number>
  o2mAggValues?: Record<string, number>
  summaryAggConfigs?: Record<string, SummaryAggConfig>
  o2mLoading?: Set<string>
  footerSlot?: ReactNode
  ownersCollection?: string
  ownersItemId?: string
  ownersAssignment?: SlotAssignment | null
  pdfAssignment?: SlotAssignment | null
  pdfAttachField?: string | null
  pdfFilenameTemplate?: string | null
  layoutId?: number | null
  hideEmptySummary?: boolean
  widgetAssignments?: SlotAssignment[]
  /** `__ext_<key>__` placements in this group: rendered here at their sort, among the
   *  fields. They count as content (hide_when_empty never hides a section holding one). */
  extAssignments?: SlotAssignment[]
  widgetApiBase?: string
  fieldInlineDisplay?: Record<string, { entries: InlineDisplayEntry[]; separator: string | null }>
  swapConfig?: {
    enabled: boolean
    primary_field: string
    alternate_fields: ({ field: string; width: 1 | 2 } | string)[]
    toggle_label?: string
    back_label?: string
  } | null
  swapped?: boolean
  onSwapToggle?: () => void
  alternateFields?: CMSField[]
  alternateWidths?: Record<string, 1 | 2>
  /** #2713: a section that loads when opened and has not been opened yet. */
  deferred?: boolean
  /** Called once the deferred section opens: the form loads what it holds. */
  onFirstOpen?: (key: string) => void
}) {
  // Follows the section's "Starts collapsed" whenever it changes (the layout editor's toggle, live).
  const [localOpen, setLocalOpen] = useStartsOpen(
    group.is_collapsed == null ? undefined : !group.is_collapsed,
    true
  )
  const localCollapsed = !localOpen
  // #2698: "Show N more" opened by hand (a folded field with a value opens it on its own).
  const [foldOpen, setFoldOpen] = useState(false)
  // Layout editor canvas: every placement is a selectable shell, the section
  // always shows (rules and emptiness never hide it), hidden fields can show
  // as faint placeholders. Null on a record page.
  const design = useLayoutDesign()
  const shell = (t: DesignTarget, node: ReactNode) => designWrap(design, t, node, { asChild: true })
  const slotAt = (field: string): DesignTarget => ({ kind: 'slot', field, group_key: group.key })
  const showHidden = !!design?.showHidden
  // Widget content reports (WidgetSlot onContentChange) — hide_when_empty must
  // consider widget rows, not just field values, or a widget-only section is
  // permanently hidden (empty fieldValues → every() is vacuously true).
  // Unreported widgets count as empty, so the section stays hidden until
  // rows actually arrive.
  const [widgetContent, setWidgetContent] = useState<Record<string, boolean>>({})
  // #2615: help videos on this collection's sections (one shared query per form).
  const { data: formVideos } = useFormHelpVideos(collection)
  // Layout editor: Expand all / Collapse all and Find (#2627 #2620) fold the
  // section open or shut over whatever it was; its chevron then flips that.
  const fold = design?.fold ?? null
  const reveal = design?.reveal ?? null
  const [designFolded, setDesignFolded] = useState<boolean | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: one fold per press (seq)
  useEffect(() => {
    if (fold) setDesignFolded(!fold.open)
  }, [fold?.seq])
  // biome-ignore lint/correctness/useExhaustiveDependencies: one reveal per request (seq)
  useEffect(() => {
    if (reveal && revealGroupKey(reveal.target) === group.key) setDesignFolded(false)
  }, [reveal?.seq])
  // Accordion mode: parent controls open/closed via isOpen + onToggle.
  const controlled = onToggle !== undefined
  const collapsed = designFolded ?? (controlled ? !isOpen : localCollapsed)
  // Realtime round 7 #4 — a nudge's Go (or Find) opens the folded section that holds the field.
  const openRef = useRef<() => void>(() => {})
  openRef.current = () => {
    if (!collapsed) return
    if (designFolded !== null) setDesignFolded(false)
    else if (controlled) onToggle?.()
    else setLocalOpen(true)
  }
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent).detail as { field?: string; key?: string } | undefined
      if (d?.key === group.key || (d?.field && fields.some((f) => f.field === d.field)))
        openRef.current()
    }
    window.addEventListener(OPEN_SECTION_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SECTION_EVENT, onOpen)
  }, [group.key, fields])
  useEffect(() => {
    if (deferred && !collapsed) onFirstOpen?.(group.key)
  }, [deferred, collapsed, onFirstOpen, group.key])
  const baseToggle =
    designFolded !== null
      ? () => setDesignFolded((v) => !v)
      : controlled
        ? onToggle
        : () => setLocalOpen((v) => !v)
  // Section use (#2730): expanding a section, or working inside it, counts as opening it.
  const usageOn = !design && layoutId != null
  const reportOpened = () => {
    if (usageOn)
      reportSectionUse({ layoutId: Number(layoutId), collection, kind: 'opened', key: group.key })
  }
  const toggle = () => {
    if (collapsed) reportOpened()
    baseToggle?.()
  }
  const hasErrors = !displayOnly && fields.some((f) => errors[f.field])
  // Every hook stays above the early returns below: a section that flips
  // between hidden and shown (hide_when_empty filling after load) otherwise
  // renders a different hook count and React throws for the whole form.
  const gridRef = useRef<HTMLDivElement>(null)
  const containerWidth = useContainerWidth(gridRef)

  // Section visibility rules (layout-configured)
  const visibilityMode = design ? 'always' : (group.visibility_mode ?? 'always')
  if (visibilityMode === 'new_only' && !isNew) return null
  if (visibilityMode === 'existing_only' && isNew) return null
  const groupWidgets = widgetAssignments ?? []
  const groupExts = extAssignments ?? []
  // A slot no extension registered in this app draws nothing outside design: not content.
  const liveExts = groupExts.filter((a) => getLayoutSlot(extSlotKey(a.field)) != null)
  // A widget that hasn't reported yet is LOADING, not empty — hiding the
  // section until rows arrive made it pop in and shove the layout. While any
  // widget is unreported the section stays visible (its body renders the
  // widget skeleton); it only hides once every widget has definitively
  // reported no content. New records skip this: record-scoped widgets render
  // null there and would never report, pinning the section open forever.
  const widgetsPending =
    !isNew &&
    groupWidgets.some((ws) => ws.widget_id != null && widgetContent[ws.field] === undefined)
  let hiddenWhenEmpty = false
  if (group.hide_when_empty && fieldValues && !design) {
    const allEmpty = fieldValues.every(
      (v) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)
    )
    hiddenWhenEmpty =
      allEmpty &&
      liveExts.length === 0 &&
      !widgetsPending &&
      groupWidgets.every((ws) => !widgetContent[ws.field])
  }
  // Without widgets the section can unmount outright. With widgets it must
  // stay mounted (CSS-hidden) so they can fetch and report content — an
  // unmounted WidgetSlot could never reveal the section.
  if (hiddenWhenEmpty && groupWidgets.length === 0) return null
  const GroupIcon = resolveIcon(group.icon)

  const visibleFields_ = showHidden ? fields : fields.filter((f) => !f.hidden)
  // Design mode + "show hidden": a field hidden here (flag or a rule) renders
  // forced-visible but faint, so it can still be selected.
  // #2615: a help video on this section plays from beside the chevron — a
  // sibling of the header button (never inside it), wrapped only when one exists.
  const sectionVideos = formVideos?.sections?.[group.key]
  const hasSectionVideo = Array.isArray(sectionVideos) && sectionVideos.length > 0
  const withSectionVideo = (header: ReactNode) =>
    hasSectionVideo ? (
      <div className='relative'>
        {header}
        <span className='absolute right-[52px] top-1/2 flex -translate-y-1/2'>
          <FormHelpVideoButton
            collection={collection}
            kind='section'
            name={group.key}
            label={group.label || group.key}
          />
        </span>
      </div>
    ) : (
      header
    )

  // The one line grid in this section (several grids: the summary strip names each).
  const lineFields = o2mCounts ? fields.filter((f) => f.field in o2mCounts) : []
  const foldedLineField = lineFields.length === 1 ? lineFields[0].field : null

  const hiddenInDesign = (f: CMSField) =>
    showHidden && (f.hidden || !(visibleFields.has(f.field) || !visibleFields.size))
  // A section holding only host blocks (whole panels the host draws, each its own card) keeps
  // its title row but drops its own card, so a panel never sits in a card inside a card.
  // Design keeps the card (a drop target).
  const blocksOnly =
    !design &&
    groupWidgets.length === 0 &&
    liveExts.length === 0 &&
    visibleFields_.length > 0 &&
    visibleFields_.every((f) => isHostBlockField(f.field))

  return (
    <div
      data-loads-on-open={deferred ? '' : undefined}
      data-section-key={group.key}
      data-collapsed={collapsed ? '' : undefined}
      data-blocks-only={blocksOnly ? '' : undefined}
      className={cn(
        blocksOnly
          ? 'nvr-section-enter'
          : 'nvr-section-enter rounded-xl border border-slate-200 bg-white dark:bg-card dark:border-border',
        displayOnly && !blocksOnly && 'bg-slate-50/60 dark:bg-slate-900/20',
        hiddenWhenEmpty && 'hidden'
      )}
      onPointerDownCapture={(e) => {
        if (!(e.target as Element | null)?.closest?.('[data-usage-header]')) reportOpened()
      }}
      onFocusCapture={(e) => {
        if (!(e.target as Element | null)?.closest?.('[data-usage-header]')) reportOpened()
      }}
    >
      {usageOn && !hiddenWhenEmpty && (
        <SectionShown layoutId={Number(layoutId)} collection={collection} sectionKey={group.key} />
      )}
      {withSectionVideo(
        <button
          type='button'
          data-usage-header=''
          onClick={toggle}
          // Layout editor: a field dropped on the header goes first in the section.
          data-design-group-header={design ? '' : undefined}
          className={cn(
            'flex w-full items-center gap-2 px-5 py-3 text-left hover:bg-slate-50/50 dark:hover:bg-white/[0.02] rounded-t-xl',
            blocksOnly && 'rounded-lg px-1 py-2',
            // Round the bottom only when nothing renders below the header — an
            // expanded body (or collapsed summary strip) square-joins it, and a
            // rounded hover overlay would leave see-through notches at the seam.
            collapsed && !(summaryFields && summaryFields.length > 0) && 'rounded-b-xl'
          )}
        >
          {GroupIcon && (
            <GroupIcon className='h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-slate-500' />
          )}
          <span className='font-medium text-[13px] shrink-0 text-slate-800 dark:text-slate-200'>
            {group.label}
          </span>
          {/* rt8 #20: a folded line section keeps its row count in view, live. */}
          {collapsed && foldedLineField && o2mCounts && foldedLineField in o2mCounts && (
            <FoldedLineCount value={o2mCounts[foldedLineField]} />
          )}
          <span className='flex-1' />
          {collapsed && !design && itemId && itemId !== 'new' && (
            <SectionPresence
              collection={collection}
              itemId={itemId}
              fields={fields}
              relations={relations}
              label={group.label || group.key}
            />
          )}
          {hasErrors && <span className='nvr-pop h-2 w-2 rounded-full bg-destructive shrink-0' />}
          <ChevronDown
            // Design mode: the chevron still folds the section; the rest of
            // the header selects it.
            data-design-pass={design ? '' : undefined}
            className={cn(
              'h-4 w-4 text-slate-400 dark:text-slate-500 transition-transform duration-200',
              collapsed && '-rotate-90'
            )}
          />
        </button>
      )}
      {collapsed && summaryFields && summaryFields.length > 0 && (
        <SummaryStrip
          summaryFields={summaryFields}
          fields={fields}
          draft={draft}
          relations={relations}
          collection={collection}
          itemId={itemId}
          ownersCollection={ownersCollection}
          ownersItemId={ownersItemId}
          ownersAssignment={ownersAssignment}
          m2mCounts={m2mCounts}
          o2mCounts={o2mCounts}
          o2mAggValues={o2mAggValues}
          summaryAggConfigs={summaryAggConfigs}
          o2mLoading={o2mLoading}
          hideEmpty={!!group.summary_hide_empty || !!hideEmptySummary}
        />
      )}
      {/* Collapsed body never mounts its widgets, so a default-collapsed
          hide_when_empty section could never report content and stayed hidden
          forever. Probe-mount the widgets invisibly while collapsed so the
          content reports still arrive; the expanded body takes over on open. */}
      {/* A section that loads when opened (#2713) skips the probe: it stays shown until opened. */}
      {collapsed && !deferred && group.hide_when_empty && groupWidgets.length > 0 && (
        <div className='hidden'>
          {groupWidgets
            .filter((ws) => ws.widget_id != null)
            .map((ws) => (
              <WidgetSlot
                key={ws.field}
                widgetId={ws.widget_id as number}
                inputBindings={parseBindings(ws.input_bindings)}
                itemDraft={draft}
                frameless
                apiBase={widgetApiBase}
                onContentChange={(has) =>
                  setWidgetContent((prev) =>
                    prev[ws.field] === has ? prev : { ...prev, [ws.field]: has }
                  )
                }
              />
            ))}
        </div>
      )}
      {!collapsed && (
        <div
          data-section-body=''
          className={
            blocksOnly
              ? 'nvr-expand-in'
              : 'nvr-expand-in border-t border-slate-100 px-5 py-4 dark:border-border/60'
          }
        >
          {!displayOnly && <SectionIntro group={group} className='mb-3' />}
          {(() => {
            // Merge fields + optional inline owners/pdf/widgets into a sorted render list
            type RenderItem = { _k: string; sort: number } & (
              | { _t: 'field'; f: CMSField }
              | { _t: 'row'; row: RowUnit['row']; members: CMSField[] }
              | { _t: 'owners'; slot: SlotAssignment }
              | { _t: 'pdf'; slot: SlotAssignment }
              | { _t: 'widget'; slot: SlotAssignment }
              | { _t: 'ext'; slot: SlotAssignment }
            )
            // #2697 rows and #2698 the fold (lib/form-structure.ts). The
            // metadata (record info) view lists its values as they are.
            const plan = planFieldGrid(visibleFields_, {
              rows: displayOnly ? [] : readGroupStructure(group.swap_config).rows,
              folded: (f) => !displayOnly && isFolded(f._overrides),
              keep: (f) => !!f.required,
              filled: (f) => !isEmptyValue(draft[f.field]) || !!errors[f.field]
            })
            type RowUnit = Extract<(typeof plan.units)[number], { kind: 'row' }>
            const items: RenderItem[] = plan.units.map((u) =>
              u.kind === 'row'
                ? {
                    _k: `row:${u.row.key}`,
                    sort: u.members[0].sort ?? 0,
                    _t: 'row' as const,
                    row: u.row,
                    members: u.members
                  }
                : { _k: u.field.field, sort: u.field.sort ?? 0, _t: 'field' as const, f: u.field }
            )
            if (ownersAssignment) {
              items.push({
                _k: '__owners__',
                sort: ownersAssignment.sort,
                _t: 'owners' as const,
                slot: ownersAssignment
              })
            }
            if (pdfAssignment) {
              items.push({
                _k: '__pdf__',
                sort: pdfAssignment.sort,
                _t: 'pdf' as const,
                slot: pdfAssignment
              })
            }
            for (const ws of widgetAssignments ?? []) {
              items.push({ _k: ws.field, sort: ws.sort, _t: 'widget' as const, slot: ws })
            }
            for (const es of groupExts) {
              items.push({ _k: es.field, sort: es.sort, _t: 'ext' as const, slot: es })
            }
            items.sort((a, b) => a.sort - b.sort)
            const renderExt = (slot: SlotAssignment): ReactNode => {
              const key = extSlotKey(slot.field)
              if (!key) return null
              return shell(
                slotAt(slot.field),
                <div
                  key={slot.field}
                  className='min-w-0'
                  style={{ gridColumn: `span ${slot.col_span ?? 12}` }}
                >
                  <ExtLayoutSlot
                    slotKey={key}
                    collection={collection}
                    itemId={isNew || itemId === 'new' ? null : itemId}
                    draft={draft}
                    frameless
                  />
                </div>
              )
            }

            if (design && items.length === 0 && plan.folded.length === 0) return <DesignDropZone />

            return displayOnly ? (
              <div
                ref={gridRef}
                data-section-grid=''
                className={cn(design && 'relative', 'grid grid-cols-12 gap-x-6 gap-y-3')}
              >
                <GridGuides gapClass='gap-x-6' />
                {items.map((item) => {
                  if (item._t === 'owners') {
                    const span = item.slot.col_span ?? 12
                    return shell(
                      slotAt('__owners__'),
                      <div
                        key='__owners__'
                        className='min-w-0'
                        style={{ gridColumn: `span ${span}` }}
                      >
                        <OwnersInline
                          collection={collection}
                          itemId={itemId}
                          label={item.slot.label_override || 'Owners'}
                        />
                      </div>
                    )
                  }
                  if (item._t === 'pdf') return null
                  if (item._t === 'widget') return null
                  if (item._t === 'ext') return renderExt(item.slot)
                  if (item._t === 'row') return null
                  const f = item.f
                  const m2oRel = relations.find(
                    (r) =>
                      r.many_collection === collection &&
                      r.many_field === f.field &&
                      !r.junction_field
                  )
                  return shell(
                    { kind: 'field', field: f.field, group_key: group.key },
                    <div
                      key={f.field}
                      className='min-w-0'
                      style={{ gridColumn: `span ${resolveColSpan(f.options, containerWidth)}` }}
                    >
                      <dt className='text-[11px] font-medium text-slate-400 truncate'>
                        {f.label || titleCase(f.field)}
                      </dt>
                      <dd className='mt-0.5 break-words'>
                        {m2oRel?.one_collection === 'nivaro_users' ? (
                          (() => {
                            const v = draft[f.field]
                            const ids = Array.isArray(v) ? v : v != null && v !== '' ? [v] : []
                            return ids.length === 0 ? (
                              <span className='text-[13px] text-slate-400'>—</span>
                            ) : (
                              <div className='flex flex-wrap gap-1.5'>
                                {ids.map((id) => (
                                  <UserChip key={String(id)} userId={String(id)} />
                                ))}
                              </div>
                            )
                          })()
                        ) : m2oRel?.one_collection ? (
                          <RelationCell relCollection={m2oRel.one_collection} id={draft[f.field]} />
                        ) : (
                          <span className='text-[13px] text-slate-700'>
                            {formatDisplayValue(draft[f.field], f)}
                          </span>
                        )}
                      </dd>
                    </div>
                  )
                })}
              </div>
            ) : (
              (() => {
                const renderItem = (item: RenderItem): ReactNode => {
                  if (item._t === 'row')
                    return (
                      <RowGroupCell
                        key={item._k}
                        row={item.row}
                        members={item.members}
                        containerWidth={containerWidth}
                        errors={errors}
                        renderMember={(m) =>
                          shell(
                            { kind: 'field', field: m.field, group_key: group.key },
                            <div key={m.field}>
                              <FieldRow
                                field={rowMemberField(m)}
                                draft={draft}
                                onChange={onChange}
                                relations={relations}
                                collection={collection}
                                itemId={itemId}
                                error={errors[m.field]}
                                visible={visibleFields.has(m.field) || !visibleFields.size}
                                forceVisible={hiddenInDesign(m) || undefined}
                                locked={lockedFields.has(m.field)}
                                layoutAiEnabled={layoutAiEnabled}
                                renderField={renderField}
                                onCountChange={onCountChange}
                              />
                            </div>
                          )
                        }
                      />
                    )
                  if (item._t === 'owners') {
                    const span = item.slot.col_span ?? 12
                    return shell(
                      slotAt('__owners__'),
                      <div key='__owners__' style={{ gridColumn: `span ${span}` }}>
                        <OwnersInline
                          collection={collection}
                          itemId={itemId}
                          label={item.slot.label_override || 'Owners'}
                        />
                      </div>
                    )
                  }
                  if (item._t === 'pdf') {
                    if (!layoutId) return null
                    const span = item.slot.col_span ?? 12
                    const label = item.slot.label_override?.trim() || 'Generate PDF'
                    return shell(
                      slotAt('__pdf__'),
                      <div key='__pdf__' style={{ gridColumn: `span ${span}` }}>
                        <PdfGenerateButton
                          collection={collection}
                          itemId={itemId}
                          layoutId={layoutId}
                          attachField={pdfAttachField ?? null}
                          filenameTemplate={pdfFilenameTemplate}
                          label={label}
                        />
                      </div>
                    )
                  }
                  if (item._t === 'ext') return renderExt(item.slot)
                  if (item._t === 'widget') {
                    if (!item.slot.widget_id) return null
                    const span = item.slot.col_span ?? 12
                    const bindings = parseBindings(item.slot.input_bindings)
                    return shell(
                      slotAt(item.slot.field),
                      <div key={item.slot.field} style={{ gridColumn: `span ${span}` }}>
                        <WidgetSlot
                          widgetId={item.slot.widget_id}
                          inputBindings={bindings}
                          itemDraft={draft}
                          label={item.slot.label_override ?? undefined}
                          defaultExpanded={item.slot.default_expanded ?? true}
                          frameless
                          apiBase={widgetApiBase}
                          onContentChange={(has) =>
                            setWidgetContent((prev) =>
                              prev[item.slot.field] === has
                                ? prev
                                : { ...prev, [item.slot.field]: has }
                            )
                          }
                        />
                      </div>
                    )
                  }
                  const f = item.f
                  const inlineConfig = fieldInlineDisplay?.[f.field]
                  const inlineEntries = inlineConfig?.entries
                  const inlineSeparator = inlineConfig?.separator ?? null
                  const rawVal = draft[f.field]
                  const hasVal = rawVal !== null && rawVal !== undefined && rawVal !== ''
                  const inlineRelCollection =
                    inlineEntries?.length && hasVal
                      ? (relations.find(
                          (r) =>
                            r.many_collection === collection &&
                            r.many_field === f.field &&
                            !r.junction_field
                        )?.one_collection ?? null)
                      : null
                  const isPrimary = swapConfig?.enabled && f.field === swapConfig.primary_field
                  const primaryHasValue = (() => {
                    const v = draft[swapConfig?.primary_field ?? '']
                    return v !== null && v !== undefined && v !== ''
                  })()
                  const altHasValue = (alternateFields ?? []).some((af) => {
                    const v = draft[af.field]
                    return v !== null && v !== undefined && v !== ''
                  })
                  const swapBtn =
                    isPrimary && onSwapToggle ? (
                      <SwapToggleChips
                        swapped={!!swapped}
                        toggleLabel={swapConfig!.toggle_label}
                        backLabel={swapConfig!.back_label}
                        onToggle={onSwapToggle}
                        primaryHasValue={primaryHasValue}
                        altHasValue={altHasValue}
                      />
                    ) : undefined
                  const swapCnt =
                    isPrimary && swapped && alternateFields?.length ? (
                      <div className='mt-2 rounded-lg border border-slate-200 bg-slate-50 dark:border-border dark:bg-slate-900/40 p-3'>
                        <div className='grid grid-cols-2 gap-3'>
                          {alternateFields.map((af) => {
                            const w = alternateWidths?.[af.field] ?? 2
                            return (
                              <div key={af.field} style={{ gridColumn: `span ${w}` }}>
                                <FieldRow
                                  field={af}
                                  draft={draft}
                                  onChange={onChange}
                                  relations={relations}
                                  collection={collection}
                                  itemId={itemId}
                                  error={errors[af.field]}
                                  visible={true}
                                  forceVisible={true}
                                  locked={lockedFields.has(af.field)}
                                  layoutAiEnabled={layoutAiEnabled}
                                  renderField={renderField}
                                  onCountChange={onCountChange}
                                />
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ) : undefined
                  const row = (
                    <FieldRow
                      field={f}
                      draft={draft}
                      onChange={onChange}
                      relations={relations}
                      collection={collection}
                      itemId={itemId}
                      error={errors[f.field]}
                      visible={visibleFields.has(f.field) || !visibleFields.size}
                      forceVisible={hiddenInDesign(f) || undefined}
                      locked={lockedFields.has(f.field)}
                      layoutAiEnabled={layoutAiEnabled}
                      renderField={renderField}
                      onCountChange={onCountChange}
                      swapButton={swapBtn}
                      swapContent={swapCnt}
                    />
                  )
                  return shell(
                    { kind: 'field', field: f.field, group_key: group.key },
                    <div
                      key={f.field}
                      style={{ gridColumn: `span ${resolveColSpan(f.options, containerWidth)}` }}
                    >
                      {hiddenInDesign(f) ? (
                        <div data-design-hidden='' className='opacity-40'>
                          {row}
                        </div>
                      ) : (
                        row
                      )}
                      {inlineEntries?.length && hasVal && inlineRelCollection && (
                        <InlineDisplay
                          relCollection={inlineRelCollection}
                          relId={rawVal as string | number}
                          entries={inlineEntries}
                          separator={inlineSeparator}
                        />
                      )}
                    </div>
                  )
                }
                const folded: RenderItem[] = plan.folded.map((f) => ({
                  _k: f.field,
                  sort: f.sort ?? 0,
                  _t: 'field' as const,
                  f
                }))
                return (
                  <>
                    <div
                      ref={gridRef}
                      data-section-grid=''
                      className={cn(design && 'relative', 'grid grid-cols-12 gap-4 items-start')}
                    >
                      <GridGuides />
                      {items.map(renderItem)}
                    </div>
                    <FoldArea
                      count={folded.length}
                      open={foldOpen}
                      forcedOpen={plan.forcedOpen}
                      design={!!design}
                      onToggle={() => setFoldOpen((v) => !v)}
                    >
                      <div
                        data-section-grid=''
                        className={cn(design && 'relative', 'grid grid-cols-12 gap-4 items-start')}
                      >
                        <GridGuides />
                        {folded.map(renderItem)}
                      </div>
                    </FoldArea>
                  </>
                )
              })()
            )
          })()}
          {footerSlot && <div className='mt-4'>{footerSlot}</div>}
        </div>
      )}
    </div>
  )
}, groupSectionPropsEqual)

/** Says once, on mount, that a section rendered (#2730 section use). */
function SectionShown({
  layoutId,
  collection,
  sectionKey
}: {
  layoutId: number
  collection: string
  sectionKey: string
}) {
  useEffect(() => {
    reportSectionUse({ layoutId, collection, kind: 'shown', key: sectionKey })
  }, [layoutId, collection, sectionKey])
  return null
}
