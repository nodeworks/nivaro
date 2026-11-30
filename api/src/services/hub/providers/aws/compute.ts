import {
  type FieldSpec,
  type Observed,
  type PlannedOp,
  type ProviderContext,
  ProviderError
} from '../types.js'
import { awsQuery, ec2TagSpec, hubTags, notListedYet, waitFor } from './client.js'
import {
  child,
  ec2Probe,
  findByResourceTag,
  flag,
  int,
  items,
  ownByResourceTag,
  pickForRow,
  putTags,
  tagsOf,
  text
} from './ec2.js'
import {
  type AwsListPage,
  type AwsTypeDef,
  cap,
  createToken,
  ec2Page,
  nameField,
  observed,
  regionField,
  riskOf
} from './kit.js'
import { ebsEstimate, ec2Estimate } from './pricing.js'
import type { XmlValue } from './xml.js'

/** aws.ec2_instance and aws.ebs_volume. */

const refList = (key: string, label: string, refType: string): FieldSpec => ({
  key,
  label,
  kind: 'list',
  items: { key: 'item', label, kind: 'ref', refType }
})

/**
 * A spot instance (Hub program 2, loccost): a PERSISTENT request whose interruption STOPS the
 * instance (AWS takes `stop` only with a persistent request). An interruption keeps the root disk,
 * the instance id, its elastic IP association and the agent's certificate; AWS starts the same
 * instance again when capacity returns. No max price: the on-demand price is the ceiling.
 */
export const SPOT_MARKET_OPTIONS = {
  MarketType: 'spot',
  SpotOptions: { SpotInstanceType: 'persistent', InstanceInterruptionBehavior: 'stop' }
} as const

const isSpot = (fields: Record<string, unknown> | undefined) => fields?.market === 'spot'

const must = (v: string | string[] | null | undefined, what: string): string => {
  if (typeof v !== 'string' || !v)
    throw new ProviderError('REF_UNRESOLVED', `${what} is not created yet.`)
  return v
}

// ── EC2 instance ──

const CHEAP_FAMILIES = new Set(['t2', 't3', 't3a', 't4g'])
const CHEAP_SIZES = new Set(['nano', 'micro', 'small'])

/** `none` up to a t3.small-class burstable instance; `monthly` for everything above it. */
export function instanceCost(type: unknown): 'none' | 'monthly' {
  const [family, size] = String(type ?? '').split('.')
  return CHEAP_FAMILIES.has(family) && CHEAP_SIZES.has(size) ? 'none' : 'monthly'
}

function instanceMap(i: XmlValue, region: string): Observed | null {
  const id = text(child(i, 'instanceId'))
  const state = text(child(child(i, 'instanceState'), 'name'))
  if (!id || state === 'terminated') return null
  const tags = tagsOf(child(i, 'tagSet'))
  return observed(
    'aws.ec2_instance',
    id,
    region,
    tags.Name ?? null,
    {
      instance_type: text(child(i, 'instanceType')),
      image_id: text(child(i, 'imageId')),
      subnet: text(child(i, 'subnetId')),
      security_groups: items(child(i, 'groupSet')).map((g) => text(child(g, 'groupId'))),
      key_name: text(child(i, 'keyName')) || undefined,
      private_ip: text(child(i, 'privateIpAddress')) || undefined,
      public_ip: text(child(i, 'ipAddress')) || undefined,
      // Whether the box runs (or is starting): a desired `running: true` starts a stopped one.
      running: state === 'running' || state === 'pending',
      // Spot (Hub program 2, loccost): only a spot instance reports these, so an on-demand one
      // reads exactly as before (no market field: no drift against a desired value without it).
      ...(text(child(i, 'instanceLifecycle')) === 'spot'
        ? {
            market: 'spot',
            spot_request: text(child(i, 'spotInstanceRequestId')) || undefined,
            state_reason: text(child(child(i, 'stateReason'), 'code')) || undefined
          }
        : {})
    },
    tags,
    state
  )
}

/**
 * Every live instance tagged for resource row `rid` (its `nivaro-hub:resource` tag; any Hub's —
 * the caller picks this Hub's by its identity tag). One being terminated (`shutting-down`) no
 * longer counts: it is going away on its own.
 */
async function instancesByTag(
  ctx: ProviderContext,
  rid: string,
  region: string
): Promise<Observed[]> {
  const r = await awsQuery(
    ctx,
    'ec2',
    'DescribeInstances',
    { Filter: [{ Name: 'tag:nivaro-hub:resource', Value: [rid] }] },
    { region }
  )
  const out: Observed[] = []
  for (const i of reservationInstances(r.reservationSet)) {
    const o = instanceMap(i, region)
    if (o && o.status !== 'shutting-down') out.push(o)
  }
  return out
}

function reservationInstances(set: XmlValue | undefined): XmlValue[] {
  return items(set).flatMap((r) => items(child(r, 'instancesSet')))
}

async function describeInstance(ctx: ProviderContext, id: string, region: string) {
  const r = await awsQuery(ctx, 'ec2', 'DescribeInstances', { InstanceId: [id] }, { region }).catch(
    (e) => {
      if (e instanceof ProviderError && /InvalidInstanceID/.test(e.code)) return null
      throw e
    }
  )
  const i = r && reservationInstances(r.reservationSet)[0]
  return i ? instanceMap(i, region) : null
}

/**
 * Waits for the instance to reach `want`. `madeAt` (the clock when RunInstances answered) marks
 * the wait right after a create: there "not found" is EC2 not listing the new id yet
 * (notListedYet); anywhere else the instance is gone.
 */
async function instanceState(
  ctx: ProviderContext,
  id: string,
  region: string,
  want: string,
  madeAt?: number
) {
  return waitFor(ctx, async () => {
    const o = await describeInstance(ctx, id, region)
    if (!o) {
      if (madeAt !== undefined) return notListedYet(ctx, madeAt, `instance ${id}`)
      throw new ProviderError('NOT_FOUND', `Instance ${id} is gone.`)
    }
    return o.status === want ? o : null
  })
}

/**
 * The root disk size, only when the field is set to a whole number in range. Unset means no
 * BlockDeviceMapping at all: the image's own root disk is used, as before the field existed.
 */
function rootVolumeGb(v: unknown): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n >= 8 && n <= 1000 ? n : null
}

/** The image's own root device name (/dev/xvda, /dev/sda1 ...), read from DescribeImages. */
async function rootDeviceName(ctx: ProviderContext, imageId: unknown, region: string) {
  const r = await awsQuery(ctx, 'ec2', 'DescribeImages', { ImageId: [String(imageId)] }, { region })
  const name = text(child(items(r.imagesSet)[0], 'rootDeviceName'))
  if (!name)
    throw new ProviderError(
      'AWS_IMAGE_ROOT_UNKNOWN',
      `AWS did not say which device is the root disk of image ${String(imageId)}, so a root disk size cannot be set. Check the image id and region, or leave the root disk size empty.`,
      { retryable: false }
    )
  return name
}

export const ec2InstanceDef: AwsTypeDef = {
  spec: {
    key: 'aws.ec2_instance',
    label: 'EC2 instance',
    scope: 'app',
    scopes: ['app', 'shared'],
    fields: [
      regionField,
      nameField,
      {
        key: 'instance_type',
        label: 'Instance type',
        kind: 'string',
        required: true,
        pattern: '^[a-z][a-z0-9-]*\\d[a-z0-9-]*\\.[a-z0-9]+$',
        help: 'A change stops and restarts the instance. Above t3.small it bills monthly (admin approval for owners).'
      },
      {
        key: 'image_id',
        label: 'Image (AMI)',
        kind: 'string',
        required: true,
        createOnly: true,
        replaceOnChange: true,
        pattern: '^ami-[0-9a-f]+$'
      },
      {
        key: 'subnet',
        label: 'Subnet',
        kind: 'ref',
        refType: 'aws.subnet',
        required: true,
        replaceOnChange: true
      },
      refList('security_groups', 'Security groups', 'aws.security_group'),
      {
        key: 'key_name',
        label: 'Key pair',
        kind: 'string',
        createOnly: true,
        replaceOnChange: true
      },
      {
        key: 'root_volume_gb',
        label: 'Root disk (GiB)',
        kind: 'number',
        createOnly: true,
        min: 8,
        max: 1000,
        help: "The size of the gp3 root volume, set when the instance is made. Leave it empty to keep the image's own root disk. It is deleted with the instance."
      },
      {
        key: 'user_data',
        label: 'User data',
        kind: 'string',
        createOnly: true,
        help: 'Read at first boot; never read back.'
      },
      {
        key: 'market',
        label: 'Market',
        kind: 'enum',
        createOnly: true,
        replaceOnChange: true,
        options: [
          { value: 'on_demand', label: 'On demand' },
          { value: 'spot', label: 'Spot (persistent, stops when interrupted)' }
        ],
        help: 'Spot runs on spare AWS capacity at a lower price; AWS may stop the instance at any time and starts it again when capacity returns. Never for production.'
      },
      { key: 'private_ip', label: 'Private address', kind: 'string', readOnly: true },
      { key: 'public_ip', label: 'Public address', kind: 'string', readOnly: true },
      {
        key: 'running',
        label: 'Running',
        kind: 'boolean',
        help: 'On = started, off = stopped. A resize sets it on so a retried type change always ends with the instance started.'
      },
      { key: 'spot_request', label: 'Spot request', kind: 'string', readOnly: true },
      { key: 'state_reason', label: 'Why it is in this state', kind: 'string', readOnly: true }
    ],
    estimate: ec2Estimate,
    capabilities: cap(),
    reversible: (f) =>
      f === 'instance_type' || f === 'security_groups' || f === 'name' || f === 'running',
    refs: [
      { field: 'subnet', type: 'aws.subnet' },
      { field: 'security_groups', type: 'aws.security_group', required: false }
    ],
    risk: riskOf((op, d) => {
      const out: Array<'cost' | 'downtime' | 'data_loss'> = []
      const type = op.changes.find((c) => c.field === 'instance_type')
      if (op.kind === 'create' || op.kind === 'replace') {
        if (instanceCost(d?.fields.instance_type) === 'monthly') out.push('cost')
      } else if (op.kind === 'update' && (type || op.changes.some((c) => c.field === 'running'))) {
        out.push('downtime')
        if (type && instanceCost(type.to) === 'monthly' && instanceCost(type.from) === 'none')
          out.push('cost')
      }
      if (op.kind === 'delete' || op.kind === 'replace') out.push('data_loss')
      return out
    }),
    costClass: (d) => instanceCost(d.fields.instance_type)
  },
  probe: ec2Probe('DescribeInstances'),
  checkPlan(desired, obs) {
    // AWS cannot change the type of a spot instance (stopped or not): a new machine does it.
    if (
      obs &&
      isSpot(obs.fields) &&
      desired.fields.instance_type != null &&
      desired.fields.instance_type !== obs.fields.instance_type
    )
      throw new ProviderError(
        'SPOT_TYPE_FIXED',
        'AWS cannot change the instance type of a spot instance. Replace the machine with the new type instead.'
      )
  },
  normalize: (f) => {
    // Neither is read back from EC2 on the instance itself (the root disk is its own volume).
    const { user_data: _omit, root_volume_gb: _root, ...rest } = f
    return rest
  },
  observe: (ctx, id, region) => describeInstance(ctx, id, region),
  async list(ctx, region, token): Promise<AwsListPage> {
    const r = await awsQuery(
      ctx,
      'ec2',
      'DescribeInstances',
      { MaxResults: 100, NextToken: token ?? undefined },
      { region }
    )
    const out: Observed[] = []
    for (const i of reservationInstances(r.reservationSet)) {
      const o = instanceMap(i, region)
      if (o) out.push(o)
    }
    return { items: out, next: ec2Page(text(r.nextToken)) }
  },
  async findExisting(ctx, desired, region) {
    const rid = desired.tags['nivaro-hub:resource']
    return rid ? pickForRow(await instancesByTag(ctx, rid, region)) : null
  },
  findOwn: (ctx, resourceId, region) => instancesByTag(ctx, String(resourceId), region),
  async create(ctx, desired, region, op) {
    const tags = hubTags(desired.tags, desired.fields.name)
    const sgs = Array.isArray(desired.refs.security_groups) ? desired.refs.security_groups : []
    const userData = typeof desired.fields.user_data === 'string' && desired.fields.user_data
    const rootGb = rootVolumeGb(desired.fields.root_volume_gb)
    const deviceName = rootGb
      ? await rootDeviceName(ctx, desired.fields.image_id, region)
      : undefined
    const r = await awsQuery(
      ctx,
      'ec2',
      'RunInstances',
      {
        ImageId: desired.fields.image_id,
        InstanceType: desired.fields.instance_type,
        MinCount: 1,
        MaxCount: 1,
        SubnetId: must(desired.refs.subnet, 'The subnet'),
        SecurityGroupId: sgs.length ? sgs : undefined,
        KeyName: desired.fields.key_name || undefined,
        UserData: userData ? Buffer.from(userData).toString('base64') : undefined,
        BlockDeviceMapping: rootGb
          ? [
              {
                DeviceName: deviceName,
                Ebs: { VolumeSize: rootGb, VolumeType: 'gp3', DeleteOnTermination: true }
              }
            ]
          : undefined,
        InstanceMarketOptions: isSpot(desired.fields) ? SPOT_MARKET_OPTIONS : undefined,
        ClientToken: createToken(desired, op, 'nivaro-i-', { max: 64 }),
        TagSpecification: [...ec2TagSpec('instance', tags), ...ec2TagSpec('volume', tags)]
      },
      { region }
    )
    const madeAt = ctx.now().getTime()
    const id = text(child(items(r.instancesSet)[0], 'instanceId'))
    if (!id)
      throw new ProviderError('AWS_BAD_ANSWER', 'RunInstances answered no id.', { retryable: true })
    // A wait that ends with the instance still not running (or not listed yet) returns the id
    // anyway: once the engine has recorded it, nothing launches a second one.
    await instanceState(ctx, id, region, 'running', madeAt)
    return id
  },
  async update(ctx, id, region, desired, obs, changed) {
    if (changed.has('name'))
      await putTags(ctx, region, id, hubTags(desired.tags, desired.fields.name))
    if (changed.has('security_groups')) {
      const sgs = Array.isArray(desired.refs.security_groups) ? desired.refs.security_groups : []
      await awsQuery(
        ctx,
        'ec2',
        'ModifyInstanceAttribute',
        { InstanceId: id, GroupId: sgs },
        { region }
      )
    }
    let started = false
    if (changed.has('instance_type') && desired.fields.instance_type !== obs.fields.instance_type) {
      const wasRunning = obs.status === 'running'
      if (obs.status !== 'stopped') {
        await awsQuery(ctx, 'ec2', 'StopInstances', { InstanceId: [id] }, { region })
        if (!(await instanceState(ctx, id, region, 'stopped')))
          throw new ProviderError('TIMEOUT', 'The instance did not stop in time.', {
            retryable: true
          })
      }
      await awsQuery(
        ctx,
        'ec2',
        'ModifyInstanceAttribute',
        { InstanceId: id, InstanceType: { Value: desired.fields.instance_type } },
        { region }
      )
      // `running: true` asks for a started box whatever the box was when this try began: a retry
      // after a stop that timed out finds it stopped and must still start it (loccost).
      if (wasRunning || desired.fields.running === true) {
        await awsQuery(ctx, 'ec2', 'StartInstances', { InstanceId: [id] }, { region })
        started = true
      }
    }
    // `running` on its own (the type is already right): a retry after a start that failed.
    if (changed.has('running') && !started) {
      const want = desired.fields.running
      if (want === true && obs.status !== 'running' && obs.status !== 'pending')
        await awsQuery(ctx, 'ec2', 'StartInstances', { InstanceId: [id] }, { region })
      if (want === false && (obs.status === 'running' || obs.status === 'pending'))
        await awsQuery(ctx, 'ec2', 'StopInstances', { InstanceId: [id] }, { region })
    }
  },
  async remove(ctx, id, region) {
    // A persistent spot request outlives its instance and would launch a new one: cancel it first.
    const have = await describeInstance(ctx, id, region)
    const request = have?.fields.spot_request
    if (typeof request === 'string' && request)
      await awsQuery(
        ctx,
        'ec2',
        'CancelSpotInstanceRequests',
        { SpotInstanceRequestId: [request] },
        { region }
      )
    await awsQuery(ctx, 'ec2', 'TerminateInstances', { InstanceId: [id] }, { region })
  }
}

// ── EBS volume ──

export function volumeCost(f: Record<string, unknown>): 'none' | 'monthly' {
  const type = String(f.volume_type ?? 'gp3')
  if (type === 'io1' || type === 'io2') return 'monthly'
  if (type === 'gp3' && (Number(f.iops ?? 0) > 3000 || Number(f.throughput ?? 0) > 125))
    return 'monthly'
  return 'none'
}

function volumeMap(v: XmlValue, region: string): Observed | null {
  const id = text(child(v, 'volumeId'))
  if (!id) return null
  const tags = tagsOf(child(v, 'tagSet'))
  const att = items(child(v, 'attachmentSet'))[0]
  return observed(
    'aws.ebs_volume',
    id,
    region,
    tags.Name ?? null,
    {
      availability_zone: text(child(v, 'availabilityZone')),
      size_gb: int(child(v, 'size')),
      volume_type: text(child(v, 'volumeType')),
      iops: int(child(v, 'iops')),
      throughput: int(child(v, 'throughput')),
      encrypted: flag(child(v, 'encrypted')),
      instance: text(child(att, 'instanceId')) || undefined,
      device: text(child(att, 'device')) || undefined
    },
    tags,
    text(child(v, 'status'))
  )
}

async function describeVolume(ctx: ProviderContext, id: string, region: string) {
  const r = await awsQuery(ctx, 'ec2', 'DescribeVolumes', { VolumeId: [id] }, { region }).catch(
    (e) => {
      if (e instanceof ProviderError && /InvalidVolume/.test(e.code)) return null
      throw e
    }
  )
  const v = r && items(r.volumeSet)[0]
  return v ? volumeMap(v, region) : null
}

/** Waits for the volume to be available; `madeAt` as in instanceState (right after CreateVolume). */
const volumeAvailable = (ctx: ProviderContext, id: string, region: string, madeAt?: number) =>
  waitFor(ctx, async () => {
    const o = await describeVolume(ctx, id, region)
    if (!o) {
      if (madeAt !== undefined) return notListedYet(ctx, madeAt, `volume ${id}`)
      throw new ProviderError('NOT_FOUND', `Volume ${id} is gone.`)
    }
    return o.status === 'available' ? o : null
  })

export const ebsVolumeDef: AwsTypeDef = {
  spec: {
    key: 'aws.ebs_volume',
    label: 'EBS volume',
    scope: 'app',
    scopes: ['app', 'shared'],
    fields: [
      regionField,
      nameField,
      {
        key: 'availability_zone',
        label: 'Availability zone',
        kind: 'string',
        required: true,
        createOnly: true,
        replaceOnChange: true
      },
      {
        key: 'size_gb',
        label: 'Size (GiB)',
        kind: 'number',
        required: true,
        min: 1,
        help: 'Can grow, never shrink.'
      },
      {
        key: 'volume_type',
        label: 'Type',
        kind: 'enum',
        default: 'gp3',
        options: ['gp3', 'gp2', 'io1', 'io2', 'st1', 'sc1'].map((v) => ({ value: v, label: v }))
      },
      { key: 'iops', label: 'Provisioned IOPS', kind: 'number', min: 100 },
      { key: 'throughput', label: 'Throughput (MiB/s)', kind: 'number', min: 125 },
      {
        key: 'encrypted',
        label: 'Encrypted',
        kind: 'boolean',
        default: true,
        createOnly: true,
        replaceOnChange: true
      },
      { key: 'instance', label: 'Attached instance', kind: 'ref', refType: 'aws.ec2_instance' },
      {
        key: 'device',
        label: 'Device name',
        kind: 'string',
        default: '/dev/sdf',
        pattern: '^/dev/[a-z0-9]+$'
      }
    ],
    estimate: ebsEstimate,
    capabilities: cap({ snapshot: true }),
    reversible: (f) => f === 'name' || f === 'instance',
    refs: [{ field: 'instance', type: 'aws.ec2_instance', required: false }],
    risk: riskOf((op, d) => {
      const out: Array<'cost' | 'data_loss' | 'downtime'> = []
      if (op.kind === 'delete' || op.kind === 'replace') out.push('data_loss')
      if (
        (op.kind === 'create' || op.kind === 'replace') &&
        volumeCost(d?.fields ?? {}) === 'monthly'
      )
        out.push('cost')
      if (
        op.kind === 'update' &&
        d &&
        volumeCost(d.fields) === 'monthly' &&
        op.changes.some((c) => ['iops', 'throughput', 'volume_type'].includes(c.field))
      )
        out.push('cost')
      if (op.kind === 'update' && op.changes.some((c) => c.field === 'instance'))
        out.push('downtime')
      return out
    }),
    costClass: (d) => volumeCost(d.fields)
  },
  probe: ec2Probe('DescribeVolumes'),
  checkPlan(desired, obs) {
    const want = Number(desired.fields.size_gb)
    const have = Number(obs?.fields.size_gb)
    if (obs && Number.isFinite(want) && Number.isFinite(have) && want < have)
      throw new ProviderError(
        'VOLUME_SHRINK_REFUSED',
        `A volume cannot shrink (${have} GiB to ${want} GiB). Create a smaller volume and copy the data instead.`
      )
  },
  observe: (ctx, id, region) => describeVolume(ctx, id, region),
  async list(ctx, region, token): Promise<AwsListPage> {
    const r = await awsQuery(
      ctx,
      'ec2',
      'DescribeVolumes',
      { MaxResults: 100, NextToken: token ?? undefined },
      { region }
    )
    const out: Observed[] = []
    for (const v of items(r.volumeSet)) {
      const o = volumeMap(v, region)
      if (o) out.push(o)
    }
    return { items: out, next: ec2Page(text(r.nextToken)) }
  },
  findExisting: findByResourceTag('DescribeVolumes', 'volumeSet', volumeMap),
  findOwn: ownByResourceTag('DescribeVolumes', 'volumeSet', volumeMap, ['deleting', 'deleted']),
  async create(ctx, desired, region, op) {
    const f = desired.fields
    const r = await awsQuery(
      ctx,
      'ec2',
      'CreateVolume',
      {
        AvailabilityZone: f.availability_zone,
        Size: f.size_gb,
        VolumeType: f.volume_type ?? 'gp3',
        Iops: f.iops || undefined,
        Throughput: f.throughput || undefined,
        Encrypted: f.encrypted ?? true,
        ClientToken: createToken(desired, op, 'nivaro-v-', { max: 64 }),
        TagSpecification: ec2TagSpec('volume', hubTags(desired.tags, f.name))
      },
      { region }
    )
    const madeAt = ctx.now().getTime()
    const id = text(child(r, 'volumeId'))
    if (!id)
      throw new ProviderError('AWS_BAD_ANSWER', 'CreateVolume answered no id.', { retryable: true })
    const inst = desired.refs.instance
    if (typeof inst === 'string' && inst) {
      await volumeAvailable(ctx, id, region, madeAt)
      await awsQuery(
        ctx,
        'ec2',
        'AttachVolume',
        { VolumeId: id, InstanceId: inst, Device: f.device ?? '/dev/sdf' },
        { region }
      )
    }
    return id
  },
  async update(ctx, id, region, desired, obs, changed) {
    const f = desired.fields
    if (changed.has('name')) await putTags(ctx, region, id, hubTags(desired.tags, f.name))
    if (['size_gb', 'volume_type', 'iops', 'throughput'].some((k) => changed.has(k)))
      await awsQuery(
        ctx,
        'ec2',
        'ModifyVolume',
        {
          VolumeId: id,
          Size: changed.has('size_gb') ? f.size_gb : undefined,
          VolumeType: changed.has('volume_type') ? f.volume_type : undefined,
          Iops: changed.has('iops') ? f.iops : undefined,
          Throughput: changed.has('throughput') ? f.throughput : undefined
        },
        { region }
      )
    if (changed.has('instance')) {
      const want = typeof desired.refs.instance === 'string' ? desired.refs.instance : ''
      if (obs.fields.instance && obs.fields.instance !== want) {
        await awsQuery(ctx, 'ec2', 'DetachVolume', { VolumeId: id }, { region })
        await volumeAvailable(ctx, id, region)
      }
      if (want && obs.fields.instance !== want)
        await awsQuery(
          ctx,
          'ec2',
          'AttachVolume',
          { VolumeId: id, InstanceId: want, Device: f.device ?? '/dev/sdf' },
          { region }
        )
    }
  },
  async snapshot(ctx, id, region) {
    const r = await awsQuery(
      ctx,
      'ec2',
      'CreateSnapshot',
      {
        VolumeId: id,
        Description: `Nivaro Hub snapshot before change of ${id}`,
        TagSpecification: ec2TagSpec('snapshot', {
          'nivaro-hub:managed': 'true',
          'nivaro-hub:source': id
        })
      },
      { region }
    )
    const snap = text(child(r, 'snapshotId'))
    if (!snap)
      throw new ProviderError('AWS_BAD_ANSWER', 'CreateSnapshot answered no id.', {
        retryable: true
      })
    return {
      kind: 'ebs_snapshot',
      id: snap,
      label: `Snapshot of ${id}`,
      createdAt: ctx.now().toISOString()
    }
  },
  async remove(ctx, id, region) {
    const have = await describeVolume(ctx, id, region)
    if (have?.fields.instance) {
      await awsQuery(ctx, 'ec2', 'DetachVolume', { VolumeId: id }, { region })
      await volumeAvailable(ctx, id, region)
    }
    await awsQuery(ctx, 'ec2', 'DeleteVolume', { VolumeId: id }, { region })
  }
}

export const computeDefs: AwsTypeDef[] = [ec2InstanceDef, ebsVolumeDef]
export type { PlannedOp }
