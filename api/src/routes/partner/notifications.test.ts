import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { A1, B1, boot, expectRateLimited, ctx, hdr, shutdown } from '../../test/helpers/partner-routes.js'

// Partner notifications routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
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

afterAll(shutdown)

const { notificationsRoutes } = await import('./notifications.js')
beforeAll(() => boot(notificationsRoutes))
beforeEach(async () => {
  await ctx.k('nivaro_notifications').del()
  await ctx.k('nivaro_notifications').insert([
    {
      recipient: A1,
      subject: 'p1',
      category: 'partner',
      timestamp: new Date(2026, 0, 1),
      target: JSON.stringify({ kind: 'external', url: 'https://partners.example.com/records/x/1' })
    },
    {
      recipient: A1,
      subject: 'internal one',
      category: 'comment',
      timestamp: new Date(2026, 0, 2)
    },
    { recipient: A1, subject: 'no category', category: null, timestamp: new Date(2026, 0, 3) },
    { recipient: B1, subject: 'b only', category: 'partner', timestamp: new Date(2026, 0, 4) }
  ])
})

describe('partner notifications', () => {
  it("lists only the caller's partner-category rows", async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/notifications',
      headers: hdr(A1)
    })
    const data = res.json().data
    expect(data.map((n: { subject: string }) => n.subject)).toEqual(['p1'])
    expect(data[0].link).toBe('https://partners.example.com/records/x/1')
  })

  it('marks only own partner rows read', async () => {
    const rows = await ctx.k('nivaro_notifications').select('id', 'subject')
    const id = (s: string) => rows.find((r: { subject: string }) => r.subject === s).id
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/notifications/read',
      headers: hdr(A1),
      payload: { ids: [id('p1'), id('b only'), id('internal one')] }
    })
    expect(res.json().data.updated).toBe(1)
    const after = await ctx.k('nivaro_notifications').select('subject', 'status')
    expect(
      after
        .filter((r: { status: string }) => r.status === 'read')
        .map((r: { subject: string }) => r.subject)
    ).toEqual(['p1'])
  })

  it('refuses a bad ids body', async () => {
    for (const payload of [{}, { ids: [] }, { ids: ['x'] }, { ids: [1.5] }]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/partner/notifications/read',
        headers: hdr(A1),
        payload
      })
      expect(res.json().error.code).toBe('INVALID')
    }
  })
})

describe('partner notifications rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({ method: 'GET', url: '/api/partner/notifications', user: A1 })
  })
})
