import { ConfirmButton, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Lock,
  MousePointerClick,
  Play,
  Plus,
  Trash2,
  X
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn, formatDateTime, formatRelative } from '@/lib/utils'
import { hubToast } from '../hub-api'
import {
  type ChipTone,
  dangerArmed,
  dangerGhost,
  Field,
  ghostButton,
  SectionCard,
  ToneChip
} from '../hub-parts'
import {
  type BrowserState,
  CLICK_ROLES,
  createJourney,
  deleteJourney,
  durationWords,
  fetchEnvJourneys,
  JOURNEY_TRIGGER_WORDS,
  type Journey,
  type JourneyAlert,
  type JourneyBody,
  type JourneyOnFail,
  type JourneyRun,
  type JourneyRunStatus,
  type JourneyStep,
  type JourneyTrend,
  journeyKeys,
  runJourneyNow,
  STEP_WORDS,
  type StepKind,
  saveJourney,
  shotUrl,
  writeStepCount
} from './journeys-api'

/**
 * Browser journeys on the Smoke checks tab: short scripted walks through an environment's UI in a
 * real browser, after deploys and on a schedule (routes/hub-verify-journeys.ts). Owners read;
 * administrators add, edit, run and remove. `?journey=<id>&jrun=<id>` opens one run (a failure
 * notice links there).
 */

const RUN_TONE: Record<JourneyRunStatus, ChipTone> = {
  passed: 'ok',
  failed: 'down',
  queued: 'neutral',
  running: 'live',
  unverified: 'warn',
  missed: 'warn'
}
const RUN_WORDS: Record<JourneyRunStatus, string> = {
  passed: 'Passed',
  failed: 'Failed',
  queued: 'Waiting',
  running: 'Running',
  unverified: 'Not judged',
  missed: 'Missed'
}
/** Trend dots: one per run, oldest first. Solid fills, readable in both themes. */
const DOT_CLASS: Record<JourneyRunStatus, string> = {
  passed: 'bg-emerald-500 dark:bg-emerald-400',
  failed: 'bg-red-500 dark:bg-red-400',
  unverified: 'bg-amber-400 dark:bg-amber-300',
  queued: 'bg-slate-300 dark:bg-slate-600',
  running: 'bg-sky-400 dark:bg-sky-300',
  missed: 'bg-slate-400 dark:bg-slate-500'
}

function RunChip({ status }: { status: JourneyRunStatus }) {
  return (
    <ToneChip
      tone={RUN_TONE[status]}
      icon={status === 'passed' ? Check : status === 'failed' ? X : undefined}
    >
      {RUN_WORDS[status]}
    </ToneChip>
  )
}

export function JourneysCard({
  envId,
  isAdmin,
  linked,
  openJourney,
  openRun
}: {
  envId: number
  isAdmin: boolean
  linked: boolean
  openJourney: number | null
  openRun: number | null
}) {
  const q = useQuery({
    queryKey: journeyKeys.env(envId),
    queryFn: () => fetchEnvJourneys(envId),
    refetchInterval: (query) =>
      query.state.data?.runs.some((r) => r.status === 'queued' || r.status === 'running')
        ? 3_000
        : 30_000
  })
  // null = closed, 'new' = adding, a number = editing that journey.
  const [editing, setEditing] = useState<number | 'new' | null>(null)
  const data = q.data
  const full = !!data && data.journeys.length >= data.max_journeys
  return (
    <SectionCard
      title='Browser journeys'
      description='Short walks through the app in a real browser — open a page, sign in as the smoke account, click, check what shows. They run after every deploy and, if you set one, on a schedule.'
      actions={
        isAdmin && editing === null && data ? (
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-white'
            disabled={full}
            data-tip={full ? `At most ${data.max_journeys} journeys per environment` : undefined}
            onClick={() => setEditing('new')}
          >
            <Plus className='mr-1 h-3.5 w-3.5' aria-hidden /> Add a journey
          </Button>
        ) : undefined
      }
    >
      {!data ? (
        q.isError ? (
          <div className='p-4'>
            <QueryErrorState
              error={q.error}
              what='the browser journeys'
              onRetry={() => void q.refetch()}
            />
          </div>
        ) : (
          <div className='p-4'>
            <Skeleton className='h-16 w-full' />
          </div>
        )
      ) : (
        <>
          <BrowserNotice state={data.browser} runs={data.runs} />
          {data.production && (
            <p className='m-0 flex items-start gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-[12px] text-slate-600 dark:border-border dark:bg-muted/30 dark:text-slate-300'>
              <Lock className='mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400' aria-hidden />
              <span>
                Production: journeys here only look. A journey that types or submits needs an
                administrator to allow it, with a reason.
              </span>
            </p>
          )}
          {!linked && data.journeys.some((j) => j.steps.some((s) => s.kind === 'sign_in')) && (
            <p className='m-0 border-b border-amber-200 bg-amber-50 px-4 py-2 text-[12px] text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200'>
              The Hub holds no hub token for this environment, so a journey cannot sign in. Set the
              hub token on the Apps tab.
            </p>
          )}
          {editing === 'new' && (
            <JourneyEditor
              envId={envId}
              journey={null}
              production={data.production}
              onDone={() => setEditing(null)}
            />
          )}
          {!data.journeys.length && editing !== 'new' ? (
            <div className='flex items-start gap-3 p-4'>
              <MousePointerClick className='mt-0.5 h-4 w-4 shrink-0 text-slate-400' aria-hidden />
              <p className='m-0 max-w-[65ch] text-[12px] text-slate-600 dark:text-slate-300'>
                No journeys yet. One is worth having: open the home page, sign in, open the list
                people use most and wait for its heading. It catches a deploy whose pages load but
                whose screens do not work.
              </p>
            </div>
          ) : (
            <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
              {data.journeys.map((j) =>
                editing === j.id ? (
                  <li key={j.id}>
                    <JourneyEditor
                      envId={envId}
                      journey={j}
                      production={data.production}
                      onDone={() => setEditing(null)}
                    />
                  </li>
                ) : (
                  <JourneyRow
                    key={j.id}
                    envId={envId}
                    journey={j}
                    trend={data.trends.find((t) => t.journey_id === j.id)}
                    runs={data.runs.filter((r) => r.journey_id === j.id)}
                    isAdmin={isAdmin}
                    initiallyOpen={openJourney === j.id}
                    openRun={openJourney === j.id ? openRun : null}
                    onEdit={editing === null ? () => setEditing(j.id) : undefined}
                  />
                )
              )}
            </ul>
          )}
        </>
      )}
    </SectionCard>
  )
}

/** Whether journeys can run on this Hub — and, when they cannot or run with less isolation, what the operator can do. */
function BrowserNotice({ state, runs }: { state: BrowserState; runs: JourneyRun[] }) {
  const sandboxFailed = runs.some((r) => r.code === 'JOURNEY_SANDBOX_UNAVAILABLE')
  if (state.available && state.sandbox === 'required' && !sandboxFailed) return null
  const warn = !state.available || state.sandbox === 'refused' || sandboxFailed
  const text = !state.available
    ? 'This Hub has no browser (Chromium), so journeys do not run here. They need the full Hub image.'
    : state.sandbox === 'refused' || sandboxFailed
      ? 'Journeys do not run on this Hub: Chromium’s own sandbox cannot start here, and they never run without it. The operator can run the Hub as a non-root user with user namespaces allowed (for example a seccomp profile that permits them), or set HUB_JOURNEYS_UNSANDBOXED=on to accept reduced isolation.'
      : `Reduced isolation: the operator set HUB_JOURNEYS_UNSANDBOXED=on, so when Chromium’s sandbox cannot start a journey runs without it, in a separate process with no Hub secrets${
          state.runs_as === 'nobody'
            ? ' as an unprivileged user.'
            : ' — but as the same user as the Hub, which can read the Hub’s own settings.'
        }`
  return (
    <p
      className={cn(
        'm-0 border-b px-4 py-2 text-[12px]',
        warn
          ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200'
          : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-border dark:bg-muted/30 dark:text-slate-300'
      )}
    >
      {text}
    </p>
  )
}

function whenWords(j: Journey): string {
  const parts: string[] = []
  if (j.after_deploys) parts.push('after deploys')
  if (j.schedule_minutes) parts.push(`every ${j.schedule_minutes} min`)
  return parts.join(' and ')
}

function rate(passed: number, total: number): string {
  if (!total) return '—'
  return `${Math.round((passed / total) * 100)}%`
}

function TrendDots({
  trend,
  onPick
}: {
  trend: JourneyTrend | undefined
  onPick: (runId: number) => void
}) {
  const recent = trend?.recent ?? []
  if (!recent.length)
    return (
      <span className='text-[11px] text-slate-500 dark:text-muted-foreground'>No runs yet</span>
    )
  return (
    <span className='flex flex-wrap items-center gap-[3px]'>
      {recent.map((r) => (
        <button
          key={r.id}
          type='button'
          onClick={() => onPick(r.id)}
          aria-label={`${RUN_WORDS[r.status]} ${formatDateTime(r.at ?? '')}`}
          data-tip={`${RUN_WORDS[r.status]} · ${durationWords(r.ms)} · ${JOURNEY_TRIGGER_WORDS[r.trigger] ?? 'After a change'} · ${formatDateTime(r.at ?? '')}`}
          className={cn(
            'h-3 w-1.5 rounded-[2px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60',
            DOT_CLASS[r.status]
          )}
        />
      ))}
    </span>
  )
}

function JourneyRow({
  envId,
  journey: j,
  trend,
  runs,
  isAdmin,
  initiallyOpen,
  openRun,
  onEdit
}: {
  envId: number
  journey: Journey
  trend: JourneyTrend | undefined
  runs: JourneyRun[]
  isAdmin: boolean
  initiallyOpen: boolean
  openRun: number | null
  onEdit?: () => void
}) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(initiallyOpen)
  const [runOpen, setRunOpen] = useState<number | null>(openRun)
  const run = useMutation({
    mutationFn: () => runJourneyNow(j.id),
    onSuccess: (r) => {
      toast.success('Journey started')
      setOpen(true)
      setRunOpen(r.run_id)
      void qc.invalidateQueries({ queryKey: journeyKeys.env(envId) })
    },
    onError: (e) => hubToast(e, 'The journey could not start')
  })
  const last = runs[0]
  return (
    <li>
      <div className='flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3'>
        <button
          type='button'
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className='flex min-w-0 flex-[1_1_220px] items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50'
        >
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150',
              open && 'rotate-90'
            )}
            aria-hidden
          />
          <span className='min-w-0'>
            <span className='block truncate text-[13px] font-medium text-slate-800 dark:text-foreground'>
              {j.name}
            </span>
            <span className='block text-[11px] text-slate-500 dark:text-muted-foreground'>
              {j.enabled ? `${j.steps.length} steps, ${whenWords(j)}` : 'Off — nothing runs'}
            </span>
          </span>
        </button>
        <div className='flex w-full flex-wrap items-center gap-1.5 pl-[22px] sm:w-auto sm:pl-0'>
          {last && <RunChip status={last.status} />}
          {j.read_only ? (
            <ToneChip tone='neutral' compact>
              Only looks
            </ToneChip>
          ) : j.writes_allowed ? (
            <ToneChip tone='warn' compact tip={j.writes_reason ?? undefined}>
              Types · allowed
            </ToneChip>
          ) : (
            <ToneChip tone='neutral' compact>
              Types
            </ToneChip>
          )}
          {j.fail_streak > 1 && (
            <ToneChip tone='down' compact>
              {j.fail_streak} failed in a row
            </ToneChip>
          )}
        </div>
        <div className='flex w-full flex-wrap items-center gap-x-4 gap-y-1.5 pl-[22px] sm:w-auto sm:pl-0'>
          <TrendDots
            trend={trend}
            onPick={(id) => {
              setOpen(true)
              setRunOpen(id)
            }}
          />
          {trend && trend.total_7d > 0 && (
            <span className='text-[11px] tabular-nums text-slate-500 dark:text-muted-foreground'>
              24 h {rate(trend.passed_24h, trend.total_24h)} · 7 d{' '}
              {rate(trend.passed_7d, trend.total_7d)} · median {durationWords(trend.median_ms)} ·
              slowest {durationWords(trend.slowest_ms)}
            </span>
          )}
        </div>
        {isAdmin && (
          <div className='ml-auto flex items-center gap-1'>
            <Button
              size='sm'
              variant='outline'
              className='h-8'
              disabled={run.isPending}
              onClick={() => run.mutate()}
            >
              <Play className='mr-1.5 h-3.5 w-3.5' aria-hidden />
              {run.isPending ? 'Starting…' : 'Run now'}
            </Button>
            {onEdit && (
              <button type='button' className={ghostButton} onClick={onEdit}>
                Edit
              </button>
            )}
          </div>
        )}
      </div>
      {open && (
        <div className='space-y-3 px-4 pb-4 sm:pl-10'>
          <ol className='m-0 list-none space-y-0.5 p-0 text-[12px] text-slate-600 dark:text-slate-300'>
            {j.steps.map((s, i) => (
              <li key={s.id ?? i} className='flex gap-2'>
                <span className='w-5 shrink-0 text-right tabular-nums text-slate-400'>{i + 1}</span>
                <span className='min-w-0 break-words'>{stepSummary(s)}</span>
              </li>
            ))}
          </ol>
          <RunList runs={runs} openRun={runOpen} setOpenRun={setRunOpen} />
        </div>
      )}
    </li>
  )
}

/** The same words the Hub uses in its run logs (journey-steps.ts stepWords). */
function stepSummary(s: JourneyStep): string {
  const t = s.target
  const what = t ? (t.by === 'role' ? `${t.role} “${t.name}”` : `“${t.name}”`) : ''
  switch (s.kind) {
    case 'goto':
      return `Go to ${s.path}`
    case 'sign_in':
      return 'Sign in as the smoke account'
    case 'click':
      return `Click ${what}`
    case 'fill':
      return `Fill ${what} with “${s.value ?? ''}”`
    case 'submit':
      return t ? `Submit ${what}` : 'Submit (press Enter)'
    case 'wait_text':
      return `Wait for “${s.text}”`
    case 'expect_text':
      return s.absent ? `Expect no “${s.text}”` : `Expect “${s.text}”`
    case 'expect_url':
      return `Expect the address ${s.match === 'exact' ? 'to be' : s.match === 'contains' ? 'to contain' : 'to start with'} ${s.path}`
    case 'screenshot':
      return s.label ? `Take a picture: ${s.label}` : 'Take a picture'
  }
}

function RunList({
  runs,
  openRun,
  setOpenRun
}: {
  runs: JourneyRun[]
  openRun: number | null
  setOpenRun: (id: number | null) => void
}) {
  if (!runs.length)
    return (
      <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
        No runs yet. The next deploy runs it, or use Run now.
      </p>
    )
  return (
    <ul className='m-0 list-none divide-y divide-slate-100 rounded-md border border-slate-200 p-0 dark:divide-border dark:border-border'>
      {runs.slice(0, 10).map((r) => {
        const expanded = openRun === r.id
        return (
          <li key={r.id}>
            <button
              type='button'
              aria-expanded={expanded}
              onClick={() => setOpenRun(expanded ? null : r.id)}
              className='flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/50'
            >
              <RunChip status={r.status} />
              <span className='text-[12px] text-slate-800 dark:text-foreground'>
                {JOURNEY_TRIGGER_WORDS[r.trigger] ?? 'After a change'}
                {r.version ? ` · ${r.version}` : ''}
              </span>
              {r.ms != null && r.status !== 'queued' && (
                <span className='text-[12px] tabular-nums text-slate-500 dark:text-muted-foreground'>
                  {durationWords(r.ms)}
                </span>
              )}
              <span
                className='ml-auto text-[12px] text-slate-500 dark:text-muted-foreground'
                data-tip={formatDateTime(r.finished_at ?? r.due_at ?? r.created_at ?? '')}
              >
                {r.status === 'queued'
                  ? `due ${formatRelative(r.due_at ?? '')}`
                  : formatRelative(r.finished_at ?? r.started_at ?? r.created_at ?? '')}
              </span>
            </button>
            {expanded && <RunDetail run={r} />}
          </li>
        )
      })}
    </ul>
  )
}

function RunDetail({ run: r }: { run: JourneyRun }) {
  const pictures = useMemo(() => Array.from({ length: r.shots }, (_, n) => n), [r.shots])
  return (
    <div className='space-y-3 border-t border-slate-100 px-3 py-3 dark:border-border'>
      {r.reason && (
        <p
          className={cn(
            'm-0 text-[12px]',
            r.status === 'failed'
              ? 'text-red-700 dark:text-red-400'
              : 'text-slate-600 dark:text-slate-300'
          )}
        >
          {r.reason}
        </p>
      )}
      {r.steps.length > 0 && (
        <div className='overflow-x-auto'>
          <table className='w-full min-w-[420px] text-left text-[12px]'>
            <thead>
              <tr className='text-[11px] text-slate-500 dark:text-muted-foreground'>
                <th className='w-6 py-1 pr-2 font-medium'>#</th>
                <th className='py-1 pr-3 font-medium'>Step</th>
                <th className='py-1 pr-3 font-medium'>Time</th>
                <th className='py-1 font-medium'>Result</th>
              </tr>
            </thead>
            <tbody>
              {r.steps.map((s, i) => (
                <tr key={s.id} className='border-t border-slate-100 align-top dark:border-border'>
                  <td className='py-1.5 pr-2 tabular-nums text-slate-400'>{i + 1}</td>
                  <td className='py-1.5 pr-3 text-slate-800 dark:text-foreground'>{s.words}</td>
                  <td className='whitespace-nowrap py-1.5 pr-3 tabular-nums text-slate-500 dark:text-muted-foreground'>
                    {durationWords(s.ms)}
                  </td>
                  <td
                    className={cn(
                      'py-1.5',
                      s.ok === true
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : s.ok === false
                          ? s.judged
                            ? 'text-red-700 dark:text-red-400'
                            : 'text-amber-800 dark:text-amber-300'
                          : 'text-slate-400 dark:text-muted-foreground'
                    )}
                  >
                    {s.ok === true ? 'OK' : s.ok === false ? s.reason : 'Not run'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pictures.length > 0 && (
        <div className='flex flex-wrap gap-2'>
          {pictures.map((n) => (
            <a
              key={n}
              href={shotUrl(r.id, n)}
              target='_blank'
              rel='noreferrer'
              className='block overflow-hidden rounded-md border border-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60 dark:border-border'
            >
              <img
                src={shotUrl(r.id, n)}
                alt={`Page at step ${(r.steps.find((s) => s.shot === n)?.words ?? `${n + 1}`).slice(0, 80)}`}
                loading='lazy'
                className='h-32 w-auto max-w-full bg-slate-100 object-contain dark:bg-muted'
              />
            </a>
          ))}
        </div>
      )}
      {r.sandbox && (
        <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
          {r.sandbox === 'on'
            ? 'Browser ran in its own sandbox, in a separate process with no Hub secrets.'
            : r.sandbox === 'suid-sandbox'
              ? 'Browser ran in Chromium’s sandbox (through the image’s sandbox helper), in a separate process with no Hub secrets.'
              : 'Reduced isolation: the browser ran without its own sandbox (the operator allowed it with HUB_JOURNEYS_UNSANDBOXED=on), in a separate process with no Hub secrets.'}
        </p>
      )}
      {r.blocked_hosts.length > 0 && (
        <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
          Blocked requests to other sites: {r.blocked_hosts.join(', ')}
        </p>
      )}
    </div>
  )
}

// ─── Editor ────────────────────────────────────────────────────────────────────

type DraftStep = JourneyStep & { key: string }

let seq = 0
const nextKey = () => `s${++seq}`

const KIND_OPTIONS = (Object.keys(STEP_WORDS) as StepKind[]).map((k) => ({
  value: k,
  label: STEP_WORDS[k]
}))
const ROLE_OPTIONS = CLICK_ROLES.map((r) => ({ value: r, label: r }))
const FIND_OPTIONS = [
  { value: 'role', label: 'By role and name' },
  { value: 'text', label: 'By the text it shows' }
]
const MATCH_OPTIONS = [
  { value: 'starts', label: 'Starts with' },
  { value: 'exact', label: 'Is exactly' },
  { value: 'contains', label: 'Contains' }
]
const FAIL_OPTIONS = [
  { value: 'notify', label: 'Tell the app’s people' },
  { value: 'rollback', label: 'Tell them, and let the rollback rule roll back' }
]
const ALERT_OPTIONS = [
  { value: 'notify', label: 'Tell the app’s people' },
  { value: 'page', label: 'Page the person on call' },
  { value: 'incident', label: 'Open an incident and page' }
]
const VIEWPORT_OPTIONS = [
  { value: 'desktop', label: 'Desktop' },
  { value: 'phone', label: 'Phone' }
]

function blankStep(kind: StepKind): DraftStep {
  const s: DraftStep = { key: nextKey(), kind }
  if (kind === 'goto') s.path = '/'
  if (kind === 'click') s.target = { by: 'role', role: 'button', name: '' }
  if (kind === 'fill') {
    s.target = { by: 'label', name: '' }
    s.value = ''
  }
  if (kind === 'wait_text' || kind === 'expect_text') s.text = ''
  if (kind === 'expect_url') {
    s.path = '/'
    s.match = 'starts'
  }
  return s
}

function starterSteps(): DraftStep[] {
  return [
    { ...blankStep('goto'), path: '/' },
    blankStep('sign_in'),
    { ...blankStep('wait_text'), text: '' }
  ]
}

function toBody(s: DraftStep): JourneyStep {
  const { key: _key, ...rest } = s
  return rest
}

function JourneyEditor({
  envId,
  journey,
  production,
  onDone
}: {
  envId: number
  journey: Journey | null
  production: boolean
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [steps, setSteps] = useState<DraftStep[]>([])
  const [afterDeploys, setAfterDeploys] = useState(true)
  const [settle, setSettle] = useState('30')
  const [schedule, setSchedule] = useState('')
  const [onFail, setOnFail] = useState<JourneyOnFail>('notify')
  const [alert, setAlert] = useState<JourneyAlert>('notify')
  const [alertAfter, setAlertAfter] = useState('2')
  const [viewport, setViewport] = useState<'desktop' | 'phone'>('desktop')
  const [maxSeconds, setMaxSeconds] = useState('60')
  const [writesAllowed, setWritesAllowed] = useState(false)
  const [writesReason, setWritesReason] = useState('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the stored journey changes
  useEffect(() => {
    setName(journey?.name ?? 'Open the main list')
    setEnabled(journey?.enabled ?? true)
    setSteps(
      journey ? journey.steps.map((s) => ({ ...s, key: s.id ?? nextKey() })) : starterSteps()
    )
    setAfterDeploys(journey?.after_deploys ?? true)
    setSettle(String(journey?.settle_seconds ?? 30))
    setSchedule(journey?.schedule_minutes ? String(journey.schedule_minutes) : '')
    setOnFail(journey?.on_fail ?? 'notify')
    setAlert(journey?.alert ?? 'notify')
    setAlertAfter(String(journey?.alert_after ?? 2))
    setViewport(journey?.viewport ?? 'desktop')
    setMaxSeconds(String(journey?.max_seconds ?? 60))
    setWritesAllowed(journey?.writes_allowed ?? false)
    setWritesReason(journey?.writes_reason ?? '')
  }, [journey?.updated_at])
  const typing = writeStepCount(steps)
  const needsMark = production && typing > 0
  const done = () => {
    void qc.invalidateQueries({ queryKey: journeyKeys.env(envId) })
    onDone()
  }
  const body = (): JourneyBody => ({
    name,
    enabled,
    steps: steps.map(toBody),
    viewport,
    max_seconds: Number(maxSeconds),
    after_deploys: afterDeploys,
    settle_seconds: Number(settle),
    schedule_minutes: schedule.trim() ? Number(schedule) : null,
    on_fail: onFail,
    alert,
    alert_after: Number(alertAfter),
    writes_allowed: needsMark && writesAllowed,
    writes_reason: needsMark && writesAllowed ? writesReason : null
  })
  const save = useMutation({
    mutationFn: () => (journey ? saveJourney(journey.id, body()) : createJourney(envId, body())),
    onSuccess: () => {
      toast.success('Journey saved')
      done()
    },
    onError: (e) => hubToast(e, 'The journey could not be saved')
  })
  const remove = useMutation({
    mutationFn: () => deleteJourney((journey as Journey).id),
    onSuccess: () => {
      toast.success('Journey removed')
      done()
    },
    onError: (e) => hubToast(e, 'The journey could not be removed')
  })
  const set = (key: string, patch: Partial<DraftStep>) =>
    setSteps((list) => list.map((s) => (s.key === key ? { ...s, ...patch } : s)))
  const move = (i: number, by: -1 | 1) =>
    setSteps((list) => {
      const next = [...list]
      const [s] = next.splice(i, 1)
      next.splice(i + by, 0, s)
      return next
    })
  const blocked =
    save.isPending ||
    !name.trim() ||
    !steps.length ||
    (!afterDeploys && !schedule.trim()) ||
    (needsMark && (!writesAllowed || writesReason.trim().length < 10))

  return (
    <div className='space-y-4 border-b border-slate-200 bg-slate-50/60 p-4 dark:border-border dark:bg-muted/20'>
      <div className='grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_7rem]'>
        <Field id={`j-name-${envId}`} label='Name'>
          <Input
            id={`j-name-${envId}`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className='h-8 text-[13px]'
          />
        </Field>
        <Field id={`j-viewport-${envId}`} label='Screen'>
          <SimpleSelect
            value={viewport}
            onChange={(v) => setViewport(v as 'desktop' | 'phone')}
            options={VIEWPORT_OPTIONS}
            ariaLabel='Screen size'
            className='h-8 bg-white text-left text-[13px] dark:bg-background'
            triggerProps={{ id: `j-viewport-${envId}` }}
          />
        </Field>
        <Field id={`j-enabled-${envId}`} label='Runs'>
          <div className='flex h-8 items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'>
            <Switch id={`j-enabled-${envId}`} checked={enabled} onCheckedChange={setEnabled} />
            {enabled ? 'On' : 'Off'}
          </div>
        </Field>
      </div>

      <fieldset className='m-0 min-w-0 border-0 p-0'>
        <legend className='mb-2 p-0 text-[12px] font-medium text-slate-700 dark:text-foreground'>
          Steps
        </legend>
        <ol className='m-0 list-none space-y-2 p-0'>
          {steps.map((s, i) => (
            <li
              key={s.key}
              className='rounded-md border border-slate-200 bg-white p-3 dark:border-border dark:bg-card'
            >
              <div className='flex flex-wrap items-end gap-2'>
                <div className='w-full sm:w-44'>
                  <Field id={`j-kind-${s.key}`} label={`Step ${i + 1}`}>
                    <SimpleSelect
                      value={s.kind}
                      onChange={(v) => set(s.key, { ...blankStep(v as StepKind), key: s.key })}
                      options={KIND_OPTIONS}
                      ariaLabel={`Step ${i + 1} kind`}
                      className='h-8 bg-white text-left text-[13px] dark:bg-background'
                      triggerProps={{ id: `j-kind-${s.key}` }}
                    />
                  </Field>
                </div>
                <StepFields step={s} set={(p) => set(s.key, p)} />
                <div className='ml-auto flex items-center gap-0.5'>
                  <button
                    type='button'
                    className={ghostButton}
                    aria-label={`Move step ${i + 1} up`}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp className='h-3.5 w-3.5' aria-hidden />
                  </button>
                  <button
                    type='button'
                    className={ghostButton}
                    aria-label={`Move step ${i + 1} down`}
                    disabled={i === steps.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown className='h-3.5 w-3.5' aria-hidden />
                  </button>
                  <button
                    type='button'
                    className={dangerGhost}
                    aria-label={`Remove step ${i + 1}`}
                    disabled={steps.length === 1}
                    onClick={() => setSteps((list) => list.filter((x) => x.key !== s.key))}
                  >
                    <Trash2 className='h-3.5 w-3.5' aria-hidden />
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ol>
        <div className='mt-2 flex flex-wrap items-center gap-2'>
          <button
            type='button'
            className={ghostButton}
            disabled={steps.length >= 25}
            onClick={() => setSteps((list) => [...list, blankStep('click')])}
          >
            <Plus className='h-3.5 w-3.5' aria-hidden /> Add a step
          </button>
          <span className='text-[11px] tabular-nums text-slate-500 dark:text-muted-foreground'>
            {steps.length} of 25 · start with Go to · text you type here is shown in run logs, so
            never put a password in a step · pictures show what the smoke account sees (it reads
            every collection), and the app’s owners on the Hub see them too
          </span>
        </div>
      </fieldset>

      <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        <Field
          id={`j-after-${envId}`}
          label='After deploys'
          hint={afterDeploys ? `Waits ${settle || 0} s after each one` : 'Not after deploys'}
        >
          <div className='flex h-8 items-center gap-2'>
            <Switch
              id={`j-after-${envId}`}
              checked={afterDeploys}
              onCheckedChange={setAfterDeploys}
            />
            <Input
              aria-label='Seconds to wait after a deploy'
              inputMode='numeric'
              value={settle}
              disabled={!afterDeploys}
              onChange={(e) => setSettle(e.target.value)}
              className='h-8 w-20 text-[13px] tabular-nums'
            />
          </div>
        </Field>
        <Field
          id={`j-schedule-${envId}`}
          label='Also every … minutes'
          hint='5–1440; empty = no schedule'
        >
          <Input
            id={`j-schedule-${envId}`}
            inputMode='numeric'
            value={schedule}
            placeholder='e.g. 15'
            onChange={(e) => setSchedule(e.target.value)}
            className='h-8 text-[13px] tabular-nums'
          />
        </Field>
        <Field id={`j-max-${envId}`} label='Time limit' hint='Seconds for the whole walk, 10–120'>
          <Input
            id={`j-max-${envId}`}
            inputMode='numeric'
            value={maxSeconds}
            onChange={(e) => setMaxSeconds(e.target.value)}
            className='h-8 text-[13px] tabular-nums'
          />
        </Field>
        <Field
          id={`j-fail-${envId}`}
          label='When it fails after a deploy'
          hint={
            onFail === 'rollback'
              ? 'After a promotion, while the rollback rule (Releases tab) watches it.'
              : 'Urgent on production.'
          }
        >
          <SimpleSelect
            value={onFail}
            onChange={(v) => setOnFail(v as JourneyOnFail)}
            options={FAIL_OPTIONS}
            ariaLabel='When it fails after a deploy'
            className='h-8 bg-white text-left text-[13px] dark:bg-background'
            triggerProps={{ id: `j-fail-${envId}` }}
          />
        </Field>
      </div>
      {schedule.trim() !== '' && (
        <div className='grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]'>
          <Field
            id={`j-alert-${envId}`}
            label='When scheduled runs keep failing'
            hint='Once per run of failures; a pass closes the pages and says it recovered.'
          >
            <SimpleSelect
              value={alert}
              onChange={(v) => setAlert(v as JourneyAlert)}
              options={ALERT_OPTIONS}
              ariaLabel='When scheduled runs keep failing'
              className='h-8 bg-white text-left text-[13px] dark:bg-background'
              triggerProps={{ id: `j-alert-${envId}` }}
            />
          </Field>
          <Field id={`j-after-n-${envId}`} label='After … in a row' hint='1–10'>
            <Input
              id={`j-after-n-${envId}`}
              inputMode='numeric'
              value={alertAfter}
              onChange={(e) => setAlertAfter(e.target.value)}
              className='h-8 text-[13px] tabular-nums'
            />
          </Field>
        </div>
      )}

      {needsMark && (
        <div className='space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/30'>
          <p className='m-0 text-[12px] text-amber-900 dark:text-amber-200'>
            This is production, and {typing} step{typing === 1 ? '' : 's'} type or submit. A
            production journey only looks unless you allow it. The smoke account still cannot change
            data either way.
          </p>
          <div className='flex flex-wrap items-center gap-3'>
            <label
              htmlFor={`j-writes-${envId}`}
              className='flex items-center gap-2 text-[12px] text-amber-900 dark:text-amber-200'
            >
              <Switch
                id={`j-writes-${envId}`}
                checked={writesAllowed}
                onCheckedChange={setWritesAllowed}
              />
              Allow typing and submitting
            </label>
            <Input
              aria-label='Why this journey may type and submit'
              value={writesReason}
              disabled={!writesAllowed}
              placeholder='Why — at least 10 characters (kept with your name)'
              onChange={(e) => setWritesReason(e.target.value)}
              className='h-8 min-w-0 flex-[1_1_260px] bg-white text-[13px] dark:bg-background'
            />
          </div>
        </div>
      )}

      <div className='flex flex-wrap items-center gap-2'>
        {journey && (
          <ConfirmButton
            className={dangerGhost}
            armedClassName={dangerArmed}
            onConfirm={() => remove.mutate()}
            disabled={remove.isPending}
            confirmLabel='Remove it and its runs?'
          >
            Remove journey
          </ConfirmButton>
        )}
        <div className='ml-auto flex flex-wrap items-center gap-2'>
          <button type='button' className={ghostButton} onClick={onDone}>
            Cancel
          </button>
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-white'
            disabled={blocked}
            onClick={() => save.mutate()}
          >
            {save.isPending ? 'Saving…' : 'Save journey'}
          </Button>
        </div>
      </div>
    </div>
  )
}

function StepFields({
  step: s,
  set
}: {
  step: DraftStep
  set: (patch: Partial<DraftStep>) => void
}) {
  const box = 'h-8 bg-white text-[13px] dark:bg-background'
  const id = (f: string) => `j-${f}-${s.key}`
  switch (s.kind) {
    case 'goto':
      return (
        <div className='min-w-0 flex-[1_1_220px]'>
          <Field id={id('path')} label='Path on this environment'>
            <Input
              id={id('path')}
              value={s.path ?? ''}
              onChange={(e) => set({ path: e.target.value })}
              className={cn(box, 'font-mono text-[12px]')}
            />
          </Field>
        </div>
      )
    case 'sign_in':
      return (
        <p className='m-0 min-w-0 flex-[1_1_220px] pb-2 text-[12px] text-slate-500 dark:text-muted-foreground'>
          From here on the browser is the environment’s smoke account: it reads everything, changes
          nothing. Go to a page next.
        </p>
      )
    case 'click': {
      const t = s.target ?? { by: 'role' as const, role: 'button' as const, name: '' }
      return (
        <>
          <div className='w-full sm:w-44'>
            <Field id={id('by')} label='Find it'>
              <SimpleSelect
                value={t.by}
                onChange={(v) =>
                  set({
                    target:
                      v === 'text'
                        ? { by: 'text', name: t.name }
                        : { by: 'role', role: 'button', name: t.name }
                  })
                }
                options={FIND_OPTIONS}
                ariaLabel='How to find it'
                className={cn(box, 'text-left')}
                triggerProps={{ id: id('by') }}
              />
            </Field>
          </div>
          {t.by === 'role' && (
            <div className='w-full sm:w-32'>
              <Field id={id('role')} label='Role'>
                <SimpleSelect
                  value={t.role ?? 'button'}
                  onChange={(v) =>
                    set({ target: { ...t, role: v as (typeof CLICK_ROLES)[number] } })
                  }
                  options={ROLE_OPTIONS}
                  ariaLabel='Role'
                  className={cn(box, 'text-left')}
                  triggerProps={{ id: id('role') }}
                />
              </Field>
            </div>
          )}
          <div className='min-w-0 flex-[1_1_180px]'>
            <Field id={id('name')} label={t.by === 'role' ? 'Its name' : 'The text it shows'}>
              <Input
                id={id('name')}
                value={t.name}
                onChange={(e) => set({ target: { ...t, name: e.target.value } })}
                className={box}
              />
            </Field>
          </div>
        </>
      )
    }
    case 'fill':
    case 'submit': {
      const t = s.target
      return (
        <>
          <div className='min-w-0 flex-[1_1_160px]'>
            <Field
              id={id('label')}
              label={s.kind === 'fill' ? 'Field label' : 'Field label (optional)'}
            >
              <Input
                id={id('label')}
                value={t?.name ?? ''}
                placeholder={s.kind === 'submit' ? 'The field that has focus' : undefined}
                onChange={(e) =>
                  set({
                    target:
                      e.target.value || s.kind === 'fill'
                        ? { by: 'label', name: e.target.value }
                        : undefined
                  })
                }
                className={box}
              />
            </Field>
          </div>
          {s.kind === 'fill' && (
            <div className='min-w-0 flex-[1_1_160px]'>
              <Field id={id('value')} label='Type'>
                <Input
                  id={id('value')}
                  value={s.value ?? ''}
                  onChange={(e) => set({ value: e.target.value })}
                  className={box}
                />
              </Field>
            </div>
          )}
        </>
      )
    }
    case 'wait_text':
    case 'expect_text':
      return (
        <>
          <div className='min-w-0 flex-[1_1_220px]'>
            <Field id={id('text')} label='Text on the page'>
              <Input
                id={id('text')}
                value={s.text ?? ''}
                onChange={(e) => set({ text: e.target.value })}
                className={box}
              />
            </Field>
          </div>
          {s.kind === 'expect_text' && (
            <label
              htmlFor={id('absent')}
              className='flex h-8 items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'
            >
              <Switch
                id={id('absent')}
                checked={!!s.absent}
                onCheckedChange={(v) => set({ absent: v })}
              />
              Must not show
            </label>
          )}
          <div className='w-24'>
            <Field id={id('wait')} label='Wait, ms'>
              <Input
                id={id('wait')}
                inputMode='numeric'
                value={s.timeout_ms == null ? '' : String(s.timeout_ms)}
                placeholder='10000'
                onChange={(e) =>
                  set({ timeout_ms: e.target.value.trim() ? Number(e.target.value) : undefined })
                }
                className={cn(box, 'tabular-nums')}
              />
            </Field>
          </div>
        </>
      )
    case 'expect_url':
      return (
        <>
          <div className='w-full sm:w-36'>
            <Field id={id('match')} label='Address'>
              <SimpleSelect
                value={s.match ?? 'starts'}
                onChange={(v) => set({ match: v as 'exact' | 'starts' | 'contains' })}
                options={MATCH_OPTIONS}
                ariaLabel='How the address matches'
                className={cn(box, 'text-left')}
                triggerProps={{ id: id('match') }}
              />
            </Field>
          </div>
          <div className='min-w-0 flex-[1_1_180px]'>
            <Field id={id('upath')} label='Path'>
              <Input
                id={id('upath')}
                value={s.path ?? ''}
                onChange={(e) => set({ path: e.target.value })}
                className={cn(box, 'font-mono text-[12px]')}
              />
            </Field>
          </div>
        </>
      )
    case 'screenshot':
      return (
        <div className='min-w-0 flex-[1_1_220px]'>
          <Field id={id('shot')} label='Label (optional)'>
            <Input
              id={id('shot')}
              value={s.label ?? ''}
              onChange={(e) => set({ label: e.target.value })}
              className={box}
            />
          </Field>
        </div>
      )
  }
}
