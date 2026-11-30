import { api } from '@/lib/api'

/**
 * Private registries of a Docker driver (Hub agent 0.2.8): /api/hub/drivers/:id/registries and
 * the stack's image repository. The token or password is write-only: the Hub answers
 * `secret_set`, never the value.
 */

export type RegistryKind = 'basic' | 'ecr' | 'none'

export interface DriverRegistry {
  id: number
  driver_id: number
  registry: string
  kind: RegistryKind
  username: string | null
  secret_set: boolean
  repositories: string[]
  connection_id: number | null
  region: string | null
  token_expires_at: string | null
  last_check_at: string | null
  last_check: string | null
  /** After a change: whether a box the Hub built was told the new list (null = not such a box). */
  agent_synced?: boolean | null
}

export interface RegistryDraft {
  registry: string
  kind: RegistryKind
  username: string
  /** '' on an edit keeps the stored one. */
  secret: string
  repositories: string[]
  connection_id: number | null
}

export const registryKeys = {
  list: (driverId: number) => ['hub-registries', driverId] as const
}

const data = <T>(r: { data: { data: T } }) => r.data.data

export const fetchRegistries = (driverId: number) =>
  api
    .get<{ data: DriverRegistry[] }>(`/hub/drivers/${driverId}/registries`)
    .then((r) => data(r) ?? [])

function bodyOf(d: RegistryDraft, edit: boolean) {
  return {
    ...(edit ? {} : { registry: d.registry.trim().toLowerCase() }),
    kind: d.kind,
    ...(d.kind === 'basic' ? { username: d.username.trim() } : {}),
    ...(d.kind === 'basic' && d.secret ? { secret: d.secret } : {}),
    ...(d.kind === 'ecr' ? { connection_id: d.connection_id } : {}),
    repositories: d.repositories
  }
}

export const createRegistry = (driverId: number, d: RegistryDraft) =>
  api
    .post<{ data: DriverRegistry }>(`/hub/drivers/${driverId}/registries`, bodyOf(d, false))
    .then(data)

export const updateRegistry = (driverId: number, id: number, d: RegistryDraft) =>
  api
    .patch<{ data: DriverRegistry }>(`/hub/drivers/${driverId}/registries/${id}`, bodyOf(d, true))
    .then(data)

export const deleteRegistry = (driverId: number, id: number) =>
  api.delete(`/hub/drivers/${driverId}/registries/${id}`)

export const checkRegistry = (driverId: number, id: number) =>
  api
    .post<{ data: { result: string } }>(`/hub/drivers/${driverId}/registries/${id}/check`, {})
    .then((r) => data(r).result)

export const setStackImage = (envId: number, repository: string | null) =>
  api.put(`/hub/environments/${envId}/stack/image`, { image_repository: repository })

/** The repositories as typed: one per line or comma, trimmed, lower-case, each once. */
export function repositoriesOf(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[\n,]/)) {
    const v = raw.trim().toLowerCase()
    if (v && !out.includes(v)) out.push(v)
  }
  return out
}

export const CHECK_WORDS: Record<string, string> = {
  ok: 'Signed in',
  refused: 'Refused the sign-in',
  unreachable: 'Did not answer',
  bad_answer: 'Answered something unexpected'
}

export const KIND_WORDS: Record<RegistryKind, string> = {
  basic: 'User name and token',
  ecr: 'Amazon ECR',
  none: 'Public (no sign-in)'
}
