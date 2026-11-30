// Full domains, after creation: the names an environment edit (POST /apps/:id/environments,
// PATCH /environments/:envId) gives an environment are judged the way Create app judges them:
//   - an extra name is none of the environment's own names (BAD_EXTRA_NAMES), and no other Hub
//     environment's nor the Hub's own (HOSTNAME_TAKEN);
//   - on an AWS deploy location, every name sits under its domain or in a managed public zone of
//     its connection (HOSTNAME_NOT_ALLOWED), at most one label under its certificate's domain
//     behind a load balancer (NAME_OUTSIDE_LOCATION_CERT), and a name in a domain whose
//     certificate the load balancer does not hold yet is refused (DOMAIN_NEEDS_CERT): only Create
//     app makes that certificate, never an edit.
// DNS records for a name added here stay the person's job (the edit form says so).

import { hubOwnHostnames } from './app-config.js'
import { locationNameVerdict } from './extra-names.js'
import type { LocationRules } from './location-rules.js'

export interface EnvNamesInput {
  /** The environment being edited; null for a new one. */
  envId: number | null
  /** The placement the environment has after the edit. */
  placementId: number | null
  baseUrl: string
  hostnames: string[]
  extras: string[]
  /** The edit changes base_url or extra_hostnames (only then are the names judged). */
  namesChanged: boolean
}

export interface EnvNamesRefusal {
  status: number
  code: string
  message: string
}

export interface EnvNamesDeps {
  /** The AWS deploy location behind a placement (null = none). */
  locationOf?: (placementId: number) => Promise<LocationRules | null>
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

async function defaultLocationOf(placementId: number): Promise<LocationRules | null> {
  const { getDriver, getPlacement } = await import('../drivers.js')
  const placement = await getPlacement(placementId)
  if (!placement || placement.kind === 'shared' || placement.driver_id == null) return null
  const driver = await getDriver(placement.driver_id)
  if (driver?.kind !== 'docker') return null
  const { locationRulesFor } = await import('./location-rules.js')
  return locationRulesFor(driver)
}

async function defaultOtherNames(envId: number): Promise<Set<string>> {
  const { otherEnvironmentNames } = await import('../docker/stack-settings.js')
  return otherEnvironmentNames(envId)
}

const defaultHubOwn = () =>
  hubOwnHostnames([process.env.HUB_URL, process.env.ADMIN_URL, process.env.PUBLIC_URL])

/** The first refusal of the edit's names, or null. */
export async function environmentNamesRefusal(
  c: EnvNamesInput,
  deps: EnvNamesDeps = {}
): Promise<EnvNamesRefusal | null> {
  if (!c.namesChanged) return null
  const base = hostOf(c.baseUrl)
  const own = [...new Set([...(base ? [base] : []), ...c.hostnames.map((h) => h.toLowerCase())])]
  const mine = c.extras.find((x) => own.includes(x))
  if (mine)
    return {
      status: 400,
      code: 'BAD_EXTRA_NAMES',
      message: `${mine} is already one of this environment's own names: list only names that redirect to it.`
    }
  if (c.extras.length) {
    const taken = new Set([
      ...(await (deps.otherNames ?? defaultOtherNames)(c.envId ?? 0)),
      ...(deps.hubOwn ?? defaultHubOwn)().map((h) => h.toLowerCase())
    ])
    const x = c.extras.find((n) => taken.has(n))
    if (x)
      return {
        status: 409,
        code: 'HOSTNAME_TAKEN',
        message: `${x} is already used by another environment or by the Hub itself.`
      }
  }
  if (c.placementId == null) return null
  const loc = await (deps.locationOf ?? defaultLocationOf)(c.placementId)
  if (!loc?.domain) return null
  const have = new Set(loc.certDomains ?? [loc.domain])
  for (const n of [...(base ? [base] : []), ...c.extras]) {
    const v = locationNameVerdict(n, loc)
    if (!v.ok) return { status: 400, code: v.code, message: v.message }
    if (loc.tlsMode === 'load_balancer' && v.certDomain !== loc.domain && !have.has(v.certDomain))
      return {
        status: 409,
        code: 'DOMAIN_NEEDS_CERT',
        message: `${n} is in ${v.certDomain}, which has no certificate on the location's load balancer yet. Add the first name in this domain through Create app, which makes its certificate.`
      }
  }
  return null
}
