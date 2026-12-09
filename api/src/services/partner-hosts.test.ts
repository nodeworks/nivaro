import { createHash } from 'node:crypto'
import { connect } from 'node:net'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner hosts from the database (nivaro_partner_hosts through services/partner/config.ts): the
// config read is faked here; `order` records when it ran against the (fake) tenant hook.
const pc = vi.hoisted(() => ({
  hosts: [] as Array<Record<string, unknown>>,
  workspaces: new Set<string>(),
  throws: false,
  coldPeek: false,
  calls: 0,
  order: [] as string[],
  updates: [] as Array<{ id: unknown; patch: Record<string, unknown> }>,
  forgets: 0
}))
vi.mock('./partner/config.js', () => {
  const activeHostnames = () => {
    const out = new Set<string>()
    for (const h of pc.hosts)
      if (
        h.status === 'active' &&
        h.workspaceId &&
        pc.workspaces.has(String(h.workspaceId).toLowerCase())
      )
        out.add(String(h.hostname).toLowerCase().trim())
    return out
  }
  return {
    partnerConfig: async () => {
      pc.calls++
      pc.order.push('config')
      if (pc.throws) throw new Error('database unavailable')
      return {
        workspaces: new Map([...pc.workspaces].map((id) => [id, { workspaceId: id }])),
        hosts: pc.hosts,
        views: new Map()
      }
    },
    // Sync peek: null = cache not warmed yet (the no-proof gate then reads once via
    // partnerActiveHosts); otherwise the active partner hostnames. Never touches pc.calls.
    partnerActiveHostsSync: () => (pc.coldPeek ? null : activeHostnames()),
    // Async read: counts as a config read (pc.calls) and throws when the database is unavailable,
    // so the gate must fail closed.
    partnerActiveHosts: async () => {
      pc.calls++
      pc.order.push('config')
      if (pc.throws) throw new Error('database unavailable')
      return activeHostnames()
    },
    forgetPartnerConfig: () => {
      pc.forgets++
    }
  }
})
vi.mock('../db/index.js', () => ({
  db: (table: string) => ({
    where: (cond: { id: unknown }) => ({
      update: async (patch: Record<string, unknown>) => {
        if (table !== 'nivaro_partner_hosts') throw new Error(`unexpected table ${table}`)
        pc.updates.push({ id: cond.id, patch })
        return pc.hosts.some((h) => h.id === cond.id) ? 1 : 0
      }
    })
  })
}))

import {
  allowPartnerRoutes,
  PARTNER_ALWAYS,
  PARTNER_API_PREFIX,
  PARTNER_EDGE_HOST_HEADER,
  PARTNER_HOST_HEADER,
  PARTNER_PROOF_HEADER,
  partnerHostEarlyGate,
  partnerHostGate,
  partnerHostLateGate,
  partnerHostOf,
  partnerHostsEnvWarning,
  partnerOrigin,
  partnerRawRequest,
  partnerRouteAllowed,
  resetPartnerHostsForTest,
  rotatePartnerHostProof,
  setStaticPartnerHostsForTest
} from './partner-hosts.js'

const PROOF = '7c1e9a4f0b2d58e3a6c9f1b0d4e7a2c5'
// The test-only static hosts (setStaticPartnerHostsForTest), judged by PROOF alone.
const STATIC_HOSTS = [
  { host: 'portal.test', workspace: 'ws-portal', routes: ['/api/portal/'] },
  { host: 'Partners.Example.com:8443', workspace: null, routes: ['/api/partner'] }
]
const useStatic = () => setStaticPartnerHostsForTest(STATIC_HOSTS, PROOF)
// The retired environment settings: ignored everywhere now.
const RETIRED_ENV = {
  PARTNER_HOSTS: JSON.stringify(STATIC_HOSTS),
  PARTNER_HOST_PROOF: PROOF
} as NodeJS.ProcessEnv

afterEach(() => resetPartnerHostsForTest())

describe('the retired PARTNER_HOSTS / PARTNER_HOST_PROOF settings', () => {
  it('say nothing when neither is set (or both are blank)', () => {
    expect(partnerHostsEnvWarning({})).toBeNull()
    expect(partnerHostsEnvWarning({ PARTNER_HOSTS: '  ', PARTNER_HOST_PROOF: '' })).toBeNull()
  })

  it('one boot warning when either is set: ignored, use Partner workspaces → Hosts', () => {
    for (const env of [
      RETIRED_ENV,
      { PARTNER_HOSTS: '[]' },
      { PARTNER_HOST_PROOF: 'x' },
      { ...RETIRED_ENV, CLOUD_META_DB_URL: 'postgres://meta' }
    ] as NodeJS.ProcessEnv[]) {
      const line = partnerHostsEnvWarning(env)
      expect(line, JSON.stringify(env)).toMatch(/ignored: use Partner workspaces → Hosts/)
    }
    expect(partnerHostsEnvWarning(RETIRED_ENV)).toMatch(/^PARTNER_HOSTS \/ PARTNER_HOST_PROOF are /)
    expect(partnerHostsEnvWarning({ PARTNER_HOSTS: '[]' })).toMatch(/^PARTNER_HOSTS is /)
    expect(partnerHostsEnvWarning({ PARTNER_HOST_PROOF: 'x' })).toMatch(/^PARTNER_HOST_PROOF is /)
  })

  it('name no host: the settings (in the passed env or in process.env) open nothing', () => {
    resetPartnerHostsForTest(RETIRED_ENV)
    // The env proof on the env host: a STRICT partner request (the database judges it), never a
    // host with routes, never internal.
    const host = partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))
    expect(host).toEqual({ host: 'portal.test', workspace: null, routes: [], strict: true })
    expect(partnerRouteAllowed(host as never, 'GET', '/api/portal/bids')).toBe(false)
    expect(partnerHostOf(fakeReq('portal.test'))).toBeNull()
    // process.env is not read either.
    const saved = { ...process.env }
    try {
      Object.assign(process.env, RETIRED_ENV)
      resetPartnerHostsForTest()
      expect(
        partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))
      ).toMatchObject({ strict: true, workspace: null })
    } finally {
      process.env = saved
    }
  })
})

describe('the test-only static hosts (setStaticPartnerHostsForTest)', () => {
  it('lowercases hosts, drops the port and a trailing dot, keeps usable routes', () => {
    setStaticPartnerHostsForTest(
      [
        { host: 'Portal.Test.:443' },
        { host: 'a.test', routes: ['/api/a/', 'api/b', 7 as never] },
        { host: '' }
      ],
      PROOF
    )
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toEqual({
      host: 'portal.test',
      workspace: null,
      routes: []
    })
    expect(partnerHostOf(fakeReq('a.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toEqual({
      host: 'a.test',
      workspace: null,
      routes: ['/api/a/']
    })
  })

  it('is cleared by resetPartnerHostsForTest()', () => {
    useStatic()
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))?.strict).toBe(
      undefined
    )
    resetPartnerHostsForTest()
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))?.strict).toBe(
      true
    )
  })
})

describe('origin (the public origin of mailed links)', () => {
  it('accepts https://<host>[:port] only, canonical; 443 is dropped', () => {
    expect(partnerOrigin('portal.test', undefined)).toBeUndefined()
    expect(partnerOrigin('portal.test', '')).toBeUndefined()
    expect(partnerOrigin('portal.test', 'https://portal.test')).toBe('https://portal.test')
    expect(partnerOrigin('portal.test', 'https://Portal.Test/')).toBe('https://portal.test')
    expect(partnerOrigin('portal.test', 'https://portal.test:8443')).toBe(
      'https://portal.test:8443'
    )
    expect(partnerOrigin('portal.test', 'https://portal.test:443')).toBe('https://portal.test')
    for (const bad of [
      'http://portal.test',
      'https://other.test',
      'https://portal.test.evil.test',
      'https://portal.test/reset',
      'https://portal.test/?x=1',
      'https://portal.test/#x',
      'https://portal.test?',
      'https://user:pw@portal.test',
      'https://portal.test :8443',
      'portal.test',
      '//portal.test',
      7
    ])
      expect(partnerOrigin('portal.test', bad), String(bad)).toBeNull()
  })

  it('a static host with an unusable origin is refused; a proof on it gets the strict policy', () => {
    setStaticPartnerHostsForTest(
      [
        { host: 'portal.test', routes: [], origin: 'https://portal.test:8443' },
        { host: 'bad.test', routes: [], origin: 'https://elsewhere.test' }
      ],
      PROOF
    )
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toEqual({
      host: 'portal.test',
      workspace: null,
      routes: [],
      origin: 'https://portal.test:8443'
    })
    expect(partnerHostOf(fakeReq('bad.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toMatchObject({
      strict: true
    })
  })
})

/** A request as partnerHostOf sees it. */
function fakeReq(hostname: string, headers: Record<string, string> = {}) {
  return { hostname, headers } as never
}

describe('partnerHostOf', () => {
  it('is null (internal) only when the proof header is absent', () => {
    useStatic()
    expect(partnerHostOf(fakeReq('portal.test'))).toBeNull()
  })

  it('no headers at all → internal (null, cached); the proof header present → the partner entry', () => {
    useStatic()
    const bare = { hostname: '', headers: {} } as { partnerHost?: unknown }
    expect(partnerHostOf(bare as never)).toBeNull()
    expect(bare.partnerHost).toBeNull()
    const withProof = {
      hostname: 'portal.test',
      headers: { host: 'portal.test', [PARTNER_PROOF_HEADER]: PROOF }
    } as { partnerHost?: unknown }
    const entry = { host: 'portal.test', workspace: 'ws-portal', routes: ['/api/portal/'] }
    expect(partnerHostOf(withProof as never)).toEqual(entry)
    expect(withProof.partnerHost).toEqual(entry)
  })

  it('a present but invalid proof header is a STRICT partner request, never internal', () => {
    useStatic()
    for (const value of ['q'.repeat(40), PROOF.slice(1), 'junk', '', ' ', ',', `junk,${PROOF}x`])
      expect(
        partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: value })),
        JSON.stringify(value)
      ).toMatchObject({ host: 'portal.test', workspace: null, routes: [], strict: true })
    // Duplicates as an array (some stacks) without the proof: strict too.
    expect(
      partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: ['junk', 'more'] as never }))
        ?.strict
    ).toBe(true)
  })

  it('duplicated proof headers: any element equal to the proof is the partner host', () => {
    useStatic()
    // Node joins duplicates as "a, b"; an edge that APPENDS leaves the client's value first.
    for (const value of [`junk, ${PROOF}`, `${PROOF},junk`, ` ${PROOF} `])
      expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: value }))).toEqual({
        host: 'portal.test',
        workspace: 'ws-portal',
        routes: ['/api/portal/']
      })
    expect(
      partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: ['junk', PROOF] as never }))
        ?.host
    ).toBe('portal.test')
  })

  it('a valid proof on an unknown host is a STRICT partner request, never internal', () => {
    useStatic()
    const host = partnerHostOf(fakeReq('intranet.test', { [PARTNER_PROOF_HEADER]: PROOF }))
    expect(host).toMatchObject({ workspace: null, routes: [], strict: true })
    expect(partnerRouteAllowed(host as never, 'GET', '/api/auth/me')).toBe(false)
    expect(partnerRouteAllowed(host as never, 'GET', '/api/version')).toBe(false)
  })

  it('matches ignoring port, case and a trailing dot, and caches the answer on the request', () => {
    useStatic()
    const req = fakeReq('PORTAL.test.:443', { [PARTNER_PROOF_HEADER]: PROOF }) as {
      partnerHost?: unknown
    }
    expect(partnerHostOf(req as never)?.host).toBe('portal.test')
    expect(req.partnerHost).toMatchObject({ host: 'portal.test', workspace: 'ws-portal' })
    expect(
      partnerHostOf(fakeReq('partners.example.com', { [PARTNER_PROOF_HEADER]: PROOF }))
    ).toEqual({ host: 'partners.example.com', workspace: null, routes: ['/api/partner'] })
  })

  it('with no env hosts, a proof header is still a STRICT partner request (the database judges it)', () => {
    resetPartnerHostsForTest({})
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toMatchObject({
      host: 'portal.test',
      workspace: null,
      routes: [],
      strict: true
    })
    expect(partnerHostOf(fakeReq('portal.test'))).toBeNull()
  })
})

describe('the edge host header (x-nivaro-partner-host)', () => {
  const API = 'efp-staging-api.example.com'
  const proof = { [PARTNER_PROOF_HEADER]: PROOF }

  it('with a valid proof picks the partner host, over req.hostname', () => {
    useStatic()
    expect(PARTNER_HOST_HEADER).toBe('x-nivaro-partner-host')
    expect(partnerHostOf(fakeReq(API, { ...proof, [PARTNER_HOST_HEADER]: 'portal.test' }))).toEqual(
      { host: 'portal.test', workspace: 'ws-portal', routes: ['/api/portal/'] }
    )
    // It wins even when req.hostname names ANOTHER partner host.
    expect(
      partnerHostOf(
        fakeReq('partners.example.com', { ...proof, [PARTNER_HOST_HEADER]: 'portal.test' })
      )?.host
    ).toBe('portal.test')
  })

  it('ignores port, case and a trailing dot like the configured hosts', () => {
    useStatic()
    for (const value of ['PORTAL.test', 'portal.test:443', 'Portal.Test.', ' portal.test.:8443 '])
      expect(
        partnerHostOf(fakeReq(API, { ...proof, [PARTNER_HOST_HEADER]: value })),
        value
      ).toMatchObject({ host: 'portal.test', workspace: 'ws-portal' })
    expect(
      partnerHostOf(fakeReq(API, { ...proof, [PARTNER_HOST_HEADER]: 'Partners.Example.com.' }))
        ?.host
    ).toBe('partners.example.com')
  })

  it('with a valid proof, an unknown, empty, garbage or duplicated value is STRICT, never internal', () => {
    useStatic()
    for (const value of [
      'intranet.test',
      API,
      '',
      ' ',
      '...',
      'portal.test, intranet.test',
      'intranet.test,portal.test',
      ['portal.test', 'portal.test'] as never
    ]) {
      const host = partnerHostOf(fakeReq('portal.test', { ...proof, [PARTNER_HOST_HEADER]: value }))
      expect(host, JSON.stringify(value)).toMatchObject({
        workspace: null,
        routes: [],
        strict: true
      })
      expect(partnerRouteAllowed(host as never, 'GET', '/api/auth/me')).toBe(false)
    }
  })

  it('without a proof the header is ignored entirely: internal', () => {
    useStatic()
    for (const hostname of [API, 'portal.test'])
      expect(partnerHostOf(fakeReq(hostname, { [PARTNER_HOST_HEADER]: 'portal.test' }))).toBeNull()
  })

  it('with an INVALID proof the header is not read (strict on req.hostname)', () => {
    useStatic()
    expect(
      partnerHostOf(
        fakeReq(API, { [PARTNER_PROOF_HEADER]: 'junk', [PARTNER_HOST_HEADER]: 'portal.test' })
      )
    ).toEqual({ host: API, workspace: null, routes: [], strict: true })
  })

  it('a valid proof without the header falls back to req.hostname as before', () => {
    useStatic()
    expect(partnerHostOf(fakeReq('portal.test', proof))?.host).toBe('portal.test')
    expect(partnerHostOf(fakeReq(API, proof))?.strict).toBe(true)
  })

  it('with no env settings it names only a database candidate: strict, on req.hostname', () => {
    // No env proof: the database judges the proof (late gate); until then the header is not
    // honoured, so the provisional strict entry carries req.hostname, never the header's name.
    resetPartnerHostsForTest({})
    expect(partnerHostOf(fakeReq(API, { ...proof, [PARTNER_HOST_HEADER]: 'portal.test' }))).toEqual(
      { host: API, workspace: null, routes: [], strict: true }
    )
    expect(partnerHostOf(fakeReq(API, { [PARTNER_HOST_HEADER]: 'portal.test' }))).toBeNull()
  })
})

describe('partnerRouteAllowed', () => {
  const host = { host: 'portal.test', workspace: null, routes: ['/api/portal/'] }

  it('allows the host routes (any method), ignoring the query', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/portal/bids?x=1')).toBe(true)
    expect(partnerRouteAllowed(host, 'PATCH', '/api/portal/bids/1')).toBe(true)
    expect(partnerRouteAllowed(host, 'GET', '/api/items/portal_bids')).toBe(false)
    expect(partnerRouteAllowed(host, 'GET', '/api/portalx')).toBe(false)
  })

  it('allows the always-list on every partner host, by method', () => {
    for (const r of PARTNER_ALWAYS)
      for (const m of r.methods) expect(partnerRouteAllowed(host, m, r.path), r.path).toBe(true)
    expect(partnerRouteAllowed(host, 'GET', '/api/auth/me')).toBe(true)
    expect(partnerRouteAllowed(host, 'HEAD', '/api/auth/me')).toBe(true)
    expect(partnerRouteAllowed(host, 'PATCH', '/api/auth/me')).toBe(false)
    expect(partnerRouteAllowed(host, 'PATCH', '/api/auth/me/last-page')).toBe(false)
    expect(partnerRouteAllowed(host, 'GET', '/api/auth/logout')).toBe(false)
    expect(partnerRouteAllowed(host, 'DELETE', '/api/version')).toBe(false)
    expect(partnerRouteAllowed(host, 'OPTIONS', '/api/auth/me')).toBe(false)
  })

  it('never allows anything else on the sign-in paths', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/auth/meX')).toBe(false)
    expect(partnerRouteAllowed(host, 'POST', '/api/two-factor/disable')).toBe(false)
    expect(partnerRouteAllowed(host, 'POST', '/api/auth/login/token')).toBe(false)
    expect(partnerRouteAllowed(host, 'POST', '/api/auth/email-code/send')).toBe(true)
    expect(partnerRouteAllowed(host, 'POST', '/api/auth/email-codes')).toBe(false)
  })

  it('never allows sockets or GraphQL, even when listed', () => {
    const wide = { ...host, routes: ['/socket.io', '/api/graphql', '/api/'] }
    expect(partnerRouteAllowed(wide, 'GET', '/socket.io/?EIO=4')).toBe(false)
    expect(partnerRouteAllowed(wide, 'POST', '/api/graphql')).toBe(false)
    expect(partnerRouteAllowed(wide, 'GET', '/api/graphql/stream')).toBe(false)
    expect(partnerRouteAllowed(wide, 'GET', '/api/graphql-ws')).toBe(false)
  })

  it('adds extension routes to every host, never to a strict one', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/ext/x')).toBe(false)
    allowPartnerRoutes(['/api/ext/', 'not-a-path'])
    expect(partnerRouteAllowed(host, 'GET', '/api/ext/x')).toBe(true)
    expect(partnerRouteAllowed({ ...host, routes: [] }, 'GET', '/api/ext/x')).toBe(true)
    expect(partnerRouteAllowed({ ...host, routes: [], strict: true }, 'GET', '/api/ext/x')).toBe(
      false
    )
  })
})

describe('partnerRawRequest (sockets and GraphQL over websocket, outside Fastify)', () => {
  it('refuses whenever the proof header is present, whatever the host; absent = internal', () => {
    useStatic()
    const raw = (headers: Record<string, unknown>) => ({ headers }) as never
    expect(partnerRawRequest(raw({ host: 'portal.test' }))).toBe(false)
    for (const value of ['x', '', `junk, ${PROOF}`, PROOF, ['junk', 'more']])
      expect(
        partnerRawRequest(raw({ host: 'portal.test', [PARTNER_PROOF_HEADER]: value })),
        JSON.stringify(value)
      ).toBe(true)
    expect(partnerRawRequest(raw({ host: 'intranet.test', [PARTNER_PROOF_HEADER]: PROOF }))).toBe(
      true
    )
    expect(
      partnerRawRequest(
        raw({
          host: 'api:3055',
          'x-forwarded-host': 'intranet.test, portal.test',
          [PARTNER_PROOF_HEADER]: PROOF
        })
      )
    ).toBe(true)
  })
})

describe('partnerHostGate (onRequest)', () => {
  async function app(trustProxy: boolean) {
    const f = Fastify({ trustProxy })
    f.addHook('onRequest', partnerHostGate)
    f.get('/api/portal/bids', async (req) => ({
      ok: 'portal',
      proofSeen: req.headers[PARTNER_PROOF_HEADER] ?? null,
      rawSeen: req.raw.rawHeaders.some((h) => h.toLowerCase() === PARTNER_PROOF_HEADER),
      hostHeaderSeen: req.raw.rawHeaders.some((h) => h.toLowerCase() === PARTNER_HOST_HEADER)
        ? true
        : (req.headers[PARTNER_HOST_HEADER] ?? null)
    }))
    f.get('/api/items/:collection', async () => ({ ok: 'items' }))
    f.get('/api/:anything/x', async () => ({ ok: 'generic' }))
    f.get('/api/auth/me', async () => ({ ok: 'me' }))
    f.patch('/api/auth/me', async () => ({ ok: 'patched' }))
    f.setNotFoundHandler(async (_req, reply) => reply.code(200).send('<html>spa</html>'))
    await f.ready()
    return f
  }
  const proof = { [PARTNER_PROOF_HEADER]: PROOF }

  it('answers 404 Not found for a route off the list on the partner host', async () => {
    useStatic()
    const f = await app(false)
    const items = await f.inject({
      url: '/api/items/x',
      headers: { host: 'portal.test', ...proof }
    })
    expect(items.statusCode).toBe(404)
    expect(items.json()).toEqual({ error: 'Not found' })
    const portal = await f.inject({
      url: '/api/portal/bids',
      headers: { host: 'portal.test', ...proof }
    })
    // Allowed — and the handler never sees the proof (headers or raw header list).
    expect(portal.json()).toEqual({
      ok: 'portal',
      proofSeen: null,
      rawSeen: false,
      hostHeaderSeen: null
    })
    expect(
      (await f.inject({ url: '/api/auth/me', headers: { host: 'portal.test', ...proof } })).json()
    ).toEqual({ ok: 'me' })
    const patch = await f.inject({
      method: 'PATCH',
      url: '/api/auth/me',
      headers: { host: 'portal.test', ...proof },
      payload: {}
    })
    expect(patch.statusCode).toBe(404)
    expect(patch.json()).toEqual({ error: 'Not found' })
    // An allowed-looking path that lands on a generic route pattern is refused too.
    const generic = await f.inject({
      url: '/api/portal/x',
      headers: { host: 'portal.test', ...proof }
    })
    expect(generic.statusCode).toBe(404)
    expect(generic.json()).toEqual({ error: 'Not found' })
    // The SPA fallback never answers there.
    const spa = await f.inject({ url: '/', headers: { host: 'portal.test', ...proof } })
    expect(spa.statusCode).toBe(404)
    expect(spa.json()).toEqual({ error: 'Not found' })
    await f.close()
  })

  /** A raw HTTP/1.1 GET with the given header lines (duplicates kept as sent). */
  async function rawGet(
    port: number,
    path: string,
    lines: string[]
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const sock = connect(port, '127.0.0.1')
      let data = ''
      sock.on('data', (c) => {
        data += c.toString()
      })
      sock.on('error', reject)
      sock.on('end', () => {
        const status = Number(data.split(' ')[1])
        resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4) })
      })
      sock.write(`GET ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\nConnection: close\r\n\r\n`)
    })
  }

  it('fails closed on duplicated or empty proof headers over a real socket', async () => {
    useStatic()
    const f = await app(false)
    await f.listen({ port: 0, host: '127.0.0.1' })
    const port = (f.server.address() as { port: number }).port
    const host = 'Host: portal.test'
    // Junk first, the proof appended (an edge that appends): partner, internal routes refused…
    const both = [host, `${PARTNER_PROOF_HEADER}: junk`, `${PARTNER_PROOF_HEADER}: ${PROOF}`]
    expect((await rawGet(port, '/api/items/x', both)).status).toBe(404)
    // …and the host's own route answers, without the proof reaching the handler.
    const listed = await rawGet(port, '/api/portal/bids', both)
    expect(listed.status).toBe(200)
    expect(listed.body).toContain('"proofSeen":null')
    expect(listed.body).toContain('"rawSeen":false')
    // Junk only, junk twice, empty: strict — nothing answers, never internal.
    for (const lines of [
      [host, `${PARTNER_PROOF_HEADER}: junk`],
      [host, `${PARTNER_PROOF_HEADER}: junk`, `${PARTNER_PROOF_HEADER}: more`],
      [host, `${PARTNER_PROOF_HEADER}:`]
    ]) {
      expect((await rawGet(port, '/api/items/x', lines)).status, lines.join(' | ')).toBe(404)
      expect((await rawGet(port, '/api/portal/bids', lines)).status, lines.join(' | ')).toBe(404)
    }
    // No proof header at all: internal.
    expect((await rawGet(port, '/api/items/x', [host])).status).toBe(200)
    await f.close()
  })

  it('treats the partner host name without the proof as internal', async () => {
    useStatic()
    const f = await app(true)
    const plain = await f.inject({ url: '/api/items/x', headers: { host: 'portal.test' } })
    expect(plain.json()).toEqual({ ok: 'items' })
    const forwarded = await f.inject({
      url: '/api/items/x',
      headers: { host: 'api:3055', 'x-forwarded-host': 'portal.test' }
    })
    expect(forwarded.json()).toEqual({ ok: 'items' })
    await f.close()
  })

  it('a valid proof never reaches an internal route, whatever the host says', async () => {
    useStatic()
    const f = await app(true)
    // An unknown host with the proof (also a spoofed X-Forwarded-Host naming an internal host):
    // strict — not even the sign-in list answers.
    for (const headers of [
      { host: 'intranet.test', ...proof },
      { host: 'portal.test', 'x-forwarded-host': 'intranet.test', ...proof }
    ]) {
      for (const url of ['/api/items/x', '/api/auth/me', '/api/portal/bids', '/']) {
        const res = await f.inject({ url, headers })
        expect(res.statusCode, `${url} ${JSON.stringify(headers)}`).toBe(404)
        expect(res.json()).toEqual({ error: 'Not found' })
      }
    }
    // The matching host (trusted X-Forwarded-Host, FQDN form): internal routes still refused.
    for (const headers of [
      { host: 'api:3055', 'x-forwarded-host': 'portal.test', ...proof },
      { host: 'portal.test.', ...proof }
    ]) {
      const res = await f.inject({ url: '/api/items/x', headers })
      expect(res.statusCode).toBe(404)
    }
    // The matching host via trusted X-Forwarded-Host and the FQDN form still get their list.
    const viaForward = await f.inject({
      url: '/api/portal/bids',
      headers: { host: 'api:3055', 'x-forwarded-host': 'portal.test', ...proof }
    })
    expect(viaForward.json()).toMatchObject({ ok: 'portal' })
    const fqdn = await f.inject({
      url: '/api/portal/bids',
      headers: { host: 'portal.test.', ...proof }
    })
    expect(fqdn.json()).toMatchObject({ ok: 'portal' })
    await f.close()
  })

  it('behind a proxy that rewrites X-Forwarded-Host, the edge host header picks the host', async () => {
    useStatic()
    const f = await app(true)
    // Traefik v3 overwrote X-Forwarded-Host with the API's own name; the edge said portal.test.
    const edge = {
      host: 'api:3055',
      'x-forwarded-host': 'efp-staging-api.example.com',
      [PARTNER_HOST_HEADER]: 'Portal.Test:443',
      ...proof
    }
    const listed = await f.inject({ url: '/api/portal/bids', headers: edge })
    expect(listed.statusCode).toBe(200)
    // Neither edge header reaches the handler.
    expect(listed.json()).toEqual({
      ok: 'portal',
      proofSeen: null,
      rawSeen: false,
      hostHeaderSeen: null
    })
    expect((await f.inject({ url: '/api/items/x', headers: edge })).statusCode).toBe(404)
    // Without the edge header the same request is strict (today's failure).
    const { [PARTNER_HOST_HEADER]: _drop, ...noHeader } = edge
    expect((await f.inject({ url: '/api/portal/bids', headers: noHeader })).statusCode).toBe(404)
    // A client's copy without the proof changes nothing: internal — and it is stripped too.
    const plain = await f.inject({
      url: '/api/items/x',
      headers: { host: 'api:3055', [PARTNER_HOST_HEADER]: 'portal.test' }
    })
    expect(plain.json()).toEqual({ ok: 'items' })
    const noProof = await f.inject({
      url: '/api/portal/bids',
      headers: { host: 'api:3055', [PARTNER_HOST_HEADER]: 'portal.test' }
    })
    expect(noProof.json()).toEqual({
      ok: 'portal',
      proofSeen: null,
      rawSeen: false,
      hostHeaderSeen: null
    })
    await f.close()
  })

  it('strips the edge headers even when the env settings are off', async () => {
    for (const env of [{}, RETIRED_ENV]) {
      resetPartnerHostsForTest(env as NodeJS.ProcessEnv)
      const f = await app(true)
      // No proof: internal, and a client's host headers never reach the handler.
      const res = await f.inject({
        url: '/api/portal/bids',
        headers: {
          host: 'portal.test',
          [PARTNER_HOST_HEADER]: 'portal.test',
          [PARTNER_EDGE_HOST_HEADER]: 'portal.test'
        }
      })
      expect(res.json(), JSON.stringify(env)).toEqual({
        ok: 'portal',
        proofSeen: null,
        rawSeen: false,
        hostHeaderSeen: null
      })
      // With a proof and no usable env proof, the database judges it (no row here): strict, 404 —
      // never internal (partner workspaces: a proof header is always a partner request).
      const withProof = { host: 'portal.test', [PARTNER_HOST_HEADER]: 'portal.test', ...proof }
      for (const url of ['/api/portal/bids', '/api/items/x', '/api/auth/me'])
        expect(
          (await f.inject({ url, headers: withProof })).statusCode,
          `${JSON.stringify(env)} ${url}`
        ).toBe(404)
      await f.close()
    }
  })

  it('fails closed on duplicated edge host headers over a real socket', async () => {
    useStatic()
    const f = await app(true)
    await f.listen({ port: 0, host: '127.0.0.1' })
    const port = (f.server.address() as { port: number }).port
    const base = [
      'Host: api:3055',
      'X-Forwarded-Host: api:3055',
      `${PARTNER_PROOF_HEADER}: ${PROOF}`
    ]
    // Two lines (an edge that appends to the client's copy), also in mixed case: strict.
    for (const dup of [
      [`${PARTNER_HOST_HEADER}: intranet.test`, `${PARTNER_HOST_HEADER}: portal.test`],
      [`${PARTNER_HOST_HEADER}: portal.test`, 'X-Nivaro-Partner-Host: portal.test'],
      ['X-NIVARO-PARTNER-HOST: intranet.test', 'X-Nivaro-Partner-Host: portal.test']
    ]) {
      const lines = [...base, ...dup]
      for (const url of ['/api/portal/bids', '/api/auth/me', '/api/items/x']) {
        const res = await rawGet(port, url, lines)
        expect(res.status, `${url} ${dup.join(' | ')}`).toBe(404)
        expect(res.body).toBe(JSON.stringify({ error: 'Not found' }))
      }
    }
    // One mixed-case line naming the host: it answers, and the handler never sees the header.
    const one = await rawGet(port, '/api/portal/bids', [
      ...base,
      'X-Nivaro-Partner-Host: Portal.Test'
    ])
    expect(one.status).toBe(200)
    expect(one.body).toContain('"proofSeen":null')
    expect(one.body).toContain('"rawSeen":false')
    expect(one.body).toContain('"hostHeaderSeen":null')
    await f.close()
  })
})

// ─── Partner hosts from the database ─────────────────────────────────────────

describe('partner hosts from the database (early + late gate)', () => {
  const DB_PROOF = 'b1f4e7a0c3d6928f5e1a4b7c0d3f6a92e5b8c1d4'
  const sha = (v: string) => createHash('sha256').update(v).digest('hex')
  const WS = '0a0b0c0d-0000-4000-8000-00000000beef'
  const row = (over: Record<string, unknown> = {}) => ({
    id: 7,
    workspaceId: WS,
    hostname: 'suppliers.example.test',
    origin: null,
    proofHash: sha(DB_PROOF),
    status: 'active',
    ...over
  })

  beforeEach(() => {
    pc.hosts = [row()]
    pc.workspaces = new Set([WS])
    pc.throws = false
    pc.coldPeek = false
    pc.calls = 0
    pc.order = []
    pc.updates = []
    pc.forgets = 0
  })

  /** The gates as server.ts registers them: early first; in cloud mode a (fake) tenant hook,
   *  then the late gate; otherwise the late gate right after the early one. */
  async function dbApp(opts: { tenantHook?: boolean; trustProxy?: boolean } = {}) {
    const f = Fastify({ trustProxy: opts.trustProxy ?? false })
    f.addHook('onRequest', partnerHostEarlyGate)
    if (opts.tenantHook)
      f.addHook('onRequest', async (req: FastifyRequest) => {
        pc.order.push('tenant')
        ;(req as { tenantSeen?: boolean }).tenantSeen = true
      })
    f.addHook('onRequest', partnerHostLateGate)
    const echo = async (req: FastifyRequest) => ({
      host: req.partnerHost ?? null,
      proofSeen: req.headers[PARTNER_PROOF_HEADER] ?? null,
      edgeSeen: req.headers[PARTNER_EDGE_HOST_HEADER] ?? null
    })
    f.get('/api/partner/records/:collection', echo)
    f.post('/api/partner/records/:collection', echo)
    f.get('/api/items/:collection', echo)
    f.get('/api/auth/me', echo)
    f.get('/socket.io/', echo)
    f.post('/api/graphql', echo)
    f.get('/api/version', echo)
    f.get('/api/partner/headers/:x', async (req: FastifyRequest) => {
      const raw = req.raw.rawHeaders.map((h) => h.toLowerCase())
      const edge = [PARTNER_PROOF_HEADER, PARTNER_HOST_HEADER, PARTNER_EDGE_HOST_HEADER]
      return {
        host: req.partnerHost ?? null,
        seen: edge.filter((h) => req.headers[h] !== undefined || raw.includes(h))
      }
    })
    f.setNotFoundHandler(async (_req, reply: FastifyReply) => reply.code(200).send('spa'))
    await f.ready()
    return f
  }
  const onDbHost = (extra: Record<string, string> = {}) => ({
    host: 'suppliers.example.test',
    [PARTNER_PROOF_HEADER]: DB_PROOF,
    ...extra
  })

  it('exports the partner API prefix, allowed on every non-strict partner host (any method)', () => {
    expect(PARTNER_API_PREFIX).toBe('/api/partner/')
    const host = { host: 'x.test', workspace: 'w', routes: [] }
    expect(partnerRouteAllowed(host, 'GET', '/api/partner/records/x')).toBe(true)
    expect(partnerRouteAllowed(host, 'DELETE', '/api/partner/records/x/1')).toBe(true)
    expect(partnerRouteAllowed(host, 'GET', '/api/partner')).toBe(false)
    expect(partnerRouteAllowed(host, 'GET', '/api/partnerx/a')).toBe(false)
    expect(partnerRouteAllowed({ ...host, strict: true }, 'GET', '/api/partner/records/x')).toBe(
      false
    )
  })

  it('an active host with the right proof is a partner request pinned to its workspace', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    const res = await f.inject({ url: '/api/partner/records/quotes', headers: onDbHost() })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      host: { host: 'suppliers.example.test', workspace: WS, routes: [] },
      proofSeen: null,
      edgeSeen: null
    })
    // Case, port and a trailing dot are ignored; duplicates with the proof among them match.
    const dup = await f.inject({
      url: '/api/partner/records/quotes',
      headers: { host: 'Suppliers.Example.Test.:443', [PARTNER_PROOF_HEADER]: `junk, ${DB_PROOF}` }
    })
    expect(dup.json().host).toMatchObject({ workspace: WS })
    // A stored origin is the link origin.
    pc.hosts = [row({ origin: 'https://suppliers.example.test:8443' })]
    const withOrigin = await f.inject({ url: '/api/partner/records/q', headers: onDbHost() })
    expect(withOrigin.json().host.origin).toBe('https://suppliers.example.test:8443')
    await f.close()
  })

  it('the edge host header picks a DB host when ITS proof matches, behind a proxy that renamed the host', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp({ trustProxy: true })
    // The edge set the host header and the proof; a proxy in between rewrote X-Forwarded-Host
    // to the API's own name, so req.hostname is NOT the partner host.
    const viaEdge = {
      host: 'api:3055',
      'x-forwarded-host': 'efp-api.example.test',
      [PARTNER_HOST_HEADER]: 'Suppliers.Example.Test:443',
      [PARTNER_PROOF_HEADER]: DB_PROOF
    }
    const ok = await f.inject({ url: '/api/partner/headers/x', headers: viaEdge })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({
      host: { host: 'suppliers.example.test', workspace: WS, routes: [] },
      seen: []
    })
    expect((await f.inject({ url: '/api/items/x', headers: viaEdge })).statusCode).toBe(404)
    // Without the header the proxy's name is no partner host: strict.
    const { [PARTNER_HOST_HEADER]: _h, ...noHeader } = viaEdge
    const bare = await f.inject({ url: '/api/partner/headers/x', headers: noHeader })
    expect(bare.statusCode).toBe(404)
    // A second host with its own proof. Control: on its own name, with no header, it answers.
    const OTHER = 'o'.repeat(40)
    pc.hosts = [row(), row({ id: 8, hostname: 'other.example.test', proofHash: sha(OTHER) })]
    const other = await f.inject({
      url: '/api/partner/headers/x',
      headers: {
        ...noHeader,
        'x-forwarded-host': 'other.example.test',
        [PARTNER_PROOF_HEADER]: OTHER
      }
    })
    expect(other.json().host).toMatchObject({ host: 'other.example.test', workspace: WS })
    // The header without a valid proof FOR THE HOST IT NAMES: strict, whatever req.hostname says.
    for (const headers of [
      { ...viaEdge, [PARTNER_PROOF_HEADER]: 'w'.repeat(40) },
      // Another host's proof arriving on that host's name: the header wins, so the named host's
      // own proof is what must match.
      { ...viaEdge, 'x-forwarded-host': 'other.example.test', [PARTNER_PROOF_HEADER]: OTHER },
      { ...viaEdge, [PARTNER_PROOF_HEADER]: '' }
    ]) {
      const res = await f.inject({ url: '/api/partner/headers/x', headers })
      expect(res.statusCode, JSON.stringify(headers)).toBe(404)
      expect(res.json()).toEqual({ error: 'Not found' })
    }
    // The env proof does not prove a database host the header names.
    useStatic()
    const envProof = await f.inject({
      url: '/api/partner/headers/x',
      headers: { ...viaEdge, [PARTNER_PROOF_HEADER]: PROOF }
    })
    expect(envProof.statusCode).toBe(404)
    // No proof at all: internal; the header is ignored and never reaches the handler.
    resetPartnerHostsForTest({})
    const { [PARTNER_PROOF_HEADER]: _p, ...noProof } = viaEdge
    const plain = await f.inject({ url: '/api/partner/headers/x', headers: noProof })
    expect(plain.json()).toEqual({ host: null, seen: [] })
    await f.close()
  })

  it('an unproven edge host header is ignored (strict on req.hostname) and stripped', async () => {
    resetPartnerHostsForTest({})
    const sent: { code?: number; body?: unknown } = {}
    const reply = {
      sent: false,
      code(c: number) {
        sent.code = c
        return this
      },
      header() {
        return this
      },
      send(b: unknown) {
        sent.body = b
        this.sent = true
        return this
      }
    }
    const req = {
      hostname: 'efp-api.example.test',
      method: 'GET',
      url: '/api/partner/records/x',
      routeOptions: { url: '/api/partner/records/:collection' },
      is404: false,
      headers: {
        host: 'efp-api.example.test',
        [PARTNER_HOST_HEADER]: 'suppliers.example.test',
        [PARTNER_PROOF_HEADER]: 'w'.repeat(40)
      } as Record<string, string>,
      raw: {
        rawHeaders: [
          'Host',
          'efp-api.example.test',
          'X-Nivaro-Partner-Host',
          'suppliers.example.test',
          'X-Nivaro-Partner-Proof',
          'w'.repeat(40)
        ]
      }
    } as unknown as FastifyRequest
    await partnerHostGate(req, reply as unknown as FastifyReply)
    expect(sent.code).toBe(404)
    expect(sent.body).toEqual({ error: 'Not found' })
    // Never the named host's entry: the request is reported on its own name, strict.
    expect(req.partnerHost).toEqual({
      host: 'efp-api.example.test',
      workspace: null,
      routes: [],
      strict: true
    })
    expect(req.headers[PARTNER_HOST_HEADER]).toBeUndefined()
    expect(req.headers[PARTNER_PROOF_HEADER]).toBeUndefined()
    expect(req.raw.rawHeaders).toEqual(['Host', 'efp-api.example.test'])
  })

  it('/api/partner/* answers on a DB host; internal routes, sockets, GraphQL and the SPA never do', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    expect(
      (
        await f.inject({
          method: 'POST',
          url: '/api/partner/records/quotes',
          headers: onDbHost(),
          payload: {}
        })
      ).statusCode
    ).toBe(200)
    expect((await f.inject({ url: '/api/auth/me', headers: onDbHost() })).statusCode).toBe(200)
    for (const [method, url] of [
      ['GET', '/api/items/x'],
      ['HEAD', '/api/items/x'],
      ['GET', '/api/items/x/'],
      ['GET', '/api/%69tems/x'],
      ['GET', '/api/partner'],
      ['GET', '/socket.io/?EIO=4&transport=polling'],
      ['POST', '/api/graphql'],
      ['GET', '/'],
      ['GET', '/api/no-such-route']
    ]) {
      const res = await f.inject({ method: method as never, url, headers: onDbHost() })
      expect(res.statusCode, `${method} ${url}`).toBe(404)
      if (method !== 'HEAD') expect(res.json(), url).toEqual({ error: 'Not found' })
    }
    await f.close()
  })

  it('a wrong proof, or a pending / disabled host, or a host of no partner workspace is STRICT: nothing answers', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    const cases: Array<[string, () => void, Record<string, string>]> = [
      ['wrong proof', () => {}, onDbHost({ [PARTNER_PROOF_HEADER]: 'w'.repeat(40) })],
      ['empty proof', () => {}, onDbHost({ [PARTNER_PROOF_HEADER]: '' })],
      ['pending', () => (pc.hosts = [row({ status: 'pending' })]), onDbHost()],
      ['disabled', () => (pc.hosts = [row({ status: 'disabled' })]), onDbHost()],
      ['no hash', () => (pc.hosts = [row({ proofHash: null })]), onDbHost()],
      ['bad hash', () => (pc.hosts = [row({ proofHash: 'zz' })]), onDbHost()],
      ['no workspace', () => (pc.workspaces = new Set()), onDbHost()],
      ['bad origin', () => (pc.hosts = [row({ origin: 'https://elsewhere.test' })]), onDbHost()],
      ['other host', () => {}, { host: 'intranet.test', [PARTNER_PROOF_HEADER]: DB_PROOF }]
    ]
    for (const [label, arrange, headers] of cases) {
      pc.hosts = [row()]
      pc.workspaces = new Set([WS])
      arrange()
      for (const url of ['/api/partner/records/q', '/api/auth/me', '/api/items/x', '/']) {
        const res = await f.inject({ url, headers })
        expect(res.statusCode, `${label} ${url}`).toBe(404)
        expect(res.json(), `${label} ${url}`).toEqual({ error: 'Not found' })
      }
    }
    await f.close()
  })

  it('a config read that fails answers 404 (fail closed)', async () => {
    resetPartnerHostsForTest({})
    pc.throws = true
    const f = await dbApp()
    for (const url of ['/api/partner/records/q', '/api/auth/me']) {
      const res = await f.inject({ url, headers: onDbHost() })
      expect(res.statusCode, url).toBe(404)
      expect(res.json()).toEqual({ error: 'Not found' })
    }
    // Internal requests never read the partner config and keep working.
    pc.calls = 0
    const internal = await f.inject({ url: '/api/items/x', headers: { host: 'intranet.test' } })
    expect(internal.statusCode).toBe(200)
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('a path off the candidate list is refused by the early gate without reading the config', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    expect((await f.inject({ url: '/api/items/x', headers: onDbHost() })).statusCode).toBe(404)
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('until the late gate runs, the request is a provisional STRICT partner request', async () => {
    resetPartnerHostsForTest({})
    const f = Fastify()
    f.addHook('onRequest', partnerHostEarlyGate)
    f.get('/api/partner/records/:c', async (req) => ({
      host: partnerHostOf(req),
      again: partnerHostOf(req)
    }))
    await f.ready()
    const res = await f.inject({ url: '/api/partner/records/q', headers: onDbHost() })
    expect(res.json().host).toMatchObject({ strict: true, workspace: null })
    expect(res.json().again).toMatchObject({ strict: true })
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('the retired env settings never override a database host: its own proof decides', async () => {
    resetPartnerHostsForTest(RETIRED_ENV)
    pc.hosts = [row({ hostname: 'portal.test' })]
    const f = await dbApp()
    // The old env proof on that host: not the database host's proof → strict.
    const envProof = await f.inject({
      url: '/api/partner/records/q',
      headers: { host: 'portal.test', [PARTNER_PROOF_HEADER]: PROOF }
    })
    expect(envProof.statusCode).toBe(404)
    // The database host's own proof opens it.
    const dbProof = await f.inject({
      url: '/api/partner/records/q',
      headers: { host: 'portal.test', [PARTNER_PROOF_HEADER]: DB_PROOF }
    })
    expect(dbProof.statusCode).toBe(200)
    expect(dbProof.json().host).toMatchObject({ workspace: WS })
    await f.close()
  })

  it('cloud: the Worker header + proof are judged after the tenant hook', async () => {
    resetPartnerHostsForTest({ CLOUD_META_DB_URL: 'postgres://meta' })
    const f = await dbApp({ tenantHook: true })
    const res = await f.inject({
      url: '/api/partner/records/q',
      headers: {
        host: 'acme.nivaro.test',
        'x-tenant-host': 'acme.nivaro.test',
        [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test',
        [PARTNER_PROOF_HEADER]: DB_PROOF
      }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      host: { host: 'suppliers.example.test', workspace: WS, routes: [] },
      proofSeen: null,
      edgeSeen: null
    })
    expect(pc.order).toEqual(['tenant', 'config'])
    // The Worker's partner header without the proof (or with a wrong one): strict.
    for (const proof of [undefined, 'nope'.repeat(10)]) {
      const r = await f.inject({
        url: '/api/partner/records/q',
        headers: {
          host: 'acme.nivaro.test',
          [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test',
          ...(proof ? { [PARTNER_PROOF_HEADER]: proof } : {})
        }
      })
      expect(r.statusCode, String(proof)).toBe(404)
    }
    // In cloud the request Host never names the partner host: only the Worker header does.
    const byHost = await f.inject({
      url: '/api/partner/records/q',
      headers: { host: 'suppliers.example.test', [PARTNER_PROOF_HEADER]: DB_PROOF }
    })
    expect(byHost.statusCode).toBe(404)
    await f.close()
  })

  it('cloud with EDGE_AUTH_SECRET: partner headers that did not come through the edge are STRICT (404), never internal', async () => {
    const EDGE = 'edge-secret-0123456789abcdef0123456789'
    resetPartnerHostsForTest({ CLOUD_META_DB_URL: 'postgres://meta', EDGE_AUTH_SECRET: EDGE })
    const f = await dbApp({ tenantHook: true })
    const headers = {
      host: 'acme.nivaro.test',
      [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test',
      [PARTNER_PROOF_HEADER]: DB_PROOF
    }
    // Both partner headers, the Worker header alone, or the proof alone: each failing the edge
    // check (wrong or missing X-Edge-Auth) gets the strict entry, on internal and partner paths.
    const variants: Array<Record<string, string>> = [
      headers,
      { host: 'acme.nivaro.test', [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test' },
      { host: 'acme.nivaro.test', [PARTNER_PROOF_HEADER]: DB_PROOF }
    ]
    for (const h of variants)
      for (const edge of [{ 'x-edge-auth': 'wrong' }, {}])
        for (const url of ['/api/items/x', '/api/partner/records/q', '/api/auth/me']) {
          const r = await f.inject({ url, headers: { ...h, ...edge } })
          expect(r.statusCode, `${url} ${JSON.stringify(h)} ${JSON.stringify(edge)}`).toBe(404)
        }
    expect(pc.calls).toBe(0)
    // No partner header at all: internal, whatever X-Edge-Auth says (tenant.ts refuses it).
    const plain = await f.inject({
      url: '/api/items/x',
      headers: { host: 'acme.nivaro.test', 'x-edge-auth': 'wrong' }
    })
    expect(plain.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    const through = await f.inject({
      url: '/api/partner/records/q',
      headers: { ...headers, 'x-edge-auth': EDGE }
    })
    expect(through.json().host).toMatchObject({ workspace: WS })
    await f.close()
  })

  it("cloud: the edge check is tenant.ts's rule (lib/edge-auth.ts) (untrimmed EDGE_AUTH_SECRET, read per request)", async () => {
    const { cloudEdgeAuthPasses } = await import('../lib/edge-auth.js')
    const headers = {
      host: 'acme.nivaro.test',
      [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test',
      [PARTNER_PROOF_HEADER]: DB_PROOF
    }
    // A secret with surrounding spaces: tenant.ts compares it as is, so must the partner gate.
    const SPACED = '  edge-secret-0123456789abcdef  '
    const env = { CLOUD_META_DB_URL: 'postgres://meta', EDGE_AUTH_SECRET: SPACED }
    resetPartnerHostsForTest(env)
    let f = await dbApp({ tenantHook: true })
    for (const got of [SPACED, SPACED.trim()]) {
      const r = await f.inject({
        url: '/api/partner/records/q',
        headers: { ...headers, 'x-edge-auth': got }
      })
      const tenantSays = cloudEdgeAuthPasses({ 'x-edge-auth': got }, env)
      expect(r.statusCode === 200 && !!r.json().host?.workspace, JSON.stringify(got)).toBe(
        tenantSays
      )
      // The trimmed secret is not the secret: the partner headers are strict, the gate's 404.
      if (got === SPACED.trim()) {
        expect(tenantSays).toBe(false)
        expect(r.statusCode).toBe(404)
      }
    }
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': SPACED }, env)).toBe(true)
    await f.close()
    // A whitespace-only secret is still a secret to tenant.ts: a request without it is not
    // from the edge, so its partner headers are strict, never a database host.
    const blank = { CLOUD_META_DB_URL: 'postgres://meta', EDGE_AUTH_SECRET: '   ' }
    expect(cloudEdgeAuthPasses({}, blank)).toBe(false)
    resetPartnerHostsForTest(blank)
    f = await dbApp({ tenantHook: true })
    const r = await f.inject({ url: '/api/partner/records/q', headers })
    expect(r.statusCode).toBe(404)
    // The secret is read per request, like tenant.ts: a change applies without a reset.
    const live = { CLOUD_META_DB_URL: 'postgres://meta' } as NodeJS.ProcessEnv
    resetPartnerHostsForTest(live)
    await f.close()
    f = await dbApp({ tenantHook: true })
    expect((await f.inject({ url: '/api/partner/records/q', headers })).statusCode).toBe(200)
    live.EDGE_AUTH_SECRET = 'edge-secret-0123456789abcdef0123456789'
    expect((await f.inject({ url: '/api/partner/records/q', headers })).statusCode).toBe(404)
    await f.close()
  })

  it('self-hosted: a client-sent x-tenant-partner-host is dropped and means nothing', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    const res = await f.inject({
      url: '/api/items/x',
      headers: { host: 'intranet.test', [PARTNER_EDGE_HOST_HEADER]: 'suppliers.example.test' }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('self-hosted: no proof on an ACTIVE partner host is refused (404), never the internal app (F1)', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    // No proof header at all, Host = the configured active partner host. This used to serve the
    // internal app; now every path 404s — the vendor origin must never expose internal routes.
    for (const url of ['/api/items/x', '/api/auth/me', '/api/partner/records/q', '/']) {
      const res = await f.inject({ url, headers: { host: 'suppliers.example.test' } })
      expect(res.statusCode, url).toBe(404)
      expect(res.json(), url).toEqual({ error: 'Not found' })
    }
    // The synchronous cache peek decides it — no per-request config read.
    expect(pc.calls).toBe(0)
    // Case, port and a trailing dot are ignored like everywhere else.
    expect(
      (await f.inject({ url: '/api/items/x', headers: { host: 'Suppliers.Example.Test.:443' } }))
        .statusCode
    ).toBe(404)
    await f.close()
  })

  it('self-hosted: no proof on a NON-partner host stays internal (unchanged)', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    const res = await f.inject({ url: '/api/items/x', headers: { host: 'intranet.test' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('self-hosted: no proof on a pending/disabled host, or one of no workspace, stays internal', async () => {
    resetPartnerHostsForTest({})
    const f = await dbApp()
    for (const arrange of [
      () => (pc.hosts = [row({ status: 'pending' })]),
      () => (pc.hosts = [row({ status: 'disabled' })]),
      () => (pc.workspaces = new Set())
    ]) {
      pc.hosts = [row()]
      pc.workspaces = new Set([WS])
      arrange()
      const res = await f.inject({
        url: '/api/items/x',
        headers: { host: 'suppliers.example.test' }
      })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    }
    await f.close()
  })

  it('self-hosted: a cold cache reads the config once and refuses a partner host (fail closed)', async () => {
    resetPartnerHostsForTest({})
    pc.coldPeek = true
    const f = await dbApp()
    // Nothing cached yet: the gate reads the config once (pc.calls) and, finding an active partner
    // host, refuses — it never serves the internal app while "not warmed".
    const res = await f.inject({ url: '/api/items/x', headers: { host: 'suppliers.example.test' } })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'Not found' })
    expect(pc.calls).toBe(1)
    // A non-partner host on a cold cache reads once too, then serves internally.
    pc.calls = 0
    const internal = await f.inject({ url: '/api/items/x', headers: { host: 'intranet.test' } })
    expect(internal.statusCode).toBe(200)
    expect(internal.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    expect(pc.calls).toBe(1)
    await f.close()
  })

  it('self-hosted: a cold cache whose config read FAILS serves internally (no all-internal 404)', async () => {
    resetPartnerHostsForTest({})
    pc.coldPeek = true
    pc.throws = true
    const f = await dbApp()
    // Cold process + database error: the Host cannot be confirmed a partner host, so it is served
    // internally (pre-F1 behaviour) rather than refused. Refusing here would 404 every self-hosted
    // no-proof request during a partner-config blip — a self-inflicted outage. A warm cache never
    // reaches this path (the sync peek serves the last good set), and a real partner host carries
    // the edge's proof.
    const res = await f.inject({ url: '/api/items/x', headers: { host: 'suppliers.example.test' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    await f.close()
  })

  it('cloud: the self-hosted no-proof host check never fires (edge-auth owns it)', async () => {
    resetPartnerHostsForTest({ CLOUD_META_DB_URL: 'postgres://meta' })
    const f = await dbApp({ tenantHook: true })
    // In cloud the Host is the tenant's, never the partner host; a no-proof request is internal
    // (tenant.ts's edge-auth gate, not this check, refuses forged ones). No config read here.
    const res = await f.inject({ url: '/api/items/x', headers: { host: 'suppliers.example.test' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ host: null, proofSeen: null, edgeSeen: null })
    expect(pc.calls).toBe(0)
    await f.close()
  })

  it('partnerRawRequest refuses a proof header with no env, and the Worker header in cloud', () => {
    const raw = (headers: Record<string, unknown>) => ({ headers }) as never
    resetPartnerHostsForTest({})
    expect(partnerRawRequest(raw({ host: 'a.test', [PARTNER_PROOF_HEADER]: 'x' }))).toBe(true)
    expect(partnerRawRequest(raw({ host: 'a.test', [PARTNER_EDGE_HOST_HEADER]: 'p.test' }))).toBe(
      false
    )
    resetPartnerHostsForTest({ CLOUD_META_DB_URL: 'postgres://meta' })
    expect(partnerRawRequest(raw({ host: 'a.test', [PARTNER_EDGE_HOST_HEADER]: 'p.test' }))).toBe(
      true
    )
    expect(partnerRawRequest(raw({ host: 'a.test' }))).toBe(false)
  })

  it('partnerHostGate (both gates in one hook) still works for a single-hook server', async () => {
    resetPartnerHostsForTest({})
    const f = Fastify()
    f.addHook('onRequest', partnerHostGate)
    f.get('/api/partner/records/:c', async (req) => ({ host: req.partnerHost }))
    f.get('/api/items/:c', async () => ({ ok: true }))
    await f.ready()
    expect(
      (await f.inject({ url: '/api/partner/records/q', headers: onDbHost() })).json().host
    ).toMatchObject({ workspace: WS })
    expect((await f.inject({ url: '/api/items/q', headers: onDbHost() })).statusCode).toBe(404)
    await f.close()
  })

  it('rotatePartnerHostProof stores only the SHA-256 and returns the proof once', async () => {
    const proof = await rotatePartnerHostProof(7)
    expect(proof).toMatch(/^[0-9a-f]{64}$/)
    expect(pc.updates).toEqual([
      { id: 7, patch: { proof_hash: sha(proof), updated_at: expect.any(Date) } }
    ])
    expect(JSON.stringify(pc.updates)).not.toContain(proof)
    expect(pc.forgets).toBe(1)
    const again = await rotatePartnerHostProof(7)
    expect(again).not.toBe(proof)
    await expect(rotatePartnerHostProof(999)).rejects.toThrow()
  })
})
