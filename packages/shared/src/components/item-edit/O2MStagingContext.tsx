import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'

export interface O2MStagingCtx {
  getPendingRows: (relatedCollection: string, manyField: string) => Record<string, unknown>[]
  queueRow: (relatedCollection: string, manyField: string, data: Record<string, unknown>) => void
  removeRow: (relatedCollection: string, manyField: string, index: number) => void
  updateRow: (
    relatedCollection: string,
    manyField: string,
    index: number,
    data: Record<string, unknown>
  ) => void
  reorderRows: (
    relatedCollection: string,
    manyField: string,
    fromIdx: number,
    toIdx: number
  ) => void
  // Pending edits/deletes for existing rows (saveMode='pending')
  getPendingEdits: (
    relatedCollection: string,
    manyField: string
  ) => Map<string, Record<string, unknown>>
  getPendingDeletes: (relatedCollection: string, manyField: string) => Set<string>
  queueEdit: (
    relatedCollection: string,
    manyField: string,
    rowId: string,
    changes: Record<string, unknown>
  ) => void
  queueDelete: (relatedCollection: string, manyField: string, rowId: string) => void
  cancelPendingEdit: (relatedCollection: string, manyField: string, rowId: string) => void
  cancelPendingDelete: (relatedCollection: string, manyField: string, rowId: string) => void
  /** The person started typing in a line editor (a row editor, the bulk
   *  "Edit N selected…" dialog): edit intent, before anything is staged —
   *  the form claims the record's edit lock like it does for a header field
   *  (army9 b09). Optional: a host without the lock just omits it. */
  noteEditIntent?: () => void
  /** A line editor / bulk dialog holds (true) or no longer holds (false) a
   *  typed, not-yet-staged change. While any does, the record's edit lock is
   *  kept: the form counts it as unsaved work (army 11 f4 L1 — the lock went
   *  ~2 s after the first keystroke because only staged lines counted).
   *  Optional: a host without the lock omits it. */
  noteLineDraft?: (key: string, holding: boolean) => void
  /** A grid hands the form a way to commit its OPEN line editor (army11 f1:
   *  Submit moved a record while a typed line sat in its editor). Called with
   *  null when the grid goes away. Optional: a host without moves omits it. */
  registerOpenEditor?: (key: string, commit: (() => Promise<OpenEditorCommit>) | null) => void
  /** The form is a read-only preview of a new record (ItemEditForm `preview`): line grids draw
   *  themselves read-only. */
  preview?: boolean
}

/** What committing an open line editor did. */
export interface OpenEditorCommit {
  /** false = the line was refused (its message is under the cell). */
  ok: boolean
  /** true = something was staged now (the form must re-render before saving). */
  committed: boolean
  /** "Line 2", "The new line" — names the line in a refusal. */
  label?: string
}

export const O2MStagingContext = createContext<O2MStagingCtx | null>(null)

export function useO2MStaging() {
  return useContext(O2MStagingContext)
}

/**
 * Lets a grid publish the rows it is CURRENTLY showing (saved rows merged with
 * staged edits, deletes and new rows, with write-computed fields applied) so a
 * parent-level rollup can be recomputed live — see live-rollups.ts.
 *
 * Publishing rather than reading: the grid already owns this merge, and its
 * react-query key varies per grid (row filters are part of it), so reaching in
 * from outside would be guesswork. A grid that is not mounted publishes
 * nothing, and the rollup falls back to the stored value.
 */
export interface LiveRowsCtx {
  report: (
    relatedCollection: string,
    fkField: string,
    rows: Record<string, unknown>[] | null
  ) => void
  rows: Map<string, Record<string, unknown>[]>
}

export const LiveRowsContext = createContext<LiveRowsCtx | null>(null)

export function useLiveRows() {
  return useContext(LiveRowsContext)
}

/**
 * A self-contained LiveRowsContext value for a surface that hosts its OWN
 * grids — the addendum create sheet. Its grid must not publish into the record
 * form's context: the form's grid for the same relation is often mounted too
 * (the lines tab), and two grids alternating different row sets under one key
 * defeat the content-signature guard and re-set state until React gives up
 * ("Maximum update depth exceeded" the moment the sheet opens).
 */
export function useLocalLiveRows(): LiveRowsCtx {
  const [rows, setRows] = useState<Map<string, Record<string, unknown>[]>>(new Map())
  const sigRef = useRef(new Map<string, string>())
  const report = useCallback<LiveRowsCtx['report']>((relatedCollection, fkField, list) => {
    const key = `${relatedCollection}.${fkField}`
    if (list === null) {
      if (!sigRef.current.has(key)) return
      sigRef.current.delete(key)
      setRows((prev) => {
        if (!prev.has(key)) return prev
        const next = new Map(prev)
        next.delete(key)
        return next
      })
      return
    }
    // Content, not identity — a grid rebuilds its merged array every render.
    let sig = ''
    try {
      sig = JSON.stringify(list)
    } catch {
      sig = String(list.length)
    }
    if (sigRef.current.get(key) === sig) return
    sigRef.current.set(key, sig)
    setRows((prev) => new Map(prev).set(key, list))
  }, [])
  return useMemo(() => ({ rows, report }), [rows, report])
}

/**
 * Client-staged (unsaved) changes to a grid's GRANDCHILD relation rows
 * (unit allocations under workflow lines), published per grid and grouped by
 * grandchild collection — so a record-scoped widget (the Deployments rollup)
 * can reflect pending rows and queued allocation edits before the parent
 * record saves. Created rows may carry literal dotted keys
 * ('workflow_line.deployment_type') giving the parent-line context when the
 * line itself is unsaved.
 */
export interface StagedRelOps {
  created: Record<string, unknown>[]
  updated: Array<{ id: string | number; values: Record<string, unknown> }>
  deleted: Array<string | number>
}

export interface StagedRelationsCtx {
  report: (gridKey: string, byCollection: Record<string, StagedRelOps> | null) => void
  byGrid: Map<string, Record<string, StagedRelOps>>
}

export const StagedRelationsContext = createContext<StagedRelationsCtx | null>(null)

export function useStagedRelations() {
  return useContext(StagedRelationsContext)
}
