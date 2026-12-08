import { useQuery } from '@tanstack/react-query'
import { PlayCircle, TriangleAlert } from 'lucide-react'
import { useNivaroClient } from '../../context'
import { formatDateTime } from '../../lib/utils'
import { QueryErrorState } from '../QueryErrorState'
import { fetchSessions } from './api'
import { fmtCount, Loading, Quiet, Section, Segmented } from './ui'

/** The picked company's (or person's) recorded sessions and crashes, linked to the player. */
export function SessionsTab({
  workspaceId,
  org,
  user,
  days,
  onDays,
  replayHref,
  crashHref
}: {
  workspaceId: string
  org: string
  user: string | null
  days: 1 | 7
  onDays: (d: 1 | 7) => void
  replayHref: (recordingId: string) => string
  crashHref: (issueId: number) => string
}) {
  const client = useNivaroClient()
  const q = useQuery({
    queryKey: ['partner-insights', workspaceId, 'sessions', org, user ?? '', days],
    queryFn: () => fetchSessions(client, workspaceId, { org, user: user ?? undefined, days }),
    staleTime: 30_000
  })
  const period = (
    <Segmented
      label='Period'
      value={days}
      onChange={onDays}
      options={[
        { value: 1, label: 'Today' },
        { value: 7, label: '7 days' }
      ]}
    />
  )
  if (q.isError)
    return (
      <Section title='Sessions and crashes' aside={period}>
        <QueryErrorState error={q.error} what='sessions' onRetry={() => q.refetch()} />
      </Section>
    )
  const when = days === 1 ? 'today' : 'in the last 7 days'
  return (
    <div className='grid gap-3'>
      <div className='flex justify-end'>{period}</div>
      <div className='grid gap-4 lg:grid-cols-2'>
        <Section title='Recorded sessions'>
          {q.isLoading || !q.data ? (
            <Loading />
          ) : q.data.replays.length === 0 ? (
            <Quiet>No recorded sessions {when}.</Quiet>
          ) : (
            <ul className='grid gap-1'>
              {q.data.replays.map((r) => (
                <li key={r.id} className='min-w-0' data-pi-replay={r.id}>
                  <a
                    href={replayHref(r.id)}
                    className='flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-[12px] hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:hover:bg-muted/40'
                  >
                    <PlayCircle className='h-3.5 w-3.5 shrink-0 text-nvr-cyan' aria-hidden='true' />
                    <span className='min-w-0 flex-1 truncate font-medium text-slate-800 dark:text-foreground'>
                      {r.user_name || 'Unknown person'}
                      {r.clip && (
                        <span className='ml-1.5 text-[11px] font-normal text-slate-500 dark:text-muted-foreground'>
                          error clip
                        </span>
                      )}
                    </span>
                    <span className='shrink-0 tabular-nums text-slate-500 dark:text-muted-foreground'>
                      {formatDateTime(r.started_at)} · {fmtCount(r.event_count)} events
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title='Crashes'>
          {q.isLoading || !q.data ? (
            <Loading />
          ) : q.data.crashes.length === 0 ? (
            <Quiet>No crashes {when}.</Quiet>
          ) : (
            <ul className='grid gap-1'>
              {q.data.crashes.map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: one issue can repeat in the same second
                <li
                  key={`${c.issue_id}-${c.at}-${i}`}
                  className='min-w-0'
                  data-pi-crash={c.issue_id}
                >
                  <a
                    href={crashHref(c.issue_id)}
                    className='flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-[12px] hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:hover:bg-muted/40'
                  >
                    <TriangleAlert
                      className='mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500'
                      aria-hidden='true'
                    />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate font-medium text-slate-800 dark:text-foreground'>
                        {c.title || 'Crash'}
                      </span>
                      <span className='block truncate text-slate-500 dark:text-muted-foreground'>
                        {c.user_name || 'Someone'} · {c.screen} · {formatDateTime(c.at)}
                      </span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </div>
  )
}
