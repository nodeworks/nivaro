import { CloudLightning } from 'lucide-react'
import { cents } from '../costs/cost-api'
import type { SpotSaving } from './locations-api'

/**
 * A spot machine in a location plan (loccost): the expected saving against on demand and what
 * spot means. Shown on Add AWS location's review and the new-machine panel.
 */
export function SpotPlanNote({ spot }: { spot: SpotSaving | null }) {
  return (
    <div
      role='note'
      className='flex items-start gap-2.5 rounded-md border border-sky-200 bg-sky-50 px-3 py-2.5 dark:border-sky-900/60 dark:bg-sky-950/30'
    >
      <CloudLightning
        className='mt-0.5 h-4 w-4 shrink-0 text-sky-700 dark:text-sky-300'
        aria-hidden
      />
      <div className='min-w-0 space-y-1'>
        <p className='m-0 text-[13px] font-semibold text-sky-950 dark:text-sky-100'>
          Spot machine
          {spot?.saving_monthly_cents != null && spot.saving_pct != null
            ? ` · about ${cents(spot.saving_monthly_cents)} a month less (${spot.saving_pct}% off)`
            : ''}
        </p>
        <p className='m-0 text-[12px] text-sky-900 dark:text-sky-200'>
          {spot?.words ??
            'The spot price could not be read just now. Spot never bills above the on-demand price.'}{' '}
          AWS may stop the machine at any time and starts it again when capacity returns. The Hub
          tells the owners and offers a new machine meanwhile. Production is never placed here.
        </p>
      </div>
    </div>
  )
}
