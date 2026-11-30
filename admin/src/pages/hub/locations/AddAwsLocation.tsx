import { ErrorNotice } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ChevronLeft, Cloud } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { SimpleSelect, type SimpleSelectOption } from '@/components/ui/simple-select'
import { useAuth } from '@/lib/auth'
import { useGoBack } from '@/lib/nav'
import { cn } from '@/lib/utils'
import { HUB_KEY_PATTERN } from '../hub-api'
import {
  ChoiceCombobox,
  Field,
  ghostButton,
  SectionCard,
  segmentButton,
  segmentGroup
} from '../hub-parts'
import {
  fetchConnections,
  fetchResources,
  type HubResource,
  providerKeys
} from '../providers/providers-api'
import { ConnectionPicker, ManagedResourcePicker } from '../providers/ResourcePickers'
import {
  exposureWords,
  fetchHubAddress,
  type LocationInput,
  type LocationPlan,
  locationError,
  locationKeys,
  locationPath,
  locationStepLabel,
  monthly,
  partLabel,
  planLocation,
  startLocation
} from './locations-api'
import { SpotPlanNote } from './SpotPlanNote'

/**
 * Add an AWS deploy location (Hosting → Deploy locations, administrators): the form says what to
 * make — network, machine, names and TLS, which addresses may reach the agent, an optional shared
 * database — then the Hub's plan lists every part with its monthly cost, what is open to the
 * internet and what Remove would delete. Start sends the plan_hash of exactly that plan.
 */
export default function AddAwsLocation() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  const back = useGoBack('/hub/drivers')
  const [plan, setPlan] = useState<LocationPlan | null>(null)
  const [draft, setDraft] = useState<LocationDraft>(EMPTY_LOCATION_DRAFT)
  const planning = useMutation({
    mutationFn: (input: LocationInput) => planLocation(input),
    onSuccess: setPlan
  })
  // A new plan replaces the old one; the form keeps what the person typed.
  const replan = () => planning.mutate(locationInputOf(draft))

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <header className='shrink-0 border-b border-slate-200 bg-white px-4 py-3 sm:px-6 dark:border-border dark:bg-card'>
        <button type='button' className={cn(ghostButton, '-ml-2.5')} onClick={back}>
          <ChevronLeft className='h-3.5 w-3.5' aria-hidden /> Deploy locations
        </button>
        <h1 className='m-0 mt-1 flex items-center gap-2 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
          <Cloud className='h-4 w-4 shrink-0 text-slate-500 dark:text-muted-foreground' />
          Add an AWS deploy location
        </h1>
        <p className='m-0 mt-0.5 max-w-[72ch] text-[12px] text-slate-500 dark:text-muted-foreground'>
          The Hub makes a network and a machine in your AWS account, starts Docker, Traefik and the
          Hub agent on it, and adds it here as a Docker deploy location apps can be created on.
        </p>
      </header>
      <div className='relative flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        {!isAdmin ? (
          <p className='m-0 text-[13px] text-slate-600 dark:text-muted-foreground'>
            Only administrators add deploy locations.
          </p>
        ) : plan ? (
          <PlanReview
            // A new plan (after STALE_PLAN → Plan again) is a new review: its Start starts fresh.
            key={plan.plan_hash}
            plan={plan}
            onBack={() => setPlan(null)}
            onReplan={replan}
            replanning={planning.isPending}
            replanError={planning.error}
          />
        ) : (
          <LocationForm
            draft={draft}
            onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
            planning={planning.isPending}
            failure={planning.error}
            onPlan={replan}
            onCancel={back}
          />
        )}
      </div>
    </div>
  )
}

// ─── The draft ────────────────────────────────────────────────────────────────

export interface LocationDraft {
  key: string
  name: string
  connectionId: number | null
  region: string
  networkMode: 'new' | 'existing'
  cidr: string
  vpcId: number | null
  subnetA: number | null
  subnetB: number | null
  instanceType: string
  rootGb: string
  keyName: string
  zoneId: number | null
  tlsMode: 'letsencrypt' | 'load_balancer'
  acmeEmail: string
  /** Comma or space separated IPv4 ranges the agent port is open to. */
  hubCidrs: string
  /** Open the agent port to the whole internet (0.0.0.0/0). */
  anywhere: boolean
  sharedDb: boolean
  /** Where the shared database lives: an RDS server in the location's network, or Neon. */
  dbProvider: 'rds' | 'neon'
  dbClass: string
  dbStorage: string
  /** The Neon connection the project is made on (dbProvider neon). */
  neonConnectionId: number | null
  /** PostgreSQL major version of the Neon project. */
  neonPg: string
  /** loccost: the machine runs on spot capacity (never for production). */
  spot: boolean
}

export const EMPTY_LOCATION_DRAFT: LocationDraft = {
  key: '',
  name: '',
  connectionId: null,
  region: '',
  networkMode: 'new',
  cidr: '10.40.0.0/16',
  vpcId: null,
  subnetA: null,
  subnetB: null,
  instanceType: 't3.medium',
  rootGb: '40',
  keyName: '',
  zoneId: null,
  tlsMode: 'letsencrypt',
  acmeEmail: '',
  hubCidrs: '',
  anywhere: false,
  sharedDb: false,
  dbProvider: 'rds',
  dbClass: 'db.t4g.micro',
  dbStorage: '20',
  neonConnectionId: null,
  neonPg: '17',
  spot: false
}

/** AWS regions Neon serves (Neon's `aws-<region>`; the project is made in the location's). */
export const NEON_AWS_REGIONS: readonly string[] = [
  'us-east-1',
  'us-east-2',
  'us-west-2',
  'eu-central-1',
  'eu-west-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'sa-east-1'
]

const NEON_PG_OPTIONS: SimpleSelectOption[] = ['17', '16', '15', '14'].map((v) => ({
  value: v,
  label: `PostgreSQL ${v}`
}))

const cidrList = (raw: string) =>
  raw
    .split(/[\s,]+/)
    .map((c) => c.trim())
    .filter(Boolean)

/** An IPv4 range a.b.c.d/nn whose prefix lies in [min, max]. */
function isCidr(v: string, min = 0, max = 32): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v.trim())
  if (!m) return false
  const prefix = Number(m[5])
  return m.slice(1, 5).every((o) => Number(o) <= 255) && prefix >= min && prefix <= max
}

const INSTANCE_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/
const DB_CLASS = /^db\.[a-z0-9-]+\.[a-z0-9]+$/
const wholeIn = (v: string, lo: number, hi: number) => {
  const n = Number(v)
  return /^\d+$/.test(v.trim()) && n >= lo && n <= hi
}

export function locationDraftErrors(d: LocationDraft): Record<string, string> {
  const twoZones = d.tlsMode === 'load_balancer' || d.sharedDb
  const neonDb = d.sharedDb && d.dbProvider === 'neon'
  const rdsDb = d.sharedDb && d.dbProvider !== 'neon'
  return {
    key: HUB_KEY_PATTERN.test(d.key.trim())
      ? ''
      : 'Lower-case letters, digits and dashes, starting with a letter',
    name: d.name.trim() ? '' : 'Give the location a name',
    connection: d.connectionId ? '' : 'Pick the AWS connection',
    region: d.region.trim() ? '' : 'Pick a region',
    cidr: d.networkMode === 'new' && !isCidr(d.cidr, 16, 24) ? 'A range from /16 to /24' : '',
    vpc: d.networkMode === 'existing' && !d.vpcId ? 'Pick the VPC' : '',
    subnetA: d.networkMode === 'existing' && !d.subnetA ? 'Pick a public subnet' : '',
    subnetB:
      d.networkMode === 'existing' && twoZones && !d.subnetB
        ? 'Pick a public subnet in another availability zone'
        : d.subnetB && d.subnetB === d.subnetA
          ? 'Pick a different subnet'
          : '',
    instanceType: INSTANCE_TYPE.test(d.instanceType.trim()) ? '' : 'For example t3.medium',
    rootGb: wholeIn(d.rootGb, 8, 16384) ? '' : 'From 8 to 16384 GB',
    zone: d.zoneId ? '' : 'Pick the hosted zone app names go in',
    acmeEmail:
      d.tlsMode === 'letsencrypt' && d.acmeEmail.trim() && !/^\S+@\S+\.\S+$/.test(d.acmeEmail)
        ? 'An email address'
        : '',
    hubCidrs: d.anywhere
      ? ''
      : cidrList(d.hubCidrs).length === 0
        ? 'At least one address range, e.g. 203.0.113.7/32'
        : cidrList(d.hubCidrs).every((c) => isCidr(c))
          ? ''
          : 'Write each range as a.b.c.d/nn',
    dbClass: rdsDb && !DB_CLASS.test(d.dbClass.trim()) ? 'For example db.t4g.micro' : '',
    dbStorage: rdsDb && !wholeIn(d.dbStorage, 20, 65536) ? 'From 20 to 65536 GB' : '',
    neonConnection: neonDb && !d.neonConnectionId ? 'Pick the Neon connection' : '',
    neonRegion:
      neonDb && d.region.trim() && !NEON_AWS_REGIONS.includes(d.region.trim())
        ? `Neon has no region in ${d.region.trim()}. Pick Amazon RDS, or a location region Neon serves.`
        : ''
  }
}

export function locationInputOf(d: LocationDraft): LocationInput {
  const subnets = [d.subnetA, d.subnetB].filter((s): s is number => s != null)
  return {
    key: d.key.trim(),
    name: d.name.trim(),
    connection_id: d.connectionId ?? 0,
    region: d.region.trim(),
    network:
      d.networkMode === 'new'
        ? { cidr: d.cidr.trim() }
        : { vpc_id: d.vpcId ?? 0, subnet_ids: subnets },
    instance_type: d.instanceType.trim(),
    root_volume_gb: Number(d.rootGb),
    ...(d.spot ? { market: 'spot' as const } : {}),
    ...(d.keyName.trim() ? { key_name: d.keyName.trim() } : {}),
    zone_resource_id: d.zoneId ?? 0,
    tls_mode: d.tlsMode,
    ...(d.tlsMode === 'letsencrypt' && d.acmeEmail.trim()
      ? { acme_email: d.acmeEmail.trim() }
      : {}),
    hub_cidrs: d.anywhere ? ['0.0.0.0/0'] : cidrList(d.hubCidrs),
    shared_database: !d.sharedDb
      ? null
      : d.dbProvider === 'neon'
        ? {
            engine: 'postgres',
            provider: 'neon',
            connection_id: d.neonConnectionId ?? 0,
            pg_version: d.neonPg
          }
        : { engine: 'postgres', instance_class: d.dbClass.trim(), storage_gb: Number(d.dbStorage) }
  }
}

// ─── The form ─────────────────────────────────────────────────────────────────

function LocationForm({
  draft: d,
  onChange,
  planning,
  failure,
  onPlan,
  onCancel
}: {
  draft: LocationDraft
  onChange: (patch: Partial<LocationDraft>) => void
  planning: boolean
  failure: unknown
  onPlan: () => void
  onCancel: () => void
}) {
  const [tried, setTried] = useState(false)
  const errors = locationDraftErrors(d)
  const invalid = Object.values(errors).some(Boolean)
  const show = (k: string) => (tried ? errors[k] || null : null)
  const connections = useQuery({ queryKey: providerKeys.connections(), queryFn: fetchConnections })
  const regions =
    connections.data?.find((c) => c.id === d.connectionId)?.field_options?.regions ?? []
  // The Hub's own outgoing address, filled in once (the person may change it).
  const address = useQuery({ queryKey: locationKeys.hubAddress(), queryFn: fetchHubAddress })
  const filled = useRef(false)
  useEffect(() => {
    if (filled.current || !address.data?.address) return
    filled.current = true
    if (!d.hubCidrs.trim()) onChange({ hubCidrs: address.data.address })
  }, [address.data, d.hubCidrs, onChange])
  const twoZones = d.tlsMode === 'load_balancer' || d.sharedDb
  const id = (f: string) => `aws-location-${f}`
  const byConnection = d.connectionId ? { connection: d.connectionId } : {}
  // Subnets of the picked VPC only: by the Hub's own ref, or by the VPC id AWS reports.
  const vpcs = useQuery({
    queryKey: providerKeys.resources({ ...byConnection, type: 'aws.vpc' }),
    queryFn: () => fetchResources({ ...byConnection, type: 'aws.vpc' }),
    enabled: d.networkMode === 'existing'
  })
  const vpcExternal = vpcs.data?.find((v) => v.id === d.vpcId)?.external_id ?? null
  const inVpc = (r: HubResource) =>
    d.vpcId != null &&
    (r.refs?.some((x) => x.field === 'vpc' && x.resourceId === d.vpcId) ||
      (!!vpcExternal && r.observed?.fields?.vpc === vpcExternal))

  return (
    <div className='max-w-[880px] space-y-4'>
      <SectionCard title='Where'>
        <div className='grid grid-cols-1 gap-4 p-4 sm:grid-cols-2'>
          <Field
            id={id('name')}
            label='Name'
            hint='How it is listed under Deploy locations.'
            error={show('name')}
          >
            <Input
              id={id('name')}
              value={d.name}
              onChange={(e) => onChange({ name: e.target.value })}
              placeholder='US East (AWS)'
              className='h-8 text-[13px]'
            />
          </Field>
          <Field
            id={id('key')}
            label='Key'
            hint='Names its AWS parts; it cannot change later.'
            error={show('key')}
          >
            <Input
              id={id('key')}
              value={d.key}
              onChange={(e) => onChange({ key: e.target.value })}
              placeholder='aws-east'
              autoComplete='off'
              spellCheck={false}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
          <Field id={id('connection')} label='AWS connection' error={show('connection')}>
            <ConnectionPicker
              id={id('connection')}
              provider='aws'
              value={d.connectionId}
              onChange={(v) =>
                // Network, zone and subnets belong to a connection: a new one starts them clean.
                onChange({
                  connectionId: v,
                  region: '',
                  vpcId: null,
                  subnetA: null,
                  subnetB: null,
                  zoneId: null
                })
              }
              placeholder='Pick an AWS connection'
            />
          </Field>
          <Field id={id('region')} label='Region' error={show('region')}>
            {regions.length ? (
              <ChoiceCombobox
                id={id('region')}
                value={d.region}
                onChange={(v) => onChange({ region: v })}
                options={regions.map((r) => ({ value: r, label: r }))}
                placeholder='Pick a region'
                mono
              />
            ) : (
              <Input
                id={id('region')}
                value={d.region}
                onChange={(e) => onChange({ region: e.target.value })}
                placeholder='us-east-1'
                spellCheck={false}
                className='h-8 font-mono text-[13px]'
              />
            )}
          </Field>
        </div>
      </SectionCard>

      <SectionCard
        title='Network'
        description='A load balancer or a shared database needs public subnets in two availability zones.'
      >
        <div className='space-y-4 p-4'>
          <fieldset className={segmentGroup}>
            <legend className='sr-only'>Network</legend>
            <button
              type='button'
              aria-pressed={d.networkMode === 'new'}
              className={segmentButton(d.networkMode === 'new')}
              onClick={() => onChange({ networkMode: 'new' })}
            >
              Make a new network
            </button>
            <button
              type='button'
              aria-pressed={d.networkMode === 'existing'}
              className={segmentButton(d.networkMode === 'existing')}
              onClick={() => onChange({ networkMode: 'existing' })}
            >
              Use an existing VPC
            </button>
          </fieldset>
          {d.networkMode === 'new' ? (
            <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
              <Field
                id={id('cidr')}
                label='VPC address range'
                hint='Split into two public subnets in two availability zones.'
                error={show('cidr')}
              >
                <Input
                  id={id('cidr')}
                  value={d.cidr}
                  onChange={(e) => onChange({ cidr: e.target.value })}
                  spellCheck={false}
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
            </div>
          ) : (
            <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
              <div className='sm:col-span-2'>
                <Field
                  id={id('vpc')}
                  label='VPC'
                  hint='A VPC the Hub manages. Remove never deletes it.'
                  error={show('vpc')}
                >
                  <ManagedResourcePicker
                    id={id('vpc')}
                    type='aws.vpc'
                    value={d.vpcId}
                    onChange={(v) => onChange({ vpcId: v, subnetA: null, subnetB: null })}
                    filter={byConnection}
                    placeholder='Pick a VPC'
                  />
                </Field>
              </div>
              <Field id={id('subnet-a')} label='Public subnet' error={show('subnetA')}>
                <ManagedResourcePicker
                  id={id('subnet-a')}
                  type='aws.subnet'
                  value={d.subnetA}
                  onChange={(v) => onChange({ subnetA: v })}
                  filter={byConnection}
                  where={inVpc}
                  placeholder='Pick a subnet'
                />
              </Field>
              <Field
                id={id('subnet-b')}
                label={twoZones ? 'Second public subnet' : 'Second public subnet (optional)'}
                hint='In another availability zone.'
                error={show('subnetB')}
              >
                <ManagedResourcePicker
                  id={id('subnet-b')}
                  type='aws.subnet'
                  value={d.subnetB}
                  onChange={(v) => onChange({ subnetB: v })}
                  filter={byConnection}
                  where={inVpc}
                  placeholder='Pick a subnet'
                  allowNone={twoZones ? undefined : 'None'}
                />
              </Field>
            </div>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title='Machine'
        description='Amazon Linux 2023, the newest image the region has. Uploads and bundled Redis live on its disk.'
      >
        <div className='grid grid-cols-1 gap-4 p-4 sm:grid-cols-3'>
          <Field id={id('type')} label='Instance type' error={show('instanceType')}>
            <SimpleSelect
              value={d.instanceType}
              onChange={(v) => onChange({ instanceType: v })}
              options={instanceTypeOptions(d.instanceType)}
              ariaLabel='Instance type'
              className='h-8 font-mono text-[13px]'
              triggerProps={{ id: id('type') }}
            />
          </Field>
          <Field id={id('disk')} label='Disk (GB)' error={show('rootGb')}>
            <Input
              id={id('disk')}
              value={d.rootGb}
              onChange={(e) => onChange({ rootGb: e.target.value })}
              inputMode='numeric'
              className='h-8 font-mono text-[13px] tabular-nums'
            />
          </Field>
          <Field
            id={id('keypair')}
            label='Key pair (optional)'
            hint='For break-glass SSH only. Port 22 is never opened.'
          >
            <Input
              id={id('keypair')}
              value={d.keyName}
              onChange={(e) => onChange({ keyName: e.target.value })}
              spellCheck={false}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
        </div>
        <label
          htmlFor={id('spot')}
          className='flex items-start gap-2 border-t border-slate-200 px-4 py-3 dark:border-border'
        >
          <Checkbox
            id={id('spot')}
            className='mt-0.5'
            checked={d.spot}
            onCheckedChange={(v) => onChange({ spot: v === true })}
          />
          <span className='min-w-0'>
            <span className='block text-[12.5px] text-slate-800 dark:text-foreground'>
              Spot machine, for non-production only
            </span>
            <span className='block text-[12px] text-slate-500 dark:text-muted-foreground'>
              Runs on spare AWS capacity, usually well under half the price. AWS may stop it at any
              time and starts the same machine again when capacity returns; the Hub tells the owners
              and offers a new machine meanwhile. Production environments are never placed here.
            </span>
          </span>
        </label>
      </SectionCard>

      <SectionCard title='Names and certificates'>
        <div className='space-y-4 p-4'>
          <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
            <Field
              id={id('zone')}
              label='Hosted zone'
              hint='App names are made here, e.g. orders.<zone>.'
              error={show('zone')}
            >
              <ManagedResourcePicker
                id={id('zone')}
                type='aws.route53_zone'
                value={d.zoneId}
                onChange={(v) => onChange({ zoneId: v })}
                filter={byConnection}
                placeholder='Pick a Route 53 zone'
              />
            </Field>
          </div>
          <fieldset className='m-0 space-y-2 border-0 p-0'>
            <legend className='mb-1.5 p-0 text-[12px] font-medium text-slate-700 dark:text-foreground'>
              Certificates
            </legend>
            <div className={segmentGroup}>
              <button
                type='button'
                aria-pressed={d.tlsMode === 'letsencrypt'}
                className={segmentButton(d.tlsMode === 'letsencrypt')}
                onClick={() => onChange({ tlsMode: 'letsencrypt' })}
              >
                Let’s Encrypt on the machine
              </button>
              <button
                type='button'
                aria-pressed={d.tlsMode === 'load_balancer'}
                className={segmentButton(d.tlsMode === 'load_balancer')}
                onClick={() => onChange({ tlsMode: 'load_balancer' })}
              >
                AWS load balancer
              </button>
            </div>
            <p className='m-0 max-w-[72ch] text-[11px] text-slate-500 dark:text-muted-foreground'>
              {d.tlsMode === 'letsencrypt'
                ? 'Traefik on the machine gets a certificate for each app name. Cheapest; the machine’s ports 80 and 443 face the internet.'
                : 'One wildcard certificate on an AWS load balancer; the machine takes traffic only from it. Costs more each month, and app names must sit one level under the zone.'}
            </p>
          </fieldset>
          {d.tlsMode === 'letsencrypt' && (
            <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
              <Field
                id={id('acme')}
                label='Email for Let’s Encrypt (optional)'
                hint='Let’s Encrypt writes here before a certificate expires.'
                error={show('acmeEmail')}
              >
                <Input
                  id={id('acme')}
                  value={d.acmeEmail}
                  onChange={(e) => onChange({ acmeEmail: e.target.value })}
                  type='email'
                  className='h-8 text-[13px]'
                />
              </Field>
            </div>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title='Who may reach the agent'
        description='The Hub agent’s port opens only to these addresses. The Hub’s own outgoing address is filled in.'
      >
        <div className='space-y-3 p-4'>
          <Field
            id={id('cidrs')}
            label='Address ranges'
            hint={
              address.isPending
                ? 'Finding the Hub’s address…'
                : address.data?.address
                  ? `The Hub reaches the internet from ${address.data.address}.`
                  : 'The Hub could not find its own address: type it.'
            }
            error={show('hubCidrs')}
          >
            <Input
              id={id('cidrs')}
              value={d.anywhere ? '0.0.0.0/0' : d.hubCidrs}
              onChange={(e) => onChange({ hubCidrs: e.target.value })}
              disabled={d.anywhere}
              spellCheck={false}
              placeholder='203.0.113.7/32'
              className='h-8 max-w-[480px] font-mono text-[13px]'
            />
          </Field>
          <label
            htmlFor={id('anywhere')}
            className='flex items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'
          >
            <Checkbox
              id={id('anywhere')}
              checked={d.anywhere}
              onCheckedChange={(v) => onChange({ anywhere: v === true })}
            />
            Anywhere
          </label>
          {d.anywhere && (
            <ExposureNote
              lines={['The Hub agent’s port. Only its token and pinned certificate guard it.']}
            />
          )}
        </div>
      </SectionCard>

      <SectionCard
        title='Shared database'
        description='One PostgreSQL server for the apps on this location; each app gets its own database on it. It bills from the day it is made.'
      >
        <div className='space-y-3 p-4'>
          <label
            htmlFor={id('shared-db')}
            className='flex items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'
          >
            <Checkbox
              id={id('shared-db')}
              checked={d.sharedDb}
              onCheckedChange={(v) => onChange({ sharedDb: v === true })}
            />
            Make a shared database server
          </label>
          {d.sharedDb && (
            <fieldset className={segmentGroup}>
              <legend className='sr-only'>Where the shared database lives</legend>
              <button
                type='button'
                aria-pressed={d.dbProvider === 'rds'}
                className={segmentButton(d.dbProvider === 'rds')}
                onClick={() => onChange({ dbProvider: 'rds' })}
              >
                Amazon RDS
              </button>
              <button
                type='button'
                aria-pressed={d.dbProvider === 'neon'}
                className={segmentButton(d.dbProvider === 'neon')}
                onClick={() => onChange({ dbProvider: 'neon' })}
              >
                Neon
              </button>
            </fieldset>
          )}
          {d.sharedDb && d.dbProvider === 'neon' && (
            <div className='space-y-3'>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-3'>
                <div className='sm:col-span-2'>
                  <Field
                    id={id('neon-connection')}
                    label='Neon connection'
                    hint='The Neon organisation the project is made in.'
                    error={show('neonConnection')}
                  >
                    <ConnectionPicker
                      id={id('neon-connection')}
                      provider='neon'
                      value={d.neonConnectionId}
                      onChange={(v) => onChange({ neonConnectionId: v })}
                      placeholder='Pick a Neon connection'
                    />
                  </Field>
                </div>
                <Field id={id('neon-pg')} label='PostgreSQL'>
                  <SimpleSelect
                    value={d.neonPg}
                    onChange={(v) => onChange({ neonPg: v })}
                    options={NEON_PG_OPTIONS}
                    ariaLabel='PostgreSQL version'
                    className='h-8 text-[13px]'
                    triggerProps={{ id: id('neon-pg') }}
                  />
                </Field>
              </div>
              {errors.neonRegion ? (
                <p className='m-0 text-[12px] text-red-600 dark:text-red-400'>
                  {errors.neonRegion}
                </p>
              ) : (
                <p className='m-0 text-[12px] leading-snug text-slate-600 dark:text-slate-300'>
                  One Neon project
                  {d.region.trim() ? (
                    <>
                      {' '}
                      in <span className='font-mono'>aws-{d.region.trim()}</span>
                    </>
                  ) : null}
                  , next to the machine. Apps reach it over the internet with a password over TLS.
                  Remove deletes the project and every database in it.
                </p>
              )}
            </div>
          )}
          {d.sharedDb && d.dbProvider === 'rds' && (
            <div className='grid grid-cols-1 gap-4 sm:grid-cols-3'>
              <Field id={id('db-class')} label='Instance class' error={show('dbClass')}>
                <Input
                  id={id('db-class')}
                  value={d.dbClass}
                  onChange={(e) => onChange({ dbClass: e.target.value })}
                  spellCheck={false}
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
              <Field id={id('db-storage')} label='Storage (GB)' error={show('dbStorage')}>
                <Input
                  id={id('db-storage')}
                  value={d.dbStorage}
                  onChange={(e) => onChange({ dbStorage: e.target.value })}
                  inputMode='numeric'
                  className='h-8 font-mono text-[13px] tabular-nums'
                />
              </Field>
            </div>
          )}
        </div>
      </SectionCard>

      {failure != null && (
        <ErrorNotice description={locationError(failure, 'Could not plan the location')} />
      )}

      <div className='flex flex-wrap items-center gap-2'>
        <Button
          size='sm'
          className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          disabled={planning}
          onClick={() => {
            setTried(true)
            if (!invalid) onPlan()
          }}
        >
          {planning ? 'Planning…' : 'Plan'}
        </Button>
        <Button size='sm' variant='ghost' className='h-8' onClick={onCancel}>
          Cancel
        </Button>
        {tried && invalid && (
          <span className='text-[12px] text-red-600 dark:text-red-400'>
            Some fields need a look.
          </span>
        )}
      </div>
    </div>
  )
}

/** The "open to the whole internet" callout (plan review and the Anywhere choice). */
export function ExposureNote({ lines }: { lines: string[] }) {
  return (
    <div
      role='note'
      className='rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 dark:border-amber-800/70 dark:bg-amber-950/30'
    >
      <p className='m-0 flex items-center gap-1.5 text-[12px] font-semibold text-amber-900 dark:text-amber-200'>
        <AlertTriangle className='h-3.5 w-3.5 shrink-0' aria-hidden />
        Open to the whole internet
      </p>
      <ul className='m-0 mt-1 list-disc space-y-0.5 pl-5 text-[12px] text-amber-900 dark:text-amber-100'>
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The machine sizes a location offers: current (Nitro) types only, since the Hub reads a new box's
 * console the way only Nitro types allow. Graviton (arm) types are listed too: every image a
 * location runs is built for amd64 and arm64, and the plan picks the arm Amazon Linux image for
 * them. Sizes are AWS's published vCPU and memory.
 */
export const INSTANCE_TYPES: SimpleSelectOption[] = [
  { value: 't3.small', label: 't3.small · 2 vCPU, 2 GiB', group: 'Burstable (small apps)' },
  { value: 't3.medium', label: 't3.medium · 2 vCPU, 4 GiB', group: 'Burstable (small apps)' },
  { value: 't3.large', label: 't3.large · 2 vCPU, 8 GiB', group: 'Burstable (small apps)' },
  { value: 't3.xlarge', label: 't3.xlarge · 4 vCPU, 16 GiB', group: 'Burstable (small apps)' },
  {
    value: 't3a.medium',
    label: 't3a.medium · 2 vCPU, 4 GiB (AMD)',
    group: 'Burstable (small apps)'
  },
  { value: 't3a.large', label: 't3a.large · 2 vCPU, 8 GiB (AMD)', group: 'Burstable (small apps)' },
  {
    value: 'm7i.large',
    label: 'm7i.large · 2 vCPU, 8 GiB',
    group: 'General purpose (steady load)'
  },
  {
    value: 'm7i.xlarge',
    label: 'm7i.xlarge · 4 vCPU, 16 GiB',
    group: 'General purpose (steady load)'
  },
  {
    value: 'm7i.2xlarge',
    label: 'm7i.2xlarge · 8 vCPU, 32 GiB',
    group: 'General purpose (steady load)'
  },
  { value: 'c7i.large', label: 'c7i.large · 2 vCPU, 4 GiB', group: 'Compute heavy' },
  { value: 'c7i.xlarge', label: 'c7i.xlarge · 4 vCPU, 8 GiB', group: 'Compute heavy' },
  { value: 'r7i.large', label: 'r7i.large · 2 vCPU, 16 GiB', group: 'Memory heavy' },
  { value: 'r7i.xlarge', label: 'r7i.xlarge · 4 vCPU, 32 GiB', group: 'Memory heavy' },
  { value: 't4g.small', label: 't4g.small · 2 vCPU, 2 GiB', group: 'Graviton (arm, lower cost)' },
  { value: 't4g.medium', label: 't4g.medium · 2 vCPU, 4 GiB', group: 'Graviton (arm, lower cost)' },
  { value: 't4g.large', label: 't4g.large · 2 vCPU, 8 GiB', group: 'Graviton (arm, lower cost)' },
  {
    value: 't4g.xlarge',
    label: 't4g.xlarge · 4 vCPU, 16 GiB',
    group: 'Graviton (arm, lower cost)'
  },
  { value: 'm7g.large', label: 'm7g.large · 2 vCPU, 8 GiB', group: 'Graviton (arm, lower cost)' },
  {
    value: 'm7g.xlarge',
    label: 'm7g.xlarge · 4 vCPU, 16 GiB',
    group: 'Graviton (arm, lower cost)'
  },
  { value: 'c7g.large', label: 'c7g.large · 2 vCPU, 4 GiB', group: 'Graviton (arm, lower cost)' },
  { value: 'r7g.large', label: 'r7g.large · 2 vCPU, 16 GiB', group: 'Graviton (arm, lower cost)' }
]

/** The list, plus the current value when it is not in it (a plan made before), so it still shows. */
export function instanceTypeOptions(current: string): SimpleSelectOption[] {
  const v = current.trim()
  return !v || INSTANCE_TYPES.some((o) => o.value === v)
    ? INSTANCE_TYPES
    : [{ value: v, label: v }, ...INSTANCE_TYPES]
}

/** Why the priced plan cannot be built yet (the release has no image digests): Start stays off. */
function BlockedNote({ lines }: { lines: string[] }) {
  return (
    <div
      role='note'
      className='rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 dark:border-amber-800/70 dark:bg-amber-950/30'
    >
      <p className='m-0 flex items-center gap-1.5 text-[12px] font-semibold text-amber-900 dark:text-amber-200'>
        <AlertTriangle className='h-3.5 w-3.5 shrink-0' aria-hidden />
        Priced, but it can't be built yet
      </p>
      <ul className='m-0 mt-1 list-disc space-y-0.5 pl-5 text-[12px] text-amber-900 dark:text-amber-100'>
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
    </div>
  )
}

// ─── The plan ─────────────────────────────────────────────────────────────────

interface PlannedPart {
  step: string
  type: string
  name: string
  monthly_cents: number | null
  priced: boolean
}

/** The estimate's label for a create op (api location/plan-deps: `<type> <name or domain>`). */
const estimateLabel = (type: string, f: Record<string, unknown>) =>
  `${type} ${String(f.name ?? f.domain ?? '')}`.trim()

/** Every part the plan makes, in step order, each with its line of the estimate. */
export function plannedParts(plan: LocationPlan): PlannedPart[] {
  const costs = new Map<string, Array<number | null>>()
  for (const l of plan.estimate?.lines ?? []) {
    const k = l.label.trim()
    costs.set(k, [...(costs.get(k) ?? []), l.monthly_cents])
  }
  const out: PlannedPart[] = []
  for (const s of plan.steps ?? [])
    for (const op of s.ops ?? []) {
      if (op.action !== 'create' || !op.type) continue
      const f = op.fields ?? {}
      const queue = costs.get(estimateLabel(op.type, f))
      const priced = !!queue?.length
      const cost = queue?.length ? (queue.shift() ?? null) : null
      out.push({
        step: s.key,
        type: op.type,
        name:
          op.type === 'aws.listener'
            ? `port ${String(f.port ?? '')}`.trim()
            : String(f.name ?? f.domain ?? ''),
        monthly_cents: cost,
        priced
      })
    }
  return out
}

export function PlanReview({
  plan,
  onBack,
  onReplan,
  replanning,
  replanError
}: {
  plan: LocationPlan
  onBack: () => void
  /** Plan again with the same form (after the plan went stale). */
  onReplan?: () => void
  replanning?: boolean
  /** Planning again failed (the review stays on the older plan). */
  replanError?: unknown
}) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const parts = useMemo(() => plannedParts(plan), [plan])
  const start = useMutation({
    mutationFn: () => startLocation(plan.input, plan.plan_hash),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      navigate(locationPath(id, plan.provider === 'azure' ? 'azure' : 'aws'), { replace: true })
    }
  })
  const failure = start.error ? locationError(start.error, 'Could not start the build') : null
  const total = plan.estimate?.monthly_cents ?? null
  const i = plan.input
  const blocked = (plan.blockers ?? []).map((b) => b.message)
  const azure = plan.provider === 'azure'

  return (
    <div className='max-w-[880px] space-y-4'>
      {blocked.length ? <BlockedNote lines={blocked} /> : null}
      <SectionCard
        title='What the Hub will make'
        description={
          <>
            {parts.length} parts in <span className='font-mono'>{i.region}</span>, on{' '}
            <span className='font-mono'>{i.instance_type}</span> with{' '}
            {azure ? 'Ubuntu 24.04 LTS' : 'Amazon Linux 2023'} (
            <span className='font-mono'>{plan.ami}</span>).
          </>
        }
      >
        <div className='overflow-x-auto'>
          <table
            aria-label='Parts and monthly cost'
            className='w-full border-collapse text-left text-[12px]'
          >
            <thead>
              <tr className='border-b border-slate-200 text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
                <th className='px-4 py-2 font-medium'>Part</th>
                <th className='px-2 py-2 font-medium'>Name</th>
                <th className='hidden px-2 py-2 font-medium sm:table-cell'>Step</th>
                <th className='px-4 py-2 text-right font-medium'>Per month</th>
              </tr>
            </thead>
            <tbody>
              {parts.map((p, n) => (
                <tr
                  // biome-ignore lint/suspicious/noArrayIndexKey: a plan's parts never reorder
                  key={n}
                  className='border-b border-slate-100 last:border-0 dark:border-border/60'
                >
                  <td className='px-4 py-1.5 text-slate-800 dark:text-foreground'>
                    {partLabel(p.type)}
                  </td>
                  <td className='max-w-[220px] truncate px-2 py-1.5 font-mono text-[11.5px] text-slate-600 dark:text-slate-300'>
                    {p.name}
                  </td>
                  <td className='hidden px-2 py-1.5 text-slate-500 sm:table-cell dark:text-muted-foreground'>
                    {locationStepLabel(p.step)}
                  </td>
                  <td
                    className={cn(
                      'whitespace-nowrap px-4 py-1.5 text-right tabular-nums',
                      p.monthly_cents == null
                        ? 'text-slate-500 dark:text-muted-foreground'
                        : 'text-slate-800 dark:text-foreground'
                    )}
                  >
                    {p.priced ? monthly(p.monthly_cents) : 'Price not known'}
                  </td>
                </tr>
              ))}
              <tr className='border-t border-slate-200 bg-slate-50 dark:border-border dark:bg-muted/40'>
                <td
                  colSpan={2}
                  className='px-4 py-2 font-semibold text-slate-900 dark:text-foreground'
                >
                  Total per month
                </td>
                <td className='hidden sm:table-cell' />
                <td className='whitespace-nowrap px-4 py-2 text-right font-semibold tabular-nums text-slate-900 dark:text-foreground'>
                  {total == null ? 'Not known' : monthly(total)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        {total == null && (
          <p className='m-0 border-t border-slate-200 px-4 py-2 text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
            Some prices are not known, so the total is not either. An administrator still starts it.
          </p>
        )}
      </SectionCard>

      {i.market === 'spot' && <SpotPlanNote spot={plan.spot ?? null} />}

      {plan.exposure?.length ? <ExposureNote lines={plan.exposure.map(exposureWords)} /> : null}

      <SectionCard
        title='What Remove would delete'
        description={
          azure
            ? 'The DNS zone always stays.'
            : 'The hosted zone, and a network you picked, always stay.'
        }
      >
        <ul className='m-0 list-none space-y-0.5 px-4 py-3 text-[12px] text-slate-700 dark:text-slate-200'>
          {(plan.removes ?? []).map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      </SectionCard>

      {failure && !(replanError != null && failure.code === 'STALE_PLAN') && (
        <ErrorNotice description={failure} action={null} />
      )}
      {replanError != null && (
        <ErrorNotice
          description={locationError(replanError, 'Could not plan the location again')}
          action={null}
        />
      )}

      <div className='flex flex-wrap items-center gap-2'>
        {failure?.code === 'STALE_PLAN' && onReplan ? (
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
            disabled={replanning}
            onClick={onReplan}
          >
            {replanning ? 'Planning…' : 'Plan again'}
          </Button>
        ) : (
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
            disabled={start.isPending || blocked.length > 0}
            onClick={() => start.mutate()}
          >
            {start.isPending ? 'Starting…' : 'Start building'}
          </Button>
        )}
        <Button size='sm' variant='ghost' className='h-8' onClick={onBack}>
          Back to the form
        </Button>
        <span className='text-[11px] text-slate-500 dark:text-muted-foreground'>
          Building takes about 10 minutes. If a step stops, what was made is listed with Retry and
          Remove.
        </span>
      </div>
    </div>
  )
}
