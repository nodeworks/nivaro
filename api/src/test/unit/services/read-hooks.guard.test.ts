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
  })

  it('readItems after-read carries the query', () => {
    expect(body('readItems')).toMatch(
      /hooks\.trigger\('after', \{ collection, action: 'read', user, result, database: db, req, query \}\)/
    )
  })

  it('readOne fires after-read only for an answer (readOpts.answer), with one: true', () => {
    const b = body('readOne')
    const at = b.indexOf("hooks.trigger('after', {")
    expect(at).toBeGreaterThan(0)
    expect(b.slice(at - 200, at)).toMatch(/if \(item && readOpts\?\.answer\) \{/)
    expect(b.slice(at, at + 300)).toMatch(/one: true/)
    expect(b).toMatch(/const shaped = hooked\.data\[0\]/)
    // Before the partner cut, so a partner's row still ends as the view's fields.
    expect(at).toBeLessThan(b.indexOf('cutToPartnerView(partnerView, [item])'))
  })

  it('no internal read in the items service asks for an answer read (write read-backs, previousData, revisions stay unmasked)', () => {
    expect(SRC).not.toMatch(/answer: true/)
  })

  it('the caller-facing one-record reads do: GET /items/:c/:id (and by alias), batch-read by id, GraphQL by id', () => {
    const routes = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'routes', 'items.ts'),
      'utf8'
    )
    expect(routes.match(/\{ answer: true \}/g)?.length).toBe(3)
    const gql = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        '..',
        'services',
        'schema-builder.ts'
      ),
      'utf8'
    )
    expect(gql).toMatch(
      /readOne\(ctx\.user, name, id, undefined, undefined, undefined, \{\s*answer: true/
    )
  })
})
