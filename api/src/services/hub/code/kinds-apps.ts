import { DEFAULT_STEPS, rotaFromRow } from '../incident/rota.js'
import { emptyBudget, listBudgets } from '../providers/estimate.js'
import { ruleFromRow } from '../releases/auto-rollback.js'
import { freezeFromRow } from '../releases/freeze.js'
import { windowFromRow } from '../releases/windows.js'
import { suiteFromRow } from '../verify/smoke.js'
import {
  type CodeRef,
  fixed,
  jsonOf,
  type KindDef,
  need,
  numOrNull,
  peopleIds,
  type StepBuilder,
  secretState,
  strList,
  truthy
} from './kind.js'
import { type LiveNames, personRef, rowsOf } from './refs.js'
import type { CodeObject, FieldSpec, PlanOp, Resolver } from './types.js'

/**
 * The app-scoped kinds of Hub as code: the app itself (and its owners), its environments (and
 * their first placement on a Docker host), deploy windows, freezes, pre-deploy checklist items,
 * automatic rollback rules, smoke checks, the on-call rota and the cost budget. Every change is
 * a call to the route the Hub page uses (services/hub/code/apply.ts runs them as the person).
 */

const ENV_ORDER = 20

const appIdOf = async (r: Resolver, app: string) => need(await r.appId(app), `The app ${app}`)
const envIdOf = async (r: Resolver, app: string, env: string) =>
  need(await r.envId(app, env), `The environment ${app}/${env}`)
const pick = (data: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]))

// ─── App ────────────────────────────────────────────────────────────────────────────────

const APP_FIELDS: Record<string, FieldSpec> = {
  name: { type: 'string' },
  signin_mode: { type: 'string', default: 'direct' },
  adopted: { type: 'boolean', default: false },
  extensions: { type: 'list', default: [] },
  owners: { type: 'list', default: [] },
  owners_deploy_production: { type: 'boolean', default: false },
  archived: {
    type: 'boolean',
    default: false,
    readOnly: 'An app is archived or restored with Clone & retire in the Hub.'
  }
}

export const appKind: KindDef = {
  key: 'app',
  label: 'App',
  section: 'app',
  scope: 'app',
  shape: 'single',
  mode: 'apply',
  safe: false,
  deletable: true,
  order: 10,
  fields: APP_FIELDS,
  async live(names) {
    const owners = await rowsOf('nivaro_hub_app_owners')
    const byApp = new Map<number, string[]>()
    for (const o of owners) {
      const list = byApp.get(Number(o.app_id)) ?? []
      list.push(personRef(names, o.user_id) as string)
      byApp.set(Number(o.app_id), list)
    }
    return (await rowsOf('nivaro_hub_apps')).map((a) => ({
      kind: 'app',
      app: String(a.key),
      name: String(a.key),
      data: {
        name: String(a.name ?? ''),
        signin_mode: a.signin_mode === 'hub' ? 'hub' : 'direct',
        adopted: truthy(a.adopted),
        extensions: strList(a.extensions),
        owners: [...(byApp.get(Number(a.id)) ?? [])].sort(),
        owners_deploy_production: truthy(a.owners_deploy_production),
        archived: a.archived_at != null
      }
    }))
  },
  refs: (o) =>
    (Array.isArray(o.data.owners) ? o.data.owners : []).map((p) => ({
      type: 'person',
      value: String(p),
      field: 'owners'
    })),
  create(o) {
    const key = o.app as string
    const d = o.data
    const steps: StepBuilder[] = [
      fixed({
        method: 'POST',
        path: '/apps',
        body: { key, name: d.name, signin_mode: d.signin_mode, adopted: d.adopted },
        what: `Create app ${key}`
      })
    ]
    if (Array.isArray(d.extensions) && d.extensions.length)
      steps.push(async (r) => ({
        method: 'PATCH',
        path: `/apps/${await appIdOf(r, key)}`,
        body: { extensions: d.extensions },
        what: `Set the extensions of ${key}`
      }))
    if (Array.isArray(d.owners) && d.owners.length)
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/apps/${await appIdOf(r, key)}/owners`,
        body: { user_ids: await peopleIds(r, d.owners) },
        what: `Set the owners of ${key}`
      }))
    if (d.owners_deploy_production === true)
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/apps/${await appIdOf(r, key)}/owner-policy`,
        body: { owners_deploy_production: true },
        what: `Let the owners of ${key} deploy production`
      }))
    return steps
  },
  update(after, _before, changed) {
    const key = after.app as string
    const d = after.data
    const steps: StepBuilder[] = []
    const plain = changed.filter((f) =>
      ['name', 'signin_mode', 'adopted', 'extensions'].includes(f)
    )
    if (plain.length)
      steps.push(async (r) => ({
        method: 'PATCH',
        path: `/apps/${await appIdOf(r, key)}`,
        body: pick(d, plain),
        what: `Change ${plain.join(', ')} of ${key}`
      }))
    if (changed.includes('owners'))
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/apps/${await appIdOf(r, key)}/owners`,
        body: { user_ids: await peopleIds(r, d.owners) },
        what: `Set the owners of ${key}`
      }))
    if (changed.includes('owners_deploy_production'))
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/apps/${await appIdOf(r, key)}/owner-policy`,
        body: { owners_deploy_production: d.owners_deploy_production === true },
        what: `Owner policy of ${key}`
      }))
    return steps
  },
  remove(before) {
    const key = before.app as string
    return [
      async (r) => ({
        method: 'DELETE',
        path: `/apps/${await appIdOf(r, key)}`,
        what: `Delete app ${key}`
      })
    ]
  }
}

// ─── Environment ────────────────────────────────────────────────────────────────────────

function placementOf(names: LiveNames, id: unknown): Record<string, unknown> | null {
  if (id == null) return null
  const p = names.placements.get(Number(id))
  if (!p) return null
  const target = jsonOf<Record<string, unknown>>(p.target, {})
  if (p.kind === 'shared')
    return { shared: names.shared.get(Number(p.shared_deployment_id)) ?? 'unknown' }
  const driver = names.drivers.get(Number(p.driver_id))
  if (driver?.kind === 'docker')
    return { host: driver.name, stack: typeof target.stack === 'string' ? target.stack : null }
  return {
    driver: driver?.name ?? 'unknown',
    ...(typeof target.branch === 'string' && target.branch ? { branch: target.branch } : {})
  }
}

const ENV_FIELDS: Record<string, FieldSpec> = {
  base_url: { type: 'string' },
  position: { type: 'number', default: 0 },
  hostnames: { type: 'list', default: [] },
  extra_hostnames: { type: 'list', default: [] },
  version_pin: { type: 'string', nullable: true },
  hub_managed: { type: 'boolean', default: false },
  production: { type: 'boolean', nullable: true },
  placement: { type: 'object', nullable: true },
  hub_token: { type: 'string', secret: true, default: 'not set' },
  status: {
    type: 'string',
    default: 'active',
    readOnly: 'An environment is archived or restored with Clone & retire in the Hub.'
  }
}

const isHostPlacement = (p: unknown): p is { host: string; stack: string } =>
  !!p &&
  typeof p === 'object' &&
  typeof (p as { host?: unknown }).host === 'string' &&
  typeof (p as { stack?: unknown }).stack === 'string' &&
  Object.keys(p).length === 2

function placeStep(app: string, env: string, p: { host: string; stack: string }): StepBuilder {
  return async (r) => {
    const driver = need(await r.driverId(p.host), `The Docker host ${p.host}`)
    return {
      method: 'POST',
      path: `/placement/environments/${await envIdOf(r, app, env)}/place`,
      body: { driver_id: driver.id, stack: p.stack },
      what: `Place ${app}/${env} on ${p.host} (stack ${p.stack})`
    }
  }
}

const ENV_PATCH = [
  'base_url',
  'position',
  'hostnames',
  'extra_hostnames',
  'version_pin',
  'hub_managed'
] as const

export const environmentKind: KindDef = {
  key: 'environment',
  label: 'Environment',
  section: 'environments',
  scope: 'app',
  shape: 'env',
  mode: 'apply',
  safe: false,
  deletable: true,
  order: ENV_ORDER,
  fields: ENV_FIELDS,
  async live(names) {
    return (await rowsOf('nivaro_hub_environments'))
      .filter((e) => names.apps.has(Number(e.app_id)))
      .map((e) => ({
        kind: 'environment',
        app: names.apps.get(Number(e.app_id)) as string,
        name: String(e.key),
        data: {
          base_url: String(e.base_url ?? ''),
          position: Number(e.position ?? 0),
          hostnames: strList(e.hostnames),
          extra_hostnames: strList(e.extra_hostnames),
          version_pin: e.version_pin == null ? null : String(e.version_pin),
          hub_managed: truthy(e.hub_managed),
          production: e.production == null ? null : truthy(e.production),
          placement: placementOf(names, e.placement_id),
          hub_token: secretState(e.hub_token),
          status: String(e.status ?? 'active')
        }
      }))
  },
  refs(o) {
    const p = o.data.placement as Record<string, unknown> | null
    const out: CodeRef[] = []
    if (p && typeof p.host === 'string')
      out.push({ type: 'driver', value: p.host, field: 'placement' })
    return out
  },
  changeRefusal(op) {
    const ch = op.changes.find((c) => c.field === 'placement')
    if (!ch) return null
    if (ch.before != null)
      return 'Moving an environment to another place is a Move: use Move… on its row in the Hub.'
    if (!isHostPlacement(ch.after))
      return 'Only a first placement on a Docker host ({host, stack}) can come from the repository; place it on GitLab or a shared deployment in the Hub.'
    return null
  },
  create(o) {
    const app = o.app as string
    const env = o.name
    const d = o.data
    const steps: StepBuilder[] = [
      async (r) => ({
        method: 'POST',
        path: `/apps/${await appIdOf(r, app)}/environments`,
        body: {
          key: env,
          base_url: d.base_url,
          position: d.position,
          hostnames: d.hostnames,
          extra_hostnames: d.extra_hostnames
        },
        what: `Create environment ${app}/${env}`
      })
    ]
    const later: Record<string, unknown> = {}
    if (d.version_pin != null) later.version_pin = d.version_pin
    if (d.hub_managed === true) later.hub_managed = true
    if (Object.keys(later).length)
      steps.push(async (r) => ({
        method: 'PATCH',
        path: `/environments/${await envIdOf(r, app, env)}`,
        body: later,
        what: `Set ${Object.keys(later).join(', ')} of ${app}/${env}`
      }))
    if (d.production != null)
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/environments/${await envIdOf(r, app, env)}/production`,
        body: { production: d.production },
        what: `Mark ${app}/${env} ${d.production ? 'production' : 'not production'}`
      }))
    if (isHostPlacement(d.placement)) steps.push(placeStep(app, env, d.placement))
    return steps
  },
  update(after, _before, changed) {
    const app = after.app as string
    const env = after.name
    const d = after.data
    const steps: StepBuilder[] = []
    const plain = changed.filter((f) => (ENV_PATCH as readonly string[]).includes(f))
    if (plain.length)
      steps.push(async (r) => ({
        method: 'PATCH',
        path: `/environments/${await envIdOf(r, app, env)}`,
        body: pick(d, plain),
        what: `Change ${plain.join(', ')} of ${app}/${env}`
      }))
    if (changed.includes('production'))
      steps.push(async (r) => ({
        method: 'PUT',
        path: `/environments/${await envIdOf(r, app, env)}/production`,
        body: { production: d.production ?? null },
        what: `Production flag of ${app}/${env}`
      }))
    if (changed.includes('placement') && isHostPlacement(d.placement))
      steps.push(placeStep(app, env, d.placement))
    return steps
  },
  remove(before) {
    const app = before.app as string
    const env = before.name
    return [
      async (r) => ({
        method: 'DELETE',
        path: `/environments/${await envIdOf(r, app, env)}`,
        what: `Delete environment ${app}/${env}`
      })
    ]
  }
}

// ─── Deploy windows ─────────────────────────────────────────────────────────────────────

const WINDOW_FIELDS: Record<string, FieldSpec> = {
  env_scope: { type: 'string', default: 'production' },
  recurrence: { type: 'string', default: 'weekly' },
  ranges: { type: 'list', default: [] },
  starts_at: { type: 'string', nullable: true },
  ends_at: { type: 'string', nullable: true },
  time_zone: { type: 'string', default: 'UTC' },
  enabled: { type: 'boolean', default: true }
}

/** POST/PATCH/DELETE on a resource of a kind found by (app, name). */
function rowCalls(
  kind: string,
  base: string,
  label: string,
  body: (o: CodeObject, r: Resolver) => Promise<Record<string, unknown>>
): Pick<KindDef, 'create' | 'update' | 'remove'> {
  const where = (o: CodeObject) => (o.app ? `${o.app}: ${o.name}` : `${o.name} (Hub-wide)`)
  const rowId = async (r: Resolver, o: CodeObject) =>
    need(await r.rowId(kind, o.app, o.name), `${label} ${where(o)}`)
  return {
    create: (o) => [
      async (r) => ({
        method: 'POST',
        path: base,
        body: await body(o, r),
        what: `Add ${label.toLowerCase()} ${where(o)}`
      })
    ],
    update: (after) => [
      async (r) => ({
        method: 'PATCH',
        path: `${base}/${await rowId(r, after)}`,
        body: await body(after, r),
        what: `Change ${label.toLowerCase()} ${where(after)}`
      })
    ],
    remove: (before) => [
      async (r) => ({
        method: 'DELETE',
        path: `${base}/${await rowId(r, before)}`,
        what: `Remove ${label.toLowerCase()} ${where(before)}`
      })
    ]
  }
}

const appRef = (o: CodeObject): CodeRef[] =>
  o.app ? [{ type: 'app', value: o.app, field: 'app' }] : []

const appBody = async (o: CodeObject, r: Resolver) =>
  o.app == null ? null : await appIdOf(r, o.app)

export const deployWindowKind: KindDef = {
  key: 'deploy_window',
  label: 'Deploy window',
  section: 'deploy_windows',
  scope: 'both',
  file: 'deploy-windows.yaml',
  shape: 'map',
  mode: 'apply',
  // Any window change can widen when an app may deploy (a new window opens time; a disabled
  // one can leave an app ungoverned): always the typed confirm.
  safe: false,
  deletable: true,
  order: 30,
  fields: WINDOW_FIELDS,
  async live(names) {
    return (await rowsOf('nivaro_hub_deploy_windows'))
      .filter((w) => w.app_id == null || names.apps.has(Number(w.app_id)))
      .map((row) => {
        const w = windowFromRow(row)
        return {
          kind: 'deploy_window',
          app: w.app_id == null ? null : (names.apps.get(w.app_id) as string),
          name: w.name,
          data: {
            env_scope: w.env_scope,
            recurrence: w.recurrence,
            ranges: w.recurrence === 'weekly' ? w.ranges : [],
            starts_at: w.starts_at,
            ends_at: w.ends_at,
            time_zone: w.time_zone,
            enabled: w.enabled
          }
        }
      })
  },
  refs: appRef,
  ...rowCalls('deploy_window', '/deploy-windows', 'Deploy window', async (o, r) => ({
    app_id: await appBody(o, r),
    name: o.name,
    ...o.data
  }))
}

// ─── Freezes ────────────────────────────────────────────────────────────────────────────

export const freezeKind: KindDef = {
  key: 'freeze',
  label: 'Freeze',
  section: 'freezes',
  scope: 'both',
  file: 'freezes.yaml',
  shape: 'map',
  mode: 'apply',
  safe: true,
  deletable: true,
  order: 31,
  loosens: (op) => freezeLoosens(op),
  fields: {
    recurrence: { type: 'string', default: 'none' },
    starts_at: { type: 'string', nullable: true },
    ends_at: { type: 'string', nullable: true },
    days_before: { type: 'number', nullable: true },
    days_after: { type: 'number', nullable: true },
    time_zone: { type: 'string', nullable: true }
  },
  async live(names) {
    // A freeze a feature made (an incident's, a retirement's) is not setup: never exported.
    return (await rowsOf('nivaro_hub_freezes'))
      .filter((f) => f.source == null || f.source === '')
      .filter((f) => f.app_id == null || names.apps.has(Number(f.app_id)))
      .map((row) => {
        const f = freezeFromRow(row)
        return {
          kind: 'freeze',
          app: f.app_id == null ? null : (names.apps.get(f.app_id) as string),
          name: f.name,
          data: {
            recurrence: f.recurrence,
            starts_at: f.starts_at,
            ends_at: f.ends_at,
            days_before: f.days_before,
            days_after: f.days_after,
            time_zone: f.time_zone
          }
        }
      })
  },
  refs: appRef,
  ...rowCalls('freeze', '/freezes', 'Freeze', async (o, r) => ({
    app_id: await appBody(o, r),
    name: o.name,
    ...o.data
  }))
}

/** The longest freeze auto-apply may make or reach: it must also end within this many days. */
export const FREEZE_AUTO_MAX_DAYS = 14

/**
 * Why auto-apply may not make this freeze change (it needs a person's typed confirm), else null.
 * A freeze tightens a gate, but it is also a lever on availability (a long or Hub-wide freeze
 * blocks every promotion, a security fix included), so auto-apply only makes or widens a ONE-OFF
 * freeze of ONE app that lasts at most FREEZE_AUTO_MAX_DAYS and ends within that many days — and,
 * for a change, only when the new window covers at least the old one. Hub-wide, recurring,
 * open-ended, long or shortened freezes, and any delete, wait for a person.
 */
export function freezeLoosens(op: PlanOp, now = Date.now()): string | null {
  if (op.action !== 'create' && op.action !== 'update') return 'Removing a freeze lifts a gate.'
  const a = op.after ?? {}
  if (op.app == null) return 'A Hub-wide freeze stops promotions for every app.'
  if (a.recurrence !== 'none') return 'A recurring freeze has no end.'
  const t = (v: unknown) => (typeof v === 'string' ? Date.parse(v) : Number.NaN)
  const [as, ae] = [t(a.starts_at), t(a.ends_at)]
  const day = 86_400_000
  if (Number.isNaN(as) || Number.isNaN(ae)) return 'The freeze has no clear start and end.'
  if (ae - as > FREEZE_AUTO_MAX_DAYS * day || ae - now > FREEZE_AUTO_MAX_DAYS * day)
    return `The freeze is longer than ${FREEZE_AUTO_MAX_DAYS} days or ends more than ${FREEZE_AUTO_MAX_DAYS} days from now.`
  if (op.action === 'create') return null
  const b = op.before ?? {}
  if (b.recurrence !== 'none') return 'The freeze changes its kind of window.'
  const [bs, be] = [t(b.starts_at), t(b.ends_at)]
  if (Number.isNaN(bs) || Number.isNaN(be) || as > bs || ae < be)
    return 'The freeze would cover less time than it does now.'
  return null
}

// ─── Pre-deploy checklist items ─────────────────────────────────────────────────────────

export const checklistKind: KindDef = {
  key: 'checklist_item',
  label: 'Checklist item',
  section: 'checklist',
  scope: 'app',
  shape: 'map',
  mode: 'apply',
  // Who may tick, required and actions are a gate: always the typed confirm.
  safe: false,
  deletable: true,
  order: 32,
  fields: {
    environment: { type: 'string', nullable: true },
    help: { type: 'string', nullable: true, long: true },
    required: { type: 'boolean', default: true },
    tick_by: { type: 'string', default: 'owner' },
    tick_people: { type: 'list', default: [] },
    actions: { type: 'list', default: ['promote', 'move', 'upgrade'] },
    position: { type: 'number', default: 0 }
  },
  async live(names) {
    return (await rowsOf('nivaro_hub_checklist_items', (q) => q.whereNull('archived_at')))
      .filter((i) => names.apps.has(Number(i.app_id)))
      .map((i) => {
        const people = jsonOf<unknown[]>(i.tick_people, [])
        return {
          kind: 'checklist_item',
          app: names.apps.get(Number(i.app_id)) as string,
          name: String(i.text ?? ''),
          data: {
            environment:
              i.environment_id == null
                ? null
                : (names.envs.get(Number(i.environment_id))?.key ?? null),
            help: i.help == null || i.help === '' ? null : String(i.help),
            required: i.required == null ? true : truthy(i.required),
            tick_by: i.tick_by === 'admin' || i.tick_by === 'people' ? i.tick_by : 'owner',
            tick_people: (Array.isArray(people) ? people : []).map((p) => personRef(names, p)),
            actions: String(i.actions ?? 'promote,move,upgrade')
              .split(',')
              .map((a) => a.trim())
              .filter(Boolean),
            position: Number(i.position ?? 0)
          }
        }
      })
  },
  refs(o) {
    const out: CodeRef[] = appRef(o)
    if (typeof o.data.environment === 'string')
      out.push({ type: 'env', app: o.app ?? '', value: o.data.environment, field: 'environment' })
    for (const p of Array.isArray(o.data.tick_people) ? o.data.tick_people : [])
      out.push({ type: 'person', value: String(p), field: 'tick_people' })
    return out
  },
  ...rowCalls('checklist_item', '/checklist-items', 'Checklist item', async (o, r) => {
    const app = o.app as string
    const d = o.data
    return {
      app_id: await appIdOf(r, app),
      environment_id:
        typeof d.environment === 'string' ? await envIdOf(r, app, d.environment) : null,
      text: o.name,
      help: d.help,
      required: d.required,
      tick_by: d.tick_by,
      tick_people: await peopleIds(r, d.tick_people),
      actions: d.actions,
      position: d.position
    }
  })
}

// ─── Automatic rollback rules and smoke checks (one per environment) ────────────────────

function envSingleCalls(
  path: string,
  label: string,
  body: (o: CodeObject) => Record<string, unknown>
): Pick<KindDef, 'create' | 'update' | 'remove'> {
  const put = (o: CodeObject, verb: string): StepBuilder[] => [
    async (r) => ({
      method: 'PUT',
      path: `/environments/${await envIdOf(r, o.app as string, o.name)}${path}`,
      body: body(o),
      what: `${verb} ${label} of ${o.app}/${o.name}`
    })
  ]
  return {
    create: (o) => put(o, 'Add the'),
    update: (o) => put(o, 'Change the'),
    remove: (o) => [
      async (r) => ({
        method: 'DELETE',
        path: `/environments/${await envIdOf(r, o.app as string, o.name)}${path}`,
        what: `Remove the ${label} of ${o.app}/${o.name}`
      })
    ]
  }
}

const envRef = (o: CodeObject): CodeRef[] => [
  { type: 'env', app: o.app ?? '', value: o.name, field: 'environment' }
]

export const rollbackRuleKind: KindDef = {
  key: 'rollback_rule',
  label: 'Automatic rollback rule',
  section: 'rollback_rules',
  scope: 'app',
  shape: 'env',
  mode: 'apply',
  safe: false,
  deletable: true,
  order: 33,
  fields: {
    enabled: { type: 'boolean', default: true },
    window_minutes: { type: 'number', default: 30 },
    max_error_pct: { type: 'number', nullable: true },
    min_requests: { type: 'number', default: 50 },
    max_crashes: { type: 'number', nullable: true },
    min_readiness: { type: 'number', nullable: true }
  },
  async live(names) {
    return (await rowsOf('nivaro_hub_rollback_rules'))
      .filter((r) => names.envs.has(Number(r.environment_id)))
      .map((row) => {
        const env = names.envs.get(Number(row.environment_id)) as { app: string; key: string }
        const { environment_id: _e, updated_at: _u, ...data } = ruleFromRow(row)
        return { kind: 'rollback_rule', app: env.app, name: env.key, data }
      })
  },
  refs: envRef,
  ...envSingleCalls('/rollback-rule', 'automatic rollback rule', (o) => ({ ...o.data }))
}

export const smokeSuiteKind: KindDef = {
  key: 'smoke_suite',
  label: 'Smoke checks',
  section: 'smoke_checks',
  scope: 'app',
  shape: 'env',
  mode: 'apply',
  safe: false,
  deletable: true,
  order: 34,
  fields: {
    enabled: { type: 'boolean', default: true },
    on_fail: { type: 'string', default: 'notify' },
    settle_seconds: { type: 'number', default: 30 },
    checks: { type: 'list', default: [], long: true }
  },
  async live(names) {
    return (await rowsOf('nivaro_hub_smoke_suites'))
      .filter((r) => names.envs.has(Number(r.environment_id)))
      .map((row) => {
        const env = names.envs.get(Number(row.environment_id)) as { app: string; key: string }
        const s = suiteFromRow(row)
        return {
          kind: 'smoke_suite',
          app: env.app,
          name: env.key,
          data: {
            enabled: s.enabled,
            on_fail: s.on_fail,
            settle_seconds: s.settle_seconds,
            checks: s.checks
          }
        }
      })
  },
  refs: envRef,
  ...envSingleCalls('/smoke', 'smoke checks', (o) => ({ ...o.data }))
}

// ─── On-call rota and cost budget (one per app) ─────────────────────────────────────────

export const onCallKind: KindDef = {
  key: 'on_call',
  label: 'On-call rota',
  section: 'on_call',
  scope: 'app',
  shape: 'single',
  mode: 'apply',
  safe: false,
  deletable: false,
  order: 35,
  fields: {
    enabled: { type: 'boolean', default: true },
    people: { type: 'list', default: [] },
    time_zone: { type: 'string', default: 'UTC' },
    handover_weekday: { type: 'number', default: 1 },
    handover_time: { type: 'string', default: '09:00' },
    starts_on: { type: 'string', nullable: true },
    escalate_minutes: { type: 'number', default: 15 },
    steps: { type: 'list', default: [...DEFAULT_STEPS] }
  },
  async live(names) {
    return (await rowsOf('nivaro_hub_oncall_rotas'))
      .filter((r) => names.apps.has(Number(r.app_id)))
      .map((row) => {
        const r = rotaFromRow(row)
        return {
          kind: 'on_call',
          app: names.apps.get(r.app_id) as string,
          name: 'on_call',
          data: {
            enabled: r.enabled,
            people: r.people.map((p) => personRef(names, p)),
            time_zone: r.time_zone,
            handover_weekday: r.handover_weekday,
            handover_time: r.handover_time,
            starts_on: r.starts_on,
            escalate_minutes: r.escalate_minutes,
            steps: r.steps
          }
        }
      })
  },
  refs: (o) =>
    (Array.isArray(o.data.people) ? o.data.people : []).map((p) => ({
      type: 'person' as const,
      value: String(p),
      field: 'people'
    })),
  create: (o) => rotaPut(o),
  update: (o) => rotaPut(o)
}

function rotaPut(o: CodeObject): StepBuilder[] {
  const app = o.app as string
  return [
    async (r) => ({
      method: 'PUT',
      path: `/apps/${await appIdOf(r, app)}/on-call`,
      body: { ...o.data, people: await peopleIds(r, o.data.people) },
      what: `Set the on-call rota of ${app}`
    })
  ]
}

const BUDGET_DEFAULTS = emptyBudget(0)

export const costBudgetKind: KindDef = {
  key: 'cost_budget',
  label: 'Cost budget',
  section: 'cost_budget',
  scope: 'app',
  shape: 'single',
  mode: 'apply',
  safe: false,
  deletable: false,
  order: 36,
  fields: {
    monthly_cents: { type: 'number', default: 0 },
    auto_approve_under_cents: { type: 'number', nullable: true },
    alerts: { type: 'string', default: BUDGET_DEFAULTS.alerts },
    thresholds: { type: 'list', default: BUDGET_DEFAULTS.thresholds },
    page_on_top: { type: 'boolean', default: BUDGET_DEFAULTS.page_on_top }
  },
  async live(names) {
    return (await listBudgets())
      .filter((b) => names.apps.has(b.app_id))
      .map((b) => ({
        kind: 'cost_budget',
        app: names.apps.get(b.app_id) as string,
        name: 'cost_budget',
        data: {
          monthly_cents: numOrNull(b.monthly_cents) ?? 0,
          auto_approve_under_cents: b.auto_approve_under_cents,
          alerts: b.alerts,
          thresholds: b.thresholds,
          page_on_top: b.page_on_top
        }
      }))
  },
  create: (o) => budgetPut(o),
  update: (o) => budgetPut(o)
}

function budgetPut(o: CodeObject): StepBuilder[] {
  const app = o.app as string
  return [
    async (r) => ({
      method: 'PUT',
      path: `/apps/${await appIdOf(r, app)}/cost-budget`,
      body: { ...o.data },
      what: `Set the cost budget of ${app}`
    })
  ]
}
