import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useNivaroClient } from '../../../context'
import { get } from '../../../lib/commands'
import { cn, titleCase } from '../../../lib/utils'
import { FieldSourceBody } from '../../ConfigReadBack'
import { fieldSourcesFor } from '../../item-edit/field-sources'
import { FieldRuleWriter } from '../ai-rules/FieldRuleWriter'
import { RuleWriter } from '../ai-rules/RuleWriter'
import { ValidationSuggest } from '../ai-rules/ValidationSuggest'
import { FieldDefaultValueControl } from '../editors/field-default-value'
import { PipelineStateConditionRow, RoleConditionRow } from '../editors/lock-conditions'
import { useLayoutEditorHost } from '../host'
import { tintCard } from '../panel-style'
import {
  ConfirmChangeSetting,
  FileChipToggles,
  HideWhenEmptyToggle,
  PersonalDefaultInlineToggle,
  PersonalDefaultToggle,
  RecommendedToggle,
  RepeatLastToggle,
  SummaryToggleSetting
} from './BehaviourSettings'
import { useFieldCtx } from './field-context'
import { AddButton, Choice, Section, Segmented, Setting, TextInput, Toggle } from './kit'
import {
  asObject,
  defaultValuesOf,
  type LockCondition,
  layoutGrids,
  lockConditionsColumn,
  lockConditionsOf,
  withDefaultValue
} from './model'

const ALIAS_IFACES = new Set([
  'inline-table',
  'inline-grid',
  'list-o2m',
  'list-m2m',
  'list-o2m-tree-view',
  'm2m',
  'o2m',
  'relation-path'
])

type ChildField = { field: string; label?: string | null; type?: string; hidden?: boolean }

/** GET /field-config/:collection (rows of that collection's fields). */
export function useFieldRows(collection: string | null | undefined, layoutId?: number | null) {
  const client = useNivaroClient()
  return useQuery<ChildField[]>({
    queryKey: ['layout-editor', 'field-rows', collection, layoutId ?? null],
    queryFn: () =>
      client
        .request<{ data: ChildField[] }>(
          get(`/field-config/${collection}`, layoutId ? { layout_id: layoutId } : undefined)
        )
        .then((r) => (Array.isArray(r.data) ? r.data : [])),
    enabled: !!collection,
    staleTime: 60_000
  })
}

export function RulesTab() {
  const ctx = useFieldCtx()
  const { info, ov, opts, env, row } = ctx
  const name = info.label
  const layout = env.bundle.layout
  const special = row.field.startsWith('__') || info.isPath

  // Lock conditions (assignment column)
  const locks = lockConditionsOf(row)
  const setLocks = (next: LockCondition[], label: string) =>
    ctx.setPlacement({ lock_conditions: lockConditionsColumn(next) }, label)
  const setLock = (i: number, patch: Partial<LockCondition>, label: string) =>
    setLocks(
      locks.map((c, j) => (j === i ? { ...c, ...patch } : c)),
      label
    )

  // Apply to lines
  const grids = layoutGrids(env.bundle, ctx.globals, ctx.relations)
  const atlQualifies =
    !special &&
    info.relKind !== 'M2M' &&
    info.relKind !== 'O2M' &&
    !ALIAS_IFACES.has(info.iface ?? '') &&
    grids.length > 0
  const atl = asObject(ov.apply_to_lines) as { grid?: string; target?: string; label?: string }
  const atlGrid = grids.find((g) => g.field === atl.grid) ?? null
  const { data: atlChildFields = [] } = useFieldRows(atlQualifies ? atlGrid?.childCollection : null)
  const atlTargets = atlChildFields.filter(
    (f) =>
      f.field !== 'id' &&
      !f.field.startsWith('__') &&
      !f.field.includes('.') &&
      !['alias', 'o2m', 'm2m'].includes(f.type ?? '')
  )
  const setAtl = (next: { grid?: string; target?: string; label?: string } | null, label: string) =>
    ctx.setOverride('apply_to_lines', next ?? undefined, label)

  // Checks (#2680): stored scalar values only — not lists, relations or computed values.
  const isAdmin = useLayoutEditorHost().isAdmin
  const checksQualify =
    isAdmin &&
    !special &&
    !info.relKind &&
    !ALIAS_IFACES.has(info.iface ?? '') &&
    info.type !== 'alias' &&
    info.computedType !== 'virtual'

  // #10: where a calculated / copied value comes from, in words.
  const source = special
    ? null
    : (fieldSourcesFor(ctx.globals, ctx.relations, env.collection)[row.field] ?? null)

  const defaults = defaultValuesOf(layout)
  const maxValues = typeof opts.max_values === 'number' ? opts.max_values : null

  return (
    <div className='space-y-5'>
      {source && (
        <div
          data-setting='field.source'
          className='rounded-md border border-slate-200 bg-slate-50 p-2.5 dark:border-border dark:bg-muted/40'
        >
          <p className='mb-1 text-[11px] font-medium uppercase tracking-wide text-slate-400'>
            Where the value comes from
          </p>
          <FieldSourceBody source={source} />
        </div>
      )}
      <Toggle
        k='field.required'
        label='Required'
        effect='The form will not save without a value.'
        checked={ov.required === true}
        onChange={(v) =>
          ctx.setOverride(
            'required',
            v ? true : undefined,
            v ? `Make ${name} required` : `Make ${name} optional`
          )
        }
      />
      <RecommendedToggle />
      <Toggle
        k='field.readonly'
        label='Read-only'
        effect='Shown but not editable on this form.'
        checked={ov.readonly === true}
        onChange={(v) =>
          ctx.setOverride(
            'readonly',
            v ? true : undefined,
            v ? `Make ${name} read-only` : `Make ${name} editable`
          )
        }
      />
      <HideWhenEmptyToggle />
      <PersonalDefaultToggle />
      <PersonalDefaultInlineToggle />
      <ConfirmChangeSetting />
      <RepeatLastToggle />
      <FileChipToggles />
      <SummaryToggleSetting />
      {(info.computedType === 'rollup' || info.computedType === 'write') && (
        <Toggle
          k='field.editable_computed'
          label='Allow manual entry'
          effect='Lets people type over the calculated value here; the next recalculation still overwrites it.'
          checked={ov.editable_computed === true}
          onChange={(v) =>
            ctx.setOverride(
              'editable_computed',
              v ? true : undefined,
              v ? `Allow typing into ${name}` : `Keep ${name} calculated only`
            )
          }
        />
      )}

      <Setting
        k='field.lock_conditions'
        label='Read-only when'
        effect='Locks the field while any of these holds. No conditions: always editable.'
      >
        <div className='space-y-2'>
          {locks.map((c, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: conditions are positional
              key={i}
              className={cn(tintCard, 'space-y-3 p-3')}
            >
              <div className='flex items-center gap-1.5'>
                <div className='flex-1' data-setting='field.lock_conditions.type'>
                  <Segmented
                    value={c.type}
                    options={[
                      { value: 'pipeline_state', label: 'Pipeline state' },
                      { value: 'role', label: 'Role' }
                    ]}
                    onChange={(t) =>
                      setLocks(
                        locks.map((x, j) =>
                          j === i
                            ? t === 'role'
                              ? { type: 'role', role_ids: [] }
                              : { type: 'pipeline_state', state_keys: [] }
                            : x
                        ),
                        `Change a lock condition of ${name}`
                      )
                    }
                  />
                </div>
                <button
                  type='button'
                  aria-label='Remove condition'
                  onClick={() =>
                    setLocks(
                      locks.filter((_, j) => j !== i),
                      `Remove a lock condition from ${name}`
                    )
                  }
                  data-tip='Remove condition'
                  className='inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-slate-500 transition-colors hover:bg-slate-100 hover:text-red-600 dark:hover:bg-muted dark:hover:text-red-400'
                >
                  <X className='h-3.5 w-3.5' />
                </button>
              </div>
              {c.type === 'role' ? (
                <div data-setting='field.lock_conditions.role_ids'>
                  <RoleConditionRow
                    roleIds={c.role_ids ?? []}
                    onRoleIdsChange={(ids) =>
                      setLock(i, { role_ids: ids }, `Change the roles that lock ${name}`)
                    }
                  />
                </div>
              ) : (
                <PipelineStateConditionRow
                  collection={env.collection}
                  pipelineId={c.pipeline_id}
                  stateKeys={c.state_keys ?? []}
                  onPipelineChange={(id) =>
                    setLock(
                      i,
                      { pipeline_id: id, state_keys: [] },
                      `Change the pipeline that locks ${name}`
                    )
                  }
                  onStateKeysChange={(keys) =>
                    setLock(i, { state_keys: keys }, `Change the states that lock ${name}`)
                  }
                />
              )}
              <div data-setting='field.lock_conditions.reason'>
                <TextInput
                  value={c.reason ?? ''}
                  placeholder='Why it is locked (optional, shown on the form)'
                  ariaLabel='Why it is locked'
                  onChange={(v) =>
                    setLock(i, { reason: v || undefined }, `Change why ${name} is locked`)
                  }
                />
              </div>
            </div>
          ))}
          <div className='flex flex-wrap items-center gap-1.5'>
            <AddButton
              onClick={() =>
                setLocks(
                  [...locks, { type: 'pipeline_state', state_keys: [] }],
                  `Add a lock condition to ${name}`
                )
              }
            >
              + Add condition
            </AddButton>
            {!special && (
              <RuleWriter
                layoutId={Number(layout.id)}
                target={{ kind: 'lock', field: row.field }}
                bundle={env.bundle}
                apply={(ops, o) => env.apply(ops, o)}
                disabled={ctx.readOnly}
              />
            )}
          </div>
        </div>
      </Setting>

      {!special && info.relKind !== 'O2M' && (
        <Setting
          k='field.default_value'
          label='Default for new records'
          effect='Filled in when someone creates a record on this form.'
        >
          <div onBlurCapture={() => env.flush()}>
            <FieldDefaultValueControl
              value={defaults[row.field]}
              onChange={(v, typing) =>
                env.apply(
                  [
                    {
                      op: 'layout_update',
                      patch: { default_values: withDefaultValue(layout, row.field, v) }
                    }
                  ],
                  { label: `Change the default of ${name}`, text: typing }
                )
              }
              isM2O={info.relKind === 'M2O'}
              isM2M={info.relKind === 'M2M'}
              relatedCollection={info.relatedCollection}
              settings={{ options: ctx.globalOptions, interface: info.iface }}
              abstractType={info.type}
            />
          </div>
          <div className='pt-1'>
            <FieldRuleWriter
              layoutId={Number(layout.id)}
              field={row.field}
              disabled={ctx.readOnly}
            />
          </div>
        </Setting>
      )}

      {checksQualify && (
        <Setting
          k='field.validation_rules'
          label='Checks'
          scope='field'
          effect='Learned from the values stored today, each with how many existing values it would refuse.'
        >
          <ValidationSuggest
            layoutId={Number(layout.id)}
            field={row.field}
            disabled={ctx.readOnly}
            onApply={(rules, current, label) =>
              ctx.proposeGlobal('field.validation_rules', rules.length, label, (d) => {
                const stored = d.columns.validation_rules
                const base = Array.isArray(stored) ? (stored as typeof current) : current
                const same = (a: (typeof current)[number], b: (typeof current)[number]) =>
                  a.type === b.type && String(a.value ?? '') === String(b.value ?? '')
                const added = rules.filter((r) => !base.some((b) => same(b, r)))
                return { ...d, columns: { ...d.columns, validation_rules: [...base, ...added] } }
              })
            }
          />
        </Setting>
      )}

      {info.relKind === 'M2M' && (
        <Section title='How many'>
          <Setting
            k='field.max_values'
            label='Most values'
            effect='Empty: no limit. 1 makes it a single pick.'
          >
            <TextInput
              type='number'
              ariaLabel='Most values'
              value={maxValues == null ? '' : String(maxValues)}
              placeholder='No limit'
              onChange={(v) => {
                const n = v === '' ? undefined : Math.max(1, Math.round(Number(v)))
                if (n !== undefined && Number.isNaN(n)) return
                ctx.setOption('max_values', n, `Limit how many ${name} can be picked`, true)
              }}
            />
          </Setting>
          {maxValues != null && (
            <Toggle
              k='field.max_values_enforce_on_write'
              label='Refuse more on the server too'
              effect='Imports, the API and other forms cannot store more than the limit.'
              enforced
              checked={opts.enforce_on_write === true}
              onChange={(v) =>
                ctx.setOption(
                  'enforce_on_write',
                  v ? true : undefined,
                  v
                    ? `Enforce the limit of ${name} on the server`
                    : `Stop enforcing the limit of ${name}`
                )
              }
            />
          )}
        </Section>
      )}

      {atlQualifies && (
        <Section title='Apply to lines'>
          <p className='text-[12px] leading-snug text-slate-500 dark:text-muted-foreground'>
            A button beside the field copies its value into one column of every line of a grid.
          </p>
          <Setting
            k='field.apply_to_lines.grid'
            label='Grid'
            effect='The grid whose lines get the value.'
          >
            <Choice
              ariaLabel='Grid'
              value={atl.grid ?? ''}
              options={[
                { value: '', label: 'Off' },
                ...grids.map((g) => ({ value: g.field, label: g.label }))
              ]}
              onChange={(v) =>
                setAtl(
                  v ? { grid: v, target: '', ...(atl.label ? { label: atl.label } : {}) } : null,
                  v ? `Copy ${name} into lines` : `Stop copying ${name} into lines`
                )
              }
            />
          </Setting>
          <Setting
            k='field.apply_to_lines.target'
            label='Column'
            effect='The column of each line that receives the value.'
          >
            <Choice
              ariaLabel='Column'
              disabled={!atl.grid}
              value={atl.target ?? ''}
              options={[
                { value: '', label: atl.grid ? 'Pick a column…' : 'Pick a grid first' },
                ...atlTargets.map((f) => ({ value: f.field, label: f.label || titleCase(f.field) }))
              ]}
              onChange={(v) => setAtl({ ...atl, target: v }, `Copy ${name} into a column`)}
            />
          </Setting>
          <Setting
            k='field.apply_to_lines.label'
            label='Button label'
            effect='The words on the button.'
          >
            <TextInput
              ariaLabel='Button label'
              disabled={!atl.grid}
              value={atl.label ?? ''}
              placeholder='Apply to lines'
              onChange={(v) => {
                const { label: _old, ...rest } = atl
                ctx.setOverride(
                  'apply_to_lines',
                  v ? { ...rest, label: v } : rest,
                  `Rename the apply-to-lines button of ${name}`,
                  true
                )
              }}
            />
          </Setting>
        </Section>
      )}

      {env.layoutType === 'addendum' && (
        <Toggle
          k='field.prefill_from_parent'
          label='Prefill from the record'
          effect="A new addendum starts with the record's current value."
          checked={ov.prefill_from_parent !== false}
          onChange={(v) =>
            ctx.setOverride(
              'prefill_from_parent',
              v ? undefined : false,
              v ? `Prefill ${name} from the record` : `Start ${name} empty on addendums`
            )
          }
        />
      )}
      {env.layoutType === 'addendum' && (
        <Toggle
          k='field.require_change'
          label='Must change'
          effect='An addendum is created only when it changes this field — for a line table, when it adds, changes or removes a line.'
          checked={ov.require_change === true}
          onChange={(v) =>
            ctx.setOverride(
              'require_change',
              v ? true : undefined,
              v ? `Require addendums to change ${name}` : `Let addendums leave ${name} as it is`
            )
          }
        />
      )}
    </div>
  )
}
