import type { FastifyInstance, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { PIPELINES_EDIT } from '../services/core-permissions/integrations-people-ops.js'
import {
  evaluateRowRules,
  evaluateRulesForTrigger,
  type RowRule,
  RowRuleLookupCache,
  type RowRuleSourceTrace,
  type RowRuleTraceEntry,
  VALID_OPS,
  VALID_TARGET_TYPES,
  validateDynamicConfig
} from '../services/field-rules.js'
import { recordRuleEvalSample, ruleEvalStats } from '../services/field-rules-stats.js'
import {
  aggregateItems,
  applyFieldRules,
  readItems,
  readOne,
  updateOne
} from '../services/items.js'
import {
  collectionByParam,
  collectionFromBody,
  holderOfKeyForCollection
} from '../services/ops-permission-gates.js'
import { can, getAllowedFields } from '../services/permissions.js'
import { getLabels } from '../services/queues.js'
import { planRowRuleChanges } from '../services/row-rules-apply.js'
import {
  mergeForcedIntoPlan,
  overlayForced,
  sanitizeForcedPatches
} from '../services/row-rules-forced.js'
import { isSecretColumn, isSystemCollection } from '../services/system-collections.js'

/**
 * The row-rule evaluator's lookups AS THE CALLER (army 2026-10-25). The
 * evaluate and apply routes run rules the client sends, so a rule's related
 * reads must never be raw: a related record comes through readOne (row
 * filter, User Scopes, field allow-list), a "first matching row" through
 * readItems, a distinct-value set through the caller's grouped aggregate
 * and only on a field they may read, and
 * nothing at all from a system table. Administrators use the plain cache.
 */
export class CallerRuleLookupCache extends RowRuleLookupCache {
  private readonly own = new Map<string, Promise<Record<string, unknown> | undefined>>()

  constructor(private readonly req: Pick<FastifyRequest, 'user' | 'workspaceId'>) {
    super(db)
  }

  private async mayRead(collection: string, column?: string): Promise<boolean> {
    if (isSystemCollection(collection) || (column && isSecretColumn(column))) return false
    if (!(await can(this.req.user!, 'read', collection))) return false
    if (!column) return true
    const allowed = await getAllowedFields(this.req.user!, 'read', collection)
    return allowed === null || allowed.includes('*') || allowed.includes(column)
  }

  private once(key: string, run: () => Promise<Record<string, unknown> | undefined>) {
    const hit = this.own.get(key)
    if (hit) return hit
    this.queries += 1
    const p = run().catch((err) => {
      this.own.delete(key)
      throw err
    })
    this.own.set(key, p)
    return p
  }

  override record(collection: string, id: unknown) {
    return this.once(`${collection}|${String(id)}`, async () => {
      if (!(await this.mayRead(collection))) return undefined
      const row = await readOne(
        this.req.user!,
        collection,
        String(id),
        this.req.workspaceId ?? undefined
      ).catch(() => null)
      return (row as Record<string, unknown> | null) ?? undefined
    })
  }

  override firstWhere(collection: string, where: Record<string, string>) {
    const keys = Object.keys(where).sort()
    return this.once(
      `first|${collection}|${keys.map((k) => `${k}=${where[k]}`).join('&')}`,
      async () => {
        if (!(await this.mayRead(collection))) return undefined
        for (const k of keys) if (!(await this.mayRead(collection, k))) return undefined
        const res = await readItems(
          this.req.user!,
          collection,
          {
            filter: { _and: keys.map((k) => ({ [k]: { _eq: where[k] } })) },
            sort: ['id'],
            limit: 1,
            count: false
          },
          undefined,
          this.req.workspaceId ?? undefined
        ).catch(() => null)
        return (res?.data?.[0] as Record<string, unknown> | undefined) ?? undefined
      }
    )
  }

  // The values the caller's own reads hold: a grouped aggregate runs the row
  // filter, User Scopes and the field list (a raw DISTINCT would answer "does
  // this value exist" over rows they cannot open).
  override async distinctValues(collection: string, column: string): Promise<Set<string>> {
    if (!(await this.mayRead(collection, column))) return new Set()
    const key = `${collection}|${column}`
    const hit = this.ownSets.get(key)
    if (hit) return hit
    this.queries += 1
    const p = aggregateItems(
      this.req.user!,
      collection,
      {
        filter: { [column]: { _nnull: true } },
        aggregate: { groupBy: [column], limit: 1000 }
      },
      undefined,
      this.req.workspaceId ?? undefined
    )
      .then((res) => new Set(res.data.map((r) => String(r.group[column]))))
      .catch(() => new Set<string>())
    this.ownSets.set(key, p)
    return p
  }

  private readonly ownSets = new Map<string, Promise<Set<string>>>()
}

/** The lookup cache a rule pass gets: the caller's for non-admins. */
function lookupCacheFor(req: FastifyRequest): RowRuleLookupCache {
  return req.isAdmin ? new RowRuleLookupCache(db) : new CallerRuleLookupCache(req)
}

interface FieldRuleBody {
  collection?: string
  trigger_field?: string
  trigger_op?: string
  trigger_value?: string | null
  target_field?: string
  target_type?: string
  target_value?: string | null
  only_when_empty?: boolean
  dynamic_config?: string | Record<string, unknown> | null
  sort?: number
  is_active?: boolean
}

// dynamic_config may arrive as an object (admin UI) or a JSON string — always
// stored as text.
function normalizeDynamicConfig(v: FieldRuleBody['dynamic_config']): string | null {
  if (v == null) return null
  return typeof v === 'string' ? v : JSON.stringify(v)
}

export async function fieldRulesRoutes(app: FastifyInstance) {
  // GET /field-rules?collection=xxx — list rules for a collection
  app.get<{ Querystring: { collection?: string } }>(
    '/',
    { preHandler: authenticate },
    async (req, reply) => {
      const collection = req.query.collection
      const q = db('nivaro_field_rules').orderBy('sort', 'asc').orderBy('id', 'asc')
      if (collection) q.where({ collection })
      const rows = await q.select('*')
      return reply.send({ data: rows })
    }
  )

  // POST /field-rules — create rule (admin only)
  // Administrators; holders of core.pipelines.edit for collections they can read.
  // core.pipelines.edit is NOT REGISTERED in this release (controller ruling 2026-12-01): plain
  // requireAdmin, so neither a grant row nor an extension declaring the key opens these. The
  // holder gates stay (dormant) for when it is registered again: set PIPELINES_EDIT_SHIPS then.
  const PIPELINES_EDIT_SHIPS = false as boolean
  const editRuleById = PIPELINES_EDIT_SHIPS
    ? holderOfKeyForCollection(PIPELINES_EDIT, collectionByParam('nivaro_field_rules', 'id', 'int'))
    : [requireAdmin]
  const newRule = PIPELINES_EDIT_SHIPS
    ? holderOfKeyForCollection(PIPELINES_EDIT, collectionFromBody())
    : [requireAdmin]
  app.post('/', { preHandler: newRule }, async (req, reply) => {
    const body = req.body as FieldRuleBody

    if (!body.collection || body.trigger_field == null || body.target_field == null) {
      return reply
        .code(400)
        .send({ error: 'collection, trigger_field and target_field are required' })
    }

    const trigger_op = body.trigger_op ?? 'eq'
    if (!VALID_OPS.has(trigger_op)) {
      return reply.code(400).send({ error: `Invalid trigger_op "${trigger_op}"` })
    }

    const target_type = body.target_type ?? 'set'
    if (!VALID_TARGET_TYPES.has(target_type)) {
      return reply.code(400).send({ error: `Invalid target_type "${target_type}"` })
    }

    const dynamicConfigError = validateDynamicConfig(target_type, body.dynamic_config)
    if (dynamicConfigError) {
      return reply.code(400).send({ error: dynamicConfigError })
    }

    const insert = {
      collection: body.collection,
      trigger_field: body.trigger_field,
      trigger_op,
      trigger_value: body.trigger_value ?? null,
      target_field: body.target_field,
      target_type,
      target_value: target_type === 'clear' ? null : (body.target_value ?? null),
      only_when_empty: body.only_when_empty ?? false,
      dynamic_config: normalizeDynamicConfig(body.dynamic_config),
      sort: body.sort ?? 0,
      is_active: body.is_active ?? true,
      created_by: req.user?.id ?? null,
      created_at: new Date()
    }

    const rows = (await db('nivaro_field_rules').insert(insert).returning('id')) as unknown[]
    const idRow = rows[0] as { id: number } | number
    const id = typeof idRow === 'object' && idRow !== null ? (idRow as { id: number }).id : idRow

    const created = await db('nivaro_field_rules').where({ id }).first()
    await logActivity({
      action: 'create',
      user: req.user?.id,
      collection: 'nivaro_field_rules',
      item: String(id),
      req
    })
    return reply.code(201).send({ data: created })
  })

  // PATCH /field-rules/:id — update rule (admin only)
  app.patch<{ Params: { id: string } }>(
    '/:id',
    { preHandler: editRuleById },
    async (req, reply) => {
      const id = Number(req.params.id)
      const existing = await db('nivaro_field_rules').where({ id }).first()
      if (!existing) return reply.code(404).send({ error: 'Not found' })

      const body = req.body as FieldRuleBody
      const patch: Record<string, unknown> = {}

      if (body.trigger_field != null) patch.trigger_field = body.trigger_field
      if (body.trigger_op != null) {
        if (!VALID_OPS.has(body.trigger_op)) {
          return reply.code(400).send({ error: `Invalid trigger_op "${body.trigger_op}"` })
        }
        patch.trigger_op = body.trigger_op
      }
      if ('trigger_value' in body) patch.trigger_value = body.trigger_value ?? null
      if (body.target_field != null) patch.target_field = body.target_field
      if (body.target_type != null) {
        if (!VALID_TARGET_TYPES.has(body.target_type)) {
          return reply.code(400).send({ error: `Invalid target_type "${body.target_type}"` })
        }
        patch.target_type = body.target_type
      }
      if ('target_value' in body) patch.target_value = body.target_value ?? null
      if (body.only_when_empty != null) patch.only_when_empty = body.only_when_empty
      if (body.sort != null) patch.sort = body.sort
      if (body.is_active != null) patch.is_active = body.is_active

      // Clearing target type means no literal value is stored
      const effectiveType = (patch.target_type ?? existing.target_type) as string
      if (effectiveType === 'clear') patch.target_value = null

      // Validate dynamic_config against the effective (patched or existing) target_type.
      // Required+shape-checked for set_lookup/set_from_trigger; forbidden (and cleared) otherwise.
      if (effectiveType === 'set_lookup' || effectiveType === 'set_from_trigger') {
        const effectiveDynamicConfig =
          'dynamic_config' in body ? body.dynamic_config : existing.dynamic_config
        const dynamicConfigError = validateDynamicConfig(effectiveType, effectiveDynamicConfig)
        if (dynamicConfigError) {
          return reply.code(400).send({ error: dynamicConfigError })
        }
        if ('dynamic_config' in body)
          patch.dynamic_config = normalizeDynamicConfig(body.dynamic_config)
      } else {
        patch.dynamic_config = null
      }

      if (Object.keys(patch).length > 0) {
        await db('nivaro_field_rules').where({ id }).update(patch)
      }

      const updated = await db('nivaro_field_rules').where({ id }).first()
      await logActivity({
        action: 'update',
        user: req.user?.id,
        collection: 'nivaro_field_rules',
        item: String(id),
        req
      })
      return reply.send({ data: updated })
    }
  )

  // DELETE /field-rules/:id — delete rule (admin only)
  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: editRuleById },
    async (req, reply) => {
      const id = Number(req.params.id)
      const existing = await db('nivaro_field_rules').where({ id }).first()
      if (!existing) return reply.code(404).send({ error: 'Not found' })

      await db('nivaro_field_rules').where({ id }).delete()
      await logActivity({
        action: 'delete',
        user: req.user?.id,
        collection: 'nivaro_field_rules',
        item: String(id),
        req
      })
      return reply.code(204).send()
    }
  )

  // POST /field-rules/evaluate — evaluate rules for a payload without saving.
  //
  // Two request shapes share this path: the legacy row_rules/data shape (below)
  // used by ItemEditForm's O2M/repeater row cascades, and the newer
  // trigger_field/trigger_value/draft shape used for dynamic (set_lookup /
  // set_from_trigger) cascading auto-fill against stored nivaro_field_rules.
  // The two never overlap on required keys, so dispatch is unambiguous.
  app.post('/evaluate', { preHandler: authenticate }, async (req, reply) => {
    const rawBody = req.body as Record<string, unknown>

    if ('trigger_field' in rawBody || 'draft' in rawBody) {
      const evalBody = rawBody as {
        collection?: string
        trigger_field?: string
        trigger_value?: unknown
        draft?: Record<string, unknown>
      }
      const { collection, trigger_field } = evalBody
      if (!collection || !trigger_field) {
        return reply.code(400).send({ error: 'collection and trigger_field are required' })
      }

      // Registry gate: collection must be a REGISTERED nivaro_collections entry —
      // never db(<caller-string>) against an unregistered table. Mirrors
      // collection-layouts.ts's /active gate (never getCollection's synthetic-
      // collection allowance, which leaves a real-table-without-registry-row hole).
      const registered = await db('nivaro_collections').where({ collection }).first()
      if (!registered) {
        return reply.code(400).send({ error: `Unknown collection "${collection}"` })
      }
      if (!(await can(req.user!, 'read', collection))) {
        return reply.code(403).send({ error: 'Forbidden' })
      }

      const draft = evalBody.draft ?? {}
      const data = await evaluateRulesForTrigger(
        db,
        collection,
        trigger_field,
        evalBody.trigger_value,
        draft,
        req.log,
        { user: req.user!, isAdmin: req.isAdmin, workspaceId: req.workspaceId }
      )
      return reply.send({ data })
    }

    const body = req.body as {
      collection?: string
      data?: Record<string, unknown>
      changed_field?: string
      /** Evaluate only 'lock' rules (row editor open) — no value changes. */
      locks_only?: boolean
      /** Also compute what every rule target WOULD be if it were empty
       *  (`expected`), so the client can label auto vs overridden values and
       *  offer reset-to-auto. Never applied server-side. */
      probe?: boolean
      /** The parent record's collection — lets `$parent.<field>` trigger
       *  values be labelled through the parent's own relations. */
      parent_collection?: string
      /** Run only the rules targeting these fields (reset-to-auto). Those
       *  targets are treated as empty so only_if_empty rules fire. */
      target_fields?: string[]
      parent_context?: Record<string, unknown>
      row_rules?: Array<{
        trigger_field?: string | null
        trigger_fields?: string[] | null
        trigger_related_field?: string | null
        trigger_op?: string
        trigger_value?: string | null
        target_field: string
        target_type: 'set' | 'clear' | 'relation_field' | 'precedence' | 'pick' | 'lock'
        target_value?: string | null
        sources?: Array<{
          source_type: string
          source_field: string
          source_related_field: string
          source_hop?: string
          o2m_collection?: string
          filter_field?: string
          filter_value?: string
          source_one_collection?: string
        }>
        only_if_empty?: boolean
        sort?: number
      }>
    }

    if (!body.collection || !body.data || typeof body.data !== 'object') {
      return reply.code(400).send({ error: 'collection and data are required' })
    }
    if (isSystemCollection(body.collection) && !req.isAdmin) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    if (
      !(await db('nivaro_collections').where({ collection: body.collection }).first('collection'))
    ) {
      return reply.code(400).send({ error: `Unknown collection "${body.collection}"` })
    }
    if (!req.isAdmin && !(await can(req.user!, 'read', body.collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }

    const before = { ...body.data }
    const working = { ...body.data }
    const parentContext = body.parent_context ?? {}
    const locks = new Set<string>()
    const lockReasons = new Map<
      string,
      { field: string | null; related_field: string | null; op: string; value: string | null }
    >()

    let expected: Record<string, unknown> | undefined
    let provenance: Record<string, RuleProvenance> | undefined
    if (Array.isArray(body.row_rules) && body.row_rules.length > 0) {
      // The full evaluator lives in services/field-rules.ts now — createOne
      // runs the same rules for direct API child-row creates, so the logic
      // must not fork between the live-edit path and the write path.
      const rules = body.row_rules as RowRule[]
      const cache = lookupCacheFor(req)
      const startedAt = Date.now()
      const targetFields = Array.isArray(body.target_fields)
        ? body.target_fields.filter((f): f is string => typeof f === 'string')
        : undefined
      if (targetFields?.length) for (const f of targetFields) working[f] = null
      await evaluateRowRules(
        db,
        body.collection,
        working,
        parentContext,
        rules,
        targetFields?.length ? undefined : body.changed_field,
        {
          locks,
          lockReasons,
          locksOnly: body.locks_only === true,
          cache,
          targetFields,
          isAdmin: req.isAdmin === true
        }
      )
      if (body.probe === true) {
        // Second pass over a copy with EVERY rule target cleared: what the
        // rules would produce from scratch for this draft. Shares the cache,
        // so it costs only the queries the first pass didn't already make.
        const probeWorking: Record<string, unknown> = { ...working }
        const targets = [
          ...new Set(rules.filter((r) => r.target_type !== 'lock').map((r) => r.target_field))
        ]
        // Derivable targets are blanked together; seed-only targets are
        // inputs (one seed feeds the next down the chain) and are probed ONE AT A
        // TIME with everything else intact — blanking them all at once would
        // starve the very rules that seed them.
        const seedTargets = [
          ...new Set(
            rules.filter((r) => r.seed_only && r.target_type !== 'lock').map((r) => r.target_field)
          )
        ]
        const derivable = new Set(
          rules.filter((r) => r.target_type !== 'lock' && !r.seed_only).map((r) => r.target_field)
        )
        for (const t of targets)
          if (derivable.has(t) && !seedTargets.includes(t)) probeWorking[t] = null
        const trace: RowRuleTraceEntry[] = []
        await evaluateRowRules(db, body.collection, probeWorking, parentContext, rules, undefined, {
          cache,
          explain: trace
        })
        expected = {}
        for (const t of targets) if (!seedTargets.includes(t)) expected[t] = probeWorking[t] ?? null
        for (const t of seedTargets) {
          const one: Record<string, unknown> = { ...working, [t]: null }
          const seedTrace: RowRuleTraceEntry[] = []
          await evaluateRowRules(db, body.collection, one, parentContext, rules, undefined, {
            cache,
            targetFields: [t],
            explain: seedTrace
          })
          expected[t] = one[t] ?? null
          trace.push(...seedTrace.filter((e) => e.target_field === t))
        }
        provenance = await provenanceFromTrace(trace, expected, {
          childCollection: body.collection,
          parentCollection: body.parent_collection ?? null
        })
      }
      recordRuleEvalSample(body.collection, {
        at: Date.now(),
        ms: Date.now() - startedAt,
        queries: cache.queries,
        rules: rules.length,
        mode: body.locks_only ? 'open' : body.probe ? 'probe' : 'live'
      })
    } else {
      await applyFieldRules(body.collection, working, body.changed_field)
    }

    // Return only the fields that the rules actually changed.
    const updates: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(working)) {
      if (value !== before[key]) updates[key] = value
    }

    return reply.send({
      updates,
      locks: [...locks],
      lock_reasons: Object.fromEntries(lockReasons),
      ...(expected ? { expected } : {}),
      ...(provenance ? { provenance } : {})
    })
  })

  /** Rule health: recent evaluate timings per child collection (this replica). */
  // POST /field-rules/apply — re-run a grid's row rules over every SAVED row
  // of one parent ("Re-run rules on all lines"). A rule edited after the
  // rows were created never touched them; this is the catch-up. mode
  // 'empty-only' fills blanks (only-if-empty semantics for every rule),
  // 'all' treats every rule target as blank first so set rules win over
  // hand-entered values. dry_run (default) previews per-field counts and
  // per-row changes; a real run writes through updateOne so revisions and
  // attribution land like any edit.
  app.post('/apply', { preHandler: authenticate }, async (req, reply) => {
    const body = req.body as {
      collection?: string
      fk_field?: string
      parent_id?: string | number
      parent_context?: Record<string, unknown>
      row_rules?: RowRule[]
      mode?: 'empty-only' | 'all'
      dry_run?: boolean
      row_ids?: Array<string | number>
      /** dry_run: return EVERY row patch (a staged grid queues them all). */
      all_changes?: boolean
      /** Unsaved rows (a new record's lines, staged additions): planned
       *  alongside the saved ones, NEVER written here — the client stages
       *  the returned patches. Each carries the client's own `id`
       *  ("pending:3"). parent_id may be absent when the parent is new. */
      rows?: Array<Record<string, unknown>>
      /** Staged edits on saved rows ({id: patch}) overlaid before planning,
       *  so a re-run sees what the grid shows, not what the DB holds. */
      saved_overrides?: Record<string, Record<string, unknown>>
      /** 'all' mode only: inputs the re-run changes on purpose ({id: patch},
       *  saved ids or "pending:n") — a value no longer offered under the
       *  parent swapped to the parent's default. Overlaid before planning,
       *  merged into the changes (services/row-rules-forced.ts). */
      forced_patches?: Record<string, Record<string, unknown>>
    }
    const { collection, fk_field } = body
    const pendingRows = Array.isArray(body.rows)
      ? body.rows.filter((r) => r && typeof r === 'object').slice(0, 500)
      : []
    if (
      !collection ||
      !fk_field ||
      (body.parent_id == null && pendingRows.length === 0) ||
      !Array.isArray(body.row_rules)
    ) {
      return reply
        .code(400)
        .send({ error: 'collection, fk_field, row_rules and parent_id (or rows) are required' })
    }
    if (
      !/^[A-Za-z0-9_]+$/.test(collection) ||
      !/^[A-Za-z0-9_]+$/.test(fk_field) ||
      collection.startsWith('nivaro_')
    ) {
      return reply.code(400).send({ error: 'Invalid collection or fk_field' })
    }
    const registered = await db('nivaro_collections').where({ collection }).first()
    if (!registered) return reply.code(400).send({ error: `Unknown collection "${collection}"` })
    const dryRun = body.dry_run !== false
    if (!(await can(req.user!, dryRun ? 'read' : 'update', collection))) {
      return reply.code(403).send({ error: 'Forbidden' })
    }
    const mode = body.mode === 'all' ? 'all' : 'empty-only'
    const rules = body.row_rules.filter((r) => r && typeof r.target_field === 'string')
    const targets = new Set(
      rules.filter((r) => r.target_type !== 'lock').map((r) => r.target_field)
    )
    if (targets.size === 0)
      return reply.send({ data: { rows: 0, fields: {}, changes: [], applied: 0, failed: [] } })

    let saved: Array<Record<string, unknown>> = []
    if (body.parent_id != null) {
      if (req.isAdmin) {
        let q = db(collection)
          .where({ [fk_field]: String(body.parent_id) })
          .orderBy('id')
        if (Array.isArray(body.row_ids) && body.row_ids.length)
          q = q.whereIn('id', body.row_ids.map(String))
        saved = (await q.limit(500)) as Array<Record<string, unknown>>
      } else {
        // The saved rows as the caller reads them (row filter, User Scopes,
        // field allow-list) — never a raw read of another parent's lines.
        const filter: Record<string, unknown>[] = [{ [fk_field]: { _eq: String(body.parent_id) } }]
        if (Array.isArray(body.row_ids) && body.row_ids.length)
          filter.push({ id: { _in: body.row_ids.map(String) } })
        const res = await readItems(
          req.user!,
          collection,
          { filter: { _and: filter }, sort: ['id'], limit: 500, count: false },
          undefined,
          req.workspaceId ?? undefined
        ).catch(() => null)
        if (!res) return reply.code(403).send({ error: 'Forbidden' })
        saved = res.data as Array<Record<string, unknown>>
      }
    }
    const overrides = body.saved_overrides ?? {}
    saved = saved.map((r) => ({ ...r, ...(overrides[String(r.id)] ?? {}) }))
    const pendingIds = new Set(pendingRows.map((r) => String(r.id)))
    const judged = [...saved, ...pendingRows]
    let forced: ReturnType<typeof sanitizeForcedPatches> = {}
    if (mode === 'all' && body.forced_patches) {
      const writable = await getAllowedFields(req.user!, 'update', collection)
      // null = no field list on the caller's update policy (every field)
      const all = writable === null || writable.includes('*')
      forced = sanitizeForcedPatches(
        body.forced_patches,
        new Set(judged.map((r) => String(r.id))),
        (f) => !isSecretColumn(f) && (all || !!writable?.includes(f))
      )
    }
    const rows = overlayForced(judged, forced)
    const parentContext = body.parent_context ?? {}
    const cache = lookupCacheFor(req)
    const startedAt = Date.now()
    // One planner shared with the Data Integrity sweep + fixes — the grid's
    // preview and the integrity finding must agree on what the rules derive.
    const plan = await planRowRuleChanges({
      collection,
      rows,
      parentContext,
      rules,
      mode,
      cache
    })
    mergeForcedIntoPlan(plan, forced, new Map(judged.map((r) => [String(r.id), r])))
    const { changes, fields } = plan
    recordRuleEvalSample(collection, {
      at: Date.now(),
      ms: Date.now() - startedAt,
      queries: cache.queries,
      rules: rules.length,
      mode: 'apply'
    })
    if (dryRun) {
      const list = body.all_changes === true ? changes : changes.slice(0, 200)
      return reply.send({
        data: {
          rows: rows.length,
          fields,
          changes: list,
          applied: 0,
          failed: [],
          truncated: list.length < changes.length
        }
      })
    }
    let applied = 0
    const failed: Array<{ id: string; error: string }> = []
    for (const c of changes) {
      // Unsaved rows are the client's to stage — they have no row to write.
      if (pendingIds.has(c.id)) continue
      try {
        // updateOne mutates its payload (computed columns ride along) — hand
        // it a copy so the response still reports the planned patch.
        await updateOne(req.user!, collection, c.id, { ...c.patch }, req)
        applied += 1
      } catch (err) {
        const e = err as { message?: string; code?: string }
        failed.push({
          id: c.id,
          error: e.code ? `${e.code}: ${e.message ?? ''}` : (e.message ?? 'failed')
        })
      }
    }
    if (body.parent_id != null)
      await logActivity({
        action: 'row-rules-apply',
        user: req.user!.id,
        collection,
        item: String(body.parent_id),
        comment: JSON.stringify({
          fk_field,
          mode,
          rows: rows.length,
          applied,
          failed: failed.length,
          fields
        })
      })
    return reply.send({
      data: { rows: rows.length, fields, changes: changes.slice(0, 200), applied, failed }
    })
  })

  app.get('/stats', { preHandler: requireAdmin }, async (_req, reply) => {
    return reply.send({ data: ruleEvalStats() })
  })

  /**
   * Dry-run a grid's row rules against ONE real child record and explain what
   * every rule did — resolved trigger value, fired/skipped and why, the value
   * written, per-rule ms, total queries. Admin-only (Table Editor tester).
   * The rules come from the request (the editor's UNSAVED draft), the record
   * and its parent from the database. Nothing is written.
   */
  app.post('/explain', { preHandler: requireAdmin }, async (req, reply) => {
    const body = req.body as {
      collection?: string
      record_id?: string | number
      parent_collection?: string
      fk_field?: string
      parent_context_fields?: string[]
      row_rules?: RowRule[]
      changed_field?: string
    }
    if (!body.collection || body.record_id == null || !Array.isArray(body.row_rules)) {
      return reply.code(400).send({ error: 'collection, record_id and row_rules are required' })
    }
    if (!/^[A-Za-z0-9_]+$/.test(body.collection) || body.collection.startsWith('nivaro_')) {
      return reply.code(400).send({ error: 'Invalid collection' })
    }
    const record = (await db(body.collection)
      .where({ id: String(body.record_id) })
      .first()) as Record<string, unknown> | undefined
    if (!record) return reply.code(404).send({ error: 'Record not found' })
    const parentContext: Record<string, unknown> = {}
    const wanted = new Set(body.parent_context_fields ?? [])
    for (const rule of body.row_rules) {
      const tf = rule.trigger_field
      if (typeof tf === 'string' && tf.startsWith('$parent.')) wanted.add(tf.slice(8))
    }
    let parentId: unknown = null
    if (
      wanted.size > 0 &&
      body.parent_collection &&
      body.fk_field &&
      /^[A-Za-z0-9_]+$/.test(body.parent_collection) &&
      /^[A-Za-z0-9_]+$/.test(body.fk_field)
    ) {
      parentId = record[body.fk_field]
      if (parentId != null) {
        const parent = (await db(body.parent_collection)
          .where({ id: String(parentId) })
          .first()) as Record<string, unknown> | undefined
        if (parent) for (const f of wanted) parentContext[f] = parent[f] ?? null
      }
    }
    const cache = new RowRuleLookupCache(db)
    const explain: RowRuleTraceEntry[] = []
    const locks = new Set<string>()
    const working = { ...record }
    const startedAt = Date.now()
    await evaluateRowRules(
      db,
      body.collection,
      working,
      parentContext,
      body.row_rules,
      body.changed_field,
      {
        cache,
        explain,
        locks
      }
    )
    const ms = Date.now() - startedAt
    recordRuleEvalSample(body.collection, {
      at: Date.now(),
      ms,
      queries: cache.queries,
      rules: body.row_rules.length,
      mode: 'explain'
    })
    const changes: Record<string, { before: unknown; after: unknown }> = {}
    for (const [k, v] of Object.entries(working)) {
      // String-compare: rule values arrive as strings ('2') against numeric
      // columns (2) and that is not a change the save would make.
      if (String(v ?? '') !== String(record[k] ?? ''))
        changes[k] = { before: record[k] ?? null, after: v ?? null }
    }
    return reply.send({
      data: {
        record_id: String(body.record_id),
        parent_id: parentId == null ? null : String(parentId),
        parent_context: parentContext,
        trace: explain,
        locks: [...locks],
        changes,
        queries: cache.queries,
        ms
      }
    })
  })
}

/** Where a rule-derived value came from, for the grid's "auto" chip: the
 *  rule that wrote it and, for a precedence chain, every source it tried
 *  with the records each one walked — labelled, so the tip can say
 *  "cifa_tasks: CIFA 160573 × project type HQ NFE Projects". */
export interface RuleProvenance {
  rule_index: number
  target_type: string
  trigger_field: string | null
  trigger_value: unknown
  trigger_op: string | null
  trigger_expected: string | null
  trigger_related_field: string | null
  target_value: string | null
  /** The compare value and the row's actual trigger value, as people read
   *  them: a lookup id becomes that row's label ("1" → "Purchase Order
   *  Request"); a comma list labels each member. */
  trigger_expected_label?: string | null
  trigger_value_label?: string | null
  value: unknown
  sources?: Array<
    RowRuleSourceTrace & {
      via_label?: string | null
      matched_label?: string | null
      filter_label?: string | null
    }
  >
}

/** The collection a trigger's value names, so it can be labelled: a
 *  `$parent.<field>` trigger → the parent record's M2O target (the parent
 *  collection comes from the request, else from the child's own FK); a row
 *  field → its M2O target, walked through `trigger_related_field` hops
 *  (`sub_category.__entity__` = the id of the sub_category FK on that record). */
async function triggerTargetCollection(
  childCollection: string,
  parentCollection: string | null,
  triggerField: string,
  relatedField: string | null
): Promise<string | null> {
  const m2oTarget = async (collection: string, field: string): Promise<string | null> => {
    const rel = await db('nivaro_relations')
      .where({ many_collection: collection, many_field: field })
      .whereNull('junction_field')
      .first('one_collection')
      .catch(() => null)
    return rel?.one_collection ? String(rel.one_collection) : null
  }
  let collection: string
  let field: string
  if (triggerField.startsWith('$parent.')) {
    field = triggerField.slice(8)
    let parent = parentCollection
    if (!parent) {
      // The child's FK to its parent: the one O2M-side relation whose target
      // carries a field of that name.
      const rels = (await db('nivaro_relations')
        .where({ many_collection: childCollection })
        .whereNull('junction_field')
        .select('one_collection')
        .catch(() => [])) as Array<{ one_collection: string | null }>
      for (const r of rels) {
        if (r.one_collection && (await m2oTarget(r.one_collection, field))) {
          parent = r.one_collection
          break
        }
      }
    }
    if (!parent) return null
    collection = parent
    if (!relatedField) return m2oTarget(collection, field)
  } else {
    collection = childCollection
    field = triggerField
    if (!relatedField) return m2oTarget(collection, field)
  }
  // Walk the hops: each is an M2O on the current collection; the last
  // segment is either a column (no label) or __entity__/__id__ = the FK id.
  let current = await m2oTarget(collection, field)
  const parts = relatedField.split('.')
  for (let i = 0; i < parts.length - 1 && current; i++) current = await m2oTarget(current, parts[i])
  const last = parts[parts.length - 1]
  if (last === '__entity__' || last === '__id__') return current
  return null
}

async function provenanceFromTrace(
  trace: RowRuleTraceEntry[],
  expected: Record<string, unknown>,
  ctx: { childCollection: string; parentCollection: string | null }
): Promise<Record<string, RuleProvenance>> {
  const out: Record<string, RuleProvenance> = {}
  // The LAST rule that wrote a target on the from-scratch pass is the one
  // whose value the target holds — later rules read earlier writes.
  for (const e of trace) {
    if (e.outcome !== 'wrote' || e.target_type === 'lock') continue
    if (!(e.target_field in expected)) continue
    out[e.target_field] = {
      rule_index: e.index,
      target_type: e.target_type,
      trigger_field: e.trigger_field,
      trigger_value: e.trigger_value,
      trigger_op: e.trigger_op ?? null,
      trigger_expected: e.trigger_expected ?? null,
      trigger_related_field: e.trigger_related_field ?? null,
      target_value: e.target_value ?? null,
      value: e.value ?? null,
      ...(e.sources ? { sources: e.sources.map((x) => ({ ...x })) } : {})
    }
  }
  // Labels for every record a source walked, one getLabels per collection.
  const wanted = new Map<string, Set<string>>()
  const want = (ref: { collection: string; id: string } | null | undefined) => {
    if (!ref) return
    if (!wanted.has(ref.collection)) wanted.set(ref.collection, new Set())
    wanted.get(ref.collection)!.add(String(ref.id))
  }
  const filterRefs = new Map<string, { collection: string; id: string }>()
  for (const p of Object.values(out)) {
    for (const src of p.sources ?? []) {
      want(src.via)
      want(src.matched)
      // A filter on a lookup table's FK column ("project_type = 35") names a
      // record too — label it through that column's relation.
      if (src.o2m_collection && src.filter_field && src.filter_value) {
        const rel = await db('nivaro_relations')
          .where({ many_collection: src.o2m_collection, many_field: src.filter_field })
          .whereNull('junction_field')
          .first('one_collection')
          .catch(() => null)
        if (rel?.one_collection) {
          const ref = { collection: String(rel.one_collection), id: String(src.filter_value) }
          filterRefs.set(`${src.o2m_collection}.${src.filter_field}=${src.filter_value}`, ref)
          want(ref)
        }
      }
    }
  }
  // Trigger values: the compare value from the rule and the row's actual.
  const triggerTargets = new Map<string, string | null>()
  for (const p of Object.values(out)) {
    if (!p.trigger_field) continue
    const key = `${p.trigger_field}|${p.trigger_related_field ?? ''}`
    if (!triggerTargets.has(key)) {
      triggerTargets.set(
        key,
        await triggerTargetCollection(
          ctx.childCollection,
          ctx.parentCollection,
          p.trigger_field,
          p.trigger_related_field
        ).catch(() => null)
      )
    }
    const target = triggerTargets.get(key)
    if (!target) continue
    for (const v of [p.trigger_expected, p.trigger_value]) {
      if (v == null || v === '') continue
      for (const one of String(v).split(','))
        if (one.trim()) want({ collection: target, id: one.trim() })
    }
  }
  if (wanted.size === 0) return out
  const labels = await getLabels(wanted).catch(() => ({}) as Record<string, string>)
  const labelOf = (ref: { collection: string; id: string } | null | undefined) =>
    ref ? (labels[`${ref.collection}:${ref.id}`] ?? null) : null
  for (const p of Object.values(out)) {
    if (!p.trigger_field) continue
    const target = triggerTargets.get(`${p.trigger_field}|${p.trigger_related_field ?? ''}`)
    if (!target) continue
    const lab = (v: unknown) =>
      v == null || v === ''
        ? null
        : String(v)
            .split(',')
            .map((one) => labelOf({ collection: target, id: one.trim() }) ?? one.trim())
            .join(', ')
    p.trigger_expected_label = lab(p.trigger_expected)
    p.trigger_value_label = lab(p.trigger_value)
  }
  for (const p of Object.values(out)) {
    for (const src of p.sources ?? []) {
      src.via_label = labelOf(src.via)
      src.matched_label = labelOf(src.matched)
      const fr =
        src.o2m_collection && src.filter_field
          ? filterRefs.get(`${src.o2m_collection}.${src.filter_field}=${src.filter_value}`)
          : undefined
      src.filter_label = labelOf(fr)
    }
  }
  return out
}
