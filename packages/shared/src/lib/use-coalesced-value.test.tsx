// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCoalescedValue } from './use-coalesced-value'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const empty = (v: string[]) => v.length === 0

function mount() {
  const seen: string[][] = []
  const host = document.createElement('div')
  let root: Root | null = null
  function Probe({ list }: { list: string[] }) {
    const shown = useCoalescedValue(list, list.join(','), { passFrom: empty })
    seen.push(shown)
    return null
  }
  const render = (list: string[]) =>
    act(() => {
      if (!root) root = createRoot(host)
      root.render(createElement(Probe, { list }))
    })
  const last = () => seen[seen.length - 1]
  const distinct = () => [...new Set(seen.map((s) => s.join(',')))]
  return { render, last, distinct, unmount: () => act(() => root?.unmount()) }
}

describe('useCoalescedValue', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('passes the first value at once', () => {
    const p = mount()
    p.render(['a'])
    expect(p.last()).toEqual(['a'])
    p.unmount()
  })

  it('turns a burst of thirty changes into one change after the quiet time', () => {
    const p = mount()
    p.render(['a'])
    let list = ['a']
    for (let i = 0; i < 30; i++) {
      list = [`e${i}`, ...list]
      p.render(list)
      act(() => vi.advanceTimersByTime(20))
    }
    // still held: the burst has not been quiet for 250 ms
    expect(p.last()).toEqual(['a'])
    act(() => vi.advanceTimersByTime(250))
    expect(p.last()).toEqual(list)
    // only the first value and the final one were ever shown
    expect(p.distinct()).toEqual(['a', list.join(',')])
    p.unmount()
  })

  it('never holds a change longer than the max wait while a burst goes on', () => {
    const p = mount()
    p.render(['a'])
    let list = ['a']
    for (let i = 0; i < 20; i++) {
      list = [`e${i}`, ...list]
      p.render(list)
      act(() => vi.advanceTimersByTime(100))
    }
    // 2 s of changes 100 ms apart: one pass at 1.5 s (mid-burst), not none and not twenty
    expect(p.distinct()).toHaveLength(2)
    expect(p.last()).not.toEqual(list)
    act(() => vi.advanceTimersByTime(250))
    expect(p.last()).toEqual(list)
    expect(p.distinct()).toHaveLength(3)
    p.unmount()
  })

  it('passes at once while the shown value is empty (nothing asked yet)', () => {
    const p = mount()
    p.render([])
    p.render(['a'])
    expect(p.last()).toEqual(['a'])
    p.unmount()
  })

  it('drops a held change when the value comes back to the shown one', () => {
    const p = mount()
    p.render(['a'])
    p.render(['b'])
    p.render(['a'])
    act(() => vi.advanceTimersByTime(1000))
    expect(p.distinct()).toEqual(['a'])
    p.unmount()
  })
})
