import { describe, expect, it } from 'vitest'
import {
  applyKeepSet,
  captureKeepSet,
  pgPredicate,
  qcol,
  qtable,
  type SqlRunner,
  wherePredicate
} from '../../../services/env-refresh/keep-set.js'
import { CORE_KEEPS, KEPT_ACCOUNTS_WHERE } from '../../../services/env-refresh/registry.js'
import { runSafetyPass } from '../../../services/env-refresh/safety.js'

// hubx neon (ruling R3): the keep set and the safety pass speak Postgres on a runner marked
// `dialect: 'pg'` (the Hub's instant refresh on Neon); the SQL Server text stays byte-identical.

/** A fake Postgres database: a few tables with columns, rows and a serial id. */
function pgFake(tables: Record<string, { cols: string[]; rows: Array<Record<string, unknown>> }>) {
  const sql: string[] = []
  const runner: SqlRunner = {
    dialect: 'pg',
    async raw(text, bindings = []) {
      sql.push(text)
      if (text.includes('information_schema.columns') && text.includes('is_identity'))
        return tables[String(bindings[0])]?.cols.includes('id') ? [{ name: 'id' }] : []
      if (text.includes('information_schema.columns'))
        return (tables[String(bindings[0])]?.cols ?? []).map((name) => ({ name }))
      const m = /FROM "([a-z_]+)"/.exec(text)
      if (text.startsWith('SELECT') && m) return tables[m[1]]?.rows ?? []
      return []
    }
  }
  return { runner, sql }
}

describe('keep set names', () => {
  it('quotes for Postgres and keeps SQL Server as it was', () => {
    expect(qcol('mail_from')).toBe('[mail_from]')
    expect(qtable('EFP_Staging', 'nivaro_settings')).toBe('[EFP_Staging].dbo.[nivaro_settings]')
    expect(qcol('mail_from', 'pg')).toBe('"mail_from"')
    // The pg connection is opened ON the database: its name is never in the SQL.
    expect(qtable('shop-db', 'nivaro_settings', 'pg')).toBe('"nivaro_settings"')
    expect(() => qcol('x; drop', 'pg')).toThrow()
  })

  it('translates every core predicate the Hub runs (and only those forms)', () => {
    const where = CORE_KEEPS.filter((e) => e.where).map((e) => e.where as string)
    expect(where.length).toBeGreaterThan(0)
    for (const w of where) {
      const pg = wherePredicate(w, 'shop', 'pg')
      expect(pg).not.toMatch(/\[|\]|\{\{db\}\}|\bTOP\b| LIKE /)
    }
    expect(pgPredicate(KEPT_ACCOUNTS_WHERE)).toContain(`"email" ILIKE '%.test'`)
    expect(
      pgPredicate(
        '[run] IN (SELECT TOP 1 [id] FROM {{db}}.[nivaro_quality_runs] ORDER BY [captured_at] DESC)'
      )
    ).toBe('"run" IN (SELECT "id" FROM "nivaro_quality_runs" ORDER BY "captured_at" DESC LIMIT 1)')
    expect(wherePredicate('[x] = 1', 'DB')).toBe('[x] = 1')
  })
})

describe('keep set on Postgres', () => {
  it('captures and puts back with plain inserts and moves the serial past the ids', async () => {
    const db = pgFake({
      nivaro_webhooks: {
        cols: ['id', 'name', 'url', 'enabled'],
        rows: [{ id: 7, name: 'erp', url: 'https://stg.example/hook', enabled: true }]
      }
    })
    const saved = await captureKeepSet(db.runner, {
      entries: [
        {
          source: 'core',
          id: 'core:webhooks',
          label: 'Webhooks',
          reason: 'r',
          table: 'nivaro_webhooks',
          kind: 'table'
        } as any
      ],
      direction: 'production-to-staging',
      sourceDb: 'shop',
      targetDb: 'shop'
    })
    expect(saved.entries[0]).toMatchObject({ identity: 'id', total: 1 })
    db.sql.length = 0
    const [r] = await applyKeepSet(db.runner, saved, 'shop')
    expect(r).toMatchObject({ written: 1, errors: [] })
    expect(db.sql).toContain('DELETE FROM "nivaro_webhooks"')
    const insert = db.sql.find((s) => s.startsWith('INSERT'))
    expect(insert).toBe(
      'INSERT INTO "nivaro_webhooks" ("id", "name", "url", "enabled") VALUES (?, ?, ?, ?);'
    )
    expect(db.sql.some((s) => s.includes('IDENTITY_INSERT'))).toBe(false)
    expect(db.sql.some((s) => s.includes('setval(pg_get_serial_sequence'))).toBe(true)
  })

  it('the safety pass reads and writes Postgres (no brackets, no ISNULL, flags as quoted literals)', async () => {
    const db = pgFake({
      nivaro_settings: { cols: ['mail_test_mode', 'sms_test_mode'], rows: [{ n: 1 }] },
      nivaro_webhooks: { cols: ['id', 'name', 'enabled'], rows: [{ id: 3, name: 'new' }] },
      nivaro_sessions: { cols: ['sid'], rows: [{ n: 2 }] }
    })
    const actions = await runSafetyPass(db.runner, {
      readDb: 'shop',
      writeDb: 'shop',
      instanceKey: null,
      saved: null,
      dry: false
    })
    expect(actions.find((a) => a.id === 'webhooks')?.count).toBe(1)
    const all = db.sql.join('\n')
    expect(all).not.toMatch(/\[|ISNULL|\bTOP\b/)
    expect(all).toContain(`COALESCE("mail_test_mode", '0') = '0'`)
    expect(all).toContain(
      `UPDATE "nivaro_settings" SET "mail_test_mode" = '1', "sms_test_mode" = '1'`
    )
    expect(all).toContain(`UPDATE "nivaro_webhooks" SET "enabled" = '0' WHERE "id" = ?`)
  })
})
