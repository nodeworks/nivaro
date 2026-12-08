import type { FastifyInstance } from 'fastify'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { canSeeRoom } from '../services/chat.js'
import { OUTSIDE_ROOM_RE } from '../services/chat-outside.js'
import { type HuddleRedis, huddlePeers, huddleRoomKind } from '../services/huddle.js'
import {
  destinationPatchError,
  huddleCloudMode,
  iceProbeAllowed
} from '../services/huddle-destinations.js'
import { closeOldOutsideCalls } from '../services/huddle-outside.js'
import { outsidePrefixes, recordedOutsideRooms } from '../services/huddle-outside-rooms.js'
import { defaultSessionStore, type SessionRedis } from '../services/huddle-sessions.js'
import {
  bustHuddleSettingsCache,
  getHuddleSettings,
  iceServersFor,
  iceServersFrom,
  maskHuddleSettings,
  mergeHuddlePatch,
  OUTSIDE_MAX_PARTICIPANTS,
  outsideSameServer,
  saveHuddleSettings
} from '../services/huddle-settings.js'
import { announceHuddleSettingsChange } from '../services/huddle-settings-bus.js'
import {
  huddleProbeStatus,
  type ProbeRedis,
  runHuddleProbe
} from '../services/huddle-turn-monitor.js'
import { INSTANCE_ID } from '../services/instance-roster.js'
import { currentTenantKey } from '../services/tenant-rooms.js'

/**
 * Huddles (#2457) over REST — registered under /chat/huddle:
 *   GET  /ice?room=      the signed-in person's ICE servers; a TURN credential is minted only
 *                        for a huddle-capable room the person can see, and nothing while off
 *   GET  /presence?room= who is in the room's huddle (canSeeRoom-gated, like every room read)
 *   GET  /settings       admin: this instance's STUN/TURN settings, secrets masked
 *   GET  /settings/turn-health, POST /settings/turn-health/run  admin: the TURN probe (#2850)
 *   PATCH /settings      admin: save; a masked secret re-submitted keeps the stored value
 *   GET  /settings/test-ice  admin: the SAVED servers with a two-minute TURN credential, for
 *                        the Settings → Huddles connection test (works while huddles are off)
 */
export async function chatHuddleRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)

  app.get('/ice', async (req, reply) => {
    const raw = String((req.query as { room?: string }).room ?? '')
    const room = huddleRoomKind(raw) === 'ok' ? raw : null
    // Outside rooms (vendor chat part 2): media goes only through the outside media server and
    // its relay — the internal STUN/TURN is never handed out for one.
    // Judged on the key's shape alone (no lookup): the answer never tells whether such a room
    // exists.
    if (room && OUTSIDE_ROOM_RE.test(room)) {
      const s = await getHuddleSettings()
      return reply.send({
        data: {
          enabled: s.enabled,
          iceServers: [],
          ttl_s: 86_400,
          max_participants: OUTSIDE_MAX_PARTICIPANTS,
          relay_only: true
        }
      })
    }
    const data = await iceServersFor(String(req.user!.id), room, (r) => canSeeRoom(req.user!, r))
    return reply.send({ data })
  })

  app.get('/presence', async (req, reply) => {
    const room = String((req.query as { room?: string }).room ?? '')
    if (huddleRoomKind(room) !== 'ok') return reply.send({ data: { room, peers: [] } })
    if (!(await canSeeRoom(req.user!, room))) return reply.code(404).send({ error: 'Not found' })
    const tenant = currentTenantKey()
    const peers = await huddlePeers(app.redis as unknown as HuddleRedis, tenant || null, room)
    return reply.send({ data: { room, peers } })
  })

  app.get('/settings', { preHandler: requireAdmin }, async (_req, reply) => {
    // outside_available: calls with vendors can be set up here (never in cloud mode).
    return reply.send({
      data: {
        ...maskHuddleSettings(await getHuddleSettings()),
        outside_available: !huddleCloudMode()
      }
    })
  })

  app.get('/settings/test-ice', { preHandler: requireAdmin }, async (req, reply) => {
    const saved = await getHuddleSettings()
    const iceServers = iceServersFrom({ ...saved, turn_ttl_s: 120 }, String(req.user!.id))
    return reply.send({ data: { iceServers } })
  })

  // #2850 — the TURN probe's health strip: last result, a day of history, credential facts.
  app.get('/settings/turn-health', { preHandler: requireAdmin }, async (_req, reply) => {
    const status = await huddleProbeStatus(app.redis as unknown as ProbeRedis)
    let longest = 0
    try {
      const redis = app.redis as unknown as HuddleRedis & SessionRedis
      const rows = await defaultSessionStore(redis).read(
        currentTenantKey() || null,
        new Date(Date.now() - 30 * 24 * 3600_000)
      )
      longest = Math.round(Math.max(0, ...rows.map((r) => r.duration_s)) / 60)
    } catch {
      /* no history yet */
    }
    return reply.send({ data: { ...status, longest_huddle_minutes: longest } })
  })

  app.post('/settings/turn-health/run', { preHandler: requireAdmin }, async (_req, reply) => {
    // Cloud mode: only the platform's servers are ever dialled; none set = nothing to probe.
    if (!iceProbeAllowed()) return reply.code(404).send({ error: 'Not found' })
    // A shared deployment dials an app's servers only through the checked, pinned resolver
    // (huddle-destinations.ts guardedIceLookup); a refused address is that url's failed result.
    const r = await runHuddleProbe({ redis: app.redis as unknown as ProbeRedis })
    return reply.send({
      data: r.skipped ? { skipped: true } : { skipped: false, sample: r.sample }
    })
  })

  app.patch('/settings', { preHandler: requireAdmin }, async (req, reply) => {
    const refused = destinationPatchError(req.body)
    if (refused) return reply.code(400).send({ error: refused, code: 'HUDDLE_DESTINATION' })
    // Vendor chat part 2: calls with vendors never use the internal media server. Judged on the
    // settings as they would be saved (a patch may name only one of the two addresses).
    bustHuddleSettingsCache()
    const before = await getHuddleSettings()
    if (outsideSameServer(mergeHuddlePatch(before, req.body))) {
      return reply.code(400).send({
        code: 'OUTSIDE_MEDIA_SAME_SERVER',
        error: 'Calls with vendors need their own media server, not the internal one'
      })
    }
    const next = await saveHuddleSettings(req.body)
    // The outside media server cleared or changed: every replica stops minting for the old one at
    // once, and everyone still on it is dropped now and again until any token a stale replica
    // minted has run out, with its old credentials — afterwards nothing could evict them
    // (best-effort, logged; huddle-outside.ts closeOldOutsideCalls).
    // Every other replica drops its cached copy at once (huddle-settings-bus.ts).
    const announce = (oldServer: string | null) =>
      announceHuddleSettingsChange(app.redis as never, {
        t: currentTenantKey(),
        i: INSTANCE_ID,
        o: oldServer
      })
    // Rooms made before a tag change (recorded names, the previous tag) are closed too.
    const redis = app.redis as unknown as HuddleRedis
    const tenant = currentTenantKey() || null
    const known = async () => ({
      prefixes: await outsidePrefixes(redis, tenant),
      names: (await recordedOutsideRooms(redis, tenant)).map((r) => r.name)
    })
    if (
      !closeOldOutsideCalls(before, next, (obj, msg) => req.log.warn(obj, msg), {
        announce,
        known
      })
    )
      announce(null)
    await logActivity({
      action: 'update',
      collection: 'nivaro_settings_overrides',
      item: 'huddle',
      user: req.user?.id,
      req,
      comment: `Huddle settings: ${next.enabled ? 'on' : 'off'}, ${next.turn_urls.length} TURN url(s)`
    })
    return reply.send({
      data: { ...maskHuddleSettings(next), outside_available: !huddleCloudMode() }
    })
  })
}
