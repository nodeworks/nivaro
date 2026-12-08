/**
 * Inbound mail — delivery-report helpers (security review 2026-12-08, round 1: M1, M2, L5, H2).
 * Pure functions; anonymised fixtures only.
 */
import { describe, expect, it } from 'vitest'
import {
  classifyInbound,
  parseDsn,
  worthReadingHeaders
} from '../../../services/inbound-mail/classify.js'
import {
  countableFailures,
  judgeDeliveryReport,
  nullEnvelopeSender,
  readDeliveryReport,
  reportKind,
  statusPhrase,
  trustedReceivedHosts
} from '../../../services/inbound-mail/dsn.js'
import { stripQuoted } from '../../../services/inbound-mail/quote.js'
import { ndrMime } from './ndr-fixture.js'

const OUR_ID = `<nvr.${'0'.repeat(31)}1@example.com>`
const h = (name: string, value: string) => ({ name, value })

describe('nullEnvelopeSender (M1)', () => {
  it('is the top Return-Path <> only', () => {
    expect(nullEnvelopeSender([h('Return-Path', '<>')])).toBe(true)
    expect(nullEnvelopeSender([h('Return-Path', ' < > ')])).toBe(true)
    expect(nullEnvelopeSender([h('Return-Path', '<bounce@example.net>')])).toBe(false)
    // No Return-Path at all is not the null sender, and a From without @ never stands for it.
    expect(nullEnvelopeSender([h('From', 'MAILER-DAEMON')])).toBe(false)
    expect(nullEnvelopeSender([])).toBe(false)
    // Only the top one (the delivering server's) counts.
    expect(nullEnvelopeSender([h('Return-Path', '<a@example.net>'), h('Return-Path', '<>')])).toBe(
      false
    )
  })
})

describe('trustedReceivedHosts (L5)', () => {
  const rcv = (from: string, by: string) =>
    h('Received', `from ${from} (192.0.2.1) by ${by} with SMTP; Mon, 8 Dec 2026 10:00:00 +0000`)
  const ours = { relays: ['relay.example.net'], ownDomains: ['example.com'] }

  it('walks from the top while the `by` host is ours, and stops at the first foreign hop', () => {
    const hosts = trustedReceivedHosts(
      [
        rcv('mw2pr.prod.outlook.com', 'mbx1.prod.outlook.com'),
        rcv('mta1.relay.example.net', 'mw2pr.prod.outlook.com'),
        rcv('evil.example.org', 'mta1.relay.example.net'),
        // below a foreign hop: never read
        rcv('x.example.org', 'mbx9.prod.outlook.com')
      ],
      ours
    )
    expect(hosts).toEqual([
      'mbx1.prod.outlook.com',
      'mw2pr.prod.outlook.com',
      'mw2pr.prod.outlook.com',
      'mta1.relay.example.net',
      'mta1.relay.example.net',
      'evil.example.org'
    ])
    expect(hosts).not.toContain('x.example.org')
    expect(hosts).not.toContain('mbx9.prod.outlook.com')
  })

  it('S4: stops where mail entered our tenant — another tenant’s Microsoft hops are never ours', () => {
    const hosts = trustedReceivedHosts(
      [
        rcv('bn8nam00ft001.mail.protection.outlook.com', 'mbx1.prod.outlook.com'),
        // our inbound edge took it from ANOTHER tenant's outbound edge: named, then stop
        rcv(
          'nam04-dm6-obe.outbound.protection.outlook.com',
          'bn8nam00ft001.mail.protection.outlook.com'
        ),
        // the other tenant's own hops: never read
        rcv('mw4pr.prod.outlook.com', 'dm6pr.prod.outlook.com')
      ],
      ours
    )
    expect(hosts).toContain('nam04-dm6-obe.outbound.protection.outlook.com')
    expect(hosts).not.toContain('dm6pr.prod.outlook.com')
    expect(hosts).not.toContain('mw4pr.prod.outlook.com')

    // Our inbound edge taking it from any Microsoft host (not our own server) also ends the run.
    const viaEdge = trustedReceivedHosts(
      [
        rcv('sn1pr.prod.outlook.com', 'bn8nam00ft001.mail.protection.outlook.com'),
        rcv('x.prod.outlook.com', 'sn1pr.prod.outlook.com')
      ],
      ours
    )
    expect(viaEdge).toEqual(['bn8nam00ft001.mail.protection.outlook.com', 'sn1pr.prod.outlook.com'])

    // ...but from OUR on-premises server (our domain / a listed relay) the run goes on.
    const onPrem = trustedReceivedHosts(
      [
        rcv('mail1.example.com', 'bn8nam00ft001.mail.protection.outlook.com'),
        rcv('mta1.relay.example.net', 'mail1.example.com')
      ],
      ours
    )
    expect(onPrem).toContain('mta1.relay.example.net')
  })

  it('a top hop written by someone else yields nothing', () => {
    expect(trustedReceivedHosts([rcv('a.example.org', 'b.example.org')], ours)).toEqual([])
  })
})

describe('reportKind / statusPhrase / countableFailures (M2, L5)', () => {
  const report = (recipients: Array<{ address: string; action?: string; status?: string }>) =>
    readDeliveryReport(ndrMime({ returnedMessageId: OUR_ID, recipients }))

  it('the kind comes from the delivery-status part, not the subject', () => {
    expect(reportKind(report([{ address: 'a@example.org', action: 'delayed' }]))).toBe('delayed')
    expect(
      reportKind(
        report([
          { address: 'a@example.org', action: 'delayed' },
          { address: 'b@example.org', action: 'failed' }
        ])
      )
    ).toBe('failed')
    expect(reportKind(null)).toBeNull()
  })

  it('an Action line in the human part never counts', () => {
    const mime = ndrMime({
      returnedMessageId: OUR_ID,
      human: 'Action: failed\r\nFinal-Recipient: rfc822;x@example.org',
      recipients: [{ address: 'a@example.org', action: 'delayed', status: '4.4.7' }]
    })
    const r = readDeliveryReport(mime)
    expect(r?.recipients.map((x) => x.address)).toEqual(['a@example.org'])
    expect(reportKind(r)).toBe('delayed')
  })

  it('a fixed phrase per status code; the diagnostic text is never used', () => {
    expect(statusPhrase('5.1.1')).toBe('The mailbox does not exist (5.1.1)')
    expect(statusPhrase('5.1.99')).toBe('The address is not valid (5.1.99)')
    expect(statusPhrase('5.7.42')).toBe('The message was refused (5.7.42)')
    expect(statusPhrase('4.9.9')).toBe('Delivery is delayed (4.9.9)')
    expect(statusPhrase('5.9.9')).toBe('Not delivered (5.9.9)')
    expect(statusPhrase(null)).toBe('Not delivered')
    expect(statusPhrase('<script>')).toBe('Not delivered')
    const r = readDeliveryReport(
      ndrMime({
        returnedMessageId: OUR_ID,
        recipients: [{ address: 'a@example.org', status: '5.1.1', diagnostic: 'Call 555-0100 now' }]
      })
    )
    expect(statusPhrase(r?.recipients[0].status ?? null)).not.toMatch(/555/)
  })

  it("counts only the send's own recipients, each once, failed only", () => {
    const r = report([
      { address: 'a@example.org' },
      { address: 'a@example.org' },
      { address: 'stranger@example.org' },
      { address: 'b@example.org', action: 'delayed' }
    ])
    expect(r).not.toBeNull()
    const counted = countableFailures(r!, ['a@example.org', 'b@example.org'])
    expect(counted.map((x) => x.address)).toEqual(['a@example.org'])
  })

  it('S1: a postmaster verdict counts only its own domain (or below), never our own domain', () => {
    const r = report([
      { address: 'a@vendor-a.example' },
      { address: 'b@mail.vendor-a.example' },
      { address: 'c@vendor-b.example' },
      { address: 'staff@example.com' }
    ])
    const sendTo = [
      'a@vendor-a.example',
      'b@mail.vendor-a.example',
      'c@vendor-b.example',
      'staff@example.com'
    ]
    const counted = countableFailures(r!, sendTo, {
      countDomain: 'vendor-a.example',
      ownDomains: ['example.com']
    })
    expect(counted.map((x) => x.address)).toEqual(['a@vendor-a.example', 'b@mail.vendor-a.example'])
    // Our own Exchange's verdict (no count domain) may count any recipient of the send.
    expect(
      countableFailures(r!, sendTo, { countDomain: null, ownDomains: ['example.com'] })
    ).toHaveLength(4)
  })

  it('an unverified report changes no address: judged without proof', () => {
    const r = report([{ address: 'a@example.org' }])
    const v = judgeDeliveryReport({
      report: r,
      headers: [],
      from: 'mailer-daemon',
      sendMessageId: OUR_ID.slice(1, -1),
      sendTo: ['a@example.org'],
      ownDomains: ['example.com'],
      trusted: ['mx.microsoft.com'],
      relays: []
    })
    expect(v.verified).toBe(false)
  })
})

describe('linear on hostile input (H2)', () => {
  const MB = 1024 * 1024
  // Best of three: a busy full-suite run can stall one pass. Backtracking on 1 MB would take
  // seconds or more, so the budget below still catches it with room for a loaded machine.
  const time = (fn: () => unknown) => {
    let best = Number.POSITIVE_INFINITY
    for (let i = 0; i < 3; i++) {
      const t = performance.now()
      fn()
      best = Math.min(best, performance.now() - t)
    }
    return best
  }
  it('N4: a recipient or diagnostic line of spaces stays linear; the values still read', () => {
    const spaces = ' '.repeat(2_000)
    const body = Array.from({ length: 32 }, (_, i) =>
      i % 2 ? `Final-Recipient:${spaces}` : `Diagnostic-Code:${spaces}`
    ).join('\n')
    expect(time(() => parseDsn(body, [], 'm@example.com'))).toBeLessThan(150)
    const ok = parseDsn(
      'Final-Recipient: rfc822;  gone@example.org\nStatus: 5.1.1\nDiagnostic-Code: smtp;  550 no',
      ['gone@example.org'],
      'm@example.com'
    )
    expect(ok.map((r) => r.address)).toEqual(['gone@example.org'])
  })

  for (const [name, ch] of [
    ['\\n', '\n'],
    ['\\r', '\r']
  ] as const) {
    it(`1 MB of ${name}: classify, report parse and the prefilter each under 150 ms`, () => {
      const body = ch.repeat(MB)
      const facts = {
        mailbox: 'app-mailbox@example.com',
        from: 'mailer-daemon@example.org',
        subject: 'Undeliverable: x',
        headers: [h('Content-Type', 'multipart/report; report-type=delivery-status; boundary=b')],
        bodyText: body
      }
      // warm the patterns once
      classifyInbound({ ...facts, bodyText: 'x' })
      expect(time(() => classifyInbound(facts))).toBeLessThan(150)
      expect(time(() => parseDsn(body, ['a@example.org'], facts.mailbox))).toBeLessThan(150)
      expect(
        time(() =>
          worthReadingHeaders({
            mailbox: facts.mailbox,
            from: 'p@example.org',
            subject: 'x',
            bodyText: body
          })
        )
      ).toBeLessThan(150)
      const mime = Buffer.from(
        `Content-Type: multipart/report; report-type=delivery-status; boundary=b\r\n\r\n--b\r\nContent-Type: message/delivery-status\r\n\r\n${body}--b--`,
        'latin1'
      )
      expect(time(() => readDeliveryReport(mime))).toBeLessThan(150)
    })

    it(`1 MB of ${name} mixed with near-misses: still linear`, () => {
      const body = `On ${' '.repeat(MB / 2)}${ch}Action:${' \t'.repeat(MB / 4)}`
      expect(
        time(() =>
          classifyInbound({
            mailbox: 'm@example.com',
            from: 'p@example.org',
            subject: `RE: ${'[x] '.repeat(5000)}`,
            headers: [],
            bodyText: body
          })
        )
      ).toBeLessThan(150)
      expect(time(() => parseDsn(body, [], 'm@example.com'))).toBeLessThan(150)
    })

    it(`stripQuoted on 1 MB of ${name} stays fast`, () => {
      expect(time(() => stripQuoted(ch.repeat(MB)))).toBeLessThan(250)
    })
  }

  it('the reply-subject prefilter is bounded on a long run of prefixes', () => {
    const subject = `${'[tag] fw: '.repeat(20_000)}nope`
    expect(
      time(() =>
        worthReadingHeaders({
          mailbox: 'm@example.com',
          from: 'p@example.org',
          subject,
          bodyText: ''
        })
      )
    ).toBeLessThan(150)
  })
})
