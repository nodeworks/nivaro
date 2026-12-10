import { createHash } from 'node:crypto'

// ─── Copy a project's owner overrides to another project (pure) ──────────────
//
// An override is an owner group whose filters name an optional dimension's value
// (e.g. project = "P-100"). Copying "P-100" to "P-200" plans, per source group,
// one group for the target with the same filters except that value, the same
// priority / WIP limit / name, and the same people and teams.
//
// Where the target already has a group for the very same cell (same step and
// the same filter set), the mode decides:
//   skip    (default) — the target's own owners stay; nothing is written there.
//   replace — the target group keeps its id AND its own priority (so it still wins
//             its cell) and gets the source's people, teams and WIP limit (people
//             and teams not in the source are removed from THAT group only).
// A cell whose owners already match is 'same' in either mode. A target cell with
// more than one group for that exact filter set is 'multiple': which of them
// should change is a person's call, so the copy leaves it alone and says so. The
// source is never touched, and target overrides the source has no cell for are
// left alone.

export type CopyMode = 'skip' | 'replace'
export type CopyAction = 'create' | 'replace' | 'skip' | 'same' | 'multiple'

export interface CopyFilter {
  field: string
  op: string
  value: unknown
  id_value?: unknown
  [k: string]: unknown
}

export interface CopyGroup {
  id: string
  state: string
  name: string | null
  filters: CopyFilter[]
  is_default: boolean
  sort: number
  priority: number
  /** Undefined = the column is not on this database (not copied). */
  max_wip?: number | null
  users: string[]
  teams: number[]
}

export interface CopyItem {
  action: CopyAction
  state: string
  /** The row-axis value of the cell (null when the group has no row filter). */
  row_value: string | null
  source_group_id: string
  /** The group a replace/skip/same item meets on the target (the winner for 'multiple'). */
  target_group_id: string | null
  /** How many target groups share this exact cell (more than 1 = 'multiple'). */
  target_groups: number
  filters: CopyFilter[]
  name: string | null
  sort: number
  /** The priority the cell's group has after the copy (a replace keeps the target's own). */
  priority: number
  max_wip?: number | null
  users: string[]
  teams: number[]
  /** What the target cell holds now (replace / skip / same / multiple: its winner). */
  current_users: string[]
  current_teams: number[]
  current_priority: number | null
}

export interface CopyPlan {
  items: CopyItem[]
  /** Source groups dropped because another source group already covers the same cell. */
  duplicates: string[]
  counts: Record<CopyAction, number> & { source_groups: number }
}

export interface CopyRequest {
  /** The dimension field the projects live on (e.g. "project.number"). */
  field: string
  /** The row-axis dimension field (e.g. "zone.name"). */
  rowField: string | null
  from: string
  to: string
  toIdValue: unknown
  mode: CopyMode
  /** The target's context: the other filters picked with it (e.g. its zone and project type).
   *  Each copied group takes these values in place of the source's, so the copy lands where the
   *  target lives — the source project's own zone / project type would never match a target
   *  record (#1403: copying a Commercial project onto a BUILDINGS/LAND one made overrides no
   *  record could meet). Empty = the source's other filters are kept as they are. */
  context?: CopyFilter[]
}

const up = (v: unknown) => String(v ?? '').toUpperCase()
const same = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim()

/** The filter on `field` that names `value` (an eq filter), if the group has one. */
export function namesValue(filters: CopyFilter[], field: string, value: string): boolean {
  return filters.some((f) => f.field === field && f.op === 'eq' && same(f.value, value))
}

/** A filter set's identity: field + op + value, order-free (id_value is a lookup aid). */
export function filterKey(filters: CopyFilter[]): string {
  return filters
    .map((f) => `${f.field}\u0001${f.op}\u0001${String(f.value ?? '').trim()}`)
    .sort()
    .join('\u0002')
}

function cellKey(state: string, filters: CopyFilter[]): string {
  return `${up(state)}\u0003${filterKey(filters)}`
}

const sortedUp = (xs: string[]) => [...new Set(xs.map(up))].sort()
const sortedNum = (xs: number[]) => [...new Set(xs.map(Number))].sort((a, b) => a - b)
const sameSet = (a: Array<string | number>, b: Array<string | number>) =>
  a.length === b.length && a.every((x, i) => x === b[i])

/** The source group's filters with the project value swapped for the target's. */
export function retarget(
  filters: CopyFilter[],
  field: string,
  from: string,
  to: string,
  toIdValue: unknown
): CopyFilter[] {
  return filters.map((f) =>
    f.field === field && f.op === 'eq' && same(f.value, from)
      ? { ...f, value: to, id_value: toIdValue ?? null }
      : { ...f }
  )
}

/** The copied filters with the target's context laid over them: a context field replaces the
 *  source's filter on that field, or is added when the source had none. */
export function withContext(
  filters: CopyFilter[],
  context: CopyFilter[] | undefined
): CopyFilter[] {
  if (!context?.length) return filters
  const fields = new Set(context.map((c) => c.field))
  return [
    ...filters.filter((f) => !fields.has(f.field)),
    ...context.map((c) => ({
      field: c.field,
      op: 'eq',
      value: c.value,
      id_value: c.id_value ?? null
    }))
  ]
}

/** Which group wins a cell: lower priority first, then the id (stable). */
function winnerFirst(a: CopyGroup, b: CopyGroup): number {
  return a.priority - b.priority || (up(a.id) < up(b.id) ? -1 : up(a.id) > up(b.id) ? 1 : 0)
}

export function planOwnerCopy(groups: CopyGroup[], req: CopyRequest): CopyPlan {
  const { field, rowField, from, to, toIdValue, mode } = req
  // The target's existing groups by cell, the winner first.
  const targetByCell = new Map<string, CopyGroup[]>()
  for (const g of [...groups].sort(winnerFirst)) {
    if (!namesValue(g.filters, field, to)) continue
    const k = cellKey(g.state, g.filters)
    const list = targetByCell.get(k) ?? []
    list.push(g)
    targetByCell.set(k, list)
  }

  const sources = groups.filter((g) => namesValue(g.filters, field, from)).sort(winnerFirst)
  const items: CopyItem[] = []
  const duplicates: string[] = []
  const planned = new Set<string>()
  for (const g of sources) {
    const filters = withContext(retarget(g.filters, field, from, to, toIdValue), req.context)
    const k = cellKey(g.state, filters)
    if (planned.has(k)) {
      duplicates.push(up(g.id))
      continue
    }
    planned.add(k)
    const users = sortedUp(g.users)
    const teams = sortedNum(g.teams)
    const targets = targetByCell.get(k) ?? []
    const target = targets[0] ?? null
    const currentUsers = target ? sortedUp(target.users) : []
    const currentTeams = target ? sortedNum(target.teams) : []
    let action: CopyAction = 'create'
    if (targets.length > 1) action = 'multiple'
    else if (target) {
      // The target group's own priority is never copied over (it must keep winning its cell),
      // so it is no part of "the same owners".
      const unchanged =
        sameSet(users, currentUsers) &&
        sameSet(teams, currentTeams) &&
        (g.max_wip === undefined || (target.max_wip ?? null) === (g.max_wip ?? null))
      action = unchanged ? 'same' : mode === 'replace' ? 'replace' : 'skip'
    }
    const rowFilter = rowField
      ? g.filters.find((f) => f.field === rowField && f.op === 'eq')
      : undefined
    items.push({
      action,
      state: up(g.state),
      row_value: rowFilter ? String(rowFilter.value ?? '') : null,
      source_group_id: up(g.id),
      target_group_id: target ? up(target.id) : null,
      target_groups: targets.length,
      filters,
      name: g.name,
      sort: g.sort,
      priority: target ? target.priority : g.priority,
      ...(g.max_wip !== undefined ? { max_wip: g.max_wip } : {}),
      users,
      teams,
      current_users: currentUsers,
      current_teams: currentTeams,
      current_priority: target ? target.priority : null
    })
  }
  const counts = {
    create: 0,
    replace: 0,
    skip: 0,
    same: 0,
    multiple: 0,
    source_groups: sources.length
  }
  for (const it of items) counts[it.action]++
  return { items, duplicates, counts }
}

/** True when nothing would be written. */
export function copyPlanEmpty(plan: CopyPlan): boolean {
  return !plan.items.some((i) => i.action === 'create' || i.action === 'replace')
}

/** Binds an apply to the preview: the live matrix, the request and every planned write. */
export function copyPlanHash(matrixHash: string, req: CopyRequest, plan: CopyPlan): string {
  const writes = plan.items
    .filter((i) => i.action === 'create' || i.action === 'replace')
    .map((i) => [i.action, i.source_group_id, i.target_group_id, filterKey(i.filters)])
  return createHash('sha256')
    .update(
      JSON.stringify([
        matrixHash,
        req.field,
        req.from,
        req.to,
        req.toIdValue ?? null,
        req.mode,
        (req.context ?? []).map((c) => [c.field, String(c.value ?? ''), c.id_value ?? null]),
        writes
      ])
    )
    .digest('hex')
}
