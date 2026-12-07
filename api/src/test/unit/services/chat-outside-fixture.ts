import type { Knex } from 'knex'
import { up as up541 } from '../../../db/migrations/541_legacy_chat_tables.js'
import { up as up606 } from '../../../db/migrations/606_partner_chat.js'
import * as fx from './partner-fixture.js'

/** The partner fixture (one partner workspace, orgs A and B, Ann (A, active), A2 (A, disabled),
 *  Bob (B), staff Sam) plus chat tables, roles and migration 606, for the partner chat tests.
 *  Not a test file. */

export * from './partner-fixture.js'

export const ADMIN_ROLE = '90000000-0000-4000-8000-0000000000ad'
export const STAFF_ROLE = '90000000-0000-4000-8000-0000000000aa'
export const ADMIN = 'd0000000-0000-4000-8000-0000000000ad'
export const ADMIN2 = 'd0000000-0000-4000-8000-0000000000a2'
export const STAFF2 = 'c0000000-0000-4000-8000-0000000000f2'
export const MACHINE = 'e0000000-0000-4000-8000-0000000000e1'
export const USER_A3 = 'a0000000-0000-4000-8000-0000000000a3'

export async function chatFixtureDb(): Promise<Knex> {
  const d = await fx.fixtureDb()
  await d.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.string('name')
    t.boolean('admin_access').defaultTo(false)
  })
  await d.schema.alterTable('nivaro_users', (t) => {
    t.uuid('role')
    t.string('status').defaultTo('active')
    t.string('account_kind')
    t.string('title')
  })
  await d.schema.createTable('nivaro_chat_channels', (t) => {
    t.increments('id').primary()
    t.string('key', 100).notNullable().unique()
    t.string('name', 255).notNullable()
    t.string('topic', 500)
    t.string('visibility', 20).notNullable().defaultTo('open')
    t.uuid('role')
    t.uuid('created_by')
    t.boolean('is_archived').notNullable().defaultTo(false)
    t.boolean('is_direct').notNullable().defaultTo(false)
    t.boolean('announce').defaultTo(false)
    t.text('links')
    t.text('default_roles')
    t.string('mention_policy', 16)
    t.timestamp('created_at')
  })
  await d.schema.createTable('nivaro_chat_memberships', (t) => {
    t.increments('id').primary()
    t.uuid('user').notNullable()
    t.string('room', 200).notNullable()
    t.timestamp('joined_at')
    t.timestamp('last_read_at')
    t.boolean('is_muted').notNullable().defaultTo(false)
    t.timestamp('archived_at')
    t.unique(['user', 'room'])
  })
  await up541(d)
  await d.schema.createTable('nivaro_chat_message_history', (t) => {
    t.increments('id').primary()
    t.integer('message_id')
    t.integer('version')
    t.text('text')
    t.text('attachments')
    t.dateTime('changed_at')
    t.uuid('changed_by')
    t.string('reason', 16)
  })
  await d.schema.alterTable('nivaro_files', (t) => {
    t.uuid('uploaded_by')
  })
  await d.schema.createTable('nivaro_chat_reactions', (t) => {
    t.increments('id').primary()
    t.integer('message_id')
    t.uuid('user')
    t.string('emoji', 64)
  })
  await d.schema.createTable('nivaro_chat_pins', (t) => {
    t.increments('id').primary()
    t.string('room')
    t.integer('message_id')
  })
  await d.schema.createTable('user_presence', (t) => {
    t.increments('id')
    t.uuid('user_id').notNullable().unique()
    t.string('display_name', 255)
    t.string('role_name', 255)
    t.string('current_path', 255)
    t.string('typing_room', 255)
    t.string('app', 50)
    t.dateTime('last_seen')
    t.boolean('is_online').notNullable().defaultTo(false)
    t.boolean('is_idle').notNullable().defaultTo(false)
    t.dateTime('last_active')
    t.dateTime('last_input')
  })
  await d.schema.createTable('nivaro_settings', (t) => {
    t.increments('id').primary()
    t.string('project_name')
  })
  await d('nivaro_settings').insert({ id: 1, project_name: 'EFP' })
  await up606(d)
  await d('nivaro_roles').insert([
    { id: ADMIN_ROLE, name: 'Admin', admin_access: true },
    { id: STAFF_ROLE, name: 'Staff', admin_access: false }
  ])
  await d('nivaro_users').where({ id: fx.STAFF }).update({ role: STAFF_ROLE })
  await d('nivaro_users').insert([
    { id: ADMIN, first_name: 'Ada', last_name: 'Admin', role: ADMIN_ROLE, status: 'active' },
    { id: ADMIN2, first_name: 'Abe', last_name: 'Admin', role: ADMIN_ROLE, status: 'active' },
    { id: STAFF2, first_name: 'Tia', last_name: 'Staff', role: STAFF_ROLE, status: 'active' },
    {
      id: MACHINE,
      first_name: 'Bot',
      last_name: 'Machine',
      role: ADMIN_ROLE,
      status: 'active',
      account_kind: 'machine'
    },
    { id: fx.USER_A2, first_name: 'Al', last_name: 'Acme', status: 'active' },
    { id: USER_A3, first_name: 'Amy', last_name: 'Acme', status: 'active' }
  ])
  await d('nivaro_partner_members').insert({
    user_id: USER_A3,
    org_id: fx.ORG_A,
    status: 'active',
    is_org_admin: false
  })
  return d
}

/** A plain staff / partner user object for canSeeRoom and the send paths. */
export function asUser(id: string, role: string | null = null) {
  return { id, role, first_name: 'X', last_name: 'Y' } as never
}
