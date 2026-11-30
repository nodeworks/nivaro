// Hub deploy location (AWS): the plan's reads wired to the Hub (plan.ts takes them as deps). The
// AMI, the region's availability zones and whether a picked subnet is public are AWS reads
// (providers/aws/reads.ts); the zone and the picked network parts are the Hub's own managed
// resource rows; the estimate is each part's engine estimate, as an administrator asks it. Used by
// the build's start (re-plan under the start lock) and the plan route.
//
// Azure locations (Hub program 2, idea #11): the newest Ubuntu image is an Azure read
// (providers/azure/reads.ts); the connection's subscriptions and the managed azure.dns_zone are
// the Hub's own rows.
import { db } from '../../../db/index.js'
import {
  type AwsCtx,
  availabilityZones,
  awsCtxForConnection,
  latestAl2023Ami,
  subnetsPublic
} from '../providers/aws/reads.js'
import { spotPriceHourly } from '../providers/aws/spot.js'
import { estimateProvider } from '../providers/costs-live.js'
import type { HubActor } from '../providers/engine/contract.js'
import { listResources, readConnection, readResource } from '../providers/store.js'
import type { ProviderContext } from '../providers/types.js'
import type { LocationPlanDeps, LocationPlanOp } from './plan.js'
import { LOCATION_BUILDS } from './store.js'

const fieldsOf = (o: unknown): Record<string, unknown> => {
  const f = (o as { fields?: unknown } | null)?.fields
  return f && typeof f === 'object' ? (f as Record<string, unknown>) : {}
}

/** A planned op's fields with every cross-step placeholder left out (an estimate needs none). */
function plainFields(op: LocationPlanOp): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(op.fields ?? {})) {
    if (v && typeof v === 'object') continue
    out[k] = v
  }
  return out
}

const connectionCtx = async (connectionId: number): Promise<AwsCtx> =>
  (await awsCtxForConnection(connectionId)).ctx

const azureCtx = async (connectionId: number): Promise<ProviderContext> =>
  (await import('../providers/azure/reads.js')).azureCtxForConnection(connectionId)

/**
 * `ctxFor` / `azureCtxFor`: the AWS / Azure context of a connection (tests hand in a
 * recorded-answers one).
 */
export function defaultLocationPlanDeps(
  actor: HubActor,
  o: {
    ctxFor?: (connectionId: number) => Promise<AwsCtx>
    azureCtxFor?: (connectionId: number) => Promise<ProviderContext>
  } = {}
): LocationPlanDeps {
  const ctxFor = o.ctxFor ?? connectionCtx
  const azureCtxFor = o.azureCtxFor ?? azureCtx
  return {
    async resolveImage({ connectionId, subscriptionId, region, arch }) {
      const { latestUbuntuImage } = await import('../providers/azure/reads.js')
      return latestUbuntuImage(await azureCtxFor(connectionId), subscriptionId, region, arch)
    },

    async readAzureConnection(connectionId) {
      const c = await readConnection(connectionId)
      if (c?.provider !== 'azure' || c.status === 'disabled') return null
      const { subscriptionsOf } = await import('../providers/azure/client.js')
      return { subscriptions: subscriptionsOf(c.config as Record<string, unknown>) }
    },

    async readAzureZone(resourceId) {
      const row = await readResource(resourceId)
      if (!row || row.deleted_at || row.type !== 'azure.dns_zone' || row.scope !== 'shared')
        return null
      const f = fieldsOf(row.observed)
      const domain = String(f.name ?? row.name ?? '')
      if (!domain) return null
      return { connectionId: row.connection_id, domain, private: f.private === true }
    },

    async resolveAmi({ connectionId, region, arch }) {
      return latestAl2023Ami(await ctxFor(connectionId), region, arch)
    },

    async spotPrice({ connectionId, region, instanceType }) {
      return spotPriceHourly(await ctxFor(connectionId), region, instanceType)
    },

    async readNeonConnection(connectionId) {
      const c = await readConnection(connectionId)
      if (c?.provider !== 'neon' || c.status === 'disabled') return null
      return { id: c.id, name: c.name }
    },

    async readZone(resourceId) {
      const row = await readResource(resourceId)
      if (!row || row.deleted_at || row.type !== 'aws.route53_zone' || row.scope !== 'shared')
        return null
      const f = fieldsOf(row.observed)
      const domain = String(f.name ?? row.name ?? '')
      if (!domain) return null
      return { connectionId: row.connection_id, domain, private: f.private === true }
    },

    async readNetwork({ connectionId, region, vpcId, subnetIds }) {
      const ctx = await ctxFor(connectionId)
      // Every zone with its EC2 ZoneType: the plan keeps the standard ones that are up for a new
      // network, and judges a picked subnet by its own zone's type.
      const all = await availabilityZones(ctx, region)
      const zones = all.filter((z) => z.available).map((z) => ({ name: z.name, type: z.type }))
      const typeOf = new Map(all.map((z) => [z.name, z.type]))
      if (vpcId == null) return { zones, subnets: [] }
      const vpc = await readResource(vpcId)
      if (!vpc || vpc.deleted_at || vpc.type !== 'aws.vpc' || vpc.connection_id !== connectionId)
        return { zones, subnets: [] }
      // The VPC's primary block, as AWS last reported it (else as asked): the plan keeps Docker's
      // own address range out of it.
      const rawCidr = fieldsOf(vpc.observed).cidr ?? vpc.desired?.cidr ?? null
      const vpcCidr = typeof rawCidr === 'string' && rawCidr ? rawCidr : null
      const rows = (await listResources({ ids: subnetIds })).filter(
        (r) =>
          r.type === 'aws.subnet' &&
          r.connection_id === connectionId &&
          r.refs.some((x) => x.field === 'vpc' && x.resourceId === vpcId)
      )
      const ext = rows.map((r) => r.external_id).filter((x): x is string => !!x)
      const open =
        vpc.external_id && ext.length
          ? await subnetsPublic(ctx, region, vpc.external_id, ext)
          : ({} as Record<string, boolean>)
      // Public = its route table (own association, else the VPC's main one) sends 0.0.0.0/0 to an
      // internet gateway; the zone type is EC2's for the subnet's zone (null when unknown). The
      // CIDR (as reported, else as asked) is what load balancer mode trusts forwarded headers from.
      const subnets = rows.map((r) => {
        const raw = fieldsOf(r.observed).availability_zone ?? r.desired?.availability_zone ?? null
        const zone = typeof raw === 'string' && raw ? raw : null
        const rawSubnet = fieldsOf(r.observed).cidr ?? r.desired?.cidr ?? null
        return {
          resourceId: r.id,
          zone,
          zoneType: zone ? (typeOf.get(zone) ?? null) : null,
          public: !!(r.external_id && open[r.external_id]),
          cidr: typeof rawSubnet === 'string' && rawSubnet ? rawSubnet : null
        }
      })
      return { zones, subnets, vpcCidr }
    },

    async estimate(ops, at) {
      const lines: Array<{ label: string; monthly_cents: number | null }> = []
      for (const op of ops) {
        if (op.action !== 'create' || !op.type) continue
        const label = `${op.type} ${String(op.fields?.name ?? op.fields?.domain ?? '')}`.trim()
        try {
          const est = await estimateProvider(
            {
              connection_id: at.connectionId,
              type: op.type,
              desired: { region: at.region, ...plainFields(op) },
              app_id: null
            },
            actor
          )
          lines.push({
            label,
            monthly_cents: est.confidence === 'unknown' ? null : est.monthlyCents
          })
        } catch {
          lines.push({ label, monthly_cents: null })
        }
      }
      const known = lines.filter((l) => l.monthly_cents != null)
      return {
        monthly_cents:
          known.length === lines.length
            ? known.reduce((n, l) => n + (l.monthly_cents as number), 0)
            : null,
        lines
      }
    },

    async keyTaken(key) {
      const row = (await db(LOCATION_BUILDS).where({ key }).first('kind', 'status')) as
        | { kind?: string; status?: string }
        | undefined
      if (!row) return false
      return row.kind === 'build' && row.status === 'removed' ? 'removed' : true
    }
  }
}
