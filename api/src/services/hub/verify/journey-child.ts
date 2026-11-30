import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ChildJob, ChildResult } from './journey-child-main.js'
import type { JourneyOutcome, StepResult } from './journey-runner.js'

/**
 * Hub browser journeys, PARENT side of the isolation: every journey's browser runs in a child
 * process of its own (journey-child-main.ts), never in the Hub process that holds ENCRYPTION_KEY,
 * the Hub database pool and every sealed secret.
 *
 *  - The child is a plain `node` (process.execPath) started with an EMPTY environment: only HOME
 *    and TMPDIR, both the system temp folder (childEnv). No DB_*, REDIS_URL, ENCRYPTION_KEY,
 *    SESSION_SECRET or token ever reaches it; it imports nothing from the API.
 *  - It gets ONE job on stdin (journey-child-main.ts ChildJob: origin, pinned address, steps, time
 *    limit, the Chromium path, the sandbox choice, and the run's short-lived read-only key when the
 *    journey signs in) and answers one result line. The answer is untrusted (a compromised
 *    renderer could shape it): parseChildResult re-checks every field, caps the pictures (count,
 *    size, JPEG header) and the output (MAX_OUTPUT_BYTES).
 *  - Chromium's sandbox: `try` where the platform can give it (not root; on Linux user namespaces
 *    allowed), else `off`; the child falls back to --no-sandbox only inside itself and says which
 *    mode ran (stored on the run row, shown on the page).
 *  - Hard time budget: the journey's own limit + CHILD_GRACE_MS, then SIGTERM to the child and,
 *    KILL_AFTER_TERM_MS later, SIGKILL to the child's and the browser's process groups.
 *
 * Spawned only where the image has Chromium (journeyIsolation answers null on a slim image —
 * slim parity guard, worker-only).
 */

export const CHILD_GRACE_MS = 20_000
export const KILL_AFTER_TERM_MS = 2_000
export const MAX_OUTPUT_BYTES = 120 * 1024 * 1024

const JPEG = Buffer.from([0xff, 0xd8, 0xff])

/** The child's whole environment: no variable of the Hub's own. */
export function childEnv(): Record<string, string> {
  const tmp = tmpdir()
  return { HOME: tmp, TMPDIR: tmp }
}

/** Whether Chromium can get its own sandbox here: not root, and (Linux) user namespaces allowed. */
export function sandboxChoice(
  o: { uid?: number | null; platform?: string; read?: (path: string) => string | null } = {}
): 'try' | 'off' {
  const uid = o.uid !== undefined ? o.uid : (process.getuid?.() ?? null)
  if (uid === 0) return 'off'
  const platform = o.platform ?? process.platform
  if (platform !== 'linux') return 'try'
  const read =
    o.read ??
    ((p: string) => {
      try {
        return readFileSync(p, 'utf8').trim()
      } catch {
        return null
      }
    })
  if (read('/proc/sys/kernel/unprivileged_userns_clone') === '0') return 'off'
  if (read('/proc/sys/user/max_user_namespaces') === '0') return 'off'
  return 'try'
}

/** How to start the child: the compiled .js beside this file, else the .ts through tsx (dev). */
export function childCommand(): { cmd: string; args: string[] } | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const js = join(here, 'journey-child-main.js')
  if (existsSync(js)) return { cmd: process.execPath, args: ['--no-warnings', js] }
  const ts = join(here, 'journey-child-main.ts')
  if (!existsSync(ts)) return null
  try {
    const tsx = createRequire(import.meta.url).resolve('tsx/esm')
    return {
      cmd: process.execPath,
      args: ['--no-warnings', '--import', pathToFileURL(tsx).href, ts]
    }
  } catch {
    return null
  }
}

export interface IsolatedRun {
  result: ChildResult | null
  /** Why there is no result (a fixed phrase), or null. */
  problem: string | null
  killed: boolean
}

export interface IsolationDeps {
  spawn?: (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess
  command?: { cmd: string; args: string[] }
  graceMs?: number
  killAfterTermMs?: number
}

const STATUSES = new Set(['passed', 'failed', 'unverified'])

const clip = (v: unknown, n: number): string | null =>
  typeof v === 'string' ? v.slice(0, n) : null
const intOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null

/** Re-checks a child's answer: fixed shapes, clipped texts, real JPEG pictures only. */
export function parseChildResult(raw: unknown, steps: number): ChildResult | null {
  const r = raw as { outcome?: Record<string, unknown>; shots?: unknown; sandbox?: unknown } | null
  const o = r?.outcome
  if (!o || !STATUSES.has(String(o.status))) return null
  const list = Array.isArray(o.steps) ? (o.steps as Array<Record<string, unknown>>) : []
  const shots: string[] = []
  for (const s of Array.isArray(r?.shots) ? (r?.shots as unknown[]).slice(0, 30) : []) {
    if (typeof s !== 'string' || s.length > 4_200_000) {
      shots.push('')
      continue
    }
    const buf = Buffer.from(s, 'base64')
    shots.push(buf.subarray(0, 3).equals(JPEG) ? s : '')
  }
  const stepResults: StepResult[] = list.slice(0, steps).map((s) => ({
    id: clip(s.id, 16) ?? '',
    kind: String(s.kind) as StepResult['kind'],
    words: clip(s.words, 300) ?? '',
    ok: s.ok === true ? true : s.ok === false ? false : null,
    judged: s.judged !== false,
    ms: intOrNull(s.ms),
    reason: clip(s.reason, 500),
    shot:
      typeof s.shot === 'number' && Number.isInteger(s.shot) && s.shot >= 0 && s.shot < shots.length
        ? s.shot
        : null
  }))
  const outcome: JourneyOutcome = {
    status: o.status as JourneyOutcome['status'],
    steps: stepResults,
    ms: intOrNull(o.ms) ?? 0,
    blocked_hosts: (Array.isArray(o.blocked_hosts) ? o.blocked_hosts : [])
      .slice(0, 10)
      .map((h) => String(h).slice(0, 100)),
    failed_step: intOrNull(o.failed_step),
    reason: clip(o.reason, 1000) ?? '',
    shots: []
  }
  return { outcome, shots, sandbox: r?.sandbox === 'on' ? 'on' : 'off' }
}

function killGroup(pid: number | null | undefined, signal: NodeJS.Signals): void {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // already gone
    }
  }
}

/** Runs one journey job in its own child process (see the header). Never throws. */
export function runJourneyIsolated(job: ChildJob, deps: IsolationDeps = {}): Promise<IsolatedRun> {
  const command = deps.command ?? childCommand()
  if (!command)
    return Promise.resolve({
      result: null,
      problem: 'the journey runner is missing',
      killed: false
    })
  const start = deps.spawn ?? spawn
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = start(command.cmd, command.args, {
        env: childEnv(),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true
      })
    } catch {
      resolve({ result: null, problem: 'the journey runner could not start', killed: false })
      return
    }
    let out = ''
    let size = 0
    let browserPid: number | null = null
    let killed = false
    let done = false
    const timers: NodeJS.Timeout[] = []
    const stop = () => {
      if (killed) return
      killed = true
      killGroup(child.pid, 'SIGTERM')
      timers.push(
        setTimeout(() => {
          killGroup(child.pid, 'SIGKILL')
          killGroup(browserPid, 'SIGKILL')
        }, deps.killAfterTermMs ?? KILL_AFTER_TERM_MS)
      )
    }
    const finish = (run: IsolatedRun) => {
      if (done) return
      done = true
      for (const t of timers) clearTimeout(t)
      // A stopped child's browser group does not outlive the run (Chromium starts in a group of
      // its own). Only then: a finished child closed its browser itself.
      if (run.killed) killGroup(browserPid, 'SIGKILL')
      resolve(run)
    }
    timers.push(setTimeout(stop, job.max_seconds * 1000 + (deps.graceMs ?? CHILD_GRACE_MS)))
    child.stdout?.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_OUTPUT_BYTES) {
        stop()
        return
      }
      out += c.toString('utf8')
      // The browser's process id arrives early, on a line of its own.
      const m = /"browser_pid":(\d{1,9})/.exec(out)
      if (m && browserPid == null) browserPid = Number(m[1])
    })
    child.on('error', () =>
      finish({ result: null, problem: 'the journey runner could not start', killed })
    )
    child.on('close', () => {
      if (killed)
        return finish({
          result: null,
          problem: 'the browser did not finish within its time and was stopped',
          killed: true
        })
      let result: ChildResult | null = null
      for (const line of out.trim().split('\n').reverse()) {
        try {
          const v = JSON.parse(line) as { result?: unknown }
          if (v && 'result' in v) {
            result = parseChildResult(v.result, job.steps.length)
            break
          }
        } catch {
          // not a JSON line
        }
      }
      finish(
        result
          ? { result, problem: null, killed: false }
          : { result: null, problem: 'the journey runner gave no answer', killed: false }
      )
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(JSON.stringify(job))
  })
}

/**
 * The isolation for this process, or null when the image has no Chromium (a slim process never
 * claims a journey run). Answers the job's Chromium path and sandbox choice.
 */
export async function journeyIsolation(): Promise<{
  executablePath: string
  sandbox: 'try' | 'off'
} | null> {
  const { hasLocalChromium } = await import('../../pdf-layout.js')
  if (!(await hasLocalChromium())) return null
  const puppeteer = (await import('puppeteer')).default
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || (await puppeteer.executablePath())
  if (!executablePath || !existsSync(executablePath)) return null
  return { executablePath, sandbox: sandboxChoice() }
}
