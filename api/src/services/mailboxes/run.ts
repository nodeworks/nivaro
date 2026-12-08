import type { ReadinessResult } from '@nivaro/extension-kit'
import type { FastifyInstance } from 'fastify'
import { db } from '../../db/index.js'
import { isNivaroCloud } from '../deployment-mode.js'
import { decryptValue, encryptValue } from '../encryption.js'
import { graphAppCredentials } from '../graph-directory.js'
import { registerReadinessCheck } from '../readiness.js'
import {
  type AppAllowlistState,
  appAllowlistState,
  mailboxAppRegistration,
  separateAppRegistration
} from './allowlist.js'
import {
  type AppMailRead,
  type AppReach,
  appMailReadPermission,
  appModeReach,
  TENANT_WIDE_WARNING
} from './app-permission.js'
import type { AppRegistration } from './graph.js'
import { type PassResult, runMailboxReadPass } from './reader.js'
import { judgeMailboxes } from './readiness.js'
import {
  type FailedCount,
  failedCounts,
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
      .limit(500)
      .select('u.id')
  )) as Array<{ id: string }>
  return rows.map((r) => String(r.id))
}

export async function notifyMailboxAdmins(
  app: FastifyInstance,
  note: { subject: string; message: string; why?: string }
): Promise<void> {
  const { notifyUser } = await import('../notification-channels.js')
  for (const id of await activeAdminIds().catch(() => [] as string[])) {
    await notifyUser(app, id, {
      subject: note.subject.slice(0, 255),
      message: note.message.slice(0, 500),
      category: 'system',
      target: { kind: 'external', url: '/settings?section=microsoft', action: 'review' },
      source: { kind: 'mailbox', label: 'Connected mailboxes' },
      why: note.why ?? 'You are an administrator and a connected mailbox can no longer be read.'
    }).catch(() => undefined)
  }
}

/** The cron body (`mailbox-read`): one pass, a one-line outcome for the job log. */
export async function runMailboxReadCron(app: FastifyInstance): Promise<string> {
  if (!mailboxesAvailable().available) return 'off in Nivaro Cloud'
  // Inbound mail (migration 608) listens under the core's name, and counts only while it is on.
  const { activeMailboxListenerCount } = await import('../inbound-mail/listener.js')
  const listeners = await activeMailboxListenerCount()
  const r: PassResult = await runMailboxReadPass({
    k: db,
    listenerCount: () => listeners,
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
            }${c.retrying ? `, ${c.retrying} to retry` : ''}${
              c.failedMessages ? `, ${c.failedMessages} given up` : ''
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
  /** The effective allowlist (env MAILBOX_APP_ALLOWLIST, else this instance's setting): the only
   *  mailboxes app mode may read (empty = off). */
  app_allowlist: string[]
  /** Where that list comes from and whether the card may edit it. Null where unavailable. */
  app_allowlist_state: AppAllowlistState | null
  /** Whether the app token carries the APPLICATION permission Mail.Read (add a mailbox by its
   *  address, no sign-in). Null = not asked: no registration, or no allowlist (app mode off). */
  app_mail_read: AppMailRead | null
  /** How far the app's permission reaches: one mailbox NOT on the allowlist probed (security
   *  review M4). Null = not asked (app mode off, or Mail.Read not granted). */
  app_reach: AppReach | null
  /** MAILBOX_APP_CLIENT_ID + _SECRET set: app mode uses its own registration (recommended). */
  app_separate_registration: boolean
  connections: PublicMailboxConnection[]
}

/** Up to 10 active people of this app at the allowlist's domains: the mailboxes the reach probe
 *  may try (it skips any on the list). */
async function reachCandidates(allowlist: string[]): Promise<string[]> {
  const domains = [...new Set(allowlist.map((a) => a.slice(a.lastIndexOf('@') + 1)))].slice(0, 5)
  if (!domains.length) return []
  try {
    const rows = (await db('nivaro_users')
      .where('status', 'active')
      .whereNull('account_kind')
      .where((q) => {
        for (const d of domains)
          q.orWhereRaw('LOWER(email) LIKE ?', [`%@${d.replace(/[%_]/g, '')}`])
      })
      .limit(10)
      .select('email')) as Array<{ email?: unknown }>
    return rows.map((r) => String(r.email ?? '').toLowerCase()).filter((e) => e.includes('@'))
  } catch {
    return []
  }
}

/** The reach probe, when app mode could be used at all (shared with readiness). */
async function appReachNow(
  reg: AppRegistration | null,
  allowlist: string[],
  mailRead: AppMailRead | null,
  fresh?: boolean
): Promise<AppReach | null> {
  if (!reg || !allowlist.length || mailRead?.state !== 'granted') return null
  return appModeReach(reg, allowlist, await reachCandidates(allowlist), { fresh })
}

export async function mailboxStatus(opts: { fresh?: boolean } = {}): Promise<MailboxStatus> {
  const avail = mailboxesAvailable()
  if (!avail.available)
    return {
      ...avail,
      configured: false,
      listeners: 0,
      app_allowlist: [],
      app_allowlist_state: null,
      app_mail_read: null,
      app_reach: null,
      app_separate_registration: false,
      connections: []
    }
  const reg = await graphAppCredentials().catch(() => null)
  const configured = Boolean(reg?.tenant && reg.clientId && reg.secret)
  const connections = (await mailboxTablesReady(db)) ? await publicConnections() : []
  const allowState = await appAllowlistState(db)
  const allowlist = allowState.list
  const appReg =
    reg && configured && allowlist.length > 0
      ? await mailboxAppRegistration(async () => reg).catch(() => null)
      : null
  const appMailRead = appReg ? await appMailReadPermission(appReg, { fresh: opts.fresh }) : null
  const appReach = await appReachNow(appReg, allowlist, appMailRead, opts.fresh).catch(() => null)
  return {
    ...avail,
    configured,
    listeners: await import('../inbound-mail/listener.js').then((m) =>
      m.activeMailboxListenerCount()
    ),
    app_allowlist: allowlist,
    app_allowlist_state: allowState,
    app_mail_read: appMailRead,
    app_reach: appReach,
    app_separate_registration: separateAppRegistration(),
    connections
  }
}

async function publicConnections(): Promise<PublicMailboxConnection[]> {
  const failed = await failedCounts(db).catch(() => new Map<number, FailedCount>())
  return (await listConnections(db)).map((r) => publicConnection(r, failed))
}

/** Readiness `mailbox-read` (registered once at boot from server.ts). */
export function registerMailboxReadiness(): void {
  registerReadinessCheck({
    id: 'mailbox-read',
    label: 'Connected mailboxes are being read',
    group: 'Integrations',
    description:
      'Warns when a connected mailbox (Settings → Microsoft → Connected mailboxes) could not be read — usually the stored sign-in expired and the mailbox must be connected again — has messages no extension took after 5 attempts, or has not been read for 30 minutes while an extension listens. Passes while no mailbox is connected.',
    // Heavy (re-review N6): with app mode in use it asks Microsoft Graph (token + permissions),
    // so the stored answer is reused for the heavy TTL instead of calling Graph every 5 minutes.
    cost: 'heavy',
    run: async () => {
      if (!mailboxesAvailable().available)
        return { status: 'pass', detail: 'Not available in Nivaro Cloud.' }
      const rows = (await mailboxTablesReady(db)) ? await publicConnections() : null
      // Only listeners that act now (core inbound mail counts only while it is on), the same
      // count the read job uses.
      const { activeMailboxListenerCount } = await import('../inbound-mail/listener.js')
      const judged = judgeMailboxes(rows, { listeners: await activeMailboxListenerCount() })
      // App mode in use: does its permission reach past the list? (security review M4)
      const appInUse = (rows ?? []).some((c) => c.enabled && c.auth_mode === 'app')
      if (!appInUse) return judged
      const allowlist = (await appAllowlistState(db)).list
      const reg = await graphAppCredentials().catch(() => null)
      const appReg = reg ? await mailboxAppRegistration(async () => reg).catch(() => null) : null
      const mailRead = appReg ? await appMailReadPermission(appReg).catch(() => null) : null
      const reach = await appReachNow(appReg, allowlist, mailRead).catch(() => null)
      return withAppReach(judged, reach)
    }
  })
}

/** Readiness: a tenant-wide app permission is a warning of its own, beside any other. */
export function withAppReach(judged: ReadinessResult, reach: AppReach | null): ReadinessResult {
  if (reach?.state !== 'tenant_wide') return judged
  const line = TENANT_WIDE_WARNING
  if (judged.status === 'pass') return { status: 'warn', detail: line, blockers: [line] }
  return { ...judged, blockers: [...(judged.blockers ?? []), line] }
}
