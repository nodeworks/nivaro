import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/603_partner_workspaces.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Partner workspaces (migration 603): the partner tables, nivaro_workspaces.kind and
// nivaro_comments.partner_org_id. Guarded, additive, re-runnable, no foreign keys.

sqliteCompat()

const TABLES: Record<string, string[]> = {
  nivaro_partner_workspaces: [
    'workspace_id',
    'org_collection',
    'frontend_origin',
    'second_factor',
    'partner_role',
    'branding',
    'created_at',
    'updated_at',
    'created_by'
  ],
  nivaro_partner_hosts: [
    'id',
    'workspace_id',
    'hostname',
    'origin',
    'proof_hash',
    'status',
    'created_at',
    'updated_at',
    'created_by'
  ],
  nivaro_partner_orgs: [
    'id',
    'workspace_id',
    'linked_item',
    'name',
    'email_domains',
    'status',
    'created_by',
    'created_at',
    'updated_at'
  ],
  nivaro_partner_members: [
    'user_id',
    'org_id',
    'is_org_admin',
    'status',
    'setup_until',
    'email_factor',
    'invited_by',
    'created_at',
    'updated_at'
  ],
  nivaro_partner_invites: [
    'id',
    'org_id',
    'email',
    'code_hash',
    'expires_at',
    'used_at',
    'revoked_at',
    'needs_staff_approval',
    'approved_by',
    'invited_by',
    'created_at'
  ],
  nivaro_partner_collections: [
    'id',
    'workspace_id',
    'collection',
    'readable_fields',
    'writable_fields',
    'filterable_fields',
    'may_create',
    'share_field',
    'share_field_may',
    'owner_field',
    'parent_field',
    'transitions',
    'form_layout',
    'created_at',
    'updated_at'
  ],
  nivaro_partner_shares: [
    'id',
    'collection',
    'item',
    'org_id',
    'may',
    'source',
    'source_ref',
    'expires_at',
    'created_by',
    'created_at'
  ],
  nivaro_partner_file_shares: [
    'id',
    'collection',
    'item',
    'file_id',
    'org_id',
    'source',
    'created_by',
    'created_at'
  ],
  nivaro_partner_activity: [
    'id',
    'org_id',
    'user_id',
    'action',
    'collection',
    'item',
    'detail',
    'created_at'
  ]
}

const ORG = '22222222-2222-4222-8222-222222222222'
const WS = '11111111-1111-4111-8111-111111111111'

describe('migration 603: partner workspaces', () => {
  let db: Knex
  beforeAll(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
    })
    // The core tables 603 alters, as an older install has them.
    await db.schema.createTable('nivaro_workspaces', (t) => {
      t.uuid('id').primary()
      t.string('name', 200)
    })
    await db.schema.createTable('nivaro_comments', (t) => {
      t.increments('id')
      t.string('collection', 64)
      t.string('item', 64)
      t.text('comment')
    })
    await db('nivaro_workspaces').insert({ id: WS, name: 'Main' })
    await db('nivaro_comments').insert({ collection: 'quotes', item: '1', comment: 'older' })
  })
  afterAll(async () => {
    await db.destroy()
  })

  it('creates every partner table with its columns, and a second run is a no-op', async () => {
    await up(db)
    await up(db)
    for (const [table, cols] of Object.entries(TABLES)) {
      expect(await db.schema.hasTable(table), table).toBe(true)
      for (const c of cols) expect(await db.schema.hasColumn(table, c), `${table}.${c}`).toBe(true)
    }
  })

  it('every partner table has a primary key (a replication publisher cannot publish one without)', async () => {
    const pk: Record<string, string[]> = {}
    for (const table of Object.keys(TABLES)) {
      const cols = (await db.raw(`PRAGMA table_info(${table})`)) as Array<{
        name: string
        pk: number
      }>
      pk[table] = cols.filter((c) => c.pk > 0).map((c) => c.name)
    }
    expect(pk).toEqual({
      nivaro_partner_workspaces: ['workspace_id'],
      nivaro_partner_hosts: ['id'],
      nivaro_partner_orgs: ['id'],
      nivaro_partner_members: ['user_id'],
      nivaro_partner_invites: ['id'],
      nivaro_partner_collections: ['id'],
      nivaro_partner_shares: ['id'],
      nivaro_partner_file_shares: ['id'],
      nivaro_partner_activity: ['id']
    })
  })

  it('adds nivaro_workspaces.kind (older rows read as internal) and nivaro_comments.partner_org_id (null)', async () => {
    expect(await db.schema.hasColumn('nivaro_workspaces', 'kind')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_comments', 'partner_org_id')).toBe(true)
    const ws = await db('nivaro_workspaces').where({ id: WS }).first()
    expect(ws.kind === null || ws.kind === 'internal').toBe(true)
    const c = await db('nivaro_comments').first()
    expect(c.partner_org_id).toBeNull()
  })

  it('defaults: host pending, org active, member pending, second factor app_or_email, share_field_may read', async () => {
    await db('nivaro_partner_workspaces').insert({ workspace_id: WS, org_collection: 'suppliers' })
    await db('nivaro_partner_hosts').insert({ workspace_id: WS, hostname: 'partners.example.com' })
    await db('nivaro_partner_orgs').insert({
      id: ORG,
      workspace_id: WS,
      linked_item: '7',
      name: 'Acme'
    })
    await db('nivaro_partner_members').insert({
      user_id: '33333333-3333-4333-8333-333333333333',
      org_id: ORG
    })
    await db('nivaro_partner_collections').insert({ workspace_id: WS, collection: 'quotes' })
    expect((await db('nivaro_partner_workspaces').first()).second_factor).toBe('app_or_email')
    const host = await db('nivaro_partner_hosts').first()
    expect(host.status).toBe('pending')
    expect(host.created_at).toBeTruthy()
    expect((await db('nivaro_partner_orgs').first()).status).toBe('active')
    const m = await db('nivaro_partner_members').first()
    expect(m.status).toBe('pending')
    expect(Boolean(m.is_org_admin)).toBe(false)
    expect(Boolean(m.email_factor)).toBe(false)
    const v = await db('nivaro_partner_collections').first()
    expect(v.share_field_may).toBe('read')
    expect(Boolean(v.may_create)).toBe(false)
  })

  it('keeps one share per (collection, item, org, source), one host per hostname, one org per linked item', async () => {
    const share = { collection: 'quotes', item: '9', org_id: ORG, may: 'read', source: 'manual' }
    await db('nivaro_partner_shares').insert(share)
    await expect(db('nivaro_partner_shares').insert(share)).rejects.toThrow()
    // The same record from another source is a second row.
    await db('nivaro_partner_shares').insert({ ...share, source: 'code' })
    await expect(
      db('nivaro_partner_hosts').insert({ workspace_id: WS, hostname: 'partners.example.com' })
    ).rejects.toThrow()
    await expect(
      db('nivaro_partner_orgs').insert({
        id: '44444444-4444-4444-8444-444444444444',
        workspace_id: WS,
        linked_item: '7',
        name: 'Acme twin'
      })
    ).rejects.toThrow()
    await expect(
      db('nivaro_partner_workspaces').insert({ workspace_id: WS, org_collection: 'other' })
    ).rejects.toThrow()
    await expect(
      db('nivaro_partner_collections').insert({ workspace_id: WS, collection: 'quotes' })
    ).rejects.toThrow()
  })

  it('keeps one invite per code hash', async () => {
    const inv = {
      org_id: ORG,
      email: 'a@example.com',
      code_hash: 'a'.repeat(64),
      expires_at: new Date().toISOString()
    }
    await db('nivaro_partner_invites').insert(inv)
    await expect(db('nivaro_partner_invites').insert(inv)).rejects.toThrow()
  })

  it('does nothing to tables an install does not have', async () => {
    const bare = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
    })
    try {
      await up(bare)
      expect(await bare.schema.hasTable('nivaro_workspaces')).toBe(false)
      expect(await bare.schema.hasTable('nivaro_comments')).toBe(false)
      expect(await bare.schema.hasTable('nivaro_partner_shares')).toBe(true)
      await down(bare)
    } finally {
      await bare.destroy()
    }
  })

  it('a members table made before email_factor gets it (default false) on the next run', async () => {
    const older = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
    })
    try {
      await older.schema.createTable('nivaro_partner_members', (t) => {
        t.uuid('user_id').primary()
        t.uuid('org_id').notNullable()
        t.string('status', 16).notNullable().defaultTo('pending')
      })
      await older('nivaro_partner_members').insert({ user_id: WS, org_id: ORG })
      await up(older)
      expect(await older.schema.hasColumn('nivaro_partner_members', 'email_factor')).toBe(true)
      expect(Boolean((await older('nivaro_partner_members').first()).email_factor)).toBe(false)
    } finally {
      await older.destroy()
    }
  })

  it('down drops the partner tables and leaves nivaro_workspaces / nivaro_comments', async () => {
    await down(db)
    for (const table of Object.keys(TABLES))
      expect(await db.schema.hasTable(table), table).toBe(false)
    expect(await db.schema.hasTable('nivaro_workspaces')).toBe(true)
    expect(await db.schema.hasTable('nivaro_comments')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_workspaces', 'kind')).toBe(false)
    expect(await db.schema.hasColumn('nivaro_comments', 'partner_org_id')).toBe(false)
    expect(await db('nivaro_comments').count({ n: '*' })).toEqual([{ n: 1 }])
    await down(db)
    // And it comes back.
    await up(db)
    expect(await db.schema.hasTable('nivaro_partner_activity')).toBe(true)
  })
})
