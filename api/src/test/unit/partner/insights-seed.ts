import knex, { type Knex } from 'knex'
import { up as up603 } from '../../../db/migrations/603_partner_workspaces.js'
import { up as up607 } from '../../../db/migrations/607_partner_telemetry.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

/**
 * A small partner world for the insights tests (admin insights, the Traffic Map lens): two
 * workspaces, three organisations, partner members, one staff user, request-log rows, activity,
 * partner activity and org-tagged telemetry (migration 607) on in-memory SQLite.
 */

export const WS = '11111111-1111-4111-8111-111111111111'
export const WS_OTHER = '22222222-2222-4222-8222-222222222222'
export const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
export const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
/** An organisation of the OTHER workspace. */
export const ORG_X = 'c0000000-0000-4000-8000-00000000000c'
export const ANN = 'aaaaaaaa-0000-4000-8000-000000000001' // org A, admin
export const BOB = 'aaaaaaaa-0000-4000-8000-000000000002' // org A
export const CAT = 'bbbbbbbb-0000-4000-8000-000000000003' // org B
export const XEN = 'cccccccc-0000-4000-8000-000000000004' // org X (other workspace)
export const STAFF = 'dddddddd-0000-4000-8000-000000000005' // internal person
/** Moved from org B to org A: rows tagged B stay with B. */
export const MOVER = 'eeeeeeee-0000-4000-8000-000000000006'

export async function insightsDb(): Promise<Knex> {
  sqliteCompat()
  const d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await d.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('first_name', 100)
    t.string('last_name', 100)
    t.string('email', 200)
    t.text('preferences')
  })
  await d.schema.createTable('user_presence', (t) => {
    t.increments('id')
    t.string('user_id', 36)
    t.boolean('is_online')
    t.boolean('is_idle')
    t.dateTime('last_seen')
    t.dateTime('last_active')
    t.dateTime('last_input')
    t.string('app', 40)
  })
  await d.schema.createTable('nivaro_partner_presence', (t) => {
    t.uuid('user_id').primary()
    t.uuid('org_id').nullable()
    t.boolean('is_online')
    t.boolean('is_idle')
    t.dateTime('last_seen')
    t.dateTime('last_active')
    t.dateTime('last_input')
    t.string('display_name', 255)
  })
  await d.schema.createTable('nivaro_api_logs', (t) => {
    t.increments('id')
    t.string('method', 10)
    t.string('path', 500)
    t.integer('status')
    t.integer('latency_ms')
    t.string('user', 100)
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_activity', (t) => {
    t.increments('id')
    t.string('action', 50)
    t.uuid('user')
    t.dateTime('timestamp')
    t.string('collection', 255)
    t.string('item', 255)
    t.text('comment')
  })
  await d.schema.createTable('nivaro_page_views', (t) => {
    t.increments('id')
    t.string('session_id', 64)
    t.string('user_id', 128)
    t.string('page_url', 2048)
    t.dateTime('viewed_at')
  })
  await d.schema.createTable('nivaro_session_recordings', (t) => {
    t.string('id', 36).primary()
    t.string('user', 36)
    t.string('app', 100)
    t.text('meta')
    t.dateTime('started_at')
    t.dateTime('ended_at')
    t.integer('event_count')
  })
  await d.schema.createTable('nivaro_issues', (t) => {
    t.increments('id')
    t.string('title', 500)
    t.string('raised_by', 36)
  })
  await d.schema.createTable('nivaro_issue_occurrences', (t) => {
    t.increments('id')
    t.integer('issue')
    t.dateTime('occurred_at')
    t.string('user_id', 36)
    t.string('route', 300)
    t.string('source', 10)
  })
  await d.schema.createTable('nivaro_rum_events', (t) => {
    t.increments('id')
    t.string('route', 300)
    t.string('kind', 20)
    t.integer('duration_ms')
    t.string('user', 36)
    t.dateTime('created_at')
  })
  await up603(d)
  await up607(d)

  await d('nivaro_workspaces').insert([
    { id: WS, name: 'Suppliers', kind: 'partner' },
    { id: WS_OTHER, name: 'Carriers', kind: 'partner' }
  ])
  await d('nivaro_partner_workspaces').insert([
    { workspace_id: WS, org_collection: 'suppliers' },
    { workspace_id: WS_OTHER, org_collection: 'carriers' }
  ])
  await d('nivaro_partner_orgs').insert([
    { id: ORG_A, workspace_id: WS, linked_item: '1', name: 'Acme', status: 'active' },
    { id: ORG_B, workspace_id: WS, linked_item: '2', name: 'Bolt', status: 'active' },
    { id: ORG_X, workspace_id: WS_OTHER, linked_item: '9', name: 'Xpress', status: 'active' }
  ])
  await d('nivaro_partner_members').insert([
    { user_id: ANN, org_id: ORG_A, is_org_admin: true, status: 'active' },
    { user_id: BOB, org_id: ORG_A, is_org_admin: false, status: 'active' },
    { user_id: CAT, org_id: ORG_B, is_org_admin: false, status: 'active' },
    { user_id: XEN, org_id: ORG_X, is_org_admin: false, status: 'active' },
    { user_id: MOVER, org_id: ORG_A, is_org_admin: false, status: 'active' }
  ])
  await d('nivaro_users').insert([
    { id: ANN, first_name: 'Ann', last_name: 'Acme', email: 'ann@acme.example' },
    { id: BOB, first_name: 'Bob', last_name: null, email: 'bob@acme.example' },
    { id: CAT, first_name: 'Cat', last_name: 'Bolt', email: 'cat@bolt.example' },
    { id: XEN, first_name: 'Xen', last_name: null, email: 'xen@x.example' },
    { id: STAFF, first_name: 'Staff', last_name: 'Person', email: 'staff@efp.example' },
    { id: MOVER, first_name: 'Mo', last_name: 'Ver', email: 'mo@acme.example' }
  ])
  const now = Date.now()
  const ago = (min: number) => new Date(now - min * 60_000)
  const log = (user: string, path: string, status: number, ms: number, min: number) => ({
    method: 'GET',
    path,
    status,
    latency_ms: ms,
    user,
    created_at: ago(min)
  })
  await d('nivaro_api_logs').insert([
    log(ANN, '/api/partner/records/quotes/11111111-1111-4111-8111-111111111abc', 200, 100, 5),
    log(ANN, '/api/partner/records/quotes/11111111-1111-4111-8111-111111111abd', 200, 300, 6),
    log(BOB, '/api/partner/me', 404, 20, 7),
    log(CAT, '/api/partner/me', 500, 900, 8),
    log(XEN, '/api/partner/me', 200, 10, 9),
    log(STAFF, '/api/items/quotes', 200, 50, 5),
    // Older than a 60-minute window, inside a day.
    log(ANN, '/api/partner/me', 200, 40, 300)
  ])
  await d('nivaro_activity').insert([
    {
      action: 'update',
      user: ANN,
      timestamp: ago(10),
      collection: 'quotes',
      item: '7',
      comment: 'staff-side row'
    },
    {
      action: 'partner_update',
      user: ANN,
      timestamp: ago(11),
      collection: 'quotes',
      item: '7',
      comment: 'dup'
    },
    { action: 'login', user: CAT, timestamp: ago(12), collection: null, item: null, comment: null },
    {
      action: 'update',
      user: STAFF,
      timestamp: ago(13),
      collection: 'quotes',
      item: '7',
      comment: 'staff'
    }
  ])
  await d('nivaro_partner_activity').insert([
    {
      org_id: ORG_A,
      user_id: BOB,
      action: 'read',
      collection: 'quotes',
      item: '7',
      created_at: ago(14)
    },
    {
      org_id: ORG_B,
      user_id: CAT,
      action: 'comment',
      collection: 'quotes',
      item: '8',
      created_at: ago(15)
    }
  ])
  await d('nivaro_page_views').insert([
    { session_id: 's1', user_id: ANN, page_url: '/a', viewed_at: ago(20), partner_org_id: ORG_A },
    { session_id: 's1', user_id: ANN, page_url: '/b', viewed_at: ago(19), partner_org_id: ORG_A },
    { session_id: 's2', user_id: BOB, page_url: '/a', viewed_at: ago(18), partner_org_id: ORG_A },
    { session_id: 's3', user_id: MOVER, page_url: '/a', viewed_at: ago(17), partner_org_id: ORG_B },
    { session_id: 's9', user_id: STAFF, page_url: '/x', viewed_at: ago(16), partner_org_id: null }
  ])
  await d('nivaro_session_recordings').insert([
    {
      id: 'f0000000-0000-4000-8000-000000000001',
      user: ANN,
      app: 'partner-portal',
      meta: null,
      started_at: ago(30),
      event_count: 5,
      partner_org_id: ORG_A
    },
    {
      id: 'f0000000-0000-4000-8000-000000000002',
      user: ANN,
      app: 'partner-portal',
      meta: JSON.stringify({ chain: 'f0000000-0000-4000-8000-000000000001', part: 2 }),
      started_at: ago(29),
      event_count: 5,
      partner_org_id: ORG_A
    },
    {
      id: 'f0000000-0000-4000-8000-000000000003',
      user: MOVER,
      app: 'error-clip',
      meta: null,
      started_at: ago(28),
      event_count: 2,
      partner_org_id: ORG_B
    }
  ])
  await d('nivaro_issues').insert([
    { id: 1, title: 'TypeError: x', raised_by: BOB },
    { id: 2, title: 'Bolt secret 42', raised_by: CAT }
  ])
  await d('nivaro_issue_occurrences').insert([
    {
      issue: 1,
      occurred_at: ago(25),
      user_id: BOB,
      route: '/bids/:id',
      source: 'client',
      partner_org_id: ORG_A
    },
    {
      issue: 1,
      occurred_at: ago(24),
      user_id: MOVER,
      route: '/bids',
      source: 'client',
      partner_org_id: ORG_B
    },
    {
      issue: 1,
      occurred_at: ago(23),
      user_id: STAFF,
      route: '/x',
      source: 'client',
      partner_org_id: null
    },
    // Bolt's crash group, hit once by Acme's Ann: Acme sees it without Bolt's message.
    {
      issue: 2,
      occurred_at: ago(22),
      user_id: ANN,
      route: '/bids/:id',
      source: 'client',
      partner_org_id: ORG_A
    }
  ])
  const rum = (user: string, org: string | null, route: string, kind: string, ms: number) => ({
    route,
    kind,
    duration_ms: ms,
    user,
    created_at: ago(30),
    partner_org_id: org
  })
  await d('nivaro_rum_events').insert([
    rum(ANN, ORG_A, '/bids', 'load', 1000),
    rum(ANN, ORG_A, '/bids', 'route', 300),
    rum(BOB, ORG_A, '/bids', 'route', 500),
    rum(BOB, ORG_A, '/team', 'route', 100),
    rum(MOVER, ORG_B, '/bids', 'load', 9000),
    rum(STAFF, null, '/bids', 'load', 7000)
  ])
  // A partner person's heartbeat lives in nivaro_partner_presence (migration 606).
  await d('nivaro_partner_presence').insert({
    user_id: ANN,
    org_id: ORG_A,
    is_online: true,
    is_idle: false,
    last_seen: new Date(),
    last_active: ago(1),
    display_name: 'Ann Acme'
  })
  // A staff action on Acme's records is logged per organisation but is never team activity.
  await d('nivaro_partner_activity').insert({
    org_id: ORG_A,
    user_id: STAFF,
    action: 'share',
    collection: 'quotes',
    item: '7',
    created_at: ago(9)
  })
  return d
}
