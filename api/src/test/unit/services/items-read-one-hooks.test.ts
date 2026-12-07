import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Review of the readOne after-read hook (bidx-d round 2): the caller's answer is masked by an
// extension's read hook, an internal read is not. (Harness: items-read-paths.test.ts.)
// Army 6 (2026-11-06):
// N2  — `GET /items/workflows/372962?fields=id,project.division.short_name` answered 500 with
//       "Invalid column name 'division'": a deep fields path whose middle segment is not a
//       relation reached SQL as a column.
// M16 — a paged list read without `sort` compiled ORDER BY (SELECT NULL): pages overlapped
//       (613 duplicates and 613 missing rows over inventory_item_transactions project 7618).
// M3  — a row created without `changed` got the column's GETDATE default (Eastern written as
//       UTC), 5 h behind `created`.

const rec = vi.hoisted(() => ({ sql: [] as string[] }))

vi.mock('../../../hooks/registry.js', async (orig) => {
  const real = await orig<typeof import('../../../hooks/registry.js')>()
  return real
})
vi.mock('../../../db/index.js', async (orig) => {
  const { default: knexFactory } = await import('knex')
  const k = knexFactory({ client: 'mssql' })
  const cols = (table: unknown) =>
    (
      ({
        workflows: ['id', 'workflow_id', 'project', 'name'],
        projects: ['id', 'name', 'region'],
        regions: ['id', 'name'],
        inventory_item_transactions: ['id', 'project', 'amount'],
        legacy_view: ['code', 'amount']
      }) as Record<string, string[]>
    )[String(table)] ?? []
  ;(k.client as unknown as { runner: unknown }).runner = (builder: {
    toSQL(): { sql: string; bindings: unknown[] } | Array<{ sql: string }>
  }) => ({
    run: async () => {
      const compiled = builder.toSQL()
      const { sql, bindings } = (Array.isArray(compiled) ? compiled[0] : compiled) as {
        sql: string
        bindings: unknown[]
      }
      rec.sql.push(sql)
      if (/information_schema\.columns/i.test(sql))
        return cols(bindings[0]).map((c) => ({ COLUMN_NAME: c, column_name: c, DATA_TYPE: 'int' }))
      if (/count\(\*\)/i.test(sql)) return [{ count: 0 }]
      if (/from \[workflows\]/i.test(sql)) {
        // Record 2 stands for a tree collection's row: inherited fields come back whatever the
        // projection (applyInheritedFields). Record 1 answers what was selected.
        const idOnly = /^select (?:top \(\?\) )?\[id\] from/i.test(sql)
        const row =
          bindings.includes(2) || !idOnly
            ? { id: bindings.includes(2) ? 2 : 1, name: 'real' }
            : { id: 1 }
        return (builder as unknown as { _method?: string })._method === 'first' ? row : [row]
      }
      return []
    }
  })
  return { ...(await orig<object>()), db: k, dbRead: k }
})

const RELS = vi.hoisted(() => [
  {
    many_collection: 'workflows',
    many_field: 'project',
    one_collection: 'projects',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'projects',
    many_field: 'region',
    one_collection: 'regions',
    one_field: null,
    junction_field: null
  }
])
const FIELDS = vi.hoisted(() => ({
  rows: [] as Array<{ field: string; special?: string[] | null }>
}))
vi.mock('../../../services/collections.js', async (orig) => ({
  ...(await orig<object>()),
  getCollection: vi.fn(async (c: string) => ({ collection: c })),
  getFields: vi.fn(async () => FIELDS.rows),
  getRelations: vi.fn(async () => RELS)
}))
vi.mock('../../../services/physical-tables.js', async (orig) => ({
  ...(await orig<object>()),
  tableIsMissing: vi.fn(async () => false),
  liveRelations: vi.fn(async (r: unknown) => r)
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  isAdminRole: vi.fn(async () => true),
  can: vi.fn(async () => true),
  getAllowedFields: vi.fn(async () => null),
  getRowFilter: vi.fn(async () => null)
}))
vi.mock('../../../services/user-scopes.js', async (orig) => ({
  ...(await orig<object>()),
  getUserScopeEnforcement: vi.fn(async () => ({ filters: [], deny: false }))
}))

import { hooks } from '../../../hooks/registry.js'
import { answerCopy, readItems, readOne } from '../../../services/items.js'

const ADMIN = { id: 'U-1', role: 'ADMIN' } as never

beforeEach(() => {
  rec.sql = []
  FIELDS.rows = [{ field: 'id' }, { field: 'name' }]
})

hooks.after('workflows', 'read', (ctx) => {
  for (const r of ((ctx.result as { data?: unknown[] })?.data ?? []) as Array<
    Record<string, unknown>
  >)
    if (r && 'name' in r) {
      r.name = null
      r.$masked = ['name']
    }
})

describe('readOne and after-read hooks (masked unless internal)', () => {
  it('a read is masked by default: a route answer, a share link, a tool', async () => {
    const row = await readOne(ADMIN, 'workflows', 1, undefined, ['id', 'name'])
    expect(row).toMatchObject({ id: 1, name: null })
  })

  it("the items service's own read-back (internal) keeps the stored value", async () => {
    const row = await readOne(ADMIN, 'workflows', 1, undefined, ['id', 'name'], undefined, {
      internal: true
    })
    expect(row).toMatchObject({ id: 1, name: 'real' })
  })

  it('$masked goes only to a read that keeps it (copy / undo paths); answers never carry it', async () => {
    const answer = await readOne(ADMIN, 'workflows', 1, undefined, ['id', 'name'])
    expect(answer).not.toHaveProperty('$masked')
    const kept = await readOne(ADMIN, 'workflows', 1, undefined, ['id', 'name'], undefined, {
      keepMasked: true
    })
    expect(kept).toMatchObject({ name: null, $masked: ['name'] })
    const copy = await answerCopy(ADMIN, 'workflows', { id: 1, name: 'real' }, 1)
    expect(copy).not.toHaveProperty('$masked')
  })

  it('an existence check (fields exactly id) runs no read hook (R2-I4)', async () => {
    const seen: string[] = []
    hooks.after('workflows', 'read', (ctx) => {
      seen.push(String((ctx as { one?: boolean }).one))
    })
    await readOne(ADMIN, 'workflows', 1, undefined, ['id'])
    expect(seen).toEqual([])
    await readOne(ADMIN, 'workflows', 1, undefined, ['id', 'name'])
    expect(seen).toEqual(['true'])
  })

  it('an id-only request whose answer carries more (tree inheritance) runs the hook (R3-M1)', async () => {
    const seen: unknown[] = []
    hooks.after('workflows', 'read', (ctx) => {
      const rows = (ctx as { result?: { data?: Array<Record<string, unknown>> } }).result?.data
      seen.push(rows?.[0]?.id)
      for (const r of rows ?? []) r.name = null
    })
    const row = await readOne(ADMIN, 'workflows', 2, undefined, ['id'])
    expect(seen).toEqual([2])
    expect(row).toMatchObject({ id: 2, name: null })
  })

  it('a query neither structuredClone nor JSON can copy is refused, never hooked empty (round 5)', async () => {
    const query = { filter: { id: { _eq: 1 } }, odd: () => 1, big: 1n } as never
    await expect(readItems(ADMIN, 'workflows', query)).rejects.toMatchObject({
      statusCode: 400,
      code: 'QUERY_NOT_CHECKABLE'
    })
  })

  it('answerCopy masks a copy and leaves the original as stored', async () => {
    const stored = { id: 1, name: 'real', when: new Date('2027-01-01T00:00:00Z') }
    const copy = await answerCopy(ADMIN, 'workflows', stored, 1)
    expect(copy).toMatchObject({ id: 1, name: null })
    expect(stored.name).toBe('real')
    expect((copy as { when: Date }).when).toEqual(stored.when)
  })

  it('share links read without internal (masked by default)', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'routes', 'share-links.ts'),
      'utf8'
    )
    expect(src).toMatch(/readOne\(/)
    expect(src).not.toMatch(/internal: true/)
  })
})
