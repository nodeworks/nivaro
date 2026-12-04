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
vi.mock('../../../services/notification-channels.js', () => ({ notifyUser }))
const visible = vi.hoisted(() => ({ set: new Set<string>() }))
vi.mock('../../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(),
  partnerMayOn: vi.fn(async (c: { orgId: string }, collection: string, id: string) =>
    visible.set.has(`${c.orgId}:${collection}:${id}`) ? 'read' : null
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
    ).resolves.toBeUndefined()
  })
})
