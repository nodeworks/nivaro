import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import tls from 'node:tls'
import { AGENT_TIMEOUTS, AgentError, agentRequest } from './agent-client.js'
import { agentOrigin } from './driver-config.js'

/**
 * Certificate-pinned calls to a Hub agent (AWS deploy location, agent 0.2.6). A machine the Hub
 * builds makes its own self-signed certificate and prints its SHA-256 fingerprint to the EC2
 * console; the Hub reads it there and trusts exactly that certificate for this agent — never the
 * system store, never "any certificate". The pin replaces chain verification for one connection;
 * without a pin, calls go through plain fetch with normal verification.
 *
 * The pin is checked on `secureConnect`, before a single request byte is written: a mismatch
 * destroys the socket, so neither the bearer token nor an enrol code ever reaches the wrong
 * machine. Response handling (redirect, timeout, body size, error codes) is agent-client.ts's,
 * shared with the unpinned path.
 *
 * agent-client.ts and this file import each other; both only use the other's exports inside
 * functions, never while the module loads, so the order they load in does not matter.
 */

/** What `POST /v1/enrol` takes (the Hub's copy of packages/hub-agent/src/enrol.ts EnrolBody). */
export type EnrolBody = {
  code: string
  token: string
  files?: { registry_auth?: string; ca_bundle?: string }
}

/** The answer of a pinned request: the parts of a fetch Response the client reads. */
export type PinnedAnswer = {
  status: number
  headers: Headers
  body: ReadableStream<Uint8Array> | null
}

/**
 * A fingerprint as 64 lower-case hex characters: `sha256:<hex>` (the driver config form) or the
 * colon form Node and openssl print (`AB:CD:…`), in either case. null for anything else.
 */
export function pinHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const hex = raw
    .trim()
    .replace(/^sha256:/i, '')
    .replace(/:/g, '')
    .toLowerCase()
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null
}

/** Writing a token and two small files takes the agent well under this. */
const ENROL_TIMEOUT_MS = 30_000

const timeoutError = (ms: number) =>
  new DOMException(`No answer within ${Math.round(ms / 1000)} s`, 'TimeoutError')

/** The response's headers as a Headers object; a header value Headers refuses is left out. */
function toHeaders(res: IncomingMessage): Headers {
  const h = new Headers()
  const raw = res.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      h.append(raw[i], raw[i + 1])
    } catch {
      // A malformed header from the agent is not worth failing the call over.
    }
  }
  return h
}

/**
 * One https request to `url` over a TLS connection whose leaf certificate must have the pinned
 * SHA-256 fingerprint. `timeoutMs` bounds the whole call, reading the body included (a timeout
 * errors the body stream with a TimeoutError, as fetch's AbortSignal.timeout does). Redirects are
 * never followed: a 3xx comes back as its status.
 */
export function pinnedFetch(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number },
  fingerprint: string
): Promise<PinnedAnswer> {
  const pin = pinHex(fingerprint)
  if (!pin)
    return Promise.reject(
      new AgentError('PIN_INVALID', 0, 'The pinned agent fingerprint is not a SHA-256 fingerprint')
    )
  // A pin over plain http would mean no check at all.
  if (url.protocol !== 'https:')
    return Promise.reject(
      new AgentError('PIN_NEEDS_HTTPS', 0, 'A pinned Hub agent must be reached over https')
    )
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  const port = url.port ? Number(url.port) : 443

  return new Promise<PinnedAnswer>((resolve, reject) => {
    let settled = false
    let timedOut = false
    let finished = false
    // Set once the response arrived: the body stream's own failure path.
    let failBody: ((err: unknown) => void) | null = null

    const socket = tls.connect({
      host,
      port,
      // SNI carries names only; an address literal is sent without it.
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1']
    })

    const timer = setTimeout(() => {
      timedOut = true
      socket.destroy()
      const err = timeoutError(init.timeoutMs)
      if (failBody) failBody(err)
      else fail(err)
    }, init.timeoutMs)
    timer.unref()

    const done = () => {
      finished = true
      clearTimeout(timer)
    }
    function fail(err: unknown) {
      done()
      socket.destroy()
      if (settled) return
      settled = true
      reject(err)
    }

    socket.on('error', (err) => {
      if (timedOut) return
      if (failBody) failBody(err)
      else fail(err)
    })

    socket.once('secureConnect', () => {
      const presented = pinHex(socket.getPeerCertificate()?.fingerprint256)
      if (presented !== pin) {
        // Nothing has been written yet: the socket goes before any request byte does.
        fail(
          new AgentError(
            'PIN_MISMATCH',
            0,
            `The Hub agent at ${url.origin} presented a certificate other than the pinned one`
          )
        )
        return
      }

      const headers: Record<string, string> = { ...init.headers }
      if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body))
      const req = https.request(
        {
          host,
          port,
          method: init.method,
          path: `${url.pathname}${url.search}`,
          headers,
          createConnection: () => socket
        },
        (res) => {
          let ctl: ReadableStreamDefaultController<Uint8Array>
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              ctl = c
            },
            pull() {
              res.resume()
            },
            cancel() {
              done()
              socket.destroy()
            }
          })
          failBody = (err) => {
            if (finished) return
            done()
            socket.destroy()
            try {
              ctl.error(timedOut ? timeoutError(init.timeoutMs) : err)
            } catch {
              // Already closed or cancelled.
            }
          }
          res.on('data', (chunk: Buffer) => {
            if (finished) return
            ctl.enqueue(new Uint8Array(chunk))
            if ((ctl.desiredSize ?? 1) <= 0) res.pause()
          })
          res.once('end', () => {
            if (finished) return
            done()
            socket.end()
            ctl.close()
          })
          res.on('error', (err) => failBody?.(err))
          res.once('close', () => {
            if (!finished) failBody?.(new Error('The agent closed the connection mid-answer'))
          })
          settled = true
          resolve({ status: res.statusCode ?? 0, headers: toHeaders(res), body })
        }
      )
      req.on('error', (err) => {
        if (timedOut) return
        if (failBody) failBody(err)
        else fail(err)
      })
      req.end(init.body)
    })
  })
}

/** The checked origin for a pinned enrol call (https only). */
function enrolOrigin(origin: string): string {
  const o = agentOrigin(origin)
  if (!o?.startsWith('https:'))
    throw new AgentError('PIN_NEEDS_HTTPS', 0, 'A pinned Hub agent must be reached over https')
  return o
}

/**
 * `GET /v1/health` without a bearer, pinned: an agent in enrol mode answers its mode and
 * version; one in normal mode refuses a call without a token (401, or 429 once that address has
 * made too many), which reads as `normal` with no version.
 */
export async function agentEnrolHealth(
  origin: string,
  fingerprint: string
): Promise<{ mode: 'enrol' | 'normal'; agent_version: string }> {
  let h: { mode?: unknown; agent_version?: unknown } | null
  try {
    h = await agentRequest<{ mode?: unknown; agent_version?: unknown }>(
      { origin: enrolOrigin(origin), pin: fingerprint, bearer: null },
      { what: 'health', method: 'GET', path: '/v1/health', timeoutMs: AGENT_TIMEOUTS.health }
    )
  } catch (err) {
    if (err instanceof AgentError && (err.status === 401 || err.status === 429))
      return { mode: 'normal', agent_version: '' }
    throw err
  }
  const version = h?.agent_version
  if (h?.mode !== 'enrol' || typeof version !== 'string' || !/^[0-9A-Za-z.+-]{0,64}$/.test(version))
    throw new AgentError(
      'AGENT_INCOMPATIBLE',
      200,
      `The Hub agent at ${origin} answered health with something other than enrol mode`
    )
  return { mode: 'enrol', agent_version: version }
}

/**
 * `POST /v1/enrol` (no bearer), pinned: hands the agent its token and optional files with the
 * one-time code. Refusals keep the agent's code: 403 ENROL_REFUSED, 409 ALREADY_ENROLLED, 400
 * TOKEN_WEAK (and the other body checks), 429 TOO_MANY_BAD_TOKENS. No error carries the code or
 * the token.
 */
export async function agentEnrol(
  origin: string,
  fingerprint: string,
  body: EnrolBody
): Promise<void> {
  await agentRequest(
    { origin: enrolOrigin(origin), pin: fingerprint, bearer: null },
    { what: 'enrol', method: 'POST', path: '/v1/enrol', body, timeoutMs: ENROL_TIMEOUT_MS }
  )
}
