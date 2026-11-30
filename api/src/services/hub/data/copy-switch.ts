import { db } from '../../../db/index.js'
import type { HubDbConnection } from '../db/connection.js'
import { createServer, HubDbError, validateServerInput } from '../db/servers.js'
import type { HubActor, PlanRequest } from '../providers/engine/contract.js'
import type { CarriedOutcome, CarriedRun } from '../providers/hooks/carried.js'
import type { HubResourceChangeRow, HubResourceRow } from '../providers/store.js'
import { errText } from './env-db.js'
import type { RunCtx, RunnerDeps } from './runner.js'
import { DataError } from './types.js'

/**
 * hubx neon: the parts an instant refresh (Neon) and a point-in-time restore (Neon, RDS) share.
 *
 *  - Every provider write is a CARRIED change (origin `{kind: 'data', runId}`, engine/gates.ts
 *    judgeDataOrigin): planned, started and waited for through providers/hooks/carried.ts. The
 *    change id is kept in the run's artifact BEFORE it starts (`changes.<key>`), so a resumed run
 *    picks the same change up instead of making a second branch or instance.
 *  - What a run makes is listed in its artifact (`made.resources | records | servers`), what it
 *    may remove at the window end in `retire.resources`: the engine lets a data run delete only
 *    what it listed.
 *  - The switch is the environment's own Apply now with the database record swapped inside its
 *    lock (StartHooks.onLocked), freeze-exempt like a rollback (`freezeExempt: 'data'`).
 *
 * Nothing here writes a password in the clear: a role's new password is read from the role's
 * sealed output (engine/bindings.ts openOutputForCredentialLink) and goes straight into the new
 * record's sealed connection.
 */

export interface CopyDeps extends RunnerDeps {
  /** Plans / starts / waits for one carried change (default providers/hooks/carried.ts). */
  carried?: (o: CarriedRun) => Promise<CarriedOutcome>
  /** The person a run acts for (default carried.ts hubActorForUser). */
  actorFor?: (userId: string | null) => Promise<HubActor | null>
  readChange?: (id: number) => Promise<HubResourceChangeRow | null>
  readResource?: (id: number) => Promise<HubResourceRow | null>
  /** Asks the provider again for a resource's outputs (default engine/bindings.ts rereadOutputs). */
  rereadOutputs?: (rowId: number) => Promise<void>
  /** One sealed output (default openOutputForCredentialLink / plainOutput). */
  openOutput?: (
    rowId: number,
    expect: { provider: string; type: string; key: string }
  ) => Promise<string | null>
  /** Re-reads one resource from its provider (default observe.ts observeOne; reads only). */
  observe?: (rowId: number) => Promise<void>
  /** Apply now with hooks (default promote-run.ts startStackApply). */
  apply?: (
    envId: number,
    req: {
      confirm: string
      user: { id: string } | null
      /** Only a restore and a rollback (never an instant refresh: it respects freezes). */
      freezeExempt?: 'data'
      hooks: {
        onLocked?: () => Promise<void>
        onEnd?: (ok: boolean, deployId: number | null) => Promise<void>
      }
    }
  ) => Promise<{ deployId: number }>
  /** Waits for a deploy to end and answers its status (default: awaitPromotion + the row). */
  waitDeploy?: (deployId: number) => Promise<string>
  /** Signs in to the copy with its new login (default: SELECT on nivaro_migrations). */
  checkCopy?: (conn: HubDbConnection) => Promise<void>
  sleep?: (ms: number) => Promise<void>
}

export type Art = Record<string, unknown> & {
  made?: { resources?: number[]; records?: number[]; servers?: number[] }
  retire?: { resources?: number[] }
  changes?: Record<string, number>
}

export type Save = (extra: Partial<Art>) => Promise<void>

const sleepOf = (deps: CopyDeps) =>
  deps.sleep ??
  ((ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms)
      t.unref?.()
    }))

async function carriedOf(deps: CopyDeps) {
  if (deps.carried) return deps.carried
  return (await import('../providers/hooks/carried.js')).runCarriedChange
}
async function readChangeOf(deps: CopyDeps) {
  if (deps.readChange) return deps.readChange
  return (await import('../providers/store.js')).readChange
}
async function readResourceOf(deps: CopyDeps) {
  if (deps.readResource) return deps.readResource
  return (await import('../providers/store.js')).readResource
}

/** The run's actor: the admin who started it (data runs are admin only). */
export async function runActor(by: string | null, deps: CopyDeps): Promise<HubActor> {
  const actorFor = deps.actorFor ?? (await import('../providers/hooks/carried.js')).hubActorForUser
  const a = await actorFor(by)
  if (!a?.isAdmin)
    throw new DataError(
      'CHANGE_FAILED',
      'The administrator who started this run is no longer an active Hub administrator: an administrator starts it again.'
    )
  return a
}

/** Adds ids to one of the artifact's lists (made.resources, retire.resources …), deduplicated. */
export function listed(art: Art, path: 'made' | 'retire', key: string, ids: number[]): Art {
  const box = { ...((art[path] as Record<string, unknown> | undefined) ?? {}) }
  const have = Array.isArray(box[key]) ? (box[key] as number[]) : []
  box[key] = [...new Set([...have, ...ids.filter((x) => Number.isSafeInteger(x))])]
  return { ...art, [path]: box }
}

/**
 * Runs one carried change of the run (`key` names it in the artifact) and answers its row once it
 * is applied; anything else stops the step with the change's own code and words.
 */
export async function runChange(
  ctx: Pick<RunCtx, 'id'>,
  art: Art,
  save: Save,
  key: string,
  req: PlanRequest,
  actor: HubActor,
  deps: CopyDeps
): Promise<HubResourceChangeRow> {
  const run = await carriedOf(deps)
  const changes = { ...(art.changes ?? {}) }
  const out = await run({
    req,
    actor,
    origin: { kind: 'data', runId: ctx.id },
    changeId: changes[key] ?? null,
    onPlanned: async (id) => {
      changes[key] = id
      await save({ changes: { ...changes } })
    },
    // The run's own typed confirmation (the environment key / database name) covers it.
    confirmed: true,
    deadlineMs: 2 * 60 * 60_000,
    ...(deps.sleep ? { sleep: deps.sleep, pollMs: 1 } : {})
  })
  if (out.changeId && changes[key] !== out.changeId) {
    changes[key] = out.changeId
    await save({ changes: { ...changes } })
  }
  if (out.status === 'pending_approval')
    throw new DataError(
      'CHANGE_FAILED',
      `The provider change (${out.changeId}) waits for an approval: approve it, then resume.`
    )
  if (out.status !== 'applied')
    throw new DataError(
      'CHANGE_FAILED',
      `The provider change (${out.changeId}) did not apply: ${out.message} (${out.code}). Resume tries it again.`
    )
  const row = await (await readChangeOf(deps))(out.changeId)
  if (!row) throw new DataError('CHANGE_FAILED', 'The provider change is gone.')
  return row
}

/** The resource rows a change's steps made or touched, in op order. */
export function stepRows(change: HubResourceChangeRow): Array<number | null> {
  const n = change.plan?.ops.length ?? change.steps.length
  const out: Array<number | null> = []
  for (let i = 0; i < n; i++) {
    const s = change.steps.find((x) => x.index === i)
    out.push(s?.resourceId ?? change.plan?.resourceIds?.[i] ?? null)
  }
  return out
}

// ─── Neon ────────────────────────────────────────────────────────────────────

export interface NeonCopyInput {
  connectionId: number
  appId: number
  envId: number
  projectRow: number
  /** Neon's id of the parent branch; null = the project's primary branch. */
  parentBranch: string | null
  /** Branch from the parent as it was then (ISO UTC); null = as it is now. */
  at: string | null
  name: string
  endpoint: { min_cu: number | null; max_cu: number | null; suspend_s: number | null } | null
}

/** Pure: the carried change that makes the branch and its compute (one change, two creates). */
export function neonCopyRequest(o: NeonCopyInput): PlanRequest {
  const project = { resourceId: o.projectRow }
  const ep: Record<string, unknown> = {
    project,
    branch: { resourceId: -1 },
    type: 'read_write'
  }
  if (o.endpoint?.min_cu != null) ep.minCu = o.endpoint.min_cu
  if (o.endpoint?.max_cu != null) ep.maxCu = o.endpoint.max_cu
  if (o.endpoint?.suspend_s != null) ep.suspendTimeoutSeconds = o.endpoint.suspend_s
  return {
    connectionId: o.connectionId,
    scope: 'app',
    appId: o.appId,
    environmentId: o.envId,
    ops: [
      {
        action: 'create',
        type: 'neon.branch',
        fields: {
          project,
          name: o.name,
          ...(o.parentBranch ? { parent: o.parentBranch } : {}),
          ...(o.at ? { parentTimestamp: o.at } : {})
        }
      },
      { action: 'create', type: 'neon.endpoint', fields: ep }
    ]
  }
}

/** Step: the new branch + its compute. Records both rows as made by the run. */
export async function stepNeonBranch(
  ctx: RunCtx,
  art: Art,
  save: Save,
  o: NeonCopyInput,
  actor: HubActor,
  deps: CopyDeps
): Promise<string> {
  const change = await runChange(ctx, art, save, 'branch', neonCopyRequest(o), actor, deps)
  const [branchRow, endpointRow] = stepRows(change)
  if (!branchRow) throw new DataError('CHANGE_FAILED', 'The new branch has no Hub row.')
  const branch = await (await readResourceOf(deps))(branchRow)
  if (!branch?.external_id) throw new DataError('CHANGE_FAILED', 'The new branch has no Neon id.')
  const ids = [branchRow, ...(endpointRow ? [endpointRow] : [])]
  await save({
    ...listed(art, 'made', 'resources', ids),
    new_branch_row: branchRow,
    new_branch: branch.external_id,
    ...(endpointRow ? { new_endpoint_row: endpointRow } : {})
  })
  return `Branch ${branch.name ?? branch.external_id} made${o.at ? ` from ${o.at}` : ''}, with its own compute.`
}

/**
 * Step: the copy's login gets a password of its own (ruling R2). The role came over with the
 * branch: adopt it on the new branch, then reset its password (two carried changes); the new
 * password is the role's sealed output. Answers nothing: the password goes into the record.
 */
export async function stepNeonPassword(
  ctx: RunCtx,
  art: Art,
  save: Save,
  o: { connectionId: number; appId: number; envId: number; role: string },
  actor: HubActor,
  deps: CopyDeps
): Promise<string> {
  const branch = String(art.new_branch ?? '')
  if (!branch.includes('/')) throw new DataError('CHANGE_FAILED', 'The new branch is not known.')
  const req = (ops: PlanRequest['ops']): PlanRequest => ({
    connectionId: o.connectionId,
    scope: 'app',
    appId: o.appId,
    environmentId: o.envId,
    ops
  })
  let roleRow = Number(art.new_role_row) || null
  if (!roleRow) {
    const adopted = await runChange(
      ctx,
      art,
      save,
      'role',
      req([{ action: 'adopt', type: 'neon.role', externalId: `${branch}/${o.role}` }]),
      actor,
      deps
    )
    roleRow = stepRows(adopted)[0]
    if (!roleRow) throw new DataError('CHANGE_FAILED', 'The copy’s login has no Hub row.')
    await save({ ...listed(art, 'made', 'resources', [roleRow]), new_role_row: roleRow })
  }
  await runChange(
    ctx,
    art,
    save,
    'password',
    req([{ action: 'update', resourceId: roleRow, fields: { resetPassword: true } }]),
    actor,
    deps
  )
  return `The login ${o.role} on the copy has a password of its own (the old one does not open it).`
}

/** The new password of the copy's login (the role's sealed output); throws when Neon gave none. */
export async function neonPassword(art: Art, deps: CopyDeps): Promise<string> {
  const row = Number(art.new_role_row)
  const open =
    deps.openOutput ?? (await import('../providers/engine/bindings.js')).openOutputForCredentialLink
  const want = { provider: 'neon', type: 'neon.role', key: 'password' }
  let pw = await open(row, want)
  if (!pw) {
    await rereadOf(deps)(row).catch(() => undefined)
    pw = await open(row, want)
  }
  if (!pw)
    throw new DataError(
      'CHANGE_FAILED',
      'Neon did not hand out the new password: resume to ask again.'
    )
  return pw
}

function rereadOf(deps: CopyDeps) {
  if (deps.rereadOutputs) return deps.rereadOutputs
  return async (rowId: number) => {
    const { rereadOutputs } = await import('../providers/engine/bindings.js')
    const r = await (await readResourceOf(deps))(rowId)
    if (r) await rereadOutputs(r)
  }
}

/**
 * The copy's host as the app reached the old one: the branch's pooled host (its `host` output)
 * when the old record went through Neon's pooler, else the compute's own host.
 */
export async function neonHost(art: Art, pooled: boolean, deps: CopyDeps): Promise<string> {
  const read = await readResourceOf(deps)
  if (pooled) {
    const branchRow = Number(art.new_branch_row)
    const open =
      deps.openOutput ??
      (async (id: number, e: { key: string }) => {
        const { plainOutput } = await import('../providers/engine/bindings.js')
        return plainOutput(id, e.key)
      })
    const want = { provider: 'neon', type: 'neon.branch', key: 'host' }
    let host = await open(branchRow, want)
    if (!host) {
      await rereadOf(deps)(branchRow).catch(() => undefined)
      host = await open(branchRow, want)
    }
    if (host) return host
  }
  const ep = Number(art.new_endpoint_row) ? await read(Number(art.new_endpoint_row)) : null
  const host = ep?.observed?.fields?.host
  if (typeof host === 'string' && host) {
    if (!pooled) return host
    // The pooled host is the compute's host with `-pooler` after its first label.
    const [first, ...rest] = host.split('.')
    return [`${first}-pooler`, ...rest].join('.')
  }
  throw new DataError('CHANGE_FAILED', 'Neon did not say the copy’s host yet: resume to ask again.')
}

// ─── Records ─────────────────────────────────────────────────────────────────

/**
 * Step: the copy as Hub records — a database server linked to the new branch / instance (manual,
 * no stored login unless one is given) and a ready database record held by the run. Idempotent:
 * ids already in the artifact are kept.
 */
export async function stepRecords(
  art: Art,
  save: Save,
  o: {
    runId: number
    by: string | null
    serverName: string
    resourceRow: number
    conn: HubDbConnection
    admin?: { user: string; password: string } | null
    notes: string
  }
): Promise<string> {
  let serverId = Number(art.new_server_id) || null
  if (!serverId) {
    const checked = validateServerInput({
      name: o.serverName.slice(0, 200),
      engine: o.conn.engine,
      host: o.conn.host,
      port: o.conn.port,
      provision_mode: o.admin ? 'automatic' : 'manual',
      ssl_mode: o.conn.ssl_mode,
      trust_server_cert: o.conn.trust_server_cert,
      notes: o.notes,
      ...(o.admin ? { admin_secret: o.admin } : {}),
      resource_id: o.resourceRow
    })
    if (!checked.ok) throw new DataError('CHANGE_FAILED', `${checked.code}: ${checked.message}`)
    try {
      serverId = (await createServer(checked.row)).id
    } catch (e) {
      if (e instanceof HubDbError) throw new DataError('CHANGE_FAILED', e.message)
      throw e
    }
    await save({ ...listed(art, 'made', 'servers', [serverId]), new_server_id: serverId })
  }
  let recordId = Number(art.new_record_id) || null
  if (!recordId) {
    const { recordCopyDatabase } = await import('../db/databases.js')
    recordId = await recordCopyDatabase({
      serverId,
      connection: o.conn,
      runId: o.runId,
      by: o.by
    })
    await save({ ...listed(art, 'made', 'records', [recordId]), new_record_id: recordId })
  }
  return `Recorded the copy (database server ${serverId}, database ${recordId}), kept for this run.`
}

/** Step: the copy answers its new login (a starting compute is given a few tries). */
export async function stepCheckCopy(conn: HubDbConnection, deps: CopyDeps): Promise<string> {
  const check =
    deps.checkCopy ??
    (async (c: HubDbConnection) => {
      const { withDatabaseExec } = await import('./env-db.js')
      await withDatabaseExec(c, (exec) => exec('SELECT COUNT(*) AS n FROM nivaro_migrations'))
    })
  const sleep = sleepOf(deps)
  let last: unknown = null
  for (let i = 0; i < 12; i++) {
    try {
      await check(conn)
      return 'The copy answers its own login.'
    } catch (err) {
      last = err
      await sleep(5_000)
    }
  }
  throw new DataError(
    'COPY_UNREACHABLE',
    `The copy does not answer its login yet (${errText(last).slice(0, 200)}): resume to try again.`
  )
}

// ─── The switch ──────────────────────────────────────────────────────────────

/**
 * Points the environment at record `to` (from `from`) inside its own Apply now: the swap runs once
 * the environment's promotion lock is held (onLocked), the stack is re-rendered with the new
 * DB_URL, and the step waits for the deploy. A start refused before anything deployed puts the
 * old record back (onEnd with no deploy); a deploy that failed leaves the new record in place —
 * resume applies again, a rollback switches back.
 */
export async function switchDatabase(
  art: Art,
  save: Save,
  key: 'switch' | 'switch_back',
  o: {
    runId: number
    envId: number
    envKey: string
    by: string | null
    from: number
    to: number
    /** Lets go of what the run holds before the Apply now takes the environment's lock. */
    beforeApply?: () => Promise<void>
    /**
     * A restore or a rollback switches like a rollback (freezes and deploy windows do not stop
     * it); an instant refresh's switch is an ordinary Apply now (false).
     */
    freezeExempt: boolean
  },
  deps: CopyDeps
): Promise<string> {
  const { attachDatabase, dbRef, holdDatabase } = await import('../db/databases.js')
  const sw = { ...((art[key] as Record<string, unknown> | undefined) ?? {}) }
  const wait =
    deps.waitDeploy ??
    (async (deployId: number) => {
      const { awaitPromotion } = await import('../promote-run.js')
      await awaitPromotion(deployId).catch(() => undefined)
      const sleep = sleepOf(deps)
      for (let i = 0; i < 360; i++) {
        const r = (await db('nivaro_hub_deploys').where({ id: deployId }).first('status')) as
          | { status: string }
          | undefined
        if (!r) return 'gone'
        if (r.status !== 'running') return r.status
        await sleep(5_000)
      }
      return 'running'
    })
  // A deploy an earlier try started: its outcome decides.
  if (typeof sw.deploy_id === 'number') {
    const status = await wait(sw.deploy_id)
    if (status === 'success') {
      await save({ [key]: { ...sw, done_at: new Date().toISOString() } })
      return `The environment runs on database ${o.to} (deploy ${sw.deploy_id}).`
    }
  }
  const env = (await db('nivaro_hub_environments').where({ id: o.envId }).first('db_ref')) as
    | { db_ref: string | null }
    | undefined
  if (env?.db_ref !== dbRef(o.from) && env?.db_ref !== dbRef(o.to))
    throw new DataError(
      'TARGET_CHANGED',
      'The environment points at another database than this run switches from: nothing was switched.'
    )
  // The record the environment leaves stays held for the rollback window.
  await holdDatabase(o.from, o.runId)
  const apply =
    deps.apply ??
    (async (envId: number, req: Parameters<NonNullable<CopyDeps['apply']>>[1]) => {
      const { startStackApply } = await import('../promote-run.js')
      return startStackApply(envId, req)
    })
  await o.beforeApply?.()
  let started: { deployId: number }
  try {
    started = await apply(o.envId, {
      confirm: o.envKey,
      user: o.by ? { id: o.by } : null,
      ...(o.freezeExempt ? { freezeExempt: 'data' as const } : {}),
      hooks: {
        onLocked: async () => {
          await attachDatabase(o.to, o.envId, undefined, { expect: ['ready'], heldBy: o.runId })
        },
        onEnd: async (ok, deployId) => {
          // Nothing was deployed: the environment goes back to the record it ran on.
          if (!ok && deployId === null)
            await attachDatabase(o.from, o.envId, undefined, { heldBy: o.runId }).catch(
              () => undefined
            )
        }
      }
    })
  } catch (err) {
    throw new DataError(
      'SWITCH_FAILED',
      `The environment could not be switched: ${errText(err).slice(0, 300)}`
    )
  }
  await save({ [key]: { ...sw, deploy_id: started.deployId, from: o.from, to: o.to } })
  const status = await wait(started.deployId)
  if (status !== 'success')
    throw new DataError(
      'SWITCH_FAILED',
      `The deploy that switches the environment (${started.deployId}) ended ${status}: resume tries again, a rollback switches back.`
    )
  await save({
    [key]: {
      ...sw,
      deploy_id: started.deployId,
      from: o.from,
      to: o.to,
      done_at: new Date().toISOString()
    }
  })
  return `The environment runs on the copy (deploy ${started.deployId}); the database it ran on is kept for the rollback window.`
}

// ─── Removing ────────────────────────────────────────────────────────────────

/**
 * Removes Hub records a run made or held (detach only: the database goes with its branch or
 * instance, or stays on its server) and the database servers it made once no record is left on
 * them. Answers what was kept and why.
 */
export async function removeRecords(
  runId: number,
  records: number[],
  servers: number[]
): Promise<string[]> {
  const { removeHeldDatabase } = await import('../db/databases.js')
  const kept: string[] = []
  for (const id of records)
    try {
      await removeHeldDatabase(id, runId)
    } catch (e) {
      kept.push(`database record ${id} (${(e as Error).message})`)
    }
  for (const id of servers) {
    const left = (await db('nivaro_hub_databases').where({ server_id: id }).first('id')) as
      | { id: number }
      | undefined
    if (left) {
      kept.push(`database server ${id} (it still holds database record ${left.id})`)
      continue
    }
    await db('nivaro_hub_db_servers').where({ id }).del()
  }
  return kept
}

/**
 * Deletes provider resources a run listed, through one carried change per scope (environment /
 * app level). Resources already gone are skipped. RDS instances get deletion protection turned
 * off first (a separate change), then the adapter deletes them with a final snapshot.
 */
export async function deleteListed(
  ctx: Pick<RunCtx, 'id'>,
  art: Art,
  save: Save,
  key: string,
  rows: number[],
  actor: HubActor,
  deps: CopyDeps
): Promise<string> {
  const read = await readResourceOf(deps)
  // Last guard: never a resource any environment's CURRENT database lives on, whatever the run
  // listed (re-read now, never taken from the run).
  const inUse = await liveResources()
  const spared: number[] = []
  const live: HubResourceRow[] = []
  for (const id of rows) {
    const r = await read(id)
    if (!r || r.deleted_at) continue
    if (inUse.has(r.id) || (await refsLive(r.id, inUse, read))) spared.push(r.id)
    else live.push(r)
  }
  const sparedNote = spared.length
    ? ` Kept resource${spared.length === 1 ? '' : 's'} ${spared.join(', ')}: an environment’s database lives there now.`
    : ''
  if (!live.length) return `Nothing left to delete.${sparedNote}`
  // Children first is the engine's own order (refs); group by the scope a change is judged in.
  const groups = new Map<string, HubResourceRow[]>()
  for (const r of live) {
    const g = `${r.connection_id}|${r.app_id ?? ''}|${r.environment_id ?? ''}`
    groups.set(g, [...(groups.get(g) ?? []), r])
  }
  let n = 0
  let gi = 0
  for (const g of groups.values()) {
    const first = g[0]
    const base = {
      connectionId: first.connection_id,
      scope: 'app' as const,
      appId: first.app_id ?? undefined,
      environmentId: first.environment_id ?? undefined
    }
    const protectedRds = g.filter(
      (r) => r.type === 'aws.rds_instance' && r.observed?.fields?.deletion_protection === true
    )
    if (protectedRds.length)
      await runChange(
        ctx,
        art,
        save,
        `${key}_unprotect_${gi}`,
        {
          ...base,
          ops: protectedRds.map((r) => ({
            action: 'update' as const,
            resourceId: r.id,
            fields: { deletion_protection: false }
          }))
        },
        actor,
        deps
      )
    await runChange(
      ctx,
      art,
      save,
      `${key}_${gi}`,
      { ...base, ops: g.map((r) => ({ action: 'delete' as const, resourceId: r.id })) },
      actor,
      deps
    )
    n += g.length
    gi++
  }
  return `${n} provider resource${n === 1 ? '' : 's'} deleted.${sparedNote}`
}

/** A row that hangs off a live resource (a compute / role / database of a live branch). */
async function refsLive(
  rowId: number,
  inUse: Set<number>,
  read: (id: number) => Promise<HubResourceRow | null>
): Promise<boolean> {
  const r = await read(rowId)
  return !!r?.refs.some((x) => x.field === 'branch' && inUse.has(x.resourceId))
}

// ─── Live proof (review CRITICAL) ────────────────────────────────────────────

/**
 * The verify step of a switch (re-review): confirms the switch, asking the app a few times, and
 * FAILS (SWITCH_UNCONFIRMED) when it still cannot — the run then reads `failed`, so Resume checks
 * again and Roll back stays open; a run never ends `done` with its switch unconfirmed.
 */
export async function verifySwitch(
  ctx: Pick<RunCtx, 'patch'>,
  art: Art,
  save: Save,
  o: { envId: number; answers: () => Promise<string | null>; what: string },
  deps: Pick<CopyDeps, 'sleep'>
): Promise<string> {
  const sleep = sleepOf(deps)
  for (let i = 0; i < 6; i++) {
    if (await confirmSwitch(ctx, art, save, o))
      return `${o.what} answers on the copy; the old database is kept ${ROLLBACK_WINDOW_HOURS} h.`
    if (i < 5) await sleep(10_000)
  }
  throw new DataError(
    'SWITCH_UNCONFIRMED',
    `${o.what} does not answer on the copy yet, so the switch is not confirmed: both databases are kept and nothing is removed. Resume to check again, or roll back to the database it ran on.`
  )
}

/** Statuses after which a forward run's switch can be relied on. */
export const ROLLBACK_WINDOW_HOURS = 24

/**
 * After a switch: confirmed only when the environment's record IS the copy and the app answers.
 * Then (and only then) the rollback window opens (`expires_at`) and the copy stops being held, so
 * a later run plans cleanly. Answers whether it is confirmed.
 */
export async function confirmSwitch(
  ctx: Pick<RunCtx, 'patch'>,
  art: Art,
  save: Save,
  o: { envId: number; answers: () => Promise<string | null> }
): Promise<boolean> {
  const sw = (art.switch as Record<string, unknown> | undefined) ?? {}
  if (sw.confirmed_at) return true
  if (!sw.done_at) return false
  const newRecord = Number(art.new_record_id)
  const env = (await db('nivaro_hub_environments').where({ id: o.envId }).first('db_ref')) as
    | { db_ref: string | null }
    | undefined
  if (!newRecord || env?.db_ref !== `hub-db:${newRecord}`) return false
  const v = await o.answers().catch(() => null)
  if (!v) return false
  await save({ switch: { ...sw, confirmed_at: new Date().toISOString() } })
  await ctx.patch({ expiresAt: new Date(Date.now() + ROLLBACK_WINDOW_HOURS * 3600_000) })
  const { holdDatabase } = await import('../db/databases.js')
  await holdDatabase(newRecord, null).catch(() => undefined)
  return true
}

/**
 * Whether the Hub can PROVE which database an environment runs on after this run: the run ended
 * `done`, its switch deploy succeeded and was confirmed (the app answered on the copy), it was not
 * rolled back, abandoned or retired, and the environment's record — read now, never from the run —
 * is the copy. Only then is the OTHER (old) database safe to remove. Answers the reason otherwise.
 */
export async function liveProof(run: {
  id: number
  status: string
  environment_id: number
  artifact: Record<string, unknown> | null
}): Promise<{ ok: true; live: number; old: number } | { ok: false; why: string }> {
  const art = (run.artifact ?? {}) as Art
  const sw = (art.switch as Record<string, unknown> | undefined) ?? {}
  if (run.status !== 'done') return { ok: false, why: `the run ended ${run.status}` }
  if (art.rolled_back_at) return { ok: false, why: 'the run was rolled back' }
  if (art.abandoned_at) return { ok: false, why: 'the run was abandoned' }
  if (art.retired_at) return { ok: false, why: 'its old database is already gone' }
  if (!sw.done_at || !sw.confirmed_at)
    return { ok: false, why: 'its switch was never confirmed (deploy done and the app answering)' }
  const live = Number(art.new_record_id)
  const old = Number(art.old_record_id)
  if (!live || !old || live === old) return { ok: false, why: 'the run names no copy' }
  const env = (await db('nivaro_hub_environments')
    .where({ id: run.environment_id })
    .first('db_ref')) as { db_ref: string | null } | undefined
  if (env?.db_ref !== `hub-db:${live}`)
    return {
      ok: false,
      why: 'the environment does not run on this run’s copy any more (another run or a person switched it)'
    }
  if (await attachedAnywhere(old))
    return { ok: false, why: 'an environment uses the old database again' }
  return { ok: true, live, old }
}

async function attachedAnywhere(recordId: number): Promise<boolean> {
  return !!(await db('nivaro_hub_environments')
    .where({ db_ref: `hub-db:${recordId}` })
    .first('id'))
}

/** Provider resources that any environment's CURRENT database lives on (never deleted). */
export async function liveResources(): Promise<Set<number>> {
  const envs = (await db('nivaro_hub_environments')
    .where('db_ref', 'like', 'hub-db:%')
    .select('db_ref')) as Array<{ db_ref: string }>
  const ids = envs
    .map((e) => Number(/^hub-db:(\d+)$/.exec(String(e.db_ref))?.[1]))
    .filter((n) => Number.isSafeInteger(n))
  if (!ids.length) return new Set()
  const rows = (await db('nivaro_hub_databases as d')
    .join('nivaro_hub_db_servers as s', 's.id', 'd.server_id')
    .whereIn('d.id', ids)
    .whereNotNull('s.resource_id')
    .select('s.resource_id')) as Array<{ resource_id: unknown }>
  return new Set(rows.map((r) => Number(r.resource_id)))
}

/**
 * Another run of this environment whose rollback window is open (or whose switch is unconfirmed):
 * a second refresh or restore waits for it (roll it back, or remove its old database first).
 */
export async function openWindowRun(
  envId: number,
  exceptRunId = 0
): Promise<{ id: number; kind: string } | null> {
  const rows = (await db('nivaro_hub_data_runs')
    .where({ environment_id: envId })
    .whereIn('kind', ['refresh', 'pitr'])
    .whereNot({ id: exceptRunId })
    .orderBy('id', 'desc')
    .limit(20)
    .select('id', 'kind', 'artifact', 'expires_at')) as Array<Record<string, unknown>>
  for (const r of rows) {
    let art: Record<string, unknown> = {}
    try {
      art = typeof r.artifact === 'string' ? JSON.parse(r.artifact) : ((r.artifact as never) ?? {})
    } catch {
      art = {}
    }
    const sw = (art.switch as Record<string, unknown> | undefined) ?? {}
    if (sw.deploy_id == null) continue
    if (art.rolled_back_at || art.retired_at || art.abandoned_at || art.window_closed_at) continue
    return { id: Number(r.id), kind: String(r.kind) }
  }
  return null
}

/**
 * The clean-up cannot prove which database is live: nothing is deleted. A person's request is
 * refused; the window-end tick closes the window, lets go of the holds (a person tidies up), and
 * alerts the Hub's administrators.
 */
export async function refuseRetire(
  run: { id: number; environment_id: number; artifact: Record<string, unknown> | null },
  why: string,
  person: boolean
): Promise<void> {
  if (person)
    throw new DataError(
      'NO_ROLLBACK',
      `The old database is kept: the Hub cannot prove which database ${'this environment'} runs on (${why}).`
    )
  const art = (run.artifact ?? {}) as Art
  const { patchRun } = await import('./runs.js')
  await patchRun(run.id, {
    expiresAt: null,
    keepSecret: null,
    artifact: {
      ...art,
      window_closed_at: new Date().toISOString(),
      retire_refused: why.slice(0, 300)
    }
  })
  const { holdDatabase } = await import('../db/databases.js')
  for (const id of [Number(art.old_record_id), Number(art.new_record_id)])
    if (id) await holdDatabase(id, null).catch(() => undefined)
  try {
    const { hubNotify } = await import('../providers/notify-hook.js')
    hubNotify('backup.failed', {
      envId: run.environment_id,
      title: 'Old database kept: clean-up refused',
      detail: `data run ${run.id}: ${why}`.slice(0, 200),
      link: '/hub/data'
    })
  } catch {
    // the run row says it too
  }
}
