import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/607_partner_telemetry.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Migration 607: partner_org_id on the four telemetry stores + telemetry on partner workspaces,
// additive, nullable, guarded both ways, a missing table skipped.

sqliteCompat()

const ORG_TABLES = [
  'nivaro_rum_events',
  'nivaro_session_recordings',
  'nivaro_page_views',
  'nivaro_issue_occurrences'
]

describe('migration 607: partner telemetry', () => {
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

  it('skips a table that does not exist', async () => {
    await up(db)
    for (const t of [...ORG_TABLES, 'nivaro_partner_workspaces'])
      expect(await db.schema.hasTable(t)).toBe(false)
    await down(db)
  })

  it('adds partner_org_id to the four telemetry tables and telemetry to partner workspaces', async () => {
    for (const t of ORG_TABLES)
      await db.schema.createTable(t, (b) => {
        b.increments('id')
        b.string('note', 20)
      })
    await db.schema.createTable('nivaro_partner_workspaces', (b) => {
      b.uuid('workspace_id').primary()
      b.string('org_collection', 64)
    })
    for (const t of ORG_TABLES) await db(t).insert({ note: 'old' })
    await up(db)
    for (const t of ORG_TABLES) {
      expect(await db.schema.hasColumn(t, 'partner_org_id')).toBe(true)
      expect((await db(t).first()).partner_org_id).toBeNull()
    }
    expect(await db.schema.hasColumn('nivaro_partner_workspaces', 'telemetry')).toBe(true)
    await db('nivaro_partner_workspaces').insert({
      workspace_id: '11111111-1111-4111-8111-111111111111',
      org_collection: 'x',
      telemetry: JSON.stringify({ replay: 'off' })
    })
  })

  it('re-runnable', async () => {
    await up(db)
    await up(db)
    for (const t of ORG_TABLES) expect(await db.schema.hasColumn(t, 'partner_org_id')).toBe(true)
  })

  it('down removes them, re-runnable', async () => {
    await down(db)
    await down(db)
    for (const t of ORG_TABLES) expect(await db.schema.hasColumn(t, 'partner_org_id')).toBe(false)
    expect(await db.schema.hasColumn('nivaro_partner_workspaces', 'telemetry')).toBe(false)
  })
})
