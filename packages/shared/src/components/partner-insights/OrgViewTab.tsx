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

/** A day key (UTC "YYYY-MM-DD") in words: "Mon 7 Dec". */
const dayWords = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC'
  })
/** Under a bar: weekday and date on a week ("Tue 1"), date and month on a month. */
const dayShort = (day: string, month: boolean) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(
    undefined,
    month
      ? { day: 'numeric', month: 'short', timeZone: 'UTC' }
      : { weekday: 'short', day: 'numeric', timeZone: 'UTC' }
  )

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
  const acted = d.activity.reduce((n, a) => n + a.count, 0)
  // Every few days on a long window, every day on a week (a rolling week touches 8 calendar days).
  const labelEvery = d.activity_by_day.length > 10 ? 7 : 1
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
            { value: 7, label: '7 days' },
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
      {sessions === 0 && views === 0 && acted > 0 && (
        <p className='-mt-2 text-[12px] text-slate-500 dark:text-muted-foreground'>
          Sessions and page views come from the portal’s own page reports, and none arrived in this
          period. The activity below is counted on the server.
        </p>
      )}
      <div className='grid gap-4 lg:grid-cols-2'>
        <Section title='Activity'>
          {d.activity.length === 0 ? (
            <Quiet>No activity in this period.</Quiet>
          ) : (
            <>
              <ol className='relative mb-3 flex items-end gap-[3px]' aria-label='Actions per day'>
                {d.activity_by_day.map((x, i) => (
                  <li key={x.day} className='flex min-w-[3px] flex-1 flex-col items-stretch gap-1'>
                    <span className='sr-only'>
                      {dayWords(x.day)}: {fmtCount(x.count)}
                    </span>
                    <span aria-hidden='true' className='flex h-16 items-end'>
                      <span
                        className='w-full rounded-sm bg-nvr-cyan/70'
                        style={{ height: `${Math.max(4, (100 * x.count) / busiest)}%` }}
                        data-tip={`${dayWords(x.day)}: ${fmtCount(x.count)}`}
                      />
                    </span>
                    <span
                      aria-hidden='true'
                      className='h-3 truncate text-center text-[10px] leading-3 text-slate-500 dark:text-muted-foreground'
                    >
                      {(d.activity_by_day.length - 1 - i) % labelEvery === 0
                        ? dayShort(x.day, labelEvery > 1)
                        : ''}
                    </span>
                  </li>
                ))}
              </ol>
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
            {d.speed.load_p75_ms == null
              ? 'No page timings arrived in this period.'
              : `Pages load in ${fmtMs(d.speed.load_p75_ms)} for most visits (3 in 4).`}
          </p>
          {d.speed.load_p75_ms == null ? null : d.speed.slowest.length === 0 ? (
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
