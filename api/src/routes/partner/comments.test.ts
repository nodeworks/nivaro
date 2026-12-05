import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A1,
  A2,
  B1,
  boot,
  expectRateLimited,
  ctx,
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
vi.mock('../../services/partner/audit.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).auditMock(await orig())
)
vi.mock('../../services/record-events.js', () => ({ announceRecordAspect: vi.fn() }))

afterAll(shutdown)

const { commentsRoutes } = await import('./comments.js')
const { announceRecordAspect } = await import('../../services/record-events.js')
beforeAll(() => boot(commentsRoutes))
beforeEach(async () => {
  await ctx.k('nivaro_comments').del()
  vi.mocked(announceRecordAspect).mockClear()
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
    await expectRateLimited({ method: 'GET', url: '/api/partner/records/quotes/1/comments', user: A1 })
  })
})
