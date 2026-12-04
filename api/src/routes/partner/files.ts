import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { authenticate } from '../../middleware/authenticate.js'
import { deleteFile } from '../../services/files.js'
import { partnerAudit } from '../../services/partner/audit.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import {
  partnerMayReadFile,
  partnerRecordFiles,
  sharePartnerFile
} from '../../services/partner/file-shares.js'
import { partnerItemKey } from '../../services/partner/shares.js'
import type { PartnerCaller } from '../../services/partner/types.js'
import { partnerMayOn } from '../../services/partner/wall.js'
import { sendPartnerFile, storePartnerFile } from '../../services/partner-files.js'
import { requirePartnerCaller } from './guard.js'

/** Largest partner upload. */
export const PARTNER_UPLOAD_MAX_BYTES = 25 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The first record the caller's organisation can see that shares this file; null when none is
 *  found among the share rows (a file reached through a file field on a record). */
async function grantingRecord(
  caller: PartnerCaller,
  fileId: string
): Promise<{ collection: string; item: string } | null> {
  try {
    const rows = (await db('nivaro_partner_file_shares')
      .whereIn('file_id', [...new Set([fileId, fileId.toLowerCase(), fileId.toUpperCase()])])
      .where((w) => w.whereNull('org_id').orWhere('org_id', caller.orgId))
      .select('collection', 'item')) as Array<{ collection: string; item: string }>
    for (const r of rows)
      if (await partnerMayOn(caller, r.collection, String(r.item)))
        return { collection: r.collection, item: String(r.item) }
  } catch {
    /* no target: the row still says which file */
  }
  return null
}

/**
 * Partner files: the files on a visible record, uploads to it (reply or edit access) and a
 * download of any file the partner may read. Every refusal is a partner envelope code.
 */
export async function filesRoutes(app: FastifyInstance): Promise<void> {
  const pre = [authenticate, requirePartnerCaller]

  app.get<{ Params: { collection: string; id: string } }>(
    '/records/:collection/:id/files',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const { collection } = req.params
      const key = await partnerItemKey(collection, req.params.id)
      if (key === null || !(await partnerMayOn(caller, collection, key)))
        throw new PartnerRefusal('NOT_FOUND')
      return { data: await partnerRecordFiles(caller, collection, key) }
    }
  )

  app.post<{ Params: { collection: string; id: string } }>(
    '/records/:collection/:id/files',
    { preHandler: pre },
    async (req) => {
      const caller = req.partnerCaller
      if (!caller) throw new PartnerRefusal('NOT_FOUND')
      const { collection } = req.params
      const key = await partnerItemKey(collection, req.params.id)
      if (key === null) throw new PartnerRefusal('NOT_FOUND')
      const may = await partnerMayOn(caller, collection, key)
      if (!may) throw new PartnerRefusal('NOT_FOUND')
      if (may === 'read') throw new PartnerRefusal('NOT_ALLOWED')
      const part = await req.file({ limits: { fileSize: PARTNER_UPLOAD_MAX_BYTES, files: 1 } })
      if (!part) throw new PartnerRefusal('INVALID')
      let buffer: Buffer
      try {
        buffer = await part.toBuffer()
      } catch {
        throw new PartnerRefusal('INVALID')
      }
      if (part.file.truncated || buffer.length > PARTNER_UPLOAD_MAX_BYTES)
        throw new PartnerRefusal('INVALID')
      let stored: { id: string; name: string; size: number }
      try {
        stored = await storePartnerFile(
          {
            buffer,
            filename: part.filename,
            mime: part.mimetype,
            maxBytes: PARTNER_UPLOAD_MAX_BYTES
          },
          caller.userId
        )
      } catch (err) {
        const code = (err as { code?: string }).code
        if (code === 'FILE_TOO_LARGE' || code === 'FILE_REFUSED')
          throw new PartnerRefusal('INVALID')
        if (code === 'NOT_A_PARTNER_ACCOUNT') throw new PartnerRefusal('NOT_ALLOWED')
        throw err
      }
      try {
        await sharePartnerFile({
          collection,
          item: key,
          fileId: stored.id,
          orgId: caller.orgId,
          source: 'partner_upload',
          by: caller.userId
        })
      } catch (err) {
        // Not shared = nobody could ever read it: take the stored file back (best effort).
        await deleteFile(stored.id).catch(() => undefined)
        throw err
      }
      await partnerAudit(
        app,
        req,
        caller,
        'upload',
        { collection, item: key },
        { size: stored.size }
      )
      return { data: { id: stored.id, filename_download: stored.name, filesize: stored.size } }
    }
  )

  app.get<{ Params: { id: string } }>('/files/:id', { preHandler: pre }, async (req, reply) => {
    const caller = req.partnerCaller
    if (!caller) throw new PartnerRefusal('NOT_FOUND')
    const id = String(req.params.id)
    if (!UUID.test(id) || !(await partnerMayReadFile(caller, id)))
      throw new PartnerRefusal('NOT_FOUND')
    const file = (await db('nivaro_files').where({ id }).first('id')) as { id: string } | undefined
    if (!file) throw new PartnerRefusal('NOT_FOUND')
    // The record that grants the file, when one can be told, so the row says what was downloaded.
    const target = await grantingRecord(caller, id)
    const name = (await db('nivaro_files').where({ id }).first('filename_download')) as
      | { filename_download?: string | null }
      | undefined
    await partnerAudit(
      app,
      req,
      caller,
      'download',
      target ?? undefined,
      name?.filename_download ? { filename: name.filename_download } : undefined
    )
    return sendPartnerFile(reply, String(file.id))
  })
}
