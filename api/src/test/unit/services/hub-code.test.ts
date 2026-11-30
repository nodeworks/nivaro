import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Hub as code (idea #21), the repository side on a real SQLite with every Hub migration:
// export determinism (twice = byte-identical; parse(export) = live), secrets never exported,
// and the plan diff (adds, changes, refusals, deletes only when allowed, read-only kinds).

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
const { sealSecret } = await import('../../../services/hub/secrets.js')
const { exportFiles, liveObjects, parseFiles, renderFiles, objectId } = await import(
  '../../../services/hub/code/files.js'
)
const { buildPlan, diffPlan, markRecreations, planMarkdown } = await import(
  '../../../services/hub/code/plan.js'
)
const { commitActions } = await import('../../../services/hub/code/git.js')
const { canon } = await import('../../../services/hub/code/kind.js')

const ADA = 'aaaaaaaa-0000-4000-8000-000000000001'
const BOB = 'bbbbbbbb-0000-4000-8000-000000000002'
const HUB_TOKEN = 'hub-token-plaintext-0123456789abcdef0123456789'
const DRIVER_TOKEN = 'glpat-driver-plaintext-secret-xyz'
const CONN_TOKEN = 'conn-plaintext-secret-value-123'
const STATUS_HASH = 'f'.repeat(64)
const saved = process.env.ENCRYPTION_KEY

async function insertId(table: string, row: Record<string, unknown>): Promise<number> {
  const [r] = await db(table).insert(row).returning('id')
  return Number(typeof r === 'object' ? (r as { id: number }).id : r)
}

let appId = 0
let prodId = 0
let dockerId = 0

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = 'e'.repeat(64)
  for (const m of MIGRATIONS) await m.up(db)
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id').primary()
    t.string('email')
    t.string('status')
    t.string('role')
  })
  await db('nivaro_users').insert([
    { id: ADA, email: 'Ada@Example.com', status: 'active' },
    { id: BOB, email: null, status: 'active' }
  ])
  appId = await insertId('nivaro_hub_apps', {
    key: 'acme',
    name: 'Acme',
    signin_mode: 'direct',
    extensions: '["efp-ops"]'
  })
  await db('nivaro_hub_app_owners').insert([
    { app_id: appId, user_id: ADA },
    { app_id: appId, user_id: BOB }
  ])
  dockerId = await insertId('nivaro_hub_drivers', {
    kind: 'docker',
    name: 'dock-1',
    config: JSON.stringify({ agent_url: 'https://dock-1:8443', api_token: 'raw-in-config' }),
    secret: sealSecret(DRIVER_TOKEN)
  })
  const placement = await insertId('nivaro_hub_placements', {
    kind: 'dedicated',
    driver_id: dockerId,
    target: JSON.stringify({ stack: 'acme-prod' })
  })
  prodId = await insertId('nivaro_hub_environments', {
    app_id: appId,
    key: 'prod',
    position: 1,
    base_url: 'https://acme.example.com',
    hostnames: '["acme.example.com"]',
    placement_id: placement,
    hub_token: sealSecret(HUB_TOKEN),
    production: true
  })
  await insertId('nivaro_hub_environments', {
    app_id: appId,
    key: 'dev',
    position: 0,
    base_url: 'https://dev.acme.example.com'
  })
  await db('nivaro_hub_deploy_windows').insert({
    app_id: appId,
    name: 'Weekdays',
    env_scope: 'production',
    recurrence: 'weekly',
    ranges: JSON.stringify([{ days: [1, 2, 3, 4, 5], from: '09:00', to: '16:00' }]),
    time_zone: 'America/New_York',
    enabled: true
  })
  // Two Hub-wide windows with one name: ambiguous.
  for (let i = 0; i < 2; i++)
    await db('nivaro_hub_deploy_windows').insert({
      app_id: null,
      name: 'Night',
      recurrence: 'weekly',
      ranges: JSON.stringify([{ days: [6], from: '01:00', to: '03:00' }]),
      time_zone: 'UTC'
    })
  await db('nivaro_hub_freezes').insert([
    {
      app_id: null,
      name: 'Year end',
      recurrence: 'none',
      starts_at: new Date('2026-12-20T00:00:00Z'),
      ends_at: new Date('2027-01-03T00:00:00Z')
    },
    // An incident's freeze is not setup: never exported.
    {
      app_id: appId,
      name: 'Incident 4',
      recurrence: 'none',
      starts_at: new Date('2026-11-01T00:00:00Z'),
      ends_at: new Date('2026-11-02T00:00:00Z'),
      source: 'incident:4'
    }
  ])
  await db('nivaro_hub_checklist_items').insert({
    app_id: appId,
    environment_id: prodId,
    text: 'Release notes sent',
    required: true,
    tick_by: 'people',
    tick_people: JSON.stringify([ADA]),
    actions: 'promote',
    position: 0
  })
  await db('nivaro_hub_regions').insert({
    key: 'east',
    name: 'East',
    cost_percent: 110,
    position: 0
  })
  await db('nivaro_hub_rollback_rules').insert({
    environment_id: prodId,
    enabled: true,
    window_minutes: 30,
    max_error_pct: 5,
    min_requests: 50
  })
  const conn = await insertId('nivaro_hub_connections', {
    provider: 'gitlab',
    name: 'Company GitLab',
    config: JSON.stringify({ baseUrl: 'https://gitlab.example.com', password: 'cfg-pass' }),
    secret: sealSecret(JSON.stringify({ token: CONN_TOKEN })),
    secret_keys: '["token"]',
    status: 'ok'
  })
  await db('nivaro_hub_resources').insert({
    connection_id: conn,
    provider: 'gitlab',
    type: 'gitlab.project',
    name: 'acme-deploy',
    scope: 'app',
    app_id: appId,
    desired: JSON.stringify({
      name: 'acme-deploy',
      ci_token: { $sealed: sealSecret('x'), fingerprint: 'ab' }
    })
  })
  await db('nivaro_hub_status_pages').insert({
    name: 'Public',
    audience: 'public',
    token_hash: STATUS_HASH,
    token_hint: 'abcd',
    app_ids: JSON.stringify([appId])
  })
})

afterAll(async () => {
  process.env.ENCRYPTION_KEY = saved
  await db.destroy()
})

describe('export', () => {
  it('is deterministic: two exports of an unchanged Hub are byte-identical', async () => {
    const a = await exportFiles()
    const b = await exportFiles()
    expect([...a.keys()]).toEqual([...b.keys()])
    for (const [p, text] of a) expect(b.get(p)).toBe(text)
    expect([...a.keys()]).toEqual(
      expect.arrayContaining([
        'apps/acme.yaml',
        'regions.yaml',
        'deploy-windows.yaml',
        'freezes.yaml',
        'read-only/drivers.yaml',
        'read-only/connections.yaml',
        'read-only/resources.yaml',
        'read-only/status-pages.yaml',
        'README.md'
      ])
    )
  })

  it('round-trips: parsing what was exported gives back the live objects, and plans nothing', async () => {
    const files = await exportFiles()
    const parsed = parseFiles(files)
    expect(parsed.refusals).toEqual([])
    const live = await liveObjects()
    const byId = (list: Array<{ kind: string; app: string | null; name: string; data: unknown }>) =>
      new Map(list.map((o) => [objectId(o), JSON.stringify(canon(o.data))]))
    expect(byId(parsed.objects)).toEqual(byId(live.objects))
    // Render(parse(export)) = export.
    const again = renderFiles(parsed.objects)
    for (const [p, text] of files) expect(again.get(p)).toBe(text)
    const plan = await buildPlan(files, { allowDelete: [], ref: 'main', sha: 'a'.repeat(40) })
    expect(plan.counts).toMatchObject({ create: 0, update: 0, delete: 0, not_in_repo: 0 })
    expect(plan.refusals).toEqual([])
  })

  it('writes natural keys: emails (id:<uuid> without one), app/environment keys, host names', async () => {
    const text = (await exportFiles()).get('apps/acme.yaml') as string
    expect(text).toContain('ada@example.com')
    expect(text).toContain(`id:${BOB}`)
    expect(text).toContain('host: dock-1')
    expect(text).toContain('stack: acme-prod')
    expect(text).toContain('Release notes sent')
    expect(text).not.toMatch(/app_id|environment_id|placement_id|driver_id/)
    // An incident's freeze stays out.
    expect((await exportFiles()).get('freezes.yaml')).not.toContain('Incident 4')
  })

  it('never exports a secret or a sealed value', async () => {
    const all = [...(await exportFiles()).values()].join('\n')
    for (const secret of [
      HUB_TOKEN,
      DRIVER_TOKEN,
      CONN_TOKEN,
      STATUS_HASH,
      'cfg-pass',
      'raw-in-config'
    ])
      expect(all).not.toContain(secret)
    expect(all).not.toContain('enc:')
    expect(all).not.toContain('$sealed')
    expect(all).toContain('hub_token: set')
    expect(all).toContain('token: set')
    expect(all).toContain('link: set')
  })

  it('names a duplicated natural key "(2)" and marks both ambiguous', async () => {
    const live = await liveObjects()
    const names = live.objects
      .filter((o) => o.kind === 'deploy_window' && o.app == null)
      .map((o) => o.name)
    expect(names.sort()).toEqual(['Night', 'Night (2)'])
    expect(live.ambiguous.size).toBe(2)
  })
})

describe('plan', () => {
  async function planOf(edit: (files: Map<string, string>) => void, allowDelete: string[] = []) {
    const files = await exportFiles()
    edit(files)
    return buildPlan(files, { allowDelete, ref: 'main', sha: 'b'.repeat(40) })
  }
  const swap = (files: Map<string, string>, path: string, from: string, to: string) => {
    const t = files.get(path) as string
    expect(t).toContain(from)
    files.set(path, t.replace(from, to))
  }

  it('lists a change with its before and after, and binds the hash to it', async () => {
    const plan = await planOf((f) => swap(f, 'apps/acme.yaml', 'name: Acme', 'name: Acme Works'))
    expect(plan.counts.update).toBe(1)
    const op = plan.ops.find((o) => o.kind === 'app')
    expect(op?.changes).toEqual([{ field: 'name', before: 'Acme', after: 'Acme Works' }])
    expect(plan.kinds).toEqual(['app'])
    const same = await planOf((f) => swap(f, 'apps/acme.yaml', 'name: Acme', 'name: Acme Works'))
    expect(same.hash).toBe(plan.hash)
    const other = await planOf((f) => swap(f, 'apps/acme.yaml', 'name: Acme', 'name: Acme Co'))
    expect(other.hash).not.toBe(plan.hash)
    expect(planMarkdown(plan)).toContain('Acme -> Acme Works')
  })

  it('adds a new object, with defaults for left-out fields', async () => {
    const plan = await planOf((f) =>
      f.set(
        'regions.yaml',
        `${f.get('regions.yaml')}`.replace('regions:', 'regions:\n  west:\n    name: West')
      )
    )
    const op = plan.ops.find((o) => o.kind === 'region' && o.name === 'west')
    expect(op?.action).toBe('create')
    expect(op?.after).toEqual({ name: 'West', note: null, cost_percent: 100, position: 0 })
  })

  it('leaves out-of-repo objects alone unless deletes are allowed for the kind', async () => {
    const drop = (f: Map<string, string>) => f.delete('regions.yaml')
    const kept = await planOf(drop)
    expect(kept.ops.find((o) => o.kind === 'region')?.action).toBe('not_in_repo')
    expect(kept.counts.delete).toBe(0)
    const deleted = await planOf(drop, ['region'])
    expect(deleted.ops.find((o) => o.kind === 'region')?.action).toBe('delete')
  })

  it('refuses a secret value in the repository without ever repeating it', async () => {
    const plan = await planOf((f) =>
      swap(f, 'apps/acme.yaml', 'hub_token: set', 'hub_token: pasted-real-token-123')
    )
    const r = plan.refusals.find((x) => x.code === 'SECRET_IN_REPO')
    expect(r).toBeTruthy()
    expect(JSON.stringify(plan)).not.toContain('pasted-real-token-123')
  })

  it('refuses read-only fields, unknown people, moves and unknown sections', async () => {
    const plan = await planOf((f) => {
      swap(f, 'apps/acme.yaml', 'status: active', 'status: archived')
      swap(f, 'apps/acme.yaml', 'ada@example.com', 'nobody@example.com')
      swap(f, 'apps/acme.yaml', 'host: dock-1', 'host: dock-2')
      f.set('extra.yaml', 'version: 1\nthings: {}\n')
    })
    const codes = plan.refusals.map((r) => r.code)
    expect(codes).toEqual(
      expect.arrayContaining(['READ_ONLY_FIELD', 'UNKNOWN_REF', 'NOT_FROM_REPO', 'UNKNOWN_FILE'])
    )
    expect(plan.refusals.find((r) => r.code === 'NOT_FROM_REPO')?.message).toContain('Move')
  })

  it('refuses changing one of two objects with the same name', async () => {
    const plan = await planOf((f) =>
      swap(f, 'deploy-windows.yaml', 'time_zone: UTC', 'time_zone: Europe/Paris')
    )
    expect(plan.refusals.some((r) => r.code === 'AMBIGUOUS_NAME')).toBe(true)
  })

  it('shows read-only kinds as differences, never as changes to apply', async () => {
    const plan = await planOf((f) =>
      swap(f, 'read-only/drivers.yaml', 'kind: docker', 'kind: gitlab')
    )
    const op = plan.ops.find((o) => o.kind === 'driver')
    expect(op?.action).toBe('read_only')
    expect(plan.counts.update).toBe(0)
    expect(plan.kinds).toEqual([])
  })

  it('reads YAML refusals: bad YAML, wrong version, unknown fields, wrong types', async () => {
    const plan = await planOf((f) => {
      f.set('runbooks.yaml', 'version: 1\nrunbooks: [oops')
      f.set('freezes.yaml', 'version: 2\nfreezes: {}\n')
      swap(f, 'regions.yaml', 'cost_percent: 110', 'cost_percent: "lots"\n    colour: red')
    })
    expect(plan.refusals.map((r) => r.code)).toEqual(
      expect.arrayContaining(['BAD_YAML', 'BAD_VERSION', 'UNKNOWN_FIELD', 'BAD_FIELD'])
    )
  })

  it('orders deletes in reverse: an environment before its app', () => {
    const plan = diffPlan({
      repo: [],
      repoRefusals: [],
      live: [
        { kind: 'app', app: 'x', name: 'x', data: {} },
        { kind: 'environment', app: 'x', name: 'dev', data: {} }
      ],
      ambiguous: new Set(),
      refs: { apps: new Set(), envs: new Set(), people: new Set(), hosts: new Map() },
      allowDelete: ['app', 'environment'],
      source: { ref: null, sha: null, files: 0 }
    })
    expect(plan.ops.map((o) => `${o.action}:${o.kind}`)).toEqual([
      'delete:environment',
      'delete:app'
    ])
  })
})

describe('commit actions', () => {
  it('writes only what changed and removes only files the Hub writes', () => {
    const have = new Map([
      ['regions.yaml', 'old'],
      ['apps/gone.yaml', 'x'],
      ['notes.txt', 'keep me'],
      ['README.md', 'r']
    ])
    const want = new Map([
      ['regions.yaml', 'new'],
      ['README.md', 'r'],
      ['apps/acme.yaml', 'a']
    ])
    expect(commitActions('hub', have, want)).toEqual([
      { action: 'create', path: 'hub/apps/acme.yaml', content: 'a' },
      { action: 'delete', path: 'hub/apps/gone.yaml' },
      { action: 'update', path: 'hub/regions.yaml', content: 'new' }
    ])
  })
})

describe('auto-apply safety, judged on each diff', () => {
  const refs = {
    apps: new Set<string>(['acme']),
    envs: new Set<string>(),
    people: new Set<string>(),
    hosts: new Map()
  }
  const day = 86_400_000
  const at = (days: number) => new Date(Date.now() + days * day).toISOString()
  const freeze = (starts: string, ends: string, extra: Record<string, unknown> = {}) => ({
    recurrence: 'none',
    starts_at: starts,
    ends_at: ends,
    days_before: null,
    days_after: null,
    time_zone: null,
    ...extra
  })
  const planOf = (
    repo: Array<Record<string, unknown>>,
    live: Array<Record<string, unknown>>,
    allowDelete: string[] = []
  ) =>
    diffPlan({
      repo: repo as never,
      repoRefusals: [],
      live: live as never,
      ambiguous: new Set(),
      refs,
      allowDelete,
      source: { ref: null, sha: null, files: 0 }
    })
  const F = (data: Record<string, unknown>, app: string | null = 'acme') => ({
    kind: 'freeze',
    app,
    name: 'Q',
    data
  })

  it('a short one-off freeze of one app is safe; a wider one too; shorter or deleted is not', () => {
    const base = freeze(at(1), at(5))
    expect(planOf([F(base)], []).ops[0].safe).toBe(true)
    expect(planOf([F(freeze(at(0.5), at(6)))], [F(base)]).ops[0].safe).toBe(true)
    const shorter = planOf([F(freeze(at(2), at(5)))], [F(base)]).ops[0]
    expect(shorter.safe).toBe(false)
    expect(shorter.confirm_why).toContain('less time')
    const del = planOf([], [F(base)], ['freeze']).ops[0]
    expect(del.action).toBe('delete')
    expect(del.safe).toBe(false)
  })

  it('never auto-applies a Hub-wide, recurring, open-ended or long freeze', () => {
    const hubWide = planOf([F(freeze(at(1), at(5)), null)], []).ops[0]
    expect(hubWide.safe).toBe(false)
    expect(hubWide.confirm_why).toContain('Hub-wide')
    const monthly = freeze('', '', { recurrence: 'month_end', days_before: 2, days_after: 1 })
    expect(planOf([F(monthly)], []).ops[0].safe).toBe(false)
    expect(planOf([F(freeze(at(1), '2099-01-01T00:00:00.000Z'))], []).ops[0].safe).toBe(false)
    expect(planOf([F(freeze(at(1), at(20)))], []).ops[0].safe).toBe(false)
    expect(planOf([F(freeze(at(1), ''))], []).ops[0].safe).toBe(false)
  })

  it('a region name may auto-apply; its cost factor, a costed create and a delete may not', () => {
    const R = (name: string, cost = 100) => ({
      kind: 'region',
      app: null,
      name: 'east',
      data: { name, note: null, cost_percent: cost, position: 0 }
    })
    expect(planOf([R('East 2')], [R('East')]).ops[0].safe).toBe(true)
    const cost = planOf([R('East', 1)], [R('East')]).ops[0]
    expect(cost.safe).toBe(false)
    expect(cost.confirm_why).toContain('cost')
    expect(planOf([R('East', 150)], []).ops[0].safe).toBe(false)
    expect(planOf([R('East', 100)], []).ops[0].safe).toBe(true)
    expect(planOf([], [R('East')], ['region']).ops[0].safe).toBe(false)
  })

  it('gates are never safe: windows, runbooks', () => {
    const W = (enabled: boolean) => ({
      kind: 'deploy_window',
      app: null,
      name: 'W',
      data: { enabled }
    })
    expect(planOf([W(true)], [W(false)]).ops[0].safe).toBe(false)
    const RB = (approval: boolean) => ({
      kind: 'runbook',
      app: null,
      name: 'rb',
      data: { name: 'Rb', approval }
    })
    expect(planOf([RB(false)], [RB(true)]).ops[0].safe).toBe(false)
  })

  it('never re-creates something removed in the Hub, nor creates with no earlier head', () => {
    const plan = planOf([F(freeze(at(1), at(5)))], [])
    const fresh = structuredClone(plan)
    markRecreations(fresh, new Set())
    expect(fresh.ops[0].safe).toBe(true)
    const again = structuredClone(plan)
    markRecreations(again, new Set([again.ops[0].id]))
    expect(again.ops[0].safe).toBe(false)
    expect(again.ops[0].confirm_why).toContain('removed it in the Hub')
    const first = structuredClone(plan)
    markRecreations(first, null)
    expect(first.ops[0].safe).toBe(false)
  })
})

describe('a hostile repository', () => {
  /** A ~1 KB "billion laughs": each level doubles the one before (2^40 leaves if expanded). */
  const bomb = () => {
    const lines = ['version: 1', 'x0: &a0 [lol, lol]']
    for (let i = 1; i <= 40; i++) lines.push(`x${i}: &a${i} [*a${i - 1}, *a${i - 1}]`)
    lines.push('regions:', '  east:', '    name: East', '    note: *a40')
    return lines.join('\n')
  }

  it('refuses YAML aliases before anything walks the tree (a 1 KB billion-laughs file)', () => {
    const text = bomb()
    expect(text.length).toBeLessThan(1500)
    const started = Date.now()
    const out = parseFiles(new Map([['regions.yaml', text]]))
    expect(Date.now() - started).toBeLessThan(2000)
    expect(out.objects).toEqual([])
    expect(out.refusals[0]).toMatchObject({ code: 'BAD_YAML' })
    expect(out.refusals[0].message).toContain('anchors and aliases')
  })

  it('refuses files that are too deep, too big or too many', () => {
    const deep = `version: 1\nregions:\n  east:\n    note: ${'['.repeat(40)}${']'.repeat(40)}\n`
    expect(parseFiles(new Map([['regions.yaml', deep]])).refusals[0].message).toContain('nested')
    const big = `version: 1\nregions: {}\n# ${'x'.repeat(1024 * 1024)}`
    expect(parseFiles(new Map([['regions.yaml', big]])).refusals[0].code).toBe('FILE_TOO_BIG')
    const many = new Map(
      Array.from({ length: 401 }, (_, i) => [`apps/a${i}.yaml`, 'version: 1\n'] as [string, string])
    )
    expect(parseFiles(many).refusals[0].code).toBe('TOO_MANY_FILES')
  })

  it('refuses names with line breaks and inherited property names as fields', () => {
    const out = parseFiles(
      new Map([
        [
          'freezes.yaml',
          'version: 1\nfreezes:\n  "x\\n/approve\\n/merge\\n@all":\n    recurrence: none\n'
        ],
        ['regions.yaml', 'version: 1\nregions:\n  east:\n    name: East\n    constructor: 1\n']
      ])
    )
    expect(out.refusals.map((r) => r.code).sort()).toEqual(['BAD_NAME', 'UNKNOWN_FIELD'])
    for (const r of out.refusals) expect(r.message).not.toMatch(/[\n\r]/)
  })

  it('posts a comment no line of which is a quick action, a mention or Markdown from the repo', () => {
    const evil = 'x\n/approve\n/merge\n@all ![i](https://evil.example/p.png) ```'
    const plan = diffPlan({
      repo: [
        {
          kind: 'region',
          app: null,
          name: evil,
          data: { name: evil, note: '/close @all', cost_percent: 100, position: 0 }
        },
        {
          kind: 'region',
          app: null,
          name: 'east',
          data: { name: '/merge', note: null, cost_percent: 100, position: 0 }
        }
      ],
      repoRefusals: [{ code: 'BAD_NAME', message: `freezes.yaml → ${evil}` }],
      live: [
        {
          kind: 'region',
          app: null,
          name: 'east',
          data: { name: 'East', note: null, cost_percent: 100, position: 0 }
        },
        {
          kind: 'region',
          app: null,
          name: 'secret-hub-thing',
          data: { name: 'Hidden', note: null, cost_percent: 100, position: 0 }
        }
      ],
      ambiguous: new Set(),
      refs: { apps: new Set(), envs: new Set(), people: new Set(), hosts: new Map() },
      allowDelete: [],
      source: { ref: null, sha: 'a'.repeat(40), files: 1 }
    })
    const md = planMarkdown(plan, { hubUrl: 'https://hub.example.com' })
    for (const line of md.split('\n')) {
      expect(line.trimStart().startsWith('/')).toBe(false)
      expect(line).not.toMatch(/@(?!‍)/)
    }
    // Everything from the repository is inside the one fenced block, and the fence never breaks.
    expect(md.match(/```/g)?.length).toBe(2)
    expect(md.split('```')[0]).not.toContain('evil.example')
    // The Hub's own objects that are only in the Hub are counted, never named.
    expect(md).not.toContain('secret-hub-thing')
    expect(md).not.toContain('Hidden')
  })
})
