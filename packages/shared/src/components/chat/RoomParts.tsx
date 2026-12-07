import {
  CalendarDays,
  ChevronLeft,
  ExternalLink,
  FileText,
  Link2,
  Pin,
  Sparkles,
  Users,
  X
} from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useNivaroClient } from '../../context'
import { safeLinkKind } from '../../lib/safe-href'
import { cn, formatFileSize, formatRelative } from '../../lib/utils'
import { useFileDownload } from '../item-edit/file-download'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import {
  type ChatMessage,
  canOpenDm,
  openDmWith,
  type PinnedMessage,
  useChatThread,
  useDebouncedMemberQuery,
  usePagedMembers
} from './chat-core'
import { useRoomInfo, useRoomShared, useRoomSummary } from './chat-hooks'
import { MemberLoadMore, MemberOnlineDot, MemberSearchBox, memberCountLabel } from './MemberPaging'
import { OutsideRoomBadge } from './OutsideRoomBadge'

/**
 * Pieces of a chat room that are not the message list itself: the thread
 * pane (#927), the room info drawer (#978 — members, pins, files, links,
 * #944; summaries over any range, #945), outbox bubbles (#983), the channel
 * purpose strip (#936), the welcome note (#961) and jump-to-date (#976).
 */

interface Th {
  divider: string
  surface: string
  accentText: string
  accentSoft: string
  bubbleMine: string
  input: string
  action: string
}

// ── Thread pane ──────────────────────────────────────────────────────────────

export function ThreadPane({
  room,
  rootId,
  th,
  onClose,
  renderRow,
  renderComposer,
  renderOutbox
}: {
  room: string
  rootId: number
  th: Th
  onClose: () => void
  renderRow: (m: ChatMessage, opts: { inThread: true }) => ReactNode
  renderComposer: (parentId: number) => ReactNode
  renderOutbox: (parentId: number) => ReactNode
}) {
  const { root, replies, loading } = useChatThread(room, rootId)
  const summary = useRoomSummary()
  const [text, setText] = useState<string | null>(null)
  const endRef = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll per new reply
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [replies.length])
  return (
    <div
      className={cn('absolute inset-0 z-20 flex min-h-0 flex-col', th.surface)}
      data-chat-thread={rootId}
    >
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-3 py-2', th.divider)}>
        <button
          type='button'
          onClick={onClose}
          className='rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/10 dark:hover:text-slate-100'
          aria-label='Back to the conversation'
        >
          <ChevronLeft className='h-4 w-4' strokeWidth={2} />
        </button>
        <p className='flex-1 text-[13px] font-semibold text-slate-800 dark:text-slate-100'>
          Thread
          <span className='ml-1.5 text-[11px] font-normal text-slate-500 dark:text-slate-400'>
            {replies.length} {replies.length === 1 ? 'reply' : 'replies'}
          </span>
        </p>
        {replies.length >= 2 && (
          <button
            type='button'
            disabled={summary.isPending}
            onClick={() =>
              summary.mutate(
                { room, thread: rootId },
                { onSuccess: (d) => setText(d.summary ?? 'Not enough to summarize yet.') }
              )
            }
            className={cn(
              'flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium hover:bg-slate-100 disabled:opacity-50 dark:hover:bg-muted',
              th.accentText
            )}
            data-chat-thread-summarize
          >
            <Sparkles className='h-3.5 w-3.5' />
            {summary.isPending ? 'Summarizing…' : 'Summarize'}
          </button>
        )}
      </div>
      {text && (
        <div
          className={cn(
            'shrink-0 border-b px-3 py-2 text-[11.5px] leading-snug text-slate-700 dark:text-slate-200',
            th.divider
          )}
        >
          {text}
        </div>
      )}
      <div className='min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-3'>
        {loading ? (
          <p className='py-6 text-center text-[12px] text-slate-500'>Loading…</p>
        ) : (
          <>
            {root && (
              <div className={cn('border-b pb-2.5', th.divider)}>
                {renderRow(root, { inThread: true })}
              </div>
            )}
            {replies.map((m) => (
              <div key={m.id}>{renderRow(m, { inThread: true })}</div>
            ))}
            {renderOutbox(rootId)}
          </>
        )}
        <div ref={endRef} />
      </div>
      {renderComposer(rootId)}
    </div>
  )
}

// ── Outbox bubbles (#983 / #984 / #2782) — OutboxBubbles.tsx ───────────────

export { OutboxBubbles } from './OutboxBubbles'

// ── Channel purpose + pinned links (#936), welcome note (#961) ──────────────

export function ChannelIntro({
  description,
  links,
  th,
  navigate
}: {
  description: string | null | undefined
  links: Array<{ label: string; url: string }> | undefined
  th: Th
  navigate?: (url: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (!description && !links?.length) return null
  return (
    <div className={cn('shrink-0 border-b px-3 py-1.5', th.divider)} data-chat-channel-intro>
      <div className='flex items-start gap-2'>
        {description && (
          <p
            className={cn(
              'min-w-0 flex-1 text-[11.5px] leading-snug text-slate-600 dark:text-slate-300',
              !open && 'line-clamp-1'
            )}
          >
            {description}
          </p>
        )}
        {description && description.length > 80 && (
          <button
            type='button'
            onClick={() => setOpen((o) => !o)}
            className='shrink-0 text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-100'
          >
            {open ? 'Less' : 'More'}
          </button>
        )}
      </div>
      {!!links?.length && (
        <div className='mt-1 flex flex-wrap gap-1.5'>
          {links
            .filter((l) => safeLinkKind(l.url) !== null)
            .map((l) => (
              <a
                key={l.url}
                href={l.url}
                target={safeLinkKind(l.url) === 'internal' ? undefined : '_blank'}
                rel='noopener noreferrer'
                onClick={(e) => {
                  if (safeLinkKind(l.url) === 'internal' && navigate) {
                    e.preventDefault()
                    navigate(l.url)
                  }
                }}
                className='inline-flex max-w-[200px] items-center gap-1 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-700 hover:border-slate-300 dark:border-border dark:bg-card dark:text-slate-200'
                data-chat-channel-link
              >
                <Link2 className='h-3 w-3 shrink-0 opacity-60' />
                <span className='truncate'>{l.label}</span>
              </a>
            ))}
        </div>
      )}
    </div>
  )
}

export function WelcomeNote({
  note,
  channelName,
  onDismiss,
  th
}: {
  note: string
  channelName: string
  onDismiss: () => void
  th: Th
}) {
  return (
    <div
      className={cn(
        'mx-3 mt-3 rounded-xl border px-3 py-2.5',
        th.divider,
        'bg-slate-50 dark:bg-muted/40'
      )}
      data-chat-welcome
    >
      <div className='flex items-start gap-2'>
        <div className='min-w-0 flex-1'>
          <p className='text-[12px] font-semibold text-slate-800 dark:text-slate-100'>
            Welcome to {channelName}
          </p>
          <p className='mt-0.5 whitespace-pre-wrap text-[11.5px] leading-snug text-slate-600 dark:text-slate-300'>
            {note}
          </p>
        </div>
        <button
          type='button'
          onClick={onDismiss}
          className='shrink-0 rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-white dark:text-slate-300 dark:hover:bg-card'
          data-chat-welcome-dismiss
        >
          Got it
        </button>
      </div>
    </div>
  )
}

// ── Jump to a date (#976) ────────────────────────────────────────────────────

/** The jump-to-date picker body — used by JumpToDate's own popover and by the room
 *  header's More menu. */
export function JumpToDateForm({
  onJump,
  onDone
}: {
  onJump: (dateIso: string) => void
  onDone?: () => void
}) {
  const [value, setValue] = useState('')
  return (
    <>
      <p className='pb-1.5 text-[12px] font-semibold text-slate-800 dark:text-slate-100'>
        Jump to a date
      </p>
      <input
        type='date'
        value={value}
        max={new Date().toISOString().slice(0, 10)}
        onChange={(e) => setValue(e.target.value)}
        className='h-8 w-full rounded-md border border-slate-200 bg-white px-2 text-[12px] outline-none dark:border-border dark:bg-background dark:text-slate-100'
        aria-label='Date'
      />
      <div className='mt-2 flex gap-1.5'>
        {[
          ['Yesterday', 1],
          ['Last week', 7],
          ['Last month', 30]
        ].map(([l, d]) => (
          <button
            key={l as string}
            type='button'
            onClick={() => {
              const t = new Date(Date.now() - (d as number) * 86_400_000)
              t.setHours(0, 0, 0, 0)
              onJump(t.toISOString())
              onDone?.()
            }}
            className='flex-1 rounded-md border border-slate-200 px-1 py-1 text-[10.5px] text-slate-600 hover:bg-muted dark:border-border dark:text-slate-300'
          >
            {l}
          </button>
        ))}
      </div>
      <button
        type='button'
        disabled={!value}
        onClick={() => {
          const [y, m, d] = value.split('-').map(Number)
          onJump(new Date(y, m - 1, d).toISOString())
          onDone?.()
        }}
        className='mt-2 h-8 w-full rounded-md bg-nvr-cyan text-[12px] font-medium text-white disabled:opacity-40'
      >
        Go
      </button>
    </>
  )
}

export function JumpToDate({ onJump }: { onJump: (dateIso: string) => void }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          className='rounded-md p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/10 dark:hover:text-slate-100'
          aria-label='Jump to a date'
          title='Jump to a date'
          data-chat-jump-date
        >
          <CalendarDays className='h-3.5 w-3.5' strokeWidth={2} />
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-[220px] p-2.5'>
        <JumpToDateForm onJump={onJump} onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

// ── Room info drawer (#978, #944, #945, #980) ────────────────────────────────

type InfoTab = 'members' | 'pinned' | 'files' | 'links'

export function RoomInfoDrawer({
  room,
  label,
  th,
  pins,
  onClose,
  onOpenMessage,
  renderAvatar,
  onUnpin,
  navigate
}: {
  room: string
  label: string
  th: Th
  pins: PinnedMessage[]
  onClose: () => void
  onOpenMessage: (id: number) => void
  renderAvatar: (id: string, name: string | null) => ReactNode
  onUnpin: (id: number) => void
  navigate?: (url: string) => void
}) {
  const client = useNivaroClient()
  const downloadClick = useFileDownload()
  const info = useRoomInfo(room)
  const [tab, setTab] = useState<InfoTab>('members')
  const shared = useRoomShared(room, tab === 'files' || tab === 'links')
  const [sharedQ, setSharedQ] = useState('')
  const sq = sharedQ.trim().toLowerCase()
  const sharedFiles = sq
    ? shared.files.filter((f) => `${f.name} ${f.sender_name ?? ''}`.toLowerCase().includes(sq))
    : shared.files
  const sharedLinks = sq
    ? shared.links.filter((l) => `${l.url} ${l.sender_name ?? ''}`.toLowerCase().includes(sq))
    : shared.links
  // #3082: a big room's info carries only the first page; the rest (and any search)
  // pages from the server. A small room is complete already and filters in place.
  const [memberQ, setMemberQ] = useState('')
  const debouncedMemberQ = useDebouncedMemberQuery(memberQ, 250)
  const mq = memberQ.trim().toLowerCase()
  const complete = !!info && info.members.length >= info.member_count
  const paged = usePagedMembers(
    room,
    `/chat/rooms/${encodeURIComponent(room)}/members`,
    debouncedMemberQ,
    tab === 'members' && !!info && !complete
  )
  const shownMembers = complete
    ? mq
      ? info.members.filter((m) => m.name.toLowerCase().includes(mq.replace(/^@/, '')))
      : info.members
    : paged.members
  const memberTotal = complete ? shownMembers.length : paged.total
  const summary = useRoomSummary()
  const [since, setSince] = useState('')
  const [summaryText, setSummaryText] = useState<string | null>(null)
  const tabs: Array<[InfoTab, string]> = [
    ['members', `Members${info ? ` · ${info.member_count}` : ''}`],
    ['pinned', `Pinned${pins.length ? ` · ${pins.length}` : ''}`],
    ['files', `Files${info?.file_count ? ` · ${info.file_count}` : ''}`],
    ['links', 'Links']
  ]
  return (
    <div
      className={cn('absolute inset-0 z-20 flex min-h-0 flex-col', th.surface)}
      data-chat-room-info
    >
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-3 py-2', th.divider)}>
        <button
          type='button'
          onClick={onClose}
          className='rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/10 dark:hover:text-slate-100'
          aria-label='Back to the conversation'
        >
          <ChevronLeft className='h-4 w-4' strokeWidth={2} />
        </button>
        <p className='min-w-0 flex-1 truncate text-[13px] font-semibold text-slate-800 dark:text-slate-100'>
          {label}
        </p>
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        <dl
          className={cn(
            'grid grid-cols-2 gap-x-3 gap-y-2 border-b px-3 py-3 text-[11.5px]',
            th.divider
          )}
        >
          <div>
            <dt className='text-slate-500 dark:text-slate-400'>Members</dt>
            <dd className='font-medium text-slate-800 dark:text-slate-100'>
              {info ? `${info.member_count} · ${info.online_count} online` : '—'}
            </dd>
          </div>
          <div>
            <dt className='text-slate-500 dark:text-slate-400'>Your notifications</dt>
            <dd className='font-medium text-slate-800 dark:text-slate-100'>
              {info
                ? info.notify.muted
                  ? 'Muted'
                  : info.notify.mode === 'mentions'
                    ? 'Mentions only'
                    : 'All messages'
                : '—'}
            </dd>
          </div>
          {(info?.created_by || info?.created_at) && (
            <div className='col-span-2'>
              <dt className='text-slate-500 dark:text-slate-400'>Started</dt>
              <dd className='font-medium text-slate-800 dark:text-slate-100'>
                {[
                  info?.created_by ? `by ${info.created_by}` : null,
                  info?.created_at
                    ? new Date(info.created_at).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                        year: 'numeric'
                      })
                    : null
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </dd>
            </div>
          )}
        </dl>
        <div className={cn('border-b px-3 py-2.5', th.divider)} data-chat-summarize-range>
          <p className='text-[11.5px] font-semibold text-slate-700 dark:text-slate-200'>
            Summarize
          </p>
          <div className='mt-1.5 flex flex-wrap items-center gap-1.5'>
            {[
              ['Last day', 1],
              ['Last week', 7]
            ].map(([l, d]) => (
              <button
                key={l as string}
                type='button'
                disabled={summary.isPending}
                onClick={() =>
                  summary.mutate(
                    {
                      room,
                      since: new Date(Date.now() - (d as number) * 86_400_000).toISOString()
                    },
                    {
                      onSuccess: (r) =>
                        setSummaryText(
                          r.summary ?? `Only ${r.count} messages — nothing to summarize.`
                        )
                    }
                  )
                }
                className='rounded-full border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600 hover:bg-muted disabled:opacity-50 dark:border-border dark:text-slate-300'
              >
                {l}
              </button>
            ))}
            <input
              type='date'
              value={since}
              onChange={(e) => setSince(e.target.value)}
              className='h-6 rounded-md border border-slate-200 bg-white px-1.5 text-[11px] outline-none dark:border-border dark:bg-background dark:text-slate-100'
              aria-label='Summarize since'
            />
            <button
              type='button'
              disabled={!since || summary.isPending}
              onClick={() => {
                const [y, m, d] = since.split('-').map(Number)
                summary.mutate(
                  { room, since: new Date(y, m - 1, d).toISOString() },
                  {
                    onSuccess: (r) =>
                      setSummaryText(
                        r.summary ?? `Only ${r.count} messages — nothing to summarize.`
                      )
                  }
                )
              }}
              className={cn(
                'inline-flex items-center gap-1 text-[11px] font-medium disabled:opacity-40',
                th.accentText
              )}
            >
              <Sparkles className='h-3 w-3' /> {summary.isPending ? 'Summarizing…' : 'Since then'}
            </button>
          </div>
          {summaryText && (
            <p className='mt-2 text-[11.5px] leading-snug text-slate-700 dark:text-slate-200'>
              {summaryText}
            </p>
          )}
        </div>
        <div className={cn('flex gap-1 border-b px-2 pt-1.5', th.divider)} role='tablist'>
          {tabs.map(([k, l]) => (
            <button
              key={k}
              type='button'
              role='tab'
              aria-selected={tab === k}
              onClick={() => setTab(k)}
              className={cn(
                '-mb-px border-b-2 px-2 pb-1.5 text-[11.5px] font-medium',
                tab === k
                  ? 'border-slate-800 text-slate-800 dark:border-slate-100 dark:text-slate-100'
                  : 'border-transparent text-slate-500 hover:text-slate-700 dark:text-slate-400'
              )}
              data-chat-info-tab={k}
            >
              {l}
            </button>
          ))}
        </div>
        <div className='px-3 py-2'>
          {tab === 'members' && (
            <>
              {info && info.member_count > 10 && (
                <div className='mb-2 space-y-1'>
                  <MemberSearchBox value={memberQ} onChange={setMemberQ} />
                  <p
                    className='text-[10.5px] tabular-nums text-slate-500 dark:text-slate-400'
                    data-chat-member-count
                  >
                    {memberCountLabel(memberTotal, !!mq)}
                  </p>
                </div>
              )}
              {shownMembers.length ? (
                <ul className='space-y-1'>
                  {shownMembers.map((m) => (
                    <li key={m.id} className='flex items-center gap-2 py-0.5'>
                      {renderAvatar(m.id, m.name)}
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate text-[12px] text-slate-800 dark:text-slate-100'>
                          {m.name}
                        </span>
                        {m.title && (
                          <span className='block truncate text-[10.5px] text-slate-500'>
                            {m.title}
                          </span>
                        )}
                      </span>
                      {m.online && (
                        <span className='flex items-center gap-1 text-[10.5px] text-emerald-700 dark:text-emerald-400'>
                          <MemberOnlineDot online />
                          Online
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className='py-4 text-center text-[11.5px] text-slate-500'>
                  {!info || (!complete && paged.loading)
                    ? 'Loading…'
                    : mq
                      ? 'No one matches.'
                      : 'Anyone who can open this room can read it.'}
                </p>
              )}
              {!complete && (
                <MemberLoadMore
                  hasMore={paged.hasMore}
                  loading={paged.loadingMore}
                  onLoad={paged.loadMore}
                />
              )}
            </>
          )}
          {tab === 'pinned' &&
            (pins.length ? (
              <ul className='space-y-1.5'>
                {pins.map((p) => (
                  <li key={p.pin_id} className='flex items-start gap-1.5 text-[11.5px]'>
                    <Pin className='mt-0.5 h-3 w-3 shrink-0 text-slate-400' />
                    <button
                      type='button'
                      onClick={() => onOpenMessage(p.id)}
                      className='min-w-0 flex-1 text-left text-slate-700 hover:underline dark:text-slate-200'
                    >
                      <span className='font-medium'>{p.sender_name ?? 'Someone'}: </span>
                      {p.message.length > 160 ? `${p.message.slice(0, 160)}…` : p.message}
                    </button>
                    <button
                      type='button'
                      onClick={() => onUnpin(p.id)}
                      className='shrink-0 text-slate-400 hover:text-red-500'
                      aria-label='Unpin'
                    >
                      <X className='h-3 w-3' />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className='py-4 text-center text-[11.5px] text-slate-500'>
                Nothing pinned. Hover a message and use the pin to keep it here.
              </p>
            ))}
          {(tab === 'files' || tab === 'links') && (
            <input
              value={sharedQ}
              onChange={(e) => setSharedQ(e.target.value)}
              placeholder={tab === 'files' ? 'Search files or people' : 'Search links or people'}
              aria-label='Search shared items'
              data-chat-shared-search
              className='mb-2 h-7 w-full rounded-md border border-slate-200 bg-transparent px-2 text-[11.5px] outline-none focus:border-slate-400 dark:border-slate-700'
            />
          )}
          {tab === 'files' &&
            (shared.loading ? (
              <p className='py-4 text-center text-[11.5px] text-slate-500'>Loading…</p>
            ) : sharedFiles.length ? (
              <ul className='space-y-1'>
                {sharedFiles.map((f) => (
                  <li
                    key={`${f.message_id}:${f.file_id}`}
                    className='flex items-center gap-2 text-[11.5px]'
                  >
                    <FileText className='h-3.5 w-3.5 shrink-0 text-slate-400' />
                    <a
                      href={`${client.fileUrl(f.file_id)}?download=1`}
                      download={f.name || true}
                      onClick={downloadClick(`${client.fileUrl(f.file_id)}?download=1`, f.name)}
                      title='Download'
                      className='min-w-0 flex-1 truncate text-slate-800 hover:underline dark:text-slate-100'
                    >
                      {f.name}
                    </a>
                    <span className='shrink-0 text-[10.5px] text-slate-500'>
                      {f.sender_name ? `${f.sender_name} · ` : ''}
                      {f.size != null ? `${formatFileSize(f.size)} · ` : ''}
                      {formatRelative(f.date_created)}
                    </span>
                    <button
                      type='button'
                      onClick={() => onOpenMessage(f.message_id)}
                      className='shrink-0 text-[10.5px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-100'
                    >
                      Show
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className='py-4 text-center text-[11.5px] text-slate-500'>
                No files shared here yet.
              </p>
            ))}
          {tab === 'links' &&
            (shared.loading ? (
              <p className='py-4 text-center text-[11.5px] text-slate-500'>Loading…</p>
            ) : sharedLinks.length ? (
              <ul className='space-y-1'>
                {sharedLinks.map((l) => (
                  <li
                    key={`${l.message_id}:${l.url}`}
                    className='flex items-center gap-2 text-[11.5px]'
                  >
                    <ExternalLink className='h-3.5 w-3.5 shrink-0 text-slate-400' />
                    <a
                      href={l.url}
                      target='_blank'
                      rel='noopener noreferrer'
                      onClick={(e) => {
                        try {
                          const u = new URL(l.url)
                          if (u.origin === window.location.origin && navigate) {
                            e.preventDefault()
                            navigate(`${u.pathname}${u.search}`)
                          }
                        } catch {
                          /* external */
                        }
                      }}
                      className='min-w-0 flex-1 truncate text-slate-800 hover:underline dark:text-slate-100'
                    >
                      {l.url.replace(/^https?:\/\//, '')}
                    </a>
                    <span className='shrink-0 text-[10.5px] text-slate-500'>
                      {l.sender_name ?? ''}
                      {l.date_created ? ` · ${formatRelative(l.date_created)}` : ''}
                    </span>
                    <button
                      type='button'
                      onClick={() => onOpenMessage(l.message_id)}
                      className='shrink-0 text-[10.5px] font-medium text-slate-500 hover:text-slate-800 dark:hover:text-slate-100'
                    >
                      Show
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className='py-4 text-center text-[11.5px] text-slate-500'>
                No links shared here yet.
              </p>
            ))}
        </div>
      </div>
    </div>
  )
}

export function MemberCountLine({
  room,
  renderAvatar,
  me
}: {
  room: string
  /** Avatar with its presence badge (the room view passes the chat one). */
  renderAvatar?: (id: string, name: string | null) => ReactNode
  me?: string | null
}) {
  const info = useRoomInfo(room)
  const [open, setOpen] = useState(false)
  if (!info) return null
  const label = `${info.member_count} ${info.member_count === 1 ? 'member' : 'members'} · ${info.online_count} online`
  // Open rooms list no members — anyone who can see the room can read it.
  if (!info.members.length) {
    return (
      <p
        className='flex items-center gap-1 truncate text-[11px] text-slate-500 dark:text-slate-400'
        data-chat-member-count
      >
        <Users className='h-3 w-3' />
        {label}
      </p>
    )
  }
  const myId = me ? me.toUpperCase() : null
  // Online first, then by name — the question is usually "who's here now?"
  const members = [...info.members].sort(
    (a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name)
  )
  const canDm = canOpenDm()
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type='button'
          className='flex max-w-full items-center gap-1 truncate rounded text-[11px] text-slate-500 underline-offset-2 hover:text-slate-800 hover:underline dark:text-slate-400 dark:hover:text-slate-100'
          aria-label={`${label} — show members`}
          data-chat-member-count
        >
          <Users className='h-3 w-3 shrink-0' />
          <span className='truncate'>{label}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[260px] p-0' data-chat-member-popover>
        <p className='border-b border-slate-100 px-3 py-2 text-[11.5px] font-semibold text-slate-800 dark:border-border dark:text-slate-100'>
          {label}
        </p>
        <ul className='max-h-[320px] overflow-y-auto p-1'>
          {members.map((m) => {
            const self = !!myId && m.id.toUpperCase() === myId
            const row = (
              <>
                {renderAvatar?.(m.id, m.name)}
                <span className='min-w-0 flex-1'>
                  <span className='block truncate text-[12px] text-slate-800 dark:text-slate-100'>
                    {m.name}
                    {self && <span className='ml-1 text-slate-500 dark:text-slate-400'>(you)</span>}
                    {m.partner && (
                      <OutsideRoomBadge mark={m.partner} className='ml-1.5 align-middle' />
                    )}
                  </span>
                  {m.title && (
                    <span className='block truncate text-[10.5px] text-slate-500 dark:text-slate-400'>
                      {m.title}
                    </span>
                  )}
                </span>
                <span
                  className={cn(
                    'shrink-0 text-[10.5px]',
                    m.online
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-slate-500 dark:text-slate-400'
                  )}
                >
                  {m.online ? 'Online' : 'Offline'}
                </span>
              </>
            )
            return (
              <li key={m.id} data-chat-member={m.online ? 'online' : 'offline'}>
                {canDm && !self ? (
                  <button
                    type='button'
                    onClick={() => {
                      setOpen(false)
                      openDmWith(m.id, m.name)
                    }}
                    title={`Message ${m.name}`}
                    className='flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-muted'
                  >
                    {row}
                  </button>
                ) : (
                  <div className='flex items-center gap-2 px-2 py-1.5'>{row}</div>
                )}
              </li>
            )
          })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}
