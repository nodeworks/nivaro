import { beforeEach, describe, expect, it, vi } from 'vitest'

// Review M-3 + its security review: the huddle settings are cached per replica (30 s) and an
// outside token lives 120 s. After the outside media server is cleared or changed, a stale
// replica could mint an old-server token until its copy expires and that token could connect up
// to 120 s later — a connection nothing could evict afterwards. Fail closed: the other replicas
// are told at once (announce), the old server is retired here (the reconcile sweep closes our
// rooms there), and our rooms on it are closed now and every 30 s until cache TTL + token TTL +
// margin has passed, bounded; a switch back to the old server stops the closes.

const h = vi.hoisted(() => ({
  closes: [] as Array<{ url: string; prefix: string }>,
  opts: [] as unknown[]
}))
vi.mock('./huddle-sfu.js', async (orig) => ({
  ...(await orig<typeof import('./huddle-sfu.js')>()),
  sfuCloseAllRooms: vi.fn(async (s: { livekit_url: string }, o: { prefix: string }) => {
    h.closes.push({ url: s.livekit_url, prefix: o.prefix })
    h.opts.push(o)
    return 0
  })
}))

const { closeOldOutsideCalls, OUTSIDE_CLOSE_EVERY_MS, OUTSIDE_RETIRE_WINDOW_MS } = await import(
  './huddle-outside.js'
)
const {
  HUDDLE_SETTINGS_CACHE_MS,
  normalizeHuddleSettings,
  outsideServerFingerprint,
  outsideSfuServer,
  retiredOutsideServers
} = await import('./huddle-settings.js')
const { LIVEKIT_REFRESHED_TOKEN_TTL_S, OUTSIDE_SFU_TOKEN_TTL_S } = await import('./huddle-sfu.js')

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
const none = normalizeHuddleSettings({})

beforeEach(() => {
  h.closes.length = 0
  // Forget earlier retirements: a window in the past drops them.
  retiredOutsideServers(null, Number.MAX_SAFE_INTEGER)
})

function timers() {
  const list: Array<{ fn: () => void; ms: number }> = []
  return { list, later: (fn: () => void, ms: number) => void list.push({ fn, ms }) }
}

describe('closeOldOutsideCalls', () => {
  it('the window covers a stale copy plus a full token life plus a margin', () => {
    expect(OUTSIDE_RETIRE_WINDOW_MS).toBeGreaterThanOrEqual(
      HUDDLE_SETTINGS_CACHE_MS + OUTSIDE_SFU_TOKEN_TTL_S * 1000 + 30_000
    )
    // Review N-2: also a token LiveKit refreshed for someone connected at the change.
    expect(OUTSIDE_RETIRE_WINDOW_MS).toBeGreaterThanOrEqual(
      HUDDLE_SETTINGS_CACHE_MS + LIVEKIT_REFRESHED_TOKEN_TTL_S * 1000 + 30_000
    )
    expect(OUTSIDE_CLOSE_EVERY_MS).toBeLessThanOrEqual(30_000)
  })

  it('announces, retires, closes now and every 30 s until the window passed (bounded)', async () => {
    const t = timers()
    const announced: string[] = []
    const ok = closeOldOutsideCalls(old, moved, () => {}, {
      later: t.later,
      announce: (fp) => announced.push(fp),
      current: async () => moved,
      now: () => 1_000
    })
    expect(ok).toBe(true)
    const oldServer = outsideSfuServer(old)
    expect(announced).toEqual([outsideServerFingerprint(oldServer!)])
    expect(retiredOutsideServers(outsideSfuServer(moved), 2_000)).toEqual([oldServer])
    expect(retiredOutsideServers(null, 1_000 + OUTSIDE_RETIRE_WINDOW_MS + 1)).toEqual([])
    await vi.waitFor(() => expect(h.closes).toHaveLength(1))
    expect(t.list.map((x) => x.ms)).toEqual(
      Array.from(
        { length: Math.floor(OUTSIDE_RETIRE_WINDOW_MS / OUTSIDE_CLOSE_EVERY_MS) },
        (_, i) => (i + 1) * OUTSIDE_CLOSE_EVERY_MS
      )
    )
    expect(t.list.at(-1)!.ms).toBeLessThanOrEqual(OUTSIDE_RETIRE_WINDOW_MS)
    for (const x of t.list) x.fn()
    await vi.waitFor(() => expect(h.closes).toHaveLength(1 + t.list.length))
    expect(new Set(h.closes.map((c) => `${c.url}|${c.prefix}`)).size).toBe(1)
    expect(h.closes[0].url).toBe('wss://old.example')
  })

  it('every close also takes the recorded room names and a previous tag (tag change mid-call)', async () => {
    const t = timers()
    h.opts.length = 0
    let n = 0
    closeOldOutsideCalls(old, moved, () => {}, {
      later: t.later,
      current: async () => moved,
      known: async () => ({
        prefixes: ['nvr-oprevtag000-'],
        names: [`nvr-orecorded0${n++}-x`]
      })
    })
    await vi.waitFor(() => expect(h.opts).toHaveLength(1))
    expect(h.opts[0]).toMatchObject({
      prefixes: ['nvr-oprevtag000-'],
      names: ['nvr-orecorded00-x']
    })
    t.list[0].fn()
    // Read again at each close (a room recorded meanwhile is covered too).
    await vi.waitFor(() => expect(h.opts).toHaveLength(2))
    expect(h.opts[1]).toMatchObject({ names: ['nvr-orecorded01-x'] })
  })

  it('a switch back to the old server stops the repeated closes', async () => {
    const t = timers()
    closeOldOutsideCalls(old, none, () => {}, { later: t.later, current: async () => old })
    await vi.waitFor(() => expect(h.closes).toHaveLength(1))
    for (const x of t.list) x.fn()
    await new Promise((r) => setTimeout(r, 10))
    expect(h.closes).toHaveLength(1)
  })

  it('does nothing when the outside server did not change', () => {
    const t = timers()
    const announce = vi.fn()
    expect(closeOldOutsideCalls(old, old, () => {}, { later: t.later, announce })).toBe(false)
    expect(closeOldOutsideCalls(none, moved, () => {}, { later: t.later, announce })).toBe(false)
    expect(t.list).toEqual([])
    expect(announce).not.toHaveBeenCalled()
  })

  it('a failed close only warns, and the next one still runs', async () => {
    const { sfuCloseAllRooms } = await import('./huddle-sfu.js')
    vi.mocked(sfuCloseAllRooms).mockRejectedValueOnce(new Error('down'))
    const warn = vi.fn()
    const t = timers()
    closeOldOutsideCalls(old, moved, warn, { later: t.later, current: async () => moved })
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    t.list[0].fn()
    await vi.waitFor(() => expect(h.closes).toHaveLength(1))
  })
})
