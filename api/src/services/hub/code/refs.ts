import { db } from '../../../db/index.js'
import type { Resolver } from './types.js'

/**
 * Natural keys for Hub as code: the names the repository uses instead of database ids, read
 * once per export / plan (LiveNames), and the Resolver an apply uses step by step (it reads the
 * live Hub again for each call, so an app made by an earlier step is found by a later one).
 *
 * People are written by email (lower case); a person with no email as `id:<uuid>`.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Rows of a table, or [] when the table is not there (a Hub before that migration). */
export async function rowsOf(
  table: string,
  build?: (q: ReturnType<typeof db>) => unknown
): Promise<Array<Record<string, unknown>>> {
  try {
    const q = db(table)
    if (build) build(q)
    return (await q.select('*')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

export interface LiveNames {
  /** app id → key */
  apps: Map<number, string>
  /** environment id → app key + environment key */
  envs: Map<number, { app: string; key: string }>
  /** person id (lower case) → email or id:<uuid> */
  people: Map<string, string>
  /** driver id → name + kind */
  drivers: Map<number, { name: string; kind: string }>
  /** connection id → name */
  connections: Map<number, string>
  /** resource id → `<type>:<name>` */
  resources: Map<number, string>
  /** shared deployment id → key */
  shared: Map<number, string>
  /** placement id → its row */
  placements: Map<number, Record<string, unknown>>
}

export function personRef(names: LiveNames, id: unknown): string | null {
  if (id == null || id === '') return null
  const s = String(id)
  return names.people.get(s.toLowerCase()) ?? `id:${s.toLowerCase()}`
}

export function resourceKey(r: Record<string, unknown>): string {
  const name = r.name == null || r.name === '' ? String(r.external_id ?? r.id) : String(r.name)
  return `${String(r.type ?? '')}:${name}`
}

export async function loadNames(): Promise<LiveNames> {
  const [apps, envs, users, drivers, connections, resources, shared, placements] =
    await Promise.all([
      rowsOf('nivaro_hub_apps'),
      rowsOf('nivaro_hub_environments'),
      (async () => {
        try {
          return (await db('nivaro_users').select('id', 'email')) as Array<Record<string, unknown>>
        } catch {
          return []
        }
      })(),
      rowsOf('nivaro_hub_drivers'),
      rowsOf('nivaro_hub_connections'),
      rowsOf('nivaro_hub_resources', (q) => q.whereNull('deleted_at')),
      rowsOf('nivaro_hub_shared_deployments'),
      rowsOf('nivaro_hub_placements')
    ])
  const appMap = new Map(apps.map((a) => [Number(a.id), String(a.key)]))
  const people = new Map<string, string>()
  for (const u of users) {
    const id = String(u.id).toLowerCase()
    const email = typeof u.email === 'string' && u.email.trim() ? u.email.trim().toLowerCase() : ''
    people.set(id, email || `id:${id}`)
  }
  return {
    apps: appMap,
    envs: new Map(
      envs
        .filter((e) => appMap.has(Number(e.app_id)))
        .map((e) => [
          Number(e.id),
          { app: appMap.get(Number(e.app_id)) as string, key: String(e.key) }
        ])
    ),
    people,
    drivers: new Map(
      drivers.map((d) => [Number(d.id), { name: String(d.name ?? ''), kind: String(d.kind ?? '') }])
    ),
    connections: new Map(connections.map((c) => [Number(c.id), String(c.name ?? '')])),
    resources: new Map(resources.map((r) => [Number(r.id), resourceKey(r)])),
    shared: new Map(shared.map((s) => [Number(s.id), String(s.key ?? '')])),
    placements: new Map(placements.map((p) => [Number(p.id), p]))
  }
}

/** Every email / id:<uuid> a repository may name: an active person, mapped to their id. */
export async function activePeople(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  try {
    const rows = (await db('nivaro_users')
      .where({ status: 'active' })
      .select('id', 'email')) as Array<{ id: string; email: string | null }>
    for (const u of rows) {
      const id = String(u.id)
      out.set(`id:${id.toLowerCase()}`, id)
      if (u.email?.trim()) out.set(u.email.trim().toLowerCase(), id)
    }
  } catch {
    /* no users table (tests) */
  }
  return out
}

/** Table and natural-key column of the kinds the resolver finds rows of. */
const ROWS: Record<string, { table: string; key: string; app?: boolean; extra?: string }> = {
  deploy_window: { table: 'nivaro_hub_deploy_windows', key: 'name', app: true },
  freeze: { table: 'nivaro_hub_freezes', key: 'name', app: true, extra: 'source' },
  checklist_item: { table: 'nivaro_hub_checklist_items', key: 'text', app: true },
  region: { table: 'nivaro_hub_regions', key: 'key' }
}

/** The live resolver an apply asks, step by step. */
export function liveResolver(): Resolver {
  return {
    async appId(key) {
      const r = (await db('nivaro_hub_apps').where({ key }).first('id')) as
        | { id: number }
        | undefined
      return r ? Number(r.id) : null
    },
    async envId(app, env) {
      const r = (await db('nivaro_hub_environments as e')
        .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
        .where('a.key', app)
        .where('e.key', env)
        .first('e.id as id')) as { id: number } | undefined
      return r ? Number(r.id) : null
    },
    async userId(ref) {
      const s = ref.trim().toLowerCase()
      if (s.startsWith('id:')) {
        const id = s.slice(3)
        if (!UUID_RE.test(id)) return null
        const r = (await db('nivaro_users').where({ id, status: 'active' }).first('id')) as
          | { id: string }
          | undefined
        return r ? String(r.id) : null
      }
      const r = (await db('nivaro_users')
        .whereRaw('LOWER(email) = ?', [s])
        .where({ status: 'active' })
        .first('id')) as { id: string } | undefined
      return r ? String(r.id) : null
    },
    async driverId(name) {
      const rows = (await db('nivaro_hub_drivers').where({ name }).select('id', 'kind')) as Array<{
        id: number
        kind: string
      }>
      return rows.length === 1 ? { id: Number(rows[0].id), kind: String(rows[0].kind) } : null
    },
    async rowId(kind, app, name) {
      const spec = Object.hasOwn(ROWS, kind) ? ROWS[kind] : undefined
      if (!spec) return null
      const q = db(spec.table).where(spec.key, name)
      if (spec.app) {
        if (app == null) q.whereNull('app_id')
        else q.where('app_id', db('nivaro_hub_apps').where({ key: app }).select('id'))
      }
      if (kind === 'checklist_item') q.whereNull('archived_at')
      if (spec.extra) q.whereNull(spec.extra)
      const rows = (await q.select('id').orderBy('id', 'asc')) as Array<{ id: number }>
      return rows.length ? Number(rows[0].id) : null
    },
    async runbookRev(key) {
      const r = (await db('nivaro_hub_runbooks').where({ key }).first('rev')) as
        | { rev: number }
        | undefined
      return r ? Number(r.rev) : null
    }
  }
}
