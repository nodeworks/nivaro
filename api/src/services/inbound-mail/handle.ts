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
 *   human reply to a CORE send → posted AS the sender (proved by our own mail system's stamp,
 *                                and on the send's recipient list): a record send → a comment on
 *                                that record (createCommentAs, every check as them); a chat send
 *                                → a message in that room (postChatMessage, canSeeRoom); a
 *                                partner account → its organisation's thread / room, behind the
 *                                partner wall
 *   human reply to an EXTENSION send (`<nvr.ext.…>`) → left to the extension that sent it
 *                                (efp-ops bid reply filing); recorded as `extension`
 *
 * dry_run records what it WOULD do (`would_*`) and changes nothing.
 */
import type { MailboxMessage } from '@nivaro/extension-kit'
import type { FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import type { User } from '../../types.js'
import {
  addressFaultOf,
  type Classified,
  classifyInbound,
  type DsnRecipient,
  parseDsn,
  senderProof,
  storedSubject
} from './classify.js'
import { countableFailures, judgeDeliveryReport, readDeliveryReport } from './dsn.js'
import { messageIdKind, senderDomain } from './message-id.js'
import { previewOf, stripQuoted } from './quote.js'
import { type InboundMailState, inboundMailState } from './settings.js'
import {
  claimInbound,
  findSend,
  finishInbound,
  type InboundAction,
  inboundTablesReady,
  type MatchedSend,
  noteAddressBounce,
  releaseInbound,
  sendRecipients,
  setDeliveryStatus
} from './store.js'

/** The marker on a chat message written by replying to an email (`chat_messages.via_app`). */
export const EMAIL_VIA_APP = 'nivaro:email'
/** The marker on a comment written by replying to an email (`nivaro_comments.meta`). */
export const EMAIL_COMMENT_META = { via: 'email' } as const

export type PostOutcome =
  | { ok: true; action: 'comment' | 'chat' | 'partner'; target: string; ref: string | null }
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
  /** Write the reply (live mode only). */
  post: (
    app: FastifyInstance,
    who: { user: User; isAdmin: boolean },
    send: MatchedSend,
    text: string
  ) => Promise<PostOutcome>
  /** An address just became suppressed: write the send path's suppression row + tell admins. */
  suppress: (address: string, reason: string) => Promise<void>
}

export interface HandleResult {
  kind: Classified['kind'] | null
  action: InboundAction | null
  /** Why nothing happened at all (off, another mailbox, not ours…). */
  skipped?: string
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

/** What target a send points at: a chat room, a record, or nothing a reply can land on. */
export function replyTargetOf(
  send: MatchedSend
): { kind: 'chat'; room: string } | { kind: 'record'; collection: string; item: string } | null {
  if (send.collection === '__chat__' && send.item) return { kind: 'chat', room: send.item }
  if (send.collection && send.item && !send.collection.startsWith('__'))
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
  kind: 'dsn_failed' | 'dsn_delayed'
): Promise<InboundAction> {
  const at = deps.now()
  const live = state.mode === 'live'
  const sendTo = sendRecipients(send.to)
  // A raw message that could not be read now (Graph) throws: the reader tries again. Too large
  // to read (null) = unverified.
  const report = readDeliveryReport(await message.mime())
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
  if (!verdict.verified) {
    const action: InboundAction = live ? 'report_unverified' : 'would_report_unverified'
    if (live)
      await setDeliveryStatus(
        deps.k,
        send,
        'unverified',
        `Unverified ${kind === 'dsn_failed' ? 'non-delivery' : 'delay'} report, not counted: ${verdict.why}`,
        at
      )
    await finishInbound(deps.k, claim, {
      action,
      refusal: verdict.why,
      result_ref: mta
    })
    return action
  }
  if (kind === 'dsn_delayed') {
    const target = sendTo.join(', ')
    if (live) await setDeliveryStatus(deps.k, send, 'delayed', `Delivery delayed: ${target}`, at)
    const action = live ? 'delay' : wouldOf('delay')
    await finishInbound(deps.k, claim, { action, target, result_ref: mta })
    return action
  }
  // Only the send's own recipients, from the report's own delivery-status part; the human text
  // is read only for a reason line when the part gives none.
  const fromText = new Map(
    parseDsn(message.bodyText, sendTo, message.mailbox).map((r) => [r.address, r] as const)
  )
  const failed: DsnRecipient[] = (report ? countableFailures(report, sendTo) : []).map((r) => {
    const text = fromText.get(r.address)
    const reason = r.diagnostic ?? text?.reason ?? null
    const status = r.status ?? text?.status ?? null
    return {
      address: r.address,
      status,
      reason,
      addressFault: addressFaultOf(status, reason ?? '')
    }
  })
  const detail = failed
    .map((f) => `${f.address}${f.status ? ` ${f.status}` : ''}${f.reason ? ` ${f.reason}` : ''}`)
    .join('; ')
  const action = live ? 'bounce' : wouldOf('bounce')
  if (live) {
    await setDeliveryStatus(deps.k, send, 'bounced', detail || 'Not delivered', at)
    for (const f of failed) {
      const r = await noteAddressBounce(
        deps.k,
        f.address,
        f.addressFault,
        f.reason ?? f.status,
        send.id,
        at,
        state.suppress_after
      )
      if (r.becameSuppressed)
        await deps
          .suppress(f.address, `address bounced${f.reason ? `: ${f.reason}` : ''}`)
          .catch(() => undefined)
    }
  }
  await finishInbound(deps.k, claim, {
    action,
    target: failed.map((f) => `${f.address}${f.addressFault ? ' (hard)' : ' (soft)'}`).join(', '),
    result_ref: mta
  })
  return action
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
  const from = cleanAddress(message.from?.address)
  const text = stripQuoted(message.bodyText)
  const refuse = async (refusal: string): Promise<InboundAction> => {
    const action: InboundAction = live ? 'refused' : 'would_refuse'
    await finishInbound(deps.k, claim, { action, refusal, preview: previewOf(text) })
    return action
  }
  if (messageIdKind(send.message_id) === 'ext') {
    // An extension's send: its own listener files the reply (efp-ops bid replies).
    await finishInbound(deps.k, claim, { action: 'extension', target: send.template })
    return 'extension'
  }
  if (!state.post_replies) {
    await finishInbound(deps.k, claim, { action: 'skipped', refusal: 'Posting replies is off' })
    return 'skipped'
  }
  const target = replyTargetOf(send)
  if (!target) return refuse('The email it answers is not about a record or a chat')
  if (!from) return refuse('The reply has no sender address')
  if (!senderProof(headers, from))
    return refuse('The sender could not be proven (no stamp from our own mail system)')
  if (!sendRecipients(send.to).includes(from))
    return refuse('The sender was not a recipient of the email they answered')
  if (!text) return refuse('Nothing was left after removing the quoted email')
  const who = await deps.personByEmail(from)
  if ('refusal' in who) return refuse(who.refusal)
  const body = message.hasAttachments
    ? `${text}\n\n(The email had attachments; they were not added.)`
    : text
  const where =
    target.kind === 'chat' ? `chat:${target.room}` : `${target.collection}:${target.item}`
  if (!live) {
    await finishInbound(deps.k, claim, {
      action: wouldOf(target.kind === 'chat' ? 'chat' : 'comment'),
      target: where
    })
    return wouldOf(target.kind === 'chat' ? 'chat' : 'comment')
  }
  if (!deps.app) return refuse('The app is not ready')
  const posted = await deps.post(deps.app, who, send, body)
  if (!posted.ok) return refuse(posted.refusal)
  await finishInbound(deps.k, claim, {
    action: posted.action,
    target: posted.target,
    result_ref: posted.ref
  })
  return posted.action
}

/**
 * Handle one message. Never throws for a deliberate outcome (refusals are recorded); throws only
 * when something failed that a later try may get past (Graph headers, the database), after
 * letting go of its claim, so the reader retries it.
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
  // Recorded already (a reply-all copy, a retry): nothing more.
  const seen = (await deps
    .k('nivaro_mail_inbound')
    .where({ graph_id: message.id.slice(0, 255) })
    .first('id')) as { id: number } | undefined
  if (seen) return { kind: null, action: null, skipped: 'seen' }

  const headers = (await message.headers?.()) ?? []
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
  const claim = await claimInbound(deps.k, {
    graph_id: message.id,
    internet_message_id: message.internetMessageId,
    received_at: Number.isNaN(received.getTime()) ? null : received,
    from_address: from,
    subject: storedSubject(message.subject),
    kind: classified.kind,
    mail_log_id: send?.id ?? null,
    target: null,
    result_ref: null,
    refusal: null,
    preview: null
  })
  if (claim == null) return { kind: classified.kind, action: null, skipped: 'seen' }
  try {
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
        action = state.mode === 'live' ? 'auto_reply' : wouldOf('auto_reply')
        if (state.mode === 'live')
          await setDeliveryStatus(
            deps.k,
            send,
            'auto_reply',
            `Automatic reply from ${from ?? 'unknown'}`,
            deps.now()
          )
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
  } catch (err) {
    await releaseInbound(deps.k, claim).catch(() => undefined)
    throw err
  }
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

async function realPost(
  app: FastifyInstance,
  who: { user: User; isAdmin: boolean },
  send: MatchedSend,
  text: string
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
          viaRef: `email reply to mail-log ${send.id}`,
          ...(wall.kind === 'partner' ? { partner: { orgId: wall.caller.orgId } } : {})
        },
        { room: target.room, message: text, clientId: null, noPreview: true }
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
      const posted = await postPartnerThreadComment({
        collection: t.view.collection,
        item: t.key,
        orgId: wall.caller.orgId,
        userId: wall.caller.userId,
        text: cleanCommentText(text)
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
  const { createCommentAs } = await import('../../routes/comments.js')
  const r = await createCommentAs(
    app,
    { user: who.user, isAdmin: who.isAdmin },
    { collection: target.collection, item: target.item, text },
    { meta: { ...EMAIL_COMMENT_META } }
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
    post: realPost,
    suppress: realSuppress
  }
}
