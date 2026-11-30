import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { contentKey, passedBefore, recordPass, runOutcome, testLanes } from './release-chain-lib.mjs'

test('runOutcome: the run status decides, not the watcher', () => {
  assert.equal(runOutcome({ status: 'in_progress', conclusion: '' }), 'running')
  assert.equal(runOutcome('{"status":"queued","conclusion":""}'), 'running')
  assert.equal(runOutcome({ status: 'completed', conclusion: 'success' }), 'success')
  assert.equal(runOutcome({ status: 'completed', conclusion: 'failure' }), 'failed')
  assert.equal(runOutcome({ status: 'completed', conclusion: 'cancelled' }), 'failed')
  assert.equal(runOutcome('not json'), 'unknown')
  assert.equal(runOutcome(null), 'unknown')
})

test('passedBefore / recordPass: every step must have passed on that exact key', () => {
  let p = {}
  assert.equal(passedBefore(p, 'k1', ['typecheck', 'tests']), false)
  p = recordPass(p, 'k1', ['typecheck'], { at: '2026-11-30T10:00:00Z' })
  assert.equal(passedBefore(p, 'k1', ['typecheck']), true)
  assert.equal(passedBefore(p, 'k1', ['typecheck', 'tests']), false)
  p = recordPass(p, 'k1', ['typecheck', 'tests'], { at: '2026-11-30T10:05:00Z' })
  assert.equal(passedBefore(p, 'k1', ['typecheck', 'tests']), true)
  assert.equal(passedBefore(p, 'k2', ['typecheck', 'tests']), false)
  assert.equal(passedBefore(p, null, ['tests']), false)
})

test('recordPass keeps the newest 20', () => {
  let p = {}
  for (let i = 0; i < 25; i++) p = recordPass(p, `k${i}`, ['tests'], { at: `2026-11-30T10:${String(i).padStart(2, '0')}:00Z` })
  assert.equal(Object.keys(p).length, 20)
  assert.ok(p.k24 && !p.k0)
})

test('testLanes: api beside the rest; serial = one lane', () => {
  const suites = ['api', 'admin', 'packages/shared', 'packages/sdk'].map((name) => ({ name }))
  assert.deepEqual(
    testLanes(suites).map((l) => l.map((s) => s.name)),
    [['api'], ['admin', 'packages/shared', 'packages/sdk']]
  )
  assert.deepEqual(testLanes(suites, { serial: true }).length, 1)
  assert.deepEqual(testLanes([{ name: 'admin' }]).length, 1)
})

test('contentKey follows working-tree edits, untracked files and api/extensions, never the real index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chain-key-'))
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim()
  try {
    g('init', '-q')
    g('config', 'user.email', 't@example.invalid')
    g('config', 'user.name', 't')
    writeFileSync(join(dir, '.gitignore'), 'api/extensions/\nnode_modules/\n')
    writeFileSync(join(dir, 'a.txt'), 'one\n')
    g('add', '.')
    g('commit', '-q', '-m', 'init')
    const clean = contentKey(dir)
    assert.match(clean, /^[0-9a-f]{40}$/)
    assert.equal(contentKey(dir), clean, 'same content, same key')

    writeFileSync(join(dir, 'a.txt'), 'two\n')
    const edited = contentKey(dir)
    assert.notEqual(edited, clean, 'a working-tree edit changes the key')
    assert.equal(g('diff', '--cached', '--name-only'), '', 'the real index is untouched')

    writeFileSync(join(dir, 'new.txt'), 'x\n')
    const untracked = contentKey(dir)
    assert.notEqual(untracked, edited, 'an untracked file changes the key')

    mkdirSync(join(dir, 'api/extensions/x/node_modules'), { recursive: true })
    writeFileSync(join(dir, 'api/extensions/x/node_modules/dep.js'), '1\n')
    assert.equal(contentKey(dir), untracked, 'extension node_modules never count')
    writeFileSync(join(dir, 'api/extensions/x/thing.test.ts'), 'test\n')
    assert.notEqual(contentKey(dir), untracked, 'a gitignored extension file counts')

    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    writeFileSync(join(dir, 'node_modules/ignored.js'), '1\n')
    const withExt = contentKey(dir)
    writeFileSync(join(dir, 'node_modules/ignored.js'), '2\n')
    assert.equal(contentKey(dir), withExt, 'other ignored files never count')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
