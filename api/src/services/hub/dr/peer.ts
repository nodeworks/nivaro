import { timingSafeEqual } from 'node:crypto'
import { safeFetch } from '../../../lib/ssrf.js'
import { NIVARO_VERSION } from '../../../version.js'
import { cleanPeerOrigin, drPeer, drToken, operatorOrigins } from './env.js'
import { countOpenRuns, type OpenRunCount } from './open-runs.js'
import { hubDrRoleSync } from './role-cache.js'
import { createRun, newestBackup, patchRun, readRun } from './runs.js'
import { readSettings } from './settings.js'
import { patchState, readState, refreshRole } from './state.js'
import { targetIO } from './target.js'
import { DrError, type DrRole, type DrRun } from './types.js'

/**
 * Hub disaster recovery between two Hubs, on the PRIMARY side (and the peer question both
 * sides answer). Every call carries `Authorization: Bearer <HUB_DR_TOKEN>`; no token set here =
 * the routes answer 404 (nothing to find).
 *
 *   GET  /api/hub/dr/feed              the newest kept backup (manifest summary, sha256, size)
 *   GET  /api/hub/dr/feed/backups/:id  that backup's encrypted bytes
 *   POST /api/hub/dr/feed/fence        {epoch, note?}: a standby being promoted fences this Hub
 *   GET  /api/hub/dr/peer              {role, epoch, version}: the self-fence question
 *
 * The standby names itself in `X-Nivaro-Hub-Standby` (its origin) and what it restored last in
 * `X-Nivaro-Hub-Restored`; the primary keeps both (nivaro_hub_dr_state.peer_*) to show on its
 * recovery page and to ask that standby the peer question every minute.
 */

export function bearerOk(header: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const token = drToken(env)
  if (!token || typeof header !== 'string') return false
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header)
  if (!m) return false
  const a = Buffer.from(m[1])
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface FeedAnswer {
  role: DrRole | 'unknown'
  epoch: number
  hub_version: string
  /** Runs this Hub still has open (a fenced Hub's stop at their next lock renewal). */
  open_runs: OpenRunCount[]
  latest: {
    id: number
    file_name: string
    sha256: string | null
    bytes: number | null
    created_at: string | null
    ledger: { count: number; sha256: string } | null
    tables: number
  } | null
}

export async function feedAnswer(): Promise<FeedAnswer> {
  const [state, latest, open] = await Promise.all([
    readState(),
    newestBackup(),
    countOpenRuns().catch(() => [])
  ])
  return {
    role: hubDrRoleSync(),
    epoch: state.epoch,
    hub_version: NIVARO_VERSION,
    open_runs: open,
    latest:
      latest?.file_name != null
        ? {
            id: latest.id,
            file_name: latest.file_name,
            sha256: latest.sha256,
            bytes: latest.bytes,
            created_at: latest.manifest?.created_at ?? latest.finished_at,
            ledger: latest.manifest
              ? { count: latest.manifest.ledger.count, sha256: latest.manifest.ledger.sha256 }
              : null,
            tables: latest.manifest?.tables.length ?? 0
          }
        : null
  }
}

/** Records the standby that pulled (its origin and what it restored). Best effort. */
export async function noteStandbyPull(headers: Record<string, unknown>): Promise<void> {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v)
  const origin = cleanPeerOrigin(one(headers['x-nivaro-hub-standby']))
  const restored = one(headers['x-nivaro-hub-restored'])
  await patchState({
    ...(origin ? { peer_origin: origin } : {}),
    peer_seen_at: new Date().toISOString(),
    peer_role: 'standby',
    ...(typeof restored === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(restored)
      ? { peer_restored: restored }
      : {})
  }).catch(() => undefined)
}

/** A kept backup's encrypted bytes for the feed. */
export async function feedFile(id: number): Promise<{ run: DrRun; file: Buffer }> {
  const run = await readRun(id)
  if (run?.kind !== 'backup' || run.status !== 'done' || run.deleted_at || !run.file_name)
    throw new DrError('NOT_FOUND', 'No such kept backup.', 404)
  const s = await readSettings()
  if (!s.target) throw new DrError('NO_TARGET', 'This Hub has no backup target.', 404)
  return { run, file: await targetIO(s.target, s.target_secret).get(run.file_name) }
}

/**
 * Fences THIS Hub at the request of a standby being promoted with epoch `epoch` (> ours, else
 * STALE_EPOCH). From then on it refuses every write and every scheduled job, until an operator
 * lifts the fence or redeploys it as a standby. Idempotent for the same epoch.
 */
export async function fenceSelf(o: {
  epoch: unknown
  note?: unknown
  by?: string | null
  via?: DrRun['started_via']
}): Promise<{ fenced: true; epoch: number; open_runs: OpenRunCount[] }> {
  const epoch = Number(o.epoch)
  if (!Number.isInteger(epoch) || epoch < 1)
    throw new DrError('STALE_EPOCH', 'A fence names the new Hub’s epoch (a whole number).', 400)
  const state = await readState()
  if (state.override === 'fenced' && state.fence_epoch === epoch)
    return { fenced: true, epoch, open_runs: await countOpenRuns().catch(() => []) }
  if (epoch <= state.epoch)
    throw new DrError(
      'STALE_EPOCH',
      `This Hub is at epoch ${state.epoch}; a fence must come from a newer Hub (epoch ${epoch}).`
    )
  if (hubDrRoleSync() === 'standby')
    throw new DrError('NOT_PRIMARY', 'This Hub is a standby: there is nothing to fence here.')
  const note = typeof o.note === 'string' ? o.note.slice(0, 500) : null
  await patchState({
    override: 'fenced',
    override_at: new Date().toISOString(),
    override_by: null,
    fence_epoch: epoch,
    fence_note: note
  })
  const id = await createRun({
    kind: 'fence',
    via: o.via ?? 'standby',
    by: o.by ?? null,
    status: 'done'
  })
  await patchRun(id, { result: { fenced: true, epoch, note } })
  await refreshRole()
  // Each still-open run loses its lock at its next renewal and stops (role-cache).
  return { fenced: true, epoch, open_runs: await countOpenRuns().catch(() => []) }
}

export async function peerAnswer(): Promise<{
  role: DrRole | 'unknown'
  epoch: number
  hub_version: string
}> {
  const state = await readState()
  return { role: hubDrRoleSync(), epoch: state.epoch, hub_version: NIVARO_VERSION }
}

export type PeerFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * The peer origin was LEARNED (a header a token holder sent), so it is fetched through the SSRF
 * guard (pinned, checked address; a private one needs SSRF_ALLOW_HOSTS), never plain fetch.
 */
const guardedFetch: PeerFetch = (url, init) =>
  safeFetch(url, {
    ...(init as Record<string, unknown>),
    redirect: 'error',
    timeoutMs: 5_000
  } as never)

async function raiseSplitBrain(note: string): Promise<void> {
  await patchState({
    split_brain_at: new Date().toISOString(),
    split_brain_note: note.slice(0, 500)
  })
  try {
    const { stableIssueKey, trackError } = await import('../../error-tracking.js')
    await trackError({
      source: 'server',
      route: 'hub/dr',
      severity: 'critical',
      message: `Two Hubs answer as primary: ${note}`,
      fingerprint: stableIssueKey('hub-dr-split-brain'),
      refreshDetails: true
    })
  } catch {
    // the banner (split_brain_at) still says it
  }
}

/**
 * The self-fence and the split-brain watch: a primary that knows a peer asks it every minute.
 *  - the peer answers "primary" with a HIGHER epoch: it replaced this Hub while it could not
 *    hear → fence this Hub at once;
 *  - the peer answers "primary" with a LOWER epoch: the old Hub is running again (restarted after
 *    a "down" promotion, or a lifted fence) → raise a critical issue + banner and tell it to
 *    fence itself (it accepts a strictly newer epoch), again on every tick until it does;
 *  - the SAME epoch: two Hubs promoted from one primary → critical issue + banner (no automatic
 *    winner: a person decides).
 */
export async function peerCheck(
  deps: { fetch?: PeerFetch; env?: NodeJS.ProcessEnv } = {}
): Promise<'fenced' | 'ok' | 'no_peer' | 'unreachable' | 'split_brain'> {
  if (hubDrRoleSync() !== 'primary') return 'no_peer'
  const env = deps.env ?? process.env
  const token = drToken(env)
  const state = await readState()
  // The operator's own HUB_DR_PEER wins over an origin a pull named.
  const origin = drPeer(env) ?? state.peer_origin
  if (!token || !origin) return 'no_peer'
  if (origin !== state.peer_origin) state.peer_origin = origin
  // An address the operator configured (HUB_STANDBY, HUB_DR_PEER) is fetched plainly, like the
  // feed pull — private networks included; only a LEARNED address goes through the SSRF guard.
  const call =
    deps.fetch ?? (operatorOrigins(env).has(origin) ? (fetch as PeerFetch) : guardedFetch)
  const failed = async (why: string) => {
    await patchState({
      peer_checked_at: new Date().toISOString(),
      peer_error: `${origin}: ${why}`.slice(0, 500)
    }).catch(() => undefined)
    return 'unreachable' as const
  }
  let body: { role?: unknown; epoch?: unknown } | null = null
  try {
    const res = await call(`${origin}/api/hub/dr/peer`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000)
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return failed(`answered ${res.status}`)
    }
    body = (await res.json()) as { role?: unknown; epoch?: unknown }
  } catch (e) {
    const msg = String((e as Error)?.message ?? 'no answer')
    return failed(
      /private|internal|not allowed|blocked|SSRF/i.test(msg)
        ? 'a private address the SSRF guard refuses — set HUB_DR_PEER to it (or list it in SSRF_ALLOW_HOSTS)'
        : `no answer (${(e as Error)?.name ?? 'error'})`
    )
  }
  await patchState({ peer_checked_at: new Date().toISOString(), peer_error: null }).catch(
    () => undefined
  )
  const epoch = Number(body?.epoch)
  await patchState({
    peer_role: typeof body?.role === 'string' ? body.role.slice(0, 16) : null,
    peer_epoch: Number.isInteger(epoch) ? epoch : null
  }).catch(() => undefined)
  if (body?.role !== 'primary' || !Number.isInteger(epoch)) {
    if (state.split_brain_at) await patchState({ split_brain_at: null, split_brain_note: null })
    return 'ok'
  }
  if (epoch > state.epoch) {
    await fenceSelf({
      epoch,
      note: `The Hub at ${state.peer_origin} answered as primary with a newer epoch (${epoch}).`,
      via: 'schedule'
    })
    return 'fenced'
  }
  if (epoch === state.epoch) {
    await raiseSplitBrain(
      `this Hub and ${state.peer_origin} both answer as primary at epoch ${epoch}. Stop one of them and redeploy it as a standby.`
    )
    return 'split_brain'
  }
  await raiseSplitBrain(
    `the old Hub at ${state.peer_origin} answers as primary (epoch ${epoch}, this Hub ${state.epoch}). This Hub is telling it to fence itself; stop its process if it does not.`
  )
  try {
    const res = await call(`${state.peer_origin}/api/hub/dr/feed/fence`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ epoch: state.epoch, note: 'A newer primary found this Hub running.' }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    })
    await res.body?.cancel().catch(() => undefined)
  } catch {
    // tried again next tick
  }
  return 'split_brain'
}

/** Lifts a fence (a mistaken one): administrator, own session, typed confirm (route). */
export async function liftFence(by: string | null): Promise<void> {
  if (hubDrRoleSync() !== 'fenced') throw new DrError('NOT_FENCED', 'This Hub is not fenced.')
  await patchState({ override: null, override_at: new Date().toISOString(), override_by: by })
  const id = await createRun({ kind: 'fence', via: 'person', by, status: 'done' })
  await patchRun(id, { result: { lifted: true } })
  await refreshRole()
}
