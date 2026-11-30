// Hub deploy location (AWS and Azure): updating the agent and Traefik on a location's box (spec 5.12).
//
// planAgentUpdate reads the running agent's health over the pinned connection and sets it next to
// this Hub release's pins (images.ts). runAgentUpdate re-plans (a changed box or a newer Hub
// release makes the plan stale), records a `agent_update` row, asks the agent to move its own
// services (POST /v1/self/update), then polls the pinned health until the new version answers.
//
// Limitation, on purpose written down: the agent's health says which Traefik image it was last
// ASKED to run (`traefik_image`), not that Traefik runs it, and the agent exposes no service
// UpdateStatus today. So "done" here is `agent_version` and `traefik_image` both equal to the
// target, then one more pinned health a short while later that still answers: a service that
// rolled back or took the agent down shows up in that second read. When the agent gains an
// UpdateStatus read, the confirm step should check it instead.
//
// Images are sent and compared in their canonical form `<repo>@sha256:<hex>`. This release's pins
// carry an informational tag (`traefik:v3.5@sha256:…`), which the agent's self update refuses, and
// a box names Traefik by the tagged form it booted with until its first update moves it to the
// canonical one. So two references are the same image when repo and digest match, never by text.
//
// The pin is checked on every call (agent-pinned.ts): a certificate that no longer matches fails
// PIN_MISMATCH, which here means the box was replaced or something stands in front of it. The
// build row fails with AGENT_FINGERPRINT_CHANGED and the driver is marked `suspended` so nothing
// else is sent to it until a person has looked.
import { createHash } from 'node:crypto'
import { db } from '../../../db/index.js'
import { logActivity } from '../../activity.js'
import { defaultKeyedLock } from '../create/store.js'
import {
  AgentError,
  agentHealth,
  agentSelfUpdate,
  describeAgentError,
  SELF_UPDATE_TIMEOUT_MS
} from '../docker/agent-client.js'
import { type DockerDriverRow, getDriver } from '../drivers.js'
import {
  LOCATION_AGENT_IMAGE,
  LOCATION_AGENT_VERSION,
  LOCATION_TRAEFIK_IMAGE,
  unreleasedLocationImages
} from './images.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  listLocationBuilds,
  locationAgentLockKey,
  patchLocationBuild,
  readLocationBuild
} from './store.js'

/**
 * What the plan shows, each side in the form the agent can actually be compared in: the agent as a
 * VERSION (health's `agent_version` against this release's LOCATION_AGENT_VERSION) and Traefik as
 * an IMAGE REF (health's `traefik_image` against LOCATION_TRAEFIK_IMAGE, both in the canonical
 * `<repo>@sha256:<hex>` form), because health reports no Traefik version. `from.traefik` is null
 * when the agent does not say, and as reported when it is not digest-pinned.
 */
export type AgentUpdatePlan = {
  from: { agent: string; traefik: string | null }
  to: { agent: string; traefik: string }
  plan_hash: string
}

export type AgentUpdateCode =
  | 'NOT_A_LOCATION'
  | 'NOTHING_TO_DO'
  | 'STALE_PLAN'
  | 'ALREADY_RUNNING'
  | 'AGENT_TOO_OLD'
  | 'AGENT_FINGERPRINT_CHANGED'
  | 'AGENT_UPDATE_TIMEOUT'
  | 'IMAGES_NOT_RELEASED'

export class AgentUpdateError extends Error {
  code: AgentUpdateCode
  constructor(code: AgentUpdateCode, message: string) {
    super(message)
    this.name = 'AgentUpdateError'
    this.code = code
  }
}

/** Waiting knobs; the defaults are the real ones, tests pass small ones. */
export type AgentUpdateWait = {
  sleep?: (ms: number) => Promise<void>
  pollMs?: number
  /** How long the new version may take to answer (spec: 5 minutes). */
  timeoutMs?: number
  /** The gap before the confirming health read. */
  confirmMs?: number
}

const DEFAULT_WAIT = { pollMs: 5_000, timeoutMs: 5 * 60_000, confirmMs: 30_000 }
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

type LocationDriver = { driver: DockerDriverRow; buildId: number }

async function locationDriver(driverId: number): Promise<LocationDriver> {
  const driver = await getDriver(driverId)
  if (driver?.kind !== 'docker')
    throw new AgentUpdateError('NOT_A_LOCATION', 'That is not a Docker driver')
  const row = (await db('nivaro_hub_drivers').where({ id: driverId }).first('location_build_id')) as
    | { location_build_id?: unknown }
    | undefined
  const buildId = Number(row?.location_build_id)
  if (!Number.isInteger(buildId) || buildId < 1)
    throw new AgentUpdateError(
      'NOT_A_LOCATION',
      'That driver is not a deploy location the Hub built'
    )
  return { driver, buildId }
}

// The agent's pinned-reference rule (packages/hub-agent/src/image-ref.ts parsePinned): a digest is
// required; a tag is the part after the last ':' that follows the last '/' (a registry port sits
// before it) and never decides anything.
const PINNED_RE = /^([^@\s]+)@sha256:([a-f0-9]{64})$/
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/

/** `<repo>@sha256:<hex>` for a digest-pinned reference (tag dropped), else null. */
export function canonicalImage(ref: string | null | undefined): string | null {
  if (typeof ref !== 'string') return null
  const m = PINNED_RE.exec(ref)
  if (!m) return null
  let repo = m[1]
  const colon = repo.lastIndexOf(':')
  if (colon > repo.lastIndexOf('/')) {
    if (!TAG_RE.test(repo.slice(colon + 1))) return null
    repo = repo.slice(0, colon)
  }
  return repo ? `${repo}@sha256:${m[2]}` : null
}

/** Same repo and digest. A reference that is not digest-pinned is never the same as anything. */
export function sameImage(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalImage(a)
  return ca !== null && ca === canonicalImage(b)
}

/** What the agent is sent: this release's pins in the canonical form its self update takes. */
export const TARGET_AGENT_IMAGE = canonicalImage(LOCATION_AGENT_IMAGE) ?? LOCATION_AGENT_IMAGE
export const TARGET_TRAEFIK_IMAGE = canonicalImage(LOCATION_TRAEFIK_IMAGE) ?? LOCATION_TRAEFIK_IMAGE

/** The bodies the agent needs: only the parts that are not already at the target. */
export function agentUpdateBody(from: { agent: string; traefik: string | null }) {
  const body: { agent_image?: string; traefik_image?: string } = {}
  if (from.agent !== LOCATION_AGENT_VERSION) body.agent_image = TARGET_AGENT_IMAGE
  if (!sameImage(from.traefik, TARGET_TRAEFIK_IMAGE)) body.traefik_image = TARGET_TRAEFIK_IMAGE
  return body
}

export async function planAgentUpdate(driverId: number): Promise<AgentUpdatePlan> {
  // A placeholder pin (images.ts) cannot be pulled: the box would be told to move to nothing.
  const unreleased = unreleasedLocationImages([LOCATION_AGENT_IMAGE, LOCATION_TRAEFIK_IMAGE])
  if (unreleased.length)
    throw new AgentUpdateError(
      'IMAGES_NOT_RELEASED',
      `This Hub release has no published images to update to yet (${unreleased.map((r) => r.split('@')[0]).join(', ')}).`
    )
  const { driver } = await locationDriver(driverId)
  const health = await agentHealth(driver)
  // Both sides in the canonical form, so the route's and the page's plain equality ("up to date")
  // holds for a box still naming the tagged spelling of the same image.
  const running = health.traefik_image ?? null
  const from = { agent: health.agent_version, traefik: canonicalImage(running) ?? running }
  const to = { agent: LOCATION_AGENT_VERSION, traefik: TARGET_TRAEFIK_IMAGE }
  const plan_hash = createHash('sha256')
    .update(JSON.stringify({ driver: driverId, from, to }))
    .digest('hex')
  return { from, to, plan_hash }
}

async function audit(
  action: string,
  actor: string | null,
  buildId: number,
  extra: Record<string, unknown>
): Promise<void> {
  await logActivity({
    action,
    user: actor,
    collection: LOCATION_BUILDS,
    item: String(buildId),
    origin: actor ? 'person' : 'machine',
    comment: JSON.stringify(extra)
  }).catch(() => null)
}

/**
 * Sets or clears `suspended` on the driver's config. The config is read again inside the write
 * (a run can be minutes old by now), so a change made meanwhile is never overwritten with a stale
 * copy.
 */
async function setSuspended(driverId: number, value: boolean): Promise<void> {
  await db.transaction(async (trx) => {
    const row = (await trx('nivaro_hub_drivers').where({ id: driverId }).first('config')) as
      | { config?: unknown }
      | undefined
    if (!row) return
    const raw = row.config
    const cfg = (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? {})) as Record<string, unknown>
    if (value) cfg.suspended = true
    else delete cfg.suspended
    await trx('nivaro_hub_drivers')
      .where({ id: driverId })
      .update({ config: JSON.stringify(cfg), updated_at: new Date() })
  })
}

/**
 * Lifts a suspension after a person has checked the machine (admin action; no route yet). The
 * pinned fingerprint is not touched: if the box really was replaced, the driver's fingerprint is
 * updated first, otherwise the next call fails the pin again. Records an audit row.
 */
export async function clearSuspension(driverId: number, actor: string | null): Promise<void> {
  const { buildId } = await locationDriver(driverId)
  await setSuspended(driverId, false)
  await audit('hub-location-suspension-clear', actor, buildId, { driver_id: driverId })
}

/**
 * Runs a planned update; resolves the build row's id once it is ready or failed (a failure is on
 * the row, not thrown). Throws only for a request that never started: not a location, a stale
 * plan, an update already running.
 */
export async function runAgentUpdate(
  driverId: number,
  planHash: string,
  actor: string | null,
  wait: AgentUpdateWait = {}
): Promise<number> {
  const sleep = wait.sleep ?? realSleep
  const pollMs = wait.pollMs ?? DEFAULT_WAIT.pollMs
  const timeoutMs = wait.timeoutMs ?? DEFAULT_WAIT.timeoutMs
  const confirmMs = wait.confirmMs ?? DEFAULT_WAIT.confirmMs

  if (!/^[0-9a-f]{64}$/.test(planHash))
    throw new AgentUpdateError('STALE_PLAN', 'That is not a plan hash; plan again')
  const { driver, buildId: locationId } = await locationDriver(driverId)
  const location = await readLocationBuild(locationId)
  if (!location) throw new AgentUpdateError('NOT_A_LOCATION', 'The location build is missing')

  const locks = defaultKeyedLock()
  const lockKey = locationAgentLockKey(driverId)
  const token = await locks.take(lockKey)
  if (!token)
    throw new AgentUpdateError('ALREADY_RUNNING', 'An update is already running on this location')
  try {
    // A `running` row whose heartbeat stopped is a run that died (a restart mid-wait): the lock is
    // ours, so nobody is running it. A fresh one still blocks (its lock may have just lapsed).
    // It must cover the run's own quiet gaps (the update call, the confirm wait), when no
    // heartbeat is written.
    const staleMs = Math.max(2 * pollMs, confirmMs + SELF_UPDATE_TIMEOUT_MS + pollMs)
    const mine = (await listLocationBuilds()).filter(
      (b) => b.driver_id === driverId && b.kind === 'agent_update'
    )
    for (const b of mine.filter((r) => r.status === 'running')) {
      const last = (b.heartbeat_at ?? b.updated_at).getTime()
      if (Date.now() - last <= staleMs)
        throw new AgentUpdateError(
          'ALREADY_RUNNING',
          'An update is already running on this location'
        )
      await patchLocationBuild(b.id, {
        status: 'interrupted',
        error_code: 'INTERRUPTED',
        error_text: 'The update stopped before it finished; check the agent version.'
      })
    }

    const newRow = (status: 'running' | 'failed', plan: unknown) =>
      insertLocationBuild({
        key: `${location.key}-agent-${Date.now()}`,
        connection_id: location.connection_id,
        kind: 'agent_update',
        driver_id: driverId,
        status,
        plan,
        plan_hash: planHash,
        made: { resources: {}, adopted: [], change_ids: {} },
        steps: [],
        created_by: actor,
        heartbeat_at: new Date()
      })
    const pinFailed = async (id: number) => {
      await setSuspended(driverId, true)
      await fail(
        id,
        'AGENT_FINGERPRINT_CHANGED',
        "The agent's certificate no longer matches the one the Hub pinned. The location is suspended until someone has checked the machine."
      )
    }
    const fail = async (id: number, code: string, text: string) => {
      await patchLocationBuild(id, {
        status: 'failed',
        error_code: code,
        error_text: text.slice(0, 500)
      })
      await audit('hub-location-agent-update-end', actor, id, { driver_id: driverId, result: code })
    }

    let plan: AgentUpdatePlan
    try {
      plan = await planAgentUpdate(driverId)
    } catch (err) {
      if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
        // Suspend first: whatever happens to the rows below, nothing else is sent to it.
        await setSuspended(driverId, true)
        const id = await newRow('failed', null)
        await audit('hub-location-agent-update-start', actor, id, { driver_id: driverId })
        await pinFailed(id)
        return id
      }
      throw err
    }
    if (plan.plan_hash !== planHash)
      throw new AgentUpdateError(
        'STALE_PLAN',
        'The agent changed since this plan was made; plan again'
      )
    const body = agentUpdateBody(plan.from)
    if (!Object.keys(body).length)
      throw new AgentUpdateError('NOTHING_TO_DO', 'The agent and Traefik are already up to date')

    const id = await newRow('running', plan)
    await audit('hub-location-agent-update-start', actor, id, {
      driver_id: driverId,
      from: plan.from
    })

    try {
      await agentSelfUpdate(driver, body)
    } catch (err) {
      if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
        await pinFailed(id)
        return id
      }
      if (err instanceof AgentError) {
        await fail(id, err.code, describeAgentError(err, { location: true }))
        return id
      }
      throw err
    }

    const atTarget = (h: { agent_version: string; traefik_image?: string | null }) =>
      h.agent_version === LOCATION_AGENT_VERSION && sameImage(h.traefik_image, TARGET_TRAEFIK_IMAGE)
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const h = await agentHealth(driver)
        if (atTarget(h)) {
          await sleep(confirmMs)
          if (atTarget(await agentHealth(driver))) break
        }
      } catch (err) {
        if (err instanceof AgentError && err.code === 'PIN_MISMATCH') {
          await pinFailed(id)
          return id
        }
        // The agent restarts itself: no answer for a while is expected.
        if (!(err instanceof AgentError && err.code === 'AGENT_UNREACHABLE')) {
          if (err instanceof AgentError) {
            await fail(id, err.code, describeAgentError(err, { location: true }))
            return id
          }
          throw err
        }
      }
      if (Date.now() >= deadline) {
        await fail(
          id,
          'AGENT_UPDATE_TIMEOUT',
          'The agent did not come back at the new version within 5 minutes. Check the machine.'
        )
        return id
      }
      await patchLocationBuild(id, { heartbeat_at: new Date() })
      if (!(await locks.renew(lockKey, token))) {
        await patchLocationBuild(id, {
          status: 'interrupted',
          error_code: 'LOCK_LOST',
          error_text: 'The update lost its lock; check the agent version.'
        })
        await audit('hub-location-agent-update-end', actor, id, {
          driver_id: driverId,
          result: 'LOCK_LOST'
        })
        return id
      }
      await sleep(pollMs)
    }

    await patchLocationBuild(id, { status: 'ready', error_code: null, error_text: null })
    await audit('hub-location-agent-update-end', actor, id, {
      driver_id: driverId,
      result: 'ready'
    })
    return id
  } finally {
    await locks.release(lockKey, token)
  }
}
