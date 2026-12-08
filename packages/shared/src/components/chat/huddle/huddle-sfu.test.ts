import { describe, expect, it, vi } from 'vitest'

// A fake livekit-client: the Room records how it was asked to connect.
const lk = vi.hoisted(() => ({ connects: [] as unknown[][] }))
vi.mock('livekit-client', () => {
  class Room {
    state = 'connected'
    localParticipant = { identity: 'me' }
    on() {
      return this
    }
    async connect(...args: unknown[]) {
      lk.connects.push(args)
    }
    async disconnect() {}
  }
  return {
    Room,
    RoomEvent: {
      TrackSubscribed: 'ts',
      TrackUnsubscribed: 'tu',
      TrackMuted: 'tm',
      TrackUnmuted: 'tun',
      Reconnecting: 'rc',
      Disconnected: 'dc'
    },
    ConnectionState: { Connected: 'connected' },
    Track: { Kind: { Video: 'video' }, Source: {} }
  }
})

import { MESH_OVERLAP_MS, routeSfuTrack, SfuSession, socketFromIdentity } from './huddle-sfu'

describe('huddle-sfu (#2859)', () => {
  it('maps a LiveKit identity back to the socket id the roster keys on', () => {
    expect(socketFromIdentity('U-ROB#S1')).toBe('S1')
    expect(socketFromIdentity('a#b#S9')).toBe('S9')
    expect(socketFromIdentity('legacy')).toBe('legacy')
  })

  it('keeps the mesh open for at most three seconds after the switch', () => {
    expect(MESH_OVERLAP_MS).toBe(3000)
  })
})

describe('routeSfuTrack (#2858)', () => {
  it('sends a camera to the camera tile and a screen share to the screen slot', () => {
    expect(routeSfuTrack('video', 'camera')).toBe('camera')
    expect(routeSfuTrack('video', 'screen_share')).toBe('screen')
    expect(routeSfuTrack('audio', 'microphone')).toBe('mic')
  })

  it('never lets screen audio replace a voice; an unlabelled video stays a screen', () => {
    expect(routeSfuTrack('audio', 'screen_share_audio')).toBeNull()
    expect(routeSfuTrack('video', 'unknown')).toBe('screen')
    expect(routeSfuTrack('video', 'microphone')).toBeNull()
    expect(routeSfuTrack('unknown', 'camera')).toBeNull()
  })
})

// Vendor chat part 2 (Task 9): calls in outside rooms go through the relay only.
describe('SfuSession relay-only (outside rooms)', () => {
  const cfg = { url: 'wss://m', token: 'T', room: 'nvr-x', identity: 'U#S', ttl_s: 120 }
  const events = { onTrack() {}, onTrackEnd() {}, onDisconnected() {} }

  it('connects relay-only when the token says so', async () => {
    lk.connects.length = 0
    await new SfuSession().connect({ ...cfg, relay_only: true }, events)
    expect(lk.connects[0]).toEqual([
      'wss://m',
      'T',
      expect.objectContaining({ autoSubscribe: true, rtcConfig: { iceTransportPolicy: 'relay' } })
    ])
  })

  it('keeps the default ICE policy for internal huddles', async () => {
    lk.connects.length = 0
    await new SfuSession().connect(cfg, events)
    expect(lk.connects[0]?.[2]).toEqual({ autoSubscribe: true })
  })
})
