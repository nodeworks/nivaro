/**
 * The agent's HTTP(S) API (wire contract v1). Every request is authenticated
 * before routing: a bearer token compared timing-safe over SHA-256 digests.
 * After twenty bad tokens from one address inside 60 s, further bad tokens
 * from it get 429 until the oldest falls out of the window; the right token
 * is always accepted. Bodies are capped at 1 MB and
 * never logged; the request log carries the route TEMPLATE, never the raw
 * path or query.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import type { AgentConfig } from './config.js'
import {
  checkEnrolCode,
  type EnrolBody,
  EnrolError,
  type EnrolFs,
  realEnrolFs,
  writeEnrolment
} from './enrol.js'
import type { Log } from './log.js'
import { PULL_AUTH_HEADER, type PullAuth, PullAuthError, parsePullAuth } from './pull-auth.js'

export type HandlerResult = {
  status: number
  body: unknown
  /**
   * Runs once the answer has gone out (or the connection closed). The self-update posts the
   * agent's own service update here: that update restarts the process that is answering.
   */
  after?: () => Promise<void>
}

/**
 * 0.2.8: what a stack write carries besides its body — the private-registry credentials of the
 * X-Hub-Pull-Auth header (pull-auth.ts), for that request only. Never logged.
 */
export type WriteOptions = { pullAuth: PullAuth | null }

export interface Handlers {
  health(): Promise<HandlerResult>
  listStacks(): Promise<HandlerResult>
  getStack(name: string, q: { expect: string | null }): Promise<HandlerResult>
  putStack(name: string, body: unknown, opts?: WriteOptions): Promise<HandlerResult>
  restartStack(name: string, body: unknown, opts?: WriteOptions): Promise<HandlerResult>
  /** POST /v1/stacks/:name/scale (0.2.4): replicas and limits of roles the stack runs. */
  scaleStack(name: string, body: unknown, opts?: WriteOptions): Promise<HandlerResult>
  /** GET /v1/stacks/:name/leftovers?app|shared=…&environment=… */
  leftovers(name: string, q: OwnerQuery): Promise<HandlerResult>
  deleteStack(name: string, q: RemoveQuery): Promise<HandlerResult>
  /** POST /v1/self/update (0.2.6). The route exists only with HUB_AGENT_SELF_UPDATE=1. */
  selfUpdate?(body: unknown): Promise<HandlerResult>
  /** PUT /v1/self/zones (0.2.7). Exists only with self-update on (cfg.hubZonesFile set). */
  setZones?(body: unknown): Promise<HandlerResult>
  /** PUT /v1/self/images (0.2.8). Exists only with self-update on (cfg.hubImagesFile set). */
  setImages?(body: unknown): Promise<HandlerResult>
  /** POST /v1/host/reboot (0.2.8). Exists only with HUB_AGENT_HOST_DIR (cfg.hostDir set). */
  rebootHost?(body: unknown): Promise<HandlerResult>
}

/**
 * DELETE /v1/stacks/:name query: confirm = the name; remove_volumes=1; the owner the caller
 * believes the stack has (`app` or `shared`, and `environment`) — the agent refuses
 * STACK_OWNER_MISMATCH unless the stack's labels say the same.
 */
export type OwnerQuery = {
  app: string | null
  shared: string | null
  environment: string | null
}

export type RemoveQuery = OwnerQuery & {
  confirm: string | null
  removeVolumes: boolean
}

export type ServerDeps = {
  now?: () => number
  log?: Log
  /**
   * Enrol mode (cfg.mode === 'enrol') only. `exit` runs after a successful enrolment's answer has
   * been sent, so the service restarts into normal mode; injectable so tests never end the runner.
   */
  enrol?: { agentVersion: string; exit?: (code: number) => void; fs?: EnrolFs }
}

export const BODY_LIMIT_BYTES = 1024 * 1024
/** Past this much, an over-limit body is not drained any more: the connection is cut. */
const DRAIN_LIMIT_BYTES = 8 * 1024 * 1024
export const BAD_TOKEN_LIMIT = 20
export const BAD_TOKEN_WINDOW_MS = 60_000
const MAX_TRACKED_ADDRESSES = 10_000

/** Mirrors STACK_NAME_RE in names.ts (Task 2): a name the server will hand to a handler. */
const STACK_NAME_ROUTE_RE = /^[a-z][a-z0-9-]{1,40}$/

type RouteName =
  | 'health'
  | 'enrol'
  | 'list'
  | 'stack'
  | 'restart'
  | 'scale'
  | 'leftovers'
  | 'self-update'
  | 'self-zones'
  | 'self-images'
  | 'host-reboot'
type Route = { name: RouteName; template: string; re: RegExp; methods: string[] }

const ROUTES: Route[] = [
  { name: 'health', template: '/v1/health', re: /^\/v1\/health$/, methods: ['GET'] },
  { name: 'enrol', template: '/v1/enrol', re: /^\/v1\/enrol$/, methods: ['POST'] },
  { name: 'list', template: '/v1/stacks', re: /^\/v1\/stacks$/, methods: ['GET'] },
  {
    name: 'self-update',
    template: '/v1/self/update',
    re: /^\/v1\/self\/update$/,
    methods: ['POST']
  },
  {
    name: 'self-zones',
    template: '/v1/self/zones',
    re: /^\/v1\/self\/zones$/,
    methods: ['PUT']
  },
  {
    name: 'self-images',
    template: '/v1/self/images',
    re: /^\/v1\/self\/images$/,
    methods: ['PUT']
  },
  {
    name: 'host-reboot',
    template: '/v1/host/reboot',
    re: /^\/v1\/host\/reboot$/,
    methods: ['POST']
  },
  {
    name: 'stack',
    template: '/v1/stacks/:name',
    re: /^\/v1\/stacks\/([^/]+)$/,
    methods: ['GET', 'PUT', 'DELETE']
  },
  {
    name: 'restart',
    template: '/v1/stacks/:name/restart',
    re: /^\/v1\/stacks\/([^/]+)\/restart$/,
    methods: ['POST']
  },
  {
    name: 'scale',
    template: '/v1/stacks/:name/scale',
    re: /^\/v1\/stacks\/([^/]+)\/scale$/,
    methods: ['POST']
  },
  {
    name: 'leftovers',
    template: '/v1/stacks/:name/leftovers',
    re: /^\/v1\/stacks\/([^/]+)\/leftovers$/,
    methods: ['GET']
  }
]

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly error: string
  ) {
    super(code)
  }
}

function sha256(v: string): Buffer {
  return createHash('sha256').update(v, 'utf8').digest()
}

function clientAddress(req: http.IncomingMessage): string {
  const a = req.socket.remoteAddress ?? 'unknown'
  return a.startsWith('::ffff:') ? a.slice(7) : a
}

function send(res: http.ServerResponse, status: number, body: unknown, close = false): void {
  if (res.headersSent) return
  const text = JSON.stringify(body ?? null)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(close ? { connection: 'close' } : {})
  })
  res.end(text)
}

function errorBody(e: HttpError): { error: string; code: string } {
  return { error: e.error, code: e.code }
}

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'Body is not valid JSON')
  }
}

/** Reads the body up to BODY_LIMIT_BYTES. Over the limit: drained (bounded) then 413. */
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > DRAIN_LIMIT_BYTES) {
      req.destroy()
      reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Body too large'))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let over = Number.isFinite(declared) && declared > BODY_LIMIT_BYTES
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > BODY_LIMIT_BYTES) over = true
      if (size > DRAIN_LIMIT_BYTES) {
        req.destroy()
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Body too large'))
        return
      }
      if (!over) chunks.push(c)
    })
    req.on('end', () => {
      if (over) reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Body too large'))
      else resolve(Buffer.concat(chunks))
    })
    req.on('error', () => reject(new HttpError(400, 'BAD_REQUEST', 'Request failed')))
  })
}

export function createServer(
  cfg: AgentConfig,
  handlers: Handlers,
  deps: ServerDeps = {}
): http.Server | https.Server {
  const now = deps.now ?? Date.now
  const log: Log = deps.log ?? (() => {})
  const tokenDigest = sha256(cfg.token)
  const badTokens = new Map<string, number[]>()

  function recentBad(address: string, t: number): number[] {
    const list = (badTokens.get(address) ?? []).filter((x) => t - x < BAD_TOKEN_WINDOW_MS)
    if (list.length === 0) badTokens.delete(address)
    else badTokens.set(address, list)
    return list
  }

  function noteBad(address: string, t: number): void {
    if (!badTokens.has(address) && badTokens.size >= MAX_TRACKED_ADDRESSES) {
      for (const a of [...badTokens.keys()]) recentBad(a, t)
      if (badTokens.size >= MAX_TRACKED_ADDRESSES) {
        const oldest = badTokens.keys().next().value
        if (oldest !== undefined) badTokens.delete(oldest)
      }
    }
    const list = badTokens.get(address) ?? []
    list.push(t)
    badTokens.set(address, list)
  }

  function tokenOk(header: string | undefined): boolean {
    const m = /^Bearer ([^\s]+)$/.exec(header ?? '')
    // Compare digests so the comparison is fixed-length and timing-safe.
    return timingSafeEqual(sha256(m ? m[1] : ''), tokenDigest) && !!m
  }

  /**
   * Enrol mode: no bearer exists yet. Health reveals nothing but the mode and version; POST
   * /v1/enrol takes the one-time code (wrong codes share the bad-token limiter); every other
   * route is 503 ENROL_PENDING.
   */
  async function handleEnrol(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    routeName: RouteName | null,
    method: string
  ): Promise<number> {
    const enrol = cfg.enrol
    if (!enrol) throw new HttpError(500, 'INTERNAL', 'Internal error')
    if (routeName === 'health' && method === 'GET') {
      send(res, 200, { mode: 'enrol', agent_version: deps.enrol?.agentVersion ?? '' })
      return 200
    }
    if (routeName !== 'enrol') {
      send(res, 503, { error: 'Waiting for enrolment', code: 'ENROL_PENDING' })
      return 503
    }
    if (method !== 'POST') {
      res.setHeader('allow', 'POST')
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    }
    const fs = deps.enrol?.fs ?? realEnrolFs
    const address = clientAddress(req)
    const t = now()
    if (recentBad(address, t).length >= BAD_TOKEN_LIMIT) {
      send(res, 429, { error: 'Too many bad codes', code: 'TOO_MANY_BAD_TOKENS' }, true)
      return 429
    }
    const body = parseJson(await readBody(req)) as Partial<EnrolBody> | null
    if (!body || typeof body !== 'object' || typeof body.code !== 'string')
      throw new HttpError(400, 'BAD_BODY', 'Body must carry a code and a token')
    if (fs.exists(`${enrol.stateDir}/enrolled`))
      throw new HttpError(409, 'ALREADY_ENROLLED', 'This agent is already enrolled')
    if (!checkEnrolCode(body.code, enrol.hash)) {
      noteBad(address, t)
      throw new HttpError(403, 'ENROL_REFUSED', 'Enrolment refused')
    }
    try {
      writeEnrolment(enrol, body as EnrolBody, fs)
    } catch (err) {
      if (err instanceof EnrolError) throw new HttpError(err.status, err.code, 'Enrolment refused')
      throw err
    }
    // Answer first, then leave: swarm restarts the service and it loads normal mode.
    const exit = deps.enrol?.exit ?? ((c: number) => process.exit(c))
    res.once('finish', () => setImmediate(() => exit(0)))
    send(res, 200, { enrolled: true })
    return 200
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: { route: string; stack: string | null }
  ): Promise<number> {
    const raw = req.url ?? '/'
    const q = raw.indexOf('?')
    const pathname = q < 0 ? raw : raw.slice(0, q)
    const search = new URLSearchParams(q < 0 ? '' : raw.slice(q + 1))
    const method = req.method ?? 'GET'

    const route = ROUTES.find((r) => r.re.test(pathname))
    const param = route ? (route.re.exec(pathname)?.[1] ?? null) : null
    const name = param !== null && STACK_NAME_ROUTE_RE.test(param) ? param : null
    ctx.route = route?.template ?? 'unknown'
    ctx.stack = name

    if (cfg.mode === 'enrol') return handleEnrol(req, res, route?.name ?? null, method)

    // Authentication comes before routing.
    // The token is checked first, so only bad tokens count and the right token is
    // never locked out: behind the swarm routing mesh every caller can share one
    // source address, and an attacker must not be able to lock the Hub out.
    if (!tokenOk(req.headers.authorization)) {
      const address = clientAddress(req)
      const t = now()
      if (recentBad(address, t).length >= BAD_TOKEN_LIMIT) {
        send(res, 429, { error: 'Too many bad tokens', code: 'TOO_MANY_BAD_TOKENS' }, true)
        return 429
      }
      noteBad(address, t)
      send(res, 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' }, true)
      return 401
    }

    // Self-update is off unless the operator turned it on: the route does not exist then.
    const selfUpdateOff = !(cfg.selfUpdate && handlers.selfUpdate)
    // 0.2.7: the Hub's zones exist only where self-update does (a box the Hub built).
    const zonesOff = !(cfg.selfUpdate && cfg.hubZonesFile && handlers.setZones)
    // 0.2.8: the Hub's image list, the same way; the host reboot only with HUB_AGENT_HOST_DIR.
    const imagesOff = !(cfg.selfUpdate && cfg.hubImagesFile && handlers.setImages)
    const rebootOff = !(cfg.hostDir && handlers.rebootHost)
    if (
      !route ||
      route.name === 'enrol' ||
      (route.name === 'self-update' && selfUpdateOff) ||
      (route.name === 'self-zones' && zonesOff) ||
      (route.name === 'self-images' && imagesOff) ||
      (route.name === 'host-reboot' && rebootOff)
    )
      throw new HttpError(404, 'NOT_FOUND', 'Not found')
    if (!route.methods.includes(method)) {
      res.setHeader('allow', route.methods.join(', '))
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed')
    }
    if (param !== null && name === null)
      throw new HttpError(400, 'STACK_NAME_INVALID', 'Invalid stack name')

    const bodyBytes = await readBody(req)
    // 0.2.8: a stack write may carry private-registry credentials for its own pulls. A bad header refuses the request, naming no value.
    let write: WriteOptions = { pullAuth: null }
    if (
      route.name === 'restart' ||
      route.name === 'scale' ||
      (route.name === 'stack' && method === 'PUT')
    ) {
      try {
        write = { pullAuth: parsePullAuth(req.headers[PULL_AUTH_HEADER]) }
      } catch (err) {
        if (err instanceof PullAuthError)
          throw new HttpError(400, 'PULL_AUTH_INVALID', 'The pull credentials are not valid')
        throw err
      }
    }

    let result: HandlerResult
    switch (route.name) {
      case 'health':
        result = await handlers.health()
        break
      case 'list':
        result = await handlers.listStacks()
        break
      case 'restart':
        result = await handlers.restartStack(name as string, parseJson(bodyBytes), write)
        break
      case 'scale':
        result = await handlers.scaleStack(name as string, parseJson(bodyBytes), write)
        break
      case 'self-update':
        result = await (handlers.selfUpdate as (b: unknown) => Promise<HandlerResult>)(
          parseJson(bodyBytes)
        )
        break
      case 'self-zones':
        result = await (handlers.setZones as (b: unknown) => Promise<HandlerResult>)(
          parseJson(bodyBytes)
        )
        break
      case 'self-images':
        result = await (handlers.setImages as (b: unknown) => Promise<HandlerResult>)(
          parseJson(bodyBytes)
        )
        break
      case 'host-reboot':
        result = await (handlers.rebootHost as (b: unknown) => Promise<HandlerResult>)(
          parseJson(bodyBytes)
        )
        break
      case 'leftovers':
        result = await handlers.leftovers(name as string, {
          app: search.get('app'),
          shared: search.get('shared'),
          environment: search.get('environment')
        })
        break
      default: {
        const stack = name as string
        if (method === 'GET') {
          result = await handlers.getStack(stack, { expect: search.get('expect') })
        } else if (method === 'PUT') {
          result = await handlers.putStack(stack, parseJson(bodyBytes), write)
        } else {
          result = await handlers.deleteStack(stack, {
            confirm: search.get('confirm'),
            removeVolumes: search.get('remove_volumes') === '1',
            app: search.get('app'),
            shared: search.get('shared'),
            environment: search.get('environment')
          })
        }
      }
    }
    if (!(Number.isInteger(result?.status) && result.status >= 200 && result.status <= 599)) {
      throw new Error('handler answered without a valid status')
    }
    const after = result.after
    // 'close' follows 'finish', and also comes when the caller hung up first: run it either way.
    if (after) res.once('close', () => setImmediate(() => void after().catch(() => {})))
    send(res, result.status, result.body)
    return result.status
  }

  const listener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const start = now()
    const ctx: { route: string; stack: string | null } = { route: 'unknown', stack: null }
    handle(req, res, ctx)
      .catch((err: unknown) => {
        if (err instanceof HttpError) {
          send(res, err.status, errorBody(err), err.status === 413)
          return err.status
        }
        send(res, 500, { error: 'Internal error', code: 'INTERNAL' })
        return 500
      })
      .then((status) => {
        log({
          t: new Date(start).toISOString(),
          method: req.method ?? '',
          route: ctx.route,
          stack: ctx.stack,
          status,
          ms: Math.max(0, now() - start)
        })
      })
  }

  const server = cfg.tls
    ? https.createServer({ cert: cfg.tls.cert, key: cfg.tls.key, minVersion: 'TLSv1.2' }, listener)
    : http.createServer(listener)
  server.headersTimeout = 15_000
  server.requestTimeout = 60_000
  return server
}
