import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// An app's consent to Hub browser journeys (routes/hub-journey-consent.ts): it lets the Hub mint
// keys into this app, so only an administrator on their OWN browser session may change it — never
// an API key, a run-as key, View-as, an MCP call or a service account. Logged.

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
  const admin = async (req: FastifyRequest) => {
    const h = req.headers as Record<string, string | undefined>
    if (!h['x-user']) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { id: h['x-user'], status: 'active', account_kind: h['x-kind'] ?? null } as never
    req.isAdmin = h['x-admin'] === '1'
    req.authMethod = (h['x-auth'] ?? 'session') as never
    if (h['x-key']) (req as unknown as { apiKeyId: number }).apiKeyId = 7
    if (h['x-viewas']) req.masqueradeAdminId = 'ADMIN-2'
    if (h['x-mcp']) req.mcpInner = true as never
    if (!req.isAdmin)
      throw Object.assign(new Error('Forbidden'), { statusCode: 403, code: 'ADMIN_ONLY' })
  }
  return { requireAdmin: vi.fn(admin), requireAuth: vi.fn(admin), authenticate: vi.fn(admin) }
})
const logActivity = vi.fn(async () => 1)
vi.mock('../../../services/activity.js', () => ({ logActivity }))

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const { hubJourneyConsentRoutes } = await import('../../../routes/hub-journey-consent.js')
const verify = await import('../../../services/hub-link/verify.js')

let app: FastifyInstance
const ADMIN = { 'x-user': 'ADMIN-1', 'x-admin': '1' }

beforeAll(async () => {
  await db.schema.createTable('nivaro_extension_settings', (t) => {
    t.increments('id')
    t.string('extension_id')
    t.string('key')
    t.text('value')
    t.dateTime('updated_at')
    t.unique(['extension_id', 'key'])
  })
  app = Fastify()
  await app.register(hubJourneyConsentRoutes, { prefix: '/api/hub-journeys' })
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

const put = (headers: Record<string, string>, enabled: unknown = true) =>
  app.inject({ method: 'PUT', url: '/api/hub-journeys/consent', headers, payload: { enabled } })

describe('hub journeys consent', () => {
  it('refuses non-administrators', async () => {
    const r = await put({ 'x-user': 'U-1' })
    expect(r.statusCode).toBe(403)
  })

  it('refuses anything that is not the administrator’s own session', async () => {
    for (const extra of <Array<Record<string, string>>>[
      { 'x-auth': 'api_key', 'x-key': '1' },
      { 'x-auth': 'key_sim' },
      { 'x-viewas': '1' },
      { 'x-mcp': '1' },
      { 'x-auth': 'bearer' },
      { 'x-kind': 'service' }
    ]) {
      const r = await put({ ...ADMIN, ...extra })
      expect(r.statusCode, JSON.stringify(extra)).toBe(403)
      expect(r.json().code).toBe('OWN_SESSION_ONLY')
    }
    expect((await verify.browserJourneysAllowed()).enabled).toBe(false)
    expect(logActivity).not.toHaveBeenCalled()
  })

  it('an administrator on their own session turns it on and off; each change is logged', async () => {
    const bad = await put(ADMIN, 'yes')
    expect(bad.statusCode).toBe(400)
    const on = await put(ADMIN, true)
    expect(on.statusCode).toBe(200)
    expect(on.json().data).toMatchObject({ enabled: true, by: 'ADMIN-1' })
    expect(logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'hub-journeys-consent', user: 'ADMIN-1' })
    )
    const read = await app.inject({
      method: 'GET',
      url: '/api/hub-journeys/consent',
      headers: ADMIN
    })
    expect(read.json().data.enabled).toBe(true)
    const off = await put(ADMIN, false)
    expect(off.json().data.enabled).toBe(false)
  })

  it('is closed to connected apps (OAuth / MCP tokens) by the OAuth write list', async () => {
    const src = (await import('node:fs')).readFileSync(
      (await import('node:path')).join(import.meta.dirname, '../../../services/mcp-config.ts'),
      'utf8'
    )
    expect(src).toMatch(/hub\\\/signin\|hub-journeys[|)]/)
  })
})
