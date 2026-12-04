import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner workspaces (nivaro_workspaces.kind = 'partner') are configured through the admin routes
// and never worked in: no one (admins included) selects one with x-workspace, switches to one, or
// creates one through POST /workspaces. A partner host still pins its own workspace.

const DEFAULT = '00000000-0000-0000-0000-000000000001'
const WS_A = 'aaaaaaaa-0000-4000-8000-00000000000a'
const WS_P = 'cccccccc-0000-4000-8000-0000000000cc'

const h = vi.hoisted(() => ({
  workspaces: [] as Array<Record<string, unknown>>,
  userUpdates: [] as Array<Record<string, unknown>>,
  inserts: [] as Array<Record<string, unknown>>,
  tablesPresent: true as boolean | 'throw',
  user: null as Record<string, unknown> | null,
  isAdmin: true
}))

vi.mock('../../../services/tenant-rooms.js', () => ({ currentTenantKey: () => '' }))
vi.mock('../../../services/partner/config.js', () => ({
  partnerTablesPresent: async () => {
    if (h.tablesPresent === 'throw') throw new Error('database unavailable')
    return h.tablesPresent
  }
}))
vi.mock('../../../db/index.js', () => {
  const builder = (table: string) => {
    let filter: ((r: Record<string, unknown>) => boolean) | null = null
    const rows = () => {
      const all = table === 'nivaro_workspaces' ? h.workspaces : []
      return filter ? all.filter(filter) : all
    }
    const q: Record<string, unknown> = {
      where: (a: unknown, b?: unknown) => {
        if (typeof a === 'string') filter = (r) => r[a] === b
        else {
          const cond = a as Record<string, unknown>
          filter = (r) => Object.entries(cond).every(([k, v]) => r[k] === v)
        }
        return q
      },
      select: () => q,
      orderBy: () => q,
      first: async () => rows()[0],
      update: async (patch: Record<string, unknown>) => {
        if (table === 'nivaro_users') h.userUpdates.push(patch)
        return 1
      },
      insert: async (row: Record<string, unknown>) => {
        h.inserts.push(row)
        h.workspaces.push(row)
        return [row.id]
      },
      // biome-ignore lint/suspicious/noThenProperty: a knex builder is awaited directly
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
        Promise.resolve(rows()).then(ok, bad)
    }
    return q
  }
  return { db: vi.fn(builder) }
})
vi.mock('../../../middleware/authenticate.js', () => {
  const signIn = async (req: FastifyRequest) => {
    Object.assign(req, { user: h.user, isAdmin: h.isAdmin, userRole: null })
  }
  return { authenticate: signIn, requireAdmin: signIn }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => null) }))
vi.mock('../../../services/quotas.js', () => ({ getUsage: vi.fn(async () => ({})) }))

import {
  clearDefaultWorkspaceCache,
  forgetPartnerWorkspaceIds,
  partnerWorkspaceIds,
  resolveWorkspace,
  settleWorkspaceHeader,
  workspaceAllowed
} from '../../../middleware/workspace.js'
import { workspacesRoutes } from '../../../routes/workspaces.js'

const reply = {} as FastifyReply

function request(header?: string, partnerHost?: unknown): FastifyRequest {
  return {
    headers: header ? { 'x-workspace': header } : {},
    user: undefined,
    userRole: null,
    isAdmin: false,
    ...(partnerHost !== undefined ? { partnerHost } : {})
  } as unknown as FastifyRequest
}

function signIn(req: FastifyRequest, currentWorkspace: string | null, isAdmin = true) {
  Object.assign(req, {
    user: { id: 'admin', current_workspace: currentWorkspace },
    userRole: null,
    isAdmin
  })
  settleWorkspaceHeader(req)
}

beforeEach(() => {
  clearDefaultWorkspaceCache()
  forgetPartnerWorkspaceIds()
  h.workspaces = [
    { id: DEFAULT, name: 'Default', slug: 'default', kind: 'internal' },
    { id: WS_A, name: 'Ops', slug: 'ops', kind: null },
    { id: WS_P, name: 'Suppliers', slug: 'suppliers', kind: 'partner' }
  ]
  h.userUpdates = []
  h.inserts = []
  h.tablesPresent = true
  h.user = { id: 'admin', current_workspace: null }
  h.isAdmin = true
})

describe('workspaceAllowed: a partner workspace is never selectable', () => {
  it('refuses a partner workspace for everyone, admins included', () => {
    const partner = new Set([WS_P])
    expect(workspaceAllowed(true, null, WS_P, DEFAULT, partner)).toBe(false)
    expect(workspaceAllowed(true, null, WS_P.toUpperCase(), DEFAULT, partner)).toBe(false)
    expect(workspaceAllowed(false, { workspace: null }, WS_P, DEFAULT, partner)).toBe(false)
    expect(workspaceAllowed(false, { workspace: WS_P }, WS_P, DEFAULT, partner)).toBe(false)
    // Everything else as before.
    expect(workspaceAllowed(true, null, WS_A, DEFAULT, partner)).toBe(true)
    expect(workspaceAllowed(false, null, DEFAULT, DEFAULT, partner)).toBe(true)
  })

  it('partnerWorkspaceIds reads kind = partner; tables missing = none', async () => {
    expect([...(await partnerWorkspaceIds())]).toEqual([WS_P])
    forgetPartnerWorkspaceIds()
    h.tablesPresent = false
    expect([...(await partnerWorkspaceIds())]).toEqual([])
  })

  it('a failed read keeps the last answer (stale-if-error) and never throws', async () => {
    expect([...(await partnerWorkspaceIds())]).toEqual([WS_P])
    h.tablesPresent = 'throw'
    const now = Date.now()
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000)
    try {
      expect([...(await partnerWorkspaceIds())]).toEqual([WS_P])
      // Nothing known at all: an empty answer (staff keep working), never an error.
      forgetPartnerWorkspaceIds()
      await expect(partnerWorkspaceIds()).resolves.toBeInstanceOf(Set)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('x-workspace naming a partner workspace is ignored', () => {
  it('an admin with x-workspace: <partner> gets their current workspace', async () => {
    const req = request(WS_P)
    await resolveWorkspace(req, reply)
    signIn(req, WS_A)
    expect(req.workspaceId).toBe(WS_A)
  })

  it('…or the default when they have none', async () => {
    const req = request(WS_P)
    await resolveWorkspace(req, reply)
    signIn(req, null)
    expect(req.workspaceId).toBe(DEFAULT)
  })

  it('an admin already signed in (header read at once) never lands in the partner workspace', async () => {
    const req = request(WS_P)
    Object.assign(req, {
      user: { id: 'admin', current_workspace: WS_A },
      userRole: null,
      isAdmin: true
    })
    await resolveWorkspace(req, reply)
    expect(req.workspaceId).toBe(WS_A)
  })

  it('a current workspace that is a partner workspace falls back to the default', async () => {
    const req = request()
    Object.assign(req, {
      user: { id: 'admin', current_workspace: WS_P },
      userRole: null,
      isAdmin: true
    })
    await resolveWorkspace(req, reply)
    expect(req.workspaceId).toBe(DEFAULT)
  })

  it('an internal workspace header is still honoured', async () => {
    const req = request(WS_A)
    await resolveWorkspace(req, reply)
    signIn(req, null)
    expect(req.workspaceId).toBe(WS_A)
  })

  it('a partner host keeps its pin (the host decides, never the header)', async () => {
    const req = request(WS_A, { host: 'suppliers.test', workspace: WS_P, routes: [] })
    await resolveWorkspace(req, reply)
    expect(req.workspaceId).toBe(WS_P)
  })
})

describe('workspace routes', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = Fastify()
    await app.register(workspacesRoutes, { prefix: '/workspaces' })
    await app.ready()
  })
  afterAll(async () => app.close())

  it('POST /:id/switch to a partner workspace answers 404 and changes nothing', async () => {
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WS_P}/switch` })
    expect(res.statusCode).toBe(404)
    expect(h.userUpdates).toEqual([])
    const ok = await app.inject({ method: 'POST', url: `/workspaces/${WS_A}/switch` })
    expect(ok.statusCode).toBe(200)
    expect(h.userUpdates).toEqual([{ current_workspace: WS_A }])
  })

  it('POST / refuses kind partner (400) and creates nothing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/workspaces',
      payload: { name: 'Vendors', slug: 'vendors', kind: 'partner' }
    })
    expect(res.statusCode).toBe(400)
    expect(h.inserts).toEqual([])
    const junk = await app.inject({
      method: 'POST',
      url: '/workspaces',
      payload: { name: 'X', slug: 'x', kind: 'other' }
    })
    expect(junk.statusCode).toBe(400)
    expect(h.inserts).toEqual([])
    const ok = await app.inject({
      method: 'POST',
      url: '/workspaces',
      payload: { name: 'Plain', slug: 'plain', kind: 'internal' }
    })
    expect(ok.statusCode).toBe(201)
    expect(h.inserts[0]?.kind).toBeUndefined()
  })

  it('GET / lists kind (null reads internal)', async () => {
    const res = await app.inject({ method: 'GET', url: '/workspaces' })
    expect(res.statusCode).toBe(200)
    const kinds = Object.fromEntries(
      (res.json().data as Array<{ id: string; kind: string }>).map((w) => [w.id, w.kind])
    )
    expect(kinds).toEqual({ [DEFAULT]: 'internal', [WS_A]: 'internal', [WS_P]: 'partner' })
  })
})
