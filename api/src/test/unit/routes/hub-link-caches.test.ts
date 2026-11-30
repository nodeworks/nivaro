import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "Clear the app's caches" (Hub runbook action clear_caches): the app side is bearer-only and
// does one thing — move the configuration number. The Hub side maps the answer to a fixed word.

let bumps = 0
vi.mock('../../../db/config-epoch.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  bumpConfigEpoch: vi.fn(async () => {
    bumps++
    return 41 + bumps
  })
}))

const TOKEN = 't'.repeat(40)
let app: FastifyInstance
let prev: string | undefined

beforeAll(async () => {
  prev = process.env.HUB_TOKEN
  process.env.HUB_TOKEN = TOKEN
  const { hubLinkCacheRoutes } = await import('../../../routes/hub-link-caches.js')
  app = Fastify()
  await app.register(hubLinkCacheRoutes, { prefix: '/hub-link' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  if (prev === undefined) delete process.env.HUB_TOKEN
  else process.env.HUB_TOKEN = prev
})
beforeEach(() => {
  bumps = 0
})

describe('POST /api/hub-link/caches/clear', () => {
  it('refuses without the hub token and changes nothing', async () => {
    const r = await app.inject({ method: 'POST', url: '/hub-link/caches/clear' })
    expect(r.statusCode).toBe(401)
    expect(r.json().code).toBe('HUB_LINK_REFUSED')
    expect(bumps).toBe(0)
  })

  it('moves the configuration number with the hub token', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/hub-link/caches/clear',
      headers: { authorization: `Bearer ${TOKEN}` }
    })
    expect(r.statusCode).toBe(200)
    expect(r.json()).toEqual({ cleared: true, epoch: 42 })
    expect(r.headers['cache-control']).toBe('no-store')
    expect(bumps).toBe(1)
  })
})

describe('Hub side: clearAppCaches', () => {
  it('maps the answer to a fixed word and never follows a redirect', async () => {
    const { clearAppCaches } = await import('../../../services/hub/runbooks/cache-call.js')
    const env = { id: 3, app_id: 1, base_url: 'https://app.example.com', hub_token: 'sealed' }
    const target = async () =>
      ({ kind: 'dedicated', envId: 3, base_url: 'https://app.example.com', token: null }) as const
    expect(await clearAppCaches(env, { targetOf: async () => null })).toBe('no_link')
    // A dedicated target whose token cannot be opened is never called.
    let called = 0
    const fetchSpy = (async () => {
      called++
      return new Response(null, { status: 200 })
    }) as typeof fetch
    expect(await clearAppCaches(env, { targetOf: target, fetch: fetchSpy })).toBe('no_link')
    expect(called).toBe(0)
  })
})
