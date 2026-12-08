import { describe, expect, it } from 'vitest'
import {
  authMethodProperty,
  authMethodResult,
  authservIdOf,
  exchangeAuthAsInternal,
  trustedAuthenticationResults,
  trustedAuthservIds
} from './mail-auth.js'

// Hand-written, anonymised header shapes (Exchange Online's id-less header; RFC 8601 headers).
const EOP =
  'spf=pass (sender IP is 192.0.2.10) smtp.mailfrom=vendor.example; dkim=pass (signature was verified) header.d=vendor.example;dmarc=pass action=none header.from=vendor.example;compauth=pass reason=100'
const FORGED_PASS =
  'spf=pass smtp.mailfrom=bank.example; dmarc=pass action=none header.from=bank.example;compauth=pass reason=100'
const h = (pairs: Array<[string, string]>) => pairs.map(([name, value]) => ({ name, value }))

describe('trusted Authentication-Results', () => {
  it('reads the authserv-id; none when the first segment is a clause', () => {
    expect(authservIdOf('mx.corp.example 1; spf=pass smtp.mailfrom=a.example')).toBe(
      'mx.corp.example'
    )
    expect(authservIdOf(EOP)).toBeNull()
  })

  it('env list, else Exchange Online’s mx.microsoft.com', () => {
    expect(trustedAuthservIds({})).toEqual(['mx.microsoft.com'])
    expect(trustedAuthservIds({ INBOUND_MAIL_AUTHSERV_IDS: 'MX.Corp.Example, bad id!' })).toEqual([
      'mx.corp.example'
    ])
  })

  it("Exchange Online's id-less header counts only as the topmost one, with its edge stamp", () => {
    const real = h([
      ['Authentication-Results', EOP],
      ['X-MS-Exchange-Organization-AuthAs', 'Anonymous']
    ])
    expect(trustedAuthenticationResults(real, ['exchange-online'])?.authservId).toBe(
      'exchange-online'
    )
    // No Exchange stamp: nothing proves our Exchange wrote it.
    expect(
      trustedAuthenticationResults(h([['Authentication-Results', EOP]]), ['exchange-online'])
    ).toBeNull()
    // Not on the list: ignored.
    expect(trustedAuthenticationResults(real, ['mx.corp.example'])).toBeNull()
  })

  it('an attacker header BELOW the real one is never read', () => {
    const headers = h([
      ['Authentication-Results', EOP.replace('dmarc=pass', 'dmarc=fail')],
      ['X-MS-Exchange-Organization-AuthAs', 'Anonymous'],
      ['Authentication-Results', FORGED_PASS]
    ])
    const t = trustedAuthenticationResults(headers, ['exchange-online'])
    expect(t && authMethodResult(t.value, 'dmarc')).toBe('fail')
  })

  it('an attacker header ABOVE the real one (untrusted id or none) makes nothing usable', () => {
    const above = h([
      ['Authentication-Results', `evil.example; ${FORGED_PASS}`],
      ['Authentication-Results', EOP],
      ['X-MS-Exchange-Organization-AuthAs', 'Anonymous']
    ])
    expect(trustedAuthenticationResults(above, ['exchange-online'])).toBeNull()
    const idTrusted = h([
      ['Authentication-Results', `mx.corp.example; ${FORGED_PASS}`],
      ['Authentication-Results', `evil.example; ${FORGED_PASS}`]
    ])
    expect(trustedAuthenticationResults(idTrusted, ['mx.corp.example'])?.authservId).toBe(
      'mx.corp.example'
    )
    expect(trustedAuthenticationResults(idTrusted.slice(1), ['mx.corp.example'])).toBeNull()
  })

  it('a second dmarc clause is ambiguous: no result', () => {
    const v = `${EOP}; dmarc=pass header.from=bank.example`
    expect(authMethodResult(v, 'dmarc')).toBeNull()
    expect(authMethodProperty(EOP, 'dmarc', 'header.from')).toBe('vendor.example')
  })

  it('AuthAs Internal', () => {
    expect(exchangeAuthAsInternal(h([['X-MS-Exchange-Organization-AuthAs', ' Internal ']]))).toBe(
      true
    )
    expect(
      exchangeAuthAsInternal(new Map([['x-ms-exchange-organization-authas', ['Anonymous']]]))
    ).toBe(false)
  })
})
