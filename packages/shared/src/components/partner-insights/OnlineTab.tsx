import { useQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { QueryErrorState } from '../QueryErrorState'
import { fetchPartnerOnline, fetchSummary } from './api'
import { ago, Loading, PresenceDot, Quiet, Section } from './ui'

/** Partner people online now (the staff presence list's partner rows), by company. */
export function OnlineTab({ workspaceId }: { workspaceId: string }) {
  const client = useNivaroClient()
  const orgs = useQuery({
    queryKey: ['partner-insights', workspaceId, 'summary', 1],
    queryFn: () => fetchSummary(client, workspaceId, 1),
    staleTime: 30_000
  })
  const online = useQuery({
    queryKey: ['partner-insights', 'online'],
    queryFn: () => fetchPartnerOnline(client),
    refetchInterval: 20_000
  })
  const ours = new Set((orgs.data?.orgs ?? []).map((o) => o.org_id.toUpperCase()))
  const rows = (online.data ?? []).filter(
    (r) => r.partner && ours.has(r.partner.org_id.toUpperCase())
  )
  const groups = new Map<string, typeof rows>()
  for (const r of rows) {
    const k = r.partner?.org_name || 'Unnamed company'
    groups.set(k, [...(groups.get(k) ?? []), r])
  }
  return (
    <Section title='Online now'>
      {online.isError || orgs.isError ? (
        <QueryErrorState
          error={online.error ?? orgs.error}
          what='who is online'
          onRetry={() => {
            void online.refetch()
            void orgs.refetch()
          }}
        />
      ) : online.isLoading || orgs.isLoading ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Quiet>Nobody from these companies is online.</Quiet>
      ) : (
        <div className='grid gap-4 sm:grid-cols-2'>
          {[...groups.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([org, people]) => (
              <div key={org} className='min-w-0'>
                <h4 className='mb-1 text-[12px] font-semibold text-slate-700 dark:text-foreground'>
                  {org}
                </h4>
                <ul className='grid gap-1'>
                  {people.map((p) => {
                    const state = p.is_idle || p.away ? 'idle' : 'online'
                    return (
                      <li
                        key={p.user_id}
                        className='flex min-w-0 items-center gap-2 text-[12px]'
                        data-pi-online={p.user_id}
                      >
                        <PresenceDot state={state} />
                        <span className='min-w-0 flex-1 truncate text-slate-800 dark:text-foreground'>
                          {p.display_name || 'Unknown person'}
                        </span>
                        <span className='shrink-0 text-slate-500 dark:text-muted-foreground'>
                          {state === 'idle' ? 'Idle · ' : ''}
                          {ago(p.last_active)}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
        </div>
      )}
    </Section>
  )
}
