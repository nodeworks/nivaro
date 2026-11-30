import { isIP } from 'node:net'
import { plainHttpAllowed } from '../../render-peer.js'
import {
  DRIVER_DNS_MODES,
  httpAllowed,
  isManagedDnsMode,
  route53ConfigProblem,
  zoneResourceIdOf
} from '../create/dns.js'
import type { DockerDriverRow, Validation } from '../drivers.js'
import { nextSecret } from '../secrets.js'

/**
 * Docker driver config (Hub phase 4): where the Hub agent listens and how stack names reach the
 * edge. The agent token is the driver's sealed `secret` column, never part of this config.
 */
export interface DockerDriverConfig {
  /** Origin of the Hub agent (https; plain http only where plainHttpAllowed() allows). */
  agent_url: string
  /**
   * automatic = a wildcard DNS name already points at the edge; manual = someone adds each name;
   * route53 (Task 11a) = the Hub makes each name's Route 53 record in a hosted zone it manages.
   */
  dns_mode: 'automatic' | 'manual' | 'route53' | 'cloudflare' | 'azure_dns'
  /** route53: the managed `aws.route53_zone` resource (nivaro_hub_resources.id) names go in. */
  dns_zone_resource_id?: number | null
  /** automatic: every hostname ends with `.<wildcard_domain>`. */
  wildcard_domain: string | null
  /** manual: what a new name must point at (a DNS name or an address). */
  edge_target: string | null
  /**
   * How people reach the edge (2026-11-25): https or http; null = https, except plain http for
   * localhost / .test names. A stored config from before this key reads as null.
   */
  edge_scheme?: 'https' | 'http' | null
  /** The edge's public port when it is not the scheme's default (an edge on :3280); null = 443 / 80. */
  edge_port?: number | null
  /** Location builds: the agent's TLS certificate fingerprint (`sha256:<64 hex>`) the Hub pins. */
  agent_fingerprint?: string | null
  /** Location builds: IPv4 CIDRs the agent port is open to (the Hub's own addresses); max 10. */
  hub_cidrs?: string[] | null
  /**
   * Location builds: set by the agent update when the agent's certificate stopped matching the
   * pin. Every agent call is refused while it is true (agent-client.ts); a person re-checks the
   * machine, then clears it (clearSuspension). The config check keeps it, so an ordinary edit of
   * the driver never lifts it.
   */
  suspended?: boolean
}

export type DockerConfigCheck =
  | { ok: true; config: DockerDriverConfig }
  | { ok: false; code: 'BAD_CONFIG'; message: string }

const CONFIG_KEYS = [
  'agent_url',
  'dns_mode',
  'wildcard_domain',
  'edge_target',
  'edge_scheme',
  'edge_port',
  'dns_zone_resource_id',
  'agent_fingerprint',
  'hub_cidrs',
  'suspended'
] as const

const FINGERPRINT = /^sha256:[0-9a-f]{64}$/
const MAX_HUB_CIDRS = 10

/** `a.b.c.d/n` with every octet 0-255 and n 0-32. */
function isIpv4Cidr(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v)
  if (!m) return false
  return m.slice(1, 5).every((o) => Number(o) <= 255) && Number(m[5]) <= 32
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** A lower-case DNS name of at least two labels (`apps.example.com`). */
export function isDnsName(v: string): boolean {
  if (v.length > 253) return false
  const labels = v.split('.')
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) && !/^\d+$/.test(labels.at(-1)!)
}

/**
 * The agent URL checked: an origin with no credentials, no path beyond `/`, no query or
 * fragment; https unless the host is one plainHttpAllowed() lets through (same rule as
 * RENDER_URL). Answers the origin (no trailing slash) or null.
 */
export function agentOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) return null
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return null
  }
  if (u.username || u.password) return null
  if (u.pathname !== '/' || u.search || u.hash) return null
  if (u.protocol === 'https:') return u.origin
  if (u.protocol === 'http:' && plainHttpAllowed(u.hostname)) return u.origin
  return null
}

const bad = (message: string): DockerConfigCheck => ({ ok: false, code: 'BAD_CONFIG', message })

/** null for an absent / null / blank value, the trimmed lower-case text otherwise. */
function optionalText(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') return undefined
  const t = v.trim().toLowerCase()
  return t ? t : null
}

/** The incoming config over the stored one (PATCH), every field checked. */
export function checkDockerConfig(
  incoming: Record<string, unknown>,
  stored?: DockerDriverConfig
): DockerConfigCheck {
  for (const k of Object.keys(incoming)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(k)) return bad(`Unknown config key: ${k}.`)
  }
  const pick = (k: (typeof CONFIG_KEYS)[number]): unknown =>
    incoming[k] !== undefined ? incoming[k] : stored?.[k]

  const rawUrl = pick('agent_url')
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return bad('Config agent_url is required.')
  const origin = agentOrigin(rawUrl)
  if (!origin) {
    return bad(
      'Config agent_url must be an https origin with no credentials or path (http only for loopback, single-label or private addresses).'
    )
  }

  const mode = pick('dns_mode') as DockerDriverConfig['dns_mode']
  if (!(DRIVER_DNS_MODES as readonly unknown[]).includes(mode)) {
    return bad('Config dns_mode must be automatic, manual, route53, cloudflare or azure_dns.')
  }

  let wildcard = optionalText(pick('wildcard_domain'))
  if (wildcard === undefined) return bad('Config wildcard_domain must be a DNS name.')
  if (wildcard?.startsWith('*.')) wildcard = wildcard.slice(2)
  if (wildcard !== null && !isDnsName(wildcard)) {
    return bad('Config wildcard_domain must be a DNS name (like apps.example.com).')
  }

  const edge = optionalText(pick('edge_target'))
  if (edge === undefined) return bad('Config edge_target must be a DNS name or an address.')
  if (edge !== null && !isDnsName(edge) && !isIP(edge.replace(/^\[|]$/g, ''))) {
    return bad('Config edge_target must be a DNS name or an address.')
  }

  const schemeRaw = pick('edge_scheme')
  let edgeScheme: 'https' | 'http' | null = null
  if (schemeRaw !== undefined && schemeRaw !== null && schemeRaw !== '') {
    if (schemeRaw !== 'https' && schemeRaw !== 'http')
      return bad('Config edge_scheme must be https or http.')
    edgeScheme = schemeRaw
  }
  if (edgeScheme === 'http' && wildcard && !httpAllowed(wildcard)) {
    return bad('Plain http is only allowed for localhost and .test names.')
  }

  const portRaw = pick('edge_port')
  let edgePort: number | null = null
  if (portRaw !== undefined && portRaw !== null && portRaw !== '') {
    if (typeof portRaw !== 'number' || !Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535)
      return bad('Config edge_port must be a whole number from 1 to 65535.')
    edgePort = portRaw
  }

  const fpRaw = pick('agent_fingerprint')
  let fingerprint: string | null = null
  if (fpRaw !== undefined && fpRaw !== null && fpRaw !== '') {
    if (typeof fpRaw !== 'string' || !FINGERPRINT.test(fpRaw.trim().toLowerCase()))
      return bad('Config agent_fingerprint must be sha256: followed by 64 hex characters.')
    fingerprint = fpRaw.trim().toLowerCase()
  }

  const cidrRaw = pick('hub_cidrs')
  let hubCidrs: string[] | null = null
  if (cidrRaw !== undefined && cidrRaw !== null) {
    if (!Array.isArray(cidrRaw) || cidrRaw.length > MAX_HUB_CIDRS)
      return bad(`Config hub_cidrs must be a list of at most ${MAX_HUB_CIDRS} IPv4 CIDRs.`)
    if (!cidrRaw.every(isIpv4Cidr))
      return bad('Config hub_cidrs must be IPv4 CIDRs (like 203.0.113.7/32).')
    hubCidrs = cidrRaw.length ? (cidrRaw as string[]) : null
  }

  // `suspended` is the Hub's own: it comes only from the stored config. An edit may echo the
  // stored value but never set or clear it (clearing is clearSuspension's, which audits it).
  const suspendedIn = incoming.suspended
  if (suspendedIn !== undefined && suspendedIn !== null && typeof suspendedIn !== 'boolean')
    return bad('Config suspended must be true or false.')
  const suspended = stored?.suspended === true
  if (suspendedIn !== undefined && suspendedIn !== null && suspendedIn !== suspended)
    return bad(
      suspended
        ? 'This location is suspended. Use Lift suspension to clear it.'
        : 'Config suspended is set by the Hub, not by an edit.'
    )

  if (mode === 'automatic' && !wildcard) {
    return bad('Automatic DNS needs wildcard_domain (the domain every stack name ends with).')
  }
  const zoneId = zoneResourceIdOf(pick('dns_zone_resource_id'))
  if (zoneId === undefined)
    return bad('Config dns_zone_resource_id must name a managed Route 53 hosted zone.')
  const r53 = route53ConfigProblem({
    dns_mode: mode,
    dns_zone_resource_id: zoneId,
    wildcard_domain: wildcard,
    edge
  })
  if (r53) return bad(r53)
  if (mode === 'manual' && !edge) {
    return bad('Manual DNS needs edge_target (what each new name must point at).')
  }
  return {
    ok: true,
    config: {
      agent_url: origin,
      dns_mode: mode,
      wildcard_domain: wildcard,
      edge_target: edge,
      edge_scheme: edgeScheme,
      edge_port: edgePort,
      ...(fingerprint ? { agent_fingerprint: fingerprint } : {}),
      ...(hubCidrs ? { hub_cidrs: hubCidrs } : {}),
      ...(suspended ? { suspended: true } : {}),
      ...(isManagedDnsMode(mode) ? { dns_zone_resource_id: zoneId } : {})
    }
  }
}

/** What a docker driver save stores (the secret is sealed). */
export type DockerDriverFields = {
  kind: 'docker'
  name: string
  config: DockerDriverConfig
  secret: string | null
}

/**
 * A docker driver create (no `existing`) or PATCH over a stored docker driver. The token
 * follows the GitLab rule: the mask keeps it, empty clears it, text seals it — and a kept token
 * is refused (SECRET_REQUIRED) when the agent's origin changes.
 */
export function validateDockerDriverInput(
  body: Record<string, unknown>,
  existing?: DockerDriverRow
): Validation<DockerDriverFields> {
  const name = body.name !== undefined ? body.name : existing?.name
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, code: 'BAD_NAME', message: 'A driver needs a name.' }
  }
  const incoming = body.config ?? {}
  if (typeof incoming !== 'object' || incoming === null || Array.isArray(incoming)) {
    return { ok: false, code: 'BAD_CONFIG', message: 'Driver config must be an object.' }
  }
  const checked = checkDockerConfig(incoming as Record<string, unknown>, existing?.config)
  if (!checked.ok) return checked

  if (body.secret !== undefined && body.secret !== null && typeof body.secret !== 'string') {
    return { ok: false, code: 'BAD_SECRET', message: 'The token must be text.' }
  }
  const stored = existing?.secret ?? null
  const secret = body.secret === undefined && existing ? stored : nextSecret(body.secret, stored)
  if (
    existing &&
    stored &&
    secret === stored &&
    checked.config.agent_url !== agentOrigin(existing.config.agent_url)
  ) {
    return {
      ok: false,
      code: 'SECRET_REQUIRED',
      message: 'Enter the agent token again when the agent address changes'
    }
  }
  return { ok: true, row: { kind: 'docker', name: name.trim(), config: checked.config, secret } }
}
