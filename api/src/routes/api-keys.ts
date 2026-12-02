import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { db } from '../db/index.js'
import { hasColumn } from '../lib/column-probe.js'
import type { ApiKeyScope } from '../middleware/authenticate.js'
import {
  adminRefusal,
  authenticate,
  credentialMintRefusal,
  requireAdminOrPermission
} from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { apiKeyFieldShapeError, apiKeyLoosening } from '../services/api-key-tighten.js'
import { API_KEYS_CREATE_OWN } from '../services/core-permissions/integrations-people-ops.js'
import { hubScopeRefusal } from '../services/hub/api/scopes.js'
import { bumpUserAccessVersion, permissionCacheEnabled } from '../services/permission-cache.js'
import {
  apiKeyWidening,
  describeKeyScopes,
  type KeyShape,
  noteApiKeyEvent
} from '../services/security-alerts.js'
import { currentTenantKey } from '../services/tenant-rooms.js'

interface ApiKeyBody {
  scope_restrictions?: Array<{ dimension: string; values: Array<string | number> }> | null
  name?: string
  user?: string
  scopes?: ApiKeyScope[]
  expires_at?: string | null
  rate_limit_per_minute?: number | null
  ip_allowlist?: string[] | null
  is_active?: boolean
  /** Writes are rehearsed and nothing is stored. */
  sandbox?: boolean
  /** #1462 — mail the monthly usage statement (migration 401). */
  usage_statement?: boolean
  usage_contact?: string | null
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function toJsonStr(val: unknown): string | null {
  if (val === undefined || val === null) return null
  return JSON.stringify(val)
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback
  if (typeof raw !== 'string') return raw as T
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function sanitize(row: Record<string, unknown>) {
  const { key_hash: _hash, ...rest } = row
  return {
    ...rest,
    scopes: parseJson<ApiKeyScope[]>(rest.scopes, []),
    scope_restrictions: parseJson<Array<{ dimension: string; values: Array<string | number> }>>(
      (rest as { scope_restrictions?: string | null }).scope_restrictions,
      []
    ),
    ip_allowlist: parseJson<string[]>(rest.ip_allowlist, []),
    sandbox: rest.sandbox === true || rest.sandbox === 1,
    usage_statement: rest.usage_statement === true || rest.usage_statement === 1,
    usage_contact: (rest.usage_contact as string | null | undefined) ?? null
  }
}

/** A stored key row → the shape the security-alert widening check compares. */
function keyShape(row: Record<string, unknown>): KeyShape {
  const s = sanitize(row)
  return {
    scopes: s.scopes as KeyShape['scopes'],
    scope_restrictions: s.scope_restrictions,
    ip_allowlist: s.ip_allowlist,
    sandbox: s.sandbox,
    is_active: row.is_active === true || row.is_active === 1,
    expires_at: (row.expires_at as Date | string | null | undefined) ?? null
  }
}

/** What a new key may do, in sentences (the security alert's body). */
function createdKeySentences(row: Record<string, unknown>): string[] {
  const k = keyShape(row)
  const out = [describeKeyScopes(k.scopes)]
  if (k.scope_restrictions?.length) out.push('It is limited to a slice of the records.')
  if (k.ip_allowlist.length === 0) out.push('It can be used from any network address.')
  if (k.expires_at == null) out.push('It never expires.')
  if (k.sandbox) out.push('It is rehearsal-only: its writes are not saved.')
  return out
}

function validScopeRestrictions(
  v: unknown
): v is Array<{ dimension: string; values: Array<string | number> }> {
  return (
    Array.isArray(v) &&
    v.every(
      (r) =>
        r &&
        typeof r === 'object' &&
        typeof (r as { dimension?: unknown }).dimension === 'string' &&
        Array.isArray((r as { values?: unknown }).values)
    )
  )
}

function validScopes(scopes: unknown): scopes is ApiKeyScope[] {
  return (
    Array.isArray(scopes) &&
    scopes.every(
      (s) =>
        s &&
        typeof s.collection === 'string' &&
        s.collection.length > 0 &&
        Array.isArray(s.actions) &&
        s.actions.every((a: unknown) => typeof a === 'string')
    )
  )
}

/**
 * A phone app's sign-in ends with its role's session policy; a key made, widened or run as
 * from it would outlive that. Listing, previewing, revoking and deleting stay open to it.
 */
function phoneMintRefusal(
  req: FastifyRequest,
  reply: FastifyReply,
  error = 'Create API keys from the web app.'
): FastifyReply | null {
  if (req.authMethod !== 'device') return null
  return reply.code(403).send({ error, code: 'CREDENTIAL_MINT_REFUSED' })
}

/** The caller's own key (an administrator: any key). A holder never sees anyone else's. */
function ownKey(req: FastifyRequest, row: Record<string, unknown> | undefined): boolean {
  if (!row) return false
  if (req.isAdmin) return true
  const me = req.user?.id
  return !!me && String(row.user ?? '').toLowerCase() === String(me).toLowerCase()
}

export async function apiKeysRoutes(app: FastifyInstance) {
  // Administrators manage every key. A holder of core.api_keys.create_own (not an administrator)
  // lists, creates, changes, revokes and deletes only keys that act as THEMSELVES — so a key can
  // never reach further than they do; its scopes still narrow it. Preview and Run as stay
  // administrators' (adminRefusal below).
  //
  // Seeing and switching off what you already have is never taken away: a person without the
  // key (Removed from it, or never given it) still lists, opens, revokes and deletes their OWN
  // keys (the handlers below narrow a non-admin to their own). Creating and changing need it.
  const keyGate = requireAdminOrPermission(API_KEYS_CREATE_OWN)
  const OWN_CLEANUP = [
    /^GET \S*\/api-keys\/?$/,
    /^GET \S*\/api-keys\/:id$/,
    /^POST \S*\/api-keys\/:id\/revoke$/,
    /^DELETE \S*\/api-keys\/:id$/
  ]
  app.addHook('preHandler', async function apiKeysGate(req, reply) {
    const route = `${req.method} ${req.routeOptions.url ?? ''}`
    if (!OWN_CLEANUP.some((r) => r.test(route))) return keyGate.call(this, req, reply)
    await authenticate(req, reply)
    // A key limited to named collections stays out, as on every other route here.
    if (req.user?.api_key_scopes)
      return reply.code(403).send({
        error: 'This API key is limited to named collections and cannot use administrator routes',
        code: 'API_KEY_SCOPE_MISSING'
      })
  })

  // List keys (never returns key_hash)
  app.get('/', async (req, reply) => {
    const q = db('nivaro_api_keys').orderBy('created_at', 'desc')
    if (!req.isAdmin) q.where({ user: req.user!.id })
    const rows = await q
    return reply.send({ data: rows.map((r: Record<string, unknown>) => sanitize(r)) })
  })

  // Single key
  app.get('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await db('nivaro_api_keys').where({ id }).first()
    if (!ownKey(req, row)) return reply.code(404).send({ error: 'API key not found' })
    return reply.send({ data: sanitize(row) })
  })

  // Create — returns the full key exactly once
  app.post('/', async (req, reply) => {
    if (phoneMintRefusal(req, reply)) return reply
    const mintRefusal = credentialMintRefusal(req)
    if (mintRefusal) return reply.code(403).send(mintRefusal)
    const body = (req.body ?? {}) as ApiKeyBody
    if (!body.name?.trim()) return reply.code(400).send({ error: 'name is required' })
    // The exact-shape check guards a holder's tighten check; administrators keep the 0.3.230
    // handling of loose values (written as sent).
    const shapeError = req.isAdmin ? null : apiKeyFieldShapeError(body as Record<string, unknown>)
    if (shapeError) return reply.code(400).send({ error: shapeError })
    // A holder's key is always their own.
    if (
      !req.isAdmin &&
      body.user != null &&
      String(body.user).toLowerCase() !== String(req.user!.id).toLowerCase()
    )
      return reply
        .code(403)
        .send({ error: 'You can only create API keys for yourself', code: 'OWN_KEYS_ONLY' })
    if (body.scopes !== undefined && !validScopes(body.scopes)) {
      return reply.code(400).send({ error: 'scopes must be an array of { collection, actions[] }' })
    }
    // Hub scopes ($hub, hub:read / hub:write) exist only on a Hub (services/hub/api/scopes.ts).
    const hubRefusal = body.scopes ? hubScopeRefusal(body.scopes) : null
    if (hubRefusal) return reply.code(400).send(hubRefusal)
    if (body.scope_restrictions != null && !validScopeRestrictions(body.scope_restrictions)) {
      return reply
        .code(400)
        .send({ error: 'scope_restrictions must be an array of { dimension, values[] }' })
    }

    const key = `nvk_${randomBytes(16).toString('hex')}`
    const keyHash = createHash('sha256').update(key).digest('hex')

    await db('nivaro_api_keys').insert({
      name: body.name.trim(),
      key_hash: keyHash,
      prefix: key.slice(0, 8),
      user: req.isAdmin ? (body.user ?? req.user!.id) : req.user!.id,
      scopes: toJsonStr(body.scopes ?? [{ collection: '*', actions: ['*'] }]),
      expires_at: body.expires_at ? new Date(body.expires_at) : null,
      rate_limit_per_minute: body.rate_limit_per_minute ?? null,
      ip_allowlist: toJsonStr(body.ip_allowlist ?? []),
      scope_restrictions:
        body.scope_restrictions && body.scope_restrictions.length
          ? toJsonStr(body.scope_restrictions)
          : null,
      is_active: true,
      sandbox: body.sandbox === true,
      created_at: new Date()
    })

    const row = await db('nivaro_api_keys').where({ key_hash: keyHash }).first()
    // #12 — named, so the key's History and the audit views find it.
    await logActivity({
      action: 'api_key_created',
      user: req.user?.id,
      collection: 'nivaro_api_keys',
      item: row?.id != null ? String(row.id) : undefined,
      comment: row?.name ? `${row.name} (${row.prefix ?? ''}…)` : undefined,
      req
    })
    // Security alert (SOC 2 CC7): every new key reaches the administrators.
    if (row)
      noteApiKeyEvent({
        actor: req.user?.id ?? null,
        keyId: row.id,
        keyName: row.name,
        ownerId: row.user,
        change: 'created',
        reasons: createdKeySentences(row)
      })

    return reply.code(201).send({ data: { ...sanitize(row), key } })
  })

  // Update metadata (key itself is immutable)
  app.patch('/:id', async (req, reply) => {
    if (phoneMintRefusal(req, reply)) return reply
    const mintRefusal = credentialMintRefusal(req)
    if (mintRefusal) return reply.code(403).send(mintRefusal)
    const { id } = req.params as { id: string }
    const body = (req.body ?? {}) as ApiKeyBody
    const existing = await db('nivaro_api_keys').where({ id }).first()
    if (!ownKey(req, existing)) return reply.code(404).send({ error: 'API key not found' })
    // Every judged field must already be the exact value that is stored (true, not 1 / 'true'):
    // the tighten check below and the write read the same values. Only a holder is judged by
    // it; administrators keep the 0.3.230 handling (written as sent).
    const shapeError = req.isAdmin ? null : apiKeyFieldShapeError(body as Record<string, unknown>)
    if (shapeError) return reply.code(400).send({ error: shapeError })
    // A holder only tightens their key: an administrator may have narrowed it.
    if (!req.isAdmin) {
      const loosened = apiKeyLoosening(existing, body as Record<string, unknown>)
      if (loosened)
        return reply.code(403).send({
          error: `Only an administrator can loosen ${loosened.replace(/_/g, ' ')} on this key.`,
          code: 'KEY_LIMIT_LOOSENED',
          field: loosened
        })
    }
    if (body.scopes !== undefined && !validScopes(body.scopes)) {
      return reply.code(400).send({ error: 'scopes must be an array of { collection, actions[] }' })
    }
    // Hub scopes ($hub, hub:read / hub:write) exist only on a Hub (services/hub/api/scopes.ts).
    const hubRefusal = body.scopes
      ? hubScopeRefusal(body.scopes, process.env, parseJson<ApiKeyScope[]>(existing.scopes, []))
      : null
    if (hubRefusal) return reply.code(400).send(hubRefusal)

    const updates: Record<string, unknown> = {}
    if (body.name !== undefined) updates.name = body.name.trim()
    if (body.scopes !== undefined) updates.scopes = toJsonStr(body.scopes)
    if (body.expires_at !== undefined) {
      updates.expires_at = body.expires_at ? new Date(body.expires_at) : null
    }
    if (body.rate_limit_per_minute !== undefined) {
      updates.rate_limit_per_minute = body.rate_limit_per_minute
    }
    if (body.ip_allowlist !== undefined) updates.ip_allowlist = toJsonStr(body.ip_allowlist)
    if (body.scope_restrictions !== undefined) {
      if (body.scope_restrictions != null && !validScopeRestrictions(body.scope_restrictions)) {
        return reply
          .code(400)
          .send({ error: 'scope_restrictions must be an array of { dimension, values[] }' })
      }
      updates.scope_restrictions =
        body.scope_restrictions && body.scope_restrictions.length
          ? toJsonStr(body.scope_restrictions)
          : null
    }
    if (body.is_active !== undefined) updates.is_active = body.is_active
    if (body.sandbox !== undefined) updates.sandbox = body.sandbox === true
    if (body.usage_contact !== undefined) {
      const contact = typeof body.usage_contact === 'string' ? body.usage_contact.trim() : ''
      if (contact && (contact.length > 320 || !EMAIL_RE.test(contact)))
        return reply.code(400).send({ error: 'usage_contact must be an email address' })
      updates.usage_contact = contact || null
    }
    if (body.usage_statement !== undefined) updates.usage_statement = body.usage_statement === true
    if (
      ('usage_contact' in updates || 'usage_statement' in updates) &&
      !(await hasColumn('nivaro_api_keys', 'usage_statement'))
    )
      return reply.code(409).send({ error: 'Usage statements need migration 401' })

    if (Object.keys(updates).length > 0) {
      await db('nivaro_api_keys').where({ id }).update(updates)
      bumpUserAccessVersion(existing.user)
      if (updates.user != null) bumpUserAccessVersion(String(updates.user))
      await logActivity({
        action: 'update',
        user: req.user?.id,
        collection: 'nivaro_api_keys',
        item: id,
        comment: Object.keys(updates).join(', '),
        req
      })
    }

    const row = await db('nivaro_api_keys').where({ id }).first()
    // A key that now reaches further than it did is a security alert (a narrower one is not).
    if (row && Object.keys(updates).length > 0)
      noteApiKeyEvent({
        actor: req.user?.id ?? null,
        keyId: row.id,
        keyName: row.name,
        ownerId: row.user,
        change: 'widened',
        reasons: apiKeyWidening(keyShape(existing), keyShape(row))
      })
    return reply.send({ data: sanitize(row) })
  })

  // Revoke (soft) — keeps the row for auditing
  // Key visibility tester (#110): "what would THIS key see" — resolves the
  // key's owner identity + its scope_restrictions (the same attachment
  // authenticate performs) and counts rows per requested collection through
  // readItems, so the answer is the enforcement path's own answer.
  app.post<{ Params: { id: string }; Body: { collections?: string[] } }>(
    '/:id/preview',
    async (req, reply) => {
      const refused = adminRefusal(req)
      if (refused) return reply.code(403).send(refused)
      const key = (await db('nivaro_api_keys')
        .where({ id: Number(req.params.id) })
        .first()) as Record<string, unknown> | undefined
      if (!key) return reply.code(404).send({ error: 'Key not found' })
      const owner = (await db('nivaro_users').where({ id: key.user }).first()) as
        | Record<string, unknown>
        | undefined
      if (!owner) return reply.code(422).send({ error: 'Key owner no longer exists' })
      let restrictions: unknown = null
      try {
        restrictions = key.scope_restrictions ? JSON.parse(String(key.scope_restrictions)) : null
      } catch {
        restrictions = null
      }
      const synthetic = { ...owner, api_key_scope_restrictions: restrictions } as never
      const wanted = (Array.isArray(req.body?.collections) ? req.body.collections : [])
        .filter((c) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(c)) && !/^nivaro_/i.test(String(c)))
        .slice(0, 10)
      if (wanted.length === 0) return reply.code(400).send({ error: 'collections[] required' })
      const { readItems } = await import('../services/items.js')
      const out: Array<{ collection: string; visible: number | null; error: string | null }> = []
      for (const c of wanted) {
        try {
          const res = await readItems(synthetic, String(c), { limit: 1 })
          out.push({
            collection: String(c),
            visible: Number((res as { total?: number }).total ?? 0),
            error: null
          })
        } catch (err) {
          out.push({
            collection: String(c),
            visible: null,
            error: err instanceof Error ? err.message.slice(0, 120) : 'failed'
          })
        }
      }
      return reply.send({ data: out })
    }
  )

  app.post('/:id/revoke', async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await db('nivaro_api_keys').where({ id }).first()
    if (!ownKey(req, existing)) return reply.code(404).send({ error: 'API key not found' })

    await db('nivaro_api_keys').where({ id }).update({ is_active: false })
    bumpUserAccessVersion(existing.user)
    await logActivity({
      action: 'api_key_revoked',
      user: req.user?.id,
      collection: 'nivaro_api_keys',
      item: String(id),
      comment: existing.name ? `${existing.name} (${existing.prefix ?? ''}…)` : undefined,
      req
    })

    const row = await db('nivaro_api_keys').where({ id }).first()
    return reply.send({ data: sanitize(row) })
  })

  // Run as this key (#625): a short-lived token the playground sends as its
  // bearer. The key's own identity and limits bind every request made with
  // it; nothing is counted against the key. 15 minutes, then it lapses.
  app.post('/:id/simulate-token', async (req, reply) => {
    const refused = adminRefusal(req)
    if (refused) return reply.code(403).send(refused)
    if (phoneMintRefusal(req, reply, 'Run as an API key from the web app.')) return reply
    const mintRefusal = credentialMintRefusal(req)
    if (mintRefusal) return reply.code(403).send(mintRefusal)
    const { id } = req.params as { id: string }
    const key = await db('nivaro_api_keys').where({ id }).first()
    if (!key) return reply.code(404).send({ error: 'API key not found' })
    const token = `nvq_${randomUUID()}`
    const ttl = 15 * 60
    await app.redis.setex(
      `keysim:${token}`,
      ttl,
      // `t` = the tenant it was minted in (cloud refuses it on another tenant, authenticate.ts).
      JSON.stringify({ key_id: key.id, admin_id: req.user!.id, t: currentTenantKey() })
    )
    await logActivity({
      action: 'api_key_simulate',
      user: req.user?.id,
      collection: 'nivaro_api_keys',
      item: String(id),
      comment: `${key.name} (${key.prefix}…)`,
      req
    })
    return reply.send({ data: { token, expires_in: ttl, key: sanitize(key) } })
  })

  // Delete
  app.delete('/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    const owner =
      permissionCacheEnabled() || !req.isAdmin
        ? ((await db('nivaro_api_keys').where({ id }).first('user')) as
            | { user?: string }
            | undefined)
        : undefined
    if (!req.isAdmin && !ownKey(req, owner))
      return reply.code(404).send({ error: 'API key not found' })
    const deleted = await db('nivaro_api_keys').where({ id }).delete()
    if (!deleted) return reply.code(404).send({ error: 'API key not found' })
    bumpUserAccessVersion(owner?.user)
    await logActivity({
      action: 'api_key_deleted',
      user: req.user?.id,
      collection: 'nivaro_api_keys',
      item: String(id),
      req
    })
    return reply.send({ ok: true })
  })
}
