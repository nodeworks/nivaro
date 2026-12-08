import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  decideHuddleMode,
  livekitHttpBase,
  mintJoinToken,
  mintLiveKitToken,
  mintOutsideJoinToken,
  OUTSIDE_SFU_TOKEN_TTL_S,
  outsideRoomPrefix,
  outsideSfuRoomName,
  probeLiveKit,
  SFU_TOKEN_TTL_S,
  sfuCloseAllRooms,
  sfuCreateRoom,
  sfuDeleteRoom,
  sfuIdentity,
  sfuListParticipants,
  sfuListRooms,
  sfuRemoveParticipant,
  sfuRoomName,
  sfuTokenDecision,
  verifyLiveKitToken
} from './huddle-sfu.js'

const NOW = 1_700_000_000_000

function decode(token: string) {
  const [h, p] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()),
    claims: JSON.parse(Buffer.from(p, 'base64url').toString())
  }
}

describe('decideHuddleMode (#2859)', () => {
  it('stays mesh without an SFU, whatever the size', () => {
    expect(decideHuddleMode('mesh', 50, { sfu: false, switch_at: 5 })).toBe('mesh')
  })
  it('moves to the SFU only when the count EXCEEDS switch_at', () => {
    expect(decideHuddleMode('mesh', 5, { sfu: true, switch_at: 5 })).toBe('mesh')
    expect(decideHuddleMode('mesh', 6, { sfu: true, switch_at: 5 })).toBe('sfu')
  })
  it('never goes back to mesh mid-call', () => {
    expect(decideHuddleMode('sfu', 2, { sfu: true, switch_at: 5 })).toBe('sfu')
    expect(decideHuddleMode('sfu', 2, { sfu: false, switch_at: 5 })).toBe('sfu')
  })
})

describe('sfuRoomName', () => {
  it('is opaque, deterministic and tenant-scoped; the raw key never appears', () => {
    const a = sfuRoomName('acme', 'ch:ops', 'sess1')
    expect(a).toBe(sfuRoomName('acme', 'ch:ops', 'sess1'))
    expect(a).toMatch(/^nvr-[0-9a-f]{32}$/)
    expect(a).not.toContain('ops')
    expect(a).not.toContain('sess1')
    expect(sfuRoomName('other', 'ch:ops', 'sess1')).not.toBe(a)
    expect(sfuRoomName(null, 'ch:ops', 'sess1')).toBe(sfuRoomName('', 'ch:ops', 'sess1'))
    expect(sfuRoomName(null, 'ch:ops', 'sess1')).not.toBe(a)
    expect(sfuRoomName(null, 'ord:ORD-1', 's')).not.toBe(sfuRoomName(null, 'ord:ORD-2', 's'))
  })

  it('a new huddle session in the same room is a different LiveKit room', () => {
    expect(sfuRoomName('acme', 'ch:ops', 'sess1')).not.toBe(sfuRoomName('acme', 'ch:ops', 'sess2'))
  })
})

describe('mintLiveKitToken', () => {
  const apiKey = 'APIkey123'
  const apiSecret = 'the-secret'

  it('is an HS256 JWT with LiveKit claims, signed with the API secret', () => {
    const token = mintLiveKitToken({
      apiKey,
      apiSecret,
      identity: 'U1#S1',
      name: 'Rob Lee',
      grant: { room: 'nvr-abc', roomJoin: true, canPublish: true, canSubscribe: true },
      now: NOW
    })
    const { header, claims } = decode(token)
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' })
    expect(claims).toEqual({
      iss: apiKey,
      sub: 'U1#S1',
      jti: 'U1#S1',
      name: 'Rob Lee',
      nbf: 1_700_000_000,
      exp: 1_700_000_000 + SFU_TOKEN_TTL_S,
      video: { room: 'nvr-abc', roomJoin: true, canPublish: true, canSubscribe: true }
    })
    const [h, p, sig] = token.split('.')
    expect(sig).toBe(createHmac('sha256', apiSecret).update(`${h}.${p}`).digest('base64url'))
    expect(token).not.toContain(apiSecret)
  })

  it('verifies with the right secret only, and not once expired', () => {
    const token = mintLiveKitToken({
      apiKey,
      apiSecret,
      identity: 'x',
      grant: { room: 'r', roomJoin: true, canPublish: false, canSubscribe: true },
      now: NOW
    })
    expect(verifyLiveKitToken(token, apiSecret, NOW + 1000)?.sub).toBe('x')
    expect(verifyLiveKitToken(token, 'wrong', NOW + 1000)).toBeNull()
    expect(verifyLiveKitToken(token, apiSecret, NOW + (SFU_TOKEN_TTL_S + 1) * 1000)).toBeNull()
    expect(verifyLiveKitToken(`${token}x`, apiSecret, NOW)).toBeNull()
    expect(verifyLiveKitToken('nope', apiSecret, NOW)).toBeNull()
  })

  it('mintJoinToken: identity is person + socket, room is the session-bound hash, 5 minutes, no data channel', () => {
    const r = mintJoinToken({
      apiKey,
      apiSecret,
      tenant: 't1',
      room: 'ch:ops',
      session: 'sess1',
      userId: 'U-ROB',
      socket: 'S1',
      name: 'Rob',
      now: NOW
    })
    expect(r.identity).toBe(sfuIdentity('U-ROB', 'S1'))
    expect(r.room).toBe(sfuRoomName('t1', 'ch:ops', 'sess1'))
    expect(r.ttl_s).toBe(300)
    expect(SFU_TOKEN_TTL_S).toBe(300)
    const claims = verifyLiveKitToken(r.token, apiSecret, NOW)
    expect(claims?.exp).toBe(1_700_000_000 + 300)
    expect(claims?.video).toEqual({
      room: r.room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false
    })
    expect(claims?.video.roomAdmin).toBeUndefined()
    expect(claims?.sub).toBe('U-ROB#S1')
    expect(JSON.stringify(claims)).not.toContain('ch:ops')
  })
})

describe('sfuTokenDecision (the /sfu-token gate)', () => {
  const peers = [{ socket: 'S1', user: 'U1', name: 'Rob' }]
  const base = { enabled: true, sfu: true, mode: 'sfu' as const, session: 'sess', peers }

  it('mints only for a huddle that is on the SFU, to a listed socket of that person', () => {
    expect(sfuTokenDecision({ ...base, userId: 'U1', socket: 'S1' })).toEqual({
      ok: true,
      me: peers[0],
      session: 'sess'
    })
  })
  it('refuses outside sfu mode (a mesh huddle has no LiveKit room)', () => {
    expect(sfuTokenDecision({ ...base, mode: 'mesh', userId: 'U1', socket: 'S1' })).toMatchObject({
      ok: false,
      status: 409
    })
    expect(sfuTokenDecision({ ...base, session: null, userId: 'U1', socket: 'S1' })).toMatchObject({
      ok: false,
      status: 409
    })
  })
  it('refuses a socket not in the roster, or listed as someone else', () => {
    expect(sfuTokenDecision({ ...base, userId: 'U1', socket: 'S9' })).toMatchObject({ status: 409 })
    expect(sfuTokenDecision({ ...base, userId: 'U2', socket: 'S1' })).toMatchObject({ status: 409 })
  })
  it('404 while huddles are off or no SFU is configured', () => {
    expect(sfuTokenDecision({ ...base, sfu: false, userId: 'U1', socket: 'S1' })).toMatchObject({
      status: 404
    })
    expect(sfuTokenDecision({ ...base, enabled: false, userId: 'U1', socket: 'S1' })).toMatchObject(
      {
        status: 404
      }
    )
  })
})

describe('server-side eviction (RoomService)', () => {
  const s = { livekit_url: 'wss://m.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
  function capture(status = 200) {
    const calls: Array<{ url: string; body: unknown; grant: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const auth = String((init.headers as Record<string, string>).authorization)
      const claims = verifyLiveKitToken(auth.replace('Bearer ', ''), 'sec')
      calls.push({ url, body: JSON.parse(String(init.body)), grant: claims?.video })
      return new Response('{}', { status })
    }) as unknown as typeof fetch
    return { calls, fetchImpl }
  }

  it('RemoveParticipant names the room + identity with a roomAdmin-only token', async () => {
    const { calls, fetchImpl } = capture()
    await sfuRemoveParticipant(s, 'nvr-room', 'U1#S1', fetchImpl)
    expect(calls[0].url).toBe('https://m.example/twirp/livekit.RoomService/RemoveParticipant')
    expect(calls[0].body).toEqual({ room: 'nvr-room', identity: 'U1#S1' })
    expect(calls[0].grant).toMatchObject({ room: 'nvr-room', roomAdmin: true, roomJoin: false })
  })

  it('DeleteRoom closes the session room; a 404 (already gone) is fine, a 500 throws', async () => {
    const { calls, fetchImpl } = capture()
    await sfuDeleteRoom(s, 'nvr-room', fetchImpl)
    expect(calls[0].url).toBe('https://m.example/twirp/livekit.RoomService/DeleteRoom')
    expect(calls[0].body).toEqual({ room: 'nvr-room' })
    await expect(sfuDeleteRoom(s, 'r', capture(404).fetchImpl)).resolves.toBeUndefined()
    await expect(sfuRemoveParticipant(s, 'r', 'i', capture(500).fetchImpl)).rejects.toThrow(
      'HTTP 500'
    )
  })
})

describe('livekitHttpBase', () => {
  it('maps the websocket url onto the HTTP API', () => {
    expect(livekitHttpBase('wss://media.example.com')).toBe('https://media.example.com')
    expect(livekitHttpBase('ws://localhost:7880/')).toBe('http://localhost:7880')
    expect(livekitHttpBase('wss://media.example.com/lk/?x=1')).toBe('https://media.example.com/lk')
    expect(livekitHttpBase('https://media.example.com')).toBeNull()
    expect(livekitHttpBase('garbage')).toBeNull()
  })
})

describe('probeLiveKit', () => {
  const s = { livekit_url: 'wss://m.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }

  it('lists rooms with a roomList-only token; 200 = ok', async () => {
    let seen: { url: string; auth: string } | null = null
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, auth: String((init.headers as Record<string, string>).authorization) }
      return new Response(JSON.stringify({ rooms: [{}, {}] }), { status: 200 })
    }) as unknown as typeof fetch
    const r = await probeLiveKit(s, fetchImpl)
    expect(r).toMatchObject({ ok: true, rooms: 2 })
    expect(seen!.url).toBe('https://m.example/twirp/livekit.RoomService/ListRooms')
    const claims = verifyLiveKitToken(seen!.auth.replace('Bearer ', ''), 'sec')
    expect(claims?.video).toMatchObject({ roomList: true, roomJoin: false, canPublish: false })
  })

  it('401 = the key/secret pair is wrong; a thrown fetch = unreachable', async () => {
    const r401 = await probeLiveKit(s, (async () => new Response('', { status: 401 })) as never)
    expect(r401).toEqual({ ok: false, reason: 'unauthorized' })
    const down = await probeLiveKit(s, (async () => {
      throw new Error('ECONNREFUSED')
    }) as never)
    expect(down).toMatchObject({ ok: false, reason: 'unreachable' })
    expect(await probeLiveKit({ ...s, livekit_url: 'http://x' })).toEqual({
      ok: false,
      reason: 'bad-url'
    })
  })
})

// Vendor chat part 2 (Task 2): calls in rooms shared with a vendor.
describe('mintOutsideJoinToken', () => {
  const server = { livekit_url: 'wss://m', livekit_api_key: 'k', livekit_api_secret: 'sec' }

  it('mints a single-room, short, non-admin outside token', () => {
    const r = mintOutsideJoinToken({
      server,
      tenant: null,
      room: 'ch:out-0123456789ab',
      session: 'S',
      userId: 'U1',
      seat: 'partner:abc',
      name: 'Ann',
      roomName: outsideSfuRoomName('abc123', null, 'ch:out-0123456789ab', 'S'),
      now: 1_000_000
    })
    const c = verifyLiveKitToken(r.token, 'sec', 1_000_000)!
    expect(c).not.toBeNull()
    expect(c.exp - c.nbf).toBe(120)
    expect(OUTSIDE_SFU_TOKEN_TTL_S).toBe(120)
    expect(c.iss).toBe('k')
    expect(c.video).toEqual({
      room: outsideSfuRoomName('abc123', null, 'ch:out-0123456789ab', 'S'),
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ['microphone', 'camera', 'screen_share']
    })
    expect(r).toMatchObject({
      url: 'wss://m',
      room: outsideSfuRoomName('abc123', null, 'ch:out-0123456789ab', 'S'),
      identity: 'U1#partner:abc',
      ttl_s: 120,
      relay_only: true
    })
    expect(JSON.stringify(r)).not.toContain('sec"')
  })

  it('never carries an admin, list or record grant', () => {
    const r = mintOutsideJoinToken({
      server,
      tenant: 't1',
      room: 'ch:out-0123456789ab',
      session: 'S',
      userId: 'U1',
      seat: 'sock1',
      name: null,
      roomName: outsideSfuRoomName('abc123', 't1', 'ch:out-0123456789ab', 'S')
    })
    const v = decode(r.token).claims.video
    expect(v.roomAdmin).toBeUndefined()
    expect(v.roomList).toBeUndefined()
    expect(v.roomRecord).toBeUndefined()
    expect(decode(r.token).claims.name).toBeUndefined()
  })
})

describe('sfuCloseAllRooms (outside media server cleared or changed)', () => {
  it("deletes only this instance's rooms (another environment may share the server)", async () => {
    const calls: Array<{ url: string; body: string }> = []
    const mine = outsideSfuRoomName('aaaa', null, 'ch:out-0123456789ab', 'S1')
    const mine2 = outsideSfuRoomName('aaaa', 't2', 'ch:out-0123456789ab', 'S2')
    const theirs = outsideSfuRoomName('bbbb', null, 'ch:out-0123456789ab', 'S1')
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) })
      if (url.endsWith('/ListRooms'))
        return new Response(
          JSON.stringify({
            rooms: [{ name: mine }, { name: theirs }, { name: 'nvr-x' }, {}, { name: mine2 }]
          })
        )
      return new Response('{}')
    }) as unknown as typeof fetch
    const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
    expect(await sfuCloseAllRooms(s, { prefix: outsideRoomPrefix('aaaa') }, fetchImpl)).toBe(2)
    expect(calls.slice(1).map((c) => JSON.parse(c.body).room)).toEqual([mine, mine2])
    expect(mine.startsWith('nvr-oaaaa-')).toBe(true)
  })

  it('refuses to run without a prefix (never every room on a server)', async () => {
    const fetchImpl = (async () => new Response('{}')) as unknown as typeof fetch
    const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
    await expect(sfuCloseAllRooms(s, { prefix: '' }, fetchImpl)).rejects.toThrow(/prefix/)
  })

  it('throws when the list fails', async () => {
    const fetchImpl = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
    const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
    await expect(
      sfuCloseAllRooms(s, { prefix: outsideRoomPrefix('aaaa') }, fetchImpl)
    ).rejects.toThrow('ListRooms: HTTP 401')
  })
})

describe('sfuListRooms / sfuListParticipants (outside-room reconcile, review I-1)', () => {
  const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }

  it('lists rooms with their creation time (int64 arrives as a string over twirp JSON)', async () => {
    const fetchImpl = (async (url: string, init: RequestInit) => {
      expect(url).toBe('https://v.example/twirp/livekit.RoomService/ListRooms')
      const { claims } = decode(
        String((init.headers as Record<string, string>).authorization).slice(7)
      )
      expect(claims.video.roomList).toBe(true)
      expect(claims.video.roomJoin).toBe(false)
      return new Response(
        JSON.stringify({
          rooms: [{ name: 'a', creation_time: '1700000000' }, { name: 'b', creation_time: 5 }, {}]
        })
      )
    }) as unknown as typeof fetch
    expect(await sfuListRooms(s, fetchImpl)).toEqual([
      { name: 'a', created_s: 1700000000 },
      { name: 'b', created_s: 5 }
    ])
  })

  it('lists the identities in one room with a room-admin token for that room only', async () => {
    const fetchImpl = (async (url: string, init: RequestInit) => {
      expect(url).toBe('https://v.example/twirp/livekit.RoomService/ListParticipants')
      expect(JSON.parse(String(init.body))).toEqual({ room: 'nvr-oX-1' })
      const { claims } = decode(
        String((init.headers as Record<string, string>).authorization).slice(7)
      )
      expect(claims.video).toMatchObject({ room: 'nvr-oX-1', roomAdmin: true, roomJoin: false })
      return new Response(
        JSON.stringify({ participants: [{ identity: 'U1#s1' }, { identity: '' }, { sid: 'x' }] })
      )
    }) as unknown as typeof fetch
    expect(await sfuListParticipants(s, 'nvr-oX-1', fetchImpl)).toEqual(['U1#s1'])
  })

  it('a room LiveKit does not know has nobody in it; any other failure throws', async () => {
    const gone = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch
    expect(await sfuListParticipants(s, 'nvr-oX-1', gone)).toEqual([])
    const broken = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch
    await expect(sfuListParticipants(s, 'nvr-oX-1', broken)).rejects.toThrow(/500/)
    await expect(sfuListRooms(s, broken)).rejects.toThrow(/500/)
  })
})

describe('sfuCloseAllRooms with recorded names (security review of the tag change)', () => {
  it('also closes recorded rooms and rooms under a previous tag; nobody else', async () => {
    const deleted: string[] = []
    const mine = outsideSfuRoomName('aaaa', null, 'ch:out-0123456789ab', 'S1')
    const prev = outsideSfuRoomName('cccc', null, 'ch:out-0123456789ab', 'S1')
    const recorded = outsideSfuRoomName('dddd', null, 'ch:out-0123456789ab', 'S9')
    const theirs = outsideSfuRoomName('bbbb', null, 'ch:out-0123456789ab', 'S1')
    const fetchImpl = (async (url: string, init: RequestInit) => {
      if (url.endsWith('/ListRooms'))
        return new Response(
          JSON.stringify({
            rooms: [{ name: mine }, { name: prev }, { name: recorded }, { name: theirs }]
          })
        )
      deleted.push(JSON.parse(String(init.body)).room)
      return new Response('{}')
    }) as unknown as typeof fetch
    const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
    const n = await sfuCloseAllRooms(
      s,
      {
        prefix: outsideRoomPrefix('aaaa'),
        prefixes: [outsideRoomPrefix('cccc')],
        names: [recorded]
      },
      fetchImpl
    )
    expect(n).toBe(3)
    expect(deleted.sort()).toEqual([mine, prev, recorded].sort())
  })
})

describe('mintOutsideJoinToken with a recorded room name', () => {
  it('names exactly the recorded room (required: never made from a tag here)', () => {
    const t = mintOutsideJoinToken({
      server: { livekit_url: 'wss://v', livekit_api_key: 'k', livekit_api_secret: 's' },
      tenant: null,
      room: 'ch:out-0123456789ab',
      session: 'S1',
      userId: 'U',
      seat: 'x',
      name: null,
      roomName: 'nvr-ooldtag0000-abc'
    })
    expect(t.room).toBe('nvr-ooldtag0000-abc')
    expect(verifyLiveKitToken(t.token, 's')?.video.room).toBe('nvr-ooldtag0000-abc')
  })
})

describe('sfuCreateRoom (review I-B: the vendor LiveKit never auto-creates)', () => {
  const s = { livekit_url: 'wss://v.example', livekit_api_key: 'k', livekit_api_secret: 'sec' }
  it('creates exactly the named room, short timeouts, the 25 cap, a create grant for it only', async () => {
    const calls: Array<{ url: string; body: unknown; video: unknown }> = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const auth = String((init.headers as Record<string, string>).authorization).slice(7)
      calls.push({ url, body: JSON.parse(String(init.body)), video: decode(auth).claims.video })
      return new Response('{}')
    }) as unknown as typeof fetch
    await sfuCreateRoom(s, 'nvr-oabc-1', fetchImpl)
    expect(calls[0].url).toBe('https://v.example/twirp/livekit.RoomService/CreateRoom')
    expect(calls[0].body).toEqual({
      name: 'nvr-oabc-1',
      empty_timeout: 60,
      departure_timeout: 20,
      max_participants: 25
    })
    expect(calls[0].video).toMatchObject({ room: 'nvr-oabc-1', roomCreate: true, roomJoin: false })
  })
  it('a refusal throws (no token for a room that could not be made)', async () => {
    const bad = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch
    await expect(sfuCreateRoom(s, 'nvr-oabc-1', bad)).rejects.toThrow(/500/)
  })
})
