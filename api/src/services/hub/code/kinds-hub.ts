import {
  type CodeRef,
  iso,
  jsonOf,
  type KindDef,
  need,
  scrub,
  secretState,
  strList,
  truthy
} from './kind.js'
import { rowsOf } from './refs.js'
import type { CodeObject, FieldSpec, Resolver } from './types.js'

/**
 * The Hub-wide kinds of Hub as code: regions and runbooks (applied through their routes), and
 * the read-only mirrors — drivers, provider connections, resources, status pages and notify
 * routes. A read-only kind is written to `read-only/*.yaml` so a review sees it and drift
 * covers it, but the repository never changes it (making one needs a credential a person must
 * supply or see, or a provider change through the change engine).
 */

// ─── Regions ────────────────────────────────────────────────────────────────────────────

export const regionKind: KindDef = {
  key: 'region',
  label: 'Region',
  section: 'regions',
  scope: 'hub',
  file: 'regions.yaml',
  shape: 'map',
  mode: 'apply',
  safe: true,
  deletable: true,
  order: 5,
  // A region's cost factor multiplies every chargeback and live cost figure of its hosts: any
  // money change waits for a person. Name, note and position may auto-apply.
  loosens(op) {
    if (op.action === 'create' && op.after?.cost_percent !== 100)
      return 'A new region with a cost factor other than 100 changes cost figures.'
    if (op.action === 'update' && op.changes.some((c) => c.field === 'cost_percent'))
      return 'The cost factor changes chargeback and cost figures.'
    return null
  },
  fields: {
    name: { type: 'string' },
    note: { type: 'string', nullable: true },
    cost_percent: { type: 'number', default: 100 },
    position: { type: 'number', default: 0 }
  },
  async live() {
    return (await rowsOf('nivaro_hub_regions')).map((r) => ({
      kind: 'region',
      app: null,
      name: String(r.key),
      data: {
        name: String(r.name ?? ''),
        note: r.note == null || r.note === '' ? null : String(r.note),
        cost_percent: Number(r.cost_percent ?? 100),
        position: Number(r.position ?? 0)
      }
    }))
  },
  create: (o) => [
    async () => ({
      method: 'POST',
      path: '/regions',
      body: { key: o.name, ...o.data },
      what: `Add region ${o.name}`
    })
  ],
  update: (o) => [
    async (r) => ({
      method: 'PATCH',
      path: `/regions/${need(await r.rowId('region', null, o.name), `The region ${o.name}`)}`,
      body: { ...o.data },
      what: `Change region ${o.name}`
    })
  ],
  remove: (o) => [
    async (r) => ({
      method: 'DELETE',
      path: `/regions/${need(await r.rowId('region', null, o.name), `The region ${o.name}`)}`,
      what: `Remove region ${o.name}`
    })
  ]
}

// ─── Runbooks (built-ins live in code and are never exported) ───────────────────────────

const RUNBOOK_FIELDS: Record<string, FieldSpec> = {
  name: { type: 'string' },
  description: { type: 'string', nullable: true, long: true },
  app: { type: 'string', nullable: true },
  environment: { type: 'string', nullable: true },
  params: { type: 'list', default: [], long: true },
  steps: { type: 'list', default: [], long: true },
  audience: { type: 'list', default: ['admins'] },
  approval: { type: 'boolean', default: false },
  cooldown_minutes: { type: 'number', default: 5 },
  max_per_hour: { type: 'number', default: 6 },
  enabled: { type: 'boolean', default: true }
}

async function runbookBody(o: CodeObject, r: Resolver): Promise<Record<string, unknown>> {
  const { app, environment, ...rest } = o.data
  const appId = typeof app === 'string' ? need(await r.appId(app), `The app ${app}`) : null
  const envId =
    typeof app === 'string' && typeof environment === 'string'
      ? need(await r.envId(app, environment), `The environment ${app}/${environment}`)
      : null
  return { ...rest, key: o.name, app_id: appId, environment_id: envId }
}

export const runbookKind: KindDef = {
  key: 'runbook',
  label: 'Runbook',
  section: 'runbooks',
  scope: 'hub',
  file: 'runbooks.yaml',
  shape: 'map',
  mode: 'apply',
  // Steps, audience and approval are who-may-do-what: always the typed confirm.
  safe: false,
  deletable: true,
  order: 40,
  fields: RUNBOOK_FIELDS,
  async live(names) {
    const envs = names.envs
    return (await rowsOf('nivaro_hub_runbooks')).map((r) => ({
      kind: 'runbook',
      app: null,
      name: String(r.key),
      data: {
        name: String(r.name ?? ''),
        description: r.description == null || r.description === '' ? null : String(r.description),
        app: r.app_id == null ? null : (names.apps.get(Number(r.app_id)) ?? null),
        environment:
          r.environment_id == null ? null : (envs.get(Number(r.environment_id))?.key ?? null),
        params: jsonOf<unknown[]>(r.params, []),
        steps: jsonOf<unknown[]>(r.steps, []),
        audience: jsonOf<unknown[]>(r.audience, ['admins']),
        approval: truthy(r.approval),
        cooldown_minutes: Number(r.cooldown_minutes ?? 5),
        max_per_hour: Number(r.max_per_hour ?? 6),
        enabled: r.enabled == null ? true : truthy(r.enabled)
      }
    }))
  },
  refs(o) {
    const out: CodeRef[] = []
    if (typeof o.data.app === 'string') {
      out.push({ type: 'app', value: o.data.app, field: 'app' })
      if (typeof o.data.environment === 'string')
        out.push({ type: 'env', app: o.data.app, value: o.data.environment, field: 'environment' })
    }
    return out
  },
  changeRefusal(op) {
    const a = op.after
    if (a && a.environment != null && a.app == null)
      return 'A runbook limited to an environment names its app too.'
    return null
  },
  create: (o) => [
    async (r) => ({
      method: 'POST',
      path: '/runbooks',
      body: await runbookBody(o, r),
      what: `Add runbook ${o.name}`
    })
  ],
  update: (o) => [
    async (r) => ({
      method: 'PUT',
      path: `/runbooks/${encodeURIComponent(o.name)}`,
      body: {
        ...(await runbookBody(o, r)),
        rev: need(await r.runbookRev(o.name), `The runbook ${o.name}`)
      },
      what: `Change runbook ${o.name}`
    })
  ],
  remove: (o) => [
    async () => ({
      method: 'DELETE',
      path: `/runbooks/${encodeURIComponent(o.name)}`,
      what: `Remove runbook ${o.name}`
    })
  ]
}

// ─── Read-only mirrors ──────────────────────────────────────────────────────────────────

const ANY: FieldSpec = { type: 'any', nullable: true }
const readOnly = (
  key: string,
  label: string,
  section: string,
  file: string,
  why: string,
  fields: string[],
  live: KindDef['live']
): KindDef => ({
  key,
  label,
  section,
  scope: 'hub',
  file: `read-only/${file}`,
  shape: 'map',
  mode: 'read-only',
  readOnlyWhy: why,
  safe: false,
  deletable: false,
  order: 90,
  fields: Object.fromEntries(fields.map((f) => [f, ANY])),
  live
})

export const driverKind = readOnly(
  'driver',
  'Deploy location',
  'drivers',
  'drivers.yaml',
  'Deploy locations hold a token or an agent fingerprint: add and change them in the Hub (Hosting → Deploy locations).',
  ['kind', 'config', 'token'],
  async (names) =>
    (await rowsOf('nivaro_hub_drivers')).map((d) => ({
      kind: 'driver',
      app: null,
      name: String(d.name ?? ''),
      data: {
        kind: String(d.kind ?? ''),
        config: scrub(jsonOf<Record<string, unknown>>(d.config, {}), names),
        token: secretState(d.secret)
      }
    }))
)

export const connectionKind = readOnly(
  'connection',
  'Outside account',
  'connections',
  'connections.yaml',
  'Outside accounts hold credentials: connect and change them in the Hub (People and access → Outside accounts).',
  ['provider', 'config', 'secrets'],
  async (names) =>
    (await rowsOf('nivaro_hub_connections')).map((c) => ({
      kind: 'connection',
      app: null,
      name: String(c.name ?? ''),
      data: {
        provider: String(c.provider ?? ''),
        config: scrub(jsonOf<Record<string, unknown>>(c.config, {}), names),
        // Which secret fields are set — names only, never a value.
        secrets: strList(c.secret_keys).sort()
      }
    }))
)

export const resourceKind = readOnly(
  'resource',
  'Resource',
  'resources',
  'resources.yaml',
  'Resources change through a planned resource change in the Hub (the provider change engine), never from the repository.',
  ['connection', 'scope', 'app', 'environment', 'adopted', 'external_id', 'desired'],
  async (names) =>
    (await rowsOf('nivaro_hub_resources', (q) => q.whereNull('deleted_at'))).map((r) => ({
      kind: 'resource',
      app: null,
      name: names.resources.get(Number(r.id)) ?? String(r.type),
      data: {
        connection: names.connections.get(Number(r.connection_id)) ?? null,
        scope: String(r.scope ?? 'app'),
        app: r.app_id == null ? null : (names.apps.get(Number(r.app_id)) ?? null),
        environment:
          r.environment_id == null ? null : (names.envs.get(Number(r.environment_id))?.key ?? null),
        adopted: truthy(r.adopted),
        external_id: r.external_id == null ? null : String(r.external_id),
        desired: scrub(jsonOf<Record<string, unknown>>(r.desired, {}), names)
      }
    }))
)

export const statusPageKind = readOnly(
  'status_page',
  'Status page',
  'status_pages',
  'status-pages.yaml',
  'A status page link is shown once when it is made: make and change status pages in the Hub.',
  ['audience', 'apps', 'expires_at', 'revoked', 'link'],
  async (names) =>
    (await rowsOf('nivaro_hub_status_pages')).map((p) => ({
      kind: 'status_page',
      app: null,
      name: String(p.name ?? ''),
      data: {
        audience: String(p.audience ?? ''),
        apps: jsonOf<unknown[]>(p.app_ids, [])
          .map((id) => names.apps.get(Number(id)) ?? null)
          .filter((k): k is string => !!k)
          .sort(),
        expires_at: iso(p.expires_at),
        revoked: p.revoked_at != null,
        link: secretState(p.token_hash)
      }
    }))
)

export const notifyRouteKind = readOnly(
  'notify_route',
  'Notify route',
  'notify_routes',
  'notify-routes.yaml',
  'Notify routes send through a resource: change them in the Hub (Messaging and alerts).',
  ['scope', 'app', 'events', 'resource', 'enabled'],
  async (names) =>
    (await rowsOf('nivaro_hub_notify_routes')).map((n) => {
      const app = n.app_id == null ? null : (names.apps.get(Number(n.app_id)) ?? null)
      const resource = names.resources.get(Number(n.resource_id)) ?? null
      return {
        kind: 'notify_route',
        app: null,
        name:
          n.name == null || n.name === ''
            ? `${String(n.scope ?? 'hub')}:${app ?? 'hub'}:${resource ?? 'unknown'}`
            : String(n.name),
        data: {
          scope: String(n.scope ?? 'hub'),
          app,
          events: strList(n.events).sort(),
          resource,
          enabled: n.enabled == null ? true : truthy(n.enabled)
        }
      }
    })
)
