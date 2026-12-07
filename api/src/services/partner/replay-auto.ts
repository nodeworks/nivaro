import {
  AUTO_MINUTES,
  type AutoSignal,
  type AutoStore,
  autoSignalStore,
  autoTokenStore,
  fireReplaySignal,
  takeOnce
} from '../replay-auto-signals.js'
import { currentTenantKey } from '../tenant-rooms.js'
import { emitPartnerEvent } from './bus.js'
import type { PartnerCaller } from './types.js'

/**
 * Auto-record on a signal (#1371) for partner portal people — the equivalent of what the staff
 * app gets over its socket. A rage click or a dead-click burst in the portal (POST
 * /api/partner/telemetry/rum) asks THAT person's portal to record the next minutes, under the
 * same instance rules as staff (replay_auto_signals on, one per person per ten minutes, an hourly
 * cap of the same size kept apart from the staff one, a single-use token minted for the person
 * and signal).
 *
 * The token never leaves the server: it is kept under the person (and the app) for its two-minute
 * life, and the portal is told only the signal (partner event `replay_record`). The portal then
 * POSTs /api/partner/telemetry/replay/start `{auto: true}`; the server takes the waiting token
 * and starts the recording with it, labelled `auto:<signal>` and tagged with the organisation.
 */

const PENDING_TTL_S = 120
/** The partner portal's own hourly cap bucket (final review M-4): a busy portal never spends the
 *  staff app's auto recordings, and staff never spend the portal's. Same size per hour. */
const partnerHourKey = (now: number) =>
  `nvr:replay-auto-partner-hour:${currentTenantKey()}:${new Date(now).toISOString().slice(0, 13)}`
/** The person's waiting single-use start token. An `nvr:` key naming the app, so the credential
 *  guard's nvr: rule (credential-binding.guard.test.ts) fails if the app part is ever dropped
 *  (final review M-7). */
const pendingKey = (userId: string) =>
  `nvr:replay-auto-partner:${currentTenantKey()}:${String(userId).toUpperCase()}`

/** Fire the signal for this partner caller. Never throws; answers how many were asked. */
export async function firePartnerReplaySignal(
  caller: PartnerCaller,
  signal: AutoSignal,
  deps: { store?: AutoStore | null } = {}
): Promise<{ sent: number; reason?: string }> {
  try {
    const store = autoSignalStore(deps.store !== undefined ? deps.store : await autoTokenStore())
    return await fireReplaySignal(
      signal,
      { userIds: [caller.userId] },
      {
        store,
        // Never a crowd on a page: a partner signal asks the person who raged only.
        usersOnPrefixes: () => [],
        capKey: partnerHourKey,
        emit: (userId, payload) => {
          void store
            .set(pendingKey(userId), payload.token, 'EX', PENDING_TTL_S)
            .then(() =>
              emitPartnerEvent({
                kind: 'replay_record',
                userId,
                signal: payload.signal,
                minutes: payload.minutes ?? AUTO_MINUTES
              })
            )
            .catch(() => {})
        }
      }
    )
  } catch {
    return { sent: 0 }
  }
}

/** The waiting token of this partner caller, taken (single use); null when there is none or
 *  another tab took it first (every open portal tab hears the same signal and asks). */
export async function takePartnerAutoToken(
  caller: PartnerCaller,
  deps: { store?: AutoStore | null } = {}
): Promise<string | null> {
  const store = autoSignalStore(deps.store !== undefined ? deps.store : await autoTokenStore())
  return takeOnce(store, pendingKey(caller.userId))
}
