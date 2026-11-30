// Full domains, after creation: the names an environment edit (POST /apps/:id/environments,
// PATCH /environments/:envId) gives an environment are judged the way Create app judges them.
// Only what the edit really changes is judged (the admin form always sends base_url), and an
// environment that is not on a Docker driver (a GitLab target, no placement) keeps the rules it
// had before full domains: only its extra names are judged.
//   - an extra name is none of the environment's own names (BAD_EXTRA_NAMES);
//   - on a Docker driver, a changed base host, changed hostnames and extra names are no other
//     Hub environment's nor the Hub's own (HOSTNAME_TAKEN; extra names on any driver);
//   - on an AWS deploy location, each changed name (every name on a move there) sits under its
//     domain or in a managed public zone of its connection (HOSTNAME_NOT_ALLOWED), at most one
//     label under its certificate's domain behind a load balancer (NAME_OUTSIDE_LOCATION_CERT),
//     in a domain whose certificate the load balancer already holds (DOMAIN_NEEDS_CERT: only
//     Create app makes one), and the location's agent keeps to MAX_LOCATION_ZONES zones
//     (ZONES_TOO_MANY), counted the way the deploy counts them (locationZoneCount).
// DNS records for a name added here stay the person's job (the edit form says so).

import { hubOwnHostnames } from './app-config.js'
import { locationNameVerdict, locationZoneCount, MAX_LOCATION_ZONES } from './extra-names.js'
import type { LocationRules } from './location-rules.js'

export interface EnvNamesInput {
  /** The environment being edited; null for a new one. */
  envId: number | null
  /** The placement the environment has after the edit. */
  placementId: number | null
  baseUrl: string
  hostnames: string[]
  extras: string[]
  /** What the edit changes (compared with the stored values; everything for a new one). */
  changed: { base: boolean; hostnames: boolean; extras: boolean; placement: boolean }
}

export interface EnvNamesRefusal {
  status: number
  code: string
  message: string
}

/** Where a placement puts the environment: a Docker driver, and the AWS location it is. */
export interface PlacementNaming {
  docker: boolean
  location: LocationRules | null
}

export interface EnvNamesDeps {
  /** What the placement is (default: the placement's driver and its location rules). */
  placementOf?: (placementId: number) => Promise<PlacementNaming>
  /** Every name the OTHER Hub environments claim. */
  otherNames?: (envId: number) => Promise<Set<string>>
  /** The Hub's own host names (HUB_URL, ADMIN_URL, PUBLIC_URL). */
  hubOwn?: () => string[]
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase() || null
  } catch {
    return null
  }
}

async function defaultPlacementOf(placementId: number): Promise<PlacementNaming> {
  const { getDriver, getPlacement } = await import('../drivers.js')
  const placement = await getPlacement(placementId)
  if (!placement || placement.kind === 'shared' || placement.driver_id == null)
    return { docker: false, location: null }
  const driver = await getDriver(placement.driver_id)
  if (driver?.kind !== 'docker') return { docker: false, location: null }
  const { locationRulesFor } = await import('./location-rules.js')
  return { docker: true, location: await locationRulesFor(driver) }
}

async function defaultOtherNames(envId: number): Promise<Set<string>> {
  const { otherEnvironmentNames } = await import('../docker/stack-settings.js')
  return otherEnvironmentNames(envId)
}

const defaultHubOwn = () =>
  hubOwnHostnames([process.env.HUB_URL, process.env.ADMIN_URL, process.env.PUBLIC_URL])

const lower = (xs: string[]) => [...new Set(xs.map((h) => h.trim().toLowerCase()).filter(Boolean))]

/** The first refusal of the edit's names, or null. */
export async function environmentNamesRefusal(
  c: EnvNamesInput,
  deps: EnvNamesDeps = {}
): Promise<EnvNamesRefusal | null> {
  const ch = c.changed
  if (!ch.base && !ch.hostnames && !ch.extras && !ch.placement) return null
  const base = hostOf(c.baseUrl)
  const hostnames = lower(c.hostnames)
  const extras = lower(c.extras)
  const own = [...new Set([...(base ? [base] : []), ...hostnames])]
  const mine = extras.find((x) => own.includes(x))
  if (mine)
    return {
      status: 400,
      code: 'BAD_EXTRA_NAMES',
      message: `${mine} is already one of this environment's own names: list only names that redirect to it.`
    }
  const where =
    c.placementId == null
      ? { docker: false, location: null }
      : await (deps.placementOf ?? defaultPlacementOf)(c.placementId)

  // Names no other environment (nor the Hub) may hold: the changed ones; the base host and
  // hostnames only on a Docker driver (a GitLab environment keeps its old rules).
  const claimed = [
    ...(where.docker && (ch.base || ch.placement) && base ? [base] : []),
    ...(where.docker && (ch.hostnames || ch.placement) ? hostnames : []),
    ...(ch.extras || ch.placement ? extras : [])
  ]
  if (claimed.length) {
    const taken = new Set([
      ...(await (deps.otherNames ?? defaultOtherNames)(c.envId ?? 0)),
      ...(deps.hubOwn ?? defaultHubOwn)().map((h) => h.toLowerCase())
    ])
    const x = claimed.find((n) => taken.has(n))
    if (x)
      return {
        status: 409,
        code: 'HOSTNAME_TAKEN',
        message: `${x} is already used by another environment or by the Hub itself.`
      }
  }

  const loc = where.location
  if (!loc?.domain) return null
  // On a location: each changed name (every name on a move onto it) meets the location's rules.
  const judged = [
    ...((ch.base || ch.placement) && base ? [base] : []),
    ...(ch.hostnames || ch.placement ? hostnames : []),
    ...(ch.extras || ch.placement ? extras : [])
  ]
  const have = new Set(loc.certDomains ?? [loc.domain])
  for (const n of new Set(judged)) {
    const v = locationNameVerdict(n, loc)
    if (!v.ok) return { status: 400, code: v.code, message: v.message }
    if (loc.tlsMode === 'load_balancer' && v.certDomain !== loc.domain && !have.has(v.certDomain))
      return {
        status: 409,
        code: 'DOMAIN_NEEDS_CERT',
        message: `${n} is in ${v.certDomain}, which has no certificate on the location's load balancer yet. Add the first name in this domain through Create app, which makes its certificate.`
      }
  }
  // The agent holds at most MAX_LOCATION_ZONES zones: THE count the deploy makes, this
  // environment's new names (base host, hostnames, extra names) in place of its old ones.
  const used = locationZoneCount(loc, loc.driverNames ?? [], [...own, ...extras], c.envId)
  if (loc.driverNames === null && used.zones.length)
    return {
      status: 409,
      code: 'ZONES_UNKNOWN',
      message:
        'The Hub could not read the names already in use on this deploy location, so it cannot tell whether its agent takes these zones: try again.'
    }
  if (used.zones.length > MAX_LOCATION_ZONES)
    return {
      status: 409,
      code: 'ZONES_TOO_MANY',
      message: `The apps on this deploy location would use ${used.zones.length} DNS zones; its agent takes at most ${MAX_LOCATION_ZONES}. Use a name in a zone already in use there (or under the location's domain).`
    }
  return null
}
