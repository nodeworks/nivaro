import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Download, Loader2, X } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useApiFetchConfig, useItemEditAuth, useNivaroClient } from '../../context'
import { get } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatNumber } from '../../lib/utils'
import { downloadBlob } from '../../lib/widget-image-render'
import { ErrorNotice } from '../ErrorNotice'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { Switch } from '../ui/switch'
import {
  addKeys,
  defaultPicks,
  exportFileName,
  groupColumns,
  moveKey,
  type PeopleExportColumn,
  peopleExportQuery,
  readSavedPicks,
  savePicks,
  toggleKey
} from './people-export'

export interface PeopleExportButtonProps {
  /** The list's search text — the file holds the people the list shows. */
  search?: string
  /** The list's admin filter (`{status: {_eq: 'active'}}` …). */
  filter?: Record<string, unknown> | null
  /** Initial value of "Include suspended people" (default off). */
  includeSuspended?: boolean
  /** The redacted / hidden accounts view. */
  hidden?: boolean
  /** Initial value of "Leave out service, integration and bot accounts" (default on; always off,
   *  and not offered, in the hidden-accounts view). */
  peopleOnly?: boolean
  /** The list's sort, so the file comes out in the same order. */
  sort?: string
  className?: string
}

/**
 * Export the people list to CSV with the columns an administrator picks (not just the ones the
 * list shows), in the order they set. Host-agnostic: reads and downloads through the host's
 * Nivaro client (`GET /api/users/export/columns`, `GET /api/users/export`, administrators).
 */
export function PeopleExportButton({
  search,
  filter,
  includeSuspended,
  hidden,
  peopleOnly,
  sort,
  className
}: PeopleExportButtonProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type='button'
        size='sm'
        variant='outline'
        className={className}
        onClick={() => setOpen(true)}
        data-people-export
      >
        <Download className='mr-1.5 h-3.5 w-3.5' aria-hidden />
        Export
      </Button>
      {open && (
        <PeopleExportDialog
          onOpenChange={setOpen}
          search={search}
          filter={filter}
          includeSuspended={includeSuspended}
          hidden={hidden}
          peopleOnly={peopleOnly}
          sort={sort}
        />
      )}
    </>
  )
}

function PeopleExportDialog({
  onOpenChange,
  search,
  filter,
  includeSuspended: initialSuspended,
  hidden,
  peopleOnly: initialPeopleOnly,
  sort
}: Omit<PeopleExportButtonProps, 'className'> & { onOpenChange: (open: boolean) => void }) {
  const client = useNivaroClient()
  const fetchCfg = useApiFetchConfig()
  const { userId } = useItemEditAuth()
  const columnsQ = useQuery({
    queryKey: ['people-export-columns'],
    queryFn: () =>
      client
        .request<{ data?: PeopleExportColumn[] }>(get('/users/export/columns'))
        .then((r) => (Array.isArray(r?.data) ? r.data : [])),
    staleTime: 5 * 60_000
  })
  const columns = columnsQ.data ?? []
  const groups = useMemo(() => groupColumns(columns), [columns])
  const labelOf = useMemo(() => new Map(columns.map((c) => [c.key, c.label])), [columns])

  const [picked, setPicked] = useState<string[] | null>(null)
  // First load: the viewer's last choice, else the defaults.
  useEffect(() => {
    if (picked === null && columns.length > 0)
      setPicked(readSavedPicks(userId, columns) ?? defaultPicks(columns))
  }, [columns, picked, userId])
  const keys = picked ?? []

  const [peopleOnly, setPeopleOnly] = useState(initialPeopleOnly ?? true)
  const [includeSuspended, setIncludeSuspended] = useState(initialSuspended ?? false)
  const [exporting, setExporting] = useState(false)
  const [announce, setAnnounce] = useState('')
  const ids = useId()

  const set = (next: string[]) => setPicked(next)
  const move = (key: string, by: -1 | 1) => {
    const next = moveKey(keys, key, by)
    if (next === keys) return
    set(next)
    setAnnounce(`${labelOf.get(key) ?? key} moved to position ${next.indexOf(key) + 1}`)
  }

  async function exportCsv() {
    if (keys.length === 0 || exporting) return
    setExporting(true)
    try {
      const qs = peopleExportQuery(keys, {
        search,
        filter,
        hidden,
        includeSuspended,
        // The hidden-accounts view is an audit of every hidden account, placeholders included.
        peopleOnly: hidden ? false : peopleOnly,
        sort
      })
      const res = await fetch(`${fetchCfg.apiBase}/users/export?${qs}`, {
        headers: fetchCfg.authHeaders,
        credentials: fetchCfg.credentials
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw Object.assign(new Error('export failed'), {
          response: { status: res.status, data: body }
        })
      }
      const blob = await res.blob()
      downloadBlob(blob, exportFileName(res.headers.get('content-disposition')))
      savePicks(userId, keys)
      const n = Number(res.headers.get('x-export-rows') ?? Number.NaN)
      const truncated = res.headers.get('x-export-truncated') === '1'
      if (truncated)
        toast.message(`Exported the first ${formatNumber(n)} people`, {
          description: 'The export row limit cut the rest. Narrow the list to export them.'
        })
      else
        toast.success(
          Number.isFinite(n)
            ? `Exported ${formatNumber(n)} ${n === 1 ? 'person' : 'people'}`
            : 'People exported'
        )
      onOpenChange(false)
    } catch (err) {
      toastError(err, 'Could not export the people list', { retry: () => void exportCsv() })
    } finally {
      setExporting(false)
    }
  }

  const total = columns.length
  const matching = [
    search?.trim() ? `matching “${search.trim()}”` : null,
    filter && Object.keys(filter).length > 0 ? 'with the list’s filters' : null
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        className='flex max-h-[min(90dvh,760px)] w-[calc(100vw-2rem)] max-w-3xl flex-col overflow-hidden focus:outline-none dark:bg-card'
        data-people-export-dialog
        // Focus the dialog itself: the first control may still be loading.
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)?.focus()
        }}
      >
        <DialogHeader className='shrink-0 border-b border-slate-200 px-5 pb-4 pt-5 dark:border-border sm:px-6'>
          <DialogTitle className='pr-8 text-[15px] font-semibold text-slate-900 dark:text-slate-100'>
            Export people
          </DialogTitle>
          <DialogDescription className='text-[12.5px] leading-relaxed text-slate-600 dark:text-muted-foreground'>
            {hidden
              ? 'A CSV of the redacted and hidden accounts the list shows'
              : 'A CSV of the people the list shows'}
            {matching ? ` ${matching}` : ''}. Pick any columns, not only the visible ones, and set
            their order.
          </DialogDescription>
        </DialogHeader>

        {columnsQ.isError ? (
          <div className='p-6'>
            <ErrorNotice
              error={columnsQ.error}
              what='the export columns'
              onRetry={() => void columnsQ.refetch()}
            />
          </div>
        ) : columnsQ.isLoading || picked === null ? (
          <div className='flex items-center gap-2 p-6 text-[12.5px] text-slate-500 dark:text-muted-foreground'>
            <Loader2 className='h-4 w-4 animate-spin' aria-hidden />
            Loading columns…
          </div>
        ) : (
          <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain md:grid md:grid-cols-[minmax(0,1fr)_260px] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden'>
            {/* Picker */}
            <section
              aria-label='Columns'
              className='min-h-0 px-5 py-4 sm:px-6 md:overflow-y-auto'
              data-people-export-picker
            >
              <div className='mb-3 flex flex-wrap items-center gap-x-2 gap-y-1'>
                <p
                  className='basis-full text-[12.5px] font-medium tabular-nums text-slate-700 dark:text-slate-200 sm:mr-auto sm:basis-auto'
                  aria-live='polite'
                  data-people-export-count
                >
                  {keys.length} of {total} columns
                </p>
                <ScopeButton className='-ml-1.5 sm:ml-0' onClick={() => set(defaultPicks(columns))}>
                  Defaults
                </ScopeButton>
                <ScopeButton
                  onClick={() =>
                    set(
                      addKeys(
                        keys,
                        columns.map((c) => c.key)
                      )
                    )
                  }
                  disabled={keys.length === total}
                >
                  Select all
                </ScopeButton>
                <ScopeButton onClick={() => set([])} disabled={keys.length === 0}>
                  Clear
                </ScopeButton>
              </div>
              <div className='space-y-4'>
                {groups.map((g) => {
                  const inGroup = g.columns.map((c) => c.key)
                  const all = inGroup.every((k) => keys.includes(k))
                  return (
                    <fieldset key={g.group} data-people-export-group={g.group}>
                      <div className='mb-1.5 flex items-center justify-between gap-2 border-b border-slate-100 pb-1 dark:border-border'>
                        <legend className='text-[11.5px] font-semibold uppercase tracking-[0.04em] text-slate-500 dark:text-muted-foreground'>
                          {g.group}
                        </legend>
                        <ScopeButton
                          onClick={() =>
                            set(
                              all
                                ? keys.filter((k) => !inGroup.includes(k))
                                : addKeys(keys, inGroup)
                            )
                          }
                          aria-label={`${all ? 'Clear' : 'Select all'} in ${g.group}`}
                        >
                          {all ? 'None' : 'All'}
                        </ScopeButton>
                      </div>
                      <div className='grid grid-cols-1 gap-x-4 sm:grid-cols-2'>
                        {g.columns.map((c) => {
                          const id = `${ids}-${c.key}`
                          const on = keys.includes(c.key)
                          return (
                            <label
                              key={c.key}
                              htmlFor={id}
                              className='flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-1.5 text-[13px] text-slate-800 hover:bg-muted dark:text-slate-100'
                            >
                              <Checkbox
                                id={id}
                                checked={on}
                                onCheckedChange={(v) => set(toggleKey(keys, c.key, v === true))}
                                data-people-export-col={c.key}
                              />
                              <span className='min-w-0 truncate'>{c.label}</span>
                            </label>
                          )
                        })}
                      </div>
                    </fieldset>
                  )
                })}
              </div>
            </section>

            {/* Order */}
            <section
              aria-label='Column order'
              className='min-h-0 border-t border-slate-200 bg-slate-50 px-5 py-4 dark:border-border dark:bg-muted/30 sm:px-6 md:overflow-y-auto md:border-l md:border-t-0 md:px-4'
              data-people-export-order
            >
              <h3 className='mb-2 text-[11.5px] font-semibold uppercase tracking-[0.04em] text-slate-500 dark:text-muted-foreground'>
                In the file, in this order
              </h3>
              {keys.length === 0 ? (
                <p className='rounded-md border border-dashed border-slate-300 px-3 py-4 text-[12.5px] text-slate-600 dark:border-border dark:text-muted-foreground'>
                  No columns yet. Tick the ones the file needs.
                </p>
              ) : (
                <ol className='space-y-1'>
                  {keys.map((k, i) => {
                    const label = labelOf.get(k) ?? k
                    return (
                      <li
                        key={k}
                        className='flex items-center gap-1 rounded-md border border-slate-200 bg-white py-1 pl-2 pr-1 text-[12.5px] text-slate-800 dark:border-border dark:bg-card dark:text-slate-100'
                        data-people-export-picked={k}
                      >
                        <span className='w-5 shrink-0 text-right tabular-nums text-slate-500 dark:text-muted-foreground'>
                          {i + 1}
                        </span>
                        <span className='min-w-0 flex-1 truncate pl-1'>{label}</span>
                        <OrderButton
                          label={`Move ${label} up`}
                          disabled={i === 0}
                          onClick={() => move(k, -1)}
                        >
                          <ArrowUp aria-hidden />
                        </OrderButton>
                        <OrderButton
                          label={`Move ${label} down`}
                          disabled={i === keys.length - 1}
                          onClick={() => move(k, 1)}
                        >
                          <ArrowDown aria-hidden />
                        </OrderButton>
                        <OrderButton
                          label={`Remove ${label}`}
                          onClick={() => set(toggleKey(keys, k, false))}
                        >
                          <X aria-hidden />
                        </OrderButton>
                      </li>
                    )
                  })}
                </ol>
              )}
              <p className='sr-only' aria-live='polite'>
                {announce}
              </p>
            </section>
          </div>
        )}

        <DialogFooter className='shrink-0 flex-col items-stretch gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6'>
          <div className='flex flex-col gap-2.5'>
            {/* The hidden-accounts view exports every hidden account: neither toggle applies. */}
            {!hidden && (
              <>
                <ToggleRow
                  id={`${ids}-people`}
                  checked={peopleOnly}
                  onChange={setPeopleOnly}
                  label='Leave out service, integration and bot accounts'
                  data='people'
                />
                <ToggleRow
                  id={`${ids}-suspended`}
                  checked={includeSuspended}
                  onChange={setIncludeSuspended}
                  label='Include suspended people'
                  data='suspended'
                />
              </>
            )}
          </div>
          <div className='flex shrink-0 items-center justify-end gap-2'>
            <Button type='button' variant='outline' size='sm' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type='button'
              size='sm'
              className='bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
              disabled={keys.length === 0 || exporting || picked === null}
              onClick={() => void exportCsv()}
              data-people-export-go
            >
              {exporting ? (
                <Loader2 className='mr-1.5 h-3.5 w-3.5 animate-spin' aria-hidden />
              ) : (
                <Download className='mr-1.5 h-3.5 w-3.5' aria-hidden />
              )}
              {exporting ? 'Exporting…' : 'Export CSV'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ScopeButton({
  children,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type='button'
      className={cn(
        'rounded px-1.5 py-0.5 text-[12px] font-medium text-cyan-700 hover:bg-muted hover:text-cyan-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:cursor-default disabled:text-slate-400 disabled:hover:bg-transparent dark:text-cyan-300 dark:hover:text-cyan-200 dark:disabled:text-slate-500',
        className
      )}
      {...props}
    >
      {children}
    </button>
  )
}

function OrderButton({
  label,
  children,
  disabled,
  onClick
}: {
  label: string
  children: React.ReactNode
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type='button'
      aria-label={label}
      data-tip={label}
      disabled={disabled}
      onClick={onClick}
      className='grid h-7 w-7 shrink-0 place-items-center rounded text-slate-500 hover:bg-muted hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent dark:text-slate-400 dark:hover:text-slate-100 [&_svg]:h-3.5 [&_svg]:w-3.5'
    >
      {children}
    </button>
  )
}

function ToggleRow({
  id,
  checked,
  onChange,
  label,
  data
}: {
  id: string
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  data: string
}) {
  return (
    <div className='flex items-center gap-2.5'>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        className='h-5 w-9 [&>span]:h-4 [&>span]:w-4 [&>span]:data-[state=checked]:translate-x-4'
        data-people-export-toggle={data}
      />
      <label
        htmlFor={id}
        className='cursor-pointer text-[12.5px] text-slate-700 dark:text-slate-200'
      >
        {label}
      </label>
    </div>
  )
}
