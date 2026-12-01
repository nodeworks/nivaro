/**
 * Who may open a chat channel to everyone or a role (special permission
 * core.chat.create_public_channel, every role on day one). The server judges; this only decides
 * what the channel forms offer. Until the person's list is known nothing is narrowed, so a
 * choice made while it loads is never forced to 'private'.
 */
export type ChannelVisibility = 'open' | 'role' | 'private'

export function mayOfferPublicChannel(holds: boolean, isAdmin: boolean, known: boolean): boolean {
  return holds || isAdmin || !known
}

/**
 * The visibility choices a form shows: all of them when public is allowed; otherwise
 * invite-only, plus the channel's current visibility (keeping it as it is never needs the key).
 */
export function channelVisibilityChoices(
  canPublic: boolean,
  current?: ChannelVisibility
): ChannelVisibility[] {
  const all: ChannelVisibility[] = ['open', 'role', 'private']
  return all.filter((v) => canPublic || v === 'private' || v === current)
}
