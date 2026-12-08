import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Connected mailboxes routes (migration 601): admins on their OWN browser session only; the
// stored sign-in never leaves; app-mode add + Check access; switching mode keeps the delta link.

vi.mock('../../../config.js', () => ({
  config: { ADMIN_URL: 'https://admin.example', PUBLIC_URL: 'https://api.example', APP_URLS: '' }
}))
vi.mock('../../../db/index.js', async () => {
  const { default: knex } = await import('knex')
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
vi.mock('../../../middleware/authenticate.js', () => ({
  requireAdmin: vi.fn(async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
  })
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/graph-directory.js', () => ({
  graphAppCredentials: vi.fn(async () => ({
    tenant: 'tenant-1',
    clientId: 'client-1',
    secret: 'secret-1'
  }))
}))
vi.mock('../../../services/mailboxes/app-permission.js', () => ({
  appMailReadPermission: vi.fn(async () => ({
    state: 'granted',
    detail: null,
    checked_at: '2026-12-08T00:00:00.000Z'
  }))
}))
const notes = vi.hoisted(() => ({ calls: [] as Array<{ subject: string; message: string }> }))
vi.mock('../../../services/mailboxes/run.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/mailboxes/run.js')>()),
  notifyMailboxAdmins: vi.fn(async (_app: unknown, note: { subject: string; message: string }) => {
    notes.calls.push(note)
  })
}))
const checks = vi.hoisted(() => ({ calls: [] as unknown[] }))
vi.mock('../../../services/mailboxes/connect.js', () => ({
  checkMailboxAccess: vi.fn(async (_deps: unknown, args: { mailbox: string; mode: string }) => {
    checks.calls.push(args)
    return {
      ok: false,
      mode: args.mode,
      mailbox: args.mailbox,
      detail: 'The app has no Mail.Read application permission for x',
      graph_status: 403,
      graph_code: 'ErrorAccessDenied'
    }
  })
}))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { up } = await import('../../../db/migrations/601_mailbox_connections.js')
const { mailboxRoutes } = await import('../../../routes/mailboxes.js')
const { logActivity } = await import('../../../services/activity.js')

type Who =
  | 'admin'
  | 'member'
  | 'masquerade'
  | 'api-key'
  | 'token'
  | 'mcp'
  | 'key-sim'
  | 'device'
  | 'oauth'
type Session = Record<string, unknown>
const sessions: Session[] = []

async function buildApp() {
  const app = Fastify()
  app.decorateRequest('session', null as never)
  app.addHook('onRequest', async (req) => {
    const who = (req.headers['x-who'] as Who) ?? 'admin'
    const r = req as unknown as Record<string, unknown>
    r.user = { id: '11111111-1111-4111-8111-111111111111', account_kind: null }
    r.isAdmin = who !== 'member'
    r.authMethod =
      who === 'token' || who === 'device' || who === 'oauth' || who === 'masquerade'
        ? who
        : 'session'
    if (who === 'masquerade') r.masqueradeAdminId = 'admin-2'
    // A run-as key (nvq_) is a session-shaped caller acting as someone else.
    if (who === 'key-sim') {
      r.apiKeySimulatedId = 9
      r.masqueradeAdminId = 'admin-2'
    }
    if (who === 'api-key') r.apiKeyId = 7
    if (who === 'mcp') r.mcpInner = true
    const s: Session = {}
    sessions.push(s)
    r.session = s
  })
  await app.register(mailboxRoutes, { prefix: '/mailboxes' })
  await app.ready()
  return app
}

let app: Awaited<ReturnType<typeof buildApp>>
beforeAll(async () => {
  await up(db)
  await db.schema.createTable('nivaro_settings_overrides', (t) => {
    t.increments('id')
    t.string('instance_key', 100)
    t.text('data')
    t.timestamp('updated_at')
  })
  app = await buildApp()
})
afterAll(async () => {
  await app.close()
  await db.destroy()
})
const saved = { ...process.env }
beforeEach(async () => {
  delete process.env.CLOUD_META_DB_URL
  delete process.env.HUB_SHARED_DEPLOYMENT
  process.env.MAILBOX_APP_ALLOWLIST = 'shared@example.com, other@example.com'
  sessions.length = 0
  checks.calls.length = 0
  notes.calls.length = 0
  vi.mocked(logActivity).mockClear()
  await db('nivaro_settings_overrides').del()
  await db('nivaro_mailbox_messages').del()
  await db('nivaro_mailbox_connections').del()
})
afterEach(() => {
  process.env = { ...saved }
})

const MB = 'Shared@Example.com'

describe('guards', () => {
  const writes: Array<{ method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }> = [
    { method: 'POST', url: '/mailboxes/connect', payload: { mailbox: MB } },
    { method: 'POST', url: '/mailboxes', payload: { mailbox: MB, auth_mode: 'app' } },
    { method: 'POST', url: '/mailboxes/check', payload: { mailbox: MB, auth_mode: 'app' } },
    { method: 'PATCH', url: '/mailboxes/1', payload: { enabled: false } },
    { method: 'POST', url: '/mailboxes/1/disconnect' }
  ]
  for (const who of ['masquerade', 'api-key', 'token', 'mcp'] as const)
    it(`${who}: every connect / write / check is refused OWN_SESSION_ONLY`, async () => {
      for (const w of writes) {
        const res = await app.inject({ ...w, headers: { 'x-who': who } })
        expect(res.statusCode, `${who} ${w.method} ${w.url}`).toBe(403)
        expect(res.json().code).toBe('OWN_SESSION_ONLY')
      }
      expect(sessions.every((s) => !s.mailboxConnect)).toBe(true)
      expect(await db('nivaro_mailbox_connections').count({ n: '*' })).toEqual([{ n: 0 }])
    })

  it('a non-admin is refused everything, reads included', async () => {
    for (const w of [{ method: 'GET' as const, url: '/mailboxes' }, ...writes]) {
      const res = await app.inject({ ...w, headers: { 'x-who': 'member' } })
      expect(res.statusCode).toBe(403)
    }
  })

  it('Nivaro Cloud: 404 MAILBOXES_UNAVAILABLE', async () => {
    process.env.CLOUD_META_DB_URL = 'mssql://meta'
    const res = await app.inject({ url: '/mailboxes' })
    expect(res.statusCode).toBe(404)
    expect(res.json().code).toBe('MAILBOXES_UNAVAILABLE')
  })
})

describe('connect (delegated)', () => {
  const ORIGIN = { origin: 'https://admin.example' }
  it('POST answers the Microsoft URL (PKCE + Mail.Read.Shared); the session holds the verifier', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mailboxes/connect',
      headers: ORIGIN,
      payload: { mailbox: MB, returnTo: 'https://admin.example/settings' }
    })
    expect(res.statusCode).toBe(200)
    const loc = new URL(res.json().data.url)
    expect(loc.origin).toBe('https://login.microsoftonline.com')
    expect(loc.searchParams.get('code_challenge_method')).toBe('S256')
    expect(loc.searchParams.get('scope')).toContain('Mail.Read.Shared')
    expect(loc.searchParams.get('scope')).toContain('offline_access')
    expect(loc.searchParams.get('redirect_uri')).toBe('https://admin.example/api/auth/callback')
    const s = sessions[0].mailboxConnect as Record<string, string>
    expect(s.mailbox).toBe('shared@example.com')
    expect(s.state).toBe(loc.searchParams.get('state'))
    expect(s.verifier.length).toBeGreaterThan(40)
    expect(loc.searchParams.get('code_challenge')).not.toBe(s.verifier)
  })

  it('refuses a request from another origin (or none) and starts nothing', async () => {
    for (const headers of [{ origin: 'https://evil.example' }, {}]) {
      const res = await app.inject({
        method: 'POST',
        url: '/mailboxes/connect',
        headers,
        payload: { mailbox: MB }
      })
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('MAILBOX_ORIGIN')
    }
    expect(sessions.every((s) => !s.mailboxConnect)).toBe(true)
  })

  it('the state-setting GET is gone', async () => {
    expect((await app.inject({ url: `/mailboxes/connect?mailbox=${MB}` })).statusCode).toBe(404)
  })

  it('refuses a missing or malformed mailbox address', async () => {
    for (const mailbox of [undefined, 'not-an-address', 'a@b'])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/mailboxes/connect',
            headers: ORIGIN,
            payload: { mailbox }
          })
        ).statusCode
      ).toBe(400)
  })
})

describe('app-mode allowlist (MAILBOX_APP_ALLOWLIST)', () => {
  it('unset: app mode is refused everywhere, the connected check still works', async () => {
    delete process.env.MAILBOX_APP_ALLOWLIST
    const add = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(add.statusCode).toBe(403)
    expect(add.json().code).toBe('MAILBOX_NOT_ALLOWED')
    expect(add.json().error).toMatch(/MAILBOX_APP_ALLOWLIST/)
    const check = await app.inject({
      method: 'POST',
      url: '/mailboxes/check',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(check.statusCode).toBe(403)
    const delegated = await app.inject({
      method: 'POST',
      url: '/mailboxes/check',
      payload: { mailbox: MB, auth_mode: 'connected' }
    })
    expect(delegated.statusCode).toBe(200)
    expect(checks.calls).toHaveLength(1)
    expect(await db('nivaro_mailbox_connections').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('an address outside the list is refused; PATCH to app mode too', async () => {
    const add = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: 'ceo@example.com', auth_mode: 'app' }
    })
    expect(add.statusCode).toBe(403)
    await db('nivaro_mailbox_connections').insert({
      mailbox_address: 'ceo@example.com',
      auth_mode: 'connected',
      refresh_token: 'enc:v1:x'
    })
    const id = (await db('nivaro_mailbox_connections').first('id')).id
    const patch = await app.inject({
      method: 'PATCH',
      url: `/mailboxes/${id}`,
      payload: { auth_mode: 'app' }
    })
    expect(patch.statusCode).toBe(403)
    expect(patch.json().code).toBe('MAILBOX_NOT_ALLOWED')
    expect((await db('nivaro_mailbox_connections').first()).auth_mode).toBe('connected')
  })

  it('status says which addresses app mode may read', async () => {
    const res = await app.inject({ url: '/mailboxes' })
    expect(res.json().data.app_allowlist).toEqual(['shared@example.com', 'other@example.com'])
    expect(res.json().data.app_mail_read.state).toBe('granted')
  })
})

describe('app mode, Check access, switching', () => {
  it('POST / adds an app-mode connection and stores the failed check as its last error', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(res.statusCode).toBe(200)
    const body = res.json().data
    expect(body.connection).toMatchObject({
      mailbox_address: 'shared@example.com',
      auth_mode: 'app',
      has_sign_in: false
    })
    expect(body.check).toMatchObject({ ok: false, graph_code: 'ErrorAccessDenied' })
    expect(body.connection.last_error).toMatch(/Mail\.Read application permission/)
  })

  it("POST / refuses auth_mode 'connected' (that one is added by signing in)", async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: MB, auth_mode: 'connected' }
    })
    expect(res.statusCode).toBe(400)
  })

  it('POST /check runs the probe in the chosen mode', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mailboxes/check',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(res.json().data).toMatchObject({ ok: false, graph_status: 403 })
    expect(checks.calls).toEqual([
      expect.objectContaining({ mailbox: 'shared@example.com', mode: 'app' })
    ])
  })

  it('GET / never answers the sealed sign-in or the delta link', async () => {
    await db('nivaro_mailbox_connections').insert({
      mailbox_address: 'shared@example.com',
      refresh_token: 'enc:v1:secret',
      delta_link: 'https://graph.microsoft.com/v1.0/x?$deltatoken=t',
      auth_mode: 'connected'
    })
    const res = await app.inject({ url: '/mailboxes' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).not.toContain('enc:v1:secret')
    expect(res.body).not.toContain('deltatoken')
    expect(res.json().data.connections[0]).toMatchObject({
      has_sign_in: true,
      auth_mode: 'connected'
    })
  })

  it('PATCH auth_mode switches the token source and keeps the delta link + sign-in', async () => {
    await db('nivaro_mailbox_connections').insert({
      mailbox_address: 'shared@example.com',
      refresh_token: 'enc:v1:secret',
      delta_link: 'https://graph.microsoft.com/v1.0/x?$deltatoken=t',
      auth_mode: 'connected',
      last_error: 'old'
    })
    const id = (await db('nivaro_mailbox_connections').first('id')).id
    const res = await app.inject({
      method: 'PATCH',
      url: `/mailboxes/${id}`,
      payload: { auth_mode: 'app' }
    })
    expect(res.statusCode).toBe(200)
    const row = await db('nivaro_mailbox_connections').first()
    expect(row.auth_mode).toBe('app')
    expect(row.delta_link).toBe('https://graph.microsoft.com/v1.0/x?$deltatoken=t')
    expect(row.refresh_token).toBe('enc:v1:secret')
    expect(row.last_error).toBeNull()
    expect(
      (await app.inject({ method: 'PATCH', url: `/mailboxes/${id}`, payload: { auth_mode: 'x' } }))
        .statusCode
    ).toBe(400)
  })

  it('disconnect forgets the connection and what it delivered', async () => {
    await db('nivaro_mailbox_connections').insert({ mailbox_address: 'shared@example.com' })
    const id = (await db('nivaro_mailbox_connections').first('id')).id
    await db('nivaro_mailbox_messages').insert({ connection_id: id, message_key: 'k' })
    const res = await app.inject({ method: 'POST', url: `/mailboxes/${id}/disconnect` })
    expect(res.statusCode).toBe(200)
    expect(await db('nivaro_mailbox_connections').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(await db('nivaro_mailbox_messages').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(
      (await app.inject({ method: 'POST', url: `/mailboxes/${id}/disconnect` })).statusCode
    ).toBe(404)
  })
})

describe('PUT /app-allowlist (the stored list)', () => {
  const put = (payload: unknown, who: Who = 'admin') =>
    app.inject({
      method: 'PUT',
      url: '/mailboxes/app-allowlist',
      headers: { 'x-who': who },
      payload: payload as object
    })
  beforeEach(() => {
    delete process.env.MAILBOX_APP_ALLOWLIST
  })

  it('refused for anyone but an admin on their own browser session', async () => {
    for (const who of [
      'masquerade',
      'api-key',
      'token',
      'mcp',
      'key-sim',
      'device',
      'oauth'
    ] as const) {
      const res = await put({ app_allowlist: [MB] }, who)
      expect(res.statusCode, who).toBe(403)
      expect(res.json().code, who).toBe('OWN_SESSION_ONLY')
    }
    expect((await put({ app_allowlist: [MB] }, 'member')).statusCode).toBe(403)
    expect(await db('nivaro_settings_overrides').count({ n: '*' })).toEqual([{ n: 0 }])
    expect(logActivity).not.toHaveBeenCalled()
    expect(notes.calls).toHaveLength(0)
  })

  it('refused in Nivaro Cloud (404) and on a Hub shared deployment (409)', async () => {
    process.env.CLOUD_META_DB_URL = 'mssql://meta'
    const cloud = await put({ app_allowlist: [MB] })
    expect(cloud.statusCode).toBe(404)
    expect(cloud.json().code).toBe('MAILBOXES_UNAVAILABLE')
    delete process.env.CLOUD_META_DB_URL
    process.env.HUB_SHARED_DEPLOYMENT = 'shared-1'
    const shared = await put({ app_allowlist: [MB] })
    expect(shared.statusCode).toBe(409)
    expect(shared.json().code).toBe('APP_MODE_UNAVAILABLE')
    expect(await db('nivaro_settings_overrides').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('409 ENV_OWNS_ALLOWLIST while the env sets the list; the card is told it is read-only', async () => {
    process.env.MAILBOX_APP_ALLOWLIST = 'env@example.com'
    const res = await put({ app_allowlist: [MB] })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('ENV_OWNS_ALLOWLIST')
    const status = (await app.inject({ url: '/mailboxes' })).json().data
    expect(status.app_allowlist).toEqual(['env@example.com'])
    expect(status.app_allowlist_state).toMatchObject({
      source: 'env',
      locked: true,
      env_name: 'MAILBOX_APP_ALLOWLIST'
    })
  })

  it('env set but naming no valid mailbox: app mode off over a stored list, saves still 409', async () => {
    await put({ app_allowlist: [MB] })
    process.env.MAILBOX_APP_ALLOWLIST = '*@example.com, not-an-address'
    const res = await put({ app_allowlist: ['two@example.com'] })
    expect(res.statusCode).toBe(409)
    expect(res.json().code).toBe('ENV_OWNS_ALLOWLIST')
    const add = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(add.statusCode).toBe(403)
    expect(add.json().error).toMatch(/set but names no valid mailbox, so app permission is off/)
    const status = (await app.inject({ url: '/mailboxes' })).json().data
    expect(status.app_allowlist).toEqual([])
    expect(status.app_allowlist_state).toMatchObject({
      source: 'env',
      env_no_valid: true,
      env_invalid: ['*@example.com', 'not-an-address'],
      stored: ['shared@example.com']
    })
  })

  it('validates every entry and the length', async () => {
    const bad = await put({
      app_allowlist: ['ok@example.com', '*@example.com', 'two@a.com,b@a.com']
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({
      code: 'ALLOWLIST_INVALID',
      invalid: ['*@example.com', 'two@a.com,b@a.com']
    })
    const long = await put({
      app_allowlist: Array.from({ length: 21 }, (_, i) => `m${i}@example.com`)
    })
    expect(long.json().code).toBe('ALLOWLIST_TOO_LONG')
    expect((await put({})).statusCode).toBe(400)
    expect(await db('nivaro_settings_overrides').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('saves, logs before → after, tells every admin, and feeds app mode', async () => {
    const res = await put({ app_allowlist: [MB, 'shared@example.com', 'Two@Example.com'] })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      added: ['shared@example.com', 'two@example.com'],
      removed: [],
      stops_reading: [],
      state: { source: 'setting', list: ['shared@example.com', 'two@example.com'] }
    })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'mailbox-allowlist',
        collection: 'nivaro_settings_overrides',
        comment:
          "Mailboxes the app's own permission may read: none → shared@example.com, two@example.com"
      })
    )
    expect(notes.calls).toHaveLength(1)
    expect(notes.calls[0].message).toMatch(/added shared@example\.com, two@example\.com/)
    // The stored list is what app mode now allows.
    const add = await app.inject({
      method: 'POST',
      url: '/mailboxes',
      payload: { mailbox: MB, auth_mode: 'app' }
    })
    expect(add.statusCode).toBe(200)
    const outside = await app.inject({
      method: 'POST',
      url: '/mailboxes/check',
      payload: { mailbox: 'ceo@example.com', auth_mode: 'app' }
    })
    expect(outside.statusCode).toBe(403)
    expect(outside.json().error).toMatch(/not on the list of mailboxes/)
    const status = (await app.inject({ url: '/mailboxes' })).json().data
    expect(status.app_allowlist).toEqual(['shared@example.com', 'two@example.com'])
    expect(status.app_allowlist_state).toMatchObject({ source: 'setting', locked: false })
  })

  it('removing a mailbox an app-mode connection reads says it stops; no change = no log', async () => {
    await put({ app_allowlist: [MB, 'two@example.com'] })
    await db('nivaro_mailbox_connections').insert({
      mailbox_address: 'shared@example.com',
      auth_mode: 'app',
      enabled: true
    })
    vi.mocked(logActivity).mockClear()
    notes.calls.length = 0
    const same = await put({
      app_allowlist: ['shared@example.com', 'two@example.com'],
      base: ['shared@example.com', 'two@example.com']
    })
    expect(same.statusCode).toBe(200)
    expect(logActivity).not.toHaveBeenCalled()
    expect(notes.calls).toHaveLength(0)
    const stale = await put({ app_allowlist: ['two@example.com'], base: ['two@example.com'] })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().code).toBe('ALLOWLIST_STALE')
    const res = await put({
      app_allowlist: ['two@example.com'],
      base: ['shared@example.com', 'two@example.com']
    })
    expect(res.json().data).toMatchObject({
      removed: ['shared@example.com'],
      stops_reading: ['shared@example.com']
    })
    expect(notes.calls[0].message).toMatch(/No longer read: shared@example\.com/)
  })
})
