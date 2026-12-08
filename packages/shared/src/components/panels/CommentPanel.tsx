import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BellOff,
  Check,
  ChevronDown,
  ClipboardPlus,
  Mail,
  MessageSquare,
  Pencil,
  SmilePlus,
  Trash2,
  X
} from 'lucide-react'
import type React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { useDrilldown, useItemEditAuth, useNivaroClient } from '../../context'
import { useDebounced } from '../../hooks/useDebounced'
import { del, get, patch, post } from '../../lib/commands'
import {
  type MentionReceipt,
  mentionReceiptLine,
  mentionReceiptSummary,
  type ReceiptTone,
  useRepliesWhileTyping
} from '../../lib/comment-awareness'
import { stripCommentImages } from '../../lib/comment-images'
import { toastError } from '../../lib/error-toast'
import { useLivePreference } from '../../lib/live-preference'
import { usePresenceOnlinePoll } from '../../lib/presence-live'
import {
  signalSentence,
  useDraftTypingSignal,
  useMyUserId,
  useNoteTypists
} from '../../lib/presence-signals'
import { invalidateRecordTasks } from '../../lib/record-tasks'
import { type SeenEntry, useNewSince } from '../../lib/seen-since'
import { useStartsOpen } from '../../lib/use-starts-open'
import { cn, formatDateTime, formatRelative, titleCase } from '../../lib/utils'
import { AgentBadge } from '../AgentBadge'
import { AutolinkedText } from '../AutolinkedText'
import { InboundRequestPopover } from '../integrations/InboundRequest'
import { useFieldComments } from '../item-edit/field-comments-context'
import { PartnerThreadBadge } from '../partner/PartnerThreadBadge'
import { PartnerPlainBody, PartnerReplyBox, PartnerThreadTabs } from '../partner/PartnerThreads'
import {
  inPartnerThread,
  partnerAuthorship,
  partnerPlainText,
  partnerThreadsOf
} from '../partner/partner-threads'
import { RelativeTime } from '../RelativeTime'
import {
  GitlabSharedNotice,
  MirroredAuthor,
  MirroredBody,
  type MirroredFrom,
  mirroredAuthorName
} from '../trackers/MirroredText'
import { useSourceTracker } from '../trackers/use-tracker-link'
import { UserAvatar } from '../UserAvatar'
import { Avatar, AvatarFallback } from '../ui/avatar'
import { Button } from '../ui/button'
import { Separator } from '../ui/separator'
import { Textarea } from '../ui/textarea'
import {
  jumpToComment,
  MentionDeliveryButton,
  RepliesWhileTyping,
  SeenByLine,
  useHoldInPlace
} from './CommentAwareness'
import { CommentBody, CommentImageStrip, imageDropProps, useCommentImages } from './CommentImages'
import { RecordEventPathSheet } from './IntegrationActivitySection'
import { NewSinceChip } from './NewSinceChip'

interface Comment {
  id: string
  collection: string
  item: string
  user: { id: string; first_name: string; last_name: string; email: string }
  text: string
  created_at: string
  updated_at: string
  /** People mentioned; `seen_at` (#2117) is when they opened the record or read the mention;
   *  `status` (+ `reason` for administrators) only for the author and administrators. */
  mentions: MentionReceipt[]
  reactions?: Array<{ emoji: string; count: number; mine: boolean }>
  /** Soft-deleted (the server keeps a tombstone for history). */
  deleted?: boolean
  /** #3213 — posted by an AI assistant through MCP: the badge text ("via Claude"). */
  via_agent?: string | null
  /** Written in a View-as tab of `user`: the administrator behind it. The server sends it to
   *  administrator readers only, so the line reads "Rob Lee as David Pry" for them alone. */
  acting_admin?: { id: string; name: string } | null
  /** #3232 — left on one field of the record ("on Amount"); resolved from that field. */
  field?: string | null
  resolved_at?: string | null
  /** Realtime round 7: people (who may open the record, and read a field comment's field) who
   *  opened it since this was written — never the author or the reader. */
  seen_by?: Array<{ id: string; name: string; seen_at: string }>
  /** The reader wrote it (or is an administrator) and it mentions someone: "Delivery" shows. */
  delivery_visible?: boolean
  /** Mirrored in from GitLab: the GitLab author (the writer is the GitLab machine user). */
  tracker?: MirroredFrom | null
  /** Inbound mail (migration 608): written by replying to an app email. */
  via_email?: boolean
  /** Partner workspaces: the organisation whose thread this is (null = internal), and its name. */
  partner_org_id?: string | null
  partner_org_name?: string | null
  /** 'partner' when someone at the organisation wrote it (when the server sends it). */
  origin?: string | null
}

/** Newest first, in place. */
function byNewest<T extends { at: string }>(xs: T[]): T[] {
  return xs.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
}

const REACTION_EMOJI = ['👍', '✅', '👀', '🎉', '❤️', '😂'] as const

function initials(u: Comment['user']): string {
  const i = [u.first_name?.[0], u.last_name?.[0]].filter(Boolean).join('').toUpperCase()
  return i || u.email?.[0]?.toUpperCase() || '?'
}

/** Receipt tones — AA on the card in both themes (11px text). */
const RECEIPT_TONE: Record<ReceiptTone, string> = {
  ok: 'text-emerald-700 dark:text-emerald-400',
  neutral: 'text-slate-500 dark:text-slate-400',
  warn: 'text-amber-700 dark:text-amber-400'
}

function ReceiptIcon({ tone }: { tone: ReceiptTone }) {
  if (tone === 'ok') return <Check aria-hidden className='h-3 w-3 shrink-0' />
  if (tone === 'warn') return <BellOff aria-hidden className='h-3 w-3 shrink-0' />
  return null
}

/** The mentioned people a receipt line names (never the author). */
function mentionedOthers(comment: Comment) {
  return (comment.mentions ?? []).filter(
    (m) => m.id && String(m.id).toUpperCase() !== String(comment.user?.id ?? '').toUpperCase()
  )
}

/** Read receipts under a note: who it mentioned and whether they have seen it yet (#2117). The
 *  author (and administrators) also get "Delivery" — how the mention reached each person. */
function MentionReceipts({
  comment,
  collection,
  item
}: {
  comment: Comment
  collection: string
  item: string
}) {
  const live = useLivePreference()
  const people = mentionedOthers(comment)
  if (people.length === 0) return null
  const lines = people.map((m) => ({ m, ...mentionReceiptLine(m, formatRelative) }))
  const summary = mentionReceiptSummary(people)
  return (
    <p
      className='mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px]'
      data-mention-receipts
    >
      {live.quiet ? (
        // Calm / Off: one summary; the per-person sentences are one hover away.
        <button
          type='button'
          data-mention-receipts-summary
          data-tip={lines.map((l) => l.text).join(' · ')}
          aria-label={lines.map((l) => l.text).join('. ')}
          className={cn('inline-flex items-center gap-1 rounded', RECEIPT_TONE[summary.tone])}
        >
          <ReceiptIcon tone={summary.tone} />
          {summary.text}
        </button>
      ) : (
        lines.map(({ m, text, tone }) => (
          <span
            key={m.id}
            data-mention-seen={tone === 'ok' ? 'seen' : 'unseen'}
            data-mention-status={m.status ?? undefined}
            data-tip={m.seen_at ? `Seen ${formatDateTime(m.seen_at)}` : undefined}
            className={cn('inline-flex items-center gap-1', RECEIPT_TONE[tone])}
          >
            <ReceiptIcon tone={tone} />
            {text}
          </span>
        ))
      )}
      {comment.delivery_visible && (
        <MentionDeliveryButton collection={collection} item={item} commentId={comment.id} />
      )}
    </p>
  )
}

function displayName(u: Comment['user']): string {
  return [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
}

/** The author line: "Rob Lee as David Pry" when an administrator wrote it in a View-as tab of
 *  David (acting_admin reaches administrator readers only), else the person. */
function authorName(c: Pick<Comment, 'user' | 'acting_admin' | 'tracker'>): string {
  if (c.tracker) return mirroredAuthorName(c.tracker)
  const person = displayName(c.user)
  return c.acting_admin?.name ? `${c.acting_admin.name} as ${person}` : person
}

/** "on Amount" beside a comment left on one field (#3232); jumps to the field on the form. */
function FieldTag({
  field,
  label,
  resolved,
  onJump
}: {
  field: string
  label: string
  resolved: boolean
  onJump?: () => void
}) {
  const body = (
    <>
      on <span className='font-medium'>{label}</span>
      {resolved && <span className='text-slate-400 dark:text-slate-500'> · resolved</span>}
    </>
  )
  const cls =
    'inline-flex min-w-0 max-w-[220px] items-center gap-1 truncate rounded-full border border-slate-200 bg-slate-50 px-1.5 py-px text-[10.5px] text-slate-600 dark:border-border dark:bg-muted dark:text-slate-300'
  return onJump ? (
    <button
      type='button'
      data-comment-field={field}
      onClick={onJump}
      data-tip={`Go to ${label}`}
      className={`${cls} transition-colors hover:border-nvr-cyan/50 hover:text-[#0e7490] dark:hover:text-nvr-cyan`}
    >
      {body}
    </button>
  ) : (
    <span data-comment-field={field} className={cls}>
      {body}
    </span>
  )
}

// ─── Mention autocomplete ─────────────────────────────────────────────────────

type MentionUser = {
  is_out_of_office?: boolean
  ooo_end?: string | null
  id: string
  first_name: string | null
  last_name: string | null
  email: string
  title?: string | null
  department?: string | null
}

// Active "@tok" the caret is currently inside: token start (the @) + the
// partial typed after it. Requires 2+ chars before the menu opens.
function detectMention(text: string, caret: number): { start: number; query: string } | null {
  const upToCaret = text.slice(0, caret)
  const m = upToCaret.match(/(^|\s)@([a-zA-Z0-9._-]{2,})$/)
  if (!m) return null
  return { start: caret - m[2].length - 1, query: m[2] }
}

// The server resolves "@handle" by email prefix (handle@%) or exact first
// name — inserting the email's local part guarantees the mention resolves.
function mentionHandle(u: MentionUser): string {
  return u.email.split('@')[0]
}

/** The note composer's textarea with @mention autocomplete (also the field-comment popover, #3232). */
export function MentionTextarea({
  value,
  onChange,
  onImages,
  ...textareaProps
}: {
  value: string
  onChange: (v: string) => void
  /** Pasted or dropped images (a screenshot); omit and the box takes text only. */
  onImages?: (files: File[]) => void
} & Omit<React.ComponentProps<typeof Textarea>, 'value' | 'onChange'>) {
  const client = useNivaroClient()
  const ref = useRef<HTMLTextAreaElement>(null)
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [highlight, setHighlight] = useState(0)
  const debouncedQuery = useDebounced(mention?.query ?? '', 200)

  const { data: fetchedUsers = [] } = useQuery<MentionUser[]>({
    queryKey: ['users', 'mention-search', debouncedQuery],
    queryFn: () =>
      client
        .request<{ data: MentionUser[]; total: number }>(
          get('/users', { limit: 8, sort: 'first_name', search: debouncedQuery })
        )
        .then((r) => r.data),
    enabled: !!mention && debouncedQuery.length >= 2,
    staleTime: 30_000
  })
  // The online dot (#2405, rt4 #22). Same query key + shape as the chat panel's
  // presence read, so the two share one cache entry.
  const presencePoll = usePresenceOnlinePoll(15_000, !!mention)
  const { data: presence } = useQuery({
    queryKey: ['presence-online'],
    queryFn: () =>
      client.request<{ data: Array<{ user_id: string; is_idle?: boolean; away?: boolean }> }>(
        get('/presence/online')
      ),
    enabled: !!mention,
    refetchInterval: presencePoll,
    staleTime: 5_000
  })
  const onlineState = (id: string): 0 | 1 | 2 => {
    const p = presence?.data?.find((r) => String(r.user_id).toUpperCase() === id.toUpperCase())
    return !p ? 2 : p.is_idle || p.away ? 1 : 0
  }
  // A dot only (rt4 #22): the list keeps the server's order — people never jump about as
  // others come and go.
  const users = fetchedUsers
  // Role mentions (#441): "@finance-approvers" fans server-side to every
  // member of the role. /chat/roles is the non-admin-readable role list.
  const { data: allRoles = [] } = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['mention-roles'],
    queryFn: () =>
      client
        .request<{ data: never }>(get('/chat/roles'))
        .then((r) => r.data)
        .catch(() => [] as never),
    enabled: !!mention,
    staleTime: 5 * 60_000
  })
  const roleMatches = !mention
    ? []
    : allRoles
        .filter((r) =>
          r.name.toLowerCase().replace(/\s+/g, '-').startsWith(debouncedQuery.toLowerCase())
        )
        .slice(0, 3)
  // "@owners" is a pseudo-entry: it fans out server-side to whoever currently
  // resolves as the record's pipeline owners.
  const ownersMatch =
    !!mention && debouncedQuery.length >= 2 && 'owners'.startsWith(debouncedQuery.toLowerCase())
  const open =
    !!mention &&
    debouncedQuery.length >= 2 &&
    (users.length > 0 || ownersMatch || roleMatches.length > 0)
  const optionCount = users.length + (ownersMatch ? 1 : 0) + roleMatches.length

  // The menu portals to <body>: CommentPanel's rounded card is overflow-hidden
  // (and the drill-down sheet adds more clipping contexts), so an absolutely
  // positioned child would be cut off. Fixed-position under the textarea;
  // any scroll/resize while open just closes it.
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open || !ref.current) {
      setMenuPos(null)
      return
    }
    const r = ref.current.getBoundingClientRect()
    setMenuPos({ top: r.bottom + 4, left: r.left, width: Math.min(r.width, 360) })
    // Close when the PAGE scrolls (fixed position would drift) — but scrolls
    // that originate inside the menu are the user browsing the list.
    const close = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return
      setMention(null)
    }
    const closeNow = () => setMention(null)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', closeNow)
    return () => {
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', closeNow)
    }
  }, [open])

  function sync(el: HTMLTextAreaElement) {
    const next = detectMention(el.value, el.selectionStart ?? el.value.length)
    setMention(next)
    if (!next) setHighlight(0)
  }

  function pick(u: MentionUser | '__owners__' | { role: string }) {
    if (!mention || !ref.current) return
    const caret = ref.current.selectionStart ?? value.length
    const inserted =
      u === '__owners__'
        ? '@owners '
        : typeof u === 'object' && 'role' in u
          ? `@${u.role.toLowerCase().replace(/\s+/g, '-')} `
          : `@${mentionHandle(u)} `
    const next = value.slice(0, mention.start) + inserted + value.slice(caret)
    onChange(next)
    setMention(null)
    setHighlight(0)
    const newCaret = mention.start + inserted.length
    requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.setSelectionRange(newCaret, newCaret)
    })
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!open) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((h) => (h + 1) % optionCount)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((h) => (h - 1 + optionCount) % optionCount)
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault()
      const idx = Math.min(highlight, optionCount - 1)
      const userStart = ownersMatch ? 1 : 0
      const roleStart = userStart + users.length
      if (ownersMatch && idx === 0) pick('__owners__')
      else if (idx >= roleStart) {
        const role = roleMatches[idx - roleStart]
        if (role) pick({ role: role.name })
      } else pick(users[idx - userStart])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setMention(null)
    }
  }

  return (
    <div className='relative'>
      <Textarea
        {...textareaProps}
        {...(onImages ? imageDropProps(onImages) : {})}
        ref={ref}
        value={value}
        onChange={(e) => {
          onChange(e.target.value)
          sync(e.target)
        }}
        onKeyDown={handleKeyDown}
        onClick={(e) => sync(e.currentTarget)}
        onBlur={() => setTimeout(() => setMention(null), 150)}
      />
      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            data-mention-menu=''
            className='fixed z-[110] max-h-60 overflow-y-auto rounded-md border border-slate-200 bg-white shadow-lg dark:border-border dark:bg-popover'
            style={{ top: menuPos.top, left: menuPos.left, width: menuPos.width }}
            // Keep the textarea focused for any press inside the menu —
            // scrollbar drags and item clicks must not trigger its onBlur.
            onMouseDown={(e) => e.preventDefault()}
          >
            {ownersMatch && (
              <button
                type='button'
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick('__owners__')
                }}
                onMouseEnter={() => setHighlight(0)}
                className={`flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors ${
                  highlight === 0 ? 'bg-nvr-cyan/10' : ''
                }`}
              >
                <span className='flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-nvr-cyan/15 text-[10px] font-semibold text-nvr-navy/80 dark:text-nvr-cyan'>
                  ★
                </span>
                <span className='min-w-0 flex-1'>
                  <span className='block truncate text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                    Owners
                  </span>
                  <span className='block truncate text-[11px] text-slate-400'>
                    Everyone currently assigned to this record
                  </span>
                </span>
              </button>
            )}
            {users.map((u, rawIdx) => {
              const i = ownersMatch ? rawIdx + 1 : rawIdx
              const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email
              return (
                <button
                  key={u.id}
                  type='button'
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pick(u)
                  }}
                  onMouseEnter={() => setHighlight(i)}
                  className={`flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors ${
                    i === highlight ? 'bg-nvr-cyan/10' : ''
                  }`}
                >
                  <span className='relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-nvr-cyan/15 text-[10px] font-semibold text-nvr-navy/80 dark:text-nvr-cyan'>
                    {(
                      `${u.first_name?.[0] ?? ''}${u.last_name?.[0] ?? ''}`.trim() || u.email[0]
                    ).toUpperCase()}
                    {onlineState(u.id) < 2 && (
                      <span
                        data-mention-presence={onlineState(u.id) === 0 ? 'online' : 'idle'}
                        title={onlineState(u.id) === 0 ? 'Online' : 'Idle'}
                        className={`absolute -bottom-px -right-px h-2 w-2 rounded-full ring-2 ring-white dark:ring-popover ${
                          onlineState(u.id) === 0
                            ? 'bg-emerald-500'
                            : 'border border-amber-500 bg-white dark:bg-popover'
                        }`}
                      />
                    )}
                  </span>
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                      {name}
                    </span>
                    <span className='block truncate text-[11px] text-slate-400'>
                      {u.is_out_of_office && (
                        <span className='mr-1 rounded bg-amber-100 px-1 py-px text-[9.5px] font-semibold text-amber-700 dark:bg-amber-400/15 dark:text-amber-400'>
                          OOO{u.ooo_end ? ` until ${String(u.ooo_end).slice(0, 10)}` : ''}
                        </span>
                      )}
                      @{mentionHandle(u)}
                      {(u.title || u.department) && (
                        <span className='text-slate-400 dark:text-slate-500'>
                          {' · '}
                          {[u.title, u.department].filter(Boolean).join(', ')}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              )
            })}
            {roleMatches.map((r, j) => {
              const i = users.length + (ownersMatch ? 1 : 0) + j
              return (
                <button
                  key={`role-${r.id}`}
                  type='button'
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pick({ role: r.name })
                  }}
                  onMouseEnter={() => setHighlight(i)}
                  className={`flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors ${
                    i === highlight ? 'bg-nvr-cyan/10' : ''
                  }`}
                >
                  <span className='flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-violet-500/15 text-[10px] font-semibold text-violet-600 dark:text-violet-300'>
                    R
                  </span>
                  <span className='min-w-0 flex-1'>
                    <span className='block truncate text-[12px] font-medium text-slate-700 dark:text-slate-200'>
                      {r.name}
                    </span>
                    <span className='block text-[11px] text-slate-400'>
                      Role — notifies every member
                    </span>
                  </span>
                </button>
              )
            })}
          </div>,
          document.body
        )}
    </div>
  )
}

/** A JSON object or array: a machine log's payload, never words someone wrote. */
function isJsonText(text: string): boolean {
  const t = text.trim()
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))))
    return false
  try {
    const v = JSON.parse(t) as unknown
    return v !== null && typeof v === 'object'
  } catch {
    return false
  }
}

/**
 * The thread never shows raw JSON (bids walk I1: a send log and the file-download log showed as
 * "Change reason" with their JSON, and as the collapsed preview). A change reason that is JSON
 * is a log row from an older server: dropped. A note, line comment or transition comment is
 * always typed by a person and kept as written; any other entry keeps its label without the
 * payload.
 * The server already leaves such rows out (record-notes.ts isMachineActivityNote); this guards
 * an older server and extension entries.
 */
export function readableRelatedNotes(notes: RelatedNote[]): RelatedNote[] {
  const out: RelatedNote[] = []
  for (const note of notes) {
    if (!isJsonText(String(note.text ?? ''))) {
      out.push(note)
      continue
    }
    // Notes, line comments and transition comments are always typed by people: kept as written.
    if (note.source === 'note' || note.source === 'transition') out.push(note)
    else if (note.source !== 'change_reason') out.push({ ...note, text: '' })
  }
  return out
}

/** A note recorded elsewhere on the record. Never editable here: it belongs to
 *  the transition, change or addendum that captured it. */
export interface RelatedNote {
  id: string
  source: 'transition' | 'change_reason' | 'addendum' | 'note' | 'external' | 'import' | 'inbound'
  label: string
  text: string
  context: string | null
  user_name: string | null
  created_at: string
  /** Line comments carry the child row they were written on. */
  link?: { collection: string; item_id: string } | null
  /** Line comments are real comments — reactable from the thread too. */
  comment_id?: string | null
  reactions?: Array<{ emoji: string; count: number; mine: boolean }> | null
  /** External entries: the integration source that wrote it + whether it can be re-applied. */
  provider?: string | null
  replayable?: boolean
  status?: 'ok' | 'error' | 'info' | null
  /** Import entries (#60): the file or run behind the write. */
  import?: {
    label: string
    file_id: string | null
    file_name: string | null
    run_id: number | null
    rows: number
    action: 'create' | 'update'
  } | null
  /** Inbound entries (#609): a token / API-key caller's write + the
   *  activity row that opens the request behind it. */
  inbound?: {
    activity_id: number
    caller_key: string
    caller_kind: 'api_key' | 'token' | 'account'
    fields: string[]
  } | null
}

/** #3 — who wrote the entry, for the thread's filter chips. */
type NoteKind = 'people' | 'system' | 'integration'
function noteKindOf(entry: { kind: 'comment' } | { kind: 'related'; note: RelatedNote }): NoteKind {
  if (entry.kind === 'comment') return 'people'
  switch (entry.note.source) {
    case 'note':
      return 'people'
    case 'external':
    case 'inbound':
      return 'integration'
    default:
      return 'system'
  }
}
const NOTE_KIND_LABELS: Record<NoteKind, string> = {
  people: 'People',
  system: 'System',
  integration: 'Integration'
}

/** One-line preview of a thread entry: a comment's markup and mention
 *  tokens flattened; a recorded note's text exactly as typed. */
export function notePreviewText(
  e:
    | { kind: 'comment'; comment: { text: string } }
    | { kind: 'related' | 'note'; note: { text: string } }
): string {
  const raw = e.kind === 'comment' ? e.comment.text : e.note.text
  const flat = e.kind === 'comment' ? stripCommentImages(raw).replace(/<[^>]*>/g, ' ') : raw
  return flat
    .replace(/@\[([^\]]+)\]/g, '@$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Note sources named `integrations:<collection>` are the obligation ledger
 *  (api services/integration-notes.ts), not an integration event source. */
const OBLIGATION_NOTE_PREFIX = 'integrations:'

/**
 * A note the system recorded rather than a comment someone posted here: the
 * text is the person's, but it lives with the transition, change or addendum
 * that captured it — so it reads as part of the thread while being visibly not
 * a comment, and carries no edit or delete affordance.
 */
function RecordedNote({
  note,
  collection,
  item
}: {
  note: RelatedNote
  /** The record whose thread this is — an integration entry's path is read
   *  through it, so the server checks the viewer can read the record. */
  collection: string
  item: string
}) {
  const drill = useDrilldown()
  // The integration path behind an external entry (write → push → reply).
  // Obligation-ledger entries ("the partner should have been told X") are
  // not integration events — there is no path to open for them.
  const [pathOpen, setPathOpen] = useState(false)
  const hasPath =
    note.source === 'external' &&
    !!note.provider &&
    !note.provider.startsWith(OBLIGATION_NOTE_PREFIX)
  const client = useNivaroClient()
  const queryClient = useQueryClient()
  const [reactOpen, setReactOpen] = useState(false)
  const react = useMutation({
    mutationFn: (emoji: string) =>
      client.request(post(`/comments/${note.comment_id}/reactions`, { emoji })),
    onSuccess: () => {
      setReactOpen(false)
      queryClient.invalidateQueries({ queryKey: ['comments-related'] })
      queryClient.invalidateQueries({ queryKey: ['row-comment-counts'] })
    },
    onError: () => toast.error('Failed to react')
  })
  // #29 — re-apply an integration event from its stored form (the provider
  // decides what that means; the server logs the outcome either way).
  const [replayArmed, setReplayArmed] = useState(false)
  const replay = useMutation({
    mutationFn: () =>
      client.request<{ data: { detail: string } }>(
        post(`/integration-events/${encodeURIComponent(note.provider ?? '')}/replay`, {
          entry_id: note.id.replace(/^external:/, '')
        })
      ),
    onSuccess: (res) => {
      setReplayArmed(false)
      toast.success('Event replayed', {
        description: (res as { data?: { detail?: string } })?.data?.detail
      })
      queryClient.invalidateQueries({ queryKey: ['comments-related'] })
    },
    onError: (err) => {
      setReplayArmed(false)
      const msg = (err as { response?: { error?: string }; message?: string })?.response?.error
      toast.error(msg ?? (err as Error)?.message ?? 'Replay failed', { duration: 8000 })
    }
  })
  // "Bring me to the line": scroll + flash the grid row when it is on the
  // page; otherwise open the line record in the drill sheet (row on another
  // tab/step, or no grid mounted).
  const openLink = note.link
    ? () => {
        const link = note.link
        if (!link) return
        const el = document.querySelector(`[data-o2m-row="${link.collection}:${link.item_id}"]`)
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' })
          el.classList.add('nvr-row-flash')
          setTimeout(() => el.classList.remove('nvr-row-flash'), 2400)
          return
        }
        drill?.open({ collection: link.collection, itemId: link.item_id })
      }
    : null
  const tone =
    note.source === 'transition'
      ? 'border-nvr-cyan/30 bg-nvr-cyan/[0.06] text-nvr-navy dark:text-nvr-cyan'
      : note.source === 'addendum'
        ? 'border-amber-200 bg-amber-50/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-900/10 dark:text-amber-400'
        : note.source === 'external' || note.source === 'inbound'
          ? 'border-sky-200 bg-sky-50/70 text-sky-700 dark:border-sky-900/40 dark:bg-sky-900/10 dark:text-sky-300'
          : note.source === 'import'
            ? 'border-emerald-200 bg-emerald-50/70 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-900/10 dark:text-emerald-300'
            : 'border-slate-200 bg-slate-50/80 text-slate-600 dark:border-border dark:bg-muted/40 dark:text-slate-300'
  // An import entry's context is the source file (downloadable) or the run.
  const importFile = note.source === 'import' && note.import?.file_id ? note.import : null
  return (
    <div className='flex gap-3' data-recorded-note={note.source}>
      <div className='mt-1 h-8 w-8 shrink-0' aria-hidden />
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
          <span className={`rounded border px-1.5 py-px text-[10px] font-medium ${tone}`}>
            {note.label}
          </span>
          {note.user_name && (
            <span className='text-[12px] font-medium text-slate-700 dark:text-slate-200'>
              {note.user_name}
            </span>
          )}
          {note.context &&
            (openLink ? (
              <button
                type='button'
                onClick={openLink}
                className='truncate text-[11px] text-nvr-navy underline-offset-2 hover:underline dark:text-nvr-cyan'
                data-line-comment-link
              >
                {note.context}
              </button>
            ) : importFile ? (
              <a
                href={`/api/files/${importFile.file_id}?download=1`}
                target='_blank'
                rel='noreferrer'
                onClick={(e) => e.stopPropagation()}
                className='truncate text-[11px] text-nvr-navy underline decoration-dotted underline-offset-2 dark:text-nvr-cyan'
                data-note-import-file={importFile.file_id ?? undefined}
              >
                {note.context}
              </a>
            ) : (
              <span className='truncate text-[11px] text-slate-400'>{note.context}</span>
            ))}
          <span className='text-[11px] text-slate-400' data-tip={formatDateTime(note.created_at)}>
            <RelativeTime value={note.created_at} />
          </span>
          {note.source === 'inbound' && note.inbound && (
            <InboundRequestPopover
              activityId={note.inbound.activity_id}
              callerName={note.label}
              collection={collection}
              itemId={item}
              align='end'
            >
              <button
                type='button'
                data-note-inbound-request={note.inbound.activity_id}
                className='ml-auto rounded px-1.5 py-px text-[10.5px] font-medium text-sky-700 transition-colors hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-900/20'
                data-tip='The request this caller sent, and everything it set off'
              >
                Request
              </button>
            </InboundRequestPopover>
          )}
          {note.source === 'external' && note.status === 'error' && (
            <span className='rounded bg-red-50 px-1 text-[10px] font-medium text-red-700 dark:bg-red-500/10 dark:text-red-400'>
              error
            </span>
          )}
          {hasPath && (
            <button
              type='button'
              onClick={() => setPathOpen(true)}
              data-note-show-path={note.id}
              className='ml-auto rounded px-1.5 py-px text-[10.5px] font-medium text-sky-700 transition-colors hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-900/20'
              data-tip='Everything this event set off, step by step'
            >
              Show path
            </button>
          )}
          {note.source === 'external' && note.replayable && note.provider && (
            <button
              type='button'
              onClick={() => (replayArmed ? replay.mutate() : setReplayArmed(true))}
              onBlur={() => setReplayArmed(false)}
              disabled={replay.isPending}
              data-note-replay={note.id}
              className={`rounded px-1.5 py-px text-[10.5px] font-medium transition-colors ${
                replayArmed
                  ? 'bg-sky-600 text-white'
                  : 'text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-900/20'
              }`}
              data-tip='Re-apply this event from its stored payload'
            >
              {replay.isPending ? 'Replaying…' : replayArmed ? 'Replay this event?' : 'Replay'}
            </button>
          )}
        </div>
        <p className='mt-1 whitespace-pre-wrap break-words text-[13px] leading-snug text-slate-600 dark:text-slate-300'>
          <AutolinkedText text={note.text} />
        </p>
        {note.comment_id && (
          <div className='mt-1 flex flex-wrap items-center gap-1'>
            {(note.reactions ?? []).map((r) => (
              <button
                key={r.emoji}
                type='button'
                onClick={() => react.mutate(r.emoji)}
                className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[11px] transition-colors ${
                  r.mine
                    ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300 dark:border-border dark:bg-muted dark:text-slate-300'
                }`}
              >
                {r.emoji}
                <span className='tabular-nums text-[10px] font-semibold'>{r.count}</span>
              </button>
            ))}
            <span className='relative'>
              <button
                type='button'
                onClick={() => setReactOpen((v) => !v)}
                className='rounded p-0.5 text-slate-300 transition-colors hover:bg-slate-100 hover:text-slate-500 dark:hover:bg-muted'
                aria-label='Add reaction'
              >
                <SmilePlus className='h-3.5 w-3.5' />
              </button>
              {reactOpen && (
                <span className='absolute bottom-6 left-0 z-20 flex gap-0.5 rounded-full border border-slate-200 bg-white px-1.5 py-1 shadow-lg dark:border-border dark:bg-popover'>
                  {REACTION_EMOJI.map((e) => (
                    <button
                      key={e}
                      type='button'
                      onClick={() => react.mutate(e)}
                      className='rounded-full px-1 text-[14px] hover:bg-muted'
                    >
                      {e}
                    </button>
                  ))}
                </span>
              )}
            </span>
          </div>
        )}
      </div>
      {hasPath && note.provider && (
        <RecordEventPathSheet
          target={
            pathOpen
              ? {
                  source: note.provider,
                  id: note.id.replace(/^external:/, ''),
                  record: { collection, item }
                }
              : null
          }
          event={{ label: note.label }}
          onClose={() => setPathOpen(false)}
        />
      )}
    </div>
  )
}

export function CommentPanel({
  collection,
  item,
  title,
  defaultExpanded,
  queuedComments,
  onQueueComment,
  onUnsentDraft
}: {
  collection: string
  item: string | number
  title?: string
  defaultExpanded?: boolean
  queuedComments?: string[]
  onQueueComment?: (text: string) => void
  /** A new record: the text still in the box (not Queued yet), so Create can
   *  post it too instead of dropping it (army5 b01-N13). */
  onUnsentDraft?: (text: string) => void
}) {
  const client = useNivaroClient()
  const { userId, isAdmin } = useItemEditAuth()
  const myId = useMyUserId()
  const queryClient = useQueryClient()
  // #3232: the record form's field-comment context — labels for "on <Field>" and the jump.
  const fieldComments = useFieldComments()
  // Follows the layout's "Starts open" whenever it changes (the editor's toggle, live).
  const [expanded, setExpanded] = useStartsOpen(defaultExpanded, false)
  const [draft, setDraft] = useState('')
  const images = useCommentImages()
  const onUnsentDraftRef = useRef(onUnsentDraft)
  onUnsentDraftRef.current = onUnsentDraft
  useEffect(() => {
    onUnsentDraftRef.current?.(draft)
  }, [draft])
  // AI text cleanup (#217): one click fixes grammar/clarity, meaning kept.
  const [cleaning, setCleaning] = useState(false)
  const cleanDraft = async () => {
    if (!draft.trim() || cleaning) return
    setCleaning(true)
    try {
      const r = await client.request<{ data: { text: string } }>(
        post('/ai/cleanup', { text: draft })
      )
      if (r.data?.text) setDraft(r.data.text)
    } catch {
      /* cleanup is optional polish */
    } finally {
      setCleaning(false)
    }
  }
  // Typing (#263, #1721, realtime round 2): co-viewers' "Beth is replying…" — on this thread
  // and on the field threads this viewer may read (the server sends a field's signal only to
  // its readers) — and our own signal while the draft changes: throttled, `stop` after 6 s
  // without a keystroke and on send.
  const typists = useNoteTypists(collection, item)
  useDraftTypingSignal(collection, item, draft)
  const [editingId, setEditingId] = useState<string | null>(null)
  // Delete asks first (in place, second click deletes): one stray click on
  // the trash icon used to remove a comment with no way back.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')

  const isNew = !item || item === 'new'
  const queryKey = ['comments', collection, String(item)]
  // GitLab: while the record is linked (on a connection that syncs records), what is written
  // here goes to GitLab too — say so above the box. Same read as the header chip (cached).
  const gitlab = useSourceTracker(isNew ? null : { kind: 'record', id: `${collection}:${item}` }, {
    mayCreate: false
  })

  const { data, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () =>
      client
        .request<{ data: Comment[] }>(get('/comments', { collection, item }))
        .then((r) => r.data),
    enabled: !isNew
  })

  // A deleted comment comes back as a tombstone (empty text, `deleted`): it is
  // gone from the thread and its counts — an empty entry with live Edit /
  // Delete / React buttons read as a comment that lost its words.
  const comments: Comment[] = useMemo(() => (data ?? []).filter((c) => !c.deleted), [data])
  // Partner workspaces: one thread per partner organisation beside the internal one. `thread`
  // null = internal; a thread whose last comment went away falls back to internal.
  const partnerThreads = useMemo(() => partnerThreadsOf(comments), [comments])
  const [pickedThread, setPickedThread] = useState<string | null>(null)
  const thread =
    pickedThread && partnerThreads.some((t) => t.orgId.toLowerCase() === pickedThread.toLowerCase())
      ? pickedThread
      : null
  const threadInfo = thread
    ? partnerThreads.find((t) => t.orgId.toLowerCase() === thread.toLowerCase())
    : undefined
  // Each organisation thread keeps its own unsent reply: a note typed for the internal thread
  // never lands in a partner's thread by switching tabs.
  const [partnerDrafts, setPartnerDrafts] = useState<Record<string, string>>({})
  const internalComments = useMemo(
    () => comments.filter((c) => inPartnerThread(c, null)),
    [comments]
  )
  const partnerCommentCount = comments.length - internalComments.length
  // Realtime round 7: replies others post while this box holds an unsent draft are named above
  // it, so nobody answers past them. Nothing scrolls; posting or clearing the box ends it.
  // The internal composer's draft: only internal replies are "said while you typed".
  const internalData = useMemo(() => data?.filter((c) => inPartnerThread(c, null)), [data])
  const whileTyping = useRepliesWhileTyping(draft, internalData, userId || myId)
  // The note sits ABOVE the box: when it appears or grows, the box stays put on screen.
  const composerRef = useRef<HTMLFormElement>(null)
  useHoldInPlace(composerRef, whileTyping.replies.length)

  // Everything else anyone wrote about this record — transition comments,
  // change reasons (including ones left on child rows, like a forecast's
  // justification) and addendum reasons. They belong in the same thread: a
  // reader looking for "what did people say about this" should not have to
  // know which panel each note happened to be typed into.
  const { data: relatedData } = useQuery<RelatedNote[]>({
    queryKey: ['comments-related', collection, String(item)],
    queryFn: () =>
      client
        .request<{ data: RelatedNote[] }>(get('/comments/related', { collection, item }))
        .then((r) => readableRelatedNotes(r.data ?? []))
        .catch(() => []),
    enabled: !isNew,
    staleTime: 30_000
  })
  const related: RelatedNote[] = relatedData ?? []

  /** One time-ordered thread, NEWEST FIRST: the latest note is what a reader
   *  opens the panel for — history scrolls down, not up. */
  const internalEntries = useMemo(() => {
    const own = internalComments.map((c) => ({
      kind: 'comment' as const,
      at: c.created_at,
      comment: c
    }))
    const rel = related.map((r) => ({ kind: 'related' as const, at: r.created_at, note: r }))
    return byNewest([...own, ...rel])
  }, [internalComments, related])
  // An organisation's thread holds its comments only (system notes stay internal).
  const threadEntries = useMemo(() => {
    if (!thread) return internalEntries
    return byNewest(
      comments
        .filter((c) => inPartnerThread(c, thread))
        .map((c) => ({ kind: 'comment' as const, at: c.created_at, comment: c }))
    )
  }, [thread, internalEntries, comments])
  /** Newest first across every thread: what the folded header previews. */
  const allEntries = useMemo(() => {
    if (partnerCommentCount === 0) return internalEntries
    const partner = comments
      .filter((c) => !inPartnerThread(c, null))
      .map((c) => ({ kind: 'comment' as const, at: c.created_at, comment: c }))
    return byNewest([...internalEntries, ...partner])
  }, [internalEntries, comments, partnerCommentCount])

  // #3 / #22 — People / System / Integration chips with counts, and a search
  // over text, author, label and context. Both narrow the SAME thread; the
  // counts always describe the whole thread so a hidden bucket still reads.
  const [kindOff, setKindOff] = useState<Set<NoteKind>>(() => new Set())
  const [noteQuery, setNoteQuery] = useState('')
  const kindCounts = useMemo(() => {
    const c: Record<NoteKind, number> = { people: 0, system: 0, integration: 0 }
    for (const e of threadEntries) c[noteKindOf(e)]++
    return c
  }, [threadEntries])
  const internalPeople = useMemo(
    () => internalEntries.filter((e) => noteKindOf(e) === 'people').length,
    [internalEntries]
  )
  const badgeCount = isNew ? (queuedComments ?? []).length : internalPeople + partnerCommentCount
  // "2 new" while folded shut: comments others wrote since you last had it open.
  const commentsSeen = useMemo<SeenEntry[]>(
    () => (data ?? []).map((c) => ({ at: c.created_at, by: c.user?.id ?? null })),
    [data]
  )
  const newComments = useNewSince({
    userId,
    collection,
    item,
    tab: 'comments',
    open: expanded,
    entries: commentsSeen,
    ready: !isNew && !!data
  })
  const visibleEntries = useMemo(() => {
    const q = noteQuery.trim().toLowerCase()
    // The kind chips and the search sit on the internal thread only.
    if (thread) return threadEntries
    return threadEntries.filter((e) => {
      if (kindOff.has(noteKindOf(e))) return false
      if (!q) return true
      const hay =
        e.kind === 'comment'
          ? `${e.comment.text} ${displayName(e.comment.user)}`
          : `${e.note.text} ${e.note.user_name ?? ''} ${e.note.label} ${e.note.context ?? ''} ${e.note.provider ?? ''}`
      return hay.toLowerCase().includes(q)
    })
  }, [threadEntries, kindOff, noteQuery, thread])
  const toggleKind = (k: NoteKind) =>
    setKindOff((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  const filtering = !thread && (kindOff.size > 0 || noteQuery.trim() !== '')

  const create = useMutation({
    mutationFn: (text: string) => client.request(post('/comments', { collection, item, text })),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey })
      setDraft('')
      images.reset()
    },
    onError: (err) => toastError(err, 'The comment was not posted')
  })

  const update = useMutation({
    mutationFn: ({ id, text }: { id: string; text: string }) =>
      client.request(patch(`/comments/${id}`, { text })),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey })
      setEditingId(null)
      setEditText('')
    },
    onError: () => toast.error('Failed to update comment')
  })

  const remove = useMutation({
    mutationFn: (id: string) => client.request(del(`/comments/${id}`)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: () => toast.error('Failed to delete comment')
  })

  const react = useMutation({
    mutationFn: ({ id, emoji }: { id: string; emoji: string }) =>
      client.request(post(`/comments/${id}/reactions`, { emoji })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: () => toast.error('Failed to react')
  })
  const [reactMenuId, setReactMenuId] = useState<string | null>(null)

  // "Make this a task" — the comment text becomes a task on this record,
  // assigned to whoever clicked (they're the one who decided it's actionable).
  const makeTask = useMutation({
    mutationFn: (c: Comment) =>
      client.request(
        post('/tasks', {
          collection,
          item,
          title: c.text
            .replace(/<[^>]*>/g, '')
            .replace(/@\[([^\]]+)\]/g, '@$1')
            .slice(0, 200),
          assignee: userId
        })
      ),
    onSuccess: () => {
      invalidateRecordTasks(queryClient, collection, item)
      toast.success('Task created from comment — assigned to you')
    },
    onError: () => toast.error('Could not create a task')
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (isNew && onQueueComment) {
      if (!draft.trim()) return
      onQueueComment(draft.trim())
      setDraft('')
    } else {
      if (images.uploading) return
      const text = images.compose(draft)
      if (!text) return
      create.mutate(text)
    }
  }

  return (
    // Addressable from elsewhere (the summary panel jumps here), which needs
    // both a handle and whether it is currently open.
    <div
      data-panel='notes'
      data-panel-expanded={expanded ? 'true' : 'false'}
      className='overflow-hidden rounded-xl border border-slate-200 bg-white dark:bg-card dark:border-border'
    >
      <button
        type='button'
        data-panel-toggle='notes'
        onClick={() => setExpanded((v) => !v)}
        className='flex w-full flex-col px-5 py-3.5 text-left transition-colors hover:bg-slate-50/50 dark:hover:bg-white/[0.02]'
      >
        <span className='flex w-full items-center gap-2.5'>
          <MessageSquare className='h-3.5 w-3.5 shrink-0 text-slate-400' />
          <span className='text-[13px] font-medium text-slate-800 dark:text-slate-200'>
            {title || 'Comments'}
          </span>
          {/* The badge counts what PEOPLE wrote (comments and note rows) — system entries
              (state changes, change reasons, integration events) ride the thread but never
              the count (army 6 L6: "2" over one comment). */}
          {badgeCount > 0 && (
            <span
              className='rounded-full bg-slate-100 px-1.5 py-px text-[10.5px] font-semibold tabular-nums text-slate-500 dark:bg-muted dark:text-slate-400'
              data-notes-badge
            >
              {badgeCount}
            </span>
          )}
          <NewSinceChip count={newComments} tab='comments' />
          <ChevronDown
            className={`ml-auto h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150${expanded ? ' rotate-180' : ''}`}
          />
        </span>
        {/* Collapsed: the latest note rides the header so the panel answers
            "anything new?" without a click. */}
        {!expanded &&
          !isNew &&
          allEntries.length > 0 &&
          (() => {
            // Newest entry — the thread sorts newest-first now.
            const last = allEntries[0]
            const who =
              last.kind === 'comment' ? authorName(last.comment) : (last.note.user_name ?? 'System')
            // A recorded note (a Send Back reason) is plain text as typed —
            // "qty <5 per site>" must not lose its words to the tag strip a
            // comment's markup needs (army 11 a1 F-5).
            // A partner's comment previews as its plain words (it is never markup here).
            const text =
              last.kind === 'comment' && last.comment.partner_org_id
                ? partnerPlainText(last.comment.text).replace(/\s+/g, ' ')
                : notePreviewText(last)
            if (!text) return null
            return (
              <span className='mt-1 w-full truncate pl-6 text-[11.5px] text-slate-400'>
                <span className='font-medium text-slate-500 dark:text-slate-400'>{who}:</span>{' '}
                {/* plain mode resolves record references to their display
                    labels (orders/283819 → AB20-1413) without nesting
                    links inside the expand-toggle button. */}
                <AutolinkedText text={text} plain />
              </span>
            )
          })()}
      </button>
      {expanded && (
        <div className='border-t border-slate-100 px-5 py-4 dark:border-border/60'>
          {isNew ? (
            <div className='space-y-4'>
              <form onSubmit={handleSubmit} className='space-y-2'>
                <MentionTextarea
                  value={draft}
                  onChange={setDraft}
                  placeholder='Write a comment…'
                  rows={3}
                  className='text-[13px]'
                />
                <div className='flex items-center justify-between'>
                  <p className='text-[11px] text-slate-400'>
                    Comment will be posted after the record is saved.
                  </p>
                  <Button type='submit' size='sm' disabled={!draft.trim()}>
                    Queue
                  </Button>
                </div>
              </form>
              {(queuedComments ?? []).length > 0 && (
                <div className='space-y-2'>
                  <Separator />
                  {(queuedComments ?? []).map((text, i) => (
                    <div
                      key={i}
                      className='flex items-start gap-2.5 rounded-lg border border-dashed border-amber-200/70 bg-amber-50/40 px-3 py-2 dark:border-amber-500/20 dark:bg-amber-500/5'
                    >
                      <span className='mt-0.5 inline-flex shrink-0 items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:bg-amber-500/15 dark:text-amber-400'>
                        Pending
                      </span>
                      <p className='text-[13px] leading-relaxed text-slate-600 dark:text-slate-300'>
                        {text}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {!thread && whileTyping.replies.length > 0 && (
                <div className='mb-2'>
                  <RepliesWhileTyping
                    replies={whileTyping.replies.map((c) => ({
                      id: c.id,
                      name: authorName(c),
                      text: notePreviewText({ kind: 'comment', comment: c }),
                      created_at: c.created_at
                    }))}
                    onDismiss={whileTyping.dismiss}
                    onJump={jumpToComment}
                  />
                </div>
              )}
              {partnerThreads.length > 0 && (
                <PartnerThreadTabs
                  threads={partnerThreads}
                  internalCount={internalPeople}
                  current={thread}
                  onPick={setPickedThread}
                />
              )}
              {thread && threadInfo ? (
                <PartnerReplyBox
                  key={threadInfo.orgId}
                  collection={collection}
                  item={String(item)}
                  orgId={threadInfo.orgId}
                  orgName={threadInfo.name}
                  value={partnerDrafts[threadInfo.orgId] ?? ''}
                  onChange={(text) => setPartnerDrafts((d) => ({ ...d, [threadInfo.orgId]: text }))}
                  onPosted={() => queryClient.invalidateQueries({ queryKey })}
                />
              ) : (
                <form ref={composerRef} onSubmit={handleSubmit} className='space-y-2'>
                  {gitlab.shown.length > 0 && <GitlabSharedNotice />}
                  <MentionTextarea
                    value={draft}
                    onChange={setDraft}
                    onImages={images.addFiles}
                    placeholder='Write a comment… paste or drop a screenshot to attach it'
                    rows={3}
                    className='text-[13px]'
                  />
                  <CommentImageStrip images={images} />
                  <div className='flex items-center justify-between'>
                    <p className='text-[11px] text-slate-400'>
                      Type @ plus two letters to mention a teammate, or @owners to notify everyone
                      currently assigned.
                    </p>
                    <span className='flex items-center gap-1.5'>
                      <button
                        type='button'
                        disabled={!draft.trim() || cleaning}
                        onClick={() => void cleanDraft()}
                        data-tip='✨ Fix grammar & clarity (meaning preserved)'
                        className='rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-500 hover:bg-muted disabled:opacity-50 dark:border-border'
                      >
                        {cleaning ? '…' : '✨ Polish'}
                      </button>
                      <Button
                        type='submit'
                        size='sm'
                        disabled={
                          (!draft.trim() && !images.hasReady) ||
                          images.uploading ||
                          create.isPending
                        }
                      >
                        {create.isPending
                          ? 'Posting…'
                          : images.uploading
                            ? 'Uploading…'
                            : 'Comment'}
                      </Button>
                    </span>
                  </div>
                </form>
              )}
              {typists.map((t) => (
                <p
                  key={t.field ?? ''}
                  className='flex items-center gap-1.5 text-[11.5px] italic text-slate-400 dark:text-slate-500'
                  data-note-typing={t.field ?? ''}
                  aria-live='polite'
                >
                  <span className='h-1.5 w-1.5 animate-pulse rounded-full bg-nvr-cyan motion-reduce:animate-none' />
                  {signalSentence(
                    t.names,
                    t.field
                      ? `replying on ${fieldComments?.labelOf(t.field) ?? titleCase(t.field)}`
                      : 'replying'
                  )}
                  …
                </p>
              ))}
              <Separator className='my-4' />
              {threadEntries.length > 0 && !thread && (
                <div className='mb-3 flex flex-wrap items-center gap-1.5' data-notes-filters>
                  {(['people', 'system', 'integration'] as NoteKind[]).map((k) => {
                    const on = !kindOff.has(k)
                    const n = kindCounts[k]
                    return (
                      <button
                        key={k}
                        type='button'
                        onClick={() => toggleKind(k)}
                        aria-pressed={on}
                        data-notes-filter={k}
                        disabled={n === 0 && on}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-px text-[11px] font-medium transition-colors ${
                          on
                            ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
                            : 'border-slate-200 text-slate-400 line-through decoration-slate-300 dark:border-border'
                        } disabled:opacity-50`}
                        title={
                          k === 'people'
                            ? 'Comments and notes people wrote'
                            : k === 'system'
                              ? 'State changes, change reasons, addendums and imports'
                              : 'Events an integration recorded'
                        }
                      >
                        {NOTE_KIND_LABELS[k]}
                        <span className='tabular-nums text-[10px] opacity-70'>{n}</span>
                      </button>
                    )
                  })}
                  <input
                    value={noteQuery}
                    onChange={(e) => setNoteQuery(e.target.value)}
                    placeholder='Search notes…'
                    aria-label='Search notes'
                    data-notes-search
                    className='ml-auto h-6 w-[150px] rounded-md border border-slate-200 bg-background px-2 text-[11.5px] dark:border-border'
                  />
                  {filtering && (
                    <span className='text-[10.5px] tabular-nums text-slate-400' data-notes-shown>
                      {visibleEntries.length} of {threadEntries.length}
                    </span>
                  )}
                </div>
              )}
              {isLoading ? (
                <div className='space-y-4'>
                  {(['a', 'b'] as const).map((k) => (
                    <div key={k} className='flex gap-3'>
                      <div className='h-8 w-8 shrink-0 animate-pulse rounded-full bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
                      <div className='flex-1 space-y-1.5'>
                        <div className='h-3 w-32 animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
                        <div className='h-3 w-full animate-pulse rounded bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]' />
                      </div>
                    </div>
                  ))}
                </div>
              ) : isError ? (
                <p className='py-6 text-center text-[12px] text-red-500'>
                  Failed to load comments.
                </p>
              ) : threadEntries.length === 0 ? (
                <p className='py-6 text-center text-[12px] text-slate-400'>No notes yet.</p>
              ) : visibleEntries.length === 0 ? (
                <p className='py-6 text-center text-[12px] text-slate-400'>
                  No notes match — clear the search or turn a filter back on.
                </p>
              ) : (
                <div className='nvr-stagger-direct space-y-4'>
                  {visibleEntries.map((entry) => {
                    if (entry.kind === 'related') {
                      return (
                        <div key={entry.note.id} className='nvr-section-enter'>
                          <RecordedNote
                            note={entry.note}
                            collection={collection}
                            item={String(item)}
                          />
                        </div>
                      )
                    }
                    const c = entry.comment
                    const isOwn = userId === c.user.id
                    // An organisation's thread: delete only (own, or an administrator), never
                    // a rich-text edit of text stored as escaped paragraphs.
                    const inOrgThread = !!c.partner_org_id
                    const mayDelete = isOwn || (inOrgThread && isAdmin)
                    const isEditing = editingId === c.id
                    return (
                      <div
                        key={c.id}
                        data-comment-id={c.id}
                        className='nvr-section-enter group flex gap-3 rounded-lg'
                      >
                        <UserAvatar
                          userId={c.user.id}
                          className='h-8 w-8'
                          fallback={
                            <Avatar className='h-8 w-8 shrink-0'>
                              <AvatarFallback className='bg-[#cbd5e1] text-[11px] font-semibold text-[#334155] dark:bg-[#475569] dark:text-[#f1f5f9]'>
                                {initials(c.user)}
                              </AvatarFallback>
                            </Avatar>
                          }
                        />
                        <div className='min-w-0 flex-1'>
                          <div className='flex items-center gap-2'>
                            {c.tracker ? (
                              <MirroredAuthor
                                from={c.tracker}
                                className='text-[13px] font-medium text-slate-800 dark:text-slate-100'
                              />
                            ) : (
                              <span
                                className='text-[13px] font-medium text-slate-800'
                                data-comment-acting-admin={c.acting_admin?.id || undefined}
                              >
                                {authorName(c)}
                              </span>
                            )}
                            {/* Who wrote it, only as the server says (`origin`); unknown = no label. */}
                            {inOrgThread &&
                              partnerAuthorship(c) !== null &&
                              (partnerAuthorship(c) === 'partner' ? (
                                <PartnerThreadBadge
                                  name={c.partner_org_name}
                                  tip={`Written by someone at ${c.partner_org_name || 'the partner organisation'}`}
                                  className='border-transparent dark:border-transparent'
                                />
                              ) : (
                                <span
                                  data-comment-staff=''
                                  data-tip='Written by staff — the organisation sees it as “Staff”'
                                  className='inline-flex shrink-0 items-center rounded bg-slate-100 px-1.5 py-px text-[10.5px] font-medium leading-4 text-slate-600 dark:bg-muted dark:text-slate-300'
                                >
                                  Staff
                                </span>
                              ))}
                            <AgentBadge label={c.via_agent} />
                            {c.via_email && (
                              <span
                                data-comment-via-email=''
                                data-tip='Sent by email — written by replying to an email from the app'
                                className='inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-slate-500 dark:text-slate-400'
                              >
                                <Mail className='h-3 w-3' aria-hidden />
                                <span className='sr-only'>Sent by email</span>
                              </span>
                            )}
                            <span
                              className='text-[11px] text-slate-400'
                              data-tip={formatDateTime(c.created_at)}
                            >
                              <RelativeTime value={c.created_at} />
                            </span>
                            {c.updated_at && c.updated_at !== c.created_at && (
                              <span className='text-[10px] text-slate-300'>(edited)</span>
                            )}
                            {c.field && (
                              <FieldTag
                                field={c.field}
                                label={fieldComments?.labelOf(c.field) ?? titleCase(c.field)}
                                resolved={!!c.resolved_at}
                                onJump={
                                  fieldComments ? () => fieldComments.jump(c.field!) : undefined
                                }
                              />
                            )}
                            {!isEditing && (
                              <div
                                className={`ml-auto flex items-center gap-1 transition-opacity group-hover:opacity-100 focus-within:opacity-100 ${
                                  confirmDeleteId === c.id ? 'opacity-100' : 'opacity-0'
                                }`}
                              >
                                <button
                                  type='button'
                                  title='Make a task from this comment'
                                  aria-label='Make a task from this comment'
                                  className='rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-muted'
                                  onClick={() => makeTask.mutate(c)}
                                >
                                  <ClipboardPlus className='h-3 w-3' />
                                </button>
                                {mayDelete &&
                                  (confirmDeleteId === c.id ? (
                                    <>
                                      <button
                                        type='button'
                                        // biome-ignore lint/a11y/noAutofocus: the trash button it replaces just unmounted — keep keyboard focus on the confirm
                                        autoFocus
                                        disabled={remove.isPending}
                                        data-comment-delete-confirm={c.id}
                                        className='rounded bg-red-600 px-1.5 py-px text-[10.5px] font-medium text-white transition-colors hover:bg-red-700 disabled:opacity-60'
                                        onClick={() =>
                                          remove.mutate(c.id, {
                                            onSettled: () => setConfirmDeleteId(null)
                                          })
                                        }
                                      >
                                        {remove.isPending ? 'Deleting…' : 'Delete comment?'}
                                      </button>
                                      <button
                                        type='button'
                                        className='rounded px-1.5 py-px text-[10.5px] font-medium text-slate-500 transition-colors hover:bg-slate-100 dark:hover:bg-muted'
                                        onClick={() => setConfirmDeleteId(null)}
                                      >
                                        Keep
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      {!inOrgThread && (
                                        <button
                                          type='button'
                                          title='Edit comment'
                                          aria-label='Edit comment'
                                          className='rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700'
                                          onClick={() => {
                                            setEditingId(c.id)
                                            setEditText(c.text)
                                          }}
                                        >
                                          <Pencil className='h-3 w-3' />
                                        </button>
                                      )}
                                      <button
                                        type='button'
                                        title='Delete comment'
                                        aria-label='Delete comment'
                                        className='rounded p-1 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-500'
                                        onClick={() => setConfirmDeleteId(c.id)}
                                      >
                                        <Trash2 className='h-3 w-3' />
                                      </button>
                                    </>
                                  ))}
                              </div>
                            )}
                          </div>
                          {isEditing ? (
                            <div className='mt-1.5 space-y-2'>
                              <MentionTextarea
                                value={editText}
                                onChange={setEditText}
                                rows={3}
                                className='text-[13px]'
                              />
                              <div className='flex items-center gap-1.5'>
                                <Button
                                  size='sm'
                                  className='h-7 gap-1.5'
                                  disabled={!editText.trim() || update.isPending}
                                  onClick={() => update.mutate({ id: c.id, text: editText.trim() })}
                                >
                                  <Check className='h-3 w-3' /> Save
                                </Button>
                                <Button
                                  size='sm'
                                  variant='outline'
                                  className='h-7 gap-1.5'
                                  onClick={() => {
                                    setEditingId(null)
                                    setEditText('')
                                  }}
                                >
                                  <X className='h-3 w-3' /> Cancel
                                </Button>
                              </div>
                            </div>
                          ) : c.partner_org_id ? (
                            <PartnerPlainBody text={c.text} />
                          ) : c.tracker ? (
                            <MirroredBody
                              text={c.text}
                              className='mt-0.5 text-[13px] leading-relaxed text-slate-600 dark:text-slate-300'
                            />
                          ) : (
                            <CommentBody
                              text={c.text}
                              record={{ collection, itemId: item }}
                              caption={`${authorName(c)} · ${formatRelative(c.created_at)}`}
                              className='mt-0.5 whitespace-pre-wrap text-[13px] leading-relaxed text-slate-600'
                            />
                          )}
                          {!isEditing && (
                            <MentionReceipts
                              comment={c}
                              collection={collection}
                              item={String(item)}
                            />
                          )}
                          {!isEditing && (
                            <SeenByLine
                              people={c.seen_by}
                              hasMentions={mentionedOthers(c).length > 0}
                              exclude={
                                new Set(mentionedOthers(c).map((m) => String(m.id).toUpperCase()))
                              }
                            />
                          )}
                          {/* Reactions: aggregated chips + hover palette */}
                          {!isEditing && (
                            <div className='mt-1 flex flex-wrap items-center gap-1'>
                              {(c.reactions ?? []).map((r) => (
                                <button
                                  key={r.emoji}
                                  type='button'
                                  onClick={() => react.mutate({ id: c.id, emoji: r.emoji })}
                                  className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[11px] transition-colors ${
                                    r.mine
                                      ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
                                      : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300 dark:border-border dark:bg-muted dark:text-slate-300'
                                  }`}
                                >
                                  {r.emoji}
                                  <span className='tabular-nums text-[10px] font-semibold'>
                                    {r.count}
                                  </span>
                                </button>
                              ))}
                              <span className='relative'>
                                <button
                                  type='button'
                                  onClick={() => setReactMenuId(reactMenuId === c.id ? null : c.id)}
                                  className='rounded p-0.5 text-slate-300 transition-colors hover:bg-slate-100 hover:text-slate-500 dark:hover:bg-muted'
                                  aria-label='Add reaction'
                                >
                                  <SmilePlus className='h-3.5 w-3.5' />
                                </button>
                                {reactMenuId === c.id && (
                                  <span className='absolute bottom-6 left-0 z-20 flex gap-0.5 rounded-full border border-slate-200 bg-white px-1.5 py-1 shadow-lg dark:border-border dark:bg-popover'>
                                    {REACTION_EMOJI.map((e) => (
                                      <button
                                        key={e}
                                        type='button'
                                        onClick={() => {
                                          react.mutate({ id: c.id, emoji: e })
                                          setReactMenuId(null)
                                        }}
                                        className='rounded-full px-1 text-[14px] hover:bg-muted'
                                      >
                                        {e}
                                      </button>
                                    ))}
                                  </span>
                                )}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
