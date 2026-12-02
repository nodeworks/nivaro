/**
 * Per-form picker cascade rules.
 *
 * A picker's cascade rules ("offer only the sub types of the picked project
 * type") live on the FIELD, `nivaro_fields.dependency_config.cascade_filters`,
 * and every form of the collection shares them. A form may give its placement
 * of the field its own list instead: `overrides.cascade_filters` on the
 * layout field assignment.
 *
 *   absent (or not a list)  the field's rules apply on this form (unchanged)
 *   a list                  REPLACES the field's whole list on this form
 *   an empty list           no cascade on this form
 *
 * Every reader of cascade rules for a form goes through these helpers, so the
 * record form, the layout editor, the server's form shape and the checks that
 * judge a value agree on which rules a form uses.
 *
 * TWIN FILE: api/src/services/placement-cascades.ts and
 * packages/shared/src/lib/placement-cascades.ts must stay byte-identical (the
 * API cannot import packages/shared; an API test compares the two files).
 * No imports.
 */

/** The placement override key. */
export const PLACEMENT_CASCADE_KEY = 'cascade_filters'

type Obj = Record<string, unknown>

function asObj(v: unknown): Obj | null {
  if (v == null || v === '') return null
  if (typeof v === 'object') return Array.isArray(v) ? null : (v as Obj)
  if (typeof v !== 'string') return null
  try {
    const p = JSON.parse(v)
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Obj) : null
  } catch {
    return null
  }
}

/** The placement's own cascade list, or undefined when the field's rules apply. */
export function placementCascadeOverride(overrides: unknown): unknown[] | undefined {
  const own = asObj(overrides)?.[PLACEMENT_CASCADE_KEY]
  return Array.isArray(own) ? own : undefined
}

/** Whether this placement carries its own cascade list. */
export function hasPlacementCascades(overrides: unknown): boolean {
  return placementCascadeOverride(overrides) !== undefined
}

/**
 * The field's dependency_config as this placement sees it: the placement's
 * own cascade list in place of the field's. Without an override the value
 * comes back untouched (string, object or null alike).
 */
export function withPlacementCascades(dependency: unknown, overrides: unknown): unknown {
  const own = placementCascadeOverride(overrides)
  if (own === undefined) return dependency
  return { ...(asObj(dependency) ?? {}), [PLACEMENT_CASCADE_KEY]: own }
}

/** The cascade rules that apply on this placement (the field's when it has none of its own). */
export function effectiveCascadeFilters(dependency: unknown, overrides: unknown): unknown[] {
  const own = placementCascadeOverride(overrides)
  if (own !== undefined) return own
  const list = asObj(dependency)?.[PLACEMENT_CASCADE_KEY]
  return Array.isArray(list) ? list : []
}

/** The parent fields a cascade list reads, in order, once each. */
export function cascadeParentFields(rules: unknown[]): string[] {
  const out: string[] = []
  for (const r of rules) {
    const p = r && typeof r === 'object' ? (r as Obj).parent_field : null
    if (typeof p === 'string' && p !== '' && !out.includes(p)) out.push(p)
  }
  return out
}
