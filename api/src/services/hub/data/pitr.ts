import { createHash, randomBytes } from 'node:crypto'
import { db } from '../../../db/index.js'
import type { HubDbConnection } from '../db/connection.js'
import { getServerRow, openAdminSecret } from '../db/servers.js'
import { moveOpenMessage, openMoveFor } from '../move-open.js'
import { defaultPromoteLock } from '../promote-lock.js'
import type { HubResourceRow } from '../providers/store.js'
import { appChannelFor } from './app-calls.js'
import {
  type Art,
  confirmSwitch,
  deleteListed,
  listed,
  liveProof,
  neonHost,
  neonPassword,
  refuseRetire,
  removeRecords,
  runActor,
  runChange,
  type Save,
  stepCheckCopy,
  stepNeonBranch,
  stepNeonPassword,
  stepRecords,
  stepRows,
  switchDatabase
} from './copy-switch.js'
import {
  type DbShape,
  type NeonShape,
  type RdsShape,
  readDbShape,
  recordsOnResource,
  switchRefusal
} from './db-shape.js'
import { assertNotBundled, type EnvData, envData, errText } from './env-db.js'
import { assertGate, readGate } from './gate.js'
import {
  type EnvHold,
  holdEnvs,
  type InstantDeps,
  switchBackBody,
  windowChecks
} from './instant-refresh.js'
import { type RefreshCheck, ROLLBACK_HOURS, setMaintenance } from './refresh.js'
import { type RunCtx, resumeDataRun, startDataRun } from './runner.js'
import { openRunFor, patchRun, readRun } from './runs.js'
import { DataError, type DataRun } from './types.js'

/**
 * hubx neon (idea #7): POINT-IN-TIME RESTORE — "restore this environment's database to <time>".
 *
 *   Neon  a new branch of the environment's own branch as it was at that time (within the
 *         project's history), with its own compute and a new password for the app's login.
 *   RDS   RestoreDBInstanceToPointInTime into a NEW instance (the network, size and protection of
 *         the old one; the master login restored with the data), waited for until available.
 *
 * Then the same switch as an instant refresh: Hub records for the copy (held), the environment's
 * Apply now with the record swapped in its lock, maintenance back. The old database and its
 * records are kept for the 24 h window: Roll back switches back and deletes the copy; at the end of
 * the window (or "Remove the old copy now") the old Neon records go (a restore's old branch is the
 * new one's parent, so Neon keeps it) and an RDS instance that belonged to this environment alone
 * is deleted (with RDS's final snapshot). Nothing of the old database is ever written.
 *
 * Production is allowed (it is the main use): admin only like every data route, the typed
 * environment key AND a typed reason. Freezes and deploy windows do not stop it (a restore is
 * treated like a rollback); an archived app, an open move or another data run do. Off until an
 * administrator turns restores on (Backups & data → Switches).
 */

export const PITR_NEON_STEPS = [
  { key: 'maintenance_on', label: 'Put the app in strict maintenance' },
  { key: 'branch', label: 'Make a Neon branch as the database was then' },
  { key: 'password', label: 'Give the copy’s login a password of its own' },
  { key: 'records', label: 'Record the copy and check it answers' },
  { key: 'switch', label: 'Switch the environment to the copy (Apply now)' },
  { key: 'maintenance_off', label: 'Put maintenance back as it was' },
  { key: 'verify', label: 'Check the environment answers' }
] as const

export const PITR_RDS_STEPS = [
  { key: 'maintenance_on', label: 'Put the app in strict maintenance' },
  { key: 'restore', label: 'Ask RDS for a new instance as the database was then' },
  { key: 'wait', label: 'Wait until the new instance is available' },
  { key: 'records', label: 'Record the copy and check it answers' },
  { key: 'switch', label: 'Switch the environment to the copy (Apply now)' },
  { key: 'maintenance_off', label: 'Put maintenance back as it was' },
  { key: 'verify', label: 'Check the environment answers' }
] as const

export const PITR_ROLLBACK_STEPS = [
  { key: 'switch_back', label: 'Switch back to the database it ran on (Apply now)' },
  { key: 'remove_copy', label: 'Delete the restored copy and its records' }
] as const

/** Hours a restore of RDS waits for the new instance before the step stops (resume waits on). */
const RDS_WAIT_MS = 3 * 60 * 60_000
const REASON_MIN = 8

export interface PitrDeps extends InstantDeps {
  /** The monthly figure of the instance a restore copies (RDS; default the engine's estimate). */
  estimate?: (row: HubResourceRow) => Promise<{ monthlyCents: number; currency: string } | null>
}

export interface RestorePlan {
  kind: 'pitr'
  environment: {
    id: number
    key: string
    production: boolean
    production_reasons: string[]
  }
  app: { id: number; key: string; name: string }
  provider: 'neon' | 'rds' | null
  /** The time asked for (UTC, whole seconds). */
  at: string | null
  window: { earliest: string | null; latest: string | null }
  /** What changes, in plain sentences. */
  changes: string[]
  data_loss: string
  downtime: string
  cost: { monthly_cents: number | null; currency: string | null; text: string } | null
  /** RDS: other Hub databases on the same instance (copied too, not used). */
  others: number
  checks: RefreshCheck[]
  blocked: boolean
  rollback_hours: number
  /** What a person types to start: the environment key. */
  confirm: string
  /** A typed reason is required (production) — always recorded when given. */
  reason_required: boolean
  pins: { record_id: number | null; server_id: number | null; resource_row: number | null }
  shape: NeonShape | RdsShape | null
  plan_hash: string
}

const iso = (t: number) => new Date(t).toISOString().replace('.000Z', 'Z')

/**
 * Pure: the window a restore may pick from. Neon: the project's history (`retention_s`, 6 h when
 * not read yet), not before the branch was made. RDS: its backup retention, not before the
 * instance was made, up to its latest restorable time (5 minutes ago when not read).
 */
export function restoreWindow(
  shape: DbShape,
  now = Date.now()
): { earliest: number; latest: number } | { problem: string } {
  if (shape.kind === 'neon') {
    const keep = (shape.project.retention_s ?? 6 * 3600) * 1000
    if (keep <= 0) return { problem: 'This Neon project keeps no history to restore from.' }
    const made = shape.branch.created_at ? Date.parse(shape.branch.created_at) : Number.NaN
    return {
      earliest: Math.max(now - keep, Number.isFinite(made) ? made : 0),
      latest: now
    }
  }
  if (shape.kind === 'rds') {
    const days = shape.instance.retention_days
    if (!days)
      return {
        problem:
          'This RDS instance keeps no automated backups (retention 0 days): it cannot be restored to a time.'
      }
    const made = shape.instance.created ? Date.parse(shape.instance.created) : Number.NaN
    const latest = shape.instance.latest_restorable
      ? Date.parse(shape.instance.latest_restorable)
      : now - 5 * 60_000
    return {
      earliest: Math.max(now - days * 86_400_000, Number.isFinite(made) ? made : 0),
      latest: Number.isFinite(latest) ? latest : now - 5 * 60_000
    }
  }
  return { problem: shape.why }
}

/** Pure: the time asked for, checked against the window. */
export function restoreTime(
  raw: unknown,
  win: { earliest: number; latest: number }
): { at: string | null; problem: string | null } {
  const t = typeof raw === 'string' && raw.trim() ? Date.parse(raw) : Number.NaN
  if (!Number.isFinite(t)) return { at: null, problem: 'Pick the date and time to restore to.' }
  const at = iso(Math.floor(t / 1000) * 1000)
  if (t > win.latest)
    return {
      at,
      problem: `The newest time this database can be restored to is ${iso(win.latest)}.`
    }
  if (t < win.earliest)
    return {
      at,
      problem: `The oldest time this database can be restored to is ${iso(win.earliest)}.`
    }
  return { at, problem: null }
}

/** A new RDS identifier from the old one and the run (RDS rules: letter first, ≤ 63, no `--`). */
export function restoredIdentifier(old: string, runId: number): string {
  const tail = `-r${runId}`
  const base = old
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/-$/, '')
  const cut = base.slice(0, 63 - tail.length).replace(/-$/, '')
  const id = `${/^[a-zA-Z]/.test(cut) ? '' : 'r'}${cut}${tail}`
  return id.slice(0, 63)
}

/**
 * The RDS restore's create fields, from the old instance's stored (plan-form) desired state, or
 * its observed fields resolved to Hub rows. A part the Hub does not manage refuses (ruling R10).
 */
export async function rdsRestoreFields(
  shape: RdsShape,
  at: string | null,
  name: string,
  masterPassword: string
): Promise<{ fields: Record<string, unknown> } | { problem: string }> {
  const { readResource, listResources } = await import('../providers/store.js')
  const row = await readResource(shape.instance.row_id)
  if (!row || row.deleted_at)
    return { problem: 'The RDS instance is no longer managed by the Hub.' }
  const f = row.observed?.fields ?? {}
  const d = (row.desired ?? {}) as Record<string, unknown>
  const refOf = async (field: string, type: string): Promise<number | null> => {
    const v = d[field]
    if (v && typeof v === 'object' && !Array.isArray(v) && 'resourceId' in v)
      return Number((v as { resourceId: unknown }).resourceId)
    const name = f[field]
    if (typeof name !== 'string' || !name) return null
    const hit = (
      await listResources({ connectionId: row.connection_id, type, externalId: name })
    )[0]
    return hit ? hit.id : -1
  }
  const subnet = await refOf('subnet_group', 'aws.rds_subnet_group')
  if (subnet == null || subnet < 0)
    return {
      problem:
        'The instance’s subnet group is not managed by the Hub (adopt it first): the new instance needs it.'
    }
  const param = await refOf('parameter_group', 'aws.rds_parameter_group')
  if (param !== null && param < 0)
    return { problem: 'The instance’s parameter group is not managed by the Hub (adopt it first).' }
  let groups: number[] = []
  const dsg = d.security_groups
  if (Array.isArray(dsg))
    groups = dsg
      .map((x) => Number((x as { resourceId?: unknown })?.resourceId))
      .filter(Number.isSafeInteger)
  else if (Array.isArray(f.security_groups))
    for (const g of f.security_groups as unknown[]) {
      const hit = (
        await listResources({
          connectionId: row.connection_id,
          type: 'aws.security_group',
          externalId: String(g)
        })
      )[0]
      if (!hit)
        return {
          problem: 'A security group of the instance is not managed by the Hub (adopt it first).'
        }
      groups.push(hit.id)
    }
  const pick = (k: string) => (d[k] !== undefined ? d[k] : f[k])
  const fields: Record<string, unknown> = {
    region: pick('region') ?? shape.instance.region,
    name,
    engine: pick('engine'),
    instance_class: pick('instance_class'),
    allocated_storage_gb: pick('allocated_storage_gb'),
    storage_type: pick('storage_type') ?? 'gp3',
    multi_az: pick('multi_az') === true,
    master_username: pick('master_username'),
    master_password: masterPassword,
    subnet_group: { resourceId: subnet },
    ...(param ? { parameter_group: { resourceId: param } } : {}),
    ...(groups.length ? { security_groups: groups.map((id) => ({ resourceId: id })) } : {}),
    backup_retention_days: pick('backup_retention_days') ?? 7,
    publicly_accessible: pick('publicly_accessible') === true,
    deletion_protection: true,
    storage_encrypted: pick('storage_encrypted') !== false,
    restore_from: { resourceId: shape.instance.row_id },
    ...(at ? { restore_time: at } : {})
  }
  for (const k of ['engine', 'instance_class', 'allocated_storage_gb', 'master_username'])
    if (fields[k] === undefined || fields[k] === null || fields[k] === '')
      return {
        problem: `The Hub does not know the instance’s ${k.replace(/_/g, ' ')} yet: refresh it on the resource page.`
      }
  return { fields }
}

function planHashOf(p: Omit<RestorePlan, 'plan_hash'>): string {
  const stable = {
    k: 'pitr',
    e: p.environment.id,
    pv: p.provider,
    at: p.at,
    pins: [p.pins.record_id, p.pins.server_id, p.pins.resource_row],
    checks: p.checks.filter((c) => c.state === 'fail').map((c) => c.id)
  }
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

/** The engine's monthly estimate of a resource as it is now (null = no figure). Reads only. */
async function defaultEstimate(row: HubResourceRow) {
  try {
    const { estimateResource } = await import('../providers/estimate.js')
    const { contextFor, openConnection, regionFor } = await import('../providers/engine/plan.js')
    const { findType } = await import('../providers/registry.js')
    const t = findType(row.type)?.type
    if (!t || !row.observed) return null
    const conn = await openConnection(row.connection_id)
    const ctx = contextFor(conn, regionFor(conn.row.config, row.desired, row.observed))
    const est = await estimateResource(ctx, t, null, row.observed, {
      connectionId: row.connection_id
    })
    return est && est.confidence !== 'unknown'
      ? { monthlyCents: est.monthlyCents, currency: est.currency }
      : null
  } catch {
    return null
  }
}

/** The plan of a point-in-time restore of one environment's database. */
export async function planRestore(
  envId: number,
  body: Record<string, unknown>,
  deps: PitrDeps = {}
): Promise<RestorePlan> {
  const d = await envData(envId)
  assertNotBundled(d)
  const checks: RefreshCheck[] = []
  const gate = await (deps.gate ?? readGate)()
  if (!gate.restore_enabled)
    checks.push({
      id: 'feature_off',
      state: 'fail',
      text: 'Point-in-time restores are switched off on this Hub (Backups & data → Switches).'
    })
  const move = await openMoveFor({ envIds: [envId] })
  if (move) checks.push({ id: 'move_open', state: 'fail', text: moveOpenMessage(move) })
  const open = await openRunFor(envId)
  if (open && open.id !== Number(body.resuming_run ?? 0))
    checks.push({
      id: 'data_busy',
      state: 'fail',
      text: `A ${open.kind.replace('_', ' ')} (run ${open.id}) is still open on this environment.`
    })
  const switchWhy = await (deps.switchable ?? switchRefusal)(envId)
  if (switchWhy) checks.push({ id: 'switch', state: 'fail', text: switchWhy })
  if (d.database)
    checks.push(...(await windowChecks(envId, d.database.id, Number(body.resuming_run ?? 0))))
  let shape = await (deps.shape ?? readDbShape)(d)
  // RDS: read the instance again so its latest restorable time is current (a read).
  if (shape.kind === 'rds' && deps.observe !== undefined) {
    await deps.observe(shape.instance.row_id).catch(() => undefined)
    shape = await (deps.shape ?? readDbShape)(d)
  } else if (shape.kind === 'rds') {
    const { observeOne } = await import('../providers/observe.js')
    await observeOne(shape.instance.row_id).catch(() => undefined)
    shape = await readDbShape(d)
  }
  let at: string | null = null
  let window: RestorePlan['window'] = { earliest: null, latest: null }
  const win = restoreWindow(shape)
  if ('problem' in win) checks.push({ id: 'not_restorable', state: 'fail', text: win.problem })
  else {
    window = { earliest: iso(win.earliest), latest: iso(win.latest) }
    const t = restoreTime(body.at, win)
    at = t.at
    if (t.problem) checks.push({ id: 'time', state: 'fail', text: t.problem })
  }
  let cost: RestorePlan['cost'] = null
  const changes: string[] = []
  let downtime = ''
  // Review: a copy must never carry other tenants' data into this environment.
  if (shape.kind === 'neon' && shape.others > 0)
    checks.push({
      id: 'shared_source',
      state: 'fail',
      text: `This Neon branch also holds ${shape.others} other Hub database${shape.others === 1 ? '' : 's'}: a branch of it would copy them into ${d.env.key}. Restore from a backup instead.`
    })
  if (
    shape.kind === 'rds' &&
    (shape.instance.scope !== 'app' ||
      shape.instance.app_id !== d.app.id ||
      shape.instance.environment_id !== d.env.id ||
      shape.others > 0)
  )
    checks.push({
      id: 'shared_source',
      state: 'fail',
      text: `${shape.instance.identifier} is not ${d.env.key}’s own instance (it is shared, app-wide or holds ${shape.others} other Hub database${shape.others === 1 ? '' : 's'}): RDS restores a whole instance, which would copy other environments’ data. Restore the database from a backup instead.`
    })
  if (shape.kind === 'neon') {
    if (!shape.login)
      checks.push({ id: 'no_login', state: 'fail', text: 'The database record names no login.' })
    changes.push(
      `A new Neon branch of ${shape.branch.name ?? 'the primary branch'} as it was at ${at ?? 'the time you pick'}, with its own compute and a new password for ${shape.login ?? 'the app’s login'}.`,
      `${d.env.key} switches to it (an Apply now restarts the app on it).`,
      `The branch it runs on now is kept, untouched, for ${ROLLBACK_HOURS} h; after that its Hub records go (Neon keeps the branch: it is the new branch’s parent).`
    )
    downtime =
      'About a minute while Neon makes the branch, plus the app restarting on it. The app is in strict maintenance from the start of the run to the end.'
    cost = {
      monthly_cents: null,
      currency: null,
      text: 'Neon bills the new branch’s storage and compute like any branch; the old branch only stores what differs while it is kept.'
    }
  } else if (shape.kind === 'rds') {
    if (shape.instance.status && shape.instance.status !== 'available')
      checks.push({
        id: 'instance_busy',
        state: 'fail',
        text: `The RDS instance is ${shape.instance.status}: restore once it is available.`
      })
    const probe = await rdsRestoreFields(
      shape,
      at,
      restoredIdentifier(shape.instance.identifier, 0),
      'x'
    )
    if ('problem' in probe) checks.push({ id: 'rds_parts', state: 'fail', text: probe.problem })
    // RDS checks the source's tags before it restores (aws/rds.ts): say so on the plan first.
    const { madeByThisHub } = await import('../providers/hub-identity.js')
    const live = await (await import('../providers/store.js')).readResource(shape.instance.row_id)
    if (!madeByThisHub(live?.observed?.tags ?? {}))
      checks.push({
        id: 'not_hub_made',
        state: 'fail',
        text: `${shape.instance.identifier} was not made by this Hub (it carries no Hub identity tag): the Hub restores only instances it made.`
      })
    const server = d.server
    if (!server?.admin_secret)
      checks.push({
        id: 'no_master',
        state: 'warn',
        text: 'The Hub has no master login stored for this server: the new server record is made without one (the app still signs in with its own login).'
      })
    changes.push(
      `A NEW RDS instance restored from ${shape.instance.identifier} as it was at ${at ?? 'the time you pick'} (same size, network and protection).`,
      `${d.env.key} switches to it (an Apply now restarts the app on it).`,
      `${shape.instance.identifier} is kept, untouched, for ${ROLLBACK_HOURS} h; after that it is deleted (RDS keeps a final snapshot) when it held only this environment’s database, else kept.`
    )
    if (shape.others > 0)
      changes.push(
        `RDS restores the whole instance: the new one also carries copies of ${shape.others} other database${shape.others === 1 ? '' : 's'} on ${shape.instance.identifier} as they were then. Only ${d.env.key}’s is used; they go with the new instance.`
      )
    downtime =
      'RDS usually takes 10 to 40 minutes to make the new instance (longer for a large one), plus the app restarting on it. The app is in strict maintenance from the start of the run to the end.'
    const row = await (await import('../providers/store.js')).readResource(shape.instance.row_id)
    const est = row ? await (deps.estimate ?? defaultEstimate)(row) : null
    cost = {
      monthly_cents: est?.monthlyCents ?? null,
      currency: est?.currency ?? null,
      text: est
        ? `A second instance costs about the same as ${shape.instance.identifier} while both exist.`
        : `A second instance costs about the same as ${shape.instance.identifier} while both exist (the Hub could not price it now).`
    }
  }
  const plan: Omit<RestorePlan, 'plan_hash'> = {
    kind: 'pitr',
    environment: {
      id: d.env.id,
      key: d.env.key,
      production: d.production,
      production_reasons: d.production_reasons
    },
    app: d.app,
    provider: shape.kind === 'none' ? null : shape.kind,
    at,
    window,
    changes,
    data_loss: at
      ? `Everything written to ${d.env.key}’s database after ${at} is lost (it stays in the old database until the window ends).`
      : 'Everything written after the time you pick is lost.',
    downtime,
    cost,
    others: shape.kind === 'rds' ? shape.others : 0,
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    rollback_hours: ROLLBACK_HOURS,
    confirm: d.env.key,
    reason_required: d.production,
    pins: {
      record_id: shape.kind === 'none' ? (d.database?.id ?? null) : shape.record_id,
      server_id: shape.kind === 'none' ? (d.server?.id ?? null) : shape.server_id,
      resource_row:
        shape.kind === 'neon'
          ? (shape.branch.row_id ?? shape.project.row_id)
          : shape.kind === 'rds'
            ? shape.instance.row_id
            : null
    },
    shape: shape.kind === 'none' ? null : shape
  }
  return { ...plan, plan_hash: planHashOf(plan) }
}

// ─── run ─────────────────────────────────────────────────────────────────────

const sleepOf = (deps: PitrDeps) =>
  deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

function restoreBody(
  plan: RestorePlan,
  d: EnvData,
  by: string | null,
  hold: EnvHold,
  deps: PitrDeps
) {
  const chFor = deps.channel ?? appChannelFor
  const sleep = sleepOf(deps)
  const shape = plan.shape as NeonShape | RdsShape
  return async (ctx: RunCtx) => {
    const ch = await chFor(d.env.id)
    const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    if (art.old_record_id === undefined)
      await save({
        method: shape.kind,
        old_record_id: shape.record_id,
        old_server_id: shape.server_id
      })
    const actor = await runActor(by, deps)
    const openRecord =
      deps.openRecord ?? (await import('../db/databases.js')).openDatabaseConnection
    await ctx.step('maintenance_on', () => setMaintenance(ch, d.env.id, true, art, save, sleep))
    let conn: HubDbConnection | null = null
    if (shape.kind === 'neon') {
      await ctx.step('branch', () =>
        stepNeonBranch(
          ctx,
          art,
          save,
          {
            connectionId: shape.connection_id,
            appId: d.app.id,
            envId: d.env.id,
            projectRow: shape.project.row_id,
            parentBranch: shape.branch.neon_id,
            at: plan.at,
            name: `${d.app.key}-${d.env.key}-restore-${ctx.id}`,
            endpoint: shape.endpoint
          },
          actor,
          deps
        )
      )
      await ctx.step('password', () =>
        stepNeonPassword(
          ctx,
          art,
          save,
          {
            connectionId: shape.connection_id,
            appId: d.app.id,
            envId: d.env.id,
            role: String(shape.login)
          },
          actor,
          deps
        )
      )
      await ctx.step('records', async () => {
        conn = {
          engine: 'pg',
          host: await neonHost(art, shape.pooled, deps),
          port: 5432,
          database: shape.database,
          user: String(shape.login),
          password: await neonPassword(art, deps),
          ssl_mode: (shape.ssl_mode as HubDbConnection['ssl_mode']) ?? 'require',
          trust_server_cert: false
        }
        const note = await stepRecords(art, save, {
          runId: ctx.id,
          by,
          serverName: `${d.app.name} ${d.env.key} restored to ${plan.at} (run ${ctx.id})`,
          resourceRow: Number(art.new_branch_row),
          conn,
          notes: `Neon branch made by Hub data run ${ctx.id}: ${d.env.key} as it was at ${plan.at}.`
        })
        return `${note} ${await stepCheckCopy(conn, deps)}`
      })
    } else {
      const old = await openRecord(shape.record_id)
      const server = await getServerRow(shape.server_id)
      let admin: { user: string; password: string } | null = null
      try {
        admin = server ? openAdminSecret(server) : null
      } catch {
        admin = null
      }
      await ctx.step('restore', async () => {
        const name = restoredIdentifier(shape.instance.identifier, ctx.id)
        // RDS restores the master login with the data: the stored one is what it will be.
        const made = await rdsRestoreFields(
          shape,
          plan.at,
          name,
          admin?.password ?? `nvr-${randomBytes(24).toString('base64url')}`
        )
        if ('problem' in made) throw new DataError('PLAN_BLOCKED', made.problem)
        const change = await runChange(
          ctx,
          art,
          save,
          'restore',
          {
            connectionId: shape.connection_id,
            scope: 'app',
            appId: d.app.id,
            environmentId: d.env.id,
            ops: [{ action: 'create', type: 'aws.rds_instance', fields: made.fields }]
          },
          actor,
          deps
        )
        const row = stepRows(change)[0]
        if (!row) throw new DataError('CHANGE_FAILED', 'The new instance has no Hub row.')
        await save({
          ...listed(art, 'made', 'resources', [row]),
          new_instance_row: row,
          new_instance: name
        })
        return `RDS is making ${name} from ${shape.instance.identifier} as it was at ${plan.at}.`
      })
      await ctx.step('wait', async () => {
        const row = Number(art.new_instance_row)
        const read = deps.readResource ?? (await import('../providers/store.js')).readResource
        const observe =
          deps.observe ??
          (async (id: number) => {
            const { observeOne } = await import('../providers/observe.js')
            await observeOne(id)
          })
        const until = Date.now() + RDS_WAIT_MS
        for (;;) {
          await observe(row).catch(() => undefined)
          const r = await read(row)
          const st = r?.observed?.status ?? null
          if (st === 'available' && typeof r?.observed?.fields?.endpoint === 'string')
            return `${art.new_instance} is available at ${r.observed.fields.endpoint}.`
          if (st && /fail|incompatible|storage-full/.test(st))
            throw new DataError('CHANGE_FAILED', `RDS says the new instance is ${st}.`)
          if (Date.now() > until)
            throw new DataError(
              'CHANGE_FAILED',
              'The new instance is still not available after 3 hours: resume to wait on.'
            )
          await sleep(30_000)
        }
      })
      await ctx.step('records', async () => {
        const read = deps.readResource ?? (await import('../providers/store.js')).readResource
        const r = await read(Number(art.new_instance_row))
        const host = String(r?.observed?.fields?.endpoint ?? '')
        const port =
          typeof r?.observed?.fields?.port === 'number'
            ? (r.observed.fields.port as number)
            : old.port
        conn = { ...old, host, port }
        const note = await stepRecords(art, save, {
          runId: ctx.id,
          by,
          serverName: `${d.app.name} ${d.env.key} restored to ${plan.at} (run ${ctx.id})`,
          resourceRow: Number(art.new_instance_row),
          conn,
          admin,
          notes: `RDS instance restored by Hub data run ${ctx.id}: ${d.env.key} as it was at ${plan.at}.`
        })
        return `${note} ${await stepCheckCopy(conn, deps)}`
      })
    }
    await ctx.step('switch', async () => {
      const note = await switchDatabase(
        art,
        save,
        'switch',
        {
          runId: ctx.id,
          envId: d.env.id,
          envKey: d.env.key,
          by,
          from: shape.record_id,
          to: Number(art.new_record_id),
          beforeApply: () => hold.release(d.env.id),
          // A restore is treated like a rollback: freezes and deploy windows do not stop it.
          freezeExempt: true
        },
        deps
      )
      // The rollback window opens only once the app answers on the copy (review CRITICAL).
      const sure = await confirmSwitch(ctx, art, save, {
        envId: d.env.id,
        answers: () => ch.version()
      })
      return sure ? note : { warn: true, note: `${note} The app has not answered on it yet.` }
    })
    await ctx.step('maintenance_off', async () => {
      try {
        return await setMaintenance(ch, d.env.id, false, art, save, sleep)
      } catch (err) {
        return {
          warn: true,
          note: `Maintenance could not be put back (${errText(err).slice(0, 120)}): lift it on the app.`
        }
      }
    })
    await ctx.step('verify', async () => {
      const sure = await confirmSwitch(ctx, art, save, {
        envId: d.env.id,
        answers: () => ch.version()
      })
      if (!sure)
        return {
          warn: true,
          note: 'The environment did not answer on the restored copy yet: both databases are kept (no window, no clean-up) until it does — roll back, or resume to check again.'
        }
      return `The environment answers on the restored database; the old one is kept ${ROLLBACK_HOURS} h.`
    })
    return { artifact: { ...art } }
  }
}

function restoreCleanup(envId: number, hold: EnvHold, deps: PitrDeps) {
  return async (ctx: RunCtx, failed: boolean) => {
    try {
      if (!failed) return
      const run = await readRun(ctx.id)
      const art = run?.artifact ?? {}
      if ((art.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null) return
      const took = run?.steps.find((s) => s.key === 'maintenance_on')
      if (!took || took.state === 'pending') return
      const ch = await (deps.channel ?? appChannelFor)(envId)
      await setMaintenance(
        ch,
        envId,
        false,
        art,
        async () => {},
        async () => {}
      ).catch(() => undefined)
    } finally {
      await hold.release()
    }
  }
}

/** The reason a person typed (required for production), trimmed; refuses when too short. */
export function restoreReason(raw: unknown, required: boolean): string | null {
  const r = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ').slice(0, 500) : ''
  if (r.length >= REASON_MIN) return r
  if (required || r.length)
    throw new DataError(
      'REASON_REQUIRED',
      required
        ? `Say why this production database is restored (at least ${REASON_MIN} characters): it is recorded with the run.`
        : `A reason needs at least ${REASON_MIN} characters.`,
      400
    )
  return null
}

export async function startRestore(
  envId: number,
  body: Record<string, unknown>,
  by: string | null,
  deps: PitrDeps = {}
): Promise<number> {
  await assertGate('restore_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = await planRestore(envId, body, deps)
  if (body.plan_hash !== plan.plan_hash)
    throw new DataError(
      'PLAN_CHANGED',
      'The plan changed since it was shown: look at it again.',
      409,
      { plan }
    )
  if (plan.blocked)
    throw new DataError('PLAN_BLOCKED', 'The plan has refusals: nothing was started.', 409, {
      plan
    })
  if (typeof body.confirm !== 'string' || body.confirm.trim() !== plan.confirm)
    throw new DataError(
      'CONFIRM_MISMATCH',
      `Type the environment key (${plan.confirm}) to start.`,
      400
    )
  const reason = restoreReason(body.reason, plan.reason_required)
  await runActor(by, deps)
  const d = await envData(envId)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [envId])
  try {
    return await startDataRun({
      kind: 'pitr',
      environmentId: envId,
      envIds: [envId],
      steps: plan.provider === 'rds' ? PITR_RDS_STEPS : PITR_NEON_STEPS,
      // copy_source_row: the one source the engine lets this run's changes copy (gates.ts
      // copySourceRefusal): the environment's own branch / project / instance, pinned here.
      plan: {
        ...plan,
        reason,
        copy_source_row: plan.pins.resource_row
      } as unknown as Record<string, unknown>,
      planHash: plan.plan_hash,
      by,
      deps,
      body: restoreBody(plan, d, by, hold, deps),
      cleanup: restoreCleanup(envId, hold, deps)
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

/** Continues an interrupted or failed restore from its first step not done. */
export async function resumeRestore(run: DataRun, deps: PitrDeps = {}): Promise<void> {
  if (run.kind !== 'pitr') throw new DataError('NOT_RESUMABLE', 'Only a restore resumes this way.')
  if (run.status !== 'interrupted' && run.status !== 'failed')
    throw new DataError('NOT_RESUMABLE', 'Only an interrupted or failed restore can be resumed.')
  if (run.artifact?.rolled_back_at || run.artifact?.abandoned_at)
    throw new DataError('NOT_RESUMABLE', 'This restore was rolled back or abandoned.')
  await assertGate('restore_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = run.plan as unknown as RestorePlan
  const d = await envData(run.environment_id)
  const switched = (run.artifact?.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null
  // Before its switch the environment must still run on the database the plan pinned.
  if (!switched && d.database?.id !== plan.pins.record_id)
    throw new DataError(
      'TARGET_CHANGED',
      'The environment points at another database than this restore was planned on.'
    )
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [run.environment_id])
  try {
    await resumeDataRun(run.id, {
      envIds: [run.environment_id],
      statuses: ['interrupted', 'failed'],
      deps,
      body: restoreBody(plan, d, run.started_by, hold, deps),
      cleanup: restoreCleanup(run.environment_id, hold, deps)
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

// ─── rollback ────────────────────────────────────────────────────────────────

/** The newest restore or restore rollback of an environment. */
export async function newestRestoreRun(envId: number): Promise<DataRun | null> {
  const { runFromRow } = await import('./runs.js')
  const r = (await db('nivaro_hub_data_runs')
    .where({ environment_id: envId })
    .whereIn('kind', ['refresh', 'refresh_rollback', 'pitr', 'pitr_rollback'])
    .orderBy('id', 'desc')
    .first()) as Record<string, unknown> | undefined
  return r ? runFromRow(r) : null
}

/** Whether a restore can still be rolled back, and why not. */
export function restoreRollbackRefusal(
  run: DataRun,
  now = new Date(),
  newest: Pick<DataRun, 'id'> | null = null
): string | null {
  if (run.kind !== 'pitr') return 'Only a restore rolls back this way.'
  if (run.status === 'running' || run.status === 'waiting') return 'The restore is still running.'
  if (newest && newest.id !== run.id)
    return 'A newer refresh, restore or rollback ran on this environment since: only the newest can be rolled back.'
  const art = run.artifact ?? {}
  if (art.rolled_back_at) return 'This restore was already rolled back.'
  if (art.retired_at) return 'Its old database is gone: the window ended.'
  if (art.window_closed_at) return 'Its rollback window was closed.'
  const sw = (art.switch as { deploy_id?: unknown; confirmed_at?: unknown } | undefined) ?? {}
  if (sw.deploy_id == null)
    return 'The environment was never switched: nothing to roll back (abandon the run instead).'
  // An unconfirmed switch (the app never answered on the copy) can always be switched back.
  if (sw.confirmed_at && (!run.expires_at || Date.parse(run.expires_at) < now.getTime()))
    return 'The rollback window has ended.'
  return null
}

export async function startRestoreRollback(
  run: DataRun,
  body: Record<string, unknown>,
  by: string | null,
  deps: PitrDeps = {}
): Promise<number> {
  const why = restoreRollbackRefusal(run, new Date(), await newestRestoreRun(run.environment_id))
  if (why)
    throw new DataError(
      why.includes('ended')
        ? 'ROLLBACK_EXPIRED'
        : why.includes('newer')
          ? 'NOT_NEWEST'
          : 'NO_ROLLBACK',
      why
    )
  const plan = run.plan as unknown as RestorePlan
  if (typeof body.confirm !== 'string' || body.confirm.trim() !== plan.confirm)
    throw new DataError(
      'CONFIRM_MISMATCH',
      `Type the environment key (${plan.confirm}) to roll back.`,
      400
    )
  const d = await envData(run.environment_id)
  await runActor(by, deps)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [run.environment_id])
  try {
    return await startDataRun({
      kind: 'pitr_rollback',
      environmentId: run.environment_id,
      envIds: [run.environment_id],
      steps: PITR_ROLLBACK_STEPS,
      plan: { restore_run: run.id, refresh_run: run.id, environment: plan.environment.key },
      by,
      deps,
      cleanup: async () => hold.release(),
      body: switchBackBody(run, { envId: d.env.id, envKey: d.env.key, by, hold, actorBy: by }, deps)
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

export async function resumeRestoreRollback(rb: DataRun, deps: PitrDeps = {}): Promise<void> {
  if (rb.kind !== 'pitr_rollback') throw new DataError('NOT_FOUND', 'No such rollback.', 404)
  if (rb.status !== 'interrupted' && rb.status !== 'failed')
    throw new DataError('NOT_RESUMABLE', 'Only an interrupted or failed rollback can be resumed.')
  const orig = await readRun(Number(rb.plan?.restore_run))
  if (!orig) throw new DataError('NOT_FOUND', 'The restore this rollback undoes is gone.', 404)
  const d = await envData(rb.environment_id)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [rb.environment_id])
  try {
    await resumeDataRun(rb.id, {
      envIds: [rb.environment_id],
      statuses: ['interrupted', 'failed'],
      deps,
      cleanup: async () => hold.release(),
      body: switchBackBody(
        orig,
        { envId: d.env.id, envKey: d.env.key, by: rb.started_by, hold, actorBy: rb.started_by },
        deps
      )
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

// ─── window end ──────────────────────────────────────────────────────────────

/**
 * Pure (ruling R9): whether the old RDS instance goes at the window end — only one that belonged
 * to this environment alone (its row in this environment's scope, no other Hub database on it).
 */
export function retirableInstance(o: {
  row: { id: number; deleted: boolean; environment_id: number | null; app_id: number | null } | null
  envId: number
  appId: number
  otherRecords: number
}): { ids: number[]; kept: string | null } {
  const r = o.row
  if (!r || r.deleted) return { ids: [], kept: null }
  if (r.app_id !== o.appId || r.environment_id !== o.envId)
    return {
      ids: [],
      kept: 'the old RDS instance is not this environment’s alone (shared or app-wide): kept'
    }
  if (o.otherRecords > 0)
    return {
      ids: [],
      kept: `the old RDS instance still holds ${o.otherRecords} other Hub database(s): kept`
    }
  return { ids: [r.id], kept: null }
}

/**
 * Window end of a restore (also "Remove the old copy now"): the copy stops being held, the old
 * record goes, an RDS instance that was this environment's alone is deleted (final snapshot); a
 * Neon restore's old branch stays (the new branch's parent). Never throws for one part.
 */
export async function retireRestore(
  run: DataRun,
  by: string | null,
  deps: PitrDeps = {}
): Promise<DataRun> {
  const art: Art = { ...((run.artifact ?? {}) as Art) }
  const save: Save = async (extra) => {
    Object.assign(art, extra)
    await patchRun(run.id, { artifact: { ...art } })
  }
  // Review CRITICAL: delete the OLD database only when the environment is proven to run on the
  // copy, read now from its record — never from what the run thinks is old.
  const proof = await liveProof(run)
  if (!proof.ok) {
    await refuseRetire(run, proof.why, by !== null)
    return (await readRun(run.id)) as DataRun
  }
  const kept: string[] = []
  const { holdDatabase } = await import('../db/databases.js')
  const { readResource } = await import('../providers/store.js')
  const oldRecord = Number(art.old_record_id)
  const oldServer = Number(art.old_server_id)
  await holdDatabase(Number(art.new_record_id), null).catch(() => undefined)
  const server = (await db('nivaro_hub_db_servers')
    .where({ id: oldServer })
    .first('id', 'resource_id')) as { id: number; resource_id: number | null } | undefined
  const res = server?.resource_id != null ? await readResource(Number(server.resource_id)) : null
  const plan = run.plan as unknown as RestorePlan | null
  let ids: number[] = []
  if (res && plan?.provider === 'rds' && res.type === 'aws.rds_instance') {
    const decision = retirableInstance({
      row: {
        id: res.id,
        deleted: !!res.deleted_at,
        environment_id: res.environment_id,
        app_id: res.app_id
      },
      envId: run.environment_id,
      appId: plan.app.id,
      otherRecords: await recordsOnResource(res.id, oldRecord)
    })
    if (decision.kept) kept.push(decision.kept)
    ids = decision.ids
  } else if (res && plan?.provider === 'neon') {
    kept.push(
      'the old Neon branch is the restored branch’s parent: Neon keeps it (its compute suspends when idle)'
    )
  }
  const otherOnServer = (await db('nivaro_hub_databases')
    .where({ server_id: oldServer })
    .whereNot({ id: oldRecord })
    .first('id')) as { id: number } | undefined
  kept.push(
    ...(await removeRecords(
      run.id,
      [oldRecord],
      !otherOnServer && (ids.length || plan?.provider === 'neon') ? [oldServer] : []
    ))
  )
  if (ids.length) {
    await save(listed(art, 'retire', 'resources', ids))
    try {
      const actor = await runActor(by ?? run.started_by, deps)
      kept.push(await deleteListed({ id: run.id }, art, save, 'retire', ids, actor, deps))
    } catch (err) {
      kept.push(
        `the old instance could not be deleted (${errText(err).slice(0, 200)}): a Hub administrator removes it`
      )
    }
  }
  await patchRun(run.id, {
    expiresAt: null,
    artifact: { ...art, retired_at: new Date().toISOString(), retire_notes: kept }
  })
  return (await readRun(run.id)) as DataRun
}

/** Abandons a restore that never switched: maintenance back, the copy deleted. */
export async function abandonRestore(run: DataRun, deps: PitrDeps = {}): Promise<void> {
  const { abandonInstant } = await import('./instant-refresh.js')
  await abandonInstant(run, deps)
}
