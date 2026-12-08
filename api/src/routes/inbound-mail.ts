import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { aiOwnSessionCaller } from '../services/ai-admin-mode.js'
import { isNivaroCloud } from '../services/deployment-mode.js'
import { clearBouncedAddress, listBouncedAddresses } from '../services/inbound-mail/addresses.js'
import {
  InboundSettingsError,
  inboundMailState,
  saveInboundSettings
} from '../services/inbound-mail/settings.js'
import {
  INBOUND_TABLE,
  inboundTablesReady,
  KEEP_PREVIEW_DAYS,
  STALE_WORKING_MS
} from '../services/inbound-mail/store.js'
import { registerOpsSection } from '../services/ops-report/sections.js'

/**
 * Inbound mail (migration 608) — the admin Delivery hub's Inbound tab.
 *
 *   GET   /api/inbound-mail/summary?days=7     switch state + counts by kind and by action over
 *                                              the window + bounced-address counts
 *   GET   /api/inbound-mail/messages           newest first: ?days= (1–30, the summary's window),
 *                                              ?kind=, ?action= (comma lists), ?q= (from /
 *                                              subject), ?before=<id>, ?limit= (≤200). No bodies,
 *                                              no previews: `has_preview` says one can be read; a
 *                                              row still 'working' after 30 min = `unfinished`
 *   GET   /api/inbound-mail/messages/:id/preview   what a refused reply said (≤ 500 characters;
 *                                              proven sender, record email, ≤ 7 days old) — every
 *                                              read logged (activity inbound-mail-preview-read;
 *                                              503 READ_NOT_RECORDED when the log write fails)
 *   GET   /api/inbound-mail/addresses          bounced / suppressed addresses (not cleared)
 *   POST  /api/inbound-mail/addresses/clear    { address } — mark it ok again (lifts a suppression
 *                                              inbound mail made)
 *   GET   /api/inbound-mail/settings           the switch, mode, mailbox, …
 *   PATCH /api/inbound-mail/settings           { enabled?, mode?, mailbox?, claim_unmatched?,
 *                                              post_replies?, suppress_after? }
 *
 * Administrators. Writes only on their own browser session (403 OWN_SESSION_ONLY). Off in Nivaro
 * Cloud (404 INBOUND_MAIL_UNAVAILABLE).
 */

const KINDS = ['self_copy', 'dsn_failed', 'dsn_delayed', 'auto_reply', 'reply', 'other']

function unavailable(reply: FastifyReply) {
  if (!isNivaroCloud()) return null
  return reply.code(404).send({
    error: 'Inbound mail is not available in Nivaro Cloud',
    code: 'INBOUND_MAIL_UNAVAILABLE'
  })
}

function ownSession(req: FastifyRequest, reply: FastifyReply) {
  if (req.isAdmin && aiOwnSessionCaller(req)) return null
  return reply.code(403).send({
    error: 'Sign in as yourself in the browser to change inbound mail',
    code: 'OWN_SESSION_ONLY'
  })
}

function list(raw: unknown, allowed?: string[]): string[] {
  if (typeof raw !== 'string' || !raw) return []
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[a-z_]{1,24}$/.test(s) && (!allowed || allowed.includes(s)))
    .slice(0, 20)
}

function rowsOf(r: unknown): Array<Record<string, unknown>> {
  return Array.isArray(r) ? (r as Array<Record<string, unknown>>) : []
}

export async function inboundMailRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin)

  // Health → Daily report: one line set while inbound mail is on (nothing while it is off).
  registerOpsSection('inbound_mail', 'Inbound mail', async (win) => {
    if (!(await inboundMailState()).active || !(await inboundTablesReady(db))) return []
    const rows = rowsOf(
      await db(INBOUND_TABLE)
        .where('created_at', '>=', win.start)
        .where('created_at', '<', win.end)
        .groupBy('action')
        .select('action')
        .count({ n: '*' })
    )
    const n = (...actions: string[]) =>
      rows
        .filter((r) => actions.includes(String(r.action)))
        .reduce((a, r) => a + Number(r.n ?? 0), 0)
    const addr = rowsOf(
      await db('nivaro_mail_address_status')
        .whereNot('status', 'ok')
        .groupBy('status')
        .select('status')
        .count({ n: '*' })
    )
    const a = (status: string) => Number(addr.find((r) => r.status === status)?.n ?? 0)
    const href = '/delivery/inbound'
    return [
      {
        key: 'replies_posted',
        label: 'Email replies posted',
        value: n('comment', 'chat', 'partner'),
        href
      },
      {
        key: 'replies_refused',
        label: 'Email replies refused',
        value: n('refused'),
        href,
        better: 'down'
      },
      { key: 'bounces', label: 'Bounce reports', value: n('bounce'), href, better: 'down' },
      { key: 'delays', label: 'Delivery delayed reports', value: n('delay'), href, better: 'down' },
      {
        key: 'unverified_reports',
        label: 'Unproven delivery reports (not counted)',
        value: n('report_unverified'),
        href,
        better: 'down'
      },
      {
        key: 'bad_addresses',
        label: 'Addresses marked bad',
        value: a('bad'),
        href,
        better: 'down'
      },
      {
        key: 'suppressed',
        label: 'Addresses no longer mailed',
        value: a('suppressed'),
        href,
        better: 'down'
      }
    ]
  })

  app.get<{ Querystring: { days?: string } }>('/summary', async (req, reply) => {
    if (unavailable(reply)) return
    const state = await inboundMailState()
    const ready = await inboundTablesReady(db)
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30)
    const since = new Date(Date.now() - days * 86_400_000)
    if (!ready)
      return {
        data: {
          settings: state,
          ready,
          days,
          since,
          kinds: {},
          actions: {},
          addresses: { bad: 0, suppressed: 0 }
        }
      }
    const [byKind, byAction, addr, last] = await Promise.all([
      db(INBOUND_TABLE)
        .where('created_at', '>=', since)
        .groupBy('kind')
        .select('kind')
        .count({ n: '*' }),
      db(INBOUND_TABLE)
        .where('created_at', '>=', since)
        .groupBy('action')
        .select('action')
        .count({ n: '*' }),
      db('nivaro_mail_address_status')
        .whereNot('status', 'ok')
        .groupBy('status')
        .select('status')
        .count({ n: '*' }),
      db(INBOUND_TABLE).max({ at: 'created_at' }).first()
    ])
    const kinds: Record<string, number> = {}
    for (const r of rowsOf(byKind)) kinds[String(r.kind)] = Number(r.n ?? 0)
    const actions: Record<string, number> = {}
    for (const r of rowsOf(byAction)) actions[String(r.action)] = Number(r.n ?? 0)
    const addresses = { bad: 0, suppressed: 0 }
    for (const r of rowsOf(addr)) {
      if (r.status === 'bad') addresses.bad = Number(r.n ?? 0)
      if (r.status === 'suppressed') addresses.suppressed = Number(r.n ?? 0)
    }
    return {
      data: {
        settings: state,
        ready,
        days,
        since,
        kinds,
        actions,
        addresses,
        last_at: (last as { at?: unknown } | undefined)?.at ?? null
      }
    }
  })

  app.get<{
    Querystring: {
      days?: string
      kind?: string
      action?: string
      q?: string
      before?: string
      limit?: string
    }
  }>('/messages', async (req, reply) => {
    if (unavailable(reply)) return
    if (!(await inboundTablesReady(db))) return { data: [], next: null }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    const q = db(INBOUND_TABLE)
      .orderBy('id', 'desc')
      .limit(limit + 1)
    // The list follows the summary's day window (design review 2).
    if (req.query.days != null && req.query.days !== '') {
      const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30)
      q.where('created_at', '>=', new Date(Date.now() - days * 86_400_000))
    }
    const kinds = list(req.query.kind, KINDS)
    if (kinds.length) q.whereIn('kind', kinds)
    const actions = list(req.query.action)
    if (actions.length) q.whereIn('action', actions)
    const before = Number(req.query.before)
    if (Number.isInteger(before) && before > 0) q.where('id', '<', before)
    const text = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : ''
    if (text) {
      // Wildcards are dropped rather than escaped (an ESCAPE clause reads differently per engine).
      const like = `%${text.toLowerCase().replace(/[\\%_]/g, '')}%`
      q.where((w) => {
        w.whereRaw('LOWER(from_address) LIKE ?', [like]).orWhereRaw('LOWER(subject) LIKE ?', [like])
      })
    }
    const rows = rowsOf(
      await q.select(
        'id',
        'received_at',
        'from_address',
        'subject',
        'kind',
        'mail_log_id',
        'action',
        'target',
        'result_ref',
        'refusal',
        'preview',
        'created_at'
      )
    )
    const page = rows.slice(0, limit)
    const now = Date.now()
    const previewSince = now - KEEP_PREVIEW_DAYS * 86_400_000
    const at = (v: unknown) => (v == null ? Number.NaN : new Date(v as string | Date).getTime())
    return {
      data: page.map(({ preview, ...r }) => ({
        ...r,
        // A row an earlier try left 'working' for long: it could not finish (the reader gave up
        // or is still retrying) — shown as such, never as in progress forever.
        action:
          r.action === 'working' && now - at(r.created_at) > STALE_WORKING_MS
            ? 'unfinished'
            : r.action,
        // The preview itself only through the logged route below (security review M3).
        has_preview:
          !!preview &&
          (r.action === 'refused' || r.action === 'would_refuse') &&
          at(r.created_at) >= previewSince
      })),
      next: rows.length > limit ? Number(page[page.length - 1]?.id) : null
    }
  })

  app.get<{ Params: { id: string } }>('/messages/:id/preview', async (req, reply) => {
    if (unavailable(reply)) return
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0 || !(await inboundTablesReady(db)))
      return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' })
    const row = (await db(INBOUND_TABLE)
      .where({ id })
      .first('id', 'action', 'preview', 'created_at', 'from_address')) as
      | Record<string, unknown>
      | undefined
    const fresh =
      row &&
      new Date(row.created_at as string | Date).getTime() >=
        Date.now() - KEEP_PREVIEW_DAYS * 86_400_000
    if (
      !row ||
      !row.preview ||
      !fresh ||
      !(row.action === 'refused' || row.action === 'would_refuse')
    )
      return reply
        .code(404)
        .send({ error: 'There is no preview for this message', code: 'NO_PREVIEW' })
    // Fails closed (re-review N3): no logged read, no words.
    const logged = await logActivity({
      action: 'inbound-mail-preview-read',
      user: req.user!.id,
      collection: INBOUND_TABLE,
      item: String(row.id),
      comment: 'Read what a refused email reply said (inbound mail)',
      req
    }).catch(() => null)
    if (logged == null)
      return reply.code(503).send({
        error:
          'Reading it could not be recorded in the activity log, so it stays hidden. Try again in a moment.',
        code: 'READ_NOT_RECORDED'
      })
    return { data: { id: Number(row.id), preview: String(row.preview) } }
  })

  app.get<{ Querystring: { status?: string } }>('/addresses', async (req, reply) => {
    if (unavailable(reply)) return
    const status =
      req.query.status === 'bad' || req.query.status === 'suppressed' ? req.query.status : undefined
    return { data: await listBouncedAddresses({ status }) }
  })

  app.post<{ Body: { address?: unknown } }>('/addresses/clear', async (req, reply) => {
    if (unavailable(reply) || ownSession(req, reply)) return
    const address =
      typeof req.body?.address === 'string' ? req.body.address.trim().toLowerCase() : ''
    if (!address.includes('@') || address.length > 320)
      return reply.code(400).send({ error: 'Pick an email address', code: 'BAD_ADDRESS' })
    const prev = await clearBouncedAddress(address, 'admin', req.user!.id)
    if (!prev)
      return reply.code(404).send({ error: 'That address is not marked', code: 'NOT_MARKED' })
    await logActivity({
      action: 'inbound-mail-clear',
      user: req.user!.id,
      collection: 'nivaro_mail_address_status',
      item: String(prev.id),
      comment: `Cleared bounced address (${prev.status})`,
      req
    }).catch(() => null)
    return { data: { cleared: true, was: prev.status } }
  })

  app.get('/settings', async (_req, reply) => {
    if (unavailable(reply)) return
    return { data: await inboundMailState() }
  })

  app.patch<{ Body: Record<string, unknown> }>('/settings', async (req, reply) => {
    if (unavailable(reply) || ownSession(req, reply)) return
    try {
      const next = await saveInboundSettings(req.body ?? {})
      await logActivity({
        action: 'inbound-mail-settings',
        user: req.user!.id,
        collection: 'nivaro_settings_overrides',
        comment: `Inbound mail: ${next.enabled ? 'on' : 'off'}, ${next.mode === 'live' ? 'live' : 'dry run'}`,
        req
      }).catch(() => null)
      return { data: next }
    } catch (err) {
      if (err instanceof InboundSettingsError)
        return reply
          .code(400)
          .send({ error: err.message, code: 'BAD_SETTINGS', fields: err.fields })
      throw err
    }
  })
}
