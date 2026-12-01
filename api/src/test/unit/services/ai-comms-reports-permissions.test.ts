import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { User } from '../../../types.js'

// Special permissions group 5 (Task 17): the definitions, the Ask AI "many records" holder mark
// (core.ai.bulk_plans), Ask AI's create_dashboard (core.dashboards.create) and the Command Center
// gate (core.command_center.view). A non-holder keeps exactly what they had; a holder gets only
// the named ability and is never an administrator.

const h = vi.hoisted(() => ({
  holds: new Set<string>(),
  authed: null as null | { id: string; role: string },
  admin: false,
  kiosk: null as null | { user: { id: string; role: string } }
}))

vi.mock('../../../db/index.js', () => ({ db: () => ({}) }))
vi.mock('../../../services/special-permissions.js', async (orig) => ({
  ...(await orig<object>()),
  hasPermission: vi.fn(async (user: { id?: string } | null, key: string) =>
    Boolean(user?.id && h.holds.has(`${user.id}:${key}`))
  )
}))
vi.mock('../../../services/permissions.js', async (orig) => ({
  ...(await orig<object>()),
  can: vi.fn(async () => false),
  isAdminRole: vi.fn(async () => false)
}))
vi.mock('../../../middleware/authenticate.js', async (orig) => ({
  ...(await orig<object>()),
  requireAuth: vi.fn(async (req: FastifyRequest) => {
    if (!h.authed) throw Object.assign(new Error('Unauthorized'), { statusCode: 401 })
    req.user = { ...h.authed } as never
    req.isAdmin = h.admin
  })
}))
vi.mock('../../../services/command-center/kiosk.js', () => ({
  resolveKiosk: vi.fn(async () =>
    h.kiosk ? { user: h.kiosk.user, role: null, linkId: 7, meta: {}, expires_at: null } : null
  )
}))
vi.mock('../../../services/command-center/scope-guard.js', () => ({
  readableRegionIds: vi.fn(async () => null)
}))
vi.mock('../../../services/permission-cache.js', async (orig) => ({
  ...(await orig<object>()),
  notePrincipalKind: vi.fn()
}))

const defs = await import('../../../services/core-permissions/ai-comms-reports.js')
const mode = await import('../../../services/ai-admin-mode.js')
const { buildAction } = await import('../../../services/ai-actions.js')
const { assertUnboundedCaller } = await import('../../../services/ai-plans.js')
const { ccReadAuth, ccWriteAuth } = await import('../../../services/command-center/auth.js')

const PERSON = { id: 'P-1', role: 'staff' } as User

function sessionReq(over: Record<string, unknown> = {}): FastifyRequest {
  return {
    user: PERSON,
    isAdmin: false,
    authMethod: 'session',
    ...over
  } as unknown as FastifyRequest
}

beforeEach(() => {
  h.holds.clear()
  h.authed = null
  h.admin = false
  h.kiosk = null
})

describe('group 5 definitions', () => {
  const byKey = new Map(defs.PERMISSIONS.map((d) => [d.key, d]))

  it('registers fourteen abilities; never the raw-SQL ones or email templates (this release)', () => {
    expect(defs.PERMISSIONS).toHaveLength(14)
    expect(byKey.has('core.queries.create')).toBe(false)
    expect(byKey.has('core.queries.run_sql')).toBe(false)
    // Unregistered = hasPermission false for every non-admin: templates stay admin-only.
    expect(byKey.has(defs.MAIL_EDIT_TEMPLATES)).toBe(false)
  })

  it('every role keeps what was open to everyone on day one', () => {
    for (const k of [
      defs.AI_ASK,
      defs.AI_AUTOFILL,
      defs.CHAT_CREATE_PUBLIC_CHANNEL,
      defs.CHAT_RECORD_HUDDLE,
      defs.DASHBOARDS_CREATE,
      defs.REPORTS_BUILD,
      defs.COMMAND_CENTER_VIEW
    ]) {
      expect(byKey.get(k)?.defaultRoles, k).toBe('*')
    }
  })

  it('administrator-only abilities seed nobody; broadcast is marked sensitive', () => {
    for (const k of [
      defs.AI_BULK_PLANS,
      defs.ANNOUNCEMENTS_POST,
      defs.NOTIFICATIONS_BROADCAST,
      defs.FORMS_CREATE_PUBLIC,
      defs.NOTIFICATIONS_MANAGE_OTHERS,
      defs.DASHBOARDS_EDIT_SHARED,
      defs.TRAFFIC_MAP_VIEW
    ]) {
      expect(byKey.get(k)?.defaultRoles, k).toBeUndefined()
    }
    for (const k of [
      defs.NOTIFICATIONS_BROADCAST,
      defs.TRAFFIC_MAP_VIEW,
      defs.ANNOUNCEMENTS_POST
    ]) {
      expect(byKey.get(k)?.sensitive, k).toBe(true)
    }
  })
})

describe('core.ai.bulk_plans — the holder mark', () => {
  it('a non-holder on their own session stays capped at 200', async () => {
    const req = sessionReq()
    const user = await mode.aiPlanUserFor(req)
    expect(mode.isAiUnbounded(user)).toBe(false)
    expect(mode.proposalCap(user)).toBe(mode.AI_PROPOSAL_MAX)
  })

  it('a holder on their own session gets no record limit, but never the administrator mark', async () => {
    h.holds.add(`${PERSON.id}:${defs.AI_BULK_PLANS}`)
    const req = sessionReq()
    const user = await mode.aiPlanUserFor(req)
    expect(mode.isAiBulkPlansHolder(user)).toBe(true)
    expect(mode.isAiAdminUnbounded(user)).toBe(false)
    expect(mode.proposalCap(user)).toBe(mode.AI_ADMIN_PROPOSAL_MAX)
    // The request's own user object is never changed.
    expect(mode.isAiUnbounded(req.user as User)).toBe(false)
  })

  it('a holder through View-as, an API key, a token or an MCP call stays capped', async () => {
    h.holds.add(`${PERSON.id}:${defs.AI_BULK_PLANS}`)
    for (const over of [
      { authMethod: 'masquerade', masqueradeAdminId: 'A-1' },
      { apiKeyId: 3 },
      { authMethod: 'token' },
      { mcpInner: true },
      { user: { ...PERSON, account_kind: 'service' } }
    ]) {
      const user = await mode.aiPlanUserFor(sessionReq(over))
      expect(mode.isAiUnbounded(user), JSON.stringify(over)).toBe(false)
    }
  })

  it('a holder may propose many new records but never delete through Ask AI', async () => {
    const holder = mode.withAiBulkPlans(PERSON)
    await expect(
      buildAction(holder, { action_type: 'bulk_delete', collection: 'things', filter: {} })
    ).rejects.toThrow(/administrators signed in as themselves/)
    // create_records passes the limit gate and reaches the person's own create right.
    await expect(
      buildAction(holder, {
        action_type: 'create_records',
        collection: 'things',
        records: [{ name: 'a' }]
      })
    ).rejects.toThrow(/do not have create permission on things/)
    // Without the mark: refused at the limit gate, as before.
    await expect(
      buildAction(PERSON, {
        action_type: 'create_records',
        collection: 'things',
        records: [{ name: 'a' }]
      })
    ).rejects.toThrow(/Creating several records in one proposal is for administrators/)
  })

  it('a holder plan runs only for a caller still marked; an administrator plan never for a holder', () => {
    const holder = mode.withAiBulkPlans(PERSON)
    const admin = mode.withAiAdminUnbounded({ id: 'A-1', role: 'admin' } as User)
    const holderPlan = { title: 'x', steps: [], state: [], bulk_unbounded: true } as never
    const adminPlan = { title: 'x', steps: [], state: [], admin_unbounded: true } as never
    expect(() => assertUnboundedCaller(holderPlan, holder, 'run')).not.toThrow()
    expect(() => assertUnboundedCaller(holderPlan, admin, 'run')).not.toThrow()
    expect(() => assertUnboundedCaller(holderPlan, PERSON, 'run')).toThrow(/no record limit/)
    expect(() => assertUnboundedCaller(adminPlan, holder, 'run')).toThrow(/administrator/)
  })
})

describe('core.ai.ask — the chat assistant and the Teams bot', () => {
  it('answers someone left out plainly and privately, before any AI call', async () => {
    const { answerAssistantQuestion } = await import('../../../services/chat-bot.js')
    const out = await answerAssistantQuestion({} as never, PERSON, 'How many open orders?', {
      context: '',
      room: 'ch:ops',
      record: null,
      opsOn: false
    } as never)
    expect(out).toEqual({
      text: "Ask AI isn't available to you.",
      verdict: 'private',
      stopped: false
    })
  })
})

describe('core.dashboards.create — Ask AI dashboards', () => {
  it('Ask AI does not propose a dashboard for someone without it', async () => {
    await expect(
      buildAction(PERSON, {
        action_type: 'create_dashboard',
        dashboard: { name: 'Mine', widgets: [{ type: 'metric' }] }
      } as never)
    ).rejects.toThrow(/cannot create dashboards/)
  })
})

describe('core.command_center.view', () => {
  const reply = {} as FastifyReply
  const req = (query: Record<string, unknown> = {}, method = 'GET') =>
    ({
      method,
      query,
      routeOptions: { url: '/api/command-center/snapshot', config: {} }
    }) as unknown as FastifyRequest

  it('a signed-in person without it is refused reads and writes', async () => {
    h.authed = { id: 'P-1', role: 'staff' }
    await expect(ccReadAuth(req(), reply)).rejects.toMatchObject({
      statusCode: 403,
      code: 'PERMISSION_REQUIRED'
    })
    await expect(ccWriteAuth(req({}, 'POST'), reply)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a holder reads and writes as themselves (never an administrator)', async () => {
    h.authed = { id: 'P-1', role: 'staff' }
    h.holds.add(`P-1:${defs.COMMAND_CENTER_VIEW}`)
    const r = req()
    await expect(ccReadAuth(r, reply)).resolves.toBeUndefined()
    expect(r.isAdmin).toBe(false)
    await expect(ccWriteAuth(req({}, 'POST'), reply)).resolves.toBeUndefined()
  })

  it('an administrator needs nothing', async () => {
    h.authed = { id: 'A-1', role: 'admin' }
    h.admin = true
    await expect(ccReadAuth(req(), reply)).resolves.toBeUndefined()
  })

  it('a wallboard link stops working when its creator loses it', async () => {
    h.kiosk = { user: { id: 'P-2', role: 'staff' } }
    await expect(ccReadAuth(req({ kiosk: 'tok' }), reply)).rejects.toMatchObject({
      statusCode: 403,
      code: 'PERMISSION_REQUIRED'
    })
    h.holds.add(`P-2:${defs.COMMAND_CENTER_VIEW}`)
    await expect(ccReadAuth(req({ kiosk: 'tok' }), reply)).resolves.toBeUndefined()
  })
})
