import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// Hub providers: every precondition an adapter plans must read back unchanged from the SAME
// observation it was planned against. The engine reads a precondition key its own way
// (engine/plan.ts preconditionValue: `$exists`, `$version`, `$status`, `$name`, `$tags` from the
// observation itself, any other key from observed.fields[key]) and stops the step with
// PRECONDITION_CHANGED when the value moved. A key the engine reads differently from what the
// adapter meant (a bare `status` read from fields.status, `name: observed.name` read from
// fields.name, a normalised '' → null) stopped those deletes and updates every time, before
// anything was sent (released bug, 2026-11-29: GitLab, Cloudflare, GitHub, Stripe and others).
//
// The samples are the observations and plan inputs the provider suites already use (recorded
// fixtures read through each adapter's observe / list, or the test's own Observed), captured
// into test/fixtures/hub-provider-plan-samples.json by
// `pnpm --filter @nivaro/api run capture:plan-samples` (scripts/capture-plan-samples.mjs): rerun
// it after adding a type or its tests. Every type that can be updated or deleted needs one.
// It checks ONE observation shape per sample: a delete or update is planned and re-read against
// the same Observed, so a type whose list() answers a different shape than observe() (the engine
// may plan from one and re-read with the other) is not covered here.
// Every core provider is covered, AWS included (its kit.ts pre() reads $status / $version since
// 2026-11-29). EXCLUDED stays for a provider whose fix is pending on another branch: list it here
// AND in the capture script, and only until that fix lands.

vi.mock('../../../services/hub/providers/pricing/cache.js', () => ({
  PRICE_CACHE_MS: 7 * 24 * 3600 * 1000,
  readCachedPrice: vi.fn(async () => null),
  writeCachedPrice: vi.fn(async () => undefined)
}))

const { CORE_PROVIDERS } = await import('../../../services/hub/providers/index.js')
const { makeProviderContext } = await import('../../../services/hub/providers/context.js')
const { enginePreconditions, movedPreconditions } = await import(
  '../../../services/hub/providers/engine/plan.js'
)
const { ProviderError } = await import('../../../services/hub/providers/types.js')

import type {
  DesiredResource,
  Observed,
  PlannedOp,
  ProviderAdapter
} from '../../../services/hub/providers/types.js'

const EXCLUDED = new Set<string>()

interface Samples {
  observations: Array<{ provider: string; source: string; observed: Observed }>
  plans: Array<{
    provider: string
    config: Record<string, unknown>
    region: string | null
    now: string | null
    desired: DesiredResource
    observed: Observed
  }>
}

const samples: Samples = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../fixtures/hub-provider-plan-samples.json'), 'utf8')
)
const adapters = (CORE_PROVIDERS as ProviderAdapter[]).filter((a) => !EXCLUDED.has(a.key))
const adapterOf = (key: string) => adapters.find((a) => a.key === key)

function ctxFor(
  adapter: ProviderAdapter,
  s: { config?: Record<string, unknown>; region?: string | null; now?: string | null }
) {
  const now = s.now ? new Date(s.now) : null
  return makeProviderContext({
    adapter,
    connectionId: 1,
    config: s.config ?? {},
    secrets: {},
    region: s.region ?? null,
    ...(now ? { now: () => now } : {})
  })
}

/** The engine's own check, against the observation the op was planned from. */
function movedFor(
  adapter: ProviderAdapter,
  desired: DesiredResource | null,
  observed: Observed,
  ops: PlannedOp[]
): string[] {
  const type = adapter.types.find((t) => t.key === observed.type)
  if (!type) return []
  const out: string[] = []
  for (const op of ops) {
    if (op.kind !== 'delete' && op.kind !== 'update' && op.kind !== 'replace') continue
    const moved = movedPreconditions(observed, enginePreconditions(type, op, observed))
    if (moved.length)
      out.push(
        `${observed.type} ${op.kind}${op.action ? `:${op.action}` : ''} (${observed.externalId}${
          desired ? '' : ', delete'
        }) moved: ${moved.join(', ')}`
      )
  }
  return out
}

/** A plan the adapter refuses (a type that is never deleted) sends nothing: not this guard's. */
function planOrRefused(run: () => PlannedOp[]): PlannedOp[] | null {
  try {
    return run()
  } catch (e) {
    if (e instanceof ProviderError) return null
    throw e
  }
}

describe('adapter preconditions read back from the same observation (engine keys)', () => {
  it('every type that can be updated or deleted has a sample observation', () => {
    const have = new Set(samples.observations.map((s) => s.observed.type))
    const writable = adapters.flatMap((a) =>
      a.types.filter((t) => t.capabilities.update || t.capabilities.delete).map((t) => t.key)
    )
    expect(
      writable.filter((k) => !have.has(k)),
      'add tests that observe these types, then run capture:plan-samples'
    ).toEqual([])
    expect(samples.observations.filter((s) => EXCLUDED.has(s.provider))).toEqual([])
  })

  it.each(
    adapters.map((a) => [a.key, a] as const)
  )('%s: a delete of every sample observation keeps its preconditions', (_key, adapter) => {
    const moved: string[] = []
    for (const s of samples.observations.filter((x) => x.provider === adapter.key)) {
      const ops = planOrRefused(() => adapter.plan(ctxFor(adapter, {}), null, s.observed))
      if (ops) moved.push(...movedFor(adapter, null, s.observed, ops))
    }
    expect(moved).toEqual([])
  })

  it.each(
    adapters.map((a) => [a.key, a] as const)
  )('%s: every sample plan (update / replace / delete) keeps its preconditions', (_key, adapter) => {
    const moved: string[] = []
    for (const s of samples.plans.filter((x) => x.provider === adapter.key)) {
      const ops = planOrRefused(() => adapter.plan(ctxFor(adapter, s), s.desired, s.observed))
      if (ops) moved.push(...movedFor(adapter, s.desired, s.observed, ops))
      // The same observation deleted, as a person removing the resource would plan it.
      const del = planOrRefused(() => adapter.plan(ctxFor(adapter, s), null, s.observed))
      if (del) moved.push(...movedFor(adapter, null, s.observed, del))
    }
    expect(moved).toEqual([])
  })

  it('the samples reach real deletes and updates (the guard is not vacuous)', () => {
    const kinds = new Set<string>()
    for (const s of samples.plans) {
      const adapter = adapterOf(s.provider)
      if (!adapter) continue
      const ops = planOrRefused(() => adapter.plan(ctxFor(adapter, s), s.desired, s.observed))
      for (const op of ops ?? []) kinds.add(op.kind)
    }
    for (const s of samples.observations) {
      const adapter = adapterOf(s.provider)
      if (!adapter) continue
      const ops = planOrRefused(() => adapter.plan(ctxFor(adapter, {}), null, s.observed))
      for (const op of ops ?? []) kinds.add(op.kind)
    }
    expect([...kinds].sort()).toEqual(expect.arrayContaining(['delete', 'replace', 'update']))
  })
})
