import type { Knex } from 'knex'

/**
 * `nivaro_partner_invites.answered_status`: what the invite's maker was answered when it was made
 * ('sent' | 'waiting_for_staff'; staff invites store 'sent'). The open-invite list an
 * organisation's admin sees on the team page (services/partner/invites.ts listOpenTeamInvites)
 * shows only this, the address and the first expiry, and never follows the row's later life
 * (mail failure, staff approval or revocation): an invite to an address that already has an
 * account (a placeholder that is never mailed or approved) must stay indistinguishable from any
 * other. Null = made before this migration: never listed.
 *
 * Additive, nullable, no default, no index: plain ADD COLUMN on every engine (Postgres, MySQL,
 * SQL Server, SQLite, H2). On a SQL Server replication publisher an added column forwards to the
 * subscribers when the table is a published article; nothing here needs the DBA. Guarded both
 * ways. Writers and readers probe the column, so a database behind 604 keeps inviting.
 */
const TABLE = 'nivaro_partner_invites'
const COLUMN = 'answered_status'

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TABLE))) return
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return
  await knex.schema.alterTable(TABLE, (t) => {
    t.string(COLUMN, 24).nullable()
  })
}

/** Development and test use only (DROP COLUMN fails on a replication publisher's articles). */
export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TABLE))) return
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return
  await knex.schema.alterTable(TABLE, (t) => t.dropColumn(COLUMN))
}
