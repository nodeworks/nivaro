import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { clearAutoFailures } from '../services/auto-transition-memory.js'
import {
  neutralizeSecretMarkers,
  restrictPlaceholders,
  scrubbedBodyMessage,
  scrubbedExcerpt,
  scrubSecretsFor,
  secretPathsOf
} from '../services/body-secrets.js'
import { withChainStep } from '../services/chain.js'
import { chainFields } from '../services/chain-columns.js'
import {
  INTEGRATIONS_RESOLVE_UNANSWERED,
  INTEGRATIONS_RETRY
} from '../services/core-permissions/integrations-people-ops.js'
import { recordRefusal } from '../services/erp-record-gate.js'
import { requesterInsertFields } from '../services/erp-requester-columns.js'
import { hasResendableBody, NO_BODY, NoBodyToResendError } from '../services/erp-resend-guard.js'
import { propagateSubmissionStatus } from '../services/erp-submission-status.js'
import {
  answerByFor,
  answerDeadline,
  checkFailedReason,
  isUnansweredStale,
  payloadWithAnswerBy,
  pushKeyOf,
  RESEND_TIMEOUT_MS,
  SENDING_STATUS,
  sendingLabel,
  UnansweredSendError,
  unansweredHold
} from '../services/erp-unanswered.js'
import { callExternalApi } from '../services/external-apis.js'
import { assertInstanceAccess, InstanceAccessError } from '../services/instance-guard.js'
import { explainSubmissions } from '../services/integration-error-context.js'
import { maintenanceExemptCaller } from '../services/maintenance-freeze.js'
import { adminOrHolds, signedInAsThemselves } from '../services/ops-permission-gates.js'
import { compileAccessGates, visibleIds } from '../services/record-access.js'
import { maskBodySecrets, sameLoggedBody } from '../services/secret-mask.js'
import { readSendStatuses, SEND_STATUS_MAX_IDS } from '../services/send-status.js'
import { buildSubmissionDetail, gatherSubmissionFacts } from '../services/submission-detail.js'
import { isSystemCollection } from '../services/system-collections.js'
import {
  detectBodyAcceptance,
  detectDefaultBodyRejection,
  serializeResponseBody
} from '../services/workflow-actions.js'
import { resolveFriendlyIds } from '../services/workflow-transitions.js'

// ─── Types ──────────────────────────────────────────────────────────────────

type ErpStatus = 'submitted' | 'pending' | 'accepted' | 'rejected' | 'failed'
/** A stored row may also be `sending`: written before the partner call, not answered yet
 *  (erp-unanswered.ts). Never an outcome, and never set by hand — only a send writes it. */
type RowStatus = ErpStatus | typeof SENDING_STATUS

/** Statuses the manual override may set. */
const ERP_STATUSES = new Set<ErpStatus>(['submitted', 'pending', 'accepted', 'rejected', 'failed'])
/** Statuses the payload search filters on. */
const SEARCHABLE_STATUSES = new Set<RowStatus>([...ERP_STATUSES, SENDING_STATUS])

interface ErpSubmissionRow {
  id: number
  collection: string
  item: string
  external_api: number
  external_ref: string | null
  status: RowStatus
  attempts: number
  last_error: string | null
  payload: string | null
  response: string | null
  obligation_id: number | null
  created_at: Date
  updated_at: Date
}

/** payload column stores { endpoint_path, body, secret_paths } so retries are self-contained.
 *  secret_paths = JSON Pointers of the body's real secret placeholders (secretPathsOf at record
 *  time); a resend neutralizes every other one, and a row without the list substitutes nothing. */
interface StoredPayload {
  endpoint_path: string
  body: Record<string, unknown>
  secret_paths?: string[]
}

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

function serialize(row: ErpSubmissionRow) {
  const stored = parseJson<StoredPayload>(row.payload)
  return {
    id: row.id,
    collection: row.collection,
    item: row.item,
    external_api: row.external_api,
    external_ref: row.external_ref,
    status: row.status,
    attempts: row.attempts,
    last_error: row.last_error,
    endpoint_path: stored?.endpoint_path ?? null,
    payload: stored?.body ?? null,
    response: parseJson(row.response) ?? row.response ?? null,
    obligation_id: row.obligation_id ?? null,
    // A send with no answer yet: in flight while its call may still answer, then "may have been
    // received" until someone marks it (POST /:id/resolve-unanswered).
    unanswered:
      row.status === SENDING_STATUS
        ? (() => {
            const stale = isUnansweredStale(row)
            return {
              stale,
              label: sendingLabel(stale),
              answer_by: new Date(answerDeadline(row)).toISOString()
            }
          })()
        : null,
    created_at: row.created_at,
    updated_at: row.updated_at
  }
}

/** Statuses a non-admin may re-send: a push that landed (or may yet) is never re-sent by hand. */
const RESENDABLE = new Set<ErpStatus>(['failed', 'rejected'])

/** What a retry of a send with no answer gets (409): the partner may already have it. */
/** A person whose role (or own exception) no longer holds core.integrations.retry. */
const RETRY_NOT_HELD = {
  error: 'You do not have permission to retry partner sends',
  code: 'PERMISSION_REQUIRED'
} as const

const UNANSWERED_RETRY = {
  error:
    'This send got no answer, so the other system may already have it. Check there first, then mark it received or not received.',
  code: 'UNANSWERED'
} as const

// ─── Response interpretation ────────────────────────────────────────────────

interface SendOutcome {
  status: ErpStatus
  external_ref: string | null
  error: string | null
  response: unknown
  // #628 — the raw HTTP status this outcome came from, `null` when the
  // request never got a response at all (a thrown network failure). Carried
  // through so `classifyError` (integration-remediation.ts) can tell a 404
  // apart from a 500 apart from a refused socket — the three read very
  // differently for "would sending this again help?". Optional-safe for any
  // older caller building a SendOutcome-shaped object by hand.
  http_status?: number | null
}

/**
 * 2xx → 'pending' (or 'accepted' when the body contains an explicit acceptance);
 * non-2xx / thrown → 'failed' with last_error.
 */
async function interpretResponse(
  externalApi: number,
  httpStatus: number,
  body: unknown
): Promise<SendOutcome> {
  if (httpStatus >= 200 && httpStatus < 300) {
    // A 2xx whose body refuses (status: ERROR, api_status: Bad Request…) did
    // not land — recording it pending/accepted would read as success. The
    // message quotes the body, so it is built from the scrubbed body (stored).
    const refusal = await scrubbedBodyMessage(externalApi, body, detectDefaultBodyRejection)
    if (refusal) {
      return {
        status: 'failed',
        external_ref: null,
        error: refusal,
        response: body,
        http_status: httpStatus
      }
    }
    let status: ErpStatus = 'pending'
    let ref: string | null = null
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const b = body as Record<string, unknown>
      const bodyStatus = typeof b.status === 'string' ? b.status.toLowerCase() : null
      if (
        b.accepted === true ||
        bodyStatus === 'accepted' ||
        bodyStatus === 'acknowledged' ||
        detectBodyAcceptance(null, body)
      ) {
        status = 'accepted'
      } else if (bodyStatus === 'rejected') {
        status = 'rejected'
      }
      const refCandidate = b.external_ref ?? b.reference ?? b.ref ?? b.id
      if (typeof refCandidate === 'string' || typeof refCandidate === 'number') {
        ref = String(refCandidate)
      }
    }
    return { status, external_ref: ref, error: null, response: body, http_status: httpStatus }
  }
  // The excerpt is stored (last_error, attempt error, obligation reason): scrubbed whole, then cut.
  const excerpt = await scrubbedExcerpt(externalApi, body ?? null, 500)
  return {
    status: 'failed',
    external_ref: null,
    error: `HTTP ${httpStatus}${excerpt ? `: ${excerpt}` : ''}`,
    response: body,
    http_status: httpStatus
  }
}

export async function sendPayload(
  externalApi: number,
  stored: StoredPayload,
  userId: string | undefined
): Promise<SendOutcome> {
  // Every resend path checks first (409 / skip); this is the last line, so a null body is never
  // POSTed as `null` to a partner.
  if (!hasResendableBody(stored)) throw new NoBodyToResendError()
  // The partner's "do not send" rules (integration_config.skip_sends — MWF's market allow list,
  // Rob 2026-11-10) bind every resend too: a retry, Send now or re-fire of a body the partner
  // does not take never leaves. Recorded as a failure that names the rule; no request is made.
  const { sendSkipReason } = await import('../services/send-skip-rules.js')
  const skip = await sendSkipReason(externalApi, stored.body)
  if (skip)
    return { status: 'failed', external_ref: null, error: skip, response: null, http_status: 0 }
  try {
    const res = await callExternalApi(externalApi, {
      method: 'POST',
      path: stored.endpoint_path,
      // Only the placeholders recorded at the listed paths are honoured (fail closed without a
      // list), so a resend substitutes exactly what the first send did and nothing data forged.
      body: restrictPlaceholders(stored.body, stored.secret_paths),
      bodySecrets: true,
      timeoutMs: RESEND_TIMEOUT_MS,
      _log: { triggeredBy: 'erp-submission', userId }
    })
    return await interpretResponse(externalApi, res.status, res.body)
  } catch (err) {
    return {
      status: 'failed',
      external_ref: null,
      error: err instanceof Error ? err.message : 'Request failed',
      response: null,
      // No response ever came back — nothing to attribute a status to.
      http_status: null
    }
  }
}

/**
 * Re-send one submission's stored payload and record the outcome — the one
 * sequence every retry path runs (the /retry route, the bulk sweep and the
 * collection browser / queue "Retry failed pushes", #620): the call log and
 * attempt row hang under the submission, applySendOutcome writes the row
 * (error_class included), and the linked obligation moves with it. Throws
 * when the submission has no stored payload to send.
 */
export async function retrySubmissionRow(
  row: Pick<
    ErpSubmissionRow,
    'id' | 'external_api' | 'external_ref' | 'attempts' | 'payload' | 'obligation_id'
  > &
    Partial<Pick<ErpSubmissionRow, 'collection' | 'item'>>,
  userId: string | null
): Promise<SendOutcome> {
  const stored = parseJson<StoredPayload>(row.payload)
  if (!stored?.endpoint_path) throw new Error('Submission has no stored payload to retry')
  if (!hasResendableBody(stored)) throw new NoBodyToResendError()
  await startResend(row, stored.endpoint_path)
  const outcome = await withChainStep(`submission:${row.id}`, async () => {
    const sent = await sendPayload(row.external_api, stored, userId ?? undefined)
    const { applySendOutcome } = await import('../services/erp-submission-status.js')
    await applySendOutcome({
      submissionId: row.id,
      outcome: sent,
      priorExternalRef: row.external_ref,
      priorAttempts: row.attempts,
      requestedBy: userId,
      requestedVia: 'retry'
    })
    return sent
  })
  await propagateSubmissionStatus({
    submissionId: row.id,
    status: outcome.status,
    error: outcome.error,
    obligationId: row.obligation_id
  })
  return outcome
}

/**
 * Before a stored request is sent again into its own row: refuse while another send of the
 * same push on the record has no answer, or when that cannot be checked
 * (UnansweredSendError, erp-unanswered.ts); then mark the row `sending` (write-ahead, so a
 * process that stops mid-call leaves it `sending`, not the failure a retry would repeat).
 */
export async function startResend(
  row: Pick<ErpSubmissionRow, 'id' | 'external_api' | 'attempts'> &
    Partial<Pick<ErpSubmissionRow, 'collection' | 'item' | 'payload'>>,
  endpointPath: string
): Promise<void> {
  let where = row.collection != null && row.item != null ? row : null
  if (!where) {
    where = ((await db('nivaro_erp_submissions')
      .where({ id: row.id })
      .first('id', 'collection', 'item', 'external_api', 'attempts')) ?? null) as typeof row | null
  }
  if (!where?.collection || where.item == null)
    throw new UnansweredSendError(checkFailedReason(null))
  const hold = await unansweredHold({
    collection: where.collection,
    item: String(where.item),
    apiId: row.external_api,
    endpointPath,
    pushKey: pushKeyOf(row.payload),
    ignoreIds: new Set([Number(row.id)])
  })
  if (hold) throw new UnansweredSendError(hold.reason)
  const { markResendStarting } = await import('../services/erp-submission-status.js')
  if (!(await markResendStarting(row.id, row.attempts, RESEND_TIMEOUT_MS)))
    throw new UnansweredSendError(UNANSWERED_RETRY.error)
}

// ─── Routes ─────────────────────────────────────────────────────────────────

export async function erpSubmissionsRoutes(app: FastifyInstance) {
  // Submit an item to an external ERP system. Admin-only: the caller picks the
  // API, the endpoint path and the fields, and the body is the raw row — an
  // ad-hoc push. Product pushes go through transition actions (erp_submit,
  // payload templates), which never call this route (army3).
  app.post<{
    Body: {
      collection: string
      item: string | number
      external_api: number
      endpoint_path: string
      payload_fields?: string[]
    }
  }>('/', { preHandler: requireAdmin }, async (req, reply) => {
    const { collection, item, external_api, endpoint_path, payload_fields } = req.body ?? {}
    if (!collection || item == null || !external_api || !endpoint_path) {
      return reply
        .code(400)
        .send({ error: 'collection, item, external_api and endpoint_path are required' })
    }
    if (/^(nivaro|directus)_/i.test(collection) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection)) {
      return reply.code(400).send({ error: 'System collections cannot be submitted' })
    }

    const row = (await db(collection).where({ id: item }).first()) as
      | Record<string, unknown>
      | undefined
    if (!row) return reply.code(404).send({ error: 'Item not found' })

    let body: Record<string, unknown>
    if (Array.isArray(payload_fields) && payload_fields.length > 0) {
      body = {}
      for (const f of payload_fields) {
        if (typeof f === 'string' && f in row) body[f] = row[f]
      }
    } else {
      body = { ...row }
    }

    // The body here is pure record data: no field may forge a body-secret placeholder.
    const safeBody = neutralizeSecretMarkers(body) as Record<string, unknown>
    const stored: StoredPayload = {
      endpoint_path,
      body: safeBody,
      secret_paths: secretPathsOf(safeBody)
    }
    // Another send of this push on the record with no answer (or none could be checked): the
    // partner may already have it — nothing goes out (erp-unanswered.ts).
    const hold = await unansweredHold({
      collection,
      item: String(item),
      apiId: Number(external_api),
      endpointPath: endpoint_path
    })
    if (hold) return reply.code(409).send({ error: hold.reason, code: 'UNANSWERED' })

    // Write-ahead: the row exists (`sending`, answer_by) before the partner can have the
    // request, and the answer lands on it; a process that stops mid-call leaves it `sending`.
    const now = new Date()
    // Probed once per tenant — a column this database hasn't run
    // migration 350 for fails the WHOLE insert, not just these two fields.
    const requesterFields = await requesterInsertFields(
      'nivaro_erp_submissions',
      req.user?.id ?? null,
      'api'
    )
    const [inserted] = await db('nivaro_erp_submissions')
      .insert({
        collection,
        item: String(item),
        external_api,
        external_ref: null,
        status: SENDING_STATUS,
        response: null,
        attempts: 0,
        last_error: null,
        payload: payloadWithAnswerBy(JSON.stringify(stored), answerByFor(now, RESEND_TIMEOUT_MS)),
        ...requesterFields,
        ...(await chainFields('nivaro_erp_submissions')),
        created_at: now,
        updated_at: now
      })
      .returning('*')
    const createdId = Number(
      inserted && typeof inserted === 'object' ? (inserted as ErpSubmissionRow).id : inserted
    )

    const outcome = await withChainStep(`submission:${createdId}`, async () => {
      const sent = await sendPayload(external_api, stored, req.user?.id)
      const { applySendOutcome } = await import('../services/erp-submission-status.js')
      await applySendOutcome({
        submissionId: createdId,
        outcome: sent,
        priorExternalRef: null,
        priorAttempts: 0,
        requestedBy: req.user?.id ?? null,
        requestedVia: 'api'
      })
      return sent
    })

    const created = (await db('nivaro_erp_submissions')
      .where({ id: createdId })
      .first()) as ErpSubmissionRow

    await logActivity({
      action: 'create',
      collection: 'nivaro_erp_submissions',
      item: String(created.id),
      user: req.user?.id,
      req,
      comment: `${collection}/${item} → api:${external_api} (${outcome.status})`
    })

    return reply.code(201).send({ data: serialize(created) })
  })

  // Submission history for an item (latest first)
  // #80 — payload archive search: "where did this REQ id go". Text LIKE over
  // the stored payload/response/error/external_ref, admin-only (the bodies
  // carry other records' data). Static path — registered BEFORE /:c/:i.
  // #528 — how much the push log weighs and what the retention pass will blank.
  app.get('/storage', { preHandler: requireAdmin }, async () => {
    const { erpSubmissionStorage } = await import('../services/erp-retention.js')
    return { data: await erpSubmissionStorage() }
  })
  app.post('/storage/prune', { preHandler: requireAdmin }, async (req) => {
    const { pruneErpSubmissionPayloads } = await import('../services/erp-retention.js')
    const r = await pruneErpSubmissionPayloads()
    await logActivity({
      action: 'erp-payload-prune',
      user: req.user?.id,
      collection: 'nivaro_erp_submissions',
      comment: r.days
        ? `${r.blanked} rows older than ${r.days}d blanked${r.more ? ' (more remain)' : ''}`
        : 'retention off — nothing blanked'
    })
    return { data: r }
  })

  app.get('/search', { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as {
      q?: string
      status?: string
      external_api?: string
      collection?: string
      days?: string
      limit?: string
    }
    const term = String(q.q ?? '').trim()
    if (term.length < 2) return reply.code(400).send({ error: 'q must be at least 2 characters' })
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50))
    const days = Math.min(365, Math.max(1, Number(q.days) || 90))
    const like = `%${term.replace(/[%_[]/g, (c) => `[${c}]`)}%`
    let query = db('nivaro_erp_submissions as s')
      .leftJoin('nivaro_external_apis as a', 'a.id', 's.external_api')
      .where('s.created_at', '>=', new Date(Date.now() - days * 86_400_000))
      .andWhere((b) => {
        b.where('s.payload', 'like', like)
          .orWhere('s.response', 'like', like)
          .orWhere('s.last_error', 'like', like)
          .orWhere('s.external_ref', 'like', like)
          .orWhere('s.item', 'like', like)
      })
    if (q.status && SEARCHABLE_STATUSES.has(q.status as RowStatus))
      query = query.andWhere('s.status', q.status)
    if (q.external_api) query = query.andWhere('s.external_api', Number(q.external_api))
    if (q.collection && /^[A-Za-z_][A-Za-z0-9_]*$/.test(q.collection))
      query = query.andWhere('s.collection', q.collection)
    const rows = (await query
      .orderBy('s.created_at', 'desc')
      .orderBy('s.id', 'desc')
      .limit(limit)
      .select('s.*', 'a.name as external_api_name')) as Array<
      ErpSubmissionRow & { external_api_name: string | null }
    >
    // Where the term sits — payload / response / error — so the row says why it matched.
    const lower = term.toLowerCase()
    // A partner's submissions span every collection it's pushed for — one
    // friendly-id lookup per collection covers the whole result page.
    const idsByCollection = new Map<string, Set<string>>()
    for (const r of rows) {
      if (!idsByCollection.has(r.collection)) idsByCollection.set(r.collection, new Set())
      idsByCollection.get(r.collection)?.add(String(r.item))
    }
    const recordLabels = new Map<string, string>()
    await Promise.all(
      [...idsByCollection].map(async ([collection, ids]) => {
        const resolved = await resolveFriendlyIds(collection, [...ids])
        for (const [id, label] of resolved) recordLabels.set(`${collection}:${id}`, label)
      })
    )
    const data = rows.map((r) => {
      const matched: string[] = []
      if ((r.payload ?? '').toLowerCase().includes(lower)) matched.push('payload')
      if ((r.response ?? '').toLowerCase().includes(lower)) matched.push('response')
      if ((r.last_error ?? '').toLowerCase().includes(lower)) matched.push('error')
      if ((r.external_ref ?? '').toLowerCase().includes(lower)) matched.push('external_ref')
      if (
        String(r.item ?? '')
          .toLowerCase()
          .includes(lower)
      )
        matched.push('item')
      return {
        ...serialize(r),
        external_api_name: r.external_api_name ?? null,
        record_label: recordLabels.get(`${r.collection}:${r.item}`) ?? String(r.item),
        matched
      }
    })
    // #18 — each failed push as one plain sentence + a Fix it target (raw stays on the row).
    return reply.send({ data: await explainSubmissions(data), limit, days })
  })

  // One push in full, for the Firefight drill-down (Task 15d): the stored
  // request/response, the partner, the obligation it closed or left open,
  // what sent it and who — plus the matching call-log rows and whether a
  // retry makes sense. Admin-only: the bodies carry other records' data.
  // One path segment, so `/:collection/:item` can never shadow it.
  app.get<{ Params: { id: string } }>('/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const raw = String(req.params.id)
    const id = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isSafeInteger(id) || id <= 0) return reply.code(404).send({ error: 'Not found' })
    const facts = await gatherSubmissionFacts(id, async (collection, item) => {
      const labels = await resolveFriendlyIds(collection, [item])
      return labels.get(item) ?? null
    })
    if (!facts) return reply.code(404).send({ error: 'Not found' })
    const row = facts.raw as unknown as ErpSubmissionRow & {
      error_class?: string | null
      requested_by?: string | null
      requested_via?: string | null
    }
    const [submission] = await explainSubmissions([
      {
        ...serialize(row),
        external_api_name: facts.api?.name ?? null,
        record_label: facts.record_label ?? String(row.item),
        error_class: row.error_class ?? null,
        requested_by: row.requested_by ?? null,
        requested_via: row.requested_via ?? null
      }
    ])
    const detail = buildSubmissionDetail(facts)
    // A send with no answer is settled on the ERP tab, not retried: the drill links to its row
    // there (absolute, so a headless host's console reaches admin).
    if (row.status === SENDING_STATUS) {
      const { adminBaseUrl } = await import('../admin-base.js')
      const q = new URLSearchParams({
        tab: 'erp',
        collection: row.collection,
        item: String(row.item),
        submission: String(row.id)
      })
      detail.retry = {
        ...detail.retry,
        review_url: `${adminBaseUrl() ?? ''}/integration-health?${q.toString()}`
      }
    }
    return { data: { submission, ...detail } }
  })

  // rt4 #10 — where each record's latest send to every partner stands (the record page's
  // pipeline row and the list row word it: services/send-status.ts). A GET so a list page
  // reads it with no write semantics; only records the caller can see answer.
  app.get<{ Querystring: { collection?: string; ids?: string } }>(
    '/send-status',
    { preHandler: authenticate },
    async (req, reply) => {
      const collection = String(req.query.collection ?? '').trim()
      const asked = [
        ...new Set(
          String(req.query.ids ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ]
      if (!collection) return reply.code(400).send({ error: 'collection is required' })
      if (asked.length > SEND_STATUS_MAX_IDS)
        return reply.code(400).send({ error: `At most ${SEND_STATUS_MAX_IDS} ids per request` })
      if (asked.length === 0) return { data: {} }
      let ids = asked
      if (!req.isAdmin) {
        if (isSystemCollection(collection)) return { data: {} }
        const seen = await visibleIds(await compileAccessGates(req.user!, collection), asked)
        // GUID keys come back in the database's spelling — compare case-blind.
        const upper = new Set([...seen].map((i) => i.toUpperCase()))
        ids = asked.filter((i) => upper.has(i.toUpperCase()))
        if (ids.length === 0) return { data: {} }
      }
      // rt6 #18 — retry plans read the retry sweeps' live schedules (admin overrides, pauses).
      const found = await readSendStatuses(collection, ids, {
        schedule: (sweep) => {
          const job = app.cron?.list?.().find((j) => j.id === sweep)
          return job
            ? {
                expression: job.expression,
                timezone: job.timezone ?? null,
                paused: job.paused === true
              }
            : null
        },
        remediationOn: async () => {
          const { allObligationKinds } = await import('../services/integration-obligations.js')
          if (allObligationKinds().length === 0) return false
          const { remediationEnabled } = await import('../services/integration-remediation.js')
          return remediationEnabled()
        }
      })
      // Answer under the ids as asked (the database may spell a GUID differently).
      const byUpper = new Map(Object.entries(found).map(([k, v]) => [k.toUpperCase(), v]))
      // One record (its page): may the viewer send a failed request again? The same gate
      // as POST /:id/retry (may update the record; the post-approval admin tier does not hold).
      if (ids.length === 1) {
        const facts = byUpper.get(ids[0].toUpperCase()) ?? []
        const resendable = facts.filter(
          (f) =>
            (f.status === 'failed' || f.status === 'rejected') &&
            f.no_retry !== 'there is nothing stored to send'
        )
        if (resendable.length > 0) {
          const refusal = await recordRefusal(req, collection, ids[0], 'update', {
            adminOnlyTier: false
          }).catch(() => ({ code: 403 }))
          const holds = await adminOrHolds(req, INTEGRATIONS_RETRY).catch(() => false)
          for (const f of resendable) f.can_resend = !refusal && holds
        }
      }
      const data: Record<string, unknown> = {}
      for (const id of ids) {
        const facts = byUpper.get(id.toUpperCase())
        if (facts) data[id] = facts
      }
      return { data }
    }
  )

  app.get<{ Params: { collection: string; item: string } }>(
    '/:collection/:item',
    { preHandler: authenticate },
    async (req, reply) => {
      const { collection, item } = req.params
      const refusal = await recordRefusal(req, collection, item, 'read')
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      const rows = (await db('nivaro_erp_submissions')
        .where({ collection, item })
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')) as ErpSubmissionRow[]
      // Resolve external API display names — ids alone mean nothing to users,
      // and /external-apis is admin-only so the client can't look them up.
      const apiIds = [...new Set(rows.map((r) => r.external_api).filter((v) => v != null))]
      const names = apiIds.length
        ? new Map(
            (
              (await db('nivaro_external_apis')
                .whereIn('id', apiIds as number[])
                .select('id', 'name')) as Array<{ id: number; name: string }>
            ).map((a) => [a.id, a.name])
          )
        : new Map<number, string>()
      return {
        data: await explainSubmissions(
          rows.map((r) => ({
            ...serialize(r),
            external_api_name: r.external_api != null ? (names.get(r.external_api) ?? null) : null
          })),
          undefined,
          req.isAdmin === true
        )
      }
    }
  )

  // Every attempt of one submission, oldest first (migration 347). Attempts
  // made before history was kept have no row; the submission itself always
  // stands in for its newest attempt, and `unrecorded` says how many earlier
  // ones are gone.
  app.get<{ Params: { id: string } }>(
    '/:id/attempts',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!Number.isInteger(id)) return reply.code(400).send({ error: 'Invalid id' })
      const row = (await db('nivaro_erp_submissions').where({ id }).first()) as
        | ErpSubmissionRow
        | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const refusal = await recordRefusal(req, row.collection, String(row.item), 'read')
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      const stored = (await db('nivaro_erp_submission_attempts')
        .where({ submission_id: id })
        .orderBy('attempt', 'asc')
        .catch(() => [])) as Array<{
        attempt: number
        status: string
        http_status: number | null
        payload: string | null
        response: string | null
        error: string | null
        source: string
        recorded_at: Date
      }>
      const toAttempt = (a: (typeof stored)[number]) => {
        const p = parseJson<StoredPayload>(a.payload)
        return {
          attempt: a.attempt,
          status: a.status,
          http_status: a.http_status,
          error: a.error,
          source: a.source,
          at: a.recorded_at,
          endpoint_path: p?.endpoint_path ?? null,
          payload: p?.body ?? null,
          response: parseJson(a.response) ?? a.response ?? null
        }
      }
      const attempts = stored.map(toAttempt)
      const newest = Math.max(1, row.attempts ?? 1)
      if (!attempts.some((a) => a.attempt === newest)) {
        const current = serialize(row)
        attempts.push({
          attempt: newest,
          status: current.status,
          http_status: null,
          error: current.last_error,
          source: 'current',
          at: row.updated_at ?? row.created_at,
          endpoint_path: current.endpoint_path,
          payload: current.payload,
          response: current.response
        })
      }
      // Attempts that predate this history: the per-call log (retries and
      // transition sends always write one) usually still holds them. Match
      // on the same API, the submission's time window and an identical body.
      if (attempts.length < newest) {
        const sentBody = serialize(row).payload
        const from = new Date(new Date(row.created_at).getTime() - 10_000)
        const to = new Date(new Date(row.updated_at ?? row.created_at).getTime() + 10_000)
        const logs =
          sentBody != null
            ? ((await db('nivaro_external_api_logs')
                .where({ api_id: row.external_api })
                .whereIn('triggered_by', ['erp-submission', 'transition-action'])
                .whereBetween('created_at', [from, to])
                .orderBy('id', 'desc')
                .limit(50)
                .select('request_body', 'response_status', 'response_body', 'error', 'created_at')
                .catch(() => [])) as Array<{
                request_body: string | null
                response_status: number | null
                response_body: string | null
                error: string | null
                created_at: Date
              }>)
            : []
        const near = (t: Date) =>
          attempts.some((a) => Math.abs(new Date(a.at).getTime() - new Date(t).getTime()) < 5_000)
        const taken = new Set(attempts.map((a) => a.attempt))
        let next = newest
        for (const log of logs) {
          // The call log masks secrets in its bodies — sameLoggedBody compares
          // the masked forms, so a payload carrying a token still matches.
          if (!sameLoggedBody(log.request_body, sentBody) || near(log.created_at)) continue
          while (next >= 1 && taken.has(next)) next--
          if (next < 1) break
          const failed = log.error != null || (log.response_status ?? 0) >= 400
          attempts.push({
            attempt: next,
            status: failed ? 'failed' : 'sent',
            http_status: log.response_status,
            error:
              log.error ?? (failed && log.response_status ? `HTTP ${log.response_status}` : null),
            source: 'call-log',
            at: log.created_at,
            endpoint_path: serialize(row).endpoint_path,
            payload: sentBody,
            response: (() => {
              const masked = maskBodySecrets(log.response_body)
              return parseJson(masked) ?? masked ?? null
            })()
          })
          taken.add(next)
        }
        attempts.sort((a, b) => a.attempt - b.attempt)
      }
      const unrecorded = Math.max(0, newest - attempts.length)
      return { data: { attempts: attempts.reverse(), total: newest, unrecorded } }
    }
  )

  // Retry a submission — re-sends the same stored payload
  app.post<{ Params: { id: string } }>(
    '/:id/retry',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = Number(req.params.id)
      const row = (await db('nivaro_erp_submissions').where({ id }).first()) as
        | ErpSubmissionRow
        | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      // Special permission core.integrations.retry (every role holds it from its first seeding).
      if (!(await adminOrHolds(req, INTEGRATIONS_RETRY)))
        return reply.code(403).send(RETRY_NOT_HELD)
      // A retry re-sends the stored payload, like the record's Push button: the
      // post-approval admin-only tier does not hold it (the approval tier does).
      const refusal = await recordRefusal(req, row.collection, String(row.item), 'update', {
        adminOnlyTier: false
      })
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      // A send that never got an answer may already be at the partner: nobody re-sends it, admins
      // included, until someone has checked there and marked it (resolve-unanswered below).
      if (row.status === SENDING_STATUS) return reply.code(409).send(UNANSWERED_RETRY)
      // A pending or accepted push already reached the partner — re-sending it
      // by hand makes a duplicate order. Admins (Firefight, traffic map) may.
      if (!req.isAdmin && !RESENDABLE.has(row.status as ErpStatus)) {
        return reply.code(409).send({
          error: `This submission is ${row.status} — only failed or rejected pushes can be retried`,
          code: 'NOT_RETRYABLE'
        })
      }

      const stored = parseJson<StoredPayload>(row.payload)
      if (!stored?.endpoint_path) {
        return reply.code(400).send({ error: 'Submission has no stored payload to retry' })
      }
      if (!hasResendableBody(stored)) return reply.code(409).send(NO_BODY)

      // A retry's call log and attempt row hang under the submission it
      // retries; one helper for the row update + obligation (#628) so this
      // route can never drift from the bulk paths about what a retry touches.
      let outcome: SendOutcome
      try {
        outcome = await retrySubmissionRow(row, req.user?.id ?? null)
      } catch (err) {
        if (err instanceof UnansweredSendError)
          return reply.code(409).send({ error: err.message, code: err.code })
        throw err
      }
      // #1217: a person retrying the push is the retry a held auto transition
      // was waiting for — it may fire again on the next evaluation.
      await clearAutoFailures({ collection: row.collection, item: String(row.item) })

      const updated = (await db('nivaro_erp_submissions').where({ id }).first()) as ErpSubmissionRow

      await logActivity({
        action: 'update',
        collection: 'nivaro_erp_submissions',
        item: String(id),
        user: req.user?.id,
        req,
        comment: `retry #${updated.attempts} (${outcome.status})`
      })

      return { data: serialize(updated) }
    }
  )

  // Bulk retry (#79): re-send a batch of FAILED submissions sequentially —
  // parallel retries against the same ERP invite rate-limit trouble. Per-id
  // outcomes come back so the caller can name what recovered.
  app.post<{ Body: { ids?: number[] } }>(
    '/bulk-retry',
    { preHandler: authenticate },
    async (req, reply) => {
      const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [])
        .map(Number)
        .filter((n) => Number.isFinite(n))
        .slice(0, 100)
      if (ids.length === 0) return reply.code(400).send({ error: 'No submission ids' })
      if (!(await adminOrHolds(req, INTEGRATIONS_RETRY)))
        return reply.code(403).send(RETRY_NOT_HELD)
      const results: Array<{ id: number; status: string; error?: string }> = []
      for (const id of ids) {
        const row = (await db('nivaro_erp_submissions').where({ id }).first()) as
          | ErpSubmissionRow
          | undefined
        if (!row) {
          results.push({ id, status: 'missing' })
          continue
        }
        if (row.status !== 'failed' && row.status !== 'rejected') {
          results.push({ id, status: 'skipped', error: `already ${row.status}` })
          continue
        }
        const refusal = await recordRefusal(req, row.collection, String(row.item), 'update', {
          adminOnlyTier: false
        })
        if (refusal) {
          // Hidden records read as missing, the same as the single route.
          results.push({ id, status: refusal.code === 404 ? 'missing' : 'forbidden' })
          continue
        }
        const stored = parseJson<StoredPayload>(row.payload)
        if (!stored?.endpoint_path) {
          results.push({ id, status: 'skipped', error: 'no stored payload' })
          continue
        }
        if (!hasResendableBody(stored)) {
          results.push({ id, status: 'skipped', error: NO_BODY.message })
          continue
        }
        try {
          // The shared retry sequence (applySendOutcome writes error_class,
          // #628; the obligation moves with it) — a bulk-recovered submission
          // can neither hide from runRetryPass nor leave an obligation behind.
          const outcome = await retrySubmissionRow(row, req.user?.id ?? null)
          // #1217: a person retrying the push is the retry a held auto transition
          // was waiting for — it may fire again on the next evaluation.
          await clearAutoFailures({ collection: row.collection, item: String(row.item) })
          results.push({ id, status: outcome.status, error: outcome.error ?? undefined })
        } catch (err) {
          results.push({
            id,
            // Held by an unanswered send: nothing went out.
            status: err instanceof UnansweredSendError ? 'skipped' : 'error',
            error: err instanceof Error ? err.message : String(err)
          })
        }
      }
      const recovered = results.filter(
        (r) => r.status === 'pending' || r.status === 'accepted'
      ).length
      await logActivity({
        action: 'erp-bulk-retry',
        user: req.user?.id,
        comment: `${ids.length} retried, ${recovered} landed`,
        req
      })
      return { data: { results, recovered } }
    }
  )

  // A send that never got an answer (status `sending`, past its own timeout): an administrator
  // checked the partner and says what happened. not_received → failed, so the next press of the
  // move sends again; received → accepted (the order number may be noted). The record's own
  // fields are not touched either way. A person only: an administrator on their own session.
  app.post<{
    Params: { id: string }
    Body: { outcome?: unknown; order_ref?: unknown; note?: unknown }
  }>(
    '/:id/resolve-unanswered',
    { preHandler: requireAdminOrPermission(INTEGRATIONS_RESOLVE_UNANSWERED) },
    async (req, reply) => {
      // An administrator — or a holder of core.integrations.resolve_unanswered — signed in as
      // themselves: never a key, a token, a View-as or a connected app.
      if (req.isAdmin ? !maintenanceExemptCaller(req) : !signedInAsThemselves(req)) {
        return reply.code(403).send({
          error: 'Only a person signed in as themselves can mark a send received or not.',
          code: 'PERSON_ONLY'
        })
      }
      const outcome = req.body?.outcome
      if (outcome !== 'received' && outcome !== 'not_received') {
        return reply.code(400).send({ error: "outcome must be 'received' or 'not_received'" })
      }
      const text = (v: unknown, max: number) =>
        typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
      const orderRef = text(req.body?.order_ref, 255)
      const note = text(req.body?.note, 500)
      const raw = String(req.params.id)
      const id = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
      if (!Number.isSafeInteger(id) || id <= 0) return reply.code(404).send({ error: 'Not found' })
      const row = (await db('nivaro_erp_submissions').where({ id }).first()) as
        | (ErpSubmissionRow & { error_class?: string | null })
        | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      // A holder (not an administrator): the record judged as them, as a retry is — they must be
      // able to change it.
      if (!req.isAdmin) {
        const refusal = await recordRefusal(req, row.collection, String(row.item), 'update', {
          adminOnlyTier: false
        })
        if (refusal) return reply.code(refusal.code).send(refusal.body)
      }
      // The record judged as this administrator: a restricting User Scope binds admins too.
      if (req.isAdmin) {
        try {
          await assertInstanceAccess(
            req.user,
            true,
            row.collection,
            String(row.item),
            undefined,
            'read'
          )
        } catch (err) {
          if (err instanceof InstanceAccessError) {
            return err.statusCode === 404
              ? reply.code(404).send({ error: 'Not found' })
              : reply.code(403).send({ error: 'Forbidden' })
          }
          throw err
        }
      }
      if (row.status !== SENDING_STATUS) {
        return reply.code(409).send({
          error: `This send already has an outcome (${row.status}).`,
          code: 'NOT_UNANSWERED'
        })
      }
      if (!isUnansweredStale(row)) {
        return reply.code(409).send({
          error: 'This send may still get its answer. Wait a few minutes, then check again.',
          code: 'STILL_SENDING',
          answer_by: new Date(answerDeadline(row)).toISOString()
        })
      }
      const u = req.user as {
        first_name?: string | null
        last_name?: string | null
        email?: string
      }
      const name =
        [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.email || 'an administrator'
      const received = outcome === 'received'
      const status: ErpStatus = received ? 'accepted' : 'failed'
      const won = Number(
        await db('nivaro_erp_submissions')
          .where({ id, status: SENDING_STATUS })
          .update(
            received
              ? {
                  status,
                  external_ref: orderRef ?? row.external_ref ?? null,
                  last_error: null,
                  error_class: null,
                  response: JSON.stringify({
                    checked_by: name,
                    outcome: 'received',
                    order_ref: orderRef,
                    note
                  }),
                  updated_at: new Date()
                }
              : {
                  status,
                  last_error: `Checked by ${name}: not received${note ? `. ${note}` : ''}`,
                  // Never picked up by an automatic resend: the next press of the move sends it.
                  error_class: 'validation',
                  updated_at: new Date()
                }
          )
      )
      if (won !== 1) {
        return reply.code(409).send({
          error: 'Someone else marked this send a moment ago.',
          code: 'NOT_UNANSWERED'
        })
      }
      await propagateSubmissionStatus({
        submissionId: id,
        status,
        error: received ? null : `Checked by ${name}: not received`,
        obligationId: row.obligation_id
      })
      const { announceSubmissionAspect } = await import('../services/record-events.js')
      void announceSubmissionAspect(id)
      // A held automatic move may run again: what it was waiting on is settled.
      await clearAutoFailures({ collection: row.collection, item: String(row.item) })
      await logActivity({
        action: 'update',
        collection: 'nivaro_erp_submissions',
        item: String(id),
        user: req.user?.id,
        req,
        comment:
          `unanswered send marked ${received ? 'received' : 'not received'} (${row.collection}/${row.item})${
            orderRef ? ` — order ${orderRef}` : ''
          }${note ? ` — ${note}` : ''}`.slice(0, 500)
      })
      const updated = (await db('nivaro_erp_submissions').where({ id }).first()) as ErpSubmissionRow
      return {
        data: serialize(updated),
        message: received
          ? "Marked as received. The record's own fields (order number, status) were not changed: set them on the record."
          : 'Marked as not received. It is sent again the next time the move is pressed.'
      }
    }
  )

  // Manual status override — for webhook-driven updates from the ERP side
  app.patch<{
    Params: { id: string }
    Body: { status: ErpStatus; external_ref?: string | null }
  }>('/:id/status', { preHandler: requireAdmin }, async (req, reply) => {
    const id = Number(req.params.id)
    const { status, external_ref } = req.body ?? {}
    if (!status || !ERP_STATUSES.has(status)) {
      return reply
        .code(400)
        .send({ error: `status must be one of: ${Array.from(ERP_STATUSES).join(', ')}` })
    }

    const row = (await db('nivaro_erp_submissions').where({ id }).first()) as
      | ErpSubmissionRow
      | undefined
    if (!row) return reply.code(404).send({ error: 'Not found' })

    // Same shared function every real send uses — #628: classified from
    // what THIS row already knows (its own stored last_error/response),
    // never from a live call, since this route never reaches a partner at
    // all, it only records what one told us some other way (a webhook).
    const { applySendOutcome } = await import('../services/erp-submission-status.js')
    await applySendOutcome({
      submissionId: id,
      outcome: {
        status,
        external_ref: external_ref ?? null,
        error: row.last_error,
        response: parseJson(row.response) ?? row.response ?? null
      },
      priorExternalRef: row.external_ref,
      priorAttempts: row.attempts,
      // …and for the same reason it is not an ATTEMPT: nothing was sent, so
      // counting one here would silently spend a rung of the retry ladder
      // every time an admin corrected a status.
      attempted: false
    })
    // applySendOutcome's own `?? priorExternalRef` fallback cannot express
    // "clear it to null" — null there reads as "no new info", which is
    // correct for a real send (a response legitimately not mentioning a ref
    // means "unknown", not "erase it"). This route is the one caller that
    // ever needs an EXPLICIT clear, so it is the one extra write, and only
    // when the caller actually asked for it.
    if (external_ref === null) {
      await db('nivaro_erp_submissions').where({ id }).update({ external_ref: null })
    }
    await propagateSubmissionStatus({
      submissionId: id,
      status,
      error: null,
      obligationId: row.obligation_id
    })

    const updated = (await db('nivaro_erp_submissions').where({ id }).first()) as ErpSubmissionRow

    await logActivity({
      action: 'update',
      collection: 'nivaro_erp_submissions',
      item: String(id),
      user: req.user?.id,
      req,
      comment: `status override → ${status}`
    })

    return { data: serialize(updated) }
  })
}

/**
 * Auto-retry sweep (#469): failed submissions whose external API declares a
 * retry_policy ({max_attempts, backoff_minutes}) retry on a backoff schedule
 * instead of waiting for a human. next_retry_at is stamped after each failed
 * attempt; a landed retry clears it. Manual /retry keeps working regardless.
 */
export async function runErpAutoRetries(): Promise<{ attempted: number; landed: number }> {
  const apis = (await db('nivaro_external_apis')
    .whereNotNull('retry_policy')
    .select('id', 'retry_policy')) as Array<{ id: number; retry_policy: string | null }>
  const policies = new Map<number, { max_attempts: number; backoff_minutes: number }>()
  for (const a of apis) {
    const p = parseJson<{ max_attempts?: number; backoff_minutes?: number }>(a.retry_policy)
    const max = Number(p?.max_attempts)
    const backoff = Number(p?.backoff_minutes)
    if (Number.isFinite(max) && max > 0 && Number.isFinite(backoff) && backoff > 0) {
      policies.set(a.id, { max_attempts: Math.min(10, max), backoff_minutes: backoff })
    }
  }
  if (policies.size === 0) return { attempted: 0, landed: 0 }

  const now = new Date()
  const rows = (await db('nivaro_erp_submissions')
    .where('status', 'failed')
    .whereIn('external_api', [...policies.keys()])
    .where((qb) => qb.whereNull('next_retry_at').orWhere('next_retry_at', '<=', now))
    // #628 — never re-send what repetition cannot fix. NULL passes: rows
    // written before this migration carry no classification and keep their
    // old (retry) behaviour rather than being silently excluded.
    .where((qb) =>
      qb.whereNull('error_class').orWhereNotIn('error_class', ['validation', 'not_found'])
    )
    .orderBy('id', 'asc')
    .limit(25)) as ErpSubmissionRow[]

  let attempted = 0
  let landed = 0
  for (const row of rows) {
    const policy = policies.get(row.external_api)
    if (!policy) continue
    const retries = Number((row as unknown as { retry_count?: number }).retry_count ?? 0)
    if (retries >= policy.max_attempts) continue
    const stored = parseJson<StoredPayload>(row.payload)
    if (!stored?.endpoint_path) continue
    if (!hasResendableBody(stored)) {
      // Nothing to send, ever: classify it so this sweep (and the remediation ladder) stop
      // selecting it — a row from before render failures were recorded as 'validation'.
      await db('nivaro_erp_submissions')
        .where({ id: row.id })
        .update({ error_class: 'validation' })
        .catch(() => {})
      continue
    }
    // Held by an unanswered send of the same push (or one that could not be checked):
    // nothing goes out; the next tick looks again.
    try {
      await startResend(row, stored.endpoint_path)
    } catch (err) {
      if (err instanceof UnansweredSendError) continue
      throw err
    }
    attempted++
    // Each retry's call log + attempt row nest under the submission it retries.
    const outcome = await withChainStep(`submission:${row.id}`, async () => {
      const sent = await sendPayload(row.external_api, stored, undefined)
      const ok = sent.status !== 'failed'
      // ONE write to the row: the shared columns (#628: incl. error_class) plus
      // this sweep's own backoff bookkeeping (retry_count/next_retry_at, which
      // applySendOutcome knows nothing about) merged into the same .update().
      const { applySendOutcome } = await import('../services/erp-submission-status.js')
      await applySendOutcome({
        submissionId: row.id,
        outcome: sent,
        priorExternalRef: row.external_ref,
        priorAttempts: row.attempts,
        requestedBy: null,
        requestedVia: 'cron',
        extra: {
          retry_count: retries + 1,
          // Exponential-ish backoff: base * 2^retries, capped at a day.
          next_retry_at: ok
            ? null
            : new Date(
                now.getTime() + Math.min(1440, policy.backoff_minutes * 2 ** retries) * 60_000
              )
        }
      })
      return sent
    })
    if (outcome.status !== 'failed') landed++
    await propagateSubmissionStatus({
      submissionId: row.id,
      status: outcome.status,
      error: outcome.error,
      obligationId: row.obligation_id
    })
  }
  return { attempted, landed }
}
