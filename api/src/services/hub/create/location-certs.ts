// Full domains on an AWS deploy location in load balancer mode (ruling 4, 2026-11-29): a name in
// a domain other than the location's own needs a certificate on the load balancer. The Hub asks
// ACM for one certificate per domain (`*.<domain>` + `<domain>`, validated by DNS in its Route 53
// zone), waits until ACM has ISSUED it, then adds it to the location's HTTPS listener as an extra
// listener certificate (aws.listener_certificate, served by SNI).
//
// Both are SHARED parts of the location, made once per domain and re-used by later apps: the
// build row keeps them in `made.resources` (roles `domain_cert:<domain>` and
// `listener_cert:<domain>`), so the location's page lists them with their cost and a removal of
// the location deletes them with it. Making them is an ordinary shared-scope change planned and
// started for the person who started the creation: the engine's SHARED_ADMIN_ONLY gate holds it
// to Hub administrators. Deleting one while an environment on the location uses a name in its
// domain is refused (engine/gates.ts hubRecordBlockers, SHARED_IN_USE).
//
// A retry picks every change up where it stopped (`made.location_cert_changes`): a certificate
// recorded on the build is never asked for twice while its resource row is live. A recorded part
// that was deleted since (or a listener certificate that names another certificate) is made
// again. The decision "is there one, else make one" and its role write run under a per-location
// lock (`nvr:hub:location-cert:<build id>`, the creation's keyed lock: Redis in production), so
// two creations at once never both ask ACM for the same domain.

import { hubDrRunsStopped } from '../dr/role-cache.js'
import { patchLocationBuild, readLocationBuild } from '../location/store.js'
import type { HubActor } from '../providers/engine/contract.js'
import type { CarriedOutcome, CarriedRun } from '../providers/hooks/carried.js'
import { type HubResourceRow, readChange, readResource } from '../providers/store.js'
import { inDomain, locationNameVerdict, zoneOf } from './extra-names.js'
import { domainCertRole, type LocationRules, listenerCertRole } from './location-rules.js'
import type { BaseStepContext } from './steps.js'
import { StepFailure } from './steps.js'
import { CREATE_LOCK_RENEW_MS, type KeyedLock } from './store.js'

/** One creation at a time decides (and makes) a location's certificate for a domain. */
export const locationCertLockKey = (buildId: number) => `nvr:hub:location-cert:${buildId}`
/** How long a creation waits for another one's certificate decision (default 10 minutes). */
const LOCK_WAIT_MS = 10 * 60_000
const LOCK_POLL_MS = 2_000

/** ACM states a certificate never leaves for ISSUED: waiting longer cannot help. */
const CERT_DEAD_STATES: ReadonlySet<string> = new Set([
  'FAILED',
  'REVOKED',
  'EXPIRED',
  'VALIDATION_TIMED_OUT',
  'INACTIVE'
])

export interface LocationCertDeps {
  runCarried: (o: CarriedRun) => Promise<CarriedOutcome>
  /** ACM's status of a certificate (providers/aws/reads.ts certificateStatus). */
  certificateStatus: (connectionId: number, region: string, arn: string) => Promise<string | null>
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** How long one certificate may take to be issued (default 30 minutes). */
  issueDeadlineMs?: number
  pollMs?: number
  /** The per-location lock (default the step's keyed lock, ctx.deps.repoLock). */
  lock?: KeyedLock
  lockWaitMs?: number
  /** How often the held lock is renewed (default CREATE_LOCK_RENEW_MS, 60 s). */
  lockRenewMs?: number
}

const live = (r: HubResourceRow | null): r is HubResourceRow => !!r && !r.deleted_at

/** The domains (other than the location's own) whose certificate the listener still needs. */
export function domainsNeedingCerts(names: readonly string[], loc: LocationRules): string[] {
  if (loc.tlsMode !== 'load_balancer') return []
  const have = new Set(loc.certDomains ?? (loc.domain ? [loc.domain] : []))
  const out: string[] = []
  for (const n of names) {
    const v = locationNameVerdict(n, loc)
    if (!v.ok) throw new StepFailure(v.code, v.message)
    if (!have.has(v.certDomain) && !out.includes(v.certDomain)) out.push(v.certDomain)
  }
  return out
}

/**
 * Makes (or picks up) the certificate and the listener certificate of every domain `names` need.
 * Answers the domains it handled. Throws StepFailure with the engine's code on a refusal.
 */
export async function ensureLocationCerts(
  ctx: BaseStepContext,
  loc: LocationRules,
  names: readonly string[],
  actor: HubActor,
  deps: LocationCertDeps
): Promise<string[]> {
  const domains = domainsNeedingCerts(names, loc)
  if (!domains.length) return []
  const buildId = loc.buildId
  const conn = Number(loc.connectionId)
  const region = loc.region ?? ''
  if (!buildId || !Number.isInteger(conn) || conn < 1 || !region || !loc.httpsListenerId)
    throw new StepFailure(
      'LOCATION_NOT_READY',
      'The deploy location has no HTTPS listener on record: open its page and retry its build.'
    )
  const record = ctx.made
  const changes: Record<string, number> = { ...(record.location_cert_changes ?? {}) }

  const lock = deps.lock ?? ctx.deps.repoLock
  /** Runs `fn` holding the location's certificate lock (waits for another creation's). */
  const locked = async <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const key = locationCertLockKey(buildId)
    const until = deps.now() + (deps.lockWaitMs ?? LOCK_WAIT_MS)
    let token = await lock.take(key)
    while (!token) {
      if (deps.now() > until || ctx.signal?.aborted)
        throw new StepFailure(
          'LOCK_UNAVAILABLE',
          'Another creation is making a certificate on this deploy location: retry in a few minutes.'
        )
      await deps.sleep(LOCK_POLL_MS)
      token = await lock.take(key)
    }
    // Renewed while held (a carried change may wait up to 30 minutes; the lock lives 5).
    const held = token
    // A renewal that answers lost (another holder, or this Hub fenced by another Hub — Hub
    // disaster recovery) aborts the carried change at its next step.
    const lostLock = new AbortController()
    const timer = setInterval(() => {
      void Promise.resolve(lock.renew(key, held))
        .then((ok) => {
          if (ok === false) lostLock.abort()
        })
        .catch(() => undefined)
    }, deps.lockRenewMs ?? CREATE_LOCK_RENEW_MS)
    timer.unref?.()
    try {
      if (hubDrRunsStopped())
        throw new StepFailure(
          'LOCK_LOST',
          'This Hub is not the primary (fenced or not yet sure of its role): the certificate was not made.'
        )
      return await fn(ctx.signal ? AbortSignal.any([ctx.signal, lostLock.signal]) : lostLock.signal)
    } finally {
      clearInterval(timer)
      await lock.release(key, token)
    }
  }

  /**
   * Runs one shared change for a part and records the resource it made on the build, unless the
   * build already holds a live part for the role that `fits` (a listener certificate must name
   * the certificate in use). Under the location's lock.
   */
  const make = (
    key: string,
    role: string,
    op: CarriedRun['req']['ops'][number],
    fits: (row: HubResourceRow) => boolean = () => true
  ) =>
    locked(async (signal) => {
      const build = await readLocationBuild(buildId)
      const have = Number(build?.made.resources[role])
      if (Number.isInteger(have) && have > 0) {
        const row = await readResource(have)
        if (live(row) && fits(row)) return have
      }
      // A change of an earlier try is picked up only while what it made is still there.
      let changeId: number | null = changes[key] ?? null
      if (changeId != null) {
        const prior = await readChange(changeId)
        const madeId = Number(prior?.steps.find((x) => x.resourceId != null)?.resourceId)
        if (prior?.status === 'applied') {
          const row = madeId > 0 ? await readResource(madeId) : null
          if (!live(row) || !fits(row)) changeId = null
        }
      }
      const out = await deps.runCarried({
        req: { connectionId: conn, scope: 'shared', ops: [op] },
        actor,
        origin: null,
        changeId,
        onPlanned: async (id) => {
          changes[key] = id
          record.location_cert_changes = { ...changes }
          await ctx.saveMade()
        },
        signal,
        sleep: deps.sleep
      })
      if (out.status !== 'applied')
        throw new StepFailure(
          out.status === 'blocked' ? out.code : 'PROVIDER_CHANGE_FAILED',
          out.status === 'pending_approval'
            ? `Resource change #${out.changeId} waits for a Hub administrator's approval; retry once it is approved.`
            : `Resource change${out.changeId ? ` #${out.changeId}` : ''} did not apply: ${out.message}`
        )
      const row = await readChange(out.changeId)
      const id = Number(row?.steps.find((x) => x.resourceId != null)?.resourceId)
      if (!Number.isInteger(id) || id < 1)
        throw new StepFailure(
          'PROVIDER_CHANGE_FAILED',
          `Resource change #${out.changeId} made no part on record: retry the step.`
        )
      // Kept on the build: the location's own part from now on (its page, its removal).
      const fresh = await readLocationBuild(buildId)
      if (fresh)
        await patchLocationBuild(buildId, {
          made: { ...fresh.made, resources: { ...fresh.made.resources, [role]: id } }
        })
      return id
    })

  for (const domain of domains) {
    const zone = zoneOf(domain, loc.zones ?? [])
    if (!zone || !inDomain(domain, zone.name))
      throw new StepFailure(
        'HOSTNAME_NOT_ALLOWED',
        `${domain} has no Route 53 zone the Hub manages to validate its certificate in.`
      )
    const certId = await make(`cert:${domain}`, domainCertRole(domain), {
      action: 'create',
      type: 'aws.acm_certificate',
      fields: {
        region,
        domain: `*.${domain}`,
        alternative_names: [domain],
        zone: { resourceId: zone.resourceId }
      }
    })
    // ELB refuses a certificate that is still pending validation: wait for ISSUED.
    const cert = await readResource(certId)
    const arn = cert?.external_id ?? ''
    if (!arn)
      throw new StepFailure(
        'PROVIDER_CHANGE_FAILED',
        `The certificate for ${domain} has no ARN on record: retry the step.`
      )
    const until = deps.now() + (deps.issueDeadlineMs ?? 30 * 60_000)
    for (;;) {
      const status = await deps.certificateStatus(conn, region, arn)
      if (status === 'ISSUED') break
      if (status && CERT_DEAD_STATES.has(status))
        throw new StepFailure(
          'CERTIFICATE_NOT_ISSUED',
          `AWS Certificate Manager did not issue the certificate for ${domain} (${status}). Check its validation records in the ${zone.name} zone.`
        )
      if (deps.now() > until)
        throw new StepFailure(
          'CERTIFICATE_NOT_ISSUED',
          `The certificate for ${domain} was still ${status ?? 'not issued'} after ${Math.round((deps.issueDeadlineMs ?? 30 * 60_000) / 60_000)} minutes. Check its validation records in the ${zone.name} zone, then retry: the step waits for it again.`
        )
      if (ctx.signal?.aborted)
        throw new StepFailure(
          'INTERRUPTED',
          'The step stopped while the certificate was validating.'
        )
      await deps.sleep(deps.pollMs ?? 15_000)
    }
    await make(
      `listener:${domain}`,
      listenerCertRole(domain),
      {
        action: 'create',
        type: 'aws.listener_certificate',
        fields: {
          region,
          listener: { resourceId: loc.httpsListenerId },
          certificate: { resourceId: certId }
        }
      },
      (row) => row.refs.some((r) => r.resourceId === certId)
    )
    ctx.log(`location certificate for ${domain} on the load balancer`)
  }
  return domains
}
