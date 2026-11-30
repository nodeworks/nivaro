import { type DataTag, useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import type { LocationStepState, SpotSaving } from './locations-api'

/**
 * Cheaper location machines (Hub program 2, loccost): spot machines, right-sizing, a resize and a
 * new machine for an AWS deploy location. Every call to /api/hub/locations/…/cost, rightsizing,
 * resize and machine lives here. Readers are tolerant: a missing field reads as empty.
 */

export type TargetKind = 'machine' | 'database'

export interface SpotState {
  state: 'running' | 'interrupted'
  instance_state: string | null
  reason: string | null
  since: string | null
  interruptions: number
  production_on_spot: boolean
  checked_at: string | null
}

export interface Suggestion {
  id: string
  kind: 'smaller' | 'larger' | 'graviton'
  from_type: string
  to_type: string
  monthly_cents_now: number | null
  monthly_cents_after: number | null
  saving_monthly_cents: number | null
  cpu_after_pct: number | null
  memory_after_pct: number | null
  images?: 'ready' | 'check'
  apply: 'resize' | 'replace'
  words: string
}

export interface RightsizeTarget {
  kind: TargetKind
  resource_id: number | null
  type: string
  vcpu: number | null
  memory_mb: number | null
  evidence: {
    days: number
    span_days: number
    samples: number
    cpu_p95_pct: number | null
    memory_p95_pct: number | null
    basis: string
  }
  enough_data: boolean
  suggestions: Suggestion[]
  dismissed: Array<{ id: string; until: string | null }>
  note: string | null
}

export interface MachineRunSummary {
  id: number
  kind: 'resize' | 'machine_replace'
  status: string
  error_code: string | null
  error_text: string | null
  from: string | null
  to: string | null
  steps: LocationStepState[]
  updated_at: string | null
}

export interface LocationCostDetail {
  build_id: number
  spot: boolean
  spot_state: SpotState | null
  rightsizing: { targets: RightsizeTarget[] } | null
  last_resize: MachineRunSummary | null
  last_machine: MachineRunSummary | null
}

export interface LocationCostRow {
  build_id: number
  key: string
  name: string
  spot: boolean
  spot_state: 'running' | 'interrupted' | null
  production_on_spot: boolean
  suggestions: number
  saving_monthly_cents: number
}

export interface MachineFrame {
  location: { id: number; key: string; name: string }
  environments: Array<{
    id: number
    key: string
    app: string
    production: boolean
    shared: string | null
  }>
  notify_people: number
  window: {
    source: 'location' | 'apps' | 'none'
    open: boolean
    words: string | null
    next_opening: string | null
    message: string | null
  }
  smoke_suites: number
  blockers: Array<{ code: string; message: string }>
  plan_hash: string
}

export interface ResizePlan extends MachineFrame {
  target: TargetKind
  /** The machine is stopped at this type already: the run only starts it. */
  start_only?: boolean
  from_type: string
  to_type: string
  downtime: { min_minutes: number; max_minutes: number }
  monthly_cents_now: number | null
  monthly_cents_after: number | null
}

export interface ReplacePlan extends MachineFrame {
  from: { instance_type: string; market: 'spot' | 'on_demand' }
  to: { instance_type: string; market: 'spot' | 'on_demand' }
  recovery: boolean
  /** This release's agent (what the new box boots) and the one the location was built with. */
  agent_version: string
  agent_was: string | null
  /** The old box as AWS has it now. */
  machine_now: string
  data_lost: Array<{ app: string; key: string }>
  shared_deployments: string[]
  downtime: { min_minutes: number; max_minutes: number }
  monthly_cents_now: number | null
  monthly_cents_after: number | null
  spot?: SpotSaving
}

type Raw = Record<string, unknown>
const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)
const unwrap = (body: unknown): unknown => (isObj(body) && 'data' in body ? body.data : body)

export const locationCostKeys: {
  all: () => readonly ['hub-location-cost']
  list: () => DataTag<readonly ['hub-location-cost', 'list'], LocationCostRow[]>
  detail: (
    id: number
  ) => DataTag<readonly ['hub-location-cost', 'detail', number], LocationCostDetail>
} = {
  all: () => ['hub-location-cost'] as const,
  list: () =>
    ['hub-location-cost', 'list'] as unknown as DataTag<
      readonly ['hub-location-cost', 'list'],
      LocationCostRow[]
    >,
  detail: (id: number) =>
    ['hub-location-cost', 'detail', id] as unknown as DataTag<
      readonly ['hub-location-cost', 'detail', number],
      LocationCostDetail
    >
}

export function readCostDetail(v: unknown): LocationCostDetail {
  const r = isObj(v) ? v : {}
  const rs = isObj(r.rightsizing) ? r.rightsizing : null
  return {
    build_id: Number(r.build_id ?? 0),
    spot: r.spot === true,
    spot_state: isObj(r.spot_state) ? (r.spot_state as unknown as SpotState) : null,
    rightsizing: rs
      ? {
          targets: Array.isArray(rs.targets)
            ? (rs.targets as RightsizeTarget[]).map((t) => ({
                ...t,
                suggestions: Array.isArray(t.suggestions) ? t.suggestions : [],
                dismissed: Array.isArray(t.dismissed) ? t.dismissed : []
              }))
            : []
        }
      : null,
    last_resize: isObj(r.last_resize) ? (r.last_resize as unknown as MachineRunSummary) : null,
    last_machine: isObj(r.last_machine) ? (r.last_machine as unknown as MachineRunSummary) : null
  }
}

export const fetchLocationCost = (id: number) =>
  api.get(`/hub/locations/${id}/cost`).then((r) => readCostDetail(unwrap(r.data)))

export const fetchLocationCosts = () =>
  api.get('/hub/locations/cost').then((r) => {
    const rows = unwrap(r.data)
    return Array.isArray(rows) ? (rows as LocationCostRow[]) : []
  })

export function useLocationCosts(enabled = true) {
  return useQuery({
    queryKey: locationCostKeys.list(),
    queryFn: fetchLocationCosts,
    enabled,
    staleTime: 5 * 60_000
  })
}

export const dismissSuggestion = (
  id: number,
  b: { target_kind: TargetKind; target_id: number; suggestion: string; days?: number | null }
) => api.post(`/hub/locations/${id}/rightsizing/dismiss`, b)

export const restoreSuggestion = (
  id: number,
  b: { target_kind: TargetKind; target_id: number; suggestion: string }
) => api.post(`/hub/locations/${id}/rightsizing/restore`, b)

export const planResize = (id: number, target: TargetKind, toType: string) =>
  api
    .post(`/hub/locations/${id}/resize/plan`, { target, to_type: toType })
    .then((r) => unwrap(r.data) as ResizePlan)

export const startResize = (id: number, p: ResizePlan) =>
  api
    .post(`/hub/locations/${id}/resize`, {
      target: p.target,
      to_type: p.to_type,
      plan_hash: p.plan_hash
    })
    .then((r) => ({ id: Number((unwrap(r.data) as Raw | null)?.id ?? 0) }))

export const planMachine = (
  id: number,
  b: { instance_type?: string; market?: 'spot' | 'on_demand' }
) => api.post(`/hub/locations/${id}/machine/plan`, b).then((r) => unwrap(r.data) as ReplacePlan)

export const startMachine = (id: number, p: ReplacePlan, confirm: string) =>
  api
    .post(`/hub/locations/${id}/machine`, {
      instance_type: p.to.instance_type,
      market: p.to.market,
      plan_hash: p.plan_hash,
      confirm
    })
    .then((r) => ({ id: Number((unwrap(r.data) as Raw | null)?.id ?? 0) }))

/** "4 GB", "512 MB". */
export const memoryWords = (mb: number | null) =>
  mb == null ? '?' : mb >= 1024 ? `${Math.round((mb / 1024) * 10) / 10} GB` : `${mb} MB`

/** A suggestion's headline ("Smaller: t3.small"). */
export const suggestionTitle = (s: Suggestion) =>
  s.kind === 'smaller'
    ? `Smaller: ${s.to_type}`
    : s.kind === 'larger'
      ? `Larger: ${s.to_type}`
      : `Graviton (Arm): ${s.to_type}`
