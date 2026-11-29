import knex from 'knex'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../db/index.js', () => ({ db: () => ({}) }))

import { editRowsQuery, editRowsWithoutRowGoal } from './recently-edited.js'

const since = new Date('2026-11-20T00:00:00Z')

// GitLab efp-front-end#1355: a cached row-goal plan walked ix_nivaro_activity_timestamp for a
// person with few edits (47 s); the read runs without the row goal on SQL Server.
describe('recently edited: edit-rows statement', () => {
  it('SQL Server: the person read carries DISABLE_OPTIMIZER_ROWGOAL with every binding kept', () => {
    const q = editRowsQuery(knex({ client: 'mssql' }), true, 'U1', since, 400)
    const { bindings } = q.toSQL()
    const hinted = editRowsWithoutRowGoal(q)
    expect(hinted?.sql).toMatch(/where .*\[a\]\.\[user\] = \?/i)
    expect(hinted?.sql).toMatch(/ OPTION \(USE HINT\('DISABLE_OPTIMIZER_ROWGOAL'\)\)$/)
    expect(hinted?.bindings).toEqual([...bindings])
    expect(hinted?.bindings).toContain('U1')
  })

  it('other engines build the same read without the hint', () => {
    const sql = editRowsQuery(knex({ client: 'pg' }), false, 'U1', since, 400).toSQL().sql
    expect(sql).not.toMatch(/OPTION/i)
    expect(sql).toMatch(/order by "a"\."timestamp" desc, "a"\."id" desc/)
  })
})
