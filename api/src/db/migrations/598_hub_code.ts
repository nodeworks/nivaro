import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Hub as code (Hub program 2, idea #21): the Hub's own setup exported to a Git repository,
 * reviewed as merge requests with a plan, applied from there (services/hub/code). Created on
 * every install, used only in hub mode (HUB=on). No foreign keys; each table is skipped when it
 * already exists; indexes declared in createTable (portable on all five engines). Additive only.
 * Never promoted between environments (efp-ops promote SKIP).
 *
 *  - nivaro_hub_code_runs    one row per export to Git, plan or apply: the commit it read
 *                            (source_sha), the plan JSON + plan_hash, status (planned → applying
 *                            → applied | failed | stale | interrupted | cancelled; export runs
 *                            exported | unchanged | failed), what started it (manual | webhook |
 *                            poll | auto), who asked / confirmed, the runner's heartbeat and each
 *                            step's outcome (JSON) — never a credential or a secret value
 *  - nivaro_hub_code_events  GitLab webhook deliveries (deduped on the event uuid) and the plan
 *                            comments the Hub posted (merge request iid + head sha), so a delivery
 *                            GitLab repeats is answered once
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_hub_code_runs'))) {
    await knex.schema.createTable('nivaro_hub_code_runs', (t) => {
      t.increments('id').primary()
      t.string('kind', 16).notNullable()
      t.string('status', 24).notNullable()
      t.string('trigger_kind', 16).notNullable().defaultTo('manual')
      t.string('source_ref', 200).nullable()
      t.string('source_sha', 64).nullable()
      t.integer('mr_iid').nullable()
      t.string('branch', 200).nullable()
      longText(t, knex, 'plan').nullable()
      t.string('plan_hash', 64).nullable()
      longText(t, knex, 'steps').nullable()
      t.integer('ops_total').notNullable().defaultTo(0)
      t.integer('ops_done').notNullable().defaultTo(0)
      t.string('error_code', 64).nullable()
      t.string('error', 1000).nullable()
      t.uuid('requested_by').nullable()
      t.uuid('confirmed_by').nullable()
      t.string('acted_as', 120).nullable()
      t.dateTime('started_at').nullable()
      t.dateTime('finished_at').nullable()
      t.dateTime('heartbeat_at').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable().defaultTo(utcNow(knex))
      t.index(['kind', 'id'], 'ix_nivaro_hub_code_runs_kind')
      t.index(['status'], 'ix_nivaro_hub_code_runs_status')
      t.index(['source_sha'], 'ix_nivaro_hub_code_runs_sha')
    })
  }

  if (!(await knex.schema.hasTable('nivaro_hub_code_events'))) {
    await knex.schema.createTable('nivaro_hub_code_events', (t) => {
      t.increments('id').primary()
      t.string('kind', 32).notNullable()
      t.string('event_uuid', 100).notNullable()
      t.integer('mr_iid').nullable()
      t.string('sha', 64).nullable()
      t.string('outcome', 32).nullable()
      t.string('detail', 500).nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.unique(['event_uuid'], { indexName: 'ux_nivaro_hub_code_events_uuid' })
      t.index(['mr_iid', 'sha'], 'ix_nivaro_hub_code_events_mr')
    })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('nivaro_hub_code_events')
  await knex.schema.dropTableIfExists('nivaro_hub_code_runs')
}
