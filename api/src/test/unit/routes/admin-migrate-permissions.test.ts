import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Cloud and special permissions (final review C1): core's permissions are declared at boot in
// every mode (cloud included), and /admin/migrate writes the tenant's catalog right after its
// migrations, inside that tenant's context. A sync failure never fails the migrate.

const h = vi.hoisted(() => ({
  tenantDb: null as unknown,
  seenDb: [] as unknown[],
  seenTenant: [] as Array<string | undefined>,
  syncFails: false,
  latest: vi.fn(async () => [3, ['600_special_permissions.ts']])
}))

vi.mock('knex', () => {
  const make = vi.fn(() => {
    const conn = { migrate: { latest: h.latest }, destroy: vi.fn(async () => {}) }
    h.tenantDb = conn
    return conn
  })
  return { default: make }
})
vi.mock('../../../db/index.js', () => ({ db: {}, migrationSource: {} }))
vi.mock('../../../db/mysql-flavor.js', () => ({
  checkServerFlavor: vi.fn(async () => null),
  knexClientFor: vi.fn(() => ({ client: 'pg' }))
}))
vi.mock('../../../services/special-permissions.js', async () => {
  const ctx = await import('../../../db/tenant-context.js')
  return {
    syncDeclaredPermissions: vi.fn(async () => {
      h.seenDb.push(ctx.getTenantDb())
      h.seenTenant.push(ctx.getTenantId())
      if (h.syncFails) throw new Error('catalog table missing')
      return { failed: [] }
    })
  }
})

const { adminProvisionRoutes } = await import('../../../routes/admin/provision.js')

const SECRET = 'provision-secret-for-tests-0123456789'
let app: FastifyInstance

beforeAll(async () => {
  process.env.PROVISION_SECRET = SECRET
  app = Fastify()
  await app.register(adminProvisionRoutes)
  await app.ready()
})
afterAll(async () => {
  await app.close()
  delete process.env.PROVISION_SECRET
})
beforeEach(() => {
  h.seenDb = []
  h.seenTenant = []
  h.syncFails = false
})

const migrate = (body: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/admin/migrate',
    headers: { 'x-provision-secret': SECRET },
    payload: { connectionString: 'postgres://t/one', dbClient: 'pg', ...body }
  })

describe('/admin/migrate writes the tenant permission catalog', () => {
  it('syncs after the migrations, on the tenant database, as that tenant', async () => {
    const res = await migrate({})
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
    expect(h.seenDb).toHaveLength(1)
    expect(h.seenDb[0]).toBe(h.tenantDb)
    // A stable derived id (never the connection string) when the cloud sends none.
    expect(h.seenTenant[0]).toMatch(/^provision:[0-9a-f]{24}$/)
    expect(String(h.seenTenant[0])).not.toContain('postgres')
  })

  it('uses the tenant id the cloud sends', async () => {
    await migrate({ tenantId: 'tenant-uuid-1', slug: 'acme' })
    expect(h.seenTenant[0]).toBe('tenant-uuid-1')
  })

  it('a failed sync never fails the migrate', async () => {
    h.syncFails = true
    const res = await migrate({})
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
  })
})

describe('boot declares core permissions in every mode', () => {
  it('server.ts declares core before (and outside) the self-hosted / Hub-shared block', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../../../server.ts'), 'utf8')
    const declare = src.indexOf('corePermissions.declareCorePermissions()')
    const block = src.indexOf('if (selfHosted || hubShared) {')
    expect(declare).toBeGreaterThan(0)
    expect(block).toBeGreaterThan(0)
    expect(declare).toBeLessThan(block)
    // Only one declaration site (no mode-only else branch left behind).
    expect(src.split('corePermissions.declareCorePermissions()').length - 1).toBe(1)
  })
})
