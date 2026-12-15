import { adminBaseUrl } from '../admin-base.js'
import { db } from '../db/index.js'
import { emitTrigger } from '../flows/registry.js'
import { hasColumn } from '../lib/column-probe.js'
import { actingForLabel, resolveOnBehalfOf } from './acting-for.js'
import { logActivity } from './activity.js'
import { registerAppKeyed } from './app-forget.js'
import { appKey, dropAppEntries } from './app-keyed.js'
import { buildApprovalBrief } from './approval-brief.js'
import { buildApprovalChain } from './approval-chain.js'
import { autoSweepWidth, runWithWidth } from './auto-sweep-width.js'
import {
  autoTransitionHeld,
  blockingPayloadHash,
  clearAutoFailures,
  recordAutoFailure
} from './auto-transition-memory.js'
import { ensureAutoWatch } from './auto-watch.js'
import { currentChain, withChainStep } from './chain.js'
import { chainFields } from './chain-columns.js'
import { noteCronProgress } from './cron-progress.js'
import { selectInChunks } from './db-batch.js'
import { latestPeopleComment } from './latest-comment.js'
import { buildRecordCard } from './mail-record-card.js'
import { originFields } from './note-authorship.js'
import {
  creatorActsInState,
  type GapStateRow,
  recordRequester,
  retireGapNotices
} from './owner-gap-notice.js'
import { activeOwnersOnly, nextSkipTransition, resolveStateOwners } from './pipeline-engine.js'
import {
  ADDENDUM_COLLECTION,
  addendumLabel,
  fetchPipelineRecord,
  loadAddendums,
  resolvePipelineSubject
} from './pipeline-subject.js'
import { syncMaterializedQueueItem } from './queue-materialization.js'
import { getLabels } from './queues.js'
import { announceAddendumChange, announceRecordAspect } from './record-events.js'
import { isSendBackMove } from './send-back-skips.js'
import { fireAfterMove } from './transition-after-move.js'
import { MACHINE_TRANSITION_COMMENT } from './transition-comment.js'
import {
  runsInBackground,
  type TransitionRunHandle,
  TransitionRunningError,
  takeTransitionRun
} from './transition-runs.js'
import { TRIGGER_SAFE } from './trigger-safe.js'
import { noteViewAsHistory } from './view-as-attribution.js'
import { runTransitionActions, TransitionBlockedError } from './workflow-actions.js'
import { evaluateConditionRules, fetchRecordForConditions } from './workflow-conditions.js'

export { isStartRow, writeStartHistory } from './instance-start.js'

// ─── Shared workflow transition engine ───────────────────────────────────────
// Houses the transition mutation chain (instance update, history, materialized
// queue sync, bound state-field mirror incl. state_field_map, activity) so the
// manual transition endpoint and the auto-transition engine share ONE
// implementation. Also owns skip-criteria target resolution (moved here from
// routes/pipelines.ts).

export interface WorkflowState {
  id: string
  template: string
  key: string
  label: string
  color: string | null
  is_initial: boolean | number
  is_terminal: boolean | number
  lock_record: boolean | number
  sort: number
  skip_criteria: string | null
  skip_if_no_owners: boolean | number
  stage_visibility: string | null
  /** The state's name for outside systems — migration 341. NULL = same as label. */
  external_label: string | null
}

export interface WorkflowTransition {
  id: string
  template: string
  from_state: string | null
  to_state: string
  label: string
  color: string | null
  required_roles: string | null
  actions: string | null
  auto_trigger: boolean | number
  sort: number
  group_label: string | null
  condition_rules: string | null
  requirements: string | null
  /** A plain sentence for mail / notifications; NULL = the label (migration 352). */
  notify_text?: string | null
  /** Only the current step's owner (or an admin) may run it (migration 397). */
  require_owner?: boolean | number | null
  /** With require_owner: the record's creator may run it too (migration 504). */
  allow_creator?: boolean | number | null
}

export interface WorkflowInstance {
  id: string
  template: string
  collection: string
  item: string
  current_state: string | null
  started_at: Date
  completed_at: Date | null
}

interface WorkflowBinding {
  id: number
  template: string
  collection: string
  state_field: string | null
  state_field_map: string | null
}

export type SkipOp = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'notin'

export interface SkipCriteria {
  mode?: 'all' | 'any'
  conditions: Array<{
    type: 'no_owners' | 'field_compare' | 'field_empty' | 'field_nonempty' | 'lookup_compare'
    field?: string
    op?: SkipOp
    value?: unknown
    // lookup_compare: query another collection and compare a record value
    // against a column of the matched rows (approval-threshold pattern).
    collection?: string
    filters?: Array<{ column: string; value?: unknown; record_field?: string; op?: 'eq' | 'in' }>
    compare_column?: string
    record_field?: string
    match?: 'any' | 'all'
  }>
}

export function coerceBool(val: unknown): boolean {
  return val === true || val === 1 || val === '1'
}

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

export function evalFilterOp(op: SkipOp, recordVal: unknown, value: unknown): boolean {
  switch (op) {
    case 'eq':
      return recordVal === value
    case 'neq':
      return recordVal !== value
    case 'lt':
      return Number(recordVal) < Number(value)
    case 'lte':
      return Number(recordVal) <= Number(value)
    case 'gt':
      return Number(recordVal) > Number(value)
    case 'gte':
      return Number(recordVal) >= Number(value)
    case 'in':
      return Array.isArray(value) && value.includes(recordVal)
    case 'notin':
      return Array.isArray(value) && !value.includes(recordVal)
    default:
      return false
  }
}

/**
 * Resolve a record value for lookup_compare filters: plain column, dotted M2O
 * path (walked via nivaro_relations, up to 3 segments), or an M2M alias field
 * (returns the junction's related-id array).
 */
export async function resolveRecordValue(
  collection: string,
  record: Record<string, unknown>,
  path: string,
  itemId: string,
  database: typeof db
): Promise<unknown> {
  if (!path.includes('.')) {
    if (path in record) return record[path]
    // Not a physical column — try an M2M alias via nivaro_relations
    const rel = (await database('nivaro_relations')
      .where({ one_collection: collection, one_field: path })
      .whereNotNull('junction_field')
      .first()) as
      | { many_collection: string; many_field: string; junction_field: string }
      | undefined
    if (rel) {
      try {
        const rows = (await database(rel.many_collection)
          .where({ [rel.many_field]: itemId })
          .select(rel.junction_field)) as Array<Record<string, unknown>>
        return rows.map((r) => r[rel.junction_field]).filter((v) => v != null)
      } catch {
        return []
      }
    }
    return undefined
  }
  const { fetchRecordForConditions } = await import('./workflow-conditions.js')
  const resolved = await fetchRecordForConditions(collection, itemId, [
    JSON.stringify([{ field: path, op: 'nnull' }])
  ])
  return resolved[path]
}

/** Human phrase per skip op, used in skip-reason sentences. */
function opPhrase(op: SkipOp | undefined): string {
  switch (op) {
    case 'eq':
      return 'equals'
    case 'neq':
      return 'is not'
    case 'lt':
      return 'is below'
    case 'lte':
      return 'is at or below'
    case 'gt':
      return 'is above'
    case 'gte':
      return 'is at or above'
    case 'in':
      return 'is one of'
    case 'notin':
      return 'is not one of'
    default:
      return 'matches'
  }
}

function humanizeField(field: string | undefined): string {
  return (
    String(field ?? '')
      .replace(/\./g, ' › ')
      .replace(/_/g, ' ') || 'field'
  )
}

function fmtVal(v: unknown): string {
  if (v == null || v === '') return '(empty)'
  if (Array.isArray(v)) return v.map(fmtVal).join(', ')
  const n = Number(v)
  if (typeof v !== 'boolean' && v !== '' && Number.isFinite(n) && String(v).trim() !== '') {
    return n.toLocaleString('en-US')
  }
  return String(v)
}

async function evalLookupCompare(
  cond: SkipCriteria['conditions'][number],
  record: Record<string, unknown>,
  collection: string,
  itemId: string,
  database: typeof db
): Promise<{ matched: boolean; reason: string | null }> {
  const target = cond.collection
  if (!target || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target) || /^nivaro_/i.test(target)) {
    return { matched: false, reason: null }
  }
  if (!cond.compare_column || !cond.record_field || !cond.op) {
    return { matched: false, reason: null }
  }

  try {
    let q = database(target)
    for (const f of cond.filters ?? []) {
      if (!f?.column) continue
      const val =
        f.record_field != null
          ? await resolveRecordValue(collection, record, f.record_field, itemId, database)
          : f.value
      if (f.op === 'in' || Array.isArray(val)) {
        const list = Array.isArray(val) ? val : [val]
        if (list.length === 0) return { matched: false, reason: null }
        q = q.whereIn(f.column, list as never[])
      } else {
        if (val === undefined || val === null) return { matched: false, reason: null }
        q = q.where(f.column, val as never)
      }
    }
    const rows = (await q.select(cond.compare_column)) as Array<Record<string, unknown>>
    if (rows.length === 0) return { matched: false, reason: null }
    const recordVal = await resolveRecordValue(
      collection,
      record,
      cond.record_field,
      itemId,
      database
    )
    const checks = rows.map((r) =>
      evalFilterOp(cond.op as SkipOp, Number(recordVal), Number(r[cond.compare_column as string]))
    )
    const matched = cond.match === 'all' ? checks.every(Boolean) : checks.some(Boolean)
    const compareVals = [
      ...new Set(rows.map((r) => fmtVal(r[cond.compare_column as string])))
    ].slice(0, 5)
    const reason = matched
      ? `${humanizeField(cond.record_field)} (${fmtVal(recordVal)}) ${opPhrase(cond.op)} the ${humanizeField(cond.compare_column)} of ${compareVals.join(' / ')}`
      : null
    return { matched, reason }
  } catch {
    return { matched: false, reason: null }
  }
}

export interface SkipEvaluation {
  skipped: boolean
  /** Human-readable sentences for each criterion that contributed to the skip. */
  reasons: string[]
}

const NO_OWNERS_REASON = 'No owners resolve for this record'

/**
 * A skip rule's field value on the subject record: a plain column straight
 * off the row; a dotted relation path or an M2M alias through
 * resolveRecordValue. An array (M2M ids) compares by membership for eq/neq
 * in evalFilterOp's callers, so it is returned as is. Never throws.
 */
export async function skipFieldValue(
  collection: string,
  record: Record<string, unknown>,
  field: string,
  itemId: string,
  database: typeof db
): Promise<unknown> {
  if (field in record) return record[field]
  try {
    return await resolveRecordValue(collection, record, field, itemId, database)
  } catch {
    return undefined
  }
}

export async function evaluateSkipCriteriaDetailed(
  stateId: string,
  record: Record<string, unknown>,
  instanceId: string | null,
  collection: string,
  itemId: string,
  database: typeof db,
  // Simulation override: evaluate PROPOSED criteria instead of the stored
  // row's — how the impact-preview endpoint answers "what changes if I save
  // this" without saving it. Everything else (owners, lookups) stays live.
  criteriaOverride?: { criteria?: SkipCriteria | null; skipIfNoOwners?: boolean }
): Promise<SkipEvaluation> {
  try {
    const state = await database<WorkflowState>('nivaro_workflow_states')
      .where({ id: stateId })
      .first()
    if (!state) return { skipped: false, reasons: [] }

    // lookup_compare / field_compare read the SUBJECT record's relations —
    // an addendum's criteria are judged on its parent (pipeline-subject.ts).
    // The instance id stays the addendum's own, so skip-if-no-owners still
    // sees its manually-assigned owners.
    const subject = await resolvePipelineSubject(collection, itemId, database)
    collection = subject.collection
    itemId = subject.itemId

    // Standalone skip-if-no-owners flag: skip the state when THIS RECORD resolves
    // zero owners for it — owner groups may exist but match other dimensions
    // (includes manually-assigned instance owners).
    const effectiveSkipNoOwners =
      criteriaOverride?.skipIfNoOwners !== undefined
        ? criteriaOverride.skipIfNoOwners
        : coerceBool(state.skip_if_no_owners)
    // ASSIGNED owners only ({skipFallback}): the binding's owner fallback
    // (IR: the creator) keeps a record in someone's queue, it is not an
    // approver — counting it meant a step with no owner group never skipped
    // and nobody but an admin could move the record (army4 a15-1).
    if (effectiveSkipNoOwners) {
      const owners = await resolveStateOwners(stateId, instanceId, collection, itemId, database, {
        skipFallback: true
      })
      if (owners.length === 0) return { skipped: true, reasons: [NO_OWNERS_REASON] }
    }

    const criteria =
      criteriaOverride !== undefined && 'criteria' in criteriaOverride
        ? (criteriaOverride.criteria ?? null)
        : parseJson<SkipCriteria>(state.skip_criteria)
    if (!criteria || !Array.isArray(criteria.conditions) || criteria.conditions.length === 0) {
      return { skipped: false, reasons: [] }
    }

    const results: Array<{ matched: boolean; reason: string | null }> = []
    for (const cond of criteria.conditions) {
      if (cond.type === 'no_owners') {
        const owners = await resolveStateOwners(stateId, instanceId, collection, itemId, database, {
          skipFallback: true
        })
        results.push({
          matched: owners.length === 0,
          reason: owners.length === 0 ? NO_OWNERS_REASON : null
        })
      } else if (cond.type === 'field_compare') {
        // A field picked through a relation ('workflow_type.type') or an M2M
        // alias is resolved like lookup_compare's record_field — reading the
        // raw row alone made every dotted rule silently never fire.
        const v = await skipFieldValue(collection, record, String(cond.field), itemId, database)
        const matched = evalFilterOp(cond.op as SkipOp, v, cond.value)
        results.push({
          matched,
          reason: matched
            ? `${humanizeField(cond.field)} (${fmtVal(v)}) ${opPhrase(cond.op)} ${fmtVal(cond.value)}`
            : null
        })
      } else if (cond.type === 'field_empty') {
        const v = await skipFieldValue(collection, record, String(cond.field), itemId, database)
        const matched = v == null || v === ''
        results.push({
          matched,
          reason: matched ? `${humanizeField(cond.field)} is empty` : null
        })
      } else if (cond.type === 'field_nonempty') {
        const v = await skipFieldValue(collection, record, String(cond.field), itemId, database)
        const matched = v != null && v !== ''
        results.push({
          matched,
          reason: matched ? `${humanizeField(cond.field)} has a value (${fmtVal(v)})` : null
        })
      } else if (cond.type === 'lookup_compare') {
        results.push(await evalLookupCompare(cond, record, collection, itemId, database))
      }
    }

    const skipped =
      criteria.mode === 'any' ? results.some((r) => r.matched) : results.every((r) => r.matched)
    // 'any' mode: only the criteria that fired explain the skip. 'all' mode:
    // every criterion held, so every reason belongs in the explanation.
    const reasons = skipped
      ? results.filter((r) => r.matched && r.reason).map((r) => r.reason as string)
      : []
    return { skipped, reasons }
  } catch {
    return { skipped: false, reasons: [] }
  }
}

export async function evaluateSkipCriteria(
  stateId: string,
  record: Record<string, unknown>,
  instanceId: string | null,
  collection: string,
  itemId: string,
  database: typeof db
): Promise<boolean> {
  const result = await evaluateSkipCriteriaDetailed(
    stateId,
    record,
    instanceId,
    collection,
    itemId,
    database
  )
  return result.skipped
}

/** The state a record occupied before entering its CURRENT state — the
 *  newest history entry INTO the current state whose from_state still exists
 *  on the template. Null when history can't answer (no entries, started in
 *  this state, prior state removed). */
/**
 * The `workflow-transition` trigger payload — shared by a real transition
 * (applyTransition) and an instance that STARTS in a state (an addendum
 * created straight into its approval state), so both reach the same flows
 * and templates: subject record (an addendum's parent), friendly id,
 * record_url, resolved owners of the new state.
 */
const MACHINE_COMMENT = MACHINE_TRANSITION_COMMENT

/** One-line quote for in-app texts. */
function quoteNote(text: string | null | undefined, max = 200): string {
  const t = String(text ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return ''
  return `“${t.length > max ? `${t.slice(0, max - 1)}…` : t}”`
}

export interface MoveContext {
  kind: 'forward' | 'send_back' | 'resubmit' | 'other'
  resubmitted: {
    sent_back_by: string | null
    sent_back_from: string | null
    reason: string | null
    at: string | null
  } | null
  ping_note: string
}

/** Pure: the in-app sentence for a move. */
export function moveNote(
  kind: MoveContext['kind'],
  actorName: string | null,
  comment: string | null,
  resubmitted: MoveContext['resubmitted']
): string {
  if (kind === 'send_back') {
    const q = quoteNote(comment)
    return ` Sent back by ${actorName || 'someone'}${q ? `: ${q}` : ''}.`
  }
  if (kind === 'resubmit' && resubmitted) {
    const q = quoteNote(resubmitted.reason)
    const from = resubmitted.sent_back_from ? ` from ${resubmitted.sent_back_from}` : ''
    return ` Resubmitted after ${resubmitted.sent_back_by || 'someone'} sent it back${from}${q ? ` (${q})` : ''}.`
  }
  return ''
}

/**
 * Was this move a send back, a resubmission after one, or plain progress?
 * A send back goes to a step sorting before the one left (never a finished
 * state). A resubmission leaves the initial step after the record was sent
 * back INTO it: the latest such send back names who, from where and why.
 */
async function moveContext(args: {
  instanceId: string
  prevStateId: string | null
  newStateObj: WorkflowState | null
  actorName: string | null
  comment: string | null
}): Promise<MoveContext> {
  const none: MoveContext = { kind: 'other', resubmitted: null, ping_note: '' }
  if (!args.prevStateId || !args.newStateObj) return none
  const ids = [args.prevStateId, args.newStateObj.id]
  const rows = (await db('nivaro_workflow_states')
    .whereIn('id', ids)
    .select('id', 'sort', 'is_initial', 'is_terminal')) as Array<{
    id: string
    sort: number | null
    is_initial: unknown
    is_terminal: unknown
  }>
  const by = (id: string) =>
    rows.find((r) => String(r.id).toUpperCase() === String(id).toUpperCase())
  const prev = by(args.prevStateId)
  const next = by(args.newStateObj.id)
  if (!prev || !next || prev.sort == null || next.sort == null) return none
  if (Number(next.sort) < Number(prev.sort) && !coerceBool(next.is_terminal)) {
    return {
      kind: 'send_back',
      resubmitted: null,
      ping_note: moveNote('send_back', args.actorName, args.comment, null)
    }
  }
  if (Number(next.sort) <= Number(prev.sort)) return none
  if (!coerceBool(prev.is_initial)) return { kind: 'forward', resubmitted: null, ping_note: '' }
  // Left the initial step: was it sent back into it last time it got there?
  const entry = (await db('nivaro_workflow_history as h')
    .join('nivaro_workflow_states as fs', 'fs.id', 'h.from_state')
    .leftJoin('nivaro_users as u', 'u.id', 'h.user')
    .where({ 'h.instance': args.instanceId, 'h.to_state': args.prevStateId })
    .orderBy('h.timestamp', 'desc')
    .first(
      'h.comment',
      'h.timestamp',
      'fs.label as from_label',
      'fs.sort as from_sort',
      'u.first_name',
      'u.last_name',
      'u.email'
    )) as Record<string, unknown> | undefined
  if (!entry || entry.from_sort == null || Number(entry.from_sort) <= Number(prev.sort))
    return { kind: 'forward', resubmitted: null, ping_note: '' }
  const comment = entry.comment == null ? null : String(entry.comment)
  const resubmitted = {
    sent_back_by:
      [entry.first_name, entry.last_name].filter(Boolean).join(' ') ||
      (entry.email as string | null) ||
      null,
    sent_back_from: (entry.from_label as string | null) ?? null,
    reason: comment && !MACHINE_COMMENT.test(comment) ? comment : null,
    at: entry.timestamp ? new Date(entry.timestamp as string).toISOString() : null
  }
  return {
    kind: 'resubmit',
    resubmitted,
    ping_note: moveNote('resubmit', args.actorName, args.comment, resubmitted)
  }
}

export async function buildTransitionEventPayload(args: {
  instance: Pick<WorkflowInstance, 'id' | 'collection' | 'item' | 'template'>
  newStateObj: WorkflowState | null
  prevStateObj: (Pick<WorkflowState, 'key' | 'label'> & { id?: string | null }) | null
  transitionId: string | null
  transitionLabel: string
  /** The transition's notify_text — how people are told about it. */
  transitionText?: string | null
  source: string
  comment: string | null
  userId: string | null
  /** #645 — the out-of-office owner the actor stood in for (history.on_behalf_of). */
  onBehalfOf?: string | null
  enteredPrevAt: Date | null
  /** Harness replay: the moment the move happened (chain + stamp as of then). */
  asOf?: Date | null
}): Promise<Record<string, unknown>> {
  const { instance, newStateObj, prevStateObj, enteredPrevAt } = args
  // Suspended / redacted owners are left out of what people are told ("It is
  // now waiting on …") and of who is mailed — they cannot act (army4 a14-4).
  // Owner resolution keeps them, so owner-gaps still lists such a step.
  // ASSIGNED owners only (army5 b13-N1): the binding's creator fallback keeps
  // a record in the requester's queue, it is no claim to approve — mails said
  // "waiting on … Kristina Davison (the requester)" and "you own Warehouse
  // Submission". The flows mail the creator / contacts off their own item
  // read, so the requester is still told.
  const owners = newStateObj
    ? await activeOwnersOnly(
        await resolveStateOwners(
          newStateObj.id,
          instance.id,
          instance.collection,
          instance.item,
          db,
          { skipFallback: true }
        )
      )
    : []
  // Who the record was waiting on BEFORE this move (the state it left) —
  // assigned owners only, the way the owner-only gate judges them, active
  // people only. A cancel notice tells them it no longer needs them.
  let previousOwners: Awaited<ReturnType<typeof resolveStateOwners>> = []
  if (prevStateObj?.id && String(prevStateObj.id) !== String(newStateObj?.id ?? '')) {
    try {
      previousOwners = await activeOwnersOnly(
        await resolveStateOwners(
          String(prevStateObj.id),
          instance.id,
          instance.collection,
          instance.item,
          db,
          { skipFallback: true }
        )
      )
    } catch {
      previousOwners = []
    }
  }
  const friendlyId = await resolveFriendlyId(instance.collection, instance.item)
  // The SUBJECT record — an addendum's parent — so flows can read creator /
  // contacts off the workflow and match on `subject_collection` while the
  // instance itself stays the addendum's (pipeline-subject.ts).
  const subject = await resolvePipelineSubject(instance.collection, instance.item)
  const addendumInfo =
    instance.collection === ADDENDUM_COLLECTION
      ? ((await loadAddendums([String(instance.item)])).get(String(instance.item)) ?? null)
      : null
  // Absolute link to the record for mail/notification templates — the
  // SUBJECT record (an addendum links its parent with the addendum view
  // pinned), built from the instance's own base URL so a flow body never
  // has to hardcode a host or guess an id shape.
  const recordPath =
    `/collections/${subject.collection}/${encodeURIComponent(subject.itemId)}` +
    (addendumInfo ? `?addendum=${encodeURIComponent(addendumInfo.id)}` : '')
  // Shared sends (a flow mailing owners + creator in one go) link the PORTAL
  // when one is configured, else the admin (app-links.ts, 2026-09-13).
  const { recordLink } = await import('./app-links.js')
  const recordUrl = await recordLink(subject.collection, subject.itemId, {
    query: addendumInfo ? `addendum=${encodeURIComponent(addendumInfo.id)}` : undefined
  }).catch(() => `${adminBaseUrl() ?? ''}${recordPath}`)
  // Detail for the emails (mail-record-card / approval-chain / approval-brief):
  // the subject record's header-strip card, the chain with who acted / who is
  // up, and what changed since the record entered the state it just left.
  // Best-effort — a transition never fails because an email block could not
  // be assembled.
  const [recordCard, approvalChain, brief, actor, latestComment, principal] = await Promise.all([
    buildRecordCard(subject.collection, subject.itemId).catch(() => null),
    buildApprovalChain(instance.id, {
      asOfStateId: newStateObj?.id ?? null,
      asOfTime: args.asOf ?? null
    }).catch(() => []),
    buildApprovalBrief(subject.collection, String(subject.itemId)).catch(() => null),
    args.userId
      ? (db('nivaro_users')
          .where({ id: args.userId })
          .first('first_name', 'last_name', 'email')
          .catch(() => undefined) as Promise<
          { first_name: string | null; last_name: string | null; email: string } | undefined
        >)
      : Promise.resolve(undefined),
    // The newest people comment on the subject record — the emails end with
    // it so a reader gets the latest human context without opening the record.
    latestPeopleComment(subject.collection, subject.itemId, { skipText: args.comment }).catch(
      () => null
    ),
    args.onBehalfOf
      ? (db('nivaro_users')
          .where({ id: args.onBehalfOf })
          .first('first_name', 'last_name', 'email')
          .catch(() => undefined) as Promise<
          { first_name: string | null; last_name: string | null; email: string } | undefined
        >)
      : Promise.resolve(undefined)
  ])
  const actorSelfName = actor
    ? [actor.first_name, actor.last_name].filter(Boolean).join(' ') || actor.email
    : null
  const principalName = principal
    ? [principal.first_name, principal.last_name].filter(Boolean).join(' ') || principal.email
    : null
  // "Kim Lee, for Beth Ross" when a delegate stood in for an out-of-office
  // owner (#645) — every template that prints actor_name reads it that way.
  const actorName = actingForLabel(actorSelfName, principalName)
  // Who acts when the entered step has no assigned owner (army 6 M44): an IR at
  // Warehouse Submission with no WS owner group is the REQUESTER's move
  // (allow_creator) — the mail says "waiting on you" and they get the ping,
  // without becoming an owner (owners / owner_emails / the gap notice stay
  // assigned owners only).
  const requester = await recordRequester(subject.collection, subject.itemId).catch(() => null)
  const creatorActs =
    !!newStateObj &&
    owners.length === 0 &&
    !!requester?.email &&
    (await creatorActsInState(newStateObj as unknown as GapStateRow))
  const isInitial = !!newStateObj && coerceBool(newStateObj.is_initial)
  const ownerEmails = owners
    .map((o) => o.email)
    .filter(Boolean)
    .join(',')
  // May the creator do anything where the record now sits? Their draft (the
  // initial state), their own move, or a step they own outright. A courtesy
  // ping to a creator who can't act goes to FYI, never Needs you (L30).
  const creatorCanAct =
    creatorActs ||
    isInitial ||
    (!!requester && owners.some((o) => String(o.id).toUpperCase() === requester.id.toUpperCase()))
  const previousOwnerEmails = previousOwners
    .map((o) => o.email)
    .filter(Boolean)
    .join(',')
  // A cancel / reject tells the people it was waiting on (M45: an IR canceled
  // in Engineering Review told nobody). Empty for every other move.
  const escaped =
    !!newStateObj &&
    !!prevStateObj &&
    String(prevStateObj.id ?? prevStateObj.key) !== String(newStateObj.id) &&
    /cancel|reject|abandon/i.test(newStateObj.key ?? '')
  const commentIsHuman = !!args.comment && !MACHINE_COMMENT.test(args.comment)
  const move = await moveContext({
    instanceId: String(instance.id),
    prevStateId: prevStateObj?.id ?? null,
    newStateObj,
    actorName,
    comment: commentIsHuman ? String(args.comment) : null
  }).catch(() => ({ kind: 'forward' as const, resubmitted: null, ping_note: '' }))
  return {
    // What kind of move people are told about (army 11 a1 F-9, o3): a send
    // back says who and why; a resubmission after a send back says so —
    // the approver who sent it back gets more than a first-submission mail.
    move_kind: move.kind,
    resubmitted: move.resubmitted,
    // For in-app texts (no conditionals): " Sent back by X: “why”." / "".
    ping_note: move.ping_note,
    record_card: recordCard,
    approval_chain: approvalChain,
    brief,
    latest_comment: latestComment,
    actor_name: actorName,
    actor_self_name: actorSelfName,
    actor_email: actor?.email ?? null,
    on_behalf_of:
      args.onBehalfOf && principal
        ? { id: args.onBehalfOf, name: principalName, email: principal.email ?? null }
        : null,
    collection: instance.collection,
    item: instance.item,
    subject_collection: subject.collection,
    subject_item: subject.itemId,
    is_addendum: instance.collection === ADDENDUM_COLLECTION,
    addendum: addendumInfo ? { id: addendumInfo.id, title: addendumInfo.title } : null,
    record_url: recordUrl,
    record_path: recordPath,
    friendly_id: friendlyId,
    template: instance.template,
    transition_id: args.transitionId,
    transition_label: args.transitionLabel,
    // A plain sentence for the reader ("Fusion accepted the transfer order,
    // so the request is complete.") — the label is the route's NAME.
    transition_text: args.transitionText?.trim() || null,
    source: args.source,
    comment: args.comment,
    transitioned_at: (args.asOf ?? new Date()).toISOString(),
    // Machine stamps (state-merge, legacy sync, instance migration…) are
    // provenance, not something to quote back to a person.
    comment_is_human: commentIsHuman,
    // In-app texts have no conditionals: " Reason: <note>" when a person
    // wrote one, else empty (L26 — the cancel notice said nothing of why).
    comment_note: commentIsHuman ? ` Reason: ${String(args.comment).trim()}`.slice(0, 300) : '',
    // Who did it, for in-app texts: a person's name, else "The portal".
    actor_display: actorName || 'The portal',
    days_in_previous_state: enteredPrevAt
      ? Math.round(((Date.now() - enteredPrevAt.getTime()) / 86_400_000) * 10) / 10
      : null,
    user_id: args.userId,
    from_state: prevStateObj ? { key: prevStateObj.key, label: prevStateObj.label } : null,
    to_state: newStateObj
      ? {
          key: newStateObj.key,
          label: newStateObj.label,
          is_terminal: coerceBool(newStateObj.is_terminal)
        }
      : null,
    owners,
    owner_emails: ownerEmails,
    // M44: the requester when the step is their move and nobody is assigned.
    creator_acts: creatorActs,
    requester:
      requester && (creatorActs || creatorCanAct)
        ? { name: requester.name, email: requester.email }
        : null,
    creator_can_act: creatorCanAct,
    // `lane` for a courtesy notification op to the creator (L30).
    creator_lane: creatorCanAct ? 'needs_you' : 'fyi',
    // Who a "Waiting on you" ping goes to: the assigned owners, else the
    // requester when it is their move.
    // A finished record waits on nobody (its terminal owners are told, not asked).
    waiting_on_emails:
      newStateObj && coerceBool(newStateObj.is_terminal)
        ? ''
        : ownerEmails || (creatorActs ? (requester?.email ?? '') : ''),
    cancel_notify_emails: escaped ? previousOwnerEmails : '',
    previous_owners: previousOwners,
    // A plain transition is its own chain; flushChainEvents overwrites these
    // for the hops of an auto chain.
    final_in_chain: true,
    chain_final_state: null,
    chain_length: 1,
    previous_owner_emails: previousOwnerEmails,
    // Per-address "why me" for a mail op that sends one email per
    // recipient (`split`): owners of the new state; the creator / contacts
    // get theirs added by buildTransitionPayloadFromHistory / the flow's
    // item-read step via recipientReasonsFor(). Lower-cased keys.
    recipient_reasons: recipientReasons({
      owners,
      stateLabel: newStateObj?.label ?? null,
      requesterEmail: creatorActs ? (requester?.email ?? null) : null,
      // Only a cancel / reject mails the owners of the step it left.
      previousOwners: escaped ? previousOwners : [],
      previousLabel: prevStateObj?.label ?? null
    }),
    entered_previous_state_at: enteredPrevAt ? enteredPrevAt.toISOString() : null,
    hours_in_previous_state: enteredPrevAt
      ? Math.round(((Date.now() - enteredPrevAt.getTime()) / 3_600_000) * 10) / 10
      : null
  }
}

/**
 * Pure: the per-address "why me" lines of a transition mail (lower-cased
 * keys). New owners first; then the requester when the step is their move
 * (M44); then the owners of the state it LEFT — a cancel mails them, and the
 * footer said "your notification rules for 'Workflow'" instead of why
 * (army 6 L66). An earlier reason is never overridden.
 */
export function recipientReasons(args: {
  owners: Array<{ email?: string | null }>
  stateLabel: string | null
  requesterEmail: string | null
  previousOwners: Array<{ email?: string | null }>
  previousLabel: string | null
}): Record<string, string> {
  const out: Record<string, string> = {}
  const put = (email: string | null | undefined, why: string) => {
    if (!email) return
    const k = email.trim().toLowerCase()
    if (k && !(k in out)) out[k] = why
  }
  const here = args.stateLabel ? `"${args.stateLabel}"` : 'this state'
  for (const o of args.owners) put(o.email, `you own ${here} for this record`)
  put(
    args.requesterEmail,
    `it is waiting on you: you requested it, and you are the one who moves it on from ${here}`
  )
  const left = args.previousLabel ? `"${args.previousLabel}"` : 'the step it left'
  for (const o of args.previousOwners)
    put(o.email, `you were an approver on ${left} for this record`)
  return out
}

/**
 * Rebuild the `workflow-transition` payload for a PAST transition (a
 * nivaro_workflow_history row) — what the mail-type harness renders so an
 * admin previews / re-sends the exact email production sent, from real data,
 * without moving the record. Owners + brief resolve as of NOW (the payload
 * builder has no time machine); everything else is the history row's.
 */
export async function buildTransitionPayloadFromHistory(
  historyId: number
): Promise<Record<string, unknown> | null> {
  const h = (await db('nivaro_workflow_history').where({ id: historyId }).first()) as
    | {
        id: number
        instance: string
        transition: string | null
        from_state: string | null
        to_state: string
        user: string | null
        on_behalf_of?: string | null
        comment: string | null
        timestamp: Date
      }
    | undefined
  if (!h) return null
  const instance = (await db<WorkflowInstance>('nivaro_workflow_instances')
    .where({ id: h.instance })
    .first()) as WorkflowInstance | undefined
  if (!instance) return null
  const [toState, fromState, transition] = await Promise.all([
    db<WorkflowState>('nivaro_workflow_states').where({ id: h.to_state }).first(),
    h.from_state
      ? db<WorkflowState>('nivaro_workflow_states').where({ id: h.from_state }).first()
      : Promise.resolve(undefined),
    h.transition
      ? db<WorkflowTransition>('nivaro_workflow_transitions').where({ id: h.transition }).first()
      : Promise.resolve(undefined)
  ])
  const prevEntry = h.from_state
    ? ((await db('nivaro_workflow_history')
        .where({ instance: h.instance, to_state: h.from_state })
        .where('timestamp', '<', h.timestamp)
        .orderBy('timestamp', 'desc')
        .first('timestamp')) as { timestamp: Date } | undefined)
    : undefined
  const payload = await buildTransitionEventPayload({
    instance,
    newStateObj: toState ?? null,
    prevStateObj: fromState ?? null,
    transitionId: h.transition,
    transitionLabel: transition?.label ?? (h.from_state ? 'Moved' : 'Started'),
    transitionText: transition?.notify_text ?? null,
    source: 'harness',
    comment: h.comment,
    userId: h.user,
    onBehalfOf: h.on_behalf_of ?? null,
    enteredPrevAt: prevEntry ? new Date(prevEntry.timestamp) : null,
    asOf: new Date(h.timestamp)
  })
  // The flows read creator / contacts off the subject record via item-read;
  // hand the harness the same columns so recipients + templates resolve.
  try {
    const subjectCollection = String(payload.subject_collection)
    const subjectItem = String(payload.subject_item)
    const rec = (await db(subjectCollection).where({ id: subjectItem }).first()) as
      | Record<string, unknown>
      | undefined
    if (rec) {
      const users = new Map<string, string>()
      for (const k of ['creator', 'user_created', 'additional_contact', 'internal_contact']) {
        const v = rec[k]
        if (typeof v === 'string' && v.length > 20) users.set(k, v)
      }
      const rows = users.size
        ? ((await db('nivaro_users')
            .whereIn('id', [...users.values()])
            .select('id', 'email', 'first_name', 'last_name')) as Array<{
            id: string
            email: string
            first_name: string | null
            last_name: string | null
          }>)
        : []
      const byId = new Map(rows.map((u) => [u.id, u]))
      const record: Record<string, unknown> = { ...rec }
      for (const [k, id] of users) record[k] = byId.get(id) ?? rec[k]
      payload.record = record
    }
  } catch {
    /* record enrichment is best-effort */
  }
  return payload
}

/**
 * An instance that STARTS in a state never transitions into it, so nothing
 * told its owners it exists — an addendum created straight into Manager
 * Approval emailed nobody. Emit the same trigger + state subscriptions a
 * transition would, with from_state null and the creation reason as the
 * comment. Best-effort, never throws.
 */
export async function emitWorkflowStartEvent(opts: {
  instanceId: string
  collection: string
  item: string
  template: string
  stateId: string
  userId?: string | null
  comment?: string | null
  source?: string
  label?: string
}): Promise<void> {
  try {
    const state = await db<WorkflowState>('nivaro_workflow_states')
      .where({ id: opts.stateId })
      .first()
    if (!state) return
    const instance = {
      id: opts.instanceId,
      collection: opts.collection,
      item: opts.item,
      template: opts.template
    }
    const payload = await buildTransitionEventPayload({
      instance,
      newStateObj: state,
      prevStateObj: null,
      transitionId: null,
      transitionLabel: opts.label ?? 'Started',
      source: opts.source ?? 'start',
      comment: opts.comment ?? null,
      userId: opts.userId ?? null,
      enteredPrevAt: null
    })
    emitTrigger(
      'workflow-transition',
      payload,
      console as unknown as Parameters<typeof emitTrigger>[2],
      opts.userId ?? undefined,
      { orderKey: `${opts.collection}:${opts.item}` }
    )
    // An IR created straight into Engineering Review with nobody to approve it
    // tells the administrators (and its creator) instead of waiting silently.
    void noticeGapFor(state, payload)
    void watchListAfterMove(payload)
    import('../hooks/notification-subscriptions.js')
      .then(async ({ fireWorkflowStateSubscriptions }) =>
        fireWorkflowStateSubscriptions({
          collection: opts.collection,
          item: opts.item,
          friendlyId: String(payload.friendly_id ?? opts.item),
          stateKey: state.key,
          stateLabel: state.label,
          transitionLabel: opts.label ?? 'Started',
          actorUserId: opts.userId ?? null
        })
      )
      .catch(() => {})
  } catch {
    /* best effort */
  }
}

/**
 * A manual move whose target is skipped all the way back to where the record
 * already is (army5 b06-N6: Send Back to an ownerless Finance Review bounced
 * straight back to Warehouse Submission, wrote a "Warehouse Submission →
 * Warehouse Submission" history row and mailed "Sent back … is now Warehouse
 * Submission"). Refused before anything is written: 409, no history, no mail.
 */
export class TransitionNoTargetError extends Error {
  statusCode = 409
  code: 'NO_TARGET_OWNERS' | 'TARGET_SKIPPED' = 'NO_TARGET_OWNERS'
  constructor(message: string, code?: 'NO_TARGET_OWNERS' | 'TARGET_SKIPPED') {
    super(message)
    if (code) this.code = code
  }
}

/** Pure: the refusal's sentence. `noOwners` = the target skips for want of owners. */
export function noTargetMessage(targetLabel: string, noOwners: boolean, reason?: string | null) {
  return noOwners
    ? `${targetLabel} has no reviewers for this request, so it can't be sent there.`
    : `${targetLabel} is skipped for this request${reason ? ` (${reason})` : ''}, so it can't be sent there.`
}

/** Pure: does a manual move land back where it started only because its
 *  target was skipped? A deliberate self-loop (target = current) is fine. */
export function bouncesBack(
  previousState: string | null,
  nominalTarget: string,
  resolvedTarget: string
): boolean {
  if (!previousState) return false
  const up = (v: string) => String(v).toUpperCase()
  return up(resolvedTarget) === up(previousState) && up(nominalTarget) !== up(previousState)
}

/** Payload owners → ids (the payload builder already left out the fallback
 *  and inactive people). */
function payloadOwnerIds(payload: Record<string, unknown>): string[] {
  const owners = (payload.owners ?? []) as Array<{ id?: unknown }>
  return owners.map((o) => String(o.id ?? '')).filter(Boolean)
}

/** The owner-gap notice for the state a payload entered (owner-gap-notice.ts). */
async function noticeGapFor(
  state: WorkflowState | null,
  payload: Record<string, unknown>
): Promise<void> {
  if (!state) return
  try {
    const { noticeOwnerGap } = await import('./owner-gap-notice.js')
    await noticeOwnerGap({
      state: state as unknown as Parameters<typeof noticeOwnerGap>[0]['state'],
      actingOwners: payloadOwnerIds(payload).map((id) => ({ id })),
      friendlyId: String(payload.friendly_id ?? payload.subject_item ?? ''),
      subjectCollection: String(payload.subject_collection ?? payload.collection),
      subjectItem: String(payload.subject_item ?? payload.item)
    })
  } catch {
    /* best effort */
  }
}

/** Retire the owner pings the move made stale (waiting-pings.ts), and the
 *  "No approver" notices about a step the record has left (L31). */
/** Watch list (rt6): step alerts + auto-add / auto-remove, on the background pool. */
async function watchListAfterMove(payload: Record<string, unknown>): Promise<void> {
  try {
    const { runInBackgroundPool } = await import('../db/pool-context.js')
    const { onWatchTransition } = await import('./watch-list/transitions.js')
    await runInBackgroundPool(() => onWatchTransition(payload))
  } catch {
    /* best effort */
  }
}

async function retirePingsFor(payload: Record<string, unknown>, movedAt: Date): Promise<void> {
  const collection = String(payload.subject_collection ?? payload.collection)
  const item = String(payload.subject_item ?? payload.item)
  const friendlyId = String(payload.friendly_id ?? '')
  const from = payload.from_state as { key?: string; label?: string } | null
  const to = payload.to_state as { key?: string; label?: string } | null
  try {
    const { retireWaitingPings } = await import('./waiting-pings.js')
    // The requester keeps their "Waiting on you" while the step is still theirs.
    const requester = payload.creator_acts
      ? await recordRequester(collection, item).catch(() => null)
      : null
    const stillOwnerIds = [...payloadOwnerIds(payload), ...(requester ? [requester.id] : [])]
    const stateChanged = !!from && !!to && from.key !== to.key
    const actorId = typeof payload.user_id === 'string' ? payload.user_id : null
    // Asks about the step the record left read "Moved to <step> by <who>" and
    // count as read (notification-resolve.ts). The actor who still owns the
    // new step keeps theirs open — the flow does not ping them again.
    let settled: number[] = []
    if (stateChanged) {
      const { resolveNotifications } = await import('./notification-resolve.js')
      const actorStays =
        !!actorId && stillOwnerIds.some((id) => String(id).toUpperCase() === actorId.toUpperCase())
      settled = await resolveNotifications({
        on: 'step',
        collection,
        item,
        at: movedAt,
        actorId,
        stateLabel: to?.label ?? null,
        keepOpenFor: actorStays && actorId ? [actorId] : []
      })
    }
    await retireWaitingPings({
      collection,
      item,
      friendlyId,
      stillOwnerIds,
      movedAt,
      stateChanged,
      actorId,
      stateLabel: to?.label ?? null,
      // A settled ask stays in the inbox with its "done" line instead of vanishing.
      skipIds: settled
    })
  } catch {
    /* best effort */
  }
  if (from)
    await retireGapNotices({ collection, item, friendlyId, currentLabel: to?.label ?? null }).catch(
      () => 0
    )
}

async function resolvePreviousState(instance: WorkflowInstance): Promise<string | null> {
  const entries = (await db('nivaro_workflow_history')
    .where({ instance: instance.id, to_state: instance.current_state })
    .orderBy('timestamp', 'desc')
    .limit(10)
    .select('from_state')) as Array<{ from_state: string | null }>
  const candidates = [
    ...new Set(entries.map((e) => e.from_state).filter((f): f is string => !!f))
  ].filter((f) => String(f).toUpperCase() !== String(instance.current_state).toUpperCase())
  if (candidates.length === 0) return null
  const valid = (await db('nivaro_workflow_states')
    .whereIn('id', candidates)
    .where({ template: instance.template })
    .pluck('id')) as string[]
  const validSet = new Set(valid.map((v) => String(v).toUpperCase()))
  for (const c of candidates) if (validSet.has(String(c).toUpperCase())) return c
  return null
}

export async function resolveTransitionTarget(
  toStateId: string,
  templateId: string,
  collection: string,
  itemId: string,
  instanceId: string | null,
  database: typeof db,
  depth = 0
): Promise<WorkflowState | null> {
  if (depth > 10) return null

  const state = await database<WorkflowState>('nivaro_workflow_states')
    .where({ id: toStateId })
    .first()
  if (!state) return null

  if (coerceBool(state.is_terminal) || coerceBool(state.is_initial)) return state

  // Rules read the subject record (an addendum's parent) — pipeline-subject.ts.
  const subject = await resolvePipelineSubject(collection, itemId, database)
  const record = await fetchPipelineRecord(collection, itemId, database)
  collection = subject.collection
  itemId = subject.itemId

  const shouldSkip = await evaluateSkipCriteria(
    toStateId,
    record,
    instanceId,
    collection,
    itemId,
    database
  )

  if (!shouldSkip) return state

  // A forward route only — never the state's send-back (pipeline-engine.ts).
  const nextTransition = await nextSkipTransition(database, templateId, state)

  if (!nextTransition) return state

  return resolveTransitionTarget(
    nextTransition.to_state,
    templateId,
    collection,
    itemId,
    instanceId,
    database,
    depth + 1
  )
}

/**
 * Mirror the current state into the bound record's state_field. When the
 * binding carries a state_field_map ({stateKey: value}), the mapped value is
 * written instead of the raw key — this is how legacy INT/enum state columns
 * (e.g. a legacy `request_state` int column) stay in sync.
 *
 * Returns the NAME of the column it wrote (null when nothing was written), so the caller can put
 * it in the changed_fields of the `$state` notice it sends — list columns showing the mirrored
 * field then refetch without a second event.
 */
export async function syncStateField(
  collection: string,
  item: string,
  stateObj: Pick<WorkflowState, 'key'> | null,
  database: typeof db = db
): Promise<string | null> {
  if (!stateObj) return null
  const binding = (await database('nivaro_workflow_bindings').where({ collection }).first()) as
    | WorkflowBinding
    | undefined
  if (!binding?.state_field) return null
  const map = parseJson<Record<string, unknown>>(binding.state_field_map)
  const value = map && stateObj.key in map ? map[stateObj.key] : stateObj.key
  try {
    await database(collection)
      .where({ id: item })
      .update({ [binding.state_field]: value })
  } catch {
    // Non-fatal: field may not exist on this collection
    return null
  }
  // The mirror is a raw write, so rollups filtering on the state column
  // (projects.pub_amount excludes canceled CARs) would never see it. Recalc
  // the record's parent rollups the same way an items-service update would.
  if (database === db) {
    try {
      const { recalcAffectedRollups } = await import('./rollups.js')
      const row = (await db(collection).where({ id: item }).first()) as
        | Record<string, unknown>
        | undefined
      if (row) await recalcAffectedRollups(collection, row, null)
    } catch {
      /* best effort */
    }
  }
  return binding.state_field
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Human-facing record id for notifications — each collection's business id
 * column (`<name>_id` style). The mapping comes from the
 * entity-room registry (`nivaro_chat_room_types.match_field`), which already
 * records each collection's human id column; unregistered collections (or a
 * missing value) fall back to the internal id. Never throws.
 */
const friendlyFieldCache = registerAppKeyed(new Map<string, { at: number; field: string | null }>())
const FRIENDLY_FIELD_TTL_MS = 60_000

/** Drop the cached human-id columns: the current app's, or every app's outside one. */
export function bustFriendlyIdFieldCache(): void {
  dropAppEntries(friendlyFieldCache)
}

/**
 * The column that names a record to people (#776): `nivaro_collections.
 * friendly_id_field` first, the chat entity-room registry's match_field as
 * the fallback for a collection that never set one. Null = no human id —
 * readers fall back to the display label, then the internal id.
 */
export async function friendlyIdField(collection: string): Promise<string | null> {
  // Per app (appKey): one shared-deployment process serves many apps.
  const hit = friendlyFieldCache.get(appKey(collection))
  if (hit && Date.now() - hit.at < FRIENDLY_FIELD_TTL_MS) return hit.field
  let field: string | null = null
  try {
    const col = (await db('nivaro_collections').where({ collection }).first()) as
      | { friendly_id_field?: string | null }
      | undefined
    const f = col?.friendly_id_field
    if (f && f !== 'id' && IDENT_RE.test(f)) field = f
  } catch {
    /* fall through to the registry */
  }
  if (!field) {
    try {
      const rt = (await db('nivaro_chat_room_types')
        .where({ collection, is_active: true })
        .first()) as { match_field?: string | null } | undefined
      const f = rt?.match_field
      if (f && f !== 'id' && IDENT_RE.test(f)) field = f
    } catch {
      /* no registry */
    }
  }
  friendlyFieldCache.set(appKey(collection), { at: Date.now(), field })
  return field
}

export async function resolveFriendlyId(collection: string, item: string): Promise<string> {
  // An addendum is named by its PARENT's friendly id plus its own title —
  // a bare addendum uuid in a mail subject means nothing to anyone.
  if (collection === ADDENDUM_COLLECTION) {
    try {
      const info = (await loadAddendums([String(item)])).get(String(item))
      if (info?.parentCollection && info.parentId) {
        const parent = await resolveFriendlyId(info.parentCollection, info.parentId)
        return addendumLabel(info, parent)
      }
    } catch {
      /* fall through */
    }
  }
  try {
    const field = await friendlyIdField(collection)
    if (field) {
      const row = (await db(collection).where({ id: item }).select(field).first()) as
        | Record<string, unknown>
        | undefined
      const v = row?.[field]
      if (v !== null && v !== undefined && v !== '') return String(v)
    }
  } catch {
    /* fall through to the internal id */
  }
  return String(item)
}

/**
 * Batched sibling of {@link resolveFriendlyId} — for a whole page of rows
 * from ONE collection, never a query per row. Addendums group their PARENTS
 * by collection too, so a screen full of addendums against one template
 * still costs a single lookup per parent collection. Never throws; every
 * requested id is present in the returned map, falling back to the raw id
 * when nothing resolves it.
 */
export async function resolveFriendlyIds(
  collection: string,
  items: string[]
): Promise<Map<string, string>> {
  const ids = [...new Set(items.map(String))]
  const out = new Map<string, string>()
  for (const id of ids) out.set(id, id)
  if (ids.length === 0) return out

  // Ids still needing the general (registry match_field / display label)
  // resolution below — every id for a plain collection, but for addendums
  // only the ones whose parent didn't resolve. Mirrors resolveFriendlyId's
  // fall-through EXACTLY: an addendum with no usable parent is never a bare
  // `Addendum "<title>"`, it's resolved as if it were any other record.
  let remainingIds = ids

  if (collection === ADDENDUM_COLLECTION) {
    remainingIds = []
    try {
      const infos = await loadAddendums(ids)
      const parentIdsByCollection = new Map<string, Set<string>>()
      for (const info of infos.values()) {
        if (!info.parentCollection || !info.parentId) continue
        if (!parentIdsByCollection.has(info.parentCollection)) {
          parentIdsByCollection.set(info.parentCollection, new Set())
        }
        parentIdsByCollection.get(info.parentCollection)?.add(info.parentId)
      }
      const parentLabels = new Map<string, string>()
      for (const [parentCollection, parentIds] of parentIdsByCollection) {
        const resolved = await resolveFriendlyIds(parentCollection, [...parentIds])
        for (const [pid, label] of resolved) parentLabels.set(`${parentCollection}:${pid}`, label)
      }
      for (const id of ids) {
        const info = infos.get(id)
        if (info?.parentCollection && info.parentId) {
          const parentLabel =
            parentLabels.get(`${info.parentCollection}:${info.parentId}`) ?? info.parentId
          out.set(id, addendumLabel(info, parentLabel))
        } else {
          // No parent (or the row didn't load) — fall through below.
          remainingIds.push(id)
        }
      }
    } catch {
      // Unknown which ids had a parent — try the fall-through for all of
      // them rather than leaving every one at its raw default.
      remainingIds = ids
    }
    if (remainingIds.length === 0) return out
  }

  try {
    const field = await friendlyIdField(collection)
    if (field) {
      const rows = (await selectInChunks(remainingIds, 1000, (chunk) =>
        db(collection).whereIn('id', chunk).select('id', field)
      )) as Array<Record<string, unknown>>
      // Ids compare case-insensitively (MSSQL hands uuids back upper-cased) —
      // one map, not a scan of every requested id per returned row.
      const requested = new Map(remainingIds.map((id) => [String(id).toUpperCase(), id]))
      for (const row of rows) {
        const key = requested.get(String(row.id).toUpperCase())
        if (!key) continue
        const v = row[field]
        if (v !== null && v !== undefined && v !== '') out.set(key, String(v))
      }
      return out
    }
  } catch {
    /* fall through to display labels */
  }

  try {
    const labels = await getLabels(new Map([[collection, new Set(remainingIds)]]))
    for (const id of remainingIds) {
      const label = labels[`${collection}:${id}`]
      if (label) out.set(id, label)
    }
  } catch {
    /* ids already default to themselves */
  }

  return out
}

export interface ApplyTransitionResult {
  updatedInstance: WorkflowInstance | undefined
  newStateObj: WorkflowState | null
  previousState: string | null
  /** nivaro_workflow_history row this transition wrote (chain step `history:<id>`). */
  history_id: number | null
}

/**
 * Execute a transition's mutation chain. Validation (role gates, requirements,
 * condition rules) is the CALLER's responsibility — the manual endpoint applies
 * user-facing gates; the auto engine applies condition rules only.
 */
export async function applyTransition(opts: ApplyTransitionOpts): Promise<ApplyTransitionResult> {
  // A move marked "runs in the background" holds the record's run for as long
  // as it runs, whoever runs it and however (transition-runs.ts): a second run
  // is refused here, before anything is sent, and the run's row says how this
  // one ended. A caller that took the run itself (to answer before the move
  // finishes) hands it in. A transition without the mark takes none.
  let run = opts.run ?? null
  if (!run && runsInBackground(opts.transition.actions)) {
    // An automatic move is always an automatic run, even when a person's move set it off
    // (record-transition.ts): it never lands in that person's Jobs tray and sends them no
    // notice (2026-11-18: an approver's tray filled with "Auto-submit (MDSi)" runs they never
    // started). Who set it off is still recorded on the run.
    const starter = opts.runStarter ?? null
    run = await takeTransitionRun({
      instance: opts.instance,
      transition: opts.transition,
      userId: starter ?? opts.userId ?? null,
      mode: opts.source === 'auto' || starter ? 'auto' : 'inline',
      ...(starter
        ? {
            recordLabel: await resolveFriendlyId(
              opts.instance.collection,
              opts.instance.item
            ).catch(() => null)
          }
        : {})
    })
  }
  const release = holdTransitionFlight(opts.instance.collection, opts.instance.item)
  try {
    const applied = await applyTransitionInner(opts)
    await run?.moved(applied.newStateObj?.label ?? null)
    return applied
  } catch (err) {
    await run?.refused(err)
    throw err
  } finally {
    release()
  }
}

interface ApplyTransitionOpts {
  instance: WorkflowInstance
  transition: WorkflowTransition
  userId?: string | null
  comment?: string | null
  source?: 'manual' | 'auto'
  /** Collect the `workflow-transition` event instead of firing it — the auto
   *  chain fires every hop's event once the chain settles (flushChainEvents). */
  deferEvents?: DeferredTransitionEvent[]
  /** The record's run, already held by the caller (a background move that
   *  answered before it finished). Closed here with how the move ended. */
  run?: TransitionRunHandle | null
  /** The person whose move set this automatic one off, when they were answered
   *  before it ran: a run this move takes (it is marked to run in the
   *  background) is theirs, `background`, and they are told how it ended. */
  runStarter?: string | null
}

export interface DeferredTransitionEvent {
  payload: Record<string, unknown>
  fire: () => void
}

/**
 * Fire the events an auto chain collected, in order, each marked with whether
 * it was the chain's LAST hop. Every hop still reaches every flow (a partner
 * write-back must see each state), but a flow that tells PEOPLE can stop on
 * `final_in_chain == false` — "now Order Submission" and "now Completed" went
 * out in the same second for one IR (army4 a14-5). `chain_final_state` names
 * where the record ended up. Never throws.
 */
export function flushChainEvents(events: DeferredTransitionEvent[]): void {
  const last = events.length - 1
  if (last < 0) return
  const finalState = events[last].payload.to_state ?? null
  events.forEach((e, i) => {
    e.payload.final_in_chain = i === last
    e.payload.chain_final_state = finalState
    e.payload.chain_length = events.length
    try {
      e.fire()
    } catch {
      /* trigger emission is best-effort */
    }
  })
  events.length = 0
}

// ─── Records mid-transition (#818) ───────────────────────────────────────────
// A transition's actions write onto the record THROUGH THE ITEMS SERVICE, so
// the record's own after-hooks fire — including the auto-transition hook
// (hooks/workflow-auto.ts). Left alone, a blocking action's writeback would
// evaluate auto transitions against the state the record is LEAVING while the
// transition is still deciding, and a post action's writeback would race the
// caller's own runAutoTransitions and could fire the same auto transition
// twice. While a record is in flight its hook-driven re-evaluation is skipped;
// whoever applied the transition re-evaluates once it has landed (the manual
// endpoint chains runAutoTransitions, runAutoTransitions re-reads after each
// hop). Per process — the writes and their hooks run in the same process — and per app: on a
// shared deployment two apps may hold the same record id, and one app's transition in flight must
// never skip another's.
const transitionsInFlight = new Map<string, number>()

function flightKey(collection: string, item: string | number): string {
  return appKey(`${collection}:${String(item).toUpperCase()}`)
}

export function isTransitionInFlight(collection: string, item: string | number): boolean {
  return (transitionsInFlight.get(flightKey(collection, item)) ?? 0) > 0
}

/** Mark a record's transition in flight (in the current app); the returned function ends it. */
export function holdTransitionFlight(collection: string, item: string | number): () => void {
  const key = flightKey(collection, item)
  transitionsInFlight.set(key, (transitionsInFlight.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (transitionsInFlight.get(key) ?? 1) - 1
    if (left > 0) transitionsInFlight.set(key, left)
    else transitionsInFlight.delete(key)
  }
}

async function applyTransitionInner(opts: ApplyTransitionOpts): Promise<ApplyTransitionResult> {
  const { instance, transition } = opts
  const previousState = instance.current_state

  // Return-to-previous (uncancel, generalized): a to_previous transition
  // targets whatever state the record was in before entering the current
  // one, mined from history. The row's own to_state is the fallback when no
  // usable history exists (started directly in this state, prior state
  // deleted from the template).
  let nominalTarget = transition.to_state
  if (coerceBool((transition as { to_previous?: boolean | number }).to_previous)) {
    const prev = await resolvePreviousState(instance)
    if (prev) nominalTarget = prev
  }

  // Resolve skip criteria — may advance past the nominal target state
  const resolvedTarget = await resolveTransitionTarget(
    nominalTarget,
    instance.template,
    instance.collection,
    instance.item,
    instance.id,
    db
  )
  const newState = resolvedTarget?.id ?? transition.to_state

  // A person's send back to a step this record skips (army 9 b06): the engine
  // would walk it forward again past the skipped steps — never to the step
  // asked for. Refused before anything is written, like a bounce below; the
  // instance read no longer offers these moves (send-back-skips.ts).
  // Return-to-previous moves (Uncancel) are judged by the bounce rule only.
  const skippedSendBack =
    opts.source !== 'auto' &&
    !coerceBool((transition as { to_previous?: boolean | number }).to_previous) &&
    String(newState).toUpperCase() !== String(nominalTarget).toUpperCase() &&
    previousState != null &&
    isSendBackMove(
      { to_state: nominalTarget },
      (await db<WorkflowState>('nivaro_workflow_states')
        .whereIn('id', [previousState, nominalTarget])
        .select('id', 'sort')) as Array<{ id: string; sort: number | null }>,
      previousState
    )
  // A person's move that would only come back to where the record is: refuse
  // it, say why (army5 b06-N6). Auto transitions keep their own rules.
  if (
    skippedSendBack ||
    (opts.source !== 'auto' && bouncesBack(previousState, nominalTarget, newState))
  ) {
    const target = (await db<WorkflowState>('nivaro_workflow_states')
      .where({ id: nominalTarget })
      .first()) as WorkflowState | undefined
    const subject = await resolvePipelineSubject(instance.collection, instance.item)
    const detail = target
      ? await evaluateSkipCriteriaDetailed(
          target.id,
          await fetchPipelineRecord(instance.collection, instance.item),
          instance.id,
          subject.collection,
          subject.itemId,
          db
        ).catch(() => ({ skipped: false, reasons: [] as string[] }))
      : { skipped: false, reasons: [] as string[] }
    const noOwners =
      detail.reasons.some((r) => /no owner/i.test(r)) ||
      (detail.reasons.length === 0 && !!target && coerceBool(target.skip_if_no_owners))
    throw new TransitionNoTargetError(
      noTargetMessage(
        target?.label ?? 'That step',
        !!noOwners,
        detail.reasons.find((r) => !/no owner/i.test(r)) ?? null
      ),
      noOwners ? 'NO_TARGET_OWNERS' : 'TARGET_SKIPPED'
    )
  }

  // Blocking actions (e.g. an ERP order submission) run BEFORE anything mutates:
  // a failure throws TransitionBlockedError and the record stays in its
  // current state — no order number, no state change.
  {
    const targetStateObj = (await db<WorkflowState>('nivaro_workflow_states')
      .where({ id: newState })
      .first()) as WorkflowState | undefined
    const { blockedError, blockedClass } = await runTransitionActions({
      transition,
      instance,
      // The full row, matching the 'post' phase call below — a blocking
      // action's Liquid scope must see the same `state` shape a post one
      // does (external_label included), not a hand-narrowed {key, label}.
      newStateObj: targetStateObj ?? null,
      userId: opts.userId ?? null,
      phase: 'blocking',
      requestedVia: opts.source === 'auto' || !opts.userId ? 'auto-transition' : 'transition'
    })
    if (blockedError) throw new TransitionBlockedError(blockedError, blockedClass ?? null)
  }
  const newStateObj =
    resolvedTarget ??
    (await db<WorkflowState>('nivaro_workflow_states').where({ id: newState }).first()) ??
    null

  // #645 — a delegate moving a record for an out-of-office owner of the step
  // they are leaving. Resolved before the instance moves (the step's owners
  // are the CURRENT state's); stamped only once migration 395 has run —
  // otherwise the comment keeps carrying "(as delegate for …)".
  const onBehalfOf =
    opts.source === 'auto'
      ? null
      : await resolveOnBehalfOf({
          actorId: opts.userId ?? null,
          stateId: previousState,
          instanceId: instance.id,
          collection: instance.collection,
          item: instance.item
        })
  const behalfStored =
    onBehalfOf != null && (await hasColumn('nivaro_workflow_history', 'on_behalf_of'))

  // Pings written before this moment belong to the states the record left.
  const movedAt = new Date()

  await db('nivaro_workflow_instances')
    .where({ id: instance.id })
    .update({
      current_state: newState,
      completed_at: newStateObj && coerceBool(newStateObj.is_terminal) ? new Date() : null
    })
  // #1217: the record moved — whatever auto transition was held on this
  // instance belongs to a state it has left.
  await clearAutoFailures({ instanceId: String(instance.id) })

  const historyRet = (await db('nivaro_workflow_history')
    .insert({
      instance: instance.id,
      transition: transition.id,
      from_state: previousState,
      to_state: newState,
      user: opts.userId ?? null,
      ...(behalfStored ? { on_behalf_of: onBehalfOf } : {}),
      comment: behalfStored
        ? (opts.comment ?? null)
        : await annotateDelegateComment(opts.userId ?? null, opts.comment ?? null),
      timestamp: new Date(),
      // #518: an auto transition (or one no person drove) is the machine's
      // entry, whatever its comment happens to say.
      ...(await originFields(
        'nivaro_workflow_history',
        opts.source === 'auto' || !opts.userId ? 'machine' : 'person'
      )),
      ...(await chainFields('nivaro_workflow_history'))
    })
    // History can carry a trigger (efp-ops' current-state snapshot): OUTPUT
    // without INTO is refused there (services/trigger-safe.ts).
    .returning('id', TRIGGER_SAFE)) as Array<number | { id: number }>
  const firstHistory = historyRet[0]
  // tedious hands an OBJECT back from .returning on this stack.
  const rawHistoryId =
    typeof firstHistory === 'object' && firstHistory !== null
      ? Number(firstHistory.id)
      : firstHistory != null
        ? Number(firstHistory)
        : null
  const historyId = rawHistoryId != null && Number.isFinite(rawHistoryId) ? rawHistoryId : null
  // View-as (admins-only attribution): the admin behind this move, on its own activity row.
  noteViewAsHistory({
    instance: instance.id,
    from_state: previousState,
    to_state: newState,
    history_id: historyId
  })
  // What this transition sets off (post-phase actions, the flow trigger)
  // hangs under its history row in the integration event chain.
  const historyStep = historyId ? `history:${historyId}` : 'history:unknown'

  // Transitions never pass through the generic collection-write hook — keep
  // materialized queue caches current explicitly.
  await syncMaterializedQueueItem(instance.collection, instance.item)

  const mirroredField = await syncStateField(instance.collection, instance.item, newStateObj)
  // #1824: open copies of this record (and list rows) refetch the pipeline
  // instead of keeping the old state until a reload. An addendum instance also
  // tells its parent record, whose addendum view shows the status (#1873).
  // The mirrored legacy state column rides the SAME notice (its name), so list columns re-read.
  announceRecordAspect(instance.collection, instance.item, '$state', mirroredField)
  if (instance.collection === 'nivaro_addendums') void announceAddendumChange(String(instance.item))
  // Extensions' after-move hooks (ctx.transitions.onAfterMove): the move and its mirror landed.
  // Never awaited; an automatic hop (runAutoTransitions) says so.
  fireAfterMove({
    collection: instance.collection,
    item: String(instance.item),
    fromState: { id: previousState },
    toState: newStateObj?.key ?? { id: newState },
    transitionId: transition.id != null ? String(transition.id) : null,
    automatic: opts.source === 'auto',
    user: opts.userId ? { id: opts.userId } : undefined
  })
  // #647: a state move wakes notifications snoozed until the record changes
  // (an addendum instance wakes its own row; subject resolution is the reader's).
  void import('./notification-snooze.js')
    .then((m) => m.wakeOnChange(instance.collection, instance.item, opts.userId ?? null, 'moved'))
    .catch(() => {})

  const updatedInstance = (await db<WorkflowInstance>('nivaro_workflow_instances')
    .where({ id: instance.id })
    .first()) as WorkflowInstance | undefined

  // Transition actions (external submissions etc.) — never block or fail the
  // transition itself.
  try {
    await withChainStep(historyStep, () =>
      runTransitionActions({
        transition,
        instance: updatedInstance ?? instance,
        newStateObj,
        userId: opts.userId ?? null,
        phase: 'post',
        requestedVia: opts.source === 'auto' || !opts.userId ? 'auto-transition' : 'transition'
      })
    )
  } catch {
    /* logged inside runTransitionActions */
  }

  // Fire the core 'workflow-transition' flow trigger with resolved owners of
  // the NEW state — lets admins compose notifications (mail/in-app/webhook)
  // as ordinary flows instead of hardcoded behavior. Fire-and-forget.
  try {
    const prevStateObj = previousState
      ? await db<WorkflowState>('nivaro_workflow_states').where({ id: previousState }).first()
      : null
    // State timing tokens (#393): when the record ENTERED the state it just
    // left, and how long it sat there — templated as {{entered_previous_state_at}}
    // / {{hours_in_previous_state}} in flow mail/notification ops.
    let enteredPrevAt: Date | null = null
    if (previousState) {
      try {
        const entry = (await db('nivaro_workflow_history')
          .where({ instance: instance.id, to_state: previousState })
          .orderBy('timestamp', 'desc')
          .first('timestamp')) as { timestamp?: Date } | undefined
        enteredPrevAt = entry?.timestamp ? new Date(entry.timestamp) : null
      } catch {
        enteredPrevAt = null
      }
    }
    const payload = await buildTransitionEventPayload({
      instance,
      newStateObj: newStateObj ?? null,
      prevStateObj: prevStateObj ?? null,
      transitionId: transition.id,
      transitionLabel: transition.label,
      transitionText: transition.notify_text ?? null,
      source: opts.source ?? 'manual',
      comment: opts.comment ?? null,
      userId: opts.userId ?? null,
      onBehalfOf: behalfStored ? onBehalfOf : null,
      enteredPrevAt
    })
    const fire = () => {
      withChainStep(historyStep, () =>
        emitTrigger(
          'workflow-transition',
          payload,
          console as unknown as Parameters<typeof emitTrigger>[2],
          opts.userId ?? undefined,
          // One record's transition events reach their flows in the order they
          // happened, so a partner push for an older state never lands last.
          { orderKey: `${instance.collection}:${instance.item}` }
        )
      )
      // Where the record came to rest (an auto chain's last hop only): the
      // "Waiting on you" pings of people who no longer own it retire, and a
      // step nobody can act on tells the administrators (army5 b06-N3,
      // b02-N2/b13-N1).
      if (payload.final_in_chain !== false) {
        void retirePingsFor(payload, movedAt)
        void noticeGapFor(newStateObj ?? null, payload)
        void watchListAfterMove(payload)
      }
    }
    // Inside an auto chain (runAutoTransitions) the event waits until the
    // chain settles, so each hop can say whether it was the last one.
    if (opts.deferEvents) opts.deferEvents.push({ payload, fire })
    else fire()
    // Record rooms (#933, #948): a line in the record's chat room when the
    // room type opted in, and the new owners follow the room when it opted in.
    if (instance.collection !== 'nivaro_addendums') {
      const p = payload as unknown as {
        actor_name?: string | null
        owners?: Array<{ id: string }>
      }
      void (async () => {
        try {
          const { postRecordActivity, followRecordRoom } = await import('./chat-records.js')
          const { getApp } = await import('./io-holder.js')
          const app = getApp()
          const from = prevStateObj?.label ?? prevStateObj?.key ?? 'the start'
          const to = newStateObj?.label ?? newStateObj?.key ?? 'a new state'
          const who = p.actor_name || (opts.source === 'auto' ? 'An automatic rule' : 'Someone')
          const text = `${who} moved this from ${from} to ${to}${
            transition.label ? ` (${transition.label})` : ''
          }${opts.comment ? ` — “${String(opts.comment).slice(0, 300)}”` : ''}`
          if (app) await postRecordActivity(app, instance.collection, instance.item, text)
          await followRecordRoom(
            instance.collection,
            instance.item,
            (p.owners ?? []).map((o) => String(o.id))
          )
        } catch {
          /* chat is decoration here */
        }
      })()
    }
  } catch {
    /* trigger emission is best-effort */
  }

  // Auto-watch (#400): the person who moved the record starts watching it.
  void ensureAutoWatch(opts.userId ?? undefined, instance.collection, instance.item, 'transitioned')

  // State-scoped notification subscriptions (multi-dim filters) — best-effort.
  if (newStateObj) {
    import('../hooks/notification-subscriptions.js')
      .then(async ({ fireWorkflowStateSubscriptions }) =>
        fireWorkflowStateSubscriptions({
          collection: instance.collection,
          item: instance.item,
          friendlyId: await resolveFriendlyId(instance.collection, instance.item),
          stateKey: newStateObj.key,
          stateLabel: newStateObj.label,
          transitionLabel: transition.label,
          actorUserId: opts.userId ?? null
        })
      )
      .catch(() => {})
  }

  // ── Addendum workflow outcomes (pipeline-driven approvals) ────────────────
  // An addendum's workflow reaching a TERMINAL state IS its decision — without
  // this, a pipeline-run addendum sat at status 'draft' forever while its
  // approvals completed (applyAddendumOutcome, also run by an admin's forced move).
  if (instance.collection === 'nivaro_addendums' && newStateObj?.is_terminal) {
    void applyAddendumOutcome(
      { id: String(instance.id), item: String(instance.item) },
      newStateObj,
      opts.userId ?? null
    )
  }

  return { updatedInstance, newStateObj, previousState, history_id: historyId }
}

/** The automatic transitions that may leave the instance's current state, in
 *  the template's priority order — what runAutoTransitions picks from. */
async function autoCandidatesFor(
  instance: Pick<WorkflowInstance, 'template' | 'current_state'>
): Promise<WorkflowTransition[]> {
  return (await db<WorkflowTransition>('nivaro_workflow_transitions')
    .where({ template: instance.template, auto_trigger: true })
    .where((qb) => qb.where({ from_state: instance.current_state }).orWhereNull('from_state'))
    .whereNot({ to_state: instance.current_state ?? '' })
    .orderBy('sort')) as WorkflowTransition[]
}

/**
 * Whether the automatic moves that may follow from the instance's current
 * state include one marked to run in the background (transition-runs.ts) — a
 * move that calls another system and may take as long as it answers. A
 * person's move that lands here is answered before that chain runs
 * (record-transition.ts): production 2026-11-16, every inventory request
 * Approve that set off "Auto-submit (MDSi)" held the click 8–26 s, all but
 * ~1 s of it MDSi answering. Never throws: unknown = no.
 */
export async function autoChainRunsInBackground(
  instance: Pick<WorkflowInstance, 'template' | 'current_state' | 'completed_at'> | undefined
): Promise<boolean> {
  if (!instance || instance.completed_at || !instance.current_state) return false
  try {
    return (await autoCandidatesFor(instance)).some((t) => runsInBackground(t.actions))
  } catch {
    return false
  }
}

/**
 * Fire eligible auto transitions for an item: transitions flagged auto_trigger
 * whose from_state matches the instance's current state (or null = any) and
 * whose condition_rules pass against the live record (dotted paths + date ops
 * supported). Chains until nothing more fires (cap 5). Never throws.
 */
export async function runAutoTransitions(
  collection: string,
  item: string,
  opts: {
    /** The chain's events so far — a person's move that set this chain off
     *  (army 11 o3: "Submitted in Fusion (manual)" mailed the requester "now
     *  Order Submission — waiting on you" and, 0.5 s later, "now Completed").
     *  Given, the hops join it and the CALLER flushes; the person's move is
     *  then not the chain's last hop, so people hear only where it ended. */
    deferred?: DeferredTransitionEvent[]
    /** The person whose move set this chain off and who was answered before
     *  it ran (record-transition.ts): a hop marked to run in the background
     *  holds the record's run in their name (applyTransition `runStarter`). */
    startedBy?: string | null
  } = {}
): Promise<void> {
  const ownsChain = !opts.deferred
  // Every hop's event waits for the chain to settle (flushChainEvents).
  const deferred: DeferredTransitionEvent[] = opts.deferred ?? []
  // Mid-transition (a transition action's writeback fired this through the
  // record's after-hook): the transition's caller re-evaluates once it lands.
  if (isTransitionInFlight(collection, item)) return
  try {
    // Each hop hangs under the history row of the hop before it, so a chain
    // of auto transitions reads as a chain, not as siblings.
    let prevHistory: number | null = null
    for (let hop = 0; hop < 5; hop++) {
      const instance = (await db<WorkflowInstance>('nivaro_workflow_instances')
        .where({ collection, item })
        .first()) as WorkflowInstance | undefined
      if (!instance || instance.completed_at) return

      const candidates = await autoCandidatesFor(instance)
      if (candidates.length === 0) return

      const record = await fetchRecordForConditions(
        collection,
        item,
        candidates.map((c) => c.condition_rules)
      )
      const fired = candidates.find((c) => evaluateConditionRules(c.condition_rules, record))
      if (!fired) return

      // #1217: a transition whose blocking action failed with the same
      // payload it would send now is left alone — re-sending identical bytes
      // to a partner that refused them only adds failed submissions. The
      // first match stays the only candidate (sort order is the template's
      // priority); a held one means nothing fires this round.
      if (
        await autoTransitionHeld({ id: String(instance.id), collection, item: String(item) }, fired)
      ) {
        return
      }

      let res: ApplyTransitionResult
      try {
        res = await withChainStep(
          prevHistory ? `history:${prevHistory}` : (currentChain()?.parent ?? 'auto'),
          () =>
            applyTransition({
              instance,
              transition: fired,
              userId: null,
              comment: `auto: ${fired.label}`,
              source: 'auto',
              deferEvents: deferred,
              ...(opts.startedBy ? { runStarter: opts.startedBy } : {})
            })
        )
      } catch (err) {
        // Someone's run of a background move holds the record: nothing was
        // sent and nothing failed. The next evaluation looks again.
        if (err instanceof TransitionRunningError) return
        if (!(err instanceof TransitionBlockedError)) throw err
        // Remember the refusal with what the blocking actions would send NOW —
        // after the on_failure writebacks landed — so the next evaluation
        // compares like for like.
        await recordAutoFailure({
          instance: { id: String(instance.id), collection, item: String(item) },
          transition: { id: String(fired.id), label: fired.label },
          errorClass: err.errorClass,
          error: err.message,
          payloadHash: await blockingPayloadHash(fired, { collection, item: String(item) })
        })
        return
      }
      prevHistory = res.history_id
      await logActivity({
        action: 'pipeline-transition',
        collection,
        item,
        user: null,
        comment: `auto-transition "${fired.label}"`
      })
    }
  } catch (err) {
    console.error({ err, collection, item }, 'runAutoTransitions failed')
  } finally {
    if (ownsChain) flushChainEvents(deferred)
  }
}

/**
 * Periodic sweep: re-evaluate auto transitions for every open instance whose
 * template has any — catches date-based conditions that become true purely by
 * time passing (e.g. within_days). Bounded per template.
 */
export async function sweepAutoTransitions(): Promise<void> {
  try {
    // `.distinct(col).pluck(col)` on mssql doubles the column and hands back
    // NESTED arrays — the template bound as `[id, id]` failed 'Invalid string'
    // on every sweep since it shipped. Map the distinct rows explicitly.
    const autoTemplates = [
      ...new Set(
        (
          (await db('nivaro_workflow_transitions')
            .where({ auto_trigger: true })
            .distinct('template')) as Array<{ template: string }>
        ).map((r) => String(r.template))
      )
    ]
    for (const template of autoTemplates) {
      const fromStates = [
        ...new Set(
          (
            (await db('nivaro_workflow_transitions')
              .where({ template, auto_trigger: true })
              .distinct('from_state')) as Array<{ from_state: string | null }>
          ).map((r) => (r.from_state == null ? null : String(r.from_state)))
        )
      ]
      let q = db('nivaro_workflow_instances').where({ template }).whereNull('completed_at')
      if (!fromStates.includes(null)) {
        q = q.whereIn(
          'current_state',
          fromStates.filter((s): s is string => s !== null)
        )
      }
      const instances = (await q.select('collection', 'item').limit(5000)) as Array<{
        collection: string
        item: string
      }>
      // AUTO_SWEEP_CONCURRENCY records at once (default 1 — every move may be a partner call).
      await runWithWidth(
        instances,
        autoSweepWidth(),
        async (inst) => {
          await runAutoTransitions(inst.collection, inst.item)
          // One record done: a sweep with many partner submits (~15 s each) is busy, not hung.
          noteCronProgress()
        },
        (err, inst) =>
          console.error(
            { err, collection: inst.collection, item: inst.item },
            'auto-sweep record failed'
          )
      )
    }
  } catch (err) {
    console.error({ err }, 'sweepAutoTransitions failed')
  }
}

/**
 * Delegate transparency (#102): when the acting user is currently covering
 * for someone (their id sits in another user's delegate_id while that user is
 * OOO), the history comment records "as delegate for X" — audits can tell who
 * was supposed to sign. Best-effort; never blocks the transition.
 */
async function annotateDelegateComment(
  userId: string | null,
  comment: string | null
): Promise<string | null> {
  if (!userId) return comment
  try {
    const principals = (await db('nivaro_users')
      .where({ delegate_id: userId, is_out_of_office: true })
      .limit(3)
      .select('first_name', 'last_name', 'email')) as Array<{
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    if (principals.length === 0) return comment
    const names = principals
      .map((p) => [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || '?')
      .join(', ')
    const note = `(as delegate for ${names})`
    return comment ? `${comment} ${note}` : note
  } catch {
    return comment
  }
}

/**
 * An addendum's decision when its pipeline reaches a TERMINAL state: reject-ish
 * terminal states (key/label naming reject, denied or cancel) mark it rejected;
 * any other terminal state approves + applies it through the shared service (same
 * apply-back, line changes and auto-PDF as the panel's Approve button). Run by a
 * transition AND by an administrator's forced move (pipeline-move-state.ts): a move
 * to Completed used to leave the addendum a draft with nothing applied — the pipeline
 * read Completed while the CAR and its project's PUB'd Amount kept the old figure
 * (prod 2026-12-03, CM27-80965). Only a draft / review addendum is decided; never throws.
 */
export async function applyAddendumOutcome(
  instance: { id: string; item: string },
  state: { key?: string | null; label?: string | null },
  userId: string | null
): Promise<void> {
  try {
    const rejectish = /reject|denied|cancel/i.test(`${state.key ?? ''} ${state.label ?? ''}`)
    if (rejectish) {
      await db('nivaro_addendums')
        .where({ id: instance.item })
        .whereIn('status', ['draft', 'review'])
        .update({ status: 'rejected', updated_at: new Date() })
      void announceAddendumChange(instance.item)
      return
    }
    const { addendumMachineApprover, applyAddendumApproval } = await import('./addendum-approve.js')
    const { getApp } = await import('./io-holder.js')
    // An auto transition has no person; the last one who moved it approves,
    // or its line changes are skipped (TP26-79847).
    const author = (
      (await db('nivaro_addendums').where({ id: instance.item }).first('created_by')) as
        | { created_by: string | null }
        | undefined
    )?.created_by
    const approver = userId ?? (await addendumMachineApprover(instance.id, author ?? null))
    await applyAddendumApproval(instance.item, approver, {
      allowedFromStatuses: ['draft', 'review'],
      app: getApp()
    })
    void announceAddendumChange(instance.item)
  } catch (err) {
    console.warn('[workflow-transitions] addendum outcome sync failed:', err)
  }
}
