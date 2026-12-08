import { afterEach, describe, expect, it, vi } from 'vitest'

// Review I-1: the outside-room reconcile sweep runs every 15 s on the cron leader (the cron
// plugin's Redis lease), quietly, once per app on a Hub shared deployment; never in cloud (no
// outside calls there).

const sweep = vi.hoisted(() => vi.fn(async () => ({ rooms: 0, removed: 0, closed: 0 })))
vi.mock('./huddle-outside-reconcile.js', () => ({
  outsideReconcilerFor: () => ({ sweep })
}))
vi.mock('./huddle-turn-monitor.js', () => ({ runHuddleProbe: vi.fn() }))
vi.mock('./huddle-sessions.js', () => ({
  defaultSessionRecorder: vi.fn(),
  defaultSessionStore: vi.fn(),
  retentionCutoff: vi.fn()
}))
vi.mock('./huddle.js', () => ({ huddlePeers: vi.fn() }))
vi.mock('./huddle-live.js', () => ({ LIVE_ROOM: 'x', pokeHuddleLive: vi.fn() }))

const { registerHuddleCrons } = await import('./huddle-crons.js')
const { CORE_CRON_SCOPES } = await import('./cron-scope.js')

function fakeApp() {
  const jobs = new Map<string, { expr: string; fn: () => Promise<void>; opts?: any }>()
  return {
    jobs,
    app: {
      redis: {},
      log: { warn: vi.fn(), info: vi.fn() },
      io: {},
      cron: {
        schedule: (id: string, expr: string, fn: () => Promise<void>, opts?: any) =>
          jobs.set(id, { expr, fn, opts })
      }
    } as never
  }
}

afterEach(() => vi.unstubAllEnvs())

describe('huddle-outside-reconcile cron', () => {
  it('every 15 s, quiet, scoped per app, runs the sweep', async () => {
    const { app, jobs } = fakeApp()
    registerHuddleCrons(app)
    const job = jobs.get('huddle-outside-reconcile')
    expect(job?.expr).toBe('*/15 * * * * *')
    expect(job?.opts).toMatchObject({ quiet: true, idempotent: 'safe' })
    await job?.fn()
    expect(sweep).toHaveBeenCalledTimes(1)
    expect(CORE_CRON_SCOPES['huddle-outside-reconcile']).toBe('app')
  })

  it('registered on a Hub shared deployment, not in cloud', () => {
    vi.stubEnv('HUB_SHARED_DEPLOYMENT', 'shared-a')
    const shared = fakeApp()
    registerHuddleCrons(shared.app)
    expect(shared.jobs.has('huddle-outside-reconcile')).toBe(true)
    expect(shared.jobs.has('huddle-turn-probe')).toBe(false)
    vi.unstubAllEnvs()
    vi.stubEnv('CLOUD_META_DB_URL', 'postgres://meta')
    const cloud = fakeApp()
    registerHuddleCrons(cloud.app)
    expect(cloud.jobs.has('huddle-outside-reconcile')).toBe(false)
  })
})
