import { beforeEach, describe, expect, it, vi } from 'vitest'

// "Why can't I?" for a move whose required_roles names `perm:<key>` (special permissions):
// judged with the gate's own rule (a holder hears no role reason), and a perm: entry is never
// sent into the nivaro_roles uuid lookup — it is named by its permission's label.

const OPEN_WHEN = JSON.stringify({
  workflows: [{ field: '$state', op: 'neq', value: 'waiting_on_po' }]
})

vi.mock('../../../services/access-explain.js', () => ({
  explainAccess: vi.fn(async () => ({ access: true, reasons: [] })),
  viewerSafeReasons: (r: unknown[]) => r
}))
vi.mock('../../../services/permissions.js', () => ({
  applyRowFilter: vi.fn(),
  can: vi.fn(async () => true),
  getRowFilter: vi.fn(async () => null)
}))
vi.mock('../../../services/lock-presence.js', () => ({ lockIsLive: () => false }))
vi.mock('../../../services/owner-explain.js', () => ({
  explainRecordOwners: vi.fn(async () => ({ owners: [{ name: 'Pat Lee', unavailable: false }] }))
}))

const held = vi.hoisted(() => new Set<string>())
vi.mock('../../../services/special-permissions.js', () => ({
  permissionsOf: vi.fn(async () => new Set(held)),
  hasPermission: vi.fn(async (_u: unknown, k: string) => held.has(k))
}))
const named = vi.hoisted(() => ({ asked: [] as string[][] }))
vi.mock('../../../services/transition-refusal-words.js', async (orig) => {
  const real = await orig<typeof import('../../../services/transition-refusal-words.js')>()
  return {
    ...real,
    roleNames: vi.fn(async (roles: string[]) => {
      named.asked.push(roles)
      return roles.map((r) => (r.startsWith('perm:') ? 'anyone with \u201cGo\u201d' : r))
    })
  }
})
const main = vi.hoisted(() => ({
  instance: { id: 'inst-main', current_state: 'S-PO', template: 'tpl' } as Record<string, unknown>
}))
vi.mock('../../../services/branch-instances.js', () => ({
  findRecordInstance: vi.fn(async () => main.instance)
}))

const holds = false
vi.mock('../../../services/record-access.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/record-access.js')>()
  return {
    ...real,
    checkTransitionOwner: vi.fn(
      async (o: {
        collection: string
        item: string
        instanceId: string
        openWhen?: unknown
        isAdmin: boolean
      }) =>
        o.isAdmin
          ? { allowed: true, message: '', is_owner: false, is_creator: false }
          : real.settleOwnerVerdict(
              o,
              { is_owner: false, state: 'Waiting on PO', assigned_owners: ['Pat Lee'] },
              false,
              {
                holds: async () => holds,
                stateLabels: async () => new Map([['waiting_on_po', 'Waiting on PO']])
              }
            )
    )
  }
})

vi.mock('../../../db/index.js', () => ({
  db: vi.fn((t: string) => {
    const rows: Record<string, unknown> = {
      nivaro_workflow_transitions: {
        template: 'tpl',
        label: 'Send Back',
        from_state: null,
        required_roles: JSON.stringify(['perm:custom.go']),
        require_owner: 0,
        open_when: null
      },
      nivaro_workflow_instances: { id: 'inst-1', current_state: 'S-PO' },
      nivaro_users: { id: 'u-1', role: 'R' }
    }
    const c: Record<string, unknown> = {}
    for (const m of ['where', 'whereIn', 'leftJoin', 'orderBy', 'orderByRaw', 'select'])
      c[m] = vi.fn(() => c)
    c.first = vi.fn(() => Promise.resolve(t.startsWith('nivaro_item_locks') ? null : rows[t]))
    c.catch = (fn: unknown) => Promise.resolve(c).catch(fn as never)
    return c
  })
}))

import { db } from '../../../db/index.js'
import { explainDenied } from '../../../services/denied-explain.js'

const user = { id: 'u-1', role: 'R' } as never
const ask = () =>
  explainDenied(user, false, {
    collection: 'workflows',
    id: '7',
    action: 'transition',
    transitionId: 'T-GO'
  })

beforeEach(() => {
  vi.clearAllMocks()
  held.clear()
  named.asked.length = 0
})

describe('explainDenied — perm: entries in required_roles', () => {
  it('a holder hears no role reason', async () => {
    held.add('custom.go')
    const ex = await ask()
    expect(ex.reasons.find((r) => r.type === 'transition_roles')).toBeUndefined()
  })

  it('a non-holder hears the permission by label; nivaro_roles is never asked', async () => {
    const ex = await ask()
    expect(ex.reasons.find((r) => r.type === 'transition_roles')?.message).toContain(
      'anyone with \u201cGo\u201d'
    )
    expect(vi.mocked(db).mock.calls.some(([t]) => t === 'nivaro_roles')).toBe(false)
  })
})
