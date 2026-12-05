import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// POST /api/two-factor/verify enables TOTP. A partner account's cached verdict (setup-only vs
// active) and its cached membership must be dropped at once, so the setup session that just
// enrolled is judged on the new factor now, not up to 30 s later when the caches expire.

const h = vi.hoisted(() => ({
  row: null as null | Record<string, unknown>,
  updates: [] as Array<Record<string, unknown>>,
  forgotAccount: [] as unknown[],
  forgotMembership: [] as unknown[],
  marked: [] as unknown[],
  session: {} as Record<string, unknown>
}))

vi.mock('../db/index.js', () => ({
  db: () => {
    const b: Record<string, unknown> = {
      where: () => b,
      select: () => b,
      first: async () => (h.row ? { ...h.row } : undefined),
      update: async (patch: Record<string, unknown>) => {
        h.updates.push(patch)
        if (h.row) Object.assign(h.row, patch)
        return 1
      }
    }
    return b
  }
}))
vi.mock('../middleware/authenticate.js', () => ({
  authenticate: async (req: FastifyRequest) => {
    ;(req as { user?: unknown }).user = { id: 'U-PT' }
    ;(req as { session?: unknown }).session = h.session
  }
}))
vi.mock('../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
vi.mock('otplib', () => ({
  generateSecret: () => 'SECRET',
  generateURI: () => 'otpauth://totp/x',
  verify: vi.fn(async ({ token }: { token: string }) => ({ valid: token === '123456' }))
}))
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:' } }))
vi.mock('../services/partner-accounts.js', () => ({
  forgetPartnerAccount: (id?: unknown) => {
    h.forgotAccount.push(id)
  }
}))
vi.mock('../services/partner/membership.js', () => ({
  forgetPartnerMembership: (id?: unknown) => {
    h.forgotMembership.push(id)
  },
  markPartnerFactorProven: async (id: unknown) => {
    h.marked.push(id)
    return 'marked'
  }
}))

const { twoFactorRoutes } = await import('./two-factor.js')

let app: FastifyInstance
beforeAll(async () => {
  app = Fastify()
  await app.register(twoFactorRoutes, { prefix: '/api/two-factor' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
})
beforeEach(() => {
  h.row = { id: 'U-PT', email: 'pt@supplier.test', totp_secret: 'SECRET', totp_enabled: false }
  h.updates = []
  h.forgotAccount = []
  h.forgotMembership = []
  h.marked = []
  h.session = { userId: 'U-PT', partnerSetup: true }
})

const verifyCode = (token: string) =>
  app.inject({ method: 'POST', url: '/api/two-factor/verify', payload: { token } })

describe('two-factor enrolment drops the partner caches for that account', () => {
  it('a successful verify forgets the account verdict and the membership of that user', async () => {
    const res = await verifyCode('123456')
    expect(res.statusCode).toBe(200)
    expect(h.row?.totp_enabled).toBe(true)
    expect(h.forgotAccount).toEqual(['U-PT'])
    expect(h.forgotMembership).toEqual(['U-PT'])
    expect(h.session.partnerFactorProven).toBe(true)
    // A core member that proved TOTP turns 'active' (a no-op for anyone else).
    expect(h.marked).toEqual(['U-PT'])
  })

  it('a wrong code changes nothing and forgets nothing', async () => {
    const res = await verifyCode('000000')
    expect(res.statusCode).toBe(400)
    expect(h.updates).toEqual([])
    expect(h.forgotAccount).toEqual([])
    expect(h.forgotMembership).toEqual([])
    expect(h.marked).toEqual([])
  })

  it('setup (a secret stored, not yet enabled) leaves the verdict alone', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/two-factor/setup' })
    expect(res.statusCode).toBe(200)
    expect(h.forgotAccount).toEqual([])
    expect(h.forgotMembership).toEqual([])
  })
})
