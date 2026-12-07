import { useQuery } from '@tanstack/react-query'
import { Building2, ChevronRight, Crosshair } from 'lucide-react'
import { useState } from 'react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { useTrafficMap } from '../context'
import { fmtCount } from '../EventTicker'
import { Empty } from '../Inspector'
import { pagePanels } from '../registry/pagePanels'
import { register } from '../registry/registry'
import { toolbarItems } from '../registry/toolbarItems'
import { ago, createStore, inPage, TAG, useStore } from './b1-shared'
import { following } from './follow-person'
import { BTN } from './shared'
import { useFrozenSnapshotId } from './snapshots'

/**
 * Partner portals lens: requests from partner organisations (outside people signed in on a
 * partner host) in the map window, per workspace → organisation → person, with each
 * organisation's busiest routes. Read from GET /traffic-map/partner-portal (the request log of
 * the workspace's partner members; staff never appear). Opened from the More menu; "Follow"
 * hands a person to the follow-person lens. Not kept in snapshots: the figures are read live.
 */
export interface PartnerTrafficPerson {
  user_id: string
  name: string
  requests: number
  errors: number
  last_at: string
}
export interface PartnerTrafficOrg {
  org_id: string
  org_name: string
  people: number
  requests: number
  p50_ms: number | null
  p95_ms: number | null
  errors_4xx: number
  errors_5xx: number
  top_routes: Array<{ route: string; n: number; p95_ms: number | null }>
  persons: PartnerTrafficPerson[]
}
export interface PartnerPortalWorkspace {
  workspace_id: string
  workspace_name: string
  noun: { one: string; many: string }
  traffic: { orgs: PartnerTrafficOrg[]; truncated?: boolean }
}

export const partnerPortalOpen = createStore(false)

const ms = (v: number | null) =>
  v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`

/** The follow-person caller key of a person (`u<ID>`, upper case). */
export const followKeyOf = (userId: string) => `u${userId.toUpperCase()}`

function MenuItem() {
  const open = useStore(partnerPortalOpen)
  return (
    <button
      type='button'
      id='tm-partner-portal-toggle'
      aria-pressed={open}
      onClick={() => partnerPortalOpen.set(!open)}
      title='Requests from partner organisations, by organisation and person'
      className={cn(
        BTN,
        open && 'border-[var(--tm-accent)] bg-[var(--tm-accent-soft)] text-[var(--tm-accent-ink)]'
      )}
    >
      <Building2 className='h-3.5 w-3.5' aria-hidden='true' />
      Partner portals
    </button>
  )
}

function OrgRow({ org }: { org: PartnerTrafficOrg }) {
  const [open, setOpen] = useState(false)
  const errors = org.errors_4xx + org.errors_5xx
  return (
    <li
      className='min-w-0 border-t border-[var(--tm-line-2)] first:border-t-0'
      data-tm-pp-org={org.org_id}
    >
      <button
        type='button'
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className='flex w-full min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 px-1 py-1.5 text-left text-[12px] hover:bg-[var(--tm-card-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan'
      >
        <span className='flex min-w-0 flex-1 basis-40 items-center gap-1 font-semibold'>
          <ChevronRight
            className={cn(
              'h-3.5 w-3.5 shrink-0 text-[var(--tm-muted)] transition-transform duration-150 ease-out',
              open && 'rotate-90'
            )}
            aria-hidden='true'
          />
          <span className='truncate'>{org.org_name || 'Unnamed organisation'}</span>
        </span>
        <span className='shrink-0 pl-[18px] tabular-nums text-[var(--tm-fg-2)]'>
          {fmtCount(org.people)} {org.people === 1 ? 'person' : 'people'} ·{' '}
          <span data-tm-pp-requests=''>{fmtCount(org.requests)}</span>{' '}
          {org.requests === 1 ? 'request' : 'requests'} · p95 {ms(org.p95_ms)}
          {errors > 0 && (
            <span
              className={cn(
                TAG,
                'ml-1.5',
                org.errors_5xx > 0 &&
                  'border-[var(--tm-error)] bg-[var(--tm-error-soft)] text-[var(--tm-error-ink)]'
              )}
            >
              {org.errors_5xx > 0 ? `${fmtCount(org.errors_5xx)} 5xx` : ''}
              {org.errors_5xx > 0 && org.errors_4xx > 0 ? ' · ' : ''}
              {org.errors_4xx > 0 ? `${fmtCount(org.errors_4xx)} 4xx` : ''}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className='grid gap-3 px-1 pb-2.5 pl-5 min-[900px]:grid-cols-2'>
          <div className='min-w-0'>
            <h4 className='mb-1 text-[11.5px] font-medium text-[var(--tm-muted)]'>People</h4>
            <ul className='grid gap-1'>
              {org.persons.map((p) => (
                <li
                  key={p.user_id}
                  className='flex min-w-0 flex-wrap items-center justify-between gap-x-2 text-[12px]'
                  data-tm-pp-person={p.user_id}
                >
                  <span className='min-w-0 truncate'>{p.name || 'Unknown person'}</span>
                  <span className='flex shrink-0 items-center gap-2 tabular-nums text-[var(--tm-fg-2)]'>
                    {fmtCount(p.requests)} req
                    {p.errors > 0 ? ` · ${fmtCount(p.errors)} err` : ''} · {ago(p.last_at)}
                    <button
                      type='button'
                      className={BTN}
                      onClick={() =>
                        following.set({
                          key: followKeyOf(p.user_id),
                          name: p.name || 'Unknown person'
                        })
                      }
                      aria-label={`Follow ${p.name || 'this person'}`}
                    >
                      <Crosshair className='h-3 w-3' aria-hidden='true' />
                      Follow
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className='min-w-0'>
            <h4 className='mb-1 text-[11.5px] font-medium text-[var(--tm-muted)]'>
              Busiest routes
            </h4>
            <ul className='grid gap-0.5 text-[11.5px] text-[var(--tm-fg-2)]'>
              {org.top_routes.map((r) => (
                <li key={r.route} className='flex min-w-0 justify-between gap-2'>
                  <span className='min-w-0 truncate font-mono text-[11px]'>{r.route}</span>
                  <span className='shrink-0 tabular-nums'>
                    {fmtCount(r.n)} · p95 {ms(r.p95_ms)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </li>
  )
}

/** The lens body, without the page context (tested on its own). */
export function PartnerPortalsView({
  data,
  loading,
  failed,
  frozen,
  span
}: {
  data: PartnerPortalWorkspace[] | undefined
  loading: boolean
  failed?: boolean
  frozen?: boolean
  span: string
}) {
  if (frozen) return <Empty>Not kept in snapshots: partner traffic is read live.</Empty>
  if (loading) return <Empty>Loading…</Empty>
  if (failed && !data) return <Empty>Partner traffic did not load. It tries again shortly.</Empty>
  if (!data?.length) return <Empty>No partner workspaces are set up.</Empty>
  return (
    <div className='grid gap-4'>
      {data.map((ws) => {
        const requests = ws.traffic.orgs.reduce((n, o) => n + o.requests, 0)
        return (
          <section key={ws.workspace_id} className='min-w-0' data-tm-pp-workspace={ws.workspace_id}>
            <h3 className='mb-1 flex flex-wrap items-baseline gap-x-2 text-[12.5px] font-semibold'>
              {ws.workspace_name}
              <span className='text-[11.5px] font-normal tabular-nums text-[var(--tm-muted)]'>
                {fmtCount(ws.traffic.orgs.length)}{' '}
                {ws.traffic.orgs.length === 1 ? 'organisation' : 'organisations'} ·{' '}
                {fmtCount(requests)} {requests === 1 ? 'request' : 'requests'}
              </span>
            </h3>
            {ws.traffic.orgs.length === 0 ? (
              <Empty>
                No requests from {ws.noun.many} in the last {span}.
              </Empty>
            ) : (
              <ul className='rounded-md border border-[var(--tm-line-2)]'>
                {ws.traffic.orgs.map((o) => (
                  <OrgRow key={o.org_id} org={o} />
                ))}
              </ul>
            )}
            {ws.traffic.truncated && (
              <p className='mt-1 text-[11.5px] text-[var(--tm-muted)]'>
                Busy window: the newest 50,000 requests are counted.
              </p>
            )}
          </section>
        )
      })}
    </div>
  )
}

function Panel() {
  const open = useStore(partnerPortalOpen)
  const { win, paused, ready } = useTrafficMap()
  const frozen = useFrozenSnapshotId()
  const q = useQuery({
    queryKey: ['traffic-map', 'partner-portal', win],
    queryFn: async () =>
      (await api.get('/traffic-map/partner-portal', { params: { window: win } })).data
        .data as PartnerPortalWorkspace[],
    enabled: open && ready && !frozen,
    refetchInterval: paused ? false : 15_000,
    staleTime: 10_000
  })
  if (!open) return null
  const span = win >= 900 ? '15 min' : win >= 300 ? '5 min' : '1 min'
  return (
    <section
      className='min-w-0 rounded-lg border border-[var(--tm-line)] bg-[var(--tm-card)]'
      aria-label='Partner portals'
      id='tm-partner-portal'
    >
      <div className='flex flex-wrap items-start justify-between gap-3 border-b border-[var(--tm-line-2)] px-3.5 py-2'>
        <div className='min-w-0'>
          <h2 className='text-[13px] font-semibold'>Partner portals</h2>
          <p className='text-[11.5px] text-[var(--tm-muted)]'>
            Requests from partner organisations in the last {span}, by organisation and person.
          </p>
        </div>
        <button type='button' className={BTN} onClick={() => partnerPortalOpen.set(false)}>
          Close
        </button>
      </div>
      <div className='px-3.5 py-3'>
        <PartnerPortalsView
          data={q.data}
          loading={q.isLoading}
          failed={q.isError}
          frozen={!!frozen}
          span={span}
        />
      </div>
    </section>
  )
}

register(toolbarItems, {
  id: 'partner-portal',
  order: 61,
  slot: 'menu',
  Component: inPage(MenuItem)
})
register(pagePanels, { id: 'partner-portal', order: 6, wide: true, Component: inPage(Panel) })
