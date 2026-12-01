import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { requireAuth } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { appNowForAuth } from '../services/chaos/clock.js'
import { DASHBOARDS_SHARE_PUBLIC } from '../services/core-permissions/admin-abilities.js'
import { computeWidgetData } from '../services/dashboard-widgets.js'
import { clientGoneSignal, gateServerTiming, sharedGatedRead } from '../services/read-gate.js'
import { hasPermission } from '../services/special-permissions.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import type { User } from '../types.js'

/**
 * Public dashboard share links.
 *
 * Owner (or admin) mints a token URL for a dashboard; anyone with the link
 * sees a read-only render. Widget data resolves server-side with no viewer to
 * permission-check — same "creator configured it, served to every viewer"
 * model as widget feeds and record share links. Curation-not-security.
 */

interface LinkRow {
  id: number
  dashboard: string
  token: string
  expires_at: Date | null
  is_active: boolean
  view_count: number
  created_by: string | null
}

async function ownedDashboard(
  req: { user?: { id: string } | null; isAdmin?: boolean },
  dashboardId: string
): Promise<
  { error: 404 | 403 } | { error?: undefined; dash: { id: string; user: string; name: string } }
> {
  const dash = (await db('nivaro_dashboards').where({ id: dashboardId }).first()) as
    | { id: string; user: string; name: string }
    | undefined
  if (!dash) return { error: 404 }
  if (!req.isAdmin && dash.user !== req.user?.id) return { error: 403 }
  return { dash }
}

/**
 * M19 (security audit 2026-10-27) — a public link's widget figures are computed at most once
 * per PUBLIC_LINK_CACHE_S seconds (default 60; 0 = every view) per link: anonymous viewers
 * get the cached answer, concurrent misses share ONE run, and that run holds a heavy-read
 * slot. The link's own checks (active, expiry, creator) still run on every view.
 */
export function publicLinkCacheS(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.PUBLIC_LINK_CACHE_S
  if (v === undefined || String(v).trim() === '') return 60
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 60
}

/** Redis + single-flight key of a link's rendered widgets (tenant first, as every key). */
export function publicLinkCacheKey(linkId: number, tenant: string = currentTenantKey()): string {
  return `dlpub:${tenant || '-'}:${linkId}`
}

export async function dashboardLinkRoutes(app: FastifyInstance) {
  app.post<{ Body: { dashboard_id?: string; expires_in_days?: number | null } }>(
    '/',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { dashboard_id, expires_in_days } = req.body ?? {}
      if (!dashboard_id) return reply.code(400).send({ error: 'dashboard_id is required' })
      // "Share dashboards publicly" (special permission, every role on day one): someone
      // Removed from it, or a role it was taken from, makes no new public links. Existing links,
      // the list and Revoke are unchanged.
      if (!req.isAdmin && !(await hasPermission(req.user, DASHBOARDS_SHARE_PUBLIC, req)))
        return reply.code(403).send({
          error: 'You cannot make public links to dashboards',
          code: 'PERMISSION_REQUIRED'
        })
      const owned = await ownedDashboard(req, dashboard_id)
      if (owned.error) {
        return reply
          .code(owned.error)
          .send({ error: owned.error === 404 ? 'Dashboard not found' : 'Forbidden' })
      }

      const token = randomBytes(24).toString('hex')
      const expiresAt =
        expires_in_days && expires_in_days > 0
          ? new Date(Date.now() + expires_in_days * 86_400_000)
          : null
      const [row] = await db('nivaro_dashboard_links')
        .insert({
          dashboard: dashboard_id,
          token,
          expires_at: expiresAt,
          is_active: true,
          created_by: req.user!.id,
          created_at: new Date()
        })
        .returning('id')
      const id = typeof row === 'object' ? (row as { id: number }).id : row

      await logActivity({
        action: 'dashboard-link-create',
        collection: 'nivaro_dashboards',
        item: dashboard_id,
        user: req.user!.id,
        comment: `Public link ${id}${expiresAt ? ` expires ${expiresAt.toISOString()}` : ''}`
      })

      return reply.send({ data: { id, token, url: `/d/${token}`, expires_at: expiresAt } })
    }
  )

  app.get<{ Params: { dashboardId: string } }>(
    '/for/:dashboardId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const owned = await ownedDashboard(req, req.params.dashboardId)
      if (owned.error) {
        return reply
          .code(owned.error)
          .send({ error: owned.error === 404 ? 'Dashboard not found' : 'Forbidden' })
      }
      const rows = (await db('nivaro_dashboard_links')
        .where({ dashboard: req.params.dashboardId })
        .orderBy('created_at', 'desc')) as LinkRow[]
      return reply.send({
        data: rows.map((r) => ({
          id: r.id,
          token: r.token,
          url: `/d/${r.token}`,
          expires_at: r.expires_at,
          is_active: r.is_active,
          view_count: r.view_count
        }))
      })
    }
  )

  app.delete<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requireAuth },
    async (req, reply) => {
      const row = (await db('nivaro_dashboard_links')
        .where({ id: Number(req.params.id) })
        .first()) as LinkRow | undefined
      if (!row) return reply.code(404).send({ error: 'Not found' })
      const owned = await ownedDashboard(req, row.dashboard)
      if (owned.error) return reply.code(403).send({ error: 'Forbidden' })
      await db('nivaro_dashboard_links').where({ id: row.id }).del()
      await logActivity({
        action: 'dashboard-link-revoke',
        collection: 'nivaro_dashboards',
        item: row.dashboard,
        user: req.user!.id,
        comment: `Public link ${row.id} revoked`
      })
      return reply.send({ data: { revoked: true } })
    }
  )

  // ── Public renderer feed — no auth ─────────────────────────────────────────
  app.get<{ Params: { token: string } }>('/public/:token', async (req, reply) => {
    const token = req.params.token
    if (!/^[a-f0-9]{48}$/.test(token)) return reply.code(404).send({ error: 'Not found' })
    const link = (await db('nivaro_dashboard_links').where({ token }).first()) as
      | LinkRow
      | undefined
    if (!link || !link.is_active) return reply.code(404).send({ error: 'Not found' })
    if (link.expires_at && new Date(link.expires_at).getTime() < appNowForAuth()) {
      return reply.code(410).send({ error: 'This link has expired' })
    }

    const dashboard = (await db('nivaro_dashboards').where({ id: link.dashboard }).first()) as
      | { id: string; name: string; user: string | null }
      | undefined
    if (!dashboard) return reply.code(404).send({ error: 'Not found' })

    const widgets = (await db('nivaro_dashboard_widgets')
      .where({ dashboard: dashboard.id })
      .orderBy('row')
      .orderBy('col')) as Array<{
      id: string
      type: string
      title: string | null
      collection: string | null
      field: string | null
      col: number
      row: number
      width: number
      height: number
    }>

    // A public link shows what the dashboard's OWNER can see — the person who controls its
    // widgets — never more: an administrator who minted a link on someone else's dashboard
    // lends no rights to it. The link itself stays valid only while its creator is active and
    // still the owner or an administrator (only they can mint one; created_by is always the
    // minting user and no route changes it). An invalid link or an inactive owner: no data.
    const owner = dashboard.user
      ? ((await db('nivaro_users').where({ id: dashboard.user, status: 'active' }).first()) as
          | User
          | undefined)
      : undefined
    const creator = link.created_by
      ? ((await db('nivaro_users').where({ id: link.created_by, status: 'active' }).first()) as
          | User
          | undefined)
      : undefined
    let valid = !!creator
    if (
      creator &&
      String(dashboard.user ?? '').toUpperCase() !== String(creator.id).toUpperCase()
    ) {
      const role = creator.role
        ? ((await db('nivaro_roles').where({ id: creator.role }).first('admin_access')) as
            | { admin_access?: boolean | number }
            | undefined)
        : undefined
      if (!role?.admin_access) valid = false
    }
    const viewer = valid ? owner : undefined
    const computeAll = () =>
      Promise.all(
        widgets.map(async (w) => {
          const result = viewer
            ? await computeWidgetData(w, [], { user: viewer, public: true })
            : { error: 'No viewer', status: 403 }
          return {
            id: w.id,
            type: w.type,
            title: w.title,
            col: w.col,
            row: w.row,
            width: w.width,
            height: w.height,
            data: 'data' in result ? result.data : null
          }
        })
      )

    // A link with no valid viewer computes nothing: answered at once, never cached.
    const ttl = publicLinkCacheS()
    const key = publicLinkCacheKey(link.id)
    const redis = (app as unknown as { redis?: RedisLike }).redis
    const fromCache = async (): Promise<Awaited<ReturnType<typeof computeAll>> | null> => {
      if (!(ttl > 0 && redis)) return null
      const raw = await redis.get(key).catch(() => null)
      if (!raw) return null
      try {
        return JSON.parse(raw)
      } catch {
        return null
      }
    }
    let resolved: Awaited<ReturnType<typeof computeAll>>
    try {
      resolved = !viewer
        ? await computeAll()
        : ((await fromCache()) ??
          (await sharedGatedRead(
            key,
            null,
            async () => {
              const value = await computeAll()
              if (ttl > 0 && redis) {
                await redis.setex(key, ttl, JSON.stringify(value)).catch(() => undefined)
              }
              return value
            },
            { signal: clientGoneSignal(reply.raw), label: `dashboard-link:${link.id}` }
          ).then((out) => {
            gateServerTiming(reply, out)
            return out.value
          })))
    } catch (err) {
      if ((err as Error)?.name === 'AbortError')
        return reply.code(499).send({ error: 'Client closed request' })
      throw err
    }

    // fire-and-forget view count
    void db('nivaro_dashboard_links')
      .where({ id: link.id })
      .increment('view_count', 1)
      .catch(() => {})

    return reply.send({ data: { name: dashboard.name, widgets: resolved } })
  })
}

interface RedisLike {
  get(key: string): Promise<string | null>
  setex(key: string, s: number, v: string): Promise<unknown>
}
