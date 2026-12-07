import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useNivaroClient } from '../../context'
import { formatDateTime } from '../../lib/utils'
import { QueryErrorState } from '../QueryErrorState'
import { fetchOrgView, type InsightMetric } from './api'
import { actionWords, fmtCount, fmtMs, Loading, Quiet, Section, Segmented } from './ui'

const metric = (m: InsightMetric) =>
  m.value == null
    ? '—'
    : m.unit === 'hours'
      ? `${m.value.toFixed(1)} h`
      : m.unit === 'percent'
        ? `${Math.round(m.value)}%`
        : fmtCount(m.value)

/** The company's own Team insights page, read-only: exactly what its people see. */
export function OrgViewTab({ workspaceId, org }: { workspaceId: string; org: string }) {
  const client = useNivaroClient()
  const [days, setDays] = useState<7 | 30>(7)
  const q = useQuery({
    queryKey: ['partner-insights', workspaceId, 'org', org, days],
    queryFn: () => fetchOrgView(client, workspaceId, org, days),
    staleTime: 30_000
  })
  if (q.isError)
    return (
      <QueryErrorState error={q.error} what='this company’s view' onRetry={() => q.refetch()} />
    )
  if (q.isLoading || !q.data) return <Loading />
  const d = q.data
  const sessions = d.people.reduce((n, p) => n + p.sessions, 0)
  const views = d.people.reduce((n, p) => n + p.page_views, 0)
  const figures: Array<{ key: string; label: string; value: string }> = [
    { key: 'sessions', label: 'Sessions', value: fmtCount(sessions) },
    { key: 'views', label: 'Page views', value: fmtCount(views) },
    ...d.extra.map((m) => ({ key: m.key, label: m.label, value: metric(m) }))
  ]
  const busiest = Math.max(1, ...d.activity_by_day.map((x) => x.count))
  return (
    <div className='grid gap-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <p className='text-[12px] text-slate-500 dark:text-muted-foreground'>
          The company’s own Team insights page, as its people see it.
        </p>
        <Segmented
          label='Period'
          value={days}
          onChange={setDays}
          options={[
            { value: 7, label: 'This week' },
            { value: 30, label: '30 days' }
          ]}
        />
      </div>
      <dl className='flex flex-wrap gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-border dark:bg-border'>
        {figures.map((f) => (
          <div
            key={f.key}
            className='min-w-[140px] flex-1 bg-white px-3 py-2.5 dark:bg-card'
            data-pi-figure={f.key}
          >
            <dt className='truncate text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              {f.label}
            </dt>
            <dd className='text-[18px] font-semibold tabular-nums text-slate-900 dark:text-foreground'>
              {f.value}
            </dd>
          </div>
        ))}
      </dl>
      <div className='grid gap-4 lg:grid-cols-2'>
        <Section title='Activity'>
          {d.activity.length === 0 ? (
            <Quiet>No activity in this period.</Quiet>
          ) : (
            <>
              <div className='mb-3 flex h-16 items-end gap-[3px]' aria-hidden='true'>
                {d.activity_by_day.map((x) => (
                  <span
                    key={x.day}
                    className='min-w-[3px] flex-1 rounded-sm bg-nvr-cyan/70'
                    style={{ height: `${Math.max(4, (100 * x.count) / busiest)}%` }}
                    data-tip={`${x.day}: ${x.count}`}
                  />
                ))}
              </div>
              <ul className='grid gap-1 text-[12px]'>
                {d.activity.map((a) => (
                  <li key={a.action} className='flex justify-between gap-2'>
                    <span className='text-slate-700 dark:text-foreground'>
                      {actionWords(a.action)}
                    </span>
                    <span className='tabular-nums text-slate-500 dark:text-muted-foreground'>
                      {fmtCount(a.count)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Section>
        <Section title='Page speed'>
          <p className='mb-2 text-[12px] text-slate-700 dark:text-foreground'>
            Pages load in {fmtMs(d.speed.load_p75_ms)} for most visits (3 in 4).
          </p>
          {d.speed.slowest.length === 0 ? (
            <Quiet>Not enough visits to name slow pages.</Quiet>
          ) : (
            <ul className='grid gap-1 text-[12px]'>
              {d.speed.slowest.map((s) => (
                <li key={s.route} className='flex min-w-0 justify-between gap-2'>
                  <span className='min-w-0 truncate font-mono text-[11.5px] text-slate-700 dark:text-foreground'>
                    {s.route}
                  </span>
                  <span className='shrink-0 tabular-nums text-slate-500 dark:text-muted-foreground'>
                    {fmtMs(s.p75_ms)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
      <Section title='Problems the team hit'>
        {d.crashes.length === 0 ? (
          <Quiet>No problems in this period.</Quiet>
        ) : (
          <ul className='grid gap-1 text-[12px]'>
            {d.crashes.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: one crash can repeat in the same second
              <li key={`${c.at}-${i}`} className='min-w-0'>
                <span className='block truncate text-slate-800 dark:text-foreground'>
                  {c.message}
                </span>
                <span className='block truncate text-slate-500 dark:text-muted-foreground'>
                  {c.user_name || 'Someone'} · {c.screen} · {formatDateTime(c.at)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}
