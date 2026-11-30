import { join } from 'node:path'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub cost watch routes (idea 16) over REST on in-memory SQLite with the real credential gate:
// forecast / anomalies / alerts scoped to what the caller may see (owners their apps, admins all),
// dismiss / snooze / reopen by admins or the app's owners (logged), Check now for admins, and the
// budget PUT's alert fields. Auth is faked from headers: x-user, x-admin.

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db, migrationsDir: '/nowhere' }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = async (req: FastifyRequest) => {
    const h = req.headers as Record<string, string | undefined>
    const id = h['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' } as never
    req.isAdmin = h['x-admin'] === '1'
    req.authMethod = 'session' as never
  }
  const admin = async (req: FastifyRequest) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
const logged: Array<{ action: string; item?: string; comment?: string }> = []
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async (o: { action: string; item?: string; comment?: string }) => {
    logged.push(o)
    return 1
  })
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { hubCostWatchRoutes } = await import('../../../routes/hub-cost-watch.js')
const { hubPlacementRoutes } = await import('../../../routes/hub-placement.js')
const { installHubCredentialGate } = await import('../../../services/hub/api/gate.js')
const est = await import('../../../services/hub/providers/estimate.js')
const F = await import('../services/hub-costs-fake.js')

const ADMIN = 'AAAAAAAA-0000-4000-8000-000000000001'
const OWNER = 'BBBBBBBB-0000-4000-8000-000000000002'
const admin = { 'x-user': ADMIN, 'x-admin': '1' }
const owner = { 'x-user': OWNER }

let app: FastifyInstance
let shop: number
let blog: number

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  process.env.HUB = 'on'
  await F.migrate(db)
  const dir = join(import.meta.dirname, '../../../db/migrations')
  await (await import(/* @vite-ignore */ join(dir, '586_hub_provider_costs.ts'))).up(db)
  shop = Number((await db('nivaro_hub_apps').insert({ key: 'shop', name: 'Shop' }))[0])
  blog = Number((await db('nivaro_hub_apps').insert({ key: 'blog', name: 'Blog' }))[0])
  await db('nivaro_hub_app_owners').insert({ app_id: shop, user_id: OWNER })
  app = Fastify()
  installHubCredentialGate(app)
  await app.register(
    async (f) => {
      hubCostWatchRoutes(f)
      hubPlacementRoutes(f)
    },
    { prefix: '/api/hub' }
  )
  await app.ready()
})

afterAll(async () => {
  await app.close()
  delete process.env.HUB
  await db.destroy()
})

beforeEach(async () => {
  logged.length = 0
  est.resetCostsLiveForTest()
  await db('nivaro_hub_cost_anomalies').del()
  await db('nivaro_hub_cost_alerts').del()
})

const anomaly = async (appId: number | null, day = '2026-11-18') =>
  Number(
    (
      await db('nivaro_hub_cost_anomalies').insert({
        subject_key: appId == null ? 'resource:99' : `app:${appId}`,
        scope: appId == null ? 'resource' : 'app',
        app_id: appId,
        label: 'x',
        first_day: day,
        day,
        kind: 'spike',
        basis: 'estimate',
        day_cents: 5_000,
        baseline_cents: 1_000,
        change_pct: 400,
        explanation: 'x up 400%.',
        status: 'open'
      })
    )[0]
  )

describe('cost watch routes', () => {
  it('reads are scoped: owners see their apps, administrators everything', async () => {
    const mine = await anomaly(shop)
    await anomaly(blog)
    await anomaly(null)
    const asOwner = await app.inject({ url: '/api/hub/costs/anomalies', headers: owner })
    expect(asOwner.statusCode).toBe(200)
    expect(asOwner.json().data.map((a: { id: number }) => a.id)).toEqual([mine])
    const asAdmin = await app.inject({ url: '/api/hub/costs/anomalies', headers: admin })
    expect(asAdmin.json().data).toHaveLength(3)
    expect(
      (await app.inject({ url: `/api/hub/costs/anomalies?app_id=${blog}`, headers: owner }))
        .statusCode
    ).toBe(404)
    expect(
      (await app.inject({ url: '/api/hub/costs/anomalies?status=nope', headers: admin })).statusCode
    ).toBe(400)
    const f = await app.inject({ url: '/api/hub/costs/forecast', headers: owner })
    expect(f.statusCode).toBe(200)
    expect(f.json().data.byConnection).toEqual([])
    expect(f.json().data).toMatchObject({ currency: 'USD', totals: { forecastCents: 0 } })
    expect(
      (await app.inject({ url: `/api/hub/costs/forecast?app_id=${blog}`, headers: owner }))
        .statusCode
    ).toBe(404)
    const a = await app.inject({ url: '/api/hub/costs/alerts?month=2026-11', headers: owner })
    expect(a.json().data).toEqual([])
    expect(
      (await app.inject({ url: '/api/hub/costs/alerts?month=11-2026', headers: owner })).statusCode
    ).toBe(400)
  })

  it('owners decide on their apps’ anomalies; others read them as missing; every decision is logged', async () => {
    const mine = await anomaly(shop)
    const theirs = await anomaly(blog, '2026-11-17')
    const shared = await anomaly(null, '2026-11-16')
    const noNote = await app.inject({
      method: 'POST',
      url: `/api/hub/costs/anomalies/${mine}/dismiss`,
      headers: owner,
      payload: {}
    })
    expect(noNote.statusCode).toBe(400)
    expect(noNote.json().code).toBe('BAD_DECISION')
    const ok = await app.inject({
      method: 'POST',
      url: `/api/hub/costs/anomalies/${mine}/dismiss`,
      headers: owner,
      payload: { note: 'Expected: migration' }
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data).toMatchObject({ status: 'dismissed', note: 'Expected: migration' })
    expect(logged).toMatchObject([{ action: 'hub-cost-anomaly-dismiss', item: String(mine) }])
    // An owner snoozes two weeks at most (their snooze quiets the administrators' notices too).
    const long = await app.inject({
      method: 'POST',
      url: `/api/hub/costs/anomalies/${mine}/snooze`,
      headers: owner,
      payload: { note: 'Load test', days: 30 }
    })
    expect(long.statusCode).toBe(400)
    expect(long.json().message).toMatch(/1–14/)
    for (const id of [theirs, shared])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/hub/costs/anomalies/${id}/snooze`,
            headers: owner,
            payload: { note: 'x', days: 3 }
          })
        ).statusCode
      ).toBe(404)
    const snooze = await app.inject({
      method: 'POST',
      url: `/api/hub/costs/anomalies/${shared}/snooze`,
      headers: admin,
      payload: { note: 'NAT for the migration', days: 14 }
    })
    expect(snooze.json().data.status).toBe('snoozed')
    const reopen = await app.inject({
      method: 'POST',
      url: `/api/hub/costs/anomalies/${shared}/reopen`,
      headers: admin,
      payload: {}
    })
    expect(reopen.json().data).toMatchObject({ status: 'open', snoozed_until: null })
  })

  it('Check now is for administrators', async () => {
    expect(
      (await app.inject({ method: 'POST', url: '/api/hub/costs/anomalies/check', headers: owner }))
        .statusCode
    ).toBe(403)
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub/costs/anomalies/check',
      headers: admin
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ flagged: 0 })
    expect(logged.map((l) => l.action)).toContain('hub-cost-watch-run')
  })

  it('the budget PUT takes and checks the alert fields', async () => {
    const put = (payload: unknown) =>
      app.inject({
        method: 'PUT',
        url: `/api/hub/apps/${shop}/cost-budget`,
        headers: admin,
        payload: payload as Record<string, unknown>
      })
    expect((await put({ monthly_cents: 100, alerts: 'loud' })).json().code).toBe('BAD_BUDGET')
    expect((await put({ monthly_cents: 100, thresholds: [5] })).json().code).toBe('BAD_BUDGET')
    expect((await put({ monthly_cents: 100, page_on_top: 'yes' })).json().code).toBe('BAD_BUDGET')
    const ok = await put({
      monthly_cents: 100_000,
      alerts: 'both',
      thresholds: [120, 90],
      page_on_top: true
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data).toMatchObject({
      monthly_cents: 100_000,
      alerts: 'both',
      thresholds: [90, 120],
      page_on_top: true
    })
    // A 585-shape PUT keeps the alert choices.
    const plain = await put({ monthly_cents: 200_000 })
    expect(plain.json().data).toMatchObject({ alerts: 'both', thresholds: [90, 120] })
    const none = await app.inject({ url: `/api/hub/apps/${blog}/cost-budget`, headers: admin })
    expect(none.json().data).toMatchObject({
      monthly_cents: 0,
      alerts: 'forecast',
      thresholds: [80, 100],
      page_on_top: false
    })
  })
})
