import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/rollups.js', () => ({
  getRollupContributors: vi.fn(),
  recalcRollupsForParent: vi.fn()
}))
vi.mock('../../../services/swallow-counter.js', () => ({ countSwallow: vi.fn() }))

import { refreshAddendumRollups } from '../../../services/addendum-rollups.js'
import { getRollupContributors, recalcRollupsForParent } from '../../../services/rollups.js'
import { countSwallow } from '../../../services/swallow-counter.js'

const workflowsEntry = {
  parentCollection: 'workflows',
  parentFk: 'parent_id',
  rollupField: 'increase_amount',
  sources: []
}
const projectsEntry = { ...workflowsEntry, parentCollection: 'projects', rollupField: 'x' }

afterEach(() => vi.clearAllMocks())

describe('refreshAddendumRollups', () => {
  it("recomputes the addendum's parent for rollups on that parent collection only", async () => {
    vi.mocked(getRollupContributors).mockResolvedValue([workflowsEntry, projectsEntry] as never)
    await refreshAddendumRollups({ id: 'A1', parent_collection: 'workflows', parent_id: 371590 })
    expect(getRollupContributors).toHaveBeenCalledWith('nivaro_addendums')
    expect(recalcRollupsForParent).toHaveBeenCalledTimes(1)
    expect(recalcRollupsForParent).toHaveBeenCalledWith(workflowsEntry, '371590', 0, {
      collection: 'nivaro_addendums',
      item: 'A1'
    })
  })

  it('does nothing without a parent', async () => {
    await refreshAddendumRollups(undefined)
    await refreshAddendumRollups({ id: 'A1', parent_collection: 'workflows' })
    expect(getRollupContributors).not.toHaveBeenCalled()
  })

  it('never throws: a failed recalc is counted and swallowed', async () => {
    vi.mocked(getRollupContributors).mockResolvedValue([workflowsEntry] as never)
    vi.mocked(recalcRollupsForParent).mockRejectedValue(new Error('db down'))
    await expect(
      refreshAddendumRollups({ id: 'A1', parent_collection: 'workflows', parent_id: '1' })
    ).resolves.toBeUndefined()
    expect(countSwallow).toHaveBeenCalledWith('addendum-rollup-refresh', expect.any(Error))
  })
})
