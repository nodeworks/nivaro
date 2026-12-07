import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

// ctx.partners notify / comments / comment / editComment / shareFile / unshareFile / fileShares
// (services/partner/extension-api.ts over services/partner/thread.ts and file-shares.ts), against
// the real wall, shares and tables on an in-memory sqlite app database.

const holder = vi.hoisted(() => ({ db: null as unknown }))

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
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/mail.js', () => ({ sendMail: vi.fn(async () => ({ status: 'sent' })) }))
vi.mock('../../../routes/partner-auth.js', () => ({
  startPartnerSetupSession: vi.fn(async () => undefined)
}))
vi.mock('../../../services/record-events.js', () => ({ announceRecordAspect: vi.fn() }))
vi.mock('../../../services/collections.js', () => ({
  getCollection: vi.fn(async () => ({ display_template: null })),
  getFields: vi.fn(async () => [])
}))
const notifyUser = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ id: 1 })))
vi.mock('../../../services/notification-channels.js', () => ({
  notifyUser,
  detailColumn: (d: unknown) => JSON.stringify(d)
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const { up: upReplyTo } = await import('../../../db/migrations/605_partner_comment_reply_to.js')
const accounts = await import('../../../services/partner-accounts.js')
const { forgetPartnerConfig } = await import('../../../services/partner/config.js')
const m = await import('../../../services/partner/membership.js')
const x = await import('../../../services/partner/extension-api.js')
const thread = await import('../../../services/partner/thread.js')
const { announceRecordAspect } = await import('../../../services/record-events.js')
const { onPartnerEvent } = await import('../../../services/partner/bus.js')
const fx = await import('./partner-member-fixtures.js')

sqliteCompat()

let d: Knex
const app = () => ({ redis: fx.fakeRedis() }) as never
const FILE_1 = 'f1000000-0000-4000-8000-000000000001'
const FILE_2 = 'f2000000-0000-4000-8000-000000000002'

let o1: string // organisation linked to 'v1'
let o2: string // organisation linked to 'v2'
let m1: string // member of o1
let m1b: string // second member of o1
let m2: string // member of o2

beforeEach(async () => {
  notifyUser.mockClear()
  vi.mocked(announceRecordAspect).mockClear()
  d = await fx.partnerDb(up, sqliteAfterCreate)
  holder.db = d
  await d.schema.createTable('nivaro_comments', (t) => {
    t.uuid('id').primary()
    t.string('collection')
    t.string('item')
    t.uuid('user').nullable()
    t.text('text')
    t.uuid('partner_org_id').nullable()
    t.dateTime('created_at')
    t.dateTime('updated_at')
    t.dateTime('deleted_at').nullable()
  })
  await upReplyTo(d)
  await d.schema.createTable('nivaro_comment_versions', (t) => {
    t.increments('id')
    t.uuid('comment')
    t.integer('version')
    t.text('text')
    t.uuid('user').nullable()
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_files', (t) => {
    t.uuid('id').primary()
    t.string('filename_download')
    t.string('type')
    t.integer('filesize')
    t.dateTime('uploaded_on')
  })
  await d('nivaro_files').insert([
    { id: FILE_1, filename_download: 'a.pdf' },
    { id: FILE_2, filename_download: 'b.pdf' }
  ])
  await d.schema.createTable('bids', (t) => {
    t.increments('id').primary()
    t.string('name', 100)
  })
  await d('bids').insert([{ name: 'b1' }, { name: 'b2' }, { name: 'b3' }])
  await d('nivaro_partner_collections').insert({
    workspace_id: fx.WS,
    collection: 'bids',
    readable_fields: JSON.stringify(['name']),
    writable_fields: JSON.stringify([]),
    filterable_fields: JSON.stringify([])
  })
  o1 = await fx.seedOrg(d, { item: 'v1' })
  o2 = await fx.seedOrg(d, { item: 'v2' })
  m1 = await fx.seedMember(d, o1)
  m1b = await fx.seedMember(d, o1)
  m2 = await fx.seedMember(d, o2)
  // Bid 1 is with v1 (may reply), bid 2 with v2, bid 3 with nobody.
  await d('nivaro_partner_shares').insert([
    { collection: 'bids', item: '1', org_id: o1, may: 'reply', source: 'code' },
    { collection: 'bids', item: '2', org_id: o2, may: 'reply', source: 'code' }
  ])
  forgetPartnerConfig()
  thread.forgetCommentReplyToProbe()
  m.forgetPartnerMembership()
  accounts.resetPartnerAccountsForTest()
  m.registerCorePartnerAccounts()
})
afterAll(async () => {
  await fx.closeFixtureDbs()
})

const STAFF = () => fx.STAFF_ID
const post = (over: Record<string, unknown> = {}) =>
  x.partnerExtensionComment(app(), {
    collection: 'bids',
    item: '1',
    orgItem: 'v1',
    text: 'An answer',
    by: STAFF(),
    ...over
  } as never)
/** A partner's question straight into the table (the partner route's own insert shape). */
async function question(id: string, userId = m1, org = o1, item = '1', at = new Date()) {
  await d('nivaro_comments').insert({
    id,
    collection: 'bids',
    item,
    user: userId,
    text: '<p>Is the site <b>open</b>?</p>',
    partner_org_id: org,
    created_at: at,
    updated_at: at
  })
}
const Q1 = '11111111-0000-4000-8000-000000000001'
const Q2 = '11111111-0000-4000-8000-000000000002'

describe('notify', () => {
  const input = (over: Record<string, unknown> = {}) =>
    ({
      orgItem: 'v1',
      kind: 'round_sent',
      subject: 'Round 2 sent',
      message: 'Reply by 12/20.',
      ...over
    }) as never

  it('tells the active members and answers how many; kind rides the source', async () => {
    expect(await x.partnerExtensionNotify(app(), input())).toBe(2)
    const users = notifyUser.mock.calls.map((c) => c[1] as unknown as string).sort()
    expect(users).toEqual([m1, m1b].sort())
    const opts = notifyUser.mock.calls[0][2] as unknown as Record<string, unknown>
    expect(opts).toMatchObject({
      subject: 'Round 2 sent',
      message: 'Reply by 12/20.',
      category: 'partner',
      source: { kind: 'partner:round_sent' }
    })
    // Another organisation's people hear nothing.
    expect(users).not.toContain(m2)
  })

  it('only one named member, only about records the organisation sees at minMay', async () => {
    expect(await x.partnerExtensionNotify(app(), input({ userId: m1b }))).toBe(1)
    expect(notifyUser.mock.calls[0][1]).toBe(m1b)
    notifyUser.mockClear()
    // Bid 1 is with v1; bid 2 is not.
    expect(
      await x.partnerExtensionNotify(
        app(),
        input({ collection: 'bids', item: '1', path: '/bids/1' })
      )
    ).toBe(2)
    expect((notifyUser.mock.calls[0][2] as unknown as { target: { url: string } }).target.url).toBe(
      `${fx.HOST_ORIGIN}/bids/1`
    )
    expect(await x.partnerExtensionNotify(app(), input({ collection: 'bids', item: '2' }))).toBe(0)
    // 'reply' is the most v1 may do on bid 1: 'edit' tells nobody.
    expect(
      await x.partnerExtensionNotify(
        app(),
        input({ collection: 'bids', item: '1', minMay: 'edit' })
      )
    ).toBe(0)
    expect(
      await x.partnerExtensionNotify(
        app(),
        input({ collection: 'bids', item: '1', minMay: 'reply' })
      )
    ).toBe(2)
  })

  it('bad input is INVALID, an unknown organisation NOT_FOUND, delivery failure counts 0', async () => {
    for (const bad of [
      { kind: 'Round' },
      { kind: '1abc' },
      { kind: 'x'.repeat(33) },
      { subject: '' },
      { subject: 's'.repeat(201) },
      { message: 'm'.repeat(1001) },
      { message: 5 },
      { path: 'https://evil.example/x' },
      { path: '//evil.example' },
      { minMay: 'admin' },
      { userId: 'not-a-uuid' },
      { collection: 'bids' }, // a record is named whole
      { item: '1' },
      { collection: 'bad name', item: '1' }
    ])
      await expect(x.partnerExtensionNotify(app(), input(bad))).rejects.toMatchObject({
        code: 'INVALID',
        statusCode: 400
      })
    await expect(
      x.partnerExtensionNotify(app(), input({ orgItem: 'nobody' }))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    notifyUser.mockRejectedValue(new Error('boom'))
    try {
      expect(await x.partnerExtensionNotify(app(), input())).toBe(0)
    } finally {
      notifyUser.mockResolvedValue({ id: 1 })
    }
  })

  it('a disabled organisation is told nothing', async () => {
    await d('nivaro_partner_orgs').where({ id: o1 }).update({ status: 'disabled' })
    expect(await x.partnerExtensionNotify(app(), input())).toBe(0)
  })
})

describe('comments', () => {
  it('reads threads by item as asked: plain text, who wrote it, the reply link, the linked item', async () => {
    const t = (n: number) => new Date(2026, 0, 1, 0, 0, n)
    await question(Q1, m1, o1, '1', t(1))
    await d('nivaro_comments').insert([
      {
        id: Q2,
        collection: 'bids',
        item: '1',
        user: STAFF(),
        text: '<p>Yes &amp; open</p>',
        partner_org_id: o1,
        reply_to: Q1,
        created_at: t(2),
        updated_at: t(3)
      },
      // Another organisation's thread, an internal note and a deleted comment.
      {
        id: '11111111-0000-4000-8000-000000000003',
        collection: 'bids',
        item: '1',
        user: m2,
        text: 'other org',
        partner_org_id: o2,
        created_at: t(4)
      },
      {
        id: '11111111-0000-4000-8000-000000000004',
        collection: 'bids',
        item: '1',
        user: STAFF(),
        text: 'internal',
        partner_org_id: null,
        created_at: t(5)
      },
      {
        id: '11111111-0000-4000-8000-000000000005',
        collection: 'bids',
        item: '1',
        user: m1,
        text: 'deleted',
        partner_org_id: o1,
        created_at: t(6),
        deleted_at: t(7)
      }
    ])
    const out = await x.partnerExtensionComments({
      collection: 'bids',
      items: ['1', 2 as never, '3'],
      orgItem: 'v1'
    })
    expect([...out.keys()]).toEqual(['1'])
    expect(out.get('1')).toEqual([
      {
        id: Q1,
        orgItem: 'v1',
        userId: m1,
        fromPartner: true,
        text: 'Is the site open?',
        replyTo: null,
        createdAt: t(1).toISOString(),
        updatedAt: t(1).toISOString()
      },
      {
        id: Q2,
        orgItem: 'v1',
        userId: STAFF(),
        fromPartner: false,
        text: 'Yes & open',
        replyTo: Q1,
        createdAt: t(2).toISOString(),
        updatedAt: t(3).toISOString()
      }
    ])
  })

  it('without orgItem reads every organisation (each naming its own); workspace narrows', async () => {
    await question(Q1, m1, o1, '1')
    await question(Q2, m2, o2, '1')
    const all = await x.partnerExtensionComments({ collection: 'bids', items: ['1'] })
    expect(
      all
        .get('1')
        ?.map((r) => r.orgItem)
        .sort()
    ).toEqual(['v1', 'v2'])
    const none = await x.partnerExtensionComments({
      collection: 'bids',
      items: ['1'],
      workspace: fx.WS_APP_ONLY
    })
    expect(none.size).toBe(0)
    const ws = await x.partnerExtensionComments({
      collection: 'bids',
      items: ['1'],
      workspace: fx.WS
    })
    expect(ws.get('1')).toHaveLength(2)
    // An unknown organisation reads nothing.
    expect(
      (await x.partnerExtensionComments({ collection: 'bids', items: ['1'], orgItem: 'nobody' }))
        .size
    ).toBe(0)
  })

  it('takes at most 500 items and only plain item values; no items = empty', async () => {
    const items = Array.from({ length: 500 }, (_, i) => String(i))
    expect((await x.partnerExtensionComments({ collection: 'bids', items })).size).toBe(0)
    await expect(
      x.partnerExtensionComments({ collection: 'bids', items: [...items, '500'] })
    ).rejects.toMatchObject({ code: 'INVALID' })
    for (const bad of [[{}], [null], [''], ['x'.repeat(65)]])
      await expect(
        x.partnerExtensionComments({ collection: 'bids', items: bad as never })
      ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      x.partnerExtensionComments({ collection: 'nivaro_users', items: ['1'] })
    ).rejects.toMatchObject({ code: 'INVALID' })
    expect((await x.partnerExtensionComments({ collection: 'bids', items: [] })).size).toBe(0)
  })

  it('replyTo reads null when the database is behind migration 605', async () => {
    await question(Q1)
    await d.schema.alterTable('nivaro_comments', (t) => t.dropColumn('reply_to'))
    thread.forgetCommentReplyToProbe()
    const out = await x.partnerExtensionComments({
      collection: 'bids',
      items: ['1'],
      orgItem: 'v1'
    })
    expect(out.get('1')?.[0].replyTo).toBeNull()
  })
})

describe('comment', () => {
  it('stores a staff comment as escaped HTML in the organisation thread, and tells it', async () => {
    const r = await post({ text: 'Use <b>this</b> & that' })
    expect(r.created).toBe(true)
    const row = await d('nivaro_comments').where({ id: r.id }).first()
    expect(row).toMatchObject({
      collection: 'bids',
      item: '1',
      user: STAFF(),
      partner_org_id: o1,
      reply_to: null
    })
    expect(row.text).toBe('<p>Use &lt;b&gt;this&lt;/b&gt; &amp; that</p>')
    expect(announceRecordAspect).toHaveBeenCalledWith('bids', '1', '$comments')
    // comment_reply, fixed text, to that organisation's people.
    const told = notifyUser.mock.calls.map((c) => c[1])
    expect(told.sort()).toEqual([m1, m1b].sort())
    expect(JSON.stringify(notifyUser.mock.calls[0][2])).not.toContain('Use ')
  })

  it('quiet tells nobody; it still stores, announces and refreshes the organisation only', async () => {
    // An earlier test's touch window (same record, same linked item) would absorb this touch.
    await new Promise((res) => setTimeout(res, x.PARTNER_TOUCH_COALESCE_MS + 100))
    const heard: Array<Record<string, unknown>> = []
    const stop = onPartnerEvent((e) => heard.push(e as never))
    try {
      const r = await post({ quiet: true })
      expect(r.created).toBe(true)
      expect(notifyUser).not.toHaveBeenCalled()
      await new Promise((res) => setTimeout(res, x.PARTNER_TOUCH_COALESCE_MS + 150))
      expect(heard.filter((e) => e.orgId === o1)).toEqual([
        {
          kind: 'record_changed',
          collection: 'bids',
          item: '1',
          touch: true,
          orgId: o1,
          workspace: fx.WS
        }
      ])
      expect(heard.every((e) => e.orgId !== o2)).toBe(true)
    } finally {
      stop()
    }
  })

  it('an answer links to its question; a reply to a comment of another thread or record is INVALID', async () => {
    await question(Q1)
    await question(Q2, m2, o2, '2')
    const r = await post({ replyTo: Q1, quiet: true })
    expect((await d('nivaro_comments').where({ id: r.id }).first()).reply_to).toBe(Q1)
    // Other organisation's comment, a comment on another record, an unknown id, a bad id.
    await expect(post({ replyTo: Q2 })).rejects.toMatchObject({ code: 'INVALID' })
    await d('nivaro_comments').where({ id: Q1 }).update({ item: '2' })
    await expect(post({ replyTo: Q1 })).rejects.toMatchObject({ code: 'INVALID' })
    await d('nivaro_comments').where({ id: Q1 }).update({ item: '1', deleted_at: new Date() })
    await expect(post({ replyTo: Q1 })).rejects.toMatchObject({ code: 'INVALID' })
    for (const bad of ['nope', '11111111-0000-4000-8000-0000000000ff'])
      await expect(post({ replyTo: bad })).rejects.toMatchObject({ code: 'INVALID' })
    // firstReplyOnly needs something to answer.
    await expect(post({ firstReplyOnly: true })).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('firstReplyOnly: an existing staff reply answers created:false and writes nothing', async () => {
    await question(Q1)
    const first = await post({ replyTo: Q1, firstReplyOnly: true, quiet: true })
    expect(first.created).toBe(true)
    notifyUser.mockClear()
    const again = await post({ replyTo: Q1, firstReplyOnly: true, text: 'Second', quiet: false })
    expect(again).toEqual({ id: first.id, created: false })
    expect(await d('nivaro_comments').where({ reply_to: Q1 }).count({ n: '*' }).first()).toEqual({
      n: 1
    })
    // No second notification either.
    expect(notifyUser).not.toHaveBeenCalled()
    // Without firstReplyOnly a second reply is simply made.
    expect((await post({ replyTo: Q1, quiet: true })).created).toBe(true)
  })

  it('a partner reply to the question is not "the answer": firstReplyOnly still writes the staff one', async () => {
    await question(Q1)
    await d('nivaro_comments').insert({
      id: Q2,
      collection: 'bids',
      item: '1',
      user: m1b,
      text: 'me too',
      partner_org_id: o1,
      reply_to: Q1,
      created_at: new Date(),
      updated_at: new Date()
    })
    const r = await post({ replyTo: Q1, firstReplyOnly: true, quiet: true })
    expect(r.created).toBe(true)
  })

  it('two concurrent answers make one comment', async () => {
    await question(Q1)
    const out = await Promise.all([
      post({ replyTo: Q1, firstReplyOnly: true, quiet: true, text: 'A' }),
      post({ replyTo: Q1, firstReplyOnly: true, quiet: true, text: 'B' }),
      post({ replyTo: Q1, firstReplyOnly: true, quiet: true, text: 'C' })
    ])
    expect(out.filter((r) => r.created)).toHaveLength(1)
    expect(new Set(out.map((r) => r.id)).size).toBe(1)
    expect(await d('nivaro_comments').where({ reply_to: Q1 }).count({ n: '*' }).first()).toEqual({
      n: 1
    })
  })

  it('refuses a partner or unknown `by`, a record the organisation does not see, bad text, an unknown organisation', async () => {
    await expect(post({ by: m1 })).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    await expect(post({ by: fx.uid() })).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    await expect(post({ item: '2' })).rejects.toMatchObject({ code: 'NOT_FOUND' }) // with v2
    await expect(post({ item: '999' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(post({ orgItem: 'nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    for (const text of ['', '   ', 'x'.repeat(10_001), 5])
      await expect(post({ text })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(post({ collection: 'nivaro_users' })).rejects.toMatchObject({ code: 'INVALID' })
    await d('nivaro_partner_orgs').where({ id: o1 }).update({ status: 'disabled' })
    await expect(post()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await d('nivaro_comments').count({ n: '*' }).first()).toEqual({ n: 0 })
  })

  it('a reply without migration 605 is BUSY; a plain comment still works', async () => {
    await question(Q1)
    await d.schema.alterTable('nivaro_comments', (t) => t.dropColumn('reply_to'))
    thread.forgetCommentReplyToProbe()
    await expect(post({ replyTo: Q1 })).rejects.toMatchObject({ code: 'BUSY' })
    expect((await post({ quiet: true })).created).toBe(true)
  })
})

describe('editComment', () => {
  it('changes a staff comment in an organisation thread and keeps the old text as a version', async () => {
    const r = await post({ text: 'first', quiet: true })
    const before = (await d('nivaro_comments').where({ id: r.id }).first()).text
    await x.partnerExtensionEditComment(app(), { id: r.id, text: 'second <i>x</i>', by: STAFF() })
    const row = await d('nivaro_comments').where({ id: r.id }).first()
    expect(row.text).toBe('<p>second &lt;i&gt;x&lt;/i&gt;</p>')
    const versions = await d('nivaro_comment_versions').where({ comment: r.id })
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({ version: 1, text: before, user: STAFF() })
    await x.partnerExtensionEditComment(app(), { id: r.id, text: 'third', by: STAFF() })
    const last = (await d('nivaro_comment_versions')
      .where({ comment: r.id })
      .max({ v: 'version' })
      .first()) as { v: number }
    expect(last.v).toBe(2)
    expect(notifyUser).not.toHaveBeenCalled()
    expect(announceRecordAspect).toHaveBeenLastCalledWith('bids', '1', '$comments')
  })

  it('never edits a partner person comment, an internal comment, a deleted or missing one', async () => {
    await question(Q1)
    await d('nivaro_comments').insert([
      {
        id: Q2,
        collection: 'bids',
        item: '1',
        user: STAFF(),
        text: 'internal',
        partner_org_id: null,
        created_at: new Date()
      },
      {
        id: '11111111-0000-4000-8000-000000000009',
        collection: 'bids',
        item: '1',
        user: STAFF(),
        text: 'gone',
        partner_org_id: o1,
        created_at: new Date(),
        deleted_at: new Date()
      }
    ])
    for (const id of [
      Q1,
      Q2,
      '11111111-0000-4000-8000-000000000009',
      '11111111-0000-4000-8000-0000000000ff'
    ])
      await expect(
        x.partnerExtensionEditComment(app(), { id, text: 'x', by: STAFF() })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      x.partnerExtensionEditComment(app(), { id: 'nope', text: 'x', by: STAFF() })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      x.partnerExtensionEditComment(app(), { id: Q1, text: '  ', by: STAFF() })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      x.partnerExtensionEditComment(app(), { id: Q1, text: 'x', by: m1 })
    ).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    expect((await d('nivaro_comments').where({ id: Q1 }).first()).text).toContain('Is the site')
    expect(await d('nivaro_comment_versions').count({ n: '*' }).first()).toEqual({ n: 0 })
  })
})

describe('file shares', () => {
  const share = (over: Record<string, unknown> = {}) =>
    x.partnerExtensionShareFile(app(), {
      collection: 'bids',
      item: '1',
      fileId: FILE_1,
      orgItem: 'v1',
      ...over
    } as never)
  const unshare = (over: Record<string, unknown> = {}) =>
    x.partnerExtensionUnshareFile(app(), {
      collection: 'bids',
      item: '1',
      orgItem: 'v1',
      ...over
    } as never)

  it("shares as 'code' by default, answers created, and a second call is created:false", async () => {
    const a = await share()
    expect(a.created).toBe(true)
    expect(await share()).toEqual({ id: a.id, created: false })
    const row = await d('nivaro_partner_file_shares').where({ id: a.id }).first()
    expect(row).toMatchObject({
      collection: 'bids',
      item: '1',
      file_id: FILE_1,
      org_id: o1,
      source: 'code'
    })
    expect(row.created_by).toBeNull()
    expect(notifyUser).not.toHaveBeenCalled()
    // The same file for another organisation is its own share.
    expect((await share({ item: '2', orgItem: 'v2' })).created).toBe(true)
  })

  it("'partner_upload' is the organisation's own upload and needs an active member of it", async () => {
    const r = await share({ as: 'partner_upload', by: m1 })
    expect((await d('nivaro_partner_file_shares').where({ id: r.id }).first()).source).toBe(
      'partner_upload'
    )
    for (const by of [undefined, null, m2, STAFF(), 'nope'])
      await expect(share({ as: 'partner_upload', by, fileId: FILE_2 })).rejects.toMatchObject({
        code: 'NOT_ALLOWED'
      })
    await d('nivaro_partner_members').where({ user_id: m1b }).update({ status: 'disabled' })
    await expect(share({ as: 'partner_upload', by: m1b, fileId: FILE_2 })).rejects.toMatchObject({
      code: 'NOT_ALLOWED'
    })
  })

  it('refuses bad input, an unknown file / record / organisation', async () => {
    await expect(share({ as: 'staff' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(share({ fileId: '' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(share({ collection: 'nivaro_files' })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(share({ fileId: 'f9000000-0000-4000-8000-000000000009' })).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    await expect(share({ item: '999' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(share({ orgItem: 'nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await d('nivaro_partner_file_shares').count({ n: '*' }).first()).toEqual({ n: 0 })
  })

  it("unshare removes this organisation's 'code' shares only (every file, or one)", async () => {
    await share()
    await share({ fileId: FILE_2 })
    await share({ item: '2', orgItem: 'v2' })
    // A staff share and an organisation upload on the same record stay.
    await d('nivaro_partner_file_shares').insert([
      { collection: 'bids', item: '1', file_id: FILE_1, org_id: o1, source: 'staff' },
      { collection: 'bids', item: '1', file_id: FILE_2, org_id: o1, source: 'partner_upload' },
      { collection: 'bids', item: '1', file_id: FILE_2, org_id: null, source: 'staff' }
    ])
    expect(await unshare({ fileId: FILE_2 })).toBe(1)
    expect(await unshare()).toBe(1)
    expect(await unshare()).toBe(0)
    const left = await d('nivaro_partner_file_shares').orderBy('id')
    expect(
      left.map(
        (r) => `${r.source}:${r.item}:${r.org_id === null ? 'all' : r.org_id === o1 ? 'v1' : 'v2'}`
      )
    ).toEqual(['code:2:v2', 'staff:1:v1', 'partner_upload:1:v1', 'staff:1:all'])
    await expect(unshare({ orgItem: 'nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(unshare({ fileId: '' })).rejects.toMatchObject({ code: 'INVALID' })
  })

  it('lists the shares of a record with each organisation linked item, optionally for one organisation', async () => {
    await share()
    await share({ orgItem: 'v1', fileId: FILE_2, as: 'partner_upload', by: m1 })
    await d('nivaro_partner_file_shares').insert({
      collection: 'bids',
      item: '1',
      file_id: FILE_2,
      org_id: null,
      source: 'staff'
    })
    await d('nivaro_partner_file_shares').insert({
      collection: 'bids',
      item: '1',
      file_id: FILE_1,
      org_id: o2,
      source: 'code'
    })
    const all = await x.partnerExtensionFileShares({ collection: 'bids', item: '1' })
    expect(all.map((r) => [r.fileId, r.orgItem, r.source])).toEqual([
      [FILE_1, 'v1', 'code'],
      [FILE_2, 'v1', 'partner_upload'],
      [FILE_2, null, 'staff'],
      [FILE_1, 'v2', 'code']
    ])
    expect(all.every((r) => Number.isInteger(r.id))).toBe(true)
    const one = await x.partnerExtensionFileShares({ collection: 'bids', item: '1', orgItem: 'v2' })
    expect(one.map((r) => [r.orgItem, r.source])).toEqual([['v2', 'code']])
    expect(
      await x.partnerExtensionFileShares({ collection: 'bids', item: '1', orgItem: 'nobody' })
    ).toEqual([])
    expect(await x.partnerExtensionFileShares({ collection: 'bids', item: '999' })).toEqual([])
  })

  it("a 'code' file share is readable by its organisation only (the wall), and shows as staff to it", async () => {
    await share()
    const { partnerMayReadFile, partnerRecordFiles } = await import(
      '../../../services/partner/file-shares.js'
    )
    const caller = (orgId: string, orgItemId: string) => ({
      userId: '',
      orgId,
      orgItemId,
      workspaceId: fx.WS,
      isOrgAdmin: false
    })
    expect(await partnerMayReadFile(caller(o1, 'v1'), FILE_1)).toBe(true)
    expect(await partnerMayReadFile(caller(o2, 'v2'), FILE_1)).toBe(false)
    const files = await partnerRecordFiles(caller(o1, 'v1'), 'bids', '1')
    expect(files.map((f) => [f.id, f.source])).toEqual([[FILE_1, 'staff']])
  })
})
