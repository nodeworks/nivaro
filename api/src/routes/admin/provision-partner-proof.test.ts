import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// PUT /admin/provision/partner-hosts/:hostname/proof-hash: Nivaro Cloud's control plane pushes the
// SHA-256 of a partner domain's proof (derived by the Worker) to the tenant once the domain is
// active, so core verifies a cloud partner host exactly as a self-hosted one. Provision-secret
// auth like every other provision route; the tenant database comes in the body.

const h = vi.hoisted(() => ({
  hosts: [] as Array<Record<string, unknown>>,
  updates: [] as Array<{ where: Record<string, unknown>; patch: Record<string, unknown> }>,
  connections: [] as Array<{ client: string; connection: string }>,
  destroyed: 0,
  forgets: 0,
  reads: 0,
  beforeUpdate: null as null | (() => void)
}))

const tenantDb = () => {
  const conn = ((table: string) => {
    if (table !== 'nivaro_partner_hosts') throw new Error(`unexpected ${table}`)
    let cond: Record<string, unknown> = {}
    let ids: unknown[] | null = null
    const nots: Array<[string, unknown]> = []
    const match = (x: Record<string, unknown>) =>
      Object.entries(cond).every(([k, v]) => x[k] === v) &&
      (ids === null || ids.includes(x.id)) &&
      nots.every(([k, v]) => x[k] !== v)
    const b: Record<string, unknown> = {
      where: (c: Record<string, unknown>) => {
        cond = c
        return b
      },
      whereIn: (col: string, list: unknown[]) => {
        if (col !== 'id') throw new Error(`unexpected whereIn ${col}`)
        ids = list
        return b
      },
      whereNot: (col: string, v: unknown) => {
        nots.push([col, v])
        return b
      },
      select: async (...cols: string[]) => {
        h.reads++
        const rows = h.hosts
          .filter(match)
          .map((x) => Object.fromEntries(cols.flat().map((c) => [c, x[c]])))
        h.beforeUpdate?.()
        return rows
      },
      update: async (patch: Record<string, unknown>) => {
        h.updates.push({ where: { ...cond, ...(ids ? { ids } : {}), nots: [...nots] }, patch })
        const hit = h.hosts.filter(match)
        for (const x of hit) Object.assign(x, patch)
        return hit.length
      }
    }
    return b
  }) as unknown as Record<string, unknown>
  conn.destroy = async () => {
    h.destroyed++
  }
  return conn
}

vi.mock('knex', () => ({
  default: vi.fn((cfg: { client: string; connection: string }) => {
    h.connections.push({ client: cfg.client, connection: cfg.connection })
    return tenantDb()
  })
}))
vi.mock('../../db/index.js', () => ({ db: tenantDb(), migrationSource: {} }))
vi.mock('../../services/partner/config.js', () => ({
  forgetPartnerConfig: () => {
    h.forgets++
  }
}))

const { adminProvisionRoutes } = await import('./provision.js')

const SECRET = 'provision-secret-for-tests-0123456789'
const HASH = 'a'.repeat(64)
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
  h.hosts = [{ id: 1, hostname: 'suppliers.acme.test', proof_hash: null, status: 'pending' }]
  h.reads = 0
  h.beforeUpdate = null
  h.updates = []
  h.connections = []
  h.destroyed = 0
  h.forgets = 0
})

const put = (hostname: string, payload: Record<string, unknown>, secret: string | null = SECRET) =>
  app.inject({
    method: 'PUT',
    url: `/admin/provision/partner-hosts/${encodeURIComponent(hostname)}/proof-hash`,
    headers: secret ? { 'x-provision-secret': secret } : {},
    payload: { connectionString: 'postgres://tenant-db', dbClient: 'pg', ...payload }
  })

describe('PUT /admin/provision/partner-hosts/:hostname/proof-hash', () => {
  it('stores the hash, activates the host, and never echoes the hash', async () => {
    const res = await put('Suppliers.Acme.Test', { proof_hash: HASH.toUpperCase() })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true, hostname: 'suppliers.acme.test', status: 'active' })
    expect(res.body).not.toContain(HASH)
    expect(h.hosts[0]).toEqual({
      id: 1,
      hostname: 'suppliers.acme.test',
      proof_hash: HASH,
      status: 'active',
      updated_at: expect.any(Date)
    })
    expect(h.connections).toEqual([{ client: 'pg', connection: 'postgres://tenant-db' }])
    expect(h.destroyed).toBe(1)
    expect(h.forgets).toBe(1)
  })

  it('refuses a wrong or missing provision secret', async () => {
    expect((await put('suppliers.acme.test', { proof_hash: HASH }, 'nope')).statusCode).toBe(401)
    expect((await put('suppliers.acme.test', { proof_hash: HASH }, null)).statusCode).toBe(401)
    expect(h.updates).toEqual([])
  })

  it('refuses a hash that is not 64 hex characters, and a missing database', async () => {
    for (const bad of ['', 'a'.repeat(63), 'g'.repeat(64), 7, null])
      expect((await put('suppliers.acme.test', { proof_hash: bad })).statusCode, String(bad)).toBe(
        400
      )
    expect(
      (await put('suppliers.acme.test', { proof_hash: HASH, connectionString: '' })).statusCode
    ).toBe(400)
    expect(h.updates).toEqual([])
  })

  it('answers 404 for a host the tenant has not added', async () => {
    const res = await put('other.acme.test', { proof_hash: HASH })
    expect(res.statusCode).toBe(404)
    expect(h.destroyed).toBe(1)
  })

  it('never re-activates a host staff disabled: 409, the row untouched', async () => {
    h.hosts[0].status = 'disabled'
    const res = await put('suppliers.acme.test', { proof_hash: HASH })
    expect(res.statusCode).toBe(409)
    expect(h.hosts[0]).toMatchObject({ status: 'disabled', proof_hash: null })
    expect(h.updates).toEqual([])
    expect(h.forgets).toBe(0)
    expect(h.destroyed).toBe(1)
  })

  it('a host disabled between the read and the write is not re-activated either (409)', async () => {
    h.beforeUpdate = () => {
      h.hosts[0].status = 'disabled'
    }
    const res = await put('suppliers.acme.test', { proof_hash: HASH })
    expect(res.statusCode).toBe(409)
    expect(h.hosts[0]).toMatchObject({ status: 'disabled', proof_hash: null })
    for (const u of h.updates)
      expect(u.where.nots as unknown[]).toContainEqual(['status', 'disabled'])
  })

  it('finds the host by its normalised name (case, port, trailing dot on either side)', async () => {
    h.hosts = [
      { id: 4, hostname: 'Suppliers.Acme.Test.', proof_hash: null, status: 'pending' },
      { id: 5, hostname: 'other.acme.test', proof_hash: null, status: 'pending' }
    ]
    const res = await put('SUPPLIERS.acme.test.:443', { proof_hash: HASH })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ hostname: 'suppliers.acme.test', status: 'active' })
    expect(h.hosts[0]).toMatchObject({ status: 'active', proof_hash: HASH })
    expect(h.hosts[1]).toMatchObject({ status: 'pending', proof_hash: null })
  })
})
