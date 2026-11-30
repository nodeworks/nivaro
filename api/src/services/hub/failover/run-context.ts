import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * hubx failover (re-review R1): which environment's failover run the current async work belongs
 * to. While a failover of an environment is open (its standby `failing_over`), the shared
 * FAILOVER_OPEN refusal (move-open.ts) stops promotions, rollbacks, Apply now, release trains,
 * schedules, stack actions and provider changes on it — the failover's own run and its abandon
 * do their Apply now / carried changes inside `withFailoverRun(envId, …)` and are let through.
 * Nothing outside those sets it (a person's request, a schedule, another run): null there.
 */
const store = new AsyncLocalStorage<{ envId: number }>()

export function withFailoverRun<T>(envId: number, work: () => Promise<T>): Promise<T> {
  return store.run({ envId }, work)
}

/** The environment whose failover run this async work belongs to, or null. */
export function currentFailoverRun(): number | null {
  return store.getStore()?.envId ?? null
}
