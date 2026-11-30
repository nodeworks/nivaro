import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { failedAuthLimiter } from '../lib/auth-fail-limiter.js'
import { requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { ownSession } from '../services/hub/changes/emergency.js'
import { nextRunAfter } from '../services/hub/data/policy.js'
import { startSelfBackup } from '../services/hub/dr/backup.js'
import { startDrill, sweepDrillScratch } from '../services/hub/dr/drill.js'
import {
  backupKeyProblem,
  drPeer,
  drToken,
  selfBackupDirs,
  standbySource
} from '../services/hub/dr/env.js'
import { refusalOf } from '../services/hub/dr/guard.js'
import {
  bearerOk,
  feedAnswer,
  feedFile,
  fenceSelf,
  liftFence,
  noteStandbyPull,
  peerAnswer
} from '../services/hub/dr/peer.js'
import {
  DR_ROLE_REFRESH_MS,
  hubDrHeldSync,
  hubDrRoleSync,
  setHubDrRole
} from '../services/hub/dr/role-cache.js'
import { keptBackups, listRuns, newestBackup, newestRun, readRun } from '../services/hub/dr/runs.js'
import { publicSettings, readSettings, saveSettings } from '../services/hub/dr/settings.js'
import {
  confirmWord,
  DR_FAIL_ALERT,
  planPromotion,
  promote,
  syncStandby
} from '../services/hub/dr/standby.js'
import { patchState, readState, refreshRole } from '../services/hub/dr/state.js'
import { DR_TICK_CRON, hubDrTick } from '../services/hub/dr/tick.js'
import { DrError, type DrRunKind } from '../services/hub/dr/types.js'
import { HubSecretError } from '../services/hub/secrets.js'

/**
 * Nivaro Hub disaster recovery, mounted under /api/hub by hub.ts (HUB=on only). Design:
 * docs/superpowers/specs/2026-11-30-hubx-dr-design.md. Administrators (every write logged as
 * `hub-dr-*` on nivaro_hub_dr_runs):
 *
 *   GET  /dr                          role, epoch, settings (S3 key masked), last backup + drill,
 *                                     standby / peer view, RPO / RTO, newest runs
 *   PUT  /dr/settings                 target, schedule, keep, drill schedule (primary only)
 *   POST /dr/backup                   back the Hub up now                   → 202 {run_id}
 *   POST /dr/drill                    {backup_run_id?} drill now            → 202 {run_id}
 *   GET  /dr/runs                     ?kind=  newest first
 *   GET  /dr/runs/:id                 one run
 *   POST /dr/standby/sync             a standby pulls now                   → 202
 *   POST /dr/standby/promote/plan     the promotion plan (standby only)
 *   POST /dr/standby/promote          {plan_hash, confirm, fence, checklist} (own session)
 *   POST /dr/fence/lift               {confirm} a mistaken fence (own session)
 *
 * Signed in: GET /dr/role (the banner). Machine (bearer HUB_DR_TOKEN, 404 when unset): GET
 * /dr/feed, GET /dr/feed/backups/:id, POST /dr/feed/fence, GET /dr/peer.
 */

const RUNS = 'nivaro_hub_dr_runs'

function refuse(reply: FastifyReply, status: number, code: string, message: string, extra = {}) {
  return reply
    .code(status)
    .header('Cache-Control', 'no-store')
    .send({ statusCode: status, error: message, message, code, ...extra })
}

const userId = (req: FastifyRequest) => String(req.user?.id ?? '') || null

function body(req: FastifyRequest): Record<string, unknown> {
  const b = req.body
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
}

async function guarded(reply: FastifyReply, fn: () => Promise<unknown>) {
  try {
    return await fn()
  } catch (e) {
    if (e instanceof DrError) return refuse(reply, e.status, e.code, e.message, e.extra ?? {})
    if (e instanceof HubSecretError) return refuse(reply, 409, e.code, e.message)
    throw e
  }
}

async function audit(req: FastifyRequest, action: string, item: number | null, comment: string) {
  await logActivity({
    action: `hub-dr-${action}`,
    user: userId(req),
    collection: RUNS,
    item: item == null ? undefined : String(item),
    comment,
    req
  }).catch(() => undefined)
}

function needRole(want: 'primary' | 'standby' | 'fenced'): void {
  const role = hubDrRoleSync()
  if (role === want) return
  if (want === 'primary')
    throw new DrError(
      'NOT_PRIMARY',
      role === 'standby'
        ? 'This Hub is a standby: its backups are made on the primary.'
        : 'This Hub is fenced: it makes no backups.'
    )
  if (want === 'standby') throw new DrError('NOT_STANDBY', 'This Hub is not a standby.')
  throw new DrError('NOT_FENCED', 'This Hub is not fenced.')
}

function ownSessionOnly(req: FastifyRequest): void {
  if (!ownSession(req))
    throw new DrError(
      'OWN_SESSION_ONLY',
      'Only an administrator signed in on their own browser session can do this (not View-as, a key or a connected app).',
      403
    )
}

/** Minutes between two runs of a schedule, from now (null when it never runs). */
function intervalMinutes(schedule: string, now: Date): number | null {
  const a = nextRunAfter(schedule, now)
  const b = a ? nextRunAfter(schedule, a) : null
  return a && b ? Math.round((b.getTime() - a.getTime()) / 60_000) : null
}

const minutesSince = (iso: string | null | undefined, now: Date) =>
  iso ? Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60_000)) : null

export async function drOverview(now = new Date()) {
  const [state, settings, lastBackup, lastAnyBackup, lastDrill, kept, runs] = await Promise.all([
    readState(),
    readSettings(),
    newestBackup(),
    newestRun('backup'),
    newestRun('drill'),
    keptBackups(),
    listRuns({ limit: 25 })
  ])
  const role = hubDrRoleSync()
  const src = standbySource()
  const interval = settings.enabled ? intervalMinutes(settings.schedule, now) : null
  const standbyFresh =
    role === 'primary' && state.peer_seen_at && (minutesSince(state.peer_seen_at, now) ?? 99) <= 10
  return {
    role,
    epoch: state.epoch,
    hub_host: confirmWord(),
    message: role === 'primary' ? null : refusalOf(role).message,
    env: {
      standby_source:
        src && src.kind !== 'bad'
          ? { kind: src.kind, where: src.kind === 'origin' ? src.origin : src.path }
          : null,
      standby_problem: src?.kind === 'bad' ? src.problem : null,
      backup_key_problem: backupKeyProblem(),
      dr_token_set: !!drToken(),
      self_backup_dirs: selfBackupDirs()
    },
    settings: publicSettings(settings),
    last_backup: lastBackup,
    last_backup_failed:
      lastAnyBackup && lastAnyBackup.status !== 'done' && lastAnyBackup.status !== 'running'
        ? lastAnyBackup
        : null,
    last_drill: lastDrill,
    kept: { count: kept.length, bytes: kept.reduce((a, r) => a + (r.bytes ?? 0), 0) },
    peer: {
      origin: state.peer_origin,
      seen_at: state.peer_seen_at,
      role: state.peer_role,
      epoch: state.peer_epoch,
      restored: state.peer_restored,
      checked_at: state.peer_checked_at,
      error: state.peer_error,
      configured: drPeer() ?? null
    },
    standby:
      role === 'standby' || state.restored_name
        ? {
            restored_name: state.restored_name,
            restored_created_at: state.restored_created_at,
            restored_at: state.restored_at,
            lag_minutes: minutesSince(state.restored_created_at, now),
            primary_ok_at: state.primary_ok_at,
            primary_down_since: state.primary_down_since,
            last_feed_error: state.last_feed_error,
            summary: state.restored_summary
          }
        : null,
    held: state.held_at ? { at: state.held_at, note: state.held_note } : null,
    fail_streak: state.fail_streak,
    failing: state.fail_streak >= DR_FAIL_ALERT,
    split_brain: state.split_brain_at
      ? { at: state.split_brain_at, note: state.split_brain_note }
      : null,
    encryption_key_problem: sealedProblem(state.restored_summary),
    fence: {
      override: state.override,
      at: state.override_at,
      epoch: state.fence_epoch,
      note: state.fence_note
    },
    objectives: {
      // RPO: what a loss right now would cost — the age of the newest copy (backup or the
      // standby's restore), and what the schedule promises (its interval + a 1-minute pull).
      rpo_target_minutes: interval == null ? null : interval + (standbyFresh ? 1 : 0),
      rpo_now_minutes: minutesSince(
        lastBackup?.manifest?.created_at ?? lastBackup?.finished_at ?? null,
        now
      ),
      // RTO estimates: promoting a live standby is minutes; rebuilding from files means deploying
      // a Hub first.
      rto_minutes: standbyFresh || role === 'standby' ? 10 : 45,
      rto_basis: standbyFresh || role === 'standby' ? 'standby' : 'rebuild'
    },
    runs
  }
}

/** The last restore's sealed sample did not open with this Hub's ENCRYPTION_KEY: why, or null. */
function sealedProblem(summary: Record<string, unknown> | null): string | null {
  const s = (summary?.sealed ?? null) as { tried?: number; opened?: number } | null
  if (!s?.tried || (s.opened ?? 0) >= s.tried) return null
  return `${s.tried - (s.opened ?? 0)} of ${s.tried} sealed values in the last restore do not open with this Hub’s ENCRYPTION_KEY: set the primary’s ENCRYPTION_KEY here.`
}

/** The banner's one sentence for a role / hold / failing pulls / split brain, or null. */
function bannerOf(
  role: string,
  held: boolean,
  st: { fail_streak: number; split_brain_at: string | null; split_brain_note: string | null } | null
): { tone: 'info' | 'danger'; message: string } | null {
  if (st?.split_brain_at)
    return {
      tone: 'danger',
      message: `Two Hubs answer as primary: ${st.split_brain_note ?? ''}`.trim()
    }
  if (role !== 'primary')
    return { tone: role === 'standby' ? 'info' : 'danger', message: refusalOf(role).message }
  if (held)
    return {
      tone: 'danger',
      message:
        'Promoted on hold: no scheduled job or boot heal runs until an administrator checks the interrupted runs and releases the hold.'
    }
  if (st && st.fail_streak >= DR_FAIL_ALERT)
    return {
      tone: 'danger',
      message: `This standby failed to pull or restore ${st.fail_streak} times in a row: its copy is getting old.`
    }
  return null
}

export function hubDrRoutes(app: FastifyInstance) {
  const admin = { preHandler: requireAdmin }
  // Before any job can tick, CLOSED: a standby by configuration is one from the first moment, and
  // every other Hub is `unknown` (no writes, no jobs) until its stored role was read once — a
  // fenced Hub restarted by its orchestrator never acts as primary meanwhile. A failed read keeps
  // it closed; the refresher below tries again every 10 s.
  setHubDrRole(standbySource() ? 'standby' : 'unknown')
  let refresher: NodeJS.Timeout | null = null
  app.addHook('onReady', async () => {
    await sweepDrillScratch().catch(() => 0)
    await refreshRole().catch(() => undefined)
    refresher = setInterval(() => {
      refreshRole().catch(() => undefined)
    }, DR_ROLE_REFRESH_MS)
    refresher.unref?.()
  })
  app.addHook('onClose', async () => {
    if (refresher) clearInterval(refresher)
  })

  app.get('/dr/role', { preHandler: requireAuth }, async (_req, reply) => {
    const role = hubDrRoleSync()
    const held = hubDrHeldSync()
    const st = await readState().catch(() => null)
    const banner = bannerOf(role, held, st)
    reply.header('Cache-Control', 'no-store')
    return { data: { role, held, message: banner?.message ?? null, tone: banner?.tone ?? null } }
  })

  app.post('/dr/hold/release', admin, async (req, reply) =>
    guarded(reply, async () => {
      ownSessionOnly(req)
      needRole('primary')
      if (!hubDrHeldSync()) throw new DrError('NOT_HELD', 'This Hub is not on hold.')
      const word = confirmWord()
      const b = body(req)
      if (typeof b.confirm !== 'string' || b.confirm.trim() !== word)
        throw new DrError('CONFIRM_MISMATCH', `Type ${word} to release the hold.`, 400)
      await patchState({ held_at: null, held_note: null })
      await refreshRole()
      await audit(
        req,
        'hold-release',
        null,
        'scheduled jobs and boot heals released after a promotion'
      )
      return { data: { held: hubDrHeldSync() } }
    })
  )

  app.get('/dr', admin, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { data: await drOverview() }
  })

  app.put('/dr/settings', admin, async (req, reply) =>
    guarded(reply, async () => {
      needRole('primary')
      const saved = await saveSettings(body(req), userId(req))
      await audit(req, 'settings', null, `self-backup ${saved.enabled ? 'on' : 'off'}`)
      return { data: publicSettings(saved) }
    })
  )

  app.post('/dr/backup', admin, async (req, reply) =>
    guarded(reply, async () => {
      needRole('primary')
      const r = await startSelfBackup({ by: userId(req), via: 'person' })
      await audit(req, 'backup', r.id, 'backup now')
      return reply.code(202).send({ data: { run_id: r.id } })
    })
  )

  app.post('/dr/drill', admin, async (req, reply) =>
    guarded(reply, async () => {
      needRole('primary')
      const b = body(req)
      const id = b.backup_run_id == null ? null : Number(b.backup_run_id)
      if (id !== null && !Number.isInteger(id))
        throw new DrError('NO_BACKUP', 'backup_run_id must be a run id.', 400)
      const r = await startDrill({ by: userId(req), via: 'person', backupRunId: id })
      await audit(
        req,
        'drill',
        r.id,
        id ? `drill of backup run ${id}` : 'drill of the newest backup'
      )
      return reply.code(202).send({ data: { run_id: r.id } })
    })
  )

  app.get('/dr/runs', admin, async (req) => {
    const q = req.query as { kind?: string; limit?: string }
    const kinds: DrRunKind[] = ['backup', 'drill', 'restore', 'promote', 'fence']
    const kind = kinds.includes(q.kind as DrRunKind) ? (q.kind as DrRunKind) : undefined
    return { data: await listRuns({ kind, limit: Number(q.limit) || 50 }) }
  })

  app.get('/dr/runs/:id', admin, async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const run = Number.isInteger(id) ? await readRun(id) : null
    if (!run) return refuse(reply, 404, 'NOT_FOUND', 'No such run.')
    return { data: run }
  })

  app.post('/dr/standby/sync', admin, async (req, reply) =>
    guarded(reply, async () => {
      needRole('standby')
      void syncStandby().catch((e) =>
        app.log.warn({ code: (e as DrError).code }, 'hub dr: pull failed')
      )
      await audit(req, 'sync', null, 'pull now')
      return reply.code(202).send({ data: { started: true } })
    })
  )

  app.post('/dr/standby/promote/plan', admin, async (_req, reply) =>
    guarded(reply, async () => {
      needRole('standby')
      return { data: await planPromotion() }
    })
  )

  app.post('/dr/standby/promote', admin, async (req, reply) =>
    guarded(reply, async () => {
      ownSessionOnly(req)
      needRole('standby')
      const out = await promote(body(req), userId(req))
      await audit(
        req,
        'promote',
        out.run,
        `promoted to primary (epoch ${out.epoch}, old Hub fenced by ${out.fence === 'call' ? 'a call' : 'the down checklist'})`
      )
      return { data: out }
    })
  )

  app.post('/dr/fence/lift', admin, async (req, reply) =>
    guarded(reply, async () => {
      ownSessionOnly(req)
      needRole('fenced')
      const word = confirmWord()
      const confirm = body(req).confirm
      if (typeof confirm !== 'string' || confirm.trim() !== word)
        throw new DrError('CONFIRM_MISMATCH', `Type ${word} to lift the fence.`, 400)
      await liftFence(userId(req))
      await audit(req, 'fence-lift', null, 'fence lifted')
      return { data: { role: hubDrRoleSync() } }
    })
  )

  // ─── machine: the standby feed, the fence, the peer question ───────────────────────────
  app.register(async (app) => {
    const fails = failedAuthLimiter()
    app.addHook('onRequest', async (req, reply) => {
      reply.header('Cache-Control', 'no-store')
      if (!drToken()) return refuse(reply, 404, 'NOT_FOUND', 'Not found')
      if (fails.blocked(req.ip)) return refuse(reply, 429, 'NO_DR_TOKEN', 'Too many attempts')
      if (!bearerOk(req.headers.authorization)) {
        if (fails.fail(req.ip)) app.log.warn({ ip: req.ip }, 'hub dr: wrong bearer')
        return refuse(reply, 401, 'NO_DR_TOKEN', 'Unauthorized')
      }
    })

    app.get('/dr/feed', async (req) => {
      await noteStandbyPull(req.headers as Record<string, unknown>)
      return feedAnswer()
    })

    app.get('/dr/feed/backups/:id', async (req, reply) =>
      guarded(reply, async () => {
        const id = Number((req.params as { id: string }).id)
        if (!Number.isInteger(id)) throw new DrError('NOT_FOUND', 'No such kept backup.', 404)
        const { file } = await feedFile(id)
        return reply.header('Content-Type', 'application/octet-stream').send(file)
      })
    )

    app.post('/dr/feed/fence', async (req, reply) =>
      guarded(reply, async () => {
        const b = body(req)
        const out = await fenceSelf({ epoch: b.epoch, note: b.note })
        await logActivity({
          action: 'hub-dr-fenced',
          user: null,
          collection: RUNS,
          item: undefined,
          comment: `fenced by a standby promoted at epoch ${out.epoch}`,
          req
        }).catch(() => undefined)
        return out
      })
    )

    app.get('/dr/peer', async () => peerAnswer())
  })

  if (app.cron) {
    app.cron.schedule(
      'hub-dr-tick',
      DR_TICK_CRON,
      async () => {
        const r = await hubDrTick()
        if (r.started.length || r.healed.length || (r.sync && r.sync.state !== 'up_to_date'))
          app.log.info(
            {
              role: r.role,
              started: r.started.length,
              healed: r.healed.length,
              sync: r.sync?.state ?? null
            },
            'hub-dr-tick'
          )
      },
      {
        quiet: true,
        idempotent: 'safe',
        description:
          'Every minute (Hub only) — the Hub’s own disaster recovery: on the primary, its self-backup and restore drill when due and the self-fence question to its standby; on a standby, pulls and restores the primary’s newest backup. The one job a standby or fenced Hub runs.'
      }
    )
  }
}
