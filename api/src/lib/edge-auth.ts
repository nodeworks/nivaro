import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * Nivaro Cloud's edge proof (security audit C-1). The Cloudflare Worker injects X-Edge-Auth (and
 * strips any client-supplied copy); EDGE_AUTH_SECRET is what it must equal. Neutral (no
 * middleware or service imports) so every caller can share the ONE rule: tenantHook
 * (middleware/tenant.ts), the cloud partner headers (services/partner-hosts.ts) and socket
 * handshakes (services/socket-tenant.ts) can never disagree. Callers apply it in cloud mode only.
 */

/** Constant-time compare of the header against the secret (sha256 digests: equal length). */
function edgeAuthOk(got: string | undefined, want: string): boolean {
  if (typeof got !== 'string' || got.length === 0) return false
  return timingSafeEqual(
    createHash('sha256').update(got).digest(),
    createHash('sha256').update(want).digest()
  )
}

/** Whether a request (or socket handshake) passes the edge proof: true while EDGE_AUTH_SECRET is
 *  unset or empty (dormant), else only when X-Edge-Auth is a single string equal to it
 *  (constant-time). An array header is refused. The secret is read on every call and compared as
 *  written (never trimmed). */
export function cloudEdgeAuthPasses(
  headers: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const want = env.EDGE_AUTH_SECRET
  if (!want) return true
  const got = headers?.['x-edge-auth']
  return edgeAuthOk(typeof got === 'string' ? got : undefined, want)
}
