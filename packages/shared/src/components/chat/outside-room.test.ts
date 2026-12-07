import { describe, expect, it } from 'vitest'
import { outsideBadgeText, outsideReadOnlyText, turnOnVisibilityText } from './outside-room'

describe('partner chat words', () => {
  it('outsideBadgeText names the noun and the organisation', () => {
    expect(outsideBadgeText({ noun: 'Vendor', org_name: 'Acme Electric' })).toBe(
      'Vendor · Acme Electric'
    )
    expect(outsideBadgeText({ noun: '', org_name: 'Acme' })).toBe('Partner · Acme')
    expect(outsideBadgeText({ noun: 'Vendor', org_name: '' })).toBe('Vendor')
  })

  it('the read-only note is worded from the staff side, by reason', () => {
    const o = {
      kind: 'outside_dm' as const,
      org_id: 'O',
      org_name: 'Acme',
      noun: 'Vendor',
      read_only: true
    }
    // The viewer lost reach (or no reason given): never says the vendor left their own company.
    expect(outsideReadOnlyText({ ...o, read_only_reason: 'no_reach' }, 'Ann Acme')).toBe(
      "You can read this conversation. You're no longer working with Acme here, so you can't send new messages."
    )
    expect(outsideReadOnlyText(o, 'Ann Acme')).toBe(
      "You can read this conversation. You're no longer working with Acme here, so you can't send new messages."
    )
    expect(outsideReadOnlyText({ ...o, read_only_reason: 'peer_off' }, 'Ann Acme')).toBe(
      "You can read this conversation. Ann Acme no longer has access, so you can't send new messages."
    )
    expect(outsideReadOnlyText({ ...o, read_only_reason: 'org_off' }, 'Ann Acme')).toBe(
      "You can read this conversation. Acme's access is turned off, so you can't send new messages."
    )
    expect(
      outsideReadOnlyText({ ...o, kind: 'outside_group', read_only_reason: 'peer_off' }, 'Roof')
    ).toBe(
      "You can read this conversation. You're no longer working with Acme here, so you can't send new messages."
    )
    expect(turnOnVisibilityText('vendors')).toBe(
      'Turn on Visible to vendors in your profile to message them.'
    )
    expect(turnOnVisibilityText('')).toBe(
      'Turn on Visible to partners in your profile to message them.'
    )
  })
})
