import type { Knex } from 'knex'

/**
 * Nivaro Hub full domains: an environment's extra names (`www.nivaro.dev` beside `nivaro.dev`),
 * each answering 301 to the environment's main name over https (Hub agent 0.2.7 renders the
 * redirect router). JSON list of host names (at most 4); null = none. Created on every install,
 * used only in hub mode (HUB=on). Additive; skipped when the column exists.
 *
 *  - nivaro_hub_environments.extra_hostnames   text, JSON array of lower-case host names
 */
const ENVS = 'nivaro_hub_environments'
const COLUMN = 'extra_hostnames'

export async function up(knex: Knex): Promise<void> {
  if ((await knex.schema.hasTable(ENVS)) && !(await knex.schema.hasColumn(ENVS, COLUMN))) {
    await knex.schema.alterTable(ENVS, (t) => {
      t.text(COLUMN).nullable()
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  if ((await knex.schema.hasTable(ENVS)) && (await knex.schema.hasColumn(ENVS, COLUMN))) {
    await knex.schema.alterTable(ENVS, (t) => {
      t.dropColumn(COLUMN)
    })
  }
}
