import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Ruling P5-10 item 5 (review I5): a restart leaves job runs and conformance runs marked
// 'running'. Self-hosted closes them at boot; a shared deployment now runs the same two passes
// once per app, inside that app, best-effort (one app failing never stops the others).

const state = vi.hoisted(() => ({
  writes: [] as Array<{ tenant: string | null; table: string; op: string }>,
  failIn: null as string | null,
  stranded: [{ id: 1, kind: 'cron', job_id: 'outbox-worker' }] as Array<{
    id: number
    kind: string
    job_id: string
  }>
}))

vi.mock('../../../db/index.js', async () => {
  const tc = await import('../../../db/tenant-context.js')
  const db = (table: string) => {
    const tenant = tc.getTenantId() || null
    const b: Record<string, unknown> = {}
    for (const m of ['where', 'whereIn', 'whereNotIn', 'orWhereNull', 'limit', 'orderBy'])
      b[m] = () => b
    b.modify = (fn: (q: unknown) => void) => {
      fn(b)
      return b
    }
    b.select = async () => {
      state.writes.push({ tenant, table, op: 'select' })
      return table === 'nivaro_job_runs' ? state.stranded : []
    }
    b.update = async () => {
      if (state.failIn && state.failIn === tenant) throw new Error('db down')
      state.writes.push({ tenant, table, op: 'update' })
      return 1
    }
    return b
  }
  return { db, _backgroundDb: null, _staticDb: null }
})
vi.mock('../../../lib/column-probe.js', () => ({ hasColumn: async () => false }))
vi.mock('../../../services/error-tracking.js', () => ({ trackError: vi.fn(async () => {}) }))
vi.mock('../../../services/system-issues.js', () => ({
  restartImpactIssue: (ids: string[], n: number) => ({ ids, n })
}))

const { trackError } = await import('../../../services/error-tracking.js')
const { runRestartCleanups, runRestartCleanupsPerApp, selfRetryingFrom } = await import(
  '../../../services/restart-cleanups.js'
)
const { setTenantRegistryForTests } = await import('../../../services/tenancy/registry.js')
type TenantRecord = import('../../../services/tenancy/types.js').TenantRecord

const tenant = (id: string): TenantRecord => ({
  id,
  slug: id.toLowerCase(),
  name: `App ${id}`,
  status: 'active',
  dbClient: 'pg',
  dbConnection: `postgres://u@127.0.0.1:1/app_${id.toLowerCase()}`,
  poolMax: 1,
  hostnames: []
})

const saved = { ...process.env }
beforeEach(() => {
  state.writes.length = 0
  state.failIn = null
  state.stranded = [{ id: 1, kind: 'cron', job_id: 'outbox-worker' }]
  vi.mocked(trackError).mockClear()
  process.env.HUB_SHARED_DEPLOYMENT = 'shared-1'
  const list = [tenant('A'), tenant('B')]
  setTenantRegistryForTests({
    source: 'hub',
    resolve: async () => null,
    listActive: async () => list,
    status: () => ({ source: 'hub', count: 2, loadedAt: null, stale: false, lastError: null })
  })
})
afterEach(() => {
  setTenantRegistryForTests(null)
  process.env = { ...saved }
})

const updates = (t: string | null) =>
  state.writes.filter((w) => w.tenant === t && w.op === 'update').map((w) => w.table)

describe('restart clean-ups', () => {
  it('self-hosted: one pass closes stranded job runs and conformance runs', async () => {
    await runRestartCleanups()
    expect(updates(null)).toEqual(['nivaro_job_runs', 'nivaro_conformance_runs'])
  })

  // GitLab efp-front-end#1406: a deploy cut the hourly session-replay-tiering run and opened an
  // issue asking a person to re-run it, though the next tick redoes the same work.
  it('a safe scheduled job is marked interrupted but raises no issue; the rest still do', async () => {
    state.stranded = [
      { id: 1, kind: 'cron', job_id: 'session-replay-tiering' },
      { id: 2, kind: 'cron', job_id: 'fusion-sync' }
    ]
    const next = new Date(Date.now() + 3_600_000)
    const registry = [
      { id: 'session-replay-tiering', idempotent: 'safe', nextRun: next },
      { id: 'fusion-sync', idempotent: 'unsafe', nextRun: next }
    ]
    await runRestartCleanups(selfRetryingFrom(() => registry))
    expect(updates(null)).toContain('nivaro_job_runs')
    expect(trackError).toHaveBeenCalledTimes(1)
    expect(vi.mocked(trackError).mock.calls[0][0]).toEqual({ ids: ['fusion-sync'], n: 1 })
  })

  it('no issue at all when every interrupted run redoes itself', async () => {
    state.stranded = [{ id: 1, kind: 'cron', job_id: 'session-replay-tiering' }]
    const registry = [{ id: 'session-replay-tiering', idempotent: 'safe', nextRun: new Date() }]
    await runRestartCleanups(selfRetryingFrom(() => registry))
    expect(updates(null)).toContain('nivaro_job_runs')
    expect(trackError).not.toHaveBeenCalled()
  })

  it('selfRetryingFrom: only safe, scheduled, not paused, known jobs', () => {
    const next = new Date()
    const f = selfRetryingFrom(() => [
      { id: 'a', idempotent: 'safe', nextRun: next },
      { id: 'b', idempotent: 'safe', nextRun: next, paused: true },
      { id: 'c', idempotent: 'safe', nextRun: null },
      { id: 'd', idempotent: 'unknown', nextRun: next }
    ])
    expect(['a', 'b', 'c', 'd', 'gone'].map(f)).toEqual([true, false, false, false, false])
    expect(
      selfRetryingFrom(() => {
        throw new Error('registry not ready')
      })('a')
    ).toBe(false)
  })

  it('shared: the same passes run once inside every app', async () => {
    const r = await runRestartCleanupsPerApp()
    expect(r.ran.sort()).toEqual(['A', 'B'])
    expect(updates('A')).toEqual(['nivaro_job_runs', 'nivaro_conformance_runs'])
    expect(updates('B')).toEqual(['nivaro_job_runs', 'nivaro_conformance_runs'])
    expect(updates(null)).toEqual([])
  })

  it('shared: an app whose database fails never stops the others or throws', async () => {
    state.failIn = 'A'
    const r = await runRestartCleanupsPerApp()
    expect(r.ran.sort()).toEqual(['A', 'B'])
    expect(updates('B')).toEqual(['nivaro_job_runs', 'nivaro_conformance_runs'])
  })
})
