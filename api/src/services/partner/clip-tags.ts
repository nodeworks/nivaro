/**
 * Screen clips in vendor chat (vendor chat part 2, Task 8): the tags a partner may put on a chat
 * upload. A clip is an ordinary chat attachment; its tags only tie the pieces together the way
 * staff clips do (packages/shared ScreenClip.tsx clipTags): `chat-clip`, `duration:<ms>`,
 * `poster:<file id>` on the clip, `chat-clip-poster` on the poster image. Anything else is dropped.
 * A `poster:` tag makes that file read WITH the clip (services/file-attribution.ts), so it must
 * name an image the caller uploaded themselves — never someone else's file.
 */

export const CLIP_TAG = 'chat-clip'
export const CLIP_POSTER_TAG = 'chat-clip-poster'
/** Longest clip a partner may tag (a minute, as the clip recorder stops there). */
export const CLIP_MAX_MS = 60_000
export const CLIP_REFUSED = 'That screen clip could not be attached'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Raw tags from a multipart field: a JSON array of strings, or already an array. */
function listOf(raw: unknown): unknown[] | null {
  if (raw == null || raw === '') return []
  if (Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.length > 2000) return null
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

export async function partnerClipTags(
  raw: unknown,
  ctx: {
    userId: string
    /** The file's stored type (judged from its name and bytes, never the claim). */
    type: string
    /** Is `id` an image file this caller uploaded? A lookup that fails must answer false. */
    posterUploadedByCaller(id: string): Promise<boolean>
  }
): Promise<{ ok: true; tags: string[] } | { ok: false; error: string }> {
  const list = listOf(raw)
  if (list === null || list.length > 20) return { ok: false, error: CLIP_REFUSED }
  const tags: string[] = []
  const type = String(ctx.type ?? '').toLowerCase()
  for (const t of list) {
    if (typeof t !== 'string') continue
    let keep: string | null = null
    if (t === CLIP_TAG) {
      if (!type.startsWith('video/')) return { ok: false, error: CLIP_REFUSED }
      keep = t
    } else if (t === CLIP_POSTER_TAG) {
      if (!type.startsWith('image/')) return { ok: false, error: CLIP_REFUSED }
      keep = t
    } else if (t.startsWith('duration:')) {
      const ms = t.slice(9)
      if (!/^\d{1,6}$/.test(ms) || Number(ms) > CLIP_MAX_MS)
        return { ok: false, error: CLIP_REFUSED }
      keep = `duration:${Number(ms)}`
    } else if (t.startsWith('poster:')) {
      const id = t.slice(7)
      if (!UUID_RE.test(id)) return { ok: false, error: CLIP_REFUSED }
      if (!(await ctx.posterUploadedByCaller(id).catch(() => false)))
        return { ok: false, error: CLIP_REFUSED }
      keep = `poster:${id.toLowerCase()}`
    }
    if (keep && !tags.includes(keep)) tags.push(keep)
  }
  // A poster or a length belongs to a clip only.
  if (
    !tags.includes(CLIP_TAG) &&
    tags.some((x) => x.startsWith('poster:') || x.startsWith('duration:'))
  )
    return { ok: false, error: CLIP_REFUSED }
  return { ok: true, tags }
}
