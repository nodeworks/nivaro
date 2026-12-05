import { useMutation } from '@tanstack/react-query'
import { Eye, Lock } from 'lucide-react'
import type React from 'react'
import { useNivaroClient } from '../../context'
import { post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { PartnerThreadBadge } from './PartnerThreadBadge'
import type { PartnerThread } from './partner-threads'
import { partnerPlainText } from './partner-threads'

/**
 * The thread switch above a record's comments when partner organisations wrote on it: the
 * internal thread first, then one tab per organisation (its badge + how many comments). Wraps
 * onto a second line on a phone rather than scrolling sideways.
 */
export function PartnerThreadTabs({
  threads,
  internalCount,
  current,
  onPick
}: {
  threads: PartnerThread[]
  internalCount: number
  /** null = the internal thread. */
  current: string | null
  onPick: (orgId: string | null) => void
}) {
  const tab = (
    key: string,
    selected: boolean,
    pick: () => void,
    label: React.ReactNode,
    count: number,
    tip: string
  ) => (
    <button
      key={key}
      type='button'
      aria-pressed={selected}
      data-partner-thread-tab={key}
      data-tip={tip}
      onClick={pick}
      className={cn(
        'inline-flex min-h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
        selected
          ? 'border-slate-400 bg-white text-slate-900 shadow-sm dark:border-slate-500 dark:bg-white/[0.07] dark:text-slate-100'
          : 'border-transparent text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/[0.04] dark:hover:text-slate-200'
      )}
    >
      {label}
      <span className='tabular-nums text-[10.5px] opacity-70'>{count}</span>
    </button>
  )
  return (
    // Plain toggle buttons (aria-pressed) in a labelled group: one press shows that thread.
    <fieldset
      aria-label='Comment threads'
      data-partner-thread-tabs=''
      className='m-0 mb-3 flex min-w-0 flex-wrap items-center gap-1 border-0 p-0'
    >
      {tab(
        'internal',
        current === null,
        () => onPick(null),
        <span className='inline-flex items-center gap-1'>
          <Lock className='h-3 w-3' aria-hidden />
          Internal
        </span>,
        internalCount,
        'Only people in your organisation see this thread'
      )}
      {threads.map((t) =>
        tab(
          t.orgId,
          current !== null && current.toLowerCase() === t.orgId.toLowerCase(),
          () => onPick(t.orgId),
          <PartnerThreadBadge
            name={t.name}
            tip={`People at ${t.name} see this thread`}
            className='border-transparent dark:border-transparent'
          />,
          t.count,
          `People at ${t.name} see this thread`
        )
      )}
    </fieldset>
  )
}

/**
 * The reply box inside an organisation's thread. Plain text only: no mentions (they would name
 * colleagues to the outside organisation) and no pictures. The post names the organisation
 * (`partner_org_id`); the server refuses it (422) when the organisation no longer sees the
 * record, and the toast says so.
 */
export function PartnerReplyBox({
  collection,
  item,
  orgId,
  orgName,
  value,
  onChange,
  onPosted
}: {
  collection: string
  item: string
  orgId: string
  orgName: string
  value: string
  onChange: (text: string) => void
  onPosted: () => void
}) {
  const client = useNivaroClient()
  const send = useMutation({
    mutationFn: (text: string) =>
      client.request(post('/comments', { collection, item, text, partner_org_id: orgId })),
    onSuccess: () => {
      onChange('')
      onPosted()
    },
    onError: (err) => toastError(err, `The reply to ${orgName} was not posted`)
  })
  const text = value.trim()
  return (
    <form
      data-partner-reply={orgId}
      className='space-y-2'
      onSubmit={(e) => {
        e.preventDefault()
        if (text && !send.isPending) send.mutate(text)
      }}
    >
      <p className='flex items-center gap-1.5 text-[11.5px] text-violet-700 dark:text-violet-300'>
        <Eye className='h-3.5 w-3.5 shrink-0' aria-hidden />
        <span>People at {orgName} see every reply in this thread.</span>
      </p>
      <Textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        maxLength={10000}
        aria-label={`Reply to ${orgName}`}
        placeholder={`Reply to ${orgName}…`}
        className='text-[13px]'
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
        }}
      />
      <div className='flex items-center justify-between gap-3'>
        <p className='text-[11px] text-slate-500 dark:text-slate-400'>
          Plain text. Mentions and pictures stay in the internal thread.
        </p>
        <Button
          type='submit'
          size='sm'
          disabled={!text || send.isPending}
          className='bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
        >
          {send.isPending ? 'Posting…' : 'Reply'}
        </Button>
      </div>
    </form>
  )
}

/** A partner-thread comment's words, as text (never markup), paragraphs kept. */
export function PartnerPlainBody({ text, className }: { text: string; className?: string }) {
  return (
    <p
      data-partner-plain=''
      className={cn(
        'mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-600 dark:text-slate-300',
        className
      )}
    >
      {partnerPlainText(text)}
    </p>
  )
}
