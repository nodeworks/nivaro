import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AgentConfig, ConfigError, loadAgentConfig } from '../src/config.js'
import { BAD_TOKEN_LIMIT, createServer, type Handlers } from '../src/server.js'

const CODE = 'enrol-code-0123456789-abcdef'
const HASH = createHash('sha256').update(CODE).digest('hex')
const TOKEN = 'New-Agent-Token-0123456789-ABCDEFGHIJ-xyz'
const CA = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----'
const REG = JSON.stringify({ auths: { 'registry.corp': { auth: 'dTpw' } } })

const readNothing = (_p: string): string => {
  const err: NodeJS.ErrnoException = new Error('ENOENT')
  err.code = 'ENOENT'
  throw err
}

let state: string
let server: http.Server
let port: number
let exit: ReturnType<typeof vi.fn<(code: number) => void>>

function enrolCfg(extra: Record<string, string> = {}): AgentConfig {
  return loadAgentConfig(
    {
      HUB_AGENT_TOKEN_FILE: path.join(state, 'token'),
      HUB_AGENT_ENROL_HASH: HASH,
      HUB_AGENT_STATE_DIR: state,
      HUB_AGENT_EDGE: 'publish',
      HUB_AGENT_PUBLISH_PORTS: '3110-3119',
      ...extra
    },
    (p) => fs.readFileSync(p, 'utf8')
  )
}

const stub: Handlers = {
  health: async () => ({ status: 200, body: { normal: true } }),
  listStacks: async () => ({ status: 200, body: { data: [] } }),
  getStack: async () => ({ status: 200, body: {} }),
  putStack: async () => ({ status: 202, body: {} }),
  restartStack: async () => ({ status: 202, body: {} }),
  scaleStack: async () => ({ status: 202, body: {} }),
  leftovers: async () => ({ status: 200, body: {} }),
  deleteStack: async () => ({ status: 200, body: {} })
}

async function start(cfg: AgentConfig): Promise<void> {
  server = createServer(cfg, stub, { enrol: { agentVersion: '9.9.9', exit } })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
}

function call(
  method: string,
  p: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: p,
        headers: { ...headers, ...(data ? { 'content-type': 'application/json' } : {}) }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null })
        })
      }
    )
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), 'enrol-'))
  exit = vi.fn()
})
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(null)))
  fs.rmSync(state, { recursive: true, force: true })
})

describe('enrol mode config', () => {
  it('enters enrol mode with no token file and a hash', () => {
    const cfg = enrolCfg()
    expect(cfg.mode).toBe('enrol')
    expect(cfg.enrol?.hash).toBe(HASH)
    expect(cfg.enrol?.stateDir).toBe(state)
  })

  it('refuses a malformed hash', () => {
    let code = ''
    try {
      loadAgentConfig(
        {
          HUB_AGENT_TOKEN_FILE: '/x',
          HUB_AGENT_ENROL_HASH: 'nope',
          HUB_AGENT_EDGE: 'publish',
          HUB_AGENT_PUBLISH_PORTS: '3110-3119'
        },
        readNothing
      )
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      code = (e as ConfigError).code
    }
    expect(code).toBe('ENROL_HASH_BAD')
  })

  it('loads normal mode once the enrolled marker exists', () => {
    fs.writeFileSync(path.join(state, 'token'), TOKEN)
    fs.writeFileSync(path.join(state, 'enrolled'), '')
    expect(enrolCfg().mode).toBe('normal')
  })
})

describe('enrol, then the restart into normal mode', () => {
  // The user data sets only the hash, the state folder and the token file. What enrolment writes
  // to the state folder must be what the normal start reads, and a file the Hub did not send
  // must not keep the agent from starting (swarm would restart-loop it).
  async function enrolWith(files?: { registry_auth?: string; ca_bundle?: string }) {
    await start(enrolCfg())
    const r = await call('POST', '/v1/enrol', {
      code: CODE,
      token: TOKEN,
      ...(files ? { files } : {})
    })
    expect(r.status).toBe(200)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0))
  }

  it('reads the registry auth and CA bundle enrolment wrote to the state folder', async () => {
    await enrolWith({ registry_auth: REG, ca_bundle: CA })
    const cfg = enrolCfg()
    expect(cfg.mode).toBe('normal')
    expect(cfg.token).toBe(TOKEN)
    expect(cfg.registryAuth).toEqual({ 'registry.corp': 'dTpw' })
    expect(cfg.caBundle?.pem).toContain('BEGIN CERTIFICATE')
  })

  it('starts with neither when the Hub sent no files', async () => {
    await enrolWith()
    const cfg = enrolCfg()
    expect(cfg.mode).toBe('normal')
    expect(cfg.registryAuth).toBeNull()
    expect(cfg.caBundle).toBeNull()
  })

  it('a state-folder file that is there but bad still refuses to start', async () => {
    await enrolWith()
    fs.writeFileSync(path.join(state, 'registry_auth.json'), 'not json')
    expect(() => enrolCfg()).toThrow('REGISTRY_AUTH_BAD')
    fs.rmSync(path.join(state, 'registry_auth.json'))
    fs.writeFileSync(path.join(state, 'ca_bundle.pem'), 'no certificate here')
    expect(() => enrolCfg()).toThrow('CA_BUNDLE_BAD')
  })

  it('a path the environment names stays required', async () => {
    await enrolWith()
    expect(() => enrolCfg({ HUB_AGENT_REGISTRY_AUTH_FILE: path.join(state, 'nope.json') })).toThrow(
      'REGISTRY_AUTH_BAD'
    )
    expect(() => enrolCfg({ HUB_AGENT_CA_BUNDLE_FILE: path.join(state, 'nope.pem') })).toThrow(
      'CA_BUNDLE_BAD'
    )
  })

  it('without an enrol hash the state folder is never read for them', () => {
    fs.writeFileSync(path.join(state, 'token'), TOKEN)
    fs.writeFileSync(path.join(state, 'registry_auth.json'), REG)
    fs.writeFileSync(path.join(state, 'ca_bundle.pem'), CA)
    const cfg = loadAgentConfig(
      {
        HUB_AGENT_TOKEN_FILE: path.join(state, 'token'),
        HUB_AGENT_STATE_DIR: state,
        HUB_AGENT_EDGE: 'publish',
        HUB_AGENT_PUBLISH_PORTS: '3110-3119'
      },
      (p) => fs.readFileSync(p, 'utf8')
    )
    expect(cfg.registryAuth).toBeNull()
    expect(cfg.caBundle).toBeNull()
  })
})

describe('enrol mode server', () => {
  it('health answers mode enrol without a bearer; stack routes are 503 ENROL_PENDING', async () => {
    await start(enrolCfg())
    const h = await call('GET', '/v1/health')
    expect(h).toEqual({ status: 200, body: { mode: 'enrol', agent_version: '9.9.9' } })
    const s = await call('GET', '/v1/stacks')
    expect(s.status).toBe(503)
    expect(s.body.code).toBe('ENROL_PENDING')
  })

  it('enrol with the right code writes token + files + marker, answers 200, then exits', async () => {
    await start(enrolCfg())
    const r = await call('POST', '/v1/enrol', {
      code: CODE,
      token: TOKEN,
      files: { registry_auth: REG, ca_bundle: CA }
    })
    expect(r.status).toBe(200)
    await vi.waitFor(() => expect(exit).toHaveBeenCalledTimes(1))
    expect(exit).toHaveBeenCalledWith(0)
    expect(fs.readFileSync(path.join(state, 'token'), 'utf8')).toBe(TOKEN)
    expect(fs.statSync(path.join(state, 'token')).mode & 0o777).toBe(0o600)
    expect(fs.readFileSync(path.join(state, 'registry_auth.json'), 'utf8')).toBe(REG)
    expect(fs.readFileSync(path.join(state, 'ca_bundle.pem'), 'utf8')).toContain(
      'BEGIN CERTIFICATE'
    )
    expect(fs.existsSync(path.join(state, 'enrolled'))).toBe(true)
    expect(fs.readdirSync(state).some((f) => f.includes('.tmp'))).toBe(false)
  })

  it('writes the files where the env points', async () => {
    const reg = path.join(state, 'elsewhere-auth.json')
    const ca = path.join(state, 'elsewhere-ca.pem')
    // The targets do not exist yet in enrol mode, so config must not read them.
    await start(enrolCfg({ HUB_AGENT_REGISTRY_AUTH_FILE: reg, HUB_AGENT_CA_BUNDLE_FILE: ca }))
    const r = await call('POST', '/v1/enrol', {
      code: CODE,
      token: TOKEN,
      files: { registry_auth: REG, ca_bundle: CA }
    })
    expect(r.status).toBe(200)
    expect(fs.readFileSync(reg, 'utf8')).toBe(REG)
    expect(fs.existsSync(ca)).toBe(true)
  })

  it('wrong code is 403 ENROL_REFUSED and counts toward BAD_TOKEN_LIMIT', async () => {
    await start(enrolCfg())
    for (let i = 0; i < BAD_TOKEN_LIMIT; i++) {
      const r = await call('POST', '/v1/enrol', { code: 'wrong', token: TOKEN })
      expect(r.status).toBe(403)
      expect(r.body.code).toBe('ENROL_REFUSED')
    }
    const over = await call('POST', '/v1/enrol', { code: 'wrong', token: TOKEN })
    expect(over.status).toBe(429)
    expect(fs.existsSync(path.join(state, 'token'))).toBe(false)
    expect(exit).not.toHaveBeenCalled()
  })

  it('a weak token is 400 TOKEN_WEAK and writes nothing', async () => {
    await start(enrolCfg())
    const r = await call('POST', '/v1/enrol', { code: CODE, token: 'short' })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('TOKEN_WEAK')
    expect(fs.existsSync(path.join(state, 'enrolled'))).toBe(false)
  })

  it('a bad CA bundle is 400 CA_BUNDLE_BAD and writes nothing', async () => {
    await start(enrolCfg())
    const r = await call('POST', '/v1/enrol', {
      code: CODE,
      token: TOKEN,
      files: { ca_bundle: 'not a cert' }
    })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('CA_BUNDLE_BAD')
    expect(fs.existsSync(path.join(state, 'token'))).toBe(false)
  })

  it('a second enrol after success is 409 ALREADY_ENROLLED', async () => {
    await start(enrolCfg())
    expect((await call('POST', '/v1/enrol', { code: CODE, token: TOKEN })).status).toBe(200)
    const again = await call('POST', '/v1/enrol', { code: CODE, token: TOKEN })
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('ALREADY_ENROLLED')
  })
})

describe('normal mode', () => {
  it('has no /v1/enrol', async () => {
    fs.writeFileSync(path.join(state, 'token'), TOKEN)
    fs.writeFileSync(path.join(state, 'enrolled'), '')
    await start(enrolCfg())
    const r = await call(
      'POST',
      '/v1/enrol',
      { code: CODE, token: TOKEN },
      { authorization: `Bearer ${TOKEN}` }
    )
    expect(r.status).toBe(404)
  })
})
