import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { MAIL_RESEND } from '../services/core-permissions/admin-abilities.js'
import { isPrivateMail } from '../services/delivery-analytics/model.js'
import type { sendRawMail } from '../services/mail.js'
import { noResendParts, noResendReason } from '../services/mail-no-resend.js'
import {
  deliveredAfter,
  hasResendColumns,
  resendSummaries,
  resendsOf
} from '../services/mail-resends.js'
import {
  judgeRetryBacklog,
  mailRetryBacklog,
  originalIdOf,
  replayMailLogRow,
  takeSendLock
} from '../services/mail-retry.js'
import { clearPendingRetry, hasRetryColumns } from '../services/mail-retry-state.js'
import {
  aggregateMailStats,
  type MailLogRow,
  RELAY_TAIL,
  relayHealth,
  UNTEMPLATED
} from '../services/mail-stats.js'
import { registerReadinessCheck } from '../services/readiness.js'

/**
 * Outbound mail log (#71): every send attempt with its outcome — "did the
 * system email them?" answered from a table instead of a shrug. List rows
 * exclude the stored body (it's big); the detail route serves it, and resend
 * replays the stored html through the normal pipeline (test mode applies).
 * Pruned alongside the api-log retention pass.
 */
let relayCheckRegistered = false
let retryCheckRegistered = false

/** The addresses a logged send went to, lower-cased (the `to` column may list several). */
function recipientsOf(to: unknown): string[] {
  return String(to ?? '')
    .split(/[,;]/)
    .map((s) => s.replace(/.*</, '').replace(/>.*/, '').trim().toLowerCase())
    .filter(Boolean)
}

/**
 * How far a holder of "Resend emails" (not an administrator) reaches one row: `recipient` = it
 * was sent to them (body included); `record` = it is about a record they can read (headers
 * only, and Resend); null = not at all. Administrators reach every row, body and all.
 */
async function holderReach(
  req: FastifyRequest,
  row: { to?: unknown; collection?: unknown; item?: unknown }
): Promise<'admin' | 'recipient' | 'record' | null> {
  if (req.isAdmin) return 'admin'
  const own = String(req.user?.email ?? '')
    .trim()
    .toLowerCase()
  if (own && recipientsOf(row.to).includes(own)) return 'recipient'
  const collection = row.collection ? String(row.collection) : ''
  const item = row.item != null ? String(row.item) : ''
  if (!collection || !item || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) return null
  const { recordRefusal } = await import('../services/erp-record-gate.js')
  const refusal = await recordRefusal(req, collection, item, 'read').catch(() => ({ code: 403 }))
  return refusal ? null : 'record'
}

/** The routes a holder of "Resend emails" reaches (the rest stay with administrators). */
const HOLDER_ROUTES = new Set(['GET /', 'GET /:id', 'POST /:id/resend'])

export async function mailLogRoutes(app: FastifyInstance): Promise<void> {
  const resendGate = requireAdminOrPermission(MAIL_RESEND)
  app.addHook('preHandler', async function mailLogGate(req, reply) {
    const url = String(req.routeOptions?.url ?? '').replace(/^.*?\/mail-log/, '') || '/'
    if (HOLDER_ROUTES.has(`${req.method} ${url}`)) return resendGate.call(this, req, reply)
    return requireAdmin(req, reply)
  })

  // Relay health (#781): the newest attempts, judged as one — registered
  // from the route plugin so it exists in cloud mode too.
  const newestAttempts = async () =>
    (await db('nivaro_mail_log')
      .whereIn('status', ['sent', 'failed'])
      .orderBy('id', 'desc')
      .limit(RELAY_TAIL)
      .select('to', 'status', 'template', 'error', 'created_at')) as MailLogRow[]
  app.get('/relay', async () => ({ data: relayHealth(await newestAttempts()) }))
  if (!relayCheckRegistered) {
    relayCheckRegistered = true
    registerReadinessCheck({
      id: 'mail-relay',
      label: 'Mail relay is delivering',
      group: 'Configuration',
      description:
        'The newest send attempts land. Fails when the newest attempts all fail with one error class — the relay, not the addresses.',
      run: async () => {
        const h = relayHealth(await newestAttempts().catch(() => []))
        if (h.status === 'quiet')
          return {
            status: 'skip',
            detail: `${h.attempted} attempt(s) on record — not enough to judge the relay.`
          }
        if (h.status === 'ok')
          return {
            status: 'pass',
            detail: `${h.attempted - h.failed} of the newest ${h.attempted} attempts landed.`
          }
        return {
          status: 'fail',
          detail: `${h.failed} of the newest ${h.attempted} attempts failed the same way since ${h.since}.`,
          blockers: [h.error ?? '(no error text)']
        }
      }
    })
  }

  // Automatic retry (migration 536): a pile of retries that keeps waiting = the relay is down.
  if (!retryCheckRegistered) {
    retryCheckRegistered = true
    registerReadinessCheck({
      id: 'mail-retry',
      label: 'Failed email is not piling up',
      group: 'Configuration',
      description:
        'Emails that failed with a temporary mail-server error are retried automatically (about 1, 6, 21 and 81 minutes after the failure). Warns when more than 20 wait and the oldest failed over 30 minutes ago — the mail server is down or keeps refusing for now.',
      run: async () => judgeRetryBacklog(await mailRetryBacklog().catch(() => null))
    })
  }

  // Delivery board (#9): the window rolled up per day / template / recipient.
  // Rows come back narrow (no body) and are aggregated in JS — recipients are
  // comma lists that need splitting anyway. Capped at 50k rows per window.
  app.get<{ Querystring: { days?: string } }>('/stats', async (req) => {
    const days = [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 30
    const since = new Date(Date.now() - days * 86_400_000)
    // Migration 534: id + resend_of let the board say which failures were resent.
    const resendCols = (await hasResendColumns()) ? ['id', 'resend_of'] : []
    const rows = (await db('nivaro_mail_log')
      .where('created_at', '>=', since)
      .orderBy('id', 'desc')
      .limit(50_000)
      .select('to', 'status', 'template', 'error', 'created_at', ...resendCols)) as MailLogRow[]
    const { listMailTypes } = await import('../services/mail-types.js')
    const types = listMailTypes()
    // A template shared by several types ('notification') gets no label —
    // naming the first would misattribute every other type's sends.
    const labelFor = (template: string) => {
      const matches = types.filter((t) => t.template === template)
      return matches.length === 1 ? matches[0].label : null
    }
    const { countSuppressions } = await import('../services/mail-suppressions.js')
    const suppressedCount = await countSuppressions()
    return { data: aggregateMailStats(rows, { days, labelFor, suppressedCount }) }
  })

  app.get<{
    Querystring: {
      search?: string
      status?: string
      page?: string
      template?: string
      resent?: string
      /** Inbound mail (migration 608): what came back — bounced | delayed | auto_reply. */
      delivery?: string
    }
  }>('/', async (req) => {
    const page = Math.max(1, Number(req.query.page) || 1)
    const limit = 50
    const trail = await hasResendColumns()
    let q = db('nivaro_mail_log').orderBy('id', 'desc')
    let countQ = db('nivaro_mail_log')
    // A holder of "Resend emails" lists the mail sent to them (a record's mail is on the
    // record's own Communications view, GET /mail-log/record/:collection/:item).
    const own = String(req.user?.email ?? '')
      .trim()
      .toLowerCase()
    if (!req.isAdmin) {
      // A loose LIKE (an address's `_` matches any one character: a superset), then the exact
      // recipient check on the page below.
      const mine = own && !own.includes('[') ? `%${own}%` : null
      const w = (qb: typeof q) => (mine ? qb.where('to', 'like', mine) : qb.whereRaw('1 = 0'))
      q = w(q)
      countQ = w(countQ)
    }
    if (req.query.status && ['sent', 'failed', 'dropped', 'deferred'].includes(req.query.status)) {
      q = q.where({ status: req.query.status })
      countQ = countQ.where({ status: req.query.status })
    }
    if (req.query.template) {
      // The board's "(untemplated)" bucket = NULL template rows.
      const tpl = req.query.template === UNTEMPLATED ? null : req.query.template.slice(0, 120)
      const w = (qb: typeof q) =>
        tpl === null ? qb.whereNull('template') : qb.where({ template: tpl })
      q = w(q)
      countQ = w(countQ)
    }
    if (req.query.search) {
      const like = `%${req.query.search.replace(/[%_[]/g, (c) => `[${c}]`)}%`
      const w = (qb: typeof q) =>
        qb.where((inner) => inner.where('to', 'like', like).orWhere('subject', 'like', like))
      q = w(q)
      countQ = w(countQ)
    }
    if (req.query.resent === '1') {
      // Originals someone resent (migration 534) — an index seek on resend_of per row.
      const w = (qb: typeof q) =>
        trail
          ? qb.whereExists(
              db('nivaro_mail_log as rs')
                .select(db.raw('1'))
                .whereRaw('?? = ??', ['rs.resend_of', 'nivaro_mail_log.id'])
            )
          : qb.whereRaw('1 = 0')
      q = w(q)
      countQ = w(countQ)
    }
    // Inbound mail (migration 608): the delivery report heard back for a send — read from the
    // side table nivaro_mail_sends (the mail log itself carries no inbound-mail column).
    const { sendsTableReady, withDelivery, SENDS_TABLE } = await import(
      '../services/inbound-mail/message-id.js'
    )
    const delivery = await sendsTableReady()
    if (
      req.query.delivery &&
      ['bounced', 'delayed', 'auto_reply', 'unverified'].includes(req.query.delivery)
    ) {
      const w = (qb: typeof q) =>
        delivery
          ? qb.whereIn(
              'id',
              db(SENDS_TABLE)
                .where({ delivery_status: req.query.delivery })
                .whereNotNull('mail_log_id')
                .select('mail_log_id')
            )
          : qb.whereRaw('1 = 0')
      q = w(q)
      countQ = w(countQ)
    }
    const cols = ['id', 'to', 'subject', 'template', 'status', 'error', 'created_at']
    if (trail) cols.push('resend_of')
    // Migration 536: a failed original's pending automatic retry ("Retrying at 4:15 PM").
    if (await hasRetryColumns()) cols.push('retry_at', 'retry_count')
    let rows: Array<Record<string, unknown> & { id: number }>
    let total: number
    if (req.isAdmin) {
      const [r, totalRow] = await Promise.all([
        q
          .offset((page - 1) * limit)
          .limit(limit)
          .select(cols) as Promise<Array<Record<string, unknown> & { id: number }>>,
        countQ.count({ c: '*' }).first()
      ])
      rows = r
      total = Number((totalRow as { c?: number | string } | undefined)?.c ?? 0)
    } else {
      // A holder: the exact recipient check decides the page AND the total (one set). The
      // loose LIKE above only narrows the candidates to their own mail.
      const candidates = (await q.clone().select('id', 'to')) as Array<{ id: number; to: unknown }>
      const mine = candidates.filter((r) => recipientsOf(r.to).includes(own)).map((r) => r.id)
      total = mine.length
      const ids = mine.slice((page - 1) * limit, page * limit)
      rows = ids.length
        ? ((await db('nivaro_mail_log')
            .whereIn('id', ids)
            .orderBy('id', 'desc')
            .select(cols)) as Array<Record<string, unknown> & { id: number }>)
        : []
    }
    // One windowed read for the page's originals, never a query per row.
    const originals = rows.filter((r) => r.resend_of == null).map((r) => Number(r.id))
    const summaries = trail ? await resendSummaries(originals) : new Map()
    const shown = delivery ? await withDelivery(rows) : rows
    return {
      data: shown.map((r) => ({
        ...r,
        resend_of: r.resend_of == null ? null : Number(r.resend_of),
        resends: summaries.get(Number(r.id)) ?? null,
        retry_at: isoOrNull(r.retry_at),
        retry_count: r.retry_count == null ? null : Number(r.retry_count)
      })),
      total,
      page
    }
  })

  app.get<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const found = await db('nivaro_mail_log').where('id', req.params.id).first()
    if (!found) return reply.code(404).send({ error: 'Not found' })
    const { withDelivery } = await import('../services/inbound-mail/message-id.js')
    const [row] = (await withDelivery([found])) as any[]
    const reach = await holderReach(req, row)
    if (!reach || (reach === 'record' && isPrivateMail(row)))
      return reply.code(404).send({ error: 'Not found' })
    // An original lists its resends (who, when, how it went); a resend names its original.
    const resends = row.resend_of == null ? await resendsOf(Number(row.id)) : []
    if (reach !== 'admin') {
      // A holder of "Resend emails": their own email whole; a record's email as headers only
      // (it was written for its recipient, with their access).
      const own = reach === 'recipient'
      return {
        data: {
          ...row,
          body: own ? row.body : null,
          body_withheld: !own && row.body != null,
          private_chat: isPrivateMail(row),
          resend_of: row.resend_of == null ? null : Number(row.resend_of),
          resends,
          retry_at: isoOrNull(row.retry_at),
          retry_count: row.retry_count == null ? null : Number(row.retry_count)
        }
      }
    }
    // An email quoting a DM / private channel (chat mention, unread-DM email) opens only
    // on an explicit, logged compliance view — like the chat admin reader.
    const privateChat = isPrivateMail(row)
    const reveal = (req.query as { reveal?: string }).reveal === '1'
    const withheld = privateChat && !reveal && row.body != null
    if (privateChat && reveal && row.body != null)
      void logActivity({
        action: 'chat-admin-read',
        user: req.user?.id,
        collection: 'nivaro_mail_log',
        item: String(row.id),
        comment:
          `Opened an email quoting a private chat (compliance view, mail log) to ${String(row.to ?? '')}`.slice(
            0,
            500
          ),
        req
      })
    return {
      data: {
        ...row,
        body: withheld ? null : row.body,
        body_withheld: withheld,
        private_chat: privateChat,
        resend_of: row.resend_of == null ? null : Number(row.resend_of),
        resends,
        retry_at: isoOrNull(row.retry_at),
        retry_count: row.retry_count == null ? null : Number(row.retry_count)
      }
    }
  })

  app.post<{
    Params: { id: string }
    Body: { seen_last_id?: unknown; force?: unknown } | undefined
  }>('/:id/resend', async (req, reply) => {
    const row = await db('nivaro_mail_log').where('id', req.params.id).first()
    if (!row) return reply.code(404).send({ error: 'Not found' })
    // A holder of "Resend emails": mail sent to them, or about a record they can read.
    const reach = await holderReach(req, row)
    if (!reach || (reach === 'record' && isPrivateMail(row)))
      return reply.code(404).send({ error: 'Not found' })
    if (!row.body)
      return reply.code(400).send({
        error: 'This send has no stored copy to resend',
        code: 'NO_STORED_BODY',
        hint: 'Older rows were logged without the email itself. Send it again from where it started.'
      })
    // A send whose attachments / CC / Reply-To the log does not keep (ctx.mail.send): a replay
    // would go without the attachment, with every copy as To and replies to the platform.
    const lost = noResendParts(row.body)
    if (lost.length)
      return reply.code(409).send({
        error: 'This email cannot be resent from the log',
        code: 'RESEND_LOSES_PARTS',
        hint: noResendReason(lost),
        data: { resent: false, lost }
      })
    // A resend of a resend points at the same original, so the trail stays one level deep.
    const resendOf = originalIdOf(row)
    const what = `${row.to}: ${row.subject}`.slice(0, 280)
    // One send per original at a time (an automatic retry, or someone else's Resend).
    const release = await takeSendLock(req.server.redis, resendOf)
    if (!release)
      return reply.code(409).send({
        error: 'This email is being sent right now',
        code: 'MAIL_SENDING_NOW',
        hint: 'A send of this email is in progress. Check the log again in a minute.'
      })
    let result: Awaited<ReturnType<typeof sendRawMail>>
    try {
      // Already delivered since the person looked (realtime safety 2026-11-18): an automatic
      // retry or someone else's Resend went out after the newest row of this email they had on
      // screen (`seen_last_id`; an older page that sends none = the row it resends). Judged
      // under the send lock, so two people pressing Resend never both send. `force: true` =
      // they saw this answer and chose "Send again anyway".
      if (req.body?.force !== true) {
        const seen = Number(req.body?.seen_last_id)
        const delivered = await deliveredAfter(
          resendOf,
          Number.isInteger(seen) && seen > 0 ? seen : Number(row.id)
        )
        if (delivered)
          return reply.code(409).send({
            error: 'This email was already delivered',
            code: 'ALREADY_DELIVERED',
            hint:
              delivered.how === 'automatic'
                ? 'An automatic retry sent it after you opened it. Send it again only if the recipient needs another copy.'
                : delivered.how === 'resend'
                  ? `${delivered.by_name ?? 'Someone'} resent it after you opened it. Send it again only if the recipient needs another copy.`
                  : 'It went out after you opened it. Send it again only if the recipient needs another copy.',
            data: { delivered, resend_of: resendOf }
          })
      }
      // A person's Resend takes over from any pending automatic retry (migration 536).
      await clearPendingRetry(resendOf)
      result = await replayMailLogRow(row, req.user?.id ?? null)
    } catch (err) {
      // The failed attempt has its own row (sendRawMail logs it before it throws);
      // the raw SMTP text goes in `detail`, never in `error`.
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, 400)
      const logId = (err as { mailLogId?: unknown } | null)?.mailLogId
      await logActivity({
        action: 'mail-resend',
        user: req.user?.id,
        comment: `failed — ${what}`,
        req
      })
      return reply.code(502).send({
        error: 'The mail server did not take the resend',
        code: 'RESEND_FAILED',
        hint: 'The attempt is in the log. Check the mail settings, then try again.',
        detail,
        data: {
          resent: false,
          resend_of: resendOf,
          log_id: Number.isFinite(Number(logId)) && logId != null ? Number(logId) : null,
          status: 'failed'
        }
      })
    } finally {
      await release()
    }
    if (result.status === 'unconfigured')
      return reply.code(503).send({
        error: 'Email is not set up on this instance',
        code: 'MAIL_UNCONFIGURED',
        hint: 'Set up the mail server in Settings → Email, then resend.'
      })
    await logActivity({ action: 'mail-resend', user: req.user?.id, comment: what, req })
    return {
      data: { resent: true, resend_of: resendOf, log_id: result.log_id, status: result.status }
    }
  })
}

/** Record communications view (#261) — separate plugin: the admin-only hook
 *  above is plugin-scoped, and this read is for anyone who can read the
 *  record. Headers only (to/subject/status), never bodies. */
export async function mailLogReadRoutes(app: FastifyInstance) {
  app.get<{ Params: { collection: string; item: string } }>(
    '/record/:collection/:item',
    { preHandler: authenticate },
    async (req, reply) => {
      const { collection, item } = req.params
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) {
        return reply.code(400).send({ error: 'Invalid collection' })
      }
      // The record itself must be visible to the caller (User Scopes, row
      // filters), not just its collection.
      const { recordRefusal } = await import('../services/erp-record-gate.js')
      const refusal = await recordRefusal(req, collection, item, 'read')
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      // Tagged rows first-class; UNTAGGED rows (senders that predate record
      // context, or third-party paths) are caught by the record's human id
      // appearing in the subject — flow mails and legacy sends all carry it.
      let friendlyId: string | null = null
      try {
        const { resolveFriendlyId } = await import('../services/workflow-transitions.js')
        friendlyId = await resolveFriendlyId(collection, item)
      } catch {
        friendlyId = null
      }
      const cols = ['id', 'to', 'subject', 'template', 'status', 'error', 'created_at']
      if (await hasResendColumns()) cols.push('resend_of')
      const rows = await db('nivaro_mail_log')
        .where((q) => {
          q.where({ collection, item })
          if (friendlyId && friendlyId !== item && friendlyId.length >= 4) {
            q.orWhere((q2) =>
              q2
                .whereNull('collection')
                .where('subject', 'like', `%${friendlyId.replace(/[%_[]/g, '[$&]')}%`)
            )
          }
        })
        .orderBy('id', 'desc')
        .limit(50)
        .select(cols)
      const { withDelivery } = await import('../services/inbound-mail/message-id.js')
      return reply.send({ data: await withDelivery(rows as Array<{ id: unknown }>) })
    }
  )
}

function isoOrNull(v: unknown): string | null {
  if (v == null) return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  const d = new Date(String(v))
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString()
}
