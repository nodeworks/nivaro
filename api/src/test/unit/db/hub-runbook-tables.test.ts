import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down as down594, up as up594 } from '../../../db/migrations/594_hub_runbooks.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

sqliteCompat()

// Migration 594 (Hub runbooks): nivaro_hub_runbooks + nivaro_hub_runbook_runs. Guarded, additive.

describe('migration 594: hub runbooks', () => {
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

  it('creates both tables once, safe to run twice; down drops them', async () => {
    await up594(db)
    await up594(db)
    expect(await db.schema.hasTable('nivaro_hub_runbooks')).toBe(true)
    expect(await db.schema.hasTable('nivaro_hub_runbook_runs')).toBe(true)
    await db('nivaro_hub_runbooks').insert({ key: 'flush', name: 'Flush' })
    const rb = await db('nivaro_hub_runbooks').first()
    expect(rb).toMatchObject({ cooldown_minutes: 5, max_per_hour: 6, rev: 1 })
    await expect(
      db('nivaro_hub_runbooks').insert({ key: 'flush', name: 'Again' })
    ).rejects.toThrow()
    await db('nivaro_hub_runbook_runs').insert({
      runbook_key: 'flush',
      runbook_name: 'Flush',
      app_id: 1,
      environment_id: 2,
      status: 'running'
    })
    expect((await db('nivaro_hub_runbook_runs').first()).step_index).toBe(0)
    await down594(db)
    expect(await db.schema.hasTable('nivaro_hub_runbooks')).toBe(false)
    expect(await db.schema.hasTable('nivaro_hub_runbook_runs')).toBe(false)
  })
})
