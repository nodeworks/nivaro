import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Nivaro Hub runbooks (Hub program 2, idea #18): named, parameterised operations buttons per app
 * and environment, built only from actions the Hub already performs (services/hub/runbooks).
 * Created on every install, used only in hub mode (HUB=on). No foreign keys; each table is
 * skipped when it already exists; indexes declared in createTable (portable on all five engines).
 * Additive only. Never promoted between environments (efp-ops promote SKIP).
 *
 *  - nivaro_hub_runbooks      admin-defined runbooks (the built-in library lives in code): key,
 *                             name, scope (app_id NULL = every app; environment_id NULL = any of
 *                             its environments), params + steps JSON, audience JSON, approval,
 *                             cooldown, max starts per hour, enabled, rev (compare-and-set)
 *  - nivaro_hub_runbook_runs  one row per run: the resolved plan + plan_hash, the incident it was
 *                             started from, approval (requested / approved / declined), the
 *                             runner's heartbeat and every step's outcome (JSON), every start
 *                             and resume (start_log, for the cooldown and hourly cap) — never a
 *                             credential
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_hub_runbooks'))) {
    await knex.schema.createTable('nivaro_hub_runbooks', (t) => {
      t.increments('id').primary()
      t.string('key', 64).notNullable()
      t.string('name', 120).notNullable()
      t.string('description', 1000).nullable()
      t.integer('app_id').nullable()
      t.integer('environment_id').nullable()
      longText(t, knex, 'params').nullable()
      longText(t, knex, 'steps').nullable()
      t.string('audience', 200).nullable()
      t.boolean('approval').notNullable().defaultTo(false)
      t.integer('cooldown_minutes').notNullable().defaultTo(5)
      t.integer('max_per_hour').notNullable().defaultTo(6)
      t.boolean('enabled').notNullable().defaultTo(true)
      t.integer('rev').notNullable().defaultTo(1)
      t.uuid('created_by').nullable()
      t.uuid('updated_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.unique(['key'], { indexName: 'ux_nivaro_hub_runbooks_key' })
      t.index(['app_id'], 'ix_nivaro_hub_runbooks_app')
    })
  }

  if (!(await knex.schema.hasTable('nivaro_hub_runbook_runs'))) {
    await knex.schema.createTable('nivaro_hub_runbook_runs', (t) => {
      t.increments('id').primary()
      t.string('runbook_key', 64).notNullable()
      t.string('runbook_name', 120).notNullable()
      t.integer('runbook_rev').nullable()
      t.integer('app_id').notNullable()
      t.integer('environment_id').notNullable()
      t.integer('incident_id').nullable()
      t.string('status', 24).notNullable()
      longText(t, knex, 'params').nullable()
      longText(t, knex, 'plan').nullable()
      t.string('plan_hash', 64).nullable()
      longText(t, knex, 'steps').nullable()
      t.integer('step_index').notNullable().defaultTo(0)
      t.string('error_code', 64).nullable()
      t.string('error', 1000).nullable()
      t.uuid('requested_by').nullable()
      t.dateTime('requested_at').nullable()
      t.uuid('approved_by').nullable()
      t.dateTime('approved_at').nullable()
      t.uuid('declined_by').nullable()
      t.string('decision_note', 500).nullable()
      t.uuid('started_by').nullable()
      t.dateTime('started_at').nullable()
      t.dateTime('last_started_at').nullable()
      longText(t, knex, 'start_log').nullable()
      t.dateTime('finished_at').nullable()
      t.dateTime('heartbeat_at').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.index(['environment_id', 'id'], 'ix_nivaro_hub_runbook_runs_env')
      t.index(['incident_id'], 'ix_nivaro_hub_runbook_runs_incident')
      t.index(['status'], 'ix_nivaro_hub_runbook_runs_status')
      t.index(['environment_id', 'last_started_at'], 'ix_nivaro_hub_runbook_runs_starts')
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('nivaro_hub_runbook_runs')
  await knex.schema.dropTableIfExists('nivaro_hub_runbooks')
}
