import { api } from '@/lib/api'

/**
 * Hub runbooks + incident copilot (routes/hub-runbooks.ts). A runbook is a named list of steps,
 * each an action the Hub already does from a button; every step runs through that button's own
 * route as the person who starts it. Times travel as UTC ISO strings.
 */

export type ArgType = 'int' | 'text' | 'choice' | 'version'
export type Audience = 'admins' | 'owners' | 'on_call'

export interface ArgSpec {
  name: string
  label: string
  type: ArgType
  required: boolean
  min?: number
  max?: number
  max_length?: number
  options?: string[]
  default?: string | number
  help?: string
}

export interface ActionInfo {
  key: string
  label: string
  access: 'admin' | 'owner'
  docker: boolean
  incident: 'required' | null
  args: ArgSpec[]
}

export type Binding = string | number | { param: string }

export interface RunbookDef {
  id: number | null
  key: string
  name: string
  description: string | null
  app_id: number | null
  environment_id: number | null
  params: ArgSpec[]
  steps: Array<{
    action: string
    args: Record<string, Binding>
    on_fail: 'stop' | 'continue'
    if_not_allowed?: 'block' | 'skip'
  }>
  audience: Audience[]
  approval: boolean
  cooldown_minutes: number
  max_per_hour: number
  enabled: boolean
  builtin: boolean
  rev: number
}

export interface EnvRunbook {
  key: string
  name: string
  description: string | null
  builtin: boolean
  enabled: boolean
  approval: boolean
  audience: Audience[]
  params: ArgSpec[]
  steps: Array<{ action: string; label: string }>
  can_run: boolean
  admin_steps: number
}

export interface PlanStep {
  index: number
  action: string
  label: string
  text: string
  args: Record<string, string | number>
  on_fail: 'stop' | 'continue'
  access: 'admin' | 'owner'
  /** You may not run it and the runbook lets it be skipped for you. */
  skip?: boolean
  allowed: boolean
  why: string | null
}

export interface RunbookPlan {
  runbook: { key: string; name: string; rev: number; builtin: boolean; description: string | null }
  app_id: number
  environment: { id: number; key: string }
  incident_id: number | null
  params: Record<string, string | number>
  steps: PlanStep[]
  blockers: Array<{ code: string; text: string }>
  approval: boolean
  confirm: string
  next_start_at: string | null
  as: Audience[]
  plan_hash: string
}

export type RunStatus =
  | 'awaiting_approval'
  | 'approved'
  | 'declined'
  | 'expired'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export interface StepResult {
  index: number
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'
  started_at: string | null
  finished_at: string | null
  ok?: boolean
  code?: string | null
  message?: string | null
  link?: string | null
}

export interface RunRow {
  id: number
  runbook_key: string
  runbook_name: string
  app_id: number
  environment_id: number
  environment_key: string | null
  incident_id: number | null
  status: RunStatus
  params: Record<string, string | number>
  plan: Array<Omit<PlanStep, 'allowed' | 'why'>>
  steps: StepResult[]
  step_index: number
  error_code: string | null
  error: string | null
  requested_by: string | null
  requested_by_name: string | null
  approved_by_name: string | null
  declined_by_name: string | null
  started_by_name: string | null
  decision_note: string | null
  requested_at: string | null
  started_at: string | null
  finished_at: string | null
  approval_expires_at: string | null
  /** Until when a failed or interrupted run may be resumed (then only closed). */
  resumable_until: string | null
  start_log: string[]
}

export type CandidateKind =
  | 'deploy'
  | 'rollback'
  | 'shared_upgrade'
  | 'config_promotion'
  | 'move'
  | 'scale'
  | 'resource_change'
  | 'drift'
  | 'certificate'
  | 'provider'
  | 'new_errors'
  | 'capacity'
  | 'smoke_failed'

export interface Candidate {
  id: string
  kind: CandidateKind
  title: string
  at: string
  environment_id: number | null
  environment_key: string | null
  scope: 'environment' | 'shared' | 'connection' | 'app'
  failed: boolean
  score: number
  evidence: string[]
  suggestion: {
    label: string
    runbook?: { key: string; environment_id: number; params?: Record<string, string | number> }
    link?: string
  } | null
}

export interface LikelyCause {
  incident_id: number
  window: { from: string; to: string }
  candidates: Candidate[]
  skipped: string[]
  looked_at: number
  ai_available: boolean
}

export const runbookKeys = {
  all: () => ['hub-runbooks'] as const,
  library: () => ['hub-runbooks', 'library'] as const,
  env: (envId: number) => ['hub-runbooks', 'env', envId] as const,
  runs: () => ['hub-runbooks', 'runs'] as const,
  envRuns: (envId: number) => ['hub-runbooks', 'runs', 'env', envId] as const,
  incidentRuns: (id: number) => ['hub-runbooks', 'runs', 'incident', id] as const,
  run: (id: number) => ['hub-runbooks', 'run', id] as const,
  cause: (incidentId: number) => ['hub-incidents', 'likely-cause', incidentId] as const
}

const data = <T>(p: Promise<{ data: { data: T } }>) => p.then((r) => r.data.data)

export const fetchLibrary = () =>
  data<{ runbooks: RunbookDef[]; actions: ActionInfo[] }>(api.get('/hub/runbooks'))
export const fetchActions = () => data<ActionInfo[]>(api.get('/hub/runbooks/actions'))
export const fetchEnvRunbooks = (envId: number) =>
  data<EnvRunbook[]>(api.get(`/hub/environments/${envId}/runbooks`))
export const planRunbook = (
  envId: number,
  key: string,
  body: { params?: Record<string, unknown>; incident_id?: number | null }
) =>
  data<RunbookPlan>(
    api.post(`/hub/environments/${envId}/runbooks/${encodeURIComponent(key)}/plan`, body)
  )
export const startRunbook = (
  envId: number,
  key: string,
  body: {
    params?: Record<string, unknown>
    incident_id?: number | null
    plan_hash: string
    confirm: string
  }
) =>
  data<RunRow>(
    api.post(`/hub/environments/${envId}/runbooks/${encodeURIComponent(key)}/runs`, body)
  )
export const fetchRuns = () => data<RunRow[]>(api.get('/hub/runbook-runs'))
export const fetchEnvRuns = (envId: number) =>
  data<RunRow[]>(api.get(`/hub/environments/${envId}/runbook-runs`))
export const fetchIncidentRuns = (id: number) =>
  data<RunRow[]>(api.get(`/hub/incidents/${id}/runbook-runs`))
export const fetchRun = (id: number) => data<RunRow>(api.get(`/hub/runbook-runs/${id}`))
export const planResume = (id: number) =>
  data<{ plan: RunbookPlan; resumable_until: string | null }>(
    api.post(`/hub/runbook-runs/${id}/resume/plan`, {})
  )
export const runAction = (
  id: number,
  action: 'approve' | 'decline' | 'start' | 'resume' | 'cancel',
  body: Record<string, unknown> = {}
) => data<RunRow>(api.post(`/hub/runbook-runs/${id}/${action}`, body))
export const saveRunbook = (def: Record<string, unknown>, existing: boolean) =>
  data<RunbookDef>(
    existing
      ? api.put(`/hub/runbooks/${encodeURIComponent(String(def.key))}`, def)
      : api.post('/hub/runbooks', def)
  )
export const deleteRunbook = (key: string) =>
  data<{ key: string }>(api.delete(`/hub/runbooks/${encodeURIComponent(key)}`))
export const fetchLikelyCause = (incidentId: number) =>
  data<LikelyCause>(api.get(`/hub/incidents/${incidentId}/likely-cause`))
export const summarizeCause = (incidentId: number) =>
  data<{ summary: string; model: string | null; label: string }>(
    api.post(`/hub/incidents/${incidentId}/likely-cause/summary`, {})
  )

export const RUN_STATUS_WORDS: Record<RunStatus, string> = {
  awaiting_approval: 'Waiting for approval',
  approved: 'Approved — ready to start',
  declined: 'Declined',
  expired: 'Approval ran out',
  running: 'Running',
  cancelling: 'Stopping',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted'
}

export const AUDIENCE_WORDS: Record<Audience, string> = {
  admins: 'Administrators',
  owners: 'App owners',
  on_call: 'Person on call'
}

/** Live (still changing) run states: the page polls them. */
export const isLive = (s: RunStatus) => s === 'running' || s === 'cancelling'
