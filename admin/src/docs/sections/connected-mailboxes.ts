import type { DocSection } from '../types.js'

export const connectedMailboxesDocs: DocSection = {
  id: 'connected-mailboxes',
  label: 'Connected Mailboxes',
  content: [
    { type: 'h1', id: 'connected-mailboxes', text: 'Connected Mailboxes' },
    {
      type: 'p',
      text: 'A connected mailbox is a Microsoft 365 inbox Nivaro reads every five minutes. Each new message goes to the extensions that listen for mail (for example, filing a vendor reply onto the record its subject names). Reading is **read-only**: Nivaro never marks a message read, moves it or deletes it, and never sends from the mailbox. Nothing is read until an administrator connects a mailbox in **Settings → Microsoft → Connected mailboxes**.'
    },
    { type: 'h2', id: 'connected-mailboxes-modes', text: 'Two ways to read a mailbox' },
    {
      type: 'table',
      head: ['Mode', 'How it signs in', 'What Microsoft must allow'],
      rows: [
        [
          'Signed-in account (delegated)',
          'An administrator clicks **Connect with Microsoft…** and signs in once in the browser as someone with full access to the mailbox. Nivaro keeps that sign-in (the refresh token, sealed with ENCRYPTION_KEY) and renews it on every read.',
          'The delegated permission **Mail.Read.Shared** (plus offline_access) on the app registration, and full access to the mailbox for the account that signs in.'
        ],
        [
          'App permission (application)',
          'No sign-in: Nivaro uses the app registration’s own token (client credentials), the same registration directory lookups use.',
          'The application permission **Mail.Read** with admin consent. An Exchange application access policy can limit it to this mailbox.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'Switch a mailbox between the two modes on its row at any time. The read position (the Graph delta link), the date reading starts from and the list of messages already handed over are kept, so nothing is skipped or repeated.',
        '**Check access** reads the mailbox’s inbox once (a single GET) in the chosen mode and shows Microsoft’s exact answer — for example `403 ErrorAccessDenied`, which in app mode means the app has no Mail.Read application permission for that mailbox.',
        'A delegated sign-in that cannot read the mailbox is refused at connect time and nothing is stored; the reason comes back on the Settings page.',
        'Messages received before a mailbox was first connected are never handed over.',
        'While no extension listens, the sign-in is still renewed (so a broken connection still shows) but the inbox is not read: messages wait in the mailbox.',
        'Off in Nivaro Cloud.'
      ]
    },
    { type: 'h2', id: 'connected-mailboxes-health', text: 'When a mailbox cannot be read' },
    {
      type: 'p',
      text: 'A failed read is stored on the mailbox and shown on its row. Administrators get one notification per failure streak (not one every five minutes); the next good read ends the streak. The readiness check **Connected mailboxes are being read** (`mailbox-read`) warns while a mailbox has an error, or has not been read for 30 minutes while an extension listens. A delegated sign-in is tied to the person who connected it: company sign-in policy, a password change or leaving the company can end it — connect it again from the row (**Reconnect…**), or switch the mailbox to the app permission.'
    },
    {
      type: 'h2',
      id: 'connected-mailboxes-extensions',
      text: 'For extensions: ctx.mailboxes.onMessage'
    },
    {
      type: 'pre',
      code: `ctx.mailboxes?.onMessage(async (m) => {
  // m.id, m.internetMessageId, m.conversationId, m.mailbox
  // m.subject, m.from {name, address}, m.to[], m.cc[], m.receivedAt (ISO)
  // m.bodyText (plain text, ≤ 1 MB), m.hasAttachments
  const files = await m.attachments() // [{ name, contentType, size, content: Buffer }]
  const eml = await m.mime()          // the whole message as .eml bytes (≤ 35 MB) or null
})`
    },
    {
      type: 'ul',
      items: [
        'Called once per new inbox message of every connected mailbox, inside the scheduled job `mailbox-read`, in the app’s own context.',
        'A message is handed over once: the same Graph message id, or the same internetMessageId under another id (a copy), is never handed over again.',
        '`attachments()` leaves out inline images, attached Outlook items and any file over 25 MB. Call `attachments()` and `mime()` inside the handler — they fetch through Microsoft Graph when called.',
        'A listener that throws, rejects or runs past 2 minutes is logged; the other listeners and the next messages still run.'
      ]
    },
    { type: 'h2', id: 'connected-mailboxes-endpoints', text: 'Endpoints' },
    {
      type: 'pre',
      code: `GET   /api/mailboxes                 # status + every mailbox (never the stored sign-in)
GET   /api/mailboxes/connect         # ?mailbox=&returnTo= → Microsoft sign-in (PKCE), back to Settings
POST  /api/mailboxes                 # { mailbox, auth_mode: "app" } → { connection, check }
POST  /api/mailboxes/check           # { mailbox, auth_mode: "connected" | "app" } → { ok, detail, graph_status, graph_code }
PATCH /api/mailboxes/:id             # { enabled?, auth_mode? }
POST  /api/mailboxes/:id/disconnect  # forget the sign-in, read position and handed-over list`
    },
    {
      type: 'note',
      text: 'Administrators only, and only signed in as themselves in the browser: View-as, API keys, static tokens, connected apps and MCP tool calls are refused (403 OWN_SESSION_ONLY). The delegated sign-in returns through the same /api/auth/callback address Microsoft sign-in already uses, so no new redirect URI is needed on the app registration.'
    }
  ]
}
