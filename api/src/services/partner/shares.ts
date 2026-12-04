import { db } from '../../db/index.js'
import { logActivity } from '../activity.js'
import { recordPartnerActivity } from './audit.js'
import { emitPartnerEvent } from './bus.js'
import { partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import type { PartnerMay } from './types.js'

/**
 * Manual and code shares: a row says "this organisation may <read|reply|edit> this record".
 * Field-driven shares (the view's sharing field) are read live by the wall and never touched
 * here. Unique per collection + record + organisation + source, so a manual and a code share of
 * the same record are two rows, and removing one leaves the other.
 */

export type PartnerShareSource = 'manual' | 'code'

const MAY: readonly PartnerMay[] = ['read', 'reply', 'edit']
const COLLECTION_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export type PartnerShareRow = {
  id: number
  collection: string
  item: string
  orgId: string
  orgName: string
  may: PartnerMay
  source: PartnerShareSource
  sourceRef: string | null
  expiresAt: Date | string | null
  /** Past its end date: the wall no longer counts it. */
  expired: boolean
  createdBy: string | null
  createdAt: Date | string | null
}

function insertedId(rows: unknown): number {
  const row = (rows as unknown[])[0] as { id: number } | number
  return Number(typeof row === 'object' && row !== null ? row.id : row)
}

async function orgOf(orgId: string): Promise<{ id: string; name: string; workspaceId: string }> {
  const row = (await db('nivaro_partner_orgs').where('id', orgId).first()) as
    | { id: string; name: string; workspace_id: string }
    | undefined
  if (!row) throw new PartnerRefusal('NOT_FOUND')
  return { id: String(row.id), name: String(row.name), workspaceId: String(row.workspace_id) }
}

/** Shares `item` of `collection` with an organisation (insert, or update the same-source row). */
export async function sharePartnerRecord(input: {
  collection: string
  item: string
  orgId: string
  may: PartnerMay
  source: PartnerShareSource
  sourceRef?: string
  expiresAt?: Date | null
  by: string | null
}): Promise<{ id: number }> {
  const { collection, orgId } = input
  const item = String(input.item)
  if (!MAY.includes(input.may)) throw new PartnerRefusal('INVALID')
  if (input.source !== 'manual' && input.source !== 'code') throw new PartnerRefusal('INVALID')
  if (!COLLECTION_RE.test(collection) || !item) throw new PartnerRefusal('INVALID')
  const org = await orgOf(orgId)
  // The organisation's workspace must show this collection, and the record must exist.
  if (!(await partnerViewFor(org.workspaceId, collection))) throw new PartnerRefusal('NOT_FOUND')
  let exists: unknown
  try {
    exists = await db(collection).where('id', item).first('id')
  } catch {
    throw new PartnerRefusal('NOT_FOUND')
  }
  if (!exists) throw new PartnerRefusal('NOT_FOUND')

  const key = { collection, item, org_id: org.id, source: input.source }
  const values = {
    may: input.may,
    source_ref: input.sourceRef ?? null,
    expires_at: input.expiresAt ?? null
  }
  const existing = (await db('nivaro_partner_shares').where(key).first('id')) as
    | { id: number }
    | undefined
  let id: number
  if (existing) {
    await db('nivaro_partner_shares').where('id', existing.id).update(values)
    id = Number(existing.id)
  } else {
    try {
      id = insertedId(
        await db('nivaro_partner_shares')
          .insert({ ...key, ...values, created_by: input.by, created_at: new Date() })
          .returning('id')
      )
    } catch (err) {
      // Two writers raced on the unique key: the other one's row is the share.
      const again = (await db('nivaro_partner_shares').where(key).first('id')) as
        | { id: number }
        | undefined
      if (!again) throw err
      await db('nivaro_partner_shares').where('id', again.id).update(values)
      id = Number(again.id)
    }
  }
  emitPartnerEvent({ kind: 'share_added', orgId: org.id, collection, item })
  await logActivity({
    action: 'partner_share',
    user: input.by,
    collection,
    item,
    comment: `Shared with ${org.name}`
  })
  await recordPartnerActivity({
    orgId: org.id,
    userId: input.by,
    action: 'share',
    collection,
    item,
    detail: { may: input.may, source: input.source }
  }).catch(() => undefined)
  return { id }
}

/**
 * Removes manual and/or code shares of a record from an organisation; answers how many rows went.
 * Field-driven access is never touched.
 */
export async function unsharePartnerRecord(input: {
  collection: string
  item: string
  orgId: string
  source?: PartnerShareSource
  by: string | null
}): Promise<number> {
  const item = String(input.item)
  const org = await orgOf(input.orgId)
  const q = db('nivaro_partner_shares').where({
    collection: input.collection,
    item,
    org_id: org.id
  })
  if (input.source) q.where('source', input.source)
  const removed = Number(await q.del())
  if (removed > 0) {
    emitPartnerEvent({
      kind: 'share_removed',
      orgId: org.id,
      collection: input.collection,
      item
    })
    await logActivity({
      action: 'partner_unshare',
      user: input.by,
      collection: input.collection,
      item,
      comment: `Unshared from ${org.name}`
    })
    await recordPartnerActivity({
      orgId: org.id,
      userId: input.by,
      action: 'unshare',
      collection: input.collection,
      item,
      detail: input.source ? { source: input.source } : null
    }).catch(() => undefined)
  }
  return removed
}

/** Manual and code shares, optionally of one collection / record / organisation. */
export async function listPartnerShares(where: {
  collection?: string
  item?: string
  orgId?: string
}): Promise<PartnerShareRow[]> {
  const q = db('nivaro_partner_shares as s')
    .leftJoin('nivaro_partner_orgs as o', 'o.id', 's.org_id')
    .select(
      's.id',
      's.collection',
      's.item',
      's.org_id',
      'o.name as org_name',
      's.may',
      's.source',
      's.source_ref',
      's.expires_at',
      's.created_by',
      's.created_at'
    )
  if (where.collection) q.where('s.collection', where.collection)
  if (where.item != null) q.where('s.item', String(where.item))
  if (where.orgId) q.where('s.org_id', where.orgId)
  const rows = (await q.orderBy('s.id', 'asc')) as Array<Record<string, unknown>>
  const now = Date.now()
  return rows.map((r) => {
    const exp = r.expires_at as Date | string | null
    return {
      id: Number(r.id),
      collection: String(r.collection),
      item: String(r.item),
      orgId: String(r.org_id),
      orgName: String(r.org_name ?? ''),
      may: r.may as PartnerMay,
      source: r.source as PartnerShareSource,
      sourceRef: (r.source_ref as string | null) ?? null,
      expiresAt: exp ?? null,
      expired: exp != null && new Date(exp).getTime() <= now,
      createdBy: (r.created_by as string | null) ?? null,
      createdAt: (r.created_at as Date | string | null) ?? null
    }
  })
}

/**
 * The organisation a flow or extension means by the linked item (the row of the workspace's
 * organisation collection): the one whose workspace shows `collection`. Null when there is none.
 */
export async function partnerOrgIdForLinkedItem(
  linkedItem: string,
  collection: string
): Promise<string | null> {
  const rows = (await db('nivaro_partner_orgs').where('linked_item', String(linkedItem))) as Array<{
    id: string
    workspace_id: string
    status: string
  }>
  for (const r of rows)
    if (r.status === 'active' && (await partnerViewFor(String(r.workspace_id), collection)))
      return String(r.id)
  return null
}

/** The code API (flow step, extension): share or unshare by linked item, as source 'code'. */
export async function codeSharePartnerRecord(input: {
  action: 'share' | 'unshare'
  collection: string
  item: string
  orgItem: string
  may?: PartnerMay
  sourceRef: string
  by: string | null
}): Promise<{ orgId: string; shared: boolean; removed: number; id: number | null }> {
  const orgId = await partnerOrgIdForLinkedItem(input.orgItem, input.collection)
  if (!orgId) throw new PartnerRefusal('NOT_FOUND')
  if (input.action === 'unshare') {
    const removed = await unsharePartnerRecord({
      collection: input.collection,
      item: input.item,
      orgId,
      source: 'code',
      by: input.by
    })
    return { orgId, shared: false, removed, id: null }
  }
  const { id } = await sharePartnerRecord({
    collection: input.collection,
    item: input.item,
    orgId,
    may: input.may ?? 'read',
    source: 'code',
    sourceRef: input.sourceRef,
    by: input.by
  })
  return { orgId, shared: true, removed: 0, id }
}
