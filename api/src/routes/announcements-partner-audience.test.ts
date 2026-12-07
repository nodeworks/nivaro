import { beforeEach, describe, expect, it, vi } from 'vitest'

// The audience of an announcement is the one place where skipping the partner account filter
// would leak: mail and SMS reach the person. No good list = refuse (503), never send.

const rows = [
  { id: 'staff-1', email: 's@x.test', phone: null, first_name: 'S', last_name: 'T', role: null },
  { id: 'p-1', email: 'p@x.test', phone: null, first_name: 'P', last_name: 'Q', role: null }
]
vi.mock('../db/index.js', () => {
  const chain: Record<string, unknown> = {}
  chain.where = () => chain
  chain.whereIn = () => chain
  chain.select = async () => rows
  const db = Object.assign(() => chain, { raw: () => ({}) })
  return { db, default: db }
})

const { resolveAudienceUsers } = await import('./announcements.js')
const { registerPartnerAccountListerForTest, resetPartnerAccountsForTest } = await import(
  '../services/partner-accounts.js'
)

describe('announcement audience and the partner account list', () => {
  beforeEach(() => {
    resetPartnerAccountsForTest()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('refuses with 503 PARTNER_LIST_UNAVAILABLE when no good list exists, and stays fast while backing off', async () => {
    let calls = 0
    registerPartnerAccountListerForTest(async () => {
      calls++
      throw new Error('db down')
    })
    await expect(resolveAudienceUsers({})).rejects.toMatchObject({
      statusCode: 503,
      code: 'PARTNER_LIST_UNAVAILABLE'
    })
    await expect(resolveAudienceUsers({})).rejects.toMatchObject({
      code: 'PARTNER_LIST_UNAVAILABLE'
    })
    expect(calls).toBe(1)
  })

  it('with a good list it leaves partner accounts out, and keeps using it when the lister later fails', async () => {
    let fail = false
    registerPartnerAccountListerForTest(async () => {
      if (fail) throw new Error('db down')
      return ['P-1']
    })
    expect((await resolveAudienceUsers({})).map((u) => u.id)).toEqual(['staff-1'])
    fail = true
    expect((await resolveAudienceUsers({})).map((u) => u.id)).toEqual(['staff-1'])
  })

  it('no lister registered: everyone, as before', async () => {
    expect((await resolveAudienceUsers({})).length).toBe(2)
  })
})
