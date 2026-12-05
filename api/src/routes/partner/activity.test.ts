import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { A2, boot, expectRateLimited, ctx, hdr, ORG_A, STAFF, shutdown } from '../../test/helpers/partner-routes.js'

// Partner activity routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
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

const { listPartnerActivity } = await import('../../services/partner/audit.js')
const { activityRoutes } = await import('./activity.js')
beforeAll(() => boot(activityRoutes))
const get = (q = '', user: string | null = A2) =>
  ctx.app.inject({
    method: 'GET',
    url: `/api/partner/activity${q}`,
    headers: hdr(user ?? undefined)
  })

describe('partner activity', () => {
  it('lists own org only, with names and no detail', async () => {
    vi.mocked(listPartnerActivity).mockResolvedValueOnce([
      {
        id: 1,
        action: 'read',
        collection: 'tasks',
        item: '5',
        userId: null,
        userName: 'Staff',
        createdAt: '2026-01-01',
        detail: { secret: 1 }
      }
    ])
    const res = await get('?limit=500&since=2026-01-01T00:00:00Z')
    expect(res.json().data[0]).toEqual({
      id: 1,
      action: 'read',
      collection: 'tasks',
      item: '5',
      user_id: null,
      user_name: 'Staff',
      created_at: '2026-01-01'
    })
    const arg = vi.mocked(listPartnerActivity).mock.calls.at(-1)?.[0]
    expect(arg).toMatchObject({ orgId: ORG_A, limit: 200 })
    expect(arg?.since).toBeInstanceOf(Date)
  })

  it('refuses bad since and limit', async () => {
    expect((await get('?since=nope')).json().error.code).toBe('INVALID')
    expect((await get('?limit=0')).json().error.code).toBe('INVALID')
    expect((await get('?limit=abc')).json().error.code).toBe('INVALID')
  })

  it('refuses an internal caller and no session', async () => {
    expect((await get('', STAFF)).statusCode).toBe(404)
    expect((await get('', null)).statusCode).toBe(401)
  })
})

describe('partner activity rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({ method: 'GET', url: '/api/partner/activity', user: A2 })
  })
})
