import type { Knex } from 'knex'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fx from './partner-fixture.js'

// services/partner/thread.ts: the script-only import (deterministic ids, no side effects), the
// escape / plain round trip, and the reply_to probe.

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
const notifyUser = vi.hoisted(() => vi.fn(async () => ({ id: 1 })))
vi.mock('../../../services/notification-channels.js', () => ({ notifyUser }))

const thread = await import('../../../services/partner/thread.js')
const { up: upReplyTo } = await import('../../../db/migrations/605_partner_comment_reply_to.js')
const { onPartnerEvent } = await import('../../../services/partner/bus.js')

let d: Knex
const opened: Knex[] = []
const Q = '11111111-0000-4000-8000-0000000000a1'
const A = '11111111-0000-4000-8000-0000000000a2'
const at = new Date('2026-11-01T10:00:00.000Z')
const input = (over: Record<string, unknown> = {}) =>
  ({
    id: Q,
    collection: 'quotes',
    item: '1',
    orgId: fx.ORG_A,
    userId: fx.USER_A,
    text: 'Is it <open>?',
    createdAt: at,
    ...over
  }) as never

beforeEach(async () => {
  d = await fx.fixtureDb()
  opened.push(d)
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
  thread.forgetCommentReplyToProbe()
  notifyUser.mockClear()
})
afterAll(async () => {
  for (const x of opened) await x.destroy()
})

describe('importPartnerThreadComment', () => {
  it('stores the comment with the id it was given, escaped, and a second call finds it', async () => {
    const events: unknown[] = []
    const stop = onPartnerEvent((e) => events.push(e))
    try {
      expect(await thread.importPartnerThreadComment(input())).toBe('inserted')
      expect(await thread.importPartnerThreadComment(input({ text: 'different words' }))).toBe(
        'exists'
      )
    } finally {
      stop()
    }
    const rows = await d('nivaro_comments')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: Q,
      collection: 'quotes',
      item: '1',
      user: fx.USER_A,
      partner_org_id: fx.ORG_A,
      reply_to: null,
      text: '<p>Is it &lt;open&gt;?</p>'
    })
    expect(new Date(rows[0].created_at).toISOString()).toBe(at.toISOString())
    // updated_at defaults to the creation time.
    expect(new Date(rows[0].updated_at).toISOString()).toBe(at.toISOString())
    // No notification, no event: it is a backfill.
    expect(notifyUser).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })

  it('an answer carries its question id, a staff author and its own times', async () => {
    await thread.importPartnerThreadComment(input())
    const later = new Date('2026-11-02T10:00:00.000Z')
    await thread.importPartnerThreadComment(
      input({
        id: A,
        userId: fx.STAFF,
        text: 'Yes',
        replyTo: Q,
        createdAt: later,
        updatedAt: later
      })
    )
    const row = await d('nivaro_comments').where({ id: A }).first()
    expect(row).toMatchObject({ user: fx.STAFF, reply_to: Q })
    const out = await thread.listPartnerThreads({
      collection: 'quotes',
      items: ['1'],
      orgs: new Map([[fx.ORG_A, 's1']])
    })
    expect(out.get('1')?.map((r) => [r.id, r.fromPartner, r.replyTo, r.text])).toEqual([
      [Q, true, null, 'Is it <open>?'],
      [A, false, Q, 'Yes']
    ])
  })

  it('refuses bad input; an unknown organisation is NOT_FOUND; a reply without 605 is BUSY', async () => {
    for (const bad of [
      { id: 'nope' },
      { collection: '' },
      { text: ' ' },
      { createdAt: 'never' },
      { replyTo: 'nope' }
    ])
      await expect(thread.importPartnerThreadComment(input(bad))).rejects.toMatchObject({
        code: 'INVALID'
      })
    await expect(
      thread.importPartnerThreadComment(input({ orgId: '99999999-9999-4999-8999-999999999999' }))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await d.schema.alterTable('nivaro_comments', (t) => t.dropColumn('reply_to'))
    thread.forgetCommentReplyToProbe()
    await expect(thread.importPartnerThreadComment(input({ replyTo: A }))).rejects.toMatchObject({
      code: 'BUSY'
    })
    expect(await thread.importPartnerThreadComment(input())).toBe('inserted')
  })
})

describe('reply_to and ids pair whatever the case (SQL Server reads uuids UPPER)', () => {
  const up = (v: string) => v.toUpperCase()

  it('import refuses a reply to a comment of another thread, another org, a deleted or a missing one', async () => {
    await thread.importPartnerThreadComment(input())
    const other = '11111111-0000-4000-8000-0000000000b1'
    await thread.importPartnerThreadComment(input({ id: other, item: '2' }))
    await expect(
      thread.importPartnerThreadComment(input({ id: A, replyTo: other }))
    ).rejects.toMatchObject({ code: 'INVALID' })
    await expect(
      thread.importPartnerThreadComment(
        input({ id: A, replyTo: '11111111-0000-4000-8000-0000000000c9' })
      )
    ).rejects.toMatchObject({ code: 'INVALID' })
    await d('nivaro_comments').where({ id: Q }).update({ partner_org_id: fx.ORG_B })
    await expect(
      thread.importPartnerThreadComment(input({ id: A, replyTo: Q }))
    ).rejects.toMatchObject({ code: 'INVALID' })
    await d('nivaro_comments').where({ id: Q }).update({ partner_org_id: fx.ORG_A, deleted_at: at })
    await expect(
      thread.importPartnerThreadComment(input({ id: A, replyTo: Q }))
    ).rejects.toMatchObject({ code: 'INVALID' })
    expect(await d('nivaro_comments').where({ id: A })).toHaveLength(0)
  })

  it('import stores reply_to lower-cased even when asked in upper case', async () => {
    await thread.importPartnerThreadComment(input())
    await thread.importPartnerThreadComment(input({ id: A, userId: fx.STAFF, replyTo: up(Q) }))
    expect((await d('nivaro_comments').where({ id: A }).first()).reply_to).toBe(Q)
  })

  it('list answers id and replyTo lower-cased when the store reads the id upper', async () => {
    await d('nivaro_comments').insert([
      {
        id: up(Q),
        collection: 'quotes',
        item: '1',
        user: fx.USER_A,
        text: '<p>Q</p>',
        partner_org_id: fx.ORG_A,
        created_at: at
      },
      {
        id: up(A),
        collection: 'quotes',
        item: '1',
        user: fx.STAFF,
        text: '<p>A</p>',
        partner_org_id: fx.ORG_A,
        reply_to: Q,
        created_at: new Date(at.getTime() + 1000)
      }
    ])
    const out = await thread.listPartnerThreads({
      collection: 'quotes',
      items: ['1'],
      orgs: new Map([[fx.ORG_A, 's1']])
    })
    const rows = out.get('1') ?? []
    expect(rows.map((r) => [r.id, r.replyTo])).toEqual([
      [Q, null],
      [A, Q]
    ])
    // Pairing: every replyTo is some row's id.
    expect(rows[1].replyTo).toBe(rows[0].id)
  })

  it('post stores reply_to lower-case; firstReplyOnly finds an earlier reply whatever its case', async () => {
    await d('nivaro_comments').insert({
      id: up(Q),
      collection: 'quotes',
      item: '1',
      user: fx.USER_A,
      text: '<p>Q</p>',
      partner_org_id: fx.ORG_A,
      created_at: at
    })
    const first = await thread.postPartnerThreadComment({
      collection: 'quotes',
      item: '1',
      orgId: fx.ORG_A,
      userId: fx.STAFF,
      text: 'Yes',
      replyTo: up(Q),
      firstReplyOnly: true
    })
    expect(first.created).toBe(true)
    expect(first.id).toBe(first.id.toLowerCase())
    expect((await d('nivaro_comments').where({ id: first.id }).first()).reply_to).toBe(Q)
    // An older reply stored UPPER by some other writer still counts.
    await d('nivaro_comments')
      .where({ id: first.id })
      .update({ reply_to: up(Q) })
    const second = await thread.postPartnerThreadComment({
      collection: 'quotes',
      item: '1',
      orgId: fx.ORG_A,
      userId: fx.STAFF,
      text: 'Again',
      replyTo: Q,
      firstReplyOnly: true
    })
    expect(second).toMatchObject({ created: false, id: first.id })
  })
})

describe('text round trip', () => {
  it('what a person typed comes back as typed, never as markup', () => {
    for (const typed of [
      'a < b & c > d',
      'one\nline break',
      '&lt;already&gt;',
      '<script>x</script>'
    ]) {
      const stored = thread.storedForm(typed)
      expect(stored).not.toMatch(/<(?!\/?(p|br)\b)/)
      expect(thread.plainOf(stored)).toBe(typed)
    }
  })

  it('cleanCommentText trims and bounds', () => {
    expect(thread.cleanCommentText('  hi  ')).toBe('hi')
    for (const bad of ['', '  ', 'x'.repeat(10_001), 5, null])
      expect(() => thread.cleanCommentText(bad)).toThrowError(/not valid/)
  })
})
