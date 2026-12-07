import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/605_partner_comment_reply_to.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Migration 605: nivaro_comments.reply_to, additive, nullable, guarded both ways.

sqliteCompat()

describe('migration 605: partner comment reply_to', () => {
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
    expect(await db.schema.hasTable('nivaro_comments')).toBe(false)
    await down(db)
  })

  it('adds a nullable column, re-runnable, and down removes it', async () => {
    await db.schema.createTable('nivaro_comments', (t) => {
      t.increments('id')
      t.string('text', 320)
    })
    await db('nivaro_comments').insert({ text: 'old' })
    await up(db)
    await up(db)
    expect(await db.schema.hasColumn('nivaro_comments', 'reply_to')).toBe(true)
    expect((await db('nivaro_comments').first()).reply_to).toBeNull()
    await db('nivaro_comments').insert({ text: 'n', reply_to: 'c1' })
    await down(db)
    await down(db)
    expect(await db.schema.hasColumn('nivaro_comments', 'reply_to')).toBe(false)
  })
})
