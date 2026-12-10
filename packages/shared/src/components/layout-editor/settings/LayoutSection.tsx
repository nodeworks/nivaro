import { useRef, useState } from 'react'
import { entryConfigOf, sanitizeEntryConfig } from '../../../lib/entry-config'
import { FIRST_TAB_LABEL_MAX, firstTabOf, firstTabPatch } from '../../../lib/layout-resolve'
import { inputCls, PickList, quietText, Segmented, Setting, Toggle } from './controls'
import { changeLabel, type SectionProps, toggleLabel } from './section-props'
import { fieldOptions, numericFieldNames, useFieldSources } from './settings-api'
import { ToggleSetting } from './ToggleSetting'

export function LayoutSection(props: SectionProps) {
  const { layout } = props
  const tabMode = layout.tab_mode === 'steps' ? 'steps' : 'tabs'
  return (
    <>
      <Setting
        k='layout.tab_mode'
        control={
          <Segmented<'tabs' | 'steps'>
            ariaLabel='Loose tabs show as'
            value={tabMode}
            options={[
              { value: 'tabs', label: 'Tabs' },
              { value: 'steps', label: 'Steps' }
            ]}
            onChange={(v) => props.set({ tab_mode: v }, changeLabel('layout.tab_mode'))}
          />
        }
      />
      {tabMode === 'tabs' && <FirstTabSettings {...props} />}
      <ToggleSetting k='layout.validate_before_next' props={props} />
      <ToggleSetting k='layout.accordion_mode' props={props} />
      <DensitySetting {...props} />
      <RowOrderSetting {...props} />
    </>
  )
}

/**
 * Tab mode's first tab (conditions.first_tab): its name and whether it keeps the
 * section cards and panels. The name is sent as it is typed (the draft coalesces
 * it) and on blur / Enter; Escape puts the name from before the edit back.
 */
function FirstTabSettings(props: SectionProps) {
  const conditions = props.layout.conditions
  const current = firstTabOf(conditions)
  const [buffer, setBuffer] = useState<string | null>(null)
  const bufferRef = useRef<string | null>(null)
  const startRef = useRef<string | null>(null)
  const edit = (next: string | null) => {
    bufferRef.current = next
    setBuffer(next)
  }
  const sendName = (name: string) =>
    props.setText(
      firstTabPatch(conditions, { ...current, label: name }),
      changeLabel('layout.first_tab_label')
    )
  const looseTabList = props.bundle.groups
    .filter((g) => g.type === 'tab' && !g.parent_key)
    .sort((a, b) => a.sort - b.sort)
  const looseTabs = looseTabList.length > 0
  const noTabsNote = looseTabs
    ? undefined
    : 'Takes effect once the form has a tab outside a tab container.'
  return (
    <>
      <Setting k='layout.first_tab_label' htmlFor='setting-first_tab_label' note={noTabsNote}>
        <input
          id='setting-first_tab_label'
          value={buffer ?? current.label ?? ''}
          placeholder='General'
          maxLength={FIRST_TAB_LABEL_MAX}
          onChange={(e) => {
            if (startRef.current === null) startRef.current = current.label ?? ''
            edit(e.target.value)
            sendName(e.target.value)
          }}
          onBlur={() => {
            edit(null)
            startRef.current = null
            props.flush()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            else if (e.key === 'Escape') {
              const start = startRef.current
              if (start !== null && bufferRef.current !== start) sendName(start)
              edit(null)
              e.currentTarget.blur()
            }
          }}
          className={inputCls}
        />
      </Setting>
      <Setting
        k='layout.first_tab_sections'
        note={noTabsNote}
        control={
          <Toggle
            label='Keep sections on the first tab'
            checked={current.sections}
            onChange={(on) =>
              props.set(
                firstTabPatch(conditions, { ...current, sections: on }),
                toggleLabel('layout.first_tab_sections', on)
              )
            }
          />
        }
      />
      <Setting
        k='layout.first_tab_after'
        note={noTabsNote}
        control={
          <PickList
            ariaLabel='First tab goes after'
            value={current.after ?? null}
            placeholder='Leads the strip'
            clearLabel='Leads the strip'
            options={looseTabList.map((g) => ({ value: g.key, label: g.label || g.key }))}
            onChange={(after) =>
              props.set(
                firstTabPatch(conditions, { ...current, after }),
                changeLabel('layout.first_tab_after')
              )
            }
          />
        }
      />
    </>
  )
}

/** #3182 — how tightly the record form is spaced for the people filling it in (entry_config.density). */
function DensitySetting(props: SectionProps) {
  const config = entryConfigOf(props.layout)
  const density = config.density === 'compact' ? 'compact' : 'comfortable'
  return (
    <Setting
      k='layout.density'
      control={
        <Segmented<'comfortable' | 'compact'>
          ariaLabel='Density'
          value={density}
          options={[
            { value: 'comfortable', label: 'Comfortable' },
            { value: 'compact', label: 'Compact' }
          ]}
          onChange={(v) =>
            props.set(
              {
                entry_config: sanitizeEntryConfig({
                  ...config,
                  density: v === 'compact' ? 'compact' : undefined
                })
              },
              v === 'compact' ? 'Make the form compact' : 'Make the form comfortable'
            )
          }
        />
      }
    />
  )
}

function RowOrderSetting(props: SectionProps) {
  const { fields, columns, relations } = useFieldSources(props.collection)
  const numeric = numericFieldNames(props.collection, fields, columns, relations)
  const current = props.layout.row_order_field ? String(props.layout.row_order_field) : null
  const options = fieldOptions(fields, numeric)
  return (
    <Setting
      k='layout.row_order_field'
      control={
        <Toggle
          label='Let people reorder rows'
          checked={!!current}
          disabled={!current && numeric.length === 0}
          onChange={(on) =>
            props.set(
              { row_order_field: on ? (options[0]?.value ?? null) : null },
              toggleLabel('layout.row_order_field', on)
            )
          }
        />
      }
    >
      {current ? (
        <div className='flex items-center gap-2'>
          <span className={quietText}>Order is saved in</span>
          <PickList
            ariaLabel='Order field'
            value={current}
            options={options}
            onChange={(v) =>
              v && props.set({ row_order_field: v }, 'Change the field rows are ordered by')
            }
          />
        </div>
      ) : numeric.length === 0 ? (
        <p className={quietText}>This collection has no number field to keep the order in.</p>
      ) : null}
    </Setting>
  )
}
