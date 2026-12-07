import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { castText } from '../db/sql-dialect.js'
import { isMalformedIdRefusal } from '../lib/bad-id-param.js'
import { BracketFilterError, foldBracketFilter } from '../lib/bracket-filter.js'
import { csvFormulaSafe } from '../lib/csv-formula.js'
import { describeDbRefusal, describeValueRefusal, reasonWithoutSql } from '../lib/db-refusal.js'
import { authenticate } from '../middleware/authenticate.js'
import { resolveWorkspace } from '../middleware/workspace.js'
import { outOfViewReason } from '../services/access-explain.js'
import { logActivity } from '../services/activity.js'
import { markActivityBurst } from '../services/activity-scope.js'
import { bulkResultKey } from '../services/app-redis-keys.js'
import {
  type AutoIdToken,
  autoIdFieldsFor,
  dbLookups,
  extractSuffix,
  parseAutoIdPattern,
  resolveAutoIdPattern,
  resolveAutoIdTokensDetailed,
  validateAutoIdPattern
} from '../services/auto-ids.js'
import { clearAutoFailures } from '../services/auto-transition-memory.js'
import {
  BATCH_READ_MAX,
  type BatchReadInput,
  batchReadRefusal,
  parseBatchRead
} from '../services/batch-read.js'
import { findRecordInstance } from '../services/branch-instances.js'
import { builtinAllowed, valueUnchanged } from '../services/bulk-actions.js'
import { withChainStep } from '../services/chain.js'
import { noteDbRefusal } from '../services/error-enrich.js'
import {
  assertExportDiskRoom,
  ExportAborted,
  ExportBudget,
  ExportTextWriter,
  exportErrorAnswer,
  NdjsonSpool,
  sendExportFile
} from '../services/export-files.js'
import type { ExportJob } from '../services/export-handoff.js'
import type { ExportPrincipal } from '../services/export-kinds.js'
import { type ExportLimitKey, exportLimit, readExportLimit } from '../services/export-limits.js'
import { ExportPager, keysetEligible } from '../services/export-paging.js'
import {
  backgroundRefusal,
  decideBackground,
  type ExportContext,
  type ExportFile,
  ExportRunError,
  exportMayHandOff,
  noteExportDuration,
  parseBackgroundMode,
  startExportRun
} from '../services/export-runs.js'
import { isFilesCollection } from '../services/help-video-files.js'
import { idempotencyPreHandler } from '../services/idempotency.js'
import { instanceAccessAllowed } from '../services/instance-guard.js'
import { editLockRefusal } from '../services/item-lock-guard.js'
import {
  actualColumnName,
  aggregateItems,
  CollectionNotFoundError,
  type CreateOutcome,
  createOne,
  createOneReported,
  deleteOne,
  ForbiddenError,
  getActualColumns,
  idFitsCollection,
  LIST_READ_MAX,
  ListTimeoutError,
  readItems,
  readOne,
  rehearseCreate,
  rehearseUpdate,
  serverBuiltFilter,
  updateOne,
  upsertInfoOf,
  upsertKeysOf
} from '../services/items.js'
import { startJobRun } from '../services/job-runs.js'
import { openBulkRowProgress } from '../services/live-progress.js'
import {
  type GateInstance,
  type GateTransition,
  manualTransitionRefusal
} from '../services/manual-transition-gate.js'
import { can, getAllowedFields } from '../services/permissions.js'
import { parseJson, type WorkflowTransition } from '../services/pipeline-engine.js'
import { clientGoneSignal, withReadGate } from '../services/read-gate.js'
import { queueForeignAspect } from '../services/related-announce.js'
import { permissionsForLists, roleListMatches } from '../services/role-list-access.js'
import { hookNarrowedOn } from '../services/search-fields.js'
import {
  isSecretColumn,
  isSystemCollection,
  sensitiveColumns
} from '../services/system-collections.js'
import { registerTempCacheHooks } from '../services/traffic-actions/temp-cache.js'
import { claimTransition, TransitionDuplicateError } from '../services/transition-guard.js'
import {
  roleMessage,
  roleNames,
  TRANSITION_FORBIDDEN
} from '../services/transition-refusal-words.js'
import { runUnit } from '../services/unit-of-work.js'
import { TransitionBlockedError } from '../services/workflow-actions.js'
import { applyTransition, runAutoTransitions } from '../services/workflow-transitions.js'
import type { ItemsQuery, User } from '../types.js'
import { registerBulkFieldsRoute } from './bulk-fields.js'

/**
 * A write whose own read-back the writer cannot see (a User Scope or row
 * filter excludes the record as written — a workflow with no Zone yet): the
 * write DID happen, so the answer carries the id and says why it is hidden
 * instead of a bare null that clients read as a failure (and retried into a
 * duplicate). Shared by every create/update answer in this file.
 */
async function outOfViewMeta(
  req: FastifyRequest,
  collection: string,
  id: string | number
): Promise<{ id: string | number; readable: false; reason: string | null }> {
  const reason = await outOfViewReason(req.user!, !!req.isAdmin, collection, id)
  return { id, readable: false, reason }
}

/**
 * field → [before, after] for a child row edited from its parent's page (army 6 H1): only
 * fields both reads carry (each read was the caller's own), the primary key never.
 */
export function childChanges(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): Record<string, [unknown, unknown]> {
  const out: Record<string, [unknown, unknown]> = {}
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return out
  for (const [k, v] of Object.entries(after)) {
    if (k === 'id' || !(k in before)) continue
    const was = before[k]
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) continue
    if (was !== null && typeof was === 'object' && !(was instanceof Date)) continue
    if (JSON.stringify(was ?? null) !== JSON.stringify(v ?? null)) out[k] = [was ?? null, v ?? null]
  }
  return out
}

/**
 * `?state=` / `?state_comment=` on an update: the body's `$state` / `$state_comment`
 * (services/update-state.ts), as `?start_state=` is the create's. The body's own wins.
 */
export function stateFromQuery(body: unknown, q: Record<string, unknown>): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  const b = body as Record<string, unknown>
  for (const [param, key] of [
    ['state', '$state'],
    ['state_comment', '$state_comment']
  ] as const) {
    const v = q[param]
    if (typeof v === 'string' && v.trim() !== '' && b[key] == null) b[key] = v.trim()
  }
}

function handleError(err: unknown, reply: FastifyReply): FastifyReply {
  // `/items/:collection/abc`: no such record on every database (lib/bad-id-param.ts) — before
  // the value refusal, which read Postgres's "invalid input syntax" as a 400 type mismatch.
  if (
    (err as { statusCode?: unknown })?.statusCode == null &&
    isMalformedIdRefusal(err, reply.request.params)
  )
    return reply.code(404).send({ error: 'Not found' })
  // A value the caller sent (an id, a filter value, a field) that the column
  // cannot hold: their mistake, not a server fault (never in the global handler).
  const valueRefusal =
    (err as { statusCode?: unknown })?.statusCode == null ? describeValueRefusal(err) : null
  if (valueRefusal) {
    // The answer names the field by its label (services/error-enrich.ts).
    noteDbRefusal(reply.request, err)
    return reply
      .code(valueRefusal.status)
      .send({ error: valueRefusal.message, code: valueRefusal.code })
  }
  // Defence in depth for a read naming a field no check caught (army 6 N2): the driver's
  // "Invalid column name 'x'" is the caller's unknown field, never a 500 carrying SQL text.
  if (
    reply.request.method === 'GET' &&
    (err as { statusCode?: unknown })?.statusCode == null &&
    /\bInvalid column name\b/i.test(String((err as { message?: unknown })?.message ?? ''))
  ) {
    return reply.code(400).send({
      error: 'A requested field does not exist on this collection',
      code: 'UNKNOWN_FIELD'
    })
  }
  if (err instanceof CollectionNotFoundError) {
    const code = (err as { code?: string }).code
    return reply.code(404).send({ error: err.message, ...(code ? { code } : {}) })
  } else if (err instanceof ForbiddenError) {
    return reply.code(403).send({ error: 'Forbidden' })
  } else if (err instanceof ListTimeoutError) {
    // Sent here, not by the global handler, which drops `code` from 5xx bodies:
    // clients key their "took too long — Retry" state on LIST_TIMEOUT.
    reply.request.log.warn({ url: reply.request.url }, 'list read timed out')
    return reply.code(503).send({
      statusCode: 503,
      error: 'Service Unavailable',
      message: err.message,
      code: err.code
    })
  }
  throw err
}

// ─── CSV helpers (no external dependency) ─────────────────────────────────────

/** One CSV cell of the items export. */
function escapeCsv(v: unknown): string {
  if (v == null) return ''
  // `=HYPERLINK(…)` in a record value must open as text, not a formula (dates → ISO there too).
  const s = csvFormulaSafe(v)
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export interface ItemsExportQuery {
  format?: string
  fields?: string
  filter?: string
  sort?: string
}

export interface ItemsExportFile extends ExportFile {
  format: 'csv' | 'json'
  truncated: boolean
}

/**
 * GET /items/:collection/export's file — the synchronous answer and the background job run
 * exactly this. One read returns at most LIST_READ_MAX rows, so it pages with offset, ordered
 * by id as a tie-break so pages neither repeat nor skip rows, as the caller (`reqLike` carries
 * the list's `conditions`). `opts.ctx` reports rows done / total and stops between pages on
 * Cancel; `opts.gate` wraps each page read (the background job takes a heavy-read slot per
 * page instead of one for the whole file).
 *
 * Streamed (services/export-files.ts): each page is written to a temp file as it is read, never
 * held — the file is the same text the in-memory build made. Without `fields` the CSV's columns
 * are the union of every row's keys (in first-seen order), only known at the end: rows then go
 * through a spool of finished cells first. The caller removes the returned file.
 */
export async function buildItemsExport(
  user: User,
  collection: string,
  q: ItemsExportQuery,
  parsedFilter: Record<string, unknown> | undefined,
  reqLike: unknown,
  workspaceId: string | undefined,
  opts: {
    ctx?: ExportContext
    gate?: <T>(fn: () => Promise<T>) => Promise<T>
    /** Which export limit bounds this build: `request_rows` for an answer made in the request
     *  (the default), `file_rows` for a background run. */
    limitKey?: ExportLimitKey
    /** Aborted when the caller of a synchronous export leaves: stop between pages. */
    signal?: AbortSignal
  } = {}
): Promise<ItemsExportFile> {
  const { ctx, signal } = opts
  const gate = opts.gate ?? (<T>(fn: () => Promise<T>) => fn())
  await assertExportDiskRoom()
  // Most rows this file holds (Settings → Export limits): the request cap unless a background run.
  const maxRows = await readExportLimit(opts.limitKey ?? 'request_rows')
  const format = q.format === 'json' ? 'json' : 'csv'
  const sort = q.sort?.split(',').filter(Boolean) ?? []
  const hasId = [...(await getActualColumns(collection))].some((c) => c.toLowerCase() === 'id')
  if (hasId && !sort.some((s) => s.replace(/^-/, '').toLowerCase() === 'id')) sort.push('id')
  const query: ItemsQuery = {
    fields: q.fields?.split(','),
    sort,
    limit: LIST_READ_MAX,
    filter: parsedFilter
  }
  // Keyset on id for the default order of a table keyed by an integer id, OFFSET otherwise
  // (services/export-paging.ts).
  const pager = new ExportPager(sort, query.fields, parsedFilter, await keysetEligible(collection))
  // One byte budget for every file of this export (output + spool): max_file_mb in all.
  const budget = new ExportBudget()
  // Field set: explicit query fields, else the union of keys from the rows.
  // `fields=*` (or a list of only `*`) means every column, like no list: an empty list wrote a
  // file of blank rows (staging 2026-11-18, 230,338 empty lines).
  const listed = q.fields ? q.fields.split(',').filter((f) => f && f !== '*') : []
  const fields = listed.length > 0 ? listed : null
  const stopIfGone = async () => {
    if (signal?.aborted) throw new ExportAborted()
    await ctx?.throwIfCancelled()
  }

  let out: ExportTextWriter | null = null
  let spool: NdjsonSpool | null = null
  try {
    out = await ExportTextWriter.open(format === 'json' ? '.json' : '.csv', budget)
    const keys = new Set<string>()
    if (format === 'json') await out.write('{"data":[')
    else if (fields) await out.write(fields.map(escapeCsv).join(','))
    else spool = await NdjsonSpool.open(budget)

    let rows = 0
    let truncated = false
    let total: number | null = null
    for (let offset = 0; ; offset += LIST_READ_MAX) {
      await stopIfGone()
      if (rows >= maxRows) {
        const next = pager.page(maxRows)
        const more = await gate(() =>
          readItems(
            user,
            collection,
            { ...query, ...next, fields: ['id'], limit: 1, count: false },
            reqLike as never,
            workspaceId
          )
        )
        truncated = more.data.length > 0
        break
      }
      // Only the background job counts the whole set (its progress says "of N"). A page never
      // asks past the limit (a limit that is not a multiple of LIST_READ_MAX holds exactly).
      const asked = Math.min(LIST_READ_MAX, maxRows - rows)
      const next = pager.page(offset)
      const page = await gate(() =>
        readItems(
          user,
          collection,
          { ...query, ...next, limit: asked, count: !!ctx && offset === 0 },
          reqLike as never,
          workspaceId
        )
      )
      if (ctx && offset === 0 && typeof page.total === 'number')
        total = Math.min(page.total, maxRows)
      const data = page.data as Record<string, unknown>[]
      pager.saw(data)
      if (format === 'json') {
        let text = ''
        for (const r of data) text += `${rows++ > 0 ? ',' : ''}${JSON.stringify(r)}`
        await out.write(text)
      } else if (fields) {
        let text = ''
        for (const r of data) text += `\r\n${fields.map((f) => escapeCsv(r[f])).join(',')}`
        rows += data.length
        await out.write(text)
      } else if (spool) {
        for (const r of data) {
          const cells: Record<string, string> = {}
          for (const k of Object.keys(r)) {
            keys.add(k)
            cells[k] = escapeCsv(r[k])
          }
          await spool.write(cells)
        }
        rows += data.length
      }
      ctx?.progress({ done: rows, total, phase: 'Reading rows' })
      if (data.length < asked) break
    }
    await stopIfGone()
    ctx?.progress({ done: rows, total, phase: 'Writing the file' })

    if (format === 'json') await out.write(']}')
    if (spool) {
      const union = [...keys]
      await spool.finish()
      await out.write(union.map(escapeCsv).join(','))
      let text = ''
      for await (const cells of spool.read<Record<string, string>>()) {
        text += `\r\n${union.map((f) => cells[f] ?? '').join(',')}`
        if (text.length >= 256 * 1024) {
          await out.write(text)
          text = ''
          await stopIfGone()
        }
      }
      await out.write(text)
    }
    await out.close()
    return {
      path: out.path,
      rows,
      truncated,
      limit: maxRows,
      format,
      filename: `${collection}-export.${format}`,
      contentType: format === 'json' ? 'application/json' : 'text/csv'
    }
  } catch (err) {
    await out?.discard()
    throw err
  } finally {
    await spool?.discard()
  }
}

/** A background items export, rebuilt from its job (services/export-kinds.ts). */
export async function itemsExportFromJob(
  job: ExportJob,
  who: ExportPrincipal,
  ctx: ExportContext
): Promise<ExportFile> {
  const p = job.params as { q?: ItemsExportQuery; conditions?: string }
  const q = p.q ?? {}
  const parsedFilter = q.filter ? (JSON.parse(q.filter) as Record<string, unknown>) : undefined
  return buildItemsExport(
    who.user,
    job.subject,
    q,
    parsedFilter,
    p.conditions ? { query: { conditions: p.conditions } } : undefined,
    job.workspace_id ?? undefined,
    {
      ctx,
      // A background run: the background limit (no limit by default).
      limitKey: 'file_rows',
      // Each page takes a heavy-read slot like any other read of this person.
      // Cancel reaches a read still queued for its slot.
      gate: (fn) =>
        withReadGate(String(who.user.id), fn, {
          label: `export:${job.subject}`,
          signal: ctx.signal
        })
    }
  )
}

function parseCsv(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return []
  const headers = lines[0].split(',').map((h) => h.trim().replace(/^"|"$/g, ''))
  return lines.slice(1).map((line) => {
    const values = line.split(',').map((v) => v.trim().replace(/^"|"$/g, ''))
    return Object.fromEntries(headers.map((h, i) => [h, values[i] ?? '']))
  })
}

/** Bulk-transition moves applied at once (each holds a DB connection and may call a partner). */
const BULK_TRANSITION_CONCURRENCY = 4

export async function itemsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  app.addHook('preHandler', resolveWorkspace)
  // `filter[field][_op]=value` (the bracket form) is folded into the one JSON filter, so
  // the same field gates judge it — it used to be ignored and answer the whole list
  // (army 8 b10). Malformed bracket keys are a 400, never silently dropped.
  app.addHook('preHandler', async (req, reply) => {
    try {
      foldBracketFilter(req.query as Record<string, unknown> | undefined)
    } catch (err) {
      if (err instanceof BracketFilterError)
        return reply.code(400).send({ error: err.message, code: err.code })
      throw err
    }
  })
  // A connected AI app (OAuth) never writes a system table, whatever its user may
  // do — judged on the routed collection name, not the raw URL.
  app.addHook('preHandler', async (req, reply) => {
    if (req.authMethod !== 'oauth' || req.method === 'GET' || req.method === 'HEAD') return
    const c = (req.params as { collection?: string } | undefined)?.collection
    if (c !== undefined && isSystemCollection(c))
      return reply.code(403).send({
        error: 'A connected app cannot change system tables',
        code: 'OAUTH_TOKEN_AUDIENCE'
      })
  })
  // Idempotency-Key on any write here: a repeat of the same request returns
  // the first answer instead of writing twice. Runs after authentication.
  app.addHook('preHandler', idempotencyPreHandler('items'))
  // The files table is never an items collection, under any spelling: no read,
  // aggregate, export, write or delete of a file row (help-video recordings
  // included) goes through here. Same answer as an unknown collection.
  app.addHook('preHandler', async (req, reply) => {
    const c = (req.params as { collection?: string } | undefined)?.collection
    if (c !== undefined && isFilesCollection(c)) {
      return reply.code(404).send({ error: new CollectionNotFoundError(c).message })
    }
  })
  // #2273 — a Traffic Map temporary cache (off unless an admin switched one on for a collection):
  // after every guard above, so a cached answer is only ever one the same caller already got.
  registerTempCacheHooks(app)

  // Heavy read bodies (aggregates, exports, distinct values, child summaries, path
  // resolution) hold a read-gate slot (services/read-gate.ts) so a page that fires many at
  // once queues instead of taking every pool connection; a caller who leaves while queued
  // drops out. Validation and permission checks stay outside the gate.
  const gated = <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    label: string,
    fn: () => Promise<T>
  ) =>
    withReadGate(req.user?.id ? String(req.user.id) : null, fn, {
      signal: clientGoneSignal(reply.raw),
      label
    })

  // #1304: several reads in one round trip. Each runs through readItems /
  // readOne as the caller and answers its own status; the batch itself only
  // fails on a malformed body. Static path — matched before /:collection.
  app.post('/batch-read', async (req, reply) => {
    const body = (req.body ?? {}) as { reads?: unknown }
    if (!Array.isArray(body.reads) || body.reads.length === 0)
      return reply.code(400).send({ error: 'reads must be a non-empty array', code: 'BAD_REQUEST' })
    if (body.reads.length > BATCH_READ_MAX)
      return reply.code(400).send({
        error: `At most ${BATCH_READ_MAX} reads per batch`,
        code: 'BATCH_READ_LIMIT'
      })
    const reads = body.reads as BatchReadInput[]
    const results: Array<Record<string, unknown>> = new Array(reads.length)
    const runOne = async (input: BatchReadInput, index: number) => {
      const parsed = parseBatchRead(input ?? {}, index)
      if (!parsed.ok) {
        const key = input?.key == null || input.key === '' ? String(index) : String(input.key)
        results[index] = { key, status: 400, error: parsed.error, code: 'BAD_REQUEST' }
        return
      }
      const r = parsed.read
      try {
        if (isFilesCollection(r.collection)) throw new CollectionNotFoundError(r.collection)
        if (r.id !== null) {
          const item = await readOne(
            req.user!,
            r.collection,
            r.id,
            req.workspaceId ?? undefined,
            r.query.fields
          )
          results[index] = item
            ? { key: r.key, status: 200, data: item }
            : { key: r.key, status: 404, error: 'Not found', code: 'NOT_FOUND' }
          return
        }
        // readItems reads `conditions` (and nothing else of ours) off its request.
        const subReq = Object.create(req) as typeof req
        Object.defineProperty(subReq, 'query', {
          value: r.conditions ? { conditions: r.conditions } : {}
        })
        const result = (await readItems(
          req.user!,
          r.collection,
          r.query,
          subReq,
          req.workspaceId ?? undefined
        )) as Record<string, unknown>
        const { data, ...meta } = result
        results[index] = { key: r.key, status: 200, data, meta }
      } catch (err) {
        results[index] = { key: r.key, ...batchReadRefusal(err) }
        if (results[index].status === 500) req.log.warn({ err }, 'batch-read: a read failed')
      }
    }
    // Four at a time: a batch must not take the whole pool.
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(4, reads.length) }, async () => {
        while (next < reads.length) {
          const i = next++
          await runOne(reads[i], i)
        }
      })
    )
    return reply.send({ results })
  })

  app.get('/:collection', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const q = req.query as Record<string, string>

    let parsedFilter: Record<string, unknown> | undefined
    if (q.filter) {
      try {
        parsedFilter = JSON.parse(q.filter) as Record<string, unknown>
      } catch {
        return reply.code(400).send({ error: 'Invalid filter: must be valid JSON' })
      }
    }

    const query: ItemsQuery = {
      fields: q.fields?.split(','),
      sort: q.sort?.split(','),
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined,
      page: q.page ? Number(q.page) : undefined,
      search: q.search,
      ...(q.search_fields
        ? {
            search_fields: String(q.search_fields)
              .split(',')
              .map((f) => f.trim())
              .filter(Boolean)
          }
        : {}),
      ...(q.search_rank === '1' || q.search_rank === 'true' ? { search_rank: true } : {}),
      filter: parsedFilter,
      ...(q.after !== undefined ? { after: String(q.after) } : {}),
      ...(q.count === '0' || q.count === 'false'
        ? { count: false }
        : q.count === 'approx'
          ? { count: 'approx' as const }
          : {}),
      ...(q.labels === '1' || q.labels === 'true' ? { labels: true } : {})
    }
    try {
      const result = await readItems(
        req.user!,
        collection,
        query,
        req,
        req.workspaceId ?? undefined
      )
      // Record pickers opt in to typo tolerance (`typo=1`): a first-page search that found
      // nothing gets global search's typo pass, re-read as the caller with the picker's
      // own filter (services/picker-typo.ts); rows come back flagged `fuzzy: true`.
      if (
        q.picker === '1' &&
        (q.typo === '1' || q.typo === 'true') &&
        query.search?.trim() &&
        // A read hook narrowed this search (an extension keeps it off some columns): the typo
        // pass's own SQL over the display columns would not honour that (R2-M4).
        !hookNarrowedOn(req) &&
        !query.offset &&
        !query.page &&
        query.after === undefined &&
        Array.isArray((result as { data?: unknown[] }).data) &&
        (result as { data: unknown[] }).data.length === 0
      ) {
        const { pickerTypoRead } = await import('../services/picker-typo.js')
        const typo = await pickerTypoRead(
          req.user!,
          collection,
          query,
          req,
          (tq) =>
            readItems(req.user!, collection, tq, req, req.workspaceId ?? undefined) as Promise<{
              data: unknown[]
              meta?: Record<string, unknown>
            }>
        ).catch(() => null)
        if (typo) return reply.send({ ...(result as object), ...typo })
      }
      // A filter that answered from a capped read says so (names only): `meta.partial`.
      const { partialReadsOf } = await import('../services/partial-reads.js')
      const partial = partialReadsOf(req)
      if (partial.length > 0) {
        const r = result as { meta?: Record<string, unknown> }
        return reply.send({ ...(result as object), meta: { ...(r.meta ?? {}), partial } })
      }
      return reply.send(result)
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // Aggregates over the rows a list read would match.
  //   GET /items/orders/aggregate?groupBy=status&sum=amount&countAll=1&sort=-sum.amount
  app.get('/:collection/aggregate', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const q = req.query as Record<string, string>
    let parsedFilter: Record<string, unknown> | undefined
    if (q.filter) {
      try {
        parsedFilter = JSON.parse(q.filter) as Record<string, unknown>
      } catch {
        return reply.code(400).send({ error: 'Invalid filter: must be valid JSON' })
      }
    }
    const list = (v: string | undefined) =>
      v
        ? String(v)
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        : undefined
    try {
      const result = await gated(req, reply, `items:aggregate:${collection}`, () =>
        aggregateItems(
          req.user!,
          collection,
          {
            filter: parsedFilter,
            search: q.search,
            aggregate: {
              groupBy: list(q.groupBy ?? q.group_by),
              countAll: q.countAll === '1' || q.countAll === 'true' || q.count_all === '1',
              count: list(q.count),
              countDistinct: list(q.countDistinct ?? q.count_distinct),
              sum: list(q.sum),
              avg: list(q.avg),
              min: list(q.min),
              max: list(q.max),
              sort: list(q.sort),
              limit: q.limit ? Number(q.limit) : undefined,
              offset: q.offset ? Number(q.offset) : undefined
            }
          },
          req,
          req.workspaceId ?? undefined
        )
      )
      return reply.send(result)
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // Filter check (build_filter, #3211): the filter gates a list read applies, run over every
  // clause on its own so ALL problems are named, plus type / choice checks and a corrected
  // filter. Reads metadata only, never a row.
  //   GET /items/orders/filter-check?filter={"status":{"_eq":"Open"}}
  app.get('/:collection/filter-check', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const q = req.query as Record<string, string>
    let parsed: unknown
    try {
      parsed = JSON.parse(q.filter ?? '{}')
    } catch {
      return reply.code(400).send({ error: 'Invalid filter: must be valid JSON', code: 'BAD_JSON' })
    }
    try {
      const { checkFilter } = await import('../services/filter-check.js')
      return reply.send({ data: await checkFilter(req.user!, collection, parsed) })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // Export — must be registered before /:collection/:id so "export" isn't read as an id.
  // `background=auto|1` (#2122 follow-up): a big export (or one that usually takes long)
  // answers 202 {data: {mode: 'background', run_id, …}} and runs the same build as a job —
  // progress + Cancel in the Jobs tray, the file saved privately for the caller. Without the
  // parameter the answer is the file, as it always was (API clients rely on that).
  app.get('/:collection/export', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const q = req.query as ItemsExportQuery & { background?: string }

    let parsedFilter: Record<string, unknown> | undefined
    if (q.filter) {
      try {
        parsedFilter = JSON.parse(q.filter) as Record<string, unknown>
      } catch {
        return reply.code(400).send({ error: 'Invalid filter: must be valid JSON' })
      }
    }
    const user = req.user!
    const workspaceId = req.workspaceId ?? undefined
    const mode = parseBackgroundMode(q.background)

    try {
      if (mode !== 'off' && !backgroundRefusal(req)) {
        // The count is the same gated read a list page makes, as the caller.
        const counted = await readItems(
          user,
          collection,
          { fields: ['id'], limit: 1, filter: parsedFilter },
          req,
          workspaceId
        )
        const rows = typeof counted.total === 'number' ? counted.total : null
        if (
          await decideBackground(mode, {
            rows,
            kind: 'items',
            subject: collection,
            redis: app.redis ?? null
          })
        ) {
          const conditions = (req.query as { conditions?: string }).conditions
          const { getCollection } = await import('../services/collections.js')
          const meta = await getCollection(collection).catch(() => null)
          // The job is what another process needs to make the same file (export-kinds.ts).
          const exportQuery: ItemsExportQuery = {
            ...(q.format ? { format: String(q.format) } : {}),
            ...(q.fields ? { fields: String(q.fields) } : {}),
            ...(q.filter ? { filter: String(q.filter) } : {}),
            ...(q.sort ? { sort: String(q.sort) } : {})
          }
          const started = await startExportRun(app, {
            user,
            isAdmin: !!req.isAdmin,
            kind: 'items',
            subject: collection,
            label: meta?.display_name || collection,
            total: rows == null ? null : Math.min(rows, await readExportLimit('file_rows')),
            params: { q: exportQuery, ...(conditions ? { conditions: String(conditions) } : {}) },
            workspaceId: workspaceId ?? null,
            // Only a person's own session may run on another process (API keys, MCP and
            // run-as-key carry narrowing that lives on this request's principal).
            handOff: exportMayHandOff(req)
          })
          return reply.code(202).send({ data: { mode: 'background', ...started } })
        }
      } else if (mode === 'always') {
        return reply
          .code(403)
          .send({ error: backgroundRefusal(req), code: 'BACKGROUND_EXPORT_REFUSED' })
      }

      const startedAt = Date.now()
      // Answered in the request: the request_rows cap, and it stops when the caller leaves.
      const gone = clientGoneSignal(reply.raw)
      const file = await gated(req, reply, `items:export:${collection}`, () =>
        buildItemsExport(user, collection, q, parsedFilter, req, workspaceId, {
          limitKey: 'request_rows',
          signal: gone
        })
      )
      noteExportDuration('items', collection, Date.now() - startedAt, app.redis ?? null)
      // More rows matched than one export holds: say so rather than cut silently.
      if (file.truncated)
        reply.header('x-nivaro-export-truncated', String(file.limit ?? exportLimit('request_rows')))
      // Streamed from the temp file, which is removed once sent (services/export-files.ts).
      return sendExportFile(reply, file)
    } catch (err) {
      if (err instanceof ExportRunError)
        return reply.code(err.statusCode).send({ error: err.message, code: err.code })
      const known = exportErrorAnswer(err)
      if (known) return reply.code(known.status).send(known.body)
      return handleError(err, reply)
    }
  })

  // Import — multipart CSV upload
  app.post('/:collection/import', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'import')
    const { collection } = req.params as { collection: string }

    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'No file provided' })

    const buffer = await multipart.toBuffer()
    const text = buffer.toString('utf-8')
    const records = parseCsv(text)

    let imported = 0
    const errors: Array<{ row: number; error: string }> = []

    for (let i = 0; i < records.length; i++) {
      try {
        await createOne(
          req.user!,
          collection,
          records[i] as Record<string, unknown>,
          req,
          req.workspaceId ?? undefined,
          { callerPayload: true }
        )
        imported++
      } catch (err) {
        if (err instanceof CollectionNotFoundError) {
          // Whole collection invalid — abort with a clear error.
          return reply.code(404).send({ error: err.message })
        }
        if (err instanceof ForbiddenError) {
          return reply.code(403).send({ error: 'Forbidden' })
        }
        errors.push({ row: i + 1, error: String(err) })
      }
    }

    return reply.send({ imported, errors })
  })

  // ─── Bulk actions ─────────────────────────────────────────────────────────

  app.post('/:collection/bulk-delete', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'bulk')
    const { collection } = req.params as { collection: string }
    const { ids } = req.body as { ids: string[] }
    if (!Array.isArray(ids) || ids.length === 0)
      return reply.code(400).send({ error: 'ids array required' })
    if (!(await builtinAllowed(collection, 'delete', req)))
      return reply.code(403).send({ error: 'Bulk delete is not available to you here' })
    let deleted = 0
    let delFailed = 0
    let delReason: string | null = null
    const rp = openBulkRowProgress(
      (req.query as Record<string, string>).progress,
      req.user?.id,
      () => ({
        ok: deleted,
        failed: delFailed,
        reason: delReason
      })
    )
    for (const id of ids) {
      rp.next(id)
      try {
        await deleteOne(req.user!, collection, id, req, req.workspaceId ?? undefined)
        deleted++
      } catch (err) {
        // skip permission/not-found errors per item
        delFailed++
        delReason = err instanceof Error ? err.message : 'Not deleted'
      }
    }
    rp.end()
    return reply.send({ deleted })
  })

  // #2722: what bulk "Update field" offers for a selection (the records' forms).
  registerBulkFieldsRoute(app)

  app.post('/:collection/bulk-update', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const { ids, data, by_form } = req.body as {
      ids: string[]
      data: Record<string, unknown>
      /** #2722: also refuse fields that are not on a record's form. */
      by_form?: boolean
    }
    // ?dry_run=1 (2026-11-13): the bar's preview — counts only, nothing written. The
    // maintenance freeze lets a `dry_run=1` URL through, so anything but ONE plain
    // value (a repeated key parses to an array) is refused rather than written.
    const rawDry = (req.query as Record<string, unknown>).dry_run
    if (rawDry !== undefined && typeof rawDry !== 'string')
      return reply.code(400).send({ error: 'dry_run takes one value', code: 'BAD_DRY_RUN' })
    const dryRun = rawDry === '1' || rawDry === 'true'
    // Migration 516: every activity row this request writes is one burst.
    if (!dryRun) markActivityBurst(req, 'bulk')
    if (!Array.isArray(ids) || ids.length === 0)
      return reply.code(400).send({ error: 'ids array required' })
    if (!(await builtinAllowed(collection, 'update-field', req)))
      return reply.code(403).send({ error: 'Bulk update is not available to you here' })
    if (!data || typeof data !== 'object')
      return reply.code(400).send({ error: 'data object required' })
    // No moves through the field bar: a step change for many records is bulk-transition.
    if ('$state' in data || '$state_comment' in data || '_state' in data)
      return reply.code(400).send({
        error:
          'Bulk update changes fields only. To move records to another step, use POST /items/:collection/bulk-transition.',
        code: 'STATE_NOT_ALLOWED_HERE'
      })
    let updated = 0
    let skipped = 0
    let refused = 0
    let refusedReason: string | null = null
    let upFailed = 0
    let upReason: string | null = null
    // Per-record outcomes the answer names (locked, no permission, a link that did not land).
    const failures: Array<{ id: string | number; reason: string }> = []
    const noteFailure = (id: string | number, reason: string) => {
      upFailed++
      upReason = reason
      if (failures.length < 50) failures.push({ id, reason })
    }
    const fields = Object.keys(data).filter((k) => !k.startsWith('_'))
    // To-many fields (2026-11-13): append / replace / remove links, written by
    // the items service's alias write per record (services/bulk-m2m.ts).
    const { m2mFieldInfo, m2mIntent } = await import('../services/bulk-m2m.js')
    const rels = await import('../services/collections.js')
      .then((c) => c.getRelations(collection))
      .catch(() => [])
    const m2m = new Map(
      fields
        .map((f) => [f, m2mFieldInfo(collection, f, rels as never)] as const)
        .filter((e): e is readonly [string, NonNullable<(typeof e)[1]>] => e[1] != null)
    )
    for (const f of m2m.keys())
      if (!m2mIntent(data[f]))
        return reply.code(400).send({
          error: `${f} takes {create: ids}, {set: ids} or {delete: ids}`,
          code: 'BAD_M2M_VALUE'
        })
    const rp = dryRun
      ? null
      : openBulkRowProgress((req.query as Record<string, string>).progress, req.user?.id, () => ({
          ok: updated,
          failed: upFailed,
          skipped,
          reason: upReason
        }))
    // #2722 — a field the record's form locks for the caller is refused per
    // record (and, with by_form, one that is not on its form). A broken
    // layout never blocks the write.
    const refusals = await import('../services/form-field-gate.js')
      .then((g) =>
        g.bulkFormRefusals({
          user: req.user!,
          isAdmin: !!req.isAdmin,
          collection,
          ids,
          fields,
          byForm: by_form === true,
          workspaceId: req.workspaceId ?? undefined
        })
      )
      .catch((err) => {
        req.log.warn({ err, collection }, 'bulk update form check skipped')
        return new Map<string, string>()
      })
    // Army 11 N3 — the form's field rules, for every caller: a required field
    // is never cleared, a cascade parent or a sequenced id's part is never
    // changed in bulk, a cascade child's value must be one its picker offers
    // for that record. Unlike the layout check above, these do not fail open:
    // an unreadable rule table refuses the write.
    const ruleRefusals = await import('../services/bulk-field-rules.js')
      .then((r) =>
        r.bulkRuleRefusals({
          collection,
          ids,
          data,
          user: req.user!,
          isAdmin: !!req.isAdmin,
          workspaceId: req.workspaceId ?? undefined
        })
      )
      .catch((err) => {
        req.log.warn({ err, collection }, 'bulk update field rules unreadable')
        return new Map(
          ids.map((id) => [
            String(id).toLowerCase(),
            'Could not check this field’s rules — try again'
          ])
        )
      })
    for (const [k, why] of ruleRefusals) if (!refusals.has(k)) refusals.set(k, why)

    // One batched read as the person: what each record holds now (the preview,
    // and which records a to-many write can skip). Scalar-only writes keep
    // their per-record read below.
    const plan =
      dryRun || m2m.size > 0
        ? await import('../services/bulk-update-plan.js').then((p) =>
            p.bulkUpdatePlan({
              user: req.user!,
              collection,
              ids,
              data,
              m2m,
              refusals,
              read: readItems as never,
              workspaceId: req.workspaceId ?? undefined
            })
          )
        : null
    if (dryRun) return reply.send({ data: plan?.preview })

    let linksAdded = 0
    let linksRemoved = 0
    for (const id of ids) {
      rp?.next(id)
      const refusal = refusals.get(String(id).toLowerCase())
      if (refusal) {
        refused++
        upFailed++
        upReason = refusal
        refusedReason = refusedReason ?? refusal
        continue
      }
      try {
        // A record already holding every value gets no write and no change
        // reason on its history — the note belongs to the ones that moved.
        if (plan) {
          if (plan.unchanged.has(String(id).toLowerCase())) {
            skipped++
            continue
          }
        } else if (fields.length > 0) {
          const current = (await readOne(req.user!, collection, id).catch(() => null)) as Record<
            string,
            unknown
          > | null
          if (current && fields.every((k) => valueUnchanged(current[k], data[k]))) {
            skipped++
            continue
          }
        }
        const held = await editLockRefusal(req, collection, String(id))
        if (held) {
          noteFailure(id, String(held.body.error))
          continue
        }
        // A copy per record: the service drops fields the caller may not set
        // (and says nothing) — a field gone from the copy afterwards was not written.
        const payload: Record<string, unknown> = { ...data }
        const outcome: { linkFailures?: string[] } = {}
        await updateOne(req.user!, collection, id, payload, req, req.workspaceId ?? undefined, {
          callerPayload: true,
          outcome
        })
        const dropped = fields.filter((f) => !(f in payload))
        if (dropped.length === fields.length) {
          noteFailure(id, `You may not change ${dropped.join(', ')}`)
          continue
        }
        if (outcome.linkFailures?.length) {
          noteFailure(id, outcome.linkFailures[0] as string)
          continue
        }
        for (const m of plan?.links.values() ?? []) {
          const p = m.get(String(id).toLowerCase())
          linksAdded += p?.adds.length ?? 0
          linksRemoved += p?.removes.length ?? 0
        }
        updated++
      } catch (err) {
        // A permission / not-found / lock error on one record never stops the rest.
        noteFailure(id, err instanceof Error ? err.message : 'Not updated')
      }
    }
    rp?.end()
    return reply.send({
      updated,
      skipped,
      refused,
      ...(refusedReason ? { refused_reason: refusedReason } : {}),
      failed: upFailed - refused,
      ...(failures.length ? { failures } : {}),
      ...(m2m.size > 0 ? { links_added: linksAdded, links_removed: linksRemoved } : {})
    })
  })

  app.post('/:collection/bulk-transition', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'bulk')
    const { collection } = req.params as { collection: string }
    const { ids, transition_id, transition_ids, comment } = req.body as {
      ids: string[]
      transition_id?: string
      /** Several transitions sharing one label (every "Send Back", one per from-state): each
       *  record takes the one that starts at its own state (2026-11-09). */
      transition_ids?: string[]
      /** The note a transition that requires one asks for, given once for all. */
      comment?: string
    }
    if (!Array.isArray(ids) || ids.length === 0)
      return reply.code(400).send({ error: 'ids array required' })
    const dryRun = ['1', 'true'].includes(
      String((req.query as Record<string, string>).dry_run ?? '')
    )
    const wanted = [
      ...new Set(
        [...(Array.isArray(transition_ids) ? transition_ids : []), transition_id]
          .filter((t): t is string => typeof t === 'string' && t.length > 0)
          .slice(0, 50)
      )
    ]
    if (wanted.length === 0) return reply.code(400).send({ error: 'transition_id required' })
    if (!(await builtinAllowed(collection, 'transition', req)))
      return reply.code(403).send({ error: 'Bulk transition is not available to you here' })

    const candidates = await db<WorkflowTransition>('nivaro_workflow_transitions').whereIn(
      'id',
      wanted
    )
    if (candidates.length === 0) return reply.code(404).send({ error: 'Transition not found' })
    const single = candidates.length === 1 ? candidates[0] : null

    // Check role permission once when there is one transition (several: per record, in the gate)
    const isAdmin = req.isAdmin ?? false
    const transitionForRoles = single
    if (transitionForRoles && !isAdmin && transitionForRoles.required_roles) {
      const roles = parseJson(transitionForRoles.required_roles) as string[] | null
      if (roles && roles.length > 0) {
        const userRole = req.user?.role ?? null
        const permissions = await permissionsForLists(req.user, [roles], req)
        if (!roleListMatches(roles, { role: userRole, isAdmin: false, permissions }, true)) {
          return reply.code(403).send({
            error: roleMessage(transitionForRoles.label ?? null, await roleNames(roles)),
            code: TRANSITION_FORBIDDEN
          })
        }
      }
    }

    let succeeded = 0
    let failed = 0
    const errors: Array<{ item: string; error: string }> = []
    let seenErrors = 0
    const rp = openBulkRowProgress(
      (req.query as Record<string, string>).progress,
      req.user?.id,
      () => {
        const fresh = errors.length > seenErrors
        seenErrors = errors.length
        return {
          ok: succeeded,
          failed,
          reason: fresh ? errors[errors.length - 1].error : 'Not applicable to this record'
        }
      }
    )
    // Phase 1 — every gate, record by record (fast: the dry run is ~50 ms for a page). A record
    // that fails a gate is reported now; the rest move in phase 2.
    // The whole gate chain for one record, read fresh: run for every record first (fast, and
    // what ?dry_run=1 answers), then AGAIN right before that record moves — the moves run
    // several at a time, so a state, lock or owner change in between is caught, not overridden.
    type Gated =
      | { instance: Record<string, any>; transition: WorkflowTransition; error?: undefined }
      | { error: string }
    const gate = async (item: string): Promise<Gated> => {
      // Per record: update permission + the caller can see it. A record
      // outside the caller's scope fails like a missing one.
      if (
        !(await instanceAccessAllowed(req.user, req.isAdmin ?? false, collection, String(item)))
      ) {
        return { error: 'NOT_FOUND' }
      }
      const instance = (await findRecordInstance(collection, String(item))) as
        | Record<string, any>
        | undefined
      if (!instance) {
        return { error: 'Has no workflow' }
      }
      // The transition must belong to this record's own template (and, of several, start at
      // the record's state).
      const picked = pickBulkTransitionWhy(
        candidates,
        instance as { template: unknown; current_state?: unknown }
      )
      const transition = picked.transition
      if (!transition) {
        return {
          error: picked.ambiguous
            ? 'More than one step it could go to — pick which one'
            : 'Not available from this record’s state'
        }
      }

      // The single-record route's whole gate chain, per record: completed /
      // escape, from-state, automatic refusal, roles, owner-only, required
      // note, requirements and condition rules (manual-transition-gate.ts).
      const refusal = await manualTransitionRefusal({
        user: req.user,
        isAdmin,
        collection,
        item: String(item),
        instance: instance as unknown as GateInstance,
        transition: transition as unknown as GateTransition,
        comment: comment ?? null,
        log: req.log
      })
      if (refusal) {
        return { error: String(refusal.body.error ?? refusal.body.code ?? 'Refused') }
      }
      // Someone else is editing this one right now: a bulk move never runs
      // over them (army 11 f4 M4) — the record page asks, the bulk run skips.
      const held = await editLockRefusal(req, collection, String(item)).catch(() => null)
      if (held) {
        return { error: `${held.body.locked_by_name ?? 'Someone else'} is editing it right now` }
      }
      return { instance, transition }
    }
    const ready: string[] = []
    for (const item of [...new Set(ids.map((x) => String(x)))]) {
      try {
        const r = await gate(item)
        if (r.error !== undefined) {
          failed++
          errors.push({ item, error: r.error })
          continue
        }
        // ?dry_run=1: every gate ran, nothing moves — the bulk bar shows who would and who
        // would not (and why) before the person runs it.
        if (dryRun) {
          succeeded++
          rp.row(item, 'done')
          continue
        }
        ready.push(item)
      } catch {
        failed++
        errors.push({ item, error: 'Could not be checked' })
      }
    }
    for (const e of errors) rp.row(e.item, 'failed', e.error)
    // Phase 2 — the moves, BULK_TRANSITION_CONCURRENCY at a time. Each runs the single route's
    // chain (claim, blocking ERP actions, state, auto transitions, activity); one at a time a
    // batch of 30 took 20–50 s on production (2026-11-09).
    const moveOne = async (item: string) => {
      try {
        const fresh = await gate(item)
        if (fresh.error !== undefined) {
          failed++
          errors.push({ item, error: fresh.error })
          rp.row(item, 'failed', fresh.error)
          return
        }
        const { instance, transition } = fresh
        // Double-fire guard, then the shared mutation chain: blocking actions
        // (an ERP submission) run before the state moves, and a refusal there
        // leaves the record where it is — exactly as the single route.
        let claim: Awaited<ReturnType<typeof claimTransition>>
        try {
          claim = await claimTransition({
            instanceId: String(instance.id),
            transitionId: String(transition.id),
            label: transition.label
          })
        } catch (err) {
          if (err instanceof TransitionDuplicateError) {
            failed++
            errors.push({ item: String(item), error: err.code })
            rp.row(item, 'failed', err.code)
            return
          }
          throw err
        }
        await clearAutoFailures({ instanceId: String(instance.id) })
        let applied: Awaited<ReturnType<typeof applyTransition>>
        try {
          applied = await applyTransition({
            instance: instance as unknown as Parameters<typeof applyTransition>[0]['instance'],
            transition: transition as unknown as Parameters<
              typeof applyTransition
            >[0]['transition'],
            userId: req.user?.id ?? null,
            comment: comment ?? null,
            source: 'manual'
          })
        } catch (err) {
          await claim.release()
          if (err instanceof TransitionBlockedError) {
            failed++
            errors.push({ item: String(item), error: err.message })
            rp.row(item, 'failed', err.message)
            return
          }
          throw err
        }
        await withChainStep(applied.history_id ? `history:${applied.history_id}` : 'auto', () =>
          runAutoTransitions(collection, String(item))
        )

        await logActivity({
          action: 'pipeline-transition',
          collection,
          item: String(item),
          user: req.user?.id,
          req,
          comment: `bulk: ${transition.label} → ${applied.newStateObj?.label ?? transition.to_state}`
        })
        succeeded++
        rp.row(item, 'done')
      } catch {
        failed++
        errors.push({ item: String(item), error: 'Could not be moved' })
        rp.row(item, 'failed', 'Could not be moved')
      }
    }
    if (!dryRun) {
      let next = 0
      const worker = async () => {
        while (next < ready.length) await moveOne(ready[next++])
      }
      await Promise.all(
        Array.from({ length: Math.min(BULK_TRANSITION_CONCURRENCY, ready.length) }, worker)
      )
    }
    rp.end()
    // Name the records that did not move (as the caller may read them), so the bar can say which.
    let labeled = errors as Array<{ item: string; error: string; label?: string }>
    if (errors.length > 0) {
      try {
        const { linkLabelsAsUser } = await import('../services/ai-link-labels.js')
        const labels = await linkLabelsAsUser(
          req.user as User,
          new Map([[collection, new Set(errors.slice(0, 200).map((e) => String(e.item)))]])
        )
        labeled = errors.map((e) => ({ ...e, label: labels[`${collection}:${e.item}`] }))
      } catch {
        /* labels are decoration */
      }
    }
    return reply.send({ succeeded, failed, errors: labeled, ...(dryRun ? { dry_run: true } : {}) })
  })

  // POST /items/:collection/auto-id-preview — render an auto_id pattern against
  // draft form values (and, when editing, the record's own persisted suffix) so
  // the admin UI can show a live preview before the value is actually generated.
  app.post('/:collection/auto-id-preview', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const body = (req.body ?? {}) as {
      field?: string
      values?: Record<string, unknown>
      record_id?: string | number
    }
    const user = req.user as User
    if (!(await can(user, 'read', collection))) return reply.code(403).send({ error: 'Forbidden' })
    if (!body.field) return reply.code(400).send({ error: 'field is required' })

    const fields = await autoIdFieldsFor(db, collection)
    const target = fields.find((f) => f.field === body.field)
    if (!target) return reply.code(400).send({ error: 'Field has no auto_id config' })
    const chosen = resolveAutoIdPattern(target.config, body.values ?? {})
    const err = validateAutoIdPattern(chosen)
    if (err) return reply.code(400).send({ error: err })

    const parsed = parseAutoIdPattern(chosen)
    const seqToken = parsed.tokens[parsed.tokens.length - 1] as Extract<
      AutoIdToken,
      { kind: 'seq' }
    >
    const width = Math.max(
      4,
      target.config.padding ?? 0,
      seqToken.name === 'seq6' ? 6 : seqToken.name === 'seq4' ? 4 : 0
    )
    let seqValue = '#'.repeat(width)
    // An id the key column cannot hold (a mistyped URL) previews as a new record.
    if (body.record_id != null && (await idFitsCollection(collection, body.record_id))) {
      // As the caller: a record they cannot read previews as a new one.
      const row = (await readOne(user, collection, body.record_id, req.workspaceId ?? undefined, [
        'id',
        body.field
      ]).catch(() => null)) as Record<string, unknown> | null
      const current = row?.[body.field]
      if (typeof current === 'string' && current) {
        seqValue = extractSuffix(parsed, current) ?? seqValue
      }
    }
    const { rendered, complete } = await resolveAutoIdTokensDetailed(parsed, {
      collection,
      values: body.values ?? {},
      recordId: body.record_id,
      lookups: dbLookups(db),
      seqValue
    })
    return reply.send({ preview: rendered, complete })
  })

  // ─────────────────────────────────────────────────────────────────────────

  app.get('/:collection/:id', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }
    const q = req.query as Record<string, string>
    const fields = q.fields?.split(',')
    try {
      const item = await readOne(req.user!, collection, id, req.workspaceId ?? undefined, fields)
      if (!item) return reply.code(404).send({ error: 'Not found' })
      return reply.send({ data: item })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // #619: pretty record URLs — resolve a record by its configured slug column
  // (nivaro_collections.slug_field, migration 278). The raw lookup only finds
  // the id; the record itself is served through readOne so RBAC / RLS / user
  // scopes apply exactly as on GET /:collection/:id. Case-insensitive, first
  // match by id for determinism. 404 when the collection has no slug_field.
  // Human record URLs resolve through ONE engine: url_alias_fields
  // (resolveAliasId — case-insensitive, multi-field, lowest-id-deterministic).
  // The legacy per-collection slug_field is honored as a fallback so configs
  // made before the merge keep working; the admin card offers a migrate.
  app.get('/:collection/by-slug/:slug', async (req, reply) => {
    const { collection, slug } = req.params as { collection: string; slug: string }
    const q = req.query as Record<string, string>
    const fields = q.fields?.split(',')
    try {
      const { getCollection } = await import('../services/collections.js')
      const col = await getCollection(collection)
      if (!col) return reply.code(404).send({ error: 'Not found' })
      const { resolveAliasId } = await import('../services/items.js')
      let resolvedId: string | number | null = await resolveAliasId(collection, slug)
      const slugField = (col as { slug_field?: string | null }).slug_field
      if (resolvedId == null && slugField && /^[A-Za-z_][A-Za-z0-9_]*$/.test(slugField)) {
        try {
          const row = (await db(collection)
            .whereRaw(`LOWER(${castText(db, '??', 400)}) = ?`, [slugField, slug.toLowerCase()])
            .orderBy('id', 'asc')
            .first('id')) as { id: unknown } | undefined
          resolvedId = (row?.id as string | number | undefined) ?? null
        } catch {
          resolvedId = null
        }
      }
      if (resolvedId == null) return reply.code(404).send({ error: 'Not found' })
      const row = { id: resolvedId }
      const item = await readOne(
        req.user!,
        collection,
        String(row.id),
        req.workspaceId ?? undefined,
        fields
      )
      if (!item) return reply.code(404).send({ error: 'Not found' })
      return reply.send({ data: item })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // Every hop of a dotted path must be a collection the requester can read —
  // otherwise resolve-paths would leak related-collection data (e.g. a
  // line_items reader pulling vendors or nivaro_users values) past RBAC.
  async function pathHopsReadable(
    user: import('../types.js').User,
    baseCollection: string,
    segments: string[]
  ): Promise<{ readable: boolean; target: string | null }> {
    const { classifyRelationSegment } = await import('../services/queues.js')
    const { getRelations } = await import('../services/collections.js')
    let current = baseCollection
    let target: string | null = null
    for (const seg of segments) {
      // A credential is never a path's leaf (`created_by.static_token`).
      if (isSecretColumn(seg)) return { readable: false, target: null }
      if (isSystemCollection(current) && sensitiveColumns(current).includes(seg.toLowerCase()))
        return { readable: false, target: null }
      // Every segment — a hop's field or the leaf — must be on the caller's
      // read field list for the collection it belongs to.
      const fields = await getAllowedFields(user, 'read', current)
      if (fields && !fields.includes('*') && !fields.includes(seg))
        return { readable: false, target: null }
      const relations = await getRelations(current)
      const info = classifyRelationSegment(current, seg, relations)
      // plain column leaf — no further hop
      if (!info) return { readable: true, target }
      const hop = info.relatedCollection
      if (!hop) return { readable: false, target: null }
      if (hop.startsWith('nivaro_') && hop !== 'nivaro_users')
        return { readable: false, target: null }
      if (!(await can(user, 'read', hop))) return { readable: false, target: null }
      // resolvePathValues recurses past a to-many hop too, so every remaining
      // segment is checked against the collection it belongs to.
      current = hop
      target = hop
    }
    return { readable: true, target }
  }

  /**
   * The ids among `ids` of `collection` the caller may read (row filter,
   * User Scopes) — a resolved path names a related record only when the
   * caller could open it.
   */
  async function readableIds(
    req: FastifyRequest,
    collection: string,
    ids: string[]
  ): Promise<Set<string>> {
    const out = new Set<string>()
    const unique = [...new Set(ids)]
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const page = await readItems(
        req.user!,
        collection,
        { filter: { id: { _in: chunk } }, fields: ['id'], limit: chunk.length } as ItemsQuery,
        req,
        req.workspaceId ?? undefined
      )
      for (const r of page.data) out.add(String((r as { id?: unknown }).id))
    }
    return out
  }

  /** Drop the values that name a related record the caller cannot read. */
  async function keepReadable(
    req: FastifyRequest,
    target: string | null,
    byRow: Map<string, { value: string; ids: string[] }>
  ): Promise<Map<string, { value: string; ids: string[] }>> {
    if (!target) return byRow
    const all = [...byRow.values()].flatMap((v) => v.ids)
    if (all.length === 0) return byRow
    const ok = await readableIds(req, target, all)
    return new Map([...byRow].filter(([, v]) => v.ids.every((id) => ok.has(String(id)))))
  }

  // GET /items/:collection/distinct?field=<col>&limit=200 — distinct non-null
  // values of one PHYSICAL column, for column-filter dropdowns. Read-gated;
  // registered as a static segment so it wins over GET /:collection/:id.
  app.get('/:collection/distinct', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const { field, limit } = req.query as { field?: string; limit?: string }
    if (isSystemCollection(collection)) return reply.code(403).send({ error: 'Forbidden' })
    if (!/^[a-zA-Z0-9_]+$/.test(collection))
      return reply.code(400).send({ error: 'Invalid collection' })
    if (!(await can(req.user!, 'read', collection)))
      return reply.code(403).send({ error: 'Forbidden' })
    if (!field || !/^[a-zA-Z0-9_]+$/.test(field))
      return reply.code(400).send({ error: 'Invalid field' })
    // The column cache (per tenant, a few minutes; looked up again for a name it lacks)
    // instead of an INFORMATION_SCHEMA read on every dropdown open.
    if (!(await actualColumnName(collection, field)))
      return reply.code(400).send({ error: 'Unknown column' })
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500)
    try {
      // The values of the rows a list read would give this caller: a grouped
      // aggregate runs the row filter, User Scopes and the field list.
      const result = await gated(req, reply, `items:distinct:${collection}`, () =>
        aggregateItems(
          req.user!,
          collection,
          {
            filter: { [field]: { _nnull: true } },
            aggregate: { groupBy: [field], sort: [field], limit: cap }
          },
          req,
          req.workspaceId ?? undefined
        )
      )
      return reply.send({ data: result.data.map((r) => r.group[field]) })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // POST /items/:collection/:id/child-summary {field, formula, positive_only?}
  // A header chip's number: evaluate a formula over every child row of one
  // O2M alias ("item.amount - item.allocated_total" per line) and return the
  // total, how many rows contribute, and the first contributing row so the
  // chip can open it. Rows are read AS THE CALLER (RBAC/RLS apply); the
  // formula runs through the same expr-eval parser write-computed fields use.
  app.post('/:collection/:id/child-summary', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }
    const body = (req.body ?? {}) as {
      field?: string
      formula?: string
      positive_only?: boolean
      /** "Line {{line_number}} · {{item_description}}" — plain child columns. */
      row_label?: string
    }
    if (isSystemCollection(collection)) return reply.code(403).send({ error: 'Forbidden' })
    const field = String(body.field ?? '')
    const formula = String(body.formula ?? '').trim()
    if (!/^[A-Za-z0-9_]+$/.test(field) || !formula || formula.length > 500) {
      return reply.code(400).send({ error: 'field and formula are required' })
    }
    const rel = (await db('nivaro_relations')
      .where({ one_collection: collection, one_field: field })
      .whereNotNull('many_collection')
      .first()) as { many_collection?: string; many_field?: string } | undefined
    if (!rel?.many_collection || !rel.many_field) {
      return reply.code(400).send({ error: `${field} is not a to-many relation on ${collection}` })
    }
    let expr: import('expr-eval').Expression
    try {
      const { Parser } = await import('expr-eval')
      expr = new Parser({ operators: { logical: true, comparison: true } }).parse(formula)
    } catch {
      return reply.code(400).send({ error: 'Formula does not parse' })
    }
    try {
      const manyCollection = rel.many_collection
      const manyField = rel.many_field
      const read = await gated(req, reply, `items:child-summary:${collection}`, async () => {
        const parent = await readOne(req.user!, collection, id, req.workspaceId ?? undefined, [
          'id'
        ])
        if (!parent) return null
        // The FK is the server's key, not the caller's filter (REVIEW-R5 M1): a child policy
        // without it must not 403 the chip. Rows that come back without it (the caller may
        // not read the FK) are not counted, exactly as the record's to-many list shows none.
        return readItems(
          req.user!,
          manyCollection,
          { filter: serverBuiltFilter({ [manyField]: { _eq: id } }), limit: 1000 },
          req,
          req.workspaceId ?? undefined
        )
      })
      if (!read) return reply.code(404).send({ error: 'Not found' })
      const fkLower = manyField.toLowerCase()
      const rows = (read.data as Record<string, unknown>[]).filter((r) =>
        Object.keys(r).some((k) => k.toLowerCase() === fkLower && r[k] != null)
      )
      const positiveOnly = body.positive_only !== false
      const contributing: Array<{ id: string; value: number }> = []
      let total = 0
      for (const row of rows as Record<string, unknown>[]) {
        let v: unknown = null
        try {
          // expr-eval's Value type is narrower than a row; nested objects work at runtime
          v = expr.evaluate({ item: row } as unknown as import('expr-eval').Value)
        } catch {
          v = null
        }
        const num = typeof v === 'number' && Number.isFinite(v) ? v : Number(v)
        if (!Number.isFinite(num)) continue
        if (positiveOnly && num <= 0) continue
        if (num === 0) continue
        total += num
        contributing.push({ id: String(row.id), value: num })
      }
      // The chip's popover lists who contributes: labelled, biggest first.
      const byId = new Map((rows as Record<string, unknown>[]).map((r) => [String(r.id), r]))
      const top = [...contributing].sort((a, b) => b.value - a.value).slice(0, 50)
      const tmpl =
        typeof body.row_label === 'string' && body.row_label.trim() ? body.row_label.trim() : null
      let labels: Record<string, string> = {}
      if (!tmpl && top.length) {
        const { getLabels } = await import('../services/queues.js')
        labels = await getLabels(
          new Map([[rel.many_collection, new Set(top.map((t) => t.id))]])
        ).catch(() => ({}) as Record<string, string>)
      }
      const items = top.map((t) => {
        const row = byId.get(t.id) ?? {}
        const label = tmpl
          ? tmpl
              .replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, k: string) => {
                const v = row[k]
                return v == null || v === '' ? '' : String(v)
              })
              .replace(/\s+·\s*$/, '')
              .trim()
          : (labels[`${rel.many_collection}:${t.id}`] ?? `#${t.id}`)
        return { id: t.id, value: Math.round(t.value * 100) / 100, label: label || `#${t.id}` }
      })
      return reply.send({
        data: {
          total: Math.round(total * 100) / 100,
          count: contributing.length,
          rows: rows.length,
          first_id: contributing[0]?.id ?? null,
          items,
          child_collection: rel.many_collection,
          fk_field: rel.many_field
        }
      })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // GET /items/:collection/resolve-paths?ids=1,2&paths=a.b.c — bulk variant for
  // inline tables (one call per table, all rows × all dotted columns).
  // Registered as a static segment so it wins over GET /:collection/:id.
  app.get('/:collection/resolve-paths', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const { ids, paths } = req.query as { ids?: string; paths?: string }
    if (isSystemCollection(collection)) return reply.code(403).send({ error: 'Forbidden' })
    if (!(await can(req.user!, 'read', collection)))
      return reply.code(403).send({ error: 'Forbidden' })
    const requestedIds = (ids ?? '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 500)
    const pathList = (paths ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p && p.includes('.') && /^[a-zA-Z0-9_.]+$/.test(p))
      .slice(0, 20)
    if (!requestedIds.length || !pathList.length) return reply.send({ data: {} })

    // Row-level security on the base ids: keep only rows the items service
    // would let this user read (policies + row_filter applied by readItems).
    let idList: string[]
    try {
      const visible = await gated(req, reply, `items:resolve-paths:${collection}`, () =>
        readItems(
          req.user!,
          collection,
          {
            filter: { id: { _in: requestedIds } },
            fields: ['id'],
            limit: requestedIds.length
          } as ItemsQuery,
          req,
          req.workspaceId ?? undefined
        )
      )
      const visibleIds = new Set(visible.data.map((r) => String((r as { id?: unknown }).id)))
      idList = requestedIds.filter((id) => visibleIds.has(id))
    } catch (err) {
      return handleError(err, reply)
    }
    if (!idList.length) return reply.send({ data: {} })

    const { resolvePathValues } = await import('../services/queues.js')
    const relationsCache = new Map<string, import('../types.js').CMSRelation[]>()
    const rowsOut: Record<string, Record<string, { value: string; ids: string[] }>> = {}
    const targets: Record<string, string | null> = {}
    await gated(req, reply, `items:resolve-paths:${collection}`, () =>
      Promise.all(
        pathList.map(async (path) => {
          try {
            const segments = path.split('.')
            const hops = await pathHopsReadable(req.user!, collection, segments)
            if (!hops.readable) return
            targets[path] = hops.target
            const byRow = await keepReadable(
              req,
              hops.target,
              await resolvePathValues(collection, idList, segments, relationsCache)
            )
            for (const [rowId, pv] of byRow) {
              rowsOut[rowId] ??= {}
              rowsOut[rowId][path] = { value: pv.value, ids: pv.ids }
            }
          } catch {
            // skip broken path
          }
        })
      )
    )
    return reply.send({ data: { rows: rowsOut, targets } })
  })

  // GET /items/:collection/:id/resolve-paths?paths=a.b.c,d.e — resolve dotted
  // relation paths for one record (layout relation-path fields). Read access to
  // the base record is required; values resolve via the same machinery queue
  // extra-field columns use (M2O chains, M2M/O2M leaf as "A, B +N more").
  app.get('/:collection/:id/resolve-paths', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }
    const { paths } = req.query as { paths?: string }
    if (isSystemCollection(collection)) return reply.code(403).send({ error: 'Forbidden' })
    if (!paths) return reply.send({ data: {} })
    const pathList = paths
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p && p.includes('.') && /^[a-zA-Z0-9_.]+$/.test(p))
      .slice(0, 20)
    if (pathList.length === 0) return reply.send({ data: {} })

    try {
      const item = await readOne(req.user!, collection, id, req.workspaceId ?? undefined, ['id'])
      if (!item) return reply.code(404).send({ error: 'Not found' })
    } catch (err) {
      return handleError(err, reply)
    }

    const { resolvePathValues } = await import('../services/queues.js')
    const relationsCache = new Map<string, import('../types.js').CMSRelation[]>()
    const out: Record<string, { value: string; ids: string[]; target_collection: string | null }> =
      {}
    await gated(req, reply, `items:resolve-paths:${collection}`, () =>
      Promise.all(
        pathList.map(async (path) => {
          try {
            const segments = path.split('.')
            const hops = await pathHopsReadable(req.user!, collection, segments)
            if (!hops.readable) return
            const byRow = await keepReadable(
              req,
              hops.target,
              await resolvePathValues(collection, [String(id)], segments, relationsCache)
            )
            const pv = byRow.get(String(id))
            if (pv) out[path] = { ...pv, target_collection: hops.target }
          } catch {
            // Stale/deleted path config — skip this path, resolve the rest.
          }
        })
      )
    )
    return reply.send({ data: out })
  })

  // ── REST batch endpoint (#165) ────────────────────────────────────────────
  // Create/update many in one call, per-row results. Every row goes through
  // the FULL items service (RBAC, validation, hooks, revisions) — this is a
  // round-trip saver, never a fast path around the rules. Cap 100 rows.
  app.post('/:collection/batch', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'bulk')
    const { collection } = req.params as { collection: string }
    if (req.user?.api_key_sandbox) {
      return reply.code(403).send({ error: 'Sandbox keys cannot batch-write' })
    }
    const body = req.body as {
      create?: Array<Record<string, unknown>>
      update?: Array<Record<string, unknown> & { id?: string | number }>
    }
    const creates = Array.isArray(body?.create) ? body.create : []
    const updates = Array.isArray(body?.update) ? body.update : []
    if (creates.length + updates.length === 0)
      return reply.code(400).send({ error: 'Provide create[] and/or update[] rows' })
    if (creates.length + updates.length > 100)
      return reply.code(422).send({ error: 'Batch cap is 100 rows per call' })
    const results: Array<{
      op: 'create' | 'update'
      index: number
      ok: boolean
      id?: unknown
      data?: unknown
      error?: string
      /** A refused row: the status and code a single request would answer (rowError). */
      status?: number
      code?: string
      requirements?: unknown
      readable?: false
      link_failures?: string[]
      state?: CreateOutcome['state']
    }> = []
    for (const [i, row] of creates.entries()) {
      try {
        // A row the creator cannot read back was still created: report its
        // id (never "failed" — a retry would make it twice).
        const made = await createOneReported(
          req.user!,
          collection,
          row,
          req,
          req.workspaceId ?? undefined
        )
        results.push({
          op: 'create',
          index: i,
          ok: true,
          id: made.id,
          data: made.item ?? { id: made.id },
          ...(made.readable ? {} : { readable: false }),
          ...(made.linkFailures.length ? { link_failures: made.linkFailures } : {})
        })
      } catch (err) {
        results.push({ op: 'create', index: i, ok: false, ...rowError(err) })
      }
    }
    for (const [i, row] of updates.entries()) {
      const rowId = row.id
      if (rowId == null) {
        results.push({ op: 'update', index: i, ok: false, error: 'row missing id' })
        continue
      }
      const { id: _id, ...patch } = row
      try {
        // Someone else holding the record's edit lock refuses this row, as a PATCH does.
        const held = await editLockRefusal(req, collection, String(rowId))
        if (held)
          throw Object.assign(new Error(String(held.body.error)), {
            statusCode: held.status,
            code: held.body.code
          })
        // A row's own `$state` moves that record (services/update-state.ts).
        const outcome: CreateOutcome = {}
        const item = (await updateOne(
          req.user!,
          collection,
          String(rowId),
          patch,
          req,
          req.workspaceId ?? undefined,
          { callerPayload: true, outcome, acceptStateMove: true }
        )) as Record<string, unknown> | null
        // Saved, but the move it named did not go through: a refused row, with the
        // move's own code and reason (the fields stay saved; `state` says so).
        const notMoved = outcome.state?.result === 'refused_after_write' ? outcome.state : null
        results.push({
          op: 'update',
          index: i,
          ok: !notMoved,
          id: rowId,
          data: item ?? { id: rowId },
          ...(item ? {} : { readable: false }),
          ...(notMoved
            ? {
                status: notMoved.status ?? 409,
                code: notMoved.code ?? 'STATE_NOT_MOVED',
                error: notMoved.error ?? 'The record was not moved.'
              }
            : {}),
          ...(outcome.state ? { state: outcome.state } : {})
        })
      } catch (err) {
        results.push({ op: 'update', index: i, ok: false, ...rowError(err) })
      }
    }
    const failed = results.filter((r) => !r.ok).length
    return reply.code(failed === results.length ? 422 : 200).send({
      data: { results, ok: results.length - failed, failed }
    })
  })

  // ── Bulk write with per-row results ───────────────────────────────────────
  // POST /items/:collection/bulk   { rows: [...], atomic?: boolean }
  //   (a bare array body is read as rows)
  // A row WITH an `id` is an update, a row without is a create. Every row
  // goes through the full items service as the caller — permissions,
  // validation, hooks, rules, revisions — so this saves round trips and
  // nothing else. Answers 207 with one entry per row, in request order:
  //   { index, op, status, id?, data?, error?, code? }
  // `atomic: true` = all or nothing, creates only: the first refused row
  // stops the run and every row created before it is removed again; the
  // answer is 422 naming the row. `?async=1` queues the run and answers 202
  // with a job run id; results are read from GET …/bulk/:runId.
  const BULK_CAP = 500
  const BULK_RESULT_TTL_S = 86_400

  type BulkRowResult = {
    index: number
    op: 'create' | 'update'
    status: number
    id?: unknown
    data?: unknown
    error?: string
    code?: string
    /** A create the collection's natural key routed to an existing record. */
    upserted?: boolean
    /** Written, but the writer's own read-back hides it (User Scope / row filter). */
    readable?: false
    /** The step the row named (services/update-state.ts): what happened to it. */
    state?: CreateOutcome['state']
    requirements?: unknown
  }

  function rowError(err: unknown): {
    status: number
    error: string
    code?: string
    requirements?: unknown
  } {
    const e = err as { statusCode?: number; message?: string; code?: string }
    if (err instanceof ForbiddenError) return { status: 403, error: 'Forbidden' }
    if (err instanceof CollectionNotFoundError) return { status: 404, error: e.message ?? '' }
    const status =
      typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600
        ? e.statusCode
        : 500
    // A driver error carries the statement in its message; callers get the
    // reason only.
    const message =
      status === 500
        ? reasonWithoutSql(String(e?.message ?? 'failed'))
        : String(e?.message ?? 'failed')
    // Constraint refusals are the caller's data, not a server fault.
    const refusal = describeDbRefusal(err) ?? describeValueRefusal(err)
    if (refusal) return { status: refusal.status, error: refusal.message, code: refusal.code }
    const requirements = (err as { requirements?: unknown })?.requirements
    const unmet = (err as { unmet?: unknown })?.unmet
    return {
      status,
      error: message.slice(0, 1000),
      ...(typeof e?.code === 'string' ? { code: e.code } : {}),
      // A move refused for missing information names it (update-state.ts).
      ...(status < 500 && requirements !== undefined ? { requirements } : {}),
      // A move refused by its conditions names the rules the record misses.
      ...(status < 500 && unmet !== undefined ? { unmet } : {})
    }
  }

  async function runBulk(
    user: User,
    collection: string,
    rows: Array<Record<string, unknown>>,
    opts: {
      atomic: boolean
      req?: import('fastify').FastifyRequest
      workspaceId?: string
      slim: boolean
      onProgress?: (done: number, failed: number) => void
      cancelled?: () => boolean
    }
  ): Promise<{
    results: BulkRowResult[]
    ok: number
    failed: number
    rolled_back: boolean
    stopped_at: number | null
    leftover: unknown[]
  }> {
    return runUnit(`bulk:${collection}`, async (unit) => {
      const results: BulkRowResult[] = []
      const created: unknown[] = []
      let failed = 0
      let stoppedAt: number | null = null
      for (const [index, row] of rows.entries()) {
        if (opts.cancelled?.()) {
          stoppedAt = index
          break
        }
        const isUpdate = row != null && typeof row === 'object' && row.id != null && row.id !== ''
        const op = isUpdate ? 'update' : 'create'
        try {
          if (row == null || typeof row !== 'object' || Array.isArray(row)) {
            throw Object.assign(new Error('Each row must be an object'), { statusCode: 400 })
          }
          if (isUpdate) {
            const { id, ...patch } = row
            // Someone else holding the record's edit lock refuses this row, as a PATCH does.
            const held = opts.req ? await editLockRefusal(opts.req, collection, String(id)) : null
            if (held)
              throw Object.assign(new Error(String(held.body.error)), {
                statusCode: held.status,
                code: held.body.code
              })
            // A row's own `$state` moves that record (services/update-state.ts).
            const outcome: CreateOutcome = {}
            const item = (await updateOne(
              user,
              collection,
              String(id),
              patch,
              opts.req,
              opts.workspaceId,
              { callerPayload: true, outcome, acceptStateMove: true }
            )) as Record<string, unknown> | null
            // Saved, but the move it named did not go through: a refused row with the
            // move's code and reason; `state` says the fields were saved.
            const notMoved = outcome.state?.result === 'refused_after_write' ? outcome.state : null
            if (notMoved) failed++
            results.push({
              index,
              op,
              status: notMoved ? (notMoved.status ?? 409) : 200,
              id,
              ...(notMoved
                ? {
                    code: notMoved.code ?? 'STATE_NOT_MOVED',
                    error: notMoved.error ?? 'The record was not moved.'
                  }
                : {}),
              ...(item ? {} : { readable: false }),
              ...(opts.slim ? {} : { data: item ?? { id } }),
              ...(outcome.state ? { state: outcome.state } : {})
            })
          } else {
            // A row the writer cannot read back still landed — its id comes
            // from the create itself, so a rollback and the answer both see it.
            const made = await createOneReported(
              user,
              collection,
              { ...row },
              opts.req,
              opts.workspaceId
            )
            const upsert = made.upserted
            // A row the natural key matched was an update: nothing to take back.
            if (!upsert && made.id != null) created.push(made.id)
            results.push({
              index,
              op: upsert ? 'update' : op,
              status: upsert ? 200 : 201,
              id: made.id,
              ...(upsert ? { upserted: true } : {}),
              ...(made.readable ? {} : { readable: false }),
              ...(opts.slim ? {} : { data: made.item ?? { id: made.id } })
            })
          }
        } catch (err) {
          failed++
          results.push({ index, op, ...rowError(err) })
          if (opts.atomic) {
            stoppedAt = index
            break
          }
        }
        if ((index + 1) % 10 === 0) opts.onProgress?.(index + 1 - failed, failed)
      }
      let rolledBack = false
      const leftover: unknown[] = []
      if (opts.atomic && failed > 0) {
        rolledBack = true
        unit.discard()
        for (const id of [...created].reverse()) {
          try {
            await deleteOne(user, collection, String(id), opts.req, opts.workspaceId)
          } catch (err) {
            // The raw delete below writes no activity row: the record's create row stays alone
            // in its history, so the server log says why it went this way.
            ;(opts.req?.log ?? app.log).warn(
              { collection, id: String(id), error: (err as Error)?.name },
              'atomic bulk rollback: delete refused, removing the row directly'
            )
            try {
              await db(collection).where({ id }).del()
            } catch (rawErr) {
              ;(opts.req?.log ?? app.log).error(
                { collection, id: String(id), error: (rawErr as Error)?.name },
                'atomic bulk rollback: row could not be removed'
              )
              leftover.push(id)
            }
          }
        }
        for (const r of results) {
          if (r.status === 201) {
            r.status = 424
            r.error = 'Removed again — a later row was refused'
            r.code = 'ROLLED_BACK'
            delete r.data
          }
        }
      }
      return {
        results,
        ok: rolledBack ? 0 : results.length - failed,
        failed,
        rolled_back: rolledBack,
        stopped_at: stoppedAt,
        leftover
      }
    })
  }

  app.post('/:collection/bulk', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'bulk')
    const { collection } = req.params as { collection: string }
    const q = req.query as Record<string, string>
    if (req.user?.api_key_sandbox) {
      return reply.code(403).send({ error: 'Sandbox keys cannot bulk-write' })
    }
    const body = req.body as
      | { rows?: unknown; atomic?: unknown }
      | Array<Record<string, unknown>>
      | null
    const rows = (Array.isArray(body) ? body : body?.rows) as
      | Array<Record<string, unknown>>
      | undefined
    const atomic = !Array.isArray(body) && body?.atomic === true
    if (!Array.isArray(rows) || rows.length === 0) {
      return reply.code(400).send({ error: 'Send rows: a non-empty array of records' })
    }
    if (rows.length > BULK_CAP) {
      return reply
        .code(422)
        .send({ error: `At most ${BULK_CAP} rows per call`, code: 'BULK_ROWS_LIMIT' })
    }
    if (atomic && rows.some((r) => r && typeof r === 'object' && r.id != null && r.id !== '')) {
      return reply.code(400).send({
        error:
          'atomic takes creates only — a row with an id is an update, and an update cannot be taken back',
        code: 'BULK_ATOMIC_CREATES_ONLY'
      })
    }
    // Refuse early what every row would be refused for.
    try {
      const needsCreate = rows.some((r) => r?.id == null || r.id === '')
      const needsUpdate = rows.some((r) => r?.id != null && r.id !== '')
      if (needsCreate && !(await can(req.user!, 'create', collection)))
        return reply.code(403).send({ error: 'Forbidden' })
      if (needsUpdate && !(await can(req.user!, 'update', collection)))
        return reply.code(403).send({ error: 'Forbidden' })
    } catch (err) {
      return handleError(err, reply)
    }
    const slim = q.return === 'ids'
    const user = req.user!
    const workspaceId = req.workspaceId ?? undefined

    if (q.async === '1' || q.async === 'true') {
      const run = await startJobRun('bulk', `bulk:${collection}`, {
        label: `${rows.length} row${rows.length === 1 ? '' : 's'} into ${collection}${atomic ? ' (all or nothing)' : ''}`,
        triggeredBy: user.id
      })
      if (run.id == null) {
        return reply
          .code(503)
          .send({ error: 'The job could not be recorded — send the request without async' })
      }
      const redis = app.redis
      const resultKey = bulkResultKey(run.id)
      const owner = String(user.id).toUpperCase()
      const store = async (state: Record<string, unknown>) => {
        await redis
          .set(resultKey, JSON.stringify({ owner, collection, ...state }), 'EX', BULK_RESULT_TTL_S)
          .catch(() => {})
      }
      await store({ status: 'running', total: rows.length, results: [] })
      void (async () => {
        const { isCancelled, clearCancel } = await import('../services/job-cancel.js')
        try {
          const out = await runBulk(user, collection, rows, {
            atomic,
            // The caller's request, carried into the background run: every
            // request-scoped guard (approval edit lock, forecast closed months,
            // field drops for non-admins) judges these rows as it would inline.
            req: Object.create(req) as FastifyRequest,
            workspaceId,
            slim,
            onProgress: (done, failed) => run.progress({ done, failed, total: rows.length }),
            cancelled: () => isCancelled(run.id as number)
          })
          if (isCancelled(run.id as number)) clearCancel(run.id as number)
          await store({ status: 'completed', total: rows.length, ...out })
          const summary = out.rolled_back
            ? `nothing kept — row ${Number(out.stopped_at) + 1} was refused`
            : `${out.ok}/${rows.length} written${out.failed ? `, ${out.failed} refused` : ''}${
                out.stopped_at != null && !out.rolled_back
                  ? ` (stopped at row ${out.stopped_at + 1})`
                  : ''
              }`
          if (out.ok === 0 && out.failed > 0) await run.fail(summary)
          else await run.complete(summary)
        } catch (err) {
          await store({
            status: 'error',
            total: rows.length,
            results: [],
            error: err instanceof Error ? err.message.slice(0, 500) : 'failed'
          })
          await run.fail(err)
        }
      })()
      await logActivity({
        action: 'bulk-write',
        user: user.id,
        collection,
        comment: `${rows.length} row(s) queued as job run ${run.id}${atomic ? ', all or nothing' : ''}`,
        req
      })
      return reply.code(202).send({
        data: {
          run_id: run.id,
          total: rows.length,
          status: 'running',
          results_url: `/api/items/${collection}/bulk/${run.id}`
        }
      })
    }

    const out = await runBulk(user, collection, rows, { atomic, req, workspaceId, slim })
    await logActivity({
      action: 'bulk-write',
      user: user.id,
      collection,
      comment: out.rolled_back
        ? `${rows.length} row(s), all or nothing — row ${Number(out.stopped_at) + 1} refused, nothing kept`
        : `${out.ok}/${rows.length} row(s) written${out.failed ? `, ${out.failed} refused` : ''}`,
      req
    })
    if (out.rolled_back) {
      const bad = out.results.find((r) => r.status !== 424 && r.status >= 400)
      return reply.code(422).send({
        error: `Row ${Number(out.stopped_at) + 1} was refused: ${bad?.error ?? 'failed'} — nothing was created`,
        code: 'BULK_ATOMIC_REFUSED',
        data: out
      })
    }
    return reply.code(207).send({ data: out })
  })

  // Results of an async bulk run. The caller who queued it, or an admin.
  app.get('/:collection/bulk/:runId', async (req, reply) => {
    const { collection, runId } = req.params as { collection: string; runId: string }
    if (!/^\d+$/.test(runId)) return reply.code(400).send({ error: 'Invalid run id' })
    const raw = await app.redis.get(bulkResultKey(runId)).catch(() => null)
    if (!raw) {
      return reply.code(404).send({
        error: 'No results for this run — they are kept for 24 hours after it was queued'
      })
    }
    const stored = JSON.parse(raw) as { owner: string; collection: string } & Record<
      string,
      unknown
    >
    if (stored.collection !== collection) return reply.code(404).send({ error: 'Not found' })
    if (!req.isAdmin && stored.owner !== String(req.user!.id).toUpperCase())
      return reply.code(404).send({ error: 'Not found' })
    const { owner: _owner, ...rest } = stored
    const job = (await db('nivaro_job_runs')
      .where({ id: Number(runId) })
      .first('status', 'progress', 'outcome', 'started_at', 'finished_at', 'duration_ms')
      .catch(() => null)) as Record<string, unknown> | null
    return reply.send({
      data: {
        run_id: Number(runId),
        ...rest,
        job: job ? { ...job, progress: parseJson(job.progress as string | null) } : null
      }
    })
  })

  app.post('/:collection', async (req, reply) => {
    const { collection } = req.params as { collection: string }
    const q = req.query as Record<string, string>
    const parentCollection = q.parent_collection ?? null
    const parentId = q.parent_id ?? null
    // Sandbox key (#166): the write is permission-checked and shaped like a
    // real response, but NOTHING persists — integration test traffic against
    // production stays side-effect free.
    const dryRun = q.dry_run === '1' || q.dry_run === 'true'
    // `?start_state=<key>` = the body's `$start_state` (services/start-state.ts):
    // the record starts its pipeline in that step. The body's own key wins.
    if (
      typeof q.start_state === 'string' &&
      q.start_state.trim() !== '' &&
      req.body &&
      typeof req.body === 'object' &&
      !Array.isArray(req.body) &&
      (req.body as Record<string, unknown>).$start_state == null
    ) {
      ;(req.body as Record<string, unknown>).$start_state = q.start_state.trim()
    }
    if (req.user?.api_key_sandbox || dryRun) {
      // A rehearsal: everything a create runs, nothing stored. A sandbox key
      // gets it on every create; any caller gets it with ?dry_run=1.
      if (req.user?.api_key_sandbox && /^nivaro_/i.test(collection)) {
        return reply.code(403).send({ error: 'Sandbox keys cannot write system collections' })
      }
      try {
        const report = await rehearseCreate(
          req.user!,
          collection,
          (req.body ?? {}) as Record<string, unknown>,
          req,
          req.workspaceId ?? undefined,
          { callerPayload: true }
        )
        if (dryRun) return reply.code(200).send(report)
        // Sandbox: shaped like the real answer.
        if (!report.ok) {
          return reply.code(report.status).send({
            error: report.error,
            ...(report.code ? { code: report.code } : {}),
            ...(report.violations !== undefined ? { violations: report.violations } : {}),
            sandbox: true
          })
        }
        return reply.code(201).send({
          data: { ...report.data, id: report.matched_id ?? `sandbox-${Date.now().toString(36)}` },
          sandbox: true,
          ...(report.would === 'update'
            ? { meta: { upserted: true, matched_id: report.matched_id, keys: report.keys } }
            : {})
        })
      } catch (err) {
        return handleError(err, reply)
      }
    }
    try {
      const made = await createOneReported(
        req.user!,
        collection,
        req.body as Record<string, unknown>,
        req,
        req.workspaceId ?? undefined
      )
      const item = made.item
      if (parentCollection && parentId) {
        await logActivity({
          action: 'o2m-create',
          user: req.user!.id,
          collection: parentCollection,
          item: parentId,
          comment: JSON.stringify({
            child_collection: collection,
            child_id: String(made.id),
            snapshot: item
          }),
          req
        })
      }
      // Links the create carried that did not land — named, never silent.
      const linkMeta = made.linkFailures.length ? { link_failures: made.linkFailures } : {}
      // Created, but the creator's own read-back hides it: `data` is the id
      // alone (clients that read data.id keep working) and meta says why.
      if (!made.readable && made.id != null) {
        const meta = await outOfViewMeta(req, collection, made.id)
        return reply.code(201).send({ data: { id: made.id }, meta: { ...meta, ...linkMeta } })
      }
      // A create the natural key routed to an existing record says so.
      const upsert = upsertInfoOf(item)
      if (upsert) {
        reply.header('x-nivaro-upserted', String(upsert.matched_id))
        return reply
          .code(201)
          .send({ data: item, meta: { upserted: true, ...upsert, ...linkMeta } })
      }
      // Started in the step the create named: the answer shows where it stands.
      const data = made.startState && item ? { ...item, $state: made.startState } : item
      return reply.code(201).send({ data, ...(made.linkFailures.length ? { meta: linkMeta } : {}) })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  app.patch('/:collection/:id', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }
    if (!id?.trim()) return reply.code(400).send({ error: 'A record id is required' })
    const q = req.query as Record<string, string>
    const parentCollection = q.parent_collection ?? null
    const parentId = q.parent_id ?? null
    // `?state=<key>` = the body's `$state` (services/update-state.ts): the record moves to
    // that step through the manual-move path. The body's own key wins; same for the note.
    if (req.body == null && typeof q.state === 'string' && q.state.trim() !== '') req.body = {}
    stateFromQuery(req.body, q)
    // A rehearsal (#3222): everything an update runs, the UPDATE rolled back, the before/after
    // diff answered. Any caller with ?dry_run=1 — a sandbox key too (nothing is stored).
    if (q.dry_run === '1' || q.dry_run === 'true') {
      if (req.user?.api_key_sandbox && /^nivaro_/i.test(collection)) {
        return reply.code(403).send({ error: 'Sandbox keys cannot write system collections' })
      }
      try {
        const lockRefusal = await editLockRefusal(req, collection, id)
        if (lockRefusal) {
          const body = lockRefusal.body
          return reply.send({
            dry_run: true,
            ok: false,
            status: lockRefusal.status,
            would: null,
            id,
            changes: [],
            unchanged: [],
            hidden: [],
            filled: [],
            ignored: [],
            links: {},
            nested: {},
            notes: ['Nothing was saved.'],
            error: body.error,
            code: body.code,
            locked_by_name: body.locked_by_name
          })
        }
        const report = await rehearseUpdate(
          req.user!,
          collection,
          id,
          (req.body ?? {}) as Record<string, unknown>,
          req,
          req.workspaceId ?? undefined
        )
        return reply.send(report)
      } catch (err) {
        return handleError(err, reply)
      }
    }
    if (req.user?.api_key_sandbox) {
      const sim = await simulateSandboxWrite(req, collection, 'update', id)
      return reply.code(sim.code).send(sim.body)
    }
    // Edit locks are enforced: a person may not save over a record someone else holds the lock on
    // — except a save of shared text alone (rich text people write together, coedit-fields.ts).
    const { onlySharedText } = await import('../services/coedit-fields.js')
    const lockRefused = (await onlySharedText(collection, req.body))
      ? null
      : await editLockRefusal(req, collection, id)
    if (lockRefused) return reply.code(lockRefused.status).send(lockRefused.body)
    // A child row edited from its parent's page: its values before, read as the caller, so
    // the parent's history can say "Qty 3 → 4" (army 6 H1) — never a column they cannot see.
    const childBefore =
      parentCollection && parentId
        ? (((await readOne(req.user!, collection, id, req.workspaceId ?? undefined).catch(
            () => null
          )) ?? null) as Record<string, unknown> | null)
        : null
    try {
      const outcome: CreateOutcome = {}
      const item = await updateOne(
        req.user!,
        collection,
        id,
        req.body as Record<string, unknown>,
        req,
        req.workspaceId ?? undefined,
        { outcome, callerPayload: true, acceptStateMove: true }
      )
      if (parentCollection && parentId) {
        await logActivity({
          action: 'o2m-update',
          user: req.user!.id,
          collection: parentCollection,
          item: parentId,
          // A pointer for the parent's history (revision-fields.ts makes it readable per
          // reader); record notes and the Comments thread never show it (record-notes.ts).
          comment: JSON.stringify({
            child_collection: collection,
            child_id: id,
            snapshot: item,
            changes: childChanges(childBefore, item as Record<string, unknown> | null)
          }),
          req
        })
      }
      const linkMeta = outcome.linkFailures?.length ? { link_failures: outcome.linkFailures } : {}
      // The step the update named: moved, already there, or — after the fields were saved —
      // not moved and why (meta.state.moved false + error).
      const stateMeta = outcome.state ? { state: outcome.state } : {}
      // Saved, but the edit moved the record outside what the writer can see
      // (their own Zone removed): the id alone, and meta says why.
      if (item == null && outcome.readable === false) {
        const meta = await outOfViewMeta(req, collection, id)
        return reply.send({ data: { id }, meta: { ...meta, ...linkMeta, ...stateMeta } })
      }
      const meta = { ...linkMeta, ...stateMeta }
      return reply.send({ data: item, ...(Object.keys(meta).length ? { meta } : {}) })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // The one record of a singleton collection (the SDK's updateSingleton):
  // updated when it exists, created when the collection is empty. A
  // collection holding several records is not a singleton and says so.
  app.patch('/:collection', async (req, reply) => {
    // Migration 516: every activity row this request writes is one burst.
    markActivityBurst(req, 'bulk')
    const { collection } = req.params as { collection: string }
    if (req.user?.api_key_sandbox) {
      const sim = await simulateSandboxWrite(req, collection, 'update', 'singleton')
      return reply.code(sim.code).send(sim.body)
    }
    try {
      const page = await readItems(
        req.user!,
        collection,
        { fields: ['id'], limit: 2 },
        req,
        req.workspaceId ?? undefined
      )
      const rows = (page.data ?? []) as Array<{ id: string | number }>
      if (rows.length > 1) {
        return reply.code(409).send({
          statusCode: 409,
          error: 'Conflict',
          code: 'NOT_A_SINGLETON',
          message: `${collection} holds more than one record; update one by its id`
        })
      }
      const body = req.body as Record<string, unknown>
      const item =
        rows.length === 1
          ? await updateOne(
              req.user!,
              collection,
              String(rows[0].id),
              body,
              req,
              req.workspaceId ?? undefined,
              { callerPayload: true }
            )
          : await createOne(req.user!, collection, body, req, req.workspaceId ?? undefined, {
              callerPayload: true
            })
      return reply.send({ data: item })
    } catch (err) {
      return handleError(err, reply)
    }
  })

  app.delete('/:collection/:id', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }
    // `DELETE /items/<collection>/` used to answer 204 and log a delete of ''
    // while removing nothing — a script whose id variable came back blank
    // read that as success.
    if (!id?.trim()) return reply.code(400).send({ error: 'A record id is required' })
    const q = req.query as Record<string, string>
    const parentCollection = q.parent_collection ?? null
    const parentId = q.parent_id ?? null
    if (req.user?.api_key_sandbox) {
      const sim = await simulateSandboxWrite(req, collection, 'delete', id)
      return reply.code(sim.code).send(sim.body)
    }
    // capture snapshot before deletion so we can store it in parent activity
    let childSnapshot: Record<string, unknown> | null = null
    // Read as the caller: the parent's history never carries columns they cannot see.
    if (parentCollection && parentId) {
      childSnapshot = ((await readOne(
        req.user!,
        collection,
        id,
        req.workspaceId ?? undefined
      ).catch(() => null)) ?? null) as Record<string, unknown> | null
    }
    try {
      await deleteOne(req.user!, collection, id, req, req.workspaceId ?? undefined)
      if (parentCollection && parentId) {
        await logActivity({
          action: 'o2m-delete',
          user: req.user!.id,
          collection: parentCollection,
          item: parentId,
          comment: JSON.stringify({
            child_collection: collection,
            child_id: id,
            snapshot: childSnapshot
          }),
          req
        })
      }
      return reply.code(204).send()
    } catch (err) {
      return handleError(err, reply)
    }
  })

  // POST /items/:collection/:id/clone — clone an item
  app.post('/:collection/:id/clone', async (req, reply) => {
    const { collection, id } = req.params as { collection: string; id: string }

    const body = (req.body ?? {}) as {
      field_overrides?: Record<string, unknown>
      exclude_fields?: string[]
      include_sub_rows?: string[]
    }

    try {
      if (isSystemCollection(collection)) return reply.code(403).send({ error: 'Forbidden' })
      // Read as the caller: User Scopes, the row filter and the read field list
      // decide what exists and what can be copied.
      // `keepMasked`: copyableValues leaves out a field a read hook masked for the caller.
      const original = (await readOne(
        req.user!,
        collection,
        id,
        req.workspaceId ?? undefined,
        undefined,
        undefined,
        { keepMasked: true }
      )) as Record<string, unknown> | null
      if (!original) return reply.code(404).send({ error: 'Not found' })

      // Never copied — the one copy rule every clone path uses (services/copy-rules.ts):
      // id + audit stamps, the pipeline's state field, auto-ids, calculated values and
      // stored rollups, read-only and hidden fields (partner statuses, external ids,
      // integration triggers), "do not duplicate" fields and the collection's own
      // never-copy list. The copy is a NEW record: the create below starts its
      // pipeline at the start state, resolves owners and starts SLA clocks fresh.
      const { getCollection, getFields } = await import('../services/collections.js')
      const { copyRulesFor, copyableValues, linkSetsToCopy } = await import(
        '../services/copy-rules.js'
      )
      const colMeta = await getCollection(collection)
      if (!colMeta) throw new CollectionNotFoundError(collection)
      const registered = await getFields(collection)
      const skip = await copyRulesFor(collection)
      const clone = copyableValues(original, skip)

      // Caller-supplied overrides: registered fields that may copy only — a person
      // cannot use a clone to write a state, read-only, generated or partner field.
      if (body.field_overrides) {
        const allowedSet = new Set(registered.map((f) => f.field))
        for (const [field, value] of Object.entries(body.field_overrides)) {
          if (allowedSet.has(field) && !skip.has(field)) clone[field] = value
        }
      }

      // The many-to-many lists (Zone, Project Sub Type…) follow the copy like
      // More → Duplicate's, under the same rule. Each link is written by the create
      // as the caller; a list the caller may not set, or a link refused there, is
      // left out quietly and named in the answer (`not_copied`, field names only).
      const notCopied: Array<{ field: string; reason: string }> = []
      const linkCopy = await linkSetsToCopy(req.user!, collection, id, {
        isAdmin: req.isAdmin
      }).catch(() => ({ links: {}, notCopied: [] }))
      const links: Record<string, unknown> = linkCopy.links
      notCopied.push(...linkCopy.notCopied)
      if (Object.keys(links).length > 0 && !req.isAdmin) {
        // Fail closed: a field list we could not get means no list may be set.
        const allowed = await getAllowedFields(req.user!, 'create', collection).catch(
          () => [] as string[]
        )
        if (allowed && !allowed.includes('*'))
          for (const f of Object.keys(links))
            if (!allowed.includes(f)) {
              delete links[f]
              notCopied.push({ field: f, reason: 'no-access' })
            }
      }
      Object.assign(clone, links)

      if (body.exclude_fields) {
        for (const field of body.exclude_fields) delete clone[field]
      }

      // A copy holding the original's natural key would be routed onto the
      // original by the create (natural-key upsert) — refuse instead.
      const keys = upsertKeysOf(colMeta as { upsert_keys?: string | null }).map((k) =>
        k.replace(/\?$/, '')
      )
      if (
        keys.length > 0 &&
        keys.every((k) => String(clone[k] ?? '') === String(original[k] ?? ''))
      )
        return reply.code(409).send({
          error: `A copy needs a different ${keys.join(' / ')} — this one would replace the original`,
          code: 'CLONE_SAME_KEY'
        })

      // If collection has draft_publish_enabled, set _status to draft
      if ((colMeta as { draft_publish_enabled?: unknown }).draft_publish_enabled) {
        clone._status = 'draft'
      }

      // A create as the caller: permissions, scope guard, edit lock of a
      // parent in approval, hooks, rules, validation and auto-ids all apply.
      const made = await createOneReported(
        req.user!,
        collection,
        clone,
        req,
        req.workspaceId ?? undefined
      )
      const newId = made.id
      for (const failure of made.linkFailures) {
        const field = failure.split(':')[0]?.trim()
        if (field && !notCopied.some((n) => n.field === field))
          notCopied.push({ field, reason: 'refused' })
      }

      // Clone sub-rows for requested fields
      if (body.include_sub_rows?.length) {
        for (const field of body.include_sub_rows) {
          const subRows = (await db('nivaro_sub_rows')
            .where({ collection, item_id: String(id), field })
            .orderBy('sort', 'asc')) as Record<string, unknown>[]

          for (const sr of subRows) {
            await db('nivaro_sub_rows').insert({
              collection,
              item_id: String(newId),
              field,
              sort: sr.sort,
              data: sr.data,
              created_at: new Date(),
              updated_at: new Date()
            })
          }
        }
        // S8 (realtime gaps 2026-11-17): the copy's sub-row grids, for a page already open on it.
        queueForeignAspect(collection, String(newId), '$related')
      }

      await logActivity({
        action: 'clone',
        user: req.user!.id,
        collection,
        item: String(newId),
        comment: JSON.stringify({ source_id: id }),
        req
      })

      return reply
        .code(201)
        .send({ data: { id: newId, ...(notCopied.length ? { not_copied: notCopied } : {}) } })
    } catch (err) {
      return handleError(err, reply)
    }
  })
}

// ─── Sandbox key simulation (#166) ───────────────────────────────────────────
// Runs the SAME permission gate as a real write, then fabricates a realistic
// response with `sandbox: true` — nothing touches the database. Deliberately
// route-level: hooks/rules/computed fields never run, so no side effect can
// leak from "simulated" work.
async function simulateSandboxWrite(
  req: import('fastify').FastifyRequest,
  collection: string,
  action: 'create' | 'update' | 'delete',
  id: string | null
): Promise<{ code: number; body: unknown }> {
  const { can } = await import('../services/permissions.js')
  if (/^nivaro_/i.test(collection)) {
    return { code: 403, body: { error: 'Sandbox keys cannot write system collections' } }
  }
  const allowed = await can(req.user!, action, collection)
  if (!allowed) {
    return { code: 403, body: { error: `No ${action} permission on ${collection}` } }
  }
  if (action === 'delete') {
    return { code: 200, body: { data: { id, deleted: true }, sandbox: true } }
  }
  const payload = (req.body ?? {}) as Record<string, unknown>
  if (action === 'update') {
    // As the caller: a sandbox key never sees a row its user could not open.
    const current = ((await readOne(
      req.user!,
      collection,
      String(id),
      req.workspaceId ?? undefined
    ).catch(() => null)) ?? null) as Record<string, unknown> | null
    if (!current) return { code: 404, body: { error: 'Not found' } }
    return { code: 200, body: { data: { ...current, ...payload }, sandbox: true } }
  }
  return {
    code: 201,
    body: {
      data: { id: `sandbox-${Date.now().toString(36)}`, ...payload },
      sandbox: true
    }
  }
}

/** Of the transitions a bulk move names, the one for this record: same template, starting at the
 *  record's current state, else a from-any one. Null = none applies here. Several from this state
 *  into different steps (Send Back → Started / → Level 1) is a choice the caller must make, so
 *  it is refused (`ambiguous`) rather than guessed. */
export function pickBulkTransition<
  T extends { template: unknown; from_state?: unknown; to_state?: unknown }
>(candidates: T[], instance: { template: unknown; current_state?: unknown }): T | null {
  return pickBulkTransitionWhy(candidates, instance).transition
}

export function pickBulkTransitionWhy<
  T extends { template: unknown; from_state?: unknown; to_state?: unknown }
>(
  candidates: T[],
  instance: { template: unknown; current_state?: unknown }
): { transition: T | null; ambiguous: boolean } {
  const key = (v: unknown) => String(v ?? '').toUpperCase()
  const own = candidates.filter((t) => key(t.template) === key(instance.template))
  if (own.length === 0) return { transition: null, ambiguous: false }
  if (own.length === 1 && candidates.length === 1) return { transition: own[0], ambiguous: false }
  const fromHere = own.filter(
    (t) => t.from_state != null && key(t.from_state) === key(instance.current_state)
  )
  const pool = fromHere.length > 0 ? fromHere : own.filter((t) => t.from_state == null)
  if (new Set(pool.map((t) => key(t.to_state))).size > 1)
    return { transition: null, ambiguous: true }
  return { transition: pool[0] ?? null, ambiguous: false }
}
