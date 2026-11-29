// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clampGridWidth,
  GRID_COL_FLOOR,
  GRID_COL_MAX,
  GRID_COL_MIN,
  gridMinWidth,
  readGridWidths
} from './grid-column-widths'

describe('grid column widths', () => {
  beforeEach(() => localStorage.clear())

  it('clamps a dragged width', () => {
    expect(clampGridWidth(10)).toBe(GRID_COL_MIN)
    expect(clampGridWidth(5000)).toBe(GRID_COL_MAX)
    expect(clampGridWidth(250.4)).toBe(250)
  })

  it('has no floor while no column is sized, so the grid fills its box as before', () => {
    expect(gridMinWidth(['a', 'b'], {}, 80)).toBeNull()
  })

  it('floors unsized columns once one is sized', () => {
    expect(gridMinWidth(['a', 'b', 'c'], { b: 400 }, 80)).toBe(80 + 400 + 2 * GRID_COL_FLOOR)
  })

  it('reads saved widths and ignores junk', () => {
    localStorage.setItem(
      'nvr:grid-widths:workflow_lines:workflow_lines',
      JSON.stringify({ item_description: 420, bad: 'x', huge: 99999 })
    )
    expect(readGridWidths('workflow_lines:workflow_lines')).toEqual({
      item_description: 420,
      huge: GRID_COL_MAX
    })
    localStorage.setItem('nvr:grid-widths:broken', '{not json')
    expect(readGridWidths('broken')).toEqual({})
  })
})
