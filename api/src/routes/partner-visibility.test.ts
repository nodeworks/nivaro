import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from '../test/unit/services/chat-outside-fixture.js'

// Partner chat Task 3: GET|PUT /api/users/:id/partner-visibility.

const h = vi.hoisted(() => ({ db: null as unknown, admin: true }))
vi.mock('../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (h.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = h.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../middleware/authenticate.js', () => ({
  authenticate: async () => {},
  requireAdmin: async (req: { user?: unknown }) => {
    if (!h.admin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    req.user = { id: 'd0000000-0000-4000-8000-0000000000ad' }
  }
}))
const logActivity = vi.hoisted(() => vi.fn(async (_o?: unknown) => 1))
vi.mock('../services/activity.js', () => ({ logActivity }))

const { partnerVisibilityRoutes, _setPartnerVisibilityAfterChange } = await import(
  './partner-visibility.js'
)
const cfg = await import('../services/partner/config.js')

let d: Knex
let app: FastifyInstance
const opened: Knex[] = []
const afterChange = vi.fn()

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  h.db = d
  h.admin = true
  cfg.forgetPartnerConfig()
  logActivity.mockClear()
  afterChange.mockClear()
  _setPartnerVisibilityAfterChange(afterChange)
  app = Fastify()
  await app.register(partnerVisibilityRoutes, { prefix: '/api/users' })
  await app.ready()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const url = (id: string) => `/api/users/${id}/partner-visibility`

describe('partner visibility routes', () => {
  it('a non-admin caller gets 403', async () => {
    h.admin = false
    expect((await app.inject({ method: 'GET', url: url(fx.ADMIN) })).statusCode).toBe(403)
    const r = await app.inject({
      method: 'PUT',
      url: url(fx.ADMIN),
      payload: { visible_to_partners: true }
    })
    expect(r.statusCode).toBe(403)
  })

  it('PUT on for a non-admin target answers 409 NOT_AN_ADMIN', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: url(fx.STAFF),
      payload: { visible_to_partners: true }
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('NOT_AN_ADMIN')
    expect(await d('nivaro_partner_staff_visibility').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(logActivity).not.toHaveBeenCalled()
  })

  it('PUT on for an admin target answers 200 and logs the change', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: url(fx.ADMIN2),
      payload: { visible_to_partners: true }
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ visible_to_partners: true, eligible: true })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'partner-visibility',
        collection: 'nivaro_users',
        item: fx.ADMIN2,
        comment: 'on'
      })
    )
    expect(afterChange).toHaveBeenCalledTimes(1)
    // the same value again: no second log, no sync
    await app.inject({ method: 'PUT', url: url(fx.ADMIN2), payload: { visible_to_partners: true } })
    expect(logActivity).toHaveBeenCalledTimes(1)
    expect(afterChange).toHaveBeenCalledTimes(1)
  })

  it('the label reads Visible to vendors when branding names the people vendors', async () => {
    await d('nivaro_partner_workspaces')
      .where({ workspace_id: fx.WS })
      .update({
        branding: JSON.stringify({ member_noun: 'Vendor', member_noun_plural: 'vendors' })
      })
    cfg.forgetPartnerConfig()
    const r = await app.inject({ method: 'GET', url: url(fx.ADMIN) })
    expect(r.json().data).toEqual({
      visible_to_partners: false,
      eligible: true,
      in_use: true,
      label: 'Visible to vendors'
    })
    const s = await app.inject({ method: 'GET', url: url(fx.STAFF) })
    expect(s.json().data).toMatchObject({ eligible: false, label: 'Visible to vendors' })
  })

  it('with no partner workspace the switch is not in use (the card hides)', async () => {
    await d('nivaro_partner_workspaces').del()
    cfg.forgetPartnerConfig()
    const r = await app.inject({ method: 'GET', url: url(fx.ADMIN) })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ eligible: true, in_use: false })
  })
})
