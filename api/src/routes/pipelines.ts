import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { whereEqualsCi } from '../db/dialect/h2.js'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { hasColumn } from '../lib/column-probe.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { requireAdmin, requireAdminOrPermission, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { activeAddendumInstances } from '../services/addendum-summary.js'
import { buildApprovalBrief } from '../services/approval-brief.js'
import { clearAutoFailures, heldForInstance } from '../services/auto-transition-memory.js'
import { blockedMoveReasons, requiredRoleIds, roleAllows } from '../services/blocked-moves.js'
import { excludeBranchChildren, findRecordInstance } from '../services/branch-instances.js'
import {
  type BranchLane,
  type BranchLanes,
  buildBranchLanes,
  lifecycleOf
} from '../services/branch-lanes.js'
import { chainFields } from '../services/chain-columns.js'
import { getCollection } from '../services/collections.js'
import { staleConfigRefusal } from '../services/config-watch.js'
import { PIPELINES_EDIT } from '../services/core-permissions/integrations-people-ops.js'
import {
  PIPELINES_EDIT_OWNER_MATRIX,
  RECORDS_REASSIGN_OWNERS
} from '../services/core-permissions/records-workflow.js'
import { getCumulativeFlow, parseCfdParams } from '../services/cumulative-flow.js'
import { selectInChunks, whereInList } from '../services/db-batch.js'
import { editLockVerdictFor } from '../services/edit-lock.js'
import { idempotencyPreHandler } from '../services/idempotency.js'
import { assertInstanceAccess, InstanceAccessError } from '../services/instance-guard.js'
import { writeStartHistory } from '../services/instance-start.js'
import { adminOnlyMoveMessages, holdsForceMove } from '../services/manual-transition-gate.js'
import { originFields, originSelect } from '../services/note-authorship.js'
import { holderPipelineListFilter, pipelineEditGate } from '../services/ops-permission-gates.js'
import {
  canonicalTeamIds,
  canonicalUserIds,
  ownGroupEditRefusal,
  selfAssignRefusal
} from '../services/owner-self-assign.js'
import { can, getAllowedFields } from '../services/permissions.js'
import {
  notePreviewRead,
  type PreviewPerson,
  previewPersonFor
} from '../services/pipeline-as-user.js'
import type { UnavailableChainOwner } from '../services/pipeline-chain.js'
import {
  bustOwnerGroupCache,
  isInactivePerson,
  resolveStateOwners,
  resolveStateOwnersBatch
} from '../services/pipeline-engine.js'
import { type LintState, type LintTransition, lintTemplate } from '../services/pipeline-lint.js'
import { loadPipelineOutline } from '../services/pipeline-outline-load.js'
import { ADDENDUM_COLLECTION } from '../services/pipeline-subject.js'
import { withReadGate } from '../services/read-gate.js'
import { registerReadinessCheck } from '../services/readiness.js'
import {
  checkTransitionOwner,
  compileAccessGates,
  movesToOpen,
  offeredToActor,
  visibleIds
} from '../services/record-access.js'
import { ownerSetupFor } from '../services/record-header-signals.js'
import { pickInstance } from '../services/record-state.js'
import {
  formatWorkflowState,
  lockAckFrom,
  runRecordTransition
} from '../services/record-transition.js'
import { permissionsForLists, roleListMatches } from '../services/role-list-access.js'
import { labelSeatFilters } from '../services/seat-labels.js'
import { skippedSendBackTargets, withoutSkippedSendBacks } from '../services/send-back-skips.js'
import { loadSignOffs } from '../services/sign-offs.js'
import { hasPermission } from '../services/special-permissions.js'
import { parseIdList } from '../services/start-state.js'
import {
  announceStateMoved,
  announceStatesMoved,
  announceTemplateGone
} from '../services/state-moved.js'
import { fireAfterMove } from '../services/transition-after-move.js'
import { type TransitionAdvisory, transitionAdvisories } from '../services/transition-checks.js'
import {
  canonicalizeOpenWhenStates,
  describeOpenWhen,
  normalizeOpenWhen,
  openTransitionIds,
  openWhenForPatch,
  openWhenRulesFor,
  rewriteOpenWhenStateKey,
  ruleReadJudge,
  settleOpenWhen,
  stepsOfInstanceTemplate
} from '../services/transition-open-when.js'
import { IDENTIFIER_RE } from '../services/transition-requirements.js'
import { runsInBackground, transitionRunState } from '../services/transition-runs.js'
import { noteViewAsHistory, viewAsMovesFor } from '../services/view-as-attribution.js'
import {
  pickRerunAction,
  runTransitionActions,
  validateRerunBody
} from '../services/workflow-actions.js'
import {
  type ConditionRule,
  evalConditionRule,
  evaluateConditionRules,
  fetchRecordForConditions
} from '../services/workflow-conditions.js'
import {
  diffSnapshots,
  readCurrentSnapshot,
  restoreTemplateVersion,
  snapshotTemplateVersion,
  type TemplateSnapshot
} from '../services/workflow-template-versions.js'
import { resolveTransitionTarget } from '../services/workflow-transitions.js'
import type { User } from '../types.js'
import { matchingRules, parseActiveRules, referencedFields } from './at-risk.js'
import { ownerCopyProjectRoutes } from './owner-copy-project.js'
import { ownerMatrixSheetRoutes } from './owner-matrix-sheet.js'
import { ownerMatrixVersionRoutes, registerOwnerMatrixCapture } from './owner-matrix-versions.js'
import { ownerPreviewRoutes } from './owner-preview.js'

// ─── Types ────────────────────────────────────────────────────────────────────

interface WorkflowTemplate {
  id: string
  name: string
  description: string | null
  color: string | null
  icon: string | null
  created_at: Date
  updated_at: Date
}

interface WorkflowState {
  id: string
  template: string
  key: string
  label: string
  color: string | null
  is_initial: boolean
  is_terminal: boolean
  lock_record: boolean
  sort: number
  skip_criteria: string | null
  skip_if_no_owners: boolean
  stage_visibility: string
  owners_not_required?: boolean | number
  description: string | null
  /** The state's name for outside systems — migration 341. NULL = same as label. */
  external_label?: string | null
}

interface WorkflowTransition {
  id: string
  template: string
  from_state: string | null
  to_state: string
  label: string
  color: string | null
  required_roles: string | null
  actions: string | null
  auto_trigger: boolean | number
  to_previous?: boolean | number
  /** Offered from list-row Actions menus (migration 312; default true). */
  in_row_menu?: boolean | number | null
  /** Only the current step's owner (or an admin) may run it (migration 397). */
  require_owner?: boolean | number | null
  allow_creator?: boolean | number | null
  /** With require_owner: anyone may run it while these rules hold — a rule
   *  list, or a map keyed by collection (migration 533, transition-open-when.ts). */
  open_when?: string | null
  /** How the move is described to people in mail / notifications (migration 352). */
  notify_text?: string | null
  sort: number
  group_label: string | null
  condition_rules: string | null
  requirements: string | null
  /** 'none' (act on click) | 'optional' | 'required' — migration 201. */
  comment_mode?: string | null
}

interface WorkflowBinding {
  id: number
  template: string
  collection: string
  state_field: string | null
  state_field_map: string | null
  auto_start: boolean
  auto_start_state: string | null
  owner_fallback_field: string | null
  /** Migration 531: JSON role ids that may create a record in a later step (start-state.ts). */
  start_state_roles?: string | null
  /** Migration 531: JSON state keys those roles may pick; empty = any. */
  start_state_allowed?: string | null
}

/**
 * The start-step settings of a binding write (migration 531), as columns.
 * Absent from the body = untouched; null / [] = cleared. Columns the database
 * does not have yet are left out, so an unmigrated tenant keeps saving.
 */
async function startStateColumns(body: {
  start_state_roles?: unknown
  start_state_allowed?: unknown
}): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {}
  for (const col of ['start_state_roles', 'start_state_allowed'] as const) {
    if (body[col] === undefined) continue
    if (!(await hasColumn('nivaro_workflow_bindings', col))) continue
    const list = parseIdList(body[col])
    out[col] = list.length > 0 ? JSON.stringify(list) : null
  }
  return out
}

/**
 * A binding change adds or removes the `workflow_instance` GraphQL field on the
 * bound collection, which only exists in a rebuilt schema. Rebuilt in the
 * background on this process; other replicas pick it up at their next restart
 * or POST /graphql/rebuild.
 */
function refreshGraphQLForBindings(): void {
  void import('../plugins/graphql.js')
    .then((m) => m.rebuildGraphQLSchema())
    .catch((err) => console.warn('[pipelines] GraphQL rebuild after binding change failed', err))
}

interface WorkflowInstance {
  id: string
  template: string
  collection: string
  item: string
  current_state: string | null
  started_at: Date
  completed_at: Date | null
}

interface OwnerGroup {
  id: string
  template: string
  state: string
  name: string | null
  filters: string | null
  sort: number
  is_default: boolean
  priority: number
  max_wip: number | null
}

interface OwnerGroupUser {
  id: number
  group: string
  user: string
}

interface OwnerDimension {
  id: number
  binding: number
  field: string
  label: string
  sort: number
  is_row_axis: boolean
  required: boolean
  /** JSON: [{parent_field, filter, via_many?}] — cascading option filters. */
  cascade?: string | null
}

interface InstanceOwner {
  id: number
  instance: string
  state: string | null
  user: string
  added_by: string | null
  added_at: Date
}

type SkipOp = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'in' | 'notin'

type SkipCondition =
  | { type: 'no_owners' }
  | { type: 'field_compare'; field: string; op: SkipOp; value: unknown }
  | { type: 'field_empty'; field: string }
  | { type: 'field_nonempty'; field: string }

interface SkipCriteria {
  mode: 'any' | 'all'
  conditions: SkipCondition[]
}

interface ResolvedOwner {
  id: string
  email: string
  first_name: string | null
  last_name: string | null
}

interface RecordFilter {
  field: string
  op: SkipOp
  value: unknown
  id_value?: number | null
}

// Loosely-typed — `type` is the only key enforcement cares about at read time;
// unrecognized types are stored and echoed back untouched (see
// evaluateTransitionRequirements for the forward-compat handling).
interface ParsedRequirement {
  type: string
  collection?: unknown
  fk_field?: unknown
  fields?: unknown
  labels?: unknown
  title?: unknown
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function parseJson(val: string | null | undefined): unknown {
  if (!val) return null
  try {
    return JSON.parse(val)
  } catch {
    return null
  }
}

function toJsonStr(val: unknown): string | null {
  if (val === null || val === undefined) return null
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

function coerceBool(val: unknown): boolean {
  if (typeof val === 'boolean') return val
  if (val === 1 || val === '1' || val === 'true') return true
  return false
}

/** Trimmed, capped, blank → NULL — the state's name for outside systems. */
export function normalizeExternalLabel(v: unknown): string | null {
  if (v == null) return null
  const s = String(v).trim()
  return s ? s.slice(0, 255) : null
}

function formatState(s: WorkflowState) {
  return formatWorkflowState(s)
}

/** Only these three mean anything to the panel; anything else is 'none'. */
function normalizeCommentMode(v: unknown): 'none' | 'optional' | 'required' {
  const m = String(v ?? '').toLowerCase()
  return m === 'optional' || m === 'required' ? m : 'none'
}

/** The record panel's view of a transition — everything but the server-only
 *  post-transition action configs. */
/**
 * Drop a transition's action configs from a response, keeping only how many
 * partner pushes it carries (`pushes`, #616) — the header's push-readiness
 * chip asks the server to pre-flight only the transitions that send something.
 */
/**
 * The active highlight (at-risk) rules one record matches, as chips: name +
 * colour. Only rules whose fields the caller may read are judged (a rule on a
 * hidden field would leak it). Never throws — a failed read shows no chips.
 */
export async function recordFlags(
  user: User | undefined,
  isAdmin: boolean,
  collection: string,
  item: string
): Promise<Array<{ name: string; color: string }>> {
  if (!user || collection.startsWith('nivaro_')) return []
  try {
    const rules = parseActiveRules(
      await db('nivaro_at_risk_rules').where({ collection, is_active: true }).orderBy('id')
    )
    if (rules.length === 0) return []
    const readable = isAdmin ? null : await getAllowedFields(user, 'read', collection)
    const allowed = !readable || readable.includes('*') ? null : new Set(readable)
    const usable = rules.filter((r) =>
      referencedFields(r.conditions).every((f) => !allowed || allowed.has(f))
    )
    if (usable.length === 0) return []
    const fields = [...new Set(usable.flatMap((r) => referencedFields(r.conditions)))]
    const row = (await db(collection).where({ id: item }).first(fields)) as
      | Record<string, unknown>
      | undefined
    if (!row) return []
    return matchingRules(row, usable).map(({ name, color }) => ({ name, color }))
  } catch {
    return []
  }
}

export function stripTransitionActions<T extends { actions?: unknown }>(
  t: T
): Omit<T, 'actions' | 'open_when'> & {
  pushes: number
  order_partners: string[]
  background?: true
} {
  // open_when stays in the pipeline editor: its rules name fields and values a
  // record reader may not see (the blocked tip says only what they may read).
  const { actions, open_when: _openWhen, ...rest } = t as T & { open_when?: unknown }
  const erp = Array.isArray(actions)
    ? (actions.filter(
        (a) => !!a && typeof a === 'object' && (a as { type?: unknown }).type === 'erp_submit'
      ) as Array<{ external_api?: unknown; blocking?: unknown }>)
    : []
  // The partners this move places an ORDER with: a blocking push (the move
  // waits on the partner's yes). Status updates (non-blocking) are not
  // orders. The panel styles these buttons apart from approvals and always
  // asks first, naming the partner (army 11 a2 F2).
  const order_partners = [
    ...new Set(
      erp
        .filter((a) => a.blocking === true || a.blocking === 1 || a.blocking === 'true')
        .map((a) => String(a.external_api ?? '').trim())
        .filter(Boolean)
    )
  ]
  // A move marked to run in the background (transition-runs.ts): the panel
  // asks for it that way and does not hold the click. Absent when not marked.
  return {
    ...rest,
    pushes: erp.length,
    order_partners,
    ...(runsInBackground(actions) ? { background: true as const } : {})
  }
}

function formatTransition(t: WorkflowTransition) {
  return {
    ...t,
    required_roles: parseJson(t.required_roles) as string[] | null,
    actions: parseJson(t.actions) as unknown[] | null,
    auto_trigger: coerceBool(t.auto_trigger),
    to_previous: coerceBool(t.to_previous),
    in_row_menu: t.in_row_menu == null ? true : coerceBool(t.in_row_menu),
    require_owner: coerceBool(t.require_owner),
    allow_creator: coerceBool(t.allow_creator),
    open_when: (parseJson(t.open_when ?? null) ?? null) as
      | ConditionRule[]
      | Record<string, ConditionRule[]>
      | null,
    condition_rules: parseJson(t.condition_rules) as ConditionRule[] | null,
    requirements: parseJson(t.requirements) as ParsedRequirement[] | null
  }
}

// ─── Transition requirements (child-field gates) ───────────────────────────
//
// The gate itself (evaluateTransitionRequirements) lives in
// services/transition-requirements.ts — it's shared by every mutation path
// that can execute a transition, not just this route. This file keeps only
// the 400-message body validator for the create/PATCH routes below.

// 400-message validator for the `requirements` array accepted by the transition
// create/PATCH routes. Only the known `child_fields` shape is validated — other
// `type` values are accepted and stored as-is, mirroring how enforcement treats
// unrecognized types as "no requirement" rather than an error (forward compat
// with the reserved `record_fields` type from the design doc).
function validateRequirements(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) return 'requirements must be an array'
  for (let i = 0; i < value.length; i++) {
    const entry = value[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `requirements[${i}] must be an object`
    }
    const e = entry as Record<string, unknown>
    if (e.type === 'record_fields') {
      if (
        !Array.isArray(e.fields) ||
        e.fields.length === 0 ||
        !e.fields.every((f) => typeof f === 'string' && IDENTIFIER_RE.test(f))
      ) {
        return `requirements[${i}].fields must be a non-empty array of valid identifiers`
      }
      continue
    }
    if (e.type !== 'child_fields') continue
    if (typeof e.collection !== 'string' || !IDENTIFIER_RE.test(e.collection)) {
      return `requirements[${i}].collection must be a valid identifier`
    }
    if (typeof e.fk_field !== 'string' || !IDENTIFIER_RE.test(e.fk_field)) {
      return `requirements[${i}].fk_field must be a valid identifier`
    }
    if (
      !Array.isArray(e.fields) ||
      e.fields.length === 0 ||
      !e.fields.every((f) => typeof f === 'string' && IDENTIFIER_RE.test(f))
    ) {
      return `requirements[${i}].fields must be a non-empty array of valid identifiers`
    }
    if (
      e.display_fields !== undefined &&
      (!Array.isArray(e.display_fields) ||
        !e.display_fields.every((f) => typeof f === 'string' && IDENTIFIER_RE.test(f)))
    ) {
      return `requirements[${i}].display_fields must be an array of valid identifiers`
    }
  }
  return null
}

// ─── Template lint (#1241) ───────────────────────────────────────────────────
async function loadTemplateLint(templateId: string) {
  const tpl = (await db('nivaro_workflow_templates')
    .where({ id: templateId })
    .first('id', 'name')) as { id: string; name: string } | undefined
  if (!tpl) return null
  const [states, transitions] = await Promise.all([
    db('nivaro_workflow_states')
      .where({ template: templateId })
      .orderBy('sort')
      .select('id', 'key', 'label', 'is_initial', 'is_terminal', 'sort') as Promise<LintState[]>,
    db('nivaro_workflow_transitions')
      .where({ template: templateId })
      .select(
        'id',
        'from_state',
        'to_state',
        'label',
        'condition_rules',
        'auto_trigger'
      ) as Promise<LintTransition[]>
  ])
  return { template_id: tpl.id, template_name: tpl.name, ...lintTemplate(states, transitions) }
}

/**
 * The collections whose records move through a template: its bindings, plus
 * addendums when addendums run it (an addendum layout names it, or an addendum
 * instance already uses it). A move's open_when can
 * differ per collection (transition-open-when.ts), so the editor shows one
 * rule set for each. Best effort: a failed probe leaves addendums out.
 */
async function templateRecordCollections(templateId: string, bound: string[]): Promise<string[]> {
  const out = [...new Set(bound)]
  if (out.includes(ADDENDUM_COLLECTION)) return out
  const viaLayout = await db('nivaro_collection_layouts')
    .where({ layout_type: 'addendum', workflow_template_id: templateId })
    .first('id')
    .catch(() => null)
  const viaInstance = viaLayout
    ? null
    : await db('nivaro_workflow_instances')
        .where({ template: templateId, collection: ADDENDUM_COLLECTION })
        .first('id')
        .catch(() => null)
  if (viaLayout || viaInstance) out.push(ADDENDUM_COLLECTION)
  return out
}

// ─── Routes ──────────────────────────────────────────────────────────────────
let ownerFilterCheckRegistered = false

/**
 * Lanes for the most recent parallel split on a record's instance (#1240):
 * the branch children's states + history, owners of every still-open branch.
 * Null when the instance never split. Best-effort — the caller swallows.
 */
async function loadBranchLanes(
  instance: WorkflowInstance,
  history: Array<Record<string, unknown>>,
  states: WorkflowState[]
): Promise<(BranchLanes & { lanes: Array<BranchLane & { owners: BranchOwner[] }> }) | null> {
  const { collection } = instance
  const item = String(instance.item)
  const asRow = (h: Record<string, unknown>) => ({
    comment: (h.comment as string | null) ?? null,
    transition: (h.transition as string | null) ?? null
  })
  if (!history.some((h) => lifecycleOf(asRow(h))?.action === 'split')) return null
  const parentHistory = history.map((h) => ({
    id: Number(h.id),
    transition: (h.transition as string | null) ?? null,
    from_state: (h.from_state as string | null) ?? null,
    to_state: String(h.to_state),
    comment: (h.comment as string | null) ?? null,
    timestamp: h.timestamp as Date
  }))
  let splitChildren: string[] = []
  for (const h of [...parentHistory].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime() || a.id - b.id
  )) {
    const c = lifecycleOf(h)
    if (c?.action === 'split' && Array.isArray(c.children)) splitChildren = c.children.map(String)
  }
  if (splitChildren.length === 0) return null
  const [children, childHistory] = await Promise.all([
    // Only instances of THIS record and template — an id in a comment is
    // never trusted to reach another record's instance (or its owners).
    db('nivaro_workflow_instances')
      .whereIn('id', splitChildren)
      .where({ collection, item, template: instance.template })
      .select('id', 'current_state', 'completed_at', 'started_at'),
    db('nivaro_workflow_history as h')
      .leftJoin('nivaro_users as u', 'h.user', 'u.id')
      .whereIn('h.instance', splitChildren)
      .select(
        'h.id',
        'h.instance',
        'h.user',
        'h.transition',
        'h.from_state',
        'h.to_state',
        'h.comment',
        'h.timestamp',
        'u.first_name',
        'u.last_name',
        'u.email as user_email'
      )
  ])
  const lanes = buildBranchLanes({
    parentInstanceId: instance.id,
    parentHistory,
    children,
    childHistory,
    states: states.map((s) => ({
      id: s.id,
      label: s.label,
      color: s.color ?? null,
      is_terminal: s.is_terminal as boolean
    }))
  })
  if (!lanes) return null
  const open = lanes.lanes.filter((l) => !l.terminal && l.current)
  const owners =
    open.length > 0
      ? await resolveStateOwnersBatch(
          open.map((l) => ({
            key: l.instance_id,
            stateId: (l.current as { id: string }).id,
            instanceId: l.instance_id,
            collection,
            itemId: item
          }))
        )
      : new Map()
  return {
    ...lanes,
    lanes: lanes.lanes.map((l) => ({
      ...l,
      owners: ((owners.get(l.instance_id) ?? []) as ResolvedOwner[]).map((o) => ({
        id: o.id,
        name: [o.first_name, o.last_name].filter(Boolean).join(' ') || o.email
      }))
    }))
  }
}

interface BranchOwner {
  id: string
  name: string
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** One instance per record id, picked like findRecordInstance (pickInstance). */
export function pickInstancePerItem<
  T extends { id: string; item: string; completed_at: Date | null; started_at: Date | null }
>(rows: T[]): T[] {
  const byItem = new Map<string, T[]>()
  for (const r of rows) {
    const k = String(r.item)
    const list = byItem.get(k)
    if (list) list.push(r)
    else byItem.set(k, [r])
  }
  const out: T[] = []
  for (const list of byItem.values()) {
    const pick = list.length === 1 ? list[0] : (pickInstance(list) as T | undefined)
    if (pick) out.push(pick)
  }
  return out
}

/** Bindings with their owner dimensions (flags and cascade parsed), in dimension order. */
async function withOwnerDimensions<B extends { id: number }>(
  bindings: B[]
): Promise<Array<B & { dimensions: OwnerDimension[] }>> {
  const bindingIds = bindings.map((b) => b.id)
  const dimensions = bindingIds.length
    ? await db<OwnerDimension>('nivaro_pipeline_owner_dimensions')
        .whereIn('binding', bindingIds)
        .orderBy('sort')
        .select('*')
    : []
  const dimsByBinding = new Map<number, OwnerDimension[]>()
  for (const d of dimensions) {
    const arr = dimsByBinding.get(d.binding) ?? []
    arr.push({
      ...d,
      is_row_axis: coerceBool(d.is_row_axis),
      required: coerceBool(d.required),
      cascade: parseJson(d.cascade ?? null)
    } as unknown as OwnerDimension)
    dimsByBinding.set(d.binding, arr)
  }
  return bindings.map((b) => ({ ...b, dimensions: dimsByBinding.get(b.id) ?? [] }))
}

/**
 * Who may add an owner to a record's pipeline: admins, and the people who own
 * its current step (checkTransitionOwner — groups, manual owners, delegates).
 * Null = allowed; otherwise the refusal. A finished pipeline takes none.
 */
async function ownerAddRefusal(
  req: FastifyRequest,
  instance: Pick<WorkflowInstance, 'id' | 'collection' | 'item' | 'current_state'> & {
    completed_at?: Date | null
  },
  /** false = the key core.records.reassign_owners does not count (a self-add). */
  opts: { viaKey?: boolean } = {}
): Promise<string | null> {
  if (req.isAdmin) return null
  if (!req.user) return 'Unauthorized'
  if (!instance.current_state || instance.completed_at)
    return 'This record has no current step to hand off'
  if (
    opts.viaKey !== false &&
    (await mayReassignOwners(req, instance.collection, String(instance.item)))
  )
    return null
  const owner = await checkTransitionOwner({
    user: req.user,
    isAdmin: false,
    collection: instance.collection,
    item: String(instance.item),
    instanceId: String(instance.id)
  })
  return owner.allowed ? null : 'Only the owners of the current step can add an owner'
}

/**
 * Special permission core.records.reassign_owners: a non-admin holder may add owners to any step
 * of a record and remove any added owner from it — on a record they may change (judged as them:
 * visibility, update permission, row filters, User Scopes). Never makes them an administrator.
 */
async function mayReassignOwners(
  req: FastifyRequest,
  collection: string,
  item: string
): Promise<boolean> {
  if (!req.user || !(await hasPermission(req.user, RECORDS_REASSIGN_OWNERS, req))) return false
  try {
    await assertInstanceAccess(req.user, false, collection, item)
    return true
  } catch (err) {
    if (err instanceof InstanceAccessError) return false
    throw err
  }
}

/**
 * Of `items` in `collection`, the ones the caller may see (role policy, row filter, User
 * Scopes) — the owner-matrix previews' narrowing for a non-admin. Fails closed: an error = none.
 */
function visibleAsCaller(req: FastifyRequest) {
  return async (collection: string, items: string[]): Promise<string[]> => {
    try {
      const gates = await compileAccessGates(req.user!, collection)
      if (!gates.permitted) return []
      return [...(await visibleIds(gates, items))]
    } catch {
      return []
    }
  }
}

/**
 * Read gate for the per-record pipeline reads (instance, owners, approval
 * brief): the caller must be able to read the record as themselves (the same
 * check the start/move paths use, with action 'read'). Sends the 403/404 and
 * returns false when refused. An invisible record is a 404.
 */
async function recordReadGate(
  req: FastifyRequest,
  reply: FastifyReply,
  collection: string,
  item: string
): Promise<boolean> {
  try {
    await assertInstanceAccess(req.user, req.isAdmin ?? false, collection, item, undefined, 'read')
    return true
  } catch (err) {
    if (err instanceof InstanceAccessError) {
      reply.code(err.statusCode).send({ error: err.message })
      return false
    }
    throw err
  }
}

/** Batch twin: keeps only the ids the caller can read (row filter + User
 *  Scopes, one set-based pass). System collections pass through unchanged. */
async function readableIds(req: FastifyRequest, collection: string, ids: string[]) {
  if (ids.length === 0) return ids
  if (collection.startsWith('nivaro_') || collection.startsWith('directus_')) return ids
  if (!req.user) return req.isAdmin ? ids : []
  // An admin skips policy + row filters, not their own restrict User Scopes.
  const gates = await compileAccessGates(req.user, collection, { actingAdmin: !!req.isAdmin })
  if (gates.bypass) return ids
  const ok = await visibleIds(gates, ids)
  return ids.filter((i) => ok.has(i))
}

/** Addendum ids (of those given) whose parent record the caller can see. */
async function readableAddendumIds(req: FastifyRequest, ids: string[]): Promise<string[]> {
  const numeric = ids.filter((i) => /^\d{1,12}$/.test(i))
  if (numeric.length === 0 || !req.user) return []
  const rows = (await selectInChunks(numeric, 2000, (chunk) =>
    db(ADDENDUM_COLLECTION).whereIn('id', chunk).select('id', 'parent_collection', 'parent_id')
  )) as Array<{ id: unknown; parent_collection: string; parent_id: unknown }>
  const byParent = new Map<string, Array<{ id: string; parent: string }>>()
  for (const r of rows) {
    const list = byParent.get(r.parent_collection) ?? []
    list.push({ id: String(r.id), parent: String(r.parent_id) })
    byParent.set(r.parent_collection, list)
  }
  const out: string[] = []
  for (const [parentCollection, list] of byParent) {
    if (!(await can(req.user, 'read', parentCollection))) continue
    const seen = new Set(
      await readableIds(
        req,
        parentCollection,
        list.map((l) => l.parent)
      )
    )
    for (const l of list) if (seen.has(l.parent)) out.push(l.id)
  }
  return out
}

/** A completed instance offers only moves authored FROM its own (terminal)
 *  state — the manual-transition gate's escape rule, twin of the panel's. */
export function offeredOnCompleted(
  instance: { completed_at: unknown; current_state: string | null },
  tx: { from_state: string | null }
): boolean {
  if (!instance.completed_at) return true
  return (
    String(tx.from_state ?? '').toUpperCase() === String(instance.current_state ?? '').toUpperCase()
  )
}

/** Route params that name a template / state / transition row (uniqueidentifier). */
const UUID_PARAMS = ['id', 'stateId', 'txId'] as const

/**
 * Which of a route's params are uniqueidentifiers, from its path inside this plugin. `:id` is
 * a template id only where it is the FIRST segment (`/:id`, `/:id/states`, …); elsewhere it
 * names another table — `/owner-group-users/:id` is an integer row (army 4 review H1: guarding
 * it 404'd every "remove from owner group"). `:stateId` / `:txId` always name a state /
 * transition row.
 */
export function uuidParamsOf(path: string): string[] {
  const out: string[] = []
  if (/^\/:id(\/|$)/.test(path)) out.push('id')
  if (/(^|\/):stateId(\/|$)/.test(path)) out.push('stateId')
  if (/(^|\/):txId(\/|$)/.test(path)) out.push('txId')
  return out
}

/**
 * The first uuid-typed param that is not a uuid, or null. `GET
 * /pipelines/instance-owners?collection=…` has no route of its own, so it
 * landed in `GET /:id` and SQL Server answered 500 "Conversion failed … to
 * uniqueidentifier" (army4 L-1) — such a request names no row: 404.
 * `keys` = the route's uuid params (uuidParamsOf); default all three.
 */
export function badUuidParam(
  params: unknown,
  keys: readonly string[] = UUID_PARAMS
): string | null {
  if (!params || typeof params !== 'object') return null
  const p = params as Record<string, unknown>
  for (const k of keys) {
    if (p[k] === undefined) continue
    if (!UUID_SHAPE.test(String(p[k]))) return k
  }
  return null
}

/** Redacted: flagged, or renamed "Redacted Redacted" by the legacy proc. */
export function isRedactedPerson(row: {
  is_redacted?: boolean | number | null
  first_name?: string | null
  last_name?: string | null
}): boolean {
  if (row.is_redacted === true || row.is_redacted === 1) return true
  return (
    String(row.first_name ?? '')
      .trim()
      .toLowerCase() === 'redacted' &&
    String(row.last_name ?? '')
      .trim()
      .toLowerCase() === 'redacted'
  )
}

/** How an owner who can no longer act is marked: a redacted (or archived /
 *  deleted) account is a former user — even when its status still says
 *  suspended — a suspended one is suspended. Null = can act. */
export function ownerInactiveKind(row: {
  status?: string | null
  is_redacted?: boolean | number | null
  first_name?: string | null
  last_name?: string | null
}): 'suspended' | 'former' | null {
  if (!isInactivePerson(row)) return null
  if (isRedactedPerson(row)) return 'former'
  return String(row.status ?? '').toLowerCase() === 'suspended' ? 'suspended' : 'former'
}

/**
 * The owners a record page names for each record (the header Owners tile and list Owners
 * columns): the instance the page shows (open first, no branch child), an addendum in flight
 * answering with the addendum's owners, redacted people as "Former user", and people who can
 * no longer act marked. Callers judge the records first (readable ids only). Shared by
 * POST /instance/:collection/owners/batch and the record hover card (rt3 #16) so both say the same.
 */
export async function resolvedOwnerNames(collection: string, idList: string[]) {
  const allInstances = (await db('nivaro_workflow_instances')
    .where({ collection })
    .whereIn('item', idList)
    .select(
      'id',
      'collection',
      'item',
      'template',
      'current_state',
      'completed_at',
      'started_at'
    )) as Array<{
    id: string
    collection: string
    item: string
    template: string
    current_state: string | null
    completed_at: Date | null
    started_at: Date | null
  }>
  // ONE instance per record — the one the record page shows
  // (findRecordInstance: open first, newest start). Several rows for one
  // record (an old completed run, a restart) used to share a key, so the
  // last one read won and the header Owners tile could show nobody.
  const instances = pickInstancePerItem(await excludeBranchChildren(allInstances))
  const requests = instances
    .filter((i) => i.current_state)
    .map((i) => ({
      key: String(i.item),
      stateId: i.current_state as string,
      instanceId: i.id,
      collection,
      itemId: String(i.item)
    }))
  // Records with an addendum in flight answer with the ADDENDUM's owners —
  // the people whose approval is pending (pipeline-subject.ts maps the
  // addendum's rules back onto the parent record).
  if (collection !== ADDENDUM_COLLECTION) {
    try {
      if ((await getCollection(collection))?.addendums_enabled) {
        const active = await activeAddendumInstances(collection, idList)
        for (const [item, a] of active) {
          const idx = requests.findIndex((r) => r.key === item)
          const req = {
            key: item,
            stateId: a.state_id,
            instanceId: a.instance_id,
            collection: ADDENDUM_COLLECTION,
            itemId: a.addendum_id
          }
          if (idx >= 0) requests[idx] = req
          else requests.push(req)
        }
      }
    } catch {
      /* fall back to the record's own owners */
    }
  }
  const byKey = await resolveStateOwnersBatch(requests)
  // Who can no longer act, so the header names them as such (army 11 f2:
  // a suspended owner showed as a bare avatar beside the active one).
  const ownerIds = [...new Set([...byKey.values()].flat().map((o) => String(o.id)))]
  const gone = new Map<string, 'suspended' | 'former'>()
  const redacted = new Set<string>()
  if (ownerIds.length > 0) {
    const rows = (await selectInChunks(ownerIds, 500, (chunk) =>
      db('nivaro_users')
        .whereIn('id', chunk)
        .select('id', 'status', 'is_redacted', 'first_name', 'last_name')
    )) as Array<{
      id: string
      status: string | null
      is_redacted: boolean | number | null
      first_name: string | null
      last_name: string | null
    }>
    for (const r of rows) {
      const kind = ownerInactiveKind(r)
      if (kind) gone.set(String(r.id).toLowerCase(), kind)
      if (isRedactedPerson(r)) redacted.add(String(r.id).toLowerCase())
    }
  }
  const out: Record<
    string,
    Array<{ id: string; name: string; inactive?: 'suspended' | 'former' }>
  > = {}
  for (const [k, owners] of byKey)
    out[k] = owners.map((o) => {
      const inactive = gone.get(String(o.id).toLowerCase())
      return {
        id: o.id,
        // A redacted account reads "Former user" like everywhere else, never
        // "Redacted Redacted" (army 11 0.3.95 check).
        name:
          redacted.has(String(o.id).toLowerCase()) || isRedactedPerson(o)
            ? 'Former user'
            : `${o.first_name ?? ''} ${o.last_name ?? ''}`.trim() || o.email,
        ...(inactive ? { inactive } : {})
      }
    })
  return out
}

export async function pipelinesRoutes(app: FastifyInstance) {
  // core.pipelines.edit: a holder (never an administrator) edits steps, moves, bindings and
  // skip rules of pipelines bound only to collections they can read. Deleting a pipeline,
  // restoring a version, import/export, the owner matrix (its own permission), dimensions and
  // record-moving tools stay administrators'.
  //
  // NOT REGISTERED in this release (controller ruling 2026-12-01): every one of these routes is
  // administrators' only — plain requireAdmin, so neither a grant row nor an extension declaring
  // the key can open them. The holder gates are kept (dormant, with their unit tests) for when
  // the key is registered again: set PIPELINES_EDIT_SHIPS to true then.
  const PIPELINES_EDIT_SHIPS = false as boolean
  const dormant = <T>(holderGate: T) => (PIPELINES_EDIT_SHIPS ? holderGate : [requireAdmin])
  const editPipelines = PIPELINES_EDIT_SHIPS
    ? requireAdminOrPermission(PIPELINES_EDIT)
    : requireAdmin
  const editTemplate = dormant(pipelineEditGate(PIPELINES_EDIT, 'id'))
  const editState = dormant(pipelineEditGate(PIPELINES_EDIT, 'stateId'))
  const editTransition = dormant(pipelineEditGate(PIPELINES_EDIT, 'txId'))
  const editBinding = dormant(pipelineEditGate(PIPELINES_EDIT, 'bindingId'))
  const editBind = dormant(pipelineEditGate(PIPELINES_EDIT, 'id', { bindsBodyCollection: true }))
  // A holder never sets or changes what a move does (actions, context, automatic trigger).
  const newTransition = dormant(
    pipelineEditGate(PIPELINES_EDIT, 'id', { transitionBody: 'create' })
  )
  const changeTransition = dormant(
    pipelineEditGate(PIPELINES_EDIT, 'txId', { transitionBody: 'update' })
  )
  // The pipeline lists: a holder sees only pipelines whose collections pass their gate.
  const holderList = { preHandler: editPipelines, onSend: holderPipelineListFilter }
  // Special permission core.pipelines.edit_owner_matrix: the owner matrix's own routes (owner
  // groups, their people, teams and filters, the matrix read, owner lint/gaps/cleanup/impact) are
  // open to its holders as well as administrators; the rest of the pipeline editor stays admin.
  // core.pipelines.edit_owner_matrix is NOT REGISTERED in this release (controller ruling
  // 2026-12-01): plain requireAdmin, so neither a grant row nor an extension opens the owner
  // matrix. The holder gate stays (dormant) for a narrower design: set OWNER_MATRIX_SHIPS then.
  const OWNER_MATRIX_SHIPS = false as boolean
  const ownerMxGuard = OWNER_MATRIX_SHIPS
    ? requireAdminOrPermission(PIPELINES_EDIT_OWNER_MATRIX)
    : requireAdmin
  // Before auth and every route's own checks: a non-uuid id never reaches SQL. Per route —
  // only the params that really are uuids there (uuidParamsOf). Must precede every route
  // declaration: onRoute only sees routes added after it.
  app.addHook('onRoute', (route) => {
    const keys = uuidParamsOf(route.url.slice((route.prefix ?? '').length))
    if (!keys.length) return
    const guard = async (req: FastifyRequest, reply: FastifyReply) => {
      const bad = badUuidParam(req.params, keys)
      if (bad) return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND', param: bad })
    }
    const prior = route.preValidation
    route.preValidation = prior ? [guard, ...(Array.isArray(prior) ? prior : [prior])] : [guard]
  })
  // Owner matrix versions (#833): must precede every route declaration —
  // onRoute only sees routes added after it.
  registerOwnerMatrixCapture(app)
  await ownerMatrixVersionRoutes(app)
  // Owner preview ("Try a record" in the Owner Matrix): saved vs draft owners per step.
  await ownerPreviewRoutes(app)
  // Owner matrix as a spreadsheet: download, upload → preview → apply.
  await ownerMatrixSheetRoutes(app)
  // Copy one project's owner overrides to another: dry run (staged) → save bound to its hash.
  await ownerCopyProjectRoutes(app)
  if (!ownerFilterCheckRegistered) {
    ownerFilterCheckRegistered = true
    registerReadinessCheck({
      id: 'state-mirror-drift',
      label: 'Every mirrored state column agrees with its pipeline instance',
      group: 'Data',
      description:
        'A binding with a state_field mirrors the instance state into a record column (through state_field_map) for legacy readers and procs. "Is it canceled" gets two answers when the two disagree — this compares them for every state and repairs the column from the instance.',
      run: async () => {
        const { stateMirrorDrift } = await import('../services/state-mirror.js')
        const r = await stateMirrorDrift()
        const drifted = r.filter((d) => d.drifted > 0)
        const checked = r.reduce((n, d) => n + d.checked, 0)
        const mapErrors = r.flatMap((d) =>
          d.map_errors.map(
            (e) =>
              `${d.collection} state_field_map: "${e.key}" → ${e.value}, which is not a ${e.target} id — that state can never be mirrored; fix the map first`
          )
        )
        if (mapErrors.length > 0)
          return {
            status: 'fail',
            detail: `${mapErrors.length} state_field_map entr${mapErrors.length === 1 ? 'y points' : 'ies point'} at a value the column cannot hold.`,
            blockers: [
              ...mapErrors,
              ...drifted.flatMap((d) =>
                d.by_state
                  .slice(0, 6)
                  .map(
                    (s) =>
                      `${d.collection}.${d.state_field}: ${s.count} in ${s.label} read "${s.found}" (expected "${s.expected}")`
                  )
              )
            ]
          }
        if (r.length === 0)
          return { status: 'pass', detail: 'No binding mirrors a legacy column — retired.' }
        if (drifted.length === 0)
          return {
            status: 'pass',
            detail: `${checked.toLocaleString()} records across ${r.length} mirrored binding(s) — every state column agrees with its instance.`
          }
        return {
          status: 'warn',
          detail: `${drifted.reduce((n, d) => n + d.drifted, 0).toLocaleString()} record(s) whose state column disagrees with the pipeline.`,
          blockers: drifted.flatMap((d) =>
            d.by_state
              .slice(0, 6)
              .map(
                (s) =>
                  `${d.collection}.${d.state_field}: ${s.count} in ${s.label} read "${s.found}" (expected "${s.expected}")`
              )
          )
        }
      },
      remediation: {
        label: 'Rewrite the drifted state columns from the pipeline',
        run: async () => {
          const { repairStateMirror } = await import('../services/state-mirror.js')
          const r = await repairStateMirror()
          return { detail: `${r.repaired} state column(s) rewritten from their instance.` }
        }
      }
    })
    registerReadinessCheck({
      id: 'pipeline-template-lint',
      label: 'Every pipeline template can reach all its states',
      group: 'Configuration',
      description:
        'A pure check over each template: states nothing enters, transitions that can never fire (from an unreachable state, or with conditions that contradict each other), non-terminal dead ends, and unconditioned automatic transitions that make a state’s manual buttons unreachable.',
      run: async () => {
        const templates = (await db('nivaro_workflow_templates').select('id', 'name')) as Array<{
          id: string
          name: string
        }>
        const results = await Promise.all(templates.map((t) => loadTemplateLint(String(t.id))))
        const bad = results.filter((r): r is NonNullable<typeof r> => !!r && r.warnings > 0)
        if (bad.length === 0)
          return {
            status: 'pass',
            detail: `${templates.length} template(s) — every state is reachable and every transition can fire.`
          }
        return {
          status: 'warn',
          detail: `${bad.reduce((n, r) => n + r.warnings, 0)} finding(s) across ${bad.length} template(s).`,
          blockers: bad.flatMap((r) =>
            r.findings
              .filter((f) => f.severity === 'warn')
              .slice(0, 6)
              .map((f) => `${r.template_name}: ${f.message}`)
          )
        }
      }
    })
    registerReadinessCheck({
      id: 'owner-filter-shapes',
      label: 'Every owner-group filter names a dimension on its template',
      group: 'Configuration',
      description:
        'Owner-group filters are stored as a list of {field, op, value} (or a field-keyed map) — never positionally. A filter naming a field that is not a dimension on the template can never match, so its seat silently owns nothing.',
      run: async () => {
        const { lintOwnerFilters } = await import('../services/owner-filter-lint.js')
        const r = await lintOwnerFilters()
        if (r.findings.length === 0)
          return {
            status: 'pass',
            detail: `${r.groups} owner groups — every filter field is a dimension on its template; none stored positionally.`
          }
        return {
          status: 'warn',
          detail: `${r.findings.length} owner-group filter(s) cannot match a record.`,
          blockers: r.findings
            .slice(0, 12)
            .map((f) => `${f.group_name ?? f.group_id} (${f.state}): ${f.kind} — ${f.detail}`)
        }
      }
    })
  }
  // Owner-group config is cached in pipeline-engine (60s) — any successful
  // mutation through this router that touches groups/users/bindings busts it,
  // one hook so no mutation site can be missed (same pattern as the central
  // metadata-cache hook in routes/index.ts).
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || reply.statusCode >= 400) return
    if (/owner-group|owner_group|owner-cleanup|bindings|restore/.test(req.url))
      bustOwnerGroupCache()
  })

  // ─── Template CRUD (admin only) ───────────────────────────────────────────

  // List templates with state/transition counts
  /** Owner-gap advisor: why records resolve no owners, clustered by their
   *  dimension values, with the closest owner-group repair suggested. */
  // AI config reviewer (#361): deterministic structure analysis + AI critique
  // of a workflow template — unreachable states, dead ends, missing
  // send-backs, states with no owner coverage.
  app.post<{ Params: { id: string }; Body: { mode?: string } }>(
    '/:id/ai-review',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const tid = req.params.id
      // #428: 'explain' walks the template in plain language; 'critique'
      // (default) hunts design risks. One surface, two modes.
      const mode =
        (req.body as { mode?: string } | undefined)?.mode === 'explain' ? 'explain' : 'critique'
      const [states, transitions, groups] = await Promise.all([
        db('nivaro_workflow_states')
          .where({ template: tid })
          .orderBy('sort')
          .select('id', 'key', 'label', 'is_initial', 'is_terminal', 'sort'),
        db('nivaro_workflow_transitions')
          .where({ template: tid })
          .select('id', 'from_state', 'to_state', 'label', 'condition_rules', 'auto_trigger'),
        db('nivaro_pipeline_owner_groups')
          .where({ template: tid })
          .select('state')
          .catch(() => [] as Array<{ state: string }>)
      ])
      if (states.length === 0) return reply.code(404).send({ error: 'Template has no states' })
      // Deterministic findings first — the AI never has to discover graph facts.
      const byId = new Map(states.map((st) => [String(st.id), st]))
      const inbound = new Map<string, number>()
      const outbound = new Map<string, number>()
      for (const t of transitions) {
        if (t.to_state) inbound.set(String(t.to_state), (inbound.get(String(t.to_state)) ?? 0) + 1)
        if (t.from_state)
          outbound.set(String(t.from_state), (outbound.get(String(t.from_state)) ?? 0) + 1)
      }
      const anyFrom = transitions.some((t) => !t.from_state)
      const ownered = new Set((groups as Array<{ state: string }>).map((g) => String(g.state)))
      const structural: string[] = []
      for (const st of states) {
        const sid = String(st.id)
        if (!st.is_initial && !anyFrom && !(inbound.get(sid) ?? 0)) {
          structural.push(`State "${st.label}" is unreachable (no inbound transition).`)
        }
        if (!st.is_terminal && !(outbound.get(sid) ?? 0)) {
          structural.push(
            `State "${st.label}" is a dead end (non-terminal, no outbound transition).`
          )
        }
        if (!st.is_initial && !st.is_terminal && !ownered.has(sid)) {
          structural.push(`State "${st.label}" has no owner groups — records there resolve nobody.`)
        }
      }
      const sendBacks = transitions.filter((t) => {
        const from = byId.get(String(t.from_state))
        const to = byId.get(String(t.to_state))
        return from && to && Number(to.sort) < Number(from.sort)
      })
      if (sendBacks.length === 0 && states.length > 2) {
        structural.push('No send-back transitions exist — a rejected record has no path backward.')
      }
      // AI critique over the summarized graph.
      let critique: string | null = null
      try {
        const { getAiClient, getAiModelSettings } = await import('../services/ai-client.js')
        const aiClient = await getAiClient()
        if (aiClient) {
          const { model } = await getAiModelSettings()
          const graph = states
            .map((st) => {
              const outs = transitions
                .filter((t) => String(t.from_state) === String(st.id))
                .map(
                  (t) =>
                    `${t.auto_trigger ? '[auto] ' : ''}${t.label} → ${byId.get(String(t.to_state))?.label ?? '?'}`
                )
              return `${st.label}${st.is_initial ? ' (initial)' : ''}${st.is_terminal ? ' (terminal)' : ''}: ${outs.join('; ') || 'no outbound'}`
            })
            .join('\n')
          const resp = await aiClient.messages.create({
            model,
            max_tokens: 500,
            system:
              mode === 'explain'
                ? 'You explain workflow state machines to non-technical staff. Given the state graph, describe how a record moves through it in plain language: where it starts, what each step means, who acts, how it ends. 4-8 short sentences, no jargon, no preamble.'
                : 'You review workflow state machines for a business process tool. Given the state graph, point out design risks in 3-6 short bullets: approval loops without escape, missing rejection paths, states that trap records, redundant states. Be concrete, reference state names. No preamble.',
            messages: [
              {
                role: 'user',
                content: `State graph:\n${graph}\n\nKnown structural findings:\n${structural.join('\n') || '(none)'}`
              }
            ]
          })
          critique =
            resp.content
              .map((b) => (b.type === 'text' ? b.text : ''))
              .join('')
              .trim() || null
        }
      } catch {
        /* critique degrades to structural-only */
      }
      await logActivity({ action: 'pipeline-ai-review', user: req.user?.id, item: tid, req })
      return reply.send({ data: { structural, critique } })
    }
  )

  // Template reachability lint (#1241) — states nothing reaches, transitions
  // that can never fire, dead ends, autos that shadow manual exits.
  app.get('/:id/lint', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const r = await loadTemplateLint(id)
    if (!r) return reply.code(404).send({ error: 'Template not found' })
    return reply.send({ data: r })
  })

  // Skip-criteria firing report (#716): 90-day entered-vs-skipped per state
  // from history + which criterion would fire now over the newest open records.
  app.get<{ Params: { id: string }; Querystring: { days?: string; sample?: string } }>(
    '/:id/skip-report',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { buildSkipReport } = await import('../services/pipeline-skip-report.js')
      const r = await buildSkipReport(req.params.id, {
        days: req.query.days ? Number(req.query.days) : undefined,
        sample: req.query.sample ? Number(req.query.sample) : undefined
      })
      if (!r) return reply.code(404).send({ error: 'Template has no states' })
      return reply.send({ data: r })
    }
  )

  app.get('/:id/owner-gaps', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { analyzeOwnerGaps } = await import('../services/pipeline-engine.js')
    // Dead seats belong to the same question ("who actually covers this
    // pipeline?"), so the coverage surface reports both problem classes in
    // one response: unowned-record clusters + suspended/redacted seat holders.
    // A non-admin (core.pipelines.edit_owner_matrix) sees the gaps among the records they may
    // see only — counts, sample ids and values included.
    const [clusters, deadRows, instDead] = await Promise.all([
      analyzeOwnerGaps(id, req.isAdmin ? {} : { visible: visibleAsCaller(req) }),
      db('nivaro_pipeline_owner_group_users as gu')
        .join('nivaro_pipeline_owner_groups as g', 'g.id', 'gu.group')
        .join('nivaro_users as u', 'u.id', 'gu.user')
        .where('g.template', id)
        .where((qb) => {
          qb.where('u.status', 'suspended').orWhere('u.is_redacted', true)
        })
        .groupBy('u.id', 'u.first_name', 'u.last_name', 'u.email', 'u.is_redacted')
        .count('gu.id as seats')
        .select(
          'u.id',
          'u.first_name',
          'u.last_name',
          'u.email',
          'u.is_redacted'
        ) as unknown as Promise<
        Array<{
          id: string
          first_name: string | null
          last_name: string | null
          email: string | null
          is_redacted: boolean | number
          seats: number
        }>
      >,
      db('nivaro_pipeline_instance_owners as io')
        .join('nivaro_workflow_instances as wi', 'wi.id', 'io.instance')
        .join('nivaro_users as u', 'u.id', 'io.user')
        .where('wi.template', id)
        .whereNull('wi.completed_at')
        .where((qb) => {
          qb.where('u.status', 'suspended').orWhere('u.is_redacted', true)
        })
        .count('io.id as c')
        .first() as unknown as Promise<{ c: number } | undefined>
    ])
    // #2012: each cluster also carries its reason in words + the dimension
    // values no group names. Words are best-effort — never fail the advisor.
    const { explainOwnerGapClusters } = await import('../services/owner-gap-explain.js')
    const explained = await explainOwnerGapClusters(id, clusters).catch(() => clusters)
    return reply.send({
      data: {
        clusters: explained,
        dead_seats: {
          group_seats: deadRows.reduce((sum, r) => sum + Number(r.seats), 0),
          // Counted over every record: not told to a non-admin.
          instance_seats: req.isAdmin ? Number(instDead?.c ?? 0) : 0,
          users: (() => {
            // Redacted users have no meaningful name left — collapsing them
            // into one anonymous entry beats a wall of "Redacted Redacted".
            const named: Array<{
              id: string | null
              name: string
              seats: number
              redacted: boolean
            }> = []
            let redactedPeople = 0
            let redactedSeats = 0
            for (const r of deadRows) {
              // The legacy redaction proc rewrites NAMES to 'Redacted' without
              // setting is_redacted — treat those as redacted for display too.
              const nameRedacted =
                String(r.first_name ?? '').toLowerCase() === 'redacted' &&
                String(r.last_name ?? '').toLowerCase() === 'redacted'
              if (r.is_redacted === true || r.is_redacted === 1 || nameRedacted) {
                redactedPeople++
                redactedSeats += Number(r.seats)
              } else {
                named.push({
                  id: String(r.id),
                  name:
                    [r.first_name, r.last_name].filter(Boolean).join(' ') ||
                    r.email ||
                    String(r.id),
                  seats: Number(r.seats),
                  redacted: false
                })
              }
            }
            named.sort((a, b) => b.seats - a.seats)
            if (redactedPeople > 0) {
              named.push({
                // Self-describing label — the client's 'redacted' micro-badge
                // would be redundant noise on the aggregate chip. No id: the
                // aggregate has no single person to remove.
                id: null,
                name: `${redactedPeople} redacted ${redactedPeople === 1 ? 'person' : 'people'}`,
                seats: redactedSeats,
                redacted: false
              })
            }
            return named
          })()
        }
      }
    })
  })

  /** Instance distribution for a template — every current_state with counts,
   *  including ORPHANS (states no longer in the template config: the debris a
   *  workflow redesign leaves behind). Feeds the migration wizard. */
  // ── Start missing instances (#108) ───────────────────────────────────────
  // Records created BEFORE a binding have no instance and can never
  // transition. Bulk-start them into the binding's initial state.
  app.post('/:id/start-missing', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { collection?: string; limit?: number }
    const collection = String(body?.collection ?? '')
    if (!collection || !/^[a-z][a-z0-9_]*$/i.test(collection) || /^nivaro_/i.test(collection))
      return reply.code(400).send({ error: 'collection is required' })
    const binding = (await db('nivaro_workflow_bindings')
      .where({ template: id, collection })
      .first()) as { auto_start_state?: string | null } | undefined
    if (!binding) return reply.code(404).send({ error: 'No binding for that collection' })
    const initial = binding.auto_start_state
      ? await db('nivaro_workflow_states').where({ id: binding.auto_start_state }).first('id')
      : await db('nivaro_workflow_states')
          .where({ template: id, is_initial: true })
          .orderBy('sort')
          .first('id')
    if (!initial) return reply.code(422).send({ error: 'Template has no initial state' })
    const cap = Math.min(5000, Math.max(1, Number(body?.limit) || 2000))
    // Records with NO instance for this template.
    const orphans = (await db(collection)
      .whereNotIn(
        'id',
        db('nivaro_workflow_instances').where({ template: id, collection }).select('item')
      )
      .limit(cap)
      .select('id')) as Array<{ id: string | number }>
    const { randomUUID } = await import('node:crypto')
    let started = 0
    const startedIds: string[] = []
    for (const row of orphans) {
      try {
        const instId = randomUUID()
        await db('nivaro_workflow_instances').insert({
          id: instId,
          template: id,
          collection,
          item: String(row.id),
          current_state: initial.id,
          started_at: new Date()
        })
        await writeStartHistory({
          instanceId: instId,
          stateId: String(initial.id),
          userId: req.user?.id ?? null,
          comment: 'bulk-start (missing instance)',
          origin: 'machine'
        })
        started++
        startedIds.push(String(row.id))
        // Extensions' after-move hooks: an administrator's bulk start.
        fireAfterMove({
          collection,
          item: String(row.id),
          fromState: null,
          toState: { id: String(initial.id) },
          transitionId: null,
          automatic: false,
          user: req.user ? { id: req.user.id, role: req.user.role ?? null } : undefined
        })
      } catch {
        /* per-record failures don't stop the sweep */
      }
    }
    await logActivity({
      action: 'pipeline-start-missing',
      user: req.user?.id,
      collection,
      comment: `${started} instance(s) started on template ${id}`,
      req
    })
    // S5: one coalesced `$state` notice (past 100 records, "records in this collection changed").
    announceStatesMoved(
      startedIds.map((item) => ({ collection, item })),
      `pipeline-start-missing:${id}`
    )
    return reply.send({ data: { started, remaining_estimate: orphans.length === cap } })
  })

  // ── My matrix seats (#122): every owner-group cell I sit in ─────────────
  app.get('/my-seats', { preHandler: requireAuth }, async (req, reply) => {
    const rows = (await db('nivaro_pipeline_owner_group_users as gu')
      .join('nivaro_pipeline_owner_groups as g', 'gu.group', 'g.id')
      .join('nivaro_workflow_states as s', 'g.state', 's.id')
      .join('nivaro_workflow_templates as t', 's.template', 't.id')
      .where('gu.user', req.user!.id)
      .limit(500)
      .select(
        'g.id as group_id',
        'g.name as group_name',
        'g.filters',
        'g.is_default',
        's.label as state_label',
        's.key as state_key',
        't.id as template_id',
        't.name as template_name'
      )) as Array<Record<string, unknown>>
    // Filters carry field paths ("regions.short_name"); the matrix names them
    // by dimension label ("Region"). One read for every pipeline involved.
    const templateIds = [...new Set(rows.map((r) => String(r.template_id)))]
    const dimRows = templateIds.length
      ? ((await db('nivaro_pipeline_owner_dimensions as d')
          .join('nivaro_workflow_bindings as b', 'd.binding', 'b.id')
          .whereIn('b.template', templateIds)
          .select('b.template as template_id', 'd.field', 'd.label')) as Array<{
          template_id: string
          field: string
          label: string | null
        }>)
      : []
    const dimsByTemplate = new Map<string, Map<string, string>>()
    for (const d of dimRows) {
      const key = String(d.template_id).toUpperCase()
      const m = dimsByTemplate.get(key) ?? new Map<string, string>()
      if (d.label && !m.has(d.field)) m.set(d.field, d.label)
      dimsByTemplate.set(key, m)
    }
    return reply.send({
      data: rows.map((r) => ({
        ...r,
        filters: labelSeatFilters(
          parseJson(r.filters as string | null),
          dimsByTemplate.get(String(r.template_id).toUpperCase()) ?? new Map()
        )
      }))
    })
  })

  // ── Bulk matrix membership (#387) ────────────────────────────────────────
  app.post('/:id/owner-groups/bulk-add', { preHandler: ownerMxGuard }, async (req, reply) => {
    const body = req.body as { user_id?: string; group_ids?: number[] }
    const rawUserId = body?.user_id
    const groupIds = Array.isArray(body?.group_ids)
      ? body.group_ids.map(Number).filter(Number.isFinite)
      : []
    if (!rawUserId || groupIds.length === 0)
      return reply.code(400).send({ error: 'user_id and group_ids are required' })
    if (groupIds.length > 500) return reply.code(422).send({ error: 'cap is 500 groups per call' })
    // The person as the database stores them: what is checked is what is written.
    const who = await canonicalUserIds([rawUserId])
    if (!('ids' in who))
      return reply
        .code(400)
        .send({ error: 'user_id must be the id of a person', code: 'INVALID_USER_ID' })
    const userId = who.ids[0]
    // A non-admin holder of the owner matrix never makes themselves an owner.
    const selfAdd = await selfAssignRefusal(req, { users: [userId] })
    if (selfAdd) return reply.code(403).send(selfAdd)
    let added = 0
    for (const gid of groupIds) {
      const exists = await db('nivaro_pipeline_owner_group_users')
        .where({ group: gid, user: userId })
        .first('id')
      if (exists) continue
      await db('nivaro_pipeline_owner_group_users').insert({ group: gid, user: userId })
      added++
    }
    bustOwnerGroupCache()
    await logActivity({
      action: 'owner-group-bulk-add',
      user: req.user?.id,
      comment: `${userId} added to ${added} group(s)`,
      req
    })
    return reply.send({ data: { added, skipped: groupIds.length - added } })
  })

  app.get('/:id/instance-distribution', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const states = (await db('nivaro_workflow_states')
      .where({ template: id })
      .select('id', 'key', 'label', 'color')) as Array<{
      id: string
      key: string
      label: string
      color: string | null
    }>
    const stateById = new Map(states.map((st) => [String(st.id).toUpperCase(), st]))
    // Per state: how many live records sit there and since when the longest-waiting one has —
    // "entered" = the newest history row INTO the state it sits in, else when it started (the
    // same reading as a record's `$state.entered_at`). History is read only for this template's
    // open instances, through the (instance, to_state) index; the whole read holds a gate slot.
    const entered = db('nivaro_workflow_history as h')
      .join('nivaro_workflow_instances as ii', 'ii.id', 'h.instance')
      .where('ii.template', id)
      .whereNull('ii.completed_at')
      .whereRaw('h.to_state = ii.current_state')
      .groupBy('h.instance')
      .select('h.instance')
      .max({ at: 'h.timestamp' })
      .as('e')
    const counts = (await withReadGate(req.user?.id, () =>
      db('nivaro_workflow_instances as i')
        .leftJoin(entered, 'e.instance', 'i.id')
        .where('i.template', id)
        .whereNull('i.completed_at')
        .groupBy('i.current_state', 'i.collection')
        .count({ c: '*' })
        .select('i.current_state', 'i.collection')
        .select(db.raw('MIN(COALESCE(e.at, i.started_at)) as oldest'))
    )) as Array<{
      current_state: string | null
      collection: string
      c: number
      oldest: Date | string | null
    }>
    return reply.send({
      data: counts.map((row) => {
        const st = row.current_state
          ? stateById.get(String(row.current_state).toUpperCase())
          : undefined
        return {
          state_id: row.current_state,
          collection: row.collection,
          count: Number(row.c),
          oldest_at: row.oldest ? new Date(row.oldest).toISOString() : null,
          key: st?.key ?? null,
          label: st?.label ?? null,
          color: st?.color ?? null,
          orphaned: !!row.current_state && !st
        }
      }),
      states
    })
  })

  /** Migrate live instances from one state (possibly orphaned) to another —
   *  the data-side companion of template versioning. Every move writes a
   *  history row, mirrors the state_field, and syncs materialized queues, so
   *  the record's timeline says what happened instead of silently jumping. */
  app.post('/:id/migrate-instances', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const b = req.body as { from_state?: string; to_state?: string; collection?: string }
    if (!b.from_state || !b.to_state) {
      return reply.code(400).send({ error: 'from_state and to_state are required' })
    }
    const target = (await db('nivaro_workflow_states')
      .where({ template: id, id: b.to_state })
      .first('id', 'key', 'label')) as { id: string; key: string; label: string } | undefined
    if (!target)
      return reply.code(400).send({ error: 'to_state must be a current state of this template' })
    if (String(b.from_state).toUpperCase() === String(target.id).toUpperCase()) {
      return reply.code(400).send({ error: 'from and to are the same state' })
    }

    let q = db('nivaro_workflow_instances')
      .where({ template: id, current_state: b.from_state })
      .whereNull('completed_at')
    if (b.collection) q = q.where({ collection: b.collection })
    const instances = (await q.select('id', 'collection', 'item')) as Array<{
      id: string
      collection: string
      item: string
    }>
    if (instances.length === 0) return reply.send({ data: { migrated: 0 } })

    const { startJobRun } = await import('../services/job-runs.js')
    const run = await startJobRun('backfill', `instance-migration:${id}`, {
      label: 'Instance migration',
      triggeredBy: req.user?.id ?? null
    })
    let migrated = 0
    const moved: Array<{ collection: string; item: string }> = []
    try {
      const { syncStateField } = await import('../services/workflow-transitions.js')
      const { syncMaterializedQueueItem } = await import('../services/queue-materialization.js')
      for (const inst of instances) {
        await db('nivaro_workflow_instances')
          .where({ id: inst.id })
          .update({ current_state: target.id })
        await db('nivaro_workflow_history').insert({
          ...(await chainFields('nivaro_workflow_history')),
          instance: inst.id,
          from_state: b.from_state,
          to_state: target.id,
          transition: null,
          user: req.user?.id ?? null,
          comment: `instance-migration → ${target.label}`,
          timestamp: new Date(),
          ...(await originFields('nivaro_workflow_history', 'machine'))
        })
        noteViewAsHistory({ instance: inst.id, from_state: b.from_state, to_state: target.id })
        await syncStateField(inst.collection, inst.item, target).catch(() => {})
        await syncMaterializedQueueItem(inst.collection, inst.item).catch(() => {})
        // Extensions' after-move hooks: an administrator's migration, not the engine's.
        fireAfterMove({
          collection: inst.collection,
          item: String(inst.item),
          fromState: { id: b.from_state },
          toState: target.key,
          transitionId: null,
          automatic: false,
          user: req.user ? { id: req.user.id, role: req.user.role ?? null } : undefined
        })
        moved.push({ collection: inst.collection, item: inst.item })
        migrated++
        if (migrated % 50 === 0) run.progress({ done: migrated, total: instances.length })
      }
      await run.complete(`${migrated} instance(s) moved to ${target.label}`)
    } catch (err) {
      await run.fail(err)
      throw err
    } finally {
      // S5: the records that moved (before a failure, too) — co-viewers, list rows, owners.
      announceStatesMoved(moved, `instance-migration:${id}`)
    }
    await logActivity({
      action: 'instance-migration',
      user: req.user?.id,
      collection: 'nivaro_workflow_templates',
      item: id,
      comment: `${migrated} instance(s) ${b.from_state} → ${target.key}`,
      req
    })
    return reply.send({ data: { migrated } })
  })

  app.get('/', holderList, async (_req, reply) => {
    const templates = await db<WorkflowTemplate>('nivaro_workflow_templates').orderBy(
      'updated_at',
      'desc'
    )

    const stateCounts = await db('nivaro_workflow_states')
      .select('template')
      .count('id as count')
      .groupBy('template')
    const stateCountMap = new Map(stateCounts.map((r) => [r.template as string, Number(r.count)]))

    const bindingRows = await db<WorkflowBinding>('nivaro_workflow_bindings').select(
      'template',
      'collection'
    )
    const bindingsMap = new Map<string, string[]>()
    for (const b of bindingRows) {
      const arr = bindingsMap.get(b.template) ?? []
      arr.push(b.collection)
      bindingsMap.set(b.template, arr)
    }

    const data = templates.map((t) => ({
      ...t,
      state_count: stateCountMap.get(t.id) ?? 0,
      collections: bindingsMap.get(t.id) ?? []
    }))
    return reply.send({ data })
  })

  // Get single template with full detail
  app.get('/:id', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Not found' })

    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')
      .orderBy('label')

    const transitions = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ template: id })
      .orderBy('sort')
      .orderBy('label')

    const bindings = await db<WorkflowBinding>('nivaro_workflow_bindings').where({ template: id })
    const bindingsWithDimensions = await withOwnerDimensions(bindings)

    return reply.send({
      data: {
        ...template,
        states: states.map(formatState),
        transitions: transitions.map(formatTransition),
        bindings: bindingsWithDimensions,
        record_collections: await templateRecordCollections(
          id,
          bindings.map((b) => b.collection)
        )
      }
    })
  })

  // Special permission core.pipelines.edit_owner_matrix: what the owner matrix needs to open in
  // the admin (a holder never reads the rest of the editor). The pipelines by name, then one
  // pipeline's steps and bindings with their owner dimensions — no moves, actions or settings.
  // Everything here is already readable to a holder through the matrix routes themselves.
  app.get('/owner-matrix/templates', { preHandler: ownerMxGuard }, async (_req, reply) => {
    const templates = await db<WorkflowTemplate>('nivaro_workflow_templates')
      .select('id', 'name', 'description', 'color', 'icon')
      .orderBy('name')
    const bindingRows = await db<WorkflowBinding>('nivaro_workflow_bindings').select(
      'template',
      'collection'
    )
    const bindingsMap = new Map<string, string[]>()
    for (const b of bindingRows) {
      const arr = bindingsMap.get(b.template) ?? []
      arr.push(b.collection)
      bindingsMap.set(b.template, arr)
    }
    return reply.send({
      data: templates.map((t) => ({ ...t, collections: bindingsMap.get(t.id) ?? [] }))
    })
  })

  app.get('/:id/owner-matrix/outline', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates')
      .where({ id })
      .select('id', 'name', 'description', 'color', 'icon')
      .first()
    if (!template) return reply.code(404).send({ error: 'Not found' })
    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')
      .orderBy('label')
    const bindings = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ template: id })
      .select('id', 'template', 'collection')
    return reply.send({
      data: {
        ...template,
        states: states.map(formatState),
        bindings: await withOwnerDimensions(bindings)
      }
    })
  })

  // Create template
  app.post('/', { preHandler: editPipelines }, async (req, reply) => {
    const body = req.body as Pick<WorkflowTemplate, 'name' | 'description' | 'color' | 'icon'>
    if (!body.name?.trim()) return reply.code(400).send({ error: 'name is required' })

    const id = randomUUID()
    const now = new Date()
    await db('nivaro_workflow_templates').insert({
      id,
      name: body.name.trim(),
      description: body.description ?? null,
      color: body.color ?? null,
      icon: body.icon ?? null,
      created_at: now,
      updated_at: now
    })
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_workflow_templates',
      item: id,
      user: req.user?.id,
      req
    })
    return reply
      .code(201)
      .send({ data: { ...template, states: [], transitions: [], bindings: [] } })
  })

  // Update template
  app.patch('/:id', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as Partial<WorkflowTemplate>
    const existing = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    // rt4 #14 — a save from an older copy never silently overwrites someone else's newer save.
    const stale = staleConfigRefusal(req, existing.updated_at)
    if (stale) return reply.code(409).send(stale)
    await snapshotTemplateVersion(id, req.user?.id, 'before template update')

    await db('nivaro_workflow_templates')
      .where({ id })
      .update({
        name: body.name ?? existing.name,
        description: body.description !== undefined ? body.description : existing.description,
        color: body.color !== undefined ? body.color : existing.color,
        icon: body.icon !== undefined ? body.icon : existing.icon,
        updated_at: new Date()
      })
    const updated = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_templates',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.send({ data: updated })
  })

  // Delete template (cascade removes states, transitions, bindings)
  // What a template delete would take with it — feeds the styled confirm dialog.
  app.get('/:id/delete-impact', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db('nivaro_workflow_templates').where({ id }).first('id', 'name')
    if (!template) return reply.code(404).send({ error: 'Not found' })
    const count = async (q: Knex.QueryBuilder) =>
      Number(((await q.count({ c: '*' }).first()) as { c?: number | string } | undefined)?.c ?? 0)
    const [
      open_instances,
      completed_instances,
      history,
      states,
      transitions,
      bindings,
      owner_groups,
      sla_rules
    ] = await Promise.all([
      count(db('nivaro_workflow_instances').where({ template: id }).whereNull('completed_at')),
      count(db('nivaro_workflow_instances').where({ template: id }).whereNotNull('completed_at')),
      count(
        db('nivaro_workflow_history').whereIn(
          'instance',
          db('nivaro_workflow_instances').select('id').where({ template: id })
        )
      ),
      count(db('nivaro_workflow_states').where({ template: id })),
      count(db('nivaro_workflow_transitions').where({ template: id })),
      count(db('nivaro_workflow_bindings').where({ template: id })),
      count(db('nivaro_pipeline_owner_groups').where({ template: id })),
      count(db('nivaro_sla_rules').where({ workflow_template: id }))
    ])
    return {
      data: {
        name: template.name,
        open_instances,
        completed_instances,
        history,
        states,
        transitions,
        bindings,
        owner_groups,
        sla_rules
      }
    }
  })

  app.delete('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db('nivaro_workflow_templates').where({ id }).first('id', 'name')
    if (!template) return reply.code(404).send({ error: 'Not found' })

    // Full cascade — the admin UI shows a styled impact warning before calling this.
    // Order matters: history and instance owners FK states/instances with NO ACTION,
    // so children go first; SLA escalation/ack rows have no FK but are rule-scoped.
    const instanceIds = db('nivaro_workflow_instances').select('id').where({ template: id })
    const bindingIds = db('nivaro_workflow_bindings').select('id').where({ template: id })
    // rt-fix C (L3): the records that lose their step — read before the cascade so open records,
    // list state columns and queues can be told afterwards.
    const lostState = (await db('nivaro_workflow_instances')
      .where({ template: id })
      .select('collection', 'item')
      .catch(() => [])) as Array<{ collection: string; item: string }>
    const slaRuleIds = db('nivaro_sla_rules').select('id').where({ workflow_template: id })

    await db('nivaro_workflow_history').whereIn('instance', instanceIds).delete()
    await db('nivaro_pipeline_instance_owners').whereIn('instance', instanceIds).delete()
    await db('nivaro_workflow_instances').where({ template: id }).delete()
    // group_users CASCADE off groups
    await db('nivaro_pipeline_owner_groups').where({ template: id }).delete()
    await db('nivaro_pipeline_owner_dimensions').whereIn('binding', bindingIds).delete()
    await db('nivaro_sla_escalations')
      .whereIn('rule', slaRuleIds)
      .delete()
      .catch(() => 0)
    await db('nivaro_sla_acks')
      .whereIn('rule', slaRuleIds)
      .delete()
      .catch(() => 0)
    await db('nivaro_sla_rules').where({ workflow_template: id }).delete()
    await db('nivaro_workflow_transitions').where({ template: id }).delete()
    await db('nivaro_workflow_bindings').where({ template: id }).delete()
    await db('nivaro_workflow_states').where({ template: id }).delete()
    await db('nivaro_workflow_template_versions').where({ template: id }).delete()
    await db('nivaro_owner_matrix_versions')
      .where({ template: id })
      .delete()
      .catch(() => 0) // table absent before migration 399
    const deleted = await db('nivaro_workflow_templates').where({ id }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    refreshGraphQLForBindings()
    announceTemplateGone(lostState, id)
    await logActivity({
      action: 'delete',
      collection: 'nivaro_workflow_templates',
      item: id,
      user: req.user?.id,
      comment: `cascade delete "${template.name}"`,
      req
    })
    return reply.code(204).send()
  })

  // ─── States ───────────────────────────────────────────────────────────────

  app.post('/:id/states', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Template not found' })
    await snapshotTemplateVersion(id, req.user?.id, 'before state create')

    const body = req.body as Pick<
      WorkflowState,
      | 'key'
      | 'label'
      | 'color'
      | 'is_initial'
      | 'is_terminal'
      | 'lock_record'
      | 'sort'
      | 'skip_if_no_owners'
      | 'stage_visibility'
      | 'owners_not_required'
      | 'description'
      | 'external_label'
    >
    if (!body.key?.trim()) return reply.code(400).send({ error: 'key is required' })
    if (!body.label?.trim()) return reply.code(400).send({ error: 'label is required' })

    const stateId = randomUUID()
    await db('nivaro_workflow_states').insert({
      id: stateId,
      template: id,
      key: body.key.trim(),
      label: body.label.trim(),
      color: body.color ?? null,
      is_initial: body.is_initial ? 1 : 0,
      is_terminal: body.is_terminal ? 1 : 0,
      lock_record: body.lock_record ? 1 : 0,
      skip_if_no_owners: body.skip_if_no_owners ? 1 : 0,
      owners_not_required: body.owners_not_required ? 1 : 0,
      stage_visibility: body.stage_visibility ?? 'always',
      description: body.description ? String(body.description).slice(0, 1000) : null,
      external_label: normalizeExternalLabel(body.external_label),
      sort: body.sort ?? 0
    })
    const state = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_workflow_states',
      item: stateId,
      user: req.user?.id,
      req,
      comment: `template:${id}`
    })
    return reply.code(201).send({ data: state ? formatState(state) : state })
  })

  app.patch('/states/:stateId', { preHandler: editState }, async (req, reply) => {
    const { stateId } = req.params as { stateId: string }
    const state = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    if (!state) return reply.code(404).send({ error: 'Not found' })
    await snapshotTemplateVersion(state.template, req.user?.id, 'before state update')

    const body = req.body as Partial<WorkflowState>
    const nextKey = body.key?.trim() || state.key
    // A renamed step key is rewritten in this template's open_when rules in
    // the same transaction: a `$state` rule naming the old key would no longer
    // match any step, and the move would fall back to owner-only (fail
    // closed) without anyone having asked for that.
    await db.transaction(async (trx) => {
      await trx('nivaro_workflow_states')
        .where({ id: stateId })
        .update({
          key: nextKey,
          label: body.label?.trim() ?? state.label,
          color: body.color !== undefined ? body.color : state.color,
          is_initial: body.is_initial !== undefined ? (body.is_initial ? 1 : 0) : state.is_initial,
          is_terminal:
            body.is_terminal !== undefined ? (body.is_terminal ? 1 : 0) : state.is_terminal,
          lock_record:
            body.lock_record !== undefined ? (body.lock_record ? 1 : 0) : state.lock_record,
          skip_if_no_owners:
            body.skip_if_no_owners !== undefined
              ? body.skip_if_no_owners
                ? 1
                : 0
              : state.skip_if_no_owners,
          owners_not_required:
            body.owners_not_required !== undefined
              ? body.owners_not_required
                ? 1
                : 0
              : (state.owners_not_required ?? 0),
          stage_visibility: body.stage_visibility ?? state.stage_visibility ?? 'always',
          description:
            body.description !== undefined
              ? body.description
                ? String(body.description).slice(0, 1000)
                : null
              : state.description,
          external_label:
            body.external_label !== undefined
              ? normalizeExternalLabel(body.external_label)
              : state.external_label,
          sort: body.sort ?? state.sort
        })
      if (nextKey !== state.key)
        await rewriteOpenWhenStateKey(trx, state.template, state.key, nextKey)
    })
    const updated = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_states',
      item: stateId,
      user: req.user?.id,
      req
    })
    return reply.send({ data: updated ? formatState(updated) : updated })
  })

  app.delete('/states/:stateId', { preHandler: editState }, async (req, reply) => {
    const { stateId } = req.params as { stateId: string }
    const existingState = await db<WorkflowState>('nivaro_workflow_states')
      .where({ id: stateId })
      .first('template')
    if (!existingState) return reply.code(404).send({ error: 'Not found' })

    // A state referenced by live instances or immutable history cannot be hard-deleted
    // (FK constraints would reject it anyway — answer with the fix path, not a 500).
    const [instanceRow, historyRow] = await Promise.all([
      db('nivaro_workflow_instances')
        .where({ current_state: stateId })
        .count<{ c: number }[]>('id as c')
        .first(),
      db('nivaro_workflow_history')
        .where({ from_state: stateId })
        .orWhere({ to_state: stateId })
        .count<{ c: number }[]>('id as c')
        .first()
    ])
    const instanceCount = Number(instanceRow?.c ?? 0)
    const historyCount = Number(historyRow?.c ?? 0)
    if (instanceCount > 0) {
      return reply.code(409).send({
        error: `${instanceCount} record(s) currently sit in this state. Use the Instance migration card to move them to another state first, then delete the state.`,
        code: 'STATE_IN_USE',
        instances: instanceCount,
        history: historyCount
      })
    }
    if (historyCount > 0) {
      return reply.code(409).send({
        error: `${historyCount} history entries reference this state, so it cannot be deleted. Hide it instead (set stage visibility to "hide") to remove it from the flow while keeping history intact.`,
        code: 'STATE_IN_HISTORY',
        instances: 0,
        history: historyCount
      })
    }

    await snapshotTemplateVersion(existingState.template, req.user?.id, 'before state delete')
    // Transitions touching this state would FK-block the delete — remove them first
    // (only reachable when no history references them, per the checks above).
    await db('nivaro_workflow_transitions')
      .where({ from_state: stateId })
      .orWhere({ to_state: stateId })
      .delete()
    const deleted = await db('nivaro_workflow_states').where({ id: stateId }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_workflow_states',
      item: stateId,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })

  // ─── Transitions ──────────────────────────────────────────────────────────

  app.post('/:id/transitions', { preHandler: newTransition }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (template) await snapshotTemplateVersion(id, req.user?.id, 'before transition create')
    if (!template) return reply.code(404).send({ error: 'Template not found' })

    const body = req.body as Pick<
      WorkflowTransition,
      | 'from_state'
      | 'to_state'
      | 'label'
      | 'color'
      | 'required_roles'
      | 'actions'
      | 'auto_trigger'
      | 'to_previous'
      | 'in_row_menu'
      | 'require_owner'
      | 'allow_creator'
      | 'open_when'
      | 'notify_text'
      | 'sort'
      | 'group_label'
      | 'condition_rules'
      | 'requirements'
      | 'comment_mode'
    >
    if (!body.to_state) return reply.code(400).send({ error: 'to_state is required' })
    if (!body.label?.trim()) return reply.code(400).send({ error: 'label is required' })
    const requirementsError = validateRequirements(body.requirements)
    if (requirementsError) return reply.code(400).send({ error: requirementsError })
    const openWhen = await settleOpenWhen(id, body.open_when, !!body.require_owner)
    if (openWhen.error) return reply.code(400).send({ error: openWhen.error })

    const txId = randomUUID()
    await db('nivaro_workflow_transitions').insert({
      id: txId,
      template: id,
      from_state: body.from_state ?? null,
      to_state: body.to_state,
      label: body.label.trim(),
      color: body.color ?? null,
      required_roles: toJsonStr(body.required_roles),
      actions: toJsonStr(body.actions),
      auto_trigger: body.auto_trigger ? 1 : 0,
      to_previous: body.to_previous ? 1 : 0,
      in_row_menu: body.in_row_menu === false ? 0 : 1,
      // Probed: a tenant behind migration 397 keeps creating transitions.
      ...((await hasColumn('nivaro_workflow_transitions', 'require_owner'))
        ? { require_owner: body.require_owner ? 1 : 0 }
        : {}),
      ...((await hasColumn('nivaro_workflow_transitions', 'allow_creator'))
        ? { allow_creator: body.allow_creator ? 1 : 0 }
        : {}),
      ...(openWhen.value && (await hasColumn('nivaro_workflow_transitions', 'open_when'))
        ? { open_when: openWhen.value }
        : {}),
      notify_text: body.notify_text?.trim() || null,
      sort: body.sort ?? 0,
      group_label: body.group_label?.trim() || null,
      condition_rules: toJsonStr(body.condition_rules),
      requirements: toJsonStr(body.requirements),
      comment_mode: normalizeCommentMode(body.comment_mode)
    })
    const tx = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ id: txId })
      .first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_workflow_transitions',
      item: txId,
      user: req.user?.id,
      req,
      comment: `template:${id}`
    })
    return reply.code(201).send({ data: tx ? formatTransition(tx) : tx })
  })

  /**
   * Rename a transition's button label across the template AND everything
   * that names that label (#834): registry bulk actions of kind `transition`
   * on the bound collections, saved bulk recipes, and flow `condition` ops
   * keyed on `transition_label`. History rows FK the transition id, so they
   * need nothing. `dry_run` answers what would change without writing.
   */
  app.post('/:id/transitions/rename', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as { from?: string; to?: string; dry_run?: boolean }
    const from = String(body.from ?? '').trim()
    const to = String(body.to ?? '').trim()
    if (!from || !to) return reply.code(400).send({ error: 'from and to are required' })
    const txs = (await db('nivaro_workflow_transitions')
      .where({ template: id, label: from })
      .select('id')) as Array<{ id: string }>
    if (txs.length === 0)
      return reply.code(404).send({ error: `No transition is labelled "${from}"` })
    if (to !== from) {
      const clash = await db('nivaro_workflow_transitions')
        .where({ template: id, label: to })
        .first('id')
      if (clash)
        return reply.code(409).send({
          error: `"${to}" is already a button on this pipeline — renaming would merge the two groups`
        })
    }
    const references = await findTransitionLabelReferences(id, from)
    if (body.dry_run || to === from) {
      return reply.send({ data: { transitions: txs.length, from, to, references, dry_run: true } })
    }
    await snapshotTemplateVersion(id, req.user?.id, `before renaming "${from}" → "${to}"`)
    await db('nivaro_workflow_transitions')
      .where({ template: id, label: from })
      .update({ label: to })
    const rewritten = await rewriteTransitionLabelReferences(references, from, to)
    await logActivity({
      action: 'transition-rename',
      collection: 'nivaro_workflow_transitions',
      item: id,
      user: req.user?.id,
      comment: `"${from}" → "${to}" on ${txs.length} route${txs.length === 1 ? '' : 's'}${
        rewritten.length ? `; updated ${rewritten.map((r) => r.description).join(', ')}` : ''
      }`,
      req
    })
    return reply.send({
      data: { transitions: txs.length, from, to, references: rewritten, dry_run: false }
    })
  })

  app.patch('/transitions/:txId', { preHandler: changeTransition }, async (req, reply) => {
    const { txId } = req.params as { txId: string }
    const tx = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ id: txId })
      .first()
    if (!tx) return reply.code(404).send({ error: 'Not found' })
    await snapshotTemplateVersion(tx.template, req.user?.id, 'before transition update')

    const body = req.body as Partial<WorkflowTransition>
    const requirementsError = validateRequirements(body.requirements)
    if (requirementsError) return reply.code(400).send({ error: requirementsError })
    // Turning "Only the step's owner" off clears open_when in the same write.
    const openWhen = await openWhenForPatch({
      templateId: tx.template,
      storedRequireOwner: tx.require_owner,
      bodyRequireOwner: body.require_owner,
      bodyOpenWhen: body.open_when
    })
    if (openWhen?.error) return reply.code(400).send({ error: openWhen.error })

    await db('nivaro_workflow_transitions')
      .where({ id: txId })
      .update({
        from_state: body.from_state !== undefined ? (body.from_state ?? null) : tx.from_state,
        to_state: body.to_state ?? tx.to_state,
        label: body.label?.trim() ?? tx.label,
        color: body.color !== undefined ? body.color : tx.color,
        required_roles:
          body.required_roles !== undefined ? toJsonStr(body.required_roles) : tx.required_roles,
        actions: body.actions !== undefined ? toJsonStr(body.actions) : tx.actions,
        auto_trigger:
          body.auto_trigger !== undefined ? (body.auto_trigger ? 1 : 0) : tx.auto_trigger,
        to_previous: body.to_previous !== undefined ? (body.to_previous ? 1 : 0) : tx.to_previous,
        in_row_menu:
          body.in_row_menu !== undefined ? (body.in_row_menu === false ? 0 : 1) : tx.in_row_menu,
        ...(body.require_owner !== undefined &&
        (await hasColumn('nivaro_workflow_transitions', 'require_owner'))
          ? { require_owner: body.require_owner ? 1 : 0 }
          : {}),
        ...(body.allow_creator !== undefined &&
        (await hasColumn('nivaro_workflow_transitions', 'allow_creator'))
          ? { allow_creator: body.allow_creator ? 1 : 0 }
          : {}),
        ...(openWhen && (await hasColumn('nivaro_workflow_transitions', 'open_when'))
          ? { open_when: openWhen.value }
          : {}),
        notify_text:
          body.notify_text !== undefined ? body.notify_text?.trim() || null : tx.notify_text,
        sort: body.sort ?? tx.sort,
        group_label:
          body.group_label !== undefined ? body.group_label?.trim() || null : tx.group_label,
        condition_rules:
          body.condition_rules !== undefined ? toJsonStr(body.condition_rules) : tx.condition_rules,
        requirements:
          body.requirements !== undefined ? toJsonStr(body.requirements) : tx.requirements,
        comment_mode:
          body.comment_mode !== undefined
            ? normalizeCommentMode(body.comment_mode)
            : tx.comment_mode
      })
    const updated = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ id: txId })
      .first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_transitions',
      item: txId,
      user: req.user?.id,
      req
    })
    return reply.send({ data: updated ? formatTransition(updated) : updated })
  })

  app.delete('/transitions/:txId', { preHandler: editTransition }, async (req, reply) => {
    const { txId } = req.params as { txId: string }
    const existingTx = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ id: txId })
      .first('template')
    if (existingTx) {
      await snapshotTemplateVersion(existingTx.template, req.user?.id, 'before transition delete')
    }
    let deleted: number
    try {
      deleted = await db('nivaro_workflow_transitions').where({ id: txId }).delete()
    } catch {
      // FK from nivaro_workflow_history — executed transitions carry history
      return reply.code(409).send({
        error: 'This transition has been executed (history exists) and cannot be deleted.'
      })
    }
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_workflow_transitions',
      item: txId,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })

  // ─── Bindings ─────────────────────────────────────────────────────────────

  app.post('/:id/bind', { preHandler: editBind }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Template not found' })
    await snapshotTemplateVersion(id, req.user?.id, 'before binding change')

    const body = req.body as {
      collection: string
      state_field?: string
      state_field_map?: Record<string, unknown> | string | null
      auto_start?: boolean | number
      auto_start_state?: string | null
      owner_fallback_field?: string | null
      start_state_roles?: unknown
      start_state_allowed?: unknown
    }
    if (!body.collection?.trim()) return reply.code(400).send({ error: 'collection is required' })
    const startCols = await startStateColumns(body)

    // Upsert: update if binding for this collection already exists
    const existing = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection: body.collection })
      .first()

    if (existing) {
      await db('nivaro_workflow_bindings')
        .where({ id: existing.id })
        .update({
          template: id,
          state_field: body.state_field ?? existing.state_field,
          state_field_map:
            body.state_field_map !== undefined
              ? toJsonStr(body.state_field_map)
              : existing.state_field_map,
          auto_start:
            body.auto_start !== undefined ? (body.auto_start ? 1 : 0) : existing.auto_start,
          auto_start_state:
            body.auto_start_state !== undefined
              ? body.auto_start_state || null
              : existing.auto_start_state,
          owner_fallback_field:
            body.owner_fallback_field !== undefined
              ? body.owner_fallback_field?.trim() || null
              : existing.owner_fallback_field,
          ...startCols
        })
    } else {
      await db('nivaro_workflow_bindings').insert({
        template: id,
        collection: body.collection.trim(),
        state_field: body.state_field ?? null,
        state_field_map: toJsonStr(body.state_field_map ?? null),
        auto_start: body.auto_start ? 1 : 0,
        auto_start_state: body.auto_start_state ?? null,
        owner_fallback_field: body.owner_fallback_field?.trim() || null,
        ...startCols
      })
    }
    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection: body.collection })
      .first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_workflow_bindings',
      item: String(binding?.id ?? ''),
      user: req.user?.id,
      req,
      comment: `template:${id}`
    })
    refreshGraphQLForBindings()
    return reply.code(201).send({ data: binding })
  })

  app.delete('/bindings/:bindingId', { preHandler: editBinding }, async (req, reply) => {
    const { bindingId } = req.params as { bindingId: string }
    const existingBinding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ id: bindingId })
      .first('template')
    if (existingBinding) {
      await snapshotTemplateVersion(existingBinding.template, req.user?.id, 'before binding delete')
    }
    const deleted = await db('nivaro_workflow_bindings').where({ id: bindingId }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    refreshGraphQLForBindings()
    await logActivity({
      action: 'delete',
      collection: 'nivaro_workflow_bindings',
      item: bindingId,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })

  app.patch('/bindings/:bindingId', { preHandler: editBinding }, async (req, reply) => {
    const { bindingId } = req.params as { bindingId: string }
    const body = req.body as Partial<
      Pick<
        WorkflowBinding,
        | 'state_field'
        | 'state_field_map'
        | 'auto_start'
        | 'auto_start_state'
        | 'owner_fallback_field'
      >
    > & { start_state_roles?: unknown; start_state_allowed?: unknown }
    const existing = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ id: bindingId })
      .first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    await snapshotTemplateVersion(existing.template, req.user?.id, 'before binding update')
    await db('nivaro_workflow_bindings')
      .where({ id: bindingId })
      .update({
        state_field:
          body.state_field !== undefined ? body.state_field || null : existing.state_field,
        state_field_map:
          body.state_field_map !== undefined
            ? toJsonStr(body.state_field_map)
            : existing.state_field_map,
        auto_start: body.auto_start !== undefined ? (body.auto_start ? 1 : 0) : existing.auto_start,
        auto_start_state:
          body.auto_start_state !== undefined
            ? body.auto_start_state || null
            : existing.auto_start_state,
        owner_fallback_field:
          body.owner_fallback_field !== undefined
            ? body.owner_fallback_field?.trim() || null
            : existing.owner_fallback_field,
        ...(await startStateColumns(body))
      })
    const updated = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ id: bindingId })
      .first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_bindings',
      item: bindingId,
      user: req.user?.id,
      req
    })
    return reply.send({ data: { ...updated, auto_start: coerceBool(updated?.auto_start) } })
  })

  // ─── Instance endpoints (authenticated, not admin-only) ───────────────────

  // Outline — states + the transitions the caller may run, for list views (the
  // state filter and the bulk transition bar). GET /:id is the admin editor's
  // whole template; services/pipeline-outline.ts says what a non-admin gets.
  app.get('/:id/outline', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const outline = await loadPipelineOutline(id, {
      isAdmin: req.isAdmin ?? false,
      role: (req.user?.role as string | null | undefined) ?? null,
      userId: req.user?.id ? String(req.user.id) : null
    })
    if (!outline) return reply.code(404).send({ error: 'Not found' })
    return reply.send({ data: outline })
  })

  // Flow map — transition volumes for a template over a period (Sankey).
  // Admin: company-wide counts for the pipeline editor (cumulative-flow is the
  // viewer-scoped one).
  app.get('/:id/flow-map', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const days = Math.min(730, Math.max(1, Number((req.query as { days?: string }).days) || 90))
    const since = new Date(Date.now() - days * 86_400_000)

    const states = (await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')) as WorkflowState[]
    if (states.length === 0) return reply.send({ data: { states: [], flows: [] } })
    const stateIds = states.map((s) => s.id)
    const sortById = new Map(states.map((s, i) => [s.id, i]))

    const rows = (await db('nivaro_workflow_history')
      .whereIn('to_state', stateIds)
      .where('timestamp', '>=', since)
      .whereNotNull('from_state')
      .groupBy('from_state', 'to_state')
      .select('from_state', 'to_state')
      .count({ n: '*' })) as Array<{ from_state: string; to_state: string; n: number | string }>

    const flows = rows
      .filter((r) => sortById.has(r.from_state) && sortById.has(r.to_state))
      .map((r) => ({
        from: r.from_state,
        to: r.to_state,
        count: Number(r.n),
        back: (sortById.get(r.to_state) ?? 0) < (sortById.get(r.from_state) ?? 0)
      }))
      .sort((a, b) => b.count - a.count)

    return reply.send({
      data: {
        states: states.map((s) => ({ id: s.id, label: s.label, color: s.color })),
        flows,
        days
      }
    })
  })

  // Cumulative flow (#2758) — records in each state per day, stacked. Computed
  // AS THE VIEWER; long ranges for an unrestricted viewer come from the nightly rollup.
  app.get('/:id/cumulative-flow', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as Record<string, unknown>
    const days = q.days ? Math.min(730, Math.max(7, Number(q.days) || 90)) : null
    const parsed = parseCfdParams({
      ...q,
      template: id,
      ...(days && !q.from ? { from: new Date(Date.now() - days * 86_400_000).toISOString() } : {})
    })
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    const out = await getCumulativeFlow(req.user!, parsed.params, app.redis)
    if ('error' in out) return reply.code(out.status).send({ error: out.error })
    return reply.send({ data: out.data })
  })

  // Replay — daily state distribution reconstruction for the time-lapse.
  // Baseline = each instance's state at window start (aggregated in SQL);
  // then transition events sweep forward as +1/-1 deltas per day.
  app.get('/:id/replay', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const days = Math.min(365, Math.max(7, Number((req.query as { days?: string }).days) || 90))
    const start = new Date(Date.now() - days * 86_400_000)
    start.setHours(0, 0, 0, 0)

    const states = (await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')) as WorkflowState[]
    if (states.length === 0) return reply.send({ data: { states: [], days: [] } })
    const stateIds = new Set(states.map((s) => s.id))

    // Baseline: latest transition per instance BEFORE the window → state counts
    const baseline = rawRows<{ state: string; n: number | string }>(
      await db.raw(
        `SELECT h.to_state AS state, COUNT(*) AS n FROM (
         SELECT instance, to_state,
                ROW_NUMBER() OVER (PARTITION BY instance ORDER BY timestamp DESC) AS rn
         FROM nivaro_workflow_history
         WHERE timestamp < ? AND instance IN (
           SELECT id FROM nivaro_workflow_instances WHERE template = ?
         )
       ) h WHERE h.rn = 1 GROUP BY h.to_state`,
        [start, id]
      )
    )

    // Events inside the window (chronological)
    const events = rawRows<{ from_state: string | null; to_state: string | null; timestamp: Date }>(
      await db.raw(
        `SELECT h.from_state, h.to_state, h.timestamp
       FROM nivaro_workflow_history h
       JOIN nivaro_workflow_instances wi ON wi.id = h.instance
       WHERE wi.template = ? AND h.timestamp >= ?
       ORDER BY h.timestamp ASC`,
        [id, start]
      )
    )

    const counts = new Map<string, number>()
    for (const b of baseline) {
      if (stateIds.has(b.state)) counts.set(b.state, Number(b.n))
    }

    const dayMs = 86_400_000
    const result: Array<{ date: string; counts: Record<string, number> }> = []
    let ei = 0
    for (let d = 0; d <= days; d++) {
      const dayEnd = start.getTime() + (d + 1) * dayMs
      while (ei < events.length && new Date(events[ei].timestamp).getTime() < dayEnd) {
        const ev = events[ei]
        if (ev.from_state && stateIds.has(ev.from_state)) {
          counts.set(ev.from_state, Math.max(0, (counts.get(ev.from_state) ?? 0) - 1))
        }
        if (ev.to_state && stateIds.has(ev.to_state)) {
          counts.set(ev.to_state, (counts.get(ev.to_state) ?? 0) + 1)
        }
        ei++
      }
      result.push({
        date: new Date(start.getTime() + d * dayMs).toISOString().slice(0, 10),
        counts: Object.fromEntries(counts)
      })
    }

    return reply.send({
      data: {
        states: states.map((st) => ({
          id: st.id,
          label: st.label,
          color: st.color,
          is_terminal: coerceBool(st.is_terminal)
        })),
        days: result
      }
    })
  })

  /**
   * Approval brief — "what am I actually approving?"
   *
   * The transition confirm shows a comment box and nothing else, so approvers
   * either approve blind or spend minutes digging through history. This
   * answers the only question that matters at that moment: what changed on
   * this record SINCE IT ENTERED THE CURRENT STATE — the window the approver
   * is signing off on.
   *
   * Sources are all existing data: state entry time from workflow history,
   * field changes from revision deltas in that window (old values from the
   * last pre-window snapshot), comment count, and addendums raised. Read-only;
   * requireAuth + instance visibility (same posture as the owners endpoints).
   */
  app.get(
    '/instance/:collection/:item/approval-brief',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const brief = await buildApprovalBrief(collection, String(item))
      return reply.send({ data: brief })
    }
  )

  /**
   * Realtime round 8 #12 — "What changed since you sent it back": when the record is back in
   * a step it was sent back from, the fields, lines and files that changed since that send
   * back, judged as the caller (services/resubmission-diff.ts). `data: null` = not a return.
   */
  app.get(
    '/instance/:collection/:item/resubmission',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const { buildResubmissionDiff } = await import('../services/resubmission-diff.js')
      try {
        return reply.send({ data: await buildResubmissionDiff(req, collection, String(item)) })
      } catch (err) {
        req.log.warn({ err }, 'resubmission diff failed')
        return reply
          .code(503)
          .send({ error: 'Could not load this right now', code: 'RESUBMISSION_UNAVAILABLE' })
      }
    }
  )

  /**
   * Impact preview for a PROPOSED skip-criteria change, before it is saved.  /**
   * Impact preview for a PROPOSED skip-criteria change, before it is saved.
   *
   * Editing a state's skip criteria on a template with hundreds of live
   * records is a blind change: the editor shows the config, never which
   * records' approval paths flip. This evaluates the state's CURRENT criteria
   * and the PROPOSED criteria against real records in active instances and
   * returns only the ones whose skip decision CHANGES — the honest answer to
   * "what happens if I save this".
   *
   * Read-only by construction (evaluateSkipCriteriaDetailed with an override
   * — nothing is written), admin-only, capped: impact is a sample of the
   * first `limit` active instances (default 200, max 1000) ordered newest
   * first, and the response says when it was truncated.
   */
  app.post('/:id/simulate-impact', { preHandler: requireAdmin }, async (req, reply) => {
    const { id: templateId } = req.params as { id: string }
    const body = req.body as {
      state_id?: string
      skip_criteria?: import('../services/workflow-transitions.js').SkipCriteria | null
      skip_if_no_owners?: boolean
      limit?: number
    }
    if (!body.state_id) return reply.code(400).send({ error: 'state_id is required' })

    const state = await db('nivaro_workflow_states')
      .where({ id: body.state_id, template: templateId })
      .first()
    if (!state) return reply.code(404).send({ error: 'State not found on this template' })

    const limit = Math.min(Math.max(Number(body.limit) || 200, 1), 1000)
    const instances = (await db('nivaro_workflow_instances as wi')
      .join('nivaro_workflow_states as s', 'wi.current_state', 's.id')
      .where('wi.template', templateId)
      .whereNot('s.is_terminal', true)
      .orderBy('wi.started_at', 'desc')
      .limit(limit + 1)
      .select('wi.id as instance_id', 'wi.collection', 'wi.item')) as Array<{
      instance_id: string
      collection: string
      item: string
    }>
    const truncated = instances.length > limit
    const sample = instances.slice(0, limit)

    const { evaluateSkipCriteriaDetailed } = await import('../services/workflow-transitions.js')

    const changes: Array<{
      collection: string
      item: string
      current: boolean
      proposed: boolean
      proposed_reasons: string[]
    }> = []
    let evaluated = 0
    for (const inst of sample) {
      let record: Record<string, unknown> | undefined
      try {
        record = (await db(inst.collection).where({ id: inst.item }).first()) as
          | Record<string, unknown>
          | undefined
      } catch {
        record = undefined
      }
      if (!record) continue
      evaluated++
      const [current, proposed] = await Promise.all([
        evaluateSkipCriteriaDetailed(
          body.state_id,
          record,
          inst.instance_id,
          inst.collection,
          inst.item,
          db
        ),
        evaluateSkipCriteriaDetailed(
          body.state_id,
          record,
          inst.instance_id,
          inst.collection,
          inst.item,
          db,
          { criteria: body.skip_criteria ?? null, skipIfNoOwners: body.skip_if_no_owners }
        )
      ])
      if (current.skipped !== proposed.skipped) {
        changes.push({
          collection: inst.collection,
          item: inst.item,
          current: current.skipped,
          proposed: proposed.skipped,
          proposed_reasons: proposed.reasons
        })
      }
    }

    return reply.send({
      data: {
        state: { id: body.state_id, label: (state as { label?: string }).label },
        evaluated,
        truncated,
        now_skipped: changes.filter((c) => c.proposed).length,
        now_required: changes.filter((c) => !c.proposed).length,
        changes: changes.slice(0, 100)
      }
    })
  })

  // Simulate — dry-run a record through its pipeline: every transition with
  // per-rule condition results and role checks, resolved owners for every
  // state, and the SLA rule that would arm in each. Read-only.
  app.post('/simulate', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { collection?: string; item_id?: string | number }
    if (!body.collection || body.item_id == null) {
      return reply.code(400).send({ error: 'collection and item_id are required' })
    }
    const collection = body.collection
    const item = String(body.item_id)
    if (!req.isAdmin && !(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    // The record itself must be visible (row filter, User Scopes) — the
    // simulation echoes its values and owners.
    if (!(await recordReadGate(req, reply, collection, item))) return reply

    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection })
      .first()
    const instance = await findRecordInstance<WorkflowInstance>(collection, item)
    if (!binding && !instance) {
      return reply.send({ data: null })
    }
    const template = binding?.template ?? instance?.template
    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template })
      .orderBy('sort')
    const transitions = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ template })
      .orderBy('sort')

    const record = await fetchRecordForConditions(collection, item)
    const initialState = states.find((s) => coerceBool(s.is_initial)) ?? states[0]
    const currentState = instance?.current_state ?? initialState?.id ?? null

    // Owners for every state in one batched resolve
    const ownerMap = await resolveStateOwnersBatch(
      states.map((s) => ({
        key: s.id,
        stateId: s.id,
        instanceId: instance?.id ?? null,
        collection,
        itemId: item
      }))
    )

    // SLA rules by state key
    const slaRules = template
      ? await db('nivaro_sla_rules').where({ workflow_template: template, is_active: true })
      : []
    const slaByKey = new Map(slaRules.map((r) => [String(r.state_key), r]))

    const userRole = req.user?.role ?? null
    const isAdmin = req.isAdmin ?? false
    // Condition values are echoed only for fields the caller's policy reads.
    const readable = isAdmin ? null : await getAllowedFields(req.user!, 'read', collection)
    const mayRead = (f: string) => !readable || readable.includes('*') || readable.includes(f)
    // The gate's own rule: role ids case-blind, a held `perm:` entry passes.
    const simPermissions = isAdmin
      ? undefined
      : await permissionsForLists(
          req.user,
          transitions.map((tx) => tx.required_roles),
          req
        )

    const simTransitions = transitions.map((tx) => {
      const fromOk = tx.from_state === null || tx.from_state === currentState
      const rules = (parseJson(tx.condition_rules) as ConditionRule[] | null) ?? []
      const ruleResults = rules
        .filter((r) => r && typeof r === 'object' && typeof r.field === 'string' && r.field)
        .map((r) => ({
          field: r.field,
          op: r.op,
          value: r.value ?? null,
          record_value: mayRead(r.field) ? (record[r.field] ?? null) : null,
          passed: evalConditionRule(r, record)
        }))
      const conditionsPass = ruleResults.every((r) => r.passed)
      const roles = (parseJson(tx.required_roles) as string[] | null) ?? []
      const rolePass =
        isAdmin ||
        roleListMatches(
          roles,
          { role: userRole, isAdmin: false, permissions: simPermissions },
          true
        )
      return {
        id: tx.id,
        label: tx.label,
        from_state: tx.from_state,
        to_state: tx.to_state,
        from_ok: fromOk,
        condition_rules: ruleResults,
        conditions_pass: conditionsPass,
        required_roles: roles,
        role_pass: rolePass,
        available: fromOk && conditionsPass && rolePass
      }
    })

    const simStates = states.map((s) => {
      const rule = slaByKey.get(String(s.key))
      return {
        id: s.id,
        key: s.key,
        label: s.label,
        color: s.color,
        is_initial: coerceBool(s.is_initial),
        is_terminal: coerceBool(s.is_terminal),
        is_current: s.id === currentState,
        owners: ownerMap.get(s.id) ?? [],
        sla_rule: rule
          ? {
              name: rule.name,
              duration_hours: rule.duration_hours,
              warning_threshold_pct: rule.warning_threshold_pct,
              business_hours_only: !!rule.business_hours_only
            }
          : null
      }
    })

    return reply.send({
      data: {
        template,
        has_instance: !!instance,
        current_state: currentState,
        states: simStates,
        transitions: simTransitions
      }
    })
  })

  // Get pipeline state for a specific item
  app.get('/instance/:collection/:item', { preHandler: requireAuth }, async (req, reply) => {
    const { collection, item } = req.params as { collection: string; item: string }
    // `?as_user=<id>` (admin only, read only — services/pipeline-as-user.ts):
    // the whole answer is judged as that person — role, admin access, owner of
    // the step, edit lock — so the admin sees their exact buttons and why the
    // others are locked. The admin must be able to open the record (restrict
    // User Scopes bind admins too), and so must the person.
    if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
    const asUserRaw = (req.query as { as_user?: string } | undefined)?.as_user
    let asPerson: PreviewPerson | null = null
    if (asUserRaw) {
      const answer = await previewPersonFor(req, asUserRaw)
      if ('status' in answer) return reply.code(answer.status).send(answer.body)
      asPerson = answer.person
      try {
        await assertInstanceAccess(
          asPerson.user,
          asPerson.isAdmin,
          collection,
          String(item),
          undefined,
          'read'
        )
      } catch (err) {
        if (err instanceof InstanceAccessError)
          return reply.code(403).send({
            error: `${asPerson.name} cannot open this record`,
            code: 'AS_USER_CANNOT_READ'
          })
        throw err
      }
      notePreviewRead(req, app.redis, asPerson, collection, String(item))
    }

    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection })
      .first()

    // A parallel branch is its own instance on the SAME record (the split
    // engine in routes/workflows.ts); the panel shows the PARENT and draws
    // the branches as lanes, so a branch child is never picked here.
    const instance = await findRecordInstance<WorkflowInstance>(collection, item)

    // No binding and no instance — nothing to show
    if (!binding && !instance) return reply.send({ data: null })

    // No binding but instance exists (e.g. addendums) — derive template from instance
    const effectiveBinding =
      binding ?? ({ template: instance!.template, collection } as WorkflowBinding)

    // Header Owners tile (Rob 2026-11-13): any owner setup at all on this pipeline
    // (services/record-header-signals.ts — one remembered read per template).
    const ownersConfigured = () =>
      ownerSetupFor({
        template: String(effectiveBinding.template),
        instanceId: instance ? String(instance.id) : null,
        fallbackField: (effectiveBinding as { owner_fallback_field?: string | null })
          .owner_fallback_field
      })

    if (!instance)
      return reply.send({
        data: {
          instance: null,
          states: [],
          available_transitions: [],
          blocked_transitions: [],
          history: [],
          binding: effectiveBinding,
          owners_configured: await ownersConfigured()
        }
      })

    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: effectiveBinding.template })
      .orderBy('sort')

    const transitions = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ template: effectiveBinding.template })
      .orderBy('sort')

    // Filter available transitions for this user. View-as-role (admin only):
    // `?as_role=<roleId>` evaluates required_roles as THAT role instead of
    // the caller's, so an admin can preview what a role's buttons look like.
    // The admin bypass is dropped in that mode — otherwise every transition
    // would show and the preview would be meaningless.
    const currentState = instance.current_state
    const asRoleRaw = (req.query as { as_role?: string } | undefined)?.as_role
    // A person preview wins over a role preview: it has a role AND a person.
    const asRole = !asPerson && req.isAdmin && asRoleRaw ? String(asRoleRaw).toUpperCase() : null
    // Who every check below is asked about: the caller, or the previewed person.
    const judged: User | undefined = asPerson ? asPerson.user : req.user
    const userRole = asPerson ? asPerson.role : (asRole ?? req.user?.role ?? null)
    const isAdmin = asPerson ? asPerson.isAdmin : asRole ? false : (req.isAdmin ?? false)

    // Load the bound item row once when any transition carries condition rules,
    // so conditional branching can filter the offered transitions.
    const hasConditionRules = transitions.some((tx) => tx.condition_rules)
    const conditionRecord = hasConditionRules
      ? await fetchRecordForConditions(
          collection,
          item,
          transitions.map((tx) => tx.condition_rules)
        )
      : {}

    // This record's manual moves from where it is: the ones a person could
    // ever make here, before asking whether THIS caller may.
    const candidateRows = transitions.filter((tx) => {
      // Auto transitions fire from the engine, never from users
      if (coerceBool(tx.auto_trigger)) return false
      // Transition applies if from_state is null (any) or matches current state
      const fromOk = tx.from_state === null || tx.from_state === currentState
      if (!fromOk) return false
      // A finished record offers only the escape hatches authored out of
      // the state it sits in (Uncancel) — the gate refuses every other move
      // there (manual-transition-gate.ts), so "Cancel" on a Canceled
      // record was offered and then refused (army4 a15-7).
      if (!offeredOnCompleted(instance, tx)) return false
      // Conditional branching: hide transitions whose condition rules don't
      // match the record — not this record's move at all, never "blocked".
      if (tx.condition_rules && !evaluateConditionRules(tx.condition_rules, conditionRecord)) {
        return false
      }
      return true
    })
    const candidateMoves = candidateRows.map(formatTransition)
    // A `perm:` entry in required_roles admits its holders (special permissions). A role
    // preview (`as_role`) has no person, so it holds none.
    const permissions =
      isAdmin || asRole || !judged?.id
        ? undefined
        : await permissionsForLists(
            { id: String(judged.id), role: userRole },
            candidateRows.map((tx) => tx.required_roles),
            asPerson ? undefined : req
          )

    const availableTransitions = candidateRows
      .filter((tx) => {
        // Check role requirement
        if (!tx.required_roles) return true
        if (isAdmin) return true
        const roles = parseJson(tx.required_roles) as string[] | null
        if (!roles || roles.length === 0) return true
        return roleListMatches(roles, { role: userRole, isAdmin: false, permissions }, true)
      })
      .map(formatTransition)

    // Owner-only transitions (#794): offered only to the people who own the
    // current step (delegation applied) and admins — the same answer the
    // execute paths give. Asked once, and only when one is on offer. A
    // view-as-role preview has no person to judge, so it shows them.
    // `allow_creator` moves are offered to the record's creator as well.
    let offeredTransitions = availableTransitions
    let actor: Awaited<ReturnType<typeof checkTransitionOwner>> | null = null
    // Owner-only moves whose open_when holds on this record now are open to
    // anyone (transition-open-when.ts) — read only for the moves the owner
    // verdict refuses this person.
    let openIds = new Set<string>()
    // `$state` rules are judged against the INSTANCE's template (the gate
    // reads the same), which can differ from the binding's.
    const instanceSteps = () =>
      stepsOfInstanceTemplate(String(instance.template), String(effectiveBinding.template), states)
    let steps: Array<{ key: string; label: string | null }> = []
    // core.workflow.force_move: owner-only moves stay on offer to its holder (the gate lets them
    // through too). A role preview holds no permissions.
    const forceMove = !isAdmin && !asRole && !!judged && (await holdsForceMove(judged))
    if (
      !isAdmin &&
      !asRole &&
      judged &&
      !forceMove &&
      availableTransitions.some((t) => t.require_owner)
    ) {
      steps = await instanceSteps()
      actor = await checkTransitionOwner({
        user: judged,
        isAdmin: false,
        collection,
        item,
        instanceId: String(instance.id)
      })
      const toOpen = movesToOpen(candidateMoves, actor)
      if (toOpen.length > 0)
        openIds = await openTransitionIds({
          collection,
          item,
          instanceId: String(instance.id),
          transitions: toOpen,
          stateKeys: new Set(steps.map((s) => String(s.key)))
        }).catch(() => new Set<string>())
      offeredTransitions = offeredToActor(availableTransitions, actor, openIds)
    }
    // The open_when words for the owner-only moves still refused (blocked tip).
    const openWhenWords = new Map<string, string>()
    if (actor) {
      const labels = new Map(steps.map((s) => [String(s.key), s.label || s.key]))
      const keys = new Set(labels.keys())
      for (const t of movesToOpen(candidateMoves, actor)) {
        if (openIds.has(String(t.id).toUpperCase())) continue
        const rules = openWhenRulesFor(t.open_when, collection, keys)
        if (!rules) continue
        // Only what this person may read is named (the rest is "a condition
        // this record doesn't meet").
        const canRead = await ruleReadJudge({ user: judged, isAdmin }, collection, rules).catch(
          () => () => false
        )
        const w = describeOpenWhen(rules, labels, canRead)
        if (w) openWhenWords.set(String(t.id), w)
      }
    }

    // Post-approval lock: the moves the gate refuses a non-admin at an
    // admin-only state are not offered either (the same lists judge both).
    const adminOnly = await adminOnlyMoveMessages({
      isAdmin,
      collection,
      item,
      transitions: candidateMoves,
      // core.workflow.send_back_any: its holder is offered them (a role preview holds none).
      user: asRole ? null : judged
    })
    if (adminOnly.size > 0)
      offeredTransitions = offeredTransitions.filter((t) => !adminOnly.has(String(t.id)))

    // Send backs to steps this record skips are not offered (army 9 b06): the
    // move would be refused (TARGET_SKIPPED) — the panel hides the same ones.
    // Judged over every candidate so a held-back send back can say why too.
    let skipped = new Map<string, string[]>()
    if (!instance.completed_at) {
      skipped = await skippedSendBackTargets({
        moves: candidateMoves,
        states,
        currentStateId: currentState,
        instanceId: String(instance.id),
        collection,
        item,
        database: db
      })
      offeredTransitions = withoutSkippedSendBacks(
        offeredTransitions,
        states,
        currentState,
        skipped
      )
    }

    // The moves this caller may not make right now, each with why (Rob
    // 2026-11-13, services/blocked-moves.ts): the record page shows them
    // disabled with the reason as their tip instead of leaving them out.
    const roleIdsHeld = isAdmin
      ? []
      : [
          ...new Set(
            candidateMoves
              .filter((t) => !roleAllows(t, userRole, permissions))
              .flatMap((t) => requiredRoleIds(t.required_roles))
              .filter((r) => UUID_RE.test(r))
              .map((r) => r.toUpperCase())
          )
        ]
    const roleNames = new Map<string, string>()
    if (roleIdsHeld.length > 0) {
      const rows = (await db('nivaro_roles')
        .whereIn('id', roleIdsHeld)
        .select('id', 'name')
        .catch(() => [])) as Array<{ id: string; name: string | null }>
      for (const r of rows) if (r.name) roleNames.set(String(r.id).toUpperCase(), r.name)
    }
    const blockedTransitions = blockedMoveReasons({
      candidates: candidateMoves,
      offeredIds: new Set(offeredTransitions.map((t) => String(t.id))),
      isAdmin,
      role: userRole,
      permissions,
      roleNames,
      actor,
      adminOnly,
      skipped,
      states,
      currentStateId: currentState,
      openWhenWords
    })

    // Why the current step is held by a stand-in (Rob 2026-11-14,
    // services/stand-in-reason.ts): asked only when the binding names an owner
    // fallback field, for this one record + step; null when an owner is
    // assigned. Group names, the closest group and the matrix link go to a
    // real administrator only — never under View-as or a person/role preview.
    const fallbackField = (effectiveBinding as { owner_fallback_field?: string | null })
      .owner_fallback_field
    const standInAsked =
      fallbackField && !instance.completed_at && currentState
        ? import('../services/stand-in-reason.js')
            .then(({ standInReasonFor }) =>
              standInReasonFor({
                collection,
                item: String(item),
                instance: {
                  id: String(instance.id),
                  template: String(instance.template),
                  current_state: String(currentState)
                },
                fallbackField,
                viewer: { user: judged, isAdmin },
                showAdmin: !!req.isAdmin && !asPerson && !asRole && !req.masqueradeAdminId
              })
            )
            .catch(() => null)
        : Promise.resolve(null)

    // What an extension's transition check would answer for each move on
    // offer, said before it is pressed (transition-checks.ts): the panel shows
    // it beside the move. Asked as the caller; a role preview has no person to
    // judge. A failure here never costs the panel its buttons. Started now and
    // awaited with the answer, so it rides beside the history read below.
    const advisoriesAsked: Promise<Map<string, TransitionAdvisory>> =
      asRole || offeredTransitions.length === 0
        ? Promise.resolve(new Map<string, TransitionAdvisory>())
        : transitionAdvisories({
            collection,
            item: String(item),
            currentState,
            transitions: offeredTransitions,
            user: judged,
            isAdmin
          }).catch(() => new Map<string, TransitionAdvisory>())

    // Get history with joined state labels. #645: a delegate's move names the
    // out-of-office owner it stood in for (migration 395 — probed, so a
    // tenant behind it still answers).
    const behalfCol = await hasColumn('nivaro_workflow_history', 'on_behalf_of')
    const historyQ = db('nivaro_workflow_history as h')
      .leftJoin('nivaro_workflow_states as fs', 'h.from_state', 'fs.id')
      .leftJoin('nivaro_workflow_states as ts', 'h.to_state', 'ts.id')
      .leftJoin('nivaro_users as u', 'h.user', 'u.id')
      .leftJoin('nivaro_workflow_transitions as tr', 'h.transition', 'tr.id')
    if (behalfCol)
      historyQ
        .leftJoin('nivaro_users as ob', 'h.on_behalf_of', 'ob.id')
        .select(
          'h.on_behalf_of',
          'ob.first_name as on_behalf_of_first_name',
          'ob.last_name as on_behalf_of_last_name',
          'ob.email as on_behalf_of_email'
        )
    const historyRows = await historyQ
      .where('h.instance', instance.id)
      .orderBy('h.timestamp', 'desc')
      // A start row (#1219) and a skip-advance written in the same tick share
      // a timestamp — the id keeps the start oldest.
      .orderBy('h.id', 'desc')
      .select(
        'h.id',
        'h.transition',
        'h.from_state',
        'h.to_state',
        'h.comment',
        'h.timestamp',
        // Who or what moved the record: a person, else the transition that
        // fired on its own (its label + the people-facing sentence) so the
        // panel never has to say "System" with a question mark.
        ...(await originSelect('nivaro_workflow_history', 'h')),
        'tr.label as transition_label',
        'tr.notify_text as transition_text',
        'fs.label as from_state_label',
        'fs.color as from_state_color',
        'ts.label as to_state_label',
        'ts.color as to_state_color',
        'u.first_name',
        'u.last_name',
        'u.email as user_email'
      )
    // View-as: a move made in a View-as tab names the administrator behind it (its own
    // view-as-move activity row) for an ADMINISTRATOR reader only — not under a person / role
    // preview, which shows exactly what that person sees. Everyone else reads the person's move.
    const actingById =
      req.isAdmin && !asPerson && !asRole
        ? await viewAsMovesFor((historyRows as Array<{ id?: unknown }>).map((h) => h.id as string))
        : new Map<string, { id: string; name: string }>()
    const history = (historyRows as Array<Record<string, unknown>>).map((h) => {
      const {
        on_behalf_of_first_name: bf,
        on_behalf_of_last_name: bl,
        on_behalf_of_email: be,
        ...rest
      } = h
      const behalfName = h.on_behalf_of
        ? [bf, bl].filter(Boolean).join(' ') || (be as string | null) || null
        : null
      const acting = actingById.get(String(h.id).toUpperCase())
      return {
        ...rest,
        on_behalf_of: h.on_behalf_of ?? null,
        on_behalf_of_name: behalfName,
        ...(acting ? { acting_admin: acting } : {})
      }
    })

    const currentStateObj = states.find((s) => s.id === currentState)
    const branches = await loadBranchLanes(instance, history, states).catch(() => null)
    // "2 of 3 signed — waiting on …" when this step needs several sign-offs
    // (an open parallel split, a pending approval chain for this step).
    const signOffs = await loadSignOffs({
      collection,
      item: String(item),
      template: String(instance.template),
      currentStateKey: currentStateObj?.key ?? null,
      branches
    }).catch(() => [])
    const advisories = await advisoriesAsked
    // Moves that run in the background (transition-runs.ts): the run holding
    // this record now, and the last one that did not move it since the record
    // came to this step. Read only when this pipeline has such a move, so a
    // pipeline without one answers exactly what it always did.
    const runState = transitions.some((t) => runsInBackground(t.actions))
      ? await transitionRunState(String(instance.id), {
          since: (history[0] as { timestamp?: Date | string } | undefined)?.timestamp ?? null
        }).catch(() => null)
      : null
    // A send with no answer behind the last run: administrators get the place to settle it
    // (the ERP submissions tab on this record), absolute so a headless host links to admin.
    const unansweredSend = runState?.problem?.unanswered
    if (unansweredSend && isAdmin) {
      const { adminBaseUrl } = await import('../admin-base.js')
      const q = new URLSearchParams({
        tab: 'erp',
        collection,
        item: String(item),
        submission: String(unansweredSend.submission_id)
      })
      unansweredSend.review_url = `${adminBaseUrl() ?? ''}/integration-health?${q.toString()}`
    }
    // Whether THIS caller may change the record right now (edit-lock.ts) — the
    // form shows read-only from it; the write itself is judged again.
    const editLock =
      isAdmin || !judged
        ? null
        : await editLockVerdictFor(judged, collection, item).catch(() => ({
            locked: true,
            allowed: false,
            message: 'Could not confirm you may change this record while it waits.'
          }))

    return reply.send({
      data: {
        instance: {
          ...instance,
          current_state_obj: currentStateObj ? formatState(currentStateObj) : null
        },
        /** Parallel branches of the most recent split (#1240), null if none. */
        branches,
        /** Sign-offs the current step still waits on (services/sign-offs.ts); [] if none. */
        sign_offs: signOffs,
        states: states.map(formatState),
        // `actions` (erp_submit payload templates, create_record configs) run
        // ONLY on the server after a transition lands; the panel never reads
        // them, and on a template with dozens of integration pushes they were
        // 70 KB of a 90 KB response fetched on every record open.
        available_transitions: offeredTransitions.map((t) => {
          const advisory = advisories.get(String(t.id))
          return advisory ? { ...stripTransitionActions(t), advisory } : stripTransitionActions(t)
        }),
        // Moves this caller may not make now, each with `blocked: {code, reason}`
        // (services/blocked-moves.ts) — drawn disabled, never in a row menu.
        blocked_transitions: blockedTransitions.map(({ move, blocked }) => ({
          ...stripTransitionActions(move),
          blocked
        })),
        all_transitions: transitions.map((t) => stripTransitionActions(formatTransition(t))),
        history,
        binding: effectiveBinding,
        // #1217: auto transitions the engine stopped re-firing because their
        // blocking push failed and nothing it would send has changed.
        auto_held: await heldForInstance(String(instance.id)),
        ...(runState
          ? { running_move: runState.running, last_move_problem: runState.problem }
          : {}),
        edit_lock: editLock?.locked ? editLock : null,
        // The collection's highlight rules this record matches ("On hold",
        // "Sent back") — chips beside the state, so an approver sees a hold
        // before pressing Approve (army 11 a1 F-2).
        flags: await recordFlags(judged, isAdmin, collection, String(item)),
        owners_configured: await ownersConfigured(),
        // Why a stand-in holds the current step (null = an owner is assigned).
        stand_in_reason: await standInAsked,
        // Whose answer this is when previewed as someone (never set otherwise).
        ...(asPerson
          ? {
              as_user: {
                id: String(asPerson.user.id),
                name: asPerson.name,
                role: asPerson.role,
                is_admin: asPerson.isAdmin
              }
            }
          : {})
      }
    })
  })

  // Admin "Move to state": put ONE record in a chosen state with a reason.
  // A repair, not a transition — no actions, pushes, flows or mail run
  // (services/pipeline-move-state.ts).
  app.post(
    '/instance/:collection/:item/move-state',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      const b = (req.body ?? {}) as { to_state?: unknown; reason?: unknown }
      try {
        await assertInstanceAccess(req.user, true, collection, item)
      } catch (err) {
        if (err instanceof InstanceAccessError)
          return reply.code(err.statusCode).send({ error: err.message })
        throw err
      }
      const { moveRecordToState, MoveStateError } = await import(
        '../services/pipeline-move-state.js'
      )
      try {
        const result = await moveRecordToState({
          collection,
          item,
          toState: String(b.to_state ?? ''),
          reason: typeof b.reason === 'string' ? b.reason : '',
          userId: req.user!.id
        })
        await logActivity({
          action: 'pipeline-move',
          user: req.user?.id,
          collection,
          item,
          comment: JSON.stringify({
            from: result.from.key,
            to: result.to.key,
            ended: result.ended?.key ?? null,
            reason: String(b.reason).trim().slice(0, 500)
          }),
          origin: 'person',
          req
        })
        return reply.send({ data: result })
      } catch (err) {
        if (err instanceof MoveStateError)
          return reply.code(err.status).send({ error: err.message })
        throw err
      }
    }
  )

  // Start pipeline instance for an item
  app.post('/instance/:collection/:item/start', { preHandler: requireAuth }, async (req, reply) => {
    const { collection, item } = req.params as { collection: string; item: string }
    // Starting a pipeline changes the record: update permission + the caller
    // can see it (row filter, User Scopes). Invisible = 404.
    try {
      await assertInstanceAccess(req.user, req.isAdmin ?? false, collection, item)
    } catch (err) {
      if (err instanceof InstanceAccessError)
        return reply.code(err.statusCode).send({ error: err.message })
      throw err
    }

    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection })
      .first()
    if (!binding) return reply.code(400).send({ error: 'No pipeline bound to this collection' })

    const existing = await db<WorkflowInstance>('nivaro_workflow_instances')
      .where({ collection, item })
      .first()
    if (existing) return reply.code(409).send({ error: 'Pipeline already started for this item' })

    // Find the initial state
    const initialState = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: binding.template, is_initial: true })
      .first()

    const instanceId = randomUUID()
    const startedAt = new Date()
    await db('nivaro_workflow_instances').insert({
      id: instanceId,
      template: binding.template,
      collection,
      item,
      current_state: initialState?.id ?? null,
      started_at: startedAt,
      completed_at: null
    })
    // #1219: the start is the instance's first history row.
    if (initialState)
      await writeStartHistory({
        instanceId,
        stateId: String(initialState.id),
        userId: req.user?.id ?? null,
        timestamp: startedAt
      })

    // Resolve skip criteria — may advance past initial state
    let finalState = initialState
    if (initialState) {
      const resolvedState = await resolveTransitionTarget(
        initialState.id,
        binding.template,
        collection,
        item,
        instanceId,
        db
      )
      const finalStateId = resolvedState?.id ?? initialState.id
      if (finalStateId !== initialState.id) {
        finalState = (resolvedState as unknown as WorkflowState | null) ?? initialState
        await db('nivaro_workflow_instances')
          .where({ id: instanceId })
          .update({
            current_state: finalStateId,
            completed_at: resolvedState && coerceBool(resolvedState.is_terminal) ? new Date() : null
          })
        await db('nivaro_workflow_history').insert({
          ...(await chainFields('nivaro_workflow_history')),
          instance: instanceId,
          transition: null,
          from_state: initialState.id,
          to_state: finalStateId,
          user: req.user?.id ?? null,
          comment: 'Auto-advanced via skip criteria',
          timestamp: new Date(),
          ...(await originFields('nivaro_workflow_history', 'machine'))
        })
        noteViewAsHistory({
          instance: instanceId,
          from_state: initialState.id,
          to_state: finalStateId
        })
      }
    }

    // Write resolved state to state_field if configured
    if (finalState && binding.state_field) {
      try {
        await db(collection)
          .where({ id: item })
          .update({ [binding.state_field]: finalState.key })
      } catch {
        // Collection may not have the field — non-fatal
      }
    }
    // Extensions' after-move hooks: a person started it (in the skip-resolved step).
    if (finalState?.key) {
      fireAfterMove({
        collection,
        item: String(item),
        fromState: null,
        toState: String(finalState.key),
        transitionId: null,
        automatic: false,
        user: req.user ? { id: req.user.id, role: req.user.role ?? null } : undefined
      })
    }

    const instance = await db<WorkflowInstance>('nivaro_workflow_instances')
      .where({ id: instanceId })
      .first()
    await logActivity({
      action: 'pipeline-start',
      collection,
      item,
      user: req.user?.id,
      req,
      comment: `Started pipeline${finalState ? ` — initial state: ${finalState.label}` : ''}`
    })
    // S5 (realtime gaps 2026-11-17): co-viewers and list rows stop showing "not started".
    void announceStateMoved(collection, item)
    return reply.code(201).send({ data: instance })
  })

  // Execute a transition
  app.post(
    '/instance/:collection/:item/transition',
    // Idempotency-Key: an app's automatic retry of a move whose answer was lost gets the first
    // answer (the move, its notices and partner pushes ran once), never a second move.
    { preHandler: [requireAuth, idempotencyPreHandler('transition')] },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      const body = req.body as {
        transition_id: string
        comment?: string
        reviewed?: boolean
        /** "<name> is editing this record" was shown and the person moves it anyway. */
        lock_ack?: boolean
        /** The caller can show "it is running": a transition marked to run in
         *  the background then answers 202 `{background, run}` once its checks
         *  have passed, instead of holding the request until it has moved. */
        accept_pending?: boolean
      }

      if (!body.transition_id) return reply.code(400).send({ error: 'transition_id is required' })
      const r = await runRecordTransition({
        acceptPending: body.accept_pending === true,
        lockAck: lockAckFrom(body.lock_ack),
        user: req.user!,
        isAdmin: req.isAdmin ?? false,
        collection,
        item,
        transitionId: body.transition_id,
        comment: body.comment,
        reviewed: body.reviewed,
        log: req.log,
        req
      })
      return reply.code(r.status).send(r.body)
    }
  )

  // Re-run ONE push (erp_submit) action of a transition for a record WITHOUT
  // moving its state — the Integrations console "resend to this partner"
  // affordance, generic for any partner. runTransitionActions never touches
  // nivaro_workflow_instances/nivaro_workflow_history — only the record's own
  // collection (writebacks), nivaro_erp_submissions and the obligation
  // ledger — so this can never advance or roll back the pipeline.
  app.post(
    '/instance/:collection/:item/actions/rerun',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!IDENTIFIER_RE.test(collection) || /^nivaro_/i.test(collection)) {
        return reply.code(400).send({ error: 'Not a valid collection' })
      }

      const validated = validateRerunBody(
        req.body as { transition_id?: unknown; action_index?: unknown } | null | undefined
      )
      if (!validated.ok) return reply.code(400).send({ error: validated.error })
      const { transitionId, actionIndex } = validated

      // A record can carry more than one instance row over its life (a
      // migrated/restarted pipeline leaves the old one behind, completed) —
      // the OPEN one is the one this record is actually running, tie-broken
      // by newest id when more than one is open. Same ordering the
      // instance-state views use elsewhere.
      const inst = await findRecordInstance<
        WorkflowInstance & { id: string; template: string; current_state: string | null }
      >(collection, item)
      if (!inst) return reply.code(404).send({ error: 'No pipeline instance for this record' })

      // Scoped to the RECORD'S OWN template — a transition id from an
      // unrelated pipeline must never be runnable against this record.
      const t = (await db('nivaro_workflow_transitions')
        .where({ id: transitionId, template: inst.template })
        .first('id', 'label', 'actions', 'to_state')) as
        | { id: string; label: string; actions: string | null; to_state: string }
        | undefined
      if (!t)
        return reply.code(404).send({ error: "Transition not found on this record's pipeline" })

      const pick = pickRerunAction(t.actions, actionIndex)
      if (!pick.ok) return reply.code(400).send({ error: pick.error })

      // Re-render the action's `state` scope from the record's CURRENT state
      // (never `t.to_state`) — a re-run is not the transition happening again,
      // so the payload must reflect where the record actually sits.
      const state = inst.current_state
        ? await db('nivaro_workflow_states')
            .where({ id: inst.current_state })
            .first('key', 'label', 'external_label')
        : null
      const before = (await db('nivaro_erp_submissions')
        .where({ collection, item: String(item) })
        .max('id as m')
        .first()) as { m: number | null }
      // #1217: a resend by a person is a retry — held auto transitions on the
      // record may fire again.
      await clearAutoFailures({ collection, item: String(item) })
      const { skippedReason } = await runTransitionActions({
        transition: t,
        instance: { collection, item: String(item) },
        newStateObj: state
          ? { key: state.key, label: state.label, external_label: state.external_label ?? null }
          : null,
        userId: req.user?.id ?? null,
        onlyIndex: actionIndex,
        // The ledger should tell an on-demand resend apart from the push a
        // real transition fired.
        obligationTrigger: 'manual',
        // …and the submission row says a person re-sent it (migration 350).
        requestedVia: 'resend'
      })
      const sub = await db('nivaro_erp_submissions')
        .where({ collection, item: String(item) })
        .where('id', '>', before?.m ?? 0)
        .orderBy('id', 'desc')
        .first('id', 'status', 'last_error')
      const outcomeText = sub ? sub.status : (skippedReason ?? 'no push attempted')
      await logActivity({
        action: 'transition-action-rerun',
        collection,
        item: String(item),
        user: req.user?.id,
        req,
        comment: `${t.label} action #${actionIndex} → ${outcomeText}`
      })
      return reply.send({
        data: { submission: sub ?? null, skipped_reason: sub ? null : (skippedReason ?? null) }
      })
    }
  )

  // Batch state lookup — all instances for a collection (for collection browser table)
  // `ids` (comma list) scopes the response to just those records — the
  // collection browser only needs state badges for the page it is rendering.
  // Without it this returns EVERY instance for the collection: on workflows
  // (88k) that was a 13s response and the single biggest cost of a browse.
  // The unscoped form is kept for callers that genuinely need the whole map.
  app.get('/instances/:collection', { preHandler: requireAuth }, async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const rawIds = (req.query as { ids?: string })?.ids
    const ids = rawIds
      ? rawIds
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
          .slice(0, 500)
      : null
    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ collection })
      .first()
    // Addendums are never bound — their instances start from the layout's
    // template (pipeline-subject.ts) — but a tab strip / badge still needs
    // their state. Any other unbound collection has no instances to report.
    if (!binding && collection !== ADDENDUM_COLLECTION) return reply.send({ data: null })
    if (ids && ids.length === 0) {
      return reply.send({ data: { binding: binding ?? null, instances: {} } })
    }
    // Every record's state is a fact about the record: non-admins name the
    // records (ids) and get only the ones they can see — an addendum through
    // its parent record.
    if (!req.isAdmin) {
      if (!ids) return reply.code(400).send({ error: 'ids is required' })
      const allowed =
        collection === ADDENDUM_COLLECTION
          ? await readableAddendumIds(req, ids)
          : (await can(req.user!, 'read', collection))
            ? await readableIds(req, collection, ids)
            : []
      ids.splice(0, ids.length, ...allowed)
      if (ids.length === 0) {
        return reply.send({ data: { binding: binding ?? null, instances: {} } })
      }
    }

    const rows = await db('nivaro_workflow_instances as i')
      .leftJoin('nivaro_workflow_states as s', 'i.current_state', 's.id')
      .where('i.collection', collection)
      .modify((qb) => {
        if (ids) qb.whereIn('i.item', ids)
      })
      .select(
        'i.item',
        's.key as state_key',
        's.label as state_label',
        's.color as state_color',
        'i.completed_at',
        'i.id as instance_id',
        'i.current_state',
        'i.started_at'
      )

    // When each record entered its current state (the list's Aging column):
    // the newest history row into that state, else the instance start (a
    // record that started in it). Page-scoped reads only.
    const enteredAt = new Map<string, Date>()
    if (ids && rows.length > 0) {
      const hist = (await selectInChunks(
        rows.map((r: { instance_id: unknown }) => String(r.instance_id)),
        2000,
        // One read per page (≤500 ids); one bound list, so the plan is shared across lengths.
        (chunk) =>
          whereInList(db('nivaro_workflow_history'), 'instance', chunk)
            .select('instance', 'to_state')
            .max('timestamp as at')
            .groupBy('instance', 'to_state')
      ).catch(() => [])) as Array<{ instance: string; to_state: string; at: Date }>
      for (const h of hist) enteredAt.set(`${h.instance}::${h.to_state}`, h.at)
    }

    const byItem: Record<
      string,
      {
        state_key: string | null
        state_label: string | null
        state_color: string | null
        completed_at: Date | null
        entered_at?: Date | null
      }
    > = {}
    for (const r of rows)
      byItem[r.item as string] = {
        state_key: r.state_key as string | null,
        state_label: r.state_label as string | null,
        state_color: r.state_color as string | null,
        completed_at: r.completed_at as Date | null,
        entered_at: ids
          ? (enteredAt.get(`${r.instance_id}::${r.current_state}`) ??
            (r.started_at as Date | null) ??
            null)
          : undefined
      }

    // A record with an addendum in flight shows the ADDENDUM's state — that is
    // the approval actually moving; the record's own instance sits at
    // Completed. The record's state stays on the entry as record_state_*.
    if (collection !== ADDENDUM_COLLECTION && ids && ids.length > 0) {
      try {
        const enabled = !!(await getCollection(collection))?.addendums_enabled
        if (enabled) {
          const active = await activeAddendumInstances(collection, ids)
          for (const [item, a] of active) {
            const own = byItem[item]
            byItem[item] = {
              ...(own ?? { completed_at: null }),
              state_key: a.state_key,
              state_label: a.state_label,
              state_color: a.state_color,
              completed_at: null,
              record_state_key: own?.state_key ?? null,
              record_state_label: own?.state_label ?? null,
              via_addendum: { id: a.addendum_id, title: a.title }
            } as (typeof byItem)[string]
          }
        }
      } catch {
        /* the record's own state is still a correct answer */
      }
    }

    return reply.send({ data: { binding: binding ?? null, instances: byItem } })
  })

  // List all bindings (for collection browser / admin use)
  app.get('/bindings', holderList, async (_req, reply) => {
    const bindings = await db<WorkflowBinding>('nivaro_workflow_bindings').select('*')
    return reply.send({ data: bindings })
  })

  // ─── Owner groups (admin only) ────────────────────────────────────────────

  app.get('/states/:stateId/owner-groups', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { stateId } = req.params as { stateId: string }

    const groups = await db<OwnerGroup>('nivaro_pipeline_owner_groups')
      .where({ state: stateId })
      .orderBy('sort')
      .orderBy('is_default')

    const groupIds = groups.map((g) => g.id)
    // Chunked: one state can carry thousands of groups (2,100-parameter cap).
    const userRows = (await selectInChunks(groupIds, 2000, (chunk) =>
      whereInList(
        db('nivaro_pipeline_owner_group_users as ogu').join(
          'nivaro_users as u',
          'ogu.user',
          'u.id'
        ),
        'ogu.group',
        chunk
      ).select('ogu.id as link_id', 'ogu.group', 'u.id', 'u.email', 'u.first_name', 'u.last_name')
    )) as Array<ResolvedOwner & { link_id: number; group: string }>

    const usersByGroup = new Map<string, Array<ResolvedOwner & { link_id: number }>>()
    for (const r of userRows) {
      const arr = usersByGroup.get(r.group) ?? []
      arr.push({
        link_id: r.link_id,
        id: r.id,
        email: r.email,
        first_name: r.first_name,
        last_name: r.last_name
      })
      usersByGroup.set(r.group, arr)
    }

    const data = groups.map((g) => ({
      ...g,
      is_default: coerceBool(g.is_default),
      filters: parseJson(g.filters),
      users: usersByGroup.get(g.id) ?? []
    }))
    return reply.send({ data })
  })

  // Batch: all owner groups for all states in a template, keyed by state id.
  app.get('/:id/owner-groups', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }

    const template = await db('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Not found' })

    const states = await db('nivaro_workflow_states').where({ template: id }).select('id')
    const stateIds = states.map((s: { id: string }) => s.id as string)

    if (!stateIds.length) return reply.send({ data: {} })

    const groups = await db<OwnerGroup>('nivaro_pipeline_owner_groups as og')
      .whereIn('og.state', stateIds)
      .orderBy('og.state')
      .orderBy('og.sort')
      .orderBy('og.id')
      .select('og.*')

    const groupIds = groups.map((g) => g.id)
    // The workflows template carries ~3.9k owner groups (legacy owner sync) —
    // a single whereIn blows MSSQL's ~2100 bound-parameter cap and 500s the
    // whole matrix. Chunked like every other id-scaling whereIn.
    const groupUsers = await selectInChunks(groupIds, 2000, (chunk) =>
      db('nivaro_pipeline_owner_group_users as ogu')
        .join('nivaro_users as u', 'ogu.user', 'u.id')
        .whereIn('ogu.group', chunk)
        .select(
          'ogu.id as link_id',
          'ogu.group',
          'u.id',
          'u.email',
          'u.first_name',
          'u.last_name',
          // Matrix OOO heat (#337): cells tint when members are out.
          'u.is_out_of_office'
        )
    )

    const usersByGroup = new Map<string, typeof groupUsers>()
    for (const u of groupUsers) {
      const arr = usersByGroup.get(u.group as string) ?? []
      arr.push(u)
      usersByGroup.set(u.group as string, arr)
    }

    // Linked TEAMS per group (whole-roster assignment) — the matrix renders
    // them as team chips beside direct members; their people resolve as
    // owners at read time.
    const teamLinks = (await selectInChunks(groupIds, 2000, (chunk) =>
      db('nivaro_pipeline_owner_group_teams as ogt')
        .join('nivaro_user_groups as t', 't.id', 'ogt.team_id')
        .leftJoin('nivaro_user_group_members as m', 'm.group_id', 't.id')
        .whereIn('ogt.group', chunk)
        .groupBy('ogt.id', 'ogt.group', 't.id', 't.name', 't.slug')
        .count('m.id as member_count')
        .select('ogt.id as link_id', 'ogt.group', 't.id', 't.name', 't.slug')
    )) as Array<{
      link_id: number
      group: string
      id: number
      name: string
      slug: string
      member_count: number | string
    }>
    // Team scopes ride along so the cell picker can rank in-scope teams first.
    const teamScopeRows = (await selectInChunks(
      [...new Set(teamLinks.map((t) => t.id))],
      2000,
      (chunk) =>
        db('nivaro_team_scopes').whereIn('team_id', chunk).select('team_id', 'dimension', 'values')
    )) as Array<{ team_id: number; dimension: string; values: string }>
    const scopesByTeam = new Map<number, Record<string, unknown[]>>()
    for (const r of teamScopeRows) {
      const vals = parseJson(r.values)
      if (!Array.isArray(vals) || vals.length === 0) continue
      const entry = scopesByTeam.get(r.team_id) ?? {}
      entry[r.dimension] = vals
      scopesByTeam.set(r.team_id, entry)
    }
    const teamsByGroup = new Map<string, Array<Record<string, unknown>>>()
    for (const t of teamLinks) {
      const arr = teamsByGroup.get(String(t.group)) ?? []
      arr.push({
        link_id: t.link_id,
        id: t.id,
        name: t.name,
        slug: t.slug,
        member_count: Number(t.member_count ?? 0),
        scopes: scopesByTeam.get(t.id) ?? {}
      })
      teamsByGroup.set(String(t.group), arr)
    }

    const result: Record<string, unknown[]> = {}
    for (const g of groups) {
      const stateKey = g.state as string
      if (!result[stateKey]) result[stateKey] = []
      result[stateKey].push({
        ...g,
        is_default: coerceBool(g.is_default),
        filters: parseJson(g.filters as string),
        users: usersByGroup.get(g.id) ?? [],
        teams: teamsByGroup.get(String(g.id)) ?? []
      })
    }

    return reply.send({ data: result })
  })

  app.post('/states/:stateId/owner-groups', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { stateId } = req.params as { stateId: string }
    const state = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    if (!state) return reply.code(404).send({ error: 'State not found' })

    const body = req.body as {
      name?: string | null
      filters?: RecordFilter[] | null
      is_default?: boolean
      sort?: number
      priority?: number
    }

    const id = randomUUID()
    await db('nivaro_pipeline_owner_groups').insert({
      id,
      template: state.template,
      state: stateId,
      name: body.name ?? null,
      filters: toJsonStr(body.filters),
      is_default: body.is_default ? 1 : 0,
      sort: body.sort ?? 0,
      priority: body.priority ?? 0
    })

    const group = await db<OwnerGroup>('nivaro_pipeline_owner_groups').where({ id }).first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_pipeline_owner_groups',
      item: id,
      user: req.user?.id,
      req,
      comment: `state:${stateId}`
    })
    return reply.code(201).send({
      data: group
        ? { ...group, is_default: coerceBool(group.is_default), filters: parseJson(group.filters) }
        : group
    })
  })

  app.patch('/owner-groups/:groupId', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { groupId } = req.params as { groupId: string }
    const existing = await db<OwnerGroup>('nivaro_pipeline_owner_groups')
      .where({ id: groupId })
      .first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const body = req.body as {
      name?: string | null
      filters?: RecordFilter[] | null
      is_default?: boolean
      sort?: number
      priority?: number
      max_wip?: number | null
    }
    // What decides which records the group owns: never for a group the holder owns through.
    if (
      body &&
      (body.filters !== undefined || body.is_default !== undefined || body.priority !== undefined)
    ) {
      const own = await ownGroupEditRefusal(req, [groupId])
      if (own) return reply.code(403).send(own)
    }
    await db('nivaro_pipeline_owner_groups')
      .where({ id: groupId })
      .update({
        name: body.name !== undefined ? body.name : existing.name,
        filters: body.filters !== undefined ? toJsonStr(body.filters) : existing.filters,
        is_default: body.is_default !== undefined ? (body.is_default ? 1 : 0) : existing.is_default,
        sort: body.sort ?? existing.sort,
        priority: body.priority !== undefined ? body.priority : existing.priority,
        max_wip: body.max_wip !== undefined ? body.max_wip : existing.max_wip
      })

    const group = await db<OwnerGroup>('nivaro_pipeline_owner_groups')
      .where({ id: groupId })
      .first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_pipeline_owner_groups',
      item: groupId,
      user: req.user?.id,
      req
    })
    return reply.send({
      data: group
        ? { ...group, is_default: coerceBool(group.is_default), filters: parseJson(group.filters) }
        : group
    })
  })

  app.delete('/owner-groups/:groupId', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { groupId } = req.params as { groupId: string }
    // Deleting a group re-routes its cells to the step's other groups: never in a step the
    // holder owns in.
    const own = await ownGroupEditRefusal(req, [groupId])
    if (own) return reply.code(403).send(own)
    const deleted = await db('nivaro_pipeline_owner_groups').where({ id: groupId }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_pipeline_owner_groups',
      item: groupId,
      user: req.user?.id,
      req
    })
    return reply.send({ success: true })
  })

  // Link a whole TEAM (nivaro_user_groups) to an owner-group cell — its
  // roster resolves as owners at read time, so team edits apply everywhere
  // the team is assigned without touching individual cells.
  app.post('/owner-groups/:groupId/teams', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { groupId } = req.params as { groupId: string }
    const { team_id: rawTeamId } = (req.body ?? {}) as { team_id?: number }
    if (!rawTeamId) return reply.code(400).send({ error: 'team_id is required' })
    const teamIds = await canonicalTeamIds([rawTeamId])
    if ('bad' in teamIds)
      return reply.code(400).send({ error: 'team_id must be a team id', code: 'INVALID_TEAM_ID' })
    if ('missing' in teamIds) return reply.code(404).send({ error: 'Group or team not found' })
    const team_id = teamIds.ids[0]
    const [group, team] = await Promise.all([
      db('nivaro_pipeline_owner_groups').where({ id: groupId }).first('id'),
      db('nivaro_user_groups').where({ id: team_id }).first('id', 'name')
    ])
    if (!group || !team) return reply.code(404).send({ error: 'Group or team not found' })
    // A non-admin holder never links a team they are in (that makes them an owner).
    const selfAdd = await selfAssignRefusal(req, { teams: [team_id] })
    if (selfAdd) return reply.code(403).send(selfAdd)
    const existing = await db('nivaro_pipeline_owner_group_teams')
      .where({ group: groupId, team_id })
      .first('id')
    if (existing) return reply.send({ data: { id: existing.id, already_linked: true } })
    await db('nivaro_pipeline_owner_group_teams').insert({ group: groupId, team_id })
    const row = await db('nivaro_pipeline_owner_group_teams')
      .where({ group: groupId, team_id })
      .first('id')
    await logActivity({
      action: 'owner-group-team-add',
      collection: 'nivaro_pipeline_owner_groups',
      item: groupId,
      user: req.user?.id,
      comment: `team "${(team as { name?: string }).name}" assigned`,
      req
    })
    return reply.send({ data: { id: row?.id } })
  })

  app.delete(
    '/owner-groups/:groupId/teams/:teamId',
    { preHandler: ownerMxGuard },
    async (req, reply) => {
      const { groupId, teamId } = req.params as { groupId: string; teamId: string }
      const deleted = await db('nivaro_pipeline_owner_group_teams')
        .where({ group: groupId, team_id: Number(teamId) })
        .delete()
      if (!deleted) return reply.code(404).send({ error: 'Not linked' })
      await logActivity({
        action: 'owner-group-team-remove',
        collection: 'nivaro_pipeline_owner_groups',
        item: groupId,
        user: req.user?.id,
        comment: `team ${teamId} unassigned`,
        req
      })
      return reply.send({ success: true })
    }
  )

  // Merge one owner group into another (the fix for duplicate filter sets):
  // members move to the target (already-present ones skipped), the source
  // group is deleted. Both groups must sit on the same state — merging across
  // states would silently reassign responsibility.
  app.post(
    '/owner-groups/:groupId/merge-into',
    { preHandler: ownerMxGuard },
    async (req, reply) => {
      const { groupId } = req.params as { groupId: string }
      const { target_group_id } = (req.body ?? {}) as { target_group_id?: string }
      if (!target_group_id) return reply.code(400).send({ error: 'target_group_id is required' })
      if (String(target_group_id) === String(groupId)) {
        return reply.code(400).send({ error: 'A group cannot merge into itself' })
      }
      const [source, target] = await Promise.all([
        db<OwnerGroup>('nivaro_pipeline_owner_groups').where({ id: groupId }).first(),
        db<OwnerGroup>('nivaro_pipeline_owner_groups').where({ id: target_group_id }).first()
      ])
      if (!source || !target) return reply.code(404).send({ error: 'Group not found' })
      if (String(source.state).toUpperCase() !== String(target.state).toUpperCase()) {
        return reply.code(400).send({
          error: 'Groups belong to different states — merge only covers duplicates within one state'
        })
      }
      // Moving the holder's own group (they own through it) onto another group's records.
      const own = await ownGroupEditRefusal(req, [String(groupId)])
      if (own) return reply.code(403).send(own)
      await snapshotTemplateVersion(
        String(source.template),
        req.user?.id,
        'before owner-group merge'
      )

      const [sourceMembers, targetMembers] = await Promise.all([
        db('nivaro_pipeline_owner_group_users').where({ group: groupId }).select('user'),
        db('nivaro_pipeline_owner_group_users').where({ group: target_group_id }).select('user')
      ])
      const existing = new Set(
        (targetMembers as Array<{ user: string }>).map((m) => String(m.user).toUpperCase())
      )
      let moved = 0
      for (const m of sourceMembers as Array<{ user: string }>) {
        if (existing.has(String(m.user).toUpperCase())) continue
        await db('nivaro_pipeline_owner_group_users').insert({
          group: target_group_id,
          user: m.user
        })
        existing.add(String(m.user).toUpperCase())
        moved++
      }
      await db('nivaro_pipeline_owner_group_users').where({ group: groupId }).delete()
      await db('nivaro_pipeline_owner_groups').where({ id: groupId }).delete()
      await logActivity({
        action: 'owner-group-merge',
        collection: 'nivaro_pipeline_owner_groups',
        item: String(target_group_id),
        user: req.user?.id,
        comment: `merged group ${groupId} into ${target_group_id} (${moved} member(s) moved)`,
        req
      })
      return reply.send({ data: { moved, deleted_group: groupId } })
    }
  )

  app.post('/owner-groups/:groupId/users', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { groupId } = req.params as { groupId: string }
    const sent = req.body as { user: string }
    if (!sent?.user) return reply.code(400).send({ error: 'user is required' })
    // The person as the database stores them: what is checked is what is written.
    const who = await canonicalUserIds([sent.user])
    if ('bad' in who)
      return reply
        .code(400)
        .send({ error: 'user must be the id of a person', code: 'INVALID_USER_ID' })
    if ('missing' in who) return reply.code(400).send({ error: 'User not found' })
    const body = { user: who.ids[0] }

    const group = await db<OwnerGroup>('nivaro_pipeline_owner_groups')
      .where({ id: groupId })
      .first()
    if (!group) return reply.code(404).send({ error: 'Owner group not found' })

    const user = await db('nivaro_users').where({ id: body.user }).first()
    if (!user) return reply.code(400).send({ error: 'User not found' })
    // A non-admin holder of the owner matrix never adds themselves.
    const selfAdd = await selfAssignRefusal(req, { users: [body.user] })
    if (selfAdd) return reply.code(403).send(selfAdd)

    // Ignore duplicate (group, user) — return the existing/new link either way.
    const existing = await db<OwnerGroupUser>('nivaro_pipeline_owner_group_users')
      .where({ group: groupId, user: body.user })
      .first()
    let linkId: number
    if (existing) {
      linkId = existing.id
    } else {
      try {
        const [insertedId] = await db('nivaro_pipeline_owner_group_users')
          .insert({ group: groupId, user: body.user })
          .returning('id')
        linkId = typeof insertedId === 'object' ? insertedId.id : insertedId
      } catch {
        const row = await db<OwnerGroupUser>('nivaro_pipeline_owner_group_users')
          .where({ group: groupId, user: body.user })
          .first()
        if (!row) return reply.code(400).send({ error: 'Could not add user' })
        linkId = row.id
      }
    }

    await logActivity({
      action: 'create',
      collection: 'nivaro_pipeline_owner_group_users',
      item: String(linkId),
      user: req.user?.id,
      req,
      comment: `group:${groupId}`
    })
    return reply.code(201).send({
      data: {
        id: linkId,
        group: groupId,
        user: body.user,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name
      }
    })
  })

  app.delete('/owner-group-users/:id', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const deleted = await db('nivaro_pipeline_owner_group_users').where({ id }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_pipeline_owner_group_users',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.send({ success: true })
  })

  // ─── Owner dimensions (admin only) ────────────────────────────────────────

  app.get('/bindings/:bindingId/dimensions', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { bindingId } = req.params as { bindingId: string }
    const dims = await db<OwnerDimension>('nivaro_pipeline_owner_dimensions')
      .where({ binding: bindingId })
      .orderBy('sort')
    const data = dims.map((d) => ({
      ...d,
      is_row_axis: coerceBool(d.is_row_axis),
      cascade: parseJson(d.cascade ?? null)
    }))
    return reply.send({ data })
  })

  app.post('/bindings/:bindingId/dimensions', { preHandler: requireAdmin }, async (req, reply) => {
    const { bindingId } = req.params as { bindingId: string }
    const binding = await db<WorkflowBinding>('nivaro_workflow_bindings')
      .where({ id: bindingId })
      .first()
    if (!binding) return reply.code(404).send({ error: 'Binding not found' })

    const body = req.body as {
      field: string
      label: string
      sort?: number
      is_row_axis?: boolean
      required?: boolean
      cascade?: unknown
    }
    if (!body.field?.trim()) return reply.code(400).send({ error: 'field is required' })
    if (!body.label?.trim()) return reply.code(400).send({ error: 'label is required' })

    if (body.is_row_axis) {
      await db('nivaro_pipeline_owner_dimensions')
        .where({ binding: Number(bindingId) })
        .update({ is_row_axis: 0 })
    }

    const [insertedId] = await db('nivaro_pipeline_owner_dimensions')
      .insert({
        binding: Number(bindingId),
        field: body.field.trim(),
        label: body.label.trim(),
        sort: body.sort ?? 0,
        is_row_axis: body.is_row_axis ? 1 : 0,
        required: body.required ? 1 : 0,
        cascade: body.cascade !== undefined ? toJsonStr(body.cascade) : null
      })
      .returning('id')
    const id = typeof insertedId === 'object' ? insertedId.id : insertedId

    const row = await db<OwnerDimension>('nivaro_pipeline_owner_dimensions').where({ id }).first()
    await logActivity({
      action: 'create',
      collection: 'nivaro_pipeline_owner_dimensions',
      item: String(id),
      user: req.user?.id,
      req,
      comment: `binding:${bindingId}`
    })
    return reply.code(201).send({
      data: row
        ? { ...row, is_row_axis: coerceBool(row.is_row_axis), required: coerceBool(row.required) }
        : row
    })
  })

  app.patch('/dimensions/:dimId', { preHandler: requireAdmin }, async (req, reply) => {
    const { dimId } = req.params as { dimId: string }
    const existing = await db<OwnerDimension>('nivaro_pipeline_owner_dimensions')
      .where({ id: dimId })
      .first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const body = req.body as {
      field?: string
      label?: string
      sort?: number
      is_row_axis?: boolean
      required?: boolean
      cascade?: unknown
    }
    if (body.is_row_axis === true) {
      await db('nivaro_pipeline_owner_dimensions')
        .where({ binding: existing.binding })
        .whereNot({ id: dimId })
        .update({ is_row_axis: 0 })
    }
    await db('nivaro_pipeline_owner_dimensions')
      .where({ id: dimId })
      .update({
        field: body.field?.trim() ?? existing.field,
        label: body.label?.trim() ?? existing.label,
        sort: body.sort ?? existing.sort,
        is_row_axis:
          body.is_row_axis !== undefined ? (body.is_row_axis ? 1 : 0) : existing.is_row_axis,
        required: body.required !== undefined ? (body.required ? 1 : 0) : existing.required,
        cascade: body.cascade !== undefined ? toJsonStr(body.cascade) : existing.cascade
      })

    const row = await db<OwnerDimension>('nivaro_pipeline_owner_dimensions')
      .where({ id: dimId })
      .first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_pipeline_owner_dimensions',
      item: dimId,
      user: req.user?.id,
      req
    })
    return reply.send({
      data: row
        ? { ...row, is_row_axis: coerceBool(row.is_row_axis), required: coerceBool(row.required) }
        : row
    })
  })

  app.delete('/dimensions/:dimId', { preHandler: requireAdmin }, async (req, reply) => {
    const { dimId } = req.params as { dimId: string }
    const deleted = await db('nivaro_pipeline_owner_dimensions').where({ id: dimId }).delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_pipeline_owner_dimensions',
      item: dimId,
      user: req.user?.id,
      req
    })
    return reply.send({ success: true })
  })

  // ─── Instance owners (authenticated) ──────────────────────────────────────

  // POST /instance/:collection/owners/batch {ids} → resolved owner display
  // names per record, one batched engine pass (browser Owners columns).
  app.post(
    '/instance/:collection/owners/batch',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection } = req.params as { collection: string }
      const { ids } = (req.body ?? {}) as { ids?: Array<string | number> }
      const idList = await readableIds(
        req,
        collection,
        (ids ?? []).map(String).filter(Boolean).slice(0, 500)
      )
      if (!idList.length) return reply.send({ data: {} })
      const out = await resolvedOwnerNames(collection, idList)
      return reply.send({ data: out })
    }
  )

  app.get('/instance/:collection/:item/owners', { preHandler: requireAuth }, async (req, reply) => {
    const { collection, item } = req.params as { collection: string; item: string }
    if (!(await recordReadGate(req, reply, collection, String(item)))) return reply

    const instance = await findRecordInstance<WorkflowInstance>(collection, item)
    if (!instance) return reply.send({ data: [], meta: { can_add: false } })

    // Return the raw manually-assigned instance owners so the UI has io.id for deletion.
    const owners = await db('nivaro_pipeline_instance_owners as io')
      .join('nivaro_users as u', 'io.user', 'u.id')
      .where('io.instance', instance.id)
      .select(
        'io.id',
        'io.instance',
        'io.state',
        'io.user',
        'io.added_by',
        'io.added_at',
        'u.first_name',
        'u.last_name',
        'u.email'
      )
    // Whether "Add owner" may be offered: the POST's own rule. `can_add` = adding someone else
    // (core.records.reassign_owners counts); `can_add_self` = adding yourself, which the POST
    // judges by the owner rule alone (the key never admits a self-add), so the picker leaves
    // the viewer out when it is false.
    const canAdd = (await ownerAddRefusal(req, instance)) === null
    const canAddSelf = req.isAdmin
      ? canAdd
      : canAdd && (await ownerAddRefusal(req, instance, { viaKey: false })) === null
    return reply.send({ data: owners, meta: { can_add: canAdd, can_add_self: canAddSelf } })
  })

  app.post(
    '/instance/:collection/:item/owners',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const body = (req.body ?? {}) as { user?: string; state?: string | null }
      if (!body.user) return reply.code(400).send({ error: 'user is required' })
      // The person as the database stores them (a strict 36-character id that exists): the
      // self-add check and the write both use this canonical id, never the sent spelling.
      const who = await canonicalUserIds([body.user])
      if (!('ids' in who)) return reply.code(400).send({ error: 'User not found' })
      body.user = who.ids[0]

      const instance = await findRecordInstance<WorkflowInstance>(collection, item)
      if (!instance) return reply.code(404).send({ error: 'No pipeline instance for this item' })

      // Adding an owner hands someone the step's approval rights, so only an
      // admin or the people who own the CURRENT step (owner groups, manual
      // owners and delegates — the require_owner answer) may, and a
      // non-admin hands off the current step only. Adding yourself is no
      // exception: it would let anyone who can read a record approve it.
      // core.records.reassign_owners never admits a self-add: adding yourself follows the
      // owner rule alone (as before this permission), and a holder refused by it hears
      // SELF_ASSIGN_NOT_ALLOWED.
      const selfAdd =
        !req.isAdmin && String(body.user).toLowerCase() === String(req.user!.id).toLowerCase()
      const viaKey =
        !req.isAdmin && !selfAdd && (await mayReassignOwners(req, collection, String(item)))
      const holderSelf = selfAdd && (await hasPermission(req.user!, RECORDS_REASSIGN_OWNERS, req))
      const selfRefused = () =>
        reply.code(403).send({
          error: 'You cannot add yourself as an owner',
          code: 'SELF_ASSIGN_NOT_ALLOWED'
        })
      const refusal = await ownerAddRefusal(req, instance, { viaKey: !selfAdd })
      if (refusal) return holderSelf ? selfRefused() : reply.code(403).send({ error: refusal })
      if (!req.isAdmin && !viaKey) {
        if (
          body.state &&
          String(body.state).toUpperCase() !== String(instance.current_state ?? '').toUpperCase()
        )
          return holderSelf
            ? selfRefused()
            : reply.code(403).send({ error: 'You can hand off only the current step' })
        body.state = instance.current_state
      }
      if (body.state && !UUID_SHAPE.test(String(body.state)))
        return reply.code(400).send({ error: 'State does not belong to this pipeline' })

      // Validate target user exists.
      const targetUser = await db('nivaro_users').where({ id: body.user }).first()
      if (!targetUser) return reply.code(400).send({ error: 'User not found' })

      // Validate state belongs to this instance's template (if provided).
      if (body.state) {
        const stateRow = await db('nivaro_workflow_states')
          .where({ id: body.state, template: instance.template })
          .first()
        if (!stateRow)
          return reply.code(400).send({ error: 'State does not belong to this pipeline' })
      }

      const newOwner: Omit<InstanceOwner, 'id'> = {
        instance: instance.id,
        state: body.state ?? null,
        user: String(body.user),
        added_by: req.user?.id ?? null,
        added_at: new Date()
      }
      const [insertedId] = await db('nivaro_pipeline_instance_owners')
        .insert(newOwner)
        .returning('id')
      const id = typeof insertedId === 'object' ? insertedId.id : insertedId

      const row = await db('nivaro_pipeline_instance_owners as io')
        .join('nivaro_users as u', 'io.user', 'u.id')
        .where('io.id', id)
        .select(
          'io.id',
          'io.instance',
          'io.state',
          'io.user',
          'io.added_by',
          'io.added_at',
          'u.first_name',
          'u.last_name',
          'u.email'
        )
        .first()
      await logActivity({
        action: 'create',
        collection: 'nivaro_pipeline_instance_owners',
        item: String(id),
        user: req.user?.id,
        req,
        comment: `${collection}:${item}`
      })
      return reply.code(201).send({ data: row })
    }
  )

  app.delete('/instance-owners/:ownerId', { preHandler: requireAuth }, async (req, reply) => {
    const { ownerId } = req.params as { ownerId: string }
    if (!/^\d{1,12}$/.test(String(ownerId))) return reply.code(404).send({ error: 'Not found' })

    try {
      // Load the row and join to its instance so we can authorize the caller.
      const ownerRow = (await db('nivaro_pipeline_instance_owners as io')
        .join('nivaro_workflow_instances as wi', 'io.instance', 'wi.id')
        .where('io.id', ownerId)
        .select('io.id', 'io.user', 'io.added_by', 'wi.collection', 'wi.item', 'io.instance')
        .first()) as
        | {
            id: number
            user: string
            added_by: string | null
            collection: string
            item: string
            instance: string
          }
        | undefined

      if (!ownerRow) return reply.code(404).send({ error: 'Not found' })

      // Non-admins may only remove: (a) themselves, or (b) rows they added — or any row on a
      // record they may change when they hold core.records.reassign_owners.
      if (!req.isAdmin) {
        const isSelf = ownerRow.user === req.user!.id
        const isAdder = ownerRow.added_by === req.user!.id
        if (
          !isSelf &&
          !isAdder &&
          !(await mayReassignOwners(req, ownerRow.collection, String(ownerRow.item)))
        ) {
          return reply.code(403).send({ error: 'Forbidden' })
        }
      }

      await db('nivaro_pipeline_instance_owners').where({ id: ownerId }).delete()
      await logActivity({
        action: 'delete',
        collection: 'nivaro_pipeline_instance_owners',
        item: ownerId,
        user: req.user?.id,
        req
      })
      return reply.send({ success: true })
    } catch (err) {
      req.log.error({ err }, 'delete instance-owner failed')
      return reply.code(500).send({ error: 'Could not remove the owner' })
    }
  })

  // ─── Skip criteria (admin only) ───────────────────────────────────────────

  app.patch('/states/:stateId/skip', { preHandler: editState }, async (req, reply) => {
    const { stateId } = req.params as { stateId: string }
    const state = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    if (!state) return reply.code(404).send({ error: 'Not found' })
    await snapshotTemplateVersion(state.template, req.user?.id, 'before skip-criteria update')

    const body = req.body as { criteria: SkipCriteria | null }
    await db('nivaro_workflow_states')
      .where({ id: stateId })
      .update({ skip_criteria: body.criteria ? JSON.stringify(body.criteria) : null })

    const updated = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_states',
      item: stateId,
      user: req.user?.id,
      req,
      comment: 'skip_criteria'
    })
    return reply.send({ data: updated ? formatState(updated) : updated })
  })

  // ─── Owner query endpoints (authenticated) ───────────────────────────────────

  // Full owner matrix for a template: all states → groups → users.
  // No record context — returns the raw configured groups.
  // Useful for SDK / admin reporting. Admin-only: group filters + member emails.
  app.get('/:id/matrix', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Not found' })

    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')
    const stateIds = states.map((s) => s.id)

    const groups = stateIds.length
      ? await db<OwnerGroup>('nivaro_pipeline_owner_groups')
          .whereIn('state', stateIds)
          .orderBy('state')
          .orderBy('sort')
          .orderBy('priority')
      : []

    const groupIds = groups.map((g) => g.id)
    // Chunked: a template carries thousands of groups (2,100-parameter cap).
    const groupUsers = (await selectInChunks(groupIds, 2000, (chunk) =>
      whereInList(
        db('nivaro_pipeline_owner_group_users as ogu').join(
          'nivaro_users as u',
          'ogu.user',
          'u.id'
        ),
        'ogu.group',
        chunk
      ).select('ogu.group', 'u.id', 'u.email', 'u.first_name', 'u.last_name')
    )) as Array<Record<string, unknown>>

    const usersByGroup = new Map<string, ResolvedOwner[]>()
    for (const u of groupUsers) {
      const arr = usersByGroup.get(u.group as string) ?? []
      arr.push({
        id: u.id as string,
        email: u.email as string,
        first_name: u.first_name as string | null,
        last_name: u.last_name as string | null
      })
      usersByGroup.set(u.group as string, arr)
    }

    const matrix: Record<string, unknown[]> = {}
    for (const g of groups) {
      const key = g.state as string
      if (!matrix[key]) matrix[key] = []
      matrix[key].push({
        ...g,
        is_default: coerceBool(g.is_default),
        filters: parseJson(g.filters as string),
        users: usersByGroup.get(g.id) ?? []
      })
    }

    return reply.send({ data: { template, states: states.map(formatState), matrix } })
  })

  // Resolved owners for a specific state given a record's filter context.
  // stateId can be any state in the pipeline — not limited to the current state.
  app.get(
    '/instance/:collection/:item/owners/:stateId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item, stateId } = req.params as {
        collection: string
        item: string
        stateId: string
      }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply

      const state = await db<WorkflowState>('nivaro_workflow_states').where({ id: stateId }).first()
      if (!state) return reply.code(404).send({ error: 'State not found' })

      const instance = await findRecordInstance<WorkflowInstance>(collection, item)

      const owners = await resolveStateOwners(stateId, instance?.id ?? null, collection, item, db)
      return reply.send({ data: { state: formatState(state), owners } })
    }
  )

  // Resolved owners for ALL states of the bound pipeline given a record's filter context.
  // Returns an object keyed by stateId so callers can look up any state without extra round-trips.
  app.get(
    '/instance/:collection/:item/owners/all',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      // Path relevance + skip prediction + owners live in services/pipeline-chain.ts
      // (shared with the transition emails).
      const { computeStateChain } = await import('../services/pipeline-chain.js')
      const chain = await computeStateChain(collection, item)
      if (!chain) return reply.send({ data: null })
      const result: Record<
        string,
        {
          state: ReturnType<typeof formatState>
          owners: ResolvedOwner[]
          skipped: boolean
          skip_reasons: string[]
          on_path: boolean
          unavailable: UnavailableChainOwner[]
          blocked: boolean
        }
      > = {}
      for (const s of chain.states) {
        const e = chain.entries[s.id]
        result[s.id] = {
          state: formatState(s as unknown as WorkflowState),
          owners: e?.owners ?? [],
          skipped: e?.skipped ?? false,
          skip_reasons: e?.skip_reasons ?? [],
          on_path: e?.on_path ?? true,
          // Raw (pre-delegation) owners who cannot act + who covers them;
          // blocked = nobody in the state can act (coverage-gaps rule).
          unavailable: e?.unavailable ?? [],
          blocked: e?.blocked ?? false
        }
      }
      // The current step's people named only by the binding's fallback field
      // keep the record in their queue but cannot approve it (owner-only moves
      // judge assigned owners) — say so, so the roster never lists them as
      // owners who can act.
      const instance = await findRecordInstance<WorkflowInstance>(collection, item)
      const current = instance?.current_state ? result[instance.current_state] : undefined
      if (instance && current && current.owners.length > 0) {
        const assigned = await resolveStateOwnersBatch(
          [
            {
              key: 'x',
              stateId: String(instance.current_state),
              instanceId: String(instance.id),
              collection,
              itemId: String(item)
            }
          ],
          db,
          { skipFallback: true }
        )
        const ids = new Set((assigned.get('x') ?? []).map((o) => String(o.id).toUpperCase()))
        current.owners = current.owners.map((o) =>
          ids.has(String(o.id).toUpperCase()) ? o : { ...o, queue_only: true }
        )
      }
      return reply.send({ data: result })
    }
  )

  // Waiting vs working per step visit (services/step-timing.ts) — read by the
  // panel's Time in step bar and transition history once the panel is open,
  // never on a plain record open. Names nobody: only times and touch kinds.
  app.get(
    '/instance/:collection/:item/step-timing',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const instance = await findRecordInstance<WorkflowInstance>(collection, item)
      if (!instance) return reply.send({ data: [] })
      const { loadStepTiming } = await import('../services/step-timing.js')
      const data = await loadStepTiming({
        id: String(instance.id),
        collection,
        item: String(item),
        template: String(instance.template),
        current_state: instance.current_state ?? null,
        completed_at: (instance as { completed_at?: Date | string | null }).completed_at ?? null
      })
      return reply.send({ data })
    }
  )

  // Has an owner of the current step opened the record since it arrived there?
  // (services/owner-opened.ts) — the Owners panel's "Jane Smith (Finance) opened
  // this 2h ago" line for people who are not owners of the step. Asked only by
  // the panel, never on a plain record open.
  app.get(
    '/instance/:collection/:item/owner-opened',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const { loadOwnerOpened } = await import('../services/owner-opened.js')
      const data = await loadOwnerOpened(collection, String(item), String(req.user!.id))
      return reply.send({ data })
    }
  )

  // Who created the record (its user-created column) — the Owners panel names
  // them when the record sits in its first step with nobody resolved ("Back
  // with Mark Lee" after a send-back). Display only: it grants nothing.
  app.get(
    '/instance/:collection/:item/creator',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, item } = req.params as { collection: string; item: string }
      if (!(await recordReadGate(req, reply, collection, String(item)))) return reply
      const { creatorColumns } = await import('../services/dashboard-feed.js')
      const col = (await creatorColumns([collection])).get(collection)
      if (!col) return reply.send({ data: null })
      // The creator is a field like any other: a read policy whose field list
      // leaves it out answers nothing (admins and unrestricted roles: null list).
      if (!req.isAdmin) {
        const allowed = await getAllowedFields(req.user!, 'read', collection)
        if (
          allowed !== null &&
          !allowed.some((f) => f === '*' || f.toLowerCase() === col.toLowerCase())
        )
          return reply.send({ data: null })
      }
      const row = (await db(collection)
        .where({ id: item })
        .first(col)
        .catch(() => undefined)) as Record<string, unknown> | undefined
      const userId = row?.[col]
      if (userId == null || userId === '') return reply.send({ data: null })
      const user = (await db('nivaro_users')
        .where({ id: String(userId) })
        .first('id', 'first_name', 'last_name', 'email')
        .catch(() => undefined)) as
        | { id: string; first_name: string | null; last_name: string | null; email: string | null }
        | undefined
      if (!user) return reply.send({ data: null })
      const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.email || null
      return reply.send({ data: { id: user.id, name } })
    }
  )

  // ─── Export a pipeline template as a portable nivaro/pipeline document ────────
  // ─── Template versions (config snapshots + restore) ───────────────────────

  app.get('/:id/versions', { preHandler: editTemplate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await db('nivaro_workflow_template_versions as v')
      .leftJoin('nivaro_users as u', 'v.created_by', 'u.id')
      .where({ 'v.template': id })
      .orderBy('v.version', 'desc')
      .limit(100)
      .select(
        'v.id',
        'v.version',
        'v.note',
        'v.created_at',
        db.raw("CONCAT(u.first_name, ' ', u.last_name) as created_by_name")
      )
    return reply.send({ data: rows })
  })

  app.get('/:id/versions/:versionId', { preHandler: editTemplate }, async (req, reply) => {
    const { id, versionId } = req.params as { id: string; versionId: string }
    const row = await db('nivaro_workflow_template_versions')
      .where({ template: id, id: Number(versionId) })
      .first()
    if (!row) return reply.code(404).send({ error: 'Not found' })
    return reply.send({
      data: { ...row, snapshot: JSON.parse((row as { snapshot: string }).snapshot) }
    })
  })

  // Owner-matrix lint (#97): config hygiene for the matrix itself — groups
  // that can never resolve anyone (no members), redundant exact-duplicate
  // filter sets, filters on fields no dimension declares, and members who
  // can no longer act (suspended/redacted). Read-only; fixing stays manual.
  app.get('/:id/owner-lint', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const states = (await db('nivaro_workflow_states')
      .where({ template: id })
      .select('id', 'key', 'label')) as Array<{ id: string; key: string; label: string }>
    if (states.length === 0) return reply.code(404).send({ error: 'Template not found' })
    const stateLabel = new Map(states.map((st) => [String(st.id).toUpperCase(), st.label]))

    const groups = (await selectInChunks(
      states.map((st) => String(st.id)),
      1500,
      (ids: string[]) => db('nivaro_pipeline_owner_groups').whereIn('state', ids).select('*')
    )) as Array<{
      id: string
      state: string
      name: string | null
      filters: string | null
      is_default: boolean | number
      priority: number
    }>
    const memberRows = (await selectInChunks(
      groups.map((g) => String(g.id)),
      1500,
      (ids: string[]) =>
        db('nivaro_pipeline_owner_group_users as gu')
          .leftJoin('nivaro_users as u', 'u.id', 'gu.user')
          .whereIn('gu.group', ids)
          // `group` is reserved-ish on this stack — always alias-select it.
          .select(
            'gu.group as owner_group',
            'gu.user',
            'u.status',
            'u.is_redacted',
            'u.first_name',
            'u.last_name',
            'u.email'
          )
    )) as Array<{
      owner_group: string
      user: string
      status: string | null
      is_redacted: boolean | number
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    const membersByGroup = new Map<string, typeof memberRows>()
    for (const m of memberRows) {
      const k = String(m.owner_group)
      membersByGroup.set(k, [...(membersByGroup.get(k) ?? []), m])
    }
    // Dimensions hang off the template's BINDINGS, not the template row.
    const bindingIds = (await db('nivaro_workflow_bindings')
      .where({ template: id })
      .pluck('id')) as Array<string | number>
    const dims =
      bindingIds.length > 0
        ? ((await db('nivaro_pipeline_owner_dimensions')
            .whereIn('binding', bindingIds)
            .pluck('field')) as string[])
        : []
    const dimSet = new Set(dims.map((d) => d.toLowerCase()))

    const findings: Array<{
      type: 'empty' | 'duplicate' | 'unknown_field' | 'inactive_member'
      state: string
      group_id: string
      group_name: string
      detail: string
      /** duplicate: the surviving twin a merge should target. */
      other_group_id?: string
      other_group_name?: string
      /** unknown_field: which filter field is dead + the group's full filter
       *  set, so the client can PATCH the filter out without re-fetching. */
      dead_field?: string
      group_filters?: Array<{ field?: string; op?: string; value?: unknown; id_value?: unknown }>
    }> = []
    const groupLabel = (g: (typeof groups)[number]) => {
      if (g.name?.trim()) return g.name
      const filters =
        (parseJson(g.filters) as Array<{ field: string; value: unknown }> | null) ?? []
      return filters.map((f) => String(f.value)).join(' · ') || '(unnamed)'
    }
    const filterSig = (g: (typeof groups)[number]) => {
      const filters =
        (parseJson(g.filters) as Array<{ field?: string; op?: string; value?: unknown }> | null) ??
        []
      return filters
        .map((f) => `${String(f.field ?? '')}|${String(f.op ?? 'eq')}|${String(f.value ?? '')}`)
        .sort()
        .join('&&')
    }

    const sigMap = new Map<string, (typeof groups)[number]>()
    for (const g of groups) {
      const st = stateLabel.get(String(g.state).toUpperCase()) ?? g.state
      const members = membersByGroup.get(String(g.id)) ?? []
      if (members.length === 0 && !g.is_default) {
        findings.push({
          type: 'empty',
          state: st,
          group_id: g.id,
          group_name: groupLabel(g),
          detail: 'No members — records matching this cell resolve nobody from it'
        })
      }
      const sig = `${String(g.state).toUpperCase()}::${filterSig(g)}`
      const twin = sigMap.get(sig)
      if (twin) {
        findings.push({
          type: 'duplicate',
          state: st,
          group_id: g.id,
          group_name: groupLabel(g),
          other_group_id: String(twin.id),
          other_group_name: groupLabel(twin),
          detail: `Identical filter set to "${groupLabel(twin)}" — merge them (both win jointly today; edits to one silently diverge)`
        })
      } else {
        sigMap.set(sig, g)
      }
      const filters =
        (parseJson(g.filters) as Array<{
          field?: string
          op?: string
          value?: unknown
          id_value?: unknown
        }> | null) ?? []
      for (const f of filters) {
        const fld = String(f.field ?? '')
        if (fld && !dimSet.has(fld.toLowerCase())) {
          findings.push({
            type: 'unknown_field',
            state: st,
            group_id: g.id,
            group_name: groupLabel(g),
            dead_field: fld,
            group_filters: filters,
            detail: `Filter on "${fld}" — not a configured dimension, so it never narrows anything`
          })
        }
      }
      for (const m of members) {
        if (m.status === 'suspended' || m.is_redacted) {
          const who = [m.first_name, m.last_name].filter(Boolean).join(' ') || m.email || m.user
          findings.push({
            type: 'inactive_member',
            state: st,
            group_id: g.id,
            group_name: groupLabel(g),
            detail: `${who} is ${m.is_redacted ? 'redacted' : 'suspended'} — a dead seat in this cell`
          })
        }
      }
    }
    return reply.send({
      data: { groups_checked: groups.length, findings }
    })
  })

  // Owner cleanup (2026-08-26): the FIX for owner-lint's dead seats —
  // removes suspended/redacted members from this template's owner groups and
  // from OPEN instances' manually-added owner rows. Deliberate scope notes:
  // OOO users are NOT touched (delegation handles them), and removal never
  // deletes the group itself — an emptied group simply resolves nobody, which
  // coverage-gaps then reports honestly.
  app.post('/:id/owner-cleanup', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    // Optional user_id scopes removal to ONE person's seats (per-chip ✕ in the
    // coverage card); omitted = every suspended/redacted member, as before.
    const { user_id } = (req.body ?? {}) as { user_id?: string }
    const groups = (await db('nivaro_pipeline_owner_groups')
      .where({ template: id })
      .select('id')) as Array<{ id: number }>
    if (groups.length === 0)
      return reply.code(404).send({ error: 'Template not found or has no owner groups' })
    // The template's groups as a subquery, never an id list: a template carries thousands of
    // groups (EFP workflows), and binding each one blew SQL Server's 2,100-parameter cap on
    // every cleanup — even removing one person's seats.
    const templateGroupIds = () =>
      db('nivaro_pipeline_owner_groups').where({ template: id }).select('id')

    const deadUsers = (await db('nivaro_users')
      .where((qb) => {
        qb.where('status', 'suspended').orWhere('is_redacted', true)
      })
      .modify((qb) => {
        if (user_id) qb.where('id', user_id)
      })
      .select('id', 'first_name', 'last_name', 'email')) as Array<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    if (deadUsers.length === 0) {
      return reply.send({
        data: { group_members_removed: 0, instance_owners_removed: 0, users: [] }
      })
    }
    const deadIds = deadUsers.map((u) => u.id)
    const nameOf = new Map(
      deadUsers.map((u) => [
        String(u.id).toUpperCase(),
        [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || u.id
      ])
    )

    // Which dead users actually sit in this template's groups (for the report).
    const memberRows = await selectInChunks<{ user: string }, string>(
      deadIds,
      500,
      (chunk) =>
        db('nivaro_pipeline_owner_group_users')
          .whereIn('group', templateGroupIds())
          .whereIn('user', chunk)
          .select('user') as unknown as Promise<Array<{ user: string }>>
    )
    const removedNames = [
      ...new Set(memberRows.map((r) => nameOf.get(String(r.user).toUpperCase()) ?? r.user))
    ]

    let groupMembersRemoved = 0
    for (let i = 0; i < deadIds.length; i += 500) {
      groupMembersRemoved += await db('nivaro_pipeline_owner_group_users')
        .whereIn('group', templateGroupIds())
        .whereIn('user', deadIds.slice(i, i + 500))
        .delete()
    }

    // Open-instance manual owners on this template's collections.
    let instanceOwnersRemoved = 0
    const openInstances = db('nivaro_workflow_instances')
      .where({ template: id })
      .whereNull('completed_at')
      .select('id')
    for (let i = 0; i < deadIds.length; i += 500) {
      instanceOwnersRemoved += await db('nivaro_pipeline_instance_owners')
        .whereIn('instance', openInstances.clone())
        .whereIn('user', deadIds.slice(i, i + 500))
        .delete()
    }

    bustOwnerGroupCache()

    await logActivity({
      action: 'owner-cleanup',
      user: req.user?.id,
      collection: 'nivaro_workflow_templates',
      item: id,
      comment: `${groupMembersRemoved} group membership(s) + ${instanceOwnersRemoved} instance owner(s) removed: ${removedNames.slice(0, 10).join(', ')}${removedNames.length > 10 ? '…' : ''}`,
      req
    })
    return reply.send({
      data: {
        group_members_removed: groupMembersRemoved,
        instance_owners_removed: instanceOwnersRemoved,
        users: removedNames
      }
    })
  })

  // Owner-matrix impact preview (#87): how many live records a proposed cell
  // (state + filters) would govern, before saving it.
  app.post('/:id/owner-impact', { preHandler: ownerMxGuard }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = req.body as { state_id?: string; filters?: unknown }
    if (!body?.state_id) return reply.code(400).send({ error: 'state_id is required' })
    try {
      const { previewOwnerGroupImpact } = await import('../services/pipeline-engine.js')
      // A non-admin (core.pipelines.edit_owner_matrix) previews as themselves: filters only on
      // fields they may read, counted over the records they may see.
      if (!req.isAdmin) {
        const { ownerImpactFilterRefusal } = await import('../services/owner-impact-access.js')
        const refused = await ownerImpactFilterRefusal(
          req.user!,
          id,
          body.filters ?? [],
          body.state_id
        )
        if (refused) return reply.code(403).send({ error: refused, code: 'FIELD_NOT_READABLE' })
      }
      const data = await previewOwnerGroupImpact(
        id,
        body.state_id,
        body.filters ?? [],
        req.isAdmin ? {} : { visible: visibleAsCaller(req) }
      )
      return reply.send({ data })
    } catch (err) {
      const e = err as Error & { statusCode?: number }
      return reply.code(e.statusCode ?? 500).send({ error: e.message })
    }
  })

  // Diff a version against the CURRENT config (default) or another version
  // (#72) — "what would restoring change", answered before the restore.
  app.get('/:id/versions/:versionId/diff', { preHandler: editTemplate }, async (req, reply) => {
    const { id, versionId } = req.params as { id: string; versionId: string }
    const { against } = req.query as { against?: string }
    const row = await db('nivaro_workflow_template_versions')
      .where({ template: id, id: Number(versionId) })
      .first('snapshot', 'version')
    if (!row) return reply.code(404).send({ error: 'Version not found' })
    const from = JSON.parse((row as { snapshot: string }).snapshot) as TemplateSnapshot
    let to: TemplateSnapshot | null = null
    let toLabel = 'current config'
    if (against && against !== 'current') {
      const other = await db('nivaro_workflow_template_versions')
        .where({ template: id, id: Number(against) })
        .first('snapshot', 'version')
      if (!other) return reply.code(404).send({ error: 'Comparison version not found' })
      to = JSON.parse((other as { snapshot: string }).snapshot) as TemplateSnapshot
      toLabel = `version ${(other as { version: number }).version}`
    } else {
      to = await readCurrentSnapshot(id)
    }
    if (!to) return reply.code(404).send({ error: 'Template not found' })
    return reply.send({
      data: {
        from_version: (row as { version: number }).version,
        to: toLabel,
        diff: diffSnapshots(from, to)
      }
    })
  })

  app.post('/:id/versions/:versionId/restore', { preHandler: requireAdmin }, async (req, reply) => {
    const { id, versionId } = req.params as { id: string; versionId: string }
    // Snapshot the CURRENT config first so the restore itself is reversible.
    await snapshotTemplateVersion(id, req.user?.id, 'before restore')
    let result: Awaited<ReturnType<typeof restoreTemplateVersion>>
    try {
      result = await restoreTemplateVersion(id, Number(versionId))
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : 'Restore failed' })
    }
    await logActivity({
      action: 'update',
      collection: 'nivaro_workflow_templates',
      item: id,
      user: req.user?.id,
      req,
      comment: `restore-version:${versionId}`
    })
    return reply.send({ data: result })
  })

  app.get('/:id/export', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const template = await db<WorkflowTemplate>('nivaro_workflow_templates').where({ id }).first()
    if (!template) return reply.code(404).send({ error: 'Not found' })

    const states = await db<WorkflowState>('nivaro_workflow_states')
      .where({ template: id })
      .orderBy('sort')
      .orderBy('label')

    const transitions = await db<WorkflowTransition>('nivaro_workflow_transitions')
      .where({ template: id })
      .orderBy('sort')
      .orderBy('label')

    const idToKey = new Map(states.map((s) => [s.id, s.key]))

    // Owner groups (with their member emails) keyed by state then group.
    const ownerGroupRows = await db('nivaro_pipeline_owner_groups as og')
      .leftJoin('nivaro_pipeline_owner_group_users as ogu', 'og.id', 'ogu.group')
      .leftJoin('nivaro_users as u', 'ogu.user', 'u.id')
      .whereIn(
        'og.state',
        states.map((s) => s.id)
      )
      .select(
        'og.id as group_id',
        'og.state as group_state',
        'og.name as group_name',
        'og.filters as group_filters',
        'og.sort as group_sort',
        'og.is_default as group_is_default',
        'u.email as user_email'
      )
      .orderBy(['og.sort', 'og.id'])

    const groupsByState: Record<
      string,
      Record<
        string,
        {
          name: string | null
          filters: unknown
          sort: number
          is_default: boolean
          users: string[]
        }
      >
    > = {}
    for (const row of ownerGroupRows) {
      const stateKey = row.group_state as string
      const groupKey = row.group_id as string
      if (!groupsByState[stateKey]) groupsByState[stateKey] = {}
      if (!groupsByState[stateKey][groupKey]) {
        groupsByState[stateKey][groupKey] = {
          name: row.group_name as string | null,
          filters: parseJson(row.group_filters as string | null),
          sort: Number(row.group_sort),
          is_default: coerceBool(row.group_is_default),
          users: []
        }
      }
      if (row.user_email) {
        groupsByState[stateKey][groupKey].users.push(row.user_email as string)
      }
    }

    // Bindings + their owner dimensions.
    const exportBindings = await db<WorkflowBinding>('nivaro_workflow_bindings').where({
      template: id
    })
    const exportedDimensions = exportBindings.length
      ? await db<OwnerDimension>('nivaro_pipeline_owner_dimensions')
          .whereIn(
            'binding',
            exportBindings.map((b) => b.id)
          )
          .orderBy('sort')
          .select('*')
      : []
    const dimsByBindingId = new Map<number, OwnerDimension[]>()
    for (const d of exportedDimensions) {
      const arr = dimsByBindingId.get(d.binding) ?? []
      arr.push(d)
      dimsByBindingId.set(d.binding, arr)
    }
    const exportedBindings = exportBindings.map((b) => ({
      collection: b.collection,
      state_field: b.state_field,
      dimensions: (dimsByBindingId.get(b.id) ?? []).map((d) => ({
        field: d.field,
        label: d.label,
        sort: d.sort,
        is_row_axis: coerceBool(d.is_row_axis)
      }))
    }))

    const exportDoc = {
      type: 'nivaro/pipeline',
      version: '1',
      exportedAt: new Date().toISOString(),
      pipeline: {
        name: template.name,
        description: template.description,
        color: template.color,
        icon: template.icon,
        states: states.map((s) => ({
          key: s.key,
          label: s.label,
          color: s.color,
          is_initial: coerceBool(s.is_initial),
          is_terminal: coerceBool(s.is_terminal),
          lock_record: coerceBool(s.lock_record),
          sort: s.sort,
          skip_criteria: parseJson(s.skip_criteria),
          owner_groups: Object.values(groupsByState[s.id] ?? {})
        })),
        bindings: exportedBindings,
        transitions: transitions.map((t) => ({
          from_state: t.from_state ? (idToKey.get(t.from_state) ?? null) : null,
          to_state: idToKey.get(t.to_state) ?? t.to_state,
          label: t.label,
          color: t.color,
          required_roles: parseJson(t.required_roles) as string[] | null,
          actions: parseJson(t.actions) as unknown[] | null,
          sort: t.sort,
          group_label: t.group_label,
          condition_rules: parseJson(t.condition_rules) as ConditionRule[] | null,
          require_owner: coerceBool(t.require_owner),
          allow_creator: coerceBool(t.allow_creator),
          // State keys and collection names — portable between instances.
          open_when: (parseJson(t.open_when ?? null) ?? null) as unknown
        }))
      }
    }

    const slug = template.name.toLowerCase().replace(/\s+/g, '-')
    return reply
      .header('Content-Type', 'application/json')
      .header('Content-Disposition', `attachment; filename="${slug}.nivaro.json"`)
      .send(exportDoc)
  })

  // ─── Import a nivaro/pipeline document — bindings not included ────────────────
  app.post('/import', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const body = req.body as {
        type?: string
        pipeline?: {
          name?: string
          description?: string | null
          color?: string | null
          icon?: string | null
          states?: Array<{
            key: string
            label: string
            color?: string | null
            is_initial?: boolean
            is_terminal?: boolean
            lock_record?: boolean
            sort?: number
            skip_criteria?: SkipCriteria | null
            owner_groups?: Array<{
              name?: string | null
              filters?: RecordFilter[] | null
              is_default?: boolean
              sort?: number
              users?: string[]
            }>
          }>
          bindings?: Array<{
            collection: string
            state_field?: string | null
            dimensions?: Array<{
              field: string
              label: string
              sort?: number
              is_row_axis?: boolean
            }>
          }>
          transitions?: Array<{
            from_state?: string | null
            to_state: string
            label: string
            color?: string | null
            required_roles?: string[] | null
            actions?: unknown[] | null
            sort?: number
            group_label?: string | null
            condition_rules?: ConditionRule[] | null
            require_owner?: boolean
            allow_creator?: boolean
            open_when?: unknown
          }>
        }
      }

      if (body.type !== 'nivaro/pipeline' || !body.pipeline?.name) {
        return reply.code(400).send({ error: 'Invalid pipeline document' })
      }

      const templateId = randomUUID()
      const now = new Date()
      await db('nivaro_workflow_templates').insert({
        id: templateId,
        name: body.pipeline.name,
        description: body.pipeline.description ?? null,
        color: body.pipeline.color ?? null,
        icon: body.pipeline.icon ?? null,
        created_at: now,
        updated_at: now
      })

      const keyToId = new Map<string, string>()

      for (const state of body.pipeline.states ?? []) {
        const stateId = randomUUID()
        keyToId.set(state.key, stateId)
        await db('nivaro_workflow_states').insert({
          id: stateId,
          template: templateId,
          key: state.key,
          label: state.label,
          color: state.color ?? null,
          is_initial: state.is_initial ? 1 : 0,
          is_terminal: state.is_terminal ? 1 : 0,
          lock_record: state.lock_record ? 1 : 0,
          sort: state.sort ?? 0,
          skip_criteria: state.skip_criteria ? JSON.stringify(state.skip_criteria) : null
        })

        for (const groupDef of state.owner_groups ?? []) {
          const groupId = randomUUID()
          await db('nivaro_pipeline_owner_groups').insert({
            id: groupId,
            template: templateId,
            state: stateId,
            name: groupDef.name ?? null,
            filters: groupDef.filters ? JSON.stringify(groupDef.filters) : null,
            is_default: groupDef.is_default ? 1 : 0,
            sort: groupDef.sort ?? 0
          })

          for (const email of groupDef.users ?? []) {
            const user = await whereEqualsCi(db('nivaro_users'), db, 'email', email).first()
            if (!user) continue
            try {
              await db('nivaro_pipeline_owner_group_users').insert({
                group: groupId,
                user: user.id
              })
            } catch {
              // Duplicate (group, user) — ignore.
            }
          }
        }
      }

      // Bindings + dimensions (look up nothing; collection names are portable).
      for (const bindingDef of body.pipeline.bindings ?? []) {
        if (!bindingDef.collection?.trim()) continue
        const [insertedBindingId] = await db('nivaro_workflow_bindings')
          .insert({
            template: templateId,
            collection: bindingDef.collection.trim(),
            state_field: bindingDef.state_field ?? null
          })
          .returning('id')
        const bindingId =
          typeof insertedBindingId === 'object' ? insertedBindingId.id : insertedBindingId

        for (const dim of bindingDef.dimensions ?? []) {
          if (!dim.field?.trim() || !dim.label?.trim()) continue
          await db('nivaro_pipeline_owner_dimensions').insert({
            binding: bindingId,
            field: dim.field.trim(),
            label: dim.label.trim(),
            sort: dim.sort ?? 0,
            is_row_axis: dim.is_row_axis ? 1 : 0
          })
        }
      }

      const ownerCols = {
        require_owner: await hasColumn('nivaro_workflow_transitions', 'require_owner'),
        allow_creator: await hasColumn('nivaro_workflow_transitions', 'allow_creator'),
        open_when: await hasColumn('nivaro_workflow_transitions', 'open_when')
      }
      for (const tx of body.pipeline.transitions ?? []) {
        const toStateId = keyToId.get(tx.to_state)
        if (!toStateId) continue
        const fromStateId = tx.from_state ? (keyToId.get(tx.from_state) ?? null) : null
        // An unusable open_when — or one naming a step the document does not
        // have — is dropped (the move stays owner-only); none without require_owner.
        let openWhen = tx.require_owner
          ? normalizeOpenWhen(tx.open_when ?? null)
          : { value: null as string | null }
        // Step keys rewritten to the document's exact keys, as a save does.
        if (openWhen.value) {
          const canon = canonicalizeOpenWhenStates(openWhen.value, new Set(keyToId.keys()))
          openWhen = canon.unknown.length > 0 ? { value: null } : { value: canon.value }
        }
        await db('nivaro_workflow_transitions').insert({
          id: randomUUID(),
          template: templateId,
          from_state: fromStateId,
          to_state: toStateId,
          label: tx.label,
          color: tx.color ?? null,
          required_roles: toJsonStr(tx.required_roles),
          actions: toJsonStr(tx.actions),
          sort: tx.sort ?? 0,
          group_label: tx.group_label?.trim() || null,
          condition_rules: toJsonStr(tx.condition_rules),
          ...(ownerCols.require_owner ? { require_owner: tx.require_owner ? 1 : 0 } : {}),
          ...(ownerCols.allow_creator ? { allow_creator: tx.allow_creator ? 1 : 0 } : {}),
          ...(ownerCols.open_when && openWhen.value ? { open_when: openWhen.value } : {})
        })
      }

      await logActivity({
        action: 'create',
        collection: 'nivaro_workflow_templates',
        item: templateId,
        user: req.user?.id,
        req,
        comment: 'imported'
      })
      return reply.code(201).send({ data: { id: templateId, name: body.pipeline.name } })
    } catch (err) {
      app.log.error({ err }, 'Pipeline import failed')
      return reply.code(500).send({ error: 'Import failed' })
    }
  })
}

// ─── Transition label references (#834) ───────────────────────────────────

type LabelReference = {
  kind: 'bulk_action' | 'bulk_recipe' | 'flow_condition'
  id: string
  /** Where it lives — the collection for actions/recipes, the flow for ops. */
  scope: string
  name: string
  /** One line for the confirm dialog and the activity comment. */
  description: string
  rewritten?: boolean
}

function parseLoose<T>(raw: unknown): T | null {
  if (raw == null) return null
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/** Every stored configuration that names a transition by its LABEL on the
 *  collections this template is bound to. Each lookup is independent and
 *  best-effort — a table this deployment lacks contributes nothing. */
async function findTransitionLabelReferences(
  templateId: string,
  label: string
): Promise<LabelReference[]> {
  const refs: LabelReference[] = []
  const bound = (await db('nivaro_workflow_bindings')
    .where({ template: templateId })
    .pluck('collection')) as string[]
  if (bound.length > 0) {
    try {
      const actions = (await db('nivaro_bulk_actions')
        .whereIn('collection', bound)
        .where({ kind: 'transition' })
        .select('id', 'collection', 'label', 'key', 'config')) as Array<Record<string, unknown>>
      for (const a of actions) {
        const cfg = parseLoose<{ transition_label?: unknown }>(a.config)
        if (String(cfg?.transition_label ?? '') !== label) continue
        refs.push({
          kind: 'bulk_action',
          id: String(a.id),
          scope: String(a.collection),
          name: String(a.label ?? a.key),
          description: `bulk action "${String(a.label ?? a.key)}" on ${String(a.collection)}`
        })
      }
    } catch {
      /* table absent on this deployment */
    }
    try {
      const recipes = (await db('nivaro_bulk_recipes')
        .whereIn('collection', bound)
        .where({ action_type: 'transition' })
        .select('id', 'collection', 'name', 'config')) as Array<Record<string, unknown>>
      for (const r of recipes) {
        const cfg = parseLoose<{ transition_label?: unknown }>(r.config)
        if (String(cfg?.transition_label ?? '') !== label) continue
        refs.push({
          kind: 'bulk_recipe',
          id: String(r.id),
          scope: String(r.collection),
          name: String(r.name),
          description: `recipe "${String(r.name)}" on ${String(r.collection)}`
        })
      }
    } catch {
      /* table absent */
    }
  }
  try {
    const ops = (await db('nivaro_flow_operations as o')
      .join('nivaro_flows as f', 'f.id', 'o.flow')
      .where('o.type', 'condition')
      .where('o.options', 'like', '%transition_label%')
      .select('o.id', 'o.name', 'o.options', 'f.name as flow_name')) as Array<
      Record<string, unknown>
    >
    for (const o of ops) {
      const opts = parseLoose<{ field?: unknown; operator?: unknown; value?: unknown }>(o.options)
      if (!opts || !/(^|\.)transition_label$/.test(String(opts.field ?? ''))) continue
      const operator = String(opts.operator ?? 'eq')
      const value = String(opts.value ?? '')
      const names =
        operator === 'in' || operator === 'notIn' ? value.split(',').map((v) => v.trim()) : [value]
      if (!names.includes(label)) continue
      refs.push({
        kind: 'flow_condition',
        id: String(o.id),
        scope: String(o.flow_name),
        name: String(o.name),
        description: `flow "${String(o.flow_name)}" condition "${String(o.name)}"`
      })
    }
  } catch {
    /* table absent */
  }
  return refs
}

/** Point every reference at the new label. Each rewrite is its own
 *  statement; one that fails is reported unrewritten, the rest still land. */
async function rewriteTransitionLabelReferences(
  refs: LabelReference[],
  from: string,
  to: string
): Promise<LabelReference[]> {
  const out: LabelReference[] = []
  for (const ref of refs) {
    let rewritten = false
    try {
      if (ref.kind === 'bulk_action' || ref.kind === 'bulk_recipe') {
        const table = ref.kind === 'bulk_action' ? 'nivaro_bulk_actions' : 'nivaro_bulk_recipes'
        const row = (await db(table).where({ id: ref.id }).first('config')) as
          | { config?: unknown }
          | undefined
        const cfg = parseLoose<Record<string, unknown>>(row?.config) ?? {}
        if (String(cfg.transition_label ?? '') === from) {
          cfg.transition_label = to
          await db(table)
            .where({ id: ref.id })
            .update({ config: JSON.stringify(cfg) })
          rewritten = true
        }
      } else {
        const row = (await db('nivaro_flow_operations').where({ id: ref.id }).first('options')) as
          | { options?: unknown }
          | undefined
        const opts = parseLoose<Record<string, unknown>>(row?.options) ?? {}
        const operator = String(opts.operator ?? 'eq')
        if (operator === 'in' || operator === 'notIn') {
          // Keep the author's spacing ("a, b") — the evaluator trims each
          // entry, so only the matching token changes.
          const parts = String(opts.value ?? '').split(',')
          if (parts.some((v) => v.trim() === from)) {
            opts.value = parts.map((v) => (v.trim() === from ? v.replace(from, to) : v)).join(',')
            rewritten = true
          }
        } else if (String(opts.value ?? '') === from) {
          opts.value = to
          rewritten = true
        }
        if (rewritten)
          await db('nivaro_flow_operations')
            .where({ id: ref.id })
            .update({ options: JSON.stringify(opts) })
      }
    } catch {
      rewritten = false
    }
    out.push({ ...ref, rewritten })
  }
  return out
}
