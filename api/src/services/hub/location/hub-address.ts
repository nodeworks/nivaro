// Hub deploy location (AWS): the Hub's own outgoing address, to pre-fill the list of addresses a
// location's agent port is open to (spec 5.5). Asked of AWS's checkip service through the SSRF
// guard; anything that is not one plain IPv4 address answers null, and the person types the list.

import { isIP } from 'node:net'
import { safeFetch } from '../../../lib/ssrf.js'

export const HUB_ADDRESS_SOURCE = 'https://checkip.amazonaws.com'

const TIMEOUT_MS = 5000

type FetchLike = (url: string, init?: { timeoutMs?: number }) => Promise<Response>

/** `a.b.c.d/32` for the Hub's current outgoing IPv4 address, or null when it cannot be told. */
export async function detectHubAddress(
  fetchImpl: FetchLike = safeFetch as FetchLike
): Promise<string | null> {
  try {
    const res = await fetchImpl(HUB_ADDRESS_SOURCE, { timeoutMs: TIMEOUT_MS })
    if (!res.ok) return null
    const text = (await res.text()).trim()
    // One address and nothing else; isIP alone also accepts IPv6, which the location cannot use.
    if (text.length > 15 || isIP(text) !== 4) return null
    return `${text}/32`
  } catch {
    return null
  }
}
