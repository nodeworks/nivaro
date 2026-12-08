import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'

/**
 * Inbound mail (docs/superpowers/specs/2026-12-08-inbound-mail-design.md): replies to app emails
 * land in the app, and bounces are tracked per send and per address.
 *
 *  nivaro_mail_log (new columns, all nullable, no default)
 *    message_id       varchar 255, indexed — the Message-ID this send went out with
 *                     (`<nvr.{32 hex}@{sender domain}>`, `<nvr.ext.…>` for an extension's send);
 *                     a reply / DSN / auto-reply names it in
 *                     In-Reply-To / References, and that is how a message is matched to its send.
 *                     NULL on every row written before 608, on dropped / deferred rows and on a
 *                     database behind 608 (writers probe the column, services/inbound-mail).
 *    delivery_status  varchar 16 — what the mailbox heard back: delayed | bounced | auto_reply |
 *                     unverified (a delivery report that could not be proven: shown, never
 *                     counted, set only while nothing else is).
 *                     NULL = nothing heard (delivered as far as anyone knows). A later bounce
 *                     overrides an earlier delay; the send's own `status` is never rewritten.
 *    delivery_detail  varchar 500 — the address and reason that came back
 *    delivery_at      datetime — when it came back
 *
 *  nivaro_mail_address_status — one row per address the mailbox heard a bounce for
 *    (address lower-cased, unique). status bad | suppressed | ok (cleared); hard_count / soft_count
 *    since the last clear; the newest bounce's time, reason and mail-log row; who cleared it and
 *    how (admin | sign_in). The send path's suppression itself stays nivaro_mail_suppressions
 *    (migration 392): reaching `suppressed` here writes a row there.
 *
 *  nivaro_mail_inbound — one row per mailbox message this environment acted on (or, where
 *    `claim_unmatched` is on, read): Graph id (unique), Internet Message-ID, when it arrived, who
 *    sent it, its subject (≤ 255), the classifier's kind, the matched mail-log row, the action
 *    taken (or `would_*` in dry-run), where it went, why it was refused, and a ≤ 500-character
 *    preview for a REFUSED human reply only. No bodies. Pruned after 30 days (log retention).
 *
 * Additive and guarded both ways on every engine (SQL Server, Postgres, MySQL, MariaDB, SQLite).
 * No foreign keys. The one index on nivaro_mail_log is a plain non-unique index on a new column
 * (a replication publisher keeps it to itself; nothing on a subscriber depends on it).
 */
const MAIL_LOG = 'nivaro_mail_log'
const MESSAGE_ID_INDEX = 'ix_mail_log_message_id'
const ADDRESS_STATUS = 'nivaro_mail_address_status'
const INBOUND = 'nivaro_mail_inbound'

export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(MAIL_LOG)) {
    if (!(await knex.schema.hasColumn(MAIL_LOG, 'message_id')))
      await knex.schema.alterTable(MAIL_LOG, (t) => {
        t.string('message_id', 255).nullable()
        t.index(['message_id'], MESSAGE_ID_INDEX)
      })
    if (!(await knex.schema.hasColumn(MAIL_LOG, 'delivery_status')))
      await knex.schema.alterTable(MAIL_LOG, (t) => {
        t.string('delivery_status', 16).nullable()
      })
    if (!(await knex.schema.hasColumn(MAIL_LOG, 'delivery_detail')))
      await knex.schema.alterTable(MAIL_LOG, (t) => {
        t.string('delivery_detail', 500).nullable()
      })
    if (!(await knex.schema.hasColumn(MAIL_LOG, 'delivery_at')))
      await knex.schema.alterTable(MAIL_LOG, (t) => {
        t.dateTime('delivery_at').nullable()
      })
  }

  if (!(await knex.schema.hasTable(ADDRESS_STATUS)))
    await knex.schema.createTable(ADDRESS_STATUS, (t) => {
      t.increments('id').primary()
      t.string('address', 320).notNullable()
      t.string('status', 16).notNullable()
      t.integer('hard_count').notNullable().defaultTo(0)
      t.integer('soft_count').notNullable().defaultTo(0)
      t.dateTime('first_bounce_at').nullable()
      t.dateTime('last_bounce_at').nullable()
      t.string('last_reason', 500).nullable()
      t.integer('last_mail_log_id').nullable()
      t.uuid('cleared_by').nullable()
      t.dateTime('cleared_at').nullable()
      t.string('cleared_how', 16).nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable()
      t.unique(['address'], { indexName: 'ux_mail_address_status_address' })
      t.index(['status'], 'ix_mail_address_status_status')
    })

  if (!(await knex.schema.hasTable(INBOUND)))
    await knex.schema.createTable(INBOUND, (t) => {
      t.increments('id').primary()
      t.string('graph_id', 255).notNullable()
      t.string('internet_message_id', 255).nullable()
      t.dateTime('received_at').nullable()
      t.string('from_address', 320).nullable()
      t.string('subject', 255).nullable()
      t.string('kind', 16).notNullable()
      t.integer('mail_log_id').nullable()
      t.string('action', 24).notNullable()
      t.string('target', 255).nullable()
      t.string('result_ref', 100).nullable()
      t.string('refusal', 500).nullable()
      t.string('preview', 500).nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.unique(['graph_id'], { indexName: 'ux_mail_inbound_graph_id' })
      t.index(['internet_message_id'], 'ix_mail_inbound_message_id')
      t.index(['created_at'], 'ix_mail_inbound_created_at')
      t.index(['mail_log_id'], 'ix_mail_inbound_mail_log_id')
    })
}

/** Development and test use only (DROP COLUMN fails on a replication publisher's articles). */
export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(INBOUND)) await knex.schema.dropTable(INBOUND)
  if (await knex.schema.hasTable(ADDRESS_STATUS)) await knex.schema.dropTable(ADDRESS_STATUS)
  if (!(await knex.schema.hasTable(MAIL_LOG))) return
  if (await knex.schema.hasColumn(MAIL_LOG, 'message_id'))
    await knex.schema.alterTable(MAIL_LOG, (t) => {
      t.dropIndex(['message_id'], MESSAGE_ID_INDEX)
      t.dropColumn('message_id')
    })
  for (const col of ['delivery_status', 'delivery_detail', 'delivery_at'])
    if (await knex.schema.hasColumn(MAIL_LOG, col))
      await knex.schema.alterTable(MAIL_LOG, (t) => {
        t.dropColumn(col)
      })
}
