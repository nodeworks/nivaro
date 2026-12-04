import knex, { type Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner config cache (services/partner/config.ts): per app, 30 s, fail closed. Missing tables
// = no partner feature (empty config); a failed read rejects and is never cached as "empty";
// field lists never carry '*' and writable / filterable stay inside readable.

/** One in-memory database per app id ('' = the process's own app). */
const dbs = vi.hoisted(() => new Map<string, unknown>())

vi.mock('../../../db/index.js', async () => {
  const tc = await import('../../../db/tenant-context.js')
  const pick = () => {
    const d = dbs.get(tc.getTenantId() ?? '')
    if (!d) throw new Error(`no test database for app '${tc.getTenantId() ?? ''}'`)
    return d as Knex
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

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const { runWithTenantDb } = await import('../../../db/tenant-context.js')
const cfg = await import('../../../services/partner/config.js')

sqliteCompat()

function asApp<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (!id) return fn()
  return new Promise<T>((resolve, reject) => {
    runWithTenantDb({} as never, id.toLowerCase(), () => void fn().then(resolve, reject), id)
  })
}

const opened: Knex[] = []
function memoryDb(): Knex {
  const d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  opened.push(d)
  return d
}

const WS_A = 'AAAAAAAA-1111-4111-8111-111111111111'
const WS_B = 'bbbbbbbb-2222-4222-8222-222222222222'
const WS_INTERNAL = 'cccccccc-3333-4333-8333-333333333333'

/** A migrated app database with one partner workspace. */
async function partnerDb(ws: string, orgCollection: string): Promise<Knex> {
  const d = memoryDb()
  await d.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await up(d)
  await d('nivaro_workspaces').insert([
    { id: ws, name: `Partners ${orgCollection}`, kind: 'partner' },
    { id: WS_INTERNAL, name: 'Main', kind: 'internal' }
  ])
  await d('nivaro_partner_workspaces').insert({
    workspace_id: ws,
    org_collection: orgCollection,
    frontend_origin: 'https://partners.example.com',
    second_factor: 'app_only',
    branding: JSON.stringify({ accent: '#123456' })
  })
  // A config row for a workspace that is not a partner workspace: never configured.
  await d('nivaro_partner_workspaces').insert({
    workspace_id: WS_INTERNAL,
    org_collection: 'suppliers'
  })
  await d('nivaro_partner_hosts').insert({
    workspace_id: ws,
    hostname: 'Partners.Example.com',
    origin: 'https://partners.example.com',
    proof_hash: 'f'.repeat(64),
    status: 'active'
  })
  return d
}

beforeEach(() => {
  dbs.clear()
  cfg.forgetPartnerConfig()
})
afterAll(async () => {
  for (const d of opened) await d.destroy()
})

describe('partnerTablesPresent / partnerConfig', () => {
  it('tables missing: not present, and the config is empty (no partner feature here)', async () => {
    dbs.set('', memoryDb())
    expect(await cfg.partnerTablesPresent()).toBe(false)
    const c = await cfg.partnerConfig()
    expect(c.workspaces.size).toBe(0)
    expect(c.hosts).toEqual([])
    expect(c.views.size).toBe(0)
    expect(await cfg.partnerViewFor(WS_A, 'quotes')).toBeNull()
    expect(await cfg.isPartnerWorkspace(WS_A)).toBe(false)
  })

  it('parses workspaces, hosts and views; drops *, keeps writable / filterable inside readable', async () => {
    const d = await partnerDb(WS_A, 'suppliers')
    await d('nivaro_partner_collections').insert({
      workspace_id: WS_A,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title', 'price', '*', 'due_date', 'owner.email', 'title']),
      writable_fields: JSON.stringify(['title', 'status', '*']),
      filterable_fields: JSON.stringify(['price', 'internal_notes']),
      may_create: true,
      share_field: 'supplier',
      share_field_may: 'admin',
      owner_field: null,
      parent_field: null,
      transitions: JSON.stringify(['5', 6]),
      form_layout: '12'
    })
    // Unparseable lists read as empty, never as "all".
    await d('nivaro_partner_collections').insert({
      workspace_id: WS_A,
      collection: 'quote_lines',
      readable_fields: 'not json',
      writable_fields: null,
      filterable_fields: JSON.stringify({ a: 1 }),
      share_field_may: 'edit',
      owner_field: 'supplier',
      parent_field: 'quote'
    })
    // A view of the non-partner workspace never shows.
    await d('nivaro_partner_collections').insert({
      workspace_id: WS_INTERNAL,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title'])
    })
    dbs.set('', d)

    expect(await cfg.partnerTablesPresent()).toBe(true)
    const c = await cfg.partnerConfig()
    expect([...c.workspaces.keys()]).toEqual([WS_A.toLowerCase()])
    expect(c.workspaces.get(WS_A.toLowerCase())).toEqual({
      workspaceId: WS_A.toLowerCase(),
      name: 'Partners suppliers',
      orgCollection: 'suppliers',
      frontendOrigin: 'https://partners.example.com',
      secondFactor: 'app_only',
      partnerRole: null,
      branding: { accent: '#123456' }
    })
    expect(c.hosts).toEqual([
      {
        id: 1,
        workspaceId: WS_A.toLowerCase(),
        hostname: 'partners.example.com',
        origin: 'https://partners.example.com',
        proofHash: 'f'.repeat(64),
        status: 'active'
      }
    ])
    expect(c.views.has(WS_INTERNAL)).toBe(false)
    const quotes = await cfg.partnerViewFor(WS_A, 'quotes')
    expect(quotes).toEqual({
      workspaceId: WS_A.toLowerCase(),
      collection: 'quotes',
      readable: ['title', 'price', 'due_date'],
      writable: ['title'],
      filterable: ['price'],
      mayCreate: true,
      shareField: 'supplier',
      shareFieldMay: 'read',
      ownerField: null,
      parentField: null,
      transitions: ['5', '6'],
      formLayout: '12'
    })
    const lines = await cfg.partnerViewFor(WS_A.toLowerCase(), 'quote_lines')
    expect(lines).toMatchObject({
      readable: [],
      writable: [],
      filterable: [],
      mayCreate: false,
      shareFieldMay: 'edit',
      ownerField: 'supplier',
      parentField: 'quote',
      transitions: [],
      formLayout: null
    })
    expect(await cfg.partnerViewFor(WS_A, 'invoices')).toBeNull()
    expect(await cfg.isPartnerWorkspace(WS_A)).toBe(true)
    expect(await cfg.isPartnerWorkspace(WS_INTERNAL)).toBe(false)
  })

  it('an unknown second-factor rule or host status reads as the strict one', async () => {
    const d = await partnerDb(WS_A, 'suppliers')
    await d('nivaro_partner_workspaces')
      .where({ workspace_id: WS_A })
      .update({ second_factor: 'sms', branding: '[1,2]' })
    await d('nivaro_partner_hosts').update({ status: 'live' })
    dbs.set('', d)
    const c = await cfg.partnerConfig()
    expect(c.workspaces.get(WS_A.toLowerCase())?.secondFactor).toBe('app_only')
    expect(c.workspaces.get(WS_A.toLowerCase())?.branding).toEqual({})
    expect(c.hosts[0].status).toBe('disabled')
  })

  it('drops a whole view whose sharing, owner or parent field is not a plain field name', async () => {
    const d = await partnerDb(WS_A, 'suppliers')
    const bad: Array<[string, Record<string, string>]> = [
      ['by_share', { share_field: 'supplier.id' }],
      ['by_owner', { owner_field: 'owner; DROP TABLE x' }],
      ['by_parent', { parent_field: '*' }],
      ['by_space', { share_field: 'sup plier' }]
    ]
    for (const [collection, cols] of bad)
      await d('nivaro_partner_collections').insert({
        workspace_id: WS_A,
        collection,
        readable_fields: JSON.stringify(['title']),
        ...cols
      })
    await d('nivaro_partner_collections').insert({
      workspace_id: WS_A,
      collection: 'good',
      readable_fields: JSON.stringify(['title']),
      share_field: 'supplier',
      owner_field: 'owner_org',
      parent_field: 'quote'
    })
    dbs.set('', d)
    for (const [collection] of bad) expect(await cfg.partnerViewFor(WS_A, collection)).toBeNull()
    expect(await cfg.partnerViewFor(WS_A, 'good')).toMatchObject({
      shareField: 'supplier',
      ownerField: 'owner_org',
      parentField: 'quote'
    })
  })

  it('a read that fails rejects, every time: never a cached empty answer', async () => {
    const d = memoryDb()
    await d.schema.createTable('nivaro_workspaces', (t) => {
      t.uuid('id').primary()
      t.string('name', 200)
    })
    await up(d)
    // A broken view table: the presence check passes, the read fails.
    await d.schema.dropTable('nivaro_partner_collections')
    await d.schema.createTable('nivaro_partner_collections', (t) => {
      t.increments('id')
      t.uuid('workspace_id')
    })
    dbs.set('', d)
    await expect(cfg.partnerConfig()).rejects.toThrow()
    await expect(cfg.partnerConfig()).rejects.toThrow()
    await expect(cfg.partnerViewFor(WS_A, 'quotes')).rejects.toThrow()
    await expect(cfg.isPartnerWorkspace(WS_A)).rejects.toThrow()
  })

  it('two apps never share a cached config', async () => {
    dbs.set('A', await partnerDb(WS_A, 'suppliers'))
    dbs.set('B', await partnerDb(WS_B, 'carriers'))
    const a = await asApp('A', () => cfg.partnerConfig())
    const b = await asApp('B', () => cfg.partnerConfig())
    expect([...a.workspaces.keys()]).toEqual([WS_A.toLowerCase()])
    expect([...b.workspaces.keys()]).toEqual([WS_B.toLowerCase()])
    expect(await asApp('B', () => cfg.isPartnerWorkspace(WS_A))).toBe(false)
    expect(await asApp('A', () => cfg.isPartnerWorkspace(WS_A))).toBe(true)
    // An app with no partner tables stays empty while the others are cached.
    dbs.set('C', memoryDb())
    expect(await asApp('C', () => cfg.partnerTablesPresent())).toBe(false)
    expect((await asApp('C', () => cfg.partnerConfig())).workspaces.size).toBe(0)
  })

  it('caches the answer, and forgetPartnerConfig() forces a re-read', async () => {
    const d = await partnerDb(WS_A, 'suppliers')
    dbs.set('', d)
    expect(await cfg.partnerViewFor(WS_A, 'quotes')).toBeNull()
    await d('nivaro_partner_collections').insert({
      workspace_id: WS_A,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title'])
    })
    expect(await cfg.partnerViewFor(WS_A, 'quotes')).toBeNull() // cached
    cfg.forgetPartnerConfig()
    expect((await cfg.partnerViewFor(WS_A, 'quotes'))?.readable).toEqual(['title'])
  })

  it('tables that appear later are seen after a forget (migration ran after the first look)', async () => {
    const d = memoryDb()
    await d.schema.createTable('nivaro_workspaces', (t) => {
      t.uuid('id').primary()
      t.string('name', 200)
    })
    dbs.set('', d)
    expect(await cfg.partnerTablesPresent()).toBe(false)
    await up(d)
    cfg.forgetPartnerConfig()
    expect(await cfg.partnerTablesPresent()).toBe(true)
  })
})
