import { randomBytes } from 'node:crypto'
import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { expect, vi } from 'vitest'
import { PARTNER_PROOF_HEADER, resetPartnerHostsForTest } from '../../services/partner-hosts.js'

/**
 * Shared harness for the partner route tests (src/routes/partner/*.test.ts; not a test file).
 * It lives under src/test so the build (tsconfig.build.json) and the source guards skip it.
 * Each test file keeps its own vi.mock stubs (vitest hoists those per file) and points the
 * common ones here:
 *
 *   vi.mock('../../db/index.js', async (orig) => (await import('../../test/helpers/partner-routes.js')).dbMock(await orig()))
 *   vi.mock('../../middleware/authenticate.js', async () => (await import('../../test/helpers/partner-routes.js')).authMock())
 *   vi.mock('../../services/partner/wall.js', async () => (await import('../../test/helpers/partner-routes.js')).wallMock())
 *   vi.mock('../../services/partner/shares.js', async () => (await import('../../test/helpers/partner-routes.js')).sharesMock())
 *   vi.mock('../../services/partner/audit.js', async (orig) => (await import('../../test/helpers/partner-routes.js')).auditMock(await orig()))
 *
 * `boot(routes)` makes the schema (users, members, comments, notifications, files), seeds two
 * organisations and a staff user, and mounts `routes` under /api/partner with the partner error
 * handler, the host gate first and a partner-host proof.
 */

export const h = {
  knex: null as unknown,
  callers: {} as Record<string, unknown>,
  may: {} as Record<string, string | null>,
  /** Collections with a view in the callers' workspace (lower case). */
  views: new Set<string>(['tasks']),
  /** partnerItemKey: a raw id that resolves to another stored key (absent = the id itself). */
  keys: {} as Record<string, string>
}
/** A fake Redis for the per-user limiter: counters by key, and `throws` to make it fail. */
export const redisFake = {
  counters: new Map<string, number>(),
  throws: false,
  incr: async (k: string) => {
    if (redisFake.throws) throw new Error('connect ECONNREFUSED 10.0.0.5:6379')
    const n = (redisFake.counters.get(k) ?? 0) + 1
    redisFake.counters.set(k, n)
    return n
  },
  ttl: async () => 100,
  expire: async () => 1
}

/** One route's limiter: over the limit answers RATE_LIMITED, a failing Redis answers BUSY. */
export async function expectRateLimited(req: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  url: string
  user: string
}): Promise<void> {
  const { PARTNER_API_RATE_MAX } = await import('../../routes/partner/guard.js')
  const go = () => ctx.app.inject({ method: req.method, url: req.url, headers: hdr(req.user) })
  redisFake.counters.clear()
  redisFake.counters.set(
    `nvr:partner-api:${await tenantKey()}:${req.user.toLowerCase()}`,
    PARTNER_API_RATE_MAX
  )
  const over = await go()
  expect(over.statusCode).toBe(429)
  expect(over.json().error.code).toBe('RATE_LIMITED')
  redisFake.counters.clear()
  redisFake.throws = true
  try {
    const busy = await go()
    expect(busy.statusCode).toBe(503)
    expect(busy.json().error.code).toBe('BUSY')
    expect(busy.body).not.toContain('ECONNREFUSED')
  } finally {
    redisFake.throws = false
    redisFake.counters.clear()
  }
}

async function tenantKey(): Promise<string> {
  return (await import('../../services/tenant-rooms.js')).currentTenantKey()
}

export const ctx = { app: null as unknown as FastifyInstance, k: null as unknown as Knex }

export const WS = '11111111-1111-4111-8111-111111111111'
export const ORG_A = '22222222-2222-4222-8222-22222222222a'
export const ORG_B = '22222222-2222-4222-8222-22222222222b'
export const A1 = '33333333-3333-4333-8333-33333333333a'
export const A2 = '33333333-3333-4333-8333-33333333333c'
export const B1 = '33333333-3333-4333-8333-33333333333b'
export const STAFF = '44444444-4444-4444-8444-444444444444'
export const PROOF = randomBytes(24).toString('hex')
export const HOST = 'partners.example.com'

export const hdr = (user?: string) => ({
  host: HOST,
  [PARTNER_PROOF_HEADER]: PROOF,
  ...(user ? { 'x-user': user } : {})
})
export const caller = (userId: string, orgId: string, isOrgAdmin = false) => ({
  userId,
  orgId,
  orgItemId: '1',
  workspaceId: WS,
  isOrgAdmin
})

/** `db` is one in-memory SQLite database. */
export async function dbMock(real: object) {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { ...real, db: h.knex }
}

/** authenticate: the user is the `x-user` header; none = 401. */
export function authMock() {
  return {
    authenticate: vi.fn(async (req: { headers: Record<string, string>; user?: unknown }) => {
      const id = req.headers['x-user']
      if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
      req.user = { id }
    })
  }
}

/** The wall: `h.callers[userId]` is a partner caller, anyone else internal; `h.may` is
 *  `${orgId}:${collection}:${item}` → may (absent = not visible). */
export function wallMock() {
  return {
    partnerWallOf: vi.fn(async (user: { id: string } | undefined) => {
      const c = user ? h.callers[user.id] : undefined
      return c ? { kind: 'partner', caller: c } : { kind: 'internal' }
    }),
    partnerMayOn: vi.fn(
      async (c: { orgId: string }, col: string, id: string) =>
        h.may[`${c.orgId}:${col}:${id}`] ?? null
    )
  }
}

/** Every id resolves to itself except 'missing'. */
/** The partner config: `h.views` lists the collections with a view (any field). */
export function configMock(real: object) {
  return {
    ...real,
    partnerViewFor: vi.fn(async (_ws: string, col: string) =>
      h.views.has(String(col).toLowerCase())
        ? {
            workspaceId: WS,
            collection: String(col).toLowerCase(),
            readable: ['title'],
            writable: [],
            filterable: [],
            mayCreate: false,
            shareField: null,
            shareFieldMay: 'read',
            ownerField: null,
            parentField: null,
            transitions: [],
            formLayout: null
          }
        : null
    )
  }
}

export function sharesMock() {
  return {
    partnerItemKey: vi.fn(async (_c: string, id: string) =>
      id === 'missing' ? null : (h.keys[id] ?? String(id))
    )
  }
}

/** The real audit module with the writers stubbed (partnerOrgNames stays real). */
export function auditMock(real: object) {
  return {
    ...real,
    partnerAudit: vi.fn(async () => {}),
    listPartnerActivity: vi.fn(async () => [])
  }
}

async function schema() {
  await import('../../db/index.js')
  const k = h.knex as Knex
  ctx.k = k
  await k.schema.createTable('nivaro_users', (t) => {
    t.string('id').primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
  })
  await k.schema.createTable('nivaro_partner_members', (t) => {
    t.string('user_id').primary()
    t.string('org_id')
    t.boolean('is_org_admin')
    t.string('status')
  })
  await k.schema.createTable('nivaro_comments', (t) => {
    t.string('id').primary()
    t.string('collection')
    t.string('item')
    t.string('user')
    t.text('text')
    t.string('partner_org_id')
    t.string('reply_to')
    t.datetime('created_at')
    t.datetime('updated_at')
    t.datetime('deleted_at')
  })
  await k.schema.createTable('nivaro_notifications', (t) => {
    t.increments('id')
    t.datetime('timestamp')
    t.string('status').defaultTo('inbox')
    t.string('recipient')
    t.string('subject')
    t.text('message')
    t.string('category')
    t.text('target')
    t.text('detail')
    t.datetime('read_at')
  })
  await k.schema.createTable('nivaro_files', (t) => {
    t.string('id').primary()
    t.string('filename_download')
  })
  await k.schema.createTable('nivaro_partner_file_shares', (t) => {
    t.increments('id')
    t.string('collection')
    t.string('item')
    t.string('file_id')
    t.string('org_id')
    t.string('source')
  })
  await k('nivaro_users').insert([
    { id: A1, first_name: 'Ann', last_name: 'Adams', email: 'a1@a.test' },
    { id: A2, first_name: 'Al', last_name: 'Aker', email: 'a2@a.test' },
    { id: B1, first_name: 'Bob', last_name: 'Best', email: 'b1@b.test' },
    { id: STAFF, first_name: 'Sam', last_name: 'Secret', email: 's@internal.test' }
  ])
  await k('nivaro_partner_members').insert([
    { user_id: A1, org_id: ORG_A, is_org_admin: true, status: 'active' },
    { user_id: A2, org_id: ORG_A, is_org_admin: false, status: 'active' },
    { user_id: B1, org_id: ORG_B, is_org_admin: true, status: 'active' }
  ])
  h.callers[A1] = caller(A1, ORG_A, true)
  h.callers[A2] = caller(A2, ORG_A)
  h.callers[B1] = caller(B1, ORG_B, true)
}

export async function boot(routes: (a: FastifyInstance) => Promise<void>): Promise<void> {
  resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([{ host: HOST, workspace: WS, routes: [] }]),
    PARTNER_HOST_PROOF: PROOF
  })
  await schema()
  const { partnerErrorHandler, partnerHostOnly, partnerNotFound } = await import(
    '../../routes/partner/guard.js'
  )
  const app = Fastify({ logger: false })
  app.decorate('redis', redisFake as never)
  await app.register(multipart)
  await app.register(
    async (scope) => {
      scope.setErrorHandler(partnerErrorHandler)
      scope.setNotFoundHandler(partnerNotFound)
      scope.addHook('onRoute', (r) => {
        const given = r.preHandler
        const list = given == null ? [] : Array.isArray(given) ? [...given] : [given]
        r.preHandler = [partnerHostOnly as never, ...list]
      })
      await scope.register(routes)
    },
    { prefix: '/api/partner' }
  )
  await app.ready()
  ctx.app = app
}

export async function shutdown(): Promise<void> {
  await ctx.app?.close()
  resetPartnerHostsForTest()
}
