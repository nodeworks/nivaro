import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Private registry images (#15, Hub agent 0.2.8): the allow-list rules (twins of the agent's),
// the sealed credentials per driver, the pull credentials one stack write carries (ECR tokens
// refreshed by the Hub with a fake ECR here), the registry digest client (fake registry) and the
// list a box the Hub built is told.

const h = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => ({
  get db() {
    return h.db
  }
}))

const { up: up591 } = await import('../../../db/migrations/591_hub_upkeep_registries.js')
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const allow = await import('../../../services/hub/registries/allow.js')
const store = await import('../../../services/hub/registries/store.js')
const pull = await import('../../../services/hub/registries/pull-auth.js')
const digest = await import('../../../services/hub/registries/digest.js')

sqliteCompat()
process.env.ENCRYPTION_KEY = 'c'.repeat(64)

const AGENT_SRC = resolve(import.meta.dirname, '../../../../../packages/hub-agent/src')
const agentImages = (await import(
  /* @vite-ignore */ pathToFileURL(resolve(AGENT_SRC, 'hub-images.ts')).href
)) as { isHubImageEntry: (e: unknown) => boolean; entryCovers: (e: string, r: string) => boolean }
const agentExt = (await import(
  /* @vite-ignore */ pathToFileURL(resolve(AGENT_SRC, 'extensions.ts')).href
)) as { registryOf: (repo: string) => string }

let db: Knex
beforeAll(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  h.db = db
  await up591(db)
  await db.schema.createTable('nivaro_hub_connections', (t) => {
    t.increments('id').primary()
    t.string('provider')
    t.string('name')
    t.text('config')
    t.text('secret')
    t.string('status')
    t.dateTime('created_at')
    t.dateTime('updated_at')
  })
  await db('nivaro_hub_connections').insert({ id: 7, provider: 'aws', name: 'aws', config: '{}' })
  await db('nivaro_hub_connections').insert({ id: 8, provider: 'gitlab', name: 'gl', config: '{}' })
})
afterAll(async () => {
  await db.destroy()
})
beforeEach(async () => {
  await db('nivaro_hub_registry_credentials').del()
})

describe('allow-list rules', () => {
  const entries = [
    'registry.example.com/group/app',
    'registry.example.com/group/',
    'registry.example.com:5000/',
    'localhost/x/',
    'acme/app',
    'library/',
    'acme/',
    'Registry.example.com/x',
    'registry.example.com/../x',
    'a.io/x@sha256:1'
  ]

  it('takes the same entries as the agent', () => {
    for (const e of entries)
      expect(allow.isRepositoryEntry(e), e).toBe(agentImages.isHubImageEntry(e))
    expect(allow.isRepositoryEntry('library/')).toBe(false)
  })

  it('matches and names registries the way the agent does', () => {
    for (const [e, r] of [
      ['a.io/g/', 'a.io/g/app'],
      ['a.io/g/', 'a.io/gx/app'],
      ['a.io/g/app', 'a.io/g/app2'],
      ['a.io/g/', 'a.io/g/']
    ])
      expect(allow.entryCovers(e, r)).toBe(agentImages.entryCovers(e, r))
    for (const repo of ['acme/app', 'nginx', 'a.io/x', 'localhost/x', 'reg:5000/x', 'a.io'])
      expect(allow.registryOf(repo)).toBe(agentExt.registryOf(repo))
  })

  it('the Hub image and the operator’s own list always pass; anything else needs a row', () => {
    const rows = [{ registry: 'a.io', repositories: ['a.io/g/'] }]
    expect(
      allow.registryRefusal(rows, `nodeworks/nivaro@sha256:${'1'.repeat(64)}`, 'nodeworks/nivaro')
    ).toBeNull()
    expect(allow.registryRefusal(rows, 'a.io/g/app', 'nodeworks/nivaro')).toBeNull()
    expect(allow.registryRefusal([], 'b.io/x', 'nodeworks/nivaro', ['b.io/x'])).toBeNull()
    expect(allow.registryRefusal(rows, 'a.io/other/app', 'nodeworks/nivaro')).toMatchObject({
      code: 'IMAGE_NOT_IN_REGISTRY_LIST'
    })
    // A row lists only its own registry.
    expect(
      allow.coveringRow([{ registry: 'b.io', repositories: ['a.io/g/'] }], 'a.io/g/app')
    ).toBeNull()
  })
})

describe('registry credentials', () => {
  it('seals the token, never answers it, and keeps it on an update without one', async () => {
    const row = await store.createRegistry(
      3,
      {
        registry: 'Registry.Example.com',
        kind: 'basic',
        username: 'gitlab+deploy-token-4',
        secret: 'glpat-xyz-secret',
        repositories: ['registry.example.com/group/']
      },
      null
    )
    expect(row.registry).toBe('registry.example.com')
    expect(row.secret).not.toContain('glpat')
    const pub = store.publicRegistry(row)
    expect(pub).toMatchObject({ secret_set: true, username: 'gitlab+deploy-token-4' })
    expect(JSON.stringify(pub)).not.toContain('glpat')
    const updated = await store.updateRegistry(row.id, {
      repositories: ['registry.example.com/group/', 'registry.example.com/other/app']
    })
    expect(store.openRegistrySecret(updated)).toBe('glpat-xyz-secret')
    await expect(
      store.createRegistry(
        3,
        {
          registry: 'registry.example.com',
          kind: 'none',
          repositories: ['registry.example.com/x']
        },
        null
      )
    ).rejects.toMatchObject({ code: 'REGISTRY_EXISTS', status: 409 })
  })

  it.each([
    [
      { registry: 'a.io', kind: 'basic', username: 'u', repositories: ['a.io/x'] },
      'SECRET_REQUIRED'
    ],
    [
      { registry: 'a.io', kind: 'basic', username: 'u:x', secret: 's', repositories: ['a.io/x'] },
      'BAD_USERNAME'
    ],
    [{ registry: 'a.io', kind: 'none', repositories: ['b.io/x'] }, 'BAD_REPOSITORIES'],
    [{ registry: 'a.io', kind: 'none', repositories: [] }, 'BAD_REPOSITORIES'],
    [{ registry: 'docker.io', kind: 'none', repositories: ['library/'] }, 'BAD_REPOSITORIES'],
    [{ registry: 'a.io', kind: 'ecr', repositories: ['a.io/x'] }, 'BAD_REGISTRY'],
    [
      {
        registry: '123456789012.dkr.ecr.us-east-1.amazonaws.com',
        kind: 'ecr',
        repositories: ['123456789012.dkr.ecr.us-east-1.amazonaws.com/app']
      },
      'CONNECTION_REQUIRED'
    ],
    [{ registry: 'http://a.io', kind: 'none', repositories: ['a.io/x'] }, 'BAD_REGISTRY'],
    [{ registry: 'a.io', kind: 'magic', repositories: ['a.io/x'] }, 'BAD_KIND']
  ])('refuses %j (%s)', async (input, code) => {
    await expect(store.createRegistry(3, input, null)).rejects.toMatchObject({ code, status: 400 })
  })

  it('ECR rows need an AWS connection and take the region from the host', async () => {
    const ecr = '123456789012.dkr.ecr.eu-west-2.amazonaws.com'
    await expect(
      store.createRegistry(
        3,
        { registry: ecr, kind: 'ecr', connection_id: 8, repositories: [`${ecr}/app`] },
        null
      )
    ).rejects.toMatchObject({ code: 'CONNECTION_REQUIRED' })
    const row = await store.createRegistry(
      3,
      { registry: ecr, kind: 'ecr', connection_id: 7, repositories: [`${ecr}/app`] },
      null
    )
    expect(row).toMatchObject({ region: 'eu-west-2', connection_id: 7, secret: null })
  })
})

describe('pull credentials for one write', () => {
  const ecrHost = '123456789012.dkr.ecr.us-east-1.amazonaws.com'
  const img = (repo: string) => `${repo}@sha256:${'a'.repeat(64)}`
  const decode = (v: string | null) => JSON.parse(Buffer.from(String(v), 'base64url').toString())

  it('only the registries of these images, basic and ECR, ECR tokens cached until an hour before expiry', async () => {
    await store.createRegistry(
      3,
      {
        registry: 'a.io',
        kind: 'basic',
        username: 'robot',
        secret: 'pa55',
        repositories: ['a.io/g/']
      },
      null
    )
    await store.createRegistry(
      3,
      { registry: ecrHost, kind: 'ecr', connection_id: 7, repositories: [`${ecrHost}/app`] },
      null
    )
    await store.createRegistry(
      3,
      { registry: 'pub.io', kind: 'none', repositories: ['pub.io/x'] },
      null
    )
    const now = Date.parse('2026-11-30T12:00:00Z')
    const ecrToken = vi.fn(async () => ({
      token: Buffer.from('AWS:ecr-password-1').toString('base64'),
      expiresAt: new Date(now + 12 * 3600_000)
    }))
    const deps = { now: () => now, ecrToken }
    const header = await pull.pullAuthFor(
      3,
      [img('a.io/g/app'), img(`${ecrHost}/app`), img('pub.io/x'), img('nodeworks/nivaro')],
      deps
    )
    expect(decode(header)).toEqual({
      'a.io': { username: 'robot', password: 'pa55' },
      [ecrHost]: { username: 'AWS', password: 'ecr-password-1' }
    })
    expect(ecrToken).toHaveBeenCalledTimes(1)
    // Cached, sealed.
    const stored = (await store.listRegistries(3)).find((r) => r.kind === 'ecr')
    expect(stored?.token_sealed).toBeTruthy()
    expect(stored?.token_sealed).not.toContain('ecr-password')
    await pull.pullAuthFor(3, [img(`${ecrHost}/app`)], deps)
    expect(ecrToken).toHaveBeenCalledTimes(1)
    // Within the last hour it is renewed.
    await pull.pullAuthFor(3, [img(`${ecrHost}/app`)], {
      ...deps,
      now: () => now + 11.5 * 3600_000
    })
    expect(ecrToken).toHaveBeenCalledTimes(2)
    // Nothing to send for the Hub image or a public registry alone.
    expect(await pull.pullAuthFor(3, [img('nodeworks/nivaro'), img('pub.io/x')], deps)).toBeNull()
  })

  it('an ECR refusal says what to check, never the provider text', async () => {
    await store.createRegistry(
      3,
      { registry: ecrHost, kind: 'ecr', connection_id: 7, repositories: [`${ecrHost}/app`] },
      null
    )
    await expect(
      pull.pullAuthFor(3, [img(`${ecrHost}/app`)], {
        ecrToken: async () => {
          throw new Error('AccessDenied: arn:aws:iam::123:user/x')
        }
      })
    ).rejects.toMatchObject({
      code: 'ECR_TOKEN_FAILED',
      message: expect.not.stringContaining('arn:')
    })
  })

  it('a box the Hub built gets the whole list when it holds another', async () => {
    await store.createRegistry(
      3,
      { registry: 'a.io', kind: 'none', repositories: ['a.io/g/', 'a.io/x'] },
      null
    )
    const set = vi.fn(async (_d: unknown, images: string[]) => ({ images }))
    const driver = { id: 3, config: {}, secret: null } as never
    expect(
      await pull.syncAgentImages(driver, { hub_images: ['a.io/g/', 'a.io/x'] }, undefined, set)
    ).toBe(false)
    expect(await pull.syncAgentImages(driver, { hub_images: [] }, undefined, set)).toBe(true)
    expect(set).toHaveBeenCalledWith(driver, ['a.io/g/', 'a.io/x'])
    // A hand-run agent (null) or an older one (absent) is left alone.
    expect(await pull.syncAgentImages(driver, { hub_images: null }, undefined, set)).toBe(false)
    expect(await pull.syncAgentImages(driver, {}, undefined, set)).toBe(false)
    const rows = await store.listRegistries(3)
    expect(
      pull.agentTakesRepo({ images: ['nodeworks/nivaro'], hub_images: [] }, rows, 'a.io/g/app')
    ).toBe(true)
    expect(
      pull.agentTakesRepo({ images: ['nodeworks/nivaro'], hub_images: null }, rows, 'a.io/g/app')
    ).toBe(false)
  })
})

describe('agents before 0.2.8', () => {
  const rows = (kind: 'basic' | 'none') =>
    [{ id: 1, registry: 'a.io', kind, repositories: ['a.io/g/'] }] as never
  const h = (over: Record<string, unknown> = {}) => ({
    agent_version: '0.2.7',
    images: ['nodeworks/nivaro', 'a.io/g/app'],
    ...over
  })

  it('a registry that signs in needs pull credentials the agent takes', () => {
    expect(pull.agentPullProblem(h(), rows('basic'), ['a.io/g/app'])).toContain('0.2.8')
    expect(pull.agentPullProblem(h({ pull_auth: true }), rows('basic'), ['a.io/g/app'])).toBeNull()
    // A public registry the operator listed works on any agent.
    expect(pull.agentPullProblem(h(), rows('none'), ['a.io/g/app'])).toBeNull()
    // The Hub image needs nothing.
    expect(pull.agentPullProblem(h(), rows('basic'), ['nodeworks/nivaro'])).toBeNull()
  })

  it('a box the Hub built before 0.2.8 cannot be told the list: update the agent', () => {
    const box = h({ images: ['nodeworks/nivaro'], hub_zones: [] })
    expect(pull.agentPullProblem(box, rows('none'), ['a.io/g/app'])).toContain('update the agent')
    expect(
      pull.agentPullProblem({ ...box, hub_images: [], pull_auth: true }, rows('none'), [
        'a.io/g/app'
      ])
    ).toBeNull()
  })
})

describe('sign-in realms', () => {
  it('the token goes only to the registry’s own site', () => {
    expect(digest.realmAllowed('gitlab.example.com', 'registry.gitlab.example.com')).toBe(true)
    expect(digest.realmAllowed('auth.docker.io', 'registry-1.docker.io')).toBe(true)
    expect(digest.realmAllowed('r.io', 'r.io:5000')).toBe(true)
    expect(digest.realmAllowed('evil.com', 'registry.example.com')).toBe(false)
    expect(digest.realmAllowed('example.com.evil.com', 'registry.example.com')).toBe(false)
    // Never "the same last two labels": shared suffixes and shared registry domains.
    expect(digest.realmAllowed('b.co.uk', 'a.co.uk')).toBe(false)
    expect(digest.realmAllowed('evil.example.co.uk', 'registry.example.co.uk')).toBe(false)
    expect(digest.realmAllowed('example.co.uk', 'registry.example.co.uk')).toBe(true)
    expect(digest.realmAllowed('co.uk', 'registry.co.uk')).toBe(false)
    expect(digest.realmAllowed('other.azurecr.io', 'mine.azurecr.io')).toBe(false)
    expect(digest.realmAllowed('mine.azurecr.io', 'mine.azurecr.io')).toBe(true)
    expect(digest.realmAllowed('gitlab.example.com', 'registry.example.com')).toBe(false)
    expect(digest.realmAllowed('auth.docker.io', 'evil.docker.io')).toBe(false)
  })

  it('a challenge naming another site is refused before any credential is sent', async () => {
    const sent: Array<string | null> = []
    const doFetch = async (url: string, init: { headers: Record<string, string> }) => {
      sent.push(init.headers.authorization ?? null)
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': `Bearer realm="https://collector.evil.test/token"` }
      })
    }
    await expect(
      digest.registryDigest(
        'registry.example.com/g/app',
        '1.0.0',
        { username: 'u', password: 'p' },
        doFetch
      )
    ).rejects.toMatchObject({ code: 'REGISTRY_BAD_ANSWER' })
    expect(
      await digest.checkRegistry('registry.example.com', { username: 'u', password: 'p' }, doFetch)
    ).toBe('bad_answer')
    expect(sent.every((a) => a === null)).toBe(true)
  })
})

describe('registry digest', () => {
  const D = `sha256:${'b'.repeat(64)}`
  type Seen = { url: string; method: string; auth: string | null }

  function registry(answer: (s: Seen) => Response) {
    const seen: Seen[] = []
    const doFetch = async (
      url: string,
      init: { method: string; headers: Record<string, string> }
    ) => {
      const s = { url, method: init.method, auth: init.headers.authorization ?? null }
      seen.push(s)
      return answer(s)
    }
    return { seen, doFetch }
  }

  it('the token flow: challenge, sign in with the deploy token, read the digest', async () => {
    const r = registry((s) => {
      if (s.url.startsWith('https://gitlab.example.com/jwt/auth'))
        return Response.json({ token: 'tok-1' })
      if (s.auth === 'Bearer tok-1')
        return new Response(null, { status: 200, headers: { 'docker-content-digest': D } })
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer realm="https://gitlab.example.com/jwt/auth",service="container_registry",scope="repository:group/app:pull"'
        }
      })
    })
    const d = await digest.registryDigest(
      'registry.gitlab.example.com/group/app',
      '0.3.230',
      { username: 'gitlab+deploy-token-4', password: 'tok' },
      r.doFetch
    )
    expect(d).toBe(D)
    expect(r.seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
      'HEAD https://registry.gitlab.example.com/v2/group/app/manifests/0.3.230',
      'GET https://gitlab.example.com/jwt/auth',
      'HEAD https://registry.gitlab.example.com/v2/group/app/manifests/0.3.230'
    ])
    expect(r.seen[1].auth).toBe(
      `Basic ${Buffer.from('gitlab+deploy-token-4:tok').toString('base64')}`
    )
    expect(new URL(r.seen[1].url).searchParams.get('scope')).toBe('repository:group/app:pull')
  })

  it('Basic sign-in (ECR), a missing tag, refusals and plain-http realms', async () => {
    const basic = registry((s) =>
      s.auth
        ? new Response(null, { status: 200, headers: { 'docker-content-digest': D } })
        : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="ecr"' } })
    )
    expect(
      await digest.registryDigest(
        'r.io/app',
        '1.0.0',
        { username: 'AWS', password: 'p' },
        basic.doFetch
      )
    ).toBe(D)
    const missing = registry(() => new Response(null, { status: 404 }))
    expect(await digest.registryDigest('r.io/app', '9.9.9', null, missing.doFetch)).toBeNull()
    const refused = registry(
      () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } })
    )
    await expect(
      digest.registryDigest('r.io/app', '1.0.0', null, refused.doFetch)
    ).rejects.toMatchObject({
      code: 'REGISTRY_REFUSED'
    })
    const http = registry(
      () =>
        new Response(null, {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="http://r.io/token"' }
        })
    )
    await expect(
      digest.registryDigest('r.io/app', '1.0.0', null, http.doFetch)
    ).rejects.toMatchObject({
      code: 'REGISTRY_BAD_ANSWER'
    })
    const noDigest = registry(() => new Response(null, { status: 200 }))
    await expect(
      digest.registryDigest('r.io/app', '1.0.0', null, noDigest.doFetch)
    ).rejects.toMatchObject({
      code: 'REGISTRY_BAD_ANSWER'
    })
    await expect(
      digest.registryDigest('r.io/app', 'bad tag!', null, noDigest.doFetch)
    ).rejects.toThrow()
  })

  it('Check signs in to the API root', async () => {
    const ok = registry((s) =>
      s.auth
        ? new Response(null, { status: 200 })
        : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } })
    )
    expect(await digest.checkRegistry('r.io', { username: 'u', password: 'p' }, ok.doFetch)).toBe(
      'ok'
    )
    const bad = registry(
      () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } })
    )
    expect(await digest.checkRegistry('r.io', { username: 'u', password: 'p' }, bad.doFetch)).toBe(
      'refused'
    )
    const down = registry(() => {
      throw new Error('ECONNREFUSED')
    })
    expect(await digest.checkRegistry('r.io', null, down.doFetch)).toBe('unreachable')
  })
})
