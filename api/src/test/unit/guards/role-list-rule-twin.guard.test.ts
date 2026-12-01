import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const body = (p: string) =>
  readFileSync(new URL(p, import.meta.url), 'utf8')
    .split('\n')
    .slice(1)
    .join('\n')

describe('role-list rule twins', () => {
  it('API and browser copies are identical after the header comment', () => {
    expect(body('../../../../../packages/shared/src/lib/role-list-rule.ts')).toBe(
      body('../../../services/role-list-rule.ts')
    )
  })
})
