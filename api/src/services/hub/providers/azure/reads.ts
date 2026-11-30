import { makeProviderContext } from '../context.js'
import { ensureCoreProviders } from '../index.js'
import { getProvider } from '../registry.js'
import { openConnectionSecrets, readConnection } from '../store.js'
import { type ProviderContext, ProviderError } from '../types.js'
import { armCall, armVersion, pinnedSub } from './client.js'
import { INFRA_API, parseInfraId } from './infra.js'

/**
 * Azure reads the Hub's deploy-location build makes outside the change engine (Hub program 2,
 * idea #11): the newest Ubuntu 24.04 LTS image version in a region (the plan writes it in, so the
 * plan hash is stable and a newer image is a STALE_PLAN), and the VM's serial console log, where
 * the boot script prints the agent's certificate fingerprint. The log is reached through
 * `retrieveBootDiagnosticsData`: ARM answers a short-lived SAS URL on a Microsoft-managed storage
 * account (`*.blob.core.windows.net`), read with a plain GET that carries no credentials. Called
 * only from `services/hub/location/*`; every provider text that reaches a person is scrubbed,
 * then clipped.
 */

export const UBUNTU_PUBLISHER = 'Canonical'
export const UBUNTU_OFFER = 'ubuntu-24_04-lts'
const FINGERPRINT_LINE = /^NIVARO_AGENT_FINGERPRINT=(sha256:[0-9a-f]{64})\s*$/
const FAILED_LINE = /^NIVARO_BOOT_FAILED=line (\d{1,6})\s*$/
const TAIL_MAX_CHARS = 4000
/** A terminal colour/cursor code (ESC [ … letter), built without a literal control character. */
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g')
const LOG_MAX_BYTES = 1_000_000
const REGION_RE = /^[a-z0-9]{2,40}$/
const VERSION_RE = /^\d+\.\d+\.\d+$/

/** "24.04.202411050" sorts as numbers part by part. */
function newer(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return d
  }
  return 0
}

/**
 * The image reference `Canonical:ubuntu-24_04-lts:<server|server-arm64>:<newest version>` in the
 * region. IMAGE_NOT_FOUND when Azure lists none.
 */
export async function latestUbuntuImage(
  ctx: ProviderContext,
  subscription: string,
  region: string,
  arch: 'x64' | 'arm64'
): Promise<string> {
  const sub = pinnedSub(ctx, subscription)
  if (!REGION_RE.test(region)) throw new ProviderError('BAD_ID', 'That Azure region is not valid.')
  const sku = arch === 'arm64' ? 'server-arm64' : 'server'
  const r = await armCall(
    ctx,
    'GET',
    `/subscriptions/${sub}/providers/Microsoft.Compute/locations/${region}/publishers/${UBUNTU_PUBLISHER}/artifacttypes/vmimage/offers/${UBUNTU_OFFER}/skus/${sku}/versions`,
    { query: armVersion(INFRA_API.compute), allow: [404] }
  )
  const list = Array.isArray(r.body) ? r.body : []
  const versions = list
    .map((v: { name?: unknown }) => (typeof v?.name === 'string' ? v.name : ''))
    .filter((v: string) => VERSION_RE.test(v))
    .sort(newer)
  const top = versions[versions.length - 1]
  if (r.status === 404 || !top)
    throw new ProviderError(
      'IMAGE_NOT_FOUND',
      `Azure lists no Ubuntu 24.04 LTS image (${sku}) in ${region}.`
    )
  return `${UBUNTU_PUBLISHER}:${UBUNTU_OFFER}:${sku}:${top}`
}

const isBlobUrl = (raw: unknown): raw is string => {
  if (typeof raw !== 'string') return false
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && u.hostname.endsWith('.blob.core.windows.net')
  } catch {
    return false
  }
}

/**
 * The VM's serial console log (decoded text), or '' when Azure has none yet (a new VM writes its
 * first lines a minute or so after it starts). A VM id outside the connection's subscriptions is
 * refused before any call.
 */
async function consoleText(ctx: ProviderContext, vmId: string): Promise<string> {
  const p = parseInfraId(vmId)
  if (!p || p.ns.toLowerCase() !== 'microsoft.compute' || p.kind !== 'virtualMachines' || p.child)
    throw new ProviderError('BAD_ID', 'That is not an Azure VM id.')
  pinnedSub(ctx, p.sub)
  const r = await armCall(ctx, 'POST', `${vmId}/retrieveBootDiagnosticsData`, {
    query: { ...armVersion(INFRA_API.compute), sasUriExpirationTimeInMinutes: '5' },
    // 404: the VM is not there yet; 409: boot diagnostics not ready. Both mean "nothing yet".
    allow: [404, 409]
  })
  const url = r.status === 200 ? r.body?.serialConsoleLogBlobUri : null
  if (!isBlobUrl(url)) return ''
  let res: Response
  try {
    // A plain GET: the SAS URL is the only key; the Hub's ARM token never goes to storage.
    res = await ctx.fetch(url, { method: 'GET', headers: { accept: 'text/plain' } })
  } catch {
    return ''
  }
  if (!res.ok) return ''
  const text = await res.text().catch(() => '')
  return text.length > LOG_MAX_BYTES ? text.slice(-LOG_MAX_BYTES) : text
}

/**
 * The agent's certificate fingerprint from the single `NIVARO_AGENT_FINGERPRINT=sha256:<hex>` line
 * its first boot prints. null while there is none; two different values refuse PIN_AMBIGUOUS (the
 * log cannot be trusted to name one agent).
 */
export async function vmFingerprint(ctx: ProviderContext, vmId: string): Promise<string | null> {
  const found = new Set<string>()
  let failedAt: string | null = null
  for (const line of (await consoleText(ctx, vmId)).split(/\r?\n/)) {
    // The serial log may carry a terminal's carriage returns or escape codes before the line.
    const clean = line.replace(ANSI_ESCAPE, '').trim()
    const m = FINGERPRINT_LINE.exec(clean)
    if (m) found.add(m[1])
    const f = FAILED_LINE.exec(clean)
    if (f) failedAt = `The machine's boot script stopped at line ${f[1]} before the agent started.`
  }
  if (found.size > 1)
    throw new ProviderError(
      'PIN_AMBIGUOUS',
      'The VM console shows more than one agent fingerprint, so none was trusted.'
    )
  // The boot script stopped before it printed one (location/user-data.ts BOOT_FAILED_MARKER):
  // nothing more will come, so the build stops now instead of waiting out its deadline.
  if (!found.size && failedAt) throw new ProviderError('BOOT_SCRIPT_FAILED', failedAt)
  return [...found][0] ?? null
}

/** The last `lines` lines of the console, with the connection's secrets masked before any clip. */
export async function vmConsoleTail(
  ctx: ProviderContext,
  vmId: string,
  lines = 40
): Promise<string> {
  const scrubbed = ctx.scrub(await consoleText(ctx, vmId))
  const tail = scrubbed
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .slice(-Math.max(1, lines))
    .join('\n')
  return tail.length > TAIL_MAX_CHARS ? tail.slice(-TAIL_MAX_CHARS) : tail
}

/** A context for one stored Azure connection, built the way `observe.ts` builds it. */
export async function azureCtxForConnection(connectionId: number): Promise<ProviderContext> {
  const row = await readConnection(connectionId)
  if (row?.provider !== 'azure')
    throw new ProviderError('CONNECTION_NOT_FOUND', 'The Azure connection is gone.')
  ensureCoreProviders()
  const adapter = getProvider('azure')
  if (!adapter) throw new ProviderError('UNKNOWN_TYPE', 'The Azure provider is not available.')
  return makeProviderContext({
    adapter,
    connectionId: row.id,
    config: row.config as Record<string, unknown>,
    secrets: await openConnectionSecrets(row),
    region: null
  })
}
