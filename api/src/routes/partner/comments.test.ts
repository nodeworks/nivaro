import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A1,
  A2,
  B1,
  boot,
  ctx,
  expectRateLimited,
  h,
  hdr,
  ORG_A,
  ORG_B,
  STAFF,
  shutdown
} from '../../test/helpers/partner-routes.js'

// Partner comments routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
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
vi.mock('../../services/record-events.js', () => ({ announceRecordAspect: vi.fn() }))
vi.mock('../../services/comment-listeners.js', () => ({ commentCreated: vi.fn(async () => {}) }))
vi.mock('../../services/partner/extension-api.js', () => ({
  partnerTouchOrgThread: vi.fn(async () => 1)
}))

afterAll(shutdown)

const { commentsRoutes } = await import('./comments.js')
const { partnerItemKey } = await import('../../services/partner/shares.js')
const { partnerMayOn } = await import('../../services/partner/wall.js')
const { announceRecordAspect } = await import('../../services/record-events.js')
const { commentCreated } = await import('../../services/comment-listeners.js')
const { partnerTouchOrgThread } = await import('../../services/partner/extension-api.js')
beforeAll(() => boot(commentsRoutes))
beforeEach(async () => {
  await ctx.k('nivaro_comments').del()
  vi.mocked(announceRecordAspect).mockClear()
  vi.mocked(commentCreated).mockClear()
  vi.mocked(partnerTouchOrgThread).mockClear()
  for (const key of Object.keys(h.may)) delete h.may[key]
  h.may[`${ORG_A}:tasks:5`] = 'reply'
  h.may[`${ORG_B}:tasks:5`] = 'reply'
})
const url = '/api/partner/records/tasks/5/comments'

describe('partner comments', () => {
  it('posts plain text into the org thread and announces $comments', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url,
      headers: hdr(A1),
      payload: { text: 'Hello <b>there</b> & <script>x</script>' }
    })
    expect(res.statusCode).toBe(200)
    const row = await ctx.k('nivaro_comments').first()
    expect(row.partner_org_id).toBe(ORG_A)
    expect(row.text).not.toContain('<b>')
    expect(row.text).not.toContain('<script>')
    expect(announceRecordAspect).toHaveBeenCalledWith('tasks', '5', '$comments')
  })

  it('tells extensions (commentCreated) with the organisation, and touches that organisation only', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url,
      headers: hdr(A1),
      payload: { text: 'Is <b>this</b> open?' }
    })
    expect(res.statusCode).toBe(200)
    const { id } = res.json().data
    expect(commentCreated).toHaveBeenCalledTimes(1)
    expect(vi.mocked(commentCreated).mock.calls[0][0]).toEqual({
      id,
      collection: 'tasks',
      item: '5',
      field: null,
      // The plain text the person typed, never the stored HTML.
      text: 'Is <b>this</b> open?',
      author: A1,
      writtenBy: A1,
      source: 'comment',
      partnerOrgId: ORG_A,
      partnerOrgItem: '1'
    })
    await vi.waitFor(() => expect(partnerTouchOrgThread).toHaveBeenCalledTimes(1))
    const [, orgId, collection, item] = vi.mocked(partnerTouchOrgThread).mock.calls[0]
    expect([orgId, collection, item]).toEqual([ORG_A, 'tasks', '5'])
    // The other organisation's page has nothing of it, and was never touched.
    expect((await ctx.app.inject({ method: 'GET', url, headers: hdr(B1) })).json().data).toEqual([])
    expect(vi.mocked(partnerTouchOrgThread).mock.calls.every((c) => c[1] === ORG_A)).toBe(true)
  })

  it('a refused comment fires no event and no touch', async () => {
    await ctx.app.inject({ method: 'POST', url, headers: hdr(A1), payload: { text: '  ' } })
    h.may[`${ORG_A}:tasks:5`] = 'read'
    await ctx.app.inject({ method: 'POST', url, headers: hdr(A1), payload: { text: 'x' } })
    expect(commentCreated).not.toHaveBeenCalled()
    expect(partnerTouchOrgThread).not.toHaveBeenCalled()
  })

  it('lists reply_to (null when none) so a question can be paired with its answer', async () => {
    const t = (n: number) => new Date(2026, 0, 1, 0, 0, n)
    await ctx.k('nivaro_comments').insert([
      {
        id: 'q1',
        collection: 'tasks',
        item: '5',
        user: A1,
        text: '<p>Q</p>',
        partner_org_id: ORG_A,
        created_at: t(1)
      },
      {
        id: 'a1',
        collection: 'tasks',
        item: '5',
        user: STAFF,
        text: '<p>A</p>',
        partner_org_id: ORG_A,
        reply_to: 'q1',
        created_at: t(2)
      }
    ])
    const data = (await ctx.app.inject({ method: 'GET', url, headers: hdr(A1) })).json().data
    expect(data.map((c: { id: string; reply_to: string | null }) => [c.id, c.reply_to])).toEqual([
      ['q1', null],
      ['a1', 'q1']
    ])
    expect(data[1].author).toBe('Staff')
    expect(data.map((c: { from_partner: boolean }) => c.from_partner)).toEqual([true, false])
  })

  it('answers id and reply_to lower-cased when the store reads the id upper (SQL Server)', async () => {
    const Q = 'aaaaaaaa-0000-4000-8000-000000000001'
    const t = (n: number) => new Date(2026, 0, 1, 0, 0, n)
    await ctx.k('nivaro_comments').insert([
      {
        id: Q.toUpperCase(),
        collection: 'tasks',
        item: '5',
        user: A1,
        text: '<p>Q</p>',
        partner_org_id: ORG_A,
        created_at: t(1)
      },
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000002'.toUpperCase(),
        collection: 'tasks',
        item: '5',
        user: STAFF,
        text: '<p>A</p>',
        partner_org_id: ORG_A,
        reply_to: Q,
        created_at: t(2)
      }
    ])
    const data = (await ctx.app.inject({ method: 'GET', url, headers: hdr(A1) })).json().data
    expect(data[0].id).toBe(Q)
    expect(data[1].reply_to).toBe(data[0].id)
    expect(data[1].id).toBe('bbbbbbbb-0000-4000-8000-000000000002')
  })

  it('keeps angle brackets a person typed, and shows them back as typed', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url,
      headers: hdr(A1),
      payload: { text: 'qty <10 units> ok &lt;' }
    })
    expect(res.statusCode).toBe(200)
    const list = await ctx.app.inject({ method: 'GET', url, headers: hdr(A1) })
    expect(list.json().data[0].text).toBe('qty <10 units> ok &lt;')
    expect((await ctx.k('nivaro_comments').first()).text).not.toContain('<10')
  })

  it('refuses read-only, empty, oversized and invisible', async () => {
    h.may[`${ORG_A}:tasks:5`] = 'read'
    expect(
      (
        await ctx.app.inject({ method: 'POST', url, headers: hdr(A1), payload: { text: 'x' } })
      ).json().error.code
    ).toBe('NOT_ALLOWED')
    h.may[`${ORG_A}:tasks:5`] = 'reply'
    expect(
      (
        await ctx.app.inject({ method: 'POST', url, headers: hdr(A1), payload: { text: '  ' } })
      ).json().error.code
    ).toBe('INVALID')
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url,
          headers: hdr(A1),
          payload: { text: 'x'.repeat(10001) }
        })
      ).json().error.code
    ).toBe('INVALID')
    expect(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/partner/records/tasks/6/comments',
          headers: hdr(A1),
          payload: { text: 'x' }
        })
      ).json().error.code
    ).toBe('NOT_FOUND')
    expect(await ctx.k('nivaro_comments').count({ n: '*' }).first()).toEqual({ n: 0 })
  })

  it('lists only the own org thread, oldest first, staff as "Staff"', async () => {
    const t = (s: number) => new Date(2026, 0, 1, 0, 0, s)
    await ctx.k('nivaro_comments').insert([
      {
        id: 'c2',
        collection: 'tasks',
        item: '5',
        user: STAFF,
        text: '<p>Staff reply</p>',
        partner_org_id: ORG_A,
        created_at: t(2)
      },
      {
        id: 'c1',
        collection: 'tasks',
        item: '5',
        user: A2,
        text: '<p>Mine</p>',
        partner_org_id: ORG_A,
        created_at: t(1)
      },
      {
        id: 'c3',
        collection: 'tasks',
        item: '5',
        user: STAFF,
        text: 'internal note',
        partner_org_id: null,
        created_at: t(3)
      },
      {
        id: 'c4',
        collection: 'tasks',
        item: '5',
        user: B1,
        text: 'B thread',
        partner_org_id: ORG_B,
        created_at: t(4)
      }
    ])
    const res = await ctx.app.inject({ method: 'GET', url, headers: hdr(A1) })
    const data = res.json().data
    expect(data.map((c: { id: string }) => c.id)).toEqual(['c1', 'c2'])
    expect(data[0].author).toBe('Al Aker')
    expect(data[1].author).toBe('Staff')
    expect(JSON.stringify(data)).not.toMatch(/Secret|internal|B thread|s@internal/)
  })

  it('refuses an invisible record on read', async () => {
    delete h.may[`${ORG_A}:tasks:5`]
    expect((await ctx.app.inject({ method: 'GET', url, headers: hdr(A1) })).statusCode).toBe(404)
  })

  it('refuses without a session and for a non-partner', async () => {
    expect((await ctx.app.inject({ method: 'GET', url, headers: hdr() })).statusCode).toBe(401)
    expect((await ctx.app.inject({ method: 'GET', url, headers: hdr(STAFF) })).statusCode).toBe(404)
  })
})

describe('partner comments rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({
      method: 'GET',
      url: '/api/partner/records/quotes/1/comments',
      user: A1
    })
  })
})

describe('partner comments: view first, then the wall, then the key', () => {
  const go = (method: 'GET' | 'POST', col: string, id: string) =>
    ctx.app.inject({
      method,
      url: `/api/partner/records/${col}/${id}/comments`,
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
