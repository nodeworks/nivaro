import type { FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Special permissions, records + workflow group (Task 16): each key opens exactly its one
// ability for a holder, a non-holder is answered exactly as before, nobody is made admin.

const h = vi.hoisted(() => ({
  holds: new Set<string>(),
  fields: new Map<string, string[]>(),
  relations: [] as Array<{ many_collection: string; many_field: string; one_collection: string }>,
  bindings: [] as Array<{ template: string; collection: string }>,
  instances: [] as Array<{ template: string; collection: string; current_state: string }>,
  bulkRow: undefined as Record<string, unknown> | undefined
}))

vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && h.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  can: vi.fn(async () => true),
  getAllowedFields: vi.fn(async (_u: unknown, _a: string, c: string) => h.fields.get(c) ?? [])
}))
vi.mock('../../../db/index.js', () => ({
  db: vi.fn((table: string) => {
    const filters: Array<Record<string, unknown>> = []
    const rows = (): Array<Record<string, unknown>> => {
      const all =
        table === 'nivaro_relations'
          ? h.relations
          : table === 'nivaro_workflow_bindings'
            ? h.bindings
            : table === 'nivaro_workflow_instances'
              ? h.instances
              : table === 'nivaro_bulk_actions'
                ? h.bulkRow
                  ? [h.bulkRow]
                  : []
                : []
      return (all as Array<Record<string, unknown>>).filter((r) =>
        filters.every((f) => Object.entries(f).every(([k, v]) => r[k] === undefined || r[k] === v))
      )
    }
    const qb = {
      where(f: Record<string, unknown>) {
        filters.push(f)
        return qb
      },
      async select() {
        return rows()
      },
      async distinct() {
        return rows()
      },
      async first() {
        return rows()[0]
      }
    }
    return qb
  })
}))

import { previewUndo, type UndoDeps, UndoError } from '../../../services/activity-undo.js'
import { mayUndoOthers, realUndoDeps } from '../../../services/activity-undo-deps.js'
import { builtinAllowed, holdsBulkDelete } from '../../../services/bulk-actions.js'
import { PERMISSIONS } from '../../../services/core-permissions/records-workflow.js'
import { ownerImpactFilterRefusal } from '../../../services/owner-impact-access.js'

const req = (over: Record<string, unknown>) => over as unknown as FastifyRequest

beforeEach(() => {
  h.holds.clear()
  h.fields.clear()
  h.relations = []
  h.bindings = []
  h.instances = []
  h.bulkRow = undefined
})

describe('the records + workflow catalog', () => {
  const byKey = new Map(PERMISSIONS.map((p) => [p.key, p]))

  it('registers only abilities that exist', () => {
    expect(byKey.size).toBe(13)
    // Not built (nothing to switch) / already opened by core.people.set_ooo_others / dropped this
    // release (the owner matrix stays administrators').
    for (const k of [
      'core.records.reopen',
      'core.workflow.change_pipeline',
      'core.workflow.delegate_others',
      'core.pipelines.edit_owner_matrix'
    ])
      expect(byKey.has(k)).toBe(false)
  })

  it('marks the sensitive ones and seeds only the abilities everyone had', () => {
    expect(
      PERMISSIONS.filter((p) => p.sensitive)
        .map((p) => p.key)
        .sort()
    ).toEqual([
      'core.activity.undo_others',
      'core.fields.edit_admin_only',
      'core.records.purge',
      'core.records.reassign_owners',
      'core.workflow.approve_on_behalf',
      'core.workflow.force_move'
    ])
    expect(
      PERMISSIONS.filter((p) => p.defaultRoles === '*')
        .map((p) => p.key)
        .sort()
    ).toEqual(['core.records.bulk_delete', 'core.records.merge'])
  })
})

describe('core.activity.undo_others', () => {
  const row = { id: 9, action: 'update', user: 'someone-else', collection: 'orders', item: '1' }
  const deps = (mayOthers: boolean): UndoDeps =>
    ({
      isAdmin: false,
      mayUndoOthers: mayOthers,
      userId: 'p',
      loadActivity: async () => ({ ...row, timestamp: new Date() }),
      groupSiblings: async (r: unknown) => [r],
      revision: async () => null,
      fieldMeta: async () => ({ audit: new Set(), readonly: new Set() }),
      readCurrent: async () => null,
      canUpdate: async () => false
    }) as unknown as UndoDeps

  it("refuses someone else's change to a non-holder, as before", async () => {
    await expect(previewUndo(deps(false), 9)).rejects.toBeInstanceOf(UndoError)
  })

  it('lets a holder past the who-made-it check (the undo is still judged as them)', async () => {
    const out = await previewUndo(deps(true), 9).catch((e) => e)
    expect(out instanceof UndoError && out.statusCode === 403).toBe(false)
  })

  const deleteDeps = (o: {
    user: string
    others: boolean
    mayRestore?: boolean
    isAdmin?: boolean
  }): UndoDeps =>
    ({
      isAdmin: o.isAdmin ?? false,
      mayUndoOthers: o.others,
      userId: 'p',
      loadActivity: async () => ({
        id: 11,
        action: 'delete',
        user: o.user,
        collection: 'orders',
        item: '7',
        timestamp: new Date()
      }),
      undoneIn: async () => new Map(),
      trashFor: async () => ({ id: 99 }),
      canCreate: async () => true,
      recordExists: async () => false,
      ...(o.mayRestore === undefined ? {} : { mayRestoreOthers: async () => o.mayRestore })
    }) as unknown as UndoDeps

  it("an undo_others holder cannot bring back someone else's deleted record outside the trash ruling", async () => {
    const plan = await previewUndo(
      deleteDeps({ user: 'other', others: true, mayRestore: false }),
      11
    )
    expect(plan.reversible).toBe(false)
    expect(plan.records[0]?.status).toBe('refused')
  })

  it('brings it back where the trash ruling opens it (core.records.restore, nothing narrows)', async () => {
    const plan = await previewUndo(
      deleteDeps({ user: 'other', others: true, mayRestore: true }),
      11
    )
    expect(plan.reversible).toBe(true)
  })

  it('their own delete undoes as before, whatever the ruling', async () => {
    const plan = await previewUndo(deleteDeps({ user: 'P', others: false, mayRestore: false }), 11)
    expect(plan.reversible).toBe(true)
  })

  it("any administrator (restricted too) may undo someone else's delete, as on 0.3.230", async () => {
    // No trash ruling asked for an admin: restricted or not, holding keys or not.
    const deps = realUndoDeps(req({ isAdmin: true, user: { id: 'a', role: 'r' } }), null)
    expect(await deps.mayRestoreOthers?.('orders')).toBe(true)
    // A non-admin non-holder: closed, as before.
    const plain = realUndoDeps(req({ isAdmin: false, user: { id: 'p', role: 'r' } }), null)
    expect(await plain.mayRestoreOthers?.('orders')).toBe(false)
  })

  it('reads the holding for the caller only, admins always', async () => {
    expect(await mayUndoOthers(req({ isAdmin: true, user: { id: 'a' } }))).toBe(true)
    expect(await mayUndoOthers(req({ isAdmin: false, user: { id: 'p' } }))).toBe(false)
    h.holds.add('p:core.activity.undo_others')
    expect(await mayUndoOthers(req({ isAdmin: false, user: { id: 'p' } }))).toBe(true)
    expect(await mayUndoOthers(req({ isAdmin: false, user: { id: 'q' } }))).toBe(false)
  })
})

describe('core.records.bulk_delete (every role on day one)', () => {
  const person = req({ isAdmin: false, user: { id: 'p', role: 'r1' } })

  it('refuses bulk Delete once the permission is taken away', async () => {
    expect(await builtinAllowed('orders', 'delete', person)).toBe(false)
  })

  it('leaves Delete to the list rule for a holder, and other built-ins untouched', async () => {
    h.holds.add('p:core.records.bulk_delete')
    const holderVerdict = await builtinAllowed('orders', 'delete', person)
    h.holds.clear()
    // update-field does not read the permission at all.
    const updateVerdict = await builtinAllowed('orders', 'update-field', person)
    h.holds.add('p:core.records.bulk_delete')
    expect(await builtinAllowed('orders', 'update-field', person)).toBe(updateVerdict)
    // Delete's default rule is "everyone": the holder gets it, exactly as before.
    expect(holderVerdict).toBe(true)
    // An admin never needs the key.
    h.holds.clear()
    expect(
      await builtinAllowed('orders', 'delete', req({ isAdmin: true, user: { id: 'a' } }))
    ).toBe(true)
  })
})

describe('holdsBulkDelete (REST bulk delete and GraphQL delete_<c>_items ask it)', () => {
  it('admins always, holders yes, a person it was taken from no', async () => {
    expect(await holdsBulkDelete(req({ isAdmin: true, user: { id: 'a' } }))).toBe(true)
    expect(await holdsBulkDelete(req({ isAdmin: false, user: { id: 'p' } }))).toBe(false)
    h.holds.add('p:core.records.bulk_delete')
    expect(await holdsBulkDelete(req({ isAdmin: false, user: { id: 'p' } }))).toBe(true)
  })
})

describe('core.pipelines.edit_owner_matrix — owner impact preview filters', () => {
  const user = { id: 'p', role: 'r1' } as never
  const filters = (field: string) => [{ field, operator: 'eq', value: 'x' }]

  beforeEach(() => {
    h.bindings = [{ template: 't1', collection: 'orders' }]
    h.fields.set('orders', ['id', 'status', 'zone'])
    h.fields.set('zones', ['id', 'name'])
    h.relations = [{ many_collection: 'orders', many_field: 'zone', one_collection: 'zones' }]
  })

  it('allows filters on fields the holder may read, hop by hop', async () => {
    expect(await ownerImpactFilterRefusal(user, 't1', filters('status'))).toBe(null)
    expect(await ownerImpactFilterRefusal(user, 't1', filters('zone.name'))).toBe(null)
    expect(await ownerImpactFilterRefusal(user, 't1', [])).toBe(null)
  })

  it('judges the lists its instances live in too, not only the bound ones', async () => {
    h.instances = [{ template: 't1', collection: 'legacy_orders', current_state: 's1' }]
    // `status` is readable on orders but not on legacy_orders (nothing readable there).
    expect(await ownerImpactFilterRefusal(user, 't1', filters('status'), 's1')).toMatch(
      /cannot filter/
    )
    // Another step's instances do not count for this step's preview.
    expect(await ownerImpactFilterRefusal(user, 't1', filters('status'), 's2')).toBe(null)
  })

  it('refuses when there is no list to judge (fails closed)', async () => {
    h.bindings = []
    expect(await ownerImpactFilterRefusal(user, 't1', filters('status'))).toMatch(/no list/)
    expect(await ownerImpactFilterRefusal(user, 't1', [])).toMatch(/no list/)
  })

  it('refuses a filter on a field they may not read, here or across a relation', async () => {
    expect(await ownerImpactFilterRefusal(user, 't1', filters('salary'))).toMatch(/cannot filter/)
    expect(await ownerImpactFilterRefusal(user, 't1', filters('zone.secret'))).toMatch(
      /cannot filter/
    )
  })
})
