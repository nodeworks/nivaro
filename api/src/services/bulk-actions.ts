import type { FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import {
  type BulkActionAccess,
  type BulkActionDef,
  bulkActionRegistry
} from '../extensions/bulk-actions.js'
import { logActivity } from '../services/activity.js'
import type { User } from '../types.js'
import {
  firstFailingRule,
  type GuardRule,
  parseJsonLoose,
  renderTemplate
} from './action-guards.js'
import {
  adminOnlyTransitionRefusal,
  commentMissing,
  holdsForceMove
} from './manual-transition-gate.js'
import { can } from './permissions.js'
import {
  coerceBool,
  parseJson,
  type WorkflowInstance,
  type WorkflowTransition
} from './pipeline-engine.js'
import { checkTransitionOwner } from './record-access.js'
import { permissionsForLists, roleListMatches } from './role-list-access.js'
import { registeredTransitionRefusal } from './transition-checks.js'
import {
  conditionsMessage,
  roleMessage,
  roleNames,
  visibleUnmetRules
} from './transition-refusal-words.js'
import { evaluateTransitionRequirements } from './transition-requirements.js'
import { valueUnchanged } from './value-unchanged.js'
import { TransitionBlockedError } from './workflow-actions.js'
import { fetchRecordForConditions, unmetConditionRules } from './workflow-conditions.js'
import { applyTransition, runAutoTransitions } from './workflow-transitions.js'

/**
 * Bulk actions registry — admin-defined actions run over a selection in the
 * collection browser or a queue. Two kinds:
 *  - update_fields: {set: {field: value | '{{reason}}' | '{{field}}'}} — each
 *    record is written through updateOne (hooks, rules, validation, RLS apply);
 *    the reason rides as `_change_reason` so it lands on the activity row.
 *  - transition: {transition_label} — matched per record against the bound
 *    template's manual transitions at run time, then every gate the manual
 *    endpoint enforces (from-state, required_roles, requirements, condition
 *    rules) before applyTransition. Uncancel's `to_previous` resolves per
 *    record inside applyTransition, so the definition never names a state.
 * Access is checked once per run (everyone / admins / listed roles) ON TOP
 * of update permission on the collection. A per-record guard skips records
 * the action doesn't apply to (counted as skipped, never failed).
 */

export type BulkActionKind = 'update_fields' | 'transition'
/** Surfaces a built-in belongs to. */
export type BulkSurface = 'browser' | 'queue'

/**
 * The bars' built-in operations, exposed through the same registry so a
 * collection can switch them off or restrict who runs them. Overrides are
 * `nivaro_bulk_actions` rows with kind 'builtin' (config '{}'); no row =
 * default (active, default access). Server endpoints behind each one call
 * `builtinAllowed()`.
 */
export interface BuiltinBulkAction {
  key: string
  label: string
  summary: string
  surfaces: BulkSurface[]
  variant: 'default' | 'danger'
  defaultAccess: BulkActionAccess
  /** Access cannot be widened (record merge is admin-only by construction). */
  lockedAccess?: boolean
}
export const BUILTIN_BULK_ACTIONS: BuiltinBulkAction[] = [
  {
    key: 'update-field',
    label: 'Update Field',
    summary: 'Set one field to one value on every selected record',
    // Worklists too (army 11 N11) — one collection's records at a time.
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'transition',
    label: 'Transition',
    summary: 'Run a pipeline transition on every selected record',
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'message',
    label: 'Message…',
    summary: 'Notify the owners / creators of the selected records',
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'compare',
    label: 'Compare',
    summary: 'Side-by-side field comparison of 2–3 records',
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'merge',
    label: 'Merge…',
    summary: 'Merge two duplicate records into one (admins)',
    surfaces: ['browser'],
    variant: 'default',
    defaultAccess: { mode: 'admin' },
    lockedAccess: true
  },
  {
    key: 'recipes',
    label: 'Saved recipes',
    summary: 'Personal / shared saved bulk-update and transition recipes',
    surfaces: ['browser'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'delete',
    label: 'Delete',
    summary: 'Move the selected records to the trash',
    surfaces: ['browser'],
    variant: 'danger',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'push',
    label: 'Push…',
    summary:
      'Run a registered push (an item action such as "Push to <partner>") on every selected record',
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'retry-push',
    label: 'Retry failed pushes',
    summary: "Re-send each selected record's latest failed push, partner by partner",
    surfaces: ['browser', 'queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'claim',
    label: 'Claim',
    summary: 'Claim the selected queue items for yourself',
    surfaces: ['queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  },
  {
    key: 'release',
    label: 'Release',
    summary: 'Release your claim on the selected queue items',
    surfaces: ['queue'],
    variant: 'default',
    defaultAccess: { mode: 'everyone' }
  }
]
export const BUILTIN_KEYS = new Set(BUILTIN_BULK_ACTIONS.map((b) => b.key))

export interface BulkActionRow {
  id: number
  collection: string
  key: string
  label: string
  icon: string | null
  variant: 'default' | 'danger'
  kind: BulkActionKind | 'builtin'
  config: Record<string, unknown>
  guard: GuardRule[] | null
  access: BulkActionAccess
  require_reason: boolean
  confirm_text: string | null
  is_active: boolean
  sort: number
  created_by: string | null
  created_at: string | Date | null
}

/** The shape both surfaces render — DB rows and extension defs alike. */
export interface AvailableBulkAction {
  key: string
  source: 'db' | 'extension' | 'builtin'
  collection: string | null
  label: string
  icon: string | null
  variant: 'default' | 'danger'
  kind: BulkActionKind | 'extension' | 'builtin'
  require_reason: boolean
  confirm_text: string | null
  guard: GuardRule[] | null
  access: BulkActionAccess
  /** Human summary of what the action does (editor lists + hover text). */
  summary: string
  /** Built-ins only: which bars render it. */
  surfaces?: BulkSurface[]
  /** Registry actions: also a button in the record header, beside the
   *  record's transitions (config.header). */
  header?: boolean
}

/** A built-in with its per-collection override state (editor rows). */
export interface BuiltinState extends BuiltinBulkAction {
  collection: string
  override_id: number | null
  is_active: boolean
  access: BulkActionAccess
}

export const BULK_ACTION_KINDS: BulkActionKind[] = ['update_fields', 'transition']
export const GUARD_OPS = ['eq', 'neq', 'null', 'nnull', 'in', 'nin']
export const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/

export function normalizeAccess(raw: unknown): BulkActionAccess {
  const a = parseJsonLoose<Partial<BulkActionAccess>>(raw)
  const mode = a?.mode === 'admin' || a?.mode === 'roles' ? a.mode : 'everyone'
  const role_ids =
    mode === 'roles' && Array.isArray(a?.role_ids)
      ? [
          ...new Set(
            a!.role_ids.filter((r): r is string => typeof r === 'string' && r.trim() !== '')
          )
        ]
      : []
  return mode === 'roles' ? { mode, role_ids } : { mode }
}

export function normalizeGuard(raw: unknown): GuardRule[] | null {
  const rules = parseJsonLoose<GuardRule[]>(raw)
  if (!Array.isArray(rules)) return null
  const out = rules.filter(
    (r) =>
      r &&
      typeof r.field === 'string' &&
      r.field.trim() !== '' &&
      typeof r.op === 'string' &&
      GUARD_OPS.includes(r.op)
  )
  return out.length > 0 ? out : null
}

export function formatRow(row: Record<string, unknown>): BulkActionRow {
  return {
    id: Number(row.id),
    collection: String(row.collection),
    key: String(row.key),
    label: String(row.label),
    icon: (row.icon as string | null) ?? null,
    variant: row.variant === 'danger' ? 'danger' : 'default',
    kind:
      row.kind === 'transition'
        ? 'transition'
        : row.kind === 'builtin'
          ? 'builtin'
          : 'update_fields',
    config: parseJsonLoose<Record<string, unknown>>(row.config) ?? {},
    guard: normalizeGuard(row.guard),
    access: normalizeAccess(row.access),
    require_reason: coerceBool(row.require_reason),
    confirm_text: (row.confirm_text as string | null) ?? null,
    is_active: coerceBool(row.is_active),
    sort: Number(row.sort ?? 0),
    created_by: (row.created_by as string | null) ?? null,
    created_at: (row.created_at as string | Date | null) ?? null
  }
}

/** A field as people read it: its label, else its name in words ("is_on_hold"
 *  → "On hold") — a tooltip never shows a column name (Rob 2026-10-26). */
export function fieldWords(field: string, label?: string | null): string {
  const l = String(label ?? '').trim()
  if (l) return l
  const words = field
    .replace(/^(is|has)_/, '')
    .replace(/_/g, ' ')
    .trim()
  return words ? words[0].toUpperCase() + words.slice(1) : field
}

function valueWords(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'empty'
  if (v === true || v === 'true') return 'Yes'
  if (v === false || v === 'false') return 'No'
  if (v === '{{reason}}') return 'the reason you give'
  return String(v)
}

const isBoolWant = (v: unknown) =>
  v === true || v === false || v === 'true' || v === 'false' || v === 1 || v === 0

/**
 * Why a record is skipped because the action's guard does not hold, in the
 * words a person reads on the bulk preview and the row toast (army 11 N7:
 * "nothing to change (guard not met)" was engine talk). A yes/no field reads
 * "already on hold" / "not on hold"; any other field is named, never its raw
 * value (it may be a link id or an enum key).
 */
export function guardMissReason(rule: GuardRule, label?: string | null): string {
  const named = String(label ?? '').trim()
  const words = fieldWords(rule.field, label)
  const lower = named ? words : words.toLowerCase()
  const want = rule.value
  if (isBoolWant(want)) {
    const yes = want === true || want === 'true' || want === 1
    if (rule.op === 'neq') return yes ? `already ${lower}` : `not ${lower}`
    if (rule.op === 'eq') return yes ? `not ${lower}` : `already ${lower}`
  }
  if (rule.op === 'null') return `${words} is already filled in`
  if (rule.op === 'nnull') return `${words} is empty`
  return `does not apply to this record’s ${words}`
}

/** What an action does, in plain words (lists, hover text). */
export function summarize(
  kind: BulkActionKind | 'builtin',
  config: Record<string, unknown>,
  labels: Record<string, string | null | undefined> = {}
): string {
  if (kind === 'builtin') return 'Built-in'
  if (kind === 'transition') return `Runs the “${String(config.transition_label ?? '')}” step`
  const set = (config.set as Record<string, unknown> | undefined) ?? {}
  const parts = Object.entries(set).map(([k, v]) =>
    v === null || v === ''
      ? `clears ${fieldWords(k, labels[k])}`
      : `sets ${fieldWords(k, labels[k])} to ${valueWords(v)}`
  )
  if (!parts.length) return 'Changes fields'
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]
  return text[0].toUpperCase() + text.slice(1)
}

/**
 * Does this request's user pass the action's access rule? (Admins always do.) A `perm:<key>`
 * entry in role_ids admits holders of that key: `permissions` = the caller's keys
 * (accessPermissions); absent = holds none. An empty role list stays admins only.
 */
export function accessAllows(
  access: BulkActionAccess,
  req: FastifyRequest,
  permissions?: ReadonlySet<string> | null
): boolean {
  if (req.isAdmin) return true
  if (access.mode === 'everyone') return true
  if (access.mode === 'admin') return false
  return roleListMatches(
    access.role_ids ?? [],
    { role: req.user?.role ?? null, isAdmin: false, permissions },
    false
  )
}

/** The caller's keys, read only when one of these access rules names a permission. */
export function accessPermissions(
  accesses: BulkActionAccess[],
  req: FastifyRequest
): Promise<ReadonlySet<string>> {
  if (req.isAdmin) return Promise.resolve(new Set())
  return permissionsForLists(
    req.user,
    accesses.map((a) => (a.mode === 'roles' ? a.role_ids : null)),
    req
  )
}

/** accessAllows for one rule, reading the caller's keys when it names a permission. */
export async function accessAllowsFor(
  access: BulkActionAccess,
  req: FastifyRequest
): Promise<boolean> {
  return accessAllows(access, req, await accessPermissions([access], req))
}

/** Custom (non-builtin) definitions for a collection, in order. */
export async function listDefinitions(collection: string): Promise<BulkActionRow[]> {
  const rows = await db('nivaro_bulk_actions')
    .where({ collection })
    .whereNot({ kind: 'builtin' })
    .orderBy([
      { column: 'sort', order: 'asc' },
      { column: 'id', order: 'asc' }
    ])
    .select('*')
  return rows.map((r) => formatRow(r as Record<string, unknown>))
}

/** Built-ins with this collection's override state applied. */
export async function listBuiltins(collection: string): Promise<BuiltinState[]> {
  const rows = (await db('nivaro_bulk_actions')
    .where({ collection, kind: 'builtin' })
    .select('*')) as Array<Record<string, unknown>>
  return BUILTIN_BULK_ACTIONS.map((b) => {
    const o = rows.find((r) => String(r.key) === b.key)
    return {
      ...b,
      collection,
      override_id: o ? Number(o.id) : null,
      is_active: o ? coerceBool(o.is_active) : true,
      access: b.lockedAccess ? b.defaultAccess : o ? normalizeAccess(o.access) : b.defaultAccess
    }
  })
}

/** Upsert a built-in's override (access / active) for a collection. */
export async function setBuiltin(
  collection: string,
  key: string,
  patch: { access?: unknown; is_active?: unknown },
  userId: string | null
): Promise<BuiltinState> {
  const b = BUILTIN_BULK_ACTIONS.find((x) => x.key === key)
  if (!b) throw new Error(`Unknown built-in bulk action "${key}"`)
  const existing = await db('nivaro_bulk_actions')
    .where({ collection, key, kind: 'builtin' })
    .first()
  const next: Record<string, unknown> = {}
  if ('access' in patch && !b.lockedAccess)
    next.access = JSON.stringify(normalizeAccess(patch.access))
  if ('is_active' in patch) next.is_active = patch.is_active !== false
  if (existing) {
    if (Object.keys(next).length)
      await db('nivaro_bulk_actions').where({ id: existing.id }).update(next)
  } else {
    await db('nivaro_bulk_actions').insert({
      collection,
      key,
      label: b.label,
      variant: b.variant,
      kind: 'builtin',
      config: '{}',
      guard: null,
      access: (next.access as string | undefined) ?? JSON.stringify(b.defaultAccess),
      require_reason: false,
      confirm_text: null,
      is_active: 'is_active' in next ? (next.is_active as boolean) : true,
      sort: 1000 + BUILTIN_BULK_ACTIONS.indexOf(b),
      created_by: userId
    })
  }
  const all = await listBuiltins(collection)
  return all.find((x) => x.key === key) as BuiltinState
}

/**
 * May this request use a built-in bar operation on the collection? Used by
 * the endpoints behind them (bulk-update/-delete/-transition, message,
 * queue claim/release) so a switched-off or restricted built-in cannot be
 * driven from a stale client. Unknown key = allowed (nothing to restrict).
 */
/** core.records.bulk_delete (every role on day one); admins always. Also asked by GraphQL
 *  delete_<collection>_items. */
export async function holdsBulkDelete(req: FastifyRequest): Promise<boolean> {
  if (req.isAdmin === true) return true
  const { hasPermission } = await import('./special-permissions.js')
  const { RECORDS_BULK_DELETE } = await import('./core-permissions/records-workflow.js')
  return hasPermission(req.user, RECORDS_BULK_DELETE, req).catch(() => false)
}

export async function builtinAllowed(
  collection: string,
  key: string,
  req: FastifyRequest
): Promise<boolean> {
  const b = BUILTIN_BULK_ACTIONS.find((x) => x.key === key)
  if (!b) return true
  // Special permission core.records.bulk_delete (every role on day one): taken away = no bulk
  // Delete for that person, whatever the list's own access says. Each record is still judged.
  if (key === 'delete' && !(await holdsBulkDelete(req))) return false
  const o = (await db('nivaro_bulk_actions')
    .where({ collection, key, kind: 'builtin' })
    .first('is_active', 'access')) as Record<string, unknown> | undefined
  if (o && !coerceBool(o.is_active)) return req.isAdmin === true
  const access = b.lockedAccess ? b.defaultAccess : o ? normalizeAccess(o.access) : b.defaultAccess
  if (await accessAllowsFor(access, req)) return true
  // Special permission core.records.bulk_edit: Update field and Transition where the collection
  // keeps them for administrators or named roles (never a switched-off one, above). Each record
  // is still judged as the caller by the route (access, edit locks, transition rules).
  return BULK_EDIT_KEYS.has(key) && (await holdsBulkEdit(req))
}

/** The built-ins "Bulk edit from lists" (core.records.bulk_edit) opens. */
const BULK_EDIT_KEYS: ReadonlySet<string> = new Set(['update-field', 'transition'])

async function holdsBulkEdit(req: FastifyRequest): Promise<boolean> {
  if (req.isAdmin === true) return true
  const { hasPermission } = await import('./special-permissions.js')
  const { RECORDS_BULK_EDIT } = await import('./core-permissions/admin-abilities.js')
  return hasPermission(req.user, RECORDS_BULK_EDIT, req).catch(() => false)
}

function fromExtension(def: BulkActionDef, collection: string): AvailableBulkAction {
  return {
    key: def.id,
    source: 'extension',
    collection,
    label: def.label,
    icon: def.icon ?? null,
    variant: def.variant === 'danger' ? 'danger' : 'default',
    kind: 'extension',
    require_reason: def.require_reason === true,
    confirm_text: def.confirm ?? null,
    guard: null,
    access: normalizeAccess(def.access),
    summary: 'Extension action'
  }
}

function fromRow(
  row: BulkActionRow,
  labels: Record<string, string | null | undefined> = {}
): AvailableBulkAction {
  return {
    key: row.key,
    source: 'db',
    collection: row.collection,
    label: row.label,
    icon: row.icon,
    variant: row.variant,
    kind: row.kind,
    require_reason: row.require_reason,
    confirm_text: row.confirm_text,
    guard: row.guard,
    access: row.access,
    summary: summarize(row.kind, row.config, labels),
    header: row.config?.header === true
  }
}

function fromBuiltin(b: BuiltinState): AvailableBulkAction {
  return {
    key: b.key,
    source: 'builtin',
    collection: b.collection,
    label: b.label,
    icon: null,
    variant: b.variant,
    kind: 'builtin',
    require_reason: false,
    confirm_text: null,
    guard: null,
    access: b.access,
    summary: b.summary,
    surfaces: b.surfaces
  }
}

/** Every ACTIVE action for the collection, no access filter (editor pickers):
 *  built-ins first, then custom definitions, then extension actions. */
export async function listAllForCollection(collection: string): Promise<AvailableBulkAction[]> {
  const [rows, builtins, fields] = await Promise.all([
    listDefinitions(collection),
    listBuiltins(collection),
    (
      db('nivaro_fields').where({ collection }).select('field', 'label') as Promise<
        Array<{ field: string; label: string | null }>
      >
    ).catch(() => [] as Array<{ field: string; label: string | null }>)
  ])
  const labels = Object.fromEntries(fields.map((f) => [f.field, f.label ?? null]))
  const ext = bulkActionRegistry.list(collection).map((d) => fromExtension(d, collection))
  return [
    ...builtins.filter((b) => b.is_active).map(fromBuiltin),
    ...rows.filter((r) => r.is_active).map((r) => fromRow(r, labels)),
    ...ext
  ]
}

/** Active actions the CALLER may run for the collection (what the bars render). */
export async function listAvailable(
  collection: string,
  req: FastifyRequest
): Promise<AvailableBulkAction[]> {
  if (!req.isAdmin && !(await can(req.user as User, 'update', collection))) return []
  const all = await listAllForCollection(collection)
  const permissions = await accessPermissions(
    all.map((a) => a.access),
    req
  )
  const bulkEdit = all.some(
    (a) =>
      a.kind === 'builtin' && BULK_EDIT_KEYS.has(a.key) && !accessAllows(a.access, req, permissions)
  )
    ? await holdsBulkEdit(req)
    : false
  const shown = all.filter(
    (a) =>
      accessAllows(a.access, req, permissions) ||
      (bulkEdit && a.kind === 'builtin' && BULK_EDIT_KEYS.has(a.key))
  )
  // core.records.bulk_delete taken away: the built-in Delete is not offered (builtinAllowed refuses).
  if (
    shown.some((a) => a.kind === 'builtin' && a.key === 'delete') &&
    !(await holdsBulkDelete(req))
  )
    return shown.filter((a) => !(a.kind === 'builtin' && a.key === 'delete'))
  return shown
}

/** Manual (non-auto) transition labels on the collection's bound template. */
export async function transitionLabelsFor(collection: string): Promise<string[]> {
  const binding = await db('nivaro_workflow_bindings').where({ collection }).first('template')
  if (!binding) return []
  const rows = await db('nivaro_workflow_transitions')
    .where({ template: binding.template })
    .orderBy('sort', 'asc')
    .select('label', 'auto_trigger')
  const out: string[] = []
  for (const r of rows) {
    if (coerceBool(r.auto_trigger)) continue
    const l = String(r.label ?? '').trim()
    if (l && !out.includes(l)) out.push(l)
  }
  return out
}

// A leaf module (activity-undo.ts judges "changed since" with it, without this file's graph).
export { valueUnchanged }

export interface BulkRunResult {
  succeeded: number
  failed: number
  skipped: number
  errors: Array<{ item: string; label?: string; error: string }>
  skipped_items: string[]
  /** #1/#18 — per-record verdict (dry run and real run alike). */
  outcomes: Array<{
    item: string
    /** The record's friendly id ("MM26-81441") when it has one — what lists name it by. */
    label?: string
    outcome: 'change' | 'skip' | 'fail'
    reason?: string
  }>
}

/** Run a DB-defined action over ids as the requesting user. */
export async function runDefinition(
  def: BulkActionRow,
  ids: Array<string | number>,
  reason: string | null,
  req: FastifyRequest,
  opts: { dryRun?: boolean; progress?: unknown } = {}
): Promise<BulkRunResult> {
  const { readOne, updateOne } = await import('./items.js')
  const { openBulkRowProgress } = await import('./live-progress.js')
  const user = req.user as User
  const dryRun = !!opts.dryRun
  const result: BulkRunResult = {
    succeeded: 0,
    failed: 0,
    skipped: 0,
    errors: [],
    skipped_items: [],
    outcomes: []
  }
  // Friendly ids read off each record as it is judged (army 11 N7: lists name
  // records "MM26-81441", never by row id).
  const labels = new Map<string, string>()
  const labelOf = (item: string) => {
    const l = labels.get(item)
    return l ? { label: l } : {}
  }
  const friendlyField = await import('./workflow-transitions.js')
    .then((m) => m.friendlyIdField(def.collection))
    .catch(() => null)
  const skip = (item: string, why: string) => {
    result.skipped++
    result.skipped_items.push(item)
    result.outcomes.push({ item, ...labelOf(item), outcome: 'skip', reason: why })
  }
  const fail = (item: string, why: string) => {
    result.failed++
    result.errors.push({ item, ...labelOf(item), error: why })
    result.outcomes.push({ item, ...labelOf(item), outcome: 'fail', reason: why })
  }
  const collection = def.collection
  // Field labels for the plain skip reasons, read once per run when needed.
  let labelsP: Promise<Record<string, string | null>> | null = null
  const fieldLabels = () =>
    (labelsP ??= (
      db('nivaro_fields').where({ collection }).select('field', 'label') as Promise<
        Array<{ field: string; label: string | null }>
      >
    )
      .then(
        (rows): Record<string, string | null> =>
          Object.fromEntries(rows.map((r) => [r.field, r.label ?? null]))
      )
      .catch((): Record<string, string | null> => ({})))

  // Transition kind: resolve the template's transitions ONCE; the per-record
  // pick depends on the record's current state.
  let candidates: WorkflowTransition[] = []
  if (def.kind === 'transition') {
    const binding = await db('nivaro_workflow_bindings').where({ collection }).first('template')
    if (!binding) throw new Error(`${collection} has no pipeline bound — cannot run a transition`)
    const label = String(def.config.transition_label ?? '').trim()
    candidates = (await db('nivaro_workflow_transitions')
      .where({ template: binding.template })
      .orderBy('sort', 'asc')
      .select('*')) as WorkflowTransition[]
    candidates = candidates.filter(
      (t) =>
        String(t.label ?? '').trim() === label &&
        !coerceBool((t as { auto_trigger?: unknown }).auto_trigger)
    )
    if (candidates.length === 0)
      throw new Error(`No transition labelled "${label}" on the ${collection} pipeline`)
  }

  const rp = openBulkRowProgress(opts.dryRun ? null : opts.progress, user?.id, () => ({
    ok: result.succeeded,
    failed: result.failed,
    skipped: result.skipped,
    reason: result.errors[result.errors.length - 1]?.error ?? null
  }))
  for (const rawId of ids) {
    const item = String(rawId)
    rp.next(item)
    try {
      const record = (await readOne(user, collection, item).catch(() => null)) as Record<
        string,
        unknown
      > | null
      if (!record) {
        fail(item, 'Record not found or not readable')
        continue
      }
      if (friendlyField) {
        const v = record[friendlyField]
        if (v != null && typeof v !== 'object' && String(v).trim())
          labels.set(item, String(v).trim())
      }
      const missed = firstFailingRule(def.guard, record)
      if (missed) {
        skip(item, guardMissReason(missed, (await fieldLabels())[missed.field]))
        continue
      }

      if (def.kind === 'update_fields') {
        const set = (def.config.set as Record<string, unknown> | undefined) ?? {}
        const ctx = { ...record, reason: reason ?? '' }
        const payload: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(set)) {
          payload[k] = typeof v === 'string' ? renderTemplate(v, ctx) : v
        }
        if (Object.keys(payload).length === 0)
          throw new Error('The action has no fields configured')
        // Already at every target value (an on-hold record in an "On hold"
        // selection): leave it alone — no write, no reason on its history.
        if (Object.keys(payload).every((k) => valueUnchanged(record[k], payload[k]))) {
          skip(item, 'already there')
          continue
        }
        if (reason) payload._change_reason = reason
        if (!dryRun) await updateOne(user, collection, item, payload, req)
        result.succeeded++
        result.outcomes.push({
          item,
          ...labelOf(item),
          outcome: 'change',
          reason: Object.keys(payload)
            .filter((k) => !k.startsWith('_'))
            .map((k) => `${k} → ${payload[k] == null ? '∅' : String(payload[k])}`)
            .join(', ')
        })
        continue
      }

      // ── transition ──
      const instance = (await db('nivaro_workflow_instances')
        .where({ collection, item })
        .first()) as WorkflowInstance | undefined
      if (!instance) {
        skip(item, 'no pipeline instance')
        continue
      }
      const transition = candidates.find(
        (t) =>
          t.from_state === null ||
          String(t.from_state).toUpperCase() === String(instance.current_state ?? '').toUpperCase()
      )
      if (!transition) {
        skip(item, 'no such transition from its current state')
        continue
      }
      if (instance.completed_at) {
        const escapes =
          String(transition.from_state ?? '').toUpperCase() ===
          String(instance.current_state ?? '').toUpperCase()
        if (!escapes) {
          skip(item, 'already completed')
          continue
        }
      }
      // A move only admins run from where the record sits (the edit lock's
      // admin-only tier): the single-item route's gate, per record.
      const adminOnly = await adminOnlyTransitionRefusal({
        isAdmin: !!req.isAdmin,
        collection,
        item,
        transitionId: String(transition.id),
        user: req.user
      })
      if (adminOnly) {
        fail(item, String(adminOnly.body.error ?? 'Only administrators can make this move here.'))
        continue
      }
      const vetoed = await registeredTransitionRefusal({
        collection,
        item,
        transitionId: String(transition.id),
        fromState: instance.current_state,
        toState: transition.to_state ?? null,
        user: req.user,
        isAdmin: !!req.isAdmin
      })
      if (vetoed) {
        fail(item, String(vetoed.body.error ?? 'This move is not allowed right now.'))
        continue
      }
      if (!req.isAdmin && transition.required_roles) {
        const roles = parseJson(transition.required_roles) as string[] | null
        if (roles && roles.length > 0) {
          const userRole = req.user?.role ?? null
          const permissions = await permissionsForLists(req.user, [roles], req)
          if (!roleListMatches(roles, { role: userRole, isAdmin: false, permissions }, true)) {
            fail(item, roleMessage(transition.label ?? null, await roleNames(roles)))
            continue
          }
        }
      }
      // Owner-only (#794): the single-item route's gate, per record (open_when
      // included — checkTransitionOwner judges it).
      if (
        !req.isAdmin &&
        coerceBool(transition.require_owner) &&
        !(await holdsForceMove(req.user))
      ) {
        const owner = req.user
          ? await checkTransitionOwner({
              user: req.user,
              isAdmin: false,
              collection,
              item,
              instanceId: String(instance.id),
              allowCreator: coerceBool(transition.allow_creator),
              openWhen: (transition as { open_when?: unknown }).open_when ?? null
            })
          : { allowed: false, message: 'Only the owner of the current step can make this move.' }
        if (!owner.allowed) {
          fail(item, owner.message)
          continue
        }
      }
      // A move marked "note required" needs the bulk reason as its note.
      if (commentMissing(transition as { comment_mode?: string | null }, reason)) {
        fail(item, 'A note is required for this move')
        continue
      }
      if (transition.requirements) {
        const blocking = await evaluateTransitionRequirements(
          db,
          transition.requirements,
          item,
          req.log,
          collection
        )
        if (blocking) {
          fail(item, 'Transition requirements not met (open the record)')
          continue
        }
      }
      const condRaw = (transition as { condition_rules?: string | null }).condition_rules
      if (condRaw) {
        const conditionRecord = await fetchRecordForConditions(collection, item, [condRaw])
        const failedRules = unmetConditionRules(condRaw, conditionRecord)
        if (failedRules.length > 0) {
          const unmet = await visibleUnmetRules(req.user, !!req.isAdmin, collection, failedRules)
          fail(item, conditionsMessage(transition.label ?? null, unmet))
          continue
        }
      }
      if (dryRun) {
        result.succeeded++
        result.outcomes.push({
          item,
          ...labelOf(item),
          outcome: 'change',
          reason: `${transition.label}`
        })
        continue
      }
      try {
        const applied = await applyTransition({
          instance: instance as unknown as Parameters<typeof applyTransition>[0]['instance'],
          transition: transition as unknown as Parameters<typeof applyTransition>[0]['transition'],
          userId: req.user?.id ?? null,
          comment: reason ?? null,
          source: 'manual'
        })
        await runAutoTransitions(collection, item)
        const toLabel = applied.newStateObj?.label ?? 'Unknown'
        await logActivity({
          action: 'pipeline-transition',
          collection,
          item,
          user: req.user?.id,
          req,
          comment: `→ ${toLabel} via ${transition.label} (bulk: ${def.label})${reason ? ` — "${reason}"` : ''}`
        })
        result.succeeded++
        result.outcomes.push({ item, ...labelOf(item), outcome: 'change', reason: `→ ${toLabel}` })
      } catch (err) {
        if (err instanceof TransitionBlockedError) {
          fail(item, err.message)
          continue
        }
        throw err
      }
    } catch (err) {
      fail(item, (err instanceof Error ? err.message : String(err)).slice(0, 300))
    }
  }
  rp.end()
  return result
}
