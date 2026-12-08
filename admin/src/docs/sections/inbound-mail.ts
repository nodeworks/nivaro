import type { DocSection } from '../types.js'

export const inboundMailDocs: DocSection = {
  id: 'inbound-mail',
  label: 'Inbound Mail',
  content: [
    { type: 'h1', id: 'inbound-mail', text: 'Inbound Mail' },
    {
      type: 'p',
      text: 'Inbound mail turns what comes back to the app’s emails into something useful. A person’s **reply** to a record email becomes a comment on that record, posted as that person; a reply to a chat email becomes a message in that room. **Bounces** and **delays** are recorded on the email they answer and on the address, and an address that keeps bouncing is no longer mailed. **Out-of-office replies** are recorded on the email only. Inbound mail reads nothing itself: it listens on a [connected mailbox](#connected-mailboxes) — the sender mailbox, where replies, bounces and out-of-office answers land. It is off by default and never on in Nivaro Cloud.'
    },
    { type: 'h2', id: 'inbound-mail-setup', text: 'Turning it on' },
    {
      type: 'ul',
      items: [
        'Connect the sender mailbox first: **Settings → Microsoft → Connected mailboxes** (signed-in account or app permission).',
        'Then **Delivery → Inbound → Settings**: switch it on and pick the mode. **Dry run** (the default) reads and classifies every message and records what it **would** do (`would_comment`, `would_bounce`, …) — nothing is posted, no address changes. **Live** acts.',
        '**Mailbox**: which connected mailbox it acts on; empty = the address mail is sent from.',
        '**Post replies**: off = bounces and out-of-office replies only.',
        '**Record messages that match none of our emails**: turn on in ONE environment only (the one that owns the mailbox, usually production). Development, staging and production may read the same mailbox; each acts only on replies to its OWN emails, which it recognises by the Message-ID it sent.',
        '**Suppress after**: hard bounces within 7 days that stop mail to an address (default 2, 2–10). They must come from at least two DIFFERENT emails: one email bouncing, however many reports it gets, never stops mail.',
        'The server variable `INBOUND_MAIL=on|off` wins over the stored switch (on a Hub shared deployment, `off` turns every app off and `on` leaves each app’s switch to decide).'
      ]
    },
    { type: 'h2', id: 'inbound-mail-replies', text: 'Replies into the app' },
    {
      type: 'p',
      text: 'Every email the app sends carries its own Message-ID, recorded beside its mail-log row (in `nivaro_mail_sends`; the mail log itself is never changed). A reply names it (In-Reply-To / References), so the reply is matched to the exact email — and from it to the record or chat room — never by subject.'
    },
    {
      type: 'ul',
      items: [
        'The sender must be a person with an active account whose email is the From address, must have been a To/Cc recipient of that email (in test mode: of the ORIGINAL recipients, never the test inbox), and the message must prove it came from them: the TOPMOST, trusted Authentication-Results header says `dmarc=pass` with `header.from` = the From domain, compauth is not `fail`, and Microsoft Graph’s sender is the From address. Exchange’s “internal” stamp (AuthAs Internal) is never proof on its own: a dry run of a real mailbox found it on every message. A colleague whose domain does not pass DMARC is refused (recorded, not posted).',
        'The text is the new part of the reply only (Outlook’s quoted header block, “-----Original Message-----”, “On … wrote:” and trailing `>` lines are cut), at most 10,000 characters. An empty reply is refused.',
        'It is posted through the normal paths AS that person: a comment needs them to see the record (the same User Scopes and row rules as on screen); a chat message needs them to be able to post in that room. Anything refused is recorded with the reason — nothing is posted. A proven sender’s refused reply to a record email keeps a 500-character preview for 7 days, which administrators open one at a time (**Show what they wrote**; every read is in the activity log). Chat emails and unproven mail never keep one.',
        'Posting is safe to repeat: the comment carries the email’s key and the chat message its client id (both from the Message-ID), so a retry after a partial failure finds the first post instead of posting twice.',
        'During maintenance mode nothing is posted; the message is tried again after it.',
        'Posted comments and messages carry a small mail icon: **Sent by email**.',
        'Files attached to the reply are not added; the posted text says how many were left out.',
        'Replies to emails an extension sent (Message-ID `nvr.ext.…`, for example a vendor bid) are left to that extension: EFP files vendor replies on the bid itself. Extensions can ask `ctx.mailboxes.coreTakesReply(message)` whether core will post a message, and skip it when it will.'
      ]
    },
    {
      type: 'warn',
      text: 'DMARC proves the DOMAIN, not the mailbox. Anyone who can send from a domain (any person at a vendor, or anyone at our own company) can send mail that passes DMARC with a colleague’s address at that same domain in From. The other checks (an active account with that exact email, a To/Cc recipient of the email being answered, Microsoft Graph’s sender) narrow it, but a reply is only as trustworthy as the sending domain’s own mail system. Treat a posted reply like a message from that organisation, not a signed statement from that person.'
    },
    { type: 'h2', id: 'inbound-mail-bounces', text: 'Bounces, delays and out-of-office' },
    {
      type: 'table',
      head: ['What came back', 'On the email (mail log)', 'On the address'],
      rows: [
        [
          'Hard bounce (proven, see below)',
          'Bounced, with a fixed phrase for the status code (the report’s own words are never shown)',
          'Marked bad; after the set number within 7 days, suppressed — the app stops mailing it'
        ],
        ['Delivery delayed', 'Delayed', 'Unchanged'],
        [
          'Out-of-office / automatic reply from a proven sender (the same proof as a reply, and a recipient of that email)',
          'Auto-reply',
          'Unchanged'
        ],
        [
          'Automatic reply whose sender cannot be proven',
          'Unverified report — never read as “arrived”, never replaces Delayed',
          'Unchanged'
        ],
        [
          'A report that cannot be proven',
          'Unverified report (only if the email had no status yet)',
          'Never changed'
        ]
      ]
    },
    {
      type: 'p',
      text: 'A suppressed address is cleared by an administrator (**Delivery → Inbound → Addresses → Clear**, or the **Email bounces** flag on the person’s page) or by the person signing in again (Microsoft, password or SAML) — a sign-in proves the address works. Clearing also lifts the send-time suppression inbound mail made; a suppression from an SMTP refusal at send time is left alone. The mail log shows each email’s delivery chip; the daily operations report counts bounces and unverified reports.'
    },
    { type: 'h3', id: 'inbound-mail-proof', text: 'When a bounce counts' },
    {
      type: 'p',
      text: 'Anyone can send a message that LOOKS like a bounce, so a bounce changes an address only when all of these hold:'
    },
    {
      type: 'ul',
      items: [
        'It is a real delivery report (`multipart/report; report-type=delivery-status`), and the message it returns carries the exact Message-ID of the email it answers. A subject like “Undeliverable:” alone never counts.',
        'Only addresses that were To/Cc recipients of that email count; any other address named in the report is ignored.',
        'It was sent from the envelope null sender (`Return-Path: <>`), on every path. A From without @ is never taken for the null sender.',
        'It came from a mail server: either our own Exchange (a system From — mailer-daemon / postmaster / MicrosoftExchange… — at our own domain with a trusted DMARC pass for it, and Exchange’s non-delivery marks: AuthAs Internal, AuthSource, an Originating message), or the postmaster of a RECIPIENT’s domain with a trusted SPF or DMARC pass for that same domain. Our own domain never counts on the second path.',
        'A recipient domain’s postmaster speaks only for its own domain: only failed recipients at that domain (or under it) count. A report from postmaster@vendor-a naming a vendor-b address or one of our own counts none of them, and an email is marked Bounced only when at least one recipient counted — otherwise the report is recorded as unverified.',
        'The report’s Reporting-MTA must appear in the Received headers our own servers added — always, not only when relays are listed. That chain is read from the top down through Microsoft’s and our own servers and stops at the first hop handed over by anyone else, including another Microsoft 365 tenant (a hop from `outbound.protection.outlook.com`, or into Exchange Online Protection from a server that is not ours), so a sender’s own Microsoft-hosted servers never count as ours. `INBOUND_MAIL_REPORTING_MTAS` only narrows it further: when set, the Reporting-MTA must also be one of those relays (or, for a postmaster report, under the reporting domain).',
        'Each address counts once per email, and an address is suppressed only after bounces on at least two different emails.'
      ]
    },
    {
      type: 'note',
      text: 'Authentication-Results is trusted only from the TOPMOST header and only when its authserv-id is on `INBOUND_MAIL_AUTHSERV_IDS` (default `mx.microsoft.com`, what Exchange Online writes). A header added by the sender — above or below Exchange’s — is ignored. Add `exchange-online` to the list to also accept Exchange’s id-less form (exactly one compauth result plus the AuthAs header).'
    },
    { type: 'h2', id: 'inbound-mail-page', text: 'The Inbound page' },
    {
      type: 'p',
      text: '**Delivery → Inbound** (administrators): counts by kind and action over 24 hours / 7 days / 30 days, the message list with filters (kind, action, refused only, search by sender or subject) — each row says what was done and links to the record or room — bad and suppressed addresses with Clear, and the settings. The list follows the chosen period; the figures are buttons that filter it. Messages are kept 30 days (messages that match none of our emails 7 days); only refused replies keep a short preview, for 7 days, read one at a time and logged — never whole bodies.'
    },
    { type: 'h2', id: 'inbound-mail-endpoints', text: 'Endpoints' },
    {
      type: 'pre',
      code: `GET   /api/inbound-mail/summary?days=7        # counts by kind / action, bad + suppressed addresses, last message
GET   /api/inbound-mail/messages              # ?days=&kind=&action=&q=&before=&limit= (≤ 200) → { data, next }; has_preview, never the words
GET   /api/inbound-mail/messages/:id/preview  # a refused reply's words (≤ 7 days old); logged as inbound-mail-preview-read
GET   /api/inbound-mail/addresses?status=bad|suppressed
POST  /api/inbound-mail/addresses/clear       # { address }
GET   /api/inbound-mail/settings
PATCH /api/inbound-mail/settings              # { enabled?, mode?, mailbox?, post_replies?, claim_unmatched?, suppress_after? }`
    },
    {
      type: 'note',
      text: 'Administrators only. Tables (migration 608, all new — `nivaro_mail_log` is not altered): `nivaro_mail_sends` (one row per send with our Message-ID: recipients, the original recipients in test mode, delivery status; the mail log reads its chips from it), `nivaro_mail_inbound` (one row per message acted on or recorded), `nivaro_mail_address_status` (per address). A database behind 608 keeps sending mail; inbound mail does nothing there.'
    }
  ]
}
