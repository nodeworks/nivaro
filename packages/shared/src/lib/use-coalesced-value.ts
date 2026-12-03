import { useCallback, useEffect, useRef, useState } from 'react'

export interface CoalesceOptions<T> {
  /** Quiet time a burst must leave before the newest value passes (default 250 ms). */
  waitMs?: number
  /** The longest a held change waits, however long the burst lasts (default 1500 ms). */
  maxWaitMs?: number
  /** Pass the next change at once while the value shown is this one (e.g. nothing asked yet). */
  passFrom?: (shown: T) => boolean
}

/**
 * A value that follows `value` but lets a burst of changes settle first. The first value
 * passes at once; a later change is held until `waitMs` passes with no newer change, and
 * never longer than `maxWaitMs` after the first held change. `key` says when two values are
 * the same (a change back to the shown value drops the held one).
 *
 * For reads keyed on a list that live events grow one at a time: thirty events in a second
 * must not become thirty requests (GitLab efp-front-end#1350 — the admin Overview's Recent
 * activity asked POST /activity/labels once per pulse event and filled a web process's
 * database pool).
 */
export function useCoalescedValue<T>(value: T, key: string, opts: CoalesceOptions<T> = {}): T {
  const waitMs = opts.waitMs ?? 250
  const maxWaitMs = opts.maxWaitMs ?? 1500
  const [shown, setShown] = useState<{ value: T; key: string }>(() => ({ value, key }))
  const latest = useRef({ value, key })
  latest.current = { value, key }
  const quiet = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ceiling = useRef<ReturnType<typeof setTimeout> | null>(null)
  const passFrom = opts.passFrom

  const stop = useCallback(() => {
    if (quiet.current) clearTimeout(quiet.current)
    if (ceiling.current) clearTimeout(ceiling.current)
    quiet.current = null
    ceiling.current = null
  }, [])

  useEffect(() => {
    const flush = () => {
      stop()
      setShown({ value: latest.current.value, key: latest.current.key })
    }
    if (key === shown.key) return stop()
    if (passFrom?.(shown.value)) return flush()
    // Every change restarts the quiet timer; the ceiling starts with the first held change
    // and is never restarted, so a burst that never pauses still passes every maxWaitMs.
    if (quiet.current) clearTimeout(quiet.current)
    quiet.current = setTimeout(flush, waitMs)
    if (!ceiling.current) ceiling.current = setTimeout(flush, maxWaitMs)
  }, [key, shown, waitMs, maxWaitMs, passFrom, stop])

  useEffect(() => stop, [stop])

  return key === shown.key ? value : shown.value
}
