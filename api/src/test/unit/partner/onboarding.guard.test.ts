import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The partner onboarding path end to end, on a real app over a real, fully migrated SQLite
// database (every core migration, 603 included): invite -> accept (setup-only session) ->
// TOTP enrolment (POST /api/two-factor/setup + /verify) -> the partner API answers data. In an
// `app_only` workspace TOTP is the only factor, so this is the only way in. Only the session
// store (an in-memory map shaped like the blob the sign-in routes write) and Redis (a small
// in-memory stand-in) are fakes.
const env = vi.hoisted(() => {
  const dir = `${(process.env.TMPDIR || '/tmp').replace(/\/$/, '')}/nivaro-onboarding-${process.pid}-${Date.now()}`
  process.env.DB_CLIENT = 'sqlite'
  process.env.DB_DATABASE = `${dir}/app.db`
  process.env.CRON_TICKS = 'off'
  return { dir }
})
// setup.ts stands in for the database everywhere; this file needs the real one.
vi.unmock('../../../db/index.js')

import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { generateSync } from 'otplib'
import { db, migrationDb, sqliteAfterMigrations } from '../../../db/index.js'
import { registerJsonBodyParser } from '../../../lib/json-body.js'
import { partnerNamespaceGuard } from '../../../routes/partner/namespace.js'
import { forgetPartnerConfig } from '../../../services/partner/config.js'
import {
  forgetPartnerMembership,
  registerCorePartnerAccounts
} from '../../../services/partner/membership.js'
import {
  PARTNER_PROOF_HEADER,
  partnerHostEarlyGate,
  partnerHostLateGate,
  resetPartnerHostsForTest
} from '../../../services/partner-hosts.js'

const APP_HOST = 'quotes.example.test'
const MIX_HOST = 'suppliers.example.test'
const APP_PROOF = '1a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081'
const MIX_PROOF = '9f8e7d6c5b4a30219f8e7d6c5b4a30219f8e7d6c5b4a3021'
const WS_APP = 'a1a1a1a1-0000-4000-8000-0000000000a1'
const WS_MIX = 'a2a2a2a2-0000-4000-8000-0000000000a2'
const ORG_APP = '0a0a0a0a-0000-4000-8000-0000000000a1'
const ORG_MIX = '0a0a0a0a-0000-4000-8000-0000000000a2'
const PARTNER_ROLE = 'd0000001-0000-4000-8000-000000000001'
const STAFF_ROLE = 'd0000002-0000-4000-8000-000000000002'
const STAFF = 'c0000001-0000-4000-8000-000000000001'
const CODE_APP = 'invite-code-app-only-0123456789'
const CODE_MIX = 'invite-code-app-or-email-0123456789'
const CODE_UPGRADE = 'invite-code-upgrade-path-0123456789'

const sessions = new Map<string, Record<string, unknown>>()

function fakeRedis() {
  const kv = new Map<string, { v: string; until: number | null }>()
  const live = (k: string) => {
    const e = kv.get(k)
    if (e && e.until !== null && e.until <= Date.now()) kv.delete(k)
    return kv.get(k)
  }
  const api: Record<string, unknown> = {
    status: 'ready',
    async get(k: string) {
      return live(k)?.v ?? null
    },
    async set(k: string, v: string, ...args: unknown[]) {
      let until: number | null = null
      for (let i = 0; i < args.length; i++) {
        const a = String(args[i]).toUpperCase()
        if (a === 'EX') until = Date.now() + Number(args[++i]) * 1000
        else if (a === 'PX') until = Date.now() + Number(args[++i])
      }
      kv.set(k, { v: String(v), until })
      return 'OK'
    },
    async del(...keys: string[]) {
      let n = 0
      for (const k of keys.flat()) if (kv.delete(k)) n++
      return n
    },
    async incr(k: string) {
      const e = live(k)
      const n = Number(e?.v ?? 0) + 1
      kv.set(k, { v: String(n), until: e?.until ?? null })
      return n
    },
    async expire(k: string, s: number) {
      const e = live(k)
      if (!e) return 0
      e.until = Date.now() + s * 1000
      return 1
    },
    async ttl(k: string) {
      const e = live(k)
      if (!e) return -2
      return e.until === null ? -1 : Math.ceil((e.until - Date.now()) / 1000)
    },
    async exists(...keys: string[]) {
      return keys.flat().filter((k) => live(k)).length
    },
    async publish() {
      return 0
    },
    async mget(...keys: string[]) {
      return keys.flat().map((k) => live(k)?.v ?? null)
    },
    async hgetall() {
      return {}
    },
    async smembers() {
      return []
    },
    /** No session keys are kept in this stand-in (the sessions live in the map above). */
    async scan() {
      return ['0', []]
    },
    duplicate() {
      const sub: Record<string, unknown> = {
        status: 'ready',
        on: () => sub,
        subscribe: async () => 1,
        unsubscribe: async () => 1,
        quit: async () => 'OK',
        disconnect: () => {}
      }
      return sub
    },
    on() {
      return api
    }
  }
  return new Proxy(api, {
    get(t, prop) {
      if (prop in t) return t[prop as string]
      if (typeof prop !== 'string' || ['then', 'getter', 'setter', 'toJSON'].includes(prop))
        return undefined
      return async () => null
    }
  })
}

let app: FastifyInstance
let k: Knex
const redis = fakeRedis()
const sha = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex')

async function seed() {
  k = db as unknown as Knex
  const now = new Date()
  await k('nivaro_roles').insert([
    // A partner role holds neither admin nor app access (invite acceptance checks it).
    { id: PARTNER_ROLE, name: 'Partners', admin_access: false, app_access: false },
    { id: STAFF_ROLE, name: 'Staff', admin_access: true, app_access: true }
  ])
  await k('nivaro_policies').insert({
    role: PARTNER_ROLE,
    collection: '*',
    action: 'read',
    fields: '*'
  })
  await k('nivaro_users').insert({
    id: STAFF,
    first_name: 'Sam',
    last_name: 'Staff',
    email: 'sam@internal.test',
    role: STAFF_ROLE,
    status: 'active',
    created_at: now
  })
  await k.schema.createTable('suppliers', (t) => {
    t.string('id', 64).primary()
    t.string('name', 200)
  })
  await k.schema.createTable('quotes', (t) => {
    t.increments('id').primary()
    t.string('title', 200)
    t.string('supplier', 64)
  })
  await k('nivaro_collections').insert([
    { collection: 'suppliers', accountability: 'all' },
    { collection: 'quotes', accountability: 'all' }
  ])
  await k('nivaro_fields').insert([
    { collection: 'suppliers', field: 'id', type: 'string', interface: 'input' },
    { collection: 'suppliers', field: 'name', type: 'string', interface: 'input' },
    { collection: 'quotes', field: 'id', type: 'integer', interface: 'input' },
    { collection: 'quotes', field: 'title', type: 'string', interface: 'input' },
    {
      collection: 'quotes',
      field: 'supplier',
      type: 'string',
      interface: 'select-dropdown-m2o',
      special: 'm2o'
    }
  ])
  await k('nivaro_relations').insert({
    many_collection: 'quotes',
    many_field: 'supplier',
    one_collection: 'suppliers'
  })
  await k('suppliers').insert([
    { id: 'sup-app', name: 'App Only Ltd' },
    { id: 'sup-mix', name: 'Mixed Ltd' }
  ])
  await k('quotes').insert([
    { id: 1, title: 'App-only quote', supplier: 'sup-app' },
    { id: 2, title: 'Mixed quote', supplier: 'sup-mix' }
  ])
  const workspace = async (
    id: string,
    name: string,
    secondFactor: string,
    host: string,
    proof: string
  ) => {
    await k('nivaro_workspaces').insert({ id, name, slug: name.toLowerCase(), kind: 'partner' })
    await k('nivaro_partner_workspaces').insert({
      workspace_id: id,
      org_collection: 'suppliers',
      partner_role: PARTNER_ROLE,
      second_factor: secondFactor
    })
    await k('nivaro_partner_hosts').insert({
      workspace_id: id,
      hostname: host,
      origin: `https://${host}`,
      proof_hash: sha(proof),
      status: 'active'
    })
    await k('nivaro_partner_collections').insert({
      workspace_id: id,
      collection: 'quotes',
      readable_fields: JSON.stringify(['title']),
      writable_fields: JSON.stringify([]),
      filterable_fields: JSON.stringify(['title']),
      may_create: false,
      share_field: 'supplier',
      share_field_may: 'read',
      transitions: JSON.stringify([])
    })
  }
  await workspace(WS_APP, 'Quotes', 'app_only', APP_HOST, APP_PROOF)
  await workspace(WS_MIX, 'Suppliers', 'app_or_email', MIX_HOST, MIX_PROOF)
  await k('nivaro_partner_orgs').insert([
    { id: ORG_APP, workspace_id: WS_APP, linked_item: 'sup-app', name: 'App', status: 'active' },
    { id: ORG_MIX, workspace_id: WS_MIX, linked_item: 'sup-mix', name: 'Mix', status: 'active' }
  ])
  const later = new Date(Date.now() + 7 * 86_400_000)
  await k('nivaro_partner_invites').insert([
    { org_id: ORG_APP, email: 'pat@app.test', code_hash: sha(CODE_APP), expires_at: later },
    { org_id: ORG_MIX, email: 'max@mix.test', code_hash: sha(CODE_MIX), expires_at: later },
    { org_id: ORG_APP, email: 'una@app.test', code_hash: sha(CODE_UPGRADE), expires_at: later }
  ])
}

async function buildApp() {
  registerCorePartnerAccounts()
  resetPartnerHostsForTest(process.env)
  app = Fastify({ logger: false, trustProxy: true })
  app.addHook('onRoute', partnerNamespaceGuard)
  app.decorate('redis', redis as never)
  app.addHook('onRequest', partnerHostEarlyGate)
  app.addHook('onRequest', partnerHostLateGate)
  registerJsonBodyParser(app)
  app.addHook('onRequest', async (req) => {
    const m = /(?:^|;\s*)sid=([^;]+)/.exec(String(req.headers.cookie ?? ''))
    const sid = m?.[1]
    const blob = sid ? sessions.get(sid) : undefined
    const s = (blob ?? {}) as Record<string, unknown>
    Object.defineProperty(s, 'sessionId', { value: sid ?? randomUUID(), configurable: true })
    Object.defineProperty(s, 'destroy', {
      configurable: true,
      value: async () => {
        if (sid) sessions.delete(sid)
      }
    })
    Object.defineProperty(s, 'regenerate', { configurable: true, value: async () => {} })
    Object.defineProperty(s, 'save', { configurable: true, value: async () => {} })
    ;(req as unknown as { session: unknown }).session = s
  })
  const { registerRoutes } = await import('../../../routes/index.js')
  await app.register(registerRoutes, { prefix: '/api' })
  await app.ready()
}

beforeAll(async () => {
  await migrationDb().migrate.latest()
  await sqliteAfterMigrations()
  await seed()
  await buildApp()
}, 240_000)

afterAll(async () => {
  await app?.close()
  await (db as unknown as Knex).destroy().catch(() => {})
  resetPartnerHostsForTest()
  rmSync(env.dir, { recursive: true, force: true })
})

async function call(
  host: string,
  proof: string,
  sid: string,
  method: string,
  url: string,
  payload?: unknown
) {
  const res = await app.inject({
    method: method as never,
    url,
    headers: { host, [PARTNER_PROOF_HEADER]: proof, cookie: `sid=${sid}` },
    ...(payload !== undefined ? { payload: payload as never } : {})
  })
  let json: unknown = null
  try {
    json = JSON.parse(res.body)
  } catch {
    /* not JSON */
  }
  return { status: res.statusCode, body: res.body, json }
}

/** Invite -> accept -> TOTP setup -> verify, on `host`; the session id and the new user id. */
async function onboard(host: string, proof: string, code: string) {
  const sid = randomUUID()
  sessions.set(sid, {})
  const accepted = await call(host, proof, sid, 'POST', '/api/partner/invites/accept', {
    code,
    name: 'Pat Partner',
    password: 'a long enough password 123'
  })
  expect(accepted.status, accepted.body).toBe(200)
  const s = sessions.get(sid) as Record<string, unknown>
  expect(s.partnerSetup).toBe(true)
  const userId = String(s.userId)
  const setup = await call(host, proof, sid, 'POST', '/api/two-factor/setup', {})
  expect(setup.status, setup.body).toBe(200)
  const secret = (setup.json as { data: { secret: string } }).data.secret
  const verified = await call(host, proof, sid, 'POST', '/api/two-factor/verify', {
    token: generateSync({ secret })
  })
  expect(verified.status, verified.body).toBe(200)
  return { sid, userId }
}

describe('partner onboarding: invite -> accept -> TOTP -> partner data', () => {
  it('an app_only workspace: the new member reads its shared record after TOTP enrolment', async () => {
    const { sid, userId } = await onboard(APP_HOST, APP_PROOF, CODE_APP)
    const member = await k('nivaro_partner_members').where({ user_id: userId }).first('status')
    expect(member?.status).toBe('active')
    const res = await call(APP_HOST, APP_PROOF, sid, 'GET', '/api/partner/records/quotes/1')
    expect(res.status, res.body).toBe(200)
    expect((res.json as { data: { title: string } }).data.title).toBe('App-only quote')
    // The setup-only session was upgraded to a full one.
    expect((sessions.get(sid) as Record<string, unknown>).partnerSetup).toBeUndefined()
  }, 60_000)

  it('an app_or_email workspace: the same with the authenticator app', async () => {
    const { sid } = await onboard(MIX_HOST, MIX_PROOF, CODE_MIX)
    const res = await call(MIX_HOST, MIX_PROOF, sid, 'GET', '/api/partner/records/quotes/2')
    expect(res.status, res.body).toBe(200)
    expect((res.json as { data: { title: string } }).data.title).toBe('Mixed quote')
  }, 60_000)

  it('the setup-session upgrade turns a still-pending member with a proven factor active', async () => {
    const { sid, userId } = await onboard(APP_HOST, APP_PROOF, CODE_UPGRADE)
    // As if the member write at enrolment never landed: pending again, setup session open.
    await k('nivaro_partner_members').where({ user_id: userId }).update({ status: 'pending' })
    const s = sessions.get(sid) as Record<string, unknown>
    s.partnerSetup = true
    s.partnerFactorProven = true
    forgetPartnerMembership(userId)
    forgetPartnerConfig()
    const res = await call(APP_HOST, APP_PROOF, sid, 'GET', '/api/partner/records/quotes/1')
    expect(res.status, res.body).toBe(200)
    const member = await k('nivaro_partner_members').where({ user_id: userId }).first('status')
    expect(member?.status).toBe('active')
  }, 60_000)
})

describe('partner sign-ins are written to partner activity (with the organisation)', () => {
  const signIns = async (userId?: string) =>
    (await k('nivaro_partner_activity')
      .where({ action: 'sign_in', ...(userId ? { user_id: userId } : {}) })
      .select('org_id', 'user_id')) as Array<{ org_id: string; user_id: string }>

  it('the setup session upgraded after enrolment is a sign-in of its organisation', async () => {
    // The app_only member from the first test was upgraded on its first partner request.
    const member = (await k('nivaro_partner_members')
      .join('nivaro_users', 'nivaro_users.id', 'nivaro_partner_members.user_id')
      .where('nivaro_users.email', 'pat@app.test')
      .first('nivaro_partner_members.user_id as id')) as { id: string }
    const rows = await signIns(member.id)
    expect(rows).toHaveLength(1)
    expect(String(rows[0].org_id).toLowerCase()).toBe(ORG_APP)
  })

  it('password + TOTP on the partner host writes one sign_in row; a setup-only session none', async () => {
    const pw = 'a long enough password 123'
    const member = (await k('nivaro_users')
      .where({ email: 'pat@app.test' })
      .first('id', 'totp_secret')) as {
      id: string
      totp_secret: string
    }
    const before = (await signIns(member.id)).length
    const sid = randomUUID()
    sessions.set(sid, {})
    const login = await call(APP_HOST, APP_PROOF, sid, 'POST', '/api/auth/login/password', {
      email: 'pat@app.test',
      password: pw
    })
    expect(login.status, login.body).toBe(200)
    expect((login.json as { totp_required?: boolean }).totp_required).toBe(true)
    // The password alone is no sign-in.
    expect((await signIns(member.id)).length).toBe(before)
    const totp = await call(APP_HOST, APP_PROOF, sid, 'POST', '/api/auth/totp', {
      token: generateSync({ secret: member.totp_secret })
    })
    expect(totp.status, totp.body).toBe(200)
    const rows = await signIns(member.id)
    expect(rows.length).toBe(before + 1)
    expect(String(rows[rows.length - 1].org_id).toLowerCase()).toBe(ORG_APP)
  }, 60_000)

  it('staff signing in on the internal host write no partner activity', async () => {
    const { hashPassword } = await import('../../../auth/password-hash.js')
    await k('nivaro_users')
      .where({ id: STAFF })
      .update({ password_hash: await hashPassword('staff password 1234') })
    const before = (await signIns()).length
    const sid = randomUUID()
    sessions.set(sid, {})
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login/password',
      headers: { host: 'intranet.test', cookie: `sid=${sid}` },
      payload: { email: 'sam@internal.test', password: 'staff password 1234' }
    })
    expect(res.statusCode, res.body).toBe(200)
    expect((await signIns()).length).toBe(before)
    expect(await signIns(STAFF)).toEqual([])
  }, 60_000)
})
