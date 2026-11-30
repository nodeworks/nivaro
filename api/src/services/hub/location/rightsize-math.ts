// Hub deploy location (AWS), right-sizing (Hub program 2, loccost): the pure part. A catalog of
// the instance types a location uses (vCPUs, memory), the 95th percentile, the 14-day rule and
// the suggestion rules. No reads here: rightsize.ts gathers the samples and the prices.
//
//   smaller   p95 CPU < 30 % and p95 memory < 45 % of the machine, and the load fits the next
//             size down under 70 % CPU and 80 % memory there
//   larger    p95 CPU > 85 % or p95 memory > 90 % → the next size up
//   graviton  an x86 type whose family has an Arm (Graviton) twin of the same size, cheaper;
//             "ready" only when every image the location runs is a multi-arch index, else
//             "check your images first"
//
// Never with less than 14 days of evidence: at least 14 distinct UTC days with samples AND 14 days
// between the first and the last.

export const MIN_DAYS = 14
/** What runs on a location box beside the sampled app processes (agent, Traefik, Redis, OS). */
export const UNSAMPLED_MEMORY_MB = 768

export const SMALLER_BELOW_CPU = 30
export const SMALLER_BELOW_MEMORY = 45
export const FIT_CPU = 70
export const FIT_MEMORY = 80
export const LARGER_ABOVE_CPU = 85
export const LARGER_ABOVE_MEMORY = 90

const SIZES = ['nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge', '4xlarge']

type Shape = { vcpu: number; memory_mb: number }

const T_SHAPES: Record<string, Shape> = {
  nano: { vcpu: 2, memory_mb: 512 },
  micro: { vcpu: 2, memory_mb: 1024 },
  small: { vcpu: 2, memory_mb: 2048 },
  medium: { vcpu: 2, memory_mb: 4096 },
  large: { vcpu: 2, memory_mb: 8192 },
  xlarge: { vcpu: 4, memory_mb: 16384 },
  '2xlarge': { vcpu: 8, memory_mb: 32768 }
}
const M_SHAPES: Record<string, Shape> = {
  large: { vcpu: 2, memory_mb: 8192 },
  xlarge: { vcpu: 4, memory_mb: 16384 },
  '2xlarge': { vcpu: 8, memory_mb: 32768 },
  '4xlarge': { vcpu: 16, memory_mb: 65536 }
}
const C_SHAPES: Record<string, Shape> = {
  large: { vcpu: 2, memory_mb: 4096 },
  xlarge: { vcpu: 4, memory_mb: 8192 },
  '2xlarge': { vcpu: 8, memory_mb: 16384 },
  '4xlarge': { vcpu: 16, memory_mb: 32768 }
}
const R_SHAPES: Record<string, Shape> = {
  large: { vcpu: 2, memory_mb: 16384 },
  xlarge: { vcpu: 4, memory_mb: 32768 },
  '2xlarge': { vcpu: 8, memory_mb: 65536 },
  '4xlarge': { vcpu: 16, memory_mb: 131072 }
}

/** EC2 families the Hub knows the shapes of, and their Graviton twin (null = already Arm). */
const EC2_FAMILIES: Record<string, { shapes: Record<string, Shape>; arm: string | null }> = {
  t3: { shapes: T_SHAPES, arm: 't4g' },
  t3a: { shapes: T_SHAPES, arm: 't4g' },
  t4g: { shapes: T_SHAPES, arm: null },
  m5: { shapes: M_SHAPES, arm: 'm7g' },
  m6i: { shapes: M_SHAPES, arm: 'm7g' },
  m6a: { shapes: M_SHAPES, arm: 'm7g' },
  m7i: { shapes: M_SHAPES, arm: 'm7g' },
  m6g: { shapes: M_SHAPES, arm: null },
  m7g: { shapes: M_SHAPES, arm: null },
  c5: { shapes: C_SHAPES, arm: 'c7g' },
  c6i: { shapes: C_SHAPES, arm: 'c7g' },
  c7i: { shapes: C_SHAPES, arm: 'c7g' },
  c6g: { shapes: C_SHAPES, arm: null },
  c7g: { shapes: C_SHAPES, arm: null },
  r5: { shapes: R_SHAPES, arm: 'r7g' },
  r6i: { shapes: R_SHAPES, arm: 'r7g' },
  r7i: { shapes: R_SHAPES, arm: 'r7g' },
  r6g: { shapes: R_SHAPES, arm: null },
  r7g: { shapes: R_SHAPES, arm: null }
}

/** RDS classes (db.<family>.<size>) the Hub knows the shapes of. */
const RDS_FAMILIES: Record<string, Record<string, Shape>> = {
  t3: T_SHAPES,
  t4g: T_SHAPES,
  m5: M_SHAPES,
  m6g: M_SHAPES,
  m6i: M_SHAPES,
  m7g: M_SHAPES,
  r5: R_SHAPES,
  r6g: R_SHAPES,
  r6i: R_SHAPES,
  r7g: R_SHAPES
}

export type TargetKind = 'machine' | 'database'

function split(kind: TargetKind, type: string): { family: string; size: string } | null {
  const parts = type.split('.')
  if (kind === 'database') {
    if (parts.length !== 3 || parts[0] !== 'db') return null
    return { family: parts[1], size: parts[2] }
  }
  if (parts.length !== 2) return null
  return { family: parts[0], size: parts[1] }
}

const shapesOf = (kind: TargetKind, family: string) =>
  kind === 'database' ? RDS_FAMILIES[family] : EC2_FAMILIES[family]?.shapes

/** The vCPUs and memory of a known type; null for one the Hub does not know. */
export function shapeOf(kind: TargetKind, type: string): Shape | null {
  const s = split(kind, type)
  return (s && shapesOf(kind, s.family)?.[s.size]) ?? null
}

/** The next size down (-1) or up (+1) in the same family; null when there is none. */
export function neighbour(kind: TargetKind, type: string, step: -1 | 1): string | null {
  const s = split(kind, type)
  const shapes = s && shapesOf(kind, s.family)
  if (!s || !shapes) return null
  const known = SIZES.filter((x) => shapes[x])
  const i = known.indexOf(s.size)
  const next = i < 0 ? undefined : known[i + step]
  if (!next) return null
  return kind === 'database' ? `db.${s.family}.${next}` : `${s.family}.${next}`
}

/** The Graviton twin of an x86 EC2 type (same size); null when there is none or it is Arm. */
export function gravitonTwin(type: string): string | null {
  const s = split('machine', type)
  const fam = s && EC2_FAMILIES[s.family]
  if (!s || !fam?.arm) return null
  const twin = EC2_FAMILIES[fam.arm]
  return twin?.shapes[s.size] ? `${fam.arm}.${s.size}` : null
}

/** Nearest-rank percentile of the finite values (null for none). */
export function percentile(values: number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const rank = Math.min(v.length, Math.max(1, Math.ceil((p / 100) * v.length)))
  return v[rank - 1]
}

/** Days of evidence: distinct UTC days with a sample, and whole days from the first to the last. */
export function evidenceDays(times: Date[]): { days: number; span_days: number } {
  if (!times.length) return { days: 0, span_days: 0 }
  const ms = times.map((t) => t.getTime()).filter(Number.isFinite)
  const days = new Set(ms.map((t) => new Date(t).toISOString().slice(0, 10))).size
  const span = (Math.max(...ms) - Math.min(...ms)) / 86_400_000
  return { days, span_days: Math.floor(span * 10) / 10 }
}

export const enoughEvidence = (e: { days: number; span_days: number }) =>
  e.days >= MIN_DAYS && e.span_days >= MIN_DAYS

export interface Evidence {
  /** Distinct UTC days with samples; span from the first to the last. */
  days: number
  span_days: number
  samples: number
  /** p95 of the load, in vCPUs busy and MB used (the unsampled allowance included). */
  cpu_cores_p95: number | null
  memory_mb_p95: number | null
  /** As a share of the current type, in whole percent. */
  cpu_p95_pct: number | null
  memory_p95_pct: number | null
  /** Where the figures come from, in a sentence. */
  basis: string
}

export interface Suggestion {
  /** Stable id: `<kind>:<to_type>` (dismissals key on it). */
  id: string
  kind: 'smaller' | 'larger' | 'graviton'
  from_type: string
  to_type: string
  monthly_cents_now: number | null
  monthly_cents_after: number | null
  /** Positive = cheaper; negative = a larger type costs more. null = a price is unknown. */
  saving_monthly_cents: number | null
  /** The new type's load share (p95) as it would be there. */
  cpu_after_pct: number | null
  memory_after_pct: number | null
  /** Graviton: every image is multi-arch ("ready"), or some cannot be told ("check"). */
  images?: 'ready' | 'check'
  /** How Apply does it: an in-place type change, or a new machine (another CPU kind needs one). */
  apply: 'resize' | 'replace'
  words: string
}

const pct = (part: number | null, whole: number) =>
  part == null || whole <= 0 ? null : Math.round((part / whole) * 1000) / 10

/** Evidence from per-sample-time load (cores busy, MB used) against the current type's shape. */
export function evidenceOf(
  points: Array<{ at: Date; cores: number | null; memory_mb: number | null }>,
  shape: Shape | null,
  opts: { unsampledMb?: number; basis: string }
): Evidence {
  const { days, span_days } = evidenceDays(points.map((p) => p.at))
  const cores = percentile(
    points.map((p) => p.cores ?? Number.NaN),
    95
  )
  const memRaw = percentile(
    points.map((p) => p.memory_mb ?? Number.NaN),
    95
  )
  const mem = memRaw == null ? null : memRaw + (opts.unsampledMb ?? 0)
  return {
    days,
    span_days,
    samples: points.length,
    cpu_cores_p95: cores == null ? null : Math.round(cores * 1000) / 1000,
    memory_mb_p95: mem == null ? null : Math.round(mem),
    cpu_p95_pct: shape ? pct(cores, shape.vcpu) : null,
    memory_p95_pct: shape ? pct(mem, shape.memory_mb) : null,
    basis: opts.basis
  }
}

const money = (cents: number) => `$${(Math.abs(cents) / 100).toFixed(2)}`

/**
 * The suggestions for one target from its evidence (an empty list when the evidence is short).
 * `price` = the on-demand monthly price of a type in cents (null = unknown); `images` = the
 * location's image verdict for a Graviton move (machines only).
 */
export function suggest(o: {
  kind: TargetKind
  type: string
  evidence: Evidence
  price: (type: string) => number | null
  images?: 'ready' | 'check'
  spot?: boolean
}): Suggestion[] {
  if (!enoughEvidence(o.evidence)) return []
  const shape = shapeOf(o.kind, o.type)
  if (!shape) return []
  const out: Suggestion[] = []
  const cores = o.evidence.cpu_cores_p95
  const mem = o.evidence.memory_mb_p95
  const cpuPct = o.evidence.cpu_p95_pct
  const memPct = o.evidence.memory_p95_pct
  const now = o.price(o.type)
  const make = (kind: Suggestion['kind'], to: string, words: string): Suggestion => {
    const toShape = shapeOf(o.kind, to) as Shape
    const after = o.price(to)
    const saving = now != null && after != null ? now - after : null
    return {
      id: `${kind}:${to}`,
      kind,
      from_type: o.type,
      to_type: to,
      monthly_cents_now: now,
      monthly_cents_after: after,
      saving_monthly_cents: saving,
      cpu_after_pct: pct(cores, toShape.vcpu),
      memory_after_pct: pct(mem, toShape.memory_mb),
      apply: kind === 'graviton' || (o.spot && o.kind === 'machine') ? 'replace' : 'resize',
      words
    }
  }
  const p95 = `p95 CPU ${cpuPct ?? '?'}%, p95 memory ${memPct ?? '?'}% over ${o.evidence.days} days`
  if (
    cpuPct != null &&
    memPct != null &&
    cpuPct < SMALLER_BELOW_CPU &&
    memPct < SMALLER_BELOW_MEMORY
  ) {
    const down = neighbour(o.kind, o.type, -1)
    const ds = down ? shapeOf(o.kind, down) : null
    if (
      down &&
      ds &&
      cores != null &&
      mem != null &&
      (cores / ds.vcpu) * 100 <= FIT_CPU &&
      (mem / ds.memory_mb) * 100 <= FIT_MEMORY
    ) {
      const s = make('smaller', down, '')
      s.words = `Mostly idle (${p95}): ${down} would still run it under ${FIT_CPU}% CPU and ${FIT_MEMORY}% memory${s.saving_monthly_cents != null ? `, about ${money(s.saving_monthly_cents)} a month less` : ''}.`
      out.push(s)
    }
  }
  if (
    (cpuPct != null && cpuPct > LARGER_ABOVE_CPU) ||
    (memPct != null && memPct > LARGER_ABOVE_MEMORY)
  ) {
    const up = neighbour(o.kind, o.type, 1)
    if (up) {
      const s = make('larger', up, '')
      s.words = `Running hot (${p95}): ${up} gives it room${s.saving_monthly_cents != null ? `, about ${money(s.saving_monthly_cents)} a month more` : ''}.`
      out.push(s)
    }
  }
  if (o.kind === 'machine') {
    const twin = gravitonTwin(o.type)
    if (twin) {
      const s = make('graviton', twin, '')
      if (s.saving_monthly_cents == null || s.saving_monthly_cents > 0) {
        s.images = o.images ?? 'check'
        s.words = `${twin} is the Arm (Graviton) machine of the same size${s.saving_monthly_cents != null ? `, about ${money(s.saving_monthly_cents)} a month less` : ''}. It needs a new machine (another CPU kind). ${s.images === 'ready' ? 'Every image this location runs is built for Arm too.' : 'Check your images first: not every image this location runs is known to be built for Arm.'}`
        out.push(s)
      }
    }
  }
  return out
}
