import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Nivaro Hub deploy-location builds (Add an AWS deploy location). Created on every install, used
 * only in hub mode (HUB=on). No foreign keys; each table and column is skipped when it already
 * exists. Additive. Spec: docs/superpowers/specs/2026-11-29-hub-aws-deploy-location-design.md.
 *
 *  - nivaro_hub_location_builds   one row per build, removal, agent update or address update of a
 *                                 deploy location: the connection it runs on, the plan and its
 *                                 hash, what it made (`made`, JSON; the enrol code and agent token
 *                                 sit sealed inside), the steps and the runner's heartbeat so a
 *                                 stopped process resumes. `error_text` is scrubbed before it is
 *                                 written.
 *  - nivaro_hub_drivers.location_build_id / nivaro_hub_db_servers.location_build_id
 *                                 the build that made the driver or database server (null = made
 *                                 by hand), so a removal knows what is its own.
 */
const BUILDS = 'nivaro_hub_location_builds'
const OWNED = ['nivaro_hub_drivers', 'nivaro_hub_db_servers'] as const

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(BUILDS))) {
    await knex.schema.createTable(BUILDS, (t) => {
      t.increments('id').primary()
      t.string('key', 64).notNullable()
      t.integer('connection_id').notNullable()
      t.string('kind', 16).notNullable()
      t.integer('driver_id').nullable()
      t.string('status', 16).notNullable()
      longText(t, knex, 'plan').notNullable()
      t.string('plan_hash', 64).notNullable()
      longText(t, knex, 'made').notNullable()
      longText(t, knex, 'steps').notNullable()
      t.string('error_code', 64).nullable()
      t.string('error_text', 500).nullable()
      t.dateTime('heartbeat_at').nullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['key'], { indexName: 'ux_nivaro_hub_location_builds_key' })
      t.index(['connection_id', 'status'], 'ix_nivaro_hub_location_builds_conn')
      t.index(['status', 'heartbeat_at'], 'ix_nivaro_hub_location_builds_live')
    })
  }
  for (const table of OWNED) {
    if (
      (await knex.schema.hasTable(table)) &&
      !(await knex.schema.hasColumn(table, 'location_build_id'))
    ) {
      await knex.schema.alterTable(table, (t) => {
        t.integer('location_build_id').nullable()
      })
    }
  }
}

export async function down(knex: Knex): Promise<void> {
  for (const table of OWNED) {
    if (await knex.schema.hasColumn(table, 'location_build_id')) {
      await knex.schema.alterTable(table, (t) => {
        t.dropColumn('location_build_id')
      })
    }
  }
  await knex.schema.dropTableIfExists(BUILDS)
}
