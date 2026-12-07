import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// services/telemetry-ingest.ts: one writer per telemetry store, with the optional partner stamp.
// Real SQL on in-memory SQLite (two databases: migrated to 607 and not); the replay cost/index/
// stats side effects and the crash filer are stand-ins.

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
const cap = vi.hoisted(() => ({ reached: false }))
vi.mock('../../../services/session-replay-cost.js', () => ({
  chunkMeta: () => ({}),
  noteChunk: () => {},
  dailyCapStatus: async () => ({ cap_bytes: null, used_bytes: 0, reached: cap.reached })
}))
vi.mock('../../../services/session-replay-index.js', () => ({ scheduleReplayIndex: () => {} }))
vi.mock('../../../services/session-replay-stats.js', () => ({ recordChunkStats: async () => {} }))
const recordCrash = vi.hoisted(() => vi.fn(async (_i: Record<string, unknown>) => ({ issueId: 7 })))
vi.mock('../../../services/crash-tracking.js', () => ({ recordCrash }))
vi.mock('../../../services/issue-raise.js', () => ({ noteIssueWrite: () => {} }))
vi.mock('../../../services/ops-live.js', () => ({ emitOps: () => {} }))
vi.mock('../../../services/issue-readable-server.js', () => ({
  readableIssueForServer: async () => null
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up: up607 } = await import('../../../db/migrations/607_partner_telemetry.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const ingest = await import('../../../services/telemetry-ingest.js')
const { rollOver } = await import('../../../services/session-recording-chain.js')
const { trackError } = await import('../../../services/error-tracking.js')

sqliteCompat()

const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const partner = (org = ORG_A, userId = ME) => ({ userId, partnerOrgId: org })

async function makeDb(migrated: boolean): Promise<Knex> {
  const d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await d.schema.createTable('nivaro_rum_events', (t) => {
    t.increments('id')
    t.string('route', 300)
    t.string('kind', 20)
    t.integer('ttfb_ms')
    t.integer('fcp_ms')
    t.integer('lcp_ms')
    t.integer('duration_ms')
    t.string('app', 100)
    t.string('user', 36)
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_session_recordings', (t) => {
    t.string('id', 36).primary()
    t.string('user', 36)
    t.string('app', 100)
    t.string('origin', 255)
    t.text('meta')
    t.string('masquerade_admin', 36)
    t.dateTime('started_at')
    t.dateTime('ended_at')
    t.dateTime('last_event_at')
    t.integer('event_count').defaultTo(0)
    t.integer('byte_size').defaultTo(0)
    t.boolean('truncated').defaultTo(false)
  })
  await d.schema.createTable('nivaro_session_events', (t) => {
    t.increments('id')
    t.string('recording', 36)
    t.integer('seq')
    t.text('events')
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_page_views', (t) => {
    t.increments('id')
    t.string('session_id', 64)
    t.string('user_id', 128)
    t.string('user_email', 254)
    t.string('user_name', 128)
    t.string('page_url', 2048)
    t.string('page_title', 4096)
    t.string('referrer', 2048)
    t.string('device_type', 16)
    t.string('ip', 64)
    t.string('user_agent', 500)
    t.dateTime('viewed_at')
    t.integer('duration_seconds')
  })
  await d.schema.createTable('nivaro_issue_occurrences', (t) => {
    t.increments('id')
    t.integer('issue')
    t.dateTime('occurred_at')
    t.string('user_id', 36)
    t.string('route', 300)
    t.string('build', 60)
    t.string('source', 10)
  })
  await d.schema.createTable('nivaro_issues', (t) => {
    t.increments('id')
    t.string('title', 500)
    t.string('severity', 20)
    t.string('status', 20)
    t.string('source', 20)
    t.text('details')
    t.string('fingerprint', 128)
    t.integer('occurrence_count')
    t.dateTime('last_seen_at')
    t.string('recording_id', 36)
    t.integer('recording_offset_ms')
    t.string('raised_by', 36)
    t.dateTime('created_at')
    t.dateTime('updated_at')
  })
  if (migrated) await up607(d)
  return d
}

let migrated: Knex
let unmigrated: Knex
const use = (d: Knex) => {
  state.db = d
  resetColumnProbes()
}

beforeAll(async () => {
  migrated = await makeDb(true)
  unmigrated = await makeDb(false)
})
afterAll(async () => {
  await migrated.destroy()
  await unmigrated.destroy()
})
beforeEach(() => {
  use(migrated)
  cap.reached = false
  recordCrash.mockClear()
})

const allow = { allowFull: async () => true, allowClip: async () => true }

describe('telemetry ingest — RUM', () => {
  it('a partner stamp forces app partner-portal and writes partner_org_id on rum rows', async () => {
    const r = await ingest.ingestRum(
      [
        { kind: 'load', route: '/bids/:id', duration_ms: 900, app: 'efp-new' },
        { kind: 'rage', route: "/bids :: button 'Send'", duration_ms: 3 },
        null,
        'junk'
      ],
      { stamp: partner() }
    )
    expect(r).toEqual({ accepted: 2, frustrated: 'rage' })
    const rows = await migrated('nivaro_rum_events').where({ user: ME }).orderBy('id')
    expect(rows.map((x) => [x.app, x.partner_org_id])).toEqual([
      ['partner-portal', ORG_A],
      ['partner-portal', ORG_A]
    ])
  })

  it('without a stamp org the rows carry no partner_org_id and keep the body app', async () => {
    const r = await ingest.ingestRum(
      [{ kind: 'route', route: '/x', duration_ms: 5, app: 'admin' }],
      {
        stamp: { userId: OTHER }
      }
    )
    expect(r).toEqual({ accepted: 1, frustrated: null })
    const row = await migrated('nivaro_rum_events').where({ user: OTHER }).first()
    expect(row.app).toBe('admin')
    expect(row.partner_org_id).toBeNull()
  })

  it('columns missing (unmigrated) still write without partner_org_id', async () => {
    use(unmigrated)
    const r = await ingest.ingestRum([{ kind: 'load', route: '/x', duration_ms: 1 }], {
      stamp: partner()
    })
    expect(r.accepted).toBe(1)
    const row = await unmigrated('nivaro_rum_events').first()
    expect(row.app).toBe('partner-portal')
    expect('partner_org_id' in row).toBe(false)
    const rec = await ingest.startRecording({}, { stamp: partner(), ...allow })
    expect('id' in rec).toBe(true)
    const pv = await ingest.insertPageView(
      { sessionId: 's-u', pageUrl: '/a' },
      { stamp: partner(), who: { email: null, name: null } }
    )
    expect(pv.id).toBeGreaterThan(0)
  })
})

describe('telemetry ingest — session replay', () => {
  it('a partner recording is tagged; a non-clip gets partner-portal, a clip keeps its clip label', async () => {
    const full = await ingest.startRecording(
      { app: 'efp-new', meta: { screen: '1x1' } },
      { stamp: partner(), ...allow }
    )
    const clip = await ingest.startRecording(
      { clip: true, clip_kind: 'support', app: 'efp-new' },
      { stamp: partner(), ...allow }
    )
    if (!('id' in full) || !('id' in clip)) throw new Error('not started')
    const rows = await migrated('nivaro_session_recordings').whereIn('id', [full.id, clip.id])
    const by = new Map(rows.map((r) => [r.id, r]))
    expect(by.get(full.id)?.app).toBe('partner-portal')
    expect(by.get(full.id)?.partner_org_id).toBe(ORG_A)
    expect(by.get(clip.id)?.app).toBe('support-clip')
    expect(by.get(clip.id)?.partner_org_id).toBe(ORG_A)
  })

  it('start refusals carry the internal text', async () => {
    const off = { allowFull: async () => false, allowClip: async () => false }
    expect(await ingest.startRecording({}, { stamp: partner(), ...off })).toEqual({
      refused: 'off',
      error: 'Session recording is disabled'
    })
    expect(await ingest.startRecording({ clip: true }, { stamp: partner(), ...off })).toEqual({
      refused: 'off',
      error: 'Error replay is disabled'
    })
    cap.reached = true
    expect(await ingest.startRecording({}, { stamp: partner(), ...allow })).toEqual({
      refused: 'cap',
      error: 'Daily recording cap reached'
    })
  })

  it('appendRecordingEvents refuses a recording of the same person under another org', async () => {
    const started = await ingest.startRecording({}, { stamp: partner(ORG_A), ...allow })
    if (!('id' in started)) throw new Error('not started')
    const body = { seq: 1, events: [{ type: 2, timestamp: 1 }] }
    expect(await ingest.appendRecordingEvents(started.id, body, { stamp: partner(ORG_B) })).toEqual(
      { refused: 'not_found' }
    )
    // Another person of the same organisation: not found too (never "forbidden").
    expect(
      await ingest.appendRecordingEvents(started.id, body, { stamp: partner(ORG_A, OTHER) })
    ).toEqual({ refused: 'not_found' })
    expect(await migrated('nivaro_session_events').where({ recording: started.id })).toEqual([])
    // The owner appends; the same seq again is a quiet duplicate.
    expect(await ingest.appendRecordingEvents(started.id, body, { stamp: partner(ORG_A) })).toEqual(
      { ok: true }
    )
    expect(await ingest.appendRecordingEvents(started.id, body, { stamp: partner(ORG_A) })).toEqual(
      { ok: true, duplicate: true }
    )
  })

  it('a partner cannot append to or end an internal recording of the same person id', async () => {
    const internal = await ingest.startRecording({}, { stamp: { userId: ME }, ...allow })
    if (!('id' in internal)) throw new Error('not started')
    const body = { seq: 1, events: [{ type: 2, timestamp: 1 }] }
    expect(await ingest.appendRecordingEvents(internal.id, body, { stamp: partner() })).toEqual({
      refused: 'not_found'
    })
    expect(await ingest.endRecording(internal.id, { stamp: partner() })).toEqual({
      refused: 'not_found'
    })
    expect(await ingest.endRecording(internal.id, { stamp: { userId: ME } })).toEqual({
      ended: true
    })
  })

  it('internal refusals keep their kinds: forbidden, view_as, bad_request, daily_cap', async () => {
    const rec = await ingest.startRecording({}, { stamp: { userId: ME }, ...allow })
    if (!('id' in rec)) throw new Error('not started')
    const body = { seq: 5, events: [{ type: 3, timestamp: 2 }] }
    expect(await ingest.appendRecordingEvents(rec.id, body, { stamp: { userId: OTHER } })).toEqual({
      refused: 'forbidden'
    })
    expect(
      await ingest.appendRecordingEvents(rec.id, body, {
        stamp: { userId: OTHER, masqueradeAdminId: ME }
      })
    ).toEqual({ refused: 'view_as' })
    expect(await ingest.appendRecordingEvents(rec.id, {}, { stamp: { userId: ME } })).toEqual({
      refused: 'bad_request'
    })
    cap.reached = true
    expect(await ingest.appendRecordingEvents(rec.id, body, { stamp: { userId: ME } })).toEqual({
      refused: 'daily_cap'
    })
    expect(await ingest.endRecording(rec.id, { stamp: { userId: OTHER } })).toEqual({
      refused: 'forbidden'
    })
    expect(
      await ingest.endRecording(rec.id, { stamp: { userId: OTHER }, mayEndAny: true })
    ).toEqual({ ended: true })
  })

  it('a rolled-over partner session keeps its organisation on the next part', async () => {
    const rec = await ingest.startRecording({}, { stamp: partner(ORG_B), ...allow })
    if (!('id' in rec)) throw new Error('not started')
    const part = await migrated('nivaro_session_recordings').where({ id: rec.id }).first()
    const next = await rollOver(part, { maxRawBytes: 1000, partnerOrgId: ORG_B })
    expect(next).not.toBeNull()
    const row = await migrated('nivaro_session_recordings').where({ id: next?.id }).first()
    expect(row.partner_org_id).toBe(ORG_B)
    expect(row.user).toBe(ME)
  })
})

describe('telemetry ingest — page views', () => {
  it('insertPageView with a stamp ignores userId/userEmail/userName from the body', async () => {
    const { id } = await ingest.insertPageView(
      {
        sessionId: 's1',
        pageUrl: '/bids',
        userId: OTHER,
        userEmail: 'boss@example.com',
        userName: 'Boss'
      },
      { stamp: partner(), who: { email: 'me@vendor.example', name: 'Me Vendor' }, ip: '10.0.0.1' }
    )
    const row = await migrated('nivaro_page_views').where({ id }).first()
    expect([row.user_id, row.user_email, row.user_name, row.partner_org_id]).toEqual([
      ME,
      'me@vendor.example',
      'Me Vendor',
      ORG_A
    ])
  })

  it('without a stamp the body user fields are stored (the public tracker)', async () => {
    const { id } = await ingest.insertPageView(
      { sessionId: 's2', pageUrl: '/p', userId: 'u-9', userName: 'Nine' },
      {}
    )
    const row = await migrated('nivaro_page_views').where({ id }).first()
    expect([row.user_id, row.user_name, row.partner_org_id]).toEqual(['u-9', 'Nine', null])
  })

  it('a stamped close needs the same session, person and organisation', async () => {
    const { id } = await ingest.insertPageView(
      { sessionId: 's3', pageUrl: '/a' },
      { stamp: partner(ORG_A), who: { email: null, name: null } }
    )
    expect(
      await ingest.closePageView(id, { sessionId: 's3', duration: 4 }, { stamp: partner(ORG_B) })
    ).toBe(false)
    expect(
      await ingest.closePageView(
        id,
        { sessionId: 's3', duration: 4 },
        { stamp: partner(ORG_A, OTHER) }
      )
    ).toBe(false)
    // The next view closes the previous one only for the same person + org.
    await ingest.insertPageView(
      { sessionId: 's3', pageUrl: '/b', previousViewId: id, previousDuration: 9 },
      { stamp: partner(ORG_B), who: { email: null, name: null } }
    )
    expect((await migrated('nivaro_page_views').where({ id }).first()).duration_seconds).toBeNull()
    expect(
      await ingest.closePageView(id, { sessionId: 's3', duration: 4 }, { stamp: partner(ORG_A) })
    ).toBe(true)
    expect((await migrated('nivaro_page_views').where({ id }).first()).duration_seconds).toBe(4)
  })
})

describe('telemetry ingest — crashes', () => {
  it('with a stamp passes partnerOrgId to recordCrash and only links a recording of the same person and org', async () => {
    const mine = await ingest.startRecording({}, { stamp: partner(ORG_A), ...allow })
    const otherOrg = await ingest.startRecording({}, { stamp: partner(ORG_B), ...allow })
    if (!('id' in mine) || !('id' in otherOrg)) throw new Error('not started')
    const send = (recording_id: string) =>
      ingest.ingestClientCrash(
        { message: 'boom', app: 'efp-new', screen: '/bids/:id', recording_id },
        { headers: {}, stamp: partner(ORG_A), redis: null }
      )
    const linked = await send(mine.id)
    expect(linked.status).toBe(204)
    expect(linked.filed?.recording_id).toBe(mine.id)
    expect(recordCrash.mock.calls[0][0]).toMatchObject({
      app: 'partner-portal',
      partnerOrgId: ORG_A,
      userId: ME,
      recordingId: mine.id
    })
    const unlinked = await send(otherOrg.id)
    expect(unlinked.filed?.recording_id).toBeNull()
    expect(recordCrash.mock.calls[1][0].recordingId).toBeNull()
  })

  it('a recording_id that is not a strict uuid files the crash without a link, before any read', async () => {
    for (const stamp of [partner(), { userId: OTHER }]) {
      const done = await ingest.ingestClientCrash(
        { message: 'x', recording_id: '-'.repeat(36) },
        { headers: {}, stamp, redis: null }
      )
      expect(done.status).toBe(204)
      expect(done.filed?.recording_id).toBeNull()
    }
    expect(recordCrash).toHaveBeenCalledTimes(2)
    expect(recordCrash.mock.calls.map((c) => c[0].recordingId)).toEqual([null, null])
  })

  it('without a stamp org no partnerOrgId reaches recordCrash; a missing message is 400', async () => {
    await ingest.ingestClientCrash(
      { message: 'x', app: 'admin' },
      { headers: {}, stamp: { userId: OTHER }, redis: null }
    )
    expect(recordCrash.mock.calls[0][0]).not.toHaveProperty('partnerOrgId')
    expect(recordCrash.mock.calls[0][0].app).toBe('admin')
    expect(
      (await ingest.ingestClientCrash({}, { headers: {}, stamp: partner(), redis: null })).status
    ).toBe(400)
  })
})

describe('telemetry ingest — issue occurrences', () => {
  it('an occurrence carries partner_org_id only for a partner hit, and only where the column exists', async () => {
    const opts = {
      source: 'client' as const,
      route: '/bids/:id',
      message: 'boom',
      awaitOccurrence: true
    }
    const a = await trackError({ ...opts, userId: ME, partnerOrgId: ORG_A, fingerprint: 'fp-a' })
    const b = await trackError({ ...opts, userId: OTHER, fingerprint: 'fp-a' })
    expect(a).toBe(b)
    const occ = await migrated('nivaro_issue_occurrences').where({ issue: a }).orderBy('id')
    expect(occ.map((o) => [o.user_id, o.partner_org_id])).toEqual([
      [ME, ORG_A],
      [OTHER, null]
    ])
    use(unmigrated)
    const c = await trackError({ ...opts, userId: ME, partnerOrgId: ORG_A, fingerprint: 'fp-c' })
    const row = await unmigrated('nivaro_issue_occurrences').where({ issue: c }).first()
    expect(row.user_id).toBe(ME)
    expect('partner_org_id' in row).toBe(false)
  })
})
