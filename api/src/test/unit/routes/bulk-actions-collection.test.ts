import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))

import { actionCollectionRefusal } from '../../../routes/bulk-actions.js'

// An extension action reads the ids as ITS collection's records; the per-record update gate
// judges the collection the body names. A body naming another collection would let a caller
// borrow that collection's update rights (FA review 2026-12-15).
describe('extension bulk action: the body collection must be one the action declares', () => {
  it('refuses a collection the action does not declare', () => {
    expect(actionCollectionRefusal({ id: 'x', collections: ['workflows'] }, 'tasks')).toBe(
      'This action does not run on tasks'
    )
  })
  it('allows a declared collection, and any collection when none is declared', () => {
    expect(actionCollectionRefusal({ id: 'x', collections: ['workflows'] }, 'workflows')).toBeNull()
    expect(actionCollectionRefusal({ id: 'x' }, 'tasks')).toBeNull()
  })

  it('an empty list runs nowhere (the registry lists it for no collection)', () => {
    expect(actionCollectionRefusal({ id: 'x', collections: [] }, 'tasks')).toBe(
      'This action does not run on tasks'
    )
  })
})
