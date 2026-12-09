import { beforeEach, describe, expect, it, vi } from 'vitest'

// One users row, no activity rows: suspensionReason falls back to what the columns say.
let userRow: Record<string, unknown> | undefined
vi.mock('../db/index.js', () => {
  const chain = (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['where', 'leftJoin', 'whereIn', 'orderBy', 'limit']) b[m] = () => b
    b.first = async () => (table === 'nivaro_users' ? userRow : undefined)
    b.select = async () => []
    return b
  }
  return { db: (table: string) => chain(table) }
})

import { deltaSuspends, newestSuspensionDates, suspensionReason } from './account-status.js'

describe('suspensionReason fallbacks (no activity row)', () => {
  beforeEach(() => {
    userRow = undefined
  })

  it('a legacy-anonymised account is a legacy redaction, not "not found in the directory"', async () => {
    userRow = {
      id: 'A',
      status: 'suspended',
      is_redacted: false,
      redacted_at: null,
      directory_status: 'missing',
      first_name: 'Redacted',
      email: 'Redacted_A@redact.example.com'
    }
    const r = await suspensionReason('A')
    expect(r?.source).toBe('legacy-redaction')
    expect(r?.at).toBeNull()
  })

  it('a directory verdict carries no date: the last directory CHECK is not when they were suspended', async () => {
    userRow = {
      id: 'B',
      status: 'suspended',
      is_redacted: false,
      redacted_at: null,
      directory_status: 'disabled',
      first_name: 'Joe',
      email: 'joe@example.com'
    }
    const r = await suspensionReason('B')
    expect(r?.source).toBe('directory')
    expect(r?.at).toBeNull()
  })

  it('a redacted account keeps its real redaction date', async () => {
    const when = new Date('2026-10-01T12:00:00Z')
    userRow = {
      id: 'C',
      status: 'suspended',
      is_redacted: true,
      redacted_at: when,
      directory_status: null,
      first_name: 'Redacted',
      email: 'Redacted_C@redact.example.com'
    }
    const r = await suspensionReason('C')
    expect(r?.source).toBe('retention')
    expect(r?.at).toBe(when.toISOString())
  })
})

describe('newestSuspensionDates (batched suspended date)', () => {
  it('takes the newest recorded suspension per account, falling back to redacted_at', () => {
    const out = newestSuspensionDates({
      mechanism: [
        { item: 'aa', at: new Date('2026-03-01T00:00:00Z') },
        { item: 'AA', at: new Date('2026-05-01T00:00:00Z') }
      ],
      edits: [
        { item: 'bb', at: '2026-04-02T00:00:00Z', delta: '{"status":"suspended"}' },
        { item: 'bb', at: '2026-09-02T00:00:00Z', delta: '{"status":"active"}' },
        { item: 'aa', at: '2026-02-01T00:00:00Z', delta: '{"is_redacted":true}' }
      ],
      redacted: [
        { id: 'cc', redacted_at: new Date('2026-07-07T00:00:00Z') },
        { id: 'AA', redacted_at: new Date('2020-01-01T00:00:00Z') }
      ]
    })
    expect(out.get('AA')).toBe('2026-05-01T00:00:00.000Z')
    expect(out.get('BB')).toBe('2026-04-02T00:00:00.000Z')
    expect(out.get('CC')).toBe('2026-07-07T00:00:00.000Z')
    expect(out.has('DD')).toBe(false)
  })

  it('only a delta that suspends or redacts counts', () => {
    expect(deltaSuspends('{"status":"suspended","title":"x"}')).toBe(true)
    expect(deltaSuspends('{"is_redacted":true}')).toBe(true)
    expect(deltaSuspends('{"status":"active"}')).toBe(false)
    expect(deltaSuspends('not json')).toBe(false)
    expect(deltaSuspends(null)).toBe(false)
  })
})
