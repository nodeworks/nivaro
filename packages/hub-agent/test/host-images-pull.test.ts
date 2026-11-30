/**
 * 0.2.8: host upkeep (the host's reboot status, POST /v1/host/reboot through a fixed file
 * contract), the Hub's image list on a box it built (PUT /v1/self/images) and pull credentials
 * per request (X-Hub-Pull-Auth). A hand-run agent has none of the three routes and reads no file.
 */
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { type AgentConfig, ConfigError, loadAgentConfig } from '../src/config.js'
import { checkEngineCall } from '../src/engine.js'
import { registryAuthHeader } from '../src/extensions.js'
import { makeHandlers } from '../src/handlers.js'
import {
  BOOT_ID_RE,
  type HostFs,
  hostReport,
  parseHostStatus,
  REBOOT_REQUEST_TTL_MS,
  requestReboot
} from '../src/host.js'
import {
  entryCovers,
  HUB_IMAGES_FILE,
  isHubImageEntry,
  parseHubImages,
  readHubImages,
  repoAllowed
} from '../src/hub-images.js'
import { baseHandlers } from '../src/main.js'
import { PullAuthError, parsePullAuth, requestCredential, withPullAuth } from '../src/pull-auth.js'
import { createServer, type Handlers } from '../src/server.js'
import { type SpecConfig, validateStackSpec } from '../src/spec.js'
import { FakeEngine } from './fake-engine.js'

const TOKEN = 'agent-token-0123456789-abcdefghij'
const DIGEST = `sha256:${'a'.repeat(64)}`
const BOOT = '0f0e0d0c-0b0a-4909-8807-060504030201'
const BOOT2 = '11111111-2222-4333-8444-555555555555'
const NOW = Date.parse('2026-11-30T12:00:00Z')
const EXAMPLE = JSON.parse(
  readFileSync(new URL('../contract/stack-spec.example.json', import.meta.url), 'utf8')
)

// ── host.ts ──────────────────────────────────────────────────────────────────────────────────

const status = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    checked_at: '2026-11-30T11:30:00Z',
    reboot_required: true,
    since: '2026-11-28T03:10:00Z',
    running_kernel: '6.1.150-174.273.amzn2023.x86_64',
    installed_kernel: '6.1.155-176.282.amzn2023.x86_64',
    boot_id: BOOT,
    booted_at: '2026-11-01T00:00:00Z',
    ...over
  })

function memFs(files: Record<string, { data: string; mtime: number }> = {}) {
  const writes: Array<{ path: string; data: string; mode: number }> = []
  const fs: HostFs = {
    readFile: (p) => {
      const f = files[p]
      if (!f) throw new Error('ENOENT')
      return f.data
    },
    mtime: (p) => files[p]?.mtime ?? null,
    writeFile: (p, data, mode) => {
      writes.push({ path: p, data, mode })
      files[p] = { data, mtime: NOW }
    },
    rename: (a, b) => {
      files[b] = files[a] as { data: string; mtime: number }
      delete files[a]
    }
  }
  return { fs, files, writes }
}

const hostDeps = (fs: HostFs, boot: string | null = BOOT) => ({
  fs,
  now: () => NOW,
  bootId: () => boot,
  kernel: () => '6.1.150-174.273.amzn2023.x86_64'
})

describe('host status file (0.2.8)', () => {
  it('parses the shape the host writes and nothing else', () => {
    expect(parseHostStatus(status())).toMatchObject({ reboot_required: true, boot_id: BOOT })
    expect(parseHostStatus(status({ reboot_required: false }))?.since).toBeNull()
    expect(parseHostStatus(status({ reboot_required: null, since: null }))).not.toBeNull()
    for (const bad of [
      status({ v: 2 }),
      status({ extra: 1 }),
      status({ running_kernel: '6.1; rm -rf /' }),
      status({ checked_at: 'yesterday' }),
      status({ boot_id: 'not-a-boot' }),
      status({ reboot_required: 'yes' }),
      '[]',
      'not json',
      `{"v":1,"pad":"${'x'.repeat(9000)}"}`
    ])
      expect(parseHostStatus(bad)).toBeNull()
  })

  it('reports pending, ok, stale and unreadable, with the boot id read by the agent', () => {
    const empty = memFs()
    expect(hostReport('/state/host', hostDeps(empty.fs))).toMatchObject({
      state: 'pending',
      reboot_required: null,
      boot_id: BOOT,
      running_kernel: '6.1.150-174.273.amzn2023.x86_64'
    })
    const ok = memFs({ '/state/host/status.json': { data: status(), mtime: NOW } })
    expect(hostReport('/state/host', hostDeps(ok.fs))).toMatchObject({
      state: 'ok',
      reboot_required: true,
      reboot_required_since: '2026-11-28T03:10:00Z',
      installed_kernel: '6.1.155-176.282.amzn2023.x86_64',
      checked_at: '2026-11-30T11:30:00Z'
    })
    const old = memFs({
      '/state/host/status.json': {
        data: status({ checked_at: '2026-11-30T08:00:00Z' }),
        mtime: NOW
      }
    })
    expect(hostReport('/state/host', hostDeps(old.fs)).state).toBe('stale')
    // Written before this boot: it says nothing about the boot the agent runs in.
    const before = hostReport('/state/host', hostDeps(ok.fs, BOOT2))
    expect(before).toMatchObject({ state: 'stale', reboot_required: null, boot_id: BOOT2 })
    const bad = memFs({ '/state/host/status.json': { data: 'garbage', mtime: NOW } })
    expect(hostReport('/state/host', hostDeps(bad.fs)).state).toBe('unreadable')
  })

  it('writes one request naming the current boot, through a temp file, 0600', () => {
    const m = memFs()
    expect(
      requestReboot('/state/host', { confirm: 'reboot', boot_id: BOOT }, hostDeps(m.fs))
    ).toEqual({ rebooting: true, boot_id: BOOT })
    expect(m.writes).toEqual([
      {
        path: '/state/host/reboot.request.tmp',
        data: `${JSON.stringify({ boot_id: BOOT, at: new Date(NOW).toISOString() })}\n`,
        mode: 0o600
      }
    ])
    expect(m.files['/state/host/reboot.request']).toBeDefined()
    expect(hostReport('/state/host', hostDeps(m.fs)).reboot_requested_at).toBe(
      new Date(NOW).toISOString()
    )
  })

  it('refuses a bad body, another boot and a request already waiting', () => {
    const m = memFs()
    const call = (body: unknown, boot: string | null = BOOT) => {
      try {
        requestReboot('/state/host', body, hostDeps(m.fs, boot))
        return null
      } catch (err) {
        return (err as { code?: string }).code
      }
    }
    expect(call({ boot_id: BOOT })).toBe('REBOOT_INVALID')
    expect(call({ confirm: 'reboot', boot_id: 'x' })).toBe('REBOOT_INVALID')
    expect(call({ confirm: 'reboot', boot_id: BOOT, now: true })).toBe('REBOOT_INVALID')
    expect(call({ confirm: 'reboot', boot_id: BOOT }, null)).toBe('HOST_UNKNOWN')
    expect(call({ confirm: 'reboot', boot_id: BOOT2 })).toBe('BOOT_CHANGED')
    expect(m.writes).toEqual([])
    expect(call({ confirm: 'reboot', boot_id: BOOT })).toBeNull()
    expect(call({ confirm: 'reboot', boot_id: BOOT })).toBe('REBOOT_PENDING')
    // An old request (the host ignores it) no longer blocks a new one.
    m.files['/state/host/reboot.request'] = { data: '{}', mtime: NOW - REBOOT_REQUEST_TTL_MS - 1 }
    expect(call({ confirm: 'reboot', boot_id: BOOT })).toBeNull()
  })

  it('boot ids are the kernel form', () => {
    expect(BOOT_ID_RE.test(BOOT)).toBe(true)
    expect(BOOT_ID_RE.test(BOOT.toUpperCase())).toBe(false)
  })
})

// ── hub-images.ts ─────────────────────────────────────────────────────────────────────────────

describe('Hub image list (0.2.8)', () => {
  it('takes whole repositories and registry prefixes ending in /', () => {
    expect(isHubImageEntry('registry.example.com/group/app')).toBe(true)
    expect(isHubImageEntry('registry.example.com/group/')).toBe(true)
    expect(isHubImageEntry('registry.example.com:5000/')).toBe(true)
    expect(isHubImageEntry('localhost/x/')).toBe(true)
    expect(isHubImageEntry('nodeworks/nivaro')).toBe(true)
    // A Docker Hub prefix would open every public image.
    expect(isHubImageEntry('library/')).toBe(false)
    expect(isHubImageEntry('nodeworks/')).toBe(false)
    expect(isHubImageEntry('Registry.example.com/x')).toBe(false)
    expect(isHubImageEntry('registry.example.com/../x')).toBe(false)
    expect(isHubImageEntry('registry.example.com/x@sha256:1')).toBe(false)
    expect(parseHubImages(['a.io/x/', 'a.io/x/'])).toEqual(['a.io/x/'])
    expect(parseHubImages(Array.from({ length: 51 }, (_, i) => `a.io/r${i}`))).toBeNull()
    expect(parseHubImages('a.io/x')).toBeNull()
    expect(readHubImages(() => '{bad', '/f')).toEqual([])
  })

  it('a prefix covers the repositories under it, never the prefix itself or a look-alike', () => {
    expect(entryCovers('a.io/g/', 'a.io/g/app')).toBe(true)
    expect(entryCovers('a.io/g/', 'a.io/g/sub/app')).toBe(true)
    expect(entryCovers('a.io/g/', 'a.io/gx/app')).toBe(false)
    expect(entryCovers('a.io/g/app', 'a.io/g/app2')).toBe(false)
    const cfg = { images: ['nodeworks/nivaro'], hubImages: ['a.io/g/'] }
    expect(repoAllowed(cfg, 'nodeworks/nivaro')).toBe(true)
    expect(repoAllowed(cfg, 'a.io/g/app')).toBe(true)
    expect(repoAllowed({ images: ['nodeworks/nivaro'] }, 'a.io/g/app')).toBe(false)
  })

  it('the stack spec and the Engine guard both read the widened list', () => {
    const cfg: SpecConfig = {
      images: ['nodeworks/nivaro'],
      edge: 'traefik',
      hostSuffixes: ['.apps.example.com'],
      publishPorts: null,
      redisImage: `redis@${DIGEST}`
    }
    const spec = { ...EXAMPLE, image: `a.io/g/app@${DIGEST}`, extensions: {} }
    const before = validateStackSpec(spec, cfg)
    expect(before.ok).toBe(false)
    if (!before.ok)
      expect(before.fields).toContainEqual({ field: 'image', code: 'IMAGE_NOT_ALLOWED' })
    expect(validateStackSpec(spec, { ...cfg, hubImages: ['a.io/g/'] }).ok).toBe(true)

    const agentCfg = loadAgentConfig(SELF_ENV, files())
    const pull = {
      query: { fromImage: 'a.io/g/app', tag: DIGEST }
    }
    expect(() => checkEngineCall(agentCfg, 'POST', '/images/create', pull)).toThrow()
    agentCfg.hubImages = ['a.io/g/']
    expect(() => checkEngineCall(agentCfg, 'POST', '/images/create', pull)).not.toThrow()
  })
})

// ── pull-auth.ts ──────────────────────────────────────────────────────────────────────────────

const header = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

describe('X-Hub-Pull-Auth (0.2.8)', () => {
  it('parses the documented shape', () => {
    expect(parsePullAuth(undefined)).toBeNull()
    expect(
      parsePullAuth(header({ 'a.io': { username: 'gitlab+deploy-token-4', password: 'tok en' } }))
    ).toEqual({ 'a.io': { username: 'gitlab+deploy-token-4', password: 'tok en' } })
  })

  it.each([
    ['not base64!'],
    [header([])],
    [header({})],
    [header({ 'A.IO': { username: 'u', password: 'p' } })],
    [header({ 'a.io': { username: 'u:x', password: 'p' } })],
    [header({ 'a.io': { username: 'u', password: 'p\n' } })],
    [header({ 'a.io': { username: 'u', password: 'p', extra: 1 } })],
    [header({ 'a.io': { username: 'u' } })],
    [
      header(
        Object.fromEntries(
          Array.from({ length: 11 }, (_, i) => [`r${i}.io`, { username: 'u', password: 'p' }])
        )
      )
    ],
    [header({ 'a.io': { username: 'u', password: 'p'.repeat(17_000) } })]
  ])('refuses %s', (h) => {
    expect(() => parsePullAuth(h)).toThrow(PullAuthError)
  })

  it('a credential is in reach only inside its request, for its own registry', async () => {
    const auth = parsePullAuth(header({ 'a.io': { username: 'u', password: 'p' } }))
    expect(requestCredential('a.io')).toBeNull()
    const seen = await withPullAuth(auth, async () => {
      await Promise.resolve()
      return [requestCredential('a.io'), requestCredential('b.io')]
    })
    expect(seen).toEqual([{ username: 'u', password: 'p' }, null])
    expect(requestCredential('a.io')).toBeNull()
    const cfg = loadAgentConfig(SELF_ENV, files())
    const inside = await withPullAuth(auth, async () => registryAuthHeader(cfg, 'a.io/g/app'))
    expect(JSON.parse(Buffer.from(String(inside), 'base64url').toString())).toEqual({
      username: 'u',
      password: 'p',
      serveraddress: 'a.io'
    })
    expect(registryAuthHeader(cfg, 'a.io/g/app')).toBeUndefined()
  })
})

// ── the routes ────────────────────────────────────────────────────────────────────────────────

const SELF_ENV = {
  HUB_AGENT_TOKEN_FILE: '/t',
  HUB_AGENT_STATE_DIR: '/state',
  HUB_AGENT_EDGE_NETWORK: 'edge',
  HUB_AGENT_HOST_SUFFIXES: '.apps.example.com',
  HUB_AGENT_SELF_UPDATE: '1',
  HUB_AGENT_SELF_IMAGES: 'nodeworks/nivaro-hub-agent,traefik',
  HUB_AGENT_SELF_SERVICE: 'nivaro-hub-agent_agent',
  HUB_AGENT_HOST_DIR: '/state/host',
  HUB_AGENT_REDIS_IMAGE: `redis@${DIGEST}`
}

function files(stored?: string) {
  return (p: string) => {
    if (p === `/state/${HUB_IMAGES_FILE}`) {
      if (stored === undefined) throw new Error('ENOENT')
      return stored
    }
    if (p.startsWith('/state/')) throw new Error('ENOENT')
    return TOKEN
  }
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
  const host = memFs({ '/state/host/status.json': { data: status(), mtime: NOW } })
  const imageWrites: Array<{ file: string; data: string; mode: number }> = []
  const facts = { engineApi: '1.45', nodeId: 'node-1' }
  const deps = hostDeps(host.fs)
  const handlers = makeHandlers(fake, cfg, {
    nodeId: 'node-1',
    health: baseHandlers(cfg, facts, fake, undefined, deps).health,
    sleep: async () => {},
    host: deps,
    imagesFs: {
      writeFile: (file, data, mode) => imageWrites.push({ file, data, mode }),
      rename: () => {}
    }
  })
  return { cfg, fake, handlers, host, imageWrites }
}

async function listen(cfg: AgentConfig, handlers: Handlers) {
  server = createServer(cfg, handlers) as http.Server
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
}

function send(
  method: string,
  path: string,
  json: unknown,
  extra: Record<string, string> = {},
  token: string | null = TOKEN
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(json))
    const r = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
          'content-length': payload.length,
          ...extra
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

describe('host reboot never waits behind a stack write (0.2.8)', () => {
  it('is refused AGENT_BUSY while an apply runs, and written at once when none does', async () => {
    const s = setup(SELF_ENV, '["a.io/g/"]')
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const orig = s.fake.call.bind(s.fake)
    s.fake.call = (async (...args: Parameters<typeof orig>) => {
      await gate
      return orig(...args)
    }) as typeof s.fake.call
    const spec = { ...EXAMPLE, image: `a.io/g/app@${DIGEST}`, extensions: {} }
    const apply = s.handlers.putStack('acme-prod', spec)
    const busy = await s.handlers.rebootHost?.({ confirm: 'reboot', boot_id: BOOT })
    expect(busy).toMatchObject({ status: 409, body: { code: 'AGENT_BUSY' } })
    expect(s.host.writes).toEqual([])
    release()
    expect((await apply).status).toBe(202)
    const ok = await s.handlers.rebootHost?.({ confirm: 'reboot', boot_id: BOOT })
    expect(ok).toEqual({ status: 202, body: { rebooting: true, boot_id: BOOT } })
    expect(s.host.writes).toHaveLength(1)
  })
})

describe('host routes and health (0.2.8)', () => {
  it('a hand-run agent has no host block and no reboot route', async () => {
    const { HUB_AGENT_HOST_DIR: _h, HUB_AGENT_SELF_UPDATE: _s, ...env } = SELF_ENV
    const s = setup(env)
    expect(s.cfg.hostDir).toBeNull()
    expect(s.cfg.hubImagesFile).toBeNull()
    const h = (await s.handlers.health()).body as Record<string, unknown>
    expect(h).toMatchObject({
      agent_version: '0.2.8',
      host: null,
      hub_images: null,
      pull_auth: true
    })
    await listen(s.cfg, s.handlers)
    expect(
      (await send('POST', '/v1/host/reboot', { confirm: 'reboot', boot_id: BOOT })).status
    ).toBe(404)
    expect((await send('PUT', '/v1/self/images', { images: [] })).status).toBe(404)
  })

  it('refuses a bad host folder at start', () => {
    expect(() => loadAgentConfig({ ...SELF_ENV, HUB_AGENT_HOST_DIR: 'relative' }, files())).toThrow(
      ConfigError
    )
    expect(() => loadAgentConfig({ ...SELF_ENV, HUB_AGENT_HOST_DIR: '/a/../b' }, files())).toThrow(
      'HOST_DIR_BAD'
    )
  })

  it('health carries the host status; the reboot route needs the token and the boot id', async () => {
    const s = setup(SELF_ENV)
    const h = (await s.handlers.health()).body as { host: Record<string, unknown> }
    expect(h.host).toMatchObject({ state: 'ok', reboot_required: true, boot_id: BOOT })
    await listen(s.cfg, s.handlers)
    expect(
      (await send('POST', '/v1/host/reboot', { confirm: 'reboot', boot_id: BOOT }, {}, null)).status
    ).toBe(401)
    expect(await send('POST', '/v1/host/reboot', { confirm: 'reboot', boot_id: BOOT2 })).toEqual({
      status: 409,
      body: { error: 'The machine booted again since that boot id', code: 'BOOT_CHANGED' }
    })
    expect(await send('POST', '/v1/host/reboot', { confirm: 'reboot', boot_id: BOOT })).toEqual({
      status: 202,
      body: { rebooting: true, boot_id: BOOT }
    })
    expect(
      (await send('POST', '/v1/host/reboot', { confirm: 'reboot', boot_id: BOOT })).body.code
    ).toBe('REBOOT_PENDING')
    expect((await send('GET', '/v1/host/reboot', {})).status).toBe(405)
  })
})

describe('PUT /v1/self/images (0.2.8)', () => {
  it('reads the stored list at start and answers it in health', async () => {
    const s = setup(SELF_ENV, '["a.io/g/"]')
    expect(s.cfg.hubImages).toEqual(['a.io/g/'])
    expect(((await s.handlers.health()).body as Record<string, unknown>).hub_images).toEqual([
      'a.io/g/'
    ])
  })

  it('replaces the list (temp file, 0600); a bad body writes nothing', async () => {
    const s = setup(SELF_ENV)
    await listen(s.cfg, s.handlers)
    expect(await send('PUT', '/v1/self/images', { images: ['a.io/g/', 'b.io/x/app'] })).toEqual({
      status: 200,
      body: { images: ['a.io/g/', 'b.io/x/app'] }
    })
    expect(s.imageWrites).toEqual([
      { file: `/state/${HUB_IMAGES_FILE}.tmp`, data: '["a.io/g/","b.io/x/app"]\n', mode: 0o600 }
    ])
    expect(s.cfg.hubImages).toEqual(['a.io/g/', 'b.io/x/app'])
    for (const bad of [{ images: ['library/'] }, { images: 'a.io/x' }, { images: [], x: 1 }]) {
      const r = await send('PUT', '/v1/self/images', bad)
      expect(r.body.code).toBe('IMAGES_INVALID')
    }
    expect(s.imageWrites).toHaveLength(1)
  })
})

describe('stack writes with pull credentials (0.2.8)', () => {
  const spec = () => ({ ...EXAMPLE, image: `a.io/g/app@${DIGEST}`, extensions: {} })

  it('a bad header refuses the write before anything reaches the Engine', async () => {
    const s = setup(SELF_ENV, '["a.io/g/"]')
    await listen(s.cfg, s.handlers)
    const r = await send('PUT', '/v1/stacks/acme-prod', spec(), { 'x-hub-pull-auth': 'bad!' })
    expect(r).toEqual({
      status: 400,
      body: { error: 'The pull credentials are not valid', code: 'PULL_AUTH_INVALID' }
    })
    expect(s.fake.writes()).toEqual([])
  })

  it('the service writes of that request carry the credential for its registry', async () => {
    const s = setup(SELF_ENV, '["a.io/g/"]')
    await listen(s.cfg, s.handlers)
    const r = await send('PUT', '/v1/stacks/acme-prod', spec(), {
      'x-hub-pull-auth': header({ 'a.io': { username: 'AWS', password: 'ecr-token' } })
    })
    expect(r.status).toBe(202)
    const created = s.fake.calls.filter((c) => c.path === '/services/create')
    expect(created.length).toBeGreaterThan(0)
    const web = created.find((c) =>
      String((c.body as any)?.TaskTemplate?.ContainerSpec?.Image).startsWith('a.io/')
    )
    expect(
      JSON.parse(Buffer.from(String(web?.headers?.['X-Registry-Auth']), 'base64url').toString())
    ).toEqual({ username: 'AWS', password: 'ecr-token', serveraddress: 'a.io' })
    // Nothing of it outlives the request.
    expect(requestCredential('a.io')).toBeNull()
    expect(JSON.stringify(r.body)).not.toContain('ecr-token')
  })
})
