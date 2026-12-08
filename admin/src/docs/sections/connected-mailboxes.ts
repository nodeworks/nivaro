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
          'No sign-in: Nivaro uses an app registration’s own token (client credentials). Recommended: a SEPARATE registration that holds only Mail.Read (`MAILBOX_APP_CLIENT_ID` + `MAILBOX_APP_CLIENT_SECRET`, same Entra tenant); with them unset it is the sign-in registration directory lookups use.',
          'The application permission **Mail.Read** with admin consent, AND the address on the app-permission list (see below).'
        ]
      ]
    },
    {
      type: 'warn',
      text: 'Application Mail.Read lets the app read EVERY mailbox in the Microsoft tenant, not just this one, unless an Exchange application access policy (or RBAC for Applications in Exchange Online) limits it. Set such a policy so the app can open only the mailboxes it needs. Nivaro adds its own limit: app mode reads only the addresses on the app-permission list (below). An empty list = app mode is refused, and an address taken off the list stops being read at the next run. App mode is refused on a Hub shared deployment (one app’s permission would read mail for every app on it).'
    },
    { type: 'h2', id: 'connected-mailboxes-allowlist', text: 'The app-permission list' },
    {
      type: 'p',
      text: 'Which mailboxes the app’s own permission may read is ONE list, decided in this order: the server’s `MAILBOX_APP_ALLOWLIST` (comma list; `MAILBOX_APP_ALLOWLIST_FILE` works too) whenever it is set; else the list an administrator keeps in **Settings → Microsoft → Connected mailboxes → Mailboxes the app’s permission may read**; else nothing (app mode off). While the server setting is in use the card shows its list read-only with “Set by the server (MAILBOX_APP_ALLOWLIST)”, and a save is refused (409 ENV_OWNS_ALLOWLIST); the app’s own list is kept and applies again once the server setting is removed. Only the server setting’s valid entries count and the card names the others; a server setting that is set but names no valid mailbox turns app permission OFF (the app’s own list is not used) — fix the server setting.'
    },
    {
      type: 'ul',
      items: [
        'One mailbox address per entry: no wildcards, no lists, at most 254 characters, at most 20 entries; addresses are stored lower-case and duplicates are folded.',
        'Kept per environment, in this instance’s own settings (`mailboxes` key of `nivaro_settings_overrides`): it is never copied by a promotion, an environment refresh keeps the target’s own list, and a restore point, a config file apply or a Hub move never adds, changes or removes it (restore points do not hold it). Only the save on this card changes it.',
        'Only an administrator signed in as themselves in the browser may change it — never View-as, a run-as or named API key, a static token, a phone, a connected app or an MCP tool call (403 OWN_SESSION_ONLY). Two saves at once: the second is refused (409 ALLOWLIST_STALE) and nothing is lost. This is a guard on the screen, not a hard boundary: an administrator key that can run SQL could still write the row. Where you need a hard limit, set `MAILBOX_APP_ALLOWLIST` on the server.',
        'Adding a mailbox widens what the app reads, so every change is written to the activity log (the list before and after, action `mailbox-allowlist`) and every administrator is notified (up to 500).',
        'Removing a mailbox that is read with the app’s permission stops it at its next read on every server; the card says so before you save and shows “Not read” on that mailbox’s row. Switch it to a signed-in account, or list it again, to read it.',
        'Not available on a Hub shared deployment or in Nivaro Cloud. The tenant-wide check below and the readiness check use the same list.'
      ]
    },
    {
      type: 'p',
      text: 'The card and the readiness check `mailbox-read` find out how far the app’s permission actually reaches: they open ONE mailbox that is not on the list (`MAILBOX_APP_PROBE_ADDRESS` first, else an active person of the app at the list’s domain — the inbox folder id only, never a message). If it opens, both warn: “This app can read every mailbox in the organisation. Ask your Exchange admins to limit it to the listed mailboxes.” A 403 means an Exchange application access policy limits it. Checked at most every 10 minutes.'
    },
    {
      type: 'ul',
      items: [
        'The card reads the app token once (and again on **Check again**) and says whether the app registration has **Mail.Read** as an application permission, and which mode each mailbox uses. With it granted, **Add a mailbox** reads a listed address in app mode with no sign-in.',
        'Switch a mailbox between the two modes on its row at any time. The read position (the Graph delta link), the date reading starts from and the list of messages already handed over are kept, so nothing is skipped or repeated.',
        '**Check access** reads the mailbox’s inbox once (a single GET) in the chosen mode and shows Microsoft’s exact answer — for example `403 ErrorAccessDenied`, which in app mode means the app has no Mail.Read application permission for that mailbox.',
        'A delegated sign-in that cannot read the mailbox is refused at connect time and nothing is stored; the reason comes back on the Settings page.',
        'Messages received before a mailbox was first connected are never handed over.',
        '**Connect with Microsoft…** asks you to confirm the mailbox first, then opens the Microsoft sign-in. The sign-in is started by a request from this app’s own page (its origin is checked), and it is completed only for the administrator who started it, while still an administrator.',
        'While no extension listens, the sign-in is still renewed (so a broken connection still shows) but the inbox is not read: messages wait in the mailbox.',
        'Off in Nivaro Cloud.'
      ]
    },
    { type: 'h2', id: 'connected-mailboxes-health', text: 'When a mailbox cannot be read' },
    {
      type: 'p',
      text: 'When a listening extension fails on a message (an error or a 2-minute hang), the message is not counted as handed over: the next runs fetch it again by its Graph id and give it to the extensions that failed, up to 5 attempts in all; after that it is marked failed, shown as “N messages could not be handed over” (per extension) on the mailbox row, and the readiness check warns. The message itself stays in the mailbox. A failed read is stored on the mailbox and shown on its row. Administrators get one notification per failure streak (not one every five minutes); the next good read ends the streak. The readiness check **Connected mailboxes are being read** (`mailbox-read`) warns while a mailbox has an error, or has not been read for 30 minutes while an extension listens. A delegated sign-in is tied to the person who connected it: company sign-in policy, a password change or leaving the company can end it — connect it again from the row (**Reconnect…**), or switch the mailbox to the app permission.'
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
        '`attachments()` leaves out inline images, attached Outlook items, any file over 25 MB and whatever would take one message’s files past 50 MB in all. Call `attachments()` and `mime()` inside the handler — they fetch through Microsoft Graph when called.',
        '`ctx.mailboxes.coreTakesReply(m)` answers true when core [inbound mail](#inbound-mail) will post this message itself (a person’s reply to a core email while inbound mail is live and posting replies from this mailbox); an extension that also handles replies skips those. Replies to emails an extension sent (Message-ID `nvr.ext.…`) are always left to the extension.',
        "A listener returns nothing (it took the message) or `'skipped'` (not its message: another mailbox, a message it does not handle, switched off). A listener that throws, rejects or runs past 2 minutes is logged (a trimmed message only, never the error object) and FAILED; the other listeners and the next messages still run.",
        'Each listener’s answer is kept per message. A message is handed over only when no listener failed on it; otherwise later runs hand it again to the failed listeners only (5 attempts in all) — a listener that took it or skipped it is never called again for it. A listener must still be safe to call again for a message it failed on.'
      ]
    },
    { type: 'h2', id: 'connected-mailboxes-endpoints', text: 'Endpoints' },
    {
      type: 'pre',
      code: `GET   /api/mailboxes                 # status + every mailbox (never the stored sign-in); app_allowlist = the list in use, app_allowlist_state = where it comes from; app_mail_read = the app token's Mail.Read role (?fresh=1 checks again)
POST  /api/mailboxes/connect         # { mailbox, returnTo? } → { url } of the Microsoft sign-in (PKCE); Origin must be this app's
POST  /api/mailboxes                 # { mailbox, auth_mode: "app" } → { connection, check } (403 MAILBOX_NOT_ALLOWED off the allowlist)
POST  /api/mailboxes/check           # { mailbox, auth_mode: "connected" | "app" } → { ok, detail, graph_status, graph_code }
PATCH /api/mailboxes/:id             # { enabled?, auth_mode? }
POST  /api/mailboxes/:id/disconnect  # forget the sign-in, read position and handed-over list
PUT   /api/mailboxes/app-allowlist   # { app_allowlist: [addresses], base?: [the list you started from] } → { state, added, removed, stops_reading }
                                     # 400 ALLOWLIST_INVALID (+ invalid[]) / ALLOWLIST_TOO_LONG, 409 ENV_OWNS_ALLOWLIST / APP_MODE_UNAVAILABLE / ALLOWLIST_STALE`
    },
    {
      type: 'note',
      text: 'Administrators only, and only signed in as themselves in the browser: View-as, API keys, static tokens, connected apps and MCP tool calls are refused (403 OWN_SESSION_ONLY). The delegated sign-in returns through the same /api/auth/callback address Microsoft sign-in already uses, so no new redirect URI is needed on the app registration.'
    }
  ]
}
