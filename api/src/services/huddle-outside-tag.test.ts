import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Review M-2: the outside room tag names THIS app's rooms on a shared vendor media server. On a
// Hub shared deployment one process serves many apps, so the tag carries the app too — one app
// changing its outside server must never close another app's calls.

const t = vi.hoisted(() => ({ tenant: '' }))
vi.mock('./tenant-rooms.js', () => ({ currentTenantKey: () => t.tenant }))
vi.mock('./instance-key.js', () => ({ instanceKey: () => 'INSTANCE' }))
vi.mock('../config.js', () => ({ config: { SESSION_SECRET: 's'.repeat(40) } }))

const { outsideRoomTag } = await import('./huddle-outside.js')

afterEach(() => {
  vi.unstubAllEnvs()
  t.tenant = ''
})

describe('outsideRoomTag', () => {
  it('self-hosted: the deployment tag, unchanged by any tenant value', () => {
    const want = createHmac('sha256', 's'.repeat(40))
      .update('outside-sfu\u0000INSTANCE')
      .digest('hex')
      .slice(0, 10)
    expect(outsideRoomTag()).toBe(want)
  })

  it('Hub shared deployment: each app gets its own tag', () => {
    vi.stubEnv('HUB_SHARED_DEPLOYMENT', 'shared-a')
    t.tenant = 'APP-1'
    const one = outsideRoomTag()
    t.tenant = 'APP-2'
    const two = outsideRoomTag()
    expect(one).not.toBe(two)
    expect(one).toMatch(/^[0-9a-f]{10}$/)
    t.tenant = 'APP-1'
    expect(outsideRoomTag()).toBe(one)
  })
})
