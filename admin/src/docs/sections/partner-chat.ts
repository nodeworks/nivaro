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
        'No polls, no huddles or screen sharing yet (409 `OUTSIDE_HUDDLE_NOT_YET`), no assistant, no link previews of partner-sent links, and no system lines (flows, record activity, extensions posting with no sender) in outside rooms.',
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
        ]
      ]
    },
    {
      type: 'p',
      text: "Server side, every `emit('chat:message'` site also calls `announceOutsideChat` (a guard test lists them), because the partner stream has no socket to hear the staff emit."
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
        'A new-message notice to a partner person (category `partner`, link `/chat?room=…`) is sent at most once per room per 10 minutes.',
        'Messages ≤ 8000 characters; groups ≤ 20 people.',
        'Fail closed: when a partner lookup fails, staff see no outside room and sends answer 503 `OUTSIDE_CHECK_FAILED`.'
      ]
    }
  ]
}
