import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up as up542 } from '../../../db/migrations/542_hub_tables.js'
import { up as up544 } from '../../../db/migrations/544_hub_databases.js'
import { down as down587, up as up587 } from '../../../db/migrations/587_hub_location_builds.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

sqliteCompat()

const COLUMNS = [
  'id',
  'key',
  'connection_id',
  'kind',
  'driver_id',
  'status',
  'plan',
  'plan_hash',
  'made',
  'steps',
  'error_code',
  'error_text',
  'heartbeat_at',
  'created_by',
  'created_at',
  'updated_at'
]

describe('migration 587: hub location builds + location_build_id columns', () => {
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

  it('creates the table with every column before the owner tables exist', async () => {
    await up587(db)
    for (const c of COLUMNS) {
      expect(await db.schema.hasColumn('nivaro_hub_location_builds', c), c).toBe(true)
    }
  })

  it('adds the owner columns once the hub tables exist, and is safe to run twice', async () => {
    await up542(db)
    await up544(db)
    await up587(db)
    await up587(db)
    expect(await db.schema.hasColumn('nivaro_hub_drivers', 'location_build_id')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_hub_db_servers', 'location_build_id')).toBe(true)
  })

  it('keeps the key unique', async () => {
    const row = {
      key: 'k1',
      connection_id: 1,
      kind: 'build',
      status: 'planned',
      plan: '{}',
      plan_hash: 'h',
      made: '{}',
      steps: '[]'
    }
    await db('nivaro_hub_location_builds').insert(row)
    await expect(db('nivaro_hub_location_builds').insert(row)).rejects.toThrow()
  })

  it('down drops only what it made', async () => {
    await down587(db)
    expect(await db.schema.hasTable('nivaro_hub_location_builds')).toBe(false)
    expect(await db.schema.hasColumn('nivaro_hub_drivers', 'location_build_id')).toBe(false)
    expect(await db.schema.hasColumn('nivaro_hub_db_servers', 'location_build_id')).toBe(false)
    expect(await db.schema.hasTable('nivaro_hub_drivers')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_hub_drivers', 'name')).toBe(true)
  })
})
