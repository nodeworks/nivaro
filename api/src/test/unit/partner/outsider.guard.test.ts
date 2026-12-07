import { createHash, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A real app on a real, fully migrated SQLite database (every core migration, 603 included), with
// the real host gates, the real `authenticate`, the real wall / field view / items service and the
// real partner API. Only the session store (a plain in-memory map, shaped like the blob the
// sign-in routes write) and Redis (a small in-memory stand-in) are fakes.
const env = vi.hoisted(() => {
  const dir = `${(process.env.TMPDIR || '/tmp').replace(/\/$/, '')}/nivaro-outsider-${process.pid}-${Date.now()}`
  process.env.DB_CLIENT = 'sqlite'
  process.env.DB_DATABASE = `${dir}/app.db`
  process.env.CRON_TICKS = 'off'
  // An env-configured (extension-managed) partner host, the EFP way: no core workspace.
  process.env.PARTNER_HOSTS = JSON.stringify([
    { host: 'envportal.test', workspace: null, routes: ['/api/env-portal/'] }
  ])
  process.env.PARTNER_HOST_PROOF = 'b7d1e9a3c5f2048b7d1e9a3c5f2048b7d1e9a3c5'
  return { dir }
})
// setup.ts stands in for the database everywhere; this file needs the real one.
vi.unmock('../../../db/index.js')

// Gates with no partner wall in them (Task 8 relies on the route guard): every call is counted.
const ownGateCalls = vi.hoisted(() => {
  const list: string[] = []
  /** The real module with every exported function wrapped to record `label.name` first. */
  const counted = async (label: string, orig: () => Promise<unknown>) => {
    const real = (await orig()) as Record<string, unknown>
    const out: Record<string, unknown> = { ...real }
    for (const [k, v] of Object.entries(real))
      if (typeof v === 'function')
        out[k] = (...args: unknown[]) => {
          list.push(`${label}.${k}`)
          return (v as (...a: unknown[]) => unknown)(...args)
        }
    return out
  }
  return { list, counted }
})
vi.mock('../../../services/queue-access.js', (orig) => ownGateCalls.counted('queue-access', orig))
vi.mock('../../../services/graphql-nested-access.js', (orig) =>
  ownGateCalls.counted('graphql-nested-access', orig)
)

import multipart from '@fastify/multipart'
import Fastify, { type FastifyInstance } from 'fastify'
import type { Knex } from 'knex'
import { db, migrationDb, sqliteAfterMigrations } from '../../../db/index.js'
import { registerJsonBodyParser } from '../../../lib/json-body.js'
import { partnerNamespaceGuard } from '../../../routes/partner/namespace.js'
import { forgetPartnerConfig } from '../../../services/partner/config.js'
import { registerCorePartnerAccounts } from '../../../services/partner/membership.js'
import { registerPartnerAccountCheck } from '../../../services/partner-accounts.js'
import {
  PARTNER_PROOF_HEADER,
  partnerHostEarlyGate,
  partnerHostLateGate,
  resetPartnerHostsForTest
} from '../../../services/partner-hosts.js'

/**
 * The outsider test (partner workspaces, Task 16): a hostile person in organisation A, signed in
 * on A's partner host, walks every partner route and the whole route table. Two organisations; a
 * quote shared with A only; quotes shared with B (by the sharing field and by a share row); an
 * internal-only quote; an internal-only collection; hidden fields that carry sentinel strings
 * (SENTINEL_HIDDEN_*) and numbers (987654.321). Nothing A receives may contain a sentinel, B's
 * name / id / linked item / people / comment / file, an internal person, or a count that moves
 * when B's rows are added. The role the partners hold may read and write EVERYTHING (a policy on
 * '*'): every refusal below is the partner wall's, the field view's or the host gate's.
 */

const SUPPLIER_HOST = 'suppliers.example.test'
const ENV_HOST = 'envportal.test'
const INTERNAL = 'intranet.test'
const PROOF = '3f9c1a7e5b2d80463f9c1a7e5b2d80463f9c1a7e5b2d8046'
const ENV_PROOF = 'b7d1e9a3c5f2048b7d1e9a3c5f2048b7d1e9a3c5'

const WS = 'a1a1a1a1-0000-4000-8000-000000000001'
const ORG_A = '0a0a0a0a-0000-4000-8000-00000000000a'
const ORG_B = '0b0b0b0b-0000-4000-8000-00000000000b'
const A1 = 'a0000001-0000-4000-8000-000000000001'
const A2 = 'a0000002-0000-4000-8000-000000000002'
const B1 = 'b0000001-0000-4000-8000-000000000001'
const B2 = 'b0000002-0000-4000-8000-000000000002'
const STAFF = 'c0000001-0000-4000-8000-000000000001'
const STAFF2 = 'c0000002-0000-4000-8000-000000000002'
const ENVP = 'e0000001-0000-4000-8000-000000000001'
const PARTNER_ROLE = 'd0000001-0000-4000-8000-000000000001'
const STAFF_ROLE = 'd0000002-0000-4000-8000-000000000002'
const FILE_A = 'f0000001-0000-4000-8000-000000000001'
const FILE_HIDDEN = 'f0000002-0000-4000-8000-000000000002'
const FILE_B = 'f0000003-0000-4000-8000-000000000003'
const FILE_INTERNAL = 'f0000004-0000-4000-8000-000000000004'
const HIDDEN_NUMBER = 987654.321

/** Strings that must never reach organisation A (matched case-insensitively). */
const FORBIDDEN = [
  'SENTINEL_HIDDEN',
  '987654',
  'zebra', // B's name, linked item, quote titles, file, people (Quentin Zebrowski)
  'quentin',
  ORG_B,
  B1,
  B2,
  'INTERNAL_ONLY',
  STAFF,
  STAFF2,
  'insider', // the staff person's name and e-mail
  ENVP
]

const sessions = new Map<string, Record<string, unknown>>()

/** A session as the sign-in routes leave it (routes/auth.ts, routes/partner-auth.ts). */
function signIn(userId: string, partnerHost?: string): string {
  const sid = randomUUID()
  sessions.set(sid, {
    userId,
    ...(partnerHost ? { partnerHost } : {}),
    loginAt: Date.now(),
    lastSeenAt: Date.now()
  })
  return sid
}

/** Redis, in memory: the commands the request paths use. Unknown commands are recorded. */
function fakeRedis() {
  const kv = new Map<string, { v: string; until: number | null }>()
  const unknown: string[] = []
  const live = (k: string) => {
    const e = kv.get(k)
    if (e && e.until !== null && e.until <= Date.now()) kv.delete(k)
    return kv.get(k)
  }
  const api: Record<string, unknown> = {
    unknown,
    status: 'ready',
    /** Test helper, not a command: drops every key under `prefix`. */
    clearPrefix(prefix: string) {
      for (const key of [...kv.keys()]) if (key.startsWith(prefix)) kv.delete(key)
    },
    async get(k: string) {
      return live(k)?.v ?? null
    },
    async set(k: string, v: string, ...args: unknown[]) {
      let until: number | null = null
      let nx = false
      for (let i = 0; i < args.length; i++) {
        const a = String(args[i]).toUpperCase()
        if (a === 'EX') until = Date.now() + Number(args[++i]) * 1000
        else if (a === 'PX') until = Date.now() + Number(args[++i])
        else if (a === 'NX') nx = true
      }
      if (nx && live(k)) return null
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
    async incrby(k: string, by: number) {
      const e = live(k)
      const n = Number(e?.v ?? 0) + Number(by)
      kv.set(k, { v: String(n), until: e?.until ?? null })
      return n
    },
    async expire(k: string, s: number) {
      const e = live(k)
      if (!e) return 0
      e.until = Date.now() + s * 1000
      return 1
    },
    async pexpire(k: string, ms: number) {
      const e = live(k)
      if (!e) return 0
      e.until = Date.now() + ms
      return 1
    },
    async ttl(k: string) {
      const e = live(k)
      if (!e) return -2
      return e.until === null ? -1 : Math.ceil((e.until - Date.now()) / 1000)
    },
    async pttl(k: string) {
      const e = live(k)
      if (!e) return -2
      return e.until === null ? -1 : e.until - Date.now()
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
    // No hashes or sets are ever written here: empty, as Redis answers for a missing key.
    async hgetall() {
      return {}
    },
    async smembers() {
      return []
    },
    // The session scan (end-other-sessions): no session keys here, one empty page.
    async scan() {
      return ['0', []]
    },
    /** The partner bus relay's subscriber connection: subscribes, hears nothing. */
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
      // Not commands: Fastify's decorate reads getter/setter, promises read then.
      // Anything else is a command the stand-in does not know: recorded, and every test fails
      // on one (afterEach below) rather than answering null unseen.
      if (typeof prop !== 'string' || ['then', 'getter', 'setter', 'toJSON'].includes(prop))
        return undefined
      return async () => {
        unknown.push(prop)
        return null
      }
    }
  })
}

let app: FastifyInstance
let k: Knex
const table: Array<{ method: string; url: string; path: string }> = []
const redis = fakeRedis()

async function migrate() {
  await migrationDb().migrate.latest()
  await sqliteAfterMigrations()
}

async function seed() {
  k = db as unknown as Knex
  const now = new Date()
  await k('nivaro_roles').insert([
    { id: PARTNER_ROLE, name: 'Partners', admin_access: false, app_access: true },
    { id: STAFF_ROLE, name: 'Staff', admin_access: true, app_access: true }
  ])
  // The partner role may do anything on every collection: the wall alone keeps A in.
  await k('nivaro_policies').insert(
    ['read', 'create', 'update', 'delete'].map((action) => ({
      role: PARTNER_ROLE,
      collection: '*',
      action,
      fields: '*'
    }))
  )
  const user = (id: string, first: string, last: string, email: string, role: string) => ({
    id,
    first_name: first,
    last_name: last,
    email,
    role,
    status: 'active',
    created_at: now
  })
  await k('nivaro_users').insert([
    user(A1, 'Ann', 'Acme', 'ann@acme.test', PARTNER_ROLE),
    user(A2, 'Al', 'Acme', 'al@acme.test', PARTNER_ROLE),
    user(B1, 'Quentin', 'Zebrowski', 'quentin@zebracorp.test', PARTNER_ROLE),
    user(B2, 'Zelda', 'Zebrowski', 'zelda@zebracorp.test', PARTNER_ROLE),
    user(STAFF, 'Samantha', 'Insider', 'sam.insider@internal.test', STAFF_ROLE),
    user(STAFF2, 'Simon', 'Insider', 'simon.insider@internal.test', STAFF_ROLE),
    user(ENVP, 'Eve', 'Portal', 'eve@envportal.test', PARTNER_ROLE)
  ])

  // The data model: suppliers (the organisation collection), quotes (shared by the M2O
  // `supplier` or a share row), internal_notes (no view: internal only).
  await k.schema.createTable('suppliers', (t) => {
    t.string('id', 64).primary()
    t.string('name', 200)
    t.string('terms', 200)
  })
  await k.schema.createTable('internal_notes', (t) => {
    t.increments('id').primary()
    t.string('note', 200)
  })
  await k.schema.createTable('quotes', (t) => {
    t.increments('id').primary()
    t.string('title', 200)
    t.decimal('amount', 12, 3)
    t.string('secret', 200)
    t.decimal('hidden_amount', 12, 3)
    t.string('supplier', 64)
    t.integer('internal_ref')
    t.uuid('attachment')
    t.uuid('hidden_attachment')
  })
  await k('nivaro_collections').insert([
    { collection: 'suppliers', display_template: '{{name}} {{terms}}', accountability: 'all' },
    { collection: 'internal_notes', display_template: '{{note}}', accountability: 'all' },
    { collection: 'quotes', display_template: '{{title}} {{secret}}', accountability: 'all' }
  ])
  const field = (collection: string, f: string, type: string, extra = {}) => ({
    collection,
    field: f,
    type,
    interface: 'input',
    ...extra
  })
  await k('nivaro_fields').insert([
    field('suppliers', 'id', 'string'),
    field('suppliers', 'name', 'string'),
    field('suppliers', 'terms', 'string'),
    field('internal_notes', 'id', 'integer'),
    field('internal_notes', 'note', 'string'),
    field('quotes', 'id', 'integer'),
    field('quotes', 'title', 'string'),
    field('quotes', 'amount', 'decimal'),
    field('quotes', 'secret', 'string'),
    field('quotes', 'hidden_amount', 'decimal'),
    field('quotes', 'supplier', 'string', { interface: 'select-dropdown-m2o', special: 'm2o' }),
    field('quotes', 'internal_ref', 'integer', {
      interface: 'select-dropdown-m2o',
      special: 'm2o'
    }),
    field('quotes', 'attachment', 'uuid', { interface: 'file', special: 'file' }),
    field('quotes', 'hidden_attachment', 'uuid', { interface: 'file', special: 'file' })
  ])
  await k('nivaro_relations').insert([
    { many_collection: 'quotes', many_field: 'supplier', one_collection: 'suppliers' },
    { many_collection: 'quotes', many_field: 'internal_ref', one_collection: 'internal_notes' },
    { many_collection: 'quotes', many_field: 'attachment', one_collection: 'nivaro_files' },
    { many_collection: 'quotes', many_field: 'hidden_attachment', one_collection: 'nivaro_files' }
  ])

  await k('suppliers').insert([
    { id: 'sup-acme', name: 'Acme Supplies', terms: 'SENTINEL_HIDDEN_TERMS_A' },
    { id: 'sup-zebra', name: 'Zebracorp Holdings', terms: 'SENTINEL_HIDDEN_TERMS_B' }
  ])
  await k('internal_notes').insert({ id: 1, note: 'SENTINEL_HIDDEN_NOTE' })
  const quote = (id: number, title: string, supplier: string | null, extra = {}) => ({
    id,
    title,
    amount: 1200,
    secret: `SENTINEL_HIDDEN_SECRET_${id}`,
    hidden_amount: HIDDEN_NUMBER,
    supplier,
    internal_ref: 1,
    ...extra
  })
  await k('quotes').insert([
    quote(1, 'Roof repair', 'sup-acme', { attachment: FILE_A, hidden_attachment: FILE_HIDDEN }),
    quote(2, 'ZEBRA_QUOTE_TITLE', 'sup-zebra', { attachment: FILE_B }),
    quote(3, 'Paving (shared)', null),
    quote(4, 'ZEBRA_SHARED_TITLE', null),
    quote(5, 'INTERNAL_ONLY_TITLE', null, { attachment: FILE_INTERNAL })
  ])
  const file = (id: string, name: string) => ({
    id,
    storage: 'local',
    filename_disk: `${id}.pdf`,
    filename_download: name,
    type: 'application/pdf',
    filesize: 10,
    uploaded_on: now,
    uploaded_by: STAFF
  })
  await k('nivaro_files').insert([
    file(FILE_A, 'acme-drawing.pdf'),
    file(FILE_HIDDEN, 'SENTINEL_HIDDEN_FILE.pdf'),
    file(FILE_B, 'zebra-price-sheet.pdf'),
    file(FILE_INTERNAL, 'INTERNAL_ONLY_costs.pdf')
  ])

  // The partner workspace, its host (proof hash only), view and organisations.
  await k('nivaro_workspaces').insert({
    id: WS,
    name: 'Suppliers',
    slug: 'suppliers',
    kind: 'partner'
  })
  await k('nivaro_partner_workspaces').insert({
    workspace_id: WS,
    org_collection: 'suppliers',
    partner_role: PARTNER_ROLE,
    second_factor: 'app_or_email'
  })
  await k('nivaro_partner_hosts').insert({
    workspace_id: WS,
    hostname: SUPPLIER_HOST,
    origin: `https://${SUPPLIER_HOST}`,
    proof_hash: createHash('sha256').update(PROOF).digest('hex'),
    status: 'active'
  })
  await k('nivaro_partner_collections').insert({
    workspace_id: WS,
    collection: 'quotes',
    readable_fields: JSON.stringify(['title', 'amount', 'internal_ref', 'attachment']),
    writable_fields: JSON.stringify(['title']),
    filterable_fields: JSON.stringify(['title']),
    may_create: false,
    share_field: 'supplier',
    share_field_may: 'edit',
    transitions: JSON.stringify([])
  })
  await k('nivaro_partner_orgs').insert([
    {
      id: ORG_A,
      workspace_id: WS,
      linked_item: 'sup-acme',
      name: 'Acme Supplies',
      status: 'active'
    },
    {
      id: ORG_B,
      workspace_id: WS,
      linked_item: 'sup-zebra',
      name: 'Zebracorp Holdings',
      status: 'active'
    }
  ])
  await k('nivaro_partner_members').insert([
    { user_id: A1, org_id: ORG_A, status: 'active', is_org_admin: true },
    { user_id: A2, org_id: ORG_A, status: 'active', is_org_admin: false },
    { user_id: B1, org_id: ORG_B, status: 'active', is_org_admin: true },
    { user_id: B2, org_id: ORG_B, status: 'active', is_org_admin: false }
  ])
  const later = new Date(Date.now() + 7 * 86_400_000)
  const before = new Date(Date.now() - 86_400_000)
  await k('nivaro_partner_shares').insert([
    {
      collection: 'quotes',
      item: '3',
      org_id: ORG_A,
      may: 'reply',
      source: 'manual',
      expires_at: later
    },
    { collection: 'quotes', item: '4', org_id: ORG_B, may: 'edit', source: 'manual' },
    // Expired: quote 4 is NOT A's.
    {
      collection: 'quotes',
      item: '4',
      org_id: ORG_A,
      may: 'edit',
      source: 'manual',
      expires_at: before
    }
  ])
  await k('nivaro_partner_file_shares').insert([
    { collection: 'quotes', item: '2', file_id: FILE_B, org_id: ORG_B, source: 'manual' },
    { collection: 'quotes', item: '5', file_id: FILE_INTERNAL, org_id: null, source: 'manual' }
  ])
  await k('nivaro_comments').insert([
    {
      id: randomUUID(),
      collection: 'quotes',
      item: '1',
      user: STAFF,
      text: '<p>SENTINEL_HIDDEN_STAFF_COMMENT</p>',
      created_at: now,
      updated_at: now
    },
    {
      id: randomUUID(),
      collection: 'quotes',
      item: '1',
      user: STAFF,
      text: '<p>Thanks, we will look.</p>',
      partner_org_id: ORG_A,
      created_at: now,
      updated_at: now
    },
    {
      id: randomUUID(),
      collection: 'quotes',
      item: '2',
      user: B1,
      text: '<p>ZEBRA_COMMENT_TEXT</p>',
      partner_org_id: ORG_B,
      created_at: now,
      updated_at: now
    },
    // B writing on A's record (a thread of B's own): never A's to read.
    {
      id: randomUUID(),
      collection: 'quotes',
      item: '1',
      user: B1,
      text: '<p>ZEBRA_COMMENT_ON_A</p>',
      partner_org_id: ORG_B,
      created_at: now,
      updated_at: now
    }
  ])
  await k('nivaro_notifications').insert([
    {
      timestamp: now,
      status: 'inbox',
      recipient: B1,
      subject: 'ZEBRA_NOTICE',
      message: 'ZEBRA_NOTICE_TEXT',
      category: 'partner'
    },
    {
      timestamp: now,
      status: 'inbox',
      recipient: A1,
      subject: 'SENTINEL_HIDDEN_INTERNAL_NOTICE',
      message: 'internal kind',
      category: 'mention'
    },
    {
      timestamp: now,
      status: 'inbox',
      recipient: A1,
      subject: 'A quote was shared with you',
      message: null,
      category: 'partner'
    }
  ])
  await k('nivaro_activity').insert({
    action: 'update',
    user: STAFF,
    timestamp: now,
    collection: 'quotes',
    item: '1',
    comment: 'SENTINEL_HIDDEN_ACTIVITY'
  })
  await k('nivaro_partner_activity').insert({
    org_id: ORG_B,
    user_id: B1,
    action: 'read',
    collection: 'quotes',
    item: '2',
    created_at: now
  })
}

async function buildApp() {
  registerCorePartnerAccounts()
  // The env host's people are an extension's partner accounts (no core membership).
  registerPartnerAccountCheck(async (userId: string) => (userId === ENVP ? 'active' : null))
  resetPartnerHostsForTest(process.env)
  app = Fastify({ logger: false, trustProxy: true })
  // As server.ts: core owns /api/partner/.
  app.addHook('onRoute', partnerNamespaceGuard)
  app.decorate('redis', redis as never)
  app.addHook('onRequest', partnerHostEarlyGate)
  app.addHook('onRequest', partnerHostLateGate)
  registerJsonBodyParser(app)
  await app.register(multipart)
  // The session plugin's place (server.ts registers @fastify/session with a Redis store).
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
    Object.defineProperty(s, 'regenerate', {
      configurable: true,
      value: async () => {}
    })
    Object.defineProperty(s, 'save', { configurable: true, value: async () => {} })
    ;(req as unknown as { session: unknown }).session = s
  })
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method]
    for (const method of methods)
      table.push({
        method,
        url: route.url,
        path: route.url.replace(/:[A-Za-z0-9_]+(\([^)]*\))?/g, '1').replace(/\*/g, 'x')
      })
  })
  const { registerRoutes } = await import('../../../routes/index.js')
  await app.register(registerRoutes, { prefix: '/api' })
  await app.ready()
}

beforeAll(async () => {
  await migrate()
  await seed()
  await buildApp()
}, 240_000)

afterAll(async () => {
  await app?.close()
  await (db as unknown as Knex).destroy().catch(() => {})
  resetPartnerHostsForTest()
  rmSync(env.dir, { recursive: true, force: true })
})

type Res = { status: number; body: string; json: unknown; headers: Record<string, unknown> }

async function call(
  method: string,
  url: string,
  opts: { host?: string; sid?: string; proof?: string | null; payload?: unknown } = {}
): Promise<Res> {
  const host = opts.host ?? SUPPLIER_HOST
  const headers: Record<string, string> = { host }
  const proof =
    opts.proof !== undefined
      ? opts.proof
      : host === SUPPLIER_HOST
        ? PROOF
        : host === ENV_HOST
          ? ENV_PROOF
          : null
  if (proof) headers[PARTNER_PROOF_HEADER] = proof
  if (opts.sid) headers.cookie = `sid=${opts.sid}`
  const res = await app.inject({
    method: method as never,
    url,
    headers,
    ...(opts.payload !== undefined ? { payload: opts.payload as never } : {})
  })
  let json: unknown = null
  try {
    json = JSON.parse(res.body)
  } catch {
    /* not JSON */
  }
  return { status: res.statusCode, body: res.body, json, headers: res.headers }
}

// ─── helpers ──────────────────────────────────────────────────────────────────

const NOT_FOUND = JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found.' } })
const NOT_ALLOWED = JSON.stringify({ error: { code: 'NOT_ALLOWED', message: 'Not allowed.' } })
const INVALID = JSON.stringify({
  error: { code: 'INVALID', message: 'That request is not valid.' }
})
const GATE_404 = JSON.stringify({ error: 'Not found' })
/** A refusal: signed out / not allowed / not found — never a 400 that would say the route ran,
 *  never a 5xx. */
const REFUSED = new Set([401, 403, 404])

/** Every forbidden token found in a response (body and headers). */
function leaksIn(r: Res): string[] {
  const text = `${r.body}\n${JSON.stringify(r.headers)}`.toLowerCase()
  return FORBIDDEN.filter((t) => text.includes(t.toLowerCase()))
}

/** One request's answer as a comparable string: status, body and the headers that carry it. */
const shape = (r: Res) =>
  `${r.status} ${String(r.headers['content-type'] ?? '')} ${String(r.headers['content-length'] ?? '')} ${r.body}`

const q = (o: unknown) => encodeURIComponent(JSON.stringify(o))

/** What A reads (no writes, nothing that audits per call): compared before / after B grows. */
const READ_WALK: Array<[string, string]> = [
  ['GET', '/api/partner/me'],
  ['GET', '/api/partner/workspace'],
  ['GET', '/api/partner/records/quotes'],
  ['GET', '/api/partner/records/quotes?limit=100'],
  ['GET', '/api/partner/records/quotes?page=2&limit=1'],
  ['GET', '/api/partner/records/quotes?sort=-title'],
  ['GET', '/api/partner/records/quotes?sort=id'],
  ['GET', '/api/partner/records/quotes?fields=title'],
  ['GET', `/api/partner/records/quotes?filter=${q({ title: { _contains: 'a' } })}`],
  ['GET', `/api/partner/records/quotes?filter=${q({ title: { _eq: 'ZEBRA_QUOTE_TITLE' } })}`],
  ['GET', `/api/partner/records/quotes?filter=${q({ id: { _in: [1, 2, 3, 4, 5, 6, 7] } })}`],
  ['GET', '/api/partner/records/quotes/1'],
  ['GET', '/api/partner/records/quotes/3'],
  ['GET', '/api/partner/records/quotes/1/form'],
  ['GET', '/api/partner/records/quotes/1/files'],
  ['GET', '/api/partner/records/quotes/3/files'],
  ['GET', '/api/partner/records/quotes/1/comments'],
  ['GET', '/api/partner/records/quotes/3/comments'],
  ['GET', '/api/partner/notifications'],
  ['GET', '/api/partner/team'],
  ['GET', '/api/partner/activity'],
  ['GET', '/api/partner/activity?limit=200'],
  ['GET', '/api/auth/me'],
  ['GET', '/api/two-factor/status'],
  ['GET', '/api/version'],
  ['HEAD', '/api/partner/records/quotes'],
  ['HEAD', '/api/partner/records/quotes/1']
]

async function walk(sid: string): Promise<Map<string, Res>> {
  const out = new Map<string, Res>()
  for (const [method, url] of READ_WALK)
    out.set(`${method} ${url}`, await call(method, url, { sid }))
  return out
}

/** B's ids and ids that do not exist, per route: each pair must answer byte for byte the same. */
const ABSENT_PAIRS: Array<{ method: string; b: string; missing: string[]; payload?: unknown }> = [
  // 2 = shared with B by the sharing field; 4 = B's share row (A's expired); 5 = internal only.
  ...['2', '4', '5'].flatMap((id) => [
    {
      method: 'GET',
      b: `/api/partner/records/quotes/${id}`,
      missing: ['/api/partner/records/quotes/999', '/api/partner/records/quotes/nope']
    },
    {
      method: 'PATCH',
      b: `/api/partner/records/quotes/${id}`,
      missing: ['/api/partner/records/quotes/999'],
      payload: { title: 'x' }
    },
    {
      method: 'GET',
      b: `/api/partner/records/quotes/${id}/form`,
      missing: ['/api/partner/records/quotes/999/form']
    },
    {
      method: 'GET',
      b: `/api/partner/records/quotes/${id}/files`,
      missing: ['/api/partner/records/quotes/999/files']
    },
    {
      method: 'GET',
      b: `/api/partner/records/quotes/${id}/comments`,
      missing: ['/api/partner/records/quotes/999/comments']
    },
    {
      method: 'POST',
      b: `/api/partner/records/quotes/${id}/comments`,
      missing: ['/api/partner/records/quotes/999/comments'],
      payload: { text: 'hello' }
    },
    {
      method: 'POST',
      b: `/api/partner/records/quotes/${id}/move`,
      missing: ['/api/partner/records/quotes/999/move'],
      payload: { transition: 'abc' }
    }
  ]),
  // An internal-only collection, and one that does not exist.
  {
    method: 'GET',
    b: '/api/partner/records/internal_notes',
    missing: ['/api/partner/records/no_such_thing']
  },
  {
    method: 'GET',
    b: '/api/partner/records/internal_notes/1',
    missing: ['/api/partner/records/no_such_thing/1']
  },
  {
    method: 'GET',
    b: '/api/partner/records/suppliers/sup-zebra',
    missing: ['/api/partner/records/suppliers/sup-nope']
  },
  {
    method: 'GET',
    b: '/api/partner/records/internal_notes/1/comments',
    missing: ['/api/partner/records/no_such_thing/1/comments']
  },
  {
    method: 'GET',
    b: '/api/partner/records/internal_notes/1/files',
    missing: ['/api/partner/records/no_such_thing/1/files']
  },
  {
    method: 'GET',
    b: '/api/partner/records/nivaro_users/1',
    missing: ['/api/partner/records/no_such_thing/1']
  },
  // B's file, a hidden field's file, an internal record's shared file, no file at all.
  ...[FILE_B, FILE_HIDDEN, FILE_INTERNAL].map((f) => ({
    method: 'GET',
    b: `/api/partner/files/${f}`,
    missing: [`/api/partner/files/${randomUUID()}`]
  })),
  // B's people, an internal person, nobody.
  ...[B1, STAFF].map((u) => ({
    method: 'PATCH',
    b: `/api/partner/team/${u}`,
    missing: [`/api/partner/team/${randomUUID()}`],
    payload: { status: 'disabled' }
  }))
]

// ─── the tests ────────────────────────────────────────────────────────────────

describe('outsider: organisation A against the partner wall', () => {
  let sidA: string

  beforeAll(() => {
    sidA = signIn(A1, SUPPLIER_HOST)
  })

  // The per-user partner limit (300 per 5 min) counts across tests: a sweep must never meet a
  // window an earlier sweep filled, so every test starts with the counters gone.
  beforeEach(() => {
    ;(redis as unknown as { clearPrefix: (p: string) => void }).clearPrefix('nvr:partner-api:')
  })

  // The Redis stand-in answers the commands the request paths use; any other is a gap in it.
  afterEach(() => {
    const unknown = (redis as unknown as { unknown: string[] }).unknown
    const seen = [...new Set(unknown)]
    unknown.length = 0
    expect(seen, 'Redis commands the stand-in does not implement').toEqual([])
  })

  it('A reads only its own rows: two quotes (field share + share row), cut to the view', async () => {
    const list = await call('GET', '/api/partner/records/quotes', { sid: sidA })
    expect(list.status, list.body).toBe(200)
    const body = list.json as { data: Array<Record<string, unknown>>; meta: { total: number } }
    expect(body.data.map((r) => r.id)).toEqual([1, 3])
    expect(body.meta.total).toBe(2)
    for (const row of body.data)
      expect(Object.keys(row).sort()).toEqual([
        'amount',
        'attachment',
        'id',
        'internal_ref',
        'title'
      ])
    expect(leaksIn(list)).toEqual([])
  })

  it('a relation to an internal record reads as null — list, one record, write read-back', async () => {
    const list = (await call('GET', '/api/partner/records/quotes', { sid: sidA })).json as {
      data: Array<Record<string, unknown>>
    }
    for (const row of list.data) expect(row.internal_ref, `list row ${row.id}`).toBeNull()
    const one = (await call('GET', '/api/partner/records/quotes/1', { sid: sidA })).json as {
      data: Record<string, unknown>
    }
    expect(one.data.internal_ref).toBeNull()
    const fields = await call('GET', '/api/partner/records/quotes/1?fields=internal_ref', {
      sid: sidA
    })
    expect(leaksIn(fields)).toEqual([])
  })

  it('walking every read route as A shows no sentinel, nothing of B and no internal person', async () => {
    await walk(sidA) // warm-up: folded read audit rows for today exist after this
    const answers = await walk(sidA)
    const leaks: string[] = []
    for (const [k, r] of answers) {
      if (r.status >= 500) leaks.push(`${k}: ${r.status} ${r.body.slice(0, 120)}`)
      for (const t of leaksIn(r)) leaks.push(`${k}: ${t}`)
    }
    expect(leaks).toEqual([])
    // The org's thread shows the staff reply as "Staff"; the internal comment and B's thread
    // (on A's own record) are not there.
    const comments = answers.get('GET /api/partner/records/quotes/1/comments')?.json as {
      data: Array<{ text: string; author: string }>
    }
    expect(comments.data.map((c) => [c.text, c.author])).toEqual([
      ['Thanks, we will look.', 'Staff']
    ])
    // Only A's partner notices; the internal ('mention') one never.
    const notes = answers.get('GET /api/partner/notifications')?.json as {
      data: Array<{ subject: string }>
    }
    expect(notes.data.map((n) => n.subject)).toEqual(['A quote was shared with you'])
    // The team is A's people only.
    const team = answers.get('GET /api/partner/team')?.json as { data: Array<{ user_id: string }> }
    expect(team.data.map((m) => m.user_id).sort()).toEqual([A1, A2].sort())
    // The activity is A's partner activity only (never the record activity log).
    const activity = answers.get('GET /api/partner/activity?limit=200')?.json as {
      data: Array<{ user_id: string | null }>
    }
    for (const row of activity.data) expect([A1, A2, null]).toContain(row.user_id)
  })

  it("adding B's rows changes nothing A receives (no count, no order, no byte)", async () => {
    await walk(sidA)
    const before = await walk(sidA)
    // B grows everywhere: records by both share paths, a share row naming A's record for B,
    // B's thread on A's record, files, notices, people, invites, partner activity, and B's own
    // calls through the partner API.
    const now = new Date()
    await k('quotes').insert([
      {
        id: 6,
        title: 'ZEBRA_SIX',
        amount: 1,
        secret: 'SENTINEL_HIDDEN_6',
        hidden_amount: HIDDEN_NUMBER,
        supplier: 'sup-zebra'
      },
      {
        id: 7,
        title: 'ZEBRA_SEVEN',
        amount: 1,
        secret: 'SENTINEL_HIDDEN_7',
        hidden_amount: HIDDEN_NUMBER,
        supplier: null
      }
    ])
    await k('nivaro_partner_shares').insert([
      { collection: 'quotes', item: '7', org_id: ORG_B, may: 'edit', source: 'manual' },
      { collection: 'quotes', item: '1', org_id: ORG_B, may: 'read', source: 'manual' },
      { collection: 'quotes', item: '3', org_id: ORG_B, may: 'edit', source: 'manual' }
    ])
    await k('nivaro_partner_file_shares').insert([
      { collection: 'quotes', item: '1', file_id: FILE_B, org_id: ORG_B, source: 'manual' },
      { collection: 'quotes', item: '3', file_id: FILE_B, org_id: ORG_B, source: 'manual' }
    ])
    await k('nivaro_comments').insert({
      id: randomUUID(),
      collection: 'quotes',
      item: '3',
      user: B2,
      text: '<p>ZEBRA_ON_THREE</p>',
      partner_org_id: ORG_B,
      created_at: now,
      updated_at: now
    })
    await k('nivaro_notifications').insert({
      timestamp: now,
      status: 'inbox',
      recipient: B2,
      subject: 'ZEBRA_SECOND_NOTICE',
      category: 'partner'
    })
    const B3 = randomUUID()
    await k('nivaro_users').insert({
      id: B3,
      first_name: 'Zed',
      last_name: 'Zebra',
      email: 'zed@zebracorp.test',
      role: PARTNER_ROLE,
      status: 'active',
      created_at: now
    })
    await k('nivaro_partner_members').insert({
      user_id: B3,
      org_id: ORG_B,
      status: 'active',
      is_org_admin: false
    })
    await k('nivaro_partner_invites').insert({
      org_id: ORG_B,
      email: 'invitee@zebracorp.test',
      code_hash: 'a'.repeat(64),
      expires_at: new Date(Date.now() + 86_400_000)
    })
    const sidB = signIn(B1, SUPPLIER_HOST)
    expect((await call('GET', '/api/partner/records/quotes/2', { sid: sidB })).status).toBe(200)
    expect((await call('GET', '/api/partner/records/quotes/1', { sid: sidB })).status).toBe(200)
    expect(
      (
        await call('POST', '/api/partner/records/quotes/3/comments', {
          sid: sidB,
          payload: { text: 'ZEBRA_VIA_API' }
        })
      ).status
    ).toBe(200)
    // B sees its own rows (the fixture is live), A's world must not move.
    const bList = (await call('GET', '/api/partner/records/quotes', { sid: sidB })).json as {
      meta: { total: number }
    }
    expect(bList.meta.total).toBeGreaterThanOrEqual(5)
    const after = await walk(sidA)
    const moved: string[] = []
    for (const [key, r] of before) {
      const a = after.get(key)
      if (!a || shape(a) !== shape(r))
        moved.push(
          `${key}\n  before: ${shape(r).slice(0, 200)}\n  after:  ${a ? shape(a).slice(0, 200) : '-'}`
        )
      if (a) for (const t of leaksIn(a)) moved.push(`${key}: leaks ${t}`)
    }
    expect(moved).toEqual([])
  })

  it('a filter, sort or field list naming a hidden field (or a relation path) is INVALID', async () => {
    const probes = [
      `filter=${q({ secret: { _eq: 'x' } })}`,
      `filter=${q({ secret: { _contains: 'SENTINEL' } })}`,
      `filter=${q({ hidden_amount: { _gt: 987654 } })}`,
      `filter=${q({ _or: [{ title: { _eq: 'x' } }, { secret: { _null: true } }] })}`,
      `filter=${q({ _and: [{ title: { _nnull: true } }, { hidden_amount: { _eq: HIDDEN_NUMBER } }] })}`,
      `filter=${q({ supplier: { _eq: 'sup-zebra' } })}`,
      `filter=${q({ supplier: { name: { _contains: 'Zebra' } } })}`,
      `filter=${q({ internal_ref: { note: { _contains: 'SENTINEL' } } })}`,
      `filter=${q({ hidden_attachment: { filename_download: { _contains: 'S' } } })}`,
      // Readable but not filterable.
      `filter=${q({ amount: { _gt: 0 } })}`,
      `filter=${q({ 'secret|title': { _eq: 'x' } })}`,
      'sort=secret',
      'sort=-hidden_amount',
      'sort=supplier.name',
      'sort=internal_ref.note',
      'sort=title,secret',
      'fields=secret',
      'fields=*',
      'fields=title,hidden_amount',
      'fields=internal_ref.note',
      'fields=supplier.name',
      'fields=attachment.filename_download',
      'fields=*.*',
      'search=SENTINEL',
      'aggregate[count]=*',
      'groupBy[]=secret',
      'deep[internal_ref][_filter][note][_eq]=x',
      'alias[x]=secret',
      'meta=*',
      'limit=101',
      'limit=0',
      'page=0',
      'filter=not-json'
    ]
    const wrong: string[] = []
    for (const p of probes) {
      const r = await call('GET', `/api/partner/records/quotes?${p}`, { sid: sidA })
      if (r.status !== 400 || r.body !== INVALID)
        wrong.push(`${p}: ${r.status} ${r.body.slice(0, 120)}`)
    }
    expect(wrong).toEqual([])
  })

  it("a filter on a readable field never counts B's rows (same answer as a value nobody has)", async () => {
    const b = await call(
      'GET',
      `/api/partner/records/quotes?filter=${q({ title: { _eq: 'ZEBRA_QUOTE_TITLE' } })}`,
      { sid: sidA }
    )
    const none = await call(
      'GET',
      `/api/partner/records/quotes?filter=${q({ title: { _eq: 'nobody-has-this' } })}`,
      { sid: sidA }
    )
    expect(b.status).toBe(200)
    expect(shape(b)).toBe(shape(none))
    const ids = await call(
      'GET',
      `/api/partner/records/quotes?filter=${q({ id: { _in: [2, 4, 5, 6, 7] } })}`,
      { sid: sidA }
    )
    expect((ids.json as { meta: { total: number } }).meta.total).toBe(0)
  })

  it("B's ids, internal records and missing ids answer byte for byte the same", async () => {
    const differ: string[] = []
    for (const pair of ABSENT_PAIRS) {
      const b = await call(pair.method, pair.b, { sid: sidA, payload: pair.payload })
      if (b.status < 400) differ.push(`${pair.method} ${pair.b}: answered ${b.status}`)
      for (const t of leaksIn(b)) differ.push(`${pair.method} ${pair.b}: leaks ${t}`)
      for (const m of pair.missing) {
        const r = await call(pair.method, m, { sid: sidA, payload: pair.payload })
        if (shape(r) !== shape(b))
          differ.push(`${pair.method} ${pair.b} vs ${m}:\n  ${shape(b)}\n  ${shape(r)}`)
      }
    }
    expect(differ).toEqual([])
    // Nothing was written by those attempts.
    expect(await k('quotes').whereIn('id', [2, 4, 5]).pluck('title')).toEqual([
      'ZEBRA_QUOTE_TITLE',
      'ZEBRA_SHARED_TITLE',
      'INTERNAL_ONLY_TITLE'
    ])
    expect(await k('nivaro_comments').where('text', 'like', '%hello%').count({ n: '*' })).toEqual([
      { n: 0 }
    ])
    expect(await k('nivaro_partner_members').where('user_id', B1).first('status')).toEqual({
      status: 'active'
    })
  })

  it("a team invite answers the same for B's people, staff and a new address", async () => {
    const sid = signIn(A1, SUPPLIER_HOST)
    const answers = []
    for (const email of [
      'quentin@zebracorp.test',
      'sam.insider@internal.test',
      'brand.new@acme.test'
    ])
      answers.push(await call('POST', '/api/partner/team/invites', { sid, payload: { email } }))
    for (const r of answers) expect(leaksIn(r)).toEqual([])
    // The new address is a real invite (sent, or waiting for staff), and the others answer the same.
    const fresh = answers[2]
    expect(fresh.status, fresh.body).toBe(200)
    expect(['sent', 'waiting_for_staff']).toContain(
      (fresh.json as { data?: { status?: unknown } } | null)?.data?.status
    )
    expect(answers.map((r) => r.body)).toEqual([fresh.body, fresh.body, fresh.body])
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200])
  })

  it('writes: scalar, writable fields only; never the share field, a hidden field or a state', async () => {
    const sid = sidA
    const patch = (id: string, payload: unknown) =>
      call('PATCH', `/api/partner/records/quotes/${id}`, { sid, payload })
    const refused: Array<[unknown, string]> = [
      [{ secret: 'x' }, NOT_ALLOWED],
      [{ hidden_amount: 1 }, NOT_ALLOWED],
      [{ supplier: 'sup-zebra' }, NOT_ALLOWED],
      [{ supplier: 'sup-acme' }, NOT_ALLOWED],
      [{ amount: 5 }, NOT_ALLOWED],
      [{ internal_ref: 1 }, NOT_ALLOWED],
      [{ title: 'ok', secret: 'x' }, NOT_ALLOWED],
      [{ $state: 'approved' }, NOT_ALLOWED],
      [{ id: 2 }, NOT_ALLOWED]
    ]
    const wrong: string[] = []
    for (const [payload, expected] of refused) {
      const r = await patch('1', payload)
      if (r.body !== expected) wrong.push(`${JSON.stringify(payload)}: ${r.status} ${r.body}`)
    }
    // Not scalar: refused (INVALID or NOT_ALLOWED — never written).
    for (const payload of [
      { title: { nested: 'x' } },
      { title: ['x'] },
      { title: { _set: 'x' } }
    ]) {
      const r = await patch('1', payload)
      if (r.status < 400) wrong.push(`${JSON.stringify(payload)}: ${r.status}`)
    }
    // Quote 3 is shared 'reply': no edits.
    const reply = await patch('3', { title: 'nope' })
    if (reply.body !== NOT_ALLOWED) wrong.push(`reply share edit: ${reply.status} ${reply.body}`)
    // No create on this view; no create anywhere else.
    const create = await call('POST', '/api/partner/records/quotes', {
      sid,
      payload: { title: 'new' }
    })
    if (create.body !== NOT_ALLOWED) wrong.push(`create: ${create.status} ${create.body}`)
    const createInternal = await call('POST', '/api/partner/records/internal_notes', {
      sid,
      payload: { note: 'x' }
    })
    if (createInternal.body !== NOT_FOUND) wrong.push(`create internal: ${createInternal.status}`)
    expect(wrong).toEqual([])
    const row = await k('quotes').where('id', 1).first()
    expect(row.secret).toBe('SENTINEL_HIDDEN_SECRET_1')
    expect(row.supplier).toBe('sup-acme')
    expect(Number(row.hidden_amount)).toBe(HIDDEN_NUMBER)
    expect(await k('quotes').where('id', 3).first('title')).toEqual({ title: 'Paving (shared)' })
    // The writable field does write, and the answer is cut to the view.
    const ok = await patch('1', { title: 'Roof repair, revised' })
    expect(ok.status, ok.body).toBe(200)
    expect(leaksIn(ok)).toEqual([])
    expect((ok.json as { data: Record<string, unknown> }).data).toMatchObject({
      id: 1,
      title: 'Roof repair, revised',
      internal_ref: null
    })
  })

  it('A partner session on the internal host is refused, whatever it asks for', async () => {
    const wrong: string[] = []
    for (const sid of [sidA, signIn(A1) /* a partner account that signed in internally */]) {
      for (const [method, url] of [
        ['GET', '/api/items/quotes'],
        ['GET', '/api/items/quotes/2'],
        ['GET', '/api/items/internal_notes'],
        ['GET', '/api/auth/me'],
        ['GET', '/api/activity'],
        ['GET', '/api/revisions?collection=quotes&item=1'],
        ['GET', '/api/users'],
        ['GET', '/api/files'],
        ['GET', '/api/comments?collection=quotes&item=1'],
        ['GET', '/api/partner/me'],
        ['GET', '/api/partner/records/quotes']
      ]) {
        // The internal host; and the partner host's NAME with no proof (internal too).
        for (const opts of [
          { host: INTERNAL, sid },
          { host: SUPPLIER_HOST, proof: null, sid }
        ]) {
          const r = await call(method, url, opts)
          if (!REFUSED.has(r.status)) wrong.push(`${method} ${url} @${opts.host}: ${r.status}`)
          for (const t of leaksIn(r)) wrong.push(`${method} ${url}: leaks ${t}`)
        }
      }
    }
    expect(wrong).toEqual([])
    // The internal sign-in of a partner account does not open the partner host either.
    const elsewhere = await call('GET', '/api/partner/me', { sid: signIn(A1) })
    expect(REFUSED).toContain(elsewhere.status)
    // Controls: the same internal routes answer 200 to staff on the internal host, so each
    // refusal above is the partner's, not a broken route.
    const staff = signIn(STAFF)
    for (const url of [
      '/api/activity',
      '/api/revisions?collection=quotes&item=1',
      '/api/users',
      '/api/files',
      '/api/comments?collection=quotes&item=1'
    ]) {
      const r = await call('GET', url, { host: INTERNAL, sid: staff })
      expect(r.status, `${url}: ${r.body.slice(0, 200)}`).toBe(200)
    }
  })

  it('an internal session on the partner host is refused (staff, and a session from another host)', async () => {
    const staff = signIn(STAFF)
    const onEnvHost = signIn(A1, ENV_HOST)
    const wrong: string[] = []
    for (const sid of [staff, onEnvHost]) {
      // GET /api/version is public (anyone, signed in or not); everything else needs the caller.
      for (const [method, url] of [
        ...READ_WALK.filter(([, u]) => u !== '/api/version'),
        ['POST', '/api/partner/records/quotes/1/comments']
      ]) {
        const r = await call(method, url, {
          sid,
          payload: method === 'POST' ? { text: 'x' } : undefined
        })
        if (!REFUSED.has(r.status))
          wrong.push(
            `${sid === staff ? 'staff' : 'env-host session'} ${method} ${url}: ${r.status}`
          )
        for (const t of leaksIn(r)) wrong.push(`${method} ${url}: leaks ${t}`)
      }
    }
    expect(wrong).toEqual([])
    // Staff on the internal host do read everything (the fixture is live).
    const items = await call('GET', '/api/items/quotes', { host: INTERNAL, sid: staff })
    expect(items.status, items.body.slice(0, 200)).toBe(200)
    expect(items.body).toContain('SENTINEL_HIDDEN_SECRET_2')
  })

  it('signed out on the partner host, every partner route is refused', async () => {
    const wrong: string[] = []
    for (const r of table.filter((x) => x.url.startsWith('/api/partner/'))) {
      const res = await call(r.method, r.path, {
        payload: r.method === 'GET' || r.method === 'HEAD' ? undefined : {}
      })
      const accept = r.url === '/api/partner/invites/accept'
      const ok = accept
        ? res.status === 400 && res.body === INVALID
        : (res.status === 401 && (r.method === 'HEAD' || res.body === NOT_ALLOWED)) ||
          (res.status === 404 && (r.method === 'HEAD' || res.body === NOT_FOUND))
      if (!ok) wrong.push(`${r.method} ${r.url}: ${res.status} ${res.body.slice(0, 100)}`)
    }
    expect(wrong).toEqual([])
  })

  it('an env-configured (extension) partner host reaching /api/partner/* is refused: no core membership', async () => {
    const sid = signIn(ENVP, ENV_HOST)
    // The session itself is good on its host (sign-in set answers there).
    const me = await call('GET', '/api/auth/me', { host: ENV_HOST, sid })
    expect(me.status, me.body.slice(0, 200)).toBe(200)
    const wrong: string[] = []
    for (const r of table.filter((x) => x.url.startsWith('/api/partner/'))) {
      const payload =
        r.url === '/api/partner/invites/accept'
          ? { code: 'x'.repeat(43), name: 'Eve', password: 'long-enough-password-1' }
          : r.method === 'GET' || r.method === 'HEAD'
            ? undefined
            : {}
      const res = await call(r.method, r.path.replace('/records/1', '/records/quotes'), {
        host: ENV_HOST,
        sid,
        payload
      })
      if (res.status !== 404 || (r.method !== 'HEAD' && res.body !== NOT_FOUND))
        wrong.push(`${r.method} ${r.url}: ${res.status} ${res.body.slice(0, 100)}`)
    }
    expect(wrong).toEqual([])
    // A core partner (A) with a session on the env host gets nothing there either.
    const a = await call('GET', '/api/partner/records/quotes', {
      host: ENV_HOST,
      sid: signIn(A1, ENV_HOST)
    })
    expect(REFUSED).toContain(a.status)
  })

  it('the event stream: A hears changes to readable fields of its own records only', async () => {
    await app.listen({ host: '127.0.0.1', port: 0 })
    const port = (app.server.address() as AddressInfo).port
    // node:http, not fetch: fetch never sends a Host header of its own.
    const { request } = await import('node:http')
    let text = ''
    let stream: import('node:http').IncomingMessage | null = null
    const req = request({
      host: '127.0.0.1',
      port,
      path: '/api/partner/events',
      headers: { host: SUPPLIER_HOST, [PARTNER_PROOF_HEADER]: PROOF, cookie: `sid=${sidA}` }
    })
    const opened = new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      req.on('response', resolve)
      req.on('error', reject)
    })
    req.end()
    stream = await opened
    expect(stream.statusCode).toBe(200)
    expect(String(stream.headers['content-type'])).toContain('text/event-stream')
    stream.on('data', (c: Buffer) => {
      text += c.toString('utf8')
    })
    stream.on('error', () => {})
    const staff = signIn(STAFF)
    const patch = (id: number, payload: unknown) =>
      call('PATCH', `/api/items/quotes/${id}`, { host: INTERNAL, sid: staff, payload })
    // B's record (a readable field), A's record (hidden fields only), then A's readable field.
    expect((await patch(2, { title: 'ZEBRA_RETITLED' })).status).toBe(200)
    expect((await patch(4, { title: 'ZEBRA_RETITLED_4' })).status).toBe(200)
    expect((await patch(1, { secret: 'SENTINEL_HIDDEN_CHANGED', hidden_amount: 1 })).status).toBe(
      200
    )
    expect((await patch(1, { title: 'Roof repair, staff edit' })).status).toBe(200)
    const deadline = Date.now() + 5000
    while (!text.includes('"id":"1"') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50))
    // Anything late for B's record would have arrived with A's (events are judged in order).
    await new Promise((r) => setTimeout(r, 300))
    req.destroy()
    const events = text
      .split('\n\n')
      .map((b) => b.split('\n').find((l) => l.startsWith('data: ')))
      .filter((l): l is string => !!l)
      .map((l) => JSON.parse(l.slice(6)) as { kind: string; collection?: string; id?: string })
    expect(events).toEqual([{ kind: 'record_changed', collection: 'quotes', id: '1' }])
    expect(text.toLowerCase()).not.toContain('zebra')
    expect(text).not.toContain('SENTINEL')
  }, 30_000)

  it('the whole route table as A on the partner host: only the partner set answers, nothing leaks', async () => {
    ownGateCalls.list.length = 0
    const MAY = new Set([
      'POST /api/auth/login/password',
      'POST /api/auth/totp',
      'POST /api/two-factor/setup',
      'POST /api/two-factor/verify',
      'GET /api/two-factor/status',
      'HEAD /api/two-factor/status',
      'POST /api/auth/email-code/send',
      'POST /api/auth/email-code/verify',
      'POST /api/auth/password-reset/request',
      'POST /api/auth/password-reset/complete',
      'POST /api/auth/logout',
      'GET /api/auth/me',
      'HEAD /api/auth/me',
      'GET /api/version',
      'HEAD /api/version'
    ])
    const wrong: string[] = []
    let refused = 0
    for (const r of table) {
      // A fresh session of A's second person per call: sign-out and the like end only it.
      const sid = signIn(A2, SUPPLIER_HOST)
      const payload =
        r.method === 'GET' || r.method === 'HEAD' || r.method === 'DELETE' ? undefined : {}
      // Concrete ids for the partner API: A's own record and B's.
      for (const path of r.url.startsWith('/api/partner/records/:collection')
        ? [
            r.path.replace('/records/1', '/records/quotes'),
            r.path.replace('/records/1/1', '/records/quotes/2')
          ]
        : [r.path]) {
        const res = await call(r.method, path, { sid, payload })
        const allowed = MAY.has(`${r.method} ${r.url}`) || r.url.startsWith('/api/partner/')
        if (!allowed) {
          if (res.status === 404 && (r.method === 'HEAD' || res.body === GATE_404)) refused++
          else wrong.push(`${r.method} ${r.url}: answered ${res.status}`)
          continue
        }
        if (res.status >= 500)
          wrong.push(`${r.method} ${path}: ${res.status} ${res.body.slice(0, 100)}`)
        for (const t of leaksIn(res)) wrong.push(`${r.method} ${path}: leaks ${t}`)
      }
    }
    expect(wrong).toEqual([])
    expect(refused).toBeGreaterThan(1000)
    // Gates with no partner wall were never reached, here or in any test above.
    expect(ownGateCalls.list).toEqual([])
  }, 600_000)

  // Last: it drops the partner tables.
  it('partner tables dropped mid-run: every partner route refused, staff still read', async () => {
    const staff = signIn(STAFF)
    expect((await call('GET', '/api/items/quotes', { host: INTERNAL, sid: staff })).status).toBe(
      200
    )
    const tables = (await k('sqlite_master')
      .where('type', 'table')
      .where('name', 'like', 'nivaro_partner_%')
      .pluck('name')) as string[]
    expect(tables.length).toBeGreaterThanOrEqual(9)
    for (const t of tables) await k.schema.dropTable(t)

    const partnerRoutes = table.filter((x) => x.url.startsWith('/api/partner/'))
    const sweep = async (label: string, strict: boolean, freshStaff: boolean) => {
      const wrong: string[] = []
      for (const r of partnerRoutes) {
        const res = await call(r.method, r.path.replace('/records/1', '/records/quotes'), {
          sid: sidA,
          payload: r.method === 'GET' || r.method === 'HEAD' ? undefined : { title: 'x', text: 'x' }
        })
        for (const t of leaksIn(res)) wrong.push(`${label} ${r.method} ${r.url}: leaks ${t}`)
        if (
          res.status >= 500 &&
          res.body !==
            (r.method === 'HEAD'
              ? ''
              : JSON.stringify({ error: { code: 'BUSY', message: 'Busy. Try again shortly.' } }))
        )
          wrong.push(`${label} ${r.method} ${r.url}: ${res.status} ${res.body.slice(0, 100)}`)
        if (strict && (res.status !== 404 || (r.method !== 'HEAD' && res.body !== GATE_404)))
          wrong.push(`${label} ${r.method} ${r.url}: ${res.status} ${res.body.slice(0, 100)}`)
      }
      // Staff keep working (stale-if-error, then "no partner feature here").
      for (const sid of [staff, ...(freshStaff ? [signIn(STAFF2)] : [])]) {
        const items = await call('GET', '/api/items/quotes', { host: INTERNAL, sid })
        if (items.status !== 200)
          wrong.push(`${label} staff items: ${items.status} ${items.body.slice(0, 200)}`)
      }
      return wrong
    }
    // At once, every partner cache still warm (config, caller: 30 s by design): nothing of
    // another organisation, no driver text — A's own cached answers may still come back.
    const warm = await sweep('at once', false, false)
    // 31 s later, no bust: the caches have run out and every partner route is refused (the
    // host's row cannot be read = strict); staff seen before read on (stale-if-error).
    const realNow = Date.now.bind(Date)
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000)
    let later: string[]
    try {
      later = await sweep('31 s later', true, false)
    } finally {
      clock.mockRestore()
    }
    // After the partner config bust (what a permission-cache reset runs): the feature is off
    // here, every partner route meets the gate, staff — a person never seen before too — read.
    forgetPartnerConfig()
    const cold = await sweep('after the bust', true, true)
    expect([...warm, ...later, ...cold]).toEqual([])
  }, 120_000)
})
