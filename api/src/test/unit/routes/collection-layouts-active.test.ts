import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Same route-harness idiom as review-list-render.test.ts: mock auth so routes
// don't need real sessions.
vi.mock('../../../middleware/authenticate.js', () => {
  const m = {
    authenticate: vi.fn(
      async (req: { user?: { id: string; role?: string }; isAdmin?: boolean }) => {
        req.user = { id: 'test-user', role: 'user' }
        req.isAdmin = false
      }
    ),
    requireAdmin: vi.fn(async (req: { user?: { id: string }; isAdmin?: boolean }) => {
      req.user = { id: 'test-admin' }
      req.isAdmin = true
    })
  } as Record<string, unknown>
  // Special permissions: a non-holder is refused as by requireAdmin.
  return { ...m, requireAdminOrPermission: () => m.requireAdmin ?? (async () => {}) }
})

vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))

// PATCH writes inside db.transaction(); the transaction hands back the same mock.
vi.mock('../../../db/index.js', () => {
  const d = vi.fn()
  return {
    db: Object.assign(d, { transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(d)) })
  }
})

import { db } from '../../../db/index.js'
import { authenticate } from '../../../middleware/authenticate.js'
import {
  collectionLayoutsRoutes,
  matchesRecordConditions
} from '../../../routes/collection-layouts.js'

function buildApp() {
  const app = Fastify({ logger: false })
  app.register(collectionLayoutsRoutes, { prefix: '/collection-layouts' })
  return app
}

afterEach(() => vi.clearAllMocks())

// ─── matchesRecordConditions (pure helper) ─────────────────────────────────

describe('matchesRecordConditions', () => {
  it('matches eq via String coercion (number stored, string on record and vice versa)', () => {
    expect(
      matchesRecordConditions([{ field: 'workflow_type', op: 'eq', value: 2 }], {
        workflow_type: '2'
      })
    ).toBe(true)
    expect(
      matchesRecordConditions([{ field: 'workflow_type', op: 'eq', value: '2' }], {
        workflow_type: 2
      })
    ).toBe(true)
    expect(
      matchesRecordConditions([{ field: 'workflow_type', op: 'eq', value: 2 }], {
        workflow_type: 1
      })
    ).toBe(false)
  })

  it('matches neq as the inverse of eq', () => {
    expect(
      matchesRecordConditions([{ field: 'workflow_type', op: 'neq', value: 2 }], {
        workflow_type: 1
      })
    ).toBe(true)
    expect(
      matchesRecordConditions([{ field: 'workflow_type', op: 'neq', value: 2 }], {
        workflow_type: 2
      })
    ).toBe(false)
  })

  it('matches nnull on raw != null, regardless of value', () => {
    expect(matchesRecordConditions([{ field: 'region', op: 'nnull' }], { region: 'west' })).toBe(
      true
    )
    expect(matchesRecordConditions([{ field: 'region', op: 'nnull' }], { region: null })).toBe(
      false
    )
    expect(matchesRecordConditions([{ field: 'region', op: 'nnull' }], {})).toBe(false)
  })

  it('requires EVERY rule to match', () => {
    const rules = [
      { field: 'workflow_type', op: 'eq' as const, value: 2 },
      { field: 'region', op: 'eq' as const, value: 'west' }
    ]
    expect(matchesRecordConditions(rules, { workflow_type: 2, region: 'west' })).toBe(true)
    expect(matchesRecordConditions(rules, { workflow_type: 2, region: 'east' })).toBe(false)
  })
})

// ─── GET /collection-layouts/active — selection precedence ────────────────

/** The ORDER BY each candidate read asked for (fetchLayoutsForCollection). */
const candidateOrders: string[] = []

function makeActiveDbMock(opts: {
  slugRow?: Record<string, unknown>
  layouts: Record<string, unknown>[]
  records?: Record<string, Record<string, unknown>>
  groups?: unknown[]
  assignments?: unknown[]
  registered?: boolean // is `collection` present in nivaro_collections? defaults true
}) {
  const registered = opts.registered ?? true
  const capturedSelects: unknown[][] = []
  const fn = vi.fn((table: string) => {
    if (table === 'nivaro_collection_layouts') {
      return {
        where: vi.fn((cond: Record<string, unknown> | ((b: unknown) => unknown)) => {
          if (typeof cond === 'object' && cond !== null && 'slug' in cond) {
            return { first: vi.fn(() => Promise.resolve(opts.slugRow)) }
          }
          // The route narrows to record-form layouts with a second, callback
          // form of .where() before ordering, so this stage must be chainable.
          const stage: Record<string, unknown> = {
            orderByRaw: vi.fn((order: string) => {
              candidateOrders.push(order)
              return Promise.resolve(opts.layouts)
            })
          }
          stage.where = vi.fn(() => stage)
          return stage
        })
      }
    }
    if (table === 'nivaro_collections') {
      return {
        where: vi.fn(() => ({
          first: vi.fn(() => Promise.resolve(registered ? { collection: 'workflows' } : undefined))
        }))
      }
    }
    if (table === 'nivaro_field_groups') {
      return { where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve(opts.groups ?? [])) })) }
    }
    if (table === 'nivaro_layout_field_assignments') {
      return {
        where: vi.fn(() => ({
          select: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve(opts.assignments ?? [])) }))
        }))
      }
    }
    // Dynamic item-record lookup, e.g. table === 'workflows'. The route
    // restricts the select to record_conditions-referenced fields + id.
    return {
      where: vi.fn((cond: Record<string, unknown>) => ({
        select: vi.fn((cols: unknown[]) => {
          capturedSelects.push(cols)
          return { first: vi.fn(() => Promise.resolve(opts.records?.[String(cond.id)])) }
        })
      }))
    }
  })
  return Object.assign(fn, { capturedSelects })
}

async function getActive(query: Record<string, string>) {
  const app = buildApp()
  await app.ready()
  const qs = new URLSearchParams(query).toString()
  return app.inject({ method: 'GET', url: `/collection-layouts/active?${qs}` })
}

describe('GET /collection-layouts/active — record-condition precedence', () => {
  it('record-condition layout beats both role-condition and default when it matches', async () => {
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const roleLayout = {
      id: 1,
      is_active: 0,
      sort: 1,
      conditions: JSON.stringify({ role_ids: ['user'] }),
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 2,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [defaultLayout, roleLayout, recordLayout],
        records: { w1: { id: 'w1', workflow_type: 2 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(2)
  })

  it('role-condition layout wins over default when the record does not match', async () => {
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const roleLayout = {
      id: 1,
      is_active: 0,
      sort: 1,
      conditions: JSON.stringify({ role_ids: ['user'] }),
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 2,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [defaultLayout, roleLayout, recordLayout],
        records: { w1: { id: 'w1', workflow_type: 1 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(1)
  })

  it('a non-matching conditional layout is excluded from the fallback pool even when is_active', async () => {
    const recordLayout = {
      id: 2,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }
    const plainLayout = {
      id: 3,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: null,
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [recordLayout, plainLayout],
        records: { w1: { id: 'w1', workflow_type: 1 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(3)
  })

  it('among matching conditional layouts, more rules (more specific) wins', async () => {
    const oneRule = {
      id: 1,
      is_active: 0,
      sort: 0,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }
    const twoRules = {
      id: 2,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([
        { field: 'workflow_type', op: 'eq', value: 2 },
        { field: 'region', op: 'eq', value: 'west' }
      ]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [oneRule, twoRules],
        records: { w1: { id: 'w1', workflow_type: 2, region: 'west' } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(2)
  })

  it('ties in rule-count break by is_active desc, sort asc (DB order)', async () => {
    const lower = {
      id: 1,
      is_active: 0,
      sort: 0,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }
    const higher = {
      id: 2,
      is_active: 1,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        // Already DB-ordered by is_active desc, sort asc: `higher` first.
        layouts: [higher, lower],
        records: { w1: { id: 'w1', workflow_type: 2 } }
      }) as unknown as typeof db
    )

    candidateOrders.length = 0
    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(2)
    // id last: equal sorts resolve the same way here and in the overview's sentences.
    expect(candidateOrders).toContain('is_active desc, sort asc, id asc')
  })

  it('unknown item id falls through as if no item was supplied (no 404)', async () => {
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [defaultLayout, recordLayout],
        records: {} // 'missing' not found
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'missing' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(3)
  })

  it('does not query the item table when the collection is not a registered collection', async () => {
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    const dbMock = makeActiveDbMock({
      layouts: [defaultLayout, recordLayout],
      records: { w1: { id: 'w1', workflow_type: 2 } },
      registered: false
    })
    vi.mocked(db).mockImplementation(dbMock as unknown as typeof db)

    const res = await getActive({ collection: 'nivaro_users', item: 'w1' })
    expect(res.statusCode).toBe(200)
    // Same result as the no-item / unknown-item path — the conditional
    // layout is excluded, default wins.
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(3)
    expect(dbMock.mock.calls.some((call) => call[0] === 'nivaro_users')).toBe(false)
  })

  it('restricts the item-record select to exactly the record_conditions fields plus id', async () => {
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 0,
      conditions: null,
      record_conditions: JSON.stringify([
        { field: 'workflow_type', op: 'eq', value: 2 },
        { field: 'region', op: 'eq', value: 'west' }
      ]),
      default_values: null
    }
    const roleLayout = {
      id: 1,
      is_active: 0,
      sort: 1,
      conditions: JSON.stringify({ role_ids: ['user'] }),
      record_conditions: null,
      default_values: null
    }

    const dbMock = makeActiveDbMock({
      layouts: [recordLayout, roleLayout],
      records: { w1: { id: 'w1', workflow_type: 2, region: 'west' } }
    })
    vi.mocked(db).mockImplementation(dbMock as unknown as typeof db)

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect(dbMock.capturedSelects).toHaveLength(1)
    expect(new Set(dbMock.capturedSelects[0])).toEqual(new Set(['id', 'workflow_type', 'region']))
  })

  it('no item, no slug (legacy path): behaves exactly as before, conditional layouts excluded', async () => {
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const roleLayout = {
      id: 1,
      is_active: 0,
      sort: 1,
      conditions: JSON.stringify({ role_ids: ['user'] }),
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 2,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [defaultLayout, roleLayout, recordLayout]
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(1)
  })

  it('slug pin is unaffected by item / record-condition matching', async () => {
    const slugLayout = {
      id: 9,
      slug: 'pub-request',
      is_active: 0,
      sort: 5,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        slugRow: slugLayout,
        layouts: [recordLayout],
        records: { w1: { id: 'w1', workflow_type: 2 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', slug: 'pub-request', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(9)
  })

  it('admins bypass role conditions but conditional exclusion + record match still apply', async () => {
    vi.mocked(authenticate).mockImplementationOnce(async (req: unknown) => {
      const r = req as { user?: { id: string; role?: string }; isAdmin?: boolean }
      r.user = { id: 'admin-1', role: 'admin-role' }
      r.isAdmin = true
    })
    const defaultLayout = {
      id: 3,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null
    }
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 1,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: null
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [defaultLayout, recordLayout],
        records: { w1: { id: 'w1', workflow_type: 2 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(2)
  })

  it('parses record_conditions and default_values in the response like conditions', async () => {
    const recordLayout = {
      id: 2,
      is_active: 0,
      sort: 0,
      conditions: null,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'eq', value: 2 }]),
      default_values: JSON.stringify({ workflow_type: 2 })
    }

    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [recordLayout],
        records: { w1: { id: 'w1', workflow_type: 2 } }
      }) as unknown as typeof db
    )

    const res = await getActive({ collection: 'workflows', item: 'w1' })
    expect(res.statusCode).toBe(200)
    const layout = JSON.parse(res.body).data.layout as {
      record_conditions: unknown
      default_values: unknown
    }
    expect(layout.record_conditions).toEqual([{ field: 'workflow_type', op: 'eq', value: 2 }])
    expect(layout.default_values).toEqual({ workflow_type: 2 })
  })
})

// ─── GET /collection-layouts/active — placement columns ───────────────────

describe('GET /collection-layouts/active — placement columns', () => {
  it('returns col_span for the layout and its parent (slot card widths)', async () => {
    const child = {
      id: 2,
      is_active: 1,
      sort: 0,
      conditions: null,
      record_conditions: null,
      default_values: null,
      parent_layout_id: 5
    }
    // Rows as stored; the mock answers only the columns the route selects,
    // like the database would.
    const rows: Record<number, Record<string, unknown>[]> = {
      2: [{ field: '__owners__', group_key: null, sort: 3, col_span: 4, secret_col: 'x' }],
      5: [{ field: '__pdf__', group_key: null, sort: 4, col_span: 6 }]
    }
    vi.mocked(db).mockImplementation(((table: string) => {
      if (table === 'nivaro_collection_layouts')
        return {
          where: vi.fn(() => {
            const stage: Record<string, unknown> = {
              orderByRaw: vi.fn(() => Promise.resolve([child]))
            }
            stage.where = vi.fn(() => stage)
            return stage
          })
        }
      if (table === 'nivaro_field_groups')
        return { where: vi.fn(() => ({ orderBy: vi.fn(() => Promise.resolve([])) })) }
      if (table === 'nivaro_layout_field_assignments')
        return {
          where: vi.fn((cond: { layout_id: number }) => ({
            select: vi.fn((...cols: string[]) => ({
              orderBy: vi.fn(() =>
                Promise.resolve(
                  (rows[cond.layout_id] ?? []).map((r) =>
                    Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]]))
                  )
                )
              )
            }))
          }))
        }
      throw new Error(`unexpected table: ${table}`)
    }) as unknown as typeof db)

    const res = await getActive({ collection: 'workflows' })
    expect(res.statusCode).toBe(200)
    const assignments = JSON.parse(res.body).data.assignments as Array<Record<string, unknown>>
    expect(assignments.find((a) => a.field === '__owners__')?.col_span).toBe(4)
    expect(assignments.find((a) => a.field === '__pdf__')?.col_span).toBe(6)
    expect(assignments[0]).not.toHaveProperty('secret_col')
  })
})

// ─── PATCH /collection-layouts/:id — validation + round-trip ──────────────

function makePatchDbMock(existing: Record<string, unknown>, updated: Record<string, unknown>) {
  let firstCalls = 0
  const update = vi.fn(() => Promise.resolve(1))
  return vi.fn((table: string) => {
    if (table !== 'nivaro_collection_layouts') throw new Error(`unexpected table: ${table}`)
    return {
      where: vi.fn(() => ({
        first: vi.fn(() => {
          firstCalls++
          return Promise.resolve(firstCalls === 1 ? existing : updated)
        }),
        update
      }))
    }
  })
}

async function patchLayout(id: number, payload: Record<string, unknown>) {
  const app = buildApp()
  await app.ready()
  return app.inject({ method: 'PATCH', url: `/collection-layouts/${id}`, payload })
}

describe('PATCH /collection-layouts/:id — record_conditions validation', () => {
  const existing = {
    id: 1,
    collection: 'workflows',
    conditions: null,
    record_conditions: null,
    default_values: null
  }

  it('400s when record_conditions is not an array', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, { record_conditions: { field: 'x' } })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/record_conditions/)
  })

  it('400s naming the index when field is not a valid identifier', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, { record_conditions: [{ field: '1bad', op: 'eq', value: 2 }] })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/record_conditions\[0\]\.field/)
  })

  it('400s naming the index when op is invalid', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, {
      record_conditions: [{ field: 'workflow_type', op: 'gt', value: 2 }]
    })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/record_conditions\[0\]\.op/)
  })

  it('400s naming the index when value is missing for eq', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, { record_conditions: [{ field: 'workflow_type', op: 'eq' }] })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/record_conditions\[0\]\.value/)
  })

  it('does not require value for nnull', async () => {
    const updated = {
      ...existing,
      record_conditions: JSON.stringify([{ field: 'workflow_type', op: 'nnull' }])
    }
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, updated) as unknown as typeof db)
    const res = await patchLayout(1, {
      record_conditions: [{ field: 'workflow_type', op: 'nnull' }]
    })
    expect(res.statusCode).toBe(200)
  })

  it('round-trips a valid record_conditions array as parsed JSON', async () => {
    const rules = [{ field: 'workflow_type', op: 'eq', value: 2 }]
    const updated = { ...existing, record_conditions: JSON.stringify(rules) }
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, updated) as unknown as typeof db)
    const res = await patchLayout(1, { record_conditions: rules })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.record_conditions).toEqual(rules)
  })

  it('null clears record_conditions', async () => {
    const withRules = {
      ...existing,
      record_conditions: JSON.stringify([{ field: 'x', op: 'nnull' }])
    }
    const updated = { ...existing, record_conditions: null }
    vi.mocked(db).mockImplementation(makePatchDbMock(withRules, updated) as unknown as typeof db)
    const res = await patchLayout(1, { record_conditions: null })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.record_conditions).toBeNull()
  })
})

describe('PATCH /collection-layouts/:id — default_values validation', () => {
  const existing = {
    id: 1,
    collection: 'workflows',
    conditions: null,
    record_conditions: null,
    default_values: null
  }

  it('400s when default_values is not a plain object', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, { default_values: [1, 2] })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/default_values/)
  })

  it('400s naming the bad key when a key is not a valid identifier', async () => {
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, existing) as unknown as typeof db)
    const res = await patchLayout(1, { default_values: { '1bad': 2 } })
    expect(res.statusCode).toBe(400)
    expect(JSON.parse(res.body).error).toMatch(/default_values.*1bad/)
  })

  it('round-trips a valid default_values object as parsed JSON', async () => {
    const values = { workflow_type: 2 }
    const updated = { ...existing, default_values: JSON.stringify(values) }
    vi.mocked(db).mockImplementation(makePatchDbMock(existing, updated) as unknown as typeof db)
    const res = await patchLayout(1, { default_values: values })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.default_values).toEqual(values)
  })

  it('null clears default_values', async () => {
    const withValues = { ...existing, default_values: JSON.stringify({ x: 1 }) }
    const updated = { ...existing, default_values: null }
    vi.mocked(db).mockImplementation(makePatchDbMock(withValues, updated) as unknown as typeof db)
    const res = await patchLayout(1, { default_values: null })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).data.default_values).toBeNull()
  })
})

// ─── GET /collection-layouts/active — a collection without a form ──────────
// A lookup collection with no designed form is a normal state: the record page shows every
// field. Our own forms asked on every open and each ask was a 404 in the request log (322 in
// four days in the first week live). They now ask with ?optional=1; the plain call keeps the
// 404 other callers of this route know.

describe('GET /collection-layouts/active — no form set up', () => {
  const noForm = () =>
    vi.mocked(db).mockImplementation(makeActiveDbMock({ layouts: [] }) as unknown as typeof db)

  it('stays a coded 404 for a caller that does not ask for an optional form', async () => {
    noForm()
    const res = await getActive({ collection: 'warehouses', item: '6' })
    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).code).toBe('NO_LAYOUT')
  })

  it('answers 200 with no data when the caller says the form is optional', async () => {
    noForm()
    const res = await getActive({ collection: 'warehouses', item: '6', optional: '1' })
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ data: null })
  })

  it('reads optional=true the same way, and ignores any other value', async () => {
    noForm()
    expect((await getActive({ collection: 'warehouses', optional: 'true' })).statusCode).toBe(200)
    noForm()
    expect((await getActive({ collection: 'warehouses', optional: '0' })).statusCode).toBe(404)
  })

  it('optional changes nothing when the collection has a form', async () => {
    vi.mocked(db).mockImplementation(
      makeActiveDbMock({
        layouts: [
          {
            id: 3,
            is_active: 1,
            sort: 0,
            conditions: null,
            record_conditions: null,
            default_values: null
          }
        ]
      }) as unknown as typeof db
    )
    const res = await getActive({ collection: 'workflows', optional: '1' })
    expect(res.statusCode).toBe(200)
    expect((JSON.parse(res.body).data.layout as { id: number }).id).toBe(3)
  })
})
