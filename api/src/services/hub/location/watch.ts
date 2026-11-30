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
//
// An Azure location (Hub program 2, idea #11) keeps its agent port and its web ports in ONE
// network security group (Azure takes one per interface): its address update replaces only the
// agent-port rules, and its shared PostgreSQL server's Hub firewall rules (`hub-<n>`; the box's
// own rule stays), in the same shared-scope change.

import type { FastifyInstance } from 'fastify'
import { db } from '../../../db/index.js'
import { stableIssueKey, trackError } from '../../error-tracking.js'
import { getApp } from '../../io-holder.js'
import { type DockerDriverRow, getDriver, updateDriver } from '../drivers.js'
import { hubModeEnabled } from '../mode.js'
import { deliverHubNotice, hubAdminRecipients, hubEventText } from '../notify-events.js'
import { coversEveryone, parseRange } from '../providers/cidr.js'
import {
  type HubActor,
  type PlanRequestOp,
  planResourceChange
} from '../providers/engine/contract.js'
import {
  type HubResourceRow,
  listResources,
  RESOURCE_CHANGES,
  readResource
} from '../providers/store.js'
import { detectHubAddress } from './hub-address.js'
import { AGENT_PORT, ipv4Cidr, LocationPlanError, POSTGRES_PORT } from './plan.js'
import {
  insertLocationBuild,
  LOCATION_BUILDS,
  listLocationBuilds,
  locationMonthlyCents,
  patchLocationBuild,
  readLocationBuild
} from './store.js'
import type { LocationBuildRow } from './types.js'

export const LOCATION_STALE_JOB = 'hub-location-stale'
export const LOCATION_STALE_CRON = '20 * * * *'
export const STALE_AFTER_MS = 24 * 3_600_000
/** A removal with no sign of life for this long has died. */
export const REMOVAL_STUCK_MS = 2 * 3_600_000
const NOTICE_TTL_S = 7 * 24 * 3600
const MAX_HUB_CIDRS = 10

// ── Stale builds ──

export interface StaleDeps {
  now(): Date
  /** Monthly cost of the parts a build made, in cents; null when no figure is known yet. */
  /** Which of these resource ids are still live (no `deleted_at`): the parts that still bill. */
  liveParts(ids: number[]): Promise<number[]>
  monthlyCents(build: LocationBuildRow, ids: number[]): Promise<number | null>
  raise(opts: Parameters<typeof trackError>[0]): Promise<unknown>
  /** True the first time (within a week) a build is claimed: the notice goes out only then. */
  claimNotice(buildId: number): Promise<boolean>
  notify(n: { subject: string; message: string }): Promise<unknown>
}

/** A build that stopped with parts made: failed, interrupted, or planned but already building. */
const HALF_MADE = new Set(['failed', 'interrupted', 'planned'])

/**
 * The parts a build made, never one it adopted. Its pending creates (`made.pending`: a row whose
 * provider id was never recorded) count: AWS may have made them, so a half-made build whose only
 * part is such an instance still bills until the row is deleted or discarded.
 */
const madeIds = (b: LocationBuildRow): number[] => {
  const adopted = new Set(b.made.adopted.map(Number))
  const pending = b.made.pending && typeof b.made.pending === 'object' ? b.made.pending : {}
  const ids = [...Object.values(b.made.resources), ...Object.values(pending)].map(Number)
  return [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0 && !adopted.has(id))
}

/** The newest run-rate figure of each part the build made (the Costs page's own rows). */
async function defaultMonthlyCents(_b: LocationBuildRow, ids: number[]): Promise<number | null> {
  const newest = await locationMonthlyCents(ids)
  return newest.size ? [...newest.values()].reduce((a, c) => a + (c || 0), 0) : null
}

async function defaultClaim(buildId: number): Promise<boolean> {
  // Without Redis nothing is claimed, so the signal is the issue only (no Hub notice).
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

async function defaultLiveParts(ids: number[]): Promise<number[]> {
  if (!ids.length) return []
  const rows = (await db('nivaro_hub_resources')
    .whereIn('id', ids)
    .whereNull('deleted_at')
    .select('id')) as Array<{ id: unknown }>
  return rows.map((r) => Number(r.id))
}

const defaultStaleDeps: StaleDeps = {
  now: () => new Date(),
  liveParts: defaultLiveParts,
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
  const removalCutoff = d.now().getTime() - REMOVAL_STUCK_MS
  let stale = 0
  let notified = 0
  const all = await listLocationBuilds()
  // Which builds to flag, and whether the story is a half-made build or a removal that stopped.
  const flagged = new Map<number, { b: LocationBuildRow; removal: boolean }>()
  for (const b of all) {
    if (b.kind === 'build') {
      if (HALF_MADE.has(b.status) && b.updated_at.getTime() <= cutoff)
        flagged.set(b.id, { b, removal: false })
      // A removal that died leaves its build in `removing` with no heartbeat for hours.
      else if (
        b.status === 'removing' &&
        b.updated_at.getTime() <= removalCutoff &&
        (!b.heartbeat_at || b.heartbeat_at.getTime() <= removalCutoff)
      )
        flagged.set(b.id, { b, removal: true })
    } else if (b.kind === 'removal' && (b.status === 'failed' || b.status === 'interrupted')) {
      const owner = all.find((x) => x.kind === 'build' && b.key.startsWith(`${x.key}-removal-`))
      if (owner) flagged.set(owner.id, { b: owner, removal: true })
    }
  }
  for (const { b, removal } of flagged.values()) {
    // Only parts still live at the provider bill: a removal that got far enough leaves none.
    const live = await d.liveParts(madeIds(b))
    if (live.length === 0) continue
    stale++
    const name = (b.plan as { input?: { name?: string } } | null)?.input?.name || b.key
    const cents = await d.monthlyCents(b, live)
    const cost = cents == null ? 'cost not yet known' : `${dollars(cents)}/month`
    const cloud = (b.plan as { provider?: unknown } | null)?.provider === 'azure' ? 'Azure' : 'AWS'
    const message = removal
      ? `${cloud} location ${name} removal stopped: ${cents == null ? cost : `${dollars(cents)}/month`} still billing`
      : `${cloud} location ${name} left half made: ${cost}`
    // One open issue per build: the key never changes, so every tick bumps the same issue.
    await d.raise({
      source: 'server',
      route: 'hub/location',
      severity: 'medium',
      message,
      fingerprint: stableIssueKey(LOCATION_STALE_JOB, b.id),
      refreshDetails: true,
      summary: removal
        ? 'Removing a deploy location stopped before it finished and some parts it made still bill. Run the removal again from the Hub.'
        : 'A deploy location build stopped before it finished and the parts it made still bill. Resume the build or remove the location from the Hub.'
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
  readResource(id: number): Promise<Pick<HubResourceRow, 'id' | 'desired' | 'external_id'> | null>
  /**
   * App-owned database security groups made on this location: an app-scope group that an
   * aws.rds_instance row attaches AND that has a 5432 rule from this agent group.
   */
  appDatabaseGroups(
    connectionId: number,
    agentSgExternalId: string
  ): Promise<Array<Pick<HubResourceRow, 'id' | 'desired' | 'app_id' | 'environment_id'>>>
}

type SgRuleLike = Record<string, unknown>
const isCidr5432 = (r: SgRuleLike): boolean =>
  (typeof r.cidr === 'string' || typeof r.cidr6 === 'string') &&
  Number(r.from_port) === POSTGRES_PORT

/** Keeps every rule but the 5432 ones sourced from an address, then adds the new addresses. */
function withHubAddresses(ingress: unknown, cidrs: string[]): SgRuleLike[] {
  const kept = (Array.isArray(ingress) ? (ingress as SgRuleLike[]) : []).filter(
    (r) => !isCidr5432(r)
  )
  return [
    ...kept,
    ...cidrs.map((cidr) => ({
      protocol: 'tcp',
      from_port: POSTGRES_PORT,
      to_port: POSTGRES_PORT,
      cidr
    }))
  ]
}

async function defaultAppDatabaseGroups(connectionId: number, agentSgExternalId: string) {
  // A database group is one an RDS instance attaches (its security_groups refs).
  const rds = await listResources({ connectionId, type: 'aws.rds_instance' })
  const attached = new Set<number>()
  for (const r of rds)
    for (const ref of r.refs ?? [])
      if (ref.field === 'security_groups') attached.add(ref.resourceId)
  const groups = await listResources({ connectionId, type: 'aws.security_group', scope: 'app' })
  return groups.filter((g) => {
    if (!attached.has(g.id)) return false
    const ing = (g.desired as { ingress?: unknown } | null)?.ingress
    return (
      Array.isArray(ing) &&
      (ing as SgRuleLike[]).some(
        (r) => Number(r.from_port) === POSTGRES_PORT && r.source_group === agentSgExternalId
      )
    )
  })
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
): Promise<{
  changeId: number
  planHash: string
  changeIds: Record<string, number>
  skipped: number[]
}> {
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
    throw new LocationPlanError('BAD_INPUT', 'No built deploy location belongs to this driver.')

  // One address update at a time: a second one planned beside an open one would race it for the
  // same groups and the driver's list. An open one older than a day is abandoned (its changes
  // never all started): it is marked failed and a new one may be planned.
  for (const open of all.filter(
    (b) =>
      b.driver_id === driverId &&
      b.kind === 'address_update' &&
      (b.status === 'planned' || b.status === 'running')
  )) {
    if (Date.now() - open.created_at.getTime() <= STALE_AFTER_MS)
      throw new LocationPlanError(
        'ADDRESS_UPDATE_OPEN',
        'An address update of this location is still open: start or finish its changes first.'
      )
    await patchLocationBuild(open.id, {
      status: 'failed',
      error_code: 'ADDRESS_UPDATE_ABANDONED',
      error_text: 'Not finished within 24 hours; a newer address update replaced it.'
    })
  }

  const actorOf = (): HubActor =>
    deps.actor ?? { id: source.created_by ?? '', isAdmin: true, via: 'session' }
  const record = async (planHash: string, changeIds: Record<string, number>) => {
    const n = all.filter((b) => b.driver_id === driverId && b.kind === 'address_update').length + 1
    await insertLocationBuild({
      key: `${source.key}-address-${n}`,
      connection_id: source.connection_id,
      kind: 'address_update',
      driver_id: driverId,
      status: 'planned',
      plan: { hub_cidrs: cidrs },
      plan_hash: planHash,
      made: { resources: {}, adopted: [], change_ids: changeIds },
      steps: [],
      created_by: actorOf().id || null
    })
  }

  // Azure: one change on the location's own parts (no app-owned database groups there).
  if ((source.plan as { provider?: unknown } | null)?.provider === 'azure') {
    const read = deps.readResource ?? readResource
    const ops: PlanRequestOp[] = []
    const nsg = await read(Number(sg))
    const kept = (
      Array.isArray(nsg?.desired?.ingress) ? (nsg?.desired?.ingress as SgRuleLike[]) : []
    ).filter((r) => Number(r.from_port) !== AGENT_PORT)
    ops.push({
      action: 'update',
      resourceId: Number(sg),
      fields: {
        ingress: [
          ...cidrs.map((c) => ({
            protocol: 'tcp',
            from_port: AGENT_PORT,
            to_port: AGENT_PORT,
            cidr: c
          })),
          ...kept
        ]
      }
    })
    const skipped: number[] = []
    const pg = source.made.resources.postgres_server
    if (pg != null) {
      // A range from 0.0.0.0 would read as "every Azure service" in the database firewall.
      if (coversEveryone(cidrs) || cidrs.some((c) => ipv4Cidr(c)?.[0] === 0))
        throw new LocationPlanError(
          'DB_NEEDS_HUB_ADDRESS',
          'This location has a database the Hub reaches by address. Give the Hub’s own address, not the whole internet.'
        )
      const row = await read(Number(pg))
      const rules = Array.isArray(row?.desired?.firewall_rules)
        ? (row?.desired?.firewall_rules as Array<Record<string, unknown>>)
        : null
      if (row && rules)
        ops.push({
          action: 'update',
          resourceId: row.id,
          fields: {
            firewall_rules: [
              ...rules.filter((r) => !/^hub-\d+$/.test(String(r.name ?? ''))),
              ...cidrs.map((c, i) => ({ name: `hub-${i + 1}`, ...firewallRange(c) }))
            ]
          }
        })
      else if (row) skipped.push(row.id)
    }
    const plan = await planResourceChange(
      { connectionId: source.connection_id, scope: 'shared', ops },
      actorOf()
    )
    const changeIds = { address: plan.changeId }
    await record(plan.planHash, changeIds)
    return { changeId: plan.changeId, planHash: plan.planHash, changeIds, skipped }
  }

  // Every database group that lets the Hub in follows the Hub's address: the location's own
  // (shared scope, with the agent group; replace only its address rules, keep the agent-group
  // rule) and the app-owned ones made on this location by Create app (one app-scope change per
  // app environment: a change judges one scope). A group with no stored ingress is skipped and
  // listed, never rewritten with only address rules.
  const read = deps.readResource ?? readResource
  const skipped: number[] = []
  const sharedDb: PlanRequestOp[] = []
  const hasIngress = (d: Record<string, unknown> | null | undefined) =>
    Array.isArray(d?.ingress) && (d?.ingress as unknown[]).length > 0
  const dbSg = source.made.resources.db_sg
  if (dbSg != null) {
    const row = await read(Number(dbSg))
    if (row && hasIngress(row.desired))
      sharedDb.push({
        action: 'update',
        resourceId: row.id,
        fields: { ingress: withHubAddresses(row.desired?.ingress, cidrs) }
      })
    else if (row) skipped.push(row.id)
  }
  const byApp = new Map<string, { appId: number; environmentId: number; ops: PlanRequestOp[] }>()
  const agentRow = await read(Number(sg))
  if (agentRow?.external_id) {
    const apps = await (deps.appDatabaseGroups ?? defaultAppDatabaseGroups)(
      source.connection_id,
      agentRow.external_id
    )
    for (const g of apps) {
      if (!hasIngress(g.desired) || g.app_id == null || g.environment_id == null) {
        skipped.push(g.id)
        continue
      }
      const k = `${g.app_id}_${g.environment_id}`
      const slot = byApp.get(k) ?? { appId: g.app_id, environmentId: g.environment_id, ops: [] }
      slot.ops.push({
        action: 'update',
        resourceId: g.id,
        fields: { ingress: withHubAddresses(g.desired?.ingress, cidrs) }
      })
      byApp.set(k, slot)
    }
  }
  if ((sharedDb.length > 0 || byApp.size > 0) && coversEveryone(cidrs))
    throw new LocationPlanError(
      'DB_NEEDS_HUB_ADDRESS',
      'This location has a database the Hub reaches by address. Give the Hub’s own address, not the whole internet.'
    )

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
        },
        ...sharedDb
      ]
    },
    actor
  )
  const changeIds: Record<string, number> = { address: plan.changeId }
  for (const [k, slot] of byApp) {
    const r = await planResourceChange(
      {
        connectionId: source.connection_id,
        scope: 'app',
        appId: slot.appId,
        environmentId: slot.environmentId,
        ops: slot.ops
      },
      actor
    )
    changeIds[`app_${k}`] = r.changeId
  }
  const n = all.filter((b) => b.driver_id === driverId && b.kind === 'address_update').length + 1
  await insertLocationBuild({
    key: `${source.key}-address-${n}`,
    connection_id: source.connection_id,
    kind: 'address_update',
    driver_id: driverId,
    status: 'planned',
    plan: { hub_cidrs: cidrs },
    plan_hash: plan.planHash,
    made: { resources: {}, adopted: [], change_ids: changeIds },
    steps: [],
    created_by: actor.id || null
  })
  return { changeId: plan.changeId, planHash: plan.planHash, changeIds, skipped }
}

const FAILED_CHANGE = new Set(['failed', 'interrupted', 'cancelled', 'declined', 'stale'])

/** An IPv4 CIDR as an Azure firewall rule's first and last address. */
function firewallRange(cidr: string): { start_ip: string; end_ip: string } {
  const [n, prefix] = ipv4Cidr(cidr) as [number, number]
  const size = prefix === 0 ? 2 ** 32 : 2 ** (32 - prefix)
  const ip = (x: number) => [24, 16, 8, 0].map((s) => (x >>> s) & 255).join('.')
  return { start_ip: ip(n), end_ip: ip(n + size - 1) }
}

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
  let closed = 0
  for (const { id } of rows) if (await settleAddressUpdate(Number(id))) closed++
  return closed
}

/** One address update row (the route calls this right after a successful start). True = closed. */
export async function settleAddressUpdate(rowId: number): Promise<boolean> {
  const b = await readLocationBuild(rowId)
  if (!b || b.kind !== 'address_update' || !['planned', 'running'].includes(b.status)) return false
  const ids = Object.values(b.made.change_ids)
    .filter((v) => v != null)
    .map(Number)
  if (ids.length === 0) return false
  const rows = (await db(RESOURCE_CHANGES).whereIn('id', ids).select('id', 'status')) as Array<{
    id: number
    status: string
  }>
  if (rows.length < ids.length) return false
  // One failed part fails the row; the driver's list moves only when every part is applied.
  if (rows.some((r) => FAILED_CHANGE.has(r.status))) {
    await patchLocationBuild(b.id, { status: 'failed' })
    return true
  }
  if (rows.every((r) => r.status === 'applied') && b.driver_id != null) {
    const driver = await getDriver(b.driver_id)
    const cidrs = (b.plan as { hub_cidrs?: string[] } | null)?.hub_cidrs
    if (driver && driver.kind === 'docker' && cidrs?.length)
      await updateDriver(driver.id, { ...driver, config: { ...driver.config, hub_cidrs: cidrs } })
    await patchLocationBuild(b.id, { status: 'ready' })
    return true
  }
  return false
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
        'Hourly at :20 (Hub only) — raises one issue per AWS or Azure deploy location build left half made for more than 24 hours (parts made, status failed / interrupted / planned; the monthly cost comes from the cost run-rate) and tells the Hub administrators once; also closes finished Hub-address updates by copying the new address list into the driver.'
    }
  )
}
