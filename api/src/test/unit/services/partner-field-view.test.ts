import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  PartnerCaller,
  PartnerCollectionView,
  PartnerMay,
  PartnerWall
} from '../../../services/partner/types.js'

// The partner field view (services/partner/field-view.ts): a partner reads, filters, sorts and
// writes only the fields the workspace's view of a collection lists. Anything else is refused
// with one fixed code and a message that names no field (no hidden-field oracle).

const state = vi.hoisted(() => ({
  wall: { kind: 'internal' } as unknown,
  views: new Map<string, unknown>(),
  mays: new Map<string, unknown>(),
  parents: new Map<string, string | null>(),
  viewThrows: false,
  relations: [] as Array<Record<string, unknown>>,
  fields: [] as Array<Record<string, unknown>>,
  metaThrows: false
}))

vi.mock('../../../services/collections.js', () => ({
  getRelations: vi.fn(async (collection: string) => {
    if (state.metaThrows) throw new Error('SQLSTATE 08001 relations table x')
    return state.relations.filter(
      (r) => r.many_collection === collection || r.one_collection === collection
    )
  }),
  getFields: vi.fn(async (collection: string) => {
    if (state.metaThrows) throw new Error('busy')
    return state.fields.filter((f) => f.collection === collection)
  })
}))

vi.mock('../../../services/partner/wall.js', () => ({
  partnerWallOf: vi.fn(async () => state.wall as PartnerWall),
  partnerMayOn: vi.fn(
    async (_c: PartnerCaller, collection: string, id: string | number) =>
      (state.mays.get(`${collection}:${id}`) as PartnerMay | undefined) ?? null
  ),
  partnerParentCollection: vi.fn(
    async (view: PartnerCollectionView) => state.parents.get(view.collection) ?? null
  )
}))

vi.mock('../../../services/partner/config.js', () => ({
  partnerViewFor: vi.fn(async (_ws: string, collection: string) => {
    if (state.viewThrows) throw new Error('busy')
    return state.views.get(collection) ?? null
  })
}))

const fv = await import('../../../services/partner/field-view.js')
const { PartnerRefusal } = await import('../../../services/partner/errors.js')

const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
const CALLER_A: PartnerCaller = {
  userId: 'user-a',
  orgId: 'a0000000-0000-4000-8000-00000000000a',
  orgItemId: 'sup-a',
  workspaceId: WS,
  isOrgAdmin: false
}

const QUOTES: PartnerCollectionView = {
  workspaceId: WS,
  collection: 'quotes',
  readable: ['title', 'price', 'status', 'supplier'],
  writable: ['price'],
  filterable: ['title', 'status'],
  mayCreate: false,
  shareField: 'supplier',
  shareFieldMay: 'read',
  ownerField: null,
  parentField: null,
  transitions: [],
  formLayout: null
}

const REPLIES: PartnerCollectionView = {
  workspaceId: WS,
  collection: 'replies',
  readable: ['body', 'quote', 'owner_supplier'],
  writable: ['body', 'quote'],
  filterable: ['quote'],
  mayCreate: true,
  shareField: null,
  shareFieldMay: 'read',
  ownerField: 'owner_supplier',
  parentField: 'quote',
  transitions: [],
  formLayout: null
}

/** The refusal code `fn` throws (and that its message names no field). */
async function refusal(fn: () => unknown): Promise<string> {
  try {
    await fn()
  } catch (err) {
    expect(err).toBeInstanceOf(PartnerRefusal)
    const e = err as InstanceType<typeof PartnerRefusal>
    for (const name of ['secret', 'supplier', 'owner_supplier', 'title', 'internal_notes'])
      expect(e.message).not.toContain(name)
    return e.code
  }
  throw new Error('expected a refusal')
}

beforeEach(() => {
  state.wall = { kind: 'partner', caller: CALLER_A }
  state.views.clear()
  state.views.set('quotes', QUOTES)
  state.views.set('replies', REPLIES)
  state.mays.clear()
  state.parents.clear()
  state.parents.set('replies', 'quotes')
  state.viewThrows = false
  state.metaThrows = false
  state.relations = [
    { many_collection: 'quotes', many_field: 'supplier', one_collection: 'suppliers' },
    { many_collection: 'quotes', many_field: 'linked_quote', one_collection: 'quotes' },
    { many_collection: 'quotes', many_field: 'contact', one_collection: 'contacts' },
    {
      many_collection: 'quotes',
      many_field: 'subject',
      one_collection: null,
      one_collection_field: 'subject_collection',
      one_allowed_collections: ['quotes', 'replies']
    },
    // replies.quote is the M2O; quotes.replies is its O2M alias.
    {
      many_collection: 'replies',
      many_field: 'quote',
      one_collection: 'quotes',
      one_field: 'replies'
    },
    // quote_tags: an M2M through a junction, alias `tags` on quotes.
    {
      many_collection: 'quote_tags',
      many_field: 'quotes_id',
      one_collection: 'quotes',
      one_field: 'tags',
      junction_field: 'tags_id'
    }
  ]
  state.fields = [
    { collection: 'quotes', field: 'price', type: 'decimal', special: null },
    { collection: 'quotes', field: 'notes_group', type: 'alias', special: ['alias', 'no-data'] },
    { collection: 'quotes', field: 'files', type: 'alias', special: ['files'] }
  ]
})

describe('partnerFieldViewOf', () => {
  it('internal caller = null (no view applies)', async () => {
    state.wall = { kind: 'internal' }
    expect(await fv.partnerFieldViewOf({ id: 'staff' }, 'quotes')).toBeNull()
  })

  it('denied caller, no view, or a failed read = deny', async () => {
    state.wall = { kind: 'deny' }
    expect(await fv.partnerFieldViewOf({ id: 'x' }, 'quotes')).toBe('deny')
    state.wall = { kind: 'partner', caller: CALLER_A }
    expect(await fv.partnerFieldViewOf({ id: 'user-a' }, 'notes')).toBe('deny')
    state.viewThrows = true
    expect(await fv.partnerFieldViewOf({ id: 'user-a' }, 'quotes')).toBe('deny')
  })

  it('a partner gets the view', async () => {
    expect(await fv.partnerFieldViewOf({ id: 'user-a' }, 'quotes')).toBe(QUOTES)
  })
})

describe('partnerReadableFields', () => {
  it('readable plus id', () => {
    expect(fv.partnerReadableFields(QUOTES).sort()).toEqual(
      ['id', 'title', 'price', 'status', 'supplier'].sort()
    )
  })
})

describe('assertPartnerWriteKeys', () => {
  it('writable keys pass', () => {
    expect(() => fv.assertPartnerWriteKeys(QUOTES, ['price'])).not.toThrow()
  })

  it('owner and parent fields are always refused, even when listed writable', async () => {
    // REPLIES lists `quote` (its parent field) as writable: still refused on a write.
    expect(await refusal(() => fv.assertPartnerWriteKeys(REPLIES, ['quote']))).toBe('NOT_ALLOWED')
    const loose = { ...REPLIES, writable: ['body', 'quote', 'owner_supplier'] }
    expect(await refusal(() => fv.assertPartnerWriteKeys(loose, ['owner_supplier']))).toBe(
      'NOT_ALLOWED'
    )
    // Config-driven, not a fixed list: another view's owner / parent names are the locked ones.
    const other = {
      ...REPLIES,
      writable: ['body', 'org', 'parent', 'quote', 'owner_supplier'],
      ownerField: 'org',
      parentField: 'parent'
    }
    expect(await refusal(() => fv.assertPartnerWriteKeys(other, ['org']))).toBe('NOT_ALLOWED')
    expect(await refusal(() => fv.assertPartnerWriteKeys(other, ['parent']))).toBe('NOT_ALLOWED')
    expect(() =>
      fv.assertPartnerWriteKeys(other, ['quote', 'owner_supplier', 'body'])
    ).not.toThrow()
    const mixed = { ...other, writable: [...other.writable, 'Org'] }
    expect(await refusal(() => fv.assertPartnerWriteKeys(mixed, ['Org']))).toBe('NOT_ALLOWED')
    expect(() => fv.assertPartnerWriteKeys(REPLIES, ['body'])).not.toThrow()
  })

  it('a key outside writable = NOT_ALLOWED, message names no field', async () => {
    expect(await refusal(() => fv.assertPartnerWriteKeys(QUOTES, ['price', 'secret']))).toBe(
      'NOT_ALLOWED'
    )
    expect(await refusal(() => fv.assertPartnerWriteKeys(QUOTES, ['title']))).toBe('NOT_ALLOWED')
  })
})

describe('assertPartnerQueryFields', () => {
  const ok = (q: Parameters<typeof fv.assertPartnerQueryFields>[1]) =>
    expect(() => fv.assertPartnerQueryFields(QUOTES, q)).not.toThrow()
  const bad = (q: Parameters<typeof fv.assertPartnerQueryFields>[1]) =>
    refusal(() => fv.assertPartnerQueryFields(QUOTES, q))

  it('filterable filters, sorts and readable fields pass', () => {
    ok({})
    ok({ filter: { title: { _eq: 'x' } } })
    ok({ filter: JSON.stringify({ _and: [{ status: { _in: ['a', 'b'] } }, { id: { _eq: 1 } }] }) })
    ok({ sort: '-title,status' })
    ok({ sort: ['title', '-id'] })
    ok({ fields: 'id,title,price' })
    ok({ fields: ['title', 'supplier'] })
  })

  it('a filter on a field outside filterable = INVALID', async () => {
    expect(await bad({ filter: { price: { _gt: 1 } } })).toBe('INVALID')
    expect(await bad({ filter: { secret: { _eq: 'x' } } })).toBe('INVALID')
  })

  it('a hidden field inside _or / _and = INVALID', async () => {
    expect(await bad({ filter: { _or: [{ title: { _eq: 1 } }, { secret: { _eq: 2 } }] } })).toBe(
      'INVALID'
    )
    expect(
      await bad({
        filter: { _and: [{ _or: [{ title: { _eq: 1 } }, { secret: { _null: true } }] }] }
      })
    ).toBe('INVALID')
  })

  it('a dotted or nested relational path = INVALID', async () => {
    expect(await bad({ filter: { 'supplier.name': { _eq: 'x' } } })).toBe('INVALID')
    expect(await bad({ filter: { title: { name: { _eq: 'x' } } } })).toBe('INVALID')
    expect(await bad({ filter: { title: { _some: { name: { _eq: 'x' } } } } })).toBe('INVALID')
    expect(await bad({ sort: 'supplier.name' })).toBe('INVALID')
  })

  it('a filter that is not an object, or unparseable = INVALID', async () => {
    expect(await bad({ filter: '{nope' })).toBe('INVALID')
    expect(await bad({ filter: [1, 2] })).toBe('INVALID')
    expect(await bad({ filter: { _not: { title: { _eq: 1 } } } })).toBe('INVALID')
  })

  it('a sort on a field outside filterable = INVALID', async () => {
    expect(await bad({ sort: '-price' })).toBe('INVALID')
    expect(await bad({ sort: ['secret'] })).toBe('INVALID')
  })

  it('aggregate, groupBy, search and deep = INVALID', async () => {
    expect(await bad({ aggregate: { count: '*' } })).toBe('INVALID')
    expect(await bad({ groupBy: ['status'] })).toBe('INVALID')
    expect(await bad({ search: 'acme' })).toBe('INVALID')
    expect(await bad({ deep: { supplier: { _limit: 1 } } })).toBe('INVALID')
  })

  it('fields with *, dots or outside readable = INVALID', async () => {
    expect(await bad({ fields: '*' })).toBe('INVALID')
    expect(await bad({ fields: ['title', '*'] })).toBe('INVALID')
    expect(await bad({ fields: 'supplier.*' })).toBe('INVALID')
    expect(await bad({ fields: 'supplier.name' })).toBe('INVALID')
    expect(await bad({ fields: 'title,secret' })).toBe('INVALID')
  })
})

describe('assertPartnerQuery: no probes through link fields', () => {
  const LINKS: PartnerCollectionView = {
    ...QUOTES,
    readable: ['title', 'supplier', 'contact', 'linked_quote', 'subject'],
    filterable: ['title', 'supplier', 'contact', 'linked_quote', 'subject']
  }
  const run = (q: Parameters<typeof fv.assertPartnerQuery>[1]) => fv.assertPartnerQuery(LINKS, q)

  it('the share field: no filter, no sort (it would say which rows name another organisation)', async () => {
    expect(await refusal(() => run({ filter: { supplier: { _eq: 'sup-b' } } }))).toBe('INVALID')
    expect(await refusal(() => run({ filter: { _or: [{ SUPPLIER: { _null: true } }] } }))).toBe(
      'INVALID'
    )
    expect(await refusal(() => run({ sort: '-supplier' }))).toBe('INVALID')
  })

  it('an M2O whose target has no view in the workspace (or a many-to-any) is refused', async () => {
    expect(await refusal(() => run({ filter: { contact: { _eq: 7 } } }))).toBe('INVALID')
    expect(await refusal(() => run({ sort: 'contact' }))).toBe('INVALID')
    expect(await refusal(() => run({ filter: { subject: { _eq: 1 } } }))).toBe('INVALID')
  })

  it('an M2O to a collection with a view, plain fields and id still pass', async () => {
    await expect(
      run({ filter: { linked_quote: { _eq: 3 } }, sort: 'linked_quote' })
    ).resolves.toBeUndefined()
    await expect(
      run({ filter: { title: { _eq: 'x' }, id: { _eq: 1 } }, sort: '-title' })
    ).resolves.toBeUndefined()
    // Reading the link (fields) stays allowed: its value is nulled when the target is hidden.
    await expect(run({ fields: 'title,contact,supplier' })).resolves.toBeUndefined()
  })

  it('metadata that cannot be read refuses (fail closed)', async () => {
    state.metaThrows = true
    expect(await refusal(() => run({ filter: { linked_quote: { _eq: 3 } } }))).toBe('BUSY')
  })
})

describe('partnerCreateValues', () => {
  it('mayCreate false = NOT_ALLOWED', async () => {
    expect(await refusal(() => fv.partnerCreateValues(CALLER_A, QUOTES, { price: 1 }))).toBe(
      'NOT_ALLOWED'
    )
  })

  it("sets the owner field to the caller's org over a body value naming org B", async () => {
    state.mays.set('quotes:1', 'reply')
    const out = await fv.partnerCreateValues(CALLER_A, REPLIES, {
      body: 'hello',
      quote: 1,
      owner_supplier: 'sup-b'
    })
    expect(out).toEqual({ body: 'hello', quote: 1, owner_supplier: 'sup-a' })
  })

  it('an edit share on the parent is enough', async () => {
    state.mays.set('quotes:1', 'edit')
    const out = await fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: 1 })
    expect(out.owner_supplier).toBe('sup-a')
  })

  it('a parent shared read only = NOT_FOUND', async () => {
    state.mays.set('quotes:1', 'read')
    expect(
      await refusal(() => fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: 1 }))
    ).toBe('NOT_FOUND')
  })

  it('a parent not shared, or missing = NOT_FOUND', async () => {
    expect(
      await refusal(() => fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: 2 }))
    ).toBe('NOT_FOUND')
    expect(await refusal(() => fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x' }))).toBe(
      'NOT_FOUND'
    )
    expect(
      await refusal(() =>
        fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: { id: 1 } })
      )
    ).toBe('NOT_FOUND')
  })

  it('a parent collection that cannot be told = NOT_FOUND', async () => {
    state.mays.set('quotes:1', 'edit')
    state.parents.set('replies', null)
    expect(
      await refusal(() => fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: 1 }))
    ).toBe('NOT_FOUND')
  })

  it('a body key outside writable = NOT_ALLOWED', async () => {
    state.mays.set('quotes:1', 'edit')
    expect(
      await refusal(() =>
        fv.partnerCreateValues(CALLER_A, REPLIES, { body: 'x', quote: 1, secret: 'y' })
      )
    ).toBe('NOT_ALLOWED')
  })
})

describe('assertPartnerWriteValues', () => {
  const W = (data: Record<string, unknown>, view: PartnerCollectionView = QUOTES) =>
    fv.assertPartnerWriteValues(CALLER_A, view, data)

  it('scalars on plain fields pass', async () => {
    await expect(W({ price: 12.5 })).resolves.toBeUndefined()
    await expect(W({ price: null })).resolves.toBeUndefined()
    await expect(W({ price: '12' })).resolves.toBeUndefined()
    await expect(W({ body: 'x' }, REPLIES)).resolves.toBeUndefined()
    await expect(W({})).resolves.toBeUndefined()
  })

  it('a nested object or array (a nested relational write) = INVALID', async () => {
    expect(await refusal(() => W({ linked_quote: { create: [{ title: 'x' }] } }))).toBe('INVALID')
    expect(await refusal(() => W({ linked_quote: { update: { id: 2 } } }))).toBe('INVALID')
    expect(await refusal(() => W({ price: [1, 2] }))).toBe('INVALID')
    expect(await refusal(() => W({ price: Number.NaN }))).toBe('INVALID')
    expect(await refusal(() => W({ tags: [{ tags_id: 1 }] }))).toBe('INVALID')
  })

  it('the sharing field is never writable, in any letter case', async () => {
    expect(await refusal(() => W({ supplier: 'sup-b' }))).toBe('NOT_ALLOWED')
    expect(await refusal(() => W({ SUPPLIER: null }))).toBe('NOT_ALLOWED')
  })

  it('an alias / O2M / M2M / M2A field = NOT_ALLOWED', async () => {
    expect(await refusal(() => W({ replies: 5 }))).toBe('NOT_ALLOWED')
    expect(await refusal(() => W({ tags: 5 }))).toBe('NOT_ALLOWED')
    expect(await refusal(() => W({ subject: 1 }))).toBe('NOT_ALLOWED')
    expect(await refusal(() => W({ notes_group: 'x' }))).toBe('NOT_ALLOWED')
    expect(await refusal(() => W({ files: 'f1' }))).toBe('NOT_ALLOWED')
  })

  it('an M2O to a row the organisation cannot see = NOT_FOUND; a visible row passes', async () => {
    state.mays.set('quotes:3', 'read')
    await expect(W({ linked_quote: 3 })).resolves.toBeUndefined()
    await expect(W({ linked_quote: null })).resolves.toBeUndefined()
    expect(await refusal(() => W({ linked_quote: 2 }))).toBe('NOT_FOUND')
    expect(await refusal(() => W({ linked_quote: true }))).toBe('INVALID')
  })

  it('an M2O whose target collection has no view in the workspace = NOT_FOUND', async () => {
    state.mays.set('contacts:9', 'edit')
    expect(await refusal(() => W({ contact: 9 }))).toBe('NOT_FOUND')
  })

  it('an m2o-marked field (special or interface) with no plain M2O relation row = NOT_ALLOWED (fail closed)', async () => {
    // A writable column that looks like a link but whose relation row is missing (dropped,
    // renamed, never created): the target-visibility check cannot run, so the write is refused.
    const view = { ...QUOTES, readable: [...QUOTES.readable, 'buyer', 'owner_ref', 'lead'] }
    view.writable = [...view.writable, 'buyer', 'owner_ref', 'lead']
    state.fields.push(
      { collection: 'quotes', field: 'buyer', type: 'uuid', special: ['m2o'], interface: null },
      {
        collection: 'quotes',
        field: 'owner_ref',
        type: 'integer',
        special: null,
        interface: 'select-dropdown-m2o'
      },
      { collection: 'quotes', field: 'lead', type: 'integer', special: ['M2O'], interface: 'input' }
    )
    state.mays.set('suppliers:sup-b', 'edit')
    for (const k of ['buyer', 'owner_ref', 'lead']) {
      expect(await refusal(() => W({ [k]: 'sup-b' }, view)), k).toBe('NOT_ALLOWED')
      expect(await refusal(() => W({ [k]: null }, view)), `${k} null`).toBe('NOT_ALLOWED')
    }
    // A plain scalar column with no relation marker still passes.
    await expect(W({ price: 3 })).resolves.toBeUndefined()
  })

  it('a failed metadata or view read = BUSY', async () => {
    state.metaThrows = true
    expect(await refusal(() => W({ price: 1 }))).toBe('BUSY')
    state.metaThrows = false
    state.viewThrows = true
    expect(await refusal(() => W({ linked_quote: 3 }))).toBe('BUSY')
  })
})
