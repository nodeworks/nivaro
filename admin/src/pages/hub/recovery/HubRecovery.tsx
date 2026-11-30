import { ConfirmButton, ErrorNotice, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  Check,
  CircleDashed,
  DatabaseBackup,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X
} from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { ago, describeCron } from '../data/data-api'
import { HUB_MASK, hubError } from '../hub-api'
import {
  dangerArmed,
  Field,
  ghostButton,
  SecretInput,
  SectionCard,
  segmentButton,
  segmentGroup,
  ToneChip
} from '../hub-parts'
import {
  bytesLabel,
  type DrOverview,
  type DrRun,
  type DrSettings,
  drKeys,
  KIND_LABEL,
  minutesLabel,
  type PromotionPlan,
  ROLE_LABEL,
  useDrOverview
} from './recovery-api'

/**
 * Hub recovery (Databases home, administrators): the Hub's OWN disaster recovery. What a loss
 * right now would cost (RPO) and how long the Hub would be gone (RTO), its encrypted
 * self-backups and restore drills, the standby that copies it, promoting that standby with a
 * fence, and the exact steps for each kind of loss. Apps keep running and signing people in
 * while the Hub is gone; this page is about getting the Hub itself back.
 */
export default function HubRecovery() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  if (!isAdmin)
    return (
      <div className='flex flex-1 items-center justify-center bg-slate-50 p-8 text-center dark:bg-background'>
        <p className='m-0 max-w-[48ch] text-[13px] text-slate-600 dark:text-muted-foreground'>
          Only administrators look after the Hub’s own recovery.
        </p>
      </div>
    )
  return <RecoveryAdmin />
}

function RecoveryAdmin() {
  const q = useDrOverview()
  if (q.isPending)
    return (
      <div className='space-y-3 p-4 sm:p-6'>
        <Skeleton className='h-16 w-full' />
        <Skeleton className='h-28 w-full' />
        <Skeleton className='h-64 w-full' />
      </div>
    )
  // A failed background re-read keeps the page it already has (this page polls).
  if (!q.data)
    return (
      <QueryErrorState
        error={q.error}
        what='the Hub’s recovery status'
        onRetry={() => void q.refetch()}
        className='m-4'
      />
    )
  const v = q.data
  return (
    <div className='relative flex-1 overflow-y-auto bg-slate-50 dark:bg-background'>
      <div className='space-y-4 p-4 sm:p-6'>
        <Heading v={v} />
        <RoleStrip v={v} />
        <Alerts v={v} />
        {v.role === 'primary' && v.held && <HoldCard v={v} />}
        <Objectives v={v} />
        <Readiness v={v} />
        {v.role === 'standby' && <PromoteCard v={v} />}
        {v.role === 'primary' && <SettingsCard v={v} />}
        <RunsCard runs={v.runs} />
        <Runbook v={v} />
      </div>
    </div>
  )
}

function Heading({ v }: { v: DrOverview }) {
  const tone =
    v.role === 'primary'
      ? v.held
        ? 'warn'
        : 'ok'
      : v.role === 'standby'
        ? 'live'
        : v.role === 'unknown'
          ? 'neutral'
          : 'down'
  return (
    <header className='flex flex-wrap items-center gap-x-3 gap-y-1'>
      <h2 className='m-0 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
        Hub recovery
      </h2>
      <ToneChip tone={tone} icon={v.role === 'fenced' ? ShieldAlert : ShieldCheck}>
        {ROLE_LABEL[v.role]}
      </ToneChip>
      <span className='text-[12px] tabular-nums text-slate-500 dark:text-muted-foreground'>
        {v.hub_host} · epoch {v.epoch}
      </span>
    </header>
  )
}

/** What this Hub is right now, when it is not simply the primary. */
function RoleStrip({ v }: { v: DrOverview }) {
  const qc = useQueryClient()
  const [word, setWord] = useState('')
  const lift = useMutation({
    mutationFn: () => api.post('/hub/dr/fence/lift', { confirm: word }),
    onSuccess: () => {
      toast.success('Fence lifted: this Hub is the primary again')
      void qc.invalidateQueries({ queryKey: drKeys.all })
    }
  })
  if (v.role === 'primary') return null
  if (v.role === 'unknown')
    return (
      <div className='rounded-md border border-slate-200 bg-white px-4 py-3 text-[13px] text-slate-800 dark:border-border dark:bg-card dark:text-foreground'>
        {v.message}
      </div>
    )
  if (v.role === 'standby') {
    const s = v.standby
    return (
      <div className='rounded-md border border-sky-200 bg-sky-50 px-4 py-3 text-[13px] text-sky-950 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-100'>
        <p className='m-0 font-medium'>This Hub is a standby copy and accepts no changes.</p>
        <p className='m-0 mt-1 text-[12px] text-sky-900 dark:text-sky-200'>
          {v.env.standby_source
            ? `It copies ${v.env.standby_source.where}. `
            : 'HUB_STANDBY is set but not usable. '}
          {s?.restored_name
            ? `Newest copy made ${ago(s.restored_created_at)}, restored ${ago(s.restored_at)}.`
            : 'It has not restored a backup yet.'}
          {s?.primary_down_since &&
            ` The primary has not answered since ${ago(s.primary_down_since)}.`}
        </p>
        {s?.last_feed_error && (
          <p className='m-0 mt-1 text-[12px] text-sky-900 dark:text-sky-200'>
            Last pull: {s.last_feed_error}
          </p>
        )}
      </div>
    )
  }
  return (
    <div className='rounded-md border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-950 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-100'>
      <p className='m-0 font-medium'>
        Another Hub replaced this one (fenced {ago(v.fence.at)}, by epoch {v.fence.epoch ?? '—'}).
      </p>
      <p className='m-0 mt-1 text-[12px] text-red-900 dark:text-red-200'>
        It refuses every change and runs no jobs, so two Hubs never drive the same apps.
        {v.fence.note ? ` ${v.fence.note}` : ''} To use this machine again, deploy it as a standby
        of the new primary (set HUB_STANDBY). Lift the fence only if it was put on by mistake and
        the other Hub is stopped.
      </p>
      <div className='mt-3 flex flex-wrap items-end gap-2'>
        <Field id='dr-lift' label={`Type ${v.hub_host} to lift the fence`}>
          <Input
            id='dr-lift'
            value={word}
            onChange={(e) => setWord(e.target.value)}
            autoComplete='off'
            spellCheck={false}
            className='h-8 w-[260px] max-w-full bg-white font-mono text-[13px] dark:bg-background'
          />
        </Field>
        <ConfirmButton
          title='Lift the fence'
          confirmLabel='Lift it?'
          className={ghostButton}
          armedClassName={dangerArmed}
          disabled={word.trim() !== v.hub_host || lift.isPending}
          onConfirm={() => lift.mutate()}
        >
          Lift the fence
        </ConfirmButton>
      </div>
      {lift.isError && (
        <div className='mt-2'>
          <ErrorNotice description={hubError(lift.error, 'Could not lift the fence')} />
        </div>
      )}
    </div>
  )
}

/** What needs saying beside the role: two primaries, failing pulls, the wrong ENCRYPTION_KEY. */
function Alerts({ v }: { v: DrOverview }) {
  const items: string[] = []
  if (v.split_brain) items.push(`Two Hubs answer as primary. ${v.split_brain.note ?? ''}`.trim())
  if (v.failing)
    items.push(
      `This standby failed to pull or restore ${v.fail_streak} times in a row: its copy is getting old.${v.standby?.last_feed_error ? ` Last: ${v.standby.last_feed_error}` : ''}`
    )
  if (v.encryption_key_problem) items.push(v.encryption_key_problem)
  if (!items.length) return null
  return (
    <div
      role='alert'
      className='space-y-1 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-950 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-100'
    >
      {items.map((t) => (
        <p key={t} className='m-0 flex items-start gap-2'>
          <AlertTriangle className='mt-0.5 h-3.5 w-3.5 shrink-0' aria-hidden />
          {t}
        </p>
      ))}
    </div>
  )
}

/** A promoted Hub on hold: check the interrupted runs, then release scheduled jobs. */
function HoldCard({ v }: { v: DrOverview }) {
  const qc = useQueryClient()
  const [word, setWord] = useState('')
  const release = useMutation({
    mutationFn: () => api.post('/hub/dr/hold/release', { confirm: word }),
    onSuccess: () => {
      toast.success('Hold released: scheduled jobs run again')
      void qc.invalidateQueries({ queryKey: drKeys.all })
    }
  })
  const promotion = v.runs.find((r) => r.kind === 'promote')
  const interrupted = (promotion?.result?.interrupted ?? []) as Array<{
    label: string
    count: number
  }>
  return (
    <SectionCard
      title='On hold after the promotion'
      description='No scheduled job (promotions, trains, rollbacks, scaling, backups) and no boot heal runs until you release the hold.'
    >
      <div className='space-y-3 p-4'>
        <p className='m-0 text-[13px] text-slate-800 dark:text-foreground'>
          {interrupted.length
            ? `Marked interrupted from the copy: ${interrupted.map((r) => `${r.count} ${r.label}`).join(', ')}. The old Hub may have finished them after the last backup: check each where it ran, then resume or abandon it.`
            : 'The copy showed no open runs.'}{' '}
          Schedules that came due while the Hub was down run once the hold is released: look at
          Releases and Scaling first.
        </p>
        <div className='flex flex-wrap items-end gap-2'>
          <Field id='dr-release' label={`Type ${v.hub_host} to release the hold`}>
            <Input
              id='dr-release'
              value={word}
              onChange={(e) => setWord(e.target.value)}
              autoComplete='off'
              spellCheck={false}
              className='h-8 w-[260px] max-w-full font-mono text-[13px]'
            />
          </Field>
          <ConfirmButton
            title='Release the hold'
            confirmLabel='Release it?'
            className={cn(ghostButton, 'border border-slate-300 dark:border-border')}
            armedClassName={dangerArmed}
            disabled={word.trim() !== v.hub_host || release.isPending}
            onConfirm={() => release.mutate()}
          >
            Release the hold
          </ConfirmButton>
        </div>
        {release.isError && (
          <ErrorNotice description={hubError(release.error, 'Could not release the hold')} />
        )}
      </div>
    </SectionCard>
  )
}

function Stat({
  label,
  value,
  sub,
  tone
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  tone?: string
}) {
  return (
    <div className='bg-white px-3 py-2.5 dark:bg-card'>
      <dt className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>{label}</dt>
      <dd
        className={cn(
          'm-0 mt-0.5 text-[15px] font-semibold tabular-nums text-slate-900 dark:text-foreground',
          tone
        )}
      >
        {value}
      </dd>
      {sub && (
        <dd className='m-0 mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground'>{sub}</dd>
      )}
    </div>
  )
}

const WARN = 'text-amber-700 dark:text-amber-400'
const BAD = 'text-red-700 dark:text-red-400'

function Objectives({ v }: { v: DrOverview }) {
  const o = v.objectives
  const lastAt = v.last_backup?.manifest?.created_at ?? v.last_backup?.finished_at ?? null
  const drill = v.last_drill
  const rpoTone =
    o.rpo_now_minutes === null
      ? BAD
      : o.rpo_target_minutes !== null && o.rpo_now_minutes > o.rpo_target_minutes * 2
        ? WARN
        : undefined
  const standbyCell =
    v.role === 'standby'
      ? {
          value: minutesLabel(v.standby?.lag_minutes ?? null),
          sub: 'behind the primary’s newest backup'
        }
      : v.peer.seen_at
        ? {
            value: ago(v.peer.seen_at),
            sub: `${v.peer.origin ?? 'a standby'} pulled${v.peer.restored ? ', has the newest copy' : ''}`
          }
        : { value: 'None', sub: 'no standby has pulled from this Hub' }
  return (
    <dl className='m-0 grid gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 sm:grid-cols-2 lg:grid-cols-5 dark:border-border dark:bg-border'>
      <Stat
        label='Lost if the Hub went now'
        value={o.rpo_now_minutes === null ? 'Everything' : minutesLabel(o.rpo_now_minutes)}
        sub={o.rpo_now_minutes === null ? 'no backup yet' : 'of changes since the newest backup'}
        tone={rpoTone}
      />
      <Stat
        label='Most it should lose (RPO)'
        value={o.rpo_target_minutes === null ? 'Not set' : minutesLabel(o.rpo_target_minutes)}
        sub={o.rpo_target_minutes === null ? 'scheduled backups are off' : 'the backup interval'}
        tone={o.rpo_target_minutes === null ? WARN : undefined}
      />
      <Stat
        label='Back in about (RTO)'
        value={minutesLabel(o.rto_minutes)}
        sub={
          o.rto_basis === 'standby'
            ? 'promote the standby, move the name'
            : 'deploy a Hub, restore, move the name'
        }
      />
      <Stat
        label='Newest backup'
        value={lastAt ? ago(lastAt) : 'Never'}
        sub={
          v.last_backup_failed
            ? `the last try failed (${ago(v.last_backup_failed.started_at)})`
            : `${v.kept.count} kept, ${bytesLabel(v.kept.bytes)}`
        }
        tone={v.last_backup_failed ? WARN : lastAt ? undefined : BAD}
      />
      <Stat
        label={v.role === 'standby' ? 'This standby' : 'Standby'}
        value={standbyCell.value}
        sub={
          drill
            ? `${standbyCell.sub} · drill ${drill.status === 'done' ? 'passed' : drill.status} ${ago(drill.finished_at ?? drill.started_at)}`
            : `${standbyCell.sub} · no drill yet`
        }
      />
    </dl>
  )
}

/** What the operator must set before recovery can work. */
function Readiness({ v }: { v: DrOverview }) {
  const items: Array<{ ok: boolean; label: string; hint: string }> = [
    {
      ok: !v.env.backup_key_problem,
      label: 'Backup key',
      hint:
        v.env.backup_key_problem ??
        'HUB_BACKUP_KEY is set. Keep a copy outside this Hub: no key, no restore.'
    },
    {
      ok: v.env.dr_token_set,
      label: 'Standby token',
      hint: v.env.dr_token_set
        ? 'HUB_DR_TOKEN is set: a standby can pull, and fence this Hub when it takes over.'
        : 'Set HUB_DR_TOKEN (32+ characters, the same on both Hubs) to run a standby.'
    },
    {
      ok: v.role !== 'primary' || !!v.settings.target,
      label: 'Where backups go',
      hint: v.settings.target
        ? v.settings.target.kind === 'dir'
          ? v.settings.target.path
          : `S3 bucket ${v.settings.target.bucket}`
        : v.env.self_backup_dirs.length
          ? `Pick a folder under ${v.env.self_backup_dirs.join(', ')} or an S3 bucket below.`
          : 'Pick an S3 bucket below, or list a folder in HUB_SELF_BACKUP_DIRS first.'
    }
  ]
  if (v.env.standby_problem)
    items.push({ ok: false, label: 'HUB_STANDBY', hint: v.env.standby_problem })
  if (v.peer.origin || v.peer.configured)
    items.push({
      ok: !v.peer.error,
      label: 'Peer check',
      hint: v.peer.error
        ? `The other Hub could not be asked: ${v.peer.error}`
        : `${v.peer.configured ?? v.peer.origin} answers${v.peer.checked_at ? ` (asked ${ago(v.peer.checked_at)})` : ''}.`
    })
  if (items.every((i) => i.ok)) return null
  return (
    <SectionCard
      title='Before the Hub can be recovered'
      description='Each of these is set on the Hub’s deployment, not here.'
    >
      <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
        {items.map((i) => (
          <li key={i.label} className='flex items-start gap-2.5 px-4 py-2.5'>
            {i.ok ? (
              <Check
                className='mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400'
                aria-label='Done'
              />
            ) : (
              <X
                className='mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400'
                aria-label='Missing'
              />
            )}
            <span className='min-w-0'>
              <span className='block text-[13px] font-medium text-slate-900 dark:text-foreground'>
                {i.label}
              </span>
              <span className='block break-words text-[12px] text-slate-600 dark:text-muted-foreground'>
                {i.hint}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </SectionCard>
  )
}

// ─── settings (primary) ─────────────────────────────────────────────────────────────────

interface Draft {
  enabled: boolean
  schedule: string
  keep_count: string
  kind: 'dir' | 's3'
  path: string
  bucket: string
  prefix: string
  region: string
  endpoint: string
  access_key_id: string
  secret_access_key: string
  drill_enabled: boolean
  drill_schedule: string
}

function draftOf(s: DrSettings): Draft {
  const t = s.target
  return {
    enabled: s.enabled,
    schedule: s.schedule,
    keep_count: String(s.keep_count),
    kind: t?.kind ?? 'dir',
    path: t?.kind === 'dir' ? t.path : '',
    bucket: t?.kind === 's3' ? t.bucket : '',
    prefix: t?.kind === 's3' ? t.prefix : '',
    region: t?.kind === 's3' ? (t.region ?? '') : '',
    endpoint: t?.kind === 's3' ? (t.endpoint ?? '') : '',
    access_key_id: s.target_secret ? HUB_MASK : '',
    secret_access_key: s.target_secret ? HUB_MASK : '',
    drill_enabled: s.drill_enabled,
    drill_schedule: s.drill_schedule
  }
}

function bodyOf(d: Draft): Record<string, unknown> {
  const target =
    d.kind === 'dir'
      ? d.path.trim()
        ? { kind: 'dir', path: d.path.trim() }
        : null
      : {
          kind: 's3',
          bucket: d.bucket.trim(),
          prefix: d.prefix.trim(),
          region: d.region.trim() || null,
          endpoint: d.endpoint.trim() || null
        }
  return {
    enabled: d.enabled,
    schedule: d.schedule.trim(),
    keep_count: Number(d.keep_count),
    target,
    ...(d.kind === 's3'
      ? {
          target_secret: { access_key_id: d.access_key_id, secret_access_key: d.secret_access_key }
        }
      : {}),
    drill_enabled: d.drill_enabled,
    drill_schedule: d.drill_schedule.trim()
  }
}

function Toggle({
  id,
  label,
  checked,
  onChange
}: {
  id: string
  label: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label
      htmlFor={id}
      className='flex items-center gap-2 text-[12px] font-medium text-slate-700 dark:text-foreground'
    >
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      {label}
    </label>
  )
}

function SettingsCard({ v }: { v: DrOverview }) {
  const qc = useQueryClient()
  const [d, setD] = useState(() => draftOf(v.settings))
  const stored = useMemo(() => JSON.stringify(draftOf(v.settings)), [v.settings])
  useEffect(() => setD(JSON.parse(stored) as Draft), [stored])
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }))
  const dirty = JSON.stringify(d) !== stored
  const refresh = () => void qc.invalidateQueries({ queryKey: drKeys.all })
  const save = useMutation({
    mutationFn: () => api.put('/hub/dr/settings', bodyOf(d)),
    onSuccess: () => {
      toast.success('Recovery settings saved')
      refresh()
    }
  })
  const start = useMutation({
    mutationFn: (what: 'backup' | 'drill') => api.post(`/hub/dr/${what}`, {}),
    onSuccess: (_r, what) => {
      toast.success(what === 'backup' ? 'Backup started' : 'Restore drill started')
      refresh()
    }
  })
  const running = v.runs.some((r) => r.status === 'running')
  const noTarget = !v.settings.target
  const keyMissing = !!v.env.backup_key_problem
  const blocked = keyMissing
    ? 'Set HUB_BACKUP_KEY first'
    : noTarget
      ? 'Save where backups go first'
      : running
        ? 'A recovery run is going'
        : null
  const saveButton = (
    <Button size='sm' disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
      {save.isPending && (
        <Loader2 className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none' aria-hidden />
      )}
      Save
    </Button>
  )
  return (
    <SectionCard
      title='Self-backup'
      description='The Hub’s own tables, encrypted with HUB_BACKUP_KEY. Schedules are cron expressions in UTC, at least an hour apart.'
      actions={
        <>
          {dirty && (
            <span className='text-[12px] text-amber-700 dark:text-amber-400'>Unsaved changes</span>
          )}
          <button
            type='button'
            className={ghostButton}
            disabled={!!blocked || dirty || start.isPending}
            data-tip={blocked ?? (dirty ? 'Save first' : undefined)}
            onClick={() => start.mutate('drill')}
          >
            <RefreshCw className='h-3.5 w-3.5' aria-hidden />
            Drill now
          </button>
          <Button
            size='sm'
            variant='outline'
            disabled={!!blocked || dirty || start.isPending}
            data-tip={blocked ?? (dirty ? 'Save first' : undefined)}
            onClick={() => start.mutate('backup')}
          >
            {start.isPending ? (
              <Loader2
                className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none'
                aria-hidden
              />
            ) : (
              <DatabaseBackup className='h-3.5 w-3.5' aria-hidden />
            )}
            Back up now
          </Button>
          {saveButton}
        </>
      }
    >
      <div className='grid gap-5 p-4 lg:grid-cols-3'>
        <fieldset className='m-0 min-w-0 space-y-3 border-0 p-0'>
          <Toggle
            id='dr-on'
            label='Scheduled backups'
            checked={d.enabled}
            onChange={(x) => set({ enabled: x })}
          />
          <Field id='dr-sched' label='Schedule' hint={describeCron(d.schedule)}>
            <Input
              id='dr-sched'
              value={d.schedule}
              onChange={(e) => set({ schedule: e.target.value })}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
          <Field
            id='dr-keep'
            label='Keep backups'
            hint='The newest N this Hub wrote; older ones are deleted.'
          >
            <Input
              id='dr-keep'
              inputMode='numeric'
              value={d.keep_count}
              onChange={(e) => set({ keep_count: e.target.value })}
              className='h-8 text-[13px]'
            />
          </Field>
        </fieldset>
        <fieldset className='m-0 min-w-0 space-y-3 border-0 border-t border-slate-200 p-0 pt-4 lg:border-t-0 lg:pt-0 dark:border-border'>
          <Field
            id='dr-kind'
            label='Where'
            hint={
              d.kind === 'dir'
                ? v.env.self_backup_dirs.length
                  ? `Under ${v.env.self_backup_dirs.join(', ')} (HUB_SELF_BACKUP_DIRS). Best on a share that outlives this host.`
                  : 'No folder is allowed: the operator lists them in HUB_SELF_BACKUP_DIRS.'
                : 'Any S3-compatible store. A private address needs SSRF_ALLOW_HOSTS.'
            }
          >
            <SimpleSelect
              value={d.kind}
              onChange={(x) => set({ kind: x as 'dir' | 's3' })}
              ariaLabel='Where backups go'
              className='h-8 text-[13px]'
              options={[
                { value: 'dir', label: 'A folder on the Hub’s host' },
                { value: 's3', label: 'An S3 bucket' }
              ]}
            />
          </Field>
          {d.kind === 'dir' ? (
            <Field id='dr-path' label='Folder'>
              <Input
                id='dr-path'
                value={d.path}
                onChange={(e) => set({ path: e.target.value })}
                placeholder={v.env.self_backup_dirs[0] ?? '/backups/hub'}
                className='h-8 font-mono text-[13px]'
              />
            </Field>
          ) : (
            <>
              <div className='grid grid-cols-2 gap-2'>
                <Field id='dr-bucket' label='Bucket'>
                  <Input
                    id='dr-bucket'
                    value={d.bucket}
                    onChange={(e) => set({ bucket: e.target.value })}
                    className='h-8 text-[13px]'
                  />
                </Field>
                <Field id='dr-prefix' label='Prefix'>
                  <Input
                    id='dr-prefix'
                    value={d.prefix}
                    onChange={(e) => set({ prefix: e.target.value })}
                    placeholder='hub'
                    className='h-8 text-[13px]'
                  />
                </Field>
                <Field id='dr-region' label='Region'>
                  <Input
                    id='dr-region'
                    value={d.region}
                    onChange={(e) => set({ region: e.target.value })}
                    placeholder='us-east-1'
                    className='h-8 text-[13px]'
                  />
                </Field>
                <Field id='dr-endpoint' label='Endpoint (optional)'>
                  <Input
                    id='dr-endpoint'
                    value={d.endpoint}
                    onChange={(e) => set({ endpoint: e.target.value })}
                    placeholder='https://…'
                    className='h-8 text-[13px]'
                  />
                </Field>
              </div>
              <Field id='dr-akid' label='Access key id'>
                <SecretInput
                  id='dr-akid'
                  value={d.access_key_id}
                  onChange={(x) => set({ access_key_id: x })}
                  stored={!!v.settings.target_secret}
                />
              </Field>
              <Field id='dr-sak' label='Secret access key'>
                <SecretInput
                  id='dr-sak'
                  value={d.secret_access_key}
                  onChange={(x) => set({ secret_access_key: x })}
                  stored={!!v.settings.target_secret}
                />
              </Field>
            </>
          )}
        </fieldset>
        <fieldset className='m-0 min-w-0 space-y-3 border-0 border-t border-slate-200 p-0 pt-4 lg:border-t-0 lg:pt-0 dark:border-border'>
          <Toggle
            id='dr-drill'
            label='Scheduled restore drills'
            checked={d.drill_enabled}
            onChange={(x) => set({ drill_enabled: x })}
          />
          <Field
            id='dr-drill-sched'
            label='Schedule'
            hint={`${describeCron(d.drill_schedule)}. Opens the newest backup, restores it into a scratch database, re-counts it and opens its sealed values.`}
          >
            <Input
              id='dr-drill-sched'
              value={d.drill_schedule}
              onChange={(e) => set({ drill_schedule: e.target.value })}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
        </fieldset>
      </div>
      {(save.isError || start.isError) && (
        <div className='px-4 pb-4'>
          <ErrorNotice
            description={hubError(
              save.isError ? save.error : start.error,
              save.isError ? 'Could not save the settings' : 'Could not start it'
            )}
          />
        </div>
      )}
      {dirty && <div className='flex justify-end px-4 pb-4 lg:hidden'>{saveButton}</div>}
    </SectionCard>
  )
}

// ─── promotion (standby) ────────────────────────────────────────────────────────────────

function PromoteCard({ v }: { v: DrOverview }) {
  const qc = useQueryClient()
  const [plan, setPlan] = useState<PromotionPlan | null>(null)
  const [fence, setFence] = useState<'call' | 'down' | null>(null)
  const [ticks, setTicks] = useState<Record<string, boolean>>({})
  const [word, setWord] = useState('')
  const [gone, setGone] = useState('')
  const sync = useMutation({
    mutationFn: () => api.post('/hub/dr/standby/sync', {}),
    onSuccess: () => {
      toast.success('Pulling the newest backup')
      setTimeout(() => void qc.invalidateQueries({ queryKey: drKeys.all }), 2_000)
    }
  })
  const planIt = useMutation({
    mutationFn: () =>
      api
        .post<{ data: PromotionPlan }>('/hub/dr/standby/promote/plan', {})
        .then((r) => r.data.data),
    onSuccess: (p) => {
      setPlan(p)
      setFence(p.fence_modes[0] ?? null)
      setTicks({})
      setWord('')
      setGone('')
    }
  })
  const go = useMutation({
    mutationFn: () =>
      api.post('/hub/dr/standby/promote', {
        plan_hash: plan?.plan_hash,
        confirm: word,
        fence,
        checklist: ticks,
        ...(plan?.gone_phrase ? { gone } : {})
      }),
    onSuccess: () => {
      toast.success('This Hub is now the primary, on hold until you release it')
      setPlan(null)
      void qc.invalidateQueries({ queryKey: drKeys.all })
    },
    onError: (e) => {
      const fresh = (e as { response?: { data?: { plan?: PromotionPlan } } })?.response?.data?.plan
      if (fresh) setPlan(fresh)
    }
  })
  const allTicked = plan?.checklist.every((c) => ticks[c.key]) ?? false
  const goneOk = !plan?.gone_phrase || gone.trim().toLowerCase() === plan.gone_phrase.toLowerCase()
  const ready = !!plan && !!fence && word.trim() === plan.confirm_word && allTicked && goneOk
  return (
    <SectionCard
      title='Promote this standby'
      description='Only when the primary Hub is lost. The old Hub is fenced first, so two Hubs never drive the same apps.'
      actions={
        <>
          <button
            type='button'
            className={ghostButton}
            disabled={sync.isPending}
            onClick={() => sync.mutate()}
          >
            <RefreshCw
              className={cn(
                'h-3.5 w-3.5',
                sync.isPending && 'animate-spin motion-reduce:animate-none'
              )}
              aria-hidden
            />
            Pull now
          </button>
          <Button
            size='sm'
            variant='outline'
            disabled={planIt.isPending}
            onClick={() => planIt.mutate()}
          >
            {planIt.isPending && (
              <Loader2
                className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none'
                aria-hidden
              />
            )}
            {plan ? 'Check again' : 'Plan the promotion'}
          </Button>
        </>
      }
    >
      {!plan ? (
        <p className='m-0 px-4 py-3 text-[12px] text-slate-600 dark:text-muted-foreground'>
          The plan asks the primary whether it still answers, then offers the safe way to fence it.
          {v.standby?.restored_name ? '' : ' This standby has not restored a backup yet.'}
        </p>
      ) : (
        <div className='space-y-4 p-4'>
          <dl className='m-0 grid gap-px overflow-hidden rounded-md border border-slate-200 bg-slate-200 sm:grid-cols-3 dark:border-border dark:bg-border'>
            <Stat
              label='The primary'
              value={
                plan.primary.reachable
                  ? `Answers (${plan.primary.role ?? 'unknown'})`
                  : 'Does not answer'
              }
              sub={
                plan.primary.reachable
                  ? plan.source.where
                  : plan.primary.down_minutes !== null
                    ? `for ${minutesLabel(plan.primary.down_minutes)}`
                    : plan.source.kind === 'folder'
                      ? 'copying from a folder: no primary to ask'
                      : (plan.primary.error ?? undefined)
              }
              tone={plan.primary.reachable ? undefined : WARN}
            />
            <Stat
              label='Copy this Hub would start from'
              value={plan.restored.created_at ? ago(plan.restored.created_at) : 'None'}
              sub={plan.restored.name ?? 'nothing restored yet'}
              tone={plan.restored.name ? undefined : BAD}
            />
            <Stat
              label='New epoch'
              value={plan.new_epoch}
              sub='the old Hub’s calls are older than this'
            />
          </dl>
          {plan.warnings.map((w) => (
            <p
              key={w}
              className='m-0 flex items-start gap-2 text-[12px] text-amber-800 dark:text-amber-300'
            >
              <AlertTriangle className='mt-0.5 h-3.5 w-3.5 shrink-0' aria-hidden />
              {w}
            </p>
          ))}
          {plan.fence_modes.length === 0 ? (
            <p className='m-0 flex items-start gap-2 text-[12px] text-slate-700 dark:text-slate-300'>
              <CircleDashed className='mt-0.5 h-3.5 w-3.5 shrink-0' aria-hidden />
              {plan.down_blocked ?? 'There is no safe way to fence the primary right now.'} Check
              again later.
            </p>
          ) : (
            <>
              <fieldset className='m-0 space-y-2 border-0 p-0'>
                <legend className='mb-1.5 text-[12px] font-medium text-slate-700 dark:text-foreground'>
                  How the old Hub is fenced
                </legend>
                {plan.fence_modes.length > 1 ? (
                  <div className={segmentGroup}>
                    {plan.fence_modes.map((m) => (
                      <button
                        key={m}
                        type='button'
                        aria-pressed={fence === m}
                        className={segmentButton(fence === m)}
                        onClick={() => setFence(m)}
                      >
                        {m === 'call' ? 'Tell it to stop' : 'It is down'}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className='m-0 text-[13px] font-medium text-slate-900 dark:text-foreground'>
                    {fence === 'call' ? 'Tell it to stop' : 'It is down'}
                  </p>
                )}
                <p className='m-0 text-[12px] text-slate-600 dark:text-muted-foreground'>
                  {fence === 'call'
                    ? 'The primary still answers: it is told to stop changing anything and must confirm before this Hub takes over. Its open runs stop at their next step. Confirm each of these too:'
                    : 'The primary cannot be told. Confirm each of these yourself:'}
                </p>
              </fieldset>
              {
                <ul className='m-0 list-none space-y-2 p-0'>
                  {plan.checklist.map((c) => (
                    <li key={c.key}>
                      <label
                        htmlFor={`dr-tick-${c.key}`}
                        className='flex items-start gap-2 text-[13px] text-slate-800 dark:text-foreground'
                      >
                        <Checkbox
                          id={`dr-tick-${c.key}`}
                          checked={!!ticks[c.key]}
                          onCheckedChange={(x) => setTicks((t) => ({ ...t, [c.key]: x === true }))}
                          className='mt-0.5'
                        />
                        {c.label}
                      </label>
                    </li>
                  ))}
                </ul>
              }
              {plan.gone_phrase && (
                <Field
                  id='dr-gone'
                  label={`Type “${plan.gone_phrase}”`}
                  hint='This standby reads a folder: nothing here can prove the old Hub is down.'
                >
                  <Input
                    id='dr-gone'
                    value={gone}
                    onChange={(e) => setGone(e.target.value)}
                    autoComplete='off'
                    spellCheck={false}
                    className='h-8 w-[260px] max-w-full text-[13px]'
                  />
                </Field>
              )}
              <p className='m-0 text-[12px] text-slate-600 dark:text-muted-foreground'>
                Promoted, this Hub starts on hold: the runs its copy shows as open are marked
                interrupted for you to check, and no scheduled job runs until you release the hold.
              </p>
              <div className='flex flex-wrap items-end gap-2'>
                <Field id='dr-confirm' label={`Type ${plan.confirm_word} to promote`}>
                  <Input
                    id='dr-confirm'
                    value={word}
                    onChange={(e) => setWord(e.target.value)}
                    autoComplete='off'
                    spellCheck={false}
                    className='h-8 w-[260px] max-w-full font-mono text-[13px]'
                  />
                </Field>
                <ConfirmButton
                  title='Promote this Hub to primary'
                  confirmLabel='Promote now?'
                  className={cn(ghostButton, 'border border-slate-300 dark:border-border')}
                  armedClassName={dangerArmed}
                  disabled={!ready || go.isPending}
                  onConfirm={() => go.mutate()}
                >
                  {go.isPending && (
                    <Loader2
                      className='h-3.5 w-3.5 animate-spin motion-reduce:animate-none'
                      aria-hidden
                    />
                  )}
                  Promote to primary
                </ConfirmButton>
              </div>
            </>
          )}
          {(go.isError || planIt.isError) && (
            <ErrorNotice
              description={hubError(
                go.isError ? go.error : planIt.error,
                'Could not promote this Hub'
              )}
            />
          )}
        </div>
      )}
      {sync.isError && (
        <div className='px-4 pb-4'>
          <ErrorNotice description={hubError(sync.error, 'Could not pull')} />
        </div>
      )}
    </SectionCard>
  )
}

// ─── runs ───────────────────────────────────────────────────────────────────────────────

const STATUS_TONE = { running: 'live', done: 'ok', failed: 'down', refused: 'warn' } as const
const STATUS_WORD = {
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  refused: 'Refused'
} as const

function runNote(r: DrRun): string {
  if (r.error) return r.error
  if (r.status === 'running')
    return r.kind === 'restore' ? `Restoring ${r.source ?? 'a backup'}…` : 'In progress…'
  const res = r.result ?? {}
  if (r.kind === 'backup')
    return `${res.tables ?? r.manifest?.tables.length ?? '—'} tables, ${res.rows ?? '—'} rows, ${bytesLabel(r.bytes)}${r.deleted_at ? ' · deleted by retention' : ''}`
  if (r.kind === 'drill') {
    const sc = res.scratch as { restored?: boolean } | undefined
    const se = res.sealed as { tried?: number; opened?: number } | undefined
    return `${sc?.restored ? 'Restored into a scratch database and re-counted' : 'Checked (no scratch copy)'}${se?.tried ? `; ${se.opened} of ${se.tried} sealed values opened` : ''}`
  }
  if (r.kind === 'restore') return `${res.rows ?? '—'} rows from ${r.file_name ?? 'a backup'}`
  if (r.kind === 'promote')
    return `Took over at epoch ${res.epoch ?? '—'} (${res.fence === 'call' ? 'old Hub told to stop' : 'old Hub down, checklist ticked'})`
  if (r.kind === 'fence') return res.lifted ? 'Fence lifted' : `Fenced by epoch ${res.epoch ?? '—'}`
  return ''
}

function RunsCard({ runs }: { runs: DrRun[] }) {
  return (
    <SectionCard
      title='History'
      description='Newest first: backups, drills, standby restores, promotions and fences.'
    >
      {runs.length === 0 ? (
        <p className='m-0 px-4 py-6 text-center text-[12px] text-slate-500 dark:text-muted-foreground'>
          Nothing has run yet.
        </p>
      ) : (
        <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
          {runs.map((r) => (
            <li key={r.id} className='flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2.5'>
              <ToneChip tone={STATUS_TONE[r.status]} compact>
                {r.status === 'running' && (
                  <Loader2
                    className='h-3 w-3 animate-spin motion-reduce:animate-none'
                    aria-hidden
                  />
                )}
                {STATUS_WORD[r.status]}
              </ToneChip>
              <span className='min-w-0 flex-[1_1_320px]'>
                <span className='block text-[13px] font-medium text-slate-900 dark:text-foreground'>
                  {KIND_LABEL[r.kind]} #{r.id}
                  <span className='ml-2 text-[11px] font-normal text-slate-500 dark:text-muted-foreground'>
                    {r.started_via === 'schedule'
                      ? 'on schedule'
                      : r.started_via === 'standby'
                        ? 'standby pull'
                        : 'started by a person'}
                  </span>
                </span>
                <span
                  className={cn(
                    'block break-words text-[12px]',
                    r.error
                      ? 'text-red-700 dark:text-red-400'
                      : 'text-slate-600 dark:text-muted-foreground'
                  )}
                >
                  {runNote(r)}
                </span>
              </span>
              <span className='shrink-0 text-[11px] tabular-nums text-slate-500 dark:text-muted-foreground'>
                {ago(r.finished_at ?? r.started_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  )
}

// ─── the runbook ────────────────────────────────────────────────────────────────────────

type Scenario = 'standby' | 'rebuild' | 'setup'

function Runbook({ v }: { v: DrOverview }) {
  const [s, setS] = useState<Scenario>(v.role === 'standby' ? 'standby' : 'setup')
  const host = v.hub_host
  const steps: Record<Scenario, ReactNode[]> = {
    standby: [
      'Check the apps first: they keep running, and people sign in to them directly while the Hub is gone. Nothing is urgent for them.',
      'Open Hub recovery on the standby and press Plan the promotion.',
      'If the old Hub still answers, choose Tell it to stop. If it does not, wait until it has been silent 10 minutes, stop its process (scale it to 0, or turn its host off), then choose It is down. Tick each item either way.',
      `Type ${host} and press Promote to primary. This Hub takes changes and answers apps at once, ON HOLD: runs its copy showed as open are marked interrupted and no scheduled job runs yet.`,
      'Check each interrupted run where it ran (a stack, GitLab, a provider): the old Hub may have finished it. Resume or abandon each, look at Releases and Scaling for schedules that came due, then Release the hold.',
      `Point the Hub’s name (${host}) at this Hub: DNS or the proxy route. Apps sign in through it again within a minute of the name moving.`,
      'At the next deploy of this Hub, remove HUB_STANDBY. Leave HUB_BACKUP_KEY, HUB_DR_TOKEN and ENCRYPTION_KEY as they are.',
      'Bring the old machine back only as a standby of this one: deploy it with HUB_STANDBY set to this Hub’s address and an empty database, then set HUB_DR_PEER on this Hub to its address so the peer check keeps working on a private network.'
    ],
    rebuild: [
      'Deploy a new Hub at the same version as the lost one, with its own empty database and Redis, HUB=on, and the SAME ENCRYPTION_KEY and HUB_BACKUP_KEY. Without either key the backups cannot be used.',
      'Copy the backup files to a folder the new Hub can read (from the bucket: aws s3 sync, or mount the share) and set HUB_STANDBY to that folder.',
      'Start it. Within a minute it restores the newest backup on its own; Hub recovery shows the copy and its age.',
      'Sign in (people and roles come back with the backup) and check the apps, environments and deploy locations are there.',
      'Make sure the lost Hub cannot start again on its old database, then plan the promotion, tick each item and type “the old Hub is gone”.',
      `Type ${host}, promote, check the interrupted runs and release the hold, move the Hub’s name to this Hub and remove HUB_STANDBY at its next deploy.`,
      'Set up Hub recovery again on the new primary: settings come back with the backup; a standby is set up the same way as before.'
    ],
    setup: [
      'On the primary: set HUB_BACKUP_KEY (32+ characters) and keep a copy of it, and of ENCRYPTION_KEY, somewhere outside the Hub.',
      'Choose where backups go below: a folder under HUB_SELF_BACKUP_DIRS on storage that outlives this host, or an S3 bucket. Turn on the schedule and the drill.',
      'Press Back up now, then Drill now, and check both pass.',
      'Set HUB_DR_TOKEN (32+ characters) on the primary, and HUB_DR_PEER to the standby’s own address (its PUBLIC_URL origin): the primary asks it every minute whether another Hub took over. Without HUB_DR_PEER the primary uses the address the standby names, and a private address then also needs SSRF_ALLOW_HOSTS.',
      `Deploy a second Hub in another place: HUB=on, its own empty database and Redis, the same ENCRYPTION_KEY, HUB_BACKUP_KEY and HUB_DR_TOKEN, HUB_URL=https://${host}, PUBLIC_URL set to its own address, and HUB_STANDBY set to the primary’s address.`,
      'Within a minute it shows here as a standby that pulled; on its own Hub recovery page it shows the copy it restored.',
      'Upgrade the standby together with the primary: a standby refuses a backup made by a different Hub version.'
    ]
  }
  return (
    <SectionCard
      title='What to do'
      description='The exact steps for each case. A standby or a fenced Hub never drives apps, deploy locations or accounts.'
      actions={
        <fieldset aria-label='Which case' className={segmentGroup}>
          {(
            [
              ['standby', 'Primary lost, standby ready'],
              ['rebuild', 'No standby: rebuild'],
              ['setup', 'Set it up']
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type='button'
              aria-pressed={s === k}
              className={segmentButton(s === k)}
              onClick={() => setS(k)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      }
    >
      <ol className='m-0 max-w-[80ch] list-decimal space-y-2 py-4 pl-10 pr-4 text-[13px] leading-relaxed text-slate-800 marker:tabular-nums marker:text-slate-400 dark:text-slate-200 dark:marker:text-slate-500'>
        {steps[s].map((step, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed text lists
          <li key={i}>{step}</li>
        ))}
      </ol>
    </SectionCard>
  )
}
