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
  /** A refused reply's words can be read (GET /messages/:id/preview, logged); never inline. */
  has_preview: boolean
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
  unfinished: 'Not finished — tried again',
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

/**
 * One tone per state (design review 2026-12-08): success emerald, bounce rose, delay / refused /
 * unverified amber, automatic reply and "nothing done" neutral. A dry-run chip keeps its state's
 * tone, dashed (it is what WOULD happen).
 */
export const TONE = {
  good: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400',
  warn: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-400',
  bad: 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
  quiet: 'bg-slate-100 text-slate-600 dark:bg-muted dark:text-slate-300'
} as const
const DRY = {
  good: 'border border-dashed border-emerald-400/70 text-emerald-700 dark:border-emerald-500/50 dark:text-emerald-400',
  warn: 'border border-dashed border-amber-400/80 text-amber-800 dark:border-amber-500/50 dark:text-amber-400',
  bad: 'border border-dashed border-rose-400/70 text-rose-700 dark:border-rose-500/50 dark:text-rose-400',
  quiet:
    'border border-dashed border-slate-300 text-slate-600 dark:border-slate-600 dark:text-slate-300'
} as const
/** Reason text beside a chip, same tone as the chip. */
export const TONE_TEXT = {
  good: 'text-emerald-700 dark:text-emerald-400',
  warn: 'text-amber-800 dark:text-amber-400',
  bad: 'text-rose-700 dark:text-rose-400',
  quiet: 'text-slate-600 dark:text-muted-foreground'
} as const
export type Tone = keyof typeof TONE

export const ACTION_TONE_KEY: Record<string, Tone> = {
  comment: 'good',
  chat: 'good',
  partner: 'good',
  bounce: 'bad',
  delay: 'warn',
  auto_reply: 'quiet',
  refused: 'warn',
  report_unverified: 'warn',
  unfinished: 'warn',
  working: 'quiet',
  none: 'quiet',
  extension: 'quiet',
  skipped: 'quiet',
  would_comment: 'good',
  would_chat: 'good',
  would_partner: 'good',
  would_bounce: 'bad',
  would_delay: 'warn',
  would_auto_reply: 'quiet',
  would_refuse: 'warn',
  would_report_unverified: 'warn'
}

export function actionTone(action: string): Tone {
  return ACTION_TONE_KEY[action] ?? 'quiet'
}

export const ACTION_TONE: Record<string, string> = Object.fromEntries(
  Object.entries(ACTION_TONE_KEY).map(([a, t]) => [a, a.startsWith('would_') ? DRY[t] : TONE[t]])
)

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
