import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../../db/index.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { partnerConfig } from '../../services/partner/config.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { partnerReadableFields } from '../../services/partner/field-view.js'
import { insightsAllowed } from '../../services/partner/insights.js'
import { partnerTelemetryFor } from '../../services/partner/telemetry-settings.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { partnerSecondFactor } from '../../services/partner-accounts.js'
import { getUser, updateUser } from '../../services/users.js'
import { partnerCallerChain } from './guard.js'

/**
 * The partner caller: their profile (GET/PATCH /me) and their workspace (GET /workspace).
 * Nothing here names a role, a permission, another organisation or an internal person; the
 * workspace answer lists only the caller's own workspace's views, with transition labels only.
 */

/** The profile fields a partner may change on themselves, with their longest value. */
const PROFILE_FIELDS: Readonly<Record<string, number>> = {
  first_name: 100,
  last_name: 100,
  phone: 50
}
// Control characters (line breaks, NUL, …) never belong in a name or a phone number.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them
const CONTROL_RE = /[\u0000-\u001f\u007f]/

/** A transition id as the move route accepts it. */
const TRANSITION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const refuse = (code: ConstructorParameters<typeof PartnerRefusal>[0]) => new PartnerRefusal(code)

function callerOf(req: FastifyRequest): { caller: PartnerCaller; userId: string } {
  const caller = req.partnerCaller
  const userId = req.user?.id
  if (!caller || !userId) throw refuse('NOT_FOUND')
  return { caller, userId: String(userId) }
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

async function profile(caller: PartnerCaller, userId: string) {
  const [user, org] = await Promise.all([
    getUser(userId),
    db('nivaro_partner_orgs').where('id', caller.orgId).first('id', 'name') as Promise<
      { id: unknown; name: unknown } | undefined
    >
  ])
  if (!user || !org) throw refuse('NOT_FOUND')
  const u = user as unknown as Record<string, unknown>
  // The second sign-in step the person has: the authenticator app, the emailed code, or none yet.
  // A check that cannot answer is BUSY (never "none": the portal would offer to add a factor).
  const factor = await partnerSecondFactor({ id: u.id, totp_enabled: u.totp_enabled })
  if (factor === 'unknown') throw refuse('BUSY')
  return {
    id: String(u.id),
    email: String(u.email ?? ''),
    first_name: text(u.first_name),
    last_name: text(u.last_name),
    phone: text(u.phone),
    org: { id: String(org.id), name: String(org.name ?? '') },
    is_org_admin: !!caller.isOrgAdmin,
    second_factor: factor,
    // May this person open Team insights (the workspace's insights_audience)? A settings read
    // that fails answers false (the page is then simply not offered).
    insights: await partnerTelemetryFor(caller.workspaceId)
      .then((s) => insightsAllowed(caller, s))
      .catch(() => false)
  }
}

/** The changes a PATCH /me body asks for; INVALID for any other key or a bad value. */
function profilePatch(
  body: unknown
): Partial<Record<'first_name' | 'last_name' | 'phone', string | null>> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw refuse('INVALID')
  const entries = Object.entries(body as Record<string, unknown>)
  if (!entries.length) throw refuse('INVALID')
  const out: Partial<Record<'first_name' | 'last_name' | 'phone', string | null>> = {}
  for (const [key, v] of entries) {
    const k = key as 'first_name' | 'last_name' | 'phone'
    const max = Object.hasOwn(PROFILE_FIELDS, k) ? PROFILE_FIELDS[k] : undefined
    if (max === undefined) throw refuse('INVALID')
    if (v === null) {
      out[k] = null
      continue
    }
    if (typeof v !== 'string' || CONTROL_RE.test(v)) throw refuse('INVALID')
    const t = v.trim()
    if (t.length > max) throw refuse('INVALID')
    out[k] = t === '' ? null : t
  }
  return out
}

export async function meRoutes(app: FastifyInstance): Promise<void> {
  const pre = { preHandler: partnerCallerChain }

  app.get('/me', pre, async (req: FastifyRequest) => {
    const { caller, userId } = callerOf(req)
    return { data: await profile(caller, userId) }
  })

  app.patch('/me', pre, async (req: FastifyRequest) => {
    const { caller, userId } = callerOf(req)
    const patch = profilePatch(req.body)
    await updateUser(userId, patch)
    await partnerAudit(app, req, caller, 'profile')
    return { data: await profile(caller, userId) }
  })

  app.get('/workspace', pre, async (req: FastifyRequest) => {
    const { caller } = callerOf(req)
    let cfg: Awaited<ReturnType<typeof partnerConfig>>
    try {
      cfg = await partnerConfig()
    } catch {
      throw refuse('BUSY')
    }
    const ws = String(caller.workspaceId).toLowerCase()
    const workspace = cfg.workspaces.get(ws)
    if (!workspace) throw refuse('NOT_FOUND')
    const views = [...(cfg.views.get(ws)?.values() ?? [])]
    // Only plain ids reach the query (config is cleaned, but a bad row never becomes SQL input).
    const ids = [...new Set(views.flatMap((v) => v.transitions))].filter((id) =>
      TRANSITION_ID_RE.test(id)
    )
    const labels = new Map<string, string>()
    if (ids.length) {
      const rows = (await db('nivaro_workflow_transitions')
        .whereIn('id', ids)
        .select('id', 'label')) as Array<{ id: unknown; label: unknown }>
      for (const r of rows) labels.set(String(r.id).toLowerCase(), String(r.label ?? ''))
    }
    return {
      data: {
        name: workspace.name,
        branding: workspace.branding,
        collections: views.map((v) => ({
          collection: v.collection,
          readable: partnerReadableFields(v),
          writable: [...v.writable],
          filterable: [...v.filterable],
          may_create: !!v.mayCreate,
          // A transition that no longer exists is left out (never shown by id alone).
          transitions: v.transitions
            .filter((id) => labels.has(id.toLowerCase()))
            .map((id) => ({ id, label: labels.get(id.toLowerCase()) as string }))
        }))
      }
    }
  })
}
