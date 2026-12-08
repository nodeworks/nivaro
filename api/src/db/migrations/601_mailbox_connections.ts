import type { Knex } from 'knex'
import { utcNow } from '../dialect.js'
import { longText } from '../portable-ddl.js'

/**
 * Connected mailboxes (Settings → Microsoft → Connected mailboxes): an admin signs in once in the
 * browser as someone who may read a shared mailbox (delegated Mail.Read.Shared); Nivaro keeps
 * that sign-in's refresh token and reads the mailbox's inbox every five minutes, READ-ONLY, handing
 * each new message to extension listeners (`ctx.mailboxes.onMessage`). Created on every install,
 * each table skipped when it already exists. No foreign keys.
 *
 *  - nivaro_mailbox_connections  one row per watched mailbox: mailbox_address (lower-case, unique),
 *                                connected_user (the UPN that signed in), connected_at, created_by,
 *                                refresh_token (SEALED with the app's key, rotated on every use,
 *                                never answered by any route), delta_link (the Graph delta or next
 *                                link to resume from), read_from (messages received before it are
 *                                never delivered: set at the first connect, kept on a reconnect),
 *                                last_read_at (last good read), last_error + last_error_at,
 *                                error_notified_at (admins told once per failure streak), enabled,
 *                                auth_mode 'connected' (the delegated sign-in above, Mail.Read.Shared)
 *                                | 'app' (the app registration's own client-credentials token,
 *                                application Mail.Read; no sign-in, refresh_token stays null),
 *                                read_after (Graph's Retry-After: nothing is asked before it)
 *  - nivaro_mailbox_messages     what was already handed to listeners, per connection: message_key
 *                                = sha256 of the Graph message id, imid_key = sha256 of the
 *                                internetMessageId (a reply-all copy, or a message moved out and
 *                                back, is not delivered twice), claimed_at / delivered_at;
 *                                attempts + retry_id (the Graph id, kept only while it waits) for a
 *                                message every listener failed on, retried by later runs up to 5
 *                                times, then failed_at (counted on the Settings card + readiness);
 *                                first_down_at = first time its read found Graph down (429/5xx/no
 *                                answer; spends no attempt), failed after 24 h of that;
 *                                listener_state = JSON {"<extension>#<n>": done|skipped|failed}:
 *                                what each listener answered, so a retry reaches only the
 *                                listeners that failed and a message is delivered only when none
 *                                did (the card counts failures per extension)
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('nivaro_mailbox_connections'))) {
    await knex.schema.createTable('nivaro_mailbox_connections', (t) => {
      t.increments('id').primary()
      t.string('mailbox_address', 320).notNullable().unique('ux_nivaro_mailbox_connections_addr')
      t.string('connected_user', 320).nullable()
      t.dateTime('connected_at').nullable()
      t.uuid('created_by').nullable()
      longText(t, knex, 'refresh_token').nullable()
      longText(t, knex, 'delta_link').nullable()
      t.dateTime('read_from').nullable()
      t.dateTime('last_read_at').nullable()
      longText(t, knex, 'last_error').nullable()
      t.dateTime('last_error_at').nullable()
      t.dateTime('error_notified_at').nullable()
      t.boolean('enabled').notNullable().defaultTo(true)
      t.string('auth_mode', 16).notNullable().defaultTo('connected')
      t.dateTime('read_after').nullable()
      t.dateTime('created_at').nullable().defaultTo(utcNow(knex))
      t.dateTime('updated_at').nullable()
    })
  } else {
    // A database that ran an earlier draft of this migration (unreleased).
    if (!(await knex.schema.hasColumn('nivaro_mailbox_connections', 'auth_mode')))
      await knex.schema.alterTable('nivaro_mailbox_connections', (t) => {
        t.string('auth_mode', 16).notNullable().defaultTo('connected')
      })
    if (!(await knex.schema.hasColumn('nivaro_mailbox_connections', 'read_after')))
      await knex.schema.alterTable('nivaro_mailbox_connections', (t) => {
        t.dateTime('read_after').nullable()
      })
  }

  if (!(await knex.schema.hasTable('nivaro_mailbox_messages'))) {
    await knex.schema.createTable('nivaro_mailbox_messages', (t) => {
      t.increments('id').primary()
      t.integer('connection_id').notNullable()
      t.string('message_key', 64).notNullable()
      t.string('imid_key', 64).nullable()
      t.dateTime('received_at').nullable()
      t.dateTime('claimed_at').nullable()
      t.dateTime('delivered_at').nullable()
      t.integer('attempts').notNullable().defaultTo(0)
      longText(t, knex, 'retry_id').nullable()
      t.dateTime('failed_at').nullable()
      t.dateTime('first_down_at').nullable()
      longText(t, knex, 'listener_state').nullable()
      t.unique(['connection_id', 'message_key'], {
        indexName: 'ux_nivaro_mailbox_messages_key'
      })
      t.index(['connection_id', 'imid_key'], 'ix_nivaro_mailbox_messages_imid')
      t.index(['claimed_at'], 'ix_nivaro_mailbox_messages_claimed')
    })
  } else {
    // A database that ran an earlier draft of this migration (unreleased).
    if (!(await knex.schema.hasColumn('nivaro_mailbox_messages', 'attempts')))
      await knex.schema.alterTable('nivaro_mailbox_messages', (t) => {
        t.integer('attempts').notNullable().defaultTo(0)
      })
    if (!(await knex.schema.hasColumn('nivaro_mailbox_messages', 'retry_id')))
      await knex.schema.alterTable('nivaro_mailbox_messages', (t) => {
        longText(t, knex, 'retry_id').nullable()
      })
    if (!(await knex.schema.hasColumn('nivaro_mailbox_messages', 'failed_at')))
      await knex.schema.alterTable('nivaro_mailbox_messages', (t) => {
        t.dateTime('failed_at').nullable()
      })
    if (!(await knex.schema.hasColumn('nivaro_mailbox_messages', 'first_down_at')))
      await knex.schema.alterTable('nivaro_mailbox_messages', (t) => {
        t.dateTime('first_down_at').nullable()
      })
    if (!(await knex.schema.hasColumn('nivaro_mailbox_messages', 'listener_state')))
      await knex.schema.alterTable('nivaro_mailbox_messages', (t) => {
        longText(t, knex, 'listener_state').nullable()
      })
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('nivaro_mailbox_messages')
  await knex.schema.dropTableIfExists('nivaro_mailbox_connections')
}
