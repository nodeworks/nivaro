import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../db/index.js', () => {
  const d = vi.fn()
  return {
    db: Object.assign(d, { transaction: vi.fn(async (cb: (t: unknown) => unknown) => cb(d)) })
  }
})

import { conditionsForCopy, pickBestLayoutTraced } from '../../../routes/collection-layouts.js'
import { buildLayoutOverview } from '../../../services/layout-overview.js'
import {
  activeFreeze,
  activeWindowOf,
  checkFreeze,
  LAYOUT_FROZEN,
  lazySectionsOf,
  parseViewport,
  phoneOf,
  screenKeysFor,
  screenVersionOf,
  tabletOf,
  validateResolveConditions,
  windowOpen,
  windowState
} from '../../../services/layout-resolve-rules.js'

const cond = (c: Record<string, unknown>) => JSON.stringify(c)

describe('active dates (#2714)', () => {
  const win = { active_window: { from: '2026-12-15', until: '2027-01-15' } }
  it('reads the window from stored text and ignores junk', () => {
    expect(activeWindowOf(cond(win))).toEqual({ from: '2026-12-15', until: '2027-01-15' })
    expect(activeWindowOf(cond({ active_window: { from: 'soon' } }))).toBeNull()
    expect(activeWindowOf(null)).toBeNull()
  })
  it('is inclusive at both ends', () => {
    const w = activeWindowOf(win)
    expect(windowState(w, '2026-12-14')).toBe('before')
    expect(windowState(w, '2026-12-15')).toBe('open')
    expect(windowState(w, '2027-01-15')).toBe('open')
    expect(windowState(w, '2027-01-16')).toBe('after')
    expect(windowOpen({ role_ids: ['x'] }, '2020-01-01')).toBe(true)
  })
  it('allows open-ended windows', () => {
    expect(windowOpen({ active_window: { from: '2026-12-15' } }, '2099-01-01')).toBe(true)
    expect(windowOpen({ active_window: { until: '2026-12-15' } }, '2026-12-16')).toBe(false)
  })
})

describe('edit freeze (#2717)', () => {
  const frozen = { conditions: cond({ freeze: { until: '2026-11-01', reason: 'Go-live' } }) }
  it('is in force before its day and lifts on it', () => {
    expect(activeFreeze(frozen.conditions, '2026-10-31')?.reason).toBe('Go-live')
    expect(activeFreeze(frozen.conditions, '2026-11-01')).toBeNull()
  })
  it('refuses a write without an override note, with the reason', () => {
    const r = checkFreeze(frozen, undefined, '2026-10-21')
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe(LAYOUT_FROZEN)
    expect(r.error).toMatch(/frozen until .*Go-live/)
  })
  it('lets an override note through (and a too-short one does not)', () => {
    expect(checkFreeze(frozen, '  hotfix   for audit ', '2026-10-21')).toEqual({
      ok: true,
      override: 'hotfix for audit'
    })
    expect(checkFreeze(frozen, 'ok', '2026-10-21').ok).toBe(false)
    expect(checkFreeze({ conditions: null }, undefined, '2026-10-21')).toEqual({
      ok: true,
      override: null
    })
  })
  it('a copy drops the freeze and the phone link, keeping the rest', () => {
    const raw = cond({
      role_ids: ['A'],
      freeze: { until: '2027-01-01', reason: 'x y z' },
      phone_of: 3
    })
    expect(JSON.parse(conditionsForCopy(raw) as string)).toEqual({ role_ids: ['A'] })
    expect(conditionsForCopy(cond({ freeze: { until: '2027-01-01', reason: 'abc' } }))).toBeNull()
    expect(conditionsForCopy(null)).toBeNull()
  })
})

describe('lazy sections (#2713)', () => {
  it('reads unique string keys only', () => {
    expect(lazySectionsOf({ lazy_sections: ['a', 'b', 'a', 3] })).toEqual(['a', 'b'])
    expect(lazySectionsOf(null)).toEqual([])
  })
})

/** A knex-ish stub: every query answers `rows` (first() the first). */
function stubQ(rowsByTable: Record<string, unknown[]>) {
  return ((table: string) => {
    const rows = rowsByTable[table] ?? []
    // Awaiting the query answers every row; first() the first.
    const chain = Object.assign(Promise.resolve(rows), {
      first: async () => rows[0]
    }) as unknown as Promise<unknown[]> & Record<string, unknown>
    for (const m of ['where', 'whereNot', 'whereNotNull', 'select']) chain[m] = () => chain
    return chain
  }) as never
}

describe('validateResolveConditions', () => {
  it('checks dates and order', async () => {
    const q = stubQ({})
    expect(await validateResolveConditions(q, 1, 'c', { active_window: { from: 'x' } })).toMatch(
      /date/
    )
    expect(
      await validateResolveConditions(q, 1, 'c', {
        active_window: { from: '2027-01-02', until: '2027-01-01' }
      })
    ).toMatch(/end before/)
    expect(
      await validateResolveConditions(q, 1, 'c', { active_window: { from: '2027-01-01' } })
    ).toBeNull()
  })
  it('takes quiet_hidden_sections as a list of section keys (#3228)', async () => {
    const q = stubQ({})
    expect(
      await validateResolveConditions(q, 1, 'c', { quiet_hidden_sections: ['unit'] })
    ).toBeNull()
    expect(await validateResolveConditions(q, 1, 'c', { quiet_hidden_sections: 'unit' })).toMatch(
      /quiet_hidden_sections/
    )
    expect(await validateResolveConditions(q, 1, 'c', { quiet_hidden_sections: [''] })).toMatch(
      /quiet_hidden_sections/
    )
  })
  it('takes first_tab as {label?, sections?} (tab mode first tab)', async () => {
    const q = stubQ({})
    expect(
      await validateResolveConditions(q, 1, 'c', {
        first_tab: { label: 'Details', sections: true }
      })
    ).toBeNull()
    expect(await validateResolveConditions(q, 1, 'c', { first_tab: 'Details' })).toMatch(
      /first_tab/
    )
    expect(
      await validateResolveConditions(q, 1, 'c', { first_tab: { label: 'x'.repeat(61) } })
    ).toMatch(/first_tab.label/)
    expect(await validateResolveConditions(q, 1, 'c', { first_tab: { sections: 'yes' } })).toMatch(
      /first_tab.sections/
    )
    // after: the loose tab (group key) the first tab follows
    expect(
      await validateResolveConditions(q, 1, 'c', { first_tab: { after: 'overview_tab' } })
    ).toBeNull()
    expect(await validateResolveConditions(q, 1, 'c', { first_tab: { after: 3 } })).toMatch(
      /first_tab.after/
    )
    expect(await validateResolveConditions(q, 1, 'c', { first_tab: { after: ' ' } })).toMatch(
      /first_tab.after/
    )
  })
  it('needs a freeze reason', async () => {
    const q = stubQ({})
    expect(
      await validateResolveConditions(q, 1, 'c', { freeze: { until: '2027-01-01', reason: '' } })
    ).toMatch(/reason/)
    expect(
      await validateResolveConditions(q, 1, 'c', {
        freeze: { until: '2027-01-01', reason: 'Go-live' }
      })
    ).toBeNull()
  })
  it('refuses a phone version of itself, of another collection, or of a phone version', async () => {
    expect(await validateResolveConditions(stubQ({}), 4, 'c', { phone_of: 4 })).toMatch(/own/)
    const other = stubQ({ nivaro_collection_layouts: [{ id: 2, collection: 'x' }] })
    expect(await validateResolveConditions(other, 4, 'c', { phone_of: 2 })).toMatch(/collection/)
    const chained = stubQ({
      nivaro_collection_layouts: [
        { id: 2, collection: 'c', layout_type: 'grouped', conditions: cond({ phone_of: 9 }) }
      ]
    })
    expect(await validateResolveConditions(chained, 4, 'c', { phone_of: 2 })).toMatch(
      /itself a phone version/
    )
  })
})

describe('pickBestLayoutTraced with active dates and phone versions', () => {
  const desk = { id: 1, name: 'Main', is_active: 1, sort: 0, conditions: null }
  const close = {
    id: 2,
    name: 'Year-end close',
    is_active: 0,
    sort: 1,
    conditions: cond({
      role_ids: ['R'],
      active_window: { from: '2026-12-15', until: '2027-01-15' }
    })
  }
  const phone = {
    id: 3,
    name: 'Main (phone)',
    is_active: 0,
    sort: 2,
    conditions: cond({ phone_of: 1 })
  }
  const all = [desk, close, phone]

  it('a form outside its dates leaves the race', () => {
    const inside = pickBestLayoutTraced(all, 'R', null, false, { today: '2026-12-20' })
    expect(inside.row?.id).toBe(2)
    const outside = pickBestLayoutTraced(all, 'R', null, false, { today: '2026-11-01' })
    expect(outside.row?.id).toBe(1)
    expect(outside.checked.find((c) => c.layout_id === 2)?.why).toMatch(/Outside its active dates/)
  })

  it('a phone version never wins on its own', () => {
    const r = pickBestLayoutTraced([phone, desk], null, null, true, { today: '2026-11-01' })
    expect(r.row?.id).toBe(1)
    expect(r.checked.find((c) => c.layout_id === 3)?.why).toMatch(/small screens only/)
  })

  it('stands in for its desktop form on a phone', () => {
    const r = pickBestLayoutTraced(all, null, null, true, {
      today: '2026-11-01',
      viewport: 'phone'
    })
    expect(r.row?.id).toBe(3)
    expect(r.reason).toMatchObject({ kind: 'phone', phone_of: 1, desktop_kind: 'default' })
    expect(r.checked.find((c) => c.layout_id === 1)?.why).toMatch(/phone version “Main \(phone\)”/)
  })

  it('a desktop form without a phone version stays on a phone', () => {
    const r = pickBestLayoutTraced(all, 'R', null, false, {
      today: '2026-12-20',
      viewport: 'phone'
    })
    expect(r.row?.id).toBe(2)
    expect(r.reason?.kind).toBe('role')
  })
})

describe('overview rows (#2714 #2715 #2717)', () => {
  it('lists a phone version right after its form, with the extras', () => {
    const rows = buildLayoutOverview(
      [
        {
          id: 1,
          name: 'Main',
          layout_type: 'grouped',
          is_active: 1,
          sort: 0,
          conditions: cond({ freeze: { until: '2999-01-01', reason: 'Audit' } })
        },
        {
          id: 3,
          name: 'Main (phone)',
          layout_type: 'grouped',
          is_active: 0,
          sort: 2,
          conditions: cond({ phone_of: 1 })
        },
        {
          id: 2,
          name: 'Close',
          layout_type: 'grouped',
          is_active: 0,
          sort: 1,
          conditions: cond({ role_ids: ['R'], active_window: { until: '2000-01-01' } })
        }
      ],
      new Map(),
      [{ id: 'R', name: 'Finance' }]
    )
    const forms = rows.filter((r) => r.section === 'forms').map((r) => r.layout_id)
    expect(forms.indexOf(3)).toBe(forms.indexOf(1) + 1)
    const main = rows.find((r) => r.layout_id === 1)
    expect(main?.phone_version).toEqual({ layout_id: 3, name: 'Main (phone)' })
    expect(main?.frozen).toEqual({ until: '2999-01-01', reason: 'Audit' })
    expect(rows.find((r) => r.layout_id === 3)?.reason.kind).toBe('phone')
    const close = rows.find((r) => r.layout_id === 2)
    expect(close?.active_window?.state).toBe('after')
    expect(close?.warnings.join(' ')).toMatch(/no longer in use/)
    expect(phoneOf(cond({ phone_of: '3' }))).toBe(3)
  })
})

describe('tablet versions (#3183)', () => {
  const desk = { id: 1, name: 'Main', is_active: 1, sort: 0, conditions: null }
  const phone = {
    id: 3,
    name: 'Main (phone)',
    is_active: 0,
    sort: 2,
    conditions: cond({ phone_of: 1 })
  }
  const tablet = {
    id: 4,
    name: 'Main (tablet)',
    is_active: 0,
    sort: 3,
    conditions: cond({ tablet_of: 1 })
  }
  const ctx = (viewport: 'phone' | 'tablet' | null) => ({ today: '2026-11-01', viewport })

  it('reads the viewport from a query string', () => {
    expect(parseViewport('tablet')).toBe('tablet')
    expect(parseViewport('phone')).toBe('phone')
    expect(parseViewport('watch')).toBeNull()
    expect(screenKeysFor('phone')).toEqual(['phone_of', 'tablet_of'])
    expect(screenKeysFor('tablet')).toEqual(['tablet_of'])
    expect(screenKeysFor(null)).toEqual([])
    expect(tabletOf(cond({ tablet_of: '4' }))).toBe(4)
    expect(screenVersionOf(cond({ tablet_of: 4 }))).toBe(4)
  })

  it('never wins on its own, and stands in on a tablet', () => {
    const all = [tablet, desk, phone]
    expect(pickBestLayoutTraced(all, null, null, true, ctx(null)).row?.id).toBe(1)
    const r = pickBestLayoutTraced(all, null, null, true, ctx('tablet'))
    expect(r.row?.id).toBe(4)
    expect(r.reason).toMatchObject({ kind: 'tablet', tablet_of: 1, desktop_kind: 'default' })
    expect(r.checked.find((c) => c.layout_id === 4)?.why).toMatch(/tablet version of “Main”/)
    expect(r.checked.find((c) => c.layout_id === 3)?.why).toMatch(/Phone version/)
  })

  it('a phone prefers the phone version, else the tablet version', () => {
    const both = pickBestLayoutTraced([desk, phone, tablet], null, null, true, ctx('phone'))
    expect(both.row?.id).toBe(3)
    const r = pickBestLayoutTraced([desk, tablet], null, null, true, ctx('phone'))
    expect(r.row?.id).toBe(4)
    expect(r.reason?.kind).toBe('tablet')
  })

  it('a tablet never gets the phone version', () => {
    expect(pickBestLayoutTraced([desk, phone], null, null, true, ctx('tablet')).row?.id).toBe(1)
  })

  it('a role-restricted tablet version is skipped for other roles', () => {
    const locked = { ...tablet, conditions: cond({ tablet_of: 1, role_ids: ['R'] }) }
    expect(pickBestLayoutTraced([desk, locked], 'S', null, false, ctx('tablet')).row?.id).toBe(1)
    expect(pickBestLayoutTraced([desk, locked], 'R', null, false, ctx('tablet')).row?.id).toBe(4)
  })

  it('validates like a phone version, and never both at once', async () => {
    expect(await validateResolveConditions(stubQ({}), 4, 'c', { tablet_of: 4 })).toMatch(
      /own tablet/
    )
    expect(
      await validateResolveConditions(stubQ({}), 4, 'c', { tablet_of: 1, phone_of: 2 })
    ).toMatch(/not both/)
    const chained = stubQ({
      nivaro_collection_layouts: [
        { id: 2, collection: 'c', layout_type: 'grouped', conditions: cond({ tablet_of: 9 }) }
      ]
    })
    expect(await validateResolveConditions(chained, 4, 'c', { phone_of: 2 })).toMatch(
      /itself a tablet version/
    )
  })

  it('the copy of a form drops its tablet link', () => {
    expect(conditionsForCopy(cond({ tablet_of: 1, role_ids: ['R'] }))).toBe(
      JSON.stringify({ role_ids: ['R'] })
    )
  })

  it('the overview lists tablet then phone versions after their form', () => {
    const rows = buildLayoutOverview(
      [
        { id: 1, name: 'Main', layout_type: 'grouped', is_active: 1, sort: 0, conditions: null },
        { ...phone, layout_type: 'grouped' },
        { ...tablet, layout_type: 'grouped' }
      ],
      new Map(),
      []
    )
    const forms = rows.filter((r) => r.section === 'forms').map((r) => r.layout_id)
    expect(forms).toEqual([1, 4, 3])
    const main = rows.find((r) => r.layout_id === 1)
    expect(main?.tablet_version).toEqual({ layout_id: 4, name: 'Main (tablet)' })
    expect(main?.phone_version).toEqual({ layout_id: 3, name: 'Main (phone)' })
    const t = rows.find((r) => r.layout_id === 4)
    expect(t?.reason).toMatchObject({ kind: 'tablet', tablet_of: 1 })
    expect(t?.tablet_of).toBe(1)
  })
})
