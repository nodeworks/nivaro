import { AlertTriangle, CheckCircle2, ClipboardPaste, Loader2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { describeError } from '../../lib/error-message'
import { cn } from '../../lib/utils'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import {
  type PasteKind,
  type PasteLookup,
  type PastePlan,
  type PasteRowsConfig,
  parsePastedRows,
  planPastedRows,
  textsToMatch
} from './grid-paste'

/** What the grid answers for one written row: null = written, else the server's refusal. */
export type PasteWriteResult = Array<{ line: number; error: unknown | null }>

/**
 * Paste rows (inline-table `paste_rows`): a paste box, then what each pasted line becomes —
 * the rows that will be added and the lines left out with the reason — before anything is
 * written. The grid owns the lookups and the writes (its own write path, staged or immediate),
 * so every row goes through the same checks as a row typed in by hand.
 */
export function PasteRowsDialog({
  open,
  onOpenChange,
  config,
  kinds,
  labels,
  lookup,
  onAdd
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  config: PasteRowsConfig
  kinds: Record<string, PasteKind>
  labels: Record<string, string>
  /** Per match field, the related rows whose match field is one of `texts`. */
  lookup: (field: string, texts: string[]) => Promise<Array<Record<string, unknown>>>
  /** Write the rows; answers per line whether it was written. */
  onAdd: (rows: PastePlan['ready']) => Promise<PasteWriteResult>
}) {
  const [text, setText] = useState('')
  const [plan, setPlan] = useState<PastePlan | null>(null)
  const [headerSkipped, setHeaderSkipped] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [refused, setRefused] = useState<Array<{ line: number; label: string; reason: string }>>([])
  const [added, setAdded] = useState(0)
  const asked = useRef(0)
  // The host builds these each render: the checks key on their content, the lookup on a ref.
  const lookupRef = useRef(lookup)
  lookupRef.current = lookup
  const shapeKey = JSON.stringify([config, kinds, labels])
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the content (shapeKey)
  const shape = useMemo(() => ({ config, kinds, labels }), [shapeKey])

  useEffect(() => {
    if (!open) return
    setText('')
    setPlan(null)
    setHeaderSkipped(false)
    setCheckError(null)
    setRefused([])
    setAdded(0)
  }, [open])

  const parsed = useMemo(
    () =>
      text.trim() ? parsePastedRows(text, shape.config.columns, shape.kinds, shape.labels) : null,
    [text, shape]
  )

  // Look the codes up a moment after the paste settles; only the newest ask lands.
  useEffect(() => {
    if (!parsed) {
      setPlan(null)
      return
    }
    const n = ++asked.current
    setChecking(true)
    setCheckError(null)
    const t = window.setTimeout(async () => {
      try {
        const wanted = textsToMatch(parsed, shape.config.match ?? {})
        const answers: PasteLookup = {}
        for (const [field, texts] of Object.entries(wanted))
          answers[field] = texts.length ? await lookupRef.current(field, texts) : []
        if (n !== asked.current) return
        setPlan(planPastedRows(parsed, shape.config, shape.kinds, answers, shape.labels))
        setHeaderSkipped(parsed.headerSkipped)
      } catch (err) {
        if (n !== asked.current) return
        setPlan(null)
        setCheckError(describeError(err, 'The pasted codes could not be checked').title)
      } finally {
        if (n === asked.current) setChecking(false)
      }
    }, 250)
    return () => window.clearTimeout(t)
  }, [parsed, shape])

  const ready = plan?.ready ?? []
  const left = [...(plan?.left ?? []), ...refused].sort((a, b) => a.line - b.line)
  const noun = (n: number) => (n === 1 ? 'line' : 'lines')

  async function add() {
    if (!ready.length || adding) return
    setAdding(true)
    try {
      const results = await onAdd(ready)
      const byLine = new Map(ready.map((r) => [r.line, r]))
      const failed = results.filter((r) => r.error != null)
      setAdded((n) => n + results.length - failed.length)
      if (failed.length === 0) {
        onOpenChange(false)
        return
      }
      // Keep the dialog open on the refused lines, in the server's words.
      setRefused((prev) => [
        ...prev,
        ...failed.map((f) => ({
          line: f.line,
          label: byLine.get(f.line)?.label ?? '',
          reason: describeError(f.error, 'Not added').title
        }))
      ])
      // What was written is on the grid now; only the refusals stay listed.
      setPlan((p) => (p ? { ready: [], left: p.left } : p))
    } finally {
      setAdding(false)
    }
  }

  const columnsText = config.columns.map((c) => labels[c] ?? c).join(', then ')

  return (
    <Dialog open={open} onOpenChange={(o) => !adding && onOpenChange(o)}>
      <DialogContent className='max-w-2xl dark:bg-card' data-o2m-editing=''>
        <DialogHeader>
          <DialogTitle>{config.label ?? 'Paste rows'}</DialogTitle>
          <DialogDescription>
            {config.hint ??
              `Copy the columns from a spreadsheet — ${columnsText} — and paste them here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='flex max-h-[62vh] flex-col gap-3 overflow-y-auto'>
          <label className='flex flex-col gap-1'>
            <span className='text-[11px] font-medium text-slate-500 dark:text-slate-400'>
              Pasted rows · {columnsText}
            </span>
            <textarea
              autoFocus
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                setRefused([])
              }}
              rows={6}
              spellCheck={false}
              placeholder={'1001b\t2\n3001a\t1'}
              className='w-full resize-y rounded-md border border-slate-300 bg-white px-2.5 py-2 font-mono text-[12px] text-slate-800 outline-none focus:border-nvr-cyan focus:ring-2 focus:ring-nvr-cyan/20 dark:border-border dark:bg-background dark:text-slate-100'
            />
          </label>

          {checking && (
            <p className='flex items-center gap-1.5 text-[12px] text-slate-500 dark:text-slate-400'>
              <Loader2 className='h-3.5 w-3.5 animate-spin' aria-hidden='true' />
              Checking the pasted rows…
            </p>
          )}
          {checkError && (
            <p role='alert' className='text-[12px] text-red-600 dark:text-red-400'>
              {checkError}
            </p>
          )}

          {plan && !checking && (
            <div className='flex flex-col gap-3' aria-live='polite'>
              {headerSkipped && (
                <p className='text-[11.5px] text-slate-500 dark:text-slate-400'>
                  The first line looked like column headings and was left out.
                </p>
              )}
              <section aria-label='Rows to add' className='flex flex-col gap-1'>
                <h3 className='flex items-center gap-1.5 text-[12px] font-semibold text-slate-700 dark:text-slate-200'>
                  <CheckCircle2
                    className='h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400'
                    aria-hidden='true'
                  />
                  {ready.length} {noun(ready.length)} ready to add
                </h3>
                {ready.length > 0 && (
                  <ul className='max-h-40 overflow-y-auto rounded-md border border-slate-200 bg-white text-[12px] dark:border-border dark:bg-background'>
                    {ready.map((r) => (
                      <li
                        key={r.line}
                        className='flex gap-2 border-b border-slate-100 px-2.5 py-1 last:border-0 dark:border-border'
                      >
                        <span className='w-10 shrink-0 tabular-nums text-slate-400'>#{r.line}</span>
                        <span className='min-w-0 truncate text-slate-700 dark:text-slate-200'>
                          {r.label}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {left.length > 0 && (
                <section aria-label='Lines not added' className='flex flex-col gap-1'>
                  <h3 className='flex items-center gap-1.5 text-[12px] font-semibold text-amber-800 dark:text-amber-300'>
                    <AlertTriangle className='h-3.5 w-3.5' aria-hidden='true' />
                    {left.length} {noun(left.length)} not added
                  </h3>
                  <ul className='max-h-48 overflow-y-auto rounded-md border border-amber-200 bg-amber-50 text-[12px] dark:border-amber-500/30 dark:bg-amber-500/10'>
                    {left.map((r) => (
                      <li
                        key={`${r.line}:${r.reason}`}
                        className='flex flex-wrap gap-x-2 border-b border-amber-100 px-2.5 py-1 last:border-0 dark:border-amber-500/20'
                      >
                        <span className='w-10 shrink-0 tabular-nums text-amber-700/70 dark:text-amber-300/70'>
                          #{r.line}
                        </span>
                        <span className='min-w-0 font-medium text-amber-950 dark:text-amber-100'>
                          {r.label || '(empty)'}
                        </span>
                        <span className='min-w-0 text-amber-800 dark:text-amber-200'>
                          {r.reason}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
          {added > 0 && (
            <p className='text-[12px] text-emerald-700 dark:text-emerald-300'>
              {added} {noun(added)} added.
            </p>
          )}
        </DialogBody>
        <DialogFooter className='items-center'>
          <span className='mr-auto flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400'>
            <ClipboardPaste className='h-3 w-3' aria-hidden='true' />
            Lines not added are never written.
          </span>
          <button
            type='button'
            disabled={adding}
            onClick={() => onOpenChange(false)}
            className='rounded px-3 py-1.5 text-[12px] text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-muted'
          >
            {added > 0 ? 'Close' : 'Cancel'}
          </button>
          <button
            type='button'
            disabled={adding || checking || ready.length === 0}
            onClick={() => void add()}
            className={cn(
              'inline-flex items-center gap-1.5 rounded bg-nvr-cyan px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50'
            )}
          >
            {adding && <Loader2 className='h-3.5 w-3.5 animate-spin' aria-hidden='true' />}
            {adding ? 'Adding…' : `Add ${ready.length} ${noun(ready.length)}`}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
