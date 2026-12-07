import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import type { OutsideRoom } from '../chat-outside.js'
import type { ChatRow } from '../chat-send.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { chatPreview } from './chat-view.js'
import { notifyPartnerOrg } from './notify.js'

/**
 * Tells partner people about a new message in their outside rooms (partner chat), always as a
 * category `partner` notification (notifyPartnerOrg) — staff notices never reach them:
 *
 *   outside_dm / outside_group   one notice per room per person per PARTNER_CHAT_NOTE_GAP_S
 *                                (Redis SET NX EX), or every time they are mentioned
 *   outside_team / org_team      mentions only
 *
 * Never the sender, never someone who muted or archived the room. The text is the sender's name
 * and a plain preview of a message the person can read anyway (they are in the room). Answers
 * how many were told; never throws.
 */

export const PARTNER_CHAT_NOTE_GAP_S = 600
const PREVIEW_MAX = 200

type NoteRedis = { set: (...a: unknown[]) => Promise<unknown> }

export async function notifyPartnersOfChat(
  app: FastifyInstance,
  row: ChatRow,
  outside: OutsideRoom
): Promise<number> {
  try {
    if (row.is_system || !row.sender) return 0
    const sender = String(row.sender).toUpperCase()
    const memberships = (await db('nivaro_chat_memberships as m')
      .join('nivaro_partner_members as p', 'p.user_id', 'm.user')
      .where('m.room', row.room)
      .where('p.org_id', outside.orgId)
      .where('p.status', 'active')
      .select('m.user', 'm.is_muted', 'm.archived_at')) as Array<Record<string, unknown>>
    const mentioned = new Set((row.mentions ?? []).map((m) => String(m).toUpperCase()))
    const teamRoom = outside.kind === 'outside_team' || outside.kind === 'org_team'
    const redis = (app as unknown as { redis?: NoteRedis }).redis
    const subject = `New message from ${(row.sender_name ?? '').trim() || 'someone'}`.slice(0, 200)
    const message = chatPreview(row.message, PREVIEW_MAX) || 'Sent a file'
    const path = `/chat?room=${encodeURIComponent(row.room)}`
    let told = 0
    for (const m of memberships) {
      const user = String(m.user).toUpperCase()
      if (user === sender) continue
      const muted = !!m.is_muted || !!m.archived_at
      const named = mentioned.has(user)
      if (!named && (teamRoom || muted)) continue
      if (!named) {
        // One notice per room per person per gap; Redis away = no notice (never a flood).
        if (!redis) continue
        // Not listed in credential-binding.guard.test.ts on purpose: a "told already" marker,
        // not a credential, and no credential word in the key, so the guard's scan never
        // finds it (an entry it cannot find fails as stale). The key carries the tenant.
        const key = `nvr:partner-chat-note:${currentTenantKey()}:${row.room}:${user}`
        const ok = await redis.set(key, '1', 'EX', PARTNER_CHAT_NOTE_GAP_S, 'NX').catch(() => null)
        if (ok !== 'OK' && ok !== true) continue
      }
      told += await notifyPartnerOrg(app, outside.orgId, {
        kind: 'chat_message',
        userId: String(m.user),
        text: { subject, message },
        path
      })
    }
    return told
  } catch {
    return 0
  }
}
