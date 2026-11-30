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
// recorded on the build is never asked for twice.

import { patchLocationBuild, readLocationBuild } from '../location/store.js'
import type { HubActor } from '../providers/engine/contract.js'
import type { CarriedOutcome, CarriedRun } from '../providers/hooks/carried.js'
import { readChange, readResource } from '../providers/store.js'
import { inDomain, locationNameVerdict, zoneOf } from './extra-names.js'
import { domainCertRole, type LocationRules, listenerCertRole } from './location-rules.js'
import type { BaseStepContext } from './steps.js'
import { StepFailure } from './steps.js'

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
}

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

  /** Runs one shared change for a part and records the resource it made on the build. */
  const make = async (key: string, role: string, op: CarriedRun['req']['ops'][number]) => {
    const build = await readLocationBuild(buildId)
    const have = Number(build?.made.resources[role])
    if (Number.isInteger(have) && have > 0) return have
    const out = await deps.runCarried({
      req: { connectionId: conn, scope: 'shared', ops: [op] },
      actor,
      origin: null,
      changeId: changes[key] ?? null,
      onPlanned: async (id) => {
        changes[key] = id
        record.location_cert_changes = { ...changes }
        await ctx.saveMade()
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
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
    const id = Number(row?.steps.find((s) => s.resourceId != null)?.resourceId)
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
  }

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
    await make(`listener:${domain}`, listenerCertRole(domain), {
      action: 'create',
      type: 'aws.listener_certificate',
      fields: {
        region,
        listener: { resourceId: loc.httpsListenerId },
        certificate: { resourceId: certId }
      }
    })
    ctx.log(`location certificate for ${domain} on the load balancer`)
  }
  return domains
}
