// Private registry images (#15): THE allow-list rules, pure. Twin of the agent's
// packages/hub-agent/src/hub-images.ts (entry grammar and matching) and extensions.ts registryOf
// (which registry a repository pulls from); hub-registries-allow.test.ts compares them.
//
// An entry is a whole repository (`registry.example.com/group/app`, exact) or a prefix ending in
// `/` (`registry.example.com/group/`: every repository under it). A prefix must name its registry
// host (a dot, a port or `localhost`), so a Docker Hub prefix such as `library/` can never open
// every public image. A Docker Hub repository is written without a host (`acme/app`).

const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const HOST =
  '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?'
const REPO = new RegExp(`^(?:${HOST}/)?${COMPONENT}(?:/${COMPONENT})*$`)
const PREFIX = new RegExp(`^${HOST}/(?:${COMPONENT}/)*$`)
const HOST_RE = new RegExp(`^${HOST}$`)

export const MAX_REGISTRY_REPOSITORIES = 50
/** Docker Hub's registry name (repositories on it carry no host). */
export const DOCKER_HUB = 'docker.io'

function namesRegistry(entry: string): boolean {
  const first = entry.split('/')[0]
  return first.includes('.') || first.includes(':') || first === 'localhost'
}

/** A registry host as stored: lower-case `host[:port]`, `docker.io` for Docker Hub. */
export function isRegistryHost(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 255 && HOST_RE.test(v)
}

/** One allow-list entry: a whole repository, or a prefix ending in `/` naming a registry host. */
export function isRepositoryEntry(e: unknown): e is string {
  if (typeof e !== 'string' || e.length > 255) return false
  if (e.endsWith('/')) return PREFIX.test(e) && namesRegistry(e)
  return REPO.test(e)
}

/** The registry a repository pulls from: its first part when that names a host, else Docker Hub. */
export function registryOf(repo: string): string {
  const first = repo.split('/')[0]
  if (repo.includes('/') && namesRegistry(first)) return first.toLowerCase()
  return DOCKER_HUB
}

/** The repository of `<repo>[:<tag>]@sha256:<hex>` or `<repo>`. */
export function repoOfImage(ref: string): string {
  const at = ref.indexOf('@')
  const noDigest = at === -1 ? ref : ref.slice(0, at)
  const slash = noDigest.lastIndexOf('/')
  const colon = noDigest.lastIndexOf(':')
  return colon > slash ? noDigest.slice(0, colon) : noDigest
}

/** Whether an entry covers a repository (exact, or under a prefix). */
export function entryCovers(entry: string, repo: string): boolean {
  return entry.endsWith('/') ? repo.startsWith(entry) && repo.length > entry.length : entry === repo
}

/** An entry belongs to the registry it is listed under (a Docker Hub entry has no host). */
export function entryOfRegistry(entry: string, registry: string): boolean {
  if (registry === DOCKER_HUB) return !entry.endsWith('/') && registryOf(entry) === DOCKER_HUB
  return entry.startsWith(`${registry}/`)
}

export interface AllowRow {
  registry: string
  repositories: string[]
}

/** The rows' entry covering `repo`, or null. */
export function coveringRow<T extends AllowRow>(rows: readonly T[], repo: string): T | null {
  const registry = registryOf(repo)
  for (const r of rows)
    if (r.registry === registry && r.repositories.some((e) => entryCovers(e, repo))) return r
  return null
}

export interface RegistryRefusal {
  code: 'IMAGE_NOT_IN_REGISTRY_LIST'
  message: string
}

/**
 * THE Hub rule for the app image a stack on a driver may run: the Hub's own image repository
 * (HUB_IMAGE) always, and a repository the agent's operator listed itself (`operatorImages`,
 * health `images`: a hand-run agent's HUB_AGENT_IMAGES, so an image a rollback recorded keeps
 * working); anything else only when one of the driver's registry rows lists it.
 */
export function registryRefusal(
  rows: readonly AllowRow[],
  imageOrRepo: string,
  hubRepo: string,
  operatorImages: readonly string[] = []
): RegistryRefusal | null {
  const repo = repoOfImage(imageOrRepo)
  if (repo === hubRepo || operatorImages.includes(repo)) return null
  if (coveringRow(rows, repo)) return null
  return {
    code: 'IMAGE_NOT_IN_REGISTRY_LIST',
    message: `${repo} is not on this deploy driver's list of private registry images: add it (or a prefix that covers it) under Private registries on the driver first.`
  }
}

/** Every entry of the rows, each once, in order (what a box the Hub built is told). */
export function allEntries(rows: readonly AllowRow[]): string[] {
  const out: string[] = []
  for (const r of rows) for (const e of r.repositories) if (!out.includes(e)) out.push(e)
  return out
}
