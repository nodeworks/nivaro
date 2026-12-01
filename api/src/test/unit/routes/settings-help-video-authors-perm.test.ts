import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FakeQuery } from '../../fake-sql.js'

// Special permissions (Task 6, Review Focus 3): a `perm:<key>` entry saved as a help-video author
// role through PATCH /settings is stored verbatim (never upper-cased), reads back verbatim and
// admits holders of that key; a malformed entry is refused.

vi.mock('../../../middleware/authenticate.js', () => {
  const authenticate = vi.fn(
    async (req: {
      headers: Record<string, string | undefined>
      user?: unknown
      isAdmin?: boolean
    }) => {
      const who = req.headers['x-test-user']
      if (!who) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
      req.user =
        who === 'scoped-admin'
          ? { id: who, api_key_scopes: [{ collection: 'po', actions: ['read'] }] }
          : { id: who }
      req.isAdmin = who === 'admin' || who === 'scoped-admin'
    }
  )
  return {
    authenticate,
    requireAdmin: vi.fn(async (req: { isAdmin?: boolean }, reply: unknown) => {
      await authenticate(req as never)
      if (!req.isAdmin) throw Object.assign(new Error('Forbidden'), { statusCode: 403 })
      void reply
    })
  }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/formula-context.js', () => ({ bustFormulaContextCache: vi.fn() }))
vi.mock('../../../services/mail.js', () => ({ sendRawMail: vi.fn() }))
vi.mock('../../../services/teams-bot/config.js', () => ({ bustTeamsBotConfig: vi.fn() }))
vi.mock('../../../services/sms.js', () => ({ sendSms: vi.fn() }))
vi.mock('../../../services/mail-branding.js', () => ({ bustMailBrandingCache: vi.fn() }))
vi.mock('../../../services/session-replay-settings.js', () => ({
  REPLAY_SETTINGS_KEYS: [],
  applyReplaySettingsPatch: vi.fn(() => null)
}))
vi.mock('../../../services/settings-overrides.js', () => ({
  bustInstanceOverridesCache: vi.fn(),
  envOverrideKeys: vi.fn(() => []),
  envOverrideMap: vi.fn(() => ({})),
  describeEnvOverrides: vi.fn(() => []),
  INSTANCE_RESERVED_KEYS: [],
  instanceKey: vi.fn(() => 'test'),
  withoutReservedKeys: vi.fn((x: unknown) => x)
}))
vi.mock('../../../services/security.js', () => ({
  maintenanceState: vi.fn(async () => ({ on: false, source: 'none' })),
  bustMaintenanceCache: vi.fn(),
  clearMaintenanceOverride: vi.fn(async () => {})
}))

vi.mock('../../../services/graph-directory.js', () => ({ resetDirectoryToken: vi.fn() }))
vi.mock('../../../services/help-video-render.js', () => ({ queueRender: vi.fn() }))
const held = vi.hoisted(() => new Map<string, Set<string>>())
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async (u: { id: string }) => held.get(String(u.id)) ?? new Set()),
  hasPermission: vi.fn(
    async (u: { id: string } | null, key: string) =>
      !!u && (held.get(String(u.id))?.has(key) ?? false)
  )
}))

const ROW = vi.hoisted(() => ({ id: 1, help_video_author_roles: null as string | null }))
const sql = vi.hoisted(() => ({ ran: [] as FakeQuery[] }))
vi.mock('../../../db/index.js', async () => {
  const { makeFakeDb } = await import('../../fake-sql.js')
  return {
    db: makeFakeDb((q) => {
      sql.ran.push(q)
      if (q.method === 'update') return 1
      return q.method === 'first' ? { ...ROW } : [{ ...ROW }]
    })
  }
})

import { settingsRoutes } from '../../../routes/settings.js'
import { authorRoleIds, bustAuthorRoleCache, isAuthor } from '../../../services/help-videos.js'

async function buildApp() {
  const app = Fastify()
  await app.register(settingsRoutes, { prefix: '/settings' })
  await app.ready()
  return app
}

const ROLE = 'aaaaaaaa-1111-4111-8111-111111111111'
const ENTRY = 'perm:custom.Video_Crew'

beforeEach(() => {
  sql.ran.length = 0
  ROW.help_video_author_roles = null
  held.clear()
  bustAuthorRoleCache()
})
afterEach(() => bustAuthorRoleCache())

/** The value the update wrote to `col` (bindings follow the SET list order). */
function written(col: string): unknown {
  const update = sql.ran.find((q) => q.method === 'update')!
  const cols = [...update.sql.matchAll(/\[([a-z0-9_]+)\] = @p\d+/g)].map((m) => m[1])
  const i = cols.indexOf(col)
  return i < 0 ? undefined : update.bindings[i]
}

describe('help-video author roles: perm: entries round-trip', () => {
  it('saves a perm: entry verbatim, reads it back verbatim, admits its holder', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'PATCH',
      url: '/settings',
      headers: { 'x-test-user': 'admin' },
      payload: { help_video_author_roles: [ROLE, ENTRY] }
    })
    expect(res.statusCode).toBe(200)
    const stored = written('help_video_author_roles')
    expect(JSON.parse(String(stored))).toEqual([ROLE, ENTRY])
    await app.close()

    // Reload: the service reads the stored row.
    ROW.help_video_author_roles = String(stored)
    bustAuthorRoleCache()
    expect(await authorRoleIds()).toEqual([ROLE.toUpperCase(), ENTRY])
    held.set('h1', new Set(['custom.Video_Crew']))
    const other = 'bbbbbbbb-2222-4222-8222-222222222222'
    expect(await isAuthor({ id: 'h1', role: other } as never, false)).toBe(true)
    expect(await isAuthor({ id: 'n1', role: other } as never, false)).toBe(false)
    expect(await isAuthor({ id: 'm1', role: ROLE.toLowerCase() } as never, false)).toBe(true)
  })

  it('refuses an entry that is neither a role id nor perm:<key>', async () => {
    const app = await buildApp()
    for (const bad of ['perm:', 'perm:bad key', 'admins', 'PERM:x']) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/settings',
        headers: { 'x-test-user': 'admin' },
        payload: { help_video_author_roles: [bad] }
      })
      expect(res.statusCode).toBe(400)
    }
    expect(sql.ran.some((q) => q.method === 'update')).toBe(false)
    await app.close()
  })
})
