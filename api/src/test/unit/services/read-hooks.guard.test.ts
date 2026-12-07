// Read hooks are a contract extensions build field masking and query rules on (efp-ops sealed
// bids): a one-record read fires the after-read hook like a list read, and the before-read hook
// sees the parsed query BEFORE the search clause is compiled (so a hook can narrow it). A
// refactor that moves either breaks masking silently; this pins them in the source.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'services', 'items.ts'),
  'utf8'
)

const body = (name: string) => {
  const start = SRC.indexOf(`export async function ${name}(`)
  const end = SRC.indexOf('\nexport async function ', start + 10)
  return SRC.slice(start, end < 0 ? undefined : end)
}

describe('read hooks (services/items.ts)', () => {
  it('readItems fires before-read once, with the query, before the search clause and the agg', () => {
    const b = body('readItems')
    const before = b.indexOf("hooks.trigger('before', {")
    expect(before).toBeGreaterThan(0)
    expect(b.indexOf("hooks.trigger('before'", before + 10)).toBe(-1)
    expect(b.slice(before, before + 200)).toMatch(/query: hookQuery/)
    expect(before).toBeLessThan(b.indexOf('if (search) {'))
    expect(b).toMatch(/narrowedSearchFields\(query\.search_fields, hookQuery\.search_fields\)/)
    // The hook gets a deep copy; only a hook-narrowed list is strict (R2-I3).
    expect(b).toMatch(/hookQuery = structuredClone\(query\)/)
    expect(b).toMatch(/\{ strict: hookNarrowed \}/)
    // The request is marked, so the picker typo pass (own SQL) stays out (R2-M4).
    expect(b).toMatch(/hookNarrowed = true\s+markHookNarrowed\(req\)/)
    const route = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'routes', 'items.ts'),
      'utf8'
    )
    const typo = route.indexOf('pickerTypoRead(')
    expect(route.slice(typo - 900, typo)).toMatch(/!hookNarrowedOn\(req\)/)
  })

  it('readItems after-read carries the query', () => {
    expect(body('readItems')).toMatch(
      /hooks\.trigger\('after', \{ collection, action: 'read', user, result, database: db, req, query \}\)/
    )
  })

  it("readOne fires after-read unless the read is the service's own (readOpts.internal)", () => {
    const b = body('readOne')
    const at = b.indexOf("hooks.trigger('after', {")
    expect(at).toBeGreaterThan(0)
    expect(b.slice(at - 200, at)).toMatch(/if \(item && !readOpts\?\.internal && !idOnly\) \{/)
    expect(b.slice(at, at + 300)).toMatch(/one: true/)
    // Before the partner cut, so a partner's row still ends as the view's fields.
    expect(at).toBeLessThan(b.indexOf('cutToPartnerView(partnerView, [item])'))
  })

  it('create and update answer the caller with a masked copy (answerCopy), not the stored row', () => {
    expect(body('createOne')).toMatch(/await answerCopy\(user, collection, result,/)
    expect(body('updateOne')).toMatch(/answerCopy\(user, collection, result, id, req\)/)
  })
})
