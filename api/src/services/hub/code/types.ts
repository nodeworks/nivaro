/**
 * Hub as code (idea #21): the shared shapes. See docs/superpowers/specs/2026-11-30-hubx-code-design.md.
 *
 * An OBJECT is one piece of Hub setup with a natural key (an app, one environment of an app, a
 * deploy window by name, a region by key …). Its `data` holds only plain JSON values written
 * with natural keys (an app key, an environment key, a person's email), never a database id and
 * never a secret. A KIND says how objects of one sort are read from the live Hub, where they sit
 * in the repository, which fields they have and which Hub routes a change goes through.
 */

export type FieldType = 'string' | 'number' | 'boolean' | 'list' | 'object' | 'any'

export interface FieldSpec {
  type: FieldType
  /** Value used when the repository leaves the field out (default null). */
  default?: unknown
  /** Null is a valid value (always true when no default is given). */
  nullable?: boolean
  /** Cannot be changed from the repository: the reason, said in the refusal. */
  readOnly?: string
  /** A credential: exported as `set` / `not set`, never applied, never compared by value. */
  secret?: boolean
  /** Shown in the plan as text when the change is long (help text, steps …). */
  long?: boolean
}

/** The YAML file one object is written to (relative to the repository folder). */
export type CodeFile = string

export interface CodeObject {
  kind: string
  /** The app key for an app-scoped object, null for a Hub-wide one. */
  app: string | null
  /** The natural key inside its kind and app (environment key, window name, region key …). */
  name: string
  data: Record<string, unknown>
}

export type OpAction = 'create' | 'update' | 'delete' | 'not_in_repo' | 'read_only'

export interface FieldChange {
  field: string
  before: unknown
  after: unknown
  /** A secret field: values are never shown (they are `set` / `not set` anyway). */
  secret?: boolean
}

export interface PlanOp {
  /** Stable id: JSON of [kind, app, name]. */
  id: string
  kind: string
  app: string | null
  name: string
  /** "Environment billing/prod", "Deploy window Weekdays (Hub-wide)" … */
  label: string
  action: OpAction
  changes: FieldChange[]
  /** The repository's values (create / update), null otherwise. */
  after: Record<string, unknown> | null
  /** The live values (update / delete / not_in_repo), null otherwise. */
  before: Record<string, unknown> | null
  /** This change may be applied without the typed confirm when auto-apply allows its kind. */
  safe: boolean
  /** Why it always needs the typed confirm (it loosens a control), when its kind is safe. */
  confirm_why?: string | null
}

export interface PlanRefusal {
  /** The object it concerns (op id), when one. */
  id?: string
  file?: string
  code: string
  message: string
}

export interface PlanCounts {
  create: number
  update: number
  delete: number
  not_in_repo: number
  read_only: number
  unchanged: number
}

export interface CodePlan {
  source: { ref: string | null; sha: string | null; files: number }
  ops: PlanOp[]
  refusals: PlanRefusal[]
  counts: PlanCounts
  /** sha256 over the source commit and every op: a live or repository change moves it. */
  hash: string
  /** Every op can be applied without a person (auto-apply), given the allowed kinds. */
  kinds: string[]
}

/** One in-process call to a Hub route (path under /api/hub). */
export interface CodeCall {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  body?: unknown
  /** Said in the run's step list. */
  what: string
}

export type HubCaller = (
  method: CodeCall['method'],
  path: string,
  body?: unknown
) => Promise<{ status: number; json: Record<string, unknown> | null }>

/** Ids the live Hub has now, by natural key (read at execution time, step by step). */
export interface Resolver {
  appId(key: string): Promise<number | null>
  envId(app: string, env: string): Promise<number | null>
  /** A person by email or `id:<uuid>`; null when unknown or not active. */
  userId(ref: string): Promise<string | null>
  driverId(name: string): Promise<{ id: number; kind: string } | null>
  /** The live row id of an object of a kind (window, freeze, item, region …). */
  rowId(kind: string, app: string | null, name: string): Promise<number | null>
  /** Runbook revision (compare-and-set on PUT /runbooks/:key). */
  runbookRev(key: string): Promise<number | null>
}

export class CodeError extends Error {
  code: string
  status: number
  extra?: Record<string, unknown>
  constructor(code: string, message: string, status = 400, extra?: Record<string, unknown>) {
    super(message)
    this.name = 'CodeError'
    this.code = code
    this.status = status
    this.extra = extra
  }
}

export const SECRET_SET = 'set'
export const SECRET_UNSET = 'not set'
