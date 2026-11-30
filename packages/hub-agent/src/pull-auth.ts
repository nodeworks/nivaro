/**
 * Pull credentials per request (0.2.8). The Hub keeps private-registry credentials sealed and
 * hands them over only for the request that needs them: `PUT /v1/stacks/:name`, `POST
 * …/restart` and `POST …/scale` take an optional header
 *
 *   X-Hub-Pull-Auth: base64url(JSON {"<registry host>": {"username": "…", "password": "…"}})
 *
 * The agent uses an entry, for its own registry only, as the X-Registry-Auth of the image pulls
 * and service writes of THAT request (the Engine API form of `docker stack deploy
 * --with-registry-auth`; swarm keeps it in its encrypted raft store so its nodes can pull). It
 * beats HUB_AGENT_REGISTRY_AUTH_FILE for that host and is never written to a file, logged or
 * answered. The scope is an AsyncLocalStorage: every pull and service write the request makes
 * (in the write queue too: a promise continuation keeps the context it was queued in) sees it,
 * and nothing else does.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

export const PULL_AUTH_HEADER = 'x-hub-pull-auth'
/** Decoded JSON cap: an ECR token is about 2–3 KB; ten hosts fit with room to spare. */
export const PULL_AUTH_MAX_BYTES = 16 * 1024
export const PULL_AUTH_MAX_HOSTS = 10

export type PullCredential = { username: string; password: string }
/** Lower-case registry host[:port] (`docker.io` for Docker Hub) → its credential. */
export type PullAuth = Readonly<Record<string, PullCredential>>

const HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::[0-9]{1,5})?$/
// Printable, no control characters; a docker user name never holds a colon (user:password).
const USER_RE = /^[\x21-\x39\x3b-\x7e]{1,256}$/
const PASSWORD_RE = /^[\x20-\x7e]{1,8192}$/

export class PullAuthError extends Error {
  readonly code = 'PULL_AUTH_INVALID'
  constructor() {
    super('PULL_AUTH_INVALID')
    this.name = 'PullAuthError'
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * The header's credentials, or null when there is no header. Throws PullAuthError for anything
 * else than the documented shape (never naming a value).
 */
export function parsePullAuth(header: string | string[] | undefined): PullAuth | null {
  if (header === undefined) return null
  if (typeof header !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(header))
    throw new PullAuthError()
  const bytes = Buffer.from(header, 'base64url')
  if (bytes.length === 0 || bytes.length > PULL_AUTH_MAX_BYTES) throw new PullAuthError()
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new PullAuthError()
  }
  if (!isPlainObject(parsed)) throw new PullAuthError()
  const hosts = Object.keys(parsed)
  if (hosts.length === 0 || hosts.length > PULL_AUTH_MAX_HOSTS) throw new PullAuthError()
  const out: Record<string, PullCredential> = {}
  for (const host of hosts) {
    const entry = parsed[host]
    if (!HOST_RE.test(host) || !isPlainObject(entry)) throw new PullAuthError()
    const keys = Object.keys(entry)
    if (keys.length !== 2 || !keys.includes('username') || !keys.includes('password'))
      throw new PullAuthError()
    const { username, password } = entry
    if (typeof username !== 'string' || !USER_RE.test(username)) throw new PullAuthError()
    if (typeof password !== 'string' || !PASSWORD_RE.test(password)) throw new PullAuthError()
    out[host] = { username, password }
  }
  return Object.freeze(out)
}

const scope = new AsyncLocalStorage<PullAuth>()

/** Runs `fn` with these credentials in reach of every pull and service write it makes. */
export function withPullAuth<T>(
  auth: PullAuth | null | undefined,
  fn: () => Promise<T>
): Promise<T> {
  return auth ? scope.run(auth, fn) : fn()
}

/** The credential this request carries for `registry` (lower-case host[:port]), or null. */
export function requestCredential(registry: string): PullCredential | null {
  const auth = scope.getStore()
  if (!auth) return null
  return Object.hasOwn(auth, registry) ? (auth[registry] as PullCredential) : null
}
