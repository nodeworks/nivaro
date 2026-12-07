import { db } from '../../db/index.js'
import type { User } from '../../types.js'

/**
 * Partner chat files: a partner person reads a chat file only because a message in an outside
 * room they may see carries it (file attribution, services/file-attribution.ts) — never by id
 * alone. Attaching also allows the person's own fresh upload (POST /api/partner/chat/files), so
 * a file can be sent before any message carries it. A lookup that fails reads as "no".
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OUTSIDE_ROOM_RE = /^ch:out-[0-9a-f]{12}$/

/** Of `ids`, the files `user` may NOT use (attach: `ownUploads`, or download). */
export async function partnerChatFilesRefused(
  user: User,
  ids: string[],
  opts: { ownUploads?: boolean } = {}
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
      for (const a of uses.get(id.toUpperCase()) ?? [])
        if (a.kind === 'room' && OUTSIDE_ROOM_RE.test(a.room) && (await canSeeRoom(user, a.room))) {
          ok = true
          break
        }
      if (!ok) bad.push(id)
    }
    return bad
  } catch {
    return asked
  }
}
