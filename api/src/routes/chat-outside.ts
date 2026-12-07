import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { logActivity } from '../services/activity.js'
import {
  chatPartnerOf,
  createOutsideRoom,
  outsideDmKey,
  outsideRoomsOfOrg
} from '../services/chat-outside.js'
import {
  outsideBody,
  outsideCandidateRefusal,
  outsideStatus
} from '../services/chat-outside-rules.js'
import { upsertMembership } from '../services/chat-send.js'
import { partnerNouns } from '../services/partner/nouns.js'
import { partnerVisibilityOf, staffMayReach } from '../services/partner/reach.js'

/**
 * Staff routes for rooms shared with a partner organisation (partner chat), registered inside
 * chatRoutes (`authenticate` already ran). A partner account gets 404 on every one of them.
 *
 *   GET  /outside/reach?org_id= | ?org_item=[&workspace=]   may I message this organisation?
 *                     (org_item alone: the one organisation linked to that item; ambiguous = 404)
 *   POST /outside/dm    { user_id }                         the one DM with that person
 *   POST /outside/group { org_id, user_ids, name? }         a group with them and staff
 *   POST /outside/team  { org_id }                          the organisation's team room
 *
 * A caller the organisation may not reach is answered 409 with the reason:
 * TURN_ON_VISIBILITY (an admin switched off "Visible to <partners>"), NOT_REACHABLE or
 * ORG_DISABLED.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const up = (v: unknown) => String(v ?? '').toUpperCase()

type Reason = 'TURN_ON_VISIBILITY' | 'NOT_REACHABLE' | 'ORG_DISABLED'
const REASON_WORDS: Record<Reason, string> = {
  TURN_ON_VISIBILITY: 'Turn on the visibility switch in your profile to message them.',
  NOT_REACHABLE: 'You are not set up to message this organisation.',
  ORG_DISABLED: 'This organisation is switched off.'
}

interface Org {
  id: string
  name: string
  workspaceId: string
  active: boolean
}

async function orgBy(q: { org_id?: unknown; org_item?: unknown; workspace?: unknown }) {
  let row: Record<string, unknown> | undefined
  if (UUID_RE.test(String(q.org_id ?? '')))
    row = await db('nivaro_partner_orgs')
      .where({ id: String(q.org_id) })
      .first()
  else if (q.org_item != null && UUID_RE.test(String(q.workspace ?? '')))
    row = await db('nivaro_partner_orgs')
      .where({ linked_item: String(q.org_item).slice(0, 64), workspace_id: String(q.workspace) })
      .first()
  else if (q.org_item != null && String(q.org_item) !== '') {
    // No workspace named: the organisation linked to this item, when exactly one is.
    const rows = (await db('nivaro_partner_orgs')
      .where({ linked_item: String(q.org_item).slice(0, 64) })
      .limit(2)) as Array<Record<string, unknown>>
    row = rows.length === 1 ? rows[0] : undefined
  }
  if (!row) return null
  return {
    id: up(row.id),
    name: String(row.name ?? ''),
    workspaceId: String(row.workspace_id ?? ''),
    active: row.status === 'active'
  } satisfies Org
}

/** Why `req.user` may not message `org` (null = may). */
async function reachRefusal(req: FastifyRequest, org: Org): Promise<Reason | null> {
  if (!org.active) return 'ORG_DISABLED'
  const me = String(req.user!.id)
  if (await staffMayReach(me, org.id)) return null
  if (req.isAdmin && !(await partnerVisibilityOf(me))) return 'TURN_ON_VISIBILITY'
  return 'NOT_REACHABLE'
}

function refuse(reply: FastifyReply, reason: Reason) {
  return reply.code(409).send({ error: REASON_WORDS[reason], code: reason })
}

async function activeMembers(orgId: string) {
  return (await db('nivaro_partner_members as m')
    .join('nivaro_users as u', 'u.id', 'm.user_id')
    .where('m.org_id', orgId)
    .where('m.status', 'active')
    .orderBy('u.first_name')
    .select('m.user_id', 'u.first_name', 'u.last_name', 'm.status')) as Array<
    Record<string, unknown>
  >
}

const nameOf = (r: Record<string, unknown> | undefined) =>
  [r?.first_name, r?.last_name].filter(Boolean).join(' ').trim()

export function registerChatOutside(app: FastifyInstance): void {
  const notFound = { error: 'Not found' }

  /** Partner accounts never use these routes (a failed check counts as one). */
  async function staffOnly(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const p = await chatPartnerOf(String(req.user!.id)).catch(() => 'unknown' as const)
    if (p !== null) {
      reply.code(404).send(notFound)
      return false
    }
    return true
  }

  app.get('/outside/reach', async (req, reply) => {
    if (!(await staffOnly(req, reply))) return reply
    const org = await orgBy(req.query as Record<string, unknown>)
    if (!org) return reply.code(404).send(notFound)
    const reason = await reachRefusal(req, org)
    const nouns = await partnerNouns(org.workspaceId)
    // People of the organisation: for staff who may message it, and for admins.
    const members = !reason || req.isAdmin ? await activeMembers(org.id) : []
    return {
      data: {
        org_id: org.id,
        org_name: org.name,
        noun: nouns.one,
        noun_plural: nouns.many,
        may_start: reason === null,
        reason,
        members: members.map((m) => ({
          user_id: up(m.user_id),
          first_name: m.first_name ?? null,
          last_name: m.last_name ?? null,
          status: String(m.status ?? '')
        }))
      }
    }
  })

  app.post('/outside/dm', async (req, reply) => {
    if (!(await staffOnly(req, reply))) return reply
    const target = String((req.body as { user_id?: unknown } | null)?.user_id ?? '')
    if (!UUID_RE.test(target)) return reply.code(400).send({ error: 'user_id is required' })
    const partner = await chatPartnerOf(target)
    if (!partner?.orgId || partner.state !== 'active' || !partner.orgActive)
      return reply.code(404).send(notFound)
    const org = await orgBy({ org_id: partner.orgId })
    if (!org) return reply.code(404).send(notFound)
    const reason = await reachRefusal(req, org)
    if (reason) return refuse(reply, reason)
    const me = up(req.user!.id)
    const people = (await db('nivaro_users')
      .whereIn('id', [me, up(target)])
      .select('id', 'first_name', 'last_name')) as Array<Record<string, unknown>>
    const byId = new Map(people.map((p) => [up(p.id), p]))
    const made = await createOutsideRoom({
      orgId: org.id,
      kind: 'outside_dm',
      name: `${nameOf(byId.get(me)) || 'Staff'} and ${nameOf(byId.get(up(target))) || 'partner'}`,
      memberIds: [me, up(target)],
      createdBy: me,
      uniqueKey: outsideDmKey(org.id, me, target)
    })
    // Someone who left the DM is back in it when it is opened again.
    if (!made.created) for (const id of [me, up(target)]) await upsertMembership(id, made.room, {})
    else
      void logActivity({
        action: 'chat-outside-dm',
        user: req.user!.id,
        collection: 'nivaro_chat_channels',
        item: made.room.slice(3),
        comment: `outside DM with a ${org.name} person`,
        req
      })
    return reply.code(201).send({ data: { room: made.room, created: made.created } })
  })

  app.post('/outside/group', async (req, reply) => {
    if (!(await staffOnly(req, reply))) return reply
    const b = (req.body ?? {}) as { org_id?: unknown; user_ids?: unknown; name?: unknown }
    const org = await orgBy({ org_id: b.org_id })
    if (!org) return reply.code(404).send(notFound)
    const me = up(req.user!.id)
    const ids = [
      ...new Set(
        (Array.isArray(b.user_ids) ? b.user_ids : [])
          .map(up)
          .filter((v) => UUID_RE.test(v) && v !== me)
      )
    ]
    if (ids.length < 1 || ids.length > 20)
      return reply.code(400).send({ error: 'Pick 1 to 20 people' })
    const reason = await reachRefusal(req, org)
    if (reason) return refuse(reply, reason)
    const refused = await outsideCandidateRefusal(org.id, 'outside_group', ids)
    if (refused) return reply.code(outsideStatus(refused.code)).send(outsideBody(refused.code))
    const people = (await db('nivaro_users')
      .whereIn('id', [me, ...ids])
      .select('id', 'first_name')) as Array<Record<string, unknown>>
    const fallback = people
      .map((p) => String(p.first_name ?? '').trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(', ')
    const name =
      String(b.name ?? '')
        .trim()
        .slice(0, 100) ||
      fallback ||
      `${org.name} group`
    const made = await createOutsideRoom({
      orgId: org.id,
      kind: 'outside_group',
      name,
      memberIds: [me, ...ids],
      createdBy: me
    })
    void logActivity({
      action: 'chat-group-create',
      user: req.user!.id,
      collection: 'nivaro_chat_channels',
      item: made.room.slice(3),
      comment: `${ids.length + 1} members, shared with ${org.name}`,
      req
    })
    return reply.code(201).send({ data: { room: made.room } })
  })

  app.post('/outside/team', async (req, reply) => {
    if (!(await staffOnly(req, reply))) return reply
    const org = await orgBy({ org_id: (req.body as { org_id?: unknown } | null)?.org_id })
    if (!org) return reply.code(404).send(notFound)
    const reason = await reachRefusal(req, org)
    if (reason) return refuse(reply, reason)
    const { syncOutsideRooms } = await import('../services/chat-outside-sync.js')
    await syncOutsideRooms(app, org.id, { force: true })
    const team = (await outsideRoomsOfOrg(org.id)).find((r) => r.kind === 'outside_team')
    // The team room is made once the organisation has someone active.
    if (!team) return reply.code(404).send(notFound)
    // A reachable staff member may join (review M-1, ruled): the join is logged naming the
    // organisation, and their read mark starts now (no unread backlog).
    const me = up(req.user!.id)
    const already = await db('nivaro_chat_memberships').where({ user: me, room: team.room }).first()
    if (!already) {
      await upsertMembership(me, team.room, { last_read_at: new Date() })
      await logActivity({
        action: 'chat-outside-team-join',
        user: req.user!.id,
        collection: 'nivaro_chat_channels',
        item: team.room.slice(3),
        comment: `joined the team room shared with ${org.name}`,
        req
      })
      const { announceOutsideChat } = await import('../services/partner/chat-live.js')
      void announceOutsideChat(team.room, 'rooms')
    }
    return { data: { room: team.room } }
  })
}
