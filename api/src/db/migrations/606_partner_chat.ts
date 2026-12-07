import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'

/**
 * Partner chat (docs/superpowers/specs/2026-12-07-vendor-portal-chat-insights-design.md, part A).
 * Created on every install, each table skipped when it already exists. No foreign keys; user and
 * organisation columns are plain uuids.
 *
 *  - nivaro_chat_outside_rooms        one row per "outside" chat room: an ordinary private
 *                                     nivaro_chat_channels row (key `out-<12 hex>`, room
 *                                     `ch:out-<12 hex>`) tagged with the partner organisation it
 *                                     belongs to and its kind (outside_dm | outside_group |
 *                                     outside_team | org_team). `unique_key` makes the room unique
 *                                     where it must be (one DM per pair per org, one team room per
 *                                     org): dm `dm:<ORG>:<A>:<B>`, team `team:<ORG>`, own-team
 *                                     `orgteam:<ORG>`, a group = its room key. One NOT NULL unique
 *                                     column instead of a filtered unique (SQL Server allows one
 *                                     NULL in a plain unique).
 *  - nivaro_partner_team_staff        staff an admin added to an organisation's team room, beside
 *                                     the admins switched visible
 *  - nivaro_partner_staff_visibility  per admin: shown to partner people (presence, people list,
 *                                     team rooms). Never a column on nivaro_users (EFP production
 *                                     replicates that table).
 *  - nivaro_partner_presence          a partner person's heartbeat (online / idle / last active),
 *                                     kept apart from the user_presence collection so no generic
 *                                     read (items, GraphQL, profile) can list vendor people; read
 *                                     only through services/partner/presence.ts and the filtered
 *                                     staff Online list. No organisation column: the organisation
 *                                     is always read from nivaro_partner_members.
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_chat_outside_rooms')))
    await knex.schema.createTable('nivaro_chat_outside_rooms', (t) => {
      t.increments('id').primary()
      t.string('room', 200).notNullable()
      t.integer('channel_id').notNullable()
      t.uuid('partner_org_id').notNullable()
      t.string('kind', 16).notNullable()
      t.string('unique_key', 200).notNullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['room'], { indexName: 'ux_chat_outside_rooms_room' })
      t.unique(['unique_key'], { indexName: 'ux_chat_outside_rooms_unique_key' })
      t.index(['partner_org_id'], 'ix_chat_outside_rooms_org')
    })

  if (!(await knex.schema.hasTable('nivaro_partner_team_staff')))
    await knex.schema.createTable('nivaro_partner_team_staff', (t) => {
      t.increments('id').primary()
      t.uuid('partner_org_id').notNullable()
      t.uuid('user_id').notNullable()
      t.uuid('added_by').nullable()
      t.dateTime('added_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['partner_org_id', 'user_id'], { indexName: 'ux_partner_team_staff_org_user' })
    })

  if (!(await knex.schema.hasTable('nivaro_partner_staff_visibility')))
    await knex.schema.createTable('nivaro_partner_staff_visibility', (t) => {
      t.uuid('user_id').primary()
      t.boolean('visible').notNullable().defaultTo(false)
      t.uuid('set_by').nullable()
      t.dateTime('set_at').notNullable().defaultTo(utcNow(knex))
    })

  if (!(await knex.schema.hasTable('nivaro_partner_presence')))
    await knex.schema.createTable('nivaro_partner_presence', (t) => {
      t.uuid('user_id').primary()
      t.boolean('is_online').notNullable().defaultTo(false)
      t.boolean('is_idle').notNullable().defaultTo(false)
      t.dateTime('last_seen').nullable()
      t.dateTime('last_active').nullable()
      t.dateTime('last_input').nullable()
      t.string('display_name', 255).nullable()
      t.index(['last_seen'], 'ix_partner_presence_last_seen')
    })
}

/** Development and test use only. */
export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'nivaro_partner_presence',
    'nivaro_partner_staff_visibility',
    'nivaro_partner_team_staff',
    'nivaro_chat_outside_rooms'
  ])
    if (await knex.schema.hasTable(table)) await knex.schema.dropTable(table)
}
