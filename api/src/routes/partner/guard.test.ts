import { randomBytes } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { PARTNER_PROOF_HEADER, resetPartnerHostsForTest } from '../../services/partner-hosts.js'
import { partnerErrorHandler, partnerHostOnly, requirePartnerCaller } from './guard.js'
import { partnerApiRoutes } from './index.js'

// The partner API's gates: partner host only, the partner caller, and the fixed error envelope
// (never the error's own text).

const wall = vi.hoisted(() => ({
  answer: { kind: 'deny' } as unknown
}))
vi.mock('../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async () => wall.answer)
}))

const WS = '11111111-1111-4111-8111-111111111111'
const PROOF = randomBytes(24).toString('hex')
const HOST = 'partners.example.com'
const onPartnerHost = { host: HOST, [PARTNER_PROOF_HEADER]: PROOF }

const caller = (workspaceId: string) => ({
  userId: '33333333-3333-4333-8333-333333333333',
  orgId: '22222222-2222-4222-8222-222222222222',
  orgItemId: '7',
  workspaceId,
  isOrgAdmin: false
})

let app: FastifyInstance
beforeAll(async () => {
  resetPartnerHostsForTest({
    PARTNER_HOSTS: JSON.stringify([{ host: HOST, workspace: WS, routes: [] }]),
    PARTNER_HOST_PROOF: PROOF
  })
  app = Fastify({ logger: false })
  await app.register(
    async (scope) => {
      scope.setErrorHandler(partnerErrorHandler)
      scope.get('/host-only', { preHandler: partnerHostOnly }, async () => ({ ok: true }))
      scope.get(
        '/caller',
        { preHandler: [partnerHostOnly, requirePartnerCaller] },
        async (req) => ({
          org: req.partnerCaller?.orgId
        })
      )
      scope.get('/boom', async () => {
        throw new Error('SQLSTATE secret column x')
      })
      scope.get('/refuse', async () => {
        throw new PartnerRefusal('INVALID')
      })
      scope.get('/slow-down', async () => {
        throw Object.assign(new Error('rate limit details for 10.0.0.1'), { statusCode: 429 })
      })
      scope.post(
        '/validated',
        {
          schema: {
            body: {
              type: 'object',
              required: ['secret_field_name'],
              properties: { secret_field_name: { type: 'string' } }
            }
          }
        },
        async () => ({ ok: true })
      )
    },
    { prefix: '/t' }
  )
  await app.register(partnerApiRoutes, { prefix: '/api/partner' })
  await app.ready()
})
afterAll(async () => {
  await app.close()
  resetPartnerHostsForTest()
})

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found.' } }

describe('partnerHostOnly', () => {
  it('answers the 404 envelope on an internal request', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/host-only', headers: { host: HOST } })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('answers 404 on a strict host (a proof whose host matches no partner host)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/t/host-only',
      headers: { host: 'other.example.com', [PARTNER_PROOF_HEADER]: PROOF }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('lets a partner-host request through', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/host-only', headers: onPartnerHost })
    expect(res.statusCode).toBe(200)
  })
})

describe('requirePartnerCaller', () => {
  it('refuses NOT_FOUND while the wall says deny', async () => {
    wall.answer = { kind: 'deny' }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it('refuses an internal caller', async () => {
    wall.answer = { kind: 'internal' }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it("refuses a partner of another workspace than the host's", async () => {
    wall.answer = { kind: 'partner', caller: caller('99999999-9999-4999-8999-999999999999') }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.json()).toEqual(NOT_FOUND)
  })

  it("sets req.partnerCaller for a partner of the host's workspace", async () => {
    wall.answer = { kind: 'partner', caller: caller(WS.toUpperCase()) }
    const res = await app.inject({ method: 'GET', url: '/t/caller', headers: onPartnerHost })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ org: '22222222-2222-4222-8222-222222222222' })
  })
})

describe('partnerErrorHandler', () => {
  it('turns any other error into BUSY, never echoing its text', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/boom' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ error: { code: 'BUSY', message: 'Busy. Try again shortly.' } })
    expect(res.body).not.toMatch(/SQLSTATE|secret|column|\bx\b/)
  })

  it('answers a PartnerRefusal with its envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/refuse' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({
      error: { code: 'INVALID', message: 'That request is not valid.' }
    })
  })

  it('answers a validation error INVALID without naming the field', async () => {
    const res = await app.inject({ method: 'POST', url: '/t/validated', payload: {} })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('INVALID')
    expect(res.body).not.toContain('secret_field_name')
  })

  it('answers an unreadable body INVALID', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/t/validated',
      headers: { 'content-type': 'application/json' },
      payload: '{"secret_field_name":'
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('INVALID')
  })

  it('answers a 429 RATE_LIMITED', async () => {
    const res = await app.inject({ method: 'GET', url: '/t/slow-down' })
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({
      error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.' }
    })
    expect(res.body).not.toContain('10.0.0.1')
  })
})

describe('partnerApiRoutes', () => {
  it('answers NOT_FOUND for a path no route claims, on any host', async () => {
    for (const headers of [{ host: HOST }, onPartnerHost]) {
      const res = await app.inject({ method: 'GET', url: '/api/partner/nothing-here', headers })
      expect(res.statusCode).toBe(404)
      expect(res.json()).toEqual(NOT_FOUND)
    }
  })

  it('puts partnerHostOnly first on every route under the prefix', async () => {
    const probe = Fastify({ logger: false })
    await probe.register(
      async (scope) => {
        await partnerApiRoutes(scope)
        scope.get('/plain', async () => ({}))
        scope.get('/listed', { preHandler: [requirePartnerCaller] }, async () => ({}))
      },
      { prefix: '/api/partner' }
    )
    await probe.ready()
    const res = await probe.inject({
      method: 'GET',
      url: '/api/partner/plain',
      headers: { host: HOST }
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual(NOT_FOUND)
    const ok = await probe.inject({
      method: 'GET',
      url: '/api/partner/plain',
      headers: onPartnerHost
    })
    expect(ok.statusCode).toBe(200)
    await probe.close()
  })
})
