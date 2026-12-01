import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A webhook a non-admin made through core.webhooks.manage (created_via_permission) sends only
// while its maker still may: an active administrator now, or still holding the key AND reading
// its collections in full. An admin-made webhook (flag NULL) is unchanged. Final review I2.

const h = vi.hoisted(() => ({
  knex: null as unknown,
  admins: new Set<string>(),
  holders: new Set<string>(),
  fullReaders: new Set<string>(),
  sent: [] as string[]
}))

vi.mock('../../../db/index.js', async () => {
  const knex = (await import('knex')).default
  const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
  sqliteCompat()
  h.knex = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  return { db: h.knex }
})
vi.mock('../../../services/permissions.js', () => ({
  isAdminRole: async (u: { id: string }) => h.admins.has(u.id)
}))
vi.mock('../../../services/special-permissions.js', () => ({
  hasPermission: async (u: { id: string }, key: string) =>
    key === 'core.webhooks.manage' && h.holders.has(u.id)
}))
vi.mock('../../../services/ops-permission-gates.js', () => ({
  readsCollectionsInFull: async (u: { id: string }, cols: string[]) =>
    cols.length > 0 && h.fullReaders.has(u.id)
}))
vi.mock('../../../lib/ssrf.js', () => ({
  assertSafeUrl: vi.fn(async () => {}),
  safeFetch: vi.fn(async (url: string) => {
    h.sent.push(url)
    return new Response('ok', { status: 200 })
  })
}))
vi.mock('../../../services/traffic-taps/webhooks.js', () => ({ noteWebhookDelivery: vi.fn() }))

const wd = await import('../../../services/webhook-dispatch.js')
const k = () => h.knex as Knex

const MAKER = '20000000-0000-0000-0000-000000000002'

beforeAll(async () => {
  await k().schema.createTable('nivaro_users', (t) => {
    t.string('id', 36).primary()
    t.string('role', 36)
    t.string('status')
    t.string('account_kind')
  })
  await k().schema.createTable('nivaro_webhooks', (t) => {
    t.increments('id')
    t.string('name')
    t.text('collections')
    t.text('events')
    t.string('url')
    t.string('method')
    t.text('headers')
    t.string('secret')
    t.string('signing_secret')
    t.boolean('enabled')
    t.text('conditions')
    t.boolean('created_via_permission')
    t.string('created_by', 36)
  })
  await k().schema.createTable('nivaro_webhook_deliveries', (t) => {
    t.increments('id')
    t.integer('webhook')
    t.string('event')
    t.integer('status_code')
    t.text('request_body')
    t.text('response_body')
    t.integer('latency_ms')
    t.boolean('success')
    t.integer('attempt')
    t.text('error')
    t.dateTime('created_at')
  })
})
afterAll(async () => {
  await k().destroy()
})
beforeEach(async () => {
  h.admins.clear()
  h.holders.clear()
  h.fullReaders.clear()
  h.sent = []
  wd.forgetWebhookMakerVerdicts()
  await k()('nivaro_users').delete()
  await k()('nivaro_webhooks').delete()
  await k()('nivaro_users').insert({ id: MAKER, role: 'r', status: 'active' })
  await k()('nivaro_webhooks').insert([
    {
      name: 'admin-made',
      collections: '["orders"]',
      events: '["create"]',
      url: 'https://admin.example/hook',
      method: 'POST',
      enabled: true,
      created_via_permission: null
    },
    {
      name: 'holder-made',
      collections: '["orders"]',
      events: '["create"]',
      url: 'https://holder.example/hook',
      method: 'POST',
      enabled: true,
      created_via_permission: true,
      created_by: MAKER
    }
  ])
})

const fire = async () => {
  h.sent = []
  await wd.fireWebhooks('orders', 'create', { id: 1 })
  // dispatch is fire-and-forget
  await new Promise((r) => setTimeout(r, 30))
  return [...h.sent].sort()
}

describe('webhooks made through core.webhooks.manage', () => {
  it('send while the maker holds the key and reads the collections in full', async () => {
    h.holders.add(MAKER)
    h.fullReaders.add(MAKER)
    expect(await fire()).toEqual(['https://admin.example/hook', 'https://holder.example/hook'])
  })

  it('stop when the maker loses the key; admin-made ones keep sending', async () => {
    h.fullReaders.add(MAKER)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await fire()).toEqual(['https://admin.example/hook'])
    // Logged once, not on every write.
    wd.forgetWebhookMakerVerdicts()
    expect(await fire()).toEqual(['https://admin.example/hook'])
    const notes = warn.mock.calls.filter((c) => String(c[0]).includes('not sent'))
    expect(notes.length).toBeGreaterThanOrEqual(1)
    warn.mockRestore()
  })

  it('stop when the maker no longer reads a collection in full', async () => {
    h.holders.add(MAKER)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await fire()).toEqual(['https://admin.example/hook'])
  })

  it('keep sending when the maker is an administrator now', async () => {
    h.admins.add(MAKER)
    expect(await fire()).toEqual(['https://admin.example/hook', 'https://holder.example/hook'])
  })

  it('stop when the maker is gone or no longer active', async () => {
    h.holders.add(MAKER)
    h.fullReaders.add(MAKER)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await k()('nivaro_users').where({ id: MAKER }).update({ status: 'suspended' })
    expect(await fire()).toEqual(['https://admin.example/hook'])
    wd.forgetWebhookMakerVerdicts()
    await k()('nivaro_users').delete()
    expect(await fire()).toEqual(['https://admin.example/hook'])
  })

  it('makerMayStillSend: an unflagged webhook always may; a flagged one with no maker never', async () => {
    expect(
      await wd.makerMayStillSend({ id: 9, url: 'x', method: null, headers: null, secret: null })
    ).toBe(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      await wd.makerMayStillSend({
        id: 10,
        url: 'x',
        method: null,
        headers: null,
        secret: null,
        created_via_permission: 1,
        created_by: null
      })
    ).toBe(false)
  })
})
