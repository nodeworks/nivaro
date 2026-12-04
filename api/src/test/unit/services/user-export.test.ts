import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FakeQuery } from '../../fake-sql.js'

const state = vi.hoisted(() => ({
  ran: [] as FakeQuery[],
  users: [] as Array<Record<string, unknown>>,
  missing: new Set<string>(),
  failGrants: false
}))

vi.mock('../../../db/index.js', async () => {
  const { makeFakeDb } = await import('../../fake-sql.js')
  return {
    db: makeFakeDb((q) => {
      state.ran.push(q)
      if (q.sql.includes('INFORMATION_SCHEMA.TABLES')) {
        const name = String(q.bindings[0] ?? /TABLE_NAME = '([^']+)'/.exec(q.sql)?.[1])
        // The fake skips knex's `resp.length > 0` output step: answer the boolean itself.
        return !state.missing.has(name)
      }
      if (q.sql.includes('from [nivaro_roles]'))
        return [{ id: 'AAAAAAAA-0000-4000-8000-000000000001', name: 'Workflow Creator' }]
      if (q.sql.includes('[nivaro_user_group_members]'))
        return [
          { user: 'u1', name: 'Zone East' },
          { user: 'u1', name: 'Approvers' }
        ]
      if (q.sql.includes('from [nivaro_permissions]'))
        return [{ key: 'efp.create_pub_request', label: 'Create PUB Request' }]
      if (q.sql.includes('[nivaro_permission_grants]')) {
        if (state.failGrants) throw new Error('Lock request time out period exceeded.')
        return [
          {
            subject_id: 'U1',
            permission_key: 'efp.create_pub_request',
            effect: 'allow',
            expires_at: null
          },
          { subject_id: 'u1', permission_key: 'core.ai.ask', effect: 'deny', expires_at: null },
          {
            subject_id: 'u1',
            permission_key: 'old',
            effect: 'allow',
            expires_at: new Date('2020-01-01T00:00:00Z')
          }
        ]
      }
      if (q.sql.includes('[nivaro_partner_members]'))
        return [
          {
            user_id: 'U1',
            is_org_admin: 1,
            status: 'active',
            org_name: 'Acme Supply',
            org_status: 'active'
          },
          {
            user_id: 'u3',
            is_org_admin: 0,
            status: 'pending',
            org_name: 'Borealis',
            org_status: 'disabled'
          }
        ]
      if (q.sql.includes('[nivaro_login_events]'))
        return [{ user: 'u1', last: new Date('2026-11-30T14:05:00Z') }]
      if (q.sql.includes('from [nivaro_users]')) {
        // Manager / delegate lookups carry an id list; the page read pages by OFFSET.
        if (q.sql.includes('[id] in'))
          return [{ id: 'm1', first_name: 'Mo', last_name: 'Boss', email: 'mo@x.test' }]
        // mssql: `select top (@p0)` from the start, else `offset @pN rows fetch next @pM rows`.
        const b = q.bindings
        const offset = q.sql.startsWith('select top') ? 0 : Number(b[b.length - 2])
        const take = q.sql.startsWith('select top') ? Number(b[0]) : Number(b[b.length - 1])
        return state.users.slice(offset, offset + take)
      }
      return []
    })
  }
})

const {
  buildUserExport,
  exportCsvCell,
  exportCsvLine,
  parseExportColumns,
  UserExportError,
  userExportFileName
} = await import('../../../services/user-export.js')

beforeEach(() => {
  state.ran = []
  state.missing = new Set()
  state.failGrants = false
  state.users = [
    {
      id: 'u1',
      first_name: 'Ana',
      last_name: 'Diaz, Jr.',
      email: 'ana@x.test',
      role: 'aaaaaaaa-0000-4000-8000-000000000001',
      status: 'active',
      account_kind: null,
      manager_id: 'M1',
      created_at: new Date('2026-01-02T03:04:05Z')
    },
    {
      id: 'u2',
      first_name: '=HYPERLINK("http://evil")',
      last_name: 'Bot',
      email: 'bot@x.test',
      role: null,
      status: 'suspended',
      account_kind: 'integration',
      manager_id: null,
      created_at: null
    }
  ]
})

describe('parseExportColumns', () => {
  it('keeps the order asked and drops repeats', () => {
    expect(parseExportColumns('email,first_name,email').map((c) => c.key)).toEqual([
      'email',
      'first_name'
    ])
  })

  it('refuses an unknown column by name', () => {
    let caught: unknown
    try {
      parseExportColumns('email,static_token')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(UserExportError)
    expect((caught as InstanceType<typeof UserExportError>).code).toBe('UNKNOWN_EXPORT_COLUMN')
    expect((caught as Error).message).toContain('static_token')
  })

  it('refuses no columns at all', () => {
    expect(() => parseExportColumns('')).toThrow(/at least one column/)
    expect(() => parseExportColumns(undefined)).toThrow(UserExportError)
  })
})

describe('CSV cells', () => {
  it('quotes only when needed (RFC 4180) and doubles quotes', () => {
    expect(exportCsvCell('plain')).toBe('plain')
    expect(exportCsvCell('a,b')).toBe('"a,b"')
    expect(exportCsvCell('say "hi"')).toBe('"say ""hi"""')
    expect(exportCsvCell('two\nlines')).toBe('"two\nlines"')
    expect(exportCsvCell(null)).toBe('')
  })

  it('guards spreadsheet formulas but leaves plain numbers', () => {
    expect(exportCsvCell('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(exportCsvCell('+1 555 0100')).toBe("'+1 555 0100")
    expect(exportCsvCell('@cmd')).toBe("'@cmd")
    expect(exportCsvCell('\tx')).toBe("'\tx")
    expect(exportCsvCell('-12')).toBe('-12')
  })

  it('ends lines with CRLF', () => {
    expect(exportCsvLine(['a', 'b'])).toBe('a,b\r\n')
  })

  it('names the file by date', () => {
    expect(userExportFileName(new Date('2026-12-02T23:00:00Z'))).toBe('people-2026-12-02.csv')
  })
})

describe('buildUserExport', () => {
  it('writes BOM, labels, then rows in the picked column order', async () => {
    const out = await buildUserExport({
      columns: parseExportColumns('email,full_name,role,account_type,status,created'),
      includeSuspended: true
    })
    const lines = out.csv.split('\r\n')
    expect(lines[0]).toBe('﻿Email,Full name,Role,Account type,Status,Created (UTC)')
    expect(lines[1]).toBe(
      'ana@x.test,"Ana Diaz, Jr.",Workflow Creator,Person,Active,2026-01-02 03:04'
    )
    expect(lines[2]).toBe(`bot@x.test,"'=HYPERLINK(""http://evil"") Bot",,Integration,Suspended,`)
    expect(lines[3]).toBe('')
    expect(out.rows).toBe(2)
    expect(out.truncated).toBe(false)
  })

  it('reads each extra once per page: manager, teams, permissions, sign-ins', async () => {
    const out = await buildUserExport({
      columns: parseExportColumns(
        'first_name,manager,manager_email,teams,permissions_on,permissions_off,last_sign_in'
      )
    })
    const lines = out.csv.split('\r\n')
    expect(lines[1]).toBe(
      'Ana,Mo Boss,mo@x.test,Approvers; Zone East,Create PUB Request,core.ai.ask,2026-11-30 14:05'
    )
    expect(state.ran.filter((q) => q.sql.includes('[nivaro_user_group_members]'))).toHaveLength(1)
    expect(state.ran.filter((q) => q.sql.includes('[nivaro_permission_grants]'))).toHaveLength(1)
    const signins = state.ran.find((q) => q.sql.includes('[nivaro_login_events]'))
    expect(signins?.bindings).toContain('masquerade')
  })

  it('applies the list filters: people only, search, admin filter, suspended hidden', async () => {
    await buildUserExport({
      columns: parseExportColumns('email'),
      peopleOnly: true,
      search: 'ana',
      filter: { status: { _eq: 'active' }, static_token: { _eq: 'x' } }
    })
    const page = state.ran.find((q) => q.sql.includes('from [nivaro_users]'))
    expect(page?.sql).toContain('[account_kind] is null')
    expect(page?.sql).toMatch(/\[is_redacted\] = @p\d/)
    expect(page?.sql).toMatch(/\[status\] != @p\d/)
    expect(page?.sql).toMatch(/\[status\] = @p\d/)
    expect(page?.bindings).toContain('active')
    // A credential column is never filterable, even when asked for.
    expect(page?.sql).not.toContain('static_token')
  })

  it('selects only the columns the picked keys read', async () => {
    await buildUserExport({ columns: parseExportColumns('full_name,two_step') })
    const page = state.ran.find((q) => q.sql.includes('from [nivaro_users]'))
    expect(page?.sql).toMatch(
      /^select top \(@p0\) \[id\], \[first_name\], \[last_name\], \[totp_enabled\] from \[nivaro_users\]/
    )
  })

  it('pages through every row past 1,000 and stops at the export limit', async () => {
    state.users = Array.from({ length: 2300 }, (_, i) => ({ id: `p${i}`, email: `p${i}@x.test` }))
    const all = await buildUserExport({ columns: parseExportColumns('email') })
    expect(all.rows).toBe(2300)
    expect(all.csv.split('\r\n')).toHaveLength(2302)
    const capped = await buildUserExport({ columns: parseExportColumns('email'), maxRows: 1500 })
    expect(capped.rows).toBe(1500)
    expect(capped.truncated).toBe(true)
  })

  it('says truncated when the limit ends mid-page (probe right after the last row written)', async () => {
    state.users = Array.from({ length: 1700 }, (_, i) => ({ id: `p${i}`, email: `p${i}@x.test` }))
    const capped = await buildUserExport({ columns: parseExportColumns('email'), maxRows: 1500 })
    expect(capped.rows).toBe(1500)
    expect(capped.truncated).toBe(true)
    const pages = state.ran.filter((q) => q.sql.includes('from [nivaro_users]'))
    // page 0..999, page 1000..1499 (500 rows), then the probe at 1500 — never at 2000.
    const probe = pages[pages.length - 1]
    expect(probe.sql).toMatch(/^select \[id\] from/)
    expect(probe.bindings.slice(-2)).toEqual([1500, 1])
    const exact = await buildUserExport({ columns: parseExportColumns('email'), maxRows: 1700 })
    expect(exact.rows).toBe(1700)
    expect(exact.truncated).toBe(false)
  })

  it('names the partner organisation a person belongs to, once per page', async () => {
    state.users.push({ id: 'u3', first_name: 'Cy', email: 'cy@x.test' })
    const out = await buildUserExport({
      columns: parseExportColumns('first_name,partner_organisation')
    })
    const lines = out.csv.split('\r\n')
    expect(lines[0]).toBe('\ufeffFirst name,Partner organisation')
    expect(lines[1]).toBe('Ana,Acme Supply (organisation admin)')
    expect(lines[2]).toBe(`"'=HYPERLINK(""http://evil"")",`)
    expect(lines[3]).toBe('Cy,"Borealis (pending, organisation disabled)"')
    expect(state.ran.filter((q) => q.sql.includes('[nivaro_partner_members]'))).toHaveLength(1)
  })

  it('leaves the partner organisation blank on an install without partner tables', async () => {
    state.missing = new Set(['nivaro_partner_orgs'])
    const out = await buildUserExport({
      columns: parseExportColumns('first_name,partner_organisation')
    })
    expect(out.csv.split('\r\n')[1]).toBe('Ana,')
    expect(state.ran.some((q) => q.sql.includes('[nivaro_partner_members]'))).toBe(false)
  })

  it('leaves an extra blank only when its table does not exist', async () => {
    state.missing = new Set(['nivaro_login_events'])
    const out = await buildUserExport({ columns: parseExportColumns('first_name,last_sign_in') })
    expect(out.csv.split('\r\n')[1]).toBe('Ana,')
    expect(state.ran.some((q) => q.sql.includes('[nivaro_login_events]'))).toBe(false)
  })

  it('fails the export when an extra read fails (never a blank column in a "complete" file)', async () => {
    state.failGrants = true
    await expect(
      buildUserExport({ columns: parseExportColumns('email,permissions_on') })
    ).rejects.toThrow(/Lock request/)
  })
})
