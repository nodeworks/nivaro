// Hub deploy location (AWS): the watchers (spec 5.3 last paragraph, 5.5).
//
//   Stale builds     the hourly job `hub-location-stale` (:20) raises ONE system issue per build
//                    that was left half made (failed / interrupted, or planned but already made
//                    parts) for more than 24 hours: the parts still bill. The fingerprint is
//                    stable per build, so every tick bumps the same open issue (details refreshed
//                    with the latest figure); the Hub notice goes out once per build (a Redis
//                    claim of seven days, so a week-old open issue reminds again).
//   Address drift    the Hub's outgoing address can change. A location whose agent port is open
//                    only to listed addresses then stops answering. `hubAddressDrift` judges it;
//                    the agent check (routes/hub-docker.ts) names the new address only while the
//                    agent is unreachable; `planHubAddressUpdate` plans the fix: an ordinary
//                    shared-scope change (never a carried one) that rewrites only the agent
//                    security group's ingress, recorded as a build row of kind 'address_update'.
//
// The driver config's `hub_cidrs` follows the change, not the plan: the engine has no after-apply
// hook for a location, so `settleAddressUpdates` (run by the hourly job, and callable by the route
// that starts the change) copies the cidrs into the driver once the change reads `applied`.

import type { FastifyInstance } from 'fastify'
import { db } from '../../../db/index.js'
import { stableIssueKey, trackError } from '../../error-tracking.js'
import { getApp } from '../../io-holder.js'
import { type DockerDriverRow, getDriver, updateDriver } from '../drivers.js'
import { hubModeEnabled } from '../mode.js'
import { deliverHubNotice, hubAdminRecipients, hubEventText } from '../notify-events.js'
import { parseRange } from '../providers/cidr.js'
import { type HubActor, planResourceChange } from '../providers/engine/contract.js'
import { RESOURCE_CHANGES } from '../providers/store.js'
import { detectHubAddress } from './hub-address.js'
import { AGENT_PORT, ipv4Cidr, LocationPlanError } from './plan.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  listLocationBuilds,
  patchLocationBuild
} from './store.js'
import type { LocationBuildRow } from './types.js'

export const LOCATION_STALE_JOB = 'hub-location-stale'
export const LOCATION_STALE_CRON = '20 * * * *'
export const STALE_AFTER_MS = 24 * 3_600_000
const NOTICE_TTL_S = 7 * 24 * 3600
const MAX_HUB_CIDRS = 10

// ── Stale builds ──

export interface StaleDeps {
  now(): Date
  /** Monthly cost of the parts a build made, in cents; null when no figure is known yet. */
  monthlyCents(build: LocationBuildRow): Promise<number | null>
  raise(opts: Parameters<typeof trackError>[0]): Promise<unknown>
  /** True the first time (within a week) a build is claimed: the notice goes out only then. */
  claimNotice(buildId: number): Promise<boolean>
  notify(n: { subject: string; message: string }): Promise<unknown>
}

/** A build that stopped with parts made: failed, interrupted, or planned but already building. */
const HALF_MADE = new Set(['failed', 'interrupted', 'planned'])

const madeIds = (b: LocationBuildRow): number[] =>
  Object.entries(b.made.resources)
    .filter(([, id]) => !b.made.adopted.includes(Number(id)))
    .map(([, id]) => Number(id))

/** The newest run-rate figure of each part the build made (the Costs page's own rows). */
async function defaultMonthlyCents(b: LocationBuildRow): Promise<number | null> {
  const ids = madeIds(b)
  if (!ids.length) return null
  try {
    const rows = (await db('nivaro_hub_cost_runrate')
      .where('kind', 'resource')
      .whereIn('resource_id', ids)
      .orderBy('sampled_at', 'desc')
      .select('resource_id', 'monthly_cents')) as Array<{
      resource_id: unknown
      monthly_cents: unknown
    }>
    const newest = new Map<number, number>()
    for (const r of rows)
      if (!newest.has(Number(r.resource_id)))
        newest.set(Number(r.resource_id), Number(r.monthly_cents) || 0)
    return newest.size ? [...newest.values()].reduce((a, c) => a + c, 0) : null
  } catch {
    return null
  }
}

async function defaultClaim(buildId: number): Promise<boolean> {
  const redis = getApp()?.redis as
    | { set(k: string, v: string, ...a: Array<string | number>): Promise<unknown> }
    | undefined
  if (!redis) return false
  try {
    return (
      (await redis.set(`nvr:hub:location-stale:${buildId}`, '1', 'EX', NOTICE_TTL_S, 'NX')) === 'OK'
    )
  } catch {
    return false
  }
}

async function defaultNotify(n: { subject: string; message: string }): Promise<void> {
  await deliverHubNotice(await hubAdminRecipients(), {
    subject: n.subject,
    message: n.message,
    path: '/hub/hosts',
    source: { kind: 'hub', label: 'location_stale' },
    why: 'You are a Hub administrator.'
  } as Parameters<typeof deliverHubNotice>[1])
}

const defaultStaleDeps: StaleDeps = {
  now: () => new Date(),
  monthlyCents: defaultMonthlyCents,
  raise: (o) => trackError(o),
  claimNotice: defaultClaim,
  notify: defaultNotify
}

const dollars = (cents: number): string =>
  `$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)}`

export async function staleLocationTick(
  over: Partial<StaleDeps> = {}
): Promise<{ stale: number; notified: number }> {
  const d: StaleDeps = { ...defaultStaleDeps, ...over }
  const cutoff = d.now().getTime() - STALE_AFTER_MS
  let stale = 0
  let notified = 0
  for (const b of await listLocationBuilds()) {
    if (b.kind !== 'build' || !HALF_MADE.has(b.status)) continue
    if (madeIds(b).length === 0) continue
    if (b.updated_at.getTime() > cutoff) continue
    stale++
    const name = (b.plan as { input?: { name?: string } } | null)?.input?.name || b.key
    const cents = await d.monthlyCents(b)
    const cost = cents == null ? 'cost not yet known' : `${dollars(cents)}/month`
    const message = `AWS location ${name} left half made: ${cost}`
    // One open issue per build: the key never changes, so every tick bumps the same issue.
    await d.raise({
      source: 'server',
      route: 'hub/location',
      severity: 'medium',
      message,
      fingerprint: stableIssueKey(LOCATION_STALE_JOB, b.id),
      refreshDetails: true,
      summary:
        'A deploy location build stopped before it finished and the parts it made still bill. Resume the build or remove the location from the Hub.'
    })
    if (await d.claimNotice(b.id)) {
      const text = hubEventText({ kind: 'location_stale', detail: cost }, { app: name, env: null })
      await d.notify(text)
      notified++
    }
  }
  return { stale, notified }
}

// ── Hub address drift ──

const hubCidrsOf = (driver: DockerDriverRow): string[] =>
  Array.isArray(driver.config.hub_cidrs) ? driver.config.hub_cidrs : []

/**
 * The Hub's current address is outside the list the location's agent port is open to. Never for a
 * driver with no list or one that lets everyone in, and never when the address is not known.
 */
export function hubAddressDrift(
  driver: DockerDriverRow,
  current: string | null
): { drift: boolean; current: string | null } {
  const cidrs = hubCidrsOf(driver)
  if (!current || cidrs.length === 0) return { drift: false, current: current ?? null }
  const ranges = cidrs.map((c) => parseRange(c))
  if (ranges.some((r) => r && r.v === 4 && r.prefix === 0)) return { drift: false, current }
  const me = parseRange(current)
  if (!me) return { drift: false, current }
  const inside = ranges.some((r) => r && r.v === me.v && me.start >= r.start && me.end <= r.end)
  return { drift: !inside, current }
}

/**
 * What the agent check answers instead of its plain refusal: the new address, only when the agent
 * did not answer and the Hub's address left the list. null = nothing to add.
 */
export async function agentAddressAnswer(
  driver: DockerDriverRow,
  state: { unreachable: boolean },
  detect: () => Promise<string | null> = detectHubAddress
): Promise<{ agent: 'HUB_ADDRESS_CHANGED'; current_address: string } | null> {
  if (!state.unreachable || hubCidrsOf(driver).length === 0) return null
  const r = hubAddressDrift(driver, await detect())
  return r.drift && r.current ? { agent: 'HUB_ADDRESS_CHANGED', current_address: r.current } : null
}

// ── The address update ──

export interface AddressUpdateDeps {
  getDriver(id: number): Promise<DockerDriverRow | null>
  actor?: HubActor
}

/**
 * Plans the new address list for a location's agent port: an ordinary shared-scope change, as an
 * administrator, that updates only the agent security group's ingress (the group holds nothing but
 * the agent-port rules). Recorded as a build row `<buildKey>-address-<n>`. The driver config keeps
 * the old list until the change is applied (`settleAddressUpdates`).
 */
export async function planHubAddressUpdate(
  driverId: number,
  cidrs: string[],
  deps: Partial<AddressUpdateDeps> = {}
): Promise<{ changeId: number; planHash: string }> {
  if (!Array.isArray(cidrs) || cidrs.length === 0 || cidrs.length > MAX_HUB_CIDRS)
    throw new LocationPlanError('BAD_CIDR', `List one to ${MAX_HUB_CIDRS} IPv4 addresses.`)
  for (const c of cidrs)
    if (!ipv4Cidr(c))
      throw new LocationPlanError(
        'BAD_CIDR',
        `"${String(c)}" is not an IPv4 CIDR (like 203.0.113.7/32).`
      )
  const driver = await (deps.getDriver ?? getDriver)(driverId)
  if (!driver || driver.kind !== 'docker')
    throw new LocationPlanError('BAD_INPUT', 'That driver is not a Docker driver.')
  const all = await listLocationBuilds()
  const source = all.find(
    (b) => b.driver_id === driverId && b.kind === 'build' && b.status === 'ready'
  )
  const sg = source?.made.resources.agent_sg
  if (!source || sg == null)
    throw new LocationPlanError('BAD_INPUT', 'No built AWS location belongs to this driver.')

  const actor: HubActor = deps.actor ?? {
    id: source.created_by ?? '',
    isAdmin: true,
    via: 'session'
  }
  const plan = await planResourceChange(
    {
      connectionId: source.connection_id,
      scope: 'shared',
      ops: [
        {
          action: 'update',
          resourceId: Number(sg),
          fields: {
            ingress: cidrs.map((c) => ({
              protocol: 'tcp',
              from_port: AGENT_PORT,
              to_port: AGENT_PORT,
              cidr: c
            }))
          }
        }
      ]
    },
    actor
  )
  const n = all.filter((b) => b.driver_id === driverId && b.kind === 'address_update').length + 1
  await insertLocationBuild({
    key: `${source.key}-address-${n}`,
    connection_id: source.connection_id,
    kind: 'address_update',
    driver_id: driverId,
    status: 'planned',
    plan: { hub_cidrs: cidrs },
    plan_hash: plan.planHash,
    made: { resources: {}, adopted: [], change_ids: { address: plan.changeId } },
    steps: [],
    created_by: actor.id || null
  })
  return { changeId: plan.changeId, planHash: plan.planHash }
}

const FAILED_CHANGE = new Set(['failed', 'interrupted', 'cancelled', 'declined', 'stale'])

/**
 * Follows each open address update to its change: applied → the driver's `hub_cidrs` becomes the
 * new list and the row is ready; failed / cancelled / declined / stale → the row is failed and the
 * driver keeps its old list. Answers how many rows it closed.
 */
export async function settleAddressUpdates(): Promise<number> {
  const rows = (await db(LOCATION_BUILDS)
    .where({ kind: 'address_update' })
    .whereIn('status', ['planned', 'running'])
    .select('id')) as Array<{ id: number }>
  const all = await listLocationBuilds()
  let closed = 0
  for (const { id } of rows) {
    const b = all.find((x) => x.id === Number(id))
    const changeId = b?.made.change_ids.address
    if (!b || changeId == null) continue
    const ch = (await db(RESOURCE_CHANGES).where({ id: changeId }).first('status')) as
      | { status: string }
      | undefined
    if (!ch) continue
    if (ch.status === 'applied' && b.driver_id != null) {
      const driver = await getDriver(b.driver_id)
      const cidrs = (b.plan as { hub_cidrs?: string[] } | null)?.hub_cidrs
      if (driver && driver.kind === 'docker' && cidrs?.length)
        await updateDriver(driver.id, { ...driver, config: { ...driver.config, hub_cidrs: cidrs } })
      await patchLocationBuild(b.id, { status: 'ready' })
      closed++
    } else if (FAILED_CHANGE.has(ch.status)) {
      await patchLocationBuild(b.id, { status: 'failed' })
      closed++
    }
  }
  return closed
}

// ── The job ──

/**
 * Registers the hourly job (:20). The cron plugin holds the one-leader Redis lease and ticks only
 * where cronTicksEnabled(); this adds the Hub-mode check. Called from the Hub provider routes.
 */
export function registerLocationWatchCron(app: FastifyInstance): void {
  if (!hubModeEnabled() || !app.cron) return
  app.cron.schedule(
    'hub-location-stale', // a literal: cron-scope.guard reads the id from the source
    LOCATION_STALE_CRON,
    async () => {
      if (!hubModeEnabled()) return
      const r = await staleLocationTick()
      const closed = await settleAddressUpdates()
      if (r.stale || closed)
        app.log.info(
          `${LOCATION_STALE_JOB}: ${r.stale} half-made locations, ${r.notified} notified, ${closed} address updates settled`
        )
    },
    {
      quiet: true,
      idempotent: 'safe',
      description:
        'Hourly at :20 (Hub only) — raises one issue per AWS deploy location build left half made for more than 24 hours (parts made, status failed / interrupted / planned; the monthly cost comes from the cost run-rate) and tells the Hub administrators once; also closes finished Hub-address updates by copying the new address list into the driver.'
    }
  )
}
