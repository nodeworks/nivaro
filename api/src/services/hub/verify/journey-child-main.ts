import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type DriverLaunch, launchJourneyBrowser } from './journey-browser.js'
import { type JourneyBrowser, type JourneyOutcome, runJourney } from './journey-runner.js'
import { type JourneyStep, stepsFromJson, type Viewport } from './journey-steps.js'

/**
 * The isolated journey CHILD (spawned by journey-child.ts): a plain `node` process with an empty
 * environment that imports nothing from the API — no config, database, Redis, ENCRYPTION_KEY or
 * sealed secret is reachable from here. It reads ONE job from stdin (the origin, the pinned
 * address, the steps, the time limit, the Chromium path, the sandbox choice and — when the
 * journey signs in — the run's short-lived read-only key), runs it with the real driver and
 * writes ONE result line to stdout: the outcome, the pictures (base64 JPEG) and which sandbox
 * mode ran. Before that it may write a `{"browser_pid": n}` line so the parent can kill the
 * browser's process group if it must stop this child. It never mints, ends or stores a key.
 */

export const MAX_JOB_BYTES = 256 * 1024
export const MAX_SHOTS = 30
export const MAX_SHOT_BYTES = 3 * 1024 * 1024

export interface ChildJob {
  origin: string
  pin: { address: string; family: 4 | 6 } | null
  steps: JourneyStep[]
  viewport: Viewport
  max_seconds: number
  executable_path: string
  /**
   * require  = Chromium's own sandbox or nothing: a sandboxed start that fails ends the run
   *            (code JOURNEY_SANDBOX_UNAVAILABLE) — the default;
   * fallback = try the sandbox, then --no-sandbox (only with the operator's
   *            HUB_JOURNEYS_UNSANDBOXED=on);
   * off      = --no-sandbox straight away (same opt-in; the platform cannot give a sandbox).
   */
  sandbox: 'require' | 'fallback' | 'off'
  /** Which sandbox a sandboxed start gets: the namespace one, or the SUID helper (null = none). */
  sandbox_kind: 'namespace' | 'suid' | null
  /** The SUID helper's path (the parent hands it to Chromium as CHROME_DEVEL_SANDBOX). */
  sandbox_helper: string | null
  /** The run's browser profile folder (made, and removed after a kill, by the parent). */
  profile_dir: string | null
  /** Production and not marked writes allowed: the browser sends no write request at all. */
  read_only: boolean
  key: string | null
  key_error: string | null
}

export interface ChildResult {
  outcome: JourneyOutcome
  /** base64 JPEG, index = the outcome's picture index. */
  shots: string[]
  /** on = the namespace / platform sandbox; suid-sandbox = Chromium's SUID helper; off = --no-sandbox. */
  sandbox: 'on' | 'suid-sandbox' | 'off'
  /** A fixed code when the run could not start the way it must (JOURNEY_SANDBOX_UNAVAILABLE). */
  code: string | null
}

export const SANDBOX_UNAVAILABLE = 'JOURNEY_SANDBOX_UNAVAILABLE'
export const SANDBOX_WORDS =
  'Chromium’s sandbox did not start on this Hub, and journeys do not run without it. The operator can give Chromium its sandbox (run the Hub as a non-root user with user namespaces allowed, e.g. a seccomp profile that permits them), or set HUB_JOURNEYS_UNSANDBOXED=on to accept reduced isolation.'

type Launch = (o: DriverLaunch) => Promise<JourneyBrowser | null>

/** Validates a job read from stdin (the parent built it; this still refuses anything odd). */
export function parseJob(raw: string): ChildJob | null {
  if (raw.length > MAX_JOB_BYTES) return null
  try {
    const j = JSON.parse(raw) as Record<string, unknown>
    const origin = new URL(String(j.origin)).origin
    const steps = stepsFromJson(j.steps)
    const max = Number(j.max_seconds)
    if (!steps.length || !Number.isInteger(max) || max < 5 || max > 120) return null
    const pin = j.pin as ChildJob['pin']
    return {
      origin,
      pin:
        pin && typeof pin.address === 'string' && (pin.family === 4 || pin.family === 6)
          ? { address: pin.address, family: pin.family }
          : null,
      steps,
      viewport: j.viewport === 'phone' ? 'phone' : 'desktop',
      max_seconds: max,
      executable_path: String(j.executable_path ?? ''),
      sandbox: j.sandbox === 'fallback' ? 'fallback' : j.sandbox === 'off' ? 'off' : 'require',
      sandbox_kind:
        j.sandbox_kind === 'suid' ? 'suid' : j.sandbox_kind === 'namespace' ? 'namespace' : null,
      sandbox_helper:
        typeof j.sandbox_helper === 'string' && j.sandbox_helper ? j.sandbox_helper : null,
      profile_dir: typeof j.profile_dir === 'string' && j.profile_dir ? j.profile_dir : null,
      read_only: j.read_only !== false,
      key: typeof j.key === 'string' && /^nvk_[a-f0-9]{32}$/.test(j.key) ? j.key : null,
      key_error: typeof j.key_error === 'string' ? j.key_error.slice(0, 300) : null
    }
  } catch {
    return null
  }
}

/** Runs one job (the testable part of the child). */
export async function runChildJob(
  job: ChildJob,
  launch: Launch = launchJourneyBrowser,
  report: (line: Record<string, unknown>) => void = () => undefined
): Promise<ChildResult> {
  const shots: string[] = []
  let mode: ChildResult['sandbox'] = 'off'
  let sandboxRefused = false
  const outcome = await runJourney(
    {
      origin: job.origin,
      pin: job.pin,
      steps: job.steps,
      viewport: job.viewport,
      maxSeconds: job.max_seconds
    },
    {
      launch: async (o) => {
        const base = {
          ...o,
          executablePath: job.executable_path,
          profileDir: job.profile_dir,
          readOnly: job.read_only
        }
        if (job.sandbox !== 'off') {
          let sandboxed: JourneyBrowser | null = null
          try {
            sandboxed = await launch({ ...base, sandbox: true })
          } catch {
            sandboxed = null
          }
          if (sandboxed) {
            mode = job.sandbox_kind === 'suid' ? 'suid-sandbox' : 'on'
            return sandboxed
          }
          if (job.sandbox === 'require') {
            // Fail closed: never --no-sandbox unless the operator opted in.
            sandboxRefused = true
            throw new Error('sandbox unavailable')
          }
        }
        // Only with the operator's opt-in (HUB_JOURNEYS_UNSANDBOXED=on), inside this child only.
        const b = await launch({ ...base, sandbox: false })
        if (!b) throw new Error('no browser')
        mode = 'off'
        return b
      },
      onLaunch: (b) => {
        if (b.pid) report({ browser_pid: b.pid })
      },
      mintKey: async () =>
        job.key ? { key: job.key } : { error: job.key_error ?? 'the journey has no sign-in key' },
      // The parent ends the key when this child is done (or killed).
      endKey: async () => undefined,
      storeShot: async (_n, jpeg) => {
        if (shots.length >= MAX_SHOTS || jpeg.length > MAX_SHOT_BYTES) return null
        shots.push(jpeg.toString('base64'))
        return String(shots.length - 1)
      },
      now: () => Date.now()
    }
  )
  if (sandboxRefused) {
    const steps = outcome.steps.map((r, i) =>
      i === 0 ? { ...r, ok: false, judged: false, reason: 'Chromium’s sandbox did not start' } : r
    )
    return {
      outcome: { ...outcome, status: 'unverified', steps, reason: SANDBOX_WORDS },
      shots: [],
      sandbox: 'off',
      code: SANDBOX_UNAVAILABLE
    }
  }
  return { outcome, shots, sandbox: mode, code: null }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of process.stdin) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c))
    size += b.length
    if (size > MAX_JOB_BYTES) break
    chunks.push(b)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function main(): Promise<void> {
  const job = parseJob(await readStdin())
  if (!job) {
    process.stdout.write(`${JSON.stringify({ error: 'bad job' })}\n`)
    process.exit(2)
  }
  const out = await runChildJob(job, launchJourneyBrowser, (line) =>
    process.stdout.write(`${JSON.stringify(line)}\n`)
  )
  process.stdout.write(`${JSON.stringify({ result: out })}\n`, () => process.exit(0))
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === self) {
  main().catch(() => {
    process.stdout.write(`${JSON.stringify({ error: 'child failed' })}\n`, () => process.exit(1))
  })
}
