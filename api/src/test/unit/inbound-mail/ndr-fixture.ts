/**
 * Hand-written, anonymised delivery reports shaped like Exchange Online's NDRs (multipart/report;
 * report-type=delivery-status: a human part, a message/delivery-status part, the returned
 * message's headers). Test helper only — not a test file.
 */
export function ndrMime(o: {
  returnedMessageId?: string | null
  recipients: Array<{ address: string; action?: string; status?: string; diagnostic?: string }>
  reportingMta?: string
  human?: string
  /** 'rfc822' (default) or 'headers' (text/rfc822-headers). */
  returned?: 'rfc822' | 'headers'
}): Buffer {
  const b = 'b1_ndr_boundary'
  const perRecipient = o.recipients
    .map((r) =>
      [
        `Final-Recipient: rfc822;${r.address}`,
        `Action: ${r.action ?? 'failed'}`,
        `Status: ${r.status ?? '5.1.10'}`,
        `Diagnostic-Code: smtp;${r.diagnostic ?? '550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup'}`
      ].join('\r\n')
    )
    .join('\r\n\r\n')
  const returnedHead = [
    'From: App <app-mailbox@example.com>',
    'To: someone@example.com',
    'Subject: SE26INV-1 changed state',
    ...(o.returnedMessageId ? [`Message-ID: ${o.returnedMessageId}`] : [])
  ].join('\r\n')
  const lines = [
    'From: Microsoft Outlook <MicrosoftExchange00@example.com>',
    'Subject: Undeliverable: SE26INV-1 changed state',
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${b}"`,
    '',
    `--${b}`,
    'Content-Type: text/plain; charset="us-ascii"',
    '',
    o.human ??
      "Delivery has failed to these recipients or groups:\r\n\r\nThe email address you entered couldn't be found.",
    `--${b}`,
    'Content-Type: message/delivery-status',
    '',
    `Reporting-MTA: dns;${o.reportingMta ?? 'mw2pr00mb0001.namprd00.prod.outlook.com'}`,
    'Received-From-MTA: dns;mw2pr00mb0002.namprd00.prod.outlook.com',
    '',
    perRecipient,
    '',
    `--${b}`,
    o.returned === 'headers' ? 'Content-Type: text/rfc822-headers' : 'Content-Type: message/rfc822',
    '',
    returnedHead,
    '',
    ...(o.returned === 'headers' ? [] : ['The original body.']),
    `--${b}--`,
    ''
  ]
  return Buffer.from(lines.join('\r\n'), 'latin1')
}
