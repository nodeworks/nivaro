import { beforeEach, describe, expect, it, vi } from 'vitest'

// Review M-4: the Hub may set this app's INTERNAL LiveKit server. Set to the vendor (outside)
// media server, internal staff calls would silently move onto the public vendor server — refused
// exactly as the admin's own save is (OUTSIDE_MEDIA_SAME_SERVER), and nothing is written.

const h = vi.hoisted(() => ({ stored: {} as Record<string, unknown>, saved: [] as unknown[] }))
vi.mock('../../db/index.js', () => ({ db: () => ({}) }))
vi.mock('../activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../huddle-settings.js', async (orig) => {
  const real = await orig<typeof import('../huddle-settings.js')>()
  return {
    ...real,
    getHuddleSettings: async () => real.normalizeHuddleSettings(h.stored),
    bustHuddleSettingsCache: () => undefined,
    saveHuddleSettings: async (patch: unknown) => {
      h.saved.push(patch)
      return real.mergeHuddlePatch(real.normalizeHuddleSettings(h.stored), patch)
    }
  }
})

const { applyHubSettings } = await import('./settings-apply.js')

beforeEach(() => {
  h.saved.length = 0
  h.stored = {
    livekit_url: 'wss://inside.example',
    outside_livekit_url: 'wss://vendors.example/',
    outside_livekit_api_key: 'ok',
    outside_livekit_api_secret: 'os'
  }
})

describe('applyHubSettings and the outside media server', () => {
  it('refuses the internal server set to the vendor server; nothing is written', async () => {
    const r = await applyHubSettings({
      settings: { huddle_livekit_url: 'WSS://vendors.example', huddle_livekit_key: 'x' }
    })
    expect(r).toMatchObject({ ok: false, status: 409, code: 'OUTSIDE_MEDIA_SAME_SERVER' })
    expect(h.saved).toEqual([])
  })

  it('any other internal server is saved as before', async () => {
    const r = await applyHubSettings({ settings: { huddle_livekit_url: 'wss://inside2.example' } })
    expect(r).toEqual({ ok: true, applied: ['huddle_livekit_url'] })
    expect(h.saved).toEqual([{ livekit_url: 'wss://inside2.example' }])
  })
})
