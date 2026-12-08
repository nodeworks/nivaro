import { describe, expect, it } from 'vitest'
import { partnerClipTags } from './clip-tags.js'

// Vendor chat part 2 (Task 8): the tags a partner may put on a chat upload.

const P = 'f6000000-0000-4000-8000-000000000006'
const OTHER = 'f7000000-0000-4000-8000-000000000007'
const ctx = {
  userId: 'a0000000-0000-4000-8000-00000000000a',
  type: 'video/webm',
  posterUploadedByCaller: async (id: string) => id === P
}

describe('partnerClipTags', () => {
  it('keeps clip tags and drops anything else', async () => {
    expect(
      await partnerClipTags(['chat-clip', 'duration:42000', 'admin', `poster:${P}`], ctx)
    ).toEqual({ ok: true, tags: ['chat-clip', 'duration:42000', `poster:${P}`] })
    expect(await partnerClipTags(JSON.stringify(['chat-clip', 'private']), ctx)).toEqual({
      ok: true,
      tags: ['chat-clip']
    })
    expect(await partnerClipTags(undefined, ctx)).toEqual({ ok: true, tags: [] })
  })

  it('refuses a poster uploaded by someone else', async () => {
    expect(await partnerClipTags(['chat-clip', `poster:${OTHER}`], ctx)).toEqual({
      ok: false,
      error: 'That screen clip could not be attached'
    })
    // a lookup that throws refuses
    expect(
      await partnerClipTags(['chat-clip', `poster:${P}`], {
        ...ctx,
        posterUploadedByCaller: async () => {
          throw new Error('db')
        }
      })
    ).toMatchObject({ ok: false })
  })

  it('refuses chat-clip on a non-video file and duration over 60 s', async () => {
    expect(await partnerClipTags(['chat-clip'], { ...ctx, type: 'image/png' })).toMatchObject({
      ok: false
    })
    expect(await partnerClipTags(['chat-clip', 'duration:60001'], ctx)).toMatchObject({ ok: false })
    expect(await partnerClipTags(['chat-clip', 'duration:-5'], ctx)).toMatchObject({ ok: false })
    expect(await partnerClipTags(['chat-clip', 'duration:60000'], ctx)).toMatchObject({ ok: true })
  })

  it('a poster image takes chat-clip-poster; a poster or length without a clip is refused', async () => {
    expect(await partnerClipTags(['chat-clip-poster'], { ...ctx, type: 'image/webp' })).toEqual({
      ok: true,
      tags: ['chat-clip-poster']
    })
    expect(await partnerClipTags(['chat-clip-poster'], ctx)).toMatchObject({ ok: false })
    expect(await partnerClipTags([`poster:${P}`], ctx)).toMatchObject({ ok: false })
    expect(await partnerClipTags('not json', ctx)).toMatchObject({ ok: false })
  })
})
