import { callOnce } from '../incident/banner.js'
import { hubLinkOrigin } from '../move/link-client.js'
import { type PeopleTarget, peopleTargetOf } from '../people/link-calls.js'
import { openSecret } from '../secrets.js'
import {
  deploymentLinkBearer,
  linkUrlOrigin,
  openSharedPrevToken,
  openSharedToken
} from '../shared/store.js'

/**
 * Hub side of "clear the app's caches" (runbook action clear_caches; app side
 * routes/hub-link-caches.ts):
 *
 *   dedicated  POST {base_url}/api/hub-link/caches/clear                 bearer = hub token
 *   shared     POST {link_url}/api/hub-deployment/apps/<tenant>/caches/clear
 *              bearer = HMAC of the deployment token (the previous one once on a 401)
 *
 * The target is found the way the banner and the people calls find it (peopleTargetOf). Bounded,
 * redirects refused, the answer never read beyond its status. Outcome: a fixed word.
 */

export const CACHE_CALL_TIMEOUT_MS = 10_000

export type CacheClearState =
  | 'cleared'
  | 'no_link'
  | 'too_old'
  | 'refused'
  | 'unreachable'
  | 'failed'

export interface CacheCallDeps {
  fetch?: typeof fetch
  timeoutMs?: number
  sharedTokens?: (id: number) => Promise<{ current: string | null; previous: string | null }>
  targetOf?: typeof peopleTargetOf
}

function stateOf(r: number | 'timeout' | 'unreachable' | 'redirect'): CacheClearState {
  if (r === 'timeout' || r === 'unreachable') return 'unreachable'
  if (r === 'redirect') return 'refused'
  if (r >= 200 && r < 300) return 'cleared'
  if (r === 401 || r === 403 || r === 429) return 'refused'
  if (r === 404 || r === 405) return 'too_old'
  return 'failed'
}

/** Asks one environment to drop its cached configuration. Never throws. */
export async function clearAppCaches(
  env: {
    id: number
    app_id: number
    base_url: string
    hub_token?: string | null
    placement_id?: number | null
  },
  deps: CacheCallDeps = {}
): Promise<CacheClearState> {
  const doFetch = deps.fetch ?? fetch
  const ms = deps.timeoutMs ?? CACHE_CALL_TIMEOUT_MS
  let target: PeopleTarget | null
  try {
    target = await (deps.targetOf ?? peopleTargetOf)(env)
  } catch {
    return 'failed'
  }
  if (!target) return 'no_link'
  try {
    if (target.kind === 'dedicated') {
      const base = hubLinkOrigin(target.base_url)
      if (!base) return 'no_link'
      let token: string | null
      try {
        token = openSecret(target.token)
      } catch {
        return 'refused'
      }
      if (!token) return 'no_link'
      return stateOf(
        await callOnce(doFetch, 'POST', `${base}/api/hub-link/caches/clear`, token, {}, ms)
      )
    }
    const base = linkUrlOrigin(target.link_url)
    if (!base) return 'no_link'
    const tokens = deps.sharedTokens
      ? await deps.sharedTokens(target.sharedId)
      : {
          current: await openSharedToken(target.sharedId),
          previous: await openSharedPrevToken(target.sharedId)
        }
    if (!tokens.current) return 'refused'
    const url = `${base}/api/hub-deployment/apps/${encodeURIComponent(target.tenantId)}/caches/clear`
    let r = await callOnce(doFetch, 'POST', url, deploymentLinkBearer(tokens.current), {}, ms)
    if (r === 401 && tokens.previous && tokens.previous !== tokens.current)
      r = await callOnce(doFetch, 'POST', url, deploymentLinkBearer(tokens.previous), {}, ms)
    return stateOf(r)
  } catch {
    return 'unreachable'
  }
}

export const CACHE_STATE_WORDS: Record<CacheClearState, string> = {
  cleared: 'dropped its cached configuration',
  no_link: 'has no hub link to ask',
  too_old: 'runs a version without this (0.3.226 or later has it)',
  refused: 'refused the hub link',
  unreachable: 'did not answer',
  failed: 'could not clear its caches'
}
