import { randomBytes } from 'node:crypto'
import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PARTNER_PROOF_HEADER, resetPartnerHostsForTest } from '../../services/partner-hosts.js'

const h = vi.hoisted(() => ({
  knex: null as unknown,
  callers: {} as Record<string, unknown>,
  may: {} as Record<string, string | null>
}))
vi.mock('../../db/index.js', async (orig) => {
  const real = await orig<typeof import('../../db/index.js')>()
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
})
vi.mock('../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(async (req: { headers: Record<string, string>; user?: unknown }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
    req.user = { id }
  })
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async (user: { id: string } | undefined) => {
    const c = user ? h.callers[user.id] : undefined
    return c ? { kind: 'partner', caller: c } : { kind: 'internal' }
  }),
  partnerMayOn: vi.fn(async (c: { orgId: string }, col: string, id: string) => {
    return h.may[`${c.orgId}:${col}:${id}`] ?? null
  })
}))
vi.mock('../../services/partner/shares.js', () => ({
  partnerItemKey: vi.fn(async (_c: string, id: string) => (id === 'missing' ? null : String(id)))
}))
vi.mock('../../services/partner/audit.js', () => ({
  partnerAudit: vi.fn(async () => {}),
  listPartnerActivity: vi.fn(async () => [])
}))
vi.mock('../../services/record-events.js', () => ({ announceRecordAspect: vi.fn() }))

const WS = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-22222222222a'
const ORG_B = '22222222-2222-4222-8222-22222222222b'
const A1 = '33333333-3333-4333-8333-33333333333a'
const A2 = '33333333-3333-4333-8333-33333333333c'
const B1 = '33333333-3333-4333-8333-33333333333b'
const STAFF = '44444444-4444-4444-8444-444444444444'
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const hdr = (user?: string) => ({
  host: HOST,
  [PARTNER_PROOF_HEADER]: PROOF,
  ...(user ? { 'x-user': user } : {})
})
const caller = (userId: string, orgId: string, isOrgAdmin = false) => ({
  userId,
  orgId,
  orgItemId: '1',
  workspaceId: WS,
  isOrgAdmin
})

let k: Knex
let app: FastifyInstance

async function schema() {
  await import('../../db/index.js')
  k = h.knex as Knex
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
    t.datetime('read_at')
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

async function boot(routes: (a: FastifyInstance) => Promise<void>) {
  resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([{ host: HOST, workspace: WS, routes: [] }]),
    PARTNER_HOST_PROOF: PROOF
  })
  await schema()
  const { partnerErrorHandler, partnerHostOnly, partnerNotFound } = await import('./guard.js')
  app = Fastify({ logger: false })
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
}
afterAll(async () => {
  await app?.close()
  resetPartnerHostsForTest()
})

const { notificationsRoutes } = await import('./notifications.js')
beforeAll(() => boot(notificationsRoutes))
beforeEach(async () => {
  await k('nivaro_notifications').del()
  await k('nivaro_notifications').insert([
    {
      recipient: A1,
      subject: 'p1',
      category: 'partner',
      timestamp: new Date(2026, 0, 1),
      target: JSON.stringify({ kind: 'external', url: 'https://partners.example.com/records/x/1' })
    },
    {
      recipient: A1,
      subject: 'internal one',
      category: 'comment',
      timestamp: new Date(2026, 0, 2)
    },
    { recipient: A1, subject: 'no category', category: null, timestamp: new Date(2026, 0, 3) },
    { recipient: B1, subject: 'b only', category: 'partner', timestamp: new Date(2026, 0, 4) }
  ])
})

describe('partner notifications', () => {
  it("lists only the caller's partner-category rows", async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/partner/notifications',
      headers: hdr(A1)
    })
    const data = res.json().data
    expect(data.map((n: { subject: string }) => n.subject)).toEqual(['p1'])
    expect(data[0].link).toBe('https://partners.example.com/records/x/1')
  })

  it('marks only own partner rows read', async () => {
    const rows = await k('nivaro_notifications').select('id', 'subject')
    const id = (s: string) => rows.find((r: { subject: string }) => r.subject === s).id
    const res = await app.inject({
      method: 'POST',
      url: '/api/partner/notifications/read',
      headers: hdr(A1),
      payload: { ids: [id('p1'), id('b only'), id('internal one')] }
    })
    expect(res.json().data.updated).toBe(1)
    const after = await k('nivaro_notifications').select('subject', 'status')
    expect(
      after
        .filter((r: { status: string }) => r.status === 'read')
        .map((r: { subject: string }) => r.subject)
    ).toEqual(['p1'])
  })

  it('refuses a bad ids body', async () => {
    for (const payload of [{}, { ids: [] }, { ids: ['x'] }, { ids: [1.5] }]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/partner/notifications/read',
        headers: hdr(A1),
        payload
      })
      expect(res.json().error.code).toBe('INVALID')
    }
  })
})
