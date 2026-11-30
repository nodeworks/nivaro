import { coversEveryone as cidrsCoverEveryone } from '../cidr.js'
import type { FieldSpec, PlannedOp, ResourceTypeSpec, RiskFlag } from '../types.js'
import { postgresEstimate, publicIpEstimate, vmEstimate } from './infra-pricing.js'
import { coversEveryone as rangeCoversEveryone } from './ip.js'

/**
 * The Azure infrastructure types an Azure deploy location is built from (Hub program 2, idea #11),
 * plus Azure DNS for Create app's `azure_dns` names. Specs only; reading, planning and applying
 * live in infra.ts. Every part a location makes is Hub-owned (`shared`); a DNS record is made per
 * app environment by Create app (`app`, also allowed `shared`).
 */

export const VNET = 'azure.virtual_network'
export const SUBNET = 'azure.subnet'
export const NSG = 'azure.network_security_group'
export const PIP = 'azure.public_ip'
export const NIC = 'azure.network_interface'
export const VM = 'azure.virtual_machine'
export const PG = 'azure.postgres_server'
export const DNS_ZONE = 'azure.dns_zone'
export const DNS_RECORD = 'azure.dns_record'

export const INFRA_TYPES: readonly string[] = [
  VNET,
  SUBNET,
  NSG,
  PIP,
  NIC,
  VM,
  PG,
  DNS_ZONE,
  DNS_RECORD
]

const RG_TYPE = 'azure.resource_group'

const ref = (key: string, label: string, refType: string): FieldSpec => ({
  key,
  label,
  kind: 'ref',
  refType,
  required: true,
  createOnly: true,
  replaceOnChange: true
})
const GROUP = ref('resource_group', 'Resource group', RG_TYPE)
const name = (pattern: string, help?: string): FieldSpec => ({
  key: 'name',
  label: 'Name',
  kind: 'string',
  required: true,
  createOnly: true,
  replaceOnChange: true,
  pattern,
  ...(help ? { help } : {})
})
const LOCATION: FieldSpec = {
  key: 'location',
  label: 'Region',
  kind: 'string',
  required: true,
  createOnly: true,
  replaceOnChange: true,
  help: 'An Azure region name such as eastus or westeurope.'
}
const CIDR = (key: string, label: string): FieldSpec => ({
  key,
  label,
  kind: 'string',
  required: true,
  createOnly: true,
  replaceOnChange: true,
  pattern: '^\\d{1,3}(\\.\\d{1,3}){3}/\\d{1,2}$'
})

const caps = (o: { update?: boolean; tag?: boolean; create?: boolean; delete?: boolean } = {}) => ({
  create: o.create ?? true,
  update: o.update ?? false,
  delete: o.delete ?? true,
  adopt: true,
  snapshot: false,
  tag: o.tag ?? true
})

const ruleSpec: FieldSpec = {
  key: 'rule',
  label: 'Rule',
  kind: 'object',
  fields: [
    { key: 'protocol', label: 'Protocol', kind: 'string', default: 'tcp' },
    { key: 'from_port', label: 'From port', kind: 'number', min: 1, max: 65535 },
    { key: 'to_port', label: 'To port', kind: 'number', min: 1, max: 65535 },
    { key: 'cidr', label: 'Source (IPv4 CIDR)', kind: 'string' }
  ]
}

const firewallSpec: FieldSpec = {
  key: 'rule',
  label: 'Rule',
  kind: 'object',
  fields: [
    { key: 'name', label: 'Name', kind: 'string' },
    { key: 'start_ip', label: 'Start IPv4 address', kind: 'string' },
    { key: 'end_ip', label: 'End IPv4 address', kind: 'string' }
  ]
}

type Rule = { cidr?: unknown }
type Firewall = { start_ip?: unknown; end_ip?: unknown }

const listOf = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])

/** Rules in `to` that `from` did not have (judged on what is sent). */
function added<T>(op: PlannedOp, field: string, want: T[]): T[] {
  const change = op.changes.find((c) => c.field === field)
  if (op.kind === 'create' || op.kind === 'replace') return want
  if (!change) return []
  const before = new Set(listOf<T>(change.from).map((r) => JSON.stringify(r)))
  return want.filter((r) => !before.has(JSON.stringify(r)))
}

const deleteRisk = (op: PlannedOp, data = false): RiskFlag[] =>
  op.kind === 'delete' ? (data ? ['destructive', 'data_loss'] : ['destructive']) : []

export const INFRA_SPECS: ResourceTypeSpec[] = [
  {
    key: VNET,
    label: 'Azure virtual network',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name('^[A-Za-z0-9][\\w.-]{0,62}[\\w]$'),
      LOCATION,
      CIDR('address_space', 'Address space (IPv4 CIDR)')
    ],
    capabilities: caps(),
    reversible: false,
    refs: [{ field: 'resource_group', type: RG_TYPE }],
    risk: (op) => deleteRisk(op)
  },
  {
    key: SUBNET,
    label: 'Azure subnet',
    scope: 'shared',
    nameField: 'name',
    fields: [
      ref('virtual_network', 'Virtual network', VNET),
      name('^[A-Za-z0-9][\\w.-]{0,78}[\\w]$'),
      CIDR('cidr', 'Address range (IPv4 CIDR)')
    ],
    capabilities: caps({ tag: false }),
    reversible: false,
    refs: [{ field: 'virtual_network', type: VNET }],
    risk: (op) => deleteRisk(op)
  },
  {
    key: NSG,
    label: 'Azure network security group',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name('^[A-Za-z0-9][\\w.-]{0,78}[\\w]$'),
      LOCATION,
      { key: 'ingress', label: 'Inbound rules', kind: 'list', items: ruleSpec }
    ],
    capabilities: caps({ update: true }),
    reversible: (f) => f === 'ingress',
    refs: [{ field: 'resource_group', type: RG_TYPE }],
    risk(op, desired) {
      if (op.kind === 'delete') return ['destructive']
      if (op.kind === 'noop') return []
      const rules = added<Rule>(op, 'ingress', listOf<Rule>(desired?.fields.ingress))
      // Judged on what is sent: a source that is not a CIDR the Hub can read counts as everyone.
      return rules.some((r) => typeof r.cidr !== 'string' || cidrsCoverEveryone([r.cidr]))
        ? ['public_exposure']
        : []
    }
  },
  {
    key: PIP,
    label: 'Azure public IP address',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name('^[A-Za-z0-9][\\w.-]{0,78}[\\w]$'),
      LOCATION,
      { key: 'ip_address', label: 'Address', kind: 'string', readOnly: true }
    ],
    capabilities: caps(),
    reversible: false,
    refs: [{ field: 'resource_group', type: RG_TYPE }],
    risk: (op) => deleteRisk(op),
    costClass: () => 'monthly',
    estimate: publicIpEstimate
  },
  {
    key: NIC,
    label: 'Azure network interface',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name('^[A-Za-z0-9][\\w.-]{0,78}[\\w]$'),
      LOCATION,
      ref('subnet', 'Subnet', SUBNET),
      ref('public_ip', 'Public IP address', PIP),
      ref('network_security_group', 'Network security group', NSG)
    ],
    capabilities: caps(),
    reversible: false,
    refs: [
      { field: 'resource_group', type: RG_TYPE },
      { field: 'subnet', type: SUBNET },
      { field: 'public_ip', type: PIP },
      { field: 'network_security_group', type: NSG }
    ],
    risk: (op) => deleteRisk(op)
  },
  {
    key: VM,
    label: 'Azure virtual machine',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name('^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$', 'Lower case letters, digits and dashes.'),
      LOCATION,
      {
        key: 'size',
        label: 'Size',
        kind: 'string',
        required: true,
        createOnly: true,
        replaceOnChange: true,
        pattern: '^Standard_[A-Za-z0-9_]{2,40}$'
      },
      {
        key: 'image',
        label: 'Image (publisher:offer:sku:version)',
        kind: 'string',
        required: true,
        createOnly: true,
        replaceOnChange: true
      },
      {
        key: 'os_disk_gb',
        label: 'OS disk (GiB)',
        kind: 'number',
        min: 30,
        max: 4095,
        default: 64,
        createOnly: true
      },
      {
        key: 'admin_username',
        label: 'Admin user',
        kind: 'string',
        default: 'nivaro',
        createOnly: true
      },
      {
        key: 'ssh_public_key',
        label: 'SSH public key',
        kind: 'string',
        required: true,
        createOnly: true,
        help: 'Break-glass only: the Hub never opens port 22.'
      },
      {
        key: 'user_data',
        label: 'Boot script (cloud-init)',
        kind: 'string',
        createOnly: true,
        help: 'Sent once as custom data; never read back.'
      },
      ref('network_interface', 'Network interface', NIC)
    ],
    capabilities: caps(),
    reversible: false,
    refs: [
      { field: 'resource_group', type: RG_TYPE },
      { field: 'network_interface', type: NIC }
    ],
    // Uploads, bundled Redis and a database on the box live on its OS disk.
    risk: (op) => deleteRisk(op, true),
    costClass: () => 'monthly',
    estimate: vmEstimate
  },
  {
    key: PG,
    label: 'Azure Database for PostgreSQL server',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name(
        '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$',
        'Lower case letters, digits and dashes; becomes <name>.postgres.database.azure.com.'
      ),
      LOCATION,
      {
        key: 'version',
        label: 'PostgreSQL version',
        kind: 'enum',
        default: '16',
        createOnly: true,
        options: ['14', '15', '16'].map((v) => ({ value: v, label: v }))
      },
      {
        key: 'sku_name',
        label: 'Size',
        kind: 'string',
        required: true,
        default: 'Standard_B1ms',
        createOnly: true,
        pattern: '^Standard_[A-Za-z0-9_]{2,40}$'
      },
      {
        key: 'tier',
        label: 'Tier',
        kind: 'enum',
        default: 'Burstable',
        createOnly: true,
        options: ['Burstable', 'GeneralPurpose', 'MemoryOptimized'].map((v) => ({
          value: v,
          label: v
        }))
      },
      {
        key: 'storage_gb',
        label: 'Storage (GiB)',
        kind: 'number',
        min: 32,
        max: 16384,
        default: 32,
        createOnly: true
      },
      {
        key: 'admin_login',
        label: 'Admin login',
        kind: 'string',
        required: true,
        createOnly: true
      },
      {
        key: 'admin_password',
        label: 'Admin password',
        kind: 'secret',
        required: true,
        createOnly: true
      },
      {
        key: 'firewall_rules',
        label: 'Firewall rules',
        kind: 'list',
        items: firewallSpec,
        help: 'Who may connect (start and end IPv4 address per rule). TLS is always required.'
      },
      { key: 'fqdn', label: 'Server address', kind: 'string', readOnly: true },
      {
        key: 'require_secure_transport',
        label: 'TLS required',
        kind: 'string',
        readOnly: true,
        help: 'Always on: the Hub turns it back on if it is changed at Azure.'
      }
    ],
    capabilities: caps({ update: true }),
    reversible: false,
    refs: [{ field: 'resource_group', type: RG_TYPE }],
    risk(op, desired) {
      if (op.kind === 'delete') return ['destructive', 'data_loss']
      if (op.kind === 'noop') return []
      const rules = added<Firewall>(
        op,
        'firewall_rules',
        listOf<Firewall>(desired?.fields.firewall_rules)
      )
      return rules.some((r) => rangeCoversEveryone(r.start_ip, r.end_ip)) ? ['public_exposure'] : []
    },
    costClass: () => 'monthly',
    estimate: postgresEstimate
  },
  {
    key: DNS_ZONE,
    label: 'Azure DNS zone',
    scope: 'shared',
    nameField: 'name',
    fields: [
      GROUP,
      name(
        '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$',
        'The domain, such as apps.example.com.'
      ),
      { key: 'private', label: 'Private zone', kind: 'boolean', readOnly: true },
      { key: 'name_servers', label: 'Name servers', kind: 'list', readOnly: true }
    ],
    capabilities: caps(),
    reversible: false,
    refs: [{ field: 'resource_group', type: RG_TYPE }],
    risk: (op) => deleteRisk(op, true)
  },
  {
    key: DNS_RECORD,
    label: 'Azure DNS record',
    scope: 'app',
    scopes: ['app', 'shared'],
    nameField: 'name',
    fields: [
      ref('zone', 'Zone', DNS_ZONE),
      {
        key: 'name',
        label: 'Name',
        kind: 'string',
        required: true,
        createOnly: true,
        replaceOnChange: true,
        help: 'The full name, such as shop.apps.example.com (the zone itself for its apex).'
      },
      {
        key: 'record_type',
        label: 'Type',
        kind: 'enum',
        required: true,
        createOnly: true,
        replaceOnChange: true,
        options: ['A', 'AAAA', 'CNAME'].map((v) => ({ value: v, label: v }))
      },
      { key: 'ttl', label: 'TTL (seconds)', kind: 'number', min: 1, max: 2147483647, default: 300 },
      {
        key: 'values',
        label: 'Values',
        kind: 'list',
        required: true,
        items: { key: 'value', label: 'Value', kind: 'string' }
      }
    ],
    capabilities: caps({ update: true }),
    reversible: true,
    refs: [{ field: 'zone', type: DNS_ZONE }],
    risk: (op) => deleteRisk(op)
  }
]
