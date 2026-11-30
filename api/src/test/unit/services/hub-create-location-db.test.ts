import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Spec 5.10: database choices for an app created on an AWS deploy location — A the app's own RDS
// instance (made by the providers step, which then runs BEFORE the database step; linked as a
// database server once the engine sees it available; the database created on it), B the
// location's shared RDS, C a Postgres service in the stack on the box (agent 0.2.6), and a server
// elsewhere (allowed, with the DB_MAY_NOT_REACH warning). The planner is pure; the runs use real
// SQLite rows, a fake provisioner, a fake carried change and a fake engine observe.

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
  return { db }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: async () => 1 }))

const fake = { databases: new Set<string>(), logins: new Map<string, string>() }
vi.mock('../../../services/hub/db/provisioner.js', async (orig) => {
  const real = (await orig()) as typeof import('../../../services/hub/db/provisioner.js')
  const prov = {
    engine: 'pg',
    async probe() {
      return { ok: true, version: '16.0', can_create: true, missing: [], text: 'ok' }
    },
    async databaseExists(_a: unknown, name: string) {
      return fake.databases.has(name)
    },
    async loginExists(_a: unknown, login: string) {
      return fake.logins.has(login)
    },
    async ensureLogin(_a: unknown, login: string, password: string) {
      fake.logins.set(login, password)
      return 'created'
    },
    async ensureDatabase(_a: unknown, name: string) {
      fake.databases.add(name)
      return 'created'
    },
    async ensureOwner() {},
    async drop() {},
    async checkApp() {
      return {
        state: 'empty',
        ok: true,
        version: '16.0',
        migrations: null,
        last_migration: null,
        text: 'Checked: empty',
        at: new Date().toISOString()
      }
    }
  }
  return {
    ...real,
    provisionerFor: () => prov,
    withServerKnex: async (_s: unknown, _a: unknown, fn: (k: unknown) => Promise<unknown>) =>
      fn({ admin: true }),
    withAppKnex: async (conn: { database: string }, fn: (k: unknown) => Promise<unknown>) =>
      fn({ raw: async () => [{ s: 'rds-a', p: 5432, d: conn.database }] })
  }
})

/** Every carried change the providers step asked for, and the step order it ran in. */
const carried: Array<{ connectionId: number; scope: string; ops: Array<Record<string, unknown>> }> =
  []
const stepsRun: string[] = []
vi.mock('../../../services/hub/providers/hooks/carried.js', () => ({
  hubActorForUser: async (id: string | null) => (id ? { id, isAdmin: true, via: 'session' } : null),
  runCarriedChange: async (o: {
    req: {
      connectionId: number
      scope: string
      appId: number
      environmentId: number
      ops: Array<Record<string, unknown>>
    }
  }) => {
    stepsRun.push('providers')
    carried.push({ connectionId: o.req.connectionId, scope: o.req.scope, ops: o.req.ops })
    const { insertResource } = await import('../../../services/hub/providers/store.js')
    const { sealSecret } = await import('../../../services/hub/secrets.js')
    const made: number[] = []
    for (const op of o.req.ops) {
      const f = (op.fields ?? {}) as Record<string, unknown>
      const desired: Record<string, unknown> = { ...f }
      if (typeof f.master_password === 'string')
        desired.master_password = { $sealed: sealSecret(f.master_password), fingerprint: 'fp' }
      const row = await insertResource({
        connection_id: o.req.connectionId,
        provider: 'aws',
        type: String(op.type),
        external_id: `${String(op.type)}-${made.length + 1}`,
        name: String(f.name),
        scope: 'app',
        app_id: o.req.appId,
        environment_id: o.req.environmentId,
        desired,
        observed: {
          type: String(op.type),
          externalId: `${String(op.type)}-${made.length + 1}`,
          name: String(f.name),
          fields: {},
          tags: {},
          status: op.type === 'aws.rds_instance' ? 'creating' : 'available'
        } as never
      })
      made.push(row.id)
    }
    return { status: 'applied', changeId: 900 + carried.length }
  }
}))

/** The engine's observe, faked: the instance becomes available on the second look. */
let observeCalls = 0
vi.mock('../../../services/hub/providers/observe.js', () => ({
  observeOne: async (id: number) => {
    observeCalls++
    if (observeCalls < 2) return { outcome: 'ok' }
    await db('nivaro_hub_resources')
      .where({ id })
      .update({
        observed: JSON.stringify({
          type: 'aws.rds_instance',
          externalId: 'nvh-db',
          name: 'nvh-db',
          fields: { endpoint: 'nvh-db.abc.us-east-1.rds.amazonaws.com', port: 5432 },
          tags: {},
          status: 'available'
        })
      })
    return { outcome: 'ok' }
  }
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const migrations = await Promise.all([
  import('../../../db/migrations/542_hub_tables.js'),
  import('../../../db/migrations/543_hub_promotions.js'),
  import('../../../db/migrations/544_hub_databases.js'),
  import('../../../db/migrations/545_hub_creations.js'),
  import('../../../db/migrations/546_hub_stack_settings.js'),
  import('../../../db/migrations/551_hub_signins.js'),
  import('../../../db/migrations/552_hub_shared_deployments.js'),
  import('../../../db/migrations/553_hub_moves.js'),
  import('../../../db/migrations/571_hub_app_templates.js'),
  import('../../../db/migrations/582_hub_providers.js'),
  import('../../../db/migrations/583_hub_provider_hooks.js'),
  import('../../../db/migrations/584_hub_provider_bindings.js'),
  import('../../../db/migrations/587_hub_location_builds.js')
])
const R = await import('../../../services/hub/create/run.js')
const store = await import('../../../services/hub/create/store.js')
const { buildCreationPlan } = await import('../../../services/hub/create/plan.js')
const { stepOrderFor, DOCKER_STEP_ORDER } = await import('../../../services/hub/create/types.js')
const { renderStackSpec, StackRenderError } = await import(
  '../../../services/hub/docker/render-spec.js'
)
const { redisPromoteLock } = await import('../../../services/hub/promote-lock.js')
const { openSecret, sealSecret } = await import('../../../services/hub/secrets.js')
const { openSealedMap, openStackSecrets, readStackSettings } = await import(
  '../../../services/hub/docker/stack-settings.js'
)
const { insertLocationBuild } = await import('../../../services/hub/location/store.js')
const { insertResource } = await import('../../../services/hub/providers/store.js')

import type { CreationDeps } from '../../../services/hub/create/run.js'
import type {
  CreateAppInput,
  CreationFacts,
  DockerCreationFacts
} from '../../../services/hub/create/types.js'
import { RDS_PG_FAMILY, RDS_PG_MAJOR } from '../../../services/hub/db/rds-ca.js'
import type { HubDbServerRow, SealedAdminSecret } from '../../../services/hub/db/servers.js'
import type { AgentHealth } from '../../../services/hub/docker/agent-types.js'
import type { DockerStepOps } from '../../../services/hub/docker/run-step.js'
import type { DockerDriverRow } from '../../../services/hub/drivers.js'
import type { JobRunHandle } from '../../../services/job-runs.js'
import { TEST_RDS_CA } from '../../fixtures/rds-ca.js'

const KEY = 'e'.repeat(64)
const OWNER = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const DIGEST = `sha256:${'a'.repeat(64)}`
const OIDC_SECRET = 'oidc-Secr3t-value-xyz-0123'
const ENV = { HUB_URL: 'https://hub.example.com' } as unknown as NodeJS.ProcessEnv

const health = (over: Partial<AgentHealth> = {}): AgentHealth => ({
  api: 1,
  agent_version: '0.2.6',
  engine_api: '1.45',
  swarm: { manager: true, node_id: 'n1', nodes: 1 },
  images: ['nodeworks/nivaro'],
  host_suffixes: ['.apps.example.com'],
  edge: 'traefik',
  publish_ports: null,
  extensions_shared: false,
  redis_bundled: true,
  postgres_offered: true,
  env_prefixes: [],
  ...over
})

// ── planner (pure) ───────────────────────────────────────────────────────────

const sharedServer: HubDbServerRow = {
  id: 7,
  name: 'aws-east shared',
  engine: 'pg',
  host: 'aws-east-db.abc.us-east-1.rds.amazonaws.com',
  port: 5432,
  provision_mode: 'automatic',
  ssl_mode: 'require',
  trust_server_cert: false,
  collation: null,
  user_host: null,
  notes: null,
  admin_secret: 'enc:v1:sealed' as SealedAdminSecret
}
const elsewhere: HubDbServerRow = { ...sharedServer, id: 2, name: 'pg-office', host: 'pg1.corp' }

const planDriver: DockerDriverRow = {
  id: 9,
  kind: 'docker',
  name: 'aws-east',
  config: {
    agent_url: 'https://agent.example.com',
    dns_mode: 'automatic',
    wildcard_domain: 'apps.example.com',
    edge_target: null,
    hub_cidrs: ['203.0.113.7/32']
  },
  secret: 'enc:v1:agent-token'
}

const location = {
  buildStatus: 'ready',
  tlsMode: 'letsencrypt' as const,
  domain: 'apps.example.com',
  connectionId: 4,
  sharedDbServerId: 7 as number | null,
  rdsSubnetGroup: true,
  rdsCa: true
}

const dockerFacts = (
  over: { location?: typeof location | null; health?: AgentHealth; hubCidrs?: string[] } = {}
): DockerCreationFacts => ({
  driver: over.hubCidrs
    ? { ...planDriver, config: { ...planDriver.config, hub_cidrs: over.hubCidrs } }
    : planDriver,
  health: over.health ?? health(),
  agentState: 'ok',
  imageRepo: 'nodeworks/nivaro',
  stacks: { 'demo--staging': 'none' },
  placementStacks: [],
  settings: {
    ok: true,
    row: {
      fields: { size: 'small', redis: 'bundled', publish_port: null, settings: {}, secrets: null },
      extension_pins: {}
    }
  },
  secretKeys: [],
  location: over.location === undefined ? location : over.location
})

const planFacts = (docker: DockerCreationFacts): CreationFacts => ({
  keyTaken: false,
  unknownOwners: [],
  target: null,
  servers: { 2: elsewhere, 7: sharedServer },
  existing: {},
  recordedNames: [],
  takenHostnames: [],
  takenStackNames: [],
  serverHas: { '2:nivaro_demo_staging': false },
  projectExists: false,
  digest: DIGEST,
  slimDigest: null,
  encryptionKey: true,
  hubUrl: 'https://hub.example.com',
  kind: 'docker',
  docker
})

const planInput = (env: Record<string, unknown>): CreateAppInput =>
  ({
    key: 'demo',
    name: 'Demo',
    owners: [OWNER],
    first_admin: { email: 'ada@example.com' },
    target: { kind: 'docker', driver_id: 9, stack: { size: 'small', redis: 'bundled' } },
    version: '0.3.215',
    signin: {
      issuer: 'https://login.microsoftonline.com/tenant/v2.0',
      client_id: 'client-123',
      client_secret: OIDC_SECRET
    },
    environments: [{ key: 'staging', ...env }]
  }) as unknown as CreateAppInput

const codes = (p: ReturnType<typeof buildCreationPlan>) => p.blockers.map((b) => b.code)

describe('database choices on an AWS deploy location (plan)', () => {
  it("rds_shared uses the location's server", () => {
    const p = buildCreationPlan(
      planInput({ database_choice: { kind: 'rds_shared' } }),
      planFacts(dockerFacts())
    )
    expect(codes(p)).toEqual([])
    expect(p.environments[0].database).toMatchObject({
      mode: 'automatic',
      server_name: 'aws-east shared',
      database_name: 'nivaro_demo_staging'
    })
    expect(p.warning_codes ?? []).not.toContain('DB_MAY_NOT_REACH')
  })

  it('rds_shared without one → NO_SHARED_DATABASE', () => {
    const p = buildCreationPlan(
      planInput({ database_choice: { kind: 'rds_shared' } }),
      planFacts(dockerFacts({ location: { ...location, sharedDbServerId: null } }))
    )
    expect(codes(p)).toContain('NO_SHARED_DATABASE')
  })

  it('server elsewhere warns DB_MAY_NOT_REACH (not a refusal)', () => {
    for (const env of [
      { database_choice: { kind: 'server', db_server_id: 2 } },
      { database: { server_id: 2 } }
    ]) {
      const p = buildCreationPlan(planInput(env), planFacts(dockerFacts()))
      expect(codes(p)).toEqual([])
      expect(p.warning_codes).toEqual(['DB_MAY_NOT_REACH'])
      expect(p.warnings.join(' ')).toMatch(/may not reach/)
    }
    // A plain Docker driver says nothing of the kind.
    const plain = buildCreationPlan(
      planInput({ database: { server_id: 2 } }),
      planFacts(dockerFacts({ location: null }))
    )
    expect(plain.warning_codes).toBeUndefined()
  })

  it('rds_own plans the instance and its database (mode rds)', () => {
    const p = buildCreationPlan(
      planInput({
        database_choice: { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
      }),
      planFacts(dockerFacts())
    )
    expect(codes(p)).toEqual([])
    const d = p.environments[0].database
    expect(d.mode).toBe('rds')
    expect(d.server_name).toMatch(/^nvh-demo-staging-[0-9a-f]{6}$/)
    expect(d).toMatchObject({ database_name: 'nivaro_demo_staging', engine: 'pg' })
    expect(p.lines.join('\n')).toMatch(/own RDS instance .* billed to this app/)
    // Ruling: the instance's port opens to the Hub's address — said on the plan.
    expect(p.warning_codes).toContain('DB_OPEN_TO_HUB')
    expect(p.warnings.join(' ')).toContain("database port open to the Hub's address")
  })

  it('rds_own and rds_shared need the RDS certificate bundle (RDS_CA_MISSING)', () => {
    const noCa = planFacts(dockerFacts({ location: { ...location, rdsCa: false } }))
    for (const choice of [
      { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 },
      { kind: 'rds_shared' }
    ]) {
      const p = buildCreationPlan(planInput({ database_choice: choice }), noCa)
      expect(codes(p)).toContain('RDS_CA_MISSING')
      expect(p.blockers.find((b) => b.code === 'RDS_CA_MISSING')?.text).toMatch(/HUB_RDS_CA_FILE/)
    }
    // The shared server picked by id is the same server.
    const byId = buildCreationPlan(planInput({ database: { server_id: 7 } }), noCa)
    expect(codes(byId)).toContain('RDS_CA_MISSING')
    // A database on the box or a server elsewhere does not need it.
    expect(
      codes(buildCreationPlan(planInput({ database_choice: { kind: 'bundled' } }), noCa))
    ).not.toContain('RDS_CA_MISSING')
    expect(codes(buildCreationPlan(planInput({ database: { server_id: 2 } }), noCa))).not.toContain(
      'RDS_CA_MISSING'
    )
  })

  it('a Neon shared database needs no RDS bundle (its certificates chain to public roots)', () => {
    const neonLocation = { ...location, rdsCa: false, sharedDbNeon: true }
    const neon = planFacts(dockerFacts({ location: neonLocation }))
    const p = buildCreationPlan(planInput({ database_choice: { kind: 'rds_shared' } }), neon)
    expect(codes(p)).not.toContain('RDS_CA_MISSING')
    expect(codes(p)).not.toContain('NO_SHARED_DATABASE')
    // An app's own RDS on that location still needs it.
    expect(
      codes(
        buildCreationPlan(
          planInput({
            database_choice: { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
          }),
          neon
        )
      )
    ).toContain('RDS_CA_MISSING')
  })

  it('rds_own refuses a location open to the whole internet (DB_NEEDS_HUB_ADDRESS)', () => {
    const choice = { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
    for (const hubCidrs of [['0.0.0.0/0'], ['203.0.113.7/32', '0.0.0.0/0'], []]) {
      const p = buildCreationPlan(
        planInput({ database_choice: choice }),
        planFacts(dockerFacts({ hubCidrs }))
      )
      expect(codes(p)).toContain('DB_NEEDS_HUB_ADDRESS')
    }
  })

  it('rds_own refuses a bad class or size, and a location without a subnet group', () => {
    const bad = buildCreationPlan(
      planInput({
        database_choice: { kind: 'rds_own', instance_class: 't3.micro', storage_gb: 5 }
      }),
      planFacts(dockerFacts())
    )
    expect(codes(bad).filter((c) => c === 'BAD_DATABASE_CHOICE')).toHaveLength(2)
    const noGroup = buildCreationPlan(
      planInput({
        database_choice: { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
      }),
      planFacts(dockerFacts({ location: { ...location, rdsSubnetGroup: false } }))
    )
    expect(codes(noGroup)).toContain('RDS_NOT_OFFERED')
  })

  it('A, B and C are offered on an AWS deploy location only', () => {
    for (const kind of ['rds_own', 'rds_shared', 'bundled']) {
      const p = buildCreationPlan(
        planInput({ database_choice: { kind, instance_class: 'db.t4g.micro', storage_gb: 20 } }),
        planFacts(dockerFacts({ location: null }))
      )
      expect(codes(p)).toContain('DATABASE_CHOICE_NOT_OFFERED')
    }
  })

  it('bundled plans a database on the box', () => {
    const p = buildCreationPlan(
      planInput({ database_choice: { kind: 'bundled' } }),
      planFacts(dockerFacts())
    )
    expect(codes(p)).toEqual([])
    expect(p.environments[0].database).toMatchObject({ mode: 'bundled', server_name: null })
    expect(p.lines.join('\n')).toMatch(/on the box.*no managed backups/)
  })

  it("the stack's database: 'bundled' stands for every environment that names none", () => {
    const i = planInput({})
    ;(i.target as unknown as { stack: Record<string, unknown> }).stack.database = 'bundled'
    const p = buildCreationPlan(i, planFacts(dockerFacts()))
    expect(codes(p)).toEqual([])
    expect(p.environments[0].database.mode).toBe('bundled')
  })

  it('bundled on agent 0.2.5 → AGENT_TOO_OLD', () => {
    const p = buildCreationPlan(
      planInput({ database_choice: { kind: 'bundled' } }),
      planFacts(dockerFacts({ health: health({ agent_version: '0.2.5' }) }))
    )
    expect(codes(p)).toContain('AGENT_TOO_OLD')
    const off = buildCreationPlan(
      planInput({ database_choice: { kind: 'bundled' } }),
      planFacts(dockerFacts({ health: health({ postgres_offered: false }) }))
    )
    expect(codes(off)).toContain('POSTGRES_NOT_OFFERED')
  })

  it('rds_own runs providers before database (the order changes for that choice only)', () => {
    const order = stepOrderFor('docker', { providersFirst: true })
    expect(order.indexOf('providers')).toBeLessThan(order.indexOf('database'))
    expect(order.filter((k) => k !== 'providers' && k !== 'database')).toEqual(
      DOCKER_STEP_ORDER.filter((k) => k !== 'providers' && k !== 'database')
    )
    expect(stepOrderFor('docker')).toEqual(DOCKER_STEP_ORDER)
  })
})

describe('bundled database (render)', () => {
  const app = { id: 1, key: 'demo', name: 'Demo' } as never
  const env = {
    id: 3,
    key: 'staging',
    base_url: 'https://demo-staging.apps.example.com',
    hostnames: []
  } as never
  const row = {
    size: 'small',
    redis: 'bundled',
    publish_port: null,
    settings: {},
    secrets: null
  } as never
  const render = (agentVersion: string, secrets: Record<string, string>) =>
    renderStackSpec({
      app,
      env,
      driver: planDriver.config,
      edge: 'traefik',
      row,
      secrets,
      hubToken: 'hub-token',
      version: '0.3.215',
      image: `nodeworks/nivaro@${DIGEST}`,
      extensions: {},
      hubPublicUrl: null,
      database: { client: 'pg', url: '', bundled: true },
      agentVersion
    })

  it('renders database bundled with DB_PASSWORD as its only database value', () => {
    const spec = render('0.2.6', { DB_PASSWORD: 'pg-pass', SESSION_SECRET: 's' })
    expect(spec.database).toBe('bundled')
    expect(spec.secrets.DB_PASSWORD).toBe('pg-pass')
    expect(spec.secrets.DB_URL).toBeUndefined()
    expect(Object.keys(spec.env).filter((k) => k.startsWith('DB_'))).toEqual([])
  })

  it('refuses an agent older than 0.2.6 and a stack without DB_PASSWORD', () => {
    expect(() => render('0.2.5', { DB_PASSWORD: 'x' })).toThrow(StackRenderError)
    expect(() => render('0.2.5', { DB_PASSWORD: 'x' })).toThrow(/0\.2\.6/)
    expect(() => render('0.2.6', {})).toThrowError(
      expect.objectContaining({ code: 'BUNDLED_DB_PASSWORD_MISSING' })
    )
  })
})

// ── runs (SQLite) ────────────────────────────────────────────────────────────

const clock = { t: 1_000_000 }
let driverId: number
let sharedServerId: number
let agentHealthNow: AgentHealth

const dockerOps: DockerStepOps = {
  async deploy(step, ctx) {
    stepsRun.push('deploy')
    await db('nivaro_hub_environments')
      .where({ id: Number(ctx.envId) })
      .update({ version_pin: ctx.version })
    return { specHash: 'f'.repeat(64), image: step.stack?.image ?? '', extensions: {} }
  },
  async verify() {}
}

function fakeRun(): JobRunHandle {
  return {
    id: null,
    progress() {},
    log() {},
    async complete() {},
    async fail() {}
  }
}

function fakeRedis() {
  const m = new Map<string, string>()
  return {
    async set(key: string, value: string, ...args: Array<string | number>) {
      if (args.includes('NX') && m.has(key)) return null
      m.set(key, value)
      return 'OK'
    },
    async get(key: string) {
      return m.get(key) ?? null
    },
    async del(...keys: string[]) {
      let n = 0
      for (const k of keys) if (m.delete(k)) n++
      return n
    },
    async exists(key: string) {
      return m.has(key) ? 1 : 0
    },
    async eval(script: string, _n: number, ...args: Array<string | number>) {
      const [key, token] = args.map(String)
      if (m.get(key) !== token) return 0
      if (script.includes("'del'")) m.delete(key)
      return 1
    }
  }
}

function deps(): CreationDeps {
  const redis = fakeRedis()
  return {
    lock: redisPromoteLock(redis),
    repoLock: store.memoryKeyedLock(),
    startLock: store.memoryKeyedLock(),
    flags: store.redisCreationFlags(redis),
    link: { requestFirstAdmin: async () => ({ result: 'created' }) as never },
    checkName: async (host, _base, version) => ({
      resolves: true,
      serves: true,
      version,
      text: `${host} serves ${version}.`
    }),
    status: async () =>
      ({
        state: 'ok',
        version: '0.3.215',
        preflight: 'ok',
        checked_at: new Date().toISOString(),
        source: 'hub-link'
      }) as never,
    startJobRun: async () => fakeRun(),
    sleep: async (ms) => {
      clock.t += ms
    },
    now: () => clock.t,
    gather: {
      env: ENV,
      imageDigest: async () => DIGEST,
      encryptionKey: () => true,
      timeoutMs: 500,
      agentHealth: async () => agentHealthNow,
      agentStack: async () => null
    },
    dest: { docker: dockerOps }
  }
}

function runInput(env: Record<string, unknown>): CreateAppInput {
  return {
    ...planInput(env),
    target: { kind: 'docker', driver_id: driverId, stack: { size: 'small', redis: 'bundled' } }
  } as CreateAppInput
}

const insertId = async (table: string, row: Record<string, unknown>) => {
  await db(table).insert(row)
  return Number((await db(table).max('id as id').first())?.id)
}

async function startAndWait(i: CreateAppInput) {
  const out = await R.startCreation(i, { id: OWNER }, deps())
  for (const e of out.environments) await R.awaitCreation(e.id)
  return out
}

let prevKey: string | undefined
let prevCa: string | undefined
beforeAll(async () => {
  prevKey = process.env.ENCRYPTION_KEY
  process.env.ENCRYPTION_KEY = KEY
  // The location offers RDS only while the Hub holds the RDS certificate bundle.
  prevCa = process.env.HUB_RDS_CA
  process.env.HUB_RDS_CA = TEST_RDS_CA
  for (const m of migrations) await m.up(db)
  if (!(await db.schema.hasTable('nivaro_users')))
    await db.schema.createTable('nivaro_users', (t) => t.uuid('id').primary())
  await db('nivaro_users').insert({ id: OWNER })
})

afterAll(async () => {
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
  if (prevCa === undefined) delete process.env.HUB_RDS_CA
  else process.env.HUB_RDS_CA = prevCa
  await db.destroy()
})

beforeEach(async () => {
  for (const t of [
    'nivaro_hub_creations',
    'nivaro_hub_deploys',
    'nivaro_hub_stack_settings',
    'nivaro_hub_databases',
    'nivaro_hub_db_servers',
    'nivaro_hub_components',
    'nivaro_hub_placements',
    'nivaro_hub_drivers',
    'nivaro_hub_environments',
    'nivaro_hub_app_owners',
    'nivaro_hub_apps',
    'nivaro_hub_resources',
    'nivaro_hub_location_builds'
  ])
    await db(t).del()
  fake.databases = new Set()
  fake.logins = new Map()
  carried.length = 0
  stepsRun.length = 0
  observeCalls = 0
  agentHealthNow = health()
  const conn = 4
  const shared = async (type: string, name: string, external: string) =>
    (
      await insertResource({
        connection_id: conn,
        provider: 'aws',
        type,
        external_id: external,
        name,
        scope: 'shared'
      })
    ).id
  const vpc = await shared('aws.vpc', 'aws-east-vpc', 'vpc-1')
  const group = await shared('aws.rds_subnet_group', 'aws-east-db', 'aws-east-db')
  const agentSg = await shared('aws.security_group', 'aws-east-agent', 'sg-agent')
  const buildId = await insertLocationBuild({
    key: 'aws-east',
    connection_id: conn,
    kind: 'build',
    driver_id: null,
    status: 'ready',
    plan: {
      input: { tls_mode: 'letsencrypt', region: 'us-east-1', network: { cidr: '10.0.0.0/16' } }
    },
    plan_hash: 'h'.repeat(64),
    made: {
      resources: { vpc, rds_subnet_group: group, agent_sg: agentSg },
      adopted: [],
      change_ids: {}
    },
    steps: [],
    created_by: OWNER
  })
  driverId = await insertId('nivaro_hub_drivers', {
    kind: 'docker',
    name: 'aws-east',
    config: JSON.stringify({
      agent_url: 'https://agent.example.com',
      dns_mode: 'automatic',
      wildcard_domain: 'apps.example.com',
      edge_target: null,
      hub_cidrs: ['203.0.113.7/32', '198.51.100.0/24']
    }),
    secret: sealSecret('agent-token-0123456789abcdef-0123456789'),
    location_build_id: buildId
  })
  sharedServerId = await insertId('nivaro_hub_db_servers', {
    name: 'aws-east shared',
    engine: 'pg',
    host: 'aws-east-db.abc.us-east-1.rds.amazonaws.com',
    port: 5432,
    provision_mode: 'automatic',
    admin_secret: sealSecret(JSON.stringify({ user: 'nivaro', password: 'Shared-Master-pw-0' })),
    location_build_id: buildId
  })
})

describe('database choices on an AWS deploy location (run)', () => {
  it('rds_own plans rds + group and links the server, then creates the database', async () => {
    const out = await startAndWait(
      runInput({
        database_choice: { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
      })
    )
    const view = await R.readCreation(out.environments[0].id)
    expect(view?.status).toBe('done')

    // One change on the location's connection: the group (from the location box), the TLS-only
    // parameter group and the RDS.
    expect(carried).toHaveLength(1)
    const [sg, params, rds] = carried[0].ops
    expect(params).toMatchObject({ action: 'create', type: 'aws.rds_parameter_group' })
    expect(params.fields).toMatchObject({
      family: RDS_PG_FAMILY,
      parameters: [{ name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }]
    })
    expect(carried[0]).toMatchObject({ connectionId: 4, scope: 'app' })
    expect(sg).toMatchObject({ action: 'create', type: 'aws.security_group' })
    const sgFields = sg.fields as Record<string, unknown>
    // The location's box and the Hub's own addresses, never the whole internet.
    expect(sgFields.ingress).toEqual([
      { protocol: 'tcp', from_port: 5432, to_port: 5432, source_group: 'sg-agent' },
      { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '203.0.113.7/32' },
      { protocol: 'tcp', from_port: 5432, to_port: 5432, cidr: '198.51.100.0/24' }
    ])
    expect(rds).toMatchObject({ action: 'create', type: 'aws.rds_instance' })
    const rdsFields = rds.fields as Record<string, unknown>
    expect(rdsFields).toMatchObject({
      engine: 'postgres',
      instance_class: 'db.t4g.micro',
      allocated_storage_gb: 20,
      publicly_accessible: true,
      security_groups: [{ resourceId: -1 }],
      engine_version: RDS_PG_MAJOR,
      parameter_group: { resourceId: -2 }
    })
    const groupRow = await db('nivaro_hub_resources')
      .where({ type: 'aws.rds_subnet_group' })
      .first()
    expect(rdsFields.subnet_group).toEqual({ resourceId: groupRow.id })

    // Linked as an automatic server with the master login, then the database made on it.
    const rdsRow = await db('nivaro_hub_resources').where({ type: 'aws.rds_instance' }).first()
    const server = await db('nivaro_hub_db_servers').where({ resource_id: rdsRow.id }).first()
    expect(server).toMatchObject({
      engine: 'pg',
      host: 'nvh-db.abc.us-east-1.rds.amazonaws.com',
      provision_mode: 'automatic',
      // The Hub checks the RDS certificate before it sends the master login (HUB_RDS_CA_FILE).
      ssl_mode: 'verify-full'
    })
    expect(JSON.parse(openSecret(server.admin_secret) as string)).toEqual({
      user: 'nivaro',
      password: rdsFields.master_password
    })
    expect(observeCalls).toBe(2)
    expect(view?.database).toMatchObject({
      server_id: server.id,
      database_name: 'nivaro_demo_staging',
      status: 'ready'
    })
    expect(fake.databases.has('nivaro_demo_staging')).toBe(true)
    // The app checks the certificate too: verify-full in its DB_URL, the bundle as DB_SSL_CA.
    const { openDatabaseStackCa, openDatabaseWire } = await import(
      '../../../services/hub/db/databases.js'
    )
    const dbId = Number(view?.database?.id)
    expect((await openDatabaseWire(dbId)).connection).toContain('sslmode=verify-full')
    expect(await openDatabaseStackCa(dbId)).toBe(TEST_RDS_CA)
    // The secret never reaches the creation row's own text.
    const row = JSON.stringify(await db('nivaro_hub_creations').first())
    expect(row.includes(String(rdsFields.master_password))).toBe(false)
  })

  it('rds_own runs providers before database', async () => {
    const out = await startAndWait(
      runInput({
        database_choice: { kind: 'rds_own', instance_class: 'db.t4g.micro', storage_gb: 20 }
      })
    )
    const view = await R.readCreation(out.environments[0].id)
    const keys = (view?.steps ?? []).map((s) => s.key)
    expect(keys.indexOf('providers')).toBeLessThan(keys.indexOf('database'))
    expect(view?.steps.every((s) => s.status === 'done')).toBe(true)
  })

  it("rds_shared records the database on the location's server", async () => {
    const out = await startAndWait(runInput({ database_choice: { kind: 'rds_shared' } }))
    const view = await R.readCreation(out.environments[0].id)
    expect(view?.status).toBe('done')
    expect(view?.database).toMatchObject({ server_id: sharedServerId, status: 'ready' })
    expect(carried).toHaveLength(0)
  })

  it('bundled renders database bundled and a sealed DB_PASSWORD', async () => {
    const out = await startAndWait(runInput({ database_choice: { kind: 'bundled' } }))
    const envId = out.environments[0].id
    const view = await R.readCreation(envId)
    expect(view?.status).toBe('done')
    expect(view?.database).toMatchObject({
      server_id: null,
      database_name: 'bundled',
      status: 'ready',
      bundled: true,
      note: 'On the box — no managed backups'
    })
    // The password is a stack secret, sealed in the creation's plan and the stack settings.
    const crow = await db('nivaro_hub_creations').where({ environment_id: envId }).first()
    const planned = JSON.parse(crow.made).planned
    expect(planned.database_choice).toEqual({ kind: 'bundled' })
    const sealedMap = openSealedMap(planned.stack.secrets)
    expect(sealedMap.DB_PASSWORD).toMatch(/^enc:/)
    const plain = openStackSecrets(await readStackSettings(envId))
    expect(plain.DB_PASSWORD).toMatch(/^[0-9a-f]{64}$/)
    expect(crow.made.includes(plain.DB_PASSWORD)).toBe(false)
  })

  it('bundled on agent 0.2.5 → AGENT_TOO_OLD (refused at start)', async () => {
    agentHealthNow = health({ agent_version: '0.2.5' })
    await expect(
      R.startCreation(runInput({ database_choice: { kind: 'bundled' } }), { id: OWNER }, deps())
    ).rejects.toMatchObject({ code: 'AGENT_TOO_OLD' })
  })
})

describe('a database on the box (C) and the Hub data features', () => {
  it('backups, drills and refreshes refuse it with BUNDLED_DATABASE', async () => {
    const { serverAccessOf, serverLoginOf } = await import('../../../services/hub/data/env-db.js')
    const d = {
      env: { id: 3, key: 'staging' },
      app: { id: 1, key: 'demo', name: 'Demo' },
      database: {
        id: 5,
        engine: 'pg',
        host: 'demo--staging_postgres',
        port: 5432,
        database_name: 'bundled',
        status: 'ready',
        server_id: null,
        connection: null,
        created_by_hub: true,
        adopted: false
      },
      server: null
    } as never
    expect(() => serverAccessOf(d)).toThrowError(
      expect.objectContaining({ code: 'BUNDLED_DATABASE' })
    )
    expect(() => serverLoginOf(d)).toThrowError(
      expect.objectContaining({ code: 'BUNDLED_DATABASE' })
    )
  })
})

describe('a database on the box: telling it apart, and what it refuses (round 2)', () => {
  const real = {
    engine: 'pg',
    server_id: null,
    database_name: 'bundled',
    connection: null,
    created_by_hub: true,
    adopted: false
  }

  it('only the shape recordBundledDatabase writes counts as bundled', async () => {
    const { isBundledRecord } = await import('../../../services/hub/db/databases.js')
    expect(isBundledRecord(real)).toBe(true)
    // An adopted database with no matching server is a real database, whatever its name.
    const adopted = { ...real, connection: 'enc:v1:sealed', created_by_hub: false, adopted: true }
    expect(isBundledRecord({ ...adopted, database_name: 'shop' })).toBe(false)
    expect(isBundledRecord(adopted)).toBe(false)
    expect(isBundledRecord({ ...real, connection: 'enc:v1:sealed' })).toBe(false)
    expect(isBundledRecord({ ...real, created_by_hub: false })).toBe(false)
  })

  it('a real database may not be named bundled (NAME_RESERVED)', async () => {
    const { adoptDatabase, recordDatabase } = await import('../../../services/hub/db/databases.js')
    await expect(
      adoptDatabase(
        {
          engine: 'pg',
          host: 'pg1.example.com',
          port: 5432,
          database: 'bundled',
          user: 'app',
          password: 'App-passw0rd-long'
        },
        OWNER
      )
    ).rejects.toMatchObject({ code: 'NAME_RESERVED' })
    const server = await db('nivaro_hub_db_servers').where({ id: sharedServerId }).first()
    await expect(
      recordDatabase({
        server: { ...server, admin_secret: server.admin_secret } as never,
        database_name: 'bundled',
        login_name: 'app_login',
        by: OWNER
      })
    ).rejects.toMatchObject({ code: 'NAME_RESERVED' })
    const p = buildCreationPlan(
      planInput({ database: { server_id: 2, database_name: 'bundled' } }),
      planFacts(dockerFacts({ location: null }))
    )
    expect(codes(p)).toContain('DATABASE_NAME_INVALID')
  })

  it('refreshes, moves and DB_PASSWORD edits refuse a stack with its own Postgres', async () => {
    const out = await startAndWait(runInput({ database_choice: { kind: 'bundled' } }))
    const envId = out.environments[0].id
    const { planRefresh } = await import('../../../services/hub/data/refresh.js')
    await expect(planRefresh(envId, { source_env_id: envId })).rejects.toMatchObject({
      code: 'BUNDLED_DATABASE'
    })
    const { gatherMovePlanInput } = await import('../../../services/hub/move/gather.js')
    await expect(
      gatherMovePlanInput(envId, { kind: 'shared', shared_id: 1 } as never)
    ).rejects.toMatchObject({ code: 'BUNDLED_DATABASE' })

    const { validateStackSettings } = await import('../../../services/hub/docker/stack-settings.js')
    const { HUB_MASK } = await import('../../../services/hub/secrets.js')
    const existing = await readStackSettings(envId)
    const ctx = { driver: planDriver.config, env: { id: envId } as never }
    for (const value of ['a-new-password-0123456789', '', null])
      expect(
        await validateStackSettings({ secrets: { DB_PASSWORD: value } }, existing, ctx)
      ).toMatchObject({ ok: false, code: 'BUNDLED_DB_PASSWORD' })
    expect(
      await validateStackSettings({ secrets: { DB_PASSWORD: HUB_MASK } }, existing, ctx)
    ).toMatchObject({ ok: true })
  })
})
