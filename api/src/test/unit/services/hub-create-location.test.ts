import { describe, expect, it } from 'vitest'
import type { LocationRules } from '../../../services/hub/create/location-rules.js'
import { buildCreationPlan } from '../../../services/hub/create/plan.js'
import type {
  CreateAppInput,
  CreationFacts,
  DockerCreationFacts
} from '../../../services/hub/create/types.js'
import type { HubDbServerRow, SealedAdminSecret } from '../../../services/hub/db/servers.js'
import type { AgentHealth } from '../../../services/hub/docker/agent-types.js'
import type { DockerDriverRow } from '../../../services/hub/drivers.js'

// Create app on an AWS deploy location: the planner refuses a location whose build is not ready,
// a name outside the location's domain (or, behind a load balancer, not exactly one label under
// the wildcard certificate) and TLS parts the location owns. A plain Docker driver is unaffected.

const OWNER = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const DIGEST = `sha256:${'a'.repeat(64)}`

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
    edge_target: null
  },
  secret: 'enc:v1:agent-token'
}

const health = (): AgentHealth => ({
  api: 1,
  agent_version: '0.2.6',
  engine_api: '1.45',
  swarm: { manager: true, node_id: 'n1', nodes: 1 },
  images: ['nodeworks/nivaro'],
  host_suffixes: ['.apps.example.com'],
  edge: 'traefik',
  publish_ports: null,
  extensions_shared: false,
  redis_bundled: true,
  env_prefixes: []
})

const ready: LocationRules = {
  buildStatus: 'ready',
  tlsMode: 'letsencrypt',
  domain: 'apps.example.com'
}

const dockerFacts = (location: LocationRules | null | undefined): DockerCreationFacts => ({
  driver,
  health: health(),
  agentState: 'ok',
  imageRepo: 'nodeworks/nivaro',
  stacks: { 'demo--staging': 'none', 'demo--production': 'none' },
  placementStacks: [],
  settings: {
    ok: true,
    row: {
      fields: { size: 'small', redis: 'bundled', publish_port: null, settings: {}, secrets: null },
      extension_pins: {}
    }
  },
  secretKeys: [],
  ...(location === undefined ? {} : { location })
})

const facts = (docker: DockerCreationFacts): CreationFacts => ({
  keyTaken: false,
  unknownOwners: [],
  target: null,
  servers: { 2: autoServer },
  existing: {},
  recordedNames: [],
  takenHostnames: [],
  takenStackNames: [],
  serverHas: { '2:nivaro_demo_staging': false, '2:nivaro_demo_production': false },
  projectExists: false,
  digest: DIGEST,
  slimDigest: null,
  encryptionKey: true,
  hubUrl: 'https://hub.example.com',
  kind: 'docker',
  docker
})

const input = (over: Record<string, unknown> = {}, envHost?: string): CreateAppInput =>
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
      { key: 'staging', database: { server_id: 2 }, ...(envHost ? { hostname: envHost } : {}) },
      { key: 'production', database: { server_id: 2 } }
    ],
    ...over
  }) as unknown as CreateAppInput

const codes = (p: ReturnType<typeof buildCreationPlan>) => p.blockers.map((b) => b.code)

describe('Create app on an AWS deploy location', () => {
  it('a plain Docker driver is unaffected', () => {
    const p = buildCreationPlan(input(), facts(dockerFacts(null)))
    expect(codes(p)).not.toContain('LOCATION_NOT_READY')
    expect(codes(p)).not.toContain('HOSTNAME_NOT_ALLOWED')
    expect(codes(p)).not.toContain('TLS_BY_LOCATION')
    expect(codes(p)).not.toContain('NAME_OUTSIDE_LOCATION_CERT')
  })

  it('a ready location with names under its domain plans clean of location refusals', () => {
    const p = buildCreationPlan(input(), facts(dockerFacts(ready)))
    expect(codes(p).filter((c) => /LOCATION|TLS_BY|HOSTNAME_NOT/.test(c))).toEqual([])
  })

  it('refuses a location whose build is not ready', () => {
    for (const buildStatus of ['planned', 'running', 'failed', 'removing', 'removed', 'missing']) {
      const p = buildCreationPlan(input(), facts(dockerFacts({ ...ready, buildStatus })))
      expect(codes(p)).toContain('LOCATION_NOT_READY')
    }
  })

  it('refuses a name outside the location domain', () => {
    // The location's domain is the rule here, whatever the driver's own wildcard says.
    const p = buildCreationPlan(
      input({}, 'demo.apps.example.com'),
      facts(dockerFacts({ ...ready, domain: 'loc.example.net' }))
    )
    expect(codes(p)).toContain('HOSTNAME_NOT_ALLOWED')
  })

  it('behind a load balancer refuses a name that is not one label under the wildcard', () => {
    const lb: LocationRules = { ...ready, tlsMode: 'load_balancer' }
    const deep = buildCreationPlan(input({}, 'a.b.apps.example.com'), facts(dockerFacts(lb)))
    expect(codes(deep)).toContain('NAME_OUTSIDE_LOCATION_CERT')
    const one = buildCreationPlan(input({}, 'demo.apps.example.com'), facts(dockerFacts(lb)))
    expect(codes(one)).not.toContain('NAME_OUTSIDE_LOCATION_CERT')
  })

  it('refuses an acme.certificate part on an AWS location', () => {
    const e = {
      key: 'staging',
      database: { server_id: 2 },
      providers: [{ connection_id: 1, type: 'acme.certificate', fields: {} }]
    }
    const p = buildCreationPlan(
      input({ environments: [e, { key: 'production', database: { server_id: 2 } }] }),
      facts(dockerFacts(ready))
    )
    expect(codes(p)).toContain('TLS_BY_LOCATION')
  })

  it('refuses an edge_tls stack secret on an AWS location', () => {
    const p = buildCreationPlan(
      input({
        target: {
          kind: 'docker',
          driver_id: 9,
          stack: { size: 'small', redis: 'bundled', secrets: { EDGE_TLS_CERT: 'x' } }
        }
      }),
      facts({ ...dockerFacts(ready), secretKeys: ['EDGE_TLS_CERT'] })
    )
    expect(codes(p)).toContain('TLS_BY_LOCATION')
  })
})
