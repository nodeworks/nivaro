import { db } from '../db/index.js'
import { selectInChunks } from './db-batch.js'
import { snapshotOwnerMatrixVersion } from './owner-matrix-versions.js'
import { bustOwnerGroupCache } from './pipeline-engine.js'

// ─── Owner seats: one person's places in the owner matrix ────────────────────
//
// People → a person → Responsibilities → "Replace owner" (admins). A seat is one
// nivaro_pipeline_owner_group_users row: the person owns one pipeline step for the
// records its group's filters match (Region / Zone / Project Type / Project…). Admins
// list every seat with the filter values spelled out and hand chosen seats to one or
// more successors in one pass — before the person is suspended, when they leave or
// change roles. The writes are plain owner-matrix membership writes: the owner seam
// (db/owner-signal.ts) hears them like any matrix edit, and every touched template's
// matrix is snapshotted first (owner-matrix-versions) so a wrong bulk replace can be
// restored from the pipeline editor.

export interface OwnerSeatRow {
  /** The membership row (nivaro_pipeline_owner_group_users.id) — what a replace targets. */
  id: number
  group_id: string
  pipeline_id: string | null
  pipeline: string
  state_id: string | null
  state: string
  state_sort: number
  /** Column label → the group's value for it ('' when the group does not narrow it). */
  values: Record<string, string>
  is_default: boolean
  /** Other working people on the same group. */
  others: string[]
  teams: number
}

export interface OwnerSeats {
  /** Dimension column labels in matrix order (Region, Zone, Project Type, …). */
  columns: string[]
  rows: OwnerSeatRow[]
}

const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())

type Condition = { field?: string; op?: string; value?: unknown }

/** 'project.project_type.name' reads as Project Type: the hop before the leaf names the thing. */
export function fieldLabel(path: string): string {
  const parts = path.split('.')
  return titleCase(parts.length > 1 ? parts[parts.length - 2] : parts[0])
}

const OP_WORD: Record<string, string> = {
  neq: 'not',
  nin: 'not',
  contains: 'contains',
  starts_with: 'starts with',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  null: 'empty',
  nnull: 'not empty'
}

const valueText = (v: unknown): string =>
  Array.isArray(v)
    ? v.map(valueText).join(', ')
    : v && typeof v === 'object'
      ? JSON.stringify(v)
      : String(v ?? '')

/**
 * A group's stored filters as column → text. Two stored shapes: a list of
 * {field, op, value} conditions, or a plain {field: value} map. `labelOf` maps a
 * field path to its dimension label (the binding's own label wins over the path).
 */
export function seatValues(
  raw: unknown,
  labelOf: (field: string) => string
): Record<string, string> {
  let f: unknown = raw
  if (typeof raw === 'string') {
    try {
      f = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  if (!f || typeof f !== 'object') return {}
  const out: Record<string, string> = {}
  const put = (field: string, text: string) => {
    if (!text) return
    const label = labelOf(field)
    out[label] = out[label] ? `${out[label]}; ${text}` : text
  }
  if (Array.isArray(f)) {
    for (const c of f as Condition[]) {
      if (!c?.field) continue
      const op = c.op && c.op !== 'eq' && c.op !== 'in' ? (OP_WORD[c.op] ?? c.op) : ''
      const v = c.op === 'null' || c.op === 'nnull' ? '' : valueText(c.value)
      put(String(c.field), [op, v].filter(Boolean).join(' '))
    }
  } else {
    for (const [k, v] of Object.entries(f as Record<string, unknown>)) {
      if (v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue
      put(k, valueText(v))
    }
  }
  return out
}

/** Column order: the matrix dimensions by sort, each label once, then any label a filter adds. */
export function seatColumns(
  dims: Array<{ label: string | null; field: string; sort: number | null }>,
  rows: Array<{ values: Record<string, string> }>
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (l: string) => {
    if (seen.has(l)) return
    seen.add(l)
    out.push(l)
  }
  for (const d of [...dims].sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)))
    add(d.label?.trim() || fieldLabel(d.field))
  const extra = new Set<string>()
  for (const r of rows) for (const k of Object.keys(r.values)) if (!seen.has(k)) extra.add(k)
  for (const k of [...extra].sort()) add(k)
  // A dimension no seat of this person narrows is noise in their table.
  return out.filter((l) => rows.some((r) => r.values[l]))
}

const upper = (s: unknown) => String(s ?? '').toUpperCase()

const personName = (r: {
  first_name?: string | null
  last_name?: string | null
  email?: string | null
}) =>
  /^Redacted_/i.test(String(r.email ?? ''))
    ? 'Former user'
    : [r.first_name, r.last_name].filter(Boolean).join(' ') || String(r.email ?? '')

/** Every owner seat a person holds, with its filter values as columns. */
export async function listOwnerSeats(userId: string): Promise<OwnerSeats> {
  const raw = (await db('nivaro_pipeline_owner_group_users as m')
    .join('nivaro_pipeline_owner_groups as g', 'g.id', 'm.group')
    .leftJoin('nivaro_workflow_templates as t', 't.id', 'g.template')
    .leftJoin('nivaro_workflow_states as s', 's.id', 'g.state')
    .where('m.user', userId)
    .select(
      'm.id',
      'g.id as group_id',
      'g.template as pipeline_id',
      't.name as pipeline',
      'g.state as state_id',
      's.label as state',
      's.sort as state_sort',
      'g.filters',
      'g.is_default'
    )) as Array<Record<string, any>>
  if (raw.length === 0) return { columns: [], rows: [] }

  const templateIds = [...new Set(raw.map((r) => r.pipeline_id).filter(Boolean))] as string[]
  const dims = templateIds.length
    ? ((await db('nivaro_pipeline_owner_dimensions as d')
        .join('nivaro_workflow_bindings as b', 'b.id', 'd.binding')
        .whereIn('b.template', templateIds)
        .select('d.field', 'd.label', 'd.sort')) as Array<{
        field: string
        label: string | null
        sort: number | null
      }>)
    : []
  const labelByField = new Map<string, string>()
  for (const d of dims) if (d.label?.trim()) labelByField.set(d.field, d.label.trim())
  const labelOf = (field: string) => labelByField.get(field) ?? fieldLabel(field)

  const groupIds = [...new Set(raw.map((r) => String(r.group_id)))]
  const peers = (await selectInChunks(groupIds, 1000, (chunk) =>
    db('nivaro_pipeline_owner_group_users as m')
      .join('nivaro_users as w', 'w.id', 'm.user')
      .whereIn('m.group', chunk)
      .whereNot('m.user', userId)
      .where('w.status', 'active')
      .where((q) => q.where('w.is_redacted', false).orWhereNull('w.is_redacted'))
      .select('m.group as g', 'w.first_name', 'w.last_name', 'w.email')
  )) as Array<{ g: string; first_name: string | null; last_name: string | null; email: string }>
  const othersOf = new Map<string, string[]>()
  for (const p of peers) {
    const k = upper(p.g)
    othersOf.set(k, [...(othersOf.get(k) ?? []), personName(p)])
  }
  const teamRows = (await selectInChunks(groupIds, 1000, (chunk) =>
    db('nivaro_pipeline_owner_group_teams')
      .whereIn('group', chunk)
      .groupBy('group')
      .select('group as g', db.raw('COUNT(*) as n'))
  )) as Array<{ g: string; n: number | string }>
  const teamsOf = new Map(teamRows.map((t) => [upper(t.g), Number(t.n)]))

  const rows: OwnerSeatRow[] = raw.map((r) => ({
    id: Number(r.id),
    group_id: String(r.group_id),
    pipeline_id: r.pipeline_id ? String(r.pipeline_id) : null,
    pipeline: String(r.pipeline ?? 'Pipeline'),
    state_id: r.state_id ? String(r.state_id) : null,
    state: String(r.state ?? 'Step'),
    state_sort: Number(r.state_sort) || 0,
    values: r.is_default ? {} : seatValues(r.filters, labelOf),
    is_default: !!r.is_default && r.is_default !== '0',
    others: (othersOf.get(upper(r.group_id)) ?? []).sort(),
    teams: teamsOf.get(upper(r.group_id)) ?? 0
  }))
  const columns = seatColumns(dims, rows)
  rows.sort(
    (a, b) =>
      a.pipeline.localeCompare(b.pipeline) ||
      a.state_sort - b.state_sort ||
      columns.reduce((c, l) => c || (a.values[l] ?? '').localeCompare(b.values[l] ?? ''), 0)
  )
  return { columns, rows }
}

export interface ReplacePlan {
  /** Membership rows to add: (group, successor) pairs not already held. */
  add: Array<{ group: string; user: string }>
  /** Pairs a successor already holds (nothing to add). */
  already: number
  /** The person's membership row ids to delete (empty when keeping them on). */
  remove: number[]
}

/** What a replace writes, from the person's chosen seats and the successors' current seats. */
export function planReplace(
  seats: Array<{ id: number; group: string }>,
  held: Array<{ group: string; user: string }>,
  to: string[],
  keep: boolean
): ReplacePlan {
  const have = new Set(held.map((h) => `${upper(h.group)}|${upper(h.user)}`))
  const add: ReplacePlan['add'] = []
  let already = 0
  const groups = new Map<string, string>()
  for (const s of seats) groups.set(upper(s.group), s.group)
  for (const [key, group] of groups) {
    for (const u of to) {
      const k = `${key}|${upper(u)}`
      if (have.has(k)) {
        already++
        continue
      }
      have.add(k)
      add.push({ group, user: u })
    }
  }
  return { add, already, remove: keep ? [] : seats.map((s) => s.id) }
}

export interface ReplaceResult {
  seats: number
  added: number
  already: number
  removed: number
  pipelines: number
}

/**
 * Hand a person's chosen seats (membership ids, or every seat) to one or more successors.
 * One transaction: successors are added where they do not already sit, then the person
 * comes off those seats unless `keep`. Each touched template's matrix is snapshotted first.
 */
export async function replaceOwnerSeats(opts: {
  userId: string
  ids: number[] | 'all'
  to: string[]
  keep: boolean
  by: string | null
}): Promise<ReplaceResult> {
  const seats = (
    opts.ids === 'all'
      ? await db('nivaro_pipeline_owner_group_users as m')
          .join('nivaro_pipeline_owner_groups as g', 'g.id', 'm.group')
          .where('m.user', opts.userId)
          .select('m.id', 'm.group', 'g.template')
      : await selectInChunks(opts.ids, 1000, (chunk) =>
          db('nivaro_pipeline_owner_group_users as m')
            .join('nivaro_pipeline_owner_groups as g', 'g.id', 'm.group')
            .where('m.user', opts.userId)
            .whereIn('m.id', chunk)
            .select('m.id', 'm.group', 'g.template')
        )
  ) as Array<{ id: number; group: string; template: string | null }>
  if (seats.length === 0) return { seats: 0, added: 0, already: 0, removed: 0, pipelines: 0 }

  const groupIds = [...new Set(seats.map((s) => String(s.group)))]
  const held = (await selectInChunks(groupIds, 1000, (chunk) =>
    db('nivaro_pipeline_owner_group_users')
      .whereIn('group', chunk)
      .whereIn('user', opts.to)
      .select('group', 'user')
  )) as Array<{ group: string; user: string }>
  const plan = planReplace(
    seats.map((s) => ({ id: Number(s.id), group: String(s.group) })),
    held.map((h) => ({ group: String(h.group), user: String(h.user) })),
    opts.to,
    opts.keep
  )

  const templates = [...new Set(seats.map((s) => s.template).filter(Boolean))] as string[]
  // Before the write, like every owner-matrix edit (best-effort, never blocks the replace).
  for (const t of templates)
    await snapshotOwnerMatrixVersion(t, opts.by, 'Before Replace owner (People page)', {
      force: true
    })

  await db.transaction(async (trx) => {
    for (let i = 0; i < plan.add.length; i += 300)
      await trx('nivaro_pipeline_owner_group_users').insert(plan.add.slice(i, i + 300))
    for (let i = 0; i < plan.remove.length; i += 1000)
      await trx('nivaro_pipeline_owner_group_users')
        .where('user', opts.userId)
        .whereIn('id', plan.remove.slice(i, i + 1000))
        .delete()
  })
  bustOwnerGroupCache()
  return {
    seats: seats.length,
    added: plan.add.length,
    already: plan.already,
    removed: plan.remove.length,
    pipelines: templates.length
  }
}
