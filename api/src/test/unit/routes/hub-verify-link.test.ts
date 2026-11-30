import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Hub verification, APP side (routes/hub-verify-link.ts + services/hub-link/verify.ts) on an
// in-memory SQLite: the bearer, the read list the Hub may send, smoke reads run in-process as the
// app's service identity with a temporary read-only key (gone afterwards), facts-only answers,
// and the extension inventory.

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

const TOKEN = 'h'.repeat(40)
process.env.HUB_TOKEN = TOKEN
const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { hubVerifyLinkRoutes } = await import('../../../routes/hub-verify-link.js')
const verify = await import('../../../services/hub-link/verify.js')
const { extensionRegistry } = await import('../../../extensions/loader.js')

let app: FastifyInstance
const seenAuth: string[] = []
const keysDuringRead: number[] = []
let maxInFlight = 0

beforeAll(async () => {
  await db.schema.createTable('nivaro_roles', (t) => {
    t.string('id').primary()
    t.string('name').unique()
    t.text('description')
    t.boolean('admin_access')
    t.boolean('app_access').defaultTo(true)
  })
  await db.schema.createTable('nivaro_policies', (t) => {
    t.increments('id')
    t.string('role')
    t.string('collection')
    t.string('action')
    t.text('fields')
  })
  await db.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id')
    t.string('key')
    t.text('value')
    t.dateTime('updated_at')
    t.unique(['extension_id', 'key'])
  })
  await db.schema.createTable('nivaro_users', (t) => {
    t.string('id').primary()
    t.string('email').unique()
    t.string('first_name')
    t.string('status')
    t.string('account_kind')
    t.string('role')
    t.string('password_hash')
    t.string('entra_oid')
    t.string('external_id')
    t.string('static_token')
  })
  await db.schema.createTable('nivaro_api_keys', (t) => {
    t.increments('id')
    t.string('name')
    t.string('key_hash')
    t.string('prefix')
    t.string('user')
    t.text('scopes')
    t.dateTime('expires_at')
    t.integer('rate_limit_per_minute')
    t.text('ip_allowlist')
    t.text('scope_restrictions')
    t.boolean('is_active')
    t.boolean('sandbox')
    t.dateTime('created_at')
  })
  await db('nivaro_roles').insert([
    { id: 'R-USER', name: 'User', admin_access: false },
    { id: 'R-ADMIN', name: 'Administrator', admin_access: true }
  ])
  // A PERSON who holds the address the smoke identity used to have: never touched.
  await db('nivaro_users').insert({
    id: 'HUMAN-1',
    email: 'hub-smoke@nivaro.local',
    status: 'active',
    role: 'R-USER'
  })

  app = Fastify()
  // Stand-ins for the app's own routes the reads reach in-process.
  app.get('/api/items/projects', async (req) => {
    seenAuth.push(String(req.headers.authorization))
    keysDuringRead.push(Number((await db('nivaro_api_keys').count({ n: '*' }))[0].n))
    return { data: [{ id: 1, name: 'secret project' }, { id: 2 }] }
  })
  app.get('/api/items/broken', async (_req, reply) =>
    reply.code(403).send({ error: 'no', code: 'FORBIDDEN_COLLECTION' })
  )
  let inFlight = 0
  app.get('/api/items/slow', async () => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((r) => setTimeout(r, 30))
    inFlight--
    return { data: [{ id: 1 }] }
  })
  // The smoke queries run HERE (never through the execute route): stand-in custom queries.
  await db.schema.createTable('nivaro_custom_queries', (t) => {
    t.increments('id')
    t.string('slug').unique()
    t.text('sql_text')
    t.text('params')
    t.string('access')
    t.boolean('enabled')
    t.text('scope_params')
  })
  await db.schema.createTable('nivaro_user_scopes', (t) => {
    t.increments('id')
    t.string('user')
    t.string('dimension')
  })
  await db.schema.createTable('smoke_marks', (t) => {
    t.increments('id')
  })
  await db('nivaro_custom_queries').insert([
    {
      slug: 'open-orders',
      sql_text: 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3',
      access: 'authenticated',
      enabled: true
    },
    { slug: 'writes', sql_text: 'DELETE FROM smoke_marks', access: 'authenticated', enabled: true },
    { slug: 'admin-only', sql_text: 'SELECT 1', access: 'admin', enabled: true }
  ])
  await app.register(hubVerifyLinkRoutes, { prefix: '/api/hub-link' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

const auth = { authorization: `Bearer ${TOKEN}` }

describe('hub link: verify', () => {
  it('refuses a missing or wrong bearer', async () => {
    for (const headers of [{}, { authorization: 'Bearer nope' }]) {
      const r = await app.inject({ method: 'GET', url: '/api/hub-link/verify/extensions', headers })
      expect(r.statusCode).toBe(401)
      expect(r.json().code).toBe('HUB_LINK_REFUSED')
    }
  })

  it('runs the reads as the service identity and answers facts only; the key is gone after', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload: {
        reads: [
          { kind: 'read', path: '/api/items/projects?limit=2' },
          { kind: 'read', path: '/api/items/broken' },
          { kind: 'query', slug: 'open-orders' }
        ]
      }
    })
    expect(r.statusCode).toBe(200)
    const body = r.json()
    expect(body.results.map((x: Record<string, unknown>) => [x.status, x.rows, x.code])).toEqual([
      [200, 2, null],
      [403, null, 'FORBIDDEN_COLLECTION'],
      [200, 3, null]
    ])
    // Never a body: the project name the read returned is not in the answer.
    expect(r.body).not.toContain('secret project')
    // A temporary nvk_ key, never the Hub's token, and one key existed during the read.
    expect(seenAuth[0]).toMatch(/^Bearer nvk_[0-9a-f]{32}$/)
    expect(seenAuth[0]).not.toContain(TOKEN)
    expect(keysDuringRead[0]).toBe(1)
    expect(Number((await db('nivaro_api_keys').count({ n: '*' }))[0].n)).toBe(0)
    const stored = JSON.parse(
      (await db('nivaro_extension_settings').where(verify.SMOKE_STORE).first()).value
    )
    const u = await db('nivaro_users').where({ id: stored.user_id }).first()
    expect(u).toMatchObject({ account_kind: 'hub_smoke', status: 'active', role: stored.role_id })
    expect(u.role).not.toBe('R-ADMIN')
    expect(u.email).toMatch(/^hub-smoke-[0-9a-f]{8}@nivaro\.local$/)
    // Its own role: no administration, no sign-in, one read policy.
    const role = await db('nivaro_roles').where({ id: stored.role_id }).first()
    expect([!!role.admin_access, !!role.app_access]).toEqual([false, false])
    const policies = await db('nivaro_policies').where({ role: stored.role_id })
    expect(policies.map((p) => [p.collection, p.action])).toEqual([['*', 'read']])
    // The person with the old address is exactly as they were.
    expect(await db('nivaro_users').where({ id: 'HUMAN-1' }).first()).toMatchObject({
      role: 'R-USER',
      account_kind: null
    })
  })

  it('the identity is found by its stored id; a store naming a person is refused, never promoted', async () => {
    const saved = (await db('nivaro_extension_settings').where(verify.SMOKE_STORE).first()).value
    const roleId = JSON.parse(saved).role_id
    await db('nivaro_extension_settings')
      .where(verify.SMOKE_STORE)
      .update({ value: JSON.stringify({ user_id: 'HUMAN-1', role_id: roleId }) })
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload: { reads: [{ kind: 'read', path: '/api/items/projects' }] }
    })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('SMOKE_IDENTITY_NOT_SERVICE')
    expect(await db('nivaro_users').where({ id: 'HUMAN-1' }).first()).toMatchObject({
      role: 'R-USER',
      account_kind: null
    })
    expect(Number((await db('nivaro_api_keys').count({ n: '*' }))[0].n)).toBe(0)
    await db('nivaro_extension_settings').where(verify.SMOKE_STORE).update({ value: saved })
  })

  it.each([
    ['a password', { password_hash: 'salt:hash' }, 'SMOKE_IDENTITY_HAS_CREDENTIAL'],
    ['an Entra id', { entra_oid: 'oid-1' }, 'SMOKE_IDENTITY_HAS_CREDENTIAL'],
    ['an identity-provider id', { external_id: 'sub-1' }, 'SMOKE_IDENTITY_HAS_CREDENTIAL'],
    ['a static token', { static_token: 'tok' }, 'SMOKE_IDENTITY_HAS_CREDENTIAL'],
    ['another role', { role: 'R-ADMIN' }, 'SMOKE_IDENTITY_CHANGED'],
    ['a person kind', { account_kind: null }, 'SMOKE_IDENTITY_NOT_SERVICE'],
    ['a plain service kind', { account_kind: 'service' }, 'SMOKE_IDENTITY_NOT_SERVICE'],
    ['a suspension', { status: 'suspended' }, 'SMOKE_IDENTITY_SUSPENDED']
  ])('refuses a smoke account that was given %s', async (_what, patch, code) => {
    const { user_id } = JSON.parse(
      (await db('nivaro_extension_settings').where(verify.SMOKE_STORE).first()).value
    )
    const before = await db('nivaro_users').where({ id: user_id }).first()
    await db('nivaro_users').where({ id: user_id }).update(patch)
    await expect(verify.smokeIdentity()).rejects.toMatchObject({ code })
    // Never repaired or promoted: the row stays as it was changed.
    expect(await db('nivaro_users').where({ id: user_id }).first()).toMatchObject(patch)
    await db('nivaro_users').where({ id: user_id }).update(before)
  })

  it('the role cannot write; a write policy or admin access on it refuses every run', async () => {
    const { user_id, role_id } = JSON.parse(
      (await db('nivaro_extension_settings').where(verify.SMOKE_STORE).first()).value
    )
    const { can } = await import('../../../services/permissions.js')
    const user = await db('nivaro_users').where({ id: user_id }).first()
    for (const action of ['create', 'update', 'delete'] as const)
      expect(await can(user, action, 'projects')).toBe(false)
    expect(await can(user, 'read', 'projects')).toBe(true)
    const [pid] = await db('nivaro_policies').insert({
      role: role_id,
      collection: 'projects',
      action: 'update',
      fields: '*'
    })
    await expect(verify.smokeIdentity()).rejects.toMatchObject({ code: 'SMOKE_ROLE_CHANGED' })
    await db('nivaro_policies').where({ id: pid }).delete()
    await db('nivaro_roles').where({ id: role_id }).update({ admin_access: true })
    await expect(verify.smokeIdentity()).rejects.toMatchObject({ code: 'SMOKE_ROLE_CHANGED' })
    await db('nivaro_roles').where({ id: role_id }).update({ admin_access: false })
    expect(await verify.smokeIdentity()).toBe(user_id)
  })

  it('a smoke query must be one read of tables the smoke role may read; refused otherwise', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload: {
        reads: [
          { kind: 'query', slug: 'writes' },
          { kind: 'query', slug: 'admin-only' },
          { kind: 'query', slug: 'missing' }
        ]
      }
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().results.map((x: Record<string, unknown>) => x.code)).toEqual([
      'SMOKE_QUERY_NOT_READ_ONLY',
      'SMOKE_QUERY_ACCESS',
      'SMOKE_QUERY_MISSING'
    ])
    // The write never ran.
    await db('smoke_marks').insert({})
    const before = Number((await db('smoke_marks').count({ n: '*' }))[0].n)
    expect(before).toBe(1)
    // The Hub asks the same before it saves a suite.
    const check = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/queries',
      headers: auth,
      payload: { slugs: ['open-orders', 'writes'] }
    })
    expect(check.statusCode).toBe(200)
    expect(check.json().results.map((x: Record<string, unknown>) => [x.slug, x.code])).toEqual([
      ['open-orders', null],
      ['writes', 'SMOKE_QUERY_NOT_READ_ONLY']
    ])
  })

  it('runs ten reads, at most three at a time', async () => {
    maxInFlight = 0
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload: {
        reads: Array.from({ length: 10 }, () => ({ kind: 'read', path: '/api/items/slow' }))
      }
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().results).toHaveLength(10)
    expect(r.json().results.every((x: Record<string, unknown>) => x.status === 200)).toBe(true)
    expect(maxInFlight).toBe(3)
    const eleven = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload: {
        reads: Array.from({ length: 11 }, () => ({ kind: 'read', path: '/api/items/slow' }))
      }
    })
    expect(eleven.statusCode).toBe(400)
  })

  it('the minted key is read-only and short-lived', async () => {
    const before = Date.now()
    let row: Record<string, unknown> | undefined
    await verify.runVerifyReads([{ kind: 'read', path: '/api/items/projects' }], {
      inject: (async (o: Record<string, unknown>) => {
        row = await db('nivaro_api_keys').first()
        return app.inject(o as never)
      }) as never
    })
    expect(JSON.parse(String(row?.scopes))).toEqual([{ collection: '*', actions: ['read'] }])
    const exp = new Date(row?.expires_at as string).getTime()
    expect(exp).toBeGreaterThan(before)
    expect(exp).toBeLessThanOrEqual(before + 3 * 60_000 + 1000)
  })

  it.each([
    { reads: [] },
    { reads: [{ kind: 'read', path: '/api/hub-link/status' }] },
    { reads: [{ kind: 'read', path: '/api/auth/me' }] },
    { reads: [{ kind: 'read', path: '/api/files/1' }] },
    { reads: [{ kind: 'read', path: '/api/items/../auth' }] },
    { reads: [{ kind: 'read', path: '/api/realtime/stream' }] },
    { reads: [{ kind: 'read', path: '/settings' }] },
    { reads: [{ kind: 'query', slug: 'a b' }] },
    { reads: [{ kind: 'write', path: '/api/items/projects' }] }
  ])('refuses reads it may not run: %j', async (payload) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/run',
      headers: auth,
      payload
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('BAD_READS')
  })

  it('lists the loaded extensions: ids, versions and builds only', async () => {
    extensionRegistry.set('efp-ops', {
      id: 'efp-ops',
      status: 'loaded',
      enabled: true,
      path: '/srv/secret/path',
      manifest: { version: '2.1.0' },
      build: 'abc123'
    })
    extensionRegistry.set('cloud-billing', {
      id: 'cloud-billing',
      status: 'loaded',
      enabled: true,
      path: '/x',
      cloud: true
    })
    const r = await app.inject({
      method: 'GET',
      url: '/api/hub-link/verify/extensions',
      headers: auth
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().extensions).toEqual([
      { id: 'efp-ops', status: 'loaded', enabled: true, version: '2.1.0', build: 'abc123' }
    ])
    expect(r.body).not.toContain('/srv/secret/path')
    extensionRegistry.delete('efp-ops')
    extensionRegistry.delete('cloud-billing')
  })
})

describe('hub link: browser journey keys', () => {
  it('mints a short read-only key for the smoke identity and ends only that kind of key', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key',
      headers: auth,
      payload: { ttl_seconds: 60 }
    })
    expect(r.statusCode).toBe(200)
    const { key, expires_at } = r.json() as { key: string; expires_at: string }
    expect(key).toMatch(/^nvk_[a-f0-9]{32}$/)
    // Bound: the lifetime the run asked for, the Hub's own address, a request budget.
    const ttl = Date.parse(expires_at) - Date.now()
    expect(ttl).toBeGreaterThan(55_000)
    expect(ttl).toBeLessThanOrEqual(60_000)
    const row = (await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).first()) as
      | Record<string, unknown>
      | undefined
    expect(row).toBeTruthy()
    expect(JSON.parse(String(row?.scopes))).toEqual([{ collection: '*', actions: ['read'] }])
    expect(JSON.parse(String(row?.ip_allowlist))).toEqual(['127.0.0.1/32'])
    expect(Number(row?.rate_limit_per_minute)).toBe(600)
    // The same read-only service identity the smoke reads use, never a person.
    const user = (await db('nivaro_users').where({ id: row?.user }).first()) as Record<
      string,
      unknown
    >
    expect(user.account_kind).toBe('hub_smoke')
    expect(r.body).not.toContain(String(row?.key_hash))

    // Ending another key (a smoke read key, a person's key) never touches it.
    await db('nivaro_api_keys').insert({
      name: 'Person key',
      key_hash: 'x'.repeat(64),
      user: 'HUMAN-1',
      expires_at: new Date(Date.now() + 60_000)
    })
    const bad = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key/end',
      headers: auth,
      payload: { key: 'nope' }
    })
    expect(bad.statusCode).toBe(400)
    const done = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key/end',
      headers: auth,
      payload: { key }
    })
    expect(done.json()).toEqual({ ended: true })
    expect(await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).first()).toBeFalsy()
    expect(await db('nivaro_api_keys').where({ name: 'Person key' }).first()).toBeTruthy()
    await db('nivaro_api_keys').where({ name: 'Person key' }).delete()
  })

  it('refuses a new key while too many are live, and sweeps expired ones', async () => {
    for (let i = 0; i < verify.MAX_LIVE_BROWSER_KEYS; i++) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/hub-link/verify/browser-key',
        headers: auth,
        payload: {}
      })
      expect(r.statusCode).toBe(200)
    }
    const busy = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key',
      headers: auth,
      payload: {}
    })
    expect(busy.statusCode).toBe(429)
    expect(busy.json().code).toBe('JOURNEY_KEYS_BUSY')
    await db('nivaro_api_keys')
      .where({ name: verify.BROWSER_KEY_NAME })
      .update({ expires_at: new Date(Date.now() - 1000) })
    const again = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key',
      headers: auth,
      payload: {}
    })
    expect(again.statusCode).toBe(200)
    const left = await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).select('id')
    expect(left.length).toBe(1)
  })
})

describe('hub link: browser journey key binding', () => {
  it('never lives longer than 150 s, whatever is asked', async () => {
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key',
      headers: auth,
      payload: { ttl_seconds: 99999 }
    })
    const ttl = Date.parse((r.json() as { expires_at: string }).expires_at) - Date.now()
    expect(ttl).toBeLessThanOrEqual(150_000)
    expect(ttl).toBeGreaterThan(140_000)
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
  })

  it('counts and inserts under one lock: 15 mints at once never pass the cap of 10', async () => {
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
    const results = await Promise.allSettled(
      Array.from({ length: 15 }, () => verify.mintBrowserKey({ ip: '10.0.0.9' }))
    )
    const ok = results.filter((r) => r.status === 'fulfilled').length
    const busy = results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'JOURNEY_KEYS_BUSY'
    ).length
    expect(ok).toBe(verify.MAX_LIVE_BROWSER_KEYS)
    expect(busy).toBe(5)
    const live = await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).select('id')
    expect(live).toHaveLength(verify.MAX_LIVE_BROWSER_KEYS)
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
  })

  it('on a shared deployment, refuses until the app allowed journeys', async () => {
    await expect(
      verify.mintBrowserKey({ needsConsent: true, ip: '10.0.0.7' })
    ).rejects.toMatchObject({
      code: 'JOURNEYS_NOT_ALLOWED',
      status: 403
    })
    await verify.setBrowserJourneysAllowed(true, 'ADMIN-1')
    expect((await verify.browserJourneysAllowed()).enabled).toBe(true)
    const k = await verify.mintBrowserKey({ needsConsent: true, ip: '10.0.0.7' })
    expect(k.key).toMatch(/^nvk_/)
    await verify.setBrowserJourneysAllowed(false, 'ADMIN-1')
    await expect(
      verify.mintBrowserKey({ needsConsent: true, ip: '10.0.0.7' })
    ).rejects.toMatchObject({
      code: 'JOURNEYS_NOT_ALLOWED'
    })
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
  })
})

describe('hub link: a journey key is never minted unbound', () => {
  const keyRow = async () =>
    (await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).first()) as
      | Record<string, unknown>
      | undefined

  it('binds an IPv6 caller to its /128', async () => {
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
    const r = await app.inject({
      method: 'POST',
      url: '/api/hub-link/verify/browser-key',
      headers: auth,
      payload: {},
      remoteAddress: '2001:db8::5'
    })
    expect(r.statusCode).toBe(200)
    expect(JSON.parse(String((await keyRow())?.ip_allowlist))).toEqual(['2001:db8::5/128'])
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
  })

  it('refuses a proxy the app does not trust, private or public (409 JOURNEY_KEY_UNBINDABLE)', async () => {
    for (const remoteAddress of ['10.0.0.3', '198.51.100.7']) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/hub-link/verify/browser-key',
        headers: { ...auth, 'x-forwarded-for': '203.0.113.9' },
        payload: {},
        remoteAddress
      })
      expect(r.statusCode, remoteAddress).toBe(409)
      expect(r.json().code).toBe('JOURNEY_KEY_UNBINDABLE')
    }
    expect(await keyRow()).toBeFalsy()
  })

  it('binds to the app’s HUB_EGRESS_IPS when set, and refuses a caller outside it', async () => {
    const egress = ['203.0.113.0/28', '2001:db8::/48']
    const k = await verify.mintBrowserKey({ ip: '203.0.113.4', egress })
    expect(k.key).toMatch(/^nvk_/)
    expect(JSON.parse(String((await keyRow())?.ip_allowlist))).toEqual(egress)
    await expect(verify.mintBrowserKey({ ip: '198.51.100.7', egress })).rejects.toMatchObject({
      code: 'JOURNEY_KEY_UNBINDABLE'
    })
    // Read from the app's own environment when not passed.
    process.env.HUB_EGRESS_IPS = '192.0.2.0/24'
    await expect(verify.mintBrowserKey({ ip: '10.9.9.9' })).rejects.toMatchObject({
      code: 'JOURNEY_KEY_UNBINDABLE'
    })
    delete process.env.HUB_EGRESS_IPS
    await db('nivaro_api_keys').where({ name: verify.BROWSER_KEY_NAME }).delete()
  })
})
