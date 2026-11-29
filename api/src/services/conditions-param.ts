import type { FilterCondition, OrCondition } from './items.js'

/**
 * The list read's `?conditions=` param: a JSON ARRAY of condition objects (`{path, op, value}`
 * or `{or: [...]}`). JSON that cannot be read is ignored, as it always was. Valid JSON of any
 * other shape is a 400 INVALID_CONDITIONS: a bare object used to reach the readers that
 * iterate the list and answer a 500 "(conditions ?? []) is not iterable" (GitLab
 * efp-front-end#1360, prod 2026-11-25).
 */
export function parseConditionsParam(
  raw: unknown
): Array<FilterCondition | OrCondition> | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!Array.isArray(parsed) || !parsed.every(isObject))
    throw Object.assign(
      new Error('conditions must be a JSON array of condition objects ({path, op, value} or {or})'),
      { statusCode: 400, code: 'INVALID_CONDITIONS' }
    )
  return parsed as Array<FilterCondition | OrCondition>
}
