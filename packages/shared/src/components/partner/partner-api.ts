import type { NivaroClient } from '@nivaro/sdk'
import { useQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { get } from '../../lib/commands'
import { titleCase } from '../../lib/utils'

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

/** A stored row of GET /admin/partner/shares (manual and code shares). */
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
  removable?: boolean
}

/** A row of GET /admin/partner/shares as the server sends it: stored rows, plus field-driven ones (no id). */
export interface PartnerServerShare extends Omit<PartnerShareRow, 'id' | 'source'> {
  id: number | null
  source: 'manual' | 'code' | 'field'
  removable: boolean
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

/** Every reason an organisation sees one record: stored shares and the server's field rows. */
export async function fetchPartnerShares(
  client: Req,
  collection: string,
  item: string
): Promise<PartnerServerShare[]> {
  const r = await client.request<{ data: PartnerServerShare[] }>(
    get('/admin/partner/shares', { collection, item })
  )
  return Array.isArray(r.data) ? r.data : []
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
  /** The shares call failed: who sees the record is unknown. */
  fieldUnknown: boolean
}

/**
 * Everything the Share panel lists for one record. The server decides who sees it, including the
 * organisations the sharing field names (rows with source 'field', never removable); nothing is
 * worked out here. Only a failed shares call reads "can't tell".
 */
export async function fetchPartnerRecordShares(
  client: Req,
  collection: string,
  item: string,
  views: PartnerViewOfCollection[]
): Promise<PartnerRecordShares> {
  const orgs = await fetchPartnerOrgs(
    client,
    views.map((v) => v.workspace.id)
  )
  let server: PartnerServerShare[] = []
  let fieldUnknown = false
  try {
    server = await fetchPartnerShares(client, collection, item)
  } catch {
    fieldUnknown = true
  }
  const rows: PartnerShareRow[] = []
  const fieldShares: PartnerFieldShare[] = []
  for (const r of server) {
    if (r.source === 'field' || r.id === null) {
      const org = orgs.find((o) => o.id.toLowerCase() === r.orgId.toLowerCase())
      const ws = views.find(
        (v) => org && v.workspace.id.toLowerCase() === org.workspace_id.toLowerCase()
      )
      const field = r.sourceRef ?? ''
      fieldShares.push({
        orgId: r.orgId,
        orgName: r.orgName || org?.name || 'Organisation',
        may: r.may,
        field,
        fieldLabel: titleCase(field.replace(/_/g, ' ')),
        workspaceName: ws?.workspace.name ?? ''
      })
    } else rows.push({ ...r, id: r.id, source: r.source })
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
