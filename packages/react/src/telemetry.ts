// The telemetry collectors, as their own UI-free entry (`@nivaro/react/telemetry`): RUM, the
// crash reporter and the session recorder, for a host that renders none of this package's
// components (a partner portal). No component, no CSS: a bundler that imports only this entry
// takes the collectors' modules and nothing else.

export type { CrashKind, CrashReporter } from '@nivaro/shared'
export { createCrashReporter, startRum } from '@nivaro/shared'
export {
  captureErrorClip,
  type SessionRecorderOptions,
  useSessionRecorder
} from './hooks/useSessionRecorder'
