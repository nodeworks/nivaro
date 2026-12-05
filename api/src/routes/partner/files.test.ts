import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A1,
  B1,
  boot,
  ctx,
  expectRateLimited,
  h,
  hdr,
  ORG_A,
  shutdown
} from '../../test/helpers/partner-routes.js'

// Partner files routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
vi.mock('../../db/index.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).dbMock(await orig())
)
vi.mock('../../middleware/authenticate.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).authMock()
)
vi.mock('../../services/partner/wall.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).wallMock()
)
vi.mock('../../services/partner/shares.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).sharesMock()
)
vi.mock('../../services/partner/config.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).configMock(await orig())
)
vi.mock('../../services/partner/audit.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).auditMock(await orig())
)

afterAll(shutdown)

const fs = vi.hoisted(() => ({ readable: new Set<string>(), shared: [] as unknown[] }))
vi.mock('../../services/partner/file-shares.js', () => ({
  partnerRecordFiles: vi.fn(async (c: { orgId: string }, col: string, id: string) =>
    h.may[`${c.orgId}:${col}:${id}`] ? [{ id: 'f' }] : []
  ),
  partnerMayReadFile: vi.fn(async (c: { orgId: string }, id: string) =>
    fs.readable.has(`${c.orgId}:${id}`)
  ),
  sharePartnerFile: vi.fn(async (i: unknown) => void fs.shared.push(i))
}))
const store = vi.hoisted(() => ({
  fn: vi.fn(async (..._a: unknown[]) => ({
    id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    name: 'a.txt',
    size: 3
  }))
}))
vi.mock('../../services/partner-files.js', () => ({
  storePartnerFile: store.fn,
  sendPartnerFile: vi.fn(async (reply: { send: (x: unknown) => unknown }) => reply.send('BYTES'))
}))
const gone = vi.hoisted(() => ({ fn: vi.fn(async (..._a: unknown[]) => {}) }))
vi.mock('../../services/files.js', () => ({ deleteFile: gone.fn }))
const { partnerAudit } = await import('../../services/partner/audit.js')
const { filesRoutes } = await import('./files.js')
const { partnerItemKey } = await import('../../services/partner/shares.js')
const { partnerMayOn } = await import('../../services/partner/wall.js')
const FID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
beforeAll(async () => {
  await boot(filesRoutes)
  await ctx.k('nivaro_files').insert({ id: FID, filename_download: 'plan.pdf' })
  await ctx.k('nivaro_partner_file_shares').insert({
    collection: 'tasks',
    item: '5',
    file_id: FID,
    org_id: null,
    source: 'staff'
  })
})
beforeEach(() => {
  fs.shared.length = 0
  fs.readable.clear()
  store.fn.mockClear()
  gone.fn.mockClear()
  vi.mocked(partnerAudit).mockClear()
  for (const key of Object.keys(h.may)) delete h.may[key]
  h.may[`${ORG_A}:tasks:5`] = 'reply'
})

function upload(user: string, id = '5', name = 'a.txt', content = 'abc') {
  const b = 'XBOUNDARY'
  const payload = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${b}--\r\n`
  return ctx.app.inject({
    method: 'POST',
    url: `/api/partner/records/tasks/${id}/files`,
    headers: { ...hdr(user), 'content-type': `multipart/form-data; boundary=${b}` },
    payload
  })
}

describe('partner files', () => {
  it('lists record files only for a visible record', async () => {
    const ok = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/records/tasks/5/files',
      headers: hdr(A1)
    })
    expect(ok.json().data).toEqual([{ id: 'f' }])
    const other = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/records/tasks/5/files',
      headers: hdr(B1)
    })
    expect(other.statusCode).toBe(404)
    expect(other.json().error.code).toBe('NOT_FOUND')
    const missing = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/records/tasks/missing/files',
      headers: hdr(A1)
    })
    expect(missing.json().error.code).toBe('NOT_FOUND')
  })

  it('uploads with reply access, shared to the own org only', async () => {
    const res = await upload(A1)
    expect(res.statusCode).toBe(200)
    expect(fs.shared[0]).toMatchObject({
      collection: 'tasks',
      item: '5',
      orgId: ORG_A,
      source: 'partner_upload'
    })
    expect(store.fn.mock.calls[0][0]).toMatchObject({
      filename: 'a.txt',
      maxBytes: 25 * 1024 * 1024
    })
  })

  it('takes the stored file back when it cannot be shared', async () => {
    const share = await import('../../services/partner/file-shares.js')
    vi.mocked(share.sharePartnerFile).mockRejectedValueOnce(new Error('db down'))
    const res = await upload(A1)
    expect(res.statusCode).toBe(503)
    expect(gone.fn).toHaveBeenCalledWith('ffffffff-ffff-4fff-8fff-ffffffffffff')
  })

  it('refuses read-only, invisible and content-refused uploads', async () => {
    h.may[`${ORG_A}:tasks:5`] = 'read'
    expect((await upload(A1)).json().error.code).toBe('NOT_ALLOWED')
    expect((await upload(B1)).statusCode).toBe(404)
    h.may[`${ORG_A}:tasks:5`] = 'edit'
    store.fn.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'FILE_REFUSED' }))
    expect((await upload(A1)).json().error.code).toBe('INVALID')
    expect(fs.shared).toHaveLength(0)
  })

  it('downloads a readable file; a cross-org or unknown id is NOT_FOUND', async () => {
    fs.readable.add(`${ORG_A}:${FID}`)
    const ok = await ctx.app.inject({
      method: 'GET',
      url: `/api/partner/files/${FID}`,
      headers: hdr(A1)
    })
    expect(ok.statusCode).toBe(200)
    expect(partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ userId: A1 }),
      'download',
      { collection: 'tasks', item: '5' },
      { filename: 'plan.pdf' }
    )
    const cross = await ctx.app.inject({
      method: 'GET',
      url: `/api/partner/files/${FID}`,
      headers: hdr(B1)
    })
    expect(cross.statusCode).toBe(404)
    expect(cross.json().error.code).toBe('NOT_FOUND')
    const bad = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/files/not-a-uuid',
      headers: hdr(A1)
    })
    expect(bad.statusCode).toBe(404)
  })
})

describe('partner files rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({ method: 'GET', url: '/api/partner/files/f1', user: A1 })
  })
})

describe('partner files: view first, then the wall, then the key', () => {
  const go = (method: 'GET' | 'POST', col: string, id: string) =>
    ctx.app.inject({
      method,
      url: `/api/partner/records/${col}/${id}/files`,
      headers: { ...hdr(A1), 'content-type': 'application/json' },
      ...(method === 'POST' ? { payload: { text: 'hi' } } : {})
    })
  beforeEach(() => {
    vi.mocked(partnerItemKey).mockClear()
    vi.mocked(partnerMayOn).mockClear()
  })

  it('a collection with no view (unconfigured or a system table) is NOT_FOUND with no record read', async () => {
    for (const method of ['GET', 'POST'] as const)
      for (const col of ['nivaro_users', 'internal_notes', 'Tasks2']) {
        const res = await go(method, col, A1)
        expect(res.statusCode, `${method} ${col}`).toBe(404)
        expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
      }
    expect(partnerItemKey).not.toHaveBeenCalled()
    expect(partnerMayOn).not.toHaveBeenCalled()
  })

  it('missing and walled answer the same, after the same work: the wall on the raw id, never the key', async () => {
    for (const method of ['GET', 'POST'] as const) {
      vi.mocked(partnerItemKey).mockClear()
      vi.mocked(partnerMayOn).mockClear()
      const walled = await go(method, 'tasks', '6')
      const missing = await go(method, 'tasks', '999999')
      expect(walled.statusCode).toBe(404)
      expect(missing.body).toBe(walled.body)
      expect(missing.statusCode).toBe(walled.statusCode)
      expect(vi.mocked(partnerMayOn).mock.calls.map((c) => c.slice(1))).toEqual([
        ['tasks', '6'],
        ['tasks', '999999']
      ])
      expect(partnerItemKey).not.toHaveBeenCalled()
    }
  })

  it('the wall is judged again on the resolved key: a raw id that resolves to a hidden row is NOT_FOUND', async () => {
    // The raw id `alias5` passes the wall, but its stored key is row 6, which A cannot see.
    h.may[`${ORG_A}:tasks:alias5`] = 'reply'
    h.keys.alias5 = '6'
    try {
      for (const method of ['GET', 'POST'] as const) {
        const res = await go(method, 'tasks', 'alias5')
        expect(res.statusCode, method).toBe(404)
        expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
      }
      // Resolving to a visible row: the answer from the second check is the one used.
      h.keys.alias5 = '5'
      const ok = await go('GET', 'tasks', 'alias5')
      expect(ok.statusCode).toBe(200)
      expect(
        vi
          .mocked(partnerMayOn)
          .mock.calls.map((c) => c.slice(1))
          .slice(-2)
      ).toEqual([
        ['tasks', 'alias5'],
        ['tasks', '5']
      ])
    } finally {
      delete h.keys.alias5
      delete h.may[`${ORG_A}:tasks:alias5`]
    }
  })

  it('a visible record: the key is resolved only after the wall said yes', async () => {
    const res = await go('GET', 'tasks', '5')
    expect(res.statusCode).toBe(200)
    expect(vi.mocked(partnerMayOn).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(partnerItemKey).mock.invocationCallOrder[0]
    )
  })
})
