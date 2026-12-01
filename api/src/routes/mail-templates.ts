import type { FastifyInstance } from 'fastify'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { requireAdminOrPermission } from '../middleware/authenticate.js'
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
/** Anything that reads as a network address: `scheme://host` or `//host`, in any text. */
const ADDRESS_RE = /(?:\b[a-z][a-z0-9+.-]*:)?\/\/([^\s"'<>/?#\\)`]*)/gi
/** The one Liquid form a holder may put in a URL attribute: a single variable, no filters. */
const SINGLE_VAR_RE = /^\{\{\s*[a-z_][a-z0-9_.]*\s*\}\}$/i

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

/** One literal URL value: null when it stays in this app, else the value. */
function offSite(v: string, hosts: readonly string[]): string | null {
  if (!v || v.startsWith('#')) return null
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(v)?.[1]?.toLowerCase()
  if (scheme && ['mailto', 'tel', 'cid'].includes(scheme)) return null
  if (!scheme && !v.startsWith('//')) return null // relative to this app
  if (scheme && scheme !== 'http' && scheme !== 'https') return v
  try {
    const host = new URL(v.startsWith('//') ? `https:${v}` : v).host.toLowerCase()
    return hosts.includes(host) ? null : v
  } catch {
    return v
  }
}

/** A URL-bearing value as written in a template (it may hold Liquid). */
function badUrlValue(raw: string, attr: string, hosts: readonly string[]): string | null {
  let value = raw.trim()
  if (attr === 'content') {
    // Only a refresh (`5; url=…`) carries an address in `content`.
    const m = /url\s*=\s*(.*)$/i.exec(value)
    if (!m) return null
    value = m[1].trim()
  }
  if (value.includes('{{') || value.includes('{%')) {
    // Exactly one plain variable (app data, filled at send) or nothing at all.
    return SINGLE_VAR_RE.test(value) ? null : value
  }
  const parts = attr === 'srcset' ? value.split(',') : [value]
  for (const part of parts) {
    const bad = offSite(part.trim().split(/\s+/)[0] ?? '', hosts)
    if (bad) return bad
  }
  return null
}

/**
 * Every place in `body` that links to or loads from another site, or that builds an address
 * with Liquid a holder may not use (filters, tags, mixed text in a URL attribute), as written.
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
  // A literal address anywhere (text, Liquid strings, comments): only this app's own hosts.
  for (const m of body.matchAll(ADDRESS_RE)) {
    const host = (m[1] ?? '').toLowerCase()
    if (!host || !hosts.includes(host)) out.push(m[0])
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
  const written = externalReference(body, hosts)
  if (written) return written
  const { previewMailBody } = await import('../services/mail.js')
  const data = ownSampleData()
  let rendered: string
  try {
    rendered = await previewMailBody(body, data)
  } catch {
    return null // a body that does not render is refused by nothing here; the editor shows why
  }
  const before = new Set(
    externalReferences(await renderMailTemplate(name, data).catch(() => ''), hosts)
  )
  return externalReferences(rendered, hosts).find((r) => !before.has(r)) ?? null
}

export async function mailTemplateRoutes(app: FastifyInstance): Promise<void> {
  // Administrators, and holders of the special permission `core.mail.edit_templates`.
  app.addHook('preHandler', requireAdminOrPermission(MAIL_EDIT_TEMPLATES))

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
