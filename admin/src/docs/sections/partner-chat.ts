import type { DocSection } from '../types.js'

/** Partner chat and presence: outside rooms between staff and a partner organisation's people. */
export const partnerChatGuide: DocSection = {
  id: 'partner-chat',
  label: 'Partner chat and presence',
  audience: 'admin',
  content: [
    { type: 'h1', id: 'partner-chat', text: 'Partner chat and presence' },
    {
      type: 'p',
      text: 'People of a partner organisation (for example a vendor on the vendor portal) can chat with the staff who work with them and see who is online. Their conversations live in outside rooms: ordinary chat channels with a side record (migration 606) that ties them to one organisation. Staff use them in the normal chat; partners use them through the partner API on their own host. Partner accounts never join an internal room, and an internal room never shows a partner person.'
    },
    { type: 'h2', id: 'partner-chat-rooms', text: 'Outside rooms' },
    {
      type: 'table',
      head: ['Kind', 'Who is in it', 'How it starts'],
      rows: [
        [
          'outside_dm',
          'One staff member and one partner person.',
          'Staff: Message on a partner row (chat Online list, a vendor or bid page). Partner: Message on an EFP person in the portal. One room per pair (`dm:<org>:<a>:<b>`).'
        ],
        [
          'outside_group',
          'Staff and partner people of ONE organisation (1–20 people).',
          'Started by either side from people they may reach.'
        ],
        [
          'outside_team',
          'The organisation’s active people, its team-room staff and admins switched "Visible to <partners>".',
          'One per organisation (`team:<org>`), shown first in the portal as "EFP team". Admins add or remove team-room staff with the room’s normal member list.'
        ],
        [
          'org_team',
          'The organisation’s own people only (no staff).',
          'One per organisation (`orgteam:<org>`), "Your team" in the portal.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'Room keys look like `ch:out-<hex>`; a staff channel can never take that shape (409).',
        'Only members change an outside room (name, topic, icon, members), admins included: an admin who is not in the room uses the logged compliance view. A DM’s members never change.',
        'A room goes **read-only** when sending would break the rules: the organisation was turned off, the partner person was turned off, or the staff member is no longer someone the organisation may reach. Both sides can still read it; the note says why ("…no longer has access", "You’re no longer working with … here"). Its history stays as it is: no edits, reactions or deletes of one’s own messages (an admin member may still remove someone else’s).',
        'A partner person’s message in an outside DM reaches the staff person like any direct message: a push grouped per room, the out-of-office reply (naming a delegate only when the organisation may reach them) and the unread-message email for those who turned it on. Partner people are told only through partner notices.',
        'Calls and screen share work in outside rooms only on their own media server, relay only (see Calls and screen share below). No polls, no assistant, no link previews of partner-sent links, and no system lines (flows, record activity, extensions posting with no sender, huddle started/ended/declined lines) in outside rooms.',
        'A partner person mentioned in an internal room is refused (403 `PARTNER_NOT_IN_INTERNAL_ROOMS`); staff notices never name a partner person.'
      ]
    },
    { type: 'h2', id: 'partner-chat-reach', text: 'Who a partner may reach' },
    {
      type: 'p',
      text: 'A partner organisation may chat with, and see the presence of, these staff only (partner, machine, placeholder and inactive accounts are always dropped):'
    },
    {
      type: 'ul',
      items: [
        '**Admins switched "Visible to <partners>"** (off by default): Profile → Access → the Visible to … card, or `PUT /api/users/:id/partner-visibility`. The label uses the workspace’s branding nouns (`member_noun`, `member_noun_plural`, e.g. "Visible to vendors"). Turning it on for someone who is not an admin answers 409 `NOT_AN_ADMIN`; each real change is logged (`partner-visibility`).',
        '**The organisation’s team-room staff** (added to its outside_team room).',
        '**Whoever an extension names** through `ctx.partners.registerReachable((orgItem, workspace, {signal}) => staffIds)`. Core calls it at most once a minute per organisation (cached per access stamp; concurrent asks share one call) with a 5 s budget; at the budget `signal` aborts. A throw or a timeout counts as nobody AND marks the answer incomplete, so nobody is removed from a room on it — a hook should throw on a failed read rather than answer a narrowed set.'
      ]
    },
    {
      type: 'note',
      text: 'Example (EFP vendor portal): a vendor reaches the staff on the bids it was shown — the creator, internal contact, engineer and current-step owners of its open bids, plus Canceled/Closed bids moved or edited in the last 30 days. Drafts never sent, bids moved to another vendor and expired shares add nobody.'
    },
    {
      type: 'p',
      text: 'The cron `partner-chat-sync` (every 10 minutes, per app) and every visibility change bring rooms in line: staff no longer reachable leave groups and team rooms (only on a complete reach answer), DMs with them go read-only, and every removal re-judges that person’s open sockets. It never removes partner people and never touches a turned-off organisation.'
    },
    { type: 'h2', id: 'partner-chat-api', text: 'Partner chat API' },
    {
      type: 'p',
      text: 'Signed-in partner routes on the partner host, judged as the partner caller. They answer the same shapes as the staff chat routes.'
    },
    {
      type: 'table',
      head: ['Route', 'What it does'],
      rows: [
        [
          '`GET /api/partner/chat/rooms`',
          'The caller’s outside rooms with unread and mention counts, `last_message` (incl. `sender`), `read_only`.'
        ],
        [
          '`POST /api/partner/chat/rooms/dm` `{user_id}`',
          'Start or reopen a DM with a reachable staff member or someone of the own organisation → 201 `{data:{room}}`.'
        ],
        [
          '`POST /api/partner/chat/rooms/group` `{user_ids, name?}`',
          'Start a group → 201 `{data:{room}}`.'
        ],
        [
          '`GET /api/partner/chat/rooms/:room/members`',
          'Members with presence (shown only for people the caller may reach).'
        ],
        [
          '`GET /api/partner/chat/rooms/:room/read-marks` · `POST …/read`',
          'Read receipts · mark the room read.'
        ],
        ['`GET /api/partner/chat/messages?room=&thread=`', 'A page of messages, oldest first.'],
        [
          '`POST /api/partner/chat/messages`',
          'Send (≤ 8000 characters; files from the caller’s own uploads or files already in one of its rooms; no urgent flag) → 201.'
        ],
        ['`PATCH` / `DELETE /api/partner/chat/messages/:id`', 'Edit or delete an own message.'],
        ['`POST /api/partner/chat/messages/:id/reactions` `{emoji}`', 'Toggle a reaction.'],
        ['`POST /api/partner/chat/typing` `{room, state}`', 'Typing start / stop.'],
        [
          '`POST /api/partner/chat/files` · `GET …/files/:id`',
          'Upload an attachment · download one a message in the caller’s rooms carries.'
        ],
        [
          '`GET /api/partner/chat/people`',
          'EFP people the caller may reach and its own team, with presence.'
        ],
        [
          '`POST /api/partner/presence/ping` · `…/disconnect`',
          'Heartbeat → 204; disconnect also accepts a `text/plain` JSON beacon.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Staff side: `GET /api/chat/outside/reach?org_id=` (or `?org_item=`; who of the organisation the caller may message, `may_start`, reason `TURN_ON_VISIBILITY` | `NOT_REACHABLE` | `ORG_DISABLED`), `POST /api/chat/outside/dm`, `/outside/group`, `/outside/team`. A partner caller gets 404 on all of them.'
    },
    { type: 'h2', id: 'partner-chat-live', text: 'Live events' },
    {
      type: 'p',
      text: 'Partners have no socket: chat reaches them as frames on `GET /api/partner/events` (ids and kinds only, never message text).'
    },
    {
      type: 'table',
      head: ['Frame', 'Keys', 'Meaning'],
      rows: [
        [
          '`chat_message`',
          '`room`, `user?`',
          'A message was sent, edited, reacted to or deleted in a room the caller is in. `user` only when one person the caller may see caused every merged change.'
        ],
        ['`chat_read`', '`room`, `user?`', 'Someone the caller may see read the room.'],
        ['`chat_rooms`', '—', 'The caller’s room list changed (refetch).'],
        [
          '`chat_typing`',
          '`room`, `user`, `state`',
          'Someone reachable started or stopped typing (never the caller’s own).'
        ],
        [
          '`presence`',
          '`users?`',
          'Those people’s online/idle state changed. Past 200 ids one id-less frame is sent: refetch people.'
        ],
        [
          '`chat_huddle`',
          '`room`',
          'The call roster of a room the caller is in changed (join, leave, mute/share, eviction, a second tab taking over): read `GET /api/partner/chat/huddle/presence`.'
        ],
        ['`chat_ring`', '`room`', 'Someone is calling the caller in that room.']
      ]
    },
    {
      type: 'p',
      text: "Server side, every `emit('chat:message'` site also calls `announceOutsideChat` (a guard test lists them), because the partner stream has no socket to hear the staff emit."
    },
    { type: 'h2', id: 'partner-chat-calls', text: 'Calls and screen share' },
    {
      type: 'p',
      text: 'Staff and partner people can hold voice and video calls (huddles) with screen sharing in outside rooms (`outside_dm`, `outside_group`, `outside_team`) and partner people in their own `org_team`. A partner person never joins any other room’s call. Every outside call runs on a separate, public media server set under **Settings → Huddles → Outside rooms (vendors)** (address `wss://…`, API key, API secret; **Test media server** checks the saved pair). It must not be the internal media server (400 `OUTSIDE_MEDIA_SAME_SERVER`). Leave it empty and calls with vendors are off: staff starting one are told "Calls with vendors are not set up on this instance", never given a peer-to-peer call or the internal server. Cloud mode refuses these settings (400 `HUDDLE_DESTINATION`).'
    },
    {
      type: 'ul',
      items: [
        '**SFU and relay only.** An outside call is on the outside media server from the first person (never peer to peer, so a partner’s browser never learns a staff member’s network address), both sides connect relay-only (`iceTransportPolicy: relay`), peer signalling is refused, and the internal TURN is never handed out for an outside room. At most 25 people per outside call.',
        '**Tokens.** One room, good for two minutes to connect (`ttl_s: 120`), publish microphone, camera and screen share, subscribe; no data channel, no admin, list or record rights. Once connected, LiveKit itself refreshes a participant’s token (about every five minutes), so a token running out never removes anyone: the roster does. On every roster change and every 15 seconds Nivaro removes anyone on the outside media server who has no live seat in the call, or whose person may no longer call in that conversation, and closes rooms of its own that no running call names. Whenever someone is removed for lost access, or by that check, the call moves to a fresh media room: the old room is closed, everyone still in the call reconnects to the new one on a fresh token (without hanging up; a screen share is picked again), and a token the removed person kept names only the closed room. The outside media server never creates a room by itself (`auto_create: false`): Nivaro creates the call’s current room right before it hands out a token for it, so a token kept for a closed room cannot open it again, and a token always names the call’s current room, never one it moved away from. A room the call moved away from is closed again 5 and 30 seconds later and on sight by the 15-second check. Anyone found on the media server without a seat is removed and the call moves too; a dropped connection is not a goodbye, though: someone whose connection blipped (network change, server restart) keeps their media untouched for 20 seconds while they reconnect, and their old connection is closed quietly once they are back. Only someone who lost access, or who forces a second move within five minutes, cannot rejoin that call for a minute (reason `wait`), so a modified client cannot keep everyone reconnecting. A failed check removes; a failed list is tried again on the next tick. The media server sees the room only by a hash, tagged per environment (and per app on a Hub shared deployment), so one outside media server may be shared by several environments or apps: each closes only its own calls. The tag mixes the environment’s session secret, instance name and its own address (`ADMIN_URL`, `PUBLIC_URL`), so two environments sharing a server get different tags as long as one of those differs, which their addresses always do. Each call’s full room name is recorded when the call starts and renewed while it runs, so changing any of these while calls run never hides a room: a running call stays in its room, and removals, the 15-second check and server-change cleanup act on the recorded rooms, plus the previous tag’s rooms for about 11 minutes. A running call whose record is missing is never guessed at: every room it could be in is closed and the call moves to a fresh, recorded room.',
        '**Access is judged on every call.** `canSeeRoom` is asked again on join, ping, state, token, presence and ring answer. A partner removed from the room, or a member or organisation turned off, is dropped from the media server and from everyone’s roster on the next ping, within a minute, and the call moves to a fresh media room, so a token the browser kept can reach only an empty, closed room. A reconnect by someone with no seat is removed within 15 seconds, and the call moves on the same way. A room that goes read-only refuses the call with reason `read-only` and ends a running seat on its next ping.',
        '**One seat per person.** Opening the same call in a second tab takes the seat over; the older tab hangs up and says so.',
        '**Ringing.** A partner person who is called gets the `chat_ring` frame and a partner notice ("<name> is calling", category `partner`, link to the room), never a staff notice. Staff see a vendor badge with the organisation in the call bar of an outside call.',
        '**Screen clips.** A partner person can send a screen clip (≤ 1 minute) as an ordinary chat attachment within the partner upload cap. The upload’s `tags` field (sent before the file) may carry only `chat-clip`, `duration:<ms>`, `poster:<file id>` and `chat-clip-poster`; a poster must be an image the same person uploaded, otherwise nothing is stored.',
        'Clearing or changing the outside media server closes every call this environment has on the old one. Every other server of the environment is told at once and stops handing out tokens for the old media server; because a token handed out just before could still connect, the calls on the old server are closed again every 30 seconds for about 11 minutes, as long as a token LiveKit refreshed for someone there stays good (and the 15-second check closes them too). The Nivaro Hub may set this app’s internal media server, but never to the outside one: that is refused with 409 `OUTSIDE_MEDIA_SAME_SERVER` and nothing is written, as an administrator’s own save is.'
      ]
    },
    {
      type: 'table',
      head: ['Route (partner host)', 'What it does'],
      rows: [
        [
          '`POST /api/partner/chat/huddle/join` `{room, relay: true}`',
          'Take a seat → `{data:{self, peers, mode:"sfu"}}` (`peers` = the others).'
        ],
        [
          '`GET /api/partner/chat/huddle/token?room=&seat=&relay=1`',
          'Join token for the outside media server → `{data:{url, token, room, identity, ttl_s:120, relay_only:true}}`.'
        ],
        [
          '`POST …/huddle/ping` · `…/state` · `…/leave` `{room, seat, …}`',
          'Heartbeat (every 15 s) · `muted`, `screen`, `camera`, `hand` · leave (also a page-close beacon) → 204. A seat that is not the caller’s is 404.'
        ],
        [
          '`GET …/huddle/presence?room=`',
          'The room’s call roster and the call’s current media room → `{data:{room, peers, media_room}}`. When `media_room` is not the room the client is connected to, the call moved: ask for a new token.'
        ],
        ['`POST …/huddle/ring/answer` `{room, accept}`', 'Accept or decline a ring → 204.']
      ]
    },
    {
      type: 'p',
      text: 'A refused join answers 409 `{"error":{"code":"HUDDLE_REFUSED","message":"Not available.","reason":"…"}}` with reason `outside-media-off`, `off`, `full`, `no-access`, `read-only`, `update-needed` or `wait`; a token request that crossed a call move answers 409 with reason `moved` (ask again); a room the caller cannot see is 404. Calls with vendors are relay only on both sides, so only a client that connects relay only may join: it says so with `relay: true` on join and `relay=1` on the token. Without it the answer is reason `update-needed` (“Update the app to join calls with vendors”). Staff in outside rooms use the normal huddle socket events with the same rules (`huddle:join {room, relay: true}`, `GET /api/chat/huddle/sfu-token?…&relay=1`; an older app is refused `update-needed`, and calls in internal rooms are unchanged).'
    },
    { type: 'h2', id: 'partner-chat-presence', text: 'Presence' },
    {
      type: 'ul',
      items: [
        'A partner person’s heartbeat lands in `nivaro_partner_presence` (never `user_presence`, so the staff profile presence read never sees vendors). `presenceOf(userIds)` reads both stores.',
        'Staff see partner rows in the Online list (marked with the organisation) only for organisations they may reach, or as admins; page, role, scopes, recording and huddle details are stripped.',
        'Partners see presence only of reachable staff and their own organisation’s active people. Staff "Appear away" shows as idle.'
      ]
    },
    { type: 'h2', id: 'partner-chat-compliance', text: 'Compliance view' },
    {
      type: 'p',
      text: 'Chat Analytics → Messages (admin) includes outside rooms: rows carry `outside {kind, org_name}`, and `?outside=1` lists outside rooms only. Every search and open is logged as `chat-admin-search` / `chat-admin-read`, as for internal rooms. Joining an organisation’s team room by oneself is logged too (`chat-outside-team-join`).'
    },
    { type: 'h2', id: 'partner-chat-limits', text: 'Limits' },
    {
      type: 'ul',
      items: [
        'Chat and presence have their own budget: 600 calls per person per 5 minutes (`nvr:partner-chat:<tenant>:<user>`). They never spend the shared partner API budget (300 / 5 min), and a spent API budget never stops chat.',
        'Calls never spend the partner chat budget, so a busy conversation can never drop someone from their own call. They have budgets of their own, per person: 60 a minute on join, ping, state, token and ring answer, and 180 a minute on presence reads and leaving (429 `HUDDLE_RATE_LIMITED`).',
        'A new-message notice to a partner person (category `partner`, link `/chat?room=…`) is sent at most once per room per 10 minutes.',
        'Messages ≤ 8000 characters; groups ≤ 20 people.',
        'Fail closed: when a partner lookup fails, staff see no outside room and sends answer 503 `OUTSIDE_CHECK_FAILED`.'
      ]
    }
  ]
}
