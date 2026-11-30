import { join } from 'node:path'
import type { Knex } from 'knex'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub browser journeys against real SQLite (Hub migrations up to 593): saving with the production
// read-only rule and the per-environment limit, runs queued after deploys and on a schedule (one
// per slot, never piling up), a run with a FAKE browser and a fake hub link (the sign-in key is
// minted, used, ended and never stored), what a browser-less Hub does, failures after a promotion
// counting for the automatic rollback rule, the scheduled-failure streak and its alert rule, and
// pruning pictures with their runs. Nothing leaves the process.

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
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/hub/secrets.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/secrets.js')>()),
  openSecret: (v: string | null) => (v ? `open:${v}` : null)
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const MIGRATIONS = [
  '542_hub_tables',
  '543_hub_promotions',
  '544_hub_databases',
  '545_hub_creations',
  '546_hub_stack_settings',
  '550_hub_oidc',
  '551_hub_signins',
  '552_hub_shared_deployments',
  '553_hub_moves',
  '555_hub_stack_files',
  '565_hub_release_ops',
  '566_hub_fleet',
  '567_hub_capacity',
  '568_hub_ops',
  '569_hub_data',
  '570_hub_people_owner_policy',
  '571_hub_app_templates',
  '573_hub_change_ops',
  '574_hub_verify',
  '593_hub_journeys'
]
const J = await import('../../../services/hub/verify/journeys.js')
const smoke = await import('../../../services/hub/verify/smoke.js')
const { validateJourney } = await import('../../../services/hub/verify/journey-steps.js')
const { JourneyStepError } = await import('../../../services/hub/verify/journey-runner.js')
const { runChildJob } = await import('../../../services/hub/verify/journey-child-main.js')
type LaunchJourneyBrowser =
  import('../../../services/hub/verify/journey-runner.js').LaunchJourneyBrowser
type JourneyBrowser = import('../../../services/hub/verify/journey-runner.js').JourneyBrowser

const USER = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const KEY = `nvk_${'b'.repeat(32)}`
const MIN = 60_000
let appId: number
const env: Record<string, number> = {}
let clock = Date.parse('2026-11-30T12:00:00Z')

function input(over: Record<string, unknown> = {}) {
  const j = validateJourney({
    name: 'Open projects',
    steps: [
      { kind: 'goto', path: '/' },
      { kind: 'sign_in' },
      { kind: 'goto', path: '/collections/projects' },
      { kind: 'wait_text', text: 'Projects' }
    ],
    ...over
  })
  if ('error' in j) throw new Error(j.error)
  return j
}

/** A fake browser: the page shows `text`; the key it was signed in with is remembered. */
function fakeLaunch(text = 'Projects', opts: { refuse?: boolean } = {}) {
  const seen: { bearer: string | null; urls: string[] } = { bearer: null, urls: [] }
  const launch: LaunchJourneyBrowser = vi.fn(async () => {
    if (opts.refuse) throw new Error('no chromium')
    let path = '/'
    const b: JourneyBrowser = {
      page: {
        goto: async (url) => {
          seen.urls.push(url)
          path = new URL(url).pathname
          return { status: 200 }
        },
        click: async () => undefined,
        fill: async () => undefined,
        submit: async () => undefined,
        waitForText: async (t) => {
          if (!text.includes(t) || path === '/') throw new JourneyStepError('not_found')
        },
        hasText: async (t) => text.includes(t),
        url: () => `https://staging.example.com${path}`,
        screenshot: async () => Buffer.from('jpeg'),
        signIn: (k) => {
          seen.bearer = k
        }
      },
      blockedHosts: () => [],
      close: async () => undefined,
      kill: () => undefined
    }
    return b
  })
  return { launch, seen, isolate: inProcess(launch) }
}

/** The isolated child's job, run in-process with a fake browser (the spawn has its own tests). */
function inProcess(launch: LaunchJourneyBrowser) {
  const jobs: unknown[] = []
  const fn = vi.fn(async (job: import('../../../services/hub/verify/journeys.js').IsolatedJob) => {
    jobs.push(job)
    const result = await runChildJob(
      {
        ...job,
        executable_path: '/fake/chrome',
        sandbox: 'require',
        sandbox_kind: 'namespace',
        sandbox_helper: null,
        profile_dir: null
      },
      async (o) => launch(o)
    )
    // What the parent stores: real JPEG bytes.
    return {
      result: {
        ...result,
        shots: result.shots.map(() => Buffer.from([0xff, 0xd8, 0xff, 1]).toString('base64'))
      },
      problem: null,
      killed: false
    }
  })
  return Object.assign(fn, { jobs })
}

function linkFetch() {
  const calls: Array<{ url: string; body: unknown }> = []
  const fetch = vi.fn(async (url: string, _h: Record<string, string>, _t: number, o: unknown) => {
    const body = (o as { body?: unknown }).body
    calls.push({ url, body })
    if (url.endsWith('/verify/browser-key'))
      return { ok: true, status: 200, body: { version: '0.3.226', key: KEY } }
    return { ok: true, status: 200, body: { ended: true } }
  })
  return { fetch, calls }
}

function storage() {
  const put = vi.fn(async (_k: string, _b: Buffer, _m: string) => undefined)
  const del = vi.fn(async (_k: string) => undefined)
  return { put, delete: del }
}

function runDeps(
  over: Partial<import('../../../services/hub/verify/journeys.js').JourneyRunDeps> = {}
) {
  const link = linkFetch()
  const store = storage()
  const notify = vi.fn(async () => 1)
  return {
    deps: {
      now: () => clock,
      isolate: fakeLaunch().isolate,
      link: { fetch: link.fetch },
      storage: store,
      resolveHost: async () => ({ address: '203.0.113.10', family: 4 as const }),
      notify,
      watched: async () => false,
      ...over
    },
    link,
    store,
    notify
  }
}

beforeAll(async () => {
  const dir = join(import.meta.dirname, '../../../db/migrations')
  for (const m of MIGRATIONS) await (await import(/* @vite-ignore */ join(dir, `${m}.ts`))).up(db)
  await (await import('../../../db/migrations/593_hub_journeys.js')).up(db) // a second run is a no-op
  const [a] = await db('nivaro_hub_apps').insert({ key: 'demo', name: 'Demo' })
  appId = Number(a)
  for (const [i, key] of ['development', 'staging', 'production'].entries()) {
    const [id] = await db('nivaro_hub_environments').insert({
      app_id: appId,
      key,
      position: i,
      base_url: `https://${key}.example.com`,
      hub_token: `sealed-${key}`
    })
    env[key] = Number(id)
  }
})

beforeEach(async () => {
  for (const t of ['nivaro_hub_journeys', 'nivaro_hub_journey_runs', 'nivaro_hub_deploys'])
    await db(t).delete()
  clock = Date.parse('2026-11-30T12:00:00Z')
})

const staging = () => ({ id: env.staging, app_id: appId })

describe('migration 593', () => {
  it('creates the journey tables', async () => {
    expect(await db.schema.hasTable('nivaro_hub_journeys')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_hub_journey_runs', 'source_key')).toBe(true)
    expect(await db.schema.hasColumn('nivaro_hub_journeys', 'writes_reason')).toBe(true)
  })
})

describe('saving journeys', () => {
  it('keeps at most 5 per environment', async () => {
    for (let i = 0; i < 5; i++) await J.createJourney(staging(), input({ name: `J${i}` }), USER)
    await expect(J.createJourney(staging(), input(), USER)).rejects.toMatchObject({
      code: 'JOURNEY_LIMIT'
    })
  })

  it('refuses typing on production unless an admin allowed it with a reason, and keeps who and when', async () => {
    const typing = {
      steps: [
        { kind: 'goto', path: '/' },
        { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'pump' },
        { kind: 'submit' }
      ]
    }
    const prod = { id: env.production, app_id: appId }
    await expect(J.createJourney(prod, input(typing), USER)).rejects.toMatchObject({
      code: 'JOURNEY_WRITES_ON_PRODUCTION'
    })
    // Read-only journeys are welcome on production; typing is fine on staging.
    const ro = await J.createJourney(prod, input(), USER)
    expect(ro.read_only).toBe(true)
    expect((await J.createJourney(staging(), input(typing), USER)).read_only).toBe(false)
    const allowed = await J.createJourney(
      prod,
      input({
        ...typing,
        writes_allowed: true,
        writes_reason: 'Search only, account is read-only'
      }),
      USER
    )
    expect(allowed.writes_allowed_by).toBe(USER)
    expect(allowed.writes_allowed_at).toBeTruthy()
    // Saving again with the same reason keeps the mark's author; turning it off clears it.
    const again = await J.updateJourney(
      allowed,
      input({
        ...typing,
        writes_allowed: true,
        writes_reason: 'Search only, account is read-only'
      }),
      'other-user'
    )
    expect(again.writes_allowed_by).toBe(USER)
    await expect(J.updateJourney(again, input(typing), USER)).rejects.toMatchObject({
      code: 'JOURNEY_WRITES_ON_PRODUCTION'
    })
  })
})

describe('queueing journey runs', () => {
  it('queues one run per journey after each deploy that finished since it was saved, once', async () => {
    const j = await J.createJourney(staging(), input({ settle_seconds: 60 }), USER)
    await db('nivaro_hub_journeys')
      .where({ id: j.id })
      .update({ updated_at: new Date(clock - 60 * MIN) })
    const [d1] = await db('nivaro_hub_deploys').insert({
      app_id: appId,
      environment_id: env.staging,
      kind: 'promote',
      version: '0.3.226',
      status: 'success',
      plan: '{}',
      started_at: new Date(clock - 6 * MIN),
      finished_at: new Date(clock - 5 * MIN)
    })
    // Before the journey was saved: never tested after the fact.
    await db('nivaro_hub_deploys').insert({
      app_id: appId,
      environment_id: env.staging,
      kind: 'promote',
      version: '0.3.225',
      status: 'success',
      plan: '{}',
      started_at: new Date(clock - 91 * MIN),
      finished_at: new Date(clock - 90 * MIN)
    })
    expect(await J.queueDeployJourneyRuns(clock)).toBe(1)
    expect(await J.queueDeployJourneyRuns(clock)).toBe(0)
    const runs = await J.listJourneyRuns({ journeyIds: [j.id] })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ trigger: 'promote', deploy_id: Number(d1), version: '0.3.226' })
    expect(Date.parse(runs[0].due_at as string)).toBe(clock - 4 * MIN)
    const row = await db('nivaro_hub_journey_runs').first('source_key')
    expect(row.source_key).toBe(`deploy:${d1}:j${j.id}`)
  })

  it('queues one scheduled run per slot and never piles them up', async () => {
    const j = await J.createJourney(
      staging(),
      input({ after_deploys: false, schedule_minutes: 5 }),
      USER
    )
    const notify = vi.fn(async () => 1)
    expect(await J.queueScheduledRuns(clock, { notify })).toBe(1)
    // Still waiting: the next slot is not piled up — it is recorded missed, and said once.
    expect(await J.queueScheduledRuns(clock + 5 * MIN, { notify })).toBe(0)
    expect(await J.queueScheduledRuns(clock + 10 * MIN, { notify })).toBe(0)
    const missed = await J.listJourneyRuns({ journeyIds: [j.id] })
    expect(missed.filter((r) => r.status === 'missed')).toHaveLength(2)
    expect(missed.find((r) => r.status === 'missed')?.reason).toBe(J.MISSED_BUSY)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(
      appId,
      expect.objectContaining({ subject: expect.stringMatching(/missed its schedule/) })
    )
    await db('nivaro_hub_journey_runs').where({ status: 'queued' }).update({ status: 'passed' })
    expect(await J.queueScheduledRuns(clock + 15 * MIN, { notify })).toBe(1)
    expect(await J.queueScheduledRuns(clock + 16 * MIN, { notify })).toBe(0) // same slot, queued
    await db('nivaro_hub_journey_runs').where({ status: 'queued' }).update({ status: 'passed' })
    expect(await J.queueScheduledRuns(clock + 16 * MIN, { notify })).toBe(0) // same slot, ran
    // An after-deploy-only journey never runs on a schedule.
    await db('nivaro_hub_journeys').where({ id: j.id }).update({ schedule_minutes: null })
    expect(await J.queueScheduledRuns(clock + 60 * MIN)).toBe(0)
  })
})

describe('running a journey', () => {
  it('runs in the browser, signs in with a key it ends and never stores, and keeps a picture on failure', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps, link, notify } = runDeps()
    expect(await J.executeJourneyRun(id, deps)).toBe(true)
    const run = (await J.readJourneyRun(id)) as NonNullable<
      Awaited<ReturnType<typeof J.readJourneyRun>>
    >
    expect(run.status).toBe('passed')
    expect(run.steps).toHaveLength(4)
    expect(run.name).toBe('Open projects')
    expect(link.calls.map((c) => c.url)).toEqual([
      'https://staging.example.com/api/hub-link/verify/browser-key',
      'https://staging.example.com/api/hub-link/verify/browser-key/end'
    ])
    expect(link.calls[1].body).toEqual({ key: KEY })
    const raw = JSON.stringify(await db('nivaro_hub_journey_runs').where({ id }).first())
    expect(raw).not.toContain(KEY)
    expect(notify).not.toHaveBeenCalled()

    // A failing walk keeps its picture under an unguessable key that only the run row names.
    const id2 = await J.queueManualJourneyRun(j, USER, clock)
    const fail = runDeps({ isolate: fakeLaunch('Nothing here').isolate })
    await J.executeJourneyRun(id2, fail.deps)
    const run2 = await J.readJourneyRun(id2)
    expect(run2?.status).toBe('failed')
    expect(run2?.shots).toBe(1)
    const key = await J.runShotKey(id2, 0)
    expect(key).toMatch(new RegExp(`^hub-journeys/${id2}-[a-f0-9]{24}/0\\.jpg$`))
    expect(fail.store.put).toHaveBeenCalledWith(key, expect.any(Buffer), 'image/jpeg')
    expect(await J.runShotKey(id2, 1)).toBeNull()
    expect(fail.notify).toHaveBeenCalledTimes(1)
  })

  it('leaves the run queued where there is no browser, then settles it unverified', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps } = runDeps({ isolate: null })
    expect(await J.executeJourneyRun(id, deps)).toBe(false)
    expect((await J.readJourneyRun(id))?.status).toBe('queued')
    expect(await J.healJourneyRuns(clock + 11 * MIN)).toBe(1)
    const run = await J.readJourneyRun(id)
    expect(run?.status).toBe('unverified')
    expect(run?.reason).toMatch(/No Hub process with a browser/)
  })

  it('runs at most 2 at once across the Hub', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const ids = [
      await J.queueManualJourneyRun(j, USER, clock),
      await J.queueManualJourneyRun(j, USER, clock),
      await J.queueManualJourneyRun(j, USER, clock)
    ]
    await db('nivaro_hub_journey_runs')
      .whereIn('id', ids.slice(0, 2))
      .update({ status: 'running', heartbeat_at: new Date(clock) })
    expect(await J.executeJourneyRun(ids[2], runDeps().deps)).toBe(false)
    // A heartbeat that stopped no longer counts (and is settled by the heal).
    await db('nivaro_hub_journey_runs')
      .whereIn('id', ids.slice(0, 2))
      .update({ heartbeat_at: new Date(clock - 10 * MIN) })
    expect(await J.healJourneyRuns(clock)).toBe(2)
    expect(await J.executeJourneyRun(ids[2], runDeps().deps)).toBe(true)
  })

  it('refuses at run time a typing journey on an environment that is production now', async () => {
    const [jid] = await db('nivaro_hub_journeys').insert({
      app_id: appId,
      environment_id: env.production,
      name: 'Types',
      steps: JSON.stringify([
        { id: 'aaaaaaaa', kind: 'goto', path: '/' },
        { id: 'bbbbbbbb', kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'x' }
      ])
    })
    const j = (await J.readJourney(Number(jid))) as NonNullable<
      Awaited<ReturnType<typeof J.readJourney>>
    >
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps } = runDeps()
    await J.executeJourneyRun(id, deps)
    const run = await J.readJourneyRun(id)
    expect(run?.status).toBe('unverified')
    expect(run?.reason).toMatch(/^Refused: This is a production environment/)
    expect(deps.isolate).not.toHaveBeenCalled()
  })

  it('refuses a private address unless the Hub allows it', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps } = runDeps({
      resolveHost: async () => {
        throw new Error('Hostname resolves to a private address')
      }
    })
    await J.executeJourneyRun(id, deps)
    expect((await J.readJourneyRun(id))?.reason).toMatch(/SSRF_ALLOW_HOSTS/)
  })

  it('makes a failure after a promotion a breach for the rollback rule when on_fail is rollback', async () => {
    const j = await J.createJourney(staging(), input({ on_fail: 'rollback' }), USER)
    const [d] = await db('nivaro_hub_deploys').insert({
      app_id: appId,
      environment_id: env.staging,
      kind: 'promote',
      version: '0.3.226',
      status: 'success',
      plan: '{}',
      finished_at: new Date(clock - MIN)
    })
    const id = await J.queueJourneyRun({
      journey: j,
      sourceKey: `deploy:${d}:j${j.id}`,
      trigger: 'promote',
      deployId: Number(d),
      version: '0.3.226',
      dueAt: new Date(clock)
    })
    const { deps, notify } = runDeps({ isolate: fakeLaunch('Broken').isolate })
    await J.executeJourneyRun(id as number, deps)
    const verdict = await smoke.smokeVerdictForDeploy(Number(d))
    expect(verdict?.breach).toBe(true)
    expect(verdict?.reason).toMatch(/^browser journey failed: Step 4 of 4/)
    expect(notify).toHaveBeenCalledWith(
      appId,
      expect.objectContaining({
        urgent: true,
        message: expect.stringMatching(/NOT rolled back/)
      })
    )
  })
})

describe('fail closed, capacity and misses', () => {
  it('refuses to run where Chromium’s sandbox cannot start: nothing spawned, no key minted', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const isolate = Object.assign(vi.fn(), {
      refusal: { code: J.SANDBOX_UNAVAILABLE, message: J.SANDBOX_REFUSAL }
    })
    const { deps, link, notify } = runDeps({ isolate })
    await J.executeJourneyRun(id, deps)
    const run = await J.readJourneyRun(id)
    expect(run?.status).toBe('unverified')
    expect(run?.code).toBe('JOURNEY_SANDBOX_UNAVAILABLE')
    expect(run?.reason).toMatch(/HUB_JOURNEYS_UNSANDBOXED=on/)
    expect(isolate).not.toHaveBeenCalled()
    expect(link.calls).toEqual([])
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('keeps the app’s refusal code when the key cannot be bound', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps } = runDeps({
      link: {
        fetch: vi.fn(async () => ({
          ok: false,
          status: 409,
          body: { code: 'JOURNEY_KEY_UNBINDABLE' }
        }))
      }
    })
    await J.executeJourneyRun(id, deps)
    const run = await J.readJourneyRun(id)
    expect(run?.status).toBe('unverified')
    expect(run?.code).toBe('JOURNEY_KEY_UNBINDABLE')
  })

  it('sends a production journey to the browser as read-only unless writes are allowed', async () => {
    const prod = { id: env.production, app_id: appId }
    const ro = await J.createJourney(prod, input(), USER)
    const f = fakeLaunch()
    const { deps } = runDeps({ isolate: f.isolate })
    await J.executeJourneyRun(await J.queueManualJourneyRun(ro, USER, clock), deps)
    expect((f.isolate.jobs[0] as { read_only: boolean }).read_only).toBe(true)
    const staged = await J.createJourney(staging(), input(), USER)
    await J.executeJourneyRun(await J.queueManualJourneyRun(staged, USER, clock), deps)
    expect((f.isolate.jobs[1] as { read_only: boolean }).read_only).toBe(false)
  })

  it('refuses a schedule the Hub cannot keep', async () => {
    // 60 s every 5 minutes = 0.2 of a browser; the Hub gives schedules 1.0 in all.
    for (let i = 0; i < 5; i++)
      await J.createJourney(
        staging(),
        input({ name: `S${i}`, schedule_minutes: 5, max_seconds: 60 }),
        USER
      )
    await expect(
      J.createJourney(
        { id: env.development, app_id: appId },
        input({ schedule_minutes: 5, max_seconds: 60 }),
        USER
      )
    ).rejects.toMatchObject({ code: 'JOURNEY_SCHEDULE_FULL' })
    // After deploys only: no schedule, no load.
    await expect(
      J.createJourney({ id: env.development, app_id: appId }, input(), USER)
    ).resolves.toBeTruthy()
  })

  it('a scheduled run nobody took in time is missed, said once; others stay unverified', async () => {
    const j = await J.createJourney(staging(), input({ schedule_minutes: 15 }), USER)
    const notify = vi.fn(async () => 1)
    await J.queueScheduledRuns(clock, { notify })
    await J.queueManualJourneyRun(j, USER, clock)
    expect(await J.healJourneyRuns(clock + 11 * MIN, { notify })).toBe(2)
    const runs = await J.listJourneyRuns({ journeyIds: [j.id] })
    expect(runs.find((r) => r.trigger === 'schedule')).toMatchObject({
      status: 'missed',
      reason: J.MISSED_UNCLAIMED
    })
    expect(runs.find((r) => r.trigger === 'manual')?.status).toBe('unverified')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it('the tick runs due journeys two at a time, never more', async () => {
    const j1 = await J.createJourney(staging(), input({ name: 'A' }), USER)
    const j2 = await J.createJourney(staging(), input({ name: 'B' }), USER)
    const j3 = await J.createJourney(staging(), input({ name: 'C' }), USER)
    for (const j of [j1, j2, j3]) await J.queueManualJourneyRun(j, USER, clock)
    let live = 0
    let most = 0
    const isolate = vi.fn(async () => {
      live++
      most = Math.max(most, live)
      await new Promise((r) => setTimeout(r, 20))
      live--
      return { result: null, problem: 'x', killed: false }
    })
    const progress = vi.fn()
    const { deps } = runDeps({ isolate })
    expect(await J.runDueJourneyRuns(deps, 10, progress)).toBe(3)
    expect(most).toBe(2)
    expect(progress).toHaveBeenCalledTimes(3)
  })
})

describe('the run’s key and the isolated child', () => {
  it('mints a short key, hands it to the child only, stores the sandbox mode, and ends the key', async () => {
    const j = await J.createJourney(staging(), input({ max_seconds: 40 }), USER)
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const f = fakeLaunch()
    const { deps, link } = runDeps({ isolate: f.isolate })
    await J.executeJourneyRun(id, deps)
    expect(link.calls[0].body).toEqual({ ttl_seconds: 60 })
    expect((f.isolate.jobs[0] as { key: string }).key).toBe(KEY)
    expect(link.calls[1]).toEqual({
      url: 'https://staging.example.com/api/hub-link/verify/browser-key/end',
      body: { key: KEY }
    })
    expect((await J.readJourneyRun(id))?.sandbox).toBe('on')
  })

  it('ends the key when the child was stopped, failed to answer or threw', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    for (const isolate of [
      vi.fn(async () => ({
        result: null,
        problem: 'the browser did not finish within its time and was stopped',
        killed: true
      })),
      vi.fn(async () => ({
        result: null,
        problem: 'the journey runner gave no answer',
        killed: false
      })),
      vi.fn(async () => {
        throw new Error('boom')
      })
    ]) {
      const id = await J.queueManualJourneyRun(j, USER, clock)
      const { deps, link } = runDeps({ isolate })
      await J.executeJourneyRun(id, deps)
      expect(link.calls.map((c) => c.url.split('/').pop())).toEqual(['browser-key', 'end'])
      const run = await J.readJourneyRun(id)
      expect(run?.status).toBe('unverified')
      expect(run?.reason).toMatch(/^The journey could not run: /)
      await db('nivaro_hub_journey_runs').delete()
    }
  })

  it('a journey without a sign-in step never asks for a key', async () => {
    const j = await J.createJourney(
      staging(),
      input({
        steps: [
          { kind: 'goto', path: '/' },
          { kind: 'expect_text', text: 'Projects' }
        ]
      }),
      USER
    )
    const id = await J.queueManualJourneyRun(j, USER, clock)
    const { deps, link } = runDeps()
    await J.executeJourneyRun(id, deps)
    expect(link.calls).toEqual([])
  })
})

describe('scheduled failures', () => {
  const facts = { name: 'Open projects', key: 'staging', production: false, path: '/hub/smoke' }
  const run = (jid: number) => ({ journey_id: jid, app_id: appId, environment_id: env.staging })
  const failed = { status: 'failed' as const, reason: 'Step 2: “Projects” did not show' }

  it('alerts once per streak at alert_after, falls back to a notice without a rota, and recovers', async () => {
    const j = await J.createJourney(
      staging(),
      input({ schedule_minutes: 5, alert: 'page', alert_after: 2 }),
      USER
    )
    const notify = vi.fn(async () => 1)
    const page = vi.fn(async () => null)
    const closePages = vi.fn(async () => 0)
    const deps = { now: () => clock, notify, page, closePages }
    expect(await J.afterScheduled(run(j.id), failed, facts, deps)).toBe('counted')
    expect(
      await J.afterScheduled(run(j.id), { status: 'unverified', reason: 'x' }, facts, deps)
    ).toBe('none')
    expect(await J.afterScheduled(run(j.id), failed, facts, deps)).toBe('alerted')
    expect(page).toHaveBeenCalledWith(
      expect.objectContaining({ kind: `journey:${j.id}`, severity: 'sev3' })
    )
    expect(notify).toHaveBeenCalledWith(appId, expect.objectContaining({ urgent: true }))
    expect(await J.afterScheduled(run(j.id), failed, facts, deps)).toBe('counted')
    expect(notify).toHaveBeenCalledTimes(1)
    expect(await J.afterScheduled(run(j.id), { status: 'passed', reason: 'ok' }, facts, deps)).toBe(
      'recovered'
    )
    expect(closePages).toHaveBeenCalledWith(appId, env.staging, `journey:${j.id}`)
    expect((await J.readJourney(j.id))?.fail_streak).toBe(0)
  })

  it('opens one incident per journey and notes later streaks on it while it is open', async () => {
    const j = await J.createJourney(
      staging(),
      input({ schedule_minutes: 5, alert: 'incident', alert_after: 1 }),
      USER
    )
    const openIncident = vi.fn(async () => 77)
    const incidentNote = vi.fn(async () => undefined)
    const deps = {
      now: () => clock,
      notify: vi.fn(async () => 1),
      openIncident,
      incidentNote,
      incidentOpen: async () => true,
      closePages: async () => 0
    }
    expect(await J.afterScheduled(run(j.id), failed, facts, deps)).toBe('alerted')
    expect(openIncident).toHaveBeenCalledWith(
      expect.objectContaining({ app_id: appId, environment_id: env.staging, severity: 'sev3' })
    )
    expect((await J.readJourney(j.id))?.incident_id).toBe(77)
    await J.afterScheduled(run(j.id), { status: 'passed', reason: 'ok' }, facts, deps)
    expect(incidentNote).toHaveBeenCalledWith(77, expect.stringMatching(/passed again/))
    expect(await J.afterScheduled(run(j.id), failed, facts, deps)).toBe('alerted')
    expect(openIncident).toHaveBeenCalledTimes(1)
    expect(incidentNote).toHaveBeenLastCalledWith(
      77,
      expect.stringMatching(/failed 1 scheduled run/)
    )
  })
})

describe('trends and pruning', () => {
  it('summarises the last 7 days and prunes old runs with their pictures', async () => {
    const j = await J.createJourney(staging(), input(), USER)
    const base = {
      journey_id: j.id,
      app_id: appId,
      environment_id: env.staging,
      trigger_kind: 'schedule',
      due_at: new Date(clock)
    }
    await db('nivaro_hub_journey_runs').insert([
      {
        ...base,
        source_key: 'a',
        status: 'passed',
        ms: 4000,
        finished_at: new Date(clock - 2 * MIN)
      },
      { ...base, source_key: 'b', status: 'failed', ms: 9000, finished_at: new Date(clock - MIN) },
      { ...base, source_key: 'c', status: 'unverified', finished_at: new Date(clock - MIN) },
      {
        ...base,
        source_key: 'd',
        status: 'passed',
        ms: 6000,
        finished_at: new Date(clock - 3 * 86_400_000)
      },
      {
        ...base,
        source_key: 'old',
        status: 'failed',
        shots: JSON.stringify(['hub-journeys/1-abc/0.jpg']),
        finished_at: new Date(clock - 40 * 86_400_000),
        created_at: new Date(clock - 40 * 86_400_000)
      }
    ])
    const [t] = await J.journeyTrends([j.id], clock)
    expect(t).toMatchObject({
      passed_24h: 1,
      total_24h: 2,
      passed_7d: 2,
      total_7d: 3,
      median_ms: 4000,
      slowest_ms: 6000
    })
    expect(t.recent.map((r) => r.status)).toEqual(['passed', 'failed', 'unverified', 'passed'])
    const store = storage()
    expect(await J.pruneJourneyRuns(clock, store)).toBe(1)
    expect(store.delete).toHaveBeenCalledWith('hub-journeys/1-abc/0.jpg')
    expect(await db('nivaro_hub_journey_runs').where({ source_key: 'old' }).first()).toBeFalsy()
    expect(await J.deleteJourney(j.id, store)).toBe(true)
    expect(await db('nivaro_hub_journey_runs').where({ journey_id: j.id }).first()).toBeFalsy()
  })
})
