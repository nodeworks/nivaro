import { randomUUID } from 'node:crypto'
import { db } from '../../db/index.js'
import { hasColumn } from '../../lib/column-probe.js'

/**
 * Message-IDs on our own sends (migration 608, inbound mail). Every mail that really goes out
 * carries a Message-ID WE chose, stored in nivaro_mail_sends beside its mail-log row, so a reply, a bounce report (DSN) or
 * an out-of-office answer that names it (In-Reply-To / References / the DSN's returned headers)
 * is matched to the exact send — and to its record or chat room — without guessing from subjects.
 *
 *   core sends (sendMail / sendRawMail)          <nvr.{32 hex}@{sender domain}>
 *   extension sends (ctx.mail.send)              <nvr.ext.{32 hex}@{sender domain}>
 *
 * The split decides who acts on a human reply: core acts on replies to a core id (record notice →
 * record comment, chat notice → chat message); a reply to an `nvr.ext.` id belongs to the
 * extension that sent it (efp-ops bid mail → bid reply filing), and core only tracks its
 * delivery (bounce / delay / auto-reply). Pure helpers here, plus the send record (nivaro_mail_sends).
 */

export type MessageIdKind = 'core' | 'ext'

const OUR_ID = /<?(nvr\.(?:ext\.)?[0-9a-f]{32})@([^<>\s@]+)>?/gi

/** The domain part a Message-ID borrows from the sender address (`Name <a@b.c>` or `a@b.c`). */
export function senderDomain(from: string | null | undefined): string {
  const raw = String(from ?? '')
  const m = /<([^<>]+)>\s*$/.exec(raw)
  const address = (m ? m[1] : raw).trim()
  const at = address.lastIndexOf('@')
  const domain =
    at >= 0
      ? address
          .slice(at + 1)
          .trim()
          .toLowerCase()
      : ''
  return /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain) ? domain : 'nivaro.local'
}

/** A fresh Message-ID for one send. */
export function newMessageId(
  from: string | null | undefined,
  kind: MessageIdKind = 'core'
): string {
  const hex = randomUUID().replace(/-/g, '')
  return `<nvr.${kind === 'ext' ? 'ext.' : ''}${hex}@${senderDomain(from)}>`
}

/** Every one of OUR Message-IDs named in a header value (In-Reply-To, References, a DSN's
 *  returned Message-ID), in the order they appear, de-duplicated, angle brackets kept. */
export function ourMessageIds(...values: Array<string | null | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (!value) continue
    for (const m of String(value).matchAll(OUR_ID)) {
      const id = `<${m[1].toLowerCase()}@${m[2].toLowerCase()}>`
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/** Which side sent a send with this id. */
export function messageIdKind(id: string): MessageIdKind {
  return /^<?nvr\.ext\./i.test(id) ? 'ext' : 'core'
}

export const SENDS_TABLE = 'nivaro_mail_sends'

/** Does this database have nivaro_mail_sends (migration 608)? Probed per tenant. */
export async function sendsTableReady(): Promise<boolean> {
  return hasColumn(SENDS_TABLE, 'message_id')
}

function joinList(list: readonly string[] | null | undefined): string | null {
  if (!list?.length) return null
  return list
    .map((a) => String(a ?? '').trim())
    .filter(Boolean)
    .join(', ')
}

/**
 * Record one send that really went out with our own Message-ID (migration 608): a row in
 * nivaro_mail_sends beside its mail-log row — the mail log itself is never altered (production
 * replicates it). `intended` = the original recipients when test mode sent the mail elsewhere
 * (a reply is judged against them, never the test inbox). Never throws: a database behind 608,
 * or a failed insert, just means this send cannot be matched later.
 */
export async function recordSend(send: {
  messageId: string | null | undefined
  mailLogId: number | null
  recipients: readonly string[]
  intended?: readonly string[] | null
  collection?: string | null
  item?: string | number | null
  template?: string | null
}): Promise<void> {
  if (!send.messageId) return
  try {
    if (!(await sendsTableReady())) return
    await db(SENDS_TABLE).insert({
      message_id: send.messageId.toLowerCase().slice(0, 255),
      mail_log_id: send.mailLogId,
      recipients: joinList(send.recipients),
      intended: joinList(send.intended ?? null),
      collection: send.collection ? String(send.collection).slice(0, 100) : null,
      item: send.item != null && send.item !== '' ? String(send.item).slice(0, 255) : null,
      template: send.template ? String(send.template).slice(0, 120) : null,
      created_at: new Date()
    })
  } catch (err) {
    if (!sendWarned) {
      sendWarned = true
      console.warn(
        '[mail] could not record a send for inbound matching:',
        err instanceof Error ? err.message : err
      )
    }
  }
}
let sendWarned = false

export interface SendDelivery {
  delivery_status: string | null
  delivery_detail: string | null
  delivery_at: Date | string | null
}

/** The delivery status of mail-log rows (one read for a page of ≤ 200 ids; {} behind 608). The
 *  mail log shows its chips from this: nivaro_mail_log carries no inbound-mail column. */
export async function deliveryByLogIds(ids: readonly number[]): Promise<Map<number, SendDelivery>> {
  const out = new Map<number, SendDelivery>()
  const list = [...new Set(ids.filter((n) => Number.isFinite(n)))].slice(0, 200)
  if (!list.length || !(await sendsTableReady())) return out
  const rows = (await db(SENDS_TABLE)
    .whereIn('mail_log_id', list)
    .whereNotNull('delivery_status')
    .select('mail_log_id', 'delivery_status', 'delivery_detail', 'delivery_at')) as Array<
    Record<string, unknown>
  >
  for (const r of rows)
    out.set(Number(r.mail_log_id), {
      delivery_status: r.delivery_status == null ? null : String(r.delivery_status),
      delivery_detail: r.delivery_detail == null ? null : String(r.delivery_detail),
      delivery_at: (r.delivery_at as Date | string | null) ?? null
    })
  return out
}

/** Spread the delivery fields onto mail-log rows (null when nothing was heard back). */
export async function withDelivery<T extends { id: unknown }>(
  rows: T[]
): Promise<Array<T & SendDelivery>> {
  const map = await deliveryByLogIds(rows.map((r) => Number(r.id)))
  return rows.map((r) => ({
    ...r,
    ...(map.get(Number(r.id)) ?? {
      delivery_status: null,
      delivery_detail: null,
      delivery_at: null
    })
  }))
}
