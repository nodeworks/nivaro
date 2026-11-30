// Private registry credentials per Docker driver (#15, migration 591). One row per driver and
// registry host: the kind, the user name, the SEALED password or token, the allowed repositories,
// and for ECR the AWS connection, its region and the short-lived token the Hub refreshes (sealed,
// with its expiry). Nothing sealed ever leaves the server: `publicRegistry` is what routes answer.
//
// Kinds:
//   basic  a user name and a password or token (any registry; a GitLab container registry with a
//          deploy token: user `gitlab+deploy-token-N`, the token, scope read_registry).
//   ecr    Amazon ECR: the Hub calls ecr:GetAuthorizationToken with the AWS connection and keeps
//          the 12-hour token sealed until an hour before it expires (pull-auth.ts). The registry
//          host must be the account's `<12 digits>.dkr.ecr.<region>.amazonaws.com`.
//   none   a public registry: the allow-list only, no credential.
import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { openSecret, sealSecret } from '../secrets.js'
import {
  DOCKER_HUB,
  entryOfRegistry,
  isRegistryHost,
  isRepositoryEntry,
  MAX_REGISTRY_REPOSITORIES
} from './allow.js'

export const REGISTRIES = 'nivaro_hub_registry_credentials'

export type RegistryKind = 'basic' | 'ecr' | 'none'
export const REGISTRY_KINDS: readonly RegistryKind[] = ['basic', 'ecr', 'none']

/** A stored row: the secret and the ECR token still sealed. */
export interface RegistryRow {
  id: number
  driver_id: number
  registry: string
  kind: RegistryKind
  username: string | null
  secret: string | null
  repositories: string[]
  connection_id: number | null
  region: string | null
  token_sealed: string | null
  token_expires_at: Date | null
  last_check_at: Date | null
  last_check: string | null
  created_by: string | null
  created_at: Date
  updated_at: Date
}

export class RegistryError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'RegistryError'
  }
}

const ECR_HOST = /^(\d{12})\.dkr\.ecr\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com$/
const USER_RE = /^[\x21-\x39\x3b-\x7e]{1,255}$/
const SECRET_RE = /^[\x20-\x7e]{1,8192}$/

const date = (v: unknown): Date | null => (v == null ? null : new Date(v as string | Date))

function parseList(v: unknown): string[] {
  try {
    const x = typeof v === 'string' ? JSON.parse(v) : v
    return Array.isArray(x) ? x.filter((e): e is string => typeof e === 'string') : []
  } catch {
    return []
  }
}

export function registryFromRow(r: Record<string, unknown>): RegistryRow {
  const kind = REGISTRY_KINDS.includes(r.kind as RegistryKind) ? (r.kind as RegistryKind) : 'none'
  return {
    id: Number(r.id),
    driver_id: Number(r.driver_id),
    registry: String(r.registry),
    kind,
    username: r.username == null ? null : String(r.username),
    secret: r.secret == null || r.secret === '' ? null : String(r.secret),
    repositories: parseList(r.repositories),
    connection_id: r.connection_id == null ? null : Number(r.connection_id),
    region: r.region == null ? null : String(r.region),
    token_sealed: r.token_sealed == null || r.token_sealed === '' ? null : String(r.token_sealed),
    token_expires_at: date(r.token_expires_at),
    last_check_at: date(r.last_check_at),
    last_check: r.last_check == null ? null : String(r.last_check),
    created_by: r.created_by == null ? null : String(r.created_by),
    created_at: date(r.created_at) ?? new Date(0),
    updated_at: date(r.updated_at) ?? new Date(0)
  }
}

/** What a route answers: never the secret or the token, only whether they are set. */
export function publicRegistry(r: RegistryRow) {
  return {
    id: r.id,
    driver_id: r.driver_id,
    registry: r.registry,
    kind: r.kind,
    username: r.username,
    secret_set: r.secret !== null,
    repositories: r.repositories,
    connection_id: r.connection_id,
    region: r.region,
    token_expires_at: r.token_expires_at?.toISOString() ?? null,
    last_check_at: r.last_check_at?.toISOString() ?? null,
    last_check: r.last_check,
    created_by: r.created_by,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString()
  }
}

async function tableThere(): Promise<boolean> {
  try {
    return await db.schema.hasTable(REGISTRIES)
  } catch {
    return false
  }
}

export async function listRegistries(driverId: number): Promise<RegistryRow[]> {
  if (!(await tableThere())) return []
  const rows = (await db(REGISTRIES)
    .where({ driver_id: driverId })
    .orderBy('registry', 'asc')
    .select('*')) as Array<Record<string, unknown>>
  return rows.map(registryFromRow)
}

export async function readRegistry(id: number): Promise<RegistryRow | null> {
  if (!(await tableThere())) return null
  const r = (await db(REGISTRIES).where({ id }).first()) as Record<string, unknown> | undefined
  return r ? registryFromRow(r) : null
}

export interface RegistryInput {
  registry?: unknown
  kind?: unknown
  username?: unknown
  /** Write-only; omitted or '' on an update keeps the stored one. */
  secret?: unknown
  repositories?: unknown
  connection_id?: unknown
}

export interface CleanRegistry {
  registry: string
  kind: RegistryKind
  username: string | null
  /** null = keep (update) / none (create of a kind without one). */
  secret: string | null
  repositories: string[]
  connection_id: number | null
  region: string | null
}

/**
 * Checks a create or an update (merged over `before`). Throws RegistryError 400 with a plain
 * sentence; never names the secret.
 */
export function validateRegistry(input: RegistryInput, before?: RegistryRow): CleanRegistry {
  const bad = (code: string, message: string): never => {
    throw new RegistryError(code, 400, message)
  }
  const registry =
    input.registry === undefined
      ? (before?.registry ?? '')
      : typeof input.registry === 'string'
        ? input.registry.trim().toLowerCase()
        : ''
  if (!isRegistryHost(registry))
    bad(
      'BAD_REGISTRY',
      'Name the registry host, such as registry.example.com or registry.example.com:5000.'
    )
  const kind = (input.kind === undefined ? before?.kind : input.kind) as RegistryKind | undefined
  if (!kind || !REGISTRY_KINDS.includes(kind))
    bad('BAD_KIND', 'Pick how the Hub signs in: a user name and token, Amazon ECR, or none.')

  const rawRepos = input.repositories === undefined ? before?.repositories : input.repositories
  if (
    !Array.isArray(rawRepos) ||
    rawRepos.length === 0 ||
    rawRepos.length > MAX_REGISTRY_REPOSITORIES
  )
    bad(
      'BAD_REPOSITORIES',
      `List 1 to ${MAX_REGISTRY_REPOSITORIES} repositories this driver may run (a whole repository, or a prefix ending in /).`
    )
  const repositories: string[] = []
  for (const raw of rawRepos as unknown[]) {
    const e = typeof raw === 'string' ? raw.trim().toLowerCase() : raw
    if (!isRepositoryEntry(e))
      bad(
        'BAD_REPOSITORIES',
        `${String(raw).slice(0, 80)} is not a repository or a registry prefix ending in /.`
      )
    if (!entryOfRegistry(e as string, registry))
      bad(
        'BAD_REPOSITORIES',
        registry === DOCKER_HUB
          ? `${String(e)}: a Docker Hub entry is a whole repository such as acme/app.`
          : `${String(e)} is not on ${registry}: start each entry with ${registry}/.`
      )
    if (!repositories.includes(e as string)) repositories.push(e as string)
  }

  let username: string | null = null
  let secret: string | null = null
  let connection_id: number | null = null
  let region: string | null = null
  if (kind === 'basic') {
    const u = input.username === undefined ? before?.username : input.username
    if (typeof u !== 'string' || !USER_RE.test(u.trim()))
      bad('BAD_USERNAME', 'Give the user name (for a GitLab deploy token: gitlab+deploy-token-…).')
    username = (u as string).trim()
    if (input.secret !== undefined && input.secret !== '') {
      if (typeof input.secret !== 'string' || !SECRET_RE.test(input.secret))
        bad('BAD_SECRET', 'The token or password is printable text of at most 8192 characters.')
      secret = input.secret as string
    } else if (!before?.secret || before.kind !== 'basic')
      bad('SECRET_REQUIRED', 'Give the token or password the Hub signs in with.')
  } else if (kind === 'ecr') {
    const m = ECR_HOST.exec(registry)
    if (!m)
      bad('BAD_REGISTRY', 'An ECR registry host is <account id>.dkr.ecr.<region>.amazonaws.com.')
    region = (m as RegExpExecArray)[2]
    const c = input.connection_id === undefined ? before?.connection_id : input.connection_id
    const n = Number(c)
    if (!Number.isInteger(n) || n < 1)
      bad('CONNECTION_REQUIRED', 'Pick the AWS connection the Hub asks ECR with.')
    connection_id = n
  }
  return {
    registry,
    kind: kind as RegistryKind,
    username,
    secret,
    repositories,
    connection_id,
    region
  }
}

async function assertAwsConnection(id: number | null): Promise<void> {
  if (id == null) return
  const { readConnection } = await import('../providers/store.js')
  const c = await readConnection(id)
  if (c?.provider !== 'aws')
    throw new RegistryError('CONNECTION_REQUIRED', 400, 'That is not an AWS connection.')
}

export async function createRegistry(
  driverId: number,
  input: RegistryInput,
  actor: string | null
): Promise<RegistryRow> {
  const c = validateRegistry(input)
  await assertAwsConnection(c.connection_id)
  const taken = await db(REGISTRIES)
    .where({ driver_id: driverId, registry: c.registry })
    .first('id')
  if (taken)
    throw new RegistryError(
      'REGISTRY_EXISTS',
      409,
      `${c.registry} is already set up on this driver: edit it instead.`
    )
  const now = new Date()
  const id = await insertReturningId(db, REGISTRIES, {
    driver_id: driverId,
    registry: c.registry,
    kind: c.kind,
    username: c.username,
    secret: c.secret ? sealSecret(c.secret) : null,
    repositories: JSON.stringify(c.repositories),
    connection_id: c.connection_id,
    region: c.region,
    token_sealed: null,
    token_expires_at: null,
    created_by: actor,
    created_at: now,
    updated_at: now
  })
  return (await readRegistry(Number(id))) as RegistryRow
}

export async function updateRegistry(id: number, input: RegistryInput): Promise<RegistryRow> {
  const before = await readRegistry(id)
  if (!before) throw new RegistryError('NOT_FOUND', 404, 'Not found')
  if (input.registry !== undefined && input.registry !== before.registry)
    throw new RegistryError(
      'BAD_REGISTRY',
      400,
      'The registry host cannot change: remove it and add the new one.'
    )
  const c = validateRegistry(input, before)
  await assertAwsConnection(c.connection_id)
  const patch: Record<string, unknown> = {
    kind: c.kind,
    username: c.username,
    repositories: JSON.stringify(c.repositories),
    connection_id: c.connection_id,
    region: c.region,
    updated_at: new Date()
  }
  if (c.kind !== 'basic') patch.secret = null
  else if (c.secret) patch.secret = sealSecret(c.secret)
  // A new kind, connection or password drops the cached ECR token.
  if (c.kind !== before.kind || c.connection_id !== before.connection_id || c.kind !== 'ecr') {
    patch.token_sealed = null
    patch.token_expires_at = null
  }
  await db(REGISTRIES).where({ id }).update(patch)
  return (await readRegistry(id)) as RegistryRow
}

export async function deleteRegistry(id: number): Promise<boolean> {
  return (await db(REGISTRIES).where({ id }).del()) > 0
}

export async function noteRegistryCheck(id: number, result: string): Promise<void> {
  await db(REGISTRIES)
    .where({ id })
    .update({ last_check_at: new Date(), last_check: result.slice(0, 32) })
}

export async function storeEcrToken(id: number, token: string, expiresAt: Date): Promise<void> {
  await db(REGISTRIES)
    .where({ id })
    .update({ token_sealed: sealSecret(token), token_expires_at: expiresAt })
}

/** The opened basic secret (server-side use only). */
export function openRegistrySecret(r: RegistryRow): string | null {
  return openSecret(r.secret)
}
