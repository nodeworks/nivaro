import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Internal telemetry reports leave partner rows out (services/partner/telemetry-scope.ts), and a
// holder of "Watch session replays" never watches a partner portal session (administrators do).

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

const knex = (await import('knex')).default
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up: up607 } = await import('../../../db/migrations/607_partner_telemetry.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const { rumSummary } = await import('../../../services/rum-summary.js')
const { deadClickReport } = await import('../../../services/rum-dead-clicks.js')
const { mayWatchRecording } = await import('../../../routes/session-recordings.js')
const { usageReport } = await import('../../../services/hub-link/insight-report.js')
const { GATHERERS } = await import('../../../services/ai-explain.js')

sqliteCompat()

const ORG = 'a0000000-0000-4000-8000-00000000000a'
const STAFF = '11111111-1111-4111-8111-111111111111'
const VENDOR = '22222222-2222-4222-8222-222222222222'
const REC_STAFF = '33333333-3333-4333-8333-333333333333'
const REC_VENDOR = '44444444-4444-4444-8444-444444444444'

let d: Knex
beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('nivaro_rum_events', (t) => {
    t.increments('id')
    t.string('route', 300)
    t.string('kind', 20)
    t.integer('ttfb_ms')
    t.integer('fcp_ms')
    t.integer('lcp_ms')
    t.integer('duration_ms')
    t.string('app', 100)
    t.string('user', 36)
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_session_recordings', (t) => {
    t.string('id', 36).primary()
    t.string('user', 36)
    t.string('app', 100)
    t.string('origin', 255)
    t.text('meta')
    t.string('masquerade_admin', 36)
    t.dateTime('started_at')
    t.dateTime('ended_at')
    t.dateTime('last_event_at')
    t.integer('event_count')
    t.integer('byte_size')
    t.boolean('truncated')
  })
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.uuid('role')
    t.string('status', 20)
    t.string('account_kind', 20)
  })
  await d.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.boolean('admin_access')
  })
  await up607(d)
  resetColumnProbes()
  const now = new Date()
  await d('nivaro_rum_events').insert([
    { route: '/staff', kind: 'load', duration_ms: 100, app: 'admin', user: STAFF, created_at: now },
    {
      route: '/vendor',
      kind: 'load',
      duration_ms: 9000,
      app: 'partner-portal',
      user: VENDOR,
      created_at: now,
      partner_org_id: ORG
    },
    { route: "/staff :: a 'x'", kind: 'dead', user: STAFF, created_at: now },
    {
      route: "/vendor :: a 'y'",
      kind: 'dead',
      user: VENDOR,
      created_at: now,
      partner_org_id: ORG
    }
  ])
  await d('nivaro_users').insert([
    { id: STAFF, role: null },
    { id: VENDOR, role: null }
  ])
  await d('nivaro_session_recordings').insert([
    { id: REC_STAFF, user: STAFF, app: 'admin', started_at: now, byte_size: 0 },
    {
      id: REC_VENDOR,
      user: VENDOR,
      app: 'partner-portal',
      started_at: now,
      byte_size: 0,
      partner_org_id: ORG
    }
  ])
})
afterAll(async () => {
  await d.destroy()
})

describe('internal telemetry reports leave partner rows out', () => {
  it('the RUM summary (Overview slowest page) reads internal rows only', async () => {
    const s = await rumSummary(1)
    const routes = s.data.map((r) => r.route)
    expect(routes).toContain('admin /staff')
    expect(routes.some((r) => r.includes('/vendor'))).toBe(false)
  })

  it('the dead-click report reads internal rows only', async () => {
    const report = await deadClickReport(1)
    expect(report.routes.map((r) => r.route)).toEqual(['/staff'])
  })
})

describe('partner portal sessions are administrators’ only', () => {
  it('a holder of the watch permission cannot watch a partner session; an admin can', async () => {
    const holder = { isAdmin: false } as never
    expect(await mayWatchRecording(holder, REC_STAFF)).toBe(true)
    expect(await mayWatchRecording(holder, REC_VENDOR)).toBe(false)
    expect(await mayWatchRecording({ isAdmin: true } as never, REC_VENDOR)).toBe(true)
  })
})

describe('more internal readers leave partner rows out', () => {
  it('the Ask AI slow-page explanation reads internal rows only', async () => {
    await expect(GATHERERS['rum-route']({ route: '/vendor' }, {} as never)).rejects.toMatchObject({
      statusCode: 404
    })
    await expect(GATHERERS['rum-route']({ route: '/staff' }, {} as never)).resolves.toBeTruthy()
  })

  it('the usage report sent to the Hub counts the app’s own people only', async () => {
    const day = new Date()
    day.setUTCHours(0, 0, 0, 0)
    const yesterday = new Date(day.getTime() - 12 * 3600_000)
    const rows = []
    for (let i = 0; i < 10; i++) {
      rows.push({ route: '/x', kind: 'load', user: `s-${i}`, created_at: yesterday })
      rows.push({
        route: '/p',
        kind: 'load',
        user: `p-${i}`,
        created_at: yesterday,
        partner_org_id: ORG
      })
    }
    await d('nivaro_rum_events').insert(rows)
    const report = await usageReport({ now: day }, d)
    const last = report.daily[report.daily.length - 1]
    expect(last.people).toBe(10)
    expect(report.screens.map((s) => JSON.stringify(s)).join()).not.toContain('/p')
  })
})
