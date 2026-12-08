import { beforeEach, describe, expect, it, vi } from 'vitest'

// Review M-3: the huddle settings cache is per replica (30 s). After the outside media server is
// cleared or changed, another replica may still mint tokens for the OLD server for up to 30 s
// after the first close ran — connections nothing could evict later. The old server's rooms of
// ours are closed at once AND once more after the other replicas' caches have expired.

const h = vi.hoisted(() => ({ closes: [] as Array<{ url: string; prefix: string }> }))
vi.mock('./huddle-sfu.js', async (orig) => ({
  ...(await orig<typeof import('./huddle-sfu.js')>()),
  sfuCloseAllRooms: vi.fn(async (s: { livekit_url: string }, o: { prefix: string }) => {
    h.closes.push({ url: s.livekit_url, prefix: o.prefix })
    return 0
  })
}))

const { closeOldOutsideCalls, OUTSIDE_CLOSE_AGAIN_MS } = await import('./huddle-outside.js')
const { normalizeHuddleSettings } = await import('./huddle-settings.js')

const old = normalizeHuddleSettings({
  outside_livekit_url: 'wss://old.example',
  outside_livekit_api_key: 'k',
  outside_livekit_api_secret: 's'
})
const moved = normalizeHuddleSettings({
  outside_livekit_url: 'wss://new.example',
  outside_livekit_api_key: 'k',
  outside_livekit_api_secret: 's'
})

beforeEach(() => {
  h.closes.length = 0
})

describe('closeOldOutsideCalls', () => {
  it('closes the old server now and again once every replica stopped minting for it', async () => {
    const timers: Array<{ fn: () => void; ms: number }> = []
    const later = (fn: () => void, ms: number) => {
      timers.push({ fn, ms })
    }
    expect(closeOldOutsideCalls(old, moved, () => {}, later)).toBe(true)
    await vi.waitFor(() => expect(h.closes).toHaveLength(1))
    expect(h.closes[0].url).toBe('wss://old.example')
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(OUTSIDE_CLOSE_AGAIN_MS)
    expect(OUTSIDE_CLOSE_AGAIN_MS).toBeGreaterThan(30_000)
    timers[0].fn()
    await vi.waitFor(() => expect(h.closes).toHaveLength(2))
    expect(h.closes[1]).toEqual(h.closes[0])
  })

  it('does nothing when the outside server did not change; a cleared server is closed', () => {
    const later = vi.fn()
    expect(closeOldOutsideCalls(old, old, () => {}, later)).toBe(false)
    expect(closeOldOutsideCalls(normalizeHuddleSettings({}), moved, () => {}, later)).toBe(false)
    expect(later).not.toHaveBeenCalled()
    expect(closeOldOutsideCalls(old, normalizeHuddleSettings({}), () => {}, later)).toBe(true)
    expect(later).toHaveBeenCalledTimes(1)
  })

  it('a failed close only warns (both times)', async () => {
    const { sfuCloseAllRooms } = await import('./huddle-sfu.js')
    vi.mocked(sfuCloseAllRooms).mockRejectedValueOnce(new Error('down'))
    const warn = vi.fn()
    closeOldOutsideCalls(old, moved, warn, () => {})
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
  })
})
