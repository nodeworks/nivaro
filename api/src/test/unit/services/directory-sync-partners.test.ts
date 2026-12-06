import { describe, expect, it, vi } from 'vitest'
import { type FakeQuery, makeFakeDb } from '../../fake-sql.js'

// The nightly directory check suspends people the staff directory no longer has. Partner people
// (vendor portal logins) are never in that directory: the check must not even read them, or every
// partner is locked out at the next run (staging 2026-12-06: 13 vendor logins suspended).

const seen: FakeQuery[] = []
const fake = makeFakeDb((q) => {
  seen.push(q)
  if (q.method === 'select' && /from \[nivaro_users\]/i.test(q.sql)) {
    return [
      {
        id: 'staff-1',
        email: 'gone@corp.example',
        account_kind: null,
        first_name: 'Gone',
        last_name: 'Person',
        status: 'active',
        directory_status: 'active',
        directory_id: null
      }
    ]
  }
  if (q.method === 'first') return undefined
  if (q.method === 'select') return []
  return 1
})

vi.mock('../../../db/index.js', () => ({
  db: fake,
  _staticDb: fake,
  _backgroundDb: null,
  resolveDb: () => fake
}))
vi.mock('../../../services/graph-directory.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/graph-directory.js')>()),
  directoryStatus: async () => ({ granted: true, configured: true }),
  findDirectoryUsers: async () => ({ byId: new Map(), byAddress: new Map() }),
  fetchDirectoryPhotos: async () => new Map()
}))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => {}) }))
vi.mock('../../../services/inactive-people-notice.js', () => ({
  noteUsersDeactivated: vi.fn(async () => {})
}))
vi.mock('../../../services/notification-channels.js', () => ({ notifyUser: vi.fn(async () => {}) }))
vi.mock('../../../services/office-geocode.js', () => ({ queueOfficeGeocode: vi.fn() }))

const { checkDirectory } = await import('../../../services/directory-sync.js')

describe('directory check and partner people', () => {
  it('never reads partner members, so it can never suspend one', async () => {
    seen.length = 0
    const summary = await checkDirectory(null, { suspend: true })
    const read = seen.find((q) => q.method === 'select' && /from \[nivaro_users\]/i.test(q.sql))
    expect(read?.sql).toMatch(
      /not exists \(select \* from \[nivaro_partner_members\] where \[nivaro_partner_members\]\.\[user_id\] = \[nivaro_users\]\.\[id\]\)/i
    )
    // The staff person who left is still suspended: only partners are spared.
    expect(summary.suspended).toBe(1)
  })
})
