import type { Command, NivaroClient } from '@nivaro/sdk'
import {
  appendSessionRecordingEvents,
  endSessionRecording,
  sessionRecordingEnabled,
  startSessionRecording
} from '@nivaro/sdk'
import {
  attributeChunkRoutes,
  buildReplayMaskingOptions,
  clipEndOffset,
  createReplayCheckoutState,
  createReplayIdleState,
  currentReplayRoute,
  emitReplayTap,
  instrumentConsole,
  instrumentRequests,
  instrumentSocket,
  isReplayRouteSampled,
  normalizeReplayMasking,
  normalizeReplaySampling,
  noteReplayEvent,
  noteReplayIdle,
  REPLAY_IDLE_RESTART_MS,
  type ReplayClipKind,
  type ReplayMaskingRules,
  type ReplaySampling,
  redactSecrets,
  registerReplayCapture,
  replaySampleDraw,
  setReplayRecorderMode,
  withClipKind
} from '@nivaro/shared'
import { useEffect, useRef } from 'react'
import { useOptionalNivaroClient } from '../context'
import {
  backoffDelay,
  CHUNK_BYTES,
  type ChunkExtra,
  clearResume,
  clipChunkFailure,
  type DrainOutcome,
  errorStatus,
  isResumable,
  KEEPALIVE_CHUNK_BYTES,
  ORPHAN_TTL_MS,
  ReplayUploader,
  readResume,
  sessionStore,
  sharedChunkStore,
  splitBySize,
  writeResume
} from './replayUploadQueue'
import { type AutoRecordSignals, useAutoRecord } from './useAutoRecord'

/**
 * rrweb session recorder for headless frontends — two modes, one hook
 * (the exact model the admin app runs; see admin/src/lib/use-session-recorder.ts).
 *
 * FULL mode (`session_recording_enabled` on the instance): events stream to
 * the server continuously, through a queue that survives failures (#1369):
 * chunks that can't go now wait in IndexedDB and retry with backoff, a reload
 * within ten minutes continues the same recording, and pagehide sends the
 * tail with fetch keepalive. See replayUploadQueue.ts.
 *
 * ERROR-CLIP mode (`error_replay_enabled`, when full recording is off):
 * rrweb records into a rolling IN-MEMORY buffer — two 30s checkout windows,
 * so 30–60s of history — and uploads NOTHING. When the host reports an error,
 * `captureErrorClip()` flushes the buffer as a short recording labelled
 * app='error-clip'; attach the returned `recording_id`/`offset_ms` to your
 * `POST /issues/client` body and the issue links straight to the replay.
 *
 * Drop `useSessionRecorder({ app: 'customer-portal' })` anywhere inside a
 * NivaroProvider (or pass a client explicitly). Needs `rrweb` installed in
 * the host (optional peer dependency; without it the hook warns once and
 * no-ops). Privacy in both modes: every input masked, `nvr-no-record`
 * class blocked, and record field values, rich text and file names masked by
 * the instance's masking rules (#1361); in clip mode events never leave the
 * browser except on error.
 *
 * `captureErrorClip` is a module singleton so an error boundary — a class
 * component far from this hook — can call it without plumbing.
 */

export interface SessionRecorderOptions {
  /** Label shown in the admin replay list — which frontend this is. */
  app?: string
  /** Explicit client; defaults to the NivaroProvider context client. */
  client?: NivaroClient
  /** Force-disable locally regardless of the instance setting. */
  disabled?: boolean
  /**
   * Your app's build or version, stamped on every uploaded chunk so DB Health
   * can show recording cost per build (#1368). Defaults to the
   * @nivaro/react version.
   */
  build?: string
  /**
   * Where the recorder's commands go, under `/api` (default `/session-recordings`): `/enabled`,
   * `/start`, `/:id/events`, `/:id/end` and the pagehide keepalive URL all use it. A partner
   * portal sets `/partner/telemetry/replay`. With a custom base no server auto-record signal
   * starts a recording (those use the internal route).
   */
  pathBase?: string
  /**
   * A host's own feed of the server's auto-record signal (#1371), for a recorder on another base:
   * a partner portal hands its event stream's `replay_record` frames here, so its people get the
   * same server-started recordings (rage clicks, dead clicks) as staff. Keep the function stable
   * (useCallback / module level): a new one restarts the listener.
   */
  autoRecordSignals?: AutoRecordSignals
}

/** The recorder's default command base (the internal routes). */
export const DEFAULT_REPLAY_PATH_BASE = '/session-recordings'

/** `command` re-pointed from `/session-recordings…` to `base…` (unchanged for the default). */
export function withReplayPathBase<T>(command: Command<T>, base: string): Command<T> {
  if (base === DEFAULT_REPLAY_PATH_BASE || !command._path.startsWith(DEFAULT_REPLAY_PATH_BASE))
    return command
  return { ...command, _path: base + command._path.slice(DEFAULT_REPLAY_PATH_BASE.length) }
}

/**
 * An events answer that took the chunk: anything but `{ data: { ok: false } }`. A server that
 * cannot answer a 409 (the partner doorway) says `ok:false` with a reason (daily cap, size cap,
 * recording off): the recorder stops quietly, exactly as on a 409.
 */
export function eventsAccepted(answer: unknown): boolean {
  const data = (answer as { data?: { ok?: unknown } } | null | undefined)?.data
  return !(data && data.ok === false)
}

/** The refusal a stopped-by-answer upload throws: the queue reads it as a 409 (closed). */
const stoppedByAnswer = () => Object.assign(new Error('Recording stopped'), { status: 409 })

declare const __NIVARO_REACT_VERSION__: string | undefined
const PACKAGE_BUILD =
  typeof __NIVARO_REACT_VERSION__ === 'string' ? `nivaro-react@${__NIVARO_REACT_VERSION__}` : ''

export interface ErrorReplayLink {
  recording_id: string
  /** Milliseconds into the recording where the error happened. Null for
   *  clips — the whole clip IS the error context. */
  offset_ms: number | null
}

const FLUSH_MS = 10_000
const FLUSH_COUNT = 150
/**
 * Upload backpressure. Recording shares the page's six connections per
 * origin: a multi-megabyte snapshot POST fired while a record page loads sits
 * in the same queue as the reads that paint it. So uploads are single-flight
 * and sequential, wait for a QUIET window (page loaded, no route change for
 * QUIET_MS) and ride requestIdleCallback when the browser has one. The
 * buffer never grows without bound: past HARD_FLUSH_COUNT events it uploads
 * regardless, and hide / unmount / error capture always force a flush.
 */
const QUIET_MS = 3_000
const HARD_FLUSH_COUNT = 600
// Chunk sizing (CHUNK_BYTES, splitBySize) lives in replayUploadQueue.ts.

/** sessionStorage key for this tab's resumable recording (#1369), per app label. */
const resumeKey = (app?: string) => `nvr_replay_resume${app ? `:${app}` : ''}`

const isOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false

/**
 * A keepalive POST straight to the instance, with the same auth the client
 * uses (its bearer token, or the cookie session when it has none) — the
 * SDK's request() has no keepalive. Null when the client doesn't expose its
 * URL (a test double): callers fall back to client.request.
 */
function keepaliveSender(
  client: NivaroClient,
  pathBase: string = DEFAULT_REPLAY_PATH_BASE
): ((recordingId: string, body: string) => Promise<Response>) | null {
  if (typeof client.url !== 'string' || typeof fetch !== 'function') return null
  return (recordingId, body) => {
    const token = typeof client.getToken === 'function' ? client.getToken() : undefined
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    return fetch(`${client.url}/api${pathBase}/${recordingId}/events`, {
      method: 'POST',
      keepalive: true,
      credentials: token ? 'omit' : 'include',
      headers,
      body
    })
  }
}

/**
 * Upload events in size-bounded chunks, once — error-clip mode only. A 413 /
 * 400 drops THAT chunk and keeps going (one lost snapshot beats a dead clip);
 * a 409 (closed or capped), 401 (signed out, View-as ended), 403 or 404 stops
 * for good — every later chunk would be refused too (clipChunkFailure). Full
 * mode goes through the resilient queue instead.
 */
async function postEventChunks(
  client: NivaroClient,
  recordingId: string,
  nextSeq: () => number,
  events: unknown[],
  extra: { startRoute: string; build: string; pathBase?: string }
): Promise<'ok' | 'closed'> {
  const chunks = splitBySize(events)
  const { routes } = attributeChunkRoutes(chunks, extra.startRoute)
  for (const [i, chunk] of chunks.entries()) {
    const seq = nextSeq()
    try {
      const answer = await client.request(
        withReplayPathBase(
          appendSessionRecordingEvents(recordingId, seq, chunk, {
            route: routes[i],
            ...(extra.build ? { build: extra.build } : {})
          }),
          extra.pathBase ?? DEFAULT_REPLAY_PATH_BASE
        )
      )
      if (!eventsAccepted(answer)) return 'closed'
    } catch (err) {
      const status = errorStatus(err)
      if (clipChunkFailure(status) === 'stop') return 'closed'
      if (status === 413) {
        console.warn(`[session-recorder] chunk ${seq} too large — dropped`)
      }
    }
  }
  return 'ok'
}
/** Buffer checkout window — two of these = the clip length ceiling. */
const CLIP_WINDOW_MS = 30_000
/** One clip per error burst: reuse a clip minted this recently. */
const CLIP_REUSE_MS = 30_000

let warnedMissingRrweb = false

type ClipCapture = (kind: ReplayClipKind) => Promise<ErrorReplayLink | null>
/** #1377 — take the moment now, upload on commit (see prepareReplayClip). */
type ClipSnapshot = (kind: ReplayClipKind) => (() => Promise<ErrorReplayLink | null>) | null
let snapshotFn: ClipSnapshot | null = null
let captureFn: ClipCapture | null = null

/**
 * Grab the replay link for an error being reported right now. Resolves null
 * when no recorder is active (both settings off, recording failed, or the
 * clip upload took longer than 4s) — error reporting must never wait on or
 * break because of replay capture.
 */
export async function captureErrorClip(
  kind: ReplayClipKind = 'error'
): Promise<ErrorReplayLink | null> {
  if (!captureFn) return null
  try {
    return await Promise.race([
      captureFn(kind),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000))
    ])
  } catch {
    return null
  }
}

async function loadRrweb(): Promise<typeof import('rrweb')['record'] | null> {
  try {
    return (await import('rrweb')).record
  } catch {
    if (!warnedMissingRrweb) {
      warnedMissingRrweb = true
      console.warn(
        '[nivaro] session recording is enabled on the instance but `rrweb` is not installed in this app — run `npm i rrweb` to record.'
      )
    }
    return null
  }
}

// ── Replay context instrumentation (mirrors the admin recorder) ─────────────
// Console lines, the page's requests (#1357) and route changes ride the
// recording as rrweb CUSTOM events (type 5) so the replay player can mark
// them on the scrubber and list console + network beside the replay. The
// console and request patches come from @nivaro/shared (one implementation
// with the admin recorder): warn/error only, 200 characters, token-shaped
// text redacted; requests as method, route pattern, status and duration,
// never bodies. Returns an undo function.
function instrumentReplayContext(
  addCustomEvent: (tag: string, payload: unknown) => void,
  onRoute?: () => void
): () => void {
  const undoConsole = instrumentConsole(addCustomEvent)
  const undoRequests = instrumentRequests(addCustomEvent)
  const undoSocket = instrumentSocket(addCustomEvent)
  const routeEvent = () => {
    onRoute?.()
    try {
      // A query string can carry a reset or invite token — redact like the console.
      addCustomEvent('route', {
        path: redactSecrets(window.location.pathname + window.location.search)
      })
    } catch {
      /* best-effort */
    }
  }
  const origPush = history.pushState.bind(history)
  const origReplace = history.replaceState.bind(history)
  history.pushState = (...a: Parameters<History['pushState']>) => {
    origPush(...a)
    routeEvent()
  }
  history.replaceState = (...a: Parameters<History['replaceState']>) => {
    origReplace(...a)
    routeEvent()
  }
  window.addEventListener('popstate', routeEvent)
  routeEvent() // the starting page is a marker too
  return () => {
    undoConsole()
    undoRequests()
    undoSocket()
    history.pushState = origPush
    history.replaceState = origReplace
    window.removeEventListener('popstate', routeEvent)
  }
}

export function useSessionRecorder(options: SessionRecorderOptions = {}) {
  const contextClient = useOptionalNivaroClient()
  const client = options.client ?? contextClient
  const appLabel = options.app
  const disabled = options.disabled ?? false
  const build = options.build ?? PACKAGE_BUILD
  const pathBase = options.pathBase ?? DEFAULT_REPLAY_PATH_BASE
  // #1371 — replay:record signals (rage click, monitor, breaker…). The default base hears them
  // on the host's socket; another base (a partner portal) hears them from the host's own feed.
  useAutoRecord({
    client,
    disabled: disabled || (pathBase !== DEFAULT_REPLAY_PATH_BASE && !options.autoRecordSignals),
    pathBase,
    signals: options.autoRecordSignals
  })

  const stateRef = useRef<{
    // Full mode's recording id and seq live in its ReplayUploader.
    buffer: unknown[]
    stop: (() => void) | null
    uninstrument: (() => void) | null
    dead: boolean
    startedAt: number
    prevWindow: unknown[]
    lastClip: { at: number; link: ErrorReplayLink | null } | null
    lastNavAt: number
    inFlight: Promise<void> | null
    flushAfter: boolean
    // #1368 — route attribution and per-route sampling.
    route: string
    bufferRoute: string
    prevWindowRoute: string
    sampled: boolean
  }>({
    buffer: [],
    stop: null,
    uninstrument: null,
    dead: false,
    startedAt: 0,
    prevWindow: [],
    lastClip: null,
    lastNavAt: 0,
    inFlight: null,
    flushAfter: false,
    route: '/',
    bufferRoute: '/',
    prevWindowRoute: '/',
    sampled: true
  })

  useEffect(() => {
    if (!client || disabled || typeof window === 'undefined') return
    let cancelled = false
    const state = stateRef.current
    state.dead = false
    const api = client
    const storage = sessionStore()
    const RESUME_KEY = resumeKey(appLabel)
    const store = sharedChunkStore()
    const viaKeepalive = keepaliveSender(api, pathBase)
    /** Every recorder command, on this recorder's base. */
    const at = <T>(command: Command<T>): Command<T> => withReplayPathBase(command, pathBase)
    /**
     * POST one queued chunk. While the page is hidden (it may be unloading)
     * a small chunk rides fetch keepalive so it outlives the page.
     */
    const sendChunk = async (
      id: string,
      seq: number,
      events: unknown[],
      keepalive: boolean,
      extra: ChunkExtra = {}
    ) => {
      if (!keepalive || !viaKeepalive) {
        const answer = await api.request(at(appendSessionRecordingEvents(id, seq, events, extra)))
        if (!eventsAccepted(answer)) throw stoppedByAnswer()
        return
      }
      const res = await viaKeepalive(id, JSON.stringify({ seq, events, ...extra }))
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
      // A keepalive answer may be read (the page is usually still there): ok:false stops too.
      const answer = typeof res.json === 'function' ? await res.json().catch(() => null) : null
      if (!eventsAccepted(answer)) throw stoppedByAnswer()
    }
    const uploader = new ReplayUploader({ store, send: sendChunk, online: isOnline })
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    /** Uploads wait until then after a transient failure (backoff). */
    let retryAt = 0

    const quiet = () =>
      document.readyState === 'complete' && Date.now() - state.lastNavAt >= QUIET_MS

    /**
     * Remember the recording for a reload in this tab (sessionStorage). No
     * user id here — the SDK identity is a token we won't copy into storage;
     * a resumed id that isn't ours answers 403 and a fresh recording starts.
     */
    function saveResume() {
      if (!uploader.recordingId) return
      writeResume(storage, RESUME_KEY, {
        recordingId: uploader.recordingId,
        nextSeq: uploader.nextSeq,
        startedAt: state.startedAt,
        lastActivityAt: Date.now()
      })
    }

    function clearRetry() {
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      retryAt = 0
    }

    function scheduleRetry() {
      clearRetry()
      const delay = backoffDelay(uploader.attempt)
      retryAt = Date.now() + delay
      retryTimer = setTimeout(() => {
        retryTimer = null
        retryAt = 0
        void flush(true)
      }, delay)
    }

    /**
     * 409 (closed / capped) or a recording that will never take a chunk (401
     * signed out or View-as ended, 403, 404): stop recording, drop the queue
     * and the buffer — nothing is retried, resumed or sent on pagehide.
     */
    function kill() {
      state.dead = true
      state.stop?.()
      state.stop = null
      state.buffer = []
      clearRetry()
      uploader.discard()
      uploader.stopped = true
      clearResume(storage, RESUME_KEY)
    }

    /**
     * Move buffered events into the queue — their seq is fixed from here on.
     * While the page may be unloading the chunks are cut small enough to
     * ride fetch keepalive.
     */
    function enqueueBuffer(hiding: boolean) {
      if (state.buffer.length === 0 || !uploader.recordingId) return
      const events = state.buffer
      state.buffer = []
      const chunks = splitBySize(events, hiding ? KEEPALIVE_CHUNK_BYTES : CHUNK_BYTES)
      // #1368 — each chunk is attributed to the route at its first event.
      const { routes } = attributeChunkRoutes(chunks, state.bufferRoute)
      for (const [i, chunk] of chunks.entries()) {
        uploader.enqueue(chunk, { route: routes[i], ...(build ? { build } : {}) })
      }
      saveResume()
    }

    async function afterDrain(outcome: DrainOutcome): Promise<void> {
      // After cleanup the shared stateRef may already belong to the next
      // run of this effect — a late outcome must not stop ITS rrweb.
      if (cancelled) return
      if (outcome === 'retry') scheduleRetry()
      else if (outcome === 'closed' || outcome === 'abandoned') kill()
      else if (outcome === 'stale') {
        // The recording this tab was resuming is gone (ended, purged, not
        // this identity's). Start a fresh one and move this page's chunks —
        // the opening full snapshot among them — onto it.
        try {
          const started = await api.request(at(startSessionRecording(appLabel)))
          if (cancelled) return
          uploader.rebase(started.data.id)
          state.startedAt = Date.now()
          saveResume()
          state.flushAfter = true
        } catch {
          kill()
        }
      }
      // 'offline' waits for the online event; 'ok' has nothing left to do.
    }

    /**
     * Single-flight: one upload at a time, chunks in seq order. A forced
     * flush that lands mid-upload runs again once that upload settles; an
     * unforced one just waits for the next tick. Chunks that fail stay
     * queued (and in IndexedDB) and go again after the backoff.
     */
    function flush(force = false, hiding = false): Promise<void> {
      if (state.inFlight) {
        if (force) state.flushAfter = true
        return state.inFlight
      }
      if (state.dead || !uploader.recordingId) return Promise.resolve()
      if (!force && !quiet() && state.buffer.length < HARD_FLUSH_COUNT) return Promise.resolve()
      enqueueBuffer(hiding)
      if (!uploader.hasPending() || Date.now() < retryAt) return Promise.resolve()
      state.inFlight = uploader
        .drain(hiding)
        .then(afterDrain)
        .catch(() => {})
        .finally(() => {
          state.inFlight = null
          if (state.flushAfter) {
            state.flushAfter = false
            void flush(true)
          }
        })
      return state.inFlight
    }

    /**
     * Back after a long break (REPLAY_IDLE_RESTART_MS without input): what
     * follows is a new recording. What the old one still has queued goes
     * first; when it cannot (offline, backing off) or no new recording can
     * be started, the old recording carries on.
     */
    async function restartRecording(): Promise<void> {
      const previous = uploader.recordingId
      if (!previous || state.dead) return
      await flush(true).catch(() => {})
      if (cancelled || state.dead || uploader.recordingId !== previous || uploader.hasPending()) {
        return
      }
      try {
        const started = await api.request(at(startSessionRecording(appLabel)))
        if (cancelled || state.dead) return
        void api.request(at(endSessionRecording(previous))).catch(() => {})
        uploader.begin(started.data.id)
        state.startedAt = Date.now()
        saveResume()
      } catch {
        /* the old recording carries on */
      }
    }

    /** Timer / count-triggered flush: yield to page work first. */
    function scheduleFlush() {
      const ric = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void
        }
      ).requestIdleCallback
      if (ric) ric(() => void flush(), { timeout: FLUSH_MS })
      else void flush()
    }

    async function startFull() {
      const record = await loadRrweb()
      if (cancelled || !record) return
      void store.prune(Date.now() - ORPHAN_TTL_MS)
      // A reload in this tab within the resume window continues the same
      // recording: no start call, seq carries on, and whatever the previous
      // page could not upload goes first. If the server no longer takes that
      // id, the first upload answers 'stale' and a fresh recording starts
      // then (afterDrain).
      const saved = readResume(storage, RESUME_KEY)
      if (saved && isResumable(saved, Date.now())) {
        const restored = await store.list(saved.recordingId)
        if (cancelled) return
        uploader.begin(saved.recordingId, saved.nextSeq, { trusted: false, restored })
        state.startedAt = saved.startedAt
      } else {
        if (saved) {
          void store.clear(saved.recordingId)
          clearResume(storage, RESUME_KEY)
        }
        const started = await api.request(at(startSessionRecording(appLabel)))
        if (cancelled) return
        uploader.begin(started.data.id)
        state.startedAt = Date.now()
      }
      saveResume()
      state.lastNavAt = Date.now()
      // #1368 — per-route sampling: one draw per tab session; events on a
      // sampled-out route are dropped, and coming back to a sampled route
      // takes a full snapshot so the replay resumes from a whole page.
      const draw = replaySampleDraw(storage)
      state.route = currentReplayRoute()
      state.bufferRoute = state.route
      state.sampled = isReplayRouteSampled(sampling, state.route, draw)
      const onRouteSample = () => {
        state.route = currentReplayRoute()
        const was = state.sampled
        state.sampled = isReplayRouteSampled(sampling, state.route, draw)
        if (state.sampled && !was) {
          try {
            ;(record as unknown as { takeFullSnapshot?: (c?: boolean) => void }).takeFullSnapshot?.(
              true
            )
          } catch {
            /* the next checkout snapshot covers it */
          }
        }
      }
      // Checkouts: a minute while someone is using the tab, 15 min otherwise
      // (packages/shared replay-checkout.ts) — rrweb's own 60 s checkout filled the 15 MB
      // per-recording cap from a tab left on a self-updating page.
      const checkout = createReplayCheckoutState()
      // Nothing is recorded while nobody is at the tab (packages/shared replay-idle.ts):
      // five minutes without input pauses, the first input resumes from a full snapshot.
      const idle = createReplayIdleState()
      const resumeFromIdle = (idleMs: number) => {
        // Outside rrweb's emit: the snapshot emits through this same callback.
        setTimeout(() => {
          void (async () => {
            if (idleMs >= REPLAY_IDLE_RESTART_MS) await restartRecording()
            if (cancelled || state.dead) return
            try {
              ;(
                record as unknown as { takeFullSnapshot?: (c?: boolean) => void }
              ).takeFullSnapshot?.(true)
            } catch {
              /* the idle gate records again after its wait */
            }
          })()
        }, 0)
      }
      state.stop =
        record({
          emit(event: unknown) {
            // A live screen share with support rides the full recording too (it is not gated
            // by sampling or idle: the person asked to show their screen now).
            emitReplayTap(event)
            const idleAction = noteReplayIdle(idle, event)
            if (!state.sampled) return
            if (idleAction !== 'keep') {
              if (idleAction === 'resume') resumeFromIdle(idle.idleMs)
              return
            }
            if (state.buffer.length === 0) state.bufferRoute = state.route
            state.buffer.push(event)
            if (state.buffer.length >= FLUSH_COUNT) scheduleFlush()
            if (noteReplayEvent(checkout, event))
              // Outside rrweb's emit: the snapshot emits through this same callback.
              setTimeout(() => {
                try {
                  ;(
                    record as unknown as { takeFullSnapshot?: (c?: boolean) => void }
                  ).takeFullSnapshot?.(true)
                } catch {
                  /* the next one is due again */
                  checkout.pending = false
                }
              }, 0)
          },
          ...buildReplayMaskingOptions(() => masking)
        }) ?? null
      state.uninstrument = instrumentReplayContext(
        (tag, payload) =>
          (record as unknown as { addCustomEvent: (t: string, p: unknown) => void }).addCustomEvent(
            tag,
            payload
          ),
        () => {
          state.lastNavAt = Date.now()
          onRouteSample()
        }
      )
      // A live full recording answers an error capture with itself + the
      // error's offset, after pushing whatever is still buffered.
      // (Queued chunks may still be on their way; the link is valid either
      // way and they land on retry.)
      captureFn = async () => {
        if (!uploader.recordingId) return null
        const offset = Date.now() - state.startedAt
        await flush(true).catch(() => {})
        if (!uploader.recordingId) return null
        return { recording_id: uploader.recordingId, offset_ms: offset }
      }
      setReplayRecorderMode('full')
      snapshotFn = () => {
        if (!uploader.recordingId) return null
        const offset = Date.now() - state.startedAt
        return async () => {
          await flush(true).catch(() => {})
          if (!uploader.recordingId) return null
          return { recording_id: uploader.recordingId, offset_ms: offset }
        }
      }
    }

    async function startClip() {
      const record = await loadRrweb()
      if (cancelled || !record) return
      state.buffer = []
      state.prevWindow = []
      state.route = currentReplayRoute()
      state.bufferRoute = state.route
      state.prevWindowRoute = state.route
      state.stop =
        record({
          emit(event: unknown, isCheckout?: boolean) {
            emitReplayTap(event) // #1371 — an auto recording rides the buffer
            if (isCheckout) {
              // A checkout event is a full DOM snapshot — it starts a
              // self-sufficient window, so the one before last can drop.
              state.prevWindow = state.buffer
              state.prevWindowRoute = state.bufferRoute
              state.buffer = [event]
              state.bufferRoute = state.route
            } else {
              state.buffer.push(event)
            }
          },
          ...buildReplayMaskingOptions(() => masking),
          checkoutEveryNms: CLIP_WINDOW_MS
        }) ?? null
      state.uninstrument = instrumentReplayContext(
        (tag, payload) =>
          (record as unknown as { addCustomEvent: (t: string, p: unknown) => void }).addCustomEvent(
            tag,
            payload
          ),
        () => {
          state.route = currentReplayRoute()
        }
      )

      setReplayRecorderMode('clip')
      // #1377 — the buffer as it is NOW; nothing uploads until commit.
      snapshotFn = (kind) => {
        const events = [...state.prevWindow, ...state.buffer]
        const startRoute = state.prevWindow.length > 0 ? state.prevWindowRoute : state.bufferRoute
        if (events.length === 0 || !client) return null
        const offset = clipEndOffset(events, kind)
        return async () => {
          const started = await client.request(
            at(withClipKind(startSessionRecording(appLabel ?? 'error-clip', undefined, true), kind))
          )
          const id = started.data.id
          let clipSeq = 0
          const sent = await postEventChunks(client, id, () => clipSeq++, events, {
            startRoute,
            build,
            pathBase
          })
          // A refused clip (closed, signed out) takes no end call either.
          if (sent === 'ok') await client.request(at(endSessionRecording(id))).catch(() => {})
          return { recording_id: id, offset_ms: offset }
        }
      }
      captureFn = async (kind) => {
        // One error clip per burst — a render-loop error must not mint dozens.
        if (kind === 'error') {
          if (state.lastClip && Date.now() - state.lastClip.at < CLIP_REUSE_MS) {
            return state.lastClip.link
          }
          state.lastClip = { at: Date.now(), link: null }
        }
        const upload = snapshotFn?.(kind)
        if (!upload) return null
        const link = await upload()
        if (kind === 'error') state.lastClip = { at: Date.now(), link }
        return link
      }
    }

    let fullMode = false
    /** #1361 — the instance's masking rules, read live by rrweb's mask functions. */
    let masking: ReplayMaskingRules = normalizeReplayMasking(null)
    /** #1368 — per-route sampling rules. */
    let sampling: ReplaySampling = normalizeReplaySampling(null)
    async function start() {
      try {
        const modes = await client!.request(at(sessionRecordingEnabled()))
        if (cancelled) return
        masking = normalizeReplayMasking(modes.data.masking)
        sampling = normalizeReplaySampling(modes.data.sampling)
        // Today's byte cap reached (#1368): nothing records — the server
        // would refuse the start, clips included.
        const capReached = modes.data.cap_reached === true
        fullMode = modes.data.enabled === true && !capReached
        const clipMode =
          modes.data.enabled !== true && modes.data.error_replay === true && !capReached
        if (fullMode) await startFull()
        else if (clipMode) await startClip()
      } catch {
        /* recording is best-effort — never disturb the host app */
      }
    }

    void start()
    const timer = setInterval(scheduleFlush, FLUSH_MS)
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush(true, true)
    }
    document.addEventListener('visibilitychange', onHide)

    /**
     * The page is going away (reload, navigation, tab close). Queue the
     * buffer (≤10s of events) in keepalive-sized chunks — that also writes
     * them to IndexedDB — then send what fits in the keepalive allowance.
     * No end call: a reload in this tab continues this recording, and the
     * server already reads "live" off last_event_at. Without a keepalive
     * route (a client that doesn't expose its URL) the IndexedDB copy alone
     * carries the tail to the next load.
     */
    const onPageHide = () => {
      if (state.dead || !uploader.recordingId) return
      enqueueBuffer(true)
      saveResume()
      if (!isOnline() || !viaKeepalive) return
      for (const { chunk, body } of uploader.keepaliveBatch()) {
        try {
          void viaKeepalive(chunk.recordingId, body).catch(() => {})
        } catch {
          /* over the browser's keepalive allowance — the next load sends it */
        }
      }
    }
    window.addEventListener('pagehide', onPageHide)

    const onOnline = () => {
      clearRetry()
      void flush(true)
    }
    window.addEventListener('online', onOnline)

    return () => {
      cancelled = true
      captureFn = null
      snapshotFn = null
      setReplayRecorderMode(null)
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('online', onOnline)
      clearInterval(timer)
      clearRetry()
      state.uninstrument?.()
      state.uninstrument = null
      state.stop?.()
      state.stop = null
      state.prevWindow = []
      // A real unmount — the host turned recording off or tore the provider
      // down — ends the recording: one last upload attempt, then end, and
      // nothing is left behind to retry or resume.
      void flush(true).then(() => {
        const id = uploader.recordingId
        if (!id) return
        if (!state.dead) void api.request(at(endSessionRecording(id))).catch(() => {})
        uploader.discard()
        uploader.recordingId = null
        clearResume(storage, RESUME_KEY)
      })
    }
  }, [client, disabled, appLabel, build, pathBase])
}

// #1370 — shared surfaces (reportClientCrash, the support dialog, Report a
// problem) reach this recorder through the shared registry, never by
// importing the host.
registerReplayCapture(
  (kind) => captureErrorClip(kind),
  (kind) => snapshotFn?.(kind) ?? null
)
