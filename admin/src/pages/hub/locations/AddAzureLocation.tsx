import { ErrorNotice } from '@nivaro/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ChevronLeft, Cloud } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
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
import { fetchConnections, providerKeys } from '../providers/providers-api'
import { ConnectionPicker, ManagedResourcePicker } from '../providers/ResourcePickers'
import { ExposureNote, PlanReview } from './AddAwsLocation'
import {
  fetchHubAddress,
  type LocationInput,
  type LocationPlan,
  locationError,
  locationKeys,
  planLocation
} from './locations-api'

/**
 * Add an Azure deploy location (Hosting → Deploy locations, administrators; Hub program 2, idea
 * #11): the twin of Add an AWS deploy location. The Hub makes a resource group, a network, a
 * Linux VM (Ubuntu 24.04 LTS) with Docker, Traefik (Let's Encrypt) and the Hub agent, and an
 * optional shared database, then adds the VM as a Docker deploy location. The plan review is the
 * AWS page's own (every part, its monthly cost, what faces the internet, what Remove deletes).
 */
export default function AddAzureLocation() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  const back = useGoBack('/hub/drivers')
  const [plan, setPlan] = useState<LocationPlan | null>(null)
  const [draft, setDraft] = useState<AzureDraft>(EMPTY_AZURE_DRAFT)
  const planning = useMutation({
    mutationFn: (input: LocationInput) => planLocation(input),
    onSuccess: setPlan
  })
  const replan = () => planning.mutate(azureInputOf(draft))

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <header className='shrink-0 border-b border-slate-200 bg-white px-4 py-3 sm:px-6 dark:border-border dark:bg-card'>
        <button type='button' className={cn(ghostButton, '-ml-2.5')} onClick={back}>
          <ChevronLeft className='h-3.5 w-3.5' aria-hidden /> Deploy locations
        </button>
        <h1 className='m-0 mt-1 flex items-center gap-2 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
          <Cloud className='h-4 w-4 shrink-0 text-slate-500 dark:text-muted-foreground' />
          Add an Azure deploy location
        </h1>
        <p className='m-0 mt-0.5 max-w-[72ch] text-[12px] text-slate-500 dark:text-muted-foreground'>
          The Hub makes a network and a virtual machine in your Azure subscription, starts Docker,
          Traefik and the Hub agent on it, and adds it here as a Docker deploy location apps can be
          created on.
        </p>
      </header>
      <div className='relative flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        {!isAdmin ? (
          <p className='m-0 text-[13px] text-slate-600 dark:text-muted-foreground'>
            Only administrators add deploy locations.
          </p>
        ) : plan ? (
          <PlanReview
            key={plan.plan_hash}
            plan={plan}
            onBack={() => setPlan(null)}
            onReplan={replan}
            replanning={planning.isPending}
            replanError={planning.error}
          />
        ) : (
          <AzureForm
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

export interface AzureDraft {
  key: string
  name: string
  connectionId: number | null
  subscription: string
  region: string
  cidr: string
  size: string
  diskGb: string
  sshKey: string
  zoneId: number | null
  acmeEmail: string
  hubCidrs: string
  anywhere: boolean
  sharedDb: boolean
  dbProvider: 'azure' | 'neon'
  dbSku: string
  dbStorage: string
  dbPg: string
  neonConnectionId: number | null
  neonPg: string
}

export const EMPTY_AZURE_DRAFT: AzureDraft = {
  key: '',
  name: '',
  connectionId: null,
  subscription: '',
  region: '',
  cidr: '10.40.0.0/16',
  size: 'Standard_B2s',
  diskGb: '64',
  sshKey: '',
  zoneId: null,
  acmeEmail: '',
  hubCidrs: '',
  anywhere: false,
  sharedDb: false,
  dbProvider: 'azure',
  dbSku: 'Standard_B1ms',
  dbStorage: '32',
  dbPg: '16',
  neonConnectionId: null,
  neonPg: '17'
}

/** Azure regions Neon serves, and Neon's name for each. */
export const NEON_AZURE_REGIONS: Readonly<Record<string, string>> = {
  eastus2: 'azure-eastus2',
  westus3: 'azure-westus3',
  germanywestcentral: 'azure-gwc'
}

/** The Azure regions offered (a plan made with another one still shows it). */
export const AZURE_REGIONS: readonly string[] = [
  'eastus',
  'eastus2',
  'centralus',
  'westus2',
  'westus3',
  'canadacentral',
  'northeurope',
  'westeurope',
  'uksouth',
  'germanywestcentral',
  'francecentral',
  'swedencentral',
  'switzerlandnorth',
  'australiaeast',
  'southeastasia',
  'japaneast'
]

/** VM sizes (Azure's published vCPU and memory). Arm64 sizes boot the arm64 Ubuntu image. */
export const AZURE_SIZES: SimpleSelectOption[] = [
  { value: 'Standard_B2s', label: 'B2s · 2 vCPU, 4 GiB', group: 'Burstable (small apps)' },
  { value: 'Standard_B2ms', label: 'B2ms · 2 vCPU, 8 GiB', group: 'Burstable (small apps)' },
  { value: 'Standard_B4ms', label: 'B4ms · 4 vCPU, 16 GiB', group: 'Burstable (small apps)' },
  {
    value: 'Standard_D2s_v5',
    label: 'D2s v5 · 2 vCPU, 8 GiB',
    group: 'General purpose (steady load)'
  },
  {
    value: 'Standard_D4s_v5',
    label: 'D4s v5 · 4 vCPU, 16 GiB',
    group: 'General purpose (steady load)'
  },
  {
    value: 'Standard_D8s_v5',
    label: 'D8s v5 · 8 vCPU, 32 GiB',
    group: 'General purpose (steady load)'
  },
  { value: 'Standard_E2s_v5', label: 'E2s v5 · 2 vCPU, 16 GiB', group: 'Memory heavy' },
  {
    value: 'Standard_D2ps_v5',
    label: 'D2ps v5 · 2 vCPU, 8 GiB',
    group: 'Arm (Ampere, lower cost)'
  },
  {
    value: 'Standard_D4ps_v5',
    label: 'D4ps v5 · 4 vCPU, 16 GiB',
    group: 'Arm (Ampere, lower cost)'
  }
]

const DB_SIZES: SimpleSelectOption[] = [
  { value: 'Standard_B1ms', label: 'B1ms · 1 vCPU, 2 GiB (burstable)' },
  { value: 'Standard_B2s', label: 'B2s · 2 vCPU, 4 GiB (burstable)' },
  { value: 'Standard_D2ds_v5', label: 'D2ds v5 · 2 vCPU, 8 GiB' }
]

/** Azure Database for PostgreSQL's fixed storage sizes (GiB). */
export const AZURE_DB_STORAGE: SimpleSelectOption[] = [
  32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384
].map((g) => ({ value: String(g), label: g >= 1024 ? `${g / 1024} TiB` : `${g} GiB` }))

const AZURE_PG_OPTIONS: SimpleSelectOption[] = ['16', '15', '14'].map((v) => ({
  value: v,
  label: `PostgreSQL ${v}`
}))

const PG_OPTIONS: SimpleSelectOption[] = ['17', '16', '15', '14'].map((v) => ({
  value: v,
  label: `PostgreSQL ${v}`
}))

const cidrList = (raw: string) =>
  raw
    .split(/[\s,]+/)
    .map((c) => c.trim())
    .filter(Boolean)

function isCidr(v: string, min = 0, max = 32): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v.trim())
  if (!m) return false
  const prefix = Number(m[5])
  return m.slice(1, 5).every((o) => Number(o) <= 255) && prefix >= min && prefix <= max
}

const wholeIn = (v: string, lo: number, hi: number) =>
  /^\d+$/.test(v.trim()) && Number(v) >= lo && Number(v) <= hi

const SSH_KEY = /^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]{40,}( .*)?$/
const SIZE = /^Standard_[A-Za-z0-9_]{2,40}$/

export function azureDraftErrors(d: AzureDraft): Record<string, string> {
  const azureDb = d.sharedDb && d.dbProvider === 'azure'
  const neonDb = d.sharedDb && d.dbProvider === 'neon'
  return {
    key: HUB_KEY_PATTERN.test(d.key.trim())
      ? ''
      : 'Lower-case letters, digits and dashes, starting with a letter',
    name: d.name.trim() ? '' : 'Give the location a name',
    connection: d.connectionId ? '' : 'Pick the Azure connection',
    subscription: d.subscription.trim() ? '' : 'Pick the subscription',
    region: /^[a-z][a-z0-9]{2,30}$/.test(d.region.trim()) ? '' : 'An Azure region, like westeurope',
    cidr: isCidr(d.cidr, 16, 27) ? '' : 'A range from /16 to /27',
    size: SIZE.test(d.size.trim()) ? '' : 'For example Standard_B2s',
    diskGb: wholeIn(d.diskGb, 30, 1024) ? '' : 'From 30 to 1024 GiB',
    sshKey: !d.sshKey.trim() || SSH_KEY.test(d.sshKey.trim()) ? '' : 'An OpenSSH public key',
    zone: d.zoneId ? '' : 'Pick the DNS zone app names go in',
    acmeEmail: /^\S+@\S+\.\S+$/.test(d.acmeEmail.trim()) ? '' : 'An email address',
    hubCidrs: d.anywhere
      ? azureDb
        ? 'A shared database is open to the Hub’s address only: list it'
        : ''
      : cidrList(d.hubCidrs).length === 0
        ? 'At least one address range, e.g. 203.0.113.7/32'
        : cidrList(d.hubCidrs).every((c) => isCidr(c))
          ? ''
          : 'Write each range as a.b.c.d/nn',
    dbStorage:
      azureDb && !AZURE_DB_STORAGE.some((o) => o.value === d.dbStorage.trim())
        ? 'Pick one of Azure’s sizes'
        : '',
    neonConnection: neonDb && !d.neonConnectionId ? 'Pick the Neon connection' : '',
    neonRegion:
      neonDb && d.region.trim() && !NEON_AZURE_REGIONS[d.region.trim()]
        ? `Neon has no region in ${d.region.trim()}. Pick Azure, or a location region Neon serves (${Object.keys(NEON_AZURE_REGIONS).join(', ')}).`
        : ''
  }
}

export function azureInputOf(d: AzureDraft): LocationInput {
  return {
    provider: 'azure',
    key: d.key.trim(),
    name: d.name.trim(),
    connection_id: d.connectionId ?? 0,
    subscription_id: d.subscription.trim(),
    region: d.region.trim(),
    network: { cidr: d.cidr.trim() },
    instance_type: d.size.trim(),
    root_volume_gb: Number(d.diskGb),
    ssh_public_key: d.sshKey.trim() || null,
    zone_resource_id: d.zoneId ?? 0,
    tls_mode: 'letsencrypt',
    acme_email: d.acmeEmail.trim(),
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
        : {
            engine: 'postgres',
            provider: 'azure',
            sku_name: d.dbSku,
            storage_gb: Number(d.dbStorage),
            pg_version: d.dbPg
          }
  }
}

// ─── The form ─────────────────────────────────────────────────────────────────

function AzureForm({
  draft: d,
  onChange,
  planning,
  failure,
  onPlan,
  onCancel
}: {
  draft: AzureDraft
  onChange: (patch: Partial<AzureDraft>) => void
  planning: boolean
  failure: unknown
  onPlan: () => void
  onCancel: () => void
}) {
  const [tried, setTried] = useState(false)
  const errors = azureDraftErrors(d)
  const invalid = Object.values(errors).some(Boolean)
  const show = (k: string) => (tried ? errors[k] || null : null)
  const connections = useQuery({ queryKey: providerKeys.connections(), queryFn: fetchConnections })
  const subscriptions =
    connections.data?.find((c) => c.id === d.connectionId)?.field_options?.subscription_ids ?? []
  // One subscription on the connection: it is the one.
  useEffect(() => {
    if (subscriptions.length === 1 && d.subscription !== subscriptions[0])
      onChange({ subscription: subscriptions[0] })
  }, [subscriptions, d.subscription, onChange])
  const address = useQuery({ queryKey: locationKeys.hubAddress(), queryFn: fetchHubAddress })
  const filled = useRef(false)
  useEffect(() => {
    if (filled.current || !address.data?.address) return
    filled.current = true
    if (!d.hubCidrs.trim()) onChange({ hubCidrs: address.data.address })
  }, [address.data, d.hubCidrs, onChange])
  const id = (f: string) => `azure-location-${f}`
  const byConnection = d.connectionId ? { connection: d.connectionId } : {}
  const regionOptions = [
    ...(d.region.trim() && !AZURE_REGIONS.includes(d.region.trim()) ? [d.region.trim()] : []),
    ...AZURE_REGIONS
  ].map((r) => ({ value: r, label: r }))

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
              placeholder='West Europe (Azure)'
              className='h-8 text-[13px]'
            />
          </Field>
          <Field
            id={id('key')}
            label='Key'
            hint='Names its Azure parts; it cannot change later.'
            error={show('key')}
          >
            <Input
              id={id('key')}
              value={d.key}
              onChange={(e) => onChange({ key: e.target.value })}
              placeholder='azure-west'
              autoComplete='off'
              spellCheck={false}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
          <Field id={id('connection')} label='Azure connection' error={show('connection')}>
            <ConnectionPicker
              id={id('connection')}
              provider='azure'
              value={d.connectionId}
              onChange={(v) => onChange({ connectionId: v, subscription: '', zoneId: null })}
              placeholder='Pick an Azure connection'
            />
          </Field>
          <Field
            id={id('subscription')}
            label='Subscription'
            hint='One of the connection’s subscriptions; every part is made in it.'
            error={show('subscription')}
          >
            <ChoiceCombobox
              id={id('subscription')}
              value={d.subscription}
              onChange={(v) => onChange({ subscription: v })}
              options={subscriptions.map((s) => ({ value: s, label: s }))}
              placeholder={d.connectionId ? 'Pick a subscription' : 'Pick the connection first'}
              mono
            />
          </Field>
          <Field
            id={id('region')}
            label='Region'
            hint='Where the machine and its parts run.'
            error={show('region')}
          >
            <ChoiceCombobox
              id={id('region')}
              value={d.region}
              onChange={(v) => onChange({ region: v })}
              options={regionOptions}
              placeholder='Pick a region'
              mono
            />
          </Field>
          <Field
            id={id('cidr')}
            label='Network address range'
            hint='A new virtual network; the machine’s subnet is its first /24.'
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
      </SectionCard>

      <SectionCard
        title='Machine'
        description='Ubuntu 24.04 LTS, the newest image the region has. Security updates install daily; reboots happen only when you ask, or in its maintenance window. Uploads and bundled Redis live on its disk.'
      >
        <div className='grid grid-cols-1 gap-4 p-4 sm:grid-cols-3'>
          <Field id={id('size')} label='Size' error={show('size')}>
            <SimpleSelect
              value={d.size}
              onChange={(v) => onChange({ size: v })}
              options={AZURE_SIZES}
              ariaLabel='Size'
              className='h-8 font-mono text-[13px]'
              triggerProps={{ id: id('size') }}
            />
          </Field>
          <Field id={id('disk')} label='Disk (GiB)' error={show('diskGb')}>
            <Input
              id={id('disk')}
              value={d.diskGb}
              onChange={(e) => onChange({ diskGb: e.target.value })}
              inputMode='numeric'
              className='h-8 font-mono text-[13px] tabular-nums'
            />
          </Field>
          <div className='sm:col-span-3'>
            <Field
              id={id('ssh')}
              label='SSH public key (optional)'
              hint='For break-glass sign-in only; port 22 is never opened. Left empty, the Hub gives the machine a key nobody holds.'
              error={show('sshKey')}
            >
              <Input
                id={id('ssh')}
                value={d.sshKey}
                onChange={(e) => onChange({ sshKey: e.target.value })}
                placeholder='ssh-ed25519 AAAA… you@example.com'
                spellCheck={false}
                autoComplete='off'
                className='h-8 font-mono text-[12px]'
              />
            </Field>
          </div>
        </div>
      </SectionCard>

      <SectionCard
        title='Names and certificates'
        description='Traefik on the machine gets a Let’s Encrypt certificate for each app name; the machine’s ports 80 and 443 face the internet.'
      >
        <div className='grid grid-cols-1 gap-4 p-4 sm:grid-cols-2'>
          <Field
            id={id('zone')}
            label='DNS zone'
            hint='An Azure DNS zone the Hub manages on this connection; app names are made in it.'
            error={show('zone')}
          >
            <ManagedResourcePicker
              id={id('zone')}
              type='azure.dns_zone'
              value={d.zoneId}
              onChange={(v) => onChange({ zoneId: v })}
              filter={byConnection}
              placeholder='Pick an Azure DNS zone'
            />
          </Field>
          <Field
            id={id('acme')}
            label='Email for Let’s Encrypt'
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
                aria-pressed={d.dbProvider === 'azure'}
                className={segmentButton(d.dbProvider === 'azure')}
                onClick={() => onChange({ dbProvider: 'azure' })}
              >
                Azure Database for PostgreSQL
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
          {d.sharedDb && d.dbProvider === 'azure' && (
            <div className='space-y-3'>
              <div className='grid grid-cols-1 gap-4 sm:grid-cols-3'>
                <Field id={id('db-size')} label='Size'>
                  <SimpleSelect
                    value={d.dbSku}
                    onChange={(v) => onChange({ dbSku: v })}
                    options={DB_SIZES}
                    ariaLabel='Database size'
                    className='h-8 font-mono text-[13px]'
                    triggerProps={{ id: id('db-size') }}
                  />
                </Field>
                <Field id={id('db-storage')} label='Storage' error={show('dbStorage')}>
                  <SimpleSelect
                    value={d.dbStorage}
                    onChange={(v) => onChange({ dbStorage: v })}
                    options={AZURE_DB_STORAGE}
                    ariaLabel='Database storage'
                    className='h-8 font-mono text-[13px] tabular-nums'
                    triggerProps={{ id: id('db-storage') }}
                  />
                </Field>
                <Field id={id('db-pg')} label='PostgreSQL'>
                  <SimpleSelect
                    value={d.dbPg}
                    onChange={(v) => onChange({ dbPg: v })}
                    options={AZURE_PG_OPTIONS}
                    ariaLabel='PostgreSQL version'
                    className='h-8 text-[13px]'
                    triggerProps={{ id: id('db-pg') }}
                  />
                </Field>
              </div>
              <p className='m-0 max-w-[72ch] text-[12px] leading-snug text-slate-600 dark:text-slate-300'>
                Reachable only from the machine and the Hub’s address, always over TLS. Remove
                deletes the server and every database on it.
              </p>
            </div>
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
                    options={PG_OPTIONS}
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
                <p className='m-0 max-w-[72ch] text-[12px] leading-snug text-slate-600 dark:text-slate-300'>
                  One Neon project
                  {NEON_AZURE_REGIONS[d.region.trim()] ? (
                    <>
                      {' '}
                      in <span className='font-mono'>{NEON_AZURE_REGIONS[d.region.trim()]}</span>
                    </>
                  ) : null}
                  , next to the machine. Apps reach it over the internet with a password over TLS.
                  Remove deletes the project and every database in it.
                </p>
              )}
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
