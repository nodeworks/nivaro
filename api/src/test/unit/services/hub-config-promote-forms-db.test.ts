import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Hub config promotion — forms (layouts) and pipelines (hubx cfg), end to end on real SQLite rows:
// the SOURCE reads its snapshot (export filter + dictionary naming roles, people, widgets, PDF
// templates and business records by label), the TARGET plans it (ids mapped to its own, a readable
// plan, refusals) and applies it in one transaction with the values before kept, and the undo puts
// back exactly those rows. The restore engine (SQL Server only) is a small fake over the real
// planner (planTable) that writes the rows and calls the hooks the way the real one does.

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

vi.mock('../../../db/dialect/users-ai-config.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  listNivaroTables: async (k: Knex) =>
    (
      (await k.raw(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nivaro\\_%' ESCAPE '\\'"
      )) as Array<{ name: string }>
    ).map((r) => r.name)
}))

// The in-use check's reads, made to fail on demand (fail closed: the plan refuses).
const reads = { fail: false }
vi.mock('../../../services/db-batch.js', async (orig) => {
  const real = (await orig()) as Record<string, any>
  return {
    ...real,
    selectInChunks: (...args: unknown[]) => {
      // Only the in-use reads (instances) fail; the dictionaries read as usual.
      const build = args[2] as (chunk: string[]) => { toString(): string }
      if (reads.fail && String(build(['x'])).includes('nivaro_workflow_instances'))
        return Promise.reject(new Error('read timed out'))
      return real.selectInChunks(...args)
    }
  }
})

vi.mock('../../../services/config-drift/store.js', async () => ({
  driftTrackingHere: async () => false,
  checkOverwrite: async () => ({ active: false, refuse: false, items: [], lines: [] }),
  getDriftSettings: async () => ({}),
  driftActive: () => false,
  resolveBaseline: async () => null
}))

vi.mock('../../../services/config-restore.js', async (orig) => {
  const real = (await orig()) as Record<string, any>
  const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
  const inv = await import('../../../services/config-inventory.js')
  type Snap = { tables: Record<string, Record<string, { hash: string; data: any }>> }
  const planAll = async (snap: Snap, o: Record<string, any>, k: Knex) => {
    const out: Array<{ table: string; plan: any; live: Record<string, any> }> = []
    for (const [t, rows] of Object.entries(snap.tables)) {
      const live =
        (await inv.buildConfigSnapshot({ tables: [t], version: 'x', environment: 'test' }, k))
          .tables[t] ?? {}
      const info = await k(t).columnInfo()
      const cols = new Map(
        Object.keys(info).map((c) => [c, { type: 'text', identity: false, writable: true }])
      )
      const keys = o.keys?.[t] ? new Set<string>(o.keys[t]) : null
      const also = o.alsoDelete?.[t] ? new Set<string>(o.alsoDelete[t]) : null
      out.push({
        table: t,
        plan: real.planTable(t, rows, live, cols, { deletes: o.deletes, keys, alsoDelete: also }),
        live
      })
    }
    return out
  }
  const hashOf = (plans: Array<{ plan: any }>) =>
    createHash('sha256')
      .update(JSON.stringify(plans.map((p) => [p.plan.table, p.plan.ops])))
      .digest('hex')
  return {
    ...real,
    restoreEngineSupported: () => true,
    previewGivenSnapshot: async (snap: Snap, o: Record<string, any>) => {
      const plans = await planAll(snap, o, db)
      const tables = plans
        .filter((p) => p.plan.ops.length)
        .map((p) => {
          const { ops, inactive_keys: _i, ...rest } = p.plan
          return {
            ...rest,
            more: 0,
            rows: ops.map((op: any) => ({
              key: op.key,
              op: op.op,
              label: null,
              fields: (op.op === 'delete' ? ['id'] : op.fields).map((f: string) => ({
                field: f,
                now: null,
                was: null
              }))
            }))
          }
        })
      const sum = (k: string) => tables.reduce((n: number, t: any) => n + t[k], 0)
      return {
        snapshot_id: 0,
        snapshot: { taken_at: '', version: '', environment: '', database: '', restore_point: null },
        plan_hash: hashOf(plans),
        tables,
        refused: [],
        totals: {
          inserts: sum('inserts'),
          updates: sum('updates'),
          deletes: sum('deletes'),
          tables: tables.length,
          skipped_inactive_user: 0
        },
        cascade: [],
        allow_cascade: false,
        warnings: [],
        over_cap: false,
        cap: 2000
      }
    },
    applyGivenSnapshot: async (snap: Snap, o: Record<string, any>) => {
      const plans = await planAll(snap, o, db)
      if (hashOf(plans) !== o.planHash) throw new real.RestoreError(409, 'stale', 'STALE')
      const before: Record<string, any> = {}
      const after: Record<string, any> = {}
      let extra: unknown
      await db.transaction(async (trx) => {
        for (const p of plans) {
          before[p.table] = p.live
          const cols = new Set(Object.keys(await trx(p.table).columnInfo()))
          const rows = snap.tables[p.table]
          for (const op of p.plan.ops) {
            const data = rows[op.key]?.data ?? {}
            const pick = (names: string[]) =>
              Object.fromEntries(names.filter((c) => cols.has(c)).map((c) => [c, data[c] ?? null]))
            if (op.op === 'insert') await trx(p.table).insert(pick(Object.keys(data)))
            else if (op.op === 'update')
              await trx(p.table).where({ id: op.key }).update(pick(op.fields))
            else await trx(p.table).where({ id: op.key }).del()
          }
          after[p.table] =
            (
              await inv.buildConfigSnapshot(
                { tables: [p.table], version: 'x', environment: 'test' },
                trx as unknown as Knex
              )
            ).tables[p.table] ?? {}
        }
        extra = await o.inTransaction?.(trx, { plans: plans.map((p) => p.plan), before, after })
      })
      const ctx = { plans: plans.map((p) => p.plan), before, after }
      const after_commit = o.afterCommit ? await o.afterCommit(db, ctx) : undefined
      const totals = {
        inserted: plans.reduce((n, p) => n + p.plan.inserts, 0),
        updated: plans.reduce((n, p) => n + p.plan.updates, 0),
        deleted: plans.reduce((n, p) => n + p.plan.deletes, 0)
      }
      return { snapshot_id: 0, pre_restore_id: 1, tables: [], totals, extra, after_commit }
    }
  }
})

const { db } = (await import('../../../db/index.js')) as unknown as { db: Knex }
const m575 = await import('../../../db/migrations/575_hub_config_promotions.js')
const { tablesForGroups } = await import('../../../services/config-promote-groups.js')
const T = await import('../../../services/hub-link/config-promote.js')
const { procsRef } = await import('../../../services/hub-link/config-promote-procs.js')
// Warm the label reader the dictionaries load lazily (a cold import inside a test can time out).
await import('../../../services/queues.js')

const COLUMNS = JSON.parse(
  readFileSync(new URL('../../fixtures/nivaro-column-names.json', import.meta.url), 'utf8')
) as Record<string, string[]>

const TABLES = tablesForGroups(['layouts', 'pipelines'])
const OTHER = [
  'nivaro_roles',
  'nivaro_users',
  'nivaro_widgets',
  'nivaro_pdf_templates',
  'nivaro_relations',
  'nivaro_collections',
  'nivaro_fields',
  'nivaro_workflow_instances',
  'nivaro_workflow_history',
  'nivaro_addendums',
  'nivaro_payload_templates',
  'nivaro_workspaces',
  'nivaro_pipeline_owner_group_users'
]
const PLAIN: Record<string, string[]> = {
  zones: ['id', 'name'],
  projects: ['id', 'name', 'zone', 'reviewer']
}
const j = (v: unknown) => JSON.stringify(v)
// A move's action that calls out: its address, headers and token are this environment's own.
const SOURCE_ACTIONS = [
  { type: 'create_record', target_collection: 'zones', id: 'a1b2c3d4' },
  {
    type: 'erp_submit',
    endpoint_path: '/orders',
    webhook_url: 'https://src-partner.example/hook?k=SRC-URL-SECRET',
    headers: { Authorization: 'Bearer SRCTOKEN12345' },
    token: 'SRC-TOKEN-SECRET'
  }
]
const TARGET_ACTIONS = [
  { type: 'create_record', target_collection: 'zones', id: 'a1b2c3d4' },
  {
    type: 'erp_submit',
    endpoint_path: '/orders',
    webhook_url: 'https://tgt-partner.example/hook',
    headers: { Authorization: 'Bearer TGTTOKEN98765' },
    token: 'TGT-TOKEN'
  }
]
const SOURCE_SECRETS = ['SRC-URL-SECRET', 'SRCTOKEN12345', 'SRC-TOKEN-SECRET', 'src-partner']
const parsed = (v: unknown) => JSON.parse(String(v))

async function wipe() {
  for (const t of [...TABLES, ...OTHER, ...Object.keys(PLAIN)]) await db(t).del()
}

/** Schema both sides share: the collections, fields and relations (never promoted). */
async function seedSchema() {
  await db('nivaro_collections').insert([
    { collection: 'zones', display_template: '{{name}}' },
    { collection: 'projects', display_template: null }
  ])
  await db('nivaro_fields').insert([
    { collection: 'zones', field: 'id' },
    { collection: 'zones', field: 'name' },
    { collection: 'projects', field: 'name' },
    { collection: 'projects', field: 'zone' },
    { collection: 'projects', field: 'reviewer' }
  ])
  await db('nivaro_relations').insert([
    { many_collection: 'projects', many_field: 'zone', one_collection: 'zones' },
    { many_collection: 'projects', many_field: 'reviewer', one_collection: 'nivaro_users' }
  ])
}

async function seedSource() {
  await seedSchema()
  await db('nivaro_roles').insert([
    { id: '00000000-0000-4000-8000-0000000000a1', name: 'Admin' },
    { id: '00000000-0000-4000-8000-0000000000a2', name: 'Project manager' }
  ])
  await db('nivaro_users').insert({
    id: '00000000-0000-4000-8000-0000000000b1',
    email: 'pat@example.com',
    status: 'active'
  })
  await db('zones').insert([
    { id: '9', name: 'FRE' },
    { id: '4', name: 'Zone 1' }
  ])
  await db('nivaro_widgets').insert({ id: '3', name: 'Budget chart' })
  await db('nivaro_pdf_templates').insert({ id: '7', name: 'Project sheet' })
  await db('nivaro_workflow_templates').insert({ id: 'T1', name: 'Project approval' })
  await db('nivaro_workflow_states').insert([
    { id: 'S1', template: 'T1', key: 'draft', label: 'Draft', is_initial: '1', sort: '1' },
    {
      id: 'S2',
      template: 'T1',
      key: 'review',
      label: 'Review',
      sort: '2',
      skip_criteria: j({
        mode: 'any',
        conditions: [{ type: 'field_compare', field: 'zone', op: 'eq', value: 9 }]
      })
    }
  ])
  await db('nivaro_workflow_transitions').insert({
    id: 'X1',
    template: 'T1',
    from_state: 'S1',
    to_state: 'S2',
    label: 'Submit',
    required_roles: j(['00000000-0000-4000-8000-0000000000a2']),
    require_owner: '1',
    open_when: j([{ field: 'reviewer', op: 'eq', value: '00000000-0000-4000-8000-0000000000b1' }]),
    actions: j(SOURCE_ACTIONS)
  })
  await db('nivaro_workflow_bindings').insert({
    id: '1',
    template: 'T1',
    collection: 'projects',
    auto_start: '1',
    auto_start_state: 'S1',
    start_state_roles: j(['00000000-0000-4000-8000-0000000000a1']),
    start_state_allowed: j(['review'])
  })
  await db('nivaro_pipeline_owner_dimensions').insert({
    id: '1',
    binding: '1',
    field: 'zone',
    label: 'Zone'
  })
  await db('nivaro_pipeline_owner_groups').insert({
    id: 'G1',
    template: 'T1',
    state: 'S2',
    filters: j([{ field: 'zone', op: 'eq', value: 'FRE', id_value: 9 }])
  })
  await db('nivaro_layout_templates').insert({
    id: '1',
    kind: 'section',
    name: 'Address block',
    payload: j({ fields: ['name'] }),
    created_by: '00000000-0000-4000-8000-0000000000b1'
  })
  await db('nivaro_collection_layouts').insert([
    {
      id: '1',
      collection: 'projects',
      name: 'Main form',
      slug: 'main',
      is_active: '1',
      conditions: j({
        role_ids: ['00000000-0000-4000-8000-0000000000a2'],
        phone_of: 2,
        testing: { records: [{ item: '5' }] }
      }),
      workflow_template_id: 'T1',
      pdf_template_id: '7',
      default_values: j({ zone: 4, name: 'New project' }),
      created_at: '2026-01-01'
    },
    { id: '2', collection: 'projects', name: 'Phone form', slug: 'phone' }
  ])
  await db('nivaro_field_groups').insert({
    id: '1',
    collection: 'projects',
    key: 'details',
    label: 'Details',
    layout_id: '1',
    hidden_for_roles: j(['00000000-0000-4000-8000-0000000000a1']),
    visible_when: j([{ id: 'rule-1', field: 'zone', op: 'eq', value: 4 }])
  })
  await db('nivaro_layout_field_assignments').insert([
    { id: '1', layout_id: '1', field: 'name', group_key: 'details', sort: '1' },
    { id: '2', layout_id: '1', field: 'chart', group_key: 'details', sort: '2', widget_id: '3' }
  ])
  await db('nivaro_layout_section_links').insert({
    id: '1',
    template_id: '1',
    layout_id: '1',
    group_key: 'details',
    synced_at: '2026-01-02'
  })
}

async function seedTarget(o: { withoutPm?: boolean; withoutFre?: boolean } = {}) {
  await seedSchema()
  await db('nivaro_roles').insert([
    { id: '00000000-0000-4000-8000-0000000000c1', name: 'Admin' },
    ...(o.withoutPm
      ? []
      : [{ id: '00000000-0000-4000-8000-0000000000c2', name: 'Project manager' }])
  ])
  await db('nivaro_users').insert({
    id: '00000000-0000-4000-8000-0000000000d1',
    email: 'pat@example.com',
    status: 'active'
  })
  await db('zones').insert([
    ...(o.withoutFre ? [] : [{ id: '19', name: 'FRE' }]),
    { id: '14', name: 'Zone 1' }
  ])
  await db('nivaro_widgets').insert({ id: '33', name: 'Budget chart' })
  await db('nivaro_pdf_templates').insert({ id: '77', name: 'Project sheet' })
  await db('nivaro_workflow_templates').insert({ id: 'T-t', name: 'Project approval' })
  await db('nivaro_workflow_states').insert([
    {
      id: 'S-t-draft',
      template: 'T-t',
      key: 'draft',
      label: 'Draft (old)',
      is_initial: '1',
      sort: '1'
    },
    { id: 'S-t-old', template: 'T-t', key: 'old', label: 'Old step', sort: '9' }
  ])
  await db('nivaro_workflow_instances').insert({
    id: 'i1',
    template: 'T-t',
    current_state: 'S-t-old',
    collection: 'projects',
    item: '1'
  })
  await db('nivaro_workflow_bindings').insert({ id: '5', template: 'T-t', collection: 'projects' })
  await db('nivaro_collection_layouts').insert({
    id: '10',
    collection: 'projects',
    name: 'Main form',
    slug: 'main',
    conditions: j({
      role_ids: ['00000000-0000-4000-8000-0000000000c2'],
      testing: { records: [{ item: '77' }] }
    })
  })
  await db('nivaro_layout_field_assignments').insert({
    id: '20',
    layout_id: '10',
    field: 'name',
    group_key: 'details',
    sort: '5'
  })
}

let source: Awaited<ReturnType<typeof T.readPromotionSnapshot>>

beforeAll(async () => {
  for (const t of [...TABLES, ...OTHER]) {
    const cols = COLUMNS[t] ?? ['id']
    await db.schema.createTable(t, (tb) => {
      for (const c of cols) tb.text(c).nullable()
    })
  }
  for (const [t, cols] of Object.entries(PLAIN))
    await db.schema.createTable(t, (tb) => {
      for (const c of cols) tb.text(c).nullable()
    })
  await m575.up(db)
  await seedSource()
  source = await T.readPromotionSnapshot(TABLES)
}, 30_000)
afterAll(async () => {
  await db.destroy()
})

const RUN = 'run-key-forms-000000001'
const bodyFor = (o: Record<string, unknown> = {}) => ({
  snapshot: source.snapshot,
  refs: source.refs,
  stripped: source.stripped,
  tables: TABLES,
  deletes: false,
  allow_cascade: false,
  run_key: RUN,
  source_label: 'EFP/dev',
  promotion_id: 4,
  actor: 'Rob',
  ...o
})

describe('the source names what its forms and pipelines reference', () => {
  it('roles, the person, the widget, the PDF template and business records by label', () => {
    expect(source.refs.role).toMatchObject({
      '00000000-0000-4000-8000-0000000000a2': 'Project manager',
      '00000000-0000-4000-8000-0000000000a1': 'Admin'
    })
    expect(source.refs.user).toEqual({ '00000000-0000-4000-8000-0000000000b1': 'pat@example.com' })
    expect(source.refs.widget).toEqual({ '3': 'Budget chart' })
    expect(source.refs.pdf_template).toEqual({ '7': 'Project sheet' })
    expect(source.refs.record).toEqual({ 'zones:9': 'zones:FRE', 'zones:4': 'zones:Zone 1' })
  })

  it('a move’s action leaves without its address, headers or token; the paths are reported', () => {
    const move = source.snapshot.tables.nivaro_workflow_transitions.X1.data
    expect(parsed(move.actions)[1]).toEqual({ type: 'erp_submit', endpoint_path: '/orders' })
    const all = JSON.stringify(source)
    for (const s of SOURCE_SECRETS) expect(all).not.toContain(s)
    expect(source.stripped.nivaro_workflow_transitions.X1.sort()).toEqual([
      'actions.1.headers',
      'actions.1.token',
      'actions.1.webhook_url'
    ])
  })

  it('a form’s pinned test records and audit columns never leave', () => {
    const form = source.snapshot.tables.nivaro_collection_layouts['1'].data
    expect(parsed(form.conditions)).toEqual({
      role_ids: ['00000000-0000-4000-8000-0000000000a2'],
      phone_of: 2
    })
    expect(form).not.toHaveProperty('created_at')
    expect(source.snapshot.tables.nivaro_layout_section_links['1'].data).not.toHaveProperty(
      'synced_at'
    )
    expect(source.snapshot.tables.nivaro_layout_templates['1'].data).not.toHaveProperty(
      'created_by'
    )
  })
})

describe('the target plans, applies and undoes forms and pipelines', () => {
  let plan: Awaited<ReturnType<typeof T.planPromotion>>

  beforeAll(async () => {
    await wipe()
    await seedTarget()
    plan = await T.planPromotion(bodyFor())
  }, 30_000)

  it('the plan reads in words: titled rows, names for references, JSON path by path', () => {
    const t = (name: string) => plan.preview.tables.find((x) => x.table === name)
    const move = t('nivaro_workflow_transitions')?.rows[0]
    expect(move?.op).toBe('insert')
    expect(move?.label).toBe('Project approval: Draft → Review (Submit)')
    const from = move?.fields.find((f) => f.field === 'from_state')
    expect(from?.was).toBe('Project approval › Draft')
    const step = t('nivaro_workflow_states')?.rows.find((r) => r.key === 'S-t-draft')
    expect(step?.op).toBe('update')
    expect(step?.fields).toContainEqual({ field: 'label', now: 'Draft (old)', was: 'Draft' })
    const form = t('nivaro_collection_layouts')?.rows.find((r) => r.key === '10')
    expect(form?.label).toBe('projects › Main form')
    // The pinned test records are the target's own: never in the diff.
    expect(form?.fields.map((f) => f.field)).toContain('conditions › phone_of')
    expect(form?.fields.some((f) => f.field.includes('testing'))).toBe(false)
    expect(plan.needs_setup).toContainEqual({
      flow: null,
      step: 'Project approval: Draft → Review (Submit)',
      reason:
        "Action 2 (erp_submit) needs this environment's own headers, token, webhook_url: set them on this move, then turn the action on"
    })
    expect(plan.switched_off).toContainEqual(
      expect.objectContaining({ table: 'nivaro_workflow_transitions' })
    )
    const fresh = plan.warnings.find((w) => w.includes('owner group'))
    expect(fresh).toMatch(/1 owner group is new here/)
  })

  it('apply writes the target’s own ids everywhere, keeps the target’s test records, and an undo puts every row back', async () => {
    const before = {
      state: await db('nivaro_workflow_states').where({ id: 'S-t-draft' }).first(),
      form: await db('nivaro_collection_layouts').where({ id: '10' }).first(),
      field: await db('nivaro_layout_field_assignments').where({ id: '20' }).first()
    }
    const ans = await T.applyPromotion({
      ...bodyFor(),
      plan_hash: plan.preview.plan_hash,
      engine_hash: plan.engine_hash,
      procs_hash: procsRef([])
    })
    expect(ans.replayed).toBe(false)
    const tr = await db('nivaro_workflow_transitions').first()
    expect(tr.template).toBe('T-t')
    expect(tr.from_state).toBe('S-t-draft')
    const review = await db('nivaro_workflow_states').where({ key: 'review' }).first()
    expect(tr.to_state).toBe(review.id)
    expect(review.id).not.toBe('S2')
    expect(parsed(tr.required_roles)).toEqual(['00000000-0000-4000-8000-0000000000c2'])
    expect(parsed(tr.open_when)).toEqual([
      { field: 'reviewer', op: 'eq', value: '00000000-0000-4000-8000-0000000000d1' }
    ])
    // A rule's own id (a JSON node key) is carried as it is.
    expect(parsed(tr.actions)[0].id).toBe('a1b2c3d4')
    // The calling action has no address or token of its own here: it arrives switched off.
    expect(parsed(tr.actions)[1]).toEqual({
      type: 'erp_submit',
      endpoint_path: '/orders',
      disabled: true
    })
    for (const s of SOURCE_SECRETS) expect(JSON.stringify(tr)).not.toContain(s)
    expect(parsed(review.skip_criteria).conditions[0].value).toBe(19)
    const binding = await db('nivaro_workflow_bindings').where({ id: '5' }).first()
    expect(binding.auto_start_state).toBe('S-t-draft')
    expect(parsed(binding.start_state_roles)).toEqual(['00000000-0000-4000-8000-0000000000c1'])
    const group = await db('nivaro_pipeline_owner_groups').first()
    expect(group.state).toBe(review.id)
    expect(parsed(group.filters)).toEqual([{ field: 'zone', op: 'eq', value: 'FRE', id_value: 19 }])
    expect(
      await db('nivaro_pipeline_owner_dimensions').where({ binding: '5' }).first()
    ).toBeTruthy()
    const form = await db('nivaro_collection_layouts').where({ id: '10' }).first()
    const phone = await db('nivaro_collection_layouts').where({ name: 'Phone form' }).first()
    expect(phone.id).toBe('11')
    expect(parsed(form.conditions)).toEqual({
      role_ids: ['00000000-0000-4000-8000-0000000000c2'],
      phone_of: 11,
      testing: { records: [{ item: '77' }] }
    })
    expect(form.workflow_template_id).toBe('T-t')
    expect(form.pdf_template_id).toBe('77')
    expect(parsed(form.default_values)).toEqual({ zone: 14, name: 'New project' })
    const section = await db('nivaro_field_groups').first()
    expect(section.layout_id).toBe('10')
    expect(parsed(section.hidden_for_roles)).toEqual(['00000000-0000-4000-8000-0000000000c1'])
    expect(parsed(section.visible_when)).toEqual([
      { id: 'rule-1', field: 'zone', op: 'eq', value: 14 }
    ])
    const chart = await db('nivaro_layout_field_assignments').where({ field: 'chart' }).first()
    expect(chart.widget_id).toBe('33')
    expect(chart.layout_id).toBe('10')
    const link = await db('nivaro_layout_section_links').first()
    expect(link.layout_id).toBe('10')
    const tpl = await db('nivaro_layout_templates').first()
    expect(link.template_id).toBe(String(tpl.id))
    // People in owner groups never travel; records' own steps stay.
    expect(
      await db('nivaro_workflow_instances').where({ current_state: 'S-t-old' }).first()
    ).toBeTruthy()
    expect(await db('nivaro_workflow_states').where({ id: 'S-t-old' }).first()).toBeTruthy()

    // The commit marker holds the values before every row it wrote.
    const marker = await db(T.WRITES).where({ run_key: RUN }).first()
    const rows = parsed(marker.undo_rows) as Array<{
      table: string
      key: string
      op: string
      before: any
    }>
    expect(
      rows.find((r) => r.table === 'nivaro_workflow_states' && r.key === 'S-t-draft')?.before.label
    ).toBe('Draft (old)')

    // Undo: preview then apply, bound to the preview.
    const pv = await T.undoPromotion({ run_key: RUN, mode: 'preview' })
    const done = await T.undoPromotion({
      run_key: RUN,
      mode: 'apply',
      plan_hash: pv.preview?.plan_hash,
      engine_hash: pv.engine_hash,
      procs_hash: pv.procs_hash
    })
    expect(done.mode).toBe('apply')
    expect(await db('nivaro_workflow_transitions').count('* as n').first()).toEqual({ n: 0 })
    expect(await db('nivaro_pipeline_owner_groups').count('* as n').first()).toEqual({ n: 0 })
    expect(await db('nivaro_field_groups').count('* as n').first()).toEqual({ n: 0 })
    expect(await db('nivaro_workflow_states').where({ id: 'S-t-draft' }).first()).toEqual(
      before.state
    )
    expect(await db('nivaro_collection_layouts').where({ id: '10' }).first()).toEqual(before.form)
    expect(await db('nivaro_layout_field_assignments').where({ id: '20' }).first()).toEqual(
      before.field
    )
    expect(await db('nivaro_collection_layouts').where({ id: '11' }).first()).toBeUndefined()
  })
})

describe('a move the target already has keeps its own address and secrets', () => {
  it('apply puts the target’s own values back (the source’s never arrive) and undo restores the row', async () => {
    await wipe()
    await seedTarget()
    await db('nivaro_workflow_states').insert({
      id: 'S-t-review',
      template: 'T-t',
      key: 'review',
      label: 'Review'
    })
    await db('nivaro_workflow_transitions').insert({
      id: 'X-t',
      template: 'T-t',
      from_state: 'S-t-draft',
      to_state: 'S-t-review',
      label: 'Submit',
      actions: j(TARGET_ACTIONS)
    })
    const before = await db('nivaro_workflow_transitions').where({ id: 'X-t' }).first()
    const run = 'run-key-forms-own-values-1'
    const p = await T.planPromotion(bodyFor({ run_key: run }))
    expect(p.needs_setup.filter((n) => n.flow === null)).toEqual([])
    expect(JSON.stringify(p)).not.toContain('TGTTOKEN98765')
    for (const s of SOURCE_SECRETS) expect(JSON.stringify(p)).not.toContain(s)
    expect(p.stripped_steps).toContainEqual(
      expect.objectContaining({ key: 'X-t', label: 'Project approval: Draft → Review (Submit)' })
    )
    await T.applyPromotion({
      ...bodyFor({ run_key: run }),
      plan_hash: p.preview.plan_hash,
      engine_hash: p.engine_hash,
      procs_hash: procsRef([])
    })
    const after = await db('nivaro_workflow_transitions').where({ id: 'X-t' }).first()
    expect(parsed(after.actions)[1]).toEqual({
      type: 'erp_submit',
      endpoint_path: '/orders',
      webhook_url: 'https://tgt-partner.example/hook',
      headers: { Authorization: 'Bearer TGTTOKEN98765' },
      token: 'TGT-TOKEN'
    })
    for (const s of SOURCE_SECRETS)
      expect(JSON.stringify(await db('nivaro_workflow_transitions').select())).not.toContain(s)
    const pv = await T.undoPromotion({ run_key: run, mode: 'preview' })
    await T.undoPromotion({
      run_key: run,
      mode: 'apply',
      plan_hash: pv.preview?.plan_hash,
      engine_hash: pv.engine_hash,
      procs_hash: pv.procs_hash
    })
    expect(await db('nivaro_workflow_transitions').where({ id: 'X-t' }).first()).toEqual(before)
  })
})

describe('refusals name what the target is missing', () => {
  const refusal = async (
    o: Parameters<typeof seedTarget>[0],
    body: Record<string, unknown> = {}
  ) => {
    await wipe()
    await seedTarget(o)
    try {
      await T.planPromotion(bodyFor({ run_key: 'run-key-forms-refusal-01', ...body }))
    } catch (err) {
      return err as InstanceType<typeof T.PromoteError>
    }
    return null
  }

  it('a role the target does not have: REF_UNMAPPED on the move and the form', async () => {
    const e = await refusal({ withoutPm: true })
    expect(e?.code).toBe('REF_UNMAPPED')
    const reasons = (e?.extra.items as Array<{ table: string; reason: string }>).map(
      (i) => `${i.table}: ${i.reason}`
    )
    expect(reasons).toContainEqual(
      expect.stringMatching(
        /nivaro_workflow_transitions: required_roles.*Project manager.*does not have/
      )
    )
    expect(reasons).toContainEqual(
      expect.stringMatching(/nivaro_collection_layouts: conditions › role_ids.*Project manager/)
    )
  })

  it('a business record the target has no record of that label for: REF_UNMAPPED', async () => {
    const e = await refusal({ withoutFre: true })
    expect(e?.code).toBe('REF_UNMAPPED')
    const items = e?.extra.items as Array<{ table: string; reason: string }>
    expect(
      items.some((i) =>
        /filters › \[0\]\.id_value points at the record “FRE” in “zones”/.test(i.reason)
      )
    ).toBe(true)
  })

  it('removing a step records are still in: IN_USE, nothing written', async () => {
    const e = await refusal({}, { deletes: true })
    expect(e?.code).toBe('IN_USE')
    const items = e?.extra.items as Array<{
      table: string
      key: string
      label: string
      reason: string
    }>
    expect(items).toContainEqual(
      expect.objectContaining({
        table: 'nivaro_workflow_states',
        key: 'S-t-old',
        label: 'Project approval › Old step'
      })
    )
    expect(await db('nivaro_workflow_transitions').count('* as n').first()).toEqual({ n: 0 })
  })
})

describe('review fixes on real rows', () => {
  it('removing an owner group people are in refuses (IN_USE): its people are never deleted through a promotion', async () => {
    await wipe()
    await seedTarget()
    await db('nivaro_pipeline_owner_groups').insert({
      id: 'G-t-old',
      template: 'T-t',
      state: 'S-t-draft',
      filters: j([{ field: 'zone', op: 'eq', value: 'Zone 1', id_value: 14 }])
    })
    await db('nivaro_pipeline_owner_group_users').insert({ id: '1', group: 'G-t-old', user: 'u' })
    let err: InstanceType<typeof T.PromoteError> | null = null
    try {
      await T.planPromotion(bodyFor({ run_key: 'run-key-forms-people-0001', deletes: true }))
    } catch (e) {
      err = e as InstanceType<typeof T.PromoteError>
    }
    expect(err?.code).toBe('IN_USE')
    expect(err?.extra.items).toContainEqual(
      expect.objectContaining({
        table: 'nivaro_pipeline_owner_groups',
        key: 'G-t-old',
        reason: expect.stringMatching(/people are in this owner group/)
      })
    )
    expect(await db('nivaro_pipeline_owner_group_users').count('* as n').first()).toEqual({ n: 1 })
  })

  it('a failed in-use read refuses the plan (fail closed), never "not in use"', async () => {
    await wipe()
    await seedTarget()
    reads.fail = true
    let err: InstanceType<typeof T.PromoteError> | null = null
    try {
      await T.planPromotion(bodyFor({ run_key: 'run-key-forms-inuse-fail1', deletes: true }))
    } catch (e) {
      err = e as InstanceType<typeof T.PromoteError>
    } finally {
      reads.fail = false
    }
    expect(err?.code).toBe('IN_USE_CHECK_FAILED')
  })

  it('two source records called the same are refused, never collapsed onto one target record', async () => {
    const { sourceNames, targetRecordIds } = await import(
      '../../../services/hub-link/config-promote-dicts.js'
    )
    const { SOURCE_DUPLICATE } = await import('../../../services/hub-link/config-promote-map.js')
    await wipe()
    await seedSchema()
    await db('zones').insert([
      { id: '5', name: 'Zone 1' },
      { id: '9', name: 'Zone 1' },
      { id: '7', name: 'FRE' }
    ])
    const names = await sourceNames('record', new Set(['zones:5', 'zones:9', 'zones:7']))
    expect(names['zones:7']).toBe('zones:FRE')
    // On the target: one "Zone 1", one "FRE" — still only FRE maps.
    await db('zones').del()
    await db('zones').insert([
      { id: '50', name: 'Zone 1' },
      { id: '70', name: 'FRE' }
    ])
    const ids = await targetRecordIds(names)
    expect(ids).toEqual({
      'zones:5': SOURCE_DUPLICATE,
      'zones:9': SOURCE_DUPLICATE,
      'zones:7': '70'
    })
  })
})

describe('re-review fixes on real rows (R3)', () => {
  it('an owner group updated in place with other values is named in a plan warning, with its people', async () => {
    await wipe()
    await seedTarget()
    await db('nivaro_workflow_states').insert({
      id: 'S-t-review',
      template: 'T-t',
      key: 'review',
      label: 'Review'
    })
    await db('nivaro_pipeline_owner_groups').insert({
      id: 'G-t',
      template: 'T-t',
      state: 'S-t-review',
      filters: j([{ field: 'zone', op: 'eq', value: 'Zone 1', id_value: 14 }])
    })
    await db('nivaro_pipeline_owner_group_users').insert([
      { id: '1', group: 'G-t', user: 'a' },
      { id: '2', group: 'G-t', user: 'b' }
    ])
    const p = await T.planPromotion(bodyFor({ run_key: 'run-key-forms-changed-grp1' }))
    expect(p.warnings).toContainEqual(
      'Owner group “Project approval › Review › zone = Zone 1” will cover zone = FRE instead. It keeps its 2 people, who will own those records — check them on this environment.'
    )
    // Updated in place: the same row, not a new one.
    const groups = p.preview.tables.find((t) => t.table === 'nivaro_pipeline_owner_groups')
    expect(groups?.rows.map((r) => `${r.op}:${r.key}`)).toEqual(['update:G-t'])
  })
})
