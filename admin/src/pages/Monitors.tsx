import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, RefreshCw, X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { HubToolbar } from '@/components/hub-page'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { api } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { detailWithoutCause, StallCausePanel, type StallCauses } from './monitors/StallCausePanel'

/**
 * Monitors — the always-watching checks: data freshness (an integration-fed
 * collection went quiet), deploy regression (performance degraded after a
 * version change), synthetic probes (a scripted request broke or slowed).
 * Evaluated every 5 minutes; failures raise issues and notify the creator.
 */

interface Monitor {
  id: number
  type:
    | 'freshness'
    | 'deploy_regression'
    | 'synthetic'
    | 'ssl_cert'
    | 'traffic'
    | 'realtime'
    | 'event_loop'
    | 'route_spike'
    | 'delivery_node'
  name: string
  config: Record<string, unknown> | null
  is_active: boolean
  last_status: 'ok' | 'failing' | 'unknown'
  last_checked_at: string | null
  last_detail: string | null
  /** event_loop while failing: what ran through the worst stalls (2026-11-13). */
  causes?: StallCauses | null
}

const TYPE_LABEL: Record<Monitor['type'], string> = {
  freshness: 'Data freshness',
  deploy_regression: 'Deploy regression',
  synthetic: 'Synthetic probe',
  ssl_cert: 'SSL certificate',
  // #1682 — a synthetic socket client measures write-to-delivery time.
  realtime: 'Realtime delivery',
  // Post-mortem 2026-10-23: each API process publishes its lag peaks and route rates.
  event_loop: 'Event-loop stall',
  route_spike: 'Route rate jump',
  delivery_node: 'Delivery by node',
  // Created from a Traffic Map node (#1124), not from this form.
  traffic: 'Traffic threshold'
}

const STATUS_DOT: Record<string, string> = {
  ok: 'bg-emerald-500',
  failing: 'bg-red-500',
  unknown: 'bg-slate-300'
}

interface Subscriber {
  id: number
  user: string
  first_name: string | null
  last_name: string | null
  email: string
}

function subName(s: Subscriber): string {
  return [s.first_name, s.last_name].filter(Boolean).join(' ') || s.email
}

/** Extra failing-flip recipients beyond the creator — chips + a user search. */
function SubscribersControl({ monitorId }: { monitorId: number }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')

  const { data: subs = [] } = useQuery<Subscriber[]>({
    queryKey: ['monitor-subs', monitorId],
    queryFn: () => api.get(`/monitors/${monitorId}/subscribers`).then((r) => r.data.data)
  })
  const { data: users = [] } = useQuery<
    Array<{
      id: string
      first_name: string | null
      last_name: string | null
      email: string
      role: string | null
    }>
  >({
    queryKey: ['monitor-sub-users', search],
    enabled: open,
    queryFn: () =>
      api
        .get('/users', { params: { search, limit: 30, sort: 'first_name' } })
        .then((r) => r.data.data ?? r.data),
    staleTime: 60_000
  })
  const { data: roleNames = {} } = useQuery<Record<string, string>>({
    queryKey: ['monitor-sub-roles'],
    enabled: open,
    staleTime: 300_000,
    queryFn: () =>
      api.get('/roles').then((r) => {
        const map: Record<string, string> = {}
        for (const role of (r.data.data ?? []) as Array<{ id: string; name: string }>) {
          map[String(role.id).toUpperCase()] = role.name
        }
        return map
      })
  })

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['monitor-subs', monitorId] })
  const add = useMutation({
    mutationFn: (user: string) => api.post(`/monitors/${monitorId}/subscribers`, { user }),
    onSuccess: invalidate
  })
  const drop = useMutation({
    mutationFn: (user: string) => api.delete(`/monitors/${monitorId}/subscribers/${user}`),
    onSuccess: invalidate
  })

  const subIds = new Set(subs.map((s) => s.user.toUpperCase()))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          title='Who gets notified when this monitor starts failing (besides the creator)'
          className={cn(
            'inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px]',
            subs.length > 0
              ? 'border-nvr-cyan/40 text-nvr-cyan'
              : 'border-slate-200 text-slate-500 hover:border-slate-300 dark:border-border dark:text-muted-foreground'
          )}
        >
          <Bell className='h-3 w-3' strokeWidth={2} />
          {subs.length > 0 ? subs.length : 'Subscribe'}
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-[420px] p-0'>
        <div className='border-b border-slate-100 px-3 py-2 dark:border-border'>
          <p className='text-[12px] font-semibold text-slate-700 dark:text-foreground'>
            Subscribers
          </p>
          <p className='text-[11px] text-slate-400'>
            Notified on a failing flip, alongside the creator.
          </p>
        </div>
        {subs.length > 0 && (
          <div className='flex flex-wrap gap-1 px-3 py-2'>
            {subs.map((s) => (
              <span
                key={s.id}
                className='inline-flex items-center gap-1 rounded-full bg-nvr-cyan/10 px-2 py-0.5 text-[11px] text-slate-700 dark:text-slate-200'
              >
                {subName(s)}
                <button
                  type='button'
                  onClick={() => drop.mutate(s.user)}
                  className='text-slate-400 hover:text-red-500'
                >
                  <X className='h-3 w-3' />
                </button>
              </span>
            ))}
          </div>
        )}
        <Command shouldFilter={false}>
          <CommandInput placeholder='Add a person…' value={search} onValueChange={setSearch} />
          <CommandList>
            <CommandEmpty>No matches.</CommandEmpty>
            <CommandGroup>
              {users
                .filter((u) => !subIds.has(u.id.toUpperCase()))
                .sort((a, b) =>
                  ([a.first_name, a.last_name].filter(Boolean).join(' ') || a.email).localeCompare(
                    [b.first_name, b.last_name].filter(Boolean).join(' ') || b.email
                  )
                )
                .map((u) => (
                  <CommandItem
                    key={u.id}
                    value={u.id}
                    onSelect={() => add.mutate(u.id)}
                    className='gap-2 text-[12px]'
                  >
                    <span className='min-w-0 flex-1 truncate whitespace-nowrap font-medium'>
                      {[u.first_name, u.last_name].filter(Boolean).join(' ') || u.email}
                    </span>
                    {u.role && roleNames[String(u.role).toUpperCase()] && (
                      <span className='shrink-0 whitespace-nowrap rounded-full bg-slate-100 px-1.5 py-px text-[10px] text-slate-500 dark:bg-muted dark:text-muted-foreground'>
                        {roleNames[String(u.role).toUpperCase()]}
                      </span>
                    )}
                    <span className='max-w-[45%] shrink-0 truncate whitespace-nowrap text-[10.5px] text-slate-400'>
                      {u.email}
                    </span>
                  </CommandItem>
                ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function rel(ts: string | null): string {
  if (!ts) return 'never'
  const diff = Date.now() - new Date(ts).getTime()
  if (diff < 60_000) return 'just now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
  return `${Math.floor(diff / 3_600_000)}h ago`
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className='block'>
      <span className='mb-1 block text-[11.5px] font-medium text-slate-600 dark:text-muted-foreground'>
        {label}
      </span>
      {children}
    </label>
  )
}

const inputCls =
  'h-8 w-full rounded-md border border-slate-200 bg-background px-2.5 text-[12.5px] text-slate-800 dark:border-border dark:text-foreground'

function CreateForm({ onDone }: { onDone: () => void }) {
  const [type, setType] = useState<Monitor['type']>('freshness')
  const [name, setName] = useState('')
  // freshness
  const [collection, setCollection] = useState('')
  const [maxAge, setMaxAge] = useState('24')
  // synthetic
  const [path, setPath] = useState('/api/health')
  const [latency, setLatency] = useState('5000')
  // deploy
  const [worsen, setWorsen] = useState('50')
  const [floorMs, setFloorMs] = useState('500')
  // ssl_cert
  const [sslHost, setSslHost] = useState('')
  const [warnDays, setWarnDays] = useState('30')
  // realtime
  const [rtThreshold, setRtThreshold] = useState('2000')
  // event_loop
  const [lagMs, setLagMs] = useState('1000')
  const [lagBreaches, setLagBreaches] = useState('3')
  // route_spike — sized for ~250 people online (≈120 req/s in total)
  const [spikeFactor, setSpikeFactor] = useState('5')
  const [spikeMinRps, setSpikeMinRps] = useState('20')
  const [spikeCeiling, setSpikeCeiling] = useState('')
  // delivery_node — blank = the SLO targets (Settings → SLOs)
  const [dlvGoodPct, setDlvGoodPct] = useState('')
  const [dlvMinSamples, setDlvMinSamples] = useState('20')

  const create = useMutation({
    mutationFn: () => {
      const config =
        type === 'freshness'
          ? { collection: collection.trim(), max_age_hours: Number(maxAge) || 24 }
          : type === 'synthetic'
            ? { path: path.trim(), latency_warn_ms: Number(latency) || 5000 }
            : type === 'ssl_cert'
              ? { host: sslHost.trim(), warn_days: Number(warnDays) || 30 }
              : type === 'realtime'
                ? { threshold_ms: Number(rtThreshold) || 2000 }
                : type === 'event_loop'
                  ? {
                      threshold_ms: Number(lagMs) || 1000,
                      breach_minutes: Number(lagBreaches) || 3,
                      window_minutes: 5
                    }
                  : type === 'route_spike'
                    ? {
                        factor: Number(spikeFactor) || 5,
                        min_rps: Number(spikeMinRps) || 20,
                        ...(Number(spikeCeiling) > 0 ? { ceiling_rps: Number(spikeCeiling) } : {})
                      }
                    : type === 'delivery_node'
                      ? {
                          window_minutes: 15,
                          min_samples: Number(dlvMinSamples) || 20,
                          ...(Number(dlvGoodPct) > 0 ? { good_pct: Number(dlvGoodPct) } : {})
                        }
                      : {
                          p95_worsen_pct: Number(worsen) || 50,
                          p95_floor_ms: Number(floorMs) >= 0 ? Number(floorMs) : 500
                        }
      return api.post('/monitors', { type, name: name.trim(), config })
    },
    onSuccess: () => {
      toast.success('Monitor created — first check runs within 5 minutes')
      onDone()
    },
    onError: (e: { response?: { data?: { error?: string } } }) =>
      toast.error(e.response?.data?.error ?? 'Create failed')
  })

  const canSave =
    name.trim().length > 0 &&
    (type === 'freshness'
      ? collection.trim().length > 0
      : type === 'synthetic'
        ? path.trim().length > 0
        : type === 'ssl_cert'
          ? sslHost.trim().length > 0
          : true)

  return (
    <div className='rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
      <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>New monitor</p>
      <div className='mt-3 grid max-w-[720px] grid-cols-1 gap-3 sm:grid-cols-3'>
        <div className='sm:col-span-3'>
          <Field label='Type'>
            <span className='inline-flex flex-wrap rounded-md border border-slate-200 p-0.5 dark:border-border'>
              {(Object.keys(TYPE_LABEL) as Monitor['type'][])
                .filter((t) => t !== 'traffic')
                .map((t) => (
                  <button
                    key={t}
                    type='button'
                    onClick={() => setType(t)}
                    className={cn(
                      'whitespace-nowrap rounded px-3 py-1 text-[11.5px] font-medium transition-colors',
                      type === t
                        ? 'bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                        : 'text-slate-400 hover:text-slate-600 dark:hover:text-slate-300'
                    )}
                  >
                    {TYPE_LABEL[t]}
                  </button>
                ))}
            </span>
          </Field>
        </div>
        <Field label='Name'>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder='Inventory feed'
            className={inputCls}
          />
        </Field>
        {type === 'freshness' && (
          <>
            <Field label='Collection'>
              <input
                value={collection}
                onChange={(e) => setCollection(e.target.value)}
                placeholder='inventory_levels'
                className={inputCls}
              />
            </Field>
            <Field label='Max age (hours)'>
              <input
                value={maxAge}
                onChange={(e) => setMaxAge(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'synthetic' && (
          <>
            <Field label='Path or URL'>
              <input value={path} onChange={(e) => setPath(e.target.value)} className={inputCls} />
            </Field>
            <Field label='Latency limit (ms)'>
              <input
                value={latency}
                onChange={(e) => setLatency(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'deploy_regression' && (
          <>
            <Field label='p95 worsens by (%)'>
              <input
                value={worsen}
                onChange={(e) => setWorsen(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
            <Field label='And p95 is at least (ms)'>
              <input
                value={floorMs}
                onChange={(e) => setFloorMs(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'realtime' && (
          <Field label='Delivery limit (ms)'>
            <input
              value={rtThreshold}
              onChange={(e) => setRtThreshold(e.target.value)}
              type='number'
              className={inputCls}
            />
          </Field>
        )}
        {type === 'event_loop' && (
          <>
            <Field label='Lag limit (ms)'>
              <input
                value={lagMs}
                onChange={(e) => setLagMs(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
            <Field label='Minutes over, of 5'>
              <input
                value={lagBreaches}
                onChange={(e) => setLagBreaches(e.target.value)}
                type='number'
                min={1}
                max={5}
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'route_spike' && (
          <>
            <Field label='Times its last hour'>
              <input
                value={spikeFactor}
                onChange={(e) => setSpikeFactor(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
            <Field label='And at least (req/s)'>
              <input
                value={spikeMinRps}
                onChange={(e) => setSpikeMinRps(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
            <Field label='Ceiling (req/s, optional)'>
              <input
                value={spikeCeiling}
                onChange={(e) => setSpikeCeiling(e.target.value)}
                type='number'
                placeholder='Off'
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'delivery_node' && (
          <>
            <Field label='Within target (%)'>
              <input
                value={dlvGoodPct}
                onChange={(e) => setDlvGoodPct(e.target.value)}
                type='number'
                placeholder='SLO target'
                className={inputCls}
              />
            </Field>
            <Field label='Minimum samples'>
              <input
                value={dlvMinSamples}
                onChange={(e) => setDlvMinSamples(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
          </>
        )}
        {type === 'ssl_cert' && (
          <>
            <Field label='Domain'>
              <input
                value={sslHost}
                onChange={(e) => setSslHost(e.target.value)}
                placeholder='app.example.com'
                className={inputCls}
              />
            </Field>
            <Field label='Warn (days before expiry)'>
              <input
                value={warnDays}
                onChange={(e) => setWarnDays(e.target.value)}
                type='number'
                className={inputCls}
              />
            </Field>
          </>
        )}
      </div>
      {type === 'freshness' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Fails when the collection's newest timestamp is older than the limit — catches an import
          pipeline that silently stopped delivering.
        </p>
      )}
      {type === 'deploy_regression' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Watches the API version. When a deploy lands it keeps the hour before, skips the first 10
          minutes (cold caches), then compares the next hour. It fails when p95 is worse by the
          percentage and at least the minimum, or when server errors rise by more than 5 points, and
          names the slowest routes.
        </p>
      )}
      {type === 'synthetic' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Requests the path every 5 minutes; a non-200 answer or a slow response fails the check.
        </p>
      )}
      {type === 'realtime' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Every 5 minutes a test connection inside the server joins a private room and a probe event
          goes out through the normal path (journal, Redis stream). Slow or missing delivery fails
          the check and raises an issue. Results also show on the Realtime console.
        </p>
      )}
      {type === 'event_loop' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Every API process records its worst event-loop lag each minute. Fails when any process was
          over the limit in that many of 5 consecutive minutes — the process is busy and every
          request and socket event on it waits. A single slow minute (a GC pause) never fires.
        </p>
      )}
      {type === 'route_spike' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Compares each route's requests per second, all API processes together, with its own last
          hour. Fails when a route runs that many times faster and above the floor for 2 minutes in
          a row while its share of all traffic at least doubles — a refetch storm, not a busy
          morning. The ceiling, when set, fails any route above it.
        </p>
      )}
      {type === 'delivery_node' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Reads the realtime delivery figures per API process over the last 15 minutes (the probe
          and real browsers' acknowledgements). Fails when any process delivers less than the target
          share of events within the SLO time — the overall SLO can look fine while one process
          lags.
        </p>
      )}
      {type === 'ssl_cert' && (
        <p className='mt-2 text-[11.5px] text-slate-400'>
          Reads the domain's TLS certificate on every sweep and fails when it is expired or inside
          the warning window — an expiring cert raises an issue and notifies you before it bites.
        </p>
      )}
      <div className='mt-3'>
        <button
          type='button'
          disabled={!canSave || create.isPending}
          onClick={() => create.mutate()}
          className='h-8 rounded-md bg-nvr-cyan px-4 text-[12.5px] font-medium text-white disabled:opacity-50'
        >
          {create.isPending ? 'Creating…' : 'Create monitor'}
        </button>
      </div>
    </div>
  )
}

export default function Monitors() {
  const qc = useQueryClient()
  // Not an administrator = a core.ops.view_health holder: they read monitors and their state;
  // creating, checking, pausing, deleting and subscribers stay with administrators.
  const { user } = useAuth()
  const isAdmin = !!user?.is_admin
  const [showCreate, setShowCreate] = useState(false)
  const [checking, setChecking] = useState<number | null>(null)

  const { data: monitors = [], isLoading } = useQuery<Monitor[]>({
    queryKey: ['ops-monitors'],
    queryFn: () => api.get('/monitors').then((r) => r.data.data),
    refetchInterval: 30_000
  })

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['ops-monitors'] })

  const checkNow = async (m: Monitor) => {
    setChecking(m.id)
    try {
      const r = await api.post(`/monitors/${m.id}/check`)
      const res = r.data.data as { status: string; detail: string }
      ;(res.status === 'failing' ? toast.error : toast.success)(res.detail, { duration: 8000 })
    } finally {
      setChecking(null)
      invalidate()
    }
  }

  const patch = useMutation({
    mutationFn: ({ id, body }: { id: number; body: Record<string, unknown> }) =>
      api.patch(`/monitors/${id}`, body),
    onSuccess: invalidate
  })
  const remove = useMutation({
    mutationFn: (id: number) => api.delete(`/monitors/${id}`),
    onSuccess: invalidate
  })

  const failing = monitors.filter((m) => m.is_active && m.last_status === 'failing')

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <HubToolbar
        description='Always-on checks, evaluated every 5 minutes: data freshness, post-deploy performance, synthetic probes, SSL certificates, realtime delivery, event-loop stalls and route rate jumps. Failures raise issues and notify the creator plus any subscribers.'
        actions={
          isAdmin && (
            <button
              type='button'
              onClick={() => setShowCreate((v) => !v)}
              className='h-8 rounded-md bg-nvr-cyan px-3.5 text-[12.5px] font-medium text-white'
            >
              {showCreate ? 'Close' : '＋ New monitor'}
            </button>
          )
        }
      />

      <div className='flex-1 space-y-4 overflow-y-auto p-6'>
        {showCreate && (
          <CreateForm
            onDone={() => {
              setShowCreate(false)
              invalidate()
            }}
          />
        )}

        {failing.length > 0 && (
          <div className='rounded-lg border border-red-200 bg-red-50/60 px-4 py-3 dark:border-red-500/30 dark:bg-red-500/5'>
            <p className='text-[12.5px] font-semibold text-red-700 dark:text-red-400'>
              {failing.length} monitor{failing.length === 1 ? '' : 's'} failing
            </p>
          </div>
        )}

        <div className='space-y-2'>
          {isLoading && <p className='text-[12px] text-slate-400'>Loading…</p>}
          {!isLoading && monitors.length === 0 && !showCreate && (
            <div className='rounded-lg border border-dashed border-slate-300 p-8 text-center dark:border-border'>
              <p className='text-[13px] font-medium text-slate-600 dark:text-foreground'>
                No monitors yet
              </p>
              <p className='mt-1 text-[12px] text-slate-400'>
                Start with a freshness check on an integration-fed collection, or a synthetic probe
                on /api/health.
              </p>
            </div>
          )}
          {monitors.map((m) => (
            <div
              key={m.id}
              className={cn(
                'flex flex-wrap items-start gap-3 rounded-lg border bg-white px-4 py-3 dark:bg-card',
                m.last_status === 'failing' && m.is_active
                  ? 'border-red-200 dark:border-red-500/30'
                  : 'border-slate-200 dark:border-border',
                !m.is_active && 'opacity-60'
              )}
            >
              <span
                className={cn(
                  'mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full',
                  STATUS_DOT[m.last_status]
                )}
              />
              {/* Wraps the actions under the text on a phone instead of squeezing it. */}
              <div className='min-w-[min(100%,240px)] flex-1'>
                <p className='text-[13px] font-medium text-slate-800 dark:text-foreground'>
                  {m.name}
                  <span className='ml-2 rounded-full bg-slate-100 px-2 py-px text-[10.5px] font-medium text-slate-500 dark:bg-muted dark:text-muted-foreground'>
                    {TYPE_LABEL[m.type]}
                  </span>
                </p>
                {m.causes && m.last_status === 'failing' && <StallCausePanel causes={m.causes} />}
                <p className='mt-0.5 whitespace-pre-wrap text-[12px] text-slate-500 dark:text-muted-foreground'>
                  {m.last_detail
                    ? detailWithoutCause(
                        m.last_detail,
                        m.last_status === 'failing' ? (m.causes ?? null) : null
                      )
                    : 'Not checked yet'}
                </p>
                <p className='mt-0.5 text-[11px] text-slate-400'>
                  Checked {rel(m.last_checked_at)}
                </p>
              </div>
              {isAdmin ? (
                <div className='flex shrink-0 flex-wrap items-center gap-2'>
                  <SubscribersControl monitorId={m.id} />
                  <button
                    type='button'
                    disabled={checking === m.id}
                    onClick={() => checkNow(m)}
                    className='inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-600 hover:border-slate-300 disabled:opacity-50 dark:border-border dark:text-muted-foreground'
                  >
                    <RefreshCw
                      className={cn('h-3 w-3', checking === m.id && 'animate-spin')}
                      strokeWidth={2}
                    />
                    Check now
                  </button>
                  <button
                    type='button'
                    onClick={() => patch.mutate({ id: m.id, body: { is_active: !m.is_active } })}
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-[11px] font-medium',
                      m.is_active
                        ? 'border-emerald-300 text-emerald-700 dark:border-emerald-500/40 dark:text-emerald-400'
                        : 'border-slate-200 text-slate-400 dark:border-border'
                    )}
                  >
                    {m.is_active ? 'Active' : 'Paused'}
                  </button>
                  <button
                    type='button'
                    onClick={() => {
                      if (window.confirm(`Delete monitor "${m.name}"?`)) remove.mutate(m.id)
                    }}
                    className='text-[13px] text-slate-300 transition-colors hover:text-red-500'
                  >
                    ✕
                  </button>
                </div>
              ) : (
                !m.is_active && (
                  <span className='shrink-0 rounded-full border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-500 dark:border-border dark:text-muted-foreground'>
                    Paused
                  </span>
                )
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
