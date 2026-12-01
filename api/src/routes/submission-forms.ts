import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scryptAsync = promisify(scrypt)

import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { requireAdminOrPermission } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { FORMS_CREATE_PUBLIC } from '../services/core-permissions/ai-comms-reports.js'
import { pokeOps } from '../services/ops-live.js'
import {
  mayMailReceipt,
  mintStatusToken,
  parseStatusPageConfig,
  STATUS_META_KEY,
  statusMetaOf,
  statusPageUrl,
  submitterEmail,
  withoutStatusMeta
} from '../services/submission-status.js'
import { overWindowLimit } from '../services/windowed-limit.js'
import type { CMSField, CMSRelation, User } from '../types.js'

/** "We received your request" with the status link, to the address the submitter gave. */
async function sendSubmissionReceivedMail(
  to: string,
  formName: string,
  statusUrl: string,
  exp: number
): Promise<void> {
  const { sendMail } = await import('../services/mail.js')
  const until = new Date(exp * 1000).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC'
  })
  await sendMail({
    // No retry of its own: a temporary SMTP failure resends by itself (536).
    autoRetry: true,
    to,
    subject: `We received your ${formName}`,
    template: 'notice',
    skipDigest: true,
    data: {
      heading: 'We received your request',
      lead: `Thanks for sending “${formName}”. You can follow where it stands on its status page, which updates while it is open.`,
      action_url: statusUrl,
      action_label: 'See its status',
      footnote: `Keep this email: the link is how you check on your request. It works until ${until}.`
    }
  })
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function parseJson<T>(v: string | null | undefined): T | null {
  if (!v) return null
  try {
    return JSON.parse(v) as T
  } catch {
    return null
  }
}

function toJsonStr(val: unknown): string | null {
  if (val == null) return null
  if (typeof val === 'string') return val
  return JSON.stringify(val)
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  const hash = (await scryptAsync(password, salt, 64)) as Buffer
  return `${salt}:${hash.toString('hex')}`
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':')
  if (!salt || !hash) return false
  const hashBuf = Buffer.from(hash, 'hex')
  const derived = (await scryptAsync(password, salt, 64)) as Buffer
  return hashBuf.length === derived.length && timingSafeEqual(hashBuf, derived)
}

/** Password attempts one IP gets per form per hour on top of the form's own submission rate. */
const PASSWORD_ATTEMPTS_FLOOR = 10

function generateToken(): string {
  return randomUUID().replace(/-/g, '').slice(0, 32)
}

function formatForm(row: Record<string, unknown>) {
  return {
    ...row,
    fields: parseJson<string[]>(row.fields as string) ?? [],
    form_config: parseJson<Record<string, unknown>>(row.form_config as string) ?? null,
    is_active: !!row.is_active,
    // Postgres and MySQL hand a COUNT back as a string ("0"); SQL Server as a number.
    ...(row.submission_count != null ? { submission_count: Number(row.submission_count) } : {}),
    password_hash: undefined // never expose hashes
  }
}

const AUDIT_SPECIALS = ['user-created', 'date-created', 'user-updated', 'date-updated']
const ALIAS_SPECIALS = ['alias', 'o2m', 'm2m', 'm2a', 'files', 'translations', 'no-data']

/**
 * What an anonymous public submission may write (security audit 2026-10-27).
 *
 * The record is created as the form's creator — usually an administrator, for whom the items
 * service skips its server-set-field pass and accepts nested relation writes. So the payload
 * is cut down here, before it gets there:
 *   - only top-level fields the form lists (layout field set or flat list), own keys only;
 *   - only plain values: string, number, boolean or null — an object or array is refused;
 *   - never an alias / O2M / M2M / M2A / files / translations field (by relation and by
 *     type), never the primary key, an audit stamp, a read-only or a computed field;
 *   - an M2O id stays (a scalar) because the form listed that field explicitly.
 */
export function sanitizeSubmission(
  collection: string,
  allowedFields: string[],
  submitted: unknown,
  fields: CMSField[],
  relations: CMSRelation[]
): { data: Record<string, unknown> } | { error: string } {
  if (submitted == null) return { data: {} }
  if (typeof submitted !== 'object' || Array.isArray(submitted)) {
    return { error: 'The submission must be an object of field values.' }
  }
  const input = submitted as Record<string, unknown>
  const byName = new Map(fields.map((f) => [f.field, f]))
  const out: Record<string, unknown> = {}
  for (const name of new Set(allowedFields)) {
    if (typeof name !== 'string' || name.includes('.') || !Object.hasOwn(input, name)) continue
    const f = byName.get(name)
    if (!f) continue // not a field of this collection
    const special = f.special ?? []
    const isAlias =
      f.type === 'alias' ||
      special.some((x) => ALIAS_SPECIALS.includes(x)) ||
      relations.some(
        (r) =>
          (r.one_collection === collection && r.one_field === name) ||
          (r.many_collection === collection && r.many_field === name && !r.one_collection)
      )
    const serverSet =
      name === 'id' ||
      special.some((x) => AUDIT_SPECIALS.includes(x)) ||
      f.readonly === true ||
      f.computed_type != null
    if (isAlias || serverSet) continue
    const v = input[name]
    if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
      return { error: `"${name}" must be a single value.` }
    }
    out[name] = v
  }
  return { data: out }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * Special permission `core.forms.create_public`: an administrator manages every form; a holder
 * manages only the forms they created, on collections they may create records in (each public
 * submission is saved AS the form's creator, so their own access bounds what it writes).
 */
const mayManage = requireAdminOrPermission(FORMS_CREATE_PUBLIC)

/** Narrows a forms read to the caller's own forms unless they are an administrator. */
function ownForms(req: FastifyRequest, alias = '') {
  return (q: Knex.QueryBuilder) => {
    if (!req.isAdmin) q.where(`${alias}created_by`, String(req.user?.id ?? ''))
  }
}

/** A holder may point a form only at a collection they may create records in. */
async function collectionRefusal(req: FastifyRequest, collection: string): Promise<string | null> {
  if (req.isAdmin) return null
  if (/^(nivaro_|directus_)/i.test(collection)) return 'Forms cannot write to system collections'
  const { can } = await import('../services/permissions.js')
  return (await can(req.user!, 'create', collection))
    ? null
    : 'You can only make a form for a collection you can create records in'
}

/**
 * May this form still take submissions as its creator? Only a form a non-admin made through
 * `core.forms.create_public` (created_via_permission, stored at create time) needs its creator to
 * still hold the key (or be an administrator now). Every other form keeps the old rule exactly:
 * an active creator is enough.
 */
async function creatorMayPublish(
  creator: User,
  form: { created_via_permission?: unknown }
): Promise<boolean> {
  const flagged = form.created_via_permission === true || Number(form.created_via_permission) === 1
  if (!flagged) return true
  const { hasPermission } = await import('../services/special-permissions.js')
  return hasPermission(creator, FORMS_CREATE_PUBLIC)
}

export async function submissionFormsRoutes(app: FastifyInstance) {
  // ── Admin routes ─────────────────────────────────────────────────────────────

  // GET / — list all forms with submission count
  app.get('/', { preHandler: mayManage }, async (req, reply) => {
    const forms = await db('nivaro_submission_forms as f')
      .modify(ownForms(req, 'f.'))
      .leftJoin(
        db('nivaro_submissions').select('form').count('id as cnt').groupBy('form').as('s'),
        's.form',
        'f.id'
      )
      .select('f.*', db.raw('COALESCE(s.cnt, 0) as submission_count'))
      .orderBy('f.created_at', 'desc')

    return reply.send({ data: forms.map(formatForm) })
  })

  // GET /:id — get one form with submission count
  app.get<{ Params: { id: string } }>('/:id', { preHandler: mayManage }, async (req, reply) => {
    const { id } = req.params
    const row = await db('nivaro_submission_forms as f')
      .leftJoin(
        db('nivaro_submissions').select('form').count('id as cnt').groupBy('form').as('s'),
        's.form',
        'f.id'
      )
      .select('f.*', db.raw('COALESCE(s.cnt, 0) as submission_count'))
      .where('f.id', id)
      .modify(ownForms(req, 'f.'))
      .first()

    if (!row) return reply.code(404).send({ error: 'Not found' })
    return reply.send({ data: formatForm(row as Record<string, unknown>) })
  })

  // POST / — create form
  app.post('/', { preHandler: mayManage }, async (req, reply) => {
    const body = req.body as {
      name: string
      collection: string
      fields: string[]
      form_config?: Record<string, unknown> | null
      password?: string
      expires_at?: string | null
      rate_limit_per_hour?: number
      is_active?: boolean
      success_message?: string | null
      layout_id?: number | null
    }

    if (!body.name?.trim()) return reply.code(400).send({ error: 'name is required' })
    if (!body.collection?.trim()) return reply.code(400).send({ error: 'collection is required' })
    if (!Array.isArray(body.fields) || body.fields.length === 0) {
      return reply.code(400).send({ error: 'fields must be a non-empty array' })
    }
    const refusedCollection = await collectionRefusal(req, body.collection.trim())
    if (refusedCollection) return reply.code(403).send({ error: refusedCollection })

    const id = randomUUID()
    const token = generateToken()
    const password_hash = body.password ? await hashPassword(body.password) : null

    await db('nivaro_submission_forms').insert({
      id,
      name: body.name.trim(),
      collection: body.collection.trim(),
      fields: toJsonStr(body.fields),
      form_config: body.form_config != null ? toJsonStr(body.form_config) : null,
      token,
      password_hash,
      expires_at: body.expires_at ? new Date(body.expires_at) : null,
      rate_limit_per_hour: body.rate_limit_per_hour ?? 60,
      is_active: body.is_active !== false ? 1 : 0,
      success_message: body.success_message ?? null,
      layout_id: body.layout_id ?? null,
      // Made by a non-admin through the special permission: it stops when they lose it.
      ...(!req.isAdmin && (await hasColumn('nivaro_submission_forms', 'created_via_permission'))
        ? { created_via_permission: true }
        : {}),
      created_by: req.user?.id ?? null,
      created_at: new Date(),
      updated_at: new Date()
    })

    const form = await db('nivaro_submission_forms').where({ id }).first()

    await logActivity({
      action: 'create',
      collection: 'nivaro_submission_forms',
      item: id,
      user: req.user?.id,
      req
    })

    return reply.code(201).send({ data: formatForm(form as Record<string, unknown>) })
  })

  // PATCH /:id — update form
  app.patch<{ Params: { id: string } }>('/:id', { preHandler: mayManage }, async (req, reply) => {
    const { id } = req.params
    const existing = await db('nivaro_submission_forms').where({ id }).modify(ownForms(req)).first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    const body = req.body as {
      name?: string
      collection?: string
      fields?: string[]
      form_config?: Record<string, unknown> | null
      password?: string
      expires_at?: string | null
      rate_limit_per_hour?: number
      is_active?: boolean
      success_message?: string | null
      layout_id?: number | null
    }

    if (body.collection !== undefined) {
      const refused = await collectionRefusal(req, String(body.collection).trim())
      if (refused) return reply.code(403).send({ error: refused })
    }
    const patch: Record<string, unknown> = { updated_at: new Date() }
    if (body.layout_id !== undefined) patch.layout_id = body.layout_id
    if (body.name !== undefined) patch.name = body.name.trim()
    if (body.collection !== undefined) patch.collection = body.collection.trim()
    if (body.fields !== undefined) patch.fields = toJsonStr(body.fields)
    if (body.form_config !== undefined)
      patch.form_config = body.form_config != null ? toJsonStr(body.form_config) : null
    if (body.password !== undefined && body.password !== '') {
      patch.password_hash = await hashPassword(body.password)
    } else if (body.password === '') {
      // Empty string clears the password
      patch.password_hash = null
    }
    if (body.expires_at !== undefined) {
      patch.expires_at = body.expires_at ? new Date(body.expires_at) : null
    }
    if (body.rate_limit_per_hour !== undefined) {
      patch.rate_limit_per_hour = body.rate_limit_per_hour
    }
    if (body.is_active !== undefined) patch.is_active = body.is_active ? 1 : 0
    if (body.success_message !== undefined) patch.success_message = body.success_message

    await db('nivaro_submission_forms').where({ id }).update(patch)
    const updated = await db('nivaro_submission_forms').where({ id }).first()

    await logActivity({
      action: 'update',
      collection: 'nivaro_submission_forms',
      item: id,
      user: req.user?.id,
      req
    })

    return reply.send({ data: formatForm(updated as Record<string, unknown>) })
  })

  // DELETE /:id — delete form + cascade submissions
  app.delete<{ Params: { id: string } }>('/:id', { preHandler: mayManage }, async (req, reply) => {
    const { id } = req.params
    const existing = await db('nivaro_submission_forms').where({ id }).modify(ownForms(req)).first()
    if (!existing) return reply.code(404).send({ error: 'Not found' })

    await db('nivaro_submissions').where({ form: id }).delete()
    await db('nivaro_submission_forms').where({ id }).delete()

    await logActivity({
      action: 'delete',
      collection: 'nivaro_submission_forms',
      item: id,
      user: req.user?.id,
      req
    })

    return reply.code(204).send()
  })

  // GET /:id/submissions — list submissions (paginated)
  app.get<{ Params: { id: string }; Querystring: { page?: string; limit?: string } }>(
    '/:id/submissions',
    { preHandler: mayManage },
    async (req, reply) => {
      const { id } = req.params
      const page = Math.max(1, Number(req.query.page ?? 1))
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25)))
      const offset = (page - 1) * limit

      const existing = await db('nivaro_submission_forms')
        .where({ id })
        .modify(ownForms(req))
        .first()
      if (!existing) return reply.code(404).send({ error: 'Not found' })

      const [{ total }] = (await db('nivaro_submissions')
        .where({ form: id })
        .count('id as total')) as [{ total: number }]

      const rows = await db('nivaro_submissions')
        .where({ form: id })
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset)

      const submissions = rows.map((r: Record<string, unknown>) => {
        const data = parseJson<Record<string, unknown>>(r.data as string) ?? {}
        return {
          ...r,
          // The status-link binding (a hash) is never shown; the admin sees that one exists.
          data: withoutStatusMeta(data),
          status_link: !!statusMetaOf(data)
        }
      })

      return reply.send({
        data: submissions,
        total: Number(total),
        page,
        limit
      })
    }
  )

  // DELETE /:id/submissions/:subId — delete a single submission
  app.delete<{ Params: { id: string; subId: string } }>(
    '/:id/submissions/:subId',
    { preHandler: mayManage },
    async (req, reply) => {
      const { id, subId } = req.params
      const form = await db('nivaro_submission_forms')
        .where({ id })
        .modify(ownForms(req))
        .first('id')
      if (!form) return reply.code(404).send({ error: 'Not found' })
      const sub = await db('nivaro_submissions').where({ id: subId, form: id }).first()
      if (!sub) return reply.code(404).send({ error: 'Not found' })

      await db('nivaro_submissions').where({ id: subId }).delete()

      await logActivity({
        action: 'delete',
        collection: 'nivaro_submissions',
        item: subId,
        user: req.user?.id,
        req
      })

      return reply.code(204).send()
    }
  )

  // ── Public routes (no auth) ───────────────────────────────────────────────────

  // GET /public/:token — return form metadata (no password info)
  app.get<{ Params: { token: string } }>('/public/:token', async (req, reply) => {
    const { token } = req.params
    const form = await db('nivaro_submission_forms').where({ token }).first()

    if (!form) return reply.code(404).send({ error: 'Form not found' })
    if (!form.is_active) return reply.code(404).send({ error: 'Form not found' })
    if (form.expires_at && new Date(form.expires_at) < new Date()) {
      return reply.code(404).send({ error: 'Form not found' })
    }

    let layout = null
    if (form.layout_id) {
      const { loadFormLayout } = await import('../services/form-layout.js')
      layout = await loadFormLayout(Number(form.layout_id), form.collection as string)
    }

    return reply.send({
      data: {
        name: form.name,
        collection: form.collection,
        fields: layout ? layout.field_paths : (parseJson<string[]>(form.fields) ?? []),
        layout,
        success_message: form.success_message ?? null,
        has_password: !!form.password_hash
      }
    })
  })

  // POST /public/:token — submit the form
  app.post<{ Params: { token: string } }>('/public/:token', async (req, reply) => {
    const { token } = req.params
    const body = (req.body ?? {}) as { data?: unknown; password?: string }

    const form = await db('nivaro_submission_forms').where({ token }).first()

    if (!form) return reply.code(404).send({ error: 'Form not found' })
    if (!form.is_active) return reply.code(404).send({ error: 'Form not found' })
    if (form.expires_at && new Date(form.expires_at) < new Date()) {
      return reply.code(410).send({ error: 'This form has expired' })
    }

    // Password check. Every attempt on a protected form counts against the
    // caller's IP before the password is compared, so guesses are capped — a
    // correct password after the cap is refused too until the window passes.
    const ip = req.ip ?? null
    if (form.password_hash) {
      if (!body.password) {
        return reply.code(401).send({ error: 'Password required' })
      }
      const maxAttempts =
        Math.max(PASSWORD_ATTEMPTS_FLOOR, Number(form.rate_limit_per_hour) || 0) +
        PASSWORD_ATTEMPTS_FLOOR
      if (
        await overWindowLimit(app.redis, `subform-pw:${form.id}:${ip ?? '-'}`, maxAttempts, 3600)
      ) {
        return reply.code(429).send({ error: 'Too many attempts. Please try again later.' })
      }
      if (!(await verifyPassword(body.password, form.password_hash))) {
        return reply.code(401).send({ error: 'Incorrect password' })
      }
    }

    // Rate limiting: count submissions from this IP in the last hour
    if (ip) {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)
      const [{ count: recentCount }] = (await db('nivaro_submissions')
        .where({ form: form.id, ip })
        .where('created_at', '>=', oneHourAgo)
        .count('id as count')) as [{ count: number }]

      if (Number(recentCount) >= Number(form.rate_limit_per_hour)) {
        return reply.code(429).send({ error: 'Rate limit exceeded. Please try again later.' })
      }
    }

    // Guard: never allow public submissions to write into system tables
    if (form.collection.startsWith('nivaro_')) {
      return reply.code(400).send({ error: 'Form not found' })
    }

    // Whitelist submitted data against allowed fields — the layout's field
    // set when a layout backs this form, else the flat fields list.
    let allowedFields = parseJson<string[]>(form.fields) ?? []
    if (form.layout_id) {
      const { loadFormLayout } = await import('../services/form-layout.js')
      const layout = await loadFormLayout(Number(form.layout_id), form.collection as string)
      if (layout) allowedFields = layout.field_paths
    }
    // Only plain values for the form's own scalar columns reach the items service — see
    // sanitizeSubmission (nested relation writes, alias fields and server-set fields are
    // never reachable from an anonymous POST, whoever created the form).
    const { getFields, getRelations } = await import('../services/collections.js')
    const [colFields, colRelations] = await Promise.all([
      getFields(form.collection as string),
      getRelations(form.collection as string)
    ])
    const clean = sanitizeSubmission(
      form.collection as string,
      allowedFields,
      body.data,
      colFields,
      colRelations
    )
    if ('error' in clean) return reply.code(400).send({ error: clean.error })
    const filteredData = clean.data

    // The record is created through the items service AS THE FORM'S CREATOR (the admin who
    // published it — the same "creator configured it" rule as dashboard links and widget
    // feeds): validation rules, defaults, hooks, rollups, revisions and the audit trail all
    // run, and the creator's own access bounds what a public form can write. A form whose
    // creator is no longer active stops accepting submissions.
    const creator = form.created_by
      ? ((await db('nivaro_users').where({ id: form.created_by, status: 'active' }).first()) as
          | User
          | undefined)
      : undefined
    if (!creator || !(await creatorMayPublish(creator, form))) {
      req.log.warn(
        { form: form.id },
        'public submission refused: the form has no active creator who may publish forms'
      )
      return reply.code(410).send({ error: 'This form is no longer accepting submissions.' })
    }

    // The per-IP hourly cap, taken atomically (the count above races: N parallel posts all
    // read the same count). Redis first, this process alone when Redis is down.
    if (
      ip &&
      (await overWindowLimit(
        app.redis,
        `subform:${form.id}:${ip}`,
        Number(form.rate_limit_per_hour) || 0,
        3600
      ))
    ) {
      return reply.code(429).send({ error: 'Rate limit exceeded. Please try again later.' })
    }

    let collectionId: string | number | null = null
    try {
      const { createOne } = await import('../services/items.js')
      const created = (await createOne(
        creator,
        form.collection as string,
        filteredData,
        undefined,
        undefined,
        {
          callerPayload: true
        }
      )) as Record<string, unknown> | null
      collectionId = (created?.id as string | number | undefined) ?? null
    } catch (err) {
      // A refusal the submitter can act on (a required field, a validation rule) keeps its
      // message; anything else — a value that does not fit its column, a driver error — is
      // the generic answer, never the driver's text.
      const e = err as { statusCode?: number; message?: string; violations?: unknown }
      req.log.warn({ err, form: form.id }, 'public submission refused')
      if ((e.statusCode === 400 || e.statusCode === 422) && e.violations) {
        return reply.code(400).send({ error: e.message, violations: e.violations })
      }
      return reply
        .code(400)
        .send({ error: 'One of the values does not fit its field. Check the form and try again.' })
    }

    // Insert submission record. Realtime round 9 (#22): a form with its status page on binds a
    // signed link to this submission (only the link's SHA-256 is stored, under a reserved key
    // admin reads never show).
    const submissionId = randomUUID()
    const statusCfg = parseStatusPageConfig(form.form_config)
    const status =
      statusCfg.enabled && collectionId != null
        ? mintStatusToken(submissionId, String(collectionId), statusCfg.ttl_days)
        : null
    await db('nivaro_submissions').insert({
      id: submissionId,
      form: form.id,
      data: toJsonStr(status ? { ...filteredData, [STATUS_META_KEY]: status.meta } : filteredData),
      ip,
      created_at: new Date()
    })
    // Realtime gaps 2026-11-17 (minor): an open form editor's Submissions list.
    pokeOps('submissions')
    const statusUrl = status ? statusPageUrl(status.token) : null
    const typed = statusUrl ? submitterEmail(statusCfg, filteredData) : null
    // The receipt goes to an address an anonymous person typed: capped per address and per form
    // (services/submission-status.ts), never only per IP. A cap hit = no email, nothing more said.
    const emailTo = typed && (await mayMailReceipt(app.redis, form.id, typed)) ? typed : null
    if (statusUrl && emailTo) {
      void sendSubmissionReceivedMail(
        emailTo,
        String(form.name),
        statusUrl,
        status!.meta.exp
      ).catch((err) => req.log.warn({ err, form: form.id }, 'submission status email failed'))
    }

    // The items service logged the create; this entry says it came from the public form.
    if (collectionId != null) {
      await logActivity({
        action: 'public-submission',
        user: null,
        collection: form.collection,
        item: String(collectionId),
        comment: `public submission via form "${form.name}"`,
        req
      })
    }

    return reply.code(201).send({
      data: {
        id: submissionId,
        message: form.success_message || 'Submitted successfully',
        ...(statusUrl ? { status_url: statusUrl, status_emailed: !!emailTo } : {})
      }
    })
  })
}
