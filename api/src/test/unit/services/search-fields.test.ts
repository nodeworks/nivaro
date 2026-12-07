import { describe, expect, it } from 'vitest'
import {
  labelSearchFieldsOf,
  narrowedSearchFields,
  narrowSearchColumns,
  parseSearchFields,
  searchGroupOf,
  withLabelSearchFields
} from '../../../services/search-fields.js'

describe('browser_config.search_fields', () => {
  it('reads the list from JSON text or an object', () => {
    expect(parseSearchFields('{"search_fields":["workflow_id","name"]}')).toEqual([
      'workflow_id',
      'name'
    ])
    expect(parseSearchFields({ search_fields: ['name', 'name', ' title '] })).toEqual([
      'name',
      'title'
    ])
  })
  it('unset, empty, malformed or unsafe names mean every column', () => {
    expect(parseSearchFields(null)).toBeNull()
    expect(parseSearchFields('{"search_fields":[]}')).toBeNull()
    expect(parseSearchFields('not json')).toBeNull()
    expect(parseSearchFields({ search_fields: 'name' })).toBeNull()
    expect(parseSearchFields({ search_fields: ['x; DROP TABLE y', '1abc'] })).toBeNull()
  })
  it('only ever narrows the searchable columns', () => {
    const all = ['workflow_id', 'name', 'description']
    expect(narrowSearchColumns(all, ['name', 'password'])).toEqual(['name'])
    expect(narrowSearchColumns(all, null)).toEqual(all)
    // Nothing configured is searchable → fall back rather than search nothing.
    expect(narrowSearchColumns(all, ['password'])).toEqual(all)
  })

  it('a hook-narrowed list never falls back to every column (strict); a plain list does', () => {
    const all = ['name', 'description']
    expect(narrowSearchColumns(all, ['nope'], { strict: true })).toEqual([])
    expect(narrowSearchColumns(all, ['name', 'nope'], { strict: true })).toEqual(['name'])
    expect(narrowSearchColumns(all, null, { strict: true })).toEqual(all)
    expect(narrowSearchColumns(all, ['nope'])).toEqual(all)
  })
})

describe('narrowedSearchFields (a before-read hook may only narrow)', () => {
  it('keeps the asked list when the hook left it alone', () => {
    const asked = ['a', 'b']
    expect(narrowedSearchFields(asked, asked)).toBe(asked)
    expect(narrowedSearchFields(asked, ['a', 'b'])).toBe(asked)
    expect(narrowedSearchFields(asked, undefined)).toBe(asked)
    expect(narrowedSearchFields(undefined, undefined)).toBeUndefined()
  })

  it('narrows, never widens', () => {
    expect(narrowedSearchFields(['a', 'b'], ['b'])).toEqual(['b'])
    expect(narrowedSearchFields(['a'], ['a', 'z'])).toEqual(['a'])
    expect(narrowedSearchFields(undefined, ['bid_number', 'name'])).toEqual(['bid_number', 'name'])
  })

  it('a list left with nothing matches nothing (a name no column has)', () => {
    const out = narrowedSearchFields(['a'], ['z']) as string[]
    expect(out).toHaveLength(1)
    expect(narrowSearchColumns(['a', 'b'], out, { strict: true })).toEqual([])
    expect(narrowedSearchFields(undefined, [])).toEqual(out)
  })
})

describe('browser_config.label_search_fields', () => {
  it('reads the list from JSON text or an object, like search_fields', () => {
    expect(labelSearchFieldsOf('{"label_search_fields":["name","project"]}')).toEqual([
      'name',
      'project'
    ])
    expect(labelSearchFieldsOf({ label_search_fields: ['name', ' name ', 'project'] })).toEqual([
      'name',
      'project'
    ])
  })
  it('is independent of search_fields', () => {
    expect(labelSearchFieldsOf({ search_fields: ['name'] })).toBeNull()
    expect(parseSearchFields({ label_search_fields: ['name'] })).toBeNull()
  })
  it('unset, empty, malformed or unsafe names mean none', () => {
    expect(labelSearchFieldsOf(null)).toBeNull()
    expect(labelSearchFieldsOf(undefined)).toBeNull()
    expect(labelSearchFieldsOf('{"label_search_fields":[]}')).toBeNull()
    expect(labelSearchFieldsOf('{oops')).toBeNull()
    expect(labelSearchFieldsOf({ label_search_fields: 'name' })).toBeNull()
    expect(labelSearchFieldsOf({ label_search_fields: ['a b', "x'--", '9lives'] })).toBeNull()
    expect(labelSearchFieldsOf({ label_search_fields: ['ok', 'x]; drop'] })).toEqual(['ok'])
  })
  it('adds only text columns of the table, after the label columns, once', () => {
    const available = new Set(['request_number', 'name', 'project', 'notes'])
    expect(
      withLabelSearchFields(['request_number'], ['name', 'password', 'project'], available)
    ).toEqual(['request_number', 'name', 'project'])
    expect(withLabelSearchFields(['name'], ['name'], ['name'])).toEqual(['name'])
    expect(withLabelSearchFields(['request_number'], null, available)).toEqual(['request_number'])
    // A template with no text field (no label columns) can still be found by the extras.
    expect(withLabelSearchFields([], ['project'], available)).toEqual(['project'])
  })
})

// Army 9 / Fable H2: grouping is opt-in per collection, by a real shared field.
describe('searchGroupOf', () => {
  it('reads search_group_by and search_detail', () => {
    expect(
      searchGroupOf('{"search_group_by":"number","search_detail":["line_item_number","amount"]}')
    ).toEqual({ by: 'number', detail: ['line_item_number', 'amount'] })
    expect(searchGroupOf(null)).toEqual({ by: null, detail: [] })
    expect(searchGroupOf({ search_group_by: 'id' })).toEqual({ by: null, detail: [] })
    expect(searchGroupOf({ search_group_by: 'a; drop' })).toEqual({ by: null, detail: [] })
  })
})

describe('hook-narrowed mark on the request (R2-M4)', () => {
  it('is per request object and off by default', async () => {
    const { hookNarrowedOn, markHookNarrowed } = await import('../../../services/search-fields.js')
    const a = {}
    const b = {}
    expect(hookNarrowedOn(a)).toBe(false)
    markHookNarrowed(a)
    expect(hookNarrowedOn(a)).toBe(true)
    expect(hookNarrowedOn(b)).toBe(false)
    expect(hookNarrowedOn(undefined)).toBe(false)
    markHookNarrowed(undefined)
  })
})
