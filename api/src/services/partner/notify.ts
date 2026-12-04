import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { getCollection } from '../collections.js'
import { notifyUser } from '../notification-channels.js'
import { emitPartnerEvent } from './bus.js'
import { partnerConfig } from './config.js'
import type { PartnerCaller } from './types.js'
import { partnerMayOn } from './wall.js'

/**
 * Notifications to an organisation's people. The text is fixed per kind: it never carries a
 * comment, a field value or anything an internal note held. The one thing taken from the record
 * is a title, and only from fields the collection's partner view lists as readable (else the
 * record's id). The link points at the partner host, never at the request that raised the event.
 * Only active members of an active organisation hear anything, and only about records they can
 * see; the category is 'partner'.
 */

export type PartnerNotifyKind = 'share_added' | 'comment_reply' | 'record_moved' | 'invite_approved'

export type PartnerNotifyEvent = {
  kind: PartnerNotifyKind
  collection?: string
  item?: string
  /** Tell this member only (and only when they are an active member of the organisation). */
  userId?: string
}

const TEXT: Record<PartnerNotifyKind, { subject: string; message: string }> = {
  share_added: {
    subject: 'A record was shared with your organisation',
    message: 'A new record is now available to your organisation.'
  },
  comment_reply: {
    subject: 'New reply on a shared record',
    message: 'There is a new reply on a record shared with your organisation.'
  },
  record_moved: {
    subject: 'A shared record moved to a new stage',
    message: 'A record shared with your organisation moved to a new stage.'
  },
  invite_approved: {
    subject: 'Your invitation was approved',
    message: 'Your organisation invitation was approved. You can now sign in.'
  }
}

const TITLE_MAX = 120

/** Field names in a "{{a}} {{b.c}}" display template (plain names only). */
function templateFields(template: unknown): string[] {
  if (typeof template !== 'string') return []
  const out: string[] = []
  for (const m of template.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) out.push(m[1])
  return out
}

/** The record's title from readable fields only: title, name, or the display template's fields. */
export async function partnerRecordTitle(
  collection: string,
  item: string,
  readable: readonly string[]
): Promise<string> {
  const fallback = `#${item}`
  // Each field is selected as the view spells it (the live column), never a literal 'title'.
  const spelled = new Map(readable.map((f) => [f.toLowerCase(), f]))
  const ok = new Set(spelled.keys())
  const pick: string[] = []
  const direct = ['title', 'name'].find((f) => ok.has(f))
  if (direct) pick.push(spelled.get(direct) as string)
  else {
    const tpl = templateFields(
      (await getCollection(collection).catch(() => undefined))?.display_template
    )
    // A template is used only whole: one hidden field and it is not used at all.
    if (tpl.length && tpl.every((f) => ok.has(f.toLowerCase())))
      pick.push(...tpl.map((f) => spelled.get(f.toLowerCase()) as string))
  }
  if (!pick.length) return fallback
  const row = (await db(collection).where('id', item).first(pick)) as
    | Record<string, unknown>
    | undefined
  const text = pick
    .map((f) => (row?.[f] == null ? '' : String(row[f]).trim()))
    .filter(Boolean)
    .join(' ')
  if (!text) return fallback
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1)}…` : text
}

/** The public origin of the organisation's partner host (no trailing slash); null when none. */
async function hostOrigin(workspaceId: string): Promise<string | null> {
  const cfg = await partnerConfig()
  const ws = String(workspaceId).toLowerCase()
  const hosts = cfg.hosts.filter((h) => h.workspaceId.toLowerCase() === ws && h.status === 'active')
  const withOrigin = hosts.find((h) => h.origin)
  const raw = withOrigin?.origin ?? (hosts[0] ? `https://${hosts[0].hostname}` : null)
  const fallback = cfg.workspaces.get(ws)?.frontendOrigin ?? null
  const origin = raw ?? fallback
  return origin ? origin.replace(/\/+$/, '') : null
}

/** Tells an organisation's people about one event. Never throws: a failure tells nobody. */
export async function notifyPartnerOrg(
  app: FastifyInstance,
  orgId: string,
  ev: PartnerNotifyEvent
): Promise<void> {
  try {
    const org = (await db('nivaro_partner_orgs').where('id', orgId).first()) as
      | { id: string; workspace_id: string; linked_item: string; status: string }
      | undefined
    if (!org || org.status !== 'active') return
    const q = db('nivaro_partner_members').where({ org_id: org.id, status: 'active' })
    if (ev.userId) q.where('user_id', ev.userId)
    const members = (await q) as Array<{ user_id: string; is_org_admin: unknown }>
    if (!members.length) return
    const cfg = await partnerConfig()
    const ws = String(org.workspace_id).toLowerCase()
    const view = ev.collection ? cfg.views.get(ws)?.get(ev.collection.toLowerCase()) : undefined
    if (ev.collection && !view) return
    const origin = await hostOrigin(org.workspace_id)
    const title =
      view && ev.item
        ? await partnerRecordTitle(view.collection, String(ev.item), view.readable)
        : null
    const text = TEXT[ev.kind]
    const target =
      origin && ev.collection && ev.item
        ? {
            kind: 'external' as const,
            url: `${origin}/records/${encodeURIComponent(ev.collection)}/${encodeURIComponent(String(ev.item))}`
          }
        : null
    for (const m of members) {
      if (ev.collection && ev.item) {
        const caller: PartnerCaller = {
          userId: String(m.user_id),
          orgId: String(org.id),
          orgItemId: String(org.linked_item),
          workspaceId: String(org.workspace_id),
          isOrgAdmin: !!m.is_org_admin
        }
        if (!(await partnerMayOn(caller, ev.collection, String(ev.item)))) continue
      }
      try {
        // No collection / item here: those would make an internal record link out of it.
        await notifyUser(app, String(m.user_id), {
          subject: text.subject,
          message: title ? `${text.message} ${title}` : text.message,
          category: 'partner',
          channels: { inapp: true },
          ...(target ? { target } : {})
        })
        emitPartnerEvent({ kind: 'notification', userId: String(m.user_id) })
      } catch {
        /* one person's failure never stops the rest */
      }
    }
  } catch {
    /* fail quiet: a notification is never worth failing the share that raised it */
  }
}
