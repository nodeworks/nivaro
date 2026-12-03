import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Trash2 } from 'lucide-react'
import type React from 'react'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cn } from '../../lib/utils'

/**
 * The line grid's row editor on a phone (bids walk I4).
 *
 * Inside the table the editor is a full-width row of a grid that scrolls sideways — on a 390 px
 * screen that put most fields and Save 600+ px off to the right. On a phone the same editor body
 * opens here instead: a bottom sheet the width of the screen, fields stacked in a body that
 * scrolls on its own, Delete / Cancel / Save in a footer that never scrolls away.
 *
 * It is still the row's editor: the content carries `data-o2m-editing` and is a [role=dialog],
 * which the grid's "click outside commits" checks count as inside. The dimmed overlay is NOT
 * inside a [role=dialog], so a press on it is an outside press for the grid's capture-phase
 * mousedown listener and saves the line, as a click outside does on a desktop — where the
 * browser sends a mousedown (Android; iOS Safari sends none for a tap on a layer with no click
 * handler, so there the person uses Save or Cancel). The sheet itself never closes on it.
 * Escape commits unless a picker inside has it.
 *
 * Always portaled to document.body, at z-[115] (shared Sheet z-[100], Dialog z-[110], efp-new
 * z-modal 55). Not into the host [role=dialog]: shared DialogContent carries a static
 * translate(-50%,-50%), and a transformed ancestor is the containing block of `fixed` children —
 * the overlay covered only the dialog and the sheet sat at its width (rereview I1). On body a
 * Radix host still behaves: Radix's layer stack gives the NEWEST modal layer pointer events
 * (its overlay sets pointer-events:auto, the host's layer goes none), and the host never
 * dismisses on a press or focus in the sheet because the sheet sits inside the host's React
 * tree (DismissableLayer's onPointerDownCapture / onFocusCapture). Behind the host it caught
 * the host's taps unseen (review C1) — z-[115] is what keeps it on top.
 *
 * On close, focus goes back to the line's row.
 */
export function PhoneRowEditorSheet({
  title,
  saveLabel,
  saving,
  onSave,
  onCancel,
  onDelete,
  children
}: {
  title: ReactNode
  saveLabel: string
  saving: boolean
  onSave: () => void
  onCancel: () => void
  /** A saved line: a two-press Delete in the footer (a thumb lands on it by accident). */
  onDelete?: (e: React.MouseEvent) => void
  children: ReactNode
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  // The row this editor belongs to (focus goes back to it on close).
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const rowKeyRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    rowKeyRef.current =
      anchorRef.current?.closest('[data-o2m-row]')?.getAttribute('data-o2m-row') ?? null
  }, [])
  const [deleteArmed, setDeleteArmed] = useState(false)
  useEffect(() => {
    if (!deleteArmed) return
    const t = setTimeout(() => setDeleteArmed(false), 3000)
    return () => clearTimeout(t)
  }, [deleteArmed])
  return (
    <>
      <span ref={anchorRef} hidden />
      <DialogPrimitive.Root open modal>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay
            data-row-sheet-overlay=''
            className='fixed inset-0 z-[115] bg-slate-950/40 data-[state=open]:animate-in data-[state=open]:fade-in-0 dark:bg-black/60'
          />
          <DialogPrimitive.Content
            data-o2m-editing=''
            aria-describedby={undefined}
            onOpenAutoFocus={(e) => {
              // Focusing the first field would pop the keyboard over half the sheet before the
              // person has seen the line. Focus stays inside the sheet, on its body.
              e.preventDefault()
              bodyRef.current?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              restoreRowFocus(rowKeyRef.current)
            }}
            // The grid's document listener already treats a press on the page behind as "outside"
            // and saves; closing here as well would save twice.
            onPointerDownOutside={(e) => e.preventDefault()}
            onInteractOutside={(e) => e.preventDefault()}
            onEscapeKeyDown={(e) => {
              e.preventDefault()
              const t = e.target as HTMLElement | null
              if (
                t?.closest?.(
                  '[data-nvr-combobox-panel],[role="listbox"],[aria-expanded="true"],[data-radix-popper-content-wrapper]'
                )
              )
                return
              onSave()
            }}
            className='fixed inset-x-0 bottom-0 z-[115] flex max-h-[min(88dvh,calc(100dvh-3rem))] flex-col rounded-t-2xl border-t border-slate-200 bg-white shadow-[0_-12px_40px_-12px_rgba(15,23,42,0.45)] outline-none data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom data-[state=open]:duration-300 dark:border-border dark:bg-card'
          >
            <div className='flex shrink-0 flex-col items-center gap-2 px-4 pt-2 pb-2.5'>
              <span aria-hidden className='h-1 w-9 rounded-full bg-slate-200 dark:bg-slate-700' />
              <DialogPrimitive.Title className='w-full truncate text-[13px] font-semibold text-slate-800 dark:text-slate-100'>
                {title}
              </DialogPrimitive.Title>
            </div>
            <div
              ref={bodyRef}
              tabIndex={-1}
              data-row-sheet-body=''
              className='min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-slate-100 px-4 py-3 outline-none dark:border-border'
            >
              {children}
            </div>
            <div
              data-row-sheet-footer=''
              className='flex shrink-0 items-center gap-2 border-t border-slate-100 bg-white px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] dark:border-border dark:bg-card'
            >
              {onDelete && (
                <button
                  type='button'
                  aria-label={deleteArmed ? 'Tap again to delete this line' : undefined}
                  data-armed={deleteArmed ? '' : undefined}
                  onClick={(e) => {
                    if (!deleteArmed) {
                      setDeleteArmed(true)
                      return
                    }
                    setDeleteArmed(false)
                    onDelete(e)
                  }}
                  className={cn(
                    'inline-flex h-10 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-colors',
                    deleteArmed
                      ? 'bg-red-600 text-white hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600'
                      : 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20'
                  )}
                >
                  {deleteArmed && <Trash2 className='h-3.5 w-3.5' aria-hidden />}
                  {deleteArmed ? 'Delete?' : 'Delete'}
                </button>
              )}
              <button
                type='button'
                onClick={onCancel}
                className='ml-auto inline-flex h-10 items-center rounded-md px-3.5 text-[13px] font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-muted'
              >
                Cancel
              </button>
              <button
                type='button'
                disabled={saving}
                onClick={onSave}
                className='inline-flex h-10 min-w-[5.5rem] items-center justify-center rounded-md bg-nvr-cyan px-4 text-[13px] font-semibold text-white transition-[filter] hover:brightness-110 disabled:opacity-60'
              >
                {saving ? 'Saving…' : saveLabel}
              </button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  )
}

/** After the sheet closes the row re-renders from editor back to cells: focus its row (made
 *  focusable for that one visit) so keyboard and screen-reader users land where they were. */
function restoreRowFocus(rowKey: string | null) {
  if (!rowKey || typeof document === 'undefined') return
  const go = () => {
    const sel = `[data-o2m-row="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(rowKey) : rowKey}"]`
    const row = document.querySelector<HTMLElement>(sel)
    if (!row) return
    if (!row.hasAttribute('tabindex')) {
      row.setAttribute('tabindex', '-1')
      row.addEventListener('blur', () => row.removeAttribute('tabindex'), { once: true })
    }
    row.focus({ preventScroll: true })
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go)
  else setTimeout(go, 0)
}
