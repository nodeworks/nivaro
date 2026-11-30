import type { Knex } from 'knex'

/**
 * Nivaro Hub data (hubx neon): instant refresh on Neon and point-in-time restore switch an
 * environment to a NEW database record and keep the old one for the rollback window. While a run
 * holds a record, nothing else may attach it to an environment or delete it (attachDatabase /
 * deleteDatabase refuse HELD_FOR_ROLLBACK), so switching back always finds it. Created on every
 * install, used only in hub mode (HUB=on). Additive; skipped when the column exists.
 *
 *  - nivaro_hub_databases.held_by_run   int, the nivaro_hub_data_runs id holding the record; null = free
 */
const DBS = 'nivaro_hub_databases'
const COLUMN = 'held_by_run'

export async function up(knex: Knex): Promise<void> {
  if ((await knex.schema.hasTable(DBS)) && !(await knex.schema.hasColumn(DBS, COLUMN))) {
    await knex.schema.alterTable(DBS, (t) => {
      t.integer(COLUMN).nullable()
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  if ((await knex.schema.hasTable(DBS)) && (await knex.schema.hasColumn(DBS, COLUMN))) {
    await knex.schema.alterTable(DBS, (t) => {
      t.dropColumn(COLUMN)
    })
  }
}
