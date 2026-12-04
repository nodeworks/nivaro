import Fastify from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import {
  allowPartnerRoutes,
  loadPartnerHosts,
  PARTNER_ALWAYS,
  PARTNER_PROOF_HEADER,
  partnerHostGate,
  partnerHostOf,
  partnerRawRequest,
  partnerRouteAllowed,
  resetPartnerHostsForTest
} from './partner-hosts.js'

const PROOF = 'p'.repeat(40)
const HOSTS = JSON.stringify([
  { host: 'vendors.test', workspace: 'ws-vendor', routes: ['/api/vendor/'] },
  { host: 'Partners.Example.com:8443', workspace: null, routes: ['/api/partner'] }
])
const ENV = { PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: PROOF } as NodeJS.ProcessEnv

afterEach(() => resetPartnerHostsForTest())

describe('loadPartnerHosts', () => {
  it('is empty with nothing set', () => {
    expect(loadPartnerHosts({})).toEqual([])
  })

  it('is empty without a proof, or with a short one', () => {
    expect(loadPartnerHosts({ PARTNER_HOSTS: HOSTS })).toEqual([])
    expect(loadPartnerHosts({ PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: 'short' })).toEqual([])
    expect(loadPartnerHosts({ PARTNER_HOSTS: HOSTS, PARTNER_HOST_PROOF: 'x'.repeat(31) })).toEqual(
      []
    )
  })

  it('is empty in cloud mode and on a Hub shared deployment', () => {
    expect(loadPartnerHosts({ ...ENV, CLOUD_META_DB_URL: 'postgres://meta' })).toEqual([])
    expect(loadPartnerHosts({ ...ENV, HUB_SHARED_DEPLOYMENT: 'shared-1' })).toEqual([])
  })

  it('is empty when PARTNER_HOSTS is not a JSON array', () => {
    expect(loadPartnerHosts({ ...ENV, PARTNER_HOSTS: '{nope' })).toEqual([])
    expect(loadPartnerHosts({ ...ENV, PARTNER_HOSTS: '{"host":"a.test"}' })).toEqual([])
  })

  it('parses two hosts, lowercased and without the port', () => {
    expect(loadPartnerHosts(ENV)).toEqual([
      { host: 'vendors.test', workspace: 'ws-vendor', routes: ['/api/vendor/'] },
      { host: 'partners.example.com', workspace: null, routes: ['/api/partner'] }
    ])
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

/** A request as partnerHostOf sees it. */
function fakeReq(hostname: string, headers: Record<string, string> = {}) {
  return { hostname, headers } as never
}

describe('partnerHostOf', () => {
  it('is null when the host matches but the proof is missing or wrong', () => {
    resetPartnerHostsForTest(ENV)
    expect(partnerHostOf(fakeReq('vendors.test'))).toBeNull()
    expect(partnerHostOf(fakeReq('vendors.test', { [PARTNER_PROOF_HEADER]: 'q'.repeat(40) }))).toBe(
      null
    )
    expect(partnerHostOf(fakeReq('vendors.test', { [PARTNER_PROOF_HEADER]: PROOF.slice(1) }))).toBe(
      null
    )
  })

  it('is null when the proof is right but the host differs', () => {
    resetPartnerHostsForTest(ENV)
    expect(partnerHostOf(fakeReq('efp.internal', { [PARTNER_PROOF_HEADER]: PROOF }))).toBeNull()
  })

  it('matches ignoring port and case, and caches the answer on the request', () => {
    resetPartnerHostsForTest(ENV)
    const req = fakeReq('VENDORS.test:443', { [PARTNER_PROOF_HEADER]: PROOF }) as {
      partnerHost?: unknown
    }
    expect(partnerHostOf(req as never)?.host).toBe('vendors.test')
    expect(req.partnerHost).toMatchObject({ host: 'vendors.test', workspace: 'ws-vendor' })
    expect(
      partnerHostOf(fakeReq('partners.example.com', { [PARTNER_PROOF_HEADER]: PROOF }))
    ).toEqual({ host: 'partners.example.com', workspace: null, routes: ['/api/partner'] })
  })

  it('is null for everyone when the feature is off', () => {
    resetPartnerHostsForTest({})
    expect(partnerHostOf(fakeReq('vendors.test', { [PARTNER_PROOF_HEADER]: PROOF }))).toBeNull()
  })
})

describe('partnerRouteAllowed', () => {
  const host = { host: 'vendors.test', workspace: null, routes: ['/api/vendor/'] }

  it('allows the host routes, ignoring the query', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/vendor/bids?x=1')).toBe(true)
    expect(partnerRouteAllowed(host, 'GET', '/api/items/vendor_bids')).toBe(false)
    expect(partnerRouteAllowed(host, 'GET', '/api/vendorx')).toBe(false)
  })

  it('allows the always-list on every partner host', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/auth/me')).toBe(true)
    for (const p of PARTNER_ALWAYS) expect(partnerRouteAllowed(host, 'POST', p)).toBe(true)
  })

  it('matches a prefix without a trailing slash on a segment boundary only', () => {
    expect(partnerRouteAllowed(host, 'PATCH', '/api/auth/me/last-page')).toBe(true)
    expect(partnerRouteAllowed(host, 'GET', '/api/auth/meX')).toBe(false)
    expect(partnerRouteAllowed(host, 'POST', '/api/two-factor/disable')).toBe(false)
    expect(partnerRouteAllowed(host, 'POST', '/api/auth/login/token')).toBe(false)
  })

  it('never allows sockets or GraphQL, even when listed', () => {
    const wide = { ...host, routes: ['/socket.io', '/api/graphql', '/api/'] }
    expect(partnerRouteAllowed(wide, 'GET', '/socket.io/?EIO=4')).toBe(false)
    expect(partnerRouteAllowed(wide, 'POST', '/api/graphql')).toBe(false)
    expect(partnerRouteAllowed(wide, 'GET', '/api/graphql/stream')).toBe(false)
    expect(partnerRouteAllowed(wide, 'GET', '/api/graphql-ws')).toBe(false)
  })

  it('adds extension routes to every host', () => {
    expect(partnerRouteAllowed(host, 'GET', '/api/ext/x')).toBe(false)
    allowPartnerRoutes(['/api/ext/', 'not-a-path'])
    expect(partnerRouteAllowed(host, 'GET', '/api/ext/x')).toBe(true)
    expect(partnerRouteAllowed({ ...host, routes: [] }, 'GET', '/api/ext/x')).toBe(true)
  })
})

describe('partnerRawRequest (sockets and GraphQL over websocket, outside Fastify)', () => {
  it('needs the proof and a configured Host or X-Forwarded-Host', () => {
    resetPartnerHostsForTest(ENV)
    const raw = (headers: Record<string, string>) => ({ headers }) as never
    expect(partnerRawRequest(raw({ host: 'vendors.test' }))).toBe(false)
    expect(partnerRawRequest(raw({ host: 'vendors.test', [PARTNER_PROOF_HEADER]: PROOF }))).toBe(
      true
    )
    expect(
      partnerRawRequest(
        raw({
          host: 'api:3055',
          'x-forwarded-host': 'Vendors.Test, proxy',
          [PARTNER_PROOF_HEADER]: PROOF
        })
      )
    ).toBe(true)
    expect(partnerRawRequest(raw({ host: 'efp.internal', [PARTNER_PROOF_HEADER]: PROOF }))).toBe(
      false
    )
  })
})

describe('partnerHostGate (onRequest)', () => {
  async function app(trustProxy: boolean) {
    const f = Fastify({ trustProxy })
    f.addHook('onRequest', partnerHostGate)
    f.get('/api/vendor/bids', async () => ({ ok: 'vendor' }))
    f.get('/api/items/:collection', async () => ({ ok: 'items' }))
    f.get('/api/:anything/x', async () => ({ ok: 'generic' }))
    f.get('/api/auth/me', async () => ({ ok: 'me' }))
    f.setNotFoundHandler(async (_req, reply) => reply.code(200).send('<html>spa</html>'))
    await f.ready()
    return f
  }

  it('answers 404 Not found for a route off the list on the partner host', async () => {
    resetPartnerHostsForTest(ENV)
    const f = await app(false)
    const proof = { [PARTNER_PROOF_HEADER]: PROOF }
    const items = await f.inject({
      url: '/api/items/x',
      headers: { host: 'vendors.test', ...proof }
    })
    expect(items.statusCode).toBe(404)
    expect(items.json()).toEqual({ error: 'Not found' })
    const vendor = await f.inject({
      url: '/api/vendor/bids',
      headers: { host: 'vendors.test', ...proof }
    })
    expect(vendor.json()).toEqual({ ok: 'vendor' })
    expect(
      (await f.inject({ url: '/api/auth/me', headers: { host: 'vendors.test', ...proof } })).json()
    ).toEqual({ ok: 'me' })
    // An allowed-looking path that lands on a generic route pattern is refused too.
    const generic = await f.inject({
      url: '/api/vendor/x',
      headers: { host: 'vendors.test', ...proof }
    })
    expect(generic.statusCode).toBe(404)
    expect(generic.json()).toEqual({ error: 'Not found' })
    // The SPA fallback never answers there.
    const spa = await f.inject({ url: '/', headers: { host: 'vendors.test', ...proof } })
    expect(spa.statusCode).toBe(404)
    expect(spa.json()).toEqual({ error: 'Not found' })
    await f.close()
  })

  it('treats the partner host name without the proof as internal', async () => {
    resetPartnerHostsForTest(ENV)
    const f = await app(true)
    const plain = await f.inject({ url: '/api/items/x', headers: { host: 'vendors.test' } })
    expect(plain.json()).toEqual({ ok: 'items' })
    const forwarded = await f.inject({
      url: '/api/items/x',
      headers: { host: 'api:3055', 'x-forwarded-host': 'vendors.test' }
    })
    expect(forwarded.json()).toEqual({ ok: 'items' })
    await f.close()
  })

  it('honours X-Forwarded-Host with the proof when the proxy is trusted', async () => {
    resetPartnerHostsForTest(ENV)
    const f = await app(true)
    const res = await f.inject({
      url: '/api/items/x',
      headers: {
        host: 'api:3055',
        'x-forwarded-host': 'vendors.test',
        [PARTNER_PROOF_HEADER]: PROOF
      }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'Not found' })
    await f.close()
  })
})
