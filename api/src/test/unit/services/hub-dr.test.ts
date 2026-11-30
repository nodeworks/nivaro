import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub disaster recovery (migration 599): the Hub's OWN backups end to end on SQLite — export,
// encryption, restore into a second database, retention, the drill, the standby's write refusal,
// promotion and the fence. The "primary" is the mocked `db`; a standby's database is a second
// in-memory SQLite. No network: the feed and the fence are a fake fetch over the real handlers.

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

const knexFactory = (await import('knex')).default
const { sqliteAfterCreate } = await import('../../../db/sqlite.js')
const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const m542 = await import('../../../db/migrations/542_hub_tables.js')
const m599 = await import('../../../db/migrations/599_hub_dr.js')
const { sealSecret } = await import('../../../services/hub/secrets.js')
const crypto = await import('../../../services/hub/dr/crypto.js')
const dump = await import('../../../services/hub/dr/dump.js')
const { startSelfBackup } = await import('../../../services/hub/dr/backup.js')
const { startDrill } = await import('../../../services/hub/dr/drill.js')
const { memoryDrLock, _resetDrLockForTests } = await import('../../../services/hub/dr/runner.js')
const { readRun, keptBackups } = await import('../../../services/hub/dr/runs.js')
const { saveSettings, readSettings } = await import('../../../services/hub/dr/settings.js')
const roleCache = await import('../../../services/hub/dr/role-cache.js')
const { drRefusal, normalizePath } = await import('../../../services/hub/dr/guard.js')
const state = await import('../../../services/hub/dr/state.js')
const peer = await import('../../../services/hub/dr/peer.js')
const standby = await import('../../../services/hub/dr/standby.js')
const { hubDrTick } = await import('../../../services/hub/dr/tick.js')
const { memoryDataLock } = await import('../../../services/hub/data/lock.js')

const BACKUP_KEY = 'b'.repeat(40)
const ENC_KEY = 'e'.repeat(64)
const TOKEN = 't'.repeat(40)
const ROLE_ADMIN = '11111111-1111-4111-8111-111111111111'
const USER_A = '22222222-2222-4222-8222-222222222222'

async function coreSchema(k: Knex) {
  await k.schema.createTable('nivaro_migrations', (t) => {
    t.increments('id')
    t.string('name')
  })
  await k.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.string('name').notNullable().unique()
  })
  await k.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('email').notNullable().unique()
    t.uuid('role').nullable()
    t.string('status').nullable()
    t.string('entra_oid').nullable()
    t.string('password').nullable()
  })
  await k.schema.createTable('nivaro_policies', (t) => {
    t.increments('id')
    t.uuid('role').notNullable()
    t.string('collection')
  })
  await k.schema.createTable('nivaro_api_keys', (t) => {
    t.increments('id')
    t.string('name')
    t.string('key_hash').notNullable().unique()
    t.uuid('user')
    t.boolean('is_active').notNullable().defaultTo(true)
    t.dateTime('expires_at').nullable()
  })
  await k.schema.createTable('nivaro_settings', (t) => {
    t.increments('id')
    t.string('project_name')
  })
  await k.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id').notNullable()
    t.string('key').notNullable()
    t.text('value')
    t.dateTime('updated_at')
    t.uuid('updated_by').nullable()
    t.unique(['extension_id', 'key'])
  })
  await m542.up(k)
  await m599.up(k)
  // A table a backup leaves out on purpose.
  await k.schema.createTable('nivaro_hub_uptime_samples', (t) => {
    t.increments('id')
    t.integer('environment_id')
  })
  await k('nivaro_migrations').insert([
    { name: '000_base_schema.ts' },
    { name: '542_hub_tables.ts' },
    { name: '599_hub_dr.ts' }
  ])
}

async function seedPrimary() {
  await db('nivaro_roles').insert({ id: ROLE_ADMIN, name: 'Administrator' })
  await db('nivaro_users').insert({
    id: USER_A,
    email: 'ann@example.com',
    role: ROLE_ADMIN,
    status: 'active',
    entra_oid: 'oid-ann'
  })
  await db('nivaro_policies').insert({ id: 7, role: ROLE_ADMIN, collection: '*' })
  await db('nivaro_api_keys').insert({ id: 3, name: 'ci', key_hash: 'hash-ci', user: USER_A })
  await db('nivaro_settings').insert({ id: 1, project_name: 'Hub' })
  await db('nivaro_hub_apps').insert({ id: 41, key: 'efp', name: 'EFP', created_at: new Date() })
  await db('nivaro_hub_drivers').insert({
    id: 5,
    name: 'Swarm A',
    kind: 'docker',
    secret: sealSecret('agent-secret-value'),
    created_at: new Date()
  })
  await db('nivaro_hub_uptime_samples').insert({ environment_id: 1 })
}

const envBefore = { ...process.env }
let dir: string

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = ENC_KEY
  await coreSchema(db)
  await seedPrimary()
})

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = ENC_KEY
  process.env.HUB_BACKUP_KEY = BACKUP_KEY
  process.env.HUB_DR_TOKEN = TOKEN
  delete process.env.HUB_STANDBY
  dir = await mkdtemp(join(tmpdir(), 'hub-dr-'))
  process.env.HUB_SELF_BACKUP_DIRS = dir
  roleCache.setHubDrRole('primary')
  roleCache.setHubDrHeld(false)
  _resetDrLockForTests()
  await db('nivaro_hub_dr_runs').del()
  await db('nivaro_hub_dr_state').del()
  await db('nivaro_extension_settings').where({ key: 'hub_dr_settings' }).del()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

afterAll(async () => {
  process.env = envBefore
  roleCache.setHubDrRole('primary')
})

async function newStandbyDb(): Promise<Knex> {
  const k = knexFactory({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await coreSchema(k)
  return k
}

async function backupNow(): Promise<number> {
  const r = await startSelfBackup({ by: null, via: 'person' }, { lock: memoryDrLock })
  expect(await r.done).toBe('done')
  return r.id
}

describe('the file: encryption and integrity', () => {
  it('opens with the right key and refuses a wrong key, a changed byte and a foreign file', async () => {
    const { payload, manifest } = await dump.exportHub(db, { epoch: 1 })
    const file = crypto.sealBackup(payload, manifest, BACKUP_KEY)
    expect(file.subarray(0, 7).toString()).toBe('NVRHB1\n')
    // The plain payload is not in the file.
    expect(file.includes(Buffer.from('ann@example.com'))).toBe(false)
    expect(crypto.openBackup(file, BACKUP_KEY).payload.equals(payload)).toBe(true)
    expect(() => crypto.openBackup(file, 'x'.repeat(40))).toThrow(
      expect.objectContaining({ code: 'BACKUP_KEY_WRONG' })
    )
    const flipped = Buffer.from(file)
    flipped[flipped.length - 40] ^= 1
    expect(() => crypto.openBackup(flipped, BACKUP_KEY)).toThrow(
      expect.objectContaining({ code: 'BACKUP_DAMAGED' })
    )
    // The manifest outside the ciphertext is bound to it (GCM additional data).
    const text = file.toString('latin1').replace(`"epoch":1`, `"epoch":9`)
    expect(() => crypto.openBackup(Buffer.from(text, 'latin1'), BACKUP_KEY)).toThrow(
      expect.objectContaining({ code: 'BACKUP_DAMAGED' })
    )
    expect(() => crypto.openBackup(Buffer.from('hello'), BACKUP_KEY)).toThrow(
      expect.objectContaining({ code: 'BACKUP_NOT_HUB' })
    )
  })

  it('never uses ENCRYPTION_KEY as the backup key', async () => {
    process.env.HUB_BACKUP_KEY = ENC_KEY
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    await expect(
      startSelfBackup({ by: null, via: 'person' }, { lock: memoryDrLock })
    ).rejects.toMatchObject({
      code: 'BACKUP_KEY_MISSING'
    })
  })
})

describe('what a backup holds, and the round trip', () => {
  it('holds Hub + core tables, leaves the DR tables and raw samples out, and restores them on another database', async () => {
    const { payload, manifest } = await dump.exportHub(db, { epoch: 3 })
    const names = manifest.tables.map((t) => t.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'nivaro_hub_apps',
        'nivaro_hub_drivers',
        'nivaro_users',
        'nivaro_roles'
      ])
    )
    expect(names).not.toContain('nivaro_hub_dr_runs')
    expect(names).not.toContain('nivaro_hub_dr_state')
    expect(names).not.toContain('nivaro_hub_uptime_samples')
    expect(names).not.toContain('nivaro_migrations')
    expect(manifest.excluded.map((e) => e.name)).toContain('nivaro_hub_uptime_samples')
    expect(manifest.epoch).toBe(3)
    expect(manifest.ledger.count).toBe(3)

    const standbyDb = await newStandbyDb()
    try {
      // The standby's own install: a default role with the same name, a local account with the
      // same email, and a stale Hub row the restore must replace.
      await standbyDb('nivaro_roles').insert({
        id: '99999999-9999-4999-8999-999999999999',
        name: 'Administrator'
      })
      await standbyDb('nivaro_users').insert({
        id: '88888888-8888-4888-8888-888888888888',
        email: 'ann@example.com',
        status: 'active',
        entra_oid: 'oid-ann'
      })
      await standbyDb('nivaro_hub_apps').insert({
        id: 1,
        key: 'old',
        name: 'Old',
        created_at: new Date()
      })
      const p = dump.parsePayload(payload)
      dump.assertFits(await dump.fitOf(standbyDb, p), p)
      const report = await dump.restorePayload(standbyDb, p)
      expect([...new Set(report.renamed.map((r) => r.table))].sort()).toEqual([
        'nivaro_roles',
        'nivaro_users'
      ])

      const apps = await standbyDb('nivaro_hub_apps').select('id', 'key')
      expect(apps).toEqual([{ id: 41, key: 'efp' }])
      const drv = await standbyDb('nivaro_hub_drivers').where({ id: 5 }).first()
      // Sealed values stay sealed and still open with the same ENCRYPTION_KEY.
      const { openSecret } = await import('../../../services/hub/secrets.js')
      expect(openSecret(drv.secret)).toBe('agent-secret-value')
      const ann = await standbyDb('nivaro_users').where({ id: USER_A }).first()
      expect(ann).toMatchObject({
        email: 'ann@example.com',
        role: ROLE_ADMIN,
        entra_oid: 'oid-ann'
      })
      const local = await standbyDb('nivaro_users')
        .where({ id: '88888888-8888-4888-8888-888888888888' })
        .first()
      expect(local.email).toMatch(/@local\.invalid$/)
      expect(local.status).toBe('suspended')
      expect(await standbyDb('nivaro_policies').where({ id: 7 }).first()).toMatchObject({
        role: ROLE_ADMIN
      })
      expect(await standbyDb('nivaro_api_keys').where({ id: 3 }).first()).toMatchObject({
        key_hash: 'hash-ci'
      })
      // The table left out keeps the standby's own rows.
      expect(await standbyDb('nivaro_hub_uptime_samples').count({ n: '*' }).first()).toMatchObject({
        n: 0
      })

      // A second restore of the same backup changes nothing (merge, not duplicate).
      await dump.restorePayload(standbyDb, p)
      expect(await standbyDb('nivaro_users').count({ n: '*' }).first()).toMatchObject({ n: 2 })
      expect(await standbyDb('nivaro_hub_apps').count({ n: '*' }).first()).toMatchObject({ n: 1 })
    } finally {
      await standbyDb.destroy()
    }
  })

  it('refuses a backup made by a different set of migrations', async () => {
    const { payload } = await dump.exportHub(db, { epoch: 1 })
    const standbyDb = await newStandbyDb()
    try {
      await standbyDb('nivaro_migrations').insert({ name: '600_newer.ts' })
      const p = dump.parsePayload(payload)
      const fit = await dump.fitOf(standbyDb, p)
      expect(fit.ledger_equal).toBe(false)
      expect(() => dump.assertFits(fit, p)).toThrow(
        expect.objectContaining({ code: 'STANDBY_VERSION_MISMATCH' })
      )
    } finally {
      await standbyDb.destroy()
    }
  })
})

describe('self-backup runs, retention and the drill', () => {
  it('writes the file and its manifest, then keeps only keep_count', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir }, keep_count: 2 }, null)
    const first = await backupNow()
    const run = await readRun(first)
    expect(run).toMatchObject({ status: 'done', kind: 'backup' })
    expect(run?.file_name).toMatch(/^nivaro-hub-backup-\d{8}T\d{6}Z-\d+\.nhb$/)
    expect(run?.sha256).toHaveLength(64)
    expect(run?.manifest?.tables.length).toBeGreaterThan(3)
    expect(JSON.stringify(run?.target)).not.toContain('secret')
    await backupNow()
    await backupNow()
    const files = (await readdir(dir)).filter((f) => f.endsWith('.nhb'))
    expect(files).toHaveLength(2)
    expect(files).not.toContain(run?.file_name)
    expect((await readRun(first))?.deleted_at).not.toBeNull()
    expect(await keptBackups()).toHaveLength(2)
  })

  it('refuses a folder outside HUB_SELF_BACKUP_DIRS', async () => {
    await expect(
      saveSettings({ target: { kind: 'dir', path: '/etc' } }, null)
    ).rejects.toMatchObject({
      code: 'DIR_NOT_ALLOWED'
    })
  })

  it('a second run while one holds the lock is DR_BUSY', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    const a = await startSelfBackup({ by: null, via: 'person' }, { lock: memoryDrLock })
    await expect(
      startSelfBackup({ by: null, via: 'person' }, { lock: memoryDrLock })
    ).rejects.toMatchObject({ code: 'DR_BUSY' })
    await a.done
  })

  it('drills the newest backup into a scratch database and opens its sealed values', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    await backupNow()
    const d = await startDrill({ by: null, via: 'person' }, { lock: memoryDrLock })
    expect(await d.done).toBe('done')
    const run = await readRun(d.id)
    expect(run?.result).toMatchObject({
      scratch: { restored: true },
      sealed: { tried: 1, opened: 1 },
      problems: []
    })
  })

  it('a drill fails, and says why, when the sealed values do not open with this ENCRYPTION_KEY', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    await backupNow()
    process.env.ENCRYPTION_KEY = 'f'.repeat(64)
    const d = await startDrill({ by: null, via: 'person' }, { lock: memoryDrLock })
    expect(await d.done).toBe('failed')
    const run = await readRun(d.id)
    expect(run?.error).toMatch(/did not open/)
  })

  it('the tick starts a due scheduled backup on a primary', async () => {
    await saveSettings(
      { target: { kind: 'dir', path: dir }, enabled: true, schedule: '0 * * * *' },
      null
    )
    await db('nivaro_extension_settings')
      .where({ key: 'hub_dr_settings' })
      .update({ updated_at: new Date(Date.now() - 2 * 3600_000) })
    const r = await hubDrTick({ env: process.env })
    expect(r.role).toBe('primary')
    expect(r.started.map((s) => s.kind)).toEqual(['backup'])
    const again = await hubDrTick({ env: process.env })
    expect(again.started).toEqual([])
  })
})

describe('standby and fenced Hubs refuse writes, machine endpoints and jobs', () => {
  it('a primary refuses nothing', () => {
    roleCache.setHubDrRole('primary')
    expect(drRefusal('POST', '/api/hub/apps')).toBeNull()
    expect(roleCache.hubDrJobAllowed('hub-fleet-check')).toBe(true)
  })

  it('a standby reads, signs in and runs its recovery routes only', () => {
    roleCache.setHubDrRole('standby')
    expect(drRefusal('POST', '/api/hub/apps')).toMatchObject({ code: 'HUB_STANDBY', status: 503 })
    expect(drRefusal('PATCH', '/api/hub/environments/3')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('POST', '/api/graphql')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('GET', '/api/hub/apps')).toBeNull()
    expect(drRefusal('POST', '/api/auth/logout')).toBeNull()
    expect(drRefusal('POST', '/api/hub/dr/standby/promote')).toBeNull()
    // Apps must see the Hub as down: they sign in directly and keep their tenant list.
    expect(drRefusal('GET', '/api/hub/oidc/ping?client_id=x')).toMatchObject({
      code: 'HUB_STANDBY'
    })
    expect(drRefusal('POST', '/api/hub/oidc/token')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('POST', '/api/hub/app-link/signins')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('GET', '/api/hub/shared/main/tenants')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(roleCache.hubDrJobAllowed('hub-data-tick')).toBe(false)
    expect(roleCache.hubDrJobAllowed('hub-dr-tick')).toBe(true)
  })

  it('a fenced Hub refuses the same way', () => {
    roleCache.setHubDrRole('fenced')
    expect(drRefusal('DELETE', '/api/hub/apps/41')).toMatchObject({ code: 'HUB_FENCED' })
    expect(roleCache.hubDrJobAllowed('hub-releases-tick')).toBe(false)
  })

  it('the role follows HUB_STANDBY and the stored override', async () => {
    const env = { ...process.env, HUB_STANDBY: 'https://hub.example.com' }
    expect(await state.refreshRole(env)).toBe('standby')
    await state.patchState({ override: 'promoted' })
    expect(await state.refreshRole(env)).toBe('primary')
    // HUB_STANDBY dropped at the next deploy: the promotion is permanent, the override cleared.
    expect(await state.refreshRole({ ...process.env })).toBe('primary')
    expect((await state.readState()).override).toBeNull()
    expect(await state.refreshRole(env)).toBe('standby')
  })
})

/** The primary's real handlers behind a fake network. */
function fakeNetwork(o: { down?: boolean; fenceAnswer?: (body: unknown) => unknown } = {}) {
  const calls: string[] = []
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push(`${init.method ?? 'GET'} ${url}`)
    if (o.down) throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' })
    const auth = (init.headers as Record<string, string>)?.Authorization
    if (auth !== `Bearer ${TOKEN}`) return new Response('no', { status: 401 })
    const u = new URL(url)
    if (u.pathname === '/api/hub/dr/feed')
      return Response.json({ ...(await peer.feedAnswer()), role: 'primary', epoch: 1 })
    const m = /^\/api\/hub\/dr\/feed\/backups\/(\d+)$/.exec(u.pathname)
    if (m) return new Response(new Uint8Array((await peer.feedFile(Number(m[1]))).file))
    if (u.pathname === '/api/hub/dr/feed/fence')
      return Response.json(
        o.fenceAnswer
          ? o.fenceAnswer(JSON.parse(String(init.body)))
          : { fenced: true, epoch: JSON.parse(String(init.body)).epoch }
      )
    if (u.pathname === '/api/hub/dr/peer') return Response.json({ role: 'primary', epoch: 1 })
    return new Response('?', { status: 404 })
  }
  return { fetch: fetchImpl as never, calls }
}

describe('the standby keeps itself restored', () => {
  it('pulls the newest backup over the feed, restores it, then stays up to date', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    await backupNow()
    const net = fakeNetwork()
    const env = {
      ...process.env,
      HUB_STANDBY: 'https://hub-primary.example.com',
      PUBLIC_URL: 'https://hub-standby.example.com'
    }
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      const out = await standby.syncStandby({
        fetch: net.fetch,
        env,
        knex: standbyDb,
        lock: memoryDrLock
      })
      expect(out.state).toBe('restored')
      expect(await standbyDb('nivaro_hub_apps').pluck('key')).toEqual(['efp'])
      const s = await state.readState()
      expect(s.restored_name).toMatch(/\.nhb$/)
      expect(s.primary_down_since).toBeNull()
      const again = await standby.syncStandby({
        fetch: net.fetch,
        env,
        knex: standbyDb,
        lock: memoryDrLock
      })
      expect(again.state).toBe('up_to_date')
      expect(net.calls.filter((c) => c.includes('/feed/backups/'))).toHaveLength(1)
    } finally {
      await standbyDb.destroy()
    }
  })

  it('reads a folder of backup files when there is no primary to ask', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    await backupNow()
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      const out = await standby.syncStandby({
        env: { ...process.env, HUB_STANDBY: dir },
        knex: standbyDb,
        lock: memoryDrLock
      })
      expect(out.state).toBe('restored')
      expect(await standbyDb('nivaro_hub_drivers').pluck('name')).toEqual(['Swarm A'])
    } finally {
      await standbyDb.destroy()
    }
  })

  it('a damaged file is never restored and the previous copy stays', async () => {
    roleCache.setHubDrRole('standby')
    await writeFile(
      join(dir, 'nivaro-hub-backup-20991231T000000Z-1.nhb'),
      Buffer.from('NVRHB1\n{}\nxx')
    )
    const standbyDb = await newStandbyDb()
    try {
      await standbyDb('nivaro_hub_apps').insert({
        id: 1,
        key: 'kept',
        name: 'Kept',
        created_at: new Date()
      })
      const out = await standby.syncStandby({
        env: { ...process.env, HUB_STANDBY: dir },
        knex: standbyDb,
        lock: memoryDrLock
      })
      expect(out).toMatchObject({ state: 'failed', code: 'BACKUP_DAMAGED' })
      expect(await standbyDb('nivaro_hub_apps').pluck('key')).toEqual(['kept'])
    } finally {
      await standbyDb.destroy()
    }
  })
})

describe('promotion and the fence', () => {
  const env = () => ({
    ...process.env,
    HUB_STANDBY: 'https://hub-primary.example.com',
    HUB_URL: 'https://hub.example.com',
    PUBLIC_URL: 'https://hub-standby.example.com'
  })

  it('fences a primary that answers, then takes over with a newer epoch', async () => {
    roleCache.setHubDrRole('standby')
    const net = fakeNetwork()
    const plan = await standby.planPromotion({ fetch: net.fetch, env: env() })
    expect(plan.fence_modes).toEqual(['call'])
    expect(plan.confirm_word).toBe('hub.example.com')
    expect(plan.new_epoch).toBe(2)
    await expect(
      standby.promote(
        {
          plan_hash: 'x',
          confirm: 'hub.example.com',
          fence: 'call',
          checklist: { old_stopped: true, not_restarted: true, outside_systems: true }
        },
        null,
        {
          fetch: net.fetch,
          env: env()
        }
      )
    ).rejects.toMatchObject({ code: 'PLAN_CHANGED' })
    await expect(
      standby.promote(
        {
          plan_hash: plan.plan_hash,
          confirm: 'nope',
          fence: 'call',
          checklist: { old_stopped: true, not_restarted: true, outside_systems: true }
        },
        null,
        {
          fetch: net.fetch,
          env: env()
        }
      )
    ).rejects.toMatchObject({ code: 'CONFIRM_MISMATCH' })
    const out = await standby.promote(
      {
        plan_hash: plan.plan_hash,
        confirm: 'hub.example.com',
        fence: 'call',
        checklist: { old_stopped: true, not_restarted: true, outside_systems: true }
      },
      null,
      { fetch: net.fetch, env: env() }
    )
    expect(out).toMatchObject({ epoch: 2, fence: 'call' })
    expect(net.calls).toContain('POST https://hub-primary.example.com/api/hub/dr/feed/fence')
    expect(roleCache.hubDrRoleSync()).toBe('primary')
    expect(await state.readState()).toMatchObject({ override: 'promoted', epoch: 2 })
    expect((await readRun(out.run))?.result).toMatchObject({ fence: 'call', epoch: 2 })
  })

  it('a primary that does not confirm the fence leaves the standby a standby', async () => {
    roleCache.setHubDrRole('standby')
    const net = fakeNetwork({ fenceAnswer: () => ({ fenced: false }) })
    const plan = await standby.planPromotion({ fetch: net.fetch, env: env() })
    await expect(
      standby.promote(
        {
          plan_hash: plan.plan_hash,
          confirm: 'hub.example.com',
          fence: 'call',
          checklist: { old_stopped: true, not_restarted: true, outside_systems: true }
        },
        null,
        { fetch: net.fetch, env: env() }
      )
    ).rejects.toMatchObject({ code: 'FENCE_FAILED' })
    expect(roleCache.hubDrRoleSync()).toBe('standby')
    expect((await state.readState()).override).toBeNull()
  })

  it('a primary that is down must stay down 10 minutes, and the checklist must be ticked', async () => {
    roleCache.setHubDrRole('standby')
    const net = fakeNetwork({ down: true })
    const early = await standby.planPromotion({ fetch: net.fetch, env: env() })
    expect(early.fence_modes).toEqual([])
    expect(early.down_blocked).toMatch(/10 minutes/)
    await state.patchState({ primary_down_since: new Date(Date.now() - 11 * 60_000).toISOString() })
    const plan = await standby.planPromotion({ fetch: net.fetch, env: env() })
    expect(plan.fence_modes).toEqual(['down'])
    await expect(
      standby.promote(
        {
          plan_hash: plan.plan_hash,
          confirm: 'hub.example.com',
          fence: 'down',
          checklist: { old_stopped: true }
        },
        null,
        { fetch: net.fetch, env: env() }
      )
    ).rejects.toMatchObject({ code: 'CHECKLIST_INCOMPLETE' })
    const out = await standby.promote(
      {
        plan_hash: plan.plan_hash,
        confirm: 'hub.example.com',
        fence: 'down',
        checklist: { old_stopped: true, not_restarted: true, outside_systems: true }
      },
      null,
      { fetch: net.fetch, env: env() }
    )
    expect(out.fence).toBe('down')
    expect(roleCache.hubDrRoleSync()).toBe('primary')
  })

  it('a primary fenced by a newer epoch refuses writes; an older epoch cannot fence it', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ epoch: 3 })
    await expect(peer.fenceSelf({ epoch: 2 })).rejects.toMatchObject({ code: 'STALE_EPOCH' })
    expect(await peer.fenceSelf({ epoch: 4, note: 'promoted' })).toMatchObject({
      fenced: true,
      epoch: 4
    })
    expect(roleCache.hubDrRoleSync()).toBe('fenced')
    expect(drRefusal('POST', '/api/hub/environments/1/promote/start')).toMatchObject({
      code: 'HUB_FENCED'
    })
    // The same fence again is fine (the standby may retry).
    expect(await peer.fenceSelf({ epoch: 4 })).toMatchObject({ fenced: true, epoch: 4 })
    await peer.liftFence(null)
    expect(roleCache.hubDrRoleSync()).toBe('primary')
  })

  it('self-fence: a primary whose standby answers primary with a newer epoch fences itself', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ epoch: 1, peer_origin: 'https://hub-standby.example.com' })
    const fetchImpl = (async () => Response.json({ role: 'primary', epoch: 2 })) as never
    expect(await peer.peerCheck({ fetch: fetchImpl, env: process.env })).toBe('fenced')
    expect(roleCache.hubDrRoleSync()).toBe('fenced')
    const r = await hubDrTick({ env: process.env })
    expect(r.role).toBe('fenced')
    expect(r.started).toEqual([])
  })

  it('the feed only opens with the token', () => {
    expect(peer.bearerOk(`Bearer ${TOKEN}`)).toBe(true)
    expect(peer.bearerOk(`Bearer ${'u'.repeat(40)}`)).toBe(false)
    expect(peer.bearerOk(undefined)).toBe(false)
    expect(peer.bearerOk(`Bearer ${TOKEN}`, { HUB_DR_TOKEN: 'short' })).toBe(false)
  })
})

describe('settings', () => {
  it('needs a target before the schedule goes on, and masks the S3 key', async () => {
    await expect(saveSettings({ enabled: true }, null)).rejects.toMatchObject({
      code: 'BAD_SETTINGS'
    })
    const s = await saveSettings(
      {
        target: { kind: 's3', bucket: 'hub-backups', prefix: 'dr', region: 'eu-west-1' },
        target_secret: { access_key_id: 'AKIA1', secret_access_key: 'shh' },
        enabled: true
      },
      null
    )
    expect(s.target_secret).not.toContain('shh')
    const { publicSettings } = await import('../../../services/hub/dr/settings.js')
    expect(publicSettings(await readSettings()).target_secret).toBe('••••••')
    await expect(saveSettings({ schedule: '*/5 * * * *' }, null)).rejects.toMatchObject({
      code: 'BAD_SCHEDULE'
    })
  })
})

describe('review fixes: an authoritative restore', () => {
  it('a key revoked, a policy and a role removed on the primary are gone on the standby after the next restore; local rows go too', async () => {
    const { payload } = await dump.exportHub(db, { epoch: 1 })
    const first = dump.parsePayload(payload)
    const standbyDb = await newStandbyDb()
    try {
      // The standby's own install: a key and a person the primary never had.
      await standbyDb('nivaro_users').insert({
        id: '77777777-7777-4777-8777-777777777777',
        email: 'local@standby.example.com',
        status: 'active',
        password: 'hash'
      })
      await standbyDb('nivaro_api_keys').insert({
        id: 90,
        name: 'local',
        key_hash: 'hash-local',
        user: '77777777-7777-4777-8777-777777777777'
      })
      const r1 = await dump.restorePayload(standbyDb, first)
      expect(await standbyDb('nivaro_api_keys').pluck('id')).toEqual([3])
      const local = await standbyDb('nivaro_users')
        .where({ id: '77777777-7777-4777-8777-777777777777' })
        .first()
      expect(local).toMatchObject({ status: 'suspended', password: null })
      expect(local.email).toMatch(/@local\.invalid$/)
      expect(r1.removed).toEqual(
        expect.arrayContaining([
          { table: 'nivaro_api_keys', count: 1, how: 'deleted' },
          { table: 'nivaro_users', count: 1, how: 'disabled' }
        ])
      )

      // On the primary: key 3 revoked, policy 7 and a second role removed.
      await standbyDb('nivaro_roles').insert({
        id: '66666666-6666-4666-8666-666666666666',
        name: 'Auditors'
      })
      const second: typeof first = JSON.parse(JSON.stringify(first))
      second.tables.nivaro_api_keys.rows = []
      second.tables.nivaro_policies.rows = []
      await dump.restorePayload(standbyDb, second)
      expect(await standbyDb('nivaro_api_keys').count({ n: '*' }).first()).toMatchObject({ n: 0 })
      expect(await standbyDb('nivaro_policies').count({ n: '*' }).first()).toMatchObject({ n: 0 })
      expect(await standbyDb('nivaro_roles').pluck('id')).toEqual([ROLE_ADMIN])
      // The primary's own people stay as they are.
      expect(await standbyDb('nivaro_users').where({ id: USER_A }).first()).toMatchObject({
        status: 'active',
        email: 'ann@example.com'
      })
    } finally {
      await standbyDb.destroy()
    }
  })

  it('a key revoked on the primary is gone on the standby after the next pull', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    const t0 = Date.now() - 3600_000
    const at = (s: number) => () => new Date(t0 + s * 1000)
    const b1 = await startSelfBackup(
      { by: null, via: 'person' },
      { lock: memoryDrLock, now: at(0) }
    )
    await b1.done
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      const env = { ...process.env, HUB_STANDBY: dir }
      expect((await standby.syncStandby({ env, knex: standbyDb, lock: memoryDrLock })).state).toBe(
        'restored'
      )
      expect(await standbyDb('nivaro_api_keys').pluck('id')).toEqual([3])
      roleCache.setHubDrRole('primary')
      await db('nivaro_api_keys').where({ id: 3 }).del()
      try {
        const b2 = await startSelfBackup(
          { by: null, via: 'person' },
          { lock: memoryDrLock, now: at(60) }
        )
        await b2.done
        roleCache.setHubDrRole('standby')
        expect(
          (await standby.syncStandby({ env, knex: standbyDb, lock: memoryDrLock })).state
        ).toBe('restored')
        expect(await standbyDb('nivaro_api_keys').count({ n: '*' }).first()).toMatchObject({
          n: 0
        })
      } finally {
        await db('nivaro_api_keys').insert({ id: 3, name: 'ci', key_hash: 'hash-ci', user: USER_A })
      }
    } finally {
      await standbyDb.destroy()
    }
  })
})

describe('review fixes: odd paths on a standby', () => {
  it('normalises encoded, doubled, cased and dotted spellings', () => {
    expect(normalizePath('/api/hub/oidc%2Fping?x=1')).toBe('/api/hub/oidc/ping')
    expect(normalizePath('/api//HUB///oidc/ping')).toBe('/api/hub/oidc/ping')
    expect(normalizePath('/api/hub/oidc./ping')).toBe('/api/hub/oidc/ping')
    expect(normalizePath('/api/hub/%252Foidc/ping')).toBe('/api/hub/oidc/ping')
    expect(normalizePath('/api/auth/../hub/apps')).toBe('/api/hub/apps')
    expect(normalizePath('/api\\hub\\app-link\\signins')).toBe('/api/hub/app-link/signins')
  })

  it('refuses machine endpoints and writes whatever the spelling', () => {
    roleCache.setHubDrRole('standby')
    for (const u of [
      '/api/hub/oidc%2Fping',
      '/api//hub/oidc/ping',
      '/API/HUB/OIDC/token',
      '/api/hub/oidc./ping',
      '/api/hub/app-link%2Fsignins',
      '/api/hub/shared/main/tenants/',
      '/api/hub/shared/main%2Ftenants'
    ])
      expect(drRefusal('GET', u), u).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('POST', '/api/auth/../hub/apps')).toMatchObject({ code: 'HUB_STANDBY' })
    expect(drRefusal('POST', '/api/auth%2F..%2Fhub/apps')).toMatchObject({ code: 'HUB_STANDBY' })
    // The routed template decides too: an allowed-looking URL on another route is refused.
    expect(drRefusal('POST', '/api/hub/dr/x', '/api/hub/apps')).toMatchObject({
      code: 'HUB_STANDBY'
    })
    expect(drRefusal('GET', '/api/hub/x', '/api/hub/oidc/ping')).toMatchObject({
      code: 'HUB_STANDBY'
    })
    expect(drRefusal('POST', '/api/hub/dr/standby/promote', '/api/hub/dr/standby/promote')).toBe(
      null
    )
  })
})

describe('review fixes: no rollback by rename or replay', () => {
  async function twoBackups() {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    const t0 = Date.now() - 3600_000
    const b1 = await startSelfBackup(
      { by: null, via: 'person' },
      { lock: memoryDrLock, now: () => new Date(t0) }
    )
    await b1.done
    const b2 = await startSelfBackup(
      { by: null, via: 'person' },
      { lock: memoryDrLock, now: () => new Date(t0 + 120_000) }
    )
    await b2.done
    return [(await readRun(b1.id)) as DrRunT, (await readRun(b2.id)) as DrRunT]
  }
  type DrRunT = NonNullable<Awaited<ReturnType<typeof readRun>>>

  it('an older backup renamed to look newest is refused and the copy stays', async () => {
    const [old, cur] = await twoBackups()
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      const env = { ...process.env, HUB_STANDBY: dir }
      const out = await standby.syncStandby({ env, knex: standbyDb, lock: memoryDrLock })
      expect(out).toMatchObject({ state: 'restored', name: cur.file_name })
      // The older file under a newer name, with a matching sidecar.
      const { readFile } = await import('node:fs/promises')
      const bytes = await readFile(join(dir, String(old.file_name)))
      const fake = 'nivaro-hub-backup-20991231T000000Z-999.nhb'
      await writeFile(join(dir, fake), bytes)
      await writeFile(
        join(dir, fake.replace('.nhb', '.json')),
        JSON.stringify({ file: fake, sha256: crypto.sha256Hex(bytes) })
      )
      const again = await standby.syncStandby({ env, knex: standbyDb, lock: memoryDrLock })
      expect(again).toMatchObject({ state: 'failed', code: 'BACKUP_DAMAGED' })
      expect((await state.readState()).restored_name).toBe(cur.file_name)
    } finally {
      await standbyDb.destroy()
    }
  })

  it('a replayed older backup and a file without its checksum are never restored', async () => {
    const [old, cur] = await twoBackups()
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      const { readFile } = await import('node:fs/promises')
      const curBytes = await readFile(join(dir, String(cur.file_name)))
      await standby.restoreFile(curBytes, String(cur.file_name), {
        knex: standbyDb,
        sha256: cur.sha256,
        env: { ...process.env, HUB_STANDBY: dir }
      })
      const oldBytes = await readFile(join(dir, String(old.file_name)))
      await expect(
        standby.restoreFile(oldBytes, String(old.file_name), {
          knex: standbyDb,
          sha256: old.sha256,
          env: { ...process.env, HUB_STANDBY: dir }
        })
      ).rejects.toMatchObject({ code: 'STALE_BACKUP' })
      await expect(
        standby.restoreFile(curBytes, String(cur.file_name), { knex: standbyDb, sha256: null })
      ).rejects.toMatchObject({ code: 'BACKUP_DAMAGED' })
      // The feed only offers what is strictly newer: the same backup again is up to date.
      const net = fakeNetwork()
      const feedOut = await standby.syncStandby({
        fetch: net.fetch,
        env: { ...process.env, HUB_STANDBY: 'https://hub-primary.example.com' },
        knex: standbyDb,
        lock: memoryDrLock
      })
      expect(feedOut.state).toBe('up_to_date')
    } finally {
      await standbyDb.destroy()
    }
  })
})

describe('review 2: promotion holds the new primary and interrupts copied runs', () => {
  const env = () => ({
    ...process.env,
    HUB_STANDBY: 'https://hub-primary.example.com',
    HUB_URL: 'https://hub.example.com',
    PUBLIC_URL: 'https://hub-standby.example.com'
  })
  const ALL = { old_stopped: true, not_restarted: true, outside_systems: true }

  it('marks copied open runs interrupted, starts on hold (no jobs, no boot heals) until released', async () => {
    if (!(await db.schema.hasTable('nivaro_hub_scale_runs')))
      await db.schema.createTable('nivaro_hub_scale_runs', (t) => {
        t.increments('id')
        t.string('status')
        t.dateTime('heartbeat_at').nullable()
        t.string('error', 1000).nullable()
      })
    await db('nivaro_hub_scale_runs').del()
    await db('nivaro_hub_scale_runs').insert([
      { status: 'running', heartbeat_at: new Date() },
      { status: 'success' }
    ])
    roleCache.setHubDrRole('standby')
    const net = fakeNetwork()
    const plan = await standby.planPromotion({ fetch: net.fetch, env: env() })
    // Every mode needs the checklist now.
    await expect(
      standby.promote(
        { plan_hash: plan.plan_hash, confirm: 'hub.example.com', fence: 'call' },
        null,
        { fetch: net.fetch, env: env(), lock: memoryDrLock }
      )
    ).rejects.toMatchObject({ code: 'CHECKLIST_INCOMPLETE' })
    const out = await standby.promote(
      { plan_hash: plan.plan_hash, confirm: 'hub.example.com', fence: 'call', checklist: ALL },
      null,
      { fetch: net.fetch, env: env(), lock: memoryDrLock }
    )
    expect(out.interrupted).toEqual([
      { table: 'nivaro_hub_scale_runs', label: 'scaling runs', count: 1 }
    ])
    expect(await db('nivaro_hub_scale_runs').orderBy('id').pluck('status')).toEqual([
      'interrupted',
      'success'
    ])
    expect(roleCache.hubDrRoleSync()).toBe('primary')
    expect(roleCache.hubDrHeldSync()).toBe(true)
    expect(roleCache.hubDrJobAllowed('hub-releases-tick')).toBe(false)
    expect(roleCache.hubDrJobAllowed('hub-dr-tick')).toBe(true)
    const r = await hubDrTick({ env: env() })
    expect(r.started).toEqual([])
    await state.patchState({ held_at: null })
    await state.refreshRole(env())
    expect(roleCache.hubDrJobAllowed('hub-releases-tick')).toBe(true)
    await db.schema.dropTable('nivaro_hub_scale_runs')
  })

  it('a held primary picks no run up at boot', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ held_at: new Date().toISOString() })
    expect(await state.primaryAtBoot()).toBe(false)
    await state.patchState({ held_at: null })
    expect(await state.primaryAtBoot()).toBe(true)
  })

  it('a promotion waits for a running restore (one recovery run at a time)', async () => {
    roleCache.setHubDrRole('standby')
    const token = await memoryDrLock.take()
    try {
      await expect(
        standby.promote({}, null, { env: env(), lock: memoryDrLock })
      ).rejects.toMatchObject({ code: 'DR_BUSY' })
    } finally {
      await memoryDrLock.release(String(token))
    }
  })

  it('a restore that finds the Hub promoted meanwhile writes nothing', async () => {
    await saveSettings({ target: { kind: 'dir', path: dir } }, null)
    const id = await backupNow()
    const run = await readRun(id)
    roleCache.setHubDrRole('standby')
    const standbyDb = await newStandbyDb()
    try {
      await standbyDb('nivaro_hub_apps').insert({
        id: 1,
        key: 'kept',
        name: 'Kept',
        created_at: new Date()
      })
      await standbyDb('nivaro_hub_dr_state').insert({ id: 1, epoch: 2, override: 'promoted' })
      const { readFile } = await import('node:fs/promises')
      const bytes = await readFile(join(dir, String(run?.file_name)))
      await expect(
        standby.restoreFile(bytes, String(run?.file_name), {
          knex: standbyDb,
          sha256: run?.sha256,
          env: { ...process.env, HUB_STANDBY: dir }
        })
      ).rejects.toMatchObject({ code: 'NOT_STANDBY' })
      expect(await standbyDb('nivaro_hub_apps').pluck('key')).toEqual(['kept'])
    } finally {
      await standbyDb.destroy()
    }
  })

  it('folder mode: "down" needs the typed sentence as well as the checklist', async () => {
    roleCache.setHubDrRole('standby')
    const fenv = { ...env(), HUB_STANDBY: dir }
    const plan = await standby.planPromotion({ env: fenv })
    expect(plan.fence_modes).toEqual(['down'])
    expect(plan.gone_phrase).toBe('the old Hub is gone')
    await expect(
      standby.promote(
        { plan_hash: plan.plan_hash, confirm: 'hub.example.com', fence: 'down', checklist: ALL },
        null,
        { env: fenv, lock: memoryDrLock }
      )
    ).rejects.toMatchObject({ code: 'CHECKLIST_INCOMPLETE' })
    const out = await standby.promote(
      {
        plan_hash: plan.plan_hash,
        confirm: 'hub.example.com',
        fence: 'down',
        checklist: ALL,
        gone: 'The old Hub is gone'
      },
      null,
      { env: fenv, lock: memoryDrLock }
    )
    expect(out.fence).toBe('down')
  })
})

describe('review 2: fail closed, fenced runs stop, split brain', () => {
  it('an unknown role refuses writes and jobs; the stored role opens it', async () => {
    roleCache.setHubDrRole('unknown')
    expect(drRefusal('POST', '/api/hub/apps')).toMatchObject({ code: 'HUB_STARTING' })
    expect(drRefusal('GET', '/api/hub/oidc/ping')).toMatchObject({ code: 'HUB_STARTING' })
    expect(roleCache.hubDrJobAllowed('hub-data-tick')).toBe(false)
    expect(roleCache.hubDrRunsStopped()).toBe(true)
    expect(await state.refreshRole({ ...process.env })).toBe('primary')
    expect(drRefusal('POST', '/api/hub/apps')).toBeNull()
  })

  it('a fenced Hub’s runs lose their lock at the next renewal', async () => {
    const token = (await memoryDataLock.take(9)) as string
    expect(await memoryDataLock.renew(9, token)).toBe(true)
    roleCache.setHubDrRole('fenced')
    expect(await memoryDataLock.renew(9, token)).toBe(false)
    roleCache.setHubDrRole('primary')
    await memoryDataLock.release(9, token)
  })

  it('a peer answering primary with a lower epoch raises split brain and is told to fence itself', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ epoch: 3, peer_origin: 'https://hub-old.example.com' })
    const calls: string[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method ?? 'GET'} ${url}`)
      if (url.endsWith('/api/hub/dr/peer')) return Response.json({ role: 'primary', epoch: 2 })
      return Response.json({ fenced: true, epoch: 3 })
    }) as never
    expect(await peer.peerCheck({ fetch: fetchImpl, env: process.env })).toBe('split_brain')
    expect(calls).toContain('POST https://hub-old.example.com/api/hub/dr/feed/fence')
    expect((await state.readState()).split_brain_at).not.toBeNull()
    expect(roleCache.hubDrRoleSync()).toBe('primary')
  })
})

describe('review 2: restore liveness and scrubbed errors', () => {
  it('with foreign keys ON: a local role other rows point at is kept, swapped names restore', async () => {
    const { payload } = await dump.exportHub(db, { epoch: 1 })
    const p = dump.parsePayload(payload)
    const standbyDb = await newStandbyDb()
    try {
      const fk = (await standbyDb.raw('PRAGMA foreign_keys')) as Array<{ foreign_keys: number }>
      expect(fk[0].foreign_keys).toBe(1)
      await standbyDb.schema.createTable('nivaro_tree_permissions', (t) => {
        t.increments('id')
        t.uuid('role').notNullable().references('id').inTable('nivaro_roles')
      })
      const LOCAL = '55555555-5555-4555-8555-555555555555'
      await standbyDb('nivaro_roles').insert({ id: LOCAL, name: 'Local editors' })
      await standbyDb('nivaro_tree_permissions').insert({ role: LOCAL })
      // Two roles whose names the primary swapped.
      const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const Bid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      await standbyDb('nivaro_roles').insert([
        { id: A, name: 'Second' },
        { id: Bid, name: 'First' }
      ])
      const t = p.tables.nivaro_roles
      const idAt = t.columns.indexOf('id')
      const nameAt = t.columns.indexOf('name')
      const row = (id: string, name: string) => {
        const r = new Array(t.columns.length).fill(null)
        r[idAt] = id
        r[nameAt] = name
        return r
      }
      t.rows.push(row(A, 'First'), row(Bid, 'Second'))
      const report = await dump.restorePayload(standbyDb, p)
      expect(await standbyDb('nivaro_roles').where({ id: A }).first()).toMatchObject({
        name: 'First'
      })
      expect(await standbyDb('nivaro_roles').where({ id: Bid }).first()).toMatchObject({
        name: 'Second'
      })
      const kept = await standbyDb('nivaro_roles').where({ id: LOCAL }).first()
      expect(kept.name).toMatch(/^Standby-local role/)
      expect(report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ table: 'nivaro_roles', id: LOCAL })])
      )
    } finally {
      await standbyDb.destroy()
    }
  })

  it('a refused write names the table and code, never a value', async () => {
    const { payload } = await dump.exportHub(db, { epoch: 1 })
    const p = dump.parsePayload(payload)
    const t = p.tables.nivaro_api_keys
    const r = new Array(t.columns.length).fill(null)
    r[t.columns.indexOf('id')] = 77
    r[t.columns.indexOf('name')] = 'SECRET-VALUE-XYZ'
    // key_hash NOT NULL: the insert is refused.
    t.rows.push(r)
    const standbyDb = await newStandbyDb()
    try {
      const err = await dump.restorePayload(standbyDb, p).catch((e) => e)
      expect(err).toMatchObject({ code: 'RESTORE_FAILED' })
      expect(String(err.message)).toContain('nivaro_api_keys')
      expect(String(err.message)).not.toContain('SECRET-VALUE-XYZ')
      expect(JSON.stringify(err.extra)).not.toContain('SECRET-VALUE-XYZ')
    } finally {
      await standbyDb.destroy()
    }
  })

  it('pulls that keep failing count up and are said', async () => {
    roleCache.setHubDrRole('standby')
    await writeFile(join(dir, 'nivaro-hub-backup-20991231T000000Z-1.nhb'), Buffer.from('x'))
    const env = { ...process.env, HUB_STANDBY: dir }
    for (let i = 0; i < standby.DR_FAIL_ALERT; i++)
      expect((await standby.syncStandby({ env, lock: memoryDrLock })).state).toBe('failed')
    expect((await state.readState()).fail_streak).toBe(standby.DR_FAIL_ALERT)
  })
})

describe('re-review: the peer check reaches the operator’s own address; kept credentials are revoked', () => {
  it('a private-address peer the operator configured is asked with a plain fetch', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ epoch: 1, peer_origin: null })
    const seen: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url)
      return Response.json({ role: 'standby', epoch: 1 })
    })
    try {
      const env = { ...process.env, HUB_DR_PEER: 'https://10.20.30.40' }
      expect(await peer.peerCheck({ env })).toBe('ok')
      expect(seen).toEqual(['https://10.20.30.40/api/hub/dr/peer'])
      expect((await state.readState()).peer_error).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a private address only LEARNED from a pull is refused by the SSRF guard, and the error is kept', async () => {
    roleCache.setHubDrRole('primary')
    await state.patchState({ epoch: 1, peer_origin: 'https://10.20.30.41' })
    const seen: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url)
      return Response.json({ role: 'standby', epoch: 1 })
    })
    try {
      const env = { ...process.env }
      delete env.HUB_DR_PEER
      delete env.SSRF_ALLOW_HOSTS
      expect(await peer.peerCheck({ env })).toBe('unreachable')
      expect(seen).toEqual([])
      expect((await state.readState()).peer_error).toMatch(/10\.20\.30\.41/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('a local-only API key another row points at is revoked, never kept live', async () => {
    const { payload } = await dump.exportHub(db, { epoch: 1 })
    const p = dump.parsePayload(payload)
    const standbyDb = await newStandbyDb()
    try {
      await standbyDb.schema.createTable('nivaro_api_key_uses', (t) => {
        t.increments('id')
        t.integer('key').notNullable().references('id').inTable('nivaro_api_keys')
      })
      await standbyDb('nivaro_users').insert({
        id: '44444444-4444-4444-8444-444444444444',
        email: 'local@x.example.com'
      })
      await standbyDb('nivaro_api_keys').insert({
        id: 91,
        name: 'local',
        key_hash: 'hash-local-live',
        user: '44444444-4444-4444-8444-444444444444'
      })
      await standbyDb('nivaro_api_key_uses').insert({ key: 91 })
      const report = await dump.restorePayload(standbyDb, p)
      const k = await standbyDb('nivaro_api_keys').where({ id: 91 }).first()
      expect(k.key_hash).toBe('__dr_revoked_91')
      expect(k.is_active).toBe(false)
      expect(report.skipped).toEqual(
        expect.arrayContaining([expect.objectContaining({ table: 'nivaro_api_keys', id: '91' })])
      )
    } finally {
      await standbyDb.destroy()
    }
  })
})
