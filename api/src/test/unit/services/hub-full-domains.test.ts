import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  extraNamesOf,
  locationNameVerdict,
  MAX_EXTRA_HOSTNAMES,
  zonesNeeded
} from '../../../services/hub/create/extra-names.js'
import type { LocationRules } from '../../../services/hub/create/location-rules.js'
import { buildCreationPlan } from '../../../services/hub/create/plan.js'
import type {
  CreateAppInput,
  CreationFacts,
  DockerCreationFacts
} from '../../../services/hub/create/types.js'
import type { HubDbServerRow, SealedAdminSecret } from '../../../services/hub/db/servers.js'
import type { AgentHealth } from '../../../services/hub/docker/agent-types.js'
import {
  environmentNames,
  hostnameRefusals,
  redirectHostnames,
  renderStackSpec
} from '../../../services/hub/docker/render-spec.js'
import type { DockerDriverRow } from '../../../services/hub/drivers.js'

// Full domains (2026-11-29): an environment on an AWS deploy location may use the bare domain or
// a name in another managed public zone of the location's connection, and carry up to four extra
// names that redirect to the main name (agent 0.2.7). Behind the load balancer every other domain
// gets its own certificate on the listener (a shared part, planned once).

const OWNER = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const DIGEST = `sha256:${'a'.repeat(64)}`

const ZONES = [
  { resourceId: 31, name: 'example.com' },
  { resourceId: 32, name: 'nivaro.dev' }
]

const le: LocationRules = {
  buildStatus: 'ready',
  tlsMode: 'letsencrypt',
  domain: 'apps.example.com',
  zones: ZONES,
  zoneResourceId: 31
}
const lb: LocationRules = {
  ...le,
  tlsMode: 'load_balancer',
  certDomains: ['apps.example.com'],
  loadBalancer: { dnsName: 'loc-lb-1.us-east-1.elb.amazonaws.com', zoneId: 'Z35SXDOTRQ7X7K' }
}

describe('extraNamesOf', () => {
  it('normalises, drops blanks, keeps each once', () => {
    expect(extraNamesOf([' WWW.Nivaro.dev. ', '', 'www.nivaro.dev', 'old.nivaro.dev'])).toEqual({
      ok: true,
      names: ['www.nivaro.dev', 'old.nivaro.dev']
    })
    expect(extraNamesOf(undefined)).toEqual({ ok: true, names: [] })
  })

  it('refuses a non-name, the main name and more than four', () => {
    expect(extraNamesOf(['not a name']).ok).toBe(false)
    expect(extraNamesOf(['localhost']).ok).toBe(false)
    expect(extraNamesOf('www.nivaro.dev').ok).toBe(false)
    expect(extraNamesOf(['nivaro.dev'], 'nivaro.dev').ok).toBe(false)
    const five = Array.from({ length: MAX_EXTRA_HOSTNAMES + 1 }, (_, i) => `n${i}.nivaro.dev`)
    expect(extraNamesOf(five).ok).toBe(false)
  })
})

describe('locationNameVerdict', () => {
  it('allows the bare domain, names under it and names in a managed zone (apex included)', () => {
    expect(locationNameVerdict('apps.example.com', le)).toMatchObject({
      ok: true,
      certDomain: 'apps.example.com'
    })
    expect(locationNameVerdict('a.b.apps.example.com', le)).toMatchObject({ ok: true })
    expect(locationNameVerdict('nivaro.dev', le)).toMatchObject({
      ok: true,
      zone: { resourceId: 32, name: 'nivaro.dev' },
      certDomain: 'nivaro.dev'
    })
    expect(locationNameVerdict('example.com', le)).toMatchObject({
      ok: true,
      zone: { resourceId: 31 }
    })
  })

  it('refuses any other name, naming the zones that would work', () => {
    const v = locationNameVerdict('shop.other.org', le)
    expect(v).toMatchObject({ ok: false, code: 'HOSTNAME_NOT_ALLOWED' })
    if (!v.ok) expect(v.message).toContain('apps.example.com, example.com, nivaro.dev')
    expect(locationNameVerdict('nivaro.dev.evil.org', le).ok).toBe(false)
  })

  it('behind a load balancer: one label per certificate domain', () => {
    expect(locationNameVerdict('www.nivaro.dev', lb).ok).toBe(true)
    expect(locationNameVerdict('a.b.nivaro.dev', lb)).toMatchObject({
      ok: false,
      code: 'NAME_OUTSIDE_LOCATION_CERT'
    })
    expect(locationNameVerdict('a.b.apps.example.com', lb)).toMatchObject({
      ok: false,
      code: 'NAME_OUTSIDE_LOCATION_CERT'
    })
    expect(locationNameVerdict('apps.example.com', lb).ok).toBe(true)
  })
})

describe('zonesNeeded', () => {
  it('only names outside the agent host suffixes, by their longest zone', () => {
    const allowed = ['apps.example.com', 'example.com', 'nivaro.dev']
    expect(
      zonesNeeded(
        ['x.apps.example.com', 'apps.example.com', 'www.nivaro.dev', 'nivaro.dev'],
        ['.apps.example.com'],
        allowed
      )
    ).toEqual(['apps.example.com', 'nivaro.dev'])
  })
})

describe('render-spec names', () => {
  const env = {
    base_url: 'https://nivaro.dev',
    hostnames: ['nivaro.dev'],
    extra_hostnames: ['www.nivaro.dev', 'NIVARO.dev']
  }

  it('extra names are claimed, and redirected only when they are not served', () => {
    expect(environmentNames(env)).toEqual(['nivaro.dev', 'www.nivaro.dev'])
    expect(redirectHostnames(env)).toEqual(['www.nivaro.dev'])
  })

  it('a zone lets a name past the wildcard and the agent suffixes', () => {
    const driver = {
      agent_url: 'https://a',
      dns_mode: 'route53',
      wildcard_domain: 'apps.example.com',
      edge_target: '203.0.113.9'
    } as DockerDriverRow['config']
    const without = hostnameRefusals(['nivaro.dev'], driver, {
      hostSuffixes: ['.apps.example.com']
    })
    expect(without.map((p) => p.code)).toEqual([
      'HOSTNAME_NOT_UNDER_WILDCARD',
      'HOSTNAME_NOT_ALLOWED'
    ])
    expect(
      hostnameRefusals(['nivaro.dev', 'apps.example.com'], driver, {
        hostSuffixes: ['.apps.example.com'],
        zones: ['apps.example.com', 'nivaro.dev']
      })
    ).toEqual([])
  })
})

// ── the planner ──

const autoServer: HubDbServerRow = {
  id: 2,
  name: 'pg-auto',
  engine: 'pg',
  host: 'pg1.example.com',
  port: 5432,
  provision_mode: 'automatic',
  ssl_mode: 'require',
  trust_server_cert: false,
  collation: null,
  user_host: null,
  notes: null,
  admin_secret: 'enc:v1:sealed' as SealedAdminSecret
}

const driver: DockerDriverRow = {
  id: 9,
  kind: 'docker',
  name: 'aws-east',
  config: {
    agent_url: 'https://agent.example.com',
    dns_mode: 'route53',
    wildcard_domain: 'apps.example.com',
    edge_target: '203.0.113.9'
  },
  secret: 'enc:v1:agent-token'
}

const health = (over: Partial<AgentHealth> = {}): AgentHealth => ({
  api: 1,
  agent_version: '0.2.7',
  engine_api: '1.45',
  swarm: { manager: true, node_id: 'n1', nodes: 1 },
  images: ['nodeworks/nivaro'],
  host_suffixes: ['.apps.example.com'],
  edge: 'traefik',
  publish_ports: null,
  extensions_shared: false,
  redis_bundled: true,
  env_prefixes: [],
  redirects: true,
  hub_zones: [],
  ...over
})

const dockerFacts = (
  location: LocationRules | null,
  h: AgentHealth = health()
): DockerCreationFacts => ({
  driver,
  health: h,
  agentState: 'ok',
  imageRepo: 'nodeworks/nivaro',
  stacks: { 'demo--production': 'none' },
  placementStacks: [],
  settings: {
    ok: true,
    row: {
      fields: { size: 'small', redis: 'bundled', publish_port: null, settings: {}, secrets: null },
      extension_pins: {}
    }
  },
  secretKeys: [],
  location
})

const facts = (docker: DockerCreationFacts, taken: string[] = []): CreationFacts => ({
  keyTaken: false,
  unknownOwners: [],
  target: null,
  servers: { 2: autoServer },
  existing: {},
  recordedNames: [],
  takenHostnames: taken,
  takenStackNames: [],
  serverHas: { '2:nivaro_demo_production': false },
  projectExists: false,
  digest: DIGEST,
  slimDigest: null,
  encryptionKey: true,
  hubUrl: 'https://hub.example.com',
  kind: 'docker',
  docker,
  dnsZone: { ok: true }
})

const input = (hostname: string, extra?: string[]): CreateAppInput =>
  ({
    key: 'demo',
    name: 'Demo',
    owners: [OWNER],
    first_admin: { email: 'ada@example.com' },
    target: { kind: 'docker', driver_id: 9, stack: { size: 'small', redis: 'bundled' } },
    version: '0.3.215',
    signin: {
      issuer: 'https://login.microsoftonline.com/tenant/v2.0',
      client_id: 'client-123',
      client_secret: 'oidc-Secr3t-value'
    },
    environments: [
      {
        key: 'production',
        database: { server_id: 2 },
        hostname,
        ...(extra ? { extra_hostnames: extra } : {})
      }
    ]
  }) as unknown as CreateAppInput

const codes = (p: ReturnType<typeof buildCreationPlan>) => p.blockers.map((b) => b.code)

describe('Create app with full domains', () => {
  it('the bare domain of another zone plus a www redirect plans clean (letsencrypt)', () => {
    const p = buildCreationPlan(input('nivaro.dev', ['www.nivaro.dev']), facts(dockerFacts(le)))
    expect(p.blockers).toEqual([])
    expect(p.environments[0]).toMatchObject({
      hostname: 'nivaro.dev',
      base_url: 'https://nivaro.dev',
      extra_hostnames: ['www.nivaro.dev'],
      dns_record: true
    })
    expect(p.lines.join('\n')).toContain('www.nivaro.dev answer 301 to https://nivaro.dev')
    expect(p.lines.join('\n')).toContain("an A record to the location's elastic IP")
    expect(p.location_certs).toBeUndefined()
  })

  it('the bare location domain is allowed too', () => {
    const p = buildCreationPlan(input('apps.example.com'), facts(dockerFacts(le)))
    expect(p.blockers).toEqual([])
  })

  it('a name in no managed zone is HOSTNAME_NOT_ALLOWED, extras included', () => {
    expect(codes(buildCreationPlan(input('shop.other.org'), facts(dockerFacts(le))))).toContain(
      'HOSTNAME_NOT_ALLOWED'
    )
    expect(
      codes(buildCreationPlan(input('nivaro.dev', ['www.other.org']), facts(dockerFacts(le))))
    ).toContain('HOSTNAME_NOT_ALLOWED')
  })

  it('an extra name another environment uses is HOSTNAME_TAKEN', () => {
    const p = buildCreationPlan(
      input('nivaro.dev', ['www.nivaro.dev']),
      facts(dockerFacts(le), ['www.nivaro.dev'])
    )
    expect(codes(p)).toContain('HOSTNAME_TAKEN')
  })

  it('agent 0.2.6: extras and names outside its domain are AGENT_TOO_OLD', () => {
    const old = health({ agent_version: '0.2.6', redirects: undefined, hub_zones: undefined })
    expect(
      codes(
        buildCreationPlan(
          input('x.apps.example.com', ['y.apps.example.com']),
          facts(dockerFacts(le, old))
        )
      )
    ).toContain('AGENT_TOO_OLD')
    expect(codes(buildCreationPlan(input('nivaro.dev'), facts(dockerFacts(le, old))))).toContain(
      'AGENT_TOO_OLD'
    )
    // A single name under its own domain still works on 0.2.6.
    expect(
      codes(buildCreationPlan(input('x.apps.example.com'), facts(dockerFacts(le, old))))
    ).toEqual([])
  })

  it('load balancer mode plans one certificate per other domain, once', () => {
    const p = buildCreationPlan(
      input('nivaro.dev', ['www.nivaro.dev', 'shop.example.com']),
      facts(dockerFacts(lb))
    )
    expect(p.blockers).toEqual([])
    expect(p.location_certs).toEqual([
      { domain: 'nivaro.dev', zone_resource_id: 32 },
      { domain: 'example.com', zone_resource_id: 31 }
    ])
    const text = p.lines.join('\n')
    expect(text).toContain('certificate for nivaro.dev (*.nivaro.dev and nivaro.dev)')
    expect(text).toContain('$0.00 a month')
    expect(text).toContain("an alias A record to the location's load balancer")
  })

  it('load balancer mode: a new domain certificate is refused early for a non-administrator', () => {
    const asOwner = { ...facts(dockerFacts(lb)), actorIsAdmin: false }
    expect(codes(buildCreationPlan(input('nivaro.dev'), asOwner))).toContain('SHARED_ADMIN_ONLY')
    // Not known (an older caller): the engine judges it at run time.
    expect(codes(buildCreationPlan(input('nivaro.dev'), facts(dockerFacts(lb))))).toEqual([])
    // A name under the location's own domain needs no new certificate.
    expect(codes(buildCreationPlan(input('x.apps.example.com'), asOwner))).toEqual([])
  })

  it('a 21st DNS zone on the location is refused at plan time', () => {
    const zones = Array.from({ length: 21 }, (_, i) => ({ resourceId: 100 + i, name: `z${i}.dev` }))
    const busy: LocationRules = {
      ...le,
      zones,
      driverNames: zones.slice(0, 20).map((z, i) => ({ envId: 500 + i, names: [`www.${z.name}`] }))
    }
    expect(codes(buildCreationPlan(input('z20.dev'), facts(dockerFacts(busy))))).toContain(
      'ZONES_TOO_MANY'
    )
    expect(codes(buildCreationPlan(input('shop.z5.dev'), facts(dockerFacts(busy))))).toEqual([])
    // Names under the location's own domain need no zone of their own.
    expect(codes(buildCreationPlan(input('x.apps.example.com'), facts(dockerFacts(busy))))).toEqual(
      []
    )
    // The names in use could not be read: refused only when this creation's names need a zone.
    const unread = facts(dockerFacts({ ...le, driverNames: null }))
    expect(codes(buildCreationPlan(input('nivaro.dev'), unread))).toContain('ZONES_UNKNOWN')
    expect(codes(buildCreationPlan(input('x.apps.example.com'), unread))).toEqual([])
  })

  it('load balancer mode re-uses a certificate the location already has', () => {
    const p = buildCreationPlan(
      input('nivaro.dev'),
      facts(dockerFacts({ ...lb, certDomains: ['apps.example.com', 'nivaro.dev'] }))
    )
    expect(p.blockers).toEqual([])
    expect(p.location_certs).toBeUndefined()
  })

  it('load balancer mode: a zone apex needs the balancer address on record', () => {
    const p = buildCreationPlan(
      input('nivaro.dev'),
      facts(dockerFacts({ ...lb, loadBalancer: null }))
    )
    expect(codes(p)).toContain('DNS_ZONE_MISSING')
  })

  it('a plain Docker driver takes extras under its wildcard, not elsewhere', () => {
    const plain = buildCreationPlan(
      input('demo.apps.example.com', ['www.apps.example.com']),
      facts(dockerFacts(null))
    )
    expect(plain.blockers).toEqual([])
    expect(
      codes(
        buildCreationPlan(input('demo.apps.example.com', ['nivaro.dev']), facts(dockerFacts(null)))
      )
    ).toContain('HOSTNAME_OUTSIDE_WILDCARD')
  })

  it('a publish edge cannot redirect', () => {
    const p = buildCreationPlan(
      input('demo.apps.example.com', ['www.apps.example.com']),
      facts(
        dockerFacts(
          null,
          health({ edge: 'publish', host_suffixes: [], publish_ports: [8000, 8100] })
        )
      )
    )
    expect(codes(p)).toContain('EXTRA_NAMES_UNSUPPORTED')
  })

  it('a GitLab or shared app has no extra names', () => {
    const i = {
      ...input('demo.apps.example.com', ['www.apps.example.com']),
      target: { kind: 'gitlab', id: 1 }
    }
    const p = buildCreationPlan(i as unknown as CreateAppInput, {
      ...facts(dockerFacts(null)),
      kind: 'gitlab',
      docker: undefined
    })
    expect(codes(p)).toContain('EXTRA_NAMES_UNSUPPORTED')
  })
})

// ── the stack spec (agent 0.2.7 redirect_hostnames) ──

type RenderInput = Parameters<typeof renderStackSpec>[0]
const RENDER = JSON.parse(
  readFileSync(new URL('../../fixtures/hub-render-input.json', import.meta.url), 'utf8')
) as RenderInput
const withExtras = (extras: string[], over: Partial<RenderInput> = {}): RenderInput => ({
  ...structuredClone(RENDER),
  agentVersion: '0.2.7',
  ...over,
  env: { ...structuredClone(RENDER.env), extra_hostnames: extras }
})

describe('renderStackSpec with extra names', () => {
  it('no extra names: no redirect_hostnames (the spec and hash stay as before)', () => {
    expect('redirect_hostnames' in renderStackSpec(structuredClone(RENDER))).toBe(false)
  })

  it('sends the extra names as redirect_hostnames', () => {
    const spec = renderStackSpec(withExtras(['www.acme-staging.apps.example.com']))
    expect(spec.hostnames[0]).toBe('acme-staging.apps.example.com')
    expect(spec.redirect_hostnames).toEqual(['www.acme-staging.apps.example.com'])
  })

  it('an agent before 0.2.7 is AGENT_TOO_OLD; the publish edge cannot redirect', () => {
    expect(() =>
      renderStackSpec(withExtras(['www.acme-staging.apps.example.com'], { agentVersion: '0.2.6' }))
    ).toThrow(expect.objectContaining({ code: 'AGENT_TOO_OLD' }))
    expect(() =>
      renderStackSpec(
        withExtras(['www.acme-staging.apps.example.com'], {
          edge: 'publish',
          row: { ...structuredClone(RENDER.row), publish_port: 8080 }
        })
      )
    ).toThrow(expect.objectContaining({ code: 'EXTRA_NAMES_UNSUPPORTED' }))
  })
})
