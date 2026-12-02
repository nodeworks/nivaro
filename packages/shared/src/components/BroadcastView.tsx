import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useItemEditAuth, useNivaroClient } from '../context'
import { del, get, patch, post } from '../lib/commands'
import { useLiveOps } from '../lib/live-ops'
import { useLiveRefetchInterval } from '../lib/live-queries'
import { useMyAccess } from '../lib/use-permission'
import { cn, formatDateTime, formatNumber } from '../lib/utils'
import {
  AudienceConfirmPanel,
  type AudiencePreview,
  audienceConfirmFromError
} from './AudienceConfirmPanel'
import { BroadcastDraftPanel } from './BroadcastDraft'
import { useHelpVideoLibrary } from './help-videos/api'
import { formatDuration } from './help-videos/viewer/format'
import { PickList } from './imports/ServiceConfigBuilder'
import { LiveFigure } from './LiveFigure'

/**
 * Broadcasts — compose + history for admin messages to a chosen audience
 * over any mix of channels (banner, in-app message, email, SMS when
 * configured). Embeddable: admin hosts it at /announcements, a headless
 * frontend mounts it inside a NivaroProvider (this is the Bulk Message page
 * grown up — zones targeting included via scope dimensions).
 */

interface ScopeDimension {
  id: number
  name: string
  label: string
  target_collection: string
  display_field: string | null
}

/** One audience group: ANDed scope conditions; groups OR together. */
type AudienceGroup = Record<string, Array<string | number>>

interface Broadcast {
  id: number
  subject: string | null
  message: string
  severity: 'info' | 'warn' | 'critical'
  channels: string[]
  audience: {
    roles?: string[]
    dimension?: string
    values?: Array<string | number>
    user_ids?: string[]
  } | null
  delivered_count: number | null
  audience_summary?: string
  is_active: boolean
  ends_at: string | null
  created_at: string | null
  ack_count: number
  /** People whose in-app inbox row was read (ticks up live as they open it). */
  opened_count?: number
  scheduled_send_at?: string | null
  sent_at?: string | null
  click_count?: number
}

const SEVERITY_DOT: Record<string, string> = {
  info: 'bg-sky-500',
  warn: 'bg-amber-500',
  critical: 'bg-red-500'
}

export function BroadcastView({ className }: { className?: string }) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  // A core.announcements.post holder composes and sends; AI drafts, test sends and templates
  // read routes that stay with administrators, so only administrators get them. The host's own
  // admin flag first: an admin host never loses them while /auth/me loads or if it fails.
  const hostAdmin = useItemEditAuth().isAdmin
  const meAdmin = useMyAccess({ enabled: !hostAdmin }).isAdmin
  const isAdmin = hostAdmin || meAdmin

  const [subject, setSubject] = useState('')
  const [message, setMessage] = useState('')
  const [severity, setSeverity] = useState<'info' | 'warn' | 'critical'>('info')
  // Channels
  const [email, setEmail] = useState(false)
  const [sms, setSms] = useState(false)
  const [inApp, setInApp] = useState(true)
  // #648 — a login-page notice: shows on the sign-in screen (pre-auth, everyone).
  const [loginNotice, setLoginNotice] = useState(false)
  const [inAppKind, setInAppKind] = useState<'banner' | 'message'>('banner')
  const [requireAck, setRequireAck] = useState(false)
  const [startsAt, setStartsAt] = useState('')
  const [sendAt, setSendAt] = useState('')
  const [endsAt, setEndsAt] = useState('')
  // Audience
  const [groups, setGroups] = useState<AudienceGroup[]>([])
  const [roleIds, setRoleIds] = useState<string[]>([])
  const [result, setResult] = useState<string | null>(null)
  // A video moment (#1528a): a published video and where it starts. Each
  // recipient gets the card only when they may watch that video.
  const [helpVideoId, setHelpVideoId] = useState('')
  const [helpVideoAt, setHelpVideoAt] = useState('')
  const helpVideos = useHelpVideoLibrary({ status: 'published' })
  const videoRef = () => {
    if (!helpVideoId) return {}
    const secs = Number(helpVideoAt)
    return {
      help_video_id: helpVideoId,
      help_video_t_ms: Number.isFinite(secs) && secs > 0 ? Math.round(secs * 1000) : null
    }
  }

  const { data: config } = useQuery<{ sms_enabled: boolean }>({
    queryKey: ['broadcast-config'],
    queryFn: () =>
      client
        .request<{ data: { sms_enabled: boolean } }>(get('/announcements/config'))
        .then((r) => r.data)
        .catch(() => ({ sms_enabled: false })),
    staleTime: 5 * 60_000
  })

  const { data: dimensions = [] } = useQuery<ScopeDimension[]>({
    queryKey: ['broadcast-dimensions'],
    queryFn: () =>
      client
        .request<{ data: ScopeDimension[] }>(get('/scope-dimensions'))
        .then((r) => r.data ?? [])
        .catch(() => []),
    staleTime: 5 * 60_000
  })

  const { data: roles = [] } = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['broadcast-roles'],
    queryFn: () =>
      client
        .request<{ data: Array<{ id: string; name: string }> }>(get('/chat/roles'))
        .then((r) => r.data ?? [])
        .catch(() => []),
    staleTime: 5 * 60_000
  })

  const { data: history = [] } = useQuery<Broadcast[]>({
    queryKey: ['broadcasts'],
    queryFn: () =>
      client.request<{ data: Broadcast[] }>(get('/announcements')).then((r) => r.data ?? [])
  })
  // Live: delivered / opened / acknowledged counts tick as people read and acknowledge (admin
  // room). Opens its own receipts too, so an expanded card's tables move with the list.
  useLiveOps('broadcasts', () => {
    void qc.invalidateQueries({ queryKey: ['broadcasts'] })
    void qc.invalidateQueries({ queryKey: ['broadcast-receipt-summary'] })
    void qc.invalidateQueries({ queryKey: ['broadcast-receipts'] })
  })

  const channels = useMemo(() => {
    const out: string[] = []
    if (inApp) out.push(inAppKind)
    if (email) out.push('email')
    if (sms) out.push('sms')
    if (loginNotice) out.push('login')
    return out
  }, [inApp, inAppKind, email, sms, loginNotice])

  const cleanGroups = useMemo(
    () =>
      groups
        .map((g) => {
          const out: AudienceGroup = {}
          for (const [k, v] of Object.entries(g)) if (k && v.length > 0) out[k] = v
          return out
        })
        .filter((g) => Object.keys(g).length > 0),
    [groups]
  )
  const fullAudience = useMemo(
    () => ({
      ...(cleanGroups.length > 0 ? { groups: cleanGroups } : {}),
      ...(roleIds.length > 0 ? { roles: roleIds } : {})
    }),
    [cleanGroups, roleIds]
  )

  // #3080 — a broadcast to more than the threshold, a whole role or everyone asks first.
  const [audienceAsk, setAudienceAsk] = useState<AudiencePreview | null>(null)
  const send = useMutation({
    mutationFn: (opts?: { confirm?: boolean }) =>
      client.request<{ data: { id: number; delivered: number } }>(
        post('/announcements', {
          ...(opts?.confirm ? { confirm_audience: true } : {}),
          subject: subject.trim() || undefined,
          message: message.trim(),
          severity,
          channels,
          starts_at: startsAt || undefined,
          scheduled_send_at: sendAt || undefined,
          ends_at: endsAt || undefined,
          require_ack: inApp && inAppKind === 'banner' ? requireAck : false,
          audience: fullAudience,
          ...videoRef()
        })
      ),
    onSuccess: (r) => {
      setAudienceAsk(null)
      const scheduledFor = (r.data as { scheduled_for?: string | null }).scheduled_for
      setResult(
        scheduledFor
          ? `Scheduled — delivers ${new Date(scheduledFor).toLocaleString()}. Cancel from the history below.`
          : channels.some((c) => c !== 'banner')
            ? `Sent — reached ${r.data.delivered} recipient(s).`
            : 'Banner published.'
      )
      setMessage('')
      setSubject('')
      setSendAt('')
      setHelpVideoId('')
      setHelpVideoAt('')
      void qc.invalidateQueries({ queryKey: ['broadcasts'] })
      void qc.invalidateQueries({ queryKey: ['announcements-active'] })
    },
    onError: (err: Error) => {
      const ask = audienceConfirmFromError(err)
      if (ask) {
        setAudienceAsk(ask)
        return
      }
      setResult(err.message)
    }
  })

  const canSend = message.trim().length > 0 && channels.length > 0 && !send.isPending

  // Broadcast templates (#104): reusable compose snapshots.
  const { data: bTemplates = [] } = useQuery<
    Array<{ id: number; name: string; snapshot: Record<string, unknown> | null }>
  >({
    queryKey: ['broadcast-templates'],
    queryFn: () =>
      client
        .request<{
          data: Array<{ id: number; name: string; snapshot: Record<string, unknown> | null }>
        }>(get('/announcements/templates'))
        .then((r) => r.data ?? [])
        .catch(() => []),
    enabled: isAdmin,
    staleTime: 60_000
  })
  const saveTemplate = useMutation({
    mutationFn: (name: string) =>
      client.request(
        post('/announcements/templates', {
          name,
          snapshot: {
            subject,
            message,
            severity,
            channels,
            require_ack: requireAck,
            audience: fullAudience
          }
        })
      ),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['broadcast-templates'] })
  })
  const applyTemplate = (t: { snapshot: Record<string, unknown> | null }) => {
    const sn = t.snapshot ?? {}
    if (typeof sn.subject === 'string') setSubject(sn.subject)
    if (typeof sn.message === 'string') setMessage(sn.message)
  }
  const [templateName, setTemplateName] = useState('')
  const [savingTemplate, setSavingTemplate] = useState(false)

  // Test-send (#429): the compose delivered to YOU across the picked channels.
  const testSend = useMutation({
    mutationFn: () =>
      client.request<{ data: Record<string, string> }>(
        post('/announcements/test-send', {
          subject: subject.trim() || undefined,
          message: message.trim(),
          channels: channels.filter((c) => c !== 'banner'),
          ...videoRef()
        })
      ),
    onSuccess: (r) =>
      setResult(
        `Test sent to you — ${Object.entries(r.data ?? {})
          .map(([c, st]) => `${c}: ${st}`)
          .join(', ')}`
      ),
    onError: (err: Error) => setResult(err.message)
  })

  // Out-of-hours guard (#246): sending immediately during most recipients'
  // night suggests scheduling for morning instead.
  const localHour = new Date().getHours()
  const outOfHours = !sendAt && (localHour >= 21 || localHour < 7)

  const patchRow = useMutation({
    mutationFn: ({ id, body }: { id: number; body: Record<string, unknown> }) =>
      client.request(patch(`/announcements/${id}`, body)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['broadcasts'] })
      void qc.invalidateQueries({ queryKey: ['announcements-active'] })
    }
  })
  const removeRow = useMutation({
    mutationFn: (id: number) => client.request(del(`/announcements/${id}`)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['broadcasts'] })
      void qc.invalidateQueries({ queryKey: ['announcements-active'] })
    }
  })

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6', className)}>
      {/* ── Audience ───────────────────────────────────────────────────── */}
      <div className='max-w-[760px] rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
        <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>Audience</p>
        <p className='mt-0.5 text-[11.5px] text-slate-400'>
          No selection = everyone. Zone/role targeting narrows both send channels and who sees a
          banner.
        </p>
        <div className='mt-3 space-y-2'>
          {groups.map((g, gi) => (
            <AudienceGroupCard
              key={gi}
              index={gi}
              group={g}
              dimensions={dimensions}
              onChange={(next) => setGroups((prev) => prev.map((x, i) => (i === gi ? next : x)))}
              onRemove={() => setGroups((prev) => prev.filter((_, i) => i !== gi))}
            />
          ))}
          <button
            type='button'
            onClick={() => setGroups((prev) => [...prev, {}])}
            className='rounded-md border border-dashed border-slate-300 px-3 py-1.5 text-[11.5px] text-slate-500 hover:border-slate-400 hover:text-slate-700 dark:border-border dark:text-muted-foreground'
          >
            ＋{' '}
            {groups.length === 0
              ? 'Target by scope (e.g. Zone 2 + Node Splits)'
              : 'Add another group (OR)'}
          </button>
        </div>
        <div className='mt-3'>
          <p className='mb-1 text-[11.5px] font-medium text-slate-700 dark:text-foreground'>
            Limit to roles
          </p>
          <div className='flex flex-wrap gap-1.5'>
            {roles.map((r) => {
              const on = roleIds.includes(r.id)
              return (
                <button
                  key={r.id}
                  type='button'
                  onClick={() =>
                    setRoleIds((prev) => (on ? prev.filter((x) => x !== r.id) : [...prev, r.id]))
                  }
                  className={cn(
                    'rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors',
                    on
                      ? 'border-nvr-cyan/50 bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                      : 'border-slate-200 text-slate-500 hover:text-slate-700 dark:border-border dark:text-muted-foreground'
                  )}
                >
                  {r.name}
                </button>
              )
            })}
          </div>
        </div>
        <div className='mt-3 border-t border-slate-100 pt-2.5 dark:border-border'>
          <AudiencePreviewChip
            audience={fullAudience}
            everyone={cleanGroups.length === 0 && roleIds.length === 0}
            label='Sending to'
          />
        </div>
      </div>

      {/* ── Message + channels ─────────────────────────────────────────── */}
      <div className='max-w-[760px] rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
        <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>Message</p>
        {/* #2379 — AI drafts per channel from a few bullets; the sender edits and sends. */}
        {isAdmin && (
          <BroadcastDraftPanel
            audience={fullAudience}
            channels={channels}
            severity={severity}
            onUse={(d) => {
              if (d.subject !== undefined) setSubject(d.subject)
              setMessage(d.message)
            }}
          />
        )}
        <input
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder='Subject…'
          className='mt-2 h-8 w-full rounded-md border border-slate-200 bg-background px-2.5 text-[12.5px] text-slate-800 dark:border-border dark:text-foreground'
        />
        <textarea
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={5}
          placeholder='Compose your message… (plain text; line breaks are kept)'
          className='mt-2 w-full rounded-md border border-slate-200 bg-background px-2.5 py-2 text-[12.5px] text-slate-800 dark:border-border dark:text-foreground'
        />
        <div className='mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
          <span>Personalization tokens (subject &amp; message):</span>
          {(['{{first_name}}', '{{name}}'] as const).map((tok) => (
            <button
              key={tok}
              type='button'
              onClick={() => setMessage((m) => (m ? `${m} ${tok}` : tok))}
              className='rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10.5px] text-slate-600 hover:bg-slate-200 dark:bg-muted dark:text-slate-300 dark:hover:bg-accent'
              title={`Insert ${tok} — replaced with each recipient's ${tok === '{{name}}' ? 'full name' : 'first name'} at send time`}
            >
              {tok}
            </button>
          ))}
          <span className='text-slate-400 dark:text-slate-500'>
            — replaced per recipient at send; unknown tokens render blank.
          </span>
        </div>
        {/* A video moment (#1528a): the in-app message and the email carry a card
            with a link to this moment, for the recipients who may watch the video. */}
        <div
          className='mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11.5px] text-slate-500 dark:text-muted-foreground'
          data-broadcast-video
        >
          <label className='flex items-center gap-1.5'>
            Video
            <select
              value={helpVideoId}
              onChange={(e) => setHelpVideoId(e.target.value)}
              className='h-7 max-w-[320px] rounded-md border border-slate-200 bg-background px-1.5 text-[12px] text-slate-800 dark:border-border dark:text-foreground'
              aria-label='Attach a video'
              data-broadcast-video-id
            >
              <option value=''>None</option>
              {(helpVideos.data?.data ?? []).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title || 'Untitled video'}
                  {v.duration_ms != null ? ` (${formatDuration(v.duration_ms)})` : ''}
                </option>
              ))}
            </select>
          </label>
          {helpVideoId && (
            <label className='flex items-center gap-1.5'>
              Start at
              <input
                type='number'
                min={0}
                step={1}
                value={helpVideoAt}
                onChange={(e) => setHelpVideoAt(e.target.value)}
                placeholder='0'
                className='h-7 w-20 rounded-md border border-slate-200 bg-background px-1.5 text-[12px] dark:border-border'
                aria-label='Start at (seconds)'
                data-broadcast-video-at
              />
              seconds
            </label>
          )}
          {helpVideos.hasNextPage && (
            <button
              type='button'
              onClick={() => void helpVideos.fetchNextPage()}
              disabled={helpVideos.isFetchingNextPage}
              className='rounded border border-slate-200 px-1.5 py-0.5 text-[11px] hover:bg-slate-50 dark:border-border dark:hover:bg-muted'
            >
              {helpVideos.isFetchingNextPage ? 'Loading…' : 'More videos'}
            </button>
          )}
          {helpVideoId && (
            <span className='text-slate-400 dark:text-slate-500'>
              Shown as a card with a link to that moment — only to people who can watch the video.
            </span>
          )}
        </div>
        <div className='mt-3 flex flex-wrap items-center gap-x-5 gap-y-2'>
          <label className='flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
            <input
              type='checkbox'
              checked={inApp}
              onChange={(e) => setInApp(e.target.checked)}
              className='h-3.5 w-3.5'
            />
            In-app
          </label>
          {inApp && (
            <span className='flex rounded-md border border-slate-200 p-0.5 dark:border-border'>
              {(
                [
                  { value: 'banner', label: 'Banner' },
                  { value: 'message', label: 'Inbox message' }
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type='button'
                  onClick={() => setInAppKind(opt.value)}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px] font-medium transition-colors',
                    inAppKind === opt.value
                      ? 'bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                      : 'text-slate-400 hover:text-slate-600'
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </span>
          )}
          <label className='flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
            <input
              type='checkbox'
              checked={email}
              onChange={(e) => setEmail(e.target.checked)}
              className='h-3.5 w-3.5'
            />
            Email
          </label>
          <label
            className='flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-600 dark:text-muted-foreground'
            data-tip='Shows on the sign-in screen for everyone (audience filters cannot apply before login)'
          >
            <input
              type='checkbox'
              checked={loginNotice}
              onChange={(e) => setLoginNotice(e.target.checked)}
              className='h-3.5 w-3.5'
            />
            Login page
          </label>
          {config?.sms_enabled && (
            <label className='flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-600 dark:text-muted-foreground'>
              <input
                type='checkbox'
                checked={sms}
                onChange={(e) => setSms(e.target.checked)}
                className='h-3.5 w-3.5'
              />
              Text (SMS)
            </label>
          )}
          {inApp && inAppKind === 'banner' && (
            <>
              <label className='flex cursor-pointer items-center gap-1.5 text-[12px] text-slate-600 dark:text-slate-300'>
                <input
                  type='checkbox'
                  checked={requireAck}
                  onChange={(e) => setRequireAck(e.target.checked)}
                  className='h-3.5 w-3.5'
                />
                <span data-tip='Blocks the app with a full-screen notice until each person clicks "I acknowledge" — for policy changes and cutover notices, not routine updates'>
                  Require acknowledgement
                </span>
              </label>
              <span className='flex rounded-md border border-slate-200 p-0.5 dark:border-border'>
                {(['info', 'warn', 'critical'] as const).map((sv) => (
                  <button
                    key={sv}
                    type='button'
                    onClick={() => setSeverity(sv)}
                    className={cn(
                      'flex items-center gap-1.5 rounded px-2 py-0.5 text-[11px] font-medium capitalize transition-colors',
                      severity === sv
                        ? 'bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                        : 'text-slate-400 hover:text-slate-600'
                    )}
                  >
                    <span className={cn('h-1.5 w-1.5 rounded-full', SEVERITY_DOT[sv])} />
                    {sv}
                  </button>
                ))}
              </span>
              <label className='flex items-center gap-1.5 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                Starts
                <input
                  type='datetime-local'
                  value={startsAt}
                  onChange={(e) => setStartsAt(e.target.value)}
                  className='h-7 rounded-md border border-slate-200 bg-background px-1.5 text-[12px] dark:border-border'
                />
              </label>
              <label className='flex items-center gap-1.5 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                Ends
                <input
                  type='datetime-local'
                  value={endsAt}
                  onChange={(e) => setEndsAt(e.target.value)}
                  className='h-7 rounded-md border border-slate-200 bg-background px-1.5 text-[12px] dark:border-border'
                />
              </label>
            </>
          )}
        </div>
        {inApp && inAppKind === 'banner' && (
          <p className='mt-1.5 text-[11px] text-slate-400'>
            Starts/Ends control only the banner's visibility window: it appears at Starts (empty =
            right away) and auto-expires at Ends for everyone who hasn't dismissed it (empty = stays
            up until each person dismisses it, or you turn it Off in history). Email, text, and
            inbox messages always send once, immediately — the window doesn't delay them.
          </p>
        )}
        <div className='mt-4 flex flex-wrap items-center gap-3'>
          <label className='flex items-center gap-1.5 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            Send later
            <input
              type='datetime-local'
              value={sendAt}
              onChange={(e) => setSendAt(e.target.value)}
              title='Leave empty to send immediately. With a time set, every channel (banner included) waits until then.'
              className='h-7 rounded-md border border-slate-200 bg-background px-1.5 text-[12px] dark:border-border'
            />
          </label>
          {isAdmin && channels.some((c) => c !== 'banner') && (
            <button
              type='button'
              disabled={!canSend || testSend.isPending}
              onClick={() => {
                setResult(null)
                testSend.mutate()
              }}
              data-tip='Send this compose to YOURSELF over the picked channels first (#429)'
              className='h-8 rounded-md border border-slate-200 px-3 text-[12.5px] font-medium text-slate-600 hover:bg-muted disabled:opacity-50 dark:border-border dark:text-slate-300'
            >
              {testSend.isPending ? 'Testing…' : 'Test on me'}
            </button>
          )}
          <button
            type='button'
            disabled={!canSend}
            onClick={() => {
              setResult(null)
              setAudienceAsk(null)
              send.mutate(undefined)
            }}
            className='h-8 rounded-md bg-nvr-cyan px-4 text-[12.5px] font-medium text-white disabled:opacity-50'
          >
            {send.isPending ? 'Sending…' : 'Send'}
          </button>
          {!isAdmin ? null : savingTemplate ? (
            <span className='flex items-center gap-1'>
              <input
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                placeholder='Template name…'
                className='h-7 w-40 rounded-md border border-slate-200 bg-background px-1.5 text-[12px] dark:border-border'
              />
              <button
                type='button'
                disabled={!templateName.trim() || saveTemplate.isPending}
                onClick={() => {
                  saveTemplate.mutate(templateName.trim())
                  setSavingTemplate(false)
                  setTemplateName('')
                }}
                className='h-7 rounded-md border border-slate-200 px-2 text-[11.5px] hover:bg-muted dark:border-border'
              >
                Save
              </button>
            </span>
          ) : (
            <button
              type='button'
              disabled={!message.trim()}
              onClick={() => setSavingTemplate(true)}
              data-tip='Save this compose (audience + channels + text) as a reusable template (#104)'
              className='h-8 rounded-md border border-dashed border-slate-300 px-2.5 text-[11.5px] text-slate-500 hover:text-slate-700 disabled:opacity-40 dark:border-border'
            >
              ☆ Save template
            </button>
          )}
          {!canSend && !send.isPending && (
            <span className='text-[11.5px] text-slate-400'>
              A message and at least one channel are required.
            </span>
          )}
          {result && (
            <span className='text-[12px] font-medium text-emerald-600 dark:text-emerald-400'>
              {result}
            </span>
          )}
        </div>
        {audienceAsk && (
          <AudienceConfirmPanel
            className='mt-3'
            preview={audienceAsk}
            busy={send.isPending}
            confirmLabel='Confirm and send'
            onConfirm={() => send.mutate({ confirm: true })}
            onCancel={() => setAudienceAsk(null)}
          />
        )}
        {outOfHours && canSend && (
          <p className='mt-2 rounded-md bg-amber-50 px-3 py-1.5 text-[12px] text-amber-700 dark:bg-amber-400/10 dark:text-amber-400'>
            It's {localHour >= 21 ? 'late' : 'early'} for most recipients — consider the schedule
            field so this lands in the morning instead of overnight.{' '}
            <button
              type='button'
              className='font-medium underline underline-offset-2'
              onClick={() => {
                const d = new Date()
                if (localHour >= 21) d.setDate(d.getDate() + 1)
                d.setHours(8, 0, 0, 0)
                const pad = (n: number) => String(n).padStart(2, '0')
                setSendAt(
                  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
                )
              }}
            >
              Schedule for 8:00 AM
            </button>
          </p>
        )}
        {bTemplates.length > 0 && (
          <div className='mt-2 flex flex-wrap items-center gap-1.5'>
            <span className='text-[11px] text-slate-400'>Templates:</span>
            {bTemplates.map((t) => (
              <span
                key={t.id}
                className='inline-flex items-center overflow-hidden rounded-full border border-slate-200 dark:border-border'
              >
                <button
                  type='button'
                  onClick={() => applyTemplate(t)}
                  className='px-2 py-0.5 text-[11.5px] text-slate-600 hover:bg-muted dark:text-slate-300'
                >
                  {t.name}
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ── History ────────────────────────────────────────────────────── */}
      <div className='max-w-[760px] space-y-2'>
        <p className='text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-muted-foreground'>
          History
        </p>
        {history.length === 0 && <p className='text-[12px] text-slate-400'>Nothing sent yet.</p>}
        {history.map((a) => (
          <HistoryRow
            key={a.id}
            broadcast={a}
            onPatch={patchRow.mutate}
            onRemove={removeRow.mutate}
          />
        ))}
      </div>
    </div>
  )
}

/** One past broadcast, expandable into full receipts: banner dismissals
 *  (who saw it, when) and every send-channel outcome per user. */
function HistoryRow({
  broadcast: a,
  onPatch,
  onRemove
}: {
  broadcast: Broadcast
  onPatch: (v: { id: number; body: Record<string, unknown> }) => void
  onRemove: (id: number) => void
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  type Bucket = { label: string; delivered: number; opened: number; acked: number; unread: number }
  const { data: summary } = useQuery<{
    totals: { delivered: number; opened: number; acked: number; unread: number }
    by_role: Bucket[]
    by_dimension: Record<string, Bucket[]>
    unread_users: Array<{ id: string; name: string }>
  }>({
    queryKey: ['broadcast-receipt-summary', a.id],
    queryFn: () =>
      client
        .request<{ data: never }>(get(`/announcements/${a.id}/receipts/summary`))
        .then((r) => r.data),
    enabled: open,
    staleTime: 5_000
  })
  const nudge = useMutation({
    mutationFn: () =>
      client.request<{ data: { nudged: number; eligible: number } }>(
        post(`/announcements/${a.id}/nudge`, {})
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['broadcast-receipt-summary', a.id] })
      void qc.invalidateQueries({ queryKey: ['broadcast-receipts', a.id] })
    }
  })
  // #2450 — the `broadcasts` topic refreshes these as deliveries and acknowledgements land, so the
  // fast poll only runs while that topic cannot reach this tab.
  const tickerPoll = useLiveRefetchInterval(4000)
  const { data: receipts } = useQuery<{
    acks: Array<{ acked_at: string | null; user_name: string | null; user_email: string | null }>
    deliveries: Array<{
      channel: string
      status: string
      delivered_at: string | null
      user_name: string | null
      user_email: string | null
    }>
  }>({
    queryKey: ['broadcast-receipts', a.id],
    queryFn: () =>
      client.request<{ data: never }>(get(`/announcements/${a.id}/receipts`)).then((r) => r.data),
    enabled: open,
    staleTime: 5_000,
    // Live ticker (#265): a freshly-sent broadcast's counts climb in real
    // time while the fan-out runs — fast poll for the first 10 minutes.
    refetchInterval:
      open && a.sent_at && Date.now() - new Date(a.sent_at).getTime() < 10 * 60_000
        ? tickerPoll
        : false
  })

  return (
    <div className='rounded-lg border border-slate-200 bg-white dark:border-border dark:bg-card'>
      <div className='flex items-start gap-3 px-4 py-3'>
        <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', SEVERITY_DOT[a.severity])} />
        <div className='min-w-0 flex-1'>
          {a.subject && (
            <p className='text-[12.5px] font-medium text-slate-800 dark:text-foreground'>
              {a.subject}
            </p>
          )}
          <p className='text-[12.5px] text-slate-600 dark:text-muted-foreground'>{a.message}</p>
          <p className='mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
            To: <span className='font-medium'>{a.audience_summary ?? 'Everyone'}</span>
          </p>
          {a.scheduled_send_at && !a.sent_at && (
            <p className='mt-1 flex items-center gap-2 text-[11.5px]'>
              <span className='rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-700 dark:bg-amber-500/15 dark:text-amber-400'>
                Scheduled · {formatDateTime(a.scheduled_send_at)}
              </span>
              <button
                type='button'
                onClick={() => onRemove(a.id)}
                className='text-slate-400 underline decoration-dotted hover:text-red-500'
              >
                Cancel send
              </button>
            </p>
          )}
          <p className='mt-0.5 text-[11px] text-slate-500 dark:text-slate-400'>
            {(a.channels ?? []).join(' + ')}
            {a.delivered_count != null && ` · reached ${a.delivered_count}`}
            {/* Quiet live figures: they tick up in place as people read and dismiss. Each says
                exactly what it counts — the inbox message read, the banner dismissed. */}
            {a.opened_count != null && (a.channels ?? []).includes('message') && (
              <>
                {' · inbox opened '}
                <LiveFigure value={a.opened_count} className='font-medium'>
                  {formatNumber(a.opened_count)}
                </LiveFigure>
              </>
            )}
            {(a.channels ?? []).includes('banner') && (
              <>
                {' · banner dismissed '}
                <LiveFigure value={a.ack_count} className='font-medium'>
                  {formatNumber(a.ack_count)}
                </LiveFigure>
              </>
            )}
            {a.created_at && ` · ${formatDateTime(a.created_at)}`}
            {' · '}
            <button
              type='button'
              onClick={() => setOpen((v) => !v)}
              className='underline decoration-dotted underline-offset-2 hover:text-slate-600 dark:hover:text-muted-foreground'
            >
              {open ? 'hide receipts' : 'who saw this?'}
              {(a.click_count ?? 0) > 0 && (
                <span className='ml-1.5 rounded bg-nvr-cyan/[0.08] px-1.5 py-px text-[10px] font-medium text-[#007a99] dark:text-nvr-cyan'>
                  {formatNumber(a.click_count)} link click{a.click_count === 1 ? '' : 's'}
                </span>
              )}
            </button>
          </p>
        </div>
        {(a.channels ?? []).includes('banner') && (
          <button
            type='button'
            onClick={() => onPatch({ id: a.id, body: { is_active: !a.is_active } })}
            className={cn(
              'shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium',
              a.is_active
                ? 'border-emerald-300 text-emerald-700 dark:border-emerald-500/40 dark:text-emerald-400'
                : 'border-slate-200 text-slate-400 dark:border-border'
            )}
          >
            {a.is_active ? 'Live' : 'Off'}
          </button>
        )}
        <button
          type='button'
          onClick={() => onRemove(a.id)}
          className='shrink-0 text-[13px] text-slate-500 transition-colors hover:text-red-500 dark:text-muted-foreground'
        >
          ✕
        </button>
      </div>
      {open && summary && (summary.totals.delivered > 0 || summary.totals.acked > 0) && (
        <div
          className='border-t border-slate-100 px-4 py-3 dark:border-border'
          data-nvr-receipt-summary
        >
          <div className='flex flex-wrap items-center gap-3'>
            <p className='text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
              By audience
            </p>
            <span className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
              delivered <b>{formatNumber(summary.totals.delivered)}</b> · opened{' '}
              <b>{formatNumber(summary.totals.opened)}</b> · acknowledged{' '}
              <b>{formatNumber(summary.totals.acked)}</b> · still unread{' '}
              <b>{formatNumber(summary.totals.unread)}</b>
            </span>
            <span className='flex-1' />
            {summary.totals.unread > 0 && (
              <button
                type='button'
                disabled={nudge.isPending}
                onClick={() => nudge.mutate()}
                className='rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11.5px] font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300'
                data-nvr-nudge
              >
                {nudge.isPending
                  ? 'Nudging…'
                  : nudge.data
                    ? `Nudged ${nudge.data.data.nudged}`
                    : `Nudge ${summary.totals.unread} unread`}
              </button>
            )}
          </div>
          <div className='mt-2 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3'>
            {[['Role', summary.by_role] as const, ...Object.entries(summary.by_dimension)].map(
              ([label, rows]) => (
                <table key={label} className='w-full text-[11.5px] tabular-nums'>
                  <thead>
                    <tr className='text-left text-[10px] uppercase tracking-wide text-slate-400'>
                      <th className='py-0.5 font-semibold'>{label}</th>
                      <th className='py-0.5 text-right font-semibold'>Sent</th>
                      <th className='py-0.5 text-right font-semibold'>Opened</th>
                      <th className='py-0.5 text-right font-semibold'>Ack</th>
                      <th className='py-0.5 text-right font-semibold'>Unread</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(rows as Bucket[]).map((b) => (
                      <tr key={b.label} className='border-t border-slate-100 dark:border-border'>
                        <td className='py-0.5 text-slate-700 dark:text-foreground'>{b.label}</td>
                        <td className='py-0.5 text-right'>{b.delivered}</td>
                        <td className='py-0.5 text-right text-emerald-700 dark:text-emerald-400'>
                          {b.opened}
                        </td>
                        <td className='py-0.5 text-right'>{b.acked}</td>
                        <td
                          className={cn(
                            'py-0.5 text-right',
                            b.unread > 0 ? 'text-amber-700 dark:text-amber-400' : 'text-slate-400'
                          )}
                        >
                          {b.unread}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )
            )}
          </div>
          {summary.unread_users.length > 0 && (
            <p className='mt-2 text-[11px] text-slate-400'>
              Unread:{' '}
              {summary.unread_users
                .slice(0, 12)
                .map((u) => u.name)
                .join(', ')}
              {summary.unread_users.length > 12 ? ` +${summary.unread_users.length - 12} more` : ''}
            </p>
          )}
        </div>
      )}
      {open && (
        <div className='grid grid-cols-1 gap-4 border-t border-slate-100 px-4 py-3 dark:border-border sm:grid-cols-2'>
          <div>
            <p className='mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
              Seen (banner dismissed)
            </p>
            {!receipts && <p className='text-[11.5px] text-slate-400'>Loading…</p>}
            {receipts && receipts.acks.length === 0 && (
              <p className='text-[11.5px] text-slate-400'>Nobody has dismissed it yet.</p>
            )}
            {receipts?.acks.map((r, i) => (
              <p key={i} className='text-[11.5px] text-slate-600 dark:text-muted-foreground'>
                {r.user_name || r.user_email || 'Unknown'}
                <span className='text-slate-400'>
                  {r.acked_at ? ` · ${formatDateTime(r.acked_at)}` : ''}
                </span>
              </p>
            ))}
          </div>
          <div>
            <p className='mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
              Deliveries
            </p>
            {!receipts && <p className='text-[11.5px] text-slate-400'>Loading…</p>}
            {receipts && receipts.deliveries.length === 0 && (
              <p className='text-[11.5px] text-slate-400'>
                Banner-only — no send channels on this broadcast.
              </p>
            )}
            {receipts?.deliveries.map((r, i) => (
              <p key={i} className='text-[11.5px] text-slate-600 dark:text-muted-foreground'>
                {r.user_name || r.user_email || 'Unknown'}
                <span
                  className={cn(
                    'ml-1.5 rounded px-1 py-px text-[9.5px] font-medium uppercase',
                    r.status === 'sent'
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : r.status === 'failed'
                        ? 'bg-red-500/10 text-red-700 dark:text-red-400'
                        : 'bg-slate-500/10 text-slate-500'
                  )}
                >
                  {r.channel} {r.status !== 'sent' ? r.status : ''}
                </span>
                <span className='text-slate-400'>
                  {r.delivered_at ? ` · ${formatDateTime(r.delivered_at)}` : ''}
                </span>
              </p>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

/** One audience group: ANDed scope conditions ("Zone 2 AND Node Splits"),
 *  with a live headcount resolved by the same code the send uses. */
function AudienceGroupCard({
  index,
  group,
  dimensions,
  onChange,
  onRemove
}: {
  index: number
  group: AudienceGroup
  dimensions: ScopeDimension[]
  onChange: (next: AudienceGroup) => void
  onRemove: () => void
}) {
  const usedDims = Object.keys(group)
  const unused = dimensions.filter((d) => !usedDims.includes(d.name))
  const complete = usedDims.length > 0 && usedDims.every((k) => (group[k] ?? []).length > 0)

  return (
    <div className='rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-border dark:bg-muted/30'>
      <div className='flex items-center justify-between'>
        <p className='text-[10.5px] font-semibold uppercase tracking-wide text-slate-400'>
          Group {index + 1}
          {usedDims.length > 1 && ' · all conditions must match'}
        </p>
        <div className='flex items-center gap-2.5'>
          {complete && (
            <AudiencePreviewChip
              audience={{ groups: [group] }}
              everyone={false}
              label='Matches'
              compact
            />
          )}
          <button
            type='button'
            onClick={onRemove}
            className='text-[12px] text-slate-300 transition-colors hover:text-red-500'
          >
            ✕
          </button>
        </div>
      </div>
      <div className='mt-2 space-y-2'>
        {usedDims.map((dimName) => {
          const dim = dimensions.find((d) => d.name === dimName)
          return (
            <div key={dimName} className='flex flex-wrap items-start gap-2'>
              <span className='mt-0.5 w-[110px] shrink-0 text-[11.5px] font-medium text-slate-600 dark:text-muted-foreground'>
                {dim?.label ?? dimName}
              </span>
              <div className='min-w-0 flex-1'>
                {dim ? (
                  <DimValueChips
                    dim={dim}
                    selected={group[dimName] ?? []}
                    onChange={(vals) => {
                      const next = { ...group }
                      if (vals.length === 0) delete next[dimName]
                      else next[dimName] = vals
                      onChange(next)
                    }}
                  />
                ) : (
                  <span className='text-[11.5px] text-slate-400'>Unknown scope</span>
                )}
              </div>
            </div>
          )
        })}
        {unused.length > 0 && (
          <div className='w-[200px]'>
            <PickList
              value=''
              onChange={(v) => {
                if (v) onChange({ ...group, [v]: [] })
              }}
              options={unused.map((d) => ({ value: d.name, label: d.label }))}
              placeholder={usedDims.length === 0 ? 'Pick a scope…' : '＋ And also…'}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** Value toggles for one scope dimension, options from its target collection. */
function DimValueChips({
  dim,
  selected,
  onChange
}: {
  dim: ScopeDimension
  selected: Array<string | number>
  onChange: (vals: Array<string | number>) => void
}) {
  const client = useNivaroClient()
  const { data: options = [] } = useQuery<Array<{ id: string | number; label: string }>>({
    queryKey: ['broadcast-dim-options', dim.target_collection],
    queryFn: () =>
      client
        .request<{ data: Array<Record<string, unknown>> }>(
          get(`/items/${dim.target_collection}`, { limit: 200 })
        )
        .then((r) =>
          (r.data ?? []).map((row) => ({
            id: row.id as string | number,
            label: String(row[dim.display_field || 'name'] ?? row.id)
          }))
        ),
    staleTime: 5 * 60_000
  })
  return (
    <div className='flex flex-wrap gap-1.5'>
      {options.length === 0 && <span className='text-[11.5px] text-slate-400'>Loading…</span>}
      {options.map((o) => {
        const on = selected.some((v) => String(v) === String(o.id))
        return (
          <button
            key={String(o.id)}
            type='button'
            onClick={() =>
              onChange(
                on ? selected.filter((v) => String(v) !== String(o.id)) : [...selected, o.id]
              )
            }
            className={cn(
              'rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors',
              on
                ? 'border-nvr-cyan/50 bg-nvr-cyan/10 text-slate-800 dark:text-foreground'
                : 'border-slate-200 bg-white text-slate-500 hover:text-slate-700 dark:border-border dark:bg-card dark:text-muted-foreground'
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** Live "how many people, and who" — resolved by POST /preview-audience, the
 *  exact resolver the send uses (deduped across groups by construction).
 *  Clicking the count opens a searchable, alphabetical sidebar of everyone. */
function AudiencePreviewChip({
  audience,
  everyone,
  label,
  compact
}: {
  audience: Record<string, unknown>
  everyone: boolean
  label: string
  compact?: boolean
}) {
  const client = useNivaroClient()
  const [open, setOpen] = useState(false)
  const key = JSON.stringify(audience)
  const { data } = useQuery<{
    count: number
    users: Array<{ id: string; name: string; email: string | null }>
    truncated: boolean
  }>({
    queryKey: ['broadcast-audience-preview', key],
    queryFn: () =>
      client
        .request<{ data: never }>(post('/announcements/preview-audience', { audience }))
        .then((r) => r.data),
    enabled: !everyone,
    staleTime: 30_000
  })

  if (everyone) {
    return (
      <p className='text-[11.5px] text-slate-500 dark:text-muted-foreground'>
        {label}: <span className='font-medium'>Everyone</span>
      </p>
    )
  }
  return (
    <>
      <button
        type='button'
        onClick={() => setOpen(true)}
        className='text-[11.5px] text-slate-500 underline decoration-dotted underline-offset-2 hover:text-slate-700 dark:text-muted-foreground'
        title='Click to see who'
      >
        {label}:{' '}
        <span className='font-medium'>
          {data ? `${formatNumber(data.count)} user${data.count === 1 ? '' : 's'}` : '…'}
        </span>
        {!compact && data != null && data.count > 0 && ' (deduped across groups)'}
      </button>
      {open && data && (
        <AudienceUserSidebar
          title={label === 'Matches' ? 'This group matches' : 'Sending to'}
          count={data.count}
          users={data.users}
          truncated={data.truncated}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

/** Full-height right sidebar listing an audience: alphabetical, searchable. */
function AudienceUserSidebar({
  title,
  count,
  users,
  truncated,
  onClose
}: {
  title: string
  count: number
  users: Array<{ id: string; name: string; email: string | null }>
  truncated: boolean
  onClose: () => void
}) {
  const [search, setSearch] = useState('')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const q = search.trim().toLowerCase()
  const filtered = q
    ? users.filter(
        (u) => u.name.toLowerCase().includes(q) || (u.email ?? '').toLowerCase().includes(q)
      )
    : users

  return createPortal(
    <div className='fixed inset-0 z-[100]'>
      <div className='absolute inset-0 bg-black/30' onClick={onClose} />
      <div className='absolute right-0 top-0 flex h-full w-[380px] max-w-[92vw] flex-col border-l border-slate-200 bg-white shadow-xl dark:border-border dark:bg-card'>
        <div className='shrink-0 border-b border-slate-100 px-4 py-3 dark:border-border'>
          <div className='flex items-center justify-between'>
            <p className='text-[13px] font-semibold text-slate-800 dark:text-foreground'>
              {title}
              <span className='ml-1.5 font-normal text-slate-400'>
                {formatNumber(count)} user{count === 1 ? '' : 's'}
              </span>
            </p>
            <button
              type='button'
              onClick={onClose}
              className='text-[14px] text-slate-300 transition-colors hover:text-slate-600'
            >
              ✕
            </button>
          </div>
          <input
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Search name or email…'
            className='mt-2 h-8 w-full rounded-md border border-slate-200 bg-background px-2.5 text-[12.5px] text-slate-800 dark:border-border dark:text-foreground'
          />
        </div>
        <div className='min-h-0 flex-1 overflow-y-auto px-4 py-2'>
          {filtered.length === 0 && (
            <p className='py-3 text-[12px] text-slate-400'>
              {users.length === 0 ? 'No one matches this yet.' : 'No matches for that search.'}
            </p>
          )}
          {filtered.map((u) => (
            <div
              key={u.id}
              className='border-b border-slate-50 py-1.5 last:border-0 dark:border-border/40'
            >
              <p className='text-[12.5px] text-slate-700 dark:text-foreground'>{u.name}</p>
              {u.email && <p className='text-[11px] text-slate-400'>{u.email}</p>}
            </div>
          ))}
          {truncated && (
            <p className='py-2 text-[11px] text-slate-400'>
              Showing the first {formatNumber(users.length)} of {formatNumber(count)}.
            </p>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
