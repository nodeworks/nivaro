import knexFactory from 'knex'
import { describe, expect, it, vi } from 'vitest'

// army6 L34: "%_" in the hand-off person search listed every user — LIKE
// wildcards in the typed text were not escaped.

const seen = vi.hoisted(() => ({ sql: [] as { sql: string; bindings: unknown[] }[] }))

vi.mock('../../../db/index.js', async () => {
  const k = knexFactory({ client: 'mssql' })
  const db = (table: string) => {
    const qb = k(table) as any
    // biome-ignore lint/suspicious/noThenProperty: stands in for awaiting the query
    qb.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
      const q = qb.toSQL()
      seen.sql.push({ sql: q.sql, bindings: q.bindings })
      return Promise.resolve(/count\(/i.test(q.sql) ? [{ count: 0 }] : []).then(res, rej)
    }
    return qb
  }
  return { db: Object.assign(db, { raw: k.raw.bind(k) }) }
})

const { listUsers } = await import('../../../services/users.js')
const { registerPartnerAccountListerForTest, resetPartnerAccountsForTest } = await import(
  '../../../services/partner-accounts.js'
)

describe('listUsers search', () => {
  it('binds "%_" as literal text, never as wildcards', async () => {
    seen.sql = []
    await listUsers({ search: '%_', directory: true })
    const list = seen.sql.find((q) => !/count\(/i.test(q.sql))!
    expect(list.bindings).toContain('%[%][_]%')
    expect(list.bindings).not.toContain('%%_%')
  })

  it('still matches a plain name anywhere in a column', async () => {
    seen.sql = []
    await listUsers({ search: 'Ann Lee', directory: true })
    const list = seen.sql.find((q) => !/count\(/i.test(q.sql))!
    expect(list.bindings).toEqual(expect.arrayContaining(['%Ann%', '%Lee%']))
  })
})

describe('listUsers and partner accounts', () => {
  it('pickers and the directory leave partner accounts out; admin management listings keep them', async () => {
    resetPartnerAccountsForTest()
    registerPartnerAccountListerForTest(async () => ['p-1', 'P-2'])
    try {
      seen.sql = []
      await listUsers({ directory: true })
      const dir = seen.sql.find((q) => !/count\(/i.test(q.sql))!
      expect(dir.sql).toMatch(/\[id\] not in \(\?, \?\)/i)
      expect(dir.bindings).toEqual(expect.arrayContaining(['P-1', 'P-2']))
      // The count leaves them out too: the page total matches the rows.
      const count = seen.sql.find((q) => /count\(/i.test(q.sql))!
      expect(count.sql).toMatch(/not in/i)

      seen.sql = []
      await listUsers({ peopleOnly: true })
      expect(seen.sql.every((q) => /not in/i.test(q.sql))).toBe(true)

      // The Users page (include suspended) and the hidden-accounts view still list them.
      seen.sql = []
      await listUsers({ includeSuspended: true })
      expect(seen.sql.some((q) => /not in/i.test(q.sql))).toBe(false)
      seen.sql = []
      await listUsers({ hiddenOnly: true })
      expect(seen.sql.some((q) => /not in/i.test(q.sql))).toBe(false)
    } finally {
      resetPartnerAccountsForTest()
    }
  })

  it('binds a long partner list as one OPENJSON parameter on SQL Server', async () => {
    resetPartnerAccountsForTest()
    registerPartnerAccountListerForTest(async () => Array.from({ length: 60 }, (_, i) => `p-${i}`))
    try {
      seen.sql = []
      await listUsers({ directory: true })
      const dir = seen.sql.find((q) => !/count\(/i.test(q.sql))!
      expect(dir.sql).toMatch(/not in \(select \[value\] from openjson\(\?\)\)/i)
    } finally {
      resetPartnerAccountsForTest()
    }
  })

  it('a lister that throws never fails the picker; once it recovers the filter applies', async () => {
    resetPartnerAccountsForTest()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let fail = true
    registerPartnerAccountListerForTest(async () => {
      if (fail) throw new Error('db down')
      return ['p-1']
    })
    try {
      seen.sql = []
      await expect(listUsers({ directory: true })).resolves.toBeTruthy()
      expect(seen.sql.some((q) => /not in/i.test(q.sql))).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      fail = false
      resetPartnerAccountsForTest()
      registerPartnerAccountListerForTest(async () => ['p-1'])
      seen.sql = []
      await listUsers({ directory: true })
      expect(seen.sql.some((q) => /not in/i.test(q.sql))).toBe(true)
    } finally {
      warn.mockRestore()
      resetPartnerAccountsForTest()
    }
  })
})
