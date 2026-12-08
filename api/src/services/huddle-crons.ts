import type { FastifyInstance } from 'fastify'
import { isMultiTenant, isNivaroCloud } from './deployment-mode.js'
import { type HuddleRedis, huddlePeers } from './huddle.js'
import { LIVE_ROOM, pokeHuddleLive } from './huddle-live.js'
import {
  defaultSessionRecorder,
  defaultSessionStore,
  retentionCutoff,
  type SessionRedis
} from './huddle-sessions.js'
import { type ProbeRedis, runHuddleProbe } from './huddle-turn-monitor.js'

/**
 * Huddle crons (#2849, #2850; review I-1). Like every cron they tick only where cronTicksEnabled();
 * Run now always works. Skipped in cloud mode (the Redis keys and the TURN servers are
 * per deployment there, not per tenant).
 *
 *  - huddle-turn-probe (every 5 min): a real TURN allocation against each configured url.
 *  - huddle-sessions-sweep (every 5 min): writes the session of a huddle whose last
 *    browser vanished without leaving, and tells the badge watchers.
 *  - huddle-sessions-prune (daily 03:50): drops sessions older than 180 days.
 *  - huddle-outside-reconcile (every 15 s, per app, not in cloud): the outside media server
 *    follows the roster (vendor calls).
 */
export function registerHuddleCrons(app: FastifyInstance): void {
  // Review I-1: the outside media server follows the roster (huddle-outside-reconcile.ts). On
  // the cron leader only (the cron plugin's Redis lease), once per app on a Hub shared
  // deployment (its keys, tag and settings are the app's); cloud has no calls with vendors.
  if (!isNivaroCloud()) {
    app.cron.schedule(
      'huddle-outside-reconcile',
      '*/15 * * * * *',
      async () => {
        const { outsideReconcilerFor } = await import('./huddle-outside-reconcile.js')
        await outsideReconcilerFor(app).sweep()
      },
      {
        quiet: true,
        idempotent: 'safe',
        description:
          'Keeps calls with vendors in step with who is in them: anyone on the outside media server without a live seat, or who may no longer call in that conversation, is removed, and leftover rooms of ended calls are closed.'
      }
    )
  }
  if (isMultiTenant()) return
  const redis = app.redis as unknown as HuddleRedis & SessionRedis & ProbeRedis

  app.cron.schedule('huddle-turn-probe', '*/5 * * * *', async () => {
    const r = await runHuddleProbe({ redis })
    if (!r.skipped && !r.sample.ok) {
      app.log.warn(`huddle-turn-probe: failing (${r.failures} in a row)`)
    }
  })

  app.cron.schedule('huddle-sessions-sweep', '*/5 * * * *', async () => {
    const sessions = defaultSessionRecorder(redis)
    const ended = await sessions.sweep(null, async (room) => {
      return (await huddlePeers(redis, null, room)).length === 0
    })
    if (ended) {
      app.log.info(`huddle-sessions: ${ended} abandoned session(s) closed`)
      pokeHuddleLive(app.io, LIVE_ROOM)
    }
  })

  app.cron.schedule('huddle-sessions-prune', '50 3 * * *', async () => {
    const n = await defaultSessionStore(redis).prune(null, retentionCutoff())
    if (n) app.log.info(`huddle-sessions: ${n} session(s) older than 180 days pruned`)
  })
}
