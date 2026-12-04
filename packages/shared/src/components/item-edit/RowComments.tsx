import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageSquare, SmilePlus } from 'lucide-react'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { get, post } from '../../lib/commands'
import { formatRelative } from '../../lib/utils'
import { MentionTextarea } from '../panels/CommentPanel'

/**
 * Line-item comments (#11): a comment thread anchored to ONE child grid row
 * ("line 7: wrong part"). The rows are ordinary nivaro_comments keyed by the
 * CHILD collection + row id — the parent record's Notes thread also surfaces
 * them (labelled "Line comment") via /comments/related, so nothing said about
 * a line is invisible at the record level. Enabled per grid via the
 * layout-local `row_comments` option.
 *
 * Typing @ mentions someone (2026-12-03); the comment names the record the line belongs to
 * (`on_parent`), so the mention opens that record — the server checks the line is one of its
 * lines before it does.
 */

interface RowComment {
  id: string
  text: string
  created_at: string
  user: { id: string; first_name: string | null; last_name: string | null; email: string } | null
  reactions?: Array<{ emoji: string; count: number; mine: boolean }>
  /** Soft-deleted: the server keeps a tombstone, the thread does not show it. */
  deleted?: boolean
}

const REACTION_EMOJI = ['👍', '✅', '👀', '🎉', '❤️', '😂'] as const

/** Batched per-row counts for the badge column — one call per grid. */
export function useRowCommentCounts(
  collection: string,
  rowIds: string[],
  enabled: boolean
): Record<string, number> {
  const client = useNivaroClient()
  const { data } = useQuery({
    queryKey: ['row-comment-counts', collection, rowIds.join(',')],
    queryFn: () =>
      client
        .request<{ data: Record<string, number> }>(
          get('/comments/counts', { collection, ids: rowIds.join(',') })
        )
        .then((r) => r.data ?? {})
        .catch(() => ({}) as Record<string, number>),
    enabled: enabled && rowIds.length > 0,
    staleTime: 30_000,
    // Low (seamless) 3: the key is the joined row ids, so adding or removing a line re-keys it;
    // the badges keep the last counts (a row's count is still its count) until the new answer.
    placeholderData: (prev) => prev
  })
  return data ?? {}
}

export function RowCommentButton({
  collection,
  rowId,
  count,
  parent
}: {
  collection: string
  rowId: string
  count: number
  /** The record this line belongs to — a mention opens it. */
  parent?: { collection: string; item: string }
}) {
  const client = useNivaroClient()
  const queryClient = useQueryClient()
  const btnRef = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [reactMenuId, setReactMenuId] = useState<string | null>(null)

  const open = !!pos
  const { data: comments = [], isLoading } = useQuery({
    queryKey: ['comments', collection, rowId],
    queryFn: () =>
      client
        .request<{ data: RowComment[] }>(get('/comments', { collection, item: rowId }))
        // Newest first, same as the record's notes thread.
        .then((r) =>
          (r.data ?? [])
            .filter((c) => !c.deleted)
            .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        ),
    enabled: open
  })

  const create = useMutation({
    mutationFn: (text: string) =>
      client.request(
        post('/comments', {
          collection,
          item: rowId,
          text,
          ...(parent ? { on_parent: parent } : {})
        })
      ),
    onSuccess: () => {
      setDraft('')
      queryClient.invalidateQueries({ queryKey: ['comments', collection, rowId] })
      queryClient.invalidateQueries({ queryKey: ['row-comment-counts', collection] })
      // The parent record's Notes thread includes line comments.
      queryClient.invalidateQueries({ queryKey: ['comments-related'] })
    },
    onError: () => toast.error('Failed to post comment')
  })

  const react = useMutation({
    mutationFn: ({ id, emoji }: { id: string; emoji: string }) =>
      client.request(post(`/comments/${id}/reactions`, { emoji })),
    onSuccess: () => {
      setReactMenuId(null)
      queryClient.invalidateQueries({ queryKey: ['comments', collection, rowId] })
    },
    onError: () => toast.error('Failed to react')
  })

  const toggle = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (pos) {
      setPos(null)
      return
    }
    const r = btnRef.current?.getBoundingClientRect()
    if (!r) return
    // Flip above when the panel would run off the viewport bottom.
    const panelH = 310
    const top =
      r.bottom + panelH > window.innerHeight ? Math.max(8, r.top - panelH - 4) : r.bottom + 4
    setPos({ top, left: Math.max(8, Math.min(r.left - 240, window.innerWidth - 320)) })
  }

  return (
    <>
      <button
        ref={btnRef}
        type='button'
        onClick={toggle}
        title='Line comments'
        className={`relative rounded p-0.5 ${count > 0 ? 'text-nvr-navy dark:text-nvr-cyan' : 'text-slate-300 hover:text-nvr-cyan'}`}
        data-row-comments={rowId}
      >
        <MessageSquare className='h-3 w-3' />
        {count > 0 && (
          <span className='absolute -right-1.5 -top-1.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-nvr-cyan px-0.5 text-[8.5px] font-bold text-white'>
            {count}
          </span>
        )}
      </button>
      {open &&
        pos &&
        createPortal(
          <>
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: backdrop dismiss */}
            <div className='fixed inset-0 z-[100]' onClick={() => setPos(null)} />
            <div
              className='fixed z-[110] w-[300px] max-w-[calc(100vw-16px)] rounded-lg border border-slate-200 bg-white shadow-xl dark:border-border dark:bg-popover'
              style={{ top: pos.top, left: pos.left }}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setPos(null)
              }}
              role='dialog'
              aria-label='Line comments'
            >
              <div className='max-h-[190px] overflow-y-auto px-3 py-2'>
                {isLoading ? (
                  <p className='py-3 text-center text-[11px] text-slate-400'>Loading…</p>
                ) : comments.length === 0 ? (
                  <p className='py-3 text-center text-[11px] text-slate-400'>
                    No comments on this line yet.
                  </p>
                ) : (
                  <div className='space-y-2'>
                    {comments.map((c) => (
                      <div key={c.id}>
                        <p className='text-[11px]'>
                          <span className='font-medium text-slate-700 dark:text-slate-200'>
                            {[c.user?.first_name, c.user?.last_name].filter(Boolean).join(' ') ||
                              c.user?.email ||
                              'Unknown'}
                          </span>{' '}
                          <span className='text-slate-400'>{formatRelative(c.created_at)}</span>
                        </p>
                        <p className='whitespace-pre-wrap text-[12px] leading-snug text-slate-600 dark:text-slate-300'>
                          {c.text}
                        </p>
                        <div className='mt-0.5 flex flex-wrap items-center gap-1'>
                          {(c.reactions ?? []).map((r) => (
                            <button
                              key={r.emoji}
                              type='button'
                              onClick={() => react.mutate({ id: c.id, emoji: r.emoji })}
                              className={`inline-flex items-center gap-0.5 rounded-full border px-1 py-px text-[10.5px] ${
                                r.mine
                                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-nvr-navy dark:text-nvr-cyan'
                                  : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300 dark:border-border dark:bg-muted dark:text-slate-300'
                              }`}
                            >
                              {r.emoji}
                              <span className='tabular-nums text-[9.5px] font-semibold'>
                                {r.count}
                              </span>
                            </button>
                          ))}
                          <span className='relative'>
                            <button
                              type='button'
                              onClick={() => setReactMenuId(reactMenuId === c.id ? null : c.id)}
                              className='rounded p-0.5 text-slate-300 hover:bg-slate-100 hover:text-slate-500 dark:hover:bg-muted'
                              aria-label='Add reaction'
                            >
                              <SmilePlus className='h-3 w-3' />
                            </button>
                            {reactMenuId === c.id && (
                              <span className='absolute bottom-5 left-0 z-20 flex gap-0.5 rounded-full border border-slate-200 bg-white px-1 py-0.5 shadow-lg dark:border-border dark:bg-popover'>
                                {REACTION_EMOJI.map((e) => (
                                  <button
                                    key={e}
                                    type='button'
                                    onClick={() => react.mutate({ id: c.id, emoji: e })}
                                    className='rounded-full px-0.5 text-[13px] hover:bg-muted'
                                  >
                                    {e}
                                  </button>
                                ))}
                              </span>
                            )}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <form
                className='flex items-end gap-1.5 border-t border-slate-100 px-2.5 py-2 dark:border-border/60'
                onSubmit={(e) => {
                  e.preventDefault()
                  if (draft.trim()) create.mutate(draft.trim())
                }}
              >
                <MentionTextarea
                  autoFocus
                  value={draft}
                  onChange={setDraft}
                  rows={2}
                  aria-label='Comment on this line'
                  placeholder='Comment on this line… type @ to mention someone'
                  className='min-h-[52px] min-w-0 flex-1 text-[12px]'
                  onKeyDownCapture={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault()
                      if (draft.trim()) create.mutate(draft.trim())
                    }
                  }}
                />
                <button
                  type='submit'
                  disabled={!draft.trim() || create.isPending}
                  className='h-7 shrink-0 rounded-md bg-nvr-cyan px-2.5 text-[11.5px] font-semibold text-white disabled:opacity-50'
                >
                  Post
                </button>
              </form>
            </div>
          </>,
          document.body
        )}
    </>
  )
}
