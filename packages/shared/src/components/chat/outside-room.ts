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

/** The note shown instead of the composer in a read-only outside room. */
export function outsideReadOnlyText(o: OutsideRoomInfo, otherName: string | null): string {
  const org = (o.org_name || '').trim() || 'this organisation'
  if (o.kind === 'outside_dm' && otherName)
    return `You can read this conversation. ${otherName} is no longer working with ${org} here, so new messages are off.`
  return `You can read this conversation. New messages are off while ${org} is not working with you here.`
}

/** The hint for an admin switched off "Visible to <partners>". */
export function turnOnVisibilityText(nounPlural: string): string {
  return `Turn on Visible to ${(nounPlural || 'partners').trim()} in your profile to message them.`
}
