import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { up as up542 } from '../../../db/migrations/542_hub_tables.js'
import { down as down588, up as up588 } from '../../../db/migrations/588_hub_extra_hostnames.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

sqliteCompat()

// Migration 588 (full domains): nivaro_hub_environments.extra_hostnames, a JSON list of names that
// redirect to the environment's main name. Guarded and additive.

describe('migration 588: hub environments extra_hostnames', () => {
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

  it('does nothing before the hub tables exist', async () => {
    await up588(db)
    expect(await db.schema.hasTable('nivaro_hub_environments')).toBe(false)
  })

  it('adds the column once, nullable, and is safe to run twice; down drops it', async () => {
    await up542(db)
    await up588(db)
    await up588(db)
    expect(await db.schema.hasColumn('nivaro_hub_environments', 'extra_hostnames')).toBe(true)
    const [appId] = await db('nivaro_hub_apps').insert({ key: 'demo', name: 'Demo' })
    await db('nivaro_hub_environments').insert({
      app_id: appId,
      key: 'production',
      base_url: 'https://nivaro.dev'
    })
    expect((await db('nivaro_hub_environments').first('extra_hostnames')).extra_hostnames).toBe(
      null
    )
    await down588(db)
    expect(await db.schema.hasColumn('nivaro_hub_environments', 'extra_hostnames')).toBe(false)
  })
})
