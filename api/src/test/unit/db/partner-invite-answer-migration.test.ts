import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/604_partner_invite_answer.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Migration 604: nivaro_partner_invites.answered_status, additive, nullable, guarded both ways.

sqliteCompat()

describe('migration 604: partner invite answer', () => {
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

  it('does nothing without the invites table', async () => {
    await up(db)
    expect(await db.schema.hasTable('nivaro_partner_invites')).toBe(false)
    await down(db)
  })

  it('adds a nullable column, re-runnable, and down removes it', async () => {
    await db.schema.createTable('nivaro_partner_invites', (t) => {
      t.increments('id')
      t.string('email', 320)
    })
    await db('nivaro_partner_invites').insert({ email: 'old@a.example' })
    await up(db)
    await up(db)
    expect(await db.schema.hasColumn('nivaro_partner_invites', 'answered_status')).toBe(true)
    expect((await db('nivaro_partner_invites').first()).answered_status).toBeNull()
    await db('nivaro_partner_invites').insert({ email: 'n@a.example', answered_status: 'sent' })
    await down(db)
    await down(db)
    expect(await db.schema.hasColumn('nivaro_partner_invites', 'answered_status')).toBe(false)
  })
})
