import { makeProviderContext } from '../context.js'
import { ensureCoreProviders } from '../index.js'
import { getProvider } from '../registry.js'
import { openConnectionSecrets, readConnection } from '../store.js'
import { type ProviderContext, ProviderError } from '../types.js'
import { awsJsonFor, awsQuery, isNotFound, regionsOf } from './client.js'
import { child, items, text } from './ec2.js'

/**
 * AWS reads the Hub's deploy-location build makes outside the change engine: the latest Amazon
 * Linux 2023 image (public SSM parameter), the agent fingerprint a new instance prints to its
 * console, a scrubbed console tail for the run's timeline, an ACM certificate's status (the edge
 * step waits for ISSUED), and (removal) whether a part is gone at AWS or back to a state another
 * call can use. Called only from `services/hub/location/*`; every provider text that reaches a
 * person is scrubbed, then clipped.
 */

export type AwsCtx = ProviderContext
export type AwsConfig = Record<string, unknown>

const AMI_PARAMETER = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default'
const AMI_RE = /^ami-[0-9a-f]{8,}$/
const FINGERPRINT_LINE = /^NIVARO_AGENT_FINGERPRINT=(sha256:[0-9a-f]{64})\s*$/
// Enough for 40 lines of kernel and cloud-init output; a longer tail is cut from the front.
const TAIL_MAX_CHARS = 4000

/** The current AL2023 image id in `region` for the CPU family (`arm64` = Graviton). */
export async function latestAl2023Ami(
  ctx: AwsCtx,
  region: string,
  arch: 'x86_64' | 'arm64'
): Promise<string> {
  const r = await awsJsonFor(
    ctx,
    'ssm',
    'GetParameter',
    { Name: `${AMI_PARAMETER}-${arch}` },
    { region }
  )
  const value = r.Parameter?.Value
  if (typeof value !== 'string' || !AMI_RE.test(value))
    throw new ProviderError(
      'AMI_NOT_FOUND',
      `AWS lists no current Amazon Linux 2023 image for ${arch} in ${region}.`
    )
  return value
}

/** The newest console text EC2 holds for the instance (decoded), or '' when it has none yet. */
async function consoleText(ctx: AwsCtx, region: string, instanceId: string): Promise<string> {
  const r = await awsQuery(
    ctx,
    'ec2',
    'GetConsoleOutput',
    { InstanceId: instanceId, Latest: true },
    { region }
  )
  const b64 = text(r.output)
  return b64 ? Buffer.from(b64, 'base64').toString('utf8') : ''
}

/**
 * The agent's certificate fingerprint, from the single `NIVARO_AGENT_FINGERPRINT=sha256:<hex>`
 * line its first boot prints. null while there is none; two different values mean the console
 * cannot be trusted to name one agent, so the caller must not pin either.
 */
export async function instanceFingerprint(
  ctx: AwsCtx,
  region: string,
  instanceId: string
): Promise<string | null> {
  const found = new Set<string>()
  for (const line of (await consoleText(ctx, region, instanceId)).split(/\r?\n/)) {
    const m = FINGERPRINT_LINE.exec(line.trim())
    if (m) found.add(m[1])
  }
  if (found.size > 1)
    throw new ProviderError(
      'PIN_AMBIGUOUS',
      'The instance console shows more than one agent fingerprint, so none was trusted.'
    )
  return [...found][0] ?? null
}

/** The last `lines` lines of the console, with the connection's secrets masked before any clip. */
export async function consoleTail(
  ctx: AwsCtx,
  region: string,
  instanceId: string,
  lines = 40
): Promise<string> {
  const scrubbed = ctx.scrub(await consoleText(ctx, region, instanceId))
  const tail = scrubbed
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .slice(-Math.max(1, lines))
    .join('\n')
  return tail.length > TAIL_MAX_CHARS ? tail.slice(-TAIL_MAX_CHARS) : tail
}

/**
 * An ACM certificate's status as DescribeCertificate answers it (`ISSUED`, `PENDING_VALIDATION`,
 * `FAILED`, `VALIDATION_TIMED_OUT`…); null when AWS gives none. The location build's edge step
 * waits on it before a listener uses the certificate (ELB refuses one that is not ISSUED).
 */
export async function certificateStatus(
  ctx: AwsCtx,
  region: string,
  arn: string
): Promise<string | null> {
  const r = await awsJsonFor(ctx, 'acm', 'DescribeCertificate', { CertificateArn: arn }, { region })
  const status = r.Certificate?.Status
  return typeof status === 'string' && status ? status : null
}

/** Provider states after which a part bills nothing and blocks nothing (EC2, NAT, volumes). */
const GONE_STATES: ReadonlySet<string> = new Set(['terminated', 'deleted'])

export interface PartState {
  gone: boolean
  /** The provider lifecycle state while it is still there ('shutting-down', 'deleting'…). */
  status: string | null
}

/**
 * One part as AWS has it now, read with the type's own describe: gone when AWS no longer lists it
 * (not found) or lists it in a terminal state. A delete call returns while AWS is still deleting
 * (TerminateInstances, DeleteLoadBalancer, DeleteDBInstance), so a removal reads this before it
 * deletes what depended on the part.
 */
export async function partState(
  ctx: AwsCtx,
  region: string,
  type: string,
  externalId: string
): Promise<PartState> {
  ensureCoreProviders()
  const adapter = getProvider('aws')
  if (!adapter) throw new ProviderError('UNKNOWN_TYPE', 'The AWS provider is not available.')
  let o: Awaited<ReturnType<typeof adapter.observe>>
  try {
    o = await adapter.observe({ ...ctx, region }, type, externalId)
  } catch (e) {
    if (isNotFound(e)) return { gone: true, status: null }
    throw e
  }
  const status = o?.status ? String(o.status).toLowerCase() : null
  return { gone: !o || (status != null && GONE_STATES.has(status)), status }
}

/** True once AWS no longer has the part (not found, or terminated / deleted). */
export async function partGone(
  ctx: AwsCtx,
  region: string,
  type: string,
  externalId: string
): Promise<boolean> {
  return (await partState(ctx, region, type, externalId)).gone
}

/** One zone of a region: its name, EC2's ZoneType and whether it is up. */
export interface AwsZone {
  name: string
  /** availability-zone | local-zone | wavelength-zone (EC2's ZoneType). */
  type: string
  available: boolean
}

/**
 * Every zone of the region, opted in or not (so a picked subnet's zone type is always known),
 * sorted by name. The caller decides which kinds it takes: a location uses standard zones only
 * (a load balancer or RDS cannot use a Local or Wavelength zone).
 */
export async function availabilityZones(ctx: AwsCtx, region: string): Promise<AwsZone[]> {
  const r = await awsQuery(
    ctx,
    'ec2',
    'DescribeAvailabilityZones',
    { AllAvailabilityZones: true },
    { region }
  )
  const out = new Map<string, AwsZone>()
  for (const z of items(r.availabilityZoneInfo)) {
    const name = text(child(z, 'zoneName'))
    if (!name) continue
    out.set(name, {
      name,
      type: text(child(z, 'zoneType')) || 'availability-zone',
      available: text(child(z, 'zoneState')) === 'available'
    })
  }
  return [...out.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * Per subnet (provider id): whether it is public — its route table (its own association, else the
 * VPC's main table) routes 0.0.0.0/0 to an internet gateway. A subnet the answer does not name is
 * not public.
 */
export async function subnetsPublic(
  ctx: AwsCtx,
  region: string,
  vpcId: string,
  subnetIds: string[]
): Promise<Record<string, boolean>> {
  const r = await awsQuery(
    ctx,
    'ec2',
    'DescribeRouteTables',
    { Filter: [{ Name: 'vpc-id', Value: [vpcId] }] },
    { region }
  )
  const own = new Map<string, boolean>()
  let main = false
  for (const t of items(r.routeTableSet)) {
    const open = items(child(t, 'routeSet')).some(
      (x) =>
        text(child(x, 'destinationCidrBlock')) === '0.0.0.0/0' &&
        (text(child(x, 'gatewayId')) ?? '').startsWith('igw-') &&
        text(child(x, 'state')) !== 'blackhole'
    )
    for (const a of items(child(t, 'associationSet'))) {
      const subnet = text(child(a, 'subnetId'))
      if (subnet) own.set(subnet, open)
      if (text(child(a, 'main')) === 'true') main = open
    }
  }
  return Object.fromEntries(subnetIds.map((id) => [id, own.get(id) ?? main]))
}

/**
 * A context for one stored AWS connection, built the way `observe.ts` builds it (the adapter,
 * the connection's config and opened secrets, its first allowed region).
 */
export async function awsCtxForConnection(
  connectionId: number
): Promise<{ ctx: AwsCtx; config: AwsConfig }> {
  const row = await readConnection(connectionId)
  if (row?.provider !== 'aws')
    throw new ProviderError('CONNECTION_NOT_FOUND', 'The AWS connection is gone.')
  ensureCoreProviders()
  const adapter = getProvider('aws')
  if (!adapter) throw new ProviderError('UNKNOWN_TYPE', 'The AWS provider is not available.')
  const config = row.config as AwsConfig
  const region =
    typeof config.region === 'string' && config.region
      ? config.region
      : (regionsOf(config)[0] ?? null)
  const ctx = makeProviderContext({
    adapter,
    connectionId: row.id,
    config,
    secrets: await openConnectionSecrets(row),
    region
  })
  return { ctx, config }
}
