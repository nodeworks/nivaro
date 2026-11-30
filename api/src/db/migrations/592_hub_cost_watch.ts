import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'

/**
 * Nivaro Hub cost watch (Hub program 2, idea 16): month-end forecasts, daily cost anomalies and
 * budget breach alerts. Created on every install, used only in hub mode (HUB=on). No foreign keys;
 * additive and guarded (each table / column is skipped when it exists). Figures, names and notes
 * only — never a secret or a provider body. Design: docs/superpowers/specs/2026-11-30-hubx-costs-design.md
 *
 *  - nivaro_hub_cost_budgets (585) gains the budget's alert choices and its last check:
 *      alerts        string(16)?  off | forecast | actual | both (null = forecast, the 585 behaviour)
 *      thresholds    string(32)?  "80,100,120" — 1 to 4 percentages (null = 80,100)
 *      page_on_top   bool?        page on-call at the highest threshold (null = no)
 *      forecast_pct  int?         the last check: forecast as % of the budget
 *      actual_pct    int?         the last check: month to date as % of the budget
 *      checked_at    datetime?    when the last check ran
 *  - nivaro_hub_cost_alerts       one row per budget alert sent: app + month (YYYY-MM) + kind
 *                                 (forecast | actual) + pct, unique — the row is CLAIMED before
 *                                 anyone is told, so each threshold alerts once per month. Seeded
 *                                 from 585's last_alert_month / last_alert_pct.
 *  - nivaro_hub_cost_anomalies    one row per cost anomaly: subject (`resource:<id>` | `app:<id>`),
 *                                 first and latest day (YYYY-MM-DD, UTC), kind spike | new_spend,
 *                                 basis billed | estimate | mixed, the day's cents against the
 *                                 baseline, the plain explanation, status open | dismissed |
 *                                 snoozed | ended with who decided, the note and snoozed_until.
 *                                 Unique (subject_key, first_day).
 */
const BUDGETS = 'nivaro_hub_cost_budgets'
const ALERTS = 'nivaro_hub_cost_alerts'
const ANOMALIES = 'nivaro_hub_cost_anomalies'

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(BUDGETS)) {
    const add: Array<[string, (t: Knex.AlterTableBuilder) => void]> = [
      ['alerts', (t) => t.string('alerts', 16).nullable()],
      ['thresholds', (t) => t.string('thresholds', 32).nullable()],
      ['page_on_top', (t) => t.boolean('page_on_top').nullable()],
      ['forecast_pct', (t) => t.integer('forecast_pct').nullable()],
      ['actual_pct', (t) => t.integer('actual_pct').nullable()],
      ['checked_at', (t) => t.dateTime('checked_at').nullable()]
    ]
    for (const [column, build] of add) {
      if (await knex.schema.hasColumn(BUDGETS, column)) continue
      await knex.schema.alterTable(BUDGETS, (t) => build(t))
    }
  }

  if (!(await knex.schema.hasTable(ALERTS))) {
    await knex.schema.createTable(ALERTS, (t) => {
      t.increments('id').primary()
      t.integer('app_id').notNullable()
      t.string('month', 7).notNullable()
      t.string('kind', 16).notNullable()
      t.integer('pct').notNullable()
      t.bigInteger('value_cents').notNullable().defaultTo(0)
      t.bigInteger('budget_cents').notNullable().defaultTo(0)
      t.string('currency', 3).notNullable().defaultTo('USD')
      t.boolean('paged').notNullable().defaultTo(false)
      t.integer('page_id').nullable()
      t.dateTime('sent_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['app_id', 'month', 'kind', 'pct'], { indexName: 'ux_nivaro_hub_cost_alerts' })
      t.index(['month'], 'ix_nivaro_hub_cost_alerts_month')
    })
    // 585 kept the last forecast threshold per app and month: carry it, so no one is told twice.
    if (await knex.schema.hasColumn(BUDGETS, 'last_alert_month')) {
      const rows = (await knex(BUDGETS)
        .whereNotNull('last_alert_month')
        .whereNotNull('last_alert_pct')
        .select('app_id', 'last_alert_month', 'last_alert_pct', 'monthly_cents')) as Array<
        Record<string, unknown>
      >
      for (const r of rows) {
        const sent = Number(r.last_alert_pct) || 0
        for (const pct of [80, 100].filter((p) => p <= sent))
          await knex(ALERTS).insert({
            app_id: Number(r.app_id),
            month: String(r.last_alert_month).slice(0, 7),
            kind: 'forecast',
            pct,
            value_cents: 0,
            budget_cents: Number(r.monthly_cents) || 0,
            currency: 'USD',
            paged: false
          })
      }
    }
  }

  if (!(await knex.schema.hasTable(ANOMALIES))) {
    await knex.schema.createTable(ANOMALIES, (t) => {
      t.increments('id').primary()
      t.string('subject_key', 64).notNullable()
      t.string('scope', 16).notNullable()
      t.integer('app_id').nullable()
      t.integer('environment_id').nullable()
      t.integer('resource_id').nullable()
      t.integer('connection_id').nullable()
      t.string('provider', 32).nullable()
      t.string('label', 255).notNullable()
      t.string('first_day', 10).notNullable()
      t.string('day', 10).notNullable()
      t.string('kind', 16).notNullable()
      t.string('basis', 16).notNullable()
      t.bigInteger('day_cents').notNullable()
      t.bigInteger('baseline_cents').notNullable()
      t.integer('change_pct').nullable()
      t.string('currency', 3).notNullable().defaultTo('USD')
      t.string('explanation', 500).notNullable()
      t.string('status', 16).notNullable().defaultTo('open')
      t.dateTime('snoozed_until').nullable()
      t.string('note', 500).nullable()
      t.uuid('decided_by').nullable()
      t.dateTime('decided_at').nullable()
      t.dateTime('notified_at').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable()
      t.unique(['subject_key', 'first_day'], { indexName: 'ux_nivaro_hub_cost_anomalies' })
      t.index(['status', 'day'], 'ix_nivaro_hub_cost_anomalies_status')
      t.index(['app_id', 'day'], 'ix_nivaro_hub_cost_anomalies_app')
    })
  }
}

export async function down(): Promise<void> {
  // Nothing to undo: the tables hold the alerts already sent and people's decisions with notes.
}
