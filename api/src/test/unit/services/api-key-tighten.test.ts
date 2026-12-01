import { describe, expect, it } from 'vitest'
import { apiKeyLoosening } from '../../../services/api-key-tighten.js'

// core.api_keys.create_own: a holder changing their own key may only tighten it.

const narrowed = {
  scopes: JSON.stringify([{ collection: 'orders', actions: ['read', 'update'] }]),
  scope_restrictions: JSON.stringify([{ dimension: 'zone', values: [1, 2] }]),
  ip_allowlist: JSON.stringify(['10.0.0.1', '10.0.0.2']),
  rate_limit_per_minute: 60,
  expires_at: '2027-01-01T00:00:00.000Z',
  sandbox: 1,
  is_active: 0
}

describe('apiKeyLoosening', () => {
  it('lets every tightening through', () => {
    expect(
      apiKeyLoosening(narrowed, {
        name: 'renamed',
        scopes: [{ collection: 'orders', actions: ['read'] }],
        scope_restrictions: [
          { dimension: 'zone', values: [1] },
          { dimension: 'region', values: ['east'] }
        ],
        ip_allowlist: ['10.0.0.1'],
        rate_limit_per_minute: 30,
        expires_at: '2026-12-31T00:00:00.000Z',
        sandbox: true,
        is_active: false
      })
    ).toBeNull()
  })

  it.each([
    ['scopes', { scopes: [{ collection: 'orders', actions: ['*'] }] }],
    ['scopes', { scopes: [{ collection: 'payroll', actions: ['read'] }] }],
    ['scopes', { scopes: [] }],
    ['scope_restrictions', { scope_restrictions: [] }],
    ['scope_restrictions', { scope_restrictions: [{ dimension: 'zone', values: [1, 3] }] }],
    ['ip_allowlist', { ip_allowlist: [] }],
    ['ip_allowlist', { ip_allowlist: ['10.0.0.9'] }],
    ['rate_limit_per_minute', { rate_limit_per_minute: null }],
    ['rate_limit_per_minute', { rate_limit_per_minute: 120 }],
    ['expires_at', { expires_at: null }],
    ['expires_at', { expires_at: '2028-01-01T00:00:00.000Z' }],
    ['sandbox', { sandbox: false }],
    ['is_active', { is_active: true }]
  ])('refuses loosening %s', (field, body) => {
    expect(apiKeyLoosening(narrowed, body)).toBe(field)
  })

  it('a key with nothing set may be narrowed any way', () => {
    expect(
      apiKeyLoosening(
        { scopes: null, is_active: 1 },
        {
          scopes: [{ collection: 'orders', actions: ['read'] }],
          ip_allowlist: ['10.0.0.1'],
          rate_limit_per_minute: 10,
          scope_restrictions: [{ dimension: 'zone', values: [1] }],
          expires_at: '2027-01-01T00:00:00.000Z'
        }
      )
    ).toBeNull()
  })
})
