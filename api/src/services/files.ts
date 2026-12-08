import { randomUUID } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type { MultipartFile } from '@fastify/multipart'
import mime from 'mime-types'
import { monotonicFactory } from 'ulid'
import { config } from '../config.js'
import { whereLikeCi } from '../db/dialect/h2.js'
import { db } from '../db/index.js'
import { concat } from '../db/sql-dialect.js'
import { getTenantId, getTenantSlug } from '../db/tenant-context.js'
import type { CMSFile, User } from '../types.js'
import { assertAppStorageRoom, assertNoDirectUploadUnderLimit } from './capacity/enforce.js'
import { tenantSource } from './deployment-mode.js'
import { normalizeStoredType } from './file-serving-safety.js'
import { PRIVATE_TAG } from './private-files.js'
import { appScopedKey } from './storage/app-scope.js'
import { getStorage, getStorageProviderName } from './storage/index.js'
import { deleteStoredObject, getActiveStorageDriver, readStoredObject } from './storage-drivers.js'
import { putStoredObjectFromFile } from './stored-object-stream.js'

const ulid = monotonicFactory()

/** CMSFile with the storage/expiry columns added by migration. */
export type StoredFile = CMSFile & {
  expires_at: Date | string | null
  storage_provider: string | null
}

// ─── Cloud usage reporting ───────────────────────────────────────────────────
// All webhook calls are fire-and-forget. A missing GATEWAY_URL / PROVISION_SECRET
// is treated as "not in cloud mode" — the upload/delete continues normally.
//
// Storage strategy (Option A): all tenants share the same S3/R2 bucket; per-tenant
// isolation is achieved via the key prefix `{slug}/files/{id}{ext}`. The gateway
// env vars (STORAGE_PROVIDER, STORAGE_S3_BUCKET, etc.) configure the single
// shared bucket. The /admin/configure-storage endpoint writes per-tenant config
// to nivaro_settings for future per-tenant override support.

type FileEventType = 'created' | 'deleted' | 'bandwidth'

async function reportFileEvent(
  event: FileEventType,
  payload: Record<string, unknown>
): Promise<void> {
  const gatewayUrl = process.env.GATEWAY_URL
  const secret = process.env.PROVISION_SECRET
  if (!gatewayUrl || !secret) return // Not in cloud mode — skip silently

  const endpointMap: Record<FileEventType, string> = {
    created: '/storage/file-created',
    deleted: '/storage/file-deleted',
    bandwidth: '/storage/bandwidth'
  }

  fetch(`${gatewayUrl}${endpointMap[event]}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-provision-secret': secret
    },
    body: JSON.stringify(payload)
  }).catch(() => {}) // Fire-and-forget — never fail the upload/delete
}

/** Build the storage key for a new file. In cloud mode, prefixes with the tenant
 *  slug so each tenant's files live in their own key namespace within the shared
 *  bucket. Falls back gracefully to a flat key in self-hosted mode. On a Hub shared
 *  deployment the key is flat too: the storage scope keeps it under apps/<tenantId>/
 *  (services/storage/app-scope.ts). */
export function buildDiskName(id: string, ext: string): string {
  if (tenantSource() === 'hub') return `${id}${ext}`
  // Use tenant UUID as prefix — immune to slug changes; new tenants never collide with old slugs
  const tenantId = getTenantId()
  if (tenantId) return `${tenantId}/files/${id}${ext}`
  return `${id}${ext}`
}

// ─── File operations ─────────────────────────────────────────────────────────

export async function uploadFileBuffer(
  user: User,
  buffer: Buffer,
  filename: string,
  claimedType: string,
  folderId?: string,
  opts: { private?: boolean; tags?: string[] } = {}
): Promise<StoredFile> {
  // One bare media type, never a list or header text (H1 follow-up).
  // A generic claim (text/plain, octet-stream) never beats a binary name or bytes (army 11).
  const mimeType = normalizeStoredType(claimedType, () => mime.lookup(filename), buffer)
  // Hub capacity: an app on a shared deployment stays inside its storage limit (413).
  await assertAppStorageRoom(buffer.length)
  const fileId = randomUUID()
  const diskId = ulid().toLowerCase()
  const ext = extname(filename) || (mime.extension(mimeType) ? `.${mime.extension(mimeType)}` : '')
  const diskName = buildDiskName(diskId, ext)

  // Settings-driven driver (#527): NEW uploads go to whatever
  // nivaro_settings.storage_driver selects ('local' default = the historic
  // env-driven provider). Reads fall back to local, so history keeps serving.
  const activeDriver = await getActiveStorageDriver()
  const provider = activeDriver.name === 'local' ? getStorageProviderName() : activeDriver.name
  await activeDriver.put(diskName, buffer, String(mimeType))

  await db('nivaro_files').insert({
    id: fileId,
    storage: provider,
    storage_provider: provider,
    filename_disk: diskName,
    filename_download: filename,
    title: filename.replace(/\.[^.]+$/, ''),
    type: String(mimeType),
    folder: folderId ?? null,
    uploaded_by: user.id,
    uploaded_on: new Date(),
    filesize: buffer.length,
    // A render/export made from records stays with whoever made it (see private-files.ts).
    // A render/export made from records stays with whoever made it (see private-files.ts);
    // caller tags (a partner screen clip's) ride the same insert.
    ...(opts.private || opts.tags?.length
      ? { tags: JSON.stringify([...(opts.private ? [PRIVATE_TAG] : []), ...(opts.tags ?? [])]) }
      : {})
  })

  const file = (await db<StoredFile>('nivaro_files').where({ id: fileId }).first()) as StoredFile

  // Report to gateway (fire-and-forget)
  await reportFileEvent('created', {
    slug: getTenantSlug() ?? null,
    fileKey: file.filename_disk,
    filename: file.filename_download,
    mimeType: file.type,
    sizeBytes: file.filesize,
    folder: file.folder ?? null
  })

  return file
}

/** The first `bytes` of a file on disk (for type sniffing), or null when unreadable. */
async function readFileHead(path: string, bytes = 1024): Promise<Buffer | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(path, 'r')
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead)
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

/** Store a file that already sits on disk (recordings, renders, background exports), streamed
 *  into storage — never read whole into memory. Same row shape as uploadFileBuffer. */
export async function uploadFileFromPath(
  user: User,
  path: string,
  filename: string,
  claimedType: string,
  folderId?: string,
  opts: { private?: boolean; signal?: AbortSignal } = {}
): Promise<StoredFile> {
  opts.signal?.throwIfAborted()
  // Hub capacity: an app on a shared deployment stays inside its storage limit (413).
  await assertAppStorageRoom((await stat(path).catch(() => null))?.size ?? 0)
  // One bare media type, never a list or header text (H1 follow-up).
  const mimeType = normalizeStoredType(
    claimedType,
    () => mime.lookup(filename),
    await readFileHead(path)
  )
  const fileId = randomUUID()
  const diskId = ulid().toLowerCase()
  const ext = extname(filename) || (mime.extension(mimeType) ? `.${mime.extension(mimeType)}` : '')
  const diskName = buildDiskName(diskId, ext)
  const activeDriver = await getActiveStorageDriver()
  const provider = activeDriver.name === 'local' ? getStorageProviderName() : activeDriver.name
  let size: number
  try {
    size = await putStoredObjectFromFile(diskName, path, mimeType, { signal: opts.signal })
    opts.signal?.throwIfAborted()
  } catch (err) {
    // A stopped or failed upload leaves no half-stored object behind.
    await deleteStoredObject(diskName).catch(() => null)
    throw err
  }
  await db('nivaro_files').insert({
    id: fileId,
    storage: provider,
    storage_provider: provider,
    filename_disk: diskName,
    filename_download: filename,
    title: filename.replace(/\.[^.]+$/, ''),
    type: mimeType,
    folder: folderId ?? null,
    uploaded_by: user.id,
    uploaded_on: new Date(),
    filesize: size,
    // A render/export made from records stays with whoever made it (see private-files.ts).
    ...(opts.private ? { tags: JSON.stringify([PRIVATE_TAG]) } : {})
  })
  const file = (await db<StoredFile>('nivaro_files').where({ id: fileId }).first()) as StoredFile

  // Same gateway event uploadFileBuffer sends, so cloud storage accounting
  // counts recordings and renders.
  await reportFileEvent('created', {
    slug: getTenantSlug() ?? null,
    fileKey: file.filename_disk,
    filename: file.filename_download,
    mimeType: file.type,
    sizeBytes: file.filesize,
    folder: file.folder ?? null
  })

  return file
}

export async function uploadFile(
  user: User,
  multipart: MultipartFile,
  folderId?: string
): Promise<StoredFile> {
  const buffer = await multipart.toBuffer()
  const filename = cleanDownloadName(multipart.filename)
  // busboy reports `text/plain` for a part with no Content-Type: the name and bytes decide then.
  const mimeType = normalizeStoredType(
    multipart.mimetype || null,
    () => mime.lookup(filename),
    buffer
  )
  assertUploadContent(buffer, filename, mimeType)
  return uploadFileBuffer(user, buffer, filename, mimeType, folderId)
}

/** Programs, by their first bytes: PE/DOS, ELF, Mach-O (thin + fat). */
const EXECUTABLE_MAGIC = [
  [0x4d, 0x5a],
  [0x7f, 0x45, 0x4c, 0x46],
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe]
]
const EXECUTABLE_EXT = new Set([
  '.exe',
  '.dll',
  '.msi',
  '.com',
  '.sys',
  '.so',
  '.dylib',
  '.bin',
  '.elf'
])
const ZIP = [0x50, 0x4b]
const OLE = [0xd0, 0xcf, 0x11, 0xe0]
/** What a file of this extension must start with (any of). PDF may carry a short preamble. */
const EXPECTED_MAGIC: Record<string, number[][]> = {
  '.png': [[0x89, 0x50, 0x4e, 0x47]],
  '.jpg': [[0xff, 0xd8, 0xff]],
  '.jpeg': [[0xff, 0xd8, 0xff]],
  '.gif': [[0x47, 0x49, 0x46, 0x38]],
  '.zip': [ZIP],
  '.docx': [ZIP, OLE],
  '.xlsx': [ZIP, OLE],
  '.pptx': [ZIP, OLE]
}

function startsWith(buf: Buffer, magic: number[]): boolean {
  return buf.length >= magic.length && magic.every((b, i) => buf[i] === b)
}

/**
 * Refuse an upload whose bytes cannot be what its name says (army 2026-10-25:
 * a Windows program renamed .pdf travelled to approvers as application/pdf):
 * an empty file, a program under a non-program name, and a PDF, image or
 * Office file whose first bytes are not that format's. Throws a 400-shaped
 * error. Only the upload and replace paths call it; internal renders do not.
 */
export function assertUploadContent(buffer: Buffer, filename: string, mimeType: string): void {
  const fail = (message: string) => {
    throw Object.assign(new Error(message), { statusCode: 400 })
  }
  if (buffer.length === 0) fail('The file is empty.')
  const ext = extname(filename).toLowerCase()
  if (EXECUTABLE_MAGIC.some((m) => startsWith(buffer, m)) && !EXECUTABLE_EXT.has(ext))
    fail(`This file is a program, not a ${ext || 'document'} file.`)
  if (ext === '.pdf' || (!ext && mimeType === 'application/pdf')) {
    if (!buffer.subarray(0, 1024).includes('%PDF-')) fail('This file is not a PDF.')
    return
  }
  const expected = EXPECTED_MAGIC[ext]
  if (expected && !expected.some((m) => startsWith(buffer, m)))
    fail(`This file's content does not match its ${ext} name.`)
}

/**
 * Create the DB record for a direct (presigned) upload — the bytes are sent
 * straight to object storage by the client, so no buffer passes through here.
 */
export async function createPresignedFile(
  user: User,
  opts: { filename: string; type?: string; folder?: string }
): Promise<{ file: StoredFile; uploadUrl: string }> {
  const storage = getStorage()
  if (!storage.getUploadUrl) {
    throw Object.assign(new Error('Presigned uploads are not supported by the local provider'), {
      statusCode: 400
    })
  }
  // Hub capacity: the bytes go straight to object storage and no step ever learns their size, so
  // an app with a storage limit uploads through the app instead (where the limit is checked).
  await assertNoDirectUploadUnderLimit()

  const fileId = randomUUID()
  const diskId = ulid().toLowerCase()
  const mimeType = normalizeStoredType(opts.type || null, () => mime.lookup(opts.filename))
  const ext =
    extname(opts.filename) || (mime.extension(mimeType) ? `.${mime.extension(mimeType)}` : '')
  const diskName = buildDiskName(diskId, ext)
  const provider = getStorageProviderName()

  const uploadUrl = await storage.getUploadUrl(diskName, String(mimeType))

  await db('nivaro_files').insert({
    id: fileId,
    storage: provider,
    storage_provider: provider,
    filename_disk: diskName,
    filename_download: opts.filename,
    title: opts.filename.replace(/\.[^.]+$/, ''),
    type: String(mimeType),
    folder: opts.folder ?? null,
    uploaded_by: user.id,
    uploaded_on: new Date(),
    filesize: null
  })

  const file = (await db<StoredFile>('nivaro_files').where({ id: fileId }).first()) as StoredFile

  // Report presigned upload creation (fire-and-forget; filesize unknown until client finishes)
  await reportFileEvent('created', {
    slug: getTenantSlug() ?? null,
    fileKey: file.filename_disk,
    filename: file.filename_download,
    mimeType: file.type,
    sizeBytes: null,
    folder: file.folder ?? null
  })

  return { file, uploadUrl }
}

export async function getFile(
  id: string
): Promise<(StoredFile & { uploaded_by_name: string | null }) | undefined> {
  return db('nivaro_files as f')
    .select('f.*', db.raw(uploadedByNameSql()))
    .leftJoin('nivaro_users as u', 'u.id', 'f.uploaded_by')
    .where('f.id', id)
    .first()
}

/** The uploader's display name: first + last name, else the email. */
function uploadedByNameSql(): string {
  const name = concat(db, "COALESCE(u.first_name, '')", "' '", "COALESCE(u.last_name, '')")
  return `COALESCE(NULLIF(LTRIM(RTRIM(${name})), ''), u.email) as uploaded_by_name`
}

/** Read the raw bytes of a file from whichever storage provider holds it.
 *  Tries the active settings-driven driver first, then falls back to the
 *  env/local provider — flipping the storage driver never 404s history. */
export async function readFileBuffer(file: StoredFile): Promise<Buffer> {
  if (!file.filename_disk) throw new Error('File has no stored object')
  return readStoredObject(file.filename_disk)
}

export async function listFiles(
  opts: {
    folder?: string
    limit?: number
    offset?: number
    search?: string
    ids?: string[]
    /** File tags (#159): rows whose tags JSON contains this label. */
    tag?: string
    /** Who is asking: private renders/exports (tag `__private`) list only for their maker
     *  and administrators. Leave out for internal callers that show every file. */
    viewer?: { id?: string | null; isAdmin?: boolean }
    /** Only files this person uploaded (a non-admin browsing the library). */
    uploadedBy?: string
  } = {}
) {
  const { folder, limit = 50, offset = 0, search, ids, tag, viewer, uploadedBy } = opts
  // Help-video recordings, renders, captions and posters never list here:
  // they are served only through the ticketed help-video media routes.
  const { helpVideoFileColumnsReady, whereNotHelpVideoFile } = await import('./help-video-files.js')
  await helpVideoFileColumnsReady()
  const q = db('nivaro_files as f')
    .select('f.*', db.raw(uploadedByNameSql()), 'u.email as uploaded_by_email')
    .leftJoin('nivaro_users as u', 'u.id', 'f.uploaded_by')
    .limit(limit)
    .offset(offset)
    .orderBy('f.uploaded_on', 'desc')
  if (folder) q.where('f.folder', folder)
  if (ids && ids.length > 0) q.whereIn('f.id', ids)
  if (search) {
    const p = `%${search}%`
    q.where(function () {
      whereLikeCi(this, db, 'f.filename_download', p)
      whereLikeCi(this, db, 'f.title', p, { or: true })
    })
  }
  if (tag) {
    whereLikeCi(q, db, 'f.tags', `%"${tag.replace(/[%_["]/g, '')}"%`)
  }
  whereNotHelpVideoFile(q, 'f.id')
  const countQ = db('nivaro_files')
  whereNotHelpVideoFile(countQ, 'nivaro_files.id')
  if (viewer && !viewer.isAdmin) {
    const marker = `%"${PRIVATE_TAG}"%`
    const own = viewer.id ?? null
    q.where(function () {
      this.whereNull('f.tags')
      whereLikeCi(this, db, 'f.tags', marker, { or: true, not: true })
      if (own) this.orWhere('f.uploaded_by', own)
    })
    countQ.where(function () {
      this.whereNull('tags')
      whereLikeCi(this, db, 'tags', marker, { or: true, not: true })
      if (own) this.orWhere('uploaded_by', own)
    })
  }
  if (uploadedBy !== undefined) {
    if (uploadedBy) {
      q.where('f.uploaded_by', uploadedBy)
      countQ.where('uploaded_by', uploadedBy)
    } else {
      q.whereRaw('1 = 0')
      countQ.whereRaw('1 = 0')
    }
  }
  if (folder) countQ.where({ folder })
  if (ids && ids.length > 0) countQ.whereIn('id', ids)
  if (search) {
    const p = `%${search}%`
    countQ.where(function () {
      whereLikeCi(this, db, 'filename_download', p)
      whereLikeCi(this, db, 'title', p, { or: true })
    })
  }
  if (tag) {
    whereLikeCi(countQ, db, 'tags', `%"${tag.replace(/[%_["]/g, '')}"%`)
  }
  const [files, [{ count }]] = await Promise.all([q, countQ.count('id as count')])
  // Attachment source badges (#413): how each file arrived, derived — a
  // public-form upload has no user; a static-token identity is an
  // integration; everything else came through the UI.
  const enriched = (files as Array<Record<string, unknown>>).map((f) => {
    let source: 'form' | 'integration' | 'ui' = 'ui'
    if (!f.uploaded_by) source = 'form'
    else if (/@nivaro\.local$|@invalid\.local$/.test(String(f.uploaded_by_email ?? ''))) {
      source = 'integration'
    }
    let tags: string[] = []
    try {
      tags = f.tags ? (JSON.parse(String(f.tags)) as string[]) : []
    } catch {
      tags = []
    }
    return { ...f, source, tags }
  })
  return { data: enriched, total: Number(count) }
}

export async function updateFileMeta(
  id: string,
  patch: {
    title?: string | null
    description?: string | null
    folder?: string | null
    expires_at?: Date | null
    tags?: string[] | null
    filename_download?: string
  },
  userId?: string
): Promise<StoredFile | undefined> {
  const allowed: Record<string, unknown> = {}
  if ('title' in patch) allowed.title = patch.title
  if (patch.filename_download !== undefined) {
    allowed.filename_download = cleanDownloadName(patch.filename_download)
  }
  if ('description' in patch) allowed.description = patch.description
  if ('folder' in patch) allowed.folder = patch.folder
  if ('expires_at' in patch) allowed.expires_at = patch.expires_at
  if ('tags' in patch) {
    const clean = (patch.tags ?? [])
      .map((t) => String(t).trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 20)
    allowed.tags = clean.length > 0 ? JSON.stringify(clean) : null
  }
  if (Object.keys(allowed).length === 0) return getFile(id)

  allowed.modified_by = userId ?? null
  allowed.modified_on = new Date()
  await db('nivaro_files').where({ id }).update(allowed)
  return getFile(id)
}

/** Direction overrides and marks: `‮fdp.txt` renders as `txt.pdf`. */
const BIDI_CONTROL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

/** A download name is a single path segment: no separators, no control or
 *  direction-override characters, never empty — the Content-Disposition header and the local
 *  disk both read it. Throws a 400-shaped error on an unusable name. */
export function cleanDownloadName(raw: string): string {
  const name = Array.from(String(raw ?? ''))
    .filter((ch) => ch !== '/' && ch !== '\\' && ch.charCodeAt(0) >= 0x20 && !BIDI_CONTROL.test(ch))
    .join('')
    .trim()
    .slice(0, 255)
  if (!name || name === '.' || name === '..') {
    throw Object.assign(new Error('File name cannot be empty'), { statusCode: 400 })
  }
  return name
}

/**
 * Replace a file's bytes IN PLACE — same id, so every FK, junction row,
 * attachment chip and share link that names it keeps working; only the
 * stored object (and the download name, when the upload carries a different
 * one) changes. The new object gets a fresh disk key (never overwrite the old
 * key: a CDN or browser cache keyed on it would keep serving stale bytes),
 * the old object and every cached transform are deleted afterwards, and a
 * `missing_at` dead-link verdict is cleared — a re-upload is the documented
 * repair for one.
 */
export async function replaceFileContent(
  id: string,
  buffer: Buffer,
  filename: string,
  claimedType: string,
  userId?: string
): Promise<StoredFile | undefined> {
  // One bare media type, never a list or header text (H1 follow-up).
  const mimeType = normalizeStoredType(claimedType, () => mime.lookup(filename), buffer)
  const existing = await getFile(id)
  if (!existing) return undefined
  // Hub capacity: a replacement may only grow the app's files by what its storage limit allows.
  await assertAppStorageRoom(buffer.length - Number(existing.filesize ?? 0))
  const diskId = ulid().toLowerCase()
  const ext = extname(filename) || (mime.extension(mimeType) ? `.${mime.extension(mimeType)}` : '')
  const diskName = buildDiskName(diskId, ext)
  const activeDriver = await getActiveStorageDriver()
  const provider = activeDriver.name === 'local' ? getStorageProviderName() : activeDriver.name
  await activeDriver.put(diskName, buffer, String(mimeType))

  await db('nivaro_files')
    .where({ id })
    .update({
      storage: provider,
      storage_provider: provider,
      filename_disk: diskName,
      filename_download: cleanDownloadName(filename),
      type: String(mimeType),
      filesize: buffer.length,
      width: null,
      height: null,
      missing_at: null,
      modified_by: userId ?? null,
      modified_on: new Date()
    })

  if (existing.filename_disk && existing.filename_disk !== diskName) {
    await deleteStoredObject(existing.filename_disk).catch(() => null)
  }
  await deleteTransforms(id).catch(() => null)
  const file = await getFile(id)
  if (file) {
    await reportFileEvent('created', {
      slug: getTenantSlug() ?? null,
      fileKey: file.filename_disk,
      filename: file.filename_download,
      mimeType: file.type,
      sizeBytes: file.filesize,
      folder: file.folder ?? null
    })
  }
  return file
}

/** Delete all cached transform renditions for a file. */
export async function deleteTransforms(fileId: string): Promise<void> {
  const storage = getStorage()
  if (!storage.list) return
  // Keys are written under the lower-cased row id; normalise the same way here.
  const keys = await storage
    .list(`transforms/${String(fileId).toLowerCase()}/`)
    .catch(() => [] as string[])
  for (const key of keys) {
    await storage.delete(key).catch(() => null)
  }
}

export async function deleteFile(id: string): Promise<void> {
  const file = await getFile(id)
  if (!file) return
  await db('nivaro_files').where({ id }).delete()
  if (file.filename_disk) {
    // Deletes hit the active driver AND the env/local provider — the object
    // may predate the current storage driver selection.
    await deleteStoredObject(file.filename_disk).catch(() => null)
  }
  await deleteTransforms(id).catch(() => null)

  // Report to gateway (fire-and-forget)
  await reportFileEvent('deleted', {
    slug: getTenantSlug() ?? null,
    fileKey: file.filename_disk
  })
}

/** Report a file serve for bandwidth tracking. Called from the files route
 *  after reading the buffer. Fire-and-forget — never throws. */
export async function reportFileBandwidth(file: StoredFile): Promise<void> {
  await reportFileEvent('bandwidth', {
    slug: getTenantSlug() ?? null,
    bytesTransferred: file.filesize ?? 0,
    requestCount: 1
  })
}

/** Local-disk path of a file (only meaningful for the local provider). On a Hub shared
 *  deployment the path is resolved inside the current app's storage scope. */
export function getFilePath(file: CMSFile): string {
  if (tenantSource() === 'hub') {
    const storage = getStorage() as StorageProviderWithPath
    if (typeof storage.resolveKey === 'function')
      return storage.resolveKey(file.filename_disk ?? '')
    return join(
      config.STORAGE_LOCAL_ROOT,
      appScopedKey(file.filename_disk ?? '', getTenantId() ?? null)
    )
  }
  return join(config.STORAGE_LOCAL_ROOT, file.filename_disk ?? '')
}

type StorageProviderWithPath = ReturnType<typeof getStorage> & {
  resolveKey?: (key: string) => string
}
