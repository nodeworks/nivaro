/**
 * A partner workspace's telemetry switches (migration 607, nivaro_partner_workspaces.telemetry,
 * JSON text; NULL = the defaults). They decide what the partner telemetry doorway
 * (/api/partner/telemetry/*) stores for that workspace's people and who of an organisation sees
 * its Team insights:
 *   rum / crash / pageviews  store page timings / crash reports / page views (off = accepted and
 *                            dropped, the portal stays quiet);
 *   replay                   follow = the instance's own replay settings; off = never; errors =
 *                            error clips only; full = continuous recording (the instance's daily
 *                            byte cap and masking still apply);
 *   insights_audience        org_admins = an organisation's admins only; members = every member.
 */
export type PartnerTelemetrySettings = {
  rum: boolean
  crash: boolean
  pageviews: boolean
  replay: 'follow' | 'off' | 'errors' | 'full'
  insights_audience: 'org_admins' | 'members'
}

export const PARTNER_TELEMETRY_DEFAULTS: Readonly<PartnerTelemetrySettings> = Object.freeze({
  rum: true,
  crash: true,
  pageviews: true,
  replay: 'follow',
  insights_audience: 'org_admins'
})

const REPLAY: readonly PartnerTelemetrySettings['replay'][] = ['follow', 'off', 'errors', 'full']
const AUDIENCE: readonly PartnerTelemetrySettings['insights_audience'][] = ['org_admins', 'members']
const SWITCHES = ['rum', 'crash', 'pageviews'] as const
const KEYS: ReadonlySet<string> = new Set([...SWITCHES, 'replay', 'insights_audience'])

function objectOf(raw: unknown): Record<string, unknown> | null {
  let v = raw
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return null
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/** The stored value, cleaned: unknown keys dropped, a bad value → that key's default. Never throws. */
export function normalizePartnerTelemetry(raw: unknown): PartnerTelemetrySettings {
  const o = objectOf(raw) ?? {}
  const out: PartnerTelemetrySettings = { ...PARTNER_TELEMETRY_DEFAULTS }
  for (const k of SWITCHES) if (typeof o[k] === 'boolean') out[k] = o[k] as boolean
  if (REPLAY.includes(o.replay as never))
    out.replay = o.replay as PartnerTelemetrySettings['replay']
  if (AUDIENCE.includes(o.insights_audience as never))
    out.insights_audience = o.insights_audience as PartnerTelemetrySettings['insights_audience']
  return out
}

/** The admin routes' coded error shape (membership.ts partnerAdminError), kept local: config.ts
 *  imports this module, so it imports nothing that imports config.ts. */
const refuse = (message: string) =>
  Object.assign(new Error(message), { code: 'INVALID_TELEMETRY', statusCode: 400 })

/**
 * An admin's telemetry value (the whole object; keys it leaves out take their defaults). Throws
 * 400 INVALID_TELEMETRY with a plain sentence on an unknown key or a bad value.
 */
export function validatePartnerTelemetryPatch(raw: unknown): PartnerTelemetrySettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw refuse('Telemetry settings must be an object.')
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o))
    if (!KEYS.has(k))
      throw refuse(
        'Telemetry settings take rum, crash, pageviews, replay and insights_audience only.'
      )
  for (const k of SWITCHES)
    if (o[k] !== undefined && typeof o[k] !== 'boolean')
      throw refuse(`Telemetry ${k} must be true or false.`)
  if (o.replay !== undefined && !REPLAY.includes(o.replay as never))
    throw refuse('Telemetry replay is follow, off, errors or full.')
  if (o.insights_audience !== undefined && !AUDIENCE.includes(o.insights_audience as never))
    throw refuse('Telemetry insights_audience is org_admins or members.')
  return normalizePartnerTelemetry(o)
}

/** The telemetry settings of `workspaceId`, from the cached partner config (30 s). An unknown
 *  workspace gets the defaults. Throws when the config read fails. */
export async function partnerTelemetryFor(workspaceId: string): Promise<PartnerTelemetrySettings> {
  // Imported when called: config.ts imports this module (normalizePartnerTelemetry).
  const { partnerConfig } = await import('./config.js')
  const cfg = await partnerConfig()
  const ws = cfg.workspaces.get(String(workspaceId).toLowerCase())
  return ws?.telemetry ? { ...ws.telemetry } : normalizePartnerTelemetry(null)
}
