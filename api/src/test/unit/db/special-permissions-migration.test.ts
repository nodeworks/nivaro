import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/600_special_permissions.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Special permissions: the catalog (nivaro_permissions) and who holds what
// (nivaro_permission_grants). Guarded, additive, re-runnable.

sqliteCompat()

const PERM_COLS = [
  'key',
  'label',
  'description',
  'unlocks',
  'source',
  'extension_id',
  'created_at',
  'created_by',
  'retired_at',
  'seeded_at',
  'sensitive',
  'registered_version',
  'default_all_roles'
]
const GRANT_COLS = [
  'id',
  'permission_key',
  'subject_kind',
  'subject_id',
  'effect',
  'expires_at',
  'granted_by',
  'granted_at',
  'note'
]

describe('migration 600: special permissions', () => {
  let db: Knex
  beforeAll(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
    })
  })
  afterAll(async () => {
    await db.destroy()
  })

  it('creates both tables with the listed columns, and a second run is a no-op', async () => {
    await up(db)
    await up(db)
    for (const c of PERM_COLS) expect(await db.schema.hasColumn('nivaro_permissions', c)).toBe(true)
    for (const c of GRANT_COLS)
      expect(await db.schema.hasColumn('nivaro_permission_grants', c)).toBe(true)
  })

  it('defaults effect to allow and keeps one grant per subject', async () => {
    const sid = '11111111-1111-1111-1111-111111111111'
    await db('nivaro_permissions').insert({ key: 'a.b', label: 'A', source: 'custom' })
    await db('nivaro_permission_grants').insert({
      permission_key: 'a.b',
      subject_kind: 'user',
      subject_id: sid
    })
    const perm = await db('nivaro_permissions').where({ key: 'a.b' }).first()
    expect(Boolean(perm.sensitive)).toBe(false)
    expect(Boolean(perm.default_all_roles)).toBe(false)
    const row = await db('nivaro_permission_grants').first()
    expect(row.effect).toBe('allow')
    expect(row.granted_at).toBeTruthy()
    await expect(
      db('nivaro_permission_grants').insert({
        permission_key: 'a.b',
        subject_kind: 'user',
        subject_id: sid
      })
    ).rejects.toThrow()
    await expect(
      db('nivaro_permissions').insert({ key: 'a.b', label: 'dup', source: 'custom' })
    ).rejects.toThrow()
  })

  it('adds the later columns to a catalog made by an earlier draft', async () => {
    await down(db)
    await db.schema.createTable('nivaro_permissions', (t) => {
      t.string('key', 160).notNullable()
      t.string('label', 200).notNullable()
    })
    await db('nivaro_permissions').insert({ key: 'old.one', label: 'Old' })
    await up(db)
    const row = await db('nivaro_permissions').where({ key: 'old.one' }).first()
    expect(Boolean(row.sensitive)).toBe(false)
    expect(row.registered_version).toBeNull()
    expect(Boolean(row.default_all_roles)).toBe(false)
  })

  it('adds nivaro_submission_forms.created_via_permission (nullable) when the table exists; down drops it', async () => {
    await down(db)
    await db.schema.dropTableIfExists('nivaro_submission_forms')
    // No forms table: nothing to add, no error.
    await up(db)
    expect(await db.schema.hasTable('nivaro_submission_forms')).toBe(false)
    await down(db)
    await db.schema.createTable('nivaro_submission_forms', (t) => {
      t.increments('id')
      t.string('name')
    })
    await db('nivaro_submission_forms').insert({ name: 'Older form' })
    await up(db)
    await up(db)
    expect(await db.schema.hasColumn('nivaro_submission_forms', 'created_via_permission')).toBe(
      true
    )
    // Every older form keeps NULL (unchanged behaviour).
    expect((await db('nivaro_submission_forms').first()).created_via_permission).toBeNull()
    await down(db)
    expect(await db.schema.hasColumn('nivaro_submission_forms', 'created_via_permission')).toBe(
      false
    )
    await db.schema.dropTable('nivaro_submission_forms')
    await up(db)
  })

  it('adds nivaro_webhooks.created_via_permission + created_by (nullable) when the table exists; down drops them', async () => {
    await down(db)
    await db.schema.dropTableIfExists('nivaro_webhooks')
    await up(db)
    expect(await db.schema.hasTable('nivaro_webhooks')).toBe(false)
    await down(db)
    await db.schema.createTable('nivaro_webhooks', (t) => {
      t.increments('id')
      t.string('name')
    })
    await db('nivaro_webhooks').insert({ name: 'Admin-made' })
    await up(db)
    await up(db)
    for (const col of ['created_via_permission', 'created_by'])
      expect(await db.schema.hasColumn('nivaro_webhooks', col)).toBe(true)
    // Every older webhook keeps NULL (unchanged: always sends).
    const row = await db('nivaro_webhooks').first()
    expect(row.created_via_permission).toBeNull()
    expect(row.created_by).toBeNull()
    await down(db)
    for (const col of ['created_via_permission', 'created_by'])
      expect(await db.schema.hasColumn('nivaro_webhooks', col)).toBe(false)
    await db.schema.dropTable('nivaro_webhooks')
    await up(db)
  })

  it('down drops both', async () => {
    await down(db)
    expect(await db.schema.hasTable('nivaro_permissions')).toBe(false)
    expect(await db.schema.hasTable('nivaro_permission_grants')).toBe(false)
    await down(db)
  })
})
