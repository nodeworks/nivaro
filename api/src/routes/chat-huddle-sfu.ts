import type { FastifyInstance } from 'fastify'
import type { Server } from 'socket.io'
import { authenticate, requireAdmin } from '../middleware/authenticate.js'
import { canSeeRoom } from '../services/chat.js'
import { outsideReadOnlyFor } from '../services/chat-outside-rules.js'
import {
  defaultHuddleDeps,
  type HuddleRedis,
  huddleMode,
  huddlePeers,
  huddleRoomKind,
  huddleSession,
  setHuddleStaleEvictor,
  staleEvictorFor
} from '../services/huddle.js'
import { huddleCloudMode, platformDestinations } from '../services/huddle-destinations.js'
import { isOutsideRoom, OUTSIDE_MEDIA_OFF_ERROR } from '../services/huddle-outside.js'
import { outsideTokenRoom } from '../services/huddle-seat.js'
import { getHuddleSettings, outsideSfuServer, sfuConfigured } from '../services/huddle-settings.js'
import {
  mintJoinToken,
  mintOutsideJoinToken,
  probeLiveKit,
  sfuCreateRoom,
  sfuDeleteRoom,
  sfuTokenDecision
} from '../services/huddle-sfu.js'
import { getIo } from '../services/io-holder.js'
import { currentTenantKey, tenantScopedRoom } from '../services/tenant-rooms.js'

/**
 * Large huddles (#2859) over REST — registered under /chat/huddle next to the
 * mesh routes:
 *   GET /sfu-token?room=&socket=[&relay=1]  a LiveKit access token for the huddle's SFU room (an outside
 *                                 room: the outside server's two-minute token, relay_only: true, only with relay=1 — else 409
 *                                 UPDATE_NEEDED, review I-2). Gated like
 *                                 every huddle read (canSeeRoom), then by the huddle being ON
 *                                 the SFU right now, and by presence: the socket must already
 *                                 be in the room's huddle as this person (sfuTokenDecision).
 *                                 The room name is bound to the huddle session, so a token from
 *                                 an earlier huddle in the same room opens nothing.
 *   GET /settings/test-sfu        admin: is the SAVED media server reachable with the saved
 *                                 key/secret (lists rooms through its API; nothing is created)
 *   GET /settings/test-outside-sfu  admin: the same for the outside-room (vendor) media server;
 *                                 404 in cloud mode (no partner hosts there)
 * The API secret is read from the settings row and only ever used to sign; it is never in a
 * response or a log line. Leaving, going stale or losing room access also removes the person
 * from the LiveKit room server-side (services/huddle.ts), since a connection outlives its token.
 */
export async function chatHuddleSfuRoutes(app: FastifyInstance) {
  app.addHook('preHandler', authenticate)
  // A REST roster read (presence, this token route) prunes stale browsers too: install the
  // evictor here so a process that has served no socket yet still tells the SFU.
  setHuddleStaleEvictor(staleEvictorFor(defaultHuddleDeps(app)))

  app.get('/sfu-token', async (req, reply) => {
    const q = req.query as { room?: string; socket?: string; relay?: string }
    const room = String(q.room ?? '')
    const socket = typeof q.socket === 'string' ? q.socket.slice(0, 64) : ''
    if (huddleRoomKind(room) !== 'ok' || !socket) {
      return reply.code(400).send({ error: 'A huddle room and your socket id are required' })
    }
    const user = req.user!
    if (!(await canSeeRoom(user, room))) return reply.code(404).send({ error: 'Not found' })
    const s = await getHuddleSettings()
    // An outside room (vendor chat part 2) only ever uses the outside media server, and its
    // token is the short, relay-only one; not set up = 404, never the internal server.
    // One lookup decides; the outside branch only ever signs with the outside server.
    const outside = await isOutsideRoom(room)
    const outsideServer = outside ? outsideSfuServer(s) : null
    if (outside && !outsideServer) return reply.code(404).send({ error: OUTSIDE_MEDIA_OFF_ERROR })
    // Review I-2: an outside call is relay only for staff too — only a client that says it
    // connects relay only (`relay=1`, the new shared client) gets its token; an older app is told
    // to update instead of connecting without relay.
    if (outside && q.relay !== '1') {
      return reply.code(409).send({
        code: 'UPDATE_NEEDED',
        reason: 'update-needed',
        error: 'Update the app to join calls with vendors'
      })
    }
    // An outside room that went read-only for this person takes no call: no fresh token (the
    // next ping drops the seat).
    if (outside && (await outsideReadOnlyFor(room, String(user.id)))) {
      return reply
        .code(409)
        .send({ code: 'OUTSIDE_READ_ONLY', error: 'Calls are off in this conversation' })
    }
    const tenant = currentTenantKey() || null
    const redis = app.redis as unknown as HuddleRedis
    const [mode, session, peers] = await Promise.all([
      huddleMode(redis, tenant, room),
      huddleSession(redis, tenant, room),
      huddlePeers(redis, tenant, room)
    ])
    const d = sfuTokenDecision({
      enabled: s.enabled,
      sfu: outside ? true : sfuConfigured(s),
      mode,
      session,
      peers,
      userId: String(user.id),
      socket
    })
    if (!d.ok) return reply.code(d.status).send({ error: d.error })
    if (outsideServer) {
      // A token names only the call's RECORDED room; a live call with no record is moved to a
      // fresh, recorded room first (never a guess); nothing recorded = no token (fail closed).
      const live = (getIo() ?? (app as { io?: unknown }).io) as Pick<Server, 'to'> | undefined
      const io = {
        to: (r: string) => (live ? live.to(r) : { emit: () => true })
      } as unknown as Pick<Server, 'to'>
      // A token for a session other than the one judged above is judged again (access,
      // read-only, seat) for that session before any room is made or named.
      const rejudge = async (next: string) => {
        if (!(await canSeeRoom(user, room))) return false
        if (await outsideReadOnlyFor(room, String(user.id))) return false
        const now = await huddlePeers(redis, tenant, room)
        return sfuTokenDecision({
          enabled: s.enabled,
          sfu: true,
          mode: 'sfu',
          session: next,
          peers: now,
          userId: String(user.id),
          socket
        }).ok
      }
      // The room is made on the media server (auto_create is off there) before the final
      // session check, so a move landing in between can never revive a closed room (review M-a).
      const target = await outsideTokenRoom(
        io,
        {
          scopedRoom: async (r) => tenantScopedRoom(r),
          scopedRoomNow: (r) => tenantScopedRoom(r),
          tenantNow: () => tenant
        },
        defaultHuddleDeps(app),
        room,
        d.session,
        {
          rejudge,
          create: (name) => sfuCreateRoom(outsideServer, name),
          destroy: (name) => sfuDeleteRoom(outsideServer, name)
        }
      ).catch(() => ({ ok: false as const, why: 'busy' as const }))
      if (!target.ok) {
        // M-b: a request that lost a move race asks again (the shared client retries once).
        if (target.why === 'moved')
          return reply.code(409).send({ code: 'MOVED', error: 'The call moved. Ask again.' })
        if (target.why === 'refused') return reply.code(404).send({ error: 'Not found' })
        return reply.code(503).send({ error: 'The huddle service is unavailable right now' })
      }
      const roomName = target.name
      return reply.send({
        data: mintOutsideJoinToken({
          server: outsideServer,
          tenant,
          room,
          session: target.session,
          userId: String(user.id),
          seat: socket,
          name: d.me.name,
          roomName
        })
      })
    }
    const minted = mintJoinToken({
      apiKey: s.livekit_api_key as string,
      apiSecret: s.livekit_api_secret as string,
      tenant,
      room,
      session: d.session,
      userId: String(user.id),
      socket,
      name: d.me.name
    })
    return reply.send({ data: { url: s.livekit_url, ...minted } })
  })

  app.get('/settings/test-sfu', { preHandler: requireAdmin }, async (_req, reply) => {
    // Cloud mode: the platform's media server or nothing (huddle-destinations.ts).
    if (huddleCloudMode() && !platformDestinations().livekit_url) {
      return reply.code(404).send({ error: 'Not found' })
    }
    const s = await getHuddleSettings()
    if (!sfuConfigured(s)) return reply.send({ data: { ok: false, reason: 'not-configured' } })
    const result = await probeLiveKit({
      livekit_url: s.livekit_url as string,
      livekit_api_key: s.livekit_api_key as string,
      livekit_api_secret: s.livekit_api_secret as string
    })
    return reply.send({ data: result })
  })

  app.get('/settings/test-outside-sfu', { preHandler: requireAdmin }, async (_req, reply) => {
    // Partner hosts (and so calls with vendors) are refused in cloud mode.
    if (huddleCloudMode()) return reply.code(404).send({ error: 'Not found' })
    const server = outsideSfuServer(await getHuddleSettings())
    if (!server) return reply.send({ data: { ok: false, reason: 'not-configured' } })
    return reply.send({ data: await probeLiveKit(server) })
  })
}
