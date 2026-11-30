// Private registry images (#15): the credentials one stack write hands the agent, and the image
// list a box the Hub built is told.
//
//   pullAuthFor      the X-Hub-Pull-Auth value for the images of ONE request (Hub agent 0.2.8):
//                    base64url JSON {"<registry>": {username, password}} with only the registries
//                    those images pull from. Opened here, sent in that request's header, never
//                    stored or logged; the agent uses it for that request's pulls and service
//                    writes only.
//   ecrCredential    Amazon ECR: the Hub's own ecr:GetAuthorizationToken with the row's AWS
//                    connection (picked over the location's instance role: no IAM role, no
//                    metadata access and no long-lived credential on the box, and it works for any
//                    Docker driver). The 12-hour token is kept sealed until an hour before it
//                    expires.
//   syncAgentImages  on a box the Hub built (health `hub_images` is a list), sends the driver's
//                    whole allow-list when it differs (PUT /v1/self/images).
import { type AgentDriver, agentSetImages } from '../docker/agent-client.js'
import type { AgentHealth } from '../docker/agent-types.js'
import { openSecret } from '../secrets.js'
import { allEntries, coveringRow, entryCovers, repoOfImage } from './allow.js'
import { listRegistries, type RegistryRow, storeEcrToken } from './store.js'

/** A cached ECR token is renewed this long before it expires. */
export const ECR_REFRESH_MARGIN_MS = 60 * 60_000

export class PullAuthError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PullAuthError'
  }
}

export interface PullAuthDeps {
  now?: () => number
  /** ecr:GetAuthorizationToken (tests hand in a fake; never a real AWS call in tests). */
  ecrToken?: (connectionId: number, region: string) => Promise<{ token: string; expiresAt: Date }>
}

/** The real ECR call through the Hub's AWS provider (SigV4, the connection's credentials). */
export async function ecrAuthorizationToken(
  connectionId: number,
  region: string
): Promise<{ token: string; expiresAt: Date }> {
  const { awsCtxForConnection } = await import('../providers/aws/reads.js')
  const { awsJsonFor } = await import('../providers/aws/client.js')
  const { ctx } = await awsCtxForConnection(connectionId)
  const r = await awsJsonFor(ctx, 'ecr', 'GetAuthorizationToken', {}, { region })
  const d = (r.authorizationData as Array<Record<string, unknown>> | undefined)?.[0]
  const token = typeof d?.authorizationToken === 'string' ? d.authorizationToken : ''
  const exp = Number(d?.expiresAt)
  if (!token || !Number.isFinite(exp))
    throw new PullAuthError('ECR_TOKEN_FAILED', 'Amazon ECR did not hand out a sign-in token.')
  // expiresAt is epoch seconds in the JSON 1.1 protocol.
  return { token, expiresAt: new Date(exp > 1e12 ? exp : exp * 1000) }
}

/** `AWS:<password>` from ECR's base64 token. */
function splitEcr(token: string): { username: string; password: string } {
  const plain = Buffer.from(token, 'base64').toString('utf8')
  const colon = plain.indexOf(':')
  if (colon < 1)
    throw new PullAuthError('ECR_TOKEN_FAILED', 'Amazon ECR sent a token the Hub cannot read.')
  return { username: plain.slice(0, colon), password: plain.slice(colon + 1) }
}

/** The ECR credential of a row: the cached token while it has an hour left, else a fresh one. */
export async function ecrCredential(
  row: RegistryRow,
  deps: PullAuthDeps = {}
): Promise<{ username: string; password: string }> {
  const now = (deps.now ?? Date.now)()
  if (
    row.token_sealed &&
    row.token_expires_at &&
    row.token_expires_at.getTime() - now > ECR_REFRESH_MARGIN_MS
  ) {
    const cached = openSecret(row.token_sealed)
    if (cached) return splitEcr(cached)
  }
  if (row.connection_id == null || !row.region)
    throw new PullAuthError(
      'ECR_TOKEN_FAILED',
      `${row.registry} has no AWS connection to ask ECR with.`
    )
  let fresh: { token: string; expiresAt: Date }
  try {
    fresh = await (deps.ecrToken ?? ecrAuthorizationToken)(row.connection_id, row.region)
  } catch (err) {
    if (err instanceof PullAuthError) throw err
    throw new PullAuthError(
      'ECR_TOKEN_FAILED',
      `Amazon ECR refused a sign-in token for ${row.registry}; check the AWS connection (it needs ecr:GetAuthorizationToken).`
    )
  }
  await storeEcrToken(row.id, fresh.token, fresh.expiresAt)
  return splitEcr(fresh.token)
}

/** The credential the agent gets for a row; null for a public registry. */
export async function credentialOf(
  row: RegistryRow,
  deps: PullAuthDeps = {}
): Promise<{ username: string; password: string } | null> {
  if (row.kind === 'none') return null
  if (row.kind === 'ecr') return ecrCredential(row, deps)
  const password = openSecret(row.secret)
  if (!row.username || !password)
    throw new PullAuthError(
      'REGISTRY_SECRET_MISSING',
      `${row.registry} has no saved token: set it again.`
    )
  return { username: row.username, password }
}

/**
 * The X-Hub-Pull-Auth value for these images on this driver: one entry per registry a listed
 * row covers and that needs a credential; null when none does (the header is then not sent).
 * Images outside every row are not judged here (registryRefusal does that).
 */
export async function pullAuthFor(
  driverId: number,
  images: string[],
  deps: PullAuthDeps & { rows?: RegistryRow[] } = {}
): Promise<string | null> {
  const rows = deps.rows ?? (await listRegistries(driverId))
  if (!rows.length) return null
  const out: Record<string, { username: string; password: string }> = {}
  for (const image of images) {
    const repo = repoOfImage(image)
    const row = coveringRow(rows, repo)
    if (!row || out[row.registry]) continue
    const cred = await credentialOf(row, deps)
    // The row's registry is the one the agent reads for this repository (allow.ts registryOf).
    if (cred) out[row.registry] = cred
  }
  if (!Object.keys(out).length) return null
  return Buffer.from(JSON.stringify(out)).toString('base64url')
}

/** Whether the agent, as it answers (and once told the driver's list), takes this repository. */
export function agentTakesRepo(
  health: Pick<AgentHealth, 'images' | 'hub_images'>,
  rows: readonly RegistryRow[],
  repo: string
): boolean {
  if ((health.images ?? []).includes(repo)) return true
  // A box the Hub built takes the driver's list (syncAgentImages sends it before an apply).
  if (Array.isArray(health.hub_images)) return allEntries(rows).some((e) => entryCovers(e, repo))
  return false
}

/**
 * On a box the Hub built, sends the driver's whole allow-list when the agent holds another one.
 * Answers whether a call was made. An agent without the list (hand-run, or older) is left alone.
 */
export async function syncAgentImages(
  driver: AgentDriver & { id: number },
  health: Pick<AgentHealth, 'hub_images'>,
  rows?: RegistryRow[],
  set: typeof agentSetImages = agentSetImages
): Promise<boolean> {
  if (!Array.isArray(health.hub_images)) return false
  const want = allEntries(rows ?? (await listRegistries(driver.id)))
  const have = health.hub_images
  if (want.length === have.length && want.every((e, i) => e === have[i])) return false
  await set(driver, want)
  return true
}

/** The first Hub agent that takes pull credentials and a private image list (0.2.8). */
export const PULL_AUTH_AGENT_MIN_VERSION = '0.2.8'

/**
 * Why this agent cannot run these private images, or null. An agent before 0.2.8 ignores the
 * pull credentials (a row that signs in), and a box the Hub built before 0.2.8 cannot be told
 * the driver's list (its own list names only the Hub image): both say "update the agent",
 * never "add it to HUB_AGENT_IMAGES", which an AWS location's owner cannot do.
 */
export function agentPullProblem(
  health: Pick<AgentHealth, 'agent_version' | 'images' | 'hub_images' | 'hub_zones' | 'pull_auth'>,
  rows: readonly RegistryRow[],
  repos: string[]
): string | null {
  for (const raw of repos) {
    const repo = repoOfImage(raw)
    const row = coveringRow(rows, repo)
    if (!row) continue
    const hubBuiltOld =
      Array.isArray(health.hub_zones) &&
      health.hub_images === undefined &&
      !(health.images ?? []).includes(repo)
    if ((row.kind !== 'none' && health.pull_auth !== true) || hubBuiltOld)
      return `Images from ${row.registry} need Hub agent ${PULL_AUTH_AGENT_MIN_VERSION} or later on this driver (it runs ${String(health.agent_version ?? 'an unknown version').slice(0, 16)}): update the agent first.`
  }
  return null
}
