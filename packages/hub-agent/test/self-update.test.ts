/**
 * Self-update (0.2.6): POST /v1/self/update moves the agent's own swarm service and Traefik's to
 * digest-pinned images from HUB_AGENT_SELF_IMAGES. Traefik first, the agent last and only after
 * the answer has gone out (its update restarts the process that answers).
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type AgentConfig, type ConfigError, loadAgentConfig } from '../src/config.js'
import { makeHandlers } from '../src/handlers.js'
import { createLog } from '../src/log.js'
import { baseHandlers } from '../src/main.js'
import { createServer, type Handlers } from '../src/server.js'
import { FakeEngine, type FakeService } from './fake-engine.js'

const TOKEN = 'agent-token-0123456789-abcdefghij'
const AGENT_REPO = 'nodeworks/nivaro-hub-agent'
const OLD_AGENT = `${AGENT_REPO}@sha256:${'0'.repeat(64)}`
const NEW_AGENT = `${AGENT_REPO}@sha256:${'1'.repeat(64)}`
const OLD_TRAEFIK = `traefik@sha256:${'2'.repeat(64)}`
const NEW_TRAEFIK = `traefik@sha256:${'3'.repeat(64)}`

const SELF_ENV = {
  HUB_AGENT_TOKEN_FILE: '/t',
  HUB_AGENT_EDGE_NETWORK: 'edge',
  HUB_AGENT_HOST_SUFFIXES: '.apps.corp',
  HUB_AGENT_SELF_UPDATE: '1',
  HUB_AGENT_SELF_IMAGES: `${AGENT_REPO},traefik`,
  HUB_AGENT_SELF_SERVICE: 'nivaro-hub-agent_agent',
  HUB_AGENT_TRAEFIK_SERVICE: 'edge_traefik'
}

const load = (env: Record<string, string>): AgentConfig => loadAgentConfig(env, () => TOKEN)

let server: http.Server | null = null
let port = 0

afterEach(async () => {
  if (server) await new Promise((r) => server?.close(r))
  server = null
})

/** The agent's and Traefik's own services, as an operator deploys them (not the Hub's). */
function seed(fake: FakeEngine): { agent: FakeService; traefik: FakeService } {
  // A service whose name starts like the agent's: a name filter matches it too (prefix).
  fake.preexisting(
    'nivaro-hub-agent_agent-old',
    {},
    {
      TaskTemplate: { ContainerSpec: { Image: OLD_AGENT } }
    }
  )
  const agent = fake.preexisting(
    'nivaro-hub-agent_agent',
    { 'com.docker.stack.namespace': 'nivaro-hub-agent' },
    {
      TaskTemplate: {
        ContainerSpec: {
          Image: OLD_AGENT,
          Env: ['HUB_AGENT_SELF_UPDATE=1'],
          Mounts: [
            { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' },
            { Type: 'volume', Source: 'hub_agent_state', Target: '/var/lib/nivaro-hub-agent' }
          ]
        },
        Networks: [{ Target: 'edgeid00000000000000001' }]
      },
      UpdateConfig: { Parallelism: 1, Order: 'stop-first' },
      EndpointSpec: { Ports: [{ PublishedPort: 7480, TargetPort: 7480, PublishMode: 'host' }] }
    }
  )
  const traefik = fake.preexisting(
    'edge_traefik',
    { 'com.docker.stack.namespace': 'edge' },
    {
      TaskTemplate: {
        ContainerSpec: {
          Image: OLD_TRAEFIK,
          Args: ['--providers.swarm=true'],
          Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' }]
        }
      }
    }
  )
  return { agent, traefik }
}

function setup(env: Record<string, string> = SELF_ENV) {
  const cfg = load(env)
  const fake = new FakeEngine(cfg)
  const seeded = seed(fake)
  const lines: string[] = []
  const log = createLog((l) => lines.push(l))
  const facts = { engineApi: '1.45', nodeId: 'node-agent-1' }
  const handlers = makeHandlers(fake, cfg, {
    nodeId: facts.nodeId,
    health: baseHandlers(cfg, facts, fake).health,
    log,
    sleep: async () => {}
  })
  return { cfg, fake, handlers, lines, ...seeded }
}

async function listen(cfg: AgentConfig, handlers: Handlers): Promise<void> {
  server = createServer(cfg, handlers) as http.Server
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
}

function req(method: string, path: string, json?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = json === undefined ? undefined : Buffer.from(JSON.stringify(json))
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {})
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
    if (payload) r.write(payload)
    r.end()
  })
}

const updates = (fake: FakeEngine) =>
  fake.writes().filter((c) => c.method === 'POST' && /^\/services\/[^/]+\/update$/.test(c.path))

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(ok()).toBe(true)
}

describe('config', () => {
  it('self-update is off by default and needs its images and the agent service when on', () => {
    const off = load({
      HUB_AGENT_TOKEN_FILE: '/t',
      HUB_AGENT_EDGE_NETWORK: 'edge',
      HUB_AGENT_HOST_SUFFIXES: '.apps.corp'
    })
    expect(off.selfUpdate).toBe(false)
    expect(off.traefikService).toBeNull()
    const on = load(SELF_ENV)
    expect(on.selfUpdate).toBe(true)
    expect(on.selfImages).toEqual([AGENT_REPO, 'traefik'])
    expect(on.selfService).toBe('nivaro-hub-agent_agent')
    expect(on.traefikService).toBe('edge_traefik')
    const code = (env: Record<string, string>) => {
      try {
        load(env)
        return null
      } catch (err) {
        return (err as ConfigError).code
      }
    }
    expect(code({ ...SELF_ENV, HUB_AGENT_SELF_IMAGES: '' })).toBe('SELF_IMAGES_BAD')
    expect(code({ ...SELF_ENV, HUB_AGENT_SELF_IMAGES: 'traefik:v3' })).toBe('SELF_IMAGES_BAD')
    expect(code({ ...SELF_ENV, HUB_AGENT_SELF_SERVICE: '' })).toBe('SELF_SERVICE_BAD')
    expect(code({ ...SELF_ENV, HUB_AGENT_SELF_SERVICE: 'a b' })).toBe('SELF_SERVICE_BAD')
    expect(code({ ...SELF_ENV, HUB_AGENT_TRAEFIK_SERVICE: 'nivaro-hub-agent_agent' })).toBe(
      'TRAEFIK_SERVICE_BAD'
    )
    expect(code({ ...SELF_ENV, HUB_AGENT_SELF_UPDATE: 'yes' })).toBe('SELF_UPDATE_BAD')
  })
})

describe('POST /v1/self/update', () => {
  it('route is 404 unless HUB_AGENT_SELF_UPDATE=1', async () => {
    const { HUB_AGENT_SELF_UPDATE: _off, ...env } = SELF_ENV
    const s = setup(env)
    await listen(s.cfg, s.handlers)
    const r = await req('POST', '/v1/self/update', { agent_image: NEW_AGENT })
    expect(r).toEqual({ status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } })
    expect(updates(s.fake)).toEqual([])
    await new Promise((r) => server?.close(r))

    const on = setup()
    await listen(on.cfg, on.handlers)
    const ok = await req('POST', '/v1/self/update', { agent_image: NEW_AGENT })
    expect(ok.status).toBe(202)
  })

  it.each([
    `${AGENT_REPO}:0.2.6`,
    `${AGENT_REPO}`,
    `${AGENT_REPO}:0.2.6@sha256:${'1'.repeat(64)}`,
    `${AGENT_REPO}@sha256:${'1'.repeat(63)}`
  ])('tag without digest is IMAGE_NOT_PINNED (%s)', async (image) => {
    const s = setup()
    const r = await s.handlers.selfUpdate?.({ agent_image: image })
    expect(r).toMatchObject({ status: 400, body: { code: 'IMAGE_NOT_PINNED' } })
    expect(updates(s.fake)).toEqual([])
  })

  it('repo outside HUB_AGENT_SELF_IMAGES is IMAGE_NOT_ALLOWED', async () => {
    const s = setup()
    for (const body of [
      { agent_image: `evil/agent@sha256:${'1'.repeat(64)}` },
      { traefik_image: `nodeworks/nivaro@sha256:${'1'.repeat(64)}` }
    ]) {
      const r = await s.handlers.selfUpdate?.(body)
      expect(r).toMatchObject({ status: 400, body: { code: 'IMAGE_NOT_ALLOWED' } })
    }
    expect(updates(s.fake)).toEqual([])
  })

  it('a body with nothing to update, or anything else, is refused', async () => {
    const s = setup()
    for (const body of [{}, null, [], { agent_image: NEW_AGENT, extra: 1 }, { agent_image: 7 }]) {
      const r = await s.handlers.selfUpdate?.(body)
      expect(r).toMatchObject({ status: 400, body: { code: 'SELF_UPDATE_INVALID' } })
    }
  })

  it('traefik_image without HUB_AGENT_TRAEFIK_SERVICE is TRAEFIK_NOT_CONFIGURED', async () => {
    const { HUB_AGENT_TRAEFIK_SERVICE: _t, ...env } = SELF_ENV
    const s = setup(env)
    const r = await s.handlers.selfUpdate?.({ traefik_image: NEW_TRAEFIK })
    expect(r).toMatchObject({ status: 400, body: { code: 'TRAEFIK_NOT_CONFIGURED' } })
  })

  it('a service that is not there is SELF_SERVICE_NOT_FOUND (never a prefix match)', async () => {
    const s = setup({ ...SELF_ENV, HUB_AGENT_SELF_SERVICE: 'nivaro-hub' })
    const r = await s.handlers.selfUpdate?.({ agent_image: NEW_AGENT })
    expect(r).toMatchObject({ status: 409, body: { code: 'SELF_SERVICE_NOT_FOUND' } })
    expect(updates(s.fake)).toEqual([])
  })

  it('update keeps the service spec, swaps the image, sets UpdateConfig.FailureAction rollback and a Monitor of 60 s', async () => {
    const s = setup()
    const before = structuredClone(s.agent)
    const r = await s.handlers.selfUpdate?.({ agent_image: NEW_AGENT })
    expect(r?.status).toBe(202)
    expect(r?.body).toEqual({ updating: ['agent'] })
    await r?.after?.()
    const [u] = updates(s.fake)
    // By the service's full id (never a name or a prefix), at the version it was read at.
    expect(u.path).toBe(`/services/${before.ID}/update`)
    expect(u.query).toEqual({ version: before.Version.Index })
    const want = structuredClone(before.Spec)
    want.TaskTemplate.ContainerSpec.Image = NEW_AGENT
    want.UpdateConfig = {
      Parallelism: 1,
      Order: 'stop-first',
      FailureAction: 'rollback',
      MaxFailureRatio: 0,
      Monitor: 60_000_000_000
    }
    expect(u.body).toEqual(want)
    expect(s.fake.service('nivaro-hub-agent_agent')?.Spec).toEqual(want)
    // The look-alike service is untouched.
    expect(
      s.fake.service('nivaro-hub-agent_agent-old')?.Spec.TaskTemplate.ContainerSpec.Image
    ).toBe(OLD_AGENT)
  })

  it('traefik update is applied before agent update when both are asked', async () => {
    const s = setup()
    const r = await s.handlers.selfUpdate?.({ agent_image: NEW_AGENT, traefik_image: NEW_TRAEFIK })
    expect(r?.body).toEqual({ updating: ['traefik', 'agent'] })
    // The answer is ready with Traefik updated and the agent not yet asked.
    expect(updates(s.fake).map((c) => c.path)).toEqual([`/services/${s.traefik.ID}/update`])
    await r?.after?.()
    expect(updates(s.fake).map((c) => c.path)).toEqual([
      `/services/${s.traefik.ID}/update`,
      `/services/${s.agent.ID}/update`
    ])
    expect(s.fake.service('edge_traefik')?.Spec.TaskTemplate.ContainerSpec.Image).toBe(NEW_TRAEFIK)
    expect(s.fake.service('edge_traefik')?.Spec.UpdateConfig).toEqual({
      FailureAction: 'rollback',
      MaxFailureRatio: 0,
      Monitor: 60_000_000_000
    })
  })

  it('answers 202 over HTTP before the agent update is posted, then posts it', async () => {
    const s = setup()
    await listen(s.cfg, s.handlers)
    const seenAtAnswer: number[] = []
    const r = await req('POST', '/v1/self/update', {
      agent_image: NEW_AGENT,
      traefik_image: NEW_TRAEFIK
    }).then((x) => {
      seenAtAnswer.push(updates(s.fake).length)
      return x
    })
    expect(r).toEqual({ status: 202, body: { updating: ['traefik', 'agent'] } })
    expect(seenAtAnswer[0]).toBeGreaterThanOrEqual(1)
    await until(() => updates(s.fake).length === 2)
    expect(updates(s.fake)[1].path).toBe(`/services/${s.agent.ID}/update`)
  })

  it('an image already running is not updated again', async () => {
    const s = setup()
    const r = await s.handlers.selfUpdate?.({ agent_image: OLD_AGENT, traefik_image: NEW_TRAEFIK })
    expect(r?.body).toEqual({ updating: ['traefik'] })
    expect(r?.after).toBeUndefined()
  })

  it('the same digest in its tagged spelling is not updated again', async () => {
    // The boot script names `traefik:<tag>@sha256:…`; the Hub sends the canonical form.
    const s = setup()
    s.traefik.Spec.TaskTemplate.ContainerSpec.Image = `traefik:v3.5@sha256:${'3'.repeat(64)}`
    const r = await s.handlers.selfUpdate?.({ traefik_image: NEW_TRAEFIK })
    expect(r?.body).toEqual({ updating: [] })
    expect(updates(s.fake)).toEqual([])
  })

  it('a live tagged image accepts the canonical form of a new digest in its repo', async () => {
    const s = setup()
    s.traefik.Spec.TaskTemplate.ContainerSpec.Image = `traefik:v3.4@sha256:${'2'.repeat(64)}`
    const r = await s.handlers.selfUpdate?.({ traefik_image: NEW_TRAEFIK })
    expect(r?.body).toEqual({ updating: ['traefik'] })
    await until(() => updates(s.fake).length === 1)
    expect(s.fake.service('edge_traefik')?.Spec.TaskTemplate.ContainerSpec.Image).toBe(NEW_TRAEFIK)
  })

  it('health answers the image Traefik runs (null when not configured)', async () => {
    const s = setup()
    const h = await s.handlers.health()
    expect((h.body as Record<string, unknown>).traefik_image).toBe(OLD_TRAEFIK)
    const { HUB_AGENT_TRAEFIK_SERVICE: _t, ...env } = SELF_ENV
    const none = setup(env)
    expect(
      ((await none.handlers.health()).body as Record<string, unknown>).traefik_image
    ).toBeNull()
  })

  it('agent repo onto traefik is IMAGE_NOT_ALLOWED', async () => {
    const s = setup()
    const r = await s.handlers.selfUpdate?.({ traefik_image: NEW_AGENT })
    expect(r).toMatchObject({ status: 400, body: { code: 'IMAGE_NOT_ALLOWED' } })
    expect(updates(s.fake)).toEqual([])
  })

  it('traefik repo onto the agent is IMAGE_NOT_ALLOWED, and nothing is written', async () => {
    const s = setup()
    const r = await s.handlers.selfUpdate?.({
      agent_image: NEW_TRAEFIK,
      traefik_image: NEW_TRAEFIK
    })
    expect(r).toMatchObject({ status: 400, body: { code: 'IMAGE_NOT_ALLOWED' } })
    // Both services are judged before any write: Traefik's valid update is not sent either.
    expect(updates(s.fake)).toEqual([])
  })

  it('the agent update carries X-Registry-Auth when HUB_AGENT_REGISTRY_AUTH_FILE is set', async () => {
    const auth = Buffer.from('robot:pa55word').toString('base64')
    const cfg = loadAgentConfig({ ...SELF_ENV, HUB_AGENT_REGISTRY_AUTH_FILE: '/auth.json' }, (p) =>
      p === '/auth.json' ? JSON.stringify({ auths: { 'docker.io': { auth } } }) : TOKEN
    )
    const fake = new FakeEngine(cfg)
    seed(fake)
    const handlers = makeHandlers(fake, cfg, {
      nodeId: 'node-agent-1',
      health: baseHandlers(cfg, { engineApi: '1.45', nodeId: 'node-agent-1' }, fake).health,
      sleep: async () => {}
    })
    const r = await handlers.selfUpdate?.({ agent_image: NEW_AGENT })
    await r?.after?.()
    const [u] = updates(fake)
    const header = JSON.parse(
      Buffer.from(String(u.headers?.['X-Registry-Auth']), 'base64url').toString()
    )
    expect(header).toMatchObject({ username: 'robot', password: 'pa55word' })
  })

  it("health reads Traefik's service with a 3 s timeout", async () => {
    const s = setup()
    const seenOpts: unknown[] = []
    const call = s.fake.call.bind(s.fake)
    s.fake.call = (async (method: any, path: any, opts: any) => {
      if (path === '/services') seenOpts.push(opts)
      return call(method, path, opts)
    }) as typeof s.fake.call
    await s.handlers.health()
    expect(seenOpts).toEqual([expect.objectContaining({ timeoutMs: 3000 })])
  })
})
