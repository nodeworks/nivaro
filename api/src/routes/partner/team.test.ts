import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { A1, A2, B1, boot, expectRateLimited, ctx, hdr, ORG_A, shutdown } from '../../test/helpers/partner-routes.js'

// Partner team routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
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

const inv = vi.hoisted(() => ({ needs: false, calls: [] as unknown[], listed: [] as string[] }))
vi.mock('../../services/partner/invites.js', () => ({
  createPartnerInvite: vi.fn(async (_a: unknown, input: unknown) => {
    inv.calls.push(input)
    return { inviteId: 1, needsStaffApproval: inv.needs }
  }),
  listOpenTeamInvites: vi.fn(async (orgId: string) => {
    inv.listed.push(orgId)
    return [{ email: 'n@a.test', status: 'sent', expires_at: '2026-12-12T00:00:00.000Z' }]
  })
}))
const mem = vi.hoisted(() => ({ status: [] as unknown[][], admin: [] as unknown[][] }))
vi.mock('../../services/partner/membership.js', () => ({
  listPartnerMembers: vi.fn(async (orgId: string) => [
    {
      userId: orgId,
      email: 'e@x.test',
      name: 'N',
      status: 'active',
      isOrgAdmin: true,
      createdAt: null
    }
  ]),
  setPartnerMemberStatus: vi.fn(async (...a: unknown[]) => void mem.status.push(a)),
  setPartnerOrgAdmin: vi.fn(async (...a: unknown[]) => void mem.admin.push(a))
}))
const { partnerAudit } = await import('../../services/partner/audit.js')
const { teamRoutes } = await import('./team.js')
beforeAll(() => boot(teamRoutes))
beforeEach(() => {
  inv.needs = false
  inv.calls.length = 0
  inv.listed.length = 0
  mem.status.length = 0
  mem.admin.length = 0
})
const post = (user: string, payload: unknown, url = '/api/partner/team/invites') =>
  ctx.app.inject({ method: 'POST', url, headers: hdr(user), payload: payload as never })
const patch = (user: string, id: string, payload: unknown) =>
  ctx.app.inject({
    method: 'PATCH',
    url: `/api/partner/team/${id}`,
    headers: hdr(user),
    payload: payload as never
  })

describe('partner team', () => {
  it('lists the own org members; a non-admin gets no invites key', async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/partner/team', headers: hdr(A2) })
    expect(res.json()).toEqual({
      data: [{ user_id: ORG_A, email: 'e@x.test', name: 'N', status: 'active', is_org_admin: true }]
    })
    expect(inv.listed).toHaveLength(0)
  })

  it("an org admin also gets the org's open invites beside data", async () => {
    const res = await ctx.app.inject({ method: 'GET', url: '/api/partner/team', headers: hdr(A1) })
    expect(res.json()).toEqual({
      data: [{ user_id: ORG_A, email: 'e@x.test', name: 'N', status: 'active', is_org_admin: true }],
      invites: [{ email: 'n@a.test', status: 'sent', expires_at: '2026-12-12T00:00:00.000Z' }]
    })
    expect(inv.listed).toEqual([ORG_A])
  })

  it('org admin invites as a partner (asStaff false) and gets only the flag', async () => {
    expect((await post(A1, { email: 'n@a.test' })).json()).toEqual({ data: { status: 'sent' } })
    expect(inv.calls[0]).toMatchObject({ orgId: ORG_A, by: A1, asStaff: false })
    inv.needs = true
    expect((await post(A1, { email: 'n@z.test' })).json()).toEqual({
      data: { status: 'waiting_for_staff' }
    })
  })

  it('refuses a non-admin invite and a bad body', async () => {
    expect((await post(A2, { email: 'n@a.test' })).json().error.code).toBe('NOT_ALLOWED')
    expect((await post(A1, {})).json().error.code).toBe('INVALID')
    expect(inv.calls).toHaveLength(0)
  })

  it('PATCH a member of another org is NOT_FOUND', async () => {
    const res = await patch(A1, B1, { status: 'disabled' })
    expect(res.statusCode).toBe(404)
    expect(mem.status).toHaveLength(0)
  })

  it('disables a colleague, never itself; admin flag likewise', async () => {
    expect((await patch(A1, A2, { status: 'disabled' })).statusCode).toBe(200)
    expect(mem.status[0].slice(2)).toEqual(['disabled', A1])
    expect(partnerAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      'team_change',
      undefined,
      { status: 'disabled', member: A2 }
    )
    expect((await patch(A1, A1, { status: 'disabled' })).json().error.code).toBe('NOT_ALLOWED')
    expect((await patch(A1, A2, { is_org_admin: true })).statusCode).toBe(200)
    expect(mem.admin[0]).toEqual([A2, true, A1])
    expect((await patch(A1, A1, { is_org_admin: false })).json().error.code).toBe('NOT_ALLOWED')
    expect((await patch(A1, A2, { status: 'active' })).json().error.code).toBe('NOT_ALLOWED')
    expect(mem.status).toHaveLength(1)
    expect((await patch(A1, A2, { status: 'x' })).json().error.code).toBe('INVALID')
    expect((await patch(A1, A2, { status: 'active', is_org_admin: true })).json().error.code).toBe(
      'INVALID'
    )
  })

  it('a non-admin cannot patch', async () => {
    expect((await patch(A2, A1, { status: 'disabled' })).json().error.code).toBe('NOT_ALLOWED')
  })
})

describe('partner team rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({ method: 'GET', url: '/api/partner/team', user: A1 })
  })
})
