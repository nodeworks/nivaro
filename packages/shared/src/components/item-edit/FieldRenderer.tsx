import { ExternalLink } from 'lucide-react'
import {
  type ChangeEvent,
  type ComponentProps,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import {
  fieldDrilldownConfig,
  RelationPathDataContext,
  useApiFetchConfig,
  useDrilldown,
  useParentDraft
} from '../../context'
import {
  type FieldInterfaceHandle,
  type FieldInterfacePlugin,
  type FieldInterfaceProps,
  getFieldInterface
} from '../../lib/field-interfaces'
import { precisionOf } from '../../lib/format-value'
import { resolveOptionFilterTokens } from '../../lib/option-filter-tokens'
import { counterOf, showsFileDownloads, showsFileUsage } from '../../lib/placement-behaviour'
import { choiceLabel } from '../../lib/utils'
import { Badge } from '../ui/badge'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { NumberDraftInput } from '../ui/number-draft-input'
import { SimpleSelect } from '../ui/SimpleSelect'
import { Switch } from '../ui/switch'
import { Textarea } from '../ui/textarea'
import { type CatalogModeConfig, CatalogPickerField } from './CatalogPickerField'
import { useCoeditTarget } from './coedit/context'
import { columnMaxLength } from './column-length'
import { useFieldAffordances } from './FieldAffordances'
import {
  AddressAutocompleteField,
  ChecklistReadOnly,
  ColorPackField,
  DurationReadOnly,
  EmailField,
  PhoneField,
  ProgressField,
  RatingScaleField
} from './FieldPack'
import { FileM2MField, FilePickerField } from './FilePickerField'
import { formatDisplayValue } from './GroupSection'
import { pasteRowsConfig } from './grid-paste'
import { gridToolsConfig } from './grid-tools'
import { parseJson, toLocalDatetime } from './helpers'
import { InlineGridField } from './InlineGridField'
import { InlineTableField, type RowLint } from './InlineTableField'
import { checkNumberEntry } from './line-qty'
import { M2MCombobox, M2MSingleSelectCombobox } from './M2MCombobox'
import { type MembershipSetConfig, MembershipSetField } from './MembershipSetField'
import { PlanGridField, type RowSplitConfig } from './PlanGrid'
import {
  AddressField,
  applyInputMask,
  ChecklistField,
  CountdownChip,
  DateRangeField,
  DurationField,
  FiscalPeriodField,
  maskFor,
  RangeSliderField,
  RepeaterField,
  smartParseDate
} from './PolishFields'
import {
  QuickCreateButton,
  type QuickCreateConfig,
  useQuickCreateFollow
} from './QuickCreateButton'
import { RecalcValue, recalcStateOf } from './RecalcValue'
import { RelationCombobox } from './RelationCombobox'
import { RelationGroupedCombobox } from './RelationGroupedCombobox'
import { RichTextEditor } from './RichTextEditor'
import type { RowMatchPanelConfig } from './RowMatchPanel'
import type { CMSField, CMSRelation } from './types'

export { resolveOptionFilterTokens }

/** Extension-registered custom field interface (#17): a framework-free DOM
 *  mount. Re-renders on value change via handle.update; late-loading bundles
 *  upgrade already-mounted fields through the registry listener. */
function CustomFieldInterface({
  plugin,
  props
}: {
  plugin: FieldInterfacePlugin
  props: FieldInterfaceProps
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const handleRef = useRef<FieldInterfaceHandle | void>(undefined)
  const propsRef = useRef(props)
  propsRef.current = props
  // biome-ignore lint/correctness/useExhaustiveDependencies: mount once per plugin
  useEffect(() => {
    if (!hostRef.current) return
    hostRef.current.innerHTML = ''
    handleRef.current = plugin.mount(hostRef.current, propsRef.current)
    return () => {
      handleRef.current?.destroy?.()
      handleRef.current = undefined
    }
  }, [plugin])
  useEffect(() => {
    handleRef.current?.update?.(props)
  }, [props])
  return <div ref={hostRef} data-custom-interface={plugin.interface} />
}

/**
 * Native date-input bounds from the field's validation rules — a
 * min_days_from_today / max_days_from_today rule greys those days out in the
 * picker instead of only rejecting them on save. Calendar days, local time
 * (the rule itself is calendar-day arithmetic, weekends included).
 */
function dateBoundsFor(field: { validation_rules?: unknown }): { min?: string; max?: string } {
  const raw = field.validation_rules
  const rules = Array.isArray(raw)
    ? (raw as Array<{ type?: string; value?: unknown }>)
    : parseJson<Array<{ type?: string; value?: unknown }>>(typeof raw === 'string' ? raw : null)
  if (!Array.isArray(rules)) return {}
  const iso = (offsetDays: number) => {
    const d = new Date()
    d.setDate(d.getDate() + offsetDays)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  const out: { min?: string; max?: string } = {}
  for (const r of rules) {
    const n = Number(r?.value)
    if (!Number.isFinite(n)) continue
    if (r?.type === 'min_days_from_today') out.min = iso(n)
    if (r?.type === 'max_days_from_today') out.max = iso(n)
  }
  return out
}

/** Memoized: rows pass it stable props, so a row re-render that changes
 *  nothing about this field's control skips it. */
/** Input cap: the form-only `options.max_length` (a soft server rule the form
 *  still holds people to, b01-N4) when it is tighter than the column's own. */
function formMaxLength(field: {
  max_length?: number | null
  options?: unknown
}): number | undefined {
  const col = columnMaxLength(field)
  const o = parseJson<{ max_length?: number }>(field.options as never)
  const opt = Number(o?.max_length)
  if (Number.isFinite(opt) && opt > 0) return col != null ? Math.min(col, opt) : opt
  return col ?? undefined
}

/**
 * army6 M1: a text box that never throws away what was typed. The box owns its text while
 * the form catches up: a render that has not caught up yet (or a keystroke whose form update
 * React refused — fast typing that starves React's scheduler makes it throw "Maximum update
 * depth exceeded" from the form's setDraft) leaves the typed text in place, and the next key
 * or leaving the box sends it. A value that changes from outside (live update, Take theirs,
 * a rule, Revert) still replaces the text, exactly as a controlled box would.
 */
export function useKeptText<E extends HTMLInputElement | HTMLTextAreaElement>(
  value: string,
  commit: (v: string) => void
) {
  const ref = useRef<E>(null)
  // The text the box and the form last agreed on.
  const agreedRef = useRef(value)
  const valueRef = useRef(value)
  valueRef.current = value
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || value === agreedRef.current) return
    agreedRef.current = value
    if (el.value !== value) el.value = value
  }, [value])
  const send = (v: string) => {
    if (v === agreedRef.current) return
    commit(v) // may throw: the box keeps the text; the next key or blur sends it again
    agreedRef.current = v
    // The form refused it (locked, read-only, design mode): show what the form holds, as a
    // controlled box would. Runs after React's own flush of this event's updates.
    queueMicrotask(() => {
      const el = ref.current
      if (!el || agreedRef.current !== v || valueRef.current === v) return
      agreedRef.current = valueRef.current
      el.value = valueRef.current
    })
  }
  return {
    ref,
    defaultValue: value,
    onChange: (e: ChangeEvent<E>) => send(e.target.value),
    onBlur: (e: { target: E }) => send(e.target.value)
  }
}

function KeptInput({
  value,
  commit,
  ...rest
}: Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'defaultValue' | 'ref'> & {
  value: string
  commit: (v: string) => void
}) {
  const kept = useKeptText<HTMLInputElement>(value, commit)
  return <Input {...rest} {...kept} />
}

function KeptTextarea({
  value,
  commit,
  ...rest
}: Omit<ComponentProps<typeof Textarea>, 'value' | 'onChange' | 'defaultValue' | 'ref'> & {
  value: string
  commit: (v: string) => void
}) {
  const kept = useKeptText<HTMLTextAreaElement>(value, commit)
  return <Textarea {...rest} {...kept} />
}

export const FieldRenderer = memo(function FieldRenderer({
  field,
  value,
  onChange,
  relations,
  collection,
  itemId,
  cascadeFilter,
  requiredParentLabel,
  narrowedBy,
  onCountChange,
  displayOnly,
  prefillParentId,
  pinnedOption,
  lockedReason
}: {
  field: CMSField
  value: unknown
  onChange: (v: unknown) => void
  relations: CMSRelation[]
  collection: string
  itemId: string
  cascadeFilter?: Record<string, unknown>
  requiredParentLabel?: string | null
  /** Cascade parents currently narrowing an M2O picker (see RelationCombobox). */
  narrowedBy?: {
    labels: string[]
    keys: string[]
    /** Keys offered for clearing; absent = all of `keys`. */
    clearable?: string[]
    onClear?: (key: string) => void
  }
  onCountChange?: (count: number) => void
  displayOnly?: boolean
  prefillParentId?: string
  /** M2O pickers: a floating first option (see RelationCombobox `pinned`). */
  pinnedOption?: { id: unknown; tag?: string } | null
  /** A lines grid locked by the form (a placement lock rule): why, shown above the rows. */
  lockedReason?: string
}) {
  const drill = useDrilldown()
  // Realtime round 3 item 8: long text co-edits live inside the record form (null elsewhere).
  const coeditTarget = useCoeditTarget(collection, itemId, field.field)
  // #2726: a record-form picker counts searches that find nothing on its placement.
  const affordances = useFieldAffordances()
  const parentDraftForFilters = useParentDraft()
  // A record made by a step-1 "＋ New" button keeps following the seeds filled
  // in on later steps (the button itself is unmounted there — army 11 f2).
  useQuickCreateFollow(parentDraftForFilters)
  const relationPathData = useContext(RelationPathDataContext)
  const parentDraftCtx = parentDraftForFilters
  const apiCfg = (() => {
    try {
      // Optional — AddressField geocoding only; hosts without a provider skip it.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      return useApiFetchConfig()
    } catch {
      return null
    }
  })()
  const iface = field.interface ?? ''
  // Extension-registered interfaces win over the built-in dispatch. Resolved
  // ONCE at mount: flipping to a plugin on a later render would early-return
  // past the hooks below (React hooks-order crash), and bundles register
  // during app bootstrap anyway — before any record page mounts.
  const customPlugin = useRef(getFieldInterface(iface)).current
  if (customPlugin) {
    return (
      <CustomFieldInterface
        plugin={customPlugin}
        props={{
          value,
          onChange,
          field: { field: field.field, label: field.label, options: field.options },
          readOnly: !!field.readonly || !!displayOnly,
          collection,
          itemId: itemId || null
        }}
      />
    )
  }
  // Single-file fields target nivaro_files by construction — render the
  // picker regardless of whether a nivaro_relations row is registered.
  if (iface === 'file-image' || iface === 'file') {
    const fOpts = parseJson<{ allow_upload?: boolean; allow_pick?: boolean }>(field.options)
    return (
      <FilePickerField
        field={field.field}
        value={value}
        onChange={onChange}
        disabled={field.readonly}
        allowUpload={fOpts?.allow_upload !== false}
        allowPick={fOpts?.allow_pick !== false}
        showUsage={showsFileUsage(field._overrides)}
        showDownloads={showsFileDownloads(field._overrides)}
      />
    )
  }
  const isRelIface =
    !iface ||
    iface.startsWith('relation-') ||
    iface === 'select-multiple-m2m' ||
    iface.endsWith('-m2o') ||
    iface.endsWith('-m2m')

  // M2O
  const m2oRel = isRelIface
    ? relations.find(
        (r) => r.many_collection === collection && r.many_field === field.field && !r.junction_field
      )
    : null
  if (m2oRel?.one_collection) {
    if (iface === 'relation-grouped') {
      const gOpts = parseJson<{ group_field?: string; option_field?: string }>(field.options)
      if (gOpts?.group_field && gOpts?.option_field) {
        return (
          <RelationGroupedCombobox
            collection={m2oRel.one_collection}
            value={value}
            onChange={onChange}
            groupField={gOpts.group_field}
            optionField={gOpts.option_field}
            disabled={field.readonly}
            placeholder={field.placeholder ?? undefined}
            extraFilter={cascadeFilter}
            pinned={pinnedOption}
            narrowedBy={narrowedBy}
          />
        )
      }
    }
    const m2oDrillCfg = drill && value != null && value !== '' ? fieldDrilldownConfig(field) : null
    const m2oOpts = parseJson<{
      picker_facets?: Array<{
        field: string
        label?: string
        sort?: string
        filter?: Record<string, unknown>
      }>
      option_filter?: Record<string, unknown>
      option_sort?: string
      auto_select_single?: boolean
      quick_create?: QuickCreateConfig
    }>(field.options)
    // Per-field option filter (options.option_filter) merged with any active
    // cascade filter — curation of the picker's option set, not security.
    // String values may be '$parent.<field>' tokens resolved from the parent
    // record draft ('$parent.id' = the record id). A top-level _and entry whose
    // tokens are unresolved is PRUNED (clauses apply only when
    // their driving value is set); any other unresolved shape drops the filter.
    const staticFilter = resolveOptionFilterTokens(
      m2oOpts?.option_filter && typeof m2oOpts.option_filter === 'object'
        ? m2oOpts.option_filter
        : undefined,
      parentDraftForFilters?.draft,
      itemId
    )
    const effectiveFilter = staticFilter
      ? cascadeFilter
        ? { _and: [staticFilter, cascadeFilter] }
        : staticFilter
      : cascadeFilter
    const combobox = (
      <RelationCombobox
        fieldKey={field.field}
        missPlacement={
          affordances?.layoutId != null && affordances.pickerMisses !== false
            ? { layoutId: Number(affordances.layoutId), collection, field: field.field }
            : null
        }
        collection={m2oRel.one_collection}
        value={value}
        onChange={onChange}
        disabled={field.readonly}
        placeholder={field.placeholder ?? undefined}
        extraFilter={effectiveFilter}
        autoSelectSingle={m2oOpts?.auto_select_single === true}
        optionSort={
          typeof m2oOpts?.option_sort === 'string' && m2oOpts.option_sort
            ? m2oOpts.option_sort
            : undefined
        }
        requiredParent={requiredParentLabel ?? undefined}
        narrowedBy={narrowedBy}
        pinned={pinnedOption}
        facets={
          Array.isArray(m2oOpts?.picker_facets)
            ? m2oOpts.picker_facets.map((f) => ({
                ...f,
                // Facet filters support the same '$parent.<field>' tokens (and
                // _and clause pruning) as option_filter, resolved from the same
                // parent draft — keeps facet option lists in sync with the main
                // option query's eligibility clauses.
                filter:
                  f.filter && typeof f.filter === 'object'
                    ? resolveOptionFilterTokens(f.filter, parentDraftForFilters?.draft, itemId)
                    : undefined
              }))
            : undefined
        }
      />
    )
    const quickCreate =
      m2oOpts?.quick_create && Array.isArray(m2oOpts.quick_create.fields) && !field.readonly
        ? m2oOpts.quick_create
        : null
    if (!m2oDrillCfg && !quickCreate) return combobox
    return (
      <div className='flex items-center gap-1.5'>
        <div className='min-w-0 flex-1'>{combobox}</div>
        {quickCreate && (
          <QuickCreateButton
            targetCollection={m2oRel.one_collection}
            config={quickCreate}
            value={value}
            field={field.field}
            onCreated={(id) => onChange(id)}
          />
        )}
        {m2oDrillCfg && (
          <button
            type='button'
            title='Open detail panel'
            onClick={() =>
              drill?.open({
                collection: m2oRel.one_collection as string,
                itemId: String(value),
                layoutId: m2oDrillCfg.layout_id,
                width: m2oDrillCfg.width
              })
            }
            className='shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-nvr-cyan dark:hover:bg-slate-800'
          >
            <ExternalLink className='h-3.5 w-3.5' />
          </button>
        )}
      </div>
    )
  }

  // M2M
  const m2mRel =
    isRelIface && !m2oRel
      ? (() => {
          const r = relations.find(
            (rel) =>
              rel.one_collection === collection &&
              (rel.one_field === field.field ||
                (rel.junction_field != null && rel.many_collection === field.field))
          )
          if (!r) return null
          if (r.junction_field) return r
          const companion = relations.find(
            (c) => c.many_collection === r.many_collection && c.id !== r.id
          )
          return companion ? { ...r, junction_field: companion.many_field } : null
        })()
      : null
  if (m2mRel) {
    if (iface === 'files-m2m') {
      const fOpts = parseJson<{
        allow_upload?: boolean
        allow_pick?: boolean
        pending_save?: boolean
      }>(field.options)
      return (
        <FileM2MField
          relation={m2mRel}
          parentId={itemId}
          allRelations={relations}
          disabled={field.readonly}
          allowUpload={fOpts?.allow_upload !== false}
          allowPick={fOpts?.allow_pick !== false}
          pendingSave={fOpts?.pending_save === true}
          showUsage={showsFileUsage(field._overrides)}
          showDownloads={showsFileDownloads(field._overrides)}
        />
      )
    }
    const fieldOpts = parseJson<{
      max_values?: number
      option_sort?: string
      select_all?: boolean
    }>(field.options)
    const m2mOptionSort =
      typeof fieldOpts?.option_sort === 'string' && fieldOpts.option_sort
        ? fieldOpts.option_sort
        : undefined
    if (fieldOpts?.max_values === 1) {
      return (
        <M2MSingleSelectCombobox
          relation={m2mRel}
          parentId={itemId}
          allRelations={relations}
          extraFilter={cascadeFilter}
          optionSort={m2mOptionSort}
          requiredParent={requiredParentLabel ?? undefined}
          onCountChange={onCountChange}
          readOnly={displayOnly}
        />
      )
    }
    return (
      <M2MCombobox
        relation={m2mRel}
        parentId={itemId}
        allRelations={relations}
        extraFilter={cascadeFilter}
        optionSort={m2mOptionSort}
        requiredParent={requiredParentLabel ?? undefined}
        onCountChange={onCountChange}
        drilldown={fieldDrilldownConfig(field)}
        bulkSelect={fieldOpts?.select_all === true}
      />
    )
  }

  // Read-only display — formatDisplayValue applies the field's display settings
  // (options.format currency/decimal/int, choice labels, datetime locale) so a
  // read-only field renders exactly like its formatted editable counterpart.
  // Inline tables are exempt: they render the full table in read-only mode
  // (same display, no edit affordances) further down.
  if (field.readonly && iface !== 'inline-table') {
    // Relation-path fields configured for drill-down render as a link to the
    // final entity's detail sheet (host app provides the DrilldownContext).
    if (iface === 'relation-path' && value != null && value !== '' && drill) {
      const cfg = fieldDrilldownConfig(field)
      const meta = relationPathData?.[field.field]
      if (cfg && meta?.target_collection && meta.ids.length > 0) {
        return (
          <div className='min-h-[36px] flex items-center'>
            <button
              type='button'
              onClick={() =>
                drill.open({
                  collection: meta.target_collection as string,
                  itemId: meta.ids[0],
                  layoutId: cfg.layout_id,
                  width: cfg.width,
                  title: String(value)
                })
              }
              className='text-left text-sm text-slate-700 underline decoration-slate-300 decoration-dotted underline-offset-2 hover:text-[#172940] hover:decoration-nvr-cyan dark:text-slate-200 dark:hover:text-nvr-cyan'
            >
              {formatDisplayValue(value, field)}
            </button>
          </div>
        )
      }
    }
    // A derived total that is moving under the reader's edits — an addendum's
    // proposed lines, say — has to show BOTH figures. The new number alone
    // silently replaces the one they are amending, and the difference is the
    // whole point of the amendment.
    const liveDelta = (
      field.options as { __live_delta?: { original: unknown; live: number } } | null
    )?.__live_delta
    // rt7 #9: a total the server is recalculating keeps its old figure, dimmed, beside a quiet
    // "Updating…" until the new one lands (lib/rollup-recalc.ts).
    const recalc = recalcStateOf(field.options)
    if (liveDelta && Number.isFinite(Number(liveDelta.live))) {
      const originalNum = Number(liveDelta.original)
      const rawDiff = Number(liveDelta.live) - (Number.isFinite(originalNum) ? originalNum : 0)
      // Round to cents: float sums drift, and a "+$0.00" chip is noise.
      const diff = Math.round(rawDiff * 100) / 100
      return (
        <RecalcValue state={recalc} className='min-h-[36px]'>
          <div className='flex min-h-[36px] flex-wrap items-center gap-x-2 gap-y-0.5'>
            <span className='text-sm text-slate-400 line-through tabular-nums'>
              {formatDisplayValue(liveDelta.original, field)}
            </span>
            <span className='text-slate-300' aria-hidden>
              →
            </span>
            <span className='text-sm font-medium tabular-nums'>
              {formatDisplayValue(liveDelta.live, field)}
            </span>
            {diff !== 0 && (
              <span
                className={`rounded px-1.5 py-px text-[11px] font-medium tabular-nums ${
                  diff > 0
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400'
                    : 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-400'
                }`}
              >
                {diff > 0 ? '+' : '−'}
                {formatDisplayValue(Math.abs(diff), field)}
              </span>
            )}
          </div>
        </RecalcValue>
      )
    }
    // Structured interfaces keep their real rendering in read-only mode —
    // a checklist as raw JSON or a progress as a bare number reads as broken.
    if (iface === 'progress') return <ProgressField value={value} onChange={onChange} readOnly />
    if (iface === 'rating') {
      const max = parseJson<{ rating_max?: number }>(field.options)?.rating_max
      return <RatingScaleField value={value} onChange={onChange} max={max ?? 5} readOnly />
    }
    if (iface === 'duration') return <DurationReadOnly value={value} />
    if (iface === 'checklist') return <ChecklistReadOnly value={value} />
    if (iface === 'color')
      return <ColorPackField field={field} value={value} onChange={onChange} readOnly />
    if (iface === 'phone') return <PhoneField value={value} onChange={onChange} readOnly />
    const display =
      value === null || value === undefined ? (
        <span className='text-muted-foreground italic text-sm'>—</span>
      ) : typeof value === 'boolean' ? (
        <Badge variant={value ? 'default' : 'secondary'}>{value ? 'Yes' : 'No'}</Badge>
      ) : (
        <span className='text-sm tabular-nums'>{formatDisplayValue(value, field)}</span>
      )
    return (
      <div className='min-h-[36px] flex items-center'>
        <RecalcValue state={recalc}>{display}</RecalcValue>
      </div>
    )
  }

  const strVal = value === null || value === undefined ? '' : String(value)

  if (field.type === 'boolean') {
    return (
      <div className='flex items-center gap-2'>
        <Switch checked={Boolean(value)} onCheckedChange={onChange} />
        <Label className='font-normal text-sm'>{value ? 'Yes' : 'No'}</Label>
      </div>
    )
  }

  if (field.type === 'datetime' || iface === 'datetime') {
    // A datetime column may be configured date-only (options.date_mode:
    // 'date') — delivery dates etc. carry no meaningful time. Stored as the
    // bare yyyy-mm-dd (local midnight server-side, no tz shifting).
    const dtOpts = parseJson<{ date_mode?: string }>(field.options)
    if (dtOpts?.date_mode === 'date') {
      const bounds = dateBoundsFor(field)
      return (
        <Input
          type='date'
          value={strVal.slice(0, 10)}
          min={bounds.min}
          max={bounds.max}
          onChange={(e) => onChange(e.target.value || null)}
          placeholder={field.placeholder ?? undefined}
        />
      )
    }
    return (
      <Input
        type='datetime-local'
        value={toLocalDatetime(value)}
        onChange={(e) => onChange(e.target.value ? new Date(e.target.value).toISOString() : null)}
        placeholder={field.placeholder ?? undefined}
      />
    )
  }

  if (field.type === 'date' || iface === 'date') {
    const showCountdown = parseJson<{ countdown?: boolean }>(field.options)?.countdown === true
    const bounds = dateBoundsFor(field)
    return (
      <div className='flex items-center'>
        <Input
          type='date'
          value={strVal.slice(0, 10)}
          min={bounds.min}
          max={bounds.max}
          onChange={(e) => onChange(e.target.value || null)}
          // Smart date entry (#138): paste/typed shorthands like "+30",
          // "eom", "next friday" resolve on paste into the text form.
          onPaste={(e) => {
            const parsed = smartParseDate(e.clipboardData.getData('text'))
            if (parsed) {
              e.preventDefault()
              onChange(parsed)
            }
          }}
          placeholder={field.placeholder ?? undefined}
          className='flex-1'
        />
        {showCountdown && <CountdownChip value={strVal.slice(0, 10)} />}
      </div>
    )
  }

  const isNumeric = [
    'integer',
    'bigInteger',
    'float',
    'decimal',
    'numeric',
    'int',
    'bigint',
    'smallint',
    'tinyint',
    'real',
    'money',
    'smallmoney',
    'double',
    'number'
  ].includes(field.type)
  if (isNumeric) {
    const isInt = ['integer', 'bigInteger', 'int', 'bigint', 'smallint', 'tinyint'].includes(
      field.type
    )
    // `precision` governs entry, not just display: a price configured for 4
    // decimal places must accept 0.0625 rather than being stepped to 2. Only
    // read for non-integers — an integer column with a stray precision must
    // not start accepting fractions.
    const digits = isInt ? 0 : precisionOf(field.options, -1)
    const step = isInt ? '1' : digits >= 0 ? String(10 ** -digits) : 'any'
    // What the column can hold (1e308, 2.5 in an integer, past int range):
    // said under the input as it is typed; the form's save check blocks it.
    const entry = checkNumberEntry(value, { type: field.type, label: field.label || 'Value' })
    const entryError = entry.ok ? null : entry.message
    return (
      <div>
        <NumberDraftInput
          type='number'
          aria-invalid={entryError ? true : undefined}
          step={step}
          // The typed text is kept while the person types ("2.0" must not
          // become "2" before the "5" lands — army 4 a01-15); the number is
          // committed on every change that parses.
          value={value}
          onValue={onChange}
          // Round on blur, not per keystroke — rounding while typing fights the
          // person entering "0.0625" one character at a time.
          onBlur={(e) => {
            if (digits < 0 || e.target.value === '') return
            const n = Number(e.target.value)
            if (!Number.isFinite(n)) return
            const rounded = Number(n.toFixed(digits))
            if (rounded !== n) onChange(rounded)
          }}
          placeholder={field.placeholder ?? undefined}
        />
        {entryError && (
          <p className='mt-1 text-[11.5px] text-red-600 dark:text-red-400' data-number-entry-error>
            {entryError}
          </p>
        )}
      </div>
    )
  }

  if (field.type === 'json' || iface === 'code') {
    return (
      <Textarea
        className='font-mono text-xs'
        rows={4}
        value={typeof value === 'object' ? JSON.stringify(value, null, 2) : strVal}
        onChange={(e) => {
          try {
            onChange(JSON.parse(e.target.value))
          } catch {
            onChange(e.target.value)
          }
        }}
        placeholder={field.placeholder ?? undefined}
      />
    )
  }

  if (iface === 'textarea') {
    return (
      <KeptTextarea
        rows={4}
        maxLength={formMaxLength(field)}
        value={strVal}
        commit={onChange}
        placeholder={field.placeholder ?? undefined}
      />
    )
  }

  if (iface === 'wysiwyg' || iface === 'markdown') {
    return (
      <KeptTextarea
        rows={6}
        value={strVal}
        commit={onChange}
        placeholder={field.placeholder ?? undefined}
        className='font-mono text-sm'
      />
    )
  }

  if (
    iface === 'input-rich-text-html' ||
    iface === 'rich_text' ||
    field.type === 'rich_text' ||
    iface === 'extension-editorjs'
  ) {
    return (
      <RichTextEditor
        value={strVal}
        onChange={onChange}
        placeholder={field.placeholder ?? undefined}
        disabled={field.readonly}
        pastePlain={parseJson<{ paste_plain?: boolean }>(field.options)?.paste_plain === true}
        coedit={coeditTarget}
      />
    )
  }

  if (iface === 'inline-grid' || iface === 'relation-list' || iface === 'list-o2m') {
    const o2mRel = relations.find(
      (r) =>
        r.one_collection === collection &&
        !r.junction_field &&
        (r.one_field === field.field || r.many_collection === field.field)
    )
    if (o2mRel) {
      const o2mCol = o2mRel.many_collection ?? null
      const o2mManyField = o2mRel.many_field ?? null
      if (o2mCol && o2mManyField && itemId) {
        const opts =
          typeof field.options === 'string'
            ? (() => {
                try {
                  return JSON.parse(field.options)
                } catch {
                  return {}
                }
              })()
            : (field.options ?? {})
        const layoutSlug = (opts.layout_slug as string | null) ?? null
        return (
          <InlineGridField
            relatedCollection={o2mCol}
            manyField={o2mManyField}
            parentId={itemId}
            layoutSlug={layoutSlug}
            parentFieldKey={field.field}
            emptyLabel={field.label || undefined}
          />
        )
      }
      return (
        <p className='text-[12px] text-slate-400 py-1'>
          Inline grid editing not available in embedded form
        </p>
      )
    }
  }

  if (iface === 'inline-table') {
    const o2mRel = relations.find(
      (r) =>
        r.one_collection === collection &&
        !r.junction_field &&
        (r.one_field === field.field || r.many_collection === field.field)
    )
    if (o2mRel) {
      const o2mCol = o2mRel.many_collection ?? null
      const o2mManyField = o2mRel.many_field ?? null
      if (o2mCol && o2mManyField && itemId) {
        const opts =
          typeof field.options === 'string'
            ? (() => {
                try {
                  return JSON.parse(field.options)
                } catch {
                  return {}
                }
              })()
            : (field.options ?? {})
        const layoutId = (opts.layout_id as number | null) ?? null
        const showRowRevisions = !!opts.show_row_revisions
        const rowComments = !!opts.row_comments
        const allowRevisionRestore = opts.allow_revision_restore !== false
        const saveMode = (opts.save_mode as 'immediate' | 'pending') ?? 'immediate'
        const showLineNumbers = !!opts.show_line_numbers
        const enableReorder = opts.enable_reorder !== false
        const parentCascades = Array.isArray(opts.parent_cascades)
          ? (opts.parent_cascades as Array<{ parent_field: string; child_field: string }>)
          : undefined
        const rowRules = Array.isArray(opts.row_rules) ? opts.row_rules : undefined
        const columnPresets = Array.isArray(opts.column_presets) ? opts.column_presets : undefined
        const defaultPreset =
          typeof opts.default_preset === 'string' && opts.default_preset
            ? opts.default_preset
            : undefined
        const drawerRelations = Array.isArray(opts.drawer_relations)
          ? opts.drawer_relations
          : undefined
        const parentContextFields = Array.isArray(opts.parent_context_fields)
          ? (opts.parent_context_fields as string[])
          : undefined
        const uniqueBy = Array.isArray(opts.unique_by) ? (opts.unique_by as string[]) : undefined
        const sortField =
          typeof opts.sort_field === 'string' && opts.sort_field ? opts.sort_field : undefined
        const sortDir = opts.sort_dir === 'desc' ? ('desc' as const) : ('asc' as const)
        const freezeFirstColumn = opts.freeze_first_column === true
        const sectionGroupBy =
          typeof opts.section_group_by === 'string' && opts.section_group_by.includes('.')
            ? opts.section_group_by
            : undefined
        const rowFilter =
          opts.row_filter && typeof opts.row_filter === 'object'
            ? (opts.row_filter as Record<string, unknown>)
            : undefined
        const allocateDrawer =
          opts.allocate_drawer && typeof opts.allocate_drawer === 'object'
            ? (opts.allocate_drawer as import('./InlineTableField').AllocateDrawerConfig)
            : undefined
        const autoAllocate =
          opts.auto_allocate && typeof opts.auto_allocate === 'object'
            ? (opts.auto_allocate as import('./InlineTableField').AutoAllocateConfig)
            : undefined
        const rowBulkActions = Array.isArray(opts.row_bulk_actions)
          ? (opts.row_bulk_actions as import('./InlineTableField').RowBulkActionConfig[])
          : undefined
        const uploadTemplate =
          typeof opts.upload_template === 'string' && opts.upload_template
            ? opts.upload_template
            : undefined
        const rowMatchPanel = (opts.row_match_panel ?? undefined) as RowMatchPanelConfig | undefined
        const rowDefaults =
          opts.row_defaults && typeof opts.row_defaults === 'object'
            ? (opts.row_defaults as Record<string, unknown>)
            : undefined
        const submissionErrors =
          opts.submission_errors === true
            ? {}
            : opts.submission_errors && typeof opts.submission_errors === 'object'
              ? (opts.submission_errors as { line_field?: string })
              : undefined
        const membershipSet = opts.membership_set as MembershipSetConfig | undefined
        if (membershipSet?.key_field && membershipSet?.value_field) {
          return (
            <MembershipSetField
              relatedCollection={o2mCol}
              manyField={o2mManyField}
              parentId={itemId}
              config={membershipSet}
              readOnly={field.readonly}
            />
          )
        }
        const catalogMode = opts.catalog_mode as CatalogModeConfig | undefined
        if (catalogMode?.item_field && catalogMode?.section_by) {
          return (
            <CatalogPickerField
              relatedCollection={o2mCol}
              manyField={o2mManyField}
              parentId={itemId}
              parentCollection={collection}
              field={field.field}
              config={catalogMode}
              readOnly={field.readonly}
            />
          )
        }
        const rowSplit = opts.row_split as RowSplitConfig | undefined
        if (
          rowSplit?.key_field &&
          rowSplit?.category_field &&
          Array.isArray(rowSplit.value_fields)
        ) {
          const spread = opts.spread_remaining as { remaining?: unknown } | undefined
          return (
            <PlanGridField
              relatedCollection={o2mCol}
              manyField={o2mManyField}
              parentId={itemId}
              config={rowSplit}
              compareSeries={
                (opts.compare_series &&
                typeof opts.compare_series === 'object' &&
                typeof (opts.compare_series as { endpoint?: unknown }).endpoint === 'string'
                  ? opts.compare_series
                  : null) as import('./CompareSeries').CompareSeriesConfig | null
              }
              stats={
                (Array.isArray(opts.stats) ? opts.stats : null) as
                  | import('./InlineTableField').GridStatConfig[]
                  | null
              }
              sumCap={
                (opts.sum_cap && typeof opts.sum_cap === 'object' ? opts.sum_cap : null) as
                  | import('./InlineTableField').GridSumCapConfig
                  | null
              }
              remaining={typeof spread?.remaining === 'string' ? spread.remaining : null}
              readOnly={field.readonly}
              showHistory={showRowRevisions}
              emptyLabel={field.label || undefined}
            />
          )
        }
        return (
          <InlineTableField
            relatedCollection={o2mCol}
            manyField={o2mManyField}
            parentId={itemId}
            parentCollection={collection}
            layoutId={layoutId}
            showRowRevisions={showRowRevisions}
            rowComments={rowComments}
            allowRevisionRestore={allowRevisionRestore}
            saveMode={saveMode}
            showLineNumbers={showLineNumbers}
            enableReorder={enableReorder}
            parentCascades={parentCascades}
            rowRules={rowRules}
            columnPresets={columnPresets}
            defaultPreset={defaultPreset}
            drawerRelations={drawerRelations}
            parentContextFields={parentContextFields}
            uniqueBy={uniqueBy}
            sortField={sortField}
            sortDir={sortDir}
            sectionGroupBy={sectionGroupBy}
            freezeFirstColumn={freezeFirstColumn}
            fillViewport={opts.fill_viewport === true}
            lockedNote={lockedReason}
            rowFilter={rowFilter}
            rowDefaults={rowDefaults}
            allocateDrawer={allocateDrawer}
            autoAllocate={autoAllocate}
            rowBulkActions={rowBulkActions}
            uploadTemplate={uploadTemplate}
            rowMatchPanel={rowMatchPanel}
            lineSla={(opts.line_sla ?? null) as { enabled?: boolean; field?: string } | null}
            // Resolved here from the field's own options — an undefined value
            // made the grid fetch the PARENT's whole field config (100 KB+)
            // just to read this one key.
            editorMode={opts.editor_mode === 'split' ? 'split' : 'drawer'}
            rowLints={(Array.isArray(opts.row_lints) ? opts.row_lints : null) as RowLint[] | null}
            stats={
              (Array.isArray(opts.stats) ? opts.stats : null) as
                | import('./InlineTableField').GridStatConfig[]
                | null
            }
            sumCap={
              (opts.sum_cap && typeof opts.sum_cap === 'object' ? opts.sum_cap : null) as
                | import('./InlineTableField').GridSumCapConfig
                | null
            }
            pasteRows={pasteRowsConfig(opts.paste_rows) ?? undefined}
            tools={gridToolsConfig(opts)}
            setAllRows={
              Array.isArray(opts.set_all_rows)
                ? (opts.set_all_rows as import('./SetAllRowsButton').GridSetAllConfig[])
                : null
            }
            spreadRemaining={
              (opts.spread_remaining && typeof opts.spread_remaining === 'object'
                ? opts.spread_remaining
                : null) as import('./InlineTableField').GridSpreadConfig | null
            }
            compareSeries={
              (opts.compare_series &&
              typeof opts.compare_series === 'object' &&
              typeof (opts.compare_series as { endpoint?: unknown }).endpoint === 'string'
                ? opts.compare_series
                : null) as import('./CompareSeries').CompareSeriesConfig | null
            }
            submissionErrors={submissionErrors}
            prefillParentId={prefillParentId}
            parentFieldKey={field.field}
            readOnly={field.readonly}
            openRows={
              opts.open_rows === false
                ? false
                : opts.open_rows && typeof opts.open_rows === 'object'
                  ? (opts.open_rows as import('./InlineTableField').GridOpenRowsConfig)
                  : null
            }
            emptyLabel={field.label || undefined}
          />
        )
      }
    }
    return (
      <p className='text-[12px] text-slate-400 py-1'>
        Inline table editing not available in embedded form
      </p>
    )
  }

  // Tags (#92): free-entry chips stored as a JSON string array. Optional
  // suggested values via options.tag_options (string list).
  // ── Structured interfaces (Field Types sprint + #663 field interface pack) ─
  if (iface === 'color') return <ColorPackField field={field} value={value} onChange={onChange} />
  if (iface === 'rating') {
    const max = parseJson<{ rating_max?: number }>(field.options)?.rating_max
    return <RatingScaleField value={value} onChange={onChange} max={max ?? 5} />
  }
  if (iface === 'progress') return <ProgressField value={value} onChange={onChange} />
  if (iface === 'phone') {
    return (
      <PhoneField value={value} onChange={onChange} placeholder={field.placeholder ?? undefined} />
    )
  }
  if (iface === 'email') {
    return (
      <EmailField value={value} onChange={onChange} placeholder={field.placeholder ?? undefined} />
    )
  }
  if (iface === 'address-autocomplete') {
    return (
      <AddressAutocompleteField
        field={field}
        value={value}
        onChange={onChange}
        apiBase={apiCfg?.apiBase}
        authHeaders={apiCfg?.authHeaders}
        credentials={apiCfg?.credentials}
        placeholder={field.placeholder ?? undefined}
      />
    )
  }
  if (iface === 'duration') return <DurationField value={value} onChange={onChange} />
  if (iface === 'fiscal_period') return <FiscalPeriodField value={value} onChange={onChange} />
  if (iface === 'checklist') return <ChecklistField value={value} onChange={onChange} />
  if (iface === 'repeater' || (field.repeater_schema && field.type === 'json')) {
    return <RepeaterField field={field} value={value} onChange={onChange} />
  }
  if (iface === 'range_slider') {
    const endField = parseJson<{ range_end_field?: string }>(field.options)?.range_end_field
    return (
      <RangeSliderField
        field={field}
        value={value}
        onChange={onChange}
        pairedValue={endField ? parentDraftCtx?.draft?.[endField] : undefined}
      />
    )
  }
  if (iface === 'date_range') {
    const endField = parseJson<{ range_end_field?: string }>(field.options)?.range_end_field
    return (
      <DateRangeField
        field={field}
        value={value}
        onChange={onChange}
        pairedValue={endField ? parentDraftCtx?.draft?.[endField] : undefined}
      />
    )
  }
  if (iface === 'address') {
    return (
      <AddressField
        field={field}
        value={value}
        onChange={onChange}
        apiBase={apiCfg?.apiBase}
        authHeaders={apiCfg?.authHeaders}
      />
    )
  }

  if (iface === 'tags') {
    return <TagsField field={field} value={value} onChange={onChange} />
  }

  // Select / dropdown
  if (iface === 'select-dropdown' || iface === 'radio-buttons') {
    const opts = (() => {
      const parsed = parseJson<{ choices?: Array<{ text: string; value: string }> }>(field.options)
      return parsed?.choices ?? []
    })()
    if (opts.length > 0) {
      return (
        <SimpleSelect
          value={strVal}
          onChange={(v) => onChange(v || null)}
          options={[
            { value: '', label: '— Select —' },
            ...opts.map((o) => ({ value: o.value, label: choiceLabel(o.text) }))
          ]}
          ariaLabel={field.label ?? field.field}
          className='h-9 rounded-md text-sm'
        />
      )
    }
  }

  // Input mask (#137): options.input_mask (# digit, A letter, * any; other
  // chars are literals shown while typing). The STORED value is clean.
  const mask = maskFor(field)
  // The column's own limit stops the input there (a 10,000-character paste
  // used to fail the whole save with no field named).
  const columnMax = columnMaxLength(field)
  const maxLen = (() => {
    const o = parseJson<{ max_length?: number }>(field.options)
    if (Number.isFinite(Number(o?.max_length))) return Number(o?.max_length)
    const rules = parseJson<Array<{ type?: string; value?: number }>>(field.validation_rules)
    const maxRule = Array.isArray(rules) ? rules.find((r) => r?.type === 'max') : null
    return maxRule && Number.isFinite(Number(maxRule.value)) ? Number(maxRule.value) : columnMax
  })()
  const input = mask ? (
    <Input
      value={applyInputMask(mask, strVal).display}
      onChange={(e) => {
        const { clean } = applyInputMask(mask, e.target.value)
        onChange(clean || null)
      }}
      placeholder={field.placeholder ?? mask ?? undefined}
    />
  ) : (
    <KeptInput
      maxLength={formMaxLength(field)}
      value={strVal}
      commit={(v) => onChange(v || null)}
      placeholder={field.placeholder ?? undefined}
    />
  )
  // Character counter (#183): shows once past 60% of the limit — unless the
  // layout gives this placement its own counter (#2709), drawn under the field.
  if (maxLen != null && maxLen > 0 && !counterOf(field._overrides)) {
    const len = strVal.length
    return (
      <div>
        {input}
        {len >= maxLen * 0.6 && (
          <p
            className={
              len > maxLen
                ? 'mt-0.5 text-right text-[10.5px] tabular-nums text-red-500'
                : 'mt-0.5 text-right text-[10.5px] tabular-nums text-slate-400'
            }
          >
            {len}/{maxLen}
          </p>
        )}
      </div>
    )
  }
  return input
})

/** Tags interface (#92): chips + free-entry input; Enter/comma adds, ✕
 *  removes. Value is a JSON string array (stored in a text column). */
function TagsField({
  field,
  value,
  onChange
}: {
  field: CMSField
  value: unknown
  onChange: (v: unknown) => void
}) {
  const [input, setInput] = useState('')
  const tags: string[] = (() => {
    if (Array.isArray(value)) return value.map(String)
    if (typeof value === 'string' && value.trim().startsWith('[')) {
      try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed) ? parsed.map(String) : []
      } catch {
        return []
      }
    }
    if (typeof value === 'string' && value.trim() !== '') return [value]
    return []
  })()
  const suggestions: string[] = (() => {
    const parsed = parseJson<{ tag_options?: string[] }>(field.options)
    return Array.isArray(parsed?.tag_options) ? parsed.tag_options.map(String) : []
  })()
  const commit = (next: string[]) => onChange(next.length > 0 ? JSON.stringify(next) : null)
  const add = (raw: string) => {
    const t = raw.trim()
    if (!t || tags.includes(t)) return
    commit([...tags, t])
    setInput('')
  }
  return (
    <div className='rounded-md border border-input bg-background px-2 py-1.5'>
      <div className='flex flex-wrap items-center gap-1'>
        {tags.map((t) => (
          <span
            key={t}
            className='inline-flex items-center gap-1 rounded-full bg-nvr-cyan/10 px-2 py-0.5 text-[11.5px] font-medium text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'
          >
            {t}
            <button
              type='button'
              aria-label={`Remove ${t}`}
              onClick={() => commit(tags.filter((x) => x !== t))}
              className='text-slate-400 hover:text-slate-600 dark:hover:text-slate-200'
            >
              ×
            </button>
          </span>
        ))}
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault()
              add(input)
            }
            if (e.key === 'Backspace' && input === '' && tags.length > 0) {
              commit(tags.slice(0, -1))
            }
          }}
          onBlur={() => add(input)}
          placeholder={tags.length === 0 ? 'Type and press Enter…' : ''}
          className='h-6 min-w-[120px] flex-1 bg-transparent text-[13px] outline-none'
        />
      </div>
      {suggestions.length > 0 && (
        <div className='mt-1 flex flex-wrap gap-1 border-t border-slate-100 pt-1 dark:border-border/60'>
          {suggestions
            .filter((sg) => !tags.includes(sg))
            .map((sg) => (
              <button
                key={sg}
                type='button'
                onClick={() => add(sg)}
                className='rounded-full border border-slate-200 px-2 py-0.5 text-[11px] text-slate-500 hover:border-nvr-cyan/50 hover:text-slate-700 dark:border-border dark:text-slate-400'
              >
                + {sg}
              </button>
            ))}
        </div>
      )}
    </div>
  )
}
