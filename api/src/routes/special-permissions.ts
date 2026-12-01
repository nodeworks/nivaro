import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { likeCi, likeEscape, orderByNullsLikeMssql } from '../db/sql-dialect.js'
import { UUID_RE } from '../lib/sql-value-fit.js'
import { adminRefusal, requireAdmin, requireAuth } from '../middleware/authenticate.js'
import { selectInChunks, whereInList } from '../services/db-batch.js'
import { usedBy } from '../services/permission-usage.js'
import {
  createCustom,
  deleteCustom,
  permissionsOf,
  roleMaySignIn,
  SpecialPermissionError,
  setRoleGrant,
  setUserGrant,
  updatePermission,
  whereRoleSignInAllowed
} from '../services/special-permissions.js'
import type { User } from '../types.js'

/**
 * Special permissions (migration 600; spec 2026-12-01-special-permissions-design). Every write
 * goes through services/special-permissions.ts (activity log, cache drop, permissions:changed).
 *
 * Admin:
 * GET    /special-permissions                       catalog + role/person counts
 * GET    /special-permissions/:key                  roles, people exceptions, head count, used by
 * GET    /special-permissions/:key/holders          who has it, paged (?q, ?state, ?offset, ?limit)
 * POST   /special-permissions                       { label, description?, unlocks? } → custom.<slug>
 * PATCH  /special-permissions/:key                  label/description/unlocks: admin-made only
 *                                                    (409 NOT_CUSTOM); default_all_roles: any key
 * DELETE /special-permissions/:key                  admin-made only; 409 PERMISSION_IN_USE + used_by
 * PUT    /special-permissions/:key/roles/:roleId    give to a role
 * DELETE /special-permissions/:key/roles/:roleId    take from a role
 * PUT    /special-permissions/:key/users/:userId    { effect allow|deny, expires_at?, note? }
 * DELETE /special-permissions/:key/users/:userId    clear: back to the role
 * Admin, or the person themself (read-only, notes left out):
 * GET    /special-permissions/users/:userId         every permission with that person's state
 */

const PERMS = 'nivaro_permissions'
const GRANTS = 'nivaro_permission_grants'
const HOLDERS_DEFAULT = 50
const HOLDERS_MAX = 200

type HolderState = 'role' | 'added' | 'removed'
type Row = Record<string, unknown>

interface GrantRow {
  permission_key: string
  subject_kind: string
  subject_id: string
  effect: string
  expires_at: unknown
  note: string | null
  granted_by: string | null
  granted_at: unknown
}

/** A stored date/time as epoch ms (Date, ISO text or a number), or null. */
function timeOf(v: unknown): number | null {
  if (v == null || v === '') return null
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime()
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v)
  if (/^\d+$/.test(s)) return Number(s)
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : t
}

function iso(v: unknown): string | null {
  const t = timeOf(v)
  return t == null ? null : new Date(t).toISOString()
}

function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true'
}

const lower = (v: unknown) => String(v ?? '').toLowerCase()

function isLive(g: Pick<GrantRow, 'expires_at'>, now: number): boolean {
  const exp = timeOf(g.expires_at)
  return exp == null || exp > now
}

function nameOf(u: Row | undefined, fallback: string): string {
  if (!u) return fallback
  const n = [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
  return n || String(u.email ?? '') || fallback
}

function refuse(reply: FastifyReply, err: unknown) {
  if (err instanceof SpecialPermissionError)
    return reply
      .code(err.statusCode)
      .send({ ...(err.extras ?? {}), error: err.message, code: err.code })
  throw err
}

const bad = (reply: FastifyReply, code: string, error: string) =>
  reply.code(400).send({ error, code })

/**
 * Role and user ids are uuids on every engine. A malformed id never reaches the database (an
 * integer-shaped one is a conversion error on Postgres / SQL Server): it is simply not there.
 */
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)
const noUser = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'No such person', code: 'USER_NOT_FOUND' })
const noRole = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'No such role', code: 'ROLE_NOT_FOUND' })

/** A malformed role/user id on a grant route: the key's 404 first (as the service orders it). */
async function malformedId(
  reply: FastifyReply,
  key: unknown,
  missing: (reply: FastifyReply) => FastifyReply
) {
  if (!(await readRow(String(key ?? ''))))
    return reply.code(404).send({ error: 'No such permission', code: 'PERMISSION_NOT_FOUND' })
  return missing(reply)
}

/** A chunk size well under SQL Server's ~2100 bound parameters. */
const ID_CHUNK = 500

function bodyObject(raw: unknown): Row | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Row) : null
}

/** An optional text field: undefined (left out), null (cleared) or a string; else invalid. */
function optText(v: unknown): string | null | undefined | false {
  if (v === undefined || v === null) return v
  return typeof v === 'string' ? v : false
}

async function readRow(key: string): Promise<Row | undefined> {
  if (!key) return undefined
  return (await db(PERMS).where({ key }).first()) as Row | undefined
}

/** The list shape (also the head of the detail). Counts: role grants and live person grants. */
function catalogItem(row: Row, grants: GrantRow[], now: number) {
  let roles = 0
  let allow = 0
  let deny = 0
  for (const g of grants) {
    if (g.subject_kind === 'role') {
      if (g.effect !== 'deny') roles++
    } else if (g.subject_kind === 'user' && isLive(g, now)) {
      if (g.effect === 'deny') deny++
      else if (g.effect === 'allow') allow++
    }
  }
  return {
    key: String(row.key),
    label: String(row.label ?? row.key),
    description: (row.description as string | null) ?? null,
    unlocks: (row.unlocks as string | null) ?? null,
    source: String(row.source ?? 'custom'),
    extension_id: (row.extension_id as string | null) ?? null,
    retired_at: iso(row.retired_at),
    sensitive: bool(row.sensitive),
    // Every role that may sign in holds it (shown as "Every role"); role grants then add nothing.
    default_all_roles: bool(row.default_all_roles),
    role_count: roles,
    allow_count: allow,
    deny_count: deny
  }
}

async function catalogItemFor(key: string) {
  const row = await readRow(key)
  if (!row) return null
  const grants = (await db(GRANTS).where({ permission_key: key })) as GrantRow[]
  return catalogItem(row, grants, Date.now())
}

// ── holders ──

/**
 * Correlated grant tests on `nivaro_users as u`, all bound (no id lists): a role grant on the
 * person's role, a live person grant of one effect. Grant subject ids are uuids, compared with
 * the user's uuid columns as every engine compares uuids (case-insensitively).
 */
function grantTests(key: string, now: Date) {
  const person = (effect: 'allow' | 'deny') => (qb: Knex.QueryBuilder) =>
    qb
      .select(db.raw('1'))
      .from(`${GRANTS} as g`)
      .where('g.permission_key', key)
      .where('g.subject_kind', 'user')
      .where('g.effect', effect)
      .whereRaw('g.subject_id = u.id')
      .where((w) => w.whereNull('g.expires_at').orWhere('g.expires_at', '>', now))
  const role = (qb: Knex.QueryBuilder) =>
    qb
      .select(db.raw('1'))
      .from(`${GRANTS} as g`)
      .where('g.permission_key', key)
      .where('g.subject_kind', 'role')
      .whereNot('g.effect', 'deny')
      .whereRaw('g.subject_id = u.role')
  // "Every role" (default_all_roles): the person's role exists and may sign in (the service's
  // one rule, in SQL).
  const everyRole = (qb: Knex.QueryBuilder) =>
    whereRoleSignInAllowed(
      qb.select(db.raw('1')).from('nivaro_roles as rr').whereRaw('rr.id = u.role'),
      'rr.app_access'
    )
  // Administrators hold every permission: never counted or listed as holding it from a role.
  const admin = (qb: Knex.QueryBuilder) =>
    qb
      .select(db.raw('1'))
      .from('nivaro_roles as ra')
      .whereRaw('ra.id = u.role')
      .where('ra.admin_access', true)
  return { allow: person('allow'), deny: person('deny'), role, everyRole, admin }
}

/**
 * "Has it from a role": a role grant, or — for an every-role key — a role that may sign in.
 * Never an administrator (the same whether every-role is on or off).
 */
function fromRole(t: ReturnType<typeof grantTests>, everyRole: boolean) {
  return (w: Knex.QueryBuilder) =>
    (everyRole
      ? w.where((x) => x.whereExists(t.role).orWhereExists(t.everyRole))
      : w.whereExists(t.role)
    ).whereNotExists(t.admin)
}

/** People in the "Who has it" list: from a role, Added, or Removed (one state, or all three). */
function holdersQuery(
  key: string,
  now: Date,
  state: HolderState | null,
  everyRole = false
): Knex.QueryBuilder {
  const t = grantTests(key, now)
  const role = fromRole(t, everyRole)
  const q = db('nivaro_users as u')
  if (state === 'role') q.where(role).whereNotExists(t.allow).whereNotExists(t.deny)
  else if (state === 'added') q.whereExists(t.allow)
  else if (state === 'removed') q.whereExists(t.deny)
  else q.where((w) => w.where(role).orWhereExists(t.allow).orWhereExists(t.deny))
  return q
}

/** How many people actually hold it: (role and not Removed) or Added — administrators left out
 *  (they hold every permission), whether every-role is on or off. */
async function holdersTotal(key: string, now: Date, everyRole = false): Promise<number> {
  const t = grantTests(key, now)
  const role = fromRole(t, everyRole)
  const row = (await db('nivaro_users as u')
    .where((w) => w.where((x) => x.where(role).whereNotExists(t.deny)).orWhereExists(t.allow))
    .whereNotExists(t.admin)
    .count({ n: '*' })
    .first()) as { n?: unknown } | undefined
  return Number(row?.n ?? 0)
}

/** Each word must be in the first name, last name or email. */
function withSearch(q: Knex.QueryBuilder, raw: unknown): Knex.QueryBuilder {
  const words = String(raw ?? '')
    .slice(0, 100)
    .split(/\s+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .slice(0, 5)
  const op = likeCi(db)
  const esc = likeEscape(db)
  for (const word of words) {
    const like = `%${word.replace(/[\\%_[]/g, (m) => `\\${m}`)}%`
    q.where((w) =>
      w
        .whereRaw(`u.first_name ${op} ? ${esc}`, [like])
        .orWhereRaw(`u.last_name ${op} ? ${esc}`, [like])
        .orWhereRaw(`u.email ${op} ? ${esc}`, [like])
    )
  }
  return q
}

function intParam(v: unknown, def: number, min: number, max: number): number {
  const n = Number.parseInt(String(v ?? ''), 10)
  if (!Number.isFinite(n)) return def
  return Math.min(max, Math.max(min, n))
}

export async function specialPermissionRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: requireAdmin }, async (_req, reply) => {
    const now = Date.now()
    const [rows, grants] = await Promise.all([
      db(PERMS).select('*') as Promise<Row[]>,
      db(GRANTS).select(
        'permission_key',
        'subject_kind',
        'effect',
        'expires_at'
      ) as unknown as Promise<GrantRow[]>
    ])
    const byKey = new Map<string, GrantRow[]>()
    for (const g of grants) {
      const list = byKey.get(g.permission_key) ?? []
      list.push(g)
      byKey.set(g.permission_key, list)
    }
    const data = rows
      .map((r) => catalogItem(r, byKey.get(String(r.key)) ?? [], now))
      .sort(
        (a, b) =>
          Number(a.retired_at != null) - Number(b.retired_at != null) ||
          a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }) ||
          a.key.localeCompare(b.key)
      )
    return reply.send({ data })
  })

  // Before `/:key`: one person's view of every permission (admin, or the person themself).
  app.get<{ Params: { userId: string } }>(
    '/users/:userId',
    { preHandler: requireAuth },
    async (req, reply) => {
      const me = req.user
      if (!me) return reply.code(401).send({ error: 'Sign in first', code: 'UNAUTHENTICATED' })
      const isAdmin = adminRefusal(req) === null
      const self = lower(me.id) === lower(req.params.userId)
      if (!isAdmin && !self)
        return reply
          .code(403)
          .send({ error: 'Only an administrator can see this', code: 'ADMIN_ONLY' })
      if (!isUuid(req.params.userId)) return noUser(reply)
      const target = (await db('nivaro_users')
        .where({ id: String(req.params.userId) })
        .first('id', 'role', 'first_name', 'last_name', 'email')) as Row | undefined
      if (!target) return noUser(reply)
      // Every-role keys reach this person when their role exists and may sign in.
      const signInAllowed = await roleMaySignIn(target.role)

      const now = Date.now()
      const uid = lower(target.id)
      const role = target.role ? lower(target.role) : null
      const [rows, grants, held] = await Promise.all([
        db(PERMS).whereNull('retired_at').select('*') as Promise<Row[]>,
        db(GRANTS).where((q) => {
          q.where({ subject_kind: 'user', subject_id: uid })
          if (role) q.orWhere({ subject_kind: 'role', subject_id: role })
        }) as unknown as Promise<GrantRow[]>,
        permissionsOf(target as unknown as User)
      ])
      const personal = new Map<string, GrantRow>()
      const byRole = new Set<string>()
      for (const g of grants) {
        if (g.subject_kind === 'user' && lower(g.subject_id) === uid) {
          if (isLive(g, now)) personal.set(g.permission_key, g)
        } else if (g.subject_kind === 'role' && g.effect !== 'deny') {
          byRole.add(g.permission_key)
        }
      }
      const data = rows
        .map((r) => {
          const key = String(r.key)
          const g = personal.get(key)
          const everyRole = bool(r.default_all_roles)
          const effectByRole = byRole.has(key) || (everyRole && signInAllowed)
          const state = g
            ? g.effect === 'deny'
              ? 'removed'
              : 'added'
            : effectByRole
              ? 'role'
              : 'none'
          return {
            key,
            label: String(r.label ?? key),
            source: String(r.source ?? 'custom'),
            sensitive: bool(r.sensitive),
            default_all_roles: everyRole,
            state,
            effect_by_role: effectByRole,
            expires_at: g ? iso(g.expires_at) : null,
            // An admin's note is for admins; the person sees state and why only.
            note: g && isAdmin ? (g.note ?? null) : null,
            has: held.has(key)
          }
        })
        .sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }))
      return reply.send({ data })
    }
  )

  app.get<{ Params: { key: string } }>(
    '/:key',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const key = String(req.params.key ?? '')
      const row = await readRow(key)
      if (!row)
        return reply.code(404).send({ error: 'No such permission', code: 'PERMISSION_NOT_FOUND' })
      const now = Date.now()
      const grants = (await db(GRANTS).where({ permission_key: key })) as GrantRow[]
      const roleGrants = grants.filter((g) => g.subject_kind === 'role' && g.effect !== 'deny')
      const personGrants = grants.filter((g) => g.subject_kind === 'user')

      // Stored spellings and names: roles (a small table), people named on a grant.
      const roleRows = roleGrants.length
        ? ((await db('nivaro_roles').select('id', 'name')) as Row[])
        : []
      const roleBy = new Map(roleRows.map((r) => [lower(r.id), r]))
      // Grant ids are stored lower-case; uuids compare case-insensitively on every engine.
      const peopleIds = [
        ...new Set(
          personGrants
            .flatMap((g) => [g.subject_id, g.granted_by])
            .filter(isUuid)
            .map((id) => lower(id))
        )
      ]
      const userRows = await selectInChunks(
        peopleIds,
        ID_CHUNK,
        async (chunk) =>
          (await whereInList(db('nivaro_users'), 'id', chunk).select(
            'id',
            'first_name',
            'last_name',
            'email'
          )) as Row[]
      )
      const userBy = new Map(userRows.map((u) => [lower(u.id), u]))

      const roles = roleGrants
        .map((g) => {
          const r = roleBy.get(lower(g.subject_id))
          return {
            id: r ? String(r.id) : String(g.subject_id),
            name: r?.name ? String(r.name) : String(g.subject_id)
          }
        })
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))

      const people = personGrants
        .map((g) => {
          const u = userBy.get(lower(g.subject_id))
          const by = g.granted_by ? userBy.get(lower(g.granted_by)) : undefined
          return {
            user_id: u ? String(u.id) : String(g.subject_id),
            name: nameOf(u, 'Unknown person'),
            effect: g.effect === 'deny' ? 'deny' : 'allow',
            expires_at: iso(g.expires_at),
            note: g.note ?? null,
            granted_by: g.granted_by ? String(by?.id ?? g.granted_by) : null,
            granted_by_name: g.granted_by ? nameOf(by, 'Unknown person') : null,
            granted_at: iso(g.granted_at),
            expired: !isLive(g, now)
          }
        })
        .sort(
          (a, b) =>
            Number(a.expired) - Number(b.expired) ||
            a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
        )

      // "Used by" scans many stores; one that fails says so rather than failing the page.
      let used: Awaited<ReturnType<typeof usedBy>> = []
      let usedFailed = false
      try {
        used = await usedBy(key)
      } catch (err) {
        usedFailed = true
        req.log.warn({ err, key }, 'special-permissions: used-by scan failed')
      }

      return reply.send({
        data: {
          ...catalogItem(row, grants, now),
          roles,
          people,
          holders_total: await holdersTotal(key, new Date(now), bool(row.default_all_roles)),
          used_by: used,
          ...(usedFailed ? { used_by_failed: true } : {})
        }
      })
    }
  )

  app.get<{
    Params: { key: string }
    Querystring: { q?: string; state?: string; offset?: string; limit?: string }
  }>('/:key/holders', { preHandler: requireAdmin }, async (req, reply) => {
    const key = String(req.params.key ?? '')
    const permRow = await readRow(key)
    if (!permRow)
      return reply.code(404).send({ error: 'No such permission', code: 'PERMISSION_NOT_FOUND' })
    const everyRole = bool(permRow.default_all_roles)
    const rawState = req.query.state
    let state: HolderState | null = null
    if (rawState != null && rawState !== '') {
      if (rawState !== 'role' && rawState !== 'added' && rawState !== 'removed')
        return bad(reply, 'INVALID_STATE', 'state must be role, added or removed')
      state = rawState
    }
    const offset = intParam(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const limit = intParam(req.query.limit, HOLDERS_DEFAULT, 1, HOLDERS_MAX)
    const now = new Date()

    const base = withSearch(holdersQuery(key, now, state, everyRole), req.query.q)
    const counted = (await base.clone().count({ n: '*' }).first()) as { n?: unknown } | undefined
    const total = Number(counted?.n ?? 0)

    let page = base
      .clone()
      .leftJoin('nivaro_roles as r', 'r.id', 'u.role')
      .select(
        'u.id',
        'u.first_name',
        'u.last_name',
        'u.email',
        'r.name as role_name'
      ) as Knex.QueryBuilder
    page = orderByNullsLikeMssql(db as unknown as Knex, page, 'u.last_name')
    page = orderByNullsLikeMssql(db as unknown as Knex, page, 'u.first_name')
    page = page.orderBy('u.email', 'asc').orderBy('u.id', 'asc').offset(offset).limit(limit)
    const rows = (await page) as Row[]

    // State per row: the key's live person grants (few), read once.
    const personal = (await db(GRANTS)
      .where({ permission_key: key, subject_kind: 'user' })
      .select('subject_id', 'effect', 'expires_at')) as GrantRow[]
    const nowMs = now.getTime()
    const effectOf = new Map(
      personal.filter((g) => isLive(g, nowMs)).map((g) => [lower(g.subject_id), g.effect])
    )
    const data = rows.map((u) => {
      const e = effectOf.get(lower(u.id))
      return {
        user_id: String(u.id),
        name: nameOf(u, String(u.id)),
        role_name: (u.role_name as string | null) ?? null,
        state: (e === 'deny' ? 'removed' : e === 'allow' ? 'added' : 'role') as HolderState
      }
    })
    return reply.send({ data, total })
  })

  app.post('/', { preHandler: requireAdmin }, async (req, reply) => {
    const body = bodyObject(req.body)
    if (!body) return bad(reply, 'INVALID_BODY', 'Send { label, description?, unlocks? }')
    const label = body.label
    const description = optText(body.description)
    const unlocks = optText(body.unlocks)
    if (typeof label !== 'string' || !label.trim())
      return bad(reply, 'LABEL_REQUIRED', 'A permission needs a name')
    if (description === false || unlocks === false)
      return bad(reply, 'INVALID_BODY', 'description and unlocks must be text')
    try {
      const row = await createCustom({ label, description, unlocks }, req.user!, req)
      return reply.code(201).send({ data: await catalogItemFor(row.key) })
    } catch (err) {
      return refuse(reply, err)
    }
  })

  app.patch<{ Params: { key: string } }>(
    '/:key',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const body = bodyObject(req.body)
      if (!body)
        return bad(
          reply,
          'INVALID_BODY',
          'Send { label?, description?, unlocks?, default_all_roles? }'
        )
      const everyRole = body.default_all_roles
      if (everyRole !== undefined && typeof everyRole !== 'boolean')
        return bad(reply, 'INVALID_BODY', 'default_all_roles must be true or false')
      const patch: { label?: string; description?: string | null; unlocks?: string | null } = {}
      if (body.label !== undefined) {
        if (typeof body.label !== 'string' || !body.label.trim())
          return bad(reply, 'LABEL_REQUIRED', 'A permission needs a name')
        patch.label = body.label
      }
      const description = optText(body.description)
      const unlocks = optText(body.unlocks)
      if (description === false || unlocks === false)
        return bad(reply, 'INVALID_BODY', 'description and unlocks must be text')
      if (description !== undefined) patch.description = description
      if (unlocks !== undefined) patch.unlocks = unlocks
      try {
        // One write: text fields (admin-made keys only, NOT_CUSTOM otherwise) and "every role"
        // (any key) change together or not at all.
        await updatePermission(
          String(req.params.key),
          { ...patch, ...(typeof everyRole === 'boolean' ? { default_all_roles: everyRole } : {}) },
          req.user!,
          req
        )
        return reply.send({ data: await catalogItemFor(String(req.params.key)) })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )

  app.delete<{ Params: { key: string } }>(
    '/:key',
    { preHandler: requireAdmin },
    async (req, reply) => {
      try {
        await deleteCustom(String(req.params.key), req.user!, req)
        return reply.send({ data: { ok: true } })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )

  app.put<{ Params: { key: string; roleId: string } }>(
    '/:key/roles/:roleId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (!isUuid(req.params.roleId)) return malformedId(reply, req.params.key, noRole)
      try {
        await setRoleGrant(String(req.params.key), String(req.params.roleId), true, req.user!, req)
        return reply.send({ data: { ok: true } })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )

  app.delete<{ Params: { key: string; roleId: string } }>(
    '/:key/roles/:roleId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (!isUuid(req.params.roleId)) return malformedId(reply, req.params.key, noRole)
      try {
        await setRoleGrant(String(req.params.key), String(req.params.roleId), false, req.user!, req)
        return reply.send({ data: { ok: true } })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )

  app.put<{ Params: { key: string; userId: string } }>(
    '/:key/users/:userId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      const body = bodyObject(req.body)
      if (!body) return bad(reply, 'INVALID_BODY', 'Send { effect, expires_at?, note? }')
      if (!isUuid(req.params.userId)) return malformedId(reply, req.params.key, noUser)
      const effect = body.effect
      if (effect !== 'allow' && effect !== 'deny')
        return bad(reply, 'INVALID_EFFECT', 'effect must be allow or deny')
      const expires = optText(body.expires_at)
      const note = optText(body.note)
      if (expires === false)
        return bad(reply, 'INVALID_EXPIRES_AT', 'expires_at must be a date or null')
      if (note === false) return bad(reply, 'INVALID_BODY', 'note must be text')
      try {
        await setUserGrant(
          String(req.params.key),
          String(req.params.userId),
          effect,
          { expiresAt: expires ?? null, note: note ?? null },
          req.user!,
          req
        )
        return reply.send({ data: { ok: true } })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )

  app.delete<{ Params: { key: string; userId: string } }>(
    '/:key/users/:userId',
    { preHandler: requireAdmin },
    async (req, reply) => {
      if (!isUuid(req.params.userId)) return malformedId(reply, req.params.key, noUser)
      try {
        await setUserGrant(
          String(req.params.key),
          String(req.params.userId),
          null,
          {},
          req.user!,
          req
        )
        return reply.send({ data: { ok: true } })
      } catch (err) {
        return refuse(reply, err)
      }
    }
  )
}
