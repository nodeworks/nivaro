import type { Knex } from 'knex'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Final review I-2: an outside DM (`ch:out-*`, kind outside_dm) runs the 1:1 DM fan-out for its
// STAFF side (push grouped per room, out-of-office reply, unread-DM email fallback), exactly like
// an internal DM. A partner recipient keeps partner-category notices only (notifyPartnersOfChat);
// no staff push, auto-reply or email timer is ever aimed at a partner account.

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (holder.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = holder.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1),
  logActivityThrottled: vi.fn(async () => 1)
}))
const push = vi.hoisted(() => ({ send: vi.fn(async (..._a: unknown[]) => 1) }))
vi.mock('../../../services/web-push.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/web-push.js')>()),
  sendWebPush: push.send
}))
const notes = vi.hoisted(() => ({
  staff: vi.fn(async (..._a: unknown[]) => undefined),
  partner: vi.fn(async (..._a: unknown[]) => 1)
}))
vi.mock('../../../services/notification-channels.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/notification-channels.js')>()),
  notifyUser: notes.staff
}))
vi.mock('../../../services/partner/chat-notify.js', () => ({
  notifyPartnersOfChat: notes.partner
}))

const outside = await import('../../../services/chat-outside.js')
const send = await import('../../../services/chat-send.js')
const chat = await import('../../../services/chat.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []
const noop = () => {}
// The flow trigger at the very end of a fan-out logs an error here (no nivaro_flows table): a
// fan-out has finished once logError was called for it.
const logError = vi.fn()
const app = { log: { warn: noop, info: noop, error: logError, debug: noop } } as never
const U = (v: string) => v.toUpperCase()
let timers: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  await d.schema.alterTable('nivaro_users', (t) => {
    t.boolean('is_out_of_office')
    t.dateTime('ooo_end')
    t.uuid('delegate_id')
    t.text('preferences')
  })
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? [fx.STAFF] : []))
  push.send.mockClear()
  notes.staff.mockClear()
  notes.partner.mockClear()
  logError.mockClear()
  timers = vi.spyOn(globalThis, 'setTimeout')
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

async function dm(a: string, b: string) {
  return (
    await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_dm',
      name: 'Talk',
      memberIds: [a, b],
      createdBy: null
    })
  ).room
}

async function post(sender: string, room: string, message: string) {
  const partner = sender.startsWith('a0')
  await send.postChatMessage(
    app,
    {
      user: fx.asUser(sender, partner ? null : fx.STAFF_ROLE),
      isAdmin: false,
      ...(partner ? { partner: { orgId: fx.ORG_A } } : {})
    },
    { room, message }
  )
  await vi.waitFor(() => expect(logError).toHaveBeenCalled(), { timeout: 15_000 })
}

/** Unread-DM email timers scheduled (the DM fan-out's 30 min + 5 s fallback). */
const emailTimers = () =>
  timers.mock.calls.filter((c: unknown[]) => c[1] === send.DM_EMAIL_AFTER_MS + 5_000).length

describe('outside DM fan-out (review I-2)', () => {
  it('a vendor message in an outside DM reaches the staff peer like a DM', {
    timeout: 20_000
  }, async () => {
    const room = await dm(fx.STAFF, fx.USER_A)
    await post(fx.USER_A, room, 'Is the roof quote ready?')
    expect(push.send).toHaveBeenCalledTimes(1)
    const [to, payload] = push.send.mock.calls[0] as [string, Record<string, unknown>]
    expect(U(to)).toBe(U(fx.STAFF))
    expect(payload).toMatchObject({ tag: `chat-${room}`, room })
    expect(emailTimers()).toBe(1)
    // never a staff notice for anyone in the room (the partner side is told as a partner)
    expect(notes.staff).not.toHaveBeenCalled()
    expect(notes.partner).toHaveBeenCalledTimes(1)
  })

  it('a staff message to a vendor never sends a staff push, auto-reply or email timer', {
    timeout: 20_000
  }, async () => {
    await d('nivaro_users').where({ id: fx.USER_A }).update({ is_out_of_office: true })
    const room = await dm(fx.STAFF, fx.USER_A)
    await post(fx.STAFF, room, 'Yes, sent.')
    expect(push.send).not.toHaveBeenCalled()
    expect(emailTimers()).toBe(0)
    expect(notes.staff).not.toHaveBeenCalled()
    expect(notes.partner).toHaveBeenCalledTimes(1)
    expect(await d('chat_messages').where({ room })).toHaveLength(1)
  })

  it('a muted staff peer gets no push but still the email timer, like an internal DM', {
    timeout: 20_000
  }, async () => {
    const room = await dm(fx.STAFF, fx.USER_A)
    await d('nivaro_chat_memberships').where({ room, user: fx.STAFF }).update({ is_muted: true })
    await post(fx.USER_A, room, 'ping')
    expect(push.send).not.toHaveBeenCalled()
    expect(emailTimers()).toBe(1)
  })

  it('an out-of-office staff peer answers once, naming a delegate only when the org may reach them', {
    timeout: 20_000
  }, async () => {
    await d('nivaro_users')
      .where({ id: fx.STAFF })
      .update({ is_out_of_office: true, delegate_id: fx.STAFF2 })
    const room = await dm(fx.STAFF, fx.USER_A)
    await post(fx.USER_A, room, 'hello?')
    const auto = await d('chat_messages').where({ room, sender: fx.STAFF })
    expect(auto).toHaveLength(1)
    expect(auto[0].message).toContain('out of office')
    // Tia (STAFF2) is not reachable by Acme: her name never reaches the vendor
    expect(auto[0].message).not.toContain('Tia')

    // reachable delegate: named
    await d('chat_messages').where({ room, sender: fx.STAFF }).del()
    await d('nivaro_partner_team_staff').insert({
      partner_org_id: fx.ORG_A,
      user_id: fx.STAFF2,
      added_at: new Date()
    })
    reach.forgetPartnerReach()
    logError.mockClear()
    await post(fx.USER_A, room, 'anyone?')
    const again = await d('chat_messages').where({ room, sender: fx.STAFF })
    expect(again).toHaveLength(1)
    expect(again[0].message).toContain('Tia')
  })

  it('an outside group still notifies only on urgent, like an internal group DM', {
    timeout: 20_000
  }, async () => {
    const room = (
      await outside.createOutsideRoom({
        orgId: fx.ORG_A,
        kind: 'outside_group',
        name: 'Group',
        memberIds: [fx.STAFF, fx.USER_A],
        createdBy: null
      })
    ).room
    await post(fx.USER_A, room, 'hi all')
    expect(push.send).not.toHaveBeenCalled()
    expect(emailTimers()).toBe(0)
  })
})
