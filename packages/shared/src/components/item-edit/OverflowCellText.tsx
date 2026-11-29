import { cn } from '../../lib/utils'
import { useOverflowTip } from '../TipLayer'

/** A grid cell's text: cut to the column with an ellipsis, and the full value
 *  on hover only when the column actually cuts it (any width). */
export function OverflowCellText({ text, className }: { text: string; className?: string }) {
  const ref = useOverflowTip<HTMLSpanElement>(text)
  return (
    <span ref={ref} className={cn('block truncate', className)}>
      {text}
    </span>
  )
}
