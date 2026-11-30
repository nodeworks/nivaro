/**
 * Hub images (0.2.8): on a machine the Hub built (HUB_AGENT_SELF_UPDATE=1), the Hub may add
 * image repositories from private registries to the ones a stack may name, beside the operator's
 * HUB_AGENT_IMAGES. PUT /v1/self/images replaces the list; it is kept in
 * `<state dir>/hub-images.json` (0600, a temp file renamed into place) and read at start. A
 * hand-run agent (self-update off) never has the route and never reads the file: its
 * HUB_AGENT_IMAGES stay the only images it runs.
 *
 * An entry is a whole repository (`registry.example.com/group/app`, exact match, like
 * HUB_AGENT_IMAGES) or a prefix ending in `/` (`registry.example.com/group/`: every repository
 * under it). A prefix must name its registry host (a dot, a port or `localhost`): a Docker Hub
 * prefix such as `library/` would open every public image. The list only widens which IMAGES a
 * stack may name; everything else is judged as before, and an image is still pinned by digest.
 * A file that cannot be read or parsed is the empty list (fewer images, never more).
 */
import nodeFs from 'node:fs'

export const HUB_IMAGES_FILE = 'hub-images.json'
export const MAX_HUB_IMAGES = 50

// The same grammar as config.ts REPO_RE (kept apart: config imports this module).
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const HOST =
  '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?'
const REPO = new RegExp(`^(?:${HOST}/)?${COMPONENT}(?:/${COMPONENT})*$`)
const PREFIX = new RegExp(`^${HOST}/(?:${COMPONENT}/)*$`)

/** A registry host as Docker reads one: a dot, a port, or `localhost`. */
function namesRegistry(entry: string): boolean {
  const first = entry.split('/')[0]
  return first.includes('.') || first.includes(':') || first === 'localhost'
}

/** One list entry: a whole repository, or a prefix ending in `/` that names a registry host. */
export function isHubImageEntry(e: unknown): e is string {
  if (typeof e !== 'string' || e.length > 255) return false
  if (e.endsWith('/')) return PREFIX.test(e) && namesRegistry(e)
  return REPO.test(e)
}

/** The list as given: valid entries, at most MAX_HUB_IMAGES, each once; else null. */
export function parseHubImages(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_HUB_IMAGES) return null
  const out: string[] = []
  for (const e of raw) {
    if (!isHubImageEntry(e)) return null
    if (!out.includes(e)) out.push(e)
  }
  return out
}

/** The stored list; any trouble reading or parsing it = none. */
export function readHubImages(readFile: (p: string) => string, file: string): string[] {
  try {
    return parseHubImages(JSON.parse(readFile(file))) ?? []
  } catch {
    return []
  }
}

export type ImagesFs = {
  writeFile(file: string, data: string, mode: number): void
  rename(from: string, to: string): void
}

export const realImagesFs: ImagesFs = {
  writeFile: (file, data, mode) => nodeFs.writeFileSync(file, data, { mode }),
  rename: (from, to) => nodeFs.renameSync(from, to)
}

/** Replaces the stored list: a temp file renamed into place, so a crash leaves the old one. */
export function writeHubImages(file: string, images: string[], fs: ImagesFs = realImagesFs): void {
  const tmp = `${file}.tmp`
  fs.writeFile(tmp, `${JSON.stringify(images)}\n`, 0o600)
  fs.rename(tmp, file)
}

/** Whether one Hub entry covers a repository (exact, or under a prefix). */
export function entryCovers(entry: string, repo: string): boolean {
  return entry.endsWith('/') ? repo.startsWith(entry) && repo.length > entry.length : entry === repo
}

/**
 * THE allow-list rule for a stack's image or extension repository: the operator's
 * HUB_AGENT_IMAGES (exact), or an entry of the Hub's list on a box the Hub built.
 */
export function repoAllowed(
  cfg: { images: readonly string[]; hubImages?: readonly string[] | null },
  repo: string
): boolean {
  if (cfg.images.includes(repo)) return true
  return (cfg.hubImages ?? []).some((e) => entryCovers(e, repo))
}
