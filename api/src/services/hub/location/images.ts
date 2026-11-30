// Hub deploy location (AWS): the images a location's box runs, pinned by digest.
//
// The boot script (user-data.ts) refuses any image that is not `<repo>@sha256:<64 hex>`, and the
// agent refuses an unpinned Redis / Postgres image, so every reference here carries a digest. They
// are part of the user data and therefore of a location plan's hash: a Hub release that moves a
// pin makes an older plan stale, and the agent update (Task 15) moves a running box to them.
//
// The digests below are placeholders until release: the release task writes the real index
// digests of the tags named here AND takes each one out of PLACEHOLDER_DIGESTS. Always the index
// (multi-arch manifest list) digest, never one platform's: every image here is built for amd64 and
// arm64, and the same pin must pull on an x86 box and on a Graviton one. While any pin a plan uses
// still has a listed digest, a location plan is priced but carries IMAGES_NOT_RELEASED as a
// blocker (its start is refused) and planAgentUpdate refuses, so a box is never built (and
// billed) that could not pull its images.

/** The agent version this Hub release ships with (the plan's default). */
export const LOCATION_AGENT_VERSION = '0.2.6'

/** Agent images a location plan may pin, by version. A version not listed is AGENT_VERSION_UNKNOWN. */
export const LOCATION_AGENT_IMAGES: Readonly<Record<string, string>> = {
  // set at release
  '0.2.6':
    'nodeworks/nivaro-hub-agent:0.2.6@sha256:505c23a8706c26c55e11243dc328441ad1d57b44b78441223cfe3fb734476309'
}

/** This release's agent image (the default version's). */
export const LOCATION_AGENT_IMAGE = LOCATION_AGENT_IMAGES[LOCATION_AGENT_VERSION] as string

/** Traefik v3 edge (set at release). */
export const LOCATION_TRAEFIK_IMAGE =
  'traefik:v3.5@sha256:882e8cfbdddf658cce392d6106161227007db4f9aa2f2bd4eb8cda886a86f197'

/** Bundled Redis for app stacks (set at release). */
export const LOCATION_REDIS_IMAGE =
  'redis:7-alpine@sha256:d46ad2fceea7bcbfd0b191f23c9b805e5cc41047e07ae80ce20c9c7bd70e00e7'

/** Bundled Postgres for app stacks, database choice C (set at release). */
export const LOCATION_POSTGRES_IMAGE =
  'postgres:16-alpine@sha256:164f83ba97e744631e57365a1e83215209ef7cc8cb79d3a2f234d5008b2da7a4'

/** Repositories the agent may move its own services to when it updates itself. */
export const LOCATION_SELF_IMAGES: readonly string[] = ['nodeworks/nivaro-hub-agent', 'traefik']

/**
 * Every digest above that is still a placeholder (exact match on `sha256:<hex>`). The release task
 * deletes a digest from this list in the same change that writes the real one into its pin; an
 * empty list means every pin is released.
 */
const PLACEHOLDER_DIGESTS: ReadonlySet<string> = new Set([
  'sha256:505c23a8706c26c55e11243dc328441ad1d57b44b78441223cfe3fb734476309',
  'sha256:882e8cfbdddf658cce392d6106161227007db4f9aa2f2bd4eb8cda886a86f197',
  'sha256:d46ad2fceea7bcbfd0b191f23c9b805e5cc41047e07ae80ce20c9c7bd70e00e7',
  'sha256:164f83ba97e744631e57365a1e83215209ef7cc8cb79d3a2f234d5008b2da7a4'
])

/** True when the reference's digest is one of the placeholders above. */
export function isPlaceholderPin(ref: string): boolean {
  const at = ref.lastIndexOf('@')
  return at >= 0 && PLACEHOLDER_DIGESTS.has(ref.slice(at + 1))
}

/**
 * The references among `refs` (default: every pin a location build uses) whose digest is still a
 * placeholder, in the order given. Empty once the release has set them.
 */
export function unreleasedLocationImages(
  refs: readonly string[] = [
    ...Object.values(LOCATION_AGENT_IMAGES),
    LOCATION_TRAEFIK_IMAGE,
    LOCATION_REDIS_IMAGE,
    LOCATION_POSTGRES_IMAGE
  ]
): string[] {
  return refs.filter(isPlaceholderPin)
}
