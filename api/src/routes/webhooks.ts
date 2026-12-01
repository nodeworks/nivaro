import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { assertSafeUrl, safeFetch } from '../lib/ssrf.js'
import { adminRefusal, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { appBox } from '../services/app-state.js'
import { WEBHOOKS_MANAGE } from '../services/core-permissions/integrations-people-ops.js'
import { selectInChunks, whereInList } from '../services/db-batch.js'
import { assertInstanceAccess, InstanceAccessError } from '../services/instance-guard.js'
import { readsAllCollections, readsCollectionsInFull } from '../services/ops-permission-gates.js'
import {
  dispatchWebhook,
  fireWebhooks,
  matchWebhookConditions,
  parseWebhookConditions,
  WEBHOOK_CONDITION_OPS
} from '../services/webhook-dispatch.js'

// ─── Types ──────────────────────────────────────────────────────────────────

interface WebhookRow {
  conditions?: string | null
  id: number
  name: string
  collections: string | null
  events: string | null
  url: string
  method: string
  headers: string | null
  secret: string | null
  signing_secret: string | null
  enabled: boolean
  created_at: Date
  updated_at: Date
}

interface DeliveryRow {
  id: number
  webhook: number
  event: string
  status_code: number | null
  request_body: string | null
  response_body: string | null
  latency_ms: number | null
  success: boolean
  attempt: number
  created_at: Date
}

// ─── JSON helpers ───────────────────────────────────────────────────────────

function parseJson<T = unknown>(val: string | null | undefined): T | null {
  if (val == null) return null
  if (typeof val !== 'string') return val as T
  try {
    return JSON.parse(val) as T
  } catch {
    return null
  }
}

function toJsonStr(val: unknown): string | null {
  if (val == null) return null
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

const MASK = '••••••'

function maskWebhook(w: WebhookRow) {
  return {
    id: w.id,
    name: w.name,
    collections: parseJson<string[]>(w.collections) ?? [],
    events: parseJson<string[]>(w.events) ?? [],
    url: w.url,
    method: w.method,
    headers: parseJson<Record<string, string>>(w.headers),
    secret: w.secret ? MASK : null,
    signing_secret: w.signing_secret ? MASK : null,
    enabled: !!w.enabled,
    conditions: parseWebhookConditions(w.conditions),
    created_at: w.created_at,
    updated_at: w.updated_at
  }
}

// ─── Conditions ─────────────────────────────────────────────────────────────

function validateConditions(raw: unknown): string | null {
  if (raw == null) return null
  if (!Array.isArray(raw)) return 'conditions must be a list of {field, op, value}'
  if (raw.length > 20) return 'At most 20 conditions per webhook'
  for (const [i, r] of raw.entries()) {
    const rule = r as { field?: unknown; op?: unknown }
    if (!rule || typeof rule !== 'object') return `Condition ${i + 1} is not an object`
    if (
      typeof rule.field !== 'string' ||
      !/^(\$origin|\$changed|[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,2})$/.test(
        rule.field
      )
    )
      return `Condition ${i + 1}: field must be a column name, a dotted path of up to three parts, $origin or $changed`
    if (!(WEBHOOK_CONDITION_OPS as readonly string[]).includes(String(rule.op)))
      return `Condition ${i + 1}: operator must be one of ${WEBHOOK_CONDITION_OPS.join(', ')}`
  }
  return null
}

const conditionsColumnExists = appBox<boolean | null>(() => null)
/** The column arrives with migration 355; a database that has not run it yet
 *  keeps saving webhooks, without conditions. */
async function conditionsColumn(raw: unknown): Promise<{ conditions?: string | null }> {
  if (raw === undefined) return {}
  if (conditionsColumnExists.value !== true) {
    conditionsColumnExists.value = await db.schema
      .hasColumn('nivaro_webhooks', 'conditions')
      .catch(() => false)
  }
  if (!conditionsColumnExists.value) return {}
  const rules = parseWebhookConditions(raw)
  return { conditions: rules.length ? JSON.stringify(rules) : null }
}

/** A non-admin's new webhook carries its maker (migration 600 columns, when present). */
async function permissionMade(
  req: FastifyRequest
): Promise<{ created_via_permission?: boolean; created_by?: string }> {
  if (req.isAdmin === true || !req.user?.id) return {}
  const [flag, by] = await Promise.all([
    hasColumn('nivaro_webhooks', 'created_via_permission'),
    hasColumn('nivaro_webhooks', 'created_by')
  ])
  return {
    ...(flag ? { created_via_permission: true } : {}),
    ...(by ? { created_by: String(req.user.id) } : {})
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

export async function webhooksRoutes(app: FastifyInstance) {
  // Administrators, or holders of core.webhooks.manage. A holder is not an administrator: a
  // webhook sends WHOLE records out, past row filters, User Scopes and field lists, so a holder
  // reaches only webhooks whose collections they read in full (every row, every field). A
  // webhook over every collection is an administrator's, and so is replaying an activity.
  app.addHook('preHandler', requireAdminOrPermission(WEBHOOKS_MANAGE))
  // A holder reaches only a webhook they created (its create in the activity log names them —
  // a webhook whose create entry is gone is nobody's but an administrator's) over collections
  // they read in full.
  /**
   * Who made each webhook: the NEWEST create entry for its id, and nobody when a delete entry
   * for that id comes after it (a reused id never goes to the earlier creator). One batched read.
   */
  const madeBy = async (ids: number[]): Promise<Map<string, string | null>> => {
    const out = new Map<string, string | null>()
    const keys = [...new Set(ids.map(String))]
    if (keys.length === 0) return out
    const rows = (await selectInChunks(keys, 1000, (chunk) =>
      whereInList(
        db('nivaro_activity')
          .where({ collection: 'nivaro_webhooks' })
          .whereIn('action', ['create', 'delete']),
        'item',
        chunk
      ).select('id', 'item', 'action', 'user')
    ).catch(() => [])) as Array<{ id: number; item: string; action: string; user: string | null }>
    const last = new Map<string, { id: number; action: string; user: string | null }>()
    for (const r of rows) {
      const k = String(r.item)
      const had = last.get(k)
      if (!had || Number(r.id) > had.id)
        last.set(k, { id: Number(r.id), action: r.action, user: r.user })
    }
    for (const k of keys) {
      const l = last.get(k)
      out.set(k, l?.action === 'create' && l.user ? String(l.user) : null)
    }
    return out
  }
  const reachable = async (req: FastifyRequest, rows: WebhookRow[]): Promise<WebhookRow[]> => {
    if (req.isAdmin === true) return rows
    const makers = await madeBy(rows.map((r) => r.id))
    const me = String(req.user?.id ?? '').toLowerCase()
    const out: WebhookRow[] = []
    for (const row of rows) {
      const maker = makers.get(String(row.id))
      if (!maker || maker.toLowerCase() !== me) continue
      if (await readsCollectionsInFull(req.user, parseJson<string[]>(row.collections) ?? []))
        out.push(row)
    }
    return out
  }
  const reaches = async (req: FastifyRequest, row: WebhookRow | undefined): Promise<boolean> =>
    !!row && (await reachable(req, [row])).length === 1
  /** What a person sees of a webhook: a non-admin never sees a header value or a secret. */
  const shown = (req: FastifyRequest, row: WebhookRow) => {
    const out = maskWebhook(row)
    if (req.isAdmin || !out.headers) return out
    return {
      ...out,
      headers: Object.fromEntries(Object.keys(out.headers).map((k) => [k, MASK]))
    }
  }
  /** null = may name them; else the refusal. */
  const namingRefusal = async (
    req: FastifyRequest,
    collections: unknown
  ): Promise<{ error: string; code: string } | null> => {
    if (req.isAdmin === true) return null
    if (!Array.isArray(collections) || !(await readsAllCollections(req.user, collections)))
      return {
        error: 'Name the collections this webhook covers: only collections you can read',
        code: 'WEBHOOK_COLLECTIONS_REQUIRED'
      }
    if (!(await readsCollectionsInFull(req.user, collections)))
      return {
        error:
          'A webhook sends every record and every field of its collections. You can only see part of one of them, so an administrator has to set this webhook up.',
        code: 'WEBHOOK_COLLECTION_RESTRICTED'
      }
    return null
  }

  // List all
  app.get('/', async (req) => {
    const rows = (await db('nivaro_webhooks').orderBy('name', 'asc')) as WebhookRow[]
    if (req.isAdmin) return { data: rows.map(maskWebhook) }
    const mine = await reachable(req, rows)
    return { data: mine.map((row) => shown(req, row)) }
  })

  // Single
  app.get<{ Params: { id: string } }>('/:id', async (req, reply) => {
    const row = (await db('nivaro_webhooks')
      .where({ id: Number(req.params.id) })
      .first()) as WebhookRow | undefined
    if (!(await reaches(req, row))) return reply.code(404).send({ error: 'Not found' })
    return { data: shown(req, row as WebhookRow) }
  })

  // Create
  app.post<{
    Body: {
      name: string
      collections?: string[] | null
      events?: string[] | null
      url: string
      method?: string
      headers?: Record<string, string> | null
      secret?: string | null
      signing_secret?: string | null
      enabled?: boolean
      conditions?: unknown
    }
  }>('/', async (req, reply) => {
    const body = req.body
    if (!body?.name || !body?.url) {
      return reply.code(400).send({ error: 'name and url are required' })
    }
    const conditionError = validateConditions(body.conditions)
    if (conditionError) return reply.code(400).send({ error: conditionError })
    const naming = await namingRefusal(req, body.collections)
    if (naming) return reply.code(403).send(naming)
    const now = new Date()
    const [inserted] = await db('nivaro_webhooks')
      .insert({
        name: body.name,
        collections: toJsonStr(body.collections ?? []),
        events: toJsonStr(body.events ?? null),
        url: body.url,
        method: (body.method ?? 'POST').toUpperCase(),
        headers: toJsonStr(body.headers ?? null),
        secret: body.secret ?? null,
        signing_secret: body.signing_secret ?? null,
        enabled: body.enabled ?? true,
        ...(await conditionsColumn(body.conditions)),
        // Made through core.webhooks.manage: it sends only while its maker still may
        // (services/webhook-dispatch.ts makerMayStillSend). Admin-made: NULL, unchanged.
        ...(await permissionMade(req)),
        created_at: now,
        updated_at: now
      })
      .returning('*')

    const row =
      inserted && typeof inserted === 'object'
        ? (inserted as WebhookRow)
        : ((await db('nivaro_webhooks')
            .where({ id: inserted as number })
            .first()) as WebhookRow)

    await logActivity({
      action: 'create',
      collection: 'nivaro_webhooks',
      item: String(row.id),
      user: req.user?.id,
      req
    })
    return reply.code(201).send({ data: shown(req, row) })
  })

  // Update
  app.patch<{
    Params: { id: string }
    Body: Partial<{
      name: string
      collections: string[] | null
      events: string[] | null
      url: string
      method: string
      headers: Record<string, string> | null
      secret: string | null
      signing_secret: string | null
      enabled: boolean
      conditions: unknown
    }>
  }>('/:id', async (req, reply) => {
    const id = Number(req.params.id)
    const existing = (await db('nivaro_webhooks').where({ id }).first()) as WebhookRow | undefined
    if (!(await reaches(req, existing))) return reply.code(404).send({ error: 'Not found' })

    const body = req.body ?? {}
    if (body.collections !== undefined) {
      const naming = await namingRefusal(req, body.collections)
      if (naming) return reply.code(403).send(naming)
    }
    const patch: Record<string, unknown> = { updated_at: new Date() }

    if (body.name !== undefined) patch.name = body.name
    if (body.collections !== undefined) patch.collections = toJsonStr(body.collections ?? [])
    if (body.events !== undefined) patch.events = toJsonStr(body.events)
    if (body.url !== undefined) patch.url = body.url
    if (body.method !== undefined) patch.method = body.method.toUpperCase()
    if (body.headers !== undefined) patch.headers = toJsonStr(body.headers)
    if (body.enabled !== undefined) patch.enabled = body.enabled
    if (body.conditions !== undefined) {
      const conditionError = validateConditions(body.conditions)
      if (conditionError) return reply.code(400).send({ error: conditionError })
      Object.assign(patch, await conditionsColumn(body.conditions))
    }

    // Preserve existing secrets if the masked value is re-submitted.
    if (body.secret !== undefined && body.secret !== MASK) {
      patch.secret = body.secret
    }
    if (body.signing_secret !== undefined && body.signing_secret !== MASK) {
      patch.signing_secret = body.signing_secret
    }
    // A holder never sees stored header values or secrets. A masked header keeps its stored
    // value only while the webhook still goes where it went; a new address or method sends no
    // stored header or secret along — they have to be entered again.
    if (!req.isAdmin && existing) {
      const moved =
        (body.url !== undefined && body.url !== existing.url) ||
        (body.method !== undefined &&
          body.method.toUpperCase() !== String(existing.method ?? 'POST').toUpperCase())
      const stored = parseJson<Record<string, string>>(existing.headers) ?? {}
      if (body.headers !== undefined) {
        const next: Record<string, string> = {}
        for (const [k, v] of Object.entries(body.headers ?? {})) {
          if (v !== MASK) next[k] = v
          else if (!moved && k in stored) next[k] = stored[k]
        }
        patch.headers = Object.keys(next).length > 0 ? toJsonStr(next) : null
      } else if (moved && existing.headers) patch.headers = null
      if (moved && (body.secret === undefined || body.secret === MASK)) patch.secret = null
      if (moved && (body.signing_secret === undefined || body.signing_secret === MASK))
        patch.signing_secret = null
    }

    await db('nivaro_webhooks').where({ id }).update(patch)
    const row = (await db('nivaro_webhooks').where({ id }).first()) as WebhookRow
    await logActivity({
      action: 'update',
      collection: 'nivaro_webhooks',
      item: String(id),
      user: req.user?.id,
      req
    })
    return { data: shown(req, row) }
  })

  // Delete
  app.delete<{ Params: { id: string } }>('/:id', async (req, reply) => {
    if (!req.isAdmin) {
      const row = (await db('nivaro_webhooks')
        .where({ id: Number(req.params.id) })
        .first()) as WebhookRow | undefined
      if (!(await reaches(req, row))) return reply.code(404).send({ error: 'Not found' })
    }
    // Deliveries FK the webhook (NO ACTION) — a webhook that has fired once
    // could never be deleted before this cleared its log first.
    await db('nivaro_webhook_deliveries')
      .where({ webhook: Number(req.params.id) })
      .delete()
    const deleted = await db('nivaro_webhooks')
      .where({ id: Number(req.params.id) })
      .delete()
    if (!deleted) return reply.code(404).send({ error: 'Not found' })
    await logActivity({
      action: 'delete',
      collection: 'nivaro_webhooks',
      item: req.params.id,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })

  // Would this record fire? Judges a real record against the conditions —
  // the saved ones, or the unsaved ones the editor sends — and says which
  // condition held it back. Sends nothing.
  app.post<{
    Params: { id: string }
    Body: {
      collection?: string
      item?: string | number
      conditions?: unknown
      event?: string
      origin?: string
      changed_fields?: string[]
    }
  }>('/:id/match', async (req, reply) => {
    const row = (await db('nivaro_webhooks')
      .where({ id: Number(req.params.id) })
      .first()) as WebhookRow | undefined
    if (!(await reaches(req, row)) || !row) return reply.code(404).send({ error: 'Not found' })
    const body = req.body ?? {}
    const collection = String(body.collection ?? '')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) || /^nivaro_/i.test(collection))
      return reply.code(400).send({ error: 'collection must be a business collection' })
    if (body.item == null || body.item === '')
      return reply.code(400).send({ error: 'item is required' })
    // A holder judges only a record they can read themselves, of a collection they read in full
    // (conditions name any field).
    if (!req.isAdmin) {
      if (!(await readsCollectionsInFull(req.user, [collection])))
        return reply.code(404).send({ error: 'No such record' })
      try {
        await assertInstanceAccess(
          req.user,
          false,
          collection,
          String(body.item),
          undefined,
          'read'
        )
      } catch (err) {
        if (err instanceof InstanceAccessError)
          return reply.code(404).send({ error: 'No such record' })
        throw err
      }
    }
    if (body.conditions !== undefined) {
      const conditionError = validateConditions(body.conditions)
      if (conditionError) return reply.code(400).send({ error: conditionError })
    }
    const conditions = parseWebhookConditions(
      body.conditions !== undefined ? body.conditions : row.conditions
    )
    const record = (await db(collection)
      .where({ id: body.item })
      .first()
      .catch(() => undefined)) as Record<string, unknown> | undefined
    if (!record) return reply.code(404).send({ error: 'No such record' })
    const event = String(body.event ?? 'update')
    const collections = parseJson<string[]>(row.collections) ?? []
    const events = parseJson<string[]>(row.events) ?? []
    const verdict = await matchWebhookConditions(conditions, collection, record, event, {
      origin: typeof body.origin === 'string' ? body.origin : 'person',
      changed_fields: Array.isArray(body.changed_fields) ? body.changed_fields.map(String) : []
    })
    const listens = collections.length === 0 || collections.includes(collection)
    const hears = events.includes(event)
    return {
      data: {
        would_fire: !!row.enabled && listens && hears && verdict.matches,
        enabled: !!row.enabled,
        collection_matches: listens,
        event_matches: hears,
        conditions_match: verdict.matches,
        rules: verdict.rules
      }
    }
  })

  // Test fire
  app.post<{ Params: { id: string } }>('/:id/test', async (req, reply) => {
    const row = (await db('nivaro_webhooks')
      .where({ id: Number(req.params.id) })
      .first()) as WebhookRow | undefined
    if (!(await reaches(req, row)) || !row) return reply.code(404).send({ error: 'Not found' })

    const collections = parseJson<string[]>(row.collections) ?? []
    // #33 — test with a REAL payload: a captured delivery's request body
    // (delivery_id) or an edited body the admin pasted (payload). Without
    // either, the sample stub as before.
    const body = (req.body ?? {}) as { delivery_id?: number | string; payload?: unknown }
    // A holder test-fires the sample only: a stored delivery or an edited body is an
    // administrator's (it would be signed with the stored secret).
    if (
      !req.isAdmin &&
      ((body.delivery_id != null && body.delivery_id !== '') || body.payload !== undefined)
    )
      return reply.code(403).send({
        error: 'Only an administrator can test with a stored or edited payload.',
        code: 'ADMIN_ONLY'
      })
    let payload: unknown = {
      event: 'test',
      collection: collections[0] ?? 'test',
      item: null,
      data: {}
    }
    let payloadSource = 'sample'
    if (body.delivery_id != null && body.delivery_id !== '') {
      const delivery = (await db('nivaro_webhook_deliveries')
        .where({ id: Number(body.delivery_id), webhook: row.id })
        .first()) as DeliveryRow | undefined
      if (!delivery?.request_body)
        return reply.code(404).send({ error: 'That delivery has no stored request body' })
      try {
        payload = JSON.parse(delivery.request_body)
      } catch {
        payload = delivery.request_body
      }
      payloadSource = `delivery ${delivery.id}`
    } else if (body.payload !== undefined) {
      payload =
        typeof body.payload === 'string' ? (parseJson(body.payload) ?? body.payload) : body.payload
      payloadSource = 'edited'
    }

    const method = (row.method ?? 'POST').toUpperCase()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(parseJson<Record<string, string>>(row.headers) ?? {})
    }

    try {
      await assertSafeUrl(row.url)

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10_000)

      const init: RequestInit = { method, headers, signal: controller.signal, redirect: 'manual' }
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = typeof payload === 'string' ? payload : JSON.stringify(payload)
      }

      let res: Response
      try {
        res = await safeFetch(row.url, init)
      } finally {
        clearTimeout(timer)
      }

      // Reject redirects — a 3xx to a private host bypasses the initial check.
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location') ?? ''
        try {
          await assertSafeUrl(loc)
        } catch {
          return reply.code(400).send({ error: 'Redirect to unsafe URL blocked' })
        }
      }

      const text = await res.text()
      let body: unknown = text
      const ct = res.headers.get('content-type') ?? ''
      if (ct.includes('application/json')) {
        try {
          body = JSON.parse(text)
        } catch {
          body = text
        }
      }

      await logActivity({
        action: 'run',
        collection: 'nivaro_webhooks',
        item: req.params.id,
        user: req.user?.id,
        req,
        comment: `test (${payloadSource})`
      })
      return { data: { status: res.status, ok: res.ok, body, payload_source: payloadSource } }
    } catch (err) {
      const message =
        err instanceof Error
          ? err.name === 'AbortError'
            ? 'Request timed out after 10s'
            : err.message
          : 'Request failed'
      return reply.code(200).send({
        data: { status: 0, ok: false, body: null },
        error: message
      })
    }
  })

  // ── Delivery log (paginated) ───────────────────────────────────────────────
  app.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>(
    '/:id/deliveries',
    async (req, reply) => {
      const id = Number(req.params.id)
      const webhook = (await db('nivaro_webhooks').where({ id }).first()) as WebhookRow | undefined
      if (!(await reaches(req, webhook))) return reply.code(404).send({ error: 'Not found' })

      const limit = Math.min(Math.max(Number(req.query.limit ?? 25) || 25, 1), 100)
      const offset = Math.max(Number(req.query.offset ?? 0) || 0, 0)

      const [rows, countRow] = await Promise.all([
        db('nivaro_webhook_deliveries')
          .where({ webhook: id })
          .orderBy('id', 'desc')
          .limit(limit)
          .offset(offset) as Promise<DeliveryRow[]>,
        db('nivaro_webhook_deliveries').where({ webhook: id }).count({ total: '*' }).first()
      ])

      return {
        data: rows.map((d) => ({ ...d, success: !!d.success })),
        total: Number((countRow as { total?: number | string } | undefined)?.total ?? 0),
        limit,
        offset
      }
    }
  )

  // ── Retry a delivery ───────────────────────────────────────────────────────
  app.post<{ Params: { deliveryId: string } }>(
    '/deliveries/:deliveryId/retry',
    async (req, reply) => {
      const delivery = (await db('nivaro_webhook_deliveries')
        .where({ id: Number(req.params.deliveryId) })
        .first()) as DeliveryRow | undefined
      if (!delivery) return reply.code(404).send({ error: 'Delivery not found' })

      const webhook = (await db('nivaro_webhooks').where({ id: delivery.webhook }).first()) as
        | WebhookRow
        | undefined
      if (!webhook) return reply.code(404).send({ error: 'Webhook no longer exists' })
      if (!(await reaches(req, webhook)))
        return reply.code(404).send({ error: 'Delivery not found' })
      // #55 — replay with an EDITED payload: the body overrides the stored one
      // (re-signed like any dispatch); absent = the stored body as-is.
      const edited = (req.body ?? {}) as { payload?: unknown }
      if (
        !req.isAdmin &&
        edited.payload !== undefined &&
        edited.payload !== null &&
        edited.payload !== ''
      )
        return reply.code(403).send({
          error: 'Only an administrator can send a delivery again with an edited payload.',
          code: 'ADMIN_ONLY'
        })
      let bodyToSend: string | null = delivery.request_body
      if (edited.payload !== undefined && edited.payload !== null && edited.payload !== '') {
        bodyToSend =
          typeof edited.payload === 'string' ? edited.payload : JSON.stringify(edited.payload)
      }
      if (!bodyToSend) {
        return reply.code(400).send({ error: 'Delivery has no stored request body to retry' })
      }

      const result = await dispatchWebhook(
        webhook,
        delivery.event,
        bodyToSend, // raw string — dispatched as-is, re-signed
        delivery.attempt + 1
      )

      await logActivity({
        action: 'run',
        collection: 'nivaro_webhooks',
        item: String(webhook.id),
        user: req.user?.id,
        req,
        comment: `retry delivery ${delivery.id}${edited.payload !== undefined ? ' (edited payload)' : ''}`
      })

      return { data: result }
    }
  )

  // ── Replay an activity event — re-fires webhooks + extension flow triggers ─
  app.post<{ Params: { activityId: string } }>('/replay/:activityId', async (req, reply) => {
    // An administrator's: it re-fires every webhook of the activity's collection.
    const refused = adminRefusal(req)
    if (refused) return reply.code(403).send(refused)
    const activity = (await db('nivaro_activity')
      .where({ id: Number(req.params.activityId) })
      .first()) as
      | { id: number; action: string; collection: string | null; item: string | null }
      | undefined
    if (!activity) return reply.code(404).send({ error: 'Activity not found' })
    if (!activity.collection) {
      return reply.code(400).send({ error: 'Activity has no collection to replay' })
    }

    const revision = (await db('nivaro_revisions')
      .where({ activity: activity.id })
      .orderBy('id', 'desc')
      .first()) as { data: string | null } | undefined

    const snapshot = parseJson<Record<string, unknown>>(revision?.data) ?? {
      id: activity.item
    }

    // Re-fire matching webhooks through the central dispatcher (logged + signed).
    await fireWebhooks(activity.collection, activity.action, snapshot)

    // Re-fire extension-registered flow triggers matching this action type.
    try {
      const { emitTrigger } = await import('../flows/registry.js')
      emitTrigger(
        activity.action,
        {
          collection: activity.collection,
          item: activity.item,
          data: snapshot,
          replayed_from_activity: activity.id
        },
        req.log,
        req.user?.id
      )
    } catch (err) {
      req.log.warn({ err }, 'Replay: flow trigger emit failed')
    }

    await logActivity({
      action: 'run',
      collection: 'nivaro_webhooks',
      item: String(activity.id),
      user: req.user?.id,
      req,
      comment: `replay activity ${activity.id}`
    })

    return {
      data: {
        replayed: true,
        activity: activity.id,
        collection: activity.collection,
        event: activity.action
      }
    }
  })
}
