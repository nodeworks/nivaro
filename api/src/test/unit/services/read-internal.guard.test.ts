// `readOpts.internal` skips the after-read hooks (an extension's field masking) on a one-record
// read. It is ONLY for the items service's own read-backs, whose values go into previousData,
// revisions, activity and after-write hooks and must be the stored ones. Every other read is
// masked by default (fail closed). A new `internal: true` fails here until it is listed with why.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** file :: the function the call sits in → [how many, why it is internal]. */
const ALLOWED: Record<string, [number, string]> = {
  'services/items.ts :: recordedRowOf': [
    1,
    'the row a write records (revisions, activity, hooks) for a partner caller — stored values'
  ],
  'services/items.ts :: createOne': [
    1,
    'the create read-back: hooks, rollups and the recorded row; the caller gets answerCopy'
  ],
  'services/items.ts :: updateOne': [
    1,
    'the update read-back: after-update rules / hooks, revisions; the caller gets answerCopy'
  ],
  'services/schema-builder.ts :: buildGraphQLSchema': [
    1,
    'GraphQL batch update: `prior` is written back on a rollback — stored values, never answered'
  ]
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
      // `internal: true`, `{ internal }`, `internal: flag`, `internal,` — every spelling.
      for (const m of src.matchAll(/\binternal\s*(?::|,|\})/g)) {
        // Only a readOne's options (the call starts within the 400 characters before).
        if (!/readOne\(/.test(src.slice(Math.max(0, (m.index ?? 0) - 400), m.index))) continue
        const before = src.slice(0, m.index)
        const fn = [...before.matchAll(/(?:async )?function (\w+)\s*[<(]/g)].at(-1)?.[1] ?? '?'
        found.push(`${relative(SRC, f)} :: ${fn}`)
      }
    }
    expect([...new Set(found)].filter((k) => !(k in ALLOWED))).toEqual([])
    expect(Object.keys(ALLOWED).filter((k) => !found.includes(k))).toEqual([])
    // A listed function gets no MORE internal reads than it was listed with.
    const counts = Object.fromEntries(
      Object.keys(ALLOWED).map((k) => [k, found.filter((f) => f === k).length])
    )
    expect(counts).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([k, [n]]) => [k, n])))
  })

  it('readOne options are an object literal written at the call (R3-M2)', () => {
    // An options object built before the call (`const o = { internal: true }; readOne(…, o)`) or
    // spread into it (`readOne(...args)`) hides `internal` from the check above. Listed here with
    // why when one is ever needed; none is today.
    const ALLOWED_VARIABLE: Record<string, string> = {}
    const offenders: string[] = []
    let withOptions = 0
    for (const f of files(SRC)) {
      const src = readFileSync(f, 'utf8')
      // Bare and member calls alike (`readOne(`, `items.readOne(`, `d.readOne(`, round 5).
      for (const m of src.matchAll(/(?<!\w)readOne\(/g)) {
        const before = src.slice(Math.max(0, (m.index ?? 0) - 30), m.index)
        // A declaration or a method signature is not a call.
        if (/(?:function|async)\s*$/.test(before) || isSignature(src, m.index ?? 0)) continue
        const args = callArgs(src, (m.index ?? 0) + m[0].length)
        const key = `${relative(SRC, f)}:${src.slice(0, m.index).split('\n').length}`
        if (args.some((a) => a.startsWith('...'))) offenders.push(`${key} spread`)
        const opts = args[6]
        if (opts != null) withOptions++
        if (opts != null && !opts.startsWith('{') && !(key in ALLOWED_VARIABLE))
          offenders.push(`${key} options ${opts.slice(0, 40)}`)
      }
    }
    expect(offenders).toEqual([])
    // The parse found the option-carrying calls (internal + keepMasked sites at least).
    expect(withOptions).toBeGreaterThanOrEqual(7)
  })
})

/** The top-level arguments of a call whose `(` ends just before `from`, trimmed. */
function callArgs(src: string, from: number): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  let cur = ''
  for (let i = from; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      cur += c
      if (c === '\\') {
        cur += src[++i] ?? ''
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      cur += c
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) {
        if (cur.trim()) out.push(cur.trim())
        return out
      }
      depth--
    }
    if (c === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += c
  }
  return out
}

/** `readOne(user: User, …): Promise<…>` in an interface or class body: a signature, not a call. */
function isSignature(src: string, at: number): boolean {
  const args = callArgs(src, at + 'readOne('.length)
  return args.length > 0 && /^\w+\??\s*:/.test(args[0])
}
