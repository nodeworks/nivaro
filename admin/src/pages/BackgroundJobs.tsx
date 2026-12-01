import { createNivaro } from '@nivaro/sdk'
import {
  EventPathSheet,
  NivaroProvider,
  useBackgroundArm,
  useLiveFade,
  useLiveJobs,
  useNowTick,
  useSettledRows
} from '@nivaro/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, GitBranch, Pencil, Play, RotateCw } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ExplainButton } from '@/components/explain-button'
import { HelpVideoRenderQueue } from '@/components/help-video-render-queue'
import { HubToolbar } from '@/components/hub-page'
import { JobRunLog } from '@/components/job-run-log'
import { JobRunSkippedSheet } from '@/components/job-run-skipped-sheet'
import { SimpleSelect } from '@/components/ui/simple-select'
import { api } from '@/lib/api'
import { describeCron } from '@/lib/cron-text'
import { usePageAccess } from '@/lib/use-page-access'
import { cn } from '@/lib/utils'

/**
 * Background Jobs — the one console for everything that runs behind the
 * scenes: cron ticks, readiness remediations, materialization backfills,
 * rollup recalcs. Roster + latest outcomes from the live registry; history
 * from nivaro_job_runs.
 */

interface CronEntry {
  id: string
  expression: string
  default_expression?: string
  overridden?: boolean
  extension_id: string | null
  next_run: string | null
  paused?: boolean
  heavy?: boolean
  idempotent?: 'safe' | 'unsafe' | 'unknown'
  description?: string | null
  supports_dry_run?: boolean
  gate?: { flag: string; enabled: boolean } | null
  after?: string | null
  /** #831 — zone the schedule is read in, and where it came from. */
  timezone?: string | null
  timezone_source?: 'override' | 'job' | 'instance' | 'container' | null
  errors_7d: number
  last: {
    status: string
    started_at: string
    duration_ms: number | null
    outcome: string | null
    error: string | null
  } | null
}

interface JobRun {
  id: number
  kind: string
  job_id: string
  label: string | null
  extension_id: string | null
  status: string
  started_at: string
  finished_at: string | null
  duration_ms: number | null
  outcome: string | null
  error: string | null
  progress: string | null
  triggered_by_name: string | null
  /** #21 — the run as one sentence (per-job formatter, else the generic reading). */
  sentence?: string
  /** Rows the run passed over; `skipped_ids` = it recorded which (the drawer opens them). */
  skipped_count?: number
  skipped_ids?: boolean
  /** The integration event chain the run started (#707); null on runs from
   *  before migration 385 and on kinds that do not start one. */
  chain_id?: string | null
}

/** The event-path sheet reads through the SDK client (shared component). */
const sharedClient = createNivaro(typeof window !== 'undefined' ? window.location.origin : '', {
  timeoutMs: 90_000
})

const KINDS = ['', 'cron', 'remediation', 'backfill', 'recalc', 'monitor'] as const

function fmtDur(ms: number | null | undefined): string {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function relFuture(ts: string | null | undefined): string {
  if (!ts) return '—'
  const diff = new Date(ts).getTime() - Date.now()
  if (diff <= 0) return 'due now'
  if (diff < 60_000) return 'in <1m'
  if (diff < 3_600_000) return `in ${Math.round(diff / 60_000)}m`
  if (diff < 86_400_000)
    return `in ${Math.floor(diff / 3_600_000)}h ${Math.round((diff % 3_600_000) / 60_000)}m`
  return `in ${Math.floor(diff / 86_400_000)}d`
}

function rel(ts: string | null | undefined): string {
  if (!ts) return '—'
  const diff = Date.now() - new Date(ts).getTime()
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
  return `${Math.floor(diff / 86_400_000)}d ago`
}

function StatusPill({ status, staleRunning }: { status: string; staleRunning?: boolean }) {
  const cls =
    status === 'completed'
      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
      : status === 'error'
        ? 'bg-red-500/10 text-red-700 dark:text-red-400'
        : staleRunning
          ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400'
          : 'bg-sky-500/10 text-sky-700 dark:text-sky-400'
  return (
    <span className={cn('rounded px-1.5 py-px text-[10.5px] font-medium uppercase', cls)}>
      {staleRunning ? 'stale' : status}
    </span>
  )
}

export default function BackgroundJobs() {
  const qc = useQueryClient()
  // Special permissions: core.ops.view_health reads the jobs and their runs, core.jobs.run_now
  // sees the jobs and starts one now. Scheduling, pausing, chaining and dry runs stay with
  // administrators (lib/permission-pages.ts lets only these people in).
  const { access } = usePageAccess()
  // No list (a failed /auth/me): offer as the page always did; the server judges.
  const isAdmin = !!access?.isAdmin
  const canView = isAdmin || (access ? access.permissions.has('core.ops.view_health') : true)
  const canRunNow = isAdmin || (access ? access.permissions.has('core.jobs.run_now') : true)
  const [kind, setKind] = useState('')
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [running, setRunning] = useState<string | null>(null)
  /** "Show what it wrote" (#707): the run whose chain the path sheet shows. */
  const [pathRun, setPathRun] = useState<{ chainId: string; label: string } | null>(null)
  /** #21 — the run whose skipped rows the drawer lists. */
  const [skippedRun, setSkippedRun] = useState<number | null>(null)
  const navigate = useNavigate()

  // #2025 / #1974 — the jobs watch room is live: the polls below are the safety net.
  /** Run ids whose log is open. */
  const [openLogs, setOpenLogs] = useState<Set<number>>(new Set())
  const toggleLog = (id: number) =>
    setOpenLogs((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  // Countdowns ("in 5m", "started 2m ago") move without a refetch.
  useNowTick(30_000)

  // Live job progress (#271): while this page is open, join the jobs watch room. A start or
  // finish refreshes the lists once per quiet window (a busy job reports many times a second);
  // a progress report only moves the "Running now" line.
  const [liveProgress, setLiveProgress] = useState<Record<number, Record<string, unknown>>>({})
  const live = useLiveJobs({
    keys: [['job-runs'], ['job-registry']],
    onProgress: ({ id, progress }) => {
      if (id != null) setLiveProgress((prev) => ({ ...prev, [id]: progress }))
    }
  })

  const registry = useQuery({
    queryKey: ['job-registry', canView],
    // A run-now holder without core.ops.view_health reads the job list only (GET /cron).
    queryFn: () =>
      canView
        ? api.get('/job-runs/registry').then((r) => r.data.data)
        : api.get('/cron').then((r) => ({ crons: r.data.data ?? [], running: [] })),
    refetchInterval: live ? 60_000 : 10_000
  })
  const runs = useQuery({
    queryKey: ['job-runs', kind, status, search, page],
    queryFn: () =>
      api
        .get('/job-runs', {
          params: {
            kind: kind || undefined,
            status: status || undefined,
            job_id: search || undefined,
            page
          }
        })
        .then((r) => r.data),
    enabled: canView,
    refetchInterval: live ? 60_000 : 15_000
  })

  const crons: CronEntry[] = registry.data?.crons ?? []
  const activeRuns: JobRun[] = (registry.data?.running ?? []).filter(
    // A run stuck 'running' for over an hour is a dead process's orphan, not
    // active work — it belongs in history with a stale badge, not up here.
    (r: JobRun) => Date.now() - new Date(r.started_at).getTime() < 3_600_000
  )
  const erroring = crons.filter((c) => c.errors_7d > 0).length
  const cronGroups = useMemo(() => {
    const core = crons.filter((c) => !c.extension_id)
    const byExt = new Map<string, CronEntry[]>()
    for (const c of crons) {
      if (!c.extension_id) continue
      byExt.set(c.extension_id, [...(byExt.get(c.extension_id) ?? []), c])
    }
    return { core, byExt }
  }, [crons])

  // Schedule override editor (one row at a time): expression + live preview
  // of the next fire times from the server, Save = PATCH /cron/:id, Revert =
  // back to the registered expression.
  const [editing, setEditing] = useState<string | null>(null)
  const [editExpr, setEditExpr] = useState('')
  // #831 — '' = the instance zone; anything else pins this job to that zone.
  const [editZone, setEditZone] = useState('')
  const [preview, setPreview] = useState<{ ok: boolean; text: string } | null>(null)
  const previewTimer = useRef<number | null>(null)
  const startEdit = (c: CronEntry) => {
    setEditing(c.id)
    setEditExpr(c.expression)
    setEditZone(c.timezone_source === 'override' ? (c.timezone ?? '') : '')
    setPreview(null)
  }
  const onExprChange = (v: string, zone = editZone) => {
    setEditExpr(v)
    if (previewTimer.current) window.clearTimeout(previewTimer.current)
    if (!v.trim()) return setPreview(null)
    previewTimer.current = window.setTimeout(async () => {
      try {
        const r = await api.get('/cron/preview', {
          params: { expression: v.trim(), ...(zone.trim() ? { timezone: zone.trim() } : {}) }
        })
        const runs: string[] = r.data.data?.next_runs ?? []
        setPreview({
          ok: true,
          text: runs
            .slice(0, 3)
            .map((d) =>
              new Date(d).toLocaleString(undefined, {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit'
              })
            )
            .join(' · ')
        })
      } catch (err: unknown) {
        setPreview({
          ok: false,
          text:
            (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
            'Invalid expression'
        })
      }
    }, 350)
  }
  const saveSchedule = async (id: string) => {
    try {
      const entry = crons.find((c) => c.id === id)
      const pinned = entry?.timezone_source === 'override' ? (entry.timezone ?? '') : ''
      if (editZone.trim() !== pinned)
        await api.patch(`/cron/${id}`, { timezone: editZone.trim() || null })
      await api.patch(`/cron/${id}`, { expression: editExpr.trim() })
      toast.success(`Schedule for ${id} updated`)
      setEditing(null)
      qc.invalidateQueries({ queryKey: ['job-registry'] })
    } catch (err: unknown) {
      toast.error(
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
          'Could not save the schedule'
      )
    }
  }
  const revertSchedule = async (id: string) => {
    try {
      await api.post(`/cron/${id}/revert`)
      toast.success(`${id} back on its default schedule`)
      setEditing(null)
      qc.invalidateQueries({ queryKey: ['job-registry'] })
    } catch {
      toast.error('Could not revert the schedule')
    }
  }

  const pauseResume = async (id: string, pause: boolean) => {
    try {
      await api.post(`/cron/${id}/${pause ? 'pause' : 'resume'}`)
      toast.success(pause ? `Disabled ${id}` : `Enabled ${id}`)
      qc.invalidateQueries({ queryKey: ['job-registry'] })
    } catch {
      toast.error('Could not update the schedule')
    }
  }
  // #32 — dry run: the job's own report of what a tick would do, shown inline.
  const [dryRunning, setDryRunning] = useState<string | null>(null)
  const [dryReport, setDryReport] = useState<{ id: string; report: unknown; ms: number } | null>(
    null
  )
  const dryRun = async (id: string) => {
    setDryRunning(id)
    try {
      const r = await api.post<{ data: { report: unknown; duration_ms: number } }>(
        `/cron/${id}/dry-run`
      )
      setDryReport({ id, report: r.data.data.report, ms: r.data.data.duration_ms })
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
        'Dry run failed'
      toast.error(msg, { duration: 8000 })
    } finally {
      setDryRunning(null)
    }
  }
  // #54 — chain a job after another one: its own ticks become no-ops.
  const setAfter = async (id: string, after: string | null) => {
    try {
      await api.patch(`/cron/${id}`, { after })
      toast.success(after ? `${id} now runs after ${after}` : `${id} back on its own schedule`)
      void registry.refetch()
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
        'Could not chain'
      toast.error(msg)
    }
  }
  const runNow = async (id: string) => {
    setRunning(id)
    try {
      const r = await api.post(`/cron/${id}/run`)
      toast.success(`${id} ran in ${fmtDur(r.data.data?.duration_ms)}`)
    } catch (err: unknown) {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Run failed'
      toast.error(msg, { duration: 10000 })
    } finally {
      setRunning(null)
      void registry.refetch()
      void runs.refetch()
    }
  }

  // The history never reorders under the pointer: while it is hovered or focused, runs that
  // arrive wait at the end and take their place once the person moves on; a run that finishes
  // changes its status in place. The changed cells fade in after a background refresh.
  const settledRuns = useSettledRows<JobRun>(runs.data?.data, (r) => String(r.id), {
    resetKey: `${kind}|${status}|${search}|${page}`
  })
  const rows: JobRun[] = settledRuns.rows.map((r) => r.row)
  const departedRuns = new Set(
    settledRuns.rows.filter((r) => r.state === 'departed').map((r) => r.key)
  )
  const fadeRef = useLiveFade(
    useBackgroundArm(
      Math.max(runs.dataUpdatedAt ?? 0, registry.dataUpdatedAt ?? 0),
      `${kind}|${status}|${search}|${page}`
    )
  )
  const total = runs.data?.total ?? 0

  const cronTable = (list: CronEntry[]) => (
    <table className='w-full text-[12px]'>
      <thead>
        <tr className='text-left text-[10.5px] uppercase tracking-wide text-slate-400'>
          <th className='py-1 pr-3 font-semibold'>Job</th>
          <th className='py-1 pr-3 font-semibold'>Schedule</th>
          <th className='py-1 pr-3 font-semibold'>Last run</th>
          <th className='py-1 pr-3 font-semibold'>Duration</th>
          <th className='py-1 pr-3 font-semibold'>Next</th>
          <th className='py-1 pr-3 font-semibold'>7d errors</th>
          <th className='py-1 font-semibold' />
        </tr>
      </thead>
      <tbody>
        {list.map((c) => (
          <tr key={c.id} className='border-t border-slate-100 dark:border-border'>
            <td className='py-1.5 pr-3 align-top font-mono text-[11.5px] text-slate-700 dark:text-foreground'>
              {c.id}
              {c.paused && (
                <span className='ml-1.5 rounded bg-amber-500/10 px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400'>
                  disabled
                </span>
              )}
              {c.heavy && (
                <span
                  className='ml-1.5 rounded bg-slate-500/10 px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-slate-500'
                  title='Heavy — serialized: only one heavy job runs at a time'
                >
                  heavy
                </span>
              )}
              {c.idempotent === 'unsafe' && (
                <span
                  className='ml-1.5 rounded bg-red-500/10 px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-red-600 dark:text-red-400'
                  title='Re-running sends mail or mutates — run-now duplicates its effects'
                >
                  re-run unsafe
                </span>
              )}
              {c.gate && (
                <span
                  data-cron-gate={c.gate.enabled ? 'on' : 'off'}
                  className={
                    c.gate.enabled
                      ? 'ml-1.5 rounded bg-[#e4f4ec] px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-[#1c7449] dark:bg-[#133326] dark:text-[#6fd6a0]'
                      : 'ml-1.5 rounded bg-[#fbefd9] px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-[#8f5400] dark:bg-[#3a2a0d] dark:text-[#f1b95c]'
                  }
                  title={
                    c.gate.enabled
                      ? `${c.gate.flag} names this job — it runs on schedule`
                      : `${c.gate.flag} does not name this job — every tick returns without doing anything`
                  }
                >
                  {c.gate.enabled ? `${c.gate.flag} on` : `${c.gate.flag} off · inert`}
                </span>
              )}
              <p className='mt-0.5 max-w-[46ch] whitespace-normal font-sans text-[11px] leading-snug text-slate-500 dark:text-muted-foreground'>
                {c.description || (
                  <span className='italic text-slate-400'>
                    No description registered for this job.
                  </span>
                )}
              </p>
            </td>
            <td className='py-1.5 pr-3 font-mono text-[11px] text-slate-500 dark:text-muted-foreground'>
              {c.after && editing !== c.id && (
                <span
                  className='mb-1 block rounded bg-violet-500/10 px-1.5 py-px font-sans text-[10px] font-semibold uppercase tracking-wide text-violet-700 dark:text-violet-300'
                  title={`Chained — runs right after ${c.after} completes; its own schedule is dormant`}
                  data-cron-after={c.after}
                >
                  after {c.after}
                </span>
              )}
              {editing === c.id ? (
                <span className='flex flex-col gap-1'>
                  <span className='flex items-center gap-1'>
                    <input
                      value={editExpr}
                      onChange={(e) => onExprChange(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveSchedule(c.id)
                        if (e.key === 'Escape') setEditing(null)
                      }}
                      spellCheck={false}
                      className='h-6 w-40 rounded border border-slate-300 bg-white px-1.5 font-mono text-[11px] text-slate-800 dark:border-border dark:bg-background dark:text-foreground'
                    />
                    <button
                      type='button'
                      onClick={() => saveSchedule(c.id)}
                      disabled={!editExpr.trim() || preview?.ok === false}
                      className='rounded bg-nvr-cyan px-2 py-0.5 font-sans text-[11px] font-medium text-white disabled:opacity-50'
                    >
                      Save
                    </button>
                    <button
                      type='button'
                      onClick={() => setEditing(null)}
                      className='rounded px-1.5 py-0.5 font-sans text-[11px] text-slate-500 hover:text-slate-800 dark:text-muted-foreground'
                    >
                      Cancel
                    </button>
                  </span>
                  {preview && (
                    <span
                      className={cn(
                        'font-sans text-[10.5px]',
                        preview.ok
                          ? 'text-slate-500 dark:text-muted-foreground'
                          : 'text-red-600 dark:text-red-400'
                      )}
                    >
                      {preview.ok ? `next: ${preview.text}` : preview.text}
                    </span>
                  )}
                  {describeCron(editExpr) && (
                    <span className='font-sans text-[10.5px] text-slate-500 dark:text-muted-foreground'>
                      {describeCron(editExpr)}
                    </span>
                  )}
                  {c.default_expression && c.default_expression !== editExpr.trim() && (
                    <span className='font-sans text-[10.5px] text-slate-400'>
                      default {c.default_expression}
                    </span>
                  )}
                  <span
                    className='flex items-center gap-1 font-sans text-[10.5px]'
                    data-cron-zone-edit
                  >
                    <span className='text-slate-500 dark:text-muted-foreground'>Zone</span>
                    {[
                      { v: '', label: 'Instance' },
                      { v: 'UTC', label: 'UTC' }
                    ].map((o) => (
                      <button
                        key={o.label}
                        type='button'
                        onClick={() => {
                          setEditZone(o.v)
                          onExprChange(editExpr, o.v)
                        }}
                        className={cn(
                          'rounded px-1.5 py-px',
                          editZone === o.v
                            ? 'bg-nvr-cyan/15 font-semibold text-nvr-navy dark:text-nvr-cyan'
                            : 'text-slate-500 hover:text-slate-800 dark:text-muted-foreground'
                        )}
                      >
                        {o.label}
                      </button>
                    ))}
                    <input
                      value={editZone === 'UTC' ? '' : editZone}
                      onChange={(e) => {
                        setEditZone(e.target.value)
                        onExprChange(editExpr, e.target.value)
                      }}
                      placeholder='or e.g. Europe/London'
                      className='h-5 w-32 rounded border border-slate-300 bg-white px-1 font-mono text-[10.5px] dark:border-border dark:bg-background'
                    />
                  </span>
                </span>
              ) : (
                <button
                  type='button'
                  disabled={!isAdmin}
                  onClick={() => startEdit(c)}
                  title={
                    isAdmin
                      ? 'Edit schedule — an override survives restarts and binds even when an extension registers the job'
                      : undefined
                  }
                  className='group/sched inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-slate-100 disabled:cursor-default disabled:hover:bg-transparent dark:hover:bg-muted dark:disabled:hover:bg-transparent'
                >
                  <span className='flex flex-col items-start leading-tight'>
                    <span className={c.overridden ? 'text-slate-700 dark:text-foreground' : ''}>
                      {c.expression}
                    </span>
                    {describeCron(c.expression) && (
                      <span className='font-sans text-[10.5px] font-normal text-slate-500 dark:text-muted-foreground'>
                        {describeCron(c.expression)}
                      </span>
                    )}
                    {c.timezone && (
                      <span
                        data-cron-zone={c.timezone}
                        data-cron-zone-source={c.timezone_source ?? ''}
                        className='font-sans text-[10.5px] font-normal text-slate-400 dark:text-muted-foreground'
                        title={
                          c.timezone_source === 'override'
                            ? 'Pinned to this zone by an administrator'
                            : c.timezone_source === 'job'
                              ? 'The job pins itself to this zone'
                              : c.timezone_source === 'instance'
                                ? 'The instance time zone (Settings → SLA)'
                                : "The server's own clock — no instance zone is set"
                        }
                      >
                        {c.timezone}
                        {c.timezone_source === 'override' || c.timezone_source === 'job'
                          ? ' · pinned'
                          : ''}
                      </span>
                    )}
                  </span>
                  {c.overridden && (
                    <span
                      className='rounded bg-nvr-cyan/15 px-1 py-px font-sans text-[9.5px] font-semibold uppercase tracking-wide text-nvr-navy dark:text-nvr-cyan'
                      title={`Override — registered schedule is ${c.default_expression ?? '?'}`}
                    >
                      override
                    </span>
                  )}
                  {isAdmin && (
                    <Pencil
                      className='h-3 w-3 text-slate-300 opacity-0 transition-opacity group-hover/sched:opacity-100'
                      strokeWidth={2}
                    />
                  )}
                </button>
              )}
            </td>
            <td className='py-1.5 pr-3'>
              {c.last ? (
                <span
                  className='flex items-center gap-1.5'
                  title={c.last.error ?? c.last.outcome ?? ''}
                >
                  <StatusPill status={c.last.status} />
                  <span className='text-slate-500 dark:text-muted-foreground'>
                    {rel(c.last.started_at)}
                  </span>
                </span>
              ) : (
                <span className='text-slate-500 dark:text-muted-foreground'>never recorded</span>
              )}
            </td>
            <td className='py-1.5 pr-3 text-slate-500 dark:text-muted-foreground'>
              {fmtDur(c.last?.duration_ms)}
            </td>
            <td
              className='py-1.5 pr-3 text-slate-500 dark:text-muted-foreground'
              title={c.next_run ? new Date(c.next_run).toLocaleString() : ''}
            >
              {relFuture(c.next_run)}
            </td>
            <td className='py-1.5 pr-3'>
              {c.errors_7d > 0 ? (
                <span className='font-medium text-red-600 dark:text-red-400'>{c.errors_7d}</span>
              ) : (
                <span className='text-slate-500 dark:text-muted-foreground'>0</span>
              )}
            </td>
            <td className='py-1.5'>
              <div className='flex items-center justify-end gap-1.5 whitespace-nowrap'>
                {canRunNow && (
                  <button
                    type='button'
                    disabled={running === c.id}
                    onClick={() => runNow(c.id)}
                    className='inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 px-2 text-[11px] leading-none text-slate-600 hover:border-slate-300 hover:text-slate-800 disabled:opacity-50 dark:border-border dark:text-muted-foreground'
                  >
                    <Play className='h-3 w-3' strokeWidth={2} />
                    {running === c.id ? 'Running…' : 'Run now'}
                  </button>
                )}
                {isAdmin && (
                  <>
                    <button
                      type='button'
                      onClick={() => pauseResume(c.id, !c.paused)}
                      className='inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-slate-200 px-2 text-[11px] leading-none text-slate-600 hover:border-slate-300 hover:text-slate-800 dark:border-border dark:text-muted-foreground'
                      title={
                        c.paused
                          ? 'Enable — ticks run again immediately'
                          : 'Disable — ticks skip until enabled again; survives restarts'
                      }
                    >
                      {c.paused ? 'Enable' : 'Disable'}
                    </button>
                    {c.supports_dry_run && (
                      <button
                        type='button'
                        disabled={dryRunning === c.id}
                        onClick={() => dryRun(c.id)}
                        data-cron-dry-run={c.id}
                        className='inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-slate-200 px-2 text-[11px] leading-none text-slate-600 hover:border-slate-300 hover:text-slate-800 disabled:opacity-50 dark:border-border dark:text-muted-foreground'
                        title='Dry run — the job reports what a tick would do, writing nothing'
                      >
                        {dryRunning === c.id ? 'Dry run…' : 'Dry run'}
                      </button>
                    )}
                    <SimpleSelect
                      value={c.after ?? ''}
                      onChange={(v) => setAfter(c.id, v || null)}
                      ariaLabel={`Run ${c.id} after another job`}
                      triggerProps={{
                        title:
                          'Run after — this job runs right after the chosen job completes instead of on its own schedule',
                        'data-cron-chain': c.id
                      }}
                      className='h-6 max-w-[150px] rounded-md border-slate-200 bg-white px-1 text-[11px] text-slate-600 dark:border-border dark:bg-background dark:text-muted-foreground'
                      options={[
                        { value: '', label: 'on schedule' },
                        ...list
                          .filter((o) => o.id !== c.id)
                          .map((o) => ({ value: o.id, label: `after ${o.id}` }))
                      ]}
                    />
                    {c.overridden && editing !== c.id && (
                      <button
                        type='button'
                        onClick={() => revertSchedule(c.id)}
                        className='inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-slate-200 px-2 text-[11px] leading-none text-slate-600 hover:border-slate-300 hover:text-slate-800 dark:border-border dark:text-muted-foreground'
                        title={`Revert to the registered schedule (${c.default_expression ?? '?'})`}
                      >
                        Revert
                      </button>
                    )}
                  </>
                )}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
  const dryReportPanel = dryReport && (
    <div
      data-cron-dry-run-report={dryReport.id}
      className='mt-3 rounded-md border border-slate-200 bg-slate-50 p-3 text-[12px] dark:border-border dark:bg-muted/40'
    >
      <div className='mb-1.5 flex items-center justify-between'>
        <span className='font-medium text-slate-800 dark:text-foreground'>
          Dry run of <code className='font-mono text-[11px]'>{dryReport.id}</code> ·{' '}
          {fmtDur(dryReport.ms)} · nothing written
        </span>
        <button
          type='button'
          onClick={() => setDryReport(null)}
          className='text-[11px] text-slate-500 hover:text-slate-800 dark:text-muted-foreground'
        >
          Close
        </button>
      </div>
      <pre className='max-h-72 overflow-auto whitespace-pre-wrap rounded bg-white p-2 font-mono text-[11px] text-slate-700 dark:bg-background dark:text-slate-200'>
        {typeof dryReport.report === 'string'
          ? dryReport.report
          : JSON.stringify(dryReport.report, null, 2)}
      </pre>
    </div>
  )

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <HubToolbar description='Everything running behind the scenes — cron jobs, remediations, backfills, recalcs — with outcomes, durations, and history in one place.' />

      <div className='flex-1 space-y-4 overflow-y-auto p-6' ref={fadeRef}>
        {registry.data?.ticks_enabled === false &&
          (registry.data?.scheduler && registry.data.scheduler.development === false ? (
            <p
              data-cron-scheduler='web'
              className='text-[12px] text-slate-500 dark:text-muted-foreground'
            >
              This instance ({registry.data.scheduler.instance}) serves requests only — scheduled
              jobs fire on{' '}
              {registry.data.scheduler.holder
                ? `instance ${registry.data.scheduler.holder}, which holds the scheduler lease`
                : 'the worker, but no instance holds the scheduler lease right now'}
              . Run now and dry runs still work here.
            </p>
          ) : (
            <div
              data-cron-ticks='off'
              className='rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-[12.5px] text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200'
            >
              <span className='font-semibold'>Scheduled jobs don't fire on this instance.</span>{' '}
              This is a development process sharing its database with a deployed instance, which
              runs them. Run now and dry runs still work here. Set CRON_TICKS=on to change that.
            </div>
          ))}
        {registry.data?.ticks_enabled !== false && registry.data?.scheduler?.coordinated && (
          <p
            data-cron-scheduler={registry.data.scheduler.is_leader ? 'here' : 'elsewhere'}
            className='text-[12px] text-slate-500 dark:text-muted-foreground'
          >
            {registry.data.scheduler.is_leader
              ? `Scheduled jobs fire on this instance (${registry.data.scheduler.instance}), which holds the scheduler lease.`
              : registry.data.scheduler.holder
                ? `Scheduled jobs fire on instance ${registry.data.scheduler.holder}, which holds the scheduler lease. This one (${registry.data.scheduler.instance}) stands by and takes over if it stops.`
                : 'No instance holds the scheduler lease right now — scheduled jobs are not firing until one takes it (usually within 10 seconds).'}
          </p>
        )}
        {/* stat strip */}
        <div className='flex flex-wrap gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-border dark:bg-border'>
          {[
            { label: 'Running now', value: activeRuns.length },
            { label: 'Scheduled jobs', value: crons.length },
            { label: 'Jobs with 7-day errors', value: erroring, warn: erroring > 0 },
            { label: 'Runs recorded', value: total }
          ].map((s) => (
            <div key={s.label} className='min-w-[150px] flex-1 bg-white px-4 py-3 dark:bg-card'>
              <p className='text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
                {s.label}
              </p>
              <p
                className={cn(
                  'mt-0.5 text-[20px] font-semibold tabular-nums',
                  s.warn ? 'text-red-600 dark:text-red-400' : 'text-slate-800 dark:text-foreground'
                )}
              >
                {s.value}
              </p>
            </div>
          ))}
        </div>

        {/* active */}
        {activeRuns.length > 0 && (
          <div className='rounded-lg border border-sky-200 bg-sky-50/50 p-4 dark:border-sky-500/30 dark:bg-sky-500/5'>
            <p className='text-[12.5px] font-semibold text-slate-800 dark:text-foreground'>
              Running now
            </p>
            {activeRuns.map((r) => {
              const prog =
                liveProgress[r.id] ??
                (r.progress ? (JSON.parse(r.progress) as Record<string, unknown>) : null)
              return (
                <div key={r.id} className='mt-1'>
                  <p className='flex items-center gap-1 text-[12px] text-slate-600 dark:text-muted-foreground'>
                    <button
                      type='button'
                      onClick={() => toggleLog(r.id)}
                      aria-expanded={openLogs.has(r.id)}
                      aria-label={`${openLogs.has(r.id) ? 'Hide' : 'Show'} the log of ${r.job_id}`}
                      className='shrink-0 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-foreground'
                    >
                      <ChevronRight
                        className={cn(
                          'h-3 w-3 transition-transform',
                          openLogs.has(r.id) && 'rotate-90'
                        )}
                        aria-hidden
                      />
                    </button>
                    <span>
                      <span className='font-mono text-[11.5px]'>{r.job_id}</span>
                      {r.label && ` · ${r.label}`} · started {rel(r.started_at)}
                      {prog &&
                        ` · ${Object.entries(prog)
                          .filter(([, v]) => typeof v !== 'object')
                          .map(([k, v]) => `${k} ${v}`)
                          .join(', ')}`}
                    </span>
                  </p>
                  {openLogs.has(r.id) && (
                    <div className='ml-4 mt-1'>
                      <JobRunLog runId={r.id} running />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* help-video renders (#1532): queue order, progress, estimates, cancel */}
        {isAdmin && <HelpVideoRenderQueue />}

        {/* cron roster */}
        <div className='rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
          <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>Core jobs</p>
          <div className='mt-2 overflow-x-auto'>{cronTable(cronGroups.core)}</div>
          {dryReportPanel}
          {[...cronGroups.byExt.entries()].map(([ext, list]) => (
            <div key={ext} className='mt-4'>
              <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>
                Extension: <span className='font-mono text-[12px]'>{ext}</span>
              </p>
              <div className='mt-2 overflow-x-auto'>{cronTable(list)}</div>
            </div>
          ))}
        </div>

        {/* history */}
        <div className='rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
          <div className='flex flex-wrap items-center gap-2'>
            <p className='mr-auto text-[13px] font-semibold text-slate-800 dark:text-foreground'>
              Run history
            </p>
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
              placeholder='Filter by job id…'
              className='h-7 w-[180px] rounded-md border border-slate-200 bg-background px-2 text-[12px] dark:border-border'
            />
            <span className='flex rounded-md border border-slate-200 p-0.5 dark:border-border'>
              {KINDS.map((k) => (
                <button
                  key={k || 'all'}
                  type='button'
                  onClick={() => {
                    setKind(k)
                    setPage(1)
                  }}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px] font-medium capitalize',
                    kind === k
                      ? 'bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                      : 'text-slate-400 hover:text-slate-600'
                  )}
                >
                  {k || 'All'}
                </button>
              ))}
            </span>
            <span className='flex rounded-md border border-slate-200 p-0.5 dark:border-border'>
              {['', 'completed', 'error', 'running'].map((st) => (
                <button
                  key={st || 'all'}
                  type='button'
                  onClick={() => {
                    setStatus(st)
                    setPage(1)
                  }}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px] font-medium capitalize',
                    status === st
                      ? 'bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                      : 'text-slate-400 hover:text-slate-600'
                  )}
                >
                  {st || 'Any status'}
                </button>
              ))}
            </span>
            <button
              type='button'
              onClick={() => void runs.refetch()}
              className='rounded-md border border-slate-200 p-1 text-slate-400 hover:text-slate-600 dark:border-border'
              title='Refresh'
            >
              <RotateCw className='h-3.5 w-3.5' strokeWidth={2} />
            </button>
          </div>

          <div className='mt-3 overflow-x-auto' ref={settledRuns.containerRef}>
            <table className='w-full text-[12px]'>
              <thead>
                <tr className='text-left text-[10.5px] uppercase tracking-wide text-slate-400'>
                  <th className='py-1 pr-3 font-semibold'>Job</th>
                  <th className='py-1 pr-3 font-semibold'>Kind</th>
                  <th className='py-1 pr-3 font-semibold'>Status</th>
                  <th className='py-1 pr-3 font-semibold'>Started</th>
                  <th className='py-1 pr-3 font-semibold'>Duration</th>
                  <th className='py-1 pr-3 font-semibold'>By</th>
                  <th className='py-1 font-semibold'>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const staleRunning =
                    r.status === 'running' &&
                    Date.now() - new Date(r.started_at).getTime() > 3_600_000
                  return (
                    <tr
                      key={r.id}
                      data-departed={departedRuns.has(String(r.id)) || undefined}
                      className={cn(
                        'border-t border-slate-100 align-top dark:border-border',
                        departedRuns.has(String(r.id)) && 'opacity-50'
                      )}
                    >
                      <td className='py-1.5 pr-3 font-mono text-[11.5px] text-slate-700 dark:text-foreground'>
                        <button
                          type='button'
                          onClick={() => toggleLog(r.id)}
                          aria-expanded={openLogs.has(r.id)}
                          aria-label={`${openLogs.has(r.id) ? 'Hide' : 'Show'} the log of run ${r.id}`}
                          className='mr-1 inline-flex align-middle rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-foreground'
                        >
                          <ChevronRight
                            className={cn(
                              'h-3 w-3 transition-transform',
                              openLogs.has(r.id) && 'rotate-90'
                            )}
                            aria-hidden
                          />
                        </button>
                        {r.job_id}
                        {openLogs.has(r.id) && (
                          <div className='mt-1.5 w-[min(640px,90vw)] font-sans'>
                            <JobRunLog runId={r.id} running={r.status === 'running'} />
                          </div>
                        )}
                      </td>
                      <td className='py-1.5 pr-3 text-slate-500 dark:text-muted-foreground'>
                        {r.kind}
                        {r.extension_id && (
                          <span className='ml-1 text-[10.5px] text-slate-400'>
                            ({r.extension_id})
                          </span>
                        )}
                      </td>
                      <td className='py-1.5 pr-3'>
                        <StatusPill status={r.status} staleRunning={staleRunning} />
                      </td>
                      <td
                        className='py-1.5 pr-3 text-slate-500 dark:text-muted-foreground'
                        title={new Date(r.started_at).toLocaleString()}
                      >
                        {rel(r.started_at)}
                      </td>
                      <td className='py-1.5 pr-3 tabular-nums text-slate-500 dark:text-muted-foreground'>
                        {fmtDur(r.duration_ms)}
                      </td>
                      <td className='py-1.5 pr-3 text-slate-500 dark:text-muted-foreground'>
                        {r.triggered_by_name || 'schedule'}
                      </td>
                      <td className='max-w-[420px] py-1.5'>
                        {/* #21 — the run in one sentence; the stored outcome / error stays in
                            the tip and the run's log. */}
                        {r.sentence ? (
                          <span
                            className={cn(
                              'break-words text-[11.5px]',
                              r.error
                                ? 'text-red-600 dark:text-red-400'
                                : 'text-slate-600 dark:text-muted-foreground'
                            )}
                            data-tip={
                              (r.error ?? r.outcome ?? '').split('\n')[0].slice(0, 300) || undefined
                            }
                            data-job-run-sentence={r.id}
                          >
                            {r.sentence}
                          </span>
                        ) : r.error ? (
                          <span className='break-words text-[11.5px] text-red-600 dark:text-red-400'>
                            {r.error.split('\n')[0].slice(0, 300)}
                          </span>
                        ) : (
                          <span className='break-words text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                            {r.outcome ?? '—'}
                          </span>
                        )}
                        {r.skipped_ids && (r.skipped_count ?? 0) > 0 && (
                          <button
                            type='button'
                            onClick={() => setSkippedRun(r.id)}
                            data-job-run-skipped={r.id}
                            className='mt-0.5 block text-[11px] font-medium text-slate-600 underline decoration-nvr-cyan/60 underline-offset-2 hover:text-slate-900 dark:text-muted-foreground dark:hover:text-foreground'
                          >
                            See the {(r.skipped_count ?? 0).toLocaleString()} skipped
                          </button>
                        )}
                        {r.error && isAdmin && (
                          <div className='mt-1'>
                            <ExplainButton kind='job-run' params={{ id: r.id }} />
                          </div>
                        )}
                        {isAdmin && r.chain_id && r.status !== 'running' && (
                          <button
                            type='button'
                            data-job-run-path={r.id}
                            onClick={() =>
                              setPathRun({
                                chainId: String(r.chain_id),
                                label: `${r.job_id} · ${new Date(r.started_at).toLocaleString()}`
                              })
                            }
                            className='mt-0.5 flex items-center gap-1 text-[11px] font-medium text-slate-600 underline decoration-nvr-cyan/60 underline-offset-2 hover:text-slate-900 dark:text-muted-foreground dark:hover:text-foreground'
                            title='Every write, workflow move, push and message this run made'
                          >
                            <GitBranch className='h-3 w-3' strokeWidth={2} aria-hidden />
                            Show what it wrote
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={7} className='py-6 text-center text-[12px] text-slate-400'>
                      {runs.isLoading ? 'Loading…' : 'No runs match.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {total > 50 && (
            <div className='mt-2 flex items-center justify-end gap-2 text-[12px] text-slate-500'>
              <button
                type='button'
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className='rounded border border-slate-200 px-2 py-0.5 disabled:opacity-40 dark:border-border'
              >
                Prev
              </button>
              <span>
                {page} / {Math.max(1, Math.ceil(total / 50))}
              </span>
              <button
                type='button'
                disabled={page >= Math.ceil(total / 50)}
                onClick={() => setPage((p) => p + 1)}
                className='rounded border border-slate-200 px-2 py-0.5 disabled:opacity-40 dark:border-border'
              >
                Next
              </button>
            </div>
          )}
        </div>
      </div>
      <JobRunSkippedSheet runId={skippedRun} onClose={() => setSkippedRun(null)} />
      <NivaroProvider client={sharedClient}>
        <EventPathSheet
          target={pathRun ? { chainId: pathRun.chainId } : null}
          event={pathRun ? { label: pathRun.label } : null}
          onClose={() => setPathRun(null)}
          onOpenRecord={(c, id) => navigate(`/collections/${c}/${id}`)}
          onOpenEvent={(t) =>
            setPathRun((cur) => ({ chainId: t.chainId, label: cur?.label ?? '' }))
          }
        />
      </NivaroProvider>
    </div>
  )
}
