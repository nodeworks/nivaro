import { beforeEach, describe, expect, it, vi } from 'vitest'

// Security review of M-3: a replica that hears another one replaced the outside media server
// drops its cached settings at once and, when the copy it held named that server, retires it.

const h = vi.hoisted(() => ({ stored: {} as Record<string, unknown> }))
vi.mock('./instance-row.js', () => ({
  instanceValue: async () => ({ row: null, value: h.stored }),
  saveInstanceValue: async () => undefined
}))

const s = await import('./huddle-settings.js')

const oldSrv = {
  outside_livekit_url: 'wss://old.example',
  outside_livekit_api_key: 'k',
  outside_livekit_api_secret: 'sec'
}

beforeEach(() => {
  s.bustHuddleSettingsCache()
  s.retiredOutsideServers(null, Number.MAX_SAFE_INTEGER)
})

describe('heardHuddleSettingsChange', () => {
  it('drops the cached copy at once and retires the replaced server it named', async () => {
    h.stored = { ...oldSrv }
    expect(s.outsideSfuServer(await s.getHuddleSettings())?.livekit_url).toBe('wss://old.example')
    h.stored = {}
    // Still the cached copy (30 s)…
    expect(s.outsideSfuServer(await s.getHuddleSettings())).not.toBeNull()
    const fp = s.outsideServerFingerprint({
      livekit_url: 'WSS://old.example/',
      livekit_api_key: 'k',
      livekit_api_secret: 'other'
    })
    s.heardHuddleSettingsChange('', fp, 60_000, 1_000)
    // …until another replica's change is heard: the next read is fresh.
    expect(s.outsideSfuServer(await s.getHuddleSettings())).toBeNull()
    expect(s.retiredOutsideServers(null, 2_000).map((x) => x.livekit_url)).toEqual([
      'wss://old.example'
    ])
    expect(s.retiredOutsideServers(null, 61_001)).toEqual([])
  })

  it('never retires a server the change did not replace, nor the current one', async () => {
    h.stored = { ...oldSrv }
    await s.getHuddleSettings()
    s.heardHuddleSettingsChange('', '0000000000000000', 60_000, 1_000)
    expect(s.retiredOutsideServers(null, 2_000)).toEqual([])
    const server = s.outsideSfuServer(s.normalizeHuddleSettings(oldSrv))
    s.retireOutsideServer(server!, 9_000)
    expect(s.retiredOutsideServers(server, 2_000)).toEqual([])
    expect(s.retiredOutsideServers(null, 2_000)).toEqual([server])
  })
})
