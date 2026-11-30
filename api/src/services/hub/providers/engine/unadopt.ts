import { db } from '../../../../db/index.js'
import { LOCATION_BUILDS } from '../../location/store.js'
import { findType } from '../registry.js'
import { type HubResourceRow, listResources, updateResource } from '../store.js'
import { BINDINGS, forgetOutputs, OUTPUTS } from './bindings.js'
import type { ChangeBlocker } from './contract.js'
import { engineDeps } from './deps.js'

/**
 * Unadopt: the Hub stops managing a resource it ADOPTED. The Hub forgets its row and changes
 * nothing at the provider — the resource stays there exactly as it is; the Hub no longer watches,
 * cost-tracks or changes it. It goes through the change engine like adopt (plan → gates → start,
 * one `noop` op with `action: 'unadopt'`, audit `hub-resource-unadopt`), and it never calls the
 * provider, not even to read.
 *
 * Refused (each a RESOURCE_CHANGE_CODES code; the plan shows the last three as blockers, the run
 * judges them again before it forgets anything):
 *  - NOT_ADOPTED       the Hub made it (`adopted` false): that is a delete, never an unadopt — the
 *                      Hub must not orphan a part it made (it may bill);
 *  - HAS_DEPENDENTS    another live managed resource points at it (its refs), named;
 *  - IN_USE            an app or environment uses it: an output binding, a database server record,
 *                      a deploy component, a notify route, or a Docker driver / create target that
 *                      makes its DNS names in it (`dns_zone_resource_id`), named;
 *  - LOCATION_USES_IT  an AWS deploy location's build (not removed) lists it as a part it made or
 *                      adopted (`made.resources`, `made.adopted`, `made.pending`), named.
 * Every read fails closed: a table it cannot read blocks with IN_USE ("could not tell").
 */

/** domains.ts DOMAIN_CHECKS (not imported: domains.ts imports the engine). */
const DOMAIN_CHECKS = 'nivaro_hub_domain_checks'

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

function json(raw: unknown): unknown {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

const labelOf = (type: string) => findType(type)?.type.label ?? type
const nameOf = (r: Pick<HubResourceRow, 'id' | 'name' | 'external_id'>) =>
  r.name || r.external_id || `resource ${r.id}`

/** A short list of names for a sentence: "a, b and c", at most `max` then "and N more". */
function names(list: string[], max = 5): string {
  const shown = list.slice(0, max)
  const more = list.length - shown.length
  if (more > 0) return `${shown.join(', ')} and ${more} more`
  if (shown.length <= 1) return shown.join('')
  return `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`
}

async function tableHas(table: string, column?: string): Promise<boolean> {
  if (!(await db.schema.hasTable(table))) return false
  return column ? db.schema.hasColumn(table, column) : true
}

/** Live managed resources (outside `except`) whose refs point at `row`. */
async function dependentsOf(row: HubResourceRow, except: ReadonlySet<number>): Promise<string[]> {
  const peers = await listResources({ connectionId: row.connection_id })
  return peers
    .filter((p) => p.id !== row.id && !except.has(p.id))
    .filter((p) => p.refs.some((r) => r.resourceId === row.id))
    .map((p) => `${nameOf(p)} (${labelOf(p.type)})`)
}

/** The app / environment / Hub records that use `row`, as plain words. */
async function usersOf(row: HubResourceRow): Promise<string[]> {
  const out: string[] = []
  const id = row.id
  if (await tableHas(BINDINGS)) {
    const binds = (await db(BINDINGS)
      .where({ resource_id: id })
      .select('environment_id', 'target_key')) as Array<{
      environment_id: number
      target_key: string
    }>
    if (binds.length) {
      const envIds = [...new Set(binds.map((b) => Number(b.environment_id)))]
      const envs = (await db('nivaro_hub_environments')
        .whereIn('id', envIds)
        .select('id', 'key')) as Array<{ id: number; key: string }>
      const keyOf = new Map(envs.map((e) => [Number(e.id), String(e.key)]))
      for (const b of binds)
        out.push(
          `the binding ${b.target_key} on ${keyOf.get(Number(b.environment_id)) ?? `environment ${b.environment_id}`}`
        )
    }
  }
  if (await tableHas('nivaro_hub_db_servers', 'resource_id')) {
    const servers = (await db('nivaro_hub_db_servers')
      .where({ resource_id: id })
      .select('name')) as Array<{ name: string }>
    for (const s of servers) out.push(`the database server ${s.name}`)
  }
  if (await tableHas('nivaro_hub_components', 'resource_id')) {
    const comps = (await db('nivaro_hub_components')
      .where({ resource_id: id })
      .select('name')) as Array<{ name: string }>
    for (const c of comps) out.push(`the deploy component ${c.name}`)
  }
  if (await tableHas('nivaro_hub_notify_routes')) {
    const routes = (await db('nivaro_hub_notify_routes')
      .where({ resource_id: id })
      .select('id', 'name')) as Array<{ id: number; name: string | null }>
    for (const r of routes) out.push(`the notify route ${r.name || `#${r.id}`}`)
  }
  // A Docker driver or a create target whose DNS names go into this zone.
  for (const [table, what] of [
    ['nivaro_hub_drivers', 'deploy location'],
    ['nivaro_hub_targets', 'new-app target']
  ] as const) {
    if (!(await tableHas(table))) continue
    const rows = (await db(table).select('name', 'config')) as Array<{
      name: string
      config: unknown
    }>
    for (const r of rows) {
      const c = json(r.config)
      if (isRecord(c) && Number(c.dns_zone_resource_id) === id)
        out.push(`the ${what} ${r.name} (its DNS names)`)
    }
  }
  return out
}

/** Deploy-location builds that are not removed and list `row` as theirs: their keys. */
async function locationsOf(row: HubResourceRow): Promise<string[]> {
  if (!(await tableHas(LOCATION_BUILDS))) return []
  const builds = (await db(LOCATION_BUILDS)
    .where({ kind: 'build' })
    .whereNot({ status: 'removed' })
    .select('key', 'made')) as Array<{ key: string; made: unknown }>
  const out: string[] = []
  for (const b of builds) {
    const made = json(b.made)
    if (!isRecord(made)) continue
    const ids = [
      ...(Array.isArray(made.adopted) ? made.adopted : []),
      ...(isRecord(made.resources) ? Object.values(made.resources) : []),
      ...(isRecord(made.pending) ? Object.values(made.pending) : [])
    ].map(Number)
    if (ids.includes(row.id)) out.push(String(b.key))
  }
  return out
}

/**
 * Why `row` cannot be unadopted now (empty = it can). `except`: other rows the same change
 * unadopts (they stop pointing at it together). NOT_ADOPTED is the caller's (a refusal, not a
 * blocker). Fails closed.
 */
export async function unadoptBlockers(
  row: HubResourceRow,
  except: ReadonlySet<number> = new Set()
): Promise<ChangeBlocker[]> {
  const what = `${labelOf(row.type)} ${nameOf(row)}`
  const out: ChangeBlocker[] = []
  const guard = async (code: string, read: () => Promise<string | null>) => {
    try {
      const message = await read()
      if (message) out.push({ code, message })
    } catch {
      out.push({
        code: 'IN_USE',
        message: `The Hub could not tell whether something still uses ${what}; try again.`
      })
    }
  }
  await guard('HAS_DEPENDENTS', async () => {
    const deps = await dependentsOf(row, except)
    return deps.length
      ? `${what} is still used by ${names(deps)}. Stop managing or delete ${deps.length === 1 ? 'it' : 'them'} first.`
      : null
  })
  await guard('IN_USE', async () => {
    const users = await usersOf(row)
    return users.length
      ? `${what} is in use by ${names(users)}. Remove ${users.length === 1 ? 'that' : 'those'} first.`
      : null
  })
  await guard('LOCATION_USES_IT', async () => {
    const locs = await locationsOf(row)
    return locs.length
      ? `${what} is part of the deploy location ${names(locs)}. Remove the location first; its removal leaves adopted parts at the provider.`
      : null
  })
  return out
}

/** The plan's reason: plain words that nothing changes at the provider. */
export function unadoptReason(label: string, name: string): string {
  return `Stop managing ${label} ${name}. Nothing changes at the provider: it stays there as it is. The Hub forgets it and will no longer watch, cost-track or change it.`
}

/**
 * Forgets an adopted row: its bindings and sealed outputs, its domain watch, its drift flag, then
 * the row itself (soft delete). No provider call. Safe to run again.
 */
export async function forgetAdopted(resourceId: number): Promise<void> {
  if (await tableHas(BINDINGS)) await db(BINDINGS).where({ resource_id: resourceId }).del()
  if (await tableHas(OUTPUTS)) await forgetOutputs(resourceId)
  if (await tableHas(DOMAIN_CHECKS))
    await db(DOMAIN_CHECKS).where({ resource_id: resourceId }).del()
  await updateResource(resourceId, {
    deleted_at: new Date(engineDeps().now()),
    drift: false
  })
}
