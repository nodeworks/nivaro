import { describe, expect, it } from 'vitest'
import {
  isPermEntry,
  listAllows,
  PERM_PREFIX,
  permKeyOf,
  roleListEntries
} from '../../../services/role-list-rule.js'

const ROLE = 'dcd96470-1111-2222-3333-444455556666'
const who = (over: Partial<Parameters<typeof listAllows>[1]> = {}) => ({
  roleId: ROLE,
  isAdmin: false,
  permissions: new Set<string>(),
  ...over
})

describe('role-list rule', () => {
  it('prefix and entry helpers', () => {
    expect(PERM_PREFIX).toBe('perm:')
    expect(isPermEntry('perm:efp.x')).toBe(true)
    expect(isPermEntry(ROLE)).toBe(false)
    expect(permKeyOf('perm:efp.x')).toBe('efp.x')
    expect(permKeyOf(ROLE)).toBeNull()
  })
  it('admin passes any list', () => {
    expect(listAllows(['nobody'], who({ isAdmin: true }), false)).toBe(true)
    expect(listAllows([], who({ isAdmin: true }), false)).toBe(true)
  })
  it('empty list means emptyMeans', () => {
    expect(listAllows([], who(), true)).toBe(true)
    expect(listAllows([], who(), false)).toBe(false)
    expect(listAllows(null, who(), true)).toBe(true)
    expect(listAllows(undefined, who(), false)).toBe(false)
  })
  it('role id matches case-insensitively', () => {
    expect(listAllows([ROLE], who({ roleId: ROLE.toUpperCase() }), false)).toBe(true)
    expect(listAllows([ROLE], who({ roleId: null }), false)).toBe(false)
  })
  it('perm entries', () => {
    expect(listAllows(['perm:efp.x'], who({ permissions: new Set(['efp.x']) }), false)).toBe(true)
    expect(listAllows(['perm:efp.x'], who(), false)).toBe(false)
  })
  it('mixed list passes on either; junk ignored', () => {
    const l = [ROLE, 'perm:efp.x', 'perm:', '', 'junk']
    expect(listAllows(l, who(), false)).toBe(true)
    expect(listAllows(l, who({ roleId: 'other', permissions: new Set(['efp.x']) }), false)).toBe(
      true
    )
    expect(listAllows(['junk', 'perm:'], who(), false)).toBe(false)
  })
  it('a role list stored as TEXT (JSON array or comma list) reads like the server', () => {
    expect(listAllows(JSON.stringify([ROLE]), who({ roleId: ROLE }), false)).toBe(true)
    expect(listAllows(`other, ${ROLE.toUpperCase()}`, who({ roleId: ROLE }), false)).toBe(true)
    expect(listAllows(ROLE, who({ roleId: ROLE }), false)).toBe(true)
    expect(listAllows('perm:efp.x', who({ permissions: new Set(['efp.x']) }), false)).toBe(true)
    expect(listAllows(JSON.stringify(['other']), who({ roleId: ROLE }), true)).toBe(false)
    // Empty text keeps the empty meaning; blank entries are not empty.
    expect(listAllows('', who(), true)).toBe(true)
    expect(listAllows('[]', who(), true)).toBe(true)
    expect(listAllows('[""]', who(), true)).toBe(false)
    expect(roleListEntries('[""]')).toEqual([''])
  })
})
