import { describe, expect, it } from 'vitest'
import {
  classifyInbound,
  type InboundFacts,
  parseDsn,
  senderProof
} from '../../../services/inbound-mail/classify.js'
import {
  messageIdKind,
  newMessageId,
  ourMessageIds,
  senderDomain
} from '../../../services/inbound-mail/message-id.js'
import { stripQuoted } from '../../../services/inbound-mail/quote.js'
import {
  INBOUND_MAIL_DEFAULTS,
  mergeInboundPatch,
  normalizeInboundSettings,
  resolveInboundState
} from '../../../services/inbound-mail/settings.js'
import {
  nextAddressState,
  nextDeliveryStatus,
  sendRecipients
} from '../../../services/inbound-mail/store.js'

// Hand-written, anonymised fixtures shaped like what the portal mailbox holds (design doc "What
// we found"): Exchange NDRs, "Delivery delayed" DSNs, Outlook automatic replies, Outlook
// reply-all, a forged From. No real addresses, names or bodies.

const MAILBOX = 'app-mailbox@example.com'
const CORE_ID = '<nvr.0123456789abcdef0123456789abcdef@example.com>'
const EXT_ID = '<nvr.ext.fedcba9876543210fedcba9876543210@example.com>'

function facts(over: Partial<InboundFacts>): InboundFacts {
  return {
    mailbox: MAILBOX,
    from: 'pat.person@example.com',
    subject: '',
    headers: [],
    bodyText: '',
    ...over
  }
}

describe('message ids', () => {
  it('makes core and extension ids on the sender domain', () => {
    const core = newMessageId('"EFP" <app-mailbox@Example.com>')
    expect(core).toMatch(/^<nvr\.[0-9a-f]{32}@example\.com>$/)
    expect(messageIdKind(core)).toBe('core')
    const ext = newMessageId('app-mailbox@example.com', 'ext')
    expect(ext).toMatch(/^<nvr\.ext\.[0-9a-f]{32}@example\.com>$/)
    expect(messageIdKind(ext)).toBe('ext')
    expect(senderDomain('not an address')).toBe('nivaro.local')
  })
  it('finds only our ids in a header, de-duplicated, lower-cased', () => {
    const v = `<abc@other.org> ${CORE_ID.toUpperCase()} ${CORE_ID} ${EXT_ID}`
    expect(ourMessageIds(v)).toEqual([CORE_ID, EXT_ID])
    expect(ourMessageIds('<uuid-0000@example.com>')).toEqual([])
  })
})

describe('classifyInbound', () => {
  it('a copy the app sent to itself', () => {
    expect(classifyInbound(facts({ from: MAILBOX, subject: 'X changed state' })).kind).toBe(
      'self_copy'
    )
  })

  it('an Exchange "Undeliverable" NDR names our id in In-Reply-To', () => {
    const c = classifyInbound(
      facts({
        from: 'microsoftexchange329e71ec88ae4615bbc36ab6ce41109e@example.com',
        subject: 'Undeliverable: SE26-0001 changed state to Finance Review',
        headers: [
          {
            name: 'Content-Type',
            value: 'multipart/report; report-type=delivery-status; boundary="x"'
          },
          { name: 'In-Reply-To', value: CORE_ID },
          { name: 'Auto-Submitted', value: 'auto-replied' }
        ],
        bodyText:
          "Your message to gone.person@example.com couldn't be delivered.\n\nDelivery has failed to these recipients or groups:\n\ngone.person@example.com\nThe email address you entered couldn't be found.\n\n\nDiagnostic information for administrators:\nRemote Server returned '550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup'"
      })
    )
    expect(c).toEqual({ kind: 'dsn_failed', ids: [CORE_ID] })
  })

  it('a "Delivery delayed" DSN', () => {
    const c = classifyInbound(
      facts({
        from: 'postmaster@example.com',
        subject: 'Delivery delayed:RE: PO 123 ready',
        headers: [{ name: 'References', value: CORE_ID }],
        bodyText:
          "Delivery is delayed to these recipients or groups:\n\nslow.person@example.net\n\nThis message hasn't been delivered yet. Delivery will continue to be attempted."
      })
    )
    expect(c.kind).toBe('dsn_delayed')
    expect(c.ids).toEqual([CORE_ID])
  })

  it('an RFC 3464 report whose id is only in the returned headers (body)', () => {
    const c = classifyInbound(
      facts({
        from: 'mailer-daemon@mx.example.net',
        subject: 'Mail delivery failed: returning message to sender',
        headers: [{ name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' }],
        bodyText: `Reporting-MTA: dns; mx.example.net\n\nFinal-Recipient: rfc822; nobody@example.net\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown\n\nMessage-ID: ${CORE_ID}`
      })
    )
    expect(c).toEqual({ kind: 'dsn_failed', ids: [CORE_ID] })
  })

  it('an Outlook automatic reply (auto-submitted) is never a reply', () => {
    const c = classifyInbound(
      facts({
        subject: 'Automatic reply: SE26INV-1 changed state to Finance Review',
        headers: [
          { name: 'Auto-Submitted', value: 'auto-generated' },
          { name: 'X-Auto-Response-Suppress', value: 'All' },
          { name: 'In-Reply-To', value: CORE_ID }
        ],
        bodyText: 'I am out of the office until Monday.'
      })
    )
    expect(c).toEqual({ kind: 'auto_reply', ids: [CORE_ID] })
  })

  it('an out-of-office subject without the header', () => {
    expect(
      classifyInbound(
        facts({
          subject: 'Out of Office: your request',
          headers: [{ name: 'In-Reply-To', value: CORE_ID }]
        })
      ).kind
    ).toBe('auto_reply')
  })

  it('a person replying-all: In-Reply-To first, then References newest first', () => {
    const older = '<nvr.11111111111111111111111111111111@example.com>'
    const c = classifyInbound(
      facts({
        subject: 'RE: SE26INV-34474 changed state to Finance Review',
        headers: [
          { name: 'References', value: `${older} <foreign@x.org> ${CORE_ID}` },
          { name: 'In-Reply-To', value: CORE_ID },
          { name: 'Content-Type', value: 'application/ms-tnef; name="winmail.dat"' }
        ],
        bodyText:
          'Approved, thanks.\n\nFrom: App <app-mailbox@example.com>\nSent: Monday\nTo: Pat\nSubject: …'
      })
    )
    expect(c).toEqual({ kind: 'reply', ids: [CORE_ID, older] })
  })

  it('mail that names none of our ids', () => {
    expect(
      classifyInbound(
        facts({ subject: 'Hello', headers: [{ name: 'In-Reply-To', value: '<a@b.c>' }] })
      ).kind
    ).toBe('other')
  })

  it('a reply whose subject quotes a bounce is still a reply', () => {
    expect(
      classifyInbound(
        facts({
          subject: 'RE: Undeliverable: thing',
          headers: [{ name: 'In-Reply-To', value: CORE_ID }]
        })
      ).kind
    ).toBe('reply')
  })
})

describe('parseDsn', () => {
  it('reads Exchange text: address, enhanced status, reason, address at fault', () => {
    const r = parseDsn(
      "Delivery has failed to these recipients or groups:\n\nGone.Person@example.com (Gone.Person@example.com)\nThe email address you entered couldn't be found.\n\n\nDiagnostic information for administrators:\nRemote Server returned '550 5.1.10 RESOLVER.ADR.RecipientNotFound; not found'",
      ['gone.person@example.com', 'other@example.com'],
      MAILBOX
    )
    expect(r).toEqual([
      expect.objectContaining({
        address: 'gone.person@example.com',
        status: '5.1.10',
        addressFault: true
      })
    ])
  })

  it('reads RFC 3464 blocks per recipient; a policy refusal is not the address’s fault', () => {
    const r = parseDsn(
      'Final-Recipient: rfc822; a@example.net\nAction: failed\nStatus: 5.1.1\n\nFinal-Recipient: rfc822;b@example.net\nAction: failed\nStatus: 5.7.1\nDiagnostic-Code: smtp; 550 5.7.1 message rejected as spam',
      [],
      MAILBOX
    )
    expect(r.map((x) => [x.address, x.status, x.addressFault])).toEqual([
      ['a@example.net', '5.1.1', true],
      ['b@example.net', '5.7.1', false]
    ])
  })

  it('falls back to the send’s own recipient when the report names nobody readable', () => {
    expect(parseDsn('Something went wrong.', ['only@example.com'], MAILBOX)).toEqual([
      expect.objectContaining({ address: 'only@example.com', addressFault: false })
    ])
    expect(parseDsn('Something went wrong.', ['a@x.com', 'b@x.com'], MAILBOX)).toEqual([])
  })
})

describe('senderProof (round 1: one proof for every sender)', () => {
  const EOP = (from: string, dmarc = 'pass', compauth?: string) => ({
    name: 'Authentication-Results',
    value: `mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.7) smtp.mailfrom=${from}; dkim=pass (signature was verified) header.d=${from};dmarc=${dmarc} action=none header.from=${from};compauth=${compauth ?? (dmarc === 'pass' ? 'pass' : 'fail')} reason=100`
  })
  const ANON = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }
  const INTERNAL = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }
  const PAT = 'pat@example.com'
  it('AuthAs Internal is never proof on its own', () => {
    expect(senderProof([INTERNAL], PAT, PAT)).toBeNull()
    // the real mailbox's internal mail: dmarc none / fail under a trusted stamp
    expect(senderProof([EOP('example.com', 'none', 'none'), INTERNAL], PAT, PAT)).toBeNull()
    expect(senderProof([EOP('example.com', 'fail', 'none'), INTERNAL], PAT, PAT)).toBeNull()
  })
  it("trusts Exchange Online's own (topmost, mx.microsoft.com) header with dmarc=pass for the From domain only", () => {
    expect(senderProof([EOP('example.com'), ANON], PAT, PAT)).toBe('dmarc')
    expect(senderProof([EOP('example.com'), INTERNAL], PAT, PAT)).toBe('dmarc')
    expect(
      senderProof([EOP('example.com'), ANON], 'pat@evil.example', 'pat@evil.example')
    ).toBeNull()
    // The older id-less form is opt-in (exchange-online), and then only with Exchange's edge stamp.
    const idLess = {
      ...EOP('example.com'),
      value: EOP('example.com').value.replace('mx.microsoft.com 1; ', '')
    }
    expect(senderProof([idLess, ANON], PAT, PAT)).toBeNull()
    expect(senderProof([idLess, ANON], PAT, PAT, ['exchange-online'])).toBe('dmarc')
    expect(senderProof([idLess], PAT, PAT, ['exchange-online'])).toBeNull()
  })
  it('compauth=fail beats a DMARC pass', () => {
    expect(senderProof([EOP('example.com', 'pass', 'fail'), ANON], PAT, PAT)).toBeNull()
    expect(senderProof([EOP('example.com', 'pass', 'softpass'), ANON], PAT, PAT)).toBe('dmarc')
  })
  it('Graph sender must be the From address (no send-on-behalf / delegate)', () => {
    expect(senderProof([EOP('example.com'), ANON], PAT, 'assistant@example.com')).toBeNull()
    expect(senderProof([EOP('example.com'), ANON], PAT, null)).toBeNull()
    expect(senderProof([EOP('example.com'), ANON], PAT, undefined)).toBeNull()
    expect(senderProof([EOP('example.com'), ANON], PAT, 'PAT@EXAMPLE.COM')).toBe('dmarc')
  })
  it('an attacker-added header BELOW Exchange’s own is never read', () => {
    expect(
      senderProof(
        [
          EOP('example.com', 'fail'),
          ANON,
          {
            name: 'Authentication-Results',
            value: 'dmarc=pass header.from=example.com;compauth=pass'
          }
        ],
        'ceo@example.com',
        'ceo@example.com'
      )
    ).toBeNull()
  })
  it('an attacker-added header ABOVE (no trusted authserv-id) makes the message unproven', () => {
    expect(
      senderProof(
        [
          {
            name: 'Authentication-Results',
            value: 'evil.example; dmarc=pass header.from=example.com'
          },
          EOP('example.com'),
          ANON
        ],
        'ceo@example.com',
        'ceo@example.com'
      )
    ).toBeNull()
  })
  it('a named receiving service counts only when it is on the trusted list', () => {
    const named = {
      name: 'Authentication-Results',
      value:
        'mx.corp.example; spf=pass smtp.mailfrom=example.com; dmarc=pass header.from=example.com'
    }
    expect(senderProof([named], PAT, PAT, ['mx.corp.example'])).toBe('dmarc')
    expect(senderProof([named], PAT, PAT)).toBeNull()
  })
  it('a forged From: an anonymous sender, or nothing at all', () => {
    expect(senderProof([ANON], 'ceo@example.com', 'ceo@example.com')).toBeNull()
    expect(senderProof([], PAT, PAT)).toBeNull()
  })
})

describe('stripQuoted', () => {
  it('Outlook desktop header block', () => {
    expect(
      stripQuoted(
        'Looks good, approved.\r\n\r\nPat\r\n\r\nFrom: App <app-mailbox@example.com>\r\nSent: Monday, December 8, 2026 10:00 AM\r\nTo: Pat <pat@example.com>\r\nSubject: X\r\n\r\nOld text'
      )
    ).toBe('Looks good, approved.\n\nPat')
  })
  it('Outlook web underscore rule, Original Message, Gmail "wrote:" over two lines, > quotes', () => {
    expect(stripQuoted('Yes\n________________________________\nFrom: A')).toBe('Yes')
    expect(stripQuoted('No\n-----Original Message-----\nFrom: A')).toBe('No')
    expect(
      stripQuoted('Done\n\nOn Mon, Dec 8, 2026 at 10:00 AM App <app@example.com>\nwrote:\n> old')
    ).toBe('Done')
    expect(stripQuoted('> quoted\nmine\n>> more')).toBe('mine')
    expect(stripQuoted('Sure\n\nGet Outlook for iOS\n')).toBe('Sure')
  })
  it('an empty reply stays empty; a long one is capped', () => {
    expect(stripQuoted('\n\nFrom: x\nSent: y\n')).toBe('')
    expect(stripQuoted('a'.repeat(20_000)).length).toBe(10_000)
  })
})

describe('address + delivery state', () => {
  const at = new Date('2026-12-08T12:00:00Z')
  it('first hard bounce = bad; second within 7 days = suppressed (suppress_after 2)', () => {
    const one = nextAddressState(null, true, at, 2)
    expect(one).toMatchObject({ status: 'bad', hard_count: 1, soft_count: 0 })
    const two = nextAddressState(
      { ...one, last_bounce_at: at },
      true,
      new Date(at.getTime() + 86_400_000),
      2
    )
    expect(two).toMatchObject({ status: 'suppressed', hard_count: 2 })
  })
  it('a bounce after the window starts over; a soft bounce never marks bad', () => {
    const old = {
      status: 'bad' as const,
      hard_count: 1,
      soft_count: 0,
      last_bounce_at: new Date(at.getTime() - 8 * 86_400_000),
      first_bounce_at: null
    }
    expect(nextAddressState(old, true, at, 2)).toMatchObject({ status: 'bad', hard_count: 1 })
    expect(nextAddressState(null, false, at, 2)).toMatchObject({ status: 'ok', soft_count: 1 })
  })
  it('a cleared (ok) row counts from zero', () => {
    expect(
      nextAddressState(
        { status: 'ok', hard_count: 0, soft_count: 0, last_bounce_at: at, first_bounce_at: at },
        true,
        at,
        2
      )
    ).toMatchObject({
      status: 'bad',
      hard_count: 1
    })
  })
  it('delivery status only moves up; an auto-reply after a delay means it arrived', () => {
    expect(nextDeliveryStatus(null, 'delayed')).toBe('delayed')
    expect(nextDeliveryStatus('delayed', 'bounced')).toBe('bounced')
    expect(nextDeliveryStatus('bounced', 'delayed')).toBeNull()
    expect(nextDeliveryStatus('delayed', 'auto_reply')).toBe('auto_reply')
    expect(nextDeliveryStatus('auto_reply', 'delayed')).toBe('delayed')
  })
  it('reads a mail-log recipient list', () => {
    expect(sendRecipients('A@x.com, "B" <b@y.com>;c@z.com, nope')).toEqual([
      'a@x.com',
      'b@y.com',
      'c@z.com'
    ])
  })
})

describe('settings', () => {
  it('defaults: off, dry run, sender mailbox, 2 bounces', () => {
    expect(normalizeInboundSettings(undefined)).toEqual(INBOUND_MAIL_DEFAULTS)
  })
  it('a patch names every bad field', () => {
    expect(() =>
      mergeInboundPatch(INBOUND_MAIL_DEFAULTS, { mode: 'loud', suppress_after: 0, nope: 1 })
    ).toThrow(/Pick live or dry run/)
    expect(
      mergeInboundPatch(INBOUND_MAIL_DEFAULTS, { mailbox: ' Box@Example.com ', mode: 'live' })
    ).toMatchObject({
      mailbox: 'box@example.com',
      mode: 'live'
    })
  })
  it('cloud is always off; env wins; a shared deployment’s env "on" switches no app on', () => {
    const on = { ...INBOUND_MAIL_DEFAULTS, enabled: true }
    expect(resolveInboundState(on, null, { cloud: true, shared: false }).active).toBe(false)
    expect(
      resolveInboundState(INBOUND_MAIL_DEFAULTS, true, { cloud: false, shared: false })
    ).toMatchObject({ active: true, locked: true })
    expect(resolveInboundState(on, false, { cloud: false, shared: false }).active).toBe(false)
    expect(
      resolveInboundState(INBOUND_MAIL_DEFAULTS, true, { cloud: false, shared: true }).active
    ).toBe(false)
    expect(resolveInboundState(on, null, { cloud: false, shared: false })).toMatchObject({
      active: true,
      locked: false
    })
  })
})
