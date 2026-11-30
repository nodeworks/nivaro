import { readGate } from '../data/gate.js'
import { hubNotify } from '../providers/notify-hook.js'
import type { HubResourceRow } from '../providers/store.js'
import type { FailoverDeps } from './deps.js'
import { planFailover } from './plan.js'
import { startFailover } from './run.js'
import { listStandbys, patchStandby, type StandbyRow } from './store.js'

/**
 * hubx failover — the Hub's job `hub-failover-tick` (every 5 minutes, one leader, Hub only):
 *
 *  1. lag: each ready / degraded standby's database is read (RDS: the replica's status and its
 *     `ReplicaLag`; Neon: the read-only compute's state). Over LAG_DEGRADED_S, or not available,
 *     the standby is `degraded` (told once, `standby.degraded`); back under, `ready` again.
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
}

export interface TickDeps extends FailoverDeps {
  observeOne?: (id: number) => Promise<void>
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

async function readLag(
  s: StandbyRow,
  deps: TickDeps
): Promise<{ lag: number | null; ok: boolean; note: string | null }> {
  const read = deps.readResource ?? (await import('../providers/store.js')).readResource
  const observe =
    deps.observeOne ??
    (async (id: number) => {
      const { observeOne } = await import('../providers/observe.js')
      await observeOne(id)
    })
  if (!s.db_resource_id) return { lag: null, ok: false, note: 'The standby has no database.' }
  await observe(s.db_resource_id).catch(() => undefined)
  const row: HubResourceRow | null = await read(s.db_resource_id)
  if (!row || row.deleted_at) return { lag: null, ok: false, note: 'The standby database is gone.' }
  const st = row.observed?.status ?? null
  if (s.db_kind === 'neon_replica') {
    const ok = !st || !/fail|error|deleted/i.test(st)
    return {
      lag: ok ? 0 : null,
      ok,
      note: ok ? 'Same Neon storage: no copy lag.' : `Neon says ${st}.`
    }
  }
  if (st && st !== 'available') return { lag: null, ok: false, note: `The replica is ${st}.` }
  if (row.observed?.fields.read_replica !== true)
    return {
      lag: null,
      ok: false,
      note: 'The replica is no longer copying (promoted outside a failover?).'
    }
  const reader = deps.lag ?? (await import('./facts.js')).rdsReplicaLag
  const lag = await reader(row)
  return {
    lag,
    ok: lag === null || lag <= LAG_DEGRADED_S,
    note: lag === null ? 'RDS gave no lag figure.' : null
  }
}

export async function failoverTick(deps: TickDeps = {}): Promise<FailoverTickReport> {
  const out: FailoverTickReport = {
    read: [],
    degraded: [],
    recovered: [],
    reminded: [],
    started: [],
    skipped: []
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
      const r = await readLag(s, deps)
      out.read.push(s.environment_id)
      const next = r.ok ? 'ready' : 'degraded'
      await patchStandby(s.environment_id, {
        lag_seconds: r.lag,
        lag_at: new Date(now).toISOString(),
        lag_note: r.note,
        status: next
      })
      if (next === 'degraded' && s.status !== 'degraded') {
        out.degraded.push(s.environment_id)
        hubNotify('standby.degraded', {
          envId: s.environment_id,
          detail: r.note ?? (r.lag === null ? 'no lag figure' : `${r.lag} s behind`),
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
        deps
      )
      out.started.push({ env: s.environment_id, run })
    } catch (err) {
      out.skipped.push({ env: s.environment_id, why: (err as Error).message.slice(0, 200) })
    }
  }
  return out
}
