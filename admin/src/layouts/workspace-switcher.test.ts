import { describe, expect, it } from 'vitest'
import { partnerWorkspacePath, splitSwitcherWorkspaces } from './workspace-switcher'

describe('splitSwitcherWorkspaces', () => {
  it('keeps partner workspaces out of the switch list, in order', () => {
    const list = [
      { id: 'a', kind: 'internal' },
      { id: 'p', kind: 'partner' },
      { id: 'b' },
      { id: 'c', kind: null }
    ]
    const { work, partner } = splitSwitcherWorkspaces(list)
    expect(work.map((w) => w.id)).toEqual(['a', 'b', 'c'])
    expect(partner.map((w) => w.id)).toEqual(['p'])
  })

  it('links a partner workspace to its configuration page', () => {
    expect(partnerWorkspacePath('0A85-x')).toBe('/workspaces/0A85-x/partner/hosts')
  })
})
