import {
  type DocumentNode,
  type ExecutionArgs,
  execute,
  GraphQLError,
  type GraphQLSchema,
  getOperationAST,
  Kind,
  NoSchemaIntrospectionCustomRule,
  parse,
  specifiedRules,
  subscribe,
  TypeInfo,
  validate,
  visit,
  visitWithTypeInfo
} from 'graphql'
import { CloseCode, makeServer as makeWsServer } from 'graphql-ws'
import { WebSocket, WebSocketServer } from 'ws'
import { adminBaseUrl } from '../admin-base.js'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { authenticate } from '../middleware/authenticate.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { markBootPhase } from '../services/boot-phases.js'
import { isMultiTenant, perAppJobs } from '../services/deployment-mode.js'
import { isRetiredSync, onRetired } from '../services/hub-link/retire.js'
import { beginIdempotency, isGraphQLMutation } from '../services/idempotency.js'
import { type LiveIdentity, liveOperation, liveQuery } from '../services/live-query.js'
import { maintenanceRefusal } from '../services/maintenance-freeze.js'
import { directTokenSignInRefused, partnerSignInRefusal } from '../services/partner-accounts.js'
import { partnerRawRequest } from '../services/partner-hosts.js'
import { buildGraphQLSchema } from '../services/schema-builder.js'
import { checkBind, type SocketBind, sha } from '../services/socket-access.js'
import { inSocketTenant, socketTenant } from '../services/socket-tenant.js'
import {
  loadStreamIdentity,
  recheckStreamIdentity,
  redeemStreamTicket
} from '../services/stream-ticket.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import { openStream } from '../services/traffic-taps/realtime.js'
import type { User } from '../types.js'
import { graphqlSseRoutes } from './graphql-sse.js'

/**
 * The built schema, per tenant (H15). Self-hosted there is one key (''); in cloud each tenant's
 * collections, fields and relations make its own schema, so a schema built from one tenant's
 * database never serves another's requests and a rebuild touches only the caller's tenant. The
 * map is bounded: the least recently used tenant schema is dropped past SCHEMA_CACHE_MAX.
 */
const SCHEMA_CACHE_MAX = 64
const _schemas = registerAppKeyed(new Map<string, GraphQLSchema>())
// One build at a time per tenant: a request arriving mid-build awaits the same promise
// instead of starting a second scan of every collection.
const _building = registerAppKeyed(new Map<string, Promise<GraphQLSchema>>())
let _everBuilt = false

function rememberSchema(key: string, schema: GraphQLSchema): void {
  _schemas.delete(key)
  _schemas.set(key, schema)
  while (_schemas.size > SCHEMA_CACHE_MAX) {
    const oldest = _schemas.keys().next().value
    if (oldest === undefined) break
    _schemas.delete(oldest)
  }
}

/** Exported for tests: the schema cache key for the current context ('' self-hosted). */
export function schemaTenantKey(): string {
  return currentTenantKey()
}

async function getSchema(): Promise<GraphQLSchema> {
  const key = schemaTenantKey()
  const hit = _schemas.get(key)
  if (hit) {
    // Most recently used last, so the LRU trim drops idle tenants first.
    _schemas.delete(key)
    _schemas.set(key, hit)
    return hit
  }
  let building = _building.get(key)
  if (!building) {
    const began = Date.now()
    building = buildGraphQLSchema()
      .then(async (schema) => {
        if (!_everBuilt) {
          _everBuilt = true
          markBootPhase('GraphQL schema', Date.now() - began, { background: true })
        }
        rememberSchema(key, schema)
        const { recordGraphQLSchema } = await import('../services/api-changelog.js')
        void recordGraphQLSchema(schema)
        return schema
      })
      .finally(() => {
        _building.delete(key)
      })
    _building.set(key, building)
  }
  return building
}

// ─── Persisted queries ───────────────────────────────────────────────────────
// Clients send { id } (numeric DB id) or APQ-style
// { extensions: { persistedQuery: { sha256Hash } } } instead of full query text.
// Stored queries are cached in-process for 60s.

const PQ_CACHE_TTL_MS = 60_000
const pqCache = registerAppKeyed(new Map<string, { query: string | null; expires: number }>())

async function lookupPersistedQuery(key: { id?: unknown; hash?: string }): Promise<string | null> {
  // Per tenant (H15): each tenant's registry lives in its own database.
  const cacheKey = `${currentTenantKey()}|${key.hash ? `h:${key.hash}` : `i:${String(key.id)}`}`
  const cached = pqCache.get(cacheKey)
  if (cached && cached.expires > Date.now()) return cached.query

  let query: string | null = null
  try {
    const { db } = await import('../db/index.js')
    const row = key.hash
      ? ((await db('nivaro_persisted_queries').where({ hash: key.hash }).first()) as
          | { query: string }
          | undefined)
      : ((await db('nivaro_persisted_queries')
          .where({ id: Number(key.id) })
          .first()) as { query: string } | undefined)
    query = row?.query ?? null
    // Persisted query hygiene (#176): usage counter + last-used stamp,
    // fire-and-forget. The 60s cache means one bump per TTL window, which is
    // exactly the granularity a stale-flag needs.
    if (query) {
      const bump = key.hash
        ? db('nivaro_persisted_queries').where({ hash: key.hash })
        : db('nivaro_persisted_queries').where({ id: Number(key.id) })
      void bump.increment('use_count', 1).catch(() => {})
      const stamp = key.hash
        ? db('nivaro_persisted_queries').where({ hash: key.hash })
        : db('nivaro_persisted_queries').where({ id: Number(key.id) })
      void stamp.update({ last_used_at: new Date() }).catch(() => {})
    }
  } catch {
    query = null
  }

  pqCache.set(cacheKey, { query, expires: Date.now() + PQ_CACHE_TTL_MS })
  return query
}

/** The served schema (built once, shared) — for readers such as the partner
 *  dependency map (#608) that walk documents against it. */
export function getGraphQLSchema(): Promise<GraphQLSchema> {
  return getSchema()
}

/** Rebuild the CURRENT tenant's schema (self-hosted: the one schema). */
export async function rebuildGraphQLSchema(): Promise<void> {
  const key = schemaTenantKey()
  const schema = await buildGraphQLSchema()
  rememberSchema(key, schema)
  {
    const { recordGraphQLSchema } = await import('../services/api-changelog.js')
    void recordGraphQLSchema(schema)
  }
}

export async function graphqlPlugin(
  app: import('fastify').FastifyInstance,
  opts: { streamsOnly?: boolean } = {}
) {
  /**
   * Who a graphql-ws connection signed in as, resolved once per connection: a one-shot stream
   * ticket in connectionParams (`{ ticket }` from GET /api/events/ticket — sessions, View-as and
   * API keys, #1749) or a static token in `authorization`. The connection remembers what signed
   * it in (#1719): every operation reads the identity fresh, and the connection closes (4401)
   * when that sign-in ends — logout, revoked session or key, rotated token, inactive account.
   */
  const connectionSignIn = (extra: WsExtra, params: Record<string, unknown> | undefined) => {
    if (!extra.nvrSignIn) extra.nvrSignIn = resolveConnection(extra, params)
    return extra.nvrSignIn
  }

  const resolveConnection = async (
    extra: WsExtra,
    params: Record<string, unknown> | undefined
  ): Promise<WsSignIn | null> => {
    // Cloud: the upgrade never passed the tenant hook — resolve the tenant from its host (as a
    // socket does), sign in against THAT tenant's database, and hand the tenant key to the
    // subscription resolvers, whose topics are per tenant. No resolvable tenant = no user.
    let tenantKey = ''
    let withTenant: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined
    if (isMultiTenant()) {
      const socketLike = {
        handshake: {
          headers: extra.request?.headers ?? {},
          address: extra.request?.socket?.remoteAddress
        },
        data: {}
      }
      const t = await socketTenant(socketLike)
      if (!t) return null
      tenantKey = t.tenantId || t.slug
      // Resolvers run outside the tenant context too: they re-enter it through this.
      withTenant = <T>(fn: () => Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          void inSocketTenant(socketLike, async () => {
            try {
              resolve(await fn())
            } catch (err) {
              reject(err)
            }
          })()
        })
    }
    const inTenant = <T>(fn: () => Promise<T>) => (withTenant ? withTenant(fn) : fn())
    const ticket = typeof params?.ticket === 'string' ? params.ticket : null
    const authHeader = String(params?.authorization ?? extra.request?.headers?.authorization ?? '')
    const token = authHeader.replace(/^bearer /i, '').trim()
    let found: { userId: string; bind: SocketBind } | null = null
    if (ticket) found = await inTenant(() => redeemStreamTicket(app.redis, ticket))
    // The realtime tier with partner hosts configured takes no direct static token
    // (services/partner-accounts.ts directTokenSignInRefused, judged inside the connection's
    // app); tickets stay accepted.
    else if (token && !(await inTenant(() => directTokenSignInRefused()))) {
      const row = (await inTenant(() =>
        db('nivaro_users').where({ static_token: token, status: 'active' }).first('id')
      )) as { id: string } | undefined
      if (row) found = { userId: String(row.id), bind: { kind: 'token', tokenHash: sha(token) } }
    }
    if (!found) return null
    // graphql-ws never answers on a partner host (partnerRawRequest): an internal path, where a
    // partner account signs nothing in (services/partner-accounts.ts partnerSignInRefusal).
    const userId = found.userId
    if (await inTenant(() => partnerSignInRefusal({ host: null, userId, session: null })))
      return null
    const signIn: WsSignIn = { ...found, tenantKey, withTenant }
    // The connection ends with its sign-in, even when nothing is being delivered.
    const watch = setInterval(() => {
      void inTenant(() => checkBind(app.redis, signIn.userId, signIn.bind))
        .then((ended) => {
          if (ended) extra.socket?.close(CloseCode.Unauthorized, 'Your sign-in ended')
        })
        .catch(() => {})
    }, wsSignInCheckMs())
    watch.unref()
    extra.nvrWatch = watch
    return signIn
  }

  // graphql-ws server — handles subscription WebSocket connections
  const wsServer = makeWsServer({
    // M8: a connection that signs nothing in is refused (4403) — anonymous callers get neither
    // introspection nor any operation over the socket.
    onConnect: async (ctx) =>
      !!(await connectionSignIn(ctx.extra as WsExtra, ctx.connectionParams).catch(() => null)),
    // Cloud: the connection's own tenant schema (the upgrade runs outside any tenant context).
    schema: async (ctx) => {
      const signIn = await connectionSignIn(ctx.extra as WsExtra, ctx.connectionParams).catch(
        () => null
      )
      return signIn?.withTenant ? signIn.withTenant(() => getSchema()) : getSchema()
    },
    context: async (ctx) => {
      const extra = ctx.extra as WsExtra
      try {
        const signIn = await connectionSignIn(extra, ctx.connectionParams)
        if (!signIn) return { user: undefined, isAdmin: false }
        const inTenant = <T>(fn: () => Promise<T>) =>
          signIn.withTenant ? signIn.withTenant(fn) : fn()
        const who = await inTenant(() => loadStreamIdentity(signIn.userId, signIn.bind))
        if (!who) return { user: undefined, isAdmin: false }
        let last: LiveIdentity = who
        // Live queries re-read the identity before every run (#2126).
        const liveIdentity = async () => {
          const r = await recheckStreamIdentity(app.redis, signIn.userId, signIn.bind, last)
          if (r.identity) last = r.identity
          return r.identity
        }
        return {
          user: who.user,
          isAdmin: who.isAdmin,
          tenantKey: signIn.tenantKey,
          withTenant: signIn.withTenant,
          liveIdentity
        }
      } catch {
        return { user: undefined, isAdmin: false }
      }
    },
    // The same cost limits as POST /graphql; a `@live` query becomes a live query (#2126).
    execute: (args) => executeOrLive(args),
    subscribe: (args) => {
      const refused = costRefusal(args.document, (args.contextValue as WsContext)?.user)
      return refused ? { errors: [refused] } : subscribe(args)
    }
  })

  // Raw WebSocket server — only intercepts /api/graphql-ws, returns for all other paths
  // so Socket.io's upgrade handler (registered earlier) is not destroyed by @fastify/websocket
  const wss = new WebSocketServer({ noServer: true })

  app.server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    if (url.pathname !== '/api/graphql-ws') return
    // Partner hosts (services/partner-hosts.ts): a request carrying the partner proof never gets
    // GraphQL, whatever its host.
    if (partnerRawRequest(req)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    // Hub phase 6: a retired app (moved away by the Hub) takes no new connection (ruling M17).
    if (isRetiredSync()) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
      )
      return
    }

    wss.handleUpgrade(req, socket, head, (client) => {
      const extra: WsExtra = { socket: client, request: req as WsExtra['request'] }
      // Traffic Map (#2155): the connection and what it sends are counted as a stream.
      const stream = openStream('graphql-ws')
      const closed = wsServer.opened(
        {
          protocol: client.protocol,
          send: async (data) => {
            if (client.readyState === WebSocket.OPEN) {
              stream.write(Buffer.byteLength(data), true)
              client.send(data)
            }
          },
          close: (code, reason) => client.close(code, reason),
          onMessage: (cb) => client.on('message', (data: Buffer | string) => cb(data.toString()))
        },
        extra
      )
      client.once('close', (code: number, reason: Buffer) => {
        stream.close()
        if (extra.nvrWatch) clearInterval(extra.nvrWatch)
        void closed(code, reason?.toString() ?? '')
      })
    })
  })

  // Before the HTTP server closes (see the socket.io preClose): wss.close()
  // stops new upgrades but leaves open clients connected, and those keep the
  // server from closing.
  app.addHook('preClose', async () => {
    for (const client of wss.clients) client.terminate()
  })
  // …and the connections already open are closed when it is retired.
  const stopRetireClose = onRetired(() => {
    for (const client of wss.clients) client.terminate()
  })
  app.addHook('onClose', async () => {
    stopRetireClose()
  })
  app.addHook('onClose', async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  })

  // Subscriptions and live queries over Server-Sent Events (#1749), for clients whose proxies
  // block WebSockets: GET/POST /graphql/stream.
  await graphqlSseRoutes(app, {
    getSchema,
    lookupPersistedQuery,
    costRefusal,
    executeOrLive
  })

  // Build the schema at startup. In production this blocks `ready` so the
  // first GraphQL request is never the slow one. In development it is the
  // largest single cost of a restart (~13s cold: one read per collection,
  // field and relation table), so the build runs in the background and the
  // port opens at once — the first GraphQL request simply awaits it. A Hub shared deployment has
  // no database outside an app: each app's schema is built on its first request, inside the app.
  app.addHook('onReady', async () => {
    if (perAppJobs()) return
    const build = getSchema()
      .then(() => app.log.info('GraphQL schema built'))
      .catch((err) =>
        app.log.warn(
          { err },
          'GraphQL schema build failed at startup — will retry on first request'
        )
      )
    if (config.NODE_ENV !== 'development') await build
  })

  // Post-mortem 3.3 — a realtime process (NIVARO_ROLE=realtime) carries the subscription
  // transports only; queries, mutations and the admin routes stay on the web processes.
  if (opts.streamsOnly) {
    app.log.info('GraphQL subscriptions registered (graphql-ws, /api/graphql/stream)')
    return
  }

  // ── GraphiQL explorer ────────────────────────────────────────────────────
  // M22: the API no longer serves its own GraphiQL page (it loaded unpinned scripts from a CDN on
  // this origin). The admin app bundles GraphiQL at /graphql; send a browser there.
  app.get('/graphql', async (_req, reply) => {
    return reply.redirect(graphiqlLocation(), 302)
  })

  // ── GraphQL endpoint ─────────────────────────────────────────────────────
  app.post('/graphql', async (req, reply) => {
    try {
      await authenticate(req, reply)
    } catch (err) {
      // A person still waiting for access is refused outright (army 4 B1), not run anonymous.
      if ((err as { code?: string })?.code === 'ACCESS_PENDING') throw err
      // unauthenticated — resolvers will throw UNAUTHENTICATED
    }

    const body = req.body as {
      query?: string
      variables?: Record<string, unknown>
      operationName?: string
      id?: number | string
      extensions?: { persistedQuery?: { sha256Hash?: string } }
    }

    // Idempotency-Key on a mutation: a repeat of the same request returns the
    // first answer instead of writing twice. Reads are never deduplicated.
    if (req.headers['idempotency-key'] && isGraphQLMutation(body?.query)) {
      const answered = await beginIdempotency(req, reply, 'graphql')
      if (answered) return answered
    }

    // Persisted query substitution — { id } or APQ { extensions.persistedQuery.sha256Hash }
    if (!body?.query) {
      const hash = body?.extensions?.persistedQuery?.sha256Hash
      if (body?.id != null || hash) {
        const stored = await lookupPersistedQuery(hash ? { hash } : { id: body.id })
        if (!stored) {
          return reply.code(404).send({
            errors: [
              {
                message: 'PersistedQueryNotFound',
                extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' }
              }
            ]
          })
        }
        body.query = stored
      }
    }

    if (!body?.query) {
      return reply.code(400).send({ errors: [{ message: 'query is required' }] })
    }

    const schema = await getSchema()

    let document: ReturnType<typeof parse>
    try {
      document = parse(body.query)
    } catch (err) {
      return reply.send({ errors: [{ message: String(err) }] })
    }

    // Operation analytics (#607): what this request asked for, on the log
    // row the api-logger writes for it.
    const gqlStamp = describeOperation(schema, document, body.operationName)
    ;(req as unknown as { __nvrGql?: GraphQLStamp }).__nvrGql = gqlStamp

    // A Nivaro Hub break-glass grantee sends no mutation (services/break-glass-guard.ts), judged
    // on the parsed document — a persisted query (id / APQ hash) included.
    {
      const { breakGlassGraphqlRefusal, BREAK_GLASS_ACTIVE } = await import(
        '../services/break-glass-guard.js'
      )
      const why = breakGlassGraphqlRefusal(req, document)
      if (why)
        return reply.code(403).send({
          data: null,
          errors: [{ message: why, extensions: { code: BREAK_GLASS_ACTIVE, status: 403 } }]
        })
    }

    // Maintenance write freeze: queries stay open, a mutation is refused unless
    // a signed-in administrator sends it (services/maintenance-freeze.ts; the
    // root hook leaves this path to us because only here is the operation known).
    if (
      getOperationAST(document, body.operationName)?.operation === 'mutation' &&
      (await maintenanceRefusal(req, reply, { graphql: true }))
    )
      return reply

    // M8: introspection (the whole collection + field list) only for a signed-in caller.
    const validationErrors = validate(
      schema,
      document,
      req.user ? undefined : [...specifiedRules, NoSchemaIntrospectionCustomRule]
    )
    if (validationErrors.length > 0) {
      gqlStamp.errors = validationErrors.length
      return reply.send({ errors: validationErrors })
    }

    // GraphQL cost limits (#162): a selection-count cap plus a depth cap. The
    // depth cap defaults to the generous GRAPHQL_DEFAULT_MAX_DEPTH (well above
    // the 13–15 levels real integration reads nest); a named API key's
    // `graphql_max_depth` or GRAPHQL_MAX_DEPTH overrides it, and
    // GRAPHQL_MAX_DEPTH=0 turns it off. Selections bound the fan-out.
    {
      const cost = queryCostVerdict(document, req.user)
      gqlStamp.depth = cost.depth
      gqlStamp.selections = cost.selections
      if (!cost.depthRefused && cost.depth > GRAPHQL_DEPTH_WATCH)
        req.log.warn(
          { depth: cost.depth, selections: cost.selections },
          'graphql: query deeper than the watch line but under the depth cap — review before lowering GRAPHQL_MAX_DEPTH'
        )
      if (cost.refusal) {
        if (cost.depthRefused) gqlStamp.errors = 1
        return reply.code(400).send({ errors: [{ message: cost.refusal }] })
      }
    }

    // A sandbox key stores nothing: its mutations may only be rehearsals.
    if (req.user?.api_key_sandbox) {
      const stored: string[] = []
      for (const def of document.definitions) {
        if (def.kind !== 'OperationDefinition' || def.operation !== 'mutation') continue
        for (const sel of def.selectionSet.selections) {
          if (sel.kind !== 'Field') stored.push('a fragment')
          else if (!sel.name.value.endsWith('_dry_run')) stored.push(sel.name.value)
        }
      }
      if (stored.length > 0) {
        return reply.send({
          data: null,
          errors: [
            {
              message: `A sandbox key stores nothing, so it cannot run ${stored.join(', ')}. Use the _dry_run mutation of the collection.`,
              extensions: { code: 'SANDBOX_KEY_DRY_RUN_ONLY', status: 403, fields: stored }
            }
          ]
        })
      }
    }

    const upserts: Array<{ collection: string; matched_id: string | number; keys: string[] }> = []
    const result = await execute({
      schema,
      document,
      variableValues: body.variables,
      operationName: body.operationName,
      contextValue: { user: req.user, isAdmin: req.isAdmin ?? false, req, upserts }
    })

    // A refusal that came from the API key's own scopes names the scope.
    const denied = req.user?.api_key_scope_denied
    if (denied && result.errors?.length) {
      for (const e of result.errors) {
        const ext = (e.extensions ?? {}) as Record<string, unknown>
        if (ext.code !== 'FORBIDDEN') continue
        e.message = `This API key has no ${denied.action} scope on ${denied.collection}`
        Object.assign(ext, { code: 'API_KEY_SCOPE_MISSING', status: 403, scope: denied })
      }
    }

    gqlStamp.errors = result.errors?.length ?? 0

    // A create that matched an existing record by its natural key was an
    // update; the response says which.
    if (upserts.length > 0) {
      return reply.send({ ...result, extensions: { ...(result.extensions ?? {}), upserts } })
    }
    return reply.send(result)
  })

  // ── Schema rebuild (admin) ────────────────────────────────────────────────
  app.post(
    '/graphql/rebuild',
    {
      preHandler: async (req, reply) => {
        await authenticate(req, reply)
        if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
      }
    },
    async (_req, reply) => {
      await rebuildGraphQLSchema()
      return reply.send({ ok: true })
    }
  )

  // The schema changelog (#613) at the address a partner would guess, beside
  // the endpoint it describes. Same rows the dev-tools route serves.
  app.get(
    '/graphql/changelog',
    {
      preHandler: async (req, reply) => {
        await authenticate(req, reply)
        if (!req.isAdmin) return reply.code(403).send({ error: 'Forbidden' })
      }
    },
    async (req, reply) => {
      const limit = Math.min(
        200,
        Math.max(1, Number((req.query as { limit?: string }).limit ?? 50))
      )
      const rows = await db('nivaro_graphql_schema_log')
        .orderBy('id', 'desc')
        .limit(limit)
        .select('id', 'at', 'diff', 'breaking')
      const { deprecationWindowDays } = await import('../services/deprecation-policy.js')
      const { graphqlStrictMutations } = await import('../services/graphql-strict.js')
      return reply.send({
        data: rows,
        policy: {
          deprecation_days: await deprecationWindowDays(),
          // #1222: update/delete on a missing id answers NOT_FOUND instead of null.
          strict_mutations: await graphqlStrictMutations()
        }
      })
    }
  )

  app.log.info('GraphQL API registered at /api/graphql')
}

/** Where GET /api/graphql sends a browser: the admin app's bundled GraphiQL explorer. */
export function graphiqlLocation(): string {
  return `${adminBaseUrl() ?? ''}/graphql`
}

/** How often a graphql-ws connection re-checks its sign-in (GRAPHQL_WS_SIGNIN_CHECK_MS). */
function wsSignInCheckMs(): number {
  const n = Number(process.env.GRAPHQL_WS_SIGNIN_CHECK_MS)
  return Number.isFinite(n) && n >= 50 ? n : 30_000
}

interface WsSignIn {
  userId: string
  bind: SocketBind
  tenantKey: string
  withTenant?: <T>(fn: () => Promise<T>) => Promise<T>
}

interface WsExtra {
  socket?: WebSocket
  request?: { headers?: Record<string, string>; socket?: { remoteAddress?: string } }
  nvrSignIn?: Promise<WsSignIn | null>
  nvrWatch?: ReturnType<typeof setInterval>
}

/** The context a subscription transport hands graphql-ws / the SSE stream. */
export interface WsContext {
  user?: User
  isAdmin?: boolean
  tenantKey?: string
  withTenant?: <T>(fn: () => Promise<T>) => Promise<T>
  /** The subscriber's identity, read fresh (live query re-runs). Null = the sign-in ended. */
  liveIdentity?: () => Promise<LiveIdentity | null>
}

// Security audit I-1: a GENEROUS default depth cap (defense-in-depth). It sits well above the
// 13–15 levels real integration reads nest (every M2M hop costs two), so it is invisible to
// legitimate callers and only refuses absurdly deep / aliased queries. Operators lower it with
// GRAPHQL_MAX_DEPTH, or set GRAPHQL_MAX_DEPTH=0 to turn it off. Queries deeper than the watch
// line are logged (under the cap, still allowed) so any later tightening is driven by real
// traffic rather than a guess.
const GRAPHQL_DEFAULT_MAX_DEPTH = 50
const GRAPHQL_DEPTH_WATCH = 30

/**
 * The cost limits (#162) for a document: a selection-count cap plus a depth cap.
 * The depth cap defaults to the generous GRAPHQL_DEFAULT_MAX_DEPTH (well above the 13–15 levels
 * real integration reads nest) so it never blocks a legitimate caller; a named API key's
 * `graphql_max_depth` or the instance's GRAPHQL_MAX_DEPTH overrides it, and GRAPHQL_MAX_DEPTH=0
 * turns it off. Selections still bound the fan-out of a runaway query.
 */
function queryCostVerdict(
  document: DocumentNode,
  user: User | undefined
): { depth: number; selections: number; refusal: string | null; depthRefused: boolean } {
  const keyDepth = (user as { api_key_graphql_max_depth?: number | null } | undefined)
    ?.api_key_graphql_max_depth
  // Distinguish an UNSET GRAPHQL_MAX_DEPTH (apply the generous default cap) from an explicit
  // GRAPHQL_MAX_DEPTH=0, which stays the operator's escape hatch to turn the depth cap off.
  const rawEnvDepth = process.env.GRAPHQL_MAX_DEPTH
  const envSet = rawEnvDepth != null && rawEnvDepth.trim() !== ''
  const envDepth = Number(rawEnvDepth ?? 0)
  const envCap = envSet
    ? Number.isFinite(envDepth) && envDepth > 0
      ? envDepth
      : null
    : GRAPHQL_DEFAULT_MAX_DEPTH
  const maxDepth = keyDepth ?? envCap
  const maxSelections = Number(process.env.GRAPHQL_MAX_SELECTIONS ?? 2500)
  const cost = measureQueryCost(document)
  if (maxDepth != null && cost.depth > maxDepth) {
    const scope = keyDepth != null ? ' for this API key' : ''
    return {
      ...cost,
      refusal: `Query depth ${cost.depth} exceeds the limit of ${maxDepth}${scope}`,
      depthRefused: true
    }
  }
  if (cost.selections > maxSelections)
    return {
      ...cost,
      refusal: `Query requests ${cost.selections} fields — the limit is ${maxSelections}`,
      depthRefused: false
    }
  return { ...cost, refusal: null, depthRefused: false }
}

/** The cost limits as a GraphQL error (subscription transports), or null. */
function costRefusal(document: DocumentNode, user: User | undefined): GraphQLError | null {
  const { refusal } = queryCostVerdict(document, user)
  return refusal ? new GraphQLError(refusal, { extensions: { code: 'QUERY_TOO_COSTLY' } }) : null
}

/**
 * Run a query or mutation for a subscription transport: a `@live` query opens a live query
 * (#2126) as the subscriber; anything else executes once.
 */
export function executeOrLive(args: ExecutionArgs) {
  // Post-mortem 3.3 review — the subscription transports only read. A mutation here would
  // skip the request pipeline (and on a realtime process every hook, extension and webhook).
  if (getOperationAST(args.document, args.operationName)?.operation === 'mutation')
    return {
      errors: [
        new GraphQLError('Send mutations to POST /api/graphql; this stream only reads', {
          extensions: { code: 'MUTATION_NOT_ALLOWED' }
        })
      ]
    }
  const ctx = (args.contextValue ?? {}) as WsContext
  const refused = costRefusal(args.document, ctx.user)
  if (refused) return { errors: [refused] }
  const live = liveOperation(args.document, args.operationName, args.variableValues)
  if (!live) return execute(args)
  if (!ctx.user || !ctx.liveIdentity)
    return {
      errors: [
        new GraphQLError('Sign in to open a live query', {
          extensions: { code: 'UNAUTHENTICATED' }
        })
      ]
    }
  return liveQuery({
    schema: args.schema,
    document: args.document,
    variableValues: args.variableValues as Record<string, unknown> | undefined,
    operationName: args.operationName,
    throttleMs: live.throttleMs,
    tenantKey: ctx.tenantKey ?? '',
    withTenant: ctx.withTenant,
    identity: ctx.liveIdentity,
    userId: String(ctx.user.id)
  })
}

export interface GraphQLStamp {
  operation: string | null
  kind: string | null
  depth: number | null
  selections: number | null
  errors: number
  /** `Type.field` names the request selected that carry @deprecated. */
  deprecated: string[]
  /** Every `Type.field` the document selects (introspection left out, capped) — the Traffic
   *  Map's field heat (#1134). Absent when the type walker could not read the document. */
  fields?: string[]
}

/** At most this many distinct `Type.field` names are kept per request for field heat. */
const SELECTED_FIELDS_CAP = 300

/** The operation a document runs (its name, else the first root field), its
 *  kind, and every @deprecated field it selects — the analytics identity of a
 *  request that always hits the one path. */
function describeOperation(
  schema: GraphQLSchema,
  document: ReturnType<typeof parse>,
  requested: string | undefined
): GraphQLStamp {
  const ops = document.definitions.filter(
    (d) => d.kind === Kind.OPERATION_DEFINITION
  ) as unknown as Array<{
    name?: { value: string }
    operation: string
    selectionSet: { selections: ReadonlyArray<{ kind: string; name?: { value: string } }> }
  }>
  const op = (requested && ops.find((o) => o.name?.value === requested)) || ops[0]
  const firstRoot = op?.selectionSet.selections.find((s) => s.kind === Kind.FIELD)?.name?.value
  const stamp: GraphQLStamp = {
    operation: (op?.name?.value ?? firstRoot ?? null)?.slice(0, 200) ?? null,
    kind: op?.operation ?? null,
    depth: null,
    selections: null,
    errors: 0,
    deprecated: []
  }
  try {
    const typeInfo = new TypeInfo(schema)
    const seen = new Set<string>()
    const selected = new Set<string>()
    visit(
      document,
      visitWithTypeInfo(typeInfo, {
        Field() {
          const def = typeInfo.getFieldDef()
          const parent = typeInfo.getParentType()
          if (!def || !parent) return
          const name = `${parent.name}.${def.name}`
          if (def.deprecationReason) seen.add(name)
          if (selected.size < SELECTED_FIELDS_CAP && !def.name.startsWith('__')) {
            if (!parent.name.startsWith('__')) selected.add(name)
          }
        }
      })
    )
    stamp.deprecated = [...seen].slice(0, 20)
    stamp.fields = [...selected]
  } catch {
    // a document the type walker cannot read still logs its operation
  }
  return stamp
}

// Depth + selection count for the cost limiter (#162). Fragments count at
// their spread site; a fragment cycle is impossible past validation.
function measureQueryCost(document: ReturnType<typeof parse>): {
  depth: number
  selections: number
} {
  let selections = 0
  let maxDepth = 0
  const fragments = new Map<string, unknown>()
  for (const def of document.definitions) {
    if (def.kind === 'FragmentDefinition') fragments.set(def.name.value, def)
  }
  const walk = (selectionSet: unknown, depth: number): void => {
    const set = selectionSet as { selections?: unknown[] } | undefined
    if (!set?.selections) return
    if (depth > maxDepth) maxDepth = depth
    for (const sel of set.selections) {
      const node = sel as {
        kind: string
        selectionSet?: unknown
        name?: { value: string }
      }
      if (node.kind === 'Field') {
        selections++
        if (node.selectionSet) walk(node.selectionSet, depth + 1)
      } else if (node.kind === 'InlineFragment') {
        walk(node.selectionSet, depth)
      } else if (node.kind === 'FragmentSpread' && node.name) {
        const frag = fragments.get(node.name.value) as { selectionSet?: unknown } | undefined
        if (frag?.selectionSet) walk(frag.selectionSet, depth)
      }
      if (selections > 100_000) return // hard stop — cost check itself must stay cheap
    }
  }
  for (const def of document.definitions) {
    if (def.kind === 'OperationDefinition') walk(def.selectionSet, 1)
  }
  return { depth: maxDepth, selections }
}
