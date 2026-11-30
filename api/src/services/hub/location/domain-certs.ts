// Full domains (2026-11-29): a deploy location in load balancer mode keeps one ACM certificate per
// other domain and its listener certificate on the HTTPS listener (create/location-certs.ts),
// recorded on the build as `domain_cert:<domain>` / `listener_cert:<domain>`. Neither is deleted
// while an environment on the location uses a name in that domain: the change engine asks here
// (engine/gates.ts hubRecordBlockers) and refuses SHARED_IN_USE. A removal of the location itself
// is not stopped here: it is refused while anything is placed on the location (LOCATION_IN_USE).
import { db } from '../../../db/index.js'
import { LOCATION_BUILDS, readLocationBuild } from './store.js'

const ROLE = /^(?:domain_cert|listener_cert):(.+)$/

const nameList = (raw: unknown): string[] => {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const hostOf = (url: unknown): string | null => {
  try {
    return new URL(String(url)).hostname.toLowerCase() || null
  } catch {
    return null
  }
}

/** Every name the environments placed on a driver use (base host, hostnames, extra names). */
async function namesOnDriver(driverId: number): Promise<string[]> {
  const rows = (await db('nivaro_hub_placements as p')
    .join('nivaro_hub_environments as e', 'e.placement_id', 'p.id')
    .where('p.driver_id', driverId)
    .select('e.*')) as Array<Record<string, unknown>>
  const out = new Set<string>()
  for (const r of rows) {
    const base = hostOf(r.base_url)
    if (base) out.add(base)
    for (const h of [...nameList(r.hostnames), ...nameList(r.extra_hostnames)])
      out.add(h.trim().toLowerCase())
  }
  return [...out]
}

/**
 * Why deleting these resources would take a certificate from names still in use, one line per
 * domain (empty = nothing in use). Fails closed: a read that fails is one refusal.
 */
export async function locationCertsInUse(resourceIds: number[]): Promise<string[]> {
  const ids = new Set(resourceIds.filter((x) => Number.isInteger(x)))
  if (!ids.size) return []
  try {
    if (!(await db.schema.hasTable(LOCATION_BUILDS))) return []
    const rows = (await db(LOCATION_BUILDS)
      .where({ kind: 'build' })
      .whereNot({ status: 'removing' })
      .select('id')) as Array<{ id: number }>
    const out: string[] = []
    for (const r of rows) {
      const build = await readLocationBuild(Number(r.id))
      if (!build || build.driver_id == null) continue
      const domains = new Set<string>()
      for (const [role, id] of Object.entries(build.made.resources)) {
        const m = ROLE.exec(role)
        if (m && ids.has(Number(id))) domains.add(m[1])
      }
      if (!domains.size) continue
      const names = await namesOnDriver(build.driver_id)
      for (const d of domains) {
        const using = names.filter((n) => n === d || n.endsWith(`.${d}`))
        if (using.length)
          out.push(
            `The certificate for ${d} on deploy location ${build.key}'s load balancer still serves ${using.slice(0, 5).join(', ')}${using.length > 5 ? ' and others' : ''}: move those names first.`
          )
      }
    }
    return out
  } catch {
    return [
      'The Hub could not read whether a deploy location still uses this certificate; try again.'
    ]
  }
}
