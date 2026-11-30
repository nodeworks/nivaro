import { ConfirmButton, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Circle,
  CircleSlash,
  Loader2,
  Lock,
  Play,
  RotateCcw,
  ShieldCheck,
  XCircle
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { useAuth } from '@/lib/auth'
import { cn, formatDateTime, formatRelative } from '@/lib/utils'
import { hubToast } from '../hub-api'
import { type ChipTone, dangerArmed, dangerGhost, Field, ghostButton, ToneChip } from '../hub-parts'
import {
  type ArgSpec,
  type EnvRunbook,
  fetchEnvRunbooks,
  fetchRun,
  isLive,
  planResume,
  planRunbook,
  RUN_STATUS_WORDS,
  type RunbookPlan,
  type RunRow,
  type RunStatus,
  runAction,
  runbookKeys,
  type StepResult,
  startRunbook
} from './runbook-api'

/**
 * The runbook pieces every Hub page shares: the launcher (pick → parameters → plan → type the
 * environment key → start or ask for approval), one run's steps as they happen, and a short run
 * list. Every step runs through its own Hub button's route as the person who starts it, so a
 * freeze, a deploy window or an open move refuses the step there; the plan says up front which
 * steps the person may not run.
 */

export const STATUS_TONE: Record<RunStatus, ChipTone> = {
  awaiting_approval: 'warn',
  approved: 'live',
  declined: 'neutral',
  expired: 'neutral',
  running: 'live',
  cancelling: 'live',
  succeeded: 'ok',
  failed: 'down',
  cancelled: 'neutral',
  interrupted: 'warn'
}

export function RunStatusChip({ status }: { status: RunStatus }) {
  return (
    <ToneChip tone={STATUS_TONE[status]} icon={isLive(status) ? Loader2 : undefined}>
      {RUN_STATUS_WORDS[status]}
    </ToneChip>
  )
}

export interface Prefill {
  key: string
  params?: Record<string, string | number>
  /** Bumped by the caller so the same suggestion picked twice opens again. */
  nonce?: number
}

/** One parameter's input: numbers, a choice, a version or plain text. */
function ParamInput({
  spec,
  value,
  onChange,
  idPrefix
}: {
  spec: ArgSpec
  value: string
  onChange: (v: string) => void
  idPrefix: string
}) {
  const id = `${idPrefix}-${spec.name}`
  const hint = [
    spec.help,
    spec.type === 'int' && (spec.min != null || spec.max != null)
      ? `${spec.min ?? '…'} to ${spec.max ?? '…'}`
      : null
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <Field
      id={id}
      label={`${spec.label}${spec.required ? '' : ' (optional)'}`}
      hint={hint || undefined}
    >
      {spec.type === 'choice' ? (
        <SimpleSelect
          value={value}
          onChange={onChange}
          ariaLabel={spec.label}
          className='h-8 text-[13px] sm:max-w-md'
          triggerProps={{ id }}
          options={(spec.options ?? []).map((o) => ({ value: o, label: o }))}
        />
      ) : (
        <Input
          id={id}
          value={value}
          inputMode={spec.type === 'int' ? 'numeric' : undefined}
          maxLength={spec.max_length ?? 280}
          onChange={(e) => onChange(e.target.value)}
          placeholder={spec.default != null ? String(spec.default) : undefined}
          className={cn('h-8 text-[13px] sm:max-w-md', spec.type === 'version' && 'font-mono')}
        />
      )}
    </Field>
  )
}

function stepIcon(state: StepResult['state'] | 'planned', allowed = true, skip = false) {
  if (skip && !allowed)
    return <CircleSlash className='h-4 w-4 text-slate-400 dark:text-slate-500' aria-hidden />
  if (!allowed) return <Lock className='h-4 w-4 text-amber-600 dark:text-amber-300' aria-hidden />
  if (state === 'done')
    return <CheckCircle2 className='h-4 w-4 text-emerald-600 dark:text-emerald-400' aria-hidden />
  if (state === 'failed')
    return <XCircle className='h-4 w-4 text-red-600 dark:text-red-400' aria-hidden />
  if (state === 'running')
    return <Loader2 className='h-4 w-4 animate-spin text-sky-600 dark:text-sky-300' aria-hidden />
  if (state === 'skipped')
    return <CircleSlash className='h-4 w-4 text-slate-400 dark:text-slate-500' aria-hidden />
  return <Circle className='h-4 w-4 text-slate-300 dark:text-slate-600' aria-hidden />
}

const STEP_STATE_WORDS: Record<StepResult['state'], string> = {
  pending: 'Not started',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped'
}

/** A run's or a plan's steps, in order, each with what happened. */
export function StepList({
  steps,
  results
}: {
  steps: Array<{
    index: number
    text: string
    allowed?: boolean
    why?: string | null
    skip?: boolean
    on_fail: string
  }>
  results?: StepResult[]
}) {
  return (
    <ol className='m-0 max-w-3xl list-none space-y-px overflow-hidden rounded-md border border-slate-200 bg-slate-200 p-0 dark:border-border dark:bg-border'>
      {steps.map((s) => {
        const r = results?.[s.index]
        const allowed = s.allowed !== false
        return (
          <li
            key={s.index}
            className='grid grid-cols-[20px_minmax(0,1fr)] gap-2.5 bg-white px-3 py-2 dark:bg-card'
          >
            <span className='pt-px' title={r ? STEP_STATE_WORDS[r.state] : undefined}>
              {stepIcon(r?.state ?? 'planned', allowed, s.skip)}
              <span className='sr-only'>
                {r
                  ? STEP_STATE_WORDS[r.state]
                  : s.skip && !allowed
                    ? 'Skipped for you'
                    : !allowed
                      ? 'You may not run this step'
                      : 'Planned'}
              </span>
            </span>
            <div className='min-w-0'>
              <p className='m-0 text-[12.5px] text-slate-800 dark:text-foreground'>
                <span className='mr-1.5 tabular-nums text-slate-400 dark:text-slate-500'>
                  {s.index + 1}.
                </span>
                {s.text}
                {s.on_fail === 'continue' && (
                  <span className='ml-1.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
                    (goes on if it fails)
                  </span>
                )}
              </p>
              {!allowed && s.why && !r && (
                <p
                  className={cn(
                    'm-0 mt-0.5 text-[11.5px]',
                    s.skip
                      ? 'text-slate-600 dark:text-slate-300'
                      : 'text-amber-800 dark:text-amber-200'
                  )}
                >
                  {s.why}
                </p>
              )}
              {r?.message && (
                <p
                  className={cn(
                    'm-0 mt-0.5 text-[11.5px]',
                    r.state === 'failed'
                      ? 'text-red-700 dark:text-red-300'
                      : 'text-slate-600 dark:text-slate-300'
                  )}
                >
                  {r.message}
                  {r.code && r.state === 'failed' && (
                    <span className='ml-1 font-mono text-[10.5px] opacity-80'>{r.code}</span>
                  )}
                  {r.link && (
                    <Link
                      to={r.link}
                      className='ml-1.5 text-nvr-cyan underline-offset-2 hover:underline'
                    >
                      Open
                    </Link>
                  )}
                </p>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

/**
 * Pick a runbook for one environment, fill its parameters, see the plan and start it. `prefill`
 * (a copilot suggestion) picks the runbook and its values; nothing starts until the person
 * types the environment key and presses Start.
 */
export function RunbookLauncher({
  envId,
  incidentId = null,
  prefill,
  onStarted
}: {
  envId: number
  incidentId?: number | null
  prefill?: Prefill | null
  onStarted?: (run: RunRow) => void
}) {
  const qc = useQueryClient()
  const list = useQuery({
    queryKey: runbookKeys.env(envId),
    queryFn: () => fetchEnvRunbooks(envId)
  })
  const [key, setKey] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [plan, setPlan] = useState<RunbookPlan | null>(null)
  const [typed, setTyped] = useState('')
  const [run, setRun] = useState<RunRow | null>(null)

  useEffect(() => {
    if (!prefill) return
    setKey(prefill.key)
    setValues(
      Object.fromEntries(Object.entries(prefill.params ?? {}).map(([k, v]) => [k, String(v)]))
    )
    setPlan(null)
    setRun(null)
    setTyped('')
  }, [prefill])

  const runbooks = list.data ?? []
  const picked = runbooks.find((r) => r.key === key) ?? null
  const params = useMemo(() => {
    const out: Record<string, string | number> = {}
    for (const p of picked?.params ?? []) {
      const v = values[p.name]
      if (v == null || v === '') continue
      out[p.name] = p.type === 'int' ? Number(v) : v
    }
    return out
  }, [picked, values])

  const planIt = useMutation({
    mutationFn: () => planRunbook(envId, key, { params, incident_id: incidentId }),
    onSuccess: (p) => {
      setPlan(p)
      setTyped('')
    },
    onError: (err) => hubToast(err, 'Could not plan the runbook')
  })
  const startIt = useMutation({
    mutationFn: () =>
      startRunbook(envId, key, {
        params,
        incident_id: incidentId,
        plan_hash: plan?.plan_hash ?? '',
        confirm: typed.trim()
      }),
    onSuccess: (r) => {
      toast.success(r.status === 'awaiting_approval' ? 'Sent for approval' : 'Runbook started')
      setRun(r)
      setPlan(null)
      void qc.invalidateQueries({ queryKey: runbookKeys.all() })
      onStarted?.(r)
    },
    onError: (err) => {
      hubToast(err, 'The runbook did not start')
      planIt.mutate()
    }
  })

  if (list.isPending) return <Skeleton className='h-24' />
  if (list.isError)
    return (
      <QueryErrorState error={list.error} what='the runbooks' onRetry={() => void list.refetch()} />
    )
  if (run)
    return (
      <div className='space-y-3'>
        <RunView id={run.id} />
        <button type='button' className={ghostButton} onClick={() => setRun(null)}>
          <RotateCcw className='h-3.5 w-3.5' aria-hidden /> Pick another runbook
        </button>
      </div>
    )
  const runnable = runbooks.filter((r) => r.can_run && r.enabled)
  if (!runnable.length)
    return (
      <p className='m-0 text-[12.5px] text-slate-600 dark:text-slate-300'>
        No runbook here is yours to run. Runbooks are for administrators, the app’s owners or the
        person on call, as each one says.
      </p>
    )
  const blocked = !!plan?.blockers.length
  return (
    <div className='space-y-3'>
      <Field id={`rb-pick-${envId}`} label='Runbook' hint={picked?.description ?? undefined}>
        <SimpleSelect
          value={key}
          onChange={(v) => {
            setKey(v)
            setValues({})
            setPlan(null)
          }}
          ariaLabel='Runbook'
          className='h-8 text-[13px] sm:max-w-md'
          triggerProps={{ id: `rb-pick-${envId}` }}
          options={[
            { value: '', label: 'Pick a runbook' },
            ...runnable.map((r) => ({
              value: r.key,
              label: r.name,
              group: r.builtin ? 'Built in' : 'Defined here'
            }))
          ]}
        />
      </Field>
      {picked && <RunbookSummary rb={picked} />}
      {picked && picked.params.length > 0 && (
        <div className='grid gap-3 sm:grid-cols-2'>
          {picked.params.map((p) => (
            <ParamInput
              key={p.name}
              spec={p}
              idPrefix={`rb-${envId}`}
              value={values[p.name] ?? ''}
              onChange={(v) => {
                setValues((x) => ({ ...x, [p.name]: v }))
                setPlan(null)
              }}
            />
          ))}
        </div>
      )}
      {picked && !plan && (
        <Button
          size='sm'
          variant='outline'
          className='h-8'
          disabled={planIt.isPending}
          onClick={() => planIt.mutate()}
        >
          {planIt.isPending ? 'Planning…' : 'Plan'}
        </Button>
      )}
      {plan && (
        <div className='space-y-3'>
          <StepList steps={plan.steps} />
          {plan.blockers.length > 0 && (
            <ul className='m-0 list-none space-y-1 rounded-md bg-amber-50 px-3 py-2 text-[12px] text-amber-900 ring-1 ring-inset ring-amber-200 dark:bg-amber-400/10 dark:text-amber-100 dark:ring-amber-400/30'>
              {plan.blockers.map((b) => (
                <li key={`${b.code}-${b.text}`}>{b.text}</li>
              ))}
            </ul>
          )}
          {!blocked && (
            <ConfirmRow
              id={`rb-confirm-${envId}`}
              word={plan.confirm}
              label={`Type ${plan.confirm} to ${plan.approval ? 'ask for approval' : 'start'}`}
              hint={
                plan.approval
                  ? 'A second person approves this exact plan; then you start it within an hour.'
                  : 'Each step runs as you, through the same checks as its own button.'
              }
              busy={startIt.isPending}
              onConfirm={(t) => {
                setTyped(t)
                startIt.mutate()
              }}
              value={typed}
              onChange={setTyped}
              action={plan.approval ? 'Ask for approval' : 'Start'}
              icon={plan.approval ? ShieldCheck : Play}
              extra={
                <button type='button' className={ghostButton} onClick={() => setPlan(null)}>
                  Change
                </button>
              }
            />
          )}
          {blocked && (
            <button type='button' className={ghostButton} onClick={() => planIt.mutate()}>
              <RotateCcw className='h-3.5 w-3.5' aria-hidden /> Plan again
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/** "Type <key> to …" with its button on the same line and the hint under both. */
function ConfirmRow({
  id,
  word,
  label,
  hint,
  value,
  onChange,
  onConfirm,
  busy,
  action,
  icon: Icon,
  extra
}: {
  id: string
  word: string
  label: string
  hint?: string
  value: string
  onChange: (v: string) => void
  onConfirm: (typed: string) => void
  busy: boolean
  action: string
  icon: typeof Play
  extra?: React.ReactNode
}) {
  const ok = value.trim() === word
  return (
    <form
      className='space-y-1.5'
      onSubmit={(e) => {
        e.preventDefault()
        if (ok && !busy) onConfirm(value.trim())
      }}
    >
      <Label htmlFor={id} className='text-[12px] font-medium text-slate-700 dark:text-foreground'>
        {label}
      </Label>
      <div className='flex flex-wrap items-center gap-2'>
        <Input
          id={id}
          value={value}
          autoComplete='off'
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
          className='h-8 w-56 max-w-full font-mono text-[13px]'
        />
        <Button type='submit' size='sm' className='h-8 gap-1.5' disabled={!ok || busy}>
          <Icon className='h-3.5 w-3.5' aria-hidden />
          {action}
        </Button>
        {extra}
      </div>
      {hint && <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>{hint}</p>}
    </form>
  )
}

function RunbookSummary({ rb }: { rb: EnvRunbook }) {
  return (
    <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
      {rb.steps.map((s) => s.label).join(' → ')}
      {rb.approval && (
        <span className='ml-1.5 text-slate-500 dark:text-muted-foreground'>
          · needs a second person’s approval
        </span>
      )}
    </p>
  )
}

/** One run as it happens: its steps, who asked / approved / started, and what can be done now. */
export function RunView({ id }: { id: number }) {
  const { user } = useAuth()
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: runbookKeys.run(id),
    queryFn: () => fetchRun(id),
    refetchInterval: (x) => (x.state.data && isLive(x.state.data.status) ? 3_000 : false)
  })
  const [typed, setTyped] = useState('')
  // A run whose state changed to an end state: run lists elsewhere on the page and the
  // incident timeline catch up (its own query is not touched, so this never loops).
  const status = q.data?.status
  const seen = useRef<RunStatus | undefined>(undefined)
  useEffect(() => {
    if (!status || seen.current === status) return
    seen.current = status
    if (isLive(status)) return
    void qc.invalidateQueries({ queryKey: runbookKeys.runs() })
    void qc.invalidateQueries({ queryKey: ['hub-incidents'] })
  }, [status, qc])
  const act = useMutation({
    mutationFn: (a: {
      kind: 'approve' | 'decline' | 'start' | 'resume' | 'cancel'
      body?: Record<string, unknown>
    }) => runAction(id, a.kind, a.body),
    onSuccess: (_r, a) => {
      toast.success(
        {
          approve: 'Approved',
          decline: 'Declined',
          start: 'Runbook started',
          resume: 'Runbook resumed',
          cancel: 'Cancelled'
        }[a.kind]
      )
      setTyped('')
      void qc.invalidateQueries({ queryKey: runbookKeys.all() })
      void qc.invalidateQueries({ queryKey: ['hub-incidents'] })
    },
    onError: (err) => hubToast(err, 'That did not go through')
  })
  if (q.isPending) return <Skeleton className='h-32' />
  if (q.isError)
    return <QueryErrorState error={q.error} what='the run' onRetry={() => void q.refetch()} />
  const r = q.data
  const me = String(user?.id ?? '').toLowerCase()
  const mine = !!r.requested_by && r.requested_by.toLowerCase() === me
  const envKey = r.environment_key ?? `environment ${r.environment_id}`
  const needsKey = r.status === 'approved' && mine
  const until = r.resumable_until ? Date.parse(r.resumable_until) : null
  const resumable = until != null && until > Date.now()
  return (
    <div className='space-y-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <p className='m-0 min-w-0 flex-1 text-[13px] font-semibold text-slate-900 dark:text-foreground'>
          {r.runbook_name}
          <span className='ml-1.5 font-normal text-slate-500 dark:text-muted-foreground'>
            on {envKey}
          </span>
        </p>
        <RunStatusChip status={r.status} />
      </div>
      <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
        {r.requested_by_name ? `Asked by ${r.requested_by_name}` : 'Asked'}
        {r.requested_at ? ` ${formatRelative(r.requested_at)}` : ''}
        {r.approved_by_name ? ` · approved by ${r.approved_by_name}` : ''}
        {r.declined_by_name ? ` · declined by ${r.declined_by_name}` : ''}
        {r.started_by_name ? ` · run as ${r.started_by_name}` : ''}
        {r.finished_at ? ` · ended ${formatRelative(r.finished_at)}` : ''}
        {r.incident_id != null && (
          <>
            {' · '}
            <Link
              to={`/hub/incidents?incident=${r.incident_id}`}
              className='text-nvr-cyan underline-offset-2 hover:underline'
            >
              incident #{r.incident_id}
            </Link>
          </>
        )}
      </p>
      {r.decision_note && (
        <p className='m-0 text-[12px] text-slate-700 dark:text-slate-200'>“{r.decision_note}”</p>
      )}
      <StepList steps={r.plan} results={r.steps} />
      {r.error && r.status !== 'failed' && (
        <p className='m-0 text-[12px] text-amber-800 dark:text-amber-200'>{r.error}</p>
      )}
      <div className='flex flex-wrap items-end gap-2'>
        {r.status === 'awaiting_approval' && !mine && (
          <>
            <Button
              size='sm'
              className='h-8 gap-1.5'
              disabled={act.isPending}
              onClick={() => act.mutate({ kind: 'approve' })}
            >
              <ShieldCheck className='h-3.5 w-3.5' aria-hidden /> Approve
            </Button>
            <button
              type='button'
              className={dangerGhost}
              disabled={act.isPending}
              onClick={() => act.mutate({ kind: 'decline' })}
            >
              Decline
            </button>
          </>
        )}
        {r.status === 'awaiting_approval' && mine && (
          <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
            Waiting for someone else to approve it.
          </p>
        )}
        {r.status === 'approved' && !mine && (
          <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
            {r.requested_by_name ?? 'The person who asked'} starts it
            {r.approval_expires_at ? ` before ${formatDateTime(r.approval_expires_at)}` : ''}.
          </p>
        )}
        {needsKey && (
          <ConfirmRow
            id={`run-${id}-confirm`}
            word={envKey}
            label={`Type ${envKey} to start`}
            busy={act.isPending}
            value={typed}
            onChange={setTyped}
            onConfirm={(t) => act.mutate({ kind: 'start', body: { confirm: t } })}
            action='Start'
            icon={Play}
          />
        )}
        {(isLive(r.status) ||
          r.status === 'awaiting_approval' ||
          r.status === 'approved' ||
          r.status === 'interrupted' ||
          r.status === 'failed') &&
          r.status !== 'cancelling' && (
            <ConfirmButton
              className={ghostButton}
              armedClassName={dangerArmed}
              confirmLabel={
                r.status === 'running'
                  ? 'Stop after this step?'
                  : r.status === 'failed' || r.status === 'interrupted'
                    ? 'Close it for good?'
                    : 'Cancel it?'
              }
              onConfirm={() => act.mutate({ kind: 'cancel' })}
            >
              {r.status === 'awaiting_approval' && mine
                ? 'Withdraw'
                : r.status === 'failed' || r.status === 'interrupted'
                  ? 'Close'
                  : 'Cancel'}
            </ConfirmButton>
          )}
      </div>
      {(r.status === 'failed' || r.status === 'interrupted') &&
        (resumable ? (
          <ResumePanel run={r} envKey={envKey} />
        ) : (
          <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            It stopped too long ago to resume; close it and start the runbook again.
          </p>
        ))}
      {r.status === 'running' && (
        <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
          Cancel stops before the next step; a deploy or scale a step already started goes on by
          itself.
        </p>
      )}
    </div>
  )
}

/**
 * Resume a failed or interrupted run: the steps left planned again as you (with every check a
 * start has), then your typed key bound to exactly that plan. A runbook with approval asks for a
 * fresh approval instead of running.
 */
function ResumePanel({ run, envKey }: { run: RunRow; envKey: string }) {
  const qc = useQueryClient()
  const [plan, setPlan] = useState<RunbookPlan | null>(null)
  const [typed, setTyped] = useState('')
  const look = useMutation({
    mutationFn: () => planResume(run.id),
    onSuccess: (p) => {
      setPlan(p.plan)
      setTyped('')
    },
    onError: (err) => hubToast(err, 'Could not plan the resume')
  })
  const go = useMutation({
    mutationFn: () =>
      runAction(run.id, 'resume', { confirm: typed.trim(), plan_hash: plan?.plan_hash ?? '' }),
    onSuccess: (r) => {
      toast.success(
        r.status === 'awaiting_approval' ? 'Sent for approval again' : 'Runbook resumed'
      )
      setPlan(null)
      void qc.invalidateQueries({ queryKey: runbookKeys.all() })
      void qc.invalidateQueries({ queryKey: ['hub-incidents'] })
    },
    onError: (err) => {
      hubToast(err, 'The runbook did not resume')
      look.mutate()
    }
  })
  if (!plan)
    return (
      <div className='flex flex-wrap items-center gap-2'>
        <Button
          size='sm'
          variant='outline'
          className='h-8 gap-1.5'
          disabled={look.isPending}
          onClick={() => look.mutate()}
        >
          <RotateCcw className='h-3.5 w-3.5' aria-hidden />
          {look.isPending ? 'Planning…' : `Plan the resume from step ${run.step_index + 1}`}
        </Button>
        {run.resumable_until && (
          <span className='text-[11px] text-slate-500 dark:text-muted-foreground'>
            Resumable until {formatDateTime(run.resumable_until)}
          </span>
        )}
      </div>
    )
  return (
    <div className='space-y-3 rounded-md border border-slate-200 p-3 dark:border-border'>
      <p className='m-0 text-[12px] font-medium text-slate-700 dark:text-foreground'>
        Steps left, as you would run them now
      </p>
      <StepList steps={plan.steps} />
      {plan.blockers.length > 0 ? (
        <>
          <ul className='m-0 list-none space-y-1 rounded-md bg-amber-50 px-3 py-2 text-[12px] text-amber-900 ring-1 ring-inset ring-amber-200 dark:bg-amber-400/10 dark:text-amber-100 dark:ring-amber-400/30'>
            {plan.blockers.map((b) => (
              <li key={`${b.code}-${b.text}`}>{b.text}</li>
            ))}
          </ul>
          <button type='button' className={ghostButton} onClick={() => look.mutate()}>
            <RotateCcw className='h-3.5 w-3.5' aria-hidden /> Plan again
          </button>
        </>
      ) : (
        <ConfirmRow
          id={`run-${run.id}-resume`}
          word={plan.confirm}
          label={`Type ${envKey} to ${plan.approval ? 'ask for approval again' : 'resume'}`}
          hint={
            plan.approval
              ? 'This runbook needs a second person’s approval for every run, a resume too.'
              : 'Each step left runs as you, through the same checks as its own button.'
          }
          busy={go.isPending}
          value={typed}
          onChange={setTyped}
          onConfirm={() => go.mutate()}
          action={plan.approval ? 'Ask for approval' : 'Resume'}
          icon={plan.approval ? ShieldCheck : Play}
          extra={
            <button type='button' className={ghostButton} onClick={() => setPlan(null)}>
              Not now
            </button>
          }
        />
      )}
    </div>
  )
}

/** A compact list of runs; a click opens one. */
export function RunList({
  runs,
  selected,
  onPick,
  empty
}: {
  runs: RunRow[]
  selected?: number | null
  onPick: (id: number) => void
  empty: string
}) {
  if (!runs.length)
    return (
      <p className='m-0 px-4 py-3 text-[12.5px] text-slate-500 dark:text-muted-foreground'>
        {empty}
      </p>
    )
  return (
    <ul className='m-0 list-none p-0'>
      {runs.map((r) => (
        <li key={r.id} className='border-b border-slate-100 last:border-0 dark:border-border'>
          <button
            type='button'
            onClick={() => onPick(r.id)}
            aria-current={selected === r.id ? 'true' : undefined}
            className={cn(
              'flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/50 dark:hover:bg-muted',
              selected === r.id && 'bg-accent'
            )}
          >
            <span className='min-w-0 flex-1 truncate text-[12.5px] font-medium text-slate-800 dark:text-foreground'>
              {r.runbook_name}
              <span className='ml-1.5 font-normal text-slate-500 dark:text-muted-foreground'>
                {r.environment_key ?? ''}
              </span>
            </span>
            <RunStatusChip status={r.status} />
            <span className='w-full text-[11px] text-slate-500 dark:text-muted-foreground'>
              {r.requested_by_name ?? 'Someone'}
              {r.requested_at ? `, ${formatRelative(r.requested_at)}` : ''}
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}
