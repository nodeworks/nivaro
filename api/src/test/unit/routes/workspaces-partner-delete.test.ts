import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

// The generic workspace delete never removes a partner workspace (its hosts, views and settings
// would be left behind): it points at the partner admin route.

vi.mock('../../../middleware/authenticate.js', () => {
  const ok = async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: 'admin-id' }
    req.isAdmin = true
  }
  return { authenticate: ok, requireAdmin: ok }
})
vi.mock('../../../middleware/workspace.js', () => ({
  fetchDefaultWorkspaceId: vi.fn(async () => 'W'),
  forgetPartnerWorkspaceIds: vi.fn()
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/quotas.js', () => ({ getUsage: vi.fn(async () => ({})) }))
vi.mock('../../../services/mail-branding.js', () => ({
  bustMailBrandingCache: vi.fn(),
  normalizeMailColor: vi.fn(),
  normalizeMailLogo: vi.fn()
}))
vi.mock('../../../db/raw-rows.js', () => ({ rawRows: vi.fn(() => []) }))
const sql = vi.hoisted(() => ({ ran: [] as string[] }))
vi.mock('../../../db/index.js', async () => {
  const { makeFakeDb } = await import('../../fake-sql.js')
  return {
    db: makeFakeDb((q) => {
      sql.ran.push(`${q.method} ${q.sql}`)
      if (q.method === 'first') return { id: 'P1', kind: 'partner' }
      return undefined
    })
  }
})

import { workspacesRoutes } from '../../../routes/workspaces.js'

describe('DELETE /workspaces/:id', () => {
  it('refuses a partner workspace with 409 and deletes nothing', async () => {
    const app = Fastify()
    await app.register(workspacesRoutes, { prefix: '/workspaces' })
    const res = await app.inject({ method: 'DELETE', url: '/workspaces/P1' })
    expect(res.statusCode).toBe(409)
    expect(res.body).toContain('partner admin routes')
    expect(sql.ran.some((s) => s.startsWith('del') || s.startsWith('delete'))).toBe(false)
    await app.close()
  })
})
