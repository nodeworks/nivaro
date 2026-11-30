import { isDue } from '../data/policy.js'
import { startSelfBackup } from './backup.js'
import { startDrill } from './drill.js'
import { peerCheck } from './peer.js'
import { DR_JOB, hubDrHeldSync } from './role-cache.js'
import { createRun, healStale, lastStarted, patchRun } from './runs.js'
import { readSettings } from './settings.js'
import { type SyncDeps, type SyncOutcome, syncStandby } from './standby.js'
import { refreshRole } from './state.js'
import type { DrRole } from './types.js'

/**
 * `hub-dr-tick` (every minute, Hub only, one leader). The ONE scheduled job a standby or a
 * fenced Hub still runs (role-cache.ts hubDrJobAllowed):
 *
 *   every role  heal runs whose process stopped; settle the role (a promotion or fence made on
 *               another replica)
 *   standby     pull the source and restore a new backup
 *   primary     ask the known peer (the self-fence), then start the self-backup and the drill
 *               when their schedules are due
 *   fenced      nothing more
 */

export const DR_TICK_JOB = DR_JOB
export const DR_TICK_CRON = '* * * * *'

export interface DrTickReport {
  role: DrRole
  healed: number[]
  sync?: SyncOutcome
  peer?: string
  started: Array<{ kind: 'backup' | 'drill'; run: number }>
  skipped: Array<{ kind: 'backup' | 'drill'; why: string }>
}

export async function hubDrTick(
  deps: SyncDeps & {
    start?: Partial<
      Record<'backup' | 'drill', () => Promise<{ id: number; done: Promise<unknown> }>>
    >
  } = {}
): Promise<DrTickReport> {
  const now = (deps.now ?? (() => new Date()))()
  const healed = await healStale(now)
  let role = await refreshRole(deps.env)
  const report: DrTickReport = { role, healed, started: [], skipped: [] }
  if (role === 'standby') {
    report.sync = await syncStandby(deps).catch((e) => ({
      state: 'failed' as const,
      code: String((e as { code?: unknown }).code ?? 'FAILED'),
      message: (e as Error).message
    }))
    return report
  }
  if (role === 'fenced') return report
  report.peer = await peerCheck({ fetch: deps.fetch, env: deps.env }).catch(() => 'unreachable')
  if (report.peer === 'fenced') {
    role = 'fenced'
    report.role = role
    return report
  }
  // A promoted Hub on hold makes no backup or drill either until an administrator releases it
  // (the split-brain watch above still runs).
  if (hubDrHeldSync()) return report
  const s = await readSettings()
  const anchor = s.updated_at ? new Date(s.updated_at) : now
  const jobs = [
    {
      kind: 'backup' as const,
      on: s.enabled && !!s.target,
      schedule: s.schedule,
      start:
        deps.start?.backup ??
        (() => startSelfBackup({ by: null, via: 'schedule' }, { settings: s }))
    },
    {
      kind: 'drill' as const,
      on: s.drill_enabled && !!s.target,
      schedule: s.drill_schedule,
      start: deps.start?.drill ?? (() => startDrill({ by: null, via: 'schedule' }, { settings: s }))
    }
  ]
  for (const j of jobs) {
    if (!j.on) continue
    if (!isDue(j.schedule, await lastStarted(j.kind), anchor, now)) continue
    try {
      const r = await j.start()
      report.started.push({ kind: j.kind, run: r.id })
      await r.done
    } catch (e) {
      const why = String((e as { code?: unknown }).code ?? 'FAILED')
      report.skipped.push({ kind: j.kind, why })
      // Busy: the next tick tries again. Anything else (no key, no target, no backup to drill)
      // is recorded as a refused run, so the schedule waits for its next time and people see why.
      if (why !== 'DR_BUSY') {
        const id = await createRun({ kind: j.kind, via: 'schedule', status: 'refused' }).catch(
          () => null
        )
        if (id) await patchRun(id, { error: (e as Error).message }).catch(() => undefined)
      }
    }
  }
  return report
}
