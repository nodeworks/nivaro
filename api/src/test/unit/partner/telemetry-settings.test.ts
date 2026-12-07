import { describe, expect, it, vi } from 'vitest'

const cfg = vi.hoisted(() => ({ workspaces: new Map<string, unknown>() }))
vi.mock('../../../services/partner/config.js', () => ({
  partnerConfig: async () => ({ workspaces: cfg.workspaces, hosts: [], views: new Map() })
}))

const {
  normalizePartnerTelemetry,
  PARTNER_TELEMETRY_DEFAULTS,
  partnerTelemetryFor,
  validatePartnerTelemetryPatch
} = await import('../../../services/partner/telemetry-settings.js')

describe('partner workspace telemetry settings', () => {
  it('null gives the defaults', () => {
    expect(normalizePartnerTelemetry(null)).toEqual({
      rum: true,
      crash: true,
      pageviews: true,
      replay: 'follow',
      insights_audience: 'org_admins'
    })
    expect(normalizePartnerTelemetry(undefined)).toEqual(PARTNER_TELEMETRY_DEFAULTS)
    expect(normalizePartnerTelemetry('not json')).toEqual(PARTNER_TELEMETRY_DEFAULTS)
    expect(normalizePartnerTelemetry([1, 2])).toEqual(PARTNER_TELEMETRY_DEFAULTS)
  })

  it('normalize drops unknown keys and fixes a bad replay value to follow', () => {
    expect(
      normalizePartnerTelemetry(
        JSON.stringify({ rum: false, replay: 'sometimes', extra: 1, insights_audience: 'members' })
      )
    ).toEqual({
      rum: false,
      crash: true,
      pageviews: true,
      replay: 'follow',
      insights_audience: 'members'
    })
    // A non-boolean switch falls back to its default too.
    expect(normalizePartnerTelemetry({ crash: 'no', pageviews: 0 }).crash).toBe(true)
  })

  it('normalize never hands out the shared defaults object', () => {
    const a = normalizePartnerTelemetry(null)
    a.rum = false
    expect(PARTNER_TELEMETRY_DEFAULTS.rum).toBe(true)
  })

  it('validate refuses replay "sometimes"', () => {
    expect(() => validatePartnerTelemetryPatch({ replay: 'sometimes' })).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'INVALID_TELEMETRY' })
    )
  })

  it('validate refuses an unknown key, a non-object and a non-boolean switch', () => {
    for (const bad of [{ nope: true }, [], 'x', null, { rum: 'yes' }, { insights_audience: 'all' }])
      expect(() => validatePartnerTelemetryPatch(bad)).toThrow(
        expect.objectContaining({ code: 'INVALID_TELEMETRY' })
      )
  })

  it('validate fills the keys a patch leaves out with the defaults', () => {
    expect(validatePartnerTelemetryPatch({ replay: 'off' })).toEqual({
      ...PARTNER_TELEMETRY_DEFAULTS,
      replay: 'off'
    })
  })

  it('partnerTelemetryFor reads the cached partner config; an unknown workspace gets the defaults', async () => {
    cfg.workspaces.set('aaaaaaaa-1111-4111-8111-111111111111', {
      telemetry: { ...PARTNER_TELEMETRY_DEFAULTS, rum: false }
    })
    expect((await partnerTelemetryFor('AAAAAAAA-1111-4111-8111-111111111111')).rum).toBe(false)
    expect(await partnerTelemetryFor('bbbbbbbb-1111-4111-8111-111111111111')).toEqual(
      PARTNER_TELEMETRY_DEFAULTS
    )
  })
})
