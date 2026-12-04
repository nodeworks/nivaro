/**
 * `$CURRENT_USER` in a list read's `?conditions=` (bid idea 68, 2026-12-04): a shared saved
 * view such as "My open bids" says `internal_contact any of [$CURRENT_USER]` and every reader
 * gets their own rows. The token is swapped for the READER's id right before the conditions
 * compile (applyConditions), so it is always the person the read is judged as (View-as: the
 * person viewed as). A read with no person matches nothing: the token becomes the nil uuid,
 * never a wildcard.
 *
 * Only whole values are swapped — `"$CURRENT_USER"` as the value or as an item of a value list,
 * inside OR groups too. Text that merely contains the token is left alone.
 */
export const CURRENT_USER_TOKEN = '$CURRENT_USER'

/** What the token becomes when the read has no person: matches no user id. */
export const NO_USER_ID = '00000000-0000-0000-0000-000000000000'

type Cond = { path?: unknown; op?: unknown; value?: unknown; or?: unknown }

const swap = (v: unknown, me: string): unknown =>
  v === CURRENT_USER_TOKEN ? me : Array.isArray(v) ? v.map((x) => swap(x, me)) : v

const hasToken = (v: unknown): boolean =>
  v === CURRENT_USER_TOKEN || (Array.isArray(v) && v.some(hasToken))

/** The conditions with every `$CURRENT_USER` value replaced by the reader's id. The input is
 *  never changed; a list without the token comes back as the same array. */
export function resolveConditionTokens<T>(conditions: T[], userId: string | null | undefined): T[] {
  const needs = conditions.some((c) => {
    const x = c as Cond
    if (Array.isArray(x?.or)) return (x.or as Cond[]).some((b) => hasToken(b?.value))
    return hasToken(x?.value)
  })
  if (!needs) return conditions
  const me = typeof userId === 'string' && userId.trim() ? userId : NO_USER_ID
  return conditions.map((c) => {
    const x = c as Cond
    if (!x || typeof x !== 'object') return c
    if (Array.isArray(x.or))
      return {
        ...x,
        or: (x.or as Cond[]).map((b) =>
          b && typeof b === 'object' && hasToken(b.value) ? { ...b, value: swap(b.value, me) } : b
        )
      } as T
    return hasToken(x.value) ? ({ ...x, value: swap(x.value, me) } as T) : c
  })
}
