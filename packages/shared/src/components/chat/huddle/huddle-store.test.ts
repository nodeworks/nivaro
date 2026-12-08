import { describe, expect, it } from 'vitest'
import {
  formatElapsed,
  huddleStore,
  type LivePeer,
  mergeRoster,
  peerSummary,
  politeFor,
  SCREEN_SHARE_OPTIONS
} from './huddle-store'

const peer = (socket: string, over: Partial<LivePeer> = {}): LivePeer => ({
  socket,
  user: `U-${socket}`,
  name: socket,
  muted: false,
  screen: false,
  since: 1,
  audio: null,
  video: null,
  connection: 'new',
  ...over
})

describe('politeFor', () => {
  it('is deterministic and opposite on the two sides', () => {
    expect(politeFor('A', 'B')).toBe(true)
    expect(politeFor('B', 'A')).toBe(false)
  })
})

describe('mergeRoster', () => {
  it('keeps streams for peers that stay, drops the ones who left, never lists me', () => {
    const audio = {} as MediaStream
    const current = [peer('S1', { audio, connection: 'connected' }), peer('S2')]
    const next = mergeRoster(
      current,
      [
        { socket: 'S1', user: 'U-S1', name: 'Rob', muted: true, screen: false, since: 1 },
        { socket: 'S3', user: 'U-S3', name: 'Amy', muted: false, screen: true, since: 2 },
        { socket: 'ME', user: 'U-ME', name: 'Me', muted: false, screen: false, since: 3 }
      ],
      'ME'
    )
    expect(next.map((p) => p.socket)).toEqual(['S1', 'S3'])
    expect(next[0]).toMatchObject({ audio, connection: 'connected', muted: true, name: 'Rob' })
    expect(next[1]).toMatchObject({ screen: true, connection: 'new', audio: null })
  })
})

describe('peerSummary + formatElapsed', () => {
  it('names up to two people, then counts', () => {
    expect(peerSummary([])).toBe('')
    expect(peerSummary([{ name: 'Rob' }])).toBe('Rob')
    expect(peerSummary([{ name: 'Rob' }, { name: null }])).toBe('Rob and Someone')
    expect(peerSummary([{ name: 'A' }, { name: 'B' }, { name: 'C' }])).toBe('A, B and 1 other')
    expect(peerSummary([{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }])).toBe(
      'A, B and 2 others'
    )
  })
  it('formats m:ss and h:mm:ss', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(65_000)).toBe('1:05')
    expect(formatElapsed(3_723_000)).toBe('1:02:03')
  })
})

describe('SFU source routing in the store (#2858)', () => {
  const store = huddleStore as any
  const stream = (id: string) => ({ id }) as unknown as MediaStream

  it('files a camera under the camera tile and a screen under the screen slot, per socket', () => {
    store.set({
      room: 'ch:1',
      status: 'live',
      self: 'ME',
      mode: 'sfu',
      peers: [peer('A'), peer('B')]
    })
    try {
      store.onSfuTrack('A', 'camera', stream('cam-a'))
      store.onSfuTrack('B', 'screen', stream('scr-b'))
      let s = huddleStore.getSnapshot()
      expect(s.peers.find((p) => p.socket === 'A')).toMatchObject({
        camera: { id: 'cam-a' },
        video: null
      })
      expect(s.peers.find((p) => p.socket === 'B')).toMatchObject({ video: { id: 'scr-b' } })
      expect(s.peers.find((p) => p.socket === 'B')?.camera ?? null).toBeNull()

      // A paused (muted) camera leaves its tile; the screen of someone else stays.
      store.onSfuTrackEnd('A', 'camera')
      s = huddleStore.getSnapshot()
      expect(s.peers.find((p) => p.socket === 'A')?.camera).toBeNull()
      expect(s.peers.find((p) => p.socket === 'B')?.video).toMatchObject({ id: 'scr-b' })

      // Closing the mesh after the switch keeps what the SFU delivers, drops mesh-only frames.
      store.updatePeer('A', { video: stream('mesh-frozen') })
      store.closeMeshLinks()
      s = huddleStore.getSnapshot()
      expect(s.peers.find((p) => p.socket === 'A')?.video).toBeNull()
      expect(s.peers.find((p) => p.socket === 'B')?.video).toMatchObject({ id: 'scr-b' })
    } finally {
      store.teardown()
    }
  })
})

describe('screen share options', () => {
  it('offers the tab I am on in the picker (Chrome hides it by default)', () => {
    expect(SCREEN_SHARE_OPTIONS).toMatchObject({ selfBrowserSurface: 'include', audio: false })
  })
})

describe('joining from another window (one seat per person)', () => {
  const store = huddleStore as any

  it('the window whose seat moved hangs up and says why', () => {
    store.set({ room: 'dm:a:b', status: 'live', self: 'OLD', peers: [] })
    store.onDenied({ room: 'dm:a:b', reason: 'moved' })
    expect(store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'You joined this huddle from another window, so it ended here.'
    })
    store.clearError()
  })

  it('says calls with vendors are not set up on outside-media-off (vendor chat part 2)', () => {
    store.set({ room: 'ch:out-0123456789ab', status: 'joining', self: null, peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'outside-media-off' })
    expect(store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'Calls with vendors are not set up on this instance.'
    })
    store.clearError()
    store.set({ room: 'ch:out-0123456789ab', status: 'joining', self: null, peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'partner' })
    expect(store.getSnapshot().error).toBe('Not available.')
    store.clearError()
    store.set({ room: 'ch:out-0123456789ab', status: 'live', self: 'S1', peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'read-only' })
    expect(store.getSnapshot().error).toBe('Calls are off in this conversation.')
    store.clearError()
  })

  it('a caller held off after forcing a move is told to wait (review I-B)', () => {
    store.set({ room: 'ch:out-0123456789ab', status: 'joining', self: null, peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'wait' })
    expect(store.getSnapshot().error).toBe('You can rejoin this call in a minute.')
    store.clearError()
  })

  it('tells an old app to update on update-needed (review I-2)', () => {
    store.set({ room: 'ch:out-0123456789ab', status: 'joining', self: null, peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'update-needed' })
    expect(store.getSnapshot()).toMatchObject({
      status: 'error',
      error: 'Update the app to join calls with vendors.'
    })
    store.clearError()
  })

  it('every join says this client connects relay only (review I-2), rejoins too', async () => {
    const sent: Array<[string, unknown]> = []
    const handlers = new Map<string, (p?: unknown) => void>()
    const transport = {
      on: (ev: string, h: (p?: unknown) => void) => {
        handlers.set(ev, h)
        return () => {}
      },
      emit: (ev: string, p: unknown) => {
        sent.push([ev, p])
      }
    }
    const track = { enabled: true, label: 'mic', stop: () => {} }
    const md = (navigator as { mediaDevices?: unknown }).mediaDevices
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })
      }
    })
    try {
      store.attach(transport, async () => ({ enabled: true, iceServers: [] }) as never)
      await store.join('ch:out-0123456789ab')
      expect(sent.filter(([ev]) => ev === 'huddle:join')).toEqual([
        ['huddle:join', { room: 'ch:out-0123456789ab', relay: true }]
      ])
      store.set({ status: 'live' })
      handlers.get('auth:ok')?.()
      expect(sent.filter(([ev]) => ev === 'huddle:join').at(-1)).toEqual([
        'huddle:join',
        { room: 'ch:out-0123456789ab', relay: true }
      ])
    } finally {
      store.leave()
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: md })
    }
  })

  it('relay-only is never shown and never hangs up (an internal refusal)', () => {
    store.set({ room: 'ch:out-0123456789ab', status: 'live', self: 'S1', peers: [] })
    store.onDenied({ room: 'ch:out-0123456789ab', reason: 'relay-only' })
    expect(store.getSnapshot()).toMatchObject({ status: 'live', error: null })
    store.leave()
  })

  it('a window not in that huddle ignores it', () => {
    store.clearError()
    store.onDenied({ room: 'dm:a:b', reason: 'moved' })
    expect(store.getSnapshot().status).toBe('idle')
  })

  it('attaching without an SFU token reader keeps the one already attached', () => {
    const transport = { on: () => () => {}, emit: () => {} }
    const fetchSfu = async () => ({}) as never
    store.attach(transport, async () => ({}) as never, fetchSfu)
    store.attach(transport, async () => ({}) as never)
    expect(store.fetchSfu).toBe(fetchSfu)
  })
})
