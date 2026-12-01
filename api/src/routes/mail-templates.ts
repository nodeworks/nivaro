import type { FastifyInstance } from 'fastify'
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
