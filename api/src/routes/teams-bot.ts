import type { FastifyInstance, FastifyRequest } from 'fastify'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { linkTo } from '../services/app-links.js'
import { appSet } from '../services/app-state.js'
import { isNivaroCloud, perAppJobs } from '../services/deployment-mode.js'
import { bustNotifyPrefsCache } from '../services/notification-channels.js'
import { partnerSignInRefusal } from '../services/partner-accounts.js'
import { handleInvoke } from '../services/teams-bot/actions.js'
import { messageText, type TeamsActivity } from '../services/teams-bot/activity.js'
import { answerInTeams } from '../services/teams-bot/ask.js'
import { type AdaptiveCard, resultCard } from '../services/teams-bot/cards.js'
import { configuredAppId, getTeamsBotConfig, teamsBotSetup } from '../services/teams-bot/config.js'
import { connectCard } from '../services/teams-bot/connect-card.js'
import { sendActivity } from '../services/teams-bot/connector.js'
import { verifyConnectorToken } from '../services/teams-bot/jwt.js'
import {
  linkForUser,
  markLink,
  noteLinkInbound,
  readConnectToken,
  resolveTeamsUser,
  TeamsLinkTakenError,
  upsertLink
} from '../services/teams-bot/links.js'
import { buildTeamsPackage } from '../services/teams-bot/manifest.js'
import { teamsBotOrigin } from '../services/teams-bot/origin.js'
import { deliverTeams } from '../services/teams-bot/send.js'
import { readTeamsStat } from '../services/teams-bot/stats.js'
import { appKeyPart } from '../services/tenancy/credential-binding.js'
import { canSignIn, getUser } from '../services/users.js'
import type { User } from '../types.js'
import { NIVARO_VERSION } from '../version.js'

// POST /api/teams/messages is called by the Bot Connector, GET /api/teams/connect by a person's
// browser. Neither has a bearer: the first is authenticated by the Connector JWT (verified before
// anything else is read), the second reads the session itself.

const CARD = 'application/vnd.microsoft.card.adaptive'
const DEDUPE_TTL_S = 600
const LRU_MAX = 1000

// Per app: on a Hub shared deployment each app's bot hears its own conversations (copies of one
// app share ids). appKeyPart() is '' elsewhere, so the Redis key bytes are unchanged.
const seen = appSet<string>()
function rememberLocal(id: string): boolean {
  if (seen.has(id)) return false
  seen.add(id)
  if (seen.size > LRU_MAX) seen.delete(seen.values().next().value as string)
  return true
}

/** True the first time an activity id is seen (Teams re-sends when we are slow). */
async function firstTime(app: FastifyInstance, id: string): Promise<boolean> {
  const redis = (app as { redis?: { set: (...a: unknown[]) => Promise<unknown> } }).redis
  if (redis) {
    try {
      return (
        (await redis.set(`nvr:teams:act:${appKeyPart()}${id}`, '1', 'EX', DEDUPE_TTL_S, 'NX')) ===
        'OK'
      )
    } catch {
      // Redis trouble: fall through to this process's own memory.
    }
  }
  return rememberLocal(id)
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function page(status: number, text: string) {
  return {
    status,
    html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nivaro</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;text-align:center"><p>${esc(text)}</p></body></html>`
  }
}

async function reply(activity: TeamsActivity, card: AdaptiveCard): Promise<void> {
  if (!activity.serviceUrl || !activity.conversation?.id) return
  await sendActivity(activity.serviceUrl, activity.conversation.id, {
    attachments: [{ contentType: CARD, content: card }]
  })
}
// The handler's own `reply` (Fastify's) shadows this one there.
const replyTo = reply

/**
 * A Teams account joined to (or parted from) a Nivaro user: Teams commands and card actions act
 * as that user, so the join is an audit event like a sign-in method. Ids only; never blocks.
 */
async function logTeamsLink(
  userId: string,
  action: 'teams-link' | 'teams-unlink',
  how: 'sign_in' | 'entra_oid' | 'command' | 'self',
  req?: FastifyRequest
): Promise<void> {
  await logActivity({
    action,
    user: userId,
    collection: 'nivaro_users',
    item: userId,
    comment: how,
    ...(req ? { req } : {})
  }).catch(() => {})
}

const HELP =
  'Ask me anything about your records. Or type: my work (open My Work), mute 1h (pause Teams notifications for an hour), unmute, settings, link, unlink, help.'

async function setMute(userId: string, until: string | null): Promise<void> {
  const row = (await db('nivaro_users').where({ id: userId }).first('preferences')) as
    | { preferences?: string | Record<string, unknown> | null }
    | undefined
  const prefs =
    typeof row?.preferences === 'string'
      ? (JSON.parse(row.preferences) as Record<string, unknown>)
      : { ...((row?.preferences as Record<string, unknown>) ?? {}) }
  const np = { ...((prefs.notification_prefs as Record<string, unknown>) ?? {}) }
  if (until) np.teams_muted_until = until
  else delete np.teams_muted_until
  prefs.notification_prefs = np
  await db('nivaro_users')
    .where({ id: userId })
    .update({ preferences: JSON.stringify(prefs) })
  bustNotifyPrefsCache(userId)
}

async function handleMessage(app: FastifyInstance, activity: TeamsActivity): Promise<void> {
  const oid = activity.from?.aadObjectId
  const tenantId = activity.channelData?.tenant?.id ?? ''
  if (!oid) return
  // Bookkeeping only: neither a throw nor a rejection may stop the message being handled.
  try {
    void Promise.resolve(noteLinkInbound(oid)).catch(() => undefined)
  } catch {
    // ignored
  }
  const who = await resolveTeamsUser(oid, tenantId)
  if (!who.user) {
    await reply(activity, connectCard(oid, tenantId))
    return
  }
  const user = who.user as User
  // Keep the 1:1 conversation fresh so notifications reach this chat.
  if (activity.conversation?.conversationType === 'personal' && activity.conversation.id) {
    if (!who.link || who.link.conversation_id !== activity.conversation.id) {
      await upsertLink(user.id, {
        aadObjectId: oid,
        tenantId,
        conversationId: activity.conversation.id,
        serviceUrl: activity.serviceUrl ?? null,
        linkedBy: 'entra_oid'
      })
      // A first link (matched by Microsoft account); a refreshed conversation is not one.
      if (!who.link) await logTeamsLink(user.id, 'teams-link', 'entra_oid')
    }
  }

  const text = messageText(activity)
  switch (text.toLowerCase()) {
    case 'help':
      return reply(activity, resultCard(HELP))
    case 'my work':
      return reply(
        activity,
        resultCard(
          'Your open work is waiting in My Work.',
          await linkTo('my_work', {}, { recipientUserId: user.id })
        )
      )
    case 'settings':
      return reply(
        activity,
        resultCard(
          'Choose which notifications reach Teams under Profile → Notification rules.',
          await linkTo('profile', {}, { recipientUserId: user.id })
        )
      )
    case 'mute 1h': {
      await setMute(user.id, new Date(Date.now() + 60 * 60 * 1000).toISOString())
      return reply(activity, resultCard('Teams notifications are muted for 1 hour.'))
    }
    case 'unmute':
      await setMute(user.id, null)
      return reply(activity, resultCard('Teams notifications are back on.'))
    case 'link':
      return reply(activity, resultCard('Your Teams account is connected to Nivaro.'))
    case 'unlink':
      await markLink(oid, 'unlinked')
      await logTeamsLink(user.id, 'teams-unlink', 'command')
      return reply(
        activity,
        resultCard(
          'Disconnected. You will not get Nivaro notifications here. Message me to connect again.'
        )
      )
    default:
      return answerInTeams(app, activity, user)
  }
}

async function handleInstall(activity: TeamsActivity): Promise<void> {
  const oid = activity.from?.aadObjectId
  const tenantId = activity.channelData?.tenant?.id ?? ''
  if (!oid) return
  const who = await resolveTeamsUser(oid, tenantId)
  if (!who.user) {
    await reply(activity, connectCard(oid, tenantId))
    return
  }
  await upsertLink(who.user.id, {
    aadObjectId: oid,
    tenantId,
    conversationId: activity.conversation?.id ?? null,
    serviceUrl: activity.serviceUrl ?? null,
    linkedBy: 'entra_oid'
  })
  if (!who.link) await logTeamsLink(who.user.id, 'teams-link', 'entra_oid')
  const first = who.user.first_name?.trim() || 'there'
  await reply(
    activity,
    resultCard(
      `Hi ${first}. You'll get your Nivaro notifications here once you turn Teams on under Profile → Notification rules. Ask me anything about your records, or type help.`
    )
  )
}

/** The person-facing routes exist only where the bot is on (never in Nivaro Cloud; on a Hub
 *  shared deployment, per app). */
async function botAvailable(): Promise<boolean> {
  if (isNivaroCloud()) return false
  return (await getTeamsBotConfig()).enabled
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

const TEST_TEXT: Record<string, string> = {
  sent: 'Test message sent. Check your Teams chat with the bot.',
  not_connected:
    'You have not connected Teams yet. Open the bot in Teams, send it a message, and finish the sign-in link.',
  disabled:
    'The Teams bot is off here (or this instance is in Teams test mode), so nothing was sent.',
  failed: 'Teams refused the message. The status strip shows the last error.'
}

export async function teamsBotRoutes(app: FastifyInstance) {
  // ─── Admin: status, test message, app package (off in Nivaro Cloud; per app on shared) ───
  app.get('/status', { preHandler: requireAdmin }, async (_req, reply) => {
    if (isNivaroCloud()) return reply.code(404).send({ error: 'Not found' })
    const cfg = await getTeamsBotConfig()
    const setup = await teamsBotSetup()
    const links = (await db('nivaro_teams_links')
      .where({ status: 'active' })
      .count({ n: '*' })
      .first()) as { n?: number | string } | undefined
    const inbound = (await db('nivaro_teams_links').max({ at: 'last_inbound_at' }).first()) as
      | { at?: Date | string | null }
      | undefined
    const err = (await db('nivaro_teams_links')
      .whereNotNull('last_error')
      .orderBy('id', 'desc')
      .first('last_error')) as { last_error?: string } | undefined
    const at = inbound?.at ? new Date(inbound.at as string | Date).toISOString() : null
    return {
      enabled: cfg.enabled,
      reason: cfg.reason ?? null,
      // What is saved, whether or not the switch is on. The secret itself is never returned.
      source: setup?.source ?? null,
      app_type: setup?.appType ?? cfg.appType,
      app_id_set: !!setup?.appId,
      secret_set: !!setup?.appSecret,
      tenant_id: setup?.tenantId ?? '',
      linked: Number(links?.n ?? 0),
      sent_today: await readTeamsStat(app, 'sent'),
      failed_today: await readTeamsStat(app, 'failed'),
      last_inbound_at: at,
      last_error: err?.last_error ?? null
    }
  })

  // ─── Self: disconnect my own Teams link (never anyone else's) ───
  app.delete('/link', { preHandler: requireAuth }, async (req, reply) => {
    if (!(await botAvailable())) return reply.code(404).send({ error: 'Not found' })
    const link = await linkForUser((req.user as User).id)
    if (!link) return reply.code(404).send({ error: 'Teams is not connected', code: 'NOT_LINKED' })
    await markLink(link.aad_object_id, 'unlinked')
    await logTeamsLink((req.user as User).id, 'teams-unlink', 'self', req)
    return reply.send({ data: { status: 'unlinked' } })
  })

  app.post('/test', { preHandler: requireAdmin }, async (req, reply) => {
    if (isNivaroCloud()) return reply.code(404).send({ error: 'Not found' })
    const outcome = await deliverTeams(
      app,
      (req.user as User).id,
      resultCard('This is a test message from Nivaro. The Teams bot can reach you.')
    )
    return { outcome, message: TEST_TEXT[outcome] ?? outcome }
  })

  app.get('/package', { preHandler: requireAdmin, compress: false }, async (_req, reply) => {
    if (isNivaroCloud()) return reply.code(404).send({ error: 'Not found' })
    const appId = await configuredAppId()
    if (!appId)
      return reply
        .code(409)
        .send({ error: 'Save the app (client) ID first', code: 'NOT_CONFIGURED' })
    // The app's own origin on a Hub shared deployment (the package's valid domain and developer
    // URL); PUBLIC_URL / ADMIN_URL self-hosted, as before.
    const origin = teamsBotOrigin()
    if (perAppJobs() && !origin)
      return reply
        .code(409)
        .send({ error: 'This app has no address on this deployment', code: 'NO_ORIGIN' })
    const publicHost = hostOf(origin)
    const adminHost = perAppJobs() ? publicHost : hostOf(config.ADMIN_URL)
    const row = (await db('nivaro_settings').first('environment_label')) as
      | { environment_label?: string | null }
      | undefined
    const env =
      String(row?.environment_label || process.env.NODE_ENV || 'production')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'production'
    const buf = buildTeamsPackage({
      appId,
      name: 'Nivaro',
      shortDescription: 'Notifications and questions about your Nivaro records',
      fullDescription:
        'Get your Nivaro notifications in Teams, approve or reject from the card, and ask questions about your records. Everything you see in Teams is limited to what your Nivaro account may see.',
      publicHost,
      extraDomains: adminHost && adminHost !== publicHost ? [adminHost] : [],
      developerUrl: origin,
      version: NIVARO_VERSION
    })
    return reply
      .header('content-type', 'application/zip')
      .header('content-disposition', `attachment; filename="nivaro-teams-${env}.zip"`)
      .send(buf)
  })

  app.post('/messages', async (req, reply) => {
    const cfg = await getTeamsBotConfig()
    if (!cfg.enabled) return reply.code(404).send({ error: 'Not found' })
    const activity = (req.body && typeof req.body === 'object' ? req.body : {}) as TeamsActivity
    const verdict = await verifyConnectorToken(req.headers.authorization, activity, cfg)
    if (!verdict.ok) {
      req.log.warn({ reason: verdict.reason }, 'teams bot: refused')
      return reply.code(401).send({ error: 'Unauthorized' })
    }
    // Everything this call writes (invoke and the background message handling, which keeps this
    // request's trace context) is tagged auth_method 'teams' in nivaro_activity; origin stays
    // 'person' — the linked person acted, through Teams.
    req.authMethod = 'teams'

    switch (activity.type) {
      case 'invoke': {
        if (activity.name !== 'adaptiveCard/action') return reply.code(200).send({})
        const card = await handleInvoke(app, activity)
        return reply.code(200).send({ statusCode: 200, type: CARD, value: card })
      }
      case 'message': {
        // Activity ids are unique per conversation, not globally.
        const key = activity.id ? `${activity.conversation?.id ?? ''}:${activity.id}` : ''
        if (!key || !(await firstTime(app, key))) return reply.code(200).send({})
        void Promise.resolve()
          .then(() => handleMessage(app, activity))
          .catch(async (err) => {
            // Name only: the error may carry the question or the answer.
            req.log.error(
              { error: (err as Error)?.name, status: (err as { status?: number })?.status },
              'teams bot: message handling failed'
            )
            await replyTo(
              activity,
              resultCard('Something went wrong answering that. Try again in a minute.')
            ).catch(() => undefined)
          })
        return reply.code(200).send({})
      }
      case 'conversationUpdate': {
        const botId = activity.recipient?.id
        const added = (activity.membersAdded ?? []).some((m) => m.id && m.id === botId)
        if (added && activity.conversation?.conversationType === 'personal') {
          try {
            await handleInstall(activity)
          } catch (err) {
            req.log.error({ err }, 'teams bot: install handling failed')
          }
        }
        return reply.code(200).send({})
      }
      case 'installationUpdate': {
        if (
          activity.action === 'remove' &&
          activity.from?.aadObjectId &&
          activity.conversation?.conversationType === 'personal'
        ) {
          try {
            await markLink(activity.from.aadObjectId, 'uninstalled')
          } catch (err) {
            req.log.error({ err }, 'teams bot: uninstall handling failed')
          }
        }
        return reply.code(200).send({})
      }
      default:
        return reply.code(200).send({})
    }
  })

  app.get<{ Querystring: { t?: string } }>('/connect', async (req, reply) => {
    const send = (p: { status: number; html: string }) =>
      reply.code(p.status).type('text/html; charset=utf-8').send(p.html)
    if (!(await botAvailable())) return send(page(404, 'Teams is not set up here.'))
    const token = readConnectToken(String(req.query?.t ?? ''))
    if (!token)
      return send(page(400, 'This link has expired. Message the bot again for a new one.'))

    const session = (
      req as { session?: { userId?: string; partnerHost?: string; partnerSetup?: boolean } }
    ).session
    // A session that signed in on a partner host is not a sign-in here; nor a partner account
    // (services/partner-accounts.ts partnerSignInRefusal).
    const userId =
      session?.userId &&
      !(await partnerSignInRefusal({ host: null, userId: session.userId, session }))
        ? session.userId
        : undefined
    if (!userId) {
      const origin = teamsBotOrigin()
      const back = `${origin}/api/teams/connect?t=${encodeURIComponent(String(req.query.t))}`
      return reply.redirect(`${origin}/api/auth/login?returnTo=${encodeURIComponent(back)}`)
    }
    const user = await getUser(userId)
    if (!user || !canSignIn(user)) return send(page(403, 'This account cannot be connected.'))
    const oid = String((user as { entra_oid?: string | null }).entra_oid ?? '')
      .trim()
      .toLowerCase()
    if (!oid) return send(page(400, 'Sign in with Microsoft first, then open this link again.'))
    // The safety check: the Teams person in the token must be this Microsoft account.
    if (oid !== token.aadObjectId.toLowerCase())
      return send(page(403, 'This link belongs to a different Microsoft account.'))
    try {
      await upsertLink(user.id, {
        aadObjectId: token.aadObjectId,
        tenantId: token.tenantId,
        conversationId: null,
        serviceUrl: null,
        linkedBy: 'sign_in'
      })
    } catch (err) {
      if (err instanceof TeamsLinkTakenError)
        return send(page(403, 'This Teams account is already linked to another Nivaro user.'))
      req.log.error({ message: (err as Error)?.message }, 'teams bot: connect failed')
      return send(page(500, 'Something went wrong linking Teams. Try again in a minute.'))
    }
    await logTeamsLink(user.id, 'teams-link', 'sign_in', req)
    return send(page(200, 'Teams connected. You can close this tab.'))
  })
}
