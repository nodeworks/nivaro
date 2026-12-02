import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { isNivaroCloud } from '../deployment-mode.js'
import { decryptValue, encryptValue } from '../encryption.js'
import { graphAppCredentials } from '../graph-directory.js'
import { registerReadinessCheck } from '../readiness.js'
import { mailboxListenerCount } from './listeners.js'
import { type PassResult, runMailboxReadPass } from './reader.js'
import { judgeMailboxes } from './readiness.js'
import {
  listConnections,
  mailboxTablesReady,
  type PublicMailboxConnection,
  publicConnection
} from './store.js'

/**
 * Wiring for connected mailboxes: the cron body, the admin notice and the status the Settings
 * card reads. Off in Nivaro Cloud (a tenant's mailbox would be read with the platform's Microsoft
 * app registration): every entry point answers "not available" there.
 */

export function mailboxesAvailable(): { available: boolean; reason: string | null } {
  if (isNivaroCloud()) return { available: false, reason: 'Not available in Nivaro Cloud' }
  return { available: true, reason: null }
}

/** Every active administrator (people, never machine accounts or break-glass grantees). */
async function activeAdminIds(): Promise<string[]> {
  const { withoutLiveGrantees } = await import('../break-glass-grants.js')
  const rows = (await withoutLiveGrantees(
    db('nivaro_users as u')
      .join('nivaro_roles as r', 'r.id', 'u.role')
      .where('r.admin_access', true)
      .where('u.status', 'active')
      .whereNull('u.account_kind')
      .orderBy('u.id', 'asc')
      .limit(50)
      .select('u.id')
  )) as Array<{ id: string }>
  return rows.map((r) => String(r.id))
}

export async function notifyMailboxAdmins(
  app: FastifyInstance,
  note: { subject: string; message: string }
): Promise<void> {
  const { notifyUser } = await import('../notification-channels.js')
  for (const id of await activeAdminIds().catch(() => [] as string[])) {
    await notifyUser(app, id, {
      subject: note.subject.slice(0, 255),
      message: note.message.slice(0, 500),
      category: 'system',
      target: { kind: 'external', url: '/settings?section=microsoft', action: 'review' },
      source: { kind: 'mailbox', label: 'Connected mailboxes' },
      why: 'You are an administrator and a connected mailbox can no longer be read.'
    }).catch(() => undefined)
  }
}

/** The cron body (`mailbox-read`): one pass, a one-line outcome for the job log. */
export async function runMailboxReadCron(app: FastifyInstance): Promise<string> {
  if (!mailboxesAvailable().available) return 'off in Nivaro Cloud'
  const r: PassResult = await runMailboxReadPass({
    k: db,
    registration: graphAppCredentials,
    seal: encryptValue,
    open: decryptValue,
    notifyAdmins: (note) => notifyMailboxAdmins(app, note),
    log: (obj, msg) => app.log.warn(obj as object, msg)
  })
  if (r.skipped) return r.skipped === 'none_connected' ? 'no mailbox connected' : r.skipped
  return r.connections
    .map((c) =>
      c.ok
        ? c.waiting
          ? `${c.mailbox}: sign-in refreshed, no listener yet`
          : `${c.mailbox}: ${c.delivered} new, ${c.skipped} skipped${
              c.listenerFailures ? `, ${c.listenerFailures} listener failure(s)` : ''
            }`
        : `${c.mailbox}: failed — ${c.error ?? 'unknown error'}`
    )
    .join('; ')
}

export type MailboxStatus = {
  available: boolean
  reason: string | null
  /** A Microsoft app registration (tenant, client id, secret) is set up. */
  configured: boolean
  /** How many extension listeners hear new messages (0 = messages wait in the mailbox). */
  listeners: number
  connections: PublicMailboxConnection[]
}

export async function mailboxStatus(): Promise<MailboxStatus> {
  const avail = mailboxesAvailable()
  if (!avail.available) return { ...avail, configured: false, listeners: 0, connections: [] }
  const reg = await graphAppCredentials().catch(() => null)
  const configured = Boolean(reg?.tenant && reg.clientId && reg.secret)
  const connections = (await mailboxTablesReady(db))
    ? (await listConnections(db)).map(publicConnection)
    : []
  return { ...avail, configured, listeners: mailboxListenerCount(), connections }
}

/** Readiness `mailbox-read` (registered once at boot from server.ts). */
export function registerMailboxReadiness(): void {
  registerReadinessCheck({
    id: 'mailbox-read',
    label: 'Connected mailboxes are being read',
    group: 'Integrations',
    description:
      'Warns when a connected mailbox (Settings → Microsoft → Connected mailboxes) could not be read — usually the stored sign-in expired and the mailbox must be connected again — or has not been read for 30 minutes while an extension listens. Passes while no mailbox is connected.',
    cost: 'light',
    run: async () => {
      if (!mailboxesAvailable().available)
        return { status: 'pass', detail: 'Not available in Nivaro Cloud.' }
      const rows = (await mailboxTablesReady(db))
        ? (await listConnections(db)).map(publicConnection)
        : null
      return judgeMailboxes(rows, { listeners: mailboxListenerCount() })
    }
  })
}
