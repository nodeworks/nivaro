import { describe, expect, it, vi } from 'vitest'
import {
  hostRules,
  type JourneyBrowser,
  type JourneyPage,
  JourneyStepError,
  type RunnerDeps,
  runJourney,
  urlMatches
} from '../../../services/hub/verify/journey-runner.js'
import { validateSteps } from '../../../services/hub/verify/journey-steps.js'

// The journey runner against a FAKE browser driver: step by step verdicts, a picture on failure,
// the sign-in key held in memory only (scrubbed from every text, ended after the run), unjudged
// failures (no browser, no key, unreachable) vs the app's own failures, and the hard time budget
// that kills the browser.

const ORIGIN = 'https://staging.example.com'
const KEY = `nvk_${'a'.repeat(32)}`

interface FakeOpts {
  /** Text on the page per path. */
  pages?: Record<string, string>
  status?: Record<string, number>
  /** Targets (by name) that exist. */
  elements?: string[]
  hang?: boolean
  unreachable?: boolean
}

function fakeBrowser(o: FakeOpts = {}) {
  let path = '/'
  const log: string[] = []
  let bearer: string | null = null
  const killed = vi.fn()
  const closed = vi.fn(async () => undefined)
  const find = async (name: string) => {
    if (o.hang) await new Promise(() => undefined)
    if (!(o.elements ?? []).includes(name)) throw new JourneyStepError('not_found')
  }
  const page: JourneyPage = {
    async goto(url) {
      if (o.unreachable) throw new JourneyStepError('unreachable')
      if (o.hang) await new Promise(() => undefined)
      path = new URL(url).pathname
      log.push(`goto ${path} as ${bearer ? 'signed-in' : 'anonymous'}`)
      return { status: o.status?.[path] ?? 200 }
    },
    async click(t) {
      await find(t.name)
      log.push(`click ${t.name}`)
      if (t.name === 'Projects') path = '/collections/projects'
    },
    async fill(t, value) {
      await find(t.name)
      log.push(`fill ${t.name}=${value}`)
    },
    async submit(t) {
      if (t) await find(t.name)
      log.push('submit')
    },
    async waitForText(text) {
      if (!(o.pages?.[path] ?? '').includes(text)) throw new JourneyStepError('not_found')
    },
    async hasText(text) {
      return (o.pages?.[path] ?? '').includes(text)
    },
    url: () => `${ORIGIN}${path}`,
    screenshot: async () => Buffer.from(`jpeg of ${path}`),
    signIn(k) {
      bearer = k
    }
  }
  const browser: JourneyBrowser = {
    page,
    blockedHosts: () => ['cdn.other.example'],
    close: closed,
    kill: killed
  }
  return { browser, log, killed, closed }
}

function deps(b: JourneyBrowser | null, over: Partial<RunnerDeps> = {}) {
  const stored: Array<{ n: number; buf: string }> = []
  const ended: string[] = []
  let t = 0
  const d: RunnerDeps = {
    launch: vi.fn(async () => {
      if (!b) throw new Error('no browser')
      return b
    }),
    mintKey: vi.fn(async () => ({ key: KEY })),
    endKey: vi.fn(async (k: string) => {
      ended.push(k)
    }),
    storeShot: vi.fn(async (n: number, buf: Buffer) => {
      stored.push({ n, buf: buf.toString() })
      return `hub-journeys/1-x/${n}.jpg`
    }),
    now: () => (t += 100),
    ...over
  }
  return { d, stored, ended }
}

function steps(list: unknown[]) {
  const s = validateSteps(list)
  if ('error' in s) throw new Error(s.error)
  return s
}

const run = (list: unknown[], d: RunnerDeps, maxSeconds = 60) =>
  runJourney({ origin: ORIGIN, pin: null, steps: steps(list), viewport: 'desktop', maxSeconds }, d)

describe('journey runner', () => {
  it('walks every step, signs in only after the sign-in step, and ends the key', async () => {
    const f = fakeBrowser({
      pages: { '/collections/projects': 'Projects — 12 open' },
      elements: ['Projects', 'Search']
    })
    const { d, stored, ended } = deps(f.browser)
    const out = await run(
      [
        { kind: 'goto', path: '/' },
        { kind: 'sign_in' },
        { kind: 'goto', path: '/' },
        { kind: 'click', target: { by: 'role', role: 'link', name: 'Projects' } },
        { kind: 'wait_text', text: 'Projects' },
        { kind: 'expect_text', text: 'Error', absent: true },
        { kind: 'expect_url', path: '/collections/projects', match: 'exact' },
        { kind: 'screenshot', label: 'List' }
      ],
      d
    )
    expect(out.status).toBe('passed')
    expect(out.failed_step).toBeNull()
    expect(out.steps.every((s) => s.ok === true && s.ms != null)).toBe(true)
    expect(f.log.slice(0, 2)).toEqual(['goto / as anonymous', 'goto / as signed-in'])
    expect(out.shots).toEqual(['hub-journeys/1-x/0.jpg'])
    expect(out.steps[7].shot).toBe(0)
    expect(stored).toHaveLength(1)
    expect(ended).toEqual([KEY])
    expect(f.closed).toHaveBeenCalled()
    expect(f.killed).not.toHaveBeenCalled()
    expect(out.blocked_hosts).toEqual(['cdn.other.example'])
    expect(JSON.stringify(out)).not.toContain(KEY)
  })

  it('fails on the app’s own answer, stops there and keeps a picture', async () => {
    const f = fakeBrowser({ pages: { '/': 'Welcome' } })
    const { d } = deps(f.browser)
    const out = await run(
      [
        { kind: 'goto', path: '/' },
        { kind: 'wait_text', text: 'Dashboard', timeout_ms: 2000 },
        { kind: 'screenshot' }
      ],
      d
    )
    expect(out.status).toBe('failed')
    expect(out.failed_step).toBe(2)
    expect(out.steps[1]).toMatchObject({ ok: false, judged: true, shot: 0 })
    expect(out.steps[1].reason).toBe('“Dashboard” did not show in 2 s')
    expect(out.steps[2].ok).toBeNull()
    expect(out.reason).toMatch(/^Step 2 of 3 \(Wait for “Dashboard”\): “Dashboard” did not show/)
  })

  it('judges an error status, a missing element, a text that should not be there and a wrong address', async () => {
    const cases: Array<[unknown[], RegExp]> = [
      [[{ kind: 'goto', path: '/boom' }], /the page answered 502/],
      [
        [
          { kind: 'goto', path: '/' },
          { kind: 'click', target: { by: 'role', role: 'button', name: 'Save' } }
        ],
        /the button “Save” was not on the page within 10 s/
      ],
      [
        [
          { kind: 'goto', path: '/' },
          { kind: 'expect_text', text: 'Welcome', absent: true }
        ],
        /shows “Welcome”, which it should not/
      ],
      [
        [
          { kind: 'goto', path: '/' },
          { kind: 'expect_url', path: '/home' }
        ],
        /the address is \/, expected one starting with \/home/
      ]
    ]
    for (const [list, re] of cases) {
      const f = fakeBrowser({ pages: { '/': 'Welcome' }, status: { '/boom': 502 } })
      const out = await run(list, deps(f.browser).d)
      expect(out.status).toBe('failed')
      expect(out.reason).toMatch(re)
    }
  })

  it('is unverified when the Hub could not judge: no browser, no key, an unreachable app', async () => {
    const none = await run([{ kind: 'goto', path: '/' }], deps(null).d)
    expect(none.status).toBe('unverified')
    expect(none.steps[0].reason).toBe('the Hub could not start a browser')

    const f = fakeBrowser()
    const noKey = await run(
      [{ kind: 'goto', path: '/' }, { kind: 'sign_in' }, { kind: 'goto', path: '/' }],
      deps(f.browser, {
        mintKey: async () => ({ error: 'the app refused the Hub’s link token' })
      }).d
    )
    expect(noKey.status).toBe('unverified')
    expect(noKey.steps[1].reason).toBe('the app refused the Hub’s link token')

    const down = await run(
      [{ kind: 'goto', path: '/' }],
      deps(fakeBrowser({ unreachable: true }).browser).d
    )
    expect(down.status).toBe('unverified')
    expect(down.steps[0].reason).toBe('the environment could not be reached')
  })

  it('kills the browser when the journey runs past its time, and still ends the key', async () => {
    vi.useFakeTimers()
    try {
      const f = fakeBrowser({ hang: true, elements: [] })
      const { d, ended } = deps(f.browser)
      const p = run(
        [
          { kind: 'sign_in' },
          { kind: 'goto', path: '/' },
          { kind: 'click', target: { by: 'text', name: 'Never' } }
        ],
        d,
        10
      )
      await vi.advanceTimersByTimeAsync(10_001)
      const out = await p
      expect(out.status).toBe('failed')
      expect(out.steps[1].reason).toBe('the journey ran past its limit of 10 s')
      expect(out.steps[2].ok).toBeNull()
      expect(f.killed).toHaveBeenCalled()
      expect(f.closed).not.toHaveBeenCalled()
      expect(ended).toEqual([KEY])
    } finally {
      vi.useRealTimers()
    }
  })

  it('scrubs the key out of anything it keeps', async () => {
    const f = fakeBrowser({ pages: { '/': 'x' } })
    const out = await run(
      [{ kind: 'sign_in' }, { kind: 'goto', path: '/' }, { kind: 'expect_text', text: KEY }],
      deps(f.browser).d
    )
    expect(out.status).toBe('failed')
    expect(JSON.stringify(out)).not.toContain(KEY)
    expect(out.reason).toContain('[key]')
  })

  it('matches addresses on the environment only', () => {
    expect(urlMatches(`${ORIGIN}/a/b?x=1`, ORIGIN, '/a', 'starts')).toBe(true)
    expect(urlMatches(`${ORIGIN}/a/b`, ORIGIN, '/a/b', 'exact')).toBe(true)
    expect(urlMatches(`${ORIGIN}/a/b`, ORIGIN, '/a', 'exact')).toBe(false)
    expect(urlMatches(`${ORIGIN}/a/b?tab=2`, ORIGIN, 'tab=2', 'contains')).toBe(true)
    expect(urlMatches('https://evil.example.com/a', ORIGIN, '/a', 'starts')).toBe(false)
    expect(urlMatches('nonsense', ORIGIN, '/a', 'starts')).toBe(false)
  })

  it('lets the browser resolve the environment’s host only, pinned to the checked address', () => {
    expect(hostRules(new URL(ORIGIN), { address: '203.0.113.10', family: 4 })).toBe(
      'MAP staging.example.com 203.0.113.10, MAP * ~NOTFOUND'
    )
    expect(hostRules(new URL(ORIGIN), { address: '2001:db8::1', family: 6 })).toBe(
      'MAP staging.example.com [2001:db8::1], MAP * ~NOTFOUND'
    )
    // Resolver rules apply to address literals as well: a literal host is excluded from them.
    expect(hostRules(new URL('http://10.0.0.5:8080'), null)).toBe(
      'MAP * ~NOTFOUND, EXCLUDE 10.0.0.5'
    )
    expect(hostRules(new URL('http://[::1]:3000'), null)).toBe('MAP * ~NOTFOUND, EXCLUDE [::1]')
  })
})
