import { api } from '@/lib/api'

/**
 * Hub as code (routes/hub-code.ts): the Hub's setup in a Git repository. Export writes it as
 * YAML (natural keys, never secrets); a plan compares a commit with the live Hub; an apply makes
 * every change through the Hub's own pages' routes as the person who confirms it.
 */

export type OpAction = 'create' | 'update' | 'delete' | 'not_in_repo' | 'read_only'

export interface FieldChange {
  field: string
  before: unknown
  after: unknown
}

export interface PlanOp {
  id: string
  kind: string
  app: string | null
  name: string
  label: string
  action: OpAction
  changes: FieldChange[]
  after: Record<string, unknown> | null
  before: Record<string, unknown> | null
  safe: boolean
  /** Why this change always waits for a person (it loosens a control), when its kind is safe. */
  confirm_why?: string | null
}

export interface PlanRefusal {
  id?: string
  file?: string
  code: string
  message: string
}

export interface CodePlan {
  source: { ref: string | null; sha: string | null; files: number }
  ops: PlanOp[]
  refusals: PlanRefusal[]
  counts: Record<OpAction | 'unchanged', number>
  hash: string
  kinds: string[]
}

export interface StepResult {
  op: string
  label: string
  what: string
  method: string
  path: string
  status: number | null
  ok: boolean
  code?: string | null
  message?: string | null
  at: string
}

export type RunStatus =
  | 'planned'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'stale'
  | 'interrupted'
  | 'cancelled'
  | 'exported'
  | 'unchanged'

export interface CodeRun {
  id: number
  kind: 'export' | 'apply'
  status: RunStatus
  trigger: string
  source_ref: string | null
  source_sha: string | null
  mr_iid: number | null
  branch: string | null
  plan: CodePlan | null
  plan_hash: string | null
  steps: StepResult[]
  ops_total: number
  ops_done: number
  error_code: string | null
  error: string | null
  acted_as: string | null
  started_at: string | null
  finished_at: string | null
  created_at: string | null
  markdown?: string | null
}

export interface KindInfo {
  key: string
  label: string
  section: string
  file: string
  mode: 'apply' | 'read-only'
  read_only_why: string | null
  safe: boolean
  deletable: boolean
}

export interface CodeSettings {
  source: 'connection' | 'target' | null
  source_id: number | null
  project: string
  branch: string
  folder: string
  allow_delete: string[]
  auto_apply: boolean
  auto_apply_kinds: string[]
  auto_apply_key: 'set' | null
  auto_apply_key_hint: string | null
  webhook_secret: 'set' | null
  webhook_secret_hint: string | null
  configured: boolean
  updated_at: string | null
}

export interface SettingsAnswer {
  settings: CodeSettings
  kinds: KindInfo[]
  sources: {
    connections: Array<{ id: number; name: string; status: string }>
    targets: Array<{ id: number; name: string }>
  }
  webhook_url: string | null
}

export interface CodeState {
  main_sha: string | null
  main_seen_at: string | null
  drift: { sha: string | null; checked_at: string; counts: Record<string, number> } | null
  last_webhook_at: string | null
}

export interface StatusAnswer {
  settings: CodeSettings
  state: CodeState
  runs: CodeRun[]
  events: Array<{
    id: number
    kind: string
    mr_iid: number | null
    sha: string | null
    outcome: string | null
    at: string | null
  }>
}

export const codeKeys = {
  all: ['hub', 'code'] as const,
  settings: () => ['hub', 'code', 'settings'] as const,
  status: () => ['hub', 'code', 'status'] as const,
  run: (id: number) => ['hub', 'code', 'run', id] as const
}

const data = <T>(r: { data: { data: T } }) => r.data.data

export const fetchSettings = () => api.get('/hub/code/settings').then(data<SettingsAnswer>)
export const fetchStatus = () => api.get('/hub/code/status').then(data<StatusAnswer>)
export const fetchRun = (id: number) => api.get(`/hub/code/runs/${id}`).then(data<CodeRun>)

export const saveSettings = (body: Record<string, unknown>) =>
  api.put('/hub/code/settings', body).then(data<{ settings: CodeSettings }>)
export const newWebhookSecret = () =>
  api.post('/hub/code/webhook-secret').then(data<{ secret: string; webhook_url: string | null }>)
export const exportToGit = () =>
  api
    .post('/hub/code/export')
    .then(
      data<{ run: CodeRun; changed: number; mr: { iid: number; web_url: string | null } | null }>
    )
export const planBranch = (ref?: string) =>
  api.post('/hub/code/plan', ref ? { ref } : {}).then(data<{ run: CodeRun }>)
export const checkDrift = () =>
  api
    .post('/hub/code/drift/plan')
    .then(data<{ sha: string | null; plan: CodePlan | null; note?: string }>)
export const startRun = (id: number, confirm: string, plan_hash: string) =>
  api.post(`/hub/code/runs/${id}/start`, { confirm, plan_hash }).then(data<CodeRun>)
export const cancelRun = (id: number) => api.post(`/hub/code/runs/${id}/cancel`).then(data<CodeRun>)

export const RUN_WORDS: Record<RunStatus, string> = {
  planned: 'Waiting to be applied',
  applying: 'Applying',
  applied: 'Applied',
  failed: 'Stopped',
  stale: 'Out of date',
  interrupted: 'Interrupted',
  cancelled: 'Cancelled',
  exported: 'Exported',
  unchanged: 'Nothing to change'
}

export const ACTION_WORDS: Record<OpAction, string> = {
  create: 'Add',
  update: 'Change',
  delete: 'Delete',
  not_in_repo: 'Only in the Hub',
  read_only: 'Read-only difference'
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '—')

/** A field value in one line (plans show JSON for lists and maps). */
export function showValue(v: unknown): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'string') return v === '' ? '""' : v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  const s = JSON.stringify(v)
  return s.length > 160 ? `${s.slice(0, 157)}…` : s
}
