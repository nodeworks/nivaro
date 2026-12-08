import type { FastifyReply } from 'fastify'
import mime from 'mime-types'
import { db } from '../db/index.js'
import type { User } from '../types.js'
import { normalizeStoredType, servingNeedsHead, storedFileServing } from './file-serving-safety.js'
import {
  assertUploadContent,
  cleanDownloadName,
  getFile,
  reportFileBandwidth,
  uploadFileBuffer
} from './files.js'
import { isHelpVideoFile } from './help-video-files.js'
import { partnerAccountState } from './partner-accounts.js'
import { peekStoredObject, sendStoredObject } from './stored-object-stream.js'

/**
 * Files for partner-host routes (ctx.partnerHosts.sendFile / storeFile). A partner session never
 * reaches /api/files (an internal path), so an extension that serves a partner portal hands its
 * files out and takes uploads through these two — after judging access itself:
 *
 *  - sendPartnerFile streams a stored file as an ATTACHMENT, with the core serving safety
 *    (validated type, nosniff, sandboxing CSP: services/file-serving-safety.ts). No reader check
 *    here — the caller decided — but a help-video file (served only through its ticketed media
 *    routes) and a missing file answer 404 like an unknown id.
 *  - storePartnerFile stores bytes through the core files service (type from the name and the
 *    bytes, content check, storage limits) with a partner account as the uploader, inside a size
 *    limit the caller passes. Only a partner account ('active' or 'pending', asked fresh) may be
 *    the uploader.
 */

/** When the caller passes no limit: the core default upload size (50 MB). */
export const PARTNER_FILE_DEFAULT_MAX_BYTES = 50 * 1024 * 1024

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function coded(message: string, code: string, statusCode: number) {
  return Object.assign(new Error(message), { code, statusCode })
}

/** `attachment` with a plain ASCII fallback name and the full UTF-8 name (RFC 6266 / 5987). */
function attachmentDisposition(name: string): string {
  const ascii =
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\%]/g, '_') || 'download'
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** ctx.partnerHosts.sendFile — see the module comment. Answers on `reply` (404 when the file is
 *  missing or a help-video file) and returns it. */
export async function sendPartnerFile(
  reply: FastifyReply,
  fileId: string,
  opts: { filename?: string | null } = {}
): Promise<FastifyReply> {
  const notFound = () =>
    reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' })
  if (typeof fileId !== 'string' || !UUID.test(fileId)) return notFound()
  const file = await getFile(fileId)
  if (!file?.filename_disk || (await isHelpVideoFile(String(file.id)))) return notFound()
  let name = file.filename_download ?? 'file'
  if (opts.filename) {
    try {
      name = cleanDownloadName(opts.filename)
    } catch {
      /* an unusable name: the stored one */
    }
  }
  const storedType =
    file.type || mime.lookup(file.filename_download ?? '') || 'application/octet-stream'
  const head = servingNeedsHead(storedType, file.filename_download)
    ? await peekStoredObject(file.filename_disk)
    : null
  const serving = storedFileServing(storedType, 'attachment', {
    filename: file.filename_download,
    head
  })
  reportFileBandwidth(file).catch(() => {})
  try {
    return await sendStoredObject(reply, file.filename_disk, {
      rangeHeader: reply.request?.headers?.range,
      contentType: serving.contentType,
      disposition: attachmentDisposition(name)
    })
  } catch {
    return notFound()
  }
}

/** ctx.partnerHosts.storeFile — see the module comment. Throws a coded error (statusCode set):
 *  NOT_A_PARTNER_ACCOUNT / PARTNER_CHECK_FAILED / FILE_TOO_LARGE / FILE_REFUSED. */
export async function storePartnerFile(
  input: {
    buffer: Buffer
    filename: string
    mime?: string | null
    maxBytes?: number
    /**
     * Tags for the stored row, judged on the type the file WILL be stored as (cleaned name +
     * bytes, never the claim); null = refused (FILE_REFUSED, nothing stored). They ride the one
     * insert, so a stored file never misses them.
     */
    tagsFor?: (storedType: string) => Promise<string[] | null>
  },
  uploaderUserId: string
): Promise<{ id: string; name: string; size: number }> {
  const state = await partnerAccountState(String(uploaderUserId), {
    fresh: true,
    onError: 'refuse'
  })
  if (state === 'unknown')
    throw coded('Could not check this account. Try again.', 'PARTNER_CHECK_FAILED', 503)
  if (state !== 'active' && state !== 'pending')
    throw coded('Only a partner account can upload here.', 'NOT_A_PARTNER_ACCOUNT', 403)
  const uploader = (await db('nivaro_users')
    .where({ id: String(uploaderUserId), status: 'active' })
    .first()) as User | undefined
  if (!uploader)
    throw coded('Only a partner account can upload here.', 'NOT_A_PARTNER_ACCOUNT', 403)

  const buffer = input?.buffer
  if (!Buffer.isBuffer(buffer)) throw coded('No file was sent.', 'FILE_REFUSED', 400)
  const limit =
    typeof input.maxBytes === 'number' && input.maxBytes > 0
      ? input.maxBytes
      : PARTNER_FILE_DEFAULT_MAX_BYTES
  if (buffer.length > limit)
    throw coded(
      `This file is too big (the limit is ${Math.max(1, Math.floor(limit / 1024 / 1024))} MB).`,
      'FILE_TOO_LARGE',
      413
    )
  let filename: string
  try {
    filename = cleanDownloadName(input.filename)
  } catch (err) {
    throw coded((err as Error).message, 'FILE_REFUSED', 400)
  }
  // The name and the bytes decide the type; a claimed type never beats them.
  const mimeType = normalizeStoredType(input.mime || null, () => mime.lookup(filename), buffer)
  try {
    assertUploadContent(buffer, filename, mimeType)
  } catch (err) {
    throw coded((err as Error).message, 'FILE_REFUSED', 400)
  }
  let tags: string[] | undefined
  if (input.tagsFor) {
    const judged = await input.tagsFor(String(mimeType)).catch(() => null)
    if (!judged) throw coded('That file could not be attached.', 'FILE_REFUSED', 400)
    tags = judged
  }
  const stored = await uploadFileBuffer(
    uploader,
    buffer,
    filename,
    mimeType,
    undefined,
    tags?.length ? { tags } : {}
  )
  return {
    id: String(stored.id),
    name: String(stored.filename_download ?? filename),
    size: Number(stored.filesize ?? buffer.length)
  }
}
