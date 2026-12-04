// vitest is not an @nivaro/sdk dependency (the package's own runner is node --test); this file runs
// through another workspace package's vitest, so tsc cannot resolve the import.
// @ts-expect-error
import { describe, expect, it, vi } from 'vitest'
import type { Command } from '../command.js'
import { NivaroError } from '../errors.js'
import { createPartnerClient, PartnerApiError } from './partner.js'

function setup(reply: unknown = { data: { ok: true } }) {
  const sent: Command<unknown>[] = []
  const client = createPartnerClient({
    request: async (c: Command<unknown>) => {
      sent.push(c)
      return reply as never
    },
    url: 'https://p.example.com',
    getToken: () => undefined
  })
  return { client, sent }
}

const last = (sent: Command<unknown>[]) => {
  const c = sent[sent.length - 1]
  return { m: c._method, p: c._path, q: c._params, b: c._body }
}

describe('partner client commands', () => {
  it('me / updateMe / workspace', async () => {
    const { client, sent } = setup({ id: 'u1' })
    expect(await client.me()).toEqual({ id: 'u1' })
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/me' })
    await client.updateMe({ first_name: 'A', phone: '1' })
    expect(last(sent)).toMatchObject({
      m: 'PATCH',
      p: '/partner/me',
      b: { first_name: 'A', phone: '1' }
    })
    await client.workspace()
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/workspace' })
  })

  it('list builds query params and keeps data + meta', async () => {
    const { client, sent } = setup({ data: [{ id: 1 }], meta: { total: 1, page: 2, limit: 10 } })
    const res = await client.list('quotes', {
      filter: { status: { _eq: 'open' } },
      sort: '-id',
      fields: ['id', 'status'],
      page: 2,
      limit: 10
    })
    expect(res.meta.total).toBe(1)
    expect(last(sent)).toEqual({
      m: 'GET',
      p: '/partner/records/quotes',
      q: {
        filter: '{"status":{"_eq":"open"}}',
        sort: '-id',
        fields: 'id,status',
        page: 2,
        limit: 10
      },
      b: undefined
    })
  })

  it('record calls encode path segments', async () => {
    const { client, sent } = setup()
    await client.get('quotes', 'a/b')
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/records/quotes/a%2Fb' })
    await client.create('quotes', { note: 'x' })
    expect(last(sent)).toMatchObject({ m: 'POST', p: '/partner/records/quotes', b: { note: 'x' } })
    await client.update('quotes', 5, { note: 'y' })
    expect(last(sent)).toMatchObject({
      m: 'PATCH',
      p: '/partner/records/quotes/5',
      b: { note: 'y' }
    })
    await client.move('quotes', 5, 't1', 'ok')
    expect(last(sent)).toMatchObject({
      m: 'POST',
      p: '/partner/records/quotes/5/move',
      b: { transition: 't1', comment: 'ok' }
    })
    await client.form('quotes', 5)
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/records/quotes/5/form' })
    await client.files('quotes', 5)
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/records/quotes/5/files' })
    await client.comments('quotes', 5)
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/records/quotes/5/comments' })
    await client.comment('quotes', 5, 'hi')
    expect(last(sent)).toMatchObject({
      m: 'POST',
      p: '/partner/records/quotes/5/comments',
      b: { text: 'hi' }
    })
  })

  it('notifications, team, activity, invites', async () => {
    const { client, sent } = setup()
    await client.notifications()
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/notifications' })
    await client.markRead(['1', '2'])
    expect(last(sent)).toMatchObject({
      m: 'POST',
      p: '/partner/notifications/read',
      b: { ids: ['1', '2'] }
    })
    await client.team()
    expect(last(sent)).toMatchObject({ m: 'GET', p: '/partner/team' })
    await client.invite('a@b.co')
    expect(last(sent)).toMatchObject({
      m: 'POST',
      p: '/partner/team/invites',
      b: { email: 'a@b.co' }
    })
    await client.updateMember('u2', { status: 'disabled' })
    expect(last(sent)).toMatchObject({
      m: 'PATCH',
      p: '/partner/team/u2',
      b: { status: 'disabled' }
    })
    await client.activity({ since: '2026-12-01', limit: 50 })
    expect(last(sent)).toMatchObject({
      m: 'GET',
      p: '/partner/activity',
      q: { since: '2026-12-01', limit: 50 }
    })
    await client.acceptInvite({ code: 'c', name: 'N', password: 'p'.repeat(12) })
    expect(last(sent)).toMatchObject({
      m: 'POST',
      p: '/partner/invites/accept',
      b: { code: 'c', name: 'N', password: 'p'.repeat(12) }
    })
  })

  it('downloadUrl points at the partner file route', () => {
    const { client } = setup()
    expect(client.downloadUrl('f 1')).toBe('https://p.example.com/api/partner/files/f%201')
  })

  it('maps the partner envelope to PartnerApiError', async () => {
    const client = createPartnerClient({
      request: async () => {
        throw new NivaroError({
          message: 'Not found.',
          status: 404,
          method: 'GET',
          path: '/partner/records/q/1',
          response: { error: { code: 'NOT_FOUND', message: 'Not found.' } }
        })
      }
    })
    const err = await client.get('q', 1).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PartnerApiError)
    expect(err).toMatchObject({ code: 'NOT_FOUND', status: 404, message: 'Not found.' })
  })

  it('leaves a non-envelope failure alone', async () => {
    const boom = new Error('network')
    const client = createPartnerClient({
      request: async () => {
        throw boom
      }
    })
    await expect(client.me()).rejects.toBe(boom)
  })

  it('upload posts multipart with credentials and maps an envelope refusal', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ data: { id: 'f1' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    const client = createPartnerClient({
      request: async () => ({}) as never,
      url: 'https://p.example.com',
      getToken: () => undefined,
      fetch: fetcher as never
    })
    const out = await client.upload('quotes', 5, new Blob(['x']), 'a.txt')
    expect(out).toEqual({ id: 'f1' })
    expect(calls[0].url).toBe('https://p.example.com/api/partner/records/quotes/5/files')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.body).toBeInstanceOf(FormData)
    expect(calls[0].init.credentials).toBe('include')

    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' }
      })
    )
    await expect(client.upload('quotes', 5, new Blob(['x']), 'a.txt')).rejects.toMatchObject({
      code: 'NOT_ALLOWED',
      status: 403
    })
  })
})

describe('partner events', () => {
  class FakeES {
    static all: FakeES[] = []
    onopen: (() => void) | null = null
    onmessage: ((e: { data: string }) => void) | null = null
    onerror: (() => void) | null = null
    closed = false
    constructor(
      public url: string,
      public init?: unknown
    ) {
      FakeES.all.push(this)
    }
    addEventListener() {}
    close() {
      this.closed = true
    }
  }

  it('throws a clear error when EventSource is missing', () => {
    const { client } = setup()
    const had = (globalThis as { EventSource?: unknown }).EventSource
    delete (globalThis as { EventSource?: unknown }).EventSource
    try {
      expect(() => client.events(() => {})).toThrow(/EventSource/)
    } finally {
      if (had) (globalThis as { EventSource?: unknown }).EventSource = had
    }
  })

  it('delivers parsed events, reconnects with backoff, and close() stops it', () => {
    vi.useFakeTimers()
    FakeES.all = []
    const { client } = setup()
    const got: unknown[] = []
    const handle = client.events((e: unknown) => got.push(e), {
      eventSource: FakeES as never,
      minBackoffMs: 1000,
      maxBackoffMs: 4000
    })
    expect(FakeES.all[0].url).toBe('https://p.example.com/api/partner/events')
    FakeES.all[0].onmessage?.({ data: '{"kind":"record_changed","collection":"q","id":"1"}' })
    FakeES.all[0].onmessage?.({ data: 'not json' })
    expect(got).toEqual([{ kind: 'record_changed', collection: 'q', id: '1' }])

    FakeES.all[0].onerror?.()
    expect(FakeES.all[0].closed).toBe(true)
    vi.advanceTimersByTime(999)
    expect(FakeES.all).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeES.all).toHaveLength(2)
    FakeES.all[1].onerror?.()
    vi.advanceTimersByTime(1999)
    expect(FakeES.all).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(FakeES.all).toHaveLength(3)

    handle.close()
    expect(FakeES.all[2].closed).toBe(true)
    FakeES.all[2].onerror?.()
    vi.advanceTimersByTime(60000)
    expect(FakeES.all).toHaveLength(3)
    vi.useRealTimers()
  })
})
