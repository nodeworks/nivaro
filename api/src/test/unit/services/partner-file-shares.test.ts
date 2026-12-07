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
vi.mock('../../../services/activity.js', () => ({ logActivity, logActivityThrottled: vi.fn() }))
// Task 2 owns the wall: here a caller sees quotes 1 only when the test says so.
const visible = vi.hoisted(() => ({ set: new Set<string>() }))
vi.mock('../../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(),
  partnerMayOn: vi.fn(async (c: { orgId: string }, collection: string, id: string) =>
    visible.set.has(`${c.orgId}:${collection}:${id}`) ? 'read' : null
  )
}))
vi.mock('../../../services/collections.js', () => ({
  getFields: vi.fn(async (collection: string) =>
    collection === 'quotes'
      ? [
          { field: 'title', interface: 'input', special: null },
          { field: 'attachment', interface: 'file', special: ['file'] },
          { field: 'hidden_attachment', interface: 'file', special: ['file'] }
        ]
      : []
  ),
  getCollection: vi.fn(async () => undefined)
}))

const files = await import('../../../services/partner/file-shares.js')
const cfg = await import('../../../services/partner/config.js')

// Partner file reads (services/partner/file-shares.ts): field value, staff share, own upload.

let d: Knex
const opened: Knex[] = []
const A = {
  userId: fx.USER_A,
  orgId: fx.ORG_A,
  orgItemId: 's1',
  workspaceId: fx.WS,
  isOrgAdmin: true
}
const B = {
  userId: fx.USER_B,
  orgId: fx.ORG_B,
  orgItemId: 's2',
  workspaceId: fx.WS,
  isOrgAdmin: false
}

beforeEach(async () => {
  d = await fx.fixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  visible.set.clear()
  visible.set.add(`${fx.ORG_A}:quotes:1`)
  visible.set.add(`${fx.ORG_B}:quotes:2`)
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

describe('partnerMayReadFile', () => {
  it('(a) a readable file field on a visible record: yes; a hidden file field: no', async () => {
    expect(await files.partnerMayReadFile(A, fx.FILE_FIELD)).toBe(true)
    expect(await files.partnerMayReadFile(A, fx.FILE_HIDDEN)).toBe(false)
  })

  it('(a) the same file on a record the caller cannot see: no', async () => {
    expect(await files.partnerMayReadFile(B, fx.FILE_FIELD)).toBe(false)
  })

  it('(b) a file share with org null follows record visibility', async () => {
    await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_SHARED,
      orgId: null,
      source: 'staff',
      by: fx.STAFF
    })
    expect(await files.partnerMayReadFile(A, fx.FILE_SHARED)).toBe(true)
    expect(await files.partnerMayReadFile(B, fx.FILE_SHARED)).toBe(false) // B cannot see quotes 1
    visible.set.add(`${fx.ORG_B}:quotes:1`)
    expect(await files.partnerMayReadFile(B, fx.FILE_SHARED)).toBe(true)
    visible.set.delete(`${fx.ORG_A}:quotes:1`)
    expect(await files.partnerMayReadFile(A, fx.FILE_SHARED)).toBe(false)
  })

  it('(b) a file shared on a record shared with org B only: false for A', async () => {
    visible.set.add(`${fx.ORG_A}:quotes:2`) // A could see the record, but the share names B
    await files.sharePartnerFile({
      collection: 'quotes',
      item: '2',
      fileId: fx.FILE_ORGB,
      orgId: fx.ORG_B,
      source: 'staff',
      by: fx.STAFF
    })
    expect(await files.partnerMayReadFile(A, fx.FILE_ORGB)).toBe(false)
    expect(await files.partnerMayReadFile(B, fx.FILE_ORGB)).toBe(true)
  })

  it("(c) an organisation's own upload: its own people only", async () => {
    await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_UPLOAD_A,
      orgId: fx.ORG_A,
      source: 'partner_upload',
      by: fx.USER_A
    })
    expect(await files.partnerMayReadFile(A, fx.FILE_UPLOAD_A)).toBe(true)
    visible.set.add(`${fx.ORG_B}:quotes:1`)
    expect(await files.partnerMayReadFile(B, fx.FILE_UPLOAD_A)).toBe(false)
  })

  it('an unrelated file and a failing read are no', async () => {
    expect(await files.partnerMayReadFile(A, 'f9999999-0000-4000-8000-000000000009')).toBe(false)
    holder.db = null
    expect(await files.partnerMayReadFile(A, fx.FILE_FIELD)).toBe(false)
  })
})

describe('sharePartnerFile / unsharePartnerFile', () => {
  it('refuses a system collection, a collection with no view and a missing record', async () => {
    const f = { fileId: fx.FILE_SHARED, orgId: null, source: 'staff' as const, by: null }
    await expect(
      files.sharePartnerFile({ ...f, collection: 'nivaro_users', item: fx.USER_A })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      files.sharePartnerFile({ ...f, collection: 'unlisted', item: '1' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      files.sharePartnerFile({ ...f, collection: 'quotes', item: '99' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      files.sharePartnerFile({ ...f, orgId: fx.ORG_A, collection: 'unlisted', item: '1' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('is idempotent, refuses an unknown file and an upload with no organisation', async () => {
    const a = await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_SHARED,
      orgId: null,
      source: 'staff',
      by: fx.STAFF
    })
    const b = await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_SHARED,
      orgId: null,
      source: 'staff',
      by: fx.STAFF
    })
    expect(b.id).toBe(a.id)
    expect([a.created, b.created]).toEqual([true, false])
    await expect(
      files.sharePartnerFile({
        collection: 'quotes',
        item: '1',
        fileId: 'f9999999-0000-4000-8000-000000000009',
        orgId: null,
        source: 'staff',
        by: null
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      files.sharePartnerFile({
        collection: 'quotes',
        item: '1',
        fileId: fx.FILE_SHARED,
        orgId: null,
        source: 'partner_upload',
        by: null
      })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await files.unsharePartnerFile(a.id, fx.STAFF)
    expect(await files.partnerMayReadFile(A, fx.FILE_SHARED)).toBe(false)
  })
})

describe("'code' shares (an extension's)", () => {
  const base = {
    collection: 'quotes',
    item: '1',
    orgId: fx.ORG_A,
    source: 'code' as const,
    by: null
  }

  it("one organisation's: created once, readable by that organisation only, shown to it as staff's", async () => {
    const a = await files.sharePartnerFile({ ...base, fileId: fx.FILE_SHARED })
    const again = await files.sharePartnerFile({ ...base, fileId: fx.FILE_SHARED })
    expect(again).toEqual({ id: a.id, created: false })
    expect(a.created).toBe(true)
    // The same file as a staff share is its own row (the source is part of the key).
    const staff = await files.sharePartnerFile({ ...base, fileId: fx.FILE_SHARED, source: 'staff' })
    expect(staff.id).not.toBe(a.id)
    await files.unsharePartnerFile(staff.id, fx.STAFF)
    expect(await files.partnerMayReadFile(A, fx.FILE_SHARED)).toBe(true)
    // Org B sees quotes 2 only, and the share names org A anyway.
    visible.set.add(`${fx.ORG_B}:quotes:1`)
    expect(await files.partnerMayReadFile(B, fx.FILE_SHARED)).toBe(false)
    const list = await files.partnerRecordFiles(A, 'quotes', '1')
    expect(list.find((f) => f.id === fx.FILE_SHARED)?.source).toBe('staff')
  })

  it('needs an organisation (never "everyone")', async () => {
    await expect(
      files.sharePartnerFile({ ...base, orgId: null, fileId: fx.FILE_SHARED })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      files.sharePartnerFile({ ...base, source: 'nope' as never, fileId: fx.FILE_SHARED })
    ).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('unsharePartnerFiles removes only code shares, by organisation and file', async () => {
    const mk = (over: Record<string, unknown>) =>
      files.sharePartnerFile({ ...base, fileId: fx.FILE_SHARED, ...over } as never)
    await mk({})
    await mk({ fileId: fx.FILE_ORGB })
    await mk({ orgId: fx.ORG_B })
    await mk({ source: 'staff' })
    await mk({ source: 'partner_upload', fileId: fx.FILE_UPLOAD_A })
    const q = { collection: 'quotes', item: '1', source: 'code' as const }
    expect(await files.unsharePartnerFiles({ ...q, orgId: fx.ORG_A, fileId: fx.FILE_ORGB })).toBe(1)
    expect(await files.unsharePartnerFiles({ ...q, orgId: fx.ORG_A })).toBe(1)
    expect(await files.unsharePartnerFiles({ ...q, orgId: fx.ORG_A })).toBe(0)
    // Without an organisation: every organisation's code shares of the record.
    expect(await files.unsharePartnerFiles(q)).toBe(1)
    const left = await d('nivaro_partner_file_shares').select('source')
    expect(left.map((r: { source: string }) => r.source).sort()).toEqual([
      'partner_upload',
      'staff'
    ])
    expect(await files.unsharePartnerFiles({ ...q, item: '99' })).toBe(0)
    await expect(
      files.unsharePartnerFiles({ ...q, source: 'staff' as never })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(files.unsharePartnerFiles({ ...q, collection: 'bad name' })).rejects.toMatchObject(
      { code: 'INVALID' }
    )
  })

  it('listPartnerFileShares reads every source, optionally one organisation', async () => {
    await files.sharePartnerFile({ ...base, fileId: fx.FILE_SHARED })
    await files.sharePartnerFile({ ...base, orgId: fx.ORG_B, fileId: fx.FILE_ORGB })
    await files.sharePartnerFile({ ...base, orgId: null, source: 'staff', fileId: fx.FILE_HIDDEN })
    const all = await files.listPartnerFileShares({ collection: 'quotes', item: '1' })
    expect(all.map((r) => [r.fileId, r.orgId, r.source])).toEqual([
      [fx.FILE_SHARED, fx.ORG_A, 'code'],
      [fx.FILE_ORGB, fx.ORG_B, 'code'],
      [fx.FILE_HIDDEN, null, 'staff']
    ])
    const one = await files.listPartnerFileShares({
      collection: 'quotes',
      item: '1',
      orgId: fx.ORG_B
    })
    expect(one.map((r) => r.fileId)).toEqual([fx.FILE_ORGB])
    expect(await files.listPartnerFileShares({ collection: 'quotes', item: '99' })).toEqual([])
  })
})

describe('partnerRecordFiles', () => {
  it('lists field files and shared files the caller may see, with their source', async () => {
    await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_SHARED,
      orgId: null,
      source: 'staff',
      by: fx.STAFF
    })
    await files.sharePartnerFile({
      collection: 'quotes',
      item: '1',
      fileId: fx.FILE_ORGB,
      orgId: fx.ORG_B,
      source: 'staff',
      by: fx.STAFF
    })
    const list = await files.partnerRecordFiles(A, 'quotes', '1')
    const by = Object.fromEntries(list.map((f) => [f.id, f.source]))
    expect(by).toEqual({ [fx.FILE_FIELD]: 'field', [fx.FILE_SHARED]: 'staff' })
    expect(list[0]).toHaveProperty('filename_download')
  })

  it('a record the caller cannot see lists nothing', async () => {
    expect(await files.partnerRecordFiles(B, 'quotes', '1')).toEqual([])
  })
})
