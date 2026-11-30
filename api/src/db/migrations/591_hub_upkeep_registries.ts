import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Nivaro Hub: OS patch reboots on deploy locations and private registry images (Hub agent 0.2.8).
 * Created on every install, used only in hub mode (HUB=on). No foreign keys; each table and
 * column is skipped when it already exists. Additive.
 *
 *  - nivaro_hub_location_upkeep        one row per location driver: the automatic reboot switch
 *                                      (off by default), the location's own maintenance window
 *                                      (weekly ranges JSON + IANA zone, the deploy windows'
 *                                      shape), the last host status the agent answered (no
 *                                      secret) and since when a reboot is needed.
 *  - nivaro_hub_registry_credentials   one row per Docker driver and registry host: kind
 *                                      basic | ecr | none, the user name, the SEALED token or
 *                                      password, the allowed repositories (JSON: whole
 *                                      repositories or `host/path/` prefixes), and for ECR the
 *                                      AWS connection, region and the sealed short-lived token the
 *                                      Hub refreshes with its expiry.
 *  - nivaro_hub_stack_settings.image_repository
 *                                      the repository an environment's stack runs instead of the
 *                                      Hub image (null = the Hub image).
 * Reboot runs are rows of nivaro_hub_location_builds with kind `reboot` (no schema change).
 */
const UPKEEP = 'nivaro_hub_location_upkeep'
const REGISTRIES = 'nivaro_hub_registry_credentials'
const STACK_SETTINGS = 'nivaro_hub_stack_settings'

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(UPKEEP))) {
    await knex.schema.createTable(UPKEEP, (t) => {
      t.increments('id').primary()
      t.integer('driver_id').notNullable()
      t.boolean('auto_reboot').notNullable().defaultTo(false)
      longText(t, knex, 'window_ranges').nullable()
      t.string('window_tz', 64).nullable()
      longText(t, knex, 'host_status').nullable()
      t.dateTime('host_checked_at').nullable()
      t.dateTime('reboot_needed_since').nullable()
      t.uuid('updated_by').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['driver_id'], { indexName: 'ux_nivaro_hub_location_upkeep_driver' })
    })
  }
  if (!(await knex.schema.hasTable(REGISTRIES))) {
    await knex.schema.createTable(REGISTRIES, (t) => {
      t.increments('id').primary()
      t.integer('driver_id').notNullable()
      t.string('registry', 255).notNullable()
      t.string('kind', 16).notNullable()
      t.string('username', 255).nullable()
      longText(t, knex, 'secret').nullable()
      longText(t, knex, 'repositories').notNullable()
      t.integer('connection_id').nullable()
      t.string('region', 32).nullable()
      longText(t, knex, 'token_sealed').nullable()
      t.dateTime('token_expires_at').nullable()
      t.dateTime('last_check_at').nullable()
      t.string('last_check', 32).nullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['driver_id', 'registry'], { indexName: 'ux_nivaro_hub_registry_cred_host' })
    })
  }
  if (
    (await knex.schema.hasTable(STACK_SETTINGS)) &&
    !(await knex.schema.hasColumn(STACK_SETTINGS, 'image_repository'))
  ) {
    await knex.schema.alterTable(STACK_SETTINGS, (t) => {
      t.string('image_repository', 255).nullable()
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn(STACK_SETTINGS, 'image_repository')) {
    await knex.schema.alterTable(STACK_SETTINGS, (t) => {
      t.dropColumn('image_repository')
    })
  }
  await knex.schema.dropTableIfExists(REGISTRIES)
  await knex.schema.dropTableIfExists(UPKEEP)
}
