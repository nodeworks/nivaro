import { createHash } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub as code routes (routes/hub-code.ts) on a real SQLite with the Hub migrations, mounted
// beside the REAL Hub routes (routes/hub.ts and everything it registers). An apply's steps are
// made through those routes in-process as the confirming admin, so these tests prove the gates
// are the routes' own: a Hub-wide freeze refuses a placement and stops the run there. The Git
// repository is an in-memory fake (never GitLab).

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
// The sign-in is faked: x-user/x-admin headers, `Authorization: Bearer test:<id>[:admin]` (the
// only identity an in-process call forwards, like a session cookie), and named API keys (nvk_…)
// looked up in `keys` with their scopes, so the REAL Hub credential gate (installed below) judges
// the auto-apply key exactly as it judges any key.
const keys = vi.hoisted(
  () =>
    new Map<
      string,
      { user: string; admin: boolean; scopes: Array<{ collection: string; actions: string[] }> }
    >()
)
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = async (req: {
    headers: Record<string, string | undefined>
    user?: unknown
    isAdmin?: boolean
  }) => {
    const r = req as Record<string, unknown>
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    if (token.startsWith('nvk_')) {
      const k = keys.get(token)
      if (!k) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
      req.user = { id: k.user, status: 'active' }
      req.isAdmin = k.admin
      r.authMethod = 'api_key'
      r.apiKeyScopes = k.scopes
      return
    }
    const bearer = /^test:([^:]+)(:admin)?$/.exec(token)
    const id = req.headers['x-user'] ?? bearer?.[1]
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active', email: 'ada@example.com' }
    req.isAdmin = req.headers['x-admin'] === '1' || !!bearer?.[2]
    r.authMethod = 'session'
  }
  const admin = async (req: Parameters<typeof sign>[0]) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
    // Like the real requireAdmin: a key with named scopes stays out of administration (the Hub
    // gate lets a key with a Hub scope through).
    if ((req as Record<string, unknown>).apiKeyScopes)
      throw Object.assign(new Error('limited key'), {
        statusCode: 403,
        code: 'API_KEY_SCOPE_MISSING'
      })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
const audits = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }))
vi.mock('../../../services/activity.js', () => ({
  logActivity: vi.fn(async (row: Record<string, unknown>) => {
    audits.rows.push(row)
    return null
  })
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const MIGRATIONS = [
  await import('../../../db/migrations/542_hub_tables.js'),
  await import('../../../db/migrations/543_hub_promotions.js'),
  await import('../../../db/migrations/544_hub_databases.js'),
  await import('../../../db/migrations/545_hub_creations.js'),
  await import('../../../db/migrations/546_hub_stack_settings.js'),
  await import('../../../db/migrations/552_hub_shared_deployments.js'),
  await import('../../../db/migrations/553_hub_moves.js'),
  await import('../../../db/migrations/565_hub_release_ops.js'),
  await import('../../../db/migrations/566_hub_fleet.js'),
  await import('../../../db/migrations/570_hub_people_owner_policy.js'),
  await import('../../../db/migrations/573_hub_change_ops.js'),
  await import('../../../db/migrations/574_hub_verify.js'),
  await import('../../../db/migrations/576_hub_incidents.js'),
  await import('../../../db/migrations/580_hub_placement.js'),
  await import('../../../db/migrations/582_hub_providers.js'),
  await import('../../../db/migrations/584_hub_provider_bindings.js'),
  await import('../../../db/migrations/585_hub_cost_live.js'),
  await import('../../../db/migrations/588_hub_extra_hostnames.js'),
  await import('../../../db/migrations/592_hub_cost_watch.js'),
  await import('../../../db/migrations/594_hub_runbooks.js'),
  await import('../../../db/migrations/598_hub_code.js')
]
const { hubRoutes } = await import('../../../routes/hub.js')
const { hubCodeRoutes } = await import('../../../routes/hub-code.js')
const { memoryCodeLock } = await import('../../../services/hub/code/lock.js')
const { installHubCredentialGate } = await import('../../../services/hub/api/gate.js')
type CodeGit = import('../../../services/hub/code/git.js').CodeGit

const ADMIN = 'aaaaaaaa-0000-4000-8000-000000000001'
// A bearer (not x-user): the default in-process caller forwards it, as it forwards a cookie.
const asAdmin = { authorization: `Bearer test:${ADMIN}:admin` }
const KEY_OWNER = 'dddddddd-0000-4000-8000-000000000004'
const WRITE_KEY = `nvk_${'k'.repeat(32)}`
const READ_KEY = `nvk_${'r'.repeat(32)}`
const asPerson = { 'x-user': 'cccccccc-0000-4000-8000-000000000003' }
const saved = { HUB: process.env.HUB, KEY: process.env.ENCRYPTION_KEY }

// ─── An in-memory repository ─────────────────────────────────────────────────

const repo = {
  branches: new Map<string, string>(),
  commits: new Map<string, Map<string, string>>(),
  mrs: [] as Array<{ iid: number; source: string; target: string; title: string }>,
  comments: [] as Array<{ iid: number; body: string }>,
  n: 0
}
function newSha(): string {
  repo.n++
  return createHash('sha1').update(`c${repo.n}`).digest('hex')
}
const fakeGit: CodeGit = {
  where: () => ({ base: 'https://gitlab.test', project: 'ops/hub-setup' }),
  async head(branch) {
    return repo.branches.get(branch) ?? ''
  },
  async files(folder, ref) {
    const sha = repo.branches.get(ref) ?? ref
    const all = repo.commits.get(sha) ?? new Map()
    const out = new Map<string, string>()
    for (const [p, t] of all) if (p.startsWith(`${folder}/`)) out.set(p.slice(folder.length + 1), t)
    return out
  },
  async commit(o) {
    const from =
      repo.branches.get(o.branch) ?? (o.startBranch ? repo.branches.get(o.startBranch) : '')
    const next = new Map(repo.commits.get(from ?? '') ?? new Map())
    for (const a of o.actions) {
      if (a.action === 'delete') next.delete(a.path)
      else next.set(a.path, a.content ?? '')
    }
    const sha = newSha()
    repo.commits.set(sha, next)
    repo.branches.set(o.branch, sha)
    return sha
  },
  async openMergeRequest(o) {
    const iid = repo.mrs.length + 1
    repo.mrs.push({ iid, ...o })
    return { iid, web_url: `https://gitlab.test/ops/hub-setup/-/merge_requests/${iid}` }
  },
  async comment(iid, body) {
    repo.comments.push({ iid, body })
  },
  async mergeRequest(iid) {
    const mr = repo.mrs.find((m) => m.iid === iid)
    return mr
      ? {
          iid,
          state: 'opened',
          target_branch: mr.target,
          sha: repo.branches.get(mr.source) ?? '',
          web_url: null
        }
      : null
  }
}
/** Edit main the way a merged merge request does: one commit with the file changed. */
async function pushMain(path: string, edit: (text: string) => string): Promise<string> {
  const files = repo.commits.get(repo.branches.get('main') ?? '') ?? new Map()
  const text = files.get(`hub/${path}`) ?? ''
  return fakeGit.commit({
    branch: 'main',
    message: 'edit',
    actions: [{ action: text ? 'update' : 'create', path: `hub/${path}`, content: edit(text) }]
  })
}

let app: FastifyInstance
let appId = 0
const notices: Array<{ ids: unknown; subject: string }> = []
const pollRef: { run?: () => Promise<void> } = {}
const fakeRedis = new Map<string, number>()

function inject(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = asAdmin
) {
  return app.inject({ method, url: `/api/hub${url}`, payload: payload as never, headers })
}

beforeAll(async () => {
  process.env.HUB = 'on'
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  for (const m of MIGRATIONS) await m.up(db)
  await db.schema.createTable('nivaro_roles', (t) => {
    t.string('id').primary()
    t.boolean('admin_access')
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id').primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
    t.string('status')
    t.string('role')
    t.string('account_kind')
  })
  await db.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id')
    t.string('key')
    t.text('value')
    t.dateTime('updated_at')
    t.string('updated_by')
  })
  await db('nivaro_users').insert([
    { id: ADMIN, email: 'ada@example.com', status: 'active' },
    { id: KEY_OWNER, email: 'ops-bot@example.com', status: 'active' }
  ])
  keys.set(WRITE_KEY, {
    user: KEY_OWNER,
    admin: true,
    scopes: [{ collection: '$hub', actions: ['read', 'write'] }]
  })
  keys.set(READ_KEY, {
    user: KEY_OWNER,
    admin: true,
    scopes: [{ collection: '$hub', actions: ['read'] }]
  })
  const [a] = await db('nivaro_hub_apps').insert({ key: 'acme', name: 'Acme' }).returning('id')
  appId = Number(typeof a === 'object' ? (a as { id: number }).id : a)
  await db('nivaro_hub_environments').insert({
    app_id: appId,
    key: 'prod',
    position: 0,
    base_url: 'https://acme.example.com'
  })
  await db('nivaro_hub_drivers').insert({ kind: 'docker', name: 'dock-1', config: '{}' })
  await db('nivaro_hub_connections').insert({
    provider: 'gitlab',
    name: 'Company GitLab',
    config: '{}',
    status: 'ok'
  })
  app = Fastify()
  ;(app as unknown as { redis: unknown }).redis = {
    incr: async (k: string) => {
      const n = (fakeRedis.get(k) ?? 0) + 1
      fakeRedis.set(k, n)
      return n
    },
    expire: async () => 1
  }
  // The real credential gate, before any Hub route registers (as routes/index.ts does).
  installHubCredentialGate(app)
  await app.register(hubRoutes, { prefix: '/api/hub' })
  await app.register(
    async (f) =>
      hubCodeRoutes(f, {
        // The REAL callers: the person's in-process calls (injectFetch, their credential
        // forwarded) and the auto-apply key's (app.inject with the key, through the gate).
        git: async () => fakeGit,
        awaitRuns: true,
        pollRef,
        lock: memoryCodeLock,
        notify: (async (ids: unknown, n: { subject: string }) => {
          notices.push({ ids, subject: n.subject })
          return 1
        }) as never
      }),
    { prefix: '/api/hub' }
  )
  await app.ready()
})

afterAll(async () => {
  await app.close()
  process.env.HUB = saved.HUB
  process.env.ENCRYPTION_KEY = saved.KEY
  await db.destroy()
})

beforeEach(() => {
  audits.rows = []
  notices.length = 0
  fakeRedis.clear()
})

let secret = ''

describe('settings and webhook secret', () => {
  it('is admin-only', async () => {
    expect((await inject('GET', '/code/settings', undefined, asPerson)).statusCode).toBe(403)
  })

  it('saves where the repository is, and refuses a source that is not GitLab', async () => {
    const bad = await inject('PUT', '/code/settings', {
      source: 'connection',
      source_id: 999,
      project: 'ops/hub-setup'
    })
    expect(bad.json().code).toBe('BAD_SOURCE')
    const res = await inject('PUT', '/code/settings', {
      source: 'connection',
      source_id: 1,
      project: 'ops/hub-setup',
      branch: 'main',
      folder: 'hub'
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data.settings).toMatchObject({
      configured: true,
      branch: 'main',
      folder: 'hub'
    })
    expect(audits.rows.map((r) => r.action)).toContain('hub-code-settings')
  })

  it('shows a webhook secret once and keeps only its hash', async () => {
    const res = await inject('POST', '/code/webhook-secret')
    secret = res.json().data.secret
    expect(secret).toMatch(/^nvhc_/)
    const stored = JSON.stringify(await db('nivaro_extension_settings').select('value'))
    expect(stored).not.toContain(secret)
    expect((await inject('GET', '/code/settings')).json().data.settings.webhook_secret).toBe('set')
  })

  it('refuses auto-apply without kinds and a key, and never answers the key back', async () => {
    const half = await inject('PUT', '/code/settings', { auto_apply: true })
    expect(half.json().code).toBe('AUTO_APPLY_INCOMPLETE')
    const unsafe = await inject('PUT', '/code/settings', { auto_apply_kinds: ['environment'] })
    expect(unsafe.json().code).toBe('BAD_KINDS')
  })
})

describe('export to Git', () => {
  it('commits the first export straight to an empty repository', async () => {
    const res = await inject('POST', '/code/export')
    expect(res.statusCode).toBe(200)
    expect(res.json().data.mr).toBeNull()
    const main = repo.commits.get(repo.branches.get('main') as string) as Map<string, string>
    expect([...main.keys()]).toEqual(
      expect.arrayContaining(['hub/apps/acme.yaml', 'hub/README.md'])
    )
    expect(audits.rows.find((r) => r.action === 'hub-code-export')?.comment).toContain('"sha"')
  })

  it('makes no commit when the repository already matches', async () => {
    const res = await inject('POST', '/code/export')
    expect(res.json().data.changed).toBe(0)
    expect(res.json().data.run.status).toBe('unchanged')
  })

  it('opens a merge request when the Hub moved on', async () => {
    await db('nivaro_hub_apps').where({ id: appId }).update({ name: 'Acme Corp' })
    const res = await inject('POST', '/code/export')
    expect(res.json().data.mr.iid).toBe(1)
    expect(repo.mrs[0]).toMatchObject({ target: 'main' })
    expect(repo.mrs[0].source).toMatch(/^hub\/export-/)
    // Bring main level (as a merge would).
    repo.branches.set('main', repo.branches.get(repo.mrs[0].source) as string)
  })
})

describe('plan, confirm, apply', () => {
  it('plans main, refuses a wrong confirm, then applies through the real routes', async () => {
    await pushMain('apps/acme.yaml', (t) =>
      t.replace(
        'version: 1\n',
        'version: 1\ndeploy_windows:\n  Weekdays:\n    ranges:\n      - days: [1, 2, 3, 4, 5]\n        from: "09:00"\n        to: "16:00"\n    time_zone: UTC\n'
      )
    )
    const planned = await inject('POST', '/code/plan', {})
    const run = planned.json().data.run
    expect(run.status).toBe('planned')
    expect(run.plan.counts.create).toBe(1)
    const wrong = await inject('POST', `/code/runs/${run.id}/start`, {
      confirm: 'nope',
      plan_hash: run.plan_hash
    })
    expect(wrong.json().code).toBe('CONFIRM_REQUIRED')
    const started = await inject('POST', `/code/runs/${run.id}/start`, {
      confirm: run.source_sha.slice(0, 7),
      plan_hash: run.plan_hash
    })
    expect(started.statusCode).toBe(202)
    const done = (await inject('GET', `/code/runs/${run.id}`)).json().data
    expect(done.status).toBe('applied')
    expect(done.steps[0]).toMatchObject({ method: 'POST', path: '/deploy-windows', ok: true })
    const row = await db('nivaro_hub_deploy_windows').where({ name: 'Weekdays' }).first()
    expect(row.app_id).toBe(appId)
    // The route's own audit row + the apply's, with the commit.
    const actions = audits.rows.map((r) => r.action)
    expect(actions).toEqual(
      expect.arrayContaining([
        'hub-code-apply-start',
        'hub-deploy-window-create',
        'hub-code-apply-end'
      ])
    )
    expect(String(audits.rows.find((r) => r.action === 'hub-code-apply-end')?.comment)).toContain(
      run.source_sha
    )
    // Applying again changes nothing.
    const again = (await inject('POST', '/code/plan', {})).json().data.run
    expect(again.status).toBe('unchanged')
  })

  it('refuses a stale plan when the Hub changed since', async () => {
    await pushMain('regions.yaml', () => 'version: 1\nregions:\n  east:\n    name: East\n')
    const run = (await inject('POST', '/code/plan', {})).json().data.run
    await db('nivaro_hub_regions').insert({ key: 'east', name: 'East (made by hand)' })
    const res = await inject('POST', `/code/runs/${run.id}/start`, {
      confirm: run.source_sha.slice(0, 7),
      plan_hash: run.plan_hash
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('STALE_PLAN')
    expect((await inject('GET', `/code/runs/${run.id}`)).json().data.status).toBe('stale')
  })

  it('stops at the route’s own freeze refusal (placement during a Hub-wide freeze)', async () => {
    await db('nivaro_hub_freezes').insert({
      app_id: null,
      name: 'Now',
      recurrence: 'none',
      starts_at: new Date(Date.now() - 3_600_000),
      ends_at: new Date(Date.now() + 3_600_000)
    })
    // The freeze is setup too: keep it in the repo so the plan has only the placement to do.
    const exportNow = (await inject('GET', '/code/files')).json().data.files as Array<{
      path: string
      content: string
    }>
    await pushMain(
      'freezes.yaml',
      () => exportNow.find((f) => f.path === 'freezes.yaml')?.content ?? ''
    )
    await pushMain(
      'regions.yaml',
      () => exportNow.find((f) => f.path === 'regions.yaml')?.content ?? ''
    )
    await pushMain('apps/acme.yaml', (t) =>
      t.replace('placement: null', 'placement:\n      host: dock-1\n      stack: acme-prod')
    )
    const run = (await inject('POST', '/code/plan', {})).json().data.run
    expect(run.plan.refusals).toEqual([])
    expect(run.plan.ops.filter((o: { action: string }) => o.action === 'update')).toHaveLength(1)
    await inject('POST', `/code/runs/${run.id}/start`, {
      confirm: run.source_sha.slice(0, 7),
      plan_hash: run.plan_hash
    })
    const done = (await inject('GET', `/code/runs/${run.id}`)).json().data
    expect(done.status).toBe('failed')
    expect(done.error_code).toMatch(/FROZEN/)
    expect(done.steps.at(-1)).toMatchObject({ ok: false, status: 409 })
    const env = await db('nivaro_hub_environments').where({ key: 'prod' }).first()
    expect(env.placement_id).toBeNull()
    expect(String(audits.rows.find((r) => r.action === 'hub-code-apply-end')?.comment)).toMatch(
      /FROZEN/
    )
    await db('nivaro_hub_freezes').where({ name: 'Now' }).delete()
    await pushMain('freezes.yaml', () => 'version: 1\nfreezes: {}\n')
  })
})

describe('drift', () => {
  it('shows what differs between the branch and the live Hub', async () => {
    await db('nivaro_hub_apps').where({ id: appId }).update({ name: 'Renamed in the Hub' })
    const res = await inject('POST', '/code/drift/plan')
    const plan = res.json().data.plan
    expect(plan.ops.find((o: { kind: string }) => o.kind === 'app')?.changes[0]).toMatchObject({
      field: 'name',
      before: 'Renamed in the Hub'
    })
    const state = (await inject('GET', '/code/status')).json().data.state
    expect(state.drift.counts.different).toBeGreaterThanOrEqual(1)
  })
})

describe('webhook', () => {
  const hook = (headers: Record<string, string>, payload: unknown) =>
    app.inject({ method: 'POST', url: '/api/hub/code/webhook', headers, payload: payload as never })

  it('answers 401 to a wrong token and 429 once the failure budget is spent', async () => {
    expect((await hook({ 'x-gitlab-token': 'wrong' }, {})).statusCode).toBe(401)
    for (let i = 0; i < 20; i++) await hook({ 'x-gitlab-token': 'wrong' }, {})
    expect((await hook({ 'x-gitlab-token': 'wrong' }, {})).statusCode).toBe(429)
  })

  it('posts the plan on a merge request into the branch, once per head commit', async () => {
    const sha = await fakeGit.commit({
      branch: 'feature',
      startBranch: 'main',
      message: 'x',
      actions: [
        {
          action: 'update',
          path: 'hub/regions.yaml',
          content: 'version: 1\nregions:\n  east:\n    name: East Coast\n'
        }
      ]
    })
    repo.mrs.push({ iid: 7, source: 'feature', target: 'main', title: 't' })
    const body = {
      object_kind: 'merge_request',
      object_attributes: {
        iid: 7,
        action: 'open',
        state: 'opened',
        target_branch: 'main',
        last_commit: { id: sha }
      }
    }
    const res = await hook({ 'x-gitlab-token': secret, 'x-gitlab-event-uuid': 'u-1' }, body)
    expect(res.statusCode).toBe(200)
    const note = repo.comments.find((c) => c.iid === 7)
    expect(note?.body).toContain('Nivaro Hub plan')
    expect(note?.body).toContain('East Coast')
    const dup = await hook({ 'x-gitlab-token': secret, 'x-gitlab-event-uuid': 'u-1' }, body)
    expect(dup.json().duplicate).toBe(true)
    expect(repo.comments.filter((c) => c.iid === 7)).toHaveLength(1)
  })

  it('records a pending apply on a push to the branch and tells the admins', async () => {
    const sha = await pushMain(
      'regions.yaml',
      () => 'version: 1\nregions:\n  east:\n    name: East Two\n'
    )
    const res = await hook(
      { 'x-gitlab-token': secret, 'x-gitlab-event-uuid': 'u-2' },
      { object_kind: 'push', ref: 'refs/heads/main', after: sha }
    )
    expect(res.statusCode).toBe(200)
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    expect(run.status).toBe('planned')
    expect(run.trigger_kind).toBe('webhook')
    expect(notices[0]?.subject).toContain('waiting to be applied')
  })

  it('auto-applies a merge of allowed safe kinds with the auto-apply key', async () => {
    const save = await inject('PUT', '/code/settings', {
      auto_apply: true,
      auto_apply_kinds: ['region', 'freeze'],
      auto_apply_key: `nvk_${'k'.repeat(32)}`
    })
    expect(save.statusCode).toBe(200)
    expect(JSON.stringify(save.json())).not.toContain('kkkkkkkk')
    // Bring the app's file level with the Hub first (earlier tests left it different), so the
    // merge below only touches a region.
    const live = (await inject('GET', '/code/files')).json().data.files as Array<{
      path: string
      content: string
    }>
    await pushMain(
      'apps/acme.yaml',
      () => live.find((f) => f.path === 'apps/acme.yaml')?.content ?? ''
    )
    const sha = await pushMain(
      'regions.yaml',
      () => 'version: 1\nregions:\n  east:\n    name: East Three\n'
    )
    await hook(
      { 'x-gitlab-token': secret, 'x-gitlab-event-uuid': 'u-3' },
      { object_kind: 'push', ref: 'refs/heads/main', after: sha }
    )
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    expect(run.status).toBe('applied')
    expect(run.acted_as).toContain('auto-apply key')
    // The region route itself wrote it, as the key's owner (the gate let the key through).
    expect(
      audits.rows.some(
        (r) =>
          r.collection === 'nivaro_hub_regions' && r.action === 'update' && r.user === KEY_OWNER
      )
    ).toBe(true)
    expect((await db('nivaro_hub_regions').where({ key: 'east' }).first()).name).toBe('East Three')
  })

  it('never auto-applies a merge that touches a kind it was not given', async () => {
    const sha = await pushMain('apps/acme.yaml', (t) =>
      t.replace(/name: .*\n/, 'name: Acme Again\n')
    )
    await hook(
      { 'x-gitlab-token': secret, 'x-gitlab-event-uuid': 'u-4' },
      { object_kind: 'push', ref: 'refs/heads/main', after: sha }
    )
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    expect(run.status).toBe('planned')
  })
})

describe('auto-apply only tightens, and the webhook never trusts its payload', () => {
  const hook = (uuid: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/hub/code/webhook',
      headers: { 'x-gitlab-token': secret, 'x-gitlab-event-uuid': uuid },
      payload: payload as never
    })
  const level = async () => {
    const live = (await inject('GET', '/code/files')).json().data.files as Array<{
      path: string
      content: string
    }>
    for (const f of live) if (f.path !== 'README.md') await pushMain(f.path, () => f.content)
  }
  const day = 86_400_000
  const at = (days: number) => new Date(Date.now() + days * day).toISOString()
  let appText = ''
  const withFreeze = (starts: string, ends: string) =>
    `${appText.replace(/\n$/, '')}\nfreezes:\n  Quarter end:\n    recurrence: none\n    starts_at: ${starts}\n    ends_at: ${ends}\n`

  it('refuses gates as auto-apply kinds: runbooks, checklist items, deploy windows', async () => {
    for (const k of ['runbook', 'checklist_item', 'deploy_window', 'app'])
      expect((await inject('PUT', '/code/settings', { auto_apply_kinds: [k] })).json().code).toBe(
        'BAD_KINDS'
      )
  })

  it('auto-applies a new freeze (it tightens) but waits for a person when one is shortened', async () => {
    await level()
    appText = (repo.commits.get(repo.branches.get('main') as string) as Map<string, string>).get(
      'hub/apps/acme.yaml'
    ) as string
    const made = await pushMain('apps/acme.yaml', () => withFreeze(at(1), at(5)))
    await hook('t-1', { object_kind: 'push', ref: 'refs/heads/main', after: made })
    expect((await db('nivaro_hub_code_runs').where({ source_sha: made }).first()).status).toBe(
      'applied'
    )
    expect(await db('nivaro_hub_freezes').where({ name: 'Quarter end' }).first()).toBeTruthy()

    const shorter = await pushMain('apps/acme.yaml', () => withFreeze(at(2), at(5)))
    await hook('t-2', { object_kind: 'push', ref: 'refs/heads/main', after: shorter })
    const run = await db('nivaro_hub_code_runs').where({ source_sha: shorter }).first()
    expect(run.status).toBe('planned')
    const op = JSON.parse(run.plan).ops.find((o: { kind: string }) => o.kind === 'freeze')
    expect(op.safe).toBe(false)
    expect(op.confirm_why).toContain('less time')
    expect(notices.some((n) => n.subject.includes('waiting to be applied'))).toBe(true)
  })

  it('plans the branch head GitLab answers, never a forged push sha', async () => {
    const real = await pushMain(
      'regions.yaml',
      () => 'version: 1\nregions:\n  east:\n    name: East Four\n'
    )
    const forged = 'f'.repeat(40)
    await hook('t-3', { object_kind: 'push', ref: 'refs/heads/main', after: forged })
    expect(await db('nivaro_hub_code_runs').where({ source_sha: forged }).first()).toBeUndefined()
    expect(await db('nivaro_hub_code_runs').where({ source_sha: real }).first()).toBeTruthy()
  })

  it('comments the plan of the merge request’s own head, never a forged one', async () => {
    const real = await fakeGit.commit({
      branch: 'feature-2',
      startBranch: 'main',
      message: 'x',
      actions: [
        {
          action: 'update',
          path: 'hub/regions.yaml',
          content: 'version: 1\nregions:\n  east:\n    name: East Five\n'
        }
      ]
    })
    repo.mrs.push({ iid: 9, source: 'feature-2', target: 'main', title: 't' })
    const forged = 'e'.repeat(40)
    await hook('t-4', {
      object_kind: 'merge_request',
      object_attributes: {
        iid: 9,
        action: 'update',
        state: 'opened',
        target_branch: 'main',
        last_commit: { id: forged }
      }
    })
    const note = repo.comments.find((c) => c.iid === 9)
    expect(note?.body).toContain(real.slice(0, 7))
    expect(note?.body).not.toContain(forged.slice(0, 7))
    // A merge request into another branch (as GitLab says) is not planned, whatever the payload.
    repo.mrs.push({ iid: 10, source: 'feature-2', target: 'release', title: 't' })
    await hook('t-5', {
      object_kind: 'merge_request',
      object_attributes: {
        iid: 10,
        action: 'open',
        state: 'opened',
        target_branch: 'main',
        last_commit: { id: real }
      }
    })
    expect(repo.comments.some((c) => c.iid === 10)).toBe(false)
  })
})

describe('review fixes: real identities, re-creation, hostile files', () => {
  const hook = (uuid: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/hub/code/webhook',
      headers: { 'x-gitlab-token': secret, 'x-gitlab-event-uuid': uuid },
      payload: payload as never
    })
  const mainFile = (path: string) =>
    (repo.commits.get(repo.branches.get('main') as string) as Map<string, string>).get(
      `hub/${path}`
    )
  const bomb = () => {
    const lines = ['version: 1', 'x0: &a0 [lol, lol]']
    for (let i = 1; i <= 40; i++) lines.push(`x${i}: &a${i} [*a${i - 1}, *a${i - 1}]`)
    lines.push('regions:', '  east:', '    name: East', '    note: *a40')
    return lines.join('\n')
  }

  it('proves the auto-apply key through the real gate: a hub:read key is refused', async () => {
    const res = await inject('PUT', '/code/settings', { auto_apply_key: READ_KEY })
    expect(res.json().code).toBe('KEY_REFUSED')
    expect(res.json().error).toContain('hub:write')
    expect((await inject('PUT', '/code/settings', { auto_apply_key: WRITE_KEY })).statusCode).toBe(
      200
    )
  })

  it('never re-creates on its own a freeze an admin removed in the Hub', async () => {
    await db('nivaro_hub_freezes').where({ name: 'Quarter end' }).delete()
    const sha = await pushMain(
      'regions.yaml',
      () => 'version: 1\nregions:\n  east:\n    name: East Six\n'
    )
    await hook('r-1', { object_kind: 'push', ref: 'refs/heads/main', after: sha })
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    expect(run.status).toBe('planned')
    const op = JSON.parse(run.plan).ops.find((o: { kind: string }) => o.kind === 'freeze')
    expect(op.action).toBe('create')
    expect(op.safe).toBe(false)
    expect(op.confirm_why).toContain('removed it in the Hub')
    expect(await db('nivaro_hub_freezes').where({ name: 'Quarter end' }).first()).toBeUndefined()
  })

  it('a billion-laughs file on a merge request is refused in the comment, never a crash', async () => {
    await fakeGit.commit({
      branch: 'laughs',
      startBranch: 'main',
      message: 'x',
      actions: [{ action: 'update', path: 'hub/regions.yaml', content: bomb() }]
    })
    repo.mrs.push({ iid: 21, source: 'laughs', target: 'main', title: 't' })
    const res = await hook('r-2', {
      object_kind: 'merge_request',
      object_attributes: { iid: 21, action: 'open', state: 'opened', target_branch: 'main' }
    })
    expect(res.statusCode).toBe(200)
    const note = repo.comments.find((c) => c.iid === 21)?.body ?? ''
    expect(note).toContain('anchors and aliases')
  })

  it('a billion-laughs file on the branch is refused by the poll, never a crash', async () => {
    const sha = await pushMain('regions.yaml', () => bomb())
    expect(mainFile('regions.yaml')).toContain('&a40')
    await pollRef.run?.()
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    expect(run.trigger_kind).toBe('poll')
    const refusals = JSON.parse(run.plan).refusals as Array<{ code: string; message: string }>
    expect(refusals[0]).toMatchObject({ code: 'BAD_YAML' })
    // Polled again (same head): drift only, still no crash.
    await pollRef.run?.()
  })

  it('applies a person’s confirm through the real in-process caller with their credential', async () => {
    const sha = await pushMain(
      'regions.yaml',
      () => 'version: 1\nregions:\n  east:\n    name: East Seven\n    cost_percent: 120\n'
    )
    await hook('r-3', { object_kind: 'push', ref: 'refs/heads/main', after: sha })
    const run = await db('nivaro_hub_code_runs').where({ source_sha: sha }).first()
    // A cost change never auto-applies, even with region in the auto-apply kinds.
    expect(run.status).toBe('planned')
    const res = await inject('POST', `/code/runs/${run.id}/start`, {
      confirm: sha.slice(0, 7),
      plan_hash: run.plan_hash
    })
    expect(res.statusCode).toBe(202)
    const done = (await inject('GET', `/code/runs/${run.id}`)).json().data
    expect(done.status).toBe('applied')
    expect((await db('nivaro_hub_regions').where({ key: 'east' }).first()).cost_percent).toBe(120)
    // The route wrote it as the admin who confirmed (their bearer was forwarded).
    expect(
      audits.rows.some(
        (r) => r.collection === 'nivaro_hub_regions' && r.action === 'update' && r.user === ADMIN
      )
    ).toBe(true)
  })
})
