import { readFileSync } from 'node:fs'
import fastifyCookie from '@fastify/cookie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * services/partner-accounts.ts: the one partner rule (partnerSignInRefusal), the check cache
 * (stale-if-error on internal paths, 5 minutes at most), multi-tenant inertness, and its use by
 * the socket handshake session reader and the socket.io sign-in.
 */

const users = vi.hoisted(() => new Map<string, Record<string, unknown>>())
vi.mock('../db/index.js', () => {
  const db = vi.fn(() => {
    let where: Record<string, unknown> = {}
    const c: Record<string, unknown> = {
      where: (w: Record<string, unknown>) => {
        where = w
        return c
      },
      first: async () => users.get(String(where.id)) ?? null
    }
    return c
  })
  return { db, _staticDb: db, _backgroundDb: null, resolveDb: () => db }
})

import { config } from '../config.js'
import {
  forgetPartnerAccount,
  PARTNER_STALE_MAX_MS,
  partnerAccountState,
  partnerSignInRefusal,
  registerPartnerAccountCheck,
  resetPartnerAccountsForTest
} from './partner-accounts.js'
import { handshakeSessionUser } from './socket-handshake-session.js'

const states: Record<string, 'active' | 'pending' | 'disabled' | 'throw' | undefined> = {}
const saved = { ...process.env }

beforeEach(() => {
  resetPartnerAccountsForTest()
  for (const k of Object.keys(states)) delete states[k]
  registerPartnerAccountCheck(async (id) => {
    const s = states[id]
    if (s === 'throw') throw new Error('db blip')
    return s ?? null
  })
})
afterEach(() => {
  process.env = { ...saved }
  vi.restoreAllMocks()
  users.clear()
})

const PORTAL = { host: 'portal.test' }

describe('partnerSignInRefusal', () => {
  it('internal: a partner session is refused (kept); a partner account by any credential too', async () => {
    states.P = 'active'
    states.D = 'disabled'
    expect(
      await partnerSignInRefusal({
        host: null,
        userId: 'S',
        session: { partnerHost: 'portal.test' }
      })
    ).toEqual({ code: 'PARTNER_SESSION_ELSEWHERE', endSession: false })
    expect(
      await partnerSignInRefusal({ host: null, userId: 'S', session: { partnerSetup: true } })
    ).toEqual({ code: 'PARTNER_SESSION_ELSEWHERE', endSession: false })
    expect(await partnerSignInRefusal({ host: null, userId: 'P', session: null })).toEqual({
      code: 'PARTNER_ACCOUNT_REFUSED',
      endSession: false
    })
    expect(await partnerSignInRefusal({ host: null, userId: 'D', session: {} })).toEqual({
      code: 'PARTNER_ACCOUNT_REFUSED',
      endSession: true
    })
    expect(await partnerSignInRefusal({ host: null, userId: 'S', session: {} })).toBeNull()
  })

  it('partner host: only a session made on THIS host, of a live partner account', async () => {
    states.P = 'active'
    states.D = 'disabled'
    states.X = 'throw'
    const on = (userId: string, session: Record<string, unknown> | null) =>
      partnerSignInRefusal({ host: PORTAL, userId, session })
    expect(await on('P', { partnerHost: 'portal.test' })).toBeNull()
    expect(await on('P', null)).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('P', {})).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('P', { partnerHost: 'other.test' })).toMatchObject({
      code: 'PARTNER_SESSION_ELSEWHERE'
    })
    expect(
      await partnerSignInRefusal({
        host: { host: 'portal.test', strict: true },
        userId: 'P',
        session: { partnerHost: 'portal.test' }
      })
    ).toMatchObject({ code: 'PARTNER_SESSION_ELSEWHERE' })
    expect(await on('D', { partnerHost: 'portal.test' })).toEqual({
      code: 'ACCOUNT_NOT_ACTIVE',
      endSession: true
    })
    expect(await on('S', { partnerHost: 'portal.test' })).toEqual({
      code: 'ACCOUNT_NOT_ACTIVE',
      endSession: true
    })
    expect(await on('X', { partnerHost: 'portal.test' })).toEqual({
      code: 'PARTNER_ACCOUNT_UNKNOWN',
      endSession: false
    })
  })
})

describe('a failing check', () => {
  it('internal (stale): a verdict under 5 minutes stands, older or none = unknown, never null', async () => {
    const t0 = Date.now()
    const now = vi.spyOn(Date, 'now').mockReturnValue(t0)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    states.S = 'throw'
    now.mockReturnValue(t0 + 2 * 60_000)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBeNull()
    now.mockReturnValue(t0 + PARTNER_STALE_MAX_MS + 60_000)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBe('unknown')
    forgetPartnerAccount('S')
    now.mockReturnValue(t0)
    expect(await partnerAccountState('S', { onError: 'stale' })).toBe('unknown')
    expect(await partnerSignInRefusal({ host: null, userId: 'S', session: {} })).toEqual({
      code: 'PARTNER_ACCOUNT_REFUSED',
      endSession: false
    })
  })

  it('refuse (partner host / default): unknown even with a fresh cached verdict', async () => {
    states.P = 'active'
    expect(await partnerAccountState('P')).toBe('active')
    states.P = 'throw'
    expect(await partnerAccountState('P', { fresh: true })).toBe('unknown')
  })

  it('an answer that is not a state is treated as a failure', async () => {
    resetPartnerAccountsForTest()
    registerPartnerAccountCheck(async () => 'admin' as never)
    expect(await partnerAccountState('S')).toBe('unknown')
  })

  it('warns at most once a minute', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    states.S = 'throw'
    for (let i = 0; i < 5; i++) await partnerAccountState(`S`, { onError: 'stale', fresh: true })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('multi-tenant', () => {
  it('registered checks are inert on a multi-tenant deployment', async () => {
    states.P = 'disabled'
    process.env.CLOUD_META_DB_URL = 'postgres://meta@127.0.0.1:1/meta'
    expect(await partnerAccountState('P')).toBeNull()
  })
})

describe('socket handshake session (tenant:join)', () => {
  const sign = (sid: string) =>
    `nivaro_session=${encodeURIComponent(new fastifyCookie.Signer(config.SESSION_SECRET, 'sha256').sign(sid))}`
  const headers = { origin: 'https://a.example', host: 'a.example', cookie: sign('s1') }
  const redis = (blob: Record<string, unknown>) =>
    ({
      mget: vi.fn(async (...keys: string[]) =>
        keys.map((k) => (k === 'sess:s1' ? JSON.stringify(blob) : null))
      )
    }) as never

  it('a partner session or a partner account signs no socket in', async () => {
    users.set('S', { id: 'S', status: 'active', role: 'R' })
    users.set('P', { id: 'P', status: 'active', role: 'R' })
    states.P = 'active'
    const sock = { handshake: { headers } }
    expect((await handshakeSessionUser(sock, redis({ userId: 'S' })))?.sid).toBe('s1')
    expect(
      await handshakeSessionUser(sock, redis({ userId: 'S', partnerHost: 'portal.test' }))
    ).toBeNull()
    expect(await handshakeSessionUser(sock, redis({ userId: 'S', partnerSetup: true }))).toBeNull()
    expect(await handshakeSessionUser(sock, redis({ userId: 'P' }))).toBeNull()
  })
})

describe('wiring: every other session / credential reader applies the rule', () => {
  const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

  it('socket.io: signInJudged refuses first, and every auth path (ws token, View-as, static) goes through it', () => {
    const s = src('../plugins/socketio.ts')
    const judged = s.slice(s.indexOf('const signInJudged = async'))
    const body = judged.slice(0, judged.indexOf('accessPendingSocket('))
    expect(body).toContain(
      'if (await partnerSignInRefusal({ host: null, userId: user.id, session: null })) return false'
    )
    const onAuth = s.slice(
      s.indexOf('const onAuth = async'),
      s.indexOf('const mintedForThisTenant')
    )
    expect(onAuth.match(/signInJudged\(/g)?.length).toBe(3)
    expect(onAuth).not.toMatch(/\bsignIn\(/)
  })

  it('graphql-ws, the session principal and the Teams connect page call it', () => {
    expect(src('../plugins/graphql.ts')).toMatch(
      /partnerSignInRefusal\(\{ host: null, userId, session: null \}\)/
    )
    expect(src('../middleware/authenticate.ts')).toMatch(
      /partnerSignInRefusal\(\{\s*host: partnerHostOf\(req\),\s*userId: user\.id,\s*session: req\.session\s*\}\)/
    )
    expect(src('../routes/teams-bot.ts')).toContain('partnerSignInRefusal({ host: null')
  })
})
