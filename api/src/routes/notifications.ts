import type { FastifyInstance } from 'fastify'
import { infoColumns, infoSelect } from '../db/dialect/users-ai-config.js'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { builtinAllowed } from '../services/bulk-actions.js'
import { getFields, getRelations } from '../services/collections.js'
import { NOTIFICATIONS_BROADCAST } from '../services/core-permissions/ai-comms-reports.js'
import { ForbiddenError, ItemNotFoundError, readOne } from '../services/items.js'
import { sendRawMail } from '../services/mail.js'
import { parseJsonSafe } from '../services/metric-alerts.js'
import { acknowledgeNotification } from '../services/notification-ack.js'
import {
  type ActedNotification,
  type ActedTally,
  actedFields,
  clampActedHours,
  emptyTally,
  loadRecipientActions,
  tallyInto,
  verdictFor
} from '../services/notification-acted.js'
import { bundleNotifications } from '../services/notification-bundles.js'
import {
  archiveReadOlderThan,
  autoCleanup,
  emptyTotals,
  noiseSuggestions,
  SUGGEST_WINDOW_DAYS,
  sanitizePrefs,
  tallyDecision
} from '../services/notification-center.js'
import {
  ACK_DONE_LIKE,
  ACK_PENDING_LIKE,
  ackPending,
  classifyNotification,
  decideDelivery,
  getNotifyPrefs,
  laneFromRow,
  NOTIFY_CATEGORIES,
  NOTIFY_CATEGORY_LABELS,
  type NotificationLane,
  type NotifyCategory,
  notifyUser,
  parseDelivery,
  parseDetail
} from '../services/notification-channels.js'
import { readMark } from '../services/notification-read-mark.js'
import { changedFields, pickSnapshotRevision } from '../services/notification-snapshot.js'
import {
  clearUntilChange,
  snoozeUntilChange,
  UNTIL_CHANGE
} from '../services/notification-snooze.js'
import {
  actionsFor,
  deriveTarget,
  describeTarget,
  parseStoredTarget,
  resolveTargetUrl
} from '../services/notification-target.js'
import { can } from '../services/permissions.js'
import { getLabels } from '../services/queues.js'
import {
  collectionWord,
  type RecordHeadline,
  recordHeadlines
} from '../services/record-headline.js'
import { canSeeRecord, visibleRecordIds } from '../services/sla-visibility.js'
import { scheduleSnoozeWake } from '../services/snooze-wake.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { seesAllRecords } from '../services/user-scopes.js'
import { announceNotificationsRead, movesNotificationState } from '../services/user-sync.js'

// Actual schema (migration 003 + renamed in 012):
// id INT, timestamp datetime, status varchar ('inbox'|'read'),
// recipient uuid FK→nivaro_users, sender uuid|null,
// subject varchar(255), message text|null, collection|null, item|null

function ackStateOf(raw: unknown): { ack: 'pending' | 'acked' | null; ack_at: string | null } {
  const d = parseDetail(raw)
  if (!d?.ack_required) return { ack: null, ack_at: null }
  return d.ack_at ? { ack: 'acked', ack_at: d.ack_at } : { ack: 'pending', ack_at: null }
}

function serialize(row: Record<string, unknown>) {
  // Stored target (written by notifyUser) or derived for legacy rows — the
  // client resolves it against ITS routes; `url` below is the server's answer
  // for the recipient's app, the fallback when the client has no route.
  const target =
    parseStoredTarget(row.target) ??
    deriveTarget({
      collection: row.collection as string | null,
      item: row.item as string | null,
      subject: row.subject as string | null
    })
  const category =
    (row.category as NotifyCategory | null) ?? classifyNotification(String(row.subject ?? ''))
  const actions = actionsFor(target, { category })
  const lane =
    (row.lane as NotificationLane | null) ??
    laneFromRow({
      subject: row.subject as string,
      category,
      kind: target?.kind ?? null,
      action: target?.action ?? null,
      actions
    })
  // Rows written before delivery tracking existed: the row IS the in-app
  // delivery, nothing else is known.
  const delivery = parseDelivery(row.delivery) ?? { inapp: { status: 'delivered' } }
  // #77 — every row explains itself. Rows written before `detail` existed
  // (or by writers that stamp none) fall back to the honest default: the
  // recipient's rules for the category are on.
  const detail = parseDetail(row.detail)
  const why = detail?.why ?? {
    kind: row.sender ? 'message' : 'rules',
    text: row.sender
      ? 'Sent to you directly.'
      : `Your notification rules for "${NOTIFY_CATEGORY_LABELS[category] ?? category}" are on.`,
    label: null,
    id: null
  }
  return {
    id: Number(row.id),
    user: row.recipient,
    title: row.subject,
    message: row.message,
    type: 'notification',
    read: row.status !== 'inbox',
    archived: row.status === 'archived',
    read_at: row.read_at ?? null,
    // #2365 — explicit acknowledgement requested by the sender.
    ack: detail?.ack_required
      ? { required: true, at: detail.ack_at ?? null, by: detail.ack_by ?? null }
      : null,
    // Someone handled what the row asked ("Approved by Beth"): notification-resolve.ts.
    resolved: detail?.resolved ?? null,
    // Several FYI updates on the record folded into this row (notification-fold.ts).
    fold_count: detail?.fold?.count ?? null,
    collection: (row.collection as string | null) ?? null,
    item: row.item != null && row.item !== '' ? String(row.item) : null,
    sender: row.sender ?? null,
    data: null,
    snoozed_until: row.snoozed_until ?? null,
    snooze_until_change: row.snooze_until_change === true || row.snooze_until_change === 1,
    // #1385 — the record's revision current when the row was written (NULL on
    // older rows; "as it was" falls back to the newest revision before the
    // timestamp).
    revision_id: row.revision_id != null ? Number(row.revision_id) : null,
    // #3078 — the stored "why did I get this" (GET /:id/why reads it); false = written before
    // reasons were recorded (or by a raw writer behind migration 514).
    reason_recorded: row.delivery_reason != null && row.delivery_reason !== '',
    created_at: (row.timestamp as Date | string | null) ?? null,
    target,
    kind: target?.kind ?? null,
    target_label: describeTarget(target),
    category,
    lane,
    delivery,
    detail: detail ? { ...detail, why: undefined } : null,
    why,
    actions,
    url: null as string | null
  }
}

/** Lane filter → SQL. `attention` = the two lanes the badge counts. A NULL
 *  lane (a row written by an old image) counts as needs-you, never silently
 *  FYI — under-counting the badge is the worse failure. */
function applyLane(query: ReturnType<typeof db>, lane: string | undefined) {
  if (!lane) return query
  if (lane === 'attention')
    return query.where((qb) => qb.whereIn('lane', ['critical', 'needs_you']).orWhereNull('lane'))
  if (lane === 'needs_you')
    return query.where((qb) => qb.where('lane', 'needs_you').orWhereNull('lane'))
  if (lane === 'critical' || lane === 'fyi') return query.where('lane', lane)
  return query
}

/** Unread counts per lane + the badge figure (critical + needs you). */
async function laneCounts(userId: string) {
  const rows = (await db('nivaro_notifications')
    .where({ recipient: userId, status: 'inbox' })
    .where((qb) => qb.whereNull('snoozed_until').orWhere('snoozed_until', '<=', new Date()))
    .select(db.raw("COALESCE(lane, 'needs_you') as lane"))
    .count({ count: '*' })
    .groupBy(db.raw("COALESCE(lane, 'needs_you')"))) as Array<{
    lane: string
    count: string | number
  }>
  const lanes = { critical: 0, needs_you: 0, fyi: 0 }
  for (const r of rows) {
    const k = r.lane as keyof typeof lanes
    if (k in lanes) lanes[k] += Number(r.count)
  }
  const unread = lanes.critical + lanes.needs_you + lanes.fyi
  return { unread, attention: lanes.critical + lanes.needs_you, lanes }
}

/** serialize + the URL for the app the caller runs in (`?app=`), else the
 *  recipient's preferred app. */
async function serializeFor(
  row: Record<string, unknown>,
  opts: { recipientUserId: string; app?: 'portal' | 'admin' }
) {
  const out = serialize(row)
  out.url = await resolveTargetUrl(out.target, opts).catch(() => null)
  return out
}

/** Sender names (uuid → display name) in one lookup — the rows carry the uuid only. */
async function senderNamesOf(rows: Array<Record<string, unknown>>): Promise<Map<string, string>> {
  const senderIds = [
    ...new Set(
      rows
        .map((r) => r.sender)
        .filter(Boolean)
        .map(String)
    )
  ]
  const senderNames = new Map<string, string>()
  if (senderIds.length > 0) {
    const users = (await db('nivaro_users')
      .whereIn('id', senderIds)
      .select('id', 'first_name', 'last_name', 'email')
      .catch(() => [])) as Array<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string | null
    }>
    for (const u of users)
      senderNames.set(
        String(u.id).toUpperCase(),
        `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || ''
      )
  }
  return senderNames
}

/** Pure: is this headline the bare "<Singular> #<id>" fallback (a row id —
 *  never shown to a person)? */
export function isBareHeadline(label: string, word: string, id: string): boolean {
  return label === `${word} #${id}` || label === id
}

/**
 * Army 6 M48 — every row about a record carries how a person names it: the
 * friendly id ("CR26-81410", "CM26INV-37423") as `record_label`, and the
 * collection's singular name as `record_collection_label` ("Workflow"). The
 * bell headed groups "WORKFLOWS · 372960" (the row id). The label resolves
 * only for collections the caller may read TODAY (the bundle rule); a record
 * nothing names gets no label (never its row id).
 */
async function recordLabelsFor(
  rows: Array<Record<string, unknown>>,
  user: Parameters<typeof can>[0]
): Promise<Map<string, { label: string | null; word: string }>> {
  const byCollection = new Map<string, Set<string>>()
  for (const r of rows) {
    const c = typeof r.collection === 'string' ? r.collection : ''
    const i = r.item != null && String(r.item) !== '' ? String(r.item) : ''
    if (!c || !i || /^(nivaro_|directus_|__)/i.test(c)) continue
    const set = byCollection.get(c) ?? new Set<string>()
    set.add(i)
    byCollection.set(c, set)
  }
  const out = new Map<string, { label: string | null; word: string }>()
  for (const [collection, items] of byCollection) {
    const word = await collectionWord(collection).catch(() => collection)
    const readable = await can(user, 'read', collection).catch(() => false)
    // Only records the caller can still see today (row filter, User Scopes):
    // a notification about a record since moved out of scope keeps the noun.
    const seen = readable
      ? await visibleRecordIds(user, collection, [...items]).catch(() => new Set<string>())
      : new Set<string>()
    const resolved = seen.size
      ? await recordHeadlines(collection, [...seen]).catch(() => new Map<string, RecordHeadline>())
      : new Map<string, RecordHeadline>()
    for (const id of items) {
      const h = resolved.get(id)
      const label = h && !isBareHeadline(h.label, h.collection_label, id) ? h.label : null
      out.set(`${collection}:${id}`, { label, word })
    }
  }
  return out
}

/** Rows as the list answers them: serializeFor + `sender_name` + the
 *  record's friendly name (GET / and GET /:id). */
async function listRows(
  rows: Array<Record<string, unknown>>,
  user: Parameters<typeof can>[0] & { id: string },
  app: 'portal' | 'admin' | undefined
) {
  const userId = user.id
  const [senderNames, labels] = await Promise.all([
    senderNamesOf(rows),
    recordLabelsFor(rows, user).catch(
      () => new Map<string, { label: string | null; word: string }>()
    )
  ])
  return Promise.all(
    rows.map(async (r) => {
      const named = labels.get(`${r.collection}:${r.item}`)
      return {
        ...(await serializeFor(r, { recipientUserId: userId, app })),
        sender_name: r.sender ? (senderNames.get(String(r.sender).toUpperCase()) ?? null) : null,
        record_label: named?.label ?? null,
        record_collection_label: named?.word ?? null
      }
    })
  )
}

type FilterQuery = {
  unread?: string
  status?: string
  search?: string
  collection?: string
  sender?: string
  snoozed?: string
  lane?: string
  category?: string
}

/** The notification center's row filter — one definition for the list and
 *  for "select everything matching" bulk actions (#2409). Archived rows
 *  (#2406) only show under status=archived. */
function notificationsFilter(userId: string, q: FilterQuery) {
  let query = db('nivaro_notifications').where({ recipient: userId })
  query = applyLane(query, q.lane)
  if (q.category && NOTIFY_CATEGORIES.includes(q.category as NotifyCategory))
    query = query.andWhere({ category: q.category })
  if (q.status === 'archived') query = query.andWhere({ status: 'archived' })
  else {
    query = query.whereNot('status', 'archived')
    if (q.status === 'inbox' || q.unread === 'true') query = query.andWhere({ status: 'inbox' })
    else if (q.status === 'read') query = query.andWhere({ status: 'read' })
  }
  // Snoozed rows hide from the normal views until they wake; ?snoozed=true
  // lists exactly the sleeping ones instead.
  if (q.snoozed === 'true') {
    query = query.where('snoozed_until', '>', new Date())
  } else {
    query = query.where((qb) =>
      qb.whereNull('snoozed_until').orWhere('snoozed_until', '<=', new Date())
    )
  }
  if (q.collection) query = query.andWhere({ collection: q.collection })
  if (q.sender) query = query.andWhere({ sender: q.sender })
  if (q.search) {
    const term = q.search.trim().slice(0, 200)
    const like = `%${term.replace(/[%_[]/g, (c) => `[${c}]`)}%`
    // Who sent it is part of what people remember ("the one from Dana"):
    // the sender's name matches too. Names only — never another column of
    // nivaro_users — and the recipient filter above keeps this to one inbox.
    query = query.where((qb) =>
      qb
        .where('subject', 'like', like)
        .orWhere('message', 'like', like)
        .orWhereIn(
          'sender',
          db('nivaro_users')
            .select('id')
            .where((u) =>
              u
                .where('first_name', 'like', like)
                .orWhere('last_name', 'like', like)
                .orWhereRaw("CONCAT(first_name, ' ', last_name) LIKE ?", [like])
            )
        )
    )
  }
  return query
}

/** Categories a non-admin may send a person in (everything else reads as a system notice). */
const PERSON_CATEGORIES = new Set<NotifyCategory>(['mentions', 'workflow', 'other'])
export function personCategory(c: NotifyCategory | undefined): NotifyCategory {
  return c && PERSON_CATEGORIES.has(c) ? c : 'other'
}

/** Direct notices one sender may send: 30 a minute, 200 an hour (per tenant). */
const DIRECT_NOTICE_LIMITS = [
  { windowMs: 60_000, max: 30 },
  { windowMs: 3_600_000, max: 200 }
]
const directNoticeLog = registerAppKeyed(new Map<string, number[]>())
export function directNoticeAllowed(senderId: string, now = Date.now()): boolean {
  const key = `${currentTenantKey()}:${String(senderId).toUpperCase()}`
  const longest = Math.max(...DIRECT_NOTICE_LIMITS.map((l) => l.windowMs))
  const sent = (directNoticeLog.get(key) ?? []).filter((t) => now - t < longest)
  const over = DIRECT_NOTICE_LIMITS.some(
    (l) => sent.filter((t) => now - t < l.windowMs).length >= l.max
  )
  if (!over) sent.push(now)
  directNoticeLog.set(key, sent)
  if (directNoticeLog.size > 5000) {
    for (const [k, v] of directNoticeLog)
      if (!v.some((t) => now - t < longest)) directNoticeLog.delete(k)
  }
  return !over
}

export async function notificationsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAuth)
  // Reading, archiving, snoozing or deleting here moves the person's unread state: their other
  // tabs and devices hear it at once (user room) instead of on their next poll (#2383).
  app.addHook('onResponse', async (req, reply) => {
    if (reply.statusCode >= 300 || !req.user) return
    const tail = req.url.replace(/^.*?\/notifications/, '') || '/'
    if (movesNotificationState(req.method, tail)) announceNotificationsRead(req.user.id)
  })

  // GET /?page=&limit=&status=all|inbox|read (legacy ?unread=true still honored)
  app.get('/', async (req, reply) => {
    const userId = req.user!.id
    const q = req.query as { unread?: string; page?: string; limit?: string; status?: string }

    const page = Math.max(1, Number(q.page) || 1)
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50))

    const filtered = () => notificationsFilter(userId, req.query as FilterQuery)
    void autoCleanup(userId)

    const countRow = await filtered().count<{ count: string | number }>({ count: '*' }).first()
    const total = Number(countRow?.count ?? 0)

    const rows = await filtered()
      .orderBy('timestamp', 'desc')
      .offset((page - 1) * limit)
      .limit(limit)
      .select('*')

    const appQ = (req.query as { app?: string }).app
    const app = appQ === 'portal' || appQ === 'admin' ? appQ : undefined
    const data = await listRows(rows as Array<Record<string, unknown>>, req.user!, app)
    // #1256 — `bundle=record`: rows of this page that name the same record
    // fold into one entry (label = the record's friendly id, lane = the most
    // urgent of its rows); bundled rows leave `data`. The page's `total` and
    // the lane counts are untouched — a bundle is a presentation of rows, not
    // fewer of them.
    if ((req.query as { bundle?: string }).bundle === 'record') {
      const { rows: singles, bundles } = bundleNotifications(data)
      const byCollection = new Map<string, Set<string>>()
      for (const b of bundles) {
        const set = byCollection.get(b.collection) ?? new Set<string>()
        set.add(b.item)
        byCollection.set(b.collection, set)
      }
      // The headline is never a bare id: friendly id → display label → the
      // trash snapshot of a record deleted since (flagged, no Open link —
      // the record page would 404) → "<Singular> #<id>".
      // Resolved only for collections the caller may read TODAY: a subscriber
      // whose access was revoked since keeps their old rows, but learns
      // nothing new about the record (not its label, not whether it still
      // exists) — the headline stays the bare collection word + id.
      const headlines = new Map<string, RecordHeadline>()
      for (const [collection, items] of byCollection) {
        if (!(await can(req.user!, 'read', collection).catch(() => false))) continue
        const resolved = await recordHeadlines(collection, [...items]).catch(
          () => new Map<string, RecordHeadline>()
        )
        for (const [id, h] of resolved) headlines.set(`${collection}:${id}`, h)
      }
      for (const b of bundles) {
        const h = headlines.get(`${b.collection}:${b.item}`)
        b.label = h?.label ?? b.item
        b.deleted = h?.deleted ?? false
        b.collection_label = h?.collection_label ?? null
        b.url = b.deleted
          ? null
          : await resolveTargetUrl(
              { kind: 'record', collection: b.collection, id: b.item },
              { recipientUserId: userId, app }
            ).catch(() => null)
      }
      return reply.send({ data: singles, bundles, total, page, limit })
    }
    // #2365 — acknowledgement-required rows stay pinned until acknowledged,
    // whatever page or filter the person is on.
    const pinned =
      page === 1 && q.status !== 'archived'
        ? await listRows(
            (
              (await db('nivaro_notifications')
                .where({ recipient: userId })
                .whereNot('status', 'archived')
                .where('detail', 'like', ACK_PENDING_LIKE)
                .whereNot('detail', 'like', ACK_DONE_LIKE)
                .orderBy('timestamp', 'desc')
                .limit(20)
                .select('*')) as Array<Record<string, unknown>>
            ).filter((r) => ackPending(r.detail)),
            req.user!,
            app
          )
        : []
    return reply.send({ data, pinned, total, page, limit })
  })

  /**
   * One of the caller's own notifications, shaped exactly like a row of GET / (the phone app
   * opens the notification a push named by id). Anyone else's id, or an unknown one → 404.
   */
  app.get('/:id', async (req, reply) => {
    const userId = req.user!.id
    const raw = (req.params as { id: string }).id
    // An int column: anything past int32 can name no row (and would be a driver error).
    const nid = /^\d{1,10}$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isSafeInteger(nid) || nid > 2_147_483_647)
      return reply.code(404).send({ error: 'Notification not found' })
    const row = (await db('nivaro_notifications').where({ id: nid, recipient: userId }).first()) as
      | Record<string, unknown>
      | undefined
    if (!row) return reply.code(404).send({ error: 'Notification not found' })
    const appQ = (req.query as { app?: string }).app
    const app = appQ === 'portal' || appQ === 'admin' ? appQ : undefined
    const [data] = await listRows([row], req.user!, app)
    return reply.send({ data })
  })

  /**
   * #1385 — what the record looked like when this notification was sent:
   * the stamped revision's snapshot (else the newest revision before the
   * row's timestamp) beside the record as the caller may read it NOW, with
   * the fields that moved since. Own rows only; the current read goes
   * through readOne so RBAC / row filters / scopes apply — a record the
   * caller can no longer open answers 403/404, never a snapshot of it.
   */
  app.get('/:id/as-it-was', async (req, reply) => {
    const userId = req.user!.id
    const nid = Number((req.params as { id: string }).id)
    if (!Number.isFinite(nid)) return reply.code(400).send({ error: 'Bad notification id' })
    const row = (await db('nivaro_notifications').where({ id: nid, recipient: userId }).first()) as
      | Record<string, unknown>
      | undefined
    if (!row) return reply.code(404).send({ error: 'Notification not found' })
    const target =
      parseStoredTarget(row.target) ??
      deriveTarget({
        collection: row.collection as string | null,
        item: row.item as string | null,
        subject: row.subject as string | null
      })
    const collection = target?.collection ?? (row.collection as string | null)
    const item = target?.id != null ? String(target.id) : (row.item as string | null)
    if (!collection || !item || /^(nivaro|directus)_/i.test(collection)) {
      return reply.code(400).send({ error: 'This notification is not about a record' })
    }
    let current: Record<string, unknown>
    try {
      current = (await readOne(
        req.user!,
        collection,
        item,
        req.workspaceId ?? undefined
      )) as Record<string, unknown>
    } catch (err) {
      if (err instanceof ForbiddenError) return reply.code(403).send({ error: 'Forbidden' })
      if (err instanceof ItemNotFoundError)
        return reply.code(404).send({ error: 'Record not found' })
      throw err
    }
    // readOne answers null (not a throw) for a row the caller cannot see or
    // that is gone — the snapshot is withheld with it.
    if (!current) return reply.code(404).send({ error: 'Record not found' })
    const revisionIdRaw = row.revision_id
    const snapshot = await pickSnapshotRevision({
      collection,
      item,
      revisionId: revisionIdRaw != null && revisionIdRaw !== '' ? Number(revisionIdRaw) : null,
      before: (row.timestamp as Date | string | null) ?? null
    })
    // Field metadata the sheet renders with: scalar + M2O fields the caller
    // can see on the current row (aliases, hidden and system columns left
    // out). A snapshot key the current row lacks is withheld — the current
    // read is the permission boundary.
    const [fields, relations] = await Promise.all([
      getFields(collection).catch(() => []),
      getRelations(collection).catch(() => [])
    ])
    const aliasNames = new Set(
      relations
        .filter((r) => r.one_collection === collection && r.one_field)
        .map((r) => String(r.one_field))
    )
    const m2oTarget = new Map<string, string>()
    for (const r of relations) {
      if (r.many_collection === collection && r.one_collection && !r.junction_field)
        m2oTarget.set(r.many_field, r.one_collection)
    }
    const isAlias = (f: (typeof fields)[number]) =>
      f.type === 'alias' ||
      aliasNames.has(f.field) ||
      /m2m|o2m|m2a|list-/.test(String(f.interface ?? '')) ||
      (f.special ?? []).some((s) => /^(m2m|o2m|m2a|alias)$/.test(s))
    const describe = fields
      .filter((f) => f.field !== 'id' && !f.hidden && !isAlias(f) && f.field in current)
      .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
      .map((f) => ({
        field: f.field,
        label: (f as unknown as { label?: string | null }).label ?? null,
        type: f.type ?? null,
        interface: f.interface ?? null,
        format: ((f.options ?? {}) as { format?: string }).format ?? null,
        m2o: m2oTarget.get(f.field) ?? null
      }))
    const allowed = new Set(describe.map((f) => f.field))
    const currentOut: Record<string, unknown> = {}
    const snapshotOut: Record<string, unknown> | null = snapshot ? {} : null
    for (const key of allowed) {
      currentOut[key] = current[key]
      if (snapshotOut && snapshot) snapshotOut[key] = snapshot.data[key]
    }
    // M2O labels for both sides in one batched read per target collection.
    const wanted = new Map<string, Set<string>>()
    for (const f of describe) {
      if (!f.m2o) continue
      for (const v of [currentOut[f.field], snapshotOut?.[f.field]]) {
        if (v == null || v === '' || typeof v === 'object') continue
        const set = wanted.get(f.m2o) ?? new Set<string>()
        set.add(String(v))
        wanted.set(f.m2o, set)
      }
    }
    const resolved: Record<string, string> =
      wanted.size > 0 ? await getLabels(wanted).catch(() => ({}) as Record<string, string>) : {}
    const labels: Record<string, { snapshot: string | null; current: string | null }> = {}
    for (const f of describe) {
      if (!f.m2o) continue
      const pick = (v: unknown) =>
        v == null || v === '' || typeof v === 'object'
          ? null
          : (resolved[`${f.m2o}:${String(v)}`] ?? null)
      labels[f.field] = {
        snapshot: pick(snapshotOut?.[f.field]),
        current: pick(currentOut[f.field])
      }
    }
    return reply.send({
      data: {
        collection,
        item,
        revision_id: snapshot?.revision_id ?? null,
        at: snapshot?.at ?? (snapshot ? row.timestamp : null),
        notified_at: row.timestamp ?? null,
        snapshot: snapshotOut,
        current: currentOut,
        changed_fields: snapshotOut ? changedFields(snapshotOut, currentOut) : [],
        fields: describe,
        labels
      }
    })
  })

  // Unread count + lane split. `attention` is what the badge shows: Critical
  // and Needs-you rows; FYI rows sit in the inbox without pulling the eye.
  app.get('/count', async (req, reply) => reply.send(await laneCounts(req.user!.id)))

  /** #64 — read receipts for what the CALLER sent. One "send" = the rows
   *  sharing a subject within the same minute (message-stakeholders, a
   *  broadcast, a direct message fan out one row per recipient); each
   *  recipient's read state rides along. Critical sends by default — that is
   *  where "did they see it?" matters — `?lane=all` for everything. */
  app.get('/sent', async (req, reply) => {
    const userId = req.user!.id
    const q = req.query as { lane?: string; limit?: string }
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50))
    let query = db('nivaro_notifications').where({ sender: userId })
    if (q.lane !== 'all') query = query.where('lane', 'critical')
    const rows = (await query
      .orderBy('timestamp', 'desc')
      .limit(2000)
      .select(
        'id',
        'subject',
        'message',
        'timestamp',
        'lane',
        'category',
        'collection',
        'item',
        'recipient',
        'status',
        'read_at',
        'detail'
      )) as Array<Record<string, unknown>>
    type Group = {
      key: string
      subject: string
      message: string | null
      created_at: unknown
      lane: string | null
      category: string | null
      collection: string | null
      item: string | null
      recipients: Array<{
        id: string
        name: string
        read: boolean
        read_at: unknown
        ack: 'pending' | 'acked' | null
        ack_at: string | null
      }>
    }
    const groups = new Map<string, Group>()
    for (const r of rows) {
      const minute = new Date(r.timestamp as string).toISOString().slice(0, 16)
      const key = `${String(r.subject)}|${minute}`
      let g = groups.get(key)
      if (!g) {
        if (groups.size >= limit) continue
        g = {
          key,
          subject: String(r.subject),
          message: (r.message as string | null) ?? null,
          created_at: r.timestamp,
          lane: (r.lane as string | null) ?? null,
          category: (r.category as string | null) ?? null,
          collection: (r.collection as string | null) ?? null,
          item: (r.item as string | null) ?? null,
          recipients: []
        }
        groups.set(key, g)
      }
      g.recipients.push({
        id: String(r.recipient),
        name: '',
        read: r.status !== 'inbox',
        read_at: r.read_at ?? null,
        ...ackStateOf(r.detail)
      })
    }
    const ids = [...new Set([...groups.values()].flatMap((g) => g.recipients.map((x) => x.id)))]
    const names = new Map<string, string>()
    if (ids.length > 0) {
      const users = (await db('nivaro_users')
        .whereIn('id', ids)
        .select('id', 'first_name', 'last_name', 'email')
        .catch(() => [])) as Array<Record<string, unknown>>
      for (const u of users)
        names.set(
          String(u.id).toUpperCase(),
          `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || String(u.email ?? '')
        )
    }
    const data = [...groups.values()].map((g) => ({
      ...g,
      recipients: g.recipients
        .map((x) => ({ ...x, name: names.get(x.id.toUpperCase()) ?? x.id }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      read_count: g.recipients.filter((x) => x.read).length,
      ack_required: g.recipients.some((x) => x.ack != null),
      ack_count: g.recipients.filter((x) => x.ack === 'acked').length,
      total: g.recipients.length
    }))
    return reply.send({ data })
  })

  // POST / — user-to-user notification (chat @mentions etc.). Sender is always
  // the authenticated user; rides notifyUser so socket + web push fire too.
  app.post('/', async (req, reply) => {
    const body = (req.body ?? {}) as {
      recipient?: string
      subject?: string
      message?: string
      collection?: string
      item?: string
      category?: string
    }
    if (!body.recipient || !body.subject?.trim()) {
      return reply.code(400).send({ error: 'recipient and subject are required' })
    }
    if (!req.isAdmin && !directNoticeAllowed(req.user!.id)) {
      return reply.code(429).send({ error: 'Too many notifications sent — try again later' })
    }
    const target = await db('nivaro_users')
      .where({ id: body.recipient, status: 'active' })
      .first('id')
    if (!target) return reply.code(404).send({ error: 'Recipient not found' })

    // A person's notice must not pass for a system one: anyone but an admin
    // sends in a person-to-person category, and links only a record they can see.
    const category = NOTIFY_CATEGORIES.find((c) => c === body.category)
    const linked =
      !!body.collection &&
      body.item != null &&
      (req.isAdmin || (await canSeeRecord(req.user!, String(body.collection), String(body.item))))
    await notifyUser(app, String(target.id), {
      subject: body.subject.trim().slice(0, 255),
      message: (body.message ?? '').slice(0, 500),
      sender: req.user!.id,
      collection: linked ? body.collection : undefined,
      item: linked ? body.item : undefined,
      category: req.isAdmin
        ? category
        : personCategory(category ?? classifyNotification(body.subject.trim()))
    })
    return reply.code(201).send({ ok: true })
  })

  // POST /bulk — admin broadcast to a scope-dimension audience:
  // recipients = users whose RESTRICT-mode scope
  // for `dimension` intersects `values`, plus any explicit user_ids. Email
  // rides sendRawMail (mail test mode applies); in-app rides notifyUser.
  // Special permission `core.notifications.broadcast` opens it to a non-admin, who sends plain
  // text only (their `html` is ignored: no hand-written markup in a branded email).
  app.post(
    '/bulk',
    { preHandler: requireAdminOrPermission(NOTIFICATIONS_BROADCAST) },
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        subject?: string
        message?: string
        html?: string
        dimension?: string
        values?: Array<string | number>
        user_ids?: string[]
        channels?: { inapp?: boolean; email?: boolean }
      }
      if (!req.isAdmin) body.html = undefined
      if (!body.subject?.trim()) return reply.code(400).send({ error: 'subject is required' })
      if (!body.message?.trim() && !body.html?.trim()) {
        return reply.code(400).send({ error: 'message or html is required' })
      }
      const channels = { inapp: true, email: true, ...(body.channels ?? {}) }

      const recipientIds = new Set<string>((body.user_ids ?? []).map((u) => String(u)))
      if (body.dimension && body.values?.length) {
        const wanted = new Set(body.values.map(String))
        const rows = (await db('nivaro_user_scopes')
          .where({ dimension: body.dimension, mode: 'restrict' })
          .select('user', 'values')) as Array<{ user: string; values: string | null }>
        for (const row of rows) {
          const vals = parseJsonSafe<Array<string | number>>(row.values) ?? []
          if (vals.some((v) => wanted.has(String(v)))) recipientIds.add(String(row.user))
        }
      }
      if (recipientIds.size === 0) {
        return reply.code(400).send({ error: 'No recipients matched the selected audience' })
      }

      const users = (await db('nivaro_users')
        .whereIn('id', [...recipientIds])
        .where({ status: 'active', is_redacted: false })
        .select('id', 'email')) as Array<{ id: string; email: string | null }>
      if (users.length === 0) {
        return reply.code(400).send({ error: 'No active recipients matched' })
      }

      const subject = body.subject.trim().slice(0, 255)
      const text = (body.message ?? '').trim()
      const html =
        body.html?.trim() ||
        `<p style="margin:0 0 12px;white-space:pre-wrap;">${text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')}</p>`

      let emailed = 0
      for (const u of users) {
        if (channels.inapp) {
          await notifyUser(app, u.id, {
            subject,
            message: text.slice(0, 500) || subject,
            sender: req.user!.id
          }).catch(() => undefined)
        }
        if (channels.email && u.email) {
          await sendRawMail({
            to: u.email,
            subject,
            html,
            // No retry of its own: a temporary SMTP failure resends by itself (536).
            autoRetry: true
          })
            .then(() => {
              emailed++
            })
            .catch(() => undefined)
        }
      }

      await logActivity({
        action: 'bulk-message',
        user: req.user!.id,
        collection: 'nivaro_notifications',
        comment: `${subject} → ${users.length} recipient(s)`,
        req
      })
      return reply.send({ data: { recipients: users.length, emails_sent: emailed } })
    }
  )

  /**
   * Message the stakeholders of a record selection (#51): resolves current
   * pipeline owners and/or record creators for the picked ids, dedupes across
   * records, and delivers in-app (+ optional email, mail-test-mode safe).
   * Gated on read permission for the collection — you can only message about
   * records you could open yourself. Sender is excluded from the audience.
   */
  app.post('/message-stakeholders', { preHandler: requireAuth }, async (req, reply) => {
    const b = req.body as {
      collection?: string
      ids?: Array<string | number>
      subject?: string
      message?: string
      include?: { owners?: boolean; creators?: boolean }
      email?: boolean
      preview?: boolean
    }
    const collection = String(b.collection ?? '')
    let ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter(Boolean).slice(0, 200)
    const subject = String(b.subject ?? '').trim()
    const message = String(b.message ?? '').trim()
    if (collection && !(await builtinAllowed(collection, 'message', req)))
      return reply.code(403).send({ error: 'Messaging stakeholders is not available to you here' })
    if (!/^[A-Za-z0-9_]+$/.test(collection) || /^nivaro_/i.test(collection)) {
      return reply.code(400).send({ error: 'Invalid collection' })
    }
    if (ids.length === 0) return reply.code(400).send({ error: 'ids is required' })
    if (!b.preview && (!subject || !message)) {
      return reply.code(400).send({ error: 'subject and message are required' })
    }
    const { can } = await import('../services/permissions.js')
    if (!req.isAdmin && !(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    // Only records the sender can see: a hidden id names nobody. A restricted
    // administrator is held to their User Scope like anyone.
    if (!(await seesAllRecords(req.isAdmin, req.user))) {
      const seen = await visibleRecordIds(req.user!, collection, ids)
      ids = ids.filter((id) => seen.has(id))
      if (ids.length === 0) return reply.code(404).send({ error: 'No such records' })
    }

    const wantOwners = b.include?.owners !== false
    const wantCreators = b.include?.creators !== false
    const audience = new Set<string>()

    if (wantOwners) {
      const instances = (await db('nivaro_workflow_instances')
        .where({ collection })
        .whereIn('item', ids)
        .whereNull('completed_at')
        .select('id', 'item', 'current_state', 'collection')) as Array<Record<string, unknown>>
      if (instances.length > 0) {
        const { resolveStateOwnersBatch } = await import('../services/pipeline-engine.js')
        const ownersByKey = await resolveStateOwnersBatch(
          instances.map((i) => ({
            key: String(i.item),
            stateId: String(i.current_state),
            instanceId: String(i.id),
            collection,
            itemId: String(i.item)
          }))
        )
        for (const owners of ownersByKey.values()) {
          for (const o of owners as Array<{ id: unknown }>) audience.add(String(o.id))
        }
      }
    }
    if (wantCreators) {
      // Creator column varies by collection (workflows: creator; most others:
      // user_created) — take whichever physically exists.
      const cols = (await infoColumns(db)
        .where({ table_name: collection })
        .whereIn('column_name', ['user_created', 'creator'])
        .select(infoSelect(db, 'column_name'))) as Array<{ column_name: string }>
      for (const c of cols) {
        const rows = (await db(collection)
          .whereIn('id', ids)
          .whereNotNull(c.column_name)
          .distinct(c.column_name)) as Array<Record<string, unknown>>
        for (const r of rows) audience.add(String(r[c.column_name]))
      }
    }
    audience.delete(String(req.user!.id))

    const users = audience.size
      ? ((await db('nivaro_users')
          .whereIn('id', [...audience])
          .where('is_redacted', 0)
          .where((qb) => qb.whereNull('status').orWhereNot('status', 'suspended'))
          .select('id', 'first_name', 'last_name', 'email')) as Array<{
          id: string
          first_name: string | null
          last_name: string | null
          email: string | null
        }>)
      : []

    if (b.preview) {
      return {
        data: {
          count: users.length,
          users: users
            .map((u) => ({
              id: u.id,
              name: `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email
            }))
            .sort((a, z) => String(a.name).localeCompare(String(z.name)))
        }
      }
    }

    let sent = 0
    for (const u of users) {
      await notifyUser(app, u.id, {
        subject,
        message,
        sender: req.user!.id,
        collection,
        item: ids.length === 1 ? ids[0] : null
      }).catch(() => {})
      if (b.email && u.email) {
        await sendRawMail({
          // No retry of its own: a temporary SMTP failure resends by itself (536).
          autoRetry: true,
          to: u.email,
          subject,
          html: `<p>${message.replace(/</g, '&lt;').replace(/\n/g, '<br/>')}</p><p style="color:#64748b;font-size:12px">Sent about ${ids.length} ${collection} record(s).</p>`
        }).catch(() => {})
      }
      sent++
    }
    await logActivity({
      action: 'message-stakeholders',
      user: req.user?.id,
      collection,
      comment: `${sent} recipient(s) across ${ids.length} record(s): ${subject}`.slice(0, 300),
      req
    })
    return { data: { sent, records: ids.length } }
  })

  /** Snooze: hide from the inbox until `until`, then resurface UNREAD. Own
   *  rows only. `until: null` unsnoozes immediately. */
  // Record mute (#401): own-row toggle — GET reports state, POST toggles.
  app.get('/mutes/:collection/:item', async (req, reply) => {
    const { collection, item } = req.params as { collection: string; item: string }
    const row = await db('nivaro_notification_mutes')
      .where({ user: req.user!.id, collection, item })
      .first('id')
    return reply.send({ data: { muted: !!row } })
  })
  app.post('/mutes/:collection/:item/toggle', async (req, reply) => {
    const { collection, item } = req.params as { collection: string; item: string }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) || /^nivaro_/i.test(collection)) {
      return reply.code(400).send({ error: 'Invalid collection' })
    }
    const existing = await db('nivaro_notification_mutes')
      .where({ user: req.user!.id, collection, item })
      .first('id')
    if (existing) {
      await db('nivaro_notification_mutes').where({ id: existing.id }).del()
      return reply.send({ data: { muted: false } })
    }
    try {
      await db('nivaro_notification_mutes').insert({
        user: req.user!.id,
        collection,
        item,
        created_at: new Date()
      })
    } catch {
      // unique race — the mute exists, which is the requested state
    }
    return reply.send({ data: { muted: true } })
  })

  app.post('/:id/snooze', async (req, reply) => {
    const b = req.body as { until?: string | null; until_change?: boolean }
    const nid = (req.params as { id: string }).id
    // #647: sleep until the record it names moves (a field write or a state
    // change by someone else), not until a time.
    if (b.until_change === true) {
      const r = await snoozeUntilChange(nid, req.user!.id)
      if (r === 'not-found') return reply.code(404).send({ error: 'Notification not found' })
      if (r === 'no-record')
        return reply.code(400).send({ error: 'This notification is not about a record' })
      if (r === 'unsupported')
        return reply.code(409).send({ error: 'This database has not run migration 380 yet' })
      return { data: { snoozed_until: UNTIL_CHANGE, snooze_until_change: true } }
    }
    await clearUntilChange(nid, req.user!.id)
    const until = b.until == null ? null : new Date(String(b.until))
    if (until !== null && (Number.isNaN(until.getTime()) || until <= new Date())) {
      return reply.code(400).send({ error: 'until must be a future timestamp (or null to wake)' })
    }
    const updated = await db('nivaro_notifications')
      .where({ id: req.params && (req.params as { id: string }).id, recipient: req.user!.id })
      .update({ snoozed_until: until, status: 'inbox' })
    if (updated === 0) return reply.code(404).send({ error: 'Notification not found' })
    // Realtime gaps 2026-11-17 (minor): the person's tabs hear the snooze end.
    scheduleSnoozeWake(req.user!.id, until)
    return { data: { snoozed_until: until } }
  })

  app.post('/:id/read', async (req, reply) => {
    const userId = req.user!.id
    const { id } = req.params as { id: string }
    const updated = await db('nivaro_notifications')
      .where({ id: Number(id), recipient: userId })
      .update(readMark(req))
    if (!updated) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'notification-read',
      user: userId,
      collection: 'nivaro_notifications',
      item: String(id),
      req
    })
    return reply.send({ data: { id: Number(id), read: true } })
  })

  async function markAllRead(userId: string, req?: unknown) {
    return db('nivaro_notifications')
      .where({ recipient: userId, status: 'inbox' })
      .update(readMark(req))
  }

  app.post('/read-all', async (req, reply) => {
    const updated = await markAllRead(req.user!.id, req)
    await logActivity({
      action: 'update',
      user: req.user!.id,
      collection: 'nivaro_notifications',
      comment: 'mark-all-read',
      req
    })
    return reply.send({ data: { updated } })
  })

  // Batch mark-read — the bell's per-record groups mark several rows in one
  // call. Own rows only; foreign ids are silently ignored by the WHERE.
  app.post<{ Body: { ids?: Array<string | number> } }>('/mark-read', async (req, reply) => {
    const ids = (req.body?.ids ?? []).filter((i) => i != null).slice(0, 200)
    if (ids.length === 0) return reply.send({ data: { updated: 0 } })
    const updated = await db('nivaro_notifications')
      .whereIn('id', ids)
      .where({ recipient: req.user!.id, status: 'inbox' })
      .update(readMark(req))
    // Consistency with the sibling read endpoints, which all log.
    if (updated > 0) {
      void logActivity({
        action: 'notification-read',
        user: req.user!.id,
        collection: 'nivaro_notifications',
        comment: `batch mark-read (${updated})`,
        req
      })
    }
    return reply.send({ data: { updated } })
  })

  // Alias for the notifications center UI
  app.post('/mark-all-read', async (req, reply) => {
    const updated = await markAllRead(req.user!.id, req)
    await logActivity({
      action: 'update',
      user: req.user!.id,
      collection: 'nivaro_notifications',
      comment: 'mark-all-read',
      req
    })
    return reply.send({ data: { updated } })
  })

  // GET /unread-count — alias of /count for the notifications center UI
  app.get('/unread-count', async (req, reply) => reply.send(await laneCounts(req.user!.id)))

  /**
   * Sender analytics (admin): where the noise comes from and whether it is
   * read. Category / kind / sender / collection rollups over the window,
   * read rate + time-to-read (read_at, stamped since delivery tracking), a
   * daily series, per-channel delivery outcomes, and mutes — the "stop
   * telling me about this" signal — per collection against what was sent.
   */
  app.get('/analytics', { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as { days?: string; acted_hours?: string }
    const days = Math.min(365, Math.max(1, Number(q.days) || 30))
    const actedHours = clampActedHours(q.acted_hours)
    const since = new Date(Date.now() - days * 86_400_000)
    const rows = (await db('nivaro_notifications')
      .where('timestamp', '>=', since)
      .orderBy('timestamp', 'desc')
      .limit(20_000)
      .select(
        'id',
        'timestamp',
        'status',
        'read_at',
        'recipient',
        'sender',
        'subject',
        'collection',
        'kind',
        'category',
        'lane',
        'delivery',
        'item',
        'target'
      )) as Array<Record<string, unknown>>

    // #1079 — acted: the recipient transitioned / commented / completed a task
    // on the notification's record within `actedHours` of the send.
    const actedNotifs = rows as unknown as ActedNotification[]
    const actions = await loadRecipientActions(actedNotifs, since).catch(
      () => new Map<string, number[]>()
    )
    const actedNow = Date.now()
    const actedCategory = new Map<string, ActedTally>()
    const actedKind = new Map<string, ActedTally>()
    const actedSender = new Map<string, ActedTally>()
    const actedLane = new Map<string, ActedTally>()
    const actedAll = emptyTally()

    const bump = <K extends string>(
      m: Map<K, { sent: number; read: number; ttr: number[] }>,
      key: K,
      r: Record<string, unknown>
    ) => {
      const cur = m.get(key) ?? { sent: 0, read: 0, ttr: [] }
      cur.sent++
      if (r.status !== 'inbox') cur.read++
      if (r.read_at && r.timestamp) {
        const mins =
          (new Date(r.read_at as string).getTime() - new Date(r.timestamp as string).getTime()) /
          60_000
        if (Number.isFinite(mins) && mins >= 0) cur.ttr.push(mins)
      }
      m.set(key, cur)
    }
    const byCategory = new Map<string, { sent: number; read: number; ttr: number[] }>()
    const byKind = new Map<string, { sent: number; read: number; ttr: number[] }>()
    const bySender = new Map<string, { sent: number; read: number; ttr: number[] }>()
    const byCollection = new Map<string, { sent: number; read: number; ttr: number[] }>()
    const byLane = new Map<string, { sent: number; read: number; ttr: number[] }>()
    const byDay = new Map<string, { sent: number; read: number }>()
    const channels = {
      inapp: { delivered: 0, skipped: 0 },
      push: { sent: 0, no_subscription: 0, skipped: 0, failed: 0 },
      email: {
        sent: 0,
        deferred: 0,
        dropped: 0,
        failed: 0,
        off: 0,
        no_address: 0,
        not_requested: 0
      },
      sms: { sent: 0, failed: 0, skipped: 0, not_requested: 0 }
    }
    const allTtr: number[] = []
    let readTotal = 0
    for (const r of rows) {
      const category =
        (r.category as string | null) ?? classifyNotification(String(r.subject ?? ''))
      bump(byCategory, category, r)
      bump(byKind, (r.kind as string | null) ?? 'record', r)
      bump(bySender, (r.sender as string | null) ?? '__system__', r)
      bump(byCollection, (r.collection as string | null) ?? '(none)', r)
      bump(byLane, (r.lane as string | null) ?? 'fyi', r)
      {
        const verdict = verdictFor(r as unknown as ActedNotification, actions, actedHours, actedNow)
        const read = r.status !== 'inbox'
        tallyInto(actedCategory, category, verdict, read)
        tallyInto(actedKind, (r.kind as string | null) ?? 'record', verdict, read)
        tallyInto(actedSender, (r.sender as string | null) ?? '__system__', verdict, read)
        tallyInto(actedLane, (r.lane as string | null) ?? 'fyi', verdict, read)
        if (verdict.eligible) {
          actedAll.eligible++
          if (verdict.acted) actedAll.acted++
          else if (read) actedAll.read_ignored++
        }
      }
      const day = new Date(r.timestamp as string).toISOString().slice(0, 10)
      const d = byDay.get(day) ?? { sent: 0, read: 0 }
      d.sent++
      if (r.status !== 'inbox') {
        d.read++
        readTotal++
      }
      byDay.set(day, d)
      if (r.read_at && r.timestamp) {
        const mins =
          (new Date(r.read_at as string).getTime() - new Date(r.timestamp as string).getTime()) /
          60_000
        if (Number.isFinite(mins) && mins >= 0) allTtr.push(mins)
      }
      const dv = parseDelivery(r.delivery)
      if (dv) {
        const bucket = (obj: Record<string, number>, k: string | undefined) => {
          if (k && k in obj) obj[k]++
        }
        bucket(channels.inapp as Record<string, number>, dv.inapp?.status)
        bucket(channels.push as Record<string, number>, dv.push?.status)
        bucket(channels.email as Record<string, number>, dv.email?.status)
        bucket(channels.sms as Record<string, number>, dv.sms?.status)
      }
    }
    const median = (xs: number[]) => {
      if (xs.length === 0) return null
      const s = [...xs].sort((a, b) => a - b)
      return s[Math.floor(s.length / 2)]
    }
    const roll = (
      m: Map<string, { sent: number; read: number; ttr: number[] }>,
      acted?: Map<string, ActedTally>
    ) =>
      [...m.entries()]
        .map(([key, v]) => ({
          key,
          sent: v.sent,
          read: v.read,
          read_rate: v.sent ? v.read / v.sent : 0,
          median_minutes_to_read: median(v.ttr),
          ...(acted ? actedFields(acted.get(key)) : {})
        }))
        .sort((a, b) => b.sent - a.sent)

    // Senders: resolve names for the top rows (null sender = the system).
    const senders = roll(bySender, actedSender).slice(0, 15)
    const senderIds = senders.map((s) => s.key).filter((k) => k !== '__system__')
    const names = new Map<string, string>()
    if (senderIds.length > 0) {
      const users = (await db('nivaro_users')
        .whereIn('id', senderIds)
        .select('id', 'first_name', 'last_name', 'email')) as Array<{
        id: string
        first_name: string | null
        last_name: string | null
        email: string | null
      }>
      for (const u of users)
        names.set(
          String(u.id).toUpperCase(),
          `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || u.email || String(u.id)
        )
    }
    const senderRows = senders.map((s) => ({
      ...s,
      label:
        s.key === '__system__' ? 'System / automations' : (names.get(s.key.toUpperCase()) ?? s.key)
    }))

    // Mutes: per collection, against what that collection sent — the
    // "stop telling me" rate.
    let mutes: Array<{ collection: string; mutes: number; sent: number; mute_rate: number }> = []
    let muteTotal = 0
    let mutingUsers = 0
    try {
      const muteRows = (await db('nivaro_notification_mutes')
        .select('collection')
        .count({ count: '*' })
        .groupBy('collection')) as Array<{ collection: string; count: string | number }>
      const mu = (await db('nivaro_notification_mutes').countDistinct({ count: 'user' }).first()) as
        | { count: string | number }
        | undefined
      mutingUsers = Number(mu?.count ?? 0)
      mutes = muteRows
        .map((m) => {
          const sent = byCollection.get(m.collection)?.sent ?? 0
          muteTotal += Number(m.count)
          return {
            collection: m.collection,
            mutes: Number(m.count),
            sent,
            mute_rate: sent ? Number(m.count) / sent : 0
          }
        })
        .sort((a, b) => b.mutes - a.mutes)
        .slice(0, 15)
    } catch {
      mutes = []
    }
    const activeUsers = (await db('nivaro_users')
      .where({ status: 'active' })
      .count({ count: '*' })
      .first()) as { count: string | number } | undefined

    const series = [...byDay.entries()]
      .map(([day, v]) => ({ day, ...v }))
      .sort((a, b) => a.day.localeCompare(b.day))
    return reply.send({
      data: {
        days,
        total: rows.length,
        read: readTotal,
        read_rate: rows.length ? readTotal / rows.length : 0,
        median_minutes_to_read: median(allTtr),
        acted: { hours: actedHours, ...actedFields(actedAll) },
        truncated: rows.length >= 20_000,
        by_category: roll(byCategory, actedCategory).map((r) => ({
          ...r,
          label: NOTIFY_CATEGORY_LABELS[r.key as NotifyCategory] ?? r.key
        })),
        by_kind: roll(byKind, actedKind),
        by_lane: roll(byLane, actedLane),
        by_sender: senderRows,
        by_collection: roll(byCollection).slice(0, 20),
        series,
        channels,
        mutes: {
          total: muteTotal,
          muting_users: mutingUsers,
          active_users: Number(activeUsers?.count ?? 0),
          top: mutes
        }
      }
    })
  })

  /** #2365 — acknowledge a notification that asked for it. Own rows only;
   *  stamps who/when in the row's detail and marks it read. */
  app.post('/:id/acknowledge', async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const r = await acknowledgeNotification(app, req.user!, id, req)
    return reply.code(r.status).send(r.body)
  })

  /** #2409 — one action over several notifications: explicit ids, or
   *  everything matching a filter. read | archive | snooze. Own rows only. */
  app.post('/bulk-action', async (req, reply) => {
    const userId = req.user!.id
    const b = (req.body ?? {}) as {
      action?: string
      ids?: Array<string | number>
      filter?: FilterQuery
      until?: string | null
    }
    if (!['read', 'archive', 'snooze'].includes(String(b.action)))
      return reply.code(400).send({ error: 'action must be read, archive or snooze' })
    let until: Date | null = null
    if (b.action === 'snooze') {
      until = b.until ? new Date(String(b.until)) : null
      if (!until || Number.isNaN(until.getTime()) || until <= new Date())
        return reply.code(400).send({ error: 'snooze needs a future until' })
    }
    const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isFinite) : null
    if (!ids && !b.filter) return reply.code(400).send({ error: 'Give ids or a filter' })
    let target: number[]
    if (ids) {
      target = ids.slice(0, 1000)
    } else {
      const rows = (await notificationsFilter(userId, b.filter ?? {})
        .limit(2000)
        .select('id')) as Array<{ id: number }>
      target = rows.map((r) => Number(r.id))
    }
    if (target.length === 0) return reply.send({ data: { updated: 0 } })
    let updated = 0
    // Chunked: MSSQL caps bound parameters near 2100.
    for (let i = 0; i < target.length; i += 500) {
      const chunk = target.slice(i, i + 500)
      const q = db('nivaro_notifications').where({ recipient: userId }).whereIn('id', chunk)
      if (b.action === 'read') updated += await q.where({ status: 'inbox' }).update(readMark(req))
      else if (b.action === 'archive')
        updated += await q.whereNot('status', 'archived').update({ status: 'archived' })
      else
        updated += await q
          .whereNot('status', 'archived')
          .update({ snoozed_until: until, status: 'inbox' })
    }
    if (b.action === 'snooze' && updated > 0) scheduleSnoozeWake(userId, until)
    await logActivity({
      action: 'update',
      user: userId,
      collection: 'nivaro_notifications',
      comment: `bulk ${b.action} (${updated})`,
      req
    })
    return reply.send({ data: { updated, ids: target } })
  })

  /** #2406 — archive everything read and older than N days. */
  app.post('/archive-read', async (req, reply) => {
    const days = Number((req.body as { days?: unknown } | null)?.days)
    if (!Number.isInteger(days) || days < 1 || days > 3650)
      return reply.code(400).send({ error: 'days must be a whole number of days' })
    const updated = await archiveReadOlderThan(req.user!.id, days)
    await logActivity({
      action: 'update',
      user: req.user!.id,
      collection: 'nivaro_notifications',
      comment: `archive read older than ${days} days (${updated})`,
      req
    })
    return reply.send({ data: { updated } })
  })

  /** #2367 — what is cluttering MY inbox, from my own rows only. */
  app.get('/noise-suggestions', async (req, reply) => {
    const userId = req.user!.id
    const since = new Date(Date.now() - SUGGEST_WINDOW_DAYS * 86_400_000)
    const rows = (await db('nivaro_notifications')
      .where({ recipient: userId })
      .where('timestamp', '>=', since)
      .whereNotNull('category')
      .select('category')
      .count({ total: '*' })
      .select(
        db.raw("SUM(CASE WHEN read_at IS NULL AND status <> 'read' THEN 1 ELSE 0 END) as unopened")
      )
      .groupBy('category')) as Array<{
      category: string
      total: number | string
      unopened: number | string | null
    }>
    const prefs = await getNotifyPrefs(userId)
    const data = noiseSuggestions(
      rows.map((r) => ({
        category: r.category,
        total: Number(r.total),
        unopened: Number(r.unopened ?? 0)
      })),
      prefs
    )
    return reply.send({ data, window_days: SUGGEST_WINDOW_DAYS })
  })

  /** #2407 — replay the caller's last week of notifications through the SAME
   *  delivery decision the sender uses, once with the stored rules and once
   *  with the proposed ones. Read-only: nothing is written, sent or cached,
   *  and presence is not consulted. */
  app.post('/rules-preview', async (req, reply) => {
    const userId = req.user!.id
    const proposed = sanitizePrefs(
      (req.body as { notification_prefs?: unknown } | null)?.notification_prefs
    )
    const DAYS = 7
    const CAP = 200
    const since = new Date(Date.now() - DAYS * 86_400_000)
    const countRow = await db('nivaro_notifications')
      .where({ recipient: userId })
      .where('timestamp', '>=', since)
      .count<{ count: string | number }>({ count: '*' })
      .first()
    const all = Number(countRow?.count ?? 0)
    const rows = (await db('nivaro_notifications')
      .where({ recipient: userId })
      .where('timestamp', '>=', since)
      .orderBy('timestamp', 'desc')
      .limit(CAP)
      .select('subject', 'collection', 'item', 'category', 'timestamp', 'delivery')) as Array<
      Record<string, unknown>
    >
    const current = emptyTotals()
    const next = emptyTotals()
    const judge = async (r: Record<string, unknown>) => {
      const delivery = parseDelivery(r.delivery)
      const opts = {
        subject: String(r.subject ?? ''),
        collection: (r.collection as string | null) ?? undefined,
        item: r.item != null ? String(r.item) : undefined,
        category: (r.category as NotifyCategory | null) ?? undefined,
        channels: {
          inapp: true,
          email: !!delivery?.email && delivery.email.status !== 'not_requested',
          sms: false
        },
        replay: true
      }
      const at = new Date(String(r.timestamp))
      const [a, b] = await Promise.all([
        decideDelivery(userId, opts, at),
        decideDelivery(userId, { ...opts, prefsOverride: proposed }, at)
      ])
      tallyDecision(current, a)
      tallyDecision(next, b)
    }
    for (let i = 0; i < rows.length; i += 10) await Promise.all(rows.slice(i, i + 10).map(judge))
    const scale = rows.length > 0 && all > rows.length ? all / rows.length : 1
    const scaled = (t: typeof current) => ({
      notifications: Math.round(t.notifications * scale),
      inapp: Math.round(t.inapp * scale),
      push: Math.round(t.push * scale),
      email_sent: Math.round(t.email_sent * scale),
      email_deferred: Math.round(t.email_deferred * scale)
    })
    return reply.send({
      data: {
        window_days: DAYS,
        total_notifications: all,
        sampled: rows.length,
        current: scaled(current),
        proposed: scaled(next)
      }
    })
  })

  app.delete('/:id', async (req, reply) => {
    const userId = req.user!.id
    const { id } = req.params as { id: string }
    const deleted = await db('nivaro_notifications')
      .where({ id: Number(id), recipient: userId })
      .del()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      user: userId,
      collection: 'nivaro_notifications',
      item: String(id),
      req
    })
    return reply.send({ data: { id: Number(id) } })
  })
}
