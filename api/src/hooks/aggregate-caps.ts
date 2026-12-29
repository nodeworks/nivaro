import type { FastifyInstance } from 'fastify'
import { insertReturningRow } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { writeFormulaInputs } from '../lib/write-formula.js'
import { emitNotification } from '../plugins/socketio.js'
import { pendingAddendumIncrease } from '../services/addendum-caps.js'
import { chainFields } from '../services/chain-columns.js'
import { getFields } from '../services/collections.js'
import { applyWorkspaceScope, applyWriteComputedFields } from '../services/items.js'
import { applyRowFilter, getRowFilter } from '../services/permissions.js'
import { getAiCollectionSettings } from './ai-validation.js'
import type { HookContext } from './registry.js'
import { hooks } from './registry.js'

// ---------------------------------------------------------------------------
// Aggregate cap validation — `sum_cap` rules
//
// A `sum_cap` rule is a typed entry inside the same
// `nivaro_ai_collection_settings.validation_rules` array used by AI content
// validation (see ai-validation.ts). It caps the sum of `sum_field` across
// rows sharing a `group_by` value against a value read off the related
// parent record — the parent collection is resolved via the M2O relation
// named by `cap.relation` (a field on this collection) through
// `nivaro_relations`.
//
// 'block' severity throws CapValidationError (422, structured violations,
// forwarded to clients via the server.ts error handler); 'warn' notifies the
// acting user without stopping the write — mirroring the AI soft-notify path.
// ---------------------------------------------------------------------------

export interface SumCapRule {
  type: 'sum_cap'
  severity: 'block' | 'warn'
  sum_field: string
  group_by: string
  cap: { relation: string; field: string }
  message: string
  /** Shown when the parent's cap figure is 0 — the real cause (e.g. "the line's quantity is 0"). */
  zero_cap_hint?: string
}

export function isSumCapRule(raw: unknown): raw is SumCapRule {
  if (!raw || typeof raw !== 'object') return false
  const r = raw as Record<string, unknown>
  if (r.type !== 'sum_cap') return false
  if (r.severity !== 'block' && r.severity !== 'warn') return false
  if (typeof r.sum_field !== 'string' || !r.sum_field) return false
  if (typeof r.group_by !== 'string' || !r.group_by) return false
  if (typeof r.message !== 'string') return false
  if (!r.cap || typeof r.cap !== 'object') return false
  const cap = r.cap as Record<string, unknown>
  if (typeof cap.relation !== 'string' || !cap.relation) return false
  if (typeof cap.field !== 'string' || !cap.field) return false
  return true
}

export interface CapViolation {
  rule: string
  field: string
  explanation: string
}

export class CapValidationError extends Error {
  statusCode = 422
  code = 'VALIDATION_CAP_EXCEEDED'
  violations: CapViolation[]

  constructor(violations: CapViolation[]) {
    // The sentence a person reads: the rule's own words and the figures
    // (army6 I15 — "Aggregate cap exceeded … (25500 exceeds cap of 25000)"
    // was jargon with raw numbers). The code stays VALIDATION_CAP_EXCEEDED.
    super(
      violations
        .map((v) => v.explanation)
        .join('; ')
        .slice(0, 1000)
    )
    this.violations = violations
  }
}

/** "$25,500.00" for a currency field, "25,500" / "25,500.5" otherwise. */
export function formatCapFigure(n: number, currency: boolean): string {
  const r = Math.round(n * 100) / 100
  return currency
    ? r.toLocaleString('en-US', { style: 'currency', currency: 'USD' })
    : r.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** "<rule message>: the total would be $25,500.00, over its $25,000.00 cap". */
export function capExplanation(
  message: string,
  total: number,
  cap: number,
  currency: boolean
): string {
  const head = message.trim().replace(/[.:;]\s*$/, '')
  const figures = `the total would be ${formatCapFigure(total, currency)}, over its ${formatCapFigure(cap, currency)} cap`
  return head ? `${head}: ${figures}` : figures.charAt(0).toUpperCase() + figures.slice(1)
}

/** The cap is 0: append why — the rule's own `zero_cap_hint`, else a plain "<cap field> is 0". */
export function zeroCapExplanation(
  explanation: string,
  rule: { cap: { field: string }; zero_cap_hint?: string },
  currency: boolean
): string {
  const hint = typeof rule.zero_cap_hint === 'string' ? rule.zero_cap_hint.trim() : ''
  const why =
    hint || `its ${rule.cap.field.replace(/_/g, ' ')} is ${currency ? '$0.00' : '0'} — set it first`
  return `${explanation.replace(/[.\s]+$/, '')}. ${why.charAt(0).toUpperCase()}${why.slice(1)}`
}

async function isCurrencyField(collection: string, field: string): Promise<boolean> {
  const fields = await getFields(collection).catch(() => [])
  const opts = (fields.find((f) => f.field === field)?.options ?? null) as Record<
    string,
    unknown
  > | null
  return !!opts && (opts.format === 'currency' || typeof opts.currency === 'string')
}

let _app: FastifyInstance | null = null

export function setApp(app: FastifyInstance) {
  _app = app
}

// Mirrors ai-validation.ts's soft-notify path: an in-app notification for the
// acting user, never blocking the write.
async function notifyValidationWarning(
  recipient: string,
  subject: string,
  message: string,
  collection: string,
  item: string | null
) {
  const now = new Date()
  try {
    const rows = [
      await insertReturningRow(db, 'nivaro_notifications', {
        ...(await chainFields('nivaro_notifications')),
        recipient,
        subject,
        status: 'inbox',
        timestamp: now,
        sender: null,
        message: message.slice(0, 500),
        collection,
        item
      })
    ]

    if (_app?.io) {
      emitNotification(_app.io, recipient, {
        id: rows[0]?.id ?? null,
        subject,
        message: message.slice(0, 200),
        collection,
        item,
        sender: null,
        timestamp: now
      })
    }
  } catch (err) {
    console.error({ err, recipient, collection }, 'Aggregate cap warning notification failed')
  }
}

/** Resolve the parent collection of an M2O field via nivaro_relations. */
async function resolveM2oParent(collection: string, field: string): Promise<string | null> {
  const rel = (await db('nivaro_relations')
    .where({ many_collection: collection, many_field: field })
    .whereNull('junction_field')
    .first()) as { one_collection: string | null } | undefined
  return rel?.one_collection ?? null
}

/**
 * Evaluate one sum_cap rule against a create/update payload.
 * NULL group value or NULL parent cap both skip silently (nothing to cap
 * against). Throws CapValidationError for 'block' severity when the running
 * total exceeds the cap; 'warn' severity notifies the acting user instead.
 *
 * Scoping: before-hooks run ahead of items.ts's own workspace/row-filter scoped
 * previousData fetch (see updateOne, services/items.ts:1690-1698), so this hook
 * must derive and apply the SAME scope itself — otherwise an update targeting
 * another workspace's row id would reach the cap arithmetic (and leak a 422
 * vs. 404 boolean oracle, plus the cap/total amounts) before the write path's
 * own 404 check ever runs. The current-row fetch mirrors updateOne exactly
 * (applyWorkspaceScope + getRowFilter/applyRowFilter, keyed off
 * ctx.req.workspaceId + ctx.user) so its visibility matches the write path's
 * own 404 semantics. The SUM query is workspace-scoped only — see the comment
 * at its call site for why the row filter must NOT apply there.
 */
export async function evaluateSumCapRule(rule: SumCapRule, ctx: HookContext): Promise<void> {
  const payload = ctx.payload ?? {}
  const currentId = ctx.action === 'update' ? ctx.keys?.[0] : undefined
  const workspaceId = ctx.req?.workspaceId ?? undefined
  const rowFilter = ctx.user ? await getRowFilter(ctx.user, ctx.action, ctx.collection) : null

  let currentRow: Record<string, unknown> | undefined
  if (currentId != null) {
    const currentRowQuery = db(ctx.collection).where({ id: currentId })
    await applyWorkspaceScope(currentRowQuery, ctx.collection, workspaceId)
    if (rowFilter)
      applyRowFilter(currentRowQuery, rowFilter, ctx.user as NonNullable<typeof ctx.user>)
    currentRow = (await currentRowQuery.first()) as Record<string, unknown> | undefined
    // Invisible under this scope — the write path's own previousData fetch
    // (run right after this hook) will 404. Never throw or leak from here.
    if (!currentRow) return
  }

  const groupValue = payload[rule.group_by] ?? currentRow?.[rule.group_by] ?? null
  if (groupValue == null) return

  // The sum field may be WRITE-COMPUTED (a `total` = its parts added up) and
  // this hook runs BEFORE items.ts applies those formulas — a grid that sends
  // only the parts would otherwise be judged on the stale stored
  // total (or 0 on create). Re-derive it over the merged row; a caller who
  // sent the field explicitly still wins when no formula owns it.
  const merged: Record<string, unknown> = { ...(currentRow ?? {}), ...payload }
  await applyWriteComputedFields(ctx.collection, merged, merged).catch(() => {})
  // A new row has no stored parts: a part the caller left out is empty, not
  // unknown. `january + … + december` over a forecast that sends only January
  // used to read as no figure, so the cap judged 0 and never refused a new row
  // (EFP #1392). Fill the formula's missing inputs with 0 and derive again.
  if (!currentRow && merged[rule.sum_field] == null) {
    let def: { computed_type?: string | null; computed_formula?: string | null } | undefined
    try {
      def = await db('nivaro_fields')
        .where({ collection: ctx.collection, field: rule.sum_field })
        .first('computed_type', 'computed_formula')
    } catch {
      def = undefined
    }
    if (def?.computed_type === 'write' && def.computed_formula) {
      const filled: Record<string, unknown> = { ...merged }
      for (const k of writeFormulaInputs(def.computed_formula)) if (filled[k] == null) filled[k] = 0
      await applyWriteComputedFields(ctx.collection, filled, filled).catch(() => {})
      merged[rule.sum_field] = filled[rule.sum_field]
    }
  }
  const incomingRaw = merged[rule.sum_field] ?? 0
  const incoming = Number(incomingRaw ?? 0)

  // Workspace-scoped only — NOT row-filtered. The cap is a data-integrity
  // constraint over the whole group within the workspace; a caller's
  // visibility filter (e.g. `owner = $CURRENT_USER`) must not narrow the
  // group total, or the cap silently becomes per-user instead of per-group
  // and a genuinely over-cap group sails through. The SUM result itself is
  // never returned to the caller, only folded into the violation explanation
  // (or the pass/fail decision) — acceptable to compute over rows the caller
  // can't otherwise see.
  const sumQuery = db(ctx.collection).where(rule.group_by, groupValue as never)
  await applyWorkspaceScope(sumQuery, ctx.collection, workspaceId)
  if (currentId != null) sumQuery.whereNot({ id: currentId })
  const sumRow = (await sumQuery.sum(`${rule.sum_field} as v`).first()) as
    | { v: string | number | null }
    | undefined
  const existingSum = Number(sumRow?.v ?? 0)
  const total = existingSum + incoming

  // nivaro_relations is global schema metadata, not workspace data — left unscoped.
  const parentCollection = await resolveM2oParent(ctx.collection, rule.cap.relation)
  if (!parentCollection) return

  // Reading the parent row, not writing it — 'read' is the right action here
  // (matches readOne's own getRowFilter(user, 'read', collection) call).
  const parentRowFilter = ctx.user ? await getRowFilter(ctx.user, 'read', parentCollection) : null
  const parentQuery = db(parentCollection).where({ id: groupValue }).select(rule.cap.field)
  await applyWorkspaceScope(parentQuery, parentCollection, workspaceId)
  if (parentRowFilter)
    applyRowFilter(parentQuery, parentRowFilter, ctx.user as NonNullable<typeof ctx.user>)
  const parentRow = (await parentQuery.first()) as Record<string, unknown> | undefined
  // Parent row invisible under this scope — same as a NULL cap: skip silently.
  const capRaw = parentRow?.[rule.cap.field]
  if (capRaw == null) return
  let cap = Number(capRaw)

  // Half-cent tolerance, same as the client twin (InlineTableField sum_cap):
  // a client that adds line amounts in JS sends float noise (10854.960000000001
  // against a cap of 10854.96) that must not read as over the cap.
  if (total <= cap + 0.005) return
  // A group that is ALREADY over the cap (legacy data, a lowered cap) must
  // stay editable: a write that does not raise the group total — lowering a
  // row, or a no-op re-save — passes. Only a write that pushes the total
  // further past the cap is refused.
  const before = existingSum + Number(currentRow?.[rule.sum_field] ?? 0)
  if (currentId != null && total <= before + 0.005) return
  // An addendum still in approval may raise the parent's figure: the cap is what
  // the record will be once it completes. Read only when the write would be refused.
  const increase = await pendingAddendumIncrease(
    parentCollection,
    groupValue as string | number,
    rule.cap.field
  ).catch(() => 0)
  if (increase > 0) {
    cap += increase
    if (total <= cap + 0.005) return
  }

  const currency = await isCurrencyField(ctx.collection, rule.sum_field)
  let explanation = capExplanation(rule.message, total, cap, currency)
  // A cap of 0 is almost always a parent that has no figure yet (an EFP line with quantity 0):
  // say that, not only "over its $0.00 cap" (Rob 2026-11-18 — MWF bids failed with the cap
  // message while the real cause was the line's quantity).
  if (Math.abs(cap) < 0.005) explanation = zeroCapExplanation(explanation, rule, currency)

  if (rule.severity === 'block') {
    throw new CapValidationError([{ rule: 'sum_cap', field: rule.sum_field, explanation }])
  }

  if (ctx.user?.id) {
    const item = currentId != null ? String(currentId) : null
    await notifyValidationWarning(
      ctx.user.id,
      'A total is over its cap',
      explanation,
      ctx.collection,
      item
    ).catch(() => {})
  }
}

export function registerAggregateCapHooks() {
  const evaluate = async (ctx: HookContext) => {
    if (ctx.collection.startsWith('nivaro_')) return
    if (!ctx.payload) return

    const settings = await getAiCollectionSettings(ctx.collection).catch(() => null)
    if (!settings) return

    const rules = settings.validation_rules.filter(isSumCapRule)
    if (rules.length === 0) return

    for (const rule of rules) {
      await evaluateSumCapRule(rule, ctx)
    }
  }

  hooks.before('*', 'create', evaluate)
  hooks.before('*', 'update', evaluate)
}
