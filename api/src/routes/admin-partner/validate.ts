import type { FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudBaseDomain } from '../../db/tenant-context.js'
import { trustedRequestHost } from '../../lib/trust-proxy.js'
import {
  getCollection,
  getFields,
  getPhysicalColumns,
  getRelations
} from '../../services/collections.js'
import { isNivaroCloud } from '../../services/deployment-mode.js'
import { partnerAdminError } from '../../services/partner/membership.js'
import type { PartnerMay } from '../../services/partner/types.js'
import { partnerOrigin } from '../../services/partner-hosts.js'
import { getAllowedFields } from '../../services/permissions.js'
import type { CMSRelation, User } from '../../types.js'

/**
 * Validation for the partner admin routes. Everything fails closed: a value that cannot be proved
 * good is refused with 422 (never stored "to be checked later"), so a bad configuration cannot
 * open access.
 */

export const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const COLLECTION_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const LABEL = '(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)'
const HOST_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`)
const MAY: readonly PartnerMay[] = ['read', 'reply', 'edit']

const eq = (a: unknown, b: unknown) =>
  String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase()

/** A refusal the route answers as 422. */
export const invalid = (message: string) => partnerAdminError(422, 'PARTNER_INVALID', message)

/** Sends a coded error (statusCode + code from the services) and rethrows anything else. */
export function sendCoded(reply: FastifyReply, err: unknown): FastifyReply {
  const e = err as { statusCode?: unknown; code?: unknown; message?: unknown }
  if (typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500)
    return reply.code(e.statusCode).send({ error: String(e.message ?? 'Refused'), code: e.code })
  if (e?.statusCode === 503 && typeof e.code === 'string' && e.code.startsWith('PARTNER_'))
    return reply.code(503).send({ error: String(e.message ?? 'Busy'), code: e.code })
  throw err
}

/** Lower-case, no port, no trailing dot; null when it is not a plain DNS name. */
export function normaliseHostname(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let h = raw.trim().toLowerCase()
  if (/[\s/\\@?#]/.test(h)) return null
  h = h.replace(/:\d{1,5}$/, '').replace(/\.+$/, '')
  if (!HOST_RE.test(h)) return null
  // An address literal is never a partner host.
  if (/^[0-9.]+$/.test(h)) return null
  return h
}

function hostOfUrl(raw: unknown): string | null {
  try {
    return new URL(String(raw)).hostname.toLowerCase().replace(/\.+$/, '')
  } catch {
    return null
  }
}

/** Every comma-separated entry of a header (an array header: every entry of every value),
 *  normalised; entries that are not plain DNS names are dropped. */
function headerHosts(v: unknown): string[] {
  const values = Array.isArray(v) ? v : [v]
  const out: string[] = []
  for (const value of values)
    for (const entry of String(value ?? '').split(',')) {
      const h = entry.trim() ? normaliseHostname(entry) : null
      if (h) out.push(h)
    }
  return out
}

/** This instance's own host names — a REFUSAL list (a partner host or front-end origin may not
 *  be one of them), so more names only refuse more admin input: PUBLIC_URL, ADMIN_URL, the host
 *  this request came on by the one TRUST_PROXY rule (lib/trust-proxy.ts trustedRequestHost), and
 *  besides it every raw X-Forwarded-Host entry and the Host header, whoever wrote them — a name
 *  the instance answers on through any proxy hop is never taken as a partner's. Nothing here
 *  decides what a request may do. */
export function instanceHosts(req: FastifyRequest): Set<string> {
  const out = new Set<string>()
  for (const h of [hostOfUrl(config.PUBLIC_URL), hostOfUrl(config.ADMIN_URL)]) if (h) out.add(h)
  for (const h of [
    ...headerHosts(trustedRequestHost(req.headers, req.socket?.remoteAddress)),
    ...headerHosts(req.headers['x-forwarded-host']),
    ...headerHosts(req.headers.host)
  ])
    out.add(h)
  return out
}

/** The hostname of a partner host: normalised, never the instance's own host and, in cloud, never
 *  a name under the cloud base domain. */
export function checkedHostname(req: FastifyRequest, raw: unknown): string {
  const host = normaliseHostname(raw)
  if (!host) throw invalid('Hostname is not a valid DNS name.')
  if (instanceHosts(req).has(host))
    throw invalid("That is this instance's own host; a partner host must be a different name.")
  if (isNivaroCloud()) {
    const base = cloudBaseDomain()
    if (host === base || host.endsWith(`.${base}`))
      throw invalid(`Under Nivaro Cloud a partner host cannot be a ${base} name.`)
  }
  return host
}

/** A host's public origin: null/empty = none; else https://<its host> only. */
export function checkedHostOrigin(host: string, raw: unknown): string | null {
  const o = partnerOrigin(host, raw)
  if (o === null) throw invalid('Origin must be https://<the hostname> with no path.')
  return o ?? null
}

/** The front-end origin of a workspace: https only, a bare origin, never this API's own. */
export function checkedFrontendOrigin(req: FastifyRequest, raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || /\s/.test(raw)) throw invalid('Front-end origin is not valid.')
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw invalid('Front-end origin is not a URL.')
  }
  if (u.protocol !== 'https:') throw invalid('Front-end origin must be https.')
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== ''))
    throw invalid('Front-end origin is an origin only: no path, query or credentials.')
  const host = u.hostname.toLowerCase().replace(/\.+$/, '')
  if (instanceHosts(req).has(host))
    throw invalid("Front-end origin cannot be this API's own origin.")
  if (isNivaroCloud()) {
    const base = cloudBaseDomain()
    if (host === base || host.endsWith(`.${base}`))
      throw invalid(`Under Nivaro Cloud a front-end origin cannot be a ${base} name.`)
  }
  return u.port ? `https://${host}:${u.port}` : `https://${host}`
}

/** A user collection that really exists (never a nivaro_ system table). */
export async function requireUserCollection(name: unknown, what: string): Promise<string> {
  if (typeof name !== 'string' || !COLLECTION_RE.test(name) || /^(nivaro|directus)_/i.test(name))
    throw invalid(`${what} must be one of your own collections.`)
  const col = await getCollection(name)
  if (!col || !(await db.schema.hasTable(name)))
    throw invalid(`${what} is not a collection that exists.`)
  return col.collection ?? name
}

/** The partner role: exists, no app access, no admin access. */
export async function checkedPartnerRole(raw: unknown): Promise<string | null> {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') throw invalid('Partner role is not valid.')
  const role = (await db('nivaro_roles')
    .where({ id: raw })
    .first('id', 'app_access', 'admin_access')) as
    | { id: unknown; app_access: unknown; admin_access: unknown }
    | undefined
  const on = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'
  if (!role) throw invalid('That role does not exist.')
  if (on(role.admin_access)) throw invalid('A partner role cannot have admin access.')
  if (on(role.app_access)) throw invalid('A partner role must have app access turned off.')
  return String(role.id).toLowerCase()
}

export type ViewInput = {
  readable: string[]
  writable: string[]
  filterable: string[]
  mayCreate: boolean
  shareField: string | null
  shareFieldMay: PartnerMay
  ownerField: string | null
  parentField: string | null
  transitions: string[]
  formLayout: string | null
}

type Known = {
  /** lower-case name → the spelling the metadata uses */
  live: Map<string, string>
  /** fields that carry many related rows (alias, O2M, M2M, M2A, files, translations) */
  toMany: Set<string>
  /** lower-case names of the collection's real database columns (an allow-list) */
  physical: Set<string>
}

function fieldNames(raw: unknown, what: string, known: Known): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw invalid(`${what} must be a list of field names.`)
  const out: string[] = []
  for (const f of raw) {
    if (typeof f !== 'string' || f.includes('*'))
      throw invalid(`${what} cannot contain a wildcard.`)
    if (!FIELD_RE.test(f)) throw invalid(`${what} has a name that is not a plain field name.`)
    const live = known.live.get(f.toLowerCase())
    if (!live) throw invalid(`${what} names a field that does not exist.`)
    if (!known.physical.has(live.toLowerCase()))
      throw invalid(`${what} can only name real columns of the collection.`)
    if (known.toMany.has(live.toLowerCase()))
      throw invalid(`${what} cannot include a field that holds several related records.`)
    if (!out.includes(live)) out.push(live)
  }
  return out
}

function optionalField(raw: unknown, what: string, known: Known): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !FIELD_RE.test(raw))
    throw invalid(`${what} is not a plain field name.`)
  const live = known.live.get(raw.toLowerCase())
  if (!live) throw invalid(`${what} is not a field of the collection.`)
  return live
}

const m2o = (rels: CMSRelation[], collection: string, field: string) =>
  rels.find(
    (r) =>
      eq(r.many_collection, collection) &&
      eq(r.many_field, field) &&
      !!r.one_collection &&
      !r.one_collection_field
  )

/**
 * Validates a collection's field view against live metadata and answers the normalised view.
 * `hasShareView(collection)` says whether a collection has a share-capable partner view in this
 * workspace (for parent_field); `hasView(collection)` whether it has any partner view there (for
 * filterable links: services/partner/field-view.ts partnerProbeFields is the runtime twin).
 */
export async function validateView(
  collection: string,
  orgCollection: string,
  body: Record<string, unknown>,
  hasShareView: (collection: string) => Promise<boolean>,
  hasView: (collection: string) => Promise<boolean>
): Promise<ViewInput> {
  const [fields, rels, physical] = await Promise.all([
    getFields(collection),
    getRelations(),
    getPhysicalColumns(collection)
  ])
  // The columns cannot be read: nothing can be proved a real column, so nothing is accepted.
  if (!physical) throw invalid('The collection columns could not be read.')
  const live = new Map(fields.map((f) => [f.field.toLowerCase(), f.field] as const))
  if (!live.has('id')) live.set('id', 'id')
  const toMany = new Set<string>()
  for (const f of fields) {
    const special = Array.isArray(f.special) ? f.special.map((x) => String(x).toLowerCase()) : []
    if (
      String(f.type).toLowerCase() === 'alias' ||
      special.some((x) => ['alias', 'o2m', 'm2m', 'm2a', 'files', 'translations'].includes(x))
    )
      toMany.add(f.field.toLowerCase())
  }
  for (const r of rels)
    if (eq(r.one_collection, collection) && r.one_field)
      toMany.add(String(r.one_field).toLowerCase())
  const known: Known = { live, toMany, physical }
  const readable = fieldNames(body.readable, 'Readable fields', known)
  const writable = fieldNames(body.writable, 'Writable fields', known)
  const filterable = fieldNames(body.filterable, 'Filterable fields', known)
  for (const [list, what] of [
    [writable, 'Writable'],
    [filterable, 'Filterable']
  ] as const)
    if (list.some((f) => !readable.includes(f)))
      throw invalid(`${what} fields must all be readable.`)

  const shareField = optionalField(body.share_field, 'Share field', known)
  const ownerField = optionalField(body.owner_field, 'Owner field', known)
  const parentField = optionalField(body.parent_field, 'Parent field', known)
  const locked = [shareField, ownerField, parentField]
    .filter((f): f is string => !!f)
    .map((f) => f.toLowerCase())
  if (writable.some((f) => locked.includes(f.toLowerCase())))
    throw invalid('The share, owner and parent fields can never be writable.')
  if (shareField && (ownerField || parentField))
    throw invalid('A collection is shared by a share field or owned as a child, not both.')
  if (!!ownerField !== !!parentField)
    throw invalid('A child collection needs both an owner field and a parent field.')

  if (shareField) {
    const direct = m2o(rels, collection, shareField)
    let ok = !!direct && eq(direct.one_collection, orgCollection)
    if (!ok) {
      const link = rels.find(
        (r) =>
          eq(r.one_collection, collection) &&
          eq(r.one_field, shareField) &&
          r.junction_field != null
      )
      const far = link ? m2o(rels, link.many_collection, link.junction_field as string) : undefined
      ok = !!far && eq(far.one_collection, orgCollection)
    }
    if (!ok) throw invalid('The share field must point at the organisation collection.')
  }
  if (ownerField) {
    const rel = m2o(rels, collection, ownerField)
    if (!rel || !eq(rel.one_collection, orgCollection))
      throw invalid('The owner field must point at the organisation collection.')
  }
  if (parentField) {
    const rel = m2o(rels, collection, parentField)
    if (!rel?.one_collection || !(await hasShareView(rel.one_collection)))
      throw invalid('The parent field must point at a collection that is shared with partners.')
  }

  // A filter or sort on a link probes the row it points at: never on the share field, nor on a
  // many-to-one whose target has no partner view in this workspace (this collection counts as
  // having one), nor on a many-to-any (its target cannot be told).
  for (const f of filterable) {
    const name = f.toLowerCase()
    if (shareField && name === shareField.toLowerCase())
      throw invalid('The share field cannot be filterable.')
    const rel = rels.find((r) => eq(r.many_collection, collection) && eq(r.many_field, f))
    if (!rel) continue
    if (!rel.one_collection || rel.one_collection_field)
      throw invalid('A link to several kinds of record cannot be filterable.')
    if (eq(rel.one_collection, collection)) continue
    if (!(await hasView(rel.one_collection)))
      throw invalid(
        'A link field can be filterable only when the collection it points at has a partner view in this workspace.'
      )
  }

  const shareFieldMay = (body.share_field_may ?? 'read') as PartnerMay
  if (!MAY.includes(shareFieldMay)) throw invalid('Share level is read, reply or edit.')

  const transitions = await checkedTransitions(collection, body.transitions)
  let formLayout: string | null = null
  if (body.form_layout !== undefined && body.form_layout !== null && body.form_layout !== '') {
    if (typeof body.form_layout !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.form_layout))
      throw invalid('Form layout is not valid.')
    formLayout = body.form_layout
  }
  return {
    readable,
    writable,
    filterable,
    mayCreate: body.may_create === true || body.may_create === 1 || body.may_create === 'true',
    shareField,
    shareFieldMay,
    ownerField,
    parentField,
    transitions,
    formLayout
  }
}

/** Transition ids that exist on a pipeline bound to the collection. */
async function checkedTransitions(collection: string, raw: unknown): Promise<string[]> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw invalid('Transitions must be a list of transition ids.')
  const ids: string[] = []
  for (const t of raw) {
    if ((typeof t !== 'string' && typeof t !== 'number') || String(t).trim() === '')
      throw invalid('A transition id is not valid.')
    const id = String(t).trim()
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length === 0) return []
  const templates = (
    (await db('nivaro_workflow_bindings').where({ collection }).select('template')) as Array<{
      template: unknown
    }>
  ).map((r) => String(r.template))
  const found = templates.length
    ? ((await db('nivaro_workflow_transitions')
        .whereIn('id', ids)
        .whereIn('template', templates)
        .select('id')) as Array<{ id: unknown }>)
    : []
  const have = new Set(found.map((r) => String(r.id).toLowerCase()))
  if (!ids.every((i) => have.has(i.toLowerCase())))
    throw invalid("A transition does not exist on this collection's pipeline.")
  return ids
}

/** Warnings: fields the partner role's own policy denies (the view would show them as empty). */
export async function viewWarnings(
  role: string | null,
  collection: string,
  v: Pick<ViewInput, 'readable' | 'writable' | 'mayCreate'>
): Promise<string[]> {
  if (!role) return ['This workspace has no partner role: partners read nothing until one is set.']
  const user = { id: '00000000-0000-4000-8000-0000000000ae', role } as unknown as User
  const out: string[] = []
  const check = async (action: 'read' | 'update' | 'create', list: string[], verb: string) => {
    const allowed = await getAllowedFields(user, action, collection)
    if (allowed === null) return
    const ok = new Set(allowed.map((f) => f.toLowerCase()))
    if (!ok.has('*'))
      for (const f of list)
        if (!ok.has(f.toLowerCase())) out.push(`The partner role's policy cannot ${verb} "${f}".`)
  }
  await check('read', v.readable, 'read')
  await check('update', v.writable, 'update')
  if (v.mayCreate) await check('create', v.writable, 'create')
  return out
}
