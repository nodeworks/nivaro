import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './partner-fixture.js'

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

const notifyUser = vi.hoisted(() => vi.fn(async () => ({ id: 1 })))
vi.mock('../../../services/notification-channels.js', () => ({
  notifyUser,
  detailColumn: (d: unknown) => JSON.stringify(d)
}))
const visible = vi.hoisted(() => ({
  set: new Set<string>(),
  levels: new Map<string, string>()
}))
vi.mock('../../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(),
  partnerMayOn: vi.fn(
    async (c: { orgId: string }, collection: string, id: string) =>
      visible.levels.get(`${c.orgId}:${collection}:${id}`) ??
      (visible.set.has(`${c.orgId}:${collection}:${id}`) ? 'read' : null)
  )
}))
const display = vi.hoisted(() => ({ template: null as string | null }))
vi.mock('../../../services/collections.js', () => ({
  getCollection: vi.fn(async () => ({ display_template: display.template })),
  getFields: vi.fn(async () => [])
}))

const notify = await import('../../../services/partner/notify.js')
const bus = await import('../../../services/partner/bus.js')
const cfg = await import('../../../services/partner/config.js')

// Partner notifications (services/partner/notify.ts): fixed text, partner link, readable title.

let d: Knex
const opened: Knex[] = []
const events: unknown[] = []
let off: () => void
const app = {} as never

beforeEach(async () => {
  d = await fx.fixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  notifyUser.mockClear()
  visible.set.clear()
  visible.levels.clear()
  visible.set.add(`${fx.ORG_A}:quotes:1`)
  display.template = null
  events.length = 0
  off?.()
  off = bus.onPartnerEvent((e) => events.push(e))
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const call = (i = 0) =>
  notifyUser.mock.calls[i] as unknown as [unknown, string, Record<string, any>]

describe('notifyPartnerOrg', () => {
  it('tells active members only: fixed text, partner category, link on the host origin', async () => {
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '1'
    })
    expect(notifyUser).toHaveBeenCalledTimes(1) // USER_A2 is disabled
    const [, userId, o] = call()
    expect(userId).toBe(fx.USER_A)
    expect(o.category).toBe('partner')
    expect(o.subject).toBe('A record was shared with your organisation')
    expect(o.message).toBe('A new record is now available to your organisation. Roofing')
    expect(o.target).toEqual({
      kind: 'external',
      url: 'https://portal.example.com/records/quotes/1'
    })
    // No collection / item: they would make an internal record link out of it.
    expect(o.collection).toBeUndefined()
    expect(o.item).toBeUndefined()
    expect(events).toContainEqual({ kind: 'notification', userId: fx.USER_A })
  })

  it('the text never holds an internal field: the title comes from readable fields only', async () => {
    // "name" is not in the view: the title is title, never name or secret.
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'comment_reply',
      collection: 'quotes',
      item: '1'
    })
    const text = JSON.stringify(call()[2])
    expect(text).not.toContain('Ignore')
    expect(text).not.toContain('margin')
    // Neither title nor name readable and a template naming a hidden field: the id.
    await d('nivaro_partner_collections').update({
      readable_fields: JSON.stringify(['attachment'])
    })
    cfg.forgetPartnerConfig()
    display.template = '{{title}} {{secret}}'
    notifyUser.mockClear()
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'record_moved',
      collection: 'quotes',
      item: '1'
    })
    expect(call()[2].message).toBe(
      'A record shared with your organisation moved to a new stage. #1'
    )
  })

  it('a display template whose fields are all readable gives the title', async () => {
    await d('nivaro_partner_collections').update({
      readable_fields: JSON.stringify(['secret', 'supplier'])
    })
    cfg.forgetPartnerConfig()
    display.template = '{{secret}} {{supplier}}'
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '1'
    })
    expect(call()[2].message).toContain('margin 40% s1')
  })

  it('the link uses the host origin, never the request; no host = no link', async () => {
    await d('nivaro_partner_hosts').update({ status: 'disabled' })
    cfg.forgetPartnerConfig()
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '1'
    })
    expect(call()[2].target).toBeUndefined()
  })

  it('only about records the member can see; a named user must be an active member', async () => {
    await notify.notifyPartnerOrg(app, fx.ORG_B, {
      kind: 'share_added',
      collection: 'quotes',
      item: '1'
    })
    expect(notifyUser).not.toHaveBeenCalled()
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'comment_reply',
      collection: 'quotes',
      item: '1',
      userId: fx.USER_A2
    })
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'comment_reply',
      collection: 'quotes',
      item: '1',
      userId: fx.USER_B
    })
    expect(notifyUser).not.toHaveBeenCalled()
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'comment_reply',
      collection: 'quotes',
      item: '1',
      userId: fx.USER_A
    })
    expect(notifyUser).toHaveBeenCalledTimes(1)
  })

  it('a disabled organisation and a collection with no view tell nobody; invite_approved needs no record', async () => {
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'share_added',
      collection: 'nivaro_users',
      item: '1'
    })
    await d('nivaro_partner_orgs').where({ id: fx.ORG_B }).update({ status: 'disabled' })
    await notify.notifyPartnerOrg(app, fx.ORG_B, { kind: 'invite_approved' })
    expect(notifyUser).not.toHaveBeenCalled()
    await notify.notifyPartnerOrg(app, fx.ORG_A, { kind: 'invite_approved', userId: fx.USER_A })
    expect(call()[2].subject).toBe('Your invitation was approved')
  })

  it('never throws, even when the notification service does', async () => {
    notifyUser.mockRejectedValueOnce(new Error('boom'))
    await expect(
      notify.notifyPartnerOrg(app, fx.ORG_A, {
        kind: 'share_added',
        collection: 'quotes',
        item: '1'
      })
    ).resolves.toBe(0)
  })
})

describe('notifyPartnerOrg: an extension kind', () => {
  const ext = {
    kind: 'round_sent',
    text: { subject: 'Round 2 sent for BID-7', message: 'Reply by 2026-12-20.' }
  }

  it('stores the extension text as given, links by path, and answers how many were told', async () => {
    const told = await notify.notifyPartnerOrg(app, fx.ORG_A, {
      ...ext,
      collection: 'quotes',
      item: '1',
      path: '/bids/1#questions'
    })
    expect(told).toBe(1) // USER_A2 is disabled
    const [, userId, o] = call()
    expect(userId).toBe(fx.USER_A)
    expect(o.subject).toBe('Round 2 sent for BID-7')
    // No record title is added to an extension's own words.
    expect(o.message).toBe('Reply by 2026-12-20.')
    expect(o.category).toBe('partner')
    expect(o.target).toEqual({
      kind: 'external',
      url: 'https://portal.example.com/bids/1#questions'
    })
    // The kind rides the source: it is stored in detail.why by notifyUser.
    expect(o.source).toEqual({ kind: 'partner:round_sent' })
    expect(events).toContainEqual({ kind: 'notification', userId: fx.USER_A })
  })

  it('core kinds also carry their kind, and need no text', async () => {
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '1'
    })
    expect(call()[2].source).toEqual({ kind: 'partner:share_added' })
  })

  it('an unknown kind without text tells nobody; text is capped', async () => {
    expect(await notify.notifyPartnerOrg(app, fx.ORG_A, { kind: 'whatever' })).toBe(0)
    expect(notifyUser).not.toHaveBeenCalled()
    await notify.notifyPartnerOrg(app, fx.ORG_A, {
      kind: 'long',
      text: { subject: 's'.repeat(500), message: 'm'.repeat(5000) }
    })
    expect(call()[2].subject).toHaveLength(200)
    expect(call()[2].message).toHaveLength(1000)
  })

  it('refuses a path that is not a plain path on the host', async () => {
    for (const path of [
      'https://evil.example/x',
      '//evil.example/x',
      '/a//b',
      '/a b',
      '/a\\b',
      '/a<b>',
      `/${'x'.repeat(201)}`,
      ''
    ])
      expect(await notify.notifyPartnerOrg(app, fx.ORG_A, { ...ext, path })).toBe(0)
    expect(notifyUser).not.toHaveBeenCalled()
    expect(
      await notify.notifyPartnerOrg(app, fx.ORG_A, { ...ext, path: '/bids/1?a=b&c=d#x' })
    ).toBe(1)
    expect(notify.partnerNotifyPathOk('/')).toBe(true)
  })

  it('default link with a record; no record and no path = no link', async () => {
    await notify.notifyPartnerOrg(app, fx.ORG_A, { ...ext, collection: 'quotes', item: '1' })
    expect(call()[2].target.url).toBe('https://portal.example.com/records/quotes/1')
    notifyUser.mockClear()
    await notify.notifyPartnerOrg(app, fx.ORG_A, ext)
    expect(call()[2].target).toBeUndefined()
  })

  it('the wall is judged per member, at least minMay', async () => {
    // A second active member who sees nothing on the record.
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'active' })
    visible.levels.set(`${fx.ORG_A}:quotes:1`, 'read')
    expect(
      await notify.notifyPartnerOrg(app, fx.ORG_A, { ...ext, collection: 'quotes', item: '1' })
    ).toBe(2)
    notifyUser.mockClear()
    // Both only read: a 'reply' floor tells nobody.
    expect(
      await notify.notifyPartnerOrg(app, fx.ORG_A, {
        ...ext,
        collection: 'quotes',
        item: '1',
        minMay: 'reply'
      })
    ).toBe(0)
    expect(notifyUser).not.toHaveBeenCalled()
    visible.levels.set(`${fx.ORG_A}:quotes:1`, 'edit')
    expect(
      await notify.notifyPartnerOrg(app, fx.ORG_A, {
        ...ext,
        collection: 'quotes',
        item: '1',
        minMay: 'reply'
      })
    ).toBe(2)
  })

  it('does not count a person whose delivery was dropped or failed', async () => {
    await d('nivaro_partner_members').where({ user_id: fx.USER_A2 }).update({ status: 'active' })
    notifyUser.mockResolvedValueOnce({ id: null, decision: { dropped: true } } as never)
    expect(await notify.notifyPartnerOrg(app, fx.ORG_A, ext)).toBe(1)
    notifyUser.mockRejectedValueOnce(new Error('boom'))
    notifyUser.mockResolvedValueOnce({ id: 2 } as never)
    expect(await notify.notifyPartnerOrg(app, fx.ORG_A, ext)).toBe(1)
  })
})

describe('importPartnerNotification', () => {
  beforeEach(async () => {
    await d.schema.createTable('nivaro_notifications', (t) => {
      t.increments('id')
      t.dateTime('timestamp')
      t.string('status').defaultTo('inbox')
      t.string('recipient')
      t.string('subject')
      t.text('message')
      t.string('category')
      t.string('lane')
      t.string('kind')
      t.text('target')
      t.text('detail')
      t.dateTime('read_at')
    })
  })
  const base = () => ({
    userId: fx.USER_A,
    orgId: fx.ORG_A,
    kind: 'reply_due',
    subject: 'Reply due',
    message: 'Bid BID-7 is due.',
    path: '/bids/7',
    createdAt: '2026-11-01T10:00:00.000Z',
    readAt: null as string | null
  })

  it('stores one partner row like a live one, with no fan-out and no event', async () => {
    const id = await notify.importPartnerNotification(base())
    const row = await d('nivaro_notifications').where({ id }).first()
    expect(row.recipient).toBe(fx.USER_A)
    expect(row.category).toBe('partner')
    expect(row.lane).toBe('fyi')
    expect(row.status).toBe('inbox')
    expect(row.kind).toBe('external')
    expect(JSON.parse(row.target)).toEqual({
      kind: 'external',
      url: 'https://portal.example.com/bids/7'
    })
    expect(JSON.parse(row.detail).why.kind).toBe('partner:reply_due')
    expect(new Date(row.timestamp).toISOString()).toBe('2026-11-01T10:00:00.000Z')
    expect(notifyUser).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('keeps read state, allows no path, refuses bad input', async () => {
    const id = await notify.importPartnerNotification({
      ...base(),
      path: null,
      readAt: '2026-11-02T10:00:00.000Z'
    })
    const row = await d('nivaro_notifications').where({ id }).first()
    expect(row.status).toBe('read')
    expect(row.target).toBeNull()
    expect(row.read_at).toBeTruthy()
    for (const bad of [
      { kind: 'Bad Kind' },
      { path: 'https://x.example' },
      { subject: ' ' },
      { createdAt: 'not a date' },
      { userId: '' }
    ])
      await expect(notify.importPartnerNotification({ ...base(), ...bad })).rejects.toMatchObject({
        code: 'INVALID'
      })
    // Not a member of that organisation / unknown organisation.
    await expect(
      notify.importPartnerNotification({ ...base(), userId: fx.USER_B })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      notify.importPartnerNotification({ ...base(), orgId: '99999999-9999-4999-8999-999999999999' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
