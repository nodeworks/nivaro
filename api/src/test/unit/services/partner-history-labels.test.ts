import Fastify from 'fastify'
import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner labels on staff history (the contract the staff UI codes against, comparing
// `origin === 'partner'`): a row is a partner's when its WRITER has a partner member row. Item
// writes store the request's own origin ('person', ...), never 'partner', so the label comes from
// membership (one batch read per page), the same rule GET /comments uses.
//  - record history (services/revisions.ts listRevisions): a partner member's row reads origin
//    'partner' with the writer's organisation (partner_org_id, partner_org_name); other rows keep
//    their stored origin and get no organisation fields;
//  - the record timeline (routes/timeline.ts): `action` + `origin` on activity rows, the same
//    rule on activity / revision / comment rows, comments in an organisation's thread name that
//    organisation, and a share / unshare row (partner_share / partner_unshare) carries
//    partner_org_name.

const holder = vi.hoisted(() => ({ db: null as unknown, queries: [] as string[] }))

vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!holder.db) throw new Error('no test database')
    return holder.db as Record<string | symbol, unknown> & ((...a: unknown[]) => unknown)
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => pick()(...args),
    get: (_t, prop) => {
      const d = pick()
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, dbRead: db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../middleware/authenticate.js', () => ({
  requireAuth: async (req: { user?: unknown; isAdmin?: boolean }) => {
    req.user = { id: '99999999-9999-4999-8999-999999999999', role: 'staff' }
    req.isAdmin = true
  }
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const fx = await import('./partner-member-fixtures.js')
const { listRevisions } = await import('../../../services/revisions.js')
const { timelineRoutes } = await import('../../../routes/timeline.js')

sqliteCompat()

let d: Knex
let orgA: string
let orgB: string
let partnerA: string
let partnerA2: string

async function tables(k: Knex): Promise<void> {
  await k.schema.createTable('nivaro_activity', (t) => {
    t.increments('id').primary()
    t.string('action', 64)
    t.uuid('user').nullable()
    t.string('collection', 64).nullable()
    t.string('item', 64).nullable()
    t.text('comment').nullable()
    t.string('origin', 16).nullable()
    t.dateTime('timestamp')
  })
  await k.schema.createTable('nivaro_revisions', (t) => {
    t.increments('id').primary()
    t.integer('activity').nullable()
    t.string('collection', 64)
    t.string('item', 64)
    t.text('data').nullable()
    t.text('delta').nullable()
    t.integer('parent').nullable()
  })
  await k.schema.createTable('nivaro_comments', (t) => {
    t.uuid('id').primary()
    t.string('collection', 64)
    t.string('item', 64)
    t.uuid('user').nullable()
    t.text('text')
    t.dateTime('created_at')
    t.dateTime('deleted_at').nullable()
    t.uuid('partner_org_id').nullable()
  })
  await k.schema.createTable('nivaro_workflow_instances', (t) => {
    t.uuid('id').primary()
    t.string('collection', 64)
    t.string('item', 64)
  })
  await k.schema.createTable('nivaro_tasks', (t) => {
    t.uuid('id').primary()
    t.string('collection', 64)
    t.string('item', 64)
    t.string('title', 200)
    t.string('status', 16)
    t.uuid('assignee').nullable()
    t.uuid('created_by').nullable()
    t.dateTime('created_at')
    t.dateTime('completed_at').nullable()
  })
}

let clock = Date.parse('2026-12-04T10:00:00Z')
async function act(
  action: string,
  user: string,
  o: { origin?: string | null; comment?: string; revision?: boolean } = {}
): Promise<number> {
  clock += 60_000
  const [row] = (await d('nivaro_activity')
    .insert({
      action,
      user,
      collection: 'suppliers',
      item: '1',
      comment: o.comment ?? null,
      origin: o.origin ?? null,
      timestamp: new Date(clock)
    })
    .returning('id')) as Array<{ id: number } | number>
  const id = typeof row === 'object' ? row.id : row
  if (o.revision)
    await d('nivaro_revisions').insert({
      activity: id,
      collection: 'suppliers',
      item: '1',
      data: JSON.stringify({ id: 1, name: 'Acme' }),
      delta: JSON.stringify({ name: 'Acme' })
    })
  return id
}

beforeEach(async () => {
  d = await fx.partnerDb(up, sqliteAfterCreate)
  await tables(d)
  holder.db = d
  orgA = await fx.seedOrg(d, { item: '1' })
  orgB = await fx.seedOrg(d, { item: '2' })
  partnerA = await fx.seedMember(d, orgA)
  partnerA2 = await fx.seedMember(d, orgA)
})
afterAll(async () => {
  await fx.closeFixtureDbs()
})

const nameOf = async (org: string) =>
  String((await d('nivaro_partner_orgs').where({ id: org }).first('name')).name)

describe('record history (listRevisions)', () => {
  it("a partner member's rows read origin 'partner' + the organisation (stored 'person'); staff rows keep theirs", async () => {
    // What items really stores for a partner's edit: the request origin 'person'.
    await act('update', partnerA, { origin: 'person', revision: true })
    await act('update', partnerA2, { origin: null, revision: true })
    await act('update', fx.STAFF_ID, { origin: 'person', revision: true })
    const revs = await listRevisions('suppliers', '1', { isAdmin: true })
    expect(revs).toHaveLength(3)
    const partnerRows = revs.filter((r) => r.user_id === partnerA || r.user_id === partnerA2)
    expect(partnerRows).toHaveLength(2)
    for (const r of partnerRows) {
      expect(r.origin).toBe('partner')
      expect(r.partner_org_id).toBe(orgA)
      expect(r.partner_org_name).toBe(await nameOf(orgA))
    }
    const staff = revs.find((r) => r.user_id === fx.STAFF_ID)!
    expect(staff.origin).toBe('person')
    expect(staff).not.toHaveProperty('partner_org_id')
    expect(staff).not.toHaveProperty('partner_org_name')
  })

  it('reads the organisations in one batch, not one per row', async () => {
    for (let i = 0; i < 4; i++) await act('update', partnerA, { origin: 'person', revision: true })
    await act('update', fx.STAFF_ID, { origin: 'person', revision: true })
    const sql: string[] = []
    const onQuery = (q: { sql: string }) => sql.push(q.sql)
    d.on('query', onQuery)
    await listRevisions('suppliers', '1', { isAdmin: true })
    d.removeListener('query', onQuery)
    expect(sql.filter((s) => /nivaro_partner_members/.test(s))).toHaveLength(1)
  })
})

async function timeline() {
  const app = Fastify({ logger: false })
  await app.register(timelineRoutes, { prefix: '/timeline' })
  const res = await app.inject({ method: 'GET', url: '/timeline/suppliers/1' })
  await app.close()
  expect(res.statusCode).toBe(200)
  return res.json().data as Array<Record<string, unknown>>
}

describe('record timeline', () => {
  it("a partner member's revision / activity rows read origin 'partner' + the organisation; staff rows do not", async () => {
    await act('update', partnerA, { origin: 'person', revision: true })
    await act('partner_read', partnerA, {
      origin: 'partner',
      comment: 'Partner viewed this record'
    })
    await act('note', partnerA, { origin: 'person', comment: 'checked the dates' })
    await act('update', fx.STAFF_ID, { origin: 'person', revision: true })
    const events = await timeline()
    const rev = events.find(
      (e) => e.type === 'revision' && (e.user as { id: string }).id === partnerA
    )!
    expect(rev).toMatchObject({
      origin: 'partner',
      partner_org_id: orgA,
      partner_org_name: await nameOf(orgA)
    })
    const read = events.find((e) => e.action === 'partner_read')!
    expect(read).toMatchObject({ type: 'activity', origin: 'partner', partner_org_id: orgA })
    const note = events.find((e) => e.action === 'note')!
    expect(note).toMatchObject({
      type: 'activity',
      origin: 'partner',
      partner_org_id: orgA,
      partner_org_name: await nameOf(orgA)
    })
    const staff = events.find(
      (e) => e.type === 'revision' && (e.user as { id: string }).id === fx.STAFF_ID
    )!
    expect(staff.origin).toBe('person')
    expect(staff.partner_org_id).toBeUndefined()
  })

  it('a share / unshare row carries its action and the organisation it names', async () => {
    const name = await nameOf(orgB)
    await act('partner_share', fx.STAFF_ID, { comment: `Shared with ${name}` })
    await act('partner_unshare', fx.STAFF_ID, { comment: `Unshared from ${name}` })
    const events = await timeline()
    const share = events.find((e) => e.action === 'partner_share')!
    const unshare = events.find((e) => e.action === 'partner_unshare')!
    expect(share).toMatchObject({ type: 'activity', partner_org_name: name })
    expect(unshare).toMatchObject({ type: 'activity', partner_org_name: name })
  })

  it("comments: the thread's organisation name; origin by membership ('partner' / 'person')", async () => {
    const at = (m: number) => new Date(Date.parse('2026-12-04T09:00:00Z') + m * 60_000)
    await d('nivaro_comments').insert([
      {
        id: fx.uid(),
        collection: 'suppliers',
        item: '1',
        user: partnerA,
        text: '<p>From the supplier</p>',
        created_at: at(1),
        partner_org_id: orgA
      },
      {
        id: fx.uid(),
        collection: 'suppliers',
        item: '1',
        user: fx.STAFF_ID,
        text: 'Staff reply in the thread',
        created_at: at(2),
        partner_org_id: orgA
      },
      {
        id: fx.uid(),
        collection: 'suppliers',
        item: '1',
        user: fx.STAFF_ID,
        text: 'Internal note',
        created_at: at(3),
        partner_org_id: null
      }
    ])
    const sql: string[] = []
    const onQuery = (q: { sql: string }) => sql.push(q.sql)
    d.on('query', onQuery)
    const events = await timeline()
    d.removeListener('query', onQuery)
    const comments = events.filter((e) => e.type === 'comment')
    const byText = (t: string) => comments.find((c) => String(c.detail).includes(t))!
    const name = await nameOf(orgA)
    expect(byText('From the supplier')).toMatchObject({
      origin: 'partner',
      partner_org_id: orgA,
      partner_org_name: name
    })
    const reply = byText('Staff reply')
    expect(reply).toMatchObject({ origin: 'person', partner_org_id: orgA, partner_org_name: name })
    const internal = byText('Internal note')
    expect(internal.origin).toBe('person')
    expect(internal.partner_org_id).toBeUndefined()
    expect(internal.partner_org_name).toBeUndefined()
    // batch reads: one members read, one organisations read
    expect(sql.filter((s) => /from [`"]?nivaro_partner_members/.test(s))).toHaveLength(1)
    expect(sql.filter((s) => /from [`"]?nivaro_partner_orgs[`"]? where/.test(s))).toHaveLength(1)
  })
})
