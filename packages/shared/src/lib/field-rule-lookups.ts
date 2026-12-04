/**
 * The draft fields a set_lookup field rule reads besides its trigger: every
 * `from_field` of its lookup and of its `fallback` lookups ("the project's
 * default, else the project type's"). The record form sends only the rule
 * targets as the evaluate call's draft, so these ride along with them.
 * Twin of lookupDraftFields in api services/field-rules.ts.
 */
export function fieldRuleDraftFields(rule: {
  target_type?: string | null
  dynamic_config?: unknown
}): string[] {
  if (rule.target_type !== 'set_lookup' || rule.dynamic_config == null) return []
  let cfg: unknown = rule.dynamic_config
  if (typeof cfg === 'string') {
    try {
      cfg = JSON.parse(cfg)
    } catch {
      return []
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return []
  const c = cfg as { from_field?: unknown; fallback?: unknown }
  const fb = c.fallback == null ? [] : Array.isArray(c.fallback) ? c.fallback : [c.fallback]
  const out = new Set<string>()
  for (const s of [c, ...fb]) {
    const f = s && typeof s === 'object' ? (s as { from_field?: unknown }).from_field : undefined
    if (typeof f === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(f)) out.add(f)
  }
  return [...out]
}
