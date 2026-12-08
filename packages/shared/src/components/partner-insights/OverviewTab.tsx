import { useQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { QueryErrorState } from '../QueryErrorState'
import { fetchSummary } from './api'
import {
  ago,
  CELL_R,
  fmtCount,
  fmtMs,
  LINK,
  Loading,
  Quiet,
  ROW,
  Section,
  Segmented,
  Table
} from './ui'

/** One row per organisation of the workspace: who was active and how their requests went. */
export function OverviewTab({
  workspaceId,
  days,
  onDays,
  onPickOrg
}: {
  workspaceId: string
  days: 1 | 7 | 14
  onDays: (d: 1 | 7 | 14) => void
  onPickOrg: (org: string) => void
}) {
  const client = useNivaroClient()
  const q = useQuery({
    queryKey: ['partner-insights', workspaceId, 'summary', days],
    queryFn: () => fetchSummary(client, workspaceId, days),
    staleTime: 30_000
  })
  return (
    <Section
      title='Companies'
      aside={
        <Segmented
          label='Period'
          value={days}
          onChange={onDays}
          options={[
            { value: 1, label: 'Today' },
            { value: 7, label: '7 days' },
            { value: 14, label: '14 days' }
          ]}
        />
      }
    >
      {q.isError ? (
        <QueryErrorState error={q.error} what='partner insights' onRetry={() => q.refetch()} />
      ) : q.isLoading || !q.data ? (
        <Loading />
      ) : q.data.orgs.length === 0 ? (
        <Quiet>No companies in this workspace yet.</Quiet>
      ) : (
        <Table
          head={[
            'Company',
            'People active',
            'Sessions',
            'Requests',
            'Slowest 5%',
            'Failed requests',
            'Crashes',
            'Last active'
          ]}
        >
          {q.data.orgs.map((o) => (
            <tr key={o.org_id} className={ROW} data-pi-org={o.org_id}>
              <td className='py-1.5 pr-3'>
                <button type='button' className={LINK} onClick={() => onPickOrg(o.org_id)}>
                  {o.org_name || 'Unnamed company'}
                </button>
                {o.status !== 'active' && (
                  <span className='ml-1.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
                    {o.status}
                  </span>
                )}
              </td>
              <td className={CELL_R}>{fmtCount(o.active_people)}</td>
              <td className={CELL_R}>{fmtCount(o.sessions)}</td>
              <td className={CELL_R}>{fmtCount(o.requests)}</td>
              <td className={CELL_R}>{fmtMs(o.p95_ms)}</td>
              <td className={CELL_R}>{fmtCount(o.errors_4xx + o.errors_5xx)}</td>
              <td className={CELL_R}>{fmtCount(o.crashes)}</td>
              <td className={CELL_R}>{ago(o.last_active_at)}</td>
            </tr>
          ))}
        </Table>
      )}
    </Section>
  )
}
