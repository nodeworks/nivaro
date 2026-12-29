/**
 * What the open addendums of a record would add to one of its figures, for the
 * child grids' `$parent` tokens. The server judges a `sum_cap` the same way
 * (api services/addendum-caps.ts): only increases count, several add up, and a
 * rollup figure is raised only by an addendum that proposes the rows it sums.
 */

export interface PendingAddendum {
  status: string
  /** Submitted and not finished (the server says so). A draft raises nothing. */
  in_approval?: boolean
  data: Record<string, unknown> | null
  previous_amount?: unknown
  new_amount?: unknown
}

const SETTLED = ['approved', 'rejected', 'reverted']

/** `aliases` = the parent's child-list fields the rollup figure sums. */
export function pendingIncrease(addendums: PendingAddendum[], aliases: string[]): number {
  let total = 0
  for (const a of addendums) {
    if (!a.in_approval || SETTLED.includes(a.status)) continue
    if (!aliases.some((k) => Array.isArray(a.data?.[k]))) continue
    if (a.new_amount == null || a.previous_amount == null) continue
    const delta = Number(a.new_amount) - Number(a.previous_amount)
    if (Number.isFinite(delta) && delta > 0) total += delta
  }
  return Math.round(total * 100) / 100
}

export interface ParentFigures {
  draft: Record<string, unknown>
  increases?: Record<string, number>
  /** The form shows an addendum: `draft` already holds its proposed figures. */
  increasesIncluded?: boolean
}

/**
 * A parent token of a grid expression; undefined when `path` is not one.
 *   $parent.<field>    the figure on screen (0 when unset)
 *   $target.<field>    the figure once the open increase addendums complete
 *   $increase.<field>  what those addendums add (0 when none)
 * `asCap` reads `$parent` as `$target`: a limit is what the record will be.
 */
export function parentFigure(
  ctx: ParentFigures | null | undefined,
  path: string,
  asCap = false
): unknown {
  const m = /^\$(parent|target|increase)\.(.+)$/.exec(path)
  if (!m) return undefined
  const [, kind, field] = m
  const increase = ctx?.increases?.[field] ?? 0
  if (kind === 'increase') return increase
  const value = ctx?.draft?.[field] ?? 0
  if ((kind === 'parent' && !asCap) || increase <= 0 || ctx?.increasesIncluded) return value
  return (Number(value) || 0) + increase
}
