import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { forgetPartnerWorkspaceIds } from '../middleware/workspace.js'
import { logActivity } from '../services/activity.js'
import { getRelations } from '../services/collections.js'
import { isNivaroCloud } from '../services/deployment-mode.js'
import { ForbiddenError, readItems, readOne } from '../services/items.js'
import { listPartnerActivity } from '../services/partner/audit.js'
import { forgetPartnerConfig, partnerViewFor } from '../services/partner/config.js'
import { partnerReadableFields } from '../services/partner/field-view.js'
import { sharePartnerFile, unsharePartnerFile } from '../services/partner/file-shares.js'
import {
  approvePartnerInvite,
  createPartnerInvite,
  listPartnerInvites,
  revokePartnerInvite
} from '../services/partner/invites.js'
import {
  cleanEmailDomains,
  createPartnerOrg,
  listPartnerMembers,
  partnerAdminError,
  resetPartnerFactor,
  setPartnerMemberStatus,
  setPartnerOrgAdmin,
  setPartnerOrgStatus,
  updatePartnerOrg
} from '../services/partner/membership.js'
import { notifyPartnerOrg } from '../services/partner/notify.js'
import {
  listPartnerShares,
  sharePartnerRecord,
  unsharePartnerRecord
} from '../services/partner/shares.js'
import {
  normalizePartnerTelemetry,
  validatePartnerTelemetryPatch
} from '../services/partner/telemetry-settings.js'
import type { PartnerMay } from '../services/partner/types.js'
import {
  partnerFieldShareOrgs,
  partnerMayOn,
  partnerPreviewUser,
  partnerWallOf
} from '../services/partner/wall.js'
import { rotatePartnerHostProof } from '../services/partner-hosts.js'
import {
  checkedFrontendOrigin,
  checkedHostname,
  checkedHostOrigin,
  checkedPartnerRole,
  invalid,
  requireUserCollection,
  sendCoded,
  validateView,
  viewWarnings
} from './admin-partner/validate.js'

/**
 * Partner workspace administration (/api/admin/partner/*): workspaces, hosts, field views,
 * organisations, members, invites, shares, activity and the staff preview. Every route is
 * admin-only, every write is logged and drops the partner config cache, and every bad value is a
 * 422 (nothing is stored "to be checked later"): a mistake here must never open access.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SECOND_FACTORS = ['app_or_email', 'app_only']
const HOST_STATUSES = ['pending', 'active', 'disabled']
const MAY: readonly string[] = ['read', 'reply', 'edit']

type Req = FastifyRequest
type Body = Record<string, unknown>

const bodyOf = (req: Req): Body =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Body) : {}
const queryOf = (req: Req) => (req.query ?? {}) as Record<string, string | undefined>
const paramsOf = (req: Req) => req.params as Record<string, string>
const who = (req: Req) => String(req.user?.id ?? '')

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

/** Wraps a handler: coded service errors answer as themselves, anything else is a real failure. */
const guarded =
  (fn: (req: Req, reply: FastifyReply) => Promise<unknown>) =>
  async (req: Req, reply: FastifyReply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return sendCoded(reply, err)
    }
  }

async function written(
  req: Req,
  action: string,
  collection: string,
  item: string,
  comment?: string
): Promise<void> {
  forgetPartnerConfig()
  try {
    await logActivity({ action, user: req.user?.id, collection, item, comment, req })
  } catch {
    /* the change stands */
  }
}

const notFound = (what: string) => partnerAdminError(404, 'PARTNER_NOT_FOUND', `${what} not found.`)

async function workspaceRow(id: string) {
  if (!UUID_RE.test(String(id))) throw notFound('Partner workspace')
  const row = (await db('nivaro_workspaces').where({ id, kind: 'partner' }).first()) as
    | Record<string, unknown>
    | undefined
  const settings = row
    ? ((await db('nivaro_partner_workspaces').where({ workspace_id: id }).first()) as
        | Record<string, unknown>
        | undefined)
    : undefined
  if (!row || !settings) throw notFound('Partner workspace')
  return { row, settings }
}

const workspaceOut = (row: Record<string, unknown>, s: Record<string, unknown>) => ({
  id: String(row.id),
  name: row.name,
  slug: row.slug,
  org_collection: s.org_collection,
  frontend_origin: s.frontend_origin ?? null,
  second_factor: s.second_factor,
  partner_role: s.partner_role ?? null,
  branding: parseJson(s.branding, {}),
  // Migration 607: the workspace's telemetry switches, normalized (NULL or no column = defaults).
  telemetry: normalizePartnerTelemetry(s.telemetry ?? null)
})

function checkedBranding(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('Branding must be an object.')
  const text = JSON.stringify(raw)
  if (text.length > 20_000) throw invalid('Branding is too large.')
  return text
}

async function orgRow(orgId: string) {
  const row = UUID_RE.test(String(orgId))
    ? ((await db('nivaro_partner_orgs').where({ id: orgId }).first()) as
        | Record<string, unknown>
        | undefined)
    : undefined
  if (!row) throw notFound('Organisation')
  return row
}

const orgOut = (r: Record<string, unknown>) => ({
  id: String(r.id),
  workspace_id: String(r.workspace_id),
  linked_item: String(r.linked_item),
  name: r.name,
  email_domains: parseJson<string[]>(r.email_domains, []),
  status: r.status,
  created_at: r.created_at ?? null
})

const hostOut = (r: Record<string, unknown>) => ({
  id: Number(r.id),
  workspace_id: String(r.workspace_id),
  hostname: r.hostname,
  origin: r.origin ?? null,
  status: r.status,
  has_proof: !!r.proof_hash,
  created_at: r.created_at ?? null
})

const viewOut = (r: Record<string, unknown>) => ({
  collection: String(r.collection),
  readable: parseJson<string[]>(r.readable_fields, []),
  writable: parseJson<string[]>(r.writable_fields, []),
  filterable: parseJson<string[]>(r.filterable_fields, []),
  may_create: r.may_create === true || r.may_create === 1 || r.may_create === '1',
  share_field: r.share_field ?? null,
  share_field_may: r.share_field_may,
  owner_field: r.owner_field ?? null,
  parent_field: r.parent_field ?? null,
  transitions: parseJson<string[]>(r.transitions, []),
  form_layout: r.form_layout ?? null
})

/** The configured display labels of `fields` on `collection` (field → label); a field with
 *  no label, or a failed read, is left out. */
async function fieldLabels(collection: string, fields: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const wanted = [...new Set(fields.filter(Boolean))]
  if (!wanted.length) return out
  try {
    const rows = (await db('nivaro_fields')
      .where({ collection })
      .whereIn('field', wanted)
      .select('field', 'label')) as Array<{ field: string; label: string | null }>
    for (const r of rows) {
      const label = String(r.label ?? '').trim()
      if (label) out.set(String(r.field), label)
    }
  } catch {
    // the keys stand in
  }
  return out
}

/** A spreadsheet cell: quoted, and never read as a formula (leading = + - @ tab or CR). */
export function csvCell(v: unknown): string {
  let s = v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\r\n]/.test(s) || s.startsWith("'") ? `"${s.replace(/"/g, '""')}"` : s
}

export async function adminPartnerRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin)

  // ─── workspaces ─────────────────────────────────────────────────────────────

  app.get(
    '/workspaces',
    guarded(async () => {
      const rows = (await db('nivaro_workspaces')
        .where({ kind: 'partner' })
        .orderBy('name')) as Array<Record<string, unknown>>
      const settings = (await db('nivaro_partner_workspaces')) as Array<Record<string, unknown>>
      const by = new Map(settings.map((s) => [String(s.workspace_id).toLowerCase(), s]))
      return {
        data: rows.flatMap((r) => {
          const s = by.get(String(r.id).toLowerCase())
          return s ? [workspaceOut(r, s)] : []
        })
      }
    })
  )

  app.post(
    '/workspaces',
    guarded(async (req, reply) => {
      const b = bodyOf(req)
      const name = typeof b.name === 'string' ? b.name.trim() : ''
      if (!name || name.length > 200) throw invalid('Name is required (200 characters at most).')
      const orgCollection = await requireUserCollection(
        b.org_collection,
        'The organisation collection'
      )
      const frontendOrigin = checkedFrontendOrigin(req, b.frontend_origin)
      const secondFactor = b.second_factor ?? 'app_or_email'
      if (typeof secondFactor !== 'string' || !SECOND_FACTORS.includes(secondFactor))
        throw invalid('Second factor is app_or_email or app_only.')
      const partnerRole = await checkedPartnerRole(b.partner_role)
      const branding = checkedBranding(b.branding)
      const id = randomUUID()
      const now = new Date()
      const slug = `partner-${name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60)}-${id.slice(0, 8)}`
      await db.transaction(async (trx) => {
        await trx('nivaro_workspaces').insert({
          id,
          name,
          slug,
          kind: 'partner',
          created_at: now,
          updated_at: now
        })
        await trx('nivaro_partner_workspaces').insert({
          workspace_id: id,
          org_collection: orgCollection,
          frontend_origin: frontendOrigin,
          second_factor: secondFactor,
          partner_role: partnerRole,
          branding,
          created_at: now,
          updated_at: now,
          created_by: who(req) || null
        })
      })
      forgetPartnerWorkspaceIds()
      await written(req, 'partner_workspace_create', 'nivaro_workspaces', id, name)
      const { row, settings } = await workspaceRow(id)
      return reply.code(201).send({ data: workspaceOut(row, settings) })
    })
  )

  app.get(
    '/workspaces/:id',
    guarded(async (req) => {
      const { row, settings } = await workspaceRow(paramsOf(req).id)
      return { data: workspaceOut(row, settings) }
    })
  )

  app.patch(
    '/workspaces/:id',
    guarded(async (req) => {
      const { id } = paramsOf(req)
      const { settings } = await workspaceRow(id)
      const b = bodyOf(req)
      const now = new Date()
      const ws: Record<string, unknown> = { updated_at: now }
      const set: Record<string, unknown> = { updated_at: now }
      if (b.name !== undefined) {
        const name = typeof b.name === 'string' ? b.name.trim() : ''
        if (!name || name.length > 200) throw invalid('Name is required (200 characters at most).')
        ws.name = name
      }
      if (b.org_collection !== undefined) {
        const next = await requireUserCollection(b.org_collection, 'The organisation collection')
        // Organisations and field views are tied to the collection: it cannot change under them.
        if (next.toLowerCase() !== String(settings.org_collection).toLowerCase()) {
          const used =
            (await db('nivaro_partner_orgs').where({ workspace_id: id }).first('id')) ||
            (await db('nivaro_partner_collections').where({ workspace_id: id }).first('id'))
          if (used)
            throw partnerAdminError(
              409,
              'PARTNER_ORG_COLLECTION_IN_USE',
              'The organisation collection cannot change while organisations or collection views exist.'
            )
        }
        set.org_collection = next
      }
      if (b.frontend_origin !== undefined)
        set.frontend_origin = checkedFrontendOrigin(req, b.frontend_origin)
      if (b.second_factor !== undefined) {
        if (typeof b.second_factor !== 'string' || !SECOND_FACTORS.includes(b.second_factor))
          throw invalid('Second factor is app_or_email or app_only.')
        set.second_factor = b.second_factor
      }
      if (b.partner_role !== undefined) set.partner_role = await checkedPartnerRole(b.partner_role)
      if (b.branding !== undefined) set.branding = checkedBranding(b.branding)
      if (b.telemetry !== undefined) {
        // The whole object (keys left out take their defaults); 400 INVALID_TELEMETRY otherwise.
        const telemetry = validatePartnerTelemetryPatch(b.telemetry)
        if (!(await hasColumn('nivaro_partner_workspaces', 'telemetry')))
          throw partnerAdminError(
            409,
            'PARTNER_TELEMETRY_UNAVAILABLE',
            'Telemetry settings need database migration 607, which has not run here yet.'
          )
        set.telemetry = JSON.stringify(telemetry)
      }
      await db.transaction(async (trx) => {
        if (ws.name !== undefined) await trx('nivaro_workspaces').where({ id }).update(ws)
        await trx('nivaro_partner_workspaces').where({ workspace_id: id }).update(set)
      })
      forgetPartnerWorkspaceIds()
      await written(req, 'partner_workspace_update', 'nivaro_workspaces', id)
      const next = await workspaceRow(id)
      return { data: workspaceOut(next.row, next.settings) }
    })
  )

  app.delete(
    '/workspaces/:id',
    guarded(async (req, reply) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      await db.transaction(async (trx) => {
        if (await trx('nivaro_partner_orgs').where({ workspace_id: id }).first('id'))
          throw partnerAdminError(
            409,
            'PARTNER_WORKSPACE_HAS_ORGS',
            'This workspace still has organisations; remove them first.'
          )
        await trx('nivaro_partner_hosts').where({ workspace_id: id }).del()
        await trx('nivaro_partner_collections').where({ workspace_id: id }).del()
        await trx('nivaro_partner_workspaces').where({ workspace_id: id }).del()
        await trx('nivaro_workspaces').where({ id, kind: 'partner' }).del()
      })
      forgetPartnerWorkspaceIds()
      await written(req, 'partner_workspace_delete', 'nivaro_workspaces', id)
      return reply.code(204).send()
    })
  )

  // ─── hosts ──────────────────────────────────────────────────────────────────

  app.get(
    '/workspaces/:id/hosts',
    guarded(async (req) => {
      await workspaceRow(paramsOf(req).id)
      const rows = (await db('nivaro_partner_hosts')
        .where({ workspace_id: paramsOf(req).id })
        .orderBy('id')) as Array<Record<string, unknown>>
      return { data: rows.map(hostOut) }
    })
  )

  /** A host's status as an admin may set it: under Nivaro Cloud the control plane activates it. */
  const checkedHostStatus = (raw: unknown, fallback: string): string => {
    const status = raw ?? fallback
    if (typeof status !== 'string' || !HOST_STATUSES.includes(status))
      throw invalid('Status is pending, active or disabled.')
    if (isNivaroCloud() && status === 'active')
      throw partnerAdminError(
        409,
        'PARTNER_HOST_CLOUD_ACTIVATION',
        'Under Nivaro Cloud the control plane activates a partner host.'
      )
    return status
  }

  const hostnameTaken = async (hostname: string, exceptId?: number) => {
    const q = db('nivaro_partner_hosts').where({ hostname })
    if (exceptId !== undefined) q.whereNot({ id: exceptId })
    return !!(await q.first('id'))
  }
  const taken = () =>
    partnerAdminError(409, 'PARTNER_HOST_EXISTS', 'That hostname is already a partner host.')

  app.post(
    '/workspaces/:id/hosts',
    guarded(async (req, reply) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      const b = bodyOf(req)
      const hostname = checkedHostname(req, b.hostname)
      const origin = checkedHostOrigin(hostname, b.origin)
      const status = checkedHostStatus(b.status, 'pending')
      if (await hostnameTaken(hostname)) throw taken()
      const now = new Date()
      let hostId: number
      try {
        const ins = (await db('nivaro_partner_hosts').insert(
          {
            workspace_id: id,
            hostname,
            origin,
            status,
            created_at: now,
            updated_at: now,
            created_by: who(req) || null
          },
          ['id']
        )) as unknown[]
        const first = ins[0] as { id?: unknown } | number
        hostId = Number(typeof first === 'object' && first !== null ? first.id : first)
      } catch (err) {
        if (await hostnameTaken(hostname)) throw taken()
        throw err
      }
      await written(req, 'partner_host_create', 'nivaro_partner_hosts', String(hostId), hostname)
      const row = (await db('nivaro_partner_hosts').where({ id: hostId }).first()) as Record<
        string,
        unknown
      >
      return reply.code(201).send({ data: hostOut(row) })
    })
  )

  async function hostRow(hostId: string) {
    const n = Number(hostId)
    const row = Number.isInteger(n)
      ? ((await db('nivaro_partner_hosts').where({ id: n }).first()) as
          | Record<string, unknown>
          | undefined)
      : undefined
    if (!row) throw notFound('Partner host')
    return row
  }

  app.patch(
    '/hosts/:hostId',
    guarded(async (req) => {
      const row = await hostRow(paramsOf(req).hostId)
      const b = bodyOf(req)
      const update: Record<string, unknown> = { updated_at: new Date() }
      let hostname = String(row.hostname)
      if (b.hostname !== undefined) {
        hostname = checkedHostname(req, b.hostname)
        if (await hostnameTaken(hostname, Number(row.id))) throw taken()
        update.hostname = hostname
      }
      // A renamed host is a new host: pending again, no proof, until it is set up and activated.
      if (b.hostname !== undefined && hostname !== String(row.hostname)) {
        update.status = 'pending'
        update.proof_hash = null
      }
      // A changed name drops an origin that no longer matches it unless a new one is given.
      if (b.origin !== undefined || b.hostname !== undefined)
        update.origin = checkedHostOrigin(hostname, b.origin !== undefined ? b.origin : null)
      if (b.status !== undefined) {
        const next = checkedHostStatus(b.status, String(row.status))
        // A rename resets to pending; activating the renamed host is a separate, explicit PATCH.
        if (!(update.status === 'pending' && next === 'active')) update.status = next
      }
      try {
        await db('nivaro_partner_hosts')
          .where({ id: Number(row.id) })
          .update(update)
      } catch (err) {
        if (update.hostname && (await hostnameTaken(hostname, Number(row.id)))) throw taken()
        throw err
      }
      await written(req, 'partner_host_update', 'nivaro_partner_hosts', String(row.id), hostname)
      return { data: hostOut((await hostRow(String(row.id))) as Record<string, unknown>) }
    })
  )

  app.delete(
    '/hosts/:hostId',
    guarded(async (req, reply) => {
      const row = await hostRow(paramsOf(req).hostId)
      await db('nivaro_partner_hosts')
        .where({ id: Number(row.id) })
        .del()
      await written(
        req,
        'partner_host_delete',
        'nivaro_partner_hosts',
        String(row.id),
        String(row.hostname)
      )
      return reply.code(204).send()
    })
  )

  app.post(
    '/hosts/:hostId/rotate-proof',
    guarded(async (req) => {
      const row = await hostRow(paramsOf(req).hostId)
      if (isNivaroCloud())
        throw partnerAdminError(
          409,
          'PARTNER_HOST_CLOUD_PROOF',
          'Under Nivaro Cloud the edge Worker derives the proof; it cannot be rotated here.'
        )
      const proof = await rotatePartnerHostProof(Number(row.id))
      // The proof itself is never logged.
      await written(req, 'partner_host_rotate_proof', 'nivaro_partner_hosts', String(row.id))
      return { proof }
    })
  )

  // ─── collections (field views) ──────────────────────────────────────────────

  const roleOf = async (workspaceId: string) =>
    (
      (await db('nivaro_partner_workspaces')
        .where({ workspace_id: workspaceId })
        .first('partner_role')) as { partner_role?: unknown } | undefined
    )?.partner_role ?? null

  app.get(
    '/workspaces/:id/collections',
    guarded(async (req) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      const role = await roleOf(id)
      const rows = (await db('nivaro_partner_collections')
        .where({ workspace_id: id })
        .orderBy('collection')) as Array<Record<string, unknown>>
      const data = []
      for (const r of rows) {
        const v = viewOut(r)
        data.push({
          ...v,
          warnings: await viewWarnings(role ? String(role) : null, v.collection, {
            readable: v.readable,
            writable: v.writable,
            mayCreate: v.may_create
          }).catch(() => ['The partner role policy could not be checked.'])
        })
      }
      return { data }
    })
  )

  app.put(
    '/workspaces/:id/collections/:collection',
    guarded(async (req) => {
      const { id, collection: rawCollection } = paramsOf(req)
      const { settings } = await workspaceRow(id)
      const orgCollection = String(settings.org_collection)
      const collection = await requireUserCollection(rawCollection, 'The collection')
      const hasShareView = async (c: string) => {
        const row = (await db('nivaro_partner_collections')
          .where({ workspace_id: id })
          .whereRaw('lower(collection) = ?', [c.toLowerCase()])
          .first('share_field', 'owner_field', 'parent_field')) as
          | Record<string, unknown>
          | undefined
        return !!row && !row.owner_field && !row.parent_field
      }
      const hasView = async (c: string) =>
        !!(await db('nivaro_partner_collections')
          .where({ workspace_id: id })
          .whereRaw('lower(collection) = ?', [c.toLowerCase()])
          .first('id'))
      const v = await validateView(collection, orgCollection, bodyOf(req), hasShareView, hasView)
      const values = {
        readable_fields: JSON.stringify(v.readable),
        writable_fields: JSON.stringify(v.writable),
        filterable_fields: JSON.stringify(v.filterable),
        may_create: v.mayCreate,
        share_field: v.shareField,
        share_field_may: v.shareFieldMay,
        owner_field: v.ownerField,
        parent_field: v.parentField,
        transitions: JSON.stringify(v.transitions),
        form_layout: v.formLayout,
        updated_at: new Date()
      }
      const existing = (await db('nivaro_partner_collections')
        .where({ workspace_id: id })
        .whereRaw('lower(collection) = ?', [collection.toLowerCase()])
        .first('id')) as { id: number } | undefined
      if (existing) await db('nivaro_partner_collections').where({ id: existing.id }).update(values)
      else
        await db('nivaro_partner_collections').insert({
          ...values,
          workspace_id: id,
          collection,
          created_at: new Date()
        })
      await written(req, 'partner_collection_save', 'nivaro_partner_collections', collection, id)
      const warnings = await viewWarnings(
        settings.partner_role ? String(settings.partner_role) : null,
        collection,
        v
      ).catch(() => ['The partner role policy could not be checked.'])
      return {
        data: {
          collection,
          readable: v.readable,
          writable: v.writable,
          filterable: v.filterable,
          may_create: v.mayCreate,
          share_field: v.shareField,
          share_field_may: v.shareFieldMay,
          owner_field: v.ownerField,
          parent_field: v.parentField,
          transitions: v.transitions,
          form_layout: v.formLayout
        },
        warnings
      }
    })
  )

  app.delete(
    '/workspaces/:id/collections/:collection',
    guarded(async (req, reply) => {
      const { id, collection } = paramsOf(req)
      await workspaceRow(id)
      const others = (await db('nivaro_partner_collections')
        .where({ workspace_id: id })
        .whereNotNull('parent_field')
        .select('collection', 'parent_field')) as Array<{
        collection: string
        parent_field: string
      }>
      if (others.length) {
        const rels = await getRelations()
        const target = String(collection).toLowerCase()
        const child = others.find((o) =>
          rels.some(
            (r) =>
              String(r.many_collection).toLowerCase() === String(o.collection).toLowerCase() &&
              String(r.many_field).toLowerCase() === String(o.parent_field).toLowerCase() &&
              String(r.one_collection ?? '').toLowerCase() === target
          )
        )
        if (child)
          throw partnerAdminError(
            409,
            'PARTNER_VIEW_IS_PARENT',
            `The ${child.collection} view uses this collection as its parent; remove that view first.`
          )
      }
      const n = Number(
        await db('nivaro_partner_collections')
          .where({ workspace_id: id })
          .whereRaw('lower(collection) = ?', [String(collection).toLowerCase()])
          .del()
      )
      if (!n) throw notFound('Collection view')
      await written(req, 'partner_collection_delete', 'nivaro_partner_collections', collection, id)
      return reply.code(204).send()
    })
  )

  // ─── organisations ──────────────────────────────────────────────────────────

  app.get(
    '/workspaces/:id/orgs',
    guarded(async (req) => {
      await workspaceRow(paramsOf(req).id)
      const rows = (await db('nivaro_partner_orgs')
        .where({ workspace_id: paramsOf(req).id })
        .orderBy('name')) as Array<Record<string, unknown>>
      return { data: rows.map(orgOut) }
    })
  )

  app.post(
    '/workspaces/:id/orgs',
    guarded(async (req, reply) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      const b = bodyOf(req)
      const { id: orgId } = await createPartnerOrg({
        workspaceId: id,
        linkedItem: b.linked_item as string,
        name: b.name as string,
        emailDomains: Array.isArray(b.email_domains) ? (b.email_domains as string[]) : [],
        by: who(req)
      })
      return reply.code(201).send({ data: orgOut(await orgRow(orgId)) })
    })
  )

  app.patch(
    '/orgs/:orgId',
    guarded(async (req) => {
      const { orgId } = paramsOf(req)
      await orgRow(orgId)
      const b = bodyOf(req)
      if (b.status !== undefined && b.status !== 'active' && b.status !== 'disabled')
        throw invalid('Status is active or disabled.')
      if (b.email_domains !== undefined) {
        if (!Array.isArray(b.email_domains)) throw invalid('Email domains must be a list.')
        cleanEmailDomains(b.email_domains)
      }
      if (b.name !== undefined || b.email_domains !== undefined)
        await updatePartnerOrg(
          orgId,
          {
            ...(b.name !== undefined ? { name: b.name as string } : {}),
            ...(b.email_domains !== undefined ? { emailDomains: b.email_domains as string[] } : {})
          },
          who(req)
        )
      if (b.status !== undefined)
        await setPartnerOrgStatus(app, orgId, b.status as 'active' | 'disabled', who(req))
      forgetPartnerConfig()
      return { data: orgOut(await orgRow(orgId)) }
    })
  )

  // ─── members and invites ────────────────────────────────────────────────────

  app.get(
    '/orgs/:orgId/members',
    guarded(async (req) => ({ data: await listPartnerMembers(paramsOf(req).orgId) }))
  )

  app.patch(
    '/members/:userId',
    guarded(async (req) => {
      const { userId } = paramsOf(req)
      const b = bodyOf(req)
      if (b.status !== undefined && b.status !== 'active' && b.status !== 'disabled')
        throw invalid('Status is active or disabled.')
      if (b.is_org_admin !== undefined && typeof b.is_org_admin !== 'boolean')
        throw invalid('is_org_admin is true or false.')
      if (b.is_org_admin !== undefined)
        await setPartnerOrgAdmin(userId, b.is_org_admin as boolean, who(req))
      if (b.status !== undefined)
        await setPartnerMemberStatus(app, userId, b.status as 'active' | 'disabled', who(req))
      forgetPartnerConfig()
      return { data: { user_id: userId } }
    })
  )

  app.post(
    '/members/:userId/reset-factor',
    guarded(async (req) => {
      await resetPartnerFactor(app, paramsOf(req).userId, who(req))
      return { data: { user_id: paramsOf(req).userId } }
    })
  )

  app.get(
    '/orgs/:orgId/invites',
    guarded(async (req) => {
      await orgRow(paramsOf(req).orgId)
      // Never the code or its hash.
      return { data: await listPartnerInvites(paramsOf(req).orgId) }
    })
  )

  app.post(
    '/orgs/:orgId/invites',
    guarded(async (req, reply) => {
      const b = bodyOf(req)
      if (typeof b.email !== 'string') throw invalid('Email is required.')
      const out = await createPartnerInvite(app, {
        orgId: paramsOf(req).orgId,
        email: b.email,
        by: who(req),
        asStaff: true
      })
      forgetPartnerConfig()
      return reply.code(201).send({
        data: {
          id: out.inviteId,
          needs_staff_approval: out.needsStaffApproval,
          ...(out.existingAccount ? { existing_account: true } : {})
        }
      })
    })
  )

  app.post(
    '/invites/:id/approve',
    guarded(async (req) => {
      await approvePartnerInvite(app, Number(paramsOf(req).id), who(req))
      return { data: { id: Number(paramsOf(req).id) } }
    })
  )

  app.post(
    '/invites/:id/revoke',
    guarded(async (req) => {
      await revokePartnerInvite(Number(paramsOf(req).id), who(req))
      return { data: { id: Number(paramsOf(req).id) } }
    })
  )

  // ─── shares ─────────────────────────────────────────────────────────────────

  app.get(
    '/shares',
    guarded(async (req) => {
      const q = queryOf(req)
      if (q.org) {
        if (!UUID_RE.test(q.org)) throw invalid('Organisation is not valid.')
        const rows = await listPartnerShares({ orgId: q.org })
        return { data: rows.map((r) => ({ ...r, removable: true })) }
      }
      if (!q.collection || q.item === undefined || q.item === '')
        throw invalid('Give either an organisation, or a collection and a record.')
      // A record's shares: the stored ones (manual, code; removable) and every organisation the
      // view's sharing field names (source 'field', read the wall's way; changed on the record,
      // never removable here).
      const [stored, byField] = await Promise.all([
        listPartnerShares({ collection: q.collection, item: q.item }),
        partnerFieldShareOrgs(q.collection, q.item)
      ])
      const labels = await fieldLabels(
        q.collection,
        byField.map((f) => f.field)
      )
      return {
        data: [
          ...stored.map((r) => ({ ...r, removable: true })),
          ...byField.map((f) => ({
            id: null,
            collection: q.collection as string,
            item: String(q.item),
            orgId: f.orgId,
            orgName: f.orgName,
            may: f.may,
            source: 'field' as const,
            sourceRef: f.field,
            // How staff know the field ("From Supplier"); its key when no label is configured.
            fieldLabel: labels.get(f.field) || f.field,
            expiresAt: null,
            expired: false,
            createdBy: null,
            createdAt: null,
            removable: false
          }))
        ]
      }
    })
  )

  app.post(
    '/shares',
    guarded(async (req, reply) => {
      const b = bodyOf(req)
      const org = typeof b.org === 'string' ? b.org : ''
      if (!UUID_RE.test(org)) throw invalid('Organisation is not valid.')
      if (
        typeof b.collection !== 'string' ||
        (typeof b.item !== 'string' && typeof b.item !== 'number')
      )
        throw invalid('A collection and a record are required.')
      const may = (b.may ?? 'read') as string
      if (!MAY.includes(may)) throw invalid('May is read, reply or edit.')
      let expiresAt: Date | null = null
      if (b.expires_at !== undefined && b.expires_at !== null && b.expires_at !== '') {
        expiresAt = new Date(String(b.expires_at))
        if (Number.isNaN(expiresAt.getTime())) throw invalid('Expiry is not a date.')
      }
      const out = await sharePartnerRecord({
        collection: b.collection,
        item: String(b.item),
        orgId: org,
        may: may as PartnerMay,
        source: 'manual',
        expiresAt,
        by: who(req) || null
      })
      forgetPartnerConfig()
      if (out.created)
        await notifyPartnerOrg(app, org, {
          kind: 'share_added',
          collection: b.collection,
          item: out.item
        })
      return reply
        .code(out.created ? 201 : 200)
        .send({ data: { id: out.id, created: out.created, changed: out.changed } })
    })
  )

  app.delete(
    '/shares/:id',
    guarded(async (req, reply) => {
      const n = Number(paramsOf(req).id)
      const row = Number.isInteger(n)
        ? ((await db('nivaro_partner_shares').where({ id: n }).first()) as
            | Record<string, unknown>
            | undefined)
        : undefined
      if (!row) throw notFound('Share')
      await unsharePartnerRecord({
        collection: String(row.collection),
        item: String(row.item),
        orgId: String(row.org_id),
        source: row.source as 'manual' | 'code',
        by: who(req) || null
      })
      forgetPartnerConfig()
      return reply.code(204).send()
    })
  )

  app.post(
    '/file-shares',
    guarded(async (req, reply) => {
      const b = bodyOf(req)
      const org = b.org === undefined || b.org === null || b.org === '' ? null : String(b.org)
      if (org !== null && !UUID_RE.test(org)) throw invalid('Organisation is not valid.')
      if (typeof b.collection !== 'string' || typeof b.file_id !== 'string')
        throw invalid('A collection, a record and a file are required.')
      if (typeof b.item !== 'string' && typeof b.item !== 'number')
        throw invalid('A record is required.')
      const out = await sharePartnerFile({
        collection: b.collection,
        item: String(b.item),
        fileId: b.file_id,
        orgId: org,
        source: 'staff',
        by: who(req) || null
      })
      forgetPartnerConfig()
      return reply.code(201).send({ data: out })
    })
  )

  app.delete(
    '/file-shares/:id',
    guarded(async (req, reply) => {
      const n = Number(paramsOf(req).id)
      const row = Number.isInteger(n)
        ? await db('nivaro_partner_file_shares').where({ id: n }).first('id')
        : undefined
      if (!row) throw notFound('File share')
      await unsharePartnerFile(n, who(req))
      forgetPartnerConfig()
      return reply.code(204).send()
    })
  )

  // ─── activity export ────────────────────────────────────────────────────────

  async function workspaceOrg(workspaceId: string, orgId: unknown) {
    if (typeof orgId !== 'string' || !UUID_RE.test(orgId))
      throw invalid('Organisation is required.')
    const org = await orgRow(orgId)
    if (String(org.workspace_id).toLowerCase() !== workspaceId.toLowerCase())
      throw notFound('Organisation')
    return org
  }

  app.get(
    '/workspaces/:id/activity',
    guarded(async (req, reply) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      const q = queryOf(req)
      const org = await workspaceOrg(id, q.org)
      let since: Date | undefined
      if (q.since) {
        since = new Date(q.since)
        if (Number.isNaN(since.getTime())) throw invalid('Since is not a date.')
      }
      const format = q.format ?? 'json'
      if (format !== 'json' && format !== 'csv') throw invalid('Format is json or csv.')
      const rows = await listPartnerActivity({ orgId: String(org.id), since, limit: 500 })
      if (format === 'json') return { data: rows }
      try {
        await logActivity({
          action: 'partner_activity_export',
          user: req.user?.id,
          collection: 'nivaro_partner_orgs',
          item: String(org.id),
          req
        })
      } catch {
        /* the export stands */
      }
      const head = ['id', 'created_at', 'action', 'user', 'collection', 'item', 'detail']
      const lines = [head.join(',')]
      for (const r of rows)
        lines.push(
          [
            r.id,
            r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt,
            r.action,
            r.userName,
            r.collection,
            r.item,
            r.detail ? JSON.stringify(r.detail) : ''
          ]
            .map(csvCell)
            .join(',')
        )
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="partner-activity-${String(org.id)}.csv"`
        )
        .send(`${lines.join('\r\n')}\r\n`)
    })
  )

  // ─── preview ────────────────────────────────────────────────────────────────

  app.get(
    '/workspaces/:id/preview',
    guarded(async (req) => {
      const { id } = paramsOf(req)
      await workspaceRow(id)
      const q = queryOf(req)
      const org = await workspaceOrg(id, q.org)
      if (!q.collection) throw invalid('A collection is required.')
      const view = await partnerViewFor(id, q.collection)
      if (!view) throw notFound('Collection view')
      const user = await partnerPreviewUser(String(org.id))
      const wall = await partnerWallOf(user)
      if (wall.kind !== 'partner') throw notFound('Organisation')
      const fields = partnerReadableFields(view)
      const project = (row: Record<string, unknown>) => {
        const out: Record<string, unknown> = {}
        for (const f of fields) if (f in row) out[f] = row[f]
        return out
      }
      // The same wall the partner API applies, checked here again on every row: the preview never
      // shows a record the organisation could not see.
      const visible = async (row: Record<string, unknown>) =>
        row.id != null &&
        (await partnerMayOn(wall.caller, view.collection, row.id as string)) !== null
      // A partner role with no read policy on the collection: items refuses. Staff-only route, so
      // name the collection and say why (a coded 422, never a 500).
      const cannotRead = (err: unknown): never => {
        if (err instanceof ForbiddenError)
          throw partnerAdminError(
            422,
            'PARTNER_ROLE_CANNOT_READ',
            `The partner role cannot read ${view.collection}.`
          )
        throw err
      }
      if (q.id !== undefined && q.id !== '') {
        const row = (await readOne(user, view.collection, q.id, undefined, fields).catch(
          cannotRead
        )) as Record<string, unknown> | null
        if (!row || !(await visible(row))) throw notFound('Record')
        return { data: project(row) }
      }
      const res = (await readItems(
        user,
        view.collection,
        { fields, limit: 50 },
        undefined,
        undefined
      ).catch(cannotRead)) as {
        data?: Array<Record<string, unknown>>
        total?: number | null
      }
      const data: Array<Record<string, unknown>> = []
      for (const row of res.data ?? []) if (await visible(row)) data.push(project(row))
      return { data }
    })
  )
}
