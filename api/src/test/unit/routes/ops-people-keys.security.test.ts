import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Per-key security tests (Task 18): core.teams.manage, core.people.set_ooo_others,
// core.sync_jobs.run, core.jobs.run_now, core.ops.view_health — a non-holder (or a person the key
// was taken from) is refused as before, a holder gets only the named ability, an administrator is
// unchanged. Real routes on in-memory SQLite. Who asks: x-user, x-admin ('1'), x-holds (keys).

const h = vi.hoisted(() => ({
  knex: null as unknown,
  access: {} as Record<string, { read?: boolean; update?: boolean; rowFilter?: unknown }>,
  ran: [] as string[],
  synced: [] as number[]
}))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const k = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.knex = k
  return { db: k }
})

const held = (req: Record<string, unknown>) =>
  String((req.headers as Record<string, string>)['x-holds'] ?? '').split(',')

vi.mock('../../../middleware/authenticate.js', () => {
  const who = (req: Record<string, unknown>) => {
    const hd = req.headers as Record<string, string>
    req.user = hd['x-user'] ? { id: hd['x-user'], role: hd['x-role'] ?? null } : undefined
    req.isAdmin = hd['x-admin'] === '1'
    req.authMethod = 'session'
  }
  const forbidden = () => Object.assign(new Error('Forbidden'), { statusCode: 403 })
  return {
    authenticate: vi.fn(async (req: Record<string, unknown>) => who(req)),
    requireAuth: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.user) throw Object.assign(new Error('Sign in'), { statusCode: 401 })
    }),
    requireAdmin: vi.fn(async (req: Record<string, unknown>) => {
      who(req)
      if (!req.isAdmin) throw forbidden()
    }),
    requireAdminOrPermission: (key: string) => async (req: Record<string, unknown>) => {
      who(req)
      if (req.isAdmin) return
      if (!held(req).includes(key)) throw forbidden()
    }
  }
})
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: async (_u: unknown, key: string, req?: Record<string, unknown>) =>
    !!req && (req.isAdmin === true || held(req).includes(key))
}))
vi.mock('../../../services/permissions.js', () => ({
  can: async (_u: unknown, action: string, c: string) =>
    action === 'read' ? !!h.access[c]?.read : !!h.access[c]?.update,
  getAllowedFields: async () => null
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: async (_u: unknown, c: string) => ({
    collection: c,
    bypass: false,
    permitted: !!h.access[c]?.read,
    rowFilter: h.access[c]?.rowFilter ?? null,
    scopes: [],
    strict: null
  }),
  visibleIds: async (_g: unknown, ids: string[]) => new Set(ids)
}))
vi.mock('../../../services/system-collections.js', () => ({
  isSystemCollection: (c: string) => /^(nivaro_|directus_)/i.test(c)
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/socket-access.js', () => ({ requestAccessRecheck: vi.fn() }))
// user-groups' other readers (overview pages), not exercised here.
vi.mock('../../../services/ai-link-labels.js', () => ({ linkLabelsAsUser: vi.fn() }))
vi.mock('../../../services/owner-filter-lint.js', () => ({ ownerFilterEntries: vi.fn() }))
vi.mock('../../../services/pipeline-engine.js', () => ({ resolveStateOwnersBatch: vi.fn() }))
vi.mock('../../../services/queues.js', () => ({ getLabels: vi.fn() }))
vi.mock('../../../services/sla-visibility.js', () => ({ visibleRecordIds: vi.fn() }))
vi.mock('../../../services/users.js', () => ({ listUsers: async () => ({ data: [] }) }))
vi.mock('../../../routes/sla.js', () => ({ computeStatusBatch: vi.fn() }))
vi.mock('../../../services/delegation.js', () => ({ buildDelegationOverview: vi.fn() }))
vi.mock('../../../services/task-delegation.js', () => ({ delegateOpenTasks: vi.fn() }))
vi.mock('../../../services/deployment-mode.js', () => ({ perAppJobs: () => false }))
vi.mock('../../../services/row-schedules.js', () => ({
  announceScheduleChange: vi.fn(),
  reconcile: vi.fn(),
  registerScheduleResync: vi.fn()
}))
vi.mock('../../../services/sync-engine.js', () => ({
  runSyncJob: vi.fn(async (id: number) => {
    h.synced.push(id)
  })
}))
vi.mock('../../../db/tenant-context.js', () => ({ getTenantId: () => null }))
vi.mock('../../../plugins/cron.js', () => ({
  JobBusyError: class extends Error {},
  previewCronRuns: () => []
}))
vi.mock('../../../services/app-job-settings.js', () => ({
  appPausedCrons: async () => new Set(),
  forgetAppJobSettings: vi.fn(),
  setAppJobPaused: vi.fn()
}))
vi.mock('../../../services/ops-monitors.js', () => ({ evaluateMonitor: vi.fn() }))

const { db } = await import('../../../db/index.js')
const { userGroupsRoutes } = await import('../../../routes/user-groups.js')
const { delegationRoutes } = await import('../../../routes/delegation.js')
const { syncJobsRoutes } = await import('../../../routes/sync-jobs.js')
const { cronRoutes } = await import('../../../routes/cron.js')
const { monitorRoutes } = await import('../../../routes/monitors.js')

const ADMIN_ROLE = 'aaaaaaaa-0000-4000-8000-000000000001'
const ROLE = 'cccccccc-0000-4000-8000-000000000002'
const ADMIN = '10000000-0000-4000-8000-000000000001'
const HOLDER = '20000000-0000-4000-8000-000000000002'
const OTHER = '30000000-0000-4000-8000-000000000003'
const BOSS = '40000000-0000-4000-8000-000000000004'

const asAdmin = { 'x-user': ADMIN, 'x-role': ADMIN_ROLE, 'x-admin': '1' }
const as = (key: string | null) => ({
  'x-user': HOLDER,
  'x-role': ROLE,
  ...(key ? { 'x-holds': key } : {})
})

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  app.decorate('cron', {
    list: () => [{ id: 'nightly', expression: '0 2 * * *', paused: false }],
    runNow: async (id: string) => {
      h.ran.push(id)
    },
    jobScope: () => 'app',
    getInstanceTimezone: () => null,
    pause: vi.fn(),
    resume: vi.fn()
  } as never)
  await app.register(userGroupsRoutes, { prefix: '/api/user-groups' })
  await app.register(delegationRoutes, { prefix: '/api' })
  await app.register(syncJobsRoutes, { prefix: '/api/sync-jobs' })
  await app.register(cronRoutes, { prefix: '/api/cron' })
  await app.register(monitorRoutes, { prefix: '/api/monitors' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await (h.knex as Knex).destroy()
})

beforeEach(async () => {
  h.access = { orders: { read: true, update: true } }
  h.ran = []
  h.synced = []
  for (const t of [
    'nivaro_user_group_members',
    'nivaro_user_groups',
    'nivaro_pipeline_owner_group_teams',
    'nivaro_task_categories',
    'nivaro_tasks',
    'nivaro_extension_settings',
    'nivaro_users',
    'nivaro_roles',
    'nivaro_sync_jobs',
    'nivaro_monitors',
    'nivaro_settings'
  ])
    await db.schema.dropTableIfExists(t)
  await db.schema.createTable('nivaro_user_groups', (t) => {
    t.increments('id')
    t.string('name')
    t.string('slug')
    t.text('description')
    t.string('created_by', 36)
    t.dateTime('created_at')
  })
  await db.schema.createTable('nivaro_user_group_members', (t) => {
    t.increments('id')
    t.integer('group_id')
    t.string('user', 36)
  })
  await db.schema.createTable('nivaro_pipeline_owner_group_teams', (t) => {
    t.increments('id')
    t.integer('team_id')
  })
  await db.schema.createTable('nivaro_task_categories', (t) => {
    t.increments('id')
    t.integer('team_id')
  })
  await db.schema.createTable('nivaro_tasks', (t) => {
    t.increments('id')
    t.integer('team_id')
  })
  await db.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id')
    t.string('key')
    t.text('value')
  })
  await db.schema.createTable('nivaro_roles', (t) => {
    t.string('id', 36).primary()
    t.boolean('admin_access')
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id', 36).primary()
    t.string('role', 36)
    t.string('status')
    t.uuid('delegate_id')
    t.dateTime('delegate_expires_at')
    t.boolean('is_out_of_office')
  })
  await db.schema.createTable('nivaro_sync_jobs', (t) => {
    t.increments('id')
    t.string('name')
    t.string('collection')
    t.string('direction')
    t.string('id_field')
    t.string('external_id_field')
    t.text('field_mapping')
    t.text('last_run_stats')
    t.boolean('is_active')
  })
  await db.schema.createTable('nivaro_settings', (t) => {
    t.increments('id')
    t.text('cron_overrides')
    t.text('paused_crons')
  })
  await db.schema.createTable('nivaro_monitors', (t) => {
    t.increments('id')
    t.string('name')
    t.string('type')
    t.text('config')
    t.text('state')
  })
  await db('nivaro_roles').insert([
    { id: ADMIN_ROLE, admin_access: true },
    { id: ROLE, admin_access: false }
  ])
  await db('nivaro_users').insert([
    { id: ADMIN, role: ADMIN_ROLE, status: 'active' },
    { id: HOLDER, role: ROLE, status: 'active' },
    { id: OTHER, role: ROLE, status: 'active' },
    { id: BOSS, role: ADMIN_ROLE, status: 'active' }
  ])
  // Team 1: plain. 2: owns a pipeline step. 3: a request type's team. 4: holds a task.
  // 5: named by a support assignment rule. 6: the holder is in it.
  await db('nivaro_user_groups').insert(
    [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: `T${id}`, slug: `t${id}` }))
  )
  await db('nivaro_pipeline_owner_group_teams').insert({ team_id: 2 })
  await db('nivaro_task_categories').insert({ team_id: 3 })
  await db('nivaro_tasks').insert({ team_id: 4 })
  await db('nivaro_extension_settings').insert({
    extension_id: 'nivaro-core',
    key: 'support_assign_rules',
    value: JSON.stringify({ rules: [{ then: { kind: 'team', team: 5 } }] })
  })
  await db('nivaro_user_group_members').insert({ group_id: 6, user: HOLDER })
  await db('nivaro_sync_jobs').insert([
    { id: 1, name: 'orders', collection: 'orders', direction: 'push', is_active: true },
    { id: 2, name: 'payroll', collection: 'payroll', direction: 'push', is_active: true }
  ])
  await db('nivaro_monitors').insert({
    id: 1,
    name: 'journey',
    type: 'journey',
    config: JSON.stringify({ token: 'nvk_secret', steps: [] })
  })
})

const call = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  payload?: unknown
) =>
  app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> })
  })

describe('core.teams.manage', () => {
  const KEY = 'core.teams.manage'

  it('a non-holder (or someone it was taken from) changes no team', async () => {
    expect((await call('POST', '/api/user-groups', as(null), { name: 'New' })).statusCode).toBe(403)
    expect(
      (await call('POST', '/api/user-groups/1/members', as(null), { user_ids: [OTHER] })).statusCode
    ).toBe(403)
  })

  it('a holder creates, renames and staffs a plain team', async () => {
    expect((await call('POST', '/api/user-groups', as(KEY), { name: 'New' })).statusCode).toBe(201)
    expect((await call('PATCH', '/api/user-groups/1', as(KEY), { name: 'One' })).statusCode).toBe(
      200
    )
    expect(
      (await call('POST', '/api/user-groups/1/members', as(KEY), { user_ids: [OTHER] })).statusCode
    ).toBe(200)
    expect((await call('DELETE', `/api/user-groups/1/members/${OTHER}`, as(KEY))).statusCode).toBe(
      200
    )
  })

  it('never a team that receives work: steps, request types, tasks, assignment rules', async () => {
    for (const id of [2, 3, 4, 5]) {
      const add = await call('POST', `/api/user-groups/${id}/members`, as(KEY), {
        user_ids: [OTHER]
      })
      expect(add.statusCode).toBe(403)
      expect(add.json().code).toBe('TEAM_RECEIVES_WORK')
      expect((await call('DELETE', `/api/user-groups/${id}`, as(KEY))).statusCode).toBe(403)
    }
    expect(await db('nivaro_user_group_members').where({ user: OTHER }).first()).toBeUndefined()
  })

  it('never their own membership, and never team scopes', async () => {
    expect(
      (await call('POST', '/api/user-groups/1/members', as(KEY), { user_ids: [HOLDER] })).statusCode
    ).toBe(403)
    expect((await call('DELETE', `/api/user-groups/6/members/${HOLDER}`, as(KEY))).statusCode).toBe(
      403
    )
    expect((await call('DELETE', '/api/user-groups/6', as(KEY))).statusCode).toBe(403)
    expect(
      (await call('PUT', '/api/user-groups/1/scopes', as(KEY), { scopes: {} })).statusCode
    ).toBe(403)
  })

  it('an administrator is unchanged', async () => {
    expect(
      (await call('POST', '/api/user-groups/2/members', asAdmin, { user_ids: [OTHER] })).statusCode
    ).toBe(200)
  })
})

describe('core.people.set_ooo_others', () => {
  const KEY = 'core.people.set_ooo_others'
  const set = (who: string, headers: Record<string, string>, body: object) =>
    call('POST', `/api/delegation/${who}/delegate`, headers, body)

  it('a non-holder sets nobody else’s delegate', async () => {
    expect((await set(OTHER, as(null), { is_out_of_office: true })).statusCode).toBe(403)
  })

  it('a holder sets a colleague’s out-of-office and delegate', async () => {
    const res = await set(OTHER, as(KEY), { delegate_id: ADMIN, is_out_of_office: true })
    expect(res.statusCode).toBe(200)
    expect(await db('nivaro_users').where({ id: OTHER }).first('delegate_id')).toMatchObject({
      delegate_id: ADMIN
    })
  })

  it('never an administrator’s, never their own, never naming themselves', async () => {
    expect((await set(BOSS, as(KEY), { is_out_of_office: true })).json().code).toBe('ADMIN_TARGET')
    expect((await set(HOLDER, as(KEY), { is_out_of_office: true })).json().code).toBe(
      'NOT_FOR_SELF'
    )
    expect((await set(OTHER, as(KEY), { delegate_id: HOLDER })).json().code).toBe('NOT_FOR_SELF')
    expect(await db('nivaro_users').where({ id: OTHER }).first('delegate_id')).toMatchObject({
      delegate_id: null
    })
  })

  it('an administrator is unchanged', async () => {
    expect((await set(BOSS, asAdmin, { is_out_of_office: true })).statusCode).toBe(200)
  })
})

describe('core.sync_jobs.run', () => {
  const KEY = 'core.sync_jobs.run'

  it('a non-holder sees and runs no sync job', async () => {
    expect((await call('GET', '/api/sync-jobs', as(null))).statusCode).toBe(403)
    expect((await call('POST', '/api/sync-jobs/1/run', as(null))).statusCode).toBe(403)
    expect(h.synced).toEqual([])
  })

  it('a holder lists and runs jobs of collections they read in full only', async () => {
    h.access.payroll = { read: true, update: true, rowFilter: { team: 1 } }
    const list = await call('GET', '/api/sync-jobs', as(KEY))
    expect(list.json().data.map((j: { id: number }) => j.id)).toEqual([1])
    expect((await call('POST', '/api/sync-jobs/1/run', as(KEY))).statusCode).toBe(202)
    expect((await call('POST', '/api/sync-jobs/2/run', as(KEY))).statusCode).toBe(404)
    expect(h.synced).toEqual([1])
  })

  it('a holder runs only a push that never writes back; pull, both ways and write-back are admin only', async () => {
    await db('nivaro_sync_jobs').insert([
      { id: 3, name: 'in', collection: 'orders', direction: 'pull', is_active: true },
      { id: 4, name: 'both', collection: 'orders', direction: 'bidirectional', is_active: true },
      {
        id: 5,
        name: 'push back',
        collection: 'orders',
        direction: 'push',
        id_field: 'partner_id',
        external_id_field: 'id',
        is_active: true
      },
      {
        id: 6,
        name: 'half',
        collection: 'orders',
        direction: 'push',
        id_field: 'x',
        is_active: true
      }
    ])
    // Even reading and changing the collection in full does not open them.
    h.access.orders = { read: true, update: true }
    for (const id of [3, 4, 5, 6]) {
      const res = await call('POST', `/api/sync-jobs/${id}/run`, as(KEY))
      expect(res.statusCode, String(id)).toBe(403)
      expect(res.json().code).toBe('SYNC_JOB_ADMIN_ONLY')
    }
    expect(h.synced).toEqual([])
    expect((await call('POST', '/api/sync-jobs/1/run', as(KEY))).statusCode).toBe(202)
    // An administrator is unchanged.
    for (const id of [3, 4, 5])
      expect((await call('POST', `/api/sync-jobs/${id}/run`, asAdmin)).statusCode).toBe(202)
    expect(h.synced).toEqual([1, 3, 4, 5])
  })

  it('creating, changing and removing stay administrators’', async () => {
    expect((await call('PATCH', '/api/sync-jobs/1', as(KEY), { name: 'x' })).statusCode).toBe(403)
    expect((await call('DELETE', '/api/sync-jobs/1', as(KEY))).statusCode).toBe(403)
    expect((await call('GET', '/api/sync-jobs', asAdmin)).json().data).toHaveLength(2)
  })
})

describe('core.jobs.run_now and core.ops.view_health', () => {
  it('a person with neither sees no job and runs none', async () => {
    expect((await call('GET', '/api/cron', as(null))).statusCode).toBe(403)
    expect((await call('POST', '/api/cron/nightly/run', as(null))).statusCode).toBe(403)
    expect((await call('GET', '/api/monitors', as(null))).statusCode).toBe(403)
    expect(h.ran).toEqual([])
  })

  it('run_now: the job list and Run now, nothing else', async () => {
    const KEY = 'core.jobs.run_now'
    expect((await call('GET', '/api/cron', as(KEY))).statusCode).toBe(200)
    expect((await call('POST', '/api/cron/nightly/run', as(KEY))).statusCode).toBe(200)
    expect(h.ran).toEqual(['nightly'])
    expect((await call('POST', '/api/cron/nightly/pause', as(KEY))).statusCode).toBe(403)
    expect((await call('GET', '/api/monitors', as(KEY))).statusCode).toBe(403)
  })

  it('view_health: reads jobs and monitors (journey token masked), changes and runs nothing', async () => {
    const KEY = 'core.ops.view_health'
    expect((await call('GET', '/api/cron', as(KEY))).statusCode).toBe(200)
    expect((await call('POST', '/api/cron/nightly/run', as(KEY))).statusCode).toBe(403)
    const monitors = await call('GET', '/api/monitors', as(KEY))
    expect(monitors.statusCode).toBe(200)
    expect(monitors.json().data[0].config.token).toBe('••••••')
    expect((await call('DELETE', '/api/monitors/1', as(KEY))).statusCode).toBe(403)
    expect((await call('POST', '/api/monitors/1/check', as(KEY))).statusCode).toBe(403)
    expect(h.ran).toEqual([])
  })

  it('an administrator is unchanged (and sees the monitor token)', async () => {
    expect((await call('POST', '/api/cron/nightly/pause', asAdmin)).statusCode).not.toBe(403)
    const monitors = await call('GET', '/api/monitors', asAdmin)
    expect(monitors.json().data[0].config.token).toBe('nvk_secret')
  })
})
