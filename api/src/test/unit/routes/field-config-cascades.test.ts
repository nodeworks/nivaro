import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

// Per-form cascade rules (placement overrides.cascade_filters): the field-config
// rows a form renders from carry that form's own list in dependency_config; a
// form without one keeps the field's. The PO / PUB case: one field, two forms.

vi.mock('../../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'u1', role: 'R' }
    req.isAdmin = false
  }),
  requireAdmin: vi.fn(async () => {})
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/rollups.js', () => ({ bustRollupContributorCache: vi.fn() }))

const FIELD_RULE = {
  parent_field: 'project',
  filter_column: 'project',
  show_all_if_no_parent: false
}
const PUB_RULE = { ...FIELD_RULE, show_all_if_no_parent: true }

const FIELDS = [
  {
    field: 'project_sub_types',
    type: 'integer',
    label: 'Sub type',
    interface: 'select-dropdown-m2o',
    options: null,
    hidden: 0,
    readonly: 0,
    required: 0,
    sort: 1,
    dependency_config: JSON.stringify({ cascade_filters: [FIELD_RULE] })
  }
]
const base = {
  field: 'project_sub_types',
  group_key: 'main',
  sort: 0,
  label_override: null,
  is_visible: 1,
  default_expanded: null,
  show_row_revisions: null,
  show_approval_chain: null,
  col_span: null,
  overrides: null,
  widget_id: null,
  input_bindings: null,
  lock_conditions: null,
  allow_revision_restore: null
}
const LAYOUTS: Record<number, Array<Record<string, unknown>>> = {
  // PO form: no own list — the field's rules.
  5: [{ ...base, overrides: JSON.stringify({ required: true }) }],
  // PUB form: its own list.
  21: [{ ...base, overrides: JSON.stringify({ cascade_filters: [PUB_RULE] }) }],
  // A form with no narrowing at all.
  22: [{ ...base, overrides: JSON.stringify({ cascade_filters: [] }) }]
}

vi.mock('../../../db/index.js', () => {
  const db = (table: string) => {
    let where: Record<string, unknown> = {}
    const b: Record<string, unknown> = {
      where: (w: Record<string, unknown>) => {
        where = w
        return b
      },
      select: () => b,
      orderBy: () => b,
      first: async () => null,
      // biome-ignore lint/suspicious/noThenProperty: a knex builder is thenable
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        let rows: unknown[] = []
        if (table === 'nivaro_fields') rows = FIELDS.map((r) => ({ ...r }))
        if (table === 'nivaro_layout_field_assignments')
          rows = (LAYOUTS[Number(where.layout_id)] ?? []).map((r) => ({ ...r }))
        return Promise.resolve(rows).then(resolve, reject)
      }
    }
    return b
  }
  return { db }
})

import { fieldConfigRoutes } from '../../../routes/field-config.js'

async function depOn(layoutId: number) {
  const app = Fastify({ logger: false })
  app.register(fieldConfigRoutes, { prefix: '/field-config' })
  const res = await app.inject({ method: 'GET', url: `/field-config/work?layout_id=${layoutId}` })
  expect(res.statusCode).toBe(200)
  const row = (res.json().data as Array<Record<string, unknown>>).find(
    (r) => r.field === 'project_sub_types'
  )
  return row?.dependency_config as { cascade_filters?: unknown[] } | null
}

describe('GET /field-config with per-form cascade rules', () => {
  it('a form without its own list keeps the field’s rules', async () => {
    expect((await depOn(5))?.cascade_filters).toEqual([FIELD_RULE])
  })

  it('a form with its own list gets it instead, on that form only', async () => {
    expect((await depOn(21))?.cascade_filters).toEqual([PUB_RULE])
    expect((await depOn(5))?.cascade_filters).toEqual([FIELD_RULE])
  })

  it('an empty own list = no cascade on that form', async () => {
    expect((await depOn(22))?.cascade_filters).toEqual([])
  })
})
