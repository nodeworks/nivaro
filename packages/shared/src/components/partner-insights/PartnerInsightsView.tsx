import { useQuery } from '@tanstack/react-query'
import { Activity } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNivaroClient } from '../../context'
import { cn } from '../../lib/utils'
import { SimpleSelect } from '../ui/SimpleSelect'
import { fetchOrgView, fetchSummary } from './api'
import { OnlineTab } from './OnlineTab'
import { OrgViewTab } from './OrgViewTab'
import { OverviewTab } from './OverviewTab'
import { PeopleTab } from './PeopleTab'
import { SessionsTab } from './SessionsTab'
import { TrailTab } from './TrailTab'
import { Quiet } from './ui'

export interface PartnerInsightsViewProps {
  workspaceId: string
  /** Heading; default "Partner insights" (hosts pass their own noun, e.g. "Vendor insights"). */
  title?: string
  /** Where the replay player opens a recording (an admin URL). */
  replayHref: (recordingId: string) => string
  /** Where a crash's issue opens. */
  crashHref: (issueId: number) => string
  /** The Traffic Map's partner portals lens, when the host links to it. */
  trafficMapHref?: string
}

const TABS = [
  { key: 'overview', label: 'Overview', org: false },
  { key: 'online', label: 'Online', org: false },
  { key: 'people', label: 'People', org: true },
  { key: 'trail', label: 'Trail', org: true },
  { key: 'sessions', label: 'Sessions & crashes', org: true },
  { key: 'org', label: 'What the company sees', org: true }
] as const
type TabKey = (typeof TABS)[number]['key']

type UrlState = { tab: TabKey; org: string; user: string; days: 1 | 7 | 14; sdays: 1 | 7 }

function readUrl(): UrlState {
  const p = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search)
  const tab = TABS.find((t) => t.key === p.get('pi_tab'))?.key ?? 'overview'
  const days = Number(p.get('pi_days'))
  const sdays = Number(p.get('pi_sdays'))
  return {
    tab,
    org: p.get('pi_org') ?? '',
    user: p.get('pi_user') ?? '',
    days: days === 1 || days === 14 ? days : 7,
    sdays: sdays === 1 ? 1 : 7
  }
}

function writeUrl(s: UrlState): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  const set = (k: string, v: string | null) =>
    v ? url.searchParams.set(k, v) : url.searchParams.delete(k)
  set('pi_tab', s.tab === 'overview' ? null : s.tab)
  set('pi_org', s.org || null)
  set('pi_user', s.user || null)
  set('pi_days', s.days === 7 ? null : String(s.days))
  set('pi_sdays', s.sdays === 7 ? null : String(s.sdays))
  window.history.replaceState(window.history.state, '', url)
}

/**
 * Partner insights for administrators: every company of a partner workspace — a summary,
 * who is online, a company's people, its trail, its recorded sessions and crashes, and the
 * company's own Team insights page as its people see it. Reads the admin partner insights routes
 * only; state lives in the URL (pi_tab, pi_org, pi_user, pi_days, pi_sdays).
 */
export function PartnerInsightsView({
  workspaceId,
  title = 'Partner insights',
  replayHref,
  crashHref,
  trafficMapHref
}: PartnerInsightsViewProps) {
  const client = useNivaroClient()
  const [s, setS] = useState<UrlState>(readUrl)
  const update = useCallback((patch: Partial<UrlState>) => {
    setS((prev) => {
      const next = { ...prev, ...patch }
      writeUrl(next)
      return next
    })
  }, [])
  const summary = useQuery({
    queryKey: ['partner-insights', workspaceId, 'summary', s.days],
    queryFn: () => fetchSummary(client, workspaceId, s.days),
    staleTime: 30_000
  })
  const orgs = summary.data?.orgs ?? []
  // A company tab needs a company: the first one until someone picks.
  const org = s.org || orgs[0]?.org_id || ''
  const people = useQuery({
    queryKey: ['partner-insights', workspaceId, 'org', org, 7],
    queryFn: () => fetchOrgView(client, workspaceId, org, 7),
    enabled: !!org && (s.tab === 'trail' || s.tab === 'sessions'),
    staleTime: 30_000
  })
  const tab = TABS.find((t) => t.key === s.tab) ?? TABS[0]
  useEffect(() => {
    // A person belongs to one company: picking another company forgets them.
    if (s.user && people.data && !people.data.people.some((p) => p.user_id === s.user))
      update({ user: '' })
  }, [people.data, s.user, update])

  return (
    <div className='grid min-w-0 gap-4' data-partner-insights={workspaceId}>
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div className='flex min-w-0 items-center gap-2'>
          <Activity className='h-4 w-4 shrink-0 text-nvr-cyan' aria-hidden='true' />
          <h2 className='truncate text-[15px] font-semibold text-slate-900 dark:text-foreground'>
            {title}
          </h2>
        </div>
        {trafficMapHref && (
          <a
            href={trafficMapHref}
            className='text-[12px] font-medium text-slate-600 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:text-muted-foreground'
          >
            Live traffic on the Traffic Map
          </a>
        )}
      </div>
      <div
        role='tablist'
        aria-label={title}
        className='-mx-1 flex gap-1 overflow-x-auto px-1 [scrollbar-width:none]'
      >
        {TABS.map((t) => (
          <button
            key={t.key}
            type='button'
            role='tab'
            aria-selected={t.key === tab.key}
            onClick={() => update({ tab: t.key })}
            className={cn(
              'shrink-0 rounded-md px-2.5 py-1.5 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
              t.key === tab.key
                ? 'bg-slate-900 text-white dark:bg-foreground dark:text-background'
                : 'text-slate-600 hover:bg-slate-100 dark:text-muted-foreground dark:hover:bg-muted'
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab.org && (
        <div className='flex flex-wrap items-center gap-2'>
          <SimpleSelect
            ariaLabel='Company'
            value={org}
            onChange={(v) => update({ org: v, user: '' })}
            options={orgs.map((o) => ({ value: o.org_id, label: o.org_name || 'Unnamed company' }))}
            className='h-8 w-full text-[12.5px] sm:w-64'
          />
          {(tab.key === 'trail' || tab.key === 'sessions') && (
            <SimpleSelect
              ariaLabel='Person'
              value={s.user}
              onChange={(v) => update({ user: v })}
              options={[
                { value: '', label: 'Everyone' },
                ...(people.data?.people ?? []).map((p) => ({
                  value: p.user_id,
                  label: p.name || 'Unknown person'
                }))
              ]}
              className='h-8 w-full text-[12.5px] sm:w-56'
            />
          )}
        </div>
      )}
      <div role='tabpanel' className='min-w-0'>
        {tab.key === 'overview' ? (
          <OverviewTab
            workspaceId={workspaceId}
            days={s.days}
            onDays={(d) => update({ days: d })}
            onPickOrg={(o) => update({ org: o, user: '', tab: 'people' })}
          />
        ) : tab.key === 'online' ? (
          <OnlineTab workspaceId={workspaceId} />
        ) : !org ? (
          <Quiet>
            {summary.isLoading ? 'Loading companies…' : 'No companies in this workspace yet.'}
          </Quiet>
        ) : tab.key === 'people' ? (
          <PeopleTab
            workspaceId={workspaceId}
            org={org}
            onPickPerson={(u) => update({ user: u, tab: 'trail' })}
          />
        ) : tab.key === 'trail' ? (
          <TrailTab workspaceId={workspaceId} org={org} user={s.user || null} />
        ) : tab.key === 'sessions' ? (
          <SessionsTab
            workspaceId={workspaceId}
            org={org}
            user={s.user || null}
            days={s.sdays}
            onDays={(d) => update({ sdays: d })}
            replayHref={replayHref}
            crashHref={crashHref}
          />
        ) : (
          <OrgViewTab workspaceId={workspaceId} org={org} />
        )}
      </div>
    </div>
  )
}
