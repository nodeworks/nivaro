import type { NivaroClient } from '@nivaro/sdk'
import { useQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { get } from '../../lib/commands'
import { fetchCollectionMeta } from '../../lib/query-keys'
import { titleCase } from '../../lib/utils'
import type { CMSRelation } from '../item-edit/types'

/**
 * Staff side of partner workspaces on a record page: which partner workspaces show this
 * collection, and which organisations see this record and why — a share made by hand, a share a
 * flow or extension made (source 'code'), or the record's sharing field. Read through the admin
 * partner API (/api/admin/partner/*, administrators only in v1).
 *
 * Query keys are our own (`['admin-partner', 'record-share', …]`): the admin workspace pages keep
 * other shapes under other `['admin-partner', …]` keys.
 */

export type PartnerMay = 'read' | 'reply' | 'edit'

export interface PartnerWorkspaceLite {
  id: string
  name: string
  org_collection: string
}

export interface PartnerViewLite {
  collection: string
  share_field: string | null
  share_field_may: PartnerMay
}

/** A workspace that shows this collection, with its view of it. */
export interface PartnerViewOfCollection {
  workspace: PartnerWorkspaceLite
  view: PartnerViewLite
}

export interface PartnerOrgLite {
  id: string
  workspace_id: string
  linked_item: string
  name: string
  status: string
}

/** A row of GET /admin/partner/shares (manual and code shares only). */
export interface PartnerShareRow {
  id: number
  collection: string
  item: string
  orgId: string
  orgName: string
  may: PartnerMay
  source: 'manual' | 'code'
  sourceRef: string | null
  expiresAt: string | null
  expired: boolean
  createdBy: string | null
  createdAt: string | null
}

/** An organisation the record's sharing field names. */
export interface PartnerFieldShare {
  orgId: string
  orgName: string
  may: PartnerMay
  /** The sharing field on this record that names the organisation. */
  field: string
  /** That field's label on the form. */
  fieldLabel: string
  workspaceName: string
}

/** One reason an organisation sees this record, as the Share panel lists it. */
export type PartnerShareEntry =
  | {
      kind: 'row'
      key: string
      row: PartnerShareRow
      orgId: string
      orgName: string
      may: PartnerMay
    }
  | ({ kind: 'field'; key: string } & PartnerFieldShare)

export const partnerShareKeys = {
  all: ['admin-partner', 'record-share'] as const,
  /** Every partner workspace with its field views: ONE read shared by every record page. */
  allViews: () => ['admin-partner', 'record-share', 'all-views'] as const,
  record: (collection: string, item: string) =>
    ['admin-partner', 'record-share', 'record', collection, item] as const
}

type Req = Pick<NivaroClient, 'request'>

const s = (v: unknown) => (v == null ? '' : String(v))
const MAYS: readonly string[] = ['read', 'reply', 'edit']

/**
 * Every partner workspace's field views, in one go: the workspace list, then each workspace's
 * views read side by side (one request per workspace, once per cache window — never per record
 * or per collection).
 */
export async function fetchAllPartnerViews(client: Req): Promise<PartnerViewOfCollection[]> {
  const ws = await client.request<{ data: Array<Record<string, unknown>> }>(
    get('/admin/partner/workspaces')
  )
  const workspaces = (ws.data ?? []).filter((w) => s(w.id))
  const lists = await Promise.all(
    workspaces.map((w) =>
      client.request<{ data: Array<Record<string, unknown>> }>(
        get(`/admin/partner/workspaces/${encodeURIComponent(s(w.id))}/collections`)
      )
    )
  )
  const out: PartnerViewOfCollection[] = []
  workspaces.forEach((w, i) => {
    for (const v of lists[i]?.data ?? []) {
      const collection = s(v.collection)
      if (!collection) continue
      out.push({
        workspace: {
          id: s(w.id),
          name: s(w.name) || 'Partner workspace',
          org_collection: s(w.org_collection)
        },
        view: {
          collection,
          share_field: v.share_field ? s(v.share_field) : null,
          share_field_may: (MAYS.includes(s(v.share_field_may))
            ? s(v.share_field_may)
            : 'read') as PartnerMay
        }
      })
    }
  })
  return out
}

/** The workspaces (with their view) that show `collection`. */
export function viewsOfCollection(
  all: PartnerViewOfCollection[],
  collection: string
): PartnerViewOfCollection[] {
  return all.filter((v) => v.view.collection === collection)
}

/** The organisations of the given workspaces (every status; the panel offers active ones). */
export async function fetchPartnerOrgs(
  client: Req,
  workspaceIds: string[]
): Promise<PartnerOrgLite[]> {
  const out: PartnerOrgLite[] = []
  const lists = await Promise.all(
    workspaceIds.map((id) =>
      client.request<{ data: Array<Record<string, unknown>> }>(
        get(`/admin/partner/workspaces/${encodeURIComponent(id)}/orgs`)
      )
    )
  )
  workspaceIds.forEach((id, i) => {
    for (const o of lists[i]?.data ?? [])
      out.push({
        id: s(o.id),
        workspace_id: s(o.workspace_id) || id,
        linked_item: s(o.linked_item),
        name: s(o.name) || 'Organisation',
        status: s(o.status)
      })
  })
  return out
}

/** Manual and code shares of one record. */
export async function fetchPartnerShares(
  client: Req,
  collection: string,
  item: string
): Promise<PartnerShareRow[]> {
  const r = await client.request<{ data: PartnerShareRow[] }>(
    get('/admin/partner/shares', { collection, item })
  )
  return Array.isArray(r.data) ? r.data : []
}

const idOf = (v: unknown): string | null => {
  if (v == null || v === '') return null
  if (typeof v === 'object') {
    const id = (v as { id?: unknown }).id
    return id == null || id === '' ? null : String(id)
  }
  return String(v)
}

/**
 * The organisation rows (their ids in the organisation collection) this record's sharing field
 * names: an M2O holds one, an M2M holds them on its junction. A relation this cannot match
 * answers null ("can't tell"), never "names none".
 */
export async function fetchSharingFieldItems(
  client: Req,
  collection: string,
  item: string,
  shareField: string,
  orgCollection: string,
  relations: CMSRelation[]
): Promise<string[] | null> {
  const m2o = relations.find(
    (r) =>
      r.many_collection === collection &&
      r.many_field === shareField &&
      r.one_collection === orgCollection
  )
  if (m2o) {
    const rec = await client.request<{ data: Record<string, unknown> | null }>(
      get(`/items/${encodeURIComponent(collection)}/${encodeURIComponent(item)}`, {
        fields: shareField
      })
    )
    const id = idOf(rec.data?.[shareField])
    return id ? [id] : []
  }
  const o2m = relations.find(
    (r) =>
      r.one_collection === collection &&
      r.one_field === shareField &&
      !!r.many_collection &&
      !!r.many_field &&
      !!r.junction_field
  )
  if (!o2m?.many_collection || !o2m.many_field || !o2m.junction_field) return null
  const junctionField = o2m.junction_field
  const rows = await client.request<{ data: Array<Record<string, unknown>> }>(
    get(`/items/${encodeURIComponent(o2m.many_collection)}`, {
      filter: JSON.stringify({ [o2m.many_field]: { _eq: item } }),
      fields: junctionField,
      limit: -1
    })
  )
  const out: string[] = []
  for (const row of rows.data ?? []) {
    const id = idOf(row[junctionField])
    if (id) out.push(id)
  }
  return out
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** The active organisations a sharing field names, matched on their linked item. */
export function orgsNamedByField(
  linkedItems: string[],
  orgs: PartnerOrgLite[],
  workspaceId: string
): PartnerOrgLite[] {
  return orgs.filter(
    (o) =>
      sameId(o.workspace_id, workspaceId) &&
      o.status === 'active' &&
      linkedItems.some((li) => sameId(li, o.linked_item))
  )
}

/** Who sees the record and why: share rows in the API's order, then field-driven reasons. */
export function shareEntries(
  rows: PartnerShareRow[],
  fieldShares: PartnerFieldShare[]
): PartnerShareEntry[] {
  const out: PartnerShareEntry[] = rows.map((row) => ({
    kind: 'row',
    key: `row:${row.id}`,
    row,
    orgId: row.orgId,
    orgName: row.orgName || 'Organisation',
    may: row.may
  }))
  for (const f of fieldShares) out.push({ kind: 'field', key: `field:${f.orgId}:${f.field}`, ...f })
  return out
}

export interface PartnerRecordShares {
  orgs: PartnerOrgLite[]
  rows: PartnerShareRow[]
  fieldShares: PartnerFieldShare[]
  /** A sharing field could not be read: field-driven reasons may be missing. */
  fieldUnknown: boolean
}

/** Everything the Share panel lists for one record. */
export async function fetchPartnerRecordShares(
  client: Req,
  collection: string,
  item: string,
  views: PartnerViewOfCollection[]
): Promise<PartnerRecordShares> {
  const [orgs, rows] = await Promise.all([
    fetchPartnerOrgs(
      client,
      views.map((v) => v.workspace.id)
    ),
    fetchPartnerShares(client, collection, item)
  ])
  const fieldShares: PartnerFieldShare[] = []
  let fieldUnknown = false
  const sharing = views.filter((v) => !!v.view.share_field)
  const meta = sharing.length
    ? await fetchCollectionMeta(client, collection).catch(() => null)
    : null
  if (sharing.length && !meta) fieldUnknown = true
  for (const v of meta ? sharing : []) {
    const field = v.view.share_field as string
    const label =
      (meta?.fields ?? []).find((f) => f.field === field)?.label ||
      titleCase(field.replace(/_/g, ' '))
    try {
      const items = await fetchSharingFieldItems(
        client,
        collection,
        item,
        field,
        v.workspace.org_collection,
        Array.isArray(meta?.relations) ? meta.relations : []
      )
      if (items === null) {
        fieldUnknown = true
        continue
      }
      for (const o of orgsNamedByField(items, orgs, v.workspace.id))
        fieldShares.push({
          orgId: o.id,
          orgName: o.name,
          may: v.view.share_field_may,
          field,
          fieldLabel: label,
          workspaceName: v.workspace.name
        })
    } catch {
      fieldUnknown = true
    }
  }
  return { orgs, rows, fieldShares, fieldUnknown }
}

// ─── Hooks ─────────────────────────────────────────────────────────────────

/**
 * The partner workspaces that show `collection` (`enabled` false for anyone but an
 * administrator). An error, or an instance without partner tables, reads as none: the Share
 * button just stays away.
 */
export function usePartnerViewsFor(collection: string, enabled: boolean) {
  const client = useNivaroClient()
  return useQuery({
    queryKey: partnerShareKeys.allViews(),
    queryFn: () => fetchAllPartnerViews(client),
    enabled: enabled && !!collection,
    staleTime: 60_000,
    retry: false,
    // One cached read of every workspace's views; each record page narrows it here.
    select: (all) => viewsOfCollection(all, collection)
  })
}

/** Why an organisation already sees the record, for the picker: null when it does not. */
export function alreadySees(
  orgId: string,
  rows: PartnerShareRow[],
  fieldShares: PartnerFieldShare[]
): { field: PartnerFieldShare | null; manual: boolean; code: boolean } | null {
  const id = orgId.toLowerCase()
  const field = fieldShares.find((f) => f.orgId.toLowerCase() === id) ?? null
  const mine = rows.filter((r) => r.orgId.toLowerCase() === id && !r.expired)
  const manual = mine.some((r) => r.source === 'manual')
  const code = mine.some((r) => r.source === 'code')
  return field || manual || code ? { field, manual, code } : null
}
