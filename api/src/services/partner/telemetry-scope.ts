import type { Knex } from 'knex'
import { hasColumn } from '../../lib/column-probe.js'

/**
 * Internal telemetry reports leave partner rows out. RUM events, page views, session recordings
 * and issue occurrences a partner portal sent through /api/partner/telemetry carry
 * `partner_org_id` (migration 607); the instance's own reports (RUM summaries, the Overview's
 * slowest pages and most-used screens, reloads, dead clicks, widget timings, page-view stats,
 * screen timings) are about the staff app and read `partner_org_id IS NULL` only. Partner rows
 * are read by the partner views alone: admin partner insights (services/partner/admin-insights.ts),
 * the Traffic Map "Partner portals" lens and an organisation's own Team insights.
 */

/**
 * Narrows `qb` (in place) to internal rows when `table` has the column (a database behind 607
 * has no partner rows). `alias` qualifies the column for a joined read. Resolves to nothing:
 * a query builder is a thenable, so handing it back through a promise would run it.
 */
export async function internalTelemetryOnly(
  qb: Knex.QueryBuilder,
  table: string,
  alias?: string
): Promise<void> {
  if (await hasColumn(table, 'partner_org_id'))
    qb.whereNull(alias ? `${alias}.partner_org_id` : 'partner_org_id')
}

/** Whether `table` carries partner rows at all (the column exists). */
export function hasPartnerTelemetry(table: string): Promise<boolean> {
  return hasColumn(table, 'partner_org_id')
}
