/**
 * The Hub's own API surface, one entry per route under /api/hub (Hub mode only).
 *
 * This list is the single description the credential gate (gate.ts: which API-key scope a route
 * needs, which callers may never write) and the OpenAPI output (openapi.ts) read. A guard test
 * (hub-api-catalog.guard.test.ts) compares it with the routes the hub*.ts route files register,
 * so a new Hub route without an entry fails the build instead of silently being reachable by
 * keys or missing from the reference.
 *
 *   access  read  = a GET (and the heals a status read does), needs `hub:read` on an API key
 *           plan  = a POST that only plans (promote/move/upgrade/create plan), needs `hub:read`;
 *                   connected apps (OAuth / MCP) may call it
 *           write = everything else, needs `hub:write`; never for connected apps, View-as or
 *                   run-as-key
 *   auth    admin = Hub administrators; owner = administrators, or the app's owners (an app the
 *           caller does not own answers 404, never 403); machine = a bearer the route checks
 *           itself (no person, no API key); public = an OpenID endpoint
 *   sensitive = promotes, moves, deletes, key/secret/token rotation, retiring: listed in the
 *           reference; the gate refuses every write to connected apps anyway.
 */

import { CODE_ROUTES } from './catalog-code.js'
import { COST_ROUTES } from './catalog-costs.js'
import { DR_ROUTES } from './catalog-dr.js'
import { LIFECYCLE_ROUTES } from './catalog-lifecycle.js'
import { PROVIDER_ROUTES } from './catalog-providers.js'

export type HubAccess = 'read' | 'plan' | 'write'
export type HubAuth = 'admin' | 'owner' | 'machine' | 'public'
export type HubMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface HubField {
  type: 'string' | 'integer' | 'boolean' | 'object' | 'array'
  description?: string
  items?: 'string' | 'integer' | 'object'
  required?: boolean
  /** Write-only: never answered back (reads show it masked as •••••• or `set`). */
  secret?: boolean
  enum?: string[]
}

export interface HubRoute {
  method: HubMethod
  /** Path under /api/hub, in the route's own template (`:id`, `:envId`). */
  path: string
  /** Reference group. */
  group: string
  summary: string
  auth: HubAuth
  access: HubAccess
  sensitive?: boolean
  /** Request body fields (JSON). */
  body?: Record<string, HubField>
  /** Query parameters. */
  query?: Record<string, HubField>
  /** Components schema the `data` of a 2xx answer follows (openapi.ts). */
  response?: string
  /** The answer is 202 (a run started in the background). */
  accepted?: boolean
  /** Extra sentence for the reference. */
  notes?: string
}

const s = (description?: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'string',
  ...(description ? { description } : {}),
  ...extra
})
const n = (description?: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'integer',
  ...(description ? { description } : {}),
  ...extra
})
const b = (description?: string): HubField => ({
  type: 'boolean',
  ...(description ? { description } : {})
})
const o = (description?: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'object',
  ...(description ? { description } : {}),
  ...extra
})
const list = (items: HubField['items'], description?: string): HubField => ({
  type: 'array',
  items,
  ...(description ? { description } : {})
})
const secret = (description: string): HubField => s(description, { secret: true })

const PROMOTE_BODY = {
  kind: s('promote or rollback', { enum: ['promote', 'rollback'], required: true }),
  version: s('The release (x.y.z) to deploy; empty = newest promotable'),
  component: s('Optional: one component (api, frontend)')
}

const ENV_BODY = {
  key: s('Environment key (lowercase letters, digits, dashes)'),
  base_url: s('https origin the environment serves on'),
  hostnames: list('string', 'Names the environment answers on'),
  placement_id: n('Dedicated placement (null = none)'),
  position: n('Order on the app page'),
  version_pin: s('Pinned release, null = follow promotions'),
  hub_managed: b('The Hub created and manages this environment'),
  hub_token: secret('The environment’s HUB_TOKEN (≥ 32 characters); answered masked')
}

const r = (
  method: HubMethod,
  path: string,
  group: string,
  auth: HubAuth,
  access: HubAccess,
  summary: string,
  extra: Partial<HubRoute> = {}
): HubRoute => ({ method, path, group, auth, access, summary, ...extra })

/** A status or run read that also heals: a run whose server stopped is marked interrupted. */
const HEALS = 'This read also heals: a run whose server stopped is marked interrupted (idempotent).'

/** Every route the Hub serves under /api/hub (prefix not included). */
export const HUB_ROUTES: HubRoute[] = [
  // ─── Apps, owners, environments ─────────────────────────────────────────────
  r('GET', '/apps', 'Apps', 'owner', 'read', 'Apps the caller may see (admins: all)', {
    response: 'HubApp[]'
  }),
  r('GET', '/apps/:id', 'Apps', 'owner', 'read', 'One app with its environments and owners', {
    response: 'HubAppDetail'
  }),
  r('POST', '/apps', 'Apps', 'admin', 'write', 'Register an app', {
    body: {
      key: s('App key', { required: true }),
      name: s('Display name', { required: true }),
      signin_mode: s('direct or hub', { enum: ['direct', 'hub'] }),
      adopted: b('An existing app the Hub adopted'),
      extensions: list('string', 'Extension ids the app runs')
    },
    response: 'HubApp'
  }),
  r(
    'PATCH',
    '/apps/:id',
    'Apps',
    'admin',
    'write',
    'Change an app (key, name, sign-in, extensions)',
    {
      body: {
        key: s('App key (refused while a stack runs)'),
        name: s('Display name'),
        signin_mode: s('direct or hub', { enum: ['direct', 'hub'] }),
        adopted: b(),
        extensions: list('string')
      },
      response: 'HubApp'
    }
  ),
  r('DELETE', '/apps/:id', 'Apps', 'admin', 'write', 'Delete an app without environments', {
    sensitive: true
  }),
  r('PUT', '/apps/:id/owners', 'Apps', 'admin', 'write', 'Replace the app’s owners', {
    body: { user_ids: list('string', 'User ids (uuid)') }
  }),
  r('POST', '/apps/:id/environments', 'Environments', 'admin', 'write', 'Add an environment', {
    body: ENV_BODY,
    response: 'HubEnvironment'
  }),
  r('PATCH', '/environments/:envId', 'Environments', 'admin', 'write', 'Change an environment', {
    body: ENV_BODY,
    response: 'HubEnvironment'
  }),
  r('DELETE', '/environments/:envId', 'Environments', 'admin', 'write', 'Remove an environment', {
    sensitive: true
  }),

  // ─── Drivers, placements, components ────────────────────────────────────────
  r('GET', '/drivers', 'Drivers', 'admin', 'read', 'GitLab and Docker drivers (secrets masked)', {
    response: 'HubDriver[]'
  }),
  r('POST', '/drivers', 'Drivers', 'admin', 'write', 'Add a driver', {
    body: {
      kind: s('gitlab or docker', { enum: ['gitlab', 'docker'], required: true }),
      name: s('Name', { required: true }),
      config: o('GitLab: api, project, branch, pin_file, deploy_job. Docker: agent url and hosts'),
      secret: secret('GitLab token or Docker agent token')
    },
    response: 'HubDriver'
  }),
  r('PATCH', '/drivers/:id', 'Drivers', 'admin', 'write', 'Change a driver', {
    body: { name: s(), config: o(), secret: secret('New token; •••••• keeps the stored one') },
    sensitive: true,
    response: 'HubDriver'
  }),
  r('DELETE', '/drivers/:id', 'Drivers', 'admin', 'write', 'Delete an unused driver', {
    sensitive: true
  }),
  r('GET', '/drivers/:id/agent', 'Drivers', 'admin', 'read', 'Check a Docker driver’s agent'),
  r('POST', '/placements', 'Placements', 'admin', 'write', 'Add a placement', {
    body: {
      kind: s('dedicated or shared', { enum: ['dedicated', 'shared'] }),
      driver_id: n('Driver (dedicated)'),
      shared_deployment_id: n('Shared deployment (shared)'),
      target: o('Branch / stack (dedicated) or pool_max (shared)')
    }
  }),
  r('GET', '/placements/:id', 'Placements', 'admin', 'read', 'One placement'),
  r('PATCH', '/placements/:id', 'Placements', 'admin', 'write', 'Change a placement', {
    body: { driver_id: n(), target: o() }
  }),
  r('DELETE', '/placements/:id', 'Placements', 'admin', 'write', 'Delete a placement', {
    sensitive: true
  }),
  r('POST', '/placements/:id/forget-stack', 'Placements', 'admin', 'write', 'Forget a stack', {
    sensitive: true
  }),
  r(
    'GET',
    '/placements/:id/components',
    'Placements',
    'owner',
    'read',
    'Components of a placement'
  ),
  r('POST', '/placements/:id/components', 'Placements', 'admin', 'write', 'Add a component', {
    body: {
      kind: s('api, frontend, stack, github_actions, vercel or eas_update'),
      name: s(),
      resource_id: n('Provider kinds: the github.workflow, vercel.project or expo.channel'),
      deploy_job: s(
        'github_actions: null = run the workflow, approve[:<GitHub environment>] = approve the waiting run'
      ),
      config: o()
    }
  }),
  r('PATCH', '/components/:id', 'Placements', 'admin', 'write', 'Change a component', {
    body: { config: o() }
  }),
  r('DELETE', '/components/:id', 'Placements', 'admin', 'write', 'Delete a component', {
    sensitive: true
  }),

  // ─── Status and deploy history ──────────────────────────────────────────────
  r(
    'GET',
    '/environments/:envId/status',
    'Status',
    'owner',
    'read',
    'Live status of one environment',
    {
      response: 'HubEnvStatus'
    }
  ),
  r('GET', '/apps/:id/status', 'Status', 'owner', 'read', 'Live status of every environment'),
  r(
    'GET',
    '/strip',
    'Status',
    'owner',
    'read',
    'The fleet strip: every environment the caller may see with its cached status (never a live probe)'
  ),
  r(
    'GET',
    '/environments/:envId/deploys',
    'Status',
    'owner',
    'read',
    'Deploy history from GitLab',
    {
      query: { limit: n('1–50'), fresh: s('1 = skip the 60 s cache') },
      response: 'HubDeploy[]'
    }
  ),

  // ─── Promotions ─────────────────────────────────────────────────────────────
  r(
    'GET',
    '/environments/:envId/promotable',
    'Promotions',
    'owner',
    'read',
    'Releases that can be promoted'
  ),
  r(
    'POST',
    '/environments/:envId/promote/plan',
    'Promotions',
    'owner',
    'plan',
    'Plan a promotion or rollback',
    {
      body: PROMOTE_BODY,
      response: 'HubPlan'
    }
  ),
  r(
    'POST',
    '/environments/:envId/promote',
    'Promotions',
    'owner',
    'write',
    'Start a promotion or rollback',
    {
      body: {
        ...PROMOTE_BODY,
        plan_hash: s('The plan’s hash (the plan you reviewed)', { required: true }),
        confirm: s('The environment key, typed', { required: true }),
        checklist_run_id: n('The ticked pre-deploy checklist (production promotions with one)'),
        outside_window_reason: s(
          'Admin on own session: start outside the deploy window (10–500 characters); never past a freeze or the checklist'
        )
      },
      sensitive: true,
      accepted: true
    }
  ),
  r(
    'GET',
    '/environments/:envId/deploys/hub',
    'Promotions',
    'owner',
    'read',
    'Hub promotion runs of an environment',
    {
      notes: HEALS,
      query: { limit: n() },
      response: 'HubRun[]'
    }
  ),
  r(
    'GET',
    '/promotions/:id',
    'Promotions',
    'owner',
    'read',
    'One promotion run with plan and log',
    {
      notes: HEALS,
      response: 'HubRun'
    }
  ),
  r(
    'POST',
    '/promotions/:id/cancel',
    'Promotions',
    'owner',
    'write',
    'Cancel a running promotion',
    {
      accepted: true
    }
  ),

  // ─── AWS deploy locations (routes/hub-locations.ts) ─────────────────────────
  r('GET', '/locations', 'Locations', 'admin', 'read', 'AWS deploy locations', {
    notes:
      'Each build with its region, TLS mode, whether it has a shared database, its driver, the Hub address list the agent port is open to now, status, suspension, monthly run-rate (newest cost sample of its live parts) and its latest removal and agent update.'
  }),
  r('GET', '/locations/hub-address', 'Locations', 'admin', 'read', 'The Hub’s outgoing address', {
    notes: 'a.b.c.d/32 as AWS checkip sees the Hub, or null when it cannot be told.'
  }),
  r('POST', '/locations/plan', 'Locations', 'admin', 'plan', 'Plan an AWS deploy location', {
    notes:
      'Reads only (machine image, zones, subnets, estimate). The estimate never enters plan_hash. Every location opens ports to the internet (exposure).',
    body: {
      key: s('Location key', { required: true }),
      name: s('Display name', { required: true }),
      connection_id: n('AWS connection', { required: true }),
      region: s('AWS region', { required: true }),
      network: o('{vpc_id, subnet_ids} of an existing VPC, or {cidr} of a new one', {
        required: true
      }),
      instance_type: s('EC2 instance type (default t3.medium)'),
      root_volume_gb: n('Root volume in GB, 8 to 1000', { required: true }),
      key_name: s('Optional EC2 key pair'),
      zone_resource_id: n('The managed Route 53 hosted zone', { required: true }),
      tls_mode: s('letsencrypt or load_balancer', { enum: ['letsencrypt', 'load_balancer'] }),
      acme_email: s('Let’s Encrypt account email'),
      hub_cidrs: list('string', 'IPv4 CIDRs the agent port is open to'),
      shared_database: o('Optional {engine, instance_class, storage_gb}')
    }
  }),
  r('POST', '/locations', 'Locations', 'admin', 'write', 'Build a planned AWS deploy location', {
    sensitive: true,
    accepted: true,
    notes: 'Re-planned at start: any difference answers 409 STALE_PLAN. Answers {id}.',
    body: {
      input: o('The location as planned', { required: true }),
      plan_hash: s('plan_hash of the plan shown', { required: true })
    }
  }),
  r('GET', '/locations/:id', 'Locations', 'admin', 'read', 'One deploy location run', {
    notes:
      'The row (sealed values left out), its steps, the parts it made with their monthly cost, and the runs on it.'
  }),
  r('POST', '/locations/:id/resume', 'Locations', 'admin', 'write', 'Retry a failed build', {
    accepted: true
  }),
  r(
    'POST',
    '/locations/:id/remove/plan',
    'Locations',
    'admin',
    'plan',
    'Plan the removal of a location',
    {
      notes:
        'The parts a removal deletes with their cost. 409 with the refusal’s code and details while it cannot run: LOCATION_IN_USE (environments, shared_deployments), DATABASES_ON_LOCATION (databases), LOCATION_BUSY (changes).'
    }
  ),
  r('POST', '/locations/:id/remove', 'Locations', 'admin', 'write', 'Remove a location', {
    sensitive: true,
    accepted: true,
    notes: 'Deletes every part the build made. 400 CONFIRM_REQUIRED unless confirm is the key.',
    body: {
      plan_hash: s('plan_hash of the removal plan', { required: true }),
      confirm: s('The location key, typed', { required: true })
    }
  }),
  r(
    'POST',
    '/locations/:id/agent-update/plan',
    'Locations',
    'admin',
    'plan',
    'Plan an agent and Traefik update'
  ),
  r(
    'POST',
    '/locations/:id/agent-update',
    'Locations',
    'admin',
    'write',
    'Update the agent and Traefik',
    {
      accepted: true,
      notes:
        'Runs in the background; the location page shows the update row. 409 ALREADY_RUNNING while an update still beats.',
      body: { plan_hash: s('plan_hash of the update plan', { required: true }) }
    }
  ),
  r(
    'POST',
    '/locations/:id/hub-address/plan',
    'Locations',
    'admin',
    'plan',
    'Plan a new Hub address list',
    {
      notes:
        'Answers {changes: [{part, id, scope, plan_hash, plan}], skipped}: one shared change for the location’s own groups plus one app-scope change per app environment whose database lets the Hub in. Start all of them with /hub-address/start.',
      body: { cidrs: list('string', 'IPv4 CIDRs the agent port is open to') }
    }
  ),
  r(
    'POST',
    '/locations/:id/hub-address/start',
    'Locations',
    'admin',
    'write',
    'Start every change of a Hub address update',
    {
      sensitive: true,
      accepted: true,
      notes:
        'Each change through the change engine as the administrator (its gates apply), then settles. Every change of the address update together: a subset answers 400 ADDRESS_CHANGES_INCOMPLETE (details.missing). A refusal after some started keeps details.started.',
      body: { changes: list('object', '[{id, plan_hash, confirm?}] from the plan') }
    }
  ),
  r(
    'POST',
    '/locations/:id/hub-address/settle',
    'Locations',
    'admin',
    'write',
    'Copy an applied address list into the driver',
    { notes: 'The hourly hub-location-stale job does the same.' }
  ),
  r(
    'POST',
    '/locations/:id/lift-suspension',
    'Locations',
    'admin',
    'write',
    'Lift a location’s suspension',
    {
      sensitive: true,
      notes: 'After a person has checked the machine whose agent certificate stopped matching.'
    }
  ),
  r(
    'POST',
    '/locations/:id/host/check',
    'Locations',
    'admin',
    'write',
    'Read the machine’s reboot status now',
    {
      notes:
        'Asks the agent (0.2.8) for the host status and keeps it with the location (reboot needed since when). The job hub-location-reboot reads it every 15 minutes too.'
    }
  ),
  r(
    'PUT',
    '/locations/:id/upkeep',
    'Locations',
    'admin',
    'write',
    'Set automatic reboots and the maintenance window',
    {
      notes:
        'Automatic reboots need the location’s own window (400 WINDOW_REQUIRED). window null clears it; without one a manual reboot is judged by each affected environment’s deploy windows.',
      body: {
        auto_reboot: b('Reboot by itself inside the window when the machine needs it'),
        window: o('{ranges: [{days: 1–7, from: HH:MM, to: HH:MM}], time_zone} or null')
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/reboot/plan',
    'Locations',
    'admin',
    'plan',
    'Plan a reboot of the location’s machine',
    {
      notes:
        'Answers the host status, environments and apps on the machine, how many people are told, the expected downtime, the window and its next opening, the smoke suites that run afterwards, blockers (FROZEN, INCIDENT_OPEN, AGENT_TOO_OLD, HOST_STATUS_UNSUPPORTED, ALREADY_RUNNING, LOCATION_SUSPENDED) and plan_hash.'
    }
  ),
  r(
    'POST',
    '/locations/:id/reboot',
    'Locations',
    'admin',
    'write',
    'Reboot the location’s machine',
    {
      sensitive: true,
      accepted: true,
      notes:
        'Runs in the background (notify, banner, reboot, wait for a new boot with the same pinned certificate, stacks healthy, smoke, banner cleared); the location page shows the reboot row. A closed window needs outside_window_reason from an administrator on their own session (409 OUTSIDE_WINDOW otherwise); FROZEN and INCIDENT_OPEN are never overridable. 409 STALE_PLAN when the machine changed since the plan.',
      body: {
        plan_hash: s('plan_hash of the reboot plan', { required: true }),
        outside_window_reason: s('Why it cannot wait for the window (10–500 characters)')
      }
    }
  ),

  // ─── Cheaper location machines (loccost: spot, right-sizing) ───────────────
  r(
    'GET',
    '/locations/cost',
    'Locations',
    'admin',
    'read',
    'Spot state and right-size suggestions of every location',
    {
      notes:
        'Per location: whether its machine runs on spot, the spot watch’s state (interrupted = degraded), whether an environment on a spot location now counts as production, and how many right-size suggestions it has with their combined monthly saving.'
    }
  ),
  r(
    'GET',
    '/locations/:id/cost',
    'Locations',
    'admin',
    'read',
    'Spot state and right-sizing of one location',
    {
      notes:
        'The spot watch row, the right-size picture of the machine and the shared RDS (evidence: days of figures, p95 CPU and memory; suggestions with the saving; dismissed ones), and the last resize and new-machine runs. Suggestions need at least 14 days of figures.'
    }
  ),
  r(
    'POST',
    '/locations/:id/rightsizing/dismiss',
    'Locations',
    'admin',
    'write',
    'Dismiss a right-size suggestion',
    {
      notes: 'Hides one suggestion of one machine or database for some days, or for good.',
      body: {
        target_kind: s('machine | database', { required: true }),
        target_id: n('The machine’s or database’s resource id', { required: true }),
        suggestion: s('The suggestion id, like smaller:t3.small', { required: true }),
        days: n('1–365; absent = for good'),
        note: s('Why (up to 500 characters)')
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/rightsizing/restore',
    'Locations',
    'admin',
    'write',
    'Bring a dismissed right-size suggestion back',
    {
      body: {
        target_kind: s('machine | database', { required: true }),
        target_id: n('The machine’s or database’s resource id', { required: true }),
        suggestion: s('The suggestion id', { required: true })
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/resize/plan',
    'Locations',
    'admin',
    'plan',
    'Plan a type change of the location’s machine or shared database',
    {
      notes:
        'Answers from → to, the downtime, the environments and apps, who is told, the window, the price now and after, and blockers (OUTSIDE_WINDOW — never overridable for a resize —, FROZEN, INCIDENT_OPEN, SPOT_TYPE_FIXED, BAD_TYPE for another CPU kind, RUN_IN_PROGRESS, ALREADY_RUNNING, LOCATION_SUSPENDED) and plan_hash.',
      body: {
        target: s('machine | database', { required: true }),
        to_type: s('The new EC2 instance type or RDS class', { required: true })
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/resize',
    'Locations',
    'admin',
    'write',
    'Change the type of the location’s machine or shared database',
    {
      sensitive: true,
      accepted: true,
      notes:
        'Runs in the background (notify, banner, the type change through the change engine, the agent answers with the same pinned certificate, stacks healthy, smoke, banner cleared). Only inside the window. 409 STALE_PLAN when the location changed since the plan.',
      body: {
        target: s('machine | database', { required: true }),
        to_type: s('The new type, as planned', { required: true }),
        plan_hash: s('plan_hash of the resize plan', { required: true })
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/machine/plan',
    'Locations',
    'admin',
    'plan',
    'Plan a new machine for the location (Retry machine)',
    {
      notes:
        'Answers the new type and market, the image, what is lost (data kept only on the old machine), the environments, the price now and after (and the spot saving), and blockers (SPOT_PRODUCTION, IMAGES_NOT_RELEASED and the window, freeze and incident rules — which a location whose spot machine AWS stopped skips) and plan_hash.',
      body: {
        instance_type: s('The new EC2 instance type (absent = as now)'),
        market: s('spot | on_demand (absent = as now)')
      }
    }
  ),
  r(
    'POST',
    '/locations/:id/machine',
    'Locations',
    'admin',
    'write',
    'Give the location a new machine (Retry machine)',
    {
      sensitive: true,
      accepted: true,
      notes:
        'Runs in the background: the new machine is made, the elastic IP moves to it, the old one is removed (its spot request cancelled), the new agent is pinned and enrolled like a build’s, the driver follows it and every dedicated stack is applied again. 400 CONFIRM_REQUIRED without the location key.',
      body: {
        instance_type: s('As planned'),
        market: s('As planned'),
        plan_hash: s('plan_hash of the machine plan', { required: true }),
        confirm: s('The location key', { required: true })
      }
    }
  ),

  // ─── Private registries ─────────────────────────────────────────────────────
  r(
    'GET',
    '/drivers/:id/registries',
    'Drivers',
    'admin',
    'read',
    'A Docker driver’s private registries',
    { notes: 'Secrets are never answered: secret_set says whether one is stored.' }
  ),
  r(
    'POST',
    '/drivers/:id/registries',
    'Drivers',
    'admin',
    'write',
    'Add a private registry to a Docker driver',
    {
      sensitive: true,
      notes:
        'Kinds: basic (user + token, a GitLab deploy token too), ecr (the Hub refreshes an ECR token with the AWS connection), none (public, allow-list only). Repositories: whole repositories or prefixes ending in / on that registry. A box the Hub built is sent the new list at once (agent_synced).',
      body: {
        registry: s('Registry host, such as registry.example.com', { required: true }),
        kind: s('basic, ecr or none', { enum: ['basic', 'ecr', 'none'], required: true }),
        username: s('User name (basic)'),
        secret: secret('Token or password (basic; write-only)'),
        repositories: list('string', 'Repositories or prefixes ending in / this driver may run'),
        connection_id: n('AWS connection (ecr)')
      }
    }
  ),
  r(
    'PATCH',
    '/drivers/:id/registries/:rid',
    'Drivers',
    'admin',
    'write',
    'Change a private registry',
    {
      sensitive: true,
      notes: 'An empty or missing secret keeps the stored one. The host cannot change.',
      body: {
        kind: s('basic, ecr or none', { enum: ['basic', 'ecr', 'none'] }),
        username: s('User name (basic)'),
        secret: secret('Token or password (basic; write-only)'),
        repositories: list('string', 'Repositories or prefixes ending in /'),
        connection_id: n('AWS connection (ecr)')
      }
    }
  ),
  r(
    'DELETE',
    '/drivers/:id/registries/:rid',
    'Drivers',
    'admin',
    'write',
    'Remove a private registry',
    { sensitive: true }
  ),
  r(
    'POST',
    '/drivers/:id/registries/:rid/check',
    'Drivers',
    'admin',
    'write',
    'Sign in to a private registry now',
    {
      notes: 'Answers {result: ok | refused | unreachable | bad_answer}; stored as the last check.'
    }
  ),
  r(
    'PUT',
    '/environments/:envId/stack/image',
    'Stacks',
    'admin',
    'write',
    'Run a private image repository',
    {
      notes:
        'The repository must be on the Docker driver’s private-registry list (409 IMAGE_NOT_IN_REGISTRY_LIST); null or the Hub image = the Hub image. Nothing is deployed: the next promotion reads the version’s digest from that registry.',
      body: { image_repository: s('registry.example.com/group/app, or null') }
    }
  ),

  // ─── Docker stacks ──────────────────────────────────────────────────────────
  r(
    'GET',
    '/environments/:envId/stack',
    'Stacks',
    'owner',
    'read',
    'The environment’s Docker stack'
  ),
  r(
    'GET',
    '/environments/:envId/stack/settings',
    'Stacks',
    'owner',
    'read',
    'Stack settings (secrets shown as set)'
  ),
  r(
    'PUT',
    '/environments/:envId/stack/settings',
    'Stacks',
    'owner',
    'write',
    'Change stack settings',
    {
      body: {
        size: s('Stack size'),
        redis: s('Redis mode'),
        settings: o('Plain settings'),
        secrets: o('Sealed settings (write-only; omit or send •••••• to keep)', { secret: true })
      }
    }
  ),
  r('POST', '/environments/:envId/stack/restart', 'Stacks', 'owner', 'write', 'Restart the stack'),
  r('POST', '/environments/:envId/stack/apply', 'Stacks', 'owner', 'write', 'Apply the stack now', {
    body: {
      confirm: s('Type the environment key', { required: true }),
      outside_window_reason: s(
        'Admin on own session: start outside the deploy window (10–500 characters); never past a freeze or the checklist'
      )
    },
    sensitive: true
  }),
  r('POST', '/environments/:envId/stack/remove', 'Stacks', 'owner', 'write', 'Remove the stack', {
    sensitive: true
  }),
  r(
    'POST',
    '/environments/:envId/stack/check-name',
    'Stacks',
    'owner',
    'write',
    'Check whether the name serves'
  ),

  // ─── Database servers, databases, targets ───────────────────────────────────
  r(
    'GET',
    '/db-servers',
    'Databases',
    'admin',
    'read',
    'Database servers (no credentials; resource_id = a linked aws.rds_instance, azure.sql_server or azure.sql_database)'
  ),
  r('POST', '/db-servers', 'Databases', 'admin', 'write', 'Add a database server', {
    body: {
      name: s(),
      engine: s('mssql, pg, mysql, mariadb'),
      host: s(),
      port: n(),
      provision_mode: s('manual or admin', { enum: ['manual', 'admin'] }),
      admin_login: s(),
      admin_secret: secret('Admin password (admin mode)'),
      resource_id: n(
        'A managed aws.rds_instance, azure.sql_server or azure.sql_database: host and port come from it'
      )
    }
  }),
  r('PATCH', '/db-servers/:id', 'Databases', 'admin', 'write', 'Change a database server', {
    body: { name: s(), host: s(), port: n(), admin_secret: secret('New admin password') },
    sensitive: true
  }),
  r('DELETE', '/db-servers/:id', 'Databases', 'admin', 'write', 'Delete a database server', {
    sensitive: true
  }),
  r('POST', '/db-servers/:id/test', 'Databases', 'admin', 'write', 'Test the server login'),
  r(
    'GET',
    '/databases',
    'Databases',
    'admin',
    'read',
    'Databases the Hub made or adopted (no credentials)'
  ),
  r('GET', '/databases/:id', 'Databases', 'owner', 'read', 'One database (no credentials)'),
  r('POST', '/databases/adopt', 'Databases', 'admin', 'write', 'Adopt an existing database', {
    body: {
      server_id: n(),
      database_name: s(),
      environment_id: n(),
      connection: o('Login', { secret: true })
    }
  }),
  r('POST', '/databases/sqlite', 'Databases', 'admin', 'write', 'Record a new SQLite database'),
  r('PUT', '/databases/:id/connection', 'Databases', 'owner', 'write', 'Store the database login', {
    body: { login: s(), password: secret('Password') },
    sensitive: true
  }),
  r('POST', '/databases/:id/check', 'Databases', 'owner', 'write', 'Check the database now'),
  r('DELETE', '/databases/:id', 'Databases', 'admin', 'write', 'Forget a database record', {
    sensitive: true
  }),
  r(
    'PUT',
    '/environments/:envId/database',
    'Databases',
    'admin',
    'write',
    'Attach a database record',
    {
      body: { database_id: n(undefined, { required: true }) }
    }
  ),
  r(
    'DELETE',
    '/environments/:envId/database',
    'Databases',
    'admin',
    'write',
    'Detach the database record'
  ),
  r(
    'GET',
    '/targets',
    'Targets',
    'admin',
    'read',
    'GitLab and GitHub targets for new apps (tokens masked)'
  ),
  r('POST', '/targets', 'Targets', 'admin', 'write', 'Add a GitLab or GitHub target', {
    body: {
      kind: s('gitlab (default) or github', { enum: ['gitlab', 'github'] }),
      name: s(),
      api: s('GitLab API url'),
      group: s(),
      token: secret('GitLab token'),
      connection_id: n(
        'github: the GitHub connection repositories are made through. gitlab: a gitlab connection whose address and token the target uses instead of its own (no token or api then); null = its own token'
      ),
      config: o(
        'github: { template, visibility, deploy_workflow, source_branch, dns_mode automatic|manual|route53, dns_zone_resource_id?, wildcard_domain, edge_address, scheme, port, cert_note }'
      )
    }
  }),
  r('PATCH', '/targets/:id', 'Targets', 'admin', 'write', 'Change a target', {
    body: {
      name: s(),
      token: secret('New token (re-syncs created apps)'),
      connection_id: n(
        'gitlab: use this gitlab connection (null = stop, with a token of its own in the same request)'
      )
    },
    sensitive: true
  }),
  r('DELETE', '/targets/:id', 'Targets', 'admin', 'write', 'Delete a target', { sensitive: true }),
  r('POST', '/targets/:id/test', 'Targets', 'admin', 'write', 'Test the target token'),

  // ─── Creating apps ──────────────────────────────────────────────────────────
  r(
    'POST',
    '/apps/create/plan',
    'Creating apps',
    'admin',
    'plan',
    'Plan a new app (nothing is written)',
    {
      body: {
        key: s(undefined, { required: true }),
        name: s(undefined, { required: true }),
        owners: list('string'),
        first_admin: o('{ email, first_name?, last_name? }'),
        target_id: n(),
        version: s(),
        extensions: list('string'),
        signin: o('{ issuer, client_id, client_secret } — client_secret is write-only', {
          secret: true
        }),
        target: o('{ kind: gitlab | docker | shared | github, id }'),
        environments: list(
          'object',
          '{ key, hostname?, database: { server_id … } | { database_id }, providers?: [{ connection_id, type vercel.project | auth0.application | aws.route53_record | aws.rds_instance, fields? }] }'
        )
      },
      response: 'HubPlan'
    }
  ),
  r(
    'POST',
    '/apps/create',
    'Creating apps',
    'admin',
    'write',
    'Create the app (runs in the background)',
    {
      body: { plan_hash: s(), confirm: s() },
      sensitive: true,
      accepted: true
    }
  ),
  r(
    'GET',
    '/environments/:envId/creation',
    'Creating apps',
    'owner',
    'read',
    'The environment’s creation run',
    {
      response: 'HubRun'
    }
  ),
  r(
    'POST',
    '/environments/:envId/creation/retry',
    'Creating apps',
    'admin',
    'write',
    'Retry a failed creation',
    {
      accepted: true
    }
  ),
  r(
    'POST',
    '/environments/:envId/creation/check',
    'Creating apps',
    'owner',
    'write',
    'Check what the creation waits for'
  ),
  r(
    'POST',
    '/environments/:envId/creation/installed',
    'Creating apps',
    'owner',
    'write',
    'Say the deploy key is installed',
    {
      accepted: true
    }
  ),
  r(
    'POST',
    '/environments/:envId/creation/cancel',
    'Creating apps',
    'admin',
    'write',
    'Cancel a creation',
    {
      sensitive: true,
      accepted: true
    }
  ),

  // ─── Shared deployments and upgrades ────────────────────────────────────────
  r('GET', '/shared', 'Shared deployments', 'admin', 'read', 'Shared deployments', {
    response: 'HubShared[]'
  }),
  r(
    'GET',
    '/shared/:id',
    'Shared deployments',
    'admin',
    'read',
    'One shared deployment (secrets shown as set)'
  ),
  r(
    'POST',
    '/shared',
    'Shared deployments',
    'admin',
    'write',
    'Add a shared deployment (token answered once)',
    {
      body: {
        key: s(),
        name: s(),
        mode: s('docker or registered', { enum: ['docker', 'registered'] }),
        pool_budget: n()
      },
      sensitive: true
    }
  ),
  r('PATCH', '/shared/:id', 'Shared deployments', 'admin', 'write', 'Change a shared deployment', {
    body: { name: s(), pool_budget: n(), secrets: o('{ REDIS_URL } write-only', { secret: true }) }
  }),
  r(
    'POST',
    '/shared/:id/token',
    'Shared deployments',
    'admin',
    'write',
    'Rotate the deployment token (answered once)',
    {
      sensitive: true
    }
  ),
  r('DELETE', '/shared/:id', 'Shared deployments', 'admin', 'write', 'Delete a shared deployment', {
    sensitive: true
  }),
  r(
    'GET',
    '/shared/:id/upgrade/versions',
    'Shared deployments',
    'admin',
    'read',
    'Releases it can move to'
  ),
  r(
    'GET',
    '/shared/:id/status',
    'Shared deployments',
    'admin',
    'read',
    'Live status of the deployment'
  ),
  r(
    'GET',
    '/environments/:envId/app-key',
    'Shared deployments',
    'admin',
    'read',
    'The app key (mask + fingerprint only)'
  ),
  r(
    'PUT',
    '/environments/:envId/app-key',
    'Shared deployments',
    'admin',
    'write',
    'Store the app key',
    {
      body: { key: secret('ENCRYPTION_KEY, 64 hex characters') },
      sensitive: true
    }
  ),
  r(
    'POST',
    '/environments/:envId/place-shared',
    'Shared deployments',
    'admin',
    'write',
    'Place a new environment on a shared deployment',
    {
      body: { shared_deployment_id: n(undefined, { required: true }) },
      accepted: true
    }
  ),
  r(
    'POST',
    '/shared/:id/upgrade/plan',
    'Shared deployments',
    'admin',
    'plan',
    'Plan an upgrade or rollback',
    {
      body: {
        kind: s('upgrade or rollback', { enum: ['upgrade', 'rollback'], required: true }),
        version: s('x.y.z', { required: true })
      },
      response: 'HubPlan',
      notes: HEALS
    }
  ),
  r(
    'POST',
    '/shared/:id/upgrade',
    'Shared deployments',
    'admin',
    'write',
    'Start an upgrade or rollback',
    {
      body: {
        kind: s(),
        version: s(),
        plan_hash: s(),
        confirm: s(),
        overrides: list('string'),
        checklist_run_id: n(
          'The ticked pre-deploy checklist (an upgrade carrying production apps)'
        ),
        outside_window_reason: s(
          'Admin on own session: start outside the deploy window (10–500 characters); never past a freeze or the checklist'
        )
      },
      sensitive: true,
      accepted: true
    }
  ),
  r('GET', '/shared/:id/deploys', 'Shared deployments', 'admin', 'read', 'Upgrade runs', {
    notes: HEALS,
    response: 'HubRun[]'
  }),
  r('GET', '/shared-deploys/:id', 'Shared deployments', 'admin', 'read', 'One upgrade run', {
    notes: HEALS,
    response: 'HubRun'
  }),
  r(
    'POST',
    '/shared-deploys/:id/cancel',
    'Shared deployments',
    'admin',
    'write',
    'Cancel an upgrade run',
    {
      accepted: true
    }
  ),
  r(
    'GET',
    '/shared/:key/tenants',
    'Shared deployments',
    'machine',
    'read',
    'The tenant list a shared deployment reads (deployment bearer)'
  ),

  // ─── Moves ──────────────────────────────────────────────────────────────────
  r('POST', '/environments/:envId/move/plan', 'Moves', 'admin', 'plan', 'Plan a move', {
    body: {
      to: o('{ kind: shared, shared_deployment_id } or { kind: dedicated, placement_id }', {
        required: true
      })
    },
    response: 'HubPlan'
  }),
  r('POST', '/environments/:envId/move', 'Moves', 'admin', 'write', 'Start a move', {
    body: {
      to: o(undefined, { required: true }),
      plan_hash: s(undefined, { required: true }),
      confirm: s('The environment key, typed', { required: true }),
      checklist: o(),
      overrides: list('string'),
      checklist_run_id: n('The ticked pre-deploy checklist (production moves with one)'),
      outside_window_reason: s(
        'Admin on own session: start outside the deploy window (10–500 characters); never past a freeze or the checklist'
      )
    },
    sensitive: true,
    accepted: true
  }),
  r('GET', '/moves/:id', 'Moves', 'admin', 'read', 'One move run', {
    notes: HEALS,
    response: 'HubRun'
  }),
  r('GET', '/environments/:envId/moves', 'Moves', 'admin', 'read', 'Moves of an environment', {
    notes: HEALS,
    response: 'HubRun[]'
  }),
  r('POST', '/moves/:id/cancel', 'Moves', 'admin', 'write', 'Cancel (roll back) a move', {
    sensitive: true
  }),
  r('POST', '/moves/:id/resume', 'Moves', 'admin', 'write', 'Resume an interrupted move', {
    sensitive: true
  }),
  r(
    'POST',
    '/moves/:id/finish-stop-source',
    'Moves',
    'admin',
    'write',
    'Stop the source and finish',
    {
      sensitive: true
    }
  ),
  r(
    'POST',
    '/moves/:id/confirm-route',
    'Moves',
    'admin',
    'write',
    'Confirm a manual route change',
    {
      sensitive: true
    }
  ),
  r('POST', '/moves/:id/checklist', 'Moves', 'admin', 'write', 'Tick checklist items'),

  // ─── Sign-in through the Hub (/api/hub/signin) ──────────────────────────────
  r('GET', '/signin/settings', 'Sign-in', 'owner', 'read', 'Hub sign-in settings'),
  r('GET', '/signin/overview', 'Sign-in', 'owner', 'read', 'Who signed in where'),
  r(
    'POST',
    '/signin/keys/rotate',
    'Sign-in',
    'admin',
    'write',
    'Rotate the signing key (own browser session only)',
    {
      sensitive: true
    }
  ),
  r(
    'DELETE',
    '/signin/keys/:kid',
    'Sign-in',
    'admin',
    'write',
    'Remove a signing key (own browser session only)',
    {
      sensitive: true
    }
  ),
  r('PATCH', '/signin/apps/:id/mode', 'Sign-in', 'owner', 'write', 'Via Hub or direct', {
    body: { signin_mode: s(undefined, { enum: ['direct', 'hub'] }) }
  }),
  r(
    'GET',
    '/signin/environments/:envId/client',
    'Sign-in',
    'owner',
    'read',
    'The environment’s OpenID client (no secret)'
  ),
  r(
    'POST',
    '/signin/environments/:envId/client',
    'Sign-in',
    'owner',
    'write',
    'Make the client (secret answered once; browser session only)',
    {
      sensitive: true
    }
  ),
  r(
    'POST',
    '/signin/environments/:envId/client/rotate',
    'Sign-in',
    'owner',
    'write',
    'Rotate the client secret (answered once; browser session only)',
    {
      sensitive: true
    }
  ),
  r(
    'PATCH',
    '/signin/environments/:envId/client',
    'Sign-in',
    'owner',
    'write',
    'Change the client (redirect URIs)',
    {
      body: { redirect_uris: list('string') }
    }
  ),

  // ─── The Hub as OpenID provider (/api/hub/oidc) and app reports (/api/hub/app-link) ─────
  // Protocol routes: an app's server or a person's browser, never an API key or MCP.
  r(
    'GET',
    '/oidc/.well-known/openid-configuration',
    'OpenID provider',
    'public',
    'read',
    'OpenID discovery document'
  ),
  r('GET', '/oidc/jwks', 'OpenID provider', 'public', 'read', 'Published signing keys'),
  r(
    'GET',
    '/oidc/ping',
    'OpenID provider',
    'machine',
    'read',
    'Client credential probe (HTTP Basic)'
  ),
  r(
    'GET',
    '/oidc/authorize',
    'OpenID provider',
    'public',
    'read',
    'Authorization endpoint (the person’s browser)'
  ),
  r(
    'POST',
    '/oidc/token',
    'OpenID provider',
    'machine',
    'write',
    'Token endpoint (client credentials)'
  ),
  r('GET', '/oidc/logout', 'OpenID provider', 'public', 'read', 'End the Hub session'),
  r('POST', '/oidc/logout', 'OpenID provider', 'public', 'write', 'End the Hub session'),
  r(
    'POST',
    '/app-link/signins',
    'App link',
    'machine',
    'write',
    'An app reports who signed in (environment hub token)'
  ),
  r(
    'POST',
    '/app-link/switcher',
    'App link',
    'machine',
    'read',
    'An app asks for the person’s other apps (environment hub token)'
  ),
  // Fleet, uptime + SLO, drift alerts, audit timeline (routes/hub-fleet.ts).
  r('GET', '/fleet', 'Fleet', 'owner', 'read', 'Every app × environment the caller may see', {
    notes: 'Built from the Hub’s own tables (never calls an app); kept 30 s per viewer.'
  }),
  r(
    'GET',
    '/fleet/environments/:envId/uptime',
    'Fleet',
    'owner',
    'read',
    'One environment’s hourly uptime, recent failed probes and monthly reports',
    { query: { days: n('1–30, default 7') } }
  ),
  r('GET', '/fleet/alerts', 'Fleet', 'owner', 'read', 'Version drift alerts', {
    query: { state: s('open (default) or all', { enum: ['open', 'all'] }) }
  }),
  r('GET', '/fleet/reports', 'Fleet', 'owner', 'read', 'Stored monthly uptime reports'),
  r(
    'GET',
    '/fleet/settings',
    'Fleet',
    'admin',
    'read',
    'Drift rules, uptime targets, report switch'
  ),
  r(
    'PUT',
    '/fleet/settings',
    'Fleet',
    'admin',
    'write',
    'Save the drift rules and uptime targets',
    {
      body: {
        rules: list(
          'object',
          'Rules (id, kind behind_newest|pair_apart|stale_deploy, enabled, n, env_keys, from_key, to_key)'
        ),
        slo: o('{default_target, targets: {<environment id>: percent}}'),
        report_enabled: b('Send the monthly uptime report')
      }
    }
  ),
  r('GET', '/fleet/check', 'Fleet', 'admin', 'read', 'The last Check now: running, done or failed'),
  r(
    'POST',
    '/fleet/check',
    'Fleet',
    'admin',
    'write',
    'Probe every environment and evaluate the drift rules now',
    {
      accepted: true,
      notes: '409 CHECK_RUNNING while a check runs; poll GET /fleet/check.'
    }
  ),
  r('GET', '/audit', 'Audit', 'admin', 'read', 'The Hub audit timeline', {
    query: {
      app: n('App id'),
      environment: n('Environment id'),
      user: s('Person (user id)'),
      action: s(
        'A kind (promote, rollback, move, stack, keys, upgrade, creation, signin, database, config) or an exact action id'
      ),
      from: s('Date or ISO time'),
      to: s('Date (that whole day) or ISO time'),
      offset: n(),
      limit: n('1–200, default 50')
    }
  }),
  r('GET', '/audit.csv', 'Audit', 'admin', 'read', 'The Hub audit timeline as CSV (same filters)'),
  // ─── People and offboarding (routes/hub-people.ts) ──────────────────────────
  r('GET', '/people', 'People', 'admin', 'read', 'The people directory (who signed in where)', {
    query: { q: s('Name, email or app'), limit: n('1–200, default 50'), offset: n() },
    notes: 'Keys are opaque (u:<hub user id> | k:<sign-in row id>): an email never goes in a URL.'
  }),
  r(
    'GET',
    '/people/:key',
    'People',
    'admin',
    'read',
    'One person: where seen, exactly what the apps would be asked to suspend, offboard runs',
    { notes: 'identity_hash binds the offboard confirm.' }
  ),
  r(
    'GET',
    '/people/:key/access',
    'People',
    'admin',
    'read',
    'Ask every environment now which account and role the person holds there',
    { notes: 'By proven email and Entra id only; logged on the Hub and in each app.' }
  ),
  r('POST', '/people/:key/offboard', 'People', 'admin', 'write', 'Offboard everywhere', {
    sensitive: true,
    accepted: true,
    body: {
      confirm: s('The person’s first proven email (or the key)', { required: true }),
      identity_hash: s('The hash GET /people/:key answered', { required: true })
    },
    notes:
      '409 IDENTITY_CHANGED, OFFBOARD_RUNNING, OFFBOARD_SELF, IDENTITY_SHARED, LAST_HUB_ADMIN, NO_IDENTITY.'
  }),
  r('GET', '/offboards', 'People', 'admin', 'read', 'Offboard runs, newest first', {
    query: { limit: n('1–200, default 50') }
  }),
  r('GET', '/offboards/:id', 'People', 'admin', 'read', 'One offboard run with its results'),
  r(
    'POST',
    '/offboards/:id/retry',
    'People',
    'admin',
    'write',
    'Ask again the environments that did not finish',
    { sensitive: true, accepted: true }
  ),
  r(
    'POST',
    '/offboards/:id/lift',
    'People',
    'admin',
    'write',
    'Lift this run’s Hub sign-in block (reactivates the Hub account only if this run’s suspension is still the current one)',
    {
      sensitive: true,
      body: { confirm: s('The person’s first email (or the key)', { required: true }) }
    }
  ),
  // ─── Owner self-service (routes/hub-people.ts) ──────────────────────────────
  r(
    'GET',
    '/apps/:id/access',
    'Apps',
    'owner',
    'read',
    'What the caller may deploy on each environment (production rule, flags, switch)'
  ),
  r(
    'PUT',
    '/apps/:id/owner-policy',
    'Apps',
    'admin',
    'write',
    'Let the app’s owners deploy production too',
    { body: { owners_deploy_production: b('true = owners deploy production') } }
  ),
  r(
    'PUT',
    '/environments/:envId/production',
    'Apps',
    'admin',
    'write',
    'Mark an environment production, not production, or auto',
    { body: { production: b('true | false | null (auto)') } }
  ),
  // ─── Capacity (routes/hub-capacity.ts) ──────────────────────────────────────
  r('GET', '/capacity', 'Capacity', 'admin', 'read', 'Capacity overview with a daily trend', {
    query: { days: n('1–31, default 30') }
  }),
  r(
    'GET',
    '/capacity/environments/:envId',
    'Capacity',
    'admin',
    'read',
    'Hourly capacity trend and latest figures of one environment',
    { query: { days: n('1–31, default 30') } }
  ),
  r(
    'GET',
    '/capacity/shared/:id',
    'Capacity',
    'admin',
    'read',
    'Hourly capacity trend and latest figures of one shared deployment',
    { query: { days: n('1–31, default 30') } }
  ),
  r(
    'POST',
    '/capacity/sample',
    'Capacity',
    'admin',
    'write',
    'Take a capacity sample now (the 15-minute job, on demand)',
    { notes: 'Reads every shared deployment and linked environment; writes only capacity samples.' }
  ),
  r('GET', '/capacity/settings', 'Capacity', 'admin', 'read', 'Move-advice thresholds'),
  r(
    'PUT',
    '/capacity/settings',
    'Capacity',
    'admin',
    'write',
    'Change the move-advice thresholds',
    {
      body: {
        fits: n('Thresholds the advisor judges by'),
        outgrew: n(),
        most_share: n(),
        min_samples: n()
      }
    }
  ),
  r('GET', '/capacity/limits/:envId', 'Capacity', 'admin', 'read', 'Limits set on an environment'),
  r(
    'PUT',
    '/capacity/limits/:envId',
    'Capacity',
    'admin',
    'write',
    'Set or clear an environment’s limits',
    {
      body: {
        requests_per_minute: n('null = no limit'),
        jobs: n('null = no limit'),
        storage_mb: n('null = no limit')
      },
      notes:
        '409 MOVE_OPEN while a move holds the environment. A shared deployment re-reads its tenant list after a change.'
    }
  ),
  r('GET', '/capacity/advice', 'Capacity', 'admin', 'read', 'Suggested moves, with plan links'),
  r(
    'POST',
    '/capacity/rebalance/plan',
    'Capacity',
    'admin',
    'plan',
    'Plan a rebalance across shared deployments',
    { body: { shared_ids: list('integer'), max_moves: n() } }
  ),
  r(
    'POST',
    '/capacity/rebalances',
    'Capacity',
    'admin',
    'write',
    'Start a rebalance (a series of normal moves inside a quiet window)',
    {
      body: {
        shared_ids: list('integer', 'Shared deployments in scope'),
        moves: list('object', 'The planned moves'),
        window: o('Quiet window the moves run in'),
        confirm: s('Type rebalance', { required: true })
      },
      sensitive: true,
      accepted: true
    }
  ),
  r('GET', '/capacity/rebalances', 'Capacity', 'admin', 'read', 'Rebalances, newest first'),
  r('GET', '/capacity/rebalances/:id', 'Capacity', 'admin', 'read', 'One rebalance'),
  r(
    'POST',
    '/capacity/rebalances/:id/cancel',
    'Capacity',
    'admin',
    'write',
    'Cancel a rebalance (stops before its next move)'
  ),
  // ─── Scaling (routes/hub-scale.ts) ──────────────────────────────────────────
  r('GET', '/scale', 'Scaling', 'admin', 'read', 'Every Docker stack the Hub scales, per role'),
  r(
    'GET',
    '/scale/targets/:kind/:id',
    'Scaling',
    'admin',
    'read',
    'One stack: replicas running and kept per role, rules, recent runs and connections now',
    { notes: 'kind = environment (a dedicated stack) or shared (a shared deployment).' }
  ),
  r(
    'POST',
    '/scale/targets/:kind/:id/plan',
    'Scaling',
    'admin',
    'plan',
    'Plan a change of replicas or limits (connection math, blockers, steps)',
    {
      body: {
        roles: list('object', '[{role, replicas?, cpus?, memory_mb?}] — only what changes')
      }
    }
  ),
  r(
    'POST',
    '/scale/targets/:kind/:id/runs',
    'Scaling',
    'admin',
    'write',
    'Start a planned change (bound to its plan_hash)',
    {
      sensitive: true,
      accepted: true,
      body: {
        roles: { ...list('object', 'The same changes as the plan'), required: true },
        plan_hash: s('The plan the person read', { required: true }),
        confirm: s('The environment or deployment key, where the plan asks for it')
      },
      notes:
        'Production environments and shared deployments ask for the typed key. Needs Hub agent 0.2.4 (AGENT_TOO_OLD otherwise).'
    }
  ),
  r(
    'PUT',
    '/scale/targets/:kind/:id/roles/:role',
    'Scaling',
    'admin',
    'write',
    'Pin a role to manual, or set / clear its autoscaling rule',
    {
      body: {
        pinned: b('true = autoscaling leaves this role alone'),
        resume: b('true = lift the pause the rule put itself in after repeated failures'),
        auto: o(
          'The rule: enabled, min, max, metrics [{metric, out_above, in_below}], sustain, sustain_in, cooldown_out_min, cooldown_in_min, step_every_min, step, schedules [{days, from, to, zone, min}]; null clears it'
        )
      }
    }
  ),
  r('GET', '/scale/runs', 'Scaling', 'admin', 'read', 'Scaling runs and skipped decisions', {
    query: { kind: s('environment or shared'), id: n('The stack'), limit: n('1–200') }
  }),
  r('GET', '/scale/runs/:id', 'Scaling', 'admin', 'read', 'One scaling run'),
  r(
    'POST',
    '/scale/runs/:id/cancel',
    'Scaling',
    'admin',
    'write',
    'Stop a run before its next step (a realtime scale-in drains one replica a step)'
  ),
  r(
    'GET',
    '/scale/db-servers',
    'Scaling',
    'admin',
    'read',
    'Database servers with their connection limit and what the Hub stacks may open there'
  ),
  r(
    'PUT',
    '/scale/db-servers/:id',
    'Scaling',
    'admin',
    'write',
    'Set a database server’s connection limit (null = unknown)',
    { body: { max_connections: n('The server’s max connections, 1–1,000,000; null clears it') } }
  ),
  // ─── Data care: backups, drills, refreshes (routes/hub-data.ts) ─────────────
  r(
    'GET',
    '/data/environments',
    'Data care',
    'admin',
    'read',
    'Every environment with its backup policy, last backup, last drill and open run'
  ),
  r(
    'GET',
    '/environments/:envId/data',
    'Data care',
    'admin',
    'read',
    'Data care of one environment: policy (secrets masked), last backup seen, checklist, newest runs'
  ),
  r(
    'PUT',
    '/environments/:envId/data/policy',
    'Data care',
    'admin',
    'write',
    'Save the backup policy',
    {
      body: {
        target_secret: secret('Write-only access secret of an S3 files target; never answered back')
      },
      notes:
        'Send only the policy fields to change; the rest keep their stored values. Answered with secrets masked.'
    }
  ),
  r(
    'POST',
    '/environments/:envId/data/refresh/plan',
    'Data care',
    'admin',
    'plan',
    'Plan a refresh (copy another environment’s data over this one)',
    {
      body: {
        source_env_id: n('The environment to copy from', { required: true }),
        transfer_path: s('Optional transfer path'),
        at: s(
          'Instant refresh on Neon only: branch from the source as it was at this time (ISO UTC)'
        )
      },
      notes:
        'The plan says how the copy is made: `method` neon_branch (instant: a Neon branch of the source, then a switch) or copy (BACKUP / RESTORE), and `method_reason` why an instant refresh did not apply.'
    }
  ),
  r(
    'POST',
    '/environments/:envId/data/restore/plan',
    'Data care',
    'admin',
    'plan',
    'Plan a point-in-time restore of this environment’s database (a Neon branch at that time, or an RDS restore into a new instance)',
    { body: { at: s('The time to restore to (ISO UTC)', { required: true }) } }
  ),
  r(
    'POST',
    '/environments/:envId/data/restore',
    'Data care',
    'admin',
    'write',
    'Start a point-in-time restore planned with restore/plan (switches the environment to the restored copy; answers 202 with the run id)',
    {
      sensitive: true,
      accepted: true,
      body: {
        at: s('The time to restore to (ISO UTC)', { required: true }),
        plan_hash: s('The plan_hash from restore/plan', { required: true }),
        confirm: s('Type the environment key', { required: true }),
        reason: s('Why (required for production, at least 8 characters)')
      }
    }
  ),
  r(
    'POST',
    '/data/runs/:id/retire',
    'Data care',
    'admin',
    'write',
    'Remove the old copy of an instant refresh or a restore now (ends its rollback window)',
    {
      body: { confirm: s('Type the environment key', { required: true }) },
      sensitive: true
    }
  ),
  r(
    'POST',
    '/environments/:envId/data/backup',
    'Data care',
    'admin',
    'write',
    'Start a database backup of this environment (answers 202 with the run id)'
  ),
  r(
    'POST',
    '/environments/:envId/data/files-backup',
    'Data care',
    'admin',
    'write',
    'Start a files backup of this environment (answers 202 with the run id)'
  ),
  r(
    'POST',
    '/environments/:envId/data/drill',
    'Data care',
    'admin',
    'write',
    'Start a restore drill into a scratch database (answers 202 with the run id)'
  ),
  r(
    'POST',
    '/environments/:envId/data/backup-seen',
    'Data care',
    'admin',
    'write',
    'Record a backup taken outside the Hub (answers 201)',
    {
      body: { at: s('When the backup was taken (ISO time)'), note: s('Optional note') }
    }
  ),
  r(
    'POST',
    '/environments/:envId/data/refresh',
    'Data care',
    'admin',
    'write',
    'Start a refresh planned with refresh/plan (copies another environment’s data over this one)',
    {
      sensitive: true,
      body: { plan_hash: s('The plan_hash from refresh/plan', { required: true }) }
    }
  ),
  r(
    'POST',
    '/environments/:envId/data/rehearsal',
    'Data care',
    'admin',
    'write',
    'Start a move rehearsal on a shared deployment (refused while a move is open)',
    {
      body: { shared_id: n('The shared deployment to rehearse on', { required: true }) }
    }
  ),
  r(
    'GET',
    '/environments/:envId/data/runs',
    'Data care',
    'admin',
    'read',
    'Data runs of an environment, newest first',
    { query: { kind: s('Comma list of run kinds'), limit: n('Default 50') } }
  ),
  r('GET', '/data/runs/:id', 'Data care', 'admin', 'read', 'One data run with its plan and log'),
  r(
    'POST',
    '/data/runs/:id/resume',
    'Data care',
    'admin',
    'write',
    'Resume an interrupted refresh, restore or rollback',
    { accepted: true, notes: 'Any other kind of run answers 409 NOT_RESUMABLE.' }
  ),
  r(
    'POST',
    '/data/runs/:id/rollback',
    'Data care',
    'admin',
    'write',
    'Roll a refresh or a restore back, within its rollback window',
    {
      body: {
        confirm: s('Typed confirmation: the database (refresh) or the environment key (restore)', {
          required: true
        })
      },
      sensitive: true,
      accepted: true
    }
  ),
  r(
    'POST',
    '/data/runs/:id/abandon',
    'Data care',
    'admin',
    'write',
    'Give up on an interrupted run or a failed refresh',
    {
      body: { confirm: s('Typed confirmation the run asks for', { required: true }) },
      sensitive: true
    }
  ),
  r(
    'GET',
    '/data/switches',
    'Data care',
    'admin',
    'read',
    'The switches that allow refreshes, drills, rehearsals and restores (all off by default)'
  ),
  r(
    'PUT',
    '/data/switches',
    'Data care',
    'admin',
    'write',
    'Turn refreshes, drills, rehearsals and restores on or off',
    {
      body: {
        refresh_enabled: b(),
        drill_enabled: b(),
        rehearsal_enabled: b(),
        restore_enabled: b(),
        failover_enabled: b('Standbys, failovers and failover drills')
      },
      sensitive: true
    }
  ),
  r(
    'PUT',
    '/environments/:envId/data/refresh-target',
    'Data care',
    'admin',
    'write',
    'Allow or forbid refreshes to write over an environment',
    {
      body: {
        on: b('true | false'),
        confirm: s('Type <app>/<environment> when turning it on')
      },
      sensitive: true,
      notes: 'Refused for anything that counts as production (PRODUCTION_TARGET).'
    }
  ),
  // ─── Failover (routes/hub-failover.ts, hubx idea 13) ────────────────────────
  r(
    'GET',
    '/environments/:envId/failover',
    'Failover',
    'admin',
    'read',
    'An environment’s standby, its runs, its names and the locations a standby may use'
  ),
  r(
    'POST',
    '/environments/:envId/failover/standby/plan',
    'Failover',
    'admin',
    'plan',
    'Plan a standby in a second deploy location (or a re-seed after a failover)',
    {
      body: {
        driver_id: n('The standby location’s Docker driver'),
        stack: s('Standby stack name (default: the primary’s)'),
        lower_ttl: n('TTL (s) for the environment’s names; null = leave them'),
        drill_every_days: n('Drill reminder cadence (7–365); null = none'),
        reseed: b('Re-seed the old side after a failover')
      }
    }
  ),
  r(
    'POST',
    '/environments/:envId/failover/standby',
    'Failover',
    'admin',
    'write',
    'Set up (or re-seed) the standby: stack at 0 replicas, a database replica, short TTLs',
    {
      body: {
        driver_id: n('As planned'),
        stack: s('As planned'),
        lower_ttl: n('As planned'),
        drill_every_days: n('As planned'),
        reseed: b('As planned'),
        plan_hash: s('The plan’s hash', { required: true }),
        confirm: s('The environment key', { required: true })
      },
      accepted: true,
      sensitive: true
    }
  ),
  r(
    'POST',
    '/environments/:envId/failover/standby/remove/plan',
    'Failover',
    'admin',
    'plan',
    'Plan removing the standby'
  ),
  r(
    'POST',
    '/environments/:envId/failover/standby/remove',
    'Failover',
    'admin',
    'write',
    'Remove the standby (its stack, its replica, its placement)',
    {
      body: {
        plan_hash: s('The plan’s hash', { required: true }),
        confirm: s('The environment key', { required: true })
      },
      accepted: true,
      sensitive: true
    }
  ),
  r(
    'PUT',
    '/environments/:envId/failover/drill-schedule',
    'Failover',
    'admin',
    'write',
    'Set how often a failover drill is due (the reminder)',
    { body: { drill_every_days: n('7–365, or null for no reminder') } }
  ),
  r(
    'POST',
    '/environments/:envId/failover/plan',
    'Failover',
    'admin',
    'plan',
    'Plan a failover (or a drill): data-loss window, downtime, DNS TTL, checks',
    {
      body: {
        primary_gone: b('The primary location is lost and cannot be fenced'),
        drill: b('A drill (non-production only)')
      }
    }
  ),
  r(
    'POST',
    '/environments/:envId/failover',
    'Failover',
    'admin',
    'write',
    'Fail the environment over to its standby (fence, promote, switch, names, smoke)',
    {
      body: {
        plan_hash: s('The plan’s hash', { required: true }),
        confirm: s('The environment key', { required: true }),
        primary_gone: b('As planned'),
        gone_confirm: s('“the primary is gone” when primary_gone'),
        reason: s('Why the primary is gone (8+ characters; own browser session only)'),
        drill: b('As planned')
      },
      accepted: true,
      sensitive: true,
      notes:
        'The primary is fenced first; a primary that cannot be fenced stops the run (FENCE_UNPROVEN) unless primary_gone was planned and typed.'
    }
  ),
  r(
    'PUT',
    '/environments/:envId/failover/schedule',
    'Failover',
    'admin',
    'write',
    'Schedule a planned failover (a switch back) for a time in a window',
    {
      body: {
        at: s('UTC time, a minute to 90 days ahead', { required: true }),
        confirm: s('The environment key', { required: true })
      },
      sensitive: true
    }
  ),
  r(
    'DELETE',
    '/environments/:envId/failover/schedule',
    'Failover',
    'admin',
    'write',
    'Cancel a scheduled failover'
  ),
  r(
    'POST',
    '/failover/runs/:id/resume',
    'Failover',
    'admin',
    'write',
    'Resume a standby, removal or failover run that stopped',
    {
      body: {
        primary_gone: b('Take the “primary is gone” path at the fence (never on a drill)'),
        gone_confirm: s('“the primary is gone”'),
        reason: s('Why the primary is gone (8+ characters, kept with the run)'),
        accept_loss: b('Promote although the replica did not prove it caught up'),
        loss_confirm: s('“promote anyway”'),
        accept_loss_minutes: n(
          'Minutes of writes accepted to lose (1+); refused when the measured lag is more'
        ),
        accept_unknown_loss: b(
          'Accept a loss the Hub cannot measure (replication stopped, no figure)'
        )
      },
      accepted: true,
      sensitive: true,
      notes:
        'Planned again first (PLAN_CHANGED before the promote). primary_gone and accept_loss need an administrator on their own browser session (403 OWN_SESSION_ONLY).'
    }
  ),
  r(
    'POST',
    '/environments/:envId/failover/old-database/remove/plan',
    'Failover',
    'admin',
    'plan',
    'Plan deleting the database a failover left on the old side (its cost shows)'
  ),
  r(
    'POST',
    '/environments/:envId/failover/old-database/remove',
    'Failover',
    'admin',
    'write',
    'Delete the database a failover left behind (protection off, final snapshot)',
    {
      body: {
        plan_hash: s('The plan’s hash', { required: true }),
        confirm: s('The environment key', { required: true })
      },
      accepted: true,
      sensitive: true
    }
  ),
  r(
    'POST',
    '/failover/runs/:id/abandon',
    'Failover',
    'admin',
    'write',
    'Abandon a failover stopped before its promote: the primary comes back, maintenance is lifted',
    {
      body: { confirm: s('The environment key', { required: true }) },
      accepted: true,
      sensitive: true,
      notes: 'A run past its promote, lock-out or switch answers 409 NOT_ABANDONABLE.'
    }
  ),
  // ─── Config promotion (routes/hub-config.ts, idea 30) ───────────────────────
  r(
    'GET',
    '/config/switch',
    'Config promotion',
    'admin',
    'read',
    'Whether config promotion is on here (off by default until tried on a staging pair)'
  ),
  r(
    'PUT',
    '/config/switch',
    'Config promotion',
    'admin',
    'write',
    'Turn config promotion on or off (off refuses new plans and applies; check and undo stay allowed)',
    { body: { config_promotion: b('On or off') }, sensitive: true }
  ),
  r(
    'GET',
    '/config/groups',
    'Config promotion',
    'admin',
    'read',
    'What can be promoted, as groups of config tables'
  ),
  r(
    'GET',
    '/apps/:id/config-promotions',
    'Config promotion',
    'admin',
    'read',
    'The app’s newest config promotions (50)',
    { notes: HEALS }
  ),
  r(
    'POST',
    '/apps/:id/config-promotions/plan',
    'Config promotion',
    'admin',
    'plan',
    'Plan moving configuration from one environment of the app to another (field diff, plan hash)',
    {
      body: {
        source_env_id: n('Environment the configuration comes from', { required: true }),
        target_env_id: n('Environment it goes to', { required: true }),
        groups: list('string', 'flows | payload_templates | managed_procedures | roles | settings'),
        deletes: b(
          'Also remove rows the source no longer has (default false: add and change only)'
        ),
        allow_cascade: b('Let removals take rows of other tables with them')
      },
      notes:
        'Reads a snapshot from the source app and has the target app plan it over their links: rows matched by name / key, references remapped (409 ROW_UNMATCHED / REF_UNMAPPED with items), secrets and what the target keeps never travel. 409 MOVE_OPEN while a move of the target is open.'
    }
  ),
  r(
    'GET',
    '/config-promotions/:id',
    'Config promotion',
    'admin',
    'read',
    'One config promotion with its plan',
    {
      notes: HEALS
    }
  ),
  r(
    'POST',
    '/config-promotions/:id/apply',
    'Config promotion',
    'admin',
    'write',
    'Apply a planned config promotion (bound to its plan hash)',
    {
      sensitive: true,
      body: {
        plan_hash: s('The plan_hash of the plan', { required: true }),
        confirm: s('Production: type the target environment key'),
        overwrite_prod_changes: b('Overwrite changes made on the target, not from promotion'),
        checklist_run_id: n('The production pre-deploy checklist ticked for this promotion'),
        outside_window_reason: s(
          'An administrator on their own session: start outside the deploy window (10–500 characters)'
        )
      },
      notes:
        'Freezes, deploy windows and the checklist are judged under the environment lock (action config_promote). 409 STALE when either side moved since the plan, FROZEN, OUTSIDE_WINDOW, CHECKLIST_*, MOVE_OPEN, PROD_ONLY_CHANGES, CONFIG_PROMOTION_RUNNING; 400 CONFIRM_REQUIRED on production; a lost answer leaves the promotion `interrupted` (502 INTERRUPTED) — check it with /check.'
    }
  ),
  r(
    'POST',
    '/config-promotions/:id/check',
    'Config promotion',
    'admin',
    'write',
    'Ask the target what it did with an interrupted promotion (by its run key) and record it'
  ),
  r(
    'POST',
    '/config-promotions/:id/undo/plan',
    'Config promotion',
    'admin',
    'plan',
    'Preview undoing an applied config promotion (restores the target’s pre-apply restore point)'
  ),
  r(
    'POST',
    '/config-promotions/:id/undo',
    'Config promotion',
    'admin',
    'write',
    'Undo the newest applied config promotion of an environment (bound to the undo preview’s hash)',
    {
      sensitive: true,
      body: {
        plan_hash: s('The plan_hash of the undo preview', { required: true }),
        confirm: s('Type the target environment key', { required: true }),
        overwrite_prod_changes: b('Overwrite changes made on the target since')
      },
      notes:
        'An administrator on their own session only (403 UNDO_ADMIN_SESSION_ONLY). Puts back exactly the rows the promotion wrote (409 STALE when any changed since, NOT_NEWEST when a newer promotion wrote there). Never stopped by a freeze or a deploy window; refused while a move is open.'
    }
  ),
  // ─── Releases: trains, schedules, freezes, rollback rules, notes (routes/hub-releases.ts) ─
  r(
    'GET',
    '/releases/overview',
    'Releases',
    'owner',
    'read',
    'Trains, schedules, freeze windows, rollback rules and watches for the apps the caller may see'
  ),
  r(
    'POST',
    '/apps/:id/trains/check',
    'Releases',
    'owner',
    'write',
    'Check a release train: its steps, the first step’s plan and any freeze on now',
    {
      notes: 'Changes nothing, but a POST that is not a /plan route needs hub:write.',
      body: {
        version: s('x.y.z', { required: true }),
        steps: list(
          'object',
          'Environments in order: environment_id, soak_minutes, min_readiness, max_hold_minutes'
        )
      }
    }
  ),
  r(
    'POST',
    '/apps/:id/trains',
    'Releases',
    'admin',
    'write',
    'Start a release train (a promotion through environments in order)',
    {
      body: {
        version: s('x.y.z', { required: true }),
        steps: list(
          'object',
          'Environments in order: environment_id, soak_minutes, min_readiness, max_hold_minutes'
        ),
        confirm: s('Type the app key', { required: true })
      },
      sensitive: true
    }
  ),
  r('GET', '/trains/:id', 'Releases', 'owner', 'read', 'One release train'),
  r('POST', '/trains/:id/skip', 'Releases', 'admin', 'write', 'Skip a step of a running train', {
    body: { step: n('Step index, from 0', { required: true }) },
    sensitive: true
  }),
  r('POST', '/trains/:id/abort', 'Releases', 'admin', 'write', 'Abort a running train', {
    sensitive: true
  }),
  r(
    'POST',
    '/schedules',
    'Releases',
    'admin',
    'write',
    'Schedule a promotion or a train for a later time',
    {
      body: {
        kind: s('promote or train', { enum: ['promote', 'train'], required: true }),
        app_id: n('', { required: true }),
        environment_id: n('A promote’s environment'),
        version: s('x.y.z'),
        run_at: s('ISO time, at most 90 days ahead', { required: true }),
        on_freeze: s('wait or fail', { enum: ['wait', 'fail'] }),
        steps: list('object', 'A train’s steps'),
        confirm: s('Type the environment key (promote) or app key (train)', { required: true })
      },
      sensitive: true
    }
  ),
  r(
    'POST',
    '/schedules/:id/cancel',
    'Releases',
    'admin',
    'write',
    'Cancel a scheduled promotion or train',
    { notes: '409 NOT_CANCELLABLE once it started, failed or was cancelled.' }
  ),
  r('POST', '/freezes', 'Releases', 'admin', 'write', 'Create a freeze window', {
    body: {
      name: s('At most 120 characters', { required: true }),
      app_id: n('null = every app'),
      recurrence: s('none or month_end', { enum: ['none', 'month_end'] }),
      starts_at: s('ISO time (recurrence none)'),
      ends_at: s('ISO time (recurrence none)'),
      days_before: n('0–10 (month_end)'),
      days_after: n('0–10 (month_end)'),
      time_zone: s('(month_end)')
    }
  }),
  r('PATCH', '/freezes/:id', 'Releases', 'admin', 'write', 'Change a freeze window', {
    notes: 'Send the whole window again: it is validated and stored as a whole.'
  }),
  r('DELETE', '/freezes/:id', 'Releases', 'admin', 'write', 'Delete a freeze window'),
  r(
    'GET',
    '/environments/:envId/freeze',
    'Releases',
    'owner',
    'read',
    'The freeze on now for the environment’s app, or null'
  ),
  r(
    'GET',
    '/environments/:envId/rollback-rule',
    'Releases',
    'owner',
    'read',
    'The environment’s automatic rollback rule and its recent watches'
  ),
  r(
    'PUT',
    '/environments/:envId/rollback-rule',
    'Releases',
    'admin',
    'write',
    'Set the automatic rollback rule',
    {
      body: {
        enabled: b(),
        window_minutes: n('5–1440, default 30'),
        max_error_pct: n('More than 0, at most 100'),
        min_requests: n('Default 50'),
        max_crashes: n('1–50'),
        min_readiness: n('1–100')
      },
      notes: 'At least one threshold (5xx rate, crashes or readiness) is required.'
    }
  ),
  r(
    'DELETE',
    '/environments/:envId/rollback-rule',
    'Releases',
    'admin',
    'write',
    'Delete the automatic rollback rule'
  ),
  r(
    'POST',
    '/environments/:envId/release-notes',
    'Releases',
    'owner',
    'write',
    'Preview what promoting or rolling back a version would change',
    {
      body: {
        kind: s('promote or rollback', { enum: ['promote', 'rollback'], required: true }),
        version: s('x.y.z', { required: true })
      },
      notes: 'Reads GitLab only; stores nothing. A POST that is not a /plan route needs hub:write.'
    }
  ),
  r(
    'GET',
    '/deploys/:id/release-notes',
    'Releases',
    'owner',
    'read',
    'Stored release notes of a promotion or rollback'
  ),
  r(
    'POST',
    '/deploys/:id/release-notes',
    'Releases',
    'owner',
    'write',
    'Work out and store the release notes of a run that has none',
    { notes: 'Only promotions and rollbacks have notes (409 NOT_A_PROMOTION otherwise).' }
  ),
  // ─── Changes: calendar, deploy windows, pre-deploy checklists (routes/hub-changes.ts) ──
  r(
    'GET',
    '/calendar',
    'Changes',
    'owner',
    'read',
    'Change calendar: promotions, schedules, trains, moves, upgrades, freezes, deploy windows and planned maintenance in a range',
    {
      query: {
        from: s('ISO time (default 7 days ago)'),
        to: s('ISO time (default 35 days ahead); at most 100 days after from'),
        app_id: n('One app')
      }
    }
  ),
  r('GET', '/calendar.ics', 'Changes', 'owner', 'read', 'The change calendar as iCalendar', {
    query: {
      app_id: n('One app'),
      owner: s('A person’s apps (an owner may name only themself)')
    },
    notes: 'The last 30 days and the next 180; deploy windows are left out. A download, not a feed.'
  }),
  r('POST', '/calendar/entries', 'Changes', 'admin', 'write', 'Add planned maintenance or a note', {
    body: {
      title: s('At most 200 characters', { required: true }),
      kind: s('maintenance or note', { enum: ['maintenance', 'note'] }),
      app_id: n('null = every app'),
      environment_id: n(),
      starts_at: s('ISO time', { required: true }),
      ends_at: s('ISO time'),
      description: s('At most 1000 characters')
    }
  }),
  r('PATCH', '/calendar/entries/:id', 'Changes', 'admin', 'write', 'Change a calendar entry', {
    notes: 'Send the whole entry again. Entries another Hub feature writes are its own (404 here).'
  }),
  r('DELETE', '/calendar/entries/:id', 'Changes', 'admin', 'write', 'Delete a calendar entry'),
  r(
    'GET',
    '/changes/overview',
    'Changes',
    'owner',
    'read',
    'Deploy windows (open or closed per environment), checklist items and checklists waiting for ticks'
  ),
  r('POST', '/deploy-windows', 'Changes', 'admin', 'write', 'Create a deploy window', {
    body: {
      name: s('At most 120 characters', { required: true }),
      app_id: n('null = every app without its own'),
      env_scope: s('production or all', { enum: ['production', 'all'] }),
      recurrence: s('weekly or none (one extra window)', { enum: ['weekly', 'none'] }),
      ranges: list('object', 'weekly: {days: 1 (Mon)–7 (Sun), from: HH:MM, to: HH:MM}'),
      time_zone: s('IANA zone the ranges are read in, e.g. America/New_York'),
      starts_at: s('ISO time (none)'),
      ends_at: s('ISO time (none)'),
      enabled: b()
    },
    notes: 'Promotions and Apply now outside every governing window answer 409 OUTSIDE_WINDOW.'
  }),
  r('PATCH', '/deploy-windows/:id', 'Changes', 'admin', 'write', 'Change a deploy window', {
    notes: 'Send the whole window again: it is validated and stored as a whole.'
  }),
  r('DELETE', '/deploy-windows/:id', 'Changes', 'admin', 'write', 'Delete a deploy window'),
  r(
    'GET',
    '/environments/:envId/deploy-window',
    'Changes',
    'owner',
    'read',
    'Whether a deploy window is open for the environment now, and the next opening'
  ),
  r(
    'GET',
    '/shared/:id/deploy-window',
    'Changes',
    'admin',
    'read',
    'Whether the Hub-wide deploy windows let the shared deployment be upgraded now'
  ),
  r(
    'POST',
    '/environments/:envId/promote/queue',
    'Changes',
    'admin',
    'write',
    'Queue a promotion for the next deploy window (a scheduled promotion)',
    {
      body: {
        version: s('x.y.z', { required: true }),
        confirm: s('Type the environment key', { required: true })
      },
      sensitive: true,
      notes: '409 WINDOW_OPEN when a window is open now; NO_WINDOW_SOON when none opens in 2 weeks.'
    }
  ),
  r('POST', '/checklist-items', 'Changes', 'admin', 'write', 'Add a pre-deploy checklist item', {
    body: {
      app_id: n('', { required: true }),
      environment_id: n('null = every production environment of the app'),
      text: s('At most 500 characters', { required: true }),
      help: s('At most 1000 characters'),
      required: b('Default true'),
      tick_by: s('admin, owner or people', { enum: ['admin', 'owner', 'people'] }),
      tick_people: list('string', 'User ids (tick_by people)'),
      actions: list('string', 'promote, move, upgrade (default all three)'),
      position: n('Order')
    }
  }),
  r('PATCH', '/checklist-items/:id', 'Changes', 'admin', 'write', 'Change a checklist item', {
    notes: 'Send the whole item again. Ticks already given are kept (by item id).'
  }),
  r('DELETE', '/checklist-items/:id', 'Changes', 'admin', 'write', 'Archive a checklist item'),
  r(
    'GET',
    '/environments/:envId/checklist',
    'Changes',
    'owner',
    'read',
    'The pre-deploy checklist a production promotion or move of the environment needs, and the open one',
    {
      query: {
        action: s('promote or move', { enum: ['promote', 'move'] }),
        version: s('x.y.z (promote)')
      }
    }
  ),
  r(
    'POST',
    '/environments/:envId/checklist-runs',
    'Changes',
    'owner',
    'write',
    'Open the pre-deploy checklist for one promotion or move',
    {
      body: {
        action: s('promote or move', { enum: ['promote', 'move'] }),
        version: s('x.y.z (promote)')
      },
      notes: 'Answers the open one when it exists. Send its id as checklist_run_id with the start.'
    }
  ),
  r(
    'GET',
    '/shared/:id/checklist',
    'Changes',
    'admin',
    'read',
    'The pre-deploy checklist an upgrade of a shared deployment needs (its production apps)',
    { query: { version: s('x.y.z', { required: true }) } }
  ),
  r(
    'POST',
    '/shared/:id/checklist-runs',
    'Changes',
    'admin',
    'write',
    'Open the pre-deploy checklist for one shared deployment upgrade',
    { body: { version: s('x.y.z', { required: true }) } }
  ),
  r('GET', '/checklist-runs/:id', 'Changes', 'owner', 'read', 'One checklist with its ticks', {
    notes: 'Admins, owners of an app on it, and the people an item names may read it.'
  }),
  r('POST', '/checklist-runs/:id/tick', 'Changes', 'owner', 'write', 'Tick or untick one item', {
    body: {
      key: s('<item id>@<environment id>', { required: true }),
      ticked: b('Default true'),
      note: s('At most 500 characters')
    },
    notes: 'Only who the item allows (admins, the app’s owners, or the people it names).'
  }),
  r('POST', '/checklist-runs/:id/void', 'Changes', 'owner', 'write', 'Set an open checklist aside'),
  r(
    'GET',
    '/deploys/:id/checklist',
    'Changes',
    'owner',
    'read',
    'The checklist a past promotion started with, or null'
  ),
  // ─── App templates (routes/hub-templates.ts) ────────────────────────────────
  r('GET', '/templates', 'Templates', 'admin', 'read', 'The template library (never the bundles)', {
    query: { archived: s('1 = archived templates') }
  }),
  r('GET', '/templates/:id', 'Templates', 'admin', 'read', 'One template'),
  r(
    'GET',
    '/templates/:id/bundle',
    'Templates',
    'admin',
    'read',
    'Download a template’s stored package (app blueprint JSON)'
  ),
  r('POST', '/templates', 'Templates', 'admin', 'write', 'Upload a template', {
    body: {
      bundle: o('The blueprint bundle', { required: true }),
      name: s(),
      description: s(),
      version: s()
    }
  }),
  r(
    'PATCH',
    '/templates/:id',
    'Templates',
    'admin',
    'write',
    'Rename, describe or archive a template',
    {
      body: { name: s(), description: s(), archived: b() }
    }
  ),
  r('DELETE', '/templates/:id', 'Templates', 'admin', 'write', 'Delete a template', {
    notes: '409 TEMPLATE_IN_USE while a creation used it; answers 204.'
  }),
  // ─── Operations: issues, storage, secrets (routes/hub-ops.ts) ───────────────
  r(
    'GET',
    '/ops/issues',
    'Operations',
    'owner',
    'read',
    'Issue and crash groups across environments (owners: their apps only)',
    {
      query: {
        app_id: n(),
        environment_id: n(),
        kind: s('crash or server', { enum: ['crash', 'server'] }),
        severity: s(),
        status: s('open or resolved', { enum: ['open', 'resolved'] }),
        multi: b('Only signatures seen in more than one environment'),
        q: s('Search text, at most 200 characters')
      }
    }
  ),
  r(
    'GET',
    '/ops/issues/reads',
    'Operations',
    'owner',
    'read',
    'When each environment’s issues were last read'
  ),
  r(
    'GET',
    '/ops/issues/:sig',
    'Operations',
    'owner',
    'read',
    'One issue signature, per environment it was seen in'
  ),
  r(
    'POST',
    '/ops/collect',
    'Operations',
    'admin',
    'write',
    'Read issues, file usage and driver storage from every environment now',
    { accepted: true, notes: '409 COLLECT_RUNNING while another collection holds the lease.' }
  ),
  r(
    'GET',
    '/ops/storage',
    'Operations',
    'owner',
    'read',
    'Storage overview: drivers (administrators only) and environments (owners: their apps)'
  ),
  r(
    'GET',
    '/drivers/:id/storage',
    'Operations',
    'admin',
    'read',
    'A Docker driver’s last storage reading'
  ),
  r(
    'POST',
    '/drivers/:id/storage/check',
    'Operations',
    'admin',
    'write',
    'Read the driver’s storage from its agent now',
    { notes: '404 when the driver is not a Docker driver.' }
  ),
  r(
    'GET',
    '/secrets',
    'Secrets',
    'admin',
    'read',
    'Inventory of the secrets the Hub holds (state, age, check result; never values) and rotation policies'
  ),
  r(
    'GET',
    '/secrets/history',
    'Secrets',
    'admin',
    'read',
    'Rotation history of one secret (no values)',
    { query: { ref: s('Secret reference, e.g. hub_token:12', { required: true }) } }
  ),
  r(
    'PUT',
    '/secrets/policies/:kind',
    'Secrets',
    'admin',
    'write',
    'Set how often a kind of secret is rotated and when to remind',
    { body: { every_days: n('null = no schedule'), remind_days: n('Days before due') } }
  ),
  r(
    'POST',
    '/secrets/rotate',
    'Secrets',
    'admin',
    'write',
    'Rotate a Docker environment’s hub token and apply it',
    {
      body: {
        ref: s('hub_token:<environment id>', { required: true }),
        confirm: s('Type the environment key', { required: true }),
        outside_window_reason: s(
          'Admin on own session: start outside the deploy window (10–500 characters); never past a freeze or the checklist'
        )
      },
      sensitive: true,
      accepted: true,
      notes: 'The answer names the deploy that delivers the new token, never the token.'
    }
  ),
  r(
    'POST',
    '/secrets/rotated',
    'Secrets',
    'admin',
    'write',
    'Record that a secret was rotated elsewhere',
    {
      body: { ref: s('Secret reference', { required: true }) },
      notes: '409 NOT_ROTATED when the secret has not changed since it was last seen.'
    }
  ),
  r('POST', '/secrets/check', 'Secrets', 'admin', 'write', 'Run a secret’s readiness check now', {
    body: { ref: s('Secret reference', { required: true }) }
  }),
  // ─── Insight: usage, dependency map, health score, digest, Ask (routes/hub-insight.ts) ──
  r('GET', '/insight/health', 'Insight', 'owner', 'read', 'Health score per environment', {
    query: { app: n('Only this app') },
    notes:
      '0–100 from uptime, error rate, drift, open issues, readiness, backup age and secret age (Hub figures only); kept 60 s per viewer.'
  }),
  r('GET', '/insight/usage', 'Insight', 'owner', 'read', 'Usage counts per environment', {
    query: { app: n('Only this app'), days: n('7–400, default 90') },
    notes:
      'Counts only (people per day and week, adoption, busiest screens), completed days, rounded down to 5; nothing under the privacy floor of at least 5 people.'
  }),
  r('GET', '/insight/dependencies', 'Insight', 'owner', 'read', 'The dependency map', {
    query: { app: n('Only this app') },
    notes: 'Hosts only — never a path, a query or a credential.'
  }),
  r('GET', '/insight/impact', 'Insight', 'owner', 'read', 'Who depends on one dependency', {
    query: { node: s('A node id from /insight/dependencies', { required: true }) }
  }),
  r(
    'GET',
    '/insight/settings',
    'Insight',
    'admin',
    'read',
    'Health weights, privacy floor, digest'
  ),
  r('PUT', '/insight/settings', 'Insight', 'admin', 'write', 'Save the insight settings', {
    body: {
      weights: o('{uptime, errors, drift, issues, readiness, backups, secrets}: 0–10 each'),
      usage: o('{floor: 5–100}'),
      digest: o('{enabled}')
    }
  }),
  r('GET', '/insight/collect', 'Insight', 'admin', 'read', 'The last Collect now'),
  r(
    'POST',
    '/insight/collect',
    'Insight',
    'admin',
    'write',
    'Read every environment’s usage and dependencies now',
    { accepted: true, notes: '409 COLLECT_RUNNING while one runs; poll GET /insight/collect.' }
  ),
  r('GET', '/insight/digest/me', 'Insight', 'owner', 'read', 'Your weekly digest switch'),
  r('PUT', '/insight/digest/me', 'Insight', 'owner', 'write', 'Turn your weekly digest on or off', {
    body: { enabled: b('Send me the weekly digest') }
  }),
  r('GET', '/insight/digest/preview', 'Insight', 'owner', 'read', 'Your digest as it would go out'),
  r('POST', '/insight/ask', 'Insight', 'owner', 'write', 'Ask the Hub a question (read-only)', {
    body: {
      question: s('Your question (≤ 4,000 characters)'),
      messages: list('object', 'Or the conversation so far: [{role user|assistant, content}]')
    },
    notes:
      'Answers from read-only tools that call the Hub back as you (admins: every app; owners: their own) and cite the records used. Never changes anything. Only in a person’s own browser session: named API keys, connected apps, assistants, phone tokens, View-as and run-as keys get 403 ASK_OWN_SESSION.'
  }),
  // ─── Incidents, on-call, status pages (routes/hub-incidents.ts, hub-status-public.ts) ───
  r('GET', '/incidents', 'Incidents', 'owner', 'read', 'Incidents (owners: their apps)', {
    query: { status: s('open or resolved', { enum: ['open', 'resolved'] }), app_id: n() }
  }),
  r(
    'GET',
    '/incidents/:id',
    'Incidents',
    'owner',
    'read',
    'One incident: timeline, banner per environment, freeze, page and escalation'
  ),
  r('POST', '/apps/:id/incidents', 'Incidents', 'admin', 'write', 'Open an incident', {
    body: {
      title: s('What is wrong (at most 200 characters)', { required: true }),
      severity: s('sev1, sev2 or sev3', { enum: ['sev1', 'sev2', 'sev3'] }),
      environment_id: n('One environment of the app (empty = the app)'),
      summary: s('Internal summary'),
      banner_text: s('Plain text every person of the app sees (at most 280 characters)'),
      freeze: b('Freeze deploys for the app (default true)'),
      page: b('Page on-call (default true)')
    },
    notes:
      'Freezes deploys (409 FROZEN on promote / apply / upgrade / move; a rollback stays allowed), sets the banner over the hub link and pages on-call.'
  }),
  r('PATCH', '/incidents/:id', 'Incidents', 'admin', 'write', 'Change title, severity or summary', {
    body: { title: s(), severity: s('sev1, sev2 or sev3'), summary: s() }
  }),
  r('POST', '/incidents/:id/notes', 'Incidents', 'admin', 'write', 'Add a note to the timeline', {
    body: { text: s('At most 2000 characters', { required: true }) }
  }),
  r(
    'PUT',
    '/incidents/:id/banner',
    'Incidents',
    'admin',
    'write',
    'Set or remove the status banner in the app',
    { body: { text: s('Plain text, at most 280 characters; empty removes it') } }
  ),
  r(
    'POST',
    '/incidents/:id/freeze',
    'Incidents',
    'admin',
    'write',
    'Freeze deploys again, or lift the incident’s freeze early',
    { body: { on: b('true = freeze, false = lift') }, sensitive: true }
  ),
  r(
    'POST',
    '/incidents/:id/acknowledge',
    'Incidents',
    'owner',
    'write',
    'Acknowledge the incident’s page (stops the escalation)',
    { notes: 'Also open to the people the page was sent to.' }
  ),
  r(
    'POST',
    '/incidents/:id/resolve',
    'Incidents',
    'admin',
    'write',
    'Resolve: lift the freeze, remove the banner, close the pages',
    { body: { note: s('What fixed it') } }
  ),
  r(
    'POST',
    '/incidents/:id/postmortem/draft',
    'Incidents',
    'admin',
    'write',
    'Draft the post-mortem timeline from deploys, alerts, errors, moves and uptime',
    {
      body: { replace: b('Replace a post-mortem that exists') },
      notes: '409 POSTMORTEM_EXISTS unless replace is true.'
    }
  ),
  r(
    'PUT',
    '/incidents/:id/postmortem',
    'Incidents',
    'admin',
    'write',
    'Save the edited post-mortem',
    {
      body: { postmortem: o('The document', { required: true }) }
    }
  ),
  r('GET', '/incidents/:id/postmortem.md', 'Incidents', 'owner', 'read', 'Post-mortem as Markdown'),
  r('GET', '/incidents/:id/postmortem.pdf', 'Incidents', 'owner', 'read', 'Post-mortem as PDF', {
    notes: '503 when the server has no Chromium and no render peer.'
  }),
  // ─── Runbooks + incident copilot (routes/hub-runbooks.ts) ───
  r(
    'GET',
    '/runbooks',
    'Runbooks',
    'admin',
    'read',
    'Every runbook (built-ins + defined) and the actions',
    {
      response: '{runbooks, actions}'
    }
  ),
  r('GET', '/runbooks/actions', 'Runbooks', 'owner', 'read', 'The actions a runbook step may use'),
  r('POST', '/runbooks', 'Runbooks', 'admin', 'write', 'Define a runbook', {
    body: {
      key: s('lower-case-key (not builtin-…)', { required: true }),
      name: s('Name', { required: true }),
      description: s(),
      app_id: n('One app (empty = every app)'),
      environment_id: n('One environment of that app (empty = any)'),
      params: list(
        'object',
        'Typed parameters: {name, label, type int|text|choice|version, required, min, max, options, default}'
      ),
      steps: list('object', 'Steps: {action, args (a value or {param}), on_fail stop|continue}'),
      audience: list('string', 'admins, owners, on_call'),
      approval: b('A second person approves each run'),
      cooldown_minutes: n('Minutes between starts on one environment (default 5)'),
      max_per_hour: n('Starts per hour on one environment (default 6)'),
      enabled: b()
    },
    notes:
      'Steps are actions the Hub already performs (restart, Apply now, rollback, scale, freeze, banner, smoke, hub token rotation, clear caches, resume a data run, wait) — never a shell or SQL step.'
  }),
  r('PUT', '/runbooks/:key', 'Runbooks', 'admin', 'write', 'Change a defined runbook', {
    body: { rev: n('The revision you edited', { required: true }) },
    notes:
      'Same body as POST. 409 RUNBOOK_STALE when someone saved it since; built-ins are read-only (409 RUNBOOK_BUILTIN).'
  }),
  r('DELETE', '/runbooks/:key', 'Runbooks', 'admin', 'write', 'Delete a defined runbook'),
  r(
    'GET',
    '/environments/:envId/runbooks',
    'Runbooks',
    'owner',
    'read',
    'The runbooks for one environment',
    {
      notes:
        'Admins, the app’s owners and the person on call for the app now; each says whether the caller may run it.'
    }
  ),
  r(
    'POST',
    '/environments/:envId/runbooks/:key/plan',
    'Runbooks',
    'owner',
    'plan',
    'Plan a runbook on one environment',
    {
      body: {
        params: o('Parameter values'),
        incident_id: n('The incident it is started from')
      },
      notes:
        'Resolves every step as you ("previous version" → a version), says which steps you may not run, blockers, approval, cooldown, plan_hash and the key to type.'
    }
  ),
  r(
    'POST',
    '/environments/:envId/runbooks/:key/runs',
    'Runbooks',
    'owner',
    'write',
    'Start (or ask approval for) a runbook',
    {
      body: {
        params: o('Parameter values'),
        incident_id: n('The incident it is started from'),
        plan_hash: s('plan_hash of the plan shown', { required: true }),
        confirm: s('The environment key', { required: true })
      },
      sensitive: true,
      notes:
        'Re-planned at start (409 STALE_PLAN). Every step runs through its action’s own Hub route as you, so freezes, deploy windows, open moves and checklists refuse it there. A runbook with approval answers 202 awaiting_approval.'
    }
  ),
  r(
    'GET',
    '/environments/:envId/runbook-runs',
    'Runbooks',
    'owner',
    'read',
    'Runbook runs on one environment',
    {
      notes: HEALS
    }
  ),
  r(
    'GET',
    '/runbook-runs',
    'Runbooks',
    'owner',
    'read',
    'Recent runbook runs (owners: their apps)',
    {
      query: { status: s('One status') },
      notes: HEALS
    }
  ),
  r('GET', '/runbook-runs/:id', 'Runbooks', 'owner', 'read', 'One runbook run with every step', {
    notes: HEALS
  }),
  r(
    'GET',
    '/incidents/:id/runbook-runs',
    'Runbooks',
    'owner',
    'read',
    'Runbooks run from an incident'
  ),
  r('POST', '/runbook-runs/:id/approve', 'Runbooks', 'owner', 'write', 'Approve a runbook run', {
    body: { note: s() },
    notes: 'Someone in the audience who may run every step, never the requester (403 APPROVE_OWN).'
  }),
  r(
    'POST',
    '/runbook-runs/:id/decline',
    'Runbooks',
    'owner',
    'write',
    'Decline (or withdraw your own request)',
    {
      body: { note: s() }
    }
  ),
  r(
    'POST',
    '/runbook-runs/:id/start',
    'Runbooks',
    'owner',
    'write',
    'Start an approved run (the requester)',
    {
      body: { confirm: s('The environment key', { required: true }) },
      sensitive: true,
      notes: 'Within 60 minutes of the approval; re-planned (409 APPROVAL_STALE when it moved).'
    }
  ),
  r(
    'POST',
    '/runbook-runs/:id/resume/plan',
    'Runbooks',
    'owner',
    'plan',
    'What Resume would run, as you (steps left, blockers, plan_hash)',
    {
      notes:
        'Refused NOT_RESUMABLE, RESUME_EXPIRED (2 hours after it stopped) or RESUME_STALE (the runbook was edited).'
    }
  ),
  r(
    'POST',
    '/runbook-runs/:id/resume',
    'Runbooks',
    'owner',
    'write',
    'Resume an interrupted or failed run',
    {
      body: {
        confirm: s('The environment key', { required: true }),
        plan_hash: s('plan_hash of the resume plan shown', { required: true })
      },
      sensitive: true,
      notes:
        'Every check a start has (switched off, cooldown and hourly cap, steps you may not run). A runbook with approval goes back to awaiting_approval for a fresh approval.'
    }
  ),
  r(
    'POST',
    '/runbook-runs/:id/cancel',
    'Runbooks',
    'owner',
    'write',
    'Cancel a run (or a request)',
    {
      notes:
        'Also closes a failed or interrupted run. A deploy or scale a step already started goes on by itself.'
    }
  ),
  r(
    'POST',
    '/environments/:envId/caches/clear',
    'Runbooks',
    'owner',
    'write',
    'Ask the environment to drop its cached configuration',
    {
      notes:
        'At most once a minute per environment (429 CACHES_RECENTLY_CLEARED). Over the hub link (app 0.3.226 or later); 409 CACHES_TOO_OLD / CACHES_NO_LINK, 502 when the app did not answer.'
    }
  ),
  r(
    'GET',
    '/incidents/:id/likely-cause',
    'Incidents',
    'owner',
    'read',
    'Likely cause: what changed before the incident, scored',
    {
      notes:
        'Deterministic: deploys, rollbacks, shared upgrades, config promotions, moves, scale runs, resource changes and drift, certificate / DNS trouble, failing connections, new error groups, capacity spikes, failed smoke runs in the 6 hours before. Suggestions are proposals only.'
    }
  ),
  r(
    'POST',
    '/incidents/:id/likely-cause/summary',
    'Incidents',
    'owner',
    'write',
    'AI summary of the likely cause (labelled)',
    {
      notes:
        'Optional, read-only (no tools). Only in a person’s own browser session (403 ASK_OWN_SESSION); 503 AI_NOT_CONFIGURED when AI is off.'
    }
  ),
  r(
    'GET',
    '/on-call',
    'On-call',
    'owner',
    'read',
    'Rotas, who is on call now, upcoming shifts, overrides and pages',
    { notes: 'People on a rota see that rota and the pages sent to them.' }
  ),
  r('GET', '/on-call/people', 'On-call', 'admin', 'read', 'Hub accounts a rota may name'),
  r('PUT', '/apps/:id/on-call', 'On-call', 'admin', 'write', 'Set the app’s weekly on-call rota', {
    body: {
      enabled: b(),
      people: list('string', 'Hub account ids, in rota order'),
      time_zone: s('IANA zone of the hand-over'),
      handover_weekday: n('0 = Sunday … 6 = Saturday'),
      handover_time: s('HH:MM'),
      starts_on: s('ISO time the first person starts'),
      escalate_minutes: n('1–240'),
      steps: list('string', 'on_call, next, owners, admins (on_call first)')
    }
  }),
  r(
    'POST',
    '/apps/:id/on-call/overrides',
    'On-call',
    'admin',
    'write',
    'Put someone on call instead of the rota for a time range',
    {
      body: {
        user_id: s('Hub account id', { required: true }),
        starts_at: s('ISO time', { required: true }),
        ends_at: s('ISO time', { required: true }),
        note: s()
      }
    }
  ),
  r('DELETE', '/on-call/overrides/:id', 'On-call', 'admin', 'write', 'Remove an override'),
  r(
    'POST',
    '/pages/:id/acknowledge',
    'On-call',
    'owner',
    'write',
    'Acknowledge a page (stops its escalation)',
    { notes: 'Also open to the people the page was sent to.' }
  ),
  r(
    'GET',
    '/status-pages',
    'Status pages',
    'owner',
    'read',
    'Status pages (administrators: all; anyone signed in: the internal ones)'
  ),
  r(
    'GET',
    '/status-pages/:id/view',
    'Status pages',
    'owner',
    'read',
    'What a status page says now (internal pages: anyone signed in)'
  ),
  r('POST', '/status-pages', 'Status pages', 'admin', 'write', 'Create a status page', {
    body: {
      name: s('Title on the page', { required: true }),
      audience: s('public (token link) or internal (signed-in people)', {
        enum: ['public', 'internal']
      }),
      app_ids: list('integer', 'Apps on the page: null or absent = every app, [] = none'),
      expires_in_days: n('Public link lifetime, 1–366 (default 90)')
    },
    notes: 'A public page answers its token once; only its SHA-256 is stored.'
  }),
  r('PATCH', '/status-pages/:id', 'Status pages', 'admin', 'write', 'Rename or change the apps', {
    body: { name: s(), app_ids: list('integer') }
  }),
  r(
    'POST',
    '/status-pages/:id/rotate',
    'Status pages',
    'admin',
    'write',
    'Replace a public page’s link (the old one stops working)',
    { body: { expires_in_days: n('1–366 (default 90)') }, sensitive: true }
  ),
  r('DELETE', '/status-pages/:id', 'Status pages', 'admin', 'write', 'Delete a status page', {
    sensitive: true
  }),
  r(
    'GET',
    '/status-page/:token',
    'Status pages',
    'public',
    'read',
    'The public status page (HTML; ?format=json for JSON)',
    {
      notes:
        'No sign-in: the token is the credential. Rate-limited; a wrong, expired or replaced token answers 404. No hostnames, versions or error text.'
    }
  ),
  // ─── Verification: smoke checks, extension versions (routes/hub-verify.ts) ──────────
  r(
    'GET',
    '/verify/smoke',
    'Verification',
    'owner',
    'read',
    'Smoke check suites and the last run per environment the caller may see'
  ),
  r(
    'GET',
    '/environments/:envId/smoke',
    'Verification',
    'owner',
    'read',
    'An environment’s smoke checks and its recent runs'
  ),
  r(
    'PUT',
    '/environments/:envId/smoke',
    'Verification',
    'admin',
    'write',
    'Save an environment’s post-deploy smoke checks',
    {
      body: {
        enabled: b('false switches the suite off'),
        on_fail: s('notify or rollback', { enum: ['notify', 'rollback'] }),
        settle_seconds: n('0–600, wait after a deploy finished (default 30)'),
        checks: list(
          'object',
          'Up to 20: kind http|read|query, name, path (http: on the environment; read: /api/…), slug + params (query), expect_status, contains (http), min_rows/max_rows, max_ms'
        )
      },
      notes:
        'rollback makes a failed run after a promotion a breach for the environment’s automatic rollback rule; without an enabled rule the people are only told.'
    }
  ),
  r(
    'DELETE',
    '/environments/:envId/smoke',
    'Verification',
    'admin',
    'write',
    'Remove an environment’s smoke checks'
  ),
  r(
    'POST',
    '/environments/:envId/smoke/run',
    'Verification',
    'admin',
    'write',
    'Run an environment’s smoke checks now',
    { accepted: true, notes: '409 NO_SUITE when the environment has none.' }
  ),
  r('GET', '/smoke-runs/:id', 'Verification', 'owner', 'read', 'One smoke run, check by check'),
  // ─── Browser journeys (routes/hub-verify-journeys.ts) ────────────────────────────
  r(
    'GET',
    '/verify/journeys',
    'Verification',
    'owner',
    'read',
    'Every browser journey the caller may see, with its trend (pass rate, times, last 30 runs)'
  ),
  r(
    'GET',
    '/environments/:envId/journeys',
    'Verification',
    'owner',
    'read',
    'An environment’s browser journeys, their trends and recent runs'
  ),
  r(
    'POST',
    '/environments/:envId/journeys',
    'Verification',
    'admin',
    'write',
    'Add a browser journey to an environment',
    {
      body: {
        name: s('Up to 120 characters', { required: true }),
        steps: list(
          'object',
          'Up to 25: kind goto|sign_in|click|fill|submit|wait_text|expect_text|expect_url|screenshot with path, target {by role|text|label, role, name}, value, text, absent, match, label, timeout_ms'
        ),
        enabled: b('false switches the journey off'),
        viewport: s('desktop or phone', { enum: ['desktop', 'phone'] }),
        max_seconds: n('10–120, the whole run’s time limit (default 60)'),
        after_deploys: b('Run after every deploy, move and shared upgrade (default true)'),
        settle_seconds: n('0–600, wait after a deploy finished (default 30)'),
        schedule_minutes: n('5–1440, also run every N minutes; empty = no schedule'),
        on_fail: s('After a deploy: notify or rollback', { enum: ['notify', 'rollback'] }),
        alert: s('Scheduled failures: notify, page or incident', {
          enum: ['notify', 'page', 'incident']
        }),
        alert_after: n('1–10 failed scheduled runs in a row before the alert (default 2)'),
        writes_allowed: b('Production only: allow fill and submit steps'),
        writes_reason: s('Why (at least 10 characters) when writes_allowed')
      },
      notes:
        '409 JOURNEY_LIMIT past 5 per environment; 409 JOURNEY_WRITES_ON_PRODUCTION for a fill or submit step on production without writes_allowed; 409 JOURNEY_SCHEDULE_FULL when the Hub cannot keep the schedule.'
    }
  ),
  r('PUT', '/journeys/:id', 'Verification', 'admin', 'write', 'Save a browser journey', {
    notes: 'Same body as adding one; the whole journey is replaced.'
  }),
  r(
    'DELETE',
    '/journeys/:id',
    'Verification',
    'admin',
    'write',
    'Remove a browser journey with its runs and pictures'
  ),
  r('POST', '/journeys/:id/run', 'Verification', 'admin', 'write', 'Run a browser journey now', {
    accepted: true,
    notes:
      'Runs where this Hub has a browser with Chromium’s sandbox (or HUB_JOURNEYS_UNSANDBOXED=on); otherwise the run is settled unverified (JOURNEY_SANDBOX_UNAVAILABLE). 409 JOURNEY_RUN_BUSY while one is waiting or running.'
  }),
  r(
    'GET',
    '/journeys/:id/runs',
    'Verification',
    'owner',
    'read',
    'A browser journey’s recent runs',
    {
      query: { limit: n('At most 200 (default 30)') }
    }
  ),
  r(
    'GET',
    '/journey-runs/:id',
    'Verification',
    'owner',
    'read',
    'One browser journey run, step by step'
  ),
  r(
    'GET',
    '/journey-runs/:id/screenshots/:n',
    'Verification',
    'owner',
    'read',
    'One picture a browser journey run kept (image/jpeg)'
  ),
  r(
    'GET',
    '/verify/extensions',
    'Verification',
    'owner',
    'read',
    'Which extension each environment runs (version, build, pin) and which are behind'
  ),
  r(
    'POST',
    '/verify/extensions/refresh',
    'Verification',
    'admin',
    'write',
    'Read every environment’s extensions and pins now',
    {
      body: {
        app_id: n(
          'One app only (read in the request); without it every app, in the background (202)'
        )
      }
    }
  ),
  r(
    'POST',
    '/environments/:envId/extensions/:extId/plan',
    'Verification',
    'admin',
    'plan',
    'What promoting one extension into an environment would do',
    {
      body: {
        from_env_id: n('Take the pin of this environment (default: the one before it)'),
        pin: s('Or this pin: <repository>@sha256:<64 hex>')
      }
    }
  ),
  r(
    'POST',
    '/environments/:envId/extensions/:extId/promote',
    'Verification',
    'admin',
    'write',
    'Promote one extension into an environment on its own',
    {
      body: {
        from_env_id: n('Take the pin of this environment (default: the one before it)'),
        pin: s('Or this pin: <repository>@sha256:<64 hex>'),
        confirm: s('Type the environment key', { required: true })
      },
      sensitive: true,
      notes:
        'Docker: the pin is written inside the promotion lock as part of Apply now (202, a normal Hub deploy) and put back when the deploy fails. GitLab: the pin file extensions/<id>.pin beside the driver’s pin file is committed under the promotion and branch locks, a deploy record (kind extension) is written and the repository pipeline is watched (202). Refused for an extension the app neither lists nor runs (UNKNOWN_EXTENSION), on a shared deployment (EXTENSION_ON_SHARED), while a move or creation is open (MOVE_OPEN, CREATION_OPEN), in a freeze (FROZEN) or while the environment deploys (LOCKED).'
    }
  ),
  // ─── Hosts and regions (routes/hub-placement.ts) ────────────────────────────
  r(
    'GET',
    '/placement',
    'Hosts',
    'admin',
    'read',
    'Regions, their Docker hosts and what runs there',
    {
      notes: 'Also the hosts in no region and the environments with no placement yet.'
    }
  ),
  r('GET', '/regions', 'Hosts', 'admin', 'read', 'Regions (groups of Docker hosts)'),
  r('POST', '/regions', 'Hosts', 'admin', 'write', 'Make a region', {
    body: {
      key: s('Lower-case key', { required: true }),
      name: s('Name', { required: true }),
      note: s(),
      cost_percent: n('Cost factor for chargeback, 1–1000 (100 = the rates as set)'),
      position: n()
    }
  }),
  r('PATCH', '/regions/:id', 'Hosts', 'admin', 'write', 'Change a region (its key stays)', {
    body: { name: s(), note: s(), cost_percent: n(), position: n() }
  }),
  r('DELETE', '/regions/:id', 'Hosts', 'admin', 'write', 'Delete a region (its hosts stay)'),
  r(
    'PUT',
    '/placement/hosts/:driverId',
    'Hosts',
    'admin',
    'write',
    'Put a Docker host in a region',
    {
      body: { region_id: n('A region, or null for none'), label: s('Shown beside the host name') }
    }
  ),
  r(
    'POST',
    '/placement/environments/:envId/place',
    'Hosts',
    'admin',
    'write',
    'Run an environment that has no placement on a Docker host',
    {
      body: {
        driver_id: n('The Docker host', { required: true }),
        stack: s('The swarm stack name', { required: true })
      },
      notes:
        'Only for an environment with no placement yet (409 ALREADY_PLACED: move it instead, kind between_stacks), 409 MOVE_OPEN while a move holds it. Makes the stack placement; deploy it with Apply now.'
    }
  ),
  // ─── Cost chargeback (routes/hub-placement.ts) ──────────────────────────────
  r(
    'GET',
    '/chargeback',
    'Costs',
    'admin',
    'read',
    'Rough monthly cost per app, department and owner'
  ),
  r(
    'GET',
    '/chargeback.csv',
    'Costs',
    'admin',
    'read',
    'The cost report as CSV (one line per environment)',
    {
      notes:
        'Every text cell is formula-safe. Logged. Ends with an Outside spend section (billed by provider cost feeds, per app and provider) when any feed has rows.'
    }
  ),
  r('GET', '/chargeback/settings', 'Costs', 'admin', 'read', 'Rates, currency and window'),
  r(
    'PUT',
    '/chargeback/settings',
    'Costs',
    'admin',
    'write',
    'Set the rates, currency and window',
    {
      body: {
        currency: s('Three-letter code'),
        rates: o(
          'cpu_core_month, memory_gb_month, storage_gb_month, database_gb_month, environment_month'
        ),
        window_days: n('7–31')
      }
    }
  ),
  r(
    'PUT',
    '/chargeback/apps/:appId',
    'Costs',
    'admin',
    'write',
    'Set an app’s department and cost centre',
    {
      body: { department: s(), cost_center: s() }
    }
  ),
  // ─── Federation (routes/hub-placement.ts) ───────────────────────────────────
  r(
    'GET',
    '/federation/self',
    'Federation',
    'owner',
    'read',
    'This Hub and the caller’s Hub scope',
    {
      notes:
        'Another Hub asks this with its key: product, version, how the caller signed in and the key’s Hub scope. Nothing else.'
    }
  ),
  r('GET', '/federation/peers', 'Federation', 'admin', 'read', 'Other Hubs this Hub reads'),
  r(
    'POST',
    '/federation/peers',
    'Federation',
    'admin',
    'write',
    'Register another Hub (read only)',
    {
      body: {
        name: s('Name', { required: true }),
        base_url: s('Its https origin', { required: true }),
        token: secret('An API key of that Hub with hub:read only; answered masked'),
        enabled: b()
      },
      sensitive: true,
      notes:
        'The key is checked on the other Hub first (GET /api/hub/federation/self): a key with hub:write is refused (PEER_KEY_TOO_WIDE).'
    }
  ),
  r(
    'PATCH',
    '/federation/peers/:id',
    'Federation',
    'admin',
    'write',
    'Change another Hub’s record',
    {
      body: { name: s(), base_url: s(), token: secret('Answered masked'), enabled: b() },
      sensitive: true,
      notes: 'A new address needs the key again (TOKEN_REQUIRED).'
    }
  ),
  r('DELETE', '/federation/peers/:id', 'Federation', 'admin', 'write', 'Forget another Hub'),
  r('POST', '/federation/peers/:id/check', 'Federation', 'admin', 'write', 'Read another Hub now', {
    notes: 'Two GETs on the other Hub; records the outcome.'
  }),
  r(
    'GET',
    '/federation/fleet',
    'Federation',
    'admin',
    'read',
    'Apps of the other Hubs, read only',
    {
      query: { fresh: s('1 = read every Hub now (else cached 60 s)') }
    }
  ),
  // ─── Security (routes/hub-security.ts) ──────────────────────────────────────
  r(
    'GET',
    '/security/overview',
    'Security',
    'owner',
    'read',
    'Security counts for the caller’s apps'
  ),
  r(
    'GET',
    '/security/settings',
    'Security',
    'admin',
    'read',
    'Scanner endpoint, longest break-glass, TLS watch',
    {
      notes: 'The scanner token is answered masked.'
    }
  ),
  r('PUT', '/security/settings', 'Security', 'admin', 'write', 'Save the security settings', {
    sensitive: true,
    body: {
      scanner_url: s('Scanner endpoint (https); empty = no scanner, no outbound call'),
      scanner_token: secret('Bearer the Hub sends to the scanner; the mask keeps the stored one'),
      break_glass_max_hours: n('Longest grant a request may ask for (1–24)'),
      tls_watch: b('Check certificates and DNS every 6 hours')
    }
  }),
  r('GET', '/apps/:id/security', 'Security', 'owner', 'read', 'The app’s access review cadence'),
  r(
    'PUT',
    '/apps/:id/security',
    'Security',
    'admin',
    'write',
    'Set the app’s access review cadence',
    {
      body: {
        review_every_months: n('0 = off, else every 1–12 months', { required: true }),
        review_due_days: n('Days owners have to finish a review (1–90)')
      }
    }
  ),
  r('GET', '/access-reviews', 'Security', 'owner', 'read', 'Access reviews, newest first', {
    query: { app_id: n('Only this app') }
  }),
  r('POST', '/apps/:id/access-reviews', 'Security', 'owner', 'write', 'Start an access review', {
    accepted: true,
    body: { note: s('Why (optional)') },
    notes:
      'Reads every environment’s role holders over the hub link; one open review per app (409 REVIEW_OPEN).'
  }),
  r(
    'GET',
    '/access-reviews/:id',
    'Security',
    'owner',
    'read',
    'One review with every account and its decision'
  ),
  r(
    'POST',
    '/access-reviews/:id/decisions',
    'Security',
    'owner',
    'write',
    'Keep or remove accounts',
    {
      body: { items: list('object', '[{id, decision: keep | remove | pending, note?}], 1–1000') }
    }
  ),
  r(
    'POST',
    '/access-reviews/:id/complete',
    'Security',
    'owner',
    'write',
    'Complete the review and run the removals',
    {
      accepted: true,
      sensitive: true,
      notes:
        'Every account needs a decision (409 DECISIONS_PENDING). Removals go through the app’s suspend route (never delete; LAST_ADMIN refused).'
    }
  ),
  r(
    'POST',
    '/access-reviews/:id/retry',
    'Security',
    'owner',
    'write',
    'Try failed removals again',
    {
      accepted: true
    }
  ),
  r('POST', '/access-reviews/:id/cancel', 'Security', 'owner', 'write', 'Cancel an open review'),
  r(
    'GET',
    '/access-reviews/:id/evidence.csv',
    'Security',
    'owner',
    'read',
    'The review as CSV evidence'
  ),
  r('GET', '/access-reviews/:id/evidence.pdf', 'Security', 'owner', 'read', 'The review as a PDF', {
    notes: '503 RENDER_UNAVAILABLE without Chromium or a render peer.'
  }),
  r(
    'GET',
    '/apps/:id/compliance-pack',
    'Security',
    'owner',
    'read',
    'Compliance pack (zip of a PDF and CSVs)',
    {
      query: { months: n('1–36, default 12') },
      notes:
        'Deploys, access reviews, break-glass, backups and drills, secret rotations, incidents, certificates, vulnerabilities. Never a secret.'
    }
  ),
  r(
    'GET',
    '/security/vulnerabilities',
    'Security',
    'owner',
    'read',
    'Pinned images and their open findings, plus each managed ECR repository’s latest scan counts (`repositories`, source ecr)',
    {
      notes:
        'Task 43: `snyk` lists every Snyk connection with its projects (counts per severity, fixable, monitored), Hub administrators only; empty for owners.'
    }
  ),
  r(
    'POST',
    '/security/vulnerabilities/scan',
    'Security',
    'admin',
    'write',
    'Scan every pinned image now',
    {
      accepted: true,
      notes:
        '409 NO_SCANNER without a scanner endpoint, 409 SCAN_RUNNING while one runs. Snyk findings are re-read in the background either way (Task 43).'
    }
  ),
  r(
    'GET',
    '/security/certificates',
    'Security',
    'owner',
    'read',
    'Certificate expiry and DNS of every environment name',
    {
      notes:
        'Also answers `domains`: every registrar domain the Hub manages (expiry, auto-renew, transfer lock, state), warned 45 and 14 days ahead. Owners see their own apps.'
    }
  ),
  r(
    'POST',
    '/security/certificates/check',
    'Security',
    'admin',
    'write',
    'Check every certificate now',
    {
      accepted: true
    }
  ),
  r(
    'GET',
    '/break-glass',
    'Security',
    'owner',
    'read',
    'Break-glass requests (and always the caller’s own)'
  ),
  r(
    'POST',
    '/environments/:envId/break-glass',
    'Security',
    'owner',
    'write',
    'Ask for temporary admin access',
    {
      sensitive: true,
      body: {
        hours: n('1 – the longest grant', { required: true }),
        reason: s('10–1000 characters', { required: true }),
        self_approve: b('On call during an open incident of the app: approve it yourself')
      },
      notes:
        'Own browser session only (403 OWN_SESSION_ONLY for View-as, keys, phones, connected apps).'
    }
  ),
  r(
    'POST',
    '/break-glass/:id/approve',
    'Security',
    'admin',
    'write',
    'Approve a request and grant it',
    {
      sensitive: true,
      body: { note: s('Optional') },
      notes:
        'Own session only; never your own request (403 SELF_APPROVAL) unless on call during an open incident.'
    }
  ),
  r('POST', '/break-glass/:id/deny', 'Security', 'admin', 'write', 'Deny a request', {
    body: { note: s('Optional') }
  }),
  r(
    'POST',
    '/break-glass/:id/cancel',
    'Security',
    'owner',
    'write',
    'Withdraw your own pending request'
  ),
  r(
    'POST',
    '/break-glass/:id/revoke',
    'Security',
    'owner',
    'write',
    'End temporary admin access now',
    {
      sensitive: true
    }
  ),
  // ─── Phone app (routes/hub-people.ts) ───────────────────────────────────────
  r('GET', '/mobile/summary', 'Phone', 'owner', 'read', 'Fleet at a glance (last known status)'),
  r('GET', '/mobile/runs', 'Phone', 'owner', 'read', 'Recent promotions, rollbacks and applies', {
    query: { limit: n('1–100, default 20') }
  }),
  // ─── App lifecycle: cloning, retirement (routes/hub-lifecycle.ts) ─────────────────────
  ...LIFECYCLE_ROUTES,
  ...PROVIDER_ROUTES,
  ...COST_ROUTES,
  ...CODE_ROUTES,
  ...DR_ROUTES
]

/** Fastify's template for a request (`/api/hub/apps/:id`) → its catalog entry, else null. */
export function hubRouteFor(method: string, url: string | undefined | null): HubRoute | null {
  if (!url) return null
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase()
  const path = url.replace(/^\/api\/hub(?=\/|$)/, '')
  return HUB_ROUTES.find((e) => e.method === m && e.path === path) ?? null
}

/**
 * The access a request needs when the catalog has no entry (a route added without one): GET
 * reads, anything else is a write — never weaker than the catalog would say.
 */
export function accessFor(method: string, url: string | undefined | null): HubAccess {
  const hit = hubRouteFor(method, url)
  if (hit) return hit.access
  const m = method.toUpperCase()
  return m === 'GET' || m === 'HEAD' || m === 'OPTIONS' ? 'read' : 'write'
}
