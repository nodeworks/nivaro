import { db } from '../../db/index.js'
import { logActivity } from '../activity.js'
import { getFields } from '../collections.js'
import { partnerConfig, partnerViewFor } from './config.js'
import { PartnerRefusal } from './errors.js'
import { partnerItemKey } from './shares.js'
import type { PartnerCaller } from './types.js'
import { partnerMayOn } from './wall.js'

/**
 * Files for partners. A partner reads a file only when one of three rules holds:
 *  (a) it is the value of a file field the collection's view lists as readable, on a record the
 *      caller can see;
 *  (b) staff shared it on a record (nivaro_partner_file_shares) the caller can see, for every
 *      organisation that sees the record (org_id null) or for the caller's organisation;
 *  (c) the caller's own organisation uploaded it.
 * Anything else, and any failure while checking, is "no".
 */

const FILE_INTERFACES = new Set(['file', 'image', 'file-image', 'file-interface'])
/** At most this many rows are examined per file field when looking for who holds a file: a file
 *  used on many records is checked against the first rows only (it can read false for a file held
 *  mostly on records past the cap, never true for a record the caller cannot see). */
const FIELD_ROW_CAP = 25

export type PartnerFileSource = 'staff' | 'partner_upload'

export type PartnerRecordFile = {
  id: string
  filename_download: string | null
  type: string | null
  filesize: number | null
  uploaded_on: Date | string | null
  source: 'field' | PartnerFileSource
}

function idVariants(id: string): string[] {
  const s = String(id)
  return [...new Set([s, s.toLowerCase(), s.toUpperCase()])]
}

/** The single-file fields of a collection (the M2O to the file table). */
async function fileFieldsOf(collection: string): Promise<string[]> {
  const fields = await getFields(collection)
  const out: string[] = []
  for (const f of fields) {
    const special = (
      Array.isArray(f.special) ? f.special.join(',') : String(f.special ?? '')
    ).toLowerCase()
    const iface = String(f.interface ?? '')
    if (FILE_INTERFACES.has(iface) || /(^|,)file(,|$)/.test(special)) out.push(String(f.field))
  }
  return out
}

/** Shares a file on a record with one organisation (or, with a null organisation, with every
 *  organisation that sees the record). Answers the existing row when it is already shared. */
export async function sharePartnerFile(input: {
  collection: string
  item: string
  fileId: string
  orgId: string | null
  source: PartnerFileSource
  by: string | null
}): Promise<{ id: number }> {
  if (input.source !== 'staff' && input.source !== 'partner_upload')
    throw new PartnerRefusal('INVALID')
  // A partner's own upload belongs to its organisation: never "everyone".
  if (input.source === 'partner_upload' && !input.orgId) throw new PartnerRefusal('INVALID')
  const { collection } = input
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) || /^(nivaro|directus)_/i.test(collection))
    throw new PartnerRefusal('INVALID')
  // The collection must have a view (in the organisation's workspace; with no organisation, in
  // any partner workspace) and the record must exist; its id as the database prints it is what
  // the wall matches, so that is what is stored.
  if (input.orgId) {
    const org = (await db('nivaro_partner_orgs').where('id', input.orgId).first()) as
      | { workspace_id: string }
      | undefined
    if (!org || !(await partnerViewFor(String(org.workspace_id), collection)))
      throw new PartnerRefusal('NOT_FOUND')
  } else {
    const cfg = await partnerConfig()
    const key = collection.toLowerCase()
    if (![...cfg.views.values()].some((v) => v.has(key))) throw new PartnerRefusal('NOT_FOUND')
  }
  const item = await partnerItemKey(collection, String(input.item))
  if (item === null) throw new PartnerRefusal('NOT_FOUND')
  const file = await db('nivaro_files').whereIn('id', idVariants(input.fileId)).first('id')
  if (!file) throw new PartnerRefusal('NOT_FOUND')
  const key = {
    collection: input.collection,
    item,
    file_id: String(file.id),
    source: input.source
  }
  const same = db('nivaro_partner_file_shares').where(key)
  if (input.orgId) same.where('org_id', input.orgId)
  else same.whereNull('org_id')
  const existing = (await same.first('id')) as { id: number } | undefined
  if (existing) return { id: Number(existing.id) }
  const rows = (await db('nivaro_partner_file_shares')
    .insert({ ...key, org_id: input.orgId, created_by: input.by, created_at: new Date() })
    .returning('id')) as unknown[]
  const row = rows[0] as { id: number } | number
  const id = Number(typeof row === 'object' && row !== null ? row.id : row)
  if (input.by)
    await logActivity({
      action: 'partner_file_share',
      user: input.by,
      collection: input.collection,
      item,
      comment: 'Shared a file with partners'
    })
  return { id }
}

/** Takes a file share away. */
export async function unsharePartnerFile(id: number, by: string): Promise<void> {
  const row = (await db('nivaro_partner_file_shares').where('id', id).first()) as
    | { collection: string; item: string }
    | undefined
  if (!row) return
  await db('nivaro_partner_file_shares').where('id', id).del()
  await logActivity({
    action: 'partner_file_unshare',
    user: by,
    collection: row.collection,
    item: row.item,
    comment: 'Stopped sharing a file with partners'
  })
}

/** Which rows of `collection` hold `fileId` in a file field the view lists as readable. */
async function fieldHolders(
  caller: PartnerCaller,
  fileId: string
): Promise<Array<{ collection: string; item: string }>> {
  const cfg = await partnerConfig()
  const views = cfg.views.get(String(caller.workspaceId).toLowerCase())
  const out: Array<{ collection: string; item: string }> = []
  if (!views) return out
  for (const view of views.values()) {
    const readable = new Set(view.readable.map((f) => f.toLowerCase()))
    const fields = (await fileFieldsOf(view.collection)).filter((f) =>
      readable.has(f.toLowerCase())
    )
    for (const field of fields) {
      const rows = (await db(view.collection)
        .whereIn(field, idVariants(fileId))
        .limit(FIELD_ROW_CAP)
        .select('id')) as Array<{ id: unknown }>
      for (const r of rows) out.push({ collection: view.collection, item: String(r.id) })
    }
  }
  return out
}

/** Whether this partner caller may read this file. Never throws: a failure is "no". */
export async function partnerMayReadFile(caller: PartnerCaller, fileId: string): Promise<boolean> {
  try {
    const shares = (await db('nivaro_partner_file_shares').whereIn(
      'file_id',
      idVariants(fileId)
    )) as Array<{ collection: string; item: string; org_id: string | null; source: string }>
    const org = String(caller.orgId).toLowerCase()
    for (const s of shares) {
      const own = s.org_id != null && String(s.org_id).toLowerCase() === org
      // (c) the caller's own organisation uploaded it.
      if (s.source === 'partner_upload') {
        if (own) return true
        continue
      }
      // (b) staff shared it for everyone who sees the record, or for this organisation.
      if (s.org_id != null && !own) continue
      if (await partnerMayOn(caller, s.collection, String(s.item))) return true
    }
    // (a) the value of a readable file field on a record the caller sees.
    for (const h of await fieldHolders(caller, fileId))
      if (await partnerMayOn(caller, h.collection, h.item)) return true
    return false
  } catch {
    return false
  }
}

/** The files the caller sees on one record: shared files plus readable file fields. Empty when
 *  the record is walled. */
export async function partnerRecordFiles(
  caller: PartnerCaller,
  collection: string,
  item: string
): Promise<PartnerRecordFile[]> {
  // The record key is resolved once; the wall check, the share query and the field read all use it.
  const key = await partnerItemKey(collection, String(item))
  if (key === null) return []
  if (!(await partnerMayOn(caller, collection, key))) return []
  const org = String(caller.orgId).toLowerCase()
  const bySource = new Map<string, PartnerRecordFile['source']>()
  const shares = (await db('nivaro_partner_file_shares').where({
    collection,
    item: key
  })) as Array<{ file_id: string; org_id: string | null; source: string }>
  for (const s of shares) {
    const own = s.org_id != null && String(s.org_id).toLowerCase() === org
    if (s.source === 'partner_upload' ? own : s.org_id == null || own)
      bySource.set(String(s.file_id).toLowerCase(), s.source as PartnerFileSource)
  }
  const cfg = await partnerConfig()
  const view = cfg.views
    .get(String(caller.workspaceId).toLowerCase())
    ?.get(collection.toLowerCase())
  if (view) {
    const readable = new Set(view.readable.map((f) => f.toLowerCase()))
    const fields = (await fileFieldsOf(collection)).filter((f) => readable.has(f.toLowerCase()))
    if (fields.length) {
      const row = (await db(collection).where('id', key).first(fields)) as
        | Record<string, unknown>
        | undefined
      for (const f of fields) {
        const v = row?.[f]
        if (typeof v === 'string' && v && !bySource.has(v.toLowerCase()))
          bySource.set(v.toLowerCase(), 'field')
      }
    }
  }
  if (!bySource.size) return []
  const files = (await db('nivaro_files')
    .whereIn(
      'id',
      [...bySource.keys()].flatMap((id) => idVariants(id))
    )
    .select('id', 'filename_download', 'type', 'filesize', 'uploaded_on')) as Array<
    Record<string, unknown>
  >
  return files.map((f) => ({
    id: String(f.id),
    filename_download: (f.filename_download as string | null) ?? null,
    type: (f.type as string | null) ?? null,
    filesize: f.filesize == null ? null : Number(f.filesize),
    uploaded_on: (f.uploaded_on as Date | string | null) ?? null,
    source: bySource.get(String(f.id).toLowerCase()) ?? 'staff'
  }))
}
