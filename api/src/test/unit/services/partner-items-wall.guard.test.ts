import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Partner workspaces (docs/superpowers/specs/2026-12-04-partner-workspaces-design.md): every
// items-service query a row filter narrows is narrowed by the partner wall too. A new read or
// write site that applies the caller's row filter but forgets the wall would hand a partner
// another organisation's rows; this guard reads services/items.ts and fails on that shape.

const SOURCE = readFileSync(new URL('../../../services/items.ts', import.meta.url), 'utf8')

/** Top-level function bodies by name: from one declaration to the next. */
function functionBodies(src: string): Map<string, string> {
  const re = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm
  const starts: Array<{ name: string; at: number }> = []
  for (let m = re.exec(src); m; m = re.exec(src)) starts.push({ name: m[1], at: m.index })
  const out = new Map<string, string>()
  starts.forEach((s, i) => {
    out.set(s.name, src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length))
  })
  return out
}

const count = (body: string, needle: RegExp) => (body.match(needle) ?? []).length
const ROW_FILTER = /\bapplyRowFilter\(/g
const WALL = /\bapplyPartnerWall\(/g

const bodies = functionBodies(SOURCE)
const body = (name: string) => {
  const b = bodies.get(name)
  if (!b) throw new Error(`items.ts has no function ${name}`)
  return b
}

describe('items.ts applies the partner wall wherever it applies a row filter', () => {
  it('every function that applies a row filter applies the wall as often', () => {
    const offenders: string[] = []
    let sites = 0
    for (const [name, b] of bodies) {
      const filters = count(b, ROW_FILTER)
      if (filters === 0) continue
      sites += filters
      const walls = count(b, WALL)
      if (walls !== filters) offenders.push(`${name}: ${filters} row filter(s), ${walls} wall(s)`)
    }
    // The map at aacaf7e8f: expandRelations 1, assertWritableRow 1, readItems 2, readOne 1,
    // canUpdateItem 1, updateOne 3, deleteOne 2. Fewer means the parse broke, not that a site went.
    expect(sites).toBeGreaterThanOrEqual(11)
    expect(offenders).toEqual([])
  })

  it('the named sites each carry their wall', () => {
    for (const [name, n] of [
      ['expandRelations', 1],
      ['assertWritableRow', 1],
      ['readItems', 2],
      ['readOne', 1],
      ['canUpdateItem', 1],
      ['updateOne', 3],
      ['deleteOne', 2]
    ] as const)
      expect(count(body(name), WALL), name).toBeGreaterThanOrEqual(n)
  })

  it('aggregates are refused a partner caller', () => {
    expect(body('aggregateItems')).toMatch(/PartnerRefusal\('NOT_ALLOWED'\)/)
  })

  it('list and single reads judge the query against the field view', () => {
    expect(body('readItems')).toMatch(/\bassertPartnerQueryFields\(/)
    expect(body('readItems')).toMatch(/\bpartnerReadableFields\(/)
    expect(body('readOne')).toMatch(/\bassertPartnerQueryFields\(/)
    expect(body('readOne')).toMatch(/\bpartnerReadableFields\(/)
  })

  it('creates go through partnerCreateValues; updates through assertPartnerWriteKeys', () => {
    expect(body('createOne')).toMatch(/\bpartnerCreateValues\(/)
    expect(body('updateOne')).toMatch(/\bassertPartnerWriteKeys\(/)
  })

  it('the wall is resolved once per request (partnerWallOf memoised by the request)', () => {
    expect(SOURCE).toMatch(/\bpartnerWallOf\(\s*user\s*,\s*req\s*\)/)
  })

  it('applyWorkspaceScope says partner routes pass no workspace', () => {
    const doc = SOURCE.slice(0, SOURCE.indexOf('export async function applyWorkspaceScope('))
    expect(doc.slice(-1500)).toMatch(/partner/i)
  })
})
