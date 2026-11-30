import { appendFileSync } from 'node:fs'
import { beforeAll } from 'vitest'

// Hub providers: records the observations and plan inputs the provider suites use, for
// test/fixtures/hub-provider-plan-samples.json (the precondition guard's samples). Loaded only
// by vitest.plan-samples.config.ts, which `pnpm --filter @nivaro/api run capture:plan-samples`
// (scripts/capture-plan-samples.mjs) runs; does nothing unless HUB_PLAN_SAMPLES_OUT is set.
// Each core adapter's observe / list / plan is wrapped once per test file: observations an
// adapter returns, and every (config, region, now, desired, observed) a test plans with, plus
// the op kinds that plan answered (the builder keeps samples that reach different kinds).

const OUT = process.env.HUB_PLAN_SAMPLES_OUT

beforeAll(async () => {
  if (!OUT) return
  const { CORE_PROVIDERS } = await import('../services/hub/providers/index.js')
  for (const a of CORE_PROVIDERS as any[]) {
    if (a.__planSamples) continue
    a.__planSamples = true
    const write = (row: Record<string, unknown>) =>
      appendFileSync(OUT, `${JSON.stringify({ provider: a.key, ...row })}\n`)
    const observedRow = (src: string, o: any) => {
      if (o && typeof o === 'object' && typeof o.type === 'string' && 'externalId' in o)
        write({ kind: 'observation', src, observed: o })
    }
    const plan = a.plan.bind(a)
    a.plan = (ctx: any, desired: any, observed: any) => {
      let now: string | null = null
      try {
        now = ctx?.now?.().toISOString() ?? null
      } catch {
        now = null
      }
      let ops: any[] | null = null
      try {
        ops = plan(ctx, desired, observed)
        return ops
      } finally {
        write({
          kind: 'plan',
          config: ctx?.config ?? {},
          region: ctx?.region ?? null,
          now,
          desired,
          observed,
          ops: ops ? ops.map((op) => `${op.kind}${op.action ? `:${op.action}` : ''}`) : null
        })
        observedRow('test', observed)
      }
    }
    const observe = a.observe.bind(a)
    a.observe = async (...args: any[]) => {
      const r = await observe(...args)
      observedRow('observe', r)
      return r
    }
    const list = a.list.bind(a)
    a.list = async (...args: any[]) => {
      const r = await list(...args)
      for (const i of r?.items ?? []) observedRow('list', i)
      return r
    }
  }
})
