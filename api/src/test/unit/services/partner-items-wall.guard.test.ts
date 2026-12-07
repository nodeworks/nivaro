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
// A query narrowed by any of the caller's gates (row filter, User Scopes, write scope) is
// narrowed by the wall too. A declaration (`function applyUserScopes(`) is not a call.
const GATES = [
  /\bapplyRowFilter\(/g,
  /(?<!function )\bapplyUserScopes\(/g,
  /\bwriteScope\.apply\(/g
]
const ROW_FILTER = GATES[0]
const WALL = /\bwallOnSide\(/g

const bodies = functionBodies(SOURCE)
const body = (name: string) => {
  const b = bodies.get(name)
  if (!b) throw new Error(`items.ts has no function ${name}`)
  return b
}

describe('items.ts applies the partner wall wherever it applies a row filter', () => {
  it('every function that applies a row filter, User Scopes or a write scope applies the wall as often', () => {
    const offenders: string[] = []
    let sites = 0
    for (const [name, b] of bodies) {
      const gates = Math.max(...GATES.map((g) => count(b, g)))
      if (gates === 0) continue
      sites += count(b, ROW_FILTER)
      const walls = count(b, WALL)
      if (walls !== gates) offenders.push(`${name}: ${gates} gated queries, ${walls} wall(s)`)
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
    // The list read also refuses link probes (share field, links to hidden collections).
    expect(body('readItems')).toMatch(/\bawait assertPartnerQuery\(/)
    expect(body('readItems')).toMatch(/\bpartnerReadableFields\(/)
    expect(body('readOne')).toMatch(/\bassertPartnerQueryFields\(/)
    expect(body('readOne')).toMatch(/\bpartnerReadableFields\(/)
  })

  it('creates go through partnerCreateValues; updates through assertPartnerWriteKeys', () => {
    expect(body('createOne')).toMatch(/\bpartnerCreateValues\(/)
    expect(body('updateOne')).toMatch(/\bassertPartnerWriteKeys\(/)
    // ...and the values through assertPartnerWriteValues, after the keys.
    for (const [name, first] of [
      ['createOne', 'partnerCreateValues('],
      ['updateOne', 'assertPartnerWriteKeys(']
    ] as const) {
      const b = body(name)
      expect(b.indexOf('assertPartnerWriteValues('), name).toBeGreaterThan(b.indexOf(first))
    }
  })

  it('the wall is resolved once per request (partnerWallOf memoised by the request)', () => {
    expect(SOURCE).toMatch(/\bpartnerWallOf\(\s*user\s*,\s*req\s*\)/)
    // The local wrapper is not named like wall.ts's applyPartnerWall (which resolves again).
    expect(SOURCE).not.toMatch(/\bapplyPartnerWall\(/)
    // Nested reads take the side or the request the outer read resolved.
    expect(body('expandRelations')).toMatch(/partnerSide !== undefined \? partnerSide/)
    expect(body('readOne')).toMatch(/partnerSideOf\(user, req\)/)
    expect(body('canUpdateItem')).toMatch(/partnerSideOf\(user, req\)/)
  })

  it('a partner never upserts, never moves state or rehearses through updateOne', () => {
    expect(body('createOne')).toMatch(/partner\s*\?\s*null\s*:\s*await findUpsertTarget\(/)
    expect(body('updateOne')).toMatch(
      /if \(partner && stateAsk\) throw new PartnerRefusal\('NOT_ALLOWED'\)/
    )
    expect(body('updateOne')).toMatch(
      /opts\?\.state !== undefined \|\| dry\) throw new PartnerRefusal/
    )
  })

  it('partner rows skip inheritance and end cut to the view, after the hooks', () => {
    for (const name of ['readItems', 'readOne']) {
      const b = body(name)
      expect(b, name).toMatch(
        /if \(!partner\)\s*(?:await span\('inherited-fields'|await applyInheritedFields)/
      )
      expect(b, name).toMatch(/\bcutToPartnerView\(/)
    }
    const r = body('readItems')
    expect(r.indexOf('cutToPartnerView(')).toBeGreaterThan(r.indexOf("hooks.trigger('after'"))
    // The write answer (createOne / updateOne → answerCopy) runs the read hooks again: cut after.
    const a = body('answerCopy')
    expect(a).toMatch(/partnerSideOf\(user, req\)/)
    expect(a.indexOf('cutToPartnerView(')).toBeGreaterThan(a.indexOf("hooks.trigger('after'"))
  })

  it('applyWorkspaceScope says partner routes pass no workspace', () => {
    const doc = SOURCE.slice(0, SOURCE.indexOf('export async function applyWorkspaceScope('))
    expect(doc.slice(-1500)).toMatch(/partner/i)
  })
})
