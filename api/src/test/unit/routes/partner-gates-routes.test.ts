import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The partner wall on the internal event stream and the internal comment routes (partner
// workspaces, task 8). Partner callers are refused (404) on both; staff see partner threads
// with the organisation's name and may post into an organisation's thread only while that
// organisation sees the record, which tells the organisation.

type Row = Record<string, any>
const tables: Record<string, Row[]> = {}
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const ORG_C = 'c0000000-0000-4000-8000-00000000000c'

const state = vi.hoisted(() => ({
  walls: new Map<string, unknown>(),
  mays: new Map<string, string>(),
  previewOrg: new WeakMap<object, string>(),
  notified: [] as Array<{ orgId: string; ev: unknown }>,
  commentEvents: [] as Array<Record<string, unknown>>,
  touched: [] as Array<unknown[]>,
  replyToOn: true,
  minted: 0
}))

vi.mock('../../../services/partner/wall.js', () => ({
  PARTNER_PREVIEW_USER_ID: '00000000-0000-4000-8000-0000000000ae',
  partnerWallOf: vi.fn(async (user: { id?: unknown } | null | undefined) => {
    if (user && typeof user === 'object' && state.previewOrg.has(user)) {
      const orgId = state.previewOrg.get(user) as string
      return {
        kind: 'partner',
        caller: {
          userId: 'preview',
          orgId,
          orgItemId: `item-${orgId}`,
          workspaceId: 'ws',
          isOrgAdmin: false
        }
      }
    }
    return state.walls.get(String(user?.id ?? '')) ?? { kind: 'internal' }
  }),
  partnerMayOn: vi.fn(
    async (caller: { orgId: string }, collection: string, id: string) =>
      state.mays.get(`${caller.orgId}:${collection}:${id}`) ?? null
  ),
  isPartnerPreviewUser: (u: unknown) => !!u && typeof u === 'object' && state.previewOrg.has(u),
  partnerPreviewUser: vi.fn(async (orgId: string) => {
    if (orgId !== ORG_A && orgId !== ORG_B && orgId !== ORG_C)
      throw Object.assign(new Error('Not found.'), { code: 'NOT_FOUND' })
    const u = { id: '00000000-0000-4000-8000-0000000000ae', role: 'partner-role' }
    state.previewOrg.set(u, orgId)
    return u
  })
}))
vi.mock('../../../services/partner/notify.js', () => ({
  notifyPartnerOrg: vi.fn(async (_app: unknown, orgId: string, ev: unknown) => {
    state.notified.push({ orgId, ev })
  })
}))
vi.mock('../../../services/comment-listeners.js', () => ({
  commentCreated: vi.fn(async (ev: Record<string, unknown>) => {
    state.commentEvents.push(ev)
  })
}))
vi.mock('../../../services/partner/extension-api.js', () => ({
  partnerTouchOrgThread: vi.fn(async (_app: unknown, ...args: unknown[]) => {
    state.touched.push(args)
    return 1
  })
}))
vi.mock('../../../services/partner/thread.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/partner/thread.js')>()),
  commentReplyToOn: vi.fn(async () => state.replyToOn)
}))
vi.mock('../../../services/partner/config.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/partner/config.js')>()),
  partnerTablesPresent: vi.fn(async () => true)
}))

// ── events stream deps ──
vi.mock('../../../middleware/authenticate.js', () => ({
  requireAuth: vi.fn(
    async (
      req: { user?: unknown },
      reply: { code: (n: number) => { send: (b: unknown) => unknown } }
    ) => {
      if (!req.user) return reply.code(401).send({ error: 'Unauthorized' })
    }
  ),
  authenticate: vi.fn(
    async (req: { user?: unknown; authMethod?: string; headers: Record<string, unknown> }) => {
      const who = String(req.headers['x-who'] ?? '')
      if (!who) return
      req.user = { id: who, role: 'R' }
      req.authMethod = 'token'
      req.headers.authorization = 'Bearer tok'
    }
  )
}))
vi.mock('../../../services/stream-ticket.js', () => ({
  mintStreamTicket: vi.fn(async () => {
    state.minted++
    return 'ticket'
  }),
  redeemStreamTicket: vi.fn(),
  loadStreamIdentity: vi.fn(),
  recheckStreamIdentity: vi.fn()
}))

// ── comments deps (the comment-fields.test.ts harness) ──
vi.mock('../../../services/socket-access.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/socket-access.js')>()),
  canSeeRecordRoom: vi.fn(async () => true),
  visibleRecordIds: vi.fn(async (_u: unknown, _c: string, ids: string[]) => ids)
}))
vi.mock('../../../services/user-scopes.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/user-scopes.js')>()),
  seesAllRecords: vi.fn(async () => true)
}))
vi.mock('../../../services/file-access.js', () => ({
  assertFileIdsReadable: vi.fn(async () => {})
}))
vi.mock('../../../services/record-notes.js', () => ({ loadRecordNotes: vi.fn(async () => []) }))
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn().mockResolvedValue(1) }))
vi.mock('../../../services/record-events.js', () => ({
  announceRecordAspect: vi.fn(),
  emitRecordEvent: vi.fn()
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/permissions.js')>()),
  can: vi.fn().mockResolvedValue(true)
}))
vi.mock('../../../services/pipeline-engine.js', () => ({
  resolveStateOwners: vi.fn(async () => [])
}))
vi.mock('../../../services/branch-instances.js', () => ({
  findRecordInstance: vi.fn(async () => null)
}))
vi.mock('../../../services/auto-watch.js', () => ({ ensureAutoWatch: vi.fn(async () => {}) }))
vi.mock('../../../services/trackers/comment-out-hook.js', () => ({
  commentWritten: vi.fn(async () => {})
}))
vi.mock('../../../services/mcp-attribution.js', () => ({
  agentBadgesForComments: vi.fn(async () => new Map())
}))
vi.mock('../../../services/microsoft.js', () => ({ sendTeamsNotification: vi.fn(async () => {}) }))
vi.mock('../../../services/notification-templates.js', () => ({
  renderNotificationTemplate: vi.fn(async () => null)
}))
vi.mock('../../../services/notification-channels.js', () => ({
  notifyUser: vi.fn(async () => ({ id: 1 }))
}))
vi.mock('../../../services/comment-seen.js', () => ({
  commentSeenBy: vi.fn(async () => new Map())
}))
vi.mock('../../../services/mention-delivery.js', () => ({
  mentionDeliveryFor: vi.fn(async () => []),
  mentionStatuses: vi.fn(async () => new Map())
}))
vi.mock('../../../services/view-as-attribution.js', () => ({
  viewAsCreators: vi.fn(async () => new Map())
}))
vi.mock('../../../services/field-comments.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/field-comments.js')>()),
  hasFieldCommentColumns: vi.fn(async () => true),
  fieldMayBeCommented: vi.fn(async () => true),
  fieldCommentGate: vi.fn(async () => () => true)
}))

vi.mock('../../../db/index.js', () => {
  function builder(rawName: string) {
    const name = rawName.split(' as ')[0]
    const t = () => (tables[name] ??= [])
    const filters: Array<(r: Row) => boolean> = []
    const strip = (c: string) => c.split('.').pop()!
    const rows = () => t().filter((x) => filters.every((f) => f(x)))
    const b: any = {
      where(c: any, v?: any) {
        if (typeof c === 'object')
          for (const [k, val] of Object.entries(c)) filters.push((r) => r[strip(k)] === val)
        // Text compares case-insensitively, as SQL Server's default collation does.
        else
          filters.push((r) =>
            typeof v === 'string' && typeof r[strip(c)] === 'string'
              ? r[strip(c)].toLowerCase() === v.toLowerCase()
              : r[strip(c)] === v
          )
        return b
      },
      andWhere: () => b,
      whereIn(c: string, vs: unknown[]) {
        filters.push((r) => vs.includes(r[strip(c)]))
        return b
      },
      whereNull(c: string) {
        filters.push((r) => r[strip(c)] == null)
        return b
      },
      whereRaw: () => b,
      leftJoin: () => b,
      orderBy: () => b,
      groupBy: () => b,
      count: () => Promise.resolve([]),
      catch: () => Promise.resolve([]),
      first: () => Promise.resolve(rows()[0]),
      select: () => Object.assign(Promise.resolve(rows()), { count: () => Promise.resolve([]) }),
      insert(v: Row) {
        t().push({ ...v })
        return Promise.resolve([v.id])
      },
      update(v: Row) {
        for (const r of rows()) Object.assign(r, v)
        return Promise.resolve(1)
      }
    }
    return b
  }
  const db: any = vi.fn((n: string) => builder(n))
  db.transaction = async (fn: any) => fn(db)
  db.raw = vi.fn()
  return { db }
})

const { eventsStreamRoutes } = await import('../../../routes/events-stream.js')
const { commentsRoutes } = await import('../../../routes/comments.js')

async function commentsApp(user: string, admin = false) {
  const a = Fastify()
  a.addHook('onRequest', async (req: any) => {
    req.user = { id: user, first_name: 'Sam', last_name: 'Staff', role: 'R' }
    req.isAdmin = admin
  })
  await a.register(commentsRoutes, { prefix: '/comments' })
  return a
}

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  state.walls = new Map<string, unknown>([
    [
      'partner-a',
      {
        kind: 'partner',
        caller: {
          userId: 'partner-a',
          orgId: ORG_A,
          orgItemId: 'item-a',
          workspaceId: 'ws',
          isOrgAdmin: false
        }
      }
    ],
    ['denied', { kind: 'deny' }]
  ])
  // ORG_C (disabled) would see quote 1 by its share: a disabled organisation still has no thread.
  state.mays = new Map([
    [`${ORG_A}:quotes:1`, 'read'],
    [`${ORG_C}:quotes:1`, 'read']
  ])
  state.notified = []
  state.commentEvents = []
  state.touched = []
  state.replyToOn = true
  state.minted = 0
  tables.nivaro_users = [{ id: 'staff', email: 's@x.test', first_name: 'Sam', status: 'active' }]
  tables.nivaro_partner_orgs = [
    { id: ORG_A, name: 'Acme', workspace_id: 'ws', linked_item: 'item-a', status: 'active' },
    { id: ORG_B, name: 'Bolt', workspace_id: 'ws', linked_item: 'item-b', status: 'active' },
    { id: ORG_C, name: 'Gone', workspace_id: 'ws', linked_item: 'item-c', status: 'disabled' }
  ]
  tables.nivaro_comments = [
    {
      id: 'c1',
      collection: 'quotes',
      item: '1',
      user: 'staff',
      text: 'internal',
      partner_org_id: null
    },
    {
      id: 'c2',
      collection: 'quotes',
      item: '1',
      user: 'staff',
      text: 'to acme',
      partner_org_id: ORG_A
    }
  ]
})

describe('internal event stream', () => {
  async function app() {
    const a = Fastify()
    a.decorate('redis', {} as never)
    await a.register(eventsStreamRoutes, { prefix: '/events' })
    return a
  }

  it('refuses partner callers and denied walls (404) on the stream and the ticket', async () => {
    const a = await app()
    for (const who of ['partner-a', 'denied']) {
      const s = await a.inject({ method: 'GET', url: '/events/stream', headers: { 'x-who': who } })
      expect(s.statusCode).toBe(404)
      const t = await a.inject({ method: 'GET', url: '/events/ticket', headers: { 'x-who': who } })
      expect(t.statusCode).toBe(404)
    }
    expect(state.minted).toBe(0)
  })

  it('staff still mint a ticket', async () => {
    const a = await app()
    const t = await a.inject({
      method: 'GET',
      url: '/events/ticket',
      headers: { 'x-who': 'staff' }
    })
    expect(t.statusCode).toBe(200)
    expect(state.minted).toBe(1)
  })
})

describe('internal event stream heartbeat', () => {
  let base = ''
  let server: ReturnType<typeof Fastify>
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    server = Fastify()
    server.decorate('redis', {} as never)
    await server.register(eventsStreamRoutes, { prefix: '/events' })
    await server.listen({ port: 0, host: '127.0.0.1' })
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`
  })
  afterAll(async () => {
    vi.useRealTimers()
    await server.close()
  })

  async function until(fn: () => boolean, ms = 10_000) {
    const t0 = Date.now()
    while (!fn()) {
      if (Date.now() - t0 > ms) throw new Error('timed out')
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  /** Opens a staff stream, flips the wall, runs heartbeats; what the stream said and whether it ended. */
  async function heartbeatAfter(flip: unknown | null) {
    const { recheckStreamIdentity } = await import('../../../services/stream-ticket.js')
    vi.mocked(recheckStreamIdentity).mockResolvedValue({
      identity: { user: { id: 'staff', role: 'R' }, isAdmin: false },
      reason: null
    } as never)
    let text = ''
    let ended = false
    const req = request(`${base}/events/stream`, { headers: { 'x-who': 'staff' } }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (c: string) => {
        text += c
      })
      res.on('end', () => {
        ended = true
      })
    })
    req.end()
    await until(() => text.includes(': connected'))
    if (flip) state.walls.set('staff', flip)
    vi.advanceTimersByTime(25_000)
    await until(() => text.includes(': hb') || text.includes('session.ended'))
    if (!flip) {
      vi.advanceTimersByTime(25_000)
      await until(() => text.split(': hb').length > 2)
    } else await until(() => ended)
    req.destroy()
    return { text, ended }
  }

  it('ends the stream at the next heartbeat once the wall reads the caller as a partner', async () => {
    const r = await heartbeatAfter({
      kind: 'partner',
      caller: {
        userId: 'staff',
        orgId: ORG_A,
        orgItemId: 'item-a',
        workspaceId: 'ws',
        isOrgAdmin: false
      }
    })
    expect(r.text).toContain('event: session.ended')
    expect(r.text).not.toContain(': hb')
    expect(r.ended).toBe(true)
  })

  it('ends it on a denied wall too (the wall is judged outside the fail-open catch)', async () => {
    const r = await heartbeatAfter({ kind: 'deny' })
    expect(r.text).toContain('event: session.ended')
    expect(r.ended).toBe(true)
  })

  it('keeps an internal stream beating', async () => {
    const r = await heartbeatAfter(null)
    expect(r.text).not.toContain('session.ended')
    expect(r.ended).toBe(false)
  })
})

describe('internal comment routes', () => {
  it('partner callers are refused (404) on every internal comment route', async () => {
    for (const who of ['partner-a', 'denied']) {
      const a = await commentsApp(who)
      const list = await a.inject({ method: 'GET', url: '/comments?collection=quotes&item=1' })
      expect(list.statusCode).toBe(404)
      const post = await a.inject({
        method: 'POST',
        url: '/comments',
        payload: { collection: 'quotes', item: '1', text: 'hi' }
      })
      expect(post.statusCode).toBe(404)
      const del = await a.inject({ method: 'DELETE', url: '/comments/c1' })
      expect(del.statusCode).toBe(404)
    }
    expect(tables.nivaro_comments).toHaveLength(2)
  })

  it('staff see each partner thread with the organisation id and name', async () => {
    const a = await commentsApp('staff')
    const r = await a.inject({ method: 'GET', url: '/comments?collection=quotes&item=1' })
    expect(r.statusCode).toBe(200)
    const data = r.json().data as Array<{
      id: string
      partner_org_id: string | null
      partner_org_name: string | null
    }>
    expect(data.find((c) => c.id === 'c1')).toMatchObject({
      partner_org_id: null,
      partner_org_name: null
    })
    expect(data.find((c) => c.id === 'c2')).toMatchObject({
      partner_org_id: ORG_A,
      partner_org_name: 'Acme'
    })
  })

  it("each comment says who wrote it: origin 'partner' for a partner account, 'person' for staff (one batch read)", async () => {
    const PARTNER_USER = 'a1000000-0000-4000-8000-0000000000a1'
    tables.nivaro_partner_members = [{ user_id: PARTNER_USER, org_id: ORG_A, status: 'active' }]
    tables.nivaro_comments.push({
      id: 'c3',
      collection: 'quotes',
      item: '1',
      user: PARTNER_USER,
      text: '<p>from acme</p>',
      partner_org_id: ORG_A
    })
    const { db } = await import('../../../db/index.js')
    const calls = vi.mocked(db as unknown as (n: string) => unknown).mock.calls
    const before = calls.length
    const a = await commentsApp('staff')
    const r = await a.inject({ method: 'GET', url: '/comments?collection=quotes&item=1' })
    expect(r.statusCode).toBe(200)
    const data = r.json().data as Array<Record<string, unknown>>
    expect(data.find((c) => c.id === 'c3')).toMatchObject({
      origin: 'partner',
      partner_org_id: ORG_A,
      partner_org_name: 'Acme'
    })
    expect(data.find((c) => c.id === 'c2')).toMatchObject({
      origin: 'person',
      partner_org_id: ORG_A
    })
    expect(data.find((c) => c.id === 'c1')).toMatchObject({
      origin: 'person',
      partner_org_id: null
    })
    const memberReads = calls
      .slice(before)
      .filter((c) => String(c[0]).startsWith('nivaro_partner_members'))
    expect(memberReads).toHaveLength(1)
  })

  it('staff post into an org thread only while that org sees the record, and the org is told', async () => {
    const a = await commentsApp('staff')
    const ok = await a.inject({
      method: 'POST',
      url: '/comments',
      payload: { collection: 'quotes', item: '1', text: 'reply to acme', partner_org_id: ORG_A }
    })
    expect(ok.statusCode).toBe(201)
    expect(tables.nivaro_comments.find((c) => c.text === 'reply to acme')?.partner_org_id).toBe(
      ORG_A
    )
    expect(state.notified).toEqual([
      { orgId: ORG_A, ev: { kind: 'comment_reply', collection: 'quotes', item: '1' } }
    ])

    for (const [org, item] of [
      [ORG_B, '1'], // org B does not see quote 1
      [ORG_A, '2'], // org A does not see quote 2
      [ORG_C, '1'], // org C is disabled
      ['not-an-org', '1']
    ]) {
      const refused = await a.inject({
        method: 'POST',
        url: '/comments',
        payload: { collection: 'quotes', item, text: `to ${org}`, partner_org_id: org }
      })
      expect(refused.statusCode).toBe(422)
      expect(tables.nivaro_comments.some((c) => c.text === `to ${org}`)).toBe(false)
    }
    expect(state.notified).toHaveLength(1)
  })

  it('the org thread comment reaches extensions with the organisation, and refreshes that organisation only', async () => {
    const a = await commentsApp('staff')
    const ok = await a.inject({
      method: 'POST',
      url: '/comments',
      payload: { collection: 'quotes', item: '1', text: 'reply to acme', partner_org_id: ORG_A }
    })
    expect(ok.statusCode).toBe(201)
    expect(state.commentEvents).toHaveLength(1)
    expect(state.commentEvents[0]).toMatchObject({
      collection: 'quotes',
      item: '1',
      text: 'reply to acme',
      author: 'staff',
      partnerOrgId: ORG_A,
      partnerOrgItem: 'item-a'
    })
    await vi.waitFor(() => expect(state.touched).toEqual([[ORG_A, 'quotes', '1']]))
    // An internal comment names no organisation and touches none.
    state.commentEvents = []
    state.touched = []
    await a.inject({
      method: 'POST',
      url: '/comments',
      payload: { collection: 'quotes', item: '1', text: 'staff only' }
    })
    expect(state.commentEvents[0]).toMatchObject({ partnerOrgId: null, partnerOrgItem: null })
    await new Promise((r) => setTimeout(r, 20))
    expect(state.touched).toEqual([])
  })

  it('a staff reply_to must be a live comment of the same organisation thread on the same record', async () => {
    tables.nivaro_comments.push(
      {
        id: '11111111-0000-4000-8000-000000000001',
        collection: 'quotes',
        item: '1',
        user: 'partner-a',
        text: 'question',
        partner_org_id: ORG_A
      },
      {
        id: '11111111-0000-4000-8000-000000000002',
        collection: 'quotes',
        item: '2',
        user: 'partner-a',
        text: 'other record',
        partner_org_id: ORG_A
      },
      {
        id: '11111111-0000-4000-8000-000000000003',
        collection: 'quotes',
        item: '1',
        user: 'x',
        text: 'other org',
        partner_org_id: ORG_B
      },
      {
        id: '11111111-0000-4000-8000-000000000004',
        collection: 'quotes',
        item: '1',
        user: 'staff',
        text: 'internal',
        partner_org_id: null
      },
      {
        id: '11111111-0000-4000-8000-000000000005',
        collection: 'quotes',
        item: '1',
        user: 'partner-a',
        text: 'deleted',
        partner_org_id: ORG_A,
        deleted_at: new Date()
      }
    )
    const a = await commentsApp('staff')
    const send = (reply_to: unknown, over: Record<string, unknown> = {}) =>
      a.inject({
        method: 'POST',
        url: '/comments',
        payload: {
          collection: 'quotes',
          item: '1',
          text: `answer ${String(reply_to)}`,
          partner_org_id: ORG_A,
          reply_to,
          ...over
        }
      })
    const ok = await send('11111111-0000-4000-8000-000000000001')
    expect(ok.statusCode).toBe(201)
    expect(
      tables.nivaro_comments.find((c) => c.text === 'answer 11111111-0000-4000-8000-000000000001')
        ?.reply_to
    ).toBe('11111111-0000-4000-8000-000000000001')
    for (const bad of [
      '11111111-0000-4000-8000-000000000002', // another record
      '11111111-0000-4000-8000-000000000003', // another organisation's thread
      '11111111-0000-4000-8000-000000000004', // an internal comment
      '11111111-0000-4000-8000-000000000005', // deleted
      '11111111-0000-4000-8000-0000000000ff', // unknown
      'not-an-id'
    ]) {
      const r = await send(bad)
      expect(r.statusCode, bad).toBe(422)
      expect(r.json().code).toBe('BAD_REPLY_TO')
      expect(tables.nivaro_comments.some((c) => c.text === `answer ${bad}`)).toBe(false)
    }
    // A reply needs an organisation thread; a non-string / long id is a bad request.
    expect(
      (await send('11111111-0000-4000-8000-000000000001', { partner_org_id: null })).statusCode
    ).toBe(400)
    expect((await send(123 as never)).statusCode).toBe(400)
    expect((await send('x'.repeat(37))).statusCode).toBe(400)
    // A database behind migration 605 refuses the link rather than dropping it.
    state.replyToOn = false
    expect((await send('11111111-0000-4000-8000-000000000001')).statusCode).toBe(422)
    // No reply_to: as before.
    expect((await send(null)).statusCode).toBe(201)
  })

  it('stores the organisation id as stored, not as the request spelled it', async () => {
    const a = await commentsApp('staff')
    const r = await a.inject({
      method: 'POST',
      url: '/comments',
      payload: {
        collection: 'quotes',
        item: '1',
        text: 'upper-case id',
        partner_org_id: ORG_A.toUpperCase()
      }
    })
    expect(r.statusCode).toBe(201)
    expect(tables.nivaro_comments.find((c) => c.text === 'upper-case id')?.partner_org_id).toBe(
      ORG_A
    )
    expect(state.notified).toEqual([
      { orgId: ORG_A, ev: { kind: 'comment_reply', collection: 'quotes', item: '1' } }
    ])
  })

  it('refuses a partner_org_id that is not an organisation id (400)', async () => {
    const a = await commentsApp('staff')
    for (const bad of [123, { id: ORG_A }, ['x'], 'x'.repeat(65)]) {
      const r = await a.inject({
        method: 'POST',
        url: '/comments',
        payload: { collection: 'quotes', item: '1', text: 'bad org', partner_org_id: bad }
      })
      expect(r.statusCode).toBe(400)
    }
    expect(tables.nivaro_comments.some((c) => c.text === 'bad org')).toBe(false)
    expect(state.notified).toEqual([])
  })

  it('an internal comment stays internal and tells no organisation', async () => {
    const a = await commentsApp('staff')
    const r = await a.inject({
      method: 'POST',
      url: '/comments',
      payload: { collection: 'quotes', item: '1', text: 'staff only' }
    })
    expect(r.statusCode).toBe(201)
    expect(
      tables.nivaro_comments.find((c) => c.text === 'staff only')?.partner_org_id
    ).toBeUndefined()
    expect(state.notified).toEqual([])
  })
})
