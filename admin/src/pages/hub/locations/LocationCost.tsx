import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, CloudOff, Cpu, Gauge, Replace, Undo2, X } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { cn, formatDateTime, formatRelative } from '@/lib/utils'
import { cents } from '../costs/cost-api'
import {
  dangerArmed,
  Field,
  ghostButton,
  SectionCard,
  segmentButton,
  segmentGroup,
  ToneChip
} from '../hub-parts'
import { instanceTypeOptions } from './AddAwsLocation'
import {
  type LocationDetail,
  type LocationStepKey,
  locationError,
  locationKeys,
  locationToast
} from './locations-api'
import {
  dismissSuggestion,
  fetchLocationCost,
  type LocationCostDetail,
  locationCostKeys,
  type MachineFrame,
  memoryWords,
  planMachine,
  planResize,
  type ReplacePlan,
  type ResizePlan,
  type RightsizeTarget,
  restoreSuggestion,
  type Suggestion,
  startMachine,
  startResize,
  suggestionTitle,
  type TargetKind
} from './loccost-api'
import { SpotPlanNote } from './SpotPlanNote'

/**
 * Cheaper machine (Hub program 2, loccost) on an AWS deploy location's page: whether the machine
 * runs on spot (and whether AWS stopped it: the location is then degraded), right-size suggestions
 * for the machine and the shared RDS with their evidence, and the two ways to act on them — a type
 * change inside the window, or a new machine (also the way back after a spot interruption).
 */

export const RESIZE_STEP_ORDER: LocationStepKey[] = [
  'notify',
  'banner',
  'resize',
  'wait',
  'stacks',
  'smoke',
  'banner_clear'
]

export const REPLACE_STEP_ORDER: LocationStepKey[] = [
  'notify',
  'banner',
  'machine',
  'wait',
  'pin',
  'enrol',
  'move',
  'retire',
  'repin',
  'stacks',
  'banner_clear'
]

type Panel =
  | { kind: 'resize'; target: TargetKind; to: string }
  | { kind: 'machine'; type?: string; market?: 'spot' | 'on_demand' }
  | null

const pct = (n: number | null) => (n == null ? '?' : `${Math.round(n)}%`)

export function CheaperMachineCard({ d }: { d: LocationDetail }) {
  const [panel, setPanel] = useState<Panel>(null)
  const q = useQuery({
    queryKey: locationCostKeys.detail(d.id),
    queryFn: () => fetchLocationCost(d.id),
    staleTime: 60_000
  })
  const c = q.data
  return (
    <SectionCard
      title='Cheaper machine'
      description='Spot capacity for non-production locations, and the right size for the machine and its database.'
    >
      {q.isPending ? (
        <div className='px-4 py-3'>
          <Skeleton className='h-16 w-full' />
        </div>
      ) : q.isError ? (
        <div className='px-4 py-3'>
          <ErrorNotice
            description={locationError(q.error, 'Could not read the machine’s cost picture')}
            onRetry={() => void q.refetch()}
          />
        </div>
      ) : c ? (
        <>
          <div className='space-y-3 px-4 py-3'>
            <SpotLine c={c} onNewMachine={() => setPanel({ kind: 'machine' })} />
            {(c.rightsizing?.targets ?? []).map((t) => (
              <TargetBlock
                key={`${t.kind}-${t.resource_id}`}
                d={d}
                t={t}
                spot={c.spot}
                onApply={(s) =>
                  setPanel(
                    s.apply === 'replace'
                      ? { kind: 'machine', type: s.to_type }
                      : { kind: 'resize', target: t.kind, to: s.to_type }
                  )
                }
              />
            ))}
            {!c.rightsizing?.targets.length && (
              <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
                No usage figures for this location yet.
              </p>
            )}
            <div className='flex flex-wrap items-center gap-2'>
              <button
                type='button'
                aria-pressed={panel?.kind === 'machine'}
                className={cn(ghostButton, 'border border-slate-200 dark:border-border')}
                onClick={() => setPanel(panel?.kind === 'machine' ? null : { kind: 'machine' })}
              >
                <Replace className='h-3.5 w-3.5' aria-hidden />
                New machine…
              </button>
              <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
                Switch between spot and on demand, or to another type.
              </span>
            </div>
          </div>
          {panel?.kind === 'resize' && (
            <ResizePanel
              key={`${panel.target}-${panel.to}`}
              d={d}
              target={panel.target}
              to={panel.to}
              onClose={() => setPanel(null)}
            />
          )}
          {panel?.kind === 'machine' && (
            <MachinePanel
              key={`${panel.type ?? ''}-${panel.market ?? ''}`}
              d={d}
              c={c}
              initialType={panel.type}
              onClose={() => setPanel(null)}
            />
          )}
        </>
      ) : null}
    </SectionCard>
  )
}

function SpotLine({ c, onNewMachine }: { c: LocationCostDetail; onNewMachine: () => void }) {
  const s = c.spot_state
  if (!c.spot)
    return (
      <div className='flex flex-wrap items-center gap-x-3 gap-y-1.5'>
        <ToneChip tone='neutral'>On demand</ToneChip>
        <span className='text-[12.5px] text-slate-700 dark:text-slate-200'>
          The machine runs on regular capacity. A non-production location can run on spot for less.
        </span>
      </div>
    )
  return (
    <div className='space-y-2'>
      {s?.state === 'interrupted' ? (
        <div
          role='status'
          className='flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2.5 dark:border-red-900/70 dark:bg-red-950/30'
        >
          <CloudOff
            className='mt-0.5 h-4 w-4 shrink-0 text-red-700 dark:text-red-300'
            aria-hidden
          />
          <div className='min-w-0 flex-[1_1_260px]'>
            <p className='m-0 text-[13px] font-semibold text-red-900 dark:text-red-100'>
              Degraded: AWS stopped this spot machine
            </p>
            <p className='m-0 mt-0.5 text-[12px] text-red-900/90 dark:text-red-200'>
              {s.since ? `Since ${formatDateTime(s.since)}` : 'Just now'}
              {s.instance_state ? ` · the machine is ${s.instance_state}` : ''}. The apps here are
              down until AWS starts it again, which it does by itself when capacity returns. A new
              machine brings them back sooner; data kept only on this machine is lost.
            </p>
          </div>
          <button
            type='button'
            className={cn(
              ghostButton,
              'border border-red-300 bg-white text-red-800 hover:bg-red-100 dark:border-red-900/70 dark:bg-transparent dark:text-red-200 dark:hover:bg-red-950/50'
            )}
            onClick={onNewMachine}
          >
            <Replace className='h-3.5 w-3.5' aria-hidden />
            New machine…
          </button>
        </div>
      ) : (
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1.5'>
          <ToneChip tone='live'>Spot · running</ToneChip>
          <span className='text-[12.5px] text-slate-700 dark:text-slate-200'>
            AWS may stop it at any time; the Hub checks every 5 minutes
            {s?.interruptions
              ? ` (stopped ${s.interruptions} time${s.interruptions === 1 ? '' : 's'} so far)`
              : ''}
            .
          </span>
        </div>
      )}
      {s?.production_on_spot && (
        <div
          role='note'
          className='flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800/70 dark:bg-amber-950/30'
        >
          <AlertTriangle
            className='mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300'
            aria-hidden
          />
          <p className='m-0 text-[12px] text-amber-950 dark:text-amber-100'>
            An environment here now counts as production. A spot machine never carries production:
            move it to an on-demand location, or mark it “not production” on its app if it is not.
          </p>
        </div>
      )}
    </div>
  )
}

function TargetBlock({
  d,
  t,
  spot,
  onApply
}: {
  d: LocationDetail
  t: RightsizeTarget
  spot: boolean
  onApply: (s: Suggestion) => void
}) {
  const qc = useQueryClient()
  const [showDismissed, setShowDismissed] = useState(false)
  const refresh = () => void qc.invalidateQueries({ queryKey: locationCostKeys.all() })
  const restore = useMutation({
    mutationFn: (suggestion: string) =>
      restoreSuggestion(d.id, {
        target_kind: t.kind,
        target_id: t.resource_id ?? 0,
        suggestion
      }),
    onSuccess: refresh,
    onError: (e) => locationToast(e, 'Could not bring the suggestion back')
  })
  const e = t.evidence
  return (
    <div className='overflow-hidden rounded-md border border-slate-200 dark:border-border'>
      <div className='flex flex-wrap items-baseline gap-x-3 gap-y-1 bg-slate-50 px-3 py-2 dark:bg-muted/40'>
        <span className='inline-flex items-center gap-1.5 text-[12.5px] font-medium text-slate-900 dark:text-foreground'>
          {t.kind === 'machine' ? (
            <Cpu className='h-3.5 w-3.5 text-slate-500 dark:text-muted-foreground' aria-hidden />
          ) : (
            <Gauge className='h-3.5 w-3.5 text-slate-500 dark:text-muted-foreground' aria-hidden />
          )}
          {t.kind === 'machine' ? 'Machine' : 'Shared database'}
          <span className='font-mono text-[12px] font-normal'>{t.type}</span>
        </span>
        {t.vcpu != null && (
          <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
            {t.vcpu} vCPU · {memoryWords(t.memory_mb)}
          </span>
        )}
        {e.samples > 0 && (
          <span className='text-[12px] tabular-nums text-slate-600 sm:ml-auto dark:text-slate-300'>
            p95 CPU {pct(e.cpu_p95_pct)} · p95 memory {pct(e.memory_p95_pct)} · {e.days} day
            {e.days === 1 ? '' : 's'} of figures
          </span>
        )}
      </div>
      <div className='space-y-2 px-3 py-2.5'>
        {t.note && <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>{t.note}</p>}
        {t.enough_data && !t.suggestions.length && (
          <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
            The size fits its use: nothing to suggest.
          </p>
        )}
        {t.suggestions.length > 0 && (
          <ul className='m-0 list-none space-y-2 p-0' aria-label={`Suggestions for ${t.type}`}>
            {t.suggestions.map((s) => (
              <SuggestionRow key={s.id} d={d} t={t} s={s} spot={spot} onApply={() => onApply(s)} />
            ))}
          </ul>
        )}
        {e.samples > 0 && (
          <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>{e.basis}</p>
        )}
        {t.dismissed.length > 0 && (
          <div>
            <button
              type='button'
              className='text-[11.5px] text-slate-500 underline-offset-2 hover:underline dark:text-muted-foreground'
              aria-expanded={showDismissed}
              onClick={() => setShowDismissed(!showDismissed)}
            >
              {t.dismissed.length} dismissed {showDismissed ? '· hide' : '· show'}
            </button>
            {showDismissed && (
              <ul className='m-0 mt-1 list-none space-y-1 p-0'>
                {t.dismissed.map((x) => (
                  <li key={x.id} className='flex flex-wrap items-center gap-2 text-[12px]'>
                    <span className='font-mono text-slate-700 dark:text-slate-200'>{x.id}</span>
                    <span className='text-slate-500 dark:text-muted-foreground'>
                      {x.until ? `until ${formatDateTime(x.until)}` : 'for good'}
                    </span>
                    <button
                      type='button'
                      className={ghostButton}
                      disabled={restore.isPending}
                      onClick={() => restore.mutate(x.id)}
                    >
                      <Undo2 className='h-3.5 w-3.5' aria-hidden />
                      Bring back
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function SuggestionRow({
  d,
  t,
  s,
  spot,
  onApply
}: {
  d: LocationDetail
  t: RightsizeTarget
  s: Suggestion
  spot: boolean
  onApply: () => void
}) {
  const qc = useQueryClient()
  const [dismissing, setDismissing] = useState(false)
  const dismiss = useMutation({
    mutationFn: (days: number | null) =>
      dismissSuggestion(d.id, {
        target_kind: t.kind,
        target_id: t.resource_id ?? 0,
        suggestion: s.id,
        days
      }),
    onSuccess: () => {
      toast.success('Suggestion dismissed')
      void qc.invalidateQueries({ queryKey: locationCostKeys.all() })
    },
    onError: (e) => locationToast(e, 'Could not dismiss the suggestion')
  })
  const saving = s.saving_monthly_cents
  return (
    <li className='flex flex-wrap items-start gap-x-3 gap-y-2'>
      <div className='min-w-0 flex-[1_1_320px]'>
        <p className='m-0 flex flex-wrap items-center gap-2 text-[12.5px] font-medium text-slate-900 dark:text-foreground'>
          {suggestionTitle(s)}
          {saving != null && (
            <span
              className={cn(
                'tabular-nums text-[12px] font-normal',
                saving > 0
                  ? 'text-emerald-800 dark:text-emerald-300'
                  : 'text-slate-600 dark:text-slate-300'
              )}
            >
              {saving > 0
                ? `${cents(saving)} a month less`
                : `${cents(Math.abs(saving))} a month more`}
            </span>
          )}
          {s.images === 'check' && (
            <ToneChip compact tone='warn'>
              check your images
            </ToneChip>
          )}
          {s.apply === 'replace' && (
            <ToneChip compact tone='neutral'>
              new machine
            </ToneChip>
          )}
        </p>
        <p className='m-0 mt-0.5 text-[12px] text-slate-600 dark:text-slate-300'>{s.words}</p>
        {spot && s.apply === 'replace' && s.kind !== 'graviton' && (
          <p className='m-0 mt-0.5 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            AWS cannot change a spot machine’s type, so this makes a new machine.
          </p>
        )}
      </div>
      <div className='flex flex-wrap items-center gap-1.5'>
        <button
          type='button'
          className={cn(ghostButton, 'border border-slate-200 dark:border-border')}
          onClick={onApply}
        >
          Apply…
        </button>
        {dismissing ? (
          <fieldset
            className='m-0 inline-flex items-center gap-1 border-0 p-0'
            aria-label='Dismiss for how long'
          >
            {[
              { label: '30 days', days: 30 },
              { label: '90 days', days: 90 },
              { label: 'For good', days: null }
            ].map((o) => (
              <button
                key={o.label}
                type='button'
                className={ghostButton}
                disabled={dismiss.isPending}
                onClick={() => dismiss.mutate(o.days)}
              >
                {o.label}
              </button>
            ))}
            <button
              type='button'
              className={ghostButton}
              aria-label='Keep the suggestion'
              onClick={() => setDismissing(false)}
            >
              <X className='h-3.5 w-3.5' aria-hidden />
            </button>
          </fieldset>
        ) : (
          <button type='button' className={ghostButton} onClick={() => setDismissing(true)}>
            Dismiss
          </button>
        )}
      </div>
    </li>
  )
}

// ─── Plans ────────────────────────────────────────────────────────────────────

function PanelHead({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className='flex items-center justify-between gap-2'>
      <h4 className='m-0 text-[13px] font-semibold text-slate-900 dark:text-foreground'>{title}</h4>
      <button type='button' className={ghostButton} onClick={onClose}>
        <X className='h-3.5 w-3.5' aria-hidden /> Close
      </button>
    </div>
  )
}

/** The facts every machine plan shows: apps, who is told, the window, what refuses it. */
function FrameFacts({ p, what }: { p: MachineFrame; what: string }) {
  return (
    <>
      {p.environments.length > 0 ? (
        <ul aria-label='Apps on this machine' className='m-0 flex list-none flex-wrap gap-1.5 p-0'>
          {p.environments.map((e) => (
            <li
              key={e.id}
              className='inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 py-1 text-[12px] text-slate-800 dark:border-border dark:bg-card dark:text-foreground'
            >
              {e.app} / {e.key}
              {e.production && (
                <ToneChip compact tone='warn'>
                  production
                </ToneChip>
              )}
              {e.shared && (
                <span className='text-slate-500 dark:text-muted-foreground'>on {e.shared}</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
          No apps run on this machine yet.
        </p>
      )}
      <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
        {p.notify_people === 1 ? 'One person is told' : `${p.notify_people} people are told`} before
        the {what}.{' '}
        {p.window.source === 'location'
          ? `Maintenance window: ${p.window.words ?? 'this location’s own'}.`
          : p.window.source === 'apps'
            ? 'Judged by the deploy windows of the apps on this machine.'
            : 'No window applies.'}{' '}
        {p.window.open
          ? 'It is open now.'
          : p.window.next_opening
            ? `Closed now; it opens ${formatDateTime(p.window.next_opening)}.`
            : 'Closed now.'}
      </p>
      {p.blockers.map((b) => (
        <ErrorNotice key={b.code} description={blockerWords(b)} />
      ))}
    </>
  )
}

/**
 * A machine plan's refusal in words. A closed window has no override here (a resize or a new
 * machine is never an emergency): the server's sentence names the next opening.
 */
function blockerWords(b: { code: string; message: string }) {
  const d = locationError({ response: { data: { code: b.code, error: b.message } } }, b.message)
  if (b.code === 'OUTSIDE_WINDOW' || b.code === 'WINDOW_INVALID')
    return {
      ...d,
      title: b.code === 'OUTSIDE_WINDOW' ? 'The window is closed' : 'The window cannot be read',
      hint: `${b.message} A machine change never runs outside it.`
    }
  return d
}

const moneyLine = (now: number | null, after: number | null) =>
  now != null && after != null
    ? `${cents(now)} → ${cents(after)} a month (on-demand list price)`
    : 'The price of one of the types is not known here.'

function ResizePanel({
  d,
  target,
  to,
  onClose
}: {
  d: LocationDetail
  target: TargetKind
  to: string
  onClose: () => void
}) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const plan = useQuery({
    queryKey: [...locationCostKeys.detail(d.id), 'resize', target, to],
    queryFn: () => planResize(d.id, target, to),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const go = useMutation({
    mutationFn: (p: ResizePlan) => startResize(d.id, p),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      void qc.invalidateQueries({ queryKey: locationCostKeys.all() })
      toast.success('Changing the type', {
        description:
          'The Hub waits for the machine to come back as the same machine, then checks the apps.'
      })
      onClose()
      if (id) navigate(`/hub/drivers/aws/${id}`)
    }
  })
  const p = plan.data
  return (
    <div className='space-y-3 border-t border-slate-200 bg-slate-50 px-4 py-3 dark:border-border dark:bg-muted/40'>
      <PanelHead
        title={`Change the ${target === 'machine' ? 'machine' : 'shared database'} to ${to}`}
        onClose={onClose}
      />
      {plan.isPending ? (
        <Skeleton className='h-24 w-full' />
      ) : plan.isError ? (
        <ErrorNotice
          description={locationError(plan.error, 'Could not plan the change')}
          onRetry={() => void plan.refetch()}
        />
      ) : !p ? null : (
        <>
          {p.start_only ? (
            <p className='m-0 text-[12.5px] text-slate-700 dark:text-slate-200'>
              The machine is stopped at <span className='font-mono'>{p.to_type}</span>. This only
              starts it again; the Hub checks it comes back as the same machine.
            </p>
          ) : (
            <p className='m-0 text-[12.5px] text-slate-700 dark:text-slate-200'>
              <span className='font-mono'>{p.from_type}</span> →{' '}
              <span className='font-mono'>{p.to_type}</span>. Every app on this location is
              unavailable for about {p.downtime.min_minutes}–{p.downtime.max_minutes} minutes
              {target === 'machine'
                ? ' while the machine stops, changes and starts again; the Hub checks it comes back as the same machine.'
                : ' while AWS changes the database.'}{' '}
              {moneyLine(p.monthly_cents_now, p.monthly_cents_after)}
            </p>
          )}
          <FrameFacts p={p} what='change' />
          {go.error != null && (
            <ErrorNotice description={locationError(go.error, 'Could not start the change')} />
          )}
          {!p.blockers.length && (
            <ConfirmButton
              title='Change the type now'
              confirmLabel={`Change to ${p.to_type} now?`}
              className={cn(
                ghostButton,
                'border border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40'
              )}
              armedClassName={dangerArmed}
              disabled={go.isPending}
              onConfirm={() => go.mutate(p)}
            >
              {go.isPending ? 'Starting…' : `Change to ${p.to_type}`}
            </ConfirmButton>
          )}
        </>
      )}
    </div>
  )
}

function MachinePanel({
  d,
  c,
  initialType,
  onClose
}: {
  d: LocationDetail
  c: LocationCostDetail
  initialType?: string
  onClose: () => void
}) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const current =
    c.rightsizing?.targets.find((t) => t.kind === 'machine')?.type ??
    d.plan?.input?.instance_type ??
    ''
  const [type, setType] = useState(initialType ?? current)
  const [market, setMarket] = useState<'spot' | 'on_demand'>(c.spot ? 'spot' : 'on_demand')
  const [confirm, setConfirm] = useState('')
  const plan = useQuery({
    queryKey: [...locationCostKeys.detail(d.id), 'machine', type, market],
    queryFn: () => planMachine(d.id, { instance_type: type, market }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    enabled: !!type
  })
  const go = useMutation({
    mutationFn: (p: ReplacePlan) => startMachine(d.id, p, confirm.trim()),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      void qc.invalidateQueries({ queryKey: locationCostKeys.all() })
      toast.success('Making a new machine', {
        description:
          'The Hub pins and enrols it like a new location, then applies the stacks again.'
      })
      onClose()
      if (id) navigate(`/hub/drivers/aws/${id}`)
    }
  })
  const p = plan.data
  const confirmId = `machine-${d.id}-confirm`
  return (
    <div className='space-y-3 border-t border-slate-200 bg-slate-50 px-4 py-3 dark:border-border dark:bg-muted/40'>
      <PanelHead title='A new machine for this location' onClose={onClose} />
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,260px)_auto]'>
        <Field id={`machine-${d.id}-type`} label='Instance type'>
          <SimpleSelect
            value={type}
            onChange={setType}
            options={instanceTypeOptions(type)}
            ariaLabel='Instance type'
            className='h-8 font-mono text-[13px]'
            triggerProps={{ id: `machine-${d.id}-type` }}
          />
        </Field>
        <div className='space-y-1'>
          <span
            id={`machine-${d.id}-market`}
            className='block text-[12px] font-medium text-slate-700 dark:text-foreground'
          >
            Capacity
          </span>
          <fieldset aria-labelledby={`machine-${d.id}-market`} className={segmentGroup}>
            <button
              type='button'
              aria-pressed={market === 'on_demand'}
              className={segmentButton(market === 'on_demand')}
              onClick={() => setMarket('on_demand')}
            >
              On demand
            </button>
            <button
              type='button'
              aria-pressed={market === 'spot'}
              className={segmentButton(market === 'spot')}
              onClick={() => setMarket('spot')}
            >
              Spot (non-production)
            </button>
          </fieldset>
        </div>
      </div>
      {plan.isPending && type ? (
        <Skeleton className='h-24 w-full' />
      ) : plan.isError ? (
        <ErrorNotice
          description={locationError(plan.error, 'Could not plan the new machine')}
          onRetry={() => void plan.refetch()}
        />
      ) : !p ? null : (
        <>
          <p className='m-0 text-[12.5px] text-slate-700 dark:text-slate-200'>
            {p.recovery ? 'AWS stopped the spot machine: this is the way back now. ' : ''}A new{' '}
            <span className='font-mono'>{p.to.instance_type}</span> (
            {p.to.market === 'spot' ? 'spot' : 'on demand'}) replaces{' '}
            <span className='font-mono'>{p.from.instance_type}</span> (now {p.machine_now}), with
            agent {p.agent_version}
            {p.agent_was && p.agent_was !== p.agent_version ? ` (built with ${p.agent_was})` : ''}.
            The Hub proves the new machine first — pinned and enrolled like a new location — then
            moves the location’s address to it, removes the old machine and makes sure it is gone,
            and applies every stack again, waiting for each. Apps are unavailable for about{' '}
            {p.downtime.min_minutes}–{p.downtime.max_minutes} minutes.{' '}
            {p.monthly_cents_now != null && p.monthly_cents_after != null
              ? `${cents(p.monthly_cents_now)} → about ${cents(p.monthly_cents_after)} a month.`
              : ''}
          </p>
          {p.to.market === 'spot' && <SpotPlanNote spot={p.spot ?? null} />}
          <div
            role='note'
            className='flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 dark:border-amber-800/70 dark:bg-amber-950/30'
          >
            <AlertTriangle
              className='mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-300'
              aria-hidden
            />
            <p className='m-0 text-[12px] text-amber-950 dark:text-amber-100'>
              The new machine starts empty. Anything kept only on this machine is lost: the bundled
              Redis, files on its own disk
              {p.data_lost.length
                ? `, and the databases of ${p.data_lost.map((x) => `${x.app}/${x.key}`).join(', ')}`
                : ''}
              . Databases on RDS or Neon keep their data.
              {p.shared_deployments.length
                ? ` Redeploy ${p.shared_deployments.join(', ')} from its own page afterwards.`
                : ''}
            </p>
          </div>
          <FrameFacts p={p} what='new machine' />
          {!p.blockers.length && (
            <Field
              id={confirmId}
              label={`Type the location key (${p.location.key}) to make the new machine`}
            >
              <Input
                id={confirmId}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                spellCheck={false}
                autoComplete='off'
                className='h-8 max-w-[260px] font-mono text-[13px]'
              />
            </Field>
          )}
          {go.error != null && (
            <ErrorNotice description={locationError(go.error, 'Could not start the new machine')} />
          )}
          {!p.blockers.length && (
            <ConfirmButton
              title='Make the new machine'
              confirmLabel='Replace the machine now?'
              className={cn(
                ghostButton,
                'border border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40'
              )}
              armedClassName={dangerArmed}
              disabled={go.isPending || confirm.trim() !== p.location.key}
              onConfirm={() => go.mutate(p)}
            >
              <Replace className='h-3.5 w-3.5' aria-hidden />
              {go.isPending ? 'Starting…' : 'Make the new machine'}
            </ConfirmButton>
          )}
          {c.last_machine && (
            <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              Last new machine:{' '}
              {c.last_machine.updated_at ? formatRelative(c.last_machine.updated_at) : '—'} (
              {c.last_machine.status}).
            </p>
          )}
        </>
      )}
    </div>
  )
}
