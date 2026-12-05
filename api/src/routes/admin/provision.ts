import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import knex, { type Knex } from 'knex'
import { maskConnectionString } from '../../db/connection-url.js'
import { migrationSource } from '../../db/index.js'
import { checkServerFlavor, knexClientFor } from '../../db/mysql-flavor.js'
import { runWithTenantDb } from '../../db/tenant-context.js'
import { insertAdministratorRole } from '../../services/admin-role.js'
import { forgetPartnerConfig } from '../../services/partner/config.js'
import { normalizeHost } from '../../services/partner-hosts.js'
import { cleanRelayUrl, RELAY_KEY_MASK, storeTenantRelay } from '../../services/push-relay.js'

/**
 * The control plane's shared secret, compared in constant time (security audit Low: a plain
 * `!==` leaks how much of a guess matched). Both sides are hashed first so their lengths match.
 * No PROVISION_SECRET configured = nothing matches.
 */
export function provisionSecretMatches(
  given: string | string[] | undefined,
  expected: string | undefined = process.env.PROVISION_SECRET
): boolean {
  if (!expected || typeof given !== 'string' || !given) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * Special permissions (migration 600): writes the catalog this process's code declares (core:
 * cloud loads no extensions) to a tenant's database right after its migrations, run as that
 * tenant (its knex in the tenant context, so every read and write lands there). Without it a
 * cloud tenant could not switch off or Remove a code-defined key. Never fails the migrate: a
 * failure is logged and the tenant still answers core's keys from code until the next migrate.
 */
export async function syncTenantPermissions(
  tenantDb: Knex,
  connectionString: string,
  ident: { slug?: unknown; tenantId?: unknown },
  log: { warn: (obj: unknown, msg: string) => void }
): Promise<void> {
  const slug = typeof ident.slug === 'string' && ident.slug ? ident.slug : ''
  // Tenant-keyed caches (app-state) need an id: the cloud's own when it sends one, else a stable
  // one derived from the connection (never the connection string itself).
  const tenantId =
    typeof ident.tenantId === 'string' && ident.tenantId
      ? ident.tenantId
      : `provision:${createHash('sha256').update(connectionString).digest('hex').slice(0, 24)}`
  try {
    const { syncDeclaredPermissions } = await import('../../services/special-permissions.js')
    const result = await new Promise<{ failed: string[] }>((resolve, reject) =>
      runWithTenantDb(
        tenantDb,
        slug,
        () => void syncDeclaredPermissions().then(resolve, reject),
        tenantId
      )
    )
    if (result.failed.length > 0)
      log.warn(
        { slug, failed: result.failed },
        '[special-permissions] tenant catalog: some keys not written'
      )
  } catch (err) {
    const e = err as { name?: string; code?: string; message?: string }
    log.warn(
      {
        slug,
        err: {
          name: e?.name,
          code: e?.code,
          message: maskConnectionString(String(e?.message ?? ''))
        }
      },
      '[special-permissions] tenant catalog sync failed'
    )
  }
}

/** The database clients a tenant may be provisioned on. */
const DB_CLIENTS = new Set(['pg', 'mssql', 'mysql2', 'mariadb'])

// Only registered in cloud mode (when CLOUD_META_DB_URL is set).
// Self-hosted users never see this route.
export async function adminProvisionRoutes(app: FastifyInstance) {
  // Migrate only — runs pending migrations on an existing tenant DB (no seeding)
  // Migration status — returns applied + pending migration names without running anything
  app.post('/admin/migration-status', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    const { connectionString, dbClient } = req.body as {
      connectionString: string
      dbClient: 'pg' | 'mssql' | 'mysql2'
    }

    if (!connectionString || !dbClient) {
      return reply.code(400).send({ error: 'connectionString and dbClient required' })
    }

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 1, max: 3 },
      migrations: { migrationSource, tableName: 'nivaro_migrations' }
    })

    try {
      const [completed, pending] = await db.migrate.list()
      const appliedNames: string[] = completed.map(
        (m: { name?: string; file?: string } | string) =>
          typeof m === 'string' ? m : (m.name ?? m.file ?? String(m))
      )
      const pendingNames: string[] = pending.map((m: { name?: string; file?: string } | string) =>
        typeof m === 'string' ? m : (m.name ?? m.file ?? String(m))
      )
      return {
        ok: true,
        applied: appliedNames,
        pending: pendingNames,
        upToDate: pendingNames.length === 0
      }
    } catch (err: any) {
      app.log.error({ err }, 'Migration status check failed')
      return reply.code(500).send({ error: maskConnectionString(String(err.message)) })
    } finally {
      await db.destroy()
    }
  })

  app.post('/admin/migrate', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    const { connectionString, dbClient } = req.body as {
      connectionString: string
      dbClient: 'pg' | 'mssql' | 'mysql2'
    }

    if (!connectionString || !dbClient) {
      return reply.code(400).send({ error: 'connectionString and dbClient required' })
    }

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 1, max: 3 },
      migrations: { migrationSource, tableName: 'nivaro_migrations' }
    })

    try {
      // mysql2 on a MariaDB server (or mariadb on MySQL, or MariaDB < 10.11): refuse, say what to set.
      const flavor = await checkServerFlavor(db)
      if (flavor) return reply.code(400).send({ error: flavor })
      const [batch, migrations] = await db.migrate.latest()
      app.log.info({ batch, count: migrations.length }, 'Tenant migrations applied')
      await syncTenantPermissions(db, connectionString, req.body as never, app.log)
      return { ok: true, batch, migrations }
    } catch (err: any) {
      app.log.error({ err }, 'Tenant migration failed')
      return reply.code(500).send({ error: maskConnectionString(String(err.message)) })
    } finally {
      await db.destroy()
    }
  })

  app.post('/admin/provision', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    const { connectionString, dbClient, slug, name, adminEmail, firstName, lastName } =
      req.body as {
        connectionString: string
        dbClient: 'pg' | 'mssql' | 'mysql2'
        slug: string
        name: string
        adminEmail: string
        firstName?: string
        lastName?: string
      }

    if (!connectionString || !dbClient || !slug || !adminEmail) {
      return reply
        .code(400)
        .send({ error: 'connectionString, dbClient, slug, adminEmail required' })
    }

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 1, max: 3 },
      migrations: { migrationSource, tableName: 'nivaro_migrations' }
    })

    try {
      const flavor = await checkServerFlavor(db)
      if (flavor) return reply.code(400).send({ error: flavor })
      // Run pending migrations. If DB was cloned from nivaro_template, only
      // new migrations since the template was built will run. On a fresh DB
      // (no template), 000_base_schema creates all tables first.
      await db.migrate.latest()

      // Seed workspace, admin role, admin user
      const workspaceId = randomUUID()
      const userId = randomUUID()
      const staticToken = randomUUID().replace(/-/g, '')

      await db('nivaro_workspaces').insert({
        id: workspaceId,
        name,
        slug,
        icon: '📦',
        color: '#00ceff'
      })

      const roleId = await insertAdministratorRole(db, { workspace: workspaceId })

      await db('nivaro_users').insert({
        id: userId,
        email: adminEmail,
        first_name: firstName || 'Admin',
        last_name: lastName || '',
        role: roleId,
        status: 'active',
        static_token: staticToken,
        current_workspace: workspaceId
      })

      // Update project_name in settings to the tenant's company name
      await db('nivaro_settings')
        .update({ project_name: name })
        .catch(() => {})

      // After the Administrator role exists (admins hold every key anyway); every-role keys
      // reach roles made later through the catalog's standing rule.
      await syncTenantPermissions(db, connectionString, { slug }, app.log)
      app.log.info({ slug }, 'Tenant provisioned — migrations and seed complete')
      return { ok: true, userId, workspaceId, staticToken }
    } catch (err: any) {
      app.log.error({ err, slug }, 'Tenant provisioning failed')
      return reply.code(500).send({ error: maskConnectionString(String(err.message)) })
    } finally {
      await db.destroy()
    }
  })

  // Store a tenant's push relay key + url (the official phone app's alerts) in its own
  // nivaro_settings_overrides row (`mobile_push`). The tenant then sends with exactly this key —
  // cloud mode never reads MOBILE_PUSH_RELAY_KEY — and this url beats MOBILE_PUSH_RELAY_URL.
  // The key is never echoed or logged.
  app.post('/admin/push-relay', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    const { connectionString, dbClient, slug, relay_key, relay_url } = (req.body ?? {}) as {
      connectionString?: unknown
      dbClient?: unknown
      slug?: unknown
      relay_key?: unknown
      relay_url?: unknown
    }

    if (
      typeof connectionString !== 'string' ||
      !connectionString ||
      typeof dbClient !== 'string' ||
      !DB_CLIENTS.has(dbClient) ||
      typeof slug !== 'string' ||
      !slug
    ) {
      return reply.code(400).send({
        error: 'connectionString, dbClient (pg | mssql | mysql2 | mariadb) and slug required'
      })
    }
    const key = typeof relay_key === 'string' ? relay_key.trim() : ''
    if (!key || key.length > 500 || key === RELAY_KEY_MASK) {
      return reply.code(400).send({ error: 'relay_key required' })
    }
    const url = cleanRelayUrl(relay_url)
    if (!url) return reply.code(400).send({ error: 'relay_url must be an https URL' })

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 0, max: 1 }
    })
    try {
      await storeTenantRelay(db, { relay_key: key, relay_url: url })
      app.log.info({ slug, relay_url: url }, 'Push relay stored for tenant')
      return { ok: true, relay_url: url }
    } catch (err) {
      // The error's name/code only: a driver message may quote the statement's values.
      const e = err as { name?: string; code?: string }
      app.log.error({ slug, err: { name: e?.name, code: e?.code } }, 'push-relay store failed')
      return reply.code(500).send({ error: 'Could not store the push relay settings' })
    } finally {
      await db.destroy()
    }
  })

  // Partner workspaces (Nivaro Cloud): once a tenant's partner domain is active, the control
  // plane pushes the SHA-256 of that domain's proof (the Worker derives the proof from its secret
  // per tenant and host) into the tenant's nivaro_partner_hosts row and activates it, so core
  // verifies a cloud partner host exactly as a self-hosted one (services/partner-hosts.ts late
  // gate). The row must exist (the tenant adds the host first); the hash is never echoed.
  app.put('/admin/provision/partner-hosts/:hostname/proof-hash', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }
    const { hostname } = req.params as { hostname: string }
    const { connectionString, dbClient, proof_hash } = (req.body ?? {}) as {
      connectionString?: unknown
      dbClient?: unknown
      proof_hash?: unknown
    }
    // The name as the partner gate compares it (case, port, trailing dot ignored).
    const name = normalizeHost(String(hostname ?? ''))
    if (
      typeof connectionString !== 'string' ||
      !connectionString ||
      typeof dbClient !== 'string' ||
      !DB_CLIENTS.has(dbClient) ||
      !/^[a-z0-9.-]{1,253}$/.test(name) ||
      typeof proof_hash !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(proof_hash)
    ) {
      return reply.code(400).send({
        error:
          'connectionString, dbClient (pg | mssql | mysql2 | mariadb), a host name and proof_hash (64 hex characters) required'
      })
    }

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 0, max: 1 }
    })
    try {
      // Look the row up by its normalised name, as the late gate matches it (a row written by
      // hand may differ in case or a trailing dot). The table holds one row per partner host.
      const rows = (await db('nivaro_partner_hosts').select('id', 'hostname', 'status')) as Array<{
        id: number
        hostname: string
        status: string
      }>
      const hits = rows.filter((r) => normalizeHost(String(r.hostname ?? '')) === name)
      if (hits.length === 0) return reply.code(404).send({ error: 'Partner host not found' })
      // A host staff disabled stays disabled: the control plane never re-activates it.
      const disabled = () =>
        reply.code(409).send({ error: 'Partner host is disabled; an administrator must enable it' })
      if (hits.some((r) => r.status === 'disabled')) return disabled()
      const n = await db('nivaro_partner_hosts')
        .whereIn(
          'id',
          hits.map((r) => r.id)
        )
        .whereNot('status', 'disabled')
        .update({ proof_hash: proof_hash.toLowerCase(), status: 'active', updated_at: new Date() })
      // Disabled between the read and the write: nothing changed.
      if (!Number(n)) return disabled()
      forgetPartnerConfig()
      app.log.info({ hostname: name }, 'Partner host proof hash stored; host active')
      return { ok: true, hostname: name, status: 'active' }
    } catch (err) {
      // The error's name/code only: a driver message may quote the statement's values.
      const e = err as { name?: string; code?: string }
      app.log.error(
        { hostname: name, err: { name: e?.name, code: e?.code } },
        'partner host proof store failed'
      )
      return reply.code(500).send({ error: 'Could not store the partner host proof' })
    } finally {
      await db.destroy()
    }
  })

  // Write storage config into a tenant's nivaro_settings row.
  // Called by the gateway after provisioning, or manually to update storage creds.
  // Requires the 003_storage_config migration to have run on the tenant DB first.
  // In self-hosted mode this route is never registered (CLOUD_META_DB_URL not set).
  app.post('/admin/configure-storage', async (req, reply) => {
    if (!provisionSecretMatches(req.headers['x-provision-secret'])) {
      return reply.code(401).send({ error: 'Unauthorized' })
    }

    const {
      connectionString,
      dbClient,
      slug,
      storageProvider,
      bucket,
      endpoint,
      accessKeyId,
      secretAccessKey,
      region,
      cdnUrl,
      keyPrefix,
      gatewayUrl,
      provisionSecret
    } = req.body as {
      connectionString: string
      dbClient: 'pg' | 'mssql' | 'mysql2'
      slug?: string
      storageProvider?: string
      bucket?: string
      endpoint?: string
      accessKeyId?: string
      secretAccessKey?: string
      region?: string
      cdnUrl?: string
      keyPrefix?: string
      gatewayUrl?: string
      provisionSecret?: string
    }

    if (!connectionString || !dbClient) {
      return reply.code(400).send({ error: 'connectionString and dbClient required' })
    }

    const db = knex({
      ...knexClientFor(dbClient),
      connection: connectionString,
      pool: { min: 1, max: 3 }
    })

    try {
      // nivaro_settings is a single-row table. Fetch the row id then update it.
      const settings = await db('nivaro_settings').orderBy('id', 'asc').first('id')
      if (!settings) {
        return reply
          .code(500)
          .send({ error: 'nivaro_settings row not found — has the tenant been provisioned?' })
      }

      const patch: Record<string, string | null> = {
        storage_provider: storageProvider ?? 's3',
        storage_s3_bucket: bucket ?? null,
        storage_s3_endpoint: endpoint ?? null,
        storage_s3_access_key: accessKeyId ?? null,
        storage_s3_secret: secretAccessKey ?? null,
        storage_s3_region: region ?? 'auto',
        storage_cdn_url: cdnUrl ?? null,
        storage_key_prefix: keyPrefix ?? (slug ? `${slug}/` : null),
        gateway_url: gatewayUrl ?? null,
        provision_secret: provisionSecret ?? null
      }

      await db('nivaro_settings').where({ id: settings.id }).update(patch)

      app.log.info({ slug }, 'Storage config written to tenant settings')
      return { ok: true }
    } catch (err: any) {
      app.log.error({ err, slug }, 'configure-storage failed')
      return reply.code(500).send({ error: maskConnectionString(String(err.message)) })
    } finally {
      await db.destroy()
    }
  })
}
