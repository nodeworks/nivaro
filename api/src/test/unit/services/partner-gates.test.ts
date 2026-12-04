import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner wall at every gate outside the items service (partner workspaces, task 8). An
// org-A partner (mocked wall) against an org-B record is denied or answered empty at each gate;
// an internal caller is answered exactly as before. Fixture: `quotes` (org column `org`):
// 1 → org A's item, 2 → org B's item.

const state = vi.hoisted(() => ({
  db: null as unknown,
  walls: new Map<string, unknown>(),
  mays: new Map<string, string>(),
  readableFiles: new Set<string>(),
  previews: new WeakSet<object>(),
  wallCalls: [] as Array<{ collection: string; idExpr: string; action: string }>
}))

vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

vi.mock('../../../services/partner/wall.js', () => ({
  PARTNER_PREVIEW_USER_ID: '00000000-0000-4000-8000-0000000000ae',
  partnerWallOf: vi.fn(async (user: { id?: unknown } | null | undefined) => {
    if (user && typeof user === 'object' && state.previews.has(user))
      return { kind: 'partner', caller: { ...CALLER_A, userId: 'preview' } }
    return state.walls.get(String(user?.id ?? '')) ?? { kind: 'internal' }
  }),
  // A stand-in wall with the real one's contract: a qualified id only (bare = 1=0), a view on
  // `quotes` only, the organisation's item in the `org` column.
  partnerWallSql: vi.fn(
    async (caller: { orgItemId: string }, collection: string, idExpr: string, action: string) => {
      state.wallCalls.push({ collection, idExpr, action })
      const m = /^(.+)\.(?:"id"|`id`|\[id\]|id)$/.exec(idExpr)
      if (!m || collection !== 'quotes' || action === 'delete') return { sql: '1=0', bindings: [] }
      return { sql: `${m[1]}.org = ?`, bindings: [caller.orgItemId] }
    }
  ),
  partnerMayOn: vi.fn(
    async (caller: { orgId: string }, collection: string, id: string) =>
      state.mays.get(`${caller.orgId}:${collection}:${id}`) ?? null
  ),
  isPartnerPreviewUser: (u: unknown) => !!u && typeof u === 'object' && state.previews.has(u),
  partnerPreviewUser: vi.fn(async () => {
    const u = { id: '00000000-0000-4000-8000-0000000000ae', role: 'partner-role' }
    state.previews.add(u)
    return u
  })
}))

vi.mock('../../../services/partner/file-shares.js', () => ({
  partnerMayReadFile: vi.fn(async (_caller: unknown, fileId: string) =>
    state.readableFiles.has(String(fileId).toLowerCase())
  )
}))

vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/permissions.js')>()),
  can: vi.fn(async () => true),
  getRowFilter: vi.fn(async () => null)
}))

vi.mock('../../../services/user-scopes.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/user-scopes.js')>()),
  getUserScopes: vi.fn(async () => []),
  getUserScopeEnforcement: vi.fn(async () => null),
  hasRestrictScope: vi.fn(async () => false),
  listScopeDimensions: vi.fn(async () => [])
}))

const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const CALLER_A = {
  userId: 'partner-a',
  orgId: ORG_A,
  orgItemId: 'sup-a',
  workspaceId: 'ws',
  isOrgAdmin: false
}
const PARTNER = { id: 'partner-a', role: 'partner-role' } as never
const DENIED = { id: 'denied', role: 'partner-role' } as never
const STAFF = { id: 'staff', role: 'staff-role' } as never

const ra = await import('../../../services/record-access.js')
const sa = await import('../../../services/search-access.js')
const sock = await import('../../../services/socket-access.js')
const guard = await import('../../../services/instance-guard.js')
const files = await import('../../../services/file-access.js')
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
sqliteCompat()

let d: Knex
beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('quotes', (t) => {
    t.string('id').primary()
    t.string('org')
  })
  await d('quotes').insert([
    { id: '1', org: 'sup-a' },
    { id: '2', org: 'sup-b' }
  ])
  await d.schema.createTable('nivaro_roles', (t) => {
    t.string('id').primary()
    t.boolean('admin_access')
  })
  await d('nivaro_roles').insert([
    { id: 'partner-role', admin_access: true },
    { id: 'staff-role', admin_access: false }
  ])
})
afterAll(async () => {
  await d.destroy()
  state.db = null
})
beforeEach(() => {
  state.walls = new Map<string, unknown>([
    ['partner-a', { kind: 'partner', caller: CALLER_A }],
    ['denied', { kind: 'deny' }]
  ])
  state.mays = new Map([[`${ORG_A}:quotes:1`, 'read']])
  state.readableFiles = new Set(['f1000000-0000-4000-8000-000000000001'])
  state.wallCalls = []
})

describe('compileAccessGates and its readers', () => {
  it('an org-A partner sees only its own row', async () => {
    const gates = await ra.compileAccessGates(PARTNER, 'quotes')
    expect(gates.partner).not.toBeNull()
    expect(gates.bypass).toBe(false)
    expect([...(await ra.visibleIds(gates, ['1', '2']))]).toEqual(['1'])
    expect(await ra.countVisible(gates)).toBe(1)
    const q = d('quotes').select('quotes.id')
    ra.applyAccessGates(q, gates)
    expect((await q).map((r: { id: string }) => r.id)).toEqual(['1'])
    const why = await ra.explainIds(gates, ['2'])
    expect(why.get('2')?.length).toBeGreaterThan(0)
  })

  it('an acting administrator never skips the wall, a system table included', async () => {
    const gates = await ra.compileAccessGates(PARTNER, 'quotes', { actingAdmin: true })
    expect(gates.bypass).toBe(false)
    expect([...(await ra.visibleIds(gates, ['1', '2']))]).toEqual(['1'])
    const sys = await ra.compileAccessGates(PARTNER, 'nivaro_roles', { actingAdmin: true })
    expect(sys.bypass).toBe(false)
    // No view on a system table: the wall is 1=0 and matches nothing.
    expect(sys.partner).toEqual({ sql: '1=0', bindings: [] })
    expect(ra.gatesUnrestricted(sys)).toBe(false)
    expect((await ra.visibleIds(sys, ['partner-role'])).size).toBe(0)
    expect(await ra.countVisible(sys)).toBe(0)
    const q = d('nivaro_roles').select('nivaro_roles.id')
    ra.applyAccessGates(q, sys)
    expect(await q).toEqual([])
  })

  it('gatesUnrestricted reads a partner (and a denied wall) as narrowed, staff as before', async () => {
    expect(ra.gatesUnrestricted(await ra.compileAccessGates(PARTNER, 'quotes'))).toBe(false)
    expect(
      ra.gatesUnrestricted(await ra.compileAccessGates(PARTNER, 'quotes', { actingAdmin: true }))
    ).toBe(false)
    expect(ra.gatesUnrestricted(await ra.compileAccessGates(DENIED, 'quotes'))).toBe(false)
    expect(ra.gatesUnrestricted(await ra.compileAccessGates(STAFF, 'quotes'))).toBe(true)
    expect(
      ra.gatesUnrestricted(await ra.compileAccessGates(STAFF, 'quotes', { actingAdmin: true }))
    ).toBe(true)
  })

  it('a denied wall is not permitted', async () => {
    const gates = await ra.compileAccessGates(DENIED, 'quotes', { actingAdmin: true })
    expect(gates.permitted).toBe(false)
    expect(gates.bypass).toBe(false)
    expect((await ra.visibleIds(gates, ['1', '2'])).size).toBe(0)
    expect(await ra.countVisible(gates)).toBe(0)
    const q = d('quotes').select('quotes.id')
    ra.applyAccessGates(q, gates)
    expect(await q).toEqual([])
  })

  it('internal staff are unchanged', async () => {
    const gates = await ra.compileAccessGates(STAFF, 'quotes')
    expect(gates.partner).toBeNull()
    expect([...(await ra.visibleIds(gates, ['1', '2']))].sort()).toEqual(['1', '2'])
    expect(await ra.countVisible(gates)).toBe(2)
    expect((await ra.compileAccessGates(STAFF, 'nivaro_roles', { actingAdmin: true })).bypass).toBe(
      true
    )
    expect(state.wallCalls).toEqual([])
  })
})

describe('search access clause', () => {
  const run = async (clause: { sql: string; bindings: unknown[] } | null, idExpr = 'id') =>
    (
      (await d.raw(
        `SELECT ${idExpr === 'id' ? 'id' : 't.id'} AS id FROM quotes${idExpr === 'id' ? '' : ' t'} WHERE 1=1${clause ? ` AND ${clause.sql}` : ''}`,
        (clause?.bindings ?? []) as never
      )) as Array<{ id: string }>
    ).map((r) => r.id)

  it('a partner keeps only its own rows, on a bare id and a re-pointed one', async () => {
    const clause = await sa.searchAccessClause(PARTNER, 'quotes')
    expect(clause).not.toBeNull()
    expect(await run(clause)).toEqual(['1'])
    expect(await run(sa.onIdExpr(clause, 't.`id`'), 't.`id`')).toEqual(['1'])
    const many = await sa.searchAccessClauses(PARTNER, ['quotes', 'nivaro_roles'])
    expect(await run(many.get('quotes') ?? null)).toEqual(['1'])
    const roles = many.get('nivaro_roles')
    expect(roles).not.toBeNull()
    expect(
      await d.raw(
        `SELECT id FROM nivaro_roles WHERE ${roles?.sql}`,
        (roles?.bindings ?? []) as never
      )
    ).toEqual([])
  })

  it('a denied wall matches nothing', async () => {
    const clause = await sa.searchAccessClause(DENIED, 'quotes')
    expect(clause?.sql).toBe('1=0')
    expect(await run(clause)).toEqual([])
  })

  it('internal staff get no clause (unchanged)', async () => {
    expect(await sa.searchAccessClause(STAFF, 'quotes')).toBeNull()
  })
})

describe('socket gates (partners never use sockets)', () => {
  it('refuse a partner and a denied wall', async () => {
    for (const u of [PARTNER, DENIED]) {
      expect(await sock.collectionJoinAllowed(u, 'quotes')).toBe(false)
      expect(await sock.canSeeRecordRoom(u, 'quotes', '1', true)).toBe(false)
      expect(await sock.visibleRecordIds(u, 'quotes', ['1', '2'], true)).toEqual([])
      expect(await sock.roomStillAllowed(u, 'record:quotes:1', async () => true)).toBe(false)
      expect(
        await sock.roomStillAllowed(u, `user:${(u as { id: string }).id}`, async () => true)
      ).toBe(false)
    }
  })

  it('internal staff are unchanged', async () => {
    expect(await sock.collectionJoinAllowed(STAFF, 'quotes')).toBe(true)
    expect(await sock.visibleRecordIds(STAFF, 'quotes', ['1', '2'], false)).toEqual(['1', '2'])
    expect(await sock.roomStillAllowed(STAFF, 'user:staff', async () => false)).toBe(true)
  })
})

describe('assertInstanceAccess (pipeline moves)', () => {
  const deps = {
    can: vi.fn(async () => true),
    readOne: vi.fn(async () => ({ id: 'x' })),
    updatable: vi.fn(async () => true),
    subject: vi.fn(async (c: string, i: string) => ({ collection: c, itemId: i })),
    restricted: vi.fn(async () => false)
  }
  const status = async (p: Promise<void>) => {
    try {
      await p
      return 200
    } catch (e) {
      return (e as { statusCode?: number }).statusCode ?? 500
    }
  }

  it('an org-A partner cannot move or read an org-B record (404), even as an admin role', async () => {
    expect(await status(guard.assertInstanceAccess(PARTNER, true, 'quotes', '2', deps))).toBe(404)
    expect(
      await status(guard.assertInstanceAccess(PARTNER, false, 'quotes', '2', deps, 'read'))
    ).toBe(404)
  })

  it('a read share lets a partner read but not move (403); edit lets it move', async () => {
    expect(
      await status(guard.assertInstanceAccess(PARTNER, false, 'quotes', '1', deps, 'read'))
    ).toBe(200)
    expect(await status(guard.assertInstanceAccess(PARTNER, false, 'quotes', '1', deps))).toBe(403)
    state.mays.set(`${ORG_A}:quotes:1`, 'edit')
    expect(await status(guard.assertInstanceAccess(PARTNER, false, 'quotes', '1', deps))).toBe(200)
  })

  it('a denied wall and a preview user are refused', async () => {
    expect(await status(guard.assertInstanceAccess(DENIED, true, 'quotes', '1', deps))).toBe(404)
    const { partnerPreviewUser } = await import('../../../services/partner/wall.js')
    const preview = await partnerPreviewUser(ORG_A)
    state.mays.set(`${ORG_A}:quotes:1`, 'edit')
    expect(
      await status(guard.assertInstanceAccess(preview, false, 'quotes', '1', deps, 'read'))
    ).toBe(403)
  })

  it('internal staff are unchanged', async () => {
    expect(await status(guard.assertInstanceAccess(STAFF, false, 'quotes', '2', deps))).toBe(200)
    expect(await status(guard.assertInstanceAccess(STAFF, true, 'quotes', '2', deps))).toBe(200)
  })
})

describe('file access', () => {
  const F1 = 'f1000000-0000-4000-8000-000000000001'
  const F2 = 'f2000000-0000-4000-8000-000000000002'

  it('a partner reads only what partnerMayReadFile allows, admin role or not, never its own upload rule', async () => {
    for (const isAdmin of [false, true]) {
      const req = { user: PARTNER, isAdmin, workspaceId: null } as never
      expect(await files.mayReadFile({ id: F1 }, req)).toBe(true)
      expect(await files.mayReadFile({ id: F2, uploaded_by: 'partner-a' }, req)).toBe(false)
      expect([...(await files.readableFileIds([{ id: F1 }, { id: F2 }], req))]).toEqual([F1])
      expect((await files.mayChangeFile({ id: F1, uploaded_by: 'partner-a' }, req)).ok).toBe(false)
    }
  })

  it('a denied wall reads and changes nothing', async () => {
    const req = { user: DENIED, isAdmin: true, workspaceId: null } as never
    expect(await files.mayReadFile({ id: F1 }, req)).toBe(false)
    expect((await files.readableFileIds([{ id: F1 }], req)).size).toBe(0)
    expect((await files.mayChangeFile({ id: F1 }, req)).ok).toBe(false)
  })

  it('internal staff are unchanged (the uploader reads their own file)', async () => {
    const req = { user: STAFF, isAdmin: false, workspaceId: null } as never
    expect(await files.mayReadFile({ id: F2, uploaded_by: 'staff' }, req)).toBe(true)
    expect(
      (await files.mayChangeFile({ id: F2 }, { ...(req as object), isAdmin: true } as never)).ok
    ).toBe(true)
  })
})

describe('GraphQL root fields', () => {
  it('refuse partner callers with NOT_FOUND; staff pass through', async () => {
    const { refusePartnerCallers } = await import('../../../services/schema-builder.js')
    const resolve = vi.fn(async () => 'ok')
    const subscribe = vi.fn(async () => 'stream')
    const fields = refusePartnerCallers({
      a: { type: null as never, resolve },
      s: { type: null as never, subscribe }
    })
    for (const user of [PARTNER, DENIED]) {
      await expect(
        (fields.a.resolve as (...a: unknown[]) => Promise<unknown>)(null, {}, { user }, null)
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } })
      await expect(
        (fields.s.subscribe as (...a: unknown[]) => Promise<unknown>)(null, {}, { user }, null)
      ).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } })
    }
    expect(resolve).not.toHaveBeenCalled()
    expect(
      await (fields.a.resolve as (...a: unknown[]) => Promise<unknown>)(
        null,
        {},
        { user: STAFF },
        null
      )
    ).toBe('ok')
    expect(
      await (fields.s.subscribe as (...a: unknown[]) => Promise<unknown>)(
        null,
        {},
        { user: STAFF },
        null
      )
    ).toBe('stream')
  }, 60_000)
})
