// nivaro.partner.*: commands, envelope errors, multipart upload through the client's own fetch,
// and the EventSource stream. Runs against the built dist: `pnpm run build && pnpm test`.
import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { createNivaro, PartnerApiError } from '../dist/index.js'

const json = (status, body) => ({
  ok: status < 400,
  status,
  statusText: String(status),
  headers: new Headers({ 'content-type': 'application/json' }),
  json: async () => body,
  text: async () => JSON.stringify(body)
})

function setup(reply = { data: { ok: true } }, status = 200) {
  const calls = []
  const fetch = async (url, init) => {
    const u = new URL(url)
    calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), method: init.method, body: init.body, init })
    return json(status, typeof reply === 'function' ? reply(calls.length) : reply)
  }
  const nivaro = createNivaro('https://p.example.com', {
      fetch, recovery: { enabled: false } })
  return { nivaro, calls, last: () => calls[calls.length - 1] }
}

describe('nivaro.partner commands', () => {
  it('me / updateMe / workspace', async () => {
    const { nivaro, last } = setup({ id: 'u1' })
    assert.deepEqual(await nivaro.partner.me(), { id: 'u1' })
    assert.equal(last().path, '/api/partner/me')
    await nivaro.partner.updateMe({ first_name: 'A' })
    assert.equal(last().method, 'PATCH')
    assert.deepEqual(JSON.parse(last().body), { first_name: 'A' })
    await nivaro.partner.workspace()
    assert.equal(last().path, '/api/partner/workspace')
  })

  it('list builds the query and keeps data + meta', async () => {
    const { nivaro, last } = setup({ data: [{ id: 1 }], meta: { total: 1, page: 2, limit: 10 } })
    const res = await nivaro.partner.list('quotes', {
      filter: { status: { _eq: 'open' } },
      sort: '-id',
      fields: ['id', 'status'],
      page: 2,
      limit: 10
    })
    assert.equal(res.meta.total, 1)
    assert.equal(last().path, '/api/partner/records/quotes')
    assert.deepEqual(last().query, {
      filter: '{"status":{"_eq":"open"}}',
      sort: '-id',
      fields: 'id,status',
      page: '2',
      limit: '10'
    })
  })

  it('record calls', async () => {
    const { nivaro, last } = setup()
    const body = () => JSON.parse(last().body)
    await nivaro.partner.get('quotes', 'a/b')
    assert.equal(last().path, '/api/partner/records/quotes/a%2Fb')
    await nivaro.partner.create('quotes', { note: 'x' })
    assert.equal(last().method, 'POST')
    assert.deepEqual(body(), { note: 'x' })
    await nivaro.partner.update('quotes', 5, { note: 'y' })
    assert.equal(last().method, 'PATCH')
    assert.equal(last().path, '/api/partner/records/quotes/5')
    await nivaro.partner.move('quotes', 5, 't1', 'ok')
    assert.equal(last().path, '/api/partner/records/quotes/5/move')
    assert.deepEqual(body(), { transition: 't1', comment: 'ok' })
    await nivaro.partner.form('quotes', 5)
    assert.equal(last().path, '/api/partner/records/quotes/5/form')
    await nivaro.partner.files('quotes', 5)
    assert.equal(last().path, '/api/partner/records/quotes/5/files')
    await nivaro.partner.comments('quotes', 5)
    assert.equal(last().path, '/api/partner/records/quotes/5/comments')
    assert.equal(last().method, 'GET')
    await nivaro.partner.comment('quotes', 5, 'hi')
    assert.equal(last().method, 'POST')
    assert.deepEqual(body(), { text: 'hi' })
  })

  it('adds an authenticator later: start with the password, confirm with a code', async () => {
    const { nivaro, last } = setup({ data: { qr: 'data:image/png;base64,AA', uri: 'otpauth://x', secret: 'S' } })
    const started = await nivaro.partner.authenticatorStart('pw 1')
    assert.deepEqual(started, { qr: 'data:image/png;base64,AA', uri: 'otpauth://x', secret: 'S' })
    assert.equal(last().path, '/api/partner/me/authenticator')
    assert.equal(last().method, 'POST')
    assert.deepEqual(JSON.parse(last().body), { password: 'pw 1' })
    const { nivaro: n2, last: last2 } = setup({ data: { second_factor: 'totp' } })
    assert.deepEqual(await n2.partner.authenticatorConfirm('123456'), { second_factor: 'totp' })
    assert.equal(last2().path, '/api/partner/me/authenticator/confirm')
    assert.deepEqual(JSON.parse(last2().body), { token: '123456' })
  })

  it('notifications, team, activity, invites', async () => {
    const { nivaro, last } = setup()
    const body = () => JSON.parse(last().body)
    await nivaro.partner.notifications()
    assert.equal(last().path, '/api/partner/notifications')
    assert.deepEqual(last().query, {})
    await nivaro.partner.notifications({ before: 41 })
    assert.equal(last().path, '/api/partner/notifications')
    assert.deepEqual(last().query, { before: '41' })
    await nivaro.partner.markRead(['1', '2'])
    assert.equal(last().path, '/api/partner/notifications/read')
    assert.deepEqual(body(), { ids: ['1', '2'] })
    await nivaro.partner.team()
    assert.equal(last().path, '/api/partner/team')
    await nivaro.partner.invite('a@b.co')
    assert.equal(last().path, '/api/partner/team/invites')
    assert.deepEqual(body(), { email: 'a@b.co' })
    await nivaro.partner.updateMember('u2', { status: 'disabled' })
    assert.equal(last().method, 'PATCH')
    assert.equal(last().path, '/api/partner/team/u2')
    await nivaro.partner.activity({ since: '2026-12-01', limit: 50 })
    assert.deepEqual(last().query, { since: '2026-12-01', limit: '50' })
    await nivaro.partner.acceptInvite({ code: 'c', name: 'N', password: 'p'.repeat(12) })
    assert.equal(last().path, '/api/partner/invites/accept')
    assert.equal(body().code, 'c')
  })

  it('team: the members array; an org admin also gets invites on it', async () => {
    const member = { user_id: 'u1', email: 'a@b.co', name: 'A', status: 'active', is_org_admin: true }
    const invite = { email: 'n@b.co', status: 'waiting_for_staff', expires_at: '2026-12-12T00:00:00.000Z' }
    const plain = await setup({ data: [member] }).nivaro.partner.team()
    assert.ok(Array.isArray(plain))
    assert.deepEqual([...plain], [member])
    assert.equal('invites' in plain, false)
    const admin = await setup({ data: [member], invites: [invite] }).nivaro.partner.team()
    assert.ok(Array.isArray(admin))
    assert.deepEqual([...admin], [member])
    assert.deepEqual(admin.invites, [invite])
    assert.equal(admin.length, 1)
  })

  it('downloadUrl points at the partner file route', () => {
    const { nivaro } = setup()
    assert.equal(nivaro.partner.downloadUrl('f 1'), 'https://p.example.com/api/partner/files/f%201')
  })

  it('maps the partner envelope to PartnerApiError', async () => {
    const { nivaro } = setup({ error: { code: 'NOT_FOUND', message: 'Not found.' } }, 404)
    const err = await nivaro.partner.get('q', 1).catch((e) => e)
    assert.ok(err instanceof PartnerApiError)
    assert.equal(err.code, 'NOT_FOUND')
    assert.equal(err.status, 404)
    assert.equal(err.message, 'Not found.')
  })

  it('leaves a non-envelope failure alone', async () => {
    const nivaro = createNivaro('https://p.example.com', {
      fetch: async () => json(500, { error: 'boom' }),
      recovery: { enabled: false }
    })
    const err = await nivaro.partner.me().catch((e) => e)
    assert.ok(!(err instanceof PartnerApiError))
    assert.equal(err.status, 500)
  })
})

describe('nivaro.partner.upload', () => {
  it('goes through the custom fetch, credentials and headers of the client', async () => {
    const seen = []
    const fetch = async (url, init) => {
      seen.push({ url, init })
      return json(200, { data: { id: 'f1' } })
    }
    const hooks = []
    const nivaro = createNivaro('https://p.example.com', {
      fetch,
      headers: { 'x-test': '1' },
      onRequest: (i) => hooks.push(i.path),
      recovery: { enabled: false }
    })
    const out = await nivaro.partner.upload('quotes', 5, new Blob(['x']), 'a.txt')
    assert.deepEqual(out, { id: 'f1' })
    assert.equal(seen[0].url, 'https://p.example.com/api/partner/records/quotes/5/files')
    assert.equal(seen[0].init.method, 'POST')
    assert.ok(seen[0].init.body instanceof FormData)
    assert.equal(seen[0].init.credentials, 'include')
    assert.equal(seen[0].init.headers['x-test'], '1')
    assert.deepEqual(hooks, ['/partner/records/quotes/5/files'])
  })

  it('maps an envelope refusal', async () => {
    const nivaro = createNivaro('https://p.example.com', {
      fetch: async () => json(403, { error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } }),
      recovery: { enabled: false }
    })
    const err = await nivaro.partner.upload('quotes', 5, new Blob(['x']), 'a.txt').catch((e) => e)
    assert.ok(err instanceof PartnerApiError)
    assert.equal(err.code, 'NOT_ALLOWED')
    assert.equal(err.status, 403)
  })
})

describe('nivaro.partner.events', () => {
  class FakeES {
    static all = []
    onopen = null
    onmessage = null
    onerror = null
    closed = false
    constructor(url, init) {
      this.url = url
      this.init = init
      FakeES.all.push(this)
    }
    addEventListener() {}
    close() {
      this.closed = true
    }
  }

  it('throws a clear error when EventSource is missing', () => {
    const { nivaro } = setup()
    assert.equal(globalThis.EventSource, undefined)
    assert.throws(() => nivaro.partner.events(() => {}), /EventSource/)
  })

  it('delivers parsed events, reconnects with backoff, close() stops it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    FakeES.all = []
    const { nivaro } = setup()
    const got = []
    const handle = nivaro.partner.events((e) => got.push(e), {
      eventSource: FakeES,
      minBackoffMs: 1000,
      maxBackoffMs: 4000
    })
    assert.equal(FakeES.all[0].url, 'https://p.example.com/api/partner/events')
    FakeES.all[0].onmessage({ data: '{"kind":"record_changed","collection":"q","id":"1"}' })
    FakeES.all[0].onmessage({ data: 'not json' })
    assert.deepEqual(got, [{ kind: 'record_changed', collection: 'q', id: '1' }])

    FakeES.all[0].onerror()
    assert.equal(FakeES.all[0].closed, true)
    t.mock.timers.tick(999)
    assert.equal(FakeES.all.length, 1)
    t.mock.timers.tick(1)
    assert.equal(FakeES.all.length, 2)
    FakeES.all[1].onerror()
    t.mock.timers.tick(1999)
    assert.equal(FakeES.all.length, 2)
    t.mock.timers.tick(1)
    assert.equal(FakeES.all.length, 3)

    handle.close()
    assert.equal(FakeES.all[2].closed, true)
    FakeES.all[2].onerror()
    t.mock.timers.tick(60000)
    assert.equal(FakeES.all.length, 3)
  })
})
