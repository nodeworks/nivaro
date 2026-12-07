import type { Knex } from 'knex'

/**
 * `nivaro_comments.reply_to`: the comment this one answers (a comment id, string(36)), inside the
 * same record thread. Partner threads use it to pair a question with its answer (the vendor
 * portal's bid Q&A); null = a comment that answers nothing, which is every comment made before
 * this migration. A reader never trusts it: a reply is shown under its parent only when the
 * parent is a comment of the same record and organisation thread.
 *
 * Additive, nullable, no default, no index (an index change on a replication publisher needs the
 * DBA): plain ADD COLUMN on every engine (Postgres, MySQL, MariaDB, SQL Server, SQLite). On a SQL
 * Server publisher an added column forwards to the subscribers when the table is a published
 * article. Guarded both ways. Writers and readers probe the column, so a database behind 605
 * keeps commenting, without reply links.
 */
const TABLE = 'nivaro_comments'
const COLUMN = 'reply_to'

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TABLE))) return
  if (await knex.schema.hasColumn(TABLE, COLUMN)) return
  await knex.schema.alterTable(TABLE, (t) => {
    t.string(COLUMN, 36).nullable()
  })
}

/** Development and test use only (DROP COLUMN fails on a replication publisher's articles). */
export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TABLE))) return
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) return
  await knex.schema.alterTable(TABLE, (t) => t.dropColumn(COLUMN))
}
