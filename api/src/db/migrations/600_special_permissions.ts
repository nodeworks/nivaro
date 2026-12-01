import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Special permissions: named permissions granted to roles and switched on or off per person.
 * Created on every install, each table skipped when it already exists. No foreign keys.
 *
 *  - nivaro_permissions        the catalog: key, label, description, what it unlocks, where it
 *                              came from (core | extension | custom), retired_at for a
 *                              code-defined key no longer registered (its grants stay),
 *                              seeded_at once the first seed has run on this database,
 *                              sensitive = code marks it as one to give with care (shown as such),
 *                              registered_version = the Nivaro version that last registered it (an
 *                              older process never retires a key a newer one registered)
 *  - nivaro_permission_grants  who holds what: subject_kind role | user, effect allow | deny
 *                              (deny only for a user), expires_at (user only), one row per
 *                              permission + subject
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_permissions'))) {
    await knex.schema.createTable('nivaro_permissions', (t) => {
      t.string('key', 160).notNullable().unique('ux_nivaro_permissions_key')
      t.string('label', 200).notNullable()
      longText(t, knex, 'description').nullable()
      longText(t, knex, 'unlocks').nullable()
      t.string('source', 16).notNullable().defaultTo('custom')
      t.string('extension_id', 100).nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.uuid('created_by').nullable()
      t.dateTime('retired_at').nullable()
      t.dateTime('seeded_at').nullable()
      t.boolean('sensitive').notNullable().defaultTo(false)
      t.string('registered_version', 32).nullable()
    })
  } else {
    // A database that ran an earlier draft of this migration (unreleased) gets the columns too.
    if (!(await knex.schema.hasColumn('nivaro_permissions', 'sensitive')))
      await knex.schema.alterTable('nivaro_permissions', (t) => {
        t.boolean('sensitive').notNullable().defaultTo(false)
      })
    if (!(await knex.schema.hasColumn('nivaro_permissions', 'registered_version')))
      await knex.schema.alterTable('nivaro_permissions', (t) => {
        t.string('registered_version', 32).nullable()
      })
  }

  if (!(await knex.schema.hasTable('nivaro_permission_grants'))) {
    await knex.schema.createTable('nivaro_permission_grants', (t) => {
      t.increments('id').primary()
      t.string('permission_key', 160).notNullable()
      t.string('subject_kind', 8).notNullable()
      t.uuid('subject_id').notNullable()
      t.string('effect', 8).notNullable().defaultTo('allow')
      t.dateTime('expires_at').nullable()
      t.uuid('granted_by').nullable()
      t.dateTime('granted_at').nullable().defaultTo(utcNow(knex))
      longText(t, knex, 'note').nullable()
      t.unique(['permission_key', 'subject_kind', 'subject_id'], {
        indexName: 'ux_nivaro_permission_grants_subject'
      })
      t.index(['subject_kind', 'subject_id'], 'ix_nivaro_permission_grants_holder')
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('nivaro_permission_grants')
  await knex.schema.dropTableIfExists('nivaro_permissions')
}
