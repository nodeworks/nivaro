import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// services/ops-permission-gates.ts + services/inactive-links-holder.ts: the holder refusals behind
// the Task 18 special permissions (core.pipelines.edit, core.layouts.edit,
// core.people.handoff_inactive), on an in-memory SQLite database. What a person may read per
// collection comes from `h.access`; x-holds names the keys held.

type Access = {
  read?: boolean
  update?: boolean
  fields?: string[] | null
  rowFilter?: unknown
  scopes?: unknown[]
  strict?: unknown
}

const h = vi.hoisted(() => ({ knex: null as unknown, access: {} as Record<string, Access> }))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  const k = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.knex = k
  return { db: k }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const who = (req: Record<string, unknown>) => {
    const hd = req.headers as Record<string, string>
    req.user = hd['x-user'] ? { id: hd['x-user'], role: 'r' } : undefined
    req.isAdmin = hd['x-admin'] === '1'
  }
  return {
    authenticate: async (req: Record<string, unknown>) => who(req),
    requireAdminOrPermission: (key: string) => async (req: Record<string, unknown>) => {
      who(req)
      if (req.isAdmin) return
      const held = String((req.headers as Record<string, string>)['x-holds'] ?? '').split(',')
      if (!held.includes(key)) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
    }
  }
})
vi.mock('../../../services/special-permissions.js', () => ({ hasPermission: async () => false }))
vi.mock('../../../services/permissions.js', () => ({
  can: async (_u: unknown, action: string, c: string) =>
    action === 'read' ? !!h.access[c]?.read : !!h.access[c]?.update,
  getAllowedFields: async (_u: unknown, _a: string, c: string) =>
    h.access[c]?.fields === undefined ? null : h.access[c].fields
}))
vi.mock('../../../services/record-access.js', () => ({
  compileAccessGates: async (_u: unknown, c: string) => ({
    collection: c,
    bypass: false,
    permitted: !!h.access[c]?.read,
    rowFilter: h.access[c]?.rowFilter ?? null,
    scopes: h.access[c]?.scopes ?? [],
    strict: h.access[c]?.strict ?? null
  }),
  // Records 1 and 2 only are visible to anyone.
  visibleIds: async (_g: unknown, ids: string[]) =>
    new Set(ids.filter((i) => i === '1' || i === '2'))
}))
vi.mock('../../../services/system-collections.js', () => ({
  isSystemCollection: (c: string) => /^(nivaro_|directus_)/i.test(c)
}))

const { db } = await import('../../../db/index.js')
const gates = await import('../../../services/ops-permission-gates.js')
const holder = await import('../../../services/inactive-links-holder.js')

const KEY = 'core.pipelines.edit'
const LKEY = 'core.layouts.edit'
const T_FULL = '11111111-0000-4000-8000-000000000001'
const T_PART = '11111111-0000-4000-8000-000000000002'
const T_NONE = '11111111-0000-4000-8000-000000000003'
const T_SOLO = '11111111-0000-4000-8000-000000000004'
const TX = '22222222-0000-4000-8000-000000000001'
const TX2 = '22222222-0000-4000-8000-000000000002'
const S1 = '44444444-0000-4000-8000-000000000001'
const S2 = '44444444-0000-4000-8000-000000000002'
const S_OTHER = '44444444-0000-4000-8000-000000000009'
const S_SOLO = '44444444-0000-4000-8000-000000000003'
const ME = { id: '33333333-0000-4000-8000-000000000001', role: 'r' } as never

const asHolder = { 'x-user': '33333333-0000-4000-8000-000000000001', 'x-holds': `${KEY},${LKEY}` }
const asAdmin = { 'x-user': '33333333-0000-4000-8000-000000000009', 'x-admin': '1' }

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  const ok = async () => ({ ok: true })
  app.patch('/t/:id', { preHandler: gates.pipelineEditGate(KEY, 'id') }, ok)
  app.post(
    '/t/:id/bind',
    { preHandler: gates.pipelineEditGate(KEY, 'id', { bindsBodyCollection: true }) },
    ok
  )
  app.post(
    '/t/:id/transitions',
    { preHandler: gates.pipelineEditGate(KEY, 'id', { transitionBody: 'create' }) },
    ok
  )
  app.patch(
    '/tx/:txId',
    { preHandler: gates.pipelineEditGate(KEY, 'txId', { transitionBody: 'update' }) },
    ok
  )
  app.delete('/tx/:txId', { preHandler: gates.pipelineEditGate(KEY, 'txId') }, ok)
  app.delete('/b/:bindingId', { preHandler: gates.pipelineEditGate(KEY, 'bindingId') }, ok)
  app.get(
    '/list',
    {
      preHandler: gates.pipelineEditGate(KEY, 'id').slice(0, 1),
      onSend: gates.holderPipelineListFilter
    },
    async () => ({ data: [{ id: T_FULL }, { id: T_PART }, { id: T_NONE }] })
  )
  app.patch(
    '/l/:id',
    {
      preHandler: [
        ...gates.holderOfKeyForCollection(
          LKEY,
          gates.collectionByParam('nivaro_collection_layouts', 'id', 'int')
        ),
        gates.layoutRefFieldsGate
      ]
    },
    ok
  )
  app.post(
    '/l/:id/ops',
    {
      preHandler: [
        ...gates.holderOfKeyForCollection(
          LKEY,
          gates.collectionByParam('nivaro_collection_layouts', 'id', 'int')
        ),
        gates.layoutRefFieldsGate
      ]
    },
    ok
  )
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await (h.knex as Knex).destroy()
})

beforeEach(async () => {
  h.access = {
    orders: { read: true, update: true },
    shipments: { read: true, update: true },
    invoices: { read: true, update: true },
    payroll: { read: true, update: true, rowFilter: { team: 1 } }
  }
  for (const t of [
    'nivaro_workflow_states',
    'nivaro_workflow_bindings',
    'nivaro_workflow_transitions',
    'nivaro_collection_layouts'
  ])
    await db.schema.dropTableIfExists(t)
  await db.schema.createTable('nivaro_workflow_bindings', (t) => {
    t.increments('id')
    t.string('template', 36)
    t.string('collection')
  })
  await db.schema.createTable('nivaro_workflow_states', (t) => {
    t.string('id', 36).primary()
    t.string('template', 36)
  })
  await db('nivaro_workflow_states').insert([
    { id: S1, template: T_FULL },
    { id: S2, template: T_FULL },
    { id: S_OTHER, template: T_PART },
    { id: S_SOLO, template: T_SOLO }
  ])
  await db.schema.createTable('nivaro_workflow_transitions', (t) => {
    t.string('id', 36).primary()
    t.string('template', 36)
    t.text('actions')
    t.text('context')
    t.boolean('auto_trigger')
  })
  await db.schema.createTable('nivaro_collection_layouts', (t) => {
    t.increments('id')
    t.string('collection')
    t.integer('addendum_layout_id')
    t.string('workflow_template_id', 36)
    t.integer('pdf_template_id')
  })
  await db('nivaro_workflow_bindings').insert([
    { template: T_FULL, collection: 'orders' },
    { template: T_PART, collection: 'payroll' }
  ])
  await db('nivaro_workflow_transitions').insert({
    id: TX,
    template: T_FULL,
    actions: '[{"type":"erp_submit"}]',
    context: null,
    auto_trigger: false
  })
  // A plain move (no automation) on a pipeline with none: T_NONE stays unbound, T_SOLO is bound.
  await db('nivaro_workflow_transitions').insert({
    id: TX2,
    template: T_SOLO,
    actions: null,
    context: null,
    auto_trigger: false
  })
  await db('nivaro_workflow_bindings').insert({ template: T_SOLO, collection: 'invoices' })
  await db('nivaro_collection_layouts').insert([
    { collection: 'orders', addendum_layout_id: 7 },
    { collection: 'payroll' }
  ])
})

const send = (
  method: 'GET' | 'PATCH' | 'POST' | 'DELETE',
  url: string,
  headers: object,
  payload?: object
) =>
  app.inject({
    method,
    url,
    headers: headers as Record<string, string>,
    ...(payload ? { payload: payload as Record<string, unknown> } : {})
  })

describe('readsCollectionsInFull / passesConfigGate', () => {
  it('a full, unrestricted read passes; any narrowing fails', async () => {
    expect(await gates.readsCollectionsInFull(ME, ['orders'])).toBe(true)
    for (const narrow of [
      { rowFilter: { a: 1 } },
      { scopes: [{ dimension: 'zone' }] },
      { strict: { dimension: 'zone', label: 'Zone' } },
      { fields: ['id'] }
    ]) {
      h.access.x = { read: true, update: true, ...narrow }
      expect(await gates.readsCollectionsInFull(ME, ['x'])).toBe(false)
    }
    expect(await gates.readsCollectionsInFull(ME, [])).toBe(false)
    expect(await gates.readsCollectionsInFull(ME, ['nivaro_users'])).toBe(false)
  })

  it('the config gate also needs update', async () => {
    h.access.ro = { read: true }
    expect(await gates.passesConfigGate(ME, ['orders'])).toBe(true)
    expect(await gates.passesConfigGate(ME, ['ro'])).toBe(false)
    expect(await gates.passesConfigGate(ME, [])).toBe(false)
  })
})

describe('pipelineEditGate (core.pipelines.edit)', () => {
  it('a holder edits a pipeline bound to a collection read in full', async () => {
    expect((await send('PATCH', `/t/${T_FULL}`, asHolder, { name: 'x' })).statusCode).toBe(200)
  })

  it('a partly read collection or an unbound pipeline is refused; an admin passes', async () => {
    const part = await send('PATCH', `/t/${T_PART}`, asHolder, { name: 'x' })
    expect(part.statusCode).toBe(403)
    expect(part.json().code).toBe('PIPELINE_ADMIN_ONLY')
    expect((await send('PATCH', `/t/${T_NONE}`, asHolder, { name: 'x' })).statusCode).toBe(403)
    expect((await send('PATCH', `/t/${T_PART}`, asAdmin, { name: 'x' })).statusCode).toBe(200)
    expect((await send('PATCH', `/t/${T_FULL}`, { 'x-user': 'u' }, { name: 'x' })).statusCode).toBe(
      403
    )
  })

  it('binding: the new collection must pass too; an unbound pipeline may be bound', async () => {
    expect(
      (await send('POST', `/t/${T_NONE}/bind`, asHolder, { collection: 'shipments' })).statusCode
    ).toBe(200)
    expect(
      (await send('POST', `/t/${T_NONE}/bind`, asHolder, { collection: 'payroll' })).statusCode
    ).toBe(403)
    expect(
      (await send('POST', `/t/${T_FULL}/bind`, asHolder, { collection: 'payroll' })).statusCode
    ).toBe(403)
  })

  it('binding never takes a collection from the pipeline it uses now', async () => {
    const res = await send('POST', `/t/${T_NONE}/bind`, asHolder, { collection: 'orders' })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('COLLECTION_ALREADY_BOUND')
    // Re-binding its own collection (the upsert of its own binding) is fine.
    expect(
      (await send('POST', `/t/${T_SOLO}/bind`, asHolder, { collection: 'invoices' })).statusCode
    ).toBe(200)
    expect(
      (await send('POST', `/t/${T_NONE}/bind`, asAdmin, { collection: 'orders' })).statusCode
    ).toBe(200)
  })

  it('a changed move still goes between steps of its own pipeline', async () => {
    for (const body of [{ to_state: S1 }, { from_state: S_OTHER }, { to_state: null }]) {
      const res = await send('PATCH', `/tx/${TX2}`, asHolder, body)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('TRANSITION_STATE_OUTSIDE')
    }
    expect((await send('PATCH', `/tx/${TX2}`, asHolder, { to_state: S_SOLO })).statusCode).toBe(200)
    expect((await send('PATCH', `/tx/${TX2}`, asHolder, { from_state: null })).statusCode).toBe(200)
    expect((await send('PATCH', `/tx/${TX2}`, asAdmin, { to_state: S1 })).statusCode).toBe(200)
  })

  it('a holder never sets or changes actions, context or the automatic trigger', async () => {
    const create = await send('POST', `/t/${T_FULL}/transitions`, asHolder, {
      label: 'Go',
      to_state: S2,
      actions: [{ type: 'external_api' }]
    })
    expect(create.statusCode).toBe(403)
    expect(create.json().code).toBe('TRANSITION_ACTIONS_ADMIN_ONLY')
    expect(
      (
        await send('POST', `/t/${T_FULL}/transitions`, asHolder, {
          label: 'Go',
          from_state: S1,
          to_state: S2,
          actions: []
        })
      ).statusCode
    ).toBe(200)
    // A plain move: its label may change; actions, context or auto never set.
    expect((await send('PATCH', `/tx/${TX2}`, asHolder, { label: 'G' })).statusCode).toBe(200)
    for (const body of [
      { actions: [{ type: 'create_record' }] },
      { context: { collection: 'payroll' } },
      { auto_trigger: true }
    ]) {
      const res = await send('PATCH', `/tx/${TX2}`, asHolder, body)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('TRANSITION_ACTIONS_ADMIN_ONLY')
    }
  })

  it('a move that carries automation is never changed or deleted by a holder', async () => {
    for (const body of [
      { label: 'G' },
      { required_roles: ['someone'] },
      { from_state: S2 },
      { actions: '[{"type":"erp_submit"}]' }
    ]) {
      const res = await send('PATCH', `/tx/${TX}`, asHolder, body)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('TRANSITION_HAS_ACTIONS')
    }
    expect((await send('DELETE', `/tx/${TX}`, asHolder)).statusCode).toBe(403)
    expect((await send('DELETE', `/tx/${TX2}`, asHolder)).statusCode).toBe(200)
    expect((await send('PATCH', `/tx/${TX}`, asAdmin, { actions: [] })).statusCode).toBe(200)
    expect((await send('DELETE', `/tx/${TX}`, asAdmin)).statusCode).toBe(200)
  })

  it('a new move only goes between steps of the same pipeline', async () => {
    for (const body of [
      { label: 'Go', to_state: S_OTHER },
      { label: 'Go', from_state: S_OTHER, to_state: S2 },
      { label: 'Go' }
    ]) {
      const res = await send('POST', `/t/${T_FULL}/transitions`, asHolder, body)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('TRANSITION_STATE_OUTSIDE')
    }
    expect(
      (await send('POST', `/t/${T_FULL}/transitions`, asHolder, { label: 'Go', to_state: S2 }))
        .statusCode
    ).toBe(200)
  })

  it('a pipeline with automated moves is never bound or unbound by a holder', async () => {
    const bind = await send('POST', `/t/${T_FULL}/bind`, asHolder, { collection: 'orders' })
    expect(bind.statusCode).toBe(403)
    expect(bind.json().code).toBe('TRANSITION_HAS_ACTIONS')
    const fullBinding = (await db('nivaro_workflow_bindings')
      .where({ template: T_FULL })
      .first('id')) as { id: number }
    expect((await send('DELETE', `/b/${fullBinding.id}`, asHolder)).statusCode).toBe(403)
    const solo = (await db('nivaro_workflow_bindings').where({ template: T_SOLO }).first('id')) as {
      id: number
    }
    expect((await send('DELETE', `/b/${solo.id}`, asHolder)).statusCode).toBe(200)
    expect((await send('DELETE', `/b/${fullBinding.id}`, asAdmin)).statusCode).toBe(200)
  })

  it('a holder lists only pipelines whose collections pass; unbound ones are hidden', async () => {
    const res = await send('GET', '/list', asHolder)
    expect(res.json().data.map((r: { id: string }) => r.id)).toEqual([T_FULL])
    expect((await send('GET', '/list', asAdmin)).json().data).toHaveLength(3)
    // (T_SOLO is not in this list's fixture rows.)
  })
})

describe('layouts (core.layouts.edit)', () => {
  it('a holder changes a form of a collection read in full, not of a partly read one', async () => {
    expect((await send('PATCH', '/l/1', asHolder, { name: 'x' })).statusCode).toBe(200)
    const part = await send('PATCH', '/l/2', asHolder, { name: 'x' })
    expect(part.statusCode).toBe(403)
    expect(part.json().code).toBe('CONFIG_ADMIN_ONLY')
  })

  it('a holder never points a form at an addendum form, pipeline or PDF template', async () => {
    for (const body of [
      { addendum_layout_id: 9 },
      { addendum_layout_id: null },
      { workflow_template_id: T_PART },
      { pdf_template_id: 3 }
    ]) {
      const res = await send('PATCH', '/l/1', asHolder, body)
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('LAYOUT_FIELD_ADMIN_ONLY')
    }
    // Unchanged is fine; the same refusal inside a layout_update op; admins unchanged.
    expect((await send('PATCH', '/l/1', asHolder, { addendum_layout_id: 7 })).statusCode).toBe(200)
    const op = await send('POST', '/l/1/ops', asHolder, {
      ops: [{ op: 'layout_update', patch: { workflow_template_id: T_PART } }],
      base_rev: 'r'
    })
    expect(op.statusCode).toBe(403)
    expect((await send('PATCH', '/l/1', asAdmin, { addendum_layout_id: 9 })).statusCode).toBe(200)
  })
})

describe('inactive people hand-on (core.people.handoff_inactive)', () => {
  const source = (over: object = {}) =>
    ({
      key: 'orders.owner',
      collection: 'orders',
      collection_label: 'Orders',
      field: 'owner',
      label: 'Owner',
      role: 'owner',
      scope: 'all',
      kind: 'column',
      reassignable: true,
      ...over
    }) as never

  it('builtin, unreadable, partly-hidden field and system sources are refused', async () => {
    expect(await holder.holderMayUseSource(ME, source(), 'read')).toBe(true)
    expect(await holder.holderMayUseSource(ME, source({ kind: 'builtin' }), 'read')).toBe(false)
    expect(await holder.holderMayUseSource(ME, source({ collection: 'secret' }), 'read')).toBe(
      false
    )
    expect(
      await holder.holderMayUseSource(ME, source({ collection: 'nivaro_tasks' }), 'read')
    ).toBe(false)
    h.access.orders = { read: true, update: true, fields: ['id', 'title'] }
    expect(await holder.holderMayUseSource(ME, source(), 'read')).toBe(false)
    h.access.orders = { read: true, update: false }
    expect(await holder.holderMayUseSource(ME, source(), 'read')).toBe(true)
    expect(await holder.holderMayUseSource(ME, source(), 'update')).toBe(false)
  })

  it('the scan keeps readable sources and counts only records the holder can see', async () => {
    const scan = {
      sources: [
        source(),
        source({ key: 'secret.owner', collection: 'secret' }),
        source({ key: 'builtin:tasks', kind: 'builtin', collection: 'nivaro_tasks' })
      ],
      users: [
        {
          user: {
            id: 'a',
            name: 'A',
            email: null,
            status: 'suspended',
            reason: 'suspended',
            last_access: null
          },
          total: 9,
          links: [
            { source: 'orders.owner', count: 4 },
            { source: 'secret.owner', count: 3 },
            { source: 'builtin:tasks', count: 2 }
          ]
        },
        {
          user: {
            id: 'b',
            name: 'B',
            email: null,
            status: 'suspended',
            reason: 'suspended',
            last_access: null
          },
          total: 3,
          links: [{ source: 'secret.owner', count: 3 }]
        }
      ],
      failed: ['x']
    } as never
    const recordsOf = async () => ({
      records: [{ id: '1' }, { id: '2' }, { id: '3' }, { id: '4' }]
    })
    const out = await holder.holderScan(ME, scan, recordsOf)
    expect(out.sources.map((s) => s.key)).toEqual(['orders.owner'])
    expect(out.users).toHaveLength(1)
    expect(out.users[0].links).toEqual([{ source: 'orders.owner', count: 2 }])
    expect(out.users[0].total).toBe(2)
    expect(out.failed).toEqual([])
  })
})
