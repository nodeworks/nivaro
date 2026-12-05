import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import { partnerApiRoutes } from './index.js'
import { partnerNamespaceGuard } from './namespace.js'

// Core owns /api/partner/: a route there that partnerApiRoutes did not register (an extension's,
// say) would skip partnerHostOnly / authenticate / requirePartnerCaller and still pass the
// partner host gate, which lets every /api/partner/* path through. It fails at registration.

async function boot(extra?: (app: FastifyInstance) => Promise<void>) {
  const app = Fastify({ logger: false })
  app.addHook('onRoute', partnerNamespaceGuard)
  app.decorate('redis', {} as never)
  await app.register(
    async (api) => {
      await api.register(partnerApiRoutes, { prefix: '/partner' })
    },
    { prefix: '/api' }
  )
  if (extra) await extra(app)
  await app.ready()
  return app
}

describe('the /api/partner/ namespace', () => {
  it('core partner routes register (HEAD twins and nested plugins included)', async () => {
    const app = await boot()
    expect(app.hasRoute({ method: 'GET', url: '/api/partner/me' })).toBe(true)
    expect(app.hasRoute({ method: 'HEAD', url: '/api/partner/me' })).toBe(true)
    expect(app.hasRoute({ method: 'POST', url: '/api/partner/invites/accept' })).toBe(true)
    await app.close()
  })

  it.each([
    ['/api', '/partner/x'],
    ['/api', '/partner'],
    ['/api', '/PARTNER/x'],
    ['/api/partner', '/x'],
    ['', '/api/partner/records/:collection/steal'],
    ['/api', '/partner*']
  ])('an extension route under %s%s fails registration', async (prefix, path) => {
    await expect(
      boot(async (app) => {
        await app.register(
          async (f) => {
            f.get(path, async () => ({ leaked: true }))
          },
          { prefix }
        )
      })
    ).rejects.toThrow(/\/api\/partner/)
  })

  it('extension routes on their own prefixes (and look-alike names) still register', async () => {
    const app = await boot(async (a) => {
      await a.register(
        async (f) => {
          f.get('/fake-ext/partner/x', async () => ({ ok: true }))
          f.get('/partners', async () => ({ ok: true }))
          f.get('/partner-portal/x', async () => ({ ok: true }))
        },
        { prefix: '/api' }
      )
    })
    expect(app.hasRoute({ method: 'GET', url: '/api/fake-ext/partner/x' })).toBe(true)
    expect(app.hasRoute({ method: 'GET', url: '/api/partners' })).toBe(true)
    await app.close()
  })

  it('server.ts installs the guard before core routes and extensions register', () => {
    const src = readFileSync(join(import.meta.dirname, '..', '..', 'server.ts'), 'utf8')
    const guard = src.indexOf("app.addHook('onRoute', partnerNamespaceGuard)")
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(src.indexOf('await app.register(registerRoutes'))
    expect(guard).toBeLessThan(src.indexOf('loadExtensions({'))
    expect(guard).toBeLessThan(src.indexOf('loadCloudExtensions('))
  })
})
