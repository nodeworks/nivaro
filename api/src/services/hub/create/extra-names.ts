// Full domains for Hub apps: an environment's main name may be a bare domain (`nivaro.dev`) or a
// name in another hosted zone, and it may carry up to four extra names (`www.nivaro.dev`) that
// answer 301 to the main name over https, path and query kept (Hub agent 0.2.7 renders the
// redirect router). Pure helpers shared by the planner, the stack checks, the environment routes
// and the runner. No I/O.
//
// The name rules on an AWS deploy location (rulings 1 and 4, 2026-11-29):
//   - any name under the location's domain, the bare domain included;
//   - any name in another PUBLIC Route 53 hosted zone the Hub manages on the same AWS connection,
//     that zone's apex included;
//   - behind the load balancer, a name sits at most one label under the domain its certificate
//     covers (the location's own domain, else the zone's name: `*.<domain>` + `<domain>`).
// Anything else is HOSTNAME_NOT_ALLOWED, with the zones that would work named.

import { DNS_LABEL } from './dns.js'

/** At most this many extra names per environment (ruling 2). */
export const MAX_EXTRA_HOSTNAMES = 4

/** The first Hub agent that renders redirect names and takes the Hub's zones. */
export const EXTRA_NAMES_AGENT_MIN_VERSION = '0.2.7'

/** A managed public Route 53 zone on the location's connection. */
export interface NameZone {
  resourceId: number
  /** Lower case, no trailing dot. */
  name: string
}

/** A host name as typed, normalised (lower case, no trailing dot), or null when it is not one. */
export function hostNameOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const h = raw.trim().toLowerCase().replace(/\.$/, '')
  if (!h || h.length > 253) return null
  const labels = h.split('.')
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1])) return null
  return labels.every((l) => DNS_LABEL.test(l)) ? h : null
}

export type ExtraNamesResult = { ok: true; names: string[] } | { ok: false; message: string }

/**
 * An environment's extra names as sent: absent / null = none; else a list of at most four host
 * names, normalised, each once, none equal to `main` (the main name).
 */
export function extraNamesOf(raw: unknown, main?: string | null): ExtraNamesResult {
  if (raw === undefined || raw === null) return { ok: true, names: [] }
  if (!Array.isArray(raw)) return { ok: false, message: 'Extra names are a list of host names.' }
  const names: string[] = []
  for (const x of raw) {
    if (typeof x === 'string' && !x.trim()) continue
    const h = hostNameOf(x)
    if (!h)
      return {
        ok: false,
        message: `"${String(x).slice(0, 80)}" is not a host name like www.example.com.`
      }
    if (main && h === main.toLowerCase())
      return {
        ok: false,
        message: `${h} is the main name: list only the names that redirect to it.`
      }
    if (!names.includes(h)) names.push(h)
  }
  if (names.length > MAX_EXTRA_HOSTNAMES)
    return {
      ok: false,
      message: `An environment has at most ${MAX_EXTRA_HOSTNAMES} extra names.`
    }
  return { ok: true, names }
}

/** `name` equals `domain` or sits under it. */
export function inDomain(name: string, domain: string): boolean {
  return name === domain || name.endsWith(`.${domain}`)
}

/** The longest zone the name is in (its apex or under it), or null. */
export function zoneOf<Z extends { name: string }>(name: string, zones: readonly Z[]): Z | null {
  let best: Z | null = null
  for (const z of zones)
    if (inDomain(name, z.name) && (!best || z.name.length > best.name.length)) best = z
  return best
}

/** How many labels `name` has in front of `domain` (0 = the domain itself). */
export function labelsUnder(name: string, domain: string): number {
  if (name === domain) return 0
  return name.slice(0, -(domain.length + 1)).split('.').length
}

/** What an AWS deploy location says about names (location-rules.ts LocationRules, in part). */
export interface LocationNaming {
  tlsMode: 'letsencrypt' | 'load_balancer'
  /** The location's own domain (app names default under it). */
  domain: string | null
  /** Managed public Route 53 zones on the location's connection (its own zone included). */
  zones?: readonly NameZone[]
}

export type LocationNameVerdict =
  | {
      ok: true
      /** The zone the record goes in (null = the location's own zone, by its config). */
      zone: NameZone | null
      /** The domain the load balancer's certificate for this name covers (`*.d` + `d`). */
      certDomain: string
    }
  | { ok: false; code: 'HOSTNAME_NOT_ALLOWED' | 'NAME_OUTSIDE_LOCATION_CERT'; message: string }

/** Rulings 1 and 4: may an environment on this location use `name`, and where does it live. */
export function locationNameVerdict(name: string, loc: LocationNaming): LocationNameVerdict {
  const zones = loc.zones ?? []
  const domain = loc.domain
  const zone = zoneOf(name, zones)
  let certDomain: string | null = null
  if (domain && inDomain(name, domain)) certDomain = domain
  else if (zone) certDomain = zone.name
  if (!certDomain) {
    const offered = [...new Set([...(domain ? [domain] : []), ...zones.map((z) => z.name)])]
    return {
      ok: false,
      code: 'HOSTNAME_NOT_ALLOWED',
      message: offered.length
        ? `${name} is not in a zone this deploy location can use: pick a name under ${offered.join(', ')} (a public Route 53 hosted zone the Hub manages on the same AWS connection).`
        : `${name} is not in a zone this deploy location can use: adopt its public Route 53 hosted zone on the location's AWS connection first.`
    }
  }
  if (loc.tlsMode === 'load_balancer' && labelsUnder(name, certDomain) > 1)
    return {
      ok: false,
      code: 'NAME_OUTSIDE_LOCATION_CERT',
      message: `${name} is more than one label under ${certDomain}: the load balancer's certificate (*.${certDomain} and ${certDomain}) does not cover it.`
    }
  return { ok: true, zone, certDomain }
}

/**
 * The zones the agent must be told (PUT /v1/self/zones) so it routes `names`: for each name not
 * under one of its host suffixes, the domain or zone the name is in. Sorted, each once.
 */
export function zonesNeeded(
  names: readonly string[],
  hostSuffixes: readonly string[],
  allowed: readonly string[]
): string[] {
  const out = new Set<string>()
  for (const n of names) {
    const under = hostSuffixes.some((s) => {
      const suffix = s.startsWith('.') ? s.toLowerCase() : `.${s.toLowerCase()}`
      return suffix.length > 1 && n.length > suffix.length && n.endsWith(suffix)
    })
    if (under) continue
    const z = zoneOf(
      n,
      allowed.map((name) => ({ name }))
    )
    if (z) out.add(z.name)
  }
  return [...out].sort()
}

/** The agent takes at most this many zones (packages/hub-agent zones.ts MAX_HUB_ZONES). */
export const MAX_LOCATION_ZONES = 20

/**
 * The zones the agent must hold so it routes `names` on a location: the location's domain when a
 * name IS the bare domain (names under it are the agent's own host suffix), else the managed zone
 * a name sits in. `unknown` = names in no zone the location can use.
 */
export function zonesForNames(
  names: readonly string[],
  loc: Pick<LocationNaming, 'domain' | 'zones'>
): { zones: string[]; unknown: string[] } {
  const zones = new Set<string>()
  const unknown: string[] = []
  for (const raw of names) {
    const n = raw.trim().toLowerCase()
    if (!n) continue
    if (loc.domain && n === loc.domain) zones.add(loc.domain)
    else if (loc.domain && n.endsWith(`.${loc.domain}`)) continue
    else {
      const z = zoneOf(n, loc.zones ?? [])
      if (z) zones.add(z.name)
      else if (!unknown.includes(n)) unknown.push(n)
    }
  }
  return { zones: [...zones].sort(), unknown }
}

export interface LocationZoneCount {
  /** The zones the known names use: other environments' and `mine`, sorted. */
  zones: string[]
  /** `mine` names in no zone the location can use. */
  unknownMine: string[]
  /** Other environments' names in no zone the location can use (left out of `zones`). */
  unknownOthers: string[]
}

/**
 * THE zone count of a location, the same at plan time (Create app, environment edits) and at
 * deploy time: every name of every environment on the driver (base host, hostnames, extra names)
 * except `excludeEnvId`'s (an edit counts its new names in place of its old ones), plus `mine`,
 * mapped to the zone each needs (zonesForNames). Unknown names count in no zone either way.
 */
export function locationZoneCount(
  loc: Pick<LocationNaming, 'domain' | 'zones'>,
  driverNames: ReadonlyArray<{ envId: number; names: readonly string[] }>,
  mine: readonly string[],
  excludeEnvId: number | null = null
): LocationZoneCount {
  const others = zonesForNames(
    driverNames.filter((e) => e.envId !== excludeEnvId).flatMap((e) => e.names),
    loc
  )
  const own = zonesForNames(mine, loc)
  return {
    zones: [...new Set([...others.zones, ...own.zones])].sort(),
    unknownMine: own.unknown,
    unknownOthers: others.unknown.filter((n) => !own.unknown.includes(n))
  }
}

/**
 * The names the agent cannot route with what it holds now: neither under one of its host
 * suffixes nor equal to or under one of the zones it was told.
 */
export function namesNotHeld(
  names: readonly string[],
  hostSuffixes: readonly string[],
  held: readonly string[]
): string[] {
  return names.filter((raw) => {
    const n = raw.trim().toLowerCase()
    const underSuffix = hostSuffixes.some((s) => {
      const suffix = s.startsWith('.') ? s.toLowerCase() : `.${s.toLowerCase()}`
      return suffix.length > 1 && n.length > suffix.length && n.endsWith(suffix)
    })
    return !underSuffix && !held.some((z) => inDomain(n, z.toLowerCase()))
  })
}
