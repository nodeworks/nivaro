// Task 11a (Hub providers): Create app's `providers` step — the parts the Hub makes for an
// environment through the provider change engine, right after its database and before anything is
// deployed or named:
//
//   - the optional parts the person picked for the environment (`providers` in the request):
//       vercel.project       a Vercel project,
//       auth0.application    an Auth0 application whose callback, logout and origin URLs are the
//                            environment's address (filled when the request leaves them out),
//       aws.route53_record   a Route 53 record,
//       aws.rds_instance     an RDS instance (link it as a database server on Databases once it is
//                            available; the environment's own database is the one the request
//                            names);
//       livekit.api_key      (Task 43) a LiveKit Cloud key pair, bound to the app's huddle settings
//                            (huddle_livekit_url / _key / _secret) so nobody copies it;
//       acme.certificate     (Task 43) a TLS certificate for the environment's name, on a Docker
//                            driver whose names are made by hand (the planner refuses it elsewhere);
//   - and, on a driver or target whose DNS mode is `route53`, the environment's name record in the
//     hosted zone (create/dns-route53.ts), so the name step finds it resolving.
//
// One change per connection, carried by the creation (origin `creation`: the engine checks this
// creation is running for this environment, and lets only creates / adopts / updates through).
// The change ids are kept in the creation's `made.provider_changes`, so a retry picks each one up
// where it stopped (runCarriedChange); a part this environment already has (a live managed row of
// the same type, connection and name, made by an earlier try) is not made twice.
//
// The parts' field values may hold secrets (an RDS master password): the request's list is sealed
// at the start (`made.planned.providers_sealed`) and opened only here, for the call that plans the
// change — the engine seals new secret values in its own envelope.
//
// Spec 5.10 A: on an AWS deploy location an environment whose database choice is `rds_own` gets
// the app's own RDS instance and its security group (rds-link.ts ownRdsOps) in the change on the
// location's connection; this step then runs BEFORE the database step, which links the instance
// as a server and creates the database on it. The instance's id is kept in `made.rds_resource_id`.

import { isIP } from 'node:net'
import type { HubActor, PlanRequest, PlanRequestOp } from '../providers/engine/contract.js'
import { hubActorForUser, runCarriedChange } from '../providers/hooks/carried.js'
import { type HubResourceRow, listResources, readConnection } from '../providers/store.js'
import { openSecret } from '../secrets.js'
import { rdsIdentifier } from './app-config.js'
import {
  isManagedDnsMode,
  MANAGED_DNS,
  recordOp,
  route53Zone,
  zoneResourceIdOf
} from './dns-route53.js'
import { locationNameVerdict } from './extra-names.js'
import { ensureLocationCerts, type LocationCertDeps } from './location-certs.js'
import type { LocationRules } from './location-rules.js'
import {
  type CreateProviderPart,
  ENTRA_APP_TYPE,
  ENTRA_SECRET_TYPE,
  entraIssuerOf,
  entraSecretFields,
  PART_BINDINGS,
  partBindings,
  partFields,
  partName,
  providerPartsOf
} from './provider-parts.js'
import { locationDbNetwork, ownRdsOps, RdsLinkError } from './rds-link.js'
import type { BaseStepContext, StepResult } from './steps.js'
import { StepFailure, secret } from './steps.js'

/** The naming config of the creation's driver / target (dns mode, zone, edge). */
export interface ProviderNaming {
  dns_mode?: unknown
  dns_zone_resource_id?: unknown
  wildcard_domain?: string | null
  /** What a record points at: a Docker driver's edge_target, a target's edge_address. */
  edge?: string | null
  /**
   * Full domains: the AWS deploy location the driver is (location-rules.ts), read when the step
   * runs; absent = not a location. Its names may sit in other managed zones (each record in its
   * own zone, a zone apex as an A record or an alias to the load balancer) and, behind a load
   * balancer, another domain gets its certificate on the listener first (location-certs.ts).
   */
  location?: () => Promise<LocationRules | null>
  /** Full domains: the certificate waits and changes (tests). */
  certDeps?: Partial<LocationCertDeps>
}

/** Full domains: a zone apex behind a load balancer: an alias A record to it (no CNAME there). */
function aliasOp(
  zoneResourceId: number,
  name: string,
  lb: { dnsName: string; zoneId: string }
): PlanRequestOp {
  return {
    action: 'create',
    type: 'aws.route53_record',
    fields: {
      zone: { resourceId: zoneResourceId },
      name,
      record_type: 'A',
      alias_dns_name: lb.dnsName,
      alias_zone_id: lb.zoneId,
      alias_evaluate_health: false
    }
  }
}

/** The `providers` step. `naming` = the driver / target the environment is named by. */
export async function stepProviders(
  ctx: BaseStepContext,
  naming: ProviderNaming | null
): Promise<StepResult> {
  const planned = ctx.made.planned
  let parts: CreateProviderPart[] = []
  if (planned?.providers_sealed) {
    const plain = openSecret(planned.providers_sealed)
    const checked = providerPartsOf(plain ? JSON.parse(plain) : [])
    if (!checked.ok) throw new StepFailure('BAD_PROVIDER_PART', checked.text)
    parts = checked.parts
  }
  const ops = new Map<number, PlanRequestOp[]>()
  const add = (conn: number, op: PlanRequestOp) => ops.set(conn, [...(ops.get(conn) ?? []), op])
  const have = await listResources({ appId: ctx.app.id, environmentId: ctx.env.id }).catch(
    () => [] as HubResourceRow[]
  )
  const made = (type: string, conn: number, name: unknown) =>
    typeof name === 'string' &&
    have.some(
      (r) =>
        r.type === type &&
        r.connection_id === conn &&
        (r.name === name || r.desired?.name === name || r.observed?.name === name)
    )
  const rowNamed = (type: string, conn: number, name: unknown) =>
    typeof name === 'string'
      ? (have.find(
          (r) =>
            r.type === type &&
            r.connection_id === conn &&
            (r.name === name || r.desired?.name === name || r.observed?.name === name)
        ) ?? null)
      : null
  for (const p of parts) {
    const fields = partFields(p, ctx.env.base_url)
    if (p.type === ENTRA_APP_TYPE) {
      // Task 33: the app registration and, in the same change, its client secret (a negative ref
      // points at a create of this change). A retry makes only what is missing.
      const secret = entraSecretFields(ctx.app.key, ctx.env.key)
      const appRow = rowNamed(p.type, p.connection_id, fields.name)
      if (!appRow) {
        add(p.connection_id, { action: 'create', type: p.type, fields })
        const at = (ops.get(p.connection_id) ?? []).length - 1
        add(p.connection_id, {
          action: 'create',
          type: ENTRA_SECRET_TYPE,
          fields: { ...secret, application: { resourceId: -(at + 1) } }
        })
      } else if (!rowNamed(ENTRA_SECRET_TYPE, p.connection_id, secret.name))
        add(p.connection_id, {
          action: 'create',
          type: ENTRA_SECRET_TYPE,
          fields: { ...secret, application: { resourceId: appRow.id } }
        })
      continue
    }
    if (made(p.type, p.connection_id, partName({ ...p, fields }))) continue
    add(p.connection_id, { action: 'create', type: p.type, fields })
  }

  // Route 53 (Task 11a) or Cloudflare (Task 33): the environment's name record in the zone.
  // Full domains: its extra names get theirs too, each in its own zone on an AWS location.
  const loc = naming?.location ? await naming.location() : null
  const host = planned?.hostname ?? ctx.env.hostnames[0] ?? ''
  const names = host ? [host, ...(ctx.env.extra_hostnames ?? []).filter((x) => x !== host)] : []
  if (isManagedDnsMode(naming?.dns_mode)) {
    const mode = naming.dns_mode
    const zoneId = zoneResourceIdOf(naming.dns_zone_resource_id)
    if (!zoneId || !host || !naming.edge)
      throw new StepFailure(
        'DNS_ZONE_MISSING',
        `${MANAGED_DNS[mode].label} names need the ${mode === 'route53' ? 'hosted zone' : 'zone'}, a hostname and the edge address.`
      )
    const zone = await route53Zone(zoneId, naming.wildcard_domain ?? null, mode)
    if (!zone.ok) throw new StepFailure('DNS_ZONE_MISSING', zone.message)
    for (const n of names) {
      let op: PlanRequestOp
      let conn = zone.connectionId
      if (loc && (mode === 'route53' || mode === 'azure_dns')) {
        const v = locationNameVerdict(n, loc)
        if (!v.ok) throw new StepFailure(v.code, v.message)
        const z = v.zone ?? { resourceId: zone.zoneResourceId, name: zone.zoneName }
        conn = Number(loc.connectionId ?? zone.connectionId)
        if (n === z.name && loc.tlsMode === 'load_balancer') {
          if (!loc.loadBalancer)
            throw new StepFailure(
              'DNS_ZONE_MISSING',
              `${n} is a zone apex: its record is an alias to the location's load balancer, whose address the Hub has not read yet. Retry once the location page shows it.`
            )
          op = aliasOp(z.resourceId, n, loc.loadBalancer)
        } else if (n === z.name && loc.elasticIp && !isIP(naming.edge.replace(/^\[|]$/g, '')))
          // An apex is never a CNAME: the box's elastic IP (letsencrypt mode).
          op = recordOp(z.resourceId, n, loc.elasticIp, mode)
        else op = recordOp(z.resourceId, n, naming.edge, mode)
      } else op = recordOp(zone.zoneResourceId, n, naming.edge, mode)
      if (!made(String(op.type), conn, op.fields?.name)) add(conn, op)
    }
  }
  // Spec 5.10 A: the app's own RDS instance in the location's network (last in its change, so the
  // refs inside it are counted from what the change already holds).
  const choice = planned?.database_choice
  let rdsName: string | null = null
  let rdsConn = 0
  if (choice?.kind === 'rds_own') {
    const driverId = ctx.made.target?.kind === 'docker' ? ctx.made.target.driver_id : 0
    let net: Awaited<ReturnType<typeof locationDbNetwork>>
    try {
      net = await locationDbNetwork(driverId)
    } catch (e) {
      if (e instanceof RdsLinkError) throw new StepFailure(e.code, e.message)
      throw e
    }
    rdsName = rdsIdentifier(ctx.app.key, ctx.env.key)
    rdsConn = net.connectionId
    const group = rowNamed('aws.security_group', net.connectionId, `${rdsName}-db`)
    const master = openSecret(choice.master_password_sealed)
    if (!master)
      throw new StepFailure('RDS_NO_LOGIN', 'The planned master password cannot be opened.')
    secret(ctx, master)
    for (const op of ownRdsOps({
      net,
      identifier: rdsName,
      label: `${ctx.app.key}/${ctx.env.key}`,
      instanceClass: choice.instance_class,
      storageGb: choice.storage_gb,
      masterPassword: master,
      groupId: group?.id ?? null,
      paramGroupId:
        rowNamed('aws.rds_parameter_group', net.connectionId, `${rdsName}-tls`)?.id ?? null,
      haveInstance: made('aws.rds_instance', net.connectionId, rdsName),
      at: (ops.get(net.connectionId) ?? []).length
    }))
      add(net.connectionId, op)
  }
  const bindsSomething = parts.some(
    (p) => PART_BINDINGS[p.type]?.length || partBindings(p.type).length
  )
  const needsCerts =
    !!loc &&
    loc.tlsMode === 'load_balancer' &&
    names.some((n) => {
      const v = locationNameVerdict(n, loc)
      return v.ok && !(loc.certDomains ?? []).includes(v.certDomain) && v.certDomain !== loc.domain
    })
  if (!ops.size && !bindsSomething && !rdsName && !needsCerts)
    return { status: 'done', note: 'No provider parts for this environment.' }

  const actor = await hubActorForUser(ctx.creation.started_by)
  if (!actor)
    throw new StepFailure(
      'PROVIDER_ACTOR',
      'The person who started this creation can no longer act: retry it yourself.'
    )
  const record = ctx.made
  const changes: Record<string, number> = { ...(record.provider_changes ?? {}) }
  const done: string[] = []
  for (const [conn, list] of ops) {
    const req: PlanRequest = {
      connectionId: conn,
      scope: 'app',
      appId: ctx.app.id,
      environmentId: ctx.env.id,
      ops: list
    }
    const out = await runCarriedChange({
      req,
      actor,
      origin: { kind: 'creation', creationId: ctx.creation.id },
      changeId: changes[String(conn)] ?? null,
      onPlanned: async (id) => {
        changes[String(conn)] = id
        record.provider_changes = { ...changes }
        await ctx.saveMade()
      },
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      sleep: ctx.deps.sleep
    })
    if (out.status !== 'applied')
      throw new StepFailure(
        out.status === 'blocked' ? out.code : 'PROVIDER_CHANGE_FAILED',
        out.status === 'pending_approval'
          ? `Resource change #${out.changeId} waits for a Hub administrator's approval; retry once it is approved.`
          : `Resource change${out.changeId ? ` #${out.changeId}` : ''} did not apply: ${out.message}`
      )
    done.push(`#${out.changeId}`)
  }
  if (done.length) ctx.log(`provider parts: changes ${done.join(', ')} applied`)
  if (rdsName) await keepOwnRds(ctx, rdsConn, rdsName)
  // Full domains: another domain's certificate on the location's load balancer (shared parts).
  if (loc && needsCerts) {
    const certDomains = await ensureLocationCerts(ctx, loc, names, actor, {
      runCarried: runCarriedChange,
      certificateStatus: async (connectionId, region, arn) => {
        const { awsCtxForConnection, certificateStatus } = await import('../providers/aws/reads.js')
        const { ctx: aws } = await awsCtxForConnection(connectionId)
        return certificateStatus(aws, region, arn)
      },
      sleep: ctx.deps.sleep,
      now: ctx.deps.now,
      ...naming?.certDeps
    })
    if (certDomains.length) done.push(`certificates ${certDomains.join(', ')}`)
  }
  const bound = parts.some((p) => PART_BINDINGS[p.type]?.length)
    ? await bindParts(ctx, parts, actor)
    : 0
  // Task 43: app-setting bindings of the parts made (a LiveKit key → the huddle settings).
  const appBound = await bindAppSettingParts(ctx, parts, actor).catch(() => [] as string[])
  if (appBound.length) ctx.log(`provider parts: bound ${appBound.join(', ')}`)
  return {
    status: 'done',
    note: `${[...ops.values()].flat().length} provider part(s) made${done.length ? ` (changes ${done.join(', ')})` : ''}${bound ? `; ${bound} value(s) bound to the stack` : ''}.`
  }
}

/** Spec 5.10 A: keeps the app's RDS instance id for the database step (made.rds_resource_id). */
async function keepOwnRds(ctx: BaseStepContext, conn: number, name: string): Promise<void> {
  const rows = await listResources({ appId: ctx.app.id, environmentId: ctx.env.id })
  const row = rows.find(
    (r) =>
      r.type === 'aws.rds_instance' &&
      r.connection_id === conn &&
      (r.name === name || r.desired?.name === name)
  )
  if (!row)
    throw new StepFailure(
      'PROVIDER_CHANGE_FAILED',
      "The app's RDS instance is not on record after its change: retry the step."
    )
  if (ctx.made.rds_resource_id !== row.id) {
    ctx.made.rds_resource_id = row.id
    await ctx.saveMade()
  }
  ctx.log(`provider parts: RDS instance ${name} made (resource ${row.id})`)
}

/**
 * Task 33: binds the parts' outputs to the environment's stack (PART_BINDINGS: the Entra client
 * id + secret as the stack's sign-in, a managed Redis's URL as REDIS_URL) and keeps the Entra
 * tenant's issuer in `made.entra_issuer` for the stack step. The bindings are the engine's own
 * (setBindings: the same checks as the Outputs card); the values are written when the stack step
 * has saved the stack settings (docker-steps.ts pushes them), never deployed here. Answers how many
 * bindings the environment holds from its parts.
 */
async function bindParts(
  ctx: BaseStepContext,
  parts: CreateProviderPart[],
  actor: HubActor
): Promise<number> {
  // Loaded here: the bindings module pulls the engine and every adapter (a static import closes
  // a cycle through promote-run → create steps → this file).
  const { BindingError, listBindings, setBindings } = await import(
    '../providers/engine/bindings.js'
  )
  const rows = await listResources({ appId: ctx.app.id, environmentId: ctx.env.id })
  const named = (type: string, conn: number, name: unknown) =>
    rows.find(
      (r) =>
        r.type === type &&
        r.connection_id === conn &&
        (r.name === name || r.desired?.name === name || r.observed?.name === name)
    ) ?? null
  let count = 0
  for (const p of parts) {
    const want = PART_BINDINGS[p.type]
    if (!want?.length) continue
    const fields = partFields(p, ctx.env.base_url)
    const partRow = named(p.type, p.connection_id, fields.name)
    const secretRow =
      p.type === ENTRA_APP_TYPE
        ? named(
            ENTRA_SECRET_TYPE,
            p.connection_id,
            entraSecretFields(ctx.app.key, ctx.env.key).name
          )
        : null
    for (const [which, row] of [
      ['part', partRow],
      ['secret', secretRow]
    ] as const) {
      const mine = want.filter((b) => b.resource === which)
      if (!mine.length) continue
      if (!row)
        throw new StepFailure(
          'PROVIDER_CHANGE_FAILED',
          `The ${which === 'secret' ? 'Entra client secret' : p.type} this environment needs is not there: retry the step.`
        )
      const before = await listBindings(row.id)
      const inputs = before.map((b) => ({
        output_key: b.output_key,
        environment_id: b.environment_id,
        target: b.target,
        target_key: b.target_key
      }))
      for (const b of mine)
        if (
          !inputs.some(
            (x) =>
              x.environment_id === ctx.env.id &&
              x.target === b.target &&
              x.target_key === b.target_key
          )
        )
          inputs.push({
            output_key: b.output_key,
            environment_id: ctx.env.id,
            target: b.target,
            target_key: b.target_key
          })
      try {
        await setBindings(row, inputs, actor)
      } catch (e) {
        if (e instanceof BindingError) throw new StepFailure(e.code, e.message)
        throw e
      }
      count += mine.length
    }
    if (p.type === ENTRA_APP_TYPE) {
      const conn = await readConnection(p.connection_id)
      const issuer = entraIssuerOf(conn?.config?.tenant_id)
      if (!issuer)
        throw new StepFailure(
          'BAD_PROVIDER_PART',
          'The Entra connection names no tenant: its sign-in issuer is unknown.'
        )
      if (ctx.made.entra_issuer !== issuer) {
        ctx.made.entra_issuer = issuer
        await ctx.saveMade()
      }
    }
  }
  return count
}

/**
 * Task 43: gives each made part its default app-setting bindings (provider-parts.ts
 * partBindings: a LiveKit key → the app's huddle settings), keeping any binding a person already
 * set, then pushes them in the background (an app setting reaches the app once it answers on its
 * hub link; until then the binding shows the push error and is pushed again with the next change
 * of its outputs or from the resource page). A refusal (a destination another resource already
 * feeds) is a log line, never a failed creation.
 */
async function bindAppSettingParts(
  ctx: BaseStepContext,
  parts: CreateProviderPart[],
  actor: HubActor
): Promise<string[]> {
  const wanted = parts.filter((p) => partBindings(p.type).length)
  if (!wanted.length) return []
  const { listBindings, schedulePush, setBindings } = await import(
    '../providers/engine/bindings.js'
  )
  const rows = await listResources({ appId: ctx.app.id, environmentId: ctx.env.id })
  const out: string[] = []
  for (const p of wanted) {
    const name = partName({ ...p, fields: partFields(p, ctx.env.base_url) })
    const row = rows.find(
      (r) =>
        r.type === p.type &&
        r.connection_id === p.connection_id &&
        (r.name === name || r.desired?.name === name || r.observed?.name === name || !name)
    )
    if (!row) continue
    const have = await listBindings(row.id)
    const add = partBindings(p.type)
      .map((b) => ({ ...b, environment_id: ctx.env.id }))
      .filter(
        (b) =>
          !have.some(
            (h) =>
              h.output_key === b.output_key &&
              h.environment_id === b.environment_id &&
              h.target === b.target &&
              h.target_key === b.target_key
          )
      )
    if (!add.length) continue
    try {
      await setBindings(
        row,
        [
          ...have.map((h) => ({
            output_key: h.output_key,
            environment_id: h.environment_id,
            target: h.target,
            target_key: h.target_key
          })),
          ...add
        ],
        actor
      )
      schedulePush(row.id, { actorId: actor.id })
      out.push(...add.map((b) => b.target_key))
    } catch {
      ctx.log(`provider parts: ${p.type} could not be bound (bind it on its resource page)`)
    }
  }
  return out
}
