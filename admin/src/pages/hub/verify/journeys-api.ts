import { api } from '@/lib/api'
import type { RunTrigger } from './verify-api'

/**
 * Hub browser journeys — what the Smoke checks tab's Browser journeys card reads and sends
 * (routes/hub-verify-journeys.ts). Query keys under ['hub-verify', 'journeys'].
 */

export type StepKind =
  | 'goto'
  | 'sign_in'
  | 'click'
  | 'fill'
  | 'submit'
  | 'wait_text'
  | 'expect_text'
  | 'expect_url'
  | 'screenshot'

export const CLICK_ROLES = [
  'button',
  'link',
  'tab',
  'menuitem',
  'checkbox',
  'radio',
  'option',
  'switch',
  'row',
  'cell',
  'heading',
  'combobox'
] as const

export interface StepTarget {
  by: 'role' | 'text' | 'label'
  role?: (typeof CLICK_ROLES)[number]
  name: string
}

export interface JourneyStep {
  id?: string
  kind: StepKind
  path?: string
  target?: StepTarget
  value?: string
  text?: string
  absent?: boolean
  match?: 'exact' | 'starts' | 'contains'
  label?: string
  timeout_ms?: number
}

export type JourneyOnFail = 'notify' | 'rollback'
export type JourneyAlert = 'notify' | 'page' | 'incident'

export interface JourneyBody {
  name: string
  enabled: boolean
  steps: JourneyStep[]
  viewport: 'desktop' | 'phone'
  max_seconds: number
  after_deploys: boolean
  settle_seconds: number
  schedule_minutes: number | null
  on_fail: JourneyOnFail
  alert: JourneyAlert
  alert_after: number
  writes_allowed: boolean
  writes_reason: string | null
}

export interface Journey extends JourneyBody {
  id: number
  app_id: number
  environment_id: number
  read_only: boolean
  writes_allowed_by: string | null
  writes_allowed_at: string | null
  fail_streak: number
  alerted_at: string | null
  incident_id: number | null
  updated_at: string | null
}

export type JourneyTrigger = RunTrigger | 'schedule'
/** `missed`: a scheduled slot that did not run (the one before was still going, or no browser was free). */
export type JourneyRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'unverified' | 'missed'

export interface StepResult {
  id: string
  kind: StepKind
  words: string
  ok: boolean | null
  judged: boolean
  ms: number | null
  reason: string | null
  shot: number | null
}

export interface JourneyRun {
  id: number
  journey_id: number
  environment_id: number
  name: string | null
  trigger: JourneyTrigger
  version: string | null
  status: JourneyRunStatus
  steps: StepResult[]
  shots: number
  blocked_hosts: string[]
  /** Chromium's own sandbox: on, off (--no-sandbox inside the isolated runner), null = not started. */
  sandbox: 'on' | 'suid-sandbox' | 'off' | null
  /** JOURNEY_SANDBOX_UNAVAILABLE, JOURNEY_KEY_UNBINDABLE, JOURNEYS_NOT_ALLOWED … or null. */
  code: string | null
  ms: number | null
  failed_step: number | null
  reason: string | null
  due_at: string | null
  started_at: string | null
  finished_at: string | null
  created_at: string | null
}

export interface JourneyTrend {
  journey_id: number
  recent: Array<{
    id: number
    status: JourneyRunStatus
    ms: number | null
    at: string | null
    trigger: JourneyTrigger
  }>
  passed_24h: number
  total_24h: number
  passed_7d: number
  total_7d: number
  median_ms: number | null
  slowest_ms: number | null
}

export interface BrowserState {
  available: boolean
  /** required = sandbox or nothing (default); refused = no sandbox here and no opt-in; unsandboxed_allowed = operator opt-in. */
  sandbox: 'required' | 'refused' | 'unsandboxed_allowed'
  runs_as: 'nobody' | 'hub' | null
  kind?: 'namespace' | 'suid' | null
}

export interface EnvJourneys {
  production: boolean
  max_journeys: number
  browser: BrowserState
  journeys: Journey[]
  trends: JourneyTrend[]
  runs: JourneyRun[]
}

export const journeyKeys = {
  env: (envId: number) => ['hub-verify', 'journeys', envId] as const
}

export const fetchEnvJourneys = (envId: number) =>
  api.get<{ data: EnvJourneys }>(`/hub/environments/${envId}/journeys`).then((r) => r.data.data)

export const createJourney = (envId: number, body: JourneyBody) =>
  api.post<{ data: Journey }>(`/hub/environments/${envId}/journeys`, body).then((r) => r.data.data)

export const saveJourney = (id: number, body: JourneyBody) =>
  api.put<{ data: Journey }>(`/hub/journeys/${id}`, body).then((r) => r.data.data)

export const deleteJourney = (id: number) => api.delete(`/hub/journeys/${id}`)

export const runJourneyNow = (id: number) =>
  api.post<{ data: { run_id: number } }>(`/hub/journeys/${id}/run`).then((r) => r.data.data)

/** The picture's address (same origin; the route checks the caller may read the app). */
export const shotUrl = (runId: number, n: number) =>
  `/api/hub/journey-runs/${runId}/screenshots/${n}`

export const STEP_WORDS: Record<StepKind, string> = {
  goto: 'Go to',
  sign_in: 'Sign in',
  click: 'Click',
  fill: 'Fill a field',
  submit: 'Submit',
  wait_text: 'Wait for text',
  expect_text: 'Expect text',
  expect_url: 'Expect address',
  screenshot: 'Take a picture'
}

export const JOURNEY_TRIGGER_WORDS: Record<JourneyTrigger, string> = {
  promote: 'After a promotion',
  rollback: 'After a rollback',
  apply: 'After Apply now',
  extension: 'After an extension deploy',
  move: 'After a move',
  upgrade: 'After a shared upgrade',
  manual: 'Run by hand',
  resource: 'After a resource change',
  schedule: 'Scheduled'
}

export const writeStepCount = (steps: Pick<JourneyStep, 'kind'>[]) =>
  steps.filter((s) => s.kind === 'fill' || s.kind === 'submit').length

/** 4200 → "4.2 s", 850 → "850 ms". */
export function durationWords(ms: number | null | undefined): string {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms} ms`
  return `${Math.round(ms / 100) / 10} s`
}
