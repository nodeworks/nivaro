import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The partner wall on the internal event stream and the internal comment routes (partner
// workspaces, task 8). Partner callers are refused (404) on both; staff see partner threads
// with the organisation's name and may post into an organisation's thread only while that
// organisation sees the record, which tells the organisation.

type Row = Record<string, any>
const tables: Record<string, Row[]> = {}
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'

const state = vi.hoisted(() => ({
  walls: new Map<string, unknown>(),
  mays: new Map<string, string>(),
  previewOrg: new WeakMap<object, string>(),
  notified: [] as Array<{ orgId: string; ev: unknown }>,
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
    if (orgId !== ORG_A && orgId !== ORG_B)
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
        else filters.push((r) => r[strip(c)] === v)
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
  state.mays = new Map([[`${ORG_A}:quotes:1`, 'read']])
  state.notified = []
  state.minted = 0
  tables.nivaro_users = [{ id: 'staff', email: 's@x.test', first_name: 'Sam', status: 'active' }]
  tables.nivaro_partner_orgs = [
    { id: ORG_A, name: 'Acme', workspace_id: 'ws', linked_item: 'item-a', status: 'active' },
    { id: ORG_B, name: 'Bolt', workspace_id: 'ws', linked_item: 'item-b', status: 'active' }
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
