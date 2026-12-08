/**
 * Inbound mail — the classifier, DSN parser and sender check (pure; tested on hand-written,
 * anonymised fixtures shaped like the real mailbox: Exchange NDRs, "Delivery delayed" DSNs,
 * Outlook automatic replies, Outlook reply-all, a forged From).
 *
 *   self_copy    a copy the app sent to its own mailbox (From = the mailbox)
 *   dsn_failed   a delivery report saying the mail was NOT delivered
 *   dsn_delayed  a delivery report saying delivery is still being tried
 *   auto_reply   an automatic answer (out of office, auto-submitted, bulk/list precedence)
 *   reply        a person's answer naming one of OUR Message-IDs (In-Reply-To / References)
 *   other        anything else (never acted on)
 */
import {
  authMethodProperty,
  authMethodResult,
  type MailboxHeader,
  trustedAuthenticationResults
} from '@nivaro/extension-kit'
import { inboundAuthservIds } from './auth-ids.js'
import { ourMessageIds } from './message-id.js'

export type InboundKind =
  | 'self_copy'
  | 'dsn_failed'
  | 'dsn_delayed'
  | 'auto_reply'
  | 'reply'
  | 'other'

export interface InboundFacts {
  /** The connected mailbox it arrived in (lower-case). */
  mailbox: string
  /** The From address (lower-case), null when there is none. */
  from: string | null
  subject: string
  headers: MailboxHeader[]
  bodyText: string
}

/** How much of a body is ever read by a pattern here (security review 2026-12-08, H2): every
 *  pattern runs on at most this much, line by line or anchored without nested repeats. */
export const MAX_CLASSIFY_CHARS = 64 * 1024

/** The first MAX_CLASSIFY_CHARS of a body, split into lines (CR, LF or CRLF), each ≤ 2,000. */
function bodyLines(text: string): string[] {
  return String(text ?? '')
    .slice(0, MAX_CLASSIFY_CHARS)
    .split(/\r\n|\r|\n/)
    .map((l) => l.slice(0, 2_000))
}

export interface Classified {
  kind: InboundKind
  /** Our Message-IDs this message names, most direct first: In-Reply-To, then References newest
   *  first, then (delivery reports only) ids quoted in the report's body. */
  ids: string[]
}

/** Every value of a header (case-insensitive name), in order. */
export function headerValues(headers: MailboxHeader[], name: string): string[] {
  const n = name.toLowerCase()
  return headers.filter((h) => h.name.toLowerCase() === n).map((h) => h.value)
}

function header(headers: MailboxHeader[], name: string): string | null {
  return headerValues(headers, name)[0] ?? null
}

const DSN_FAILED_SUBJECT =
  /^(undeliverable|undelivered mail|delivery status notification \(failure\)|mail delivery failed|returned mail|failure notice|delivery failure|non[- ]?delivery)/i
const DSN_DELAYED_SUBJECT =
  /^(delivery delayed|delivery status notification \(delay\)|warning: (could not send|delayed)|delayed mail|message delivery delayed)/i
const AUTO_SUBJECT =
  /^(automatic reply|auto(?:matic)?[- ]?(?:reply|response)|out of (?:the )?office|ooo\b|autoreply|abwesend|r[ée]ponse automatique)/i
const DAEMON_FROM = /^(mailer-daemon|postmaster|microsoftexchange[0-9a-f]*)@/i

/** Strip "RE: FW: [EXTERNAL] " style prefixes a subject may carry before its own words. */
function bareSubject(subject: string): string {
  let s = subject.trim()
  for (let i = 0; i < 6; i++) {
    const next = s
      .replace(/^(re|fw|fwd|aw|wg|sv|vs)\s*:\s*/i, '')
      .replace(/^\[[^\]]{1,30}\]\s*/, '')
    if (next === s) break
    s = next
  }
  return s
}

/** The top Content-Type says this is an RFC 3464 delivery report. */
export function isReportContentType(headers: MailboxHeader[]): boolean {
  const ct = (header(headers, 'content-type') ?? '').toLowerCase()
  return ct.includes('multipart/report') && ct.includes('delivery-status')
}

const DELAYED_TEXT =
  /delivery (?:is|has been) delayed|hasn't been delivered yet|will continue to be attempted/i
const FAILED_TEXT =
  /delivery has failed|couldn't be delivered|could not be delivered|undeliverable|permanent(?:ly)? (?:error|fail)/i

/**
 * A delivery report, and which kind. Never reads an `Action:` line from the body: the report's
 * own delivery-status part decides that later (handle.ts refines the kind from the raw report),
 * so a body can never steer it. A report with no hint in its subject or text counts as failed
 * until its part says otherwise.
 */
function isReport(facts: InboundFacts): 'failed' | 'delayed' | null {
  const report = isReportContentType(facts.headers)
  const subject = facts.subject.trim().slice(0, 500)
  if (DSN_DELAYED_SUBJECT.test(subject)) return 'delayed'
  if (DSN_FAILED_SUBJECT.test(subject)) return 'failed'
  if (report || (facts.from && DAEMON_FROM.test(facts.from))) {
    const text = String(facts.bodyText ?? '').slice(0, MAX_CLASSIFY_CHARS)
    if (DELAYED_TEXT.test(text)) return 'delayed'
    if (FAILED_TEXT.test(text)) return 'failed'
    if (report) return 'failed'
  }
  return null
}

function isAutomatic(facts: InboundFacts): boolean {
  const auto = (header(facts.headers, 'auto-submitted') ?? '').trim().toLowerCase()
  if (auto && auto !== 'no') return true
  const precedence = (header(facts.headers, 'precedence') ?? '').trim().toLowerCase()
  if (['auto_reply', 'bulk', 'junk', 'list'].includes(precedence)) return true
  if (header(facts.headers, 'x-autoreply') || header(facts.headers, 'x-autorespond')) return true
  if (header(facts.headers, 'list-id') || header(facts.headers, 'list-unsubscribe')) return true
  if (AUTO_SUBJECT.test(facts.subject.trim().slice(0, 500))) return true
  // Outlook's out-of-office stamp on its own is not enough (meeting answers carry it too); with
  // an out-of-office subject it already matched above.
  return false
}

function referenceIds(headers: MailboxHeader[]): string[] {
  const inReplyTo = headerValues(headers, 'in-reply-to')
  const refs = headerValues(headers, 'references')
  // References lists the oldest first: the direct parent is the last one.
  const refIds = ourMessageIds(...refs).reverse()
  return ourMessageIds(...inReplyTo, ...refIds.map((id) => id))
}

export function classifyInbound(facts: InboundFacts): Classified {
  if (facts.from && facts.from === facts.mailbox) return { kind: 'self_copy', ids: [] }
  const ids = referenceIds(facts.headers)
  const report = isReport(facts)
  if (report) {
    // A report quotes the returned message's headers in its body: our id is often only there.
    const withBody = ourMessageIds(
      ...ids,
      String(facts.bodyText ?? '').slice(0, MAX_CLASSIFY_CHARS)
    )
    return { kind: report === 'failed' ? 'dsn_failed' : 'dsn_delayed', ids: withBody }
  }
  if (isAutomatic(facts)) return { kind: 'auto_reply', ids }
  if (ids.length) return { kind: 'reply', ids }
  return { kind: 'other', ids }
}

/** A reply-shaped subject: `RE:` (and its common translations), after up to three bracket tags
 *  or forward prefixes. Read on ≤ 300 characters. */
const REPLY_SUBJECT =
  /^(?:(?:\[[^\]]{0,30}\]|fwd?:|wg:|tr:)[ \t]{0,5}){0,3}(?:re|aw|sv|vs|antw|odp|r)[ \t]{0,5}:/i
const OUR_ID_TEXT = /nvr\.(?:ext\.)?[0-9a-f]{32}@/i

/**
 * Is a message worth one Graph headers read? (security review 2026-12-08, L6: a flood of
 * unrelated mail must not cost a Graph call each.) Yes for a delivery report or automatic reply
 * shape (by sender or subject), a reply-shaped subject, or one of our Message-IDs in the subject
 * or the first 64 KB of the body. Never for the app's own copies (From = the mailbox).
 * Limitation: a reply whose subject lost its `RE:` and that quotes no id is not read — it is
 * handled like any other unrelated message.
 */
export function worthReadingHeaders(o: {
  mailbox: string
  from: string | null
  subject: string
  bodyText: string
}): boolean {
  if (o.from && o.from === o.mailbox) return false
  if (!o.from || DAEMON_FROM.test(o.from)) return true
  const subject = String(o.subject ?? '')
    .trim()
    .slice(0, 300)
  if (REPLY_SUBJECT.test(subject)) return true
  if (DSN_FAILED_SUBJECT.test(subject) || DSN_DELAYED_SUBJECT.test(subject)) return true
  if (AUTO_SUBJECT.test(subject)) return true
  if (OUR_ID_TEXT.test(subject)) return true
  return OUR_ID_TEXT.test(String(o.bodyText ?? '').slice(0, MAX_CLASSIFY_CHARS))
}

// ── Delivery reports ─────────────────────────────────────────────────────────

export interface DsnRecipient {
  address: string
  /** Enhanced status code (5.1.1), when the report gives one. */
  status: string | null
  /** The diagnostic / reason line, ≤ 300 characters. */
  reason: string | null
  /** True = the ADDRESS is at fault (does not exist / is disabled): counts as a hard bounce for
   *  the address. A failed report for any other reason (blocked, too big, expired) marks the send
   *  bounced but counts only as a soft bounce for the address. */
  addressFault: boolean
}

const EMAIL = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g
const STATUS = /\b([245])\.(\d{1,3})\.(\d{1,3})\b/

export function addressFaultOf(status: string | null, text: string): boolean {
  if (status) {
    const [cls, subject, detail] = status.split('.')
    if (cls !== '5') return false
    // 5.1.x = bad destination address / mailbox; 5.2.1 = mailbox disabled.
    if (subject === '1') return true
    if (subject === '2' && detail === '1') return true
    return false
  }
  return /couldn't be found|could not be found|does not exist|doesn't exist|no such user|user unknown|unknown user|recipient not found|address rejected|mailbox unavailable|account (?:is )?disabled/i.test(
    text
  )
}

function clip(text: string | null | undefined, max: number): string | null {
  if (!text) return null
  const t = text.replace(/\s+/g, ' ').trim()
  return t ? t.slice(0, max) : null
}

/**
 * The recipients a delivery report is about, with status and reason. `sentTo` = the recipients
 * of the matched send: when the report names nobody in a way we can read, the send's recipients
 * that appear in the report's text are used, and a one-recipient send stands for itself.
 */
export function parseDsn(bodyText: string, sentTo: string[], mailbox: string): DsnRecipient[] {
  const lines = bodyLines(bodyText)
  const found = new Map<string, DsnRecipient>()
  const add = (address: string, status: string | null, reason: string | null) => {
    const a = address.trim().toLowerCase()
    if (!a || a === mailbox) return
    const prev = found.get(a)
    const st = status ?? prev?.status ?? null
    const why = reason ?? prev?.reason ?? null
    found.set(a, {
      address: a,
      status: st,
      reason: why,
      addressFault: addressFaultOf(st, why ?? '')
    })
  }
  // 1. RFC 3464 per-recipient blocks (blank-line separated): Final-Recipient / Status /
  //    Diagnostic-Code. Each line is matched on its own, anchored, `[ \t]*` only.
  const blocks: string[][] = []
  let block: string[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) {
      if (block.length) blocks.push(block)
      block = []
      continue
    }
    block.push(line)
  }
  if (block.length) blocks.push(block)
  for (const b of blocks.slice(0, 200)) {
    let rcpt: string | null = null
    let st: string | null = null
    let diag: string | null = null
    for (const line of b) {
      const fr =
        /^(?:final|original)-recipient:[ \t]*(?:rfc822;[ \t]*)?<?([^\s<>;]+@[^\s<>;]+)>?/i.exec(
          line
        )
      if (fr && !rcpt) rcpt = fr[1]
      const s = /^status:[ \t]*([245]\.\d{1,3}\.\d{1,3})/i.exec(line)
      if (s && !st) st = s[1]
      const d = /^diagnostic-code:[ \t]*(?:smtp;[ \t]*)?(.+)$/i.exec(line)
      if (d && !diag) diag = d[1]
    }
    if (rcpt) add(rcpt, st, clip(diag, 300))
  }
  // 2. Exchange's human text: "Delivery has failed to these recipients or groups:" / "Delivery is
  //    delayed to these recipients or groups:" followed by the addresses (≤ 40 lines).
  if (found.size === 0) {
    const start = lines.findIndex((l) =>
      /delivery has failed to|delivery is delayed to|couldn't be delivered to|could not be delivered to/i.test(
        l
      )
    )
    const section: string[] = []
    if (start >= 0)
      for (let i = start + 1, blanks = 0; i < lines.length && i <= start + 40; i++) {
        const l = lines[i].trim()
        if (/^diagnostic information/i.test(l)) break
        blanks = l ? 0 : blanks + 1
        if (blanks >= 2) break
        section.push(l)
      }
    const text = lines.join('\n')
    const status = STATUS.exec(text)?.[0] ?? null
    const remote = /remote server returned '([^'\n]{1,300})'/i.exec(text)?.[1] ?? null
    const reasonLine =
      remote ??
      lines.find((l) =>
        /the email address you entered couldn't be found|couldn't be found|does not exist|mailbox (?:is )?full|rejected|blocked|hasn't been delivered yet/i.test(
          l
        )
      ) ??
      null
    for (const l of section.join('\n').slice(0, 4_000).split('\n'))
      for (const m of l.slice(0, 400).matchAll(EMAIL)) add(m[0], status, clip(reasonLine, 300))
  }
  // 3. The matched send's recipients that the report mentions; then a one-recipient send.
  if (found.size === 0) {
    const lower = lines.join('\n').toLowerCase()
    const status = STATUS.exec(lower)?.[0] ?? null
    for (const to of sentTo) if (lower.includes(to.toLowerCase())) add(to, status, null)
    if (found.size === 0 && sentTo.length === 1) add(sentTo[0], status, null)
  }
  return [...found.values()].slice(0, 50)
}

// ── Sender check ─────────────────────────────────────────────────────────────

export type SenderProof = 'dmarc' | null

/**
 * Can the From address be trusted? (security review 2026-12-08, H1.) The ONE proof, for every
 * sender, internal or not:
 *  - the TRUSTED Authentication-Results (kit trustedAuthenticationResults: only the topmost
 *    header, only from a receiving service on the trusted list — env INBOUND_MAIL_AUTHSERV_IDS,
 *    default Exchange Online's own) says dmarc=pass, its header.from is the From domain, and
 *    compauth is not fail; and
 *  - Graph's `sender` is the From address (no send-on-behalf / delegate).
 * `X-MS-Exchange-Organization-AuthAs: Internal` is never proof: the counts-only dry run of the
 * real mailbox (2026-12-08, round 1) found it on every message, and found no header that tells
 * internal mail from external mail — so internal senders need dmarc=pass like everyone else.
 * Anything else: null (the reply is refused, never posted).
 */
export function senderProof(
  headers: MailboxHeader[],
  from: string | null,
  sender: string | null | undefined,
  trusted: readonly string[] = inboundAuthservIds()
): SenderProof {
  if (!from) return null
  if (!sender || sender.trim().toLowerCase() !== from) return null
  const ar = trustedAuthenticationResults(headers, trusted)
  if (!ar) return null
  if (authMethodResult(ar.value, 'compauth') === 'fail') return null
  const domain = from.slice(from.lastIndexOf('@') + 1).toLowerCase()
  if (
    authMethodResult(ar.value, 'dmarc') === 'pass' &&
    authMethodProperty(ar.value, 'dmarc', 'header.from') === domain
  )
    return 'dmarc'
  return null
}

/** For the Inbound view: a subject cut to 255 characters with its reply prefixes kept. */
export function storedSubject(subject: string): string {
  return subject.replace(/\s+/g, ' ').trim().slice(0, 255)
}

export { bareSubject }
