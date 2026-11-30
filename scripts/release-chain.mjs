#!/usr/bin/env node
/**
 * release-chain — the whole release, in the order it has to happen.
 *
 * A release here is a graph, not a list:
 *
 *   sdk published ──► react published ──► frontends can pin it
 *   sdk published ──► mcp published (pins the sdk version)
 *   app tagged ──► image built ─────────► deployments can pull it
 *   (a migration in the release makes that last edge non-negotiable)
 *
 * Getting it wrong is quiet until it is not. A frontend pinned to a package
 * version npm has not finished publishing fails its CI on a stale lockfile. A
 * deployment pushed before its image exists pulls the OLD image, which then
 * meets a migration ledger it has never heard of and takes the API down. Both
 * have happened, each time because the order lived in somebody's head.
 *
 *   node scripts/release-chain.mjs                 print the plan, touch nothing
 *   node scripts/release-chain.mjs --go            run it
 *   node scripts/release-chain.mjs --go --from downstream    resume at a stage
 *   … --bump minor          default patch
 *   … --with-sdk / --with-react / --with-mcp / --no-react   override change detection
 *   … --skip-verify         stop after the pushes
 *   … --skip-tests          skip the unit-suite gate in preflight (emergency only)
 *   … --checks-only         run the preflight checks (typecheck, traps, tests) and
 *                           remember the content they passed on, then stop — a
 *                           release of the same content later skips them
 *   … --recheck             run typecheck + tests even if this exact content passed
 *   … --serial-tests        one suite at a time (default: api beside the rest)
 *   … --through production  once staging passed its gate, promote the same version to
 *                           production (scripts/promote-production.mjs --go, with the
 *                           Environments registry's GitLab token) — a hotfix in one run
 *
 * Stages, in order: preflight → release → publish → artifacts → frontends →
 * deployments → verify. Each stage checks the thing the next one depends on
 * instead of trusting that the previous command exited 0.
 *
 * The default is the plan. Pushing is how things get deployed, so nothing is
 * pushed without --go.
 *
 * Downstream repositories are deployment-specific and live in
 * `release-chain.config.json` (gitignored) — see release-chain.config.example.json.
 * Without a config the chain stops after `artifacts`.
 *
 * An API verify entry (a URL ending /api/version) also runs the post-deploy
 * gate (scripts/release-gate.mjs, #1045): /api/ready, /api/preflight, the
 * strict smoke check and the readiness score against a snapshot taken just
 * before the deployments were pushed. The admin checks need a gate token:
 * `"gate": { "token_env": "NAME" }` on the entry names an environment
 * variable; the Release card hands the token its Environments component holds
 * (RELEASE_GATE_TOKENS). `"gate": false` turns the gate off for an entry.
 *
 * It always ends with a `### DONE` or `### FAILED at <stage>` line, because it
 * is usually run under nohup and a log that simply stops says nothing.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  contentKey,
  passedBefore,
  readPasses,
  recordPass,
  runOutcome,
  testLanes,
  writePasses
} from './release-chain-lib.mjs'
import { apiBase, curlRequest, READINESS_PATH, readinessSnapshot, runGate } from './release-gate.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (n) => argv.includes(`--${n}`)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : d
}
const GO = flag('go')
const BUMP = opt('bump', 'patch')
const FROM = opt('from', null)
const EVENTS = flag('events')
/** One machine-readable line per stage boundary — only with --events. */
const emit = (stage, status, detail) => {
  if (!EVENTS) return
  const e = { stage, status, at: new Date().toISOString() }
  if (detail) e.detail = String(detail).slice(0, 500)
  console.log(`@@event ${JSON.stringify(e)}`)
}
// The API deploys (and passes its gate) BEFORE the frontends are pushed: a portal whose
// deploy gate runs while the API is still settling rolled itself back on 2026-10-30.
const STAGES = ['preflight', 'release', 'publish', 'artifacts', 'deployments', 'frontends', 'verify']

const expand = (p) => resolve(p.startsWith('~') ? p.replace(/^~/, homedir()) : p)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (msg) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${msg}`)

/** The stage running right now — read by progress events and the failure line. */
let currentStage = 'preflight'

class StageError extends Error {}

/** Run a command; throw with its output when it fails. */
function sh(cmd, args, { cwd = ROOT, quiet = false, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  if (!quiet && out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)
  if (res.status !== 0 && !allowFail) {
    // Never swallow this: a build silenced with >/dev/null once killed the
    // chain with no trace of why.
    if (quiet && out.trim()) process.stdout.write(out)
    throw new StageError(`\`${cmd} ${args.join(' ')}\` exited ${res.status}`)
  }
  // `out` folds stderr in for humans; compare machine answers against `stdout`
  // only — a child that inherits NODE_TLS_REJECT_UNAUTHORIZED=0 (the dev API's
  // env, when the admin card runs this) prints a TLS warning on stderr with
  // every npm call, and `out === version` was false for a version npm had.
  return { ok: res.status === 0, out: out.trim(), stdout: (res.stdout ?? '').trim() }
}

/** sh, but concurrent — for the waits and checks that can overlap. Same
 *  output rules, same StageError on a non-zero exit. */
function shAsync(cmd, args, { cwd = ROOT, quiet = false, allowFail = false, env = undefined } = {}) {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => {
      stdout += d
    })
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', (err) => done({ status: 1, stdout, stderr: `${stderr}${err.message}` }))
    child.on('close', (status) => done({ status: status ?? 1, stdout, stderr }))
  }).then((res) => {
    const out = `${res.stdout}${res.stderr}`
    if (!quiet && out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)
    if (res.status !== 0 && !allowFail) {
      if (quiet && out.trim()) process.stdout.write(out)
      throw new StageError(`\`${cmd} ${args.join(' ')}\` exited ${res.status}`)
    }
    return { ok: res.status === 0, out: out.trim(), stdout: res.stdout.trim() }
  })
}

/**
 * The same unit suites CI runs (.github/workflows/ci.yml), on this tree, BEFORE anything is tagged,
 * published or built — a test a merged change broke used to surface only as a red CI email after
 * the release was already out (three in one day, 2026-11-19). A failure stops the release with the
 * failing files named, one suite at a time. `--skip-tests` bypasses it (an emergency fix; says so in
 * the log).
 */
const SKIP_TESTS = flag('skip-tests')
const CHECKS_ONLY = flag('checks-only')
const RECHECK = flag('recheck')
const SERIAL_TESTS = flag('serial-tests')
const THROUGH = opt('through', null)
if (THROUGH !== null && THROUGH !== 'production') {
  console.log(`\n### FAILED before starting: --through takes "production" (got ${THROUGH})\n`)
  process.exit(1)
}
/**
 * Side by side (api in its own lane beside the jsdom suites, see testLanes), each lane gets about
 * half the cores: two suites each asking for every core starve one another into timeouts.
 */
const WORKERS = SERIAL_TESTS ? [] : ['--maxWorkers=50%']
const TEST_SUITES = [
  // one retry: a real failure fails twice; a timing flake under a busy laptop does not
  { name: 'api', cwd: 'api', cmd: 'npx', args: ['vitest', 'run', '--retry=1', ...WORKERS] },
  { name: 'admin', cwd: 'admin', cmd: 'npx', args: ['vitest', 'run', '--retry=1', ...WORKERS] },
  {
    name: 'packages/shared',
    cwd: 'packages/shared',
    cmd: 'npx',
    args: [
      'vitest',
      'run',
      '--retry=2',
      ...WORKERS,
      '--exclude',
      'src/components/CollectionBrowserView.totals-views.test.tsx'
    ]
  },
  { name: 'packages/react', cwd: '.', cmd: 'pnpm', args: ['--filter', '@nivaro/react', 'test'] },
  { name: 'packages/extension-kit', cwd: '.', cmd: 'pnpm', args: ['--filter', '@nivaro/extension-kit', 'test'] },
  { name: 'packages/mcp', cwd: '.', cmd: 'pnpm', args: ['--filter', '@nivaro/mcp', 'test'] },
  { name: 'packages/sdk', cwd: '.', cmd: 'pnpm', args: ['--filter', '@nivaro/sdk', 'test'] }
]

/** "FAIL  src/x.test.ts > …" lines out of a vitest run, one per file. */
export function failingTestFiles(out) {
  const files = new Set()
  for (const line of String(out).replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const m = /^\s*FAIL\s+(\S+\.test\.[cm]?[jt]sx?)/.exec(line)
    if (m) files.add(m[1])
  }
  return [...files]
}

async function runTestGate() {
  if (SKIP_TESTS) {
    log('tests SKIPPED (--skip-tests) — CI will be the first to run them')
    return
  }
  // CI tests against BUILT packages (the sdk/mcp tests import ../dist): build the ones that are
  // safe to build under a running dev server first — never packages/react (vite would rewrite the
  // dist Rob's watch serves; its tests read src). A stale dist failed the sdk suite locally once.
  for (const pkg of ['@nivaro/sdk', '@nivaro/mcp']) {
    log(`build ${pkg} (for its tests)`)
    await shAsync('pnpm', ['--filter', pkg, 'build'], { cwd: ROOT, quiet: true }).catch((err) => {
      throw new StageError(`build ${pkg}: ${err.message}`)
    })
  }
  // Two lanes (testLanes): api — node, the longest — beside the jsdom suites, which run one at a
  // time in their lane: two jsdom suites side by side time out slow component tests (25 false
  // failures in one try) — a gate that cries wolf gets skipped. --serial-tests = one lane.
  const one = async (s) => {
    const t = Date.now()
    log(`tests ${s.name}`)
    const res = await shAsync(s.cmd, s.args, { cwd: resolve(ROOT, s.cwd), quiet: true, allowFail: true })
    const secs = Math.round((Date.now() - t) / 1000)
    if (res.ok) {
      log(`tests ${s.name} passed (${secs} s)`)
      return null
    }
    const files = failingTestFiles(res.out)
    return `${s.name}: ${files.length ? files.join(', ') : 'failed (see the log above)'}`
  }
  const lanes = testLanes(TEST_SUITES, { serial: SERIAL_TESTS })
  const started = Date.now()
  const laneResults = await Promise.all(
    lanes.map(async (lane) => {
      const out = []
      for (const s of lane) out.push(await one(s))
      return out
    })
  )
  log(`tests: ${lanes.length} lane(s), ${Math.round((Date.now() - started) / 1000)} s`)
  const failed = laneResults.flat().filter(Boolean)
  if (failed.length) {
    throw new StageError(
      `tests failed — fix before releasing (CI would fail the same way):\n    ${failed.join('\n    ')}`
    )
  }
}

const git = (args, o) => sh('git', args, { quiet: true, ...o }).out
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const version = (rel) => readJson(resolve(ROOT, rel)).version

function loadConfig() {
  const path = resolve(ROOT, 'release-chain.config.json')
  if (!existsSync(path)) return { path: null, mirror: null, image: null, frontends: [], deployments: [], verify: [] }
  const c = readJson(path)
  return {
    path,
    mirror: c.mirror ?? null,
    workflowsRepo: c.workflows_repo ?? null,
    image: c.image ?? null,
    frontends: c.frontends ?? [],
    deployments: c.deployments ?? [],
    verify: c.verify ?? []
  }
}

/** What moved since the last app tag decides which packages need releasing. */
function detectChanges() {
  const last = git(['describe', '--tags', '--abbrev=0', '--match', 'v*'])
  const files = git(['diff', '--name-only', `${last}..HEAD`]).split('\n').filter(Boolean)
  const dirty = git(['status', '--porcelain', '--untracked-files=no']).split('\n').filter(Boolean)
  // A package is "changed" since ITS last release tag, not since the app's:
  // the chain's own `chore: release @nivaro/react@x` commit lands after the
  // v-tag, so measured from there every release re-published react (and
  // re-pinned every frontend) for a version-only bump. The bump commit
  // itself never counts.
  const since = (pattern) => {
    const tag = sh('git', ['describe', '--tags', '--abbrev=0', '--match', pattern], { quiet: true, allowFail: true }).stdout
    return git(['diff', '--name-only', `${tag || last}..HEAD`]).split('\n').filter(Boolean)
  }
  // Neither the bump commit nor the sdk README (regenerated by sync-docs on
  // EVERY app release) is a change worth a publish.
  const changedUnder = (list, re, ignore) => list.some((f) => re.test(f) && !ignore.includes(f))
  const hasTag = (pattern) => git(['tag', '--list', pattern]).split('\n').filter(Boolean).length > 0
  return {
    last,
    commits: Number(git(['rev-list', '--count', `${last}..HEAD`])),
    files: files.length,
    dirty,
    sdk: changedUnder(since('@sdk-*'), /^packages\/sdk\//, ['packages/sdk/package.json', 'packages/sdk/README.md']),
    // The extension kit is what a mounted extension built elsewhere compiles
    // against — it has to be on npm before that build can follow a core change.
    kit: changedUnder(since('@kit-*'), /^packages\/extension-kit\//, ['packages/extension-kit/package.json']),
    react: changedUnder(since('@react-*'), /^packages\/(react|shared)\//, ['packages/react/package.json']),
    // The MCP server (npm @nivaro/mcp). Never released yet → release it: measured from
    // the app's tag it would look unchanged, and the first publish would never happen.
    mcp: hasTag('@mcp-*')
      ? changedUnder(since('@mcp-*'), /^packages\/mcp\//, ['packages/mcp/package.json'])
      : existsSync(resolve(ROOT, 'packages/mcp/package.json')),
    migrations: files.filter((f) => /^api\/src\/db\/migrations\/\d+_/.test(f)),
    // HEAD already IS a release commit: a previous run got as far as tagging
    // and died. Re-running `release` would mint a version nothing publishes.
    headTag: sh('git', ['describe', '--exact-match', '--tags', '--match', 'v*', 'HEAD'], {
      quiet: true,
      allowFail: true
    }).stdout,
    released: releasedByHead()
  }
}

/**
 * The packages the newest release published. A resume past `release`
 * (`--from artifacts`) measures changes from that release's own tag, finds
 * none, and would skip npm and the frontend pins: on 2026-10-01 a resumed chain
 * deployed 0.2.9 with efp-new still on the previous react. A package tag
 * reachable from the newest app tag but not from the one before it was minted
 * by that release. The newest tag, not HEAD: a commit made after the release
 * (a fix to this very script, that day) must not hide it.
 */
function releasedByHead() {
  const none = { kit: false, sdk: false, react: false, mcp: false }
  const head = sh('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD'], { quiet: true, allowFail: true }).stdout
  if (!head) return none
  const prev = sh('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*', `${head}^`], { quiet: true, allowFail: true }).stdout
  if (!prev) return none
  const minted = (pattern) =>
    git(['tag', '--list', pattern, '--merged', head, '--no-merged', prev]).split('\n').filter(Boolean).length > 0
  return {
    kit: minted('@kit-*'),
    sdk: minted('@sdk-*'),
    react: minted('@react-*'),
    mcp: minted('@mcp-*')
  }
}

function plan(cfg, ch) {
  // Resuming past `release`: HEAD is the release commit, so "changed since the
  // tag" is empty — what this release published comes from its tags instead.
  const resumed = FROM !== null && STAGES.indexOf(FROM) > STAGES.indexOf('release')
  const wantKit = flag('with-kit') || ch.kit || (resumed && ch.released.kit)
  const wantSdk = flag('with-sdk') || ch.sdk || (resumed && ch.released.sdk)
  const wantReact = !flag('no-react') && (flag('with-react') || ch.react || wantSdk || (resumed && ch.released.react))
  const wantMcp = flag('with-mcp') || ch.mcp || (resumed && ch.released.mcp)
  const lines = []
  const add = (stage, text) => lines.push({ stage, text })

  add('preflight', 'on main · `gh` signed in · lint:traps clean · api, admin and shared typecheck (an untracked probe under api/src breaks the image build)')
  add('preflight', SKIP_TESTS ? 'tests SKIPPED (--skip-tests)' : 'the unit suites CI runs — api, admin, shared, react, extension-kit, mcp, sdk — must pass before anything is tagged')
  if (ch.headTag.startsWith('v')) add('release', `HEAD is already tagged ${ch.headTag} — reuse it, mint nothing`)
  else {
    if (wantKit) add('release', `pnpm kit:release ${BUMP}   (packages/extension-kit changed — extensions built outside the monorepo compile against the npm package)`)
    if (wantSdk) add('release', `pnpm sdk:release ${BUMP}   (packages/sdk changed — it must publish BEFORE react imports from it)`)
    if (wantMcp) add('release', `pnpm mcp:release ${BUMP}   (packages/mcp changed — after the sdk, whose version its publish pins)`)
    if (wantReact) add('release', `pnpm react:release ${BUMP}   (packages/shared or packages/react changed — before the app tag, so the image reports the version the frontend pins)`)
    add('release', `pnpm release ${BUMP}`)
  }
  add('publish', cfg.mirror ? `push origin, then the public mirror ${cfg.mirror} — the mirror is what builds` : 'push origin (no mirror configured)')
  add('artifacts', `wait for the image${wantKit ? ', @nivaro/extension-kit' : ''}${wantSdk ? ', @nivaro/sdk' : ''}${wantMcp ? ', @nivaro/mcp' : ''}${wantReact ? ', @nivaro/react' : ''} — and then CHECK they exist, by asking the registry`)
  if (ch.migrations.length > 0) {
    add('artifacts', `${ch.migrations.length} migration(s) ship in this release → no deployment is pushed until the image tag is confirmed`)
  }
  for (const d of cfg.deployments) {
    add('deployments', `${d.name}: ${(d.prepare ?? []).join(' && ') || 'no prepare step'}, commit (empty if nothing changed), push`)
  }
  for (const v of cfg.verify) {
    if (v.expect?.startsWith('frontend:')) continue
    add('deployments', `${v.name}: poll ${v.url} until it reports the new version for 15 s — before any frontend is pushed`)
  }
  for (const { v, base } of gateTargets(cfg)) {
    const authed = !!gateToken(v, base)
    add(
      'deployments',
      authed
        ? `${v.name}: then the gate — /api/ready, /api/preflight, strict smoke check, readiness score no lower than before the push`
        : `${v.name}: then /api/ready only — no gate token, so preflight, smoke and readiness are NOT checked`
    )
  }
  for (const f of cfg.frontends) {
    if (!wantReact && !wantSdk) add('frontends', `${f.name}: nothing to pin — skipped`)
    else add('frontends', `${f.name}: pin the new package version(s), install until the LOCKFILE carries them, build locally, commit, push — after the API passed its gate`)
  }
  for (const v of cfg.verify) {
    const fe = v.expect?.startsWith('frontend:') ? v.expect.slice('frontend:'.length) : null
    if (fe) add('verify', `${v.name}: poll ${v.url} until it reports the pushed ${fe} commit for 150 s (past the portal's own deploy gate, so a rollback there fails the release)`)
  }
  if (!cfg.path) add('frontends', 'no release-chain.config.json — the chain stops after artifacts')
  if (THROUGH === 'production') {
    add(
      'verify',
      'then production: scripts/promote-production.mjs --version <this release> --go — plan check, push (the point of no return), API deploy (canary + migrations + gated roll), portal, public URLs'
    )
  }
  return { lines, wantSdk, wantReact, wantKit, wantMcp }
}

/** `stage` is passed, not read from currentStage: the image wait runs in the
 *  background while a later stage is the current one. */
async function waitForWorkflow(stage, repo, workflow, tag, accept) {
  // The run for THIS tag, asked for every 3 s — not a fixed 25 s sleep and then
  // the workflow's newest run, which is the previous release's run whenever
  // GitHub is slow to create this one. A run usually exists within seconds.
  let id = ''
  for (let i = 0; i < 100 && !id; i++) {
    if (i) await sleep(3_000)
    const res = sh('gh', ['run', 'list', '-R', repo, '--workflow', workflow, '-L', '20', '--json', 'databaseId,headBranch'], {
      quiet: true,
      allowFail: true
    })
    if (!res.ok) continue
    try {
      id = String(JSON.parse(res.stdout).find((r) => r.headBranch === tag)?.databaseId ?? '')
    } catch {
      id = ''
    }
  }
  if (!id) throw new StageError(`no ${workflow} run for ${tag} after 5 minutes — did the tag reach ${repo}?`)
  log(`watching ${workflow} run ${id}`)
  emit(stage, 'progress', `watching ${workflow} run ${id}`)
  // `gh run watch` can give up early — non-zero within a second while the run is still building
  // (0.3.225, 2026-11-30). Its exit code is only a hint: the run's own status decides, and while
  // that still reads running the watch starts again (up to 90 minutes).
  const deadline = Date.now() + 90 * 60_000
  let outcome = 'unknown'
  for (;;) {
    const res = await shAsync('gh', ['run', 'watch', '-R', repo, id, '--exit-status'], { quiet: true, allowFail: true })
    if (res.ok) return
    const view = sh('gh', ['run', 'view', '-R', repo, id, '--json', 'status,conclusion'], { quiet: true, allowFail: true })
    outcome = view.ok ? runOutcome(view.stdout) : 'unknown'
    if (outcome === 'success') return
    if (outcome === 'failed' || Date.now() > deadline) break
    log(`${workflow} run ${id} is still ${outcome} — the watch ended early; watching again`)
    await sleep(10_000)
  }
  // A registry can accept the package and still fail the run ("cannot publish
  // over previously staged version"). The artifact is the truth, not the run.
  if (accept && (await accept())) {
    log(`${workflow} reported failure but the artifact exists — continuing`)
    return
  }
  throw new StageError(`${workflow} failed (run ${id})`)
}

const npmHas = (pkg, v) => sh('npm', ['view', `${pkg}@${v}`, 'version'], { quiet: true, allowFail: true }).stdout === v

async function imageExists(image, tag) {
  const [ns, name] = image.split('/')
  // A registry request that never answers must not hold the chain: one
  // stalled connection to Docker Hub wedged a run for good on 2026-09-28
  // (no child process, one ESTABLISHED socket, nothing in the log). A
  // timed-out request reads as "not there yet" and `until` asks again.
  const res = await fetch(`https://hub.docker.com/v2/repositories/${ns}/${name}/tags/${tag}`, {
    signal: AbortSignal.timeout(15_000)
  }).catch(() => null)
  return res?.status === 200
}

async function until(what, fn, { tries = 30, every = 20_000, stage = null } = {}) {
  for (let i = 1; i <= tries; i++) {
    if (await fn()) return
    log(`${what} — not yet (${i}/${tries})`)
    emit(stage ?? currentStage, 'progress', `${what} — not yet (${i}/${tries})`)
    await sleep(every)
  }
  throw new StageError(`${what} never became true`)
}

// ── Post-deploy gate (#1045) ────────────────────────────────────────────────
/** Verify entries the gate runs on: an API URL, and not switched off. */
const gateTargets = (cfg) =>
  cfg.verify
    .filter((v) => v.gate !== false && !v.expect && apiBase(v.url))
    .map((v) => ({ v, base: apiBase(v.url) }))

/** The entry's gate token: its named env var, else the card's per-base map. */
function gateToken(v, base) {
  const envName = v.gate && typeof v.gate === 'object' ? v.gate.token_env : null
  if (envName && process.env[envName]) return process.env[envName]
  try {
    const map = JSON.parse(process.env.RELEASE_GATE_TOKENS || '{}')
    return typeof map[base] === 'string' && map[base] ? map[base] : null
  } catch {
    return null
  }
}

/** The contents typecheck + tests passed on (release-chain-lib contentKey → steps). */
const CHECKS_PASSED = resolve(ROOT, '.release-runs', 'checks-passed.json')

/** Where the pre-deploy readiness snapshot lives, so a resume can use it. */
const GATE_BEFORE = resolve(ROOT, '.release-runs', 'gate-before.json')
const readGateBefore = () => {
  try {
    return JSON.parse(readFileSync(GATE_BEFORE, 'utf8'))
  } catch {
    return {}
  }
}

/** Snapshot each gated API's readiness before the pushes land. */
async function snapshotReadiness(cfg, V) {
  const all = readGateBefore()
  for (const { v, base } of gateTargets(cfg)) {
    const token = gateToken(v, base)
    if (!token) continue
    const res = await curlRequest(base, token)('GET', READINESS_PATH, { auth: true })
    const snap = res.status === 200 ? readinessSnapshot(res.body) : null
    if (snap) {
      all[base] = { for_version: V, taken_at: new Date().toISOString(), snap }
      log(`${v.name}: readiness before the deploy = ${snap.score ?? 'n/a'}`)
    } else log(`${v.name}: could not read readiness before the deploy (HTTP ${res.status || res.error})`)
  }
  try {
    writeFileSync(GATE_BEFORE, JSON.stringify(all, null, 2))
  } catch {
    /* .release-runs missing on a fresh checkout — the comparison just reads "no snapshot" */
  }
}

/**
 * A chain started from a terminal gets no RELEASE_GATE_TOKENS from the Release
 * card, so it reads the same map from the Environments registry itself
 * (scripts/release-gate-tokens.mts → api/src/services/release-gate-tokens.ts).
 * Best-effort and silent about values: no database, no tokens, and the gate
 * falls back to /api/ready as before. A config entry's gate.token_env still wins.
 */
function loadRegistryGateTokens() {
  if (process.env.RELEASE_GATE_TOKENS) return
  const tsx = resolve(ROOT, 'api', 'node_modules', '.bin', 'tsx')
  if (!existsSync(tsx)) return
  const r = spawnSync(tsx, [resolve(ROOT, 'scripts', 'release-gate-tokens.mts')], {
    cwd: resolve(ROOT, 'api'),
    encoding: 'utf8',
    timeout: 30_000
  })
  const line = String(r.stdout ?? '')
    .trim()
    .split('\n')
    .pop()
  try {
    const map = JSON.parse(line || '{}')
    const n = Object.keys(map).length
    if (n > 0) {
      process.env.RELEASE_GATE_TOKENS = JSON.stringify(map)
      console.log(`  gate tokens: ${n} API(s) from the Environments registry`)
    }
  } catch {
    // no usable registry answer — the gate checks /api/ready only and says so
  }
}

async function main() {
  const pushedShas = {}
  loadRegistryGateTokens()
  const cfg = loadConfig()
  const ch = detectChanges()
  const p = plan(cfg, ch)

  console.log(`\nrelease-chain — ${ch.commits} commit(s), ${ch.files} file(s) since ${ch.last}${GO ? '' : '   (plan only — pass --go)'}`)
  console.log(`  packages/sdk ${ch.sdk ? 'CHANGED' : 'unchanged'} · packages/shared|react ${ch.react ? 'CHANGED' : 'unchanged'} · ${ch.migrations.length} migration(s)`)
  for (const m of ch.migrations) console.log(`    ${m}`)
  if (ch.dirty.length > 0) {
    console.log(`  ${ch.dirty.length} tracked file(s) have uncommitted changes — they are NOT in this release:`)
    for (const d of ch.dirty.slice(0, 8)) console.log(`    ${d}`)
  }
  let stage = ''
  for (const l of p.lines) {
    if (l.stage !== stage) console.log(`\n  ${l.stage}`)
    stage = l.stage
    console.log(`    · ${l.text}`)
  }
  console.log('')
  if (EVENTS) {
    console.log(
      `@@plan ${JSON.stringify({
        commits: ch.commits,
        files: ch.files,
        last_tag: ch.last,
        sdk_changed: ch.sdk,
        react_changed: ch.react,
        mcp_changed: ch.mcp,
        migrations: ch.migrations,
        dirty: ch.dirty,
        versions: {
          app: version('package.json'),
          react: version('packages/react/package.json'),
          sdk: version('packages/sdk/package.json'),
          mcp: existsSync(resolve(ROOT, 'packages/mcp/package.json')) ? version('packages/mcp/package.json') : null
        },
        head_tag: ch.headTag.startsWith('v') ? ch.headTag : null,
        frontends: p.wantReact || p.wantSdk ? cfg.frontends.map((f) => f.name) : [],
        deployments: cfg.deployments.map((d) => d.name),
        lines: p.lines
      })}`
    )
  }
  if (!GO && !CHECKS_ONLY) return
  if (!CHECKS_ONLY && ch.commits === 0 && !ch.headTag.startsWith('v')) throw new StageError('nothing to release')

  const startAt = FROM ? STAGES.indexOf(FROM) : 0
  if (startAt < 0) throw new StageError(`--from must be one of ${STAGES.join(', ')}`)
  const runs = (s) => STAGES.indexOf(s) >= startAt
  currentStage = 'preflight'
  try {
    if (runs('preflight')) {
      currentStage = 'preflight'
      emit('preflight', 'start')
      if (git(['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') throw new StageError('not on main')
      sh('gh', ['auth', 'status'], { quiet: true })
      // The bytes the checks run on, as one id (contentKey). The same content passing typecheck +
      // tests earlier (a --checks-only run before the release, or a release that died later)
      // needs no second ten-minute run: same input, same answer.
      const key = contentKey(ROOT)
      const passes = readPasses(CHECKS_PASSED)
      const cached = !RECHECK && !SKIP_TESTS && passedBefore(passes, key, ['typecheck', 'tests'])
      if (cached) {
        const rec = passes[key]
        log(`typecheck + tests already passed on this exact content (${key.slice(0, 12)}, ${rec.at}) — not run again (--recheck runs them)`)
      }
      const remember = (steps) => {
        // Only when nothing changed while the checks ran: what passed is what gets recorded.
        if (!key || contentKey(ROOT) !== key) return
        writePasses(CHECKS_PASSED, recordPass(readPasses(CHECKS_PASSED), key, steps, { head: git(['rev-parse', 'HEAD']) }))
      }
      // admin resolves @nivaro/shared through its BUILT dist (package.json
      // "types"), so shared builds first — `tsc` there emits and typechecks in
      // one pass; a dist older than the shared source fails admin with
      // "no exported member". Then api and admin run at once.
      // api resolves @nivaro/extension-kit the same way (its dist), so a kit
      // whose source gained members fails api the same way unless it builds
      // first.
      const typecheckAll = async () => {
        log('typecheck packages/extension-kit (build)')
        await shAsync('npx', ['tsc'], { cwd: resolve(ROOT, 'packages/extension-kit'), quiet: true }).catch(
          (err) => {
            throw new StageError(`typecheck packages/extension-kit: ${err.message}`)
          }
        )
        log('typecheck packages/shared (build)')
        await shAsync('npx', ['tsc'], { cwd: resolve(ROOT, 'packages/shared'), quiet: true }).catch((err) => {
          throw new StageError(`typecheck packages/shared: ${err.message}`)
        })
        const dirs = ['api', 'admin']
        for (const dir of dirs) log(`typecheck ${dir}`)
        await Promise.all(
          dirs.map((dir) =>
            shAsync('npx', ['tsc', '--noEmit'], {
              cwd: resolve(ROOT, dir),
              quiet: true,
              // the API typecheck needs ~4.3 GB — past Node's default heap (2026-11-19)
              env: { NODE_OPTIONS: '--max-old-space-size=8192' }
            }).catch((err) => {
              throw new StageError(`typecheck ${dir}: ${err.message}`)
            })
          )
        )
      }
      const typecheck = cached ? Promise.resolve() : typecheckAll()
      // Nothing below reads what the api/admin typecheck produces, so it runs
      // beside it instead of after it (~25 s of a ~68 s preflight).
      // Known traps (#727) and T-SQL migrations with no dialect guard (#757):
      // each one has cost a session before, so a finding stops the release.
      const traps = shAsync('node', ['scripts/lint-traps.mjs'], { cwd: ROOT, quiet: true }).then(
        () => log('lint:traps clean'),
        (err) => {
          throw new StageError(`lint:traps found known traps — run pnpm lint:traps (${err.message})`)
        }
      )
      // Report only: which routes the published SDK cannot reach, and which
      // of its commands reach nothing (sdk coverage); fields partners used in
      // the logged window that the schema no longer has, or deprecates
      // (partners check, #608). Neither ever blocks a release.
      const report = (script, label) =>
        shAsync('npx', ['tsx', script, '--summary'], { cwd: resolve(ROOT, 'api'), quiet: true }).then(
          ({ stdout }) =>
            String(stdout)
              .split('\n')
              .filter((l) => l.startsWith(label))
              .pop() ?? `${label}: no summary`,
          (err) => `${label}: not run (${err.message})`
        )
      const reports = Promise.all([
        report('src/scripts/sdk-coverage.ts', 'sdk coverage'),
        report('src/scripts/partners-check.ts', 'partners check')
      ])
      await Promise.all([typecheck, traps])
      if (!cached) remember(['typecheck'])
      for (const line of await reports) log(line)
      if (!cached) {
        await runTestGate()
        if (!SKIP_TESTS) remember(['typecheck', 'tests'])
      }
      emit('preflight', 'ok')
      if (CHECKS_ONLY) {
        console.log(`\n### DONE — checks passed${key ? ` on ${key.slice(0, 12)}` : ''}; a release of this exact content skips them\n`)
        return
      }
    } else emit('preflight', 'skip', `resumed from ${FROM}`)

    if (runs('release') && !ch.headTag.startsWith('v')) {
      currentStage = 'release'
      emit('release', 'start')
      if (p.wantKit) sh('pnpm', ['kit:release', BUMP])
      if (p.wantSdk) sh('pnpm', ['sdk:release', BUMP])
      // After the sdk: the mcp publish rewrites its workspace:* sdk dependency to
      // the sdk version in the tree, which must be the one just released.
      if (p.wantMcp) sh('pnpm', ['mcp:release', BUMP])
      // react BEFORE the app tag: the image is built from that tag and
      // reports the react version its tree holds (/api/version, the
      // Environments "shared code" strip). Tagging the app first left the
      // image one commit behind the pin efp-new gets — 0.1.299 vs 0.1.300
      // on 2026-09-28 with byte-identical shared code.
      if (p.wantReact) sh('pnpm', ['react:release', BUMP])
      sh('pnpm', ['release', BUMP])
      emit('release', 'ok')
    } else if (runs('release')) emit('release', 'skip', `HEAD already tagged ${ch.headTag}`)
    else emit('release', 'skip', `resumed from ${FROM}`)
    const V = version('package.json')
    const RV = version('packages/react/package.json')
    const KV = version('packages/extension-kit/package.json')
    const SV = version('packages/sdk/package.json')
    const MV = existsSync(resolve(ROOT, 'packages/mcp/package.json')) ? version('packages/mcp/package.json') : null
    log(`app ${V} · react ${RV} · sdk ${SV}${MV ? ` · mcp ${MV}` : ''}`)

    if (runs('publish')) {
      currentStage = 'publish'
      emit('publish', 'start')
      sh('git', ['push', 'origin', 'main', '--tags'], { allowFail: true })
      if (cfg.mirror) sh('scripts/publish-github.sh', ['--push', cfg.mirror])
      emit('publish', 'ok')
    } else emit('publish', 'skip', `resumed from ${FROM}`)

    // The frontends are pushed after the API's deployment has passed its gate (see STAGES): a
    // portal deploy gate that runs while the API is still settling rolls back a healthy build.
    // On a resume, a frontend already pinned + committed is pushed as it is, never re-bumped.
    let frontendsDone = false
    const runFrontends = async () => {
      frontendsDone = true
      if (!(p.wantReact || p.wantSdk)) {
        emit('frontends', 'skip', 'nothing to pin')
        return
      }
      currentStage = 'frontends'
      emit('frontends', 'start')
      for (const f of cfg.frontends) {
        const cwd = expand(f.path)
        const pins = { ...(p.wantReact ? { '@nivaro/react': RV } : {}), ...(p.wantSdk ? { '@nivaro/sdk': SV } : {}) }
        const pkgPath = resolve(cwd, 'package.json')
        const pkg = readJson(pkgPath)
        const lockNow = readFileSync(resolve(cwd, 'pnpm-lock.yaml'), 'utf8')
        const pinned = Object.entries(pins).every(([name, v]) => pkg.dependencies?.[name] === v && lockNow.includes(`${name}@${v}`))
        if (pinned && !git(['status', '--short', 'package.json', 'pnpm-lock.yaml'], { cwd })) {
          log(`${f.name}: already pins ${Object.values(pins).join(' + ')} — pushing what is there`)
          sh('git', ['push', 'origin', f.branch ?? 'main'], { cwd })
          pushedShas[f.name] = git(['rev-parse', '--short=8', 'HEAD'], { cwd })
          continue
        }
        for (const [name, v] of Object.entries(pins)) {
          if (pkg.dependencies?.[name]) pkg.dependencies[name] = v
        }
        writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
        // pnpm's registry metadata can lag a minutes-old publish: the install
        // "succeeds" and leaves the lockfile on the OLD version, which a
        // frozen-lockfile CI then rejects. The lockfile is what gets checked.
        await until(`${f.name} lockfile carries ${Object.values(pins).join(' + ')}`, async () => {
          sh('pnpm', ['install', '--no-frozen-lockfile'], { cwd, quiet: true, allowFail: true })
          const lock = readFileSync(resolve(cwd, 'pnpm-lock.yaml'), 'utf8')
          return Object.entries(pins).every(([name, v]) => lock.includes(`${name}@${v}`))
        }, { tries: 8 })
        // tsc passes on a missing package export; only the bundler catches it.
        log(`${f.name}: local build`)
        sh('pnpm', ['run', f.build ?? 'build'], { cwd, quiet: true })
        sh('git', ['add', 'package.json', 'pnpm-lock.yaml'], { cwd, quiet: true })
        sh('git', ['commit', '-q', '-m', `chore: bump ${Object.entries(pins).map(([n, v]) => `${n} to ${v}`).join(', ')}`, '--', 'package.json', 'pnpm-lock.yaml'], { cwd, quiet: true })
        sh('git', ['push', 'origin', f.branch ?? 'main'], { cwd })
        pushedShas[f.name] = git(['rev-parse', '--short=8', 'HEAD'], { cwd })
      }
      emit('frontends', 'ok')
    }

    if (runs('artifacts')) {
      currentStage = 'artifacts'
      emit('artifacts', 'start')
      const repo = cfg.workflowsRepo
      const imageWait = (async () => {
        if (repo) await waitForWorkflow('artifacts', repo, 'docker-hub.yml', `@app-${V}`, async () => (cfg.image ? imageExists(cfg.image, V) : false))
        // The gate. A green workflow is a claim; the registry is the artifact.
        if (cfg.image) await until(`image ${cfg.image}:${V} on the registry`, () => imageExists(cfg.image, V), { stage: 'artifacts' })
      })()
      imageWait.catch(() => {}) // awaited below — never an unhandled rejection meanwhile
      if (repo && p.wantKit) await waitForWorkflow('artifacts', repo, 'publish-kit.yml', `@kit-${KV}`, async () => npmHas('@nivaro/extension-kit', KV))
      if (repo && p.wantSdk) await waitForWorkflow('artifacts', repo, 'publish-sdk.yml', `@sdk-${SV}`, async () => npmHas('@nivaro/sdk', SV))
      if (repo && p.wantReact) await waitForWorkflow('artifacts', repo, 'publish-react.yml', `@react-${RV}`, async () => npmHas('@nivaro/react', RV))
      if (repo && p.wantMcp) await waitForWorkflow('artifacts', repo, 'publish-mcp.yml', `@mcp-${MV}`, async () => npmHas('@nivaro/mcp', MV))
      // npm acknowledges a publish before it serves it ("Your package is being
      // processed…"). On 2026-10-01 that took over 20 minutes for all three
      // packages; 10 minutes failed a healthy release. 45 minutes, every 30 s.
      const NPM_WAIT = { tries: 90, every: 30_000 }
      if (p.wantKit) await until(`@nivaro/extension-kit@${KV} on npm`, async () => npmHas('@nivaro/extension-kit', KV), NPM_WAIT)
      if (p.wantSdk) await until(`@nivaro/sdk@${SV} on npm`, async () => npmHas('@nivaro/sdk', SV), NPM_WAIT)
      if (p.wantReact) await until(`@nivaro/react@${RV} on npm`, async () => npmHas('@nivaro/react', RV), NPM_WAIT)
      if (p.wantMcp) await until(`@nivaro/mcp@${MV} on npm`, async () => npmHas('@nivaro/mcp', MV), NPM_WAIT)
      await imageWait
      emit('artifacts', 'ok')
    } else emit('artifacts', 'skip', `resumed from ${FROM}`)

    // One verify entry: wait for the expected version to hold, then (API entries) the gate.
    // Frontend entries must hold for FRONTEND_STABLE_MS: the portal's own deploy gate keeps
    // checking for a minute or more after its tasks serve the new build, and a rollback there
    // used to pass this check (the new build answered for 16 s, then rolled back).
    const FRONTEND_STABLE_MS = 150_000
    const verifyEntry = async (v) => {
      // A recreating container answers the new version once and then 502s
      // for a minute. Two consecutive good answers, not one.
      // Probed with curl, not fetch: node's fetch trusts only its bundled
      // CAs and rejects the corporate-signed staging cert
      // (UNABLE_TO_VERIFY_LEAF_SIGNATURE) — 50 polls read "not yet" on
      // 2026-09-21 while curl, which uses the system keychain, answered the
      // new version every time. A probe failure is printed once per
      // distinct reason so a broken probe can never pass for a slow deploy.
      // `expect: "frontend:<name>"` waits for the commit this run pushed to
      // that frontend. When this run pushed nothing there (nothing to pin,
      // or resumed past `frontends`), origin's head is what that frontend's
      // CI deployed — never the local HEAD, which can hold unpushed commits.
      const frontendName = v.expect?.startsWith('frontend:')
        ? v.expect.slice('frontend:'.length)
        : null
      let expected = V
      if (frontendName) {
        const fe = cfg.frontends.find((f) => f.name === frontendName)
        if (!fe) {
          throw new StageError(
            `verify "${v.name}": no frontend named ${frontendName} in release-chain.config.json`
          )
        }
        if (pushedShas[frontendName]) expected = pushedShas[frontendName]
        else {
          const cwd = expand(fe.path)
          const branch = fe.branch ?? 'main'
          sh('git', ['fetch', 'origin', branch], { cwd, quiet: true, allowFail: true })
          expected = git(['rev-parse', '--short=8', `origin/${branch}`], { cwd })
        }
      }
      // Asked every 5 s so the new version is seen sooner, but it must keep
      // answering for 15 s with no bad answer between — the window the old
      // "two answers 15 s apart" rule gave against the answer-once-then-502.
      let goodSince = 0
      let lastErr = ''
      await until(`${v.name} on ${expected}`, async () => {
        let body = null
        try {
          body = JSON.parse(
            execFileSync('curl', ['-sS', '-m', '10', v.url], {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe']
            })
          )
        } catch (err) {
          const msg = String(err?.stderr || err?.message || err).trim().split('\n')[0]
          if (msg !== lastErr) log(`  probe: ${msg}`)
          lastErr = msg
        }
        if (body?.[v.field ?? 'version'] !== expected) {
          goodSince = 0
          return false
        }
        goodSince ||= Date.now()
        return Date.now() - goodSince >= (frontendName ? FRONTEND_STABLE_MS : 15_000)
        // The GitLab deploy job npm-installs on the host, prunes, pulls the
        // image and runs the gate: 13–15 minutes end to end, which outran
        // the earlier 12.5-minute window. Wait up to 30 minutes.
      }, { tries: 360, every: 5_000 })

      // #1045 — answering the version proves the process booted, not that
      // the deploy is coherent. API entries run the post-deploy gate.
      const base = !frontendName && v.gate !== false ? apiBase(v.url) : null
      if (base) {
        const token = gateToken(v, base)
        const prior = readGateBefore()[base]
        const before = prior && prior.for_version === V ? prior.snap : null
        emit(currentStage, 'progress', `${v.name}: post-deploy gate`)
        const gate = await runGate({
          name: v.name,
          token,
          request: curlRequest(base, token),
          before,
          readinessTolerance: v.gate && typeof v.gate === 'object' ? (v.gate.readiness_tolerance ?? 0) : 0,
          sleep
        })
        for (const line of gate.lines) log(`  ${line}`)
        if (!gate.ok) {
          throw new StageError(`${v.name} answered ${expected} but the post-deploy gate failed — ${gate.failures.join(' · ')}`)
        }
      }
    }
    const isFrontendEntry = (v) => !!v.expect?.startsWith('frontend:')
    let apiVerified = false

    if (runs('deployments')) {
      currentStage = 'deployments'
      emit('deployments', 'start')
      // Before anything is pushed: the readiness every gated API has now is
      // the bar the deployed version must meet (#1045).
      await snapshotReadiness(cfg, V)
      for (const d of cfg.deployments) {
        // Re-checked HERE, not trusted from above: --from deployments skips
        // the artifacts stage, and this is the push that can take an API down.
        if (cfg.image && !(await imageExists(cfg.image, V))) {
          throw new StageError(`${cfg.image}:${V} is not on the registry — refusing to push ${d.name}, which would deploy the previous image`)
        }
        const cwd = expand(d.path)
        for (const step of d.prepare ?? []) sh('bash', ['-c', step], { cwd })
        // The image tag the deployment runs, as a tracked file its deploy job
        // reads — so a deploy can never race the image build onto a stale
        // :latest, and the API reports a pinned version.
        const paths = [...(d.commit_paths ?? ['.'])]
        if (d.version_file) {
          writeFileSync(resolve(cwd, d.version_file), `${V}\n`)
          if (!paths.includes('.')) paths.push(d.version_file)
        }
        const changed = git(['status', '--short', ...paths], { cwd })
        if (changed) {
          sh('git', ['add', ...paths], { cwd, quiet: true })
          sh('git', ['commit', '-q', '-m', `chore: sync for nivaro ${V}`, '--', ...paths], { cwd, quiet: true })
        } else {
          sh('git', ['commit', '-q', '--allow-empty', '-m', `chore: deploy nivaro ${V}`], { cwd, quiet: true })
        }
        sh('git', ['push', 'origin', d.branch ?? 'main'], { cwd })
      }
      // The API must be live and through its gate before any frontend is pushed.
      if (!flag('skip-verify')) {
        for (const v of cfg.verify) if (!isFrontendEntry(v)) await verifyEntry(v)
        apiVerified = true
      }
      emit('deployments', 'ok')
    } else emit('deployments', 'skip', `resumed from ${FROM}`)

    if (runs('frontends') && !frontendsDone) await runFrontends()
    else if (!runs('frontends')) emit('frontends', 'skip', `resumed from ${FROM}`)

    if (runs('verify') && !flag('skip-verify')) {
      currentStage = 'verify'
      emit('verify', 'start')
      for (const v of cfg.verify) {
        if (isFrontendEntry(v) || !apiVerified) await verifyEntry(v)
      }
      emit('verify', 'ok')
    } else if (flag('skip-verify')) emit('verify', 'skip', '--skip-verify')
    else emit('verify', 'skip', `resumed from ${FROM}`)

    // --through production: the same version, verified on staging just now, goes on to
    // production through the promotion script (its own checks: image digest, staging answers
    // this version, migrations listed). Never after --skip-verify — production only follows a
    // staging that passed its gate.
    if (THROUGH === 'production') {
      if (flag('skip-verify')) throw new StageError('--through production needs the staging gate; drop --skip-verify')
      currentStage = 'verify'
      emit('verify', 'progress', `production: promoting ${V}`)
      log(`production: promoting ${V} (scripts/promote-production.mjs --go)`)
      // Streamed straight into this log (the promotion takes minutes; a buffered child would
      // leave the log silent until it ended). Its exit code is the verdict.
      const code = await new Promise((done) => {
        const child = spawn(
          resolve(ROOT, 'api', 'node_modules', '.bin', 'tsx'),
          [resolve(ROOT, 'scripts', 'promote-with-registry-token.mts'), '--version', V, '--go'],
          { cwd: resolve(ROOT, 'api'), stdio: ['ignore', 'inherit', 'inherit'] }
        )
        child.on('error', () => done(1))
        child.on('close', (c) => done(c ?? 1))
      })
      if (code !== 0) {
        currentStage = 'production'
        throw new StageError(
          `staging is on ${V}; production was not promoted — read the promotion output above, then: node scripts/promote-production.mjs --version ${V} --go`
        )
      }
      emit('verify', 'progress', `production: on ${V}`)
    }
    console.log(`\n### DONE — nivaro ${V}${THROUGH === 'production' ? ' (staging + production)' : ''}\n`)
  } catch (err) {
    // A production failure is reported under verify (the card's stages); its resume is the
    // promotion itself — the release up to staging is done.
    const atProduction = currentStage === 'production'
    emit(atProduction ? 'verify' : currentStage, 'fail', err instanceof Error ? err.message : String(err))
    console.log(`\n### FAILED at ${currentStage}: ${err instanceof Error ? err.message : err}`)
    if (!atProduction) console.log(`    fix it, then: node scripts/release-chain.mjs --go --from ${currentStage}\n`)
    // Exit outright: a background wait (the image watch runs while the
    // frontends pin) would otherwise keep a failed chain alive for minutes.
    process.exit(1)
  }
}

main().catch((err) => {
  console.log(`\n### FAILED before starting: ${err instanceof Error ? err.message : err}\n`)
  process.exitCode = 1
})
