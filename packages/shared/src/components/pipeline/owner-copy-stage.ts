import { cloneGroupsMap } from './owner-matrix-draft'
import type { PipelineOwnerGroupsMap, PipelineState, RecordFilter } from './types'

// "Copy from another project…" in the Owner Matrix: the server plans the copy
// (POST /pipelines/:id/owner-groups/copy-project, dry run) and the matrix shows
// it staged — a local copy of the saved matrix with the planned writes laid on
// top — until Save (the same call bound to plan_hash) or Discard.

export type CopyAction = 'create' | 'replace' | 'skip' | 'same' | 'multiple'
export type CopyMode = 'skip' | 'replace'

export interface CopyPlanItem {
  action: CopyAction
  state: string
  row_value: string | null
  source_group_id: string
  target_group_id: string | null
  /** Target groups on this exact cell; more than 1 = 'multiple' (left alone). */
  target_groups?: number
  filters: RecordFilter[]
  name: string | null
  sort: number
  priority: number
  max_wip?: number | null
  users: string[]
  teams: number[]
  current_users: string[]
  current_teams: number[]
  current_priority: number | null
}

export interface CopyPlanPerson {
  id: string
  first_name: string | null
  last_name: string | null
  email: string | null
  inactive: boolean
}

/** One of the target's other picked filters, sent with a copy (the copy lands there). */
export interface CopyContextFilter {
  field: string
  value: string
  id_value: number | string | null
}

export interface CopyPlan {
  field: string
  from: string
  to: string
  mode: CopyMode
  /** The target context the plan was made for (echoed; Save sends it again). */
  context?: CopyContextFilter[]
  row_field: string | null
  items: CopyPlanItem[]
  duplicates: number
  counts: Record<CopyAction, number> & { source_groups: number }
  people: CopyPlanPerson[]
  teams: Array<{ id: number; name: string; member_count: number }>
  states: Array<{ id: string; key: string; label: string; sort: number }>
  plan_hash: string
  nothing_to_do: boolean
}

const up = (v: unknown) => String(v ?? '').toUpperCase()

/** Values of `field` that carry overrides, with how many owner groups each has — the
 *  projects one can copy from (the target itself left out). */
export function copySourceOptions(
  map: PipelineOwnerGroupsMap | undefined,
  field: string,
  target: string
): Array<{ value: string; groups: number }> {
  const counts = new Map<string, number>()
  for (const groups of Object.values(map ?? {}))
    for (const g of groups)
      for (const f of g.filters ?? [])
        if (f.field === field && f.op === 'eq' && f.value != null && f.value !== '') {
          const v = String(f.value)
          if (v.trim() === target.trim()) continue
          counts.set(v, (counts.get(v) ?? 0) + 1)
        }
  return [...counts.entries()]
    .map(([value, groups]) => ({ value, groups }))
    .sort((a, b) =>
      a.value.localeCompare(b.value, undefined, { numeric: true, sensitivity: 'base' })
    )
}

/** Person label for a plan id. */
export function planPersonName(plan: CopyPlan, id: string): string {
  const p = plan.people.find((x) => up(x.id) === up(id))
  if (!p) return 'Unknown person'
  return [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'Unknown person'
}

/** Key of a matrix cell, as the stage marks it. */
export function stagedCellKey(stateId: string, rowValue: string | null): string {
  return `${up(stateId)}|${rowValue ?? ''}`
}

/**
 * The saved matrix with the plan's writes laid on top: a 'create' adds a group, a 'replace'
 * gives the target group the source owners (it keeps its own priority). 'skip', 'same' and
 * 'multiple' change nothing. Returns the
 * map and which cells change (for the matrix to mark them).
 */
export function stagedGroupsMap(
  saved: PipelineOwnerGroupsMap | undefined,
  plan: CopyPlan,
  states: PipelineState[],
  templateId: string
): { map: PipelineOwnerGroupsMap; cells: Map<string, CopyAction> } {
  const map = cloneGroupsMap(saved)
  const cells = new Map<string, CopyAction>()
  const stateKey = (id: string) =>
    states.find((s) => up(s.id) === up(id))?.id ??
    Object.keys(map).find((k) => up(k) === up(id)) ??
    id
  const users = (ids: string[], group: string) =>
    ids.map((id, i) => {
      const p = plan.people.find((x) => up(x.id) === up(id))
      return {
        id: -(i + 1),
        link_id: -(i + 1),
        group,
        user: id,
        first_name: p?.first_name ?? null,
        last_name: p?.last_name ?? null,
        email: p?.email ?? id
      }
    })
  const teams = (ids: number[]) =>
    ids.map((id, i) => {
      const t = plan.teams.find((x) => x.id === id)
      return {
        link_id: -(i + 1),
        id,
        name: t?.name ?? `Team ${id}`,
        slug: '',
        member_count: t?.member_count ?? 0
      }
    })
  plan.items.forEach((it, n) => {
    cells.set(stagedCellKey(it.state, it.row_value), it.action)
    if (it.action !== 'create' && it.action !== 'replace') return
    const key = stateKey(it.state)
    const list = map[key] ?? []
    map[key] = list
    if (it.action === 'create') {
      const id = `copy:${n}`
      list.push({
        id,
        template: templateId,
        state: key,
        name: it.name,
        filters: it.filters.map((f) => ({ ...f })),
        sort: it.sort,
        is_default: false,
        priority: it.priority,
        max_wip: it.max_wip ?? null,
        users: users(it.users, id),
        teams: teams(it.teams)
      })
      return
    }
    const g = list.find((x) => up(x.id) === up(it.target_group_id))
    if (!g) return
    if (it.max_wip !== undefined) g.max_wip = it.max_wip
    g.users = users(it.users, g.id)
    g.teams = teams(it.teams)
  })
  return { map, cells }
}
