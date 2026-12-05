import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cloudEdgeAuthPasses } from './edge-auth.js'

// Nivaro Cloud's edge proof (security audit C-1), one rule for the request hook
// (middleware/tenant.ts), the cloud partner headers (services/partner-hosts.ts) and sockets
// (services/socket-tenant.ts).

const SECRET = 'edge-secret-0123456789abcdef'
const SRC = join(import.meta.dirname, '..')

const mode = vi.hoisted(() => ({ cloud: true }))
vi.mock('../services/deployment-mode.js', async (orig) => ({
  ...(await orig<typeof import('../services/deployment-mode.js')>()),
  isMultiTenant: () => true,
  isNivaroCloud: () => mode.cloud
}))
const resolved = vi.hoisted(() => ({ hosts: [] as string[] }))
vi.mock('../middleware/tenant.js', () => ({
  resolveReadyTenant: async (host: string) => {
    resolved.hosts.push(host)
    return { db: {}, slug: 'acme', tenantId: 't1' }
  }
}))

describe('cloudEdgeAuthPasses', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is dormant while EDGE_AUTH_SECRET is unset or empty', () => {
    expect(cloudEdgeAuthPasses({}, {})).toBe(true)
    expect(cloudEdgeAuthPasses({}, { EDGE_AUTH_SECRET: '' })).toBe(true)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': 'anything' }, {})).toBe(true)
  })

  it('passes only the exact secret, compared as written (never trimmed)', () => {
    const env = { EDGE_AUTH_SECRET: SECRET }
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': SECRET }, env)).toBe(true)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': `${SECRET} ` }, env)).toBe(false)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': SECRET.slice(1) }, env)).toBe(false)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': '' }, env)).toBe(false)
    expect(cloudEdgeAuthPasses({}, env)).toBe(false)
    const spaced = { EDGE_AUTH_SECRET: '  s  ' }
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': '  s  ' }, spaced)).toBe(true)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': 's' }, spaced)).toBe(false)
    // A whitespace-only secret is still a secret.
    expect(cloudEdgeAuthPasses({}, { EDGE_AUTH_SECRET: '   ' })).toBe(false)
  })

  it('refuses an array header, even one whose entries include the secret', () => {
    const env = { EDGE_AUTH_SECRET: SECRET }
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': [SECRET] }, env)).toBe(false)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': [SECRET, 'x'] }, env)).toBe(false)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': 42 }, env)).toBe(false)
  })

  it('reads process.env per call by default', () => {
    vi.stubEnv('EDGE_AUTH_SECRET', '')
    expect(cloudEdgeAuthPasses({})).toBe(true)
    vi.stubEnv('EDGE_AUTH_SECRET', SECRET)
    expect(cloudEdgeAuthPasses({})).toBe(false)
    expect(cloudEdgeAuthPasses({ 'x-edge-auth': SECRET })).toBe(true)
  })

  it('is the one copy: neutral (no middleware import), used by tenant, partner hosts and sockets', () => {
    const lib = readFileSync(join(SRC, 'lib', 'edge-auth.ts'), 'utf8')
    expect(lib).not.toMatch(/from '\.\.\/(middleware|services|routes)\//)
    for (const rel of [
      'middleware/tenant.ts',
      'services/partner-hosts.ts',
      'services/socket-tenant.ts'
    ]) {
      const src = readFileSync(join(SRC, rel), 'utf8')
      expect(src, rel).toMatch(
        /import \{[^}]*cloudEdgeAuthPasses[^}]*\} from '\.\.\/lib\/edge-auth\.js'/
      )
      expect(src, `${rel} keeps its own edge compare`).not.toMatch(/edgeAuthOk/)
      if (rel !== 'services/partner-hosts.ts')
        expect(src, `${rel} keeps its own edge compare`).not.toMatch(/timingSafeEqual/)
    }
    const hosts = readFileSync(join(SRC, 'services', 'partner-hosts.ts'), 'utf8')
    expect(hosts).not.toMatch(/from '\.\.\/middleware\/tenant\.js'/)
  })
})

describe('socketTenant uses the same edge rule', () => {
  afterEach(() => vi.unstubAllEnvs())
  const sock = (edge?: string | string[]) => ({
    handshake: {
      headers: { host: 'acme.nivaro.test', ...(edge === undefined ? {} : { 'x-edge-auth': edge }) }
    },
    data: {}
  })

  it('cloud: the secret passes; a missing, wrong or array header is refused', async () => {
    const { socketTenant } = await import('../services/socket-tenant.js')
    vi.stubEnv('EDGE_AUTH_SECRET', SECRET)
    mode.cloud = true
    expect(await socketTenant(sock(SECRET))).toMatchObject({ slug: 'acme' })
    expect(await socketTenant(sock())).toBeNull()
    expect(await socketTenant(sock('nope'))).toBeNull()
    // Before: the first entry of an array header passed. Now refused, as on requests.
    expect(await socketTenant(sock([SECRET]))).toBeNull()
    expect(await socketTenant(sock([SECRET, 'x']))).toBeNull()
  })

  it('dormant without a secret; never applied off Nivaro Cloud', async () => {
    const { socketTenant } = await import('../services/socket-tenant.js')
    vi.stubEnv('EDGE_AUTH_SECRET', '')
    mode.cloud = true
    expect(await socketTenant(sock())).toMatchObject({ slug: 'acme' })
    vi.stubEnv('EDGE_AUTH_SECRET', SECRET)
    mode.cloud = false
    expect(await socketTenant(sock())).toMatchObject({ slug: 'acme' })
    mode.cloud = true
  })
})
