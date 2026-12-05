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

const logActivity = vi.hoisted(() => vi.fn(async (_o?: unknown) => 1))
vi.mock('../../../services/activity.js', () => ({
  logActivity,
  logActivityThrottled: vi.fn(async () => 1)
}))
const notifyPartnerOrg = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../../services/partner/notify.js', () => ({ notifyPartnerOrg }))
vi.mock('../../../services/io-holder.js', () => ({ getIo: () => undefined }))

const shares = await import('../../../services/partner/shares.js')
const bus = await import('../../../services/partner/bus.js')
const cfg = await import('../../../services/partner/config.js')
const { runPartnerShare } = await import('../../../services/flow-executor.js')

// Manual and code shares of a record with a partner organisation (services/partner/shares.ts).

let d: Knex
const opened: Knex[] = []
const events: unknown[] = []
let off: () => void

beforeEach(async () => {
  d = await fx.fixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  logActivity.mockClear()
  notifyPartnerOrg.mockClear()
  events.length = 0
  off?.()
  off = bus.onPartnerEvent((e) => events.push(e))
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const base = {
  collection: 'quotes',
  item: '1',
  orgId: fx.ORG_A,
  may: 'read' as const,
  source: 'manual' as const,
  by: fx.STAFF
}

describe('sharePartnerRecord', () => {
  it('inserts a share, emits share_added, logs the record activity and a partner row', async () => {
    const { id } = await shares.sharePartnerRecord(base)
    expect(id).toBeGreaterThan(0)
    const row = await d('nivaro_partner_shares').where({ id }).first()
    expect(row).toMatchObject({
      collection: 'quotes',
      item: '1',
      org_id: fx.ORG_A,
      may: 'read',
      source: 'manual',
      created_by: fx.STAFF
    })
    expect(events).toContainEqual({
      kind: 'share_added',
      orgId: fx.ORG_A,
      collection: 'quotes',
      item: '1'
    })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'quotes', item: '1', comment: 'Shared with Acme' })
    )
    const act = await d('nivaro_partner_activity').where({ org_id: fx.ORG_A }).first()
    expect(act).toMatchObject({ action: 'share', collection: 'quotes', item: '1' })
  })

  it('upserts on the unique key: same id, new may and expiry', async () => {
    const a = await shares.sharePartnerRecord(base)
    const until = new Date(Date.now() + 86400_000)
    const b = await shares.sharePartnerRecord({ ...base, may: 'edit', expiresAt: until })
    expect(b.id).toBe(a.id)
    expect(await d('nivaro_partner_shares').count({ n: '*' }).first()).toMatchObject({ n: 1 })
    expect(await d('nivaro_partner_shares').where({ id: a.id }).first()).toMatchObject({
      may: 'edit'
    })
  })

  it('a manual and a code share are two rows', async () => {
    await shares.sharePartnerRecord(base)
    await shares.sharePartnerRecord({ ...base, source: 'code', sourceRef: 'flow:9' })
    expect(await d('nivaro_partner_shares').count({ n: '*' }).first()).toMatchObject({ n: 2 })
  })

  it('refuses a collection with no view in the org workspace, a missing row, a bad may and an unknown org', async () => {
    await expect(
      shares.sharePartnerRecord({ ...base, collection: 'unlisted' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(shares.sharePartnerRecord({ ...base, item: '99' })).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(
      shares.sharePartnerRecord({ ...base, may: 'admin' as never })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      shares.sharePartnerRecord({ ...base, orgId: 'ffffffff-0000-4000-8000-000000000000' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await d('nivaro_partner_shares').count({ n: '*' }).first()).toMatchObject({ n: 0 })
    expect(events).toEqual([])
  })
})

describe('repeat shares are silent', () => {
  it('the same may and expiry again: no event, no activity, no partner row; a changed may speaks', async () => {
    const until = new Date(Date.now() + 86400_000)
    const first = await shares.sharePartnerRecord({ ...base, expiresAt: until })
    expect(first).toMatchObject({ created: true, changed: false, item: '1' })
    events.length = 0
    logActivity.mockClear()
    const again = await shares.sharePartnerRecord({ ...base, expiresAt: new Date(until) })
    expect(again).toMatchObject({ id: first.id, created: false, changed: false, item: '1' })
    expect(events).toEqual([])
    expect(logActivity).not.toHaveBeenCalled()
    expect(await d('nivaro_partner_activity').count({ n: '*' }).first()).toMatchObject({ n: 1 })
    const up = await shares.sharePartnerRecord({ ...base, may: 'edit', expiresAt: until })
    expect(up).toMatchObject({ created: false, changed: true })
    expect(events).toHaveLength(1)
    expect(logActivity).toHaveBeenCalledTimes(1)
  })

  it('refuses system collections for every caller', async () => {
    await expect(
      shares.sharePartnerRecord({ ...base, collection: 'nivaro_users', item: fx.USER_A })
    ).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('the flow step notifies on the first run only, with the stored key', async () => {
    const ctx = {
      flowId: '7',
      flowName: 'F',
      trigger: 'test',
      payload: {},
      userId: fx.STAFF,
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
    } as never
    const op = {
      id: 'o',
      flow: '7',
      name: 'S',
      key: 's',
      type: 'partner-share',
      position_x: 0,
      position_y: 0,
      options: JSON.stringify({
        action: 'share',
        collection: 'quotes',
        item: '2',
        org_item: 's1',
        may: 'reply'
      }),
      resolve: null,
      reject: null
    } as never
    await runPartnerShare(op, { payload: {} } as never, ctx)
    await runPartnerShare(op, { payload: {} } as never, ctx)
    await runPartnerShare(op, { payload: {} } as never, ctx)
    expect(notifyPartnerOrg).toHaveBeenCalledTimes(1)
    expect(notifyPartnerOrg).toHaveBeenCalledWith(expect.anything(), fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '2'
    })
  })
})

describe('listPartnerShares', () => {
  it('flags an expired share and filters by org / record', async () => {
    await shares.sharePartnerRecord({ ...base, expiresAt: new Date(Date.now() - 1000) })
    await shares.sharePartnerRecord({ ...base, orgId: fx.ORG_B, item: '2' })
    const all = await shares.listPartnerShares({})
    expect(all).toHaveLength(2)
    expect(all.find((r) => r.orgId === fx.ORG_A)).toMatchObject({
      expired: true,
      orgName: 'Acme',
      may: 'read',
      source: 'manual'
    })
    expect(all.find((r) => r.orgId === fx.ORG_B)?.expired).toBe(false)
    expect(await shares.listPartnerShares({ orgId: fx.ORG_B })).toHaveLength(1)
    expect(await shares.listPartnerShares({ collection: 'quotes', item: '1' })).toHaveLength(1)
  })
})

describe('unsharePartnerRecord', () => {
  it('a manual unshare leaves the code share; no source removes both', async () => {
    await shares.sharePartnerRecord(base)
    await shares.sharePartnerRecord({ ...base, source: 'code', sourceRef: 'flow:9' })
    events.length = 0
    expect(
      await shares.unsharePartnerRecord({
        collection: 'quotes',
        item: '1',
        orgId: fx.ORG_A,
        source: 'manual',
        by: fx.STAFF
      })
    ).toBe(1)
    const left = await shares.listPartnerShares({ item: '1' })
    expect(left.map((r) => r.source)).toEqual(['code'])
    expect(events).toContainEqual({
      kind: 'share_removed',
      orgId: fx.ORG_A,
      collection: 'quotes',
      item: '1'
    })
    expect(
      await shares.unsharePartnerRecord({
        collection: 'quotes',
        item: '1',
        orgId: fx.ORG_A,
        by: fx.STAFF
      })
    ).toBe(1)
    expect(await shares.listPartnerShares({ item: '1' })).toEqual([])
  })

  it('removes nothing and says nothing when there is no share; never touches field-driven access', async () => {
    // Record 1 reaches Acme through its sharing field (supplier = s1): no share row exists.
    expect(
      await shares.unsharePartnerRecord({
        collection: 'quotes',
        item: '1',
        orgId: fx.ORG_A,
        by: fx.STAFF
      })
    ).toBe(0)
    expect(events).toEqual([])
    expect(await d('quotes').where({ id: '1' }).first()).toMatchObject({ supplier: 's1' })
  })
})

describe('item key', () => {
  it("stores the record's id the way the database prints it, whatever case was typed", async () => {
    const id = 'abcdef01-2345-4678-89ab-cdef01234567'
    await d.schema.createTable('docs', (t) => t.uuid('id').primary())
    await d('docs').insert({ id })
    await d('nivaro_partner_collections').insert({
      workspace_id: fx.WS,
      collection: 'docs',
      readable_fields: '[]'
    })
    cfg.forgetPartnerConfig()
    await shares.sharePartnerRecord({ ...base, collection: 'docs', item: id.toUpperCase() })
    const row = await d('nivaro_partner_shares').where({ collection: 'docs' }).first()
    const printed = (await d('docs').select(d.raw('CAST(id AS TEXT) AS t')).first()) as {
      t: string
    }
    expect(row.item).toBe(printed.t)
    // Listing and unsharing by the typed form find it.
    expect(
      await shares.listPartnerShares({ collection: 'docs', item: id.toUpperCase() })
    ).toHaveLength(1)
    expect(
      await shares.unsharePartnerRecord({
        collection: 'docs',
        item: id.toUpperCase(),
        orgId: fx.ORG_A,
        by: null
      })
    ).toBe(1)
  })
})

describe('item key more', () => {
  it("a text-key collection with rows 'ABC' and 'abc': sharing 'abc' stores 'abc'", async () => {
    await d.raw('create table codes (id text collate binary primary key)')
    await d('codes').insert([{ id: 'ABC' }, { id: 'abc' }])
    await d('nivaro_partner_collections').insert({
      workspace_id: fx.WS,
      collection: 'codes',
      readable_fields: '[]'
    })
    cfg.forgetPartnerConfig()
    await shares.sharePartnerRecord({ ...base, collection: 'codes', item: 'abc' })
    expect((await d('nivaro_partner_shares').where({ collection: 'codes' }).first()).item).toBe(
      'abc'
    )
    // Not typed exactly and not a uuid column: no row, nothing guessed.
    await expect(
      shares.sharePartnerRecord({ ...base, collection: 'codes', item: 'aBc' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('a uuid column: two rows differing only by case are refused', async () => {
    await d.schema.createTable('twins', (t) => t.uuid('id'))
    const id = 'abcdef01-2345-4678-89ab-cdef01234567'
    await d('twins').insert([{ id }, { id: id.toUpperCase() }])
    await d('nivaro_partner_collections').insert({
      workspace_id: fx.WS,
      collection: 'twins',
      readable_fields: '[]'
    })
    cfg.forgetPartnerConfig()
    const mixed = `${id.slice(0, 8).toUpperCase()}${id.slice(8)}`
    await expect(
      shares.sharePartnerRecord({ ...base, collection: 'twins', item: mixed })
    ).rejects.toMatchObject({ code: 'INVALID' })
    expect(await d('nivaro_partner_shares').where({ collection: 'twins' })).toHaveLength(0)
  })
})

describe('code API', () => {
  it('codeSharePartnerRecord shares by linked item as a code share with the reference', async () => {
    const r = await shares.codeSharePartnerRecord({
      action: 'share',
      collection: 'quotes',
      item: '1',
      orgItem: 's2',
      may: 'reply',
      sourceRef: 'ext:my-ext',
      by: null
    })
    expect(r).toMatchObject({ orgId: fx.ORG_B, shared: true })
    expect(await d('nivaro_partner_shares').first()).toMatchObject({
      source: 'code',
      source_ref: 'ext:my-ext',
      may: 'reply',
      org_id: fx.ORG_B
    })
    await expect(
      shares.codeSharePartnerRecord({
        action: 'share',
        collection: 'quotes',
        item: '1',
        orgItem: 'nope',
        sourceRef: 'ext:x',
        by: null
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    const gone = await shares.codeSharePartnerRecord({
      action: 'unshare',
      collection: 'quotes',
      item: '1',
      orgItem: 's2',
      sourceRef: 'ext:my-ext',
      by: null
    })
    expect(gone.removed).toBe(1)
  })

  it('the same linked item in two workspaces: refused without a workspace, the right org with one', async () => {
    const WS2 = 'dddddddd-4444-4444-8444-444444444444'
    const ORG_A2 = '33333333-cccc-4ccc-8ccc-cccccccccccc'
    await d('nivaro_workspaces').insert({ id: WS2, name: 'Other', kind: 'partner' })
    await d('nivaro_partner_workspaces').insert({ workspace_id: WS2, org_collection: 'suppliers' })
    await d('nivaro_partner_collections').insert({
      workspace_id: WS2,
      collection: 'quotes',
      readable_fields: '[]'
    })
    await d('nivaro_partner_orgs').insert({
      id: ORG_A2,
      workspace_id: WS2,
      linked_item: 's1',
      name: 'Acme 2',
      status: 'active'
    })
    cfg.forgetPartnerConfig()
    const input = {
      action: 'share' as const,
      collection: 'quotes',
      item: '1',
      orgItem: 's1',
      sourceRef: 'ext:x',
      by: null
    }
    await expect(shares.codeSharePartnerRecord(input)).rejects.toMatchObject({ code: 'INVALID' })
    expect(await shares.listPartnerShares({})).toEqual([])
    expect((await shares.codeSharePartnerRecord({ ...input, workspace: WS2 })).orgId).toBe(ORG_A2)
    expect((await shares.codeSharePartnerRecord({ ...input, workspace: fx.WS })).orgId).toBe(
      fx.ORG_A
    )
  })

  it('a manual share is not removed by a code unshare', async () => {
    await shares.sharePartnerRecord({ ...base, orgId: fx.ORG_B })
    const r = await shares.codeSharePartnerRecord({
      action: 'unshare',
      collection: 'quotes',
      item: '1',
      orgItem: 's2',
      sourceRef: 'ext:x',
      by: null
    })
    expect(r.removed).toBe(0)
    expect(await shares.listPartnerShares({ orgId: fx.ORG_B })).toHaveLength(1)
  })
})

describe('partner-share flow step', () => {
  const ctx = (extra: Record<string, unknown> = {}) =>
    ({
      flowId: '7',
      flowName: 'F',
      trigger: 'test',
      payload: {},
      userId: fx.STAFF,
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
      ...extra
    }) as never
  const op = (options: Record<string, unknown>) =>
    ({
      id: 'o',
      flow: '7',
      name: 'Share',
      key: 'share',
      type: 'partner-share',
      position_x: 0,
      position_y: 0,
      options: JSON.stringify(options),
      resolve: null,
      reject: null
    }) as never
  const opts = {
    action: 'share',
    collection: 'quotes',
    item: '{{payload.id}}',
    org_item: 's1',
    may: 'reply'
  }
  const data = { payload: { id: '2' } } as never

  it('shares with source code and flow reference, then notifies the organisation', async () => {
    const r = await runPartnerShare(op(opts), data, ctx())
    expect(r.status).toBe('resolve')
    expect(await d('nivaro_partner_shares').first()).toMatchObject({
      collection: 'quotes',
      item: '2',
      org_id: fx.ORG_A,
      may: 'reply',
      source: 'code',
      source_ref: 'flow:7'
    })
    expect(notifyPartnerOrg).toHaveBeenCalledWith(expect.anything(), fx.ORG_A, {
      kind: 'share_added',
      collection: 'quotes',
      item: '2'
    })
  })

  it('unshare removes only the code share', async () => {
    await shares.sharePartnerRecord({ ...base, item: '2' })
    await runPartnerShare(op(opts), data, ctx())
    const r = await runPartnerShare(op({ ...opts, action: 'unshare' }), data, ctx())
    expect(r.status).toBe('resolve')
    expect((await shares.listPartnerShares({ item: '2' })).map((s) => s.source)).toEqual(['manual'])
  })

  it('a dry run writes nothing; a bad collection and an unknown org reject with fixed text', async () => {
    const dry = await runPartnerShare(op(opts), data, ctx({ dryRun: true }))
    expect(dry.status).toBe('resolve')
    expect(await shares.listPartnerShares({})).toEqual([])
    expect(
      (
        (await runPartnerShare(op({ ...opts, collection: 'nivaro_users' }), data, ctx()))
          .output as Record<string, unknown>
      ).$error
    ).toBe('partner-share: Not found.')
    const miss = await runPartnerShare(op({ ...opts, org_item: 'zzz' }), data, ctx())
    expect(miss.status).toBe('reject')
    expect((miss.output as Record<string, unknown>).$error).toBe('partner-share: Not found.')
  })
})

describe('partnerItemKey (the stored key a route acts on)', () => {
  const lowerId = 'abcdef01-2345-4678-9abc-def012345678'
  const upperId = lowerId.toUpperCase()
  const mixedId = 'AbCdEf01-2345-4678-9abc-def012345678'

  it('prefers the exact spelling, resolves a single case variant, refuses several variants', async () => {
    await d.schema.createTable('keyed', (t) => {
      t.string('id', 36).primary()
    })
    await d('keyed').insert({ id: lowerId })
    // One row: exact as typed, or its only case variant.
    expect(await shares.partnerItemKey('keyed', lowerId)).toBe(lowerId)
    expect(await shares.partnerItemKey('keyed', upperId)).toBe(lowerId)
    expect(await shares.partnerItemKey('keyed', 'no-such-row')).toBeNull()
    // Two rows differing only in case (a case-sensitive engine): the exact one wins; a spelling
    // that matches neither exactly is refused, never guessed.
    let twoRows = true
    try {
      await d('keyed').insert({ id: upperId })
    } catch {
      twoRows = false // this engine compares the key case-insensitively: one row only
    }
    if (twoRows) {
      expect(await shares.partnerItemKey('keyed', lowerId)).toBe(lowerId)
      expect(await shares.partnerItemKey('keyed', upperId)).toBe(upperId)
      await expect(shares.partnerItemKey('keyed', mixedId)).rejects.toMatchObject({
        code: 'INVALID'
      })
    }
  })
})
