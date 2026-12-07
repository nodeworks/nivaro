import type { NivaroClient } from '@nivaro/sdk'
import { appendSessionRecordingEvents, endSessionRecording } from '@nivaro/sdk'
import {
  parseAutoRecord,
  runAutoRecording,
  stopAutoRecording,
  useOptionalRealtime
} from '@nivaro/shared'
import { useEffect } from 'react'
import { useOptionalNivaroClient } from '../context'
import { post } from '../lib/commands'

/** A host's own feed of auto-record signals (a partner portal's event stream): calls back with
 *  `{ signal, minutes }` and answers an unsubscribe. */
export type AutoRecordSignals = (
  onSignal: (payload: { signal: string; minutes?: number }) => void
) => () => void

const DEFAULT_BASE = '/session-recordings'
const rebase = <T extends { _path: string }>(c: T, base: string): T =>
  base === DEFAULT_BASE || !c._path.startsWith(DEFAULT_BASE)
    ? c
    : { ...c, _path: base + c._path.slice(DEFAULT_BASE.length) }

/**
 * Auto-record on a signal (#1371) for headless hosts: listens for the
 * server's `replay:record` on the host's RealtimeAdapter (the socket the
 * portal already holds) and starts a three-minute recording labelled
 * auto:<signal> through the shared runner. useSessionRecorder calls it, so a
 * host that records needs nothing more; without a realtime adapter or rrweb
 * it does nothing.
 *
 * A host on another recorder base (a partner portal: `pathBase`
 * `/partner/telemetry/replay`) passes `signals`, its own feed of the server's
 * signal (the partner event `replay_record`): the signal carries no token —
 * the start asks with `{ auto: true }` and the server uses the token it kept.
 */
export function useAutoRecord(
  opts: {
    client?: NivaroClient | null
    disabled?: boolean
    pathBase?: string
    signals?: AutoRecordSignals
  } = {}
) {
  const rt = useOptionalRealtime()
  const contextClient = useOptionalNivaroClient()
  const client = opts.client ?? contextClient
  const disabled = opts.disabled ?? false
  const pathBase = opts.pathBase ?? DEFAULT_BASE
  const signals = opts.signals
  useEffect(() => {
    if (!client || disabled || typeof window === 'undefined') return
    if (signals) {
      // The host's feed: the server kept the token; the start asks for it with `auto: true`.
      const off = signals((payload) => {
        const signal = payload?.signal
        const req = parseAutoRecord({
          signal,
          minutes: payload?.minutes,
          // The token is the server's; the runner's shape still wants one.
          token: '0'.repeat(36)
        })
        if (!req) return
        void runAutoRecording(req, {
          loadRecord: async () => {
            try {
              return (await import('rrweb')).record as never
            } catch {
              return null
            }
          },
          start: async () =>
            (
              await client.request(
                post<{ data: { id: string } }>(`${pathBase}/start`, {
                  auto: true,
                  origin: window.location.origin
                })
              )
            ).data.id,
          append: async (id, seq, events) => {
            try {
              const answer = (await client.request(
                rebase(appendSessionRecordingEvents(id, seq, events), pathBase)
              )) as { data?: { ok?: unknown } } | null
              // The partner doorway says ok:false (no 409) when the recording must stop.
              return answer?.data?.ok === false ? 'closed' : 'ok'
            } catch (err) {
              const status =
                (err as { status?: number }).status ??
                (err as { response?: { status?: number } }).response?.status
              return status === 409 || status === 404 ? 'closed' : 'ok'
            }
          },
          end: async (id) => {
            await client.request(rebase(endSessionRecording(id), pathBase)).catch(() => {})
          }
        })
      })
      return () => {
        off()
        void stopAutoRecording()
      }
    }
    if (!rt || pathBase !== DEFAULT_BASE) return
    const off = rt.on('replay:record', (payload: unknown) => {
      const req = parseAutoRecord(payload)
      if (!req) return
      void runAutoRecording(req, {
        loadRecord: async () => {
          try {
            return (await import('rrweb')).record as never
          } catch {
            return null
          }
        },
        start: async (token) =>
          (
            await client.request(
              post<{ data: { id: string } }>('/session-recordings/start', {
                auto_token: token,
                origin: window.location.origin
              })
            )
          ).data.id,
        append: async (id, seq, events) => {
          try {
            await client.request(appendSessionRecordingEvents(id, seq, events))
            return 'ok'
          } catch (err) {
            const status =
              (err as { status?: number }).status ??
              (err as { response?: { status?: number } }).response?.status
            return status === 409 ? 'closed' : 'ok'
          }
        },
        end: async (id) => {
          await client.request(endSessionRecording(id)).catch(() => {})
        }
      })
    })
    return () => {
      off()
      void stopAutoRecording()
    }
  }, [rt, client, disabled, pathBase, signals])
}
