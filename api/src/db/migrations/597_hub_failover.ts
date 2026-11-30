import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'

/**
 * Nivaro Hub failover between two deploy locations (Hub program 2, idea 13). Created on every
 * install, used only in hub mode (HUB=on). No foreign keys; additive and guarded. Figures, ids,
 * names and notes only — never a secret. Design: docs/superpowers/specs/2026-11-30-hubx-failover-design.md
 *
 *  - nivaro_hub_standbys   one row per environment that has (or had) a standby:
 *      environment_id        int, unique
 *      app_id                int
 *      status                string(16)  planned | setting_up | ready | degraded | failing_over |
 *                                        failed_over | removing | removed
 *      placement_id          int?   the standby placement (a dedicated Docker placement)
 *      driver_id             int?   its driver (the standby deploy location's driver)
 *      stack                 string(64)?  the standby stack name
 *      primary_placement_id  int?   the placement the standby stands in for (after a failover:
 *                                   the old side, which a failback re-seeds)
 *      db_kind               string(16)  rds_replica | neon_replica
 *      db_resource_id        int?   the replica's resource row (RDS instance / Neon endpoint)
 *      db_source_resource_id int?   the primary database's resource row
 *      old_db_resource_id    int?   the database a failover left on the old side (kept until a
 *                                   person deletes it through the Hub; its cost shows on plans)
 *      lag_seconds           int?   the last replication lag reading (null = none yet)
 *      lag_at                datetime?
 *      lag_note              string(300)?
 *      cost_monthly_cents    int?   the standby's estimate shown on its plan
 *      cost_currency         string(8)?
 *      dns_ttl               int?   the TTL the setup gave the environment's names (null = left)
 *      drill_every_days      int?   drill reminder cadence (null = no reminder)
 *      last_drill_run_id     int?   / last_drill_at datetime? / last_rto_seconds int? /
 *      last_rpo_seconds      int?   the newest drill's measured figures
 *      drill_reminded_at     datetime?   the reminder already sent for the current due period
 *      last_failover_run_id  int? / failed_over_at datetime?
 *      switch_back_at        datetime?   a scheduled switch back (UTC)
 *      switch_back_by        string(36)? the administrator who scheduled it
 *      last_setup_run_id     int?
 *      created_by            string(36)? / created_at / updated_at
 */
const STANDBYS = 'nivaro_hub_standbys'

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(STANDBYS)) {
    // A database that ran an earlier copy of 597 (a throwaway / integration Hub) gets the column
    // added later in the build.
    if (!(await knex.schema.hasColumn(STANDBYS, 'old_db_resource_id')))
      await knex.schema.alterTable(STANDBYS, (t) => {
        t.integer('old_db_resource_id').nullable()
      })
    return
  }
  await knex.schema.createTable(STANDBYS, (t) => {
    t.increments('id').primary()
    t.integer('environment_id').notNullable()
    t.integer('app_id').notNullable()
    t.string('status', 16).notNullable().defaultTo('planned')
    t.integer('placement_id').nullable()
    t.integer('driver_id').nullable()
    t.string('stack', 64).nullable()
    t.integer('primary_placement_id').nullable()
    t.string('db_kind', 16).notNullable()
    t.integer('db_resource_id').nullable()
    t.integer('db_source_resource_id').nullable()
    t.integer('old_db_resource_id').nullable()
    t.integer('lag_seconds').nullable()
    t.dateTime('lag_at').nullable()
    t.string('lag_note', 300).nullable()
    t.integer('cost_monthly_cents').nullable()
    t.string('cost_currency', 8).nullable()
    t.integer('dns_ttl').nullable()
    t.integer('drill_every_days').nullable()
    t.integer('last_drill_run_id').nullable()
    t.dateTime('last_drill_at').nullable()
    t.integer('last_rto_seconds').nullable()
    t.integer('last_rpo_seconds').nullable()
    t.dateTime('drill_reminded_at').nullable()
    t.integer('last_failover_run_id').nullable()
    t.dateTime('failed_over_at').nullable()
    t.dateTime('switch_back_at').nullable()
    t.string('switch_back_by', 36).nullable()
    t.integer('last_setup_run_id').nullable()
    t.string('created_by', 36).nullable()
    t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
    t.dateTime('updated_at').notNullable().defaultTo(utcNow(knex))
    t.unique(['environment_id'], { indexName: 'ux_nivaro_hub_standbys_env' })
    t.index(['status'], 'ix_nivaro_hub_standbys_status')
  })
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(STANDBYS)
}
