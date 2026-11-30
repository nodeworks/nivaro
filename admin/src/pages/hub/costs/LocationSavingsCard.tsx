import { ChevronRight } from 'lucide-react'
import { Link } from 'react-router'
import { SectionCard, ToneChip } from '../hub-parts'
import { useLocationCosts } from '../locations/loccost-api'
import { cents } from './cost-api'

/**
 * Costs → Now (loccost): deploy locations with a right-size suggestion or a spot machine AWS
 * stopped, each a link to its page (Cheaper machine card). Administrators only; nothing to say
 * renders nothing.
 */
export function LocationSavingsCard() {
  const q = useLocationCosts()
  const rows = (q.data ?? []).filter(
    (r) => r.suggestions > 0 || r.spot_state === 'interrupted' || r.production_on_spot
  )
  if (!rows.length) return null
  const total = rows.reduce((n, r) => n + r.saving_monthly_cents, 0)
  return (
    <SectionCard
      title='Deploy location machines'
      description={
        total > 0
          ? `Right-sizing could save about ${cents(total)} a month (on-demand list prices). Each suggestion rests on at least 14 days of usage.`
          : 'Suggestions and spot machines that need a look.'
      }
    >
      <ul className='m-0 list-none p-0'>
        {rows.map((r) => (
          <li
            key={r.build_id}
            className='border-b border-slate-100 last:border-0 dark:border-border/60'
          >
            <Link
              to={`/hub/drivers/aws/${r.build_id}`}
              className='flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[12.5px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50'
            >
              <span className='font-medium text-slate-900 dark:text-foreground'>{r.name}</span>
              {r.spot_state === 'interrupted' && (
                <ToneChip compact tone='down'>
                  degraded: spot machine stopped
                </ToneChip>
              )}
              {r.production_on_spot && (
                <ToneChip compact tone='warn'>
                  production on spot
                </ToneChip>
              )}
              {r.suggestions > 0 && (
                <span className='text-slate-600 dark:text-slate-300'>
                  {r.suggestions} suggestion{r.suggestions === 1 ? '' : 's'}
                  {r.saving_monthly_cents > 0
                    ? ` · up to ${cents(r.saving_monthly_cents)} a month less`
                    : ''}
                </span>
              )}
              <ChevronRight
                className='ml-auto h-3.5 w-3.5 text-slate-400 dark:text-muted-foreground'
                aria-hidden
              />
            </Link>
          </li>
        ))}
      </ul>
    </SectionCard>
  )
}
