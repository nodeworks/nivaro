import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/601_mailbox_connections.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Connected mailboxes (migration 601): guarded, additive, re-runnable; one row per mailbox,
// one claim per message key per connection.

sqliteCompat()

const CONN_COLS = [
  'id',
  'mailbox_address',
  'connected_user',
  'connected_at',
  'created_by',
  'refresh_token',
  'delta_link',
  'read_from',
  'last_read_at',
  'last_error',
  'last_error_at',
  'error_notified_at',
  'enabled',
  'auth_mode',
  'read_after',
  'created_at',
  'updated_at'
]
const MSG_COLS = [
  'id',
  'connection_id',
  'message_key',
  'imid_key',
  'received_at',
  'claimed_at',
  'delivered_at',
  'attempts',
  'retry_id',
  'failed_at',
  'first_down_at'
]

describe('migration 601: connected mailboxes', () => {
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

  it('creates both tables with the listed columns; a second run is a no-op', async () => {
    await up(db)
    await up(db)
    for (const c of CONN_COLS)
      expect(await db.schema.hasColumn('nivaro_mailbox_connections', c)).toBe(true)
    for (const c of MSG_COLS)
      expect(await db.schema.hasColumn('nivaro_mailbox_messages', c)).toBe(true)
  })

  it('defaults: enabled, auth_mode connected; one row per mailbox address', async () => {
    await db('nivaro_mailbox_connections').insert({ mailbox_address: 'a@example.com' })
    const row = await db('nivaro_mailbox_connections').first()
    expect(Boolean(row.enabled)).toBe(true)
    expect(row.auth_mode).toBe('connected')
    await expect(
      db('nivaro_mailbox_connections').insert({ mailbox_address: 'a@example.com' })
    ).rejects.toThrow()
  })

  it('one claim per message key per connection', async () => {
    await db('nivaro_mailbox_messages').insert({ connection_id: 1, message_key: 'k1' })
    await db('nivaro_mailbox_messages').insert({ connection_id: 2, message_key: 'k1' })
    await expect(
      db('nivaro_mailbox_messages').insert({ connection_id: 1, message_key: 'k1' })
    ).rejects.toThrow()
  })

  it('adds auth_mode / the retry columns to tables from an earlier draft', async () => {
    await db.schema.alterTable('nivaro_mailbox_connections', (t) => t.dropColumn('auth_mode'))
    for (const c of ['attempts', 'retry_id', 'failed_at'])
      await db.schema.alterTable('nivaro_mailbox_messages', (t) => t.dropColumn(c))
    await up(db)
    expect(await db.schema.hasColumn('nivaro_mailbox_connections', 'auth_mode')).toBe(true)
    for (const c of ['attempts', 'retry_id', 'failed_at'])
      expect(await db.schema.hasColumn('nivaro_mailbox_messages', c)).toBe(true)
  })

  it('down drops both tables, and up after down works', async () => {
    await down(db)
    expect(await db.schema.hasTable('nivaro_mailbox_connections')).toBe(false)
    expect(await db.schema.hasTable('nivaro_mailbox_messages')).toBe(false)
    await up(db)
    expect(await db.schema.hasTable('nivaro_mailbox_connections')).toBe(true)
  })
})
