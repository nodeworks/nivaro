import { connect } from 'node:net'
import Fastify from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import {
  allowPartnerRoutes,
  loadPartnerHosts,
  PARTNER_ALWAYS,
  PARTNER_HOST_HEADER,
  PARTNER_PROOF_HEADER,
  partnerHostGate,
  partnerHostOf,
  partnerHostsProblem,
  partnerOrigin,
  partnerRawRequest,
  partnerRouteAllowed,
  resetPartnerHostsForTest
} from './partner-hosts.js'

const PROOF = '7c1e9a4f0b2d58e3a6c9f1b0d4e7a2c5'
const HOSTS = JSON.stringify([
  { host: 'portal.test', workspace: 'ws-portal', routes: ['/api/portal/'] },
  { host: 'Partners.Example.com:8443', workspace: null, routes: ['/api/partner'] }
])
const ENV = { PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: PROOF } as NodeJS.ProcessEnv

afterEach(() => resetPartnerHostsForTest())

describe('loadPartnerHosts', () => {
  it('is empty with nothing set', () => {
    expect(loadPartnerHosts({})).toEqual([])
  })

  it('is empty without a proof, or with a short or weak one', () => {
    expect(loadPartnerHosts({ PARTNER_HOSTS: HOSTS })).toEqual([])
    for (const weak of [
      'short',
      PROOF.slice(0, 31),
      'a'.repeat(32),
      'abcabcabcabcabcabcabcabcabcabcabcabc',
      'change_this_to_a_long_random_string_minimum_32_chars'
    ])
      expect(loadPartnerHosts({ PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: weak }), weak).toEqual([])
    expect(
      partnerHostsProblem({ PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: 'a'.repeat(32) })
    ).toMatch(/weak/)
  })

  it('is empty in cloud mode and on a Hub shared deployment', () => {
    expect(loadPartnerHosts({ ...ENV, CLOUD_META_DB_URL: 'postgres://meta' })).toEqual([])
    expect(loadPartnerHosts({ ...ENV, HUB_SHARED_DEPLOYMENT: 'shared-1' })).toEqual([])
  })

  it('is empty when PARTNER_HOSTS is not a JSON array', () => {
    expect(loadPartnerHosts({ ...ENV, PARTNER_HOSTS: '{nope' })).toEqual([])
    expect(loadPartnerHosts({ ...ENV, PARTNER_HOSTS: '{"host":"a.test"}' })).toEqual([])
  })

  it('parses two hosts, lowercased, without the port or a trailing dot', () => {
    expect(loadPartnerHosts(ENV)).toEqual([
      { host: 'portal.test', workspace: 'ws-portal', routes: ['/api/portal/'] },
      { host: 'partners.example.com', workspace: null, routes: ['/api/partner'] }
    ])
    expect(
      loadPartnerHosts({ ...ENV, PARTNER_HOSTS: '[{"host":"Portal.Test.:443"}]' })[0].host
    ).toBe('portal.test')
  })

  it('drops an entry with no host and route entries that are not paths', () => {
    const env = {
      ...ENV,
      PARTNER_HOSTS: JSON.stringify([
        { workspace: null, routes: [] },
        { host: 'a.test', routes: ['/api/a/', 'api/b', 7] }
      ])
    }
    expect(loadPartnerHosts(env)).toEqual([
      { host: 'a.test', workspace: null, routes: ['/api/a/'] }
    ])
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

  it('an entry with an unusable origin is refused, with a boot warning; a good one is kept', () => {
    const env = {
      ...ENV,
      PARTNER_HOSTS: JSON.stringify([
        { host: 'portal.test', routes: [], origin: 'https://portal.test:8443' },
        { host: 'bad.test', routes: [], origin: 'https://elsewhere.test' }
      ])
    }
    expect(loadPartnerHosts(env)).toEqual([
      { host: 'portal.test', workspace: null, routes: [], origin: 'https://portal.test:8443' }
    ])
    expect(partnerHostsProblem(env)).toMatch(/unusable origin.*bad\.test/)
    // A proof on the refused host gets the strict policy (nothing answers).
    resetPartnerHostsForTest(env)
    expect(partnerHostOf(fakeReq('bad.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toMatchObject({
      strict: true
    })
    expect(
      partnerHostsProblem({ ...ENV, PARTNER_HOSTS: JSON.stringify([{ host: 'portal.test' }]) })
    ).toBeNull()
  })

  it('warns at boot when several hosts share one proof: the edge must overwrite the host header', () => {
    expect(partnerHostsProblem(ENV)).toMatch(
      /2 hosts sharing ONE proof.*x-nivaro-partner-host.*MUST set it itself and overwrite.*per-host proofs are not supported/
    )
    // Beside a refused entry, both lines.
    const env = {
      ...ENV,
      PARTNER_HOSTS: JSON.stringify([
        { host: 'a.test' },
        { host: 'b.test' },
        { host: 'bad.test', origin: 'https://elsewhere.test' }
      ])
    }
    expect(partnerHostsProblem(env)).toMatch(
      /unusable origin.*bad\.test.*; PARTNER_HOSTS names 2 hosts/
    )
  })
})

/** A request as partnerHostOf sees it. */
function fakeReq(hostname: string, headers: Record<string, string> = {}) {
  return { hostname, headers } as never
}

describe('partnerHostOf', () => {
  it('is null (internal) only when the proof header is absent', () => {
    resetPartnerHostsForTest(ENV)
    expect(partnerHostOf(fakeReq('portal.test'))).toBeNull()
  })

  it('a present but invalid proof header is a STRICT partner request, never internal', () => {
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
    const host = partnerHostOf(fakeReq('intranet.test', { [PARTNER_PROOF_HEADER]: PROOF }))
    expect(host).toMatchObject({ workspace: null, routes: [], strict: true })
    expect(partnerRouteAllowed(host as never, 'GET', '/api/auth/me')).toBe(false)
    expect(partnerRouteAllowed(host as never, 'GET', '/api/version')).toBe(false)
  })

  it('a valid proof with a broken PARTNER_HOSTS is still refused everywhere', () => {
    resetPartnerHostsForTest({ ...ENV, PARTNER_HOSTS: '{nope' })
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))?.strict).toBe(
      true
    )
  })

  it('matches ignoring port, case and a trailing dot, and caches the answer on the request', () => {
    resetPartnerHostsForTest(ENV)
    const req = fakeReq('PORTAL.test.:443', { [PARTNER_PROOF_HEADER]: PROOF }) as {
      partnerHost?: unknown
    }
    expect(partnerHostOf(req as never)?.host).toBe('portal.test')
    expect(req.partnerHost).toMatchObject({ host: 'portal.test', workspace: 'ws-portal' })
    expect(
      partnerHostOf(fakeReq('partners.example.com', { [PARTNER_PROOF_HEADER]: PROOF }))
    ).toEqual({ host: 'partners.example.com', workspace: null, routes: ['/api/partner'] })
  })

  it('is null for everyone when the feature is off', () => {
    resetPartnerHostsForTest({})
    expect(partnerHostOf(fakeReq('portal.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toBeNull()
  })
})

describe('the edge host header (x-nivaro-partner-host)', () => {
  const API = 'efp-staging-api.example.com'
  const proof = { [PARTNER_PROOF_HEADER]: PROOF }

  it('with a valid proof picks the partner host, over req.hostname', () => {
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
    for (const hostname of [API, 'portal.test'])
      expect(partnerHostOf(fakeReq(hostname, { [PARTNER_HOST_HEADER]: 'portal.test' }))).toBeNull()
  })

  it('with an INVALID proof the header is not read (strict on req.hostname)', () => {
    resetPartnerHostsForTest(ENV)
    expect(
      partnerHostOf(
        fakeReq(API, { [PARTNER_PROOF_HEADER]: 'junk', [PARTNER_HOST_HEADER]: 'portal.test' })
      )
    ).toEqual({ host: API, workspace: null, routes: [], strict: true })
  })

  it('a valid proof without the header falls back to req.hostname as before', () => {
    resetPartnerHostsForTest(ENV)
    expect(partnerHostOf(fakeReq('portal.test', proof))?.host).toBe('portal.test')
    expect(partnerHostOf(fakeReq(API, proof))?.strict).toBe(true)
  })

  it('is never read when the feature is off', () => {
    resetPartnerHostsForTest({})
    expect(
      partnerHostOf(fakeReq(API, { ...proof, [PARTNER_HOST_HEADER]: 'portal.test' }))
    ).toBeNull()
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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
    resetPartnerHostsForTest(ENV)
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

  it('strips both edge headers even when the feature is off', async () => {
    for (const env of [{}, { PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: 'a'.repeat(32) }]) {
      resetPartnerHostsForTest(env as NodeJS.ProcessEnv)
      const f = await app(true)
      const res = await f.inject({
        url: '/api/portal/bids',
        headers: { host: 'portal.test', [PARTNER_HOST_HEADER]: 'portal.test', ...proof }
      })
      expect(res.json(), JSON.stringify(env)).toEqual({
        ok: 'portal',
        proofSeen: null,
        rawSeen: false,
        hostHeaderSeen: null
      })
      // Off = internal: nothing refused.
      expect((await f.inject({ url: '/api/items/x', headers: { ...proof } })).json()).toEqual({
        ok: 'items'
      })
      await f.close()
    }
  })

  it('fails closed on duplicated edge host headers over a real socket', async () => {
    resetPartnerHostsForTest(ENV)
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
