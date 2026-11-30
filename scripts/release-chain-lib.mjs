/**
 * Pure helpers for scripts/release-chain.mjs, kept apart so they can be tested
 * without running a release (scripts/release-chain-lib.test.mjs).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * What a GitHub Actions run's `gh run view --json status,conclusion` answer
 * means for the chain: 'success', 'failed', or 'running' while it is not
 * finished (queued, in_progress, waiting, …). Anything unreadable is
 * 'unknown' — the caller asks again rather than failing a healthy build.
 *
 * Why it exists: `gh run watch --exit-status` sometimes returns non-zero within
 * a second while the run is still building (2026-11-30, 0.3.225: the chain
 * printed "FAILED at artifacts" with all four image builds still running).
 * The run's own status, not the watcher's exit code, is the truth.
 */
export function runOutcome(viewJson) {
  let v = viewJson
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v)
    } catch {
      return 'unknown'
    }
  }
  if (!v || typeof v !== 'object' || typeof v.status !== 'string') return 'unknown'
  if (v.status !== 'completed') return 'running'
  return v.conclusion === 'success' ? 'success' : 'failed'
}

/**
 * The content the unit suites run on, as one git tree id: tracked files with
 * their working-tree edits, untracked files that are not ignored, and the
 * gitignored api/extensions (api's vitest runs extensions/**\/*.test.ts) minus
 * node_modules/dist. Two runs with the same id test the same bytes.
 *
 * Built in a throwaway index (GIT_INDEX_FILE), so the real index, HEAD and the
 * working tree are never touched; `git add` only writes blob objects, which
 * nothing references and gc removes. Null when git cannot answer — the caller
 * then simply runs the suites.
 */
export function contentKey(root) {
  const idx = join(tmpdir(), `nivaro-test-key-${process.pid}-${Date.now()}`)
  const env = { ...process.env, GIT_INDEX_FILE: idx }
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.status}`)
    return (r.stdout ?? '').trim()
  }
  try {
    git(['read-tree', 'HEAD'])
    git(['add', '-A', '--', '.'])
    if (existsSync(resolve(root, 'api/extensions'))) {
      git([
        'add',
        '-f',
        '-A',
        '--',
        'api/extensions',
        ':(exclude,glob)api/extensions/**/node_modules/**',
        ':(exclude,glob)api/extensions/**/dist/**'
      ])
    }
    return git(['write-tree']) || null
  } catch {
    return null
  } finally {
    rmSync(idx, { force: true })
  }
}

/** How many passed contents to remember — a few releases' worth. */
const KEEP = 20

/** The passes recorded so far: `{ [contentKey]: { at, head, steps: string[] } }`. */
export function readPasses(file) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

/** Did every one of `steps` pass on exactly this content before? */
export function passedBefore(passes, key, steps) {
  if (!key) return false
  const rec = passes[key]
  if (!rec || !Array.isArray(rec.steps)) return false
  return steps.every((s) => rec.steps.includes(s))
}

/** Remember `steps` as passed on `key` (merged with what passed there before); newest KEEP kept. */
export function recordPass(passes, key, steps, { head = null, at = new Date().toISOString() } = {}) {
  if (!key) return passes
  const prev = passes[key]?.steps ?? []
  const next = { ...passes, [key]: { at, head, steps: [...new Set([...prev, ...steps])] } }
  const keys = Object.keys(next).sort((a, b) => String(next[b].at).localeCompare(String(next[a].at)))
  return Object.fromEntries(keys.slice(0, KEEP).map((k) => [k, next[k]]))
}

export function writePasses(file, passes) {
  try {
    writeFileSync(file, `${JSON.stringify(passes, null, 2)}\n`)
  } catch {
    /* .release-runs missing on a fresh checkout — the next run just tests again */
  }
}

/**
 * The order the unit suites run in: `lanes` run side by side, the suites in
 * one lane one after another. api (node, the longest) gets its own lane; the
 * jsdom suites share the other, because two jsdom suites side by side time
 * out slow component tests (25 false failures in one try). `serial` puts
 * everything back in one lane.
 */
export function testLanes(suites, { serial = false } = {}) {
  if (serial) return [suites]
  const api = suites.filter((s) => s.name === 'api')
  const rest = suites.filter((s) => s.name !== 'api')
  return [api, rest].filter((l) => l.length > 0)
}
