import { posix } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import mime from 'mime-types'
import sharp from 'sharp'
import { db } from '../db/index.js'
import { isForeignKeyViolation } from '../lib/foreign-key-violation.js'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import {
  chatComplianceRead,
  mayChangeFile,
  mayReadFile,
  readableFileIdList
} from '../services/file-access.js'
import {
  ATTACH_MAX_BASE64,
  AttachError,
  type AttachInput,
  attachFileToRecord
} from '../services/file-attach.js'
import { logFileDownload } from '../services/file-downloads.js'
import { startFileProcessing, transformCacheKey } from '../services/file-processing.js'
import {
  STORED_FILE_SECURITY_HEADERS,
  servingNeedsHead,
  storedFileSecurityHeaders,
  storedFileServing
} from '../services/file-serving-safety.js'
import { findOrphanFiles, forgetUnusedFiles, getFileUsage } from '../services/file-usage.js'
import { fileUsageForReader } from '../services/file-usage-visible.js'
import {
  assertUploadContent,
  cleanDownloadName,
  createPresignedFile,
  deleteFile,
  getFile,
  listFiles,
  readFileBuffer,
  replaceFileContent,
  reportFileBandwidth,
  updateFileMeta,
  uploadFile
} from '../services/files.js'
import { helpVideoFileIds, isHelpVideoFile, isUuid } from '../services/help-video-files.js'
import { viewerMaySeeFile } from '../services/private-files.js'
import { announceFileCarriers, recordsCarryingFile } from '../services/related-announce.js'
import { getStorage } from '../services/storage/index.js'
import {
  bustStorageDriverCache,
  normalizeDriverName,
  readStorageSettings,
  readStoredObject,
  testStorageDriver
} from '../services/storage-drivers.js'
import { peekStoredObject, sendStoredObject } from '../services/stored-object-stream.js'

function contentDisposition(filename: string, mode: 'inline' | 'attachment' = 'inline'): string {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_')
  const encoded = encodeURIComponent(filename)
  if (ascii === filename) return `${mode}; filename="${ascii}"`
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

const MAX_DIMENSION = 4000
const TRANSFORM_FORMATS = ['webp', 'jpeg', 'png'] as const
type TransformFormat = (typeof TRANSFORM_FORMATS)[number]
/** A cached transform as the transform route writes it: transforms/<id>/<hash16>.<format>. */
const TRANSFORM_KEY = /^transforms\/([0-9a-fA-F-]{36})\/[0-9a-f]{16}\.(?:webp|jpeg|png)$/

/** The file row, or undefined when there is none OR it belongs to a help
 *  video. Help-video files are served only through the ticketed help-video
 *  media routes (they re-check role and visibility), so here they answer the
 *  same 404 as an unknown file, to everyone. The check uses the row's own id,
 *  never the caller's string. */
async function servableFile(id: string, req: FastifyRequest) {
  const file = await getFile(id)
  if (!file || (await isHelpVideoFile(String(file.id)))) return undefined
  // A render or export made from records is private to whoever made it (and administrators):
  // anyone else gets the same 404 as an unknown file.
  if (!viewerMaySeeFile(file, { id: req.user?.id, isAdmin: req.isAdmin })) return undefined
  // The logged chat compliance view (?chat_message=<id>, administrators only):
  // an attachment of the message being read, DMs included — every fetch logged.
  // A missing or mismatched message falls back to the normal rule below, which
  // keeps an admin out of DMs and private channels they are not in.
  const via = (req.query as { chat_message?: string } | undefined)?.chat_message
  if (via && req.isAdmin && (await chatComplianceRead(file, via, req))) return file
  // A record's attachment reads only for someone who can open one of its records.
  if (!(await mayReadFile(file, req))) return undefined
  return file
}

/** The ids (of those given) the caller may read, lower-cased; exact uuids only. */
function readableIds(ids: string[], req: FastifyRequest): Promise<Set<string>> {
  return readableFileIdList(ids.filter(isUuid), req)
}

export async function filesRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/', async (req, reply) => {
    const q = req.query as {
      folder?: string
      limit?: string
      offset?: string
      search?: string
      filter?: string
      tag?: string
    }
    // Support the items-style `filter={"id":{"_in":[...]}}` shape the shared
    // file fields send to batch-resolve metadata for a known id set.
    let ids: string[] | undefined
    if (q.filter) {
      try {
        const parsed = JSON.parse(q.filter) as { id?: { _in?: unknown[]; _eq?: unknown } }
        if (Array.isArray(parsed?.id?._in)) ids = parsed.id._in.map(String)
        else if (parsed?.id?._eq != null) ids = [String(parsed.id._eq)]
      } catch {
        /* malformed filter — ignore */
      }
    }
    // Non-admins list their own uploads; an id lookup answers only the files
    // they may read (a record's attachments follow the record).
    if (ids && !req.isAdmin) {
      const readable = await readableIds(ids, req)
      ids = ids.filter((id) => readable.has(id.toLowerCase()))
      if (ids.length === 0) return reply.send({ data: [], total: 0 })
    }
    const result = await listFiles({
      folder: q.folder,
      limit: Number(q.limit ?? 50),
      offset: Number(q.offset ?? 0),
      search: q.search,
      ids,
      tag: q.tag,
      viewer: { id: req.user?.id, isAdmin: !!req.isAdmin },
      ...(!ids && !req.isAdmin ? { uploadedBy: req.user?.id ?? '' } : {})
    })
    return reply.send(result)
  })

  /** Batch dead-link check for whatever the user is looking at: stats each
   *  file against the storage provider NOW, persists the verdict on the row
   *  (missing_at set/cleared), and returns it. Cap 100 per call. */
  app.post('/verify', async (req, reply) => {
    const body = req.body as { ids?: unknown[] }
    const ids = (Array.isArray(body?.ids) ? body.ids : []).map(String).slice(0, 100)
    if (ids.length === 0) return reply.code(400).send({ error: 'ids[] is required' })
    const { verifyFiles } = await import('../services/file-integrity.js')
    // Exact uuids only (SQL Server would match '<uuid>xyz' to '<uuid>'), and a
    // help-video file gets no verdict, exactly like an unknown id. The check
    // runs on the ids of the rows actually found.
    const readable = await readableIds(ids, req)
    const found = await verifyFiles(ids.filter((id) => readable.has(id.toLowerCase())))
    const hidden = await helpVideoFileIds(found.map((v) => v.id))
    const verdicts = found.filter((v) => !hidden.has(String(v.id).toUpperCase()))
    return reply.send({
      data: Object.fromEntries(verdicts.map((v) => [v.id, { missing: v.missing }]))
    })
  })

  app.post('/upload', async (req, reply) => {
    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'No file provided' })
    const folder = (req.query as Record<string, string>).folder
    let file: Awaited<ReturnType<typeof uploadFile>>
    try {
      file = await uploadFile(req.user!, multipart, folder)
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 400)
        return reply.code(400).send({ error: (err as Error).message })
      throw err
    }
    await logActivity({
      action: 'create',
      collection: 'nivaro_files',
      item: String(file.id),
      user: req.user?.id,
      req
    })
    // Thumbnail / text extraction in the background; the chip shows "Processing…" meanwhile.
    startFileProcessing(file)
    return reply.code(201).send({ data: file })
  })

  /**
   * POST /files/attach (#3212, the MCP attach_file tool) — {collection, item, field?, filename,
   * content_base64, type?, replace?}: upload a base64 file and link it to a record's file field
   * through the items service as the caller (services/file-attach.ts). 10 MB decoded at most.
   */
  app.post('/attach', { bodyLimit: ATTACH_MAX_BASE64 + 64 * 1024 }, async (req, reply) => {
    try {
      const data = await attachFileToRecord(req, (req.body ?? {}) as AttachInput)
      return reply.code(201).send({ data })
    } catch (err) {
      if (err instanceof AttachError)
        return reply
          .code(err.statusCode)
          .send({ error: err.message, ...(err.code ? { code: err.code } : {}) })
      const e = err as { statusCode?: number; message?: string; code?: string }
      if (e?.statusCode && e.statusCode < 500)
        return reply
          .code(e.statusCode)
          .send({ error: e.message ?? 'Refused', ...(e.code ? { code: e.code } : {}) })
      throw err
    }
  })

  // Presigned direct upload (s3/azure providers only). Creates the file record
  // and returns a presigned PUT url the client uploads the bytes to.
  app.post('/presign', { preHandler: requireAdmin }, async (req, reply) => {
    const body = (req.body ?? {}) as { filename?: string; type?: string; folder?: string }
    if (!body.filename) return reply.code(400).send({ error: 'filename is required' })
    try {
      const { file, uploadUrl } = await createPresignedFile(req.user!, {
        filename: body.filename,
        type: body.type,
        folder: body.folder
      })
      await logActivity({
        action: 'create',
        collection: 'nivaro_files',
        item: String(file.id),
        user: req.user?.id,
        req
      })
      return reply.code(201).send({ data: file, upload_url: uploadUrl })
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500
      if (status === 400) return reply.code(400).send({ error: (err as Error).message })
      throw err
    }
  })

  // ─── Storage driver config (#527) ──────────────────────────────────────────
  // Settings for where NEW uploads land (local disk / S3-compatible / Azure
  // Blob). Lives here rather than the settings PATCH so secrets get the
  // masked-resubmit-preserves treatment and saves bust the driver cache.

  const STORAGE_MASK = '••••••'
  const STORAGE_SECRET_KEYS = new Set(['secret_access_key', 'account_key'])

  function maskStorageConfig(cfg: Record<string, unknown> | null): Record<string, unknown> | null {
    if (!cfg) return null
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(cfg)) {
      out[k] = STORAGE_SECRET_KEYS.has(k) && v ? STORAGE_MASK : v
    }
    return out
  }

  app.get('/storage-config', { preHandler: requireAdmin }, async (_req, reply) => {
    const { driver, config } = await readStorageSettings()
    return reply.send({ data: { driver, config: maskStorageConfig(config) } })
  })

  app.put('/storage-config', { preHandler: requireAdmin }, async (req, reply) => {
    const body = (req.body ?? {}) as { driver?: string; config?: Record<string, unknown> | null }
    const driver = normalizeDriverName(body.driver)
    if (body.driver && !['local', 's3', 'azure-blob', 'azure'].includes(String(body.driver))) {
      return reply.code(400).send({ error: 'driver must be local, s3 or azure-blob' })
    }

    // Masked-resubmit-preserves: a secret field carrying the mask keeps the
    // stored value (external-apis precedent).
    const { config: stored } = await readStorageSettings()
    let config: Record<string, unknown> | null = null
    if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
      config = {}
      for (const [k, v] of Object.entries(body.config)) {
        if (STORAGE_SECRET_KEYS.has(k) && v === STORAGE_MASK) {
          config[k] = stored?.[k] ?? null
        } else {
          config[k] = v
        }
      }
    }

    await db('nivaro_settings')
      .where({ id: 1 })
      .update({
        storage_driver: driver,
        storage_config: config ? JSON.stringify(config) : null
      })
    bustStorageDriverCache()
    await logActivity({
      action: 'storage-config-update',
      user: req.user?.id,
      collection: 'nivaro_settings',
      item: '1',
      comment: `storage driver → ${driver}`,
      req
    })
    return reply.send({ data: { driver, config: maskStorageConfig(config) } })
  })

  /** Probe write+read+delete against a candidate config (body) or, with no
   *  body, the currently saved one. Returns {ok} / {ok:false, error} — never
   *  a 500 for a bad bucket. */
  app.post('/storage-test', { preHandler: requireAdmin }, async (req, reply) => {
    const body = (req.body ?? {}) as { driver?: string; config?: Record<string, unknown> | null }
    let driver = normalizeDriverName(body.driver)
    let config = body.config ?? null
    const { driver: storedDriver, config: storedConfig } = await readStorageSettings()
    if (!body.driver) {
      driver = storedDriver
      config = storedConfig
    } else if (config) {
      // Fill masked secrets from the stored config so "Test connection" works
      // without retyping the secret.
      const merged: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(config)) {
        merged[k] =
          STORAGE_SECRET_KEYS.has(k) && v === STORAGE_MASK ? (storedConfig?.[k] ?? null) : v
      }
      config = merged
    }
    const result = await testStorageDriver(driver, config)
    return reply.send({ data: result })
  })

  // Where is this file referenced? FK-driven scan — see services/file-usage.ts
  app.get('/:id/usage', async (req, reply) => {
    const { id } = req.params as { id: string }
    const file = await servableFile(id, req)
    if (!file) return reply.code(404).send({ error: 'Not found' })
    // Only the sites (collection, field, visible rows) the caller may see.
    const usage = await fileUsageForReader(req, id, await getFileUsage(id))
    return reply.send({ data: usage })
  })

  // Files referenced by nothing — deletion candidates (admin only)
  // File usage counts (#200): "used on N records" per file, batched for the
  // browser's visible page (FK-driven, same scan as single-file usage).
  app.post('/usage/counts', async (req, reply) => {
    const ids = (
      Array.isArray((req.body as { ids?: unknown[] })?.ids)
        ? (req.body as { ids: unknown[] }).ids
        : []
    )
      .map(String)
      .slice(0, 100)
    if (ids.length === 0) return reply.code(400).send({ error: 'ids[] is required' })
    const { getFileRefColumns } = await import('../services/file-usage.js')
    const refs = await getFileRefColumns()
    const counts = new Map<string, number>(ids.map((id) => [id, 0]))
    // Only exact uuids are looked up (SQL Server would match '<uuid>xyz' to
    // '<uuid>'); anything else reads as unknown: zero.
    const readable = await readableIds(ids, req)
    const exact = ids.filter((id) => readable.has(id.toLowerCase()))
    const found: Array<[string, number]> = []
    for (const ref of exact.length ? refs : []) {
      try {
        const rows = (await db(ref.table)
          .whereIn(ref.column, exact)
          .select(ref.column)
          .count({ n: '*' })
          .groupBy(ref.column)) as Array<Record<string, unknown>>
        for (const r of rows) found.push([String(r[ref.column]), Number(r.n ?? 0)])
      } catch {
        /* one surface contributes zero */
      }
    }
    // A help-video file reads as unknown: zero uses, like an id with no row.
    // Checked on the stored ids actually counted.
    const hidden = await helpVideoFileIds(found.map(([key]) => key))
    for (const [key, n] of found) {
      if (hidden.has(key.toUpperCase())) continue
      counts.set(key, (counts.get(key) ?? 0) + n)
    }
    return reply.send({ data: Object.fromEntries(counts) })
  })

  // #1288 — what carried each of a record's files: the addendum that attached
  // it, the push whose payload named it, the email it rode, the layout that
  // generated it. Gated on reading the record (RBAC / row filter / scopes)
  // through readOne; the file ids are what the form already shows.
  app.post('/usage/on-record', async (req, reply) => {
    const body = (req.body ?? {}) as { collection?: unknown; item?: unknown; file_ids?: unknown }
    const collection = typeof body.collection === 'string' ? body.collection : ''
    const item = body.item != null ? String(body.item) : ''
    const ids = (Array.isArray(body.file_ids) ? body.file_ids : [])
      .map(String)
      .filter(Boolean)
      .slice(0, 200)
    if (!collection || !item || ids.length === 0) {
      return reply.code(400).send({ error: 'collection, item and file_ids[] are required' })
    }
    if (/^(nivaro|directus)_/i.test(collection)) {
      return reply.code(400).send({ error: 'Business collections only' })
    }
    try {
      const { readOne } = await import('../services/items.js')
      // readOne answers NULL (no throw) for a row the caller cannot see.
      if (!(await readOne(req.user!, collection, item, req.workspaceId ?? undefined, ['id']))) {
        return reply.code(404).send({ error: 'Not found' })
      }
    } catch {
      return reply.code(404).send({ error: 'Not found' })
    }
    const { fileUsageOnRecord, fileIdsAttachedTo } = await import('../services/file-usage.js')
    // Only files the record itself carries may be looked up — anything else
    // would let a reader probe whether an arbitrary file rode a push or email.
    const attached = await fileIdsAttachedTo(collection, item)
    const allowed = ids.filter((id) => attached.has(id.toLowerCase()))
    const data = allowed.length > 0 ? await fileUsageOnRecord(collection, item, allowed) : {}
    return reply.send({ data })
  })

  app.get('/usage/orphans', { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as { limit?: string; offset?: string }
    try {
      const result = await findOrphanFiles({
        limit: Math.min(200, Number(q.limit ?? 50) || 50),
        offset: Number(q.offset ?? 0)
      })
      return reply.send(result)
    } catch (err) {
      req.log.warn({ err }, 'unused-file scan failed')
      return reply
        .code(503)
        .send({ error: 'Could not check every place a file can be used. Try again shortly.' })
    }
  })

  // #38 — bulk-delete the unused files, admin only, capped per call so a
  // huge backlog is worked through in visible chunks. Always rescans with the
  // full reference check (findOrphanFiles) — never the cached list — and
  // deletes nothing when any reference source cannot be read.
  app.delete('/usage/orphans', { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as { limit?: string }
    const limit = Math.min(500, Math.max(1, Number(q.limit ?? 200) || 200))
    let found: Awaited<ReturnType<typeof findOrphanFiles>>
    try {
      found = await findOrphanFiles({ limit, offset: 0, fresh: true })
    } catch (err) {
      req.log.warn({ err }, 'unused-file scan failed; nothing deleted')
      return reply.code(503).send({
        error: 'Could not check every place a file can be used, so nothing was deleted.'
      })
    }
    let deleted = 0
    let failed = 0
    for (const f of found.data) {
      try {
        await deleteFile(String(f.id))
        deleted++
      } catch {
        failed++
      }
    }
    forgetUnusedFiles()
    await logActivity({
      action: 'files-orphans-purge',
      user: req.user?.id,
      collection: 'nivaro_files',
      comment: `${deleted} unused file(s) deleted${failed ? `, ${failed} failed` : ''}`,
      req
    })
    return reply.send({
      data: { deleted, failed, remaining: Math.max(0, found.total - deleted) }
    })
  })

  app.get('/:id/meta', async (req, reply) => {
    const { id } = req.params as { id: string }
    const file = await servableFile(id, req)
    if (!file) return reply.code(404).send({ error: 'Not found' })
    const url = file.filename_disk ? await getStorage().getUrl(file.filename_disk) : null
    return reply.send({ data: { ...file, url } })
  })

  // Raw object access by storage key (used by the local provider's getUrl()).
  // An allow-list: a key is served only when it is a cached transform of a
  // servable file, or names a servable nivaro_files row, and then the bytes
  // read are that ROW's stored key, never the caller's spelling of it. So no
  // case, Unicode, encoding or driver key-mapping variant can reach a
  // help-video object (or any object without a row) through here.
  app.get('/raw/*', { compress: false }, async (req, reply) => {
    const key = (req.params as Record<string, string>)['*']
    if (!key || key.includes('..')) return reply.code(400).send({ error: 'Invalid key' })
    if (posix.normalize(key) !== key || /^[/\\]|[\\]|\/$|^\s|\s$/.test(key)) {
      return reply.code(404).send({ error: 'Not found' })
    }
    let storageKey: string
    // The row whose bytes go out (not a cached transform): logged like GET /files/:id (#3234).
    let logged: Awaited<ReturnType<typeof servableFile>> | undefined
    const transform = TRANSFORM_KEY.exec(key)
    if (transform) {
      if (!(await servableFile(transform[1], req)))
        return reply.code(404).send({ error: 'Not found' })
      storageKey = key
    } else {
      const row = (await db('nivaro_files').where('filename_disk', key).first('id')) as
        | { id: unknown }
        | undefined
      const file = row ? await servableFile(String(row.id), req) : undefined
      if (!file?.filename_disk) return reply.code(404).send({ error: 'Not found' })
      storageKey = file.filename_disk
      logged = file
    }
    try {
      // Through the one stored-object read: active driver, env provider, and after an
      // environment refresh the source's copy (FILES_FALLBACK_DIR / FILES_FALLBACK_URL).
      const buffer = await readStoredObject(storageKey)
      // Inline only for types that run nothing; HTML/SVG/XML and unknown types
      // download (H1), and the browser keeps the declared type (nosniff).
      const serving = storedFileServing(
        mime.lookup(storageKey) || 'application/octet-stream',
        'inline',
        {
          filename: storageKey,
          head: buffer.subarray(0, 1024)
        }
      )
      if (logged) void logFileDownload(app, req, logged)
      return reply
        .headers(storedFileSecurityHeaders(serving.contentType, serving.mode))
        .header('Content-Type', serving.contentType)
        .header('Content-Disposition', serving.mode)
        .send(buffer)
    } catch {
      return reply.code(404).send({ error: 'Not found' })
    }
  })

  // On-the-fly image transformations, cached back into storage.
  app.get('/:id/transform', { compress: false }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as { w?: string; h?: string; fit?: string; format?: string; q?: string }

    const file = await servableFile(id, req)
    if (!file || !file.filename_disk) return reply.code(404).send({ error: 'Not found' })
    if (!file.type?.startsWith('image/')) {
      return reply.code(400).send({ error: 'Transformations are only supported for images' })
    }
    reply.headers(STORED_FILE_SECURITY_HEADERS)

    const width = q.w ? Math.min(Math.max(1, Number(q.w) || 0), MAX_DIMENSION) : undefined
    const height = q.h ? Math.min(Math.max(1, Number(q.h) || 0), MAX_DIMENSION) : undefined
    const fit: 'cover' | 'contain' = q.fit === 'contain' ? 'contain' : 'cover'
    const format: TransformFormat = TRANSFORM_FORMATS.includes(q.format as TransformFormat)
      ? (q.format as TransformFormat)
      : 'webp'
    const quality = q.q ? Math.min(Math.max(1, Number(q.q) || 80), 100) : 80

    if ((q.w && !width) || (q.h && !height)) {
      return reply.code(400).send({ error: 'Invalid dimensions' })
    }

    // Built from the resolved row only: the caller's string may carry path segments the
    // database ignores when matching (SQL Server reads "<id>/../<other>" as "<id>"). The same
    // key the upload processor fills for the chip thumbnail (services/file-processing.ts).
    const cacheKey = transformCacheKey(String(file.id), { width, height, fit, format, quality })
    const contentType = `image/${format}`
    const storage = getStorage()

    // The image headers go on only with the image: a JSON refusal sent after an image
    // Content-Type failed with "Attempted to send payload of invalid type 'object'" (a stored
    // file missing from disk, 2026-11-16) instead of answering 404.
    const sendImage = (body: Buffer) =>
      reply
        .header('Content-Type', contentType)
        // private: a transform of an access-checked file must never sit in a
        // shared cache that answers the next person without the check.
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .send(body)

    const cached = await storage.get(cacheKey).catch(() => null)
    if (cached) return sendImage(cached)

    const original = await readFileBuffer(file).catch(() => null)
    if (!original) return reply.code(404).send({ error: 'Stored object not found' })

    let transformed: Buffer
    try {
      let pipeline = sharp(original)
      if (width || height) pipeline = pipeline.resize({ width, height, fit })
      if (format === 'webp') pipeline = pipeline.webp({ quality })
      else if (format === 'jpeg') pipeline = pipeline.jpeg({ quality })
      else pipeline = pipeline.png()
      transformed = await pipeline.toBuffer()
    } catch {
      return reply.code(422).send({ error: 'This image could not be read' })
    }
    await storage.put(cacheKey, transformed, contentType).catch(() => null)
    return sendImage(transformed)
  })

  app.get('/:id', { compress: false }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const q = req.query as { download?: string }
    const file = await servableFile(id, req)
    if (!file || !file.filename_disk) return reply.code(404).send({ error: 'Not found' })
    // Report bandwidth usage to gateway (fire-and-forget)
    reportFileBandwidth(file).catch(() => {})
    const requested = q.download === '1' || q.download === 'true' ? 'attachment' : 'inline'
    // The stored type is whatever the uploader's browser claimed: only types
    // that run nothing are shown inline; HTML/SVG/XML and anything unknown
    // download (H1). sendStoredObject adds nosniff + the sandboxing CSP.
    // A text type over a binary name (.xlsm stored as text/plain) or binary
    // bytes downloads with the real type (army 11); the head is read only when
    // the name alone cannot tell.
    const storedType =
      file.type || mime.lookup(file.filename_download ?? '') || 'application/octet-stream'
    const head = servingNeedsHead(storedType, file.filename_download)
      ? await peekStoredObject(file.filename_disk)
      : null
    const serving = storedFileServing(storedType, requested, {
      filename: file.filename_download,
      head
    })
    try {
      const sent = await sendStoredObject(reply, file.filename_disk, {
        rangeHeader: req.headers.range,
        contentType: serving.contentType,
        disposition: contentDisposition(file.filename_download ?? 'file', serving.mode)
      })
      // #3234: who downloaded what, on the record's history (never awaited).
      void logFileDownload(app, req, file)
      return sent
    } catch {
      return reply.code(404).send({ error: 'Stored object not found' })
    }
  })

  app.patch('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as {
      title?: string | null
      description?: string | null
      folder?: string | null
      expires_at?: string | null
      tags?: string[] | null
      filename_download?: string
    }

    const existing = await servableFile(id, req)
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    const verdict = await mayChangeFile(existing, req)
    if (!verdict.ok) return reply.code(403).send({ error: verdict.message, code: verdict.code })

    const patch: Parameters<typeof updateFileMeta>[1] = {}
    if ('title' in body) patch.title = body.title
    if (typeof body.filename_download === 'string') {
      try {
        patch.filename_download = cleanDownloadName(body.filename_download)
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message })
      }
    }
    if ('description' in body) patch.description = body.description
    if ('folder' in body) patch.folder = body.folder
    if ('tags' in body) {
      // A clip's `poster:<id>` tag makes that file read with the clip: only a
      // poster the writer uploaded themselves (admins pass).
      const posters = (Array.isArray(body.tags) ? body.tags : [])
        .map(String)
        .filter((t) => t.startsWith('poster:'))
        .map((t) => t.slice(7))
      if (posters.length > 0 && !req.isAdmin) {
        const own = (await db('nivaro_files')
          .whereIn('id', posters.filter(isUuid))
          .where('uploaded_by', req.user!.id)
          .select('id')) as Array<{ id: unknown }>
        if (own.length !== new Set(posters.map((p) => p.toLowerCase())).size)
          return reply
            .code(400)
            .send({ error: 'A poster must be a file you uploaded', code: 'FILE_NOT_READABLE' })
      }
      patch.tags = body.tags
    }
    if ('expires_at' in body) {
      if (!body.expires_at) {
        patch.expires_at = null
      } else {
        const date = new Date(body.expires_at)
        if (Number.isNaN(date.getTime())) {
          return reply.code(400).send({ error: 'Invalid expires_at date' })
        }
        patch.expires_at = date
      }
    }

    const file = await updateFileMeta(String(existing.id), patch, req.user?.id)
    await logActivity({
      action: 'update',
      collection: 'nivaro_files',
      item: id,
      user: req.user?.id,
      req
    })
    // Realtime 3: open records carrying the file show its new name (`$files`, ids only).
    void recordsCarryingFile(String(existing.id)).then(announceFileCarriers)
    return reply.send({ data: file })
  })

  /** Re-upload: swap the bytes behind an existing file id (see
   *  replaceFileContent). Multipart, one part named `file`. */
  app.post('/:id/replace', async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await servableFile(id, req)
    if (!existing) return reply.code(404).send({ error: 'Not found' })
    const verdict = await mayChangeFile(existing, req)
    if (!verdict.ok) return reply.code(403).send({ error: verdict.message, code: verdict.code })
    const multipart = await req.file()
    if (!multipart) return reply.code(400).send({ error: 'No file provided' })
    const buffer = await multipart.toBuffer()
    const mimeType =
      multipart.mimetype || mime.lookup(multipart.filename) || 'application/octet-stream'
    try {
      assertUploadContent(buffer, multipart.filename, String(mimeType))
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message })
    }
    const file = await replaceFileContent(
      String(existing.id),
      buffer,
      multipart.filename,
      String(mimeType),
      req.user?.id
    )
    await logActivity({
      action: 'file-replace',
      collection: 'nivaro_files',
      item: id,
      user: req.user?.id,
      comment: `${existing.filename_download} → ${multipart.filename} (${buffer.length} bytes)`,
      req
    })
    void recordsCarryingFile(String(existing.id)).then(announceFileCarriers)
    return reply.send({ data: file })
  })

  app.delete('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    // Unknown and help-video files answer the same 404 (a help-video file is
    // never deleted here; purging a video removes its files).
    const file = await servableFile(id, req)
    if (!file) return reply.code(404).send({ error: 'Not found' })
    const verdict = await mayChangeFile(file, req)
    if (!verdict.ok) return reply.code(403).send({ error: verdict.message, code: verdict.code })
    // Who carried it, read before it goes: their open Files panels show it as removed.
    const carriers = await recordsCarryingFile(String(file.id))
    try {
      await deleteFile(String(file.id))
    } catch (err) {
      // A row the caller cannot see still points at the file (an extension's held material, a
      // vendor return): a clear refusal, not a 500. The stored object is untouched (the row
      // delete runs first).
      if (!isForeignKeyViolation(err)) throw err
      return reply.code(409).send({
        error: 'This file is still kept by another record, so it cannot be deleted.',
        code: 'FILE_IN_USE'
      })
    }
    announceFileCarriers(carriers)
    await logActivity({
      action: 'delete',
      collection: 'nivaro_files',
      item: id,
      user: req.user?.id,
      req
    })
    return reply.code(204).send()
  })
}
