import { ConfirmButton, ErrorNotice, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronLeft,
  Circle,
  Cloud,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Unplug,
  X
} from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { HubRunTimeline } from '@/components/hub-brand/HubRunTimeline'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useAuth } from '@/lib/auth'
import { useGoBack } from '@/lib/nav'
import { cn, formatRelative } from '@/lib/utils'
import { dangerArmed, ghostButton, SectionCard, ToneChip } from '../hub-parts'
import { CheaperMachineCard, REPLACE_STEP_ORDER, RESIZE_STEP_ORDER } from './LocationCost'
import { MachineUpdatesCard } from './LocationUpkeep'
import {
  ADDRESS_BANNER,
  type AddressPlan,
  addressPartWords,
  fetchLocation,
  fetchLocationAgent,
  guessOldHubAddress,
  halfMadeWords,
  isHalfMade,
  isLiveLocation,
  LOCATION_CODE_COPY,
  LOCATION_STATUS_TONE,
  LOCATION_STEP_ORDER,
  type LocationAgentCheck,
  type LocationDetail,
  type LocationPart,
  type LocationProvider,
  type LocationRun,
  type LocationStepState,
  liftSuspension,
  locationError,
  locationKeys,
  locationPath,
  locationRunError,
  locationStatusWords,
  locationStepLabel,
  locationToast,
  monthly,
  partialStartOf,
  partLabel,
  planAgentUpdate,
  planHubAddressUpdate,
  planRemoval,
  providerWords,
  REBOOT_STEP_ORDER,
  RUN_KIND_WORDS,
  refusalNames,
  removalRefusalOf,
  replacedCidrs,
  resumeLocation,
  settleHubAddressUpdate,
  startAgentUpdate,
  startedWords,
  startHubAddressUpdate,
  startRemoval
} from './locations-api'

/** How often a moving build is read again. */
const POLL_MS = 4000

/**
 * An AWS deploy location's build (Hosting → Deploy locations → its build): the steps, every part
 * it made with what it costs a month, and what to do next — Retry a stopped build, Remove what was
 * made, Update the agent, or let the agent port in from the Hub's new address.
 */
export default function LocationBuildPage() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  const params = useParams()
  const id = Number(params.id)
  if (!isAdmin)
    return (
      <div className='flex flex-1 items-center justify-center bg-slate-50 p-8 text-center dark:bg-background'>
        <p className='m-0 max-w-[48ch] text-[13px] text-slate-600 dark:text-muted-foreground'>
          Only administrators manage deploy locations.
        </p>
      </div>
    )
  return <LocationBuildView id={Number.isInteger(id) && id > 0 ? id : 0} />
}

export function LocationBuildView({ id }: { id: number }) {
  const back = useGoBack('/hub/drivers')
  const q = useQuery({
    queryKey: locationKeys.detail(id),
    queryFn: () => fetchLocation(id),
    enabled: id > 0,
    retry: false,
    refetchInterval: (query) =>
      query.state.data && isLiveLocation(query.state.data.status) ? POLL_MS : false
  })
  const d = q.data

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <header className='shrink-0 border-b border-slate-200 bg-white px-4 py-3 sm:px-6 dark:border-border dark:bg-card'>
        <button type='button' className={cn(ghostButton, '-ml-2.5')} onClick={back}>
          <ChevronLeft className='h-3.5 w-3.5' aria-hidden /> Deploy locations
        </button>
        {d ? (
          <Heading d={d} />
        ) : (
          <h1 className='m-0 mt-1 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
            Deploy location
          </h1>
        )}
      </header>
      <div className='relative flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        {id <= 0 ? (
          <p className='m-0 text-[13px] text-slate-600 dark:text-muted-foreground'>
            That is not a deploy location build.
          </p>
        ) : q.isPending ? (
          <div className='max-w-[880px] space-y-3'>
            <Skeleton className='h-16 w-full' />
            <Skeleton className='h-40 w-full' />
          </div>
        ) : q.isError ? (
          <QueryErrorState
            error={q.error}
            what='this deploy location'
            onRetry={() => void q.refetch()}
          />
        ) : (
          <Body d={q.data} />
        )}
      </div>
    </div>
  )
}

function Heading({ d }: { d: LocationDetail }) {
  return (
    <div className='mt-1 flex flex-wrap items-center gap-x-3 gap-y-1'>
      <h1 className='m-0 flex min-w-0 items-center gap-2 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
        <Cloud className='h-4 w-4 shrink-0 text-slate-500 dark:text-muted-foreground' aria-hidden />
        <span className='truncate'>
          {d.kind === 'removal'
            ? `Removing ${d.name}`
            : d.kind === 'reboot'
              ? `Reboot of ${d.name}`
              : d.kind === 'resize'
                ? `Resize of ${d.name}`
                : d.kind === 'machine_replace'
                  ? `New machine for ${d.name}`
                  : d.name}
        </span>
      </h1>
      <ToneChip tone={LOCATION_STATUS_TONE[d.status] ?? 'neutral'}>
        {locationStatusWords(d.status, d.kind)}
      </ToneChip>
      {d.suspended && (
        <ToneChip tone='down' icon={ShieldAlert}>
          Suspended
        </ToneChip>
      )}
      <span className='font-mono text-[12px] text-slate-500 dark:text-muted-foreground'>
        {providerWords(d.provider)} · {d.key}
        {d.region ? ` · ${d.region}` : ''}
      </span>
    </div>
  )
}

function Body({ d }: { d: LocationDetail }) {
  const qc = useQueryClient()
  const [panel, setPanel] = useState<'remove' | 'agent' | null>(null)
  const refresh = () => void qc.invalidateQueries({ queryKey: locationKeys.all() })
  const retry = useMutation({
    mutationFn: () => resumeLocation(d.id),
    onSuccess: refresh,
    onError: (e) => locationToast(e, 'Could not retry')
  })
  const lift = useMutation({
    mutationFn: () => liftSuspension(d.id),
    onSuccess: () => {
      toast.success('The Hub trusts this agent again')
      refresh()
    },
    onError: (e) => locationToast(e, 'Could not lift the suspension')
  })
  const stopped = d.status === 'failed' || d.status === 'interrupted'
  const half = isHalfMade(d)
  const canRetry = stopped && (d.kind === 'build' || d.kind === 'removal')
  const canRemove = d.kind === 'build' && (stopped || d.status === 'ready')
  const ready = d.kind === 'build' && d.status === 'ready' && d.driver_id != null
  // The agent check: its versions for the details, or that the Hub's address left the list.
  const agent = useQuery({
    queryKey: locationKeys.agent(d.driver_id ?? 0),
    queryFn: () => fetchLocationAgent(d.driver_id as number),
    enabled: ready,
    retry: false,
    staleTime: 60_000
  })

  return (
    <div className='max-w-[880px] space-y-4'>
      {half && (
        <Banner tone='warn' icon={AlertTriangle} title={halfMadeWords(d.monthly_cents)}>
          It stopped before it was ready. Retry picks up at the step that stopped; Remove what was
          made deletes every part listed below.
        </Banner>
      )}
      {d.suspended && (
        <Banner
          tone='down'
          icon={ShieldAlert}
          title='Suspended — the Hub stopped trusting this agent'
          action={
            <ConfirmButton
              title='Lift suspension'
              confirmLabel='Lift it now?'
              className={cn(
                ghostButton,
                'border border-red-300 bg-white dark:border-red-900/60 dark:bg-transparent'
              )}
              armedClassName={dangerArmed}
              disabled={lift.isPending}
              onConfirm={() => lift.mutate()}
            >
              Lift suspension
            </ConfirmButton>
          }
        >
          Its certificate changed after an agent update, so nothing deploys there and Update agent
          is off. Check the machine first; lift the suspension only when you know why it changed.
        </Banner>
      )}
      {ready && agent.data?.state === 'address_changed' && (
        <AddressBanner d={d} current={agent.data.current_address} />
      )}

      {(canRetry || canRemove || ready) && (
        <div className='flex flex-wrap items-center gap-2'>
          {canRetry && (
            <Button
              size='sm'
              className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
              disabled={retry.isPending}
              onClick={() => retry.mutate()}
            >
              <RotateCcw className='h-3.5 w-3.5' aria-hidden />
              Retry
            </Button>
          )}
          {ready && !d.suspended && (
            <button
              type='button'
              aria-pressed={panel === 'agent'}
              className={cn(ghostButton, 'border border-slate-200 dark:border-border')}
              onClick={() => setPanel(panel === 'agent' ? null : 'agent')}
            >
              Update agent
            </button>
          )}
          {canRemove && (
            <button
              type='button'
              aria-pressed={panel === 'remove'}
              className={cn(
                ghostButton,
                'border border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40'
              )}
              onClick={() => setPanel(panel === 'remove' ? null : 'remove')}
            >
              <Trash2 className='h-3.5 w-3.5' aria-hidden />
              {half ? 'Remove what was made' : 'Remove location'}
            </button>
          )}
        </div>
      )}

      {panel === 'remove' && <RemovePanel d={d} onClose={() => setPanel(null)} />}
      {panel === 'agent' && !d.suspended && (
        <AgentUpdatePanel d={d} onClose={() => setPanel(null)} />
      )}

      {d.error_code && <RunError d={d} />}

      {ready && !d.suspended && <MachineUpdatesCard d={d} />}
      {ready && d.provider !== 'azure' && <CheaperMachineCard d={d} />}

      <SectionCard
        title={runTitle(d.kind)}
        description={
          d.updated_at
            ? `${locationStatusWords(d.status, d.kind)} · ${formatRelative(d.updated_at)}`
            : undefined
        }
      >
        <div className='space-y-3 px-4 py-3'>
          <HubRunTimeline
            what={runTitle(d.kind)}
            live={isLiveLocation(d.status)}
            steps={stepsOf(d).map((s) => ({
              key: s.key,
              label: locationStepLabel(s.key),
              state:
                stopped && s.status === 'running'
                  ? ('stopped' as const)
                  : s.status === 'skipped'
                    ? ('done' as const)
                    : s.status
            }))}
          />
          <Steps steps={stepsOf(d)} stopped={stopped} />
          {d.runs.length > 0 && <Runs runs={d.runs} provider={d.provider} />}
        </div>
      </SectionCard>

      {(d.kind === 'build' || d.kind === 'removal') && (
        <SectionCard
          title='What it made'
          description={
            d.parts.length
              ? `Every ${providerWords(d.provider)} part this location holds, with what it costs a month.`
              : 'Nothing yet.'
          }
        >
          {d.parts.length > 0 && <PartsTable parts={d.parts} label='What this location made' />}
        </SectionCard>
      )}

      <Facts d={d} versions={agent.data?.state === 'ok' ? agent.data : null} />
    </div>
  )
}

/** Removals, agent updates and address updates that acted on this location. */
function Runs({
  runs,
  provider
}: {
  runs: LocationRun[]
  /** The location's cloud (its runs live under the same page path). */
  provider: LocationProvider
}) {
  return (
    <div className='border-t border-slate-100 pt-3 dark:border-border/60'>
      <h4 className='m-0 mb-1.5 text-[12px] font-medium text-slate-700 dark:text-foreground'>
        Runs on this location
      </h4>
      <ul className='m-0 list-none space-y-0.5 p-0'>
        {runs.map((r) => (
          <li key={r.id}>
            <Link
              to={locationPath(r.id, provider)}
              className='flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1.5 text-[12px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50'
            >
              <span className='font-medium text-slate-800 dark:text-foreground'>
                {RUN_KIND_WORDS[r.kind] ?? r.kind}
              </span>
              <ToneChip compact tone={LOCATION_STATUS_TONE[r.status] ?? 'neutral'}>
                {locationStatusWords(r.status, r.kind)}
              </ToneChip>
              {r.error_code && (
                <span className='text-slate-600 dark:text-slate-300'>
                  {locationRunError(r.error_code, null).title}
                </span>
              )}
              {(r.updated_at ?? r.created_at) && (
                <span className='ml-auto text-slate-500 dark:text-muted-foreground'>
                  {formatRelative((r.updated_at ?? r.created_at) as string)}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The run section's title for a row of this kind. */
function runTitle(kind: LocationDetail['kind']): string {
  return kind === 'removal'
    ? 'Removal'
    : kind === 'reboot'
      ? 'Reboot'
      : kind === 'resize'
        ? 'Resize'
        : kind === 'machine_replace'
          ? 'New machine'
          : 'Build'
}

function stepsOf(d: LocationDetail): LocationStepState[] {
  if (d.steps.length) return d.steps
  const planned = d.plan?.steps?.map((s) => s.key)
  const order =
    d.kind === 'reboot'
      ? REBOOT_STEP_ORDER
      : d.kind === 'resize'
        ? RESIZE_STEP_ORDER
        : d.kind === 'machine_replace'
          ? REPLACE_STEP_ORDER
          : LOCATION_STEP_ORDER
  return (planned?.length ? planned : order).map((key) => ({
    key,
    status: 'pending' as const,
    at: null,
    note: null
  }))
}

// ─── Pieces ───────────────────────────────────────────────────────────────────

function Banner({
  tone,
  icon: Icon,
  title,
  children,
  action
}: {
  tone: 'warn' | 'down'
  icon: typeof AlertTriangle
  title: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div
      role='status'
      className={cn(
        'flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border px-4 py-3',
        tone === 'warn'
          ? 'border-amber-300 bg-amber-50 dark:border-amber-800/70 dark:bg-amber-950/30'
          : 'border-red-300 bg-red-50 dark:border-red-900/70 dark:bg-red-950/30'
      )}
    >
      <Icon
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          tone === 'warn' ? 'text-amber-700 dark:text-amber-300' : 'text-red-700 dark:text-red-300'
        )}
        aria-hidden
      />
      <div className='min-w-0 flex-[1_1_260px]'>
        <p
          className={cn(
            'm-0 text-[13px] font-semibold',
            tone === 'warn'
              ? 'text-amber-950 dark:text-amber-100'
              : 'text-red-900 dark:text-red-100'
          )}
        >
          {title}
        </p>
        {children && (
          <div className='mt-0.5 text-[12px] text-slate-700 dark:text-slate-200'>{children}</div>
        )}
      </div>
      {action}
    </div>
  )
}

/**
 * The agent cannot be reached because the Hub's address left the agent port's list. The update
 * REPLACES the list: it drops the old Hub address (guessed; the person may change which) and adds
 * the current one, keeping every other range (an office, a VPN).
 */
function AddressBanner({ d, current }: { d: LocationDetail; current: string }) {
  const qc = useQueryClient()
  const list = d.hub_cidrs
  const [replace, setReplace] = useState<string[]>(() => {
    const old = guessOldHubAddress(list, d.plan?.input?.hub_cidrs ?? [])
    return old ? [old] : []
  })
  const next = replacedCidrs(list, replace, current)
  const kept = list.filter((c) => !replace.includes(c))
  const [plan, setPlan] = useState<AddressPlan | null>(null)
  const planning = useMutation({
    mutationFn: () => planHubAddressUpdate(d.id, next),
    onSuccess: setPlan,
    onError: (e) => locationToast(e, 'Could not plan the address change')
  })
  const [typed, setTyped] = useState<Record<number, string>>({})
  // After a refused start some changes may already run; the update stays open (a new plan is
  // refused while it is), so Start stays here and resends the whole list.
  const [partial, setPartial] = useState<{ started: number; already: number } | null>(null)
  const start = useMutation({
    mutationFn: async (p: AddressPlan) => {
      const sent = await startHubAddressUpdate(
        d.id,
        p.changes.map((c) => ({
          id: c.id,
          plan_hash: c.plan_hash,
          ...(c.needs_confirm ? { confirm: (typed[c.id] ?? '').trim() } : {})
        }))
      )
      const settled = await settleHubAddressUpdate(d.id)
      return { ...sent, ...settled }
    },
    onSuccess: ({ started, already, open }) => {
      toast.success(startedWords(started, already), {
        description: open
          ? 'The new list is saved once every change is applied.'
          : 'The agent port now lets the Hub in.'
      })
      setPartial(null)
      setPlan(null)
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
    },
    onError: (e) => {
      const some = partialStartOf(e)
      if (some) setPartial(some)
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
    }
  })
  const blocked = plan?.changes.some((c) => c.blockers.length > 0) ?? false
  const staleStart = locationError(start.error, '').code === 'STALE_PLAN' && start.error != null
  const startWords = (x: { started: number; already: number }) => startedWords(x.started, x.already)
  const confirmed =
    plan?.changes.every(
      (c) => !c.needs_confirm || (typed[c.id] ?? '').trim() === c.needs_confirm
    ) ?? false

  return (
    <div className='space-y-3'>
      <Banner tone='down' icon={Unplug} title={ADDRESS_BANNER}>
        <p className='m-0'>
          The Hub now reaches the internet from <span className='font-mono'>{current}</span>, which
          the agent port does not let in.
        </p>
        <p className='m-0 mt-1'>
          Replaces{' '}
          <span className='font-mono'>{replace.length ? replace.join(', ') : 'nothing'}</span> with{' '}
          <span className='font-mono'>{current}</span>; keeps{' '}
          <span className='font-mono'>{kept.length ? kept.join(', ') : 'nothing else'}</span>.
        </p>
        {list.length > 1 && (
          <fieldset className='m-0 mt-2 space-y-1 border-0 p-0'>
            <legend className='mb-1 p-0 text-[12px] font-medium'>Replace which?</legend>
            {list.map((c) => {
              const cid = `location-${d.id}-replace-${c}`
              return (
                <label key={c} htmlFor={cid} className='flex items-center gap-2'>
                  <Checkbox
                    id={cid}
                    checked={replace.includes(c)}
                    onCheckedChange={(v) => {
                      setPlan(null)
                      setReplace((r) => (v === true ? [...r, c] : r.filter((x) => x !== c)))
                    }}
                  />
                  <span className='font-mono'>{c}</span>
                </label>
              )
            })}
          </fieldset>
        )}
        {!plan && (
          <Button
            size='sm'
            className='mt-2 h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
            disabled={planning.isPending}
            onClick={() => planning.mutate()}
          >
            {planning.isPending ? 'Planning…' : 'Update the Hub address'}
          </Button>
        )}
      </Banner>
      {plan && (
        <SectionCard
          title='The address update'
          description={`${plan.changes.length} ${plan.changes.length === 1 ? 'change' : 'changes'}, started together. The agent port list becomes ${next.join(', ')}.`}
          actions={
            <button type='button' className={ghostButton} onClick={() => setPlan(null)}>
              <X className='h-3.5 w-3.5' aria-hidden /> Close
            </button>
          }
        >
          <div className='space-y-3 px-4 py-3'>
            <ul aria-label='Planned changes' className='m-0 list-none space-y-2 p-0'>
              {plan.changes.map((c) => (
                <li
                  key={c.id}
                  className='rounded-md border border-slate-200 px-3 py-2 dark:border-border'
                >
                  <p className='m-0 text-[12.5px] font-medium text-slate-900 dark:text-foreground'>
                    {addressPartWords(c)}
                  </p>
                  <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                    Change {c.id} · {c.ops} {c.ops === 1 ? 'step' : 'steps'}
                    {c.needs_approval ? ' · waits for an administrator’s approval' : ''}
                  </p>
                  {c.blockers.map((b) => (
                    <p key={b.code} className='m-0 mt-1 text-[12px] text-red-700 dark:text-red-300'>
                      {locationRunError(b.code, b.message).title}
                    </p>
                  ))}
                  {c.needs_confirm && (
                    <div className='mt-2 space-y-1'>
                      <label
                        htmlFor={`address-confirm-${c.id}`}
                        className='block text-[12px] text-slate-700 dark:text-foreground'
                      >
                        Type <code className='font-mono'>{c.needs_confirm}</code> to start it
                      </label>
                      <Input
                        id={`address-confirm-${c.id}`}
                        value={typed[c.id] ?? ''}
                        onChange={(e) => setTyped((t) => ({ ...t, [c.id]: e.target.value }))}
                        autoComplete='off'
                        spellCheck={false}
                        className='h-8 max-w-[320px] font-mono text-[13px]'
                      />
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {plan.skipped.length > 0 && (
              <p className='m-0 text-[12px] text-amber-800 dark:text-amber-300'>
                {plan.skipped.length === 1
                  ? '1 database group could not be updated automatically.'
                  : `${plan.skipped.length} database groups could not be updated automatically.`}
              </p>
            )}
            {partial && (
              <p className='m-0 text-[12px] text-slate-700 dark:text-slate-200'>
                {startWords(partial)}. Fix what stopped the rest, then start again: the ones already
                started are skipped.
              </p>
            )}
            {start.error != null && (
              <ErrorNotice description={locationError(start.error, 'Could not start the update')} />
            )}
            {staleStart ? (
              // A stale change ends the update: settle closes it, and a new plan may be made.
              <Button
                size='sm'
                className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
                onClick={() => {
                  void settleHubAddressUpdate(d.id)
                    .catch(() => null)
                    .then(() => {
                      setPartial(null)
                      start.reset()
                      setPlan(null)
                    })
                }}
              >
                Plan again
              </Button>
            ) : (
              <Button
                size='sm'
                className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
                disabled={blocked || !confirmed || start.isPending || plan.changes.length === 0}
                onClick={() => start.mutate(plan)}
              >
                {start.isPending
                  ? 'Starting…'
                  : partial
                    ? 'Start again'
                    : plan.changes.length === 1
                      ? 'Start the change'
                      : `Start all ${plan.changes.length} changes`}
              </Button>
            )}
          </div>
        </SectionCard>
      )}
    </div>
  )
}

function RunError({ d }: { d: LocationDetail }) {
  const description = locationRunError(d.error_code, d.error_text)
  // The scrubbed end of the machine's console: what it said before the agent should have come up.
  const consoleTail = d.error_code === 'AGENT_NEVER_ANSWERED' ? d.error_text : null
  return (
    <div className='space-y-2'>
      <ErrorNotice description={description} action={null} />
      {consoleTail && (
        <details className='rounded-md border border-slate-200 bg-white dark:border-border dark:bg-card'>
          <summary className='cursor-pointer select-none px-3 py-1.5 text-[12px] font-medium text-slate-600 dark:text-slate-300'>
            What the machine’s console said last
          </summary>
          <pre className='m-0 max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 pb-2 font-mono text-[11px] leading-snug text-slate-700 dark:text-slate-200'>
            {consoleTail}
          </pre>
        </details>
      )}
    </div>
  )
}

function StepIcon({ state }: { state: LocationStepState['status'] }) {
  if (state === 'done' || state === 'skipped')
    return <Check className='h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400' aria-hidden />
  if (state === 'running')
    return (
      <Loader2 className='h-3.5 w-3.5 animate-spin text-sky-600 dark:text-sky-400' aria-hidden />
    )
  if (state === 'failed')
    return <X className='h-3.5 w-3.5 text-red-600 dark:text-red-400' aria-hidden />
  return <Circle className='h-3 w-3 text-slate-300 dark:text-slate-600' aria-hidden />
}

const STEP_WORDS: Record<LocationStepState['status'], string> = {
  pending: 'not started',
  running: 'running',
  done: 'done',
  failed: 'stopped here',
  skipped: 'not needed'
}

function Steps({ steps, stopped }: { steps: LocationStepState[]; stopped: boolean }) {
  return (
    <ol
      aria-label='Steps'
      className='m-0 grid list-none grid-cols-1 gap-x-4 gap-y-1 p-0 sm:grid-cols-2 lg:grid-cols-4'
    >
      {steps.map((stored, i) => {
        const s =
          stopped && stored.status === 'running'
            ? { ...stored, status: 'pending' as const }
            : stored
        return (
          <li
            key={s.key}
            aria-label={`${locationStepLabel(s.key)}: ${STEP_WORDS[s.status] ?? s.status}`}
            className={cn(
              'min-w-0 rounded-md px-2 py-1.5',
              s.status === 'failed' && 'bg-red-50 dark:bg-red-950/30',
              s.status === 'skipped' && 'opacity-60'
            )}
          >
            <div className='flex items-center gap-1.5'>
              <span className='flex h-4 w-4 shrink-0 items-center justify-center'>
                <StepIcon state={s.status} />
              </span>
              <span className='min-w-0 truncate text-[12px] font-medium text-slate-800 dark:text-foreground'>
                {i + 1}. {locationStepLabel(s.key)}
              </span>
            </div>
            {s.note && (
              <p className='m-0 mt-1 break-words text-[11px] leading-snug text-slate-600 dark:text-slate-300'>
                {s.note}
              </p>
            )}
          </li>
        )
      })}
    </ol>
  )
}

function PartsTable({ parts, label }: { parts: LocationPart[]; label: string }) {
  const billed = parts.filter((p) => !p.removed && !p.adopted)
  const total = billed.every((p) => p.monthly_cents != null)
    ? billed.reduce((n, p) => n + (p.monthly_cents as number), 0)
    : null
  return (
    <div className='overflow-x-auto'>
      <table aria-label={label} className='w-full border-collapse text-left text-[12px]'>
        <thead>
          <tr className='border-b border-slate-200 text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
            <th className='px-4 py-2 font-medium'>Part</th>
            <th className='px-2 py-2 font-medium'>Name</th>
            <th className='px-4 py-2 text-right font-medium'>Per month</th>
          </tr>
        </thead>
        <tbody>
          {parts.map((p) => (
            <tr
              key={p.resource_id}
              className={cn(
                'border-b border-slate-100 last:border-0 dark:border-border/60',
                p.removed && 'text-slate-400 dark:text-slate-500'
              )}
            >
              <td className='px-4 py-1.5'>
                <span className={cn(!p.removed && 'text-slate-800 dark:text-foreground')}>
                  {partLabel(p.type)}
                </span>
                {p.removed ? (
                  <span className='ml-1.5 text-[11px]'>· gone</span>
                ) : p.adopted ? (
                  <span className='ml-1.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
                    · picked, kept
                  </span>
                ) : null}
              </td>
              <td className='max-w-[240px] truncate px-2 py-1.5 font-mono text-[11.5px] text-slate-600 dark:text-slate-300'>
                {p.name}
              </td>
              <td className='whitespace-nowrap px-4 py-1.5 text-right tabular-nums'>
                {p.removed || p.adopted ? '—' : monthly(p.monthly_cents)}
              </td>
            </tr>
          ))}
          <tr className='border-t border-slate-200 bg-slate-50 dark:border-border dark:bg-muted/40'>
            <td colSpan={2} className='px-4 py-2 font-semibold text-slate-900 dark:text-foreground'>
              Total per month
            </td>
            <td className='whitespace-nowrap px-4 py-2 text-right font-semibold tabular-nums text-slate-900 dark:text-foreground'>
              {total == null ? 'Not known' : monthly(total)}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function Facts({
  d,
  versions
}: {
  d: LocationDetail
  /** What the agent reports about itself (null until checked, or when it does not answer). */
  versions: Extract<LocationAgentCheck, { state: 'ok' }> | null
}) {
  const tls =
    d.tls_mode === 'load_balancer'
      ? 'AWS load balancer'
      : d.tls_mode === 'letsencrypt'
        ? 'Let’s Encrypt on the machine'
        : null
  const rows: Array<[string, string | null, boolean?]> = [
    ['Agent address', d.agent_url ?? d.elastic_ip, true],
    ['Machine', d.instance_id, true],
    ['Certificate fingerprint', d.fingerprint, true],
    ['Hub agent', versions?.agent_version ?? null, true],
    ['Edge proxy', versions?.traefik_version ?? null, true],
    ['Certificates', tls],
    ['Agent port open to', d.hub_cidrs.join(', ') || null, true],
    ['Started', d.created_at ? formatRelative(d.created_at) : null]
  ]
  const shown = rows.filter(([, v]) => !!v)
  if (!shown.length) return null
  return (
    <SectionCard
      title='Details'
      description={
        d.kind === 'build' && d.status === 'ready'
          ? 'Security updates install by themselves; reboots follow Machine updates above.'
          : undefined
      }
    >
      <dl className='m-0 grid grid-cols-1 gap-px overflow-hidden bg-slate-200 sm:grid-cols-2 dark:bg-border'>
        {shown.map(([k, v, mono]) => (
          <div key={k} className='min-w-0 bg-white px-4 py-2.5 dark:bg-card'>
            <dt className='text-[11px] text-slate-500 dark:text-muted-foreground'>{k}</dt>
            <dd
              className={cn(
                'm-0 mt-0.5 break-all text-[12.5px] text-slate-900 dark:text-foreground',
                mono && 'font-mono text-[12px]'
              )}
            >
              {v}
            </dd>
          </div>
        ))}
      </dl>
    </SectionCard>
  )
}

// ─── Remove ───────────────────────────────────────────────────────────────────

function RemovePanel({ d, onClose }: { d: LocationDetail; onClose: () => void }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [typed, setTyped] = useState('')
  const plan = useQuery({
    queryKey: [...locationKeys.detail(d.id), 'remove-plan'],
    queryFn: () => planRemoval(d.id),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const go = useMutation({
    mutationFn: (planHash: string) => startRemoval(d.id, planHash, typed.trim()),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      toast.success('Removing the location')
      if (id !== d.id) navigate(locationPath(id, d.provider))
      onClose()
    }
  })
  const confirmId = `location-${d.id}-remove-confirm`
  // The plan refuses with a 409 naming what still holds the location (older shape: in its body).
  const refusal = plan.data?.refusal ?? removalRefusalOf(plan.error)
  const copy = refusal ? LOCATION_CODE_COPY[refusal.code] : undefined
  const holding = refusal ? refusalNames(refusal) : []

  return (
    <SectionCard
      title='Remove this location'
      description={
        d.provider === 'azure'
          ? 'Each part is deleted at Azure and checked gone. The DNS zone stays.'
          : 'Each part is deleted at AWS and checked gone. The hosted zone and any network you picked stay.'
      }
      actions={
        <button type='button' className={ghostButton} onClick={onClose}>
          <X className='h-3.5 w-3.5' aria-hidden /> Close
        </button>
      }
    >
      <div className='space-y-3 px-4 py-3'>
        {plan.isPending ? (
          <Skeleton className='h-24 w-full' />
        ) : refusal ? (
          <div className='rounded-md border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-900/60 dark:bg-red-950/30'>
            <p className='m-0 text-[13px] font-semibold text-red-900 dark:text-red-100'>
              {copy?.title ?? 'This location cannot be removed yet'}
            </p>
            {copy?.hint && (
              <p className='m-0 mt-0.5 text-[12px] text-red-900/90 dark:text-red-100/90'>
                {copy.hint}
              </p>
            )}
            {holding.length > 0 && (
              <ul className='m-0 mt-1.5 list-disc space-y-0.5 pl-5 text-[12px] text-red-900 dark:text-red-100'>
                {holding.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            {refusal.code === 'LOCATION_BUSY' && refusal.changes > 0 && (
              <p className='m-0 mt-1 text-[12px] text-red-900/90 dark:text-red-100/90'>
                {refusal.changes === 1
                  ? 'One of its changes is still running.'
                  : `${refusal.changes} of its changes are still running.`}
              </p>
            )}
          </div>
        ) : plan.isError ? (
          <ErrorNotice
            description={locationError(plan.error, 'Could not plan the removal')}
            onRetry={() => void plan.refetch()}
          />
        ) : !plan.data ? null : (
          <>
            <div className='overflow-hidden rounded-md border border-slate-200 dark:border-border'>
              <PartsTable parts={plan.data.parts} label='What Remove deletes' />
            </div>
            <div className='space-y-1.5'>
              <label
                htmlFor={confirmId}
                className='block text-[12px] font-medium text-slate-700 dark:text-foreground'
              >
                Type <code className='font-mono'>{d.key}</code> to remove this location and
                everything it made
              </label>
              <Input
                id={confirmId}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete='off'
                spellCheck={false}
                className='h-8 max-w-[320px] bg-white font-mono text-[13px] dark:bg-background'
              />
            </div>
            {go.error != null && (
              <ErrorNotice description={locationError(go.error, 'Could not start the removal')} />
            )}
            <Button
              size='sm'
              className={cn('h-8', dangerArmed)}
              disabled={typed.trim() !== d.key || go.isPending}
              onClick={() => go.mutate(plan.data.plan_hash)}
            >
              <Trash2 className='h-3.5 w-3.5' aria-hidden />
              {go.isPending ? 'Starting…' : 'Remove everything'}
            </Button>
          </>
        )}
      </div>
    </SectionCard>
  )
}

// ─── Agent update ─────────────────────────────────────────────────────────────

function AgentUpdatePanel({ d, onClose }: { d: LocationDetail; onClose: () => void }) {
  const qc = useQueryClient()
  const plan = useQuery({
    queryKey: [...locationKeys.detail(d.id), 'agent-update-plan'],
    queryFn: () => planAgentUpdate(d.id),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const go = useMutation({
    mutationFn: (planHash: string) => startAgentUpdate(d.id, planHash),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      toast.success('Updating the agent', {
        description: 'The Hub waits for it to answer with the new version and the same certificate.'
      })
      onClose()
    }
  })
  const p = plan.data
  const same = !!p && p.from.agent === p.to.agent && p.from.traefik === p.to.traefik
  return (
    <SectionCard
      title='Update the agent'
      description='The agent and Traefik update themselves; swarm puts the old one back if the new one does not come up.'
      actions={
        <button type='button' className={ghostButton} onClick={onClose}>
          <X className='h-3.5 w-3.5' aria-hidden /> Close
        </button>
      }
    >
      <div className='space-y-3 px-4 py-3'>
        {plan.isPending ? (
          <Skeleton className='h-16 w-full' />
        ) : plan.isError ? (
          <ErrorNotice
            description={locationError(plan.error, 'Could not plan the update')}
            onRetry={() => void plan.refetch()}
          />
        ) : !p ? null : (
          <>
            <dl className='m-0 grid grid-cols-1 gap-px overflow-hidden rounded-md border border-slate-200 bg-slate-200 sm:grid-cols-2 dark:border-border dark:bg-border'>
              <Version label='Hub agent' from={p.from.agent} to={p.to.agent} />
              <Version label='Traefik' from={p.from.traefik} to={p.to.traefik} />
            </dl>
            <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
              {same
                ? 'This location already runs what this Hub ships.'
                : 'The agent restarts for a moment. Apps keep serving through Traefik, except while Traefik itself updates.'}
            </p>
            {go.error != null && (
              <ErrorNotice description={locationError(go.error, 'Could not start the update')} />
            )}
            {!same && (
              <Button
                size='sm'
                className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
                disabled={go.isPending}
                onClick={() => go.mutate(p.plan_hash)}
              >
                {go.isPending ? 'Starting…' : 'Update now'}
              </Button>
            )}
          </>
        )}
      </div>
    </SectionCard>
  )
}

/** Image refs are long (repo@sha256:…): show the tag or a short digest. */
const shortImage = (v: string | null) => {
  if (!v) return 'not known'
  const at = v.indexOf('@sha256:')
  if (at >= 0) return `${v.slice(0, at).split('/').pop()}@${v.slice(at + 8, at + 20)}`
  return v.split('/').pop() ?? v
}

function Version({ label, from, to }: { label: string; from: string | null; to: string }) {
  return (
    <div className='min-w-0 bg-white px-3 py-2.5 dark:bg-card'>
      <dt className='text-[11px] text-slate-500 dark:text-muted-foreground'>{label}</dt>
      <dd className='m-0 mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[12px] text-slate-900 dark:text-foreground'>
        <span className='break-all'>{shortImage(from)}</span>
        {from !== to && (
          <>
            <ArrowRight className='h-3 w-3 shrink-0 text-slate-400' aria-hidden />
            <span className='break-all font-semibold'>{shortImage(to)}</span>
          </>
        )}
      </dd>
    </div>
  )
}
