import { beforeEach, describe, expect, it, vi } from 'vitest'

// Inventory Request shape: install_location (FK to locations) copies the location's
// shipping_location (else the location itself) into the request's shipping_location.
const state = vi.hoisted(() => ({
  fillEmptyOnly: false as boolean,
  locations: {
    1: { id: 1, shipping_location: 10 },
    2: { id: 2, shipping_location: 20 }
  } as Record<number, Record<string, unknown>>
}))

vi.mock('../../../db/index.js', () => {
  const db = (table: string) => {
    const cols: Record<string, string[]> = {
      inventory_request: ['id', 'install_location', 'shipping_location'],
      locations: ['id', 'shipping_location']
    }
    let id: unknown
    const q = {
      columnInfo: async () =>
        Object.fromEntries((cols[table] ?? []).map((c) => [c, { type: 'int' }])),
      where(w: Record<string, unknown>) {
        id = w.id
        return q
      },
      first: async () => (table === 'locations' ? state.locations[Number(id)] : undefined)
    }
    return q
  }
  return { db }
})
vi.mock('../../../services/collections.js', () => ({
  getFields: async () => [
    {
      field: 'install_location',
      cross_record_defaults: JSON.stringify({
        source_collection: 'locations',
        source_fk_field: 'install_location',
        field_map: { shipping_location: 'shipping_location||id' },
        ...(state.fillEmptyOnly ? { fill_empty_only: true } : {})
      })
    },
    { field: 'shipping_location', cross_record_defaults: null }
  ],
  getRelations: async () => []
}))
vi.mock('../../../services/permissions.js', () => ({ can: async () => true }))
vi.mock('../../../services/relation-limits.js', () => ({
  declaredLinkLimits: async () => new Map()
}))

import { applyCrossRecordDefaults } from '../../../services/cross-record-defaults.js'

const user = { id: 'u1', role: 'r1' } as never

describe('cross-record defaults: fill_empty_only', () => {
  beforeEach(() => {
    state.fillEmptyOnly = false
  })

  it('fills an empty target on create either way', async () => {
    for (const flag of [false, true]) {
      state.fillEmptyOnly = flag
      const payload: Record<string, unknown> = { install_location: 1 }
      await applyCrossRecordDefaults({
        collection: 'inventory_request',
        payload,
        callerFields: new Set(['install_location']),
        user
      })
      expect(payload.shipping_location).toBe(10)
    }
  })

  it('without it, a new install location replaces the stored shipping location', async () => {
    const payload: Record<string, unknown> = { install_location: 2 }
    await applyCrossRecordDefaults({
      collection: 'inventory_request',
      payload,
      callerFields: new Set(['install_location']),
      user,
      id: 5,
      previous: { id: 5, install_location: 1, shipping_location: 10 }
    })
    expect(payload.shipping_location).toBe(20)
  })

  it('with it, a new install location leaves the stored shipping location alone', async () => {
    state.fillEmptyOnly = true
    const payload: Record<string, unknown> = { install_location: 2 }
    await applyCrossRecordDefaults({
      collection: 'inventory_request',
      payload,
      callerFields: new Set(['install_location']),
      user,
      id: 5,
      previous: { id: 5, install_location: 1, shipping_location: 10 }
    })
    expect('shipping_location' in payload).toBe(false)
  })

  it('with it, an update still fills a shipping location that was empty', async () => {
    state.fillEmptyOnly = true
    const payload: Record<string, unknown> = { install_location: 2 }
    await applyCrossRecordDefaults({
      collection: 'inventory_request',
      payload,
      callerFields: new Set(['install_location']),
      user,
      id: 5,
      previous: { id: 5, install_location: 1, shipping_location: null }
    })
    expect(payload.shipping_location).toBe(20)
  })
})
