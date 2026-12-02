import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corePermissionDefs } from '../../../services/core-permissions/index.js'

// The browser's EVERY_ROLE_KEYS (packages/shared lib/use-permission.ts) is what a client shows
// while /auth/me has not said which keys a person holds. It must list exactly the core keys the
// server seeds to every role, or an unknown answer hides (or shows) the wrong abilities.
describe('EVERY_ROLE_KEYS twin', () => {
  it('matches the core keys declared for every role', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../../../../../packages/shared/src/lib/use-permission.ts'),
      'utf8'
    )
    const block = src.match(/EVERY_ROLE_KEYS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/)
    expect(block, 'EVERY_ROLE_KEYS not found').toBeTruthy()
    const client = [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()
    const server = corePermissionDefs()
      .filter((d) => d.defaultRoles === '*')
      .map((d) => d.key)
      .sort()
    expect(client).toEqual(server)
  })
})
