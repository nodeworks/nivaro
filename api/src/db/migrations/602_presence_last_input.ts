import type { Knex } from 'knex'

/**
 * `user_presence.last_input` (#1394): the last DELIBERATE input a client saw — a key, a click,
 * a tap — beside `last_active`, which counts any sign of presence (a mouse passing over the
 * window, a scroll, focus). Idle keeps reading `last_active`; the "stuck" chip reads this, so a
 * record page left open all afternoon under a wandering pointer no longer reads as someone at
 * the keyboard and not getting anywhere (EFP prod 2026-12-03: "stuck for 3h 20m").
 *
 * Null for rows written by a client that does not report it: the stuck rule falls back to
 * `last_active` there. user_presence is a legacy table on older installs (migration 540 creates
 * it everywhere else), hence the guards.
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('user_presence'))) return
  if (await knex.schema.hasColumn('user_presence', 'last_input')) return
  await knex.schema.alterTable('user_presence', (t) => {
    t.dateTime('last_input').nullable()
  })
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('user_presence'))) return
  if (!(await knex.schema.hasColumn('user_presence', 'last_input'))) return
  await knex.schema.alterTable('user_presence', (t) => t.dropColumn('last_input'))
}
