import { randomUUID } from 'node:crypto'
import type Anthropic from '@anthropic-ai/sdk'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  bucketLabelSpaced,
  castBigint,
  castFloat,
  infoColumns,
  infoSelect
} from '../db/dialect/users-ai-config.js'
import { db } from '../db/index.js'
import { dateAdd, nowUtc } from '../db/sql-dialect.js'
import { findDuplicates, getAiCollectionSettings, runAiValidation } from '../hooks/ai-validation.js'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { aiUserFor, noteAiBulkPlans } from '../services/ai-admin-mode.js'
import { MAX_ROUNDS, runChatLoop } from '../services/ai-chat-loop.js'
import {
  cheapClientFor,
  describeAiProvider,
  getAiClient,
  getAiModelSettings
} from '../services/ai-client.js'
import {
  feedbackSummary,
  formatPlaybooksForPrompt,
  recordFeedback,
  recordPlaybook,
  retrievePlaybooks
} from '../services/ai-playbooks.js'
import { takeFallbackNote } from '../services/ai-quality.js'
import { routedCreate } from '../services/ai-routing.js'
import { consumeText, streamMessage } from '../services/ai-stream.js'
import {
  pickStreamMode,
  registerStream,
  requestStreamStop,
  type StreamDelivery,
  socketDelivery,
  sseDelivery,
  userHasSocket
} from '../services/ai-stream-delivery.js'
import { loadProposal, saveProposal } from '../services/autofill-store.js'
import { AI_ASK, AI_AUTOFILL } from '../services/core-permissions/ai-comms-reports.js'
import { proposeFromDocuments } from '../services/document-autofill.js'
import { ACCEPTED_EXTENSIONS, extractDocumentText } from '../services/document-extract.js'
import { getFile, readFileBuffer, uploadFileBuffer } from '../services/files.js'
import { withJobRun } from '../services/job-runs.js'
import { notifyUser } from '../services/notification-channels.js'
import { can, getAllowedFields } from '../services/permissions.js'
import { getLabels } from '../services/queues.js'
import { currentTraceMeta, runInTrace } from '../services/request-trace.js'
import { hasPermission } from '../services/special-permissions.js'
import {
  isSecretColumn,
  isSystemCollection,
  sensitiveColumns,
  systemReadableColumns
} from '../services/system-collections.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { isAdminRole } from '../services/user-scopes.js'
import { userTimeZone } from '../services/user-time.js'
import type { User } from '../types.js'

/** AI governance (#407): per-feature toggles — settings.ai_disabled_features
 *  JSON list of route keys; a disabled feature answers 403 with the reason. */
async function aiFeatureEnabled(key: string): Promise<boolean> {
  try {
    const row = await db('nivaro_settings').first('ai_disabled_features')
    const list = row?.ai_disabled_features ? (JSON.parse(row.ai_disabled_features) as string[]) : []
    return !list.includes(key)
  } catch {
    return true
  }
}

interface AiFilter {
  field: string
  op: string
  value?: unknown
}

/** One /ai/query filter as an items-service filter: a direct field is
 *  `{field: {_op: v}}`, a dotted relation path `{alias: {field: {_op: v}}}`
 *  (the items service reads a to-many alias as "some related row matches"). */
export function aiFilterToItems(f: AiFilter): Record<string, unknown> {
  let leaf: Record<string, unknown>
  switch (f.op) {
    case 'eq':
      leaf = f.value === null ? { _null: true } : { _eq: f.value }
      break
    case 'neq':
      leaf = f.value === null ? { _nnull: true } : { _neq: f.value }
      break
    case 'in':
      leaf = { _in: Array.isArray(f.value) ? f.value : [f.value] }
      break
    case 'null':
      leaf = { _null: true }
      break
    case 'nnull':
      leaf = { _nnull: true }
      break
    default:
      leaf = { [`_${f.op}`]: f.value }
  }
  const dot = f.field.indexOf('.')
  if (dot < 0) return { [f.field]: leaf }
  return { [f.field.slice(0, dot)]: { [f.field.slice(dot + 1)]: leaf } }
}

/** #2739 — the live mirror for a turn in a shared conversation (null when nobody else is in it). */
async function openTurnMirror(
  turn: import('../services/ai-conversation-turn.js').ConversationTurn,
  asker: User,
  hasPageContext: boolean
) {
  if (turn.participants.length < 2) return null
  const [{ openLiveMirror }, { emitToUser }] = await Promise.all([
    import('../services/ai-live-session.js'),
    import('../services/live-progress.js')
  ])
  return openLiveMirror({
    conversationId: turn.conversation.id,
    questionMessageId: turn.questionMessageId,
    asker,
    participantIds: turn.participants,
    hasPageContext,
    emit: (uid, payload) => emitToUser(uid, 'ai:live', payload)
  }).catch(() => null)
}

const ALLOWED_OPS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'in',
  'null',
  'nnull'
])

const VALUELESS_OPS = new Set(['null', 'nnull'])

/**
 * The record gate for AI tools that read one record's data or history: the
 * record must be readable as the caller (readOne — row filter, User Scopes,
 * tree permission), and only the fields they may read ride along. null = the
 * caller cannot open it (answer 404); `fields` null = every field.
 */
async function readableRecord(
  req: FastifyRequest,
  collection: string,
  item: string | number
): Promise<{ row: Record<string, unknown>; fields: Set<string> | null } | null> {
  const { readOne } = await import('../services/items.js')
  const { getAllowedFields } = await import('../services/permissions.js')
  const row = (await readOne(req.user!, collection, item, req.workspaceId ?? undefined).catch(
    () => null
  )) as Record<string, unknown> | null
  if (!row) return null
  if (req.isAdmin) return { row, fields: null }
  const allowed = await getAllowedFields(req.user!, 'read', collection)
  return { row, fields: allowed === null || allowed.includes('*') ? null : new Set(allowed) }
}

// Extract a JSON object from a model response — strips code fences and surrounding prose.
function extractJson(text: string): unknown {
  let t = text.trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence?.[1]) t = fence[1].trim()
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start >= 0 && end > start) t = t.slice(start, end + 1)
  return JSON.parse(t)
}

function describeQuery(
  collection: string,
  filters: AiFilter[],
  sort: { field: string; dir: 'asc' | 'desc' } | null,
  limit: number
): string {
  const parts = filters.map((f) =>
    VALUELESS_OPS.has(f.op) ? `${f.field} ${f.op}` : `${f.field} ${f.op} ${JSON.stringify(f.value)}`
  )
  let out = `${collection}${parts.length ? ` where ${parts.join(' and ')}` : ''}`
  if (sort) out += `, sorted by ${sort.field} ${sort.dir}`
  out += `, limit ${limit}`
  return out
}

export async function aiRoutes(app: FastifyInstance) {
  // POST /ai/query — natural-language → validated filter DSL → knex query
  // What the AI features are configured to use (no secrets) — Settings → AI.
  app.get('/provider', { preHandler: requireAdmin }, async () => {
    return { data: await describeAiProvider() }
  })

  // Round trip one tiny prompt through the configured provider so a gateway
  // (token endpoint, base URL, model id) can be proven from the Settings page
  // before any feature depends on it.
  app.post('/test', { preHandler: requireAdmin }, async (_req, reply) => {
    const info = await describeAiProvider()
    if (!info.configured)
      return reply
        .code(503)
        .send({ error: `AI not configured: ${info.reason ?? 'unknown'}`, ...info })
    const client = await getAiClient()
    if (!client) return reply.code(503).send({ error: 'AI not configured', ...info })
    const { model } = await getAiModelSettings()
    const t0 = Date.now()
    try {
      const res = await client.messages.create({
        model,
        max_tokens: 20,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }]
      })
      const text = res.content
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('')
        .trim()
      // Prove the cache when it is switched on: the same padded system prompt
      // twice — the first call writes the cache, the second should read it
      // back. Padding is ~5k tokens, over every model's minimum (Haiku 4.5
      // needs 4,096), so a zero on the read call means the provider dropped
      // the markers, not that the prompt was too short. An OpenAI-shaped
      // gateway reports reads only (cached_tokens), never writes.
      let cache: { wrote: number; read: number } | undefined
      if (info.caching) {
        const system = `You are a connectivity probe. Reply with the single word OK. ${'The quick brown fox jumps over the lazy dog. '.repeat(500)}`
        const probe = () =>
          client.messages.create({
            model,
            max_tokens: 5,
            system,
            messages: [{ role: 'user', content: 'OK?' }]
          })
        const first = await probe()
        const second = await probe()
        cache = {
          wrote: first.usage.cache_creation_input_tokens ?? 0,
          read: second.usage.cache_read_input_tokens ?? 0
        }
      }
      return {
        data: {
          ...info,
          ms: Date.now() - t0,
          reply: text.slice(0, 200),
          model_reported: res.model,
          usage: res.usage,
          cache
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: message.slice(0, 600), ...info, ms: Date.now() - t0 })
    }
  })

  app.post('/query', { preHandler: authenticate }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }

    const {
      collection,
      prompt,
      filters: preFilters,
      sort: preSort,
      limit: preLimit,
      offset: preOffset
    } = req.body as {
      collection?: string
      prompt?: string
      filters?: unknown
      sort?: unknown
      limit?: unknown
      offset?: unknown
    }
    if (!collection || (!prompt && !Array.isArray(preFilters))) {
      return reply.code(400).send({ error: 'collection and either prompt or filters are required' })
    }
    if (collection.startsWith('nivaro_')) {
      return reply.code(403).send({ error: 'System collections cannot be queried' })
    }
    if (!(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const fields = (await db('nivaro_fields')
      .where({ collection })
      .select('field', 'type', 'note')) as Array<{
      field: string
      type: string
      note: string | null
    }>
    if (fields.length === 0) {
      return reply.code(404).send({ error: 'Collection not registered' })
    }

    // Virtual O2M/M2M "fields" have no real DB column — exclude from direct filters.
    // Covers both named aliases (one_field) and unnamed relations matched by many_collection.
    const o2mRelsMeta = (await db('nivaro_relations')
      .where({ one_collection: collection })
      .whereNull('junction_field')
      .select('one_field', 'many_collection', 'many_field')) as Array<{
      one_field: string | null
      many_collection: string
      many_field: string
    }>
    const m2mRelsMeta = (await db('nivaro_relations')
      .where({ one_collection: collection })
      .whereNotNull('junction_field')
      .select('one_field', 'many_collection', 'many_field', 'junction_field')) as Array<{
      one_field: string | null
      many_collection: string
      many_field: string
      junction_field: string
    }>
    const virtualFieldNames = new Set<string>()
    for (const r of [...o2mRelsMeta, ...m2mRelsMeta]) {
      if (r.one_field) virtualFieldNames.add(r.one_field)
      else virtualFieldNames.add(r.many_collection)
    }
    // Only fields the caller may read are offered, filtered or sorted on: a
    // filter is an oracle as surely as a column in the answer.
    const isAdmin = !!req.isAdmin
    const allowedHere = isAdmin ? null : await getAllowedFields(req.user!, 'read', collection)
    const directFields = fields.filter(
      (f) =>
        !virtualFieldNames.has(f.field) &&
        !isSecretColumn(f.field) &&
        (allowedHere === null || allowedHere.includes('*') || allowedHere.includes(f.field))
    )
    const fieldNames = new Set(directFields.map((f) => f.field))

    // ── Relation context ──────────────────────────────────────────────────────
    // Maps a dotted filter path (e.g. "department_id.name") to enough info to
    // generate the right subquery at execution time.

    type RelInfo =
      | {
          type: 'm2o'
          fkField: string
          relatedCollection: string
          relatedField: string
          fieldType: string
        }
      | {
          type: 'o2m'
          manyCollection: string
          fkField: string
          relatedField: string
          fieldType: string
        }
      | {
          type: 'm2m'
          junctionCollection: string
          junctionFk: string
          junctionRelFk: string
          relatedCollection: string
          relatedField: string
          fieldType: string
        }

    const relationalFieldMap = new Map<string, RelInfo>()
    const relPromptLines: string[] = []

    // Returns the real (non-virtual) fields of a related collection the caller
    // may filter on: never a credential, on a system table only the columns a
    // non-admin may read there (none past the person directory), elsewhere
    // only what the caller's read policy allows.
    async function realFields(col: string): Promise<Array<{ field: string; type: string }>> {
      let allowed: readonly string[] | null = null
      if (isSystemCollection(col)) {
        if (!isAdmin) {
          allowed = systemReadableColumns(col)
          if (!allowed) return []
        }
      } else if (!isAdmin) {
        if (!(await can(req.user!, 'read', col))) return []
        const own = await getAllowedFields(req.user!, 'read', col)
        allowed = own === null || own.includes('*') ? null : own
      }
      const sensitive = sensitiveColumns(col)
      return (await allFields(col)).filter(
        (f) =>
          !isSecretColumn(f.field) &&
          !sensitive.includes(f.field.toLowerCase()) &&
          (allowed === null || allowed.includes(f.field))
      )
    }

    // Falls back to DB column introspection when nivaro_fields has no registered fields
    // (or only 'id'), so unregistered lookup tables still expose their columns to the AI.
    async function allFields(col: string): Promise<Array<{ field: string; type: string }>> {
      const [all, rels] = await Promise.all([
        db('nivaro_fields').where({ collection: col }).select('field', 'type') as Promise<
          Array<{ field: string; type: string }>
        >,
        db('nivaro_relations')
          .where({ one_collection: col })
          .select('one_field', 'many_collection') as Promise<
          Array<{ one_field: string | null; many_collection: string }>
        >
      ])
      const vSet = new Set<string>()
      for (const r of rels) vSet.add(r.one_field ?? r.many_collection)
      const registered = all.filter((f) => !vSet.has(f.field))

      // If no fields (or only 'id') are registered, introspect actual DB columns.
      const needsFallback =
        registered.length === 0 || (registered.length === 1 && registered[0].field === 'id')
      if (needsFallback) {
        try {
          const colInfo = (await db(col).columnInfo()) as Record<string, { type: string }>
          return Object.entries(colInfo).map(([field, meta]) => ({ field, type: meta.type }))
        } catch {
          return registered
        }
      }
      return registered
    }

    // M2O — FK lives on this collection, points to one_collection
    const m2oRels = (await db('nivaro_relations')
      .where({ many_collection: collection })
      .whereNull('junction_field')
      .whereNotNull('one_collection')
      .select('many_field', 'one_collection')) as Array<{
      many_field: string
      one_collection: string
    }>

    for (const rel of m2oRels) {
      const relFields = await realFields(rel.one_collection)
      if (!relFields.length) continue
      relPromptLines.push(
        `  "${rel.many_field}" → M2O → "${rel.one_collection}" (filter as ${rel.many_field}.<field>):`
      )
      for (const rf of relFields) {
        const path = `${rel.many_field}.${rf.field}`
        relationalFieldMap.set(path, {
          type: 'm2o',
          fkField: rel.many_field,
          relatedCollection: rel.one_collection,
          relatedField: rf.field,
          fieldType: rf.type
        })
        relPromptLines.push(`    - ${path} (${rf.type})`)
      }
    }

    // O2M — FK lives on many_collection, points back here.
    // one_field may be null for unnamed relations; fall back to many_collection as path prefix.
    // An unnamed relation (no alias field) has no filter path in the items
    // service, which runs the query — it is not offered.
    for (const rel of o2mRelsMeta) {
      if (!rel.one_field) continue
      const prefix = rel.one_field
      const relFields = await realFields(rel.many_collection)
      if (!relFields.length) continue
      relPromptLines.push(
        `  "${prefix}" → O2M → "${rel.many_collection}" (filter as ${prefix}.<field>; matches records that have ≥1 related row):`
      )
      for (const rf of relFields) {
        const path = `${prefix}.${rf.field}`
        if (relationalFieldMap.has(path)) continue
        relationalFieldMap.set(path, {
          type: 'o2m',
          manyCollection: rel.many_collection,
          fkField: rel.many_field,
          relatedField: rf.field,
          fieldType: rf.type
        })
        relPromptLines.push(`    - ${path} (${rf.type})`)
      }
    }

    // M2M — via junction table (reuses m2mRelsMeta from above).
    // The counterpart junction relation normally has junction_field set too (it
    // points back at this side's FK), so the lookup must NOT require it null —
    // matching findM2MRelation() in services/items.ts and schema-builder.ts.
    // The relation row itself can never match (its many_field ≠ its junction_field).
    for (const rel of m2mRelsMeta) {
      if (!rel.one_field) continue
      const prefix = rel.one_field
      const otherRel = (await db('nivaro_relations')
        .where({ many_collection: rel.many_collection, many_field: rel.junction_field })
        .whereNotNull('one_collection')
        .first()) as { one_collection: string } | undefined
      if (!otherRel) continue
      const relFields = await realFields(otherRel.one_collection)
      if (!relFields.length) continue
      relPromptLines.push(
        `  "${prefix}" → M2M → "${otherRel.one_collection}" via "${rel.many_collection}" (filter as ${prefix}.<field>):`
      )
      for (const rf of relFields) {
        const path = `${prefix}.${rf.field}`
        if (relationalFieldMap.has(path)) continue
        relationalFieldMap.set(path, {
          type: 'm2m',
          junctionCollection: rel.many_collection,
          junctionFk: rel.many_field,
          junctionRelFk: rel.junction_field,
          relatedCollection: otherRel.one_collection,
          relatedField: rf.field,
          fieldType: rf.type
        })
        relPromptLines.push(`    - ${path} (${rf.type})`)
      }
    }

    // ── AI call (skipped when pre-computed filters are provided) ─────────────
    let parsed: { filters?: unknown; sort?: unknown; limit?: unknown; interpreted?: unknown } = {}
    let interpreted = ''

    if (preFilters) {
      // Pagination re-fetch — reuse filters returned from the first page
      parsed = { filters: preFilters, sort: preSort, limit: preLimit, interpreted: '' }
    } else {
      const today = new Date().toISOString().slice(0, 10)
      const system = [
        'You translate natural-language data questions into a strict JSON filter DSL.',
        `Today's date is ${today} — resolve relative dates ("last week", "this month") into ISO date strings.`,
        `The target collection is "${collection}" with these direct fields:`,
        ...directFields.map((f) => `- ${f.field} (${f.type})${f.note ? ` — ${f.note}` : ''}`),
        ...(relPromptLines.length
          ? [
              '',
              "Relational fields — use these dotted paths when the user's query refers to a related concept:",
              ...relPromptLines
            ]
          : []),
        '',
        'RULES (follow strictly):',
        '1. When the user\'s query refers to a concept that matches a relation name (e.g. "category" → use "categories.<field>"), ALWAYS use the dotted relational path — never substitute a different direct field as a proxy.',
        "2. If no field or relational path accurately matches the user's intent, omit that filter entirely rather than approximating with an unrelated field.",
        '3. Only use fields and dotted paths from the lists above. "sort" must be a direct field. "limit" is optional.',
        '4. op must be one of: eq, neq, gt, gte, lt, lte, contains, in, null, nnull. "in" takes an array value; "null"/"nnull" take no value.',
        '5. For integer/numeric fields (int, bigint, float, etc.), use numeric values — never wrap them in quotes.',
        '',
        'Return ONLY a JSON object, no prose and no code fences:',
        '{"filters":[{"field":"<field or dotted.path>","op":"<op>","value":<value>}],"sort":{"field":"<direct field>","dir":"asc"|"desc"},"limit":<number>,"interpreted":"<one-line summary>"}'
      ].join('\n')

      const { model } = await getAiModelSettings()
      const message = await client.messages.create({
        model,
        max_tokens: 800,
        system,
        messages: [{ role: 'user', content: prompt! }]
      })
      const raw = message.content[0]?.type === 'text' ? message.content[0].text : ''

      try {
        parsed = extractJson(raw) as typeof parsed
      } catch {
        return reply.code(422).send({ error: 'AI returned an unparseable filter', raw })
      }
    }

    interpreted =
      typeof parsed.interpreted === 'string' && parsed.interpreted.trim()
        ? parsed.interpreted.trim().slice(0, 300)
        : ''

    // Validate — direct fields OR known relational dotted paths
    const rawFilters = Array.isArray(parsed.filters) ? parsed.filters : []
    const filters: AiFilter[] = []
    for (const f of rawFilters) {
      if (!f || typeof f !== 'object') {
        return reply.code(422).send({ error: 'AI returned a malformed filter entry' })
      }
      const { field, op, value } = f as AiFilter
      const isDirectField = typeof field === 'string' && fieldNames.has(field)
      const isRelationalField = typeof field === 'string' && relationalFieldMap.has(field)
      if (!isDirectField && !isRelationalField) {
        return reply.code(422).send({ error: `Unknown field in AI filter: ${String(field)}` })
      }
      if (typeof op !== 'string' || !ALLOWED_OPS.has(op)) {
        return reply.code(422).send({ error: `Unsupported operator in AI filter: ${String(op)}` })
      }
      if (!VALUELESS_OPS.has(op) && value === undefined) {
        return reply.code(422).send({ error: `Operator ${op} requires a value` })
      }
      // Coerce string numbers to actual numbers for integer/numeric fields.
      const relInfo = relationalFieldMap.get(field as string)
      const fieldType = relInfo
        ? relInfo.fieldType
        : (directFields.find((f) => f.field === field)?.type ?? '')
      const isNumericType =
        /^(int|integer|bigint|smallint|tinyint|numeric|decimal|float|real|double|number)/i.test(
          fieldType
        )
      let coercedValue = value
      if (isNumericType && typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) {
        coercedValue = Number(value)
      } else if (isNumericType && Array.isArray(value)) {
        coercedValue = value.map((v) =>
          typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
        )
      }
      filters.push({ field, op, value: coercedValue })
    }

    let sort: { field: string; dir: 'asc' | 'desc' } | null = null
    if (parsed.sort && typeof parsed.sort === 'object') {
      const s = parsed.sort as { field?: unknown; dir?: unknown }
      if (typeof s.field === 'string' && fieldNames.has(s.field)) {
        sort = { field: s.field, dir: s.dir === 'desc' ? 'desc' : 'asc' }
      }
    }

    const limit = Math.min(Math.max(Number(parsed.limit) || 50, 1), 200)

    // Run it as the caller through the items service: row filter, User Scopes,
    // field allow-list and the credential / system-column refusals all apply,
    // exactly as on GET /items. Relation paths become nested items filters.
    const offset = Math.max(Number(preOffset) || 0, 0)
    const itemsFilter = { _and: filters.map(aiFilterToItems) }
    let result: { data: unknown[]; total?: number | null }
    try {
      const { readItems } = await import('../services/items.js')
      result = (await readItems(
        req.user!,
        collection,
        {
          filter: filters.length > 0 ? itemsFilter : undefined,
          sort: sort ? [`${sort.dir === 'desc' ? '-' : ''}${sort.field}`] : undefined,
          limit,
          offset
        },
        undefined,
        req.workspaceId ?? undefined
      )) as typeof result
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode
      if (status === 400 || status === 422)
        return reply.code(422).send({ error: (err as Error).message })
      if (status === 403) return reply.code(403).send({ error: 'Forbidden' })
      throw err
    }
    const data = result.data
    const total = Number(result.total ?? data.length)

    if (!interpreted) {
      interpreted = describeQuery(collection, filters, sort, limit)
    }

    return reply.send({ data, total, filters, sort, limit, offset, interpreted })
  })

  // POST /ai/map-columns — suggest CSV column → field mappings for the import wizard
  app.post('/map-columns', { preHandler: authenticate }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }

    const { collection, columns, sample_rows } = req.body as {
      collection?: string
      columns?: unknown
      sample_rows?: unknown
    }
    if (!collection || !Array.isArray(columns) || columns.length === 0) {
      return reply
        .code(400)
        .send({ error: 'collection and a non-empty columns array are required' })
    }
    if (!columns.every((c): c is string => typeof c === 'string')) {
      return reply.code(400).send({ error: 'columns must be an array of strings' })
    }
    if (collection.startsWith('nivaro_')) {
      return reply.code(403).send({ error: 'System collections cannot be imported into' })
    }

    const fields = (await db('nivaro_fields')
      .where({ collection })
      .select('field', 'type', 'note')) as Array<{
      field: string
      type: string
      note: string | null
    }>
    if (fields.length === 0) {
      return reply.code(404).send({ error: 'Collection not registered' })
    }
    const fieldNames = new Set(fields.map((f) => f.field))

    const samples = Array.isArray(sample_rows) ? sample_rows.slice(0, 5) : []
    const system = [
      `You map CSV column headers to fields of the "${collection}" collection.`,
      'Available fields:',
      ...fields.map((f) => `- ${f.field} (${f.type})${f.note ? ` — ${f.note}` : ''}`),
      '',
      'Return ONLY a JSON object, no prose and no code fences, with this exact shape:',
      '{"mappings":[{"column":"<input column>","field":"<field name or null>","confidence":"high"|"medium"|"low"}]}',
      'Every input column must appear exactly once. Use null for field when there is no good match.'
    ].join('\n')
    const userContent = `Columns: ${JSON.stringify(columns)}${
      samples.length ? `\nSample rows: ${JSON.stringify(samples)}` : ''
    }`

    const { model } = await getAiModelSettings()
    const message = await client.messages.create({
      model,
      max_tokens: 500,
      system,
      messages: [{ role: 'user', content: userContent }]
    })
    const raw = message.content[0]?.type === 'text' ? message.content[0].text : ''

    let parsed: { mappings?: unknown }
    try {
      parsed = extractJson(raw) as typeof parsed
    } catch {
      return reply.code(422).send({ error: 'AI returned an unparseable mapping', raw })
    }

    const aiMappings = Array.isArray(parsed.mappings) ? parsed.mappings : []
    const byColumn = new Map<string, { field?: unknown; confidence?: unknown }>()
    for (const m of aiMappings) {
      if (m && typeof m === 'object' && typeof (m as { column?: unknown }).column === 'string') {
        byColumn.set(
          (m as { column: string }).column,
          m as { field?: unknown; confidence?: unknown }
        )
      }
    }

    const mappings = columns.map((column) => {
      const m = byColumn.get(column)
      const field = m && typeof m.field === 'string' && fieldNames.has(m.field) ? m.field : null
      const confidence =
        m && (m.confidence === 'high' || m.confidence === 'medium' || m.confidence === 'low')
          ? m.confidence
          : 'low'
      return { column, field, confidence }
    })

    return reply.send({ mappings })
  })

  // POST /ai/generate — generate content for a specific field using Claude
  /**
   * SQL copilot (#54): generate MSSQL for the custom-query editor from a
   * description, explain an existing query, or fix one that errored — with
   * LIVE schema context injected (tables + columns most relevant to the
   * prompt). Admin only; the result is a draft for the editor, never
   * executed here.
   */
  // ─── AI schema editing (#550) ───────────────────────────────────────────
  // "Add a priority dropdown and a due date to tasks" → a PROPOSED operations
  // array in the change-set dialect (#653). Nothing is ever applied here —
  // the proposal flows into POST /change-sets/plan for impact preview and an
  // explicit admin APPLY. The model only proposes; humans commit schema.
  app.post('/schema', { preHandler: requireAdmin }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const b = req.body as { prompt?: string; collection?: string }
    if (!b.prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' })

    const collections = (await db('nivaro_collections')
      .whereNot('collection', 'like', 'nivaro_%')
      .select('collection')) as Array<{ collection: string }>
    const names = collections.map((c) => c.collection)
    // Column detail for the target collection + any collection the prompt mentions.
    const wanted = new Set<string>()
    if (b.collection && names.includes(b.collection)) wanted.add(b.collection)
    const hay = b.prompt.toLowerCase()
    for (const n of names) if (hay.includes(n.toLowerCase())) wanted.add(n)
    const blocks: string[] = []
    for (const t of [...wanted].slice(0, 8)) {
      try {
        const cols = (await infoColumns(db)
          .where({ table_name: t })
          .orderBy('ordinal_position')
          .select(infoSelect(db, 'column_name', 'data_type'))) as Array<{
          column_name: string
          data_type: string
        }>
        blocks.push(`${t}(${cols.map((c) => `${c.column_name} ${c.data_type}`).join(', ')})`)
      } catch {
        /* skip */
      }
    }

    const { model } = await getAiModelSettings()
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: 1200,
        system: `You translate plain-language schema requests into a JSON operations array for a headless CMS on Microsoft SQL Server. Existing collections: ${names.join(', ')}.\n\nKnown column detail:\n${blocks.join('\n')}\n\nAllowed operation shapes (return ONLY a JSON array of these, in a fenced json code block):\n[{"op":"add_column","collection":"...","field":"snake_case_name","type":"string|text|integer|decimal|boolean|date|datetime","options":{"choices":[{"value":"...","text":"..."}]?}},{"op":"add_collection","collection":"snake_case_name"},{"op":"rename_column","collection":"...","field":"...","new_name":"..."},{"op":"drop_column","collection":"...","field":"..."}]\nRules: never touch nivaro_* tables; never propose drops unless the request explicitly asks to remove something; a dropdown = type string with options.choices; prefer add over rename over drop; field names snake_case.`,
        messages: [
          {
            role: 'user',
            content: `${b.collection ? `Target collection: ${b.collection}\n` : ''}Request: ${b.prompt}`
          }
        ]
      })
      const text = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('\n')
      const jsonMatch = text.match(/```json\n?([\s\S]*?)```/) ?? text.match(/(\[[\s\S]*\])/)
      let operations: unknown[] = []
      try {
        const parsed = JSON.parse(jsonMatch?.[1] ?? '[]')
        if (Array.isArray(parsed)) operations = parsed
      } catch {
        /* fall through to empty */
      }
      // Server-side belt: refuse system tables and non-identifier names in the
      // PROPOSAL itself so the client never even displays a dangerous op.
      const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/
      operations = operations.filter((o) => {
        const op = o as { op?: string; collection?: string; field?: string; new_name?: string }
        if (!op?.op || !op.collection) return false
        if (!IDENT.test(op.collection) || /^(nivaro|directus)_/i.test(op.collection)) return false
        for (const f of [op.field, op.new_name]) if (f && !IDENT.test(f)) return false
        return true
      })
      await logActivity({
        action: 'ai-schema',
        user: req.user?.id,
        comment: b.prompt.slice(0, 200),
        req
      })
      return {
        data: {
          operations,
          text: text
            .replace(/```json[\s\S]*?```/, '')
            .trim()
            .slice(0, 800)
        }
      }
    } catch (err) {
      req.log.warn({ err }, 'ai schema failed')
      return reply.code(502).send({ error: 'AI request failed' })
    }
  })

  app.post('/sql', { preHandler: requireAdmin }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const b = req.body as { prompt?: string; current_sql?: string; error?: string; mode?: string }
    const mode = ['generate', 'explain', 'fix'].includes(String(b.mode))
      ? String(b.mode)
      : 'generate'
    if (mode === 'generate' && !b.prompt?.trim()) {
      return reply.code(400).send({ error: 'prompt is required' })
    }
    if (mode !== 'generate' && !b.current_sql?.trim()) {
      return reply.code(400).send({ error: 'current_sql is required for explain/fix' })
    }

    // Schema context: every business collection's name, plus full column
    // lists for the ones the prompt/current SQL actually mentions (capped).
    const collections = (await db('nivaro_collections')
      .whereNot('collection', 'like', 'nivaro_%')
      .select('collection')) as Array<{ collection: string }>
    const names = collections.map((c) => c.collection)
    const referenced = new Set<string>()
    const haystack = `${b.prompt ?? ''} ${b.current_sql ?? ''}`.toLowerCase()
    for (const n of names) {
      if (
        haystack.includes(n.toLowerCase()) ||
        haystack.includes(n.toLowerCase().replace(/_/g, ' '))
      ) {
        referenced.add(n)
      }
    }
    // Words in the prompt that fuzzy-match a table name pull it in too.
    for (const word of haystack.split(/[^a-z_]+/)) {
      if (word.length < 4) continue
      for (const n of names) {
        if (n.toLowerCase().includes(word)) referenced.add(n)
      }
    }
    const detail = [...referenced].slice(0, 12)
    const columnBlocks: string[] = []
    for (const t of detail) {
      try {
        const cols = (await infoColumns(db)
          .where({ table_name: t })
          .orderBy('ordinal_position')
          .select(infoSelect(db, 'column_name', 'data_type'))) as Array<{
          column_name: string
          data_type: string
        }>
        columnBlocks.push(`${t}(${cols.map((c) => `${c.column_name} ${c.data_type}`).join(', ')})`)
      } catch {
        /* skip */
      }
    }
    const schemaCtx = `Tables available: ${names.join(', ')}\n\nDetailed schemas:\n${columnBlocks.join('\n')}`

    const instructions =
      mode === 'explain'
        ? `Explain what this SQL query does, in plain language a business analyst understands. Note any correctness risks.\n\nSQL:\n${b.current_sql}`
        : mode === 'fix'
          ? `This SQL query failed. Fix it. Return the corrected SQL in a fenced sql code block followed by ONE sentence about what was wrong.\n\nSQL:\n${b.current_sql}\n\nError:\n${b.error ?? '(not provided)'}`
          : `Write a Microsoft SQL Server (T-SQL) query for this request. Params use :name placeholders (e.g. :year). Return the SQL in a fenced sql code block followed by ONE sentence describing it.\n\nRequest: ${b.prompt}${b.current_sql ? `\n\nCurrent query (revise it): ${b.current_sql}` : ''}`

    const { model } = await getAiModelSettings()
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: 1500,
        system: `You are a T-SQL expert working against this Microsoft SQL Server schema. Only reference tables and columns that exist in it.\n\n${schemaCtx}`,
        messages: [{ role: 'user', content: instructions }]
      })
      const text = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('\n')
      const sqlMatch = text.match(/```sql\n?([\s\S]*?)```/)
      await logActivity({ action: 'ai-sql', user: req.user?.id, comment: mode, req })
      return {
        data: {
          mode,
          sql: sqlMatch ? sqlMatch[1].trim() : null,
          text: text.replace(/```sql[\s\S]*?```/, '').trim()
        }
      }
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: `AI call failed: ${m.slice(0, 300)}` })
    }
  })

  // AI formula assistant (#130): prose -> a {{token}} formula for the shared
  // expression engine (or item.<col> for server write-computed fields).
  app.post('/formula', { preHandler: requireAdmin }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const b = req.body as {
      prompt?: string
      collection?: string
      dialect?: string
      current_formula?: string
      fields?: Array<{ field: string; label?: string }>
    }
    if (!b.prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' })
    const dialect = b.dialect === 'server' ? 'server' : 'client'

    // Field context: caller-supplied list wins (the editor knows its exact
    // token set); else the collection's registered fields.
    let fieldLines: string[] = []
    if (Array.isArray(b.fields) && b.fields.length) {
      fieldLines = b.fields.slice(0, 120).map((f) => `${f.field}${f.label ? ` — ${f.label}` : ''}`)
    } else if (b.collection && /^[A-Za-z_][A-Za-z0-9_]*$/.test(b.collection)) {
      try {
        const rows = (await db('nivaro_fields')
          .where({ collection: b.collection })
          .select('field', 'label', 'type')) as Array<{
          field: string
          label: string | null
          type: string
        }>
        fieldLines = rows
          .slice(0, 120)
          .map((r) => `${r.field} (${r.type})${r.label ? ` — ${r.label}` : ''}`)
      } catch {
        /* no field context */
      }
    }
    const tokenForm = dialect === 'server' ? 'item.<field>' : '{{<field>}}'
    const fnList =
      dialect === 'server'
        ? 'concat, join, upper, lower, trim, len, substr, replace, coalesce, networkdays(a,b), fiscal_year(d), fiscal_quarter(d), abs, round, floor, ceil'
        : 'networkdays(a,b), fiscal_year(d), fiscal_quarter(d), abs, round(n, places), floor, ceil'
    const system = `You write formulas for a CMS expression engine. Field references use the form ${tokenForm}. Supported: + - * / ( ) comparisons && ||, and functions: ${fnList}. ALL_CAPS names (e.g. TAX_RATE) reference instance-wide formula constants. Return ONLY the formula on the first line, then ONE plain-language sentence describing it. Never invent field names — use only the fields listed.`
    const fieldsCtx = fieldLines.length
      ? `Available fields:\n${fieldLines.join('\n')}`
      : 'No field list provided.'

    const { model } = await getAiModelSettings()
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: 400,
        system,
        messages: [
          {
            role: 'user',
            content: `${fieldsCtx}\n\nRequest: ${b.prompt}${b.current_formula ? `\n\nCurrent formula (revise it): ${b.current_formula}` : ''}`
          }
        ]
      })
      const text = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('\n')
        .trim()
      const lines = text.split('\n').filter((l) => l.trim())
      const formula = (lines[0] ?? '').replace(/^`+|`+$/g, '').trim()
      await logActivity({
        action: 'ai-formula',
        user: req.user?.id,
        comment: b.collection ?? undefined,
        req
      })
      return { data: { formula: formula || null, text: lines.slice(1).join(' ').trim() } }
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: `AI call failed: ${m.slice(0, 300)}` })
    }
  })

  /**
   * Streamed one-shot answers (#688): `produce` runs the model with a delta
   * sink and returns the finished body. `stream: true` in the request picks
   * the transport — the caller's socket (202 + events), SSE when the request
   * accepts text/event-stream — and a caller with neither gets the plain
   * reply, unchanged.
   */
  async function deliverOneShot(
    req: FastifyRequest,
    reply: FastifyReply,
    urlHint: string,
    produce: (
      sink: { onDelta: (text: string) => void; signal: AbortSignal } | null
    ) => Promise<Record<string, unknown>>
  ) {
    const userId = String(req.user!.id)
    let mode = pickStreamMode(req)
    if (mode === 'socket' && !(await userHasSocket(app.io, userId))) mode = null
    if (!mode) {
      const body = await produce(null)
      return reply.send({ data: body })
    }
    const run = async (d: StreamDelivery) => {
      const stopper = registerStream(app, d.id, userId)
      const controller = new AbortController()
      const poll = setInterval(() => {
        if (stopper.stopped()) controller.abort()
      }, 250)
      poll.unref()
      try {
        const body = await produce({
          onDelta: (text) => d.emit('ai:delta', { text, round: 0 }),
          signal: controller.signal
        })
        d.done({ data: body })
      } catch (err) {
        req.log.error({ err }, 'AI stream failed')
        d.error(
          controller.signal.aborted ? 'Stopped' : (err as Error)?.message || 'AI request failed'
        )
      } finally {
        clearInterval(poll)
        stopper.dispose()
      }
    }
    if (mode === 'sse') {
      await run(sseDelivery(req, reply))
      return
    }
    const d = socketDelivery(app.io, userId)
    void runInTrace(urlHint, userId, () => run(d))
    return reply.code(202).send({ data: { stream_id: d.id } })
  }

  app.post('/generate', { preHandler: requireAdmin }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }

    const { collection, item_id, field, context } = req.body as {
      collection?: string
      item_id?: string
      field?: string
      context?: string
    }

    if (!collection || !item_id || !field) {
      return reply.code(400).send({ error: 'collection, item_id, and field are required' })
    }

    const item = await db(collection).where({ id: item_id }).first()
    if (!item) {
      return reply.code(404).send({ error: 'Item not found' })
    }

    const fieldMeta = await db('nivaro_fields').where({ collection, field }).first()

    const prompt = `Generate content for the \`${field}\` field of a \`${collection}\` record.${fieldMeta ? ` Field description: ${fieldMeta.note ?? fieldMeta.field}.` : ''} Existing record data: ${JSON.stringify(item)}. Additional context: ${context ?? 'none'}. Return only the field value, no explanation.`

    const { model, maxTokensGenerate } = await getAiModelSettings()

    return deliverOneShot(req, reply, '/api/ai/generate?stream=1', async (sink) => {
      const params = {
        model,
        max_tokens: maxTokensGenerate,
        messages: [{ role: 'user' as const, content: prompt }]
      }
      // #2471 — a streamed reply stays on the main model (a move up would
      // re-stream it); the plain call may start cheap.
      const message = sink
        ? await consumeText(
            await streamMessage(client, params, { signal: sink.signal }),
            sink.onDelta
          )
        : (
            await routedCreate({
              main: { client, model },
              cheap: await cheapClientFor('generate', model),
              params
            })
          ).message
      const value = message.content[0]?.type === 'text' ? message.content[0].text.trim() : ''
      await logActivity({
        action: 'ai-generate',
        user: req.user?.id,
        collection,
        item: String(item_id),
        comment: field,
        req
      })
      return { value }
    })
  })

  // POST /ai/summarize — summarize a record in 2-3 sentences
  app.post('/summarize', { preHandler: requireAdmin }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }

    const { collection, item_id } = req.body as {
      collection?: string
      item_id?: string
    }

    if (!collection || !item_id) {
      return reply.code(400).send({ error: 'collection and item_id are required' })
    }

    const item = await db(collection).where({ id: item_id }).first()
    if (!item) {
      return reply.code(404).send({ error: 'Item not found' })
    }

    // Prompt templates (#408): a per-collection override replaces the default
    // wording; {{data}} interpolates the record JSON.
    let promptTemplate: string | null = null
    try {
      const aiRow = await db('nivaro_ai_collection_settings')
        .where({ collection })
        .first('prompt_overrides')
      const ov = aiRow?.prompt_overrides
        ? (JSON.parse(aiRow.prompt_overrides) as { summarize?: string })
        : null
      promptTemplate = ov?.summarize?.trim() || null
    } catch {
      promptTemplate = null
    }
    const prompt = promptTemplate
      ? promptTemplate.replace(/\{\{\s*data\s*\}\}/g, JSON.stringify(item))
      : `Summarize this ${collection} record in 2-3 sentences for a business user. Data: ${JSON.stringify(item)}. Be concise and factual.`

    const { model, maxTokensSummarize } = await getAiModelSettings()

    return deliverOneShot(req, reply, '/api/ai/summarize?stream=1', async (sink) => {
      const params = {
        model,
        max_tokens: maxTokensSummarize,
        messages: [{ role: 'user' as const, content: prompt }]
      }
      const message = sink
        ? await consumeText(
            await streamMessage(client, params, { signal: sink.signal }),
            sink.onDelta
          )
        : (
            await routedCreate({
              main: { client, model },
              cheap: await cheapClientFor('summarize', model),
              params
            })
          ).message
      const summary = message.content[0]?.type === 'text' ? message.content[0].text.trim() : ''
      await logActivity({
        action: 'ai-summarize',
        user: req.user?.id,
        collection,
        item: String(item_id),
        req
      })
      return { summary }
    })
  })

  // POST /ai/review — pre-submission record review: findings list over the
  // record + its O2M children, guided by the collection's AI rules when set.
  // Revision summarizer (#160): AI prose over a record's change history in a
  // window — deltas only (small), read-permission gated.
  app.post('/summarize-changes', { preHandler: authenticate }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const b = req.body as { collection?: string; item?: string | number; days?: number }
    const collection = String(b.collection ?? '')
    const item = String(b.item ?? '')
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) || /^nivaro_/i.test(collection) || !item) {
      return reply.code(400).send({ error: 'collection and item are required' })
    }
    const visible = await readableRecord(req, collection, item)
    if (!visible) return reply.code(404).send({ error: 'Not found' })
    const days = Math.max(1, Math.min(365, Number(b.days) || 30))
    const revs = (await db('nivaro_revisions')
      .join('nivaro_activity', 'nivaro_revisions.activity', 'nivaro_activity.id')
      .where('nivaro_revisions.collection', collection)
      .where('nivaro_revisions.item', item)
      .where(
        'nivaro_activity.timestamp',
        '>=',
        db.raw(dateAdd(db, 'day', '?', nowUtc(db)), [-days])
      )
      .orderBy('nivaro_activity.timestamp', 'asc')
      .limit(120)
      .select(
        'nivaro_revisions.delta',
        'nivaro_activity.timestamp',
        'nivaro_activity.action',
        'nivaro_activity.user'
      )) as Array<{ delta: string | null; timestamp: Date; action: string; user: string | null }>
    if (revs.length === 0) {
      return { data: { summary: `No recorded changes in the last ${days} days.`, changes: 0 } }
    }
    // Attribute changes by name (batched)
    const userIds = [...new Set(revs.map((r) => r.user).filter(Boolean))] as string[]
    const users = userIds.length
      ? ((await db('nivaro_users')
          .whereIn('id', userIds)
          .select('id', 'first_name', 'last_name')) as Array<{
          id: string
          first_name: string | null
          last_name: string | null
        }>)
      : []
    const nameOf = new Map(
      users.map((u) => [u.id, `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim()])
    )
    const lines = revs
      .map((r) => {
        let delta: Record<string, unknown> = {}
        try {
          delta = r.delta ? JSON.parse(r.delta) : {}
        } catch {
          delta = {}
        }
        const who = (r.user && nameOf.get(r.user)) || 'system'
        const when = new Date(r.timestamp).toISOString().slice(0, 10)
        const fields = Object.entries(delta)
          .filter(([k]) => !visible.fields || visible.fields.has(k))
          .slice(0, 12)
          .map(([k, v]) => `${k} → ${String(v).slice(0, 60)}`)
          .join('; ')
        return `${when} ${who} (${r.action}): ${fields || '(no field delta)'}`
      })
      .join('\n')
      .slice(0, 12000)
    const { model } = await getAiModelSettings()
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: 400,
        system:
          'You summarize a database record\u2019s change history for a business reader. 2-5 sentences of plain prose: what changed, the overall direction, and who drove it. Note reversals or churn. Never invent changes not in the log.',
        messages: [
          {
            role: 'user',
            content: `Changes to ${collection}/${item} over the last ${days} days:\n${lines}`
          }
        ]
      })
      const text = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('\n')
        .trim()
      await logActivity({
        action: 'ai-summarize-changes',
        user: req.user?.id,
        collection,
        item,
        req
      })
      return { data: { summary: text, changes: revs.length } }
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: `AI call failed: ${m.slice(0, 300)}` })
    }
  })

  app.post('/review', { preHandler: authenticate }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const { collection, item } = req.body as { collection?: string; item?: string | number }
    if (!collection || item == null) {
      return reply.code(400).send({ error: 'collection and item are required' })
    }
    if (/^nivaro_/i.test(collection) || !/^[A-Za-z0-9_]+$/.test(collection)) {
      return reply.code(400).send({ error: 'Invalid collection' })
    }
    // Read as the caller: a record they cannot open is not found, and the
    // model sees only the fields (and child rows) they may read.
    const visible = await readableRecord(req, collection, item)
    if (!visible) return reply.code(404).send({ error: 'Item not found' })
    const record = visible.row
    const { readItems } = await import('../services/items.js')

    // Pull up to 3 O2M child sets so line items ride into the review.
    const children: Record<string, unknown[]> = {}
    try {
      const rels = (await db('nivaro_relations')
        .where({ one_collection: collection })
        .whereNotNull('many_collection')
        .limit(3)) as Array<{
        many_collection: string
        many_field: string
        one_field: string | null
      }>
      for (const rel of rels) {
        if (!rel.many_collection || !rel.many_field) continue
        if (!/^[A-Za-z0-9_]+$/.test(rel.many_collection) || !/^[A-Za-z0-9_]+$/.test(rel.many_field))
          continue
        const rows = await readItems(
          req.user!,
          rel.many_collection,
          { filter: { [rel.many_field]: { _eq: record.id } }, limit: 50, count: false },
          undefined,
          req.workspaceId ?? undefined
        )
          .then((r) => r.data as unknown[])
          .catch(() => [] as unknown[])
        if (rows.length) children[rel.many_collection] = rows
      }
    } catch {
      // Children are best-effort context — never fail the review over them.
    }

    // Per-collection review guidance (plain-text AI rules, if configured).
    let guidance = ''
    try {
      const settings = await getAiCollectionSettings(collection)
      const textRules = (settings?.validation_rules ?? []).filter(
        (r): r is string => typeof r === 'string'
      )
      if (textRules.length) guidance = `\nCollection-specific rules:\n- ${textRules.join('\n- ')}`
    } catch {}

    const prompt = `You are reviewing a "${collection}" record before submission. Identify concrete problems a reviewer would flag: missing or blank required-looking fields, quantities/prices that are zero or negative, dates in the past where a future date is expected, inconsistent or placeholder text, and incomplete line items.${guidance}

Record:
${JSON.stringify(record).slice(0, 8000)}

${Object.entries(children)
  .map(
    ([name, rows]) => `Related ${name} (${rows.length}):\n${JSON.stringify(rows).slice(0, 6000)}`
  )
  .join('\n\n')}

Respond with ONLY a JSON array (no prose): [{"severity":"error"|"warning"|"suggestion","field":"<field name or area>","message":"<specific, actionable finding>"}]. Return [] if the record looks ready.`

    const { model } = await getAiModelSettings()
    // #2471 — may start cheap; a reply that is not the JSON array moves up.
    const { message, routing } = await routedCreate({
      main: { client, model },
      cheap: await cheapClientFor('review', model),
      params: { max_tokens: 1500, messages: [{ role: 'user', content: prompt }] },
      expectJson: 'array'
    })
    const text = message.content[0]?.type === 'text' ? message.content[0].text : ''
    let findings: Array<{ severity: string; field: string; message: string }> = []
    try {
      const match = text.match(/\[[\s\S]*\]/)
      if (match) {
        const parsed = JSON.parse(match[0]) as unknown
        if (Array.isArray(parsed)) {
          findings = parsed
            .filter(
              (f): f is { severity: string; field: string; message: string } =>
                !!f &&
                typeof f === 'object' &&
                typeof (f as { message?: unknown }).message === 'string'
            )
            .map((f) => ({
              severity: ['error', 'warning', 'suggestion'].includes(f.severity)
                ? f.severity
                : 'suggestion',
              field: String(f.field ?? ''),
              message: f.message
            }))
        }
      }
    } catch {}

    await logActivity({
      action: 'ai-review',
      user: req.user?.id,
      collection,
      item: String(item),
      req
    })
    return reply.send({ data: { findings, ...(routing ? { routing } : {}) } })
  })

  // AI text cleanup (#217): grammar/clarity fix on user prose — returns the
  // corrected text ONLY, meaning preserved.
  app.post('/cleanup', { preHandler: authenticate }, async (req, reply) => {
    if (!(await aiFeatureEnabled('cleanup'))) {
      return reply.code(403).send({ error: 'AI text cleanup is disabled on this instance' })
    }
    const client = await getAiClient()
    if (!client) return reply.code(503).send({ error: 'AI is not configured' })
    const text = String((req.body as { text?: string })?.text ?? '').slice(0, 4000)
    if (!text.trim()) return reply.code(400).send({ error: 'text is required' })
    const { model } = await getAiModelSettings()
    try {
      const msg = await client.messages.create({
        model,
        max_tokens: Math.min(2000, text.length + 200),
        system:
          'Fix grammar, spelling and clarity in the user\u2019s text. PRESERVE meaning, tone, names, numbers and formatting. Return ONLY the corrected text — no preamble, no notes.',
        messages: [{ role: 'user', content: text }]
      })
      const out = msg.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('')
        .trim()
      return { data: { text: out || text } }
    } catch (err) {
      return reply
        .code(502)
        .send({ error: err instanceof Error ? err.message.slice(0, 200) : 'AI call failed' })
    }
  })

  // POST /ai/brief — render a short plain-text briefing from caller-supplied
  // context (dashboard daily summaries, report explain, Traffic Map spikes).
  // The caller gathers the data; the SYSTEM PROMPT is a server-side template
  // (services/ai-brief.ts) — a caller can no longer set it. Per person: two
  // briefs at once and ten a minute; a provider failure answers 502.
  /**
   * How a briefing may count (army 6 M43: "Five workflows across your
   * organization are severely overdue" — five was the query's row cap, and
   * days over a state's average were called "over SLA").
   */
  const BRIEF_COUNT_RULES =
    'Counting rules: quote a count only when the data states it as a count. The number of sample ' +
    'rows shown is a row cap, never a total: say "among the ones shown" or name the stated count. ' +
    "Time in a step compared with the step's average is NOT an SLA: call it slower than usual, " +
    'never "overdue", "breached" or "over SLA" — use those words only for counts the data labels ' +
    "as SLA. Unsubmitted drafts are nobody's approval work."

  app.post('/brief', { preHandler: authenticate }, async (req, reply) => {
    if (!(await aiFeatureEnabled('brief'))) {
      return reply.code(403).send({ error: 'AI briefings are disabled on this instance' })
    }
    const body = (req.body ?? {}) as {
      context?: unknown
      instructions?: unknown
      template?: unknown
    }
    const context = typeof body.context === 'string' ? body.context : ''
    if (!context.trim()) return reply.code(400).send({ error: 'context is required' })
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const { BRIEF_PER_MINUTE, briefSystemPrompt, briefUserContent, pickBriefTemplate } =
      await import('../services/ai-brief.js')
    const { allowUserFeatureCall, takeUserSlot } = await import('../services/ai-user-limits.js')
    const userId = String(req.user!.id)
    if (!allowUserFeatureCall('brief', userId, BRIEF_PER_MINUTE)) {
      return reply
        .code(429)
        .header('Retry-After', '60')
        .send({ error: 'Too many briefings — try again in a minute.', code: 'AI_RATE_LIMITED' })
    }
    const release = takeUserSlot('brief', userId, 2)
    if (!release) {
      return reply.code(429).send({
        error: 'A briefing is already being written for you — wait for it to finish.',
        code: 'AI_BUSY'
      })
    }
    const { template, ignored } = pickBriefTemplate(body)
    try {
      const { summarizeModel } = await getAiModelSettings()
      const message = await client.messages.create({
        model: summarizeModel,
        max_tokens: 512,
        system: `${briefSystemPrompt(template)}\n\n${BRIEF_COUNT_RULES}`,
        messages: [{ role: 'user', content: briefUserContent(context) }]
      })
      const briefText = message.content
        .filter((c) => c.type === 'text')
        .map((c) => ('text' in c ? c.text : ''))
        .join('')
        .trim()
      await logActivity({ action: 'ai-brief', user: req.user?.id, comment: template, req })
      return reply.send({
        data: { brief: briefText, template, ...(ignored ? { instructions_ignored: true } : {}) }
      })
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode
      // our own 429s (per-person limits, budgets) keep their status
      if (status === 429) {
        return reply.code(429).send({
          error: err instanceof Error ? err.message.slice(0, 300) : 'Too many AI requests',
          code: (err as { code?: string }).code ?? 'AI_RATE_LIMITED'
        })
      }
      req.log.warn({ err }, 'AI brief failed')
      return reply
        .code(502)
        .send({ error: err instanceof Error ? err.message.slice(0, 200) : 'AI call failed' })
    } finally {
      release()
    }
  })

  // POST /ai/validate — pre-save content validation against the collection's AI rules.
  // Soft companion to the before-hook: lets the UI warn before submitting. Returns
  // an empty violations list when validation is disabled or no API key is set.
  app.post('/validate', { preHandler: authenticate }, async (req, reply) => {
    const { collection, data } = req.body as {
      collection?: string
      data?: Record<string, unknown>
    }
    if (!collection || !data || typeof data !== 'object') {
      return reply.code(400).send({ error: 'collection and data are required' })
    }
    if (collection.startsWith('nivaro_')) {
      return reply.code(403).send({ error: 'System collections cannot be validated' })
    }
    if (!(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const settings = await getAiCollectionSettings(collection)
    if (!settings.validation_enabled || settings.validation_rules.length === 0) {
      return reply.send({ violations: [], mode: settings.validation_mode, enabled: false })
    }

    try {
      const violations = await runAiValidation(collection, data, settings.validation_rules)
      return reply.send({ violations, mode: settings.validation_mode, enabled: true })
    } catch (err) {
      // Provider failure — never surface as a blocking error pre-save
      req.log.warn({ err, collection }, 'AI validation request failed')
      return reply.send({ violations: [], mode: settings.validation_mode, enabled: true })
    }
  })

  // POST /ai/check-duplicates — embedding-based duplicate lookup for a draft record
  app.post('/check-duplicates', { preHandler: authenticate }, async (req, reply) => {
    const { collection, data, exclude_id } = req.body as {
      collection?: string
      data?: Record<string, unknown>
      exclude_id?: string | number | null
    }
    if (!collection || !data || typeof data !== 'object') {
      return reply.code(400).send({ error: 'collection and data are required' })
    }
    if (collection.startsWith('nivaro_')) {
      return reply.code(403).send({ error: 'System collections cannot be checked' })
    }
    if (!(await can(req.user!, 'read', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const settings = await getAiCollectionSettings(collection)
    if (!settings.duplicate_detection_enabled) {
      return reply.send({ duplicates: [], enabled: false })
    }

    try {
      const duplicates = await findDuplicates(
        collection,
        data,
        settings.duplicate_threshold,
        exclude_id != null ? String(exclude_id) : null
      )
      return reply.send({ duplicates, enabled: true })
    } catch (err) {
      req.log.warn({ err, collection }, 'AI duplicate check failed')
      return reply.send({ duplicates: [], enabled: true })
    }
  })

  // ─── POST /chat — ask-your-data tool-use loop ─────────────────────────────
  // GET /ai/starters?page=&collection=&id= — starter questions fitted to the
  // screen (#1887). Templates + the collection's data-guide examples; names
  // only, never a value, and a record is named only when the asker can open it.
  app.get<{ Querystring: { page?: string; collection?: string; id?: string } }>(
    '/starters',
    { preHandler: authenticate },
    async (req) => {
      const { startersFor } = await import('../services/ai-panel.js')
      const q = req.query
      return {
        data: await startersFor(req.user!, {
          page: q.page,
          collection: q.collection,
          id: q.id
        })
      }
    }
  )

  // POST /ai/live-answer — re-run ONE aggregate behind a number/chart answer as
  // the asker (#1996). Only the aggregate tool: a re-run never executes saved
  // SQL, proposals or plans. Groups of a link column come back named, as the
  // asker may read them.
  const liveLast = new Map<string, number>()
  app.post('/live-answer', { preHandler: authenticate }, async (req, reply) => {
    const userId = String(req.user!.id)
    const now = Date.now()
    if (now - (liveLast.get(userId) ?? 0) < 1500) {
      return reply.code(429).send({ error: 'Too many refreshes — try again in a moment' })
    }
    liveLast.set(userId, now)
    if (liveLast.size > 5000) liveLast.clear()
    const body = (req.body ?? {}) as { input?: Record<string, unknown> }
    const i = body.input ?? {}
    const input = {
      collection: i.collection,
      op: i.op,
      field: i.field,
      group_by: i.group_by,
      filter: i.filter
    }
    try {
      const { executeChatTool } = await import('../services/ai-chat.js')
      const { linkLabels } = await import('../services/ai-panel.js')
      const out = await executeChatTool(req.user!, 'aggregate', input)
      let result = out.result as unknown
      let note: string | null = null
      if (
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        'access_note' in result
      ) {
        const r = result as { access_note?: string; rows?: unknown }
        note = r.access_note ?? null
        result =
          'rows' in r
            ? r.rows
            : (() => {
                const { access_note: _a, ...rest } = r
                return rest
              })()
      }
      const groupBy = typeof input.group_by === 'string' ? input.group_by : null
      if (groupBy) {
        const rows = (Array.isArray(result) ? result : []) as Array<Record<string, unknown>>
        const labels = await linkLabels(
          req.user!,
          String(input.collection),
          groupBy,
          rows.map((r) => r[groupBy])
        )
        return {
          data: {
            groups: rows.map((r) => ({
              key: r[groupBy] == null ? null : String(r[groupBy]),
              label:
                r[groupBy] == null
                  ? '(none)'
                  : (labels.get(String(r[groupBy])) ?? String(r[groupBy])),
              value: Number(r.value)
            })),
            note,
            at: new Date().toISOString()
          }
        }
      }
      const row = (Array.isArray(result) ? result[0] : result) as { value?: unknown } | undefined
      return {
        data: {
          value: row?.value == null ? null : Number(row.value),
          note,
          at: new Date().toISOString()
        }
      }
    } catch (err) {
      return reply
        .code(400)
        .send({ error: err instanceof Error ? err.message : 'Could not refresh' })
    }
  })

  // POST /ai/chart-drill — the rows behind one bar/point/slice (#1943). The
  // client sends the aggregate the chart came from plus the clicked label; the
  // server re-runs the grouping as the asker, matches the label to a real
  // group and reads the rows through the same guarded query path.
  app.post('/chart-drill', { preHandler: authenticate }, async (req, reply) => {
    const body = (req.body ?? {}) as {
      collection?: string
      group_by?: string
      filter?: unknown
      label?: string
    }
    const label = String(body.label ?? '').trim()
    if (!body.collection || !body.group_by || !label) {
      return reply.code(400).send({ error: 'collection, group_by and label are required' })
    }
    try {
      const user = req.user!
      const { executeChatTool, compileChatFilterFor } = await import('../services/ai-chat.js')
      const { linkLabels } = await import('../services/ai-panel.js')
      const unwrapRows = (r: unknown): unknown => {
        if (r && typeof r === 'object' && !Array.isArray(r) && 'rows' in r) {
          return (r as { rows: unknown }).rows
        }
        return r
      }
      const agg = await executeChatTool(user, 'aggregate', {
        collection: body.collection,
        op: 'count',
        group_by: body.group_by,
        filter: body.filter
      })
      const groups = (unwrapRows(agg.result) ?? []) as Array<Record<string, unknown>>
      const labels = await linkLabels(
        user,
        body.collection,
        body.group_by,
        groups.map((g) => g[body.group_by as string])
      )
      const norm = (v: unknown) =>
        String(v ?? '')
          .replace(/[*_`]/g, '')
          .trim()
          .toLowerCase()
      const want = norm(label)
      const hit = groups.find((g) => {
        const raw = g[body.group_by as string]
        return norm(raw) === want || norm(labels.get(String(raw))) === want
      })
      if (!hit) return reply.code(404).send({ error: 'No matching group for that point' })
      const raw = hit[body.group_by]
      const base =
        body.filter && typeof body.filter === 'object' && !Array.isArray(body.filter)
          ? (body.filter as Record<string, unknown>)
          : {}
      const existing = (base[body.group_by] ?? {}) as Record<string, unknown>
      const filter = {
        ...base,
        [body.group_by]: {
          ...(typeof existing === 'object' ? existing : {}),
          ...(raw == null ? { _null: true } : { _eq: raw })
        }
      }
      const rowsOut = await executeChatTool(user, 'query_items', {
        collection: body.collection,
        filter,
        limit: 25
      })
      const qr = unwrapRows(rowsOut.result) as { total?: number; rows?: unknown[] }
      const total = Number(qr?.total ?? 0)
      // Every id (capped) so "Open as list" lands on exactly these records.
      let ids: string[] = []
      if (total > 0 && total <= 500) {
        const { readItems } = await import('../services/items.js')
        const conds = await compileChatFilterFor(body.collection, filter)
        const all = (await readItems(user, body.collection, { fields: ['id'], limit: 500 }, {
          query: { conditions: JSON.stringify(conds) }
        } as never)) as { data?: Array<{ id?: unknown }> }
        ids = (all.data ?? []).map((r) => String(r.id))
      }
      return {
        data: {
          collection: body.collection,
          group: {
            value: raw == null ? null : String(raw),
            label: labels.get(String(raw)) ?? null
          },
          total,
          rows: qr?.rows ?? [],
          list_path: ids.length ? `/collections/${body.collection}?ids=${ids.join(',')}` : null
        }
      }
    } catch (err) {
      return reply
        .code(400)
        .send({ error: err instanceof Error ? err.message : 'Could not open those rows' })
    }
  })

  app.post('/chat', { preHandler: authenticate }, async (req, reply) => {
    // Ask AI is a special permission every role holds until an administrator takes it away.
    if (!req.isAdmin && !(await hasPermission(req.user, AI_ASK, req))) {
      return reply
        .code(403)
        .send({ error: 'You do not have access to Ask AI', code: 'PERMISSION_REQUIRED' })
    }
    const { chatModel, answerCacheMinutes } = await getAiModelSettings()
    const settings = { model: chatModel }
    const client = await getAiClient({ model: chatModel })
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const { messages, conversation_id, save, command, context, try_harder, retry_of, downloads } =
      req.body as {
        /** The asking screen shows CSV / Excel buttons under answers that read records. */
        downloads?: boolean
        /** #1884 — a slash command that shapes the answer (chart, table, explain, steps). */
        command?: string
        /** #2471 — "Try harder": the feature's main model from the start, no cache. */
        try_harder?: boolean
        /** #2471 — the request whose quick answer "Try harder" replaces. */
        retry_of?: string
        messages?: Array<{ role: string; content: string }>
        fresh?: boolean
        /** #1835 — the page asked from: ids and filters only, re-read below as the asker. */
        context?: unknown
        /** #688 — deliver the answer as it is written (socket or SSE). */
        stream?: boolean
        /** #1833 — continue this stored conversation (history comes from it). */
        conversation_id?: string
        /** #1833 — start a stored conversation with this question. */
        save?: boolean
      }
    const tryHarder = try_harder === true
    const fresh = Boolean((req.body as { fresh?: boolean }).fresh) || tryHarder
    if (!Array.isArray(messages) || messages.length === 0) {
      return reply.code(400).send({ error: 'messages array is required' })
    }
    let history = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-20)
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content.slice(0, 4000) }))
    if (history.length === 0 || history[history.length - 1].role !== 'user') {
      return reply.code(400).send({ error: 'last message must be from the user' })
    }

    // #1833 / #1809 — a stored conversation: the history is the server's copy
    // as THIS asker may read it (never what the client sent), and both turns
    // are kept. Without conversation_id / save the route is unchanged.
    const { openConversationTurn } = await import('../services/ai-conversation-turn.js')
    // #1833 opt-out — read once: it also keeps the question out of playbooks.
    const { aiHistoryOff } = await import('../services/ai-memory.js')
    const historyOff = await aiHistoryOff(String(req.user!.id))
    const turnOpen = await openConversationTurn(app, req.user!, {
      conversationId: conversation_id,
      save,
      question: history[history.length - 1].content,
      historyOff
    })
    if (turnOpen && 'error' in turnOpen) {
      return reply.code(turnOpen.status).send({ error: turnOpen.error })
    }
    const turn = turnOpen
    if (turn) {
      // The stored history alternates user/assistant from a user turn, so an
      // EVEN cut keeps the first message a question.
      history = [...turn.history.slice(-18), history[history.length - 1]].map((m) => ({
        role: m.role,
        content: m.content.slice(0, 4000)
      }))
    }

    // #1804 — "remember that …" is kept as a note, not sent to the model.
    const {
      AI_MEMORY_PROFILE_PATH,
      addMemoryNote,
      memoryFullMessage,
      memoryPromptBlock,
      parseRememberCommand,
      readMemory
    } = await import('../services/ai-memory.js')
    const rememberText = parseRememberCommand(history[history.length - 1].content)
    if (rememberText) {
      const kept = await addMemoryNote(String(req.user!.id), rememberText)
      // A full memory refuses (Rob, 2026-10-12): no note is ever dropped to
      // make room — the person picks what to remove on Profile.
      const body: Record<string, unknown> =
        'full' in kept
          ? {
              reply: `I couldn't remember that: ${memoryFullMessage(true)}`,
              trace: [],
              proposals: [],
              memory_full: true,
              request_id: null,
              playbooks_used: 0
            }
          : {
              reply: kept.duplicate
                ? `I already remember that: “${kept.note.text}”.`
                : `Got it — I'll remember: “${kept.note.text}”. You can see and edit what I remember under [Profile → Ask AI memory](${AI_MEMORY_PROFILE_PATH}).`,
              trace: [],
              proposals: [],
              remembered: kept.note,
              request_id: null,
              playbooks_used: 0
            }
      if (turn) Object.assign(body, await turn.record(body))
      return reply.send({ data: body })
    }
    const memoryNotes = await readMemory(String(req.user!.id)).catch(() => [])
    const memoryBlock = memoryPromptBlock(memoryNotes)

    const { buildChatSystemParts } = await import('../services/ai-chat.js')
    // Playbooks: similar past questions + the tool plans that answered them,
    // offered as worked examples. Only the newest user turn is matched.
    const question = history[history.length - 1].content
    const { commandDirective, parseAnswerCommand } = await import('../services/ai-panel.js')
    const answerCommand = parseAnswerCommand(command)
    if (answerCommand) {
      // The directive rides the model's copy only; the stored question stays as typed.
      const last = history[history.length - 1]
      history = [
        ...history.slice(0, -1),
        { ...last, content: last.content + commandDirective(answerCommand) }
      ]
    }
    // #1835 #1886 #1842 #1993 #1837 — what the page handed the question,
    // read again as the asker (unreadable ids are dropped). Last in the
    // prompt: it changes with every page, the long prefix stays cached.
    const { normalizeAskContext, resolveAskContext } = await import('../services/ai-ask-context.js')
    const pageContext = await resolveAskContext(app, req.user!, normalizeAskContext(context))
    // `convo` below aliases `history` and grows per round — judge "standalone" now.
    const standalone = history.length === 1
    const redis = (req.server as FastifyInstance & { redis?: import('ioredis').Redis }).redis
    const answerCache = await import('../services/ai-answer-cache.js')
    // #2455 — a docs-style question that may be answered for everyone is
    // answered from a prompt with nothing of the asker's in it: no readable
    // collections, saved queries, queues, saved views or playbooks (the room
    // bot's prompt). Only such an answer is ever kept under the shared key.
    const docsShare = answerCache.sharedDocsCandidate({
      standalone,
      pageContext: !!pageContext.trace,
      memoryNotes: memoryNotes.length,
      cacheOn: answerCacheMinutes > 0 && !!redis,
      question
    })
    const askerAdmin = await isAdminRole(req.user!.role)
    // Playbooks: plans only, from the asker, the same role, or rated helpful.
    const playbooks = docsShare
      ? []
      : await retrievePlaybooks(question, {
          asker: {
            userId: String(req.user!.id),
            role: req.user!.role ? String(req.user!.role) : null,
            admin: askerAdmin
          }
        })
    // An administrator on their own session gets the unbounded-proposal rules in the prompt
    // and their proposals carry the mark (services/ai-admin-mode.ts); everyone else as before.
    // A `core.ai.bulk_plans` holder on their own session gets the weaker no-limit mark.
    await noteAiBulkPlans(req)
    const askingUser = aiUserFor(req)
    const promptParts = await buildChatSystemParts(askingUser, {
      playbooks: formatPlaybooksForPrompt(playbooks, String(req.user!.id)),
      question,
      // An answer kept for everyone must not describe one screen's buttons.
      ...(docsShare
        ? { catalogues: false }
        : {
            // Rows are downloadable only from a kept conversation (the export
            // re-runs a stored answer's query); the buttons are the page's own.
            downloads: !turn
              ? ('none' as const)
              : downloads === true
                ? ('buttons' as const)
                : ('ask_page' as const)
          })
    })
    // Two system blocks (review 2026-10-27): the stable prefix carries the
    // cache marker, the per-question tail (playbooks, guides for this
    // question, memory, page context) rides after it unmarked. AI_SPLIT_SYSTEM=off
    // sends one string as before.
    const tail = `${promptParts.perQuestion}${memoryBlock}${pageContext.block}`
    const system: string | Anthropic.TextBlockParam[] =
      process.env.AI_SPLIT_SYSTEM === 'off' || !tail.trim()
        ? promptParts.stable + tail
        : [
            { type: 'text', text: promptParts.stable, cache_control: { type: 'ephemeral' } },
            { type: 'text', text: tail }
          ]
    const playbooksUsed = playbooks.length
    // #723 — the same standalone question by the same person inside the
    // window answers from cache (per person: answers are permission-scoped).
    // A question asked with page context never is: the page, its rows and
    // the person's access to them all move under the same words.
    // The key also carries what the answer's access depends on (review
    // 2026-10-27): workspace, role, API-key scope and the configuration epoch
    // (it moves on any role / policy write).
    const cacheKey =
      standalone && !pageContext.trace && answerCacheMinutes > 0 && redis
        ? answerCache.personalAnswerKey(String(req.user!.id), answerCommand ?? null, question, {
            tenant: currentTenantKey(),
            workspace: (req as { workspaceId?: string | null }).workspaceId ?? null,
            access: answerCache.accessSignature(req.user!),
            epoch: await import('../db/config-epoch.js')
              .then((m) => m.configEpochForRead())
              .catch(() => null)
          })
        : null
    // The docs audience is the one search_docs uses (the asker's role), and
    // the time zone rides the key because the prompt's date follows it.
    const docsVersion = docsShare
      ? await import('../services/docs-search.js').then((m) => m.docsIndexVersion())
      : 'none'
    const sharedKey =
      docsShare && cacheKey && docsVersion !== 'none'
        ? answerCache.sharedAnswerKey({
            tenant: currentTenantKey(),
            docsVersion,
            admin: askerAdmin,
            locale: answerCache.askLocale(req.user!.preferences, req.headers['accept-language']),
            timeZone: await userTimeZone(req.user! as { preferences?: unknown }),
            command: answerCommand ?? null,
            question
          })
        : null
    const userId = String(req.user!.id)
    const user = askingUser

    // #2471 — start cheap when an admin switched it on for Ask AI; "Try
    // harder" asks the main model straight away (and names the quick answer).
    const cheap = await cheapClientFor('chat', settings.model)
    const routing = cheap
      ? {
          cheapModel: cheap.model,
          cheapClient: tryHarder ? null : cheap.client,
          retryOf: typeof retry_of === 'string' ? retry_of.slice(0, 64) : null
        }
      : undefined
    // #2737 — read-tool results kept for this conversation, per asker.
    const { conversationKeyFor, toolReuseFor } = await import('../services/ai-tool-reuse.js')
    const reuse = toolReuseFor(
      userId,
      conversationKeyFor({
        conversationId: turn?.conversation.id ?? null,
        firstQuestion: history[0]?.content ?? question
      }),
      redis ?? null
    )

    // How the answer travels (#688): a plain reply, the caller's socket, or
    // SSE. A `stream: true` caller without a connected socket gets the plain
    // reply — nothing is lost, it just arrives whole.
    let mode = pickStreamMode(req)
    if (mode === 'socket' && !(await userHasSocket(app.io, userId))) mode = null

    let cachedBody: Record<string, unknown> | null = null
    if (cacheKey && !fresh) {
      try {
        const hit = await redis!.get(cacheKey)
        if (hit) {
          const cached = JSON.parse(hit) as Record<string, unknown>
          await logActivity({
            action: 'ai-chat',
            user: user.id,
            comment: 'answered from cache',
            req
          })
          cachedBody = { ...cached, cached: true, playbooks_used: 0 }
        }
        if (!cachedBody && sharedKey) {
          const shared = await redis!.get(sharedKey)
          if (shared) {
            await logActivity({
              action: 'ai-chat',
              user: user.id,
              comment: 'answered from the shared docs cache',
              req
            })
            cachedBody = {
              ...(JSON.parse(shared) as Record<string, unknown>),
              cached: true,
              shared_cache: true,
              playbooks_used: 0
            }
          }
        }
      } catch {
        // a cache miss is the normal path
      }
    }
    if (cachedBody && !mode && !turn) return reply.send({ data: cachedBody })

    /** The whole answer: the loop, the playbook, the cache write, the body. */
    const answer = async (delivery: StreamDelivery | null): Promise<Record<string, unknown>> => {
      const requestId = currentTraceMeta()?.id ?? null
      if (cachedBody) {
        // a cached answer streams as one delta so the client's path is the same
        delivery?.emit('ai:delta', { text: String(cachedBody.reply ?? ''), round: 0 })
        return cachedBody
      }
      const stopper = delivery ? registerStream(app, delivery.id, userId) : null
      // #2739 — the other people in a shared thread follow the answer live,
      // each only as far as their own access confirms it.
      const live = turn ? await openTurnMirror(turn, user, !!pageContext.trace) : null
      try {
        const result = await runChatLoop({
          client,
          model: settings.model,
          system,
          user,
          convo: history,
          onDelta:
            delivery || live
              ? (text, round) => {
                  delivery?.emit('ai:delta', { text, round })
                  live?.delta(text, round)
                }
              : undefined,
          onTrace: live ? (entry) => live.trace(entry) : undefined,
          onStatus: delivery
            ? (st) =>
                delivery.emit('ai:status', {
                  text: st.text,
                  round: st.round,
                  tool: st.tool,
                  ...(st.step != null ? { step: st.step } : {}),
                  ...(st.done ? { done: true, result: st.result ?? '' } : {}),
                  ...(st.failed ? { failed: true } : {})
                })
            : undefined,
          shouldStop: stopper ? () => stopper.stopped() : undefined,
          warn: (err, msg) => req.log.warn({ err }, msg),
          // #1845 — the model may offer "Remember this?"; nothing is saved
          // until the asker clicks it (POST /ai/memory).
          memorySuggestions: { existing: memoryNotes },
          routing,
          reuse
        })
        live?.end(result.stopped ? 'stopped' : 'answered')
        const { proposals, plans, choices } = result
        // The context rides the trace: it names what the answer read, and a
        // tool outside REPLAYABLE_TOOLS keeps the answer its author's (#1809).
        const trace = pageContext.trace ? [pageContext.trace, ...result.trace] : result.trace
        const panel = await import('../services/ai-panel.js')
        const offers =
          result.memorySuggestions.length && !result.stopped
            ? { memory_suggestions: result.memorySuggestions }
            : {}
        await logActivity({
          action: 'ai-chat',
          user: user.id,
          comment: result.stopped
            ? `stopped after ${result.trace.length} tool call(s)`
            : result.truncated
              ? `tool-call limit after ${result.trace.length} tool call(s)`
              : `${result.trace.length} tool call(s)`,
          req
        })
        if (result.truncated) {
          return {
            reply:
              panel.extractFollowUps(result.text).text ||
              `I used all ${MAX_ROUNDS} tool calls without reaching an answer — try a narrower question, or name the collection and fields you mean.`,
            trace,
            proposals,
            plans,
            truncated: true,
            stopped: result.stopped || undefined,
            request_id: requestId,
            playbooks_used: playbooksUsed,
            ...offers
          }
        }
        // #1834 — the follow-up questions ride the answer; split them off.
        const split = panel.extractFollowUps(result.text)
        const text = split.text ? split.text + (takeFallbackNote(requestId) ?? '') : split.text // #1821
        const followups =
          choices.length > 0 || result.stopped
            ? []
            : split.followups.length
              ? split.followups
              : panel.fallbackFollowUps(trace)
        // A standalone question (no earlier turns) answered with tool calls
        // becomes a playbook. Follow-ups ("and for 2025?") are skipped —
        // they mean nothing without the conversation. A stopped answer is
        // not one either: it was never finished.
        // Someone who turned Ask AI history off keeps their question text out
        // of the shared playbook store too; a page-context answer is no playbook.
        if (
          standalone &&
          result.trace.length > 0 &&
          !result.stopped &&
          !historyOff &&
          !pageContext.trace
        ) {
          void recordPlaybook({
            userId: user.id,
            requestId,
            question,
            trace: result.trace,
            answer: text,
            rounds: result.rounds
          }).catch((err) => req.log.warn({ err }, 'AI playbook record failed'))
        }
        const payload: Record<string, unknown> = {
          reply: text,
          trace,
          proposals,
          plans,
          request_id: requestId,
          playbooks_used: playbooksUsed
        }
        if (choices.length > 0) payload.choices = choices
        if (followups.length > 0) payload.followups = followups
        if (result.stopped) payload.stopped = true
        if (result.routing) payload.routing = result.routing
        // An answer that proposes an ACTION is never cached — a proposal
        // is single-use and expires; only plain answers repeat. Memory
        // offers are added after the cache copy: a repeat never re-offers.
        if (
          cacheKey &&
          proposals.length === 0 &&
          plans.length === 0 &&
          choices.length === 0 &&
          text &&
          !result.stopped
        ) {
          void redis!
            .set(
              cacheKey,
              JSON.stringify({ ...payload, cached_at: new Date().toISOString() }),
              'EX',
              answerCacheMinutes * 60
            )
            .catch(() => {})
          // #2455 — docs only: everyone with the same audience may reuse it
          // (no request id: thumbs on a shared copy belong to its asker).
          if (sharedKey && answerCache.isDocsOnlyTrace(result.trace)) {
            void redis!
              .set(
                sharedKey,
                JSON.stringify({
                  ...payload,
                  request_id: null,
                  cached_at: new Date().toISOString()
                }),
                'EX',
                answerCacheMinutes * 60
              )
              .catch(() => {})
          }
        }
        return Object.assign(payload, offers)
      } catch (err) {
        live?.end('failed')
        throw err
      } finally {
        stopper?.dispose()
      }
    }

    /** The answer, kept in the stored conversation when there is one (#1833). */
    const answerTurn = async (delivery: StreamDelivery | null) => {
      try {
        const payload = await answer(delivery)
        if (turn) Object.assign(payload, await turn.record(payload))
        return payload
      } catch (err) {
        if (turn) await turn.fail()
        throw err
      }
    }

    if (!mode) {
      try {
        return reply.send({ data: await answerTurn(null) })
      } catch (err) {
        req.log.error({ err }, 'AI chat failed')
        return reply.code(502).send({ error: 'AI request failed' })
      }
    }

    const run = async (d: StreamDelivery) => {
      try {
        d.done({ data: await answerTurn(d) })
      } catch (err) {
        req.log.error({ err }, 'AI chat failed')
        d.error('AI request failed')
      }
    }
    if (mode === 'sse') {
      await run(sseDelivery(req, reply))
      return
    }
    const d = socketDelivery(app.io, userId)
    // Detached from the request: the trace (and so the ai-calls request_id
    // the feedback buttons rate) is the background one.
    void runInTrace('/api/ai/chat?stream=1', userId, () => run(d))
    return reply.code(202).send({ data: { stream_id: d.id } })
  })

  // ─── POST /chat/:stream_id/stop — halt a streamed answer (#688) ─────────
  app.post<{ Params: { stream_id: string } }>(
    '/chat/:stream_id/stop',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.stream_id
      if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return reply.code(400).send({ error: 'bad stream id' })
      const outcome = await requestStreamStop(app, id, {
        id: String(req.user!.id),
        admin: !!req.isAdmin
      })
      if (outcome === 'forbidden') return reply.code(403).send({ error: 'Not your stream' })
      return reply.send({ data: { stream_id: id, outcome } })
    }
  )

  // ─── POST /feedback — thumbs on one chat answer (by request_id) ───────────
  // ── Fill a new record from a document ─────────────────────────────────────
  // Per-collection opt-in (nivaro_ai_collection_settings.document_autofill,
  // migration 354). The form asks this before it offers the button, so a
  // collection nobody enabled never shows it.
  const EXTRACT_MAX_BYTES = 25 * 1024 * 1024
  app.get<{ Params: { collection: string } }>(
    '/extract-record/config/:collection',
    { preHandler: authenticate },
    async (req, reply) => {
      const { collection } = req.params
      if (/^nivaro_/i.test(collection) || !/^[A-Za-z0-9_]+$/.test(collection)) {
        return reply.send({ data: { enabled: false, accept: ACCEPTED_EXTENSIONS } })
      }
      const settings = await getAiCollectionSettings(collection)
      const enabled =
        settings.document_autofill &&
        (await aiFeatureEnabled('extract-record')) &&
        (req.isAdmin || (await can(req.user!, 'create', collection))) &&
        (req.isAdmin || (await hasPermission(req.user, AI_AUTOFILL, req))) &&
        (await getAiClient()) != null
      return reply.send({ data: { enabled, accept: ACCEPTED_EXTENSIONS } })
    }
  )

  /** Read the upload, run the proposal, store it under its id. Shared by the
   *  foreground and background paths. */
  type ExtractInputFile = {
    buffer: Buffer
    filename: string
    mimetype: string | null
    /** Already stored (a document from the previous proposal) — not re-uploaded. */
    fileId?: string | null
  }
  /** How the run names its documents in notifications, logs and the store. */
  const documentsLabel = (files: Array<{ filename: string }>) =>
    files.length <= 2
      ? files.map((f) => f.filename).join(' + ')
      : `${files[0].filename} + ${files.length - 1} more`
  const MAX_DOCUMENTS = 8

  async function runExtraction(input: {
    user: User
    collection: string
    layoutId: number | null
    files: ExtractInputFile[]
    proposalId: string
  }): Promise<import('../services/document-autofill.js').DocumentProposal> {
    const docs: import('../services/document-autofill.js').SourceDocument[] = []
    const skipped: string[] = []
    for (const file of input.files) {
      const extracted = await extractDocumentText(file.buffer, file.filename, file.mimetype)
      if (extracted.text.trim().length < 40) {
        skipped.push(file.filename)
        continue
      }
      // Keep the document: the proposal attaches it to the record's file field
      // when the collection has one, so the source rides with the record.
      let fileId: string | null = file.fileId ?? null
      if (!fileId) {
        try {
          const stored = await uploadFileBuffer(
            input.user,
            file.buffer,
            file.filename,
            file.mimetype || 'application/octet-stream'
          )
          fileId = stored.id
        } catch {
          fileId = null
        }
      }
      docs.push({
        name: file.filename,
        ...extracted,
        fullText: extracted.fullText ?? null,
        fileId
      })
    }
    if (!docs.length) {
      throw Object.assign(
        new Error(
          input.files.length > 1
            ? 'No readable text in these documents. A scanned PDF has no text layer — export it as text or a searchable PDF first.'
            : 'No readable text in this document. A scanned PDF has no text layer — export it as text or a searchable PDF first.'
        ),
        { statusCode: 422 }
      )
    }
    const label = documentsLabel(input.files)
    const proposal = await proposeFromDocuments(input.user, input.collection, docs, {
      layoutId: input.layoutId,
      extraWarnings: skipped.map(
        (name) => `${name} had no readable text (a scanned PDF?) and was left out.`
      )
    })
    proposal.id = input.proposalId
    const prior = await loadProposal(app, proposal.id)
    await saveProposal(app, proposal.id, {
      proposal,
      status: 'ready',
      notify: prior?.notify ?? false,
      user: input.user.id,
      collection: input.collection,
      document_name: label,
      created_at: new Date().toISOString()
    })
    await logActivity({
      action: 'ai-extract',
      user: input.user.id,
      collection: input.collection,
      comment: `${label} → ${proposal.fields.length} field(s), ${proposal.children.reduce((n, c) => n + c.lines.length, 0)} line(s), ${proposal.asks.length} ask(s) · ${proposal.model} · ${proposal.rounds} round(s)${proposal.condensed ? ` · condensed ${proposal.condensed.chunks} chunk(s)` : ''}`
    })
    return proposal
  }
  app.post('/extract-record', { preHandler: authenticate }, async (req, reply) => {
    if (!(await aiFeatureEnabled('extract-record'))) {
      return reply.code(403).send({ error: 'Document autofill is turned off for this instance' })
    }
    if (!req.isAdmin && !(await hasPermission(req.user, AI_AUTOFILL, req))) {
      return reply.code(403).send({
        error: 'You do not have access to filling a record from a document',
        code: 'PERMISSION_REQUIRED'
      })
    }
    // Every `file` part (a SOW and its quote read together) plus the plain
    // fields; `file_ids` names documents already stored by an earlier run.
    const fields: Record<string, string> = {}
    const uploads: ExtractInputFile[] = []
    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          fields[part.fieldname] = String(part.value ?? '').trim()
          continue
        }
        if (uploads.length >= MAX_DOCUMENTS) {
          await part.toBuffer()
          return reply.code(400).send({ error: `At most ${MAX_DOCUMENTS} documents per run` })
        }
        const buffer = await part.toBuffer()
        if (buffer.length > EXTRACT_MAX_BYTES) {
          return reply.code(413).send({ error: 'File exceeds 25MB limit' })
        }
        const filename = part.filename || 'document'
        if (!ACCEPTED_EXTENSIONS.some((ext) => filename.toLowerCase().endsWith(ext))) {
          return reply
            .code(400)
            .send({ error: `Unsupported file type. Accepted: ${ACCEPTED_EXTENSIONS.join(', ')}` })
        }
        uploads.push({ buffer, filename, mimetype: part.mimetype || null })
      }
    } catch {
      return reply.code(400).send({ error: 'No file provided' })
    }
    const fieldValue = (name: string): string => fields[name] ?? ''
    const collection = fieldValue('collection')
    if (!collection || /^nivaro_/i.test(collection) || !/^[A-Za-z0-9_]+$/.test(collection)) {
      return reply.code(400).send({ error: 'collection is required' })
    }
    if (!req.isAdmin && !(await can(req.user!, 'create', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    const settings = await getAiCollectionSettings(collection)
    if (!settings.document_autofill) {
      return reply.code(403).send({ error: 'Document autofill is not enabled for this collection' })
    }
    const layoutRaw = fieldValue('layout_id')
    const layoutId = /^\d+$/.test(layoutRaw) ? Number(layoutRaw) : null
    const background = /^(1|true|yes)$/i.test(fieldValue('background'))
    // Documents the previous proposal already stored, read again alongside.
    // Only the caller's OWN uploads (that is what an earlier run stored as
    // them) — any other id would let a caller read a stranger's file through
    // the model's answer. Admins may name any file.
    const stored: ExtractInputFile[] = []
    for (const id of fieldValue('file_ids')
      .split(',')
      .map((v) => v.trim())
      .filter((v) => /^[0-9a-f-]{36}$/i.test(v))
      .slice(0, MAX_DOCUMENTS)) {
      const row = await getFile(id)
      if (!row) continue
      // Help-video recordings are served only through their ticketed media
      // routes; nobody, admins included, hands one to the model by id.
      const { isHelpVideoFile } = await import('../services/help-video-files.js')
      if (await isHelpVideoFile(String(row.id))) continue
      if (
        !req.isAdmin &&
        String(row.uploaded_by ?? '').toUpperCase() !== String(req.user!.id).toUpperCase()
      )
        continue
      try {
        stored.push({
          buffer: await readFileBuffer(row),
          filename: row.filename_download || row.title || 'document',
          mimetype: row.type ?? null,
          fileId: row.id
        })
      } catch {
        /* the object is gone — the new upload stands alone */
      }
    }
    const files = [...stored, ...uploads]
    if (!files.length) return reply.code(400).send({ error: 'No file provided' })
    if (files.length > MAX_DOCUMENTS) {
      return reply.code(400).send({ error: `At most ${MAX_DOCUMENTS} documents per run` })
    }
    const filename = documentsLabel(files)
    const proposalId = randomUUID()
    const input = { user: req.user!, collection, layoutId, files, proposalId }

    if (background) {
      // #760 — answer at once, run under a job run, tell the person when the
      // proposal is ready (the notification opens the new-record form on it).
      await saveProposal(app, proposalId, {
        proposal: null,
        status: 'running',
        user: req.user!.id,
        collection,
        document_name: filename,
        created_at: new Date().toISOString()
      })
      const userId = req.user!.id
      void runInTrace('/api/ai/extract-record?background=1', userId, () =>
        withJobRun(
          'ai',
          'document-autofill',
          { label: filename, triggeredBy: userId },
          async () => {
            try {
              const proposal = await runExtraction(input)
              const n = proposal.fields.length
              // Only a person who LEFT (the dialog's "tell me when it's ready",
              // or a list's "New from document") is told; a poller that stayed
              // sees it land in the dialog and needs no inbox row.
              const stored = await loadProposal(app, proposalId)
              if (!stored?.notify) return `${n} fields`
              await notifyUser(app, userId, {
                subject: `Document read: ${filename}`,
                message: `${n} field${n === 1 ? '' : 's'}${proposal.children.length ? ` and ${proposal.children.reduce((a, c) => a + c.lines.length, 0)} lines` : ''} proposed${proposal.asks.length ? `, ${proposal.asks.length} still need you` : ''}. Open the new record to review.`,
                category: 'system',
                always_inbox: true,
                target: { kind: 'record', collection, id: 'new', query: `autofill=${proposalId}` },
                source: { kind: 'autofill', label: 'Document autofill' }
              })
              return `${n} fields`
            } catch (err) {
              const e = err as Error
              const stored = await loadProposal(app, proposalId)
              await saveProposal(app, proposalId, {
                proposal: null,
                status: 'error',
                notify: stored?.notify ?? false,
                error: e.message || 'Document autofill failed',
                user: userId,
                collection,
                document_name: filename,
                created_at: new Date().toISOString()
              })
              if (!stored?.notify) throw err
              await notifyUser(app, userId, {
                subject: `Could not read ${filename}`,
                message: e.message || 'Document autofill failed',
                category: 'system',
                always_inbox: true,
                target: { kind: 'record', collection, id: 'new' },
                source: { kind: 'autofill', label: 'Document autofill' }
              })
              throw err
            }
          }
        )
      ).catch((err) => req.log.warn({ err }, 'background document autofill failed'))
      return reply.code(202).send({ data: { proposal_id: proposalId, status: 'running' } })
    }

    try {
      const proposal = await runExtraction(input)
      return reply.send({ data: proposal })
    } catch (err) {
      const e = err as Error & { statusCode?: number }
      const code = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502
      req.log.warn({ err }, 'document autofill failed')
      return reply.code(code).send({ error: e.message || 'Document autofill failed' })
    }
  })

  /** A stored proposal by id (the asker or an admin). 202 while a
   *  background run is still going, 422 when it failed. */
  app.get<{ Params: { id: string } }>(
    '/extract-record/result/:id',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send({ error: 'bad id' })
      const stored = await loadProposal(app, id)
      if (!stored)
        return reply.code(404).send({ error: 'No proposal with that id (they keep for 24 hours)' })
      if (stored.user !== req.user!.id && !req.isAdmin)
        return reply.code(403).send({ error: 'Forbidden' })
      if (stored.status === 'running')
        return reply
          .code(202)
          .send({ data: { status: 'running', document_name: stored.document_name } })
      if (stored.status === 'error' || !stored.proposal)
        return reply.code(422).send({ error: stored.error || 'Document autofill failed' })
      return reply.send({ data: stored.proposal })
    }
  )

  /** "Tell me when it's ready" — the asker is leaving; the run's completion
   *  sends a notification that opens the new-record form on the proposal. */
  app.post<{ Params: { id: string } }>(
    '/extract-record/:id/notify',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send({ error: 'bad id' })
      const stored = await loadProposal(app, id)
      if (!stored) return reply.code(404).send({ error: 'No proposal with that id' })
      if (stored.user !== req.user!.id && !req.isAdmin)
        return reply.code(403).send({ error: 'Forbidden' })
      if (stored.status !== 'running') return reply.send({ data: { status: stored.status } })
      await saveProposal(app, id, { ...stored, notify: true })
      return reply.send({ data: { status: 'running', notify: true } })
    }
  )

  /** The review dialog's Apply: what was kept, what was answered. One event
   *  row per proposal; the Create outcome completes it. */
  app.post<{ Params: { id: string } }>(
    '/extract-record/:id/apply',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send({ error: 'bad id' })
      const stored = await loadProposal(app, id)
      if (!stored?.proposal) return reply.code(404).send({ error: 'No proposal with that id' })
      if (stored.user !== req.user!.id && !req.isAdmin)
        return reply.code(403).send({ error: 'Forbidden' })
      const body = (req.body ?? {}) as {
        kept_fields?: unknown
        kept_lines?: unknown
        resolved_asks?: unknown
      }
      const p = stored.proposal
      const kept = new Set(Array.isArray(body.kept_fields) ? body.kept_fields.map(String) : [])
      const keptLines = Number(body.kept_lines) || 0
      const resolved = Array.isArray(body.resolved_asks) ? body.resolved_asks.length : 0
      const proposed = p.fields.map((f) => ({
        field: f.field,
        proposed: f.value,
        proposed_display: f.display,
        confidence: f.confidence,
        derived: f.derived?.by ?? null,
        kept: kept.has(f.field)
      }))
      const cost = (await db('nivaro_ai_calls')
        .where({ request_id: p.request_id ?? '' })
        .sum({ c: 'cost_usd' })
        .first()
        .catch(() => null)) as { c: unknown } | null
      const existing = await db('nivaro_ai_autofill_events').where({ proposal_id: id }).first('id')
      const row = {
        created_at: new Date(),
        proposal_id: id,
        request_id: p.request_id,
        user: req.user!.id,
        collection: p.collection,
        document_name: p.document.name.slice(0, 300),
        file_id: p.prefill.file_id,
        model: p.model,
        rounds: p.rounds,
        latency_ms: p.latency_ms,
        cost_usd: cost?.c != null ? Number(cost.c) : null,
        fields_proposed: p.fields.length,
        fields_kept: proposed.filter((x) => x.kept).length,
        lines_proposed: p.children.reduce((n, c) => n + c.lines.length, 0),
        lines_kept: keptLines,
        asks: p.asks.length,
        asks_resolved: resolved,
        proposed: JSON.stringify(proposed)
      }
      if (existing) await db('nivaro_ai_autofill_events').where({ id: existing.id }).update(row)
      else await db('nivaro_ai_autofill_events').insert(row)
      return reply.send({ data: { ok: true } })
    }
  )

  /** The record was created: which proposed values were changed before it
   *  was. Feeds the corrections memory the next extraction reads. */
  app.post<{ Params: { id: string } }>(
    '/extract-record/:id/outcome',
    { preHandler: authenticate },
    async (req, reply) => {
      const id = req.params.id
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply.code(400).send({ error: 'bad id' })
      const stored = await loadProposal(app, id)
      if (!stored?.proposal) return reply.code(404).send({ error: 'No proposal with that id' })
      if (stored.user !== req.user!.id && !req.isAdmin)
        return reply.code(403).send({ error: 'Forbidden' })
      const body = (req.body ?? {}) as { record_id?: unknown; values?: unknown }
      const finalValues =
        body.values && typeof body.values === 'object'
          ? (body.values as Record<string, unknown>)
          : {}
      const p = stored.proposal
      const same = (a: unknown, b: unknown) =>
        String(a ?? '')
          .trim()
          .toLowerCase() ===
          String(b ?? '')
            .trim()
            .toLowerCase() ||
        (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Number(a) === Number(b))
      const overrides: Array<Record<string, unknown>> = []
      const labelsWanted = new Map<string, Set<string>>()
      for (const f of p.fields) {
        if (!(f.field in finalValues)) continue
        const fin = finalValues[f.field]
        if (fin == null || fin === '' || same(fin, f.value)) continue
        overrides.push({
          field: f.field,
          proposed: f.value,
          proposed_display: f.display,
          final: fin
        })
        const ask = p.asks.find((a) => a.field === f.field)
        const rel = ask?.input?.type === 'relation' ? ask.input.collection : null
        if (rel) {
          if (!labelsWanted.has(rel)) labelsWanted.set(rel, new Set())
          labelsWanted.get(rel)!.add(String(fin))
        }
      }
      // Relation finals read as labels where the spec knows the target.
      const specLabels = await getLabels(labelsWanted).catch(() => ({}) as Record<string, string>)
      for (const o of overrides) {
        const f = p.fields.find((x) => x.field === o.field)
        const key = Object.keys(specLabels).find((k) => k.endsWith(`:${String(o.final)}`))
        o.final_display = key
          ? specLabels[key]
          : f?.display && !same(o.final, f.value)
            ? null
            : null
      }
      await db('nivaro_ai_autofill_events')
        .where({ proposal_id: id })
        .update({
          overrides: JSON.stringify(overrides),
          fields_overridden: overrides.length,
          record_id: body.record_id != null ? String(body.record_id).slice(0, 64) : null,
          completed_at: new Date()
        })
      return reply.send({ data: { overrides: overrides.length } })
    }
  )

  /** #703 — the autofill scorecard: per collection and per field, what was
   *  proposed, kept, changed and asked; cost and time per document. */
  app.get<{ Querystring: { days?: string; collection?: string } }>(
    '/extract-record/analytics',
    { preHandler: requireAdmin },
    async (req) => {
      const days = Math.min(365, Math.max(1, Number(req.query?.days) || 30))
      const since = new Date(Date.now() - days * 86_400_000)
      const q = db('nivaro_ai_autofill_events').where('created_at', '>=', since)
      if (req.query?.collection) q.where({ collection: req.query.collection })
      const rows = (await q.orderBy('id', 'desc').limit(2000).select('*')) as Array<
        Record<string, unknown>
      >
      const num = (v: unknown) => Number(v ?? 0)
      const byCollection = new Map<string, Record<string, number>>()
      const byField = new Map<
        string,
        { proposed: number; kept: number; overridden: number; asked: number; confidence: number }
      >()
      let cost = 0
      let latency = 0
      let latencyN = 0
      for (const r of rows) {
        const c = String(r.collection)
        const agg = byCollection.get(c) ?? {
          documents: 0,
          fields_proposed: 0,
          fields_kept: 0,
          fields_overridden: 0,
          lines_proposed: 0,
          lines_kept: 0,
          asks: 0,
          asks_resolved: 0,
          cost_usd: 0,
          rounds: 0
        }
        agg.documents++
        for (const k of [
          'fields_proposed',
          'fields_kept',
          'fields_overridden',
          'lines_proposed',
          'lines_kept',
          'asks',
          'asks_resolved',
          'rounds'
        ])
          agg[k] += num(r[k])
        agg.cost_usd += num(r.cost_usd)
        byCollection.set(c, agg)
        cost += num(r.cost_usd)
        if (r.latency_ms != null) {
          latency += num(r.latency_ms)
          latencyN++
        }
        let proposed: Array<Record<string, unknown>> = []
        let overrides: Array<Record<string, unknown>> = []
        try {
          proposed = JSON.parse(String(r.proposed ?? '[]'))
        } catch {}
        try {
          overrides = JSON.parse(String(r.overrides ?? '[]'))
        } catch {}
        const overridden = new Set(overrides.map((o) => String(o.field)))
        for (const pf of proposed) {
          const key = `${c}:${String(pf.field)}`
          const f = byField.get(key) ?? {
            proposed: 0,
            kept: 0,
            overridden: 0,
            asked: 0,
            confidence: 0
          }
          f.proposed++
          if (pf.kept) f.kept++
          if (overridden.has(String(pf.field))) f.overridden++
          f.confidence += num(pf.confidence)
          byField.set(key, f)
        }
      }
      return {
        data: {
          days,
          documents: rows.length,
          cost_usd: cost,
          avg_latency_ms: latencyN ? Math.round(latency / latencyN) : null,
          by_collection: [...byCollection.entries()].map(([collection, v]) => ({
            collection,
            ...v
          })),
          by_field: [...byField.entries()]
            .map(([key, v]) => {
              const [collection, field] = key.split(':')
              return {
                collection,
                field,
                proposed: v.proposed,
                kept: v.kept,
                overridden: v.overridden,
                avg_confidence: v.proposed ? v.confidence / v.proposed : null
              }
            })
            .sort((a, b) => b.proposed - a.proposed)
            .slice(0, 200),
          recent: rows.slice(0, 50).map((r) => ({
            id: num(r.id),
            created_at: r.created_at,
            collection: r.collection,
            document_name: r.document_name,
            model: r.model,
            rounds: num(r.rounds),
            latency_ms: r.latency_ms == null ? null : num(r.latency_ms),
            cost_usd: r.cost_usd == null ? null : num(r.cost_usd),
            fields_proposed: num(r.fields_proposed),
            fields_kept: num(r.fields_kept),
            fields_overridden: num(r.fields_overridden),
            asks: num(r.asks),
            asks_resolved: num(r.asks_resolved),
            record_id: r.record_id
          }))
        }
      }
    }
  )

  app.post('/feedback', { preHandler: authenticate }, async (req, reply) => {
    const body = (req.body ?? {}) as { request_id?: unknown; rating?: unknown; comment?: unknown }
    const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : ''
    const rating = Number(body.rating)
    if (!/^[A-Za-z0-9-]{8,40}$/.test(requestId)) {
      return reply.code(400).send({ error: 'request_id is required' })
    }
    if (rating !== 1 && rating !== -1) {
      return reply.code(400).send({ error: 'rating must be 1 or -1' })
    }
    // The request must be a real logged question, and only the person who
    // asked may rate it (admins may rate anyone's).
    const call = await db('nivaro_ai_calls')
      .select('id')
      .where({ request_id: requestId })
      .modify((q) => {
        if (!req.isAdmin) q.where({ user: req.user!.id })
      })
      .first()
    if (!call) return reply.code(404).send({ error: 'No answer of yours matches that request' })
    await recordFeedback({
      requestId,
      userId: req.user!.id,
      rating: rating as 1 | -1,
      comment: typeof body.comment === 'string' ? body.comment : null
    })
    return reply.send({ data: { ok: true } })
  })

  // ─── GET /playbooks — what the chat has learned (admin) ───────────────────
  app.get<{ Querystring: { limit?: string } }>(
    '/playbooks',
    { preHandler: requireAdmin },
    async (req) => {
      const limit = Math.min(500, Math.max(1, Number(req.query?.limit) || 100))
      const rows = await db('nivaro_ai_playbooks as p')
        .leftJoin('nivaro_users as u', 'u.id', 'p.user')
        .select(
          'p.id',
          'p.created_at',
          'p.updated_at',
          'p.request_id',
          'p.question',
          'p.plan',
          'p.answer',
          'p.rounds',
          'p.rating',
          'p.use_count',
          'p.last_used_at',
          'p.user',
          'u.first_name',
          'u.last_name'
        )
        .orderBy('p.updated_at', 'desc')
        .limit(limit)
      const parse = (raw: unknown) => {
        try {
          return typeof raw === 'string' ? JSON.parse(raw) : raw
        } catch {
          return []
        }
      }
      return {
        data: (rows as Array<Record<string, unknown>>).map((r) => ({
          id: Number(r.id),
          created_at: r.created_at,
          updated_at: r.updated_at,
          request_id: r.request_id,
          question: r.question,
          plan: parse(r.plan),
          answer: r.answer,
          rounds: r.rounds,
          rating: r.rating == null ? null : Number(r.rating),
          use_count: Number(r.use_count ?? 0),
          last_used_at: r.last_used_at,
          user: r.user,
          user_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || null
        }))
      }
    }
  )

  app.delete<{ Params: { id: string } }>(
    '/playbooks/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const id = Number(req.params.id)
      if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: 'Bad id' })
      const n = await db('nivaro_ai_playbooks').where({ id }).del()
      const { bustPlaybookCache } = await import('../services/ai-playbooks.js')
      bustPlaybookCache()
      await logActivity({
        action: 'ai-playbook-delete',
        user: req.user?.id,
        comment: `playbook ${id}`,
        req
      })
      return reply.send({ data: { deleted: n } })
    }
  )

  // ─── POST /navigate — command-bar routing: prose → target collection ──────
  app.post('/navigate', { preHandler: authenticate }, async (req, reply) => {
    const client = await getAiClient()
    if (!client) {
      return reply
        .code(503)
        .send({ error: 'AI features require ANTHROPIC_API_KEY to be configured' })
    }
    const { prompt } = req.body as { prompt?: string }
    if (!prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' })

    const cols = (await db('nivaro_collections')
      .whereNot('collection', 'like', 'nivaro_%')
      .select('collection', 'display_name')) as Array<{
      collection: string
      display_name: string | null
    }>
    const readable: string[] = []
    for (const c of cols) {
      if (await can(req.user!, 'read', c.collection)) {
        readable.push(c.display_name ? `${c.collection} (${c.display_name})` : c.collection)
      }
    }
    if (readable.length === 0) return reply.code(403).send({ error: 'No readable collections' })

    const settings = await getAiModelSettings()
    try {
      const response = await client.messages.create({
        model: settings.model,
        max_tokens: 120,
        messages: [
          {
            role: 'user',
            content: `Which ONE collection is this query about?\n\nQuery: ${prompt.slice(0, 300)}\n\nCollections:\n${readable.join('\n')}\n\nAnswer with JSON only: {"collection": "<name>"} — use the machine name before any parenthesis. If none fits, {"collection": null}.`
          }
        ]
      })
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      const parsed = extractJson(text) as { collection?: string | null }
      const target = parsed?.collection
      if (!target || !readable.some((r) => r === target || r.startsWith(`${target} (`))) {
        return reply.send({ data: { collection: null } })
      }
      return reply.send({ data: { collection: target } })
    } catch (err) {
      req.log.error({ err }, 'AI navigate failed')
      return reply.code(502).send({ error: 'AI request failed' })
    }
  })

  // ─── AI action proposals — explicit user approval executes ────────────────
  app.post('/proposals/:id/approve', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const { executeProposal } = await import('../services/ai-actions.js')
      const out = await executeProposal(req.user!, id)
      await logActivity({
        action: 'ai-action-execute',
        user: req.user?.id,
        comment: `proposal ${id}: ${JSON.stringify(out.result).slice(0, 200)}`,
        req
      })
      return reply.send({ data: out })
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400
      return reply.code(status).send({ error: err instanceof Error ? err.message : 'Failed' })
    }
  })

  app.post('/proposals/:id/reject', { preHandler: authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    try {
      const { rejectProposal } = await import('../services/ai-actions.js')
      await rejectProposal(req.user!, id)
      await logActivity({
        action: 'ai-action-reject',
        user: req.user?.id,
        comment: `proposal ${id}`,
        req
      })
      return reply.code(204).send()
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400
      return reply.code(status).send({ error: err instanceof Error ? err.message : 'Failed' })
    }
  })

  // ── POST /ai/flow-build (#447) — prose → drafted flow ─────────────────────
  // Creates an INACTIVE flow with wired operations for review in the editor;
  // nothing runs until a human activates it. Admin-only (flows execute code
  // paths). On any failure after the shell exists, the shell is deleted.
  app.post<{ Body: { prompt?: string } }>(
    '/flow-build',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (!(await aiFeatureEnabled('flow_build'))) {
        return reply.code(403).send({ error: 'AI flow building is disabled on this instance' })
      }
      const prompt = String(req.body?.prompt ?? '').trim()
      if (!prompt) return reply.code(400).send({ error: 'prompt is required' })
      const client = await getAiClient()
      if (!client) return reply.code(503).send({ error: 'AI is not configured' })

      const collections = (await db('nivaro_collections')
        .whereNot('collection', 'like', 'nivaro\\_%')
        .limit(150)
        .pluck('collection')) as string[]
      const { listOps } = await import('../flows/registry.js')
      const customOps = (() => {
        try {
          return listOps().map((o) => o.type)
        } catch {
          return [] as string[]
        }
      })()

      const cfg = await getAiModelSettings()
      const sys = [
        'You draft Nivaro automation flows as STRICT JSON. Output ONLY a JSON object, no prose.',
        'Shape: {"name": string, "description": string, "trigger": "event"|"schedule"|"webhook",',
        ' "trigger_options": object (event: {collections: string[], actions: ["create"|"update"|"delete"]};',
        '  schedule: {cron: "m h dom mon dow"}; webhook: {}),',
        ' "operations": [{"key": "step1", "name": string, "type": <op type>, "options": object,',
        '  "resolve": <key of next op or null>, "reject": <key or null>}]}',
        `Op types: log{message}, condition{field, operator(eq|neq|gt|lt|contains|exists), value},`,
        ' mail{to, subject, body — all support {{token}} templates}, notification{recipient, subject, message},',
        ' webhook{url, method, body}, transform{operations:[{type:"set"|"copy"|"template", target, value}]},',
        ' item-read{collection, id | filter, fields, result_key}, external-api{mode:"predefined", api_id, endpoint_path, method},',
        customOps.length ? ` custom ops available: ${customOps.join(', ')},` : '',
        `Collections that exist: ${collections.join(', ')}.`,
        'Event-flow record ids template as {{keys.0}}. Keep it to at most 6 operations, wired head-to-tail via resolve.'
      ]
        .filter(Boolean)
        .join('\n')

      const resp = await client.messages.create({
        model: cfg.model,
        max_tokens: 1500,
        system: sys,
        messages: [{ role: 'user', content: prompt.slice(0, 2000) }]
      })
      const text = resp.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('')
      let draft: {
        name?: string
        description?: string
        trigger?: string
        trigger_options?: unknown
        operations?: Array<{
          key?: string
          name?: string
          type?: string
          options?: unknown
          resolve?: string | null
          reject?: string | null
        }>
      }
      try {
        draft = JSON.parse(text.replace(/^```(json)?\n?|```$/g, '').trim())
      } catch {
        return reply
          .code(422)
          .send({ error: 'The model did not return valid flow JSON — rephrase and retry' })
      }
      if (
        !draft.name ||
        !['event', 'schedule', 'webhook'].includes(String(draft.trigger)) ||
        !Array.isArray(draft.operations) ||
        draft.operations.length === 0
      ) {
        return reply
          .code(422)
          .send({ error: 'Draft was missing a name, valid trigger, or operations' })
      }

      const { randomUUID } = await import('node:crypto')
      const flowId = randomUUID()
      const now = new Date()
      await db('nivaro_flows').insert({
        id: flowId,
        name: `${String(draft.name).slice(0, 200)} (AI draft)`,
        description: String(draft.description ?? prompt).slice(0, 1000),
        status: 'inactive',
        trigger: draft.trigger,
        trigger_options: JSON.stringify(draft.trigger_options ?? {}),
        accountability: 'all',
        created_at: now,
        updated_at: now
      })
      try {
        const idByKey = new Map<string, string>()
        for (const op of draft.operations.slice(0, 8)) {
          idByKey.set(String(op.key ?? ''), randomUUID())
        }
        let x = 80
        for (const op of draft.operations.slice(0, 8)) {
          await db('nivaro_flow_operations').insert({
            id: idByKey.get(String(op.key ?? '')),
            flow: flowId,
            name: String(op.name ?? op.type ?? 'step').slice(0, 200),
            key: String(op.key ?? `step${x}`).slice(0, 100),
            type: String(op.type ?? 'log').slice(0, 100),
            position_x: x,
            position_y: 120,
            options: JSON.stringify(op.options ?? {}),
            // resolve is a SAME-TABLE FK — ids pre-minted so forward refs wire.
            resolve: op.resolve ? (idByKey.get(String(op.resolve)) ?? null) : null,
            reject: op.reject ? (idByKey.get(String(op.reject)) ?? null) : null,
            created_at: now
          })
          x += 220
        }
      } catch (err) {
        await db('nivaro_flow_operations')
          .where({ flow: flowId })
          .del()
          .catch(() => {})
        await db('nivaro_flows')
          .where({ id: flowId })
          .del()
          .catch(() => {})
        throw err
      }
      await logActivity({
        action: 'ai-flow-build',
        user: req.user?.id,
        collection: 'nivaro_flows',
        item: flowId,
        comment: prompt.slice(0, 200),
        req
      })
      return reply.send({ data: { id: flowId } })
    }
  )

  // ── AI call log + analytics (the /api-analytics twin for model calls) ──────

  app.get<{ Querystring: { hours?: string } }>(
    '/analytics',
    { preHandler: requireAdmin },
    async (req) => {
      const hours = Math.min(24 * 90, Math.max(1, Number(req.query?.hours) || 24 * 7))
      const since = new Date(Date.now() - hours * 3_600_000)
      const base = () => db('nivaro_ai_calls').where('created_at', '>=', since)
      const num = (v: unknown) => Number(v ?? 0)
      const feedback = await feedbackSummary(since).catch(() => ({ up: 0, down: 0 }))
      const [totals, byFeature, byModel, byUser, series, latencies, questions] = await Promise.all([
        base().first(
          db.raw('COUNT(*) as calls'),
          db.raw("SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors"),
          db.raw(`SUM(${castBigint(db, 'COALESCE(input_tokens, 0)')}) as input_tokens`),
          db.raw(`SUM(${castBigint(db, 'COALESCE(output_tokens, 0)')}) as output_tokens`),
          db.raw(`SUM(${castBigint(db, 'COALESCE(cache_read_tokens, 0)')}) as cache_read_tokens`),
          db.raw('SUM(COALESCE(cost_usd, 0)) as cost_usd'),
          db.raw(`AVG(${castFloat(db, 'latency_ms')}) as avg_latency`),
          db.raw('SUM(COALESCE(tool_calls, 0)) as tool_calls')
        ),
        base()
          .select('feature')
          .count({ calls: '*' })
          .sum({
            cost_usd: 'cost_usd',
            input_tokens: 'input_tokens',
            output_tokens: 'output_tokens'
          })
          .avg({ avg_latency: 'latency_ms' })
          .select(db.raw("SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors"))
          .select(db.raw('COUNT(DISTINCT request_id) as requests'))
          .groupBy('feature')
          .orderBy('calls', 'desc'),
        base()
          .select('model', 'provider')
          .count({ calls: '*' })
          .sum({
            cost_usd: 'cost_usd',
            input_tokens: 'input_tokens',
            output_tokens: 'output_tokens',
            cache_read_tokens: 'cache_read_tokens'
          })
          .avg({ avg_latency: 'latency_ms' })
          .groupBy('model', 'provider')
          .orderBy('calls', 'desc'),
        db('nivaro_ai_calls as c')
          .leftJoin('nivaro_users as u', 'u.id', 'c.user')
          .where('c.created_at', '>=', since)
          .select('c.user', 'u.first_name', 'u.last_name', 'u.email')
          .count({ calls: '*' })
          .sum({ cost_usd: 'c.cost_usd' })
          .select(db.raw('COUNT(DISTINCT c.request_id) as requests'))
          .groupBy('c.user', 'u.first_name', 'u.last_name', 'u.email')
          .orderBy('calls', 'desc')
          .limit(15),
        base()
          .select(
            db.raw(`${bucketLabelSpaced(db, 'created_at', hours <= 48 ? 'hour' : 'day')} as bucket`)
          )
          .count({ calls: '*' })
          .sum({ cost_usd: 'cost_usd' })
          .select(db.raw("SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors"))
          .groupByRaw(bucketLabelSpaced(db, 'created_at', hours <= 48 ? 'hour' : 'day'))
          .orderBy('bucket', 'asc'),
        base().select('latency_ms').orderBy('latency_ms', 'asc'),
        base().whereNotNull('request_id').countDistinct({ n: 'request_id' }).first()
      ])
      const lat = (latencies as Array<{ latency_ms: number }>).map((r) => r.latency_ms)
      const pct = (p: number) =>
        lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] : 0
      const t = (totals ?? {}) as Record<string, unknown>
      return {
        data: {
          hours,
          calls: num(t.calls),
          requests: num((questions as { n?: unknown } | undefined)?.n),
          errors: num(t.errors),
          input_tokens: num(t.input_tokens),
          output_tokens: num(t.output_tokens),
          cache_read_tokens: num(t.cache_read_tokens),
          cost_usd: num(t.cost_usd),
          avg_latency: Math.round(num(t.avg_latency)),
          p50: pct(0.5),
          p95: pct(0.95),
          tool_calls: num(t.tool_calls),
          feedback,
          by_feature: (byFeature as Array<Record<string, unknown>>).map((r) => ({
            feature: String(r.feature),
            calls: num(r.calls),
            requests: num(r.requests),
            errors: num(r.errors),
            cost_usd: num(r.cost_usd),
            input_tokens: num(r.input_tokens),
            output_tokens: num(r.output_tokens),
            avg_latency: Math.round(num(r.avg_latency))
          })),
          by_model: (byModel as Array<Record<string, unknown>>).map((r) => ({
            model: String(r.model),
            provider: String(r.provider),
            calls: num(r.calls),
            cost_usd: num(r.cost_usd),
            input_tokens: num(r.input_tokens),
            output_tokens: num(r.output_tokens),
            cache_read_tokens: num(r.cache_read_tokens),
            avg_latency: Math.round(num(r.avg_latency))
          })),
          by_user: (byUser as Array<Record<string, unknown>>).map((r) => ({
            user: r.user ? String(r.user) : null,
            name:
              [r.first_name, r.last_name].filter(Boolean).join(' ') ||
              (r.email ? String(r.email) : null) ||
              (r.user ? 'Unknown user' : 'System'),
            calls: num(r.calls),
            requests: num(r.requests),
            cost_usd: num(r.cost_usd)
          })),
          series: (series as Array<Record<string, unknown>>).map((r) => ({
            bucket: String(r.bucket),
            calls: num(r.calls),
            errors: num(r.errors),
            cost_usd: num(r.cost_usd)
          }))
        }
      }
    }
  )

  app.get<{
    Querystring: {
      hours?: string
      feature?: string
      model?: string
      user?: string
      status?: string
      request_id?: string
      page?: string
      limit?: string
    }
  }>('/calls', { preHandler: requireAdmin }, async (req) => {
    const q = req.query ?? {}
    const hours = Math.min(24 * 90, Math.max(1, Number(q.hours) || 24 * 7))
    const since = new Date(Date.now() - hours * 3_600_000)
    const page = Math.max(1, Number(q.page) || 1)
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50))
    const apply = (b: ReturnType<typeof db>) => {
      b.where('c.created_at', '>=', since)
      if (q.feature) b.where('c.feature', q.feature)
      if (q.model) b.where('c.model', q.model)
      if (q.user) b.where('c.user', q.user)
      if (q.status === 'error' || q.status === 'ok') b.where('c.status', q.status)
      if (q.request_id) b.where('c.request_id', q.request_id)
      return b
    }
    const { aiCallMetaSupported, parseAiCallMeta } = await import('../services/ai-call-meta.js')
    const withMeta = await aiCallMetaSupported()
    const [rows, total] = await Promise.all([
      apply(db('nivaro_ai_calls as c'))
        .leftJoin('nivaro_users as u', 'u.id', 'c.user')
        .select(
          ...(withMeta ? ['c.meta'] : []),
          'c.id',
          'c.created_at',
          'c.request_id',
          'c.user',
          'c.feature',
          'c.route',
          'c.provider',
          'c.model',
          'c.status',
          'c.latency_ms',
          'c.input_tokens',
          'c.output_tokens',
          'c.cache_read_tokens',
          'c.cost_usd',
          'c.stop_reason',
          'c.tool_calls',
          'c.rounds',
          'c.error',
          'u.first_name',
          'u.last_name',
          'u.email'
        )
        .orderBy('c.id', 'desc')
        .offset((page - 1) * limit)
        .limit(limit),
      apply(db('nivaro_ai_calls as c')).count({ n: '*' }).first()
    ])
    return {
      data: (rows as Array<Record<string, unknown>>).map(({ meta, ...r }) => {
        // #2471 — the start-cheap tier rides the row; the rest of meta stays on /calls/:id.
        const routing = parseAiCallMeta(meta)?.routing
        return {
          ...r,
          id: Number(r.id),
          cost_usd: r.cost_usd == null ? null : Number(r.cost_usd),
          user_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.email || null,
          tier: routing?.tier ?? null,
          tier_reason: routing?.reason ?? null
        }
      }),
      total: Number((total as { n?: unknown } | undefined)?.n ?? 0),
      page,
      limit
    }
  })

  /** One call with its capped request + response bodies. */
  app.get<{ Params: { id: string } }>(
    '/calls/:id',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const row = (await db('nivaro_ai_calls')
        .where({ id: Number(req.params.id) })
        .first()) as Record<string, unknown> | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const parse = (v: unknown) => {
        if (typeof v !== 'string') return null
        try {
          return JSON.parse(v)
        } catch {
          return v
        }
      }
      return {
        data: {
          ...row,
          id: Number(row.id),
          request: parse(row.request),
          response: parse(row.response),
          meta: parse(row.meta)
        }
      }
    }
  )
}
