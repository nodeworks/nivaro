import { createHash } from 'node:crypto'
import { db } from '../../../db/index.js'
import {
  applyKeepSet,
  captureKeepSet,
  type SavedKeepSet,
  type SqlRunner
} from '../../env-refresh/keep-set.js'
import { CORE_KEEPS, type EnvKeepEntry } from '../../env-refresh/registry.js'
import { runSafetyPass } from '../../env-refresh/safety.js'
import type { HubDbConnection } from '../db/connection.js'
import { moveOpenMessage, openMoveFor } from '../move-open.js'
import {
  defaultPromoteLock,
  LOCK_RENEW_MS,
  lockHolderRefusal,
  type PromoteLock
} from '../promote-lock.js'
import { openSecret, sealSecret } from '../secrets.js'
import { type AppChannel, appChannelFor } from './app-calls.js'
import {
  type Art,
  type CopyDeps,
  confirmSwitch,
  deleteListed,
  listed,
  liveProof,
  neonHost,
  neonPassword,
  openWindowRun,
  refuseRetire,
  removeRecords,
  runActor,
  type Save,
  stepCheckCopy,
  stepNeonBranch,
  stepNeonPassword,
  stepRecords,
  switchDatabase
} from './copy-switch.js'
import { type NeonShape, readDbShape, recordsOnResource, switchRefusal } from './db-shape.js'
import { type DatabaseOpener, type EnvData, envData, errText, withDatabaseExec } from './env-db.js'
import { assertGate, type DataGate, readGate } from './gate.js'
import {
  instantRollbackRefusal,
  type KeptLine,
  type PinnedSide,
  type RefreshCheck,
  type RefreshPlan,
  ROLLBACK_HOURS,
  refreshRefusals,
  setMaintenance,
  targetAnswer,
  targetRefusals,
  trustedKeeps
} from './refresh.js'
import { type RunCtx, resumeDataRun, startDataRun } from './runner.js'
import { openRunFor, patchRun, readKeepSecret, readRun } from './runs.js'
import { DataError, type DataRun } from './types.js'

/**
 * hubx neon (idea #7): INSTANT refresh. When the source's and the target's databases both live on
 * Neon branches the Hub manages — same Neon connection, same project — the refresh makes a new
 * branch from the source (optionally as it was at a time) instead of a backup and a restore, and
 * switches the target environment to it:
 *
 *   maintenance on → the target's keep set read from its CURRENT database (its own login,
 *   Postgres) and sealed → branch + compute (carried change) → the copy's login gets a password of
 *   its own → Hub records for the copy (held) → the keep set put back on the copy → safety pass →
 *   switch (the target's Apply now, db_ref swapped in its lock) → maintenance as it was → verify.
 *
 * Until the switch nothing of the target changes but its maintenance; after it the old branch and
 * its records are kept for the 24 h rollback window (Roll back switches back and deletes the
 * copy), then removed where that is safe (db-shape.ts / copy-switch.ts). Anything that does not
 * fit falls back to the normal refresh, and the plan says why (`method_reason`).
 */

export const INSTANT_STEPS = [
  { key: 'maintenance_on', label: 'Put the target app in strict maintenance' },
  { key: 'keep_capture', label: 'Save what the target keeps' },
  { key: 'branch', label: 'Make a Neon branch from the source' },
  { key: 'password', label: 'Give the copy’s login a password of its own' },
  { key: 'records', label: 'Record the copy and check it answers' },
  { key: 'keep_apply', label: 'Put back what the target keeps (on the copy)' },
  { key: 'safety', label: 'Safety pass (test modes, new partners off)' },
  { key: 'switch', label: 'Switch the target to the copy (Apply now)' },
  { key: 'maintenance_off', label: 'Put the target’s maintenance back as it was' },
  { key: 'verify', label: 'Check the target answers' }
] as const

export const INSTANT_ROLLBACK_STEPS = [
  { key: 'switch_back', label: 'Switch the target back to its old database (Apply now)' },
  { key: 'remove_copy', label: 'Delete the copy (branch, compute and records)' }
] as const

export interface InstantDeps extends CopyDeps {
  channel?: (envId: number) => Promise<AppChannel>
  promoteLock?: PromoteLock
  gate?: () => Promise<DataGate>
  /** Opens the app's own database (default env-db.ts withDatabaseExec). */
  dbOpener?: DatabaseOpener
  /** The connection of a Hub database record (default databases.ts openDatabaseConnection). */
  openRecord?: (recordId: number) => Promise<HubDbConnection>
  /** Re-reads the shapes (tests). */
  shape?: typeof readDbShape
  switchable?: typeof switchRefusal
}

export interface InstantFit {
  fits: true
  source: NeonShape
  target: NeonShape
}

/** A time to branch from: ISO UTC, in the past, inside the project's history (null = now). */
export function parseBranchTime(
  raw: unknown,
  retentionS: number | null,
  now = Date.now()
): { at: string | null; problem: string | null } {
  if (raw === undefined || raw === null || raw === '') return { at: null, problem: null }
  const t = typeof raw === 'string' ? Date.parse(raw) : Number.NaN
  if (!Number.isFinite(t)) return { at: null, problem: 'The time must be a date and time (UTC).' }
  const at = new Date(Math.floor(t / 1000) * 1000).toISOString().replace('.000Z', 'Z')
  if (t > now) return { at, problem: 'The time is in the future.' }
  const keep = (retentionS ?? 6 * 3600) * 1000
  if (t < now - keep)
    return {
      at,
      problem: `Neon keeps this project's history for ${Math.round(keep / 3_600_000)} h: pick a time after ${new Date(now - keep).toISOString()}.`
    }
  return { at, problem: null }
}

/**
 * Pure (ruling R1): whether both databases fit an instant refresh, or why not. Both on Neon, on
 * the same connection and project; the project referable from the target's environment (an
 * app-level or shared row of this app); different branches or databases.
 */
export function instantFit(
  s: Awaited<ReturnType<typeof readDbShape>>,
  t: Awaited<ReturnType<typeof readDbShape>>,
  targetEnvId: number,
  appId: number
): InstantFit | { fits: false; why: string } {
  if (s.kind !== 'neon')
    return {
      fits: false,
      why: `The source is not on a Neon branch the Hub manages: ${s.kind === 'none' ? s.why : 'it is on RDS.'}`
    }
  if (t.kind !== 'neon')
    return {
      fits: false,
      why: `The target is not on a Neon branch the Hub manages: ${t.kind === 'none' ? t.why : 'it is on RDS.'}`
    }
  if (s.connection_id !== t.connection_id)
    return { fits: false, why: 'The two databases are on different Neon connections.' }
  if (s.project.neon_id !== t.project.neon_id)
    return {
      fits: false,
      why: 'The two databases are in different Neon projects (Neon branches only within one project).'
    }
  const p = s.project
  if (
    p.scope === 'app' &&
    (p.app_id !== appId || (p.environment_id != null && p.environment_id !== targetEnvId))
  )
    return {
      fits: false,
      why: 'The Neon project belongs to one environment only: the target cannot make a branch in it.'
    }
  if (!s.login) return { fits: false, why: 'The source’s database record names no login.' }
  // A branch copies everything on it: never another environment's or app's databases (review).
  if (s.others > 0)
    return {
      fits: false,
      why: `The source’s Neon branch also holds ${s.others} other Hub database${s.others === 1 ? '' : 's'}: a branch of it would copy them into ${'the target'}.`
    }
  return { fits: true, source: s, target: t }
}

const runnerOf = (
  exec: (sql: string, b?: unknown[]) => Promise<Record<string, unknown>[]>
): SqlRunner => ({
  raw: (sql, b) => exec(sql, b),
  dialect: 'pg'
})

async function openRecordOf(deps: InstantDeps) {
  if (deps.openRecord) return deps.openRecord
  return (await import('../db/databases.js')).openDatabaseConnection
}

export interface InstantPlan extends RefreshPlan {
  method: 'neon_branch'
  method_reason: null
  neon: {
    project: string
    source_branch: string
    target_branch: string
    /** Branch from the source as it was then; null = as it is when the run starts. */
    at: string | null
    /** The target's database record and server the switch leaves (pinned). */
    target_record: number
    target_server: number
    source_record: number
    retention_hours: number
  }
}

function instantHash(p: Omit<InstantPlan, 'plan_hash'>): string {
  const stable = {
    m: 'neon_branch',
    s: [p.source.env_id, p.source.database_record_id, p.source.server_id, p.source.version],
    t: [p.target.env_id, p.target.database_record_id, p.target.server_id, p.target.version],
    n: [p.neon.project, p.neon.source_branch, p.neon.target_branch, p.neon.at],
    kept: p.kept.map((k) => k.id),
    checks: p.checks.filter((c) => c.state === 'fail').map((c) => c.id)
  }
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

/** The plan of an instant refresh (refresh.ts planRefresh hands over when the shape fits). */
export async function planInstantRefresh(
  source: EnvData,
  target: EnvData,
  fit: InstantFit,
  body: Record<string, unknown>,
  deps: InstantDeps = {}
): Promise<InstantPlan> {
  const checks: RefreshCheck[] = refreshRefusals(source, target)
  const gate = await (deps.gate ?? readGate)()
  if (!gate.refresh_enabled)
    checks.push({
      id: 'feature_off',
      state: 'fail',
      text: 'Refreshes are switched off on this Hub (Backups & data → Switches).'
    })
  const move = await openMoveFor({ envIds: [source.env.id, target.env.id] })
  if (move) checks.push({ id: 'move_open', state: 'fail', text: moveOpenMessage(move) })
  for (const id of [source.env.id, target.env.id]) {
    const open = await openRunFor(id)
    if (open && open.id !== Number(body.resuming_run ?? 0))
      checks.push({
        id: 'data_busy',
        state: 'fail',
        text: `A ${open.kind.replace('_', ' ')} (run ${open.id}) is still open on ${id === source.env.id ? 'the source' : 'the target'}.`
      })
  }
  const switchWhy = await (deps.switchable ?? switchRefusal)(target.env.id)
  if (switchWhy) checks.push({ id: 'switch', state: 'fail', text: switchWhy })
  checks.push(
    ...(await windowChecks(target.env.id, fit.target.record_id, Number(body.resuming_run ?? 0)))
  )
  // An instant refresh restarts the target through its Apply now: freezes and deploy windows
  // apply to it like to any Apply now (only restores and rollbacks are exempt).
  {
    const { freezeRefusal } = await import('../releases/freeze.js')
    const frozen = await freezeRefusal({
      appIds: [target.app.id],
      action: 'apply',
      envId: target.env.id
    })
    if (frozen) checks.push({ id: 'frozen', state: 'fail', text: frozen.message })
  }
  const time = parseBranchTime(body.at, fit.source.project.retention_s)
  if (time.problem) checks.push({ id: 'time', state: 'fail', text: time.problem })

  const chFor = deps.channel ?? appChannelFor
  const [sCh, tCh] = await Promise.all([chFor(source.env.id), chFor(target.env.id)])
  const [sVersion, tVersion, answer] = await Promise.all([
    sCh.version(),
    tCh.version(),
    targetAnswer(tCh)
  ])
  if (!sVersion || !tVersion)
    checks.push({
      id: 'version_unknown',
      state: 'fail',
      text: `The ${!sVersion ? 'source' : 'target'} app did not say which Nivaro version it runs (its link did not answer).`
    })
  else if (sVersion !== tVersion)
    checks.push({
      id: 'version_mismatch',
      state: 'fail',
      text: `The source runs ${sVersion} and the target ${tVersion}: promote the target to ${sVersion} first, so the copy matches its migrations.`
    })
  const appEnvironment = answer ? answer.environment : null
  checks.push(
    ...targetRefusals(target, appEnvironment).filter(
      (c) => c.id === 'app_says_production' || c.id === 'target_unverified'
    )
  )
  const trusted = trustedKeeps(answer?.keeps)
  let kept: KeptLine[] = trusted.keeps.map((e) => ({
    id: e.id,
    label: e.label,
    table: e.table,
    kind: e.kind,
    rows: null,
    note: null
  }))
  try {
    const conn = await (await openRecordOf(deps))(fit.target.record_id)
    const saved = await (deps.dbOpener ?? withDatabaseExec)(conn, (exec) =>
      captureKeepSet(runnerOf(exec), {
        entries: trusted.keeps,
        direction: `${source.env.key}-to-${target.env.key}`,
        sourceDb: fit.source.database,
        targetDb: fit.target.database,
        sampleOver: 0
      })
    )
    kept = saved.entries.map((s) => ({
      id: s.id,
      label: s.label,
      table: s.table,
      kind: s.kind,
      rows: s.missing ? null : s.total,
      note: s.missing ?? null
    }))
  } catch (err) {
    checks.push({
      id: 'keep_read',
      state: 'fail',
      text: `The target database could not be read with its own login: ${errText(err).slice(0, 200)}`
    })
  }
  const side = (d: EnvData, sh: NeonShape, version: string | null): PinnedSide => ({
    env_id: d.env.id,
    env_key: d.env.key,
    database: sh.database,
    database_record_id: sh.record_id,
    server: d.server?.name ?? null,
    server_id: sh.server_id,
    version
  })
  const retention = Math.round((fit.source.project.retention_s ?? 6 * 3600) / 3600)
  const plan: Omit<InstantPlan, 'plan_hash'> = {
    source: side(source, fit.source, sVersion),
    target: {
      ...side(target, fit.target, tVersion),
      identity: null,
      app_environment: appEnvironment
    },
    app: source.app,
    same_server: false,
    transfer_path: null,
    kept,
    left_out: trusted.left_out,
    overwritten: `${target.env.key} switches to a new Neon branch of ${fit.source.database} (${source.env.key}${time.at ? ` as it was at ${time.at}` : ''}): every record, file row, user and setting comes from ${source.env.key}, except what is listed as kept. Its old branch is kept for ${ROLLBACK_HOURS} h.`,
    notes: [
      'Instant refresh: Neon makes the copy as a branch in seconds, whatever the size of the database.',
      'The target app is held in strict maintenance for the run, then restarted by its Apply now on the copy.',
      `The copy keeps the source’s login (${fit.source.login}) with a new password: that password never opens the source.`,
      `Within ${ROLLBACK_HOURS} h, Roll back switches the target back to its old branch and deletes the copy.`
    ],
    checks,
    blocked: checks.some((c) => c.state === 'fail'),
    rollback_hours: ROLLBACK_HOURS,
    confirm: fit.target.database,
    method: 'neon_branch',
    method_reason: null,
    neon: {
      project: fit.source.project.neon_id,
      source_branch: fit.source.branch.neon_id ?? 'primary',
      target_branch: fit.target.branch.neon_id ?? 'primary',
      at: time.at,
      target_record: fit.target.record_id,
      target_server: fit.target.server_id,
      source_record: fit.source.record_id,
      retention_hours: retention
    }
  }
  return { ...plan, plan_hash: instantHash(plan) }
}

/**
 * Review: a second refresh or restore of an environment waits for the first one's window (its
 * old database is still kept), and never switches away from a record another run holds.
 */
export async function windowChecks(
  envId: number,
  recordId: number,
  exceptRunId = 0
): Promise<RefreshCheck[]> {
  const out: RefreshCheck[] = []
  const open = await openWindowRun(envId, exceptRunId)
  if (open)
    out.push({
      id: 'window_open',
      state: 'fail',
      text: `${open.kind === 'pitr' ? 'Restore' : 'Refresh'} run ${open.id} still keeps this environment’s previous database (its rollback window is open): roll it back or remove its old database first.`
    })
  const held = (await db('nivaro_hub_databases').where({ id: recordId }).first('held_by_run')) as
    | { held_by_run: unknown }
    | undefined
  if (held?.held_by_run != null && Number(held.held_by_run) !== exceptRunId && !open)
    out.push({
      id: 'held',
      state: 'fail',
      text: `Data run ${Number(held.held_by_run)} keeps this database for its rollback window: roll it back or remove its old database first.`
    })
  return out
}

// ─── locks ───────────────────────────────────────────────────────────────────

export interface EnvHold {
  release(envId?: number): Promise<void>
}

/** The environments' promotion locks (holder `data`), renewed; one can be let go on its own. */
export async function holdEnvs(lock: PromoteLock, envIds: number[]): Promise<EnvHold> {
  const held = new Map<number, string>()
  try {
    for (const envId of [...new Set(envIds)]) {
      const token = await lock.take(envId, 'data')
      if (!token) {
        const holder = lock.holder ? await lock.holder(envId).catch(() => null) : null
        const r = lockHolderRefusal(
          holder,
          {
            code: 'ENV_BUSY',
            message: 'Something else is changing this environment — wait for it to end.'
          },
          'data'
        )
        throw new DataError('ENV_BUSY', r.message)
      }
      held.set(envId, token)
    }
  } catch (err) {
    for (const [e, t] of held) await lock.release(e, t)
    throw err
  }
  const timer = setInterval(() => {
    for (const [e, t] of held) void lock.renew(e, t).catch(() => undefined)
  }, LOCK_RENEW_MS)
  timer.unref?.()
  return {
    async release(envId) {
      for (const [e, t] of [...held]) {
        if (envId !== undefined && e !== envId) continue
        held.delete(e)
        await lock.release(e, t).catch(() => undefined)
      }
      if (!held.size) clearInterval(timer)
    }
  }
}

// ─── run ─────────────────────────────────────────────────────────────────────

interface InstantCtx {
  plan: InstantPlan
  source: EnvData
  target: EnvData
  entries: EnvKeepEntry[]
  fit: InstantFit
  by: string | null
}

const sleepOf = (deps: InstantDeps) =>
  deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))

function instantBody(c: InstantCtx, hold: EnvHold, deps: InstantDeps) {
  const chFor = deps.channel ?? appChannelFor
  const sleep = sleepOf(deps)
  return async (ctx: RunCtx) => {
    const ch = await chFor(c.target.env.id)
    const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    if (art.old_record_id === undefined)
      await save({
        method: 'neon_branch',
        old_record_id: c.fit.target.record_id,
        old_server_id: c.fit.target.server_id
      })
    const actor = await runActor(c.by, deps)
    const opener = deps.dbOpener ?? withDatabaseExec
    const openRecord = await openRecordOf(deps)
    const tFit = c.fit.target
    const sFit = c.fit.source
    await ctx.step('maintenance_on', () =>
      setMaintenance(ch, c.target.env.id, true, art, save, sleep)
    )
    await ctx.step('keep_capture', async () => {
      const saved = await opener(await openRecord(tFit.record_id), (exec) =>
        captureKeepSet(runnerOf(exec), {
          entries: c.entries,
          direction: `${c.source.env.key}-to-${c.target.env.key}`,
          sourceDb: sFit.database,
          targetDb: tFit.database
        })
      )
      const json = JSON.stringify(saved)
      if (Buffer.byteLength(json) > 8 * 1024 * 1024)
        throw new DataError(
          'PLAN_BLOCKED',
          'What the target keeps is over 8 MB: the Hub does not hold that much; nothing was changed.'
        )
      await ctx.patch({ keepSecret: sealSecret(json) })
      const rows = saved.entries.reduce((n, e) => n + e.rows.length, 0)
      return `${saved.entries.length} entries, ${rows} rows saved (sealed).`
    })
    await ctx.step('branch', async () => {
      // The source may not have moved on since the plan (its lock is held now).
      const v = await (await chFor(c.source.env.id)).version()
      if (v !== c.plan.source.version)
        throw new DataError(
          'VERSION_MISMATCH',
          `The source now runs ${v ?? 'an unknown version'}, not ${c.plan.source.version}: plan again.`
        )
      return stepNeonBranch(
        ctx,
        art,
        save,
        {
          connectionId: sFit.connection_id,
          appId: c.target.app.id,
          envId: c.target.env.id,
          projectRow: sFit.project.row_id,
          parentBranch: sFit.branch.neon_id,
          at: c.plan.neon.at,
          name: `${c.target.app.key}-${c.target.env.key}-refresh-${ctx.id}`,
          endpoint: tFit.endpoint ?? sFit.endpoint
        },
        actor,
        deps
      )
    })
    await ctx.step('password', () =>
      stepNeonPassword(
        ctx,
        art,
        save,
        {
          connectionId: sFit.connection_id,
          appId: c.target.app.id,
          envId: c.target.env.id,
          role: String(sFit.login)
        },
        actor,
        deps
      )
    )
    await ctx.step('records', async () => {
      const conn: HubDbConnection = {
        engine: 'pg',
        host: await neonHost(art, tFit.pooled, deps),
        port: 5432,
        database: sFit.database,
        user: String(sFit.login),
        password: await neonPassword(art, deps),
        ssl_mode: (tFit.ssl_mode as HubDbConnection['ssl_mode']) ?? 'require',
        trust_server_cert: false
      }
      const note = await stepRecords(art, save, {
        runId: ctx.id,
        by: c.by,
        serverName: `${c.target.app.name} ${c.target.env.key} refreshed copy (run ${ctx.id})`,
        resourceRow: Number(art.new_branch_row),
        conn,
        notes: `Neon branch made by Hub data run ${ctx.id} (instant refresh of ${c.target.env.key} from ${c.source.env.key}).`
      })
      return `${note} ${await stepCheckCopy(conn, deps)}`
    })
    let saved: SavedKeepSet | null = null
    await ctx.step('keep_apply', async () => {
      const plain = openSecret(await readKeepSecret(ctx.id))
      if (!plain)
        throw new DataError(
          'NO_ROLLBACK',
          'The saved keep set is gone: abandon this refresh and plan again.'
        )
      saved = JSON.parse(plain) as SavedKeepSet
      const results = await opener(await openRecord(Number(art.new_record_id)), (exec) =>
        applyKeepSet(runnerOf(exec), saved as SavedKeepSet, sFit.database)
      )
      const errors = results.flatMap((r) => r.errors)
      const current = (await readRun(ctx.id))?.result ?? {}
      await ctx.patch({
        result: {
          ...current,
          keep: results.map((r) => ({
            id: r.id,
            written: r.written,
            inserted: r.inserted,
            skipped: r.skipped,
            errors: r.errors.length
          }))
        }
      })
      return {
        note: `${results.reduce((n, r) => n + r.written, 0)} rows put back${errors.length ? `, ${errors.length} errors` : ''}.`,
        warn: errors.length > 0
      }
    })
    await ctx.step('safety', async () => {
      if (!saved) {
        const plain = openSecret(await readKeepSecret(ctx.id))
        saved = plain ? (JSON.parse(plain) as SavedKeepSet) : null
      }
      const actions = await opener(await openRecord(Number(art.new_record_id)), (exec) =>
        runSafetyPass(runnerOf(exec), {
          readDb: sFit.database,
          writeDb: sFit.database,
          instanceKey: null,
          saved,
          dry: false
        })
      )
      return {
        note: actions
          .map((a) => `${a.label}: ${a.count}`)
          .join('; ')
          .slice(0, 400),
        warn: actions.some((a) => a.error)
      }
    })
    await ctx.step('switch', async () => {
      const note = await switchDatabase(
        art,
        save,
        'switch',
        {
          runId: ctx.id,
          envId: c.target.env.id,
          envKey: c.target.env.key,
          by: c.by,
          from: tFit.record_id,
          to: Number(art.new_record_id),
          beforeApply: () => hold.release(c.target.env.id),
          // An instant refresh is an ordinary Apply now: freezes and deploy windows apply.
          freezeExempt: false
        },
        deps
      )
      // The rollback window opens only once the app answers on the copy (review CRITICAL).
      const sure = await confirmSwitch(ctx, art, save, {
        envId: c.target.env.id,
        answers: () => ch.version()
      })
      return sure ? note : { warn: true, note: `${note} The app has not answered on it yet.` }
    })
    await ctx.step('maintenance_off', async () => {
      try {
        return await setMaintenance(ch, c.target.env.id, false, art, save, sleep)
      } catch (err) {
        return {
          warn: true,
          note: `Maintenance could not be put back (${errText(err).slice(0, 120)}): lift it on the app.`
        }
      }
    })
    await ctx.step('verify', async () => {
      const sure = await confirmSwitch(ctx, art, save, {
        envId: c.target.env.id,
        answers: () => ch.version()
      })
      if (!sure)
        return {
          warn: true,
          note: 'The target did not answer on the copy yet: both databases are kept (no window, no clean-up) until it does — roll back, or resume to check again.'
        }
      return `The target answers on the copy; the old database is kept ${ROLLBACK_HOURS} h.`
    })
    return { artifact: { ...art } }
  }
}

/** A failed run that never started its switch puts the target's maintenance back. */
function instantCleanup(c: InstantCtx, hold: EnvHold, deps: InstantDeps) {
  return async (ctx: RunCtx, failed: boolean) => {
    try {
      if (!failed) return
      const run = await readRun(ctx.id)
      const art = run?.artifact ?? {}
      if ((art.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null) return
      const took = run?.steps.find((s) => s.key === 'maintenance_on')
      if (!took || took.state === 'pending') return
      const ch = await (deps.channel ?? appChannelFor)(c.target.env.id)
      await setMaintenance(
        ch,
        c.target.env.id,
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

async function keepEntriesFor(targetEnvId: number, deps: InstantDeps): Promise<EnvKeepEntry[]> {
  const a = await targetAnswer(await (deps.channel ?? appChannelFor)(targetEnvId))
  if (!a)
    throw new DataError(
      'TARGET_UNVERIFIED',
      'The target app did not answer what it keeps: nothing was started.'
    )
  return trustedKeeps(a.keeps).keeps
}

async function contextFor(
  plan: InstantPlan,
  entries: EnvKeepEntry[],
  by: string | null,
  deps: InstantDeps
): Promise<InstantCtx> {
  const [source, target] = await Promise.all([
    envData(plan.source.env_id),
    envData(plan.target.env_id)
  ])
  const shape = deps.shape ?? readDbShape
  const fit = instantFit(await shape(source), await shape(target), target.env.id, target.app.id)
  if (!fit.fits)
    throw new DataError('TARGET_CHANGED', `The databases changed since the plan: ${fit.why}`)
  if (
    fit.target.record_id !== plan.neon.target_record ||
    fit.target.server_id !== plan.neon.target_server ||
    fit.source.record_id !== plan.neon.source_record
  )
    throw new DataError(
      'TARGET_CHANGED',
      'The environments point at other databases than this refresh was planned on.'
    )
  return { plan, source, target, entries, fit, by }
}

/** Starts an instant refresh from its (already checked) plan. */
export async function startInstantRefresh(
  plan: InstantPlan,
  by: string | null,
  deps: InstantDeps = {}
): Promise<number> {
  const c = await contextFor(plan, await keepEntriesFor(plan.target.env_id, deps), by, deps)
  await runActor(by, deps)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [
    plan.target.env_id,
    plan.source.env_id
  ])
  try {
    return await startDataRun({
      kind: 'refresh',
      environmentId: plan.target.env_id,
      sourceEnvironmentId: plan.source.env_id,
      envIds: [plan.target.env_id, plan.source.env_id],
      steps: INSTANT_STEPS,
      plan: {
        ...plan,
        entries: c.entries.map((e) => e.id),
        fit: c.fit,
        // The one source the engine lets this run's changes copy (gates.ts copySourceRefusal).
        copy_source_row: c.fit.source.branch.row_id ?? c.fit.source.project.row_id
      } as unknown as Record<string, unknown>,
      planHash: plan.plan_hash,
      by,
      deps,
      body: instantBody(c, hold, deps),
      cleanup: instantCleanup(c, hold, deps)
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

/** Continues an interrupted or failed instant refresh (the switch's own state decides). */
export async function resumeInstantRefresh(run: DataRun, deps: InstantDeps = {}): Promise<void> {
  await assertGate('refresh_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = run.plan as unknown as InstantPlan & { entries?: string[] }
  const known = new Map(CORE_KEEPS.map((e) => [e.id, e]))
  const a = await targetAnswer(await (deps.channel ?? appChannelFor)(plan.target.env_id)).catch(
    () => null
  )
  for (const e of trustedKeeps(a?.keeps).keeps) known.set(e.id, e)
  const entries = (plan.entries ?? [])
    .map((id) => known.get(id))
    .filter((e): e is EnvKeepEntry => !!e)
  const switched = (run.artifact?.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null
  let c: InstantCtx
  if (switched) {
    // The target may already run on the copy: the shapes recorded at the start decide.
    const fit = (plan as unknown as { fit?: InstantFit }).fit
    if (!fit?.fits) throw new DataError('NOT_RESUMABLE', 'This refresh has no recorded shape.')
    const [source, target] = await Promise.all([
      envData(plan.source.env_id),
      envData(plan.target.env_id)
    ])
    c = { plan, source, target, entries, fit, by: run.started_by }
  } else c = await contextFor(plan, entries, run.started_by, deps)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [
    plan.target.env_id,
    plan.source.env_id
  ])
  try {
    await resumeDataRun(run.id, {
      envIds: [plan.target.env_id, plan.source.env_id],
      statuses: ['interrupted', 'failed'],
      deps,
      body: instantBody(c, hold, deps),
      cleanup: instantCleanup(c, hold, deps)
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

// ─── rollback ────────────────────────────────────────────────────────────────

/** The steps of switching back and deleting the copy (shared with a restore's rollback). */
export function switchBackBody(
  orig: DataRun,
  o: { envId: number; envKey: string; by: string | null; hold: EnvHold; actorBy: string | null },
  deps: CopyDeps
) {
  return async (ctx: RunCtx) => {
    const art: Art = { ...((await readRun(ctx.id))?.artifact ?? {}) }
    const save: Save = async (extra) => {
      Object.assign(art, extra)
      await ctx.patch({ artifact: { ...art } })
    }
    const oa = (orig.artifact ?? {}) as Art
    const oldRecord = Number(oa.old_record_id)
    const newRecord = Number(oa.new_record_id)
    if (!art.retire) await save(listed(art, 'retire', 'resources', oa.made?.resources ?? []))
    const actor = await runActor(o.actorBy, deps)
    await ctx.step('switch_back', async () => {
      const env = (await db('nivaro_hub_environments').where({ id: o.envId }).first('db_ref')) as
        | { db_ref: string | null }
        | undefined
      // A switch that never took (the deploy failed before the swap) leaves nothing to undo.
      if (
        newRecord &&
        env?.db_ref !== `hub-db:${newRecord}` &&
        env?.db_ref === `hub-db:${oldRecord}`
      )
        return { skipped: true, note: 'The environment already runs on its old database.' }
      return switchDatabase(
        art,
        save,
        'switch_back',
        {
          runId: orig.id,
          envId: o.envId,
          envKey: o.envKey,
          by: o.by,
          from: newRecord,
          to: oldRecord,
          beforeApply: () => o.hold.release(o.envId),
          // Switching back is a rollback: freezes and deploy windows do not stop it.
          freezeExempt: true
        },
        deps
      )
    })
    await patchRun(orig.id, {
      artifact: { ...oa, rolled_back_at: new Date().toISOString(), rollback_run: ctx.id },
      keepSecret: null,
      expiresAt: null,
      ...(['interrupted', 'failed'].includes(orig.status)
        ? { status: 'cancelled' as const, finished: true }
        : {})
    })
    await ctx.step('remove_copy', async () => {
      const { holdDatabase } = await import('../db/databases.js')
      await holdDatabase(oldRecord, null).catch(() => undefined)
      const kept = await removeRecords(orig.id, oa.made?.records ?? [], oa.made?.servers ?? [])
      const deleted = await deleteListed(
        ctx,
        art,
        save,
        'remove',
        oa.made?.resources ?? [],
        actor,
        deps
      )
      return {
        note: `${deleted}${kept.length ? ` Kept: ${kept.join('; ')}.` : ''}`,
        warn: kept.length > 0
      }
    })
    return {}
  }
}

export async function startInstantRollback(
  run: DataRun,
  body: Record<string, unknown>,
  by: string | null,
  deps: InstantDeps = {}
): Promise<number> {
  const { newestRefreshRun } = await import('./refresh.js')
  const why = instantRollbackRefusal(run, new Date(), await newestRefreshRun(run.environment_id))
  if (why)
    throw new DataError(
      why.includes('ended')
        ? 'ROLLBACK_EXPIRED'
        : why.includes('newer')
          ? 'NOT_NEWEST'
          : 'NO_ROLLBACK',
      why
    )
  await assertGate('refresh_enabled', deps.gate ? await deps.gate() : undefined)
  const plan = run.plan as unknown as InstantPlan
  if (typeof body.confirm !== 'string' || body.confirm.trim() !== plan.target.database)
    throw new DataError(
      'CONFIRM_MISMATCH',
      `Type the database the refresh replaced (${plan.target.database}) to roll back.`,
      400
    )
  const target = await envData(run.environment_id)
  await runActor(by, deps)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [run.environment_id])
  try {
    return await startDataRun({
      kind: 'refresh_rollback',
      environmentId: run.environment_id,
      sourceEnvironmentId: run.source_environment_id,
      envIds: [run.environment_id],
      steps: INSTANT_ROLLBACK_STEPS,
      plan: { refresh_run: run.id, method: 'neon_branch', database: plan.target.database },
      by,
      deps,
      cleanup: async () => hold.release(),
      body: switchBackBody(
        run,
        { envId: target.env.id, envKey: target.env.key, by, hold, actorBy: by },
        deps
      )
    })
  } catch (err) {
    await hold.release()
    throw err
  }
}

/** Continues an interrupted (or failed) instant-refresh rollback. */
export async function resumeInstantRollback(rb: DataRun, deps: InstantDeps = {}): Promise<void> {
  const orig = await readRun(Number(rb.plan?.refresh_run))
  if (!orig) throw new DataError('NOT_FOUND', 'The refresh this rollback undoes is gone.', 404)
  const target = await envData(rb.environment_id)
  const hold = await holdEnvs(deps.promoteLock ?? defaultPromoteLock(), [rb.environment_id])
  try {
    await resumeDataRun(rb.id, {
      envIds: [rb.environment_id],
      statuses: ['interrupted', 'failed'],
      deps,
      cleanup: async () => hold.release(),
      body: switchBackBody(
        orig,
        {
          envId: target.env.id,
          envKey: target.env.key,
          by: rb.started_by,
          hold,
          actorBy: rb.started_by
        },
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
 * Pure (ruling R9): which old Neon rows a window end may delete — the old branch when it belongs
 * to the environment (or the app), is not the primary branch, has no child branches and carries
 * no other Hub database, plus the rows that hang off it (compute, databases, roles).
 */
export function retirableBranch(o: {
  branch: {
    id: number
    type: string
    deleted: boolean
    primary: boolean
    children: number
    environment_id: number | null
    app_id: number | null
  } | null
  envId: number
  appId: number
  otherRecords: number
  dependents: number[]
}): { ids: number[]; kept: string | null } {
  const b = o.branch
  if (!b || b.deleted || b.type !== 'neon.branch') return { ids: [], kept: null }
  if (b.app_id !== o.appId || (b.environment_id != null && b.environment_id !== o.envId))
    return { ids: [], kept: 'the old branch belongs to another environment: kept' }
  if (b.primary) return { ids: [], kept: 'the old branch is the project’s primary branch: kept' }
  if (b.children > 0) return { ids: [], kept: 'the old branch has child branches: kept' }
  if (o.otherRecords > 0)
    return {
      ids: [],
      kept: `the old branch still holds ${o.otherRecords} other Hub database(s): kept`
    }
  return { ids: [...o.dependents, b.id], kept: null }
}

/** The rows that point at a resource through a ref (a branch's compute, databases and roles). */
export async function dependentsOf(rowId: number, connectionId: number): Promise<number[]> {
  const { listResources } = await import('../providers/store.js')
  return (await listResources({ connectionId }))
    .filter((r) => r.id !== rowId && r.refs.some((x) => x.resourceId === rowId))
    .map((r) => r.id)
}

/**
 * Window end of an instant refresh (also "Remove the old copy now"): the copy stops being held,
 * the old record goes, and the old branch is deleted where that is safe (retirableBranch); every
 * thing kept is named on the run. Never throws for one part.
 */
export async function retireInstant(
  run: DataRun,
  by: string | null,
  deps: InstantDeps = {}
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
  const branch = server?.resource_id != null ? await readResource(Number(server.resource_id)) : null
  const plan = run.plan as unknown as InstantPlan | null
  const app = plan?.app?.id ?? null
  const decision =
    branch && app != null
      ? retirableBranch({
          branch: {
            id: branch.id,
            type: branch.type,
            deleted: !!branch.deleted_at,
            primary: branch.observed?.fields?.default === true,
            children: Number(branch.observed?.fields?.children ?? 0),
            environment_id: branch.environment_id,
            app_id: branch.app_id
          },
          envId: run.environment_id,
          appId: app,
          otherRecords: await recordsOnResource(branch.id, oldRecord),
          dependents: await dependentsOf(branch.id, branch.connection_id)
        })
      : { ids: [], kept: null }
  if (decision.kept) kept.push(decision.kept)
  kept.push(...(await removeRecords(run.id, [oldRecord], decision.ids.length ? [oldServer] : [])))
  if (decision.ids.length) {
    await save(listed(art, 'retire', 'resources', decision.ids))
    try {
      const actor = await runActor(by ?? run.started_by, deps)
      kept.push(await deleteListed({ id: run.id }, art, save, 'retire', decision.ids, actor, deps))
    } catch (err) {
      kept.push(
        `the old branch could not be deleted (${errText(err).slice(0, 200)}): a Hub administrator removes it`
      )
    }
  }
  await patchRun(run.id, {
    keepSecret: null,
    expiresAt: null,
    artifact: {
      ...art,
      retired_at: new Date().toISOString(),
      rollback_deleted_at: new Date().toISOString(),
      retire_notes: kept
    }
  })
  return (await readRun(run.id)) as DataRun
}

/** Abandons an instant refresh that never switched: maintenance back, the copy deleted. */
export async function abandonInstant(run: DataRun, deps: InstantDeps = {}): Promise<void> {
  const art = (run.artifact ?? {}) as Art
  if ((art.switch as { deploy_id?: unknown } | undefined)?.deploy_id != null)
    throw new DataError(
      'RUN_ENDED',
      'This refresh already switched the target: roll it back instead.'
    )
  const took = run.steps.find((s) => s.key === 'maintenance_on')
  if (took && took.state !== 'pending') {
    const ch = await (deps.channel ?? appChannelFor)(run.environment_id)
    await setMaintenance(
      ch,
      run.environment_id,
      false,
      art,
      async () => {},
      async () => {}
    ).catch(() => undefined)
  }
  await removeRecords(run.id, art.made?.records ?? [], art.made?.servers ?? [])
  if (art.made?.resources?.length) {
    const actor = await runActor(run.started_by, deps).catch(() => null)
    if (actor)
      await deleteListed(
        { id: run.id },
        art,
        async (extra) => {
          Object.assign(art, extra)
          await patchRun(run.id, { artifact: { ...art } })
        },
        'abandon',
        art.made.resources,
        actor,
        deps
      ).catch(() => undefined)
  }
}
