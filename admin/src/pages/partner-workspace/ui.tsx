import * as PopoverPrimitive from '@radix-ui/react-popover'
import { AlertTriangle, Check, ChevronRight, ChevronsUpDown, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

/** Shared building blocks for the partner workspace tabs (one visual vocabulary across tabs). */

export const PRIMARY = 'bg-nvr-cyan text-white hover:bg-nvr-cyan/90'

/** A titled region of a tab: a hairline-bordered block, never a card inside a card. */
export function Section({
  title,
  description,
  actions,
  children,
  className
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section
      className={cn(
        'rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card',
        className
      )}
    >
      <header className='flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 px-4 py-3 dark:border-border'>
        <div className='min-w-0'>
          <h3 className='text-[13px] font-semibold text-slate-900 dark:text-foreground'>{title}</h3>
          {description && (
            <p className='mt-0.5 max-w-[70ch] text-[12px] text-slate-500 dark:text-muted-foreground'>
              {description}
            </p>
          )}
        </div>
        {actions && <div className='flex shrink-0 items-center gap-2'>{actions}</div>}
      </header>
      {children}
    </section>
  )
}

export function FieldLabel({ children, hint }: { children: ReactNode; hint?: ReactNode }) {
  return (
    <div className='mb-1.5'>
      <div className='text-[12px] font-medium text-slate-700 dark:text-foreground'>{children}</div>
      {hint && (
        <p className='mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground'>{hint}</p>
      )}
    </div>
  )
}

const PILL: Record<string, string> = {
  active:
    'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-900',
  open: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-900',
  pending:
    'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-900',
  waiting:
    'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-900',
  disabled:
    'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-muted dark:text-muted-foreground dark:ring-border',
  revoked:
    'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-muted dark:text-muted-foreground dark:ring-border',
  expired:
    'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-muted dark:text-muted-foreground dark:ring-border',
  used: 'bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-900'
}

/** Plain words for the stored statuses ("disabled" reads as "Turned off" to staff). */
const PILL_LABEL: Record<string, string> = {
  active: 'Active',
  pending: 'Pending',
  disabled: 'Turned off',
  revoked: 'Cancelled',
  expired: 'Expired',
  used: 'Accepted',
  open: 'Sent',
  waiting: 'Needs approval'
}

export function StatusPill({ status, label }: { status: string; label?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset',
        PILL[status] ?? PILL.disabled
      )}
    >
      {label ?? PILL_LABEL[status] ?? status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  )
}

/**
 * Settings most people never change, folded away. The summary line says what they are set to now,
 * so a closed fold still tells the truth.
 */
export function Advanced({
  summary,
  defaultOpen,
  bare,
  children
}: {
  summary: ReactNode
  defaultOpen?: boolean
  /** Inside a bordered section already: no border of its own (never a card in a card). */
  bare?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(!!defaultOpen)
  return (
    <div
      className={cn(
        !bare && 'rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card'
      )}
    >
      <button
        type='button'
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'flex w-full items-start gap-2 rounded-lg text-left transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan dark:hover:bg-muted/50',
          bare ? '-mx-2 w-[calc(100%+1rem)] px-2 py-2' : 'px-4 py-3'
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            'mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500 transition-transform duration-200 ease-out motion-reduce:transition-none dark:text-muted-foreground',
            open && 'rotate-90'
          )}
        />
        <span className='min-w-0'>
          <span className='block text-[13px] font-semibold text-slate-900 dark:text-foreground'>
            Advanced
          </span>
          <span className='mt-0.5 block text-[12px] text-slate-500 dark:text-muted-foreground'>
            {summary}
          </span>
        </span>
      </button>
      {open && (
        <div
          className={cn(
            'space-y-5',
            bare ? 'pt-3' : 'border-t border-slate-100 p-4 dark:border-border'
          )}
        >
          {children}
        </div>
      )}
    </div>
  )
}

/** An amber note (config that works but deserves a second look). */
export function WarningNote({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role='note'
      className={cn(
        'flex gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200',
        className
      )}
    >
      <AlertTriangle className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
      <div className='min-w-0 space-y-0.5'>{children}</div>
    </div>
  )
}

/** Empty state that says what goes here and how to add it. */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className='px-4 py-8 text-center'>
      <p className='text-[13px] font-medium text-slate-700 dark:text-foreground'>{title}</p>
      {children && (
        <p className='mx-auto mt-1 max-w-[52ch] text-[12px] text-slate-500 dark:text-muted-foreground'>
          {children}
        </p>
      )}
    </div>
  )
}

export interface PickOption {
  value: string
  label: string
  hint?: string
  /** Shown as an amber triangle with this text on the option and on its chip. */
  warning?: string | null
}

/** Searchable multi-select: removable chips beside the trigger, a checklist in the popover. */
export function MultiPicker({
  value,
  onChange,
  options,
  placeholder,
  emptyText = 'Nothing to pick',
  disabled,
  ariaLabel
}: {
  value: string[]
  onChange: (next: string[]) => void
  options: PickOption[]
  placeholder: string
  emptyText?: string
  disabled?: boolean
  ariaLabel: string
}) {
  const [open, setOpen] = useState(false)
  const byValue = new Map(options.map((o) => [o.value.toLowerCase(), o]))
  const toggle = (v: string) =>
    onChange(
      value.some((x) => x.toLowerCase() === v.toLowerCase())
        ? value.filter((x) => x.toLowerCase() !== v.toLowerCase())
        : [...value, v]
    )
  const remove = (v: string) => onChange(value.filter((x) => x.toLowerCase() !== v.toLowerCase()))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/* The whole box anchors the list; each chip's × is its own button (Tab, Enter/Space), and
          Backspace on the trigger takes the last chip off. */}
      <PopoverPrimitive.Anchor asChild>
        <div
          className={cn(
            'flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1 text-[12px] transition-colors focus-within:ring-2 focus-within:ring-nvr-cyan',
            disabled
              ? 'cursor-not-allowed opacity-50'
              : 'hover:border-slate-300 dark:hover:border-slate-600'
          )}
        >
          {value.map((v) => {
            const o = byValue.get(v.toLowerCase())
            const name = o?.label ?? v
            return (
              <span
                key={v}
                className={cn(
                  'inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px]',
                  o?.warning
                    ? 'bg-amber-50 text-amber-900 ring-1 ring-inset ring-amber-200 dark:bg-amber-950/40 dark:text-amber-200 dark:ring-amber-900'
                    : o
                      ? 'bg-slate-100 text-slate-700 dark:bg-muted dark:text-foreground'
                      : 'bg-red-50 text-red-700 ring-1 ring-inset ring-red-200 dark:bg-red-950/40 dark:text-red-300 dark:ring-red-900'
                )}
                data-tip={o?.warning ?? (o ? undefined : 'This field no longer exists')}
              >
                {o?.warning && <AlertTriangle className='h-3 w-3 shrink-0' aria-hidden />}
                <span className='truncate'>{name}</span>
                {!disabled && (
                  <button
                    type='button'
                    aria-label={`Remove ${name}`}
                    onClick={() => remove(v)}
                    className='-mr-0.5 rounded opacity-60 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-current'
                  >
                    <X className='h-3 w-3' />
                  </button>
                )}
              </span>
            )
          })}
          <PopoverTrigger asChild>
            <button
              type='button'
              role='combobox'
              aria-expanded={open}
              aria-label={ariaLabel}
              disabled={disabled}
              onKeyDown={(e) => {
                if (e.key === 'Backspace' && value.length && !disabled) {
                  e.preventDefault()
                  remove(value[value.length - 1])
                }
              }}
              className='flex min-w-[96px] flex-1 items-center justify-between gap-1.5 self-stretch text-left focus-visible:outline-none disabled:cursor-not-allowed'
            >
              <span className='truncate text-muted-foreground'>
                {value.length === 0 ? placeholder : ''}
              </span>
              <ChevronsUpDown className='h-3 w-3 shrink-0 opacity-50' aria-hidden />
            </button>
          </PopoverTrigger>
        </div>
      </PopoverPrimitive.Anchor>
      <PopoverContent className='w-[min(320px,calc(100vw-32px))] p-0' align='start'>
        <Command>
          <CommandInput placeholder='Search…' className='h-8 text-[12px]' />
          <CommandList>
            <CommandEmpty className='py-3 text-center text-[12px] text-muted-foreground'>
              {emptyText}
            </CommandEmpty>
            <CommandGroup>
              {options.map((o) => {
                const on = value.some((x) => x.toLowerCase() === o.value.toLowerCase())
                return (
                  <CommandItem
                    key={o.value}
                    value={`${o.label} ${o.value}`}
                    onSelect={() => toggle(o.value)}
                    className='items-start text-[12px]'
                  >
                    <Check
                      className={cn(
                        'mr-2 mt-0.5 h-3 w-3 shrink-0',
                        on ? 'opacity-100' : 'opacity-0'
                      )}
                    />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate'>{o.label}</span>
                      {(o.hint || o.warning) && (
                        <span
                          className={cn(
                            'block text-[11px]',
                            o.warning
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-muted-foreground'
                          )}
                        >
                          {o.warning ?? o.hint}
                        </span>
                      )}
                    </span>
                    {o.warning && (
                      <AlertTriangle
                        className='ml-1 mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400'
                        aria-hidden
                      />
                    )}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/** Searchable single-select with an optional "none" entry. */
export function Picker({
  value,
  onChange,
  options,
  placeholder,
  noneLabel,
  disabled,
  ariaLabel,
  onSearch,
  className
}: {
  value: string
  onChange: (v: string) => void
  options: PickOption[]
  placeholder: string
  /** When given, an entry that clears the value. */
  noneLabel?: string
  disabled?: boolean
  ariaLabel: string
  /** Server-side search: the list is the answer, the popover does not filter it again. */
  onSearch?: (q: string) => void
  className?: string
}) {
  const [open, setOpen] = useState(false)
  // With a server search the picked option can drop out of the list; its label is remembered.
  const [known, setKnown] = useState<Record<string, string>>({})
  const selected = options.find((o) => o.value === value)
  const shown = selected?.label ?? known[value]
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          role='combobox'
          aria-expanded={open}
          aria-label={ariaLabel}
          disabled={disabled}
          className={cn('h-9 w-full justify-between px-2 text-[12px] font-normal', className)}
        >
          <span className={cn('truncate', !value && 'text-muted-foreground')}>
            {shown ?? (value || placeholder)}
          </span>
          <ChevronsUpDown className='ml-1 h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[min(320px,calc(100vw-32px))] p-0' align='start'>
        <Command shouldFilter={!onSearch}>
          <CommandInput
            placeholder='Search…'
            className='h-8 text-[12px]'
            onValueChange={onSearch}
          />
          <CommandList>
            <CommandEmpty className='py-3 text-center text-[12px] text-muted-foreground'>
              No matches
            </CommandEmpty>
            <CommandGroup>
              {noneLabel && (
                <CommandItem
                  value='__none__'
                  onSelect={() => {
                    onChange('')
                    setOpen(false)
                  }}
                  className='text-[12px] text-muted-foreground'
                >
                  <Check className={cn('mr-2 h-3 w-3', value ? 'opacity-0' : 'opacity-100')} />
                  {noneLabel}
                </CommandItem>
              )}
              {options.map((o) => (
                <CommandItem
                  key={o.value}
                  value={`${o.label} ${o.value}`}
                  onSelect={() => {
                    setKnown((k) => ({ ...k, [o.value]: o.label }))
                    onChange(o.value)
                    setOpen(false)
                  }}
                  className='text-[12px]'
                >
                  <Check
                    className={cn(
                      'mr-2 h-3 w-3 shrink-0',
                      o.value === value ? 'opacity-100' : 'opacity-0'
                    )}
                  />
                  <span className='min-w-0 flex-1 truncate'>{o.label}</span>
                  {o.hint && (
                    <span className='ml-2 shrink-0 font-mono text-[10px] text-muted-foreground'>
                      {o.hint}
                    </span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/**
 * A table inside a section. Action tables fit a phone by hiding secondary columns (`WIDE`);
 * read-only tables (`scroll`) keep every column and scroll sideways inside their section.
 */
export function TableShell({ children, scroll }: { children: ReactNode; scroll?: boolean }) {
  return (
    <div className='relative overflow-x-auto'>
      <table className={cn('w-full border-collapse text-[12px]', scroll && 'min-w-[560px]')}>
        {children}
      </table>
    </div>
  )
}

/** A column shown from the sm breakpoint up. */
export const WIDE = 'hidden sm:table-cell'

export const TH =
  'border-b border-slate-100 px-3 py-2 text-left sm:px-4 text-[11px] font-medium text-slate-500 dark:border-border dark:text-muted-foreground'
export const TD =
  'border-b border-slate-100 px-3 py-2.5 align-middle sm:px-4 text-slate-700 dark:border-border dark:text-foreground'
