import type { LiveNames } from './refs.js'
import {
  type CodeCall,
  type CodeObject,
  type FieldSpec,
  type PlanOp,
  type Resolver,
  SECRET_SET,
  SECRET_UNSET
} from './types.js'

/**
 * One kind of Hub setup in the repository. Adding a kind (journeys, …) = one KindDef in a
 * kinds-*.ts file and its line in registry.ts; export, plan, drift and apply need nothing else.
 */

/** A reference an object makes to something the plan must find (live, or made by the plan). */
export interface CodeRef {
  type: 'app' | 'env' | 'person' | 'driver' | 'shared'
  value: string
  /** For an env ref: the app it belongs to. */
  app?: string
  field: string
}

/** Builds one call right before it is made (ids are read then, so earlier steps are seen). */
export type StepBuilder = (r: Resolver) => Promise<CodeCall | null>

export interface KindDef {
  key: string
  /** "Deploy window" */
  label: string
  /** The YAML section the objects sit under. */
  section: string
  /** app = inside the app's file; hub = its own file; both = app file or the Hub-wide file. */
  scope: 'app' | 'hub' | 'both'
  /** The Hub-wide file (scope hub / both), relative to the folder. */
  file?: string
  /**
   * single = one object per app, written straight under the section (the app itself, its rota,
   * its budget); env = a map keyed by environment key; map = a map keyed by the natural key.
   */
  shape: 'single' | 'env' | 'map'
  /** apply = the repository can change it; read-only = mirrored for review and drift. */
  mode: 'apply' | 'read-only'
  /** Why a read-only kind cannot be applied (said in the plan). */
  readOnlyWhy?: string
  /** May be applied by auto-apply (no production, access or money effect). */
  safe: boolean
  /** A delete exists for this kind at all (it still needs an admin to allow deletes for it). */
  deletable: boolean
  /** Apply order: lower first; deletes run in reverse. */
  order: number
  fields: Record<string, FieldSpec>
  /** Live objects of this kind (natural keys, no ids, no secrets). */
  live(names: LiveNames): Promise<CodeObject[]>
  refs?(o: CodeObject): CodeRef[]
  /**
   * Safe kinds only: why this change LOOSENS a control (so auto-apply must not make it), else
   * null. A delete is never auto-applied whatever this says.
   */
  loosens?(op: PlanOp): string | null
  /** A change the repository may not make (beyond read-only fields): the refusal, else null. */
  changeRefusal?(op: PlanOp): string | null
  create?(o: CodeObject): StepBuilder[]
  update?(after: CodeObject, before: CodeObject, changed: string[]): StepBuilder[]
  remove?(before: CodeObject): StepBuilder[]
}

// ─── value helpers (both the live readers and the repository parser use them) ────────────

export const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

export function iso(v: unknown): string | null {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function jsonOf<T>(v: unknown, fallback: T): T {
  if (v == null || v === '') return fallback
  if (typeof v !== 'string') return v as T
  try {
    return JSON.parse(v) as T
  } catch {
    return fallback
  }
}

export function strList(v: unknown): string[] {
  const x = jsonOf<unknown>(v, [])
  return Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []
}

export const numOrNull = (v: unknown): number | null =>
  v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)

export const secretState = (stored: unknown) =>
  stored != null && stored !== '' ? SECRET_SET : SECRET_UNSET

/** The canonical JSON of a value: object keys sorted, undefined dropped. */
export function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon)
  if (v instanceof Date) return v.toISOString()
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = (v as Record<string, unknown>)[k]
      if (x !== undefined) out[k] = canon(x)
    }
    return out
  }
  return v
}

export const same = (a: unknown, b: unknown) =>
  JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null))

/** Keys whose string values are credentials wherever they appear (read-only mirrors). */
const SECRETISH =
  /(secret|token|password|passwd|private|credential|api[_-]?key|access[_-]?key|client[_-]?secret|webhook[_-]?url|dsn)/i

/**
 * A read-only mirror of a stored object with every credential replaced by `set`: a sealed value
 * (`enc:v1:…`, `{$sealed}`), and any string under a secret-sounding key. `{resourceId}` refs
 * become the resource's natural key.
 */
export function scrub(v: unknown, names: LiveNames, key = ''): unknown {
  if (typeof v === 'string') {
    if (v.startsWith('enc:') || (SECRETISH.test(key) && v !== '')) return SECRET_SET
    return v
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, names, key))
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    if ('$sealed' in o) return SECRET_SET
    if (Object.keys(o).length === 1 && 'resourceId' in o)
      return { resource: names.resources.get(Number(o.resourceId)) ?? 'unknown' }
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(o)) out[k] = scrub(x, names, k)
    return out
  }
  return v
}

/** Fills defaults and keeps only declared fields (for a live object or a repository one). */
export function withDefaults(
  fields: Record<string, FieldSpec>,
  data: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [f, spec] of Object.entries(fields)) {
    const v = data[f]
    out[f] = v === undefined ? (spec.default ?? null) : v
  }
  return out
}

/** A call builder that needs nothing resolved. */
export const fixed =
  (call: CodeCall): StepBuilder =>
  async () =>
    call

/** Throws the message a step refuses with when an id is not found (the run stops there). */
export function need<T>(v: T | null | undefined, what: string): T {
  if (v == null) throw Object.assign(new Error(`${what} is not in the Hub`), { code: 'REF_GONE' })
  return v
}

/** Resolves a person list (emails / id:<uuid>) to ids; throws on an unknown one. */
export async function peopleIds(r: Resolver, refs: unknown): Promise<string[]> {
  const list = Array.isArray(refs) ? refs.map(String) : []
  const out: string[] = []
  for (const p of list) out.push(need(await r.userId(p), `The person ${p}`))
  return out
}
