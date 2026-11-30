import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() }
}))

const { CREATE_COPY, extraNamesList, extraNamesProblem, MAX_EXTRA_NAMES, namesHint } = await import(
  './create-api'
)

// Full domains: the "Extra names (redirect to the main name)" input and its zone-aware hint.

describe('extra names as typed', () => {
  it('splits on commas, spaces and lines; lower case, each once', () => {
    expect(extraNamesList(' WWW.Nivaro.dev, old.nivaro.dev\nwww.nivaro.dev. ')).toEqual([
      'www.nivaro.dev',
      'old.nivaro.dev'
    ])
    expect(extraNamesList('')).toEqual([])
  })

  it('says what is wrong: too many, or not a host name', () => {
    expect(extraNamesProblem('www.nivaro.dev')).toBe('')
    expect(extraNamesProblem('not_a name')).toMatch(/not a host name/)
    const five = Array.from({ length: MAX_EXTRA_NAMES + 1 }, (_, i) => `n${i}.nivaro.dev`).join(',')
    expect(extraNamesProblem(five)).toBe(`At most ${MAX_EXTRA_NAMES} extra names`)
  })
})

describe('namesHint', () => {
  it('on an AWS location names its domain and the managed zones, and the certificate rule', () => {
    expect(
      namesHint(
        {
          domain: 'apps.example.com',
          zones: ['example.com', 'nivaro.dev'],
          tls_mode: 'letsencrypt'
        },
        'apps.example.com'
      )
    ).toBe('Under apps.example.com, example.com, nivaro.dev (each bare domain works too).')
    expect(
      namesHint({ domain: 'apps.example.com', zones: [], tls_mode: 'load_balancer' }, null)
    ).toMatch(/own certificate on the load balancer/)
  })

  it('on a plain Docker driver: one label under its wildcard', () => {
    expect(namesHint(null, 'apps.example.com')).toBe('One label under apps.example.com.')
  })
})

describe('copy for the new refusals', () => {
  it('reads as words, never a code', () => {
    for (const c of ['BAD_EXTRA_NAMES', 'EXTRA_NAMES_UNSUPPORTED', 'CERTIFICATE_NOT_ISSUED']) {
      expect(CREATE_COPY[c]?.title, c).toBeTruthy()
      expect(CREATE_COPY[c]?.title, c).not.toMatch(/\b[A-Z]{3,}_[A-Z0-9_]+\b/)
    }
  })
})
