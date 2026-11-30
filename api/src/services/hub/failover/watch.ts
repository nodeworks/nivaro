import { db } from '../../../db/index.js'
import { readGate } from '../data/gate.js'
import { hubNotify } from '../providers/notify-hook.js'
import type { HubResourceRow } from '../providers/store.js'
import { agentOps, type FailoverDeps } from './deps.js'
import { sideOf } from './facts.js'
import { LAG_FRESH_MS, planFailover } from './plan.js'
import { startFailover } from './run.js'
import { listStandbys, patchStandby, STANDBYS, type StandbyRow } from './store.js'

/**
 * hubx failover — the Hub's job `hub-failover-tick` (every 5 minutes, one leader, Hub only):
 *
 *  1. lag: each ready / degraded standby's database is read (RDS: the replica's status and its
 *     `ReplicaLag`; Neon: the read-only compute's state). Over LAG_DEGRADED_S, replication
 *     stopped (-1), no figure for 15 minutes, not available, or copying a database the
 *     environment no longer uses → `degraded` (told once, `standby.degraded`); back, `ready`.
 *     A `failed_over` row's old side is read too: its stack running again is told.
 *  2. drill reminder (ruling F10): a standby whose last drill (or set-up) is older than its
 *     cadence is told once per due period (`failover.drill_due`).
 *  3. a scheduled failover (ruling F11): due → planned again, started as the administrator who
 *     scheduled it (never the “primary is gone” path); the schedule is cleared either way.
 *
 * Reads and notices only, except 3 (a person asked for it). Never throws.
 */

export const FAILOVER_TICK_JOB = 'hub-failover-tick'
export const FAILOVER_TICK_CRON = '*/5 * * * *'
export const LAG_DEGRADED_S = 300

export interface FailoverTickReport {
  read: number[]
  degraded: number[]
  recovered: number[]
  reminded: number[]
  started: Array<{ env: number; run: number }>
  skipped: Array<{ env: number; why: string }>
  /** failed_over rows whose old side's stack runs again (told). */
  old_side_running: number[]
}

export interface TickDeps extends FailoverDeps {
  observeOne?: (id: number) => Promise<void>
  /** The resource the environment's database lives on now (undefined = cannot tell). */
  currentSource?: (s: StandbyRow) => Promise<number | null | undefined>
}

/** Pure: is a drill due (cadence in days since the last drill, or the standby's set-up)? */
export function drillDue(s: StandbyRow, now: number): boolean {
  if (!s.drill_every_days || !['ready', 'degraded'].includes(s.status)) return false
  const since = s.last_drill_at ?? s.created_at
  if (!since) return false
  const due = Date.parse(since) + s.drill_every_days * 86_400_000
  if (now < due) return false
  // Told once per due period.
  return !s.drill_reminded_at || Date.parse(s.drill_reminded_at) < due
}

interface LagCheck {
  /** A new figure (null = none this time: the last one is kept). */
  lag: number | null
  /** When the figure was measured (null = no new figure). */
  at: string | null
  ok: boolean
  note: string | null
}

async function readLag(s: StandbyRow, deps: TickDeps, now: number): Promise<LagCheck> {
  const read = deps.readResource ?? (await import('../providers/store.js')).readResource
  const observe =
    deps.observeOne ??
    (async (id: number) => {
      const { observeOne } = await import('../providers/observe.js')
      await observeOne(id)
    })
  const bad = (note: string): LagCheck => ({ lag: null, at: null, ok: false, note })
  if (!s.db_resource_id) return bad('The standby has no database.')
  // The replica must copy the database the environment uses NOW (a restore, a refresh or a
  // database switch since the set up leaves it copying an old one).
  const current = await (deps.currentSource ?? currentSourceRow)(s)
  if (current !== undefined && current !== s.db_source_resource_id)
    return bad(
      'The standby copies a database the environment no longer uses (it was restored, refreshed or switched): remove the standby and set it up again.'
    )
  await observe(s.db_resource_id).catch(() => undefined)
  const row: HubResourceRow | null = await read(s.db_resource_id)
  if (!row || row.deleted_at) return bad('The standby database is gone.')
  const st = row.observed?.status ?? null
  if (s.db_kind === 'neon_replica') {
    const ok = !st || !/fail|error|deleted/i.test(st)
    return {
      lag: ok ? 0 : null,
      at: ok ? new Date(now).toISOString() : null,
      ok,
      note: ok
        ? 'Same Neon storage: no copy lag (the read-only compute is a health probe).'
        : `Neon says ${st}.`
    }
  }
  if (st && st !== 'available') return bad(`The replica is ${st}.`)
  if (row.observed?.fields.read_replica !== true)
    return bad('The replica is no longer copying (promoted outside a failover?).')
  const reader = deps.lag ?? (await import('./facts.js')).rdsReplicaLag
  const r = await reader(row)
  if (r.stopped) return bad('RDS says replication has stopped (ReplicaLag -1).')
  if (r.seconds === null) {
    // No figure: healthy only while the last real one is recent; missing is not healthy.
    const last = s.lag_at ? Date.parse(s.lag_at) : Number.NaN
    const fresh = Number.isFinite(last) && now - last < LAG_FRESH_MS
    return {
      lag: null,
      at: null,
      ok: fresh,
      note: fresh ? s.lag_note : 'RDS has given no lag figure for over 15 minutes.'
    }
  }
  return {
    lag: r.seconds,
    at: r.at,
    ok: r.seconds <= LAG_DEGRADED_S,
    note: r.seconds <= LAG_DEGRADED_S ? null : `${r.seconds} s behind.`
  }
}

/** The resource row the environment's database lives on now (undefined = cannot tell). */
async function currentSourceRow(s: StandbyRow): Promise<number | null | undefined> {
  try {
    const { envData } = await import('../data/env-db.js')
    const { readDbShape } = await import('../data/db-shape.js')
    const shape = await readDbShape(await envData(s.environment_id))
    if (s.db_kind === 'rds_replica') return shape.kind === 'rds' ? shape.instance.row_id : null
    return shape.kind === 'neon' ? shape.branch.row_id : null
  } catch {
    return undefined
  }
}

export async function failoverTick(deps: TickDeps = {}): Promise<FailoverTickReport> {
  const out: FailoverTickReport = {
    read: [],
    degraded: [],
    recovered: [],
    reminded: [],
    started: [],
    skipped: [],
    old_side_running: []
  }
  const now = (deps.now ?? Date.now)()
  let rows: StandbyRow[] = []
  try {
    rows = await listStandbys(['ready', 'degraded'])
  } catch {
    return out
  }
  for (const s of rows) {
    try {
      const r = await readLag(s, deps, now)
      out.read.push(s.environment_id)
      const next = r.ok ? 'ready' : 'degraded'
      // Only a status this tick read is changed (a failover may have claimed the row since).
      await db(STANDBYS)
        .where({ environment_id: s.environment_id, status: s.status })
        .update({
          ...(r.at ? { lag_seconds: r.lag, lag_at: new Date(r.at) } : {}),
          lag_note: r.note,
          status: next,
          updated_at: new Date()
        })
      if (next === 'degraded' && s.status !== 'degraded') {
        out.degraded.push(s.environment_id)
        hubNotify('standby.degraded', {
          envId: s.environment_id,
          detail: r.note ?? 'no lag figure',
          link: `/hub/data?env=${s.environment_id}`,
          dedupKey: `standby:${s.environment_id}`,
          action: 'open'
        })
      } else if (next === 'ready' && s.status === 'degraded') {
        out.recovered.push(s.environment_id)
        hubNotify('standby.degraded', {
          envId: s.environment_id,
          detail: 'caught up again',
          dedupKey: `standby:${s.environment_id}`,
          action: 'resolve'
        })
      }
      if (drillDue({ ...s, status: next }, now)) {
        await patchStandby(s.environment_id, { drill_reminded_at: new Date(now).toISOString() })
        out.reminded.push(s.environment_id)
        hubNotify('failover.drill_due', {
          envId: s.environment_id,
          detail: `every ${s.drill_every_days} days`,
          link: `/hub/data?env=${s.environment_id}`
        })
      }
    } catch (err) {
      out.skipped.push({ env: s.environment_id, why: (err as Error).message.slice(0, 200) })
    }
  }
  // The side a failover left: told when its stack runs again (a returned old primary writes to
  // the old database). The notice is deduplicated by the notify routes (dedupKey).
  try {
    const agent = await agentOps(deps)
    for (const s of await listStandbys(['failed_over'])) {
      const side = await sideOf(s.placement_id)
      if (!side.driver || !side.stack) continue
      const st = await agent.agentStack(side.driver, side.stack).catch(() => null)
      if (!st) continue
      out.old_side_running.push(s.environment_id)
      hubNotify('standby.degraded', {
        envId: s.environment_id,
        title: 'The side this environment failed over from runs again',
        detail: `${side.stack} on ${side.driver.name}: it may write to the old database. Re-seed it (scaled to 0) or remove it.`,
        link: `/hub/data?env=${s.environment_id}`,
        dedupKey: `old-side:${s.environment_id}`,
        action: 'open'
      })
    }
  } catch {
    // the next tick looks again
  }
  // Scheduled (planned) failovers.
  let gateOn = false
  try {
    gateOn = (await (deps.gate ?? readGate)()).failover_enabled === true
  } catch {
    gateOn = false
  }
  for (const s of rows) {
    if (!s.switch_back_at || Date.parse(s.switch_back_at) > now) continue
    const by = s.switch_back_by
    await patchStandby(s.environment_id, { switch_back_at: null, switch_back_by: null })
    if (!gateOn) {
      out.skipped.push({ env: s.environment_id, why: 'failovers are switched off' })
      continue
    }
    try {
      const plan = await planFailover(s.environment_id, {}, deps)
      if (plan.blocked) {
        const why = plan.checks
          .filter((c) => c.state === 'fail')
          .map((c) => c.text)
          .join(' ')
        out.skipped.push({ env: s.environment_id, why })
        hubNotify('failover.finished', {
          envId: s.environment_id,
          title: 'Scheduled failover did not start',
          detail: why.slice(0, 200),
          link: `/hub/data?env=${s.environment_id}`
        })
        continue
      }
      const run = await startFailover(
        s.environment_id,
        { plan_hash: plan.plan_hash, confirm: plan.confirm },
        by,
        deps,
        { scheduled: true }
      )
      out.started.push({ env: s.environment_id, run })
    } catch (err) {
      out.skipped.push({ env: s.environment_id, why: (err as Error).message.slice(0, 200) })
    }
  }
  return out
}
