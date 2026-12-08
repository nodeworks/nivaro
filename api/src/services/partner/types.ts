/**
 * Partner workspaces — the shared types (docs/superpowers/specs/2026-12-04-partner-workspaces-design.md).
 * An outside organisation's people sign in on a partner host and work only on the records an
 * instance shared with their organisation, through the partner API, behind the partner wall.
 */

/** What a share lets an organisation do on a record: read < reply < edit. */
export type PartnerMay = 'read' | 'reply' | 'edit'

/** An organisation's or a member's state. */
export type PartnerStatus = 'active' | 'pending' | 'disabled'

/** A partner host's state. */
export type PartnerHostStatus = 'pending' | 'active' | 'disabled'

/** Which second factor a partner workspace accepts. */
export type PartnerSecondFactorRule = 'app_or_email' | 'app_only'

export type PartnerWorkspaceConfig = {
  workspaceId: string
  name: string
  orgCollection: string
  frontendOrigin: string | null
  secondFactor: PartnerSecondFactorRule
  partnerRole: string | null
  branding: Record<string, unknown>
  /** The workspace's telemetry switches (migration 607), normalized; absent on a database behind
   *  607 (read it through partnerTelemetryFor, which answers the defaults then). */
  telemetry?: import('./telemetry-settings.js').PartnerTelemetrySettings
}

export type PartnerHostRow = {
  id: number
  workspaceId: string
  hostname: string
  origin: string | null
  proofHash: string | null
  status: PartnerHostStatus
}

/** A partner workspace's field view of one collection. */
export type PartnerCollectionView = {
  workspaceId: string
  collection: string
  /** Never '*'; writable and filterable are always inside readable. */
  readable: string[]
  writable: string[]
  filterable: string[]
  mayCreate: boolean
  /** M2O or M2M to the org collection (the field-driven share). */
  shareField: string | null
  shareFieldMay: PartnerMay
  /** Child rows: the M2O to the org collection that owns them, and the shared parent. */
  ownerField: string | null
  parentField: string | null
  transitions: string[]
  formLayout: string | null
}

export type PartnerConfig = {
  /** key: workspace id (lower case) */
  workspaces: Map<string, PartnerWorkspaceConfig>
  hosts: PartnerHostRow[]
  /** workspace id → collection → view; BOTH keys are lower case (view.collection keeps the stored
   *  name). Look up through partnerViewFor, which lower-cases its arguments. */
  views: Map<string, Map<string, PartnerCollectionView>>
}

/** A signed-in partner: an active member of an active organisation in a configured workspace. */
export type PartnerCaller = {
  userId: string
  orgId: string
  orgItemId: string
  workspaceId: string
  isOrgAdmin: boolean
}

/** Who is asking, as the wall sees it. */
export type PartnerWall =
  | { kind: 'internal' }
  | { kind: 'deny' }
  | { kind: 'partner'; caller: PartnerCaller }

/** In-process partner events (ids only, never values). */
export type PartnerBusEvent =
  | {
      kind: 'record_changed'
      collection: string
      item: string
      changedFields?: string[]
      action?: 'create' | 'update' | 'delete'
      /** An extension's explicit signal (ctx.partners.touch): no field names; the stream skips
       *  the changed-fields rule and sends it wherever the wall shows the row at send time. */
      touch?: true
      /** With `touch`: only streams of this partner workspace (absent = any workspace). */
      workspace?: string
      /** With `touch`: only streams of this organisation (absent = any organisation). */
      orgId?: string
      /** With `touch`: sent only when the organisation's level on the row at send time is at
       *  least this (absent = 'read'). */
      minMay?: PartnerMay
    }
  | { kind: 'share_added' | 'share_removed'; orgId: string; collection: string; item: string }
  | { kind: 'notification'; userId: string }
  | { kind: 'member_disabled'; userId: string }
  | { kind: 'org_disabled'; orgId: string }
  /** Partner chat: something changed in an outside room of `orgId` (a message, a read mark,
   *  the room list itself, or — vendor chat part 2 — its huddle). Room key only, never text. */
  | {
      kind: 'chat'
      orgId: string
      room: string
      what: 'message' | 'read' | 'rooms' | 'huddle'
      /** Who sent the message / read the room, when known (an id, never a name). */
      userId?: string
    }
  | { kind: 'chat_typing'; orgId: string; room: string; userId: string; state: 'start' | 'stop' }
  /** Vendor chat part 2: `userId` is being rung into the huddle of an outside room of `orgId`
   *  (only that person's streams hear it, and only while a member). */
  | { kind: 'chat_ring'; orgId: string; room: string; userId: string }
  /** Partner chat: these people's online / idle state changed (each stream keeps the ones its
   *  organisation may see). */
  | { kind: 'presence'; userIds: string[] }
  /** Ask this person's portal to start an auto recording (#1371 for partners): the signal only;
   *  the single-use token stays on the server (services/partner/replay-auto.ts). */
  | { kind: 'replay_record'; userId: string; signal: string; minutes: number }

/** A plain identifier (table, field or alias name) the partner wall and field view accept. */
export const PARTNER_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** read < reply < edit. */
export const PARTNER_MAY_RANK: Readonly<Record<PartnerMay, number>> = { read: 1, reply: 2, edit: 3 }
