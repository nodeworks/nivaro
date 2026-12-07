import type { Knex } from 'knex'
import { longText } from '../portable-ddl.js'

/**
 * Partner telemetry (vendor portal insights, part 3):
 *  - `partner_org_id` (uuid, NULL) on the four stores the partner telemetry doorway writes
 *    (/api/partner/telemetry/*): RUM events, session recordings, page views and issue
 *    occurrences. Stamped at WRITE time from the signed-in partner caller's organisation, never
 *    from a body; NULL = an internal person's row (every row written before this migration).
 *  - `telemetry` (long text, NULL) on nivaro_partner_workspaces: the workspace's telemetry
 *    switches as JSON (services/partner/telemetry-settings.ts; NULL = the defaults).
 *
 * Additive, nullable, no default, no index and no FK: the telemetry tables are big, and an index
 * change on a replication publisher needs the DBA. Plain ADD COLUMN on every engine (SQL Server,
 * Postgres, MySQL, MariaDB, SQLite). Guarded both ways per table and column; a table that does
 * not exist is skipped. Writers and readers probe the columns (lib/column-probe.ts), so a
 * database behind 607 keeps writing telemetry, untagged.
 */
const ORG_TABLES = [
  'nivaro_rum_events',
  'nivaro_session_recordings',
  'nivaro_page_views',
  'nivaro_issue_occurrences'
] as const
const ORG_COLUMN = 'partner_org_id'
const WORKSPACES = 'nivaro_partner_workspaces'
const TELEMETRY = 'telemetry'

export async function up(knex: Knex): Promise<void> {
  for (const table of ORG_TABLES) {
    if (!(await knex.schema.hasTable(table))) continue
    if (await knex.schema.hasColumn(table, ORG_COLUMN)) continue
    await knex.schema.alterTable(table, (t) => {
      t.uuid(ORG_COLUMN).nullable()
    })
  }
  if (
    (await knex.schema.hasTable(WORKSPACES)) &&
    !(await knex.schema.hasColumn(WORKSPACES, TELEMETRY))
  )
    await knex.schema.alterTable(WORKSPACES, (t) => {
      longText(t, knex, TELEMETRY).nullable()
    })
}

/** Development and test use only (DROP COLUMN fails on a replication publisher's articles). */
export async function down(knex: Knex): Promise<void> {
  if (
    (await knex.schema.hasTable(WORKSPACES)) &&
    (await knex.schema.hasColumn(WORKSPACES, TELEMETRY))
  )
    await knex.schema.alterTable(WORKSPACES, (t) => t.dropColumn(TELEMETRY))
  for (const table of ORG_TABLES) {
    if (!(await knex.schema.hasTable(table))) continue
    if (!(await knex.schema.hasColumn(table, ORG_COLUMN))) continue
    await knex.schema.alterTable(table, (t) => t.dropColumn(ORG_COLUMN))
  }
}
