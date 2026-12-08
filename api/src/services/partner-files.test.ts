import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * services/partner-files.ts — ctx.partnerHosts.sendFile / storeFile: a stored file out as an
 * attachment with the core serving safety; an upload in through the core files service with a
 * partner account as the uploader.
 */

const h = vi.hoisted(() => ({
  files: new Map<string, Record<string, unknown>>(),
  helpVideo: new Set<string>(),
  users: new Map<string, Record<string, unknown>>(),
  states: {} as Record<string, 'active' | 'pending' | 'disabled' | 'throw'>,
  uploads: [] as Array<{
    user: Record<string, unknown>
    name: string
    type: string
    size: number
    tags?: string[]
  }>
}))

vi.mock('../db/index.js', () => {
  const db = vi.fn(() => {
    let where: Record<string, unknown> = {}
    const c: Record<string, unknown> = {
      where: (w: Record<string, unknown>) => {
        where = w
        return c
      },
      first: async () => {
        const u = h.users.get(String(where.id))
        return u && u.status === where.status ? u : undefined
      }
    }
    return c
  })
  return { db, _staticDb: db, _backgroundDb: null, resolveDb: () => db }
})
vi.mock('./files.js', async (orig) => ({
  ...(await orig<typeof import('./files.js')>()),
  getFile: vi.fn(async (id: string) => h.files.get(id)),
  reportFileBandwidth: vi.fn(async () => undefined),
  uploadFileBuffer: vi.fn(
    async (
      user: Record<string, unknown>,
      buffer: Buffer,
      name: string,
      type: string,
      _folder?: string,
      opts?: { tags?: string[] }
    ) => {
      h.uploads.push({ user, name, type, size: buffer.length, tags: opts?.tags })
      return { id: 'F-NEW', filename_download: name, filesize: buffer.length, type }
    }
  )
}))
vi.mock('./help-video-files.js', () => ({
  isHelpVideoFile: vi.fn(async (id: string) => h.helpVideo.has(id))
}))
vi.mock('./stored-object-stream.js', async (orig) => {
  const real = await orig<typeof import('./stored-object-stream.js')>()
  const bytes = (key: string) =>
    Buffer.from(key.endsWith('.html') ? '<p>hello</p>' : '%PDF-1.7 data')
  return {
    ...real,
    peekStoredObject: vi.fn(async (key: string) => bytes(key)),
    sendStoredObject: vi.fn(async (reply: any, key: string, opts: any) => {
      if (key === 'gone.pdf') throw new Error('missing object')
      const b = bytes(key)
      return real.sendOpenedObject(
        reply,
        { size: b.length, range: null, unsatisfiable: false, stream: Readable.from([b]) } as never,
        opts
      )
    })
  }
})

import {
  registerPartnerAccountCheckForTest,
  resetPartnerAccountsForTest
} from './partner-accounts.js'
import { sendPartnerFile, storePartnerFile } from './partner-files.js'

const PDF_ID = '11111111-1111-4111-8111-111111111111'
const HTML_ID = '22222222-2222-4222-8222-222222222222'
const VIDEO_ID = '33333333-3333-4333-8333-333333333333'
const GONE_ID = '44444444-4444-4444-8444-444444444444'

async function serve(id: string, opts?: { filename?: string }) {
  const app = Fastify({ logger: false })
  app.get('/f', { compress: false } as never, (_req, reply) => sendPartnerFile(reply, id, opts))
  await app.ready()
  const res = await app.inject({ method: 'GET', url: '/f' })
  await app.close()
  return res
}

beforeEach(() => {
  h.files.clear()
  h.helpVideo.clear()
  h.users.clear()
  h.uploads = []
  h.states = { 'U-P': 'active', 'U-PP': 'pending', 'U-D': 'disabled', 'U-X': 'throw' }
  h.files.set(PDF_ID, {
    id: PDF_ID,
    filename_disk: 'a.pdf',
    filename_download: 'Quote sheet.pdf',
    type: 'application/pdf',
    filesize: 13
  })
  h.files.set(HTML_ID, {
    id: HTML_ID,
    filename_disk: 'b.html',
    filename_download: 'page.html',
    type: 'text/html',
    filesize: 13
  })
  h.files.set(VIDEO_ID, { id: VIDEO_ID, filename_disk: 'v.mp4', type: 'video/mp4' })
  h.files.set(GONE_ID, { id: GONE_ID, filename_disk: 'gone.pdf', type: 'application/pdf' })
  h.helpVideo.add(VIDEO_ID)
  for (const id of ['U-P', 'U-PP', 'U-D', 'U-X', 'U-STAFF'])
    h.users.set(id, { id, status: 'active', email: `${id}@x.test` })
  resetPartnerAccountsForTest()
  registerPartnerAccountCheckForTest(async (id) => {
    const s = h.states[id]
    if (s === 'throw') throw new Error('check failed')
    return s ?? null
  })
})

describe('sendPartnerFile', () => {
  it('streams a stored file as an attachment with the core serving headers', async () => {
    const res = await serve(PDF_ID)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/pdf')
    expect(String(res.headers['content-disposition'])).toMatch(
      /^attachment; filename="Quote sheet.pdf"/
    )
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.body).toBe('%PDF-1.7 data')
  })

  it('an HTML file is never shown inline; a caller-given name wins, cleaned', async () => {
    const res = await serve(HTML_ID, { filename: 'Your/reply.html' })
    expect(String(res.headers['content-disposition'])).toMatch(
      /^attachment; filename="Yourreply.html"/
    )
    expect(res.headers['content-type']).toBe('text/html')
    expect(String(res.headers['content-security-policy'] ?? '')).toContain('sandbox')
  })

  it('a help-video file, a missing row or object and a bad id answer 404', async () => {
    for (const id of [VIDEO_ID, GONE_ID, '55555555-5555-4555-8555-555555555555', 'nope']) {
      const res = await serve(id)
      expect(res.statusCode, id).toBe(404)
      expect(res.json()).toEqual({ error: 'Not found' })
    }
  })
})

describe('storePartnerFile', () => {
  const pdf = Buffer.from('%PDF-1.7 a quote')

  it('stores through the core files service with the partner account as uploader', async () => {
    const out = await storePartnerFile(
      { buffer: pdf, filename: 'quote.pdf', mime: 'text/html' },
      'U-P'
    )
    expect(out).toEqual({ id: 'F-NEW', name: 'quote.pdf', size: pdf.length })
    expect(h.uploads).toHaveLength(1)
    expect(h.uploads[0].user.id).toBe('U-P')
    // The claimed type never beats the name and the bytes.
    expect(h.uploads[0].type).toBe('application/pdf')
    // A pending account too (it may be finishing an invite).
    await storePartnerFile({ buffer: pdf, filename: 'q2.pdf' }, 'U-PP')
    expect(h.uploads).toHaveLength(2)
  })

  it('refuses anyone who is not an active or pending partner account', async () => {
    await expect(
      storePartnerFile({ buffer: pdf, filename: 'q.pdf' }, 'U-STAFF')
    ).rejects.toMatchObject({ code: 'NOT_A_PARTNER_ACCOUNT', statusCode: 403 })
    await expect(storePartnerFile({ buffer: pdf, filename: 'q.pdf' }, 'U-D')).rejects.toMatchObject(
      {
        code: 'NOT_A_PARTNER_ACCOUNT'
      }
    )
    await expect(storePartnerFile({ buffer: pdf, filename: 'q.pdf' }, 'U-X')).rejects.toMatchObject(
      {
        code: 'PARTNER_CHECK_FAILED',
        statusCode: 503
      }
    )
    expect(h.uploads).toHaveLength(0)
  })

  it('applies the caller size limit and the core content check', async () => {
    await expect(
      storePartnerFile({ buffer: pdf, filename: 'q.pdf', maxBytes: 4 }, 'U-P')
    ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE', statusCode: 413 })
    await expect(
      storePartnerFile({ buffer: Buffer.from('not a pdf at all'), filename: 'q.pdf' }, 'U-P')
    ).rejects.toMatchObject({ code: 'FILE_REFUSED', statusCode: 400 })
    await expect(
      storePartnerFile({ buffer: Buffer.from([0x4d, 0x5a, 1, 2]), filename: 'q.docx' }, 'U-P')
    ).rejects.toMatchObject({ code: 'FILE_REFUSED' })
    await expect(
      storePartnerFile({ buffer: Buffer.alloc(0), filename: 'q.txt' }, 'U-P')
    ).rejects.toMatchObject({ code: 'FILE_REFUSED' })
    expect(h.uploads).toHaveLength(0)
  })

  // Vendor chat part 2 (milestone 2 review M-4/M-10): a clip's tags ride the one insert and are
  // judged on the type the file is STORED as (cleaned name + bytes), never on the claim.
  it('judges tags on the stored type and stores them in the same insert', async () => {
    const seen: string[] = []
    const out = await storePartnerFile(
      {
        buffer: pdf,
        filename: 'quote.pdf',
        // a generic claim never beats the name and the bytes
        mime: 'text/html',
        tagsFor: async (type) => {
          seen.push(type)
          return ['chat-clip-poster']
        }
      },
      'U-P'
    )
    expect(out.id).toBe('F-NEW')
    expect(seen).toEqual(['application/pdf'])
    expect(h.uploads.at(-1)?.type).toBe('application/pdf')
    expect(h.uploads.at(-1)?.tags).toEqual(['chat-clip-poster'])
  })

  it('a tag list refused for the stored type stores nothing', async () => {
    const before = h.uploads.length
    await expect(
      storePartnerFile(
        { buffer: pdf, filename: 'quote.pdf', mime: 'video/webm', tagsFor: async () => null },
        'U-P'
      )
    ).rejects.toMatchObject({ code: 'FILE_REFUSED', statusCode: 400 })
    expect(h.uploads.length).toBe(before)
  })
})
