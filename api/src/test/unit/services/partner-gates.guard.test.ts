import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The partner wall at every gate outside the items service (partner workspaces, task 8): each
// gate asks the wall in its own source, so a refactor that drops the call fails here before a
// partner caller can reach another organisation's records through it.

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '../../..')

/** The file's code with comments removed (a mention in a comment proves nothing). */
function code(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** The body of `export (async )?function name(` up to the next top-level function. */
function fnBody(rel: string, name: string): string {
  const src = code(rel)
  const at = src.search(new RegExp(`export (async )?function ${name}\\b`))
  expect(at, `${rel}: ${name} not found`).toBeGreaterThanOrEqual(0)
  const rest = src.slice(at + 1)
  const next = rest.search(/\n(export |async function |function )/)
  return next < 0 ? rest : rest.slice(0, next)
}

describe('the partner wall reaches every gate', () => {
  it('compileAccessGates asks partnerWallOf', () => {
    expect(fnBody('services/record-access.ts', 'compileAccessGates')).toMatch(/partnerWallOf\(/)
  })

  it('applyAccessGates, visibleIds, countVisible and explainIds apply the partner clause', () => {
    for (const name of ['applyAccessGates', 'visibleIds', 'countVisible', 'explainIds'])
      expect(fnBody('services/record-access.ts', name), name).toMatch(/\.partner\b|applyPartner\(/)
  })

  it('searchAccessClause builds the wall with partnerWallSql', () => {
    expect(fnBody('services/search-access.ts', 'searchAccessClause')).toMatch(/partnerWallSql\(/)
  })

  it('file-access answers a partner with partnerMayReadFile', () => {
    expect(code('services/file-access.ts')).toMatch(/partnerMayReadFile\(/)
  })

  it('instance-guard, socket-access, events-stream, comments and schema-builder ask partnerWallOf', () => {
    for (const rel of [
      'services/instance-guard.ts',
      'services/socket-access.ts',
      'routes/events-stream.ts',
      'routes/comments.ts',
      'services/schema-builder.ts'
    ])
      expect(code(rel), rel).toMatch(/partnerWallOf\(/)
  })

  it('the socket gates refuse a non-internal wall', () => {
    for (const name of ['collectionJoinAllowed', 'visibleRecordIds', 'roomStillAllowed'])
      expect(fnBody('services/socket-access.ts', name), name).toMatch(/socketCallerInternal\(/)
  })

  it('the realtime tier registers the core partner account check', () => {
    expect(code('realtime-server.ts')).toMatch(/registerCorePartnerAccounts\(\)/)
  })
})
