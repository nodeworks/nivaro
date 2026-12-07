import type { DocSection } from '../types.js'

export const partnerHostsDocs: DocSection = {
  id: 'partner-hosts',
  label: 'Partner hosts',
  content: [
    { type: 'h1', id: 'partner-hosts', text: 'Partner hosts' },
    {
      type: 'p',
      text: 'A partner host is a second, internet-facing host name for this app (for example a portal domain for outside companies you work with). People from outside the organisation sign in there with their own partner accounts and reach only a short list of routes: sign-in, second factor, password reset, sign-out, "who am I", and the routes an extension serves for its portal. Everything else answers `404 {"error":"Not found"}` on that host. Staff keep using the internal host exactly as before; a partner account never signs in on the internal host, and a staff sign-in never works on the partner host.'
    },
    {
      type: 'note',
      text: 'Partner hosts are self-hosted only. They are refused in Nivaro Cloud and on a Hub shared deployment (the settings are per process, not per app): there the variables are ignored with a boot warning.'
    },
    { type: 'h2', id: 'partner-hosts-env', text: 'Settings' },
    {
      type: 'table',
      head: ['Variable', 'What it does'],
      rows: [
        [
          '`PARTNER_HOSTS`',
          'JSON array of `{ "host", "workspace", "routes", "origin" }`. `host` = the partner host name (case, port and a trailing dot ignored). `workspace` = the workspace every request on that host works in (`null` = the default workspace; the `x-workspace` header is never read there). `routes` = path prefixes that answer there, any method (a prefix ending in `/` matches anything under it). `origin` (optional) = the public origin mailed links use, `https://<host>[:port]` and nothing else (default `https://<host>`); an entry whose origin is not that is refused with a boot warning.'
        ],
        [
          '`PARTNER_HOST_PROOF`',
          'A shared secret the edge proxy adds to every request for the partner host as the `x-nivaro-partner-proof` header. Same strength rules as `SESSION_SECRET` (at least 32 characters, at least 8 different ones, not a placeholder; `openssl rand -hex 32`). `PARTNER_HOST_PROOF_FILE` works.'
        ]
      ]
    },
    {
      type: 'pre',
      code: 'PARTNER_HOSTS=[{"host":"portal.example.com","workspace":null,"routes":["/api/portal/"],"origin":"https://portal.example.com"}]\nPARTNER_HOST_PROOF_FILE=/run/secrets/partner_host_proof'
    },
    { type: 'h2', id: 'partner-hosts-edge', text: 'The edge proxy' },
    {
      type: 'p',
      text: "What makes a request a partner request is the proof header, not the host name: a request carrying a valid proof is ALWAYS a partner request (its host only picks which `PARTNER_HOSTS` entry applies; no match = nothing answers), and a proof header that is present but wrong, empty or junk is treated the same strict way. Only a request with no proof header at all is internal. The host comes from the `x-nivaro-partner-host` header the edge sets when the request carries a valid proof (case, port and a trailing dot ignored; empty, unknown or duplicated = no match), otherwise from the request host (`X-Forwarded-Host` when `TRUST_PROXY` trusts the hop). Use the header whenever another proxy sits between the edge and the API: Traefik v3, for one, rewrites `X-Forwarded-Host` from an untrusted hop to the host it received (the API's own name), and the request would then match no partner host. Without a valid proof `x-nivaro-partner-host` is ignored entirely. So the proxy in front of the partner host must:"
    },
    {
      type: 'ul',
      items: [
        'SET `x-nivaro-partner-proof` to the secret on every request for the partner host — overwrite, never append, so a value the client sent never survives;',
        'SET `x-nivaro-partner-host` to the partner host name itself — overwrite any copy the client sent, never append or pass it through;',
        "OVERWRITE `Host` and `X-Forwarded-Host` with the partner host name (never pass the client's through);",
        "never forward the partner host's traffic to the internal host name, and never add the proof on the internal host;",
        'serve the partner site over HTTPS only (sign-in cookies are host-only and Secure).'
      ]
    },
    {
      type: 'warn',
      text: 'The proof header and `x-nivaro-partner-host` are removed from the request as soon as they are judged, so logs, traces, replays and handlers never see them. Rotate the proof like any other secret: change it on the proxy and in the app together.'
    },
    { type: 'h2', id: 'partner-hosts-routes', text: 'What answers on a partner host' },
    {
      type: 'table',
      head: ['Route', 'Purpose'],
      rows: [
        ['`POST /api/auth/login/password`', 'Email + password sign-in'],
        ['`POST /api/auth/totp`', 'Finish a sign-in with an authenticator code'],
        ['`POST /api/auth/email-code/send` · `/verify`', 'The emailed 6-digit code (below)'],
        [
          '`POST /api/two-factor/setup` · `/verify`, `GET /api/two-factor/status`',
          'Set up an authenticator (never `/disable`: the second factor is mandatory there)'
        ],
        ['`POST /api/auth/password-reset/request` · `/complete`', 'Forgotten password (below)'],
        ['`POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/version`', 'Sign-out, identity'],
        [
          "Each host's `routes` + routes an extension allows",
          'The portal itself (`ctx.partnerHosts.allowRoutes`)'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Never on a partner host, listed or not: sockets (`/socket.io`), GraphQL (`/api/graphql*`), the admin app, `/api/files`, and any `Authorization` header (static tokens, API keys, View-as, phone and OAuth tokens are all refused there: only a browser session made on that host works).'
    },
    { type: 'h2', id: 'partner-hosts-accounts', text: 'Partner accounts and sessions' },
    {
      type: 'p',
      text: 'Core keeps no table for partner accounts: an extension says which people are partner accounts and in what state (`ctx.partnerHosts.registerAccountCheck`). They are ordinary `nivaro_users` rows with a password.'
    },
    {
      type: 'table',
      head: ['State', 'Means'],
      rows: [
        ['`active`', 'Signs in on a partner host, with a second factor'],
        [
          '`pending`',
          "Signs in only to finish setting up, inside its setup window (the check's `setupUntil`, else 24 hours from the account's creation)"
        ],
        ['`disabled`', 'Refused everywhere; sessions end'],
        ['`null`', 'Not a partner account (staff)']
      ]
    },
    {
      type: 'ul',
      items: [
        'A session made on a partner host is used only on that host. The same cookie on the internal host or another partner host is refused (and kept, so a copied cookie cannot be used to end it).',
        'A partner account is refused on every internal path, whatever signed it in: sessions, every kind of token, sockets, GraphQL over WebSocket and the event streams.',
        'Put partner accounts in a role with app access OFF. On its partner host an `active` or `pending` partner account is admitted whatever its role says about app access; everywhere else the role keeps it out too (a second lock beside the partner rule). No partner account ever gets `SIGN_IN_DISABLED` on its own host.',
        'A setup-only session asks the account check fresh on every request (they are few), so it turns into a full session on the very next request after the account becomes `active` — on every replica.',
        'A full partner session cannot set up an authenticator (`POST /api/two-factor/setup` and `/verify` answer `403 PARTNER_FACTOR_LOCKED`): changing the second factor there is for the people who manage partner accounts (a reset). A setup-only session may. The one self-service path is `POST /api/partner/me/authenticator` and `/confirm` (core partner workspaces): a signed-in member re-enters their password and adds an authenticator app, which switches emailed codes off and signs their other sessions out.',
        '`GET /api/auth/me` on a partner host answers only `{ id, email, first_name, last_name, totp_enabled }` (plus `partner_setup: true` for a setup-only session) — nothing about roles, permissions or the internal app.',
        'Partner accounts are never offered as people: the people directory and every person picker (mentions, assignees, owners, chat), the People results of global search (Cmd+K `@name` and the People tab of the search page, for administrators too), announcement audiences (mail and SMS, whatever the audience) and required help videos leave them out (`registerAccountLister`). The Users page (with suspended accounts shown) and a generic `/items/nivaro_users` read by an administrator can still list them. A single notification to one person is not filtered. If the lister fails or is slow, every list uses the last list read. With none read yet, pickers, the directory and search skip the filter for that call (one warning in the log) and the lister is left alone for a short while, so they never fail because of it. Announcements do not: with no good list they refuse to send with 503 `PARTNER_LIST_UNAVAILABLE` ("Announcements are paused for a moment — try again shortly") and send nothing, because mail or SMS would reach the partner account.',
        'The second factor is mandatory: an authenticator (core TOTP) or an emailed code (an extension says so through `registerSecondFactor`). An account without one gets a setup-only session that reaches only the second-factor routes (and `<prefix>/setup/` routes of the portal); once the factor is proved by that same session and the account is `active`, the session is upgraded on a new session id.',
        'If the account check fails (database down, timeout of 2 seconds) the request is refused with `PARTNER_ACCOUNT_UNKNOWN` and the session is kept; on internal paths a verdict under 5 minutes old still stands, so a short blip signs no staff out. An open event stream whose check has no verdict ends with the reason `account_check_failed`.',
        'Sign-in limits on a partner host fail CLOSED: when Redis cannot be read, the password, authenticator and emailed-code steps (and sending a code) answer `503 SIGN_IN_UNAVAILABLE` with `Retry-After`. The internal host keeps failing open, so staff are unaffected by a Redis outage.'
      ]
    },
    { type: 'h2', id: 'partner-hosts-email-code', text: 'Emailed sign-in code' },
    {
      type: 'p',
      text: 'When the password step answers `{ "ok": true, "email_code_required": true }`, the client asks for a code and then checks it. The same two routes let a setup-only session set up email as its second factor.'
    },
    {
      type: 'table',
      head: ['Route', 'Body', 'Answers'],
      rows: [
        [
          '`POST /api/auth/email-code/send`',
          '—',
          '`200 { ok, expires_in }`; `429 CODE_SEND_LIMIT` (+ `Retry-After`); `400 NO_PENDING` when no sign-in waits for a code; `400 NOT_IN_SETUP` for a full session'
        ],
        [
          '`POST /api/auth/email-code/verify`',
          '`{ "code": "123456" }`',
          'Sign-in: `200 { ok, returnTo: "/" }` (signed in on this host). Setup: `200 { ok }` (this session proved the factor). `401 CODE_WRONG`; `401 CODE_RESTART` after 5 wrong codes; `400 NO_CODE` when the code expired'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        "Six digits, valid 10 minutes, works once; 5 tries per code; at most 3 codes per account in 15 minutes (whatever the session; a send that fails does not count); the authenticator's per-account and per-address limits apply too.",
        "A sign-in waiting for its code (emailed or authenticator) lapses 15 minutes after the password step, and at once when the account's password changes (a reset): sign in again.",
        'Kept in Redis only as an HMAC, keyed by the session; never logged. The mail goes through the normal mail service (test mode and the catch inbox apply); the mail log keeps a copy with the code masked, which can never be resent from the log (`RESEND_LOSES_PARTS`).',
        'Test mode: the copy a catch inbox (Mailpit, `MAIL_CATCH_HOST`) or a test recipient receives carries the REAL code — treat that inbox as sensitive.',
        'A sign-in waiting for an authenticator code never gets an emailed code: email is a factor of its own, not a fallback.'
      ]
    },
    { type: 'h2', id: 'partner-hosts-reset', text: 'Forgotten password' },
    {
      type: 'table',
      head: ['Route', 'Body', 'Answers'],
      rows: [
        [
          '`POST /api/auth/password-reset/request`',
          '`{ "email" }`',
          'Always `202` with the same words, whoever the email belongs to'
        ],
        [
          '`POST /api/auth/password-reset/complete`',
          '`{ "token", "password" }`',
          '`204`; `400 PASSWORD_TOO_SHORT` (under 12 characters, the link is not used up); `400 RESET_LINK_INVALID`'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        "A link is mailed only to an `active` or `pending` partner account — never to staff or a disabled account. It reads `<origin>/reset#token=…` — the entry's configured `origin`, else `https://<partner host>`; nothing in it ever comes from the request (Host, X-Forwarded-Host, port), so a client cannot point a mailed link elsewhere. The portal must serve its reset page at `/reset` and read the token from the fragment — that path is the contract. The token is in the fragment, so browsers never send it to a server or in a Referer.",
        'Valid 30 minutes, works once, only on the host it was sent for. An account holds at most the 2 newest live links (a third request drops the oldest, so someone else asking for links cannot kill the one the owner just got); a completed reset drops them all. Kept in Redis only as its SHA-256; the request limits (3 per email, 20 per address in 15 minutes) key on an HMAC of the email / address, never the value.',
        'The mail log masks the token and refuses to resend that mail; the test-mode catch or test-recipient copy carries the REAL link.',
        "Setting the password ends every session and phone of that person, and lifts that host's sign-in lockout for the account."
      ]
    },
    { type: 'h2', id: 'partner-hosts-extensions', text: 'Extension hooks' },
    {
      type: 'table',
      head: ['`ctx.partnerHosts.…`', 'What it does'],
      rows: [
        ['`allowRoutes(prefixes)`', 'Path prefixes the extension serves on every partner host'],
        [
          '`registerAccountCheck(fn)`',
          '`(userId) => state | { state, setupUntil } | null` — which users are partner accounts (cached about 30 s; 2 s per call)'
        ],
        [
          '`registerSecondFactor(fn)`',
          "Answer `'email'` when the account set up the emailed code (core TOTP always counts)"
        ],
        [
          '`setPassword(userId, password, { keepSession? })`',
          "Set a partner account's password (12+ characters); ends its other sessions"
        ],
        [
          '`registerAccountLister(fn)`',
          "`() => userIds` — every partner account's id, so bulk people lists leave them out (read about every 30 s; a failing lister keeps the last list and is not asked again for about 15 s; with none read yet pickers and search skip the filter for that call and a warning is logged, while announcements refuse to send with 503 `PARTNER_LIST_UNAVAILABLE`)"
        ],
        [
          '`startSetupSession(req, userId)`',
          'Open a setup-only session on this partner-host request for a partner account that just proved who it is another way (an accepted invitation whose password was set with `setPassword`), so it goes straight to choosing a second factor. Refused (`NOT_ON_PARTNER_HOST`, `NOT_A_PARTNER_ACCOUNT`, `PARTNER_CHECK_FAILED`, `PARTNER_SETUP_CLOSED`) unless the account waits for its set-up'
        ],
        ['`accountChanged(userId)`', 'Forget the cached check (a disable applies at once)'],
        ['`endSessions(userId)`', 'End every session and phone of a partner account'],
        [
          '`sendFile(reply, fileId, { filename? })`',
          'Stream a stored file as an attachment with the core serving safety. No reader check — judge access first. A help-video file or a missing one answers 404. Use `compress: false` on the route.'
        ],
        [
          '`storeFile({ buffer, filename, mime?, maxBytes? }, userId)`',
          'Store an upload through the core files service (type from name and bytes, content check, size limit) with that partner account as the uploader → `{ id, name, size }`'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Partner accounts never reach `/api/files`, the item routes or GraphQL: a portal reads and writes through its own routes, which decide what a partner may see and change.'
    }
  ]
}
