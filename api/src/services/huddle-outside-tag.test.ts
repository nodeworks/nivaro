import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Review M-2: the outside room tag names THIS app's rooms on a shared vendor media server. On a
// Hub shared deployment one process serves many apps, so the tag carries the app too — one app
// changing its outside server must never close another app's calls.

const t = vi.hoisted(() => ({ tenant: '' }))
vi.mock('./tenant-rooms.js', () => ({ currentTenantKey: () => t.tenant }))
vi.mock('./instance-key.js', () => ({ instanceKey: () => 'INSTANCE' }))
const cfg = vi.hoisted(() => ({
  SESSION_SECRET: 's'.repeat(40),
  PUBLIC_URL: 'https://efp.example',
  ADMIN_URL: 'https://efp.example'
}))
vi.mock('../config.js', () => ({ config: cfg }))

const { outsideRoomTag } = await import('./huddle-outside.js')

afterEach(() => {
  vi.unstubAllEnvs()
  t.tenant = ''
})

describe('outsideRoomTag', () => {
  it('self-hosted: the deployment tag (secret, instance and its own address), no tenant', () => {
    const want = createHmac('sha256', 's'.repeat(40))
      .update('outside-sfu\u0000INSTANCE\u0000https://efp.example\u0000https://efp.example')
      .digest('hex')
      .slice(0, 10)
    expect(outsideRoomTag()).toBe(want)
    t.tenant = 'IGNORED'
    expect(outsideRoomTag()).toBe(want)
  })

  it('two environments sharing secret and instance name still differ by their address (N-3)', () => {
    const staging = outsideRoomTag()
    cfg.ADMIN_URL = 'https://efp-staging.example/'
    cfg.PUBLIC_URL = 'https://efp-staging.example'
    try {
      expect(outsideRoomTag()).not.toBe(staging)
      // Case and a trailing slash are the same address.
      const one = outsideRoomTag()
      cfg.ADMIN_URL = 'HTTPS://efp-staging.example'
      expect(outsideRoomTag()).toBe(one)
    } finally {
      cfg.ADMIN_URL = 'https://efp.example'
      cfg.PUBLIC_URL = 'https://efp.example'
    }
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
