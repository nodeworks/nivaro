import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hub program 2, idea #11: the Azure infrastructure types an Azure deploy location is built from
// (virtual network, subnet, network security group, public IP, network interface, VM, PostgreSQL
// flexible server) and Azure DNS, plus the location reads (Ubuntu image, boot diagnostics log),
// against recorded, fake-valued answers. Nothing here ran against a live Azure subscription.

vi.mock('../../../services/hub/providers/pricing/cache.js', () => ({
  PRICE_CACHE_MS: 7 * 24 * 3600 * 1000,
  readCachedPrice: vi.fn(async () => null),
  writeCachedPrice: vi.fn(async () => undefined)
}))

const { makeProviderContext, forgetConnectionTokens } = await import(
  '../../../services/hub/providers/context.js'
)
const { ensureCoreProviders } = await import('../../../services/hub/providers/index.js')
const registry = await import('../../../services/hub/providers/registry.js')
const { azureAdapter } = await import('../../../services/hub/providers/azure/index.js')
const reads = await import('../../../services/hub/providers/azure/reads.js')
const { hubIdentity } = await import('../../../services/hub/providers/hub-identity.js')

import type { DesiredResource, PlannedOp } from '../../../services/hub/providers/types.js'

const FIX = join(import.meta.dirname, '../../../services/hub/providers/azure/__fixtures__')
const fx = (name: string): any => JSON.parse(readFileSync(join(FIX, `${name}.json`), 'utf8'))

const TENANT = '00000000-0000-4000-8000-0000000000aa'
const CLIENT = '00000000-0000-4000-8000-0000000000bb'
const SUB = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'
const SECRET = 'test-secret-azure-client-0001'
const RG = `/subscriptions/${SUB}/resourceGroups/nvr-west`
const NET = `${RG}/providers/Microsoft.Network`
const VNET = `${NET}/virtualNetworks/nvr-west-vnet`
const SUBNET = `${VNET}/subnets/nvr-west-box`
const NSG = `${NET}/networkSecurityGroups/nvr-west-nsg`
const PIP = `${NET}/publicIPAddresses/nvr-west-ip`
const NIC = `${NET}/networkInterfaces/nvr-west-nic`
const VM = `${RG}/providers/Microsoft.Compute/virtualMachines/nvr-west`
const PG = `${RG}/providers/Microsoft.DBforPostgreSQL/flexibleServers/nvr-west-db-1a2b3c`
const ZONE = `${NET}/dnsZones/apps.example.org`
const KEY = 'a'.repeat(64)
const SSH =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl test@example'

const jwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.test-sig`

interface Call {
  method: string
  host: string
  path: string
  query: URLSearchParams
  body: any
  headers: Record<string, string>
}
interface Route {
  method: string
  path: RegExp
  host?: string
  status?: number
  body?: unknown | ((n: number, call: Call) => unknown)
  text?: string
  headers?: Record<string, string>
  statuses?: number[]
}

function harness(routes: Route[]) {
  const calls: Call[] = []
  const hits = new Map<Route, number>()
  const fetchImpl = async (url: string, init: any) => {
    const u = new URL(url)
    const raw = init?.body ? String(init.body) : ''
    const call: Call = {
      method: String(init?.method ?? 'GET'),
      host: u.hostname,
      path: u.pathname,
      query: u.searchParams,
      body: raw?.startsWith('{') ? JSON.parse(raw) : raw || undefined,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v
        ])
      )
    }
    calls.push(call)
    if (u.hostname === 'login.microsoftonline.com')
      return new Response(
        JSON.stringify({ access_token: jwt({ tid: TENANT, appid: CLIENT }), expires_in: 3600 }),
        { status: 200 }
      )
    const hit = routes.find(
      (r) =>
        r.method === call.method && r.path.test(call.path) && (!r.host || r.host === u.hostname)
    )
    if (!hit)
      return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 })
    const n = hits.get(hit) ?? 0
    hits.set(hit, n + 1)
    const status = hit.statuses?.[Math.min(n, hit.statuses.length - 1)] ?? hit.status ?? 200
    if (hit.text !== undefined) return new Response(hit.text, { status })
    const body = typeof hit.body === 'function' ? hit.body(n, call) : hit.body
    return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), {
      status,
      headers: hit.headers
    })
  }
  const ctx = makeProviderContext({
    adapter: azureAdapter,
    connectionId: 40,
    config: { tenant_id: TENANT, client_id: CLIENT, subscription_ids: [SUB] },
    secrets: { client_secret: SECRET },
    now: () => new Date('2026-11-30T12:00:00Z'),
    fetch: { fetchImpl: fetchImpl as any, timeoutMs: 60_000 }
  })
  return { ctx, calls }
}

const arm = (c: Call[]) => c.filter((x) => x.host === 'management.azure.com')
const writes = (c: Call[]) => arm(c).filter((x) => x.method !== 'GET')

function desired(
  type: string,
  fields: Record<string, unknown>,
  refs: Record<string, string | string[] | null> = {},
  tags: Record<string, string> = { 'nivaro-hub:resource': '41' },
  externalId: string | null = null
): DesiredResource {
  return {
    resourceId: 41,
    type,
    externalId,
    scope: 'shared',
    appId: null,
    environmentId: null,
    fields,
    refs,
    tags
  }
}
const op = (over: Partial<PlannedOp>): PlannedOp => ({
  kind: 'create',
  type: 'azure.virtual_machine',
  resourceId: 41,
  externalId: null,
  reason: 'x',
  changes: [],
  preconditions: {},
  risk: [],
  ...over
})
const typeOf = (key: string) => azureAdapter.types.find((t) => t.key === key)!

beforeEach(() => {
  forgetConnectionTokens(40)
  registry.resetProvidersForTest()
  ensureCoreProviders()
  vi.stubEnv('ENCRYPTION_KEY', KEY)
})
afterEach(() => {
  vi.unstubAllEnvs()
})

describe('azure infra: registration', () => {
  it('adds the location types and the boot-diagnostics blob host', () => {
    const keys = azureAdapter.types.map((t) => t.key)
    for (const k of [
      'azure.virtual_network',
      'azure.subnet',
      'azure.network_security_group',
      'azure.public_ip',
      'azure.network_interface',
      'azure.virtual_machine',
      'azure.postgres_server',
      'azure.dns_zone',
      'azure.dns_record'
    ])
      expect(keys).toContain(k)
    expect(azureAdapter.connection.hosts({})).toContain('*.blob.core.windows.net')
    // Every billed type is priced.
    for (const k of ['azure.virtual_machine', 'azure.public_ip', 'azure.postgres_server'])
      expect(typeof typeOf(k).estimate).toBe('function')
    expect(typeOf('azure.dns_record').scopes).toEqual(['app', 'shared'])
  })
})

describe('azure infra: the VM', () => {
  const vmFields = {
    name: 'nvr-west',
    location: 'westeurope',
    size: 'Standard_B2s',
    image: 'Canonical:ubuntu-24_04-lts:server:24.04.202411050',
    os_disk_gb: 64,
    admin_username: 'nivaro',
    ssh_public_key: SSH,
    user_data: '#!/bin/bash\necho hello\n'
  }
  const refs = { resource_group: RG, network_interface: NIC }

  it('creates it with the boot script as custom data, the disk going with it, boot diagnostics on and the Hub identity tag', async () => {
    let made = false
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /virtualMachines\/nvr-west$/,
        body: () => (made ? fx('infra-vm') : undefined),
        statuses: [404, 200]
      },
      {
        method: 'PUT',
        path: /virtualMachines\/nvr-west$/,
        status: 201,
        body: () => {
          made = true
          return fx('infra-vm')
        },
        headers: { 'azure-asyncoperation': 'https://management.azure.com/op/vm1' }
      },
      { method: 'GET', path: /^\/op\/vm1$/, body: { status: 'Succeeded' } }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({}),
      desired('azure.virtual_machine', vmFields, refs)
    )
    expect(out.ok).toBe(true)
    expect(out.externalId).toBe(VM)
    expect(out.observed?.fields.size).toBe('Standard_B2s')
    const put = writes(calls).find((c) => c.method === 'PUT')!
    const p = put.body.properties
    expect(Buffer.from(p.osProfile.customData, 'base64').toString()).toBe(vmFields.user_data)
    expect(p.osProfile.linuxConfiguration.disablePasswordAuthentication).toBe(true)
    expect(p.osProfile.linuxConfiguration.ssh.publicKeys[0].keyData).toBe(SSH)
    expect(p.storageProfile.osDisk).toMatchObject({ diskSizeGB: 64, deleteOption: 'Delete' })
    expect(p.storageProfile.imageReference).toEqual({
      publisher: 'Canonical',
      offer: 'ubuntu-24_04-lts',
      sku: 'server',
      version: '24.04.202411050'
    })
    expect(p.diagnosticsProfile.bootDiagnostics.enabled).toBe(true)
    expect(p.networkProfile.networkInterfaces[0].id).toBe(NIC)
    expect(put.body.tags['nivaro-hub-resource']).toBe('41')
    expect(put.body.tags['nivaro-hub-hub']).toBe(hubIdentity())
    expect(put.query.get('api-version')).toBe('2024-07-01')
  })

  it('refuses a VM of that name the Hub did not make for this row (ALREADY_EXISTS) and re-uses its own earlier try', async () => {
    const foreign = { ...fx('infra-vm'), tags: { owner: 'someone' } }
    const h1 = harness([{ method: 'GET', path: /virtualMachines\/nvr-west$/, body: foreign }])
    await expect(
      azureAdapter.apply(h1.ctx, op({}), desired('azure.virtual_machine', vmFields, refs))
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' })
    expect(writes(h1.calls)).toEqual([])

    // Same row tag but ANOTHER Hub's identity: never taken.
    const otherHub = {
      ...fx('infra-vm'),
      tags: { 'nivaro-hub-resource': '41', 'nivaro-hub-hub': 'not-this-hub' }
    }
    const h2 = harness([{ method: 'GET', path: /virtualMachines\/nvr-west$/, body: otherHub }])
    await expect(
      azureAdapter.apply(h2.ctx, op({}), desired('azure.virtual_machine', vmFields, refs))
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' })

    const own = {
      ...fx('infra-vm'),
      tags: { 'nivaro-hub-resource': '41', 'nivaro-hub-hub': hubIdentity() }
    }
    const h3 = harness([
      { method: 'GET', path: /virtualMachines\/nvr-west$/, body: own },
      { method: 'PUT', path: /virtualMachines\/nvr-west$/, body: own }
    ])
    const out = await azureAdapter.apply(
      h3.ctx,
      op({}),
      desired('azure.virtual_machine', vmFields, refs)
    )
    expect(out.ok).toBe(true)
    // A VM's body is create-only: its own earlier try is taken as it is, never PUT again.
    expect(writes(h3.calls)).toEqual([])
  })

  it('pins every id to the connection’s subscriptions and to its own type', async () => {
    const { ctx, calls } = harness([])
    await expect(
      azureAdapter.observe(ctx, 'azure.virtual_machine', VM.replace(SUB, OTHER))
    ).rejects.toMatchObject({ code: 'AZURE_OUT_OF_ACCOUNT' })
    await expect(azureAdapter.observe(ctx, 'azure.virtual_machine', NIC)).rejects.toMatchObject({
      code: 'BAD_ID'
    })
    await expect(
      azureAdapter.apply(
        ctx,
        op({}),
        desired('azure.virtual_machine', vmFields, {
          ...refs,
          resource_group: RG.replace(SUB, OTHER)
        })
      )
    ).rejects.toMatchObject({ code: 'AZURE_OUT_OF_ACCOUNT' })
    expect(arm(calls)).toEqual([])
  })

  it('refuses a VM without an OpenSSH key or with an image that is not publisher:offer:sku:version', async () => {
    const { ctx } = harness([{ method: 'GET', path: /virtualMachines/, status: 404 }])
    await expect(
      azureAdapter.apply(
        ctx,
        op({}),
        desired('azure.virtual_machine', { ...vmFields, ssh_public_key: 'nope' }, refs)
      )
    ).rejects.toMatchObject({ code: 'INVALID_FIELDS' })
    await expect(
      azureAdapter.apply(
        ctx,
        op({}),
        desired('azure.virtual_machine', { ...vmFields, image: 'ubuntu' }, refs)
      )
    ).rejects.toMatchObject({ code: 'INVALID_FIELDS' })
  })

  it('a delete Azure refuses while something still uses the part answers IN_USE', async () => {
    const { ctx } = harness([
      { method: 'GET', path: /networkInterfaces\/nvr-west-nic$/, body: fx('infra-nic') },
      {
        method: 'DELETE',
        path: /networkInterfaces\/nvr-west-nic$/,
        status: 400,
        body: { error: { code: 'NicInUse', message: 'Nic is in use by VM nvr-west' } }
      }
    ])
    await expect(
      azureAdapter.apply(
        ctx,
        op({ kind: 'delete', type: 'azure.network_interface', externalId: NIC }),
        null
      )
    ).rejects.toMatchObject({ code: 'IN_USE' })
  })

  it('a delete of a part already gone is done', async () => {
    const { ctx, calls } = harness([{ method: 'GET', path: /publicIPAddresses/, status: 404 }])
    const out = await azureAdapter.apply(
      ctx,
      op({ kind: 'delete', type: 'azure.public_ip', externalId: PIP }),
      null
    )
    expect(out.ok).toBe(true)
    expect(writes(calls)).toEqual([])
  })

  it('prices a VM from the Retail Prices API: Linux pay-as-you-go hours plus its Standard SSD tier', async () => {
    const { ctx } = harness([
      {
        method: 'GET',
        host: 'prices.azure.com',
        path: /retail\/prices/,
        body: (_n: number, c: Call) =>
          String(c.query.get('$filter')).includes("armSkuName eq 'Standard_B2s'")
            ? fx('infra-retail-vm')
            : { Items: [] }
      }
    ])
    const est = await typeOf('azure.virtual_machine').estimate!(
      ctx,
      desired('azure.virtual_machine', vmFields, refs),
      null
    )
    expect(est.confidence).toBe('list_price')
    // 730 h × $0.0456 (the Linux line, not Windows or Spot) + E6 from the Hub's table ($4.80).
    expect(est.monthlyCents).toBe(Math.round(730 * 4.56) + 480)
    const unknown = await typeOf('azure.virtual_machine').estimate!(
      ctx,
      desired('azure.virtual_machine', { ...vmFields, size: 'Standard_X99' }, refs),
      null
    )
    expect(unknown.confidence).toBe('unknown')
  })
})

describe('azure infra: observing every type', () => {
  it('reads each recorded part as its own type (and plans no change against the same values)', async () => {
    const cases: Array<[string, string, string, RegExp]> = [
      ['azure.virtual_network', VNET, 'infra-vnet', /virtualNetworks\/nvr-west-vnet$/],
      ['azure.subnet', SUBNET, 'infra-subnet', /subnets\/nvr-west-box$/],
      ['azure.network_security_group', NSG, 'infra-nsg', /networkSecurityGroups\/nvr-west-nsg$/],
      ['azure.public_ip', PIP, 'infra-pip', /publicIPAddresses\/nvr-west-ip$/],
      ['azure.network_interface', NIC, 'infra-nic', /networkInterfaces\/nvr-west-nic$/],
      ['azure.virtual_machine', VM, 'infra-vm', /virtualMachines\/nvr-west$/],
      ['azure.postgres_server', PG, 'infra-postgres', /flexibleServers\/nvr-west-db-1a2b3c$/],
      ['azure.dns_zone', ZONE, 'infra-dns-zone', /dnsZones\/apps\.example\.org$/],
      [
        'azure.dns_record',
        `${ZONE}/A/shop`,
        'infra-dns-record',
        /dnsZones\/apps\.example\.org\/A\/shop$/
      ]
    ]
    // A PostgreSQL server's firewall and TLS setting are read with it (child calls).
    const pgExtras: Route[] = [
      { method: 'GET', path: /firewallRules$/, body: fx('infra-pg-firewall') },
      { method: 'GET', path: /require_secure_transport$/, body: { properties: { value: 'on' } } }
    ]
    for (const [type, id, fixture, path] of cases) {
      const { ctx } = harness([{ method: 'GET', path, body: fx(fixture) }, ...pgExtras])
      const seen = await azureAdapter.observe(ctx, type, id)
      expect(seen?.type).toBe(type)
      expect(seen?.externalId).toBe(id)
      // A delete of it plans as a delete of that part.
      const [del] = azureAdapter.plan(ctx, null, seen)
      expect(del.kind).toBe('delete')
      const [same] = azureAdapter.plan(ctx, desired(type, { ...seen?.fields }, {}, {}, id), seen)
      expect(same.kind).toBe('noop')
    }
  })
})

describe('azure infra: network', () => {
  it('reads a network security group’s allow rules as ingress (Internet and * = everyone) and plans no change for the same rules in another order', async () => {
    const { ctx } = harness([
      { method: 'GET', path: /networkSecurityGroups\/nvr-west-nsg$/, body: fx('infra-nsg') }
    ])
    const seen = await azureAdapter.observe(ctx, 'azure.network_security_group', NSG)
    expect(seen?.fields.ingress).toEqual([
      { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.7/32' },
      { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' },
      { protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' }
    ])
    const want = desired(
      'azure.network_security_group',
      {
        name: 'nvr-west-nsg',
        location: 'westeurope',
        ingress: [
          { protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' },
          { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.7/32' },
          { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' }
        ]
      },
      { resource_group: RG },
      {},
      NSG
    )
    const [planned] = azureAdapter.plan(ctx, want, seen)
    expect(planned.kind).toBe('noop')
    const moved = {
      ...want,
      fields: {
        ...want.fields,
        ingress: [{ protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '203.0.113.9/32' }]
      }
    }
    const [upd] = azureAdapter.plan(ctx, moved, seen)
    expect(upd.kind).toBe('update')
    expect(upd.changes.map((c) => c.field)).toEqual(['ingress'])
  })

  it('judges exposure on the rules sent: a world rule is public_exposure, the Hub’s address is not', () => {
    const spec = typeOf('azure.network_security_group')
    const world = desired('azure.network_security_group', {
      ingress: [{ protocol: 'tcp', from_port: 443, to_port: 443, cidr: '0.0.0.0/0' }]
    })
    const hubOnly = desired('azure.network_security_group', {
      ingress: [{ protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.7/32' }]
    })
    expect(spec.risk(op({ type: spec.key }), world)).toContain('public_exposure')
    expect(spec.risk(op({ type: spec.key }), hubOnly)).toEqual([])
  })

  it('puts the rules in order with fixed priorities, and a subnet under its network', async () => {
    let nsgMade = false
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /networkSecurityGroups\/nvr-west-nsg$/,
        body: () => (nsgMade ? fx('infra-nsg') : undefined),
        statuses: [404, 200]
      },
      {
        method: 'PUT',
        path: /networkSecurityGroups\/nvr-west-nsg$/,
        body: () => {
          nsgMade = true
          return fx('infra-nsg')
        }
      },
      {
        method: 'GET',
        path: /subnets\/nvr-west-box$/,
        statuses: [404, 200],
        body: fx('infra-subnet')
      },
      { method: 'GET', path: /virtualNetworks\/nvr-west-vnet$/, body: fx('infra-vnet') },
      { method: 'PUT', path: /subnets\/nvr-west-box$/, body: fx('infra-subnet') }
    ])
    await azureAdapter.apply(
      ctx,
      op({ type: 'azure.network_security_group' }),
      desired(
        'azure.network_security_group',
        {
          name: 'nvr-west-nsg',
          location: 'westeurope',
          ingress: [
            { protocol: 'tcp', from_port: 7480, to_port: 7480, cidr: '198.51.100.7/32' },
            { protocol: 'tcp', from_port: 80, to_port: 80, cidr: '0.0.0.0/0' }
          ]
        },
        { resource_group: RG }
      )
    )
    const rules = writes(calls)[0].body.properties.securityRules
    expect(
      rules.map((r: any) => [
        r.name,
        r.properties.priority,
        r.properties.destinationPortRange,
        r.properties.sourceAddressPrefix
      ])
    ).toEqual([
      ['hub-1', 200, '7480', '198.51.100.7/32'],
      ['hub-2', 210, '80', '0.0.0.0/0']
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.subnet' }),
      desired(
        'azure.subnet',
        { name: 'nvr-west-box', cidr: '10.40.0.0/24' },
        { virtual_network: VNET }
      )
    )
    expect(out.externalId).toBe(SUBNET)
    expect(writes(calls)[1].body).toEqual({ properties: { addressPrefix: '10.40.0.0/24' } })
  })

  it('a network interface names its subnet, public IP and security group', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /networkInterfaces\/nvr-west-nic$/,
        statuses: [404, 200],
        body: fx('infra-nic')
      },
      { method: 'PUT', path: /networkInterfaces\/nvr-west-nic$/, body: fx('infra-nic') }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.network_interface' }),
      desired(
        'azure.network_interface',
        { name: 'nvr-west-nic', location: 'westeurope' },
        {
          resource_group: RG,
          subnet: SUBNET,
          public_ip: PIP,
          network_security_group: NSG
        }
      )
    )
    expect(out.observed?.fields.private_ip).toBe('10.40.0.4')
    const p = writes(calls)[0].body.properties
    expect(p.networkSecurityGroup.id).toBe(NSG)
    expect(p.ipConfigurations[0].properties.subnet.id).toBe(SUBNET)
    expect(p.ipConfigurations[0].properties.publicIPAddress.id).toBe(PIP)
  })

  it('a public IP is a Standard static IPv4 address, read back as ip_address', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /publicIPAddresses\/nvr-west-ip$/,
        statuses: [404, 200],
        body: fx('infra-pip')
      },
      { method: 'PUT', path: /publicIPAddresses\/nvr-west-ip$/, body: fx('infra-pip') }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.public_ip' }),
      desired(
        'azure.public_ip',
        { name: 'nvr-west-ip', location: 'westeurope' },
        { resource_group: RG }
      )
    )
    expect(out.observed?.fields.ip_address).toBe('203.0.113.44')
    expect(writes(calls)[0].body).toMatchObject({
      sku: { name: 'Standard' },
      properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' }
    })
  })

  it('finds this row’s parts by tag (findOwn)', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: new RegExp(`^/subscriptions/${SUB}/resources$`),
        body: fx('infra-resources-by-tag')
      },
      { method: 'GET', path: /virtualMachines\/nvr-west$/, body: fx('infra-vm') }
    ])
    const found = await azureAdapter.findOwn!(ctx, 'azure.virtual_machine', 41)
    expect(found.map((f) => f.externalId)).toEqual([VM])
    expect(found[0].tags['nivaro-hub:resource']).toBe('41')
    expect(arm(calls)[0].query.get('$filter')).toBe(
      "tagName eq 'nivaro-hub-resource' and tagValue eq '41'"
    )
  })
})

describe('azure infra: PostgreSQL flexible server', () => {
  const pgFields = {
    name: 'nvr-west-db-1a2b3c',
    location: 'westeurope',
    version: '16',
    sku_name: 'Standard_B1ms',
    tier: 'Burstable',
    storage_gb: 32,
    admin_login: 'nivaro',
    admin_password: { fingerprint: 'f', changed: true, plain: 'test-secret-Pg-password-1aA' },
    firewall_rules: [
      { name: 'box', start_ip: '203.0.113.44', end_ip: '203.0.113.44' },
      { name: 'hub-1', start_ip: '198.51.100.7', end_ip: '198.51.100.7' }
    ]
  }

  it('creates the server with public access, then makes its firewall the listed rules exactly', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /flexibleServers\/nvr-west-db-1a2b3c$/,
        statuses: [404, 200],
        body: fx('infra-postgres')
      },
      { method: 'PUT', path: /flexibleServers\/nvr-west-db-1a2b3c$/, body: fx('infra-postgres') },
      { method: 'GET', path: /firewallRules$/, body: fx('infra-pg-firewall') },
      { method: 'PUT', path: /firewallRules\/[\w-]+$/, body: {} },
      { method: 'DELETE', path: /firewallRules\/[\w-]+$/, status: 200, body: {} },
      // TLS off at first: the create turns it on.
      {
        method: 'GET',
        path: /require_secure_transport$/,
        body: (n: number) => ({ properties: { value: n === 0 ? 'off' : 'on' } })
      },
      { method: 'PUT', path: /require_secure_transport$/, body: {} }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.postgres_server' }),
      desired('azure.postgres_server', pgFields, { resource_group: RG })
    )
    expect(out.observed?.fields.fqdn).toBe('nvr-west-db-1a2b3c.postgres.database.azure.com')
    const w = writes(calls)
    expect(w[0].body).toMatchObject({
      sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: {
        version: '16',
        administratorLogin: 'nivaro',
        storage: { storageSizeGB: 32 },
        network: { publicNetworkAccess: 'Enabled' }
      }
    })
    // TLS required; `box` already matches; `hub-1` is put; `old-office` is not listed, so it goes.
    expect(w.slice(1).map((c) => [c.method, c.path.split('/').pop()])).toEqual([
      ['PUT', 'require_secure_transport'],
      ['PUT', 'hub-1'],
      ['DELETE', 'old-office']
    ])
    expect(w[1].body).toEqual({ properties: { value: 'on', source: 'user-override' } })
    expect(out.observed?.fields.firewall_rules).toEqual([
      { name: 'box', start_ip: '203.0.113.44', end_ip: '203.0.113.44' },
      { name: 'old-office', start_ip: '192.0.2.1', end_ip: '192.0.2.1' }
    ])
    expect(w[2].body).toEqual({
      properties: { startIpAddress: '198.51.100.7', endIpAddress: '198.51.100.7' }
    })
  })

  it('a changed firewall plans an update from what Azure holds; applying it makes the rules equal', async () => {
    // What Azure holds: the box and the Hub's OLD address.
    let held = [
      { name: 'box', properties: { startIpAddress: '203.0.113.44', endIpAddress: '203.0.113.44' } },
      {
        name: 'hub-1',
        properties: { startIpAddress: '198.51.100.7', endIpAddress: '198.51.100.7' }
      }
    ]
    const { ctx, calls } = harness([
      { method: 'GET', path: /flexibleServers\/nvr-west-db-1a2b3c$/, body: fx('infra-postgres') },
      { method: 'GET', path: /firewallRules$/, body: () => ({ value: held }) },
      { method: 'GET', path: /require_secure_transport$/, body: { properties: { value: 'on' } } },
      {
        method: 'PUT',
        path: /firewallRules\/[\w-]+$/,
        body: (_n: number, c: Call) => {
          const name = c.path.split('/').pop() as string
          held = [...held.filter((r) => r.name !== name), { name, properties: c.body.properties }]
          return {}
        }
      },
      {
        method: 'DELETE',
        path: /firewallRules\/[\w-]+$/,
        body: (_n: number, c: Call) => {
          held = held.filter((r) => r.name !== c.path.split('/').pop())
          return {}
        }
      }
    ])
    const seen = await azureAdapter.observe(ctx, 'azure.postgres_server', PG)
    expect(seen?.fields.firewall_rules).toEqual([
      { name: 'box', start_ip: '203.0.113.44', end_ip: '203.0.113.44' },
      { name: 'hub-1', start_ip: '198.51.100.7', end_ip: '198.51.100.7' }
    ])
    // The Hub's address moved (what the address update asks: the box rule kept, hub-<n> new).
    const moved = desired(
      'azure.postgres_server',
      {
        ...pgFields,
        firewall_rules: [
          { name: 'box', start_ip: '203.0.113.44', end_ip: '203.0.113.44' },
          { name: 'hub-1', start_ip: '192.0.2.10', end_ip: '192.0.2.10' }
        ]
      },
      { resource_group: RG },
      {},
      PG
    )
    const [planned] = azureAdapter.plan(ctx, moved, seen)
    expect(planned.kind).toBe('update')
    expect(planned.changes.map((c) => c.field)).toEqual(['firewall_rules'])
    const out = await azureAdapter.apply(ctx, planned, moved)
    // Only the rule that moved is written; the server body (login, password) is never re-sent.
    expect(writes(calls).map((c) => [c.method, c.path.split('/').pop()])).toEqual([
      ['PUT', 'hub-1']
    ])
    const [again] = azureAdapter.plan(ctx, moved, out.observed)
    expect(again.kind).toBe('noop')
    // TLS turned off at Azure plans an update too (the Hub keeps it on).
    const off = { ...seen!, fields: { ...seen!.fields, require_secure_transport: 'off' } }
    const [tls] = azureAdapter.plan(ctx, moved, off)
    expect(tls.changes.map((c) => c.field)).toContain('require_secure_transport')
  })

  it('a retry while the server is still being made waits for it, never sends the create again', async () => {
    const own = {
      ...fx('infra-postgres'),
      tags: { 'nivaro-hub-resource': '41', 'nivaro-hub-hub': hubIdentity() }
    }
    const states = ['Creating', 'Creating', 'Ready']
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /flexibleServers\/nvr-west-db-1a2b3c$/,
        body: () => ({
          ...own,
          properties: { ...own.properties, state: states.shift() ?? 'Ready' }
        })
      },
      { method: 'GET', path: /firewallRules$/, body: { value: [] } },
      { method: 'GET', path: /require_secure_transport$/, body: { properties: { value: 'on' } } },
      { method: 'PUT', path: /firewallRules\/[\w-]+$/, body: {} }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.postgres_server' }),
      desired('azure.postgres_server', pgFields, { resource_group: RG })
    )
    expect(out.ok).toBe(true)
    const w = writes(calls)
    expect(w.some((c) => c.path.endsWith('nvr-west-db-1a2b3c'))).toBe(false)
    // …and the firewall is still written once it is ready.
    expect(w.map((c) => c.path.split('/').pop())).toEqual(['box', 'hub-1'])
  })

  it('never lets the admin password reach an error, and changes only the firewall in place', async () => {
    const { ctx } = harness([
      { method: 'GET', path: /flexibleServers\/nvr-west-db-1a2b3c$/, status: 404 },
      {
        method: 'PUT',
        path: /flexibleServers\/nvr-west-db-1a2b3c$/,
        status: 400,
        body: {
          error: {
            code: 'InvalidPassword',
            message: 'Password test-secret-Pg-password-1aA is weak'
          }
        }
      }
    ])
    const err = await azureAdapter
      .apply(
        ctx,
        op({ type: 'azure.postgres_server' }),
        desired('azure.postgres_server', pgFields, { resource_group: RG })
      )
      .catch((e) => e)
    expect(String(err.message)).not.toContain('test-secret-Pg-password-1aA')

    const h = harness([{ method: 'GET', path: /flexibleServers/, body: fx('infra-postgres') }])
    await expect(
      azureAdapter.apply(
        h.ctx,
        op({
          kind: 'update',
          type: 'azure.postgres_server',
          externalId: PG,
          changes: [{ field: 'storage_gb', from: 32, to: 64 }]
        }),
        desired('azure.postgres_server', pgFields, { resource_group: RG }, {}, PG)
      )
    ).rejects.toMatchObject({ code: 'NOT_UPDATABLE' })
  })

  it('a firewall rule that covers the internet is public_exposure; a delete is data loss', () => {
    const spec = typeOf('azure.postgres_server')
    const open = desired('azure.postgres_server', {
      ...pgFields,
      firewall_rules: [{ name: 'all', start_ip: '0.0.0.0', end_ip: '255.255.255.255' }]
    })
    expect(spec.risk(op({ type: spec.key }), open)).toContain('public_exposure')
    expect(spec.risk(op({ type: spec.key }), desired('azure.postgres_server', pgFields))).toEqual(
      []
    )
    expect(spec.risk(op({ kind: 'delete', type: spec.key }), null)).toEqual([
      'destructive',
      'data_loss'
    ])
  })
})

describe('azure infra: DNS', () => {
  it('a record is written under its zone with a relative name, the Hub tags in its metadata', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /dnsZones\/apps\.example\.org\/A\/shop$/,
        statuses: [404, 200],
        body: fx('infra-dns-record')
      },
      {
        method: 'PUT',
        path: /dnsZones\/apps\.example\.org\/A\/shop$/,
        body: fx('infra-dns-record')
      }
    ])
    const out = await azureAdapter.apply(
      ctx,
      op({ type: 'azure.dns_record' }),
      desired(
        'azure.dns_record',
        { name: 'shop.apps.example.org', record_type: 'A', ttl: 300, values: ['203.0.113.44'] },
        { zone: ZONE },
        { 'nivaro-hub:resource': '52', 'nivaro-hub:app': '7' }
      )
    )
    expect(out.externalId).toBe(`${ZONE}/A/shop`)
    expect(out.observed?.fields).toMatchObject({
      name: 'shop.apps.example.org',
      values: ['203.0.113.44']
    })
    const body = writes(calls)[0].body
    expect(body.properties.ARecords).toEqual([{ ipv4Address: '203.0.113.44' }])
    expect(body.properties.metadata).toMatchObject({
      'nivaro-hub-resource': '52',
      'nivaro-hub-app': '7',
      'nivaro-hub-hub': hubIdentity()
    })
  })

  it('the zone apex is @, a CNAME takes one name, and a name outside the zone is refused', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /dnsZones\/apps\.example\.org\/A\/@$/,
        statuses: [404, 200],
        body: fx('infra-dns-record')
      },
      {
        method: 'GET',
        path: /dnsZones\/apps\.example\.org\/CNAME\/www$/,
        statuses: [404, 200],
        body: fx('infra-dns-record')
      },
      {
        method: 'PUT',
        path: /dnsZones\/apps\.example\.org\/(A\/@|CNAME\/www)$/,
        body: fx('infra-dns-record')
      }
    ])
    await azureAdapter.apply(
      ctx,
      op({ type: 'azure.dns_record' }),
      desired(
        'azure.dns_record',
        { name: 'apps.example.org', record_type: 'A', values: ['203.0.113.44'] },
        { zone: ZONE }
      )
    )
    expect(writes(calls)[0].path.endsWith('/A/@')).toBe(true)
    await azureAdapter.apply(
      ctx,
      op({ type: 'azure.dns_record' }),
      desired(
        'azure.dns_record',
        { name: 'www.apps.example.org', record_type: 'CNAME', values: ['edge.example.net.'] },
        { zone: ZONE }
      )
    )
    expect(writes(calls)[1].body.properties.CNAMERecord).toEqual({ cname: 'edge.example.net' })
    await expect(
      azureAdapter.apply(
        ctx,
        op({ type: 'azure.dns_record' }),
        desired(
          'azure.dns_record',
          { name: 'shop.other.org', record_type: 'A', values: ['203.0.113.44'] },
          { zone: ZONE }
        )
      )
    ).rejects.toMatchObject({ code: 'INVALID_FIELDS' })
  })

  it('reads a zone’s name servers and type', async () => {
    const { ctx } = harness([
      { method: 'GET', path: /dnsZones\/apps\.example\.org$/, body: fx('infra-dns-zone') }
    ])
    const seen = await azureAdapter.observe(ctx, 'azure.dns_zone', ZONE)
    expect(seen?.fields).toMatchObject({ name: 'apps.example.org', private: false })
    expect(seen?.fields.name_servers).toHaveLength(2)
  })
})

describe('azure location reads', () => {
  it('the newest Ubuntu 24.04 LTS image of the region (numeric order), arm64 on its own sku', async () => {
    const { ctx, calls } = harness([
      {
        method: 'GET',
        path: /\/skus\/server(-arm64)?\/versions$/,
        body: fx('infra-image-versions')
      }
    ])
    expect(await reads.latestUbuntuImage(ctx, SUB, 'westeurope', 'x64')).toBe(
      'Canonical:ubuntu-24_04-lts:server:24.04.202411050'
    )
    expect(await reads.latestUbuntuImage(ctx, SUB, 'westeurope', 'arm64')).toBe(
      'Canonical:ubuntu-24_04-lts:server-arm64:24.04.202411050'
    )
    expect(arm(calls)[0].path).toContain('/locations/westeurope/publishers/Canonical/')
    await expect(reads.latestUbuntuImage(ctx, OTHER, 'westeurope', 'x64')).rejects.toMatchObject({
      code: 'AZURE_OUT_OF_ACCOUNT'
    })
    const empty = harness([{ method: 'GET', path: /versions$/, body: [] }])
    await expect(
      reads.latestUbuntuImage(empty.ctx, SUB, 'westeurope', 'x64')
    ).rejects.toMatchObject({
      code: 'IMAGE_NOT_FOUND'
    })
  })

  it('reads the fingerprint from the boot diagnostics log through the SAS URL, with no Azure token sent to storage', async () => {
    const { ctx, calls } = harness([
      { method: 'POST', path: /retrieveBootDiagnosticsData$/, body: fx('infra-boot-diagnostics') },
      {
        method: 'GET',
        host: 'md-test01.blob.core.windows.net',
        path: /serial\.log$/,
        text: fx('infra-serial-log').text
      }
    ])
    expect(await reads.vmFingerprint(ctx, VM)).toBe(`sha256:${'cd'.repeat(32)}`)
    const blob = calls.find((c) => c.host.endsWith('.blob.core.windows.net'))!
    expect(blob.headers.authorization).toBeUndefined()
    const tail = await reads.vmConsoleTail(ctx, VM, 2)
    expect(tail.split('\n')).toHaveLength(2)
  })

  it('a boot script that stopped (its failure marker, no fingerprint) answers BOOT_SCRIPT_FAILED', async () => {
    const { ctx } = harness([
      { method: 'POST', path: /retrieveBootDiagnosticsData$/, body: fx('infra-boot-diagnostics') },
      {
        method: 'GET',
        host: 'md-test01.blob.core.windows.net',
        path: /serial\.log$/,
        text: 'cloud-init[812]: E: Could not get lock /var/lib/dpkg/lock-frontend\nNIVARO_BOOT_FAILED=line 6\n'
      }
    ])
    await expect(reads.vmFingerprint(ctx, VM)).rejects.toMatchObject({
      code: 'BOOT_SCRIPT_FAILED',
      retryable: false,
      message: expect.stringContaining('line 6')
    })
  })

  it('two different fingerprints trust none (PIN_AMBIGUOUS); no log yet is null', async () => {
    const two = harness([
      { method: 'POST', path: /retrieveBootDiagnosticsData$/, body: fx('infra-boot-diagnostics') },
      {
        method: 'GET',
        host: 'md-test01.blob.core.windows.net',
        path: /serial\.log$/,
        text: fx('infra-serial-log').two
      }
    ])
    await expect(reads.vmFingerprint(two.ctx, VM)).rejects.toMatchObject({ code: 'PIN_AMBIGUOUS' })
    const none = harness([
      { method: 'POST', path: /retrieveBootDiagnosticsData$/, status: 409, body: {} }
    ])
    expect(await reads.vmFingerprint(none.ctx, VM)).toBeNull()
    // A log URL off Azure storage is never fetched.
    const odd = harness([
      {
        method: 'POST',
        path: /retrieveBootDiagnosticsData$/,
        body: { serialConsoleLogBlobUri: 'https://evil.example.com/x' }
      }
    ])
    expect(await reads.vmFingerprint(odd.ctx, VM)).toBeNull()
    expect(odd.calls.some((c) => c.host === 'evil.example.com')).toBe(false)
    // Only a VM id is read.
    await expect(reads.vmFingerprint(odd.ctx, NIC)).rejects.toMatchObject({ code: 'BAD_ID' })
  })
})
