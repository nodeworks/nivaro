import {
  describeError,
  type ErrorDescription,
  errorToastOptions,
  STATUS_HINTS
} from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { formatDate } from '@/lib/utils'

/**
 * Query hooks for the partner workspace admin routes (/api/admin/partner/*). Every key lives under
 * ['admin-partner', ...] so nothing here shares a cache entry with a metadata key of another shape.
 */

export type PartnerMay = 'read' | 'reply' | 'edit'
export type SecondFactorRule = 'app_or_email' | 'app_only'

export interface PartnerWorkspace {
  id: string
  name: string
  slug: string
  org_collection: string
  frontend_origin: string | null
  second_factor: SecondFactorRule
  partner_role: string | null
  branding: Record<string, unknown>
}

export interface PartnerHost {
  id: number
  workspace_id: string
  hostname: string
  origin: string | null
  status: 'pending' | 'active' | 'disabled'
  has_proof: boolean
  created_at: string | null
}

export interface PartnerView {
  collection: string
  readable: string[]
  writable: string[]
  filterable: string[]
  may_create: boolean
  share_field: string | null
  share_field_may: PartnerMay
  owner_field: string | null
  parent_field: string | null
  transitions: string[]
  form_layout: string | null
  warnings?: string[]
}

export type PartnerViewInput = Omit<PartnerView, 'collection' | 'warnings'>

export interface PartnerOrg {
  id: string
  workspace_id: string
  linked_item: string
  name: string
  email_domains: string[]
  status: 'active' | 'disabled'
  created_at: string | null
}

export interface PartnerMember {
  userId: string
  email: string
  name: string
  status: string
  isOrgAdmin: boolean
  createdAt: string | null
}

export interface PartnerInvite {
  id: number
  email: string
  expires_at: string
  used_at: string | null
  revoked_at: string | null
  needs_staff_approval: boolean
  approved_by: string | null
  invited_by: string | null
  created_at: string | null
  state: 'used' | 'revoked' | 'expired' | 'waiting' | 'open'
}

export interface PartnerShare {
  /** Null for a field-driven row. */
  id: number | null
  collection: string
  item: string
  orgId: string
  orgName: string
  may: PartnerMay
  /** 'field' = reached through a sharing field: no share row, nothing to remove. */
  source: 'manual' | 'code' | 'field'
  /** False for a field-driven row: unshare has nothing to delete. */
  removable?: boolean
  sourceRef: string | null
  /** Label of the sharing field for a field-driven row (server-sent). */
  fieldLabel?: string | null
  expiresAt: string | null
  expired: boolean
  createdBy: string | null
  createdAt: string | null
}

export interface PartnerActivityRow {
  id: number
  action: string
  collection: string | null
  item: string | null
  userId: string | null
  userName: string
  createdAt: string | null
  detail: Record<string, unknown> | null
}

/** Field metadata as GET /collections/:c answers it (only what these screens read). */
export interface MetaField {
  field: string
  type: string
  label?: string | null
  hidden?: boolean
  special?: string[] | string | null
  computed_type?: string | null
}

export interface MetaRelation {
  many_collection: string
  many_field: string
  one_collection: string | null
  one_field?: string | null
  junction_field?: string | null
  one_collection_field?: string | null
}

export interface CollectionMeta {
  collection: string
  display_template?: string | null
  fields: MetaField[]
  relations: MetaRelation[]
}

export const MAY_OPTIONS: Array<{ value: PartnerMay; label: string }> = [
  { value: 'read', label: 'Read' },
  { value: 'reply', label: 'Read and reply' },
  { value: 'edit', label: 'Read, reply and edit' }
]

const P = '/admin/partner'

export const partnerKeys = {
  all: ['admin-partner'] as const,
  workspaces: () => ['admin-partner', 'workspaces'] as const,
  workspace: (id: string) => ['admin-partner', 'workspace', id] as const,
  hosts: (id: string) => ['admin-partner', 'hosts', id] as const,
  views: (id: string) => ['admin-partner', 'views', id] as const,
  orgs: (id: string) => ['admin-partner', 'orgs', id] as const,
  members: (orgId: string) => ['admin-partner', 'members', orgId] as const,
  invites: (orgId: string) => ['admin-partner', 'invites', orgId] as const,
  shares: (by: string, a: string, b?: string) =>
    ['admin-partner', 'shares', by, a, b ?? ''] as const,
  activity: (id: string, org: string) => ['admin-partner', 'activity', id, org] as const,
  preview: (id: string, org: string, collection: string) =>
    ['admin-partner', 'preview', id, org, collection] as const,
  meta: (collection: string) => ['admin-partner', 'meta', collection] as const,
  collectionNames: () => ['admin-partner', 'collection-names'] as const,
  roles: () => ['admin-partner', 'roles'] as const,
  layouts: (collection: string) => ['admin-partner', 'layouts', collection] as const,
  transitions: (collection: string) => ['admin-partner', 'transitions', collection] as const,
  orgItems: (collection: string, search: string) =>
    ['admin-partner', 'org-items', collection, search] as const,
  cloud: () => ['admin-partner', 'cloud'] as const
}

const data = <T>(p: Promise<{ data: { data: T } }>) => p.then((r) => r.data.data)

// ─── reads ──────────────────────────────────────────────────────────────────

export const usePartnerWorkspaces = (enabled = true) =>
  useQuery({
    queryKey: partnerKeys.workspaces(),
    queryFn: () => data(api.get<{ data: PartnerWorkspace[] }>(`${P}/workspaces`)),
    enabled
  })

export const usePartnerWorkspace = (id: string) =>
  useQuery({
    queryKey: partnerKeys.workspace(id),
    queryFn: () => data(api.get<{ data: PartnerWorkspace }>(`${P}/workspaces/${id}`)),
    retry: false
  })

export const usePartnerHosts = (id: string) =>
  useQuery({
    queryKey: partnerKeys.hosts(id),
    queryFn: () => data(api.get<{ data: PartnerHost[] }>(`${P}/workspaces/${id}/hosts`))
  })

export const usePartnerViews = (id: string) =>
  useQuery({
    queryKey: partnerKeys.views(id),
    queryFn: () => data(api.get<{ data: PartnerView[] }>(`${P}/workspaces/${id}/collections`))
  })

export const usePartnerOrgs = (id: string) =>
  useQuery({
    queryKey: partnerKeys.orgs(id),
    queryFn: () => data(api.get<{ data: PartnerOrg[] }>(`${P}/workspaces/${id}/orgs`))
  })

export const usePartnerMembers = (orgId: string) =>
  useQuery({
    queryKey: partnerKeys.members(orgId),
    queryFn: () => data(api.get<{ data: PartnerMember[] }>(`${P}/orgs/${orgId}/members`))
  })

export const usePartnerInvites = (orgId: string) =>
  useQuery({
    queryKey: partnerKeys.invites(orgId),
    queryFn: () => data(api.get<{ data: PartnerInvite[] }>(`${P}/orgs/${orgId}/invites`))
  })

export const usePartnerSharesByOrg = (orgId: string) =>
  useQuery({
    queryKey: partnerKeys.shares('org', orgId),
    queryFn: () =>
      data(api.get<{ data: PartnerShare[] }>(`${P}/shares`, { params: { org: orgId } })),
    enabled: !!orgId
  })

export const usePartnerSharesByRecord = (collection: string, item: string) =>
  useQuery({
    queryKey: partnerKeys.shares('record', collection, item),
    queryFn: () =>
      data(api.get<{ data: PartnerShare[] }>(`${P}/shares`, { params: { collection, item } })),
    enabled: !!collection && !!item
  })

export const usePartnerActivity = (id: string, org: string) =>
  useQuery({
    queryKey: partnerKeys.activity(id, org),
    queryFn: () =>
      data(
        api.get<{ data: PartnerActivityRow[] }>(`${P}/workspaces/${id}/activity`, {
          params: { org }
        })
      ),
    enabled: !!org
  })

export const usePartnerPreview = (id: string, org: string, collection: string) =>
  useQuery({
    queryKey: partnerKeys.preview(id, org, collection),
    queryFn: () =>
      data(
        api.get<{ data: Array<Record<string, unknown>> }>(`${P}/workspaces/${id}/preview`, {
          params: { org, collection }
        })
      ),
    enabled: !!org && !!collection,
    retry: false
  })

export const useCollectionMeta = (collection: string | null | undefined) =>
  useQuery({
    queryKey: partnerKeys.meta(collection ?? ''),
    queryFn: () =>
      data(
        api.get<{ data: CollectionMeta }>(`/collections/${encodeURIComponent(collection ?? '')}`)
      ),
    enabled: !!collection,
    staleTime: 30_000
  })

/** The instance's own collections (never nivaro_/directus_ system tables). */
export const useUserCollections = () =>
  useQuery({
    queryKey: partnerKeys.collectionNames(),
    queryFn: () =>
      data(api.get<{ data: Array<{ collection: string; name?: string | null }> }>('/collections')),
    select: (rows) =>
      rows
        .filter((c) => !/^(nivaro|directus)_/i.test(c.collection))
        .sort((a, b) => a.collection.localeCompare(b.collection)),
    staleTime: 30_000
  })

export interface RoleRow {
  id: string
  name: string
  app_access?: boolean | number | null
  admin_access?: boolean | number | null
}

export const useRoles = () =>
  useQuery({
    queryKey: partnerKeys.roles(),
    queryFn: () => data(api.get<{ data: RoleRow[] }>('/roles')),
    staleTime: 30_000
  })

export const useLayouts = (collection: string) =>
  useQuery({
    queryKey: partnerKeys.layouts(collection),
    queryFn: () =>
      data(
        api.get<{ data: Array<{ id: number | string; name: string; slug?: string | null }> }>(
          '/collection-layouts',
          { params: { collection } }
        )
      ),
    enabled: !!collection,
    staleTime: 30_000
  })

/** Every transition on a pipeline bound to the collection, labelled "Pipeline · Move". */
export const useCollectionTransitions = (collection: string) =>
  useQuery({
    queryKey: partnerKeys.transitions(collection),
    queryFn: async () => {
      const bindings = await data(
        api.get<{ data: Array<{ template: string; collection: string }> }>('/pipelines/bindings')
      )
      const templates = [
        ...new Set(
          bindings
            .filter((b) => String(b.collection).toLowerCase() === collection.toLowerCase())
            .map((b) => String(b.template))
        )
      ]
      const out: Array<{ value: string; label: string }> = []
      for (const t of templates) {
        const tpl = await data(
          api.get<{
            data: {
              name: string
              transitions: Array<{ id: string | number; label?: string | null; name?: string }>
            }
          }>(`/pipelines/${t}`)
        )
        for (const tr of tpl.transitions ?? [])
          out.push({
            value: String(tr.id),
            label: `${tpl.name} · ${tr.label || tr.name || String(tr.id)}`
          })
      }
      return out
    },
    enabled: !!collection,
    staleTime: 30_000
  })

/** Rows of the organisation collection for the "linked record" picker. */
export const useOrgItems = (collection: string, search: string) =>
  useQuery({
    queryKey: partnerKeys.orgItems(collection, search),
    queryFn: () =>
      data(
        api.get<{ data: Array<Record<string, unknown>> }>(
          `/items/${encodeURIComponent(collection)}`,
          { params: { limit: 25, ...(search ? { search } : {}) } }
        )
      ),
    enabled: !!collection,
    staleTime: 10_000
  })

/**
 * Whether this instance runs under Nivaro Cloud (GET /version `cloud`). There the control plane
 * activates partner hosts and derives their proofs, so those controls are hidden.
 */
export const useInstanceCloud = () =>
  useQuery({
    queryKey: partnerKeys.cloud(),
    queryFn: () => api.get<{ cloud?: boolean }>('/version').then((r) => r.data.cloud === true),
    staleTime: Number.POSITIVE_INFINITY
  })

// ─── writes ─────────────────────────────────────────────────────────────────

/** A mutation that refreshes every admin-partner read when it lands. */
export function usePartnerMutation<V, R = unknown>(fn: (vars: V) => Promise<R>) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: fn,
    onSuccess: () => qc.invalidateQueries({ queryKey: partnerKeys.all })
  })
}

export const partnerApi = {
  createWorkspace: (body: Partial<PartnerWorkspace>) =>
    data(api.post<{ data: PartnerWorkspace }>(`${P}/workspaces`, body)),
  updateWorkspace: (id: string, body: Partial<PartnerWorkspace>) =>
    data(api.patch<{ data: PartnerWorkspace }>(`${P}/workspaces/${id}`, body)),
  deleteWorkspace: (id: string) => api.delete(`${P}/workspaces/${id}`),
  addHost: (id: string, body: { hostname: string; origin?: string | null }) =>
    data(api.post<{ data: PartnerHost }>(`${P}/workspaces/${id}/hosts`, body)),
  updateHost: (
    hostId: number,
    body: Partial<Pick<PartnerHost, 'status' | 'origin' | 'hostname'>>
  ) => data(api.patch<{ data: PartnerHost }>(`${P}/hosts/${hostId}`, body)),
  deleteHost: (hostId: number) => api.delete(`${P}/hosts/${hostId}`),
  rotateProof: (hostId: number) =>
    api.post<{ proof: string }>(`${P}/hosts/${hostId}/rotate-proof`).then((r) => r.data.proof),
  saveView: (id: string, collection: string, body: PartnerViewInput) =>
    api
      .put<{ data: PartnerView; warnings: string[] }>(
        `${P}/workspaces/${id}/collections/${encodeURIComponent(collection)}`,
        body
      )
      .then((r) => r.data),
  deleteView: (id: string, collection: string) =>
    api.delete(`${P}/workspaces/${id}/collections/${encodeURIComponent(collection)}`),
  createOrg: (id: string, body: { linked_item: string; name: string; email_domains: string[] }) =>
    data(api.post<{ data: PartnerOrg }>(`${P}/workspaces/${id}/orgs`, body)),
  updateOrg: (
    orgId: string,
    body: Partial<Pick<PartnerOrg, 'name' | 'email_domains' | 'status'>>
  ) => data(api.patch<{ data: PartnerOrg }>(`${P}/orgs/${orgId}`, body)),
  updateMember: (
    userId: string,
    body: { status?: 'active' | 'disabled'; is_org_admin?: boolean }
  ) => api.patch(`${P}/members/${userId}`, body),
  resetFactor: (userId: string) => api.post(`${P}/members/${userId}/reset-factor`),
  invite: (orgId: string, email: string) =>
    data(
      api.post<{
        data: { id: number; needs_staff_approval: boolean; existing_account?: boolean }
      }>(`${P}/orgs/${orgId}/invites`, { email })
    ),
  approveInvite: (inviteId: number) => api.post(`${P}/invites/${inviteId}/approve`),
  revokeInvite: (inviteId: number) => api.post(`${P}/invites/${inviteId}/revoke`),
  share: (body: {
    org: string
    collection: string
    item: string
    may: PartnerMay
    expires_at?: string | null
  }) =>
    data(
      api.post<{ data: { id: number; created: boolean; changed: boolean } }>(`${P}/shares`, body)
    ),
  unshare: (shareId: number) => api.delete(`${P}/shares/${shareId}`),
  activityCsv: (id: string, org: string) =>
    api
      .get<Blob>(`${P}/workspaces/${id}/activity`, {
        params: { org, format: 'csv' },
        responseType: 'blob'
      })
      .then((r) => r.data)
}

// ─── field metadata helpers ────────────────────────────────────────────────

const TO_MANY = ['alias', 'o2m', 'm2m', 'm2a', 'files', 'translations']

const specialsOf = (f: MetaField): string[] =>
  Array.isArray(f.special)
    ? f.special.map((s) => String(s).toLowerCase())
    : typeof f.special === 'string'
      ? f.special
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : []

/** Fields a view may name: single-value columns (never a list of related rows). */
export function viewableFields(meta: CollectionMeta | undefined): MetaField[] {
  if (!meta) return []
  const toMany = new Set(
    meta.relations
      .filter(
        (r) => r.one_collection?.toLowerCase() === meta.collection.toLowerCase() && r.one_field
      )
      .map((r) => String(r.one_field).toLowerCase())
  )
  return meta.fields.filter(
    (f) =>
      String(f.type).toLowerCase() !== 'alias' &&
      !specialsOf(f).some((s) => TO_MANY.includes(s)) &&
      !toMany.has(f.field.toLowerCase())
  )
}

/**
 * Why a readable field can say more than its own row: a read formula or rollup works over other
 * rows (it can count records behind the wall), a lookup copies a related record's value.
 */
export function computedRisk(f: MetaField | undefined): string | null {
  switch (f?.computed_type) {
    case 'rollup':
      return 'Rollup: it totals related rows, including rows this organisation cannot see.'
    case 'read':
      return 'Read formula: it is worked out when read and can count rows behind the wall.'
    case 'lookup':
      return 'Lookup: it shows a value from a related record the organisation may not see.'
    default:
      return null
  }
}

/** Single-record links (M2O) from the collection, to `target` when given. */
export function m2oFields(meta: CollectionMeta | undefined, target?: string): string[] {
  if (!meta) return []
  return meta.relations
    .filter(
      (r) =>
        r.many_collection.toLowerCase() === meta.collection.toLowerCase() &&
        !!r.one_collection &&
        !r.one_collection_field &&
        (!target || r.one_collection.toLowerCase() === target.toLowerCase())
    )
    .map((r) => r.many_field)
}

/** The collection an M2O field points at. */
export function m2oTarget(meta: CollectionMeta | undefined, field: string): string | null {
  const r = meta?.relations.find(
    (x) =>
      x.many_collection.toLowerCase() === meta.collection.toLowerCase() &&
      x.many_field.toLowerCase() === field.toLowerCase()
  )
  return r?.one_collection ?? null
}

/**
 * Many-to-many fields on the collection whose far side is `target`. The junction's own relations
 * come with the collection's (GET /collections/:c answers every relation touching it); when the
 * far link is missing from that list the field is still offered and the server decides.
 */
export function m2mFieldsTo(meta: CollectionMeta | undefined, target: string): string[] {
  if (!meta) return []
  const out: string[] = []
  for (const r of meta.relations) {
    if (r.one_collection?.toLowerCase() !== meta.collection.toLowerCase() || !r.one_field) continue
    if (!r.junction_field) continue
    const far = meta.relations.find(
      (x) =>
        x.many_collection.toLowerCase() === r.many_collection.toLowerCase() &&
        x.many_field.toLowerCase() === String(r.junction_field).toLowerCase() &&
        !!x.one_collection
    )
    if (!far || far.one_collection?.toLowerCase() === target.toLowerCase())
      out.push(String(r.one_field))
  }
  return out
}

/** A row's label from the collection's display template, else a name-like field, else its id. */
export function rowLabel(row: Record<string, unknown>, template?: string | null): string {
  if (template) {
    const text = template
      .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k: string) => {
        const v = row[k.split('.')[0]]
        return v == null || typeof v === 'object' ? '' : String(v)
      })
      .trim()
    if (text) return text
  }
  for (const k of ['name', 'title', 'label', 'company', 'display_name', 'code'])
    if (typeof row[k] === 'string' && (row[k] as string).trim()) return String(row[k])
  return String(row.id ?? '')
}

/** A date for a table cell, or a dash. */
export function when(v: string | null | undefined): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

// ─── errors ─────────────────────────────────────────────────────────────────

/** What to do next for the partner admin refusals whose generic reading would mislead. */
const PARTNER_HINTS: Record<string, string> = {
  PARTNER_MAIL_NOT_CONFIGURED: 'Set up outgoing mail in Settings, then send the invite again.',
  // Older servers sent the unprefixed code.
  MAIL_NOT_CONFIGURED: 'Set up outgoing mail in Settings, then send the invite again.',
  PARTNER_BUSY: 'Another change to this workspace is in progress. Wait a moment, then try again.',
  PARTNER_ROLE_CANNOT_READ:
    'Give the partner role read access to this collection under Roles, then preview again.',
  PARTNER_NO_ACTIVE_HOST: 'Make one of this workspace’s hosts active on the Hosts tab first.',
  PARTNER_HOST_CLOUD_ACTIVATION: 'Under Nivaro Cloud the control plane activates partner hosts.',
  PARTNER_HOST_CLOUD_PROOF:
    'Under Nivaro Cloud the edge derives the proof; nothing to rotate here.',
  PARTNER_HOST_EXISTS: 'Pick a different hostname, or remove the other host first.',
  PARTNER_WORKSPACE_HAS_ORGS: 'Remove its organisations on the Organisations tab first.',
  PARTNER_ORG_COLLECTION_IN_USE:
    'Remove the organisations and collection views first, or keep the collection.',
  PARTNER_VIEW_IS_PARENT: 'Remove the child view first.'
}

/**
 * describeError for the partner admin routes. The server's sentence stays the title; a code
 * this screen knows gets its own next step instead of a generic one ("Something changed while
 * you were working" for a 409, "busy or restarting" for a 503 that is really missing mail).
 */
export function describePartnerError(err: unknown, fallback: string): ErrorDescription {
  const d = describeError(err, fallback)
  const res = (err as { response?: { status?: number; data?: { hint?: unknown } } })?.response
  const body = res?.data
  const hint = d.code ? PARTNER_HINTS[d.code] : undefined
  // The server's own hint wins unless it is only the generic one for the status.
  const serverHint = typeof body?.hint === 'string' && body.hint !== STATUS_HINTS[res?.status ?? 0]
  if (hint && !serverHint) {
    d.hint = hint
    delete d.action
  } else if (d.code?.startsWith('PARTNER_') && d.kind === 'conflict') {
    // A coded refusal, not someone else's edit: a reload changes nothing.
    delete d.action
    if (!serverHint) delete d.hint
  }
  return d
}

/** One error toast for a partner admin call. */
export function toastPartnerError(err: unknown, fallback: string): void {
  const d = describePartnerError(err, fallback)
  toast.error(d.title, errorToastOptions(d))
}

const blobText = (b: Blob): Promise<string> =>
  typeof b.text === 'function'
    ? b.text()
    : new Promise((resolve, reject) => {
        const r = new FileReader()
        r.onload = () => resolve(String(r.result ?? ''))
        r.onerror = () => reject(r.error)
        r.readAsText(b)
      })

/** A blob request's error body is a Blob: read it back to JSON so describeError sees the code. */
export async function withJsonErrorBody(err: unknown): Promise<unknown> {
  const res = (err as { response?: { data?: unknown } })?.response
  if (res && typeof Blob !== 'undefined' && res.data instanceof Blob) {
    try {
      res.data = JSON.parse(await blobText(res.data))
    } catch {
      /* not JSON: leave it */
    }
  }
  return err
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/** A preview cell: dates read as dates (date-only values keep their calendar day), else text. */
export function previewCell(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string' && ISO_DATE.test(v)) {
    if (v.length === 10 || /T00:00:00(?:\.000)?Z$/.test(v)) return formatDate(v)
    const d = new Date(v)
    if (!Number.isNaN(d.getTime()))
      return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  }
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}
