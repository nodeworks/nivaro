/**
 * Session replay player on rrweb's own Replayer engine — the /session-replays page and the
 * Traffic Map's recording panel both use it. (rrweb-player 2.x ships a broken build — its bundle
 * never constructs a Replayer — so the controls live here: play/pause, scrubber, speed,
 * auto-scaled viewport, live follow, route + console markers above the scrubber, the
 * server-side event rail (#1356) under it and the Console / Network panel (#1357) beside it.)
 */
import { TipLayer } from '@nivaro/shared'
import { PictureInPicture2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'
import { ChapterList, useChapterKeys } from './ChapterList'
import { buildChapters, chapterIndexAt } from './chapters'
import type { ReplayControls } from './controls'
import { EventRail } from './EventRail'
import { type InspectableReplayer, ReplayInspector } from './Inspector'
import { createLiveIdle, liveIdleLabel, liveIdleMs, noteLiveEvents } from './idle'
import { findInactiveGaps, type InactiveGap } from './inactivity'
import { REPLAY_FRAME_STYLE_RULES, startLiveFollow } from './live'
import { fetchRecordingEvents } from './load-events'
import {
  activeIndex,
  appendReplayContext,
  fmtClock,
  fmtWallClock,
  parseReplayContext,
  type RailItem,
  type RailKind,
  type ReplayContext,
  railMarkers
} from './logic'
import { installMouseTail } from './mouse-tail'
import { ReplayNotesPanel } from './NotesPanel'
import { NotesRail } from './NotesRail'
import { useReplayNoteList } from './notes'
import { crossedEnd } from './play-all-logic'
import { RangeActions, RangeTrack } from './RangeBar'
import type { ReplayRange } from './range'
import { ReplaySidePanel } from './SidePanel'
import { SkipBands, SkippingBadge, SkipToggle, useSkipInactivity } from './SkipInactivity'
import {
  boundsChanged,
  DEVICE_BEZEL_PX,
  DEVICE_CORNER,
  fitScale,
  type ReplayDevice,
  replayDevice,
  type ViewportSize,
  viewportBounds
} from './viewport'
import { WatchTogetherBar } from './WatchTogether'

const SPEEDS = [1, 2, 4, 8]

/** The Console / Network column right of the frame (w-80 + the gap). */
const SIDE_PANEL_PX = 320 + 12
/** Below this viewport width a 'side' panel stacks under the controls instead. */
const SIDE_MIN_VIEWPORT = 1100

const NO_CONTEXT: ReplayContext = { routes: [], console: [], network: [], socket: [] }
const NO_NOTES: never[] = []

function useWideViewport(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= SIDE_MIN_VIEWPORT
  )
  useEffect(() => {
    const on = () => setWide(window.innerWidth >= SIDE_MIN_VIEWPORT)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return wide
}

export function ReplayPlayer({
  recordingId,
  startAt,
  live,
  minHeight = 400,
  panel = 'side',
  eventsUrl,
  readOnly = false,
  span,
  onFloat,
  controlsRef
}: {
  recordingId: string
  /** Offset into the recording (ms); playback opens 5 s before it. */
  startAt?: number | null
  /**
   * Wall-clock window (epoch ms) — a replay search hit (#1374) opens where the
   * record or field was touched. `from` wins over `startAt`. With `to`,
   * playback pauses the first time it crosses it and calls `onEnd` (also when
   * the recording finishes first) — Play all (#1398) moves to the next segment.
   */
  span?: { from: number; to?: number; onEnd?: () => void } | null
  live?: boolean
  /** Frame height before the first snapshot scales it (a narrow panel wants less). */
  minHeight?: number
  /**
   * Where the Console / Network panel goes: 'side' (right of the frame — the
   * Session replays sheet; stacks on a narrow window) or 'stacked' (under the
   * controls — narrow hosts like the Traffic Map's Recording level).
   */
  panel?: 'side' | 'stacked' | 'none'
  /**
   * Play events from here instead of the admin endpoint — a share link
   * (#1362) plays only its window, for a viewer who may not be an admin: no
   * event rail and no range actions.
   */
  eventsUrl?: string
  /**
   * Watch only (special permission core.replays.watch, not an administrator): the notes rail
   * reads, but no range actions (clips, shares), no watch party and no note writing — those
   * routes stay with administrators.
   */
  readOnly?: boolean
  /** #1401 — shows a Float button; called with the playhead to hand over. */
  onFloat?: (time: number) => void
  /** Filled while the replay is ready: read / drive the playhead from the host. */
  controlsRef?: { current: ReplayControls | null }
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const replayerRef = useRef<{
    play: (t?: number) => void
    pause: (t?: number) => void
    getCurrentTime: () => number
    getMetaData: () => { totalTime: number }
    setConfig: (c: { speed?: number }) => void
    on: (ev: string, cb: () => void) => void
    destroy?: () => void
    wrapper: HTMLElement
    iframe: HTMLIFrameElement
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  // #1411 — a cold recording is being loaded back from storage.
  const [fromStorage, setFromStorage] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [time, setTime] = useState(0)
  const [total, setTotal] = useState(0)
  // Epoch ms of the first event: the wall clock beside the playhead = firstTs + time.
  const [firstTs, setFirstTs] = useState(0)
  const playingRef = useRef(false)
  playingRef.current = playing
  const lastSeqRef = useRef<number>(-1)
  // A row clicked while following live: exit live, then open the recording there.
  const pendingSeekRef = useRef<number | null>(null)
  const spanRef = useRef(span)
  spanRef.current = span
  /**
   * Timestamp of the first event — offsets are measured from it, and streamed
   * (live) custom events are placed against it.
   */
  const firstTsRef = useRef(0)
  const spanDoneRef = useRef(false)
  const prevTimeRef = useRef(0)
  const [following, setFollowing] = useState(!!live)
  // Live follow: how long since the person last clicked, typed, scrolled or moved (./idle).
  const idleRef = useRef(createLiveIdle())
  const [idleNow, setIdleNow] = useState(() => Date.now())
  // #1366 / #1415 / #1362 range on the scrubber: raise an issue, save a clip, share it.
  const [range, setRange] = useState<ReplayRange | null>(null)
  // Replay context: route changes, the user's console lines and (#1357) the
  // page's requests ride the recording as rrweb custom events (type 5) —
  // ticks on the scrubber, the Console / Network panel beside the player.
  const [ctx, setCtx] = useState<ReplayContext>(NO_CONTEXT)
  const ticks = useMemo(
    () =>
      [
        ...ctx.routes.map((r) => ({ offset: r.offset, color: '#38bdf8', tip: r.text })),
        ...ctx.console
          .filter((c) => c.level !== 'info')
          .map((c) => ({
            offset: c.offset,
            color: c.level === 'error' ? '#ef4444' : '#f59e0b',
            tip: `${c.level}: ${c.text.slice(0, 120)}`
          })),
        // Connection changes only: events are many, they list in the Live tab.
        ...ctx.socket
          .filter((s) => s.kind !== 'event')
          .map((s) => ({
            offset: s.offset,
            color: '#a78bfa',
            tip: `socket: ${s.name}${s.detail ? ` (${s.detail})` : ''}`
          }))
      ].sort((a, b) => a.offset - b.offset),
    [ctx]
  )
  const wide = useWideViewport()
  const hasPanel = ctx.console.length > 0 || ctx.network.length > 0 || ctx.socket.length > 0
  const sideBySide = panel === 'side' && wide
  // Read by rescale() inside the load effect: the frame's width budget.
  const sideReserveRef = useRef(0)
  sideReserveRef.current = sideBySide && hasPanel ? SIDE_PANEL_PX : 0
  const rescaleRef = useRef<(() => void) | null>(null)
  // The largest viewport the recording has: one steady scale for all of it (./viewport).
  const viewportRef = useRef<ViewportSize | null>(null)
  // A native app's recording plays inside a phone / tablet frame (./viewport replayDevice).
  const [device, setDevice] = useState<ReplayDevice | null>(null)
  const deviceRef = useRef<ReplayDevice | null>(null)
  const deviceBoxRef = useRef<HTMLDivElement>(null)
  // #1356 event rail: the person's requests / errors / page changes /
  // transitions from the server, placed against the first event's clock.
  const [rail, setRail] = useState<{
    items: RailItem[]
    first: number
    truncated: RailKind[]
  } | null>(null)
  const railMarks = useMemo(
    () => (rail ? railMarkers(rail.items, rail.first, total) : []),
    [rail, total]
  )
  // #1358 skip inactivity: idle stretches crossed at 8× (or real time).
  const [gaps, setGaps] = useState<InactiveGap[]>([])
  const skip = useSkipInactivity(replayerRef, gaps, speed, ready && !following && playing)
  const skipTickRef = useRef(skip.onTick)
  skipTickRef.current = skip.onTick

  useEffect(() => {
    let cancelled = false
    let raf = 0
    let stopTail: (() => void) | null = null
    setRail(null)
    setCtx(NO_CONTEXT)
    setRange(null)
    spanDoneRef.current = false
    prevTimeRef.current = 0
    setGaps([])
    viewportRef.current = null
    deviceRef.current = null
    setDevice(null)

    function rescale() {
      const rep = replayerRef.current
      const host = frameRef.current
      if (!rep || !host) return
      // Fit the recording's largest viewport, not the current one: a person
      // resizing their window (or moving it to a smaller screen) must not
      // make the frame jump in scale. A smaller viewport sits top-left in it.
      const box = viewportRef.current
      const w = Math.max(box?.width ?? 0, rep.iframe.offsetWidth) || 1280
      const h = Math.max(box?.height ?? 0, rep.iframe.offsetHeight) || 720
      // Width budget from the sheet itself — the host div can be mid-animation
      // (or grown by the giant iframe), so never trust host.clientWidth alone.
      // The Console / Network column, when it sits beside the frame, comes off.
      // A device frame's bezel comes off both; its box hugs the screen, so the
      // width budget is read from the box's own parent.
      const dev = deviceRef.current
      const bezel = dev ? DEVICE_BEZEL_PX[dev] * 2 : 0
      const outer = dev ? deviceBoxRef.current?.parentElement : host.parentElement
      const sheetW = window.innerWidth * 0.85 - 56 - sideReserveRef.current
      const budget = Math.min(outer?.clientWidth || sheetW, sheetW) - bezel
      // Fill the sheet: scale up as well as down, bounded by width and viewport height
      const scale = fitScale({ width: w, height: h }, budget, window.innerHeight - 170 - bezel)
      rep.wrapper.style.transform = `scale(${scale})`
      rep.wrapper.style.transformOrigin = 'top left'
      const screenW = Math.ceil(w * scale)
      host.style.width = `${screenW}px`
      host.style.height = `${Math.ceil(h * scale)}px`
      const radius = dev ? Math.round(screenW * DEVICE_CORNER[dev]) : 0
      host.style.borderRadius = dev ? `${radius}px` : ''
      const deviceBox = deviceBoxRef.current
      if (deviceBox) {
        deviceBox.style.borderRadius = dev ? `${radius + bezel / 2}px` : ''
        deviceBox.style.setProperty('--nvr-screen-w', `${screenW}px`)
      }
    }
    rescaleRef.current = rescale

    async function load() {
      try {
        // The rail rides alongside the events and never holds the replay up.
        const railReq = eventsUrl
          ? Promise.resolve(null)
          : api
              .get<{
                data: { items: RailItem[]; truncated_kinds?: RailKind[] }
              }>(`/session-recordings/${recordingId}/events-rail`)
              .then((x) => x.data.data)
              .catch(() => null)
        // A share link (#1362) reads its own window; a cold recording (#1411)
        // reports 'loading from storage' until it is back.
        const loaded = eventsUrl
          ? await api
              .get<{ data: { events: unknown[]; last_seq?: number } }>(eventsUrl)
              .then((x) => x.data.data)
          : await fetchRecordingEvents(recordingId, {
              onFromStorage: () => !cancelled && setFromStorage(true),
              cancelled: () => cancelled
            })
        if (cancelled || !frameRef.current) return
        setFromStorage(false)
        const events = loaded.events
        lastSeqRef.current = loaded.last_seq ?? -1
        idleRef.current = createLiveIdle()
        noteLiveEvents(idleRef.current, events, Date.now())
        viewportRef.current = viewportBounds(events)
        deviceRef.current = replayDevice(events)
        setDevice(deviceRef.current)
        {
          const first = Number(
            (events as Array<{ timestamp?: unknown } | null>).find(
              (e) => typeof e?.timestamp === 'number'
            )?.timestamp ?? 0
          )
          firstTsRef.current = first
          setFirstTs(first)
          void railReq.then((d) => {
            if (cancelled || !d || !first) return
            setRail({ items: d.items ?? [], first, truncated: d.truncated_kinds ?? [] })
          })
          setCtx(parseReplayContext(events, first))
          setGaps(findInactiveGaps(events, first))
        }
        if (events.length < 2) {
          setError('Not enough events to replay this session.')
          return
        }
        const rrweb = await import('rrweb')
        await import('rrweb/dist/style.css')
        if (cancelled || !frameRef.current) return
        frameRef.current.replaceChildren()
        const replayer = new rrweb.Replayer(events as never[], {
          root: frameRef.current,
          // Inactivity is skipped by our own driver (#1358, ./SkipInactivity).
          skipInactive: false,
          // Live-follow: rrweb's liveMode plays events as they are appended,
          // pinned to the tail of the stream.
          liveMode: following,
          speed: 1,
          mouseTail: { strokeStyle: '#00ceff' },
          // A paused frame shows animations at rest, never mid-entrance (./live).
          insertStyleRules: REPLAY_FRAME_STYLE_RULES
        }) as unknown as NonNullable<typeof replayerRef.current>
        replayerRef.current = replayer
        // Our own trail drawing: rrweb strokes one line through every position
        // a catch-up fires at once (late live chunk, tab back from hidden) and
        // fills the frame with a scribble (./mouse-tail).
        stopTail = installMouseTail(replayer, { strokeStyle: '#00ceff' })
        setTotal(replayer.getMetaData().totalTime)
        replayer.on('fullsnapshot-rebuilded', rescale)
        replayer.on('resize', rescale)
        // Sheet slide-in animation settles ~300ms after mount — re-measure after
        for (const delay of [100, 400, 800]) setTimeout(rescale, delay)
        // Play all (#1398): a segment ends once — after that the player is free.
        const endSpan = () => {
          const sp = spanRef.current
          if (!sp?.onEnd || spanDoneRef.current) return
          spanDoneRef.current = true
          sp.onEnd()
        }
        replayer.on('finish', () => {
          playingRef.current = false
          setPlaying(false)
          endSpan()
        })
        setReady(true)
        if (following) {
          // Start at the live edge with the page as it is now: play() applies
          // everything since the last full snapshot and leaves rrweb playing.
          // Not startLive(): it applied nothing already loaded and kept the
          // frame paused, so the content view stayed blank (./live). A small
          // lag budget absorbs poll jitter so playback never overruns the
          // buffered stream and stalls.
          startLiveFollow(replayer, events)
          setPlaying(true)
        } else {
          // ?t= deep link (issue log's Watch-replay): open AT the error moment,
          // a few seconds early so the action that caused it is on screen.
          const meta = replayer.getMetaData()
          // A row clicked while following live wins: open exactly there.
          const pending = pendingSeekRef.current
          pendingSeekRef.current = null
          const want =
            spanRef.current && firstTsRef.current
              ? spanRef.current.from - firstTsRef.current
              : startAt != null && Number.isFinite(startAt)
                ? startAt - 5000
                : 0
          const seekTo =
            pending != null
              ? Math.max(0, Math.min(pending, meta.totalTime))
              : Math.max(0, Math.min(want, Math.max(0, meta.totalTime - 1000)))
          replayer.play(seekTo)
          setPlaying(true)
        }
        const tick = () => {
          if (replayerRef.current && playingRef.current) {
            const cur = replayerRef.current.getCurrentTime()
            setTime(Math.min(cur, total || Number.MAX_SAFE_INTEGER))
            const end = spanRef.current?.to
            if (
              end != null &&
              !spanDoneRef.current &&
              firstTsRef.current &&
              crossedEnd(prevTimeRef.current, cur, end - firstTsRef.current)
            ) {
              replayerRef.current.pause()
              playingRef.current = false
              setPlaying(false)
              endSpan()
            }
            prevTimeRef.current = cur
            skipTickRef.current(cur)
          }
          raf = requestAnimationFrame(tick)
        }
        raf = requestAnimationFrame(tick)
        window.addEventListener('resize', rescale)
      } catch (err) {
        console.warn('replay load failed', err)
        setError('Could not load this recording.')
      }
    }
    void load()
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      stopTail?.()
      window.removeEventListener('resize', rescale)
      rescaleRef.current = null
      replayerRef.current?.pause()
      replayerRef.current?.destroy?.()
      replayerRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recordingId, following, eventsUrl])

  // The idle readout counts up once a second while following live.
  useEffect(() => {
    if (!following || !ready) return
    setIdleNow(Date.now())
    const t = setInterval(() => setIdleNow(Date.now()), 1_000)
    return () => clearInterval(t)
  }, [following, ready])
  const idle = following ? liveIdleLabel(liveIdleMs(idleRef.current, idleNow)) : null

  // Live-follow poll: fetch only chunks newer than what the player holds and
  // feed them straight into the live Replayer. 3s matches the recorder's
  // flush cadence closely enough to feel continuous.
  useEffect(() => {
    if (!following || !ready) return
    let stopped = false
    const timer = setInterval(async () => {
      if (stopped) return
      try {
        const r = await api.get<{ data: { events: unknown[]; last_seq?: number } }>(
          `/session-recordings/${recordingId}/events?after_seq=${lastSeqRef.current}`
        )
        if (stopped) return
        const fresh = r.data.data.events
        if (r.data.data.last_seq != null) lastSeqRef.current = r.data.data.last_seq
        noteLiveEvents(idleRef.current, fresh, Date.now())
        const rep = replayerRef.current as unknown as {
          addEvent?: (e: unknown) => void
        } | null
        if (rep?.addEvent) for (const e of fresh) rep.addEvent(e)
        // A streamed window larger than any so far: one re-fit to the new box.
        const box = viewportBounds(fresh, viewportRef.current)
        if (boundsChanged(viewportRef.current, box)) {
          viewportRef.current = box
          rescaleRef.current?.()
        }
        // The Console / Network panel follows the stream too (#1357).
        if (fresh.length && firstTsRef.current) {
          const more = parseReplayContext(fresh, firstTsRef.current)
          setCtx((c) => appendReplayContext(c, more))
        }
      } catch {
        /* transient poll failure — next tick retries */
      }
    }, 3_000)
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [following, ready, recordingId])

  function togglePlay() {
    const rep = replayerRef.current
    if (!rep) return
    if (playing) {
      rep.pause()
      setPlaying(false)
    } else {
      rep.play(time >= total ? 0 : time)
      setPlaying(true)
    }
  }

  function seek(ms: number) {
    const rep = replayerRef.current
    if (!rep) return
    setTime(ms)
    prevTimeRef.current = ms // a seek is not playback crossing a segment end
    if (playing) rep.play(ms)
    else rep.pause(ms)
  }

  // Stable for the memoised rail and panel — they must not re-render every animation frame.
  const seekRef = useRef(seek)
  seekRef.current = following
    ? (ms: number) => {
        // Live mode has no scrubbing: leave it and open the recording at that row.
        pendingSeekRef.current = ms
        setFollowing(false)
      }
    : seek
  const stableSeek = useCallback((ms: number) => seekRef.current(ms), [])
  const getInspectable = useCallback(
    () => replayerRef.current as unknown as InspectableReplayer | null,
    []
  )
  // #1363 notes: a rail under the scrubber, the list under the controls.
  const timeRef = useRef(time)
  timeRef.current = time
  const getTime = useCallback(() => timeRef.current, [])
  // A shared window (eventsUrl) is watched by someone who may not be an admin: no notes.
  const noteList = useReplayNoteList(recordingId, !eventsUrl).data?.data

  // #1397 chapters: a new one at every page change (recorder stamps + page trail).
  const chapters = useMemo(
    () =>
      buildChapters(
        ctx.routes,
        railMarks
          .filter((m) => m.kind === 'route')
          .map((m) => ({ offset: m.offset, text: m.label })),
        total
      ),
    [ctx.routes, railMarks, total]
  )
  useChapterKeys(chapters, getTime, stableSeek, ready && !following)

  // #1401 / #1399: the host reads and drives the playhead (refs and setters
  // only, so the first render's closures stay valid).
  const speedRef = useRef(speed)
  speedRef.current = speed
  // biome-ignore lint/correctness/useExhaustiveDependencies: playAt / changeSpeed only touch refs and setters
  const controls = useMemo<ReplayControls>(
    () => ({
      getTime: () => timeRef.current,
      isPlaying: () => playingRef.current,
      getSpeed: () => speedRef.current,
      seek: (ms) => seekRef.current(ms),
      playAt,
      setSpeed: changeSpeed
    }),
    []
  )
  const ownControlsRef = useRef<ReplayControls | null>(null)
  useEffect(() => {
    const live = ready && !following ? controls : null
    ownControlsRef.current = live
    if (controlsRef) controlsRef.current = live
    return () => {
      ownControlsRef.current = null
      if (controlsRef) controlsRef.current = null
    }
  }, [controlsRef, controls, ready, following])

  // The panel re-renders when the highlighted row changes, not every frame.
  const activeConsole = activeIndex(ctx.console, time)
  const activeNetwork = activeIndex(ctx.network, time)
  const activeSocket = activeIndex(ctx.socket, time)
  // The panel stays up while following live — it follows the stream too.
  const showPanel = ready && hasPanel && panel !== 'none'
  const side = showPanel && sideBySide
  // The frame's width budget moved: scale it again.
  const lastSideRef = useRef(side)
  useEffect(() => {
    if (lastSideRef.current === side) return
    lastSideRef.current = side
    rescaleRef.current?.()
  }, [side])

  function playAt(on: boolean, ms: number) {
    const rep = replayerRef.current
    if (!rep) return
    setTime(ms)
    if (on) rep.play(ms)
    else rep.pause(ms)
    playingRef.current = on
    setPlaying(on)
  }

  function changeSpeed(v: number) {
    setSpeed(v)
    replayerRef.current?.setConfig({ speed: v })
  }

  if (error) return <p className='py-10 text-center text-[13px] text-slate-400'>{error}</p>

  const panelEl = (layout: 'side' | 'stacked') => (
    <ReplaySidePanel
      consoleEntries={ctx.console}
      networkEntries={ctx.network}
      socketEntries={ctx.socket}
      activeSocket={activeSocket}
      activeConsole={activeConsole}
      activeNetwork={activeNetwork}
      onSeek={stableSeek}
      layout={layout}
    />
  )

  return (
    <div className='nvr-no-record mt-3'>
      <TipLayer />
      {/* Same element tree with or without the side column — the frame must
          never remount under a live Replayer. */}
      {fromStorage && !ready && (
        <p data-replay-from-storage className='mb-2 text-center text-[12.5px] text-slate-500'>
          Loading from storage…
        </p>
      )}
      <div className={side ? 'flex items-stretch gap-3' : ''}>
        <div className={side ? 'relative min-w-0 flex-1' : 'relative'}>
          <SkippingBadge gap={skip.current} />
          {/* A phone / tablet recording plays inside a device frame; the same
              elements are there for every recording so the frame never remounts. */}
          <div
            ref={deviceBoxRef}
            data-replay-device={device ?? undefined}
            className={
              device
                ? 'relative mx-auto w-fit bg-[#0b0d12] shadow-[0_0_0_1px_#4a5262,inset_0_0_0_1px_rgba(255,255,255,0.06),0_20px_44px_-16px_rgba(15,23,42,0.5)] dark:shadow-[0_0_0_1px_#4a5262,inset_0_0_0_1px_rgba(255,255,255,0.06),0_20px_44px_-16px_rgba(0,0,0,0.7)]'
                : ''
            }
            style={device ? { padding: DEVICE_BEZEL_PX[device] } : undefined}
          >
            <span
              aria-hidden
              className={
                device === 'phone'
                  ? 'pointer-events-none absolute left-1/2 z-[5] -translate-x-1/2 rounded-full bg-[#0b0d12]'
                  : 'hidden'
              }
              style={
                device === 'phone'
                  ? {
                      top: `calc(${DEVICE_BEZEL_PX.phone}px + var(--nvr-screen-w, 0px) * 0.022)`,
                      width: 'calc(var(--nvr-screen-w, 0px) * 0.34)',
                      height: 'calc(var(--nvr-screen-w, 0px) * 0.094)'
                    }
                  : undefined
              }
            />
            {/* Side buttons: action + volume on the left, power on the right. */}
            {(['l1', 'l2', 'l3', 'r1'] as const).map((b) => (
              <span
                key={b}
                aria-hidden
                className={
                  device === 'phone'
                    ? `pointer-events-none absolute w-[3px] bg-[#4a5262] ${b[0] === 'l' ? '-left-[4px] rounded-l-sm' : '-right-[4px] rounded-r-sm'}`
                    : 'hidden'
                }
                style={
                  device === 'phone'
                    ? {
                        top: { l1: '17%', l2: '25%', l3: '33%', r1: '27%' }[b],
                        height: b === 'l1' ? '4%' : '6.5%'
                      }
                    : undefined
                }
              />
            ))}
            <div
              ref={frameRef}
              className={
                device
                  ? 'overflow-hidden bg-black [&_iframe]:border-0 [&_iframe]:bg-white'
                  : 'w-full overflow-hidden rounded-lg border border-slate-200 bg-slate-100 dark:border-border dark:bg-muted [&_iframe]:border-0 [&_iframe]:bg-white'
              }
              style={device ? undefined : { minHeight }}
            />
          </div>
          {/* #1372 — click an element of the paused replay to inspect it. */}
          <ReplayInspector
            getReplayer={getInspectable}
            active={ready && !following && !playing}
            recordingId={recordingId}
          />
        </div>
        {side && panelEl('side')}
      </div>
      {ready && following && (
        <div className='mt-2 flex items-center gap-3'>
          <span className='flex items-center gap-1.5 rounded-full bg-red-500/10 px-2.5 py-1 text-[11.5px] font-medium text-red-600 dark:text-red-400'>
            <span className='h-2 w-2 animate-pulse rounded-full bg-red-500' />
            LIVE — following in real time
          </span>
          {idle ? (
            <span
              data-replay-idle={idle.tone}
              data-tip={idle.tip}
              aria-live='off'
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium tabular-nums ${
                idle.tone === 'active'
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : idle.tone === 'idle'
                    ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300'
                    : 'bg-slate-500/10 text-slate-600 dark:text-slate-300'
              }`}
            >
              <span
                aria-hidden
                className={`h-1.5 w-1.5 rounded-full ${
                  idle.tone === 'active'
                    ? 'bg-emerald-500'
                    : idle.tone === 'idle'
                      ? 'bg-amber-400'
                      : 'bg-slate-400'
                }`}
              />
              {idle.text}
            </span>
          ) : (
            <span className='text-[11.5px] text-slate-400'>
              New activity streams in as it happens.
            </span>
          )}
          <span className='flex-1' />
          <Button
            size='sm'
            variant='outline'
            className='h-7 text-[12px]'
            onClick={() => setFollowing(false)}
          >
            Exit live · scrub recording
          </Button>
        </div>
      )}
      {ready && !following && (
        <div className='mt-2 flex items-center gap-3'>
          {live && (
            <Button
              size='sm'
              variant='outline'
              className='h-7 gap-1.5 text-[12px] text-red-600 dark:text-red-400'
              onClick={() => setFollowing(true)}
            >
              <span className='h-2 w-2 animate-pulse rounded-full bg-red-500' /> Go live
            </Button>
          )}
          <Button size='sm' variant='outline' className='h-7 w-16 text-[12px]' onClick={togglePlay}>
            {playing ? 'Pause' : time >= total && total > 0 ? 'Replay' : 'Play'}
          </Button>
          <span className='w-10 text-right font-mono text-[11px] tabular-nums text-slate-500'>
            {fmtClock(time)}
          </span>
          {firstTs > 0 && (
            <span
              className='whitespace-nowrap rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-slate-700 dark:bg-muted dark:text-foreground'
              data-tip='When this happened, in your time zone'
              data-replay-wall-clock=''
            >
              {fmtWallClock(firstTs + time)}
            </span>
          )}
          <div className='relative flex-1'>
            {/* Event ticks: routes sky, console warn amber, error red —
                clickable, positioned by offset. */}
            <div className='pointer-events-none absolute inset-x-0 -top-1.5 h-1.5'>
              {total > 0 &&
                ticks.map((m, i) => (
                  <button
                    key={`${i}:${m.offset}`}
                    type='button'
                    onClick={() => seek(Math.max(0, m.offset - 500))}
                    className='pointer-events-auto absolute h-1.5 w-[3px] -translate-x-1/2 rounded-sm'
                    style={{
                      left: `${Math.min(100, Math.max(0, (m.offset / total) * 100))}%`,
                      background: m.color
                    }}
                    data-tip={`${fmtClock(m.offset)}${firstTs > 0 ? ` (${fmtWallClock(firstTs + m.offset)})` : ''} · ${m.tip}`}
                  />
                ))}
            </div>
            <SkipBands gaps={gaps} total={total} enabled={skip.enabled} />
            <input
              type='range'
              min={0}
              max={Math.max(1, total)}
              value={Math.min(time, total)}
              onChange={(e) => seek(Number(e.target.value))}
              className='w-full accent-[#00ceff]'
              aria-label='Replay position'
            />
            <EventRail
              markers={railMarks}
              total={total}
              truncated={rail?.truncated ?? []}
              onSeek={stableSeek}
            />
            {!eventsUrl && !readOnly && (
              <RangeTrack total={total} range={range} onChange={setRange} />
            )}
            {!eventsUrl && (
              <NotesRail notes={noteList ?? NO_NOTES} total={total} onSeek={stableSeek} />
            )}
          </div>
          <span className='w-10 font-mono text-[11px] tabular-nums text-slate-500'>
            {fmtClock(total)}
          </span>
          {onFloat && (
            <Button
              size='sm'
              variant='outline'
              className='h-7 gap-1 px-2 text-[12px]'
              onClick={() => onFloat(time)}
              data-tip='Float — keep watching in a corner window while you use the admin'
              data-replay-float=''
            >
              <PictureInPicture2 className='h-3 w-3' /> Float
            </Button>
          )}
          {gaps.length > 0 && (
            <SkipToggle enabled={skip.enabled} onChange={skip.setEnabled} count={gaps.length} />
          )}
          <span className='flex rounded-md border border-slate-200 p-0.5 dark:border-border'>
            {SPEEDS.map((v) => (
              <button
                key={v}
                type='button'
                onClick={() => changeSpeed(v)}
                className={
                  speed === v
                    ? 'rounded bg-accent px-1.5 py-0.5 text-[10.5px] font-medium text-nvr-navy dark:text-nvr-cyan'
                    : 'rounded px-1.5 py-0.5 text-[10.5px] text-slate-400'
                }
              >
                {v}x
              </button>
            ))}
          </span>
        </div>
      )}
      {ready && !following && range && !eventsUrl && !readOnly && (
        <RangeActions
          recordingId={recordingId}
          range={range}
          time={time}
          total={total}
          onChange={setRange}
          onSeek={stableSeek}
        />
      )}
      {ready && !following && (
        <ChapterList
          chapters={chapters}
          current={chapterIndexAt(chapters, time)}
          onSeek={stableSeek}
        />
      )}
      {!eventsUrl && !readOnly && (
        <WatchTogetherBar
          recordingId={recordingId}
          controlsRef={ownControlsRef}
          ready={ready && !following}
        />
      )}
      {showPanel && !side && panelEl('stacked')}
      {ready && !following && !eventsUrl && !readOnly && (
        <ReplayNotesPanel recordingId={recordingId} getTime={getTime} onSeek={stableSeek} />
      )}
    </div>
  )
}
