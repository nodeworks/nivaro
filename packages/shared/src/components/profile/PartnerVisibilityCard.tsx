import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Building2 } from 'lucide-react'
import { useNivaroClient } from '../../context'
import { get, put } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { SectionCard, Toggle } from './primitives'

/**
 * "Visible to <partners>" (partner chat): whether an administrator shows to the people of
 * partner organisations — their presence, the people they can message, and each organisation's
 * team room. Only admins see the card (the route is admin-only) and only for a person whose role
 * is an admin role (`eligible`); for anyone else it renders nothing. It also renders nothing
 * while the app has no partner workspace (`in_use: false`): the switch would change nothing. Anchor
 * `#partner-visibility` (efp-new links `/profile?card=partner-visibility`).
 */

interface PartnerVisibility {
  visible_to_partners: boolean
  eligible: boolean
  /** False when the app has no partner workspace; an older server leaves it out (= in use). */
  in_use?: boolean
  label: string
}

export const partnerVisibilityKey = (userId: string) =>
  ['nvr-partner-visibility', String(userId).toLowerCase()] as const

export function PartnerVisibilityCard({
  userId,
  own = false
}: {
  userId: string
  /** The person's own profile: the copy says "you". */
  own?: boolean
}) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const path = `/users/${encodeURIComponent(userId)}/partner-visibility`
  const q = useQuery<PartnerVisibility | null>({
    queryKey: partnerVisibilityKey(userId),
    queryFn: () =>
      client
        .request<{ data: PartnerVisibility }>(get(path))
        .then((r) => r.data)
        // Not an admin (403) or an older server (404): no card.
        .catch((err: { status?: number }) => {
          if (err?.status === 403 || err?.status === 404) return null
          throw err
        }),
    staleTime: 60_000
  })
  const save = useMutation({
    mutationFn: (on: boolean) =>
      client
        .request<{ data: PartnerVisibility }>(put(path, { visible_to_partners: on }))
        .then((r) => r.data),
    onSuccess: (data) => qc.setQueryData(partnerVisibilityKey(userId), data),
    onError: (err) => toastError(err, 'Could not change who sees you')
  })

  const v = q.data
  if (!v?.eligible || v.in_use === false) return null
  const on = save.isPending ? !!save.variables : v.visible_to_partners
  const many = v.label.replace(/^Visible to\s+/i, '') || 'partners'
  return (
    <div id='partner-visibility'>
      <SectionCard
        icon={<Building2 className='h-4 w-4' />}
        title={v.label}
        testId='partner-visibility'
      >
        <div className='flex items-start justify-between gap-4'>
          <p className='max-w-prose text-[12px] leading-relaxed text-slate-600 dark:text-slate-300'>
            {on
              ? `Shown to ${many}: online status, direct messages and every team room.`
              : `Hidden from ${many}, apart from organisations ${own ? 'you work' : 'this person works'} with directly.`}
          </p>
          <Toggle
            on={on}
            label={v.label}
            onChange={() => {
              if (!save.isPending) save.mutate(!v.visible_to_partners)
            }}
          />
        </div>
      </SectionCard>
    </div>
  )
}
