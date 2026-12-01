import { describe, expect, it } from 'vitest'
import {
  corePermissionDefs,
  declareCorePermissions
} from '../../../services/core-permissions/index.js'
import { declaredPermissionKeys } from '../../../services/special-permissions.js'

// Core special permissions: every group's definitions must be declarable (a bad one would be
// skipped at boot with only a log line), keys unique, never `custom.`, defaultRoles well formed.

describe('core special permissions', () => {
  it('every definition is valid and its key unique', () => {
    const defs = corePermissionDefs()
    const keys = defs.map((d) => d.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const d of defs) {
      expect(d.key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/)
      expect(d.key.startsWith('custom.')).toBe(false)
      expect(d.label.trim()).not.toBe('')
      if (d.defaultRoles !== undefined && d.defaultRoles !== '*')
        expect(d.defaultRoles.every((r) => typeof r === 'string' && r.trim() !== '')).toBe(true)
    }
  })

  it('declares every core key (twice is fine: the same source replaces its own)', () => {
    expect(() => declareCorePermissions()).not.toThrow()
    expect(() => declareCorePermissions()).not.toThrow()
    const declared = declaredPermissionKeys()
    for (const d of corePermissionDefs()) expect(declared.has(d.key)).toBe(true)
  })
})
