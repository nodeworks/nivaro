import { QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowRight } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn, formatDate } from '@/lib/utils'
import { hubToast } from '../hub-api'
import {
  ChoiceCombobox,
  ghostButton,
  SectionCard,
  segmentButton,
  segmentGroup,
  ToneChip
} from '../hub-parts'
import { fetchProviderTypes, providerKeys, typeIndex } from '../providers/providers-api'
import {
  BASIS_WORDS,
  type BudgetAlerts,
  CONFIDENCE_WORDS,
  type CostAnomaly,
  type CostForecast,
  cents,
  checkAnomaliesNow,
  costKeys,
  decideAnomaly,
  type ForecastFigures,
  type ForecastRow,
  fetchAnomalies,
  fetchBudget,
  fetchForecast,
  fetchSentAlerts
} from './cost-api'

/**
 * Cost watch (idea 16): the month-end forecast (billed where providers report, the Hub's estimate
 * after it), unusual costs with Dismiss / Snooze, the budget's alert choices and the app page's
 * cost card. Owners see their own apps; administrators everything (the server decides).
 */

export const useForecast = (appId: number | null) =>
  useQuery({ queryKey: costKeys.forecast(appId), queryFn: () => fetchForecast(appId) })

const pct = (n: number | null | undefined) => (n == null ? null : `${n}%`)

/** "Billed + estimate · high confidence" as two quiet chips with their explanations. */
export function BasisChips({
  f,
  compact
}: {
  f: Pick<ForecastFigures, 'basis' | 'confidence'>
  compact?: boolean
}) {
  return (
    <span className='inline-flex flex-wrap items-center gap-1'>
      <ToneChip tone='neutral' compact={compact} tip={BASIS_WORDS[f.basis].hint}>
        {BASIS_WORDS[f.basis].label}
      </ToneChip>
      <ToneChip
        tone={f.confidence === 'low' ? 'warn' : 'neutral'}
        compact={compact}
        tip={CONFIDENCE_WORDS[f.confidence]}
      >
        {f.confidence === 'high' ? 'Sure' : f.confidence === 'medium' ? 'Fairly sure' : 'Rough'}
      </ToneChip>
    </span>
  )
}

function Cell({ label, value, sub }: { label: string; value: string; sub?: string | null }) {
  return (
    <div className='min-w-0 bg-white px-4 py-3 dark:bg-card'>
      <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>{label}</p>
      <p className='m-0 mt-0.5 text-[17px] font-semibold tabular-nums text-slate-900 dark:text-foreground'>
        {value}
      </p>
      {sub && <p className='m-0 mt-0.5 text-[11.5px] text-slate-600 dark:text-slate-300'>{sub}</p>}
    </div>
  )
}

type Dimension = 'app' | 'environment' | 'department' | 'provider' | 'connection'

const DIMENSIONS: Array<{ key: Dimension; label: string }> = [
  { key: 'app', label: 'App' },
  { key: 'environment', label: 'Environment' },
  { key: 'department', label: 'Department' },
  { key: 'provider', label: 'Provider' },
  { key: 'connection', label: 'Account' }
]

const rowsOf = (f: CostForecast, d: Dimension): ForecastRow[] =>
  d === 'app'
    ? f.byApp
    : d === 'environment'
      ? f.byEnvironment
      : d === 'department'
        ? f.byDepartment
        : d === 'provider'
          ? f.byProvider
          : f.byConnection

const SHOW = 8

/** Costs → Now: the month-end forecast with its basis and how sure it is, by any dimension. */
export function ForecastCard({ appId }: { appId: number | null }) {
  const f = useForecast(appId)
  const [dim, setDim] = useState<Dimension>(appId != null ? 'environment' : 'app')
  const [all, setAll] = useState(false)
  const types = useQuery({ queryKey: providerKeys.types(), queryFn: fetchProviderTypes })
  const idx = typeIndex(types.data)
  if (f.isPending) return <Skeleton className='h-40 w-full' />
  if (f.isError)
    return <QueryErrorState error={f.error} what='the forecast' onRetry={() => void f.refetch()} />
  const d = f.data
  const t = d.totals
  const rows = rowsOf(d, dim).filter((r) => r.forecastCents || r.monthToDateCents || r.budgetCents)
  const shown = all ? rows : rows.slice(0, SHOW)
  const label = (r: ForecastRow) =>
    dim === 'provider'
      ? r.key === 'hub-stack'
        ? 'Hub hosting'
        : idx.providerLabel(r.key)
      : r.label
  const through = d.billedThrough ? formatDate(d.billedThrough) : null
  return (
    <SectionCard
      title='Month-end forecast'
      description={`${d.elapsedPct}% of the month gone, ${d.daysLeft} day${d.daysLeft === 1 ? '' : 's'} left. Billed where the providers report${through ? ` (through ${through})` : ''}, the Hub’s estimate after that, and what runs now for the rest of the month.`}
    >
      <div className='grid grid-cols-2 gap-px overflow-hidden border-b border-slate-200 bg-slate-200 lg:grid-cols-4 dark:border-border dark:bg-border'>
        <Cell
          label='Billed so far'
          value={cents(t.billedCents, d.currency)}
          sub={through ? `Through ${through}` : 'No bill reported yet'}
        />
        <Cell
          label='Estimated since'
          value={cents(t.estimatedCents, d.currency)}
          sub='Days the providers have not billed yet'
        />
        <Cell
          label='Rest of the month'
          value={cents(t.restCents, d.currency)}
          sub={
            !d.fresh
              ? 'Not sampled lately: counts nothing'
              : d.notProjectedCents
                ? `What runs now. ${cents(d.notProjectedCents, d.currency)} billed with nothing running behind it is not repeated`
                : 'If what runs now keeps running'
          }
        />
        <div className='min-w-0 bg-white px-4 py-3 dark:bg-card'>
          <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            Forecast, month end
          </p>
          <p className='m-0 mt-0.5 text-[17px] font-semibold tabular-nums text-slate-900 dark:text-foreground'>
            {cents(t.forecastCents, d.currency)}
          </p>
          <div className='mt-1'>
            <BasisChips f={t} compact />
          </div>
        </div>
      </div>
      <div className='flex flex-wrap items-center justify-between gap-2 px-4 pt-3'>
        <fieldset className={segmentGroup} aria-label='Forecast by'>
          {DIMENSIONS.filter(
            (x) =>
              (appId == null || x.key !== 'app') &&
              // Accounts are named to Hub administrators only (the server leaves them out).
              (x.key !== 'connection' || d.byConnection.length > 0)
          ).map((x) => (
            <button
              key={x.key}
              type='button'
              aria-pressed={dim === x.key}
              className={segmentButton(dim === x.key)}
              onClick={() => {
                setDim(x.key)
                setAll(false)
              }}
            >
              {x.label}
            </button>
          ))}
        </fieldset>
        {d.otherCurrencyRows > 0 && (
          <span className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            {d.otherCurrencyRows} billed row{d.otherCurrencyRows === 1 ? '' : 's'} in another
            currency left out
          </span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className='m-0 px-4 py-3 text-[12px] text-slate-500 dark:text-muted-foreground'>
          Nothing priced or billed this month yet.
        </p>
      ) : (
        <ul className='m-0 mt-2 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
          <li
            aria-hidden
            className={cn(
              LINE_GRID,
              'hidden py-1.5 text-[11.5px] font-medium text-slate-500 sm:grid dark:text-muted-foreground'
            )}
          >
            <span>{DIMENSIONS.find((x) => x.key === dim)?.label}</span>
            <span>Based on</span>
            <span className='text-right'>So far</span>
            <span className='text-right'>Month end</span>
          </li>
          {shown.map((r) => (
            <ForecastLine key={r.key} r={r} label={label(r)} currency={d.currency} />
          ))}
        </ul>
      )}
      {rows.length > SHOW && (
        <div className='border-t border-slate-100 px-4 py-2 dark:border-border'>
          <button
            type='button'
            className={cn(ghostButton, 'h-7')}
            onClick={() => setAll((v) => !v)}
          >
            {all ? 'Show fewer' : `Show all ${rows.length}`}
          </button>
        </div>
      )}
    </SectionCard>
  )
}

const LINE_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 sm:grid-cols-[minmax(0,1fr)_11rem_7.5rem_8.5rem]'

function ForecastLine({ r, label, currency }: { r: ForecastRow; label: string; currency: string }) {
  const budget = r.budgetCents ?? 0
  const p = budget > 0 ? (r.forecastCents / budget) * 100 : null
  const tone = p == null ? null : p >= 100 ? 'over' : p >= 80 ? 'near' : 'ok'
  return (
    <li className={cn(LINE_GRID, 'py-2 text-[12.5px]')}>
      <span className='min-w-0 truncate font-medium text-slate-900 dark:text-foreground'>
        {label}
      </span>
      <span className='justify-self-end sm:justify-self-start'>
        <BasisChips f={r} compact />
      </span>
      <span className='tabular-nums text-slate-600 dark:text-slate-300 sm:text-right'>
        <span className='text-slate-500 sm:hidden dark:text-muted-foreground'>So far </span>
        {cents(r.monthToDateCents, currency)}
      </span>
      <span className='text-right tabular-nums text-slate-900 dark:text-foreground'>
        <span className='text-slate-500 sm:hidden dark:text-muted-foreground'>Month end </span>
        {cents(r.forecastCents, currency)}
        {tone && (
          <span
            className={cn(
              'block text-[11px]',
              tone === 'over'
                ? 'text-red-700 dark:text-red-300'
                : tone === 'near'
                  ? 'text-amber-800 dark:text-amber-300'
                  : 'text-slate-500 dark:text-muted-foreground'
            )}
          >
            {Math.round(p ?? 0)}% of {cents(budget, currency)}
          </span>
        )}
      </span>
    </li>
  )
}

// ─── Unusual costs ───────────────────────────────────────────────────────────

const STATUS_WORDS: Record<CostAnomaly['status'], string> = {
  open: 'Open',
  dismissed: 'Dismissed',
  snoozed: 'Snoozed',
  ended: 'Back to normal'
}

const SNOOZE_DAYS = [
  { value: '3', label: '3 days' },
  { value: '7', label: 'A week' },
  { value: '14', label: 'Two weeks' },
  { value: '30', label: 'A month' },
  { value: '90', label: 'Three months' }
]

type View = 'active' | 'dismissed' | 'all'

/** Costs → Now: unusual costs, each with its explanation and Dismiss / Snooze with a note. */
export function AnomaliesCard({ appId, isAdmin }: { appId: number | null; isAdmin: boolean }) {
  const qc = useQueryClient()
  const [view, setView] = useState<View>('active')
  const list = useQuery({
    queryKey: costKeys.anomalies(appId, view),
    queryFn: () => fetchAnomalies(appId, view)
  })
  const check = useMutation({
    mutationFn: checkAnomaliesNow,
    onSuccess: (r) => {
      toast.success(
        r.flagged
          ? `${r.flagged} new unusual cost${r.flagged === 1 ? '' : 's'} on ${formatDate(r.day)}`
          : `Nothing unusual on ${formatDate(r.day)}`
      )
      void qc.invalidateQueries({ queryKey: ['hub-costs', 'anomalies'] })
    },
    onError: (err) => hubToast(err, 'Could not check the costs')
  })
  const views: Array<{ key: View; label: string }> = [
    { key: 'active', label: 'Needs a look' },
    { key: 'dismissed', label: 'Dismissed' },
    { key: 'all', label: 'All' }
  ]
  return (
    <section id='anomalies' className='scroll-mt-4'>
      <SectionCard
        title='Unusual costs'
        description='Checked every morning: a day that cost at least $5 and half again more than usual, or spend that is new. Dismiss what you expected; snooze what will stay high for a while.'
        actions={
          <>
            <fieldset className={segmentGroup} aria-label='Which unusual costs'>
              {views.map((v) => (
                <button
                  key={v.key}
                  type='button'
                  aria-pressed={view === v.key}
                  className={segmentButton(view === v.key)}
                  onClick={() => setView(v.key)}
                >
                  {v.label}
                </button>
              ))}
            </fieldset>
            {isAdmin && (
              <button
                type='button'
                className={ghostButton}
                disabled={check.isPending}
                onClick={() => check.mutate()}
              >
                {check.isPending ? 'Checking…' : 'Check now'}
              </button>
            )}
          </>
        }
      >
        {list.isPending ? (
          <Skeleton className='m-4 h-12' />
        ) : list.isError ? (
          <div className='p-4'>
            <QueryErrorState
              error={list.error}
              what='the unusual costs'
              onRetry={() => void list.refetch()}
            />
          </div>
        ) : list.data.length === 0 ? (
          <p className='m-0 px-4 py-3 text-[12px] text-slate-500 dark:text-muted-foreground'>
            {view === 'active'
              ? 'Nothing unusual. Each morning the Hub compares yesterday with the week before and the same weekday.'
              : 'None.'}
          </p>
        ) : (
          <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
            {list.data.map((a) => (
              <AnomalyRow key={a.id} a={a} isAdmin={isAdmin} />
            ))}
          </ul>
        )}
      </SectionCard>
    </section>
  )
}

/** App owners snooze at most two weeks (their snooze quiets the administrators' notices too). */
const OWNER_MAX_SNOOZE_DAYS = 14

function AnomalyRow({ a, isAdmin }: { a: CostAnomaly; isAdmin: boolean }) {
  const qc = useQueryClient()
  const id = useId()
  const [mode, setMode] = useState<'dismiss' | 'snooze' | null>(null)
  const [note, setNote] = useState('')
  const [days, setDays] = useState('7')
  const decide = useMutation({
    mutationFn: (action: 'dismiss' | 'snooze' | 'reopen') =>
      decideAnomaly(
        a.id,
        action,
        action === 'snooze' ? { note, days: Number(days) } : note ? { note } : {}
      ),
    onSuccess: (_r, action) => {
      toast.success(
        action === 'dismiss' ? 'Dismissed' : action === 'snooze' ? 'Snoozed' : 'Reopened'
      )
      setMode(null)
      setNote('')
      void qc.invalidateQueries({ queryKey: ['hub-costs', 'anomalies'] })
    },
    onError: (err) => hubToast(err, 'Could not save that')
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (mode && note.trim()) decide.mutate(mode)
  }
  const decided =
    a.status === 'snoozed' && a.snoozed_until
      ? `Snoozed until ${formatDate(a.snoozed_until)}`
      : a.status !== 'open'
        ? STATUS_WORDS[a.status]
        : null
  return (
    <li className='space-y-1.5 px-4 py-3'>
      <div className='flex flex-wrap items-start justify-between gap-x-3 gap-y-1'>
        <p className='m-0 min-w-0 flex-[1_1_320px] text-[12.5px] leading-snug text-slate-900 dark:text-foreground'>
          {a.explanation}
        </p>
        <div className='flex shrink-0 items-center gap-1'>
          {a.status === 'open' || a.status === 'snoozed' ? (
            <>
              {a.status === 'open' && (
                <button
                  type='button'
                  className={cn(ghostButton, 'h-7')}
                  aria-expanded={mode === 'dismiss'}
                  onClick={() => setMode(mode === 'dismiss' ? null : 'dismiss')}
                >
                  Dismiss
                </button>
              )}
              <button
                type='button'
                className={cn(ghostButton, 'h-7')}
                aria-expanded={mode === 'snooze'}
                onClick={() => setMode(mode === 'snooze' ? null : 'snooze')}
              >
                {a.status === 'snoozed' ? 'Snooze longer' : 'Snooze'}
              </button>
              {a.status === 'snoozed' && (
                <button
                  type='button'
                  className={cn(ghostButton, 'h-7')}
                  disabled={decide.isPending}
                  onClick={() => decide.mutate('reopen')}
                >
                  Reopen
                </button>
              )}
            </>
          ) : (
            <button
              type='button'
              className={cn(ghostButton, 'h-7')}
              disabled={decide.isPending}
              onClick={() => decide.mutate('reopen')}
            >
              Reopen
            </button>
          )}
        </div>
      </div>
      <p className='m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
        <ToneChip tone={a.status === 'open' ? 'warn' : 'neutral'} compact>
          {a.kind === 'new_spend' ? 'New spend' : 'Spike'}
        </ToneChip>
        <span>
          {a.basis === 'billed'
            ? 'From the bill'
            : a.basis === 'mixed'
              ? 'Bill + estimate'
              : 'From the estimate'}
        </span>
        <span aria-hidden>·</span>
        <span>{formatDate(a.day)}</span>
        {decided && (
          <>
            <span aria-hidden>·</span>
            <span>{decided}</span>
          </>
        )}
        {a.note && (
          <>
            <span aria-hidden>·</span>
            <span className='italic'>“{a.note}”</span>
          </>
        )}
      </p>
      {mode && (
        <form
          onSubmit={submit}
          className='flex flex-wrap items-end gap-2 rounded-md bg-slate-50 p-2 dark:bg-muted/40'
        >
          <label className='min-w-0 flex-[1_1_220px] space-y-0.5' htmlFor={`${id}-note`}>
            <span className='block text-[11px] text-slate-600 dark:text-slate-300'>
              Why {mode === 'dismiss' ? 'it is expected' : 'snooze it'} (kept with the cost)
            </span>
            <Input
              id={`${id}-note`}
              value={note}
              maxLength={500}
              autoFocus
              onChange={(e) => setNote(e.target.value)}
              placeholder={
                mode === 'dismiss' ? 'Storage migration this week' : 'Load test until the 30th'
              }
              className='h-8 text-[12.5px]'
            />
          </label>
          {mode === 'snooze' && (
            <div className='w-36 space-y-0.5'>
              <label
                htmlFor={`${id}-days`}
                className='block text-[11px] text-slate-600 dark:text-slate-300'
              >
                For
              </label>
              <ChoiceCombobox
                id={`${id}-days`}
                value={days}
                onChange={setDays}
                options={
                  isAdmin
                    ? SNOOZE_DAYS
                    : SNOOZE_DAYS.filter((o) => Number(o.value) <= OWNER_MAX_SNOOZE_DAYS)
                }
              />
            </div>
          )}
          <button
            type='submit'
            className='inline-flex h-8 items-center rounded-md bg-nvr-cyan px-3 text-[12px] font-medium text-white hover:bg-nvr-cyan/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 disabled:opacity-50'
            disabled={!note.trim() || decide.isPending}
          >
            {decide.isPending ? 'Saving…' : mode === 'dismiss' ? 'Dismiss' : 'Snooze'}
          </button>
          <button type='button' className={ghostButton} onClick={() => setMode(null)}>
            Cancel
          </button>
        </form>
      )}
    </li>
  )
}

// ─── Budget alerts ───────────────────────────────────────────────────────────

const ALERT_CHOICES: Array<{ key: BudgetAlerts; label: string }> = [
  { key: 'forecast', label: 'Forecast' },
  { key: 'actual', label: 'Spent' },
  { key: 'both', label: 'Both' },
  { key: 'off', label: 'Off' }
]

/** "80, 100, 120" → [80, 100, 120]; null = not a valid list (1–4 whole %, 10–500, once each). */
export function parseThresholdText(text: string): number[] | null {
  const parts = text
    .split(/[,\s%]+/)
    .map((x) => x.trim())
    .filter(Boolean)
  if (!parts.length || parts.length > 4) return null
  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isInteger(n) || n < 10 || n > 500)) return null
  if (new Set(nums).size !== nums.length) return null
  return [...nums].sort((a, b) => a - b)
}

export interface AlertChoice {
  alerts: BudgetAlerts
  thresholdsText: string
  pageOnTop: boolean
}

/** The budget editor's alert choices: what alerts, at which percentages, page at the top. */
export function BudgetAlertFields({
  value,
  onChange
}: {
  value: AlertChoice
  onChange: (v: AlertChoice) => void
}) {
  const id = useId()
  const parsed = parseThresholdText(value.thresholdsText)
  const top = parsed ? parsed[parsed.length - 1] : null
  const off = value.alerts === 'off'
  return (
    <div className='flex flex-wrap items-end gap-x-4 gap-y-2'>
      <div className='space-y-0.5'>
        <span id={`${id}-a`} className='block text-[11px] text-slate-600 dark:text-slate-300'>
          Tell people when
        </span>
        <fieldset className={segmentGroup} aria-labelledby={`${id}-a`}>
          {ALERT_CHOICES.map((c) => (
            <button
              key={c.key}
              type='button'
              aria-pressed={value.alerts === c.key}
              className={segmentButton(value.alerts === c.key)}
              onClick={() => onChange({ ...value, alerts: c.key })}
            >
              {c.label}
            </button>
          ))}
        </fieldset>
      </div>
      <label className='space-y-0.5' htmlFor={`${id}-t`}>
        <span className='block text-[11px] text-slate-600 dark:text-slate-300'>
          At (% of the budget)
        </span>
        <Input
          id={`${id}-t`}
          value={value.thresholdsText}
          disabled={off}
          onChange={(e) => onChange({ ...value, thresholdsText: e.target.value })}
          placeholder='80, 100'
          aria-invalid={(!off && !parsed) || undefined}
          className='h-7 w-32 text-[12px] tabular-nums'
        />
      </label>
      <label
        htmlFor={`${id}-p`}
        className={cn(
          'flex h-7 items-center gap-2 text-[11.5px] text-slate-700 dark:text-slate-300',
          off && 'opacity-60'
        )}
      >
        <Switch
          id={`${id}-p`}
          checked={value.pageOnTop}
          disabled={off}
          onCheckedChange={(v) => onChange({ ...value, pageOnTop: v === true })}
          className='h-5 w-9 [&>span]:h-4 [&>span]:w-4 [&>span]:data-[state=checked]:translate-x-4'
        />
        Page on-call at {top ? `${top}%` : 'the top'}
      </label>
    </div>
  )
}

/** "Sent this month: forecast 80 %, 100 % (paged)" — what this budget already told people. */
export function SentAlertsLine({ appId }: { appId: number }) {
  const sent = useQuery({
    queryKey: costKeys.alerts(appId),
    queryFn: () => fetchSentAlerts(appId),
    retry: false
  })
  const rows = (sent.data ?? []).filter((r) => r.app_id === appId)
  if (!rows.length) return null
  const words = (['forecast', 'actual'] as const)
    .map((k) => {
      const list = rows.filter((r) => r.kind === k).sort((x, y) => x.pct - y.pct)
      if (!list.length) return null
      return `${k === 'forecast' ? 'forecast' : 'spent'} ${list.map((r) => `${r.pct}%${r.paged ? ' (paged)' : ''}`).join(', ')}`
    })
    .filter(Boolean)
  return (
    <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
      Sent this month: {words.join('; ')}. Each threshold tells people once a month.
    </p>
  )
}

// ─── The app page's card ─────────────────────────────────────────────────────

/** The app page: this month's forecast against the budget and its open unusual costs. */
export function AppCostCard({ appId }: { appId: number }) {
  const f = useForecast(appId)
  const budget = useQuery({ queryKey: costKeys.budget(appId), queryFn: () => fetchBudget(appId) })
  const open = useQuery({
    queryKey: costKeys.anomalies(appId, 'active'),
    queryFn: () => fetchAnomalies(appId)
  })
  if (f.isError || (f.data && !f.data.totals.forecastCents && !budget.data?.monthly_cents))
    return null
  const d = f.data
  const row = d?.byApp.find((r) => r.key === String(appId))
  const forecast = row?.forecastCents ?? d?.totals.forecastCents ?? 0
  const b = budget.data?.monthly_cents ?? 0
  const p = b > 0 ? (forecast / b) * 100 : null
  const tone = p == null ? 'ok' : p >= 100 ? 'over' : p >= 80 ? 'near' : 'ok'
  const unusual = (open.data ?? []).filter((a) => a.status === 'open')
  return (
    <SectionCard
      title='Costs this month'
      actions={
        <Link to={`/hub/costs?app=${appId}`} className={ghostButton}>
          Open costs <ArrowRight className='h-3.5 w-3.5' aria-hidden />
        </Link>
      }
    >
      {!d ? (
        <Skeleton className='m-4 h-10' />
      ) : (
        <div className='space-y-2 px-4 py-3'>
          <div className='flex flex-wrap items-baseline gap-x-3 gap-y-1'>
            <span className='text-[17px] font-semibold tabular-nums text-slate-900 dark:text-foreground'>
              {cents(forecast, d.currency)}
            </span>
            <span className='text-[12px] text-slate-600 dark:text-slate-300'>
              forecast for month end · {cents(row?.monthToDateCents ?? 0, d.currency)} so far
            </span>
            {row && <BasisChips f={row} compact />}
          </div>
          {p != null && (
            <div>
              <div
                className='h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-muted'
                aria-hidden
              >
                <span
                  className={cn(
                    'block h-full rounded-full',
                    tone === 'over'
                      ? 'bg-red-600 dark:bg-red-500'
                      : tone === 'near'
                        ? 'bg-amber-500 dark:bg-amber-400'
                        : 'bg-slate-500 dark:bg-slate-400'
                  )}
                  style={{ width: `${Math.min(100, Math.max(2, p))}%` }}
                />
              </div>
              <p
                className={cn(
                  'm-0 mt-1 text-[11.5px] tabular-nums',
                  tone === 'over'
                    ? 'text-red-700 dark:text-red-300'
                    : tone === 'near'
                      ? 'text-amber-800 dark:text-amber-300'
                      : 'text-slate-600 dark:text-slate-300'
                )}
              >
                {pct(Math.round(p))} of a {cents(b, d.currency)} budget
                {tone === 'over' ? ' · over budget' : tone === 'near' ? ' · near the budget' : ''}
              </p>
            </div>
          )}
          {unusual.length > 0 && (
            <div className='rounded-md bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200'>
              <p className='m-0 font-medium'>
                {unusual.length} unusual cost{unusual.length === 1 ? '' : 's'}
              </p>
              <p className='m-0 mt-0.5'>{unusual[0].explanation}</p>
            </div>
          )}
        </div>
      )}
    </SectionCard>
  )
}
