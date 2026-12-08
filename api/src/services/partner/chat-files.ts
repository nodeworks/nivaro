import { db } from '../../db/index.js'
import type { User } from '../../types.js'

/**
 * Partner chat files: a partner person reads a chat file only because a message in an outside
 * room they may see carries it (file attribution, services/file-attribution.ts) — never by id
 * alone. Attaching also allows the person's own fresh upload (POST /api/partner/chat/files), so
 * a file can be sent before any message carries it. A screen clip's poster reads with its clip
 * (the clip's `poster:` tag, set by the uploader of both). A lookup that fails reads as "no".
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OUTSIDE_ROOM_RE = /^ch:out-[0-9a-f]{12}$/

/** Of `ids`, the files `user` may NOT use (attach: `ownUploads`, or download). */
export async function partnerChatFilesRefused(
  user: User,
  ids: string[],
  opts: { ownUploads?: boolean } = {}
): Promise<string[]> {
  return chatFilesRefusedAt(user, ids, opts, 0)
}

async function chatFilesRefusedAt(
  user: User,
  ids: string[],
  opts: { ownUploads?: boolean },
  depth: number
): Promise<string[]> {
  const asked = [...new Set(ids.map(String))]
  const bad = asked.filter((id) => !UUID_RE.test(id))
  const good = asked.filter((id) => UUID_RE.test(id))
  if (good.length === 0) return bad
  try {
    const rows = (await db('nivaro_files')
      .whereIn('id', good)
      .select('id', 'uploaded_by', 'uploaded_on')) as Array<Record<string, unknown>>
    const byId = new Map(rows.map((r) => [String(r.id).toUpperCase(), r]))
    const me = String(user.id).toUpperCase()
    const { fileAttributions } = await import('../file-attribution.js')
    const uses = await fileAttributions(rows.map((r) => ({ id: r.id, uploaded_on: r.uploaded_on })))
    const { canSeeRoom } = await import('../chat.js')
    for (const id of good) {
      const row = byId.get(id.toUpperCase())
      if (!row) {
        bad.push(id)
        continue
      }
      if (opts.ownUploads && String(row.uploaded_by ?? '').toUpperCase() === me) continue
      let ok = false
      const list = uses.get(id.toUpperCase()) ?? []
      for (const a of list)
        if (a.kind === 'room' && OUTSIDE_ROOM_RE.test(a.room) && (await canSeeRoom(user, a.room))) {
          ok = true
          break
        }
      // Vendor chat part 2: a screen clip's poster reads with its clip (one level), when the clip's
      // uploader is the poster's own uploader (the `poster:` tag is only theirs to set).
      if (!ok && depth === 0) {
        const uploader = String(row.uploaded_by ?? '').toUpperCase()
        const clips = list
          .filter(
            (a) =>
              a.kind === 'poster' && !!uploader && String(a.by ?? '').toUpperCase() === uploader
          )
          .map((a) => (a as { of: string }).of)
        if (clips.length) {
          const refused = await chatFilesRefusedAt(user, clips, {}, depth + 1)
          ok = refused.length < clips.length
        }
      }
      if (!ok) bad.push(id)
    }
    return bad
  } catch {
    return asked
  }
}
