import { describe, expect, it } from 'vitest'
import { hashRow, type SnapshotRow } from '../../../services/config-inventory.js'
import { planTable } from '../../../services/config-restore.js'
import { undoRowsOf, undoTarget } from '../../../services/hub-link/config-promote.js'
import {
  COLUMN_RULES,
  exportFormConditions,
  exportTable
} from '../../../services/hub-link/config-promote-export.js'
import { pipelineFlags } from '../../../services/hub-link/config-promote-flags.js'
import {
  actionIdentity,
  restoreOwnPaths,
  stripFormJson
} from '../../../services/hub-link/config-promote-form-secrets.js'
import {
  jsonPathDiff,
  relationsOf,
  type WalkCtx,
  walkConfigJson,
  walkFieldMap
} from '../../../services/hub-link/config-promote-json.js'
import {
  applyConfigJsonKeeps,
  applyFormKeeps,
  type Prepared
} from '../../../services/hub-link/config-promote-keeps.js'
import {
  DUPLICATE,
  mapToTarget,
  ownerFilterKey,
  referencedIds,
  SOURCE_DUPLICATE,
  SPEC_BY_TABLE
} from '../../../services/hub-link/config-promote-map.js'
import { rowTitle, showField } from '../../../services/hub-link/config-promote-show.js'

// Hub config promotion — forms (layouts) and pipelines (hubx cfg), pure: the reference walker,
// natural keys and the remap, refusals, what the target keeps, the readable plan, likely renames
// and what an undo puts back.

const row = (data: Record<string, unknown>): SnapshotRow => ({ hash: hashRow(data), data })
const rows = (...list: Array<Record<string, unknown>>) =>
  Object.fromEntries(list.map((d) => [String(d.id), row(d)]))
const j = (v: unknown) => JSON.stringify(v)
const P = (v: unknown) => JSON.parse(String(v))
const RUN = 'run-key-forms-pure-0001'
const R1 = '11111111-1111-4111-8111-111111111111'
const R1T = '22222222-2222-4222-8222-222222222222'
const U1 = '33333333-3333-4333-8333-333333333333'
const U1T = '44444444-4444-4444-8444-444444444444'

const rel = relationsOf([
  {
    many_collection: 'projects',
    many_field: 'zone',
    one_collection: 'zones',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'zones',
    many_field: 'region',
    one_collection: 'regions',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'projects',
    many_field: 'reviewer',
    one_collection: 'nivaro_users',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'projects',
    many_field: 'layout',
    one_collection: 'nivaro_collection_layouts',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'projects',
    many_field: 'webhook',
    one_collection: 'nivaro_webhooks',
    one_field: null,
    junction_field: null
  },
  {
    many_collection: 'orders',
    many_field: 'zone',
    one_collection: 'regions',
    one_field: null,
    junction_field: null
  },
  // M2M alias projects.tags through projects_tags.tags_id → tags
  {
    many_collection: 'projects_tags',
    many_field: 'projects_id',
    one_collection: 'projects',
    one_field: 'tags',
    junction_field: 'tags_id'
  },
  {
    many_collection: 'projects_tags',
    many_field: 'tags_id',
    one_collection: 'tags',
    one_field: null,
    junction_field: 'projects_id'
  }
])

function collect(v: unknown, collections: string[], key: string | null = null) {
  const seen: Array<[string, string, string]> = []
  const refused: string[] = []
  const ctx: WalkCtx = {
    rel,
    collections,
    ref: (kind, id, path) => {
      seen.push([kind, id, path])
      return { ok: true, value: /^\d+$/.test(id) ? String(Number(id) + 100) : `${id}*` }
    },
    refuse: (path, reason) => refused.push(`${path}: ${reason}`)
  }
  const out = walkConfigJson(v, ctx, '', key)
  return { seen, refused, out }
}

describe('relations', () => {
  it('walks M2O chains and M2M aliases to the collection the last segment names', () => {
    expect(rel.related('projects', 'zone')).toBe('zones')
    expect(rel.related('projects', 'zone.region')).toBe('regions')
    expect(rel.related('projects', 'tags')).toBe('tags')
    expect(rel.related('projects', 'zone.name')).toBeNull()
    expect(rel.related('projects', 'name')).toBeNull()
    expect(rel.isCollection('projects')).toBe(true)
  })
})

describe('the reference walker', () => {
  it('maps role lists, a form’s phone version and a person, keeping number / string shapes', () => {
    const r = collect({ role_ids: [R1], phone_of: 12, summary_for: [3, '4'], run_as: U1 }, [
      'projects'
    ])
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual([
      `role:${R1}`,
      'layout:12',
      'layout:3',
      'layout:4',
      `user:${U1}`
    ])
    expect(r.out).toEqual({
      role_ids: [`${R1}*`],
      phone_of: 112,
      summary_for: [103, '104'],
      run_as: `${U1}*`
    })
    expect(r.refused).toEqual([])
  })

  it('a rule on a relation field names a record (by collection), a person, or refuses a system row', () => {
    const r = collect(
      [
        { field: 'zone', op: 'eq', value: 9 },
        { field: 'zone.region', op: 'in', value: [1, '2'] },
        { field: 'reviewer', op: 'eq', value: U1 },
        { field: 'tags', op: 'eq', value: '5,6' },
        { field: 'webhook', op: 'eq', value: 3 },
        { field: 'amount', op: 'gt', value: 5000 },
        { field: 'zone', op: 'eq', value: '{{ $CURRENT_USER.zone }}' }
      ],
      ['projects']
    )
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual([
      'record:zones:9',
      'record:regions:1',
      'record:regions:2',
      `user:${U1}`,
      'record:tags:5',
      'record:tags:6'
    ])
    expect(r.refused).toEqual([
      '[4].value: names a nivaro_webhooks row by id, which the Hub cannot match'
    ])
  })

  it('an owner-group filter maps only its id_value (value is the shown label)', () => {
    const r = collect([{ field: 'zone', op: 'eq', value: '9', id_value: 9 }], ['projects'])
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual(['record:zones:9'])
    expect((r.out as Array<Record<string, unknown>>)[0].value).toBe('9')
  })

  it('a field that points at different collections in the bound collections refuses', () => {
    const r = collect([{ field: 'zone', op: 'eq', value: 9 }], ['projects', 'orders'])
    expect(r.refused[0]).toMatch(/different collections/)
  })

  it('open_when’s per-collection form reads each list in its own collection', () => {
    const r = collect({ orders: [{ field: 'zone', op: 'eq', value: 2 }] }, ['projects'])
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual(['record:regions:2'])
  })

  it('fails closed: an unknown uuid and an integer under an id-like key refuse; a node’s own id carries', () => {
    const r = collect(
      { id: R1, rules: [{ key: 'k', id: 'abc' }], target: R1, settings: { team_id: 4, width: 4 } },
      ['projects']
    )
    expect(r.refused).toEqual([
      expect.stringMatching(/^target: holds an id \(11111111…\)/),
      expect.stringMatching(/^settings\.team_id: holds a literal id \(4\)/)
    ])
  })

  it('the id of an object under a reference key is that reference (never a node id)', () => {
    const r = collect({ roles: [{ id: R1, name: 'Editor' }] }, [])
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual([`role:${R1}`])
    expect(r.out).toEqual({ roles: [{ id: `${R1}*`, name: 'Editor' }] })
  })

  it('a payload template key is checked, never rewritten; templates and words are left alone', () => {
    const r = collect(
      [{ type: 'erp_submit', payload_template_key: 'order_v2', external_api: 7 }],
      []
    )
    expect(r.seen.map(([k, id]) => `${k}:${id}`)).toEqual([
      'payload_template:order_v2',
      'external_api:7'
    ])
    expect((r.out as Array<Record<string, unknown>>)[0].payload_template_key).toBe('order_v2')
  })

  it('default values map per field through the field’s relation', () => {
    const seen: string[] = []
    const out = walkFieldMap(
      { zone: 4, name: 'New', reviewer: U1 },
      {
        rel,
        collections: ['projects'],
        ref: (kind, id) => {
          seen.push(`${kind}:${id}`)
          return { ok: true, value: kind === 'user' ? U1T : '14' }
        },
        refuse: () => {}
      },
      ''
    )
    expect(seen).toEqual(['record:zones:4', `user:${U1}`])
    expect(out).toEqual({ zone: 14, name: 'New', reviewer: U1T })
  })
})

describe('every carried column is mapped', () => {
  it('a JSON (rules) column is walked, and a reference column is remapped', () => {
    const gaps: string[] = []
    for (const [table, cols] of Object.entries(COLUMN_RULES)) {
      const spec = SPEC_BY_TABLE.get(table)
      if (!spec) continue
      for (const [c, rule] of Object.entries(cols)) {
        if ((rule === 'rules' || rule === 'form_conditions') && !spec.configJson?.[c])
          gaps.push(`${table}.${c} not walked`)
        if (rule === 'ref' && c !== 'id' && !spec.refs[c]) gaps.push(`${table}.${c} not remapped`)
      }
      for (const c of Object.keys(spec.configJson ?? {}))
        if (!['rules', 'form_conditions'].includes(String(cols[c])))
          gaps.push(`${table}.${c} no rule`)
    }
    expect(gaps).toEqual([])
  })
})

describe('export filter and what the target keeps', () => {
  it('a form’s test records, A/B test and freeze never leave; audit columns neither', () => {
    expect(
      P(exportFormConditions(j({ role_ids: [R1], testing: { records: [] }, ab: {}, freeze: {} })))
    ).toEqual({
      role_ids: [R1]
    })
    expect(exportFormConditions(j({ testing: {} }))).toBeNull()
    const e = exportTable('nivaro_collection_layouts', {
      1: row({ id: 1, name: 'Main', created_at: '2026-01-01', conditions: j({ testing: 1 }) })
    })
    expect(e.rows['1'].data).toEqual({ id: 1, name: 'Main', conditions: null })
    const s = exportTable('nivaro_layout_section_links', {
      1: row({ id: 1, layout_id: 2, synced_at: 'x', confirmed_at: 'y', created_by: U1 })
    })
    expect(s.rows['1'].data).toEqual({ id: 1, layout_id: 2 })
  })

  it('a matched form gets the target’s own test records back; a new form has none', () => {
    const p: Prepared = {
      tables: {
        nivaro_collection_layouts: rows(
          { id: 10, conditions: j({ role_ids: [R1T] }) },
          { id: 11, conditions: null }
        )
      },
      refused: [],
      kept: [],
      held: [],
      switched_off: [],
      needs_setup: []
    }
    applyFormKeeps(p, {
      nivaro_collection_layouts: rows({
        id: 10,
        conditions: j({ role_ids: [], testing: { records: [1] }, freeze: { until: 'x' } })
      })
    })
    expect(P(p.tables.nivaro_collection_layouts['10'].data.conditions)).toEqual({
      role_ids: [R1T],
      testing: { records: [1] },
      freeze: { until: 'x' }
    })
    expect(p.tables.nivaro_collection_layouts['11'].data.conditions).toBeNull()
  })
})

describe('addresses and secrets in form / pipeline JSON (parity with flow steps)', () => {
  const prep = (tables: Prepared['tables']): Prepared => ({
    tables,
    refused: [],
    kept: [],
    held: [],
    switched_off: [],
    needs_setup: []
  })

  it('the export filter takes them off at any depth and reports the paths; a bare key stays', () => {
    const e = exportTable('nivaro_field_groups', {
      1: row({
        id: 1,
        swap_config: j({ key: 'main', source: { url: 'https://x.example', api_key: 'K1' } }),
        visible_when: j([{ field: 'note', value: 'Bearer abcdefgh12345678' }])
      })
    })
    expect(P(e.rows['1'].data.swap_config)).toEqual({ key: 'main', source: {} })
    expect(P(e.rows['1'].data.visible_when)).toEqual([{ field: 'note' }])
    expect(e.stripped['1'].sort()).toEqual([
      'swap_config.source.api_key',
      'swap_config.source.url',
      'visible_when.0.value'
    ])
  })

  it('ordinary field names are not addresses: only containers, exact secret keys and value shapes', () => {
    const found: string[] = []
    const out = P(
      stripFormJson(
        j([
          {
            type: 'erp_submit',
            on_success: { set: { order_url: '{{ response.url }}', auth_status: 'ok' } },
            context: {
              lines: { collection: 'lines', filter: { session_type: 'a', token_count: 3 } }
            },
            endpoint_path: '/orders?api_key=LEAK123',
            token: '{{ secrets.partner }}'
          }
        ]),
        found
      )
    )
    expect(out[0].on_success).toEqual({
      set: { order_url: '{{ response.url }}', auth_status: 'ok' }
    })
    expect(out[0].context.lines.filter).toEqual({ session_type: 'a', token_count: 3 })
    expect(out[0].token).toBe('{{ secrets.partner }}')
    expect(found).toEqual(['0.endpoint_path'])
  })

  it('what the target has none of its own for arrives empty and named; a move’s action switches off', () => {
    const p = prep({
      nivaro_field_groups: rows({ id: 5, swap_config: j({ key: 'main', source: {} }) }),
      nivaro_workflow_transitions: rows({
        id: 'm',
        actions: j([{ type: 'erp_submit', endpoint_path: '/x' }])
      })
    })
    applyConfigJsonKeeps(
      p,
      {},
      {
        nivaro_field_groups: { 5: ['swap_config.source.url'] },
        nivaro_workflow_transitions: { m: ['actions.0.webhook_url'] }
      },
      (t) => t
    )
    expect(P(p.tables.nivaro_field_groups['5'].data.swap_config)).toEqual({
      key: 'main',
      source: {}
    })
    expect(P(p.tables.nivaro_workflow_transitions.m.data.actions)[0].disabled).toBe(true)
    expect(p.needs_setup.map((n) => n.reason)).toEqual([
      expect.stringMatching(/^swap_config › source\.url held an address or a secret/),
      expect.stringMatching(/^Action 1 \(erp_submit\) needs this environment's own webhook_url/)
    ])
  })

  it('a matched action gets the target’s own values back — only at the paths the source took off', () => {
    const p = prep({
      nivaro_workflow_transitions: rows({
        id: 'm',
        actions: j([{ type: 'erp_submit', endpoint_path: '/orders', note: 'new' }])
      })
    })
    const r = applyConfigJsonKeeps(
      p,
      {
        nivaro_workflow_transitions: rows({
          id: 'm',
          actions: j([
            {
              type: 'erp_submit',
              endpoint_path: '/orders',
              webhook_url: 'https://mine',
              token: 'T',
              headers: { 'X-Only-Here': 'h' }
            }
          ])
        })
      },
      { nivaro_workflow_transitions: { m: ['actions.0.webhook_url', 'actions.0.token'] } },
      () => 'Move'
    )
    // The target's own `headers` is not copied: the source took nothing off there.
    expect(P(p.tables.nivaro_workflow_transitions.m.data.actions)).toEqual([
      {
        type: 'erp_submit',
        endpoint_path: '/orders',
        note: 'new',
        webhook_url: 'https://mine',
        token: 'T'
      }
    ])
    expect(r.stripped).toEqual([
      { key: 'm', label: 'Move', paths: ['actions.0.webhook_url', 'actions.0.token'] }
    ])
    expect(p.needs_setup).toEqual([])
  })

  // The reviewer's case: partner B's action inserted at the top of a move that calls partner A.
  const A = { type: 'erp_submit', external_api: 7, endpoint_path: '/a/orders' }
  const B = { type: 'erp_submit', external_api: 9, endpoint_path: '/b/push' }
  const targetMove = rows({
    id: 'm',
    actions: j([{ ...A, token: 'A-TOKEN', headers: { 'X-Key': 'a-secret' } }])
  })
  const keep = (actions: unknown[], paths: string[]) => {
    const p = prep({ nivaro_workflow_transitions: rows({ id: 'm', actions: j(actions) }) })
    applyConfigJsonKeeps(
      p,
      { nivaro_workflow_transitions: targetMove },
      { nivaro_workflow_transitions: { m: paths } },
      () => 'Move'
    )
    return { p, actions: P(p.tables.nivaro_workflow_transitions.m.data.actions) }
  }

  it('an action inserted at the top never borrows partner A’s token or headers', () => {
    const { p, actions } = keep(
      [B, A],
      ['actions.0.token', 'actions.0.headers', 'actions.1.token', 'actions.1.headers']
    )
    expect(actions[0]).toEqual({ ...B, disabled: true })
    expect(JSON.stringify(actions[0])).not.toContain('A-TOKEN')
    expect(JSON.stringify(actions[0])).not.toContain('a-secret')
    expect(actions[1]).toEqual({ ...A, token: 'A-TOKEN', headers: { 'X-Key': 'a-secret' } })
    expect(p.needs_setup).toHaveLength(1)
    expect(p.needs_setup[0].reason).toMatch(/^Action 1 \(erp_submit\)/)
  })

  it('reordered and removed actions match by identity; two of one identity match nothing', () => {
    expect(keep([B, A].reverse(), ['actions.0.token', 'actions.1.token']).actions).toEqual([
      { ...A, token: 'A-TOKEN' },
      { ...B, disabled: true }
    ])
    // A removed on the source: B alone never takes A's values.
    expect(keep([B], ['actions.0.token']).actions).toEqual([{ ...B, disabled: true }])
    // Two A's on the source: neither can be told to be the target's A.
    expect(keep([A, A], ['actions.0.token', 'actions.1.token']).actions).toEqual([
      { ...A, disabled: true },
      { ...A, disabled: true }
    ])
  })

  it('restoreOwnPaths matches list elements by identity, never by position', () => {
    const r = restoreOwnPaths(
      'swap_config',
      [{ key: 'b' }, { key: 'a' }],
      [{ key: 'a', url: 'https://a' }],
      ['0.url', '1.url']
    )
    expect(r.value).toEqual([{ key: 'b' }, { key: 'a', url: 'https://a' }])
    expect(r.missing).toEqual(['0.url'])
    expect(actionIdentity({ type: 'x', uid: 'u1', endpoint_path: '/p' })).toBe('uid:u1|x||/p||')
  })
})

// A source pipeline and form, and a target that has some of it under its own ids.
const SRC = {
  nivaro_workflow_templates: rows({ id: 'T1', name: 'Approval' }),
  nivaro_workflow_states: rows(
    { id: 'S1', template: 'T1', key: 'draft', label: 'Draft' },
    { id: 'S2', template: 'T1', key: 'review', label: 'Review' }
  ),
  nivaro_workflow_transitions: rows({
    id: 'X1',
    template: 'T1',
    from_state: 'S1',
    to_state: 'S2',
    label: 'Submit',
    required_roles: j([R1])
  }),
  nivaro_workflow_bindings: rows({
    id: 1,
    template: 'T1',
    collection: 'projects',
    auto_start_state: 'S1'
  }),
  nivaro_pipeline_owner_dimensions: rows({ id: 1, binding: 1, field: 'zone', label: 'Zone' }),
  nivaro_pipeline_owner_groups: rows({
    id: 'G1',
    template: 'T1',
    state: 'S2',
    filters: j([{ field: 'zone', op: 'eq', value: 'FRE', id_value: 9 }])
  })
}
const TGT = {
  nivaro_workflow_templates: rows({ id: 'Tt', name: 'approval' }),
  nivaro_workflow_states: rows({ id: 'St1', template: 'Tt', key: 'Draft', label: 'Old' }),
  nivaro_workflow_transitions: {},
  nivaro_workflow_bindings: rows({ id: 7, template: 'Tt', collection: 'projects' }),
  nivaro_pipeline_owner_dimensions: {},
  nivaro_pipeline_owner_groups: {}
}
const DICTS = {
  sourceDict: { role: { [R1]: 'Editor' }, record: { 'zones:9': 'zones:FRE' } },
  targetDict: { role: { editor: R1T }, record: { 'zones:9': '19' } }
}

describe('pipelines: natural keys and the remap', () => {
  it('matches by name and step key, gives new rows new ids, and rewrites every reference', () => {
    const m = mapToTarget({ source: SRC, target: TGT, ...DICTS, runKey: RUN, relations: rel })
    expect(m.refusals).toEqual([])
    expect(Object.keys(m.tables.nivaro_workflow_templates)).toEqual(['Tt'])
    expect(m.ids.nivaro_workflow_states.get('S1')).toBe('St1')
    const review = m.ids.nivaro_workflow_states.get('S2') as string
    expect(review).not.toBe('S2')
    expect(m.inserted.nivaro_workflow_states.has(review)).toBe(true)
    const [tid, move] = Object.entries(m.tables.nivaro_workflow_transitions)[0]
    expect(tid).not.toBe('X1')
    expect(move.data).toMatchObject({ template: 'Tt', from_state: 'St1', to_state: review })
    expect(P(move.data.required_roles)).toEqual([R1T])
    expect(m.tables.nivaro_workflow_bindings['7'].data).toMatchObject({
      template: 'Tt',
      auto_start_state: 'St1'
    })
    expect(m.tables.nivaro_pipeline_owner_dimensions['1'].data.binding).toBe(7)
    const group = Object.values(m.tables.nivaro_pipeline_owner_groups)[0]
    expect(group.data.state).toBe(review)
    expect(P(group.data.filters)[0]).toEqual({
      field: 'zone',
      op: 'eq',
      value: 'FRE',
      id_value: 19
    })
    expect(m.names[`wf_template:Tt`]).toBe('Approval')
  })

  it('the source names the records, roles and people its pipelines reference', () => {
    const ids = referencedIds(
      {
        ...SRC,
        nivaro_workflow_transitions: rows({
          ...SRC.nivaro_workflow_transitions.X1.data,
          open_when: j([{ field: 'reviewer', op: 'eq', value: U1 }])
        })
      },
      rel
    )
    expect([...(ids.get('record') ?? [])]).toEqual(['zones:9'])
    expect([...(ids.get('role') ?? [])]).toEqual([R1])
    expect([...(ids.get('user') ?? [])]).toEqual([U1])
    // Steps and pipelines in the promotion are matched there, never named in the dictionary.
    expect(ids.get('wf_state')).toBeUndefined()
  })

  it('REF_UNMAPPED for a missing role, a missing record and a duplicate one; ROW_UNMATCHED for two moves of one name', () => {
    const m = mapToTarget({
      source: {
        ...SRC,
        nivaro_workflow_transitions: rows(SRC.nivaro_workflow_transitions.X1.data, {
          ...SRC.nivaro_workflow_transitions.X1.data,
          id: 'X2'
        })
      },
      target: TGT,
      sourceDict: DICTS.sourceDict,
      targetDict: { role: {}, record: { 'zones:9': DUPLICATE } },
      runKey: RUN,
      relations: rel
    })
    const lines = m.refusals.map((r) => `${r.code} ${r.table} ${r.reason}`)
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^ROW_UNMATCHED nivaro_workflow_transitions More than one source row is called submit/
      )
    )
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^REF_UNMAPPED nivaro_pipeline_owner_groups filters › \[0\]\.id_value points at “FRE” in “zones”, and the target has more than one record of that name/
      )
    )
  })

  it('an owner group is matched by its filter set; the catch-all has a key of its own', () => {
    expect(
      ownerFilterKey(
        j([
          { field: 'B', value: 'x' },
          { field: 'a', op: 'eq', value: 'Y' }
        ])
      )
    ).toBe('a|eq|y;b|eq|x')
    expect(ownerFilterKey(null)).toBe('everyone-else')
  })
})

describe('forms: natural keys and the remap', () => {
  const src = {
    nivaro_layout_templates: rows({ id: 1, kind: 'section', name: 'Address' }),
    nivaro_collection_layouts: rows(
      {
        id: 1,
        collection: 'projects',
        name: 'Main',
        conditions: j({ phone_of: 2 }),
        workflow_template_id: 'T1',
        pdf_template_id: 7
      },
      { id: 2, collection: 'projects', name: 'Phone' }
    ),
    nivaro_field_groups: rows(
      { id: 1, collection: 'projects', key: 'top', layout_id: null },
      { id: 2, collection: 'projects', key: 'details', layout_id: 1, container_id: 1 }
    ),
    nivaro_layout_field_assignments: rows({ id: 1, layout_id: 1, field: 'chart', widget_id: 3 }),
    nivaro_layout_section_links: rows({ id: 1, layout_id: 1, template_id: 1, group_key: 'details' })
  }
  const tgt = {
    nivaro_layout_templates: {},
    nivaro_collection_layouts: rows({ id: 40, collection: 'Projects', name: 'main' }),
    nivaro_field_groups: rows({ id: 5, collection: 'projects', key: 'top', layout_id: null }),
    nivaro_layout_field_assignments: {},
    nivaro_layout_section_links: {}
  }

  it('maps forms, sections, fields, links; a pipeline / PDF template / widget outside the promotion by name', () => {
    const m = mapToTarget({
      source: src,
      target: tgt,
      sourceDict: {
        wf_template: { T1: 'Approval' },
        pdf_template: { '7': 'Sheet' },
        widget: { '3': 'Chart' }
      },
      targetDict: {
        wf_template: { approval: 'Tt' },
        pdf_template: { sheet: '70' },
        widget: { chart: '30' }
      },
      runKey: RUN,
      relations: rel
    })
    expect(m.refusals).toEqual([])
    const main = m.tables.nivaro_collection_layouts['40'].data
    expect(main).toMatchObject({ workflow_template_id: 'Tt', pdf_template_id: 70 })
    expect(P(main.conditions)).toEqual({ phone_of: 41 })
    expect(m.tables.nivaro_field_groups['5'].data.layout_id).toBeNull()
    expect(m.tables.nivaro_field_groups['6'].data).toMatchObject({ layout_id: 40, container_id: 5 })
    expect(m.tables.nivaro_layout_field_assignments['1'].data).toMatchObject({
      layout_id: 40,
      widget_id: 30
    })
    expect(m.tables.nivaro_layout_section_links['1'].data).toMatchObject({
      layout_id: 40,
      template_id: 1
    })
  })

  it('a widget the target does not have refuses, naming the form field', () => {
    const m = mapToTarget({
      source: src,
      target: tgt,
      sourceDict: {
        wf_template: { T1: 'Approval' },
        pdf_template: { '7': 'Sheet' },
        widget: { '3': 'Chart' }
      },
      targetDict: { wf_template: { approval: 'Tt' }, pdf_template: { sheet: '70' }, widget: {} },
      runKey: RUN,
      relations: rel
    })
    expect(m.refusals).toEqual([
      expect.objectContaining({
        code: 'REF_UNMAPPED',
        table: 'nivaro_layout_field_assignments',
        reason: 'widget_id points at the widget “Chart”, which the target does not have'
      })
    ])
  })
})

describe('the readable plan', () => {
  const ctx = {
    incoming: {
      nivaro_workflow_templates: rows({ id: 'Tt', name: 'Approval' }),
      nivaro_workflow_states: rows(
        { id: 'a', template: 'Tt', key: 'draft', label: 'Draft' },
        { id: 'b', template: 'Tt', key: 'review', label: 'Review' }
      ),
      nivaro_collection_layouts: rows({ id: 40, collection: 'projects', name: 'Main' })
    },
    live: {},
    names: { [`role:${R1T}`]: 'Editor' }
  }

  it('titles rows in words', () => {
    expect(
      rowTitle(
        'nivaro_workflow_transitions',
        { template: 'Tt', from_state: null, to_state: 'b', label: 'Reopen' },
        ctx
      )
    ).toBe('Approval: any step → Review (Reopen)')
    expect(
      rowTitle(
        'nivaro_pipeline_owner_groups',
        { state: 'b', filters: j([{ field: 'zone', value: 'FRE' }]) },
        ctx
      )
    ).toBe('Approval › Review › zone = FRE')
    expect(
      rowTitle('nivaro_layout_field_assignments', { layout_id: 40, field: 'budget' }, ctx)
    ).toBe('projects › Main › budget')
    expect(rowTitle('nivaro_roles', { name: 'x' }, ctx)).toBeNull()
  })

  it('a reference column shows names; a JSON column is listed path by path', () => {
    expect(showField('nivaro_workflow_transitions', 'to_state', 'a', 'b', ctx)).toEqual([
      { field: 'to_state', now: 'Approval › Draft', was: 'Approval › Review' }
    ])
    expect(
      showField(
        'nivaro_field_groups',
        'visible_when',
        j([{ field: 'zone', value: 4 }]),
        j([
          { field: 'zone', value: 14 },
          { field: 'kind', value: 'x' }
        ]),
        ctx
      )
    ).toEqual([
      { field: 'visible_when › [0].value', now: '4', was: '14' },
      { field: 'visible_when › [1]', now: null, was: '{"field":"kind","value":"x"}' }
    ])
    expect(showField('nivaro_field_groups', 'hidden_for_roles', j([]), j([R1T]), ctx)).toEqual([
      { field: 'hidden_for_roles › [0]', now: null, was: 'Editor' }
    ])
  })

  it('jsonPathDiff caps the list and counts the rest', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]))
    const d = jsonPathDiff({}, many, 5)
    expect(d?.changes).toHaveLength(5)
    expect(d?.more).toBe(15)
    expect(jsonPathDiff('a', 'b')).toBeNull()
  })
})

describe('likely renames', () => {
  it('a move with the same steps, a form with the same link name, an owner group with the same filter fields', () => {
    const mapped = {
      nivaro_workflow_transitions: rows({
        id: 'n1',
        template: 'T',
        from_state: 'a',
        to_state: 'b',
        label: 'Send'
      }),
      nivaro_collection_layouts: rows({ id: 2, collection: 'p', name: 'Main v2', slug: 'main' }),
      nivaro_pipeline_owner_groups: rows({
        id: 'g2',
        state: 'b',
        filters: j([{ field: 'zone', value: 'LAX' }])
      })
    }
    const live = {
      nivaro_workflow_transitions: rows({
        id: 'o1',
        template: 'T',
        from_state: 'a',
        to_state: 'b',
        label: 'Submit'
      }),
      nivaro_collection_layouts: rows({ id: 1, collection: 'p', name: 'Main', slug: 'main' }),
      nivaro_pipeline_owner_groups: rows({
        id: 'g1',
        state: 'b',
        name: 'West',
        filters: j([{ field: 'zone', value: 'FRE' }])
      })
    }
    const flags = pipelineFlags(mapped, live, {
      nivaro_workflow_transitions: new Set(['n1']),
      nivaro_collection_layouts: new Set(['2']),
      nivaro_pipeline_owner_groups: new Set(['g2'])
    })
    expect(flags.map((f) => `${f.table}:${f.key}`)).toEqual([
      'nivaro_workflow_transitions:n1',
      'nivaro_collection_layouts:2',
      'nivaro_pipeline_owner_groups:g2'
    ])
    expect(flags[0].reason).toMatch(/Same steps as the move “Submit”/)
    expect(flags[2].reason).toMatch(/people of the old group are not moved/)
  })
})

describe('undo of a form / pipeline write', () => {
  it('records the values before and puts back exactly those rows', () => {
    const live = {
      nivaro_workflow_states: rows({ id: 'St1', template: 'Tt', key: 'draft', label: 'Old' })
    }
    const incoming = {
      nivaro_workflow_states: rows(
        { id: 'St1', template: 'Tt', key: 'draft', label: 'Draft' },
        { id: 'St2', template: 'Tt', key: 'review', label: 'Review' }
      )
    }
    const cols = new Map(
      ['id', 'template', 'key', 'label'].map((c) => [
        c,
        { type: 'nvarchar', identity: false, writable: true }
      ])
    )
    const plan = planTable(
      'nivaro_workflow_states',
      incoming.nivaro_workflow_states,
      live.nivaro_workflow_states,
      cols,
      {
        deletes: false
      }
    )
    expect(plan.ops.map((o) => `${o.op}:${o.key}`)).toEqual(['insert:St2', 'update:St1'])
    const undo = undoRowsOf({ plans: [plan], before: live, after: incoming })
    expect(undo.find((u) => u.key === 'St1')?.before).toEqual(live.nivaro_workflow_states.St1.data)
    const back = undoTarget(undo)
    expect(back.keys.nivaro_workflow_states.sort()).toEqual(['St1', 'St2'])
    expect(back.tables.nivaro_workflow_states.St1.data.label).toBe('Old')
    expect(back.tables.nivaro_workflow_states.St2).toBeUndefined()
  })
})

describe('review fixes: query shapes, fail closed, same-label records, changed owner groups', () => {
  const relF = relationsOf(
    [
      {
        many_collection: 'workflows',
        many_field: 'zone',
        one_collection: 'zones',
        one_field: null,
        junction_field: null
      },
      {
        many_collection: 'materials_warehouses',
        many_field: 'zone',
        one_collection: 'warehouses',
        one_field: null,
        junction_field: null
      },
      {
        many_collection: 'lines',
        many_field: 'warehouse',
        one_collection: 'warehouses',
        one_field: null,
        junction_field: null
      }
    ],
    [
      { collection: 'workflows', field: 'zone' },
      { collection: 'workflows', field: 'amount' },
      { collection: 'lines', field: 'warehouse' },
      { collection: 'lines', field: 'qty' },
      { collection: 'materials_warehouses', field: 'zone' }
    ]
  )
  const walk = (v: unknown, collections: string[], key = 'actions') => {
    const seen: string[] = []
    const refused: string[] = []
    walkConfigJson(
      v,
      {
        rel: relF,
        collections,
        ref: (kind, id) => {
          seen.push(`${kind}:${id}`)
          return { ok: true, value: id }
        },
        refuse: (path, reason) => refused.push(`${path}: ${reason}`)
      },
      '',
      key
    )
    return { seen, refused }
  }

  it('a context query filter is read in the query’s own collection', () => {
    const r = walk(
      [
        {
          type: 'erp_submit',
          context: { lines: { collection: 'lines', filter: { warehouse: 12, qty: 3 } } }
        }
      ],
      ['workflows']
    )
    expect(r.seen).toEqual(['record:warehouses:12'])
    expect(r.refused).toEqual([])
  })

  it('a junction filter is read in its junction, never the bound collection', () => {
    const r = walk(
      [
        {
          context: {
            m: {
              collection: 'lines',
              junction_filter: {
                junction: 'materials_warehouses',
                fk_to_row: 'line',
                field: 'zone',
                value: 44
              }
            }
          }
        }
      ],
      ['workflows']
    )
    expect(r.seen).toEqual(['record:warehouses:44'])
  })

  it('a literal on a field the app does not know, or with no collection to read it in, refuses', () => {
    const r = walk(
      [
        { context: { x: { collection: 'lines', filter: { mystery: 5 } } } },
        { guard: [{ field: 'amount', op: 'gt', value: 5000 }] }
      ],
      ['workflows']
    )
    expect(r.refused).toEqual([
      expect.stringMatching(/filter\.mystery: compares mystery, which the Hub cannot find/)
    ])
    expect(walk([{ guard: [{ field: 'zone', value: 3 }] }], []).refused[0]).toMatch(
      /cannot tell which collection/
    )
  })

  it('a widget input fixed to a literal refuses', () => {
    const r = walk(
      { chart: { binding_type: 'static', binding_value: '42' } },
      ['workflows'],
      'input_bindings'
    )
    expect(r.refused[0]).toMatch(/^chart\.binding_value: is a widget input fixed to 42/)
  })

  it('two source records of one label never collapse: the source marker refuses', () => {
    const m = mapToTarget({
      source: SRC,
      target: TGT,
      sourceDict: DICTS.sourceDict,
      targetDict: { role: { editor: R1T }, record: { 'zones:9': SOURCE_DUPLICATE } },
      runKey: RUN,
      relations: rel
    })
    expect(m.refusals.map((r) => r.reason)).toContainEqual(
      expect.stringMatching(/the source has more than one record called that/)
    )
  })

  it('an owner group whose filter values changed is the same group (an update), not remove + add', () => {
    const m = mapToTarget({
      source: SRC,
      target: {
        ...TGT,
        nivaro_workflow_states: rows(
          { id: 'St1', template: 'Tt', key: 'Draft', label: 'Old' },
          { id: 'St2', template: 'Tt', key: 'review', label: 'Review' }
        ),
        nivaro_pipeline_owner_groups: rows({
          id: 'Gt',
          template: 'Tt',
          state: 'St2',
          filters: j([{ field: 'zone', op: 'eq', value: 'LAX', id_value: 3 }])
        })
      },
      ...DICTS,
      runKey: RUN,
      relations: rel
    })
    expect(m.refusals).toEqual([])
    expect(m.ids.nivaro_pipeline_owner_groups.get('G1')).toBe('Gt')
    expect(m.inserted.nivaro_pipeline_owner_groups.size).toBe(0)
  })
})

describe('re-review fixes (R1, R2, R4)', () => {
  const prep = (tables: Prepared['tables']): Prepared => ({
    tables,
    refused: [],
    kept: [],
    held: [],
    switched_off: [],
    needs_setup: []
  })

  it('R1: the same uid with another destination is a changed action — nothing put back, switched off', () => {
    const target = rows({
      id: 'm',
      actions: j([
        {
          uid: 'u1',
          type: 'erp_submit',
          external_api: 7,
          endpoint_path: '/a/orders',
          headers: { 'X-Key': 'a-secret' }
        }
      ])
    })
    const run = (incoming: Record<string, unknown>) => {
      const p = prep({ nivaro_workflow_transitions: rows({ id: 'm', actions: j([incoming]) }) })
      applyConfigJsonKeeps(
        p,
        { nivaro_workflow_transitions: target },
        { nivaro_workflow_transitions: { m: ['actions.0.headers'] } },
        () => 'Move'
      )
      return { p, action: P(p.tables.nivaro_workflow_transitions.m.data.actions)[0] }
    }
    const moved = run({ uid: 'u1', type: 'erp_submit', external_api: 9, endpoint_path: '/b/push' })
    expect(moved.action).toEqual({
      uid: 'u1',
      type: 'erp_submit',
      external_api: 9,
      endpoint_path: '/b/push',
      disabled: true
    })
    expect(JSON.stringify(moved.action)).not.toContain('a-secret')
    expect(moved.p.needs_setup).toHaveLength(1)
    const same = run({ uid: 'u1', type: 'erp_submit', external_api: 7, endpoint_path: '/a/orders' })
    expect(same.action.headers).toEqual({ 'X-Key': 'a-secret' })
    expect(same.action.disabled).toBeUndefined()
  })

  it('R2: a bare address in a list is never refilled by position — it stays missing and is named', () => {
    const r = restoreOwnPaths(
      'swap_config',
      { hooks: [null, null] },
      { hooks: ['https://a.example?token=1', 'https://b.example?token=2'] },
      ['hooks.0', 'hooks.1']
    )
    expect(r.value).toEqual({ hooks: [null, null] })
    expect(r.missing).toEqual(['hooks.0', 'hooks.1'])
    const p = prep({
      nivaro_field_groups: rows({ id: 5, swap_config: j({ hooks: [null, null] }) })
    })
    applyConfigJsonKeeps(
      p,
      {
        nivaro_field_groups: rows({
          id: 5,
          swap_config: j({ hooks: ['https://a.example?token=1', 'https://b.example?token=2'] })
        })
      },
      { nivaro_field_groups: { 5: ['swap_config.hooks.0', 'swap_config.hooks.1'] } },
      () => 'Section'
    )
    expect(P(p.tables.nivaro_field_groups['5'].data.swap_config)).toEqual({ hooks: [null, null] })
    expect(p.needs_setup[0].reason).toMatch(/^swap_config › hooks\.0, hooks\.1 held an address/)
  })

  it('R4: a field that is a relation on the source but plain here refuses, never carries the id', () => {
    const plain = relationsOf([], [{ collection: 'projects', field: 'zone' }])
    const refused: string[] = []
    walkConfigJson(
      [{ field: 'zone', op: 'eq', value: 9 }],
      {
        rel: plain,
        collections: ['projects'],
        ref: (_k, id) => ({ ok: true, value: id }),
        refuse: (path, reason) => refused.push(`${path}: ${reason}`),
        sourceRelation: (c, f) => c === 'projects' && f === 'zone'
      },
      '',
      'visible_when'
    )
    expect(refused).toEqual([
      expect.stringMatching(
        /^\[0\]\.value: compares zone, which is a relation on the source but not here/
      )
    ])
    // The source sends the relation fields it read (collect mode), the map checks them.
    const ids = referencedIds(
      {
        nivaro_collection_layouts: rows({
          id: 1,
          collection: 'projects',
          name: 'Main',
          record_conditions: j([{ field: 'zone', op: 'eq', value: 9 }])
        })
      },
      rel
    )
    expect([...(ids.get('relfield') ?? [])]).toEqual(['projects.zone'])
    const m = mapToTarget({
      source: {
        nivaro_collection_layouts: rows({
          id: 1,
          collection: 'projects',
          name: 'Main',
          record_conditions: j([{ field: 'zone', op: 'eq', value: 9 }])
        })
      },
      target: { nivaro_collection_layouts: {} },
      sourceDict: {
        record: { 'zones:9': 'zones:FRE' },
        relfield: { 'projects.zone': 'projects.zone' }
      },
      targetDict: {},
      runKey: RUN,
      relations: plain
    })
    expect(m.refusals.map((x) => x.reason)).toEqual([
      expect.stringMatching(
        /^record_conditions › \[0\]\.value compares zone, which is a relation on the source but not here/
      )
    ])
  })
})
