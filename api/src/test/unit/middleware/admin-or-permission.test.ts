import type { FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// requireAdminOrPermission / adminOrPermissionRefusal (special permissions, Task 14): an admin
// passes as before, a holder of the key passes without becoming admin, everyone else gets the same
// refusal requireAdmin gives, and a key limited to named collections stays out either way.

const h = vi.hoisted(() => ({ holds: new Set<string>() }))
vi.mock('../../../services/special-permissions.js', async (orig) => ({
  ...(await orig<object>()),
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && h.holds.has(`${user.id}:${key}`))
  )
}))

const { adminOrPermissionRefusal } = await import('../../../middleware/authenticate.js')

const KEY = 'core.replays.watch'
const req = (over: Record<string, unknown>) => over as unknown as FastifyRequest

beforeEach(() => h.holds.clear())

describe('adminOrPermissionRefusal', () => {
  it('lets an admin through, holder or not', async () => {
    expect(await adminOrPermissionRefusal(req({ isAdmin: true, user: { id: 'a' } }), KEY)).toBe(
      null
    )
  })

  it('refuses a non-holder exactly as requireAdmin does', async () => {
    expect(await adminOrPermissionRefusal(req({ isAdmin: false, user: { id: 'p' } }), KEY)).toEqual(
      { error: 'Forbidden', code: 'ADMIN_ONLY' }
    )
    // A non-holder on a scoped key: ADMIN_ONLY first, as adminRefusal.
    expect(
      await adminOrPermissionRefusal(
        req({ isAdmin: false, user: { id: 'p', api_key_scopes: [] } }),
        KEY
      )
    ).toEqual({ error: 'Forbidden', code: 'ADMIN_ONLY' })
    expect(await adminOrPermissionRefusal(req({ isAdmin: false, user: null }), KEY)).toEqual({
      error: 'Forbidden',
      code: 'ADMIN_ONLY'
    })
  })

  it('lets a holder through for that key only, never as admin', async () => {
    h.holds.add(`p:${KEY}`)
    const r = req({ isAdmin: false, user: { id: 'p' } })
    expect(await adminOrPermissionRefusal(r, KEY)).toBe(null)
    expect(r.isAdmin).toBe(false)
    expect(await adminOrPermissionRefusal(r, 'core.imports.run')).toEqual({
      error: 'Forbidden',
      code: 'ADMIN_ONLY'
    })
  })

  it('keeps a key limited to named collections out, holder or admin', async () => {
    h.holds.add(`p:${KEY}`)
    const scoped = { api_key_scopes: [{ collection: 'x', actions: ['read'] }] }
    for (const isAdmin of [true, false])
      expect(
        (await adminOrPermissionRefusal(req({ isAdmin, user: { id: 'p', ...scoped } }), KEY))?.code
      ).toBe('API_KEY_SCOPE_MISSING')
  })
})
