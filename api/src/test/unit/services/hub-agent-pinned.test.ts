import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Nivaro Hub (AWS deploy location): calls to a Hub agent whose certificate is self-signed and
// pinned by its SHA-256 fingerprint. A real local https server with a fixture certificate stands
// in for the agent, so the TLS handshake and the pin check are the real ones.

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))

import { AgentError, agentHealth } from '../../../services/hub/docker/agent-client.js'
import {
  agentEnrol,
  agentEnrolHealth,
  pinnedFetch
} from '../../../services/hub/docker/agent-pinned.js'
import { sealSecret } from '../../../services/hub/secrets.js'

const FIXTURES = path.join(import.meta.dirname, '../../fixtures/agent-selfsigned')
const CERT = readFileSync(path.join(FIXTURES, 'cert.pem'), 'utf8')
const KEY_PEM = readFileSync(path.join(FIXTURES, 'key.pem'), 'utf8')
const PIN = `sha256:${new X509Certificate(CERT).fingerprint256.replace(/:/g, '').toLowerCase()}`
const WRONG_PIN = `sha256:${'0'.repeat(64)}`

const KEY = 'c'.repeat(64)
const TOKEN = 'agent-token-Zq81-very-secret'
const CODE = 'enrol-code-Hq72-one-time-only'

const HEALTH = {
  api: 1,
  agent_version: '0.2.6',
  engine_api: '1.44',
  swarm: { manager: true, node_id: 'n1' },
  images: ['nodeworks/nivaro'],
  host_suffixes: ['apps.example.com'],
  edge: 'traefik',
  publish_ports: null,
  extensions_shared: false,
  redis_bundled: true
}

type Seen = { method: string; url: string; headers: Record<string, unknown>; body: string }
let seen: Seen[] = []
let handler: (req: Seen, res: import('node:http').ServerResponse) => void
let server: https.Server
let origin = ''

const sendJson = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

beforeAll(async () => {
  server = https.createServer({ key: KEY_PEM, cert: CERT }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const s: Seen = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: { ...req.headers },
        body: Buffer.concat(chunks).toString('utf8')
      }
      seen.push(s)
      handler(s, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

let prevKey: string | undefined
beforeEach(() => {
  prevKey = process.env.ENCRYPTION_KEY
  process.env.ENCRYPTION_KEY = KEY
  seen = []
  handler = (_req, res) => sendJson(res, 200, HEALTH)
})
afterEach(() => {
  vi.unstubAllGlobals()
  server.closeAllConnections()
  if (prevKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = prevKey
})

const driver = (fingerprint?: string) =>
  ({
    config: {
      agent_url: origin,
      dns_mode: 'automatic',
      wildcard_domain: 'apps.example.com',
      edge_target: null,
      ...(fingerprint === undefined ? {} : { agent_fingerprint: fingerprint })
    },
    secret: sealSecret(TOKEN)
  }) as never

/** Runs `fn`, expects an AgentError, and checks no secret is anywhere in it. */
async function refusal(fn: () => Promise<unknown>): Promise<AgentError> {
  let caught: unknown
  try {
    await fn()
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(AgentError)
  const e = caught as AgentError
  for (const text of [e.message, JSON.stringify(e), String(e), e.stack ?? '']) {
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(CODE)
  }
  return e
}

const settle = () => new Promise((r) => setTimeout(r, 50))

describe('pinned agent calls', () => {
  it('pinned call succeeds with the matching fingerprint', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const h = await agentHealth(driver(PIN))
    expect(h.agent_version).toBe('0.2.6')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('GET')
    expect(seen[0].url).toBe('/v1/health')
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('accepts the colon form of the fingerprint in either case', async () => {
    const colon = new X509Certificate(CERT).fingerprint256
    const res = await pinnedFetch(
      new URL('/v1/health', origin),
      { method: 'GET', headers: {}, timeoutMs: 5000 },
      colon.toLowerCase()
    )
    expect(res.status).toBe(200)
    await res.body?.cancel()
  })

  it('mismatching fingerprint is PIN_MISMATCH and the server saw no request', async () => {
    const e = await refusal(() => agentHealth(driver(WRONG_PIN)))
    expect(e.code).toBe('PIN_MISMATCH')
    expect(e.status).toBe(0)
    await settle()
    expect(seen).toHaveLength(0)
  })

  it('a malformed fingerprint on the driver is refused, never ignored', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    await expect(agentHealth(driver('sha256:abc'))).rejects.toThrow(/fingerprint/)
    expect(fetchSpy).not.toHaveBeenCalled()
    await settle()
    expect(seen).toHaveLength(0)
  })

  it('a pin over plain http is refused', async () => {
    const e = await refusal(() =>
      pinnedFetch(
        new URL('http://127.0.0.1:1/v1/health'),
        { method: 'GET', headers: {}, timeoutMs: 1000 },
        PIN
      )
    )
    expect(e.code).toBe('PIN_NEEDS_HTTPS')
  })

  it('driver without a fingerprint keeps plain fetch', async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify(HEALTH), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    )
    vi.stubGlobal('fetch', fetchSpy)
    await agentHealth(driver())
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(0)
  })

  it('redirect still AGENT_REDIRECT', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: 'https://evil.example/' })
      res.end()
    }
    const e = await refusal(() => agentHealth(driver(PIN)))
    expect(e.code).toBe('AGENT_REDIRECT')
    expect(e.status).toBe(302)
  })

  it('timeout still AGENT_UNREACHABLE', async () => {
    handler = () => undefined // never answers
    const e = await refusal(() => agentHealth(driver(PIN), { timeoutMs: 200 }))
    expect(e.code).toBe('AGENT_UNREACHABLE')
    expect(e.message).toMatch(/did not answer health/)
  })

  it('a timeout while reading the body is AGENT_UNREACHABLE', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"api":1,')
    }
    const e = await refusal(() => agentHealth(driver(PIN), { timeoutMs: 300 }))
    expect(e.code).toBe('AGENT_UNREACHABLE')
    expect(e.status).toBe(200)
    expect(e.message).toMatch(/did not answer/)
  })

  it('an oversized answer is not read (AGENT_INCOMPATIBLE)', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(`{"pad":"${'x'.repeat(5 * 1024 * 1024)}"}`)
    }
    const e = await refusal(() => agentHealth(driver(PIN)))
    expect(e.code).toBe('AGENT_INCOMPATIBLE')
  })

  it('an agent refusal keeps its code and fields', async () => {
    handler = (_req, res) =>
      sendJson(res, 409, { code: 'STACK_OWNER_MISMATCH', fields: [{ field: 'a', code: 'b' }] })
    const { agentStack } = await import('../../../services/hub/docker/agent-client.js')
    const e = await refusal(() => agentStack(driver(PIN), 'efp-prod'))
    expect(e.code).toBe('STACK_OWNER_MISMATCH')
    expect(e.fields).toEqual([{ field: 'a', code: 'b' }])
  })
})

describe('enrolment over the pinned path', () => {
  it('reads enrol mode without a bearer', async () => {
    handler = (_req, res) => sendJson(res, 200, { mode: 'enrol', agent_version: '0.2.6' })
    const h = await agentEnrolHealth(origin, PIN)
    expect(h).toEqual({ mode: 'enrol', agent_version: '0.2.6' })
    expect(seen[0].headers.authorization).toBeUndefined()
  })

  it('a normal-mode agent (401 without a bearer) reads as normal', async () => {
    handler = (_req, res) => sendJson(res, 401, { code: 'UNAUTHORIZED' })
    expect((await agentEnrolHealth(origin, PIN)).mode).toBe('normal')
  })

  it('enrol health with the wrong pin is PIN_MISMATCH', async () => {
    const e = await refusal(() => agentEnrolHealth(origin, WRONG_PIN))
    expect(e.code).toBe('PIN_MISMATCH')
    await settle()
    expect(seen).toHaveLength(0)
  })

  it('sends the code, token and files once, without a bearer', async () => {
    handler = (_req, res) => sendJson(res, 200, { enrolled: true })
    await agentEnrol(origin, PIN, { code: CODE, token: TOKEN, files: { ca_bundle: 'x' } })
    expect(seen).toHaveLength(1)
    expect(seen[0].method).toBe('POST')
    expect(seen[0].url).toBe('/v1/enrol')
    expect(seen[0].headers.authorization).toBeUndefined()
    expect(JSON.parse(seen[0].body)).toEqual({
      code: CODE,
      token: TOKEN,
      files: { ca_bundle: 'x' }
    })
  })

  it.each([
    [403, 'ENROL_REFUSED'],
    [409, 'ALREADY_ENROLLED'],
    [400, 'TOKEN_WEAK'],
    [429, 'TOO_MANY_BAD_TOKENS']
  ])('an enrol answer %i is %s', async (status, code) => {
    handler = (_req, res) => sendJson(res, status, { error: 'x', code })
    const e = await refusal(() => agentEnrol(origin, PIN, { code: CODE, token: TOKEN }))
    expect(e.code).toBe(code)
    expect(e.status).toBe(status)
  })

  it('never enrols with the wrong pin, and the code never left', async () => {
    const e = await refusal(() => agentEnrol(origin, WRONG_PIN, { code: CODE, token: TOKEN }))
    expect(e.code).toBe('PIN_MISMATCH')
    await settle()
    expect(seen).toHaveLength(0)
  })
})
