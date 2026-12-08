/**
 * Inbound mail — what happens to one mailbox message (migration 608, design
 * docs/superpowers/specs/2026-12-08-inbound-mail-design.md, "Build changes" at its end).
 *
 * A listener on the connected-mailbox reader (services/mailboxes): no second reader, no cron of
 * its own. Never writes to the mailbox and never sends mail in answer. Acts ONLY on messages that
 * name a send in THIS environment's mail log (dev, staging and production may read one mailbox).
 *
 *   delivery report (failed)   → PROVEN real (dsn.ts: multipart/report whose returned headers
 *                                carry the send's exact Message-ID, from our own Exchange or a
 *                                recipient domain's postmaster with a trusted pass): the send is
 *                                marked bounced; each failed address THAT WAS A RECIPIENT OF THE
 *                                SEND is counted (hard = the address is at fault); N hard bounces
 *                                in 7 days = suppressed (nivaro_mail_suppressions). Not proven:
 *                                an unverified report — shown on the send, never counted.
 *   delivery report (delayed)  → proven: the send is marked delayed (else unverified, as above)
 *   automatic reply            → the send is marked auto_reply; never posted anywhere
 *   human reply to a CORE send → posted AS the sender (proved: a trusted DMARC pass for the From
 *                                domain and Graph sender = From; on the send's recipient list —
 *                                the intended one in test mode): a record send → a comment on
 *                                that record (createCommentAs, every check as them); a chat send
 *                                → a message in that room (postChatMessage, canSeeRoom); a
 *                                partner account → its organisation's thread / room, behind the
 *                                partner wall
 *   human reply to an EXTENSION send (`<nvr.ext.…>`) → left to the extension that sent it
 *                                (efp-ops bid reply filing); recorded as `extension`
 *
 * dry_run records what it WOULD do (`would_*`, after the same read-only checks live mode makes)
 * and changes nothing. Writes are idempotent (emailKey) and wait out the maintenance freeze.
 */
import { createHash } from 'node:crypto'
import type { MailboxMessage } from '@nivaro/extension-kit'
import type { FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { hasColumn } from '../../lib/column-probe.js'
import type { User } from '../../types.js'
import {
  addressFaultOf,
  type Classified,
  classifyInbound,
  type DsnRecipient,
  parseDsn,
  senderProof,
  storedSubject,
  worthReadingHeaders
} from './classify.js'
import {
  countableFailures,
  judgeDeliveryReport,
  readDeliveryReport,
  reportKind,
  statusPhrase
} from './dsn.js'
import { messageIdKind, senderDomain } from './message-id.js'
import { previewOf, quietMailedMentions, stripQuoted } from './quote.js'
import { type InboundMailState, inboundMailState } from './settings.js'
import {
  claimInbound,
  findSend,
  finishInbound,
  type InboundAction,
  inboundTablesReady,
  type MatchedSend,
  noteAddressBounce,
  replyAllowedFrom,
  sendRecipients,
  setDeliveryStatus
} from './store.js'

/** The marker on a chat message written by replying to an email (`chat_messages.via_app`). */
export const EMAIL_VIA_APP = 'nivaro:email'
/** The marker on a comment written by replying to an email (`nivaro_comments.meta`). */
export const EMAIL_COMMENT_META = { via: 'email' } as const

/**
 * The one key a reply's write carries (review 2026-12-08, I1): `email:` + 40 hex of the SHA-256 of
 * the internet Message-ID (else the Graph id), lower-cased. A comment stores it in its meta
 * (`email_key`), a chat message as its clientId — a retry after a partial success finds the
 * write it already made and never posts twice.
 */
export function emailKey(message: Pick<MailboxMessage, 'internetMessageId' | 'id'>): string {
  const basis = String(message.internetMessageId || message.id || '')
    .trim()
    .toLowerCase()
  return `email:${createHash('sha256').update(basis).digest('hex').slice(0, 40)}`
}

export type PostOutcome =
  | { ok: true; action: 'comment' | 'chat' | 'partner'; target: string; ref: string | null }
  | { ok: false; refusal: string }

export type CheckOutcome =
  | { ok: true; action: 'comment' | 'chat' | 'partner' }
  | { ok: false; refusal: string }

export interface HandleDeps {
  k: Knex
  app: FastifyInstance | null
  now: () => Date
  state: () => Promise<InboundMailState>
  /** The address mail is sent FROM (lower-case); the default mailbox to act on. */
  senderAddress: () => Promise<string | null>
  /** The person behind a From address: one active, non-machine account with that email. */
  personByEmail: (
    address: string
  ) => Promise<{ user: User; isAdmin: boolean } | { refusal: string }>
  /** The read-only checks a post would make (partner wall, record / room access, create
   *  permission) — dry run and coreTakesReply ask this, never writing anything. */
  check: (who: { user: User; isAdmin: boolean }, send: MatchedSend) => Promise<CheckOutcome>
  /** Write the reply (live mode only). `key` = emailKey(message): the write finds an earlier
   *  attempt's write by it and answers that instead of posting again. */
  post: (
    app: FastifyInstance,
    who: { user: User; isAdmin: boolean },
    send: MatchedSend,
    text: string,
    key: string
  ) => Promise<PostOutcome>
  /** The maintenance write freeze is on: a reply waits (the reader retries it). */
  frozen: () => Promise<boolean>
  /** An address just became suppressed: write the send path's suppression row + tell admins. */
  suppress: (address: string, reason: string) => Promise<void>
}

export interface HandleResult {
  kind: Classified['kind'] | null
  action: InboundAction | null
  /** Why nothing happened at all (off, another mailbox, not ours…): the listener answers
   *  'skipped' (not mine) to the reader. */
  skipped?: string
}

/** Thrown (and retried by the reader) while the maintenance write freeze is on. */
export class InboundFrozenError extends Error {
  constructor() {
    super('Maintenance is on: the reply waits until it ends')
    this.name = 'InboundFrozenError'
  }
}

function cleanAddress(a: string | null | undefined): string | null {
  const v = String(a ?? '')
    .trim()
    .toLowerCase()
  return v.includes('@') ? v.slice(0, 320) : null
}

function wouldOf(
  action: 'comment' | 'chat' | 'partner' | 'bounce' | 'delay' | 'auto_reply'
): InboundAction {
  return `would_${action}` as InboundAction
}

/** System tables never take an emailed reply (review M3 / security L4). */
const SYSTEM_COLLECTION = /^(?:nivaro_|directus_|__)/i

/** What target a send points at: a chat room, a record, or nothing a reply can land on. */
export function replyTargetOf(
  send: Pick<MatchedSend, 'collection' | 'item'>
): { kind: 'chat'; room: string } | { kind: 'record'; collection: string; item: string } | null {
  if (send.collection === '__chat__' && send.item) return { kind: 'chat', room: send.item }
  if (send.collection && send.item && !SYSTEM_COLLECTION.test(send.collection))
    return { kind: 'record', collection: send.collection, item: send.item }
  return null
}

async function handleReport(
  deps: HandleDeps,
  state: InboundMailState,
  claim: number,
  message: MailboxMessage,
  headers: Awaited<ReturnType<NonNullable<MailboxMessage['headers']>>>,
  send: MatchedSend,
  guessed: 'dsn_failed' | 'dsn_delayed'
): Promise<InboundAction> {
  const at = deps.now()
  const live = state.mode === 'live'
  const sendTo = sendRecipients(send.to)
  // A raw message that could not be read now (Graph) throws: the reader tries again. Too large
  // to read (null) = unverified.
  const report = readDeliveryReport(await message.mime())
  // The report's own delivery-status part decides failed / delayed (never the body text).
  const kind =
    reportKind(report) === 'delayed'
      ? 'dsn_delayed'
      : reportKind(report) === 'failed'
        ? 'dsn_failed'
        : guessed
  // Our own domains: the sending address's and the mailbox's (a report about them is believed
  // only through our Exchange's own path).
  const ownDomains = [await deps.senderAddress(), message.mailbox]
    .map((a) => (a ? senderDomain(a) : null))
    .filter((d): d is string => !!d && d !== 'nivaro.local')
  const verdict = judgeDeliveryReport({
    report,
    headers,
    from: cleanAddress(message.from?.address),
    sendMessageId: send.message_id,
    sendTo,
    ownDomains
  })
  const mta = verdict.reportingMta ? `mta:${verdict.reportingMta}`.slice(0, 100) : null
  const unverified = async (why: string): Promise<InboundAction> => {
    const action: InboundAction = live ? 'report_unverified' : 'would_report_unverified'
    if (live)
      await setDeliveryStatus(
        deps.k,
        send,
        'unverified',
        `Unverified ${kind === 'dsn_failed' ? 'non-delivery' : 'delay'} report, not counted: ${why}`,
        at
      )
    await finishInbound(deps.k, claim, { action, refusal: why, result_ref: mta })
    return action
  }
  if (!verdict.verified) return unverified(verdict.why)
  if (kind === 'dsn_delayed') {
    const target = sendTo.join(', ')
    if (live) await setDeliveryStatus(deps.k, send, 'delayed', `Delivery delayed: ${target}`, at)
    const action = live ? 'delay' : wouldOf('delay')
    await finishInbound(deps.k, claim, { action, target, result_ref: mta })
    return action
  }
  // Only the send's own recipients, from the report's own delivery-status part, each once; the
  // human text is read only to tell a hard failure from a soft one when the part gives no code.
  // What is KEPT and shown is a fixed phrase per status code, never the report's own words
  // (security review L5: whoever wrote the report wrote those).
  const fromText = new Map(
    parseDsn(message.bodyText, sendTo, message.mailbox).map((r) => [r.address, r] as const)
  )
  const scope = { countDomain: verdict.countDomain, ownDomains }
  const failed: DsnRecipient[] = (report ? countableFailures(report, sendTo, scope) : []).map(
    (r) => {
      const text = fromText.get(r.address)
      const status = r.status ?? text?.status ?? null
      return {
        address: r.address,
        status,
        reason: statusPhrase(status),
        addressFault: addressFaultOf(status, r.diagnostic ?? text?.reason ?? '')
      }
    }
  )
  // A verified report that counts nobody (a postmaster naming only other domains' or our own
  // recipients, or no failed recipient of this send) never marks the send bounced (round 2, S1).
  if (!failed.length)
    return unverified(
      verdict.countDomain
        ? `The report names no failed recipient at ${verdict.countDomain}, the reporting server's domain`
        : 'The report names none of the email’s recipients as failed'
    )
  const detail = failed.map((f) => `${f.address}: ${f.reason}`).join('; ')
  const action = live ? 'bounce' : wouldOf('bounce')
  if (live) {
    await setDeliveryStatus(deps.k, send, 'bounced', detail, at)
    for (const f of failed) {
      const r = await noteAddressBounce(
        deps.k,
        f.address,
        f.addressFault,
        f.reason,
        send,
        at,
        state.suppress_after
      )
      if (r.becameSuppressed)
        await deps.suppress(f.address, `address bounced: ${f.reason}`).catch(() => undefined)
    }
  }
  await finishInbound(deps.k, claim, {
    action,
    target: failed.map((f) => `${f.address}${f.addressFault ? ' (hard)' : ' (soft)'}`).join(', '),
    result_ref: mta
  })
  return action
}

/** Everything decided about a person's reply before anything is written. */
export type ReplyPlan =
  | { ok: false; skip?: string; refusal: string; proven: boolean }
  | {
      ok: true
      who: { user: User; isAdmin: boolean }
      action: 'comment' | 'chat' | 'partner'
      where: string
      body: string
    }

/**
 * Plan a reply to one of OUR core sends: every check live mode makes, read-only (review M5/M6:
 * dry run and coreTakesReply ask exactly this, so neither ever says yes to a reply core would
 * then refuse). The order matters only for which refusal is recorded.
 */
export async function planReply(
  deps: Pick<HandleDeps, 'personByEmail' | 'check'>,
  state: Pick<InboundMailState, 'post_replies'>,
  message: MailboxMessage,
  headers: Awaited<ReturnType<NonNullable<MailboxMessage['headers']>>>,
  send: MatchedSend
): Promise<ReplyPlan> {
  if (!state.post_replies)
    return {
      ok: false,
      skip: 'Posting replies is off',
      refusal: 'Posting replies is off',
      proven: false
    }
  const from = cleanAddress(message.from?.address)
  const target = replyTargetOf(send)
  if (!target)
    return {
      ok: false,
      refusal: 'The email it answers is not about a record or a chat',
      proven: false
    }
  if (!from) return { ok: false, refusal: 'The reply has no sender address', proven: false }
  if (!senderProof(headers, from, cleanAddress(message.sender?.address)))
    return {
      ok: false,
      refusal: 'The sender could not be proven (no DMARC pass for their own domain)',
      proven: false
    }
  if (!replyAllowedFrom(send).includes(from))
    return {
      ok: false,
      refusal: 'The sender was not a recipient of the email they answered',
      proven: true
    }
  const text = stripQuoted(message.bodyText)
  if (!text)
    return { ok: false, refusal: 'Nothing was left after removing the quoted email', proven: true }
  const who = await deps.personByEmail(from)
  if ('refusal' in who) return { ok: false, refusal: who.refusal, proven: true }
  const checked = await deps.check(who, send)
  if (!checked.ok) return { ok: false, refusal: checked.refusal, proven: true }
  const quiet = quietMailedMentions(text)
  const body = message.hasAttachments
    ? `${quiet}\n\n(The email had attachments; they were not added.)`
    : quiet
  return {
    ok: true,
    who,
    action: checked.action,
    where: target.kind === 'chat' ? `chat:${target.room}` : `${target.collection}:${target.item}`,
    body
  }
}

async function handleReply(
  deps: HandleDeps,
  state: InboundMailState,
  claim: number,
  message: MailboxMessage,
  headers: Awaited<ReturnType<NonNullable<MailboxMessage['headers']>>>,
  send: MatchedSend
): Promise<InboundAction> {
  const live = state.mode === 'live'
  if (messageIdKind(send.message_id) === 'ext') {
    // An extension's send: its own listener files the reply (efp-ops bid replies).
    await finishInbound(deps.k, claim, { action: 'extension', target: send.template })
    return 'extension'
  }
  const plan = await planReply(deps, state, message, headers, send)
  if (!plan.ok) {
    if (plan.skip) {
      await finishInbound(deps.k, claim, { action: 'skipped', refusal: plan.refusal })
      return 'skipped'
    }
    // A preview (what they wrote, ≤ 500 characters, read through a logged route) is kept only for
    // a PROVEN sender's reply to a RECORD email — never a chat email, never unproven mail
    // (security review M3).
    const preview =
      plan.proven && replyTargetOf(send)?.kind === 'record'
        ? previewOf(stripQuoted(message.bodyText)) || null
        : null
    const action: InboundAction = live ? 'refused' : 'would_refuse'
    await finishInbound(deps.k, claim, { action, refusal: plan.refusal, preview })
    return action
  }
  if (!live) {
    await finishInbound(deps.k, claim, { action: wouldOf(plan.action), target: plan.where })
    return wouldOf(plan.action)
  }
  if (!deps.app) throw new Error('The app is not ready')
  // The maintenance write freeze covers a person's emailed reply too: it waits (thrown → the
  // reader retries the message after the freeze), it is never refused for it.
  if (await deps.frozen()) throw new InboundFrozenError()
  const posted = await deps.post(deps.app, plan.who, send, plan.body, emailKey(message))
  if (!posted.ok) {
    const action: InboundAction = 'refused'
    const preview =
      replyTargetOf(send)?.kind === 'record'
        ? previewOf(stripQuoted(message.bodyText)) || null
        : null
    await finishInbound(deps.k, claim, { action, refusal: posted.refusal, preview })
    return action
  }
  await finishInbound(deps.k, claim, {
    action: posted.action,
    target: posted.target,
    result_ref: posted.ref
  })
  return posted.action
}

/** The headers of a message worth reading (security review L6: a flood of unrelated mail costs
 *  no Graph call each — see classify.ts worthReadingHeaders for what counts). */
export async function headersFor(
  message: MailboxMessage
): Promise<Awaited<ReturnType<NonNullable<MailboxMessage['headers']>>>> {
  const worth = worthReadingHeaders({
    mailbox: message.mailbox.toLowerCase(),
    from: cleanAddress(message.from?.address),
    subject: message.subject,
    bodyText: message.bodyText
  })
  return worth ? ((await message.headers?.()) ?? []) : []
}

/**
 * Handle one message. Never throws for a deliberate outcome (refusals are recorded); throws only
 * when something failed that a later try may get past (Graph headers, the database, the
 * maintenance freeze). Its claim row then stays 'working' and the reader's retry RESUMES it (the
 * write itself is idempotent by emailKey), so a reply already posted never leaves the log.
 */
export async function handleInboundMessage(
  message: MailboxMessage,
  deps: HandleDeps
): Promise<HandleResult> {
  const state = await deps.state()
  if (!state.active) return { kind: null, action: null, skipped: 'off' }
  const target = state.mailbox ?? (await deps.senderAddress())
  if (!target || message.mailbox.toLowerCase() !== target)
    return { kind: null, action: null, skipped: 'another mailbox' }
  if (!(await inboundTablesReady(deps.k)))
    return { kind: null, action: null, skipped: 'tables missing' }
  // Recorded already (a reply-all copy, a finished earlier try): nothing more. A row still
  // 'working' is an earlier try that threw part-way: resumed below.
  const seen = (await deps
    .k('nivaro_mail_inbound')
    .where({ graph_id: message.id.slice(0, 255) })
    .first('id', 'action')) as { id: number; action: string } | undefined
  if (seen && seen.action !== 'working') return { kind: null, action: null, skipped: 'seen' }

  const headers = await headersFor(message)
  const from = cleanAddress(message.from?.address)
  const classified = classifyInbound({
    mailbox: message.mailbox.toLowerCase(),
    from,
    subject: message.subject,
    headers,
    bodyText: message.bodyText
  })
  const send = classified.ids.length ? await findSend(deps.k, classified.ids) : null
  // Not one of this environment's sends: recorded only where the setting says so; never acted on.
  if (!send && !state.claim_unmatched)
    return { kind: classified.kind, action: null, skipped: 'not ours' }

  const received = new Date(message.receivedAt)
  const claimed = await claimInbound(deps.k, {
    graph_id: message.id,
    internet_message_id: message.internetMessageId,
    received_at: Number.isNaN(received.getTime()) ? null : received,
    from_address: from,
    subject: storedSubject(message.subject),
    kind: classified.kind,
    mail_log_id: send?.mail_log_id ?? null,
    target: null,
    result_ref: null,
    refusal: null,
    preview: null
  })
  if (claimed == null) return { kind: classified.kind, action: null, skipped: 'seen' }
  const claim = claimed.id
  if (!send) {
    await finishInbound(deps.k, claim, { action: 'none' })
    return { kind: classified.kind, action: 'none' }
  }
  let action: InboundAction
  switch (classified.kind) {
    case 'dsn_failed':
    case 'dsn_delayed':
      action = await handleReport(deps, state, claim, message, headers, send, classified.kind)
      break
    case 'auto_reply': {
      const live = state.mode === 'live'
      // An automatic reply says the email ARRIVED (it also turns a delay into "arrived"), so it
      // counts only from a proven sender who was one of the email's recipients (round 2, S5).
      // Anything else is shown as unverified and never reads as arrived.
      const proven =
        !!from &&
        senderProof(headers, from, cleanAddress(message.sender?.address)) &&
        replyAllowedFrom(send).includes(from)
      if (!proven) {
        const why =
          'The automatic reply’s sender could not be proven, so it does not show the email arrived'
        action = live ? 'report_unverified' : 'would_report_unverified'
        if (live)
          await setDeliveryStatus(
            deps.k,
            send,
            'unverified',
            `Unverified automatic reply: ${why}`,
            deps.now()
          )
        await finishInbound(deps.k, claim, { action, target: from, refusal: why })
        break
      }
      action = live ? 'auto_reply' : wouldOf('auto_reply')
      if (live) await setDeliveryStatus(deps.k, send, 'auto_reply', 'Automatic reply', deps.now())
      await finishInbound(deps.k, claim, { action, target: from })
      break
    }
    case 'reply':
      action = await handleReply(deps, state, claim, message, headers, send)
      break
    default:
      action = 'none'
      await finishInbound(deps.k, claim, { action })
  }
  return { kind: classified.kind, action }
}

/** A comment this reply already wrote (by its emailKey in the comment's meta), or null. */
export async function commentByEmailKey(
  k: Knex,
  collection: string,
  item: string,
  key: string
): Promise<string | null> {
  if (!/^email:[0-9a-f]{40}$/.test(key)) return null
  if (!(await hasColumn('nivaro_comments', 'meta'))) return null
  const row = (await k('nivaro_comments')
    .where({ collection, item: String(item) })
    .where('meta', 'like', `%"email_key":"${key}"%`)
    .first('id')) as { id?: unknown } | undefined
  return row?.id == null ? null : String(row.id).toLowerCase()
}

// ── the real dependencies ────────────────────────────────────────────────────

async function realSenderAddress(): Promise<string | null> {
  const { getSmtpConfig } = await import('../mail.js')
  const smtp = await getSmtpConfig()
  const raw = String(smtp.from ?? '')
  const m = /<([^<>]+)>\s*$/.exec(raw)
  const a = (m ? m[1] : raw).trim().toLowerCase()
  return a.includes('@') && senderDomain(a) !== 'nivaro.local' ? a : null
}

async function realPersonByEmail(
  address: string
): Promise<{ user: User; isAdmin: boolean } | { refusal: string }> {
  const rows = (await db('nivaro_users')
    .whereRaw('LOWER(email) = ?', [address.toLowerCase()])
    .where('status', 'active')
    .whereNull('account_kind')
    .select('id')
    .limit(3)) as Array<{ id: string }>
  if (rows.length === 0) return { refusal: 'No active person has this email address' }
  if (rows.length > 1) return { refusal: 'More than one person has this email address' }
  const { getUser } = await import('../users.js')
  const { isActiveAdmin } = await import('../../middleware/authenticate.js')
  const user = await getUser(String(rows[0].id))
  if (!user || (user as { is_redacted?: unknown }).is_redacted)
    return { refusal: 'No active person has this email address' }
  return { user, isAdmin: await isActiveAdmin(String(user.id)) }
}

/** HTTP-ish answer of the comments service → one refusal line for the Inbound view. */
function commentRefusal(status: number, body: unknown): string {
  if (status === 403) return 'They may not comment on this kind of record'
  if (status === 404) return 'They cannot open this record'
  const msg = (body as { error?: unknown } | null)?.error
  return typeof msg === 'string' && msg ? msg.slice(0, 300) : `The comment was refused (${status})`
}

/** The read-only checks of a post (dry run, coreTakesReply): the same gates the writes below
 *  pass through, nothing written. */
async function realCheck(
  who: { user: User; isAdmin: boolean },
  send: MatchedSend
): Promise<CheckOutcome> {
  const target = replyTargetOf(send)
  if (!target) return { ok: false, refusal: 'The email it answers is not about a record or a chat' }
  const { partnerWallOf } = await import('../partner/wall.js')
  const wall = await partnerWallOf(who.user)
  if (wall.kind === 'deny') return { ok: false, refusal: 'Their partner account may not write now' }
  if (target.kind === 'chat') {
    if (wall.kind === 'partner') {
      const { outsideSendRefusal } = await import('../chat-outside-rules.js')
      const refused = await outsideSendRefusal(target.room, String(who.user.id)).catch(() => null)
      if (refused) return { ok: false, refusal: refused.message.slice(0, 300) }
      return { ok: true, action: 'partner' }
    }
    const { canSeeRoom } = await import('../chat.js')
    if (!(await canSeeRoom(who.user, target.room)))
      return { ok: false, refusal: 'They cannot see this chat' }
    return { ok: true, action: 'chat' }
  }
  if (wall.kind === 'partner') {
    const { partnerRecordTarget } = await import('../../routes/partner/target.js')
    const { PartnerRefusal } = await import('../partner/errors.js')
    try {
      const t = await partnerRecordTarget(wall.caller, target.collection, target.item)
      if (t.may === 'read')
        return { ok: false, refusal: 'Their organisation may only read this record' }
      return { ok: true, action: 'partner' }
    } catch (err) {
      if (err instanceof PartnerRefusal)
        return { ok: false, refusal: 'Their organisation cannot write on this record' }
      throw err
    }
  }
  const { commentGate } = await import('../../routes/comments.js')
  const status = await commentGate(
    { user: who.user, isAdmin: who.isAdmin },
    target.collection,
    target.item
  )
  if (status !== 200) return { ok: false, refusal: commentRefusal(status, null) }
  return { ok: true, action: 'comment' }
}

async function realFrozen(): Promise<boolean> {
  const { maintenanceState } = await import('../security.js')
  return (await maintenanceState()).on === true
}

async function realPost(
  app: FastifyInstance,
  who: { user: User; isAdmin: boolean },
  send: MatchedSend,
  text: string,
  key: string
): Promise<PostOutcome> {
  const target = replyTargetOf(send)
  if (!target) return { ok: false, refusal: 'The email it answers is not about a record or a chat' }
  // Partner accounts write only through the partner wall: their organisation's thread / room.
  const { partnerWallOf } = await import('../partner/wall.js')
  const wall = await partnerWallOf(who.user)
  if (wall.kind === 'deny') return { ok: false, refusal: 'Their partner account may not write now' }
  if (target.kind === 'chat') {
    const { postChatMessage, ChatSendError } = await import('../chat-send.js')
    try {
      const row = await postChatMessage(
        app,
        {
          user: who.user,
          isAdmin: who.isAdmin,
          viaApp: EMAIL_VIA_APP,
          viaRef: `email reply to mail-log ${send.mail_log_id ?? send.id}`,
          ...(wall.kind === 'partner' ? { partner: { orgId: wall.caller.orgId } } : {})
        },
        // The emailKey as clientId: a retry returns the message already stored (duplicate).
        { room: target.room, message: text, clientId: key, noPreview: true }
      )
      return {
        ok: true,
        action: wall.kind === 'partner' ? 'partner' : 'chat',
        target: `chat:${target.room}`,
        ref: String(row.id)
      }
    } catch (err) {
      if (err instanceof ChatSendError && err.statusCode < 500)
        return { ok: false, refusal: err.message.slice(0, 300) }
      throw err
    }
  }
  if (wall.kind === 'partner') {
    const { partnerRecordTarget } = await import('../../routes/partner/target.js')
    const { postPartnerThreadComment, cleanCommentText } = await import('../partner/thread.js')
    const { PartnerRefusal } = await import('../partner/errors.js')
    try {
      const t = await partnerRecordTarget(wall.caller, target.collection, target.item)
      if (t.may === 'read')
        return { ok: false, refusal: 'Their organisation may only read this record' }
      const already = await commentByEmailKey(db, t.view.collection, t.key, key)
      if (already)
        return {
          ok: true,
          action: 'partner',
          target: `${t.view.collection}:${t.key}`,
          ref: already
        }
      const posted = await postPartnerThreadComment({
        collection: t.view.collection,
        item: t.key,
        orgId: wall.caller.orgId,
        userId: wall.caller.userId,
        text: cleanCommentText(text),
        meta: { ...EMAIL_COMMENT_META, email_key: key }
      })
      const { announceRecordAspect } = await import('../record-events.js')
      announceRecordAspect(t.view.collection, t.key, '$comments')
      // The same after-steps as the partner comments route: the organisation's pages re-read the
      // thread, and extensions hear of the comment (ctx.comments.onCreated).
      void import('../partner/extension-api.js')
        .then((m) => m.partnerTouchOrgThread(app, wall.caller.orgId, t.view.collection, t.key))
        .catch(() => 0)
      const { commentCreated } = await import('../comment-listeners.js')
      void commentCreated({
        id: posted.id,
        collection: t.view.collection,
        item: t.key,
        field: null,
        text: cleanCommentText(text),
        author: wall.caller.userId,
        writtenBy: wall.caller.userId,
        source: 'comment',
        partnerOrgId: wall.caller.orgId,
        partnerOrgItem: wall.caller.orgItemId
      })
      return {
        ok: true,
        action: 'partner',
        target: `${t.view.collection}:${t.key}`,
        ref: posted.id
      }
    } catch (err) {
      if (err instanceof PartnerRefusal)
        return { ok: false, refusal: 'Their organisation cannot write on this record' }
      throw err
    }
  }
  const already = await commentByEmailKey(db, target.collection, target.item, key)
  if (already)
    return {
      ok: true,
      action: 'comment',
      target: `${target.collection}:${target.item}`,
      ref: already
    }
  const { createCommentAs } = await import('../../routes/comments.js')
  const r = await createCommentAs(
    app,
    { user: who.user, isAdmin: who.isAdmin },
    { collection: target.collection, item: target.item, text },
    { meta: { ...EMAIL_COMMENT_META, email_key: key } }
  )
  if (r.status !== 201) return { ok: false, refusal: commentRefusal(r.status, r.body) }
  const id = (r.body as { data?: { id?: unknown } } | null)?.data?.id
  return {
    ok: true,
    action: 'comment',
    target: `${target.collection}:${target.item}`,
    ref: id == null ? null : String(id)
  }
}

async function realSuppress(address: string, reason: string): Promise<void> {
  const { recordBounce, notifyFirstSuppression } = await import('../mail-suppressions.js')
  const res = await recordBounce(address, reason)
  if (res?.created) await notifyFirstSuppression(res.row).catch(() => undefined)
}

export function realHandleDeps(app: FastifyInstance | null): HandleDeps {
  return {
    k: db,
    app,
    now: () => new Date(),
    state: inboundMailState,
    senderAddress: realSenderAddress,
    personByEmail: realPersonByEmail,
    check: realCheck,
    post: realPost,
    frozen: realFrozen,
    suppress: realSuppress
  }
}
