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
        '**Suppress after**: hard bounces within 7 days that stop mail to an address (default 2, 1–10).',
        'The server variable `INBOUND_MAIL=on|off` wins over the stored switch (on a Hub shared deployment, `off` turns every app off and `on` leaves each app’s switch to decide).'
      ]
    },
    { type: 'h2', id: 'inbound-mail-replies', text: 'Replies into the app' },
    {
      type: 'p',
      text: 'Every email the app sends carries its own Message-ID, stored on the mail-log row. A reply names it (In-Reply-To / References), so the reply is matched to the exact email — and from it to the record or chat room — never by subject.'
    },
    {
      type: 'ul',
      items: [
        'The sender must be a person with an active account whose email is the From address, must have been a To/Cc recipient of that email, and the message must prove it came from them: Exchange marked it as sent inside the organisation, or a trusted Authentication-Results header shows a DMARC pass for the From domain.',
        'The text is the new part of the reply only (Outlook’s quoted header block, “-----Original Message-----”, “On … wrote:” and trailing `>` lines are cut), at most 10,000 characters. An empty reply is refused.',
        'It is posted through the normal paths AS that person: a comment needs them to see the record (the same User Scopes and row rules as on screen); a chat message needs them to be able to post in that room. Anything refused is recorded with the reason and a 500-character preview for administrators — nothing is posted.',
        'Posted comments and messages carry a small mail icon: **Sent by email**.',
        'Files attached to the reply are not added; the posted text says how many were left out.',
        'Replies to emails an extension sent (Message-ID `nvr.ext.…`, for example a vendor bid) are left to that extension: EFP files vendor replies on the bid itself. Extensions can ask `ctx.mailboxes.coreTakesReply(message)` whether core will post a message, and skip it when it will.'
      ]
    },
    { type: 'h2', id: 'inbound-mail-bounces', text: 'Bounces, delays and out-of-office' },
    {
      type: 'table',
      head: ['What came back', 'On the email (mail log)', 'On the address'],
      rows: [
        [
          'Hard bounce (proven, see below)',
          'Bounced, with the server’s reason',
          'Marked bad; after the set number within 7 days, suppressed — the app stops mailing it'
        ],
        ['Delivery delayed', 'Delayed', 'Unchanged'],
        ['Out-of-office / automatic reply', 'Auto-reply', 'Unchanged'],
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
        'It came from a mail server: either Microsoft Exchange inside the organisation (marked internal, sent by the system sender — the empty sender, or mailer-daemon / postmaster / MicrosoftExchange… at our own domain — and carrying Exchange’s non-delivery marks), or the postmaster of a RECIPIENT’s domain with a trusted SPF or DMARC pass for that same domain. Our own domain never counts on the second path.',
        'When the server lists relays in `INBOUND_MAIL_REPORTING_MTAS`, the report’s Reporting-MTA must be one of them.'
      ]
    },
    {
      type: 'note',
      text: 'Authentication-Results is trusted only from the TOPMOST header and only when its authserv-id is on `INBOUND_MAIL_AUTHSERV_IDS` (default `mx.microsoft.com`, what Exchange Online writes). A header added by the sender — above or below Exchange’s — is ignored. Add `exchange-online` to the list to also accept Exchange’s id-less form (exactly one compauth result plus the AuthAs header).'
    },
    { type: 'h2', id: 'inbound-mail-page', text: 'The Inbound page' },
    {
      type: 'p',
      text: '**Delivery → Inbound** (administrators): counts by kind and action over 24 hours / 7 days / 30 days, the message list with filters (kind, action, refused only, search by sender or subject) — each row says what was done and links to the record or room — bad and suppressed addresses with Clear, and the settings. Messages are kept 30 days; only refused replies keep a short preview, never whole bodies.'
    },
    { type: 'h2', id: 'inbound-mail-endpoints', text: 'Endpoints' },
    {
      type: 'pre',
      code: `GET   /api/inbound-mail/summary?days=7        # counts by kind / action, bad + suppressed addresses, last message
GET   /api/inbound-mail/messages              # ?kind=&action=&q=&before=&limit= (≤ 200) → { data, next }
GET   /api/inbound-mail/addresses?status=bad|suppressed
POST  /api/inbound-mail/addresses/clear       # { address }
GET   /api/inbound-mail/settings
PATCH /api/inbound-mail/settings              # { enabled?, mode?, mailbox?, post_replies?, claim_unmatched?, suppress_after? }`
    },
    {
      type: 'note',
      text: 'Administrators only. Tables (migration 608): `nivaro_mail_inbound` (one row per message acted on or recorded), `nivaro_mail_address_status` (per address), and `message_id` / `delivery_status` / `delivery_detail` / `delivery_at` on `nivaro_mail_log`. A database behind 608 keeps sending mail; inbound mail does nothing there.'
    }
  ]
}
