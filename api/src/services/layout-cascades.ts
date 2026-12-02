/**
 * Which forms of a collection give a field their own picker cascade rules
 * (placement override `cascade_filters`, services/placement-cascades.ts).
 *
 * Bulk Update field and the integrity sweep read which reachable forms
 * (reachable-layouts.ts) give a field their own list; the picker-rules write
 * gate asks which fields any form gives one, then judges each record by its
 * own form's list (never a union across forms).
 */
import { db } from '../db/index.js'
import { likeCi } from '../db/sql-dialect.js'
import { placementCascadeOverride } from './placement-cascades.js'
import { reachableGroupedLayouts } from './reachable-layouts.js'

export interface FormCascades {
  layoutId: number
  layoutName: string
  rules: unknown[]
}

export interface LayoutCascadeOverrides {
  /** How many grouped layouts a record can open on. */
  reachable: number
  /** field → the reachable forms that give it their own list. */
  byField: Map<string, FormCascades[]>
}

/** The reachable forms' own cascade lists for `collection`. A failed read throws. */
export async function layoutCascadeOverrides(collection: string): Promise<LayoutCascadeOverrides> {
  const layouts = await reachableGroupedLayouts(collection)
  const byField = new Map<string, FormCascades[]>()
  if (layouts.length === 0) return { reachable: 0, byField }
  const names = new Map(layouts.map((l) => [Number(l.id), String(l.name ?? `Layout ${l.id}`)]))
  const rows = (await db('nivaro_layout_field_assignments')
    .whereIn(
      'layout_id',
      layouts.map((l) => l.id)
    )
    .whereRaw(`overrides ${likeCi(db)} '%cascade_filters%'`)
    .select('layout_id', 'field', 'overrides')) as Array<{
    layout_id: number
    field: string
    overrides: unknown
  }>
  for (const r of rows) {
    const rules = placementCascadeOverride(r.overrides)
    if (rules === undefined) continue
    const layoutId = Number(r.layout_id)
    const list = byField.get(r.field) ?? []
    // A field placed twice on one form: its first own list counts, like the form's.
    if (list.some((x) => x.layoutId === layoutId)) continue
    list.push({ layoutId, layoutName: names.get(layoutId) ?? `Layout ${layoutId}`, rules })
    byField.set(r.field, list)
  }
  return { reachable: layouts.length, byField }
}

/**
 * Fields some grouped layout of `collection` gives its own cascade list
 * (reachable or not: a child form inherits its parent's placements). The
 * write gate resolves a record's form only for these. A failed read throws.
 */
export async function fieldsWithFormCascades(collection: string): Promise<Set<string>> {
  const rows = (await db('nivaro_layout_field_assignments as a')
    .join('nivaro_collection_layouts as l', 'l.id', 'a.layout_id')
    .where('l.collection', collection)
    .where('l.layout_type', 'grouped')
    .whereRaw(`a.overrides ${likeCi(db)} '%cascade_filters%'`)
    .select('a.field', 'a.overrides')) as Array<{ field: string; overrides: unknown }>
  const out = new Set<string>()
  for (const r of rows) if (placementCascadeOverride(r.overrides) !== undefined) out.add(r.field)
  return out
}

/**
 * The rule lists a value of a field may satisfy, distinct: the field's own
 * while some reachable form (or no form at all) still uses them, then each
 * form's own list. Pure.
 */
export function cascadeAlternatives<T>(
  fieldRules: T[],
  forms: Array<{ layoutId: number; rules: unknown[] }> | undefined,
  reachable: number
): T[][] {
  const own = forms ?? []
  const out: T[][] = []
  const seen = new Set<string>()
  const add = (rules: T[]) => {
    const key = JSON.stringify(rules)
    if (seen.has(key)) return
    seen.add(key)
    out.push(rules)
  }
  const overridden = new Set(own.map((f) => f.layoutId)).size
  if (reachable === 0 || overridden < reachable) add(fieldRules)
  for (const f of own) add(f.rules as T[])
  return out
}
