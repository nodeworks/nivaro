import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { createPartnerInvite, listOpenTeamInvites } from '../../services/partner/invites.js'
import {
  listPartnerMembers,
  setPartnerMemberStatus,
  setPartnerOrgAdmin
} from '../../services/partner/membership.js'
import { partnerCallerChain } from './guard.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Partner team: the organisation's people; organisation admins invite and manage them. */
export async function teamRoutes(app: FastifyInstance): Promise<void> {
  const pre = partnerCallerChain

  // `{ data: members }` for everyone; an organisation admin also gets `invites` beside `data`:
  // the organisation's open invites as `{ email, status, expires_at }` (services/partner/invites.ts
  // listOpenTeamInvites: each as answered when made, until its first expiry; never a code, an
  // invite id or the inviter, and an address that already has an account reads like any other).
  // Anyone else's answer has no `invites` key at all.
  app.get('/team', { preHandler: pre }, async (req) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    const members = await listPartnerMembers(caller.orgId)
    const data = members.map((m) => ({
      user_id: m.userId,
      email: m.email,
      name: m.name,
      status: m.status,
      is_org_admin: m.isOrgAdmin
    }))
    if (!caller.isOrgAdmin) return { data }
    return { data, invites: await listOpenTeamInvites(caller.orgId) }
  })

  app.post<{ Body: { email?: unknown } }>('/team/invites', { preHandler: pre }, async (req) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    if (!caller.isOrgAdmin) throw new PartnerRefusal('NOT_ALLOWED')
    const email = (req.body as { email?: unknown } | null)?.email
    if (typeof email !== 'string' || !email.trim() || email.length > 320)
      throw new PartnerRefusal('INVALID')
    const made = await createPartnerInvite(app, {
      orgId: caller.orgId,
      email,
      by: caller.userId,
      asStaff: false
    })
    // Only the flag: whether the address already had an account is never part of the answer.
    await partnerAudit(app, req, caller, 'invite')
    return { data: { status: made.needsStaffApproval ? 'waiting_for_staff' : 'sent' } }
  })

  app.patch<{ Params: { userId: string }; Body: { status?: unknown; is_org_admin?: unknown } }>(
    '/team/:userId',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      if (!caller.isOrgAdmin) throw new PartnerRefusal('NOT_ALLOWED')
      const target = String(req.params.userId)
      const member = UUID.test(target)
        ? ((await db('nivaro_partner_members')
            .where({ user_id: target, org_id: caller.orgId })
            .first('user_id')) as { user_id: string } | undefined)
        : undefined
      if (!member) throw new PartnerRefusal('NOT_FOUND')
      const body = (req.body ?? {}) as { status?: unknown; is_org_admin?: unknown }
      const hasStatus = body.status !== undefined
      const hasAdmin = body.is_org_admin !== undefined
      if (hasStatus === hasAdmin) throw new PartnerRefusal('INVALID')
      const self = target.toLowerCase() === String(caller.userId).toLowerCase()
      if (hasStatus) {
        if (body.status !== 'active' && body.status !== 'disabled')
          throw new PartnerRefusal('INVALID')
        if (self && body.status === 'disabled') throw new PartnerRefusal('NOT_ALLOWED')
        // Turning a person back on (it may undo a staff disable and opens a setup window) is staff's.
        if (body.status !== 'disabled') throw new PartnerRefusal('NOT_ALLOWED')
        await setPartnerMemberStatus(app, String(member.user_id), body.status, caller.userId)
        await partnerAudit(app, req, caller, 'team_change', undefined, {
          status: body.status,
          member: String(member.user_id)
        })
      } else {
        if (typeof body.is_org_admin !== 'boolean') throw new PartnerRefusal('INVALID')
        // Nobody removes their own admin rights: an organisation is never left with none by it.
        if (self && body.is_org_admin === false) throw new PartnerRefusal('NOT_ALLOWED')
        await setPartnerOrgAdmin(String(member.user_id), body.is_org_admin, caller.userId)
        await partnerAudit(app, req, caller, 'team_change', undefined, {
          kind: body.is_org_admin ? 'admin_on' : 'admin_off',
          member: String(member.user_id)
        })
      }
      return { data: { ok: true } }
    }
  )
}
