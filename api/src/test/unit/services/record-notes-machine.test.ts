import { describe, expect, it, vi } from 'vitest'

// Bids walk I1: the Notes thread listed machine activity rows as "Change reason" with raw JSON —
// an extension's send log ({"recipients":1,"file":…,"status":"sent"}) and the core file-download
// log (action 'file-download', {"file":…,"kind":"open"}). Notes say what people wrote: a log
// row, or any comment that is a JSON object/array, is never a note. A typed reason still is.

const ROWS = vi.hoisted(() => ({
  activity: [
    {
      id: 21,
      user: 'U-PM',
      timestamp: '2026-12-02T16:00:00Z',
      action: 'file-download',
      legacy_id: null,
      comment: '{"file":"A82E","name":"BID-000011 aberdeen.md.xlsx","app":"direct","kind":"open"}'
    },
    {
      id: 22,
      user: 'U-PM',
      timestamp: '2026-12-02T16:01:00Z',
      action: 'bid-send',
      legacy_id: null,
      comment: '{"recipients":1,"file":"A82E","files":1,"send":14,"mail_log":5569,"status":"sent"}'
    },
    {
      id: 23,
      user: 'U-PM',
      timestamp: '2026-12-02T16:02:00Z',
      action: 'update',
      legacy_id: null,
      comment: '[1,2,3]'
    },
    {
      id: 24,
      user: 'U-PM',
      timestamp: '2026-12-02T16:03:00Z',
      action: 'update',
      legacy_id: null,
      comment: 'Vendor quote went up'
    },
    {
      id: 25,
      user: 'U-PM',
      timestamp: '2026-12-02T16:04:00Z',
      action: 'update',
      legacy_id: null,
      comment: '{braces in a sentence} are still words'
    },
    // Partner workspaces: a share / unshare log (services/partner/shares.ts) and a partner audit
    // row are logs, never a reason anyone gave.
    {
      id: 26,
      user: 'U-PM',
      timestamp: '2026-12-02T16:05:00Z',
      action: 'partner_share',
      legacy_id: null,
      comment: 'Shared with Acme Supply'
    },
    {
      id: 27,
      user: 'U-PM',
      timestamp: '2026-12-02T16:06:00Z',
      action: 'partner_unshare',
      legacy_id: null,
      comment: 'Unshared from Acme Supply'
    },
    {
      id: 28,
      user: 'U-PARTNER',
      timestamp: '2026-12-02T16:07:00Z',
      action: 'partner_read',
      legacy_id: null,
      comment: 'Partner viewed this record'
    }
  ]
}))

vi.mock('../../../db/index.js', async (orig) => {
  const { default: knexFactory } = await import('knex')
  const k = knexFactory({ client: 'mssql' })
  ;(k.client as unknown as { runner: unknown }).runner = (builder: {
    toSQL(): { sql: string } | Array<{ sql: string }>
  }) => ({
    run: async () => {
      const c = builder.toSQL()
      const sql = (Array.isArray(c) ? c[0] : c).sql
      if (/from \[nivaro_activity\]/i.test(sql) && /\[comment\] is not null/i.test(sql))
        return ROWS.activity
      return []
    }
  })
  return { ...(await orig<object>()), db: k, dbRead: k }
})
vi.mock('../../../lib/column-probe.js', async (orig) => ({
  ...(await orig<object>()),
  hasColumn: vi.fn(async () => false)
}))

import { isMachineActivityNote, loadRecordNotes } from '../../../services/record-notes.js'

describe('record notes skip machine log rows (bids walk I1)', () => {
  it('drops file-download and JSON comments; keeps typed reasons', async () => {
    const notes = await loadRecordNotes('bids', '11', 'U-PM')
    const reasons = notes.filter((n) => n.source === 'change_reason')
    expect(reasons.map((n) => n.text).sort()).toEqual(
      ['Vendor quote went up', '{braces in a sentence} are still words'].sort()
    )
    expect(JSON.stringify(notes)).not.toMatch(/mail_log|aberdeen|"kind"/)
    expect(JSON.stringify(notes)).not.toMatch(/Acme Supply|Partner viewed/)
  })
  it('classifies rows', () => {
    expect(isMachineActivityNote('file-download', 'Downloaded it')).toBe(true)
    expect(isMachineActivityNote('bid-send', '{"status":"sent"}')).toBe(true)
    expect(isMachineActivityNote('update', ' [ "a" ] ')).toBe(true)
    expect(isMachineActivityNote('update', 'Price corrected')).toBe(false)
    expect(isMachineActivityNote('update', '{not json')).toBe(false)
    expect(isMachineActivityNote('partner_share', 'Shared with Acme')).toBe(true)
    expect(isMachineActivityNote('partner_unshare', 'Unshared from Acme')).toBe(true)
    expect(isMachineActivityNote('partner_update', 'Partner updated this record')).toBe(true)
    expect(isMachineActivityNote('partner_sign_in', 'Partner signed in')).toBe(true)
    expect(isMachineActivityNote('partner_team_change', 'Partner changed their team')).toBe(true)
    // Only the partner actions that are logs: any other `partner_*` key keeps a typed reason.
    expect(isMachineActivityNote('partner_rollout', 'Moved to the new supplier')).toBe(false)
  })
})
