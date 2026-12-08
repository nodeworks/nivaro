import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin } from '../middleware/authenticate.js'
import {
  isOrgMember,
  partnerSessions,
  partnerTraffic,
  partnerTrailPage,
  workspaceOrg,
  workspaceSummary
} from '../services/partner/admin-insights.js'
import { orgInsights } from '../services/partner/insights.js'
import { partnerAdminError } from '../services/partner/membership.js'
import { sendCoded } from './admin-partner/validate.js'

/**
 * Partner workspace insights for administrators (/api/admin/partner/workspaces/:id/insights*):
 * a per-organisation summary, request traffic, an organisation's trail and its replays /
 * crashes (services/partner/admin-insights.ts). Administrators only (requireAdmin, nothing else
 * opens them). `:id` is a partner workspace and `org` must be one of its organisations, else 404;
 * `user` must be a member of that organisation. Every other bad value is a 400 with a plain
 * sentence (the admin-partner coded style).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Req = FastifyRequest
const q = (req: Req) => (req.query ?? {}) as Record<string, unknown>
const bad = (message: string) => partnerAdminError(400, 'INVALID_QUERY', message)
const notFound = (what: string) => partnerAdminError(404, 'PARTNER_NOT_FOUND', `${what} not found.`)

const guarded =
  (fn: (req: Req, reply: FastifyReply) => Promise<unknown>) =>
  async (req: Req, reply: FastifyReply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return sendCoded(reply, err)
    }
  }

/** The partner workspace named by `:id`; 404 when it is not one. */
async function workspaceOf(req: Req): Promise<string> {
  const id = String((req.params as { id?: unknown }).id ?? '')
  if (!UUID_RE.test(id)) throw notFound('Partner workspace')
  const row = await db('nivaro_workspaces').where({ id, kind: 'partner' }).first('id')
  const settings = row
    ? await db('nivaro_partner_workspaces').where({ workspace_id: id }).first('workspace_id')
    : undefined
  if (!row || !settings) throw notFound('Partner workspace')
  return id
}

/** One of `allowed` (a number in the query); `fallback` when absent; 400 otherwise. */
function choice<T extends number>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
  what: string
): T {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!allowed.includes(n as T)) throw bad(`${what} must be ${allowed.join(', ')}.`)
  return n as T
}

/** The `org` of the workspace (required); 400 when missing, 404 when not the workspace's. */
async function orgOf(req: Req, workspaceId: string): Promise<string> {
  const org = q(req).org
  if (typeof org !== 'string' || !org) throw bad('Pick an organisation (org).')
  if (!UUID_RE.test(org) || !(await workspaceOrg(workspaceId, org))) throw notFound('Organisation')
  return org
}

/** The optional `user`, a member of `org`; 404 when not. */
async function userOf(req: Req, org: string): Promise<string | undefined> {
  const user = q(req).user
  if (user === undefined || user === '') return undefined
  if (typeof user !== 'string' || !UUID_RE.test(user) || !(await isOrgMember(org, user)))
    throw notFound('Person')
  return user
}

export async function adminPartnerInsightsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin)

  app.get(
    '/workspaces/:id/insights',
    guarded(async (req) => {
      const id = await workspaceOf(req)
      const days = choice(q(req).days, [1, 7, 14] as const, 7, 'Days')
      return { data: await workspaceSummary(id, days) }
    })
  )

  // The organisation's own Team insights, exactly as its people see them.
  app.get(
    '/workspaces/:id/insights/org',
    guarded(async (req) => {
      const id = await workspaceOf(req)
      const org = await orgOf(req, id)
      const days = choice(q(req).days, [7, 30] as const, 7, 'Days')
      return { data: await orgInsights(org, days, { emails: true }) }
    })
  )

  app.get(
    '/workspaces/:id/insights/traffic',
    guarded(async (req) => {
      const id = await workspaceOf(req)
      const minutes = choice(q(req).minutes, [15, 60, 240] as const, 60, 'Minutes')
      const to = new Date()
      const from = new Date(to.getTime() - minutes * 60_000)
      return {
        data: {
          window: { from: from.toISOString(), to: to.toISOString() },
          ...(await partnerTraffic(id, from, to))
        }
      }
    })
  )

  app.get(
    '/workspaces/:id/insights/trail',
    guarded(async (req) => {
      const id = await workspaceOf(req)
      const org = await orgOf(req, id)
      const user = await userOf(req, org)
      const query = q(req)
      let before: Date | undefined
      if (query.before !== undefined && query.before !== '') {
        const t = Date.parse(String(query.before))
        if (Number.isNaN(t)) throw bad('Before must be a date and time.')
        before = new Date(t)
      }
      let limit = 50
      if (query.limit !== undefined && query.limit !== '') {
        const n = Number(query.limit)
        if (!Number.isInteger(n) || n < 1 || n > 200)
          throw bad('Limit must be a whole number from 1 to 200.')
        limit = n
      }
      const page = await partnerTrailPage(id, { org, user, before, limit })
      // meta.next_before: where "Load older" starts; null = nothing older.
      return { data: page.rows, meta: { next_before: page.next_before } }
    })
  )

  app.get(
    '/workspaces/:id/insights/sessions',
    guarded(async (req) => {
      const id = await workspaceOf(req)
      const org = await orgOf(req, id)
      const user = await userOf(req, org)
      const days = choice(q(req).days, [1, 7] as const, 7, 'Days')
      return { data: await partnerSessions(id, { org, user, days }) }
    })
  )
}
