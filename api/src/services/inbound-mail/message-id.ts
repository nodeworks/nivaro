import { randomUUID } from 'node:crypto'
import { hasColumn } from '../../lib/column-probe.js'

/**
 * Message-IDs on our own sends (migration 608, inbound mail). Every mail that really goes out
 * carries a Message-ID WE chose, stored on its mail-log row, so a reply, a bounce report (DSN) or
 * an out-of-office answer that names it (In-Reply-To / References / the DSN's returned headers)
 * is matched to the exact send — and to its record or chat room — without guessing from subjects.
 *
 *   core sends (sendMail / sendRawMail)          <nvr.{32 hex}@{sender domain}>
 *   extension sends (ctx.mail.send)              <nvr.ext.{32 hex}@{sender domain}>
 *
 * The split decides who acts on a human reply: core acts on replies to a core id (record notice →
 * record comment, chat notice → chat message); a reply to an `nvr.ext.` id belongs to the
 * extension that sent it (efp-ops bid mail → bid reply filing), and core only tracks its
 * delivery (bounce / delay / auto-reply). Pure helpers here, plus the column probe.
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

/** The `message_id` column to spread into a mail-log insert, or {} (no id, or a database behind
 *  migration 608 — probed per tenant, so logging never breaks). */
export async function messageIdFields(
  id: string | null | undefined
): Promise<Record<string, unknown>> {
  if (!id) return {}
  if (!(await hasColumn('nivaro_mail_log', 'message_id'))) return {}
  return { message_id: id.slice(0, 255) }
}
