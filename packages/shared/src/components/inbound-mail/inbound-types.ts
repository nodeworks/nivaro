/** Inbound mail (migration 608) — the shapes /api/inbound-mail answers, and the words for them. */

export interface InboundSettings {
  enabled: boolean
  mode: 'live' | 'dry_run'
  mailbox: string | null
  claim_unmatched: boolean
  post_replies: boolean
  suppress_after: number
  source: 'env' | 'setting' | 'default' | 'cloud'
  active: boolean
  locked: boolean
}

export interface InboundSummary {
  settings: InboundSettings
  ready: boolean
  days: number
  since: string
  kinds: Record<string, number>
  actions: Record<string, number>
  addresses: { bad: number; suppressed: number }
  last_at?: string | null
}

export interface InboundMessage {
  id: number
  received_at: string | null
  from_address: string | null
  subject: string | null
  kind: string
  mail_log_id: number | null
  action: string
  target: string | null
  result_ref: string | null
  refusal: string | null
  preview: string | null
  created_at: string
}

export interface InboundAddress {
  id: number
  address: string
  status: 'bad' | 'suppressed'
  hard_count: number
  soft_count: number
  last_bounce_at: string | null
  last_reason: string | null
  user_id: string | null
  user_name: string | null
}

export const KIND_LABEL: Record<string, string> = {
  reply: 'Reply',
  dsn_failed: 'Bounce',
  dsn_delayed: 'Delay',
  auto_reply: 'Automatic reply',
  self_copy: 'Own copy',
  other: 'Other'
}

export const ACTION_LABEL: Record<string, string> = {
  working: 'Working',
  none: 'Not acted on',
  comment: 'Posted as a comment',
  chat: 'Posted in chat',
  partner: 'Posted in the partner thread',
  bounce: 'Marked bounced',
  delay: 'Marked delayed',
  auto_reply: 'Noted on the email',
  extension: 'Left to its extension',
  refused: 'Refused',
  skipped: 'Posting is off',
  would_comment: 'Would post a comment',
  would_chat: 'Would post in chat',
  would_partner: 'Would post in the partner thread',
  would_bounce: 'Would mark bounced',
  would_delay: 'Would mark delayed',
  would_auto_reply: 'Would note on the email',
  would_refuse: 'Would refuse',
  report_unverified: 'Unverified report, not counted',
  would_report_unverified: 'Unverified report, would not count'
}

const POSITIVE = 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
const WARN = 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-400'
const BAD = 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400'
const QUIET = 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300'
const DRY =
  'border border-dashed border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'

export const ACTION_TONE: Record<string, string> = {
  comment: POSITIVE,
  chat: POSITIVE,
  partner: POSITIVE,
  bounce: BAD,
  delay: WARN,
  auto_reply: QUIET,
  refused: WARN,
  none: QUIET,
  extension: QUIET,
  skipped: QUIET,
  would_comment: DRY,
  would_chat: DRY,
  would_partner: DRY,
  would_bounce: DRY,
  would_delay: DRY,
  would_auto_reply: DRY,
  would_refuse: DRY,
  report_unverified: WARN,
  would_report_unverified: DRY
}

export type MessageFilter = 'all' | 'replies' | 'refused' | 'bounces' | 'delays' | 'auto'

export const MESSAGE_FILTERS: Array<{
  key: MessageFilter
  label: string
  kind?: string
  action?: string
}> = [
  { key: 'all', label: 'All' },
  { key: 'replies', label: 'Replies', kind: 'reply' },
  {
    key: 'refused',
    label: 'Refused',
    action: 'refused,would_refuse,report_unverified,would_report_unverified'
  },
  { key: 'bounces', label: 'Bounces', kind: 'dsn_failed' },
  { key: 'delays', label: 'Delays', kind: 'dsn_delayed' },
  { key: 'auto', label: 'Automatic replies', kind: 'auto_reply' }
]
