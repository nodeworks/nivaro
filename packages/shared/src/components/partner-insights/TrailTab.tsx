import { useInfiniteQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { formatDateTime } from '../../lib/utils'
import { QueryErrorState } from '../QueryErrorState'
import { fetchTrail, type TrailRow } from './api'
import { actionWords, Loading, Quiet, Section } from './ui'

const PAGE = 50

/** The picked company's trail (and one person's when picked), newest first, "Load older". */
export function TrailTab({
  workspaceId,
  org,
  user
}: {
  workspaceId: string
  org: string
  user: string | null
}) {
  const client = useNivaroClient()
  const q = useInfiniteQuery({
    queryKey: ['partner-insights', workspaceId, 'trail', org, user ?? ''],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      fetchTrail(client, workspaceId, {
        org,
        user: user ?? undefined,
        before: pageParam || undefined,
        limit: PAGE
      }),
    getNextPageParam: (last: TrailRow[]) =>
      last.length < PAGE ? undefined : (last[last.length - 1]?.at ?? undefined)
  })
  const rows = q.data?.pages.flat() ?? []
  return (
    <Section title={user ? "This person's trail" : 'Trail'}>
      {q.isError ? (
        <QueryErrorState error={q.error} what='the trail' onRetry={() => q.refetch()} />
      ) : q.isLoading ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Quiet>Nothing in the last 30 days.</Quiet>
      ) : (
        <>
          <ol className='grid gap-0'>
            {rows.map((r, i) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: rows of one second can match; the list only grows at the end
                key={`${r.at}-${r.action}-${i}`}
                className='grid gap-x-3 border-b border-slate-100 py-1.5 text-[12px] last:border-b-0 sm:grid-cols-[160px_1fr] dark:border-border'
                data-pi-trail={r.source}
              >
                <span className='tabular-nums text-slate-500 dark:text-muted-foreground'>
                  {formatDateTime(r.at)}
                </span>
                <span className='min-w-0 text-slate-800 dark:text-foreground'>
                  <span className='font-medium'>{r.user_name || 'Someone'}</span>{' '}
                  {r.source === 'partner' ? actionWords(r.action).toLowerCase() : r.action}
                  {r.collection ? (
                    <span className='text-slate-500 dark:text-muted-foreground'>
                      {' '}
                      · {r.collection}
                      {r.item ? ` #${r.item}` : ''}
                    </span>
                  ) : null}
                  {r.text ? (
                    <span className='block truncate text-slate-500 dark:text-muted-foreground'>
                      {r.text}
                    </span>
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
          {q.hasNextPage && (
            <div className='pt-3 text-center'>
              <button
                type='button'
                onClick={() => void q.fetchNextPage()}
                disabled={q.isFetchingNextPage}
                className='rounded-md border border-slate-200 px-3 py-1.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:opacity-50 dark:border-border dark:text-foreground dark:hover:bg-muted'
              >
                {q.isFetchingNextPage ? 'Loading…' : 'Load older'}
              </button>
            </div>
          )}
        </>
      )}
    </Section>
  )
}
