import { createHash } from 'node:crypto'
import type { MailboxAddress, MailboxAttachment, MailboxMessage } from '@nivaro/extension-kit'
import type { Knex } from 'knex'
import { tokenForConnection } from './connect.js'
import {
  type AppRegistration,
  explainGraphFailure,
  type FetchLike,
  GRAPH_ORIGIN,
  GraphHttpError,
  graphGet,
  isGraphLink,
  readCapped
} from './graph.js'
import {
  type DeliveryOutcome,
  deliverMailboxMessage,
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
/** Waiting retries taken per connection per run. */
const RETRIES_PER_RUN = 20
export const MAX_MIME_BYTES = 35 * 1024 * 1024
export const MAX_BODY_CHARS = 1_000_000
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
  'body'
].join(',')

const PREFER = 'outlook.body-content-type="text", odata.maxpagesize=50'

export type ReaderDeps = {
  k: Knex
  fetch?: FetchLike
  registration: () => Promise<AppRegistration>
  seal: (plain: string) => string
  open: (sealed: string) => string
  notifyAdmins?: (note: { subject: string; message: string }) => Promise<void>
  deliver?: (message: MailboxMessage) => Promise<DeliveryOutcome>
  listenerCount?: () => number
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
): Pick<MailboxMessage, 'attachments' | 'mime'> {
  const base = `${mailboxPath(mailbox)}/messages/${encodeURIComponent(id)}`
  let files: Promise<MailboxAttachment[]> | null = null
  let mime: Promise<Buffer | null> | null = null
  return {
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
    to: addrs(item.toRecipients),
    cc: addrs(item.ccRecipients),
    receivedAt: (received ?? new Date(0)).toISOString(),
    bodyText: typeof body === 'string' ? body.slice(0, MAX_BODY_CHARS) : '',
    hasAttachments: item.hasAttachments === true,
    ...lazyParts(mailbox, id, token, fetchImpl)
  })
}

/**
 * Claim one message for delivery. Returns the claim row id, or null when it was already handed
 * over (same Graph id or same internetMessageId), or is being handed over right now.
 */
export async function claimMessage(
  k: Knex,
  connectionId: number,
  item: { id: string; internetMessageId: string | null; received: Date | null },
  now: Date
): Promise<number | null> {
  const key = sha(item.id)
  const imidKey = item.internetMessageId ? sha(item.internetMessageId.trim().toLowerCase()) : null
  const existing = (await k(MESSAGES)
    .where({ connection_id: connectionId })
    .where((q) => {
      q.where('message_key', key)
      if (imidKey) q.orWhere('imid_key', imidKey)
    })
    .orderBy('id', 'asc')
    .first('id', 'claimed_at', 'delivered_at', 'attempts', 'failed_at')) as
    | {
        id: number
        claimed_at: unknown
        delivered_at: unknown
        attempts: unknown
        failed_at: unknown
      }
    | undefined
  if (existing) {
    if (existing.delivered_at || existing.failed_at) return null
    // Waiting for a retry: the retry step owns it (by Graph id), the delta query never does.
    if (Number(existing.attempts ?? 0) > 0) return null
    const claimed = asDate(existing.claimed_at)
    const cutoff = new Date(now.getTime() - STALE_CLAIM_MS)
    if (claimed && claimed > cutoff) return null
    // A claim nobody finished (the process died mid-delivery): take it over, once.
    const n = await k(MESSAGES)
      .where({ id: existing.id })
      .whereNull('delivered_at')
      .where((q) => {
        q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
      })
      .update({ claimed_at: now })
    return Number(n) > 0 ? Number(existing.id) : null
  }
  try {
    await k(MESSAGES).insert({
      connection_id: connectionId,
      message_key: key,
      imid_key: imidKey,
      received_at: item.received,
      claimed_at: now,
      delivered_at: null
    })
  } catch {
    return null // another reader claimed it a moment ago (unique key)
  }
  const row = (await k(MESSAGES)
    .where({ connection_id: connectionId, message_key: key })
    .first('id')) as { id: number } | undefined
  return row ? Number(row.id) : null
}

/**
 * Hand one claimed message to the listeners and record the outcome. Delivered when at least one
 * listener took it (a retry would repeat it for that one); when EVERY listener failed (or the
 * hand-over itself threw) the claim is let go with one more attempt and the Graph id kept, so a
 * later run tries again — after MAX_DELIVERY_ATTEMPTS it is marked failed and counted.
 */
async function handOver(
  deps: ReaderDeps,
  out: ConnectionOutcome,
  claim: number,
  attemptsBefore: number,
  message: MailboxMessage,
  deliver: (m: MailboxMessage) => Promise<DeliveryOutcome>,
  now: () => Date
): Promise<void> {
  let delivered: DeliveryOutcome = { listeners: 0, failed: 0 }
  let threw = false
  try {
    delivered = await deliver(message)
  } catch (err) {
    threw = true
    deps.log?.({ error: trimmedError(err), mailbox: message.mailbox }, 'mailbox delivery failed')
  }
  out.listenerFailures += delivered.failed
  const allFailed = threw || (delivered.listeners > 0 && delivered.failed >= delivered.listeners)
  if (!allFailed) {
    await deps
      .k(MESSAGES)
      .where({ id: claim })
      .update({ delivered_at: now(), claimed_at: null, retry_id: null })
    out.delivered++
    return
  }
  const attempts = attemptsBefore + 1
  const failed = attempts >= MAX_DELIVERY_ATTEMPTS
  await deps
    .k(MESSAGES)
    .where({ id: claim })
    .update({
      attempts,
      claimed_at: null,
      retry_id: failed ? null : message.id,
      failed_at: failed ? now() : null
    })
  if (failed) out.failedMessages++
  else out.retrying++
}

/** Messages waiting for another attempt: fetched again by Graph id (read-only GET), handed over. */
async function retryWaiting(
  deps: ReaderDeps,
  out: ConnectionOutcome,
  row: MailboxConnectionRow,
  token: string,
  deliver: (m: MailboxMessage) => Promise<DeliveryOutcome>,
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
    .where('attempts', '>', 0)
    .where((q) => {
      q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
    })
    .orderBy('id', 'asc')
    .limit(RETRIES_PER_RUN)
    .select('id', 'retry_id', 'attempts', 'claimed_at')) as Array<{
    id: number
    retry_id: string
    attempts: number
    claimed_at: unknown
  }>
  for (const w of waiting) {
    if (Date.now() >= deadline) return
    const taken = await k(MESSAGES)
      .where({ id: w.id })
      .whereNull('delivered_at')
      .whereNull('failed_at')
      .where((q) => {
        q.whereNull('claimed_at').orWhere('claimed_at', '<=', cutoff)
      })
      .update({ claimed_at: now() })
    if (!Number(taken)) continue
    let item: Record<string, unknown>
    try {
      const res = await graphGet(
        `${mailboxPath(mailbox)}/messages/${encodeURIComponent(String(w.retry_id))}?$select=${SELECT}`,
        token,
        fetchImpl,
        { headers: { Prefer: PREFER } }
      )
      item = (await res.json()) as Record<string, unknown>
    } catch (err) {
      if (err instanceof GraphHttpError && err.status === 404) {
        // Gone from the mailbox (deleted or moved): nothing left to hand over.
        await k(MESSAGES)
          .where({ id: w.id })
          .update({ claimed_at: null, retry_id: null, failed_at: now() })
        out.failedMessages++
        continue
      }
      await k(MESSAGES).where({ id: w.id }).update({ claimed_at: null })
      throw err
    }
    const message = toMailboxMessage(mailbox, item, token, fetchImpl)
    await handOver(deps, out, Number(w.id), Number(w.attempts ?? 0), message, deliver, now)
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
    deps.deliver ?? ((m: MailboxMessage) => deliverMailboxMessage(m, { log: deps.log }))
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
        await handOver(deps, out, claim, 0, message, deliver, now)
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
