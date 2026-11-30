import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up as up546 } from '../../../db/migrations/546_hub_stack_settings.js'
import { down as down591, up as up591 } from '../../../db/migrations/591_hub_upkeep_registries.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

sqliteCompat()

const UPKEEP = [
  'id',
  'driver_id',
  'auto_reboot',
  'window_ranges',
  'window_tz',
  'host_status',
  'host_checked_at',
  'reboot_needed_since',
  'updated_by',
  'created_at',
  'updated_at'
]
const REGISTRIES = [
  'id',
  'driver_id',
  'registry',
  'kind',
  'username',
  'secret',
  'repositories',
  'connection_id',
  'region',
  'token_sealed',
  'token_expires_at',
  'last_check_at',
  'last_check',
  'created_by',
  'created_at',
  'updated_at'
]

describe('migration 591: location upkeep, registry credentials, stack image repository', () => {
  let db: Knex
  beforeAll(() => {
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

  it('creates both tables before the stack settings table exists', async () => {
    await up591(db)
    for (const c of UPKEEP)
      expect(await db.schema.hasColumn('nivaro_hub_location_upkeep', c), c).toBe(true)
    for (const c of REGISTRIES)
      expect(await db.schema.hasColumn('nivaro_hub_registry_credentials', c), c).toBe(true)
  })

  it('adds the image repository column once stack settings exist, and is safe to run twice', async () => {
    await up546(db)
    await up591(db)
    await up591(db)
    expect(await db.schema.hasColumn('nivaro_hub_stack_settings', 'image_repository')).toBe(true)
  })

  it('one upkeep row per driver, one credential per driver and registry', async () => {
    await db('nivaro_hub_location_upkeep').insert({ driver_id: 1 })
    await expect(db('nivaro_hub_location_upkeep').insert({ driver_id: 1 })).rejects.toThrow()
    const row = (await db('nivaro_hub_location_upkeep').first()) as Record<string, unknown>
    expect(Boolean(row.auto_reboot)).toBe(false)
    const cred = { driver_id: 1, registry: 'a.io', kind: 'basic', repositories: '[]' }
    await db('nivaro_hub_registry_credentials').insert(cred)
    await db('nivaro_hub_registry_credentials').insert({ ...cred, driver_id: 2 })
    await expect(db('nivaro_hub_registry_credentials').insert(cred)).rejects.toThrow()
  })

  it('rolls back cleanly', async () => {
    await down591(db)
    expect(await db.schema.hasTable('nivaro_hub_location_upkeep')).toBe(false)
    expect(await db.schema.hasTable('nivaro_hub_registry_credentials')).toBe(false)
    expect(await db.schema.hasColumn('nivaro_hub_stack_settings', 'image_repository')).toBe(false)
  })
})
