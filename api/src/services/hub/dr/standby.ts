import type { Knex } from 'knex'
import { db } from '../../../db/index.js'
import { hubPublicOrigin } from '../../deployment-mode.js'
import { assertBackupKey } from './backup.js'
import { openBackup, sha256Hex } from './crypto.js'
import { sealedSample } from './drill.js'
import { assertFits, fitOf, parsePayload, restorePayload } from './dump.js'
import { drToken, standbySource } from './env.js'
import { interruptCopiedRuns, type OpenRunCount } from './open-runs.js'
import type { FeedAnswer, PeerFetch } from './peer.js'
import { hubDrRoleSync } from './role-cache.js'
import { type DrLock, defaultDrLock, startDrRun } from './runner.js'
import { createRun, patchRun, readRun } from './runs.js'
import { patchState, readState, refreshRole } from './state.js'
import { isoStamp, listFolderBackups, nameStamp, readFolderFile, readFolderSha } from './target.js'
import { DrError } from './types.js'

/**
 * Hub disaster recovery, STANDBY side.
 *
 * SYNC (every minute, `hub-dr-tick`, and "Pull now"): ask the source for its newest backup —
 * the primary's feed (HUB_STANDBY=<origin>, bearer HUB_DR_TOKEN) or the newest file in the
 * folder HUB_STANDBY names — and, when it is not the one restored last, download it, prove its
 * checksum and key, check it fits (same migrations, every table and column here) and restore it
 * into this Hub's own database in one transaction. A failed restore leaves the previous copy.
 * Every failed pull sets `primary_down_since` (cleared by the next good answer): the promotion's
 * "the primary is down" test reads it.
 *
 * PROMOTE (plan → plan_hash → typed confirm → start, administrator on own session — route):
 * fence first, then take over. Fence `call`: the primary answers, so it is told to fence itself
 * (POST /api/hub/dr/feed/fence with the new epoch) and must say it did. Fence `down`: the
 * primary has not answered for DOWN_MINUTES (or the source is a folder: there is no primary to
 * reach) AND the operator ticked every CHECKLIST item. Then the override `promoted` and the new
 * epoch are stored and the role cache flips at once: this Hub writes, ticks and answers apps.
 */

export const DOWN_MINUTES = 10
/** Failed pulls / restores in a row before a standby raises an issue and a banner. */
export const DR_FAIL_ALERT = 5
/** What a person types, with a folder source, to say the old Hub is gone (nothing proves it). */
export const GONE_PHRASE = 'the old Hub is gone'
export const CHECKLIST = [
  {
    key: 'old_stopped',
    label: 'The old Hub’s process is stopped (scaled to 0 or its host is off).'
  },
  {
    key: 'not_restarted',
    label:
      'Nobody will start the old Hub again on its old database (redeploy it as a standby instead).'
  },
  {
    key: 'outside_systems',
    label:
      'No change is half-way on GitLab, a provider account or an app the old Hub was driving — a deploy, an extension promotion, a config promotion to an app (or you accept finishing it by hand).'
  }
] as const

const feedTimeout = () => AbortSignal.timeout(10_000)
const fileTimeout = () => AbortSignal.timeout(5 * 60_000)

export interface SyncDeps {
  fetch?: PeerFetch
  env?: NodeJS.ProcessEnv
  knex?: Knex
  lock?: DrLock
  now?: () => Date
}

function headers(env: NodeJS.ProcessEnv, restored: string | null): Record<string, string> {
  const token = drToken(env)
  if (!token)
    throw new DrError(
      'NO_DR_TOKEN',
      'Set HUB_DR_TOKEN (the same as the primary’s) on this standby.'
    )
  const out: Record<string, string> = { Authorization: `Bearer ${token}` }
  const me = hubPublicOrigin(env)
  // The Hub's shared name is the same on both: name this standby by its own PUBLIC_URL.
  const own = (env.PUBLIC_URL ?? '').trim()
  try {
    const o = own ? new URL(own).origin : me
    if (o) out['X-Nivaro-Hub-Standby'] = o
  } catch {
    // no name: the primary just does not know where to ask
  }
  if (restored) out['X-Nivaro-Hub-Restored'] = restored
  return out
}

async function askFeed(
  origin: string,
  deps: SyncDeps,
  restored: string | null
): Promise<FeedAnswer> {
  const env = deps.env ?? process.env
  let res: Response
  try {
    res = await (deps.fetch ?? fetch)(`${origin}/api/hub/dr/feed`, {
      headers: headers(env, restored),
      redirect: 'error',
      signal: feedTimeout()
    })
  } catch (e) {
    if (e instanceof DrError) throw e
    throw new DrError('FEED_FAILED', `The primary Hub did not answer (${(e as Error).name}).`, 502)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new DrError(
      'FEED_FAILED',
      `The primary Hub answered ${res.status} to the standby feed.`,
      502
    )
  }
  return (await res.json()) as FeedAnswer
}

async function noteDown(error: string, now: Date): Promise<void> {
  const s = await readState()
  await patchState({
    primary_down_since: s.primary_down_since ?? now.toISOString(),
    last_feed_error: error.slice(0, 500)
  })
}

export type SyncOutcome =
  | { state: 'up_to_date'; name: string | null }
  | { state: 'restored'; name: string; run: number }
  | { state: 'no_backup' }
  | { state: 'failed'; code: string; message: string; run?: number }

/**
 * Restores one encrypted file into this Hub (the caller holds the DR lock). Refuses, before any
 * write: a missing or wrong sha256 (always checked), a wrong key or altered file (GCM), a name
 * whose time is not the AUTHENTICATED manifest's (a renamed file), and a backup not strictly
 * newer than the one restored last — by time, and never from a lower epoch (a replayed or
 * older backup must never roll the standby back).
 */
export async function restoreFile(
  file: Buffer,
  name: string,
  o: { knex?: Knex; sha256: string | null | undefined; env?: NodeJS.ProcessEnv }
): Promise<Record<string, unknown>> {
  const key = assertBackupKey()
  if (!o.sha256 || !/^[0-9a-f]{64}$/.test(o.sha256))
    throw new DrError(
      'BACKUP_DAMAGED',
      'The backup came without its checksum: it is not restored.',
      400
    )
  if (sha256Hex(file) !== o.sha256)
    throw new DrError('BACKUP_DAMAGED', 'The downloaded file does not match its checksum.', 400)
  const { header, payload } = openBackup(file, key)
  const m = header.manifest
  const stamp = nameStamp(name)
  if (!stamp || stamp !== isoStamp(m.created_at))
    throw new DrError(
      'BACKUP_DAMAGED',
      'The file’s name does not match the time inside it (renamed): it is not restored.',
      400
    )
  const state = await readState()
  const lastEpoch = Number(state.restored_summary?.epoch)
  if (
    state.restored_created_at &&
    Date.parse(m.created_at) <= Date.parse(state.restored_created_at)
  )
    throw new DrError(
      'STALE_BACKUP',
      `This backup (${m.created_at}) is not newer than the copy restored here (${state.restored_created_at}).`
    )
  if (Number.isInteger(lastEpoch) && Number(m.epoch) < lastEpoch)
    throw new DrError(
      'STALE_BACKUP',
      `This backup comes from an older Hub epoch (${m.epoch}) than the copy restored here (${lastEpoch}).`
    )
  const p = parsePayload(payload)
  const knex = o.knex ?? db
  assertFits(await fitOf(knex, p), p)
  // Inside the restore's own transaction: still a standby (a promotion made meanwhile wins and
  // this restore is rolled back — it must never write over a new primary).
  const report = await restorePayload(knex, p, {
    guard: async (trx) => {
      const row = (await trx('nivaro_hub_dr_state').where({ id: 1 }).first('override')) as
        | { override?: string | null }
        | undefined
      if (!standbySource(o.env ?? process.env) || row?.override === 'promoted')
        throw new DrError(
          'NOT_STANDBY',
          'This Hub was promoted while the restore ran: it is not restored.'
        )
    }
  })
  const sealed = sealedSample(p)
  const summary = {
    name,
    hub_version: m.hub_version,
    created_at: m.created_at,
    epoch: m.epoch,
    tables: report.tables.length,
    rows: report.tables.reduce((a, t) => a + t.rows, 0),
    renamed: report.renamed,
    skipped: report.skipped,
    removed: report.removed,
    sealed
  }
  await patchState({
    restored_name: name,
    restored_created_at: m.created_at,
    restored_at: new Date().toISOString(),
    restored_summary: summary
  })
  return summary
}

/** Strictly newer than the copy restored last (no copy yet = anything is newer). */
function newer(createdAt: string | null | undefined, restoredAt: string | null): boolean {
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) return false
  return !restoredAt || Date.parse(createdAt) > Date.parse(restoredAt)
}

/**
 * One pull: syncOnce, then the failure streak. A standby that fails DR_FAIL_ALERT pulls or
 * restores in a row raises an issue (and the banner says it) — a stale standby is never silent.
 * Any good answer (restored, up to date, nothing to restore yet) clears the streak.
 */
export async function syncStandby(deps: SyncDeps = {}): Promise<SyncOutcome> {
  const out = await syncOnce(deps)
  try {
    const s = await readState()
    if (out.state !== 'failed') {
      if (s.fail_streak) await patchState({ fail_streak: 0 })
      return out
    }
    const streak = s.fail_streak + 1
    await patchState({ fail_streak: streak })
    if (streak >= DR_FAIL_ALERT) {
      const { stableIssueKey, trackError } = await import('../../error-tracking.js')
      await trackError({
        source: 'server',
        route: 'hub/dr',
        severity: 'high',
        message: `The standby Hub has failed to pull or restore the primary's backups ${streak} times in a row (${out.code}): its copy is getting old.`,
        fingerprint: stableIssueKey('hub-dr-standby-failing'),
        refreshDetails: true
      }).catch(() => undefined)
    }
  } catch {
    // the outcome stands; the streak is best effort
  }
  return out
}

async function syncOnce(deps: SyncDeps = {}): Promise<SyncOutcome> {
  const env = deps.env ?? process.env
  const now = (deps.now ?? (() => new Date()))()
  const src = standbySource(env)
  if (!src || hubDrRoleSync() !== 'standby')
    throw new DrError('NOT_STANDBY', 'This Hub is not a standby.')
  if (src.kind === 'bad') throw new DrError('NOT_STANDBY', src.problem)
  const state = await readState()
  let name: string
  let fetchFile: () => Promise<Buffer>
  let sha: () => Promise<string | null>
  if (src.kind === 'origin') {
    let feed: FeedAnswer
    try {
      feed = await askFeed(src.origin, deps, state.restored_name)
    } catch (e) {
      const message = (e as Error).message
      await noteDown(message, now).catch(() => undefined)
      return { state: 'failed', code: (e as DrError).code ?? 'FEED_FAILED', message }
    }
    await patchState({
      peer_origin: src.origin,
      peer_seen_at: now.toISOString(),
      peer_epoch: Number.isInteger(feed.epoch) ? feed.epoch : null,
      peer_role: typeof feed.role === 'string' ? feed.role : null,
      primary_ok_at: now.toISOString(),
      primary_down_since: null,
      last_feed_error: null
    })
    if (!feed.latest) return { state: 'no_backup' }
    // Newer by time, never by name: the authenticated manifest is checked again on restore.
    if (!newer(feed.latest.created_at, state.restored_created_at))
      return { state: 'up_to_date', name: state.restored_name }
    const latest = feed.latest
    name = latest.file_name
    sha = async () => latest.sha256
    fetchFile = async () => {
      const res = await (deps.fetch ?? fetch)(
        `${src.origin}/api/hub/dr/feed/backups/${encodeURIComponent(String(latest.id))}`,
        { headers: headers(env, state.restored_name), redirect: 'error', signal: fileTimeout() }
      )
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        throw new DrError(
          'FEED_FAILED',
          `The primary Hub answered ${res.status} for the backup file.`,
          502
        )
      }
      return Buffer.from(await res.arrayBuffer())
    }
  } else {
    let names: string[]
    try {
      names = await listFolderBackups(src.path)
    } catch (e) {
      await noteDown((e as Error).message, now).catch(() => undefined)
      return { state: 'failed', code: 'TARGET_UNREACHABLE', message: (e as Error).message }
    }
    await patchState({ primary_ok_at: now.toISOString(), last_feed_error: null })
    if (!names.length) return { state: 'no_backup' }
    // The newest name strictly newer than the copy here; the name's time is proven against the
    // authenticated manifest on restore (a renamed older file is refused there).
    const restoredStamp = state.restored_created_at ? isoStamp(state.restored_created_at) : null
    const pick = names.find((n) => {
      const st = nameStamp(n)
      return !!st && (!restoredStamp || st > restoredStamp)
    })
    if (!pick) return { state: 'up_to_date', name: state.restored_name }
    name = pick
    fetchFile = () => readFolderFile(src.path, pick)
    sha = () => readFolderSha(src.path, pick)
  }
  const started = await startDrRun(
    { kind: 'restore', via: 'standby', by: null, source: name },
    async (ctx) => {
      const file = await fetchFile()
      await ctx.beat()
      const summary = await restoreFile(file, name, { knex: deps.knex, sha256: await sha(), env })
      return { file_name: name, bytes: file.length, sha256: sha256Hex(file), result: summary }
    },
    { lock: deps.lock }
  )
  const status = await started.done
  if (status === 'done') return { state: 'restored', name, run: started.id }
  const run = await readRun(started.id)
  return {
    state: 'failed',
    code: String(run?.result?.code ?? 'FAILED'),
    message: run?.error ?? 'The restore failed.',
    run: started.id
  }
}

// ─── promotion ────────────────────────────────────────────────────────────────────────────

export interface PromotionPlan {
  source: { kind: 'origin' | 'folder'; where: string }
  primary: {
    reachable: boolean
    role: string | null
    epoch: number | null
    error: string | null
    down_since: string | null
    down_minutes: number | null
  }
  restored: { name: string | null; created_at: string | null; restored_at: string | null }
  fence_modes: Array<'call' | 'down'>
  /** Why `down` is not offered yet (the primary answered, or not long enough). */
  down_blocked: string | null
  checklist: ReadonlyArray<{ key: string; label: string }>
  /** Folder source: nothing proves the old Hub is down, so a person types this too. */
  gone_phrase: string | null
  /** Runs the old Hub still had open when asked (each stops at its next lock renewal). */
  primary_open_runs: OpenRunCount[]
  new_epoch: number
  confirm_word: string
  warnings: string[]
  plan_hash: string
}

export function confirmWord(env: NodeJS.ProcessEnv = process.env): string {
  const o = hubPublicOrigin(env)
  try {
    return o ? new URL(o).host : 'promote'
  } catch {
    return 'promote'
  }
}

async function probePrimary(
  origin: string,
  deps: SyncDeps
): Promise<{
  ok: boolean
  role: string | null
  epoch: number | null
  error: string | null
  open_runs: OpenRunCount[]
}> {
  try {
    const feed = await askFeed(origin, deps, null)
    return {
      ok: true,
      role: typeof feed.role === 'string' ? feed.role : null,
      epoch: Number.isInteger(feed.epoch) ? feed.epoch : null,
      error: null,
      open_runs: Array.isArray(feed.open_runs) ? feed.open_runs : []
    }
  } catch (e) {
    return { ok: false, role: null, epoch: null, error: (e as Error).message, open_runs: [] }
  }
}

export async function planPromotion(deps: SyncDeps = {}): Promise<PromotionPlan> {
  const env = deps.env ?? process.env
  const now = (deps.now ?? (() => new Date()))()
  const src = standbySource(env)
  if (!src || src.kind === 'bad' || hubDrRoleSync() !== 'standby')
    throw new DrError('NOT_STANDBY', 'Only a standby Hub can be promoted.')
  const state = await readState()
  const probe =
    src.kind === 'origin'
      ? await probePrimary(src.origin, deps)
      : { ok: false, role: null, epoch: null, error: null, open_runs: [] as OpenRunCount[] }
  if (src.kind === 'origin' && !probe.ok)
    await noteDown(probe.error ?? 'no answer', now).catch(() => undefined)
  const fresh = await readState()
  const downSince = probe.ok ? null : fresh.primary_down_since
  const downMinutes = downSince
    ? Math.floor((now.getTime() - Date.parse(downSince)) / 60_000)
    : null
  const modes: Array<'call' | 'down'> = []
  let downBlocked: string | null = null
  if (src.kind === 'origin' && probe.ok) {
    if (probe.role === 'primary') modes.push('call')
    downBlocked = 'The primary Hub still answers: fence it with a call instead.'
  } else if (src.kind === 'origin') {
    if ((downMinutes ?? 0) >= DOWN_MINUTES) modes.push('down')
    else
      downBlocked = `The primary has not answered for ${downMinutes ?? 0} of the ${DOWN_MINUTES} minutes the Hub waits before it may be called down.`
  } else modes.push('down')
  const newEpoch = Math.max(state.epoch, probe.epoch ?? 0, state.peer_epoch ?? 0) + 1
  const warnings: string[] = []
  if (!state.restored_name)
    warnings.push('This standby has not restored any backup yet: it would start empty.')
  if (probe.ok && probe.role === 'fenced') warnings.push('The primary already says it is fenced.')
  if (state.restored_created_at) {
    const lagMin = Math.floor((now.getTime() - Date.parse(state.restored_created_at)) / 60_000)
    if (lagMin > 120)
      warnings.push(`The newest copy here is ${lagMin} minutes old: changes after it are lost.`)
  }
  if (probe.ok && probe.role === 'fenced') modes.push('down')
  if (src.kind === 'folder')
    warnings.push(
      'This standby reads a folder: nothing here can prove the old Hub is down. Make sure it is, then type the sentence below.'
    )
  if (probe.open_runs.length)
    warnings.push(
      `The old Hub still has open runs (${probe.open_runs.map((r) => `${r.count} ${r.label}`).join(', ')}). Fenced, each stops at its next step; their copies here are marked interrupted for you to check.`
    )
  const sealed = (state.restored_summary?.sealed ?? null) as {
    tried?: number
    opened?: number
  } | null
  if (sealed?.tried && (sealed.opened ?? 0) < sealed.tried)
    warnings.push(
      `${sealed.tried - (sealed.opened ?? 0)} of ${sealed.tried} sealed values in the last restore do not open with this Hub’s ENCRYPTION_KEY: agent tokens, provider credentials and sign-in keys would not work. Set the primary’s ENCRYPTION_KEY here first.`
    )
  const plan = {
    source: { kind: src.kind, where: src.kind === 'origin' ? src.origin : src.path },
    primary: {
      reachable: probe.ok,
      role: probe.role,
      epoch: probe.epoch,
      error: probe.error,
      down_since: downSince,
      down_minutes: downMinutes
    },
    restored: {
      name: state.restored_name,
      created_at: state.restored_created_at,
      restored_at: state.restored_at
    },
    fence_modes: [...new Set(modes)],
    down_blocked: modes.includes('down') ? null : downBlocked,
    checklist: CHECKLIST,
    gone_phrase: src.kind === 'folder' ? GONE_PHRASE : null,
    primary_open_runs: probe.open_runs,
    new_epoch: newEpoch,
    confirm_word: confirmWord(env),
    warnings
  }
  // The hash binds what the person saw: the copy promoted, how the old Hub is fenced, the epoch.
  const plan_hash = sha256Hex(
    JSON.stringify({
      s: plan.source,
      r: plan.restored.name,
      m: plan.fence_modes,
      e: plan.new_epoch,
      p: [plan.primary.reachable, plan.primary.role]
    })
  )
  return { ...plan, plan_hash }
}

export async function promote(
  body: Record<string, unknown>,
  by: string | null,
  deps: SyncDeps = {}
): Promise<{
  run: number
  epoch: number
  fence: 'call' | 'down'
  interrupted: OpenRunCount[]
}> {
  // One recovery run at a time: never beside a standby restore (that restore would write over
  // the new primary), and it re-checks the role inside its own transaction as well.
  const lock = deps.lock ?? defaultDrLock()
  const token = await lock.take()
  if (!token)
    throw new DrError(
      'DR_BUSY',
      'A standby restore is running: promote when it has finished (a minute or two).'
    )
  try {
    return await promoteLocked(body, by, deps)
  } finally {
    await lock.release(token)
  }
}

async function promoteLocked(
  body: Record<string, unknown>,
  by: string | null,
  deps: SyncDeps
): Promise<{ run: number; epoch: number; fence: 'call' | 'down'; interrupted: OpenRunCount[] }> {
  const env = deps.env ?? process.env
  const plan = await planPromotion(deps)
  if (body.plan_hash !== plan.plan_hash)
    throw new DrError(
      'PLAN_CHANGED',
      'Something changed since the plan was made: look again.',
      409,
      {
        plan
      }
    )
  if (typeof body.confirm !== 'string' || body.confirm.trim() !== plan.confirm_word)
    throw new DrError('CONFIRM_MISMATCH', `Type ${plan.confirm_word} to promote this Hub.`, 400)
  const fence = body.fence === 'call' || body.fence === 'down' ? body.fence : null
  if (!fence || !plan.fence_modes.includes(fence))
    throw new DrError(
      fence === 'down' ? 'PRIMARY_NOT_DOWN' : 'FENCE_FAILED',
      plan.down_blocked ?? 'Choose how the old Hub is fenced.',
      409,
      { plan }
    )
  const ticks = (body.checklist ?? {}) as Record<string, unknown>
  // Every mode: a fenced Hub stops its runs only at their next step, and GitLab / providers
  // cannot be fenced from here.
  if (CHECKLIST.some((c) => ticks[c.key] !== true))
    throw new DrError(
      'CHECKLIST_INCOMPLETE',
      'Tick every item: they are what keeps two Hubs from driving the same apps.',
      400
    )
  if (
    plan.gone_phrase &&
    String(body.gone ?? '')
      .trim()
      .toLowerCase() !== plan.gone_phrase.toLowerCase()
  )
    throw new DrError(
      'CHECKLIST_INCOMPLETE',
      `Nothing here proves the old Hub is down: type "${plan.gone_phrase}" once you are sure.`,
      400
    )
  let evidence: Record<string, unknown>
  if (fence === 'call') {
    const origin = plan.source.where
    let answer: { fenced?: unknown; epoch?: unknown } | null = null
    try {
      const res = await (deps.fetch ?? fetch)(`${origin}/api/hub/dr/feed/fence`, {
        method: 'POST',
        headers: { ...headers(env, null), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          epoch: plan.new_epoch,
          note: `Promoted standby ${confirmWord(env)} took over.`
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      })
      answer = res.ok ? ((await res.json()) as { fenced?: unknown; epoch?: unknown }) : null
      if (!res.ok) await res.body?.cancel().catch(() => undefined)
    } catch {
      answer = null
    }
    if (answer?.fenced !== true || Number(answer.epoch) !== plan.new_epoch)
      throw new DrError(
        'FENCE_FAILED',
        'The primary Hub did not confirm it is fenced: nothing changed here.',
        502
      )
    evidence = {
      fence: 'call',
      primary: origin,
      primary_answer: {
        fenced: true,
        epoch: plan.new_epoch,
        open_runs: Array.isArray((answer as { open_runs?: unknown }).open_runs)
          ? (answer as { open_runs: unknown[] }).open_runs
          : []
      }
    }
  } else {
    evidence = {
      fence: 'down',
      primary: plan.source.where,
      down_since: plan.primary.down_since,
      down_minutes: plan.primary.down_minutes,
      checklist: CHECKLIST.map((c) => c.key)
    }
  }
  // In ONE step: the copied open runs become interrupted (a person checks each: the old Hub may
  // have gone on with it after the last backup) and this Hub is promoted ON HOLD — no scheduled
  // job and no boot heal until an administrator releases it (POST /dr/hold/release).
  const knex = deps.knex ?? db
  const interrupted = await knex.transaction(async (trx) => {
    const n = await interruptCopiedRuns(trx)
    const now = new Date()
    const patch = {
      override: 'promoted',
      override_at: now,
      override_by: by && /^[0-9a-f-]{36}$/i.test(by) ? by : null,
      epoch: plan.new_epoch,
      held_at: now,
      held_note:
        'Promoted: scheduled jobs and boot heals wait until an administrator releases them.',
      updated_at: now
    }
    const done = await trx('nivaro_hub_dr_state').where({ id: 1 }).update(patch)
    if (!done) await trx('nivaro_hub_dr_state').insert({ id: 1, ...patch })
    return n
  })
  const run = await createRun({
    kind: 'promote',
    via: 'person',
    by,
    status: 'done',
    source: plan.source.where
  })
  await patchRun(run, {
    result: {
      ...evidence,
      epoch: plan.new_epoch,
      restored: plan.restored.name,
      interrupted,
      held: true
    }
  })
  await refreshRole(env)
  return { run, epoch: plan.new_epoch, fence, interrupted }
}
