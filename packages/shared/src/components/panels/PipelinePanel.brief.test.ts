import { describe, expect, it } from 'vitest'
import { briefAgeText, briefDiffPair, briefLineKey, resubmissionFitsMove } from './PipelinePanel'

describe('Submit confirm brief (army11 f4 M5)', () => {
  it('says the age in words, never "0d ago"', () => {
    expect(briefAgeText(0)).toBe('today')
    expect(briefAgeText(1)).toBe('1 day ago')
    expect(briefAgeText(12)).toBe('12 days ago')
  })
  it('cuts long values where they differ, so the change shows', () => {
    const a = 'ARMY11 Sudharsan f4 lock test A ARMY11 Sudharsan f4 lock test A S1 B'
    const b = `${a}4`
    const pair = briefDiffPair(a, b)
    expect(pair.old).not.toBe(pair.new)
    expect(pair.new.endsWith('B4')).toBe(true)
    expect(pair.old?.startsWith('…')).toBe(true)
  })
  it('keeps short values whole and names an empty one', () => {
    expect(briefDiffPair('', 'Yes')).toEqual({ old: '(empty)', new: 'Yes' })
    expect(briefDiffPair(undefined, 'x')).toEqual({ old: null, new: 'x' })
  })
  it('one forecast line, however it is punctuated in the two places', () => {
    expect(briefLineKey({ label: 'Forecast', text: 'Left $67 to forecast' })).toBe(
      briefLineKey({ label: 'Forecast ', text: 'Left $67 to forecast ' })
    )
  })
})

describe('"What changed since you sent it back" in a confirm (bids walk M6)', () => {
  const cur = { sort: 2 }
  it('rides a forward move from the step it came back to', () => {
    expect(resubmissionFitsMove(cur, { sort: 3 })).toBe(true)
  })
  it('stays out of a send back, a sideways move and an unknown landing', () => {
    expect(resubmissionFitsMove(cur, { sort: 1 })).toBe(false)
    expect(resubmissionFitsMove(cur, { sort: 2 })).toBe(false)
    expect(resubmissionFitsMove(cur, null)).toBe(false)
    expect(resubmissionFitsMove(null, { sort: 3 })).toBe(false)
    expect(resubmissionFitsMove(cur, { sort: null })).toBe(false)
  })
  it('bids-shaped sorts: levels 3–5, PO created 6, Declined 7, Canceled terminal (review I1)', () => {
    const level = { sort: 4, key: 'level_2' }
    // Approve into the completion keeps it…
    expect(resubmissionFitsMove(level, { sort: 6, key: 'po_created', is_terminal: true })).toBe(
      true
    )
    expect(resubmissionFitsMove(level, { sort: 5, key: 'level_3' })).toBe(true)
    // …a terminal decline / cancel / reject never shows it, though it sorts after the level.
    expect(resubmissionFitsMove(level, { sort: 7, key: 'declined', is_terminal: true })).toBe(false)
    expect(resubmissionFitsMove(level, { sort: 8, key: 'canceled', is_terminal: 1 })).toBe(false)
    expect(resubmissionFitsMove(level, { sort: 9, key: 'po_rejected', is_terminal: true })).toBe(
      false
    )
    expect(
      resubmissionFitsMove(level, { sort: 7, key: null, label: 'Declined', is_terminal: true })
    ).toBe(false)
    // EFP bids' Decline now goes BACK to Created (`started`): a backward move never shows it.
    expect(resubmissionFitsMove(level, { sort: 1, key: 'started' })).toBe(false)
  })
})
