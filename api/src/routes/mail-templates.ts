import type { FastifyInstance } from 'fastify'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { requireAdmin, requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { MAIL_EDIT_TEMPLATES } from '../services/core-permissions/ai-comms-reports.js'
import {
  bustMailTemplateOverrides,
  listFileTemplates,
  readFileTemplate,
  renderMailTemplate,
  sendRawMail
} from '../services/mail.js'
import { bustNotificationTemplateCache } from '../services/notification-templates.js'

/**
 * Mail template editor (#18): view/edit/preview the Liquid mail templates —
 * a DB override layer above the file defaults (nivaro_mail_templates), with
 * per-template preview and test send. Revert = delete the override; the file
 * template is always the baseline.
 */

const NAME_RE = /^[a-z0-9_-]+$/i

/** Representative data so previews render something readable. */
const SAMPLE_DATA: Record<string, unknown> = {
  subject: 'Sample subject',
  message: 'This is a sample message body used by the preview.',
  html: '<p>This is a sample message body used by the preview.</p>',
  recipient_name: 'Alex Sample',
  user_name: 'Alex Sample',
  sender_name: 'Nivaro',
  collection: 'workflows',
  item: 'REQ-1234',
  action_url: 'https://example.com/collections/workflows/1',
  action_label: 'View item',
  entries: [
    { subject: 'A sample digest entry', snippet: 'What it was about…' },
    { subject: 'Another entry', snippet: 'More detail…' }
  ],
  generated_at: new Date().toISOString()
}

/**
 * Special permission `core.mail.edit_templates` limits (an administrator has none): `base` is the
 * chrome of every email, so a holder never changes it; and a holder's template may not point at
 * another site (links, images, styles) — a branded email from this app must not lead elsewhere.
 */
const HOLDER_LOCKED_TEMPLATES = Object.freeze(['base'])

/** Attributes whose value a mail client follows or loads. */
const URL_ATTR_RE =
  /\b(src|href|srcset|action|formaction|data|ping|background|poster|xlink:href|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
/** CSS references: url(...) and @import "...". */
const CSS_REF_RE =
  /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi
/** Exactly one Liquid variable, no filters. */
const SINGLE_VAR_RE = /^\{\{-?\s*([a-z_][a-z0-9_.]*)\s*-?\}\}$/i
/** Every Liquid tag and output in a template. */
const LIQUID_RE = /\{%-?[\s\S]*?-?%\}|\{\{-?[\s\S]*?-?\}\}/g
/**
 * The address variables Nivaro itself fills when it sends (read from the shipped templates). A
 * holder may put exactly one of these in a URL attribute or a partial's `*url` argument.
 */
const APP_URL_VARS = Object.freeze([
  'action_url',
  'record_url',
  'secondary_url',
  'manage_url',
  'report_url',
  'changes_url',
  'tasks_url',
  'rules_url',
  'review_url',
  'home_url',
  'approve_url',
  'reject_url',
  'queue_url',
  'login_url',
  'chat_url',
  'approvals_url',
  'unsubscribe_url',
  'decision.approve_url',
  'decision.reject_url',
  'app.url',
  't.url',
  'i.url',
  'item.url',
  'no_owner.url'
])
/** The app's own hosts (PUBLIC_URL, ADMIN_URL), lower case. */
function ownHosts(): string[] {
  const out: string[] = []
  for (const u of [config.PUBLIC_URL, config.ADMIN_URL]) {
    try {
      if (u) out.push(new URL(u).host.toLowerCase())
    } catch {
      /* an unparsable setting adds nothing */
    }
  }
  return out
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  colon: ':',
  sol: '/',
  bsol: '\\',
  period: '.',
  tab: '\t',
  newline: '\n',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  num: '#',
  lpar: '(',
  rpar: ')',
  commat: '@',
  quest: '?',
  excl: '!',
  equals: '=',
  percnt: '%'
}

/** What a mail client reads: HTML entities decoded (twice, for `&amp;#…`). */
function decodeEntities(v: string): string {
  let out = v
  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code =
          e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : m
      }
      return NAMED_ENTITIES[e.toLowerCase()] ?? m
    })
  }
  return out
}

/**
 * One literal URL value as a mail client would follow it: null when it stays in this app, else
 * the value. Entities decoded, whitespace and control characters dropped, then resolved against
 * the app's own origin; a value that still holds `&#` or a backslash is refused outright.
 */
function offSite(raw: string, hosts: readonly string[]): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this strips
  const v = decodeEntities(raw).replace(/[\u0000- \u007f]+/g, '')
  if (!v || v.startsWith('#')) return null
  if (v.includes('\\') || v.includes('&#') || /&[a-z]+;/i.test(v)) return raw
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(v)?.[1]?.toLowerCase()
  if (scheme && ['mailto', 'tel', 'cid'].includes(scheme)) return null
  let resolved: URL
  try {
    if (scheme) {
      // An absolute address is parsed on its own, never against a base: `https:evil.example`
      // resolved against an https base reads as a path on this app. http(s) must say `//host`.
      if ((scheme === 'http' || scheme === 'https') && !/^https?:\/\//i.test(v)) return raw
      resolved = new URL(v)
    } else {
      // Relative (`/x`, `x`, `?a`) or protocol-relative (`//host`): resolved against this app.
      resolved = new URL(v, `https://${hosts[0] ?? 'app.invalid'}`)
    }
  } catch {
    return raw
  }
  if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return raw
  return hosts.includes(resolved.host.toLowerCase()) ? null : raw
}

/** One variable reference a holder may use as an address. */
function isAppUrlVar(expr: string): boolean {
  const m = SINGLE_VAR_RE.exec(expr.trim())
  return !!m && APP_URL_VARS.includes(m[1].toLowerCase())
}

/** A URL-bearing value as written in a template (it may hold Liquid). */
function badUrlValue(raw: string, attr: string, hosts: readonly string[]): string | null {
  let value = raw.trim()
  if (attr === 'content') {
    // Only a refresh (`5; url=…`) carries an address in `content`.
    const m = /url\s*=\s*(.*)$/i.exec(decodeEntities(value))
    if (!m) return null
    value = m[1].trim()
  }
  if (value.includes('{{') || value.includes('{%')) {
    // Exactly one address the app fills at send, or nothing built by the template.
    return isAppUrlVar(value) ? null : value
  }
  // srcset: comma-separated "address descriptor" pairs; anywhere else the whole value is one
  // address (whitespace inside it is dropped by offSite, as a mail client would).
  if (attr !== 'srcset') return offSite(value, hosts)
  for (const part of value.split(',')) {
    const bad = offSite(part.trim().split(/\s+/)[0] ?? '', hosts)
    if (bad) return bad
  }
  return null
}

/**
 * Every place in `body` that links to or loads from another site, or that puts anything but a
 * literal in-app address or one of the app's own address variables where an address goes (URL
 * attributes, CSS `url(`/`@import`).
 */
export function externalReferences(body: string, hosts: readonly string[] = ownHosts()): string[] {
  const out: string[] = []
  for (const m of body.matchAll(URL_ATTR_RE)) {
    const raw = m[2] ?? m[3] ?? m[4] ?? ''
    const bad = badUrlValue(raw, m[1].toLowerCase(), hosts)
    if (bad) out.push(bad)
  }
  for (const m of body.matchAll(CSS_REF_RE)) {
    const raw = (m.slice(1).find((v) => v !== undefined) ?? '').trim()
    const bad = raw.includes('{{') || raw.includes('{%') ? raw : offSite(raw, hosts)
    if (bad) out.push(bad)
  }
  return out
}

/** The first such place, or null. */
export function externalReference(
  body: string,
  hosts: readonly string[] = ownHosts()
): string | null {
  return externalReferences(body, hosts)[0] ?? null
}

/** A Liquid tag or output as compared with the shipped template (whitespace and `-` ignored). */
function liquidKey(t: string): string {
  return t
    .replace(/^\{([{%])-?/, '{$1')
    .replace(/-?([}%])\}$/, '$1}')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The inside of a tag or output: `{%- if x -%}` → `if x`. */
function liquidInner(t: string): string {
  return t
    .replace(/^\{[{%]-?/, '')
    .replace(/-?[}%]\}$/, '')
    .trim()
}

/** A variable path: `name`, `a.b`, `rows[0].label`. */
const VAR_PATH = String.raw`[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*|\[\d+\])*`
/** A literal filter argument: a quoted string or a number. */
const LITERAL = String.raw`(?:'[^']*'|"[^"]*"|-?\d+(?:\.\d+)?)`
/** Filters that only format a value (never build a string out of pieces). */
const SAFE_FILTERS = Object.freeze([
  'escape',
  'escape_once',
  'upcase',
  'downcase',
  'capitalize',
  'date',
  'default',
  'truncate',
  'truncatewords',
  'round',
  'floor',
  'ceil',
  'abs'
])
const OUTPUT_RE = new RegExp(
  String.raw`^${VAR_PATH}(?:\s*\|\s*([a-z_]+)(?:\s*:\s*${LITERAL}(?:\s*,\s*${LITERAL})*)?)*$`,
  'i'
)
const FILTER_NAME_RE = /\|\s*([a-z_]+)/gi
/** A condition: variable paths, literals, comparison and logic words only. */
const CONDITION_RE = new RegExp(
  String.raw`^(?:${VAR_PATH}|${LITERAL}|==|!=|<>|<=|>=|<|>|and|or|contains|empty|blank|nil|null|true|false|\s+)+$`,
  'i'
)

/** Why one Liquid tag or output is not on a holder's allowlist, or null. */
function liquidPieceRefusal(piece: string): boolean {
  const inner = liquidInner(piece)
  if (piece.startsWith('{{')) {
    if (!OUTPUT_RE.test(inner)) return true
    for (const f of inner.matchAll(FILTER_NAME_RE))
      if (!SAFE_FILTERS.includes(f[1].toLowerCase())) return true
    return false
  }
  const tag = /^([a-z_]+)\b\s*([\s\S]*)$/i.exec(inner)
  if (!tag) return true
  const [, name, rest] = tag
  switch (name.toLowerCase()) {
    case 'if':
    case 'elsif':
    case 'unless':
      return !rest.trim() || !CONDITION_RE.test(rest.trim())
    case 'else':
    case 'endif':
    case 'endunless':
    case 'comment':
    case 'endcomment':
    case 'endblock':
      return rest.trim() !== ''
    case 'layout':
      return !/^(['"])base\1$/.test(rest.trim())
    case 'block':
      return !/^[a-z_][a-z0-9_]*$/i.test(rest.trim())
    default:
      return true
  }
}

/**
 * The Liquid a holder may not save (an administrator has no limit). A holder gets an ALLOWLIST:
 * `if` / `elsif` / `else` / `endif`, `unless` / `endunless` with plain conditions, `comment`,
 * `layout 'base'`, `block` / `endblock`, and outputs that are one variable path with only
 * formatting filters (escape, upcase, downcase, capitalize, date, default, truncate, number
 * rounding) and literal arguments. Anything else (for, render, include, assign, capture, raw,
 * echo, liquid, cycle, tablerow, increment, string-building filters…) is refused, unless that
 * exact tag or output (whitespace aside) is in the shipped file template of the same name, which
 * only binds and passes what Nivaro wrote. Returns the offending piece or null.
 */
export function holderLiquidRefusal(body: string, shipped: string | null): string | null {
  const trusted = new Set((shipped ?? '').match(LIQUID_RE)?.map(liquidKey) ?? [])
  for (const piece of body.match(LIQUID_RE) ?? []) {
    if (trusted.has(liquidKey(piece))) continue
    if (liquidPieceRefusal(piece)) return piece
  }
  // A lone `{{` or `{%` that never closes is Liquid this check could not read.
  const rest = body.replace(LIQUID_RE, '')
  if (rest.includes('{{') || rest.includes('{%')) return rest.slice(rest.search(/\{[{%]/), 80)
  return null
}

/** Every literal address anywhere in `body` (text, tags, comments, quoted strings) that is not
 *  this app's own, after entity decoding. Namespace URIs (DOCTYPE, xmlns) are not addresses. */
export function outsideAddresses(body: string, hosts: readonly string[] = ownHosts()): string[] {
  const text = decodeEntities(body)
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\\/g, '/')
  const out: string[] = []
  for (const m of text.matchAll(/(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s"'<>/?#)`]*)/gi)) {
    const host = (m[1] ?? '').toLowerCase()
    if (!host || !hosts.includes(host)) out.push(m[0])
  }
  for (const m of text.matchAll(/\b(?:javascript|vbscript|data|file):(?=\S)/gi)) out.push(m[0])
  return out
}

/** Sample data whose addresses point at this app (what real sends carry). */
function ownSampleData(): Record<string, unknown> {
  const origin = (() => {
    try {
      return new URL(config.ADMIN_URL || config.PUBLIC_URL).origin
    } catch {
      return ''
    }
  })()
  return { ...SAMPLE_DATA, action_url: `${origin}/collections/workflows/1` }
}

/**
 * Why a holder (not an administrator) may not save this template body, or null. The source is
 * checked as written, then rendered with sample data: the rendered email may hold no
 * address to another site that the current version of the template does not already have
 * (the email frame's own logo, say).
 */
async function holderTemplateRefusal(name: string, body: string): Promise<string | null> {
  const hosts = ownHosts()
  const written =
    holderLiquidRefusal(body, await readFileTemplate(name).catch(() => null)) ??
    outsideAddresses(body, hosts)[0] ??
    externalReference(body, hosts)
  if (written) return written
  const { previewMailBody } = await import('../services/mail.js')
  const data = ownSampleData()
  let rendered: string
  try {
    rendered = await previewMailBody(body, data)
  } catch {
    // Fail closed: what cannot be rendered with sample data cannot be checked.
    return 'the template could not be rendered with sample data, so it could not be checked'
  }
  // Second net: what the rendered email links to or loads, beyond what the current version
  // of this template already does (the frame's own logo, say).
  const refsOf = (html: string) => [
    ...externalReferences(html, hosts),
    ...outsideAddresses(html, hosts)
  ]
  const before = new Set(refsOf(await renderMailTemplate(name, data).catch(() => '')))
  return refsOf(rendered).find((r) => !before.has(r)) ?? null
}

export async function mailTemplateRoutes(app: FastifyInstance): Promise<void> {
  // `core.mail.edit_templates` is NOT REGISTERED in this release (controller ruling 2026-12-01):
  // administrators only — plain requireAdmin, so neither a grant row nor an extension declaring
  // the key opens these routes. The holder checks below stay (dormant) for when it returns: set
  // MAIL_EDIT_TEMPLATES_SHIPS to true then.
  const MAIL_EDIT_TEMPLATES_SHIPS = false as boolean
  app.addHook(
    'preHandler',
    MAIL_EDIT_TEMPLATES_SHIPS ? requireAdminOrPermission(MAIL_EDIT_TEMPLATES) : requireAdmin
  )

  /** The preview's baseline data — the editor seeds its test-data panel from
   *  this so what you see is exactly what an empty panel renders with. */
  app.get('/sample-data', async () => ({ data: SAMPLE_DATA }))

  app.get('/', async () => {
    const names = await listFileTemplates()
    const overrides = (await db('nivaro_mail_templates')
      .select('name', 'updated_at')
      .catch(() => [])) as Array<{ name: string; updated_at: Date }>
    const byName = new Map(overrides.map((o) => [o.name, o.updated_at]))
    return {
      data: names.map((n) => ({
        name: n,
        overridden: byName.has(n),
        updated_at: byName.get(n) ?? null
      }))
    }
  })

  app.get<{ Params: { name: string } }>('/:name', async (req, reply) => {
    if (!NAME_RE.test(req.params.name)) return reply.code(400).send({ error: 'Invalid name' })
    const file = await readFileTemplate(req.params.name)
    if (file === null) return reply.code(404).send({ error: 'Template not found' })
    const override = await db('nivaro_mail_templates')
      .where({ name: req.params.name })
      .first('body', 'updated_at')
    return {
      data: {
        name: req.params.name,
        file_body: file,
        override_body: override?.body ?? null,
        overridden: !!override,
        updated_at: override?.updated_at ?? null
      }
    }
  })

  app.put<{ Params: { name: string }; Body: { body?: string } }>('/:name', async (req, reply) => {
    if (!NAME_RE.test(req.params.name)) return reply.code(400).send({ error: 'Invalid name' })
    const body = String(req.body?.body ?? '')
    if (!body.trim()) return reply.code(400).send({ error: 'body is required' })
    if (!req.isAdmin) {
      if (HOLDER_LOCKED_TEMPLATES.includes(req.params.name.toLowerCase()))
        return reply.code(403).send({
          error: 'The email frame is for administrators to change',
          code: 'TEMPLATE_ADMIN_ONLY'
        })
      const ext = await holderTemplateRefusal(req.params.name, body)
      if (ext)
        return reply.code(400).send({
          error: `Templates cannot link to or load from other sites (${ext.slice(0, 120)})`,
          code: 'EXTERNAL_URL_NOT_ALLOWED'
        })
    }
    if ((await readFileTemplate(req.params.name)) === null) {
      return reply.code(404).send({ error: 'Template not found' })
    }
    const existing = await db('nivaro_mail_templates').where({ name: req.params.name }).first('id')
    if (existing) {
      await db('nivaro_mail_templates')
        .where({ id: existing.id })
        .update({ body, updated_by: req.user?.id ?? null, updated_at: new Date() })
    } else {
      await db('nivaro_mail_templates').insert({
        name: req.params.name,
        body,
        updated_by: req.user?.id ?? null,
        updated_at: new Date()
      })
    }
    bustMailTemplateOverrides()
    bustNotificationTemplateCache()
    await logActivity({
      action: 'mail-template-update',
      user: req.user?.id,
      item: req.params.name,
      req
    })
    return { data: { saved: true } }
  })

  /** Revert to the file default. */
  app.delete<{ Params: { name: string } }>('/:name', async (req, reply) => {
    if (!NAME_RE.test(req.params.name)) return reply.code(400).send({ error: 'Invalid name' })
    if (!req.isAdmin && HOLDER_LOCKED_TEMPLATES.includes(req.params.name.toLowerCase()))
      return reply.code(403).send({
        error: 'The email frame is for administrators to change',
        code: 'TEMPLATE_ADMIN_ONLY'
      })
    const deleted = await db('nivaro_mail_templates').where({ name: req.params.name }).del()
    bustMailTemplateOverrides()
    bustNotificationTemplateCache()
    if (deleted > 0) {
      await logActivity({
        action: 'mail-template-revert',
        user: req.user?.id,
        item: req.params.name,
        req
      })
    }
    return { data: { reverted: deleted > 0 } }
  })

  /** Render with sample data (or a caller-supplied draft body) → HTML. */
  app.post<{ Params: { name: string }; Body: { body?: string; data?: Record<string, unknown> } }>(
    '/:name/preview',
    async (req, reply) => {
      if (!NAME_RE.test(req.params.name)) return reply.code(400).send({ error: 'Invalid name' })
      const data = { ...SAMPLE_DATA, ...(req.body?.data ?? {}) }
      try {
        let html: string
        if (req.body?.body) {
          // Draft preview: render the unsaved body through the engine so the
          // editor can iterate before committing an override.
          const { previewMailBody } = await import('../services/mail.js')
          html = await previewMailBody(String(req.body.body), data)
        } else {
          html = await renderMailTemplate(req.params.name, data)
        }
        return reply.type('text/html').send(html)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return reply.code(400).send({ error: `Render failed: ${msg.slice(0, 400)}` })
      }
    }
  )

  /** Test send to the caller (mail test mode still applies on top). */
  app.post<{
    Params: { name: string }
    Body: { data?: Record<string, unknown>; to?: string; body?: string }
  }>('/:name/test-send', async (req, reply) => {
    if (!NAME_RE.test(req.params.name)) return reply.code(400).send({ error: 'Invalid name' })
    const me = await db('nivaro_users').where({ id: req.user!.id }).first('email')
    // Recipient defaults to the tester; an explicit address is allowed (admin
    // route, and mail test mode still redirects non-allowlisted addresses).
    const asked = String(req.body?.to ?? '').trim()
    // A holder (not an administrator) tests to their own address only.
    if (asked && !req.isAdmin && asked.toLowerCase() !== String(me?.email ?? '').toLowerCase()) {
      return reply.code(403).send({
        error: 'You can send a test to your own address only',
        code: 'TEST_TO_SELF_ONLY'
      })
    }
    const to = asked || String(me?.email ?? '')
    if (!to) return reply.code(400).send({ error: 'Your account has no email address' })
    const data = { ...SAMPLE_DATA, ...(req.body?.data ?? {}) }
    try {
      // An unsaved editor draft tests through the same engine as preview —
      // saving first must not be a precondition for seeing the real email.
      const html =
        typeof req.body?.body === 'string' && req.body.body.trim()
          ? await (await import('../services/mail.js')).previewMailBody(req.body.body, data)
          : await renderMailTemplate(req.params.name, data)
      await sendRawMail({
        to,
        subject: `[Template test] ${req.params.name}`,
        html,
        wrap: false,
        // A template TEST must arrive now — deferring it into the tester's
        // daily digest reads as "send failed".
        skipDigest: true,
        // A test send someone is watching: a failure is the answer, never retried later.
        autoRetry: false
      })
      return { data: { sent: true, to } }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: `Send failed: ${msg.slice(0, 400)}` })
    }
  })
}
