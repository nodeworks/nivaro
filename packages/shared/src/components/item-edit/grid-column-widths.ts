import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * Column widths a person dragged on a record's line grid (InlineTableField).
 * Kept per grid (child collection + parent field) in this browser only — a
 * reading convenience, like a list's column widths, never shared config.
 */

export const GRID_COL_MIN = 60
export const GRID_COL_MAX = 1200
/** Width an unsized column keeps once others are sized, so it never collapses to nothing. */
export const GRID_COL_FLOOR = 104

export function clampGridWidth(w: number): number {
  return Math.round(Math.max(GRID_COL_MIN, Math.min(GRID_COL_MAX, w)))
}

const storageKey = (gridKey: string) => `nvr:grid-widths:${gridKey}`

export function readGridWidths(gridKey: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(storageKey(gridKey))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = clampGridWidth(v)
    }
    return out
  } catch {
    return {}
  }
}

function writeGridWidths(gridKey: string, widths: Record<string, number>) {
  try {
    if (Object.keys(widths).length === 0) localStorage.removeItem(storageKey(gridKey))
    else localStorage.setItem(storageKey(gridKey), JSON.stringify(widths))
  } catch {
    /* storage off (private window): widths just last for this page */
  }
}

/**
 * The table's floor once any column is sized: the sized columns, a floor for
 * every other data column and the fixed utility columns. A fixed-layout table
 * grows past its box to this and the grid scrolls sideways; unsized columns
 * keep sharing whatever room is left above their floor.
 */
export function gridMinWidth(
  columns: string[],
  widths: Record<string, number>,
  fixedPx: number
): number | null {
  if (!columns.some((c) => widths[c])) return null
  return columns.reduce((sum, c) => sum + (widths[c] ?? GRID_COL_FLOOR), fixedPx)
}

export function useGridColumnWidths(gridKey: string) {
  const [widths, setWidths] = useState<Record<string, number>>(() => readGridWidths(gridKey))
  useEffect(() => setWidths(readGridWidths(gridKey)), [gridKey])
  const drag = useRef<{ field: string; startX: number; startW: number; w?: number } | null>(null)
  const latest = useRef(widths)
  latest.current = widths

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = drag.current
      if (!d) return
      const w = clampGridWidth(d.startW + (e.clientX - d.startX))
      d.w = w
      setWidths((prev) => (prev[d.field] === w ? prev : { ...prev, [d.field]: w }))
    }
    const onUp = () => {
      const d = drag.current
      if (!d) return
      drag.current = null
      document.body.style.cursor = ''
      // The last move may not have rendered yet: save the width the drag ended on.
      if (d.w != null) writeGridWidths(gridKey, { ...latest.current, [d.field]: d.w })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [gridKey])

  /** Pointer-down on a header's handle: start from the width the column really has. */
  const startResize = useCallback((field: string, e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault()
    e.stopPropagation()
    const th = (e.currentTarget as HTMLElement).closest('th')
    const startW = th ? th.getBoundingClientRect().width : (latest.current[field] ?? 160)
    drag.current = { field, startX: e.clientX, startW }
    document.body.style.cursor = 'col-resize'
  }, [])

  /** Double-click: the column goes back to sharing the grid's width. */
  const resetWidth = useCallback(
    (field: string) => {
      setWidths((prev) => {
        if (!(field in prev)) return prev
        const { [field]: _gone, ...rest } = prev
        writeGridWidths(gridKey, rest)
        return rest
      })
    },
    [gridKey]
  )

  /** Keyboard: ←/→ nudge a focused handle by 16 px. */
  const nudge = useCallback(
    (field: string, delta: number, current: number) => {
      setWidths((prev) => {
        const next = { ...prev, [field]: clampGridWidth((prev[field] ?? current) + delta) }
        writeGridWidths(gridKey, next)
        return next
      })
    },
    [gridKey]
  )

  return { widths, startResize, resetWidth, nudge }
}
