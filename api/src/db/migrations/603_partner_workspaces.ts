import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Partner workspaces: an outside organisation's people sign in on a partner host and work only on
 * the records shared with their organisation (docs/superpowers/specs/2026-12-04-partner-workspaces-design.md).
 * Created on every install, each table skipped when it already exists. No foreign keys; user
 * columns are plain uuids.
 *
 *  - nivaro_workspaces.kind        internal (default; null = internal) | partner
 *  - nivaro_partner_workspaces     a partner workspace's settings, keyed by workspace_id: the
 *                                  collection whose rows are the organisations, the front-end
 *                                  origin, the second-factor rule, the partner role and branding
 *                                  (JSON)
 *  - nivaro_partner_hosts          the partner host names of a workspace (hostname unique), the
 *                                  public origin for mailed links, the SHA-256 of the edge proof
 *  - nivaro_partner_orgs           the organisations: one per linked item of the org collection
 *  - nivaro_partner_members        who belongs to which organisation (one organisation per person)
 *  - nivaro_partner_invites        invites (code stored as SHA-256 only, single use)
 *  - nivaro_partner_collections    the field view per collection (never '*'), the sharing field,
 *                                  child ownership and the partner transitions
 *  - nivaro_partner_shares         manual and code shares (field-driven shares are read live)
 *  - nivaro_partner_file_shares    files shared with partners (org_id null = every org that sees
 *                                  the record)
 *  - nivaro_partner_activity       partner activity, per organisation
 *  - nivaro_comments.partner_org_id  the organisation thread a comment belongs to (null = internal).
 *                                  No index: index changes on the replication publisher need the DBA.
 */
export async function up(knex: Knex): Promise<void> {
  if (
    (await knex.schema.hasTable('nivaro_workspaces')) &&
    !(await knex.schema.hasColumn('nivaro_workspaces', 'kind'))
  )
    await knex.schema.alterTable('nivaro_workspaces', (t) => {
      t.string('kind', 16).nullable().defaultTo('internal')
    })

  if (!(await knex.schema.hasTable('nivaro_partner_workspaces')))
    await knex.schema.createTable('nivaro_partner_workspaces', (t) => {
      t.uuid('workspace_id').primary()
      t.string('org_collection', 64).notNullable()
      t.string('frontend_origin', 300).nullable()
      t.string('second_factor', 16).notNullable().defaultTo('app_or_email')
      t.uuid('partner_role').nullable()
      longText(t, knex, 'branding').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.uuid('created_by').nullable()
    })

  if (!(await knex.schema.hasTable('nivaro_partner_hosts')))
    await knex.schema.createTable('nivaro_partner_hosts', (t) => {
      t.increments('id').primary()
      t.uuid('workspace_id').notNullable()
      t.string('hostname', 253).notNullable()
      t.string('origin', 300).nullable()
      t.string('proof_hash', 64).nullable()
      t.string('status', 16).notNullable().defaultTo('pending')
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.uuid('created_by').nullable()
      t.unique(['hostname'], { indexName: 'ux_nivaro_partner_hosts_hostname' })
    })

  if (!(await knex.schema.hasTable('nivaro_partner_orgs')))
    await knex.schema.createTable('nivaro_partner_orgs', (t) => {
      t.uuid('id').primary()
      t.uuid('workspace_id').notNullable()
      t.string('linked_item', 64).notNullable()
      t.string('name', 200).notNullable()
      longText(t, knex, 'email_domains').nullable()
      t.string('status', 16).notNullable().defaultTo('active')
      t.uuid('created_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.unique(['workspace_id', 'linked_item'], { indexName: 'ux_nivaro_partner_orgs_item' })
    })

  if (!(await knex.schema.hasTable('nivaro_partner_members')))
    await knex.schema.createTable('nivaro_partner_members', (t) => {
      t.uuid('user_id').primary()
      t.uuid('org_id').notNullable()
      t.boolean('is_org_admin').notNullable().defaultTo(false)
      t.string('status', 16).notNullable().defaultTo('pending')
      t.dateTime('setup_until').nullable()
      // The emailed sign-in code is this person's second factor (core members; the workspace's
      // second-factor rule may still refuse it).
      t.boolean('email_factor').notNullable().defaultTo(false)
      t.uuid('invited_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.index(['org_id'], 'ix_nivaro_partner_members_org')
    })

  if (
    (await knex.schema.hasTable('nivaro_partner_members')) &&
    !(await knex.schema.hasColumn('nivaro_partner_members', 'email_factor'))
  )
    await knex.schema.alterTable('nivaro_partner_members', (t) => {
      t.boolean('email_factor').notNullable().defaultTo(false)
    })

  if (!(await knex.schema.hasTable('nivaro_partner_invites')))
    await knex.schema.createTable('nivaro_partner_invites', (t) => {
      t.increments('id').primary()
      t.uuid('org_id').notNullable()
      t.string('email', 320).notNullable()
      t.string('code_hash', 64).notNullable()
      t.dateTime('expires_at').notNullable()
      t.dateTime('used_at').nullable()
      t.dateTime('revoked_at').nullable()
      t.boolean('needs_staff_approval').notNullable().defaultTo(false)
      t.uuid('approved_by').nullable()
      t.uuid('invited_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.unique(['code_hash'], { indexName: 'ux_nivaro_partner_invites_code' })
      t.index(['org_id'], 'ix_nivaro_partner_invites_org')
    })

  if (!(await knex.schema.hasTable('nivaro_partner_collections')))
    await knex.schema.createTable('nivaro_partner_collections', (t) => {
      t.increments('id').primary()
      t.uuid('workspace_id').notNullable()
      t.string('collection', 64).notNullable()
      longText(t, knex, 'readable_fields').nullable()
      longText(t, knex, 'writable_fields').nullable()
      longText(t, knex, 'filterable_fields').nullable()
      t.boolean('may_create').notNullable().defaultTo(false)
      t.string('share_field', 64).nullable()
      t.string('share_field_may', 8).notNullable().defaultTo('read')
      t.string('owner_field', 64).nullable()
      t.string('parent_field', 64).nullable()
      longText(t, knex, 'transitions').nullable()
      t.string('form_layout', 64).nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.unique(['workspace_id', 'collection'], { indexName: 'ux_nivaro_partner_collections_ws' })
    })

  if (!(await knex.schema.hasTable('nivaro_partner_shares')))
    await knex.schema.createTable('nivaro_partner_shares', (t) => {
      t.increments('id').primary()
      t.string('collection', 64).notNullable()
      t.string('item', 64).notNullable()
      t.uuid('org_id').notNullable()
      t.string('may', 8).notNullable()
      t.string('source', 8).notNullable()
      t.string('source_ref', 200).nullable()
      t.dateTime('expires_at').nullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.unique(['collection', 'item', 'org_id', 'source'], {
        indexName: 'ux_nivaro_partner_shares_src'
      })
      t.index(['org_id', 'collection'], 'ix_nivaro_partner_shares_org')
    })

  if (!(await knex.schema.hasTable('nivaro_partner_file_shares')))
    await knex.schema.createTable('nivaro_partner_file_shares', (t) => {
      t.increments('id').primary()
      t.string('collection', 64).notNullable()
      t.string('item', 64).notNullable()
      t.uuid('file_id').notNullable()
      t.uuid('org_id').nullable()
      t.string('source', 16).notNullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.index(['collection', 'item'], 'ix_nivaro_partner_file_shares_rec')
      t.index(['file_id'], 'ix_nivaro_partner_file_shares_file')
    })

  if (!(await knex.schema.hasTable('nivaro_partner_activity')))
    await knex.schema.createTable('nivaro_partner_activity', (t) => {
      t.bigIncrements('id').primary()
      t.uuid('org_id').notNullable()
      t.uuid('user_id').nullable()
      t.string('action', 48).notNullable()
      t.string('collection', 64).nullable()
      t.string('item', 64).nullable()
      longText(t, knex, 'detail').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.index(['org_id', 'created_at'], 'ix_nivaro_partner_activity_org')
    })

  if (
    (await knex.schema.hasTable('nivaro_comments')) &&
    !(await knex.schema.hasColumn('nivaro_comments', 'partner_org_id'))
  )
    await knex.schema.alterTable('nivaro_comments', (t) => {
      t.uuid('partner_org_id').nullable()
    })
}

/**
 * Development and test use only: never run on production. It drops columns on tables that are
 * published replication articles there (nivaro_comments, nivaro_workspaces: DROP COLUMN fails on a
 * publisher), and with `kind` gone every partner workspace reads as an internal one.
 */
export async function down(knex: Knex): Promise<void> {
  if (
    (await knex.schema.hasTable('nivaro_comments')) &&
    (await knex.schema.hasColumn('nivaro_comments', 'partner_org_id'))
  )
    await knex.schema.alterTable('nivaro_comments', (t) => {
      t.dropColumn('partner_org_id')
    })
  for (const table of [
    'nivaro_partner_activity',
    'nivaro_partner_file_shares',
    'nivaro_partner_shares',
    'nivaro_partner_collections',
    'nivaro_partner_invites',
    'nivaro_partner_members',
    'nivaro_partner_orgs',
    'nivaro_partner_hosts',
    'nivaro_partner_workspaces'
  ])
    await knex.schema.dropTableIfExists(table)
  if (
    (await knex.schema.hasTable('nivaro_workspaces')) &&
    (await knex.schema.hasColumn('nivaro_workspaces', 'kind'))
  )
    await knex.schema.alterTable('nivaro_workspaces', (t) => {
      t.dropColumn('kind')
    })
}
