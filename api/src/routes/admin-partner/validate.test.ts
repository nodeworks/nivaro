import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { checkedFrontendOrigin, checkedHostname, instanceHosts } from './validate.js'

// The own-host refusal list is a REFUSAL list: more names only refuse more admin input. It holds
// the trusted request host (lib/trust-proxy.ts) and every raw X-Forwarded-Host entry and the Host
// header besides, so a name the instance answers on through any proxy hop is never taken as a
// partner host or front-end origin.

const req = (headers: Record<string, string | string[]>, peer = '203.0.113.9') =>
  ({ headers, socket: { remoteAddress: peer } }) as unknown as FastifyRequest

describe('instanceHosts', () => {
  it('holds the Host header and every X-Forwarded-Host entry (untrusted peer)', () => {
    const hosts = instanceHosts(
      req({
        host: 'api.internal.test:3000',
        'x-forwarded-host': 'Portal.Example.Test, edge.example.test , bad host'
      })
    )
    expect(hosts.has('api.internal.test')).toBe(true)
    expect(hosts.has('portal.example.test')).toBe(true)
    expect(hosts.has('edge.example.test')).toBe(true)
    expect([...hosts].some((h) => h.includes(' '))).toBe(false)
  })

  it('holds every entry of an array X-Forwarded-Host', () => {
    const hosts = instanceHosts(
      req({
        host: 'api.internal.test',
        'x-forwarded-host': ['a.example.test', 'b.example.test, c.example.test']
      })
    )
    for (const h of ['a.example.test', 'b.example.test', 'c.example.test', 'api.internal.test'])
      expect(hosts.has(h), h).toBe(true)
  })

  it('checkedHostname and checkedFrontendOrigin refuse any of them', () => {
    const r = req({
      host: 'api.internal.test',
      'x-forwarded-host': 'first.example.test, last.example.test'
    })
    for (const h of ['first.example.test', 'last.example.test', 'api.internal.test']) {
      expect(() => checkedHostname(r, h), h).toThrow(/own host/)
      expect(() => checkedFrontendOrigin(r, `https://${h}`), h).toThrow(/own origin/)
    }
    expect(checkedHostname(r, 'suppliers.example.test')).toBe('suppliers.example.test')
  })
})
