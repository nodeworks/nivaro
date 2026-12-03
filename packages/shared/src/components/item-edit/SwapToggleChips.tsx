import { cn } from '../../lib/utils'

/**
 * The swap-group control in a field's label row: "Enter manually" / "Back" plus the Original and
 * Manual pills (green dot = that side holds a value).
 *
 * It lives on the label row, which stays ONE line so the input lines up with its neighbours
 * (FieldRow). Before 2026-12-03 the row wrapped: "Shipping Location" + its info icon + these
 * chips + the cascade icon took a second line on a two-column form and pushed the select below
 * Billing Location's. Now the chips give way first, before the label does: the pill words fold
 * to their dots, then the toggle's words truncate (full text in its tooltip and accessible name).
 */
export function SwapToggleChips({
  swapped,
  toggleLabel,
  backLabel,
  onToggle,
  primaryHasValue,
  altHasValue
}: {
  swapped: boolean
  toggleLabel?: string | null
  backLabel?: string | null
  onToggle: () => void
  primaryHasValue: boolean
  altHasValue: boolean
}) {
  const text = swapped ? (backLabel ?? 'Back') : (toggleLabel ?? 'Enter manually')
  return (
    <span
      data-swap-chips=''
      // Shrinks long before the label (shrink 50 vs 1), never below the toggle's first letters
      // and both dots.
      className='inline-flex min-w-[4.75rem] shrink-[50] items-center gap-1.5'
    >
      <button
        type='button'
        onClick={onToggle}
        title={text}
        className='inline-flex min-w-[2.25rem] shrink items-center rounded px-1.5 py-0.5 text-[10px] font-medium text-nvr-cyan transition-colors hover:bg-nvr-cyan/10'
      >
        <span className='min-w-0 truncate'>{text}</span>
      </button>
      <SidePill label='Original' hasValue={primaryHasValue} />
      <SidePill label='Manual' hasValue={altHasValue} />
    </span>
  )
}

function SidePill({ label, hasValue }: { label: string; hasValue: boolean }) {
  const said = `${label}: ${hasValue ? 'has a value' : 'empty'}`
  return (
    <span
      title={said}
      aria-label={said}
      role='img'
      // Folds to its dot (shrink 20 vs the toggle's 1): the word goes before the action does.
      className={cn(
        'inline-flex min-w-[0.875rem] shrink-[20] items-center gap-0.5 overflow-hidden rounded px-1 py-0.5 text-[9px] font-medium',
        hasValue
          ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400'
          : 'bg-slate-100 text-slate-400 dark:bg-slate-800 dark:text-slate-500'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'h-1.5 w-1.5 shrink-0 rounded-full',
          hasValue ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'
        )}
      />
      <span aria-hidden className='min-w-0 truncate'>
        {label}
      </span>
    </span>
  )
}
