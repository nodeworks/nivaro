import { useQuery } from '@tanstack/react-query'
import { useNivaroClient } from '../../context'
import { QueryErrorState } from '../QueryErrorState'
import { fetchOrgView, fetchTraffic } from './api'
import { ago, CELL_R, fmtCount, LINK, Loading, PresenceDot, Quiet, ROW, Section, Table } from './ui'

/** The picked company's people: requests and errors (4 h), sessions, last active. */
export function PeopleTab({
  workspaceId,
  org,
  onPickPerson
}: {
  workspaceId: string
  org: string
  onPickPerson: (user: string) => void
}) {
  const client = useNivaroClient()
  const view = useQuery({
    queryKey: ['partner-insights', workspaceId, 'org', org, 7],
    queryFn: () => fetchOrgView(client, workspaceId, org, 7),
    staleTime: 30_000
  })
  const traffic = useQuery({
    queryKey: ['partner-insights', workspaceId, 'traffic', 240],
    queryFn: () => fetchTraffic(client, workspaceId, 240),
    staleTime: 30_000
  })
  const byPerson = new Map(
    (
      traffic.data?.orgs.find((o) => o.org_id.toUpperCase() === org.toUpperCase())?.persons ?? []
    ).map((p) => [p.user_id.toUpperCase(), p])
  )
  return (
    <Section title='People'>
      {view.isError ? (
        <QueryErrorState error={view.error} what='these people' onRetry={() => view.refetch()} />
      ) : view.isLoading || !view.data ? (
        <Loading />
      ) : view.data.people.length === 0 ? (
        <Quiet>This company has no people yet.</Quiet>
      ) : (
        <Table head={['Person', 'Requests (4 h)', 'Errors (4 h)', 'Sessions (7 d)', 'Last active']}>
          {view.data.people.map((p) => {
            const t = byPerson.get(p.user_id.toUpperCase())
            return (
              <tr key={p.user_id} className={ROW} data-pi-person={p.user_id}>
                <td className='py-1.5 pr-3'>
                  <span className='flex min-w-0 items-center gap-2'>
                    <PresenceDot state={p.presence} />
                    <button type='button' className={LINK} onClick={() => onPickPerson(p.user_id)}>
                      {p.name || 'Unknown person'}
                    </button>
                    {p.is_org_admin && (
                      <span className='rounded border border-slate-200 px-1 text-[10.5px] text-slate-500 dark:border-border dark:text-muted-foreground'>
                        Admin
                      </span>
                    )}
                  </span>
                </td>
                <td className={CELL_R}>{fmtCount(t?.requests ?? 0)}</td>
                <td className={CELL_R}>{fmtCount(t?.errors ?? 0)}</td>
                <td className={CELL_R}>{fmtCount(p.sessions)}</td>
                <td className={CELL_R}>{ago(p.last_active)}</td>
              </tr>
            )
          })}
        </Table>
      )}
    </Section>
  )
}
