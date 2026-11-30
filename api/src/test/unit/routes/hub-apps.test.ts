import Fastify, {
  type FastifyInstance,
  type InjectOptions,
  type LightMyRequestResponse
} from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Nivaro Hub (phase 1): apps, environments and owners. Runs on an in-memory SQLite with the
// real migration 542 tables. Admins manage everything; an app owner (not an admin) reads only
// the apps they own; hub tokens are sealed at rest and masked on every read.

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
vi.mock('../../../middleware/authenticate.js', () => {
  const sign = async (req: {
    headers: Record<string, string | undefined>
    user?: unknown
    isAdmin?: boolean
  }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id, status: 'active' }
    req.isAdmin = req.headers['x-admin'] === '1'
  }
  const admin = async (req: Parameters<typeof sign>[0]) => {
    await sign(req)
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAuth: vi.fn(sign), requireAdmin: vi.fn(admin), authenticate: vi.fn(sign) }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
// Full domains: what an AWS deploy location says about names, set per test.
vi.mock('../../../services/hub/create/location-rules.js', async (orig) => ({
  ...((await orig()) as object),
  locationRulesFor: vi.fn(async () => null)
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { up } = await import('../../../db/migrations/542_hub_tables.js')
// Phase 3: app and environment deletes also remove creation rows (nivaro_hub_creations).
const { up: up544 } = await import('../../../db/migrations/544_hub_databases.js')
const { up: up545 } = await import('../../../db/migrations/545_hub_creations.js')
// 551 adds hub_token_lookup, which every hub token write fills (phase 7).
// X-6a: an environment delete also clears its stack settings (546).
const { up: up546 } = await import('../../../db/migrations/546_hub_stack_settings.js')
const { up: up550 } = await import('../../../db/migrations/550_hub_oidc.js')
const { up: up551 } = await import('../../../db/migrations/551_hub_signins.js')
const { up: up588 } = await import('../../../db/migrations/588_hub_extra_hostnames.js')
const { locationRulesFor } = await import('../../../services/hub/create/location-rules.js')
const { logActivity } = await import('../../../services/activity.js')
const { hubRoutes } = await import('../../../routes/hub.js')
const { setAppRef } = await import('../../../services/io-holder.js')

const ADMIN = 'AAAAAAAA-0000-4000-8000-000000000001'
const OWNER = 'BBBBBBBB-0000-4000-8000-000000000002'
const OTHER = 'CCCCCCCC-0000-4000-8000-000000000003'
const KEY = 'a'.repeat(64)
const MASK = '••••••'

const asAdmin = { 'x-user': ADMIN, 'x-admin': '1' }
const asOwner = { 'x-user': OWNER }

const fakeRedis = { get: vi.fn(), set: vi.fn(), del: vi.fn(async () => 1) }

let app: FastifyInstance
let prevHub: string | undefined
let prevKey: string | undefined

beforeAll(async () => {
  prevHub = process.env.HUB
  prevKey = process.env.ENCRYPTION_KEY
  process.env.HUB = 'on'
  process.env.ENCRYPTION_KEY = KEY
  await up(db)
  await up544(db)
  await up545(db)
  await up546(db)
  await up550(db)
  await up551(db)
  await up588(db)
  await db.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
    t.string('password')
  })
  await db('nivaro_users').insert([
    { id: ADMIN, first_name: 'Ada', last_name: 'Admin', email: 'ada@x', password: 'secret' },
    { id: OWNER, first_name: 'Olly', last_name: 'Owner', email: 'olly@x', password: 'secret' },
    { id: OTHER, first_name: null, last_name: null, email: 'other@x', password: 'secret' }
  ])
  app = Fastify()
  app.decorate('redis', fakeRedis as never)
  await app.register(hubRoutes, { prefix: '/hub' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await db.destroy()
  if (prevHub === undefined) delete process.env.HUB
  else process.env.HUB = prevHub
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
})
beforeEach(async () => {
  process.env.ENCRYPTION_KEY = KEY
  await db('nivaro_hub_environments').del()
  await db('nivaro_hub_app_owners').del()
  await db('nivaro_hub_apps').del()
  await db('nivaro_hub_placements').del()
  vi.mocked(logActivity).mockClear()
  fakeRedis.del.mockReset()
  fakeRedis.del.mockResolvedValue(1)
})

const req = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  payload?: unknown
): Promise<LightMyRequestResponse> => {
  const opts: InjectOptions = { method, url, headers }
  if (payload !== undefined) opts.payload = payload as InjectOptions['payload']
  return app.inject(opts)
}

async function createApp(key: string, extra: Record<string, unknown> = {}) {
  const r = await req('POST', '/hub/apps', asAdmin, { key, name: key.toUpperCase(), ...extra })
  expect(r.statusCode).toBe(200)
  return r.json().data as { id: number; key: string }
}

describe('hub apps', () => {
  it('admin creates an app → 200, the app shape and an activity row', async () => {
    const r = await req('POST', '/hub/apps', asAdmin, { key: 'efp', name: 'EFP', adopted: true })
    expect(r.statusCode).toBe(200)
    const data = r.json().data
    expect(data).toMatchObject({
      key: 'efp',
      name: 'EFP',
      signin_mode: 'direct',
      adopted: true,
      extensions: []
    })
    expect(typeof data.id).toBe('number')
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'create',
        user: ADMIN,
        collection: 'nivaro_hub_apps',
        item: String(data.id)
      })
    )
  })

  it('duplicate key → 409 KEY_TAKEN', async () => {
    await createApp('efp')
    const r = await req('POST', '/hub/apps', asAdmin, { key: 'efp', name: 'Again' })
    expect(r.statusCode).toBe(409)
    expect(r.json().code).toBe('KEY_TAKEN')
  })

  it('bad key, missing name or unknown sign-in mode → 400', async () => {
    for (const key of ['', 'A', 'Efp', '1efp', 'e', 'ef_p', 'a'.repeat(64), 7])
      expect((await req('POST', '/hub/apps', asAdmin, { key, name: 'X' })).statusCode).toBe(400)
    expect((await req('POST', '/hub/apps', asAdmin, { key: 'ok' })).statusCode).toBe(400)
    const mode = await req('POST', '/hub/apps', asAdmin, {
      key: 'ok',
      name: 'Ok',
      signin_mode: 'sso'
    })
    expect(mode.statusCode).toBe(400)
    expect(await db('nivaro_hub_apps').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('non-admin writes → 403', async () => {
    const created = await createApp('efp')
    expect((await req('POST', '/hub/apps', asOwner, { key: 'x1', name: 'X' })).statusCode).toBe(403)
    expect((await req('PATCH', `/hub/apps/${created.id}`, asOwner, { name: 'Y' })).statusCode).toBe(
      403
    )
    expect((await req('DELETE', `/hub/apps/${created.id}`, asOwner)).statusCode).toBe(403)
    expect(
      (await req('PUT', `/hub/apps/${created.id}/owners`, asOwner, { user_ids: [OWNER] }))
        .statusCode
    ).toBe(403)
    expect(
      (
        await req('POST', `/hub/apps/${created.id}/environments`, asOwner, {
          key: 'prod',
          base_url: 'https://a.example.com'
        })
      ).statusCode
    ).toBe(403)
  })

  it('an owner lists only their own apps; another app answers 404', async () => {
    const mine = await createApp('mine')
    const theirs = await createApp('theirs')
    const put = await req('PUT', `/hub/apps/${mine.id}/owners`, asAdmin, { user_ids: [OWNER] })
    expect(put.statusCode).toBe(200)

    const list = await req('GET', '/hub/apps', asOwner)
    expect(list.statusCode).toBe(200)
    expect((list.json().data as Array<{ key: string }>).map((a) => a.key)).toEqual(['mine'])

    const all = await req('GET', '/hub/apps', asAdmin)
    expect((all.json().data as Array<{ key: string }>).map((a) => a.key).sort()).toEqual([
      'mine',
      'theirs'
    ])

    const own = await req('GET', `/hub/apps/${mine.id}`, asOwner)
    expect(own.statusCode).toBe(200)
    expect(own.json().data.owners).toEqual([{ user_id: OWNER, name: 'Olly Owner' }])

    const other = await req('GET', `/hub/apps/${theirs.id}`, asOwner)
    expect(other.statusCode).toBe(404)
    expect(other.json().code).toBe('NOT_FOUND')
    for (const id of ['999', 'abc', '1.5'])
      expect((await req('GET', `/hub/apps/${id}`, asAdmin)).statusCode).toBe(404)
  })

  it('owners: replaces the list, names fall back to email, unknown user → 400', async () => {
    const a = await createApp('efp')
    await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, { user_ids: [OWNER, ADMIN] })
    const r = await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, {
      user_ids: [OTHER, OTHER]
    })
    expect(r.statusCode).toBe(200)
    const got = await req('GET', `/hub/apps/${a.id}`, asAdmin)
    expect(got.json().data.owners).toEqual([{ user_id: OTHER, name: 'other@x' }])
    expect(JSON.stringify(got.json())).not.toContain('secret')
    const bad = await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, {
      user_ids: ['DDDDDDDD-0000-4000-8000-000000000009']
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().code).toBe('UNKNOWN_USER')
    expect((await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, {})).statusCode).toBe(400)
  })

  it('owners: an id that is not a user id → 400 UNKNOWN_USER before any user lookup', async () => {
    const a = await createApp('efp')
    // A uuid column refuses 'bob' on SQL Server / Postgres (conversion error → 500): the route
    // must answer before nivaro_users is ever queried.
    const seen: string[] = []
    const onQuery = (q: { sql: string }) => seen.push(q.sql)
    db.on('query', onQuery)
    try {
      const r = await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, {
        user_ids: [OWNER, 'bob', '12345']
      })
      expect(r.statusCode).toBe(400)
      expect(r.json().code).toBe('UNKNOWN_USER')
      expect(r.json().error).toContain('bob')
      expect(r.json().error).toContain('12345')
      expect(r.json().error).not.toContain(OWNER)
    } finally {
      db.off('query', onQuery)
    }
    expect(seen.filter((sql) => sql.includes('nivaro_users'))).toEqual([])
    expect(await db('nivaro_hub_app_owners').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ collection: 'nivaro_hub_apps', item: String(a.id) })
    )
  })

  it('PATCH changes name, sign-in mode and extensions', async () => {
    const a = await createApp('efp')
    const r = await req('PATCH', `/hub/apps/${a.id}`, asAdmin, {
      name: 'EFP Prod',
      signin_mode: 'hub',
      extensions: ['efp-ops']
    })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({
      name: 'EFP Prod',
      signin_mode: 'hub',
      extensions: ['efp-ops']
    })
    expect(
      (await req('PATCH', `/hub/apps/${a.id}`, asAdmin, { signin_mode: 'x' })).statusCode
    ).toBe(400)
    expect((await req('PATCH', '/hub/apps/999', asAdmin, { name: 'Z' })).statusCode).toBe(404)
  })

  it('DELETE of an environment whose lock holder cannot be read → 503 LOCK_UNAVAILABLE, not 500', async () => {
    const a = await createApp('lockdown')
    const env = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://lockdown.example.com'
    })
    const envId = env.json().data.id
    // The lock is held by someone (SET NX misses) and Redis cannot be read for its holder.
    setAppRef({
      redis: {
        set: async () => null,
        get: async () => {
          throw new Error('ECONNREFUSED')
        },
        del: async () => 0,
        exists: async () => 1,
        eval: async () => 0
      }
    })
    // An app whose environment is gone but whose creation row still names it: its delete takes
    // that environment's lock too.
    const b = await createApp('lockdown2')
    await db('nivaro_hub_creations').insert({
      app_id: b.id,
      environment_id: 987654,
      status: 'failed',
      steps: '[]',
      version: '0.3.210',
      first_admin: '{}'
    })
    try {
      for (const path of [`/hub/environments/${envId}`, `/hub/apps/${b.id}`]) {
        const res = await req('DELETE', path, asAdmin)
        expect(res.statusCode).toBe(503)
        // The route's own refusal shape (quiet maps it), never the generic error handler's.
        expect(res.json()).toEqual({
          code: 'LOCK_UNAVAILABLE',
          error: expect.stringMatching(/Redis/)
        })
      }
    } finally {
      setAppRef(null)
    }
    expect(await db('nivaro_hub_environments').where({ id: envId }).first('id')).toBeTruthy()
    expect(await db('nivaro_hub_apps').where({ id: b.id }).first('id')).toBeTruthy()
  })

  it('DELETE refuses an app with environments (409 HAS_ENVIRONMENTS), then deletes', async () => {
    const a = await createApp('efp')
    await req('PUT', `/hub/apps/${a.id}/owners`, asAdmin, { user_ids: [OWNER] })
    const env = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com'
    })
    const refused = await req('DELETE', `/hub/apps/${a.id}`, asAdmin)
    expect(refused.statusCode).toBe(409)
    expect(refused.json().code).toBe('HAS_ENVIRONMENTS')
    const envId = env.json().data.id
    expect((await req('DELETE', `/hub/environments/${envId}`, asAdmin)).statusCode).toBe(200)
    expect((await req('DELETE', `/hub/apps/${a.id}`, asAdmin)).statusCode).toBe(200)
    expect(await db('nivaro_hub_apps').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(await db('nivaro_hub_app_owners').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'delete', collection: 'nivaro_hub_environments' })
    )
  })
})

describe('hub environments', () => {
  it('hub token: sealed at rest, masked on GET, mask keeps it, empty clears it', async () => {
    const a = await createApp('efp')
    const post = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      hostnames: ['efp.example.com'],
      hub_token: 'plain-token-value-0123456789abcdef'
    })
    expect(post.statusCode).toBe(200)
    const env = post.json().data
    expect(env).toMatchObject({
      app_id: a.id,
      key: 'prod',
      status: 'active',
      base_url: 'https://efp.example.com',
      hostnames: ['efp.example.com'],
      hub_token: MASK
    })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'create',
        collection: 'nivaro_hub_environments',
        item: String(env.id)
      })
    )
    const stored = await db('nivaro_hub_environments').where({ id: env.id }).first()
    expect(stored.hub_token).toMatch(/^enc:v1:/)
    expect(stored.hub_token).not.toContain('plain-token-value-0123456789abcdef')

    const got = await req('GET', `/hub/apps/${a.id}`, asAdmin)
    expect(got.json().data.environments[0].hub_token).toBe(MASK)
    expect(got.body).not.toContain('plain-token-value-0123456789abcdef')

    // X-7: absent keeps the stored token; the mask is refused, never sealed.
    const keep = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { position: 2 })
    expect(keep.statusCode).toBe(200)
    expect(keep.json().data.hub_token).toBe(MASK)
    const after = await db('nivaro_hub_environments').where({ id: env.id }).first()
    expect(after.hub_token).toBe(stored.hub_token)
    expect(after.position).toBe(2)

    const clear = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { hub_token: '' })
    expect(clear.statusCode).toBe(200)
    expect(clear.json().data.hub_token).toBeNull()
    expect((await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token).toBe(null)
  })

  it('X-7: the mask (anything with •) is refused as a hub token on POST and PATCH, field named', async () => {
    const a = await createApp('efp')
    for (const token of [
      MASK,
      `${MASK}abc-0123456789abcdef0123456789`,
      'abc•def-0123456789abcdef0123456789'
    ]) {
      const r = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com',
        hub_token: token
      })
      expect([r.statusCode, r.json().code, r.json().field]).toEqual([
        400,
        'HUB_TOKEN_MASK',
        'hub_token'
      ])
    }
    expect(await db('nivaro_hub_environments').count({ n: '*' })).toEqual([{ n: 0 }])
    const env = (
      await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com',
        hub_token: 'plain-token-value-0123456789abcdef'
      })
    ).json().data
    const stored = (await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token
    for (const token of [MASK, `${MASK}x-0123456789abcdef0123456789abc`]) {
      const r = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { hub_token: token })
      expect([r.statusCode, r.json().code, r.json().field]).toEqual([
        400,
        'HUB_TOKEN_MASK',
        'hub_token'
      ])
    }
    expect((await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token).toBe(
      stored
    )
  })

  it("X-7: a typed hub token needs 32 characters (the app's own HUB_TOKEN rule), field named", async () => {
    const a = await createApp('efp')
    const short = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      hub_token: 'x'.repeat(31)
    })
    expect([short.statusCode, short.json().code, short.json().field]).toEqual([
      400,
      'HUB_TOKEN_TOO_SHORT',
      'hub_token'
    ])
    const ok = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      hub_token: 'x'.repeat(32)
    })
    expect(ok.statusCode).toBe(200)
    const p = await req('PATCH', `/hub/environments/${ok.json().data.id}`, asAdmin, {
      hub_token: 'y'.repeat(12)
    })
    expect([p.statusCode, p.json().code]).toEqual([400, 'HUB_TOKEN_TOO_SHORT'])
  })

  it('no encryption key → 400 HUB_NEEDS_ENCRYPTION_KEY and nothing stored', async () => {
    const a = await createApp('efp')
    delete process.env.ENCRYPTION_KEY
    const r = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      hub_token: 'plain-token-value-0123456789abcdef'
    })
    expect(r.statusCode).toBe(400)
    expect(r.json().code).toBe('HUB_NEEDS_ENCRYPTION_KEY')
    expect(await db('nivaro_hub_environments').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('base_url must be http(s)://host[:port] with no path; env key unique per app', async () => {
    const a = await createApp('efp')
    for (const base_url of [
      '',
      'efp.example.com',
      'ftp://efp.example.com',
      'https://efp.example.com/admin',
      'https://efp.example.com?x=1',
      'https://efp.example.com#top',
      'https://efp.example.com?',
      'https://user:pw@efp.example.com'
    ])
      expect(
        [
          base_url,
          (await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, { key: 'prod', base_url }))
            .statusCode
        ],
        base_url
      ).toEqual([base_url, 400])
    const ok = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'http://10.0.0.5:3055/'
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data.base_url).toBe('http://10.0.0.5:3055')
    const dup = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://b.example.com'
    })
    expect(dup.statusCode).toBe(409)
    expect(dup.json().code).toBe('KEY_TAKEN')
    const patchBad = await req('PATCH', `/hub/environments/${ok.json().data.id}`, asAdmin, {
      base_url: 'https://b.example.com/x'
    })
    expect(patchBad.statusCode).toBe(400)
    expect(
      (
        await req('POST', '/hub/apps/999/environments', asAdmin, {
          key: 'prod',
          base_url: 'https://b.example.com'
        })
      ).statusCode
    ).toBe(404)
    expect((await req('PATCH', '/hub/environments/999', asAdmin, { position: 1 })).statusCode).toBe(
      404
    )
  })

  it('PATCH without hub_token keeps the stored token', async () => {
    const a = await createApp('efp')
    const env = (
      await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com',
        hub_token: 'plain-token-value-0123456789abcdef'
      })
    ).json().data
    const before = (await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token
    const r = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { key: 'production' })
    expect(r.statusCode).toBe(200)
    expect(r.json().data).toMatchObject({ key: 'production', hub_token: MASK })
    expect((await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token).toBe(
      before
    )
  })

  it('hub token never follows a changed address: mask/absent → 400 SECRET_REQUIRED', async () => {
    const a = await createApp('efp')
    const env = (
      await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com',
        hub_token: 'plain-token-value-0123456789abcdef'
      })
    ).json().data
    const stored = (await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token
    // (the mask itself is refused as a token: HUB_TOKEN_MASK, ruling X-7)
    for (const extra of [{}]) {
      const r = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
        base_url: 'https://evil.example.net',
        ...extra
      })
      expect(r.statusCode).toBe(400)
      expect(r.json().code).toBe('SECRET_REQUIRED')
    }
    // A token that is not text is refused before anything else.
    const notText = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://evil.example.net',
      hub_token: 42
    })
    expect(notText.statusCode).toBe(400)
    expect(notText.json().code).toBe('BAD_SECRET')
    // A port change is a different origin too.
    const port = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://efp.example.com:8443'
    })
    expect(port.statusCode).toBe(400)
    const row = await db('nivaro_hub_environments').where({ id: env.id }).first()
    expect(row.base_url).toBe('https://efp.example.com')
    expect(row.hub_token).toBe(stored)

    // Same origin (case, trailing slash) without a token (X-7: the field left out keeps it).
    const same = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://EFP.example.com/'
    })
    expect(same.statusCode).toBe(200)
    expect((await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token).toBe(
      stored
    )

    // A new token with the new address is fine.
    const moved = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://efp2.example.com',
      hub_token: 'another-token-0123456789abcdef0123'
    })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().data).toMatchObject({
      base_url: 'https://efp2.example.com',
      hub_token: MASK
    })
    const sealed = (await db('nivaro_hub_environments').where({ id: env.id }).first()).hub_token
    expect(sealed).not.toBe(stored)

    // Clearing the token with the new address is fine.
    const cleared = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://efp3.example.com',
      hub_token: null
    })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().data.hub_token).toBeNull()

    // No stored token: the address may change freely.
    const free = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, {
      base_url: 'https://efp4.example.com'
    })
    expect(free.statusCode).toBe(200)
  })

  it('hub_token that is not text or null → 400 BAD_SECRET; whitespace only clears', async () => {
    const a = await createApp('efp')
    for (const hub_token of [42, true, { t: 'x' }, ['x']]) {
      const r = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com',
        hub_token
      })
      expect([JSON.stringify(hub_token), r.statusCode, r.json().code]).toEqual([
        JSON.stringify(hub_token),
        400,
        'BAD_SECRET'
      ])
    }
    expect(await db('nivaro_hub_environments').count({ n: '*' })).toEqual([{ n: 0 }])

    const blank = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      hub_token: '   '
    })
    expect(blank.statusCode).toBe(200)
    expect(blank.json().data.hub_token).toBeNull()
    const id = blank.json().data.id

    await req('PATCH', `/hub/environments/${id}`, asAdmin, {
      hub_token: 'plain-token-value-0123456789abcdef'
    })
    const bad = await req('PATCH', `/hub/environments/${id}`, asAdmin, { hub_token: 7 })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().code).toBe('BAD_SECRET')
    expect((await db('nivaro_hub_environments').where({ id }).first()).hub_token).toMatch(
      /^enc:v1:/
    )
    const cleared = await req('PATCH', `/hub/environments/${id}`, asAdmin, { hub_token: ' \t ' })
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json().data.hub_token).toBeNull()
  })

  it('placement_id must exist (400 BAD_PLACEMENT) and be free (409 PLACEMENT_IN_USE)', async () => {
    const a = await createApp('efp')
    const [placement] = (await db('nivaro_hub_placements')
      .insert({ kind: 'dedicated', driver_id: 1, target: '{}' })
      .returning('id')
      .then((r) => r.map((x: { id: number } | number) => (typeof x === 'object' ? x.id : x)))) as [
      number
    ]
    const missing = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      placement_id: placement + 100
    })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().code).toBe('BAD_PLACEMENT')
    expect(await db('nivaro_hub_environments').count({ n: '*' })).toEqual([{ n: 0 }])

    const prod = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://efp.example.com',
      placement_id: placement
    })
    expect(prod.statusCode).toBe(200)
    const taken = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'staging',
      base_url: 'https://staging.example.com',
      placement_id: placement
    })
    expect(taken.statusCode).toBe(409)
    expect(taken.json().code).toBe('PLACEMENT_IN_USE')

    const staging = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'staging',
      base_url: 'https://staging.example.com'
    })
    const stagingId = staging.json().data.id
    const patchTaken = await req('PATCH', `/hub/environments/${stagingId}`, asAdmin, {
      placement_id: placement
    })
    expect(patchTaken.statusCode).toBe(409)
    expect(patchTaken.json().code).toBe('PLACEMENT_IN_USE')
    const patchMissing = await req('PATCH', `/hub/environments/${stagingId}`, asAdmin, {
      placement_id: placement + 100
    })
    expect(patchMissing.statusCode).toBe(400)
    expect(patchMissing.json().code).toBe('BAD_PLACEMENT')
    expect(
      (await db('nivaro_hub_environments').where({ id: stagingId }).first()).placement_id
    ).toBe(null)
    // An environment naming its own placement again is fine.
    const same = await req('PATCH', `/hub/environments/${prod.json().data.id}`, asAdmin, {
      placement_id: placement
    })
    expect(same.statusCode).toBe(200)
  })

  it('DELETE forgets the cached status and deploy history', async () => {
    const a = await createApp('efp')
    const env = (
      await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com'
      })
    ).json().data
    expect((await req('DELETE', `/hub/environments/${env.id}`, asAdmin)).statusCode).toBe(200)
    const keys = fakeRedis.del.mock.calls.flat().map(String)
    expect(keys).toContain(`nvr:hub:status:${env.id}`)
    expect(keys).toContain(`nvr:hub:deploys:${env.id}:20`)
  })

  it('every PATCH forgets the cached status; a Redis failure never fails the write', async () => {
    const a = await createApp('efp')
    const env = (
      await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://efp.example.com'
      })
    ).json().data
    const r = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { position: 3 })
    expect(r.statusCode).toBe(200)
    expect(fakeRedis.del).toHaveBeenCalledWith(`nvr:hub:status:${env.id}`)
    // …and its cached deploy history, every limit.
    const deployKeys = fakeRedis.del.mock.calls.flat().map(String)
    expect(deployKeys).toContain(`nvr:hub:deploys:${env.id}:20`)
    expect(deployKeys).toContain(`nvr:hub:deploys:${env.id}:1`)
    expect(deployKeys).toContain(`nvr:hub:deploys:${env.id}:50`)

    fakeRedis.del.mockRejectedValue(new Error('redis down'))
    const r2 = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { position: 4 })
    expect(r2.statusCode).toBe(200)
    expect(r2.json().data.position).toBe(4)

    fakeRedis.del.mockImplementation(() => new Promise(() => {}))
    const started = Date.now()
    const r3 = await req('PATCH', `/hub/environments/${env.id}`, asAdmin, { position: 5 })
    expect(r3.statusCode).toBe(200)
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('hub mode off', () => {
  it('every route answers 404', async () => {
    const saved = process.env.HUB
    delete process.env.HUB
    const off = Fastify()
    await off.register(hubRoutes, { prefix: '/hub' })
    await off.ready()
    process.env.HUB = saved
    const calls: Array<['GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string]> = [
      ['GET', '/hub/apps'],
      ['GET', '/hub/apps/1'],
      ['POST', '/hub/apps'],
      ['PATCH', '/hub/apps/1'],
      ['DELETE', '/hub/apps/1'],
      ['PUT', '/hub/apps/1/owners'],
      ['POST', '/hub/apps/1/environments'],
      ['PATCH', '/hub/environments/1'],
      ['DELETE', '/hub/environments/1']
    ]
    for (const [method, url] of calls)
      expect([
        method,
        url,
        (await off.inject({ method, url, headers: asAdmin })).statusCode
      ]).toEqual([method, url, 404])
    await off.close()
  })
})

describe('full domains: an environment edit judges its extra names like Create app', () => {
  const lb = {
    buildStatus: 'ready',
    tlsMode: 'load_balancer' as const,
    domain: 'apps.example.com',
    zones: [
      { resourceId: 31, name: 'example.com' },
      { resourceId: 32, name: 'nivaro.dev' },
      { resourceId: 33, name: 'other.org' }
    ],
    certDomains: ['apps.example.com', 'nivaro.dev']
  }

  async function onLocation() {
    const [driver] = (await db('nivaro_hub_drivers')
      .insert({ kind: 'docker', name: 'aws-east', config: '{}' })
      .returning('id')
      .then((r) => r.map((x: { id: number } | number) => (typeof x === 'object' ? x.id : x)))) as [
      number
    ]
    const [placement] = (await db('nivaro_hub_placements')
      .insert({ kind: 'dedicated', driver_id: driver, target: '{}' })
      .returning('id')
      .then((r) => r.map((x: { id: number } | number) => (typeof x === 'object' ? x.id : x)))) as [
      number
    ]
    vi.mocked(locationRulesFor).mockResolvedValue(lb as never)
    return placement
  }

  it('POST: own name, another environment and the Hub itself are refused; a good list is kept', async () => {
    const prevHubUrl = process.env.HUB_URL
    process.env.HUB_URL = 'https://hub.example.com'
    try {
      const a = await createApp('shop')
      const first = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://shop.example.com',
        extra_hostnames: ['www.shop.example.com']
      })
      expect(first.statusCode).toBe(200)
      expect(first.json().data.extra_hostnames).toEqual(['www.shop.example.com'])
      const mine = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'stage',
        base_url: 'https://stage.example.com',
        extra_hostnames: ['stage.example.com']
      })
      expect([mine.statusCode, mine.json().code]).toEqual([400, 'BAD_EXTRA_NAMES'])
      const other = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'stage',
        base_url: 'https://stage.example.com',
        extra_hostnames: ['www.shop.example.com']
      })
      expect([other.statusCode, other.json().code]).toEqual([409, 'HOSTNAME_TAKEN'])
      const hub = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'stage',
        base_url: 'https://stage.example.com',
        extra_hostnames: ['hub.example.com']
      })
      expect([hub.statusCode, hub.json().code]).toEqual([409, 'HOSTNAME_TAKEN'])
    } finally {
      if (prevHubUrl === undefined) delete process.env.HUB_URL
      else process.env.HUB_URL = prevHubUrl
    }
  })

  it('PATCH on a load-balancer location: zone, depth and a domain with no certificate yet', async () => {
    const placement = await onLocation()
    try {
      const a = await createApp('shop')
      const env = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://nivaro.dev',
        placement_id: placement
      })
      expect(env.statusCode).toBe(200)
      const id = env.json().data.id as number
      const patch = (extra: string[]) =>
        req('PATCH', `/hub/environments/${id}`, asAdmin, { extra_hostnames: extra })
      const outside = await patch(['www.elsewhere.io'])
      expect([outside.statusCode, outside.json().code]).toEqual([400, 'HOSTNAME_NOT_ALLOWED'])
      expect(outside.json().error).toContain('nivaro.dev')
      const deep = await patch(['a.b.nivaro.dev'])
      expect([deep.statusCode, deep.json().code]).toEqual([400, 'NAME_OUTSIDE_LOCATION_CERT'])
      const noCert = await patch(['www.other.org'])
      expect([noCert.statusCode, noCert.json().code]).toEqual([409, 'DOMAIN_NEEDS_CERT'])
      expect(noCert.json().error).toMatch(/Create app/)
      const ok = await patch(['www.nivaro.dev', 'x.apps.example.com'])
      expect(ok.statusCode).toBe(200)
      expect(ok.json().data.extra_hostnames).toEqual(['www.nivaro.dev', 'x.apps.example.com'])
      // A new main name outside the location's zones is refused too.
      const moved = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        base_url: 'https://shop.elsewhere.io'
      })
      expect([moved.statusCode, moved.json().code]).toEqual([400, 'HOSTNAME_NOT_ALLOWED'])
    } finally {
      vi.mocked(locationRulesFor).mockResolvedValue(null)
      await db('nivaro_hub_drivers').del()
    }
  })

  it('clearing extra names always works, even when their domain lost its certificate', async () => {
    const placement = await onLocation()
    try {
      vi.mocked(locationRulesFor).mockResolvedValue({
        ...lb,
        certDomains: ['apps.example.com', 'nivaro.dev', 'other.org']
      } as never)
      const a = await createApp('shop')
      const env = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://nivaro.dev',
        placement_id: placement,
        extra_hostnames: ['www.other.org']
      })
      expect(env.statusCode).toBe(200)
      // The other.org certificate is gone now.
      vi.mocked(locationRulesFor).mockResolvedValue(lb as never)
      const id = env.json().data.id as number
      // Sent again unchanged (the form sends every field): not judged again.
      const keep = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        extra_hostnames: ['www.other.org']
      })
      expect(keep.statusCode).toBe(200)
      const more = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        extra_hostnames: ['www.other.org', 'shop.other.org']
      })
      expect([more.statusCode, more.json().code]).toEqual([409, 'DOMAIN_NEEDS_CERT'])
      const cleared = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        extra_hostnames: null
      })
      expect(cleared.statusCode).toBe(200)
      expect(cleared.json().data.extra_hostnames).toEqual([])
    } finally {
      vi.mocked(locationRulesFor).mockResolvedValue(null)
      await db('nivaro_hub_drivers').del()
    }
  })

  it('a POST without extra names still has its base host judged', async () => {
    const placement = await onLocation()
    try {
      const a = await createApp('shop')
      const outside = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://shop.elsewhere.io',
        placement_id: placement
      })
      expect([outside.statusCode, outside.json().code]).toEqual([400, 'HOSTNAME_NOT_ALLOWED'])
      expect(await db('nivaro_hub_environments').count({ n: '*' })).toEqual([{ n: 0 }])
    } finally {
      vi.mocked(locationRulesFor).mockResolvedValue(null)
      await db('nivaro_hub_drivers').del()
    }
  })

  it('on a Docker driver a base host another environment uses is HOSTNAME_TAKEN (POST and PATCH)', async () => {
    const ids = async (rows: Promise<unknown>) =>
      ((await rows) as Array<{ id: number } | number>).map((x) =>
        typeof x === 'object' ? x.id : x
      )
    // lint-traps-ok: ids() above already turns each returned row into its id
    const [driver] = await ids(
      db('nivaro_hub_drivers')
        .insert({ kind: 'docker', name: 'plain', config: '{}' })
        .returning('id')
    )
    const placements: number[] = []
    for (let i = 0; i < 2; i++)
      placements.push(
        (
          await ids(
            db('nivaro_hub_placements')
              .insert({ kind: 'dedicated', driver_id: driver, target: '{}' })
              .returning('id')
          )
        )[0]
      )
    try {
      const a = await createApp('shop')
      const first = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://shop.example.com',
        placement_id: placements[0]
      })
      expect(first.statusCode).toBe(200)
      const again = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'stage',
        base_url: 'https://shop.example.com',
        placement_id: placements[1]
      })
      expect([again.statusCode, again.json().code]).toEqual([409, 'HOSTNAME_TAKEN'])
      const stage = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'stage',
        base_url: 'https://stage.example.com',
        placement_id: placements[1]
      })
      expect(stage.statusCode).toBe(200)
      const id = stage.json().data.id as number
      const moved = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        base_url: 'https://shop.example.com'
      })
      expect([moved.statusCode, moved.json().code]).toEqual([409, 'HOSTNAME_TAKEN'])
      // The admin form sends base_url unchanged with every save: a key rename passes.
      const renamed = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        key: 'staging',
        base_url: 'https://stage.example.com'
      })
      expect(renamed.statusCode).toBe(200)
      // Hostnames are names too.
      const hosts = await req('PATCH', `/hub/environments/${id}`, asAdmin, {
        hostnames: ['shop.example.com']
      })
      expect([hosts.statusCode, hosts.json().code]).toEqual([409, 'HOSTNAME_TAKEN'])
    } finally {
      await db('nivaro_hub_drivers').del()
    }
  })

  it('a GitLab environment keeps its old rules: a shared host and a key rename still pass', async () => {
    const a = await createApp('shop')
    const first = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://shop.example.com'
    })
    expect(first.statusCode).toBe(200)
    // No Docker placement (a GitLab target): the same host is not refused, as before.
    const twin = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'stage',
      base_url: 'https://shop.example.com'
    })
    expect(twin.statusCode).toBe(200)
    const renamed = await req('PATCH', `/hub/environments/${twin.json().data.id}`, asAdmin, {
      key: 'staging',
      base_url: 'https://shop.example.com'
    })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.key).toBe('staging')
  })

  it('a move onto a load-balancer location is judged (placement only)', async () => {
    const a = await createApp('shop')
    const env = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
      key: 'prod',
      base_url: 'https://shop.elsewhere.io'
    })
    expect(env.statusCode).toBe(200)
    const placement = await onLocation()
    try {
      const move = await req('PATCH', `/hub/environments/${env.json().data.id}`, asAdmin, {
        placement_id: placement
      })
      expect([move.statusCode, move.json().code]).toEqual([400, 'HOSTNAME_NOT_ALLOWED'])
    } finally {
      vi.mocked(locationRulesFor).mockResolvedValue(null)
      await db('nivaro_hub_drivers').del()
    }
  })

  it('more than 20 zones on the location is ZONES_TOO_MANY', async () => {
    const placement = await onLocation()
    const zones = Array.from({ length: 21 }, (_, i) => ({ resourceId: 100 + i, name: `z${i}.dev` }))
    vi.mocked(locationRulesFor).mockResolvedValue({
      ...lb,
      tlsMode: 'letsencrypt',
      zones,
      driverNames: zones.slice(0, 20).map((z, i) => ({ envId: 9000 + i, names: [z.name] }))
    } as never)
    try {
      const a = await createApp('shop')
      const used = await req('POST', `/hub/apps/${a.id}/environments`, asAdmin, {
        key: 'prod',
        base_url: 'https://www.z3.dev',
        placement_id: placement
      })
      expect(used.statusCode).toBe(200)
      const add = await req('PATCH', `/hub/environments/${used.json().data.id}`, asAdmin, {
        extra_hostnames: ['www.z20.dev']
      })
      expect([add.statusCode, add.json().code]).toEqual([409, 'ZONES_TOO_MANY'])
    } finally {
      vi.mocked(locationRulesFor).mockResolvedValue(null)
      await db('nivaro_hub_drivers').del()
    }
  })
})
