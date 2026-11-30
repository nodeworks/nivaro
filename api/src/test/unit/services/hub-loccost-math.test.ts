// Cheaper location machines (Hub program 2, loccost), the pure parts: the right-size rules with
// fixture samples (never under 14 days, smaller / larger / Graviton, the saving), the spot saving
// and spot price average, the spot watch's judgement, the spot machine in a location plan (an
// on-demand plan hashes as before) and the EC2 adapter's spot create, observe and remove.
import { describe, expect, it, vi } from 'vitest'
import {
  type LocationInput,
  type LocationPlanDeps,
  planLocation
} from '../../../services/hub/location/plan.js'
import {
  evidenceDays,
  evidenceOf,
  gravitonTwin,
  neighbour,
  percentile,
  shapeOf,
  suggest
} from '../../../services/hub/location/rightsize-math.js'
import { spotSavingOf } from '../../../services/hub/location/spot-price.js'
import { judgeSpot } from '../../../services/hub/location/spot-watch.js'
import { averageNewestSpotPrice } from '../../../services/hub/providers/aws/spot.js'

const DAY = 86_400_000
const START = Date.parse('2026-11-01T00:00:00Z')

/** Samples every 15 minutes for `days` days at a fixed load (cores busy, MB used). */
function samples(days: number, cores: number, memoryMb: number) {
  const out: Array<{ at: Date; cores: number | null; memory_mb: number | null }> = []
  for (let t = START; t < START + days * DAY; t += 15 * 60_000)
    out.push({ at: new Date(t), cores, memory_mb: memoryMb })
  return out
}

const PRICES: Record<string, number> = {
  't3.small': 1518,
  't3.medium': 3037,
  't3.large': 6074,
  't4g.medium': 2453,
  'm5.large': 7008,
  'm5.xlarge': 14016,
  'm7g.large': 5957,
  'db.t3.small': 2482,
  'db.t3.medium': 4964
}
const price = (t: string) => PRICES[t] ?? null

describe('right-size rules', () => {
  it('knows the shapes, neighbours and Graviton twins', () => {
    expect(shapeOf('machine', 't3.medium')).toEqual({ vcpu: 2, memory_mb: 4096 })
    expect(shapeOf('database', 'db.t3.small')).toEqual({ vcpu: 2, memory_mb: 2048 })
    expect(shapeOf('machine', 'x9.huge')).toBeNull()
    expect(neighbour('machine', 't3.medium', -1)).toBe('t3.small')
    expect(neighbour('machine', 'm5.large', -1)).toBeNull()
    expect(neighbour('database', 'db.t3.small', 1)).toBe('db.t3.medium')
    expect(gravitonTwin('t3.medium')).toBe('t4g.medium')
    expect(gravitonTwin('m6i.large')).toBe('m7g.large')
    expect(gravitonTwin('t4g.medium')).toBeNull()
  })

  it('percentile is nearest-rank; evidence counts distinct days and the span', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10)
    expect(percentile([5, 1, 3], 50)).toBe(3)
    expect(percentile([], 95)).toBeNull()
    expect(evidenceDays(samples(15, 0, 0).map((s) => s.at))).toEqual({ days: 15, span_days: 14.9 })
  })

  it('never suggests with less than 14 days of figures', () => {
    const shape = shapeOf('machine', 't3.medium')
    const short = evidenceOf(samples(13, 0.1, 200), shape, { basis: 'x', unsampledMb: 768 })
    expect(short.days).toBe(13)
    expect(suggest({ kind: 'machine', type: 't3.medium', evidence: short, price })).toEqual([])
    // 14 distinct days but a span under 14 days (first and last day partial) is still short.
    const pts = samples(14, 0.1, 200).slice(10)
    const e = evidenceOf(pts, shape, { basis: 'x', unsampledMb: 768 })
    expect(e.days).toBe(14)
    expect(e.span_days).toBeLessThan(14)
    expect(suggest({ kind: 'machine', type: 't3.medium', evidence: e, price })).toEqual([])
  })

  it('an idle machine gets the next size down with its saving; a hot one the next up', () => {
    const shape = shapeOf('machine', 't3.medium')
    // 0.2 vCPU busy (10% of 2), 600 + 768 MB of 4096 (33%).
    const idle = evidenceOf(samples(20, 0.2, 600), shape, { basis: 'x', unsampledMb: 768 })
    expect(idle).toMatchObject({ cpu_p95_pct: 10, memory_mb_p95: 1368, memory_p95_pct: 33.4 })
    const out = suggest({
      kind: 'machine',
      type: 't3.medium',
      evidence: idle,
      price,
      images: 'ready'
    })
    const smaller = out.find((s) => s.kind === 'smaller')
    expect(smaller).toMatchObject({
      id: 'smaller:t3.small',
      to_type: 't3.small',
      saving_monthly_cents: 3037 - 1518,
      apply: 'resize',
      cpu_after_pct: 10,
      memory_after_pct: 66.8
    })
    expect(smaller?.words).toContain('p95 CPU 10%')
    // Graviton: same size, cheaper, images known multi-arch → ready, a new machine.
    expect(out.find((s) => s.kind === 'graviton')).toMatchObject({
      to_type: 't4g.medium',
      images: 'ready',
      apply: 'replace',
      saving_monthly_cents: 3037 - 2453
    })

    // Memory that would not fit the smaller size under 80%: no smaller suggestion.
    const tight = evidenceOf(samples(20, 0.2, 1100), shape, { basis: 'x', unsampledMb: 768 })
    expect(
      suggest({ kind: 'machine', type: 't3.medium', evidence: tight, price }).map((s) => s.kind)
    ).toEqual(['graviton'])

    // 1.8 of 2 vCPU busy (90%): one size up, at a cost.
    const hot = evidenceOf(samples(20, 1.8, 1000), shape, { basis: 'x', unsampledMb: 768 })
    const up = suggest({
      kind: 'machine',
      type: 't3.medium',
      evidence: hot,
      price,
      images: 'check'
    })
    expect(up.find((s) => s.kind === 'larger')).toMatchObject({
      to_type: 't3.large',
      saving_monthly_cents: 3037 - 6074
    })
    expect(up.find((s) => s.kind === 'graviton')?.images).toBe('check')
    expect(up.find((s) => s.kind === 'graviton')?.words).toContain('Check your images first')
  })

  it('a spot machine is resized by a new machine; the RDS uses its own shape', () => {
    const shape = shapeOf('machine', 't3.medium')
    const idle = evidenceOf(samples(20, 0.2, 600), shape, { basis: 'x', unsampledMb: 768 })
    const s = suggest({ kind: 'machine', type: 't3.medium', evidence: idle, price, spot: true })
    expect(s.find((x) => x.kind === 'smaller')?.apply).toBe('replace')

    const dbShape = shapeOf('database', 'db.t3.medium')
    const db = evidenceOf(samples(15, 0.1, 500), dbShape, { basis: 'cw', unsampledMb: 0 })
    expect(suggest({ kind: 'database', type: 'db.t3.medium', evidence: db, price })).toEqual([
      expect.objectContaining({ kind: 'smaller', to_type: 'db.t3.small', apply: 'resize' })
    ])
  })
})

describe('spot prices', () => {
  it('averages the newest price per zone', () => {
    expect(
      averageNewestSpotPrice([
        { zone: 'us-east-1a', price: 0.02, at: '2026-11-30T10:00:00Z' },
        { zone: 'us-east-1a', price: 0.05, at: '2026-11-29T10:00:00Z' },
        { zone: 'us-east-1b', price: 0.03, at: '2026-11-30T09:00:00Z' },
        { zone: '', price: 9, at: 'x' }
      ])
    ).toBe(0.025)
    expect(averageNewestSpotPrice([])).toBeNull()
  })

  it('the saving against on demand, never negative, unknown when a price is missing', () => {
    const s = spotSavingOf(3037, 0.0125)
    expect(s).toMatchObject({
      spot_monthly_cents: 913,
      saving_monthly_cents: 3037 - 913,
      saving_pct: 70
    })
    expect(s.words).toMatch(/70% off/)
    expect(spotSavingOf(500, 1).saving_monthly_cents).toBe(0)
    expect(spotSavingOf(3037, null)).toMatchObject({ saving_monthly_cents: null, saving_pct: null })
    expect(spotSavingOf(null, 0.01).words).toMatch(/not known/)
  })
})

describe('spot watch judgement', () => {
  it('running or starting is running; stopped, stopping, terminated or gone is interrupted', () => {
    expect(judgeSpot({ status: 'running', reason: null }).state).toBe('running')
    expect(judgeSpot({ status: 'pending', reason: null }).state).toBe('running')
    expect(judgeSpot({ status: 'stopped', reason: 'Server.SpotInstanceShutdown' })).toEqual({
      state: 'interrupted',
      instance_state: 'stopped',
      reason: 'Server.SpotInstanceShutdown'
    })
    expect(judgeSpot(null)).toEqual({ state: 'interrupted', instance_state: 'gone', reason: null })
  })
})

describe('location plan with a spot machine', () => {
  const deps = (over: Partial<LocationPlanDeps> = {}): LocationPlanDeps => ({
    resolveAmi: vi.fn(async () => 'ami-0b2b2b2b'),
    readZone: vi.fn(async () => ({ connectionId: 1, domain: 'apps.example.com', private: false })),
    readNetwork: vi.fn(async () => ({
      zones: [
        { name: 'us-east-1a', type: 'availability-zone' },
        { name: 'us-east-1b', type: 'availability-zone' }
      ],
      subnets: []
    })),
    estimate: vi.fn(async (ops) => ({
      monthly_cents: 3037,
      lines: ops.map(() => ({ label: 'aws.ec2_instance nvr-east', monthly_cents: 3037 }))
    })),
    keyTaken: vi.fn(async () => false),
    unreleasedImages: vi.fn(() => []),
    spotPrice: vi.fn(async () => 0.0125),
    ...over
  })
  const input: LocationInput = {
    key: 'east',
    name: 'East',
    connection_id: 1,
    region: 'us-east-1',
    network: { cidr: '10.40.0.0/16' },
    instance_type: 't3.medium',
    root_volume_gb: 30,
    zone_resource_id: 7,
    tls_mode: 'letsencrypt',
    acme_email: 'ops@example.com',
    hub_cidrs: ['203.0.113.7/32']
  }

  it('an on-demand plan has no market anywhere and hashes as before', async () => {
    const a = await planLocation(input, deps())
    const b = await planLocation({ ...input }, deps())
    expect(a.input.market).toBeUndefined()
    const box = a.steps.find((s) => s.key === 'machine')?.ops[0]
    expect(box?.fields?.market).toBeUndefined()
    expect(a.spot).toBeUndefined()
    expect(a.plan_hash).toBe(b.plan_hash)
  })

  it('a spot plan puts market spot on the instance, shows the saving, hashes differently', async () => {
    const od = await planLocation(input, deps())
    const sp = await planLocation({ ...input, market: 'spot' }, deps())
    expect(sp.input.market).toBe('spot')
    expect(sp.steps.find((s) => s.key === 'machine')?.ops[0]?.fields?.market).toBe('spot')
    expect(sp.spot).toMatchObject({ on_demand_monthly_cents: 3037, saving_pct: 70 })
    expect(sp.plan_hash).not.toBe(od.plan_hash)
    // A spot price read that fails still plans; the saving is unknown.
    const blind = await planLocation(
      { ...input, market: 'spot' },
      deps({ spotPrice: vi.fn(async () => Promise.reject(new Error('throttled'))) })
    )
    expect(blind.spot?.saving_monthly_cents).toBeNull()
  })

  it('refuses any other market value', async () => {
    await expect(
      planLocation({ ...input, market: 'reserved' as never }, deps())
    ).rejects.toMatchObject({ code: 'BAD_INPUT' })
  })
})
