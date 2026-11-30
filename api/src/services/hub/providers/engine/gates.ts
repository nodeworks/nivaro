import { db } from '../../../../db/index.js'
import { isAppOwner } from '../../apps.js'
import {
  type ChecklistClaim,
  ChecklistError,
  checklistFor,
  checklistGate
} from '../../changes/checklist.js'
import { locationCertsInUse } from '../../location/domain-certs.js'
import { locationBuildSource } from '../../location/store.js'
import { moveOpenRefusal } from '../../move-open.js'
import { envPolicy } from '../../owner-access.js'
import { archivedRefusal } from '../../releases/archived.js'
import { freezeRefusal } from '../../releases/freeze.js'
import { RENEW_DAYS_DEFAULT, renewDaysOf } from '../renewal-window.js'
import {
  appAllowedConnections,
  type HubConnectionRow,
  type HubResourceRow,
  readResource
} from '../store.js'
import type { ResourceScope, ResourceTypeSpec } from '../types.js'
import { typeAllowsScope } from '../types.js'
import {
  type ChangeGate,
  type ChangeOrigin,
  type HubActor,
  type PlanAction,
  RESOURCE_CHANGE_CODES,
  type ResourceChangeCode,
  ResourceChangeError
} from './contract.js'

/**
 * Hub provider changes: who may change what, and what may stop a change now. Every gate is the
 * Hub's existing one, reused — never a second copy:
 *
 *  - shared scope (and any shared resource or shared type): Hub admins only (SHARED_ADMIN_ONLY);
 *  - app scope: Hub admins, or an owner of the app (nivaro_hub_app_owners) through a connection on
 *    the app's allowed list (CONNECTION_NOT_ALLOWED) — judged BEFORE any provider call;
 *  - production: THE production rule (owner-access envPolicy, unreadable = production) and the
 *    app's owners_deploy_production switch (PRODUCTION_ADMIN_ONLY);
 *  - an open move of the environment (move-open.ts, MOVE_OPEN);
 *  - freezes and deploy windows (releases/freeze.ts freezeRefusal, action `resource_change`,
 *    judged for the environment so production-only windows apply; it also refuses a retired app,
 *    ENV_ARCHIVED). A shared change names no app: only Hub-wide freezes stop it;
 *  - the pre-deploy checklist of a production environment (changes/checklist.ts, action
 *    `resource_change`, one checklist per change: version `resource-change-<changeId>`), claimed
 *    when the run starts and linked as run kind `resource`.
 * Each read that fails answers the gate's own fail-closed code (FREEZE_UNKNOWN, MOVE_UNKNOWN,
 * CHECKLIST_UNKNOWN).
 */

export interface AccessInput {
  connection: HubConnectionRow
  scope: ResourceScope
  appId: number | null
  environmentId: number | null
  types: ResourceTypeSpec[]
  rows: HubResourceRow[]
  /**
   * The run that carries this change (judged by `judgeOrigin` before any provider call), and the
   * request's own ops (the same list at plan and at start/resume). A promotion or retirement may
   * act for an owner on THIS app's existing managed resources through a connection the app's
   * allowed list does not name — the grant is per resource, never the whole connection. Any op
   * that does not name an existing resource (create, adopt) still needs the allowed list.
   */
  carriedBy?: ChangeOrigin['kind'] | null
  requestOps?: ReadonlyArray<{ action: string; resourceId?: number | null }>
}

export interface AccessAnswer {
  app: { id: number; key: string } | null
  env: { id: number; key: string } | null
  /** Production per THE rule (null for a change with no environment). */
  production: boolean | null
  /**
   * True when an owner passed only through the carried per-resource grant (the connection is not
   * on the app's allowed list). The planned ops must then stay on those resources:
   * `assertCarriedGrantOps` after the adapter has planned, and again at start/resume.
   */
  viaCarriedGrant?: boolean
}

/** Actions that only touch a resource the Hub already manages. */
const ON_EXISTING: ReadonlySet<string> = new Set(['update', 'delete', 'reapply', 'accept'])

const refuse = (code: ResourceChangeCode, message: string, details?: Record<string, unknown>) =>
  new ResourceChangeError(code, message, details)

/** Throws the first access refusal; answers the app / environment the change is for. */
export async function judgeAccess(input: AccessInput, actor: HubActor): Promise<AccessAnswer> {
  const { connection, scope, rows, types } = input
  const sharedTouched =
    scope === 'shared' ||
    rows.some((r) => r.scope === 'shared') ||
    types.some((t) => typeAllowsScope(t, 'shared') && !typeAllowsScope(t, scope))
  // Gap G-E: the Hub's own renewal of a shared registrar domain acts for the person who made it
  // (never as an administrator): one resource, judged again by judgeOrigin.
  const renewalOfShared =
    input.carriedBy === 'renewal' &&
    scope === 'shared' &&
    types.length > 0 &&
    types.every((t) => RENEWABLE_SHARED_TYPES.includes(t.key)) &&
    rows.every((r) => RENEWABLE_SHARED_TYPES.includes(r.type))
  if (sharedTouched && !actor.isAdmin && !renewalOfShared)
    throw refuse(
      'SHARED_ADMIN_ONLY',
      'Shared resources (networks, hosted zones, organisation settings) are changed by Hub administrators only.'
    )
  if (connection.status === 'disabled')
    throw refuse(
      'CONNECTION_DISABLED',
      'This connection is disabled — a Hub administrator can turn it back on.'
    )
  for (const t of types)
    if (!typeAllowsScope(t, scope))
      throw refuse(
        'INVALID_FIELDS',
        `${t.label} is a ${t.scope === 'shared' ? 'shared' : 'per-app'} resource type; plan it in ${t.scope === 'shared' ? 'the shared' : "an app's"} scope.`
      )
  for (const r of rows) {
    if (r.connection_id !== connection.id)
      throw refuse('INVALID_FIELDS', `Resource ${r.id} belongs to another connection.`)
    if (r.scope !== scope) throw refuse('INVALID_FIELDS', `Resource ${r.id} is not in this scope.`)
  }
  if (scope === 'shared') return { app: null, env: null, production: null }

  if (input.appId == null) throw refuse('INVALID_FIELDS', 'Name the app the resources belong to.')
  const app = (await db('nivaro_hub_apps').where({ id: input.appId }).first('id', 'key')) as
    | { id: number; key: string }
    | undefined
  if (!app) throw refuse('NOT_FOUND', 'No such app.')
  let env: { id: number; key: string } | null = null
  if (input.environmentId != null) {
    const e = (await db('nivaro_hub_environments')
      .where({ id: input.environmentId })
      .first('id', 'key', 'app_id')) as { id: number; key: string; app_id: number } | undefined
    if (!e || Number(e.app_id) !== Number(app.id))
      throw refuse('INVALID_FIELDS', 'That environment does not belong to this app.')
    env = { id: Number(e.id), key: String(e.key) }
  }
  for (const r of rows) {
    if (r.app_id !== Number(app.id))
      throw refuse('INVALID_FIELDS', `Resource ${r.id} belongs to another app.`)
    if ((r.environment_id ?? null) !== (env?.id ?? null))
      throw refuse('INVALID_FIELDS', `Resource ${r.id} belongs to another environment of this app.`)
  }
  let viaCarriedGrant = false
  if (!actor.isAdmin) {
    if (!(await isAppOwner(Number(app.id), actor.id)))
      throw refuse(
        'ADMIN_ONLY',
        "Only Hub administrators and this app's owners can change its resources."
      )
    const ops = input.requestOps ?? []
    const rowIds = new Set(rows.map((r) => r.id))
    const carriedOnOwnResources =
      (input.carriedBy === 'promotion' || input.carriedBy === 'retirement') &&
      ops.length > 0 &&
      ops.every(
        (o) =>
          ON_EXISTING.has(o.action) &&
          typeof o.resourceId === 'number' &&
          o.resourceId > 0 &&
          rowIds.has(o.resourceId)
      )
    const allowed = await appAllowedConnections(Number(app.id))
    viaCarriedGrant = carriedOnOwnResources && !allowed.includes(connection.id)
    if (!carriedOnOwnResources && !allowed.includes(connection.id))
      throw refuse(
        'CONNECTION_NOT_ALLOWED',
        'This connection is not allowed for this app — a Hub administrator can allow it.'
      )
  }
  let production: boolean | null = null
  if (env) {
    let ownersMay = false
    try {
      const p = await envPolicy(env.id)
      production = p ? p.production : true
      ownersMay = p?.ownersDeployProduction ?? false
    } catch {
      production = true
    }
    if (production && !actor.isAdmin && !ownersMay)
      throw refuse(
        'PRODUCTION_ADMIN_ONLY',
        'Production resources are changed by Hub administrators on this app. A Hub administrator can let owners deploy production.'
      )
  }
  return { app: { id: Number(app.id), key: String(app.key) }, env, production, viaCarriedGrant }
}

/** The write refusal for an actor who may plan but never apply (MCP, View-as / run-as). */
export function assertMayWrite(actor: HubActor): void {
  if (actor.via === 'mcp')
    throw refuse(
      'HUB_WRITE_NOT_FOR_AGENTS',
      'Connected agents can list and plan resource changes; a person applies them.'
    )
  if (actor.via === 'view_as')
    throw refuse('DELEGATED_NO_WRITE', 'View-as and run-as never change resources.')
}

export interface ChangeGateInput {
  scope: ResourceScope
  appId: number | null
  environmentId: number | null
  production: boolean | null
  /** Task 11a: the Hub run carrying the change (already judged by judgeOrigin). */
  origin?: ChangeOrigin | null
}

export interface ChangeGateAnswer {
  gates: ChangeGate[]
  /** The first failing gate that stops a start (checklist excluded: judged when the run starts). */
  refusal: ResourceChangeError | null
  /** A production checklist applies (its run id is needed to start). */
  checklist: boolean
}

const known = (code: string): ResourceChangeCode | null =>
  code in RESOURCE_CHANGE_CODES ? (code as ResourceChangeCode) : null

/** Freezes / deploy windows / open move / checklist, as gate rows. Reads only. */
export async function judgeChangeGates(o: ChangeGateInput): Promise<ChangeGateAnswer> {
  const gates: ChangeGate[] = []
  let refusal: ResourceChangeError | null = null
  const fail = (code: string, message: string, details?: Record<string, unknown>) => {
    gates.push({ code, passed: false, message })
    if (!refusal) refusal = refuse(known(code) ?? 'FROZEN', message, details)
  }

  if (o.environmentId != null) {
    try {
      const move = await moveOpenRefusal({ envIds: [o.environmentId] })
      if (move) fail('MOVE_OPEN', move.message, { move_id: move.move_id })
      else
        gates.push({
          code: 'MOVE_OPEN',
          passed: true,
          message: 'No move of this environment is open.'
        })
    } catch {
      fail(
        'MOVE_UNKNOWN',
        'The Hub could not tell whether a move of this environment is open — try again.'
      )
    }
  }

  const origin = o.origin ?? null
  const appIds = o.appId != null ? [o.appId] : []
  const envOpt = o.environmentId != null ? { envId: o.environmentId } : {}
  let frozen: Awaited<ReturnType<typeof freezeRefusal>>
  if (
    origin?.kind === 'promotion' ||
    (origin?.kind === 'data' && (await dataRunIsRollbackLike(origin.runId)))
  ) {
    // The promotion judged its freezes and windows (a rollback is exempt from freezes); only a
    // retired app is refused here, as the promotion's own start refuses it. A Hub point-in-time
    // restore and a refresh / restore rollback are treated like a rollback the same way; an
    // instant refresh is not (it is judged below like any change).
    frozen = await archivedRefusal({ appIds, envId: o.environmentId ?? null })
  } else if (origin?.kind === 'retirement') {
    // As the retirement's own steps: action `retire` (no ENV_ARCHIVED), its own freeze left out.
    const own = retireSource(origin.retirementId)
    frozen = await freezeRefusal({
      appIds,
      action: 'retire',
      ...envOpt,
      ignoreSource: (source) => source === own
    })
  } else frozen = await freezeRefusal({ appIds, action: 'resource_change', ...envOpt })
  if (frozen) fail(frozen.code, frozen.message, { freeze: frozen.freeze })
  else
    gates.push({
      code: 'FROZEN',
      passed: true,
      message:
        origin?.kind === 'promotion'
          ? 'Part of a promotion: its freezes and deploy windows were judged when it started.'
          : origin?.kind === 'data'
            ? 'Part of a data run: a restore or a rollback is treated like a rollback; anything else was judged against freezes and deploy windows.'
            : 'No freeze or closed deploy window.'
    })

  let checklist = false
  // A carried change runs under its run's own checklist (promotion, creation, retirement).
  if (o.environmentId != null && o.production && !origin) {
    try {
      const { entries } = await checklistFor(
        { kind: 'environment', envId: o.environmentId },
        'resource_change'
      )
      const required = entries.filter((e) => e.required)
      if (required.length) {
        checklist = true
        gates.push({
          code: 'CHECKLIST_REQUIRED',
          passed: false,
          message: `This production change needs its pre-deploy checklist ticked first (${required.length} required item${required.length === 1 ? '' : 's'}).`
        })
      }
    } catch {
      fail(
        'CHECKLIST_UNKNOWN',
        'The Hub could not read the pre-deploy checklist — try again shortly.'
      )
    }
  }
  return { gates, refusal, checklist }
}

/** The checklist version one change is ticked for (the admin panel builds the same string). */
export const checklistVersionOf = (changeId: number) => `resource-change-${changeId}`

/** Claims the production checklist of this change (null = none applies). */
export async function claimResourceChecklist(
  environmentId: number,
  changeId: number,
  runId: unknown
): Promise<ChecklistClaim | null> {
  try {
    return await checklistGate({
      target: { kind: 'environment', envId: environmentId },
      action: 'resource_change',
      version: checklistVersionOf(changeId),
      runId
    })
  } catch (e) {
    if (e instanceof ChecklistError)
      throw refuse(known(e.code) ?? 'CHECKLIST_REQUIRED', e.message, e.extra ?? undefined)
    throw e
  }
}

// ── Task 11a: carried changes ──

/** The freeze source a retirement writes (lifecycle/retire-steps.ts retireFreezeSource). */
const retireSource = (id: number) => `retire:${id}`

const ORIGIN_ACTIONS: Record<ChangeOrigin['kind'], readonly PlanAction[]> = {
  promotion: ['adopt', 'update'],
  creation: ['create', 'adopt', 'update'],
  retirement: ['delete'],
  renewal: ['reapply', 'update'],
  // Narrowed by the build's status in judgeOrigin: running = the first three, removing = delete.
  location: ['create', 'adopt', 'update', 'delete'],
  // Narrowed in judgeOrigin: writes only while the run runs, deletes only of what it listed.
  data: ['create', 'adopt', 'update', 'delete']
}

/** A restore, its rollback or a refresh rollback (freeze-exempt like a rollback); not a refresh. */
async function dataRunIsRollbackLike(runId: number): Promise<boolean> {
  const r = (await db('nivaro_hub_data_runs')
    .where({ id: Number(runId) })
    .first('kind')) as { kind: string } | undefined
  return !!r && ['pitr', 'pitr_rollback', 'refresh_rollback'].includes(String(r.kind))
}

/** The data run kinds that may carry provider changes (services/hub/data). */
const DATA_ORIGIN_RUNS: readonly string[] = [
  'refresh',
  'refresh_rollback',
  'pitr',
  'pitr_rollback',
  // hubx failover: standby set up / re-seed / removal, failover, drill
  'standby',
  'standby_remove',
  'failover',
  'failover_drill'
]

function idList(v: unknown): Set<number> {
  const out = new Set<number>()
  if (Array.isArray(v)) for (const x of v) if (Number.isSafeInteger(Number(x))) out.add(Number(x))
  return out
}

/**
 * hubx neon: what a data run may do to its app's resources. The run's own row decides, re-read at
 * every plan, start and resume: writes (create / adopt / update) only while it is `running` and
 * only on this environment, an update only of a resource the run made or adopted (`made`), a
 * delete only of a resource the run listed (`made` or `retire`), also after it ended.
 */
async function judgeDataOrigin(
  runId: number,
  c: {
    appId: number | null
    environmentId: number | null
    actions: PlanAction[]
    resourceIds?: ReadonlyArray<number | null | undefined>
    fieldKeys?: ReadonlyArray<string[]>
  },
  bad: (message: string) => ResourceChangeError
): Promise<void> {
  const r = (await db('nivaro_hub_data_runs')
    .where({ id: Number(runId) })
    .first('id', 'kind', 'status', 'environment_id', 'artifact')) as
    | Record<string, unknown>
    | undefined
  if (!r || !DATA_ORIGIN_RUNS.includes(String(r.kind)))
    throw bad('The data run this change belongs to is gone.')
  const env = (await db('nivaro_hub_environments')
    .where({ id: Number(r.environment_id) })
    .first('app_id')) as { app_id: unknown } | undefined
  if (!env || Number(env.app_id) !== Number(c.appId))
    throw bad("A data run changes only its own app's resources.")
  if (c.environmentId != null && Number(c.environmentId) !== Number(r.environment_id))
    throw bad('A data run changes only its own environment.')
  let art: Record<string, unknown> = {}
  try {
    const raw = typeof r.artifact === 'string' ? JSON.parse(r.artifact) : r.artifact
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) art = raw as Record<string, unknown>
  } catch {
    art = {}
  }
  const made = idList((art.made as { resources?: unknown } | undefined)?.resources)
  const retire = idList((art.retire as { resources?: unknown } | undefined)?.resources)
  // hubx failover (ruling F6): resources Hub code listed for an UPDATE only (the replica it
  // promotes, the names it points elsewhere, the login it locks out) — never a delete.
  const touch = idList((art.touch as { resources?: unknown } | undefined)?.resources)
  const ids = c.resourceIds ?? []
  const isListed = (i: number) =>
    ids[i] != null && (made.has(Number(ids[i])) || retire.has(Number(ids[i])))
  for (const [i, a] of c.actions.entries()) {
    if (a === 'delete') {
      if (!isListed(i)) throw bad('A data run deletes only the resources it listed.')
      continue
    }
    // The one update a removal needs: deletion protection off on an RDS instance it deletes next
    // (the planned op is judged too: rds is the only type with that field).
    const keys = c.fieldKeys?.[i] ?? []
    if (a === 'update' && keys.length === 1 && keys[0] === 'deletion_protection' && isListed(i))
      continue
    if (String(r.status) !== 'running')
      throw bad('The data run this change belongs to is not running.')
    if (c.environmentId == null)
      throw bad("A data run makes resources only in its own environment's scope.")
    if (
      a === 'update' &&
      (ids[i] == null || (!made.has(Number(ids[i])) && !touch.has(Number(ids[i]))))
    )
      throw bad('A data run updates only the resources it made or adopted.')
  }
}

/**
 * hubx neon (security): a create that COPIES a database — an RDS instance restored from another
 * (`restore_from`) or a Neon branch made from a parent — reads everything in its source. The
 * source must be a managed resource of the same connection, app AND environment as the change
 * (production restores only itself), or the source a Hub data run carrying the change declared
 * in its own stored plan (`copy_source_row`, written by Hub code; never a request field). A Neon
 * parent is resolved to its managed branch row (empty = the project's primary branch); a parent
 * the Hub does not manage is refused. A branch of a project made in the same change has no data.
 */
export async function copySourceRefusal(o: {
  type: string
  fields: Record<string, unknown>
  rowsById: Map<number, HubResourceRow>
  peers: HubResourceRow[]
  appId: number | null
  envId: number | null
  origin: ChangeOrigin | null
  /**
   * Review: an UPDATE that copies another branch's data into this one — a branch's
   * `resetFromParent` — is judged too: the branch row being reset (its Neon parent is the source).
   */
  resetOf?: HubResourceRow | null
}): Promise<{ field: string; message: string } | null> {
  // Only a create copies an RDS instance (restore_from is create-only); an update of a restored
  // instance (deletion protection, size) copies nothing.
  if (o.resetOf && o.type !== 'neon.branch') return null
  let field: string
  let source: HubResourceRow | null = null
  /** The project row a primary-branch copy reads (a data run may declare it). */
  let projectRow: number | null = null
  /** hubx failover: a replica's source region that disagrees with the judged row's. */
  let regionRefusal: { field: string; message: string } | null = null
  if (o.type === 'aws.rds_instance') {
    // hubx failover: a read replica (`replica_of`) copies its source in full, like a restore.
    const replica = o.fields.replica_of
    const v = replica != null && replica !== '' ? replica : o.fields.restore_from
    if (v == null || v === '') return null
    field = replica != null && replica !== '' ? 'replica_of' : 'restore_from'
    const id =
      typeof v === 'object' && v !== null
        ? Number((v as { resourceId?: unknown }).resourceId)
        : Number.NaN
    source = Number.isSafeInteger(id) && id > 0 ? (o.rowsById.get(id) ?? null) : null
    if (source?.type !== 'aws.rds_instance' || source.deleted_at)
      return { field, message: 'must point at an RDS instance the Hub manages' }
    // hubx failover (security review): the region the adapter reads the source in is the region
    // of the row judged here — `replica_source_region` (or, unset, the replica's own region) must
    // equal it; a source whose region the Hub does not know is refused.
    if (field === 'replica_of') {
      const sf = (source.observed?.fields ?? {}) as Record<string, unknown>
      const sd = (source.desired ?? {}) as Record<string, unknown>
      const rowRegion =
        typeof sf.region === 'string' && sf.region
          ? sf.region
          : typeof sd.region === 'string' && sd.region
            ? sd.region
            : null
      const asked =
        typeof o.fields.replica_source_region === 'string' && o.fields.replica_source_region
          ? o.fields.replica_source_region
          : typeof o.fields.region === 'string'
            ? o.fields.region
            : null
      if (!rowRegion || asked !== rowRegion)
        regionRefusal = {
          field: 'replica_source_region',
          message: rowRegion
            ? `must be ${rowRegion}, the region of the instance it copies`
            : 'cannot be judged: the Hub does not know the region of the instance to copy'
        }
    }
  } else if (o.type === 'neon.branch' && o.resetOf) {
    if (o.fields.resetFromParent !== true) return null
    field = 'resetFromParent'
    const row = o.resetOf
    const [proj] = String(row.external_id ?? '').split('/')
    const parent = row.observed?.fields?.parent
    if (typeof parent !== 'string' || !parent || !proj)
      return { field, message: 'resets from a parent branch the Hub does not know' }
    source =
      o.peers.find(
        (r) => r.type === 'neon.branch' && !r.deleted_at && r.external_id === `${proj}/${parent}`
      ) ?? null
  } else if (o.type === 'neon.branch') {
    field = 'parent'
    const p = o.fields.project
    const pid =
      typeof p === 'object' && p !== null
        ? Number((p as { resourceId?: unknown }).resourceId)
        : Number.NaN
    if (!Number.isSafeInteger(pid) || pid < 0) return null // a project made in this change
    const project = o.rowsById.get(pid)
    if (!project?.external_id)
      return { field: 'project', message: 'must be a Neon project the Hub manages' }
    projectRow = project.id
    const prefix = `${project.external_id}/`
    const branches = o.peers.filter(
      (r) =>
        r.type === 'neon.branch' && !r.deleted_at && String(r.external_id ?? '').startsWith(prefix)
    )
    const parent = typeof o.fields.parent === 'string' ? o.fields.parent.trim() : ''
    source = parent
      ? (branches.find((r) => r.external_id === `${prefix}${parent}`) ??
        branches.find((r) => r.observed?.fields?.name === parent) ??
        null)
      : (branches.find((r) => r.observed?.fields?.default === true) ?? null)
  } else return null
  const own =
    !!source &&
    o.envId != null &&
    source.scope === 'app' &&
    source.app_id === o.appId &&
    source.environment_id === o.envId
  if (own) return regionRefusal
  if (o.origin?.kind === 'data') {
    const r = (await db('nivaro_hub_data_runs')
      .where({ id: Number(o.origin.runId) })
      .first('plan', 'environment_id')) as { plan: unknown; environment_id: unknown } | undefined
    let declared: number | null = null
    try {
      const plan = typeof r?.plan === 'string' ? JSON.parse(r.plan) : r?.plan
      const n = Number((plan as { copy_source_row?: unknown } | null)?.copy_source_row)
      declared = Number.isSafeInteger(n) && n > 0 ? n : null
    } catch {
      declared = null
    }
    // An RDS restore copies a WHOLE instance: only ever the environment's own (no declared
    // exception — review). A Neon branch may copy the source a refresh declared.
    if (
      o.type === 'neon.branch' &&
      declared != null &&
      Number(r?.environment_id) === o.envId &&
      (source?.id === declared ||
        (o.type === 'neon.branch' && !o.fields.parent && projectRow === declared))
    )
      return null
  }
  return {
    field,
    message: source
      ? 'copies a database of another app or environment: a copy may only read this environment’s own database'
      : 'must name a branch the Hub manages in this environment (empty = the project’s primary branch)'
  }
}

/** What a running location build may do to the shared resources it carries. */
const LOCATION_BUILD_ACTIONS: readonly PlanAction[] = ['create', 'adopt', 'update']

/** The type whose deletion protection a location removal may turn off before deleting it. */
const LOCATION_PROTECTED_TYPE = 'aws.rds_instance'

/** Task 43: the types a renewal origin may re-apply (each plans a `renew` op in its window). */
export const RENEWABLE_TYPES: readonly string[] = Object.freeze(['acme.certificate'])

/**
 * Hub auto-renew of a registrar domain (gap G-E): shared-scope types a renewal origin may renew
 * with ONE `update` carrying exactly `{renew: true}` (the type's own one-shot trigger). The domain
 * must have `hub_auto_renew` on and end within `renew_days_before` (default 30, 7–60).
 */
export const RENEWABLE_SHARED_TYPES: readonly string[] = Object.freeze(['namecheap.domain'])
export { RENEW_DAYS_DEFAULT, renewDaysOf }

/**
 * Throws ORIGIN_INVALID unless `origin` is a run that may carry this change NOW: the right kind of
 * operations, the same app (and environment), and the run itself still going. Judged at every
 * plan, start (re-plan) and resume, so an exception never outlives its run.
 */
export async function judgeOrigin(
  origin: ChangeOrigin,
  c: {
    scope: ResourceScope
    appId: number | null
    environmentId: number | null
    actions: PlanAction[]
    /** The request ops' resource ids (Task 43: a renewal names exactly one). */
    resourceIds?: ReadonlyArray<number | null | undefined>
    /** The request ops' field keys (a shared-domain renewal names exactly `renew`). */
    fieldKeys?: ReadonlyArray<string[]>
    /** The clock (tests). */
    now?: number
  }
): Promise<void> {
  const bad = (message: string) => refuse('ORIGIN_INVALID', message)
  const allowed = ORIGIN_ACTIONS[origin?.kind as ChangeOrigin['kind']]
  if (!allowed) throw bad('Unknown carrier of this change.')
  if (origin.kind === 'renewal' && c.scope === 'shared') {
    const id = Number(origin.resourceId)
    const ids = c.resourceIds ?? []
    const keys = c.fieldKeys ?? []
    if (
      c.actions.length !== 1 ||
      c.actions[0] !== 'update' ||
      ids.length !== 1 ||
      Number(ids[0]) !== id ||
      keys.length !== 1 ||
      keys[0].length !== 1 ||
      keys[0][0] !== 'renew'
    )
      throw bad('A renewal renews the one resource it is for, and does nothing else.')
    const r = await readResource(id)
    if (
      !r ||
      r.deleted_at ||
      !r.external_id ||
      r.scope !== 'shared' ||
      !RENEWABLE_SHARED_TYPES.includes(r.type)
    )
      throw bad('The resource this renewal is for is not a renewable shared resource.')
    if (r.desired?.hub_auto_renew !== true) throw bad('Hub auto-renew is off for this resource.')
    const ends = Date.parse(String(r.observed?.fields?.expires_at ?? ''))
    const now = c.now ?? Date.now()
    if (!Number.isFinite(ends) || ends - now > renewDaysOf(r.desired) * 86_400_000)
      throw bad('This resource is not inside its renewal window.')
    return
  }
  if (origin.kind === 'location') {
    // The Hub's own deploy-location build: Hub-owned (shared) resources only, re-read at every
    // plan, start and resume so the exception ends with the build's running or removing state.
    if (c.scope !== 'shared')
      throw bad("A location build changes only the Hub's own shared resources.")
    if (!c.actions.length) throw bad('A location build change must do something.')
    const b = await locationBuildParts(origin.buildId)
    const ids = c.resourceIds ?? []
    if (b && MACHINE_RUN_KINDS.has(b.kind)) {
      if (b.status !== 'running')
        throw bad('The machine run this change belongs to is not running.')
      const fields = MACHINE_RUN_FIELDS[b.kind] ?? []
      for (const [i, a] of c.actions.entries()) {
        if (a === 'create' && b.kind === 'machine_replace') continue
        if (
          a === 'delete' &&
          b.kind === 'machine_replace' &&
          ids[i] != null &&
          b.own.has(Number(ids[i]))
        )
          continue
        if (
          a === 'update' &&
          ids[i] != null &&
          b.own.has(Number(ids[i])) &&
          (c.fieldKeys?.[i] ?? []).every((k) => fields.includes(k))
        )
          continue
        throw bad('A machine run changes only its own machine, address and target group.')
      }
      return
    }
    if (b?.status === 'running') {
      const wrong = c.actions.find((a) => !LOCATION_BUILD_ACTIONS.includes(a))
      if (wrong) throw bad(`A running location build cannot ${wrong} resources.`)
      // An update names a part this build made or adopted, never another shared resource.
      const touched = new Set([...b.own, ...b.adopted])
      if (
        c.actions.some((a, i) => a === 'update' && (ids[i] == null || !touched.has(Number(ids[i]))))
      )
        throw bad('A location build updates only the parts it made or adopted.')
      return
    }
    if (b?.status === 'removing') {
      // What the build made, never what it adopted (an adopted network or zone outlives it).
      if (ids.length !== c.actions.length || ids.some((x) => x == null || !b.own.has(Number(x))))
        throw bad('Removing a location deletes only the resources its build made.')
      // The one update a removal makes: deletion protection off on the build's own RDS instance
      // (on by default), so its delete can run. The planned op is judged too (assertLocationOps).
      for (const [i, a] of c.actions.entries()) {
        if (a === 'delete') continue
        const keys = c.fieldKeys?.[i] ?? []
        if (a !== 'update' || keys.length !== 1 || keys[0] !== 'deletion_protection')
          throw bad('Removing a location only deletes resources.')
        if ((await readResource(Number(ids[i])))?.type !== LOCATION_PROTECTED_TYPE)
          throw bad('Removing a location only deletes resources.')
      }
      return
    }
    throw bad('The location build this change belongs to is not running or being removed.')
  }
  if (c.scope !== 'app' || c.appId == null)
    throw bad("A change carried by a Hub run belongs to one app's resources.")
  const wrong = c.actions.find((a) => !allowed.includes(a))
  if (!c.actions.length || wrong)
    throw bad(
      origin.kind === 'retirement'
        ? 'A retirement only deletes resources.'
        : `A ${origin.kind} cannot ${wrong ?? 'do that to'} resources.`
    )
  if (origin.kind === 'renewal') {
    const id = Number(origin.resourceId)
    const ids = c.resourceIds ?? []
    // A certificate is re-applied; only a shared domain renews through its own `update` trigger.
    if (c.actions.some((a) => a !== 'reapply'))
      throw bad('A renewal re-applies only the resource it renews.')
    if (!ids.length || ids.some((x) => Number(x) !== id))
      throw bad('A renewal re-applies only the resource it renews.')
    const r = (await db('nivaro_hub_resources')
      .where({ id })
      .whereNull('deleted_at')
      .first('id', 'type', 'app_id', 'environment_id', 'external_id')) as
      | Record<string, unknown>
      | undefined
    if (
      !r?.external_id ||
      !RENEWABLE_TYPES.includes(String(r.type)) ||
      Number(r.app_id) !== Number(c.appId) ||
      (r.environment_id == null ? null : Number(r.environment_id)) !==
        (c.environmentId == null ? null : Number(c.environmentId))
    )
      throw bad('The resource this renewal is for is not a renewable resource of this app.')
    return
  }
  if (origin.kind === 'data') {
    await judgeDataOrigin(origin.runId, c, bad)
    return
  }
  if (origin.kind === 'promotion') {
    // The environment's own resources, or the app's (an app-level workflow / project the
    // environment's component deploys through).
    const d = (await db('nivaro_hub_deploys')
      .where({ id: Number(origin.deployId) })
      .first('id', 'status', 'kind', 'environment_id', 'app_id')) as
      | Record<string, unknown>
      | undefined
    if (
      !d ||
      String(d.status) !== 'running' ||
      !['promote', 'rollback'].includes(String(d.kind)) ||
      Number(d.app_id) !== Number(c.appId) ||
      (c.environmentId != null && Number(d.environment_id) !== Number(c.environmentId))
    )
      throw bad('The promotion this change belongs to is not running on this environment.')
    return
  }
  if (origin.kind === 'creation') {
    const r = (await db('nivaro_hub_creations')
      .where({ id: Number(origin.creationId) })
      .first('id', 'status', 'environment_id', 'app_id')) as Record<string, unknown> | undefined
    if (
      !r ||
      String(r.status) !== 'running' ||
      (c.environmentId != null && Number(r.environment_id) !== Number(c.environmentId)) ||
      Number(r.app_id) !== Number(c.appId)
    )
      throw bad('The creation this change belongs to is not running for this environment.')
    return
  }
  const r = (await db('nivaro_hub_retirements')
    .where({ id: Number(origin.retirementId) })
    .first('id', 'status', 'step', 'app_id', 'steps')) as Record<string, unknown> | undefined
  let steps: Array<{ key?: unknown; state?: unknown }> = []
  try {
    const raw = typeof r?.steps === 'string' ? JSON.parse(r.steps) : r?.steps
    if (Array.isArray(raw)) steps = raw
  } catch {
    steps = []
  }
  const remove = steps.find((s) => s?.key === 'remove')
  if (
    !r ||
    String(r.status) !== 'running' ||
    String(r.step ?? '') !== 'remove' ||
    remove?.state !== 'running' ||
    Number(r.app_id) !== Number(c.appId)
  )
    throw bad("The retirement this change belongs to is not removing this app's resources now.")
}

/**
 * Task 11a: Hub records outside the resource table that still use resources a change deletes.
 * A database server linked to an `aws.rds_instance` (nivaro_hub_db_servers.resource_id) holding a
 * database of ANOTHER app (or of no environment) stops the delete (SHARED_IN_USE, never
 * overridable); the change's own app's databases go with it (a delete is destructive and
 * typed-confirmed; RDS takes a final snapshot). Fails closed: a read that fails blocks.
 */
export async function hubRecordBlockers(
  deleted: HubResourceRow[],
  appId: number | null
): Promise<Array<{ code: string; message: string }>> {
  const out: Array<{ code: string; message: string }> = []
  // Full domains: a deploy location's certificate for another domain (and its place on the
  // listener) stays while an environment on the location uses a name in that domain.
  const certs = deleted.filter(
    (r) => r.type === 'aws.acm_certificate' || r.type === 'aws.listener_certificate'
  )
  if (certs.length)
    for (const message of await locationCertsInUse(certs.map((r) => r.id)))
      out.push({ code: 'SHARED_IN_USE', message })
  // Tasks 33 / 43: a Neon branch or project, or an Azure SQL server / database may be a database
  // server too (LINKABLE_SERVER_TYPES).
  const rds = deleted.filter((r) =>
    [
      'aws.rds_instance',
      'neon.branch',
      'neon.project',
      'azure.sql_server',
      'azure.sql_database'
    ].includes(r.type)
  )
  if (!rds.length) return out
  try {
    if (!(await db.schema.hasColumn('nivaro_hub_db_servers', 'resource_id'))) return []
    const servers = (await db('nivaro_hub_db_servers')
      .whereIn(
        'resource_id',
        rds.map((r) => r.id)
      )
      .select('id', 'name')) as Array<{ id: number; name: string }>
    for (const s of servers) {
      const dbIds = (
        (await db('nivaro_hub_databases').where({ server_id: s.id }).select('id')) as Array<{
          id: number
        }>
      ).map((x) => Number(x.id))
      if (!dbIds.length) continue
      const refs = dbIds.map((id) => `hub-db:${id}`)
      const envs = (await db('nivaro_hub_environments')
        .whereIn('db_ref', refs)
        .select('app_id', 'db_ref')) as Array<{ app_id: number; db_ref: string }>
      const owned = new Set(envs.map((e) => String(e.db_ref)))
      const foreign =
        refs.some((r) => !owned.has(r)) ||
        envs.some((e) => appId == null || Number(e.app_id) !== appId)
      if (foreign)
        out.push({
          code: 'SHARED_IN_USE',
          message: `Database server ${s.name} is this ${rds.every((r) => r.type === 'aws.rds_instance') ? 'RDS instance' : 'database resource'}, and it still holds databases of other apps (or of no environment). Move or drop them first.`
        })
    }
  } catch {
    out.push({
      code: 'SHARED_IN_USE',
      message:
        'The Hub could not read whether a database server still uses this RDS instance; try again.'
    })
  }
  return out
}

/**
 * Task 43: after the adapter has planned (and again at start/resume), a renewal may only renew:
 * every op is the adapter's `renew` update or nothing to do. Anything else (a reissue because the
 * names changed, a delete) is a person's change, refused ORIGIN_INVALID.
 */
export function assertRenewalOps(
  origin: ChangeOrigin | null | undefined,
  ops: ReadonlyArray<{ kind: string; action?: string }>
): void {
  if (origin?.kind !== 'renewal') return
  const real = ops.filter((o) => o.kind !== 'noop')
  if (!real.length || real.some((o) => o.kind !== 'update' || o.action !== 'renew'))
    throw refuse(
      'ORIGIN_INVALID',
      'An automatic renewal only renews: this resource has other changes waiting, so a person plans them.'
    )
}

/**
 * A location build's status and its parts: `own` = resources the build made (never one it
 * adopted), `adopted` = resources it took over. Null for a missing build.
 */
async function locationBuildParts(
  buildId: number
): Promise<{ status: string; kind: string; own: Set<number>; adopted: Set<number> } | null> {
  const b = await locationBuildSource(Number(buildId))
  if (!b) return null
  const adopted = new Set(b.made.adopted.map(Number).filter(Number.isInteger))
  const own = new Set(b.made_resource_ids.filter((id) => Number.isInteger(id) && !adopted.has(id)))
  return { status: b.status, kind: b.kind, own, adopted }
}

/**
 * loccost: what a running machine run (a resize, or a new machine) may do through the location
 * origin. Its row's `made.resources` lists exactly the parts it may touch at that step.
 *   resize          update its one instance (instance_type, running) or RDS (instance_class)
 *   machine_replace create a new aws.ec2_instance; update the location's elastic IP (instance) or
 *                   target group (targets); delete an instance listed as its own (the old box)
 * Nothing else: never a replace, never another type, never a part not listed.
 */
const MACHINE_RUN_KINDS: ReadonlySet<string> = new Set(['resize', 'machine_replace'])
const MACHINE_RUN_FIELDS: Record<string, readonly string[]> = {
  resize: ['instance_type', 'instance_class', 'running'],
  machine_replace: ['instance', 'targets']
}
const MACHINE_RUN_TYPES: Record<string, { create: string[]; update: string[]; delete: string[] }> =
  {
    resize: { create: [], update: ['aws.ec2_instance', 'aws.rds_instance'], delete: [] },
    machine_replace: {
      create: ['aws.ec2_instance'],
      update: ['aws.elastic_ip', 'aws.target_group'],
      delete: ['aws.ec2_instance']
    }
  }

/**
 * After the adapter has planned (and again at start/resume): a location build's change does only
 * what its build may. An adapter may plan a requested update as a `replace` (delete + make anew),
 * so the planned ops are judged, not only the request. While running: no planned delete, and a
 * replace only of a part the build made itself (an adopted part, or anything else, is never
 * deleted). While removing: every op is a delete of a part the build made, or deletion protection
 * turned off on its own RDS instance. ORIGIN_INVALID.
 */
export async function assertLocationOps(
  origin: ChangeOrigin | null | undefined,
  ops: ReadonlyArray<{
    kind: string
    resourceId: number | null
    type?: string
    changes?: ReadonlyArray<{ field: string; to?: unknown }>
  }>
): Promise<void> {
  if (origin?.kind !== 'location') return
  const b = await locationBuildParts(origin.buildId)
  const own = (o: { resourceId: number | null }) =>
    o.resourceId != null && !!b?.own.has(Number(o.resourceId))
  const real = ops.filter((o) => o.kind !== 'noop')
  if (b && MACHINE_RUN_KINDS.has(b.kind)) {
    // The planned ops (an adapter may plan an update as a replace): only the machine run's own.
    const allow = MACHINE_RUN_TYPES[b.kind]
    const fields = MACHINE_RUN_FIELDS[b.kind] ?? []
    const ok = (o: (typeof real)[number]) =>
      o.kind === 'create'
        ? allow.create.includes(String(o.type))
        : o.kind === 'delete'
          ? allow.delete.includes(String(o.type)) && own(o)
          : o.kind === 'update'
            ? allow.update.includes(String(o.type)) &&
              own(o) &&
              (o.changes ?? []).every((ch) => fields.includes(ch.field))
            : false
    if (b.status !== 'running' || !real.every(ok))
      throw refuse(
        'ORIGIN_INVALID',
        'A machine run changes only its own machine, address and target group; this change would do more.'
      )
    return
  }
  if (b?.status === 'running') {
    if (real.some((o) => o.kind === 'delete' || (o.kind === 'replace' && !own(o))))
      throw refuse(
        'ORIGIN_INVALID',
        'A location build may re-make only the parts it made itself; this change would delete something else.'
      )
    return
  }
  if (b?.status === 'removing') {
    // Deletes of made parts, or deletion protection turned OFF (and nothing else) on the build's
    // own RDS instance.
    const protectionOff = (o: (typeof real)[number]) =>
      o.kind === 'update' &&
      o.type === LOCATION_PROTECTED_TYPE &&
      !!o.changes?.length &&
      o.changes.every((ch) => ch.field === 'deletion_protection' && ch.to === false)
    // The protection update planned with other fields (drift at AWS, or a stored desired value
    // that differs): say which, so a person can settle them first.
    const drifted = real.find(
      (o) =>
        own(o) &&
        o.kind === 'update' &&
        o.type === LOCATION_PROTECTED_TYPE &&
        !!o.changes?.some((ch) => ch.field === 'deletion_protection' && ch.to === false) &&
        !protectionOff(o)
    )
    if (drifted)
      throw refuse(
        'ORIGIN_INVALID',
        `The RDS instance has other changes waiting (${(drifted.changes ?? [])
          .filter((ch) => ch.field !== 'deletion_protection')
          .map((ch) => ch.field)
          .join(', ')}): settle them before removing the location.`
      )
    if (real.some((o) => !own(o) || (o.kind !== 'delete' && !protectionOff(o))))
      throw refuse(
        'ORIGIN_INVALID',
        'Removing a location deletes only the resources its build made.'
      )
    return
  }
  throw refuse(
    'ORIGIN_INVALID',
    'The location build this change belongs to is not running or being removed.'
  )
}

/**
 * After the adapter has planned (and again at start/resume): a change that passed only through
 * the carried per-resource grant may not make anything new at the provider. Any planned create or
 * replace, or an op with no stored resource of this change, needs the app's allowed list.
 */
export function assertCarriedGrantOps(
  access: Pick<AccessAnswer, 'viaCarriedGrant'>,
  ops: ReadonlyArray<{ kind: string }>,
  resourceIds: ReadonlyArray<number | null>,
  rowIds: ReadonlySet<number>
): void {
  if (!access.viaCarriedGrant) return
  const bad = ops.some(
    (o, i) =>
      o.kind === 'create' ||
      o.kind === 'replace' ||
      resourceIds[i] == null ||
      !rowIds.has(Number(resourceIds[i]))
  )
  if (bad)
    throw refuse(
      'CONNECTION_NOT_ALLOWED',
      'This change would make something new through a connection this app is not allowed — a Hub administrator can allow it.'
    )
}
