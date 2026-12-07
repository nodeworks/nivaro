import type { OutsideRoomInfo, PartnerMark } from './chat-core'

/**
 * Partner chat: words for rooms shared with an outside organisation and the people in them
 * (pure helpers; the badge is OutsideRoomBadge.tsx). The noun comes from the partner workspace
 * ("Vendor" on EFP, "Partner" by default) — never hard-coded here.
 */

/** "Vendor · Acme Electric" */
export function outsideBadgeText(o: Pick<PartnerMark, 'noun' | 'org_name'>): string {
  const noun = (o.noun || 'Partner').trim()
  const org = (o.org_name || '').trim()
  return org ? `${noun} · ${org}` : noun
}

/**
 * The note shown to STAFF instead of the composer in a read-only outside room, by the server's
 * `read_only_reason`: the organisation turned off, the other person of a DM no longer has
 * access, or (no_reach / missing) the viewer is no longer working with the organisation here.
 * Never says the outside person left their own organisation.
 */
export function outsideReadOnlyText(o: OutsideRoomInfo, otherName: string | null): string {
  const org = (o.org_name || '').trim() || 'this organisation'
  const lead = 'You can read this conversation.'
  const tail = "so you can't send new messages."
  if (o.read_only_reason === 'org_off') return `${lead} ${org}'s access is turned off, ${tail}`
  if (o.read_only_reason === 'peer_off' && o.kind === 'outside_dm')
    return `${lead} ${(otherName || '').trim() || 'This person'} no longer has access, ${tail}`
  return `${lead} You're no longer working with ${org} here, ${tail}`
}

/** The hint for an admin switched off "Visible to <partners>". */
export function turnOnVisibilityText(nounPlural: string): string {
  return `Turn on Visible to ${(nounPlural || 'partners').trim()} in your profile to message them.`
}
