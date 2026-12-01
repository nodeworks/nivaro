import { describe, expect, it } from 'vitest'
import { lockRoleMatches } from './ItemEditForm'

// Special permissions review (2026-12-01): a field lock's role rule matches role ids only, any
// case — the server's lock evaluators know no `perm:` entries, so the browser must not lock on
// one (and must not lock admins, who hold every permission).
describe('lockRoleMatches', () => {
  it('a mixed-case role id still locks', () => {
    expect(lockRoleMatches(['dcd96470-AbCd'], 'DCD96470-abcd')).toBe(true)
  })

  it('a perm: entry never locks, even for a person holding it', () => {
    expect(lockRoleMatches(['perm:efp.create_pub_request'], 'R1')).toBe(false)
    expect(lockRoleMatches(['perm:R1'], 'R1')).toBe(false)
  })

  it('a mixed list locks only by its role ids', () => {
    expect(lockRoleMatches(['perm:efp.x', 'r2'], 'R2')).toBe(true)
    expect(lockRoleMatches(['perm:efp.x', 'r2'], 'R3')).toBe(false)
  })

  it('no role or no list locks nothing', () => {
    expect(lockRoleMatches(['R1'], null)).toBe(false)
    expect(lockRoleMatches([], 'R1')).toBe(false)
  })
})
