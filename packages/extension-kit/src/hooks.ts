import type { FastifyRequest } from 'fastify'
import type { Knex } from 'knex'
import type { ExtensionUser } from './user.js'

export type HookAction = 'create' | 'update' | 'delete' | 'read'
export type HookTiming = 'before' | 'after'

/** What a before/after hook receives. `previousData` is set on update and
 *  delete (captured before the write); `result` on after-hooks; `keys` holds
 *  the record id(s) the write concerned. */
export interface ExtensionHookContext {
  collection: string
  action: HookAction
  keys?: Array<string | number>
  payload?: Record<string, unknown>
  result?: unknown
  previousData?: Record<string, unknown>
  /** Caller-supplied justification for this write (change-reason config). */
  changeReason?: string
  /** True while a write is being rehearsed (`dry_run`): a hook may read and
   *  shape the payload, and must not write, send or notify. */
  dryRun?: boolean
  user?: ExtensionUser
  database: Knex
  req?: FastifyRequest
  /** Read hooks: the parsed list query (fields, filter, sort, search, search_fields, aggregate…)
   *  the core runs for a read OF this collection, whatever the route (REST, batch-read, GraphQL
   *  top-level reads, widgets). Rows of this collection read inside ANOTHER collection's read (a
   *  REST relation expansion, GraphQL nested fields, queues) do not run this hook. A before-read hook
   *  may only NARROW `search_fields` (a subset; an empty list matches nothing) or refuse by
   *  throwing an error with a statusCode. Absent on an older core. */
  query?: Record<string, unknown>
  /** After-read of a one-record read: `result.data` holds the one row. Absent on an older core
   *  (which fires no hook on one-record reads). One-record reads fire after-read hooks unless
   *  the core reads for itself (a write's read-back, previousData, revisions) or the answer
   *  holds `id` alone (an existence check). A create / update answer is masked the same way.
   *  A hook that throws is logged and the row is answered as it was: never throw. A partner
   *  caller's row is cut to its field view AFTER the hooks: a key a hook adds never reaches a
   *  partner.
   *
   *  Masking contract: an after-read hook that MASKS a field (answers null in its place) lists
   *  the masked keys on the row as `$masked: string[]`. Core copy and undo paths (clone,
   *  integrity undo, the widget toggle, record-merge undo) then leave those keys out exactly as
   *  for a field the caller cannot read, so a masked null is never written back. `$masked` is
   *  stripped from every answer. Decisions core makes on a read as the caller (guards, no-op
   *  checks, rules) see the masked value. */
  one?: boolean
}

export type ExtensionHookHandler = (ctx: ExtensionHookContext) => void | Promise<void>
