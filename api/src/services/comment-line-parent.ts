import type { Knex } from 'knex'

/**
 * The record a line comment's line belongs to (grid `row_comments`, 2026-12-03), or null.
 *
 * The caller names it (`on_parent`); it counts only when a many-to-one link from the line's
 * collection to that collection (not a junction leg) holds `item` on THIS line, and the writer
 * may open that record (`canOpen`). The line itself was already judged by the comment route.
 * A mention in the comment then opens that record instead of the bare line.
 */
export async function verifiedLineParent(
  knex: Knex,
  lineCollection: string,
  lineItem: string,
  hint: { collection?: unknown; item?: unknown },
  canOpen: (collection: string, item: string) => Promise<boolean>
): Promise<{ collection: string; item: string } | null> {
  const parentCollection = typeof hint.collection === 'string' ? hint.collection.trim() : ''
  const parentItem =
    typeof hint.item === 'string' || typeof hint.item === 'number' ? String(hint.item).trim() : ''
  if (!parentCollection || !parentItem || parentCollection === lineCollection) return null
  try {
    const rels = (await knex('nivaro_relations')
      .where({ many_collection: lineCollection, one_collection: parentCollection })
      .whereNull('junction_field')
      .select('many_field')) as Array<{ many_field: string | null }>
    for (const r of rels) {
      if (!r.many_field || !/^[A-Za-z_]\w*$/.test(r.many_field)) continue
      const row = (await knex(lineCollection).where({ id: lineItem }).first(r.many_field)) as
        | Record<string, unknown>
        | undefined
      if (row == null || String(row[r.many_field] ?? '') !== parentItem) continue
      if (!(await canOpen(parentCollection, parentItem))) return null
      return { collection: parentCollection, item: parentItem }
    }
  } catch {
    /* the hint is a nicety: without it the mention opens the line */
  }
  return null
}
