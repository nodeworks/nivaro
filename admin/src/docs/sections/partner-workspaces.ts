import type { DocSection } from '../types.js'

/** Partner workspaces: outside organisations working on shared records on a host of their own. */
export const partnerWorkspacesGuide: DocSection = {
  id: 'partner-workspaces',
  label: 'Partner workspaces',
  audience: 'admin',
  content: [
    { type: 'h1', id: 'partner-workspaces', text: 'Partner workspaces' },
    {
      type: 'p',
      text: 'A partner workspace lets an outside organisation (a supplier, a client, a contractor) work on your instance without custom code. Its people sign in on a host of their own, see only the records you have shared with their organisation, fill in forms, update those records, upload files, comment, and get notifications. Nivaro ships the safe API and the SDK; the front end is yours (any web app that talks to `/api/partner/*`). Everything is configured in the admin, with no code.'
    },
    { type: 'h2', id: 'partner-workspaces-model', text: 'The model' },
    {
      type: 'ul',
      items: [
        '**Partner workspace**: one per kind of partner (for example one for every supplier). It is the surface: its hosts, the collections and fields partners may use, branding, and the second-factor rule. It is a workspace with kind "partner"; it is never the default workspace and nobody selects it with `x-workspace` or a personal setting. It is reached only through its host.',
        '**Organisation**: one per outside company, and the wall. Each organisation links to one row of the workspace’s organisation collection (an ordinary collection you already have, such as `suppliers`). Records are shared with organisations, never with individual people.',
        '**Member**: a person in exactly one organisation. A person in two organisations needs two accounts. Members sign in with a password of at least 12 characters and a mandatory second factor (authenticator app, or an emailed code unless the workspace requires the app only). A new member is `pending` and becomes `active` the first time they prove their second factor (an authenticator app code or an emailed code); until then they reach no data.',
        '**Field view**: per collection, the fields partners may read, write, filter and sort on, whether they may create rows, and the pipeline moves they may run. Anything not configured is unreadable. `*` is never accepted.',
        '**Share**: "this organisation may read, reply to or edit this record". Read < reply < edit.'
      ]
    },
    { type: 'h2', id: 'partner-workspaces-setup', text: 'Configure a partner workspace' },
    {
      type: 'p',
      text: 'Workspaces page → New partner workspace. Its configuration page has these tabs, in this order. The admin calls organisations "companies", the host the "web address" and its proof the "security key"; the API and this guide keep the technical names. Settings most people never change sit under an Advanced fold whose one-line summary says what they are set to.'
    },
    {
      type: 'table',
      head: ['Tab', 'What you set'],
      rows: [
        [
          'Setup',
          'The checklist the page opens on: web address live (active, with its security key unless Nivaro Cloud), partner role set, at least one collection with visible fields and no warnings, at least one active company. Each open step links to the tab that finishes it.'
        ],
        [
          'Web address (hosts)',
          'Add the host names partners use (a new host is `pending` and has no proof yet), create its security key (proof), set it active, disable it. See "Hosts and the edge" below. Host rows belong to one environment and are never promoted between environments (`nivaro_partner_hosts` is skipped by promote, and an environment refresh keeps the target’s own rows).'
        ],
        [
          'What partners see (collections)',
          'Per collection, the visible (readable) fields. Under Advanced: how records reach a company (a sharing field, an owner field plus a parent field for rows a company adds, or shared by hand or automatically), filter and sort fields (by default every visible field), the fields partners can change (writable), may-create, the allowed pipeline steps, and the form layout. All fields must be real columns, not relation aliases; writable and filterable must be inside readable; the sharing, owner and parent fields are never writable. Saving checks everything against live metadata and warns when the partner role’s policy denies a field you made visible or changeable.'
        ],
        [
          'Companies (organisations)',
          'Create a company (name, the record it stands for, email domains), its people and invites; turn a company or a person off or back on; reset a person’s sign-in code (second factor, logged); say who can invite coworkers (organisation admin).'
        ],
        [
          'Who sees what (shares)',
          'Every record a company sees and why: named in a field on the record, added by hand, or added automatically (a flow or an extension; the tooltip names which), with the date and any end date; file shares. Access levels read "Can view", "Can reply" and "Can edit" (read, reply, edit).'
        ],
        ['Activity', 'Everything partners did, per company, with JSON or CSV export.'],
        [
          'Preview',
          'View as a company: the exact answers the partner API would give that organisation, through the same wall and field view. It never impersonates a real partner account.'
        ],
        [
          'Settings',
          'Where companies come from (the organisation collection, an existing user collection), the second sign-in check (`app_or_email` or `app_only`), the partner role, and branding. Under Advanced: the portal app address (front-end origin; https, never this API’s own address) where non-API paths on its hosts are served, also used for links when no web address is live. The partner role must have app access off and must not be an admin role; its policies still apply on top of the field view.'
        ]
      ]
    },
    {
      type: 'note',
      text: 'Fail closed: a missing partner table, a failed configuration read, a host with no workspace, or an account with no active membership is refused on a partner host. Staff on internal hosts are never affected by the partner tables.'
    },
    { type: 'h2', id: 'partner-workspaces-hosts', text: 'Hosts and the edge' },
    {
      type: 'p',
      text: 'A partner host is a second host name for this instance on which only a short list of routes answers: the partner sign-in routes, `GET /api/version`, and `/api/partner/*`. Sockets and GraphQL never answer there. Every other path is a plain 404. The partner host gate runs as an `onRequest` hook on `/api/partner`, before any body is parsed, so a malformed body sent to a partner route on an internal host still answers 404 (never a 400 that would reveal the route exists), and `HEAD /api/partner/events` never opens a stream. Add each host on the Hosts tab: it is created `pending` and stores no proof. Generate the proof with Rotate proof (`POST /api/admin/partner/hosts/:hostId/rotate-proof`); it is shown once and only its SHA-256 is stored. Then configure the proxy with it and set the host `active` (`PATCH` its status).'
    },
    {
      type: 'p',
      text: '**Self-hosted.** Put a reverse proxy in front for the partner host name. For every request it forwards, the proxy must:'
    },
    {
      type: 'ul',
      items: [
        'overwrite `Host`, `X-Forwarded-Host` and `X-Forwarded-For` (never pass the client’s copies),',
        'set `x-nivaro-partner-proof` to the proof for that host (from the admin UI),',
        'set `x-nivaro-partner-host` to the partner host name, overwriting any client copy,',
        'forward only the partner allowlist: `/api/partner/`, `/api/auth/login/password`, `/api/auth/totp`, `/api/auth/email-code`, `/api/auth/password-reset`, `/api/auth/logout`, `/api/auth/me`, `/api/two-factor/setup|verify|status` and `/api/version`; serve or proxy every other path to your front end,',
        'never forward the partner host’s traffic to the internal host name, and never add the proof on the internal host,',
        'serve the partner site over HTTPS only (sign-in cookies are host-only and Secure).'
      ]
    },
    {
      type: 'p',
      text: 'The host the request names comes from the `x-nivaro-partner-host` header the edge sets when the request carries a valid proof (case, port and a trailing dot ignored; empty, unknown or duplicated = no match), otherwise from the request host (`X-Forwarded-Host` when `TRUST_PROXY` trusts the hop). Use the header whenever another proxy sits between the edge and the API: Traefik v3, for one, rewrites `X-Forwarded-Host` from an untrusted hop to the host it received, and the request would then match no partner host. The proof header and `x-nivaro-partner-host` are removed from the request as soon as they are judged, so logs, traces, replays and handlers never see them. Rotate the proof like any other secret: rotate it on the Hosts tab and change it on the proxy together.'
    },
    {
      type: 'p',
      text: 'Core owns the whole `/api/partner/` namespace. An extension cannot register a route there (its registration fails, closed); it uses its own prefix and opens it to partner hosts with `ctx.partnerHosts.allowRoutes`. The edge check that decides whether a request really came from the edge is one shared helper used by the host gate, tenant resolution and sockets.'
    },
    {
      type: 'p',
      text: 'A request carrying a valid proof is always a partner request and never reaches an internal route. A proof header that is present but wrong gets the strictest policy (everything answers 404). Without a proof header a request is internal, whatever its host. In cloud mode a request that did not come from the edge but carries partner headers answers 404, even on paths that need no tenant. The old environment variables `PARTNER_HOSTS` and `PARTNER_HOST_PROOF` are gone: they are ignored, and the API logs one boot warning (“ignored: use Partner workspaces → Hosts”) when either is set. Add the host on the Hosts tab instead; each host carries its own proof.'
    },
    {
      type: 'p',
      text: '**Nivaro Cloud.** The edge is the Cloudflare Worker, and a partner host must be your own domain (for example `suppliers.example.com`). Add it on the Hosts tab and in the control panel. In cloud, Rotate proof is refused (409 `PARTNER_HOST_CLOUD_PROOF`) and an admin cannot set the host active (409 `PARTNER_HOST_CLOUD_ACTIVATION`): the Worker derives the proof itself and the control plane pushes its hash to your tenant, which activates the host. Non-API paths on the host are proxied to the front-end origin set on the workspace, so the browser sees one origin and the session cookie stays first-party and host-only.'
    },
    { type: 'h2', id: 'partner-workspaces-signin', text: 'Signing in on a partner host' },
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
        ['`/api/partner/*`', 'The partner API (below)'],
        [
          'Routes an extension opens with `ctx.partnerHosts.allowRoutes`',
          'The extension’s own portal routes'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Never on a partner host, listed or not: sockets (`/socket.io`), GraphQL (`/api/graphql*`), the admin app, `/api/files`, and any `Authorization` header (static tokens, API keys, View-as, phone and OAuth tokens are all refused there: only a browser session made on that host works).'
    },
    {
      type: 'ul',
      items: [
        'Core keeps the partner accounts: a person is a partner account when they are a member of an organisation of a partner workspace. They are ordinary `nivaro_users` rows with a password and one of the states `active`, `pending` (signs in only to finish setting up), or `disabled` (refused everywhere, sessions end).',
        'A session made on a partner host is used only on that host. The same cookie on the internal host or another partner host is refused (and kept, so a copied cookie cannot be used to end it). A partner account is refused on every internal path, whatever signed it in: sessions, every kind of token, sockets, GraphQL over WebSocket and the event streams.',
        'Put partner accounts in a role with app access OFF. On its partner host an `active` or `pending` partner account is admitted whatever its role says about app access; everywhere else the role keeps it out too.',
        'The second factor is mandatory: an authenticator (TOTP) or, where the workspace allows it, an emailed code. An account without one gets a setup-only session that reaches only the second-factor routes; once the factor is proved by that same session and the account is `active`, the session is upgraded on a new session id. A full partner session cannot change its second factor through `/api/two-factor/*` (`403 PARTNER_FACTOR_LOCKED`); the self-service path is `POST /api/partner/me/authenticator` and `/confirm`.',
        '`GET /api/auth/me` on a partner host answers only `{ id, email, first_name, last_name, totp_enabled }` (plus `partner_setup: true` for a setup-only session): nothing about roles, permissions or the internal app.',
        'Partner accounts are never offered as people: the people directory, every person picker, the People results of global search, announcement audiences (mail and SMS) and required help videos leave them out. If the account list cannot be read, announcements refuse to send with `503 PARTNER_LIST_UNAVAILABLE` rather than reach a partner account; pickers and search skip the filter for that call (one warning in the log).',
        'If the account check fails (database down, timeout of 2 seconds) the request is refused with `PARTNER_ACCOUNT_UNKNOWN` and the session is kept; on internal paths a verdict under 5 minutes old still stands, so a short blip signs no staff out.',
        'Sign-in limits on a partner host fail CLOSED: when Redis cannot be read, the password, authenticator and emailed-code steps answer `503 SIGN_IN_UNAVAILABLE` with `Retry-After`. The internal host keeps failing open.'
      ]
    },
    {
      type: 'p',
      text: '**Emailed code.** When the password step answers `{ "ok": true, "email_code_required": true }`, the client asks `POST /api/auth/email-code/send` (`200 { ok, expires_in }`; `429 CODE_SEND_LIMIT` with `Retry-After`; `400 NO_PENDING`; `400 NOT_IN_SETUP`), then `POST /api/auth/email-code/verify` with `{ "code": "123456" }` (`200 { ok, returnTo }`; `401 CODE_WRONG`; `401 CODE_RESTART` after 5 wrong codes; `400 NO_CODE` when it expired). Six digits, valid 10 minutes, works once, at most 3 codes per account in 15 minutes. A sign-in waiting for its code lapses 15 minutes after the password step, and at once when the password changes. A sign-in waiting for an authenticator code never gets an emailed code. In test mode the catch inbox or test recipient copy carries the REAL code: treat it as sensitive.'
    },
    {
      type: 'p',
      text: '**Forgotten password.** `POST /api/auth/password-reset/request` with `{ "email" }` always answers `202` with the same words. A link is mailed only to an `active` or `pending` partner account, as `<origin>/reset#token=…` (the host’s configured origin, else `https://<partner host>`; nothing in it ever comes from the request). The portal must serve its reset page at `/reset` and read the token from the fragment. `POST /api/auth/password-reset/complete` with `{ "token", "password" }` answers `204`, `400 PASSWORD_TOO_SHORT` (under 12 characters; the link is not used up) or `400 RESET_LINK_INVALID`. A link is valid 30 minutes, works once, and only on the host it was sent for; setting the password ends every session and phone of that person.'
    },
    { type: 'h2', id: 'partner-workspaces-sharing', text: 'Sharing records, three ways' },
    {
      type: 'ul',
      items: [
        '**By field (the main way).** On the Collections tab, pick a sharing field: a many-to-one or many-to-many field pointing at the organisation collection, and what it allows (read, reply or edit). The wall reads the field live in SQL at query time; nothing is copied. Imports, procedures and raw writes that bypass the items service can never leave a removed organisation with access. Removing the organisation from the field removes access at once.',
        '**By hand.** Staff add a share on a record’s Shares tab or the workspace Shares tab: an organisation, read / reply / edit, and an optional end date.',
        '**By code.** The flow operation `partner-share`, or `ctx.partners.share` / `ctx.partners.unshare` in an extension, adds or removes a share with a source reference; it is a `code` share. A new share notifies the organisation unless the extension passes `quiet: true`.'
      ]
    },
    {
      type: 'p',
      text: 'A record is visible to an organisation when the sharing field names it or an unexpired share row exists. Manual and code shares are separate rows, so changing the field never removes a manual or code share. Revoking is removing the organisation from the field or deleting the row; the record is then `NOT_FOUND` for that organisation, with no "closed" stub.'
    },
    {
      type: 'p',
      text: 'Rows an organisation creates (for example a reply to a shared record) use the owner field and parent field: core sets the owner field to the caller’s organisation, and the parent field must name a record shared with that organisation with at least `reply`. Request-body values for those two fields are ignored. An organisation sees only its own rows there, never another organisation’s reply to the same record.'
    },
    { type: 'h2', id: 'partner-workspaces-api', text: 'Partner API reference' },
    {
      type: 'p',
      text: 'All routes live under `/api/partner` and answer only on a partner host (an internal host gets 404). Unless noted, they need a signed-in partner session, and every read and write goes through the items service as that person, inside the wall and the field view. Rate limit: every signed-in partner route (records, me, files, comments, notifications, team, activity, and opening an event stream) shares 300 requests per person per 5 minutes; invite accept has its own limit of 10 per client address per 15 minutes.'
    },
    {
      type: 'table',
      head: ['Method', 'Path', 'Description'],
      rows: [
        [
          'GET',
          '/api/partner/me',
          'The person, their organisation (`id`, `name`) and `is_org_admin`.'
        ],
        [
          'PATCH',
          '/api/partner/me',
          '`first_name`, `last_name`, `phone` only; answers the updated profile.'
        ],
        [
          'GET',
          '/api/partner/workspace',
          'Branding and the collections this person may use: readable / writable / filterable fields, `may_create`, and allowed transitions (id and label only).'
        ],
        [
          'GET',
          '/api/partner/records/:collection',
          'List. `filter` (JSON), `sort`, `fields`, `page` (from 1), `limit` (1 to 100, default 25). Filter, sort and fields only on the field view. Answer `{data, meta:{total, page, limit}}`.'
        ],
        [
          'GET',
          '/api/partner/records/:collection/:id',
          'One record (audited, one entry per person per record per day).'
        ],
        [
          'POST',
          '/api/partner/records/:collection',
          'Create. In this release creating is for organisation-owned child rows only: the view needs an owner field and a parent field, the body must name the parent, the caller needs at least `reply` on that parent, and core sets the owner.'
        ],
        [
          'PATCH',
          '/api/partner/records/:collection/:id',
          'Update writable fields (needs a share of `edit`, or the organisation’s own child row). Plain values only; never moves pipeline state.'
        ],
        [
          'POST',
          '/api/partner/records/:collection/:id/move',
          'Body `{transition, comment?}` where `transition` is an id from `workspace().collections[].transitions[].id`; only transitions on the field view. Answers `{ok, state}` with the state label, never owners, approvers or history.'
        ],
        [
          'GET',
          '/api/partner/records/:collection/:id/form',
          'The layout for the partner role with every field outside the readable list removed server-side, and field rules evaluated server-side for in-view fields. Optional `?viewport=phone|desktop`; any other query key is INVALID. Fields read as locked unless the share is `edit`.'
        ],
        ['GET', '/api/partner/records/:collection/:id/files', 'Files visible on the record.'],
        [
          'POST',
          '/api/partner/records/:collection/:id/files',
          'Multipart upload, 25 MB, content-checked; needs `reply`. The upload is shared with the uploading organisation only.'
        ],
        [
          'GET',
          '/api/partner/files/:id',
          'Download a file the organisation may read (always as an attachment).'
        ],
        [
          'GET',
          '/api/partner/records/:collection/:id/comments',
          'The organisation’s own thread, oldest first. Staff show as "Staff" with `from_partner: false`; the organisation’s own people carry `from_partner: true`. `reply_to` names the comment a reply answers. Internal comments never appear.'
        ],
        [
          'POST',
          '/api/partner/records/:collection/:id/comments',
          '`{text}` (plain text, 10,000 characters); needs `reply`. No mentions are parsed.'
        ],
        [
          'GET',
          '/api/partner/notifications',
          'The person’s partner notifications, newest 50; `?before=<id>` pages to older ones. Each row has `kind` (a core kind such as `share_added`, or one an extension sent) and `link` on the partner host.'
        ],
        [
          'POST',
          '/api/partner/me/authenticator',
          '`{password}`: starts adding an authenticator app for a signed-in member who signs in with emailed codes. The password is checked with the same limits as sign-in; answers `{data:{qr, uri, secret}}`. The pending secret lives 10 minutes, bound to this session. `AUTHENTICATOR_ALREADY_ON` (409), `REAUTH_FAILED` (403), `RATE_LIMITED` (429).'
        ],
        [
          'POST',
          '/api/partner/me/authenticator/confirm',
          '`{token}` from the app: turns the app on, turns emailed codes off, ends the person’s other sessions (this one stays), logs it and mails the person. Five wrong codes drop the pending secret. `AUTHENTICATOR_NOT_STARTED` (409), `CODE_INVALID` (400). `SESSIONS_NOT_ENDED` (409) means the app is ON but other devices could not all be signed out: do not retry confirm, call `/api/partner/me/sessions/end-others`.'
        ],
        [
          'POST',
          '/api/partner/me/sessions/end-others',
          'Signs out every other session of the caller (this one stays). Answers `{data:{ended:true}}`; 5 per 15 minutes per person (`RATE_LIMITED` 429), `BUSY` (503) when it fails: try again.'
        ],
        [
          'POST',
          '/api/partner/notifications/read',
          '`{ids}` (up to 200), own notifications only. Answers `{data:{updated}}`.'
        ],
        [
          'GET',
          '/api/partner/team',
          'Members of the organisation: `{data: [{user_id, email, name, status, is_org_admin}]}`. An organisation admin also gets `invites` beside `data`: the invites made since migration 604 that are not accepted, one per address, as `{email, status: "sent" | "waiting_for_staff", expires_at}`. Each shows only what was answered when it was made and its first expiry, and stays until then whatever happens to it later (a failed mail, a staff approval or revocation), so an address that already has an account looks like any other; never a code, invite id or inviter. Anyone else gets no `invites` key.'
        ],
        [
          'POST',
          '/api/partner/team/invites',
          'Organisation admins only: `{email}`; 10 invites per account per day. Answers `{status: "sent" | "waiting_for_staff"}`; an address on the organisation’s own domains goes straight out, any other waits for staff approval.'
        ],
        [
          'PATCH',
          '/api/partner/team/:userId',
          'Organisation admins only, for a member of their own organisation, exactly one of `{status: "disabled"}` or `{is_org_admin}` per request. Re-enabling a member is staff-only (NOT_ALLOWED). Refused: disabling yourself, removing your own admin flag.'
        ],
        [
          'GET',
          '/api/partner/activity',
          'The organisation’s own activity; `since`, `limit` (up to 200).'
        ],
        [
          'POST',
          '/api/partner/invites/accept',
          'No session needed: `{code, name, password}`; answers `{data:{status:"accepted"}}`. Invite codes are 32 random bytes, stored as SHA-256 only, single use, valid 7 days, and sent in the URL fragment. 10 attempts per client address per 15 minutes.'
        ],
        [
          'GET',
          '/api/partner/events',
          'Server-sent events, one named event per kind (`event: record_changed` and so on; use `addEventListener`, not `onmessage`) with data `{kind, collection?, id?}` only (`record_changed`, `share_added`, `share_removed`, `notification`). Heartbeat every 15 seconds; at most 3 open streams per person.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Sign-in uses the routes already allowed on a partner host (`/api/auth/login/password`, `/api/auth/totp`, `/api/two-factor/*`, `/api/auth/email-code`, `/api/auth/password-reset`, `/api/auth/logout`, `/api/auth/me`). Sessions are bound to the host; a partner session never works on an internal host and an internal session never works on a partner host.'
    },
    { type: 'h3', text: 'Error codes' },
    {
      type: 'p',
      text: 'Every failure is `{ "error": { "code": ..., "message": ... } }` with one of five fixed codes. The message is fixed text: never driver text, a stack, or a field name outside the field view.'
    },
    {
      type: 'table',
      head: ['Code', 'Status', 'Message', 'When'],
      rows: [
        [
          'NOT_FOUND',
          '404',
          'Not found.',
          'The record is missing OR outside the organisation’s wall (the same answer, byte for byte), an unconfigured collection, an unknown path, or a partner route on an internal host.'
        ],
        [
          'NOT_ALLOWED',
          '403',
          'Not allowed.',
          'Visible but not permitted: a transition outside the field view, a write needing `reply` or `edit`, an organisation-admin-only route. Signed out answers HTTP 401 with this code so the front end signs in again.'
        ],
        [
          'INVALID',
          '400',
          'That request is not valid.',
          'A malformed request, a filter or sort on a field outside the filterable list, an unknown field in a write, or any other client error.'
        ],
        ['RATE_LIMITED', '429', 'Too many requests. Try again shortly.', 'A rate limit was hit.'],
        [
          'BUSY',
          '503',
          'Busy. Try again shortly.',
          'A server-side failure. It is logged for staff and never described to the partner.'
        ]
      ]
    },
    { type: 'h2', id: 'partner-workspaces-sdk', text: 'SDK example' },
    {
      type: 'p',
      text: 'The TypeScript SDK has a `partner` client over these routes, so a custom front end does not hand-roll fetches. Run it in the browser on the partner host (same origin, cookie session).'
    },
    {
      type: 'pre',
      code: `import { createNivaro } from '@nivaro/sdk'

const nivaro = createNivaro(window.location.origin)

const me = await nivaro.partner.me()
const { data, meta } = await nivaro.partner.list('requests', {
  filter: { status: { _eq: 'open' } },
  sort: '-date_created',
  limit: 25
})

const record = await nivaro.partner.get('requests', data[0].id)
await nivaro.partner.update('requests', record.id, { reply_notes: 'Confirmed.' })
await nivaro.partner.comment('requests', record.id, 'We can deliver on Friday.')
const transitionId = (await nivaro.partner.workspace()).collections[0].transitions[0].id
await nivaro.partner.move('requests', record.id, transitionId)

// Named SSE events: the client wires addEventListener for each kind for you.
const stream = nivaro.partner.events((e) => {
  if (e.kind === 'record_changed') void nivaro.partner.get(e.collection!, e.id!)
})
// stream.close() when the page unmounts`
    },
    { type: 'h2', id: 'partner-workspaces-extensions', text: 'Extensions on partner workspaces' },
    {
      type: 'p',
      text: 'An extension can serve its own routes on a partner host (a prefix opened with `ctx.partnerHosts.allowRoutes`) on top of the same membership, wall and limits. Every call below fails closed and throws a coded error with `code` and `statusCode`.'
    },
    {
      type: 'ul',
      items: [
        '`ctx.partners.caller(req)`: the partner caller of the request (user, organisation, its linked item, workspace, org admin), judged like the partner API and counted against the same per-person limit. A setup-only session answers `PARTNER_SETUP_INCOMPLETE` (403), anything else that is not a partner caller `NOT_FOUND`, then `RATE_LIMITED` or `BUSY`.',
        '`ctx.partners.visible({ caller, collection, items })`: which of up to 500 records the organisation sees now, with the level (read, reply or edit), in one query.',
        '`ctx.partners.members({ orgItem })`: the people of the organisation linked to a record of the organisation collection.',
        '`ctx.partners.touch({ collection, item, workspace?, orgItem?, minMay? })`: tells the partner event streams that a record changed when the change is not a field the partner sees (a round, an answer or a file kept in another table). It sends one `record_changed` with ids only, reaches every API replica, and is sent only to organisations that see the record at send time at `minMay` (default read) or above. `orgItem` keeps it to one organisation, so an organisation that still holds an older share (for example after the record moved to another organisation) hears nothing. Touches of the same record within about a second are sent as one event. It answers how many organisations see the record now and never throws: a failure is logged and answers 0.',
        '`ctx.partners.ensureOrg`, `invites`, `invite`, `approveInvite`, `revokeInvite`, `setMemberStatus`, `setOrgAdmin`, `resetFactor`: staff management through the same services as the admin pages. The extension checks its own staff permission first; core checks the input, that the target is a partner person, organisation or invitation (`NOT_FOUND` otherwise), and that the acting person is not a partner account.',
        '`ctx.partners.notify({ orgItem, workspace?, userId?, collection?, item?, minMay?, kind, subject, message, path? })`: a partner notification in the extension’s own words (subject up to 200 characters, message stored up to 500), to the organisation’s active people, or one of them, and with `collection`/`item` only to people whose organisation sees that record now. `path` is a link on the partner host (default `/records/<collection>/<item>`). The extension owns the text: it must hold nothing the organisation may not read. Answers how many people were told.',
        '`ctx.partners.comments({ collection, items, orgItem?, workspace? })`: the organisation threads of up to 500 records, each comment with its organisation, author, `fromPartner`, plain text, `replyTo` and times. `ctx.partners.comment({ collection, item, orgItem, text, by, replyTo?, firstReplyOnly?, quiet? })` posts a staff comment into that organisation’s thread (`firstReplyOnly` makes at most one staff reply to a comment, even when two people answer at once); `ctx.partners.editComment({ id, text, by })` edits a staff comment there and keeps its versions. A partner’s own comment fires `ctx.comments.onCreated` with `partnerOrgId` and `partnerOrgItem` set, for every listener: filter on `partnerOrgId` if yours does not handle partner comments. Comment ids and `replyTo` are always lower-case.',
        '`ctx.partners.shareFile({ collection, item, fileId, orgItem, as?, by? })`, `unshareFile({ collection, item, orgItem, fileId? })` and `fileShares({ collection, item, orgItem? })`: file shares made by the extension (`code`, shown to the partner as from staff; `unshareFile` removes only these) or on behalf of a member who uploaded (`partner_upload`).',
        '**Retention.** Partner people are never retention candidates, like machine accounts; staff or their organisation’s admins turn them off. The nightly directory check skips them too.',
        '`ctx.partnerHosts.allowRoutes(prefixes)` opens the extension’s own prefixes on every partner host; `accountChanged(userId)` forgets the cached account verdict (a disable applies at once); `endSessions(userId)` ends every session and phone of a partner account; `sendFile(reply, fileId, { filename? })` streams a stored file as an attachment with the core serving safety (no reader check: judge access first; use `compress: false` on the route); `storeFile({ buffer, filename, mime?, maxBytes? }, userId)` stores an upload through the core files service with that partner account as the uploader.'
      ]
    },
    { type: 'h2', id: 'partner-workspaces-security', text: 'Security model' },
    {
      type: 'ul',
      items: [
        '**One wall, many places.** `services/partner/wall.ts` compiles the wall once: the sharing field names my organisation, OR an unexpired share row exists (or, for child rows, the owner field is my organisation AND the parent is visible). It is applied wherever the items service filters rows (list, read, update, delete, relation expansion), in the access gates, search, sockets and file access. A guard test fails when a read path runs for a partner without it. No admin bypass applies; a partner account can never be an admin.',
        '**Two walls.** The partner API is the only data surface on a partner host and the core gate runs first, so a route nobody listed answers 404 even if a later change forgets the partner check.',
        '**Field view everywhere.** Projection, writes (any other key is refused without naming a field), filters and sort (only filterable fields), relation labels and display templates all use the field view. A link to a record the caller cannot see comes back as nothing: no id and no label. Filters on hidden fields are refused with `INVALID` so they cannot act as value oracles. For the same reason filter and sort are refused on the sharing field and on a link field whose target collection has no field view (the saved configuration is checked too).',
        '**Writes are plain.** A partner write carries plain values only: no nested or relational payloads, and never the sharing, owner or parent field. Partners never upsert, and a partner `PATCH` never moves pipeline state; moving is only `POST .../move` with an `edit` share and a transition on the field view.',
        '**Files.** A file is readable only through a shared record’s file field, a file explicitly shared with partners, or the organisation’s own uploads.',
        '**Disable timing.** Disabling a member or an organisation ends their sessions and event streams at once (a stream closes at the next heartbeat at the latest) and kills pending invites. Shares and history stay.',
        '**Notifications and mail.** A partner account receives only notifications and mail of the `partner` category. Internal notices, and flow mail whose recipients include a partner address, never reach it: those addresses are dropped. If the check for partner addresses fails, the send is retried rather than delivered or dropped silently.',
        '**Audit.** Every partner sign-in, download, write, move, comment, upload, share and team change is an activity row carrying the organisation. Record reads are folded to one row per person per record per day; a list page logs nothing per row. Staff see partner activity on the record timeline and can export it per organisation.'
      ]
    },
    { type: 'h2', id: 'partner-workspaces-staff', text: 'On the staff side' },
    {
      type: 'p',
      text: 'Administrators see **Share with partners…** in the header of a saved record whose collection a partner workspace shows; it opens a panel to choose which organisations see that record and at what level. The record timeline labels what partners did with their organisation, and each organisation with a thread on the record has its own partner comment thread, separate from internal comments; staff replies there are visible to that organisation only.'
    },
    { type: 'h2', id: 'partner-workspaces-never', text: 'What partners never see' },
    {
      type: 'ul',
      items: [
        'Another organisation: its name, replies, files, comments, counts, presence or activity.',
        'Any field outside the field view, including through filters, sorts, relation labels, display templates, counts, error text, file names, activity text or notification text.',
        'Internal comments, internal people, owner names, approvers or pipeline history.',
        'Generic routes: `/items`, batch, GraphQL, sockets, global search, Ask AI, MCP, chat, presence, the people directory, dashboards, reports, custom queries, exports and aggregates.',
        'Partner accounts are also left out of every person picker, mention list, announcement and directory on the internal side.'
      ]
    }
  ]
}
