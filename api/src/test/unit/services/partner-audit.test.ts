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

const seen = vi.hoisted(() => ({
  keys: new Set<string>(),
  calls: [] as Array<{ key: string; ttl: number }>
}))
const logActivity = vi.hoisted(() => vi.fn(async (_o?: unknown) => 1))
vi.mock('../../../services/activity.js', () => ({
  logActivity,
  // The fold: a key seen once answers null (written already inside the window).
  logActivityThrottled: vi.fn(async (_r: unknown, key: string, ttl: number, opts: unknown) => {
    seen.calls.push({ key, ttl })
    if (seen.keys.has(key)) return null
    seen.keys.add(key)
    return logActivity(opts as never)
  })
}))

const audit = await import('../../../services/partner/audit.js')
const cfg = await import('../../../services/partner/config.js')

// Partner audit (services/partner/audit.ts): folded reads, clean detail, staff shown as "Staff".

let d: Knex
const opened: Knex[] = []
const A = {
  userId: fx.USER_A,
  orgId: fx.ORG_A,
  orgItemId: 's1',
  workspaceId: fx.WS,
  isOrgAdmin: true
}
const app = { redis: {}, log: { warn: vi.fn() } } as never
const rows = () => d('nivaro_partner_activity').orderBy('id')

beforeEach(async () => {
  d = await fx.fixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  seen.keys.clear()
  seen.calls.length = 0
  logActivity.mockClear()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

describe('partnerAudit', () => {
  it('a read is folded: one pair of rows per person per record per day, keyed by tenant', async () => {
    const t = { collection: 'quotes', item: '1' }
    await audit.partnerAudit(app, undefined, A, 'read', t)
    await audit.partnerAudit(app, undefined, A, 'read', t)
    await audit.partnerAudit(app, undefined, A, 'read', { collection: 'quotes', item: '2' })
    expect(await rows()).toHaveLength(2)
    expect(logActivity).toHaveBeenCalledTimes(2)
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'partner',
        user: fx.USER_A,
        collection: 'quotes',
        item: '1'
      })
    )
    expect(seen.calls[0]).toEqual({ key: `partner-read:${''}:${fx.USER_A}:quotes:1`, ttl: 86400 })
  })

  it('another person reads the same record: a row of their own', async () => {
    const t = { collection: 'quotes', item: '1' }
    await audit.partnerAudit(app, undefined, A, 'read', t)
    await audit.partnerAudit(app, undefined, { ...A, userId: fx.USER_A2 }, 'read', t)
    expect(await rows()).toHaveLength(2)
  })

  it('other actions always write both rows; no record = partner row only', async () => {
    await audit.partnerAudit(app, undefined, A, 'update', { collection: 'quotes', item: '1' })
    await audit.partnerAudit(app, undefined, A, 'update', { collection: 'quotes', item: '1' })
    await audit.partnerAudit(app, undefined, A, 'sign_in')
    expect(await rows()).toHaveLength(3)
    expect(logActivity).toHaveBeenCalledTimes(2)
    expect((await rows())[2]).toMatchObject({
      action: 'sign_in',
      collection: null,
      org_id: fx.ORG_A,
      user_id: fx.USER_A
    })
  })

  it('detail never carries a value or a field name outside the view', async () => {
    await audit.partnerAudit(
      app,
      undefined,
      A,
      'update',
      { collection: 'quotes', item: '1' },
      {
        fields: ['title', 'secret'],
        secret: 'margin 40%',
        title: 'Roofing 2',
        count: 2,
        nested: { secret: 'x' },
        note: 'free text'
      }
    )
    const detail = JSON.parse((await rows())[0].detail as string)
    expect(detail).toEqual({ fields: ['title'], title: 'Roofing 2', count: 2 })
    expect(JSON.stringify(detail)).not.toContain('margin')
    expect(JSON.stringify(detail)).not.toContain('secret')
  })

  it('a failing write never throws into the request', async () => {
    holder.db = null
    await expect(
      audit.partnerAudit(app, undefined, A, 'create', { collection: 'quotes', item: '1' })
    ).resolves.toBeUndefined()
  })
})

describe('listPartnerActivity', () => {
  it("names the organisation's own people and shows everyone else as Staff", async () => {
    await audit.partnerAudit(app, undefined, A, 'update', { collection: 'quotes', item: '1' })
    await audit.recordPartnerActivity({
      orgId: fx.ORG_A,
      userId: fx.STAFF,
      action: 'share',
      collection: 'quotes',
      item: '1'
    })
    await audit.recordPartnerActivity({
      orgId: fx.ORG_B,
      userId: fx.USER_B,
      action: 'read',
      collection: 'quotes',
      item: '2'
    })
    const list = await audit.listPartnerActivity({ orgId: fx.ORG_A })
    expect(list.map((r) => [r.action, r.userName])).toEqual([
      ['share', 'Staff'],
      ['update', 'Ann Acme']
    ])
    expect(list[0].userId).toBeNull()
    expect(list.some((r) => r.userName === 'Sam Staff' || r.userName === 'Bob Bolt')).toBe(false)
  })

  it('filters by record and since, and caps the limit', async () => {
    for (const item of ['1', '1', '2'])
      await audit.recordPartnerActivity({
        orgId: fx.ORG_A,
        userId: fx.USER_A,
        action: 'update',
        collection: 'quotes',
        item
      })
    expect(
      await audit.listPartnerActivity({ orgId: fx.ORG_A, collection: 'quotes', item: '1' })
    ).toHaveLength(2)
    expect(await audit.listPartnerActivity({ orgId: fx.ORG_A, limit: 1 })).toHaveLength(1)
    expect(
      await audit.listPartnerActivity({ orgId: fx.ORG_A, since: new Date(Date.now() + 60_000) })
    ).toHaveLength(0)
  })
})
