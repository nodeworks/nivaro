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
