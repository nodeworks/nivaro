import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// "Add owner" hands someone the step's approval rights: only admins and the
// owners of the CURRENT step may, a non-admin hands off the current step only,
// and adding yourself is no back door.
const ME = 'AAAAAAAA-0000-4000-8000-000000000001'
const OTHER = 'BBBBBBBB-0000-4000-8000-000000000002'
const CUR = 'CCCCCCCC-0000-4000-8000-000000000003'
const LATER = 'DDDDDDDD-0000-4000-8000-000000000004'

const who = vi.hoisted(() => ({
  admin: false,
  owner: false,
  reassign: false,
  access: true,
  completed: false
}))
const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>)

vi.mock('../../../middleware/authenticate.js', () => {
  const set = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'AAAAAAAA-0000-4000-8000-000000000001', role: 'R' }
    req.isAdmin = who.admin
  }
  return {
    authenticate: vi.fn(set),
    requireAuth: vi.fn(set),
    requireAdmin: vi.fn(set),
    requireAdminOrPermission: () => vi.fn(set)
  }
})
vi.mock('../../../middleware/workspace.js', () => ({ resolveWorkspace: vi.fn(async () => {}) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/readiness.js', () => ({ registerReadinessCheck: vi.fn() }))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: vi.fn(
    async (_u: unknown, key: string) => key === 'core.records.reassign_owners' && who.reassign
  )
}))
vi.mock('../../../services/instance-guard.js', () => ({
  InstanceAccessError: class extends Error {},
  assertInstanceAccess: vi.fn(async (...a: unknown[]) => {
    // Readable, but (when `access` is off) not changeable by this person.
    if (!a[1] && !who.access && a[5] !== 'read') {
      const { InstanceAccessError } = await import('../../../services/instance-guard.js')
      throw new InstanceAccessError(403, 'You cannot change this record')
    }
  }),
  instanceAccessAllowed: vi.fn(async () => true)
}))
vi.mock('../../../services/branch-instances.js', () => ({
  findRecordInstance: vi.fn(async () => ({
    id: 'inst-1',
    template: 'tpl-1',
    collection: 'workflows',
    item: '42',
    current_state: 'CCCCCCCC-0000-4000-8000-000000000003',
    completed_at: who.completed ? new Date() : null
  }))
}))
vi.mock('../../../services/record-access.js', async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  checkTransitionOwner: vi.fn(async () => ({ allowed: who.owner, message: 'no' }))
}))
vi.mock('../../../db/index.js', () => {
  const db = vi.fn((_t: string) => {
    const c: Record<string, unknown> = {}
    for (const m of ['where', 'whereIn', 'join', 'select', 'leftJoin']) c[m] = vi.fn(() => c)
    c.first = vi.fn(async () => ({ id: 'x' }))
    // People as the database stores them (upper case here): the canonical id lookup reads them.
    // biome-ignore lint/suspicious/noThenProperty: knex builders are thenable
    c.then = (res: (v: unknown) => unknown) =>
      Promise.resolve(
        _t === 'nivaro_users'
          ? [
              { id: 'AAAAAAAA-0000-4000-8000-000000000001' },
              { id: 'BBBBBBBB-0000-4000-8000-000000000002' }
            ]
          : []
      ).then(res)
    c.insert = vi.fn((row: Record<string, unknown>) => {
      inserts.push(row)
      return { returning: vi.fn(async () => [{ id: 9 }]) }
    })
    return c
  })
  return { db }
})

import { pipelinesRoutes } from '../../../routes/pipelines.js'

async function add(body: Record<string, unknown>) {
  const app = Fastify({ logger: false })
  await app.register(pipelinesRoutes, { prefix: '/pipelines' })
  return app.inject({
    method: 'POST',
    url: '/pipelines/instance/workflows/42/owners',
    payload: body
  })
}

beforeEach(() => {
  who.admin = false
  who.owner = false
  who.reassign = false
  who.access = true
  who.completed = false
  inserts.length = 0
})

describe('POST /pipelines/instance/:collection/:item/owners', () => {
  it('lets an owner of the current step hand it off', async () => {
    who.owner = true
    const res = await add({ user: OTHER })
    expect(res.statusCode).toBe(201)
    // A non-admin's hand-off is bound to the current step, never "every step".
    expect(inserts[0]).toMatchObject({ user: OTHER, state: CUR })
  })

  it('refuses someone who does not own the current step', async () => {
    const res = await add({ user: OTHER })
    expect(res.statusCode).toBe(403)
    expect(inserts).toHaveLength(0)
  })

  it('refuses adding yourself when you do not own the step', async () => {
    const res = await add({ user: ME })
    expect(res.statusCode).toBe(403)
  })

  it('refuses a non-admin handing off a later step', async () => {
    who.owner = true
    const res = await add({ user: OTHER, state: LATER })
    expect(res.statusCode).toBe(403)
    expect(inserts).toHaveLength(0)
  })

  it('lets an admin add an owner for any step', async () => {
    who.admin = true
    const res = await add({ user: OTHER, state: LATER })
    expect(res.statusCode).toBe(201)
    expect(inserts[0]).toMatchObject({ state: LATER })
  })

  it('core.records.reassign_owners: a holder adds an owner for any step, never as admin', async () => {
    who.reassign = true
    const res = await add({ user: OTHER, state: LATER })
    expect(res.statusCode).toBe(201)
    expect(inserts[0]).toMatchObject({ user: OTHER, state: LATER })
  })

  it('core.records.reassign_owners: refused on a record the holder may not change', async () => {
    who.reassign = true
    who.access = false
    const res = await add({ user: OTHER, state: LATER })
    expect(res.statusCode).toBe(403)
    expect(inserts).toHaveLength(0)
  })

  it('core.records.reassign_owners: a holder never adds themselves', async () => {
    who.reassign = true
    const res = await add({ user: ME, state: LATER })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    expect(inserts).toHaveLength(0)
  })

  it('core.records.reassign_owners: a holder who owns the current step still cannot take a later one', async () => {
    who.reassign = true
    who.owner = true
    const res = await add({ user: ME, state: LATER })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    expect(inserts).toHaveLength(0)
  })

  it('self-add without the key is exactly as before: an owner adds themselves to the current step only', async () => {
    who.owner = true
    expect((await add({ user: ME })).statusCode).toBe(201)
    expect(inserts[0]).toMatchObject({ user: ME, state: CUR })
    inserts.length = 0
    const later = await add({ user: ME, state: LATER })
    expect(later.statusCode).toBe(403)
    expect(later.json()).toEqual({ error: 'You can hand off only the current step' })
    // A holder who owns the step keeps that same owner path.
    who.reassign = true
    expect((await add({ user: ME })).statusCode).toBe(201)
  })

  it('core.records.reassign_owners: nothing to reassign on a finished record', async () => {
    who.reassign = true
    who.completed = true
    const res = await add({ user: OTHER, state: LATER })
    expect(res.statusCode).toBe(403)
    expect(inserts).toHaveLength(0)
  })

  it('answers 400 for a user id that is not one', async () => {
    who.owner = true
    const res = await add({ user: 'abc' })
    expect(res.statusCode).toBe(400)
  })
})

describe('GET /pipelines/instance/:collection/:item/owners flags', () => {
  async function flags() {
    const app = Fastify({ logger: false })
    await app.register(pipelinesRoutes, { prefix: '/pipelines' })
    const res = await app.inject({ method: 'GET', url: '/pipelines/instance/workflows/42/owners' })
    expect(res.statusCode).toBe(200)
    return res.json().meta as { can_add: boolean; can_add_self: boolean }
  }

  it('a reassign-owners holder who does not own the step: others yes, self no (as the POST)', async () => {
    who.reassign = true
    expect(await flags()).toEqual({ can_add: true, can_add_self: false })
    expect((await add({ user: ME })).statusCode).toBe(403)
    expect((await add({ user: OTHER })).statusCode).toBe(201)
  })

  it('an owner of the step may add anyone, themselves included', async () => {
    who.owner = true
    expect(await flags()).toEqual({ can_add: true, can_add_self: true })
  })

  it('neither owner nor holder: nothing; an admin: everything', async () => {
    expect(await flags()).toEqual({ can_add: false, can_add_self: false })
    who.admin = true
    expect(await flags()).toEqual({ can_add: true, can_add_self: true })
  })
})

describe('owner ids are canonical (core.records.reassign_owners self-add)', () => {
  it('a holder spelling their own id differently is still refused; odd spellings are a 400', async () => {
    who.reassign = true
    const lower = await add({ user: ME.toLowerCase(), state: LATER })
    expect(lower.statusCode).toBe(403)
    expect(lower.json().code).toBe('SELF_ASSIGN_NOT_ALLOWED')
    for (const odd of [`{${ME}}`, ` ${ME}`, ME.replace(/-/g, ''), `urn:uuid:${ME}`, [ME]])
      expect((await add({ user: odd, state: LATER })).statusCode).toBe(400)
    expect(inserts).toEqual([])
  })

  it('the stored spelling is what is written', async () => {
    who.admin = true
    expect((await add({ user: OTHER.toLowerCase() })).statusCode).toBe(201)
    expect(inserts[0]).toMatchObject({ user: OTHER })
  })
})
