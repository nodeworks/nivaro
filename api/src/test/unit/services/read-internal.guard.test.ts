// `readOpts.internal` skips the after-read hooks (an extension's field masking) on a one-record
// read. It is ONLY for the items service's own read-backs, whose values go into previousData,
// revisions, activity and after-write hooks and must be the stored ones. Every other read is
// masked by default (fail closed). A new `internal: true` fails here until it is listed with why.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** file :: the function the call sits in → why it is internal. */
const ALLOWED: Record<string, string> = {
  'services/items.ts :: recordedRowOf':
    'the row a write records (revisions, activity, hooks) for a partner caller — stored values',
  'services/items.ts :: createOne':
    'the create read-back: hooks, rollups and the recorded row; the caller gets answerCopy',
  'services/items.ts :: updateOne':
    'the update read-back: after-update rules / hooks, revisions; the caller gets answerCopy'
}

function files(dir: string): string[] {
  const out: string[] = []
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) {
      if (n === 'test' || n === 'node_modules') continue
      out.push(...files(p))
    } else if (n.endsWith('.ts') && !n.endsWith('.test.ts')) out.push(p)
  }
  return out
}

describe('readOne internal reads (no read hooks) are listed', () => {
  it('every internal: true sits in a listed function', () => {
    const found: string[] = []
    for (const f of files(SRC)) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/internal: true/g)) {
        const before = src.slice(0, m.index)
        const fn = [...before.matchAll(/(?:async )?function (\w+)\s*[<(]/g)].at(-1)?.[1] ?? '?'
        found.push(`${relative(SRC, f)} :: ${fn}`)
      }
    }
    expect([...new Set(found)].filter((k) => !(k in ALLOWED))).toEqual([])
    expect(Object.keys(ALLOWED).filter((k) => !found.includes(k))).toEqual([])
  })
})
