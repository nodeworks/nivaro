import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process'
import { chown, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ChildJob, ChildResult } from './journey-child-main.js'
import type { JourneyOutcome, StepResult } from './journey-runner.js'
import { type JourneyStep, stepWords } from './journey-steps.js'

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
 *  - Chromium's sandbox: the namespace sandbox where user namespaces work, else the SUID helper the
 *    full image installs (SUID_SANDBOX_PATH, handed to the child as CHROME_DEVEL_SANDBOX; the run
 *    records `suid-sandbox`) — Docker's default seccomp blocks user namespaces, the helper does not
 *    need them and works as uid 1000.
 *  - Chromium's sandbox is REQUIRED (fail closed): a run whose sandbox does not start ends
 *    unverified with JOURNEY_SANDBOX_UNAVAILABLE and the page tells the operator what to do. Only
 *    when the operator sets HUB_JOURNEYS_UNSANDBOXED=on (documented as reduced isolation) does the
 *    child fall back to --no-sandbox; the run row records `sandbox` on|off.
 *  - Privileges: a Hub running as root starts the child as `nobody` (uid/gid 65534) - it then
 *    cannot read the Hub's /proc/<pid>/environ, root-only secret files or the Hub's own files. A
 *    Hub already running as an unprivileged user cannot switch user (no CAP_SETUID): its child
 *    runs as the same uid, which is why the unsandboxed mode needs the operator's explicit opt-in.
 *  - The parent makes the browser profile folder and removes it after the child ends - killed
 *    children included.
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

/**
 * The child's whole environment: no variable of the Hub's own. With Chromium's SUID sandbox helper
 * (`helper`), CHROME_DEVEL_SANDBOX points Chromium at it — for journeys only; the PDF/PNG renderer
 * never sets it.
 */
export function childEnv(helper: string | null = null): Record<string, string> {
  const tmp = tmpdir()
  return { HOME: tmp, TMPDIR: tmp, ...(helper ? { CHROME_DEVEL_SANDBOX: helper } : {}) }
}

/**
 * Where the full image installs Chromium's SUID sandbox helper (Dockerfile.release, os-full):
 * root-owned, mode 4755. It gives Chromium its sandbox under Docker's default seccomp profile
 * (which blocks the user namespaces the namespace sandbox needs) and when the Hub runs as uid 1000.
 */
export const SUID_SANDBOX_PATH = '/usr/local/lib/nivaro/chrome-sandbox'

type StatLike = { uid: number; mode: number; isFile(): boolean }

/** The SUID helper's path when it is usable — a file, owned by root, setuid, executable — else null. */
export function suidSandboxHelper(
  o: { path?: string; stat?: (path: string) => StatLike | null } = {}
): string | null {
  const path = o.path ?? SUID_SANDBOX_PATH
  const stat =
    o.stat ??
    ((p: string) => {
      try {
        return statSync(p)
      } catch {
        return null
      }
    })
  const st = stat(path)
  if (!st?.isFile() || st.uid !== 0) return null
  // setuid bit and executable by others (the child may run as uid 1000 or nobody).
  if ((st.mode & 0o4000) === 0 || (st.mode & 0o001) === 0) return null
  return path
}

export type SandboxKind = 'namespace' | 'suid'

/**
 * Which Chromium sandbox the child can have (null = none): never as root; elsewhere than Linux the
 * platform's own (`namespace`); on Linux the SUID helper when user namespaces are off or a seccomp
 * filter is active (Docker's default profile blocks them), else the namespace sandbox when user
 * namespaces are on, else none.
 */
export function sandboxPlan(
  o: {
    uid?: number | null
    platform?: string
    read?: (path: string) => string | null
    helper?: string | null
  } = {}
): SandboxKind | null {
  const uid = o.uid !== undefined ? o.uid : (process.getuid?.() ?? null)
  if (uid === 0) return null
  const platform = o.platform ?? process.platform
  if (platform !== 'linux') return 'namespace'
  const read = o.read ?? readTrimmed
  const nsOff = sandboxChoice({ uid, platform, read }) === 'off'
  const seccompFilter = /^Seccomp:\s*2\b/m.test(read('/proc/self/status') ?? '')
  if (o.helper && (nsOff || seccompFilter)) return 'suid'
  return nsOff ? null : 'namespace'
}

function readTrimmed(p: string): string | null {
  try {
    return readFileSync(p, 'utf8').trim()
  } catch {
    return null
  }
}

/** The uid the child runs as: `nobody` when the Hub runs as root, else the Hub's own (null). */
export const NOBODY = 65534
export function childUid(uid: number | null = process.getuid?.() ?? null): number | null {
  return uid === 0 ? NOBODY : null
}

/** The operator's explicit opt-in to unsandboxed journeys (reduced isolation). */
export function unsandboxedAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    String(env.HUB_JOURNEYS_UNSANDBOXED ?? '')
      .trim()
      .toLowerCase() === 'on'
  )
}

/**
 * The job's sandbox mode: `require` (the default - sandbox or nothing), `fallback` / `off` only
 * with HUB_JOURNEYS_UNSANDBOXED=on, or null = refuse the run before spawning (no sandbox possible
 * here and no opt-in).
 */
export function sandboxMode(
  choice: 'try' | 'off',
  allowUnsandboxed: boolean
): ChildJob['sandbox'] | null {
  if (choice === 'try') return allowUnsandboxed ? 'fallback' : 'require'
  return allowUnsandboxed ? 'off' : null
}

/** Whether Chromium can get its own sandbox here: not root, and (Linux) user namespaces allowed. */
export function sandboxChoice(
  o: { uid?: number | null; platform?: string; read?: (path: string) => string | null } = {}
): 'try' | 'off' {
  const uid = o.uid !== undefined ? o.uid : (process.getuid?.() ?? null)
  if (uid === 0) return 'off'
  const platform = o.platform ?? process.platform
  if (platform !== 'linux') return 'try'
  const read = o.read ?? readTrimmed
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
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
const CONTROL = /[\u0000-\u001f\u007f]/g

const clip = (v: unknown, n: number): string | null =>
  typeof v === 'string' ? v.replace(CONTROL, ' ').slice(0, n) : null
const intOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null

/**
 * Re-checks a child's answer: fixed shapes, clipped plain texts, real JPEG pictures only. Each
 * step's id, kind and words come from the Hub's OWN steps (by position), never from the child;
 * failed_step is bounded by the step count; the code is one the Hub knows.
 */
export function parseChildResult(raw: unknown, steps: JourneyStep[]): ChildResult | null {
  const r = raw as {
    outcome?: Record<string, unknown>
    shots?: unknown
    sandbox?: unknown
    code?: unknown
  } | null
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
  const stepResults: StepResult[] = list.slice(0, steps.length).map((s, i) => ({
    id: steps[i].id,
    kind: steps[i].kind,
    words: stepWords(steps[i]),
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
      .map((h) => String(h).replace(CONTROL, ' ').slice(0, 90)),
    failed_step: boundedStep(o.failed_step, steps.length),
    reason: clip(o.reason, 1000) ?? '',
    shots: []
  }
  return {
    outcome,
    shots,
    sandbox: r?.sandbox === 'on' ? 'on' : r?.sandbox === 'suid-sandbox' ? 'suid-sandbox' : 'off',
    code: r?.code === 'JOURNEY_SANDBOX_UNAVAILABLE' ? 'JOURNEY_SANDBOX_UNAVAILABLE' : null
  }
}

function boundedStep(v: unknown, count: number): number | null {
  const n = intOrNull(v)
  return n != null && n >= 1 && n <= count ? n : null
}

/** Makes the run's profile folder (owned by the child's uid when it differs). */
function makeProfile(uid: number | null): string | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'nivaro-journey-'))
    if (uid != null) chown(dir, uid, uid, () => undefined)
    return dir
  } catch {
    return null
  }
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
export function runJourneyIsolated(
  jobIn: Omit<ChildJob, 'profile_dir'>,
  deps: IsolationDeps & { uid?: number | null } = {}
): Promise<IsolatedRun> {
  const command = deps.command ?? childCommand()
  if (!command)
    return Promise.resolve({
      result: null,
      problem: 'the journey runner is missing',
      killed: false
    })
  const start = deps.spawn ?? spawn
  const uid = deps.uid !== undefined ? deps.uid : childUid()
  const profile = makeProfile(uid)
  const job: ChildJob = { ...jobIn, profile_dir: profile }
  const removeProfile = () => {
    if (!profile) return
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      // gone already
    }
  }
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = start(command.cmd, command.args, {
        env: childEnv(job.sandbox_kind === 'suid' ? job.sandbox_helper : null),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...(uid != null ? { uid, gid: uid } : {})
      })
    } catch {
      removeProfile()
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
      // A killed child never cleaned its profile; the parent always does (once the browser is gone).
      if (run.killed) setTimeout(removeProfile, 500)
      else removeProfile()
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
            result = parseChildResult(v.result, job.steps)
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

export interface Isolation {
  executablePath: string
  /** What the platform can give the child (sandboxPlan, for the child's own uid). */
  choice: 'try' | 'off'
  /** Which sandbox: the namespace one, the SUID helper, or none. */
  kind: SandboxKind | null
  /** The SUID helper's path when the image has a usable one. */
  helper: string | null
  /** The job's mode, or null = journeys refused here (no sandbox, no operator opt-in). */
  sandbox: ChildJob['sandbox'] | null
  unsandboxedAllowed: boolean
  /** The child's uid: `nobody` under a root Hub, else the Hub's own. */
  runsAs: 'nobody' | 'hub'
}

/**
 * The isolation for this process, or null when the image has no Chromium (a slim process never
 * claims a journey run). Answers the Chromium path, the sandbox mode and who the child runs as.
 */
export async function journeyIsolation(): Promise<Isolation | null> {
  const { hasLocalChromium } = await import('../../pdf-layout.js')
  if (!(await hasLocalChromium())) return null
  const puppeteer = (await import('puppeteer')).default
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || (await puppeteer.executablePath())
  if (!executablePath || !existsSync(executablePath)) return null
  const uid = childUid()
  const helper = suidSandboxHelper()
  const kind = sandboxPlan({ uid: uid ?? process.getuid?.() ?? null, helper })
  const choice = kind ? 'try' : 'off'
  const allowed = unsandboxedAllowed()
  return {
    executablePath,
    choice,
    kind,
    helper: kind === 'suid' ? helper : null,
    sandbox: sandboxMode(choice, allowed),
    unsandboxedAllowed: allowed,
    runsAs: uid != null ? 'nobody' : 'hub'
  }
}
