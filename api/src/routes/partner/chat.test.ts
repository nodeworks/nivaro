import { randomBytes } from 'node:crypto'
import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PARTNER_PROOF_HEADER,
  resetPartnerHostsForTest,
  setStaticPartnerHostsForTest
} from '../../services/partner-hosts.js'
import * as fx from '../../test/unit/services/chat-outside-fixture.js'

// Partner chat Task 7 (+ Task 8 presence routes): the partner chat doorway /api/partner/chat/*
// and /api/partner/presence/*, on a partner host, signed in as a partner of org A (Ann).

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (holder.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = holder.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../middleware/authenticate.js', () => ({
  authenticate: vi.fn(async (req: { headers: Record<string, string>; user?: unknown }) => {
    const id = req.headers['x-user']
    if (!id) throw Object.assign(new Error('no'), { statusCode: 401 })
    req.user = { id, first_name: 'Ann', last_name: 'Acme' }
  }),
  requireAuth: vi.fn()
}))
const ORGS: Record<string, string> = {
  [fx.USER_A]: fx.ORG_A,
  [fx.USER_A3]: fx.ORG_A,
  [fx.USER_B]: fx.ORG_B
}
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async (user: { id: string } | undefined) => {
    const org = user ? ORGS[user.id] : undefined
    return org
      ? {
          kind: 'partner',
          caller: {
            userId: user!.id,
            orgId: org,
            orgItemId: org === fx.ORG_A ? 's1' : 's2',
            workspaceId: fx.WS,
            isOrgAdmin: false
          }
        }
      : { kind: 'internal' }
  }),
  partnerMayOn: vi.fn(async () => null)
}))
vi.mock('../../services/activity.js', () => ({
  logActivity: vi.fn(async () => 1),
  logActivityThrottled: vi.fn(async () => 1)
}))
const notes = vi.hoisted(() => ({ calls: [] as Array<[string, Record<string, unknown>]> }))
vi.mock('../../services/partner/notify.js', async (orig) => ({
  ...(await orig<typeof import('../../services/partner/notify.js')>()),
  notifyPartnerOrg: vi.fn(async (_app: unknown, orgId: string, ev: Record<string, unknown>) => {
    notes.calls.push([orgId, ev])
    return 1
  })
}))
vi.mock('../../services/partner-files.js', () => ({
  storePartnerFile: vi.fn(
    async (
      input: {
        filename: string
        buffer: Buffer
        mime?: string
        tagsFor?: (t: string) => Promise<string[] | null>
      },
      by: string
    ) => {
      // The real store judges tags on the stored type; here the claimed type stands in for it.
      let tags: string[] | null = null
      if (input.tagsFor) {
        tags = await input.tagsFor(String(input.mime ?? 'application/octet-stream'))
        if (!tags) throw Object.assign(new Error('refused'), { code: 'FILE_REFUSED' })
      }
      const id = 'f9000000-0000-4000-8000-0000000000' + String(Math.floor(Math.random() * 90) + 10)
      await (holder.db as Knex)('nivaro_files').insert({
        id,
        filename_download: input.filename,
        type: 'text/plain',
        filesize: input.buffer.length,
        uploaded_on: new Date(),
        uploaded_by: by,
        ...(tags?.length ? { tags: JSON.stringify(tags) } : {})
      })
      return { id, name: input.filename, size: input.buffer.length }
    }
  ),
  sendPartnerFile: vi.fn(async (reply: { send: (b: unknown) => unknown }, id: string) =>
    reply.send(`FILE ${id}`)
  )
}))
vi.mock('../../services/file-attribution.js', async (orig) => ({
  ...(await orig<typeof import('../../services/file-attribution.js')>()),
  fileAttributions: vi.fn(async (files: Array<{ id: string }>) => {
    const k = holder.db as Knex
    const out = Object.assign(new Map(), { incomplete: new Set<string>() })
    for (const f of files) {
      const rows = (await k('chat_messages').whereNotNull('attachments')) as Array<{
        room: string
        attachments: string
      }>
      const uses = rows
        .filter((r) => String(r.attachments).toUpperCase().includes(f.id.toUpperCase()))
        .map((r) => ({ kind: 'room', room: r.room, by: null, trust: 'table', adminIf: null }))
      if (uses.length) out.set(f.id.toUpperCase(), uses)
    }
    return out
  })
}))

const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const redis = {
  counters: new Map<string, number>(),
  strings: new Map<string, string>(),
  incr: async (k: string) => {
    const n = (redis.counters.get(k) ?? 0) + 1
    redis.counters.set(k, n)
    return n
  },
  ttl: async () => 100,
  expire: async () => 1,
  set: async (k: string, v: string, ...opts: unknown[]) => {
    if (opts.includes('NX') && redis.strings.has(k)) return null
    redis.strings.set(k, v)
    return 'OK'
  },
  publish: async () => 0
}
const typing: Array<[string, string, unknown]> = []
const io = {
  to: (room: string) => ({
    emit: (ev: string, payload: unknown) => {
      typing.push([room, ev, payload])
    }
  })
}

const outside = await import('../../services/chat-outside.js')
const chat = await import('../../services/chat.js')
const reach = await import('../../services/partner/reach.js')
const cfg = await import('../../services/partner/config.js')
const bus = await import('../../services/partner/bus.js')
const presence = await import('../../services/partner/presence.js')
const { PARTNER_CHAT_RATE_MAX } = await import('../../services/partner/chat-limit.js')
const { PARTNER_CHAT_UPLOAD_MAX_BYTES } = await import('./chat.js')
const { PARTNER_API_RATE_MAX } = await import('../../services/partner/rate-limit.js')
const { currentTenantKey } = await import('../../services/tenant-rooms.js')

let app: FastifyInstance
let d: Knex
let hook: string[] = []
const U = (v: string) => v.toUpperCase()
const hdr = (user?: string, extra: Record<string, string> = {}) => ({
  host: HOST,
  [PARTNER_PROOF_HEADER]: PROOF,
  ...(user ? { 'x-user': user } : {}),
  ...extra
})
const events: unknown[] = []
let off: () => void = () => {}

beforeAll(async () => {
  setStaticPartnerHostsForTest([{ host: HOST, workspace: fx.WS, routes: [] }], PROOF)
  const { partnerErrorHandler, partnerHostOnly, partnerNotFound } = await import('./guard.js')
  const { partnerChatRoutes } = await import('./chat.js')
  const { partnerPresenceRoutes } = await import('./presence.js')
  const { recordsRoutes } = await import('./records.js')
  app = Fastify({ logger: false })
  app.decorate('redis', redis as never)
  app.decorate('io', io as never)
  await app.register(multipart)
  await app.register(
    async (scope) => {
      scope.setErrorHandler(partnerErrorHandler)
      scope.setNotFoundHandler(partnerNotFound)
      scope.addHook('onRoute', (r) => {
        const given = r.onRequest
        const list = given == null ? [] : Array.isArray(given) ? [...given] : [given]
        r.onRequest = [partnerHostOnly as never, ...list]
      })
      await scope.register(partnerChatRoutes)
      await scope.register(partnerPresenceRoutes)
      await scope.register(recordsRoutes)
    },
    { prefix: '/api/partner' }
  )
  await app.ready()
}, 60_000)
afterAll(async () => {
  off()
  await app?.close()
  resetPartnerHostsForTest()
})

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  hook = [fx.STAFF]
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? hook : []))
  redis.counters.clear()
  redis.strings.clear()
  typing.length = 0
  notes.calls.length = 0
  events.length = 0
  off()
  off = bus.onPartnerEvent((e) => events.push(e))
  presence._setPartnerPresenceTell(() => {})
})

async function room(kind: 'outside_group' | 'outside_dm', members: string[], orgId = fx.ORG_A) {
  return (
    await outside.createOutsideRoom({
      orgId,
      kind,
      name: 'Roof',
      memberIds: members,
      createdBy: fx.STAFF
    })
  ).room
}
const get = (url: string, user = fx.USER_A) =>
  app.inject({ method: 'GET', url: `/api/partner${url}`, headers: hdr(user) })
const post = (url: string, payload: unknown, user = fx.USER_A) =>
  app.inject({
    method: 'POST',
    url: `/api/partner${url}`,
    headers: hdr(user),
    payload: payload as never
  })

describe('partner chat doorway', () => {
  it('rooms lists only own-org outside rooms the caller is a member of', async () => {
    const mine = await room('outside_group', [fx.USER_A, fx.STAFF])
    await room('outside_group', [fx.USER_A3, fx.STAFF])
    await d('nivaro_chat_channels').insert({
      key: 'grp-internal',
      name: 'G',
      visibility: 'private'
    })
    await d('nivaro_chat_memberships').insert({ user: U(fx.USER_A), room: 'ch:grp-internal' })
    await d('chat_messages').insert({
      room: mine,
      message: 'Hello <b>there</b>',
      sender: U(fx.STAFF),
      sender_name: 'Sam Staff',
      date_created: new Date()
    })
    const r = await get('/chat/rooms')
    expect(r.statusCode).toBe(200)
    const rooms = r.json().data as Array<Record<string, unknown>>
    expect(rooms.map((x) => x.room)).toEqual([mine])
    expect(rooms[0]).toMatchObject({
      kind: 'outside_group',
      name: 'Roof',
      read_only: false,
      member_count: 2,
      unread: 1,
      last_message: { sender: U(fx.STAFF), sender_name: 'Sam Staff', preview: 'Hello there' }
    })
  })

  it('messages of another org room or a dm: key answer NOT_FOUND', async () => {
    const theirs = await room('outside_group', [fx.USER_B], fx.ORG_B)
    await d('nivaro_chat_memberships').insert({ user: U(fx.USER_A), room: theirs })
    for (const key of [theirs, `dm:${U(fx.STAFF)}:${U(fx.USER_A)}`, 'global']) {
      const r = await get(`/chat/messages?room=${encodeURIComponent(key)}`)
      expect(r.statusCode).toBe(404)
      expect(r.json().error.code).toBe('NOT_FOUND')
    }
  })

  it('send stores one row through the shared send path and emits chat_message', async () => {
    const r0 = await room('outside_group', [fx.USER_A, fx.STAFF])
    const r = await post('/chat/messages', { room: r0, message: 'Quote attached' })
    expect(r.statusCode).toBe(201)
    expect(r.json().data).toMatchObject({
      message: 'Quote attached',
      side: 'team',
      sender: U(fx.USER_A)
    })
    expect(await d('chat_messages').where({ room: r0 })).toHaveLength(1)
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'chat', what: 'message', room: r0 })
      )
    )
    const audit = await d('nivaro_partner_activity').where({ action: 'chat_send' })
    expect(audit).toHaveLength(1)
    expect(JSON.parse(audit[0].detail)).toEqual({ room: r0 })
  })

  it('a message with files and no text is accepted', async () => {
    const r0 = await room('outside_group', [fx.USER_A, fx.STAFF])
    const up = await app.inject({
      method: 'POST',
      url: '/api/partner/chat/files',
      headers: {
        ...hdr(fx.USER_A),
        'content-type': 'multipart/form-data; boundary=XYZ'
      },
      payload:
        '--XYZ\r\nContent-Disposition: form-data; name="file"; filename="q.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--XYZ--\r\n'
    })
    expect(up.statusCode).toBe(200)
    const file = up.json().data
    expect(file).toMatchObject({ name: 'q.txt', size: 5 })
    const r = await post('/chat/messages', { room: r0, message: '', attachments: [file.id] })
    expect(r.statusCode).toBe(201)
    expect(r.json().data.attachments).toEqual([
      { id: file.id, name: 'q.txt', size: 5, type: 'text/plain' }
    ])
    expect(await d('nivaro_partner_activity').where({ action: 'chat_upload' })).toHaveLength(1)
  })

  it('send in a read-only DM answers NOT_ALLOWED', async () => {
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    hook = []
    reach.forgetPartnerReach()
    const r = await post('/chat/messages', { room: dm, message: 'hi' })
    expect(r.statusCode).toBe(403)
    expect(r.json().error.code).toBe('NOT_ALLOWED')
    const rooms = (await get('/chat/rooms')).json().data as Array<{
      room: string
      read_only: boolean
    }>
    expect(rooms.find((x) => x.room === dm)?.read_only).toBe(true)
  })

  it('a read-only DM keeps its history: the partner cannot delete their own message (final review M-2)', async () => {
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const mine = (await post('/chat/messages', { room: dm, message: 'keep me' })).json().data.id
    hook = []
    reach.forgetPartnerReach()
    const r = await app.inject({
      method: 'DELETE',
      url: `/api/partner/chat/messages/${mine}`,
      headers: hdr(fx.USER_A)
    })
    expect(r.statusCode).toBe(403)
    expect(r.json().error.code).toBe('NOT_ALLOWED')
    const row = await d('chat_messages').where({ id: mine }).first()
    expect(row.deleted_at).toBeNull()
    expect(row.message).toBe('keep me')
  })

  it('a message row carries no masquerade, via_app or client_id keys', async () => {
    const r0 = await room('outside_group', [fx.USER_A, fx.STAFF])
    await d('chat_messages').insert({
      room: r0,
      message: 'from staff',
      sender: U(fx.STAFF),
      sender_name: 'Sam',
      date_created: new Date(),
      masquerade_admin: U(fx.ADMIN),
      via_app: 'Claude',
      client_id: 'c-1'
    })
    const r = await get(`/chat/messages?room=${encodeURIComponent(r0)}`)
    const row = r.json().data[0]
    expect(Object.keys(row).sort()).toEqual(
      [
        'attachments',
        'date_created',
        'deleted',
        'edited_at',
        'id',
        'mentions',
        'message',
        'parent_id',
        'quote_id',
        'reactions',
        'reply_count',
        'room',
        'sender',
        'sender_name',
        'side'
      ].sort()
    )
    expect(row.side).toBe('staff')
  })

  it('a partner may only edit and delete their own messages', async () => {
    const r0 = await room('outside_group', [fx.USER_A, fx.STAFF])
    const mine = (await post('/chat/messages', { room: r0, message: 'mine' })).json().data.id
    const [theirs] = await d('chat_messages')
      .insert({ room: r0, message: 'staff', sender: U(fx.STAFF), date_created: new Date() })
      .returning('id')
    const theirsId = typeof theirs === 'object' ? theirs.id : theirs
    const patch = (id: number) =>
      app.inject({
        method: 'PATCH',
        url: `/api/partner/chat/messages/${id}`,
        headers: hdr(fx.USER_A),
        payload: { message: 'changed' }
      })
    const pr = await patch(theirsId)
    expect(pr.json().error.code).toBe('NOT_ALLOWED')
    expect((await patch(mine)).statusCode).toBe(200)
    const del = (id: number) =>
      app.inject({
        method: 'DELETE',
        url: `/api/partner/chat/messages/${id}`,
        headers: hdr(fx.USER_A)
      })
    expect((await del(theirsId)).json().error.code).toBe('NOT_ALLOWED')
    expect((await del(mine)).statusCode).toBe(200)
    const react = await post(`/chat/messages/${theirsId}/reactions`, { emoji: '👍' })
    expect(react.json().data).toEqual({ toggled: '👍', on: true })
  })

  it('the doorway never serves a file by id alone', async () => {
    const mineRoom = await room('outside_group', [fx.USER_A, fx.STAFF])
    const otherRoom = await room('outside_group', [fx.USER_B], fx.ORG_B)
    const F1 = 'f8000000-0000-4000-8000-000000000001'
    const F2 = 'f8000000-0000-4000-8000-000000000002'
    await d('nivaro_files').insert(
      [F1, F2].map((id) => ({
        id,
        filename_download: 'x.pdf',
        type: 'application/pdf',
        filesize: 1
      }))
    )
    await d('chat_messages').insert([
      {
        room: otherRoom,
        message: 'x',
        sender: U(fx.USER_B),
        attachments: JSON.stringify([F1]),
        date_created: new Date()
      },
      {
        room: mineRoom,
        message: 'y',
        sender: U(fx.STAFF),
        attachments: JSON.stringify([F2]),
        date_created: new Date()
      }
    ])
    expect((await get(`/chat/files/${F1}`)).statusCode).toBe(404)
    expect((await get(`/chat/files/f8000000-0000-4000-8000-000000000003`)).statusCode).toBe(404)
    const ok = await get(`/chat/files/${F2}`)
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toBe(`FILE ${F2}`)
    // and never attaches one either: another org's room file, or a file no message carries
    const bad = await post('/chat/messages', { room: mineRoom, message: 'fwd', attachments: [F1] })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('INVALID')
  })

  it('typing relays to staff sockets and is dropped inside 2 s', async () => {
    const r0 = await room('outside_group', [fx.USER_A, fx.STAFF])
    const t = (state: string) => post('/chat/typing', { room: r0, state })
    expect((await t('start')).statusCode).toBe(204)
    expect((await t('start')).statusCode).toBe(204)
    expect(typing).toEqual([
      [
        `chat-typing:${r0}`,
        'chat:typing',
        { room: r0, state: 'start', user: { id: fx.USER_A, name: 'Ann Acme' } }
      ]
    ])
    await t('stop')
    expect(typing).toHaveLength(2)
    expect(events.filter((e) => (e as { kind: string }).kind === 'chat_typing')).toHaveLength(2)
  })

  it('a new DM message notifies the partner once per 10 minutes, every time when mentioned', async () => {
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const { postChatMessage } = await import('../../services/chat-send.js')
    const staff = { id: fx.STAFF, first_name: 'Sam', last_name: 'Staff' } as never
    const send = (message: string, mentions?: string[]) =>
      postChatMessage(app, { user: staff, isAdmin: false }, { room: dm, message, mentions })
    await send('one')
    await vi.waitFor(() => expect(notes.calls).toHaveLength(1))
    await send('two')
    await new Promise((r) => setTimeout(r, 80))
    expect(notes.calls).toHaveLength(1)
    await send('@Ann three', [fx.USER_A])
    await vi.waitFor(() => expect(notes.calls).toHaveLength(2))
    for (const [orgId, ev] of notes.calls) {
      expect(orgId).toBe(U(fx.ORG_A))
      expect(ev).toMatchObject({
        kind: 'chat_message',
        userId: U(fx.USER_A),
        path: `/chat?room=${encodeURIComponent(dm)}`,
        text: { subject: 'New message from Sam Staff' }
      })
    }
  })

  it('staff never receive a partner-category notification for a partner message', async () => {
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    await post('/chat/messages', { room: dm, message: 'question' })
    await new Promise((r) => setTimeout(r, 100))
    expect(notes.calls).toEqual([])
  })

  it('an internal-host request to /api/partner/chat/rooms answers NOT_FOUND before auth', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/partner/chat/rooms' })
    expect(r.statusCode).toBe(404)
    expect(r.json().error.code).toBe('NOT_FOUND')
  })

  it('people lists allowed staff and own team with presence, never another org or unreachable staff', async () => {
    await d('user_presence').insert({
      user_id: U(fx.STAFF),
      is_online: true,
      is_idle: false,
      last_seen: new Date(),
      last_active: new Date()
    })
    const r = await get('/chat/people')
    const people = r.json().data as Array<Record<string, unknown>>
    expect(people.map((p) => p.user_id).sort()).toEqual([U(fx.STAFF), U(fx.USER_A3)].sort())
    expect(people.find((p) => p.user_id === U(fx.STAFF))).toMatchObject({
      side: 'staff',
      presence: { state: 'online' }
    })
    expect(people.find((p) => p.user_id === U(fx.USER_A3))).toMatchObject({
      side: 'team',
      presence: { state: 'offline', last_active: null }
    })
    for (const p of people)
      expect(Object.keys(p).sort()).toEqual([
        'first_name',
        'last_name',
        'presence',
        'side',
        'user_id'
      ])
  })
})

describe('people the caller may no longer reach (review I-1)', () => {
  it('a read-only DM shows the staff person by name only: no presence, no read time', async () => {
    const dm = await room('outside_dm', [fx.USER_A, fx.STAFF])
    const now = new Date()
    await d('user_presence').insert({
      user_id: U(fx.STAFF),
      is_online: true,
      last_seen: now,
      last_active: now
    })
    await d('nivaro_chat_memberships').where({ room: dm }).update({ last_read_at: now })
    // reachable: presence and read time show
    let members = (await get(`/chat/rooms/${encodeURIComponent(dm)}/members`)).json().data
    expect(members.find((m: { user_id: string }) => m.user_id === U(fx.STAFF)).presence.state).toBe(
      'online'
    )
    let marks = (await get(`/chat/rooms/${encodeURIComponent(dm)}/read-marks`)).json().data
    expect(marks.map((m: { user: string }) => m.user).sort()).toEqual(
      [U(fx.STAFF), U(fx.USER_A)].sort()
    )
    // reach lost
    hook = []
    reach.forgetPartnerReach()
    members = (await get(`/chat/rooms/${encodeURIComponent(dm)}/members`)).json().data
    const sam = members.find((m: { user_id: string }) => m.user_id === U(fx.STAFF))
    expect(sam).toMatchObject({
      first_name: 'Sam',
      presence: { state: 'offline', last_active: null }
    })
    marks = (await get(`/chat/rooms/${encodeURIComponent(dm)}/read-marks`)).json().data
    expect(marks.map((m: { user: string }) => m.user)).toEqual([U(fx.USER_A)])
  })
})

describe('notification link rule (review M-2)', () => {
  it('allows well-formed escapes, never an encoded slash, backslash or nul', async () => {
    const { partnerNotifyPathOk } = await import('../../services/partner/notify.js')
    expect(partnerNotifyPathOk('/chat?room=ch%3Aout-0123456789ab')).toBe(true)
    for (const bad of [
      '/chat?room=%2F%2Fevil.test',
      '/chat?room=%2f%2fevil.test',
      '/x/%5C%5Cevil',
      '/x/%00',
      '/x/%zz',
      '/x/%',
      '//evil.test'
    ])
      expect(partnerNotifyPathOk(bad), bad).toBe(false)
  })
})

describe('the chat budget is its own', () => {
  it('chat calls never spend the shared partner API budget, and a spent API budget never stops chat', async () => {
    const chatKey = `nvr:partner-chat:${currentTenantKey()}:${fx.USER_A.toLowerCase()}`
    const apiKey = `nvr:partner-api:${currentTenantKey()}:${fx.USER_A.toLowerCase()}`
    await get('/chat/rooms')
    expect(redis.counters.get(chatKey)).toBe(1)
    expect(redis.counters.has(apiKey)).toBe(false)
    redis.counters.set(apiKey, PARTNER_API_RATE_MAX + 5)
    expect((await get('/chat/rooms')).statusCode).toBe(200)
    // and a spent chat budget never stops record work (the shared budget)
    redis.counters.set(chatKey, PARTNER_CHAT_RATE_MAX)
    expect((await get('/chat/rooms')).json().error.code).toBe('RATE_LIMITED')
    redis.counters.delete(apiKey)
    const records = await get('/records/quotes')
    expect(records.statusCode).not.toBe(429)
    expect(redis.counters.get(apiKey)).toBe(1)
  })
})

describe('partner presence routes', () => {
  it('ping writes app partner and no path', async () => {
    const r = await post('/presence/ping', { idle: false, last_input_at: null })
    expect(r.statusCode).toBe(204)
    const row = await d('nivaro_partner_presence').where({ user_id: fx.USER_A }).first()
    expect(row).toMatchObject({ display_name: 'Ann Acme' })
    expect(Boolean(row.is_online)).toBe(true)
    // never in the generic user_presence collection (items, GraphQL, profile reads)
    expect(await d('user_presence')).toEqual([])
  })

  it('idle ping keeps last_active; disconnect marks offline (text/plain beacon too)', async () => {
    await post('/presence/ping', { idle: false })
    const first = await d('nivaro_partner_presence').where({ user_id: fx.USER_A }).first()
    await new Promise((r) => setTimeout(r, 15))
    await post('/presence/ping', { idle: true })
    const idle = await d('nivaro_partner_presence').where({ user_id: fx.USER_A }).first()
    expect(String(idle.last_active)).toBe(String(first.last_active))
    expect(Boolean(idle.is_idle)).toBe(true)
    const r = await app.inject({
      method: 'POST',
      url: '/api/partner/presence/disconnect',
      headers: hdr(fx.USER_A, { 'content-type': 'text/plain;charset=UTF-8' }),
      payload: '{}'
    })
    expect(r.statusCode).toBe(204)
    expect(
      Boolean((await d('nivaro_partner_presence').where({ user_id: fx.USER_A }).first()).is_online)
    ).toBe(false)
  })

  it('only the goodbye takes a text/plain body; the ping stays JSON-only', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partner/presence/ping',
      headers: hdr(fx.USER_A, { 'content-type': 'text/plain' }),
      payload: '{"idle":false}'
    })
    expect(r.statusCode).not.toBe(204)
    expect(await d('nivaro_partner_presence')).toEqual([])
  })

  it('ping on an internal host answers NOT_FOUND', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/partner/presence/ping',
      payload: { idle: false }
    })
    expect(r.statusCode).toBe(404)
  })
})

// Vendor chat part 2 (Task 8): screen clips through the partner chat upload.
describe('screen clips', () => {
  const POSTER = 'f6000000-0000-4000-8000-000000000016'
  const NOT_MINE = 'f6000000-0000-4000-8000-000000000017'
  const multipart = (tags: string | null, body: string, type = 'video/webm', name = 'clip.webm') =>
    `${tags === null ? '' : `--XYZ\r\nContent-Disposition: form-data; name="tags"\r\n\r\n${tags}\r\n`}--XYZ\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${body}\r\n--XYZ--\r\n`
  const upload = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/api/partner/chat/files',
      headers: { ...hdr(fx.USER_A), 'content-type': 'multipart/form-data; boundary=XYZ' },
      payload
    })
  const files = async () => (await d('nivaro_files').count({ n: '*' }))[0]?.n

  beforeEach(async () => {
    if (!(await d.schema.hasColumn('nivaro_files', 'tags')))
      await d.schema.alterTable('nivaro_files', (t) => {
        t.text('tags')
      })
    await d('nivaro_files').insert([
      {
        id: POSTER,
        filename_download: 'p.webp',
        type: 'image/webp',
        uploaded_by: fx.USER_A,
        uploaded_on: new Date()
      },
      {
        id: NOT_MINE,
        filename_download: 'x.webp',
        type: 'image/webp',
        uploaded_by: fx.USER_A3,
        uploaded_on: new Date()
      }
    ])
  })

  it('keeps the clip tags sent before the file; anything else is dropped', async () => {
    const tags = JSON.stringify(['chat-clip', 'duration:42000', `poster:${POSTER}`, 'private'])
    const res = await upload(multipart(tags, 'webm-bytes'))
    expect(res.statusCode).toBe(200)
    const row = await d('nivaro_files').where({ id: res.json().data.id }).first()
    expect(JSON.parse(row.tags)).toEqual(['chat-clip', 'duration:42000', `poster:${POSTER}`])
  })

  it("refuses a poster tag naming someone else's file, and stores nothing", async () => {
    const before = await files()
    const res = await upload(multipart(JSON.stringify(['chat-clip', `poster:${NOT_MINE}`]), 'webm'))
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({
      error: { code: 'INVALID', message: 'That request is not valid.' }
    })
    expect(await files()).toBe(before)
  })

  it('refuses chat-clip on a file that is not a video', async () => {
    const before = await files()
    const res = await upload(
      multipart(JSON.stringify(['chat-clip']), 'plain', 'text/plain', 'a.txt')
    )
    expect(res.statusCode).toBe(400)
    expect(await files()).toBe(before)
  })

  it('a clip over the partner upload cap is refused and nothing is stored', async () => {
    const before = await files()
    const big = 'x'.repeat(PARTNER_CHAT_UPLOAD_MAX_BYTES + 1)
    const res = await upload(multipart(JSON.stringify(['chat-clip']), big))
    expect(res.statusCode).toBe(400)
    expect(await files()).toBe(before)
  })
})
