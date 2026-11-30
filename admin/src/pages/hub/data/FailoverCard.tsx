import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Check, Loader2, X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { hubError } from '../hub-api'
import { dangerArmed, dangerGhost, Field, ghostButton, SectionCard } from '../hub-parts'
import {
  ago,
  type DataRun,
  dataKeys,
  fromLocalInput,
  KIND_LABEL,
  momentWords,
  STATUS_LABEL
} from './data-api'

/**
 * hubx failover: the environment's standby in a second deploy location — set it up, watch its
 * lag, fail over (or drill), re-seed the old side, schedule a switch back, remove it. Every
 * action is plan → checks → typed environment key → start, like the restore card.
 */

type Check3 = { id: string; state: 'ok' | 'warn' | 'fail'; text: string }

interface StandbyRow {
  status:
    | 'planned'
    | 'setting_up'
    | 'ready'
    | 'degraded'
    | 'failing_over'
    | 'failed_over'
    | 'removing'
    | 'removed'
  db_kind: 'rds_replica' | 'neon_replica'
  lag_seconds: number | null
  lag_at: string | null
  lag_note: string | null
  cost_monthly_cents: number | null
  cost_currency: string | null
  dns_ttl: number | null
  drill_every_days: number | null
  last_drill_at: string | null
  last_rto_seconds: number | null
  last_rpo_seconds: number | null
  failed_over_at: string | null
  switch_back_at: string | null
  old_db_resource_id?: number | null
}

interface FailoverView {
  enabled: boolean
  env_key: string
  standby: StandbyRow | null
  primary: { driver_name: string | null; stack: string | null; region: string | null }
  standby_side: {
    driver_name: string | null
    stack: string | null
    region: string | null
    edge: string | null
  } | null
  names: { managed: Array<{ name: string; ttl: number | null }>; unmanaged: string[] }
  candidates: Array<{
    id: number
    name: string
    region: string | null
    location: string | null
    database_network: boolean
  }>
  runs: DataRun[]
}

interface AnyPlan {
  kind: string
  plan_hash: string
  blocked: boolean
  confirm: string
  checks: Check3[]
  changes: string[]
  environment: { key: string }
  cost?: { monthly_cents: number | null; currency: string | null; text?: string } | null
  data_loss?: string
  downtime?: string
  risks?: string[]
  primary_gone?: boolean
  gone_phrase?: string
  kept?: string[]
}

const GONE_PHRASE = 'the primary is gone'
const LOSS_PHRASE = 'promote anyway'
const REASON_MIN = 8

const TONE = {
  ok: 'text-emerald-700 dark:text-emerald-400',
  warn: 'text-amber-700 dark:text-amber-400',
  fail: 'text-red-700 dark:text-red-400'
} as const

function Line({ state, text }: { state: 'ok' | 'warn' | 'fail'; text: string }) {
  const Icon = state === 'ok' ? Check : state === 'warn' ? AlertTriangle : X
  return (
    <li className={cn('flex gap-2 text-[12px]', TONE[state])}>
      <Icon className='mt-0.5 h-3.5 w-3.5 shrink-0' aria-hidden />
      <span className='text-slate-800 dark:text-foreground'>{text}</span>
    </li>
  )
}

const STATUS_WORDS: Record<StandbyRow['status'], { label: string; tone: string }> = {
  planned: { label: 'Planned', tone: 'text-slate-600 dark:text-muted-foreground' },
  setting_up: { label: 'Setting up', tone: 'text-slate-600 dark:text-muted-foreground' },
  ready: { label: 'Ready', tone: TONE.ok },
  degraded: { label: 'Behind', tone: TONE.warn },
  failing_over: { label: 'Failing over', tone: TONE.warn },
  failed_over: { label: 'Failed over: re-seed the old side', tone: TONE.warn },
  removing: { label: 'Removing', tone: 'text-slate-600 dark:text-muted-foreground' },
  removed: { label: 'Removed', tone: 'text-slate-600 dark:text-muted-foreground' }
}

const money = (cents: number, currency: string | null) =>
  (cents / 100).toLocaleString([], { style: 'currency', currency: currency ?? 'USD' })

const secs = (n: number | null) =>
  n == null ? '—' : n < 120 ? `${n} s` : `${Math.round(n / 60)} min`

const failoverKey = (envId: number) => ['hub', 'data', 'failover', envId] as const

function Meta({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className='bg-white px-3 py-2 dark:bg-card'>
      <dt className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>{label}</dt>
      <dd className={cn('m-0 mt-0.5 text-[13px] text-slate-900 dark:text-foreground', tone)}>
        {value}
      </dd>
    </div>
  )
}

/** One plan, shown the same way for a set up, a failover, a drill, a re-seed or a removal. */
function PlanView({
  plan,
  envId,
  verb,
  busy,
  onStart,
  extra
}: {
  plan: AnyPlan
  envId: number
  verb: string
  busy: boolean
  onStart: (b: { confirm: string; gone_confirm?: string; reason?: string }) => void
  extra?: React.ReactNode
}) {
  const [confirm, setConfirm] = useState('')
  const [gone, setGone] = useState('')
  const [reason, setReason] = useState('')
  const goneOk =
    !plan.primary_gone ||
    (gone.trim().toLowerCase() === GONE_PHRASE && reason.trim().length >= REASON_MIN)
  return (
    <div className='space-y-3 rounded-md border border-slate-200 p-3 dark:border-border'>
      <ul className='m-0 list-disc space-y-1 pl-5 text-[12px] text-slate-800 dark:text-foreground'>
        {plan.changes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <ul className='m-0 list-none space-y-1 p-0'>
        {plan.data_loss && <Line state='warn' text={`Data loss: ${plan.data_loss}`} />}
        {plan.downtime && <Line state='warn' text={`Downtime: ${plan.downtime}`} />}
        {plan.risks?.map((r) => (
          <Line key={r} state='fail' text={r} />
        ))}
        {plan.cost && (
          <Line
            state='ok'
            text={
              plan.cost.monthly_cents != null
                ? `Cost: about ${money(plan.cost.monthly_cents, plan.cost.currency)} a month. ${plan.cost.text ?? ''}`
                : `Cost: ${plan.cost.text ?? 'not known'}`
            }
          />
        )}
        {plan.kept?.map((k) => (
          <Line key={k} state='warn' text={k} />
        ))}
        {plan.checks.map((c) => (
          <Line key={c.id} state={c.state} text={c.text} />
        ))}
      </ul>
      {extra}
      {plan.blocked ? (
        <p className='m-0 text-[12px] font-medium text-red-700 dark:text-red-400'>
          This cannot start yet: fix the refused checks above, then plan again.
        </p>
      ) : (
        <div className='flex flex-wrap items-end gap-2'>
          {plan.primary_gone && (
            <div className='w-full max-w-[480px]'>
              <Field id={`fo-reason-${envId}`} label='Why is the primary gone? (kept with the run)'>
                <Input
                  id={`fo-reason-${envId}`}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder='us-east-1 is down; the location agent has not answered for 20 minutes'
                  className='h-8 text-[13px]'
                />
              </Field>
            </div>
          )}
          {plan.primary_gone && (
            <div className='w-full max-w-[320px]'>
              <Field id={`fo-gone-${envId}`} label={`Type “${GONE_PHRASE}”`}>
                <Input
                  id={`fo-gone-${envId}`}
                  value={gone}
                  onChange={(e) => setGone(e.target.value)}
                  autoComplete='off'
                  className='h-8 text-[13px]'
                />
              </Field>
            </div>
          )}
          <div className='w-full max-w-[320px]'>
            <Field id={`fo-confirm-${envId}`} label={`Type ${plan.confirm} to confirm`}>
              <Input
                id={`fo-confirm-${envId}`}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete='off'
                className='h-8 font-mono text-[13px]'
              />
            </Field>
          </div>
          <ConfirmButton
            title={verb}
            confirmLabel={`${verb}?`}
            className={dangerGhost}
            armedClassName={dangerArmed}
            disabled={confirm.trim() !== plan.confirm || !goneOk || busy}
            onConfirm={() =>
              onStart({
                confirm,
                ...(plan.primary_gone ? { gone_confirm: gone, reason: reason.trim() } : {})
              })
            }
          >
            {verb}
          </ConfirmButton>
        </div>
      )}
    </div>
  )
}

type Action = 'setup' | 'failover' | 'drill' | 'reseed' | 'remove' | 'old_db'

const PLAN_PATH: Record<Action, string> = {
  setup: 'failover/standby/plan',
  reseed: 'failover/standby/plan',
  failover: 'failover/plan',
  drill: 'failover/plan',
  remove: 'failover/standby/remove/plan',
  old_db: 'failover/old-database/remove/plan'
}
const START_PATH: Record<Action, string> = {
  setup: 'failover/standby',
  reseed: 'failover/standby',
  failover: 'failover',
  drill: 'failover',
  remove: 'failover/standby/remove',
  old_db: 'failover/old-database/remove'
}
const VERB: Record<Action, string> = {
  setup: 'Set up the standby',
  reseed: 'Re-seed the old side',
  failover: 'Fail over',
  drill: 'Run the drill',
  remove: 'Remove the standby',
  old_db: 'Delete the old database'
}

export function FailoverCard({ envId, production }: { envId: number; production: boolean }) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: failoverKey(envId),
    queryFn: () =>
      api
        .get<{ data: FailoverView }>(`/hub/environments/${envId}/failover`)
        .then((r) => r.data.data),
    refetchInterval: (query) =>
      query.state.data?.runs.some((r) => r.status === 'running') ? 5_000 : false
  })
  const [action, setAction] = useState<Action | null>(null)
  const [driver, setDriver] = useState('')
  const [gone, setGone] = useState(false)
  const [plan, setPlan] = useState<AnyPlan | null>(null)
  const [at, setAt] = useState('')
  const [scheduleKey, setScheduleKey] = useState('')
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: failoverKey(envId) })
    void qc.invalidateQueries({ queryKey: dataKeys.env(envId) })
    void qc.invalidateQueries({ queryKey: dataKeys.runs(envId) })
  }
  const body = (a: Action): Record<string, unknown> =>
    a === 'setup'
      ? { driver_id: Number(driver) }
      : a === 'reseed'
        ? { reseed: true }
        : a === 'drill'
          ? { drill: true }
          : a === 'failover'
            ? { primary_gone: gone }
            : {}
  const doPlan = useMutation({
    mutationFn: (a: Action) =>
      api
        .post<{ data: AnyPlan }>(`/hub/environments/${envId}/${PLAN_PATH[a]}`, body(a))
        .then((x) => x.data.data),
    onSuccess: (p, a) => {
      setAction(a)
      setPlan(p)
    }
  })
  const start = useMutation({
    mutationFn: (b: { confirm: string; gone_confirm?: string; reason?: string }) =>
      api.post(`/hub/environments/${envId}/${START_PATH[action as Action]}`, {
        ...body(action as Action),
        ...b,
        plan_hash: plan?.plan_hash
      }),
    onSuccess: () => {
      toast.success(`${VERB[action as Action]}: started`)
      setPlan(null)
      setAction(null)
      invalidate()
    },
    onError: (err) => {
      const p = (err as { response?: { data?: { plan?: AnyPlan } } }).response?.data?.plan
      if (p) setPlan(p)
    }
  })
  const schedule = useMutation({
    mutationFn: (on: boolean) =>
      on
        ? api.put(`/hub/environments/${envId}/failover/schedule`, {
            at: fromLocalInput(at),
            confirm: scheduleKey
          })
        : api.delete(`/hub/environments/${envId}/failover/schedule`),
    onSuccess: () => {
      setAt('')
      setScheduleKey('')
      invalidate()
    }
  })
  const resume = useMutation({
    mutationFn: async (o: ResumeAsk) => {
      if (o.abandon) await api.post(`/hub/failover/runs/${o.id}/abandon`, { confirm: o.abandon })
      else await api.post(`/hub/failover/runs/${o.id}/resume`, o.body ?? {})
    },
    onSuccess: () => {
      toast.success('Done: the run continues in the background')
      invalidate()
    }
  })
  const description =
    'Keeps this environment ready in a second deploy location: its stack deployed but not serving, and a copy of its database following the live one. If the primary location is lost, fail over to it.'
  if (q.isPending)
    return (
      <SectionCard title='Standby and failover' description={description}>
        <div className='p-4'>
          <Skeleton className='h-16 w-full' />
        </div>
      </SectionCard>
    )
  if (q.isError)
    return (
      <SectionCard title='Standby and failover' description={description}>
        <div className='p-4'>
          <ErrorNotice description={hubError(q.error, 'Could not read the standby')} />
        </div>
      </SectionCard>
    )
  const v = q.data
  const sb = v.standby && v.standby.status !== 'removed' ? v.standby : null
  const live = v.runs.find((r) => r.status === 'running')
  const stopped = v.runs.find(
    (r) =>
      (r.status === 'failed' || r.status === 'interrupted') &&
      ['standby', 'standby_remove', 'failover', 'failover_drill'].includes(r.kind)
  )
  const planButton = (a: Action, label: string, disabled = false) => (
    <Button
      size='sm'
      variant='outline'
      disabled={disabled || doPlan.isPending || !!live}
      onClick={() => doPlan.mutate(a)}
    >
      {doPlan.isPending && doPlan.variables === a && (
        <Loader2 className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none' aria-hidden />
      )}
      {label}
    </Button>
  )
  return (
    <SectionCard title='Standby and failover' description={description}>
      <div className='space-y-3 p-4'>
        {!v.enabled && (
          <p className='m-0 text-[12px] text-slate-600 dark:text-muted-foreground'>
            Standbys and failovers are switched off on this Hub. An administrator turns them on
            under Switches.
          </p>
        )}
        {sb && (
          <dl className='m-0 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 sm:grid-cols-4 dark:border-border dark:bg-border'>
            <Meta
              label='Standby'
              value={STATUS_WORDS[sb.status].label}
              tone={STATUS_WORDS[sb.status].tone}
            />
            <Meta
              label='Where'
              value={
                v.standby_side?.driver_name
                  ? `${v.standby_side.driver_name}${v.standby_side.region ? ` (${v.standby_side.region})` : ''}`
                  : '—'
              }
            />
            <Meta
              label={sb.db_kind === 'rds_replica' ? 'Replica behind by' : 'Database'}
              value={
                sb.db_kind === 'neon_replica'
                  ? 'Same Neon storage'
                  : sb.lag_seconds == null
                    ? (sb.lag_note ?? 'Not read yet')
                    : `${secs(sb.lag_seconds)}${sb.lag_at ? ` · ${ago(sb.lag_at)}` : ''}`
              }
              tone={sb.status === 'degraded' ? TONE.warn : undefined}
            />
            <Meta
              label='Last drill'
              value={
                sb.last_drill_at
                  ? `${ago(sb.last_drill_at)} · back in ${secs(sb.last_rto_seconds)}, loss window ${secs(sb.last_rpo_seconds)}`
                  : 'Never'
              }
            />
          </dl>
        )}
        {sb?.cost_monthly_cents != null && (
          <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
            The standby database costs about {money(sb.cost_monthly_cents, sb.cost_currency)} a
            month.{sb.dns_ttl ? ` The names answer with a ${sb.dns_ttl} s TTL.` : ''}
          </p>
        )}
        {live && (
          <p className='m-0 flex items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'>
            <Loader2 className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none' aria-hidden />
            {KIND_LABEL[live.kind]} running
            {live.step
              ? `: ${live.steps.find((s) => s.key === live.step)?.label ?? live.step}`
              : ''}
          </p>
        )}
        {stopped && !live && (
          <StoppedRun
            run={stopped}
            envKey={v.env_key}
            busy={resume.isPending}
            onResume={resume.mutate}
          />
        )}
        {resume.isError && <ErrorNotice description={hubError(resume.error, 'Could not resume')} />}

        {v.enabled && !live && !plan && (
          <>
            {!sb && (
              <div className='flex flex-wrap items-end gap-2'>
                <div className='w-full max-w-[320px]'>
                  <Field id={`fo-driver-${envId}`} label='Standby location'>
                    <SimpleSelect
                      value={driver}
                      onChange={setDriver}
                      ariaLabel='Standby location'
                      options={[
                        { value: '', label: 'Pick a deploy location' },
                        ...v.candidates.map((c) => ({
                          value: String(c.id),
                          label: `${c.name}${c.region ? ` (${c.region})` : ''}`
                        }))
                      ]}
                    />
                  </Field>
                </div>
                {planButton('setup', 'Plan the standby', !driver)}
              </div>
            )}
            {sb && (sb.status === 'ready' || sb.status === 'degraded') && (
              <div className='space-y-2'>
                <div className='flex items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'>
                  <Switch
                    id={`fo-gone-switch-${envId}`}
                    checked={gone}
                    onCheckedChange={setGone}
                    aria-label='The primary is gone'
                  />
                  <label htmlFor={`fo-gone-switch-${envId}`}>
                    The primary location is lost and cannot be stopped
                  </label>
                </div>
                <div className='flex flex-wrap gap-2'>
                  {planButton(
                    'failover',
                    gone ? 'Plan a failover (primary gone)' : 'Plan a failover'
                  )}
                  {!production && planButton('drill', 'Plan a drill', gone)}
                  {planButton('remove', 'Remove the standby')}
                </div>
              </div>
            )}
            {sb?.status === 'failed_over' && (
              <div className='flex flex-wrap gap-2'>
                {planButton('reseed', 'Plan the re-seed')}
                {planButton('remove', 'Forget the old side')}
              </div>
            )}
            {sb?.old_db_resource_id != null && sb.status !== 'failing_over' && (
              <div className='flex flex-wrap items-center gap-2 text-[12px] text-slate-600 dark:text-muted-foreground'>
                <span>A failover left the old database behind; it still costs money.</span>
                {planButton('old_db', 'Plan deleting the old database')}
              </div>
            )}
          </>
        )}
        {doPlan.isError && (
          <ErrorNotice description={hubError(doPlan.error, 'Could not plan it')} />
        )}
        {plan && action && (
          <>
            <PlanView
              plan={plan}
              envId={envId}
              verb={VERB[action]}
              busy={start.isPending}
              onStart={(b) => start.mutate(b)}
            />
            <button
              type='button'
              className={ghostButton}
              onClick={() => {
                setPlan(null)
                setAction(null)
              }}
            >
              Cancel
            </button>
          </>
        )}
        {start.isError && <ErrorNotice description={hubError(start.error, 'Could not start it')} />}

        {v.enabled && sb && (sb.status === 'ready' || sb.status === 'degraded') && !plan && (
          <div className='space-y-2 border-t border-slate-200 pt-3 dark:border-border'>
            <h4 className='m-0 text-[12px] font-semibold text-slate-700 dark:text-foreground'>
              Planned failover in a window
            </h4>
            {sb.switch_back_at ? (
              <p className='m-0 flex flex-wrap items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'>
                Starts {momentWords(sb.switch_back_at)} (the primary must answer then).
                <button
                  type='button'
                  className={ghostButton}
                  disabled={schedule.isPending}
                  onClick={() => schedule.mutate(false)}
                >
                  Cancel it
                </button>
              </p>
            ) : (
              <div className='flex flex-wrap items-end gap-2'>
                <div className='w-full max-w-[220px]'>
                  <Field id={`fo-at-${envId}`} label='Start at (your time)'>
                    <Input
                      id={`fo-at-${envId}`}
                      type='datetime-local'
                      value={at}
                      onChange={(e) => setAt(e.target.value)}
                      className='h-8 text-[13px]'
                    />
                  </Field>
                </div>
                <div className='w-full max-w-[200px]'>
                  <Field id={`fo-at-key-${envId}`} label='Environment key'>
                    <Input
                      id={`fo-at-key-${envId}`}
                      value={scheduleKey}
                      onChange={(e) => setScheduleKey(e.target.value)}
                      autoComplete='off'
                      className='h-8 font-mono text-[13px]'
                    />
                  </Field>
                </div>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={!fromLocalInput(at) || !scheduleKey.trim() || schedule.isPending}
                  onClick={() => schedule.mutate(true)}
                >
                  Schedule
                </Button>
              </div>
            )}
            {schedule.isError && (
              <ErrorNotice description={hubError(schedule.error, 'Could not schedule it')} />
            )}
            <DrillCadence envId={envId} days={sb.drill_every_days} onDone={invalidate} />
          </div>
        )}
        {(v.names.unmanaged.length > 0 || (sb && !v.standby_side?.edge)) && (
          <p className='m-0 text-[12px] text-amber-700 dark:text-amber-400'>
            {v.names.unmanaged.length > 0
              ? `The Hub does not manage the DNS record of ${v.names.unmanaged.join(', ')}: at a failover someone points it at the standby location.`
              : 'The standby location names no edge address: at a failover the names are pointed by hand.'}
          </p>
        )}
      </div>
    </SectionCard>
  )
}

interface ResumeAsk {
  id: number
  body?: Record<string, unknown>
  /** The environment key typed to abandon (the primary comes back). */
  abandon?: string
}

/**
 * A failover / standby run that stopped: Resume (planned again by the server); for a failover
 * stopped before its promote, Abandon (the primary is deployed again, maintenance lifted); at
 * the fence, the “primary is gone” path (phrase + reason); at the catch-up, promote anyway with
 * the minutes of writes accepted (never on a drill).
 */
function StoppedRun({
  run,
  envKey,
  busy,
  onResume
}: {
  run: DataRun
  envKey: string
  busy: boolean
  onResume: (o: ResumeAsk) => void
}) {
  const [gone, setGone] = useState('')
  const [reason, setReason] = useState('')
  const [lossPhrase, setLossPhrase] = useState('')
  const [minutes, setMinutes] = useState('')
  const [abandonKey, setAbandonKey] = useState('')
  const [unknownLoss, setUnknownLoss] = useState(false)
  const failover = run.kind === 'failover' || run.kind === 'failover_drill'
  const stepState = (k: string) => run.steps.find((s) => s.key === k)?.state
  const atFence = run.kind === 'failover' && stepState('fence') === 'failed'
  const atCatchUp = run.kind === 'failover' && stepState('catch_up') === 'failed'
  const beforePromote =
    failover && stepState('promote') !== 'done' && stepState('promote') !== 'running'
  return (
    <div className='space-y-3 rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30'>
      <p className='m-0 text-[12px] text-amber-900 dark:text-amber-200'>
        {KIND_LABEL[run.kind]} {STATUS_LABEL[run.status].toLowerCase()}
        {run.error ? `: ${run.error}` : '.'}
      </p>
      <div className='flex flex-wrap items-end gap-2'>
        <Button
          size='sm'
          variant='outline'
          disabled={busy}
          onClick={() => onResume({ id: run.id })}
        >
          Resume
        </Button>
        {beforePromote && (
          <>
            <div className='w-full max-w-[200px]'>
              <Field id={`fo-abandon-${run.id}`} label={`Type ${envKey} to abandon`}>
                <Input
                  id={`fo-abandon-${run.id}`}
                  value={abandonKey}
                  onChange={(e) => setAbandonKey(e.target.value)}
                  autoComplete='off'
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
            </div>
            <ConfirmButton
              title='Abandon the failover'
              confirmLabel='Bring the primary back?'
              className={ghostButton}
              armedClassName={dangerArmed}
              disabled={busy || abandonKey.trim() !== envKey}
              onConfirm={() => onResume({ id: run.id, abandon: abandonKey.trim() })}
            >
              Abandon: bring the primary back
            </ConfirmButton>
          </>
        )}
      </div>
      {atFence && (
        <div className='flex flex-wrap items-end gap-2 border-t border-amber-200 pt-3 dark:border-amber-900/60'>
          <div className='w-full max-w-[320px]'>
            <Field
              id={`fo-resume-reason-${run.id}`}
              label='Why is the primary gone? (kept with the run)'
            >
              <Input
                id={`fo-resume-reason-${run.id}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                className='h-8 text-[13px]'
              />
            </Field>
          </div>
          <div className='w-full max-w-[220px]'>
            <Field id={`fo-resume-gone-${run.id}`} label={`Type “${GONE_PHRASE}”`}>
              <Input
                id={`fo-resume-gone-${run.id}`}
                value={gone}
                onChange={(e) => setGone(e.target.value)}
                autoComplete='off'
                className='h-8 text-[13px]'
              />
            </Field>
          </div>
          <ConfirmButton
            title='Resume as primary gone'
            confirmLabel='Go on without the fence?'
            className={dangerGhost}
            armedClassName={dangerArmed}
            disabled={
              busy || gone.trim().toLowerCase() !== GONE_PHRASE || reason.trim().length < REASON_MIN
            }
            onConfirm={() =>
              onResume({
                id: run.id,
                body: { primary_gone: true, gone_confirm: gone, reason: reason.trim() }
              })
            }
          >
            Resume: primary is gone
          </ConfirmButton>
        </div>
      )}
      {atCatchUp && (
        <div className='flex flex-wrap items-end gap-2 border-t border-amber-200 pt-3 dark:border-amber-900/60'>
          <div className='w-full max-w-[160px]'>
            <Field id={`fo-loss-min-${run.id}`} label='Minutes you accept to lose'>
              <Input
                id={`fo-loss-min-${run.id}`}
                inputMode='numeric'
                value={minutes}
                onChange={(e) => setMinutes(e.target.value.replace(/[^0-9]/g, ''))}
                className='h-8 text-[13px]'
              />
            </Field>
          </div>
          <div className='w-full max-w-[220px]'>
            <Field id={`fo-loss-phrase-${run.id}`} label={`Type “${LOSS_PHRASE}”`}>
              <Input
                id={`fo-loss-phrase-${run.id}`}
                value={lossPhrase}
                onChange={(e) => setLossPhrase(e.target.value)}
                autoComplete='off'
                className='h-8 text-[13px]'
              />
            </Field>
          </div>
          <div className='flex items-center gap-2 pb-1.5 text-[12px] text-amber-900 dark:text-amber-200'>
            <Switch
              id={`fo-loss-unknown-${run.id}`}
              checked={unknownLoss}
              onCheckedChange={setUnknownLoss}
              aria-label='Accept an unknown loss'
            />
            <label htmlFor={`fo-loss-unknown-${run.id}`}>
              Accept an unknown loss (replication stopped or no figure)
            </label>
          </div>
          <ConfirmButton
            title='Promote without proof'
            confirmLabel={`Lose up to ${minutes || '?'} minutes of writes?`}
            className={dangerGhost}
            armedClassName={dangerArmed}
            disabled={
              busy || lossPhrase.trim().toLowerCase() !== LOSS_PHRASE || !(Number(minutes) >= 1)
            }
            onConfirm={() =>
              onResume({
                id: run.id,
                body: {
                  accept_loss: true,
                  loss_confirm: lossPhrase,
                  accept_loss_minutes: Number(minutes),
                  accept_unknown_loss: unknownLoss
                }
              })
            }
          >
            Promote anyway
          </ConfirmButton>
        </div>
      )}
    </div>
  )
}

function DrillCadence({
  envId,
  days,
  onDone
}: {
  envId: number
  days: number | null
  onDone: () => void
}) {
  const save = useMutation({
    mutationFn: (d: number | null) =>
      api.put(`/hub/environments/${envId}/failover/drill-schedule`, { drill_every_days: d }),
    onSuccess: onDone
  })
  return (
    <div className='flex flex-wrap items-center gap-2 text-[12px] text-slate-700 dark:text-foreground'>
      <span>Remind about a drill</span>
      <SimpleSelect
        value={days == null ? '' : String(days)}
        onChange={(x) => save.mutate(x ? Number(x) : null)}
        ariaLabel='Drill reminder'
        className='h-7 w-[160px] text-[12px]'
        options={[
          { value: '', label: 'Never' },
          { value: '30', label: 'Every 30 days' },
          { value: '90', label: 'Every 90 days' },
          { value: '180', label: 'Every 180 days' }
        ]}
        disabled={save.isPending}
      />
      {save.isError && <ErrorNotice description={hubError(save.error, 'Could not save it')} />}
    </div>
  )
}
