/**
 * ONE resolver for "can this person see / act on this record?" (#519).
 *
 * Role policy, RLS row filters and User Scopes decide what a person can SEE;
 * suspension, redaction, out-of-office and delegation decide whether they can
 * ACT; pipeline owners decide whether it is theirs to act on. access-explain
 * (one record, the denied panel), access-audit (thousands of stakeholder
 * pairs) and coverage-gaps (records nobody available owns) each assembled
 * those gates themselves, three slightly different ways. They now compile the
 * same gates from here, so they agree by construction:
 *
 *   compileAccessGates(user, collection) → the gates for one person
 *   visibleIds(gates, ids)               → which ids pass every gate (set-based)
 *   explainIds(gates, ids)               → per id, the gate(s) that hid it
 *   unavailabilityOf(userRow)            → can this person act at all
 *   canActOn(user, collection, id)       → the whole answer for one record
 *
 * Mirrors getUserScopeEnforcement's rules (reference-table skip, strict deny).
 */
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { qi } from '../db/sql-dialect.js'
import type { User } from '../types.js'
import { listPhrase, personName } from './access-words.js'
import { partnerWallOf, partnerWallSql } from './partner/wall.js'
import { applyRowFilter, can, getRowFilter } from './permissions.js'
import {
  applyScopeHops,
  dimensionScopesTable,
  getUserScopes,
  listScopeDimensions,
  resolveRecordDimensionIds,
  type ScopeDimension,
  type ScopeHop,
  scopeHopsFor
} from './user-scopes.js'

export interface AccessReason {
  type: 'permission' | 'not_found' | 'row_filter' | 'scope' | 'scope_strict' | 'unknown'
  message: string
  /** scope reasons: which dimension and what the user IS limited to. */
  dimension?: string
  dimension_label?: string
  allowed_values?: string[]
  /** scope reasons: the record's own values on that dimension (ids + labels). */
  record_ids?: string[]
  record_values?: string[]
  /** not_found: the trash row, admins only. */
  trash_id?: number
}

export interface ScopeGate {
  dimension: string
  label: string
  values: Array<string | number>
  hops: ScopeHop[]
  target: string
  displayField: string
}

export interface AccessGates {
  collection: string
  user: User
  /** Admin roles see everything; no gate applies. */
  bypass: boolean
  permitted: boolean
  rowFilter: unknown | null
  scopes: ScopeGate[]
  strict: { dimension: string; label: string } | null
  /** The partner wall on the collection's own id (null = an internal caller, no wall). A partner
   *  caller's gates never bypass; a denied wall is `permitted: false` with `1=0` here. Code that
   *  asks "does anything narrow this person here?" uses `gatesUnrestricted`, never the fields. */
  partner: { sql: string; bindings: unknown[] } | null
}

const CHUNK = 1500
const WALL_DENY = { sql: '1=0', bindings: [] as unknown[] }

/** The partner wall predicate on `collection`'s own id (never throws: a failure is `1=0`). */
async function partnerClauseFor(
  caller: Parameters<typeof partnerWallSql>[0],
  collection: string
): Promise<{ sql: string; bindings: unknown[] }> {
  try {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(collection)) return WALL_DENY
    return await partnerWallSql(
      caller,
      collection,
      `${qi(db as unknown as Knex, collection)}.${qi(db as unknown as Knex, 'id')}`,
      'read'
    )
  } catch {
    return WALL_DENY
  }
}

export { gatesUnrestricted } from './access-gates-open.js'

function applyPartner(q: Knex.QueryBuilder, gates: AccessGates): void {
  if (gates.partner) void q.whereRaw(gates.partner.sql, gates.partner.bindings as Knex.RawBinding[])
}

export async function compileAccessGates(
  user: User,
  collection: string,
  opts: { actingAdmin?: boolean } = {}
): Promise<AccessGates> {
  const base: AccessGates = {
    collection,
    user,
    bypass: false,
    permitted: true,
    rowFilter: null,
    scopes: [],
    strict: null,
    partner: null
  }
  // The partner wall first: an acting administrator never skips it. A denied wall (a partner
  // account that cannot be placed) sees nothing; a partner caller is kept to its rows below.
  const wall = await partnerWallOf(user)
  if (wall.kind === 'deny') {
    base.permitted = false
    base.partner = WALL_DENY
    return base
  }
  if (wall.kind === 'partner') base.partner = await partnerClauseFor(wall.caller, collection)
  // An acting administrator skips the role policy and row filters, but NOT
  // their own restrict-mode User Scopes (decision 2026-11-08): those bind
  // admins exactly like anyone else. No restriction = the old bypass.
  if (opts.actingAdmin && !base.partner && /^(nivaro_|directus_)/i.test(collection)) {
    // System tables answer to no User Scope (getUserScopeEnforcement's rule).
    base.bypass = true
    return base
  }
  if (!opts.actingAdmin) {
    base.permitted = await can(user, 'read', collection)
    if (!base.permitted) return base
    base.rowFilter = (await getRowFilter(user, 'read', collection)) ?? null
  }
  const restricts = (await getUserScopes(user.id)).filter(
    (s) => s.mode === 'restrict' && s.values.length > 0
  )
  if (restricts.length === 0) {
    base.bypass = !!opts.actingAdmin && !base.partner
    return base
  }
  const routed = await routeScopeGates(restricts, await listScopeDimensions(), collection)
  base.scopes = routed.scopes
  base.strict = routed.strict
  return base
}

/**
 * Which restrict-mode scopes reach one collection, and whether a strict one
 * that cannot reach it hides the collection outright. The ONE routing rule
 * (reference-table skip, strict deny): compileAccessGates runs it over a
 * person's real scopes, the access summary (#12) over a role's members'.
 */
export async function routeScopeGates(
  restricts: Array<{ dimension: string; values: Array<string | number> }>,
  dims: ScopeDimension[],
  collection: string
): Promise<{ scopes: ScopeGate[]; strict: { dimension: string; label: string } | null }> {
  const scopes: ScopeGate[] = []
  let strict: { dimension: string; label: string } | null = null
  const isReferenceTable = new Set(dims.map((d) => d.target_collection)).has(collection)
  for (const s of restricts) {
    const dim = dims.find((d) => d.name === s.dimension)
    if (!dim) continue
    if (isReferenceTable && !dimensionScopesTable(dim, collection)) continue
    const hops = await scopeHopsFor(dim, collection)
    if (!hops) {
      if (dim.strict && !strict) strict = { dimension: dim.name, label: dim.label }
      continue
    }
    scopes.push({
      dimension: dim.name,
      label: dim.label,
      values: s.values,
      hops,
      target: dim.target_collection,
      displayField: dim.display_field || 'name'
    })
  }
  return { scopes, strict }
}

function applyScope(q: Knex.QueryBuilder, collection: string, g: ScopeGate): void {
  if (g.hops.length === 0) void q.whereIn(`${collection}.id`, g.values as never)
  else applyScopeHops(q, collection, g.hops, g.values)
}

/** Every gate (row filter + routed scopes) on a query over the gates' own collection. */
export function applyAccessGates(q: Knex.QueryBuilder, gates: AccessGates): void {
  applyPartner(q, gates)
  if (gates.bypass) return
  if (gates.rowFilter) applyRowFilter(q, gates.rowFilter as never, gates.user)
  for (const g of gates.scopes) applyScope(q, gates.collection, g)
}

async function passing(
  collection: string,
  ids: string[],
  apply: (q: Knex.QueryBuilder) => void
): Promise<Set<string>> {
  const out = new Set<string>()
  for (let i = 0; i < ids.length; i += CHUNK) {
    const q = db(collection).whereIn(`${collection}.id`, ids.slice(i, i + CHUNK))
    apply(q)
    for (const r of (await q.select(`${collection}.id`)) as Array<{ id: unknown }>)
      out.add(String(r.id))
  }
  return out
}

/** The ids (of those given) that pass EVERY gate — what the person can see. */
export async function visibleIds(gates: AccessGates, ids: string[]): Promise<Set<string>> {
  if (gates.bypass && !gates.partner) return new Set(ids)
  if (!gates.permitted || gates.strict) return new Set()
  if (!gates.partner && !gates.rowFilter && gates.scopes.length === 0) return new Set(ids)
  return passing(gates.collection, ids, (q) => {
    applyPartner(q, gates)
    if (gates.bypass) return
    if (gates.rowFilter) applyRowFilter(q, gates.rowFilter as never, gates.user)
    for (const g of gates.scopes) applyScope(q, gates.collection, g)
  })
}

/**
 * How many rows of the collection pass every gate — one COUNT with the row
 * filter and every routed scope applied (the person-access summary, #1959).
 * Null when the count itself fails (a broken route must not read as zero).
 */
export async function countVisible(gates: AccessGates): Promise<number | null> {
  if (!gates.bypass && (!gates.permitted || gates.strict)) return 0
  try {
    const q = db(gates.collection)
    applyPartner(q, gates)
    if (!gates.bypass) {
      if (gates.rowFilter) applyRowFilter(q, gates.rowFilter as never, gates.user)
      for (const g of gates.scopes) applyScope(q, gates.collection, g)
    }
    const row = (await q.count({ n: '*' }).first()) as { n: number | string } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return null
  }
}

async function labelsFor(
  target: string,
  displayField: string,
  ids: string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (ids.length === 0) return out
  try {
    const rows = (await db(target)
      .whereIn('id', ids as never)
      .select('id', db.raw('?? as label', [displayField]))) as Array<{
      id: unknown
      label: unknown
    }>
    for (const r of rows) out.set(String(r.id), String(r.label ?? r.id))
  } catch {
    for (const id of ids) out.set(id, id)
  }
  return out
}

/**
 * Per id (of those NOT visible), the gate(s) that hid it — each gate re-run
 * ALONE over the hidden set, so a record excluded by two dimensions names both.
 */
export async function explainIds(
  gates: AccessGates,
  ids: string[]
): Promise<Map<string, AccessReason[]>> {
  const out = new Map<string, AccessReason[]>()
  if ((gates.bypass && !gates.partner) || ids.length === 0) return out
  const { collection } = gates
  for (const id of ids) out.set(id, [])
  if (gates.partner) {
    // Words only for staff tools: they never say why the record is walled, only that it is.
    const pass = await passing(collection, ids, (q) => applyPartner(q, gates))
    for (const id of ids)
      if (!pass.has(id))
        out.get(id)!.push({
          type: 'permission',
          message: 'This record is not shared with this partner organisation.'
        })
  }
  if (!gates.permitted) {
    for (const id of ids)
      out.get(id)!.push({
        type: 'permission',
        message: `The role has no permission to view ${collection.replace(/_/g, ' ')} records.`
      })
    return out
  }
  if (gates.strict) {
    for (const id of ids)
      out.get(id)!.push({
        type: 'scope_strict',
        dimension: gates.strict.dimension,
        dimension_label: gates.strict.label,
        message: `The ${gates.strict.label} access filter is strict and this collection has no ${gates.strict.label} link — all its records are hidden.`
      })
    return out
  }
  if (gates.rowFilter) {
    const pass = await passing(collection, ids, (q) =>
      applyRowFilter(q, gates.rowFilter as never, gates.user)
    )
    for (const id of ids)
      if (!pass.has(id))
        out.get(id)!.push({
          type: 'row_filter',
          message:
            'A row-level security rule on the role hides this record (it does not match the conditions the role is limited to).'
        })
  }
  for (const g of gates.scopes) {
    const pass = await passing(collection, ids, (q) => applyScope(q, collection, g))
    const failed = ids.filter((id) => !pass.has(id))
    if (failed.length === 0) continue
    const recVals = await resolveRecordDimensionIds(collection, failed, g.hops)
    const lookup = [
      ...new Set([...g.values.slice(0, 20).map(String), ...[...recVals.values()].flat()])
    ]
    const labels = await labelsFor(g.target, g.displayField, lookup)
    const allowed = g.values.slice(0, 20).map((v) => labels.get(String(v)) ?? String(v))
    for (const id of failed) {
      const recIds = recVals.get(id) ?? []
      const recordVals = recIds.slice(0, 10).map((v) => labels.get(v) ?? v)
      const recordSide =
        recordVals.length > 0
          ? `this record's ${g.label} is ${recordVals.join(', ')}`
          : `this record has no ${g.label} link`
      out.get(id)!.push({
        type: 'scope',
        dimension: g.dimension,
        dimension_label: g.label,
        allowed_values: allowed,
        record_ids: recIds,
        record_values: recordVals,
        message: `The ${g.label} access filter excludes this record — ${recordSide}, and access is limited to: ${allowed.join(', ') || '(none)'}.`
      })
    }
  }
  return out
}

// ── Can the person act at all ────────────────────────────────────────────────

export interface AvailabilityRow {
  status?: string | null
  is_redacted?: boolean | number | null
  is_out_of_office?: boolean | number | null
  delegate_id?: string | null
  delegate_expires_at?: Date | string | null
}

export type Unavailability = 'suspended' | 'inactive' | 'redacted' | 'ooo_no_delegate'

function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true'
}

/**
 * Null when the person can act. Judged AFTER delegation: a resolved owner who
 * is still out of office means no working delegate exists (resolution already
 * substituted one if it could) — that is the gap coverage-gaps reports.
 */
export function unavailabilityOf(u: AvailabilityRow): Unavailability | null {
  if (truthy(u.is_redacted)) return 'redacted'
  if (u.status === 'suspended') return 'suspended'
  if (u.status != null && u.status !== 'active') return 'inactive'
  if (truthy(u.is_out_of_office)) return 'ooo_no_delegate'
  return null
}

export const UNAVAILABLE_TEXT: Record<Unavailability, string> = {
  suspended: 'Their account is suspended.',
  inactive: 'Their account is not active.',
  redacted: 'Their account was redacted.',
  ooo_no_delegate: 'They are out of office with no working delegate.'
}

// ── The whole answer for one record ─────────────────────────────────────────

export interface ActVerdict {
  can_see: boolean
  can_update: boolean
  available: boolean
  unavailable_reason: Unavailability | null
  /** Resolved owner of the record's current pipeline state (after delegation). */
  is_owner: boolean | null
  state: string | null
  can_act: boolean
  reasons: AccessReason[]
  summary: string
  /** Names of the step's ASSIGNED owners — only when asked with
   *  `assignedOwnersOnly` (the owner-only move sentence names them; the
   *  record's Owners panel already shows the same people to its readers). */
  assigned_owners?: string[]
}

/** Is `userId` among the resolved owners of a step (case-insensitive ids —
 *  uniqueidentifiers come back upper-case, users carry either case). The
 *  owner list is AFTER delegation: an out-of-office owner's working delegate
 *  stands in their place, so the delegate passes and the absent owner does not. */
export function ownsStep(
  owners: Array<{ id: string | null | undefined }>,
  userId: string
): boolean {
  const me = String(userId).toUpperCase()
  return owners.some((o) => o.id != null && String(o.id).toUpperCase() === me)
}

export async function canActOn(
  user: User & AvailabilityRow,
  collection: string,
  id: string,
  opts: {
    actingAdmin?: boolean
    /** Judge ownership on THIS pipeline instance (the one a transition runs
     *  on) — completed or not — instead of the record's open instance. */
    instanceId?: string
    /** Owners as ASSIGNED (groups, instance owners, delegation) — without the
     *  binding's owner_fallback_field user. Owner-only transitions judge so. */
    assignedOwnersOnly?: boolean
  } = {}
): Promise<ActVerdict> {
  const gates = await compileAccessGates(user, collection, opts)
  const exists = !!(await db(collection)
    .where({ id })
    .first('id')
    .catch(() => null))
  const seen = exists ? (await visibleIds(gates, [id])).has(String(id)) : false
  const reasons = exists
    ? seen
      ? []
      : ((await explainIds(gates, [String(id)])).get(String(id)) ?? [])
    : [{ type: 'not_found' as const, message: 'This record does not exist.' }]
  const canUpdate = seen && (opts.actingAdmin || (await can(user, 'update', collection)))
  const unavailable = unavailabilityOf(user)

  let isOwner: boolean | null = null
  let state: string | null = null
  let assignedOwners: string[] | undefined
  const instQuery = db('nivaro_workflow_instances as i')
    .join('nivaro_workflow_states as s', 's.id', 'i.current_state')
    .where({ 'i.collection': collection, 'i.item': String(id) })
  if (opts.instanceId) instQuery.where('i.id', opts.instanceId)
  else instQuery.whereNull('i.completed_at')
  const inst = (await instQuery
    .first('i.id', 's.id as state_id', 's.label')
    .catch(() => undefined)) as { id: string; state_id: string; label: string } | undefined
  if (inst) {
    state = inst.label
    const { resolveStateOwnersBatch } = await import('./pipeline-engine.js')
    const owners = await resolveStateOwnersBatch(
      [{ key: 'x', stateId: inst.state_id, instanceId: inst.id, collection, itemId: String(id) }],
      db,
      { skipFallback: !!opts.assignedOwnersOnly }
    )
    isOwner = ownsStep(owners.get('x') ?? [], String(user.id))
    if (opts.assignedOwnersOnly) assignedOwners = (owners.get('x') ?? []).map(personName)
  }
  const canAct = seen && !!canUpdate && !unavailable
  const summary = !exists
    ? 'The record does not exist.'
    : !seen
      ? 'They cannot see this record.'
      : unavailable
        ? `They can see it but cannot act — ${UNAVAILABLE_TEXT[unavailable].toLowerCase()}`
        : !canUpdate
          ? 'They can see it but their role cannot change it.'
          : isOwner === false
            ? `They can act on it, but ${state} is not theirs — someone else owns this step.`
            : isOwner
              ? `They can act on it and own ${state}.`
              : 'They can act on it.'
  return {
    can_see: seen,
    can_update: !!canUpdate,
    available: !unavailable,
    unavailable_reason: unavailable,
    is_owner: isOwner,
    state,
    can_act: canAct,
    reasons,
    summary,
    ...(assignedOwners ? { assigned_owners: assignedOwners } : {})
  }
}

// ── Owner-only transitions (#794) ───────────────────────────────────────────

export const TRANSITION_OWNER_REQUIRED = 'TRANSITION_OWNER_REQUIRED'

/** Does an owner-only transition let this caller through? Admins always;
 *  anyone else only when canActOn found them among the current step's
 *  ASSIGNED owners (delegation applied; the binding's owner_fallback_field
 *  user is no owner here — it keeps the record in a queue, it does not
 *  approve). A record with no step to own (`is_owner` null) has nobody to be
 *  the owner — refused. With `allow_creator` on the transition the record's
 *  creator passes too. */
export function ownerOnlyAllows(
  isAdmin: boolean,
  verdict: Pick<ActVerdict, 'is_owner'> & { is_creator?: boolean | null },
  allowCreator = false
): boolean {
  if (isAdmin) return true
  if (verdict.is_owner === true) return true
  return allowCreator && verdict.is_creator === true
}

/** The record's creator column per collection — the same reading the
 *  dashboard feed uses (a `user-created` special, else user_created /
 *  creator / created_by). */
async function creatorColumnOf(collection: string): Promise<string | null> {
  const { creatorColumns } = await import('./dashboard-feed.js')
  return (await creatorColumns([collection])).get(collection) ?? null
}

/** item id (as given) → creator user id, for the ids that have one. */
export async function recordCreators(
  collection: string,
  ids: string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (ids.length === 0) return out
  const col = await creatorColumnOf(collection)
  if (!col) return out
  const { selectInChunks } = await import('./db-batch.js')
  const rows = (await selectInChunks([...new Set(ids)], 2000, (chunk) =>
    db(collection).whereIn('id', chunk).select('id', `${col} as creator`)
  )) as Array<{ id: unknown; creator: unknown }>
  const byId = new Map(rows.map((r) => [String(r.id).toLowerCase(), r.creator]))
  for (const id of ids) {
    const c = byId.get(String(id).toLowerCase())
    if (typeof c === 'string' && c.trim() !== '') out.set(id, c)
  }
  return out
}

export const sameUser = (a: unknown, b: unknown) =>
  a != null && b != null && String(a).toUpperCase() === String(b).toUpperCase()

/**
 * Why an owner-only move is refused — the words the refusal AND the record
 * page's disabled button both use (GET /pipelines/instance
 * `blocked_transitions`, services/blocked-moves.ts). `ownerNames` = the step's
 * ASSIGNED owners (the fallback queue person is not one): none → nobody owns
 * the step yet, so say who can still make the move; some → name them. Null
 * (not known) keeps the first sentence alone.
 */
export function ownerOnlyMessage(opts: {
  step: string | null
  allowCreator?: boolean
  ownerNames?: string[] | null
  /** The move's open_when in words (transition-open-when describeOpenWhen):
   *  anyone could make it while they hold — this record does not meet them. */
  openWhenWords?: string | null
}): string {
  const step = opts.step ?? 'the current step'
  const who = opts.allowCreator
    ? `the owner of ${step} or the person who created this record`
    : `the owner of ${step}`
  const first = opts.openWhenWords
    ? `Anyone can make this move while ${opts.openWhenWords} — this record does not meet that, so only ${who} can.`
    : `Only ${who} can make this move.`
  const names = opts.ownerNames
  if (!opts.step || !names) return first
  if (names.length === 0)
    return `${first} No one owns ${step} on this record yet — an administrator can make it, or ask to be made the owner.`
  return `${first} You don't own ${step} on this record — ${listPhrase(names)} ${names.length === 1 ? 'does' : 'do'}.`
}

/** The gate both manual transition paths run for a `require_owner` transition. */
export async function checkTransitionOwner(opts: {
  user: User
  isAdmin: boolean
  collection: string
  item: string
  instanceId: string
  /** The transition's allow_creator: the record's creator passes too. */
  allowCreator?: boolean
  /** The transition's open_when (raw column): while it holds for the record,
   *  anyone passes (transition-open-when.ts). Fails closed. */
  openWhen?: unknown
}): Promise<{
  allowed: boolean
  message: string
  is_owner: boolean
  is_creator: boolean
  /** Allowed only because the move's open_when holds. */
  open?: boolean
  /** The move has an open_when for this record that does not hold now. */
  open_when_unmet?: boolean
  /** The step judged (its label); null when the record has no open step. */
  step?: string | null
  /** The step's ASSIGNED owners by name ([] = nobody owns it yet). */
  owner_names?: string[] | null
}> {
  if (opts.isAdmin) return { allowed: true, message: '', is_owner: false, is_creator: false }
  let verdict: ActVerdict
  try {
    verdict = await canActOn(opts.user as User & AvailabilityRow, opts.collection, opts.item, {
      instanceId: opts.instanceId,
      assignedOwnersOnly: true
    })
  } catch {
    // An owner question that cannot be answered is a refusal, never a pass —
    // unless the move is open to anyone on this record right now: the lists
    // that offer moves ask open_when the same way, so the button they show
    // is never then refused here.
    if (opts.openWhen != null && opts.openWhen !== '') {
      const open = await settleOwnerVerdict(
        { ...opts, viewer: { user: opts.user, isAdmin: false } },
        { is_owner: false, state: null },
        false
      ).catch(() => null)
      if (open?.allowed) return open
    }
    return {
      allowed: false,
      message: 'Could not confirm you own the current step.',
      is_owner: false,
      is_creator: false
    }
  }
  let isCreator = false
  if (verdict.is_owner !== true) {
    // Asked only when it could change the answer: the instance read asks once
    // for every gated move on offer, some of which may allow the creator.
    const creator = await recordCreators(opts.collection, [String(opts.item)])
      .then((m) => m.get(String(opts.item)))
      .catch(() => undefined)
    isCreator = sameUser(creator, opts.user.id)
  }
  return settleOwnerVerdict(
    { ...opts, viewer: { user: opts.user, isAdmin: false } },
    verdict,
    isCreator
  )
}

/**
 * The owner-only answer once the owner verdict is known: owners (and the
 * creator on an allow_creator move) pass; anyone else passes only while the
 * move's open_when holds for the record right now (transition-open-when.ts,
 * fail closed). `deps` replace the open_when read and the step labels in tests.
 */
export async function settleOwnerVerdict(
  opts: {
    collection: string
    item: string
    instanceId: string
    allowCreator?: boolean
    openWhen?: unknown
    /** Who the refusal is said to: rules on fields they may not read are
     *  said as "a condition this record doesn't meet" (absent = all hidden
     *  but the step and addendum facts). */
    viewer?: { user?: User | null; isAdmin: boolean }
  },
  verdict: Pick<ActVerdict, 'is_owner' | 'state'> & { assigned_owners?: string[] | null },
  isCreator: boolean,
  deps: {
    holds?: (o: {
      collection: string
      item: string
      instanceId: string
      openWhen: unknown
    }) => Promise<boolean>
    stateLabels?: (instanceId: string) => Promise<Map<string, string>>
  } = {}
): Promise<{
  allowed: boolean
  message: string
  is_owner: boolean
  is_creator: boolean
  open?: boolean
  open_when_unmet?: boolean
  step?: string | null
  owner_names?: string[] | null
}> {
  const allowed = ownerOnlyAllows(false, { ...verdict, is_creator: isCreator }, !!opts.allowCreator)
  const ownerNames = verdict.assigned_owners ?? null
  const base = {
    is_owner: verdict.is_owner === true,
    is_creator: isCreator,
    step: verdict.state,
    owner_names: ownerNames
  }
  if (allowed) return { allowed: true, message: '', ...base }
  // Not an owner (or creator): the move may still be open to anyone while its
  // open_when holds for this record right now. Asked only here, so owners
  // never pay for the read.
  let openWhenWords: string | null = null
  if (opts.openWhen != null && opts.openWhen !== '') {
    const ow = await import('./transition-open-when.js')
    const rules = ow.openWhenRulesFor(opts.openWhen, opts.collection)
    if (rules) {
      const holds = deps.holds ?? ow.openWhenHoldsOn
      const open = await holds({
        collection: opts.collection,
        item: String(opts.item),
        instanceId: opts.instanceId,
        openWhen: opts.openWhen
      }).catch(() => false)
      if (open) return { allowed: true, message: '', ...base, open: true }
      const labels = await (deps.stateLabels ?? ow.stateLabelsOfInstance)(opts.instanceId).catch(
        () => new Map<string, string>()
      )
      // Judged against the instance's own step keys: a set the gate cannot
      // use (a step that is not there) is no "Anyone can make this move
      // while…" — the plain owner sentence stands.
      const usable = ow.openWhenRulesFor(opts.openWhen, opts.collection, new Set(labels.keys()))
      if (usable) {
        const canRead = await ow
          .ruleReadJudge(opts.viewer, opts.collection, usable)
          .catch(() => () => false)
        openWhenWords = ow.describeOpenWhen(usable, labels, canRead)
      }
    }
  }
  return {
    allowed: false,
    message: ownerOnlyMessage({
      step: verdict.state,
      allowCreator: !!opts.allowCreator,
      ownerNames,
      openWhenWords
    }),
    ...base,
    ...(openWhenWords ? { open_when_unmet: true } : {})
  }
}

/** Keep the transitions an owner-only verdict lets this caller run. `openIds`
 *  (upper-cased, transition-open-when openTransitionIds): owner-only moves
 *  whose open_when holds on this record — open to anyone. */
export function offeredToActor<
  T extends { id?: unknown; require_owner?: unknown; allow_creator?: unknown }
>(
  transitions: T[],
  actor: { is_owner: boolean; is_creator: boolean },
  openIds: Set<string> = new Set()
): T[] {
  const on = (v: unknown) => v === true || v === 1 || v === '1'
  return transitions.filter(
    (t) =>
      !on(t.require_owner) ||
      ownerOnlyAllows(false, actor, on(t.allow_creator)) ||
      openIds.has(String(t.id ?? '').toUpperCase())
  )
}

/** The owner-only moves this verdict refuses (owners/creators aside) that
 *  carry an open_when — the only ones worth a record read. */
export function movesToOpen<
  T extends { require_owner?: unknown; allow_creator?: unknown; open_when?: unknown }
>(transitions: T[], actor: { is_owner: boolean; is_creator: boolean }): T[] {
  const on = (v: unknown) => v === true || v === 1 || v === '1'
  return transitions.filter(
    (t) =>
      on(t.require_owner) &&
      !ownerOnlyAllows(false, actor, on(t.allow_creator)) &&
      t.open_when != null &&
      t.open_when !== ''
  )
}
