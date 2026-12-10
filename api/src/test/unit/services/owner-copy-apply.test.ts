import { beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryKnex } from '../../fixtures/memory-knex.js'

// applyOwnerCopy: the template row is locked before the matrix is re-read and its
// hash compared, and every group id written is the one the group row stores (plans
// carry upper-cased ids; MySQL/MariaDB/SQLite keep the case a row was written with).

const live = vi.hoisted(() => ({
  snapshot: { dimensions: [], groups: [], members: [], teams: [] } as Record<string, unknown>,
  order: [] as string[]
}))
vi.mock('../../../services/owner-matrix-versions.js', () => ({
  readOwnerMatrix: vi.fn(async () => {
    live.order.push('read')
    return live.snapshot
  }),
  snapshotHash: (json: string) => `hash:${json}`
}))
vi.mock('../../../db/index.js', () => ({ db: {} }))

import type { CopyItem, CopyPlan } from '../../../services/owner-copy-plan.js'
import { applyOwnerCopy, OwnerCopyStaleError } from '../../../services/owner-copy-project-db.js'

const HASH = () => `hash:${JSON.stringify(live.snapshot)}`
const STORED = 'aaaaaaaa-0000-4000-8000-000000000001'

function tables() {
  return {
    nivaro_workflow_templates: [{ id: 't' }],
    nivaro_users: [{ id: 'u1' }, { id: 'u3' }],
    nivaro_pipeline_owner_groups: [
      { id: STORED, template: 't', state: 's1', filters: '[]', priority: 4, max_wip: null }
    ],
    nivaro_pipeline_owner_group_users: [{ group: STORED, user: 'u1' }],
    nivaro_pipeline_owner_group_teams: [] as Array<Record<string, unknown>>
  }
}

type Client = 'mssql' | 'pg' | 'sqlite3'
function knexFor(t: ReturnType<typeof tables>, client: Client) {
  const base = memoryKnex(t)
  const k = ((table: string) => {
    const b = base(table) as unknown as Record<string, unknown>
    b.forUpdate = () => {
      live.order.push(`forUpdate:${table}`)
      return b
    }
    return b
  }) as unknown as Record<string, unknown>
  k.client = { config: { client } }
  k.raw = (sql: string, binds?: unknown[]) => {
    live.order.push(`raw:${sql}`)
    return { sql, binds }
  }
  k.transaction = async (fn: (trx: unknown) => Promise<void>) => fn(k)
  return k
}

const links = (rows: Array<Record<string, unknown>>) => rows.map(({ id: _id, ...rest }) => rest)

function item(over: Partial<CopyItem>): CopyItem {
  return {
    action: 'replace',
    state: 'S1',
    row_value: 'East',
    source_group_id: 'SRC1',
    target_group_id: STORED.toUpperCase(),
    target_groups: 1,
    filters: [],
    name: null,
    sort: 0,
    priority: 4,
    users: ['U3'],
    teams: [5],
    current_users: ['U1'],
    current_teams: [],
    current_priority: 4,
    ...over
  }
}

function plan(items: CopyItem[]): CopyPlan {
  return {
    items,
    duplicates: [],
    counts: { create: 0, replace: 0, skip: 0, same: 0, multiple: 0, source_groups: items.length }
  }
}

beforeEach(() => {
  live.snapshot = { dimensions: [], groups: [], members: [], teams: [] }
  live.order = []
})

describe('applyOwnerCopy', () => {
  it('replace writes people and teams under the group id as stored (lower-case), keeps its priority', async () => {
    const t = tables()
    const r = await applyOwnerCopy(
      't',
      HASH(),
      plan([item({})]),
      new Map([['S1', 's1']]),
      knexFor(t, 'sqlite3') as never
    )
    expect(r.replaced).toEqual([{ source: 'SRC1', id: STORED }])
    expect(links(t.nivaro_pipeline_owner_group_users)).toEqual([{ group: STORED, user: 'u3' }])
    expect(links(t.nivaro_pipeline_owner_group_teams)).toEqual([{ group: STORED, team_id: 5 }])
    expect(t.nivaro_pipeline_owner_groups[0].priority).toBe(4)
    expect(r).toMatchObject({ groups_replaced: 1, people_added: 1, people_removed: 1 })
  })

  it('create writes the raw state id and stored person ids', async () => {
    const t = tables()
    const r = await applyOwnerCopy(
      't',
      HASH(),
      plan([item({ action: 'create', target_group_id: null, users: ['U1'], teams: [] })]),
      new Map([['S1', 's1']]),
      knexFor(t, 'sqlite3') as never
    )
    const id = r.inserted[0].id
    expect(t.nivaro_pipeline_owner_groups.find((g) => g.id === id)?.state).toBe('s1')
    expect(links(t.nivaro_pipeline_owner_group_users)).toContainEqual({ group: id, user: 'u1' })
  })

  it('SQL Server: locks the template row WITH (UPDLOCK, HOLDLOCK) before re-reading the matrix', async () => {
    await applyOwnerCopy('t', HASH(), plan([]), new Map(), knexFor(tables(), 'mssql') as never)
    expect(live.order[0]).toMatch(/nivaro_workflow_templates WITH \(UPDLOCK, HOLDLOCK\)/)
    expect(live.order[1]).toBe('read')
  })

  it('Postgres / MySQL: FOR UPDATE on the template row before re-reading the matrix', async () => {
    await applyOwnerCopy('t', HASH(), plan([]), new Map(), knexFor(tables(), 'pg') as never)
    expect(live.order.slice(0, 2)).toEqual(['forUpdate:nivaro_workflow_templates', 'read'])
  })

  it('SQLite: no row lock (one writer at a time)', async () => {
    await applyOwnerCopy('t', HASH(), plan([]), new Map(), knexFor(tables(), 'sqlite3') as never)
    expect(live.order).toEqual(['read'])
  })

  it('stale after the lock: throws and writes nothing', async () => {
    const t = tables()
    const before = JSON.stringify(t)
    await expect(
      applyOwnerCopy('t', 'other', plan([item({})]), new Map(), knexFor(t, 'pg') as never)
    ).rejects.toBeInstanceOf(OwnerCopyStaleError)
    expect(live.order).toEqual(['forUpdate:nivaro_workflow_templates', 'read'])
    expect(JSON.stringify(t)).toBe(before)
  })
})
