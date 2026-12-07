import { PartnerThreadBadge, partnerPlainText, UserAvatar } from '@nivaro/shared'
import { useQuery } from '@tanstack/react-query'
import {
  CheckSquare,
  Clapperboard,
  FileEdit,
  GitBranch,
  History,
  MessageSquare,
  Paperclip,
  Zap
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn, formatRelative } from '@/lib/utils'

/**
 * Record timeline (#325 design pass): a real vertical timeline — event icons
 * sitting on the connector, day groups with counts, author initials, and
 * type filter chips. Data unchanged (GET /timeline/:collection/:item).
 */

export interface TimelineEvent {
  id: string
  type: 'activity' | 'revision' | 'workflow' | 'comment' | 'task' | 'addendum'
  timestamp: string
  user: { id: string; name: string } | null
  /** #645 — a workflow move a delegate made for an out-of-office owner. */
  on_behalf_of?: { id: string; name: string } | null
  title: string
  detail: string | null
  /** Partner workspaces: 'partner' when someone at a partner organisation did it. */
  origin?: string | null
  /** The organisation's thread (comments) or the organisation a share names. */
  partner_org_id?: string | null
  partner_org_name?: string | null
  /** Activity rows: the action ('partner_share' / 'partner_unshare'); older APIs put it in title. */
  action?: string | null
}

/** Readable titles for the partner_* audit rows (api services/partner/org-labels.ts). */
const PARTNER_AUDIT_TITLES: Record<string, string> = {
  partner_sign_in: 'Signed in — {org}',
  partner_read: 'Opened by {org}',
  partner_download: 'File downloaded by {org}',
  partner_create: 'Created by {org}',
  partner_update: 'Updated by {org}',
  partner_move: 'Moved by {org}',
  partner_comment: 'Commented — {org}',
  partner_upload: 'File uploaded by {org}',
  partner_invite: 'Invite sent by {org}',
  partner_team_change: 'Team changed by {org}',
  partner_profile: 'Profile changed by {org}',
  partner_factor_change: 'Sign-in step changed by {org}'
}

const DEDUPE_MS = 10_000

/**
 * A partner comment / update writes an audit row beside the comment / fields-changed row that
 * already shows it: drop the audit row when its twin (same organisation or writer, within a few
 * seconds) is on the list.
 */
export function dropDuplicatePartnerAudit(events: TimelineEvent[]): TimelineEvent[] {
  const used = new Set<string>()
  const drop = new Set<string>()
  for (const a of events) {
    if (a.type !== 'activity') continue
    const action = a.action ?? a.title
    const twinType =
      action === 'partner_comment' ? 'comment' : action === 'partner_update' ? 'revision' : null
    if (!twinType || !a.user?.id || !a.partner_org_id) continue
    const at = new Date(a.timestamp).getTime()
    // One-to-one: the same writer, the same organisation, within a few seconds, each twin once.
    const twin = events.find(
      (o) =>
        o.type === twinType &&
        o.origin === 'partner' &&
        !used.has(o.id) &&
        o.user?.id === a.user?.id &&
        !!o.partner_org_id &&
        o.partner_org_id === a.partner_org_id &&
        Math.abs(new Date(o.timestamp).getTime() - at) <= DEDUPE_MS
    )
    if (twin) {
      used.add(twin.id)
      drop.add(a.id)
    }
  }
  return events.filter((e) => !drop.has(e.id))
}

/** Title of a partner audit row: the known words, else a humanised unknown action. */
export function partnerAuditTitle(action: string, org: string | null): string | null {
  if (!action.startsWith('partner_')) return null
  const who = org ?? 'a partner organisation'
  const known = PARTNER_AUDIT_TITLES[action]
  if (known) return known.replace('{org}', who)
  const words = action.slice('partner_'.length).replace(/_+/g, ' ').trim()
  if (!words) return null
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} by ${who}`
}

/**
 * How a partner event reads on the timeline (null = an ordinary event):
 *  - a share / unshare: "Shared with {org}" / "Stopped sharing with {org}", detail dropped (the
 *    activity comment only repeats it);
 *  - a comment in an organisation's thread: its words as plain text, never markup;
 *  - anything a partner did (origin 'partner'): the organisation's badge — and only that: a staff
 *    comment in an organisation's thread gets a neutral "in {org}'s thread" note, not the badge.
 */
export function partnerTimelineView(e: TimelineEvent): {
  title: string
  detail: string | null
  badge: string | null
  /** Organisation whose thread a staff comment sits in (no badge: staff wrote it). */
  thread: string | null
  share: boolean
  /** A partner audit row (read, update, ...): plain words, no raw action key. */
  audit?: boolean
} | null {
  const action = e.action ?? (e.type === 'activity' ? e.title : null)
  const org = e.partner_org_name?.trim() || null
  if (action === 'partner_share' || action === 'partner_unshare')
    return {
      title: `${action === 'partner_share' ? 'Shared with' : 'Stopped sharing with'} ${org ?? 'a partner organisation'}`,
      detail: null,
      badge: null,
      thread: null,
      share: true
    }
  const audit = action && e.type === 'activity' ? partnerAuditTitle(action, org) : null
  if (audit) {
    return {
      title: audit,
      detail: null,
      badge: null,
      thread: null,
      share: false,
      audit: true
    }
  }
  const inThread = e.type === 'comment' && !!e.partner_org_id
  if (!inThread && e.origin !== 'partner') return null
  return {
    title: e.title,
    detail: inThread && e.detail ? partnerPlainText(e.detail) : e.detail,
    badge: e.origin === 'partner' ? (org ?? 'Partner') : null,
    thread: inThread && e.origin !== 'partner' ? (org ?? 'a partner organisation') : null,
    share: false
  }
}

const TYPE_META: Record<
  TimelineEvent['type'],
  { icon: typeof History; color: string; label: string }
> = {
  revision: { icon: FileEdit, color: '#00ceff', label: 'Changes' },
  workflow: { icon: GitBranch, color: '#8b5cf6', label: 'Workflow' },
  comment: { icon: MessageSquare, color: '#f59e0b', label: 'Comments' },
  task: { icon: CheckSquare, color: '#10b981', label: 'Tasks' },
  addendum: { icon: Paperclip, color: '#ec4899', label: 'Addendums' },
  activity: { icon: Zap, color: '#64748b', label: 'Activity' }
}

function dayKey(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  })
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('')
}

export function TimelineSheet({
  collection,
  item,
  open,
  onOpenChange
}: {
  collection: string
  item: string
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const [hidden, setHidden] = useState<Set<TimelineEvent['type']>>(new Set())
  const { user } = useAuth()
  const { data: events = [], isLoading } = useQuery({
    queryKey: ['timeline', collection, item],
    queryFn: () =>
      api
        .get<{ data: TimelineEvent[] }>(`/timeline/${collection}/${item}`)
        .then((r) => r.data.data),
    enabled: open,
    staleTime: 15_000
  })

  const presentTypes = useMemo(
    () => [...new Set(events.map((e) => e.type))] as TimelineEvent['type'][],
    [events]
  )
  const visible = dropDuplicatePartnerAudit(events.filter((e) => !hidden.has(e.type)))
  const byDay = new Map<string, TimelineEvent[]>()
  for (const e of visible) {
    const k = dayKey(e.timestamp)
    const list = byDay.get(k) ?? []
    list.push(e)
    byDay.set(k, list)
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* Phones: the whole width (a fixed 460px cut the timeline off at 390px). */}
      <SheetContent className='w-full max-w-full overflow-y-auto sm:w-[460px] sm:max-w-[460px]'>
        <SheetHeader>
          <SheetTitle className='flex items-center gap-2 text-[15px]'>
            <History className='h-4 w-4 text-nvr-cyan' /> Timeline
            {/* #1374 — session replays are admin-only, like the link. */}
            {user?.is_admin && (
              <Link
                to={`/analytics/replays?tab=search&collection=${encodeURIComponent(collection)}&item=${encodeURIComponent(item)}`}
                className='ml-auto mr-6 inline-flex items-center gap-1 text-[12px] font-normal text-slate-500 hover:text-nvr-navy dark:hover:text-nvr-cyan'
                title='Session recordings that opened this record'
              >
                <Clapperboard className='h-3.5 w-3.5' /> Replays of this record
              </Link>
            )}
          </SheetTitle>
        </SheetHeader>

        {presentTypes.length > 1 && (
          <div className='mt-3 flex flex-wrap gap-1.5'>
            {presentTypes.map((t) => {
              const meta = TYPE_META[t]
              const off = hidden.has(t)
              return (
                <button
                  key={t}
                  type='button'
                  onClick={() =>
                    setHidden((prev) => {
                      const next = new Set(prev)
                      if (next.has(t)) next.delete(t)
                      else next.add(t)
                      return next
                    })
                  }
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors',
                    off
                      ? 'border-slate-200 text-slate-400 opacity-60 dark:border-border'
                      : 'border-transparent'
                  )}
                  style={off ? undefined : { background: `${meta.color}1a`, color: meta.color }}
                >
                  <span
                    className='h-1.5 w-1.5 rounded-full'
                    style={{ background: off ? '#cbd5e1' : meta.color }}
                  />
                  {meta.label}
                </button>
              )
            })}
          </div>
        )}

        {isLoading ? (
          <div className='mt-6 space-y-3'>
            {[...Array(6)].map((_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: skeleton
              <Skeleton key={i} className='h-10 w-full rounded-lg' />
            ))}
          </div>
        ) : visible.length === 0 ? (
          <p className='mt-8 text-center text-[13px] text-slate-400'>
            {events.length === 0
              ? 'No history for this record.'
              : 'Everything is filtered out — turn a type back on above.'}
          </p>
        ) : (
          <div className='mt-5 space-y-6'>
            {[...byDay.entries()].map(([day, list]) => (
              <div key={day}>
                <div className='sticky top-0 z-10 mb-2 flex items-baseline justify-between bg-background py-1'>
                  <p className='text-[11px] font-semibold uppercase tracking-wide text-slate-400'>
                    {day}
                  </p>
                  <span className='text-[10.5px] tabular-nums text-slate-300 dark:text-slate-500'>
                    {list.length} event{list.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className='relative ml-3 space-y-4 border-l-2 border-slate-100 pl-6 dark:border-border/70'>
                  {list.map((e) => {
                    const meta = TYPE_META[e.type]
                    const Icon = meta.icon
                    const partner = partnerTimelineView(e)
                    const title = partner?.title ?? e.title
                    const detail = partner ? partner.detail : e.detail
                    return (
                      <div key={e.id} className='nvr-rise-in relative'>
                        <span
                          className='absolute -left-[37px] top-0 flex h-6 w-6 items-center justify-center rounded-full ring-4 ring-white dark:ring-background'
                          style={{ background: `${meta.color}1f` }}
                        >
                          <Icon className='h-3 w-3' style={{ color: meta.color }} />
                        </span>
                        <div className='flex items-baseline justify-between gap-2'>
                          <p
                            className={cn(
                              'min-w-0 text-[12.5px] font-medium leading-snug text-slate-800 dark:text-slate-200',
                              e.type === 'activity' && !partner && 'font-mono text-[11.5px]'
                            )}
                            data-timeline-partner-share={partner?.share ? '' : undefined}
                          >
                            {title}
                            {partner?.badge && (
                              <PartnerThreadBadge
                                name={partner.badge}
                                tip={
                                  e.type === 'comment'
                                    ? `In ${partner.badge}'s thread — people there see it`
                                    : `Done on the partner site by someone at ${partner.badge}`
                                }
                                className='ml-1.5 align-[1px]'
                              />
                            )}
                            {partner?.thread && (
                              <span
                                className='ml-1.5 text-[11px] font-normal text-slate-500 dark:text-muted-foreground'
                                data-timeline-thread-note=''
                              >
                                in {partner.thread}’s thread
                              </span>
                            )}
                          </p>
                          <span
                            className='shrink-0 text-[10.5px] text-slate-400'
                            data-tip={new Date(e.timestamp).toLocaleString()}
                          >
                            {formatRelative(e.timestamp)}
                          </span>
                        </div>
                        {detail && (
                          <p
                            className={cn(
                              'mt-0.5 break-words text-[11.5px] leading-snug text-slate-500 dark:text-muted-foreground',
                              partner && e.type === 'comment' && 'whitespace-pre-wrap'
                            )}
                            data-timeline-partner-plain={
                              partner && e.type === 'comment' ? '' : undefined
                            }
                          >
                            {detail}
                          </p>
                        )}
                        {e.user?.name && (
                          <p className='mt-1 flex items-center gap-1.5 text-[10.5px] text-slate-400'>
                            <UserAvatar
                              userId={e.user.id}
                              alt={e.user.name}
                              className='h-4 w-4'
                              fallback={
                                <span className='flex h-4 w-4 items-center justify-center rounded-full bg-[#00ceff33] text-[8.5px] font-semibold text-[#0e7490] dark:text-[#67e8f9]'>
                                  {initials(e.user.name)}
                                </span>
                              }
                            />
                            {e.user.name}
                            {e.on_behalf_of?.name && (
                              <span data-timeline-on-behalf={e.on_behalf_of.id}>
                                , for {e.on_behalf_of.name}
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
