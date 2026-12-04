import { beforeEach, describe, expect, it, vi } from 'vitest'

// set_lookup chains (2026-12-03, EFP IR Default Expenditure Type): "the project's
// default, else the project type's", whichever of the two is picked first. The
// primary lookup and each fallback read the trigger's value or the draft's
// `from_field`; nothing found leaves the target as it is.

const state = vi.hoisted(() => ({
  callerReads: [] as Array<{ collection: string; filter: unknown }>,
  hidden: new Set<string>()
}))

vi.mock('../../../services/items.js', () => ({
  getActualColumns: vi.fn(async () => new Set<string>()),
  readOne: vi.fn(async () => null),
  readItems: vi.fn(
    async (_u: unknown, collection: string, q: { filter: Record<string, { _eq: unknown }> }) => {
      state.callerReads.push({ collection, filter: q.filter })
      const id = q.filter.id?._eq
      if (state.hidden.has(`${collection}:${id}`)) return { data: [] }
      const row = TABLES[collection]?.[String(id)]
      return { data: row ? [row] : [] }
    }
  )
}))

import {
  evaluateRuleRows,
  type FieldRuleRow,
  lookupDraftFields,
  type RuleEvalOptions,
  validateDynamicConfig
} from '../../../services/field-rules.js'

const D = 'default_goods_expenditure_type'
const TABLES: Record<string, Record<string, Record<string, unknown>>> = {
  projects: {
    '1': { id: 1, [D]: 10 },
    '2': { id: 2, [D]: null },
    '3': { id: 3, [D]: 30 }
  },
  project_types: {
    '5': { id: 5, [D]: 50 },
    '6': { id: 6, [D]: null }
  }
}

/** A knex stand-in: lookups by id, and an int target column (scalarized). */
function fakeDb(raw: string[] = []) {
  const db: any = (table: string) => {
    const b: any = {}
    let id: unknown
    let col = ''
    b.select = (c: string) => {
      col = c
      return b
    }
    b.limit = () => b
    b.whereIn = () => b
    b.where = (f: unknown, v: unknown) => {
      if (f === 'id') id = v
      return b
    }
    b.first = async () => ({ data_type: 'int' })
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      raw.push(table)
      if (table === 'dead_table')
        return Promise.reject(new Error('Invalid object name')).then(res, rej)
      const row = TABLES[table]?.[String(id)]
      return Promise.resolve(row ? [{ [col]: row[col] }] : []).then(res, rej)
    }
    return b
  }
  return db
}

const projectStep = { collection: 'projects', filter_field: 'id', filter_op: 'eq', select: D }
const typeStep = { collection: 'project_types', filter_field: 'id', filter_op: 'eq', select: D }

function rule(id: number, trigger: string, cfg: Record<string, unknown>): FieldRuleRow {
  return {
    id,
    collection: 'inventory_request',
    trigger_field: trigger,
    trigger_op: 'nnull',
    trigger_value: null,
    target_field: 'expenditure_type',
    target_type: 'set_lookup',
    target_value: null,
    only_when_empty: false,
    dynamic_config: JSON.stringify(cfg),
    sort: 100,
    is_active: true
  }
}

// The EFP config: both triggers compute "project default, else type default".
const BY_PROJECT = rule(33, 'project', {
  ...projectStep,
  fallback: { ...typeStep, from_field: 'project_type' }
})
const BY_TYPE = rule(34, 'project_type', {
  ...projectStep,
  from_field: 'project',
  fallback: typeStep
})
const RULES: Record<string, FieldRuleRow[]> = { project: [BY_PROJECT], project_type: [BY_TYPE] }

const log = { warn: vi.fn() }

/** The form: a pick sets the field, then its rules' answers merge into the draft. */
async function pick(
  draft: Record<string, unknown>,
  field: string,
  value: unknown,
  opts?: RuleEvalOptions
) {
  draft[field] = value
  const updates = await evaluateRuleRows(
    fakeDb(),
    'inventory_request',
    field,
    value,
    draft,
    RULES[field] ?? [],
    log,
    undefined,
    opts
  )
  Object.assign(draft, updates)
  return updates
}

beforeEach(() => {
  state.callerReads = []
  state.hidden = new Set()
  log.warn.mockClear()
})

describe('set_lookup chain — project default, else project type default', () => {
  it('project first, then type: the project default stays', async () => {
    const draft: Record<string, unknown> = {}
    await pick(draft, 'project', 1)
    expect(draft.expenditure_type).toBe(10)
    await pick(draft, 'project_type', 5)
    expect(draft.expenditure_type).toBe(10)
  })

  it('type first, then project: the project default takes over', async () => {
    const draft: Record<string, unknown> = {}
    await pick(draft, 'project_type', 5)
    expect(draft.expenditure_type).toBe(50)
    await pick(draft, 'project', 1)
    expect(draft.expenditure_type).toBe(10)
  })

  it('a project without a default falls back to the type default, in both orders', async () => {
    const a: Record<string, unknown> = {}
    await pick(a, 'project', 2)
    expect(a.expenditure_type).toBeUndefined()
    await pick(a, 'project_type', 5)
    expect(a.expenditure_type).toBe(50)

    const b: Record<string, unknown> = {}
    await pick(b, 'project_type', 5)
    await pick(b, 'project', 2)
    expect(b.expenditure_type).toBe(50)
  })

  it('neither has a default: the target is left as it is (never cleared)', async () => {
    const draft: Record<string, unknown> = { expenditure_type: 99 }
    expect(await pick(draft, 'project', 2)).toEqual({})
    expect(await pick(draft, 'project_type', 6)).toEqual({})
    expect(draft.expenditure_type).toBe(99)
  })

  it('a project changed later re-applies', async () => {
    const draft: Record<string, unknown> = {}
    await pick(draft, 'project_type', 5)
    await pick(draft, 'project', 1)
    expect(draft.expenditure_type).toBe(10)
    await pick(draft, 'project', 3)
    expect(draft.expenditure_type).toBe(30)
    await pick(draft, 'project', 2)
    expect(draft.expenditure_type).toBe(50)
  })

  it('a manual pick stays when an unrelated field changes', async () => {
    const draft: Record<string, unknown> = {}
    await pick(draft, 'project', 1)
    draft.expenditure_type = 77
    expect(await pick(draft, 'notes', 'hello')).toEqual({})
    expect(draft.expenditure_type).toBe(77)
  })

  it('a picked record object counts by its id', async () => {
    const draft: Record<string, unknown> = { project: { id: 2 } }
    await pick(draft, 'project_type', 5)
    expect(draft.expenditure_type).toBe(50)
    const d2: Record<string, unknown> = { project: { id: 1, name: 'P1' } }
    await pick(d2, 'project_type', 5)
    expect(d2.expenditure_type).toBe(10)
  })
})

describe('set_lookup chain — write path', () => {
  it('an update reads a from_field the PATCH did not carry from the stored row', async () => {
    const payload: Record<string, unknown> = {}
    await pick(payload, 'project', 2, { context: { project: 9, project_type: 5 } })
    expect(payload.expenditure_type).toBe(50)
  })

  it('the PATCH value of a from_field beats the stored one, even when it is a clear', async () => {
    const payload: Record<string, unknown> = { project: null }
    await pick(payload, 'project_type', 5, { context: { project: 1 } })
    expect(payload.expenditure_type).toBe(50)
  })

  it('a target the caller sent is kept', async () => {
    const payload: Record<string, unknown> = { expenditure_type: 77 }
    const keep = new Set(['expenditure_type'])
    expect(await pick(payload, 'project', 1, { keep })).toEqual({})
    expect(payload.expenditure_type).toBe(77)
  })

  it('keep does not hold a plain lookup (unchanged behaviour)', async () => {
    const plain = rule(40, 'project', projectStep)
    const out = await evaluateRuleRows(
      fakeDb(),
      'inventory_request',
      'project',
      1,
      { expenditure_type: 77 },
      [plain],
      log,
      undefined,
      { keep: new Set(['expenditure_type']) }
    )
    expect(out).toEqual({ expenditure_type: 10 })
  })
})

describe('set_lookup — plain and edge cases', () => {
  it('a plain lookup that finds no value still clears the target (unchanged)', async () => {
    const plain = rule(40, 'project', projectStep)
    const out = await evaluateRuleRows(
      fakeDb(),
      'inventory_request',
      'project',
      2,
      {},
      [plain],
      log
    )
    expect(out).toEqual({ expenditure_type: null })
  })

  it('skip_empty on a plain lookup leaves the target alone', async () => {
    const plain = rule(40, 'project', { ...projectStep, skip_empty: true })
    const out = await evaluateRuleRows(
      fakeDb(),
      'inventory_request',
      'project',
      2,
      { expenditure_type: 5 },
      [plain],
      log
    )
    expect(out).toEqual({})
  })

  it('skip_empty: false on a chain clears when nothing answers', async () => {
    const r = rule(41, 'project', { ...projectStep, fallback: typeStep, skip_empty: false })
    const out = await evaluateRuleRows(fakeDb(), 'inventory_request', 'project', 2, {}, [r], log)
    // trigger 2 → project 2 (null), fallback on trigger 2 → no project_types row
    expect(out).toEqual({ expenditure_type: null })
  })

  it('a failed step skips the rule (no later step answers for a broken one)', async () => {
    const r = rule(42, 'project', {
      ...projectStep,
      collection: 'dead_table',
      fallback: { ...typeStep, from_field: 'project_type' }
    })
    const out = await evaluateRuleRows(
      fakeDb(),
      'inventory_request',
      'project',
      1,
      { project_type: 5 },
      [r],
      log
    )
    expect(out).toEqual({})
    expect(log.warn).toHaveBeenCalled()
  })

  it('a non-admin caller: every step reads as the caller; a hidden record yields nothing', async () => {
    const raw: string[] = []
    state.hidden.add('projects:1')
    const caller = { user: { id: 'U', role: 'R' } as never, isAdmin: false }
    const out = await evaluateRuleRows(
      fakeDb(raw),
      'inventory_request',
      'project',
      1,
      { project_type: 5 },
      [BY_PROJECT],
      log,
      caller
    )
    expect(out).toEqual({ expenditure_type: 50 })
    expect(state.callerReads.map((r) => r.collection)).toEqual(['projects', 'project_types'])
    expect(raw.filter((t) => t === 'projects' || t === 'project_types')).toEqual([])
  })

  it('lookupDraftFields names every from_field', () => {
    expect(lookupDraftFields(BY_PROJECT.dynamic_config)).toEqual(['project_type'])
    expect(lookupDraftFields(BY_TYPE.dynamic_config)).toEqual(['project'])
    expect(lookupDraftFields(JSON.stringify(projectStep))).toEqual([])
    expect(lookupDraftFields(null)).toEqual([])
  })
})

describe('validateDynamicConfig — fallback / from_field / skip_empty', () => {
  it('accepts the EFP chain shapes (object or list fallback)', () => {
    expect(validateDynamicConfig('set_lookup', BY_PROJECT.dynamic_config)).toBeNull()
    expect(validateDynamicConfig('set_lookup', BY_TYPE.dynamic_config)).toBeNull()
    expect(
      validateDynamicConfig('set_lookup', { ...projectStep, fallback: [typeStep, typeStep] })
    ).toBeNull()
  })

  it('names the offending key', () => {
    expect(validateDynamicConfig('set_lookup', { ...projectStep, from_field: 'a b' })).toMatch(
      /dynamic_config\.from_field/
    )
    expect(
      validateDynamicConfig('set_lookup', {
        ...projectStep,
        fallback: { ...typeStep, select: 'x;drop' }
      })
    ).toMatch(/dynamic_config\.fallback\.select/)
    expect(
      validateDynamicConfig('set_lookup', {
        ...projectStep,
        fallback: [typeStep, { ...typeStep, from_field: '1x' }]
      })
    ).toMatch(/dynamic_config\.fallback\[1\]\.from_field/)
    expect(validateDynamicConfig('set_lookup', { ...projectStep, skip_empty: 'yes' })).toMatch(
      /skip_empty/
    )
    expect(validateDynamicConfig('set_lookup', { ...projectStep, fallback: [] })).toMatch(
      /fallback/
    )
    expect(
      validateDynamicConfig('set_lookup', {
        ...projectStep,
        fallback: [typeStep, typeStep, typeStep, typeStep, typeStep]
      })
    ).toMatch(/1 to 4/)
    expect(
      validateDynamicConfig('set_lookup', {
        ...projectStep,
        fallback: { ...typeStep, fallback: typeStep }
      })
    ).toMatch(/cannot hold/)
    expect(validateDynamicConfig('set_lookup', { ...projectStep, fallback: 'x' })).toMatch(
      /must be an object/
    )
  })
})
