import { describe, expect, it } from 'vitest'
import { USER_CREDENTIAL_FIELDS } from '../../../services/user-credentials.js'
import { USER_EXPORT_COLUMNS, USER_EXPORT_GROUPS } from '../../../services/user-export-columns.js'

// A people CSV leaves the app: nothing that signs anyone in, proves who they are or holds their
// private settings may ever be a column. Fails on a key, label or source column that looks like one.
const FORBIDDEN =
  /password|secret|token|hash|\bkey\b|_key$|credential|avatar|preferences|external_id|entra|static/i

describe('people export columns (guard)', () => {
  it('names no credential, secret, token, hash, key, avatar or preferences column', () => {
    for (const c of USER_EXPORT_COLUMNS) {
      expect(c.key, c.key).not.toMatch(FORBIDDEN)
      expect(c.label, c.key).not.toMatch(FORBIDDEN)
      for (const col of c.cols) {
        expect(col, `${c.key} reads ${col}`).not.toMatch(FORBIDDEN)
        expect((USER_CREDENTIAL_FIELDS as readonly string[]).includes(col)).toBe(false)
      }
    }
  })

  it('reads only plain columns (no expressions, no other table by name)', () => {
    for (const c of USER_EXPORT_COLUMNS) for (const col of c.cols) expect(col).toMatch(/^[a-z_]+$/)
  })

  it('has unique keys and labels, known groups, and the five defaults', () => {
    const keys = USER_EXPORT_COLUMNS.map((c) => c.key)
    expect(new Set(keys).size).toBe(keys.length)
    const labels = USER_EXPORT_COLUMNS.map((c) => c.label)
    expect(new Set(labels).size).toBe(labels.length)
    for (const c of USER_EXPORT_COLUMNS) expect(USER_EXPORT_GROUPS).toContain(c.group)
    expect(USER_EXPORT_COLUMNS.filter((c) => c.default).map((c) => c.key)).toEqual([
      'first_name',
      'last_name',
      'email',
      'role',
      'status'
    ])
  })

  it('carries the columns the people list promised', () => {
    const keys = USER_EXPORT_COLUMNS.map((c) => c.key)
    for (const k of [
      'first_name',
      'last_name',
      'full_name',
      'email',
      'role',
      'status',
      'account_type',
      'last_sign_in',
      'created'
    ])
      expect(keys).toContain(k)
  })
})
