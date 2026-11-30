import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Nivaro Hub disaster recovery (Hub program 2, idea 22): the Hub's OWN backups, restore drills,
 * standby and fencing. Created on every install, used only in hub mode. No foreign keys; each
 * table is skipped when it already exists.
 *
 *  - nivaro_hub_dr_runs   one row per self-backup, drill, standby restore, promotion or fence:
 *                         status, where the file went (never a secret), its size and sha256, the
 *                         manifest (version, ledger hash, table counts), result notes, error
 *  - nivaro_hub_dr_state  ONE row (id 1): this Hub's epoch, its role override (promoted |
 *                         fenced), the fence evidence, what it knows of its peer (the standby it
 *                         saw pulling, or the primary it pulls from) and the standby's last
 *                         restore. Never in a backup: a standby keeps its own.
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_hub_dr_runs'))) {
    await knex.schema.createTable('nivaro_hub_dr_runs', (t) => {
      t.increments('id').primary()
      t.string('kind', 16).notNullable()
      t.string('status', 16).notNullable().defaultTo('running')
      t.string('started_via', 16).notNullable().defaultTo('person')
      t.uuid('started_by').nullable()
      t.string('file_name', 200).nullable()
      longText(t, knex, 'target').nullable()
      t.bigInteger('bytes').nullable()
      t.string('sha256', 64).nullable()
      longText(t, knex, 'manifest').nullable()
      longText(t, knex, 'result').nullable()
      t.string('error', 1000).nullable()
      t.string('source', 255).nullable()
      t.dateTime('started_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('finished_at').nullable()
      t.dateTime('heartbeat_at').nullable()
      t.dateTime('deleted_at').nullable()
      t.index(['kind', 'status'], 'ix_nivaro_hub_dr_runs_kind')
    })
  }

  if (!(await knex.schema.hasTable('nivaro_hub_dr_state'))) {
    await knex.schema.createTable('nivaro_hub_dr_state', (t) => {
      t.integer('id').primary()
      t.integer('epoch').notNullable().defaultTo(1)
      t.string('override', 16).nullable()
      t.dateTime('override_at').nullable()
      t.uuid('override_by').nullable()
      t.integer('fence_epoch').nullable()
      t.string('fence_note', 500).nullable()
      t.string('peer_origin', 255).nullable()
      t.dateTime('peer_seen_at').nullable()
      t.integer('peer_epoch').nullable()
      t.string('peer_role', 16).nullable()
      t.string('peer_restored', 200).nullable()
      t.dateTime('primary_ok_at').nullable()
      t.dateTime('primary_down_since').nullable()
      t.string('last_feed_error', 500).nullable()
      t.string('restored_name', 200).nullable()
      t.dateTime('restored_created_at').nullable()
      t.dateTime('restored_at').nullable()
      longText(t, knex, 'restored_summary').nullable()
      // After a promotion: every scheduled job and boot heal waits until an admin releases it.
      t.dateTime('held_at').nullable()
      t.string('held_note', 500).nullable()
      // Standby pulls / restores failed in a row (an issue + banner from DR_FAIL_ALERT on).
      t.integer('fail_streak').notNullable().defaultTo(0)
      // A peer answered "primary" with a lower epoch (split brain): issue + banner, fence retried.
      t.dateTime('split_brain_at').nullable()
      t.string('split_brain_note', 500).nullable()
      // The last peer question (self-fence / split-brain watch): when, and why it failed.
      t.dateTime('peer_checked_at').nullable()
      t.string('peer_error', 500).nullable()
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('nivaro_hub_dr_state')
  await knex.schema.dropTableIfExists('nivaro_hub_dr_runs')
}
