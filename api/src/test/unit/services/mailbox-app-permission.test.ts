import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appMailReadPermission,
  forgetAppMailRead,
  mailReadFromRoles
} from '../../../services/mailboxes/app-permission.js'

// The Connected mailboxes card says whether the app token carries application Mail.Read, read
// from the token's own `roles` claim (what was consented). No network: a fake token endpoint.

const jwt = (payload: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`
const reg = { tenant: 'tenant-1', clientId: 'client-1', secret: 's'.repeat(32) }
const answering = (body: Record<string, unknown>, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }))

beforeEach(() => forgetAppMailRead())

describe('application Mail.Read detection', () => {
  it('roles decide: Mail.Read or Mail.ReadWrite = granted, scopes alone = missing', () => {
    expect(mailReadFromRoles(['User.Read.All', 'Mail.Read'])).toBe('granted')
    expect(mailReadFromRoles(['Mail.ReadWrite'])).toBe('granted')
    expect(mailReadFromRoles(['User.Read.All'])).toBe('missing')
    expect(mailReadFromRoles(['Mail.ReadBasic.All'])).toBe('missing')
  })

  it('a token with the role answers granted', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['Mail.Read'] }), expires_in: 3600 })
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('granted')
    expect(r.detail).toBeNull()
  })

  it('a token without it answers missing, with what to do', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['User.Read.All'] }) })
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('missing')
    expect(r.detail).toMatch(/APPLICATION permission/)
  })

  it('a refused token call is unknown, never missing', async () => {
    const fetch = answering({ error: 'invalid_client' }, 401)
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('unknown')
    expect(r.detail).toMatch(/invalid_client/)
  })

  it('remembers 10 minutes per registration; fresh asks again', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['Mail.Read'] }) })
    await appMailReadPermission(reg, { fetch, now: 1_000_000 })
    await appMailReadPermission(reg, { fetch, now: 1_000_000 + 9 * 60_000 })
    expect(fetch).toHaveBeenCalledTimes(1)
    await appMailReadPermission(reg, { fetch, now: 1_000_000 + 9 * 60_000, fresh: true })
    expect(fetch).toHaveBeenCalledTimes(2)
    await appMailReadPermission({ ...reg, clientId: 'client-2' }, { fetch, now: 1_000_000 })
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
