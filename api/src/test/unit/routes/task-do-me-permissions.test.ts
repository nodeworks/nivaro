import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// GET /task-do/me decides whether the "Let AI do it" button shows. It must answer with the
// server's own rule (taskDoAccess → taskDoRoleAllows): a `perm:` entry in the allowed roles and
// core.ai.task_do admit their holders, exactly as the action itself does (Tasks 6/13 review).

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))
const who = vi.hoisted(() => ({ user: { id: 'u1', role: 'R1' } as Record<string, unknown> }))
vi.mock('../../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = who.user
    req.isAdmin = false
  }),
  requireAdmin: vi.fn(async () => {})
}))
const settings = vi.hoisted(() => ({
  value: {
    tasks_enabled: true,
    tickets_enabled: false,
    allowed_roles: ['R9'] as string[],
    ticket_categories: [] as number[]
  }
}))
vi.mock('../../../services/ai-task-do.js', async (orig) => {
  const real = await orig<typeof import('../../../services/ai-task-do.js')>()
  return { ...real, getTaskDoSettings: async () => settings.value }
})
const held = vi.hoisted(() => new Map<string, Set<string>>())
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async (u: { id: string }) => held.get(String(u.id)) ?? new Set()),
  hasPermission: vi.fn(
    async (u: { id: string } | null, key: string) =>
      !!u && (held.get(String(u.id))?.has(key) ?? false)
  )
}))

import { aiTaskDoRoutes } from '../../../routes/ai-task-do.js'

async function me() {
  const app = Fastify()
  await app.register(aiTaskDoRoutes, { prefix: '/api' })
  const res = await app.inject({ url: '/api/task-do/me' })
  await app.close()
  return res.json().data as { tasks: boolean; tickets: boolean }
}

beforeEach(() => {
  held.clear()
  who.user = { id: 'u1', role: 'R1' }
  settings.value = { ...settings.value, allowed_roles: ['R9'] }
})

describe('GET /task-do/me', () => {
  it('refuses a role outside the list; admits a listed role in any case', async () => {
    expect((await me()).tasks).toBe(false)
    who.user = { id: 'u2', role: 'r9' }
    expect((await me()).tasks).toBe(true)
  })

  it('admits a holder of core.ai.task_do beside the list', async () => {
    held.set('u1', new Set(['core.ai.task_do']))
    expect((await me()).tasks).toBe(true)
  })

  it('admits a holder of a perm: entry in the allowed roles, not anyone else', async () => {
    settings.value = { ...settings.value, allowed_roles: ['perm:custom.ai_helpers'] }
    expect((await me()).tasks).toBe(false)
    held.set('u1', new Set(['custom.ai_helpers']))
    expect((await me()).tasks).toBe(true)
  })
})
