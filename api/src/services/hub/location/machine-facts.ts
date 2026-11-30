// Hub deploy location (AWS), machine runs (loccost): what AWS says about a box, read live, and
// the two judgements the runs rest on. Pure but for the reads (tests hand in fakes).
//
//   recoveryOf  a spot location whose box AWS took back: the box is gone, terminated, or stopped
//               with AWS's own spot reason. Never a stop a person made, never the watch's row
//               alone (it can be five minutes old): Retry machine reads the box at plan and start.
//   provenGone  the old box can never run its stacks again: gone, terminated (or terminating), or
//               stopped with its spot request cancelled or closed (so AWS cannot start it). Anything
//               else — running, stopping, a stopped on-demand box, an open spot request — is not.

export interface InstanceSeen {
  /** EC2's state name: pending | running | stopping | stopped | shutting-down | terminated. */
  status: string
  /** EC2's state reason code (Server.SpotInstanceShutdown, Client.UserInitiatedShutdown …). */
  reason: string | null
  /** The persistent spot request behind a spot box. */
  spot_request: string | null
  /** The box's own public address (not the elastic IP), while it has one. */
  public_ip: string | null
}

const GONE = new Set(['terminated', 'shutting-down'])

export function recoveryOf(spot: boolean, seen: InstanceSeen | null): boolean {
  if (!spot) return false
  if (!seen) return true
  const s = seen.status.toLowerCase()
  if (GONE.has(s)) return true
  return (s === 'stopped' || s === 'stopping') && /^Server\.SpotInstance/.test(seen.reason ?? '')
}

export function provenGone(seen: InstanceSeen | null, spotRequestState: string | null): boolean {
  if (!seen) return true
  const s = seen.status.toLowerCase()
  if (GONE.has(s)) return true
  if (s !== 'stopped' || !seen.spot_request) return false
  return (
    spotRequestState == null || spotRequestState === 'cancelled' || spotRequestState === 'closed'
  )
}

/** One sentence for the plan and the row: the box as AWS has it. */
export function seenWords(seen: InstanceSeen | null): string {
  if (!seen) return 'gone'
  return seen.reason ? `${seen.status} (${seen.reason})` : seen.status
}

/** The box as AWS has it now (null = no longer listed, or terminated). */
export async function readInstanceLive(
  connectionId: number,
  region: string,
  externalId: string
): Promise<InstanceSeen | null> {
  const { awsCtxForConnection } = await import('../providers/aws/reads.js')
  const { ensureCoreProviders } = await import('../providers/index.js')
  const { getProvider } = await import('../providers/registry.js')
  const { isNotFound } = await import('../providers/aws/client.js')
  ensureCoreProviders()
  const adapter = getProvider('aws')
  if (!adapter) throw new Error('The AWS provider is not available.')
  const { ctx } = await awsCtxForConnection(connectionId)
  try {
    const o = await adapter.observe({ ...ctx, region }, 'aws.ec2_instance', externalId)
    if (!o) return null
    const f = (o.fields ?? {}) as Record<string, unknown>
    const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
    return {
      status: String(o.status ?? 'unknown'),
      reason: str(f.state_reason),
      spot_request: str(f.spot_request),
      public_ip: str(f.public_ip)
    }
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

/** The state of a spot request (null = no longer listed). */
export async function readSpotRequest(
  connectionId: number,
  region: string,
  requestId: string
): Promise<string | null> {
  const { awsCtxForConnection } = await import('../providers/aws/reads.js')
  const { spotRequestState } = await import('../providers/aws/spot.js')
  const { ctx } = await awsCtxForConnection(connectionId)
  return spotRequestState(ctx, region, requestId)
}
