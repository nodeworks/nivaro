import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'

/**
 * Nivaro Hub cheaper location machines (Hub program 2, idea 12): spot machines for non-production
 * AWS deploy locations and right-sizing suggestions. Created on every install, used only in hub
 * mode (HUB=on). No foreign keys; additive and guarded. Figures and notes only, never a secret.
 * Design: docs/superpowers/specs/2026-11-30-hubx-loccost-design.md
 *
 *  - nivaro_hub_location_spot         one row per spot location build (unique build_id): what the
 *                                     spot watch last saw — state running | interrupted, the
 *                                     instance state and AWS's state reason, since when, how many
 *                                     interruptions, when people were told, and whether an
 *                                     environment on it counts as production now (the backstop).
 *  - nivaro_hub_rightsize_dismissals  a dismissed right-size suggestion: target (machine |
 *                                     database + the resource id) and the suggested type, until
 *                                     when (null = for good), who and why. Unique per target and
 *                                     suggestion.
 */
const SPOT = 'nivaro_hub_location_spot'
const DISMISSALS = 'nivaro_hub_rightsize_dismissals'

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(SPOT))) {
    await knex.schema.createTable(SPOT, (t) => {
      t.increments('id').primary()
      t.integer('build_id').notNullable()
      t.integer('driver_id').nullable()
      t.string('state', 16).notNullable().defaultTo('running')
      t.string('instance_state', 24).nullable()
      t.string('reason', 64).nullable()
      t.dateTime('since').nullable()
      t.integer('interruptions').notNullable().defaultTo(0)
      t.dateTime('notified_at').nullable()
      t.boolean('production_on_spot').notNullable().defaultTo(false)
      t.dateTime('checked_at').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable()
      t.unique(['build_id'], { indexName: 'ux_nivaro_hub_location_spot_build' })
    })
  }

  if (!(await knex.schema.hasTable(DISMISSALS))) {
    await knex.schema.createTable(DISMISSALS, (t) => {
      t.increments('id').primary()
      t.string('target_kind', 16).notNullable()
      t.integer('target_id').notNullable()
      t.string('suggestion', 64).notNullable()
      t.dateTime('until').nullable()
      t.string('note', 500).nullable()
      t.uuid('dismissed_by').nullable()
      t.dateTime('dismissed_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['target_kind', 'target_id', 'suggestion'], {
        indexName: 'ux_nivaro_hub_rightsize_dismissals'
      })
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists(DISMISSALS)
  await knex.schema.dropTableIfExists(SPOT)
}
