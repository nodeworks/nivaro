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
// The mailer: 'sent' unless a test says otherwise (the invite routes).
const mailer = vi.hoisted(() => ({ status: 'sent' as string }))
vi.mock('../services/mail.js', async (orig) => ({
  ...(await orig<object>()),
  sendMail: async () => ({ status: mailer.status, log_id: null })
}))
const logActivity = vi.fn(async () => 1)
vi.mock('../services/activity.js', () => ({
  logActivity: (...a: unknown[]) => logActivity(...(a as []))
}))

// Metadata: one org collection (suppliers) and two shared collections.
const FIELDS: Record<string, string[]> = {
  suppliers: ['id', 'name'],
  notes: ['id', 'body', 'owner', 'quote'],
  quotes: [
    'id',
    'title',
    'amount',
    'secret',
    'supplier',
    'other',
    'lines',
    'tags',
    'orgs',
    'quotes_orgs',
    'ghost2'
  ]
}
// Real columns per collection (the physical-column allow-list); aliases and stray metadata are not.
const PHYSICAL: Record<string, string[]> = {
  suppliers: ['id', 'name'],
  notes: ['id', 'body', 'owner', 'quote'],
  quotes: ['id', 'title', 'amount', 'secret', 'supplier', 'other']
}
const SPECIAL: Record<string, string[]> = { lines: ['o2m'], tags: ['m2m'], orgs: ['m2m'] }
const RELS = [
  {
    id: 10,
    many_collection: 'notes',
    many_field: 'owner',
    one_collection: 'suppliers',
    one_field: null,
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: null,
    sort_field: null,
    one_deselect_action: 'nullify'
  },
  {
    id: 11,
    many_collection: 'notes',
    many_field: 'quote',
    one_collection: 'quotes',
    one_field: null,
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: null,
    sort_field: null,
    one_deselect_action: 'nullify'
  },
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
    id: 3,
    many_collection: 'quotes_orgs',
    many_field: 'quotes_id',
    one_collection: 'quotes',
    one_field: 'orgs',
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: 'suppliers_id',
    sort_field: null,
    one_deselect_action: 'nullify'
  },
  {
    id: 4,
    many_collection: 'quotes_orgs',
    many_field: 'suppliers_id',
    one_collection: 'suppliers',
    one_field: null,
    one_collection_field: null,
    one_allowed_collections: null,
    junction_field: 'quotes_id',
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
    (FIELDS[name] ?? []).map((field) => ({
      field,
      collection: name,
      type: SPECIAL[field] ? 'alias' : 'string',
      special: SPECIAL[field] ?? null
    })),
  getPhysicalColumns: async (name: string) => new Set(PHYSICAL[name] ?? []),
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
// The wall's field-share answer per `${collection}:${item}` (partnerFieldShareOrgs).
const fieldShares = vi.hoisted(() => ({
  calls: [] as unknown[][],
  rows: new Map<string, unknown[]>()
}))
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
    visible[c.orgId]?.includes(String(id)) ? 'read' : null,
  partnerFieldShareOrgs: async (collection: string, item: string) => {
    fieldShares.calls.push([collection, item])
    return fieldShares.rows.get(`${collection}:${item}`) ?? []
  }
}))

const { adminPartnerRoutes, csvCell } = await import('./admin-partner.js')
const { up } = await import('../db/migrations/603_partner_workspaces.js')
const { up: up607 } = await import('../db/migrations/607_partner_telemetry.js')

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
  // Field labels (the shares list names a sharing field by its label).
  await k.schema.createTable('nivaro_fields', (t) => {
    t.increments('id')
    t.string('collection', 64)
    t.string('field', 64)
    t.string('label', 200).nullable()
  })
  await k.schema.createTable('notes', (t) => t.increments('id'))
  await up(k)
  await up607(k)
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

    it('PATCH telemetry {replay:off} then GET answers replay off with the other defaults', async () => {
      const id = await makeWorkspace()
      const before = await call('GET', `/workspaces/${id}`)
      expect(before.json().data.telemetry).toEqual({
        rum: true,
        crash: true,
        pageviews: true,
        replay: 'follow',
        insights_audience: 'org_admins'
      })
      const res = await call('PATCH', `/workspaces/${id}`, { telemetry: { replay: 'off' } })
      expect(res.statusCode).toBe(200)
      expect(res.json().data.telemetry.replay).toBe('off')
      const got = (await call('GET', `/workspaces/${id}`)).json().data.telemetry
      expect(got).toEqual({
        rum: true,
        crash: true,
        pageviews: true,
        replay: 'off',
        insights_audience: 'org_admins'
      })
      const stored = await k('nivaro_partner_workspaces').where({ workspace_id: id }).first()
      expect(JSON.parse(stored.telemetry).replay).toBe('off')
    })

    it('PATCH telemetry {replay:1} answers 400 INVALID_TELEMETRY and stores nothing', async () => {
      const id = await makeWorkspace()
      const res = await call('PATCH', `/workspaces/${id}`, { telemetry: { replay: 1 } })
      expect(res.statusCode).toBe(400)
      expect(res.json().code).toBe('INVALID_TELEMETRY')
      const stored = await k('nivaro_partner_workspaces').where({ workspace_id: id }).first()
      expect(stored.telemetry).toBeNull()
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

    it("a record's shares also list the organisations its sharing field names (source 'field', not removable)", async () => {
      const id = await makeWorkspace()
      const ORG_M = 'd0000000-0000-4000-8000-00000000000d'
      const ORG_F = 'e0000000-0000-4000-8000-00000000000e'
      await k('nivaro_partner_orgs').insert([
        { id: ORG_M, workspace_id: id, linked_item: '41', name: 'Manual Co', status: 'active' },
        { id: ORG_F, workspace_id: id, linked_item: '42', name: 'Field Co', status: 'active' }
      ])
      await k('quotes').insert({ id: 7 })
      await k('nivaro_partner_shares').insert({
        collection: 'quotes',
        item: '7',
        org_id: ORG_M,
        may: 'edit',
        source: 'manual'
      })
      try {
        fieldShares.calls.length = 0
        fieldShares.rows.set('quotes:7', [
          { orgId: ORG_F, orgName: 'Field Co', workspaceId: id, may: 'reply', field: 'supplier' }
        ])
        const res = await call('GET', '/shares?collection=quotes&item=7')
        expect(res.statusCode).toBe(200)
        const data = res.json().data as Array<Record<string, unknown>>
        expect(fieldShares.calls).toEqual([['quotes', '7']])
        expect(data).toHaveLength(2)
        expect(data.find((r) => r.source === 'manual')).toMatchObject({
          orgId: ORG_M,
          may: 'edit',
          removable: true
        })
        expect(data.find((r) => r.source === 'field')).toMatchObject({
          id: null,
          collection: 'quotes',
          item: '7',
          orgId: ORG_F,
          orgName: 'Field Co',
          may: 'reply',
          source: 'field',
          sourceRef: 'supplier',
          // No label configured for the field: its key.
          fieldLabel: 'supplier',
          expiresAt: null,
          expired: false,
          removable: false
        })
        // A configured label names the field the way staff know it.
        await k('nivaro_fields').insert({
          collection: 'quotes',
          field: 'supplier',
          label: 'Supplier'
        })
        const labelled = (await call('GET', '/shares?collection=quotes&item=7')).json()
          .data as Array<Record<string, unknown>>
        expect(labelled.find((r) => r.source === 'field')).toMatchObject({
          sourceRef: 'supplier',
          fieldLabel: 'Supplier'
        })
        await k('nivaro_fields').delete()
        // an organisation's own list stays the stored shares (no field scan)
        fieldShares.calls.length = 0
        const own = await call('GET', `/shares?org=${ORG_M}`)
        expect(own.json().data.map((r: { source: string }) => r.source)).toEqual(['manual'])
        expect(fieldShares.calls).toEqual([])
      } finally {
        fieldShares.rows.clear()
        await k('nivaro_partner_shares').where({ org_id: ORG_M }).delete()
        await k('nivaro_partner_orgs').whereIn('id', [ORG_M, ORG_F]).delete()
        await k('quotes').where({ id: 7 }).delete()
      }
    })
  })

  describe('invites', () => {
    it('no mailer configured: 503 with code PARTNER_MAIL_NOT_CONFIGURED and a hint; no live invite', async () => {
      const id = await makeWorkspace()
      const ORG_I = 'f0000000-0000-4000-8000-00000000000f'
      if (!(await k.schema.hasTable('nivaro_users')))
        await k.schema.createTable('nivaro_users', (t) => {
          t.uuid('id').primary()
          t.string('email')
        })
      await k('nivaro_partner_hosts').insert({
        workspace_id: id,
        hostname: 'invites.example.com',
        origin: null,
        status: 'active'
      })
      await k('nivaro_partner_orgs').insert({
        id: ORG_I,
        workspace_id: id,
        linked_item: '77',
        name: 'Invite Co',
        status: 'active'
      })
      const { forgetPartnerConfig } = await import('../services/partner/config.js')
      forgetPartnerConfig()
      mailer.status = 'unconfigured'
      try {
        const res = await call('POST', `/orgs/${ORG_I}/invites`, { email: 'new@invite.example' })
        expect(res.statusCode).toBe(503)
        const body = res.json()
        expect(body.code).toBe('PARTNER_MAIL_NOT_CONFIGURED')
        expect(body.error).toMatch(/Settings > Email/)
        expect(
          await k('nivaro_partner_invites').where({ org_id: ORG_I }).whereNull('revoked_at')
        ).toHaveLength(0)
      } finally {
        mailer.status = 'sent'
        await k('nivaro_partner_invites').where({ org_id: ORG_I }).delete()
        await k('nivaro_partner_orgs').where({ id: ORG_I }).delete()
        await k('nivaro_partner_hosts').where({ hostname: 'invites.example.com' }).delete()
        forgetPartnerConfig()
      }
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

    it('a partner role with no read policy on the collection = 422 PARTNER_ROLE_CANNOT_READ, never 500', async () => {
      const id = await makeWorkspace()
      await call('PUT', `/workspaces/${id}/collections/quotes`, {
        readable: ['id', 'title'],
        share_field: 'supplier'
      })
      const ORG_C = 'c0000000-0000-4000-8000-00000000000c'
      await k('nivaro_partner_orgs').insert([
        { id: ORG_C, workspace_id: id, linked_item: '3', name: 'C', status: 'active' }
      ])
      const { ForbiddenError } = await import('../services/items.js')
      readItems.mockRejectedValue(new ForbiddenError())
      const list = await call('GET', `/workspaces/${id}/preview?org=${ORG_C}&collection=quotes`)
      expect(list.statusCode).toBe(422)
      expect(list.json().code).toBe('PARTNER_ROLE_CANNOT_READ')
      expect(list.json().error).toBe('The partner role cannot read quotes.')
      readOne.mockRejectedValue(new ForbiddenError())
      const one = await call('GET', `/workspaces/${id}/preview?org=${ORG_C}&collection=quotes&id=2`)
      expect(one.statusCode).toBe(422)
      expect(one.json().code).toBe('PARTNER_ROLE_CANNOT_READ')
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

  describe('review fixes', () => {
    const good = { readable: ['id', 'title', 'amount', 'supplier'], share_field: 'supplier' }
    const put = (id: string, b: object, c = 'quotes') =>
      call('PUT', `/workspaces/${id}/collections/${c}`, { ...good, ...b })

    it('never lets the share, owner or parent field be writable (any case)', async () => {
      const id = await makeWorkspace()
      expect((await put(id, { writable: ['supplier'] })).statusCode).toBe(422)
      expect((await put(id, { writable: ['SUPPLIER'] })).statusCode).toBe(422)
      expect(
        (
          await put(id, {
            share_field: null,
            owner_field: 'supplier',
            parent_field: 'other',
            writable: ['supplier']
          })
        ).statusCode
      ).toBe(422)
      expect(
        (
          await put(id, {
            readable: ['id', 'other', 'supplier'],
            share_field: null,
            owner_field: 'supplier',
            parent_field: 'other',
            writable: ['other']
          })
        ).statusCode
      ).toBe(422)
    })

    it('accepts an M2M share field but never as a writable field', async () => {
      const id = await makeWorkspace()
      expect((await put(id, { share_field: 'orgs' })).statusCode).toBe(200)
      expect((await put(id, { share_field: 'orgs', writable: ['orgs'] })).statusCode).toBe(422)
    })

    it('refuses to-many fields in readable, writable and filterable', async () => {
      const id = await makeWorkspace()
      for (const f of ['lines', 'tags', 'orgs']) {
        expect((await put(id, { readable: ['id', f] })).statusCode).toBe(422)
        expect((await put(id, { writable: [f] })).statusCode).toBe(422)
        expect((await put(id, { filterable: [f] })).statusCode).toBe(422)
      }
      expect((await put(id, { readable: ['id', 'supplier'] })).statusCode).toBe(200)
    })

    it('allows only physical columns (an alias named after its junction, stray metadata)', async () => {
      const id = await makeWorkspace()
      for (const f of ['quotes_orgs', 'ghost2']) {
        expect((await put(id, { readable: ['id', f] })).statusCode).toBe(422)
        expect((await put(id, { writable: [f] })).statusCode).toBe(422)
        expect((await put(id, { filterable: [f] })).statusCode).toBe(422)
      }
      expect(
        (
          await put(id, {
            readable: ['id', 'title', 'supplier'],
            writable: ['title'],
            filterable: ['title']
          })
        ).statusCode
      ).toBe(200)
    })

    it('refuses filterable link fields that would let a partner probe hidden rows', async () => {
      const id = await makeWorkspace()
      // The share field: a filter on it says which rows name another organisation.
      expect((await put(id, { filterable: ['supplier'] })).statusCode).toBe(422)
      expect((await put(id, { filterable: ['SUPPLIER'] })).statusCode).toBe(422)
      // An M2O to the collection itself (it has this view): allowed.
      expect(
        (await put(id, { readable: ['id', 'title', 'supplier', 'other'], filterable: ['other'] }))
          .statusCode
      ).toBe(200)
      // notes.quote -> quotes: allowed once quotes has a view in this workspace; notes.owner ->
      // suppliers (the organisation collection, no view): never.
      const notes = (b: object) => put(id, { share_field: null, ...b }, 'notes')
      await k('nivaro_partner_collections').where({ workspace_id: id }).delete()
      expect((await notes({ readable: ['id', 'quote'], filterable: ['quote'] })).statusCode).toBe(
        422
      )
      expect((await put(id, {})).statusCode).toBe(200)
      expect((await notes({ readable: ['id', 'quote'], filterable: ['quote'] })).statusCode).toBe(
        200
      )
      expect((await notes({ readable: ['id', 'owner'], filterable: ['owner'] })).statusCode).toBe(
        422
      )
    })

    it('stores field names in the metadata spelling and refuses an unknown share_field_may', async () => {
      const id = await makeWorkspace()
      const res = await put(id, { readable: ['ID', 'TITLE'], share_field: 'SUPPLIER' })
      expect(res.statusCode).toBe(200)
      const row = await k('nivaro_partner_collections').where({ workspace_id: id }).first()
      expect(JSON.parse(row.readable_fields)).toEqual(['id', 'title'])
      expect(row.share_field).toBe('supplier')
      expect((await put(id, { share_field_may: 'owner' })).statusCode).toBe(422)
    })

    it('ignores mass-assignment on PATCH /workspaces/:id', async () => {
      const id = await makeWorkspace()
      const res = await call('PATCH', `/workspaces/${id}`, {
        name: 'Renamed',
        kind: 'internal',
        slug: 'hijack',
        id: 'x',
        created_by: 'x'
      })
      expect(res.statusCode).toBe(200)
      const row = await k('nivaro_workspaces').where({ id }).first()
      expect(row.kind).toBe('partner')
      expect(row.slug).not.toBe('hijack')
      expect(row.name).toBe('Renamed')
    })

    it('refuses org_collection change while views exist, and deleting a view that is a parent', async () => {
      const id = await makeWorkspace()
      await put(id, {})
      expect(
        (await call('PATCH', `/workspaces/${id}`, { org_collection: 'quotes' })).statusCode
      ).toBe(409)
      const child = await call('PUT', `/workspaces/${id}/collections/notes`, {
        readable: ['id', 'body'],
        owner_field: 'owner',
        parent_field: 'quote'
      })
      expect(child.statusCode).toBe(200)
      const del = await call('DELETE', `/workspaces/${id}/collections/quotes`)
      expect(del.statusCode).toBe(409)
      expect((await call('DELETE', `/workspaces/${id}/collections/notes`)).statusCode).toBe(204)
      expect((await call('DELETE', `/workspaces/${id}/collections/quotes`)).statusCode).toBe(204)
    })

    it('a host rename goes back to pending without its proof', async () => {
      const id = await makeWorkspace()
      const host = (
        await call('POST', `/workspaces/${id}/hosts`, {
          hostname: 'old.example.com',
          status: 'active'
        })
      ).json().data
      await call('POST', `/hosts/${host.id}/rotate-proof`)
      const res = await call('PATCH', `/hosts/${host.id}`, { hostname: 'New.Example.com' })
      expect(res.statusCode).toBe(200)
      const row = await k('nivaro_partner_hosts').where({ id: host.id }).first()
      expect(row.hostname).toBe('new.example.com')
      expect(row.status).toBe('pending')
      expect(row.proof_hash).toBeNull()
    })

    describe('workspace delete', () => {
      it('refuses while organisations exist, then removes everything', async () => {
        const id = await makeWorkspace()
        await call('POST', `/workspaces/${id}/hosts`, { hostname: 'gone.example.com' })
        await put(id, {})
        const orgId = 'e0000000-0000-4000-8000-00000000000e'
        await k('nivaro_partner_orgs').insert({
          id: orgId,
          workspace_id: id,
          linked_item: '5',
          name: 'E',
          status: 'active'
        })
        expect((await call('DELETE', `/workspaces/${id}`)).statusCode).toBe(409)
        await k('nivaro_partner_orgs').where({ id: orgId }).del()
        expect((await call('DELETE', `/workspaces/${id}`)).statusCode).toBe(204)
        for (const [t, c] of [
          ['nivaro_partner_hosts', 'workspace_id'],
          ['nivaro_partner_collections', 'workspace_id'],
          ['nivaro_partner_workspaces', 'workspace_id'],
          ['nivaro_workspaces', 'id']
        ])
          expect(
            await k(t)
              .where({ [c]: id })
              .first()
          ).toBeUndefined()
        expect((await call('DELETE', `/workspaces/${id}`)).statusCode).toBe(404)
      })
    })

    describe('cloud mode', () => {
      const setCloud = (on: boolean) => {
        if (on) {
          process.env.CLOUD_META_DB_URL = 'postgres://x'
          process.env.CLOUD_BASE_DOMAIN = 'nivaro.test'
        } else {
          delete process.env.CLOUD_META_DB_URL
          delete process.env.CLOUD_BASE_DOMAIN
        }
      }
      it('refuses rotate-proof, status active and base-domain names', async () => {
        const id = await makeWorkspace()
        const host = (
          await call('POST', `/workspaces/${id}/hosts`, { hostname: 'cloudy.example.com' })
        ).json().data
        setCloud(true)
        try {
          expect((await call('POST', `/hosts/${host.id}/rotate-proof`)).statusCode).toBe(409)
          expect((await call('PATCH', `/hosts/${host.id}`, { status: 'active' })).statusCode).toBe(
            409
          )
          expect(
            (await call('POST', `/workspaces/${id}/hosts`, { hostname: 'acme.nivaro.test' }))
              .statusCode
          ).toBe(422)
          expect(
            (
              await call('POST', `/workspaces/${id}/hosts`, {
                hostname: 'other.example.com',
                status: 'active'
              })
            ).statusCode
          ).toBe(409)
          expect(
            (
              await call('POST', '/workspaces', {
                name: 'X',
                org_collection: 'suppliers',
                frontend_origin: 'https://acme.nivaro.test'
              })
            ).statusCode
          ).toBe(422)
        } finally {
          setCloud(false)
        }
      })
    })
  })
})
