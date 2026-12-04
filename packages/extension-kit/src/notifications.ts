export type NotifyCategory =
  | 'mentions'
  | 'workflow'
  /** Proposed changes on records locked after approval: to review, and their outcome. */
  | 'proposals'
  /** A record changed after it was approved: to the people who approved it, once per burst. */
  | 'approval_changes'
  | 'sla'
  | 'watch'
  /** Alerts a person set on records in their watch list (reaches a step, field changes, overdue). */
  | 'watch_list'
  | 'alerts'
  /** Activity-pattern alerts on the audit log (#23). */
  | 'audit'
  | 'anomaly'
  | 'reports'
  | 'integrations'
  | 'system'
  /** Huddle calls and scheduled huddles (#2843). */
  | 'huddle'
  /** Chaos drills, game days and monkey runs (#2829, #2852). */
  | 'chaos'
  /** Front-end crashes new in a release (Issue Log → Crashes). Administrators only. */
  | 'crashes'
  /** Security alerts: role / permission / API-key changes, access-denied bursts, new admin
   *  sign-ins (services/security-alerts.ts). Administrators only. */
  | 'security'
  /** A colleague used "Send my view" (a record, list or queue they were looking at). */
  | 'views'
  /** Partner workspaces: a share, a reply or a move on a record shared with a partner organisation. */
  | 'partner'
  | 'other'

export type NotificationKind =
  | 'record'
  | 'task'
  | 'approval'
  | 'access_request'
  | 'sla'
  | 'chat'
  | 'queue'
  | 'report'
  | 'alerts'
  | 'issue'
  | 'import'
  | 'dashboard'
  | 'my_work'
  | 'home'
  | 'external'
  | 'integration'
  | 'support'

export type NotificationAction =
  | 'open'
  | 'complete'
  | 'acknowledge'
  | 'review'
  | 'approve'
  | 'reply'

/** What a notification is ABOUT, and what clicking it should do. */
export interface NotificationTargetSpec {
  kind: NotificationKind
  /** record / sla: the record. approval: the approval's record. */
  collection?: string | null
  /** record id, task id, approval instance id, queue / report / dashboard id. */
  id?: string | number | null
  /** chat: room key. */
  room?: string | null
  /** record: query string appended (addendum=…, layout=…). */
  query?: string | null
  /** record: field to focus / tab to open on arrival. */
  focus?: string | null
  tab?: string | null
  /** external: absolute URL. */
  url?: string | null
  /** The primary thing a click should offer. Default 'open'. */
  action?: NotificationAction
  /** Extra ids the action needs (task id for a record-kind row, …). */
  task_id?: string | number | null
  instance_id?: string | number | null
}

/** `nivaro_notifications.detail` — what the row is about beyond subject +
 *  message. Diagnostic and explanatory only; never drives delivery. */
export interface NotificationDetail {
  changes?: Array<{ field: string; label: string; old: string; new: string }>
  via_child?: {
    collection: string
    item: string
    event: string
    label?: string | null
  } | null
  bundle?: { writes: number; children: string[] } | null
  why?: {
    kind: string
    text: string
    label?: string | null
    id?: string | number | null
  } | null
  /** rt8 #21 — the change came from an agent working for the sender ("via Claude"); set by
   *  notifyUser from the request, never by a caller. */
  via_agent?: string
  /** #2365 — the sender asked for an explicit acknowledgement. */
  ack_required?: boolean
  /** ISO time the recipient acknowledged; absent while pending. */
  ack_at?: string
  /** Who acknowledged (the recipient's user id). */
  ack_by?: string
  /** What settles this row ("step:<collection>:<item>", "task:<id>",
   *  "approval:<instance>", "ticket:<id>"); set by notifyUser. */
  resolve_key?: string
  /** Set when someone handled what the row asked: the calm "done" line. */
  resolved?: {
    on: 'step' | 'task' | 'approval' | 'ticket'
    by: string | null
    by_name: string | null
    at: string
    text: string
  }
  /** Several FYI updates on one record folded into this row, newest first. */
  fold?: {
    count: number
    items: Array<{
      subject: string
      message: string | null
      at: string
      sender: string | null
      category: string | null
    }>
  }
}

export interface NotifyUserOptions {
  subject: string
  message: string
  collection?: string | null
  item?: string | null
  sender?: string | null
  /** Defaults: inapp true, email false, sms false. */
  channels?: { inapp?: boolean; email?: boolean; sms?: boolean }
  /** Explicit notification-rules category; otherwise sniffed from the subject. */
  category?: NotifyCategory
  /** Skip the two "you already know" suppressions — record mutes and
   *  presence-aware suppression — so the inbox row ALWAYS lands. The matrix,
   *  quiet hours and suspended/redacted skips still apply. */
  always_inbox?: boolean
  /** Dedicated Liquid template for the EMAIL channel (default 'notification'). */
  template?: string
  template_data?: Record<string, unknown>
  /** Footer "You're getting this because …". */
  why?: string | null
  /** What the notification is about + what a click should offer. Defaults to
   *  the record named by collection + item. */
  target?: NotificationTargetSpec | null
  /** What produced this row (the bell's "why me?"). */
  source?: { kind: string; label?: string | null; id?: string | number | null } | null
  /** #2365 — needs an explicit Acknowledge from the recipient: the row stays
   *  pinned in the bell until acknowledged, escalates up the recipient's
   *  chain, and the sender sees who has and has not acknowledged. */
  ack_required?: boolean
  /** Urgent work for this person (a priority record, a breach): with their "Play a sound for
   *  urgent items" setting on, the app plays a short chime when it arrives. Only counts on a
   *  row that asks them to act (critical / needs you), never on an FYI. */
  urgent?: boolean
  /** Structured content stored with the row. */
  detail?: Omit<NotificationDetail, 'why'> | null
  /** Internal: set on outbox re-deliveries to prevent re-enqueue loops. */
  _retry?: boolean
}

export interface NotificationDeliveryContext {
  recipient: string
  subject: string
  message: string
  collection?: string
  item?: string | number
  sender?: string
}

/** A custom delivery channel (SMS, Slack, Teams…). */
export interface NotificationChannelDef {
  id: string
  label: string
  /** Called for each notification that should be delivered via this channel. */
  deliver(ctx: NotificationDeliveryContext): Promise<void>
}

export interface ExternalNotificationSourceItem {
  id: string | number
  /** What the user is watching, e.g. "Part 26824 · Main warehouse". */
  label: string
  /** Secondary line, e.g. "alert when on-hand < 50". */
  detail?: string | null
  is_active?: boolean
}

export interface ExternalNotificationSourceGroup {
  /** Stable key, unique per provider (e.g. 'stock-watches'). */
  key: string
  /** Card section title, e.g. "Stock Planning watches". */
  title: string
  description?: string
  /** Where the user manages these (the card renders a Manage link). */
  manage_url?: string
  items: ExternalNotificationSourceItem[]
}

/** Contributes extension-owned subscriptions to the profile's
 *  notification-sources card. */
export interface NotificationSourceProvider {
  /** Unique provider id — conventionally the extension id. */
  id: string
  fetch(userId: string): Promise<ExternalNotificationSourceGroup[]>
}

export interface DigestLine {
  text: string
  sub?: string | null
  url?: string | null
}

export interface DigestSection {
  title: string
  lines: DigestLine[]
}

/** A per-user section of the daily action digest email; null = nothing today. */
export type DigestSectionProvider = (userId: string, email: string) => Promise<DigestSection | null>

export type MailSampleKind = 'record' | 'history' | 'user' | 'notification' | 'none'

export interface MailSampleOption {
  id: string
  label: string
  hint?: string
}

export interface MailRendered {
  subject: string
  html: string
  /** Who production would send this to, with the reason each is on the list. */
  recipients: Array<{ email: string; reason: string }>
  category?: NotifyCategory
}

/** An email type for the admin mail harness (preview / send with real data). */
export interface MailTypeDef {
  key: string
  label: string
  group: string
  description: string
  /** Liquid template name (core or extension root) — informational for
   *  types whose builder assembles HTML itself. */
  template: string | null
  category?: NotifyCategory
  sample: {
    kind: MailSampleKind
    /** For 'record': the collection the picker browses. For 'history': the
     *  bound collection whose instances are offered (null = any). */
    collection?: string | null
    /** Extra narrowing for 'history' samples (e.g. only terminal 'canceled'). */
    history_filter?: 'canceled' | 'any'
    /** 'notification': subject prefix / category the sample rows are drawn from. */
    notification_category?: NotifyCategory
  }
  /** Sample rows the picker offers (most recent first). */
  samples: (q: string) => Promise<MailSampleOption[]>
  /** Render for a chosen sample id (+ the recipient the harness will use). */
  render: (sampleId: string, opts: { recipientUserId?: string }) => Promise<MailRendered>
}
