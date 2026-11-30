import { describe, expect, it } from 'vitest'
import {
  capacitySpikes,
  LOOKBACK_MS,
  proximity,
  type RawCandidate,
  rankCandidates,
  scoreOf
} from '../../../services/hub/incident/copilot.js'
import { ACTIONS, checkArg, waitFor } from '../../../services/hub/runbooks/actions.js'
import { BUILTIN_RUNBOOKS } from '../../../services/hub/runbooks/library.js'
import { planHashOf } from '../../../services/hub/runbooks/plan.js'
import {
  resolveParams,
  stepArgs,
  validateRunbook
} from '../../../services/hub/runbooks/validate.js'

// Hub runbooks (idea #18) and the incident copilot's scoring (idea #19): the pure parts.

const good = {
  key: 'scale-and-check',
  name: 'Scale and check',
  params: [{ name: 'n', label: 'Replicas', type: 'int', min: 1, max: 10, default: 2 }],
  steps: [
    { action: 'scale_role', args: { role: 'web', replicas: { param: 'n' } } },
    { action: 'wait', args: { minutes: 2 } },
    { action: 'smoke', on_fail: 'continue' }
  ],
  audience: ['admins', 'owners'],
  approval: true,
  cooldown_minutes: 10,
  max_per_hour: 3
}

describe('runbook definitions', () => {
  it('accepts a valid runbook and normalizes it', () => {
    const v = validateRunbook(good)
    expect('error' in v).toBe(false)
    if ('error' in v) return
    expect(v.steps[0]).toEqual({
      action: 'scale_role',
      args: { role: 'web', replicas: { param: 'n' } },
      on_fail: 'stop'
    })
    expect(v.steps[2].on_fail).toBe('continue')
    expect(v.params[0].default).toBe(2)
    expect(v.approval).toBe(true)
  })

  it.each([
    [{ ...good, key: 'Bad Key' }, /key is/],
    [{ ...good, key: 'builtin-x' }, /built-in/],
    [{ ...good, steps: [] }, /steps is a list/],
    [{ ...good, steps: [{ action: 'shell', args: {} }] }, /names no Hub action/],
    [{ ...good, steps: [{ action: 'wait', args: { minutes: 99 } }] }, /at most 30/],
    [{ ...good, steps: [{ action: 'wait', args: { seconds: 1 } }] }, /no argument seconds/],
    [{ ...good, steps: [{ action: 'scale_role', args: { role: 'web' } }] }, /Replicas is required/],
    [
      { ...good, steps: [{ action: 'scale_role', args: { role: 'db', replicas: 2 } }] },
      /Role is one of/
    ],
    [
      {
        ...good,
        steps: [{ action: 'scale_role', args: { role: 'web', replicas: { param: 'x' } } }]
      },
      /no parameter x/
    ],
    [
      {
        ...good,
        params: [{ name: 'n', label: 'N', type: 'text' }],
        steps: [{ action: 'scale_role', args: { role: 'web', replicas: { param: 'n' } } }]
      },
      /n is text but Replicas needs int/
    ],
    [{ ...good, steps: [{ action: 'smoke' }] }, /used by no step/],
    [{ ...good, audience: ['everyone'] }, /audience/],
    [{ ...good, cooldown_minutes: -1 }, /cooldown/],
    [{ ...good, environment_id: 3 }, /names its app too/]
  ])('refuses %#', (b, re) => {
    const v = validateRunbook(b as Record<string, unknown>)
    expect('error' in v && v.error).toMatch(re)
  })

  it('every built-in is a valid runbook', () => {
    for (const rb of BUILTIN_RUNBOOKS) {
      const v = validateRunbook({ ...rb, key: rb.key.replace('builtin-', 'copy-') })
      expect('error' in v ? `${rb.key}: ${v.error}` : 'ok').toBe('ok')
    }
  })

  it('a step never reaches anything outside the action registry', () => {
    // Every action speaks only to Hub routes through `call`; no action is a shell or SQL step.
    for (const a of Object.values(ACTIONS)) expect(typeof a.run).toBe('function')
    expect(Object.keys(ACTIONS).sort()).toEqual(
      [
        'apply_now',
        'banner_off',
        'banner_on',
        'clear_caches',
        'freeze',
        'resume_data_run',
        'restart_stack',
        'rollback',
        'rotate_hub_token',
        'scale_role',
        'smoke',
        'unfreeze',
        'wait'
      ].sort()
    )
  })
})

describe('parameters', () => {
  const v = validateRunbook(good)
  if ('error' in v) throw new Error(v.error)

  it('fills defaults and checks types', () => {
    expect(resolveParams(v, {})).toEqual({ n: 2 })
    expect(resolveParams(v, { n: '4' })).toEqual({ n: 4 })
    expect(resolveParams(v, { n: 11 })).toEqual({ error: 'Replicas is at most 10' })
    expect(resolveParams(v, { nope: 1 })).toEqual({ error: 'no parameter nope' })
  })

  it('binds parameters into step arguments', () => {
    expect(stepArgs(v.steps[0], { n: 3 })).toEqual({ role: 'web', replicas: 3 })
    expect(stepArgs(v.steps[0], {})).toEqual({ error: 'Scale a role: Replicas is required' })
  })

  it('banner text is plain text', () => {
    const spec = ACTIONS.banner_on.args[0]
    expect(checkArg(spec, 'All good')).toEqual({ value: 'All good' })
    expect('error' in checkArg(spec, 'x'.repeat(400))).toBe(true)
  })

  it('a version is a version or "previous"', () => {
    const spec = ACTIONS.rollback.args[0]
    expect(checkArg(spec, 'previous')).toEqual({ value: 'previous' })
    expect(checkArg(spec, '0.3.224')).toEqual({ value: '0.3.224' })
    expect('error' in checkArg(spec, '../etc')).toBe(true)
  })
})

describe('plan hash', () => {
  const base = {
    key: 'k',
    rev: 1,
    environment_id: 3,
    incident_id: null,
    params: { b: 2, a: 1 },
    steps: [{ action: 'restart_stack' as const, args: {}, on_fail: 'stop' as const }]
  }
  it('is stable under key order and moves with what the run depends on', () => {
    const h = planHashOf(base)
    expect(planHashOf({ ...base, params: { a: 1, b: 2 } })).toBe(h)
    expect(planHashOf({ ...base, rev: 2 })).not.toBe(h)
    expect(planHashOf({ ...base, incident_id: 9 })).not.toBe(h)
    expect(
      planHashOf({
        ...base,
        steps: [{ action: 'rollback', args: { version: '0.3.1' }, on_fail: 'stop' }]
      })
    ).not.toBe(
      planHashOf({
        ...base,
        steps: [{ action: 'rollback', args: { version: '0.3.2' }, on_fail: 'stop' }]
      })
    )
  })
})

describe('copilot scoring', () => {
  const opened = Date.parse('2026-11-30T12:00:00Z')
  const at = (minBefore: number) => new Date(opened - minBefore * 60_000).toISOString()
  const raw = (over: Partial<RawCandidate>): RawCandidate => ({
    id: 'x',
    kind: 'deploy',
    title: 't',
    at: at(5),
    environment_id: 1,
    environment_key: 'production',
    scope: 'environment',
    failed: false,
    evidence: [],
    suggestion: null,
    ...over
  })

  it('proximity is 1 near the start and falls to 0.2 at six hours', () => {
    expect(proximity(opened - 5 * 60_000, opened)).toBe(1)
    expect(proximity(opened + 5 * 60_000, opened)).toBe(1)
    expect(proximity(opened + 20 * 60_000, opened)).toBe(0)
    expect(proximity(opened - LOOKBACK_MS, opened)).toBeCloseTo(0.2)
    const mid = proximity(opened - 3 * 3_600_000, opened)
    expect(mid).toBeGreaterThan(0.2)
    expect(mid).toBeLessThan(1)
  })

  it('weights kind, scope and outcome', () => {
    expect(scoreOf(raw({}), opened)).toBe(60)
    expect(scoreOf(raw({ scope: 'app' }), opened)).toBe(24)
    expect(scoreOf(raw({ failed: true }), opened)).toBe(72)
    expect(scoreOf(raw({ kind: 'new_errors', people: 30 }), opened)).toBe(55)
    expect(scoreOf(raw({ kind: 'shared_upgrade', scope: 'shared' }), opened)).toBe(44)
  })

  it('ranks the nearest, closest-in-place change first and drops what is outside', () => {
    const list = rankCandidates(
      [
        raw({ id: 'old-deploy', at: at(5 * 60) }),
        raw({ id: 'near-scale', kind: 'scale', at: at(3) }),
        raw({ id: 'near-deploy', at: at(10) }),
        raw({ id: 'other-env', at: at(2), scope: 'app' }),
        raw({ id: 'after', at: new Date(opened + 3_600_000).toISOString() })
      ],
      opened
    )
    expect(list.map((c) => c.id)).toEqual(['near-deploy', 'near-scale', 'other-env', 'old-deploy'])
  })

  it('finds capacity spikes against the day before', () => {
    const rows = [
      // baseline: 1 error/min, 40 % CPU
      ...Array.from({ length: 10 }, (_, i) => ({
        environment_id: 1,
        sampled_at: new Date(opened - (10 + i) * 3_600_000).toISOString(),
        errors_per_min: 1,
        cpu_pct: 40,
        db_waiting: 0
      })),
      {
        environment_id: 1,
        sampled_at: at(20),
        errors_per_min: 40,
        cpu_pct: 95,
        db_waiting: 3
      },
      // a quiet environment
      { environment_id: 2, sampled_at: at(20), errors_per_min: 0, cpu_pct: 10, db_waiting: 0 }
    ]
    const out = capacitySpikes(
      rows,
      opened,
      (id) => (Number(id) === 1 ? 'production' : 'staging'),
      () => 'environment'
    )
    expect(out).toHaveLength(1)
    expect(out[0].environment_key).toBe('production')
    expect(out[0].evidence.join(' ')).toMatch(/40 errors\/min/)
    expect(out[0].evidence.join(' ')).toMatch(/CPU 95/)
  })
})

describe('waiting on a run a step started', () => {
  it('stops at once when the person\u2019s sign-in ended (401), never polling to the time limit', async () => {
    let polls = 0
    const out = await waitFor(
      async () => {
        polls++
        return { status: 401, json: { error: 'Unauthorized' } }
      },
      '/promotions/5',
      () => null,
      { sleep: async () => undefined, now: () => 0, cancelled: async () => false, pollMs: 0 },
      'The rollback',
      { kind: 'deploy', id: 5 }
    )
    expect(polls).toBe(1)
    expect(out).toMatchObject({ ok: false, code: 'SIGNED_OUT', ref: { kind: 'deploy', id: 5 } })
  })
})
