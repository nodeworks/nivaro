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

  it('the read-only note names the other person in a DM', () => {
    const o = {
      kind: 'outside_dm' as const,
      org_id: 'O',
      org_name: 'Acme',
      noun: 'Vendor',
      read_only: true
    }
    expect(outsideReadOnlyText(o, 'Sam Staff')).toBe(
      'You can read this conversation. Sam Staff is no longer working with Acme here, so new messages are off.'
    )
    expect(outsideReadOnlyText({ ...o, kind: 'outside_group' }, 'Roof')).toBe(
      'You can read this conversation. New messages are off while Acme is not working with you here.'
    )
    expect(turnOnVisibilityText('vendors')).toBe(
      'Turn on Visible to vendors in your profile to message them.'
    )
  })
})
