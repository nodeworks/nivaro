import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { boot, ctx, hdr, shutdown } from '../../test/helpers/partner-routes.js'

// Partner invites routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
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

const accept = vi.hoisted(() => ({ fn: vi.fn(async () => {}) }))
vi.mock('../../services/partner/invites.js', () => ({ acceptPartnerInvite: accept.fn }))
const { invitesRoutes } = await import('./invites.js')
beforeAll(() => boot(invitesRoutes))
const body = { code: 'c', name: 'N', password: 'a-long-password-1' }

describe('partner invite accept', () => {
  it('needs no session on a partner host', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/invites/accept',
      headers: hdr(),
      payload: body
    })
    expect(res.statusCode).toBe(200)
    expect(accept.fn).toHaveBeenCalledWith(expect.anything(), expect.anything(), body)
  })

  it('is 404 on an internal host', async () => {
    accept.fn.mockClear()
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/invites/accept',
      headers: { host: 'internal.example.com' },
      payload: body
    })
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('NOT_FOUND')
    expect(accept.fn).not.toHaveBeenCalled()
  })

  it('refuses a malformed body', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/invites/accept',
      headers: hdr(),
      payload: { code: 'c' }
    })
    expect(res.json().error.code).toBe('INVALID')
  })

  it('passes a service refusal through as the envelope', async () => {
    const { PartnerRefusal } = await import('../../services/partner/errors.js')
    accept.fn.mockRejectedValueOnce(new PartnerRefusal('RATE_LIMITED'))
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/invites/accept',
      headers: hdr(),
      payload: body
    })
    expect(res.statusCode).toBe(429)
  })
})
