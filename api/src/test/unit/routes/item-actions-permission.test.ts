import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// An item action may name a special permission beside `admin_only`: an administrator or a holder
// gets the button and may run it; everyone else is refused exactly as an admin-only action.
const state = vi.hoisted(() => ({
  actions: new Map<string, Record<string, unknown>>(),
  isAdmin: false,
  held: new Set<string>(),
  scopes: null as null | Array<{ collection: string; actions: string[] }>,
  throws: false,
  asked: [] as Array<{ user: unknown; key: string }>
}))

vi.mock('../../../middleware/authenticate.js', () => ({
  authenticate: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'U1', role: 'R1', ...(state.scopes ? { api_key_scopes: state.scopes } : {}) }
    req.isAdmin = state.isAdmin
  },
  requireAuth: async () => {}
}))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: async (user: unknown, key: string) => {
    state.asked.push({ user, key })
    if (state.throws) throw new Error('db down')
    return state.held.has(key)
  }
}))
vi.mock('../../../services/permissions.js', () => ({ can: async () => true }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn() }))
vi.mock('../../../services/items.js', () => ({
  readOne: async (_u: unknown, _c: string, id: string) => ({ id }),
  canUpdateItem: async () => true
}))
vi.mock('../../../services/edit-lock.js', () => ({
  EDIT_LOCKED: 'EDIT_LOCKED',
  EditLockedError: class extends Error {},
  assertNotEditLocked: async () => {}
}))
vi.mock('../../../extensions/item-actions.js', () => ({
  itemActionRegistry: {
    get: (id: string) => state.actions.get(id),
    list: () => [...state.actions.values()]
  }
}))

import { extensionRegistryRoutes } from '../../../routes/extension-registry.js'
import { itemActionsRoutes } from '../../../routes/item-actions.js'
import { itemActionRestricted } from '../../../services/item-action-access.js'

const execute = vi.fn()

async function app() {
  const a = Fastify()
  await a.register(itemActionsRoutes)
  return a
}

beforeEach(() => {
  state.isAdmin = false
  state.held = new Set()
  state.scopes = null
  state.throws = false
  state.asked = []
  execute.mockReset().mockResolvedValue({ message: 'pushed' })
  state.actions = new Map<string, Record<string, unknown>>([
    [
      'push',
      {
        id: 'push',
        label: 'Push to Fusion',
        collections: ['workflows'],
        admin_only: true,
        permission: 'efp.fusion_push_production',
        execute
      }
    ],
    ['admin', { id: 'admin', label: 'Close out', admin_only: true, execute }],
    ['open', { id: 'open', label: 'Refresh', execute }]
  ])
})

const listed = async () =>
  (
    (await (await app()).inject({ url: '/item-actions/registered?collection=workflows' })).json()
      .data as Array<{ id: string }>
  ).map((a) => a.id)

const run = async (id: string) =>
  (await app()).inject({
    method: 'POST',
    url: `/item-actions/${id}/execute`,
    payload: { collection: 'workflows', itemId: 7 }
  })

describe('item action permission', () => {
  it('a holder is offered the action and may run it', async () => {
    state.held.add('efp.fusion_push_production')
    expect(await listed()).toEqual(['push', 'open'])
    const res = await run('push')
    expect(res.statusCode).toBe(200)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(state.asked.at(-1)).toEqual({
      user: { id: 'U1', role: 'R1' },
      key: 'efp.fusion_push_production'
    })
  })

  it('a non-holder is offered neither restricted action and is refused like admin-only', async () => {
    expect(await listed()).toEqual(['open'])
    const res = await run('push')
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({
      error: 'Push to Fusion needs a special permission you do not have',
      code: 'ADMIN_ONLY'
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('a key never opens a plain admin-only action', async () => {
    state.held.add('efp.fusion_push_production')
    const res = await run('admin')
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({
      error: 'Close out is for administrators only',
      code: 'ADMIN_ONLY'
    })
  })

  it('an administrator runs every action without a permission read', async () => {
    state.isAdmin = true
    expect(await listed()).toEqual(['push', 'admin', 'open'])
    expect((await run('push')).statusCode).toBe(200)
    expect(state.asked).toEqual([])
  })

  it('choices and preflight refuse a non-holder the same way', async () => {
    const a = await app()
    for (const path of ['choices', 'preflight']) {
      const res = await a.inject({ url: `/item-actions/push/${path}?collection=workflows&item=7` })
      expect(res.statusCode).toBe(403)
      expect(res.json().code).toBe('ADMIN_ONLY')
    }
  })

  it('a holder on an API key limited to named collections is refused, never asked', async () => {
    state.held.add('efp.fusion_push_production')
    state.scopes = [{ collection: 'workflows', actions: ['read', 'update'] }]
    expect(await listed()).toEqual(['open'])
    const res = await run('push')
    expect(res.statusCode).toBe(403)
    expect(execute).not.toHaveBeenCalled()
    expect(state.asked).toEqual([])
  })

  it('a permission check that throws fails closed', async () => {
    state.held.add('efp.fusion_push_production')
    state.throws = true
    expect(await listed()).toEqual(['open'])
    expect((await run('push')).statusCode).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  it('/extension-registry offers restricted actions only to an administrator or a holder', async () => {
    const a = Fastify()
    await a.register(extensionRegistryRoutes)
    const ids = async () =>
      (
        (await a.inject({ url: '/extension-registry?collection=workflows' })).json().data
          .itemActions as Array<{ id: string }>
      ).map((x) => x.id)
    expect(await ids()).toEqual(['open'])
    state.held.add('efp.fusion_push_production')
    expect(await ids()).toEqual(['push', 'open'])
    state.isAdmin = true
    expect(await ids()).toEqual(['push', 'admin', 'open'])
  })

  it('restricted = admin_only or a named permission', () => {
    expect(itemActionRestricted({})).toBe(false)
    expect(itemActionRestricted({ admin_only: true })).toBe(true)
    expect(itemActionRestricted({ permission: 'x.y' })).toBe(true)
    expect(itemActionRestricted({ permission: '  ' })).toBe(false)
  })
})
