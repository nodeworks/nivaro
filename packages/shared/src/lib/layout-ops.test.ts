import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { applyLayoutOps, type LayoutBundle, type LayoutOp, LayoutOpError } from './layout-ops'

// The golden cases are shared with the API twin (api/src/services/layout-ops-apply.ts),
// read by file so both suites prove the same behaviour.
const { cases } = JSON.parse(
  readFileSync(new URL('./layout-ops.fixtures.json', import.meta.url), 'utf8')
) as {
  cases: Array<{
    name: string
    before: LayoutBundle
    ops: LayoutOp[]
    after?: Omit<LayoutBundle, 'rev'>
    error?: { op_index: number }
  }>
}

describe('applyLayoutOps (golden fixtures)', () => {
  it('has at least 12 cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(12)
  })

  for (const c of cases) {
    it(c.name, () => {
      const frozen = JSON.stringify(c.before)
      if (c.error) {
        let caught: unknown
        try {
          applyLayoutOps(c.before, c.ops)
        } catch (e) {
          caught = e
        }
        expect(caught).toBeInstanceOf(LayoutOpError)
        expect((caught as LayoutOpError).op_index).toBe(c.error.op_index)
      } else {
        const { rev: _rev, ...result } = applyLayoutOps(c.before, c.ops)
        expect(result).toEqual(c.after)
      }
      // Pure: the input bundle is never mutated.
      expect(JSON.stringify(c.before)).toBe(frozen)
    })
  }
})

describe('applyLayoutOps — kind changes never strand fields', () => {
  const base = cases.find((c) => c.name.startsWith('error: a section cannot'))
    ?.before as LayoutBundle
  const messageOf = (ops: LayoutOp[]) => {
    try {
      applyLayoutOps(base, ops)
    } catch (e) {
      return (e as Error).message
    }
    return null
  }

  it('says why a section with fields cannot become a container or a text block', () => {
    for (const type of ['container', 'content'])
      expect(messageOf([{ op: 'group_update', key: 'main', patch: { type } }])).toBe(
        'Move the fields out of this section first'
      )
  })

  it('says why a field cannot go into a text block', () => {
    expect(
      messageOf([
        { op: 'group_update', key: 'empty', patch: { type: 'content' } },
        { op: 'place', field: 'g', group_key: 'empty', index: 0 }
      ])
    ).toBe('A text block holds text, not fields')
  })
})

describe('applyLayoutOps — personal_default survives the placement ops', () => {
  const base = cases.find((c) => c.name.startsWith('error: a section cannot'))
    ?.before as LayoutBundle
  const first = base.placements[0]
  const at = { field: first.field, group_key: first.group_key }
  const overridesOf = (b: LayoutBundle) =>
    b.placements.find((p) => p.field === first.field && p.group_key === first.group_key)?.overrides

  it('is stored as sent, kept beside other keys, and clears back to null', () => {
    const on = applyLayoutOps(base, [
      {
        op: 'update_placement',
        at,
        patch: { overrides: { required: true, personal_default: true } }
      }
    ])
    expect(overridesOf(on)).toEqual({ required: true, personal_default: true })
    const off = applyLayoutOps(on, [
      { op: 'update_placement', at, patch: { overrides: { required: true } } }
    ])
    expect(overridesOf(off)).toEqual({ required: true })
    const none = applyLayoutOps(off, [{ op: 'update_placement', at, patch: { overrides: null } }])
    expect(overridesOf(none)).toBeNull()
  })
})

describe('applyLayoutOps — extension slots inside a group', () => {
  const base = cases.find((c) => c.name.startsWith('error: a section cannot'))
    ?.before as LayoutBundle
  const EXT = '__ext_fa-po-reconcile__'
  const inMain = (b: LayoutBundle) =>
    b.placements
      .filter((p) => p.group_key === 'main')
      .sort((a, b) => a.sort - b.sort)
      .map((p) => p.field)

  it('keeps an in-group extension slot in its group, ordered with the fields', () => {
    const fields = inMain(base)
    const placed = applyLayoutOps(base, [{ op: 'place', field: EXT, group_key: 'main', index: 1 }])
    expect(inMain(placed)).toEqual([fields[0], EXT, ...fields.slice(1)])
    // a later field op in the group keeps it where it is
    const moved = applyLayoutOps(placed, [
      { op: 'move', from: { field: fields[0], group_key: 'main' }, to_group_key: 'main', index: 2 }
    ])
    expect(inMain(moved).indexOf(EXT)).toBe(0)
    expect(moved.placements.find((p) => p.field === EXT)?.group_key).toBe('main')
  })

  it('moves a top-level slot card into a group and back out to the canvas', () => {
    const top = applyLayoutOps(base, [{ op: 'place', field: EXT, group_key: null, index: 0 }])
    const inGroup = applyLayoutOps(top, [
      { op: 'move', from: { field: EXT, group_key: null }, to_group_key: 'main', index: 0 }
    ])
    expect(inMain(inGroup)[0]).toBe(EXT)
    const back = applyLayoutOps(inGroup, [
      { op: 'move', from: { field: EXT, group_key: 'main' }, to_group_key: null, index: 0 }
    ])
    expect(back.placements.find((p) => p.field === EXT)?.group_key).toBeNull()
    expect(inMain(back)).not.toContain(EXT)
  })
})
