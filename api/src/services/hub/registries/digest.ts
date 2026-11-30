// Private registry images (#15): a version tag's index digest on a private registry, so a
// promotion pins `<repository>@sha256:…` exactly like it pins the Hub image from Docker Hub.
//
// `HEAD https://<registry>/v2/<path>/manifests/<tag>` (index and manifest media types accepted),
// signing in the way the registry asks (401 + WWW-Authenticate): Basic with the row's credential,
// or the token flow (Bearer realm/service/scope: GET the realm with Basic, then retry with the
// token). Every request goes through safeFetch (https only, private addresses refused unless
// SSRF_ALLOW_HOSTS lists them; a redirect to another origin drops Authorization), bounded, and the
// answer is read only for its status, the digest header and a token. Answers the digest, null
// when the tag is not there, and throws DigestError otherwise (a code and a sentence, never the
// registry's text).
import { safeFetch } from '../../../lib/ssrf.js'
import { DOCKER_HUB, registryOf } from './allow.js'

export const DIGEST_TIMEOUT_MS = 15_000

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json'
].join(', ')

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const DIGEST_RE = /^sha256:[a-f0-9]{64}$/

export class DigestError extends Error {
  constructor(
    readonly code: 'REGISTRY_UNREACHABLE' | 'REGISTRY_REFUSED' | 'REGISTRY_BAD_ANSWER',
    message: string
  ) {
    super(message)
    this.name = 'DigestError'
  }
}

export type DigestFetch = (
  url: string,
  init: { method: string; headers: Record<string, string> }
) => Promise<Response>

const defaultFetch: DigestFetch = (url, init) =>
  safeFetch(url, { ...init, timeoutMs: DIGEST_TIMEOUT_MS, redirect: 'follow' })

/** `key="value"` pairs of a WWW-Authenticate challenge. */
function challenge(
  header: string | null
): { scheme: string; params: Record<string, string> } | null {
  if (!header) return null
  const m = /^\s*(\w+)\s*(.*)$/.exec(header)
  if (!m) return null
  const params: Record<string, string> = {}
  for (const p of m[2].matchAll(/(\w+)="([^"]*)"/g)) params[p[1].toLowerCase()] = p[2]
  return { scheme: m[1].toLowerCase(), params }
}

/** Fixed sign-in hosts of well-known registries (compared exactly). */
const KNOWN_REALMS: Readonly<Record<string, string>> = {
  'registry-1.docker.io': 'auth.docker.io'
}

/** Suffixes shared by strangers: a GitLab realm is never one of these. */
const SHARED_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'com.au', 'co.nz', 'co.jp', 'com.br'])

/**
 * Where a registry may send the Hub to sign in, compared EXACTLY (no "same site" guess, which a
 * shared suffix such as *.co.uk or a shared registry domain such as *.azurecr.io would let a
 * stranger's host pass): the registry's own host (ACR, GHCR, Quay, Artifact Registry, Harbor…),
 * Docker Hub's fixed auth host, or GitLab's convention `registry.<host>` → `<host>`.
 */
export function realmAllowed(realmHost: string, registryHost: string): boolean {
  const a = realmHost.toLowerCase()
  const b = registryHost.toLowerCase().replace(/:\d+$/, '')
  if (a === b) return true
  if (KNOWN_REALMS[b] === a) return true
  if (b.startsWith('registry.')) {
    const rest = b.slice('registry.'.length)
    return a === rest && rest.includes('.') && !SHARED_SUFFIXES.has(rest)
  }
  return false
}

const basic = (c: { username: string; password: string }) =>
  `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`

async function drain(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined)
}

/**
 * The tag's digest on the repository's registry (`registry.example.com/group/app` + `0.3.230`).
 * `credential` null = anonymous.
 */
export async function registryDigest(
  repo: string,
  tag: string,
  credential: { username: string; password: string } | null,
  doFetch: DigestFetch = defaultFetch
): Promise<string | null> {
  if (!TAG_RE.test(tag)) throw new DigestError('REGISTRY_BAD_ANSWER', 'That is not a version tag.')
  const registry = registryOf(repo)
  const host = registry === DOCKER_HUB ? 'registry-1.docker.io' : registry
  let path = registry === DOCKER_HUB ? repo : repo.slice(registry.length + 1)
  if (registry === DOCKER_HUB && !path.includes('/')) path = `library/${path}`
  const url = `https://${host}/v2/${path}/manifests/${encodeURIComponent(tag)}`
  const unreachable = () =>
    new DigestError('REGISTRY_UNREACHABLE', `The Hub could not reach ${registry} to read ${tag}.`)

  const head = async (auth: string | null) => {
    try {
      return await doFetch(url, {
        method: 'HEAD',
        headers: { accept: ACCEPT, ...(auth ? { authorization: auth } : {}) }
      })
    } catch {
      throw unreachable()
    }
  }

  let res = await head(null)
  if (res.status === 401) {
    await drain(res)
    const c = challenge(res.headers.get('www-authenticate'))
    if (c?.scheme === 'basic') {
      if (!credential)
        throw new DigestError(
          'REGISTRY_REFUSED',
          `${registry} needs a sign-in the Hub does not have.`
        )
      res = await head(basic(credential))
    } else if (c?.scheme === 'bearer' && c.params.realm) {
      let realm: URL
      try {
        realm = new URL(c.params.realm)
      } catch {
        throw new DigestError(
          'REGISTRY_BAD_ANSWER',
          `${registry} named a sign-in address the Hub cannot use.`
        )
      }
      if (realm.protocol === 'https:' && !realmAllowed(realm.hostname, host))
        throw new DigestError(
          'REGISTRY_BAD_ANSWER',
          `${registry} asked the Hub to sign in at another host (${realm.hostname}); the Hub sends its token only to the registry’s own host.`
        )
      if (realm.protocol !== 'https:')
        throw new DigestError(
          'REGISTRY_BAD_ANSWER',
          `${registry} asked the Hub to sign in over plain http.`
        )
      if (c.params.service) realm.searchParams.set('service', c.params.service)
      realm.searchParams.set('scope', c.params.scope ?? `repository:${path}:pull`)
      let tokenRes: Response
      try {
        tokenRes = await doFetch(realm.toString(), {
          method: 'GET',
          headers: {
            accept: 'application/json',
            ...(credential ? { authorization: basic(credential) } : {})
          }
        })
      } catch {
        throw unreachable()
      }
      if (tokenRes.status === 401 || tokenRes.status === 403) {
        await drain(tokenRes)
        throw new DigestError(
          'REGISTRY_REFUSED',
          `${registry} refused the Hub's sign-in: check the saved token.`
        )
      }
      let token = ''
      try {
        const body = (await tokenRes.json()) as { token?: unknown; access_token?: unknown }
        token =
          typeof body.token === 'string'
            ? body.token
            : typeof body.access_token === 'string'
              ? body.access_token
              : ''
      } catch {
        token = ''
      }
      if (!token)
        throw new DigestError(
          'REGISTRY_BAD_ANSWER',
          `${registry} answered its sign-in without a token.`
        )
      res = await head(`Bearer ${token}`)
    } else throw new DigestError('REGISTRY_REFUSED', `${registry} refused the Hub.`)
  }
  await drain(res)
  if (res.status === 404) return null
  if (res.status === 401 || res.status === 403)
    throw new DigestError(
      'REGISTRY_REFUSED',
      `${registry} refused the Hub's sign-in: check the saved token.`
    )
  if (res.status < 200 || res.status >= 300)
    throw new DigestError('REGISTRY_BAD_ANSWER', `${registry} answered ${res.status} for ${tag}.`)
  const digest = res.headers.get('docker-content-digest')?.trim() ?? ''
  if (!DIGEST_RE.test(digest))
    throw new DigestError('REGISTRY_BAD_ANSWER', `${registry} answered ${tag} without a digest.`)
  return digest
}

export type RegistryCheck = 'ok' | 'refused' | 'unreachable' | 'bad_answer'

/**
 * "Check" on a registry row: signs in the way the registry asks for its API root (`GET /v2/`,
 * then Basic or the token flow without a scope) with the row's credential. A public row is ok
 * when the root answers at all. Never reads more than the status.
 */
export async function checkRegistry(
  registry: string,
  credential: { username: string; password: string } | null,
  doFetch: DigestFetch = defaultFetch
): Promise<RegistryCheck> {
  const host = registry === DOCKER_HUB ? 'registry-1.docker.io' : registry
  const get = (url: string, auth: string | null) =>
    doFetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...(auth ? { authorization: auth } : {}) }
    })
  try {
    const root = `https://${host}/v2/`
    let res = await get(root, null)
    await drain(res)
    if (res.status >= 200 && res.status < 300) return 'ok'
    if (res.status !== 401) return 'bad_answer'
    if (!credential) return 'refused'
    const c = challenge(res.headers.get('www-authenticate'))
    if (c?.scheme === 'basic') res = await get(root, basic(credential))
    else if (c?.scheme === 'bearer' && c.params.realm) {
      const realm = new URL(c.params.realm)
      if (realm.protocol !== 'https:' || !realmAllowed(realm.hostname, host)) return 'bad_answer'
      if (c.params.service) realm.searchParams.set('service', c.params.service)
      res = await get(realm.toString(), basic(credential))
    } else return 'refused'
    await drain(res)
    if (res.status === 401 || res.status === 403) return 'refused'
    return res.status >= 200 && res.status < 300 ? 'ok' : 'bad_answer'
  } catch {
    return 'unreachable'
  }
}

/**
 * The digest of `repo:tag` read with the driver's own row for that registry (its credential;
 * anonymous for a public one). Throws DigestError / PullAuthError.
 */
export async function driverImageDigest(
  driverId: number,
  repo: string,
  tag: string,
  deps: { doFetch?: DigestFetch } & import('./pull-auth.js').PullAuthDeps = {}
): Promise<string | null> {
  const { listRegistries } = await import('./store.js')
  const { coveringRow } = await import('./allow.js')
  const { credentialOf } = await import('./pull-auth.js')
  const row = coveringRow(await listRegistries(driverId), repo)
  const cred = row ? await credentialOf(row, deps) : null
  return registryDigest(repo, tag, cred, deps.doFetch)
}
