// Deploy-location build types (Add an AWS deploy location). Shared by the store, the runner and
// the routes. Nothing secret lives in these shapes in the clear: the enrol code and the agent
// token sit sealed inside `made`.

export type LocationKind = 'build' | 'removal' | 'agent_update' | 'address_update'

export type LocationStatus =
  | 'planned'
  | 'running'
  | 'ready'
  | 'failed'
  | 'removing'
  | 'removed'
  | 'interrupted'

export type LocationStepKey =
  | 'network'
  | 'edge'
  | 'database'
  | 'machine'
  | 'wait'
  | 'pin'
  | 'enrol'
  | 'register'

/**
 * A removal row's steps: `driver` (the Hub records: driver row, empty database servers), then one
 * `part:<role>` per part the build made, in delete order.
 */
export type LocationRemovalStepKey = 'driver' | `part:${string}`

export interface LocationStepState {
  key: LocationStepKey | LocationRemovalStepKey
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  at: string | null
  note: string | null
}

/** What a build made, so a resume or a removal knows what is its own. */
export interface LocationMade {
  /** Managed resource ids by role (nivaro_hub_resources.id). */
  resources: Record<string, number>
  /** Resource ids the build adopted rather than made (a removal leaves these alone). */
  adopted: number[]
  /** Carried change ids by step (the change engine's rows). */
  change_ids: Record<string, number>
  /**
   * By change id: the role each of that change's request ops makes (null = not a create). A retry
   * plans only what is missing, so a later change's ops are not the plan step's own list.
   */
  change_roles?: Record<string, Array<string | null>>
  enrol_code_sealed?: string
  /** The shared database's master password the run made (sealed; never planned or hashed). */
  db_password_sealed?: string
  token_sealed?: string
  instance_id?: string
  elastic_ip?: string
  fingerprint?: string
}

export interface LocationBuildRow {
  id: number
  key: string
  connection_id: number
  kind: LocationKind
  driver_id: number | null
  status: LocationStatus
  plan: unknown
  plan_hash: string
  made: LocationMade
  steps: LocationStepState[]
  error_code: string | null
  error_text: string | null
  heartbeat_at: Date | null
  created_by: string | null
  created_at: Date
  updated_at: Date
}
