import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  egressEntries,
  GET_EXACT,
  GET_PREFIXES,
  ipInCidr,
  isReadPost,
  journeyKeyAllowlist,
  journeyKeyBinding,
  journeyKeyRefusal,
  journeyKeyTtlSeconds
} from '../../../services/hub-link/journey-key.js'

// What a Hub browser journey's temporary key may do on the app — an ALLOW-list: the GET reads a
// signed-in screen makes and a few read POSTs, everything else refused (new routes included) —
// the address binding it needs, and the wiring that applies the guard to every such request.

const SRC = join(import.meta.dirname, '../../..')

describe('journey key route guard (allow-list)', () => {
  it('lets a signed-in screen’s reads through', () => {
    for (const [m, u] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/users/me'],
      ['GET', '/api/settings'],
      ['GET', '/api/app-info'],
      ['GET', '/api/items/projects?limit=25&fields=id,name'],
      ['GET', '/api/items/projects/12'],
      ['GET', '/api/collections'],
      ['GET', '/api/field-config/projects'],
      ['GET', '/api/collection-layouts/active?collection=projects'],
      ['GET', '/api/presence/online'],
      ['GET', '/api/notifications?limit=5'],
      ['GET', '/api/global-search?q=pump'],
      ['HEAD', '/api/items/projects'],
      ['POST', '/api/batch-get'],
      ['POST', '/api/users/cards'],
      ['POST', '/api/field-config/projects/project']
    ] as const)
      expect(journeyKeyRefusal(m, u), `${m} ${u}`).toBeNull()
  })

  it('refuses everything else — tickets, tokens, streams, exports, files, writes and unknown routes', () => {
    for (const [m, u] of [
      ['GET', '/api/events/ticket'],
      ['GET', '/api/events/stream?ticket=x'],
      ['GET', '/api/chat/huddle/sfu-token'],
      ['GET', '/api/chat/rooms'],
      ['GET', '/api/realtime/worker.js'],
      ['GET', '/api/auth/ws-token'],
      ['GET', '/api/graphql?query={a}'],
      ['POST', '/api/graphql'],
      ['POST', '/api/mcp'],
      ['GET', '/api/files/abc'],
      ['GET', '/api/export-limits'],
      ['GET', '/api/items/projects/export'],
      ['GET', '/api/items/projects?format=csv'],
      ['GET', '/api/dashboards/3/share-links'],
      ['GET', '/api/dashboards/3/widgets/2/rows?live=1'],
      ['GET', '/api/notifications/stream'],
      ['POST', '/api/items/projects'],
      ['PATCH', '/api/items/projects/1'],
      ['DELETE', '/api/items/projects/1'],
      ['PUT', '/api/settings'],
      ['POST', '/api/batch'],
      ['POST', '/api/presence/ping'],
      ['OPTIONS', '/api/items/projects'],
      ['GET', '/api/api-keys'],
      ['GET', '/api/users/me/token'],
      ['GET', '/api/users/abc/devices'],
      ['GET', '/api/hub-link/status'],
      ['GET', '/api/hub/apps'],
      ['GET', '/api/internal/render/health'],
      ['GET', '/api/some-route-added-next-year'],
      ['GET', '/api/%66iles/abc'],
      ['GET', '/api/items/../files/abc'],
      ['GET', '/api/items/projects/..%2f..%2ffiles']
    ] as const)
      expect(journeyKeyRefusal(m, u), `${m} ${u}`).not.toBeNull()
  })

  it('keeps the allow-list short and free of ticket, token, stream and file routes', () => {
    expect(GET_PREFIXES.length).toBeLessThanOrEqual(30)
    for (const p of [...GET_EXACT, ...GET_PREFIXES])
      expect(p, p).not.toMatch(
        /files|graphql|mcp|events|realtime|huddle|chat|token|ticket|export|hub/
      )
    expect(isReadPost('/api/batch-get')).toBe(true)
    expect(isReadPost('/api/items/projects')).toBe(false)
  })

  it('clamps the lifetime', () => {
    expect(journeyKeyTtlSeconds(60)).toBe(60)
    expect(journeyKeyTtlSeconds(5)).toBe(20)
    expect(journeyKeyTtlSeconds(9999)).toBe(150)
    expect(journeyKeyTtlSeconds('x')).toBe(150)
  })

  it('binds the caller’s own address, IPv4 /32 or IPv6 /128', () => {
    expect(journeyKeyAllowlist('10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('::ffff:10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('2001:DB8::1')).toEqual(['2001:db8::1/128'])
    expect(journeyKeyAllowlist('999.1.1.1')).toBeNull()
    expect(journeyKeyAllowlist(null)).toBeNull()
    expect(ipInCidr('2001:db8::1', '2001:db8::/32')).toBe(true)
    expect(ipInCidr('2001:db9::1', '2001:db8::/32')).toBe(false)
    expect(ipInCidr('10.0.0.5', '2001:db8::/32')).toBe(false)
    expect(ipInCidr('10.0.0.5', '10.0.0.0/24')).toBe(true)
    expect(ipInCidr('10.0.0.5', '10.0.0.0/99')).toBe(false)
    const none = { egress: null }
    expect(
      journeyKeyBinding({ ip: '2001:db8::1', socketIp: '2001:db8::1', forwardedFor: null, ...none })
    ).toEqual({ allow: ['2001:db8::1/128'] })
    expect(
      journeyKeyBinding({ ip: null, socketIp: null, forwardedFor: null, ...none })
    ).toHaveProperty('refusal')
  })

  it('refuses any proxy the app does not trust — private or public — and binds through a trusted one', () => {
    const none = { egress: null }
    // Untrusted: req.ip is the socket's own address, whatever its range.
    for (const proxy of ['10.0.0.2', '198.51.100.7', '2001:db8::7'])
      expect(
        journeyKeyBinding({ ip: proxy, socketIp: proxy, forwardedFor: '203.0.113.9', ...none }),
        proxy
      ).toEqual({ refusal: expect.stringMatching(/proxy/) })
    // Trusted: req.ip is the client the proxy vouched for, not the socket.
    expect(
      journeyKeyBinding({
        ip: '203.0.113.9',
        socketIp: '198.51.100.7',
        forwardedFor: '203.0.113.9',
        ...none
      })
    ).toEqual({ allow: ['203.0.113.9/32'] })
    // No proxy header at all: the direct caller.
    expect(
      journeyKeyBinding({
        ip: '198.51.100.7',
        socketIp: '198.51.100.7',
        forwardedFor: null,
        ...none
      })
    ).toEqual({ allow: ['198.51.100.7/32'] })
  })

  it('binds to this app’s HUB_EGRESS_IPS when set, and the caller must be one of them', () => {
    const egress = egressEntries(' 203.0.113.0/28, 2001:DB8::/48, nonsense, 10.0.0.1/40 ,')
    expect(egress).toEqual(['203.0.113.0/28', '2001:db8::/48'])
    expect(egressEntries('')).toBeNull()
    expect(egressEntries('nonsense')).toBeNull()
    expect(
      journeyKeyBinding({ ip: '203.0.113.5', socketIp: '203.0.113.5', forwardedFor: null, egress })
    ).toEqual({ allow: ['203.0.113.0/28', '2001:db8::/48'] })
    expect(
      journeyKeyBinding({ ip: '2001:db8::9', socketIp: '2001:db8::9', forwardedFor: null, egress })
    ).toEqual({ allow: ['203.0.113.0/28', '2001:db8::/48'] })
    // An address outside the setting (the Hub cannot widen it by what it sends).
    expect(
      journeyKeyBinding({
        ip: '198.51.100.7',
        socketIp: '198.51.100.7',
        forwardedFor: null,
        egress
      })
    ).toEqual({ refusal: expect.stringMatching(/HUB_EGRESS_IPS/) })
    // An untrusted proxy is refused even with the setting.
    expect(
      journeyKeyBinding({
        ip: '203.0.113.5',
        socketIp: '203.0.113.5',
        forwardedFor: '198.51.100.7',
        egress
      })
    ).toEqual({ refusal: expect.stringMatching(/proxy/) })
  })

  it('is applied to every request made with a journey key of the smoke identity', () => {
    const auth = readFileSync(join(SRC, 'middleware/authenticate.ts'), 'utf8')
    expect(auth).toMatch(
      /if \(key\.name === BROWSER_KEY_NAME && isHubSmokeAccount\(user\)\) \{\s*const why = journeyKeyRefusal\(req\.method, req\.url \?\? ''\)\s*if \(why\) throw httpError\(403, why, 'JOURNEY_KEY_REFUSED'\)/
    )
  })

  it('the shared-deployment route asks for the app’s consent; both pass the caller’s address', () => {
    const link = readFileSync(join(SRC, 'routes/hub-verify-link.ts'), 'utf8')
    expect(link).toMatch(/withTenant\(t, \(\) => browserKey\(req, reply, end, true\), t\.origin\)/)
    expect(link).toMatch(/ip: req\.ip,\s*socketIp: req\.socket\?\.remoteAddress \?\? null,/)
    expect(link).toMatch(/needsConsent: shared/)
  })
})
