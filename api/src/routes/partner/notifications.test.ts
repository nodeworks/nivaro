import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  A1,
  B1,
  boot,
  ctx,
  expectRateLimited,
  hdr,
  shutdown
} from '../../test/helpers/partner-routes.js'

// Partner notifications routes. The shared harness (schema, host, callers) is src/test/helpers/partner-routes.ts.
vi.mock('../../db/index.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).dbMock(await orig())
)
vi.mock('../../middleware/authenticate.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).authMock()
)
vi.mock('../../services/partner/wall.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).wallMock()
)
vi.mock('../../services/partner/shares.js', async () =>
  (await import('../../test/helpers/partner-routes.js')).sharesMock()
)
vi.mock('../../services/partner/audit.js', async (orig) =>
  (await import('../../test/helpers/partner-routes.js')).auditMock(await orig())
)

afterAll(shutdown)

const { notificationsRoutes } = await import('./notifications.js')
beforeAll(() => boot(notificationsRoutes))
beforeEach(async () => {
  await ctx.k('nivaro_notifications').del()
  await ctx.k('nivaro_notifications').insert([
    {
      recipient: A1,
      subject: 'p1',
      category: 'partner',
      timestamp: new Date(2026, 0, 1),
      target: JSON.stringify({ kind: 'external', url: 'https://partners.example.com/records/x/1' })
    },
    {
      recipient: A1,
      subject: 'internal one',
      category: 'comment',
      timestamp: new Date(2026, 0, 2)
    },
    { recipient: A1, subject: 'no category', category: null, timestamp: new Date(2026, 0, 3) },
    { recipient: B1, subject: 'b only', category: 'partner', timestamp: new Date(2026, 0, 4) }
  ])
})

describe('partner notifications', () => {
  it("lists only the caller's partner-category rows", async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/notifications',
      headers: hdr(A1)
    })
    const data = res.json().data
    expect(data.map((n: { subject: string }) => n.subject)).toEqual(['p1'])
    expect(data[0].link).toBe('https://partners.example.com/records/x/1')
  })

  it('names the kind from the stored why; none (or a non-partner one) = null', async () => {
    const why = (kind: string) => JSON.stringify({ why: { kind, text: 'x' } })
    await ctx.k('nivaro_notifications').insert([
      {
        recipient: A1,
        subject: 'k1',
        category: 'partner',
        timestamp: new Date(2026, 1, 1),
        detail: why('partner:round_sent')
      },
      {
        recipient: A1,
        subject: 'k2',
        category: 'partner',
        timestamp: new Date(2026, 1, 2),
        detail: why('rules')
      },
      {
        recipient: A1,
        subject: 'k3',
        category: 'partner',
        timestamp: new Date(2026, 1, 3),
        detail: why('partner:Bad Kind')
      },
      {
        recipient: A1,
        subject: 'k4',
        category: 'partner',
        timestamp: new Date(2026, 1, 4),
        detail: '{not json'
      }
    ])
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/partner/notifications',
      headers: hdr(A1)
    })
    const kind = (subject: string) =>
      res.json().data.find((n: { subject: string }) => n.subject === subject).kind
    expect(kind('k1')).toBe('round_sent')
    expect(kind('k2')).toBeNull()
    expect(kind('k3')).toBeNull()
    expect(kind('k4')).toBeNull()
    expect(kind('p1')).toBeNull()
  })

  it("pages 50 at a time with ?before=<id>, never past the caller's own rows", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      recipient: A1,
      subject: `n${i}`,
      category: 'partner',
      timestamp: new Date(2026, 2, 1, 0, 0, i)
    }))
    for (let i = 0; i < rows.length; i += 30)
      await ctx.k('nivaro_notifications').insert(rows.slice(i, i + 30))
    const get = async (q = '') =>
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/partner/notifications${q}`,
          headers: hdr(A1)
        })
      ).json()
    const first = (await get()).data as Array<{ id: number }>
    expect(first).toHaveLength(50)
    const second = (await get(`?before=${first[49].id}`)).data as Array<{ id: number }>
    expect(second).toHaveLength(50)
    expect(second[0].id).toBeLessThan(first[49].id)
    const third = (await get(`?before=${second[49].id}`)).data as Array<{ id: number }>
    // 121 own partner rows in all: 50 + 50 + 21.
    expect(third).toHaveLength(21)
    expect(new Set([...first, ...second, ...third].map((n) => n.id)).size).toBe(121)
    // Another person's rows never page in.
    expect((await get('?before=1')).data).toEqual([])
  })

  it('refuses a before that is not a positive whole number', async () => {
    for (const q of [
      '?before=abc',
      '?before=0',
      '?before=-3',
      '?before=1.5',
      '?before=99999999999999999999'
    ])
      expect(
        (
          await ctx.app.inject({
            method: 'GET',
            url: `/api/partner/notifications${q}`,
            headers: hdr(A1)
          })
        ).json().error.code
      ).toBe('INVALID')
  })

  it('marks only own partner rows read', async () => {
    const rows = await ctx.k('nivaro_notifications').select('id', 'subject')
    const id = (s: string) => rows.find((r: { subject: string }) => r.subject === s).id
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/partner/notifications/read',
      headers: hdr(A1),
      payload: { ids: [id('p1'), id('b only'), id('internal one')] }
    })
    expect(res.json().data.updated).toBe(1)
    const after = await ctx.k('nivaro_notifications').select('subject', 'status')
    expect(
      after
        .filter((r: { status: string }) => r.status === 'read')
        .map((r: { subject: string }) => r.subject)
    ).toEqual(['p1'])
  })

  it('refuses a bad ids body', async () => {
    for (const payload of [{}, { ids: [] }, { ids: ['x'] }, { ids: [1.5] }]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/partner/notifications/read',
        headers: hdr(A1),
        payload
      })
      expect(res.json().error.code).toBe('INVALID')
    }
  })
})

describe('partner notifications rate limit', () => {
  it('answers RATE_LIMITED over the limit and BUSY when Redis fails', async () => {
    await expectRateLimited({ method: 'GET', url: '/api/partner/notifications', user: A1 })
  })
})
