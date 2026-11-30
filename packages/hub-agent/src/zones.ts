/**
 * Hub zones (0.2.7): on a machine the Hub built (HUB_AGENT_SELF_UPDATE=1), the Hub may declare
 * the DNS zones it manages for this box, so an app may use the bare domain or a name in another
 * zone beside the host suffixes the box started with. PUT /v1/self/zones replaces the list; it is
 * kept in `<state dir>/hub-zones.json` (0600, written to a temp file and renamed) and read at
 * start. A hand-run agent (self-update off) never has the route and never reads the file: its
 * host suffixes stay the only names it routes.
 *
 * The list only widens which NAMES a stack may route; images, env and everything else are judged
 * as before. A file that cannot be read or parsed is the empty list (fewer names, never more).
 */
import nodeFs from 'node:fs'

export const HUB_ZONES_FILE = 'hub-zones.json'
export const MAX_HUB_ZONES = 20

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Shared hosting and public-suffix-like domains a zone may never be (nor sit under): a zone here
 * would let one token route names of other people's services or of a whole country domain.
 */
export const DENIED_ZONES: readonly string[] = Object.freeze([
  'amazonaws.com',
  'elb.amazonaws.com',
  'cloudfront.net',
  'awsglobalaccelerator.com',
  'elasticbeanstalk.com',
  'co.uk',
  'org.uk',
  'com.au',
  'co.nz',
  'co.jp',
  'com.br'
])

function isZoneName(z: string): boolean {
  if (z.length > 253) return false
  const labels = z.split('.')
  if (labels.length < 2 || !labels.every((l) => DNS_LABEL_RE.test(l))) return false
  return !DENIED_ZONES.some((d) => z === d || z.endsWith(`.${d}`))
}

/**
 * The list as given: lower-case DNS names of ≥ 2 labels, none on DENIED_ZONES (or under one), at
 * most 20, each once; else null.
 */
export function parseHubZones(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_HUB_ZONES) return null
  const out: string[] = []
  for (const z of raw) {
    if (typeof z !== 'string' || !isZoneName(z)) return null
    if (!out.includes(z)) out.push(z)
  }
  return out
}

/** The stored list; any trouble reading or parsing it = none. */
export function readHubZones(readFile: (p: string) => string, file: string): string[] {
  try {
    return parseHubZones(JSON.parse(readFile(file))) ?? []
  } catch {
    return []
  }
}

export type ZonesFs = {
  writeFile(file: string, data: string, mode: number): void
  rename(from: string, to: string): void
}

export const realZonesFs: ZonesFs = {
  writeFile: (file, data, mode) => nodeFs.writeFileSync(file, data, { mode }),
  rename: (from, to) => nodeFs.renameSync(from, to)
}

/** Replaces the stored list: a temp file renamed into place, so a crash leaves the old one. */
export function writeHubZones(file: string, zones: string[], fs: ZonesFs = realZonesFs): void {
  const tmp = `${file}.tmp`
  fs.writeFile(tmp, `${JSON.stringify(zones)}\n`, 0o600)
  fs.rename(tmp, file)
}
