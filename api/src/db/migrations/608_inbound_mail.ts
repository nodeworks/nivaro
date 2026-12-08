import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Inbound mail (docs/superpowers/specs/2026-12-08-inbound-mail-design.md): replies to app emails
 * land in the app, and bounces are tracked per send and per address.
 *
 * nivaro_mail_log is NOT altered (no column, no index): production is a SQL Server replication
 * publisher and index changes there need the DBA (review 2026-12-08, I3). What a send needs for
 * inbound mail lives in a side table written beside the log row:
 *
 *  nivaro_mail_sends — one row per mail that really went out with our own Message-ID
 *    message_id       varchar 255, unique — `<nvr.{32 hex}@{sender domain}>`, `<nvr.ext.…>` for
 *                     an extension's send; a reply / DSN / auto-reply names it in In-Reply-To /
 *                     References / the DSN's returned headers, and that is how a message is
 *                     matched to its send
 *    mail_log_id      int, indexed — the nivaro_mail_log row (display only: the mail log's
 *                     delivery chip reads this table by it; cleared after an environment refresh)
 *    recipients       text — who it was delivered to (To + Cc, comma joined)
 *    intended         text — test mode only: who it was MEANT for when test mode sent it
 *                     elsewhere; a reply is then judged against THIS list, never the test inbox
 *                     the mail was delivered to
 *    collection/item/template — what it was about (copied from the send, so a match never needs
 *                     the mail log)
 *    delivery_status  varchar 16 — what the mailbox heard back: delayed | bounced | auto_reply |
 *                     unverified (a report that could not be proven: shown, never counted)
 *    delivery_detail  varchar 500 — address + a FIXED phrase per status code (never report text)
 *    delivery_at, created_at, updated_at
 *    Kept 30 days (log retention), like the mail log.
 *
 *  nivaro_mail_address_status — one row per address the mailbox heard a bounce for
 *    (address lower-cased, unique). status bad | suppressed | ok (cleared); hard_count / soft_count
 *    since the last clear — at most ONE bounce per send (bounce_sends = the last ≤ 20 send ids
 *    counted), and suppression needs hard bounces on ≥ 2 different sends; the newest bounce's
 *    time, phrase and mail-log row; who cleared it and how (admin | sign_in). The send path's
 *    suppression itself stays nivaro_mail_suppressions (migration 392): reaching `suppressed`
 *    here writes a row there.
 *
 *  nivaro_mail_inbound — one row per mailbox message this environment acted on (or, where
 *    `claim_unmatched` is on, read): Graph id (unique), Internet Message-ID, when it arrived, who
 *    sent it, its subject (≤ 255), the classifier's kind, the matched mail-log row, the action
 *    taken (or `would_*` in dry-run), where it went, why it was refused, and a ≤ 500-character
 *    preview for a REFUSED reply from a PROVEN sender to a record email only (never a chat
 *    email) — read through a logged route, emptied after 7 days. No bodies. Pruned after 30 days
 *    (unmatched rows after 7).
 *
 * New tables only, created when missing, on every engine (SQL Server, Postgres, MySQL, MariaDB,
 * SQLite). No foreign keys.
 */
const SENDS = 'nivaro_mail_sends'
const ADDRESS_STATUS = 'nivaro_mail_address_status'
const INBOUND = 'nivaro_mail_inbound'

export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(SENDS)))
    await knex.schema.createTable(SENDS, (t) => {
      t.increments('id').primary()
      t.string('message_id', 255).notNullable()
      t.integer('mail_log_id').nullable()
      longText(t, knex, 'recipients').nullable()
      longText(t, knex, 'intended').nullable()
      t.string('collection', 100).nullable()
      t.string('item', 255).nullable()
      t.string('template', 120).nullable()
      t.string('delivery_status', 16).nullable()
      t.string('delivery_detail', 500).nullable()
      t.dateTime('delivery_at').nullable()
      t.dateTime('created_at').notNullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable()
      t.unique(['message_id'], { indexName: 'ux_mail_sends_message_id' })
      t.index(['mail_log_id'], 'ix_mail_sends_mail_log_id')
      t.index(['delivery_status'], 'ix_mail_sends_delivery_status')
      t.index(['created_at'], 'ix_mail_sends_created_at')
    })

  if (!(await knex.schema.hasTable(ADDRESS_STATUS)))
    await knex.schema.createTable(ADDRESS_STATUS, (t) => {
      t.increments('id').primary()
      t.string('address', 320).notNullable()
      t.string('status', 16).notNullable()
      t.integer('hard_count').notNullable().defaultTo(0)
      t.integer('soft_count').notNullable().defaultTo(0)
      t.string('bounce_sends', 500).nullable()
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
  else if (!(await knex.schema.hasColumn(ADDRESS_STATUS, 'bounce_sends')))
    // A database that ran an earlier draft of this migration (unreleased).
    await knex.schema.alterTable(ADDRESS_STATUS, (t) => {
      t.string('bounce_sends', 500).nullable()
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

/** Development and test use only. */
export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable(INBOUND)) await knex.schema.dropTable(INBOUND)
  if (await knex.schema.hasTable(ADDRESS_STATUS)) await knex.schema.dropTable(ADDRESS_STATUS)
  if (await knex.schema.hasTable(SENDS)) await knex.schema.dropTable(SENDS)
}
