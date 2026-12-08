import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Vendor chat part 2 (Task 8): a vendor's screen clip poster is never attached to the message
// (only the clip is, like staff clips): it reads WITH its clip through the clip's `poster:` tag —
// for staff members of the room (core file access) and for vendor members (partner chat file
// rule) — and only when the clip's uploader also uploaded the poster.

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (holder.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = holder.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

const outside = await import('../../../services/chat-outside.js')
const chat = await import('../../../services/chat.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')
const { partnerChatFilesRefused } = await import('../../../services/partner/chat-files.js')
const { fileAttributions, forgetFileAttributions } = await import(
  '../../../services/file-attribution.js'
)
const { attributionCounts } = await import('../../../services/file-access.js')

const CLIP = 'f6000000-0000-4000-8000-000000000021'
const POSTER = 'f6000000-0000-4000-8000-000000000022'
const OTHERS_POSTER = 'f6000000-0000-4000-8000-000000000023'
const CLIP2 = 'f6000000-0000-4000-8000-000000000024'

let d: Knex
const opened: Knex[] = []
let room = ''
beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  chat.clearChatCaches()
  forgetFileAttributions()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? [fx.STAFF] : []))
  if (!(await d.schema.hasColumn('nivaro_files', 'tags')))
    await d.schema.alterTable('nivaro_files', (t) => {
      t.text('tags')
    })
  if (!(await d.schema.hasColumn('nivaro_files', 'uploaded_by')))
    await d.schema.alterTable('nivaro_files', (t) => {
      t.uuid('uploaded_by')
    })
  room = (
    await outside.createOutsideRoom({
      orgId: fx.ORG_A,
      kind: 'outside_group',
      name: 'Roof',
      memberIds: [fx.USER_A, fx.USER_A3, fx.STAFF],
      createdBy: fx.STAFF
    })
  ).room
  const at = new Date()
  await d('nivaro_files').insert([
    {
      id: POSTER,
      type: 'image/webp',
      uploaded_by: fx.USER_A,
      uploaded_on: at,
      tags: '["chat-clip-poster"]'
    },
    { id: OTHERS_POSTER, type: 'image/webp', uploaded_by: fx.USER_A3, uploaded_on: at },
    {
      id: CLIP,
      type: 'video/webm',
      uploaded_by: fx.USER_A,
      uploaded_on: at,
      tags: JSON.stringify(['chat-clip', 'duration:4000', `poster:${POSTER}`])
    },
    {
      id: CLIP2,
      type: 'video/webm',
      uploaded_by: fx.USER_A,
      uploaded_on: at,
      // a poster tag naming someone else's file (written around the upload check)
      tags: JSON.stringify(['chat-clip', `poster:${OTHERS_POSTER}`])
    }
  ])
  await d('chat_messages').insert({
    room,
    message: '',
    sender: fx.USER_A,
    sender_name: 'Ann Acme',
    attachments: JSON.stringify([CLIP, CLIP2])
  })
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

describe('a vendor screen clip poster', () => {
  it('reads for another vendor member of the room, never for another organisation', async () => {
    expect(await partnerChatFilesRefused(fx.asUser(fx.USER_A3), [POSTER, CLIP])).toEqual([])
    expect(await partnerChatFilesRefused(fx.asUser(fx.USER_B), [POSTER])).toEqual([POSTER])
  })

  it('never reads through a clip whose uploader did not upload the poster', async () => {
    expect(await partnerChatFilesRefused(fx.asUser(fx.USER_A), [OTHERS_POSTER])).toEqual([
      OTHERS_POSTER
    ])
  })

  it('is attributed to its clip for staff, and that use counts (uploader of both)', async () => {
    const uses = await fileAttributions([{ id: POSTER, uploaded_on: new Date() }])
    const list = uses.get(POSTER.toUpperCase()) ?? []
    expect(list).toContainEqual(expect.objectContaining({ kind: 'poster', of: CLIP }))
    const poster = list.find((a) => a.kind === 'poster')!
    expect(attributionCounts(poster, fx.USER_A, new Set())).toBe(true)
    // the clip itself is the room's (staff members read it as a chat file)
    const clipUses = await fileAttributions([{ id: CLIP, uploaded_on: new Date() }])
    expect(clipUses.get(CLIP.toUpperCase())).toContainEqual(
      expect.objectContaining({ kind: 'room', room })
    )
    // someone else's poster named by the clip never counts
    const other = (await fileAttributions([{ id: OTHERS_POSTER, uploaded_on: new Date() }])).get(
      OTHERS_POSTER.toUpperCase()
    )
    const tagged = other?.find((a) => a.kind === 'poster')
    expect(tagged && attributionCounts(tagged, fx.USER_A3, new Set())).toBe(false)
  })
})
