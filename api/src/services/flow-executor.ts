import { randomUUID } from 'node:crypto'
import type { FastifyBaseLogger } from 'fastify'
import addressparser from 'nodemailer/lib/addressparser'
import { adminBaseUrl } from '../admin-base.js'
import { db } from '../db/index.js'
import { errorText } from '../lib/db-refusal.js'
import { assertSafeUrl, fetchGuardedInCloud } from '../lib/ssrf.js'
import { activityGroupKey, withActivityScope } from './activity-scope.js'
import { registerAppKeyed } from './app-forget.js'
import { appKey } from './app-keyed.js'
import {
  protectTemplatePlaceholders,
  scrubbedBodyMessage,
  scrubbedExcerpt
} from './body-secrets.js'
import { withChainStep } from './chain.js'
import { chainFields } from './chain-columns.js'
import { isMultiTenant, isNivaroCloud } from './deployment-mode.js'
import { callExternalApi } from './external-apis.js'
import { runIsolatedScript, ScriptBusyError } from './flow-script-isolated.js'
import { flowScriptsOnShared } from './flow-script-limits.js'
import { resolveSweepItems } from './flow-sweep-items.js'
import {
  getByPath,
  isRichTextField,
  resolveBodyTemplate,
  resolveHtmlTemplate,
  resolveJsonTemplate,
  resolveTemplate,
  resolveUrlTemplate
} from './flow-template-render.js'
import { renderMailTemplate, sendRawMail } from './mail.js'
import {
  NOTIFY_CATEGORIES,
  NOTIFY_CATEGORY_LABELS,
  notifyUser,
  withoutPartnerAddresses
} from './notification-channels.js'
import { roomListeners } from './realtime-board.js'
import { announceAutomation, flowRecordOf } from './record-events.js'
import { tenantScopedRoom } from './tenant-rooms.js'
import { noteTrafficSourceRun, type TrafficSource, withTrafficSource } from './traffic-source.js'
import { flowTriggerKey, noteFlowTrigger } from './traffic-taps/sources.js'
import { detectDefaultBodyRejection } from './workflow-actions.js'

interface FlowOperation {
  id: string
  flow: string
  name: string
  key: string
  type: string
  position_x: number
  position_y: number
  options: string | null
  resolve: string | null
  reject: string | null
}

export interface FlowTraceStep {
  key: string
  name: string
  type: string
  status: 'resolve' | 'reject' | 'async'
  preview?: unknown
}

export interface ExecutionContext {
  flowId: string
  flowName: string
  trigger: string
  payload: Record<string, unknown>
  log: FastifyBaseLogger
  userId?: string
  /** Test mode: side-effect ops (mail/notification/webhook/external-api/custom)
   *  render but don't send — a preview lands in the trace instead. */
  dryRun?: boolean
  /** When provided, executeFlow appends one step per executed operation. */
  trace?: FlowTraceStep[]
  /** The flow runs before a record is saved and the write waits for it (a before-event flow that
   *  returns its payload): a script step waits for a slot at most 10 s, then the write is refused
   *  with 503 FLOW_SCRIPT_BUSY (review N7). */
  blocking?: boolean
}

/** A before-save flow's script step got no slot in time: the write is refused, nothing written. */
export class FlowScriptBusyError extends Error {
  statusCode = 503
  code = 'FLOW_SCRIPT_BUSY'
  constructor() {
    super(
      'This change was not saved: too many automation scripts are running right now. Try again in a moment.'
    )
  }
}

type FlowData = Record<string, unknown>

// ─── Helpers ──────────────────────────────────────────────────────────────────

// getByPath + the per-destination renderers (text / URL / JSON / form / HTML) live in
// flow-template-render.ts (M26).

function parseOpts(op: FlowOperation): Record<string, unknown> {
  if (!op.options) return {}
  try {
    return JSON.parse(op.options) as Record<string, unknown>
  } catch {
    return {}
  }
}

// ─── Operation handlers ───────────────────────────────────────────────────────

async function runLog(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const level = (opts.level as string) ?? 'info'
  const raw = (opts.message as string) ?? op.name
  const message = resolveTemplate(raw, data)
  const meta = { flowId: ctx.flowId, flowName: ctx.flowName, key: op.key }

  if (level === 'warn') ctx.log.warn(meta, message)
  else if (level === 'error') ctx.log.error(meta, message)
  else if (level === 'debug') ctx.log.debug(meta, message)
  else ctx.log.info(meta, message)

  return { status: 'resolve' as const, output: data }
}

async function runCondition(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const fieldPath = (opts.field as string) ?? ''
  const operator = (opts.operator as string) ?? 'eq'
  const compareValue = opts.value
  const fieldValue = getByPath(data, fieldPath)

  let result: boolean
  switch (operator) {
    case 'eq':
      result = fieldValue == compareValue
      break
    case 'neq':
      result = fieldValue != compareValue
      break
    case 'gt':
      result = Number(fieldValue) > Number(compareValue)
      break
    case 'gte':
      result = Number(fieldValue) >= Number(compareValue)
      break
    case 'lt':
      result = Number(fieldValue) < Number(compareValue)
      break
    case 'lte':
      result = Number(fieldValue) <= Number(compareValue)
      break
    case 'contains':
      result = String(fieldValue).includes(String(compareValue))
      break
    case 'startsWith':
      result = String(fieldValue).startsWith(String(compareValue))
      break
    case 'endsWith':
      result = String(fieldValue).endsWith(String(compareValue))
      break
    case 'in': {
      const list = String(compareValue)
        .split(',')
        .map((s) => s.trim())
      result = list.includes(String(fieldValue))
      break
    }
    case 'notIn': {
      const list = String(compareValue)
        .split(',')
        .map((s) => s.trim())
      result = !list.includes(String(fieldValue))
      break
    }
    case 'exists':
      result = fieldValue !== null && fieldValue !== undefined
      break
    case 'notExists':
      result = fieldValue === null || fieldValue === undefined
      break
    default:
      result = false
  }

  ctx.log.debug(
    { flowId: ctx.flowId, key: op.key, fieldPath, operator, fieldValue, result },
    'Condition evaluated'
  )
  return { status: (result ? 'resolve' : 'reject') as 'resolve' | 'reject', output: data }
}

export const EXEC_SCRIPT_CLOUD_REFUSAL =
  'Script operations are not available on a cloud instance. Use a Transform, Condition or Item operation instead.'

export const EXEC_SCRIPT_SHARED_OFF_REFUSAL =
  'Script operations are off on this shared deployment. Its operator can turn them on; until then use a Transform, Condition or Item operation instead.'

/** The exec-script operation (exported for tests). */
export async function runExecScript(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const code = (opts.code as string) ?? ''
  const timeoutMs = (opts.timeout_ms as number) ?? 5000

  if (!code.trim()) return { status: 'resolve' as const, output: data }

  // C2 (security audit 2026-10-27): Nivaro Cloud tenants share one process with strangers — no
  // tenant runs code there. Everywhere else each script runs in a child process of its own
  // (flow-script-isolated.ts: permission model, empty env, no network, memory/time/slot caps); a
  // Hub shared deployment only when its operator opted in (FLOW_SCRIPTS_ON_SHARED=on).
  if (isNivaroCloud()) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'exec-script refused in cloud mode')
    return {
      status: 'reject' as const,
      output: { ...data, $error: EXEC_SCRIPT_CLOUD_REFUSAL }
    }
  }
  const shared = isMultiTenant()
  if (shared && !flowScriptsOnShared()) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'exec-script off on this shared deployment')
    return {
      status: 'reject' as const,
      output: { ...data, $error: EXEC_SCRIPT_SHARED_OFF_REFUSAL }
    }
  }

  const scriptLog = {
    info: (msg: string) => ctx.log.info({ flowId: ctx.flowId, key: op.key }, `[script] ${msg}`),
    warn: (msg: string) => ctx.log.warn({ flowId: ctx.flowId, key: op.key }, `[script] ${msg}`),
    error: (msg: string) => ctx.log.error({ flowId: ctx.flowId, key: op.key }, `[script] ${msg}`),
    debug: (msg: string) => ctx.log.debug({ flowId: ctx.flowId, key: op.key }, `[script] ${msg}`)
  }

  try {
    // Never in the API process (re-review P1): every deployment runs the script in a child
    // process of its own (flow-script-isolated.ts); a dedicated app keeps binary types and its
    // heap budget there.
    const output = (await runIsolatedScript(code, data, scriptLog, timeoutMs, {
      dedicated: !shared,
      blocking: ctx.blocking === true
    })) as FlowData

    ctx.log.debug({ flowId: ctx.flowId, key: op.key }, 'Script executed')
    return { status: 'resolve' as const, output }
  } catch (err) {
    // A before-save flow never lets the write through on a step that did not run.
    if (ctx.blocking && err instanceof ScriptBusyError) {
      ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'Script step busy: write refused')
      throw new FlowScriptBusyError()
    }
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'Script execution failed')
    return { status: 'reject' as const, output: { ...data, $error: errorText(err) } }
  }
}

/**
 * A mail op's `to` as the list of bare addresses it names, each once, lower case, plus how many
 * were dropped. The field is cut into segments at `,` `;` and line breaks (never inside a quoted
 * display name or angle brackets); per segment:
 *  - every whitespace token already a bare addr-spec (`a@x.com b@y.com`, tabs): those tokens;
 *  - anything else (display names, quotes, brackets, groups): the mailer's own parser
 *    (nodemailer addressparser), keeping only the bare addr-specs it yields.
 * `dropped` counts every `@` word that was not kept (one the parser folded into a display name,
 * one that is not a plain address) and every entry with no address at all, so the caller warns.
 * Either way the answer holds only strict addr-specs: what is judged is exactly what is sent.
 */
export function parseMailAddresses(to: string): { addresses: string[]; dropped: number } {
  const kept: string[] = []
  let dropped = 0
  for (const segment of mailSegments(String(to ?? ''))) {
    const tokens = segment.split(/\s+/).filter((t) => t !== '')
    if (tokens.length === 0) continue
    if (tokens.every((t) => isStrictAddrSpec(t))) {
      for (const t of tokens) kept.push(t.toLowerCase())
      continue
    }
    let parsed: Array<{ address?: string }>
    try {
      parsed = addressparser(segment, { flatten: true })
    } catch {
      parsed = []
    }
    const mine = new Set<string>()
    for (const a of parsed) {
      const address = String(a.address ?? '')
        .trim()
        .toLowerCase()
      if (isStrictAddrSpec(address)) mine.add(address)
      else if (!address.includes('@')) dropped++
    }
    for (const word of segment.split(/[\s<>()":]+/))
      if (word.includes('@') && !mine.has(word.toLowerCase())) dropped++
    kept.push(...mine)
  }
  return { addresses: [...new Set(kept)], dropped }
}

/** `raw` cut at `,` `;` and line breaks outside double quotes and angle brackets. */
function mailSegments(raw: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  let angle = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (quoted && c === '\\' && i + 1 < raw.length) {
      cur += c + raw[++i]
      continue
    }
    if (c === '"' && !angle) quoted = !quoted
    else if (c === '<' && !quoted) angle = true
    else if (c === '>' && !quoted) angle = false
    if (!quoted && !angle && (c === ',' || c === ';' || c === '\n' || c === '\r')) {
      out.push(cur)
      cur = ''
      continue
    }
    cur += c
  }
  out.push(cur)
  return out
}

/** A bare addr-spec and nothing else: a dot-atom local part (RFC 5321 atext and dots) and a
 *  host name. No `:` (group syntax), `\`, brackets, quotes or spaces that the mailer's parser
 *  could read differently. Anything else is not sent as typed. */
const STRICT_ADDR_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/

/** STRICT_ADDR_RE, and the mailer's own parser reads the address back as exactly that one
 *  address (no display name): what is judged is what the mailer will send to. */
function isStrictAddrSpec(a: string): boolean {
  if (!STRICT_ADDR_RE.test(a)) return false
  try {
    const back = addressparser(a, { flatten: true })
    return (
      back.length === 1 &&
      !back[0].name &&
      String(back[0].address ?? '').toLowerCase() === a.toLowerCase()
    )
  } catch {
    return false
  }
}

/**
 * A mail / notification op's optional `exclude` (templated, #army4 2026-11-05):
 * addresses and/or user ids to leave out — `"{{actor_email}}"` keeps the person
 * who acted from being told about their own Submit / Approve. Lower-cased
 * addresses + upper-cased ids; an id also excludes its account's address.
 * Only ever NARROWS a send.
 */
export async function resolveExclusions(
  raw: unknown,
  data: FlowData
): Promise<{ emails: Set<string>; ids: Set<string> }> {
  const out = { emails: new Set<string>(), ids: new Set<string>() }
  if (typeof raw !== 'string' || !raw.trim()) return out
  for (const token of splitTokens(resolveTemplate(raw, data))) {
    if (token.includes('@')) out.emails.add(token.toLowerCase())
    else out.ids.add(token.toUpperCase())
  }
  if (out.ids.size > 0) {
    try {
      const rows = (await db('nivaro_users')
        .whereIn('id', [...out.ids])
        .select('id', 'email')) as Array<{ id: string; email: string | null }>
      for (const r of rows) if (r.email) out.emails.add(String(r.email).toLowerCase())
    } catch {
      /* ids alone still exclude notification recipients */
    }
  }
  return out
}

/** Comma / semicolon / whitespace separated tokens, deduped, blanks dropped. */
export function splitTokens(value: string): string[] {
  return [
    ...new Set(
      String(value ?? '')
        .split(/[,;\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
    )
  ]
}

/**
 * Why THIS address is on a flow mail: the trigger payload's
 * `recipient_reasons` (owners, by the transition payload) first, then the
 * record's own people (creator / contacts, expanded by the flow's item-read
 * step). Null when nothing explains it — the footer then stays silent
 * rather than inventing a reason.
 */
function reasonForRecipient(email: string, data: Record<string, unknown>): string | null {
  const key = email.trim().toLowerCase()
  const reasons = data.recipient_reasons as Record<string, string> | undefined
  if (reasons && typeof reasons[key] === 'string') return reasons[key]
  const rec = data.record as Record<string, unknown> | undefined
  // item-read stores dotted fields FLAT ('creator.email'); a harness payload
  // carries the nested object. Read either shape.
  const emailAt = (field: string): string | null => {
    const v = rec?.[field]
    if (v && typeof v === 'object' && typeof (v as { email?: unknown }).email === 'string')
      return String((v as { email: string }).email).toLowerCase()
    const flat = rec?.[`${field}.email`]
    return typeof flat === 'string' && flat.includes('@') ? flat.toLowerCase() : null
  }
  if (emailAt('creator') === key || emailAt('user_created') === key)
    return 'you created this record'
  if (emailAt('additional_contact') === key) return 'you are the additional contact on this record'
  if (emailAt('internal_contact') === key) return 'you are the internal contact on this record'
  return null
}

/**
 * May a flow call this URL? Cloud mode: only when the SSRF guard passes (private hosts and the
 * metadata endpoint refused). Self-hosted: always — admin-authored flows, like external API
 * configs, reach internal services on purpose (`fetchGuardedInCloud`).
 */
async function outboundUrlAllowed(url: string): Promise<boolean> {
  if (!isMultiTenant()) return true
  try {
    await assertSafeUrl(url)
    return true
  } catch {
    return false
  }
}

/** The flow record's rich-text field names (WYSIWYG / markdown), or an empty set. */
async function richTextFieldsOf(dataRec: Record<string, unknown>): Promise<Set<string>> {
  const col = dataRec.subject_collection ?? dataRec.collection
  if (typeof col !== 'string' || !col) return new Set()
  try {
    const { getFields } = await import('./collections.js')
    const fields = await getFields(col)
    return new Set(fields.filter(isRichTextField).map((f) => f.field))
  } catch {
    return new Set()
  }
}

async function runMail(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const rawTo = resolveTemplate((opts.to as string) ?? '', data)
  // Optional `category` op option pins the recipient's notification-rules
  // row (reports / workflow / alerts …) instead of sniffing the subject.
  const category = NOTIFY_CATEGORIES.find((c) => c === opts.category)
  // The recipients, parsed the way the mailer parses them (display names, quoted commas, groups)
  // and rebuilt from the kept addresses: what is judged below is exactly what is sent.
  // `exclude` narrows the list (never adds): the actor, an address already told.
  const excluded = await resolveExclusions(opts.exclude, data)
  const parsedTo = parseMailAddresses(rawTo)
  if (parsedTo.dropped > 0)
    ctx.log.warn(
      { flowId: ctx.flowId, key: op.key, dropped: parsedTo.dropped, reason: 'not a plain address' },
      'Mail operation: recipients that are not a plain address were left out'
    )
  const listed = parsedTo.addresses.filter((a) => !excluded.emails.has(a))
  // Partner accounts get partner mail only (notification-channels.ts partnerRecipientVerdict):
  // `{{actor_email}}` after a partner's move, or an owner list, never mails them internal text.
  // `recipients` is exactly what is judged AND sent: handed to the mailer as an array (never
  // re-joined and re-split) and used by the split, preview and rolePicked paths alike.
  let recipients: string[]
  try {
    recipients = await withoutPartnerAddresses(listed, category)
  } catch (err) {
    // A recipient's account could not be checked: the step fails visibly with a coded error
    // (retryable), never a silent drop and never "every recipient excluded".
    ctx.log.warn(
      { flowId: ctx.flowId, key: op.key, code: (err as { code?: string }).code },
      'Mail operation: a recipient could not be checked, nothing sent'
    )
    return { status: 'reject' as const, output: { ...data, $error: errorText(err) } }
  }
  const to = recipients.join(', ')
  // Templated to separators only (`{{a}}, {{b}}` with both empty): nobody to tell, quietly, as
  // an empty list always was.
  if (rawTo && rawTo.replace(/[,;\s]+/g, '') === '') {
    ctx.log.info(
      { flowId: ctx.flowId, key: op.key },
      'Mail operation: no recipient after templating, nothing to send'
    )
    return { status: 'resolve' as const, output: data }
  }
  if (rawTo && parsedTo.addresses.length === 0) {
    // Not one address the mailer could be handed: a broken template or list, never "excluded".
    ctx.log.warn(
      { flowId: ctx.flowId, key: op.key, reason: 'no sendable address' },
      'Mail operation: no sendable address, nothing sent'
    )
    return { status: 'reject' as const, output: { ...data, $error: 'no sendable address' } }
  }
  if (rawTo && !to) {
    ctx.log.info(
      { flowId: ctx.flowId, key: op.key },
      'Mail operation: every recipient excluded, nothing to send'
    )
    return { status: 'resolve' as const, output: data }
  }
  const subject = resolveTemplate((opts.subject as string) ?? op.name, data)
  const templateName = typeof opts.template === 'string' ? opts.template.trim() : ''
  const from = opts.from ? resolveTemplate(opts.from as string, data) : undefined
  // `split` sends ONE email per address: the body renders per recipient, so
  // the why-me footer and every link resolve for that person (portal vs
  // admin) instead of the shared, no-recipient defaults.
  const split = opts.split === true
  // `why` is a template ("you own {{to_state.label}}"); without it a split
  // send reads the payload's per-recipient reasons.
  const whyTemplate = typeof opts.why === 'string' ? opts.why.trim() : ''

  if (!to) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'Mail operation missing recipient, skipping')
    return { status: 'reject' as const, output: { ...data, $error: 'missing recipient' } }
  }

  const dataRec = data as Record<string, unknown>
  // Optional named mail template (core or extension-registered): rendered with
  // the FULL flow data as its context, replacing the plain-text body. A plain
  // body still gets the branded chrome via sendRawMail's auto-wrap.
  const richFields = await richTextFieldsOf(dataRec)
  const renderBody = async (context: Record<string, unknown>) => {
    // The body is admin-written HTML: values land HTML-escaped (`{{ path | raw }}` opts out);
    // the record's rich-text fields pass through the rich-text allow-list instead (A5).
    let body = resolveHtmlTemplate((opts.body as string) ?? '', context as FlowData, {
      richFields
    })
    if (templateName) {
      try {
        body = await renderMailTemplate(templateName, context)
      } catch (err) {
        ctx.log.warn(
          { err, flowId: ctx.flowId, key: op.key, template: templateName },
          'Mail template failed to render, falling back to body'
        )
      }
    }
    return body
  }
  // A payload that names its own rules link (`rules_url`) keeps it: the mail
  // belongs to one app and every link in it points there (army9 b13).
  const ownRulesUrl = typeof dataRec.rules_url === 'string' ? dataRec.rules_url : null
  // Per-recipient context: why + rules link + the record link in THEIR app.
  const contextFor = async (email: string): Promise<Record<string, unknown>> => {
    // No stated reason → the honest default: the recipient's rules for the
    // op's category let it through (the same fallback notifyUser uses).
    const why =
      (whyTemplate
        ? resolveTemplate(whyTemplate, { ...data, recipient_email: email } as FlowData)
        : reasonForRecipient(email, dataRec)) ||
      (category
        ? `your notification rules for "${NOTIFY_CATEGORY_LABELS[category]}" send you email`
        : null)
    const { whyContext } = await import('./mail.js')
    const ctxWhy = await whyContext(email, why, ownRulesUrl)
    const out: Record<string, unknown> = { ...dataRec, recipient_email: email, ...ctxWhy }
    try {
      const { userIdForEmail, recordLink } = await import('./app-links.js')
      const userId = await userIdForEmail(email)
      const col = (dataRec.subject_collection ?? dataRec.collection) as string | undefined
      const item = (dataRec.subject_item ?? dataRec.item) as string | number | undefined
      if (userId && col && item != null && typeof dataRec.record_url === 'string') {
        const current = String(dataRec.record_url)
        const q = current.includes('?') ? current.slice(current.indexOf('?') + 1) : undefined
        out.record_url = await recordLink(col, item, { recipientUserId: userId, query: q })
      }
      // The record card's title link is the same record: it resolves for the
      // same person, so one email never sends an admin to two apps (army 4
      // a14-20: "Open record" → admin, the card's "CR26-…" → portal).
      const card = dataRec.record_card as
        | { collection?: string; item?: string | number; url?: string }
        | null
        | undefined
      if (userId && card?.collection && card.item != null && typeof card.url === 'string') {
        const q = card.url.includes('?') ? card.url.slice(card.url.indexOf('?') + 1) : undefined
        out.record_card = {
          ...card,
          url: await recordLink(card.collection, card.item, { recipientUserId: userId, query: q })
        }
      }
    } catch {
      /* shared link stays */
    }
    return out
  }
  const sharedWhy = whyTemplate ? resolveTemplate(whyTemplate, data) : null
  const recordContext = {
    collection: typeof dataRec.collection === 'string' ? dataRec.collection : undefined,
    item:
      dataRec.item != null
        ? String(dataRec.item)
        : Array.isArray(dataRec.keys) && dataRec.keys[0] != null
          ? String(dataRec.keys[0])
          : undefined
  }
  const logTemplate = templateName || `flow:${op.key}`

  if (ctx.dryRun) {
    // Preview for ONE recipient in split mode — the harness names the person
    // it is rendering for; otherwise the first address stands in.
    const addresses = recipients
    const previewFor =
      typeof dataRec.__preview_recipient === 'string' &&
      addresses.includes(String(dataRec.__preview_recipient).toLowerCase())
        ? String(dataRec.__preview_recipient).toLowerCase()
        : addresses[0]
    const context =
      split && previewFor
        ? await contextFor(previewFor)
        : sharedWhy
          ? {
              ...dataRec,
              ...(await (await import('./mail.js')).whyContext(recipients, sharedWhy, ownRulesUrl))
            }
          : dataRec
    const body = await renderBody(context)
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: {
          op: 'mail',
          to,
          from,
          subject,
          body,
          split,
          why: (context as { why?: string }).why ?? null
        }
      }
    }
  }

  try {
    if (split) {
      const addresses = recipients
      let sent = 0
      const failures: string[] = []
      for (const email of addresses) {
        const context = await contextFor(email)
        const body = await renderBody(context)
        try {
          await sendRawMail({
            to: email,
            subject,
            html: body,
            why: (context as { why?: string }).why ?? null,
            // A record's own person (creator, contact, owner) — a machine account there is skipped.
            rolePicked: reasonForRecipient(email, dataRec) != null,
            template: logTemplate,
            ...(category ? { category } : {}),
            ...recordContext
          })
          sent++
        } catch (err) {
          failures.push(`${email}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      ctx.log.info({ flowId: ctx.flowId, key: op.key, sent, failures }, 'Mail sent (split)')
      if (sent === 0 && failures.length > 0) throw new Error(failures.join('; '))
      return { status: 'resolve' as const, output: data }
    }
    const context = sharedWhy
      ? {
          ...dataRec,
          ...(await (await import('./mail.js')).whyContext(recipients, sharedWhy, ownRulesUrl))
        }
      : dataRec
    const body = await renderBody(context)
    await sendRawMail({
      to: recipients,
      subject,
      html: body,
      why: sharedWhy,
      rolePicked: recipients.filter((a) => reasonForRecipient(a, dataRec) != null),
      template: logTemplate,
      ...(category ? { category } : {}),
      ...recordContext
    })
    ctx.log.info({ flowId: ctx.flowId, key: op.key, to }, 'Mail sent')
    return { status: 'resolve' as const, output: data }
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'Mail send failed')
    return { status: 'reject' as const, output: { ...data, $error: errorText(err) } }
  }
}

/**
 * A notification op's recipients: `recipient` may name ONE user id (as it
 * always did) or a list of user ids and/or addresses (`"{{owner_emails}}"`).
 * An address only ever resolves to an existing, active account with exactly
 * that address (userIdForEmail) — anything else is dropped, so a templated
 * list can never reach someone who is not a user. Exclusions apply last.
 */
export async function resolveNotificationRecipients(
  raw: string,
  excluded: { emails: Set<string>; ids: Set<string> }
): Promise<string[]> {
  const tokens = splitTokens(raw)
  if (tokens.length === 0) return []
  const { userIdForEmail } = await import('./app-links.js')
  const ids: string[] = []
  const seen = new Set<string>()
  for (const t of tokens) {
    if (t.includes('@')) {
      if (excluded.emails.has(t.toLowerCase())) continue
      const id = await userIdForEmail(t)
      if (!id) continue
      if (excluded.ids.has(id.toUpperCase()) || seen.has(id.toUpperCase())) continue
      seen.add(id.toUpperCase())
      ids.push(id)
    } else {
      if (excluded.ids.has(t.toUpperCase()) || seen.has(t.toUpperCase())) continue
      seen.add(t.toUpperCase())
      ids.push(t)
    }
  }
  return ids
}

async function runNotification(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const recipient = resolveTemplate((opts.recipient as string) ?? '', data)
  const subject = resolveTemplate((opts.subject as string) ?? op.name, data)
  const message = resolveTemplate((opts.message as string) ?? '', data)

  if (!recipient) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'Notification missing recipient, skipping')
    return { status: 'reject' as const, output: { ...data, $error: 'missing recipient' } }
  }
  const excluded = await resolveExclusions(opts.exclude, data)
  const recipients = await resolveNotificationRecipients(recipient, excluded)
  if (recipients.length === 0) {
    ctx.log.info(
      { flowId: ctx.flowId, key: op.key },
      'Notification: no recipient left after exclusions, nothing to send'
    )
    return { status: 'resolve' as const, output: data }
  }

  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: {
          op: 'notification',
          recipient: recipients.join(', '),
          subject,
          message
        }
      }
    }
  }

  // A meaningful click target: explicit op options win (templated), else the
  // triggering record's collection + first key — a flow notification about a
  // record should open that record.
  const linkCollection =
    resolveTemplate((opts.collection as string) ?? '', data) ||
    (typeof data.collection === 'string' ? data.collection : '') ||
    null
  const keys = data.keys as unknown[] | undefined
  const linkItem =
    resolveTemplate((opts.item as string) ?? '', data) ||
    (data.item != null ? String(data.item) : '') ||
    (Array.isArray(keys) && keys.length > 0 ? String(keys[0]) : '') ||
    null
  try {
    // Through the channel stack (inbox row + live socket + push + outbox
    // retry, recipient's notification rules applied) — not a raw insert.
    // `always_inbox` defaults ON: a flow author configured this
    // notification on purpose, so record mutes / "already viewing" never
    // swallow it; set the option to false to opt into those suppressions.
    const { getIo } = await import('./io-holder.js')
    const appShim = { io: getIo() ?? undefined } as unknown as Parameters<typeof notifyUser>[0]
    const category = NOTIFY_CATEGORIES.find((c) => c === opts.category)
    const lane =
      typeof opts.lane === 'string' ? resolveTemplate(opts.lane, data).trim().toLowerCase() : ''
    const failures: string[] = []
    for (const userId of recipients) {
      try {
        await notifyUser(appShim, userId, {
          subject,
          message,
          sender: ctx.userId ?? null,
          collection: linkCollection,
          item: linkCollection ? linkItem : null,
          ...(category ? { category } : {}),
          always_inbox: opts.always_inbox !== false,
          ...(opts.ack_required === true ? { ack_required: true } : {}),
          // `lane: 'fyi'` (templated, e.g. `{{creator_lane}}`) — a courtesy
          // notice that must not land in Needs you even when the recipient
          // "owns" the step through the creator fallback (L30).
          ...(lane === 'fyi' ? { lane: 'fyi' as const } : {}),
          channels: { inapp: true, email: false }
        })
      } catch (err) {
        failures.push(`${userId}: ${errorText(err)}`)
      }
    }
    if (failures.length === recipients.length) throw new Error(failures.join('; '))
    ctx.log.info(
      { flowId: ctx.flowId, key: op.key, recipients: recipients.length, failures },
      'Notification sent'
    )
    return { status: 'resolve' as const, output: data }
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'Notification send failed')
    return { status: 'reject' as const, output: { ...data, $error: errorText(err) } }
  }
}

async function runWebhook(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  // Values land percent-encoded in the path/query (M26). The target is SSRF-guarded in cloud
  // mode only, like external API configs: self-hosted flows reach internal services on
  // purpose (review A3, 2026-10-27).
  const url = resolveUrlTemplate((opts.url as string) ?? '', data)
  if (!url) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'Webhook operation missing url')
    return { status: 'reject' as const, output: { ...data, $error: 'missing url' } }
  }
  if (!(await outboundUrlAllowed(url))) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key, url }, 'Webhook blocked by SSRF guard')
    return { status: 'reject' as const, output: { ...data, $error: 'URL not allowed' } }
  }

  const method = ((opts.method as string) ?? 'POST').toUpperCase()
  const extraHeaders = (opts.headers as Record<string, string>) ?? {}
  const isAsync = (opts.async as boolean) ?? false
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders }
  const body = method !== 'GET' ? JSON.stringify(data) : undefined

  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: { op: 'webhook', url, method, headers, body: body ?? null }
      }
    }
  }

  const doFetch = async () => {
    // Cloud: checked + pinned connection, every redirect hop re-checked (lib/ssrf.ts).
    const res = await fetchGuardedInCloud(url, { method, headers, body })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    ctx.log.info({ flowId: ctx.flowId, key: op.key, status: res.status }, 'Webhook executed')
    return { ok: res.ok, json }
  }

  try {
    if (isAsync) {
      doFetch().catch((err) =>
        ctx.log.warn({ err, flowId: ctx.flowId, key: op.key }, 'Async webhook failed')
      )
      return { status: 'resolve' as const, output: data }
    }
    const { ok, json } = await doFetch()
    return {
      status: (ok ? 'resolve' : 'reject') as 'resolve' | 'reject',
      output: { ...data, $webhook: json }
    }
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'Webhook request failed')
    return { status: 'reject' as const, output: { ...data, $error: errorText(err) } }
  }
}

async function runTransform(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const mappings =
    (opts.mappings as Array<{
      from: string
      to: string
      operation: 'copy' | 'set' | 'template' | 'delete'
      value: string
    }>) ?? []

  const out = { ...data }

  for (const m of mappings) {
    switch (m.operation) {
      case 'copy': {
        const val = getByPath(data, m.from)
        if (m.to) out[m.to] = val
        break
      }
      case 'set':
        if (m.from) out[m.from] = m.value
        break
      case 'template':
        if (m.from) out[m.from] = resolveTemplate(m.value, data)
        break
      case 'delete':
        if (m.from) {
          delete out[m.from]
        }
        break
    }
  }

  ctx.log.debug({ flowId: ctx.flowId, key: op.key, count: mappings.length }, 'Transform applied')
  return { status: 'resolve' as const, output: out }
}

async function runRunFlow(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const targetFlowId = opts.flow_id as string | undefined
  const wait = (opts.wait as boolean) ?? true

  if (!targetFlowId) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'run-flow operation missing flow_id')
    return { status: 'reject' as const, output: { ...data, $error: 'missing flow_id' } }
  }

  const targetFlow = await db<{ id: string; name: string; status: string }>('nivaro_flows')
    .where({ id: targetFlowId })
    .first()

  if (!targetFlow) {
    return { status: 'reject' as const, output: { ...data, $error: 'target flow not found' } }
  }
  if (targetFlow.status !== 'active') {
    return { status: 'reject' as const, output: { ...data, $error: 'target flow inactive' } }
  }

  let payloadOverride: Record<string, unknown> = {}
  if (opts.payload) {
    try {
      const tmpl = resolveTemplate(
        typeof opts.payload === 'string' ? opts.payload : JSON.stringify(opts.payload),
        data
      )
      payloadOverride = JSON.parse(tmpl) as Record<string, unknown>
    } catch {
      /* use empty */
    }
  }

  const subCtx: ExecutionContext = {
    flowId: targetFlowId,
    flowName: targetFlow.name,
    trigger: 'run-flow',
    payload: { ...data, ...payloadOverride },
    log: ctx.log,
    userId: ctx.userId,
    dryRun: ctx.dryRun,
    trace: ctx.trace,
    // A waited-for sub-flow of a before-save flow holds the same write (review 4 F1): its script
    // steps wait ≤ 10 s too, and a busy one refuses the write. A fire-and-forget one does not.
    ...(wait && ctx.blocking ? { blocking: true } : {})
  }

  if (!wait) {
    executeFlow(subCtx).catch((err) =>
      ctx.log.error({ err, flowId: ctx.flowId, targetFlowId }, 'Sub-flow execution failed')
    )
    return { status: 'resolve' as const, output: data }
  }

  await executeFlow(subCtx)
  return { status: 'resolve' as const, output: data }
}

async function runExternalApi(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const resultKey = (opts.result_key as string) ?? '$ext_response'
  const failOnError = (opts.fail_on_error as boolean) ?? true

  let status: number
  let body: unknown
  // The configured API a predefined call went to — its body secrets are scrubbed from the
  // $error text below. A custom-URL call has no API, so nothing to scrub.
  let scrubApi: string | number | null = null

  if (opts.mode === 'predefined') {
    const apiId = opts.api_id as string | number | undefined
    if (!apiId) {
      ctx.log.warn(
        { flowId: ctx.flowId, key: op.key },
        'external-api predefined mode missing api_id'
      )
      return { status: 'reject' as const, output: { ...data, $error: 'missing api_id' } }
    }

    const callOpts: Parameters<typeof callExternalApi>[1] = {
      // Body secrets: the op's body template is admin-authored; protectTemplatePlaceholders below
      // keeps only ITS placeholders real — nothing the trigger / run data renders can name one.
      bodySecrets: true,
      _log: { triggeredBy: `flow:${ctx.flowId}`, userId: ctx.userId }
    }

    if (opts.endpoint !== undefined) callOpts.endpoint = opts.endpoint as string | number
    if (opts.method_override) callOpts.method = opts.method_override as string
    // M26: values in the path are percent-encoded; query values go in as data (searchParams
    // encodes them); the JSON body renders every value as data, never as JSON syntax.
    if (opts.path_override) callOpts.path = resolveUrlTemplate(opts.path_override as string, data)
    if (opts.query) {
      const raw = opts.query as Record<string, string>
      callOpts.query = Object.fromEntries(
        Object.entries(raw).map(([k, v]) => [k, resolveTemplate(v, data)])
      )
    }
    if (opts.body) {
      try {
        const tpl = protectTemplatePlaceholders(opts.body as string)
        callOpts.body = tpl.finish(JSON.parse(resolveJsonTemplate(tpl.text, data)))
      } catch {
        callOpts.body = opts.body as string
      }
    }

    // The integration's "do not send" rules (integration_config.skip_sends): skip on
    // purpose — the run's obligation records `skipped` with this reason.
    {
      const { sendSkipReason } = await import('./send-skip-rules.js')
      const skipSend = await sendSkipReason(apiId, callOpts.body)
      if (skipSend) {
        ctx.log.info(
          { flowId: ctx.flowId, key: op.key, reason: skipSend },
          'external-api send skipped'
        )
        return { status: 'resolve' as const, output: { ...data, $ext_skipped: skipSend } }
      }
    }

    if (ctx.dryRun) {
      return {
        status: 'resolve' as const,
        output: {
          ...data,
          [`$preview_${op.key}`]: {
            op: 'external-api',
            mode: 'predefined',
            api_id: apiId,
            endpoint: callOpts.endpoint ?? null,
            path: callOpts.path ?? null,
            method: callOpts.method ?? null,
            query: callOpts.query ?? null,
            body: callOpts.body ?? null
          }
        }
      }
    }

    scrubApi = apiId
    try {
      const result = await callExternalApi(apiId, callOpts)
      status = result.status
      body = result.body
    } catch (err) {
      ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'external-api predefined call failed')
      return {
        status: 'reject' as const,
        output: { ...data, $error: 'external API request failed' }
      }
    }
  } else {
    const rawUrl = (opts.url as string) ?? ''
    if (!rawUrl) {
      ctx.log.warn({ flowId: ctx.flowId, key: op.key }, 'external-api custom mode missing url')
      return { status: 'reject' as const, output: { ...data, $error: 'missing url' } }
    }

    const url = resolveUrlTemplate(rawUrl, data)
    if (!(await outboundUrlAllowed(url))) {
      ctx.log.warn({ flowId: ctx.flowId, key: op.key, url }, 'external-api blocked by SSRF guard')
      return { status: 'reject' as const, output: { ...data, $error: 'URL not allowed' } }
    }
    const method = ((opts.method as string) ?? 'GET').toUpperCase()
    const timeoutMs = (opts.timeout_ms as number) ?? 10_000
    const extraHeaders = (opts.headers as Record<string, string>) ?? {}
    const reqHeaders: Record<string, string> = { ...extraHeaders }

    const init: RequestInit = { method, headers: reqHeaders }

    if (opts.body && method !== 'GET' && method !== 'HEAD') {
      const typeHeader = Object.keys(reqHeaders).find((h) => h.toLowerCase() === 'content-type')
      if (!typeHeader) reqHeaders['Content-Type'] = 'application/json'
      // M26: rendered for the body's content type (JSON by default) — values stay data.
      init.body = resolveBodyTemplate(
        opts.body as string,
        data,
        typeHeader ? reqHeaders[typeHeader] : 'application/json'
      )
    }

    if (ctx.dryRun) {
      return {
        status: 'resolve' as const,
        output: {
          ...data,
          [`$preview_${op.key}`]: {
            op: 'external-api',
            mode: 'custom',
            url,
            method: init.method ?? 'GET',
            body: typeof init.body === 'string' ? init.body : null
          }
        }
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    init.signal = controller.signal

    try {
      // M25 (cloud): a redirect to a private host is refused — every hop re-checked and pinned.
      const res = await fetchGuardedInCloud(url, init)
      clearTimeout(timer)
      const text = await res.text()
      let parsed: unknown = text
      if ((res.headers.get('content-type') ?? '').includes('application/json')) {
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = text
        }
      }
      status = res.status
      body = parsed
    } catch (err) {
      clearTimeout(timer)
      ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'external-api custom call failed')
      return {
        status: 'reject' as const,
        output: { ...data, $error: 'external API request failed' }
      }
    }
  }

  ctx.log.info({ flowId: ctx.flowId, key: op.key, status }, 'external-api executed')

  const response = { status, body }
  // The run wrapper reads this to decide the obligation's outcome: a push
  // that returned a non-2xx "matched" (an op ran) but did not land.
  const httpStatus = { __http_status: status }

  if (failOnError && status >= 400) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body ?? null)
    // $error is stored (run log, obligation reason): scrubbed whole, then cut (fail closed).
    const detail =
      raw && raw !== 'null' && scrubApi != null ? await scrubbedExcerpt(scrubApi, raw, 300) : raw
    return {
      status: 'reject' as const,
      output: {
        ...data,
        [resultKey]: response,
        ...httpStatus,
        $error: `HTTP ${status}${detail && detail !== 'null' ? `: ${detail.slice(0, 300)}` : ''}`
      }
    }
  }
  // A 2xx can still be a refusal — some partners answer 200 with an error
  // status in the body. That push did not land either.
  if (failOnError) {
    const refusal =
      scrubApi != null
        ? await scrubbedBodyMessage(scrubApi, body, detectDefaultBodyRejection)
        : detectDefaultBodyRejection(body)
    if (refusal) {
      return {
        status: 'reject' as const,
        output: { ...data, [resultKey]: response, __http_status: 422, $error: refusal }
      }
    }
  }

  // A body that says OK / SUCCESS (the transition push's own test): the obligation is `sent`.
  const { detectBodyAcceptance } = await import('./workflow-actions.js')
  return {
    status: 'resolve' as const,
    output: {
      ...data,
      [resultKey]: response,
      ...httpStatus,
      __ext_accepted: status >= 200 && status < 300 && detectBodyAcceptance(undefined, body)
    }
  }
}

const COLLECTION_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export async function runItemRead(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const collection = resolveTemplate((opts.collection as string) ?? '', data)
  let id = resolveTemplate((opts.id as string) ?? '', data)
  const fields = (Array.isArray(opts.fields) ? opts.fields : []).filter(
    (f): f is string => typeof f === 'string' && f.length > 0
  )
  const resultKey = (opts.result_key as string) || 'record'

  if (!collection || !COLLECTION_RE.test(collection) || /^nivaro_/i.test(collection)) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key, collection }, 'item-read: invalid target')
    return { status: 'reject' as const, output: { ...data, $error: 'item-read: invalid target' } }
  }

  // Filter mode: instead of a direct id, locate the first row matching
  // templated column equalities (e.g. { workflow: '{{item}}' }).
  if (!id && opts.filter && typeof opts.filter === 'object') {
    try {
      let q = db(collection)
      for (const [col, tpl] of Object.entries(opts.filter as Record<string, string>)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(col)) continue
        const val = resolveTemplate(String(tpl), data)
        if (val === '')
          return {
            status: 'reject' as const,
            output: { ...data, $error: 'item-read: unresolved filter' }
          }
        q = q.where(col, val)
      }
      const row = (await q.orderBy('id', 'desc').first('id')) as { id: unknown } | undefined
      if (!row) {
        // `no_match: 'stop'`: nothing to read is an expected answer (a PO on a
        // workflow that never came from the partner) — end the chain quietly
        // like a condition that did not match, never a failed run.
        if (opts.no_match === 'stop')
          return { status: 'reject' as const, output: { ...data, $no_match: op.key } }
        return { status: 'reject' as const, output: { ...data, $error: 'item-read: no match' } }
      }
      id = String(row.id)
    } catch (err) {
      ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'item-read filter failed')
      return { status: 'reject' as const, output: { ...data, $error: 'item-read filter failed' } }
    }
  }

  if (!id) {
    ctx.log.warn({ flowId: ctx.flowId, key: op.key, collection }, 'item-read: no id')
    return { status: 'reject' as const, output: { ...data, $error: 'item-read: no id' } }
  }

  try {
    // Reuses the workflow-condition record fetcher: raw row + dotted M2O paths
    // (up to 3 segments) resolved as flat 'a.b.c' keys on the result.
    const { fetchRecordForConditions } = await import('./workflow-conditions.js')
    const ruleSet = JSON.stringify(fields.map((f) => ({ field: f, op: 'nnull' })))
    const record = await fetchRecordForConditions(collection, id, [ruleSet])
    ctx.log.debug({ flowId: ctx.flowId, key: op.key, collection, id }, 'item-read executed')
    return { status: 'resolve' as const, output: { ...data, [resultKey]: record } }
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'item-read failed')
    return { status: 'reject' as const, output: { ...data, $error: 'item-read failed' } }
  }
}

// ─── workflow-auto-sweep ──────────────────────────────────────────────────────
// Re-evaluates auto_trigger transitions for the OPEN workflow instances of a
// collection (optionally only those sitting in the listed state keys). Built
// for "run right after this import" flows: a staged import writes through raw
// SQL, so no item hook fires for the rows it changed — the flow is what closes
// the loop (e.g. staged-import-completed → condition import_key eq
// orders → this op on the bound collection). Idempotent: an instance whose
// conditions do not pass is untouched.
async function runWorkflowAutoSweep(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const collection = resolveTemplate((opts.collection as string) ?? '', data)
  const stateKeys = String(resolveTemplate((opts.states as string) ?? '', data))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const limit = Math.min(Math.max(Number(opts.limit) || 5000, 1), 20000)
  const resultKey = (opts.result_key as string) || 'auto_sweep'
  // `items` scopes the sweep to explicit record ids (a template like
  // {{linked.record_ids}} or a literal list). Configured-but-empty means
  // "nothing to evaluate" — it must never widen back to the whole collection.
  const items = resolveSweepItems(opts.items, data, resolveTemplate, getByPath)
  // Raw imports leave every stored rollup on the touched records stale, and a
  // condition may read one — so a scoped sweep recomputes them first. Off by
  // default for a full scan (thousands of rows × every rollup).
  const recalcRollups =
    opts.recalc_rollups === undefined || opts.recalc_rollups === null
      ? Boolean(items)
      : Boolean(opts.recalc_rollups)

  if (!collection || !COLLECTION_RE.test(collection) || /^nivaro_/i.test(collection)) {
    ctx.log.warn(
      { flowId: ctx.flowId, key: op.key, collection },
      'workflow-auto-sweep: invalid target'
    )
    return {
      status: 'reject' as const,
      output: { ...data, $error: 'workflow-auto-sweep: invalid target' }
    }
  }

  try {
    const templates = (await db('nivaro_workflow_bindings')
      .where({ collection })
      .pluck('template')) as string[]
    if (templates.length === 0) {
      return {
        status: 'reject' as const,
        output: { ...data, $error: `workflow-auto-sweep: ${collection} has no workflow binding` }
      }
    }
    let q = db('nivaro_workflow_instances as i')
      .join('nivaro_workflow_states as s', 's.id', 'i.current_state')
      .whereIn('i.template', templates)
      .where('i.collection', collection)
      .whereNull('i.completed_at')
    if (stateKeys.length > 0) q = q.whereIn('s.key', stateKeys)
    let rows: Array<{ item: string; current_state: string }>
    if (items) {
      rows = []
      // MSSQL caps bound parameters (~2100) — chunk the id list.
      for (let i = 0; i < items.length && rows.length < limit; i += 1000) {
        const chunk = items.slice(i, i + 1000)
        rows.push(
          ...((await q
            .clone()
            .whereIn('i.item', chunk)
            .select('i.item', 'i.current_state')) as Array<{
            item: string
            current_state: string
          }>)
        )
      }
      rows = rows.slice(0, limit)
    } else {
      rows = (await q.select('i.item', 'i.current_state').limit(limit)) as Array<{
        item: string
        current_state: string
      }>
    }

    if (ctx.dryRun) {
      return {
        status: 'resolve' as const,
        output: {
          ...data,
          [`$preview_${op.key}`]: {
            op: 'workflow-auto-sweep',
            collection,
            states: stateKeys,
            scoped_to: items ? items.length : null,
            recalc_rollups: recalcRollups,
            would_evaluate: rows.length
          },
          [resultKey]: { evaluated: rows.length, transitioned: 0, dry_run: true }
        }
      }
    }

    const { runAutoTransitions } = await import('./workflow-transitions.js')
    let rollupFields: string[] = []
    if (recalcRollups) {
      const { recalcStoredRollupsForRecords } = await import('./rollups.js')
      // Scoped ids first (a completed record is still a stale one), else the
      // rows about to be evaluated.
      const targets = items ?? rows.map((r) => String(r.item))
      rollupFields = (await recalcStoredRollupsForRecords(collection, targets)).fields
    }
    let transitioned = 0
    const moved: string[] = []
    for (const row of rows) {
      await runAutoTransitions(collection, String(row.item))
      const after = (await db('nivaro_workflow_instances')
        .where({ collection, item: String(row.item) })
        .first('current_state')) as { current_state: string } | undefined
      if (after && after.current_state !== row.current_state) {
        transitioned++
        if (moved.length < 200) moved.push(String(row.item))
      }
    }
    ctx.log.info(
      {
        flowId: ctx.flowId,
        key: op.key,
        collection,
        scoped_to: items ? items.length : null,
        rollups_recalced: rollupFields,
        evaluated: rows.length,
        transitioned
      },
      'workflow-auto-sweep executed'
    )
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [resultKey]: {
          evaluated: rows.length,
          transitioned,
          items: moved,
          rollups_recalced: rollupFields
        }
      }
    }
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId, key: op.key }, 'workflow-auto-sweep failed')
    return { status: 'reject' as const, output: { ...data, $error: 'workflow-auto-sweep failed' } }
  }
}

/**
 * task (#1009): create a task on a record — for a named person (id or email,
 * templated), for every current owner of the record's pipeline state, or for
 * a team. The task is "asked for" by whoever triggered the flow, else the
 * flow's author. Never on a system collection.
 */
async function runTaskOp(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const t = (k: string) => resolveTemplate(String(opts[k] ?? ''), data).trim()
  const collection = t('collection')
  const item = t('item')
  const title = t('title')
  const resultKey = (opts.result_key as string) || 'task'
  const reject = (why: string) => ({
    status: 'reject' as const,
    output: { ...data, $error: `task: ${why}` }
  })
  if (!collection || !item || !title) return reject('collection, item and title are required')
  if (/^nivaro_/i.test(collection)) return reject('tasks cannot target system collections')
  const assignToOwners = opts.assign_to_owners === true || opts.assign_to_owners === 'true'
  const spec = {
    collection,
    item,
    title,
    description: t('description') || null,
    assignee: assignToOwners ? null : t('assignee') || null,
    assign_to_owners: assignToOwners,
    team_id: t('team_id') || null,
    due_in_days: t('due_in_days') || null,
    due_date: t('due_date') || null,
    priority: t('priority') || 'normal',
    done_when: opts.done_when ?? null
  }
  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: { ...data, [`$preview_${op.key}`]: { op: 'task', ...spec } }
    }
  }
  try {
    const createdBy = ctx.userId ?? (await resolveFlowCreator(ctx.flowId))
    if (!createdBy) return reject('no one to record as the requester (the flow has no author)')
    const { getApp } = await import('./io-holder.js')
    const { createTasksFromAutomation } = await import('./tasks.js')
    const r = await createTasksFromAutomation(getApp() ?? null, {
      ...spec,
      created_by: createdBy,
      via: `flow ${ctx.flowName}`
    })
    if (r.skipped) return reject(r.skipped)
    return { status: 'resolve' as const, output: { ...data, [resultKey]: { ids: r.created } } }
  } catch (err) {
    return reject(err instanceof Error ? err.message : 'could not create the task')
  }
}

/** Templated string values inside a filter / data object (other values as-is). */
function resolveDeep(v: unknown, data: FlowData): unknown {
  if (typeof v === 'string') return resolveTemplate(v, data)
  if (Array.isArray(v)) return v.map((x) => resolveDeep(x, data))
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, resolveDeep(x, data)])
    )
  }
  return v
}

const ITEM_WRITE_MAX = 200

/**
 * item-write (#1849): update or create records THROUGH THE ITEMS SERVICE —
 * RBAC, validation, hooks, revisions and activity all apply. It runs as
 * whoever triggered the flow (the tester runs it as the administrator
 * testing). A trigger with no person behind it (a public webhook, a
 * schedule, a system event, a replay) runs it only as the `run_as` user the
 * administrator named in the operation — NEVER as the flow's author, whose
 * rights an anonymous payload must not borrow. Either person must be able to
 * sign in (active, not redacted) when it runs. The collection is a literal
 * business collection, never templated from the payload. Update targets are
 * `ids` (a list, or a templated comma list like `{{keys}}`) or a `filter`
 * resolved as that person (at most 200 records). A dry run only previews.
 */
export async function runItemWrite(
  op: FlowOperation,
  data: FlowData,
  ctx: ExecutionContext
): Promise<{ status: 'resolve' | 'reject'; output: FlowData }> {
  const opts = parseOpts(op)
  const mode = opts.mode === 'create' ? 'create' : 'update'
  const collection = String(opts.collection ?? '').trim()
  const resultKey = (opts.result_key as string) || 'write'
  const reject = (why: string) => ({
    status: 'reject' as const,
    output: { ...data, $error: `item-write: ${why}` }
  })
  if (collection.includes('{{')) return reject('the collection must be named, not templated')
  if (!collection || !COLLECTION_RE.test(collection) || /^(nivaro|directus)_/i.test(collection))
    return reject('invalid collection')
  const values = resolveDeep(opts.data ?? {}, data) as Record<string, unknown>
  if (!values || typeof values !== 'object' || Object.keys(values).length === 0)
    return reject('no fields to write')
  const runAs = String(opts.run_as ?? '').trim()
  const userId = ctx.userId ?? runAs
  if (!userId) {
    return reject('nobody triggered this run — name a "Run as" user on the operation')
  }
  const { canSignIn, getUser } = await import('./users.js')
  const user = await getUser(userId)
  if (!user) return reject('the person it runs as no longer exists')
  if (!canSignIn(user)) return reject('the person it runs as is not active')
  const items = await import('./items.js')

  if (mode === 'create') {
    if (ctx.dryRun) {
      return {
        status: 'resolve' as const,
        output: {
          ...data,
          [`$preview_${op.key}`]: { op: 'item-write', mode, collection, data: values }
        }
      }
    }
    try {
      const created = (await items.createOne(user, collection, values)) as Record<string, unknown>
      return {
        status: 'resolve' as const,
        output: { ...data, [resultKey]: { id: created?.id ?? null } }
      }
    } catch (err) {
      return reject(err instanceof Error ? err.message : 'create failed')
    }
  }

  let ids: string[] = []
  const rawIds = Array.isArray(opts.ids) ? opts.ids.map(String).join(',') : String(opts.ids ?? '')
  if (rawIds.trim()) {
    ids = resolveTemplate(rawIds, data)
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
  } else if (opts.filter && typeof opts.filter === 'object') {
    try {
      const res = (await items.readItems(user, collection, {
        filter: resolveDeep(opts.filter, data) as Record<string, unknown>,
        fields: ['id'],
        limit: ITEM_WRITE_MAX + 1
      })) as { data?: Array<Record<string, unknown>> }
      ids = (res.data ?? []).map((r) => String(r.id))
    } catch (err) {
      return reject(err instanceof Error ? err.message : 'filter failed')
    }
  } else {
    return reject('update needs ids or a filter')
  }
  if (ids.length > ITEM_WRITE_MAX) return reject(`more than ${ITEM_WRITE_MAX} records — narrow it`)
  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: {
          op: 'item-write',
          mode,
          collection,
          records: ids.length,
          ids: ids.slice(0, 20),
          data: values
        }
      }
    }
  }
  let updated = 0
  const errors: string[] = []
  for (const id of ids) {
    try {
      await items.updateOne(user, collection, id, { ...values })
      updated++
    } catch (err) {
      if (errors.length < 5) errors.push(`${id}: ${err instanceof Error ? err.message : 'failed'}`)
    }
  }
  const output = { ...data, [resultKey]: { updated, failed: ids.length - updated, errors } }
  if (updated < ids.length) {
    return {
      status: 'reject' as const,
      output: { ...output, $error: `item-write: ${ids.length - updated} record(s) refused` }
    }
  }
  return { status: 'resolve' as const, output }
}

/**
 * chat-post (#970): post a message into a chat room as the assistant (or as a
 * platform line when the instance has no assistant). Channels, General and
 * record rooms only — a flow never writes into someone's direct messages.
 */
async function runChatPost(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const room = resolveTemplate((opts.room as string) ?? '', data).trim()
  const message = resolveTemplate((opts.message as string) ?? '', data).trim()
  const resultKey = (opts.result_key as string) || 'chat'
  const reject = (why: string) => ({
    status: 'reject' as const,
    output: { ...data, $error: `chat-post: ${why}` }
  })
  if (!room || !message) return reject('room and message are required')
  const { parseRoom, channelByKey } = await import('./chat.js')
  const parsed = parseRoom(room)
  if (parsed.kind === 'dm' || parsed.kind === 'unknown')
    return reject('not a channel or record room')
  if (parsed.kind === 'channel') {
    const ch = await channelByKey(parsed.channelKey ?? '')
    if (!ch || ch.is_archived) return reject(`no channel ${room}`)
  }
  if (parsed.kind === 'entity') {
    const { roomTypes } = await import('./chat-records.js')
    if (!(await roomTypes()).some((t) => t.prefix === parsed.prefix)) {
      return reject(`no record room type for ${parsed.prefix}`)
    }
  }
  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: { ...data, [`$preview_${op.key}`]: { op: 'chat-post', room, message } }
    }
  }
  try {
    const { getApp } = await import('./io-holder.js')
    const app = getApp()
    if (!app) return reject('server not ready')
    const { botUserId, chatBotName } = await import('./chat-bot.js')
    const botName = await chatBotName()
    const botId = botName ? await botUserId().catch(() => null) : null
    const { postChatMessage } = await import('./chat-send.js')
    const row = await postChatMessage(
      app,
      botId
        ? { user: null, senderId: botId, senderName: botName, skipVisibility: true }
        : { user: null, senderId: null, senderName: 'Nivaro', system: true, skipVisibility: true },
      { room, message }
    )
    const { logActivity } = await import('./activity.js')
    void logActivity({
      action: 'chat-post-flow',
      user: botId ?? null,
      collection: 'chat_messages',
      item: String(row.id),
      comment: `flow ${ctx.flowName ?? ctx.flowId} → ${room}`
    })
    return { status: 'resolve' as const, output: { ...data, [resultKey]: { id: row.id, room } } }
  } catch (err) {
    ctx.log.warn({ err, flowId: ctx.flowId, key: op.key }, 'chat-post failed')
    return reject(err instanceof Error ? err.message : 'send failed')
  }
}

// ─── refresh-pages ("Tell open pages", #2078) ─────────────────────────────────

/**
 * Broadcasts that records changed — collection, ids, changed field NAMES — after a flow wrote
 * them raw or through a partner, so open forms, lists and queues refresh. The same broadcast
 * the items service sends, through the raw-write announcer (coalesced; past 100 ids it
 * collapses into one "some records changed" event). Nothing but ids and names leaves.
 */
async function runRefreshPages(op: FlowOperation, data: FlowData, ctx: ExecutionContext) {
  const opts = parseOpts(op)
  const t = (k: string) => resolveTemplate(String(opts[k] ?? ''), data).trim()
  const reject = (why: string) => ({
    status: 'reject' as const,
    output: { ...data, $error: `refresh-pages: ${why}` }
  })
  const collection = t('collection')
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(collection)) return reject('a collection is required')
  if (/^(nivaro|directus)_/i.test(collection))
    return reject('system collections cannot be announced')
  const rawItems = t('items')
  let ids: string[] = []
  if (rawItems) {
    try {
      const parsed = rawItems.startsWith('[') ? (JSON.parse(rawItems) as unknown[]) : null
      ids = (parsed ?? rawItems.split(/[\s,;]+/)).map((x) => String(x).trim())
    } catch {
      ids = rawItems.split(/[\s,;]+/).map((x) => x.trim())
    }
  }
  ids = [...new Set(ids.filter((i) => /^[A-Za-z0-9_-]{1,100}$/.test(i)))].slice(0, 2000)
  const fields = t('changed_fields')
    .split(/[\s,;]+/)
    .filter((f) => /^[A-Za-z_][A-Za-z0-9_]{0,254}$/.test(f))
  const action = ['create', 'update', 'delete'].includes(t('action')) ? t('action') : 'update'
  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: { op: 'refresh-pages', collection, ids: ids.length, fields }
      }
    }
  }
  const { announceRawWrites } = await import('./raw-write-announcer.js')
  await announceRawWrites(collection, ids.length ? ids : null, {
    action: action as 'create' | 'update' | 'delete',
    changed_fields: fields,
    source: `flow:${ctx.flowName ?? ctx.flowId}`
  })
  const resultKey = (opts.result_key as string) || 'refreshed'
  return {
    status: 'resolve' as const,
    output: { ...data, [resultKey]: { collection, ids: ids.length || 'all' } }
  }
}

// ─── Dispatcher ───────────────────────────────────────────────────────────────

/** The nivaro_flow_runs id of the run a context belongs to (a sub-flow has its own context). */
const runIdOf = new WeakMap<ExecutionContext, string>()

async function runOperation(
  op: FlowOperation,
  data: FlowData,
  ctx: ExecutionContext
): Promise<{ status: 'resolve' | 'reject'; output: FlowData }> {
  emitFirehose('flow-op', {
    flow_id: ctx.flowId,
    flow: ctx.flowName,
    op: op.key ?? op.id,
    type: op.type,
    trigger: ctx.trigger
  })
  const started = Date.now()
  const result = await runOperationInner(op, data, ctx)
  // Live flow runs (#287): watchers of the flows room see steps as they land. rt4 #16: each step
  // names its run, so the run viewer lists them under the right run as they finish.
  emitWatch('flows', 'flow:step', {
    flow_id: ctx.flowId,
    run_id: runIdOf.get(ctx) ?? null,
    op: op.key ?? op.id,
    type: op.type,
    status: result.status,
    ms: Date.now() - started
  })
  return result
}

/**
 * partner-share: shares a record with a partner organisation (or takes a code share back), as
 * source 'code' with the flow as its reference. The organisation is named by its linked item.
 */
export async function runPartnerShare(
  op: FlowOperation,
  data: FlowData,
  ctx: ExecutionContext
): Promise<{ status: 'resolve' | 'reject'; output: FlowData }> {
  const opts = parseOpts(op)
  const action = opts.action === 'unshare' ? 'unshare' : 'share'
  const collection = String(opts.collection ?? '').trim()
  const item = resolveTemplate(String(opts.item ?? ''), data).trim()
  const orgItem = resolveTemplate(String(opts.org_item ?? ''), data).trim()
  const may = opts.may === 'edit' || opts.may === 'reply' ? opts.may : 'read'
  const reject = (why: string) => ({
    status: 'reject' as const,
    output: { ...data, $error: `partner-share: ${why}` }
  })
  if (!collection || !COLLECTION_RE.test(collection)) return reject('invalid collection')
  if (!item) return reject('no record')
  if (!orgItem) return reject('no organisation')
  if (ctx.dryRun) {
    return {
      status: 'resolve' as const,
      output: {
        ...data,
        [`$preview_${op.key}`]: {
          op: 'partner-share',
          action,
          collection,
          item,
          org_item: orgItem,
          may
        }
      }
    }
  }
  try {
    const { codeSharePartnerRecord } = await import('./partner/shares.js')
    const done = await codeSharePartnerRecord({
      action,
      collection,
      item,
      orgItem,
      workspace: String(opts.workspace ?? '').trim() || null,
      may,
      sourceRef: `flow:${ctx.flowId}`,
      by: ctx.userId ?? null
    })
    // Only a NEW share tells the organisation: a flow that runs on every edit stays quiet.
    if (done.shared && done.created) {
      const { getIo } = await import('./io-holder.js')
      const { notifyPartnerOrg } = await import('./partner/notify.js')
      const appShim = { io: getIo() ?? undefined } as unknown as Parameters<
        typeof notifyPartnerOrg
      >[0]
      await notifyPartnerOrg(appShim, done.orgId, {
        kind: 'share_added',
        collection,
        item: done.item ?? item
      })
    }
    return { status: 'resolve' as const, output: data }
  } catch (err) {
    ctx.log.warn({ err, flowId: ctx.flowId, key: op.key }, 'partner-share failed')
    // A fixed refusal text only: never driver text.
    return reject(err instanceof Error && err.name === 'PartnerRefusal' ? err.message : 'failed')
  }
}

async function runOperationInner(
  op: FlowOperation,
  data: FlowData,
  ctx: ExecutionContext
): Promise<{ status: 'resolve' | 'reject'; output: FlowData }> {
  switch (op.type) {
    case 'log':
      return runLog(op, data, ctx)
    case 'condition':
      return runCondition(op, data, ctx)
    case 'exec-script':
      return runExecScript(op, data, ctx)
    case 'mail':
      return runMail(op, data, ctx)
    case 'notification':
      return runNotification(op, data, ctx)
    case 'webhook':
      return runWebhook(op, data, ctx)
    case 'transform':
      return runTransform(op, data, ctx)
    case 'run-flow':
      return runRunFlow(op, data, ctx)
    case 'external-api':
      return runExternalApi(op, data, ctx)
    case 'item-read':
      return runItemRead(op, data, ctx)
    case 'workflow-auto-sweep':
      return runWorkflowAutoSweep(op, data, ctx)
    case 'chat-post':
      return runChatPost(op, data, ctx)
    case 'task':
      return runTaskOp(op, data, ctx)
    case 'refresh-pages':
      return runRefreshPages(op, data, ctx)
    case 'item-write':
      return runItemWrite(op, data, ctx)
    case 'partner-share':
      return runPartnerShare(op, data, ctx)
    default: {
      const { getOp } = await import('../flows/registry.js')
      const customOp = getOp(op.type)
      if (customOp) {
        if (ctx.dryRun) {
          return {
            status: 'resolve' as const,
            output: {
              ...data,
              [`$preview_${op.key}`]: { op: op.type, note: 'custom op skipped in dry run' }
            }
          }
        }
        try {
          return await customOp.handler(parseOpts(op), data, ctx)
        } catch (err) {
          ctx.log.error(
            { err, flowId: ctx.flowId, key: op.key, type: op.type },
            'Custom op handler threw'
          )
          return { status: 'reject', output: { ...data, $error: 'custom op failed' } }
        }
      }
      ctx.log.debug(
        { flowId: ctx.flowId, key: op.key, type: op.type },
        `Unknown op type '${op.type}', skipping`
      )
      return { status: 'resolve', output: data }
    }
  }
}

// ─── Main executor ────────────────────────────────────────────────────────────

// ── Per-flow concurrency lock (#623) ─────────────────────────────────────────
// Flows whose trigger_options carry `concurrency: 'skip'` refuse to run while
// a previous run of the SAME flow is still going — the overlapping trigger is
// recorded as a 'skipped' run instead of executing. Default (no option) keeps
// the historic parallel behaviour. In-process only, like the trace buffer. Keyed per app
// (appKey): copied apps on one shared deployment share flow ids, and one app's run never skips
// another's.
const runningFlows = new Set<string>()

// ── Flow error notifications (#622) ──────────────────────────────────────────
// At most one notification per flow per hour, in-process, per app (appKey).
const lastErrorNotifyAt = registerAppKeyed(new Map<string, number>())

export async function resolveFlowCreator(flowId: string): Promise<string | null> {
  // nivaro_flows carries no creator column (base schema) — read one off the
  // row defensively in case a deployment added it, then fall back to the
  // EARLIEST flow-version snapshot's author (routes/flows.ts stamps created_by
  // on every version), the closest available "creator".
  try {
    const flowRow = (await db('nivaro_flows').where({ id: flowId }).first()) as
      | Record<string, unknown>
      | undefined
    const direct = flowRow?.user_created ?? flowRow?.created_by
    if (direct != null && direct !== '') return String(direct)
  } catch {
    /* fall through */
  }
  try {
    const v = (await db('nivaro_flow_versions')
      .where({ flow: flowId })
      .whereNotNull('created_by')
      .orderBy('version', 'asc')
      .first('created_by')) as { created_by?: string | null } | undefined
    return v?.created_by ?? null
  } catch {
    return null
  }
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/**
 * Pure: a run error as a person reads it (army 6 M51: the inbox showed
 * "push_mwf: external API request failed — /flows/3F525BD5-…"). The step's
 * key prefix, flow paths and uuids are internal; the stock connector
 * failures get plain words.
 */
export function friendlyFlowError(raw: string, opKey?: string | null): string {
  let s = String(raw ?? '').trim()
  if (opKey && s.toLowerCase().startsWith(`${opKey.toLowerCase()}:`))
    s = s.slice(opKey.length + 1).trim()
  else s = s.replace(/^[a-z][a-z0-9_]*:\s+/i, '')
  s = s
    .replace(/\s*[—-]?\s*\/flows\/[0-9a-f-]{36}/gi, '')
    .replace(UUID_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (/^external API request failed$/i.test(s)) return 'the external system did not answer'
  if (/^missing (url|recipient)$/i.test(s)) return `the step is not set up (${s.slice(8)} missing)`
  return s || 'an unknown error'
}

/** Pure: the creator's in-app notice for a failed run. `recordLabel` is the
 *  record's FRIENDLY id (never a row id) or null. */
export function flowErrorNotice(
  flowName: string,
  reason: string,
  recordLabel: string | null
): { subject: string; message: string } {
  const about = recordLabel ? ` for ${recordLabel}` : ''
  return {
    subject: `Flow "${flowName}" failed${about}`.slice(0, 255),
    message: `${flowName} failed${about}: ${reason}.`.slice(0, 500)
  }
}

function notifyFlowError(ctx: ExecutionContext, err: unknown, opKey?: string | null): void {
  const last = lastErrorNotifyAt.get(appKey(ctx.flowId))
  if (last && Date.now() - last < 3_600_000) return
  lastErrorNotifyAt.set(appKey(ctx.flowId), Date.now())
  void (async () => {
    const creator = await resolveFlowCreator(ctx.flowId)
    if (!creator) return
    // The executor holds no Fastify app — notifyUser only reads app.io, so a
    // shim over the io-holder gives it the socket server when one is up and
    // degrades to inbox-row-only (socket skipped) before boot completes.
    const { notifyUser } = await import('./notification-channels.js')
    const { getIo } = await import('./io-holder.js')
    const appShim = { io: getIo() ?? undefined } as unknown as Parameters<typeof notifyUser>[0]
    const reason = friendlyFlowError(errorText(err, 300), opKey)
    // The record the run was about, by its friendly id only — a bare row id
    // tells nobody anything (no-internal-ids rule).
    let recordLabel: string | null = null
    const rec = flowRecordOf(ctx.payload)
    if (rec) {
      try {
        const { resolveFriendlyIds } = await import('./workflow-transitions.js')
        const label = (await resolveFriendlyIds(rec.collection, [rec.item])).get(rec.item)
        if (label && label !== rec.item) recordLabel = label
      } catch {
        /* the notice reads fine without it */
      }
    }
    const { buildFlowFailedMail } = await import('./mail-builders.js')
    const built = await buildFlowFailedMail(ctx.flowId, { error: errorText(err, 1000) }).catch(
      () => null
    )
    // The flow's page is the click target (an admin page), not text.
    const base = adminBaseUrl()
    const flowUrl =
      base && /^https?:\/\//i.test(base) ? `${base.replace(/\/$/, '')}/flows/${ctx.flowId}` : null
    const notice = flowErrorNotice(ctx.flowName, reason, recordLabel)
    await notifyUser(appShim, creator, {
      subject: notice.subject,
      category: 'system',
      message: notice.message,
      ...(flowUrl ? { target: { kind: 'external' as const, url: flowUrl } } : {}),
      ...(built ? { template: built.template, template_data: built.data } : {})
    })
  })().catch((notifyErr) =>
    ctx.log.warn({ err: notifyErr, flowId: ctx.flowId }, 'Flow error notification failed')
  )
}

export async function executeFlow(ctx: ExecutionContext): Promise<FlowData> {
  // Flow shadow mode (#354): a flow flagged shadow_mode runs its FULL logic
  // dry (side-effect ops render but never send/write) and records the run
  // with a 'shadow:' trigger prefix — a trial period before it acts for real.
  let lockTracked = false
  let automationRecord: { collection: string; item: string } | null = null
  if (!ctx.dryRun) {
    try {
      const flowRow = (await db('nivaro_flows')
        .where({ id: ctx.flowId })
        .first('shadow_mode', 'trigger_options')) as
        | { shadow_mode?: boolean | number; trigger_options?: string | null }
        | undefined
      // Concurrency guard (#623) — checked before the shadow flip so shadow
      // runs (which simulate real behaviour) honour the lock too.
      let concurrency: unknown
      try {
        concurrency = flowRow?.trigger_options
          ? (JSON.parse(flowRow.trigger_options) as Record<string, unknown>).concurrency
          : undefined
      } catch {
        concurrency = undefined
      }
      if (concurrency === 'skip' && runningFlows.has(appKey(ctx.flowId))) {
        ctx.log.info(
          { flowId: ctx.flowId, flowName: ctx.flowName, trigger: ctx.trigger },
          'skipped: previous run still going'
        )
        try {
          await db('nivaro_flow_runs').insert({
            id: randomUUID(),
            flow: ctx.flowId,
            trigger: ctx.trigger,
            status: 'skipped',
            started_at: new Date(),
            completed_at: new Date(),
            duration_ms: 0,
            input: JSON.stringify(ctx.payload),
            error_message: 'skipped: previous run still going',
            user: ctx.userId ?? null,
            ...(await chainFields('nivaro_flow_runs'))
          })
        } catch (runErr) {
          ctx.log.warn({ err: runErr, flowId: ctx.flowId }, 'Failed to record skipped flow run')
        }
        return { ...ctx.payload, $trigger: ctx.trigger, $skipped: true }
      }
      if (flowRow?.shadow_mode === true || flowRow?.shadow_mode === 1) {
        ctx = { ...ctx, dryRun: true, trace: ctx.trace ?? [], trigger: `shadow:${ctx.trigger}` }
      }
    } catch {
      /* shadow/concurrency lookup failure = run normally */
    }
    runningFlows.add(appKey(ctx.flowId))
    lockTracked = true
  }
  try {
    // #1106: the run is a Traffic Map source — its writes and partner calls read
    // "trigger → flow → …". A dry run (tester, shadow mode) sends and writes nothing.
    if (ctx.dryRun) return await executeFlowInner(ctx)
    const source: TrafficSource = {
      id: `flow:${ctx.flowId}`,
      label: ctx.flowName || 'Flow',
      kind: 'flow',
      trigger: flowTriggerKey(ctx.trigger, ctx.payload)
    }
    noteFlowTrigger(source)
    // #2079: viewers of the trigger record see "Automation is updating this record".
    automationRecord = flowRecordOf(ctx.payload)
    if (automationRecord)
      announceAutomation(automationRecord, { id: ctx.flowId, name: ctx.flowName }, 'start')
    return await withTrafficSource(source, () => executeFlowInner(ctx, source))
  } finally {
    if (lockTracked) runningFlows.delete(appKey(ctx.flowId))
    if (automationRecord)
      announceAutomation(automationRecord, { id: ctx.flowId, name: ctx.flowName }, 'end')
  }
}

async function executeFlowInner(ctx: ExecutionContext, source?: TrafficSource): Promise<FlowData> {
  const operations = await db<FlowOperation>('nivaro_flow_operations')
    .where({ flow: ctx.flowId })
    .orderBy('position_y')
    .orderBy('position_x')

  ctx.log.info(
    { flowId: ctx.flowId, flowName: ctx.flowName, trigger: ctx.trigger, ops: operations.length },
    'Flow execution started'
  )

  // No activity row here: the nivaro_flow_runs insert below records the same
  // flow/trigger/user with status, duration and output on top, and the Run
  // History panel reads from it. Duplicating it into nivaro_activity added ~20
  // rows/day of pure noise (same precedent as inbound flow webhooks).

  const runId = randomUUID()
  const startMs = Date.now()
  try {
    await db('nivaro_flow_runs').insert({
      id: runId,
      flow: ctx.flowId,
      trigger: ctx.trigger,
      status: 'running',
      started_at: new Date(),
      input: JSON.stringify(ctx.payload),
      user: ctx.userId ?? null,
      ...(await chainFields('nivaro_flow_runs'))
    })
  } catch (err) {
    ctx.log.warn({ err, flowId: ctx.flowId }, 'Failed to record flow run start')
  }
  // rt4 #16 — the run viewer follows this run step by step (watchers of the flows room only).
  runIdOf.set(ctx, runId)
  emitWatch('flows', 'flow:run', { flow_id: ctx.flowId, run_id: runId, status: 'running' })

  let data: FlowData = { ...ctx.payload, $trigger: ctx.trigger }
  // #535 — how far the run got. A condition that rejects still ends the run
  // 'success', so without these a flow that stopped MATCHING looks exactly
  // like one that matched: ops_run counts operations executed, `matched`
  // means something other than a condition ran, halted_at names the op whose
  // reject branch ended the chain.
  const progress = {
    ops: 0,
    matched: false,
    halted: null as string | null,
    // A chain that ENDED on a rejecting op other than a condition — a push
    // that 401'd, a custom op that failed — is a failed run, not a quiet
    // non-match. Recorded so the run lands 'error' (dead letters, retry,
    // creator notification) instead of 'success'.
    failed: null as { key: string; error: string } | null
  }
  const note = (
    op: { key: string; type: string },
    status: string,
    ended: boolean,
    output?: FlowData
  ) => {
    progress.ops++
    if (op.type !== 'condition' && status !== 'reject') progress.matched = true
    if (status === 'reject' && ended) {
      progress.halted = op.key
      // An item-read set to stop quietly on no match ends like a condition.
      const quiet = output?.$no_match === op.key
      if (op.type !== 'condition' && !quiet && !progress.failed) {
        const err = output?.$error
        progress.failed = {
          key: op.key,
          error: typeof err === 'string' && err ? err : `operation "${op.key}" failed`
        }
      }
    }
  }

  // A flow that pushes to a partner carries an obligation for the whole run:
  // a condition rejecting at op 2 means nothing was sent, and today that run
  // is recorded "success". Opened per record the flow is about, against the
  // first external-api op the flow carries (a flow with more than one push
  // is a Phase-2 refinement) — a flow core cannot attribute to a registered
  // kind opens nothing. A dry run (the Tester panel, or a shadow-mode flow)
  // never actually calls the partner — runExternalApi returns before it does
  // — so it must never be recorded as a real send or a real skip either.
  //
  // Opened when the run REACHES its first external-api op, not when the flow
  // fires: the `condition` ops before it are the flow deciding whether it
  // applies to this record at all ("has an MWF link", "is a workflow"), and a
  // partner that was never supposed to be told has nothing to be "skipped"
  // on — the record's partner lines used to show one such line per flow
  // whose condition rejected. A condition halt AFTER the push (a check on the
  // response) still finds the obligation open and resolves it below.
  const obligationParams = (() => {
    if (ctx.dryRun) return null
    const collection = typeof data.collection === 'string' ? data.collection : null
    const item =
      data.item != null
        ? String(data.item)
        : Array.isArray(data.keys) && data.keys.length > 0
          ? String(data.keys[0])
          : null
    if (!collection || !item) return null
    const apiOp = operations.find((op) => op.type === 'external-api')
    const apiName = apiOp
      ? String((parseOpts(apiOp) as { api_id?: unknown }).api_id ?? '').trim()
      : ''
    if (!apiName) return null
    return { collection, item, apiName, apiOpId: apiOp?.id ?? null }
  })()
  let obligationId: number | null = null
  const openObligation = async (): Promise<void> => {
    if (!obligationParams || obligationId != null) return
    try {
      const { openObligationForTrigger } = await import('./integration-obligations.js')
      obligationId = await openObligationForTrigger(
        {
          collection: obligationParams.collection,
          item: obligationParams.item,
          api: obligationParams.apiName,
          source: 'flow',
          flow_name: ctx.flowName
        },
        { trigger: 'flow', trigger_ref: runId }
      )
    } catch {
      // Bookkeeping only — a failure here must never block the run itself.
      obligationId = null
    }
  }

  try {
    // Every op this run executes — and whatever those ops write — hangs
    // under the run in the integration event chain. The run-row updates
    // below stay outside: they belong to the run itself, not its ops.
    // Migration 516: the run's activity rows are one burst, written by this flow.
    const flowScope = {
      group_key: activityGroupKey('flow_run', runId),
      actor: {
        kind: 'flow' as const,
        id: String(ctx.flowId),
        name: ctx.flowName || null,
        on_behalf_of: ctx.userId ?? null
      }
    }
    await withChainStep(`flow_run:${runId}`, () =>
      withActivityScope(flowScope, async () => {
        const opMap = new Map(operations.map((op) => [op.id, op]))
        const referencedIds = new Set(
          operations
            .flatMap((op) => [op.resolve, op.reject])
            .filter((id): id is string => id != null)
        )
        const rootOps = operations.filter((op) => !referencedIds.has(op.id))

        async function runChain(startId: string, chainData: FlowData): Promise<FlowData> {
          let currentId: string | null = startId
          let d = chainData
          const visited = new Set<string>()
          while (currentId) {
            if (visited.has(currentId)) {
              ctx.log.warn(
                { flowId: ctx.flowId, opId: currentId },
                'Cycle detected in flow, halting'
              )
              break
            }
            visited.add(currentId)
            const op = opMap.get(currentId)
            if (!op) break
            const opts = parseOpts(op)
            if (opts.async) {
              if (op.id === obligationParams?.apiOpId) await openObligation()
              runOperation(op, d, ctx).catch((err) =>
                ctx.log.warn({ err, flowId: ctx.flowId, key: op.key }, 'Async op failed')
              )
              ctx.log.debug(
                { flowId: ctx.flowId, key: op.key },
                'Operation fired async, continuing'
              )
              ctx.trace?.push({ key: op.key, name: op.name, type: op.type, status: 'async' })
              note(op, 'async', false)
              currentId = op.resolve ?? null
            } else {
              if (op.id === obligationParams?.apiOpId) await openObligation()
              const result = await runOperation(op, d, ctx)
              d = result.output
              ctx.log.debug(
                { flowId: ctx.flowId, key: op.key, status: result.status },
                'Operation executed'
              )
              ctx.trace?.push({
                key: op.key,
                name: op.name,
                type: op.type,
                status: result.status,
                preview: result.output[`$preview_${op.key}`]
              })
              currentId = result.status === 'resolve' ? op.resolve : op.reject
              note(op, result.status, currentId == null, result.output)
            }
          }
          return d
        }

        if (rootOps.length > 0) {
          // Fan-out: each root branch runs in parallel with the same initial data
          const results = await Promise.all(rootOps.map((root) => runChain(root.id, data)))
          // Merge outputs — last write wins for shared keys
          data = Object.assign(data, ...results)
        } else if (operations.length > 0) {
          ctx.log.warn(
            { flowId: ctx.flowId },
            'No root operation found, running in positional order'
          )
          for (const op of operations) {
            const result = await runOperation(op, data, ctx)
            data = result.output
            ctx.trace?.push({
              key: op.key,
              name: op.name,
              type: op.type,
              status: result.status,
              preview: result.output[`$preview_${op.key}`]
            })
            note(op, result.status, result.status === 'reject', result.output)
            if (result.status === 'reject') break
          }
        }
      })
    )

    // `__http_status` is bookkeeping between the push op and the obligation
    // resolve below — never part of the flow's own data. Read once here and
    // removed, so it reaches neither the stored run output nor the data this
    // function hands back to its caller (a parent flow merging a sub-flow's
    // result, most of all).
    const pushStatus = typeof data.__http_status === 'number' ? data.__http_status : null
    delete data.__http_status

    await db('nivaro_flow_runs')
      .where({ id: runId })
      .update({
        status: progress.failed ? 'error' : 'success',
        ...(progress.failed
          ? { error_message: `${progress.failed.key}: ${progress.failed.error}`.slice(0, 2000) }
          : {}),
        completed_at: new Date(),
        duration_ms: Date.now() - startMs,
        output: JSON.stringify(data),
        ops_run: progress.ops,
        matched: progress.matched,
        halted_at: progress.halted
      })
      .catch((err) =>
        ctx.log.warn({ err, flowId: ctx.flowId }, 'Failed to record flow run success')
      )
    emitWatch('flows', 'flow:run', {
      flow_id: ctx.flowId,
      run_id: runId,
      status: progress.failed ? 'error' : 'success',
      ms: Date.now() - startMs
    })

    // Resolve the obligation opened above (no-op when it is null — a flow
    // with nothing to push, or a dry run, opened nothing). `halted_at`
    // (migration 339 / Task 1's `note()`) is set for ANY op whose reject
    // branch is a dead end, not only `condition` ops — an external-api push
    // that 4xx'd or fetch-threw with no reject wired ends the chain the same
    // way a deliberate condition does. Only a real `condition` op counts as
    // a legitimate skip; a halt on anything else (the push itself, most
    // commonly — "fire the push, done") falls through to the HTTP-status
    // read below instead, so a genuine push failure is never recorded as a
    // deliberate non-send. Absent a condition halt, a pushed op's own HTTP
    // status decides landed vs. failed over the coarser `matched` flag — a
    // push that 4xx'd still "matched" but plainly did not land, and a
    // network exception (fetch threw, no `__http_status` at all) falls back
    // to whatever `$error` the op left behind.
    {
      const { resolveObligation, flowHaltReason } = await import('./integration-obligations.js')
      const haltedOp =
        progress.halted != null ? operations.find((o) => o.key === progress.halted) : undefined
      const halt =
        typeof data.$ext_skipped === 'string'
          ? data.$ext_skipped
          : haltedOp?.type === 'condition'
            ? flowHaltReason(progress.halted)
            : null
      const landed = pushStatus == null ? progress.matched : pushStatus >= 200 && pushStatus < 300
      // A 2xx is judged like a transition push (2026-11-09: every flow-sent MWF link sat at
      // `pending`, went `overdue` after the ack window and told the owner "MWF has not got"
      // a link MWF had accepted): a body that says OK / SUCCESS is `sent`; anything else
      // that landed stays `pending` for the ack sweep. (A 2xx carrying an error body is
      // already a 422 failure from the op itself.)
      const accepted = data.__ext_accepted === true
      delete data.__ext_accepted
      await resolveObligation(obligationId, {
        outcome: halt ? 'skipped' : landed ? (accepted ? 'sent' : 'pending') : 'failed',
        reason:
          halt ??
          (landed
            ? null
            : pushStatus != null
              ? `HTTP ${pushStatus}`
              : typeof data.$error === 'string'
                ? data.$error
                : 'flow ran but no operation acted')
      })
    }

    if (source) noteTrafficSourceRun(source, !progress.failed, Date.now() - startMs)
    if (progress.failed) {
      ctx.log.warn(
        { flowId: ctx.flowId, key: progress.failed.key, error: progress.failed.error },
        'Flow run failed'
      )
      notifyFlowError(
        ctx,
        new Error(`${progress.failed.key}: ${progress.failed.error}`),
        progress.failed.key
      )
    } else {
      ctx.log.info({ flowId: ctx.flowId }, 'Flow execution complete')
    }
    return data
  } catch (err) {
    ctx.log.error({ err, flowId: ctx.flowId }, 'Operation threw unexpectedly, halting flow')
    await db('nivaro_flow_runs')
      .where({ id: runId })
      .update({
        status: 'error',
        completed_at: new Date(),
        duration_ms: Date.now() - startMs,
        error_message: errorText(err)
      })
      .catch((updErr) =>
        ctx.log.warn({ err: updErr, flowId: ctx.flowId }, 'Failed to record flow run error')
      )
    emitWatch('flows', 'flow:run', {
      flow_id: ctx.flowId,
      run_id: runId,
      status: 'error',
      ms: Date.now() - startMs
    })
    // An obligation an unhandled error left open must not sit "pending"
    // forever misreporting the run as still in progress — it errored, and
    // that is known now.
    {
      const { resolveObligation } = await import('./integration-obligations.js')
      await resolveObligation(obligationId, {
        outcome: 'failed',
        reason: `flow errored: ${errorText(err, 400)}`
      })
    }
    if (source) noteTrafficSourceRun(source, false, Date.now() - startMs)
    // #622: tell the flow's creator the run errored — fire-and-forget,
    // throttled to one notification per flow per hour.
    notifyFlowError(ctx, err)
    throw err
  }
}

// ── Hook firehose / watch-room emits (#283/#287) ────────────────────────────
// Zero cost unless someone has the room open (same posture as the traffic
// feed): membership is checked before anything serializes.
function emitWatch(room: string, event: string, payload: Record<string, unknown>): void {
  // Cloud: the running tenant's watch room — named now, inside its context.
  const name = tenantScopedRoom(`watch:${room}`)
  void import('./io-holder.js')
    .then(({ getIo }) => {
      const io = getIo()
      if (!io) return
      if (roomListeners(io, name) === 0) return
      io.to(name).emit(event, { ...payload, at: new Date().toISOString() })
    })
    .catch(() => {})
}

export function emitFirehose(kind: string, payload: Record<string, unknown>): void {
  emitWatch('firehose', 'firehose:event', { kind, ...payload })
}
