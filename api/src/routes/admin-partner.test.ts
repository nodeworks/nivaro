import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ knex: null as unknown, admin: true }))

vi.mock('../db/index.js', async (orig) => {
  const real = await orig<typeof import('../db/index.js')>()
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { ...real, db: h.knex }
})
vi.mock('../middleware/authenticate.js', () => ({
  authenticate: async () => {},
  requireAdmin: async (req: { user?: unknown }) => {
    if (!h.admin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    req.user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
  }
}))
const logActivity = vi.fn(async () => 1)
vi.mock('../services/activity.js', () => ({
  logActivity: (...a: unknown[]) => logActivity(...(a as []))
}))

// Metadata: one org collection (suppliers) and two shared collections.
const FIELDS: Record<string, string[]> = {
  suppliers: ['id', 'name'],
  quotes: ['id', 'title', 'amount', 'secret', 'supplier', 'other']
}
const RELS = [
  {
    id: 1,
    many_collection: 'quotes',
    many_field: 'supplier',
    one_collection: 'suppliers',
    one_field: null,
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: null,
    sort_field: null,
    one_deselect_action: 'nullify'
  },
  {
    id: 2,
    many_collection: 'quotes',
    many_field: 'other',
    one_collection: 'quotes',
    one_field: null,
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: null,
    sort_field: null,
    one_deselect_action: 'nullify'
  }
]
vi.mock('../services/collections.js', async (orig) => ({
  ...(await orig<object>()),
  getCollection: async (name: string) => (FIELDS[name] ? { collection: name } : undefined),
  getFields: async (name: string) =>
    (FIELDS[name] ?? []).map((field) => ({ field, collection: name })),
  getRelations: async () => RELS
}))
vi.mock('../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  getAllowedFields: async (_u: unknown, action: string) =>
    action === 'read' ? ['id', 'title'] : null
}))

const readItems = vi.fn()
const readOne = vi.fn()
vi.mock('../services/items.js', async (orig) => ({
  ...(await orig<object>()),
  readItems: (...a: unknown[]) => readItems(...a),
  readOne: (...a: unknown[]) => readOne(...a)
}))
// Which org the preview user stands for, and which records each org may see.
const visible: Record<string, string[]> = {}
let previewOrg = ''
vi.mock('../services/partner/wall.js', async (orig) => ({
  ...(await orig<object>()),
  partnerPreviewUser: async (org: string) => {
    previewOrg = org
    return { id: 'preview' }
  },
  partnerWallOf: async () => ({
    kind: 'partner',
    caller: { orgId: previewOrg, userId: 'p', orgItemId: '1', workspaceId: 'w', isOrgAdmin: false }
  }),
  partnerMayOn: async (c: { orgId: string }, _col: string, id: string) =>
    visible[c.orgId]?.includes(String(id)) ? 'read' : null
}))

const { adminPartnerRoutes, csvCell } = await import('./admin-partner.js')
const { up } = await import('../db/migrations/603_partner_workspaces.js')

let k: Knex
let app: FastifyInstance
const ROLE_OK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ROLE_APP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'

beforeAll(async () => {
  k = h.knex as Knex
  await k.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name')
    t.string('slug')
    t.dateTime('created_at')
    t.dateTime('updated_at')
  })
  await k.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.string('name')
    t.boolean('admin_access')
    t.boolean('app_access')
  })
  await k.schema.createTable('nivaro_workflow_bindings', (t) => {
    t.increments('id')
    t.string('collection')
    t.string('template')
  })
  await k.schema.createTable('nivaro_workflow_transitions', (t) => {
    t.string('id').primary()
    t.string('template')
  })
  await k.schema.createTable('suppliers', (t) => t.increments('id'))
  await k.schema.createTable('quotes', (t) => t.increments('id'))
  await up(k)
  await k('nivaro_roles').insert([
    { id: ROLE_OK, name: 'partner', admin_access: false, app_access: false },
    { id: ROLE_APP, name: 'staffish', admin_access: false, app_access: true }
  ])
  await k('nivaro_workflow_bindings').insert({ collection: 'quotes', template: 'tpl1' })
  await k('nivaro_workflow_transitions').insert([
    { id: 'tr-ok', template: 'tpl1' },
    { id: 'tr-other', template: 'tpl2' }
  ])
  app = Fastify()
  await app.register(adminPartnerRoutes, { prefix: '/admin/partner' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  await k.destroy()
})
beforeEach(() => {
  h.admin = true
  logActivity.mockClear()
  readItems.mockReset()
  readOne.mockReset()
})

const call = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  host?: string
) =>
  app.inject({
    method,
    url: `/admin/partner${url}`,
    payload: payload as never,
    headers: host ? { host } : {}
  })

async function makeWorkspace(extra: Record<string, unknown> = {}): Promise<string> {
  const res = await call('POST', '/workspaces', {
    name: 'Suppliers',
    org_collection: 'suppliers',
    partner_role: ROLE_OK,
    ...extra
  })
  expect(res.statusCode).toBe(201)
  return res.json().data.id
}

describe('admin partner API', () => {
  it('refuses a non-admin', async () => {
    h.admin = false
    expect((await call('GET', '/workspaces')).statusCode).toBe(403)
    expect((await call('POST', '/workspaces', {})).statusCode).toBe(403)
  })

  describe('workspaces', () => {
    it('creates a partner workspace with its settings and logs it', async () => {
      const id = await makeWorkspace({ frontend_origin: 'https://portal.example.com/' })
      const row = await k('nivaro_workspaces').where({ id }).first()
      expect(row.kind).toBe('partner')
      const s = await k('nivaro_partner_workspaces').where({ workspace_id: id }).first()
      expect(s.frontend_origin).toBe('https://portal.example.com')
      expect(s.second_factor).toBe('app_or_email')
      expect(logActivity).toHaveBeenCalled()
    })

    it("refuses an http front-end origin, this API's own origin, and a path", async () => {
      const bad = (o: string, host?: string) =>
        call(
          'POST',
          '/workspaces',
          { name: 'X', org_collection: 'suppliers', frontend_origin: o },
          host
        )
      expect((await bad('http://portal.example.com')).statusCode).toBe(422)
      expect((await bad('https://localhost')).statusCode).toBe(422)
      expect((await bad('https://api.example.com', 'api.example.com')).statusCode).toBe(422)
      expect((await bad('https://portal.example.com/x')).statusCode).toBe(422)
    })

    it('refuses a missing or system org collection', async () => {
      for (const c of ['nope', 'nivaro_users', undefined])
        expect(
          (await call('POST', '/workspaces', { name: 'X', org_collection: c })).statusCode
        ).toBe(422)
    })

    it('refuses a partner role with app access, an unknown one', async () => {
      for (const r of [ROLE_APP, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'])
        expect(
          (
            await call('POST', '/workspaces', {
              name: 'X',
              org_collection: 'suppliers',
              partner_role: r
            })
          ).statusCode
        ).toBe(422)
    })
  })

  describe('hosts', () => {
    it('stores the hostname normalised and answers 409 for a duplicate', async () => {
      const id = await makeWorkspace()
      const res = await call('POST', `/workspaces/${id}/hosts`, {
        hostname: 'Partner.Example.COM.:8443'
      })
      expect(res.statusCode).toBe(201)
      expect((await k('nivaro_partner_hosts').first()).hostname).toBe('partner.example.com')
      expect(
        (await call('POST', `/workspaces/${id}/hosts`, { hostname: 'partner.example.com' }))
          .statusCode
      ).toBe(409)
    })

    it('refuses the instance host, however it is written', async () => {
      const id = await makeWorkspace()
      for (const h2 of ['localhost', 'LocalHost:3055'])
        expect((await call('POST', `/workspaces/${id}/hosts`, { hostname: h2 })).statusCode).toBe(
          422
        )
      expect(
        (
          await call(
            'POST',
            `/workspaces/${id}/hosts`,
            { hostname: 'API.example.com' },
            'api.example.com'
          )
        ).statusCode
      ).toBe(422)
    })

    it('rotate-proof answers the proof once and stores only its hash', async () => {
      const id = await makeWorkspace()
      const host = (
        await call('POST', `/workspaces/${id}/hosts`, { hostname: 'rotate.example.com' })
      ).json().data
      const res = await call('POST', `/hosts/${host.id}/rotate-proof`)
      expect(res.statusCode).toBe(200)
      const { proof } = res.json()
      expect(proof).toMatch(/^[0-9a-f]{64}$/)
      const row = await k('nivaro_partner_hosts').where({ id: host.id }).first()
      const { createHash } = await import('node:crypto')
      expect(row.proof_hash).toBe(createHash('sha256').update(proof).digest('hex'))
      expect(JSON.stringify(row)).not.toContain(proof)
      const listed = await call('GET', `/workspaces/${id}/hosts`)
      expect(listed.body).not.toContain(proof)
      expect(listed.body).not.toContain(row.proof_hash)
      for (const c of logActivity.mock.calls) expect(JSON.stringify(c)).not.toContain(proof)
    })
  })

  describe('collection views', () => {
    const good = {
      readable: ['id', 'title', 'amount'],
      writable: ['amount'],
      filterable: ['title'],
      share_field: 'supplier',
      share_field_may: 'reply'
    }
    it('saves a valid view and warns about fields the role policy denies', async () => {
      const id = await makeWorkspace()
      const res = await call('PUT', `/workspaces/${id}/collections/quotes`, good)
      expect(res.statusCode).toBe(200)
      expect(res.json().warnings.join(' ')).toContain('"amount"')
      const row = await k('nivaro_partner_collections').first()
      expect(JSON.parse(row.readable_fields)).toEqual(['id', 'title', 'amount'])
    })

    it('refuses * in a list, unknown fields, and writable outside readable', async () => {
      const id = await makeWorkspace()
      const put = (b: object) =>
        call('PUT', `/workspaces/${id}/collections/quotes`, { ...good, ...b })
      expect((await put({ readable: ['*'] })).statusCode).toBe(422)
      expect((await put({ readable: ['id', 'ghost'] })).statusCode).toBe(422)
      expect((await put({ writable: ['secret'] })).statusCode).toBe(422)
      expect((await put({ filterable: ['secret'] })).statusCode).toBe(422)
      expect(
        await k('nivaro_partner_collections').where({ workspace_id: id }).first()
      ).toBeUndefined()
    })

    it('refuses a share field that points elsewhere, and bad owner/parent/transitions', async () => {
      const id = await makeWorkspace()
      const put = (b: object) =>
        call('PUT', `/workspaces/${id}/collections/quotes`, { ...good, ...b })
      expect((await put({ share_field: 'other' })).statusCode).toBe(422)
      expect((await put({ share_field: 'title' })).statusCode).toBe(422)
      expect(
        (await put({ share_field: null, owner_field: 'other', parent_field: 'other' })).statusCode
      ).toBe(422)
      expect((await put({ share_field: null, owner_field: 'supplier' })).statusCode).toBe(422)
      expect((await put({ transitions: ['tr-other'] })).statusCode).toBe(422)
      expect((await put({ transitions: ['tr-ok'] })).statusCode).toBe(200)
    })
  })

  describe('shares', () => {
    it('lists shares only with a scope', async () => {
      expect((await call('GET', '/shares')).statusCode).toBe(422)
    })
  })

  describe('preview', () => {
    it('shows org B only its rows and only readable fields', async () => {
      const id = await makeWorkspace()
      await call('PUT', `/workspaces/${id}/collections/quotes`, {
        readable: ['id', 'title'],
        share_field: 'supplier'
      })
      await k('nivaro_partner_orgs').insert([
        { id: ORG_A, workspace_id: id, linked_item: '1', name: 'A', status: 'active' },
        { id: ORG_B, workspace_id: id, linked_item: '2', name: 'B', status: 'active' }
      ])
      visible[ORG_A] = ['1']
      visible[ORG_B] = ['2']
      readItems.mockResolvedValue({
        data: [
          { id: 1, title: 'a', secret: 'A-SECRET', amount: 1 },
          { id: 2, title: 'b', secret: 'B-SECRET', amount: 2 }
        ]
      })
      const res = await call('GET', `/workspaces/${id}/preview?org=${ORG_B}&collection=quotes`)
      expect(res.statusCode).toBe(200)
      expect(res.json().data).toEqual([{ id: 2, title: 'b' }])
      expect(res.body).not.toContain('SECRET')
      // the read asked only for the view's fields, as the preview user, with no workspace id
      const call0 = readItems.mock.calls[0]
      expect(call0[0]).toEqual({ id: 'preview' })
      expect(call0[2].fields).toEqual(['id', 'title'])
      expect(call0[4]).toBeUndefined()

      readOne.mockResolvedValue({ id: 1, title: 'a', secret: 'A-SECRET' })
      const one = await call('GET', `/workspaces/${id}/preview?org=${ORG_B}&collection=quotes&id=1`)
      expect(one.statusCode).toBe(404)
      readOne.mockResolvedValue({ id: 2, title: 'b', secret: 'B-SECRET' })
      const own = await call('GET', `/workspaces/${id}/preview?org=${ORG_B}&collection=quotes&id=2`)
      expect(own.json().data).toEqual({ id: 2, title: 'b' })
    })

    it('refuses an organisation of another workspace', async () => {
      const id = await makeWorkspace()
      expect(
        (await call('GET', `/workspaces/${id}/preview?org=${ORG_A}&collection=quotes`)).statusCode
      ).toBe(404)
    })
  })

  describe('activity export', () => {
    it('defuses formula cells', () => {
      expect(csvCell('=1+1')).toBe('"\'=1+1"')
      expect(csvCell('@x')).toBe('"\'@x"')
      expect(csvCell('-2')).toBe('"\'-2"')
      expect(csvCell('+3')).toBe('"\'+3"')
      expect(csvCell('plain, text')).toBe('"plain, text"')
      expect(csvCell(null)).toBe('')
    })

    it('exports a CSV for one organisation', async () => {
      const id = await makeWorkspace()
      await k('nivaro_partner_orgs').insert({
        id: ORG_A.replace('a000', 'a111'),
        workspace_id: id,
        linked_item: '9',
        name: 'Z',
        status: 'active'
      })
      const org = ORG_A.replace('a000', 'a111')
      await k('nivaro_partner_activity').insert({
        org_id: org,
        action: '=cmd',
        collection: 'quotes',
        item: '1',
        created_at: new Date()
      })
      const res = await call('GET', `/workspaces/${id}/activity?org=${org}&format=csv`)
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toContain('text/csv')
      expect(res.body).toContain(`"'=cmd"`)
    })
  })
})
