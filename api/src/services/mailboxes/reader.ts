import { createHash } from 'node:crypto'
import type {
  MailboxAddress,
  MailboxAttachment,
  MailboxHeader,
  MailboxMessage
} from '@nivaro/extension-kit'
import type { Knex } from 'knex'
import { tokenForConnection } from './connect.js'
import {
  type AppRegistration,
  explainGraphFailure,
  type FetchLike,
  GRAPH_ORIGIN,
  GraphHttpError,
  graphGet,
  isGraphDown,
  isGraphLink,
  readCapped
} from './graph.js'
import {
  availableMailboxListenerKeys,
  type DeliveryOutcome,
  deliverMailboxMessage,
  type ListenerResult,
  mailboxListenerCount,
  trimmedError
} from './listeners.js'
import {
  CONNECTIONS,
  connectionMode,
  type MailboxConnectionRow,
  MESSAGES,
  mailboxTablesReady,
  truthy
} from './store.js'

/**
 * The scheduled read of every connected mailbox (cron `mailbox-read`, every 5 minutes).
 *
 * Per enabled connection: get a Graph token by the connection's auth mode — 'connected' = the
 * stored refresh token (the rotated one is sealed and stored at once), 'app' = the app
 * registration's own client-credentials token — then page the inbox's delta query from the stored link — or, the
 * first time, from `read_from` (messages received before the mailbox was connected are never
 * delivered). Each new message is claimed in nivaro_mailbox_messages first (Graph id AND
 * internetMessageId: a copy is not delivered twice), handed to every listener, then marked
 * delivered. The link is stored after every page, so a cut-short run resumes where it stopped.
 *
 * READ-ONLY: every Graph call is `graphGet` (GET, graph.microsoft.com only). Nothing is marked
 * read, moved or deleted. While no extension listens, the token is still refreshed (it stays
 * alive and a broken sign-in still shows) but the inbox is not read: nothing is used up.
 *
 * A failure is stored on the connection (last_error); administrators are told once per failure
 * streak (error_notified_at), and the streak ends with the next good read.
 */

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** All attachments of one message together; files past it are left out. */
export const MAX_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024
/** A message every listener failed on is tried this many times in all, then marked failed. */
export const MAX_DELIVERY_ATTEMPTS = 5
/** The longest Retry-After honoured (a longer one is cut to this). */
const MAX_RETRY_AFTER_MS = 60 * 60_000
/** One message whose read keeps answering 429/5xx/nothing is given up on after this long. */
export const DOWN_GIVE_UP_MS = 24 * 3_600_000
/** Waiting retries taken per connection per run. */
const RETRIES_PER_RUN = 20
export const MAX_MIME_BYTES = 35 * 1024 * 1024
export const MAX_BODY_CHARS = 1_000_000
/** Inbound mail: headers handed over per message, and each value's length. */
export const MAX_HEADERS = 500
export const MAX_HEADER_CHARS = 8_000
/** A claim older than this with no delivery (a process died mid-delivery) is taken over. */
export const STALE_CLAIM_MS = 15 * 60_000
/** Delivered rows are kept this long (the dedupe memory), then pruned. */
export const KEEP_MESSAGES_DAYS = 180

const SELECT = [
  'id',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'receivedDateTime',
  'internetMessageId',
  'conversationId',
  'hasAttachments',
  'body',
  'sender'
].join(',')

const PREFER = 'outlook.body-content-type="text", odata.maxpagesize=50'

export type ReaderDeps = {
  k: Knex
  fetch?: FetchLike
  registration: () => Promise<AppRegistration>
  seal: (plain: string) => string
  open: (sealed: string) => string
  notifyAdmins?: (note: { subject: string; message: string }) => Promise<void>
  /** `skip` = listener keys that already finished with this message (done / skipped). */
  deliver?: (message: MailboxMessage, skip: ReadonlySet<string>) => Promise<DeliveryOutcome>
  listenerCount?: () => number
  /** Listener keys a message could be handed to now (default: the registry's enabled ones). */
  availableListeners?: () => Promise<ReadonlySet<string>>
  now?: () => Date
  /** Whole-pass time budget; pages stop being fetched past it. */
  budgetMs?: number
  /** Delta pages per connection per pass. */
  maxPages?: number
  log?: (obj: unknown, msg: string) => void
}

export type ConnectionOutcome = {
  id: number
  mailbox: string
  ok: boolean
  pages: number
  delivered: number
  skipped: number
  listenerFailures: number
  /** Messages every listener failed on this run; tried again by the next runs. */
  retrying: number
  /** Messages that ran out of attempts this run (marked failed). */
  failedMessages: number
  waiting?: boolean
  error?: string
}

export type PassResult = { connections: ConnectionOutcome[]; skipped?: string }

function sha(v: string): string {
  return createHash('sha256').update(v).digest('hex')
}

function addr(v: unknown): MailboxAddress | null {
  const e = (v as { emailAddress?: { name?: unknown; address?: unknown } } | null)?.emailAddress
  if (!e || typeof e.address !== 'string' || !e.address) return null
  return { name: typeof e.name === 'string' && e.name ? e.name : null, address: e.address }
}

function addrs(v: unknown): MailboxAddress[] {
  return Array.isArray(v) ? v.map(addr).filter((a): a is MailboxAddress => a !== null) : []
}

function mailboxPath(mailbox: string): string {
  return `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(mailbox)}`
}

export function initialDeltaUrl(mailbox: string, since: Date): string {
  // OData options spelled out ($ kept, spaces as %20): a form-encoded `+` is not a space to Graph.
  const filter = `receivedDateTime ge ${since.toISOString().replace(/\.\d{3}Z$/, 'Z')}`
  return `${mailboxPath(mailbox)}/mailFolders/inbox/messages/delta?$select=${SELECT}&$filter=${encodeURIComponent(filter)}`
}

function asDate(v: unknown): Date | null {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d
}

/** The Graph answers that mean "the delta link is no good any more: start over". */
function isResync(err: unknown): boolean {
  if (!(err instanceof GraphHttpError)) return false
  if (err.status === 410) return true
  return /syncstate|resync/i.test(err.graphCode ?? '')
}

/** A message's attachments + MIME, fetched through Graph only when the listener asks. */
function lazyParts(
  mailbox: string,
  id: string,
  token: string,
  fetchImpl: FetchLike
): Pick<MailboxMessage, 'attachments' | 'mime' | 'headers'> {
  const base = `${mailboxPath(mailbox)}/messages/${encodeURIComponent(id)}`
  let files: Promise<MailboxAttachment[]> | null = null
  let mime: Promise<Buffer | null> | null = null
  let headers: Promise<MailboxHeader[]> | null = null
  return {
    // Inbound mail (migration 608): In-Reply-To / References / Auto-Submitted are not in the
    // delta $select (Graph refuses internetMessageHeaders there), so they are one GET away.
    headers: () => {
      headers ??= (async () => {
        const res = await graphGet(`${base}?$select=internetMessageHeaders`, token, fetchImpl)
        const json = (await res.json()) as { internetMessageHeaders?: unknown }
        const list = Array.isArray(json.internetMessageHeaders) ? json.internetMessageHeaders : []
        const out: MailboxHeader[] = []
        for (const h of list.slice(0, MAX_HEADERS)) {
          const name = (h as { name?: unknown })?.name
          const value = (h as { value?: unknown })?.value
          if (typeof name !== 'string' || !name) continue
          out.push({
            name: name.slice(0, 200),
            value: typeof value === 'string' ? value.slice(0, MAX_HEADER_CHARS) : ''
          })
        }
        return out
      })()
      return headers
    },
    attachments: () => {
      files ??= (async () => {
        const out: MailboxAttachment[] = []
        let total = 0
        let url: string | null = `${base}/attachments?$select=id,name,contentType,size,isInline`
        let guard = 0
        while (url && guard++ < 20) {
          const res = await graphGet(url, token, fetchImpl)
          const json = (await res.json()) as {
            value?: Array<Record<string, unknown>>
            '@odata.nextLink'?: string
          }
          for (const a of json.value ?? []) {
            if (a['@odata.type'] !== '#microsoft.graph.fileAttachment') continue
            if (a.isInline === true) continue
            const size = Number(a.size ?? 0)
            if (size > MAX_ATTACHMENT_BYTES) continue
            if (total + size > MAX_ATTACHMENTS_TOTAL_BYTES) continue
            const body = await graphGet(
              `${base}/attachments/${encodeURIComponent(String(a.id))}/$value`,
              token,
              fetchImpl,
              { timeoutMs: 120_000 }
            )
            const content = await readCapped(body, MAX_ATTACHMENT_BYTES)
            // Counted at the larger of what Graph declared and what arrived.
            const counted = Math.max(size, content?.length ?? 0)
            if (!content || total + counted > MAX_ATTACHMENTS_TOTAL_BYTES) continue
            total += counted
            out.push({
              name: String(a.name ?? 'attachment'),
              contentType: String(a.contentType ?? 'application/octet-stream'),
              size: content.length,
              content
            })
          }
          const next = json['@odata.nextLink']
          url = next && isGraphLink(next) ? next : null
        }
        return out
      })()
      return files
    },
    mime: () => {
      mime ??= (async () => {
        const res = await graphGet(`${base}/$value`, token, fetchImpl, { timeoutMs: 120_000 })
        return readCapped(res, MAX_MIME_BYTES)
      })()
      return mime
    }
  }
}

export function toMailboxMessage(
  mailbox: string,
  item: Record<string, unknown>,
  token: string,
  fetchImpl: FetchLike
): MailboxMessage {
  const id = String(item.id)
  const body = (item.body as { content?: unknown } | undefined)?.content
  const received = asDate(item.receivedDateTime)
  return Object.freeze({
    id,
    internetMessageId: typeof item.internetMessageId === 'string' ? item.internetMessageId : null,
    conversationId: typeof item.conversationId === 'string' ? item.conversationId : null,
    mailbox,
    subject: typeof item.subject === 'string' ? item.subject : '',
    from: addr(item.from),
    sender: addr(item.sender),
    to: addrs(item.toRecipients),
    cc: addrs(item.ccRecipients),
    receivedAt: (received ?? new Date(0)).toISOString(),
    bodyText: typeof body === 'string' ? body.slice(0, MAX_BODY_CHARS) : '',
    hasAttachments: item.hasAttachments === true,
    ...lazyParts(mailbox, id, token, fetchImpl)
  })
}

/**
 * Claim one message for delivery. Taking a claim COUNTS an attempt (so a process that dies
 * mid-hand-over cannot be retried forever). Returns the claim (row id + attempts counted so far,
 * this one included), or null when it was already handed over (same Graph id or same
 * internetMessageId), is waiting for the retry step, ran out of attempts, or is being handed over
 * right now.
 */
export async function claimMessage(
  k: Knex,
  connectionId: number,
  item: { id: string; internetMessageId: string | null; received: Date | null },
  now: Date
): Promise<{ id: number; attempts: number; state: ListenerState } | null> {
  const key = sha(item.id)
  const imidKey = item.internetMessageId ? sha(item.internetMessageId.trim().toLowerCase()) : null
  const existing = (await k(MESSAGES)
    .where({ connection_id: connectionId })
    .where((q) => {
      q.where('message_key', key)
      if (imidKey) q.orWhere('imid_key', imidKey)
    })
    .orderBy('id', 'asc')
    .first(
      'id',
      'claimed_at',
      'delivered_at',
      'attempts',
      'failed_at',
      'retry_id',
      'listener_state'
    )) as
    | {
        id: number
        claimed_at: unknown
        delivered_at: unknown
        attempts: unknown
        failed_at: unknown
        retry_id: unknown
        listener_state: unknown
      }
    | undefined
  if (existing) {
    if (existing.delivered_at || existing.failed_at) return null
    // Waiting for a retry: the retry step owns it (by Graph id), the delta query never does.
    if (existing.retry_id) return null
    const claimed = asDate(existing.claimed_at)
    const cutoff = new Date(now.getTime() - STALE_CLAIM_MS)
    if (claimed && claimed > cutoff) return null
    // A claim nobody finished (the process died mid-delivery): take it over, counting it.
    const attempts = Number(existing.attempts ?? 0)
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      await k(MESSAGES)
        .where({ id: existing.id })
        .whereNull('delivered_at')
        .update({ claimed_at: null, failed_at: now })
      return null
    }
    const n = await k(MESSAGES)
      .where({ id: existing.id, attempts })
      .whereNull('delivered_at')
      .whereNull('failed_at')
      .where((q) => {
        q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
      })
      .update({ claimed_at: now, attempts: attempts + 1 })
    return Number(n) > 0
      ? {
          id: Number(existing.id),
          attempts: attempts + 1,
          state: parseListenerState(existing.listener_state)
        }
      : null
  }
  try {
    await k(MESSAGES).insert({
      connection_id: connectionId,
      message_key: key,
      imid_key: imidKey,
      received_at: item.received,
      claimed_at: now,
      delivered_at: null,
      attempts: 1
    })
  } catch {
    return null // another reader claimed it a moment ago (unique key)
  }
  const row = (await k(MESSAGES)
    .where({ connection_id: connectionId, message_key: key })
    .first('id')) as { id: number } | undefined
  return row ? { id: Number(row.id), attempts: 1, state: {} } : null
}

/** Per listener key, what it answered for this message on earlier attempts
 *  (nivaro_mailbox_messages.listener_state, JSON). */
export type ListenerState = Record<string, ListenerResult>

export function parseListenerState(v: unknown): ListenerState {
  if (v == null || v === '') return {}
  try {
    const raw = typeof v === 'string' ? JSON.parse(v) : v
    const out: ListenerState = {}
    if (raw && typeof raw === 'object')
      for (const [k, r] of Object.entries(raw as Record<string, unknown>))
        if (r === 'done' || r === 'skipped' || r === 'failed') out[k.slice(0, 200)] = r
    return out
  } catch {
    return {}
  }
}

function stateJson(state: ListenerState): string | null {
  return Object.keys(state).length ? JSON.stringify(state).slice(0, 4000) : null
}

/** Let a claim go to wait for the retry step (Graph id kept), or mark it failed at the limit. */
async function releaseForRetry(
  deps: ReaderDeps,
  out: ConnectionOutcome,
  claim: number,
  attempts: number,
  graphId: string,
  now: () => Date,
  state?: ListenerState
): Promise<void> {
  const failed = attempts >= MAX_DELIVERY_ATTEMPTS
  await deps
    .k(MESSAGES)
    .where({ id: claim })
    .update({
      attempts,
      claimed_at: null,
      retry_id: failed ? null : graphId,
      failed_at: failed ? now() : null,
      ...(state ? { listener_state: stateJson(state) } : {})
    })
  if (failed) out.failedMessages++
  else out.retrying++
}

/**
 * Hand one claimed message to the listeners and record the outcome; `attempts` already counts
 * this one. PER LISTENER (security / code review 2026-12-08): a listener that finished with it on
 * an earlier attempt (done, or 'skipped' = not its message) is not called again; the message is
 * delivered only when NO listener failed. When any listener failed (or the hand-over itself
 * threw) the claim is let go with the Graph id kept and each listener's answer stored, so a later
 * run hands it to the failed ones only — at MAX_DELIVERY_ATTEMPTS it is marked failed, counted
 * on the card per extension. When no listener was enabled at all it waits without spending the
 * attempt.
 */
async function handOver(
  deps: ReaderDeps,
  out: ConnectionOutcome,
  claim: number,
  attempts: number,
  message: MailboxMessage,
  deliver: (m: MailboxMessage, skip: ReadonlySet<string>) => Promise<DeliveryOutcome>,
  now: () => Date,
  prior: ListenerState = {}
): Promise<void> {
  const skip = new Set(
    Object.entries(prior)
      .filter(([, r]) => r === 'done' || r === 'skipped')
      .map(([k]) => k)
  )
  let delivered: DeliveryOutcome = { listeners: 0, failed: 0, results: {} }
  let threw = false
  try {
    delivered = await deliver(message, skip)
  } catch (err) {
    threw = true
    deps.log?.({ error: trimmedError(err), mailbox: message.mailbox }, 'mailbox delivery failed')
  }
  out.listenerFailures += delivered.failed
  const state: ListenerState = { ...prior, ...(delivered.results ?? {}) }
  // A listener that failed before and was not called now (its extension is off) is still owed.
  const owed = Object.entries(prior).some(
    ([k, r]) => r === 'failed' && !(delivered.results && k in delivered.results)
  )
  const answered = Object.keys(delivered.results ?? {}).length
  if (!threw && answered === 0 && !owed && skip.size === 0) {
    // Nobody got it this time (every listening extension was turned off meanwhile): nobody
    // failed on it either, so the attempt is given back. A message OWED to a listener that is not
    // there any more spends the attempt instead (code re-review N1): it is given up at the cap
    // rather than waiting forever.
    await releaseForRetry(deps, out, claim, Math.max(0, attempts - 1), message.id, now, state)
    return
  }
  if (!threw && delivered.failed === 0 && !owed) {
    await deps
      .k(MESSAGES)
      .where({ id: claim })
      .update({
        delivered_at: now(),
        claimed_at: null,
        retry_id: null,
        listener_state: stateJson(state)
      })
    out.delivered++
    return
  }
  await releaseForRetry(deps, out, claim, attempts, message.id, now, state)
}

/**
 * Messages waiting for another attempt: fetched again by Graph id (read-only GET), handed over.
 * One message's own trouble (a 4xx about it: 400, 410…; 404 = gone, marked failed) spends an
 * attempt and moves on, so it never blocks new mail; so does an answer that is not the message.
 * Microsoft being down for this one read (429, 5xx, no answer) spends nothing and skips just
 * this message (first_down_at; failed after 24 h of that); only the connection's sign-in or
 * permission (401/403) stops the run. A connection-wide outage shows on the delta call, which
 * stops the run and honours Retry-After (read_after).
 */
async function retryWaiting(
  deps: ReaderDeps,
  out: ConnectionOutcome,
  row: MailboxConnectionRow,
  token: string,
  deliver: (m: MailboxMessage, skip: ReadonlySet<string>) => Promise<DeliveryOutcome>,
  now: () => Date,
  deadline: number
): Promise<void> {
  const k = deps.k
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike)
  const mailbox = String(row.mailbox_address)
  const cutoff = new Date(now().getTime() - STALE_CLAIM_MS)
  const waiting = (await k(MESSAGES)
    .where({ connection_id: row.id })
    .whereNull('delivered_at')
    .whereNull('failed_at')
    .whereNotNull('retry_id')
    .where((q) => {
      q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
    })
    .orderBy('id', 'asc')
    // Rows owed only to a listener that is gone are settled without a Graph read and never use a
    // slot, so more are read than the RETRIES_PER_RUN real retries made.
    .limit(RETRIES_PER_RUN * 5)
    .select('id', 'retry_id', 'attempts', 'first_down_at', 'listener_state')) as Array<{
    id: number
    retry_id: string
    attempts: number | string | null
    first_down_at: unknown
    listener_state: unknown
  }>
  const available = waiting.length
    ? await (deps.availableListeners ?? availableMailboxListenerKeys)()
    : new Set<string>()
  let slots = 0
  for (const w of waiting) {
    if (Date.now() >= deadline) return
    const before = Number(w.attempts ?? 0)
    const prior = parseListenerState(w.listener_state)
    const owedKeys = Object.entries(prior)
      .filter(([, r]) => r === 'failed')
      .map(([key]) => key)
    if (
      before < MAX_DELIVERY_ATTEMPTS &&
      owedKeys.length &&
      !owedKeys.some((key) => available.has(key))
    ) {
      // Owed only to listeners that are not there (extension disabled / not loaded): spend the
      // attempt without reading Graph or taking a slot; given up (failed) at the cap.
      const attempts = before + 1
      const spent = await k(MESSAGES)
        .where({ id: w.id, attempts: before })
        .whereNull('delivered_at')
        .whereNull('failed_at')
        .where((q) => {
          q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
        })
        .update(
          attempts >= MAX_DELIVERY_ATTEMPTS
            ? { attempts, claimed_at: null, retry_id: null, failed_at: now() }
            : { attempts }
        )
      if (Number(spent) && attempts >= MAX_DELIVERY_ATTEMPTS) out.failedMessages++
      else if (Number(spent)) out.retrying++
      continue
    }
    if (slots >= RETRIES_PER_RUN) continue
    if (before >= MAX_DELIVERY_ATTEMPTS) {
      // Its last attempt was counted, then the process died mid-hand-over: no more tries.
      await k(MESSAGES)
        .where({ id: w.id })
        .whereNull('delivered_at')
        .update({ claimed_at: null, retry_id: null, failed_at: now() })
      out.failedMessages++
      continue
    }
    const taken = await k(MESSAGES)
      .where({ id: w.id, attempts: before })
      .whereNull('delivered_at')
      .whereNull('failed_at')
      .where((q) => {
        q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
      })
      .update({ claimed_at: now(), attempts: before + 1 })
    if (!Number(taken)) continue
    slots++
    const attempts = before + 1
    let res: Response
    try {
      res = await graphGet(
        `${mailboxPath(mailbox)}/messages/${encodeURIComponent(String(w.retry_id))}?$select=${SELECT}`,
        token,
        fetchImpl,
        { headers: { Prefer: PREFER } }
      )
    } catch (err) {
      if (err instanceof GraphHttpError && err.status === 404) {
        // Gone from the mailbox (deleted or moved): nothing left to hand over.
        await k(MESSAGES)
          .where({ id: w.id })
          .update({ claimed_at: null, retry_id: null, failed_at: now() })
        out.failedMessages++
        continue
      }
      if (err instanceof GraphHttpError && (err.status === 401 || err.status === 403)) {
        // The connection's own sign-in or permission: give the attempt back, stop the run.
        await k(MESSAGES).where({ id: w.id }).update({ claimed_at: null, attempts: before })
        throw err
      }
      if (isGraphDown(err)) {
        // Throttled / 5xx / no answer for THIS message: not its fault, so no attempt is spent —
        // but it never stops the run (new mail is still read), and a message that stays
        // "down" for DOWN_GIVE_UP_MS is given up on.
        const firstDown = asDate(w.first_down_at) ?? now()
        const giveUp = now().getTime() - firstDown.getTime() >= DOWN_GIVE_UP_MS
        await k(MESSAGES)
          .where({ id: w.id })
          .update(
            giveUp
              ? { claimed_at: null, retry_id: null, failed_at: now() }
              : { claimed_at: null, attempts: before, first_down_at: firstDown }
          )
        if (giveUp) out.failedMessages++
        deps.log?.({ error: trimmedError(err), mailbox }, 'mailbox retry read: Graph down')
        continue
      }
      deps.log?.({ error: trimmedError(err), mailbox }, 'mailbox retry read failed')
      await releaseForRetry(deps, out, Number(w.id), attempts, String(w.retry_id), now)
      continue
    }
    let item: Record<string, unknown>
    try {
      item = (await res.json()) as Record<string, unknown>
      if (!item || typeof item !== 'object' || !item.id) throw new Error('no message in the answer')
    } catch (err) {
      // An answer that is not the message: this message's trouble, it spends the attempt.
      deps.log?.({ error: trimmedError(err), mailbox }, 'mailbox retry read unreadable')
      await releaseForRetry(deps, out, Number(w.id), attempts, String(w.retry_id), now)
      continue
    }
    const message = toMailboxMessage(mailbox, item, token, fetchImpl)
    await handOver(deps, out, Number(w.id), attempts, message, deliver, now, prior)
  }
}

async function recordFailure(
  deps: ReaderDeps,
  row: MailboxConnectionRow,
  message: string,
  now: Date
): Promise<void> {
  const k = deps.k
  const tell = !row.error_notified_at && deps.notifyAdmins
  await k(CONNECTIONS)
    .where({ id: row.id })
    .update({
      last_error: message.slice(0, 2000),
      last_error_at: now,
      ...(tell ? { error_notified_at: now } : {}),
      updated_at: now
    })
    .catch(() => undefined)
  if (tell && deps.notifyAdmins) {
    try {
      await deps.notifyAdmins({
        subject: `Mailbox ${row.mailbox_address} cannot be read`,
        message: `${message.slice(0, 400)} Settings → Microsoft → Connected mailboxes.`
      })
    } catch {
      /* the stored error still shows on the card */
    }
  }
}

async function recordSuccess(
  deps: ReaderDeps,
  row: MailboxConnectionRow,
  now: Date,
  read: boolean
): Promise<void> {
  await deps
    .k(CONNECTIONS)
    .where({ id: row.id })
    .update({
      ...(read ? { last_read_at: now } : {}),
      last_error: null,
      last_error_at: null,
      error_notified_at: null,
      updated_at: now
    })
}

async function readOne(
  deps: ReaderDeps,
  row: MailboxConnectionRow,
  deadline: number
): Promise<ConnectionOutcome> {
  const k = deps.k
  const fetchImpl = deps.fetch ?? (globalThis.fetch as FetchLike)
  const now = deps.now ?? (() => new Date())
  const deliver =
    deps.deliver ??
    ((m: MailboxMessage, skip: ReadonlySet<string>) =>
      deliverMailboxMessage(m, { log: deps.log, skip }))
  const mailbox = String(row.mailbox_address)
  const out: ConnectionOutcome = {
    id: Number(row.id),
    mailbox,
    ok: false,
    pages: 0,
    delivered: 0,
    skipped: 0,
    listenerFailures: 0,
    retrying: 0,
    failedMessages: 0
  }
  const waitUntil = asDate(row.read_after)
  if (waitUntil && waitUntil.getTime() > now().getTime()) {
    // Microsoft asked us to wait (Retry-After): ask nothing until then.
    out.ok = true
    out.waiting = true
    return out
  }
  try {
    const token = await tokenForConnection(deps, row)
    const listening = (deps.listenerCount ?? (() => mailboxListenerCount()))()
    if (listening === 0) {
      // Keep the sign-in alive; read nothing until an extension listens.
      await recordSuccess(deps, row, now(), false)
      out.ok = true
      out.waiting = true
      return out
    }

    // First what earlier runs could not hand over (every listener failed), by Graph id.
    await retryWaiting(deps, out, row, token, deliver, now, deadline)

    const readFrom =
      asDate(row.read_from) ?? asDate(row.connected_at) ?? new Date(now().getTime() - 3_600_000)
    const maxPages = deps.maxPages ?? 20
    let resynced = false
    let url =
      row.delta_link && isGraphLink(row.delta_link)
        ? row.delta_link
        : initialDeltaUrl(mailbox, readFrom)
    while (url && out.pages < maxPages && Date.now() < deadline) {
      let json: {
        value?: Array<Record<string, unknown>>
        '@odata.nextLink'?: string
        '@odata.deltaLink'?: string
      }
      try {
        const res = await graphGet(url, token, fetchImpl, {
          headers: { Prefer: PREFER }
        })
        json = (await res.json()) as typeof json
      } catch (err) {
        if (!resynced && isResync(err)) {
          // Graph dropped the sync state: start over from a little before the last good read.
          // What was already delivered is skipped by the claim table.
          resynced = true
          const last = asDate(row.last_read_at)
          const from = last ? new Date(last.getTime() - 3_600_000) : readFrom
          url = initialDeltaUrl(mailbox, from > readFrom ? from : readFrom)
          await k(CONNECTIONS).where({ id: row.id }).update({ delta_link: null })
          continue
        }
        throw err
      }
      out.pages++
      for (const item of json.value ?? []) {
        if (!item || typeof item !== 'object' || '@removed' in item || !item.id) continue
        const received = asDate(item.receivedDateTime)
        if (received && received < readFrom) {
          out.skipped++
          continue
        }
        const claim = await claimMessage(
          k,
          out.id,
          {
            id: String(item.id),
            internetMessageId:
              typeof item.internetMessageId === 'string' ? item.internetMessageId : null,
            received
          },
          now()
        )
        if (claim === null) {
          out.skipped++
          continue
        }
        const message = toMailboxMessage(mailbox, item, token, fetchImpl)
        await handOver(deps, out, claim.id, claim.attempts, message, deliver, now, claim.state)
      }
      const next = json['@odata.nextLink']
      const delta = json['@odata.deltaLink']
      const link = next && isGraphLink(next) ? next : delta && isGraphLink(delta) ? delta : null
      if (link) await k(CONNECTIONS).where({ id: row.id }).update({ delta_link: link })
      url = next && isGraphLink(next) ? next : ''
    }
    await recordSuccess(deps, row, now(), true)
    out.ok = true
    return out
  } catch (err) {
    const message = explainGraphFailure(err, connectionMode(row), mailbox, row.connected_user)
    out.error = message
    const wait = err instanceof GraphHttpError ? err.retryAfterMs : null
    if (wait != null)
      await k(CONNECTIONS)
        .where({ id: row.id })
        .update({ read_after: new Date(now().getTime() + Math.min(wait, MAX_RETRY_AFTER_MS)) })
        .catch(() => undefined)
    await recordFailure(deps, row, message, now())
    return out
  }
}

/** Read every enabled connection once. Never throws for one connection's failure. */
export async function runMailboxReadPass(deps: ReaderDeps): Promise<PassResult> {
  if (!(await mailboxTablesReady(deps.k))) return { connections: [], skipped: 'no_tables' }
  const rows = (
    (await deps.k(CONNECTIONS).orderBy('id', 'asc').select('*')) as MailboxConnectionRow[]
  ).filter((r) => truthy(r.enabled))
  if (rows.length === 0) return { connections: [], skipped: 'none_connected' }
  const deadline = Date.now() + (deps.budgetMs ?? 4 * 60_000)
  const connections: ConnectionOutcome[] = []
  for (const row of rows) connections.push(await readOne(deps, row, deadline))
  // The dedupe memory: delivered rows older than KEEP_MESSAGES_DAYS go.
  const now = (deps.now ?? (() => new Date()))()
  const keepFrom = new Date(now.getTime() - KEEP_MESSAGES_DAYS * 86_400_000)
  await deps
    .k(MESSAGES)
    .where((q) => {
      q.where('delivered_at', '<', keepFrom).orWhere('failed_at', '<', keepFrom)
    })
    .del()
    .catch(() => undefined)
  return { connections }
}
