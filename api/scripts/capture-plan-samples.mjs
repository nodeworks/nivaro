#!/usr/bin/env node
// Hub providers: rebuilds src/test/fixtures/hub-provider-plan-samples.json, the samples of the
// precondition guard (src/test/unit/services/hub-providers-preconditions.guard.test.ts).
//
//   pnpm --filter @nivaro/api run capture:plan-samples
//
// Runs the provider suites with the recorder (src/test/hub-plan-samples.capture.ts via
// vitest.plan-samples.config.ts), then keeps per resource type up to PER_TYPE observations
// (an adapter's own observe / list answers before a test's hand-made one) and PER_TYPE plan
// inputs (those that reach op kinds not yet kept first). Secret `plain` values are dropped:
// a plan never reads them. Nothing here calls a provider: the suites run on recorded fixtures.

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const API = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(API, 'src/test/fixtures/hub-provider-plan-samples.json')
const PER_TYPE = 3
// Keep in step with EXCLUDED in the guard test (empty: every core provider is sampled).
const EXCLUDED = new Set()

const dir = mkdtempSync(join(tmpdir(), 'hub-plan-samples-'))
const rows = join(dir, 'rows.jsonl')
try {
  const run = spawnSync(
    'npx',
    [
      'vitest',
      'run',
      '-c',
      'vitest.plan-samples.config.ts',
      '--exclude',
      '**/hub-providers-preconditions.guard.test.ts',
      'src/test/unit/services/hub-provider',
      'src/test/unit/services/hub-providers',
      'src/test/unit/services/hub-aws'
    ],
    { cwd: API, stdio: 'inherit', env: { ...process.env, HUB_PLAN_SAMPLES_OUT: rows } }
  )
  if (run.status !== 0) {
    console.error('The provider suites failed: the samples were not rebuilt.')
    process.exit(run.status ?? 1)
  }
  const all = readFileSync(rows, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((r) => !EXCLUDED.has(r.provider))

  const canon = (v) =>
    Array.isArray(v)
      ? `[${v.map(canon).join(',')}]`
      : v && typeof v === 'object'
        ? `{${Object.keys(v)
            .sort()
            .filter((k) => v[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
            .join(',')}}`
        : JSON.stringify(v ?? null)
  const noPlain = (desired) => {
    const fields = {}
    for (const [k, v] of Object.entries(desired.fields ?? {})) {
      if (v && typeof v === 'object' && !Array.isArray(v) && 'plain' in v) {
        const { plain: _plain, ...rest } = v
        fields[k] = rest
      } else fields[k] = v
    }
    return { ...desired, fields }
  }

  const rank = { observe: 0, list: 1, test: 2 }
  const observations = []
  const seen = new Set()
  const count = new Map()
  for (const r of all
    .filter((x) => x.kind === 'observation')
    .sort((a, b) => rank[a.src] - rank[b.src])) {
    const key = canon(r.observed)
    if (seen.has(key)) continue
    seen.add(key)
    const n = count.get(r.observed.type) ?? 0
    if (n >= PER_TYPE) continue
    count.set(r.observed.type, n + 1)
    observations.push({ provider: r.provider, source: r.src, observed: r.observed })
  }

  // Plans: only those with something to compare (an observation and a desired state) that the
  // adapter answered; per type, the ones reaching op kinds not yet kept go first.
  const byType = new Map()
  const seenPlan = new Set()
  for (const r of all.filter((x) => x.kind === 'plan' && x.observed && x.desired && x.ops)) {
    const e = {
      provider: r.provider,
      config: r.config,
      region: r.region,
      now: r.now,
      desired: noPlain(r.desired),
      observed: r.observed
    }
    const key = canon(e)
    if (seenPlan.has(key)) continue
    seenPlan.add(key)
    const list = byType.get(r.observed.type) ?? []
    list.push({ e, ops: r.ops })
    byType.set(r.observed.type, list)
  }
  const plans = []
  for (const list of byType.values()) {
    const kinds = new Set()
    const kept = []
    const rest = [...list]
    while (kept.length < PER_TYPE && rest.length) {
      let best = 0
      let gain = -1
      rest.forEach((c, i) => {
        const g = new Set(c.ops.filter((k) => !kinds.has(k))).size
        if (g > gain) {
          gain = g
          best = i
        }
      })
      const [c] = rest.splice(best, 1)
      for (const k of c.ops) kinds.add(k)
      kept.push(c.e)
    }
    plans.push(...kept)
  }

  const order = (x) => `${x.provider}\0${x.observed.type}`
  observations.sort((a, b) => order(a).localeCompare(order(b)))
  plans.sort((a, b) => order(a).localeCompare(order(b)))
  writeFileSync(OUT, `${JSON.stringify({ observations, plans })}\n`)
  spawnSync('npx', ['biome', 'format', '--write', OUT], { cwd: API, stdio: 'inherit' })
  console.log(`${observations.length} observations, ${plans.length} plans → ${OUT}`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
