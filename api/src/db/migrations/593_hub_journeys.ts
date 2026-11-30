import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Nivaro Hub browser journeys (services/hub/verify/journeys.ts): short scripted walks through an
 * environment's UI in a headless browser, after deploys and on a schedule. Created on every
 * install, used only in hub mode. No foreign keys; each table is skipped when it already exists.
 *
 *  - nivaro_hub_journeys      one per journey (≤ 5 per environment): the steps (JSON), when it runs
 *                             (after deploys, every N minutes), what a failure does (on_fail after a
 *                             deploy; alert + alert_after for scheduled runs), the production
 *                             "writes allowed" mark (who, when, why) and the scheduled-failure
 *                             streak (fail_streak, alerted_at, incident_id)
 *  - nivaro_hub_journey_runs  one per run. `source_key` names what started it
 *                             (deploy:12:j3, schedule:3:<slot>, manual:<uuid>) so a tick never queues
 *                             the same one twice; `steps` holds per-step results (never a key);
 *                             `shots` the storage keys of its pictures (served only through the
 *                             Hub's access-checked route); `sandbox` = whether Chromium ran
 *                             with its own sandbox (on) or --no-sandbox inside the isolated
 *                             child (off)
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_hub_journeys'))) {
    await knex.schema.createTable('nivaro_hub_journeys', (t) => {
      t.increments('id').primary()
      t.integer('app_id').notNullable()
      t.integer('environment_id').notNullable()
      t.string('name', 120).notNullable()
      t.boolean('enabled').notNullable().defaultTo(true)
      longText(t, knex, 'steps').notNullable()
      t.string('viewport', 16).notNullable().defaultTo('desktop')
      t.integer('max_seconds').notNullable().defaultTo(60)
      t.boolean('after_deploys').notNullable().defaultTo(true)
      t.integer('settle_seconds').notNullable().defaultTo(30)
      t.integer('schedule_minutes').nullable()
      t.string('on_fail', 16).notNullable().defaultTo('notify')
      t.string('alert', 16).notNullable().defaultTo('notify')
      t.integer('alert_after').notNullable().defaultTo(2)
      t.boolean('writes_allowed').notNullable().defaultTo(false)
      t.string('writes_reason', 500).nullable()
      t.uuid('writes_allowed_by').nullable()
      t.dateTime('writes_allowed_at').nullable()
      t.integer('fail_streak').notNullable().defaultTo(0)
      t.dateTime('alerted_at').nullable()
      t.integer('incident_id').nullable()
      t.dateTime('missed_notified_at').nullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.uuid('updated_by').nullable()
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.index(['environment_id'], 'ix_nivaro_hub_journeys_env')
      t.index(['app_id'], 'ix_nivaro_hub_journeys_app')
    })
  }

  if (!(await knex.schema.hasTable('nivaro_hub_journey_runs'))) {
    await knex.schema.createTable('nivaro_hub_journey_runs', (t) => {
      t.increments('id').primary()
      t.integer('journey_id').notNullable()
      t.integer('app_id').notNullable()
      t.integer('environment_id').notNullable()
      t.string('source_key', 120).notNullable()
      t.string('trigger_kind', 16).notNullable()
      t.integer('deploy_id').nullable()
      t.string('version', 64).nullable()
      t.string('status', 16).notNullable().defaultTo('queued')
      t.string('on_fail', 16).nullable()
      longText(t, knex, 'journey').nullable()
      longText(t, knex, 'steps').nullable()
      longText(t, knex, 'shots').nullable()
      t.string('blocked_hosts', 1200).nullable()
      t.string('sandbox', 16).nullable()
      t.string('code', 48).nullable()
      t.integer('ms').nullable()
      t.integer('failed_step').nullable()
      t.string('reason', 1000).nullable()
      t.dateTime('due_at').notNullable()
      t.dateTime('claimed_at').nullable()
      t.dateTime('heartbeat_at').nullable()
      t.dateTime('started_at').nullable()
      t.dateTime('finished_at').nullable()
      t.uuid('created_by').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.unique(['source_key'], { indexName: 'ux_nivaro_hub_journey_run_source' })
      t.index(['status', 'due_at'], 'ix_nivaro_hub_journey_runs_due')
      t.index(['journey_id', 'id'], 'ix_nivaro_hub_journey_runs_journey')
      t.index(['environment_id', 'id'], 'ix_nivaro_hub_journey_runs_env')
      t.index(['deploy_id'], 'ix_nivaro_hub_journey_runs_deploy')
    })
  }
}

export async function down(): Promise<void> {
  // Nothing to undo: tables may hold live hub data.
}
