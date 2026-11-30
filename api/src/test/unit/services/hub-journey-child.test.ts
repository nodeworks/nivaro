import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromiumArgs } from '../../../services/hub/verify/journey-browser.js'
import {
  childEnv,
  childUid,
  parseChildResult,
  runJourneyIsolated,
  SUID_SANDBOX_PATH,
  sandboxChoice,
  sandboxMode,
  sandboxPlan,
  suidSandboxHelper,
  unsandboxedAllowed
} from '../../../services/hub/verify/journey-child.js'
import {
  type ChildJob,
  parseJob,
  runChildJob,
  SANDBOX_UNAVAILABLE
} from '../../../services/hub/verify/journey-child-main.js'
import {
  type JourneyBrowser,
  JourneyStepError
} from '../../../services/hub/verify/journey-runner.js'
import { validateSteps } from '../../../services/hub/verify/journey-steps.js'

// The isolated journey child's contract: an empty environment (no Hub secret ever reaches it),
// one job in and one checked answer out, Chromium's own sandbox where the platform gives it (and
// --no-sandbox only inside the child), and a hard kill when the time runs out — with fake
// browsers and tiny real `node` children, never Chromium.

const KEY = `nvk_${'d'.repeat(32)}`

function job(over: Partial<ChildJob> = {}): ChildJob {
  const steps = validateSteps([
    { kind: 'goto', path: '/' },
    { kind: 'sign_in' },
    { kind: 'goto', path: '/list' },
    { kind: 'screenshot', label: 'x' }
  ])
  if ('error' in steps) throw new Error(steps.error)
  return {
    origin: 'https://staging.example.com',
    pin: { address: '203.0.113.10', family: 4 },
    steps,
    viewport: 'desktop',
    max_seconds: 30,
    executable_path: '/fake/chrome',
    sandbox: 'require',
    sandbox_kind: 'namespace',
    sandbox_helper: null,
    profile_dir: null,
    read_only: false,
    key: KEY,
    key_error: null,
    ...over
  }
}

function fakeBrowser(seen: { bearer: string | null }): JourneyBrowser {
  return {
    page: {
      goto: async () => ({ status: 200 }),
      click: async () => undefined,
      fill: async () => undefined,
      submit: async () => undefined,
      waitForText: async () => undefined,
      hasText: async () => true,
      url: () => 'https://staging.example.com/list',
      screenshot: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]),
      signIn: (k) => {
        seen.bearer = k
      }
    },
    pid: 4242,
    blockedHosts: () => [],
    close: async () => undefined,
    kill: () => undefined
  }
}

const SECRET_ENV = {
  ENCRYPTION_KEY: 'enc-secret-value',
  DB_PASSWORD: 'db-secret-value',
  SESSION_SECRET: 'session-secret-value',
  REDIS_URL: 'redis://secret',
  HUB_TOKEN: 'hub-token-secret'
}

afterEach(() => {
  for (const k of Object.keys(SECRET_ENV)) delete process.env[k]
})

describe('journey child: environment and job', () => {
  it('starts with an empty environment: no variable of the Hub reaches the child', async () => {
    Object.assign(process.env, SECRET_ENV)
    const env = childEnv()
    expect(Object.keys(env).sort()).toEqual(['HOME', 'TMPDIR'])
    for (const v of Object.values(SECRET_ENV)) expect(JSON.stringify(env)).not.toContain(v)

    const seen: { opts: SpawnOptions | null } = { opts: null }
    let stdin = ''
    const fakeSpawn = (_cmd: string, _args: string[], opts: SpawnOptions) => {
      seen.opts = opts
      const child = new EventEmitter() as ChildProcess
      const input = new PassThrough()
      input.on('data', (c) => {
        stdin += c.toString()
      })
      input.on('finish', () => setImmediate(() => child.emit('close', 0)))
      Object.assign(child, { stdin: input, stdout: new PassThrough(), pid: undefined })
      return child
    }
    await runJourneyIsolated(job(), { spawn: fakeSpawn, command: { cmd: 'node', args: [] } })
    expect(seen.opts?.env).toEqual(childEnv())
    expect(seen.opts?.detached).toBe(process.platform !== 'win32')
    // The job: what the run needs and nothing else (the key is the run's own short-lived key).
    const sent = JSON.parse(stdin) as Record<string, unknown>
    expect(Object.keys(sent).sort()).toEqual(
      [
        'executable_path',
        'key',
        'key_error',
        'max_seconds',
        'origin',
        'pin',
        'profile_dir',
        'read_only',
        'sandbox',
        'sandbox_helper',
        'sandbox_kind',
        'steps',
        'viewport'
      ].sort()
    )
    for (const v of Object.values(SECRET_ENV)) expect(stdin).not.toContain(v)
  })

  it('a real child sees only HOME and TMPDIR', async () => {
    Object.assign(process.env, SECRET_ENV)
    const script = `
      let raw=''; process.stdin.on('data',c=>raw+=c); process.stdin.on('end',()=>{
        const job=JSON.parse(raw)
        const reason=Object.keys(process.env).sort().join(',')+'|'+(job.key?'key':'nokey')
        process.stdout.write(JSON.stringify({result:{outcome:{status:'passed',steps:[],ms:1,blocked_hosts:[],failed_step:null,reason},shots:[],sandbox:'on'}})+'\\n')
      })`
    const run = await runJourneyIsolated(job(), {
      command: { cmd: process.execPath, args: ['-e', script] }
    })
    expect(run.problem).toBeNull()
    const [names, key] = String(run.result?.outcome.reason).split('|')
    const visible = names.split(',').filter((n) => !/^(__CF_|__CFBundle)/.test(n))
    expect(visible).toEqual(['HOME', 'TMPDIR'])
    expect(key).toBe('key')
    expect(run.result?.sandbox).toBe('on')
  })

  it('stops a child that runs past its time: SIGTERM, then SIGKILL', async () => {
    const stubborn = "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"
    const t0 = Date.now()
    const run = await runJourneyIsolated(job({ max_seconds: 0 }), {
      command: { cmd: process.execPath, args: ['-e', stubborn] },
      graceMs: 300,
      killAfterTermMs: 300
    })
    expect(run).toEqual({
      result: null,
      problem: 'the browser did not finish within its time and was stopped',
      killed: true
    })
    expect(Date.now() - t0).toBeLessThan(10_000)
  })

  it('refuses a malformed job in the child', () => {
    expect(parseJob('not json')).toBeNull()
    expect(parseJob(JSON.stringify({ ...job(), max_seconds: 999 }))).toBeNull()
    expect(parseJob(JSON.stringify({ ...job(), steps: [{ kind: 'evaluate' }] }))).toBeNull()
    const ok = parseJob(
      JSON.stringify({ ...job(), key: 'not-a-key', sandbox: 'maybe', read_only: 'x' })
    )
    expect(ok?.key).toBeNull()
    // Anything odd fails closed: the sandbox required, the browser read-only.
    expect(ok?.sandbox).toBe('require')
    expect(ok?.read_only).toBe(true)
  })
})

describe('journey child: the answer is checked', () => {
  it('keeps fixed shapes, clips texts and accepts only JPEG pictures', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1]).toString('base64')
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')
    const steps1 = job().steps.slice(0, 1)
    const r = parseChildResult(
      {
        outcome: {
          status: 'failed',
          steps: [
            {
              id: 'evil',
              kind: '<script>',
              words: 'x'.repeat(1000),
              ok: false,
              judged: true,
              ms: 12.6,
              reason: 'r\u0007\nmore',
              shot: 1
            },
            { id: 'b', kind: 'goto', words: 'w', ok: true, shot: 9 }
          ],
          ms: 99,
          blocked_hosts: Array.from({ length: 20 }, (_, i) => `h${i}`),
          failed_step: 7,
          reason: 'y'.repeat(5000)
        },
        shots: [jpeg, png],
        sandbox: 'on',
        code: 'SOMETHING_ELSE'
      },
      steps1
    )
    expect(r?.outcome.steps).toHaveLength(1)
    // id, kind and words are the Hub's own, never the child's.
    expect(r?.outcome.steps[0]).toMatchObject({
      id: steps1[0].id,
      kind: 'goto',
      words: 'Go to /'
    })
    expect(r?.outcome.steps[0].reason).toBe('r  more')
    expect(r?.outcome.failed_step).toBeNull()
    expect(r?.code).toBeNull()
    expect(r?.outcome.steps[0].ms).toBe(13)
    expect(r?.outcome.steps[0].shot).toBe(1)
    expect(r?.shots).toEqual([jpeg, ''])
    expect(r?.outcome.blocked_hosts).toHaveLength(10)
    expect(r?.outcome.reason).toHaveLength(1000)
    expect(parseChildResult({ outcome: { status: 'owned' } }, job().steps)).toBeNull()
    expect(parseChildResult(null, job().steps)).toBeNull()
  })
})

describe('journey child: Chromium sandbox', () => {
  it('chooses the sandbox where the platform can give it', () => {
    expect(sandboxChoice({ uid: 0, platform: 'linux' })).toBe('off')
    expect(sandboxChoice({ uid: 1000, platform: 'darwin' })).toBe('try')
    expect(sandboxChoice({ uid: 1000, platform: 'linux', read: () => null })).toBe('try')
    expect(
      sandboxChoice({
        uid: 1000,
        platform: 'linux',
        read: (p) => (p.endsWith('unprivileged_userns_clone') ? '0' : '1')
      })
    ).toBe('off')
    expect(
      sandboxChoice({
        uid: 1000,
        platform: 'linux',
        read: (p) => (p.endsWith('max_user_namespaces') ? '0' : null)
      })
    ).toBe('off')
  })

  it('passes --no-sandbox only when told to', () => {
    const o = new URL('https://staging.example.com')
    expect(chromiumArgs(o, null, true)).not.toContain('--no-sandbox')
    expect(chromiumArgs(o, null, true)).not.toContain('--disable-setuid-sandbox')
    expect(chromiumArgs(o, null, false)).toContain('--no-sandbox')
  })

  it('requires the sandbox unless the operator opted in (HUB_JOURNEYS_UNSANDBOXED=on)', () => {
    expect(sandboxMode('try', false)).toBe('require')
    expect(sandboxMode('off', false)).toBeNull()
    expect(sandboxMode('try', true)).toBe('fallback')
    expect(sandboxMode('off', true)).toBe('off')
    expect(unsandboxedAllowed({})).toBe(false)
    expect(unsandboxedAllowed({ HUB_JOURNEYS_UNSANDBOXED: 'on' })).toBe(true)
    expect(unsandboxedAllowed({ HUB_JOURNEYS_UNSANDBOXED: '1' })).toBe(false)
  })

  it('a root Hub starts the child as nobody; an unprivileged Hub cannot switch user', async () => {
    expect(childUid(0)).toBe(65534)
    expect(childUid(1000)).toBeNull()
    const seen: { opts: SpawnOptions | null } = { opts: null }
    const fakeSpawn = (_c: string, _a: string[], opts: SpawnOptions) => {
      seen.opts = opts
      const child = new EventEmitter() as ChildProcess
      const input = new PassThrough()
      input.on('finish', () => setImmediate(() => child.emit('close', 0)))
      Object.assign(child, { stdin: input, stdout: new PassThrough() })
      return child
    }
    await runJourneyIsolated(job(), {
      spawn: fakeSpawn,
      command: { cmd: 'x', args: [] },
      uid: 65534
    })
    expect(seen.opts?.uid).toBe(65534)
    expect(seen.opts?.gid).toBe(65534)
    await runJourneyIsolated(job(), {
      spawn: fakeSpawn,
      command: { cmd: 'x', args: [] },
      uid: null
    })
    expect(seen.opts?.uid).toBeUndefined()
  })

  it('fails closed: a sandbox that does not start ends the run, never --no-sandbox', async () => {
    const seen = { bearer: null as string | null }
    const calls: boolean[] = []
    const out = await runChildJob(job({ sandbox: 'require' }), async (o) => {
      calls.push(o.sandbox)
      if (o.sandbox) throw new JourneyStepError('crashed')
      return fakeBrowser(seen)
    })
    expect(calls).toEqual([true])
    expect(out.code).toBe(SANDBOX_UNAVAILABLE)
    expect(out.outcome.status).toBe('unverified')
    expect(out.outcome.reason).toMatch(/HUB_JOURNEYS_UNSANDBOXED=on/)
    expect(seen.bearer).toBeNull()
  })

  it('runs sandboxed when it starts, falls back inside the child only with the opt-in, and reports which', async () => {
    const seen = { bearer: null as string | null }
    const calls: boolean[] = []
    const lines: Array<Record<string, unknown>> = []
    const ok = await runChildJob(
      job(),
      async (o) => {
        calls.push(o.sandbox)
        return fakeBrowser(seen)
      },
      (l) => lines.push(l)
    )
    expect(calls).toEqual([true])
    expect(ok.sandbox).toBe('on')
    expect(ok.outcome.status).toBe('passed')
    expect(seen.bearer).toBe(KEY)
    expect(lines).toEqual([{ browser_pid: 4242 }])
    expect(ok.shots).toHaveLength(1)

    const fallback: boolean[] = []
    const out = await runChildJob(job({ sandbox: 'fallback' }), async (o) => {
      fallback.push(o.sandbox)
      if (o.sandbox) throw new JourneyStepError('crashed')
      return fakeBrowser(seen)
    })
    expect(fallback).toEqual([true, false])
    expect(out.sandbox).toBe('off')

    const never: boolean[] = []
    await runChildJob(job({ sandbox: 'off' }), async (o) => {
      never.push(o.sandbox)
      return fakeBrowser(seen)
    })
    expect(never).toEqual([false])
  })

  it('a sign-in without a key fails that step as not judged', async () => {
    const seen = { bearer: null as string | null }
    const out = await runChildJob(
      job({ key: null, key_error: 'the app refused the Hub’s link token' }),
      async () => fakeBrowser(seen)
    )
    expect(out.outcome.status).toBe('unverified')
    expect(out.outcome.steps[1].reason).toBe('the app refused the Hub’s link token')
    expect(seen.bearer).toBeNull()
  })
})

describe('journey child: the parent passes no secret', () => {
  it('the spawn never inherits process.env', async () => {
    Object.assign(process.env, SECRET_ENV)
    const spy = vi.fn((_c: string, _a: string[], opts: SpawnOptions) => {
      const child = new EventEmitter() as ChildProcess
      const input = new PassThrough()
      input.on('finish', () => setImmediate(() => child.emit('close', 0)))
      Object.assign(child, { stdin: input, stdout: new PassThrough() })
      expect(opts.env).not.toBe(process.env)
      expect(Object.keys(opts.env ?? {})).not.toContain('ENCRYPTION_KEY')
      return child
    })
    const run = await runJourneyIsolated(job(), { spawn: spy, command: { cmd: 'x', args: [] } })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(run.problem).toBe('the journey runner gave no answer')
  })
})

describe('journey child: Chromium’s SUID sandbox helper (the full image)', () => {
  const st = (uid: number, mode: number, file = true) => ({ uid, mode, isFile: () => file })

  it('picks the helper only when it is a root-owned setuid executable at the fixed path', () => {
    expect(SUID_SANDBOX_PATH).toBe('/usr/local/lib/nivaro/chrome-sandbox')
    const seen: string[] = []
    const at = (s: ReturnType<typeof st> | null) => (p: string) => {
      seen.push(p)
      return s
    }
    expect(suidSandboxHelper({ stat: at(st(0, 0o104755)) })).toBe(SUID_SANDBOX_PATH)
    expect(seen).toEqual([SUID_SANDBOX_PATH])
    expect(suidSandboxHelper({ stat: at(st(1000, 0o104755)) })).toBeNull()
    expect(suidSandboxHelper({ stat: at(st(0, 0o100755)) })).toBeNull()
    expect(suidSandboxHelper({ stat: at(st(0, 0o104750)) })).toBeNull()
    expect(suidSandboxHelper({ stat: at(st(0, 0o104755, false)) })).toBeNull()
    expect(suidSandboxHelper({ stat: at(null) })).toBeNull()
  })

  it('a real file the Hub user owns is never taken for the helper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'journey-suid-'))
    const f = join(dir, 'chrome-sandbox')
    writeFileSync(f, '#!/bin/sh\n')
    chmodSync(f, 0o4755)
    try {
      // Not root-owned (this test does not run as root): refused, through the real stat.
      expect(suidSandboxHelper({ path: f })).toBe(process.getuid?.() === 0 ? f : null)
      expect(suidSandboxHelper({ path: join(dir, 'missing') })).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('uses the helper under a seccomp filter or without user namespaces, never as root', () => {
    const linux =
      (status: string, userns = '1') =>
      (p: string) =>
        p === '/proc/self/status'
          ? status
          : p.endsWith('unprivileged_userns_clone') || p.endsWith('max_user_namespaces')
            ? userns
            : null
    const docker = 'Name:\tnode\nSeccomp:\t2\nSeccomp_filters:\t1'
    const bare = 'Name:\tnode\nSeccomp:\t0'
    const helper = SUID_SANDBOX_PATH
    // Docker's default seccomp: user namespaces are blocked even where the sysctl says yes.
    expect(sandboxPlan({ uid: 1000, platform: 'linux', read: linux(docker), helper })).toBe('suid')
    expect(sandboxPlan({ uid: 1000, platform: 'linux', read: linux(bare, '0'), helper })).toBe(
      'suid'
    )
    expect(sandboxPlan({ uid: 1000, platform: 'linux', read: linux(bare), helper })).toBe(
      'namespace'
    )
    // No helper: the namespace sandbox when namespaces are on (a start under seccomp then fails
    // closed: JOURNEY_SANDBOX_UNAVAILABLE), none when they are off.
    expect(sandboxPlan({ uid: 1000, platform: 'linux', read: linux(docker), helper: null })).toBe(
      'namespace'
    )
    expect(
      sandboxPlan({ uid: 1000, platform: 'linux', read: linux(bare, '0'), helper: null })
    ).toBeNull()
    expect(sandboxPlan({ uid: 0, platform: 'linux', read: linux(docker), helper })).toBeNull()
    expect(sandboxPlan({ uid: 501, platform: 'darwin', helper: null })).toBe('namespace')
  })

  it('points only the journey child at the helper', async () => {
    expect(childEnv()).not.toHaveProperty('CHROME_DEVEL_SANDBOX')
    expect(childEnv(SUID_SANDBOX_PATH).CHROME_DEVEL_SANDBOX).toBe(SUID_SANDBOX_PATH)
    const envs: Array<Record<string, string> | undefined> = []
    const fakeSpawn = (_c: string, _a: string[], opts: SpawnOptions) => {
      envs.push(opts.env as Record<string, string> | undefined)
      const child = new EventEmitter() as ChildProcess
      const input = new PassThrough()
      input.on('finish', () => setImmediate(() => child.emit('close', 0)))
      Object.assign(child, { stdin: input, stdout: new PassThrough() })
      return child
    }
    const cmd = { cmd: 'x', args: [] }
    await runJourneyIsolated(job({ sandbox_kind: 'suid', sandbox_helper: SUID_SANDBOX_PATH }), {
      spawn: fakeSpawn,
      command: cmd,
      uid: null
    })
    await runJourneyIsolated(job({ sandbox_kind: 'namespace', sandbox_helper: null }), {
      spawn: fakeSpawn,
      command: cmd,
      uid: null
    })
    expect(envs[0]?.CHROME_DEVEL_SANDBOX).toBe(SUID_SANDBOX_PATH)
    expect(envs[1]).not.toHaveProperty('CHROME_DEVEL_SANDBOX')
  })

  it('records suid-sandbox when the sandboxed start ran through the helper', async () => {
    const seen = { bearer: null as string | null }
    const out = await runChildJob(
      job({ sandbox_kind: 'suid', sandbox_helper: SUID_SANDBOX_PATH }),
      async (o) => (o.sandbox ? fakeBrowser(seen) : null)
    )
    expect(out.sandbox).toBe('suid-sandbox')
    expect(parseChildResult({ ...out, outcome: out.outcome }, job().steps)?.sandbox).toBe(
      'suid-sandbox'
    )
  })
})
