import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GET_EXACT,
  GET_PREFIXES,
  isReadPost,
  journeyKeyAllowlist,
  journeyKeyRefusal,
  journeyKeyTtlSeconds,
  journeyKeyUnbindable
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

  it('binds IPv4 callers only and refuses anything it cannot bind', () => {
    expect(journeyKeyAllowlist('10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('::ffff:10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('2001:db8::1')).toBeNull()
    expect(journeyKeyAllowlist('999.1.1.1')).toBeNull()
    expect(
      journeyKeyUnbindable({ ip: '2001:db8::1', socketIp: '2001:db8::1', forwardedFor: null })
    ).toMatch(/IPv4/)
    expect(journeyKeyUnbindable({ ip: null, socketIp: null, forwardedFor: null })).not.toBeNull()
    // A proxy the app does not trust: req.ip is the proxy's private address.
    expect(
      journeyKeyUnbindable({ ip: '10.0.0.2', socketIp: '10.0.0.2', forwardedFor: '203.0.113.9' })
    ).toMatch(/proxy/)
    // Trusted proxy (req.ip differs from the socket) or a direct private caller: bindable.
    expect(
      journeyKeyUnbindable({ ip: '203.0.113.9', socketIp: '10.0.0.2', forwardedFor: '203.0.113.9' })
    ).toBeNull()
    expect(
      journeyKeyUnbindable({ ip: '10.0.0.2', socketIp: '10.0.0.2', forwardedFor: null })
    ).toBeNull()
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
