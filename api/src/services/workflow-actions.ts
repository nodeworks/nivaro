import { createHash } from 'node:crypto'
import { db } from '../db/index.js'
import {
  type ActionWritePath,
  actionWriteReason,
  actionWriter,
  createAsAction,
  updateAsAction
} from './action-writes.js'
import { logActivity } from './activity.js'
import {
  applyScrub,
  bodySecretNames,
  protectTemplatePlaceholders,
  scrubbedBodyMessage,
  scrubbedExcerpt,
  secretPathsOf,
  secretsForScrub
} from './body-secrets.js'
import { chainFields } from './chain-columns.js'
import { tagRows } from './context-rows.js'
import { selectInChunks, whereInList } from './db-batch.js'
import { changeSignature, type PushWhen, payloadSignature, shouldPush } from './erp-push-gate.js'
import { requesterInsertFields } from './erp-requester-columns.js'
import {
  groupSplitRows,
  junctionKeys,
  type SplitDef,
  splitDefOf,
  splitSuffix
} from './erp-split.js'
import type { RequestedVia } from './erp-submission-status.js'
import {
  answerByFor,
  erpActionTimeoutMs,
  SENDING_STATUS,
  unansweredHold
} from './erp-unanswered.js'
import { callExternalApi } from './external-apis.js'
import {
  type ObligationTrigger,
  openObligationForTrigger,
  resolveObligation,
  skipReason
} from './integration-obligations.js'
import { linkExists } from './junction-links.js'
import { m2aReadCollection, parseAllowedList } from './m2a-expand.js'
import {
  addCalendarDays,
  calendarDay,
  payloadLiquid,
  registerPayloadFilters
} from './payload-filters.js'
import {
  PayloadTemplateError,
  publishedTemplateInfo,
  registeredDef,
  renderPayloadTemplate
} from './payload-templates/index.js'
import { announceRawWrites } from './raw-write-announcer.js'
import { announceRecordAspect } from './record-events.js'
import { queueForeignAspect } from './related-announce.js'
import { type ConditionRule, evalConditionRule } from './workflow-conditions.js'

// ─── Transition actions ──────────────────────────────────────────────────────
// nivaro_workflow_transitions.actions is a JSON array executed AFTER a
// transition lands (manual or auto). Currently supported type:
//
//   {
//     "type": "erp_submit",
//     "external_api": <id | name>,          // nivaro external API config
//     "endpoint_path": "/customers/x/orders",
//     "guard": [ {field, op, value}, ... ], // condition rules on the record; all must pass or the action is skipped
//     "context": {                           // extra template context: one filtered list query per key
//       "lines": { "collection": "order_lines", "filter": { "order": "$id" }, "limit": 500 }
//     },
//     "payload_template": "{ ...liquid producing JSON... }",
//     "payload_template_key": "mwf-workflow-status",  // a saved payload template; wins over payload_template
//     "on_success": { "set": { "order_number": "{{ response.salesOrderNumber }}" } },
//     "on_failure": { "set": { "erp_status": "error" } }
//   }
//
// Actions run sequentially; each template renders with
//   { record, context.<key>, state, responses (prior actions), response (last) }.
// Every attempt is logged to nivaro_erp_submissions (status + payload + error)
// so the /erp-submissions retry/inspect UI covers these automatically.
// Failures never block the transition — they surface via the submission row.
//
// Liquid filters added for scheduling-style payloads:
//   add_days: N            — date + N days
//   iso_date               — format as yyyy-MM-dd
//   at_least_days_out: N   — max(date, today + N days)
//   next_open_day          — skip weekends and nivaro_blackout_dates forward
//   pad_start: N, 'c'      — left-pad to N chars with 'c' (default '0')

export interface ContextQueryDef {
  collection: string
  filter?: Record<string, unknown>
  /** Restrict rows to those with a matching junction row — expresses
   *  "lines whose <m2m alias> includes X" (e.g. materials whose warehouses
   *  junction carries a specific warehouse id). */
  junction_filter?: { junction: string; fk_to_row: string; field: string; value: unknown }
  limit?: number
  /** Per-row M2O expansion: fk column → {collection, fields, expand?}; merged as <fk>_data.
   *  A nested `expand` expands the related rows the same way (at most 3 levels deep). */
  expand?: Record<string, ContextExpandDef>
  /** Order rows: column name, '-' prefix for desc (e.g. '-id' = newest first). */
  sort?: string
}

/** One M2O expansion of a context row: the related row's `fields` land on `<fk>_data`. */
export interface ContextExpandDef {
  collection: string
  fields: string[]
  /** The related rows' own M2O expansions (their fk columns are read even if not listed). */
  expand?: Record<string, ContextExpandDef>
  /** The related collection's column the fk value is matched on (default `id`). Lets a row reach
   *  a one-to-one side table keyed by it, e.g. `{ id: { collection: 'user_fusion_emails', match:
   *  'user', fields: ['fusion_email'] } }` on a nivaro_users row lands that person's row on
   *  `id_data`. The first matching row (lowest id) wins. */
  match?: string
}

/** How deep nested `expand`s go (the payload-template hop loader stops at the same depth). */
export const MAX_EXPAND_DEPTH = 3

/** One child-row writeback (on_success_children / on_failure_children). */
export interface ChildWriteback {
  collection: string
  fk_field: string
  field: string
  value_template: string
  /** Only rows whose field is still null (default true). */
  only_empty?: boolean
  /** A template that renders empty writes NULL instead of being skipped —
   *  for clearing a stale error once a later submit succeeds. */
  clear_when_empty?: boolean
  junction_filter?: { junction: string; fk_to_row: string; field: string; value: unknown }
}

export interface TransitionActionDef {
  type: string
  external_api: number | string
  endpoint_path: string
  method?: string
  guard?: ConditionRule[]
  context?: Record<string, ContextQueryDef>
  payload_template: string
  /** A saved payload template (services/payload-templates) — wins over the inline
   *  `payload_template`. Its `lookups` (context query defs) join `context`; the
   *  action's own keys win. */
  payload_template_key?: string
  on_success?: { set?: Record<string, string> }
  /** Child-row writebacks applied after a successful call — e.g. autofill each
   *  submitted line's order id from the returned order number. `only_empty`
   *  updates only rows where the target field is still null (user-entered
   *  values are never overwritten); `junction_filter` narrows to rows with a
   *  matching junction row (same shape as context junction_filter). */
  on_success_children?: ChildWriteback[]
  on_failure?: { set?: Record<string, string> }
  /** Child-row writebacks applied after a FAILED call (or a payload that
   *  would not render) — e.g. mark each submitted line `error` with the
   *  partner's message. Same shape as on_success_children; `error` is in
   *  scope. Usually `only_empty: false`, since a status is overwritten. */
  on_failure_children?: ChildWriteback[]
  /** Detect 200-with-error-body responses (some ERPs do this) — when a `when`
   *  rule matches, the submission records as FAILED with the mined message
   *  even though the HTTP status was 2xx. See ResponseErrorConfig. */
  response_error?: ResponseErrorConfig
  response_success?: ResponseSuccessConfig
  /** Blocking actions run BEFORE the transition mutation; a failure ABORTS
   *  the transition (422 to the caller) instead of landing the new state —
   *  e.g. an order submission whose order number the next state requires. */
  blocking?: boolean
  /** Skip the action silently when this context key resolved to zero rows —
   *  for pushes that only apply when a related record exists (e.g. an external link row). */
  skip_when_empty?: string
  /** Skip silently unless AT LEAST ONE dotted ref resolves non-empty — refs
   *  walk {record, context} (e.g. ['context.ext_link.0.ext_id', 'record.ext_id']
   *  = "has an external id from either source"). OR-semantics counterpart to guard's
   *  AND rules. */
  skip_unless_any?: string[]
  /** When to push at all — see services/erp-push-gate.ts. Absent = every
   *  transition, which is how this behaved before the option existed. */
  push_when?: PushWhen
  /** One push per group of a context list (services/erp-split.ts) — e.g. an inventory request
   *  whose lines come from two warehouses is two orders. `split` is in the template scope:
   *  {key, index, count, suffix, responses}. */
  split?: SplitDef
  // create_record type only:
  target_collection?: string
  skip_if_exists?: { match_field: string; value_template: string }
  link_field?: string
  /** Also write a nivaro_record_links row source → created record (skipped
   *  when the same link already exists), so the pair shows under Related
   *  Records on both sides. link_type must be one of routes/record-links
   *  LINK_TYPES; defaults to 'relates to'. */
  record_link?: { link_type?: string; note?: string }
  m2m?: Record<
    string,
    {
      junction_collection: string
      parent_field: string
      related_field: string
      values_template: string
    }
  >
}

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const engine = payloadLiquid()

export { addCalendarDays, calendarDay, registerPayloadFilters }

export function parseActions(raw: string | null | undefined): TransitionActionDef[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as TransitionActionDef[]) : []
  } catch {
    return []
  }
}

/**
 * Pick a single action off a transition's `actions` JSON for a targeted
 * re-run (the Integrations console "resend this push" affordance) — only a
 * push (`erp_submit`) may be re-run this way; `create_record` mutates other
 * collections and re-running it on demand would duplicate those rows.
 */
export function pickRerunAction(
  actionsJson: string | null,
  index: number
): { ok: true; action: { type: string } & Record<string, unknown> } | { ok: false; error: string } {
  const all = parseActions(actionsJson) as unknown as Array<
    { type: string } & Record<string, unknown>
  >
  const a = Number.isInteger(index) ? all[index] : undefined
  if (!a) return { ok: false, error: 'No action at that position' }
  if (a.type !== 'erp_submit')
    return { ok: false, error: 'Only push (erp_submit) actions can be re-run' }
  return { ok: true, action: a }
}

/**
 * Shape-level validation for the rerun route's body — pure, so it's unit
 * testable without a request/reply. `pickRerunAction` still owns the
 * SEMANTIC checks (is this index in range, is it a push action) once the
 * transition's actions are known; this only rejects a malformed body before
 * any of that lookup work happens.
 */
export function validateRerunBody(
  body: { transition_id?: unknown; action_index?: unknown } | null | undefined
): { ok: true; transitionId: string; actionIndex: number } | { ok: false; error: string } {
  const transitionId = body?.transition_id
  if (typeof transitionId !== 'string' || transitionId.trim() === '') {
    return { ok: false, error: 'transition_id is required' }
  }
  const actionIndex = body?.action_index
  if (typeof actionIndex !== 'number' || !Number.isInteger(actionIndex)) {
    return { ok: false, error: 'action_index must be an integer' }
  }
  return { ok: true, transitionId, actionIndex }
}

// nivaro_users is the ONLY system collection (nivaro_* / directus_*) reachable
// from context queries — submissions routinely need requester/contact emails.
// Fields are always an explicit identifier-checked list, never *.
const CONTEXT_SAFE_SYSTEM = new Set(['nivaro_users'])
function collectionAllowed(name: string | undefined): name is string {
  if (!name || !IDENTIFIER_RE.test(name)) return false
  return !/^(nivaro|directus)_/i.test(name) || CONTEXT_SAFE_SYSTEM.has(name)
}

/** The discriminator column + allowed list when `junction.itemCol` is an M2A item column. */
async function m2aItemLeg(
  junction: string,
  itemCol: string
): Promise<{ discriminator: string; allowed: string[] } | null> {
  const leg = (await db('nivaro_relations')
    .where({ many_collection: junction, many_field: itemCol })
    .whereNotNull('one_collection_field')
    .first('one_collection_field', 'one_allowed_collections')) as
    | { one_collection_field: string | null; one_allowed_collections: unknown }
    | undefined
  const discriminator = leg?.one_collection_field
  if (!discriminator || !IDENTIFIER_RE.test(discriminator)) return null
  return { discriminator, allowed: parseAllowedList(leg?.one_allowed_collections) }
}

/**
 * Pure: which collection each context row's item is read from. Without an M2A
 * leg every row reads from the configured collection; with one, the row's
 * discriminator decides (legacy `directus_users` = the people table, which is
 * what the configured collection names); a row whose discriminator is not
 * allowed is left out (its <fk>_data stays null).
 */
export function groupM2aRows<R extends Record<string, unknown>>(
  rows: R[],
  fk: string,
  configured: string,
  m2a: { discriminator: string; allowed: string[] } | null
): Map<string, R[]> {
  const out = new Map<string, R[]>()
  for (const r of rows) {
    if (r[fk] == null) continue
    let target: string | null = configured
    if (m2a) {
      const read = m2aReadCollection(r[m2a.discriminator], m2a.allowed)
      target = read === 'nivaro_users' ? configured : read
    }
    if (!target) continue
    out.set(target, [...(out.get(target) ?? []), r])
  }
  return out
}

/** The asked-for fields a table actually has (an M2A target may lack some). */
async function existingColumns(table: string, fields: string[]): Promise<string[]> {
  const info = (await db(table).columnInfo()) as Record<string, unknown>
  const have = new Set(Object.keys(info ?? {}).map((c) => c.toLowerCase()))
  return fields.filter((f) => have.has(f.toLowerCase()))
}

/** The action `context` lookups for one record (also used by payload template previews). */
export async function buildContext(
  defs: TransitionActionDef['context'],
  itemId: string,
  record: Record<string, unknown>,
  userId?: string | null
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [key, cfg] of Object.entries(defs ?? {})) {
    if (!collectionAllowed(cfg?.collection)) continue
    try {
      let q = db(cfg.collection)
      for (const [f, v] of Object.entries(cfg.filter ?? {})) {
        if (!IDENTIFIER_RE.test(f)) continue
        let resolved: unknown = v
        if (v === '$id') resolved = itemId
        // '$user' = the ACTING user (null on auto transitions) — lets payloads
        // fall back to whoever clicked the button when the record has no creator.
        else if (v === '$user') resolved = userId ?? null
        else if (typeof v === 'string' && v.startsWith('$record.')) {
          resolved = record[v.slice('$record.'.length)] ?? null
        }
        if (resolved === null || resolved === undefined) {
          q = q.whereNull(f)
        } else {
          q = q.where(f, resolved as never)
        }
      }
      const jf = cfg.junction_filter
      if (
        jf &&
        collectionAllowed(jf.junction) &&
        IDENTIFIER_RE.test(jf.fk_to_row ?? '') &&
        IDENTIFIER_RE.test(jf.field ?? '')
      ) {
        q = q.whereIn(
          'id',
          db(jf.junction)
            .select(jf.fk_to_row)
            .where(jf.field, jf.value as never)
        )
      }
      if (cfg.sort) {
        const desc = cfg.sort.startsWith('-')
        const col = desc ? cfg.sort.slice(1) : cfg.sort
        if (IDENTIFIER_RE.test(col)) q = q.orderBy(col, desc ? 'desc' : 'asc')
      }
      const rows = (await q.limit(Math.min(Number(cfg.limit ?? 500), 2000))) as Array<
        Record<string, unknown>
      >
      tagRows(rows, cfg.collection, false)
      await expandContextRows(cfg, rows)
      out[key] = rows
    } catch {
      out[key] = []
    }
  }
  return out
}

/**
 * Batched M2O expansion of context rows (in place): each configured fk column gains a
 * <fk>_data object. When the queried table is an M2A junction and the fk is its item column,
 * each row is read from the collection its discriminator names (a ship-to contact is a person
 * OR an external email): reading every row from the one configured collection left external
 * emails empty, and the partner refused the deployment request ("Contact email is required").
 * One read per target for ALL the rows given — the ready-to-send batch passes many records'.
 */
async function expandContextRows(
  cfg: Pick<ContextQueryDef, 'collection' | 'expand'>,
  rows: Array<Record<string, unknown>>,
  depth = 1
): Promise<void> {
  for (const [fk, exp] of Object.entries(cfg.expand ?? {})) {
    if (!IDENTIFIER_RE.test(fk) || !collectionAllowed(exp?.collection)) continue
    const listed = (exp.fields ?? []).filter((f) => IDENTIFIER_RE.test(f))
    if (listed.length === 0) continue
    // A nested expand reads its fk columns on the related rows (deduped, case-insensitively).
    const nested =
      depth < MAX_EXPAND_DEPTH && exp.expand && typeof exp.expand === 'object' ? exp.expand : null
    const fields = [...listed]
    for (const nfk of Object.keys(nested ?? {}))
      if (IDENTIFIER_RE.test(nfk) && !fields.some((f) => f.toLowerCase() === nfk.toLowerCase()))
        fields.push(nfk)
    if (!rows.some((r) => r[fk] != null)) continue
    try {
      const m2a = await m2aItemLeg(cfg.collection, fk)
      const groups = groupM2aRows(rows, fk, exp.collection, m2a)
      for (const r of rows) r[`${fk}_data`] = null
      for (const [target, members] of groups) {
        if (!collectionAllowed(target)) continue
        const cols = target === exp.collection ? fields : await existingColumns(target, fields)
        if (cols.length === 0) continue
        // `match` only on the plain (non-M2A) target: an M2A item column always names the id.
        const on = matchColumn(target === exp.collection ? exp.match : undefined)
        const ids = [...new Set(members.map((r) => r[fk]))]
        // Never name a column twice in one select (tedious answers an array for it).
        const picked = ['id', ...(on === 'id' ? [] : [on]), ...cols].filter(
          (c, i, all) => all.findIndex((x) => x.toLowerCase() === c.toLowerCase()) === i
        )
        // Chunked: the batch path expands many records' rows at once (2,100-parameter cap).
        const related = (await selectInChunks(ids as Array<string | number>, 1000, (chunk) =>
          (on === 'id'
            ? whereInList(db(target), 'id', chunk)
            : whereInList(db(target), on, chunk).orderBy('id')
          ).select(picked)
        )) as Array<Record<string, unknown>>
        tagRows(related, target, true)
        if (nested)
          await expandContextRows({ collection: target, expand: nested }, related, depth + 1)
        const byKey = new Map<string, Record<string, unknown>>()
        for (const x of related) {
          const k = String(x[on]).toUpperCase()
          if (!byKey.has(k)) byKey.set(k, x)
        }
        for (const r of members) r[`${fk}_data`] = byKey.get(String(r[fk]).toUpperCase()) ?? null
      }
    } catch {
      /* expansion is best-effort */
    }
  }
}

/** The related column an expansion matches its fk on: `match` when it is a plain identifier,
 *  else `id`. */
export function matchColumn(match: unknown): string {
  return typeof match === 'string' && IDENTIFIER_RE.test(match) ? match : 'id'
}

type ContextBatchKey = { column: string; from: '$id' | { field: string } }

/** The one filter that differs per record — `$id` or `$record.<field>` — when a context def can
 *  be read for many records in one statement (every other filter a constant or `$user`, a
 *  junction filter allowed). Null when there is none (the same rows for every record) or two. */
export function batchableContextKey(cfg: ContextQueryDef | undefined): ContextBatchKey | null {
  if (!cfg || !collectionAllowed(cfg.collection)) return null
  let key: ContextBatchKey | null = null
  for (const [f, v] of Object.entries(cfg.filter ?? {})) {
    if (!IDENTIFIER_RE.test(f)) continue
    let next: ContextBatchKey | null = null
    if (v === '$id') next = { column: f, from: '$id' }
    else if (typeof v === 'string' && v.startsWith('$record.'))
      next = { column: f, from: { field: v.slice('$record.'.length) } }
    if (!next) continue
    if (key) return null
    key = next
  }
  return key
}

/** How many filters of a def differ per record (`$id` / `$record.<field>`). */
const perRecordFilters = (cfg: ContextQueryDef) =>
  Object.entries(cfg.filter ?? {}).filter(
    ([f, v]) =>
      IDENTIFIER_RE.test(f) && (v === '$id' || (typeof v === 'string' && v.startsWith('$record.')))
  ).length

/**
 * buildContext for many records of one collection (the ready-to-send board): each def whose only
 * per-record filter is `$id` or one `$record.<field>` is ONE statement for every record — capped
 * per value in SQL (ROW_NUMBER over that column, the def's own sort and limit) — and one
 * expansion over all of the rows. Records whose value is empty (and defs with no per-record
 * filter) share one read. Two per-record filters, or a failed statement, fall back to the
 * per-record read. Same rows per record as buildContext.
 */
export async function buildContextBatch(
  defs: TransitionActionDef['context'],
  items: Array<{ item: string; record: Record<string, unknown> }>,
  userId?: string | null
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>()
  for (const it of items) out.set(String(it.item), {})
  const assign = (it: { item: string }, key: string, rows: unknown) => {
    const ctx = out.get(String(it.item))
    if (ctx) ctx[key] = rows
  }
  const perRecord = async (key: string, cfg: ContextQueryDef) => {
    for (const it of items) {
      const one = await buildContext({ [key]: cfg }, it.item, it.record, userId)
      assign(it, key, one[key] ?? [])
    }
  }
  for (const [key, cfg] of Object.entries(defs ?? {})) {
    if (!collectionAllowed(cfg?.collection) || items.length === 0) continue
    const by = batchableContextKey(cfg)
    if (!by && perRecordFilters(cfg) > 0) {
      await perRecord(key, cfg)
      continue
    }
    try {
      const keyValueOf = (it: { item: string; record: Record<string, unknown> }): unknown =>
        !by ? null : by.from === '$id' ? it.item : (it.record[by.from.field] ?? null)
      // No per-record filter, or an empty value: the same rows for each such record, read once.
      const same = items.filter((it) => keyValueOf(it) == null)
      if (same.length > 0) {
        const one = await buildContext({ [key]: cfg }, same[0].item, same[0].record, userId)
        for (const it of same) assign(it, key, one[key] ?? [])
      }
      const keyed = items.filter((it) => keyValueOf(it) != null)
      if (!by || keyed.length === 0) continue
      const values = [
        ...new Map(
          keyed.map((it) => [String(keyValueOf(it)).toUpperCase(), keyValueOf(it)])
        ).values()
      ] as Array<string | number>
      const limit = Math.min(Number(cfg.limit ?? 500), 2000)
      const desc = !!cfg.sort?.startsWith('-')
      const sortCol = cfg.sort ? (desc ? cfg.sort.slice(1) : cfg.sort) : ''
      const sorted = IDENTIFIER_RE.test(sortCol)
      const order = sorted ? `?? ${desc ? 'DESC' : 'ASC'}` : '(SELECT NULL)'
      let inner = db(cfg.collection).select(
        `${cfg.collection}.*`,
        db.raw(
          `ROW_NUMBER() OVER (PARTITION BY ?? ORDER BY ${order}) AS __nvr_rn`,
          sorted ? [by.column, sortCol] : [by.column]
        )
      )
      for (const [f, v] of Object.entries(cfg.filter ?? {})) {
        if (!IDENTIFIER_RE.test(f) || f === by.column) continue
        const resolved = v === '$user' ? (userId ?? null) : v
        inner =
          resolved === null || resolved === undefined
            ? inner.whereNull(f)
            : inner.where(f, resolved as never)
      }
      const jf = cfg.junction_filter
      if (
        jf &&
        collectionAllowed(jf.junction) &&
        IDENTIFIER_RE.test(jf.fk_to_row ?? '') &&
        IDENTIFIER_RE.test(jf.field ?? '')
      ) {
        inner = inner.whereIn(
          'id',
          db(jf.junction)
            .select(jf.fk_to_row)
            .where(jf.field, jf.value as never)
        )
      }
      inner = whereInList(inner, by.column, values)
      const rows = (await db
        .select('*')
        .from(inner.as('nvr_ctx'))
        .where('__nvr_rn', '<=', limit)
        .orderBy('__nvr_rn')) as Array<Record<string, unknown>>
      for (const r of rows) delete r.__nvr_rn
      tagRows(rows, cfg.collection, false)
      await expandContextRows(cfg, rows)
      const byValue = new Map<string, Array<Record<string, unknown>>>()
      for (const r of rows) {
        const k = String(r[by.column] ?? '').toUpperCase()
        const list = byValue.get(k)
        if (list) list.push(r)
        else byValue.set(k, [r])
      }
      for (const it of keyed)
        assign(it, key, byValue.get(String(keyValueOf(it)).toUpperCase()) ?? [])
    } catch {
      await perRecord(key, cfg)
    }
  }
  return out
}

/** Who an action's writes run as, and the reason they carry (#818). The
 *  writer is resolved once per action run, on first use. */
interface ActionWriteCtx {
  writer: () => Promise<import('../types.js').User | null>
  reason: string
}

function actionWriteCtx(userId: string | null, label: string | null | undefined): ActionWriteCtx {
  let pending: Promise<import('../types.js').User | null> | null = null
  return {
    writer: () => {
      pending ??= actionWriter(userId).catch(() => null)
      return pending
    },
    reason: actionWriteReason(label)
  }
}

/**
 * on_success / on_failure: render the `set` templates and write them onto the
 * transitioning record through the items service (raw fallback — see
 * services/action-writes.ts). The write's own after-hooks would re-run the
 * record's auto transitions mid-transition; applyTransition holds the record
 * "in flight" (workflow-transitions.ts) so that re-entry is skipped, and the
 * caller re-evaluates auto transitions once the transition has landed. Never
 * throws — an on_failure writeback must land even when the action failed.
 */
async function applyWriteback(
  collection: string,
  itemId: string,
  set: Record<string, string> | undefined,
  scope: Record<string, unknown>,
  w: ActionWriteCtx
): Promise<ActionWritePath | null> {
  if (!set) return null
  const patch: Record<string, unknown> = {}
  for (const [field, template] of Object.entries(set)) {
    if (!IDENTIFIER_RE.test(field)) continue
    try {
      const rendered = (await engine.parseAndRender(String(template), scope)).trim()
      patch[field] = rendered === '' ? null : rendered
    } catch {
      /* skip unrenderable */
    }
  }
  if (Object.keys(patch).length === 0) return null
  return updateAsAction(await w.writer(), collection, itemId, patch, w.reason)
}

export async function resolveExternalApiId(ref: number | string): Promise<number | null> {
  if (typeof ref === 'number') return ref
  if (/^\d+$/.test(ref)) return Number(ref)
  try {
    const row = (await db('nivaro_external_apis').where({ name: ref }).first()) as
      | { id: number }
      | undefined
    return row?.id ?? null
  } catch {
    return null
  }
}

// ─── Payload body (inline Liquid or a saved payload template) ──────────────────

/** The saved payload template an action names, or null (blank / not a string = none). */
/**
 * The push key of a transition's erp_submit action (erp-unanswered.ts pushKeyOf): its saved
 * payload template, else its inline template's hash. Two actions with the same body source are
 * the same push; a different push to the same endpoint never holds it.
 */
export function transitionPushKey(action: Partial<TransitionActionDef>): string {
  const key = templateKeyOf(action)
  if (key) return `template:${key}`
  return `inline:${createHash('sha1')
    .update(String(action.payload_template ?? ''))
    .digest('hex')
    .slice(0, 16)}`
}

export function templateKeyOf(action: Partial<TransitionActionDef>): string | null {
  const k = action.payload_template_key
  return typeof k === 'string' && k.trim() !== '' ? k.trim() : null
}

/** True when the action can produce a body at all (the `not_configured` gate). */
const hasPayload = (action: Partial<TransitionActionDef>): boolean =>
  templateKeyOf(action) != null || !!action.payload_template

/** The action field that keeps it from producing a push, or null. `apiId` = the resolved external
 *  API (null = did not resolve); omitted, the action's own `external_api` is judged. */
export function notConfiguredField(
  action: Partial<TransitionActionDef>,
  apiId?: number | null
): 'external_api' | 'endpoint_path' | 'payload_template' | null {
  if (apiId === undefined ? !action.external_api : !apiId) return 'external_api'
  if (!action.endpoint_path) return 'endpoint_path'
  if (!hasPayload(action)) return 'payload_template'
  return null
}

/** The first guard rule the record fails (every rule must pass), or undefined. */
function failedGuardRule(
  action: Partial<TransitionActionDef>,
  record: Record<string, unknown>
): ConditionRule | undefined {
  const guard = Array.isArray(action.guard) ? action.guard : []
  return guard.find((r) => !evalConditionRule(r, record))
}

export type ErpActionGateKind = 'not_configured' | 'skip_when_empty' | 'skip_unless_any' | 'guard'

export interface ErpActionGateResult {
  kind: ErpActionGateKind
  /** Exactly the text the push records (skipReason). */
  reason: string
  /** kind 'guard': the rule that failed. */
  rule?: ConditionRule
}

/**
 * Why an erp_submit action would not push for this record, in the order the push checks:
 * not_configured, skip_when_empty, skip_unless_any, guard. Null = every gate passes. The push,
 * the preview and anything else that predicts a push use this one function so they cannot
 * drift. What each outcome does to the obligation ledger is the push's business:
 * skip_when_empty / skip_unless_any mean "not for this record" (nothing opened);
 * not_configured and guard are recorded refusals.
 */
export function erpActionGateDetail(
  action: Partial<TransitionActionDef>,
  record: Record<string, unknown>,
  context: Record<string, unknown>,
  opts: { apiId?: number | null } = {}
): ErpActionGateResult | null {
  const missing = notConfiguredField(action, opts.apiId)
  if (missing) return { kind: 'not_configured', reason: skipReason('not_configured', missing) }
  if (action.skip_when_empty) {
    const gate = context[action.skip_when_empty]
    if (gate == null || (Array.isArray(gate) && gate.length === 0)) {
      return {
        kind: 'skip_when_empty',
        reason: skipReason('skip_when_empty', action.skip_when_empty)
      }
    }
  }
  if (Array.isArray(action.skip_unless_any) && action.skip_unless_any.length > 0) {
    const walk = (ref: string): unknown => {
      let cur: unknown = { record, context }
      for (const seg of ref.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined
        cur = (cur as Record<string, unknown>)[seg]
      }
      return cur
    }
    const anySet = action.skip_unless_any.some((ref) => {
      const v = walk(ref)
      return v != null && String(v).trim() !== ''
    })
    if (!anySet) {
      return {
        kind: 'skip_unless_any',
        reason: skipReason('skip_unless_any', action.skip_unless_any.join(', '))
      }
    }
  }
  const rule = failedGuardRule(action, record)
  if (rule) {
    return {
      kind: 'guard',
      reason: skipReason(
        'guard',
        `${rule.field} ${rule.op ?? 'eq'} ${JSON.stringify(rule.value ?? null)}`
      ),
      rule
    }
  }
  return null
}

/** erpActionGateDetail's reason text, or null when the action would push. */
export function erpActionGate(
  action: Partial<TransitionActionDef>,
  record: Record<string, unknown>,
  context: Record<string, unknown>,
  opts: { apiId?: number | null } = {}
): string | null {
  return erpActionGateDetail(action, record, context, opts)?.reason ?? null
}

/** The person performing a transition, for the `acting_user.*` values a payload can carry; null
 *  when there is none (automatic transitions) or the row cannot be read. Exported so a template
 *  preview builds the exact value a push would (services/payload-templates/queries.ts). */
export async function actingUser(
  userId: string | null | undefined
): Promise<Record<string, unknown> | null> {
  if (!userId) return null
  try {
    const u = (await db('nivaro_users')
      .where({ id: userId })
      .first('id', 'email', 'first_name', 'last_name', 'employee_id')) as
      | Record<string, unknown>
      | undefined
    if (!u) return null
    const name = [u.first_name, u.last_name].filter((x) => x != null && x !== '').join(' ')
    return {
      id: u.id ?? userId,
      email: u.email ?? null,
      first_name: u.first_name ?? null,
      last_name: u.last_name ?? null,
      name: name || null,
      employee_id: u.employee_id ?? null
    }
  } catch {
    return null
  }
}

/** What the action path needs from a referenced template: its lookups and its external API. */
type TemplateInfo = { lookups: Record<string, unknown> | null; external_api: string | null }

/**
 * A push reads only what is PUBLISHED: the template row's published lookups (cached, never the
 * draft's), whoever created it. A registered template whose row is not readable falls back to
 * the registrar's declared lookups (the ones it seeds as published). Null = unknown or
 * unreadable (the render then reports it).
 */
async function templateInfo(key: string): Promise<TemplateInfo | null> {
  try {
    const published = await publishedTemplateInfo(key)
    if (published) return published
  } catch {
    /* fall through to the registrar's declaration */
  }
  const def = registeredDef(key)
  return def ? { lookups: def.lookups ?? null, external_api: def.external_api ?? null } : null
}

/**
 * The context query defs an action runs: its own `context`, over the referenced template's
 * `lookups` (same shape) — the action's keys win on a clash.
 */
export async function contextDefsFor(
  action: TransitionActionDef
): Promise<TransitionActionDef['context']> {
  const key = templateKeyOf(action)
  if (!key) return action.context
  const lookups = (await templateInfo(key))?.lookups
  if (!lookups || typeof lookups !== 'object' || Array.isArray(lookups)) return action.context
  return { ...(lookups as Record<string, ContextQueryDef>), ...(action.context ?? {}) }
}

const apiKey = (name: string): string => name.trim().toLowerCase()

/**
 * A template is written for one external API; an action that sends it somewhere else is a
 * configuration mistake, never a push. Compared by name, case-insensitively, after resolving the
 * action's api id. A template with no API set (or an unknown template) is not checked here.
 */
/** A read memo: the preview path shares record-independent reads across records with it. */
type ReadMemo = <T>(key: string, load: () => Promise<T>) => Promise<T>
const noMemo: ReadMemo = (_key, load) => load()

async function assertTemplateApi(
  key: string,
  action: TransitionActionDef,
  apiId: number,
  memo: ReadMemo = noMemo
): Promise<void> {
  const templateApi = (await templateInfo(key))?.external_api
  if (!templateApi?.trim()) return
  let actionApi: string | null = null
  try {
    const row = await memo(`apiname:${apiId}`, async () => {
      return (await db('nivaro_external_apis').where({ id: apiId }).first('name')) as
        | { name?: string | null }
        | undefined
    })
    actionApi = row?.name ?? null
  } catch {
    actionApi = null
  }
  actionApi ??= typeof action.external_api === 'string' ? action.external_api : `#${apiId}`
  if (apiKey(templateApi) !== apiKey(actionApi)) {
    throw new PayloadTemplateError(
      'invalid',
      `Payload template '${key}' is for ${templateApi.trim()}, but this action sends to ${actionApi.trim()}`
    )
  }
}

/**
 * Render an action's request body. A saved template (payload_template_key) wins over the inline
 * Liquid: it must be for the action's API, and its published render already neutralizes record /
 * context data, so only the template's own secret slots hold a real placeholder. Inline: only the
 * template text's own placeholders stay real — whatever record / context / response data renders
 * (JSON-escaped markers included) is neutralized after the parse. The push and the preview both
 * render here, so the preview's payload signature matches the real push. Throws on any failure.
 */
export async function renderActionBody(
  action: TransitionActionDef,
  scope: Record<string, unknown>,
  apiId: number,
  memo: ReadMemo = noMemo
): Promise<Record<string, unknown>> {
  const key = templateKeyOf(action)
  if (key) {
    await assertTemplateApi(key, action, apiId, memo)
    // The secret slots are checked against the API this action sends to, by id: the template's
    // stored API name is compared loosely above (' partner ' = Partner), but looked up by that
    // raw name it found no API, so every secret slot read as unknown and the push was refused.
    const r = await renderPayloadTemplate(key, scope, {
      secretNames: () => memo(`secretnames:${apiId}`, () => bodySecretNames(String(apiId))),
      secretNamesById: true
    })
    if (!r.body || typeof r.body !== 'object' || Array.isArray(r.body)) {
      throw new PayloadTemplateError(
        'invalid',
        `Payload template '${key}' did not produce a JSON object`,
        r.problems
      )
    }
    return r.body
  }
  const tpl = protectTemplatePlaceholders(action.payload_template)
  const rendered = await engine.parseAndRender(tpl.text, scope)
  return tpl.finish(JSON.parse(rendered)) as Record<string, unknown>
}

/** What a render failure records on the submission: a template error already names its key. */
const renderErrorText = (err: unknown): string =>
  err instanceof PayloadTemplateError
    ? err.message
    : `payload template error: ${err instanceof Error ? err.message : String(err)}`

export class TransitionBlockedError extends Error {
  statusCode = 422
  /** What kind of failure blocked it (integration-remediation classifyError) —
   *  the auto-transition memory keys its retry policy on it (#1217). */
  errorClass: string | null
  constructor(message: string, errorClass: string | null = null) {
    super(message)
    this.errorClass = errorClass
  }
}

const XML_ENTITY_MAP: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  amp: '&',
  '#39': "'"
}
function decodeXmlEntities(s: string): string {
  return s.replace(/&(lt|gt|quot|amp|#39);/g, (_, e: string) => XML_ENTITY_MAP[e] ?? '')
}

/**
 * Pull human-readable details out of an ERP error blob. Oracle Fusion (via OIC)
 * wraps a JSON fragment (`"o:errorDetails": [{ "detail": … }]`) inside an XML
 * element with HTML-entity-escaped content — decode and mine every `detail`.
 * Falls back to a tag-stripped copy of the message when no details embed.
 */
export function extractErpErrorDetails(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  const decoded = decodeXmlEntities(raw)
  const out: string[] = []
  const re = /"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/g
  let m: RegExpExecArray | null = re.exec(decoded)
  while (m) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string)
    } catch {
      out.push(m[1])
    }
    m = re.exec(decoded)
  }
  if (out.length === 0) {
    const flat = decoded
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (flat) out.push(flat.slice(0, 400))
  }
  return out
}

/**
 * Config shape for erp_submit's optional `response_error` key — some ERPs
 * answer HTTP 200 with `status: "ERROR"` in the BODY, so a 2xx
 * alone is not success. Nothing here is vendor-specific: `when` names the
 * body paths/values that mean failure, `message_paths` names where the human
 * detail lives. Paths are dotted with `[]` to map over arrays
 * ("orderDetailResponse[].orderLineDetails[].lineDetailedMessage").
 */
export interface ResponseErrorConfig {
  when: Array<{ path: string; in: string[] }>
  message_paths?: string[]
}

/** Resolve a dotted path over the body; `[]` segments fan out over arrays. */
function collectPathValues(root: unknown, path: string): unknown[] {
  let current: unknown[] = [root]
  for (const seg of path.split('.')) {
    const next: unknown[] = []
    const isArraySeg = seg.endsWith('[]')
    const key = isArraySeg ? seg.slice(0, -2) : seg
    for (const node of current) {
      if (node == null || typeof node !== 'object') continue
      const value = key === '' ? node : (node as Record<string, unknown>)[key]
      if (isArraySeg) {
        if (Array.isArray(value)) next.push(...value)
      } else if (value !== undefined) {
        next.push(value)
      }
    }
    current = next
  }
  return current
}

/**
 * Evaluate a `response_error` config against a 2xx response body. Returns a
 * readable summary (mined via extractErpErrorDetails from every configured
 * message path, deduped) when any `when` rule matches, null otherwise.
 */
export function detectConfiguredBodyError(
  cfg: ResponseErrorConfig | null | undefined,
  body: unknown
): string | null {
  if (!cfg || !Array.isArray(cfg.when) || cfg.when.length === 0) return null
  const matches = cfg.when.some((rule) => {
    if (!rule?.path || !Array.isArray(rule.in) || rule.in.length === 0) return false
    const wanted = rule.in.map((v) => String(v).trim().toUpperCase())
    return collectPathValues(body, rule.path).some(
      (v) => typeof v === 'string' && wanted.includes(v.trim().toUpperCase())
    )
  })
  if (!matches) return null

  const messages: string[] = []
  for (const path of cfg.message_paths ?? []) {
    for (const value of collectPathValues(body, path)) {
      for (const d of extractErpErrorDetails(value)) if (!messages.includes(d)) messages.push(d)
    }
  }
  const summary = messages.join(' · ').slice(0, 4000)
  return summary || 'ERP response body reported an error status'
}

/**
 * `response_success` — the mirror of `response_error`: body paths/values that
 * mean the ERP ACCEPTED the write, so the submission records `accepted`
 * instead of parking at `pending` forever. Without config, a small generic
 * heuristic applies: a top-level `status` / `api_status` / `result` string of
 * OK / SUCCESS / ACCEPTED (some ERPs answer `{"api_status": "OK"}`).
 */
export interface ResponseSuccessConfig {
  /** `in`: the path holds one of these strings (case-insensitive). `present`: the path holds
   *  any non-empty value — for a partner whose yes is an id it hands back (MDSi
   *  `salesOrderNumber`), never a status word. */
  when: Array<{ path: string; in?: string[]; present?: boolean }>
}

const DEFAULT_SUCCESS_KEYS = ['status', 'api_status', 'result']
const DEFAULT_SUCCESS_VALUES = new Set(['OK', 'SUCCESS', 'SUCCEEDED', 'ACCEPTED'])
/** Boolean acknowledgements — `{"status": true}` / `{"success": true}` /
 *  `{"ok": true}`. A partner that answers `status: true` said yes just as
 *  loudly as one that answers `"OK"`; only the string form was recognized
 *  before, so those pushes parked at `pending` after a real success. */
const DEFAULT_SUCCESS_BOOL_KEYS = ['status', 'success', 'ok']

/**
 * The generic "the partner said no" check for a response body, used when no
 * `response_error` config applies: a top-level `status` / `api_status` /
 * `result` string such as ERROR / FAILED / REJECTED / "Bad Request", or a
 * boolean `status` / `success` / `ok` of false. Returns the partner's own
 * message (message / statusMessage / error / detail) when it sent one, else a
 * short sentence naming the status; null when the body reads as no rejection.
 * Matters most on a 2xx — some partners answer 200 and refuse in the body.
 */
const DEFAULT_REJECT_VALUES = new Set([
  'ERROR',
  'ERRORS',
  'FAIL',
  'FAILED',
  'FAILURE',
  'REJECTED',
  'DENIED',
  'INVALID',
  'BAD REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT FOUND'
])
const DEFAULT_MESSAGE_KEYS = [
  'message',
  'statusMessage',
  'error_description',
  'error',
  'detail',
  'detailMessage'
]

export function detectDefaultBodyRejection(body: unknown): string | null {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return null
  const obj = body as Record<string, unknown>
  let label: string | null = null
  for (const k of DEFAULT_SUCCESS_BOOL_KEYS) {
    if (obj[k] === false) label = `${k}: false`
  }
  for (const k of DEFAULT_SUCCESS_KEYS) {
    const v = obj[k]
    if (typeof v === 'string' && DEFAULT_REJECT_VALUES.has(v.trim().toUpperCase())) {
      label = `${k}: ${v.trim()}`
    }
  }
  if (!label) return null
  for (const k of DEFAULT_MESSAGE_KEYS) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) {
      const detail = extractErpErrorDetails(v)
      return (detail.length ? detail.join(' · ') : v.trim()).slice(0, 1000)
    }
  }
  return `Partner responded with ${label}`
}

export function detectBodyAcceptance(
  cfg: ResponseSuccessConfig | null | undefined,
  body: unknown
): boolean {
  if (cfg && Array.isArray(cfg.when) && cfg.when.length > 0) {
    return cfg.when.some((rule) => {
      if (!rule?.path) return false
      if (rule.present === true)
        return collectPathValues(body, rule.path).some(
          (v) =>
            (typeof v === 'string' && v.trim() !== '') ||
            (typeof v === 'number' && Number.isFinite(v))
        )
      if (!Array.isArray(rule.in) || rule.in.length === 0) return false
      const wanted = rule.in.map((v) => String(v).trim().toUpperCase())
      return collectPathValues(body, rule.path).some(
        (v) => typeof v === 'string' && wanted.includes(v.trim().toUpperCase())
      )
    })
  }
  if (body == null || typeof body !== 'object' || Array.isArray(body)) return false
  const obj = body as Record<string, unknown>
  if (DEFAULT_SUCCESS_BOOL_KEYS.some((k) => obj[k] === true)) return true
  return DEFAULT_SUCCESS_KEYS.some((k) => {
    const v = obj[k]
    return typeof v === 'string' && DEFAULT_SUCCESS_VALUES.has(v.trim().toUpperCase())
  })
}

/** One group of a push: the record + context it renders with, and (split pushes) its rows. */
interface PushGroup {
  record: Record<string, unknown>
  context: Record<string, unknown>
  split: {
    key: string | null
    index: number
    count: number
    suffix: string
    rowIds: Array<string | number>
  } | null
}

/**
 * The groups an erp_submit sends (erp-split.ts): one with the record as it is when the action
 * has no `split`, no list rows, or a group source that cannot be read; else one per group, each
 * with a record copy whose `record_field` is the group's value, its context re-read for that
 * copy and the list narrowed to the group's rows.
 */
export async function pushGroupsFor(
  action: TransitionActionDef,
  item: string,
  record: Record<string, unknown>,
  context: Record<string, unknown>,
  userId: string | null
): Promise<PushGroup[]> {
  const def = splitDefOf(action)
  const rows = def ? context[def.list] : null
  if (!def || !Array.isArray(rows) || rows.length === 0 || !IDENTIFIER_RE.test(def.record_field))
    return [{ record, context, split: null }]
  const list = rows as Array<Record<string, unknown>>
  let keyOf: (r: Record<string, unknown>) => unknown
  if (def.field && IDENTIFIER_RE.test(def.field)) {
    const f = def.field
    keyOf = (r) => r[f]
  } else if (
    def.junction &&
    collectionAllowed(def.junction.table) &&
    IDENTIFIER_RE.test(def.junction.row_fk) &&
    IDENTIFIER_RE.test(def.junction.value)
  ) {
    const j = def.junction
    const ids = list.map((r) => r.id).filter((v) => v != null) as Array<string | number>
    let links: Array<{ row: unknown; value: unknown }>
    try {
      links = (await selectInChunks(ids, 1000, (chunk) =>
        whereInList(db(j.table), j.row_fk, chunk).select(
          `${j.row_fk} as row`,
          `${j.value} as value`
        )
      )) as Array<{ row: unknown; value: unknown }>
    } catch {
      // Unreadable: one push, as before split existed (never guess a group).
      return [{ record, context, split: null }]
    }
    const keys = junctionKeys(links)
    keyOf = (r) => keys.get(String(r.id)) ?? null
  } else {
    return [{ record, context, split: null }]
  }
  const groups = groupSplitRows(list, keyOf, record[def.record_field])
  const defs = await contextDefsFor(action)
  const out: PushGroup[] = []
  for (const [index, g] of groups.entries()) {
    const own = String(record[def.record_field] ?? '') === String(g.key ?? '')
    const groupRecord = own ? record : { ...record, [def.record_field]: g.key }
    const groupContext = own ? { ...context } : await buildContext(defs, item, groupRecord, userId)
    groupContext[def.list] = g.rows
    out.push({
      record: groupRecord,
      context: groupContext,
      split: {
        key: g.key,
        index,
        count: groups.length,
        suffix: splitSuffix(index),
        rowIds: g.rows.map((r) => r.id as string | number)
      }
    })
  }
  return out
}

/** A split group the partner already has: the newest accepted/pending send of this record to
 *  this endpoint for the same group — its stored answer, so a re-run (after another group
 *  failed) never orders it twice. Null when there is none or the history cannot be read. */
async function landedSplitResponse(
  collection: string,
  item: string,
  apiId: number,
  endpointPath: string,
  key: string | null
): Promise<{ response: unknown } | null> {
  try {
    const rows = (await db('nivaro_erp_submissions')
      .where({ collection, item: String(item), external_api: apiId })
      .whereIn('status', ['accepted', 'pending'])
      .orderBy('id', 'desc')
      .limit(50)
      .select('payload', 'response')) as Array<{ payload: string | null; response: string | null }>
    for (const r of rows) {
      let p: { endpoint_path?: unknown; split?: { key?: unknown } } | null = null
      try {
        p = r.payload ? JSON.parse(r.payload) : null
      } catch {
        p = null
      }
      if (!p?.split || p.endpoint_path !== endpointPath) continue
      if (String(p.split.key ?? '') !== String(key ?? '')) continue
      let response: unknown = null
      try {
        response = r.response ? JSON.parse(r.response) : null
      } catch {
        response = r.response
      }
      return { response }
    }
    return null
  } catch {
    return null
  }
}

export async function runTransitionActions(opts: {
  transition: { id: string; label: string; actions: string | null }
  instance: { collection: string; item: string }
  newStateObj: { key: string; label: string; external_label?: string | null } | null
  userId: string | null
  /** 'blocking' runs only blocking:true actions (pre-transition; a failure
   *  returns blockedError), 'post' runs the rest. Default runs everything —
   *  legacy callers keep their behavior. */
  phase?: 'blocking' | 'post'
  /** Run ONLY `parseActions(actions)[onlyIndex]`, ignoring `phase` — a
   *  targeted re-run of one push action ("resend this to the partner") with
   *  the instance's state left untouched by the caller. */
  onlyIndex?: number
  /** What kind of trigger this run's obligation ledger rows should record —
   *  default 'transition' (a normal transition firing this action). A
   *  targeted re-run passes 'manual' so the ledger tells a resend apart from
   *  the original push. */
  obligationTrigger?: ObligationTrigger
  /** How this run's pushes were requested, stamped on each submission row
   *  (migration 350). Default: 'transition' when a person drove it, else
   *  'auto-transition'. A targeted re-run passes 'resend'. */
  requestedVia?: RequestedVia
}): Promise<{
  blockedError: string | null
  /** classifyError of the failure that blocked (null when nothing blocked). */
  blockedClass?: string | null
  skippedReason?: string | null
}> {
  const all = parseActions(opts.transition.actions)
  const actions =
    opts.onlyIndex != null
      ? all.filter((_, i) => i === opts.onlyIndex)
      : opts.phase === 'blocking'
        ? all.filter((a) => a.blocking === true)
        : opts.phase === 'post'
          ? all.filter((a) => a.blocking !== true)
          : all
  if (actions.length === 0) return { blockedError: null, skippedReason: null }

  const { collection, item } = opts.instance
  const who: SubmissionRequester = {
    by: opts.userId ?? null,
    via: opts.requestedVia ?? (opts.userId ? 'transition' : 'auto-transition')
  }
  const writes = actionWriteCtx(opts.userId ?? null, opts.transition.label)

  // Action journal (#327): write-ahead intent for the chain. If the process
  // dies mid-chain the row stays 'running' — boot recovery flags it as
  // interrupted with the record named, so a half-run chain is REPORTED
  // rather than silently half-done. Best-effort: journal failures never
  // block the transition.
  let journalId: number | null = null
  try {
    const inserted = (await db('nivaro_action_journal')
      .insert({
        collection,
        item: String(item),
        transition_label: opts.transition.label?.slice(0, 255) ?? null,
        actions_total: actions.length,
        actions_done: 0,
        status: 'running',
        started_at: new Date()
      })
      .returning('id')) as Array<number | { id: number }>
    const first = inserted[0]
    journalId = typeof first === 'object' ? first.id : (first ?? null)
  } catch {
    journalId = null
  }
  let journalDone = 0
  const journalTick = async (err?: unknown) => {
    if (journalId == null) return
    try {
      if (err !== undefined) {
        await db('nivaro_action_journal')
          .where({ id: journalId })
          .update({
            status: 'error',
            last_error: String(err instanceof Error ? err.message : err).slice(0, 2000),
            actions_done: journalDone,
            finished_at: new Date()
          })
      } else {
        journalDone++
        await db('nivaro_action_journal')
          .where({ id: journalId })
          .update({ actions_done: journalDone })
      }
    } catch {
      /* journal is best-effort */
    }
  }

  const responses: unknown[] = []
  // Submission rows this run began itself: a row of ours that could not be
  // finished stays `sending`, and must not hold this run's own next push.
  const ownSends = new Set<number>()
  // The reason the last SKIPPED action didn't push — meaningful when the
  // caller runs exactly one action (onlyIndex): "no submission" always means
  // one of the `continue`s below fired, and this is which.
  let skippedReason: string | null = null
  // The acting user's row, read once per run on the first push that renders.
  let acting: { user: Record<string, unknown> | null } | undefined
  for (const action of actions) {
    if (action.type !== 'erp_submit' && action.type !== 'create_record') continue
    // A cloned app's actions arrive switched off (Hub app cloning): an administrator there
    // fills in their values and turns each one on.
    if ((action as { disabled?: unknown }).disabled === true) continue
    void import('./flow-executor.js')
      .then(({ emitFirehose }) =>
        emitFirehose('transition-action', {
          collection,
          item: String(item),
          transition: opts.transition.label,
          action_type: action.type,
          endpoint: (action as { endpoint_path?: string }).endpoint_path ?? null
        })
      )
      .catch(() => {})

    // Refetch per action so guards/templates see prior actions' writebacks
    let record: Record<string, unknown> = {}
    try {
      record = ((await db(collection).where({ id: item }).first()) ?? {}) as Record<string, unknown>
    } catch {
      record = {}
    }

    // Obligation ledger: opened BEFORE the guard, so that a refusal is itself
    // a recorded outcome rather than silence — but AFTER the two applicability
    // gates (skip_when_empty / skip_unless_any). Those say "this action is not
    // for this record" (no lines for this partner, no link to this system),
    // and a partner that was never supposed to be told has no obligation to
    // record: several partners' actions share one transition, and opening for
    // each used to leave every record with a "should have been told" line for
    // the partners that did not apply. An action core cannot attribute to a
    // registered kind opens nothing and behaves exactly as before.
    const triggerContext = {
      collection,
      item: String(item),
      api: String(action.external_api ?? ''),
      source: 'erp_submit' as const,
      endpoint_path: action.endpoint_path ?? null,
      transition_label: opts.transition.label ?? null,
      to_state_key: opts.newStateObj?.key ?? null,
      action_context_keys: action.context ? Object.keys(action.context) : [],
      action_skip_unless_any: action.skip_unless_any ?? [],
      action_skip_when_empty: action.skip_when_empty ?? null
    }
    const openObligation = async (): Promise<number | null> =>
      action.type === 'erp_submit' && action.external_api
        ? openObligationForTrigger(triggerContext, {
            trigger: opts.obligationTrigger ?? 'transition',
            trigger_ref: opts.transition.id
          })
        : null

    if (action.type === 'create_record') {
      // Guard: every rule must pass or the action is skipped
      const failedRule = failedGuardRule(action, record)
      if (failedRule) {
        skippedReason = skipReason(
          'guard',
          `${failedRule.field} ${failedRule.op ?? 'eq'} ${JSON.stringify(failedRule.value ?? null)}`
        )
        continue
      }
      await runCreateRecordAction(
        action,
        collection,
        item,
        record,
        opts.newStateObj,
        responses,
        writes
      )
      await journalTick()
      continue
    }

    const apiId = await resolveExternalApiId(action.external_api)
    // A misconfigured action skips its context queries (it cannot push anyway).
    const context = notConfiguredField(action, apiId)
      ? {}
      : await buildContext(await contextDefsFor(action), item, record, opts.userId)
    // A split push (erp-split.ts) sends one order per group; any other push is one group.
    const pushGroups = await pushGroupsFor(
      action,
      String(item),
      record,
      context,
      opts.userId ?? null
    )
    // This action's answers so far, group by group (`split.responses` in the templates).
    const splitResponses: unknown[] = []
    for (const group of pushGroups) {
      const record = group.record
      const context = group.context
      const splitScope = group.split
        ? {
            key: group.split.key,
            index: group.split.index,
            count: group.split.count,
            suffix: group.split.suffix,
            responses: splitResponses
          }
        : undefined
      const groupRows = group.split ? group.split.rowIds : null
      const lastGroup = group === pushGroups[pushGroups.length - 1]
      const gate = erpActionGateDetail(action, record, context, { apiId })
      if (gate) {
        skippedReason = gate.reason
        // skip_when_empty / skip_unless_any: not for this record — no obligation. A misconfigured
        // action IS worth a recorded no (someone must fix it), and so is a guard refusal.
        if (gate.kind === 'not_configured' || gate.kind === 'guard') {
          await resolveObligation(await openObligation(), {
            outcome: 'skipped',
            reason: skippedReason
          })
        }
        continue
      }
      // The gate refused a missing api / endpoint already; this only narrows the types — and
      // still records why, rather than leaving silently.
      if (!apiId || !action.endpoint_path) {
        skippedReason = skipReason('not_configured', !apiId ? 'external_api' : 'endpoint_path')
        continue
      }

      // A split group the partner already has (a re-run after another group failed): never
      // ordered twice — its earlier answer stands in for a send, writebacks included.
      if (group.split) {
        const landed = await landedSplitResponse(
          collection,
          String(item),
          apiId,
          action.endpoint_path,
          group.split.key
        )
        if (landed) {
          splitResponses.push(landed.response)
          responses.push(landed.response)
          const landedScope = {
            record,
            context,
            state: opts.newStateObj,
            acting_user: acting?.user ?? null,
            responses,
            response: landed.response,
            error: null,
            split: splitScope
          }
          await applyWriteback(collection, item, action.on_success?.set, landedScope, writes)
          await applyChildWritebacks(
            action.on_success_children,
            item,
            landedScope,
            writes,
            groupRows
          )
          if (lastGroup) await journalTick()
          continue
        }
      }

      // The action applies to this record: from here on every way out is a
      // recorded outcome on the partner's ledger.
      const obligationId = await openObligation()

      acting ??= { user: await actingUser(opts.userId) }
      const scope = {
        record,
        context,
        state: opts.newStateObj,
        acting_user: acting.user,
        responses,
        response: responses[responses.length - 1] ?? null,
        split: splitScope
      }

      let body: Record<string, unknown>
      try {
        // Sent with bodySecrets: true — see renderActionBody for which placeholders stay real.
        body = await renderActionBody(action, scope, apiId)
      } catch (err) {
        const submissionId = await recordSubmission(
          collection,
          item,
          apiId,
          action.endpoint_path,
          null,
          'failed',
          renderErrorText(err),
          undefined,
          undefined,
          undefined,
          who
        )
        await resolveObligation(obligationId, {
          outcome: 'failed',
          reason: skipReason('template_error', err instanceof Error ? err.message : String(err)),
          submission_id: submissionId
        })
        if (submissionId != null && obligationId != null) {
          await db('nivaro_erp_submissions')
            .where({ id: submissionId })
            .update({ obligation_id: obligationId })
            .catch(() => {})
        }
        const failScope = { ...scope, error: String(err) }
        await applyWriteback(collection, item, action.on_failure?.set, failScope, writes)
        await applyChildWritebacks(action.on_failure_children, item, failScope, writes, groupRows)
        continue
      }

      // The integration's own "do not send" rules (integration_config.skip_sends — e.g. MWF
      // markets it does not support yet), judged on the rendered body: a deliberate skip.
      {
        const { sendSkipReason } = await import('./send-skip-rules.js')
        const skipSend = await sendSkipReason(apiId, body)
        if (skipSend) {
          skippedReason = skipSend
          await resolveObligation(obligationId, { outcome: 'skipped', reason: skipSend })
          continue
        }
      }

      // Change gate: does this integration care about what just happened?
      // Gated AFTER rendering, so a payload comparison can see what would
      // actually be sent — a linked purchase order reaches the payload through a
      // context query, not a record field, and is invisible before this point.
      const signature =
        action.push_when?.payload === true
          ? payloadSignature(body)
          : changeSignature(record, action.push_when?.fields)
      if (action.push_when) {
        let lastSignature: string | null | undefined
        try {
          const prior = (await db('nivaro_erp_submissions')
            .where({ collection, item: String(item) })
            .whereIn('status', ['accepted', 'pending'])
            .orderBy('created_at', 'desc')
            .first('change_signature', 'payload')) as
            | { change_signature: string | null; payload: string | null }
            | undefined
          // Same endpoint only — two integrations on one record must not read as
          // each other's history.
          const samePath = prior?.payload
            ? (() => {
                try {
                  return (
                    (JSON.parse(prior.payload) as { endpoint_path?: string }).endpoint_path ===
                    action.endpoint_path
                  )
                } catch {
                  return false
                }
              })()
            : false
          lastSignature = samePath ? prior?.change_signature : null
        } catch {
          // No history readable — treat as a first push rather than skipping.
          lastSignature = null
        }
        if (
          !shouldPush({
            pushWhen: action.push_when,
            stateChanged: !!opts.newStateObj,
            signature,
            lastSignature
          })
        ) {
          skippedReason = skipReason(
            'push_when',
            action.push_when.payload === true
              ? 'payload unchanged since the last landed push'
              : `no change in ${(action.push_when.fields ?? []).join(', ') || 'the watched fields'}`
          )
          await resolveObligation(obligationId, { outcome: 'skipped', reason: skippedReason })
          continue
        }
      }

      // An earlier send of this same push that never got an answer (erp-unanswered.ts): the
      // partner may already have it, so nothing is sent until that one is settled.
      const timeoutMs = erpActionTimeoutMs(action as { timeout_ms?: unknown })
      // When the earlier sends cannot be read, a blocking (order-creating) push waits — it
      // cannot know the partner does not already have it; any other push goes on (fail open).
      const hold = await unansweredHold({
        collection,
        item: String(item),
        apiId,
        endpointPath: action.endpoint_path,
        pushKey: transitionPushKey(action),
        ignoreIds: ownSends,
        moveLabel: opts.transition.label,
        user: acting.user
      })
      if (hold && !(hold.checkFailed && action.blocking !== true)) {
        const reason = hold.reason
        skippedReason = reason
        await resolveObligation(obligationId, { outcome: 'skipped', reason })
        if (action.blocking === true) {
          await journalTick(`blocked: ${reason}`)
          return {
            blockedError: `${opts.transition.label}: ${reason}`,
            // None of these is a class the automatic engine retries on its own.
            blockedClass: hold.checkFailed
              ? 'check_failed'
              : hold.send?.stale
                ? 'unanswered'
                : 'in_flight'
          }
        }
        continue
      }

      // Outbound contracts (#352): assert the shape WE send. Missing required
      // paths raise a deduped issue naming them — drift surfaces first — but
      // the push still goes (warn, never block; the receiving system is the
      // authority on what it actually rejects).
      try {
        const apiRow = (await db('nivaro_external_apis')
          .where({ id: Number(apiId) })
          .first('name', 'outbound_contract')) as
          | { name: string; outbound_contract: string | null }
          | undefined
        const contract = apiRow?.outbound_contract
          ? (JSON.parse(apiRow.outbound_contract) as { required?: string[] })
          : null
        if (contract?.required?.length && body && typeof body === 'object') {
          const missing = contract.required.filter((path) => {
            const v = String(path)
              .split('.')
              .reduce<unknown>(
                (cur, seg) =>
                  cur && typeof cur === 'object'
                    ? (cur as Record<string, unknown>)[seg]
                    : undefined,
                body
              )
            return v === undefined || v === null || v === ''
          })
          if (missing.length > 0) {
            const { trackError, stableIssueKey } = await import('./error-tracking.js')
            void trackError({
              source: 'server',
              route: `outbound-contract:${apiRow?.name ?? apiId}`,
              // the message names the record: one open issue per API + missing paths
              fingerprint: stableIssueKey(
                'outbound-contract',
                apiId,
                [...missing].sort().join(',')
              ),
              refreshDetails: true,
              message: `Outbound payload to ${apiRow?.name ?? apiId} is missing required path(s): ${missing.join(', ')} (${opts.instance.collection}/${opts.instance.item})`,
              severity: 'medium'
            }).catch(() => {})
          }
        }
      } catch {
        /* contract check is advisory */
      }

      let status: 'pending' | 'accepted' | 'failed' = 'failed'
      let responseBody: unknown = null
      let error: string | null = null
      // #628 — the raw status the response came back with, so a real HTTP
      // failure classifies as itself (404/422/500/…) rather than as
      // "unknown"; stays null for a thrown network failure, which has none.
      let httpStatus: number | null = null
      // Write-ahead: the row exists (status `sending`) before the partner can have the request.
      const begunId = await beginSubmission({
        collection,
        item: String(item),
        externalApi: apiId,
        endpointPath: action.endpoint_path,
        body,
        answerBy: answerByFor(new Date(), timeoutMs),
        who,
        blocking: action.blocking === true,
        split: group.split ? { key: group.split.key, suffix: group.split.suffix } : null,
        pushKey: transitionPushKey(action)
      })
      if (begunId != null) {
        ownSends.add(begunId)
        // Linked from the start, so a row left `sending` still names the obligation it answers.
        if (obligationId != null)
          await db('nivaro_erp_submissions')
            .where({ id: begunId })
            .update({ obligation_id: obligationId })
            .catch(() => {})
      }
      try {
        const res = await callExternalApi(apiId, {
          method: (action.method as 'POST' | 'PUT') ?? 'POST',
          path: action.endpoint_path,
          body,
          bodySecrets: true,
          // `timeout_ms` on the action config wins; the default is generous
          // because a partner that validates each line (Fusion IIP) answers a
          // 30-line push in minutes, and a timeout here reads as a failed push.
          timeoutMs,
          _log: { triggeredBy: 'transition-action', userId: opts.userId ?? undefined }
        })
        responseBody = res.body
        httpStatus = res.status
        if (res.status >= 200 && res.status < 300) {
          // A 2xx can still be a rejection — some ERPs answer 200 with an error
          // status in the body. The action's `response_error` config decides;
          // without one, 2xx keeps meaning pending as before.
          // …else the generic check (status/api_status/result reads ERROR,
          // FAILED, "Bad Request"…, or success/ok/status is false).
          // The message quotes body fields and is stored (last_error, obligation reason), so it
          // is rebuilt from the scrubbed body — fail closed to the marker text.
          const bodyError = await scrubbedBodyMessage(
            apiId,
            res.body,
            (b) =>
              detectConfiguredBodyError(
                action.response_error as ResponseErrorConfig | undefined,
                b
              ) ?? detectDefaultBodyRejection(b)
          )
          if (bodyError) {
            error = bodyError
          } else {
            // …and a 2xx whose body says OK/SUCCESS (config or the generic
            // heuristic) is accepted outright — an `api_status: "OK"` body used
            // to sit at pending forever (2026-09-14).
            status = detectBodyAcceptance(
              action.response_success as ResponseSuccessConfig | undefined,
              res.body
            )
              ? 'accepted'
              : 'pending'
          }
        } else {
          // Stored excerpt: the whole body text scrubbed first, then cut (fail closed).
          error = `HTTP ${res.status}: ${await scrubbedExcerpt(apiId, JSON.stringify(res.body ?? null) ?? '', 500)}`
        }
      } catch (err) {
        // Keep every scrap of detail — fetch failures bury the real reason
        // (ECONNREFUSED, DNS, TLS) in `cause`.
        error =
          err instanceof Error
            ? `${err.message}${err.cause ? ` (${String(err.cause)})` : ''}`
            : 'Request failed'
      }

      responses.push(responseBody)
      if (group.split) splitResponses.push(responseBody)
      // Only a push that LANDED defines "what they already know" — recording a
      // signature for a failure would suppress the retry that fixes it.
      const landedSignature = status === 'failed' ? null : signature
      let submissionId: number | null
      if (begunId != null) {
        // The answer goes onto the row written before the call; a row that cannot be finished
        // stays `sending` (an unknown outcome), but the obligation still learns what happened.
        await finishSubmission(begunId, {
          collection,
          item: String(item),
          externalApi: apiId,
          status,
          error,
          responseBody,
          signature: landedSignature,
          httpStatus
        })
        submissionId = begunId
      } else {
        submissionId = await recordSubmission(
          collection,
          item,
          apiId,
          action.endpoint_path,
          body,
          status,
          error,
          responseBody,
          landedSignature,
          httpStatus,
          who
        )
      }
      await resolveObligation(obligationId, {
        // A 2xx with no acknowledgement is not `sent` — it is `pending` until
        // the partner says so or the sweep calls it overdue.
        outcome: status === 'accepted' ? 'sent' : status === 'pending' ? 'pending' : 'failed',
        reason: status === 'failed' ? (error?.slice(0, 500) ?? 'submission failed') : null,
        submission_id: submissionId,
        signature: status === 'failed' ? null : signature
      })
      if (submissionId != null && obligationId != null) {
        await db('nivaro_erp_submissions')
          .where({ id: submissionId })
          .update({ obligation_id: obligationId })
          .catch(() => {})
      }

      const postScope = { ...scope, response: responseBody, responses, error }
      if (status === 'failed') {
        await applyWriteback(collection, item, action.on_failure?.set, postScope, writes)
        await applyChildWritebacks(action.on_failure_children, item, postScope, writes, groupRows)
        if (action.blocking === true) {
          // Abort the transition: the caller keeps the record in its current
          // state and surfaces the error. on_failure writebacks (a status column
          // = 'error') already landed, which is what the form banner keys off.
          await journalTick(`blocked: ${error ?? 'unknown error'}`)
          let blockedClass: string | null = null
          try {
            blockedClass = (await import('./integration-remediation.js')).classifyError(
              httpStatus,
              responseBody,
              error
            )
          } catch {
            blockedClass = null
          }
          return {
            blockedError: `${opts.transition.label}: submission failed — ${error ?? 'unknown error'}`,
            blockedClass
          }
        }
      } else {
        await applyWriteback(collection, item, action.on_success?.set, postScope, writes)
        await applyChildWritebacks(action.on_success_children, item, postScope, writes, groupRows)
      }
      if (lastGroup) await journalTick()
    }
  }
  if (journalId != null) {
    await db('nivaro_action_journal')
      .where({ id: journalId })
      .update({ status: 'done', actions_done: journalDone, finished_at: new Date() })
      .catch(() => {})
  }
  return { blockedError: null, skippedReason }
}

/**
 * Render + apply per-child-row writebacks (see on_success_children). Each
 * matching child row is written through the items service (#818) — a line's
 * own revision, the parent's stored rollups, its integrity check — instead of
 * one blanket UPDATE. The rows are picked by the same filter the old UPDATE
 * used (fk, only_empty, junction_filter); a refused row falls back to the raw
 * write. Never throws.
 */
const CHILD_WRITEBACK_CAP = 1000

async function applyChildWritebacks(
  entries: ChildWriteback[] | undefined,
  itemId: string,
  scope: Record<string, unknown>,
  w: ActionWriteCtx,
  /** A split push: only this group's rows (null = every row the entry matches). */
  onlyIds: Array<string | number> | null = null
): Promise<void> {
  for (const e of entries ?? []) {
    if (
      !e ||
      !collectionAllowed(e.collection) ||
      !IDENTIFIER_RE.test(e.fk_field ?? '') ||
      !IDENTIFIER_RE.test(e.field ?? '')
    )
      continue
    try {
      const rendered = (await engine.parseAndRender(String(e.value_template ?? ''), scope)).trim()
      // Nothing to write — never blank children out, unless the entry exists
      // to clear (a stale error once a later submit landed).
      if (rendered === '' && e.clear_when_empty !== true) continue
      const value: string | null = rendered === '' ? null : rendered
      if (onlyIds && onlyIds.length === 0) continue
      let q = db(e.collection).where({ [e.fk_field]: itemId })
      if (onlyIds) q = whereInList(q, 'id', onlyIds)
      if (e.only_empty !== false) q = q.whereNull(e.field)
      const jf = e.junction_filter
      if (
        jf &&
        collectionAllowed(jf.junction) &&
        IDENTIFIER_RE.test(jf.fk_to_row ?? '') &&
        IDENTIFIER_RE.test(jf.field ?? '')
      ) {
        q = q.whereIn(
          'id',
          db(jf.junction)
            .select(jf.fk_to_row)
            .where(jf.field, jf.value as never)
        )
      }
      const rows = (await q.orderBy('id').limit(CHILD_WRITEBACK_CAP).select('id')) as Array<{
        id: string | number
      }>
      const writer = await w.writer()
      let n = 0
      for (const r of rows) {
        const path = await updateAsAction(
          writer,
          e.collection,
          r.id,
          { [e.field]: value },
          w.reason
        )
        if (path !== 'failed') n++
      }
      if (n > 0)
        console.info(`[transition-action] child writeback: ${e.collection}.${e.field} on ${n} rows`)
    } catch (err) {
      console.error({ err, entry: e }, 'transition action child writeback failed')
    }
  }
}

/**
 * create_record transition action: render a JSON payload from the transitioning
 * record (+context queries), create a row in another business collection, then
 * optionally link it back onto the record and insert M2M junction rows.
 * Idempotent via skip_if_exists (match on one column). Typical use: an
 * approval creating a parent record from the approved record's fields.
 */
/** Rule-engine entry: run a create_record action for a record OUTSIDE a
 *  transition (a create-time automation rule). Guards are the caller's job. */
export async function runCreateRecordForRecord(
  action: TransitionActionDef,
  collection: string,
  itemId: string
): Promise<void> {
  let record: Record<string, unknown> = {}
  try {
    record = ((await db(collection).where({ id: itemId }).first()) ?? {}) as Record<string, unknown>
  } catch {
    return
  }
  if (record.id == null) return
  // A rule fires inside another write's after-hook — no person drove it here,
  // so its writes run as the system (activity names no user, origin machine).
  await runCreateRecordAction(
    action,
    collection,
    itemId,
    record,
    null,
    [],
    actionWriteCtx(null, 'automation rule')
  )
}

async function runCreateRecordAction(
  action: TransitionActionDef,
  collection: string,
  item: string,
  record: Record<string, unknown>,
  newStateObj: { key: string; label: string } | null,
  responses: unknown[],
  w: ActionWriteCtx
): Promise<void> {
  const target = action.target_collection
  if (!target || !IDENTIFIER_RE.test(target) || /^nivaro_/i.test(target)) return
  if (!action.payload_template) return

  const context = await buildContext(action.context, item, record)
  const scope = { record, context, state: newStateObj, responses }

  try {
    // Reuse-existing check first — nothing is created when a match exists.
    let targetId: unknown = null
    if (
      action.skip_if_exists?.match_field &&
      IDENTIFIER_RE.test(action.skip_if_exists.match_field)
    ) {
      const matchVal = (
        await engine.parseAndRender(action.skip_if_exists.value_template ?? '', scope)
      ).trim()
      if (matchVal) {
        const existing = (await db(target)
          .where({ [action.skip_if_exists.match_field]: matchVal })
          .first('id')) as { id: unknown } | undefined
        if (existing) targetId = existing.id
      }
    }

    if (targetId == null) {
      const rendered = await engine.parseAndRender(action.payload_template, scope)
      const payload = JSON.parse(rendered) as Record<string, unknown>
      // Only plain-identifier keys reach SQL; null/undefined values dropped
      const row: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(payload)) {
        if (IDENTIFIER_RE.test(k) && v !== undefined && v !== null && v !== '') row[k] = v
      }
      if (Object.keys(row).length === 0) return
      // Through the items service (#818): auto ids, field rules, the target's
      // own pipeline auto-start, activity + revision, stored rollups. A create
      // the service refuses throws into the catch below — the action failed
      // and its on_failure writeback runs; it is never slipped in raw past
      // the rule that refused it. No administrator role at all = the old raw
      // insert (a fresh instance mid-setup).
      const writer = await w.writer()
      if (writer) {
        targetId = await createAsAction(writer, target, row, w.reason)
      } else {
        await db(target).insert(row)
        // MSSQL/tedious returns row-count on bare insert — insert-then-select.
        const created = (await db(target).orderBy('id', 'desc').first('id')) as
          | { id: unknown }
          | undefined
        targetId = created?.id ?? null
        // Realtime gaps 2026-11-17 (minor): the raw fallback create is announced.
        if (targetId != null)
          void announceRawWrites(target, [targetId as string | number], {
            action: 'create',
            source: 'transition-action',
            noticeOnly: true
          })
      }
      if (targetId == null) return

      // M2M junction rows for the new record
      for (const [alias, cfg] of Object.entries(action.m2m ?? {})) {
        if (
          !cfg ||
          !IDENTIFIER_RE.test(cfg.junction_collection ?? '') ||
          /^nivaro_/i.test(cfg.junction_collection) ||
          !IDENTIFIER_RE.test(cfg.parent_field ?? '') ||
          !IDENTIFIER_RE.test(cfg.related_field ?? '')
        )
          continue
        try {
          const listRendered = await engine.parseAndRender(cfg.values_template ?? '[]', scope)
          const ids = JSON.parse(listRendered)
          if (!Array.isArray(ids)) continue
          let rawJunctionWrites = false
          const seenIds = new Set<string>()
          for (const rid of ids) {
            if (rid === null || rid === undefined || rid === '') continue
            if (seenIds.has(String(rid))) continue
            seenIds.add(String(rid))
            // Another writer (the mirror rule, a second create run that found
            // this record) may already have linked it — never a second row.
            if (
              await linkExists(
                cfg.junction_collection,
                cfg.parent_field,
                targetId,
                cfg.related_field,
                rid
              )
            )
              continue
            const link = { [cfg.parent_field]: targetId, [cfg.related_field]: rid }
            // Junction rows through the items service too — a junction write
            // recomputes the new record's auto-id prefix and its rollups. An
            // unregistered junction (or a refusal) keeps the raw insert.
            let viaItems = false
            if (writer) {
              try {
                await createAsAction(writer, cfg.junction_collection, link, w.reason)
                viaItems = true
              } catch {
                viaItems = false
              }
            }
            if (!viaItems) {
              await db(cfg.junction_collection).insert(link)
              rawJunctionWrites = true
            }
          }
          // The new record's links (raw junction rows): its Related panels and link columns.
          if (rawJunctionWrites) {
            void announceRawWrites(cfg.junction_collection, null, {
              action: 'create',
              source: 'transition-action',
              noticeOnly: true
            })
            queueForeignAspect(target, String(targetId), '$related')
          }
        } catch (err) {
          console.error({ err, alias }, 'create_record m2m insert failed')
        }
      }

      // The items service logged the create (with its revision). The raw
      // fallback still needs the breadcrumb.
      if (!writer) {
        await logActivity({
          action: 'create',
          collection: target,
          item: String(targetId),
          user: null,
          comment: `created by transition action from ${collection}/${item}`
        })
      }
    }

    // Link the created/found record back onto the transitioning record
    // The record just became a contributor to the NEW parent (its amount
    // feeds the created parent's stored rollup) — the items service write
    // recalcs that, and the raw fallback recalcs it explicitly.
    if (action.link_field && IDENTIFIER_RE.test(action.link_field)) {
      const linked = await updateAsAction(
        await w.writer(),
        collection,
        item,
        { [action.link_field]: targetId },
        w.reason
      )
      // A link a rule refused (refuseRaw — e.g. "a project has one CAR") or a
      // write that failed outright fails the action: its on_failure runs.
      if (linked === 'failed')
        throw new Error(
          `The new ${target} record could not be linked back to ${collection} ${item}`
        )
    }

    // Stays raw on purpose: nivaro_record_links is a system table with no
    // items-service collection behind it (the /record-links routes write it
    // the same way), so there are no hooks, revisions or rollups to reach.
    if (action.record_link && targetId != null) {
      try {
        const { LINK_TYPES } = await import('../routes/record-links.js')
        const linkType = LINK_TYPES.includes(String(action.record_link.link_type))
          ? String(action.record_link.link_type)
          : 'relates to'
        const key = {
          from_collection: collection,
          from_item: String(item),
          to_collection: target,
          to_item: String(targetId)
        }
        const exists = await db('nivaro_record_links').where(key).first('id')
        if (!exists) {
          await db('nivaro_record_links').insert({
            ...key,
            link_type: linkType,
            note: action.record_link.note ? String(action.record_link.note).slice(0, 255) : null,
            created_by: null
          })
          // S7 (realtime gaps 2026-11-17): both records' Related panels.
          queueForeignAspect(collection, String(item), '$related')
          queueForeignAspect(target, String(targetId), '$related')
        }
      } catch (err) {
        console.error({ err, collection, item, target }, 'create_record record_link failed')
      }
    }

    responses.push({ created_id: targetId })
    await applyWriteback(
      collection,
      item,
      action.on_success?.set,
      {
        ...scope,
        created_id: targetId,
        responses
      },
      w
    )
  } catch (err) {
    console.error({ err, collection, item, target }, 'create_record transition action failed')
    await applyWriteback(
      collection,
      item,
      action.on_failure?.set,
      {
        ...scope,
        error: String(err)
      },
      w
    )
  }
}

// Response bodies can be arbitrarily large upstream HTML error pages — cap
// what we persist so one bad gateway response can't bloat the table.
export function serializeResponseBody(body: unknown): string | null {
  if (body === null || body === undefined) return null
  try {
    const s = typeof body === 'string' ? body : JSON.stringify(body)
    return s.length > 100_000 ? `${s.slice(0, 100_000)}… [truncated]` : s
  } catch {
    return String(body).slice(0, 100_000)
  }
}

/** Who sent a push and how — migration 350's requested_by / requested_via. */
interface SubmissionRequester {
  by: string | null
  via: RequestedVia | null
}

export async function recordSubmission(
  collection: string,
  item: string,
  externalApi: number,
  endpointPath: string,
  body: Record<string, unknown> | null,
  status: 'pending' | 'accepted' | 'failed',
  error: string | null,
  responseBody?: unknown,
  signature?: string | null,
  // #628 — the raw HTTP status this attempt came back with, when there was
  // one: a payload-template error and a thrown network failure both have
  // none, a real HTTP response does. Threaded through so `classifyError`
  // can tell a 404 apart from a 500 apart from a refused socket, rather than
  // reading every non-2xx failure as equally "unknown".
  httpStatus?: number | null,
  who?: SubmissionRequester
): Promise<number | null> {
  try {
    const now = new Date()
    const { payload, secrets } = await storedRequest(externalApi, endpointPath, body)
    // Probed once per tenant — naming a column this database hasn't run
    // migration 350 for yet fails the WHOLE insert, not just these two
    // fields, so the requester is spread conditionally instead of written
    // directly.
    const requesterFields = await requesterInsertFields(
      'nivaro_erp_submissions',
      who?.by ?? null,
      who?.via ?? null
    )
    const inserted = (await db('nivaro_erp_submissions')
      .insert({
        collection,
        item: String(item),
        external_api: externalApi,
        external_ref: null,
        status,
        attempts: 1,
        last_error: error,
        payload,
        // Scrubbed before the 100k cut, so a secret straddling it cannot survive half-scrubbed.
        response: serializeResponseBody(applyScrub(responseBody, secrets)),
        change_signature: signature ?? null,
        ...requesterFields,
        ...(await chainFields('nivaro_erp_submissions')),
        error_class: await submissionErrorClass(status, body, httpStatus, responseBody, error),
        created_at: now,
        updated_at: now
      })
      .returning('id')) as Array<number | { id: number }>
    await afterSubmissionRecorded(collection, item, externalApi, status, error)
    return insertedId(inserted)
  } catch (err) {
    console.error({ err, collection, item }, 'failed to record ERP submission')
    return null
  }
}

/** tedious hands an OBJECT back from .returning on this stack. */
function insertedId(inserted: Array<number | { id: number }>): number | null {
  const first = inserted[0]
  return typeof first === 'object' && first !== null ? Number(first.id) : Number(first ?? 0) || null
}

/**
 * The request as a submission row stores it: scrubbed like the response, so a body-secret VALUE
 * an admin inlined into a template (instead of its placeholder) is stored as the placeholder, and
 * secret_paths is read from the scrubbed body, so a resend substitutes it back exactly where this
 * send carried it. Secrets that cannot be resolved = no body stored (fail closed: a stand-in is
 * never resent). `extra` keys ride beside them (answer_by on a write-ahead row).
 */
async function storedRequest(
  externalApi: number,
  endpointPath: string,
  body: Record<string, unknown> | null,
  extra: Record<string, unknown> = {}
): Promise<{ payload: string; secrets: Record<string, string> | null }> {
  const secrets = await secretsForScrub(externalApi)
  const storedBody =
    body == null || secrets === null ? null : (applyScrub(body, secrets) as Record<string, unknown>)
  return {
    // secret_paths: where the template's real placeholders sit — a resend honours only those.
    payload: JSON.stringify({
      endpoint_path: endpointPath,
      body: storedBody,
      secret_paths: storedBody ? secretPathsOf(storedBody) : [],
      ...extra
    }),
    secrets
  }
}

/**
 * #628 — NULL when this attempt did not fail; otherwise what kind of failure it was, which
 * decides whether a later retry could help. A failed row with no body is a payload template that
 * refused to render: repeating it cannot help (and there is nothing to resend), so it is
 * 'validation' — never on a ladder.
 */
async function submissionErrorClass(
  status: string,
  body: Record<string, unknown> | null,
  httpStatus: number | null | undefined,
  responseBody: unknown,
  error: string | null
): Promise<string | null> {
  if (status !== 'failed') return null
  if (body == null) return 'validation'
  return (await import('./integration-remediation.js')).classifyError(
    httpStatus ?? null,
    responseBody,
    error
  )
}

/** What follows a send's outcome being stored: the record's chip, the activity line, the room. */
async function afterSubmissionRecorded(
  collection: string,
  item: string,
  externalApi: number,
  status: string,
  error: string | null,
  source = 'transition action'
): Promise<void> {
  // #1825: the record's Integrations chip refreshes the moment a push lands.
  announceRecordAspect(collection, item, '$integrations')
  await logActivity({
    action: 'create',
    collection: 'nivaro_erp_submissions',
    item: `${collection}/${item}`,
    user: null,
    comment: `${source} → api:${externalApi} (${status}${error ? `: ${error.slice(0, 120)}` : ''})`
  })
  // A failed partner push says so in the record's chat room (#933), when
  // the room type opted in to activity lines.
  if (status === 'failed') {
    void (async () => {
      try {
        const api = (await db('nivaro_external_apis').where({ id: externalApi }).first('name')) as
          | { name?: string }
          | undefined
        const { postRecordActivity } = await import('./chat-records.js')
        const { getApp } = await import('./io-holder.js')
        const app = getApp()
        if (app)
          await postRecordActivity(
            app,
            collection,
            item,
            `⚠ The push to ${api?.name ?? 'a partner system'} failed${
              error ? `: ${error.slice(0, 200)}` : ''
            }`
          )
      } catch {
        /* decoration */
      }
    })()
  }
}

/**
 * Write-ahead half of a transition push (erp-unanswered.ts): the submission row, stored BEFORE the
 * partner call with status `sending` — the request exactly as recordSubmission stores it, the
 * requester and chain fields, and `answer_by` (when the call can no longer be answering). The
 * outcome columns stay empty until finishSubmission writes them onto this same row; a process
 * that stops mid-call leaves it `sending`, and that row holds the next send of the same push.
 * Null when it could not be written (the caller then records the outcome the old way).
 */
export async function beginSubmission(opts: {
  collection: string
  item: string
  externalApi: number
  endpointPath: string
  body: Record<string, unknown>
  answerBy: Date
  who?: SubmissionRequester
  /** A blocking (order-creating) push: the stale-send alert ranks it highest. */
  blocking?: boolean
  /** A split push's group (erp-split.ts): a re-run skips a group the partner already has. */
  split?: { key: string | null; suffix: string } | null
  /** Which push this is (erp-unanswered.ts pushKeyOf): stored so it holds only itself. */
  pushKey?: string | null
}): Promise<number | null> {
  try {
    const now = new Date()
    const { payload } = await storedRequest(opts.externalApi, opts.endpointPath, opts.body, {
      answer_by: opts.answerBy.toISOString(),
      ...(opts.blocking ? { blocking: true } : {}),
      ...(opts.split ? { split: opts.split } : {}),
      ...(opts.pushKey ? { push_key: opts.pushKey } : {})
    })
    const requesterFields = await requesterInsertFields(
      'nivaro_erp_submissions',
      opts.who?.by ?? null,
      opts.who?.via ?? null
    )
    const inserted = (await db('nivaro_erp_submissions')
      .insert({
        collection: opts.collection,
        item: String(opts.item),
        external_api: opts.externalApi,
        external_ref: null,
        status: SENDING_STATUS,
        attempts: 1,
        last_error: null,
        payload,
        response: null,
        change_signature: null,
        ...requesterFields,
        ...(await chainFields('nivaro_erp_submissions')),
        error_class: null,
        created_at: now,
        updated_at: now
      })
      .returning('id')) as Array<number | { id: number }>
    // The record's Integrations chip shows the send while it is in flight.
    announceRecordAspect(opts.collection, opts.item, '$integrations')
    return insertedId(inserted)
  } catch (err) {
    console.error(
      { err, collection: opts.collection, item: opts.item },
      'failed to record ERP submission before sending'
    )
    return null
  }
}

/**
 * The answer half: the outcome written onto the row beginSubmission stored (status, response,
 * error, signature, error_class), with the side effects recordSubmission has. Returns false when
 * the row could not be written — it then stays `sending`, which is what an unknown outcome is.
 */
export async function finishSubmission(
  submissionId: number,
  outcome: {
    collection: string
    item: string
    externalApi: number
    status: 'pending' | 'accepted' | 'failed'
    error: string | null
    responseBody?: unknown
    signature?: string | null
    httpStatus?: number | null
    /** The partner's reference for what it made (an order / requisition number). */
    externalRef?: string | null
    /** Who sent it, for the activity line ("Fusion requisition push → api:7 (accepted)"). */
    source?: string
  }
): Promise<boolean> {
  try {
    const secrets = await secretsForScrub(outcome.externalApi)
    await db('nivaro_erp_submissions')
      .where({ id: submissionId })
      .update({
        ...(outcome.externalRef != null ? { external_ref: outcome.externalRef } : {}),
        status: outcome.status,
        last_error: outcome.error,
        response: serializeResponseBody(applyScrub(outcome.responseBody, secrets)),
        change_signature: outcome.signature ?? null,
        // A begun row always carries a body: a render failure never reaches the send.
        error_class: await submissionErrorClass(
          outcome.status,
          {},
          outcome.httpStatus,
          outcome.responseBody,
          outcome.error
        ),
        updated_at: new Date()
      })
  } catch (err) {
    console.error(
      { err, submissionId, collection: outcome.collection, item: outcome.item },
      'failed to finish ERP submission — it stays sending'
    )
    return false
  }
  await afterSubmissionRecorded(
    outcome.collection,
    outcome.item,
    outcome.externalApi,
    outcome.status,
    outcome.error,
    outcome.source
  ).catch(() => {})
  return true
}

// ─── Read-only preview (#615 / #616) ────────────────────────────────────────
//
// What a transition's partner pushes WOULD do, without doing it: the same
// applicability gates, guard, context queries and template render the real
// run uses, then a comparison with the payload the partner last received.
// Nothing is sent, written, journaled or opened on the obligation ledger.

export interface ErpActionPreview {
  index: number
  api_id: number | null
  endpoint_path: string | null
  method: string
  blocking: boolean
  push_when: PushWhen | null
  /**
   * would_push   — every gate passes and push_when says send.
   * unchanged    — push_when would hold it back (nothing it watches moved).
   * not_applicable — skip_when_empty / skip_unless_any: not for this record.
   * guard        — a guard rule fails, so the push is skipped.
   * send_skip    — the integration's own send rule (integration_config.skip_sends, e.g. MWF
   *                markets) leaves this record out: the partner never gets it and is owed
   *                nothing. `reason` is the rule's "not sent: …" sentence.
   * not_configured / template_error — the action cannot produce a payload.
   */
  status:
    | 'would_push'
    | 'unchanged'
    | 'not_applicable'
    | 'guard'
    | 'send_skip'
    | 'not_configured'
    | 'template_error'
  reason: string | null
  guard_failed?: { field: string; op: string; value: unknown; actual: unknown } | null
  /** An earlier push on the same transition writes back onto the record
   *  first, so this action's guard and payload may read differently then. */
  after_earlier_writeback: boolean
  body: Record<string, unknown> | null
  /** The newest landed (accepted / pending) push to the same api + endpoint. */
  last: {
    submission_id: number
    status: string
    at: string
    body: unknown
    change_signature: string | null
  } | null
  /** Paths a contract requires that the rendered payload leaves empty. */
  contract_missing: string[]
}

/** Preview cache keys that depend on the record — what a batch caller may seed (ready-to-send). */
export const previewRecordKey = (collection: string, item: string) =>
  `rec:${collection}:${String(item)}`
export const previewLastKey = (
  collection: string,
  item: string,
  apiId: number,
  endpointPath: string
) => `last:${collection}:${String(item)}:${apiId}:${endpointPath}`
export const previewCtxKey = (
  collection: string,
  item: string,
  defs: TransitionActionDef['context'] | undefined
) => `ctx:${collection}:${String(item)}:${JSON.stringify(defs ?? {})}`
/** Record-independent: the context query defs one action runs (its own + its template's). */
const previewCtxDefsKey = (action: TransitionActionDef) =>
  `ctxdefs:${templateKeyOf(action) ?? ''}:${JSON.stringify(action.context ?? {})}`

/** The context query defs an action runs — exported for the ready-to-send batch prefetch. */
export async function previewContextDefs(
  action: TransitionActionDef,
  cache?: Map<string, Promise<unknown>>
): Promise<TransitionActionDef['context']> {
  if (!cache) return contextDefsFor(action)
  const key = previewCtxDefsKey(action)
  let p = cache.get(key) as Promise<TransitionActionDef['context']> | undefined
  if (!p) {
    p = contextDefsFor(action)
    cache.set(key, p)
  }
  return p
}

/** An action's API ref resolved to an id, through the preview cache (ready-to-send). */
export async function previewApiId(
  ref: number | string,
  cache?: Map<string, Promise<unknown>>
): Promise<number | null> {
  if (!cache) return resolveExternalApiId(ref)
  const key = `api:${String(ref)}`
  let p = cache.get(key) as Promise<number | null> | undefined
  if (!p) {
    p = resolveExternalApiId(ref)
    cache.set(key, p)
  }
  return p
}

/**
 * The newest landed push to one endpoint among a record's newest landed submissions (newest
 * first, up to 25 across endpoints — what lastLandedSubmission reads). Pure: the ready-to-send
 * batch reads those rows for many records in one statement and picks with this.
 */
export function pickLastLanded(
  rows: Array<{
    id: number
    status: string
    created_at: Date | string
    payload: string | null
    change_signature: string | null
  }>,
  endpointPath: string
): ErpActionPreview['last'] {
  for (const r of rows) {
    let parsed: { endpoint_path?: string; body?: unknown } | null = null
    try {
      parsed = r.payload ? JSON.parse(r.payload) : null
    } catch {
      parsed = null
    }
    if (!parsed || parsed.endpoint_path !== endpointPath) continue
    return {
      submission_id: Number(r.id),
      status: r.status,
      at: new Date(r.created_at).toISOString(),
      body: parsed.body ?? null,
      change_signature: r.change_signature
    }
  }
  return null
}

async function lastLandedSubmission(
  collection: string,
  item: string,
  apiId: number,
  endpointPath: string
): Promise<ErpActionPreview['last']> {
  try {
    const rows = (await db('nivaro_erp_submissions')
      .where({ collection, item: String(item), external_api: apiId })
      .whereIn('status', ['accepted', 'pending'])
      .orderBy('created_at', 'desc')
      .limit(25)
      .select('id', 'status', 'created_at', 'payload', 'change_signature')) as Array<{
      id: number
      status: string
      created_at: Date | string
      payload: string | null
      change_signature: string | null
    }>
    return pickLastLanded(rows, endpointPath)
  } catch {
    /* history unreadable — reads as "never sent" */
  }
  return null
}

export async function previewErpActions(opts: {
  transition: { id: string; label: string; actions: string | null }
  instance: { collection: string; item: string }
  newStateObj: { key: string; label: string; external_label?: string | null } | null
  userId: string | null
  /** Shared across several transitions (and several records — the ready-to-send board): the
   *  record and each distinct context query set are read once per record, not once per
   *  transition; what does not depend on the record (the API, its secrets and contract, the
   *  template's lookups, the acting person) once for every record. A batch caller may seed the
   *  per-record keys (`previewRecordKey`, `previewLastKey`, `previewCtxKey`) from set reads. */
  cache?: Map<string, Promise<unknown>>
}): Promise<ErpActionPreview[]> {
  const actions = parseActions(opts.transition.actions)
  const { collection, item } = opts.instance
  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!opts.cache) return load()
    let p = opts.cache.get(key) as Promise<T> | undefined
    if (!p) {
      p = load()
      opts.cache.set(key, p)
    }
    return p
  }
  const record = await cached(previewRecordKey(collection, item), async () => {
    try {
      return ((await db(collection).where({ id: item }).first()) ?? {}) as Record<string, unknown>
    } catch {
      return {} as Record<string, unknown>
    }
  })
  const out: ErpActionPreview[] = []
  let earlierWriteback = false
  for (const [index, action] of actions.entries()) {
    if (action.type !== 'erp_submit') {
      if (action.type === 'create_record') earlierWriteback = true
      continue
    }
    const base: ErpActionPreview = {
      index,
      api_id: null,
      endpoint_path: action.endpoint_path ?? null,
      method: action.method ?? 'POST',
      blocking: action.blocking === true,
      push_when: action.push_when ?? null,
      status: 'would_push',
      reason: null,
      guard_failed: null,
      after_earlier_writeback: earlierWriteback,
      body: null,
      last: null,
      contract_missing: []
    }
    if (action.on_success?.set || action.on_success_children?.length) earlierWriteback = true
    const apiId = action.external_api
      ? await cached(`api:${String(action.external_api)}`, () =>
          resolveExternalApiId(action.external_api as number | string)
        )
      : null
    base.api_id = apiId
    let context: Record<string, unknown> = {}
    if (!notConfiguredField(action, apiId)) {
      const ctxDefs = await cached(previewCtxDefsKey(action), () => contextDefsFor(action))
      context = await cached(previewCtxKey(collection, item, ctxDefs), () =>
        buildContext(ctxDefs, item, record, opts.userId)
      )
    }
    const gate = erpActionGateDetail(action, record, context, { apiId })
    if (gate && gate.kind !== 'guard') {
      out.push({
        ...base,
        status: gate.kind === 'not_configured' ? 'not_configured' : 'not_applicable',
        reason: gate.reason
      })
      continue
    }
    // Past not_configured, so the api and endpoint are set.
    const endpointPath = action.endpoint_path as string
    base.last = await cached(previewLastKey(collection, item, apiId as number, endpointPath), () =>
      lastLandedSubmission(collection, item, apiId as number, endpointPath)
    )
    if (gate?.rule) {
      const rule = gate.rule
      out.push({
        ...base,
        status: 'guard',
        reason: gate.reason,
        guard_failed: {
          field: rule.field,
          op: String(rule.op ?? 'eq'),
          value: rule.value ?? null,
          actual: record[rule.field] ?? null
        }
      })
      continue
    }
    const scope = {
      record,
      context,
      state: opts.newStateObj,
      acting_user: await cached(`acting:${opts.userId ?? ''}`, () => actingUser(opts.userId)),
      responses: [],
      response: null
    }
    let body: Record<string, unknown>
    try {
      // The same render as the real push, so the payload signature matches.
      body = await renderActionBody(action, scope, apiId as number, cached)
    } catch (err) {
      out.push({
        ...base,
        status: 'template_error',
        reason: skipReason('template_error', err instanceof Error ? err.message : String(err))
      })
      continue
    }
    // The integration's own "do not send" rules, judged on the rendered body exactly as the
    // real run judges them (same place: after the render, before push_when).
    {
      const { matchSendSkip, sendSkipRules } = await import('./send-skip-rules.js')
      const skipSend = matchSendSkip(
        await cached(`skips:${apiId}`, () => sendSkipRules(apiId as number)),
        body
      )
      if (skipSend) {
        out.push({ ...base, status: 'send_skip', reason: skipSend })
        continue
      }
    }
    // Shown and diffed against the last STORED body, which recordSubmission scrubbed — so scrub
    // the same way (after the signature below, which is taken over the body as sent).
    base.body = applyScrub(
      body,
      await cached(`scrub:${apiId}`, () => secretsForScrub(apiId as number))
    ) as Record<string, unknown>
    if (action.push_when) {
      const signature =
        action.push_when.payload === true
          ? payloadSignature(body)
          : changeSignature(record, action.push_when.fields)
      const go = shouldPush({
        pushWhen: action.push_when,
        stateChanged: !!opts.newStateObj,
        signature,
        lastSignature: base.last?.change_signature ?? null
      })
      if (!go) {
        base.status = 'unchanged'
        base.reason = skipReason(
          'push_when',
          action.push_when.payload === true
            ? 'payload unchanged since the last landed push'
            : `no change in ${(action.push_when.fields ?? []).join(', ') || 'the watched fields'}`
        )
      }
    }
    try {
      const apiRow = await cached(`contract:${apiId}`, async () => {
        return (await db('nivaro_external_apis')
          .where({ id: Number(apiId) })
          .first('outbound_contract')) as { outbound_contract: string | null } | undefined
      })
      const contract = apiRow?.outbound_contract
        ? (JSON.parse(apiRow.outbound_contract) as { required?: string[] })
        : null
      if (contract?.required?.length) {
        base.contract_missing = contract.required.filter((path) => {
          const v = String(path)
            .split('.')
            .reduce<unknown>(
              (cur, seg) =>
                cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined,
              body
            )
          return v === undefined || v === null || v === ''
        })
      }
    } catch {
      /* contract check is advisory */
    }
    out.push(base)
  }
  return out
}

/** What "Send current data" sends for a transition push, or why it cannot. */
export type ErpPushNow =
  | {
      api_id: number
      endpoint_path: string
      /** Stored the way recordSubmission stores a push: scrubbed, so a body-secret VALUE inlined
       *  into a template is its placeholder again (secret_paths are read off this body). */
      body: Record<string, unknown>
      state: { key: string; label: string }
      transition_label: string
    }
  | { refused: string }

/**
 * "Send current data" for a push a transition makes (army 11 — the MWF state push): the
 * erp_submit action, on a transition INTO the record's current state, that sends to this
 * api + endpoint — rendered exactly as that push renders it: the action's own context query
 * (over its template's lookups) for the record as it is now, the current state as `state`,
 * the clicking person as `acting_user`, and the action's own gates (skip_when_empty, guard…).
 * `push_when` is not consulted: a person asked to send. Builds; never sends.
 * `states` narrows which current states qualify (a kind for the completion push only, or for
 * every state but completion).
 */
export async function buildErpPushForCurrentState(opts: {
  collection: string
  item: string
  apiName: string
  endpointPath: string
  userId: string | null
  states?: { only?: string[]; except?: string[] }
}): Promise<ErpPushNow> {
  const { collection, item } = opts
  const instance = (await db('nivaro_workflow_instances')
    .where({ collection, item: String(item) })
    .orderBy('id', 'desc')
    .first('template', 'current_state')) as
    | { template: string; current_state: string | null }
    | undefined
  if (!instance?.current_state) return { refused: 'this record is not in a workflow state' }
  const state = (await db('nivaro_workflow_states')
    .where({ id: instance.current_state })
    .first('id', 'key', 'label', 'external_label')) as
    | { id: string; key: string; label: string; external_label?: string | null }
    | undefined
  if (!state) return { refused: 'the record’s current state no longer exists' }
  if (opts.states?.only?.length && !opts.states.only.includes(state.key)) {
    return { refused: `this send is not made in “${state.label}”` }
  }
  if (opts.states?.except?.includes(state.key)) {
    return { refused: `this send is not made in “${state.label}”` }
  }
  const apiRow = (await db('nivaro_external_apis').where({ name: opts.apiName }).first('id')) as
    | { id: number }
    | undefined
  if (!apiRow) return { refused: `${opts.apiName} is not set up on this instance` }
  const apiId = Number(apiRow.id)

  const transitions = (await db('nivaro_workflow_transitions')
    .where({ template: instance.template, to_state: instance.current_state })
    .orderBy('sort', 'asc')
    .select('id', 'label', 'actions')) as Array<{
    id: string
    label: string | null
    actions: string | null
  }>
  let found: { action: TransitionActionDef; label: string } | null = null
  for (const t of transitions) {
    for (const a of parseActions(t.actions)) {
      if (a.type !== 'erp_submit' || a.endpoint_path !== opts.endpointPath || !a.external_api) {
        continue
      }
      if ((await resolveExternalApiId(a.external_api)) !== apiId) continue
      found = { action: a, label: String(t.label ?? '') }
      break
    }
    if (found) break
  }
  if (!found) {
    return {
      refused: `no step into “${state.label}” sends this to ${opts.apiName}, so there is nothing current to send`
    }
  }

  const record = (await db(collection).where({ id: item }).first()) as
    | Record<string, unknown>
    | undefined
  if (!record) return { refused: 'this record no longer exists' }
  const context = await buildContext(await contextDefsFor(found.action), item, record, opts.userId)
  const gate = erpActionGateDetail(found.action, record, context, { apiId })
  if (gate) return { refused: gate.reason }
  const scope = {
    record,
    context,
    state: { key: state.key, label: state.label, external_label: state.external_label ?? null },
    acting_user: await actingUser(opts.userId),
    responses: [],
    response: null
  }
  // The same render as the real push (a saved template wins over inline Liquid).
  const body = await renderActionBody(found.action, scope, apiId)
  const secrets = await secretsForScrub(apiId)
  // Fail closed like recordSubmission: secrets that cannot be resolved = nothing stored or sent.
  if (secrets === null) return { refused: `${opts.apiName}'s secrets could not be read` }
  return {
    api_id: apiId,
    endpoint_path: opts.endpointPath,
    body: applyScrub(body, secrets) as Record<string, unknown>,
    state: { key: state.key, label: state.label },
    transition_label: found.label
  }
}
