import { describe, expect, it } from 'vitest'
import { channelVisibilityChoices, mayOfferPublicChannel } from './channel-visibility'

describe('channel visibility and core.chat.create_public_channel', () => {
  it('nothing is narrowed while the list loads; a non-holder gets invite-only once known', () => {
    expect(mayOfferPublicChannel(false, false, false)).toBe(true)
    expect(mayOfferPublicChannel(false, false, true)).toBe(false)
    expect(mayOfferPublicChannel(true, false, true)).toBe(true)
    expect(mayOfferPublicChannel(false, true, true)).toBe(true)
  })

  it('choices: all for a holder; invite-only plus the current one otherwise', () => {
    expect(channelVisibilityChoices(true)).toEqual(['open', 'role', 'private'])
    expect(channelVisibilityChoices(false)).toEqual(['private'])
    expect(channelVisibilityChoices(false, 'role')).toEqual(['role', 'private'])
  })
})
