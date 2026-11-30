// Deploy-location build types (Add an AWS deploy location). Shared by the store, the runner and
// the routes. Nothing secret lives in these shapes in the clear: the enrol code and the agent
// token sit sealed inside `made`.

export type LocationKind =
  | 'build'
  | 'removal'
  | 'agent_update'
  | 'address_update'
  | 'reboot'
  // loccost: a machine type change (resize.ts) and Retry machine (machine-replace.ts).
  | 'resize'
  | 'machine_replace'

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
  // A Neon shared database: the Neon project, on the Neon connection (plan step connection_id).
  | 'neon_database'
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

/** A reboot row's steps (Hub agent 0.2.8, reboot.ts), in run order. */
export type LocationRebootStepKey =
  | 'notify'
  | 'banner'
  | 'reboot'
  | 'wait'
  | 'stacks'
  | 'smoke'
  | 'banner_clear'

/** A resize or a machine replacement's steps (loccost: resize.ts, machine-replace.ts). */
export type LocationMachineStepKey =
  | 'notify'
  | 'banner'
  | 'resize'
  | 'machine'
  | 'retire'
  | 'wait'
  | 'pin'
  | 'enrol'
  | 'move'
  | 'repin'
  | 'stacks'
  | 'smoke'
  | 'banner_clear'

export interface LocationStepState {
  key: LocationStepKey | LocationRemovalStepKey | LocationRebootStepKey | LocationMachineStepKey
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
  /**
   * By role: the resource row a create inserted whose change ended before the part was made. The
   * provider may have made it anyway (EC2 answered RunInstances, then the wait failed), tagged
   * with that row and created with that row's client token: a re-planned step re-applies THIS
   * row instead of inserting a new one, so the tag lookup and the token find what was made.
   */
  pending?: Record<string, number>
  enrol_code_sealed?: string
  /** The shared database's master password the run made (sealed; never planned or hashed). */
  db_password_sealed?: string
  token_sealed?: string
  /**
   * Azure: the throwaway OpenSSH public key the VM was made with when the person gave none
   * (public; its private half was never kept).
   */
  ssh_public_key?: string
  /** AWS: the EC2 instance id; Azure: the VM's ARM id. */
  instance_id?: string
  /** The box's public address (AWS: its elastic IP; Azure: its public IP). */
  elastic_ip?: string
  fingerprint?: string
  /** loccost: a machine run is done with the box and only re-applies stacks (reboot-live.ts). */
  machine_done?: boolean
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
