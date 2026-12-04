import { describe, expect, it } from 'vitest'
import { verifiedLineParent } from './comment-line-parent.js'

/** A tiny knex stand-in: relations + one line table. */
function fakeKnex(
  relations: Array<{
    many_collection: string
    one_collection: string
    many_field: string
    junction_field?: string | null
  }>,
  lines: Record<string, Record<string, unknown>>
) {
  return ((table: string) => {
    const where: Record<string, unknown> = {}
    let junctionNull = false
    const b: any = {
      where(o: Record<string, unknown>) {
        Object.assign(where, o)
        return b
      },
      whereNull() {
        junctionNull = true
        return b
      },
      async select() {
        return relations.filter(
          (r) =>
            r.many_collection === where.many_collection &&
            r.one_collection === where.one_collection &&
            (!junctionNull || r.junction_field == null)
        )
      },
      async first(col: string) {
        const row = lines[String(where.id)]
        return row ? { [col]: row[col] } : undefined
      }
    }
    void table
    return b
  }) as any
}

const rels = [
  { many_collection: 'vendor_bid_lines', one_collection: 'vendor_bids', many_field: 'bid' },
  {
    many_collection: 'vendor_bid_lines',
    one_collection: 'vendor_bids',
    many_field: 'other',
    junction_field: 'x'
  }
]
const lines = { '7': { bid: 12, other: 99 } }
const yes = async () => true

describe('verifiedLineParent', () => {
  it('names the record the line belongs to', async () => {
    expect(
      await verifiedLineParent(
        fakeKnex(rels, lines),
        'vendor_bid_lines',
        '7',
        { collection: 'vendor_bids', item: 12 },
        yes
      )
    ).toEqual({ collection: 'vendor_bids', item: '12' })
  })

  it('refuses a record the line does not belong to, or a junction leg', async () => {
    const k = fakeKnex(rels, lines)
    expect(
      await verifiedLineParent(
        k,
        'vendor_bid_lines',
        '7',
        { collection: 'vendor_bids', item: 13 },
        yes
      )
    ).toBeNull()
    expect(
      await verifiedLineParent(
        k,
        'vendor_bid_lines',
        '7',
        { collection: 'vendor_bids', item: 99 },
        yes
      )
    ).toBeNull()
  })

  it('refuses a record the writer cannot open, and a malformed hint', async () => {
    const k = fakeKnex(rels, lines)
    expect(
      await verifiedLineParent(
        k,
        'vendor_bid_lines',
        '7',
        { collection: 'vendor_bids', item: 12 },
        async () => false
      )
    ).toBeNull()
    expect(
      await verifiedLineParent(k, 'vendor_bid_lines', '7', { collection: { x: 1 }, item: 12 }, yes)
    ).toBeNull()
    expect(
      await verifiedLineParent(
        k,
        'vendor_bid_lines',
        '7',
        { collection: 'vendor_bid_lines', item: 7 },
        yes
      )
    ).toBeNull()
  })
})
