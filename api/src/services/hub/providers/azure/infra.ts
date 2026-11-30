import { HUB_IDENTITY_TAG, madeByThisHub } from '../hub-identity.js'
import { fieldWords, typedName } from '../plan-words.js'
import {
  type DesiredResource,
  type FieldChange,
  type HealthAnswer,
  type ListPage,
  type Observed,
  type OpResult,
  type PlannedOp,
  type ProviderContext,
  ProviderError
} from '../types.js'
import {
  ArmError,
  armCall,
  armList,
  armVersion,
  azureTags,
  hubTags,
  pinnedSub,
  sleep,
  subscriptionsOf,
  withScrub
} from './client.js'
import {
  DNS_RECORD,
  DNS_ZONE,
  INFRA_SPECS,
  INFRA_TYPES,
  NIC,
  NSG,
  PG,
  PIP,
  SUBNET,
  VM,
  VNET
} from './infra-specs.js'

/**
 * Azure infrastructure for a deploy location (Hub program 2, idea #11): virtual network, subnet,
 * network security group, public IP, network interface, Linux VM, PostgreSQL flexible server, DNS
 * zone and record, all through Azure Resource Manager. One small kit drives every type: an id is
 * parsed and pinned to the connection's subscriptions before any call; a create PUTs the id its
 * fields name and follows the long-running operation, then waits for `provisioningState`.
 *
 * Ownership (the Hub identity, hub-identity.ts): every taggable part carries the engine's
 * `nivaro-hub-resource` tag AND `nivaro-hub-hub` (this Hub's identity); DNS records carry both in
 * their metadata. A create that finds a part of that name re-uses it only when both name this row
 * and this Hub (an earlier try of the same create); anything else refuses ALREADY_EXISTS (adopt it
 * instead). An untaggable child (a subnet) follows its parent: re-used only when the parent
 * carries this Hub's identity.
 *
 * Deletes that Azure refuses because something still depends on the part (a NIC still on a VM
 * being deleted, a subnet still holding a NIC) answer `IN_USE`, which a location removal retries.
 */

type Obj = Record<string, any>
const asObj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {}
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}
const lc = (s: unknown) => String(s ?? '').toLowerCase()
const bad = (code: string, message: string, retryable = false) =>
  new ProviderError(code, message, { retryable })

export const INFRA_API = {
  network: '2024-05-01',
  compute: '2024-07-01',
  postgres: '2024-08-01',
  dns: '2018-05-01',
  resources: '2022-09-01'
} as const

// ── Ids ──

/** A parsed infra id: `/subscriptions/{sub}/resourceGroups/{group}/providers/{ns}/{kind}/{name}[/{child}/{childName}]`. */
export interface InfraId {
  sub: string
  group: string
  ns: string
  kind: string
  name: string
  child?: { kind: string; name: string }
}

const INFRA_ID_RE =
  /^\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/([\w().-]{1,90})\/providers\/(Microsoft\.[A-Za-z]+)\/([A-Za-z]+)\/([^/?#]+)(?:\/([A-Za-z]+)\/([^/?#]+))?$/i

const SEGMENT = /^[\w.*@-]{1,253}$/

export function parseInfraId(id: unknown): InfraId | null {
  if (typeof id !== 'string') return null
  const m = INFRA_ID_RE.exec(id)
  if (!m) return null
  const [, sub, group, ns, kind, name, childKind, childName] = m
  if (!SEGMENT.test(name) || (childName !== undefined && !SEGMENT.test(childName))) return null
  if (name.endsWith('.') && !childKind) return null
  const out: InfraId = { sub: sub.toLowerCase(), group, ns, kind, name }
  if (childKind) out.child = { kind: childKind, name: childName }
  return out
}

/** Parses and pins (BAD_ID / AZURE_OUT_OF_ACCOUNT). */
function pinned(ctx: ProviderContext, id: unknown): InfraId {
  const p = parseInfraId(id)
  if (!p) throw bad('BAD_ID', 'That Azure resource id is not valid.')
  pinnedSub(ctx, p.sub)
  return p
}

const GROUP_ID_RE = /^\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/([\w().-]{1,90})$/i

function pinnedGroup(ctx: ProviderContext, id: unknown): { sub: string; group: string } {
  const m = typeof id === 'string' ? GROUP_ID_RE.exec(id) : null
  if (!m) throw bad('PARENT_MISSING', 'The resource group is not created yet.')
  return { sub: pinnedSub(ctx, m[1]), group: m[2] }
}

const groupPath = (sub: string, group: string) => `/subscriptions/${sub}/resourceGroups/${group}`

const idText = (p: InfraId) =>
  `${groupPath(p.sub, p.group)}/providers/${p.ns}/${p.kind}/${p.name}${p.child ? `/${p.child.kind}/${p.child.name}` : ''}`

// ── Type definitions ──

interface InfraDef {
  type: string
  ns: string
  kind: string
  version: string
  /** For a child: its kind under the parent (a fixed one, or by the desired record type). */
  child?: (fields: Obj) => string
  /** The ref field naming the parent (a child), else the resource group. */
  parentField?: string
  namePattern: RegExp
  /** Tags on the resource itself (false: an untaggable child; DNS records keep them in metadata). */
  tags: 'resource' | 'metadata' | 'parent'
  /** Plain fields the plan compares on an existing part. */
  compare: string[]
  /** Fields a create lists in its plan. */
  createKeys: string[]
  /** May an existing part be changed in place (PUT of the wanted body)? */
  updatable: boolean
  /** The PUT body. */
  body(ctx: ProviderContext, desired: DesiredResource): Obj
  observe(raw: Obj, p: InfraId): { fields: Obj; status: string | null }
  /** The name segment(s) from the desired fields (a DNS record's is relative to its zone). */
  nameOf?(desired: DesiredResource, parent: InfraId | null): string | null
  /** After a create or update: extra calls (PostgreSQL firewall rules, TLS setting). */
  after?(ctx: ProviderContext, id: string, desired: DesiredResource): Promise<void>
  /**
   * Fields read with extra calls (a PostgreSQL server's firewall rules and TLS setting), merged
   * into every observation, so a plan compares them with what Azure really holds.
   */
  enrich?(ctx: ProviderContext, id: string): Promise<Obj>
  /** The part's own state (default `properties.provisioningState`). */
  stateOf?(raw: Obj): string | null
  /** States that are done (default Succeeded); Failed / Canceled always fail. */
  doneStates?: readonly string[]
  /** How long a create or a settle may wait, in minutes (default 7). */
  waitMinutes?: number
  /** A found earlier create of this row is PUT again (only types whose body is the whole truth). */
  rePut?: boolean
  /** Wanted values the plan assumes when the desired fields leave them out. */
  defaults?: Obj
  /** Field values normalised for comparison. */
  norm?(field: string, v: unknown): unknown
  /** Plain values the call sends that must never reach a message (a password). */
  secrets?(desired: DesiredResource | null): string[]
}

const provisioning = (raw: Obj) => str(asObj(raw.properties).provisioningState)

const tagsFor = (desired: DesiredResource) => azureTags(desired.tags)

function refId(desired: DesiredResource, field: string, what: string): string {
  const r = desired.refs?.[field]
  if (typeof r !== 'string' || !r) throw bad('PARENT_MISSING', `The ${what} is not created yet.`)
  return r
}

type FwRule = { name: string; start_ip: string; end_ip: string }

const ipv4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

function firewallRules(v: unknown): FwRule[] {
  const out: FwRule[] = []
  for (const r of Array.isArray(v) ? v : []) {
    const o = asObj(r)
    const name = str(o.name)
    const start = str(o.start_ip)
    const end = str(o.end_ip) ?? start
    if (
      !name ||
      !/^[\w-]{1,128}$/.test(name) ||
      !start ||
      !end ||
      !ipv4.test(start) ||
      !ipv4.test(end)
    )
      throw bad('INVALID_FIELDS', 'A firewall rule needs a name and a start and end IPv4 address.')
    out.push({ name, start_ip: start, end_ip: end })
  }
  return out
}

type NsgRule = { protocol: string; from_port: number; to_port: number; cidr: string }

function nsgRules(v: unknown): NsgRule[] {
  const out: NsgRule[] = []
  for (const r of Array.isArray(v) ? v : []) {
    const o = asObj(r)
    const from = num(o.from_port)
    const to = num(o.to_port) ?? from
    const cidr = str(o.cidr)
    const proto = lc(o.protocol || 'tcp')
    if (
      !from ||
      !to ||
      from > to ||
      to > 65535 ||
      !cidr ||
      !/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(cidr) ||
      (proto !== 'tcp' && proto !== 'udp')
    )
      throw bad('INVALID_FIELDS', 'An inbound rule needs a port (or range) and an IPv4 source.')
    out.push({ protocol: proto, from_port: from, to_port: to, cidr })
  }
  if (out.length > 90) throw bad('INVALID_FIELDS', 'At most 90 inbound rules.')
  return out
}

const ruleKey = (r: NsgRule) => `${r.protocol}:${r.from_port}-${r.to_port}:${r.cidr}`
const fwKey = (r: FwRule) => `${r.name}:${r.start_ip}-${r.end_ip}`

/** "Canonical:ubuntu-24_04-lts:server:24.04.202411050" → its four parts. */
export function imageParts(
  v: unknown
): { publisher: string; offer: string; sku: string; version: string } | null {
  const parts = typeof v === 'string' ? v.split(':') : []
  if (parts.length !== 4 || !parts.every((x) => /^[\w.-]{1,64}$/.test(x))) return null
  const [publisher, offer, sku, version] = parts
  return { publisher, offer, sku, version }
}

const DEFS: InfraDef[] = [
  {
    type: VNET,
    ns: 'Microsoft.Network',
    kind: 'virtualNetworks',
    version: INFRA_API.network,
    namePattern: /^[A-Za-z0-9][\w.-]{0,62}\w$/,
    tags: 'resource',
    compare: [],
    createKeys: ['name', 'location', 'address_space'],
    updatable: false,
    body: (_ctx, d) => ({
      location: str(d.fields.location),
      tags: tagsFor(d),
      // No `subnets` here: they are their own resources, and a PUT of the network with a subnet
      // list would delete any subnet not in it.
      properties: { addressSpace: { addressPrefixes: [str(d.fields.address_space)] } }
    }),
    observe: (raw, p) => ({
      fields: {
        resource_group: groupPath(p.sub, p.group),
        name: str(raw.name),
        location: str(raw.location),
        address_space: str(asObj(asObj(raw.properties).addressSpace).addressPrefixes?.[0])
      },
      status: provisioning(raw)
    })
  },
  {
    type: SUBNET,
    ns: 'Microsoft.Network',
    kind: 'virtualNetworks',
    version: INFRA_API.network,
    child: () => 'subnets',
    parentField: 'virtual_network',
    namePattern: /^[A-Za-z0-9][\w.-]{0,78}\w$/,
    tags: 'parent',
    compare: [],
    createKeys: ['name', 'cidr'],
    updatable: false,
    body: (_ctx, d) => ({ properties: { addressPrefix: str(d.fields.cidr) } }),
    observe: (raw, p) => ({
      fields: {
        virtual_network: idText({ ...p, child: undefined }),
        name: str(raw.name),
        cidr: str(asObj(raw.properties).addressPrefix)
      },
      status: provisioning(raw)
    })
  },
  {
    type: NSG,
    rePut: true,
    ns: 'Microsoft.Network',
    kind: 'networkSecurityGroups',
    version: INFRA_API.network,
    namePattern: /^[A-Za-z0-9][\w.-]{0,78}\w$/,
    tags: 'resource',
    compare: ['ingress'],
    createKeys: ['name', 'location', 'ingress'],
    updatable: true,
    body: (_ctx, d) => ({
      location: str(d.fields.location),
      tags: tagsFor(d),
      properties: {
        // Every rule Inbound + Allow, numbered in order (priority 200, 210, …); Azure denies the
        // rest of the internet by default (DenyAllInBound).
        securityRules: nsgRules(d.fields.ingress).map((r, i) => ({
          name: `hub-${i + 1}`,
          properties: {
            priority: 200 + i * 10,
            direction: 'Inbound',
            access: 'Allow',
            protocol: r.protocol === 'udp' ? 'Udp' : 'Tcp',
            sourceAddressPrefix: r.cidr,
            sourcePortRange: '*',
            destinationAddressPrefix: '*',
            destinationPortRange:
              r.from_port === r.to_port ? String(r.from_port) : `${r.from_port}-${r.to_port}`
          }
        }))
      }
    }),
    observe: (raw, p) => {
      const rules = Array.isArray(asObj(raw.properties).securityRules)
        ? (asObj(raw.properties).securityRules as Obj[])
        : []
      const ingress: NsgRule[] = []
      for (const r of rules) {
        const pr = asObj(r.properties)
        if (lc(pr.direction) !== 'inbound' || lc(pr.access) !== 'allow') continue
        const range = String(pr.destinationPortRange ?? '')
        const m = /^(\d+)(?:-(\d+))?$/.exec(range)
        const src = str(pr.sourceAddressPrefix)
        if (!m || !src) continue
        ingress.push({
          protocol: lc(pr.protocol) === 'udp' ? 'udp' : 'tcp',
          from_port: Number(m[1]),
          to_port: Number(m[2] ?? m[1]),
          cidr: src === '*' || lc(src) === 'internet' ? '0.0.0.0/0' : src
        })
      }
      return {
        fields: {
          resource_group: groupPath(p.sub, p.group),
          name: str(raw.name),
          location: str(raw.location),
          ingress
        },
        status: provisioning(raw)
      }
    },
    norm: (field, v) =>
      field === 'ingress'
        ? (() => {
            try {
              return JSON.stringify(nsgRules(v).map(ruleKey).sort())
            } catch {
              return JSON.stringify(v ?? null)
            }
          })()
        : v
  },
  {
    type: PIP,
    ns: 'Microsoft.Network',
    kind: 'publicIPAddresses',
    version: INFRA_API.network,
    namePattern: /^[A-Za-z0-9][\w.-]{0,78}\w$/,
    tags: 'resource',
    compare: [],
    createKeys: ['name', 'location'],
    updatable: false,
    body: (_ctx, d) => ({
      location: str(d.fields.location),
      tags: tagsFor(d),
      sku: { name: 'Standard', tier: 'Regional' },
      properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' }
    }),
    observe: (raw, p) => ({
      fields: {
        resource_group: groupPath(p.sub, p.group),
        name: str(raw.name),
        location: str(raw.location),
        ip_address: str(asObj(raw.properties).ipAddress)
      },
      status: provisioning(raw)
    })
  },
  {
    type: NIC,
    ns: 'Microsoft.Network',
    kind: 'networkInterfaces',
    version: INFRA_API.network,
    namePattern: /^[A-Za-z0-9][\w.-]{0,78}\w$/,
    tags: 'resource',
    compare: [],
    createKeys: ['name', 'location'],
    updatable: false,
    body: (_ctx, d) => ({
      location: str(d.fields.location),
      tags: tagsFor(d),
      properties: {
        networkSecurityGroup: { id: refId(d, 'network_security_group', 'network security group') },
        ipConfigurations: [
          {
            name: 'ipconfig1',
            properties: {
              primary: true,
              privateIPAllocationMethod: 'Dynamic',
              subnet: { id: refId(d, 'subnet', 'subnet') },
              publicIPAddress: { id: refId(d, 'public_ip', 'public IP address') }
            }
          }
        ]
      }
    }),
    observe: (raw, p) => {
      const props = asObj(raw.properties)
      const ip = asObj(asObj(props.ipConfigurations?.[0]).properties)
      return {
        fields: {
          resource_group: groupPath(p.sub, p.group),
          name: str(raw.name),
          location: str(raw.location),
          subnet: str(asObj(ip.subnet).id),
          public_ip: str(asObj(ip.publicIPAddress).id),
          network_security_group: str(asObj(props.networkSecurityGroup).id),
          private_ip: str(ip.privateIPAddress)
        },
        status: provisioning(raw)
      }
    }
  },
  {
    type: VM,
    ns: 'Microsoft.Compute',
    kind: 'virtualMachines',
    version: INFRA_API.compute,
    namePattern: /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/,
    tags: 'resource',
    compare: [],
    createKeys: ['name', 'location', 'size', 'image', 'os_disk_gb'],
    updatable: false,
    body(_ctx, d) {
      const f = d.fields
      const image = imageParts(f.image)
      if (!image) throw bad('INVALID_FIELDS', 'The image must be publisher:offer:sku:version.')
      const user = str(f.admin_username) ?? 'nivaro'
      if (
        !/^[a-z][a-z0-9_-]{0,31}$/.test(user) ||
        ['root', 'admin', 'administrator'].includes(user)
      )
        throw bad('INVALID_FIELDS', 'The admin user name is not one Azure accepts.')
      const key = str(f.ssh_public_key)
      if (
        !key ||
        !/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+( [^\n]*)?$/.test(key)
      )
        throw bad('INVALID_FIELDS', 'The VM needs an OpenSSH public key.')
      const script = str(f.user_data)
      const disk = num(f.os_disk_gb) ?? 64
      return {
        location: str(f.location),
        tags: tagsFor(d),
        properties: {
          hardwareProfile: { vmSize: str(f.size) },
          storageProfile: {
            imageReference: image,
            osDisk: {
              createOption: 'FromImage',
              diskSizeGB: disk,
              managedDisk: { storageAccountType: 'StandardSSD_LRS' },
              // The disk goes with the VM: nothing billed is left behind by a removal.
              deleteOption: 'Delete'
            }
          },
          osProfile: {
            computerName: str(f.name),
            adminUsername: user,
            ...(script ? { customData: Buffer.from(script, 'utf8').toString('base64') } : {}),
            linuxConfiguration: {
              disablePasswordAuthentication: true,
              ssh: { publicKeys: [{ path: `/home/${user}/.ssh/authorized_keys`, keyData: key }] },
              provisionVMAgent: true
            }
          },
          networkProfile: {
            networkInterfaces: [
              {
                id: refId(d, 'network_interface', 'network interface'),
                properties: { primary: true, deleteOption: 'Detach' }
              }
            ]
          },
          // Managed boot diagnostics: the serial console log the Hub reads the agent's
          // certificate fingerprint from (no storage account of the Hub's).
          diagnosticsProfile: { bootDiagnostics: { enabled: true } }
        }
      }
    },
    observe(raw, p) {
      const props = asObj(raw.properties)
      const img = asObj(asObj(props.storageProfile).imageReference)
      const nic = asObj(asObj(props.networkProfile).networkInterfaces?.[0])
      const image =
        img.publisher && img.offer && img.sku
          ? `${img.publisher}:${img.offer}:${img.sku}:${img.exactVersion ?? img.version ?? ''}`
          : null
      return {
        fields: {
          resource_group: groupPath(p.sub, p.group),
          name: str(raw.name),
          location: str(raw.location),
          size: str(asObj(props.hardwareProfile).vmSize),
          image,
          os_disk_gb: num(asObj(asObj(props.storageProfile).osDisk).diskSizeGB),
          admin_username: str(asObj(props.osProfile).adminUsername),
          network_interface: str(nic.id),
          vm_id: str(props.vmId)
        },
        status: provisioning(raw)
      }
    }
  },
  {
    type: PG,
    ns: 'Microsoft.DBforPostgreSQL',
    kind: 'flexibleServers',
    version: INFRA_API.postgres,
    namePattern: /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/,
    tags: 'resource',
    compare: ['firewall_rules', 'require_secure_transport'],
    createKeys: ['name', 'location', 'version', 'sku_name', 'storage_gb', 'firewall_rules'],
    updatable: true,
    // A flexible server takes 5–15 minutes to make; Ready is its done state.
    stateOf: (raw) => str(asObj(raw.properties).state) ?? provisioning(raw),
    doneStates: ['Ready', 'Succeeded'],
    waitMinutes: 30,
    // TLS is always required: a server where someone turned it off plans an update.
    defaults: { require_secure_transport: 'on' },
    async enrich(ctx, id) {
      const rules = await armList(ctx, `${id}/firewallRules`, armVersion(INFRA_API.postgres))
      const tls = await armCall(ctx, 'GET', `${id}/configurations/require_secure_transport`, {
        query: armVersion(INFRA_API.postgres),
        allow: [404]
      })
      const value = tls.status === 404 ? null : str(asObj(asObj(tls.body).properties).value)
      return {
        firewall_rules: rules
          .map((r) => ({
            name: str(r?.name),
            start_ip: str(asObj(r?.properties).startIpAddress),
            end_ip: str(asObj(r?.properties).endIpAddress)
          }))
          .filter((r) => r.name && r.start_ip && r.end_ip),
        // Not readable (404): left out, so the plan does not change it blindly.
        ...(value == null ? {} : { require_secure_transport: lc(value) })
      }
    },
    secrets: (d) => {
      const p = str(asObj(d?.fields.admin_password).plain)
      return p ? [p] : []
    },
    body(_ctx, d) {
      const f = d.fields
      const login = str(f.admin_login)
      const password = str(asObj(f.admin_password).plain)
      if (
        !login ||
        !/^[a-z][a-z0-9_]{0,62}$/.test(login) ||
        /^(azure_|pg_|admin$|root$)/.test(login)
      )
        throw bad('INVALID_FIELDS', 'The admin login is not one Azure PostgreSQL accepts.')
      if (!password) throw bad('INVALID_FIELDS', 'The server needs its admin password.')
      return {
        location: str(f.location),
        tags: tagsFor(d),
        sku: { name: str(f.sku_name) ?? 'Standard_B1ms', tier: str(f.tier) ?? 'Burstable' },
        properties: {
          version: str(f.version) ?? '16',
          administratorLogin: login,
          administratorLoginPassword: password,
          storage: { storageSizeGB: num(f.storage_gb) ?? 32 },
          backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' },
          highAvailability: { mode: 'Disabled' },
          // Public access, limited by the firewall rules below (TLS is required: `after` sets
          // `require_secure_transport = on`, and the plan compares it).
          network: { publicNetworkAccess: 'Enabled' }
        }
      }
    },
    observe(raw, p) {
      const props = asObj(raw.properties)
      return {
        fields: {
          resource_group: groupPath(p.sub, p.group),
          name: str(raw.name),
          location: str(raw.location),
          version: str(props.version),
          sku_name: str(asObj(raw.sku).name),
          tier: str(asObj(raw.sku).tier),
          storage_gb: num(asObj(props.storage).storageSizeGB),
          admin_login: str(props.administratorLogin),
          fqdn: str(props.fullyQualifiedDomainName)
        },
        status: str(props.state) ?? provisioning(raw)
      }
    },
    norm: (field, v) =>
      field === 'firewall_rules'
        ? (() => {
            try {
              return JSON.stringify(firewallRules(v).map(fwKey).sort())
            } catch {
              return JSON.stringify(v ?? null)
            }
          })()
        : v,
    // TLS required, then the firewall: every listed rule PUT, every other rule removed (the list
    // is the whole truth).
    async after(ctx, id, d) {
      const tls = await armCall(ctx, 'GET', `${id}/configurations/require_secure_transport`, {
        query: armVersion(INFRA_API.postgres),
        allow: [404]
      })
      if (tls.status === 404 || lc(asObj(asObj(tls.body).properties).value) !== 'on')
        await armCall(ctx, 'PUT', `${id}/configurations/require_secure_transport`, {
          query: armVersion(INFRA_API.postgres),
          body: { properties: { value: 'on', source: 'user-override' } },
          wait: true,
          tries: 120,
          pollMs: 5000
        })
      const want = firewallRules(d.fields.firewall_rules)
      const have = await armList(ctx, `${id}/firewallRules`, armVersion(INFRA_API.postgres))
      const wantBy = new Map(want.map((r) => [r.name, r]))
      for (const r of want) {
        const cur = have.find((h) => str(h?.name) === r.name)
        const props = asObj(cur?.properties)
        if (cur && props.startIpAddress === r.start_ip && props.endIpAddress === r.end_ip) continue
        await armCall(ctx, 'PUT', `${id}/firewallRules/${r.name}`, {
          query: armVersion(INFRA_API.postgres),
          body: { properties: { startIpAddress: r.start_ip, endIpAddress: r.end_ip } },
          wait: true
        })
      }
      for (const h of have) {
        const n = str(h?.name)
        if (!n || wantBy.has(n) || !/^[\w-]{1,128}$/.test(n)) continue
        await armCall(ctx, 'DELETE', `${id}/firewallRules/${n}`, {
          query: armVersion(INFRA_API.postgres),
          allow: [404],
          wait: true
        })
      }
    }
  },
  {
    type: DNS_ZONE,
    ns: 'Microsoft.Network',
    kind: 'dnsZones',
    version: INFRA_API.dns,
    namePattern: /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    tags: 'resource',
    compare: [],
    createKeys: ['name'],
    updatable: false,
    body: (_ctx, d) => ({
      location: 'global',
      tags: tagsFor(d),
      properties: { zoneType: 'Public' }
    }),
    observe: (raw, p) => {
      const props = asObj(raw.properties)
      return {
        fields: {
          resource_group: groupPath(p.sub, p.group),
          name: lc(raw.name),
          private: lc(props.zoneType) === 'private',
          name_servers: Array.isArray(props.nameServers) ? props.nameServers.map(String) : []
        },
        status: null
      }
    }
  },
  {
    type: DNS_RECORD,
    rePut: true,
    ns: 'Microsoft.Network',
    kind: 'dnsZones',
    version: INFRA_API.dns,
    child: (f) => {
      const t = String(f.record_type ?? '').toUpperCase()
      if (t !== 'A' && t !== 'AAAA' && t !== 'CNAME')
        throw bad('INVALID_FIELDS', 'A record is A, AAAA or CNAME.')
      return t
    },
    parentField: 'zone',
    namePattern:
      /^(@|\*|(\*\.)?[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)*)$/,
    tags: 'metadata',
    compare: ['ttl', 'values'],
    createKeys: ['name', 'record_type', 'ttl', 'values'],
    updatable: true,
    nameOf(d, zone) {
      const full = lc(d.fields.name).replace(/\.$/, '')
      const z = lc(zone?.name)
      if (!full || !z) return null
      if (full === z) return '@'
      if (!full.endsWith(`.${z}`)) throw bad('INVALID_FIELDS', `${full} is not in the zone ${z}.`)
      return full.slice(0, -(z.length + 1))
    },
    body(_ctx, d) {
      const t = String(d.fields.record_type ?? '').toUpperCase()
      const values = Array.isArray(d.fields.values)
        ? d.fields.values.map((v: unknown) => String(v).trim()).filter(Boolean)
        : []
      if (!values.length) throw bad('INVALID_FIELDS', 'A record needs a value.')
      const props: Obj = { TTL: num(d.fields.ttl) ?? 300, metadata: tagsFor(d) }
      if (t === 'A') props.ARecords = values.map((v: string) => ({ ipv4Address: v }))
      else if (t === 'AAAA') props.AAAARecords = values.map((v: string) => ({ ipv6Address: v }))
      else {
        if (values.length !== 1) throw bad('INVALID_FIELDS', 'A CNAME record has one value.')
        props.CNAMERecord = { cname: values[0].replace(/\.$/, '') }
      }
      return { properties: props }
    },
    observe(raw, p) {
      const props = asObj(raw.properties)
      const values = [
        ...(Array.isArray(props.ARecords) ? props.ARecords.map((r: Obj) => r.ipv4Address) : []),
        ...(Array.isArray(props.AAAARecords)
          ? props.AAAARecords.map((r: Obj) => r.ipv6Address)
          : []),
        ...(props.CNAMERecord?.cname ? [String(props.CNAMERecord.cname).replace(/\.$/, '')] : [])
      ].filter((v): v is string => typeof v === 'string')
      return {
        fields: {
          zone: idText({ ...p, child: undefined }),
          name: lc(props.fqdn ?? '').replace(/\.$/, '') || null,
          record_type: p.child?.kind.toUpperCase() ?? null,
          ttl: num(props.TTL),
          values
        },
        status: provisioning(raw)
      }
    },
    norm: (field, v) =>
      field === 'values' && Array.isArray(v)
        ? JSON.stringify(v.map((x) => lc(x).replace(/\.$/, '')).sort())
        : v
  }
]

const DEF_BY_TYPE = new Map(DEFS.map((d) => [d.type, d]))

export const isInfraType = (type: string) => INFRA_TYPES.includes(type)

function defOf(type: string): InfraDef {
  const d = DEF_BY_TYPE.get(type)
  if (!d) throw bad('UNKNOWN_TYPE', `Azure has no resource type ${type}.`)
  return d
}

/** The id's shape must be the type's (BAD_ID): a VM id is never read as a NIC. */
function expect(def: InfraDef, p: InfraId): void {
  const ok =
    lc(p.ns) === lc(def.ns) &&
    lc(p.kind) === lc(def.kind) &&
    (def.child ? !!p.child : !p.child) &&
    (def.type !== SUBNET || lc(p.child?.kind) === 'subnets') &&
    (def.type !== DNS_RECORD || ['a', 'aaaa', 'cname'].includes(lc(p.child?.kind)))
  if (!ok) throw bad('BAD_ID', `That id is not a ${def.type} id.`)
}

/** The id a create makes (null when a parent is not made yet). */
export function infraIdOf(ctx: ProviderContext, desired: DesiredResource): string | null {
  const def = defOf(desired.type)
  if (def.child && def.parentField) {
    const parentRef = desired.refs?.[def.parentField]
    if (typeof parentRef !== 'string' || !parentRef) return null
    const parent = pinned(ctx, parentRef)
    const name = def.nameOf ? def.nameOf(desired, parent) : str(desired.fields.name)
    if (!name || !def.namePattern.test(name))
      throw bad('BAD_ID', `That ${def.type.split('.')[1].replace(/_/g, ' ')} name is not valid.`)
    return idText({ ...parent, child: { kind: def.child(desired.fields), name } })
  }
  const groupRef = desired.refs?.resource_group
  if (typeof groupRef !== 'string' || !groupRef) return null
  const g = pinnedGroup(ctx, groupRef)
  const name = str(desired.fields.name)
  if (!name || !def.namePattern.test(name))
    throw bad('BAD_ID', `That ${def.type.split('.')[1].replace(/_/g, ' ')} name is not valid.`)
  return idText({ sub: g.sub, group: g.group, ns: def.ns, kind: def.kind, name })
}

// ── Reads ──

async function getRaw(ctx: ProviderContext, id: string, version: string): Promise<Obj | null> {
  const r = await armCall(ctx, 'GET', id, { query: armVersion(version), allow: [404] })
  return r.status === 404 ? null : asObj(r.body)
}

const portal = (id: string) => `https://portal.azure.com/#@/resource${id}/overview`

/** toObserved plus the fields the type reads with extra calls (enrich). */
async function observedFull(
  ctx: ProviderContext,
  def: InfraDef,
  raw: Obj,
  id: string
): Promise<Observed> {
  const seen = toObserved(def, raw, id)
  if (def.enrich) seen.fields = { ...seen.fields, ...(await def.enrich(ctx, id)) }
  return seen
}

function toObserved(def: InfraDef, raw: Obj, id: string): Observed {
  const p = parseInfraId(id) as InfraId
  const { fields, status } = def.observe(raw, p)
  const tagSource =
    def.tags === 'metadata'
      ? asObj(raw.properties).metadata
      : def.tags === 'resource'
        ? raw.tags
        : {}
  return {
    type: def.type,
    externalId: id,
    name: str(fields.name) ?? str(raw.name),
    fields,
    tags: hubTags(tagSource),
    status,
    url: portal(def.child ? idText({ ...p, child: undefined }) : id)
  }
}

export async function observeInfra(
  ctx: ProviderContext,
  type: string,
  externalId: string
): Promise<Observed | null> {
  const def = defOf(type)
  const p = pinned(ctx, externalId)
  expect(def, p)
  const id = idText(p)
  const raw = await getRaw(ctx, id, def.version)
  return raw ? observedFull(ctx, def, raw, id) : null
}

export async function listInfra(ctx: ProviderContext, type: string): Promise<ListPage> {
  const def = defOf(type)
  const items: Observed[] = []
  for (const sub of subscriptionsOf(ctx.config)) {
    const tops = await armList(
      ctx,
      `/subscriptions/${sub}/providers/${def.ns}/${def.kind}`,
      armVersion(def.version)
    )
    for (const top of tops) {
      const p = parseInfraId(top?.id)
      if (!p || p.child) continue
      if (!def.child) {
        items.push(await observedFull(ctx, def, asObj(top), idText(p)))
        continue
      }
      const base = idText(p)
      const kids = await armList(
        ctx,
        type === SUBNET ? `${base}/subnets` : `${base}/recordsets`,
        armVersion(def.version)
      )
      for (const kid of kids) {
        const kp = parseInfraId(kid?.id)
        if (!kp?.child) continue
        try {
          expect(def, kp)
        } catch {
          continue
        }
        items.push(toObserved(def, asObj(kid), idText(kp)))
      }
    }
  }
  return { items, cursor: null }
}

/**
 * Parts carrying this row's resource tag (engine findOwnAtProvider): ARM's resource list filtered
 * by the `nivaro-hub-resource` tag, then each read in full. Untaggable children answer none.
 */
export async function findOwnInfra(
  ctx: ProviderContext,
  type: string,
  resourceId: number
): Promise<Observed[]> {
  const def = defOf(type)
  if (def.tags !== 'resource' || !Number.isInteger(resourceId)) return []
  const out: Observed[] = []
  for (const sub of subscriptionsOf(ctx.config)) {
    const found = await armList(ctx, `/subscriptions/${sub}/resources`, {
      ...armVersion(INFRA_API.resources),
      $filter: `tagName eq 'nivaro-hub-resource' and tagValue eq '${resourceId}'`
    })
    for (const f of found) {
      if (lc(f?.type) !== lc(`${def.ns}/${def.kind}`)) continue
      const p = parseInfraId(f?.id)
      if (!p || p.child) continue
      const seen = await observeInfra(ctx, type, idText(p)).catch(() => null)
      if (seen) out.push(seen)
    }
  }
  return out
}

// ── Plan ──

const norm = (def: InfraDef, field: string, v: unknown): unknown => {
  const n = def.norm ? def.norm(field, v) : v
  if (n === undefined || n === '') return null
  return typeof n === 'string' ? n.toLowerCase() : n
}

function same(def: InfraDef, field: string, a: unknown, b: unknown): boolean {
  const x = norm(def, field, a)
  const y = norm(def, field, b)
  if (typeof x === 'number' || typeof y === 'number') return Number(x) === Number(y)
  return JSON.stringify(x) === JSON.stringify(y)
}

export function planInfra(desired: DesiredResource | null, observed: Observed | null): PlannedOp[] {
  const type = desired?.type ?? observed?.type ?? ''
  const def = DEF_BY_TYPE.get(type)
  const spec = INFRA_SPECS.find((s) => s.key === type)
  if (!def || !spec) return []
  const base = {
    type,
    resourceId: desired?.resourceId ?? null,
    externalId: observed?.externalId ?? desired?.externalId ?? null,
    preconditions: {} as Record<string, unknown>,
    risk: [] as never[]
  }
  if (!desired) {
    if (!observed) return []
    return [
      {
        ...base,
        kind: 'delete',
        reason: `Delete ${typedName(spec.label, observed.name)}`,
        changes: [],
        preconditions: { $exists: true }
      }
    ]
  }
  const want = { ...(def.defaults ?? {}), ...desired.fields }
  if (!observed)
    return [
      {
        ...base,
        kind: 'create',
        reason: `Create ${typedName(spec.label, str(want.name))}`,
        changes: def.createKeys
          .filter((k) => want[k] !== undefined && want[k] !== null && want[k] !== '')
          .map((k) => ({ field: k, to: want[k] }))
      }
    ]
  const changes: FieldChange[] = []
  for (const k of def.compare) {
    if (want[k] === undefined || want[k] === null) continue
    if (observed.fields[k] === undefined) continue
    if (!same(def, k, want[k], observed.fields[k]))
      changes.push({ field: k, from: observed.fields[k], to: want[k] })
  }
  if (!changes.length)
    return [
      {
        ...base,
        kind: 'noop',
        reason: `${typedName(spec.label, observed.name)} is up to date`,
        changes: []
      }
    ]
  return [
    {
      ...base,
      kind: 'update',
      reason: `Change ${fieldWords(spec.fields, changes)} of ${typedName(spec.label, observed.name)}`,
      changes,
      ...(def.updatable
        ? {}
        : {
            data: {
              $blocker: {
                code: 'NOT_UPDATABLE',
                message: `${spec.label} cannot be changed in place.`
              }
            }
          })
    }
  ]
}

// ── Apply ──

const ok = (externalId: string | null, observed: Observed | null, status: number): OpResult => ({
  ok: true,
  externalId,
  observed,
  answer: { status }
})

/** ARM codes that mean "something still uses this part": the delete may work a little later. */
const IN_USE_CODES: ReadonlySet<string> = new Set([
  'InUseSubnetCannotBeDeleted',
  'InUseNetworkSecurityGroupCannotBeDeleted',
  'PublicIPAddressCannotBeDeleted',
  'InUsePublicIpAddressCannotBeDeleted',
  'NicInUse',
  'NicReservedForAnotherVm',
  'AnotherOperationInProgress',
  'InUseRouteTableCannotBeDeleted',
  'ServerBusy'
])

/**
 * A part found at its create's id: this row's own earlier create (re-used) only when it carries
 * this row's resource tag and this Hub's identity — or, for an untaggable child, when its parent
 * carries this Hub's identity.
 */
async function ownEarlier(
  ctx: ProviderContext,
  def: InfraDef,
  raw: Obj,
  id: string,
  desired: DesiredResource
): Promise<boolean> {
  if (desired.externalId && lc(desired.externalId) === lc(id)) return true
  const mark = desired.tags?.['nivaro-hub:resource']
  if (def.tags === 'parent') {
    const p = parseInfraId(id) as InfraId
    const parent = await getRaw(ctx, idText({ ...p, child: undefined }), def.version)
    return !!parent && madeByThisHub(hubTags(parent.tags))
  }
  const tags = hubTags(def.tags === 'metadata' ? asObj(raw.properties).metadata : raw.tags)
  return !!mark && tags['nivaro-hub:resource'] === mark && madeByThisHub(tags)
}

const stateOf = (def: InfraDef, raw: Obj) => (def.stateOf ?? provisioning)(raw)
const SETTLE_POLL_MS = 3000

/** The part is still being made or changed by Azure (a create in flight). */
function busy(def: InfraDef, raw: Obj): boolean {
  const s = stateOf(def, raw)
  return !!s && !(def.doneStates ?? ['Succeeded']).includes(s) && s !== 'Failed' && s !== 'Canceled'
}

/** Waits (bounded by the type's waitMinutes) until the part's own state is done. */
async function settle(ctx: ProviderContext, def: InfraDef, id: string): Promise<Obj | null> {
  const tries = Math.ceil(((def.waitMinutes ?? 3) * 60_000) / SETTLE_POLL_MS)
  for (let i = 0; i < tries; i++) {
    const raw = await getRaw(ctx, id, def.version)
    if (!raw) return null
    const s = stateOf(def, raw)
    if (!s || (def.doneStates ?? ['Succeeded']).includes(s)) return raw
    if (s === 'Failed' || s === 'Canceled')
      throw bad('OPERATION_FAILED', `Azure reports the ${def.type} as ${s.toLowerCase()}.`)
    await sleep(i === 0 ? 300 : SETTLE_POLL_MS, ctx.signal)
    if (ctx.signal.aborted) throw bad('ABORTED', 'The run was cancelled while waiting for Azure.')
  }
  throw bad(
    'OPERATION_PENDING',
    'Azure is still working on the resource; it will be checked again.',
    true
  )
}

async function put(ctx: ProviderContext, def: InfraDef, id: string, desired: DesiredResource) {
  // Follow Azure's long-running operation for the type's whole wait (a PostgreSQL server: 30
  // minutes), not the default 7.
  await armCall(ctx, 'PUT', id, {
    query: armVersion(def.version),
    body: def.body(ctx, desired),
    wait: true,
    tries: Math.ceil(((def.waitMinutes ?? 7) * 60_000) / 5000),
    pollMs: 5000
  })
}

export async function applyInfra(
  ctx0: ProviderContext,
  op: PlannedOp,
  desired: DesiredResource | null
): Promise<OpResult> {
  const def = defOf(op.type)
  const ctx = withScrub(ctx0, def.secrets?.(desired) ?? [])
  if (op.kind === 'noop') {
    const seen = op.externalId ? await observeInfra(ctx, op.type, op.externalId) : null
    return ok(op.externalId, seen, 200)
  }
  if (op.kind === 'replace')
    throw bad('INVALID', 'Azure parts here are changed in place or made anew, not replaced.')
  const blocker = asObj(asObj(op.data).$blocker)
  if (blocker.code) throw bad(String(blocker.code), String(blocker.message ?? 'Refused.'))

  if (op.kind === 'delete') {
    const p = pinned(ctx, op.externalId)
    expect(def, p)
    const id = idText(p)
    if (!(await getRaw(ctx, id, def.version))) return ok(id, null, 404)
    try {
      await armCall(ctx, 'DELETE', id, {
        query: armVersion(def.version),
        allow: [404],
        wait: true,
        tries: 120,
        pollMs: 5000
      })
    } catch (e) {
      if (e instanceof ArmError && e.armCode && IN_USE_CODES.has(e.armCode))
        throw new ProviderError(
          'IN_USE',
          `Azure still uses this part (${e.armCode}); it will be tried again.`
        )
      throw e
    }
    if (await getRaw(ctx, id, def.version))
      throw bad('OPERATION_PENDING', 'Azure is still deleting the part.', true)
    return ok(id, null, 200)
  }
  if (!desired) throw bad('INVALID', 'A change needs the wanted values.')

  if (op.kind === 'create') {
    const id = infraIdOf(ctx, desired)
    if (!id) throw bad('PARENT_MISSING', 'A part this one sits in is not created yet.')
    const found = await getRaw(ctx, id, def.version)
    if (found && !(await ownEarlier(ctx, def, found, id, desired)))
      throw bad(
        'ALREADY_EXISTS',
        `A ${def.type.split('.')[1].replace(/_/g, ' ')} with that name already exists and was not made by this Hub for this resource: adopt it instead.`
      )
    // This row's own earlier try: one Azure is still making is waited for, never sent again (a
    // second PUT while a create runs is refused); a finished one is PUT again only when its
    // body is the whole truth (a security group's rules, a record's values). A network PUT
    // without its subnets would drop them, and a server's or VM's body is create-only.
    if (!found || (def.rePut && !busy(def, found))) await put(ctx, def, id, desired)
    const raw = await settle(ctx, def, id)
    if (def.after) await def.after(ctx, id, desired)
    return ok(id, raw ? await observedFull(ctx, def, raw, id) : null, found ? 200 : 201)
  }

  // update
  if (!def.updatable) throw bad('NOT_UPDATABLE', `This ${def.type} cannot be changed in place.`)
  const p = pinned(ctx, op.externalId)
  expect(def, p)
  const id = idText(p)
  if (desired.externalId && lc(desired.externalId) !== lc(id))
    throw bad('TARGET_MISMATCH', 'That part is not the one this change names.')
  const current = await getRaw(ctx, id, def.version)
  if (!current) throw bad('NOT_FOUND', 'The part is gone at Azure.')
  const changed = new Set(op.changes.map((c) => c.field))
  // A PostgreSQL server changes only its firewall and TLS setting here (written by `after`):
  // its body (login, password) is create-only.
  const PG_AFTER = new Set(['firewall_rules', 'require_secure_transport'])
  if (def.type !== PG || [...changed].some((f) => !PG_AFTER.has(f))) {
    if (def.type === PG)
      throw bad('NOT_UPDATABLE', 'Only the firewall and TLS setting of the server change here.')
    await put(ctx, def, id, desired)
  }
  const raw = await settle(ctx, def, id)
  if (def.after) await def.after(ctx, id, desired)
  return ok(id, raw ? await observedFull(ctx, def, raw, id) : null, 200)
}

export async function findExistingInfra(
  ctx: ProviderContext,
  type: string,
  desired: DesiredResource
): Promise<Observed | null> {
  if (desired.externalId) return null
  const id = infraIdOf(ctx, desired)
  if (!id) return null
  const seen = await observeInfra(ctx, type, id)
  if (!seen) return null
  // Something else at that id blocks the plan (adopt it instead); this row's own earlier create
  // (its tags name this row and this Hub) does not: the create re-applies it, never makes two.
  const def = defOf(type)
  const raw = await getRaw(ctx, id, def.version)
  return raw && (await ownEarlier(ctx, def, raw, id, desired)) ? null : seen
}

export async function healthInfra(
  ctx: ProviderContext,
  type: string,
  externalId: string
): Promise<HealthAnswer> {
  const checkedAt = ctx.now().toISOString()
  const seen = await observeInfra(ctx, type, externalId)
  if (!seen) return { status: 'down', message: 'It is gone at Azure.', checkedAt }
  const s = String(seen.status ?? '')
  if (!s || ['Succeeded', 'Ready'].includes(s)) return { status: 'ok', checkedAt }
  if (['Failed', 'Canceled', 'Stopped', 'Disabled'].includes(s))
    return { status: 'down', message: `Azure reports ${s.toLowerCase()}.`, checkedAt }
  return { status: 'warn', message: `Azure reports ${s.toLowerCase()}.`, checkedAt }
}

export { HUB_IDENTITY_TAG }
