/**
 * 0.2.7: redirect names (a stack's extra names answer 301 to its first hostname over https) and
 * the Hub's zones (PUT /v1/self/zones on a box the Hub built: the bare domain and names in other
 * zones may be routed). A spec without `redirect_hostnames` validates, renders and hashes exactly
 * as 0.2.6 did; a hand-run agent (self-update off) has no zones route.
 */
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type AgentConfig, loadAgentConfig } from '../src/config.js'
import { makeHandlers } from '../src/handlers.js'
import { baseHandlers } from '../src/main.js'
import { LABEL_HOSTS, specHash } from '../src/names.js'
import {
  type EngineServiceSpec,
  type RenderConfig,
  type RenderContext,
  redirectRouterName,
  renderServices,
  webRouterName
} from '../src/render.js'
import { createServer, type Handlers } from '../src/server.js'
import {
  MAX_REDIRECT_HOSTNAMES,
  type SpecConfig,
  type StackSpec,
  validateStackSpec
} from '../src/spec.js'
import { HUB_ZONES_FILE, parseHubZones, readHubZones, type ZonesFs } from '../src/zones.js'
import { FakeEngine } from './fake-engine.js'

const EXAMPLE = JSON.parse(
  readFileSync(new URL('../contract/stack-spec.example.json', import.meta.url), 'utf8')
)
const DIGEST = `sha256:${'a'.repeat(64)}`
const TOKEN = 'agent-token-0123456789-abcdefghij'

const specCfg = (over: Partial<SpecConfig> = {}): SpecConfig => ({
  images: ['nodeworks/nivaro', 'registry.example.com/acme/tools-ext'],
  edge: 'traefik',
  hostSuffixes: ['.apps.example.com'],
  publishPorts: null,
  redisImage: `redis@${DIGEST}`,
  postgresImage: `postgres:16@${DIGEST}`,
  ...over
})

const base = (over: Record<string, unknown> = {}): Record<string, any> => ({
  ...JSON.parse(JSON.stringify(EXAMPLE)),
  ...over
})

const fieldsOf = (body: unknown, c: SpecConfig = specCfg()) => {
  const r = validateStackSpec(body, c)
  return r.ok ? [] : r.fields
}

describe('redirect_hostnames (0.2.7)', () => {
  it('a spec without it is unchanged (same spec, same hash)', () => {
    const r = validateStackSpec(base(), specCfg())
    expect(r).toEqual({ ok: true, spec: EXAMPLE })
    if (r.ok) expect(specHash(r.spec, 'k')).toBe(specHash(EXAMPLE, 'k'))
  })

  it('accepts names under the host suffixes and keeps them in order', () => {
    const r = validateStackSpec(
      base({ redirect_hostnames: ['www.apps.example.com', 'old.apps.example.com'] }),
      specCfg()
    )
    expect(r.ok).toBe(true)
    if (r.ok)
      expect(r.spec.redirect_hostnames).toEqual(['www.apps.example.com', 'old.apps.example.com'])
  })

  it.each([
    [[], 'redirect_hostnames', 'REQUIRED'],
    ['www.apps.example.com', 'redirect_hostnames', 'REQUIRED'],
    [['www.other.com'], 'redirect_hostnames[0]', 'HOSTNAME_NOT_ALLOWED'],
    [['Bad_Name.apps.example.com'], 'redirect_hostnames[0]', 'HOSTNAME_NOT_ALLOWED'],
    [['acme-staging.apps.example.com'], 'redirect_hostnames[0]', 'HOSTNAME_NOT_ALLOWED'],
    [['a.apps.example.com', 'a.apps.example.com'], 'redirect_hostnames[1]', 'HOSTNAME_NOT_ALLOWED']
  ])('refuses %j (%s %s)', (list, field, code) => {
    expect(fieldsOf(base({ redirect_hostnames: list }))).toContainEqual({ field, code })
  })

  it(`refuses more than ${MAX_REDIRECT_HOSTNAMES}`, () => {
    const list = Array.from(
      { length: MAX_REDIRECT_HOSTNAMES + 1 },
      (_, i) => `n${i}.apps.example.com`
    )
    expect(fieldsOf(base({ redirect_hostnames: list }))).toContainEqual({
      field: 'redirect_hostnames',
      code: 'TOO_MANY'
    })
  })

  it('needs a hostname to redirect to, an app owner and the traefik edge', () => {
    expect(
      fieldsOf(base({ hostnames: [], redirect_hostnames: ['www.apps.example.com'] }))
    ).toContainEqual({ field: 'hostnames', code: 'REQUIRED' })
    expect(
      fieldsOf(
        base({ redirect_hostnames: ['www.apps.example.com'], publish_port: 8080 }),
        specCfg({ edge: 'publish', hostSuffixes: [], publishPorts: [8000, 9000] })
      )
    ).toContainEqual({ field: 'redirect_hostnames', code: 'HOSTNAME_NOT_ALLOWED' })
  })

  it('is refused beside a stack certificate', () => {
    const f = fieldsOf(
      base({ redirect_hostnames: ['www.apps.example.com'], edge_tls: { cert: 'x', key: 'y' } }),
      specCfg({ traefikDynamicDir: '/srv/traefik/dynamic' })
    )
    expect(f).toContainEqual({ field: 'redirect_hostnames', code: 'TLS_NAME_NOT_COVERED' })
  })
})

describe('Hub zones in the spec (0.2.7)', () => {
  it('a zone allows its apex and names under it; nothing else widens', () => {
    const c = specCfg({ hubZones: ['example.com', 'nivaro.dev'] })
    expect(fieldsOf(base({ hostnames: ['example.com'] }), c)).toEqual([])
    expect(
      fieldsOf(base({ hostnames: ['nivaro.dev'], redirect_hostnames: ['www.nivaro.dev'] }), c)
    ).toEqual([])
    expect(fieldsOf(base({ hostnames: ['nivaro.dev.evil.com'] }), c)).toContainEqual({
      field: 'hostnames[0]',
      code: 'HOSTNAME_NOT_ALLOWED'
    })
    expect(fieldsOf(base({ hostnames: ['xnivaro.dev'] }), c)).toContainEqual({
      field: 'hostnames[0]',
      code: 'HOSTNAME_NOT_ALLOWED'
    })
  })

  it('without zones the bare domain of a suffix stays refused (0.2.6 rule)', () => {
    expect(fieldsOf(base({ hostnames: ['apps.example.com'] }))).toContainEqual({
      field: 'hostnames[0]',
      code: 'HOSTNAME_NOT_ALLOWED'
    })
  })
})

const renderCfg = (over: Partial<RenderConfig> = {}): RenderConfig => ({
  edge: 'traefik',
  edgeNetwork: 'edge',
  entrypoints: ['websecure'],
  certResolver: 'le',
  extensionsShared: false,
  extensionsHostRoot: '/var/lib/nivaro-hub-agent/extensions',
  volumeDriver: 'local',
  volumeOpts: null,
  redisImage: `redis@sha256:${'b'.repeat(64)}`,
  ...over
})

const spec = (over: Partial<StackSpec> = {}): StackSpec => ({
  owner: { app: 'acme' },
  environment: 'prod',
  image: `nodeworks/nivaro@${DIGEST}`,
  roles: [
    { role: 'web', replicas: 1 },
    { role: 'worker', replicas: 1 }
  ],
  env: {},
  secrets: {},
  hostnames: ['nivaro.dev'],
  redis: 'bundled',
  extensions: {},
  ...over
})

const ctx: RenderContext = {
  hash: 'h'.repeat(64),
  secretIds: {},
  extensionPaths: {},
  agentNodeId: 'node-1',
  network: 'nvh_st'
}

const web = (svcs: EngineServiceSpec[]) => {
  const s = svcs.find((x) => x.Name === 'st_web')
  if (!s) throw new Error('no web service')
  return s
}

describe('render: redirect router (0.2.7)', () => {
  it('no redirect names = no redirect labels', () => {
    const labels = web(renderServices('st', spec(), renderCfg(), ctx)).Labels
    expect(Object.keys(labels).some((k) => k.includes(redirectRouterName('st')))).toBe(false)
    expect(labels[LABEL_HOSTS]).toBe('nivaro.dev')
  })

  it('a 301 to the first hostname over https, path and query kept, with its own certificate', () => {
    const d = redirectRouterName('st')
    const labels = web(
      renderServices(
        'st',
        spec({ redirect_hostnames: ['www.nivaro.dev', 'old.nivaro.dev'] }),
        renderCfg(),
        ctx
      )
    ).Labels
    expect(labels).toMatchObject({
      [`traefik.http.routers.${d}.rule`]: 'Host(`www.nivaro.dev`) || Host(`old.nivaro.dev`)',
      [`traefik.http.routers.${d}.entrypoints`]: 'websecure',
      [`traefik.http.routers.${d}.tls`]: 'true',
      [`traefik.http.routers.${d}.tls.certresolver`]: 'le',
      [`traefik.http.routers.${d}.middlewares`]: d,
      [`traefik.http.routers.${d}.service`]: webRouterName('st'),
      [`traefik.http.middlewares.${d}.redirectregex.regex`]: '^https?://[^/]+(.*)$',
      [`traefik.http.middlewares.${d}.redirectregex.replacement`]: 'https://nivaro.dev${1}',
      [`traefik.http.middlewares.${d}.redirectregex.permanent`]: 'true'
    })
    // The main router keeps only the main name; the extras are claimed like it.
    expect(labels[`traefik.http.routers.${webRouterName('st')}.rule`]).toBe('Host(`nivaro.dev`)')
    expect(labels[LABEL_HOSTS]).toBe('nivaro.dev,www.nivaro.dev,old.nivaro.dev')
  })

  it('behind a load balancer the redirect router sits on plain web, still to https', () => {
    const d = redirectRouterName('st')
    const labels = web(
      renderServices(
        'st',
        spec({ redirect_hostnames: ['www.nivaro.dev'] }),
        renderCfg({ edgeTls: false, entrypoints: ['web'], certResolver: null }),
        ctx
      )
    ).Labels
    expect(labels[`traefik.http.routers.${d}.entrypoints`]).toBe('web')
    expect(labels[`traefik.http.routers.${d}.tls`]).toBeUndefined()
    expect(labels[`traefik.http.middlewares.${d}.redirectregex.replacement`]).toBe(
      'https://nivaro.dev${1}'
    )
  })
})

describe('zones file', () => {
  it('parses a list of DNS names, refuses anything else', () => {
    expect(parseHubZones(['nivaro.dev', 'nivaro.dev', 'example.com'])).toEqual([
      'nivaro.dev',
      'example.com'
    ])
    expect(parseHubZones(['localhost'])).toBeNull()
    expect(parseHubZones(['Nivaro.dev'])).toBeNull()
    expect(parseHubZones('nivaro.dev')).toBeNull()
    expect(parseHubZones(Array.from({ length: 21 }, (_, i) => `z${i}.com`))).toBeNull()
  })

  it('refuses shared-hosting and public-suffix-like zones, and names under them', () => {
    for (const z of [
      'amazonaws.com',
      'elb.amazonaws.com',
      'us-east-1.elb.amazonaws.com',
      'cloudfront.net',
      'd111.cloudfront.net',
      'co.uk'
    ])
      expect(parseHubZones(['nivaro.dev', z]), z).toBeNull()
    expect(parseHubZones(['shop.co.uk.example.com'])).toEqual(['shop.co.uk.example.com'])
    expect(readHubZones(() => '["cloudfront.net"]', '/x')).toEqual([])
  })

  it('an unreadable or bad file is no zones', () => {
    expect(readHubZones(() => '["nivaro.dev"]', '/x')).toEqual(['nivaro.dev'])
    expect(readHubZones(() => 'not json', '/x')).toEqual([])
    expect(
      readHubZones(() => {
        throw new Error('ENOENT')
      }, '/x')
    ).toEqual([])
  })
})

const SELF_ENV = {
  HUB_AGENT_TOKEN_FILE: '/t',
  HUB_AGENT_STATE_DIR: '/state',
  HUB_AGENT_EDGE_NETWORK: 'edge',
  HUB_AGENT_HOST_SUFFIXES: '.apps.example.com',
  HUB_AGENT_SELF_UPDATE: '1',
  HUB_AGENT_SELF_IMAGES: 'nodeworks/nivaro-hub-agent,traefik',
  HUB_AGENT_SELF_SERVICE: 'nivaro-hub-agent_agent'
}

const files = (zones?: string) => (p: string) => {
  if (p === `/state/${HUB_ZONES_FILE}`) {
    if (zones === undefined) throw new Error('ENOENT')
    return zones
  }
  return TOKEN
}

let server: http.Server | null = null
let port = 0
afterEach(async () => {
  if (server) await new Promise((r) => server?.close(r))
  server = null
})

function setup(env: Record<string, string>, stored?: string) {
  const cfg: AgentConfig = loadAgentConfig(env, files(stored))
  const fake = new FakeEngine(cfg)
  const writes: Array<{ file: string; data: string; mode: number }> = []
  const renames: Array<[string, string]> = []
  const fs: ZonesFs = {
    writeFile: (file, data, mode) => writes.push({ file, data, mode }),
    rename: (a, b) => renames.push([a, b])
  }
  const facts = { engineApi: '1.45', nodeId: 'node-1' }
  const handlers = makeHandlers(fake, cfg, {
    nodeId: 'node-1',
    health: baseHandlers(cfg, facts, fake).health,
    sleep: async () => {},
    zonesFs: fs
  })
  return { cfg, handlers, writes, renames }
}

async function listen(cfg: AgentConfig, handlers: Handlers) {
  server = createServer(cfg, handlers) as http.Server
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
}

function put(
  path: string,
  json: unknown,
  token: string | null = TOKEN
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(json))
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'PUT',
        path,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
          'content-length': payload.length
        }
      },
      (res) => {
        let text = ''
        res.on('data', (c) => {
          text += c
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }))
      }
    )
    r.on('error', reject)
    r.end(payload)
  })
}

describe('PUT /v1/self/zones (0.2.7)', () => {
  it('answers 401 without the token, and writes nothing', async () => {
    const s = setup(SELF_ENV)
    await listen(s.cfg, s.handlers)
    expect((await put('/v1/self/zones', { zones: ['nivaro.dev'] }, null)).status).toBe(401)
    expect((await put('/v1/self/zones', { zones: ['nivaro.dev'] }, 'x'.repeat(40))).status).toBe(
      401
    )
    expect(s.writes).toEqual([])
    expect(s.cfg.hubZones).toEqual([])
  })

  it('a hand-run agent (self-update off) has no route and reads no file', async () => {
    const { HUB_AGENT_SELF_UPDATE: _o, ...env } = SELF_ENV
    const s = setup(env, '["nivaro.dev"]')
    expect(s.cfg.hubZonesFile).toBeNull()
    expect(s.cfg.hubZones).toEqual([])
    await listen(s.cfg, s.handlers)
    const r = await put('/v1/self/zones', { zones: ['nivaro.dev'] })
    expect(r).toEqual({ status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } })
    const h = (await s.handlers.health()).body as Record<string, unknown>
    expect(h.hub_zones).toBeNull()
  })

  it('reads the stored zones at start and answers them in health', async () => {
    const s = setup(SELF_ENV, '["nivaro.dev"]')
    expect(s.cfg.hubZones).toEqual(['nivaro.dev'])
    const h = (await s.handlers.health()).body as Record<string, unknown>
    expect(h.hub_zones).toEqual(['nivaro.dev'])
    expect(h.redirects).toBe(true)
    expect(h.agent_version).toBe('0.2.7')
  })

  it('replaces the list (temp file renamed, 0600) and a spec may then use the names', async () => {
    const s = setup(SELF_ENV)
    await listen(s.cfg, s.handlers)
    const withZones = () => specCfg({ hubZones: s.cfg.hubZones })
    expect(validateStackSpec(base({ hostnames: ['nivaro.dev'] }), withZones()).ok).toBe(false)
    const r = await put('/v1/self/zones', { zones: ['nivaro.dev', 'apps.example.com'] })
    expect(r).toEqual({ status: 200, body: { zones: ['nivaro.dev', 'apps.example.com'] } })
    expect(s.writes).toEqual([
      {
        file: `/state/${HUB_ZONES_FILE}.tmp`,
        data: '["nivaro.dev","apps.example.com"]\n',
        mode: 0o600
      }
    ])
    expect(s.renames).toEqual([[`/state/${HUB_ZONES_FILE}.tmp`, `/state/${HUB_ZONES_FILE}`]])
    expect(validateStackSpec(base({ hostnames: ['nivaro.dev'] }), withZones()).ok).toBe(true)
    expect(validateStackSpec(base({ hostnames: ['apps.example.com'] }), withZones()).ok).toBe(true)
  })

  it.each([
    [{ zones: 'nivaro.dev' }],
    [{ zones: ['Bad'] }],
    [{ zones: ['nivaro.dev'], extra: 1 }],
    [['nivaro.dev']]
  ])('refuses %j with ZONES_INVALID and writes nothing', async (body) => {
    const s = setup(SELF_ENV)
    const r = await s.handlers.setZones?.(body)
    expect(r).toMatchObject({ status: 400, body: { code: 'ZONES_INVALID' } })
    expect(s.writes).toEqual([])
    expect(s.cfg.hubZones).toEqual([])
  })
})
