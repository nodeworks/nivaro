// Hub deploy location (AWS), spot machines (Hub program 2, loccost): what a spot box is expected
// to cost against the same box on demand. Pure but for the one price read it is handed. The
// on-demand figure is the plan's own estimate line of the instance (the list price, never hashed);
// the spot figure is DescribeSpotPriceHistory's newest price (providers/aws/spot.ts).

/** Hours in the month every Hub estimate uses (providers/aws/pricing.ts HOURS_PER_MONTH). */
const HOURS_PER_MONTH = 730

export interface SpotSaving {
  /** USD an hour, null when AWS gave no spot price for the type in the region. */
  spot_hourly_usd: number | null
  on_demand_monthly_cents: number | null
  spot_monthly_cents: number | null
  saving_monthly_cents: number | null
  /** Whole percent of the on-demand price saved; null when either price is unknown. */
  saving_pct: number | null
  /** One plain sentence for the plan. */
  words: string
}

export const centsWords = (cents: number) =>
  `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`

/** The saving of a spot box whose on-demand compute is `onDemandCents` a month. */
export function spotSavingOf(
  onDemandCents: number | null,
  spotHourlyUsd: number | null
): SpotSaving {
  const spotCents =
    spotHourlyUsd != null && Number.isFinite(spotHourlyUsd) && spotHourlyUsd > 0
      ? Math.round(spotHourlyUsd * 100 * HOURS_PER_MONTH)
      : null
  const known = onDemandCents != null && spotCents != null
  // Spot never bills above on demand (the request's ceiling), so the saving is never negative.
  const saving = known ? Math.max(0, (onDemandCents as number) - (spotCents as number)) : null
  const pct =
    known && (onDemandCents as number) > 0
      ? Math.round(((saving as number) / (onDemandCents as number)) * 100)
      : null
  const words =
    saving != null && pct != null
      ? `About ${centsWords(saving)} a month less than on demand (${pct}% off, at today's spot price of ${centsWords(spotCents as number)} a month). The spot price moves; it never goes above the on-demand price.`
      : spotCents == null
        ? 'AWS gave no spot price for this type in this region just now, so the saving is not known. Spot never bills above the on-demand price.'
        : 'The on-demand price of this type is not known here, so the saving is not known.'
  return {
    spot_hourly_usd: spotCents == null ? null : spotHourlyUsd,
    on_demand_monthly_cents: onDemandCents,
    spot_monthly_cents: spotCents,
    saving_monthly_cents: saving,
    saving_pct: pct,
    words
  }
}

/**
 * The saving of a spot plan: the on-demand compute of the type (the plan's own estimate of a bare
 * instance of that type — no root disk, no transfer — so only compute is compared) against the
 * spot price read now. Either read failing leaves that figure unknown, never the plan.
 */
export async function spotSaving(
  input: { connection_id: number; region: string; instance_type: string },
  reads: {
    onDemandMonthlyCents(): Promise<number | null>
    spotPrice?: (a: {
      connectionId: number
      region: string
      instanceType: string
    }) => Promise<number | null>
  }
): Promise<SpotSaving> {
  const onDemand = await reads.onDemandMonthlyCents().catch(() => null)
  const price = reads.spotPrice
    ? await reads
        .spotPrice({
          connectionId: input.connection_id,
          region: input.region,
          instanceType: input.instance_type
        })
        .catch(() => null)
    : null
  return spotSavingOf(onDemand, price)
}
