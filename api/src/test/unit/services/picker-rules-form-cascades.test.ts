import { beforeEach, describe, expect, it, vi } from 'vitest'

// The picker-rules write gate with per-form cascade rules (placement
// cascade_filters). Each record is judged by ITS OWN form's list (the /active
// resolution as the caller: the stored record on update, the payload on
// create), else the field's rules — never a union across forms. The PO / PUB
// case: the field needs Project first; only the PUB form offers sub types
// without one. A single write and a bulk "Update field" judge alike.

const RULE = { parent_field: 'project', filter_column: 'project', show_all_if_no_parent: false }
const PUB_RULE = { ...RULE, show_all_if_no_parent: true }
const PO = 5
const PUB = 21

const h = vi.hoisted(() => ({
  /** PUB's own list on its placement of sub_type. */
  pubList: [] as unknown[],
  /** Layout ids whose placement switches enforcement on (none = the field's switch). */
  switchedLayouts: [] as number[],
  /** record id → its form id (null = no form resolves). */
  formOf: new Map<string, number | null>(),
  records: [] as Array<Record<string, unknown>>,
  /** Resolving the STORED record's form throws. */
  storedThrows: false
}))

const fieldRow = () => ({
  collection: 'work',
  field: 'sub_type',
  label: 'Sub type',
  required: false,
  options: h.switchedLayouts.length ? null : '{"enforce_picker_rules":true}',
  dependency_config: JSON.stringify({ cascade_filters: [RULE] })
})
const placementOverrides = (layoutId: number) => {
  const ov: Record<string, unknown> = {}
  if (layoutId === PUB) ov.cascade_filters = h.pubList
  if (h.switchedLayouts.includes(layoutId)) ov.options = { enforce_picker_rules: true }
  return Object.keys(ov).length ? JSON.stringify(ov) : null
}

vi.mock('../../../db/index.js', () => ({
  db: (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of [
      'where',
      'whereRaw',
      'whereNull',
      'whereNotNull',
      'join',
      'whereIn',
      'orderBy'
    ])
      b[m] = () => b
    b.columnInfo = async () => ({ id: {}, project: {}, zone: {} })
    b.select = async () => {
      if (table === 'nivaro_fields') return [fieldRow()]
      if (table === 'nivaro_relations')
        return [{ many_field: 'sub_type', one_collection: 'sub_types' }]
      if (table === 'work') return h.records
      if (table.startsWith('nivaro_layout_field_assignments'))
        return h.switchedLayouts.map((id) => ({
          collection: 'work',
          field: 'sub_type',
          overrides: placementOverrides(id)
        }))
      return []
    }
    b.first = async () => {
      if (table === 'nivaro_relations') return { one_collection: 'sub_types' }
      if (table === 'nivaro_fields') return fieldRow()
      if (table === 'nivaro_collections') return { picker_filter: null }
      // The option query: sub type 7 belongs to no project.
      if (table === 'sub_types') return b.filter ? undefined : { id: 7 }
      return undefined
    }
    return b
  }
}))
vi.mock('../../../services/items.js', () => ({
  applyFilterToQuery: async (q: Record<string, unknown>, filter: unknown) => {
    q.filter = filter
  }
}))
vi.mock('../../../services/form-field-gate.js', () => ({
  readableIds: async (_u: unknown, _c: string, ids: Array<string | number>) =>
    new Set(ids.map((i) => String(i))),
  resolveFormsForRecords: async (_c: string, ids: Array<string | number>) => {
    if (h.storedThrows) throw new Error('layout read failed')
    return new Map(
      ids.map((i) => {
        const f = h.formOf.get(String(i))
        return [String(i), f == null ? null : { id: f }]
      })
    )
  },
  resolveFormForRow: async (_c: string, row: Record<string, unknown>) =>
    row.kind === 'pub' ? { id: PUB } : row.kind === 'po' ? { id: PO } : null,
  loadFormShape: async (form: { id: number }) => ({
    placements: [{ field: 'sub_type', overrides: placementOverrides(form.id) }]
  })
}))
vi.mock('../../../services/layout-cascades.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/layout-cascades.js')>()),
  fieldsWithFormCascades: async () => new Set(h.pubList ? ['sub_type'] : []),
  layoutCascadeOverrides: async () => ({
    reachable: 2,
    byField: new Map([['sub_type', [{ layoutId: PUB, layoutName: 'PUB', rules: h.pubList }]]])
  })
}))

const { enforcePickerRules, clearPickerRuleCache } = await import(
  '../../../services/picker-rules.js'
)
const { bulkRuleRefusals } = await import('../../../services/bulk-field-rules.js')

const caller = { user: { id: 'u1', role: 'R1' } as never, isAdmin: false }
// The row as it would be stored: the record's own kind (which picks its form) under the payload.
const kindOf = (id: number) => {
  const f = h.formOf.get(String(id))
  return f === PO ? 'po' : f === PUB ? 'pub' : undefined
}
const update = (id: number, row: Record<string, unknown> = {}) =>
  enforcePickerRules({
    collection: 'work',
    row: { sub_type: 7, kind: kindOf(id), ...row },
    callerFields: new Set(['sub_type']),
    id,
    ...caller
  })
const create = (row: Record<string, unknown>) =>
  enforcePickerRules({
    collection: 'work',
    row: { sub_type: 7, ...row },
    callerFields: new Set(['sub_type']),
    ...caller
  })

beforeEach(() => {
  clearPickerRuleCache()
  h.pubList = [PUB_RULE]
  h.switchedLayouts = []
  h.formOf = new Map([
    ['1', PO],
    ['2', PUB]
  ])
  h.records = []
  h.storedThrows = false
})

describe('enforcePickerRules judges each record by its own form', () => {
  it('a PO record with a sub type and no project is still refused while PUB shows all', async () => {
    await expect(update(1)).rejects.toMatchObject({ code: 'PICKER_RULE_VIOLATED', rule: 'cascade' })
  })

  it('a PUB record with a sub type and no project is accepted', async () => {
    await expect(update(2)).resolves.toBeUndefined()
  })

  it('on create the form resolves from the payload', async () => {
    await expect(create({ kind: 'pub' })).resolves.toBeUndefined()
    await expect(create({ kind: 'po' })).rejects.toMatchObject({ rule: 'cascade' })
  })

  it('one form’s empty list never disables the check for another form’s records', async () => {
    h.pubList = []
    await expect(update(2)).resolves.toBeUndefined()
    await expect(update(1)).rejects.toMatchObject({ rule: 'cascade' })
  })

  it('no form resolves: the field’s rules, not any form’s', async () => {
    h.formOf.set('3', null)
    await expect(update(3)).rejects.toMatchObject({ rule: 'cascade' })
    await expect(create({})).rejects.toMatchObject({ rule: 'cascade' })
  })

  it('a PATCH that moves a PO record to the PUB form must pass both forms’ lists', async () => {
    // Flips the record condition (kind → pub) and sets a sub type PO would not offer.
    await expect(update(1, { kind: 'pub' })).rejects.toMatchObject({ rule: 'cascade' })
    // And the other way: a PUB record moving to PO is judged by PO's (the field's) rules too.
    await expect(update(2, { kind: 'po' })).rejects.toMatchObject({ rule: 'cascade' })
  })

  it('a form that cannot be resolved never loosens the check (field’s rules apply too)', async () => {
    h.storedThrows = true
    await expect(update(2)).rejects.toMatchObject({ rule: 'cascade' })
  })

  it('a switch on the PO placement does not refuse PUB saves (each judged by its own list)', async () => {
    h.switchedLayouts = [PO]
    await expect(update(2)).resolves.toBeUndefined()
    await expect(update(1)).rejects.toMatchObject({ rule: 'cascade' })
  })
})

describe('a single write and bulk "Update field" agree', () => {
  it('both judge each record with its own form’s list', async () => {
    // Both records carry project P1; PUB narrows by zone (empty: offers all).
    h.pubList = [{ parent_field: 'zone', filter_column: 'zone', show_all_if_no_parent: true }]
    h.records = [
      { id: 1, project: 'P1', zone: null },
      { id: 2, project: 'P1', zone: null }
    ]
    const single: string[] = []
    for (const id of [1, 2])
      single.push(
        await update(id, { project: 'P1', zone: null }).then(
          () => 'ok',
          () => 'refused'
        )
      )
    const bulk = await bulkRuleRefusals({
      collection: 'work',
      ids: [1, 2],
      data: { sub_type: 7 },
      user: caller.user,
      isAdmin: false
    })
    expect(single).toEqual(['refused', 'ok'])
    expect([...bulk.keys()]).toEqual(['1'])
  })
})
