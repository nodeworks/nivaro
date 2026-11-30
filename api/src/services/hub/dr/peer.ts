import { timingSafeEqual } from 'node:crypto'
import { NIVARO_VERSION } from '../../../version.js'
import { cleanPeerOrigin, drToken } from './env.js'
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
  role: DrRole
  epoch: number
  hub_version: string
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
  const [state, latest] = await Promise.all([readState(), newestBackup()])
  return {
    role: hubDrRoleSync(),
    epoch: state.epoch,
    hub_version: NIVARO_VERSION,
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
}): Promise<{ fenced: true; epoch: number }> {
  const epoch = Number(o.epoch)
  if (!Number.isInteger(epoch) || epoch < 1)
    throw new DrError('STALE_EPOCH', 'A fence names the new Hub’s epoch (a whole number).', 400)
  const state = await readState()
  if (state.override === 'fenced' && state.fence_epoch === epoch) return { fenced: true, epoch }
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
  return { fenced: true, epoch }
}

export async function peerAnswer(): Promise<{ role: DrRole; epoch: number; hub_version: string }> {
  const state = await readState()
  return { role: hubDrRoleSync(), epoch: state.epoch, hub_version: NIVARO_VERSION }
}

export type PeerFetch = (url: string, init: RequestInit) => Promise<Response>

/**
 * The self-fence: a primary that knows a peer asks it every minute. A peer that answers
 * "primary" with a HIGHER epoch replaced this Hub while it could not hear: fence at once.
 */
export async function peerCheck(
  deps: { fetch?: PeerFetch; env?: NodeJS.ProcessEnv } = {}
): Promise<'fenced' | 'ok' | 'no_peer' | 'unreachable'> {
  if (hubDrRoleSync() !== 'primary') return 'no_peer'
  const env = deps.env ?? process.env
  const token = drToken(env)
  const state = await readState()
  if (!token || !state.peer_origin) return 'no_peer'
  let body: { role?: unknown; epoch?: unknown } | null = null
  try {
    const res = await (deps.fetch ?? fetch)(`${state.peer_origin}/api/hub/dr/peer`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000)
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return 'unreachable'
    }
    body = (await res.json()) as { role?: unknown; epoch?: unknown }
  } catch {
    return 'unreachable'
  }
  const epoch = Number(body?.epoch)
  await patchState({
    peer_role: typeof body?.role === 'string' ? body.role.slice(0, 16) : null,
    peer_epoch: Number.isInteger(epoch) ? epoch : null
  }).catch(() => undefined)
  if (body?.role === 'primary' && Number.isInteger(epoch) && epoch > state.epoch) {
    await fenceSelf({
      epoch,
      note: `The Hub at ${state.peer_origin} answered as primary with a newer epoch (${epoch}).`,
      via: 'schedule'
    })
    return 'fenced'
  }
  return 'ok'
}

/** Lifts a fence (a mistaken one): administrator, own session, typed confirm (route). */
export async function liftFence(by: string | null): Promise<void> {
  if (hubDrRoleSync() !== 'fenced') throw new DrError('NOT_FENCED', 'This Hub is not fenced.')
  await patchState({ override: null, override_at: new Date().toISOString(), override_by: by })
  const id = await createRun({ kind: 'fence', via: 'person', by, status: 'done' })
  await patchRun(id, { result: { lifted: true } })
  await refreshRole()
}
