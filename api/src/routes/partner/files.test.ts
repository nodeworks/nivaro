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

const fs = vi.hoisted(() => ({ readable: new Set<string>(), shared: [] as unknown[] }))
vi.mock('../../services/partner/file-shares.js', () => ({
  partnerRecordFiles: vi.fn(async (c: { orgId: string }, col: string, id: string) =>
    h.may[`${c.orgId}:${col}:${id}`] ? [{ id: 'f' }] : []
  ),
  partnerMayReadFile: vi.fn(async (c: { orgId: string }, id: string) =>
    fs.readable.has(`${c.orgId}:${id}`)
  ),
  sharePartnerFile: vi.fn(async (i: unknown) => void fs.shared.push(i))
}))
const store = vi.hoisted(() => ({
  fn: vi.fn(async (..._a: unknown[]) => ({
    id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    name: 'a.txt',
    size: 3
  }))
}))
vi.mock('../../services/partner-files.js', () => ({
  storePartnerFile: store.fn,
  sendPartnerFile: vi.fn(async (reply: { send: (x: unknown) => unknown }) => reply.send('BYTES'))
}))
const { filesRoutes } = await import('./files.js')
const FID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
beforeAll(async () => {
  await boot(filesRoutes)
  await k.schema.createTable('nivaro_files', (t) => t.string('id').primary())
  await k('nivaro_files').insert({ id: FID })
})
beforeEach(() => {
  fs.shared.length = 0
  fs.readable.clear()
  store.fn.mockClear()
  for (const key of Object.keys(h.may)) delete h.may[key]
  h.may[`${ORG_A}:tasks:5`] = 'reply'
})

function upload(user: string, id = '5', name = 'a.txt', content = 'abc') {
  const b = 'XBOUNDARY'
  const payload = `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${b}--\r\n`
  return app.inject({
    method: 'POST',
    url: `/api/partner/records/tasks/${id}/files`,
    headers: { ...hdr(user), 'content-type': `multipart/form-data; boundary=${b}` },
    payload
  })
}

describe('partner files', () => {
  it('lists record files only for a visible record', async () => {
    const ok = await app.inject({
      method: 'GET',
      url: '/api/partner/records/tasks/5/files',
      headers: hdr(A1)
    })
    expect(ok.json().data).toEqual([{ id: 'f' }])
    const other = await app.inject({
      method: 'GET',
      url: '/api/partner/records/tasks/5/files',
      headers: hdr(B1)
    })
    expect(other.json().data).toEqual([])
  })

  it('uploads with reply access, shared to the own org only', async () => {
    const res = await upload(A1)
    expect(res.statusCode).toBe(200)
    expect(fs.shared[0]).toMatchObject({
      collection: 'tasks',
      item: '5',
      orgId: ORG_A,
      source: 'partner_upload'
    })
    expect(store.fn.mock.calls[0][0]).toMatchObject({
      filename: 'a.txt',
      maxBytes: 25 * 1024 * 1024
    })
  })

  it('refuses read-only, invisible and content-refused uploads', async () => {
    h.may[`${ORG_A}:tasks:5`] = 'read'
    expect((await upload(A1)).json().error.code).toBe('NOT_ALLOWED')
    expect((await upload(B1)).statusCode).toBe(404)
    h.may[`${ORG_A}:tasks:5`] = 'edit'
    store.fn.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'FILE_REFUSED' }))
    expect((await upload(A1)).json().error.code).toBe('INVALID')
    expect(fs.shared).toHaveLength(0)
  })

  it('downloads a readable file; a cross-org or unknown id is NOT_FOUND', async () => {
    fs.readable.add(`${ORG_A}:${FID}`)
    const ok = await app.inject({
      method: 'GET',
      url: `/api/partner/files/${FID}`,
      headers: hdr(A1)
    })
    expect(ok.statusCode).toBe(200)
    const cross = await app.inject({
      method: 'GET',
      url: `/api/partner/files/${FID}`,
      headers: hdr(B1)
    })
    expect(cross.statusCode).toBe(404)
    expect(cross.json().error.code).toBe('NOT_FOUND')
    const bad = await app.inject({
      method: 'GET',
      url: '/api/partner/files/not-a-uuid',
      headers: hdr(A1)
    })
    expect(bad.statusCode).toBe(404)
  })
})
