import knex, { type Knex } from 'knex'

/**
 * Shared fixtures for the partner membership and invite tests: an in-memory sqlite app database
 * migrated with 603, two partner workspaces (WS: app_or_email, WS_APP_ONLY: app_only), an org
 * collection `suppliers`, a partner role and an active partner host per workspace, and a small
 * Redis stand-in (incr / expire / ttl / get / del) that can be switched off.
 */

export const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
export const WS_APP_ONLY = 'bbbbbbbb-2222-4222-8222-222222222222'
export const PARTNER_ROLE = 'dddddddd-4444-4444-8444-444444444444'
export const STAFF_ROLE = 'eeeeeeee-5555-4555-8555-555555555555'
export const STAFF_ID = '99999999-9999-4999-8999-999999999999'
export const HOST = 'partners.example.com'
export const HOST_ORIGIN = 'https://partners.example.com'
export const HOST_APP_ONLY = 'quotes.example.com'

const opened: Knex[] = []

export async function closeFixtureDbs(): Promise<void> {
  for (const d of opened.splice(0)) await d.destroy()
}

export function memoryDb(afterCreate: unknown): Knex {
  const d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: afterCreate as never }
  })
  opened.push(d)
  return d
}

/** nivaro_users + nivaro_roles + nivaro_workspaces + a staff person: an app before 603. */
export async function baseTables(d: Knex): Promise<void> {
  await d.schema.createTable('nivaro_roles', (t) => {
    t.uuid('id').primary()
    t.string('name', 100)
    t.boolean('admin_access').defaultTo(false)
    t.boolean('app_access').defaultTo(false)
  })
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('email', 320)
    t.string('first_name', 100).nullable()
    t.string('last_name', 100).nullable()
    t.uuid('role').nullable()
    t.string('status', 16).defaultTo('active')
    t.string('password_hash', 300).nullable()
    t.string('totp_secret', 200).nullable()
    t.boolean('totp_enabled').defaultTo(false)
    t.string('account_kind', 16).nullable()
    t.dateTime('created_at').nullable()
    t.dateTime('updated_at').nullable()
  })
  await d.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await d('nivaro_roles').insert([
    { id: PARTNER_ROLE, name: 'Partners', admin_access: false, app_access: false },
    { id: STAFF_ROLE, name: 'Staff', admin_access: false, app_access: true }
  ])
  await d('nivaro_users').insert({
    id: STAFF_ID,
    email: 'staff@internal.example',
    first_name: 'Sam',
    role: STAFF_ROLE,
    status: 'active',
    created_at: new Date()
  })
}

/** A migrated app database with the two partner workspaces and their hosts. */
export async function partnerDb(
  up: (k: Knex) => Promise<void>,
  afterCreate: unknown
): Promise<Knex> {
  const d = memoryDb(afterCreate)
  await baseTables(d)
  await up(d)
  await d.schema.createTable('suppliers', (t) => {
    t.increments('id').primary()
    t.string('name', 200)
  })
  await d('suppliers').insert([{ name: 'Acme' }, { name: 'Globex' }, { name: 'Initech' }])
  await d('nivaro_workspaces').insert([
    { id: WS, name: 'Suppliers', kind: 'partner' },
    { id: WS_APP_ONLY, name: 'Quote desk', kind: 'partner' }
  ])
  await d('nivaro_partner_workspaces').insert([
    {
      workspace_id: WS,
      org_collection: 'suppliers',
      second_factor: 'app_or_email',
      partner_role: PARTNER_ROLE
    },
    {
      workspace_id: WS_APP_ONLY,
      org_collection: 'suppliers',
      second_factor: 'app_only',
      partner_role: PARTNER_ROLE
    }
  ])
  await d('nivaro_partner_hosts').insert([
    { workspace_id: WS, hostname: 'old.example.com', origin: null, status: 'disabled' },
    { workspace_id: WS, hostname: HOST, origin: HOST_ORIGIN, status: 'active' },
    { workspace_id: WS_APP_ONLY, hostname: HOST_APP_ONLY, origin: null, status: 'active' }
  ])
  return d
}

let n = 0
/** A fresh uuid-shaped id. */
export function uid(): string {
  n++
  return `10000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

/** An organisation row (straight into the table). */
export async function seedOrg(
  d: Knex,
  o: { workspace?: string; item?: string; status?: string; domains?: string[] } = {}
): Promise<string> {
  const id = uid()
  await d('nivaro_partner_orgs').insert({
    id,
    workspace_id: o.workspace ?? WS,
    linked_item: o.item ?? String(n),
    name: `Org ${id.slice(-4)}`,
    email_domains: JSON.stringify(o.domains ?? ['acme.example']),
    status: o.status ?? 'active'
  })
  return id
}

/** A partner person: nivaro_users row + member row. */
export async function seedMember(
  d: Knex,
  orgId: string,
  o: {
    status?: string
    admin?: boolean
    setupUntil?: Date | null
    email?: string
    /** Core TOTP on; default: on unless the member is still pending. */
    totp?: boolean
    emailFactor?: boolean
  } = {}
): Promise<string> {
  const totp = o.totp ?? o.status !== 'pending'
  const id = uid()
  await d('nivaro_users').insert({
    id,
    email: o.email ?? `p${n}@acme.example`,
    first_name: 'Pat',
    role: PARTNER_ROLE,
    status: 'active',
    totp_enabled: totp,
    totp_secret: totp ? 'SECRET' : null,
    created_at: new Date()
  })
  await d('nivaro_partner_members').insert({
    user_id: id,
    org_id: orgId,
    is_org_admin: o.admin ?? false,
    status: o.status ?? 'active',
    setup_until: o.setupUntil ?? null,
    email_factor: o.emailFactor ?? false
  })
  return id
}

export type FakeRedis = ReturnType<typeof fakeRedis>

/** A Redis stand-in with the calls the partner code uses; `down = true` makes every call throw. */
export function fakeRedis() {
  const store = new Map<string, { v: string; exp: number | null }>()
  const r = {
    down: false,
    store,
    check() {
      if (r.down) throw new Error('redis down')
    },
    async incr(k: string) {
      r.check()
      const cur = store.get(k)
      const v = Number(cur?.v ?? 0) + 1
      store.set(k, { v: String(v), exp: cur?.exp ?? null })
      return v
    },
    async expire(k: string, s: number) {
      r.check()
      const cur = store.get(k)
      if (cur) cur.exp = Date.now() + s * 1000
      return cur ? 1 : 0
    },
    async ttl(k: string) {
      r.check()
      const cur = store.get(k)
      if (!cur) return -2
      if (cur.exp == null) return -1
      return Math.ceil((cur.exp - Date.now()) / 1000)
    },
    async get(k: string) {
      r.check()
      return store.get(k)?.v ?? null
    },
    async del(...ks: string[]) {
      r.check()
      let c = 0
      for (const k of ks) if (store.delete(k)) c++
      return c
    }
  }
  return r
}
