import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Power, RefreshCw, X } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn, formatDateTime, formatRelative } from '@/lib/utils'
import { DAY_LETTERS } from '../changes/changes-api'
import { RangeRow, ZonePicker } from '../changes/DeployWindowsCard'
import { dangerArmed, Field, ghostButton, SectionCard, ToneChip } from '../hub-parts'
import { viewerTimeZone } from '../releases/releases-api'
import {
  checkHost,
  type LocationDetail,
  type LocationUpkeep,
  locationError,
  locationKeys,
  locationPath,
  locationToast,
  planReboot,
  type RebootPlan,
  saveUpkeep,
  startReboot,
  type UpkeepRange,
  type UpkeepWindow
} from './locations-api'

/**
 * Machine updates on an AWS deploy location (Hub agent 0.2.8): the box installs security updates
 * by itself; a kernel update waits for a reboot. This card says whether one is needed and since
 * when, keeps the location's maintenance window and automatic reboot switch, and plans a reboot.
 */

/** "7 AM", "5:30 PM", "midnight": the server's rangeWords (releases/weekly.ts) reads the same. */
function time(hhmm: string): string {
  if (hhmm === '24:00' || hhmm === '00:00') return 'midnight'
  const [h, m] = hhmm.split(':').map(Number)
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${m ? `${h12}:${String(m).padStart(2, '0')}` : h12} ${h < 12 ? 'AM' : 'PM'}`
}

/** "Sun 02:00–04:00, Sat 01:00–03:00 (America/New_York)". */
export function windowWords(w: UpkeepWindow): string {
  const ranges = w.ranges.map((r) => {
    const days = [...r.days].sort((a, b) => a - b)
    const names =
      days.length === 7
        ? 'Every day'
        : days.join() === '1,2,3,4,5'
          ? 'Weekdays'
          : days.join() === '6,7'
            ? 'Weekends'
            : days.map((d) => DAY_LETTERS[d - 1]).join(', ')
    return `${names} ${time(r.from)}–${time(r.to)}`
  })
  return `${ranges.join(', ')} (${w.time_zone})`
}

type HostLine = {
  tone: 'ok' | 'warn' | 'neutral' | 'live'
  chip: string
  text: string
}

/** What the card leads with: needed or not, since when, which kernel. */
export function hostLine(u: LocationUpkeep | null): HostLine {
  const h = u?.host ?? null
  if (!u?.host_checked_at)
    return {
      tone: 'neutral',
      chip: 'Not checked yet',
      text: 'Check the machine to see its status.'
    }
  if (!h)
    return {
      tone: 'neutral',
      chip: 'Not available',
      text: 'This machine was built before the Hub could reboot machines: it reports no status. Replace the location to get reboots.'
    }
  if (h.reboot_requested_at)
    return { tone: 'live', chip: 'Reboot asked for', text: 'The machine should restart shortly.' }
  if (u.reboot_needed_since)
    return {
      tone: 'warn',
      chip: 'Reboot needed',
      text: `Since ${formatDateTime(u.reboot_needed_since)}${
        h.installed_kernel && h.installed_kernel !== h.running_kernel
          ? ` · kernel ${h.running_kernel} → ${h.installed_kernel}`
          : ''
      }`
    }
  if (h.state === 'ok' && h.reboot_required === false)
    return { tone: 'ok', chip: 'Up to date', text: `Running kernel ${h.running_kernel}` }
  if (h.state === 'pending')
    return {
      tone: 'neutral',
      chip: 'Waiting for the machine',
      text: 'It reports its status a few minutes after it starts.'
    }
  return {
    tone: 'neutral',
    chip: 'Not known',
    text:
      h.state === 'stale'
        ? 'The machine has not reported for a while.'
        : 'The machine’s status could not be read.'
  }
}

export function MachineUpdatesCard({ d }: { d: LocationDetail }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [panel, setPanel] = useState<'reboot' | 'schedule' | null>(null)
  const u = d.upkeep
  const refresh = () => void qc.invalidateQueries({ queryKey: locationKeys.all() })
  const check = useMutation({
    mutationFn: () => checkHost(d.id),
    onSuccess: refresh,
    onError: (e) => locationToast(e, 'Could not ask the machine')
  })
  const line = hostLine(u)
  return (
    <SectionCard
      title='Machine updates'
      description='Security updates install by themselves every day. A kernel update needs a reboot to take effect.'
    >
      <div className='space-y-3 px-4 py-3'>
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1.5'>
          <ToneChip tone={line.tone} icon={line.tone === 'warn' ? Power : undefined}>
            {line.chip}
          </ToneChip>
          <span className='min-w-0 text-[12.5px] text-slate-700 dark:text-slate-200'>
            {line.text}
          </span>
        </div>
        <dl className='m-0 grid grid-cols-1 gap-px overflow-hidden rounded-md border border-slate-200 bg-slate-200 sm:grid-cols-3 dark:border-border dark:bg-border'>
          <Fact label='Maintenance window'>
            {u?.window_invalid
              ? 'Cannot be read — set it again'
              : u?.window
                ? windowWords(u.window)
                : 'None — a reboot follows each app’s deploy windows'}
          </Fact>
          <Fact label='Automatic reboot'>{u?.auto_reboot ? 'On, inside the window' : 'Off'}</Fact>
          <Fact label='Last checked'>
            {u?.host_checked_at ? formatRelative(u.host_checked_at) : 'Never'}
          </Fact>
        </dl>
        <div className='flex flex-wrap items-center gap-2'>
          <button
            type='button'
            className={cn(ghostButton, 'border border-slate-200 dark:border-border')}
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', check.isPending && 'animate-spin')}
              aria-hidden
            />
            {check.isPending ? 'Asking…' : 'Check now'}
          </button>
          <button
            type='button'
            aria-pressed={panel === 'reboot'}
            className={cn(ghostButton, 'border border-slate-200 dark:border-border')}
            onClick={() => setPanel(panel === 'reboot' ? null : 'reboot')}
          >
            <Power className='h-3.5 w-3.5' aria-hidden />
            Reboot…
          </button>
          <button
            type='button'
            aria-pressed={panel === 'schedule'}
            className={ghostButton}
            onClick={() => setPanel(panel === 'schedule' ? null : 'schedule')}
          >
            Change window
          </button>
        </div>
      </div>
      {panel === 'schedule' && <ScheduleForm d={d} upkeep={u} onDone={() => setPanel(null)} />}
      {panel === 'reboot' && (
        <RebootPanel
          d={d}
          onClose={() => setPanel(null)}
          onStarted={(id) => navigate(locationPath(id, d.provider))}
        />
      )}
    </SectionCard>
  )
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className='min-w-0 bg-white px-3 py-2.5 dark:bg-card'>
      <dt className='text-[11px] text-slate-500 dark:text-muted-foreground'>{label}</dt>
      <dd className='m-0 mt-0.5 text-[12.5px] text-slate-900 dark:text-foreground'>{children}</dd>
    </div>
  )
}

const DEFAULT_RANGE: UpkeepRange = { days: [7], from: '02:00', to: '04:00' }

function ScheduleForm({
  d,
  upkeep,
  onDone
}: {
  d: LocationDetail
  upkeep: LocationUpkeep | null
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [hasWindow, setHasWindow] = useState(!!upkeep?.window)
  const [ranges, setRanges] = useState<UpkeepRange[]>(upkeep?.window?.ranges ?? [DEFAULT_RANGE])
  const [tz, setTz] = useState(upkeep?.window?.time_zone ?? viewerTimeZone())
  const [auto, setAuto] = useState(upkeep?.auto_reboot ?? false)
  const save = useMutation({
    mutationFn: () =>
      saveUpkeep(d.id, {
        auto_reboot: hasWindow && auto,
        window: hasWindow ? { ranges, time_zone: tz } : null
      }),
    onSuccess: () => {
      toast.success('Maintenance window saved')
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      onDone()
    }
  })
  const rangesOk = ranges.every((r) => r.days.length > 0 && r.from && r.to && r.from !== r.to)
  return (
    <div className='space-y-3 border-t border-slate-200 bg-slate-50 px-4 py-3 dark:border-border dark:bg-muted/40'>
      <div className='flex items-center gap-2'>
        <Switch id={`upkeep-${d.id}-window`} checked={hasWindow} onCheckedChange={setHasWindow} />
        <label
          htmlFor={`upkeep-${d.id}-window`}
          className='text-[12.5px] text-slate-800 dark:text-foreground'
        >
          This location has its own maintenance window
        </label>
      </div>
      {hasWindow ? (
        <div className='grid gap-3 sm:grid-cols-[1fr_260px]'>
          <div className='space-y-2'>
            <span className='block text-[12px] font-medium text-slate-700 dark:text-foreground'>
              Reboots may run
            </span>
            {ranges.map((r, i) => (
              <RangeRow
                // biome-ignore lint/suspicious/noArrayIndexKey: ranges have no id of their own
                key={i}
                r={r}
                idPrefix={`upkeep-${d.id}-range-${i}`}
                onChange={(next) => setRanges(ranges.map((x, j) => (j === i ? next : x)))}
                onRemove={
                  ranges.length > 1 ? () => setRanges(ranges.filter((_, j) => j !== i)) : undefined
                }
              />
            ))}
            <button
              type='button'
              className={ghostButton}
              onClick={() => setRanges([...ranges, { days: [6], from: '02:00', to: '04:00' }])}
            >
              <Plus className='h-3.5 w-3.5' aria-hidden /> Add a range
            </button>
          </div>
          <Field
            id={`upkeep-${d.id}-zone`}
            label='Time zone'
            hint='Read on this zone’s clock, daylight saving included.'
          >
            <ZonePicker id={`upkeep-${d.id}-zone`} value={tz} onChange={setTz} />
          </Field>
        </div>
      ) : (
        <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
          Without one, a reboot is judged by the deploy windows of every app on the machine, and
          nothing reboots by itself.
        </p>
      )}
      <div className='flex items-start gap-2'>
        <Switch
          id={`upkeep-${d.id}-auto`}
          checked={hasWindow && auto}
          disabled={!hasWindow}
          onCheckedChange={setAuto}
        />
        <label htmlFor={`upkeep-${d.id}-auto`} className='min-w-0 text-[12.5px]'>
          <span className='block text-slate-800 dark:text-foreground'>Reboot by itself</span>
          <span className='block text-[12px] text-slate-500 dark:text-muted-foreground'>
            Inside the window, when the machine needs it, at most once every 6 hours. Never during a
            freeze or an open incident on an app here.
          </span>
        </label>
      </div>
      {save.error != null && (
        <ErrorNotice description={locationError(save.error, 'Could not save the window')} />
      )}
      <div className='flex gap-2'>
        <Button
          size='sm'
          className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          disabled={(hasWindow && !rangesOk) || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        <Button size='sm' variant='ghost' className='h-8' onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

export function RebootPanel({
  d,
  onClose,
  onStarted
}: {
  d: LocationDetail
  onClose: () => void
  onStarted: (id: number) => void
}) {
  const qc = useQueryClient()
  const [reason, setReason] = useState('')
  const plan = useQuery({
    queryKey: [...locationKeys.detail(d.id), 'reboot-plan'],
    queryFn: () => planReboot(d.id),
    retry: false,
    staleTime: 0,
    gcTime: 0
  })
  const go = useMutation({
    mutationFn: (p: RebootPlan) =>
      startReboot(d.id, p.plan_hash, p.needs_reason ? reason.trim() : null),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: locationKeys.all() })
      toast.success('Rebooting the machine', {
        description: 'The Hub waits for it to come back as the same machine, then checks the apps.'
      })
      onClose()
      if (id) onStarted(id)
    }
  })
  const p = plan.data
  const reasonOk = reason.trim().length >= 10 && reason.trim().length <= 500
  const blocked = !!p?.blockers.length
  const reasonId = `reboot-${d.id}-reason`
  return (
    <div className='space-y-3 border-t border-slate-200 px-4 py-3 dark:border-border'>
      <div className='flex items-center justify-between gap-2'>
        <h4 className='m-0 text-[13px] font-semibold text-slate-900 dark:text-foreground'>
          Reboot the machine
        </h4>
        <button type='button' className={ghostButton} onClick={onClose}>
          <X className='h-3.5 w-3.5' aria-hidden /> Close
        </button>
      </div>
      {plan.isPending ? (
        <Skeleton className='h-24 w-full' />
      ) : plan.isError ? (
        <ErrorNotice
          description={locationError(plan.error, 'Could not plan the reboot')}
          onRetry={() => void plan.refetch()}
        />
      ) : !p ? null : (
        <>
          <p className='m-0 text-[12.5px] text-slate-700 dark:text-slate-200'>
            Every app on this machine is unavailable for about {p.downtime.min_minutes}–
            {p.downtime.max_minutes} minutes.{' '}
            {p.notify_people === 1 ? 'One person is told' : `${p.notify_people} people are told`}{' '}
            first, and each app shows a maintenance banner until it is back.
            {p.smoke_suites > 0 &&
              ` Then ${p.smoke_suites === 1 ? 'one smoke suite runs' : `${p.smoke_suites} smoke suites run`}.`}
          </p>
          {p.environments.length > 0 ? (
            <ul
              aria-label='Apps on this machine'
              className='m-0 flex list-none flex-wrap gap-1.5 p-0'
            >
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
            <ErrorNotice
              key={b.code}
              description={locationError(
                { response: { data: { code: b.code, error: b.message } } },
                b.message
              )}
            />
          ))}
          {!blocked && p.needs_reason && (
            <Field
              id={reasonId}
              label='Why can this not wait for the window?'
              hint='10 to 500 characters. The app owners are told, and it is kept in the Hub audit.'
              error={reason && !reasonOk ? 'Between 10 and 500 characters.' : null}
            >
              <Textarea
                id={reasonId}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                className='text-[13px]'
              />
            </Field>
          )}
          {go.error != null && (
            <ErrorNotice description={locationError(go.error, 'Could not start the reboot')} />
          )}
          {!blocked && (
            <ConfirmButton
              title={p.needs_reason ? 'Reboot outside the window' : 'Reboot now'}
              confirmLabel='Reboot now?'
              className={cn(
                ghostButton,
                'border border-red-200 text-red-700 hover:bg-red-50 dark:border-red-900/60 dark:text-red-300 dark:hover:bg-red-950/40'
              )}
              armedClassName={dangerArmed}
              disabled={go.isPending || (p.needs_reason && !reasonOk)}
              onConfirm={() => go.mutate(p)}
            >
              <Power className='h-3.5 w-3.5' aria-hidden />
              {go.isPending
                ? 'Starting…'
                : p.needs_reason
                  ? 'Reboot outside the window'
                  : 'Reboot now'}
            </ConfirmButton>
          )}
        </>
      )}
    </div>
  )
}
