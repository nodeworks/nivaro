import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { down, up } from '../../../db/migrations/606_partner_chat.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

// Migration 606: partner chat tables (outside rooms, team-room staff, staff visibility).

sqliteCompat()

const ORG = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const TABLES = [
  'nivaro_chat_outside_rooms',
  'nivaro_partner_team_staff',
  'nivaro_partner_staff_visibility',
  'nivaro_partner_presence'
]

describe('migration 606: partner chat', () => {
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

  it('creates the four tables, re-runnable', async () => {
    await up(db)
    await up(db)
    for (const t of TABLES) expect(await db.schema.hasTable(t)).toBe(true)
  })

  it('unique_key refuses a second team room for one org', async () => {
    const row = (room: string) => ({
      room,
      channel_id: 1,
      partner_org_id: ORG,
      kind: 'outside_team',
      unique_key: `team:${ORG.toUpperCase()}`,
      created_at: new Date()
    })
    await db('nivaro_chat_outside_rooms').insert(row('ch:out-000000000001'))
    await expect(
      db('nivaro_chat_outside_rooms').insert(row('ch:out-000000000002'))
    ).rejects.toThrow()
  })

  it('room key is unique', async () => {
    await expect(
      db('nivaro_chat_outside_rooms').insert({
        room: 'ch:out-000000000001',
        channel_id: 2,
        partner_org_id: ORG,
        kind: 'outside_group',
        unique_key: 'other',
        created_at: new Date()
      })
    ).rejects.toThrow()
  })

  it('team staff unique per org+user', async () => {
    const row = { partner_org_id: ORG, user_id: USER, added_at: new Date() }
    await db('nivaro_partner_team_staff').insert(row)
    await expect(db('nivaro_partner_team_staff').insert(row)).rejects.toThrow()
  })

  it('visibility defaults to false', async () => {
    await db('nivaro_partner_staff_visibility').insert({ user_id: USER, set_at: new Date() })
    const r = await db('nivaro_partner_staff_visibility').where({ user_id: USER }).first()
    expect(Boolean(r.visible)).toBe(false)
  })

  it('down drops all four, re-runnable', async () => {
    await down(db)
    await down(db)
    for (const t of TABLES) expect(await db.schema.hasTable(t)).toBe(false)
  })
})
