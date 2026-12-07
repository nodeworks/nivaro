import { beforeEach, describe, expect, it, vi } from 'vitest'

// Final review M-5: the coalesced presence:changed that goes to every signed-in staff socket
// never names a partner account. The event still goes out (every Online list refreshes on any
// change, so admins and reachable staff still see a vendor arrive); the partner ids reach only
// the partner streams.

const state = vi.hoisted(() => ({
  partners: new Set<string>() as Set<string> | null,
  multi: false
}))
vi.mock('../../../services/partner-accounts.js', () => ({
  partnerAccountIdsOrNull: async () => state.partners
}))
vi.mock('../../../services/deployment-mode.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/deployment-mode.js')>()),
  isMultiTenant: () => state.multi
}))

const { staffPresencePayload } = await import('../../../services/partner/presence.js')
const { payloadFor } = await import('../../../services/presence-changed.js')

const STAFF = 'C0000000-0000-4000-8000-0000000000FF'
const VENDOR = 'A0000000-0000-4000-8000-00000000000A'

beforeEach(() => {
  state.partners = new Set([VENDOR])
  state.multi = false
})

describe('staff presence:changed payload (review M-5)', () => {
  it('drops partner ids and keeps staff ids', async () => {
    expect(await staffPresencePayload(payloadFor([VENDOR.toLowerCase(), STAFF]))).toEqual({
      user_id: STAFF,
      user_ids: [STAFF]
    })
  })

  it('a change of partners only still goes out, naming nobody', async () => {
    const p = await staffPresencePayload(payloadFor([VENDOR]))
    expect(p.user_ids).toEqual([])
    expect(p.user_id).toBeUndefined()
  })

  it('an unknown partner list names nobody (fail closed)', async () => {
    state.partners = null
    const p = await staffPresencePayload(payloadFor([STAFF, VENDOR]))
    expect(p.user_ids).toEqual([])
    expect(p.user_id).toBeUndefined()
  })

  it('keeps `many` (treat as everyone) and leaves a multi-tenant deployment as it was', async () => {
    const many = { ...payloadFor([VENDOR, STAFF]), many: true as const }
    expect((await staffPresencePayload(many)).many).toBe(true)
    state.multi = true
    expect(await staffPresencePayload(payloadFor([VENDOR, STAFF]))).toEqual(
      payloadFor([VENDOR, STAFF])
    )
  })
})
