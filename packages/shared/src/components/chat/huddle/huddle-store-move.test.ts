import { afterEach, describe, expect, it, vi } from 'vitest'

// Review I-A (vendor calls): when someone is removed from an outside call for lost access, the
// server moves the call to a fresh LiveKit room and closes the old one. Staff in the call hear a
// value-free `huddle:session` event and/or a ROOM_DELETED disconnect: the store fetches a token for
// the new room and reconnects — not a hang-up. Any other disconnect still ends the call.

const sessions = vi.hoisted(
  () => [] as Array<{ events: any; disconnect: ReturnType<typeof vi.fn> }>
)
vi.mock('./huddle-sfu', async (orig) => {
  const real = await orig<typeof import('./huddle-sfu')>()
  class FakeSession {
    events: any
    disconnect = vi.fn()
    async connect(_cfg: unknown, events: any) {
      this.events = events
      sessions.push(this as never)
    }
    async publishMic() {}
    async setMicMuted() {}
    async publishScreen() {}
    get connected() {
      return true
    }
  }
  return { ...real, SfuSession: FakeSession }
})

const { huddleStore, ROOM_DELETED } = await import('./huddle-store')

const ROOM = 'ch:out-0123456789ab'

function transport() {
  const handlers = new Map<string, (p?: any) => void>()
  return {
    handlers,
    on: (ev: string, h: (p?: any) => void) => {
      handlers.set(ev, h)
      return () => {}
    },
    emit: vi.fn()
  }
}

async function liveOnSfu() {
  const t = transport()
  const track = { enabled: true, label: 'mic', stop: () => {} }
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })
    }
  })
  const fetchSfu = vi.fn(async () => ({
    url: 'wss://v',
    token: `T${fetchSfu.mock.calls.length}`,
    room: 'nvr-o',
    identity: 'U#S1',
    ttl_s: 120,
    relay_only: true
  }))
  huddleStore.attach(t as never, async () => ({ enabled: true, iceServers: [] }) as never, fetchSfu)
  await huddleStore.join(ROOM)
  t.handlers.get('huddle:joined')?.({ room: ROOM, self: 'S1', peers: [], mode: 'sfu' })
  await vi.waitFor(() => expect(sessions.length).toBe(1))
  return { t, fetchSfu }
}

afterEach(() => {
  huddleStore.leave()
  huddleStore.clearError()
  sessions.length = 0
})

describe('the call moved to a fresh media room', () => {
  it('a ROOM_DELETED disconnect fetches a fresh token and reconnects, still live', async () => {
    const { fetchSfu } = await liveOnSfu()
    sessions[0].events.onDisconnected(ROOM_DELETED)
    await vi.waitFor(() => expect(sessions.length).toBe(2))
    expect(fetchSfu).toHaveBeenCalledTimes(2)
    expect(huddleStore.getSnapshot()).toMatchObject({ status: 'live', room: ROOM, error: null })
  })

  it('a huddle:session event moves too; the old session’s late disconnect is ignored', async () => {
    const { t, fetchSfu } = await liveOnSfu()
    t.handlers.get('huddle:session')?.({ room: ROOM })
    await vi.waitFor(() => expect(sessions.length).toBe(2))
    // The old session was closed by the move: its late disconnect is ignored.
    sessions[0].events.onDisconnected(ROOM_DELETED)
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchSfu).toHaveBeenCalledTimes(2)
    expect(huddleStore.getSnapshot().status).toBe('live')
    // Another room's event is ignored.
    t.handlers.get('huddle:session')?.({ room: 'ch:other' })
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchSfu).toHaveBeenCalledTimes(2)
  })

  it('a second move signal during a move queues ONE more move, never dropped (review I-B)', async () => {
    const { t, fetchSfu } = await liveOnSfu()
    let release: () => void = () => {}
    fetchSfu.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              url: 'wss://v',
              token: 'T-slow',
              room: 'r',
              identity: 'U#S1',
              ttl_s: 1,
              relay_only: true
            })
        })
    )
    t.handlers.get('huddle:session')?.({ room: ROOM })
    await vi.waitFor(() => expect(fetchSfu).toHaveBeenCalledTimes(2))
    // The call moves again while the first move is still on its way: two more signals.
    t.handlers.get('huddle:session')?.({ room: ROOM })
    t.handlers.get('huddle:session')?.({ room: ROOM })
    release()
    await vi.waitFor(() => expect(fetchSfu).toHaveBeenCalledTimes(3))
    await new Promise((r) => setTimeout(r, 10))
    expect(fetchSfu).toHaveBeenCalledTimes(3)
    expect(huddleStore.getSnapshot().status).toBe('live')
  })

  it('a token request that lost a move race (409 MOVED) asks again once, quietly (M-b)', async () => {
    const { fetchSfu } = await liveOnSfu()
    fetchSfu.mockRejectedValueOnce(
      Object.assign(new Error('moved'), { status: 409, code: 'MOVED' })
    )
    sessions[0].events.onDisconnected(ROOM_DELETED)
    await vi.waitFor(() => expect(sessions.length).toBe(2))
    expect(fetchSfu).toHaveBeenCalledTimes(3)
    expect(huddleStore.getSnapshot()).toMatchObject({ status: 'live', error: null })
  })

  it('only once: a second MOVED ends the call as before', async () => {
    const { fetchSfu } = await liveOnSfu()
    const moved = () => Object.assign(new Error('moved'), { status: 409, code: 'MOVED' })
    fetchSfu.mockRejectedValueOnce(moved()).mockRejectedValueOnce(moved())
    sessions[0].events.onDisconnected(ROOM_DELETED)
    await vi.waitFor(() => expect(huddleStore.getSnapshot().status).toBe('error'))
    expect(fetchSfu).toHaveBeenCalledTimes(3)
  })

  it('any other disconnect still ends the call with its words', async () => {
    await liveOnSfu()
    sessions[0].events.onDisconnected(4)
    expect(huddleStore.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'The media server dropped the call. Join again to continue.'
    })
  })

  it('no fresh token (the seat is gone): the call ends', async () => {
    const { fetchSfu } = await liveOnSfu()
    fetchSfu.mockRejectedValueOnce(new Error('404'))
    sessions[0].events.onDisconnected(ROOM_DELETED)
    await vi.waitFor(() => expect(huddleStore.getSnapshot().status).toBe('error'))
  })
})
