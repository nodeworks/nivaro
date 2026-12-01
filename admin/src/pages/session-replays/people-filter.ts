/**
 * Session replays → people rail quick filter: every word typed must appear in the
 * person's name (any order, any case, accents ignored), or the text matches the start
 * of their user id (a support note often quotes one).
 */
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

export function filterPeople<T extends { user: string; name: string }>(
  people: T[],
  query: string
): T[] {
  const q = fold(query.trim())
  if (!q) return people
  const words = q.split(/\s+/)
  return people.filter((p) => {
    const name = fold(p.name)
    return words.every((w) => name.includes(w)) || p.user.toLowerCase().startsWith(q)
  })
}
