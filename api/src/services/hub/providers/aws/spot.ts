import { awsQuery } from './client.js'
import { child, items, text } from './ec2.js'
import type { AwsCtx } from './reads.js'

/**
 * EC2 spot reads for the Hub's deploy locations (Hub program 2, loccost): the current spot price
 * of an instance type in a region. `DescribeSpotPriceHistory` with a start time of now answers the
 * price in force in each availability zone; the Hub averages the newest price per zone. Never a
 * write; "no price" is null, never a throw of its own.
 */

const PRODUCT = 'Linux/UNIX'

/** Each zone's newest price (USD an hour) from a DescribeSpotPriceHistory answer, averaged. */
export function averageNewestSpotPrice(
  rows: Array<{ zone: string; price: number; at: string }>
): number | null {
  const newest = new Map<string, { price: number; at: string }>()
  for (const r of rows) {
    if (!r.zone || !Number.isFinite(r.price) || r.price <= 0) continue
    const have = newest.get(r.zone)
    if (!have || r.at > have.at) newest.set(r.zone, { price: r.price, at: r.at })
  }
  if (!newest.size) return null
  const sum = [...newest.values()].reduce((n, x) => n + x.price, 0)
  return Math.round((sum / newest.size) * 1_000_000) / 1_000_000
}

/** The spot price of `instanceType` in `region` now, in US dollars an hour; null when none. */
export async function spotPriceHourly(
  ctx: AwsCtx,
  region: string,
  instanceType: string
): Promise<number | null> {
  const r = await awsQuery(
    ctx,
    'ec2',
    'DescribeSpotPriceHistory',
    {
      InstanceType: [instanceType],
      ProductDescription: [PRODUCT],
      StartTime: new Date().toISOString(),
      MaxResults: 100
    },
    { region }
  )
  const rows = items(r.spotPriceHistorySet).map((i) => ({
    zone: text(child(i, 'availabilityZone')),
    price: Number(text(child(i, 'spotPrice'))),
    at: text(child(i, 'timestamp'))
  }))
  return averageNewestSpotPrice(rows)
}

/**
 * The state of a spot request (open | active | closed | cancelled | failed), or null when AWS no
 * longer lists it (a cancelled request disappears after a while).
 */
export async function spotRequestState(
  ctx: AwsCtx,
  region: string,
  requestId: string
): Promise<string | null> {
  try {
    const r = await awsQuery(
      ctx,
      'ec2',
      'DescribeSpotInstanceRequests',
      { SpotInstanceRequestId: [requestId] },
      { region }
    )
    const item = items(r.spotInstanceRequestSet)[0]
    return item ? text(child(item, 'state')) || null : null
  } catch (e) {
    if (/InvalidSpotInstanceRequestID/.test(String((e as { code?: unknown })?.code ?? '')))
      return null
    throw e
  }
}
