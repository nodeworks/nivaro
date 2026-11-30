import { AlertTriangle, ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { type ChipTone, ToneChip } from '../hub-parts'
import { ACTION_WORDS, type CodePlan, type OpAction, type PlanOp, showValue } from './code-api'

/**
 * A Hub-as-code plan, readable: what applying the commit would add, change or delete, what is
 * only in the Hub (left alone), read-only differences, and every refusal first. `drift` words
 * it as a comparison instead of a to-do (the drift card).
 */

const TONE: Record<OpAction, ChipTone> = {
  create: 'ok',
  update: 'live',
  delete: 'down',
  not_in_repo: 'neutral',
  read_only: 'neutral'
}

const DRIFT_WORDS: Record<OpAction, string> = {
  create: 'Only in the repository',
  update: 'Different',
  delete: 'Only in the Hub',
  not_in_repo: 'Only in the Hub',
  read_only: 'Read-only, different'
}

export function PlanSummary({ plan, drift }: { plan: CodePlan; drift?: boolean }) {
  const c = plan.counts
  const parts: Array<[string, number, ChipTone]> = drift
    ? [
        ['only in the repository', c.create, 'ok'],
        ['different', c.update, 'live'],
        ['only in the Hub', c.not_in_repo + c.delete, 'neutral'],
        ['read-only differences', c.read_only, 'neutral']
      ]
    : [
        ['to add', c.create, 'ok'],
        ['to change', c.update, 'live'],
        ['to delete', c.delete, 'down'],
        ['only in the Hub (left alone)', c.not_in_repo, 'neutral'],
        ['read-only differences', c.read_only, 'neutral']
      ]
  return (
    <div className='flex flex-wrap items-center gap-1.5'>
      {parts
        .filter(([, n]) => n > 0)
        .map(([label, n, tone]) => (
          <ToneChip key={label} tone={tone}>
            <span className='tabular-nums'>{n}</span> {label}
          </ToneChip>
        ))}
      <span className='text-[12px] text-slate-500 tabular-nums dark:text-muted-foreground'>
        {c.unchanged} unchanged
      </span>
      {plan.refusals.length > 0 && (
        <ToneChip tone='down' icon={AlertTriangle}>
          {plan.refusals.length} refused
        </ToneChip>
      )}
    </div>
  )
}

function Changes({ op }: { op: PlanOp }) {
  if (op.action === 'update' || (op.action === 'read_only' && op.changes.length))
    return (
      <dl className='m-0 mt-1.5 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]'>
        {op.changes.map((c) => (
          <div key={c.field} className='contents'>
            <dt className='font-mono text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              {c.field}
            </dt>
            <dd className='m-0 min-w-0 break-words text-slate-700 dark:text-slate-200'>
              <span className='text-slate-500 line-through decoration-slate-400/70 dark:text-muted-foreground'>
                {showValue(c.before)}
              </span>
              <ArrowRight
                aria-hidden
                className='mx-1.5 inline h-3 w-3 align-[-1px] text-slate-400'
              />
              <span className='sr-only'> becomes </span>
              <span className='font-medium text-slate-900 dark:text-foreground'>
                {showValue(c.after)}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    )
  const data = op.action === 'create' ? op.after : op.before
  if (!data) return null
  const entries = Object.entries(data).filter(([, v]) => v !== null && v !== undefined)
  if (!entries.length) return null
  return (
    <details className='mt-1 text-[12px]'>
      <summary className='cursor-pointer select-none text-slate-500 hover:text-slate-700 dark:text-muted-foreground dark:hover:text-foreground'>
        {entries.length} field{entries.length === 1 ? '' : 's'}
      </summary>
      <dl className='m-0 mt-1 grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-1'>
        {entries.map(([k, v]) => (
          <div key={k} className='contents'>
            <dt className='font-mono text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              {k}
            </dt>
            <dd className='m-0 min-w-0 break-words text-slate-700 dark:text-slate-200'>
              {showValue(v)}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

function OpRow({ op, drift }: { op: PlanOp; drift?: boolean }) {
  return (
    <li className='px-4 py-2.5'>
      <div className='flex flex-wrap items-center gap-2'>
        <ToneChip tone={TONE[op.action]} compact>
          {drift ? DRIFT_WORDS[op.action] : ACTION_WORDS[op.action]}
        </ToneChip>
        <span className='min-w-0 text-[13px] text-slate-900 dark:text-foreground'>{op.label}</span>
      </div>
      <Changes op={op} />
      {!drift && op.confirm_why && (
        <p className='m-0 mt-1 text-[11px] text-slate-500 dark:text-muted-foreground'>
          Needs a person’s confirm, even with auto-apply: {op.confirm_why}
        </p>
      )}
    </li>
  )
}

export function PlanView({ plan, drift }: { plan: CodePlan; drift?: boolean }) {
  const applied = plan.ops.filter(
    (o) => o.action === 'create' || o.action === 'update' || o.action === 'delete'
  )
  const quiet = plan.ops.filter((o) => o.action === 'not_in_repo' || o.action === 'read_only')
  return (
    <div className='space-y-3'>
      <PlanSummary plan={plan} drift={drift} />
      {plan.refusals.length > 0 && (
        <div
          role='alert'
          className='rounded-md border border-red-200 bg-red-50 px-3 py-2.5 dark:border-red-900/60 dark:bg-red-950/30'
        >
          <p className='m-0 text-[12px] font-semibold text-red-800 dark:text-red-300'>
            Nothing is applied until these are fixed in the repository
          </p>
          <ul className='m-0 mt-1.5 list-disc space-y-1 pl-4 text-[12px] text-red-800 dark:text-red-200'>
            {plan.refusals.slice(0, 40).map((r, i) => (
              <li key={`${r.code}-${i}`}>{r.message}</li>
            ))}
            {plan.refusals.length > 40 && <li>… and {plan.refusals.length - 40} more</li>}
          </ul>
        </div>
      )}
      {applied.length > 0 ? (
        <ul className='m-0 list-none divide-y divide-slate-100 rounded-md border border-slate-200 p-0 dark:divide-border dark:border-border'>
          {applied.map((o) => (
            <OpRow key={o.id} op={o} drift={drift} />
          ))}
        </ul>
      ) : (
        <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
          {drift
            ? 'The repository and the Hub hold the same setup.'
            : 'Applying this commit changes nothing in the Hub.'}
        </p>
      )}
      {quiet.length > 0 && (
        <details className='rounded-md border border-slate-200 dark:border-border'>
          <summary
            className={cn(
              'cursor-pointer select-none px-4 py-2 text-[12px] text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-muted'
            )}
          >
            {quiet.length} left alone — only in the Hub, or read-only here
          </summary>
          <ul className='m-0 list-none divide-y divide-slate-100 border-t border-slate-200 p-0 dark:divide-border dark:border-border'>
            {quiet.map((o) => (
              <OpRow key={o.id} op={o} drift={drift} />
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
