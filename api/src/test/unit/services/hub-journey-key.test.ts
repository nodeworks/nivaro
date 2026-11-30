import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  journeyKeyAllowlist,
  journeyKeyRefusal,
  journeyKeyTtlSeconds
} from '../../../services/hub-link/journey-key.js'

// What a Hub browser journey's temporary key may do on the app: its screens and their reads,
// nothing else — and the wiring that makes every request with such a key pass that guard.

const SRC = join(import.meta.dirname, '../../..')

describe('journey key route guard', () => {
  it('lets the app shell and its reads through', () => {
    for (const [m, u] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/items/projects?limit=25'],
      ['GET', '/api/collections'],
      ['GET', '/api/export-limits'],
      ['POST', '/api/batch-get'],
      ['POST', '/api/users/cards'],
      ['POST', '/api/field-config/projects/project'],
      ['OPTIONS', '/api/items/projects']
    ] as const)
      expect(journeyKeyRefusal(m, u), `${m} ${u}`).toBeNull()
  })

  it('refuses export, file download, GraphQL, MCP, writes (bulk/batch too), credentials and the Hub links', () => {
    for (const [m, u] of [
      ['GET', '/api/graphql?query={a}'],
      ['POST', '/api/graphql'],
      ['POST', '/api/mcp'],
      ['GET', '/api/files/abc'],
      ['GET', '/api/files/raw/x.png'],
      ['GET', '/api/items/projects/export'],
      ['GET', '/api/items/projects?format=csv'],
      ['GET', '/api/presets/3/download'],
      ['GET', '/api/export/runs'],
      ['POST', '/api/items/projects'],
      ['PATCH', '/api/items/projects/1'],
      ['DELETE', '/api/items/projects/1'],
      ['POST', '/api/batch'],
      ['POST', '/api/bulk/update'],
      ['POST', '/api/items/projects/bulk'],
      ['GET', '/api/api-keys'],
      ['POST', '/api/api-keys'],
      ['GET', '/api/auth/ws-token'],
      ['POST', '/api/auth/logout'],
      ['GET', '/api/users/me/token'],
      ['GET', '/api/users/abc/devices'],
      ['GET', '/api/oauth/connections'],
      ['GET', '/api/mcp-connections'],
      ['POST', '/api/hub-link/verify/browser-key'],
      ['GET', '/api/hub-deployment/x'],
      ['GET', '/api/hub/apps'],
      ['GET', '/api/internal/render/health'],
      ['GET', '/api/%66iles/abc'],
      ['GET', '/api//files/abc'],
      ['GET', '/api/items/../files/abc'],
      ['GET', '/API/GRAPHQL']
    ] as const)
      expect(journeyKeyRefusal(m, u), `${m} ${u}`).not.toBeNull()
  })

  it('clamps the lifetime and binds IPv4 addresses only', () => {
    expect(journeyKeyTtlSeconds(60)).toBe(60)
    expect(journeyKeyTtlSeconds(5)).toBe(20)
    expect(journeyKeyTtlSeconds(9999)).toBe(150)
    expect(journeyKeyTtlSeconds('x')).toBe(150)
    expect(journeyKeyAllowlist('10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('::ffff:10.1.2.3')).toEqual(['10.1.2.3/32'])
    expect(journeyKeyAllowlist('2001:db8::1')).toBeNull()
    expect(journeyKeyAllowlist('999.1.1.1')).toBeNull()
    expect(journeyKeyAllowlist(null)).toBeNull()
  })

  it('is applied to every request made with a journey key of the smoke identity', () => {
    const auth = readFileSync(join(SRC, 'middleware/authenticate.ts'), 'utf8')
    expect(auth).toMatch(
      /if \(key\.name === BROWSER_KEY_NAME && isHubSmokeAccount\(user\)\) \{\s*const why = journeyKeyRefusal\(req\.method, req\.url \?\? ''\)\s*if \(why\) throw httpError\(403, why, 'JOURNEY_KEY_REFUSED'\)/
    )
  })

  it('the shared-deployment route asks for the app’s consent; the dedicated one binds the caller', () => {
    const link = readFileSync(join(SRC, 'routes/hub-verify-link.ts'), 'utf8')
    expect(link).toMatch(/withTenant\(t, \(\) => browserKey\(req, reply, end, true\), t\.origin\)/)
    expect(link).toMatch(
      /mintBrowserKey\(\{ ip: req\.ip, ttlSeconds: ttl, needsConsent: shared \}\)/
    )
  })
})
