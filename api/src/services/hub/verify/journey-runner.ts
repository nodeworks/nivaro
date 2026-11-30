import {
  type JourneyStep,
  STEP_TIMEOUT_MS,
  type StepTarget,
  stepWords,
  type Viewport
} from './journey-steps.js'

/**
 * Runs one browser journey against one environment through a browser DRIVER (journey-browser.ts is
 * the real one, tests pass a fake). No database here: the caller (journeys.ts) claims the run,
 * mints the sign-in key over the hub link and stores what this answers.
 *
 * Every reason this writes is a fixed phrase plus the step's own words — never a driver's error
 * text, a URL with a query or a header — and anything that would still hold the sign-in key is
 * scrubbed. A step's verdict is `judged` when the app's own answer failed it (a text or an element
 * that is not there, a wrong address, an error status, a step past its time); an outcome is
 * `unverified` when only unjudged steps failed (no browser, no key, the app could not be reached).
 */

export type StepFailKind =
  /** The element or text was not there within the step's time. */
  | 'not_found'
  /** A navigation did not finish within the step's time. */
  | 'timeout'
  /** The environment could not be reached at all (refused connection, TLS, DNS). */
  | 'unreachable'
  /** The browser itself went away. */
  | 'crashed'

export class JourneyStepError extends Error {
  kind: StepFailKind
  constructor(kind: StepFailKind) {
    super(kind)
    this.kind = kind
  }
}

export interface JourneyPage {
  /** Opens `url` (same origin); answers the main document's HTTP status. */
  goto(url: string, timeoutMs: number): Promise<{ status: number | null }>
  click(t: StepTarget, timeoutMs: number): Promise<void>
  fill(t: StepTarget, value: string, timeoutMs: number): Promise<void>
  /** Presses Enter in the field `t` names, or in the focused element. */
  submit(t: StepTarget | null, timeoutMs: number): Promise<void>
  waitForText(text: string, timeoutMs: number): Promise<void>
  hasText(text: string): Promise<boolean>
  url(): string
  screenshot(): Promise<Buffer>
  /** From now on same-origin requests carry this bearer. */
  signIn(bearer: string): void
}

export interface JourneyBrowser {
  page: JourneyPage
  /** The browser's process id (its own process group), when it has one. */
  pid?: number | null
  /** Hosts whose requests were refused (other origins), at most 10. */
  blockedHosts(): string[]
  close(): Promise<void>
  /** Ends the browser process at once (the time budget ran out). */
  kill(): void
}

export interface LaunchInput {
  origin: string
  /** The address the environment's host is pinned to (checked by the SSRF guard). */
  pin: { address: string; family: 4 | 6 } | null
  viewport: Viewport
}

/**
 * Chromium's resolver rules for the run (they apply to address literals too, so a literal host is
 * EXCLUDEd rather than left out): the environment's host → the address the SSRF guard checked,
 * every other name → not found.
 */
export function hostRules(origin: URL, pin: LaunchInput['pin']): string {
  const host = origin.hostname.replace(/^\[|]$/g, '')
  const literal = /^[\d.]+$/.test(host) || host.includes(':')
  if (literal) return `MAP * ~NOTFOUND, EXCLUDE ${origin.hostname}`
  if (!pin) return 'MAP * ~NOTFOUND'
  const addr = pin.family === 6 ? `[${pin.address}]` : pin.address
  return `MAP ${host} ${addr}, MAP * ~NOTFOUND`
}

export type LaunchJourneyBrowser = (o: LaunchInput) => Promise<JourneyBrowser>

export interface RunnerDeps {
  launch: LaunchJourneyBrowser
  /** Asks the app for the run's temporary sign-in key; an error string = could not. */
  mintKey(): Promise<{ key: string } | { error: string }>
  endKey(key: string): Promise<void>
  /** Keeps one picture; answers its storage key (null = not kept). */
  storeShot(index: number, jpeg: Buffer): Promise<string | null>
  now(): number
  /** Called after every step (heartbeat). */
  onStep?(index: number): Promise<void> | void
  /** Called once the browser started (the isolated child reports its process id). */
  onLaunch?(browser: JourneyBrowser): void
}

export interface StepResult {
  id: string
  kind: JourneyStep['kind']
  words: string
  /** null = not run. */
  ok: boolean | null
  judged: boolean
  ms: number | null
  reason: string | null
  /** Index into the run's pictures. */
  shot: number | null
}

export interface JourneyOutcome {
  status: 'passed' | 'failed' | 'unverified'
  steps: StepResult[]
  ms: number
  blocked_hosts: string[]
  /** 1-based number of the first step that failed. */
  failed_step: number | null
  reason: string
  /** Storage keys, in order. */
  shots: string[]
}

export interface RunInput {
  origin: string
  pin: LaunchInput['pin']
  steps: JourneyStep[]
  viewport: Viewport
  maxSeconds: number
}

class BudgetSpent extends Error {}

const sec = (ms: number) => `${Math.round(ms / 100) / 10} s`

function scrubber(keys: string[]): (s: string) => string {
  return (s: string) => {
    let out = s
    for (const k of keys) if (k) out = out.split(k).join('[key]')
    return out.slice(0, 500)
  }
}

/** Whether `current` (a full URL) matches the step's path on `origin`. */
export function urlMatches(
  current: string,
  origin: string,
  path: string,
  match: 'exact' | 'starts' | 'contains'
): boolean {
  let u: URL
  try {
    u = new URL(current)
  } catch {
    return false
  }
  if (u.origin !== origin) return false
  const here = `${u.pathname}${u.search}`
  if (match === 'contains') return here.includes(path)
  if (match === 'exact') return here === path || u.pathname === path
  return here.startsWith(path)
}

function failWords(
  e: unknown,
  step: JourneyStep,
  waitMs: number
): { reason: string; judged: boolean } {
  const kind = e instanceof JourneyStepError ? e.kind : 'crashed'
  const what =
    step.target?.by === 'role'
      ? `the ${step.target.role} “${step.target.name}”`
      : step.target
        ? `“${step.target.name}”`
        : step.kind === 'submit'
          ? 'a field to submit'
          : 'it'
  switch (kind) {
    case 'not_found':
      if (step.kind === 'wait_text')
        return { reason: `“${step.text}” did not show in ${sec(waitMs)}`, judged: true }
      return { reason: `${what} was not on the page within ${sec(waitMs)}`, judged: true }
    case 'timeout':
      return { reason: `the page did not finish loading in ${sec(waitMs)}`, judged: true }
    case 'unreachable':
      return { reason: 'the environment could not be reached', judged: false }
    default:
      return { reason: 'the browser stopped during this step', judged: false }
  }
}

/** Runs the steps (see the header). Never throws. */
export async function runJourney(input: RunInput, deps: RunnerDeps): Promise<JourneyOutcome> {
  const t0 = deps.now()
  const budgetMs = input.maxSeconds * 1000
  const results: StepResult[] = input.steps.map((s) => ({
    id: s.id,
    kind: s.kind,
    words: stepWords(s),
    ok: null,
    judged: true,
    ms: null,
    reason: null,
    shot: null
  }))
  const shots: string[] = []
  const keys: string[] = []
  const scrub = scrubber(keys)
  let browser: JourneyBrowser | null = null
  let blocked: string[] = []
  let timer: NodeJS.Timeout | undefined
  let spent = false
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      spent = true
      reject(new BudgetSpent())
    }, budgetMs)
  })
  budget.catch(() => undefined)
  const race = <T>(p: Promise<T>): Promise<T> => {
    p.catch(() => undefined)
    return Promise.race([p, budget])
  }

  const keepShot = async (): Promise<number | null> => {
    if (!browser || spent) return null
    let shotTimer: NodeJS.Timeout | undefined
    try {
      const buf = await Promise.race([
        browser.page.screenshot(),
        new Promise<null>((r) => {
          shotTimer = setTimeout(() => r(null), 5_000)
        })
      ])
      clearTimeout(shotTimer)
      if (!buf) return null
      const key = await deps.storeShot(shots.length, buf)
      if (!key) return null
      shots.push(key)
      return shots.length - 1
    } catch {
      return null
    } finally {
      clearTimeout(shotTimer)
    }
  }

  let failedAt: number | null = null
  let headline: string | null = null
  try {
    const launching = deps.launch({
      origin: input.origin,
      pin: input.pin,
      viewport: input.viewport
    })
    try {
      browser = await race(launching)
      deps.onLaunch?.(browser)
    } catch (e) {
      // A browser that starts after the time ran out is ended at once.
      if (e instanceof BudgetSpent) void launching.then((b) => b.kill()).catch(() => undefined)
      const r = results[0]
      r.ok = false
      r.judged = false
      r.reason =
        e instanceof BudgetSpent
          ? 'the browser did not start within the journey’s time'
          : 'the Hub could not start a browser'
      failedAt = 0
      headline = r.reason
    }

    const open: JourneyBrowser | null = browser
    for (const [i, step] of (open ? input.steps : []).entries()) {
      if (!open) break
      const r = results[i]
      const waitMs = step.timeout_ms ?? STEP_TIMEOUT_MS
      const s0 = deps.now()
      try {
        await race(runStep(step, open, input.origin, waitMs, deps, keys, r))
        r.ms = Math.max(0, Math.round(deps.now() - s0))
        if (r.ok === null) r.ok = true
        if (step.kind === 'screenshot') r.shot = await keepShot()
      } catch (e) {
        r.ms = Math.max(0, Math.round(deps.now() - s0))
        r.ok = false
        if (e instanceof BudgetSpent) {
          r.judged = true
          r.reason = `the journey ran past its limit of ${input.maxSeconds} s`
        } else if (r.reason) {
          // runStep set its own verdict (a status, a URL, a text that should not be there…).
        } else {
          const w = failWords(e, step, waitMs)
          r.reason = w.reason
          r.judged = w.judged
        }
        r.reason = scrub(r.reason ?? 'failed')
        failedAt = i
        headline = r.reason
        r.shot = await keepShot()
        break
      }
      await deps.onStep?.(i)
    }
  } finally {
    clearTimeout(timer)
    if (browser) {
      try {
        blocked = browser.blockedHosts().slice(0, 10)
      } catch {
        blocked = []
      }
      if (spent) browser.kill()
      else {
        const b = browser
        let closeTimer: NodeJS.Timeout | undefined
        await Promise.race([
          b.close().catch(() => b.kill()),
          new Promise<void>((r) => {
            closeTimer = setTimeout(() => {
              b.kill()
              r()
            }, 5_000)
          })
        ])
        clearTimeout(closeTimer)
      }
    }
    for (const k of keys) await deps.endKey(k).catch(() => undefined)
  }
  return finish()

  function finish(): JourneyOutcome {
    const ms = Math.max(0, Math.round(deps.now() - t0))
    const failed = results.filter((r) => r.ok === false)
    const status: JourneyOutcome['status'] = failed.some((r) => r.judged)
      ? 'failed'
      : failed.length
        ? 'unverified'
        : 'passed'
    const done = results.filter((r) => r.ok === true).length
    const reason =
      failedAt == null
        ? `All ${results.length} steps passed in ${sec(ms)}`
        : `Step ${failedAt + 1} of ${results.length} (${results[failedAt].words}): ${headline}`
    return {
      status,
      steps: results.map((r) => ({ ...r, words: scrub(r.words) })),
      ms,
      blocked_hosts: blocked,
      failed_step: failedAt == null ? null : failedAt + 1,
      reason: scrub(failedAt == null ? reason : `${reason} — ${done} passed before it`).slice(
        0,
        1000
      ),
      shots
    }
  }
}

async function runStep(
  step: JourneyStep,
  browser: JourneyBrowser,
  origin: string,
  waitMs: number,
  deps: RunnerDeps,
  keys: string[],
  r: StepResult
): Promise<void> {
  const page = browser.page
  switch (step.kind) {
    case 'goto': {
      const { status } = await page.goto(new URL(step.path as string, origin).toString(), waitMs)
      if (status != null && status >= 400) {
        r.judged = true
        r.reason = `the page answered ${status}`
        throw new Error('status')
      }
      return
    }
    case 'sign_in': {
      const got = await deps.mintKey()
      if ('error' in got) {
        r.judged = false
        r.reason = got.error
        throw new Error('key')
      }
      keys.push(got.key)
      page.signIn(got.key)
      return
    }
    case 'click':
      return page.click(step.target as StepTarget, waitMs)
    case 'fill':
      return page.fill(step.target as StepTarget, step.value ?? '', waitMs)
    case 'submit':
      return page.submit(step.target ?? null, waitMs)
    case 'wait_text':
      return page.waitForText(step.text as string, waitMs)
    case 'expect_text': {
      const there = await page.hasText(step.text as string)
      if (there === !step.absent) return
      r.judged = true
      r.reason = step.absent
        ? `the page shows “${step.text}”, which it should not`
        : `the page does not show “${step.text}”`
      throw new Error('text')
    }
    case 'expect_url': {
      const here = page.url()
      if (urlMatches(here, origin, step.path as string, step.match ?? 'starts')) return
      let shown = 'another address'
      try {
        const u = new URL(here)
        shown = u.origin === origin ? u.pathname : 'another site'
      } catch {
        shown = 'no address'
      }
      r.judged = true
      const want =
        step.match === 'exact'
          ? step.path
          : step.match === 'contains'
            ? `one containing ${step.path}`
            : `one starting with ${step.path}`
      r.reason = `the address is ${shown}, expected ${want}`
      throw new Error('url')
    }
    case 'screenshot':
      return
  }
}
