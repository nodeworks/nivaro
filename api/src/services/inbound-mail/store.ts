/**
 * Inbound mail — the tables (migration 608): the inbound log, the mail-log delivery columns and
 * the per-address bounce status. Every reader / writer probes first, so a database behind 608
 * keeps working (inbound mail then does nothing).
 */
import type { Knex } from 'knex'
import { db } from '../../db/index.js'
import { hasColumn } from '../../lib/column-probe.js'

export const INBOUND_TABLE = 'nivaro_mail_inbound'
export const ADDRESS_TABLE = 'nivaro_mail_address_status'
export const MAIL_LOG = 'nivaro_mail_log'
/** Rows of nivaro_mail_inbound are kept this long (log retention prunes older ones). */
export const KEEP_INBOUND_DAYS = 30
/** A bounce older than this no longer counts toward suppression. */
export const BOUNCE_WINDOW_DAYS = 7

export type InboundAction =
  | 'working'
  | 'none'
  | 'comment'
  | 'chat'
  | 'partner'
  | 'bounce'
  | 'delay'
  | 'auto_reply'
  | 'extension'
  | 'refused'
  | 'skipped'
  | 'would_comment'
  | 'would_chat'
  | 'would_partner'
  | 'would_bounce'
  | 'would_delay'
  | 'would_auto_reply'
  | 'would_refuse'
  | 'report_unverified'
  | 'would_report_unverified'

export interface InboundRow {
  graph_id: string
  internet_message_id: string | null
  received_at: Date | null
  from_address: string | null
  subject: string | null
  kind: string
  mail_log_id: number | null
  action: InboundAction
  target: string | null
  result_ref: string | null
  refusal: string | null
  preview: string | null
}

/** Are the 608 tables + columns here (this app's database)? */
export async function inboundTablesReady(k: Knex = db): Promise<boolean> {
  try {
    const [a, b, c] = await Promise.all([
      k.schema.hasTable(INBOUND_TABLE),
      k.schema.hasTable(ADDRESS_TABLE),
      hasColumn(MAIL_LOG, 'message_id')
    ])
    return a && b && c
  } catch {
    return false
  }
}

function clip(v: string | null | undefined, max: number): string | null {
  if (v == null) return null
  const s = String(v)
  return s ? s.slice(0, max) : null
}

/** Claim a message: insert its row with action 'working'. False = already recorded (another
 *  run, or a replica, has it) — the unique graph_id decides. */
export async function claimInbound(
  k: Knex,
  row: Omit<InboundRow, 'action'>
): Promise<number | null> {
  const existing = (await k(INBOUND_TABLE)
    .where({ graph_id: clip(row.graph_id, 255) })
    .first('id')) as { id: number } | undefined
  if (existing) return null
  try {
    await k(INBOUND_TABLE).insert({
      graph_id: clip(row.graph_id, 255),
      internet_message_id: clip(row.internet_message_id, 255),
      received_at: row.received_at,
      from_address: clip(row.from_address, 320),
      subject: clip(row.subject, 255),
      kind: clip(row.kind, 16),
      mail_log_id: row.mail_log_id,
      action: 'working',
      target: clip(row.target, 255),
      result_ref: clip(row.result_ref, 100),
      refusal: clip(row.refusal, 500),
      preview: clip(row.preview, 500),
      created_at: new Date()
    })
  } catch {
    // The unique index lost a race: someone else has it.
    return null
  }
  const got = (await k(INBOUND_TABLE)
    .where({ graph_id: clip(row.graph_id, 255) })
    .first('id')) as { id: number } | undefined
  return got ? Number(got.id) : null
}

export async function finishInbound(
  k: Knex,
  id: number,
  done: {
    action: InboundAction
    target?: string | null
    result_ref?: string | null
    refusal?: string | null
    preview?: string | null
  }
): Promise<void> {
  await k(INBOUND_TABLE)
    .where({ id })
    .update({
      action: done.action,
      target: clip(done.target ?? null, 255),
      result_ref: clip(done.result_ref ?? null, 100),
      refusal: clip(done.refusal ?? null, 500),
      preview: clip(done.preview ?? null, 500)
    })
}

/** A claim whose work threw: let the reader's retry take it again. */
export async function releaseInbound(k: Knex, id: number): Promise<void> {
  await k(INBOUND_TABLE).where({ id, action: 'working' }).del()
}

export interface MatchedSend {
  id: number
  message_id: string
  to: string
  collection: string | null
  item: string | null
  template: string | null
  status: string | null
  delivery_status: string | null
}

/** The mail-log row of the first id (in the given order) this environment sent. */
export async function findSend(k: Knex, ids: string[]): Promise<MatchedSend | null> {
  if (!ids.length) return null
  const list = ids.slice(0, 40)
  const rows = (await k(MAIL_LOG)
    .whereIn('message_id', list)
    .select(
      'id',
      'message_id',
      'to',
      'collection',
      'item',
      'template',
      'status',
      'delivery_status'
    )) as Array<Record<string, unknown>>
  for (const id of list) {
    const r = rows.find((x) => String(x.message_id ?? '').toLowerCase() === id)
    if (r)
      return {
        id: Number(r.id),
        message_id: String(r.message_id),
        to: String(r.to ?? ''),
        collection: r.collection == null ? null : String(r.collection),
        item: r.item == null ? null : String(r.item),
        template: r.template == null ? null : String(r.template),
        status: r.status == null ? null : String(r.status),
        delivery_status: r.delivery_status == null ? null : String(r.delivery_status)
      }
  }
  return null
}

/** The addresses of a mail-log row's `to` (To and copies, comma joined), lower-cased. */
export function sendRecipients(to: string): string[] {
  return to
    .split(/[,;]/)
    .map((a) => {
      const m = /<([^<>]+)>\s*$/.exec(a)
      return (m ? m[1] : a).trim().toLowerCase()
    })
    .filter((a) => a.includes('@'))
}

const RANK: Record<string, number> = { unverified: 0, auto_reply: 1, delayed: 2, bounced: 3 }

export type DeliveryStatus = 'bounced' | 'delayed' | 'auto_reply' | 'unverified'

/**
 * Set a send's delivery status. A later report only moves it "up": bounced beats delayed beats
 * auto_reply, except that an auto-reply after a delay means it arrived (delayed → auto_reply).
 * `unverified` (a delivery report we could not prove came from a mail server) is shown only
 * while the send has nothing else, and anything real replaces it.
 */
export function nextDeliveryStatus(
  current: string | null,
  incoming: DeliveryStatus
): string | null {
  if (!current) return incoming
  if (incoming === 'unverified') return null
  if (current === 'bounced') return null
  if (current === 'delayed' && incoming === 'auto_reply') return incoming
  return (RANK[incoming] ?? 0) > (RANK[current] ?? 0) ? incoming : null
}

export async function setDeliveryStatus(
  k: Knex,
  send: MatchedSend,
  status: DeliveryStatus,
  detail: string | null,
  at: Date
): Promise<boolean> {
  const next = nextDeliveryStatus(send.delivery_status, status)
  if (!next) return false
  await k(MAIL_LOG)
    .where({ id: send.id })
    .update({ delivery_status: next, delivery_detail: clip(detail, 500), delivery_at: at })
  return true
}

export interface AddressStatusRow {
  id: number
  address: string
  status: 'bad' | 'suppressed' | 'ok'
  hard_count: number
  soft_count: number
  first_bounce_at: Date | null
  last_bounce_at: Date | null
  last_reason: string | null
  last_mail_log_id: number | null
  cleared_by: string | null
  cleared_at: Date | null
  cleared_how: string | null
}

/**
 * Pure: an address's next state after one more failed report. Counts reset when the last bounce
 * is older than the window (or the row was cleared); a hard bounce marks it bad; `suppressAfter`
 * hard bounces inside the window suppress it.
 */
export function nextAddressState(
  prev: Pick<
    AddressStatusRow,
    'status' | 'hard_count' | 'soft_count' | 'last_bounce_at' | 'first_bounce_at'
  > | null,
  hard: boolean,
  at: Date,
  suppressAfter: number
): {
  status: 'bad' | 'suppressed' | 'ok'
  hard_count: number
  soft_count: number
  first_bounce_at: Date
} {
  const windowStart = at.getTime() - BOUNCE_WINDOW_DAYS * 86_400_000
  const fresh =
    !prev ||
    prev.status === 'ok' ||
    !prev.last_bounce_at ||
    new Date(prev.last_bounce_at).getTime() < windowStart
  const hardCount = (fresh ? 0 : Number(prev?.hard_count ?? 0)) + (hard ? 1 : 0)
  const softCount = (fresh ? 0 : Number(prev?.soft_count ?? 0)) + (hard ? 0 : 1)
  const first = fresh || !prev?.first_bounce_at ? at : new Date(prev.first_bounce_at)
  let status: 'bad' | 'suppressed' | 'ok' =
    !fresh && prev?.status === 'suppressed'
      ? 'suppressed'
      : !fresh && prev?.status === 'bad'
        ? 'bad'
        : 'ok'
  if (hard)
    status =
      hardCount >= suppressAfter ? 'suppressed' : status === 'suppressed' ? 'suppressed' : 'bad'
  return { status, hard_count: hardCount, soft_count: softCount, first_bounce_at: first }
}

export async function readAddressStatus(
  k: Knex,
  address: string
): Promise<AddressStatusRow | null> {
  const row = (await k(ADDRESS_TABLE).where({ address: address.toLowerCase() }).first()) as
    | AddressStatusRow
    | undefined
  return row ?? null
}

/** Record one failed report for `address`; answers the new status and whether it just became
 *  suppressed. */
export async function noteAddressBounce(
  k: Knex,
  address: string,
  hard: boolean,
  reason: string | null,
  mailLogId: number,
  at: Date,
  suppressAfter: number
): Promise<{ status: 'bad' | 'suppressed' | 'ok'; becameSuppressed: boolean }> {
  const a = address.toLowerCase().slice(0, 320)
  const prev = await readAddressStatus(k, a)
  const next = nextAddressState(prev, hard, at, suppressAfter)
  const fields = {
    status: next.status,
    hard_count: next.hard_count,
    soft_count: next.soft_count,
    first_bounce_at: next.first_bounce_at,
    last_bounce_at: at,
    last_reason: clip(reason, 500),
    last_mail_log_id: mailLogId,
    updated_at: at
  }
  if (prev) await k(ADDRESS_TABLE).where({ id: prev.id }).update(fields)
  else
    try {
      await k(ADDRESS_TABLE).insert({ address: a, ...fields, created_at: at })
    } catch {
      // Lost an insert race: update the row the other writer made.
      await k(ADDRESS_TABLE).where({ address: a }).update(fields)
    }
  return {
    status: next.status,
    becameSuppressed: next.status === 'suppressed' && prev?.status !== 'suppressed'
  }
}

/** Clear an address (admin, or that person signing in). Answers the row as it was, or null when
 *  there was nothing to clear. */
export async function clearAddressStatus(
  k: Knex,
  address: string,
  how: 'admin' | 'sign_in',
  by: string | null,
  at: Date = new Date()
): Promise<AddressStatusRow | null> {
  const prev = await readAddressStatus(k, address)
  if (!prev || prev.status === 'ok') return null
  await k(ADDRESS_TABLE).where({ id: prev.id }).update({
    status: 'ok',
    hard_count: 0,
    soft_count: 0,
    cleared_by: by,
    cleared_at: at,
    cleared_how: how,
    updated_at: at
  })
  return prev
}
