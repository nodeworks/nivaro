import { beforeEach, describe, expect, it, vi } from 'vitest'

// Per table (alias dropped): the rows a read answers. The chain records
// nothing — the gate's questions are which rows exist, not how the SQL reads.
const t = vi.hoisted(() => ({
  tables: {} as Record<string, Array<Record<string, unknown>>>,
  creator: 'U-CREATOR',
  owners: [] as Array<{ id: string }>,
  admin: false,
  held: null as null | { parent: string; id: string },
  hidden: new Set<string>(),
  frozen: new Set<string>(),
  // requirement-writes.ts answer: `${collection}:${id}` → the move's record
  moveTargets: {} as Record<string, { collection: string; item: string }>
}))

vi.mock('../../../db/index.js', () => ({
  db: (table: string) => {
    // whereNull and orderBy are honoured (an open run vs the latest one);
    // the rest answer every row.
    const col = (c: string) => c.split('.').pop() as string
    const nulls: string[] = []
    let order: Array<{ column: string; order?: string }> = []
    const rows = () =>
      (t.tables[table.split(' ')[0]] ?? [])
        .filter((r) => nulls.every((c) => r[col(c)] == null))
        .sort((a, b) => {
          for (const o of order) {
            const x = String(a[col(o.column)] ?? '')
            const y = String(b[col(o.column)] ?? '')
            if (x !== y) return (x < y ? -1 : 1) * (o.order === 'desc' ? -1 : 1)
          }
          return 0
        })
    const chain: Record<string, unknown> = {}
    for (const m of ['where', 'whereIn', 'whereNotNull', 'join', 'select']) chain[m] = () => chain
    chain.whereNull = (c: string) => {
      nulls.push(c)
      return chain
    }
    chain.orderBy = (o: typeof order | string, dir?: string) => {
      order = Array.isArray(o) ? o : [{ column: o, order: dir }]
      return chain
    }
    chain.first = () => Promise.resolve(rows()[0])
    // biome-ignore lint/suspicious/noThenProperty: a knex query builder is a thenable
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(rows()).then(res, rej)
    chain.catch = (fn: (e: unknown) => unknown) => Promise.resolve(rows()).catch(fn)
    return chain
  }
}))
vi.mock('../../../services/record-access.js', () => ({
  recordCreators: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, t.creator])),
  sameUser: (a: unknown, b: unknown) => String(a).toUpperCase() === String(b).toUpperCase(),
  ownsStep: (owners: Array<{ id: string }>, id: string) => owners.some((o) => o.id === id)
}))
vi.mock('../../../services/pipeline-engine.js', () => ({
  resolveStateOwnersBatch: async () => new Map([['x', t.owners]])
}))
vi.mock('../../../services/permissions.js', () => ({ isAdminRole: async () => t.admin }))
vi.mock('../../../services/item-lock-guard.js', () => {
  class RecordLockedError extends Error {
    statusCode = 409
    code = 'RECORD_LOCKED'
  }
  return {
    RecordLockedError,
    editLockRefusal: async (_req: unknown, parent: string, id: string) =>
      t.held && t.held.parent === parent && t.held.id === String(id)
        ? {
            status: 409,
            body: {
              error: 'Andy is editing this record',
              code: 'RECORD_LOCKED',
              locked_by: 'U-ANDY',
              locked_by_name: 'Andy'
            }
          }
        : null
  }
})
vi.mock('../../../services/requirement-writes.js', () => ({
  REQUIREMENTS_FOR_HEADER: 'x-nivaro-requirements-for',
  requirementWriteTarget: vi.fn(async (_req: unknown, c: string, id: string | number) => {
    return t.moveTargets[`${c}:${id}`] ?? null
  })
}))
// a15-6: which moves the record's run offers (manual-transition-gate.ts).
const gate = vi.hoisted(() => ({ allow: new Set<string>() }))
vi.mock('../../../services/manual-transition-gate.js', () => ({
  manualTransitionRefusal: async (o: { transition: { id: string } }) =>
    gate.allow.has(o.transition.id) ? null : { status: 403, body: { error: 'no' } }
}))
vi.mock('../../../services/instance-guard.js', () => ({
  InstanceAccessError: class extends Error {},
  assertInstanceAccess: async () => undefined
}))
vi.mock('../../../services/items.js', () => {
  class ForbiddenError extends Error {}
  class CollectionNotFoundError extends Error {}
  class ItemNotFoundError extends Error {}
  return {
    ForbiddenError,
    CollectionNotFoundError,
    ItemNotFoundError,
    readOne: async (_u: unknown, _c: string, id: string) => (t.hidden.has(id) ? null : { id }),
    canUpdateItem: async (_u: unknown, _c: string, id: string) => !t.frozen.has(String(id))
  }
})

import {
  adminOnlyLockMessage,
  adminOnlyStateOf,
  assertNotEditLocked,
  EditLockedError,
  editLockVerdictFor,
  forgetEditLockPlan,
  lineLockChildrenOf,
  lockHolderVerdict,
  ownRowLinks,
  parseEditLock,
  recordWriteRefusal,
  validateEditLock
} from '../../../services/edit-lock.js'
import { recordRefusal } from '../../../services/erp-record-gate.js'
import { openOnlyLockYields } from '../../../services/open-only-lock.js'
import { parseSummaryModeRules, validateSummaryModeRules } from '../../../services/summary-mode.js'

describe('edit_lock config', () => {
  it('needs at least one state; children are optional', () => {
    expect(parseEditLock({ states: [] })).toBeNull()
    expect(parseEditLock(null)).toBeNull()
    expect(parseEditLock({ states: ['waiting_on_vp_approval'] })).toEqual({
      states: ['waiting_on_vp_approval'],
      children: []
    })
  })

  it('drops junk entries leniently, refuses them strictly', () => {
    const raw = { states: ['ok_state', 'bad state!'], children: ['workflow_line_items', '1bad'] }
    expect(parseEditLock(raw)).toEqual({ states: ['ok_state'], children: ['workflow_line_items'] })
    expect(validateEditLock(raw).error).toMatch(/state keys/)
    expect(validateEditLock({ states: 'x' }).error).toMatch(/list/)
  })

  it('survives a Form UX round trip through summary_mode_rules', () => {
    const body = {
      default: 'summary',
      rules: [{ states: ['started'], mode: 'edit' }],
      edit_lock: { states: ['waiting_on_vp_approval'], children: ['workflow_line_items'] }
    }
    const v = validateSummaryModeRules(body)
    expect(v.value?.edit_lock).toEqual(body.edit_lock)
    expect(parseSummaryModeRules(JSON.stringify(v.value)).edit_lock).toEqual(body.edit_lock)
    // A lock alone is worth storing even with the default opening mode.
    expect(validateSummaryModeRules({ edit_lock: body.edit_lock }).value).not.toBeNull()
    expect(validateSummaryModeRules({ edit_lock: { states: [1] } }).error).toBeTruthy()
    const adminOnly = {
      states: [],
      children: [],
      admin_only: {
        states: ['done'],
        transitions: [],
        open_fields: ['is_on_hold'],
        open_children: []
      }
    }
    expect(validateSummaryModeRules({ edit_lock: adminOnly }).value?.edit_lock).toEqual(adminOnly)
  })

  it('takes an admin-only tier; either tier alone is a lock', () => {
    expect(
      parseEditLock({ states: [], children: ['x'], admin_only: { states: ['done'] } })
    ).toEqual({
      states: [],
      children: ['x'],
      admin_only: { states: ['done'], transitions: [], open_fields: [], open_children: [] }
    })
    expect(parseEditLock({ states: [], admin_only: { states: [] } })).toBeNull()
    expect(validateEditLock({ admin_only: { states: 'x' } }).error).toMatch(/admin_only.states/)
    expect(
      validateEditLock({ admin_only: { states: ['done'], transitions: ['a b'] } }).error
    ).toMatch(/admin_only.transitions/)
    const id = 'BCA96932-0000-4000-8000-000000000001'
    expect(
      validateEditLock({
        admin_only: { states: ['done'], transitions: [id], open_fields: ['is_on_hold'] }
      }).value?.admin_only
    ).toEqual({
      states: ['done'],
      transitions: [id],
      open_fields: ['is_on_hold'],
      open_children: []
    })
  })
})

describe('assertNotEditLocked', () => {
  it('never judges a write that carries no request (engine writes)', async () => {
    await expect(
      assertNotEditLocked({ id: 'u' } as never, 'workflows', { ids: [1] })
    ).resolves.toBeUndefined()
  })
})

// The EFP shape: workflows locked while waiting on Level 1; lines listed;
// zones a M2M junction; notes a plain one-to-many.
const RELATIONS = [
  {
    many_collection: 'workflow_line_items',
    many_field: 'workflow',
    one_collection: 'workflows',
    one_field: 'workflow_lines',
    junction_field: null
  },
  {
    many_collection: 'workflows_divisions',
    many_field: 'workflows_id',
    one_collection: 'workflows',
    one_field: 'divisions',
    junction_field: 'divisions_id'
  },
  {
    many_collection: 'workflows_divisions',
    many_field: 'divisions_id',
    one_collection: 'divisions',
    one_field: null,
    junction_field: 'workflows_id'
  },
  {
    many_collection: 'notes',
    many_field: 'workflow',
    one_collection: 'workflows',
    one_field: 'notes',
    junction_field: null
  },
  {
    many_collection: 'workflow_purchase_orders_junction',
    many_field: 'workflows_id',
    one_collection: 'workflows',
    one_field: 'purchase_orders',
    junction_field: 'purchase_orders_id'
  },
  {
    many_collection: 'order_lines',
    many_field: 'order',
    one_collection: 'orders',
    one_field: 'lines',
    junction_field: null
  }
]

function seed() {
  t.tables = {
    nivaro_collections: [
      {
        collection: 'workflows',
        summary_mode_rules: JSON.stringify({
          edit_lock: { states: ['waiting_l1'], children: ['workflow_line_items'] }
        })
      }
    ],
    nivaro_relations: RELATIONS,
    nivaro_fields: [{ collection: 'orders', field: 'lines' }],
    nivaro_workflow_instances: [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ],
    workflows_divisions: [{ workflows_id: 100 }],
    workflow_line_items: [{ workflow: 100 }],
    notes: [{ workflow: 100 }],
    nivaro_users: [{ id: 'U-RODNEY', role: 'R-CREATOR' }]
  }
  t.creator = 'U-CJ'
  t.owners = [{ id: 'U-BART' }]
  t.admin = false
  t.held = null
  t.hidden = new Set()
  t.frozen = new Set()
  forgetEditLockPlan()
}

const reqAs = (id: string, isAdmin = false) =>
  ({ user: { id, role: 'R' }, isAdmin, authMethod: 'session' }) as never
const userOf = (id: string) => ({ id, role: 'R' }) as never

describe('own rows of a record (army v3 — the lock covers lines, zones, files)', () => {
  it('counts listed children, the parent leg of a junction and inline-grid rows; not notes', () => {
    const locks = new Map([
      ['workflows', { states: ['waiting_l1'], children: ['workflow_line_items'] }]
    ])
    const { childLinks, heldLinks } = ownRowLinks(locks, RELATIONS, new Set(['orders.lines']))
    expect(childLinks.get('workflows_divisions')).toEqual([
      { parent: 'workflows', field: 'workflows_id' }
    ])
    expect(childLinks.get('workflow_line_items')).toEqual([
      { parent: 'workflows', field: 'workflow' }
    ])
    expect(childLinks.has('notes')).toBe(false)
    // the far leg (divisions_id → divisions) is not the division's own row
    expect(heldLinks.get('workflows_divisions')).toEqual([
      { parent: 'workflows', field: 'workflows_id' }
    ])
    // an inline grid rides the person-held lock even without an approval lock
    expect(heldLinks.get('order_lines')).toEqual([{ parent: 'orders', field: 'order' }])
    expect(childLinks.has('order_lines')).toBe(false)
  })
})

describe('approval edit lock on own rows', () => {
  beforeEach(seed)

  it('refuses an unrelated person changing, adding or deleting a junction row of a waiting record', async () => {
    const req = reqAs('U-RODNEY')
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflows_divisions',
        { ids: [5], payload: { divisions_id: 3 } },
        req
      )
    ).rejects.toBeInstanceOf(EditLockedError)
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflows_divisions',
        { payload: { workflows_id: 100, divisions_id: 3 } },
        req
      )
    ).rejects.toThrow(/Level 1 Approval/)
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows_divisions', { ids: [5] }, req)
    ).rejects.toMatchObject({ statusCode: 403, code: 'EDIT_LOCKED' })
  })

  it('lets the creator, a step owner and an admin through; notes stay open to everyone', async () => {
    await expect(
      assertNotEditLocked(userOf('U-CJ'), 'workflows_divisions', { ids: [5] }, reqAs('U-CJ'))
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(userOf('U-BART'), 'workflow_line_items', { ids: [7] }, reqAs('U-BART'))
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(
        userOf('U-ADM'),
        'workflows_divisions',
        { ids: [5] },
        reqAs('U-ADM', true)
      )
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'notes', { ids: [9] }, reqAs('U-RODNEY'))
    ).resolves.toBeUndefined()
  })
})

describe('person-held edit lock on own rows', () => {
  beforeEach(seed)

  it('refuses a line or zone change while someone else holds the record — admins included', async () => {
    t.held = { parent: 'workflows', id: '100' }
    t.tables.nivaro_workflow_instances = []
    for (const col of ['workflow_line_items', 'workflows_divisions']) {
      await expect(
        assertNotEditLocked(userOf('U-ADM'), col, { ids: [7] }, reqAs('U-ADM', true))
      ).rejects.toMatchObject({ statusCode: 409, code: 'RECORD_LOCKED' })
    }
  })

  it('lets the holder (no refusal) and a record nobody holds through', async () => {
    t.tables.nivaro_workflow_instances = []
    await expect(
      assertNotEditLocked(userOf('U-BRYAN'), 'workflow_line_items', { ids: [7] }, reqAs('U-BRYAN'))
    ).resolves.toBeUndefined()
    t.held = { parent: 'workflows', id: '999' }
    await expect(
      assertNotEditLocked(userOf('U-BRYAN'), 'workflow_line_items', { ids: [7] }, reqAs('U-BRYAN'))
    ).resolves.toBeUndefined()
  })
})

describe('lockHolderVerdict (a lock its holder may no longer use is void)', () => {
  beforeEach(seed)

  it('voids an approver who does not own the step; keeps the creator, owners and admins', async () => {
    expect((await lockHolderVerdict('U-RODNEY', 'workflows', '100')).allowed).toBe(false)
    expect((await lockHolderVerdict({ id: 'U-CJ', role: 'R' }, 'workflows', '100')).allowed).toBe(
      true
    )
    expect((await lockHolderVerdict({ id: 'U-BART', role: 'R' }, 'workflows', '100')).allowed).toBe(
      true
    )
    t.admin = true
    expect((await lockHolderVerdict('U-RODNEY', 'workflows', '100')).allowed).toBe(true)
  })

  it('never voids a lock on a collection without an approval lock, or a record not waiting', async () => {
    expect((await lockHolderVerdict('U-RODNEY', 'orders', '1')).allowed).toBe(true)
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's0', key: 'started', label: 'Started' }
    ]
    expect((await lockHolderVerdict('U-RODNEY', 'workflows', '100')).allowed).toBe(true)
  })
})

describe('recordWriteRefusal (one record, the single item-action sequence)', () => {
  beforeEach(seed)

  it('404 hidden, 403 not updatable, 409 held by someone else, 403 approval-locked', async () => {
    t.hidden.add('5')
    expect((await recordWriteRefusal(reqAs('U-RODNEY'), 'orders', '5'))?.status).toBe(404)
    t.frozen.add('6')
    expect((await recordWriteRefusal(reqAs('U-RODNEY'), 'orders', '6'))?.status).toBe(403)
    t.held = { parent: 'orders', id: '7' }
    expect((await recordWriteRefusal(reqAs('U-RODNEY', true), 'orders', '7'))?.status).toBe(409)
    expect(
      await recordWriteRefusal(reqAs('U-RODNEY'), 'orders', '7', { heldLock: false })
    ).toBeNull()
    const locked = await recordWriteRefusal(reqAs('U-RODNEY'), 'workflows', '100')
    expect(locked).toMatchObject({ status: 403, body: { code: 'EDIT_LOCKED' } })
  })

  it('lets a person who may change the record through', async () => {
    expect(await recordWriteRefusal(reqAs('U-RODNEY'), 'orders', '8')).toBeNull()
    expect(await recordWriteRefusal(reqAs('U-CJ'), 'workflows', '100')).toBeNull()
  })
})

// Post-approval: only admins may change the record — the creator and the step
// owners lose their exemption; open fields and open children stay writable.
describe('admin-only tier', () => {
  beforeEach(() => {
    seed()
    t.tables.nivaro_collections = [
      {
        collection: 'workflows',
        summary_mode_rules: JSON.stringify({
          edit_lock: {
            states: ['waiting_l1'],
            children: ['workflow_line_items'],
            admin_only: {
              states: ['waiting_po', 'completed'],
              open_fields: ['is_on_hold', 'is_priority'],
              open_children: ['workflow_purchase_orders_junction']
            }
          }
        })
      }
    ]
    t.tables.nivaro_workflow_instances = [
      { id: 'i2', current_state: 's9', key: 'waiting_po', label: 'Waiting on PO' }
    ]
    t.tables.workflow_purchase_orders_junction = [{ workflows_id: 100 }]
  })

  it('says the creator can still use the actions when a move is on offer (a15-6)', async () => {
    gate.allow = new Set()
    t.tables.nivaro_workflow_instances = [
      { id: 'i2', template: 'T1', current_state: 's9', key: 'waiting_po', label: 'Waiting on PO' }
    ]
    t.tables.nivaro_workflow_transitions = [
      { id: 'tx-push', from_state: 's9', required_roles: null },
      { id: 'tx-cancel', from_state: null, required_roles: null }
    ]
    const none = await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')
    expect(none.message).toBe(adminOnlyLockMessage('Waiting on PO', false))
    expect(none.message).toMatch(/change its fields\. Use Request help to ask for a change\.$/)
    gate.allow = new Set(['tx-push'])
    const some = await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')
    expect(some.allowed).toBe(false)
    expect(some.message).toBe(
      'This record is at Waiting on PO — only administrators can change its fields. You can still use the actions above; use Request help to ask for any other change.'
    )
    expect(some.message).not.toMatch(/Fusion/)
    delete t.tables.nivaro_workflow_transitions
    gate.allow = new Set()
  })

  it('refuses the creator and a step owner, lets an admin through', async () => {
    await expect(
      assertNotEditLocked(
        userOf('U-CJ'),
        'workflows',
        { ids: [100], payload: { project: 5 } },
        reqAs('U-CJ')
      )
    ).rejects.toThrow(
      'This record is at Waiting on PO — only administrators can change its fields. Use Request help to ask for a change.'
    )
    await expect(
      assertNotEditLocked(userOf('U-BART'), 'workflows', { ids: [100] }, reqAs('U-BART'))
    ).rejects.toBeInstanceOf(EditLockedError)
    await expect(
      assertNotEditLocked(
        userOf('U-ADM'),
        'workflows',
        { ids: [100], payload: { project: 5 } },
        reqAs('U-ADM', true)
      )
    ).resolves.toBeUndefined()
  })

  it('locks a completed run in an admin-only state; a completed approval-state run stays open', async () => {
    t.tables.nivaro_workflow_instances = [
      {
        id: 'i3',
        current_state: 's10',
        key: 'completed',
        label: null,
        completed_at: '2026-11-01T00:00:00Z'
      }
    ]
    await expect(
      assertNotEditLocked(userOf('U-CJ'), 'workflows', { ids: [100] }, reqAs('U-CJ'))
    ).rejects.toThrow(/at completed — only administrators can change it/)
    t.tables.nivaro_workflow_instances = [
      {
        id: 'i4',
        current_state: 's1',
        key: 'waiting_l1',
        label: 'Level 1 Approval',
        completed_at: '2026-11-01T00:00:00Z'
      }
    ]
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'))
    ).resolves.toBeUndefined()
  })

  it('keeps the approval tier (creator passes) for a run still waiting in an approval state', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    await expect(
      assertNotEditLocked(userOf('U-CJ'), 'workflows', { ids: [100] }, reqAs('U-CJ'))
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'))
    ).rejects.toThrow(/only the person who created it/)
  })

  it('lets an update of open fields only through; never a delete or another field', async () => {
    const as = (payload?: Record<string, unknown>) =>
      assertNotEditLocked(userOf('U-CJ'), 'workflows', { ids: [100], payload }, reqAs('U-CJ'))
    await expect(as({ is_on_hold: true })).resolves.toBeUndefined()
    await expect(as({ id: 100, is_priority: false, _change_reason: 'x' })).resolves.toBeUndefined()
    await expect(as({ is_on_hold: true, project: 5 })).rejects.toBeInstanceOf(EditLockedError)
    await expect(as({})).rejects.toBeInstanceOf(EditLockedError)
    await expect(as()).rejects.toBeInstanceOf(EditLockedError)
  })

  it('leaves open children and notes open; own rows stay locked', async () => {
    await expect(
      assertNotEditLocked(
        userOf('U-CJ'),
        'workflow_purchase_orders_junction',
        { payload: { workflows_id: 100, purchase_orders_id: 7 } },
        reqAs('U-CJ')
      )
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(
        userOf('U-CJ'),
        'workflow_line_items',
        { ids: [7], payload: { qty: 2 } },
        reqAs('U-CJ')
      )
    ).rejects.toThrow(/only administrators can change it/)
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'notes', { ids: [9] }, reqAs('U-RODNEY'))
    ).resolves.toBeUndefined()
  })

  it('recordWriteRefusal judges the fields a caller says it writes', async () => {
    expect(
      await recordWriteRefusal(reqAs('U-CJ'), 'workflows', 100, { fields: ['is_on_hold'] })
    ).toBeNull()
    expect(await recordWriteRefusal(reqAs('U-CJ'), 'workflows', 100)).toMatchObject({
      status: 403,
      body: { code: 'EDIT_LOCKED' }
    })
    expect(
      await recordWriteRefusal(reqAs('U-CJ'), 'workflows', 100, { fields: ['project'] })
    ).toMatchObject({ status: 403 })
  })

  it('answers the form with the admin-only tier and its open fields', async () => {
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toEqual({
      locked: true,
      allowed: false,
      message:
        'This record is at Waiting on PO — only administrators can change its fields. Use Request help to ask for a change.',
      tier: 'admin_only',
      open_fields: ['is_on_hold', 'is_priority']
    })
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      locked: true,
      allowed: true,
      tier: 'approval'
    })
  })

  it('army 8 b14: a FINISHED run leaves nothing open — no hold on a Completed record', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i3', current_state: 's10', key: 'completed', label: 'Completed', completed_at: 'x' }
    ]
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      locked: true,
      allowed: false,
      tier: 'admin_only',
      open_fields: []
    })
    expect(
      await recordWriteRefusal(reqAs('U-CJ'), 'workflows', 100, { fields: ['is_on_hold'] })
    ).toMatchObject({ status: 403, body: { code: 'EDIT_LOCKED' } })
  })

  it('adminOnlyStateOf names the admin-only state, or null', async () => {
    expect(await adminOnlyStateOf('workflows', '100')).toEqual({
      key: 'waiting_po',
      label: 'Waiting on PO'
    })
    expect(await adminOnlyStateOf('orders', '1')).toBeNull()
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    expect(await adminOnlyStateOf('workflows', '100')).toBeNull()
    t.tables.nivaro_workflow_instances = [
      { id: 'i3', current_state: 's10', key: 'completed', label: null, completed_at: 'x' }
    ]
    expect(await adminOnlyStateOf('workflows', '100')).toEqual({
      key: 'completed',
      label: 'completed'
    })
  })

  it('judges the LATEST run: started_at newest first, then id', async () => {
    // newer open run waiting on approval, older completed admin-only run
    t.tables.nivaro_workflow_instances = [
      {
        id: 'i-old',
        current_state: 's10',
        key: 'completed',
        label: 'Completed',
        started_at: '2026-10-01T00:00:00Z',
        completed_at: '2026-10-05T00:00:00Z'
      },
      {
        id: 'i-new',
        current_state: 's1',
        key: 'waiting_l1',
        label: 'Level 1 Approval',
        started_at: '2026-11-01T00:00:00Z'
      }
    ]
    expect(await editLockVerdictFor(userOf('U-RODNEY'), 'workflows', '100')).toMatchObject({
      allowed: false,
      tier: 'approval'
    })
    expect(await adminOnlyStateOf('workflows', '100')).toBeNull()
    // the reverse: newer admin-only run, older run still open in approval
    t.tables.nivaro_workflow_instances = [
      {
        id: 'i-old',
        current_state: 's1',
        key: 'waiting_l1',
        label: 'Level 1 Approval',
        started_at: '2026-10-01T00:00:00Z'
      },
      {
        id: 'i-new',
        current_state: 's9',
        key: 'waiting_po',
        label: 'Waiting on PO',
        started_at: '2026-11-01T00:00:00Z'
      }
    ]
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      allowed: false,
      tier: 'admin_only'
    })
    // same start: the higher id wins
    t.tables.nivaro_workflow_instances[0].started_at = '2026-11-01T00:00:00Z'
    t.tables.nivaro_workflow_instances[0].id = 'i-z'
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      allowed: true,
      tier: 'approval'
    })
  })

  it("reads the record's run as the app does: branch children never, an open run first", async () => {
    const inst = (id: string, key: string, started: string, extra = {}) => ({
      id,
      collection: 'workflows',
      item: '100',
      template: 'tpl',
      current_state: `s-${key}`,
      key,
      label: key,
      started_at: started,
      completed_at: null,
      ...extra
    })
    // a newer parallel-branch child sitting in an admin-only state is not the record's run
    t.tables.nivaro_workflow_instances = [
      inst('i-parent', 'waiting_l1', '2026-10-01T00:00:00Z'),
      inst('i-branch', 'waiting_po', '2026-11-01T00:00:00Z')
    ]
    t.tables.nivaro_workflow_history = [
      {
        instance: 'i-parent',
        transition: null,
        comment: JSON.stringify({ action: 'split', children: ['i-branch'] })
      },
      {
        instance: 'i-branch',
        transition: null,
        comment: JSON.stringify({ action: 'branch', parent: 'i-parent' })
      }
    ]
    expect(await adminOnlyStateOf('workflows', '100')).toBeNull()
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      allowed: true,
      tier: 'approval'
    })
    // an open run wins over a newer finished one
    t.tables.nivaro_workflow_history = []
    t.tables.nivaro_workflow_instances = [
      inst('i-done', 'completed', '2026-11-01T00:00:00Z', { completed_at: '2026-11-02T00:00:00Z' }),
      inst('i-open', 'waiting_l1', '2026-10-01T00:00:00Z')
    ]
    expect(await adminOnlyStateOf('workflows', '100')).toBeNull()
    // only finished runs: the newest one
    t.tables.nivaro_workflow_instances[1].completed_at = '2026-10-05T00:00:00Z'
    expect(await adminOnlyStateOf('workflows', '100')).toEqual({
      key: 'completed',
      label: 'completed'
    })
  })

  it('item actions and outbound pushes skip the admin-only tier, never the approval tier', async () => {
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'), {
        adminOnlyTier: false
      })
    ).resolves.toBeUndefined()
    expect(
      await recordWriteRefusal(reqAs('U-RODNEY'), 'workflows', 100, {
        heldLock: false,
        adminOnlyTier: false
      })
    ).toBeNull()
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'), {
        adminOnlyTier: false
      })
    ).rejects.toThrow(/only the person who created it/)
    expect(
      await recordWriteRefusal(reqAs('U-RODNEY'), 'workflows', 100, {
        heldLock: false,
        adminOnlyTier: false
      })
    ).toMatchObject({ status: 403, body: { code: 'EDIT_LOCKED' } })
  })

  it('pdf-attach passes the post-approval lock by name; a field edit and the approval tier still refuse', async () => {
    // A Workflow Approver (neither creator nor step owner) on a completed, admin-locked workflow.
    t.tables.nivaro_workflow_instances = [
      {
        id: 'i3',
        current_state: 's10',
        key: 'completed',
        label: 'Completed',
        completed_at: '2026-11-01T00:00:00Z'
      }
    ]
    const attach = () =>
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'), {
        allowWhenLocked: 'pdf-attach'
      })
    await expect(attach()).resolves.toBeUndefined()
    // The same person writing a locked field on the same record is still refused.
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflows',
        { ids: [100], payload: { project: 5 } },
        reqAs('U-RODNEY')
      )
    ).rejects.toThrow(/at Completed — only administrators can change it/)
    // An unknown reason is no exemption (a typo or a request-supplied value never opens it).
    await expect(
      assertNotEditLocked(userOf('U-RODNEY'), 'workflows', { ids: [100] }, reqAs('U-RODNEY'), {
        allowWhenLocked: 'anything' as never
      })
    ).rejects.toBeInstanceOf(EditLockedError)
    // A run still waiting on approval: the approval tier judges the attach as before.
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    await expect(attach()).rejects.toThrow(/only the person who created it/)
  })

  it('an ERP push retry passes the admin-only tier; the approval tier still refuses a non-owner', async () => {
    const retry = () =>
      recordRefusal(reqAs('U-RODNEY'), 'workflows', '100', 'update', { adminOnlyTier: false })
    expect(await retry()).toBeNull()
    // without the opt-out (an event replay) the admin-only tier holds
    expect(await recordRefusal(reqAs('U-RODNEY'), 'workflows', '100', 'update')).toMatchObject({
      code: 403,
      body: { code: 'EDIT_LOCKED' }
    })
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    expect(await retry()).toMatchObject({
      code: 403,
      body: { error: expect.stringMatching(/only the person who created it/), code: 'EDIT_LOCKED' }
    })
  })

  it('keeps a person-held lock usable when open fields remain; voids it when none do', async () => {
    expect(await lockHolderVerdict({ id: 'U-CJ', role: 'R' }, 'workflows', '100')).toMatchObject({
      allowed: true
    })
    t.tables.nivaro_collections = [
      {
        collection: 'workflows',
        summary_mode_rules: JSON.stringify({
          edit_lock: { states: ['waiting_l1'], admin_only: { states: ['waiting_po'] } }
        })
      }
    ]
    forgetEditLockPlan()
    expect(await lockHolderVerdict({ id: 'U-CJ', role: 'R' }, 'workflows', '100')).toMatchObject({
      allowed: false,
      tier: 'admin_only'
    })
    t.admin = true
    expect((await lockHolderVerdict('U-RODNEY', 'workflows', '100')).allowed).toBe(true)
  })
})

// 2026-11-24, Rob: "Internal contact should be able to be edited by any user role in
// any state" — edit_lock.open_fields stay open in BOTH tiers, finished runs included.
describe('always-open fields (edit_lock.open_fields)', () => {
  beforeEach(() => {
    seed()
    t.tables.nivaro_collections = [
      {
        collection: 'workflows',
        summary_mode_rules: JSON.stringify({
          edit_lock: {
            states: ['waiting_l1'],
            children: ['workflow_line_items'],
            open_fields: ['internal_contact'],
            admin_only: {
              states: ['waiting_po', 'completed'],
              open_fields: ['is_on_hold']
            }
          }
        })
      }
    ]
    forgetEditLockPlan()
  })
  const write = (who: string, payload?: Record<string, unknown>) =>
    assertNotEditLocked(userOf(who), 'workflows', { ids: [100], payload }, reqAs(who))

  it('approval tier: anyone writes the open field alone; anything more is still refused', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    expect(await editLockVerdictFor(userOf('U-RODNEY'), 'workflows', '100')).toMatchObject({
      allowed: false,
      tier: 'approval',
      open_fields: ['internal_contact']
    })
    await expect(write('U-RODNEY', { internal_contact: 'U-NEW' })).resolves.toBeUndefined()
    await expect(write('U-RODNEY', { internal_contact: 'U-NEW', project: 5 })).rejects.toThrow(
      /Level 1 Approval/
    )
    await expect(write('U-RODNEY')).rejects.toBeInstanceOf(EditLockedError)
    expect(
      (await lockHolderVerdict({ id: 'U-RODNEY', role: 'R' }, 'workflows', '100')).allowed
    ).toBe(true)
  })

  it("admin-only tier, waiting: the tier's own open fields plus the always-open ones", async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i2', current_state: 's9', key: 'waiting_po', label: 'Waiting on PO' }
    ]
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      tier: 'admin_only',
      open_fields: ['internal_contact', 'is_on_hold']
    })
    await expect(
      write('U-CJ', { internal_contact: 'U-NEW', is_on_hold: true })
    ).resolves.toBeUndefined()
  })

  it('admin-only tier, finished: only the always-open fields stay open', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i3', current_state: 's10', key: 'completed', label: 'Completed', completed_at: 'x' }
    ]
    expect(await editLockVerdictFor(userOf('U-CJ'), 'workflows', '100')).toMatchObject({
      tier: 'admin_only',
      open_fields: ['internal_contact']
    })
    await expect(write('U-CJ', { internal_contact: 'U-NEW' })).resolves.toBeUndefined()
    await expect(write('U-CJ', { is_on_hold: true })).rejects.toBeInstanceOf(EditLockedError)
    expect(
      await recordWriteRefusal(reqAs('U-CJ'), 'workflows', 100, { fields: ['internal_contact'] })
    ).toBeNull()
  })

  it('an open list field written as nested rows or links passes (the items service lifts it out of the payload)', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i3', current_state: 's10', key: 'completed', label: 'Completed', completed_at: 'x' }
    ]
    t.tables.nivaro_collections[0].summary_mode_rules = JSON.stringify({
      edit_lock: {
        states: ['waiting_l1'],
        children: ['workflow_line_items'],
        open_fields: ['internal_contact', 'forecasts'],
        admin_only: { states: ['waiting_po', 'completed'], open_fields: ['is_on_hold'] }
      }
    })
    forgetEditLockPlan()
    const nested = (who: string, aliasFields: string[], payload: Record<string, unknown> = {}) =>
      assertNotEditLocked(
        userOf(who),
        'workflows',
        { ids: [100], payload, aliasFields },
        reqAs(who)
      )
    await expect(nested('U-CJ', ['forecasts'])).resolves.toBeUndefined()
    await expect(
      nested('U-CJ', ['forecasts'], { internal_contact: 'U-NEW' })
    ).resolves.toBeUndefined()
    // a list field not named open still refuses, alone or beside an open one
    await expect(nested('U-CJ', ['divisions'])).rejects.toBeInstanceOf(EditLockedError)
    await expect(nested('U-CJ', ['forecasts', 'divisions'])).rejects.toBeInstanceOf(EditLockedError)
    await expect(nested('U-CJ', ['forecasts'], { project: 5 })).rejects.toBeInstanceOf(
      EditLockedError
    )
  })

  it('a lock held for open fields alone gives way to the creator at an approval step only', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    const held = await lockHolderVerdict({ id: 'U-RODNEY', role: 'R' }, 'workflows', '100')
    expect(held).toMatchObject({ allowed: true, open_only: true, tier: 'approval' })
    expect(await openOnlyLockYields(held, { id: t.creator, role: 'R' }, 'workflows', '100')).toBe(
      true
    )
    expect(await openOnlyLockYields(held, { id: 'U-NOBODY', role: 'R' }, 'workflows', '100')).toBe(
      false
    )
    t.tables.nivaro_workflow_instances = [
      { id: 'i2', current_state: 's9', key: 'waiting_po', label: 'Waiting on PO' }
    ]
    const adminOnly = await lockHolderVerdict({ id: 'U-RODNEY', role: 'R' }, 'workflows', '100')
    expect(adminOnly).toMatchObject({ allowed: true, tier: 'admin_only' })
    expect(
      await openOnlyLockYields(adminOnly, { id: t.creator, role: 'R' }, 'workflows', '100')
    ).toBe(false)
  })

  it('an open field never opens a child row', async () => {
    t.tables.nivaro_workflow_instances = [
      { id: 'i1', current_state: 's1', key: 'waiting_l1', label: 'Level 1 Approval' }
    ]
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflow_line_items',
        { payload: { workflow: 100, internal_contact: 'x' } },
        reqAs('U-RODNEY')
      )
    ).rejects.toBeInstanceOf(EditLockedError)
  })

  it('config: kept by parse and the Form UX round trip; junk refused strictly', () => {
    expect(
      parseEditLock({ states: ['a'], open_fields: ['internal_contact', 'bad name', 3] })
    ).toMatchObject({ open_fields: ['internal_contact'] })
    expect(parseEditLock({ states: ['a'] })).not.toHaveProperty('open_fields')
    expect(validateEditLock({ states: ['a'], open_fields: ['bad name'] }).error).toMatch(
      /open_fields entries must be field names/
    )
    const rules = parseSummaryModeRules(
      JSON.stringify({
        default: 'edit',
        rules: [],
        edit_lock: { states: ['a'], open_fields: ['x'] }
      })
    )
    expect(rules?.edit_lock?.open_fields).toEqual(['x'])
  })
})

// The move's own requirements dialog (requirement-writes.ts): a value the move
// asks for saves for whoever may run it, in either tier; nothing else does.
describe('move-requirement writes', () => {
  const moveReq = (id: string) =>
    ({
      user: { id, role: 'R' },
      isAdmin: false,
      authMethod: 'session',
      headers: { 'x-nivaro-requirements-for': 'T-FUSION' }
    }) as never
  beforeEach(async () => {
    seed()
    t.moveTargets = {}
    const { requirementWriteTarget } = await import('../../../services/requirement-writes.js')
    vi.mocked(requirementWriteTarget).mockClear()
  })
  const adminOnly = () => {
    t.tables.nivaro_collections = [
      {
        collection: 'workflows',
        summary_mode_rules: JSON.stringify({
          edit_lock: {
            states: ['waiting_l1'],
            children: ['workflow_line_items'],
            admin_only: { states: ['waiting_po'] }
          }
        })
      }
    ]
    t.tables.nivaro_workflow_instances = [
      { id: 'i2', current_state: 's9', key: 'waiting_po', label: 'Waiting on PO' }
    ]
    forgetEditLockPlan()
  }

  it("lets a line's requirement value and the record's own through at an admin-only state", async () => {
    adminOnly()
    t.moveTargets = {
      'workflow_line_items:7': { collection: 'workflows', item: '100' },
      'workflows:100': { collection: 'workflows', item: '100' }
    }
    await expect(
      assertNotEditLocked(
        userOf('U-CJ'),
        'workflow_line_items',
        { ids: [7], payload: { req_no: 'R-1' } },
        moveReq('U-CJ')
      )
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(
        userOf('U-CJ'),
        'workflows',
        { ids: [100], payload: { project_id: 'P-9' } },
        moveReq('U-CJ')
      )
    ).resolves.toBeUndefined()
  })

  it('refuses without the header, a delete, a create, and a move of another record', async () => {
    adminOnly()
    t.moveTargets = { 'workflow_line_items:7': { collection: 'workflows', item: '101' } }
    const line = (opts: { ids?: number[]; payload?: Record<string, unknown> }, r: unknown) =>
      assertNotEditLocked(userOf('U-CJ'), 'workflow_line_items', opts, r as never)
    await expect(line({ ids: [7], payload: { req_no: 'R-1' } }, reqAs('U-CJ'))).rejects.toThrow(
      /only administrators can change it/
    )
    await expect(line({ ids: [7], payload: { req_no: 'R-1' } }, moveReq('U-CJ'))).rejects.toThrow(
      /only administrators can change it/
    )
    t.moveTargets['workflow_line_items:7'] = { collection: 'workflows', item: '100' }
    await expect(line({ ids: [7] }, moveReq('U-CJ'))).rejects.toBeInstanceOf(EditLockedError)
    await expect(
      line({ payload: { workflow: 100, req_no: 'R-1' } }, moveReq('U-CJ'))
    ).rejects.toBeInstanceOf(EditLockedError)
  })

  it('passes the approval tier too, for someone who is neither creator nor owner', async () => {
    t.moveTargets = { 'workflow_line_items:7': { collection: 'workflows', item: '100' } }
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflow_line_items',
        { ids: [7], payload: { req_no: 'R-1' } },
        moveReq('U-RODNEY')
      )
    ).resolves.toBeUndefined()
    await expect(
      assertNotEditLocked(
        userOf('U-RODNEY'),
        'workflow_line_items',
        { ids: [7], payload: { req_no: 'R-1' } },
        reqAs('U-RODNEY')
      )
    ).rejects.toThrow(/only the person who created it/)
  })
})

describe('line locks (realtime item 7) — which rows lock on their own', () => {
  it('lines of a parent with line locks are judged by their own lock; others stay with the record', () => {
    const { heldLinks } = ownRowLinks(new Map(), RELATIONS, new Set(['orders.lines']))
    const children = lineLockChildrenOf(heldLinks, new Set(['orders']))
    expect([...children]).toEqual(
      [...heldLinks.entries()]
        .filter(([, ls]) => ls.some((l) => l.parent === 'orders'))
        .map(([c]) => c)
    )
    expect(children.has('order_lines')).toBe(true)
    expect(children.has('workflows_divisions')).toBe(false)
  })
  it('no parent with line locks = nothing changes', () => {
    const { heldLinks } = ownRowLinks(new Map(), RELATIONS, new Set(['orders.lines']))
    expect(lineLockChildrenOf(heldLinks, new Set()).size).toBe(0)
  })
})
