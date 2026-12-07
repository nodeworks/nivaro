import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './chat-outside-fixture.js'

// Partner chat Task 8: partner people in the staff Online list (/presence/online) and /people.
// A vendor row reaches admins and staff its organisation may reach only, marked with its
// organisation, and never carries a page, a role, scopes or a recording.

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => (holder.db as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = holder.db as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../plugins/socketio.js', () => ({
  isUserConnected: () => null,
  notePresenceChanged: () => {}
}))

const presence = await import('../../../routes/presence.js')
const reach = await import('../../../services/partner/reach.js')
const cfg = await import('../../../services/partner/config.js')

let d: Knex
const opened: Knex[] = []
const app = { log: { warn: () => {} } } as never
const U = (v: string) => v.toUpperCase()

beforeEach(async () => {
  d = await fx.chatFixtureDb()
  opened.push(d)
  holder.db = d
  cfg.forgetPartnerConfig()
  presence.resetPresenceOnlineCache()
  reach._resetPartnerReach()
  reach._setPartnerReachEnabledCheck(async () => true)
  reach.registerPartnerReach('ext', async (orgItem) => (orgItem === 's1' ? [fx.STAFF] : []))
  await d.schema.createTable('nivaro_user_scopes', (t) => {
    t.increments('id')
    t.uuid('user')
    t.string('dimension')
    t.string('mode')
    t.text('values')
  })
  await d('nivaro_partner_workspaces')
    .where({ workspace_id: fx.WS })
    .update({ branding: JSON.stringify({ member_noun: 'Vendor' }) })
  const now = new Date()
  // Vendor heartbeats live in their own table; staff in user_presence.
  await d('nivaro_partner_presence').insert([
    {
      user_id: U(fx.USER_A),
      org_id: U(fx.ORG_A),
      display_name: 'Ann Acme',
      is_online: true,
      last_seen: now,
      last_active: now
    },
    {
      user_id: U(fx.USER_B),
      org_id: U(fx.ORG_B),
      display_name: 'Bob Bolt',
      is_online: true,
      last_seen: now,
      last_active: now
    }
  ])
  await d('user_presence').insert([
    {
      user_id: U(fx.STAFF2),
      display_name: 'Tia',
      current_path: '/collections/quotes',
      is_online: true,
      last_seen: now,
      last_active: now
    }
  ])
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

const viewer = (id: string, role: string) =>
  ({ id, role, first_name: 'V', last_name: 'W' }) as never
async function online(id: string, admin: boolean) {
  presence.resetPresenceOnlineCache()
  const r = await presence.presenceOnlineFor(
    app,
    viewer(id, admin ? fx.ADMIN_ROLE : fx.STAFF_ROLE),
    admin
  )
  return r.data as Array<Record<string, unknown>>
}

describe('vendor rows in the staff Online list', () => {
  it('an admin sees vendor rows with partner.org_name', async () => {
    const rows = await online(fx.ADMIN, true)
    const ann = rows.find((r) => U(String(r.user_id)) === U(fx.USER_A))
    expect(ann?.partner).toEqual({
      org_id: U(fx.ORG_A),
      org_name: 'Acme',
      noun: 'Vendor',
      noun_plural: 'partners'
    })
    expect(rows.find((r) => U(String(r.user_id)) === U(fx.USER_B))?.partner).toMatchObject({
      org_name: 'Bolt'
    })
    expect(rows.find((r) => U(String(r.user_id)) === U(fx.STAFF2))?.partner).toBeNull()
  })

  it('a staff member allowed for org A sees A vendor rows only', async () => {
    const ids = (await online(fx.STAFF, false)).map((r) => U(String(r.user_id)))
    expect(ids).toContain(U(fx.USER_A))
    expect(ids).not.toContain(U(fx.USER_B))
    expect(ids).toContain(U(fx.STAFF2))
  })

  it('an unrelated staff member sees no vendor row', async () => {
    const ids = (await online(fx.STAFF2, false)).map((r) => U(String(r.user_id)))
    expect(ids).not.toContain(U(fx.USER_A))
    expect(ids).not.toContain(U(fx.USER_B))
    expect([
      ...(await presence.visibleToViewer({ id: fx.STAFF2 }, false, [
        fx.USER_A,
        fx.USER_B,
        fx.STAFF
      ]))
    ]).toEqual([U(fx.STAFF)])
    expect([
      ...(await presence.visibleToViewer({ id: fx.STAFF }, false, [fx.USER_A, fx.USER_B]))
    ]).toEqual([U(fx.USER_A)])
  })

  it('a vendor row carries no page, role or scopes', async () => {
    const ann = (await online(fx.ADMIN, true)).find((r) => U(String(r.user_id)) === U(fx.USER_A))
    expect(ann).toMatchObject({
      role_name: null,
      page: null,
      scopes: [],
      scopes_by_dimension: {},
      recording_id: null
    })
    expect(ann?.current_path).toBeUndefined()
  })
})
