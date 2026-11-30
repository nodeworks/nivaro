import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, HTTPRequest, Page } from 'puppeteer'
import puppeteer, { Locator } from 'puppeteer'
import { isReadPost } from '../../hub-link/journey-key.js'
import {
  hostRules,
  type JourneyBrowser,
  type JourneyPage,
  JourneyStepError,
  type LaunchInput
} from './journey-runner.js'
import type { StepTarget } from './journey-steps.js'

/**
 * The real browser driver for Hub browser journeys (journey-runner.ts): one Chromium per run. It
 * runs ONLY inside the isolated journey child (journey-child-main.ts, spawned by journey-child.ts
 * with an empty environment and no database, Redis or Hub secret) — never in the Hub process, and
 * never on a slim image (journey-child.ts spawns only where the image has Chromium; this file also
 * answers null when the executable it was handed is not there). It imports nothing from the API.
 *
 * Chromium's own sandbox is ON. The child launches without it only when the operator opted in
 * (HUB_JOURNEYS_UNSANDBOXED=on, reduced isolation); otherwise a sandbox that does not start ends
 * the run (JOURNEY_SANDBOX_UNAVAILABLE, journey-child-main.ts). Downloads are refused, WebRTC sends
 * no UDP, and an unmarked production journey's browser sends no write request (readOnly).
 *
 * Isolation: a fresh profile folder per run (removed afterwards, also after a kill), no extensions,
 * no sync, no background networking, no proxy. The network is the environment's origin only:
 *  - DNS: `--host-resolver-rules` pins the environment's host to the address the Hub's SSRF guard
 *    checked and makes every other name fail — that covers WebSockets and workers too;
 *  - requests: interception lets same-origin requests (and data:/blob:) through and aborts the
 *    rest, remembering the host; service workers are bypassed so every request is seen.
 * After a sign-in step, same-origin requests carry `Authorization: Bearer <key>` (the run's
 * temporary read-only key). The key lives only in this closure; it is never logged.
 *
 * Locators are built here from a closed shape (role + name, text, label) — a person never types a
 * selector or a script.
 */

const VIEWPORTS = {
  desktop: { width: 1366, height: 900, deviceScaleFactor: 1 },
  phone: { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true }
} as const

/** A quoted argument for a CSS attribute or a p-selector. */
function q(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`
}

function locatorFor(page: Page, t: StepTarget, timeoutMs: number) {
  const set = <T>(l: Locator<T>) => l.setTimeout(timeoutMs)
  if (t.by === 'text') return set(page.locator(`::-p-text(${q(t.name)})`))
  if (t.by === 'role')
    return set(page.locator(`::-p-aria([name=${q(t.name)}][role=${q(String(t.role))}])`))
  // A field by its label (or placeholder): text boxes, search boxes, comboboxes, numbers.
  return set(
    Locator.race([
      page.locator(`::-p-aria([name=${q(t.name)}][role="textbox"])`),
      page.locator(`::-p-aria([name=${q(t.name)}][role="searchbox"])`),
      page.locator(`::-p-aria([name=${q(t.name)}][role="combobox"])`),
      page.locator(`::-p-aria([name=${q(t.name)}][role="spinbutton"])`),
      page.locator(`input[placeholder=${q(t.name)}], textarea[placeholder=${q(t.name)}]`)
    ])
  )
}

/** Runs IN THE PAGE (our own function, never text a person typed): whether the body shows `want`. */
function pageHasText(want: string): boolean {
  const doc = (globalThis as { document?: { body?: { innerText?: string } | null } }).document
  return !!doc?.body && String(doc.body.innerText ?? '').includes(want)
}

/** Driver failures as the runner's fixed kinds — never the driver's own text. */
function asStepError(e: unknown, nav = false): JourneyStepError {
  const err = e as { name?: unknown; message?: unknown } | null
  const msg = String(err?.message ?? '')
  if (err?.name === 'TimeoutError') return new JourneyStepError(nav ? 'timeout' : 'not_found')
  if (/net::ERR_/.test(msg)) return new JourneyStepError('unreachable')
  return new JourneyStepError('crashed')
}

export interface DriverLaunch extends LaunchInput {
  /** The Chromium the parent found (puppeteer's executablePath, checked there). */
  executablePath: string
  /** true = Chromium's own sandbox on; false = --no-sandbox (isolated child, operator opt-in only). */
  sandbox: boolean
  /** The profile folder the parent made (it removes it, even after a kill); null = make one here. */
  profileDir?: string | null
  /** Production and not marked writes allowed: abort every request that is not a read. */
  readOnly?: boolean
}

/** Chromium's flags for one run (exported for its test). */
export function chromiumArgs(origin: URL, pin: LaunchInput['pin'], sandbox: boolean): string[] {
  return [
    ...(sandbox ? [] : ['--no-sandbox', '--disable-setuid-sandbox']),
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--mute-audio',
    '--no-proxy-server',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    // WebRTC would reach IP literals past the resolver rules and the request interception: with
    // no proxy, this policy sends no UDP at all.
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    `--host-resolver-rules=${hostRules(origin, pin)}`
  ]
}

/**
 * Launches the run's browser, or answers null when the executable it was handed is not there.
 */
export async function launchJourneyBrowser(o: DriverLaunch): Promise<JourneyBrowser | null> {
  const executablePath = o.executablePath
  if (!existsSync(executablePath)) return null
  const origin = new URL(o.origin)
  const own = !o.profileDir
  const profile = o.profileDir || (await mkdtemp(join(tmpdir(), 'nivaro-journey-')))
  const cleanup = () =>
    own ? rm(profile, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve()
  let browser: Browser
  try {
    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      userDataDir: profile,
      args: chromiumArgs(origin, o.pin, o.sandbox)
    })
  } catch {
    await cleanup()
    throw new JourneyStepError('crashed')
  }
  const blocked = new Set<string>()
  let bearer: string | null = null
  let page: Page
  try {
    page = await browser.newPage()
    await page.setViewport(VIEWPORTS[o.viewport])
    await page.setBypassServiceWorker(true)
    await page.setRequestInterception(true)
    // No file is ever saved: a page cannot fill the Hub's disk through a download.
    const cdp = await browser.target().createCDPSession()
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' })
  } catch {
    browser.process()?.kill('SIGKILL')
    await cleanup()
    throw new JourneyStepError('crashed')
  }
  page.on('request', (req: HTTPRequest) => {
    let u: URL | null = null
    try {
      u = new URL(req.url())
    } catch {
      u = null
    }
    if (u && (u.protocol === 'data:' || u.protocol === 'blob:' || u.href === 'about:blank')) {
      void req.continue().catch(() => undefined)
      return
    }
    if (!u || u.origin !== origin.origin) {
      if (u?.host && blocked.size < 10) blocked.add(u.host.slice(0, 90))
      void req.abort('blockedbyclient').catch(() => undefined)
      return
    }
    // Production, not marked writes allowed: the browser itself sends no write — public forms and
    // beacons included, which no key guards.
    const m = req.method().toUpperCase()
    if (
      o.readOnly &&
      m !== 'GET' &&
      m !== 'HEAD' &&
      m !== 'OPTIONS' &&
      !(m === 'POST' && isReadPost(u.pathname))
    ) {
      if (blocked.size < 10) blocked.add(`write refused: ${m} ${u.pathname}`.slice(0, 90))
      void req.abort('blockedbyclient').catch(() => undefined)
      return
    }
    const headers = bearer ? { ...req.headers(), authorization: `Bearer ${bearer}` } : undefined
    void req.continue(headers ? { headers } : undefined).catch(() => undefined)
  })
  page.on('dialog', (d) => {
    void d.dismiss().catch(() => undefined)
  })
  browser.on('targetcreated', (t) => {
    // Pop-ups and new tabs are closed: a journey walks one page.
    if (t.type() !== 'page') return
    void t
      .page()
      .then((p) => (p && p !== page ? p.close() : undefined))
      .catch(() => undefined)
  })

  const jp: JourneyPage = {
    async goto(url, timeoutMs) {
      try {
        const res = await page.goto(url, { timeout: timeoutMs, waitUntil: 'load' })
        return { status: res ? res.status() : null }
      } catch (e) {
        throw asStepError(e, true)
      }
    },
    async click(t, timeoutMs) {
      try {
        await locatorFor(page, t, timeoutMs).click()
      } catch (e) {
        throw asStepError(e)
      }
    },
    async fill(t, value, timeoutMs) {
      try {
        await locatorFor(page, t, timeoutMs).fill(value)
      } catch (e) {
        throw asStepError(e)
      }
    },
    async submit(t, timeoutMs) {
      try {
        if (t) await locatorFor(page, t, timeoutMs).click()
        await page.keyboard.press('Enter')
      } catch (e) {
        throw asStepError(e)
      }
    },
    async waitForText(text, timeoutMs) {
      try {
        await page.waitForFunction(pageHasText, { timeout: timeoutMs, polling: 250 }, text)
      } catch (e) {
        throw asStepError(e)
      }
    },
    async hasText(text) {
      try {
        return await page.evaluate(pageHasText, text)
      } catch (e) {
        throw asStepError(e)
      }
    },
    url() {
      return page.url()
    },
    async screenshot() {
      const buf = await page.screenshot({ type: 'jpeg', quality: 70 })
      return Buffer.from(buf)
    },
    signIn(key) {
      bearer = key
    }
  }

  let ended = false
  return {
    page: jp,
    pid: browser.process()?.pid ?? null,
    blockedHosts: () => [...blocked],
    async close() {
      if (ended) return
      ended = true
      bearer = null
      try {
        await browser.close()
      } finally {
        await cleanup()
      }
    },
    kill() {
      if (ended) return
      ended = true
      bearer = null
      try {
        browser.process()?.kill('SIGKILL')
      } catch {
        // already gone
      }
      void cleanup()
    }
  }
}
