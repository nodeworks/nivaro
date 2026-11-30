import {
  ACTIONS,
  type ActionKey,
  type ArgSpec,
  type Args,
  type ArgType,
  type ArgValue,
  checkArg,
  isActionKey
} from './actions.js'

/**
 * Runbook definitions and run parameters (Hub program 2, idea #18). Pure.
 *
 * A runbook: key, name, scope (app / environment, null = any), up to MAX_PARAMS typed parameters,
 * up to MAX_STEPS steps — each an action from the registry with its arguments bound to a literal
 * or to a parameter (`{"param": "replicas"}`) — an audience, optional second-person approval, a
 * cooldown and a starts-per-hour cap.
 */

export const MAX_STEPS = 12
export const MAX_PARAMS = 8
export const AUDIENCES = ['admins', 'owners', 'on_call'] as const
export type Audience = (typeof AUDIENCES)[number]
export const BUILTIN_PREFIX = 'builtin-'

export interface ParamDef {
  name: string
  label: string
  type: ArgType
  required: boolean
  min?: number
  max?: number
  max_length?: number
  options?: string[]
  default?: ArgValue
  help?: string
}

export type Binding = ArgValue | { param: string }

export interface StepDef {
  action: ActionKey
  args: Record<string, Binding>
  /** `stop` (default): the runbook stops at a failed step; `continue`: it goes on. */
  on_fail: 'stop' | 'continue'
  /**
   * `skip`: a person who may not run this step (an owner, for an administrators-only action) runs
   * the rest and this step is skipped for them, said so in the plan; default `block` (the plan
   * refuses RUNBOOK_STEP_NOT_ALLOWED).
   */
  if_not_allowed?: 'block' | 'skip'
}

export interface RunbookDef {
  key: string
  name: string
  description: string | null
  app_id: number | null
  environment_id: number | null
  params: ParamDef[]
  steps: StepDef[]
  audience: Audience[]
  approval: boolean
  cooldown_minutes: number
  max_per_hour: number
  enabled: boolean
  builtin: boolean
  rev: number
  id: number | null
}

export type RunbookInput = Omit<RunbookDef, 'builtin' | 'rev' | 'id'>

const KEY_RE = /^[a-z][a-z0-9-]{1,63}$/
const PARAM_RE = /^[a-z][a-z0-9_]{0,31}$/
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

const intIn = (v: unknown, lo: number, hi: number, fallback: number): number | null => {
  if (v === undefined || v === null || v === '') return fallback
  const n = Number(v)
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null
}

function paramSpec(p: ParamDef): ArgSpec {
  return {
    name: p.name,
    label: p.label,
    type: p.type,
    required: p.required,
    ...(p.min != null ? { min: p.min } : {}),
    ...(p.max != null ? { max: p.max } : {}),
    ...(p.max_length != null ? { max_length: p.max_length } : {}),
    ...(p.options ? { options: p.options } : {})
  }
}

function validateParam(raw: unknown, i: number): ParamDef | { error: string } {
  if (!isObj(raw)) return { error: `params[${i}] is an object` }
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!PARAM_RE.test(name))
    return { error: `params[${i}].name is lower-case letters, digits and _ (at most 32)` }
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : name
  if (label.length > 80) return { error: `${name}: label is at most 80 characters` }
  const type = raw.type
  if (type !== 'int' && type !== 'text' && type !== 'choice' && type !== 'version')
    return { error: `${name}: type is int, text, choice or version` }
  const p: ParamDef = { name, label, type, required: raw.required !== false }
  if (type === 'int') {
    for (const k of ['min', 'max'] as const) {
      if (raw[k] == null || raw[k] === '') continue
      const n = Number(raw[k])
      if (!Number.isInteger(n) || Math.abs(n) > 1_000_000)
        return { error: `${name}: ${k} is a whole number` }
      p[k] = n
    }
    if (p.min != null && p.max != null && p.min > p.max)
      return { error: `${name}: min is at most max` }
  }
  if (type === 'choice') {
    const opts = Array.isArray(raw.options)
      ? raw.options.map((o) => (typeof o === 'string' ? o.trim() : '')).filter(Boolean)
      : []
    if (!opts.length || opts.length > 20 || opts.some((o) => o.length > 64))
      return { error: `${name}: options is a list of 1 to 20 short words` }
    if (new Set(opts).size !== opts.length) return { error: `${name}: an option is listed twice` }
    p.options = opts
  }
  if (type === 'text') {
    const ml = intIn(raw.max_length, 1, 280, 200)
    if (ml === null) return { error: `${name}: max_length is 1 to 280` }
    p.max_length = ml
  }
  if (typeof raw.help === 'string' && raw.help.trim()) p.help = raw.help.trim().slice(0, 200)
  if (raw.default !== undefined && raw.default !== null && raw.default !== '') {
    const d = checkArg(paramSpec(p), raw.default)
    if ('error' in d) return { error: `${name}: default — ${d.error}` }
    p.default = d.value
  }
  return p
}

/** A parameter may fill an argument when the kinds agree (text fills text, int fills int…). */
function bindable(param: ParamDef, arg: ArgSpec): string | null {
  if (param.type !== arg.type)
    return `${param.name} is ${param.type} but ${arg.label} needs ${arg.type}`
  if (arg.type === 'choice' && (param.options ?? []).some((o) => !(arg.options ?? []).includes(o)))
    return `${param.name}'s options must be among ${(arg.options ?? []).join(', ')}`
  return null
}

function validateStep(raw: unknown, i: number, params: ParamDef[]): StepDef | { error: string } {
  if (!isObj(raw)) return { error: `steps[${i}] is an object` }
  if (!isActionKey(raw.action)) return { error: `steps[${i}].action names no Hub action` }
  const action = ACTIONS[raw.action]
  const args: Record<string, Binding> = {}
  const given = isObj(raw.args) ? raw.args : {}
  for (const k of Object.keys(given))
    if (!action.args.some((a) => a.name === k))
      return { error: `steps[${i}] (${action.label}): no argument ${k}` }
  for (const spec of action.args) {
    const v = given[spec.name]
    if (v === undefined || v === null || v === '') {
      if (spec.required && spec.default === undefined)
        return { error: `steps[${i}] (${action.label}): ${spec.label} is required` }
      continue
    }
    if (isObj(v)) {
      const p = params.find((x) => x.name === v.param)
      if (!p) return { error: `steps[${i}] (${action.label}): no parameter ${String(v.param)}` }
      const why = bindable(p, spec)
      if (why) return { error: `steps[${i}] (${action.label}): ${why}` }
      args[spec.name] = { param: p.name }
      continue
    }
    const c = checkArg(spec, v)
    if ('error' in c) return { error: `steps[${i}] (${action.label}): ${c.error}` }
    args[spec.name] = c.value
  }
  return {
    action: raw.action,
    args,
    on_fail: raw.on_fail === 'continue' ? 'continue' : 'stop',
    ...(raw.if_not_allowed === 'skip' ? { if_not_allowed: 'skip' as const } : {})
  }
}

/** A runbook an administrator saves. `keyOptional` for a PATCH that keeps the stored key. */
export function validateRunbook(b: Record<string, unknown>): RunbookInput | { error: string } {
  const key = typeof b.key === 'string' ? b.key.trim() : ''
  if (!KEY_RE.test(key))
    return {
      error: 'key is lower-case letters, digits and dashes (2 to 64), starting with a letter'
    }
  if (key.startsWith(BUILTIN_PREFIX))
    return { error: `keys starting ${BUILTIN_PREFIX} belong to the built-in library` }
  const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : ''
  if (!name || name.length > 120) return { error: 'name is 1 to 120 characters' }
  const description =
    typeof b.description === 'string' && b.description.trim()
      ? b.description.trim().slice(0, 1000)
      : null
  const id = (v: unknown, what: string): number | null | { error: string } => {
    if (v == null || v === '') return null
    const n = Number(v)
    return Number.isSafeInteger(n) && n > 0 ? n : { error: `${what} is an id or null` }
  }
  const appId = id(b.app_id, 'app_id')
  if (isObj(appId)) return appId
  const envId = id(b.environment_id, 'environment_id')
  if (isObj(envId)) return envId
  if (envId != null && appId == null)
    return { error: 'a runbook for one environment names its app too' }

  const rawParams = Array.isArray(b.params) ? b.params : []
  if (rawParams.length > MAX_PARAMS) return { error: `at most ${MAX_PARAMS} parameters` }
  const params: ParamDef[] = []
  for (let i = 0; i < rawParams.length; i++) {
    const p = validateParam(rawParams[i], i)
    if ('error' in p) return p
    if (params.some((x) => x.name === p.name))
      return { error: `parameter ${p.name} is listed twice` }
    params.push(p)
  }
  const rawSteps = Array.isArray(b.steps) ? b.steps : []
  if (!rawSteps.length || rawSteps.length > MAX_STEPS)
    return { error: `steps is a list of 1 to ${MAX_STEPS} actions` }
  const steps: StepDef[] = []
  for (let i = 0; i < rawSteps.length; i++) {
    const s = validateStep(rawSteps[i], i, params)
    if ('error' in s) return s
    steps.push(s)
  }
  const unused = params.filter(
    (p) => !steps.some((s) => Object.values(s.args).some((v) => isObj(v) && v.param === p.name))
  )
  if (unused.length) return { error: `parameter ${unused[0].name} is used by no step` }

  const rawAud = Array.isArray(b.audience) ? b.audience : ['admins']
  const audience = [...new Set(rawAud.filter((a): a is Audience => AUDIENCES.includes(a as never)))]
  if (!audience.length || audience.length !== rawAud.length)
    return { error: 'audience is a list of admins, owners and on_call' }
  const cooldown = intIn(b.cooldown_minutes, 0, 1440, 5)
  if (cooldown === null) return { error: 'cooldown_minutes is 0 to 1440' }
  const perHour = intIn(b.max_per_hour, 1, 60, 6)
  if (perHour === null) return { error: 'max_per_hour is 1 to 60' }
  return {
    key,
    name,
    description,
    app_id: appId,
    environment_id: envId,
    params,
    steps,
    audience,
    approval: b.approval === true,
    cooldown_minutes: cooldown,
    max_per_hour: perHour,
    enabled: b.enabled !== false
  }
}

/** The values a run uses: what the person sent, else defaults; each checked against its type. */
export function resolveParams(
  def: Pick<RunbookDef, 'params'>,
  input: unknown
): Record<string, ArgValue> | { error: string } {
  const given = isObj(input) ? input : {}
  for (const k of Object.keys(given))
    if (!def.params.some((p) => p.name === k)) return { error: `no parameter ${k}` }
  const out: Record<string, ArgValue> = {}
  for (const p of def.params) {
    const v = given[p.name]
    if (v === undefined || v === null || v === '') {
      if (p.default !== undefined) out[p.name] = p.default
      else if (p.required) return { error: `${p.label} is required` }
      continue
    }
    const c = checkArg(paramSpec(p), v)
    if ('error' in c) return c
    out[p.name] = c.value
  }
  return out
}

/** One step's arguments with every parameter filled in, checked against the action's types. */
export function stepArgs(
  step: StepDef,
  values: Record<string, ArgValue>
): Args | { error: string } {
  const action = ACTIONS[step.action]
  const out: Args = {}
  for (const spec of action.args) {
    const b = step.args[spec.name]
    let v: unknown = b
    if (isObj(b)) v = values[(b as { param: string }).param]
    if (v === undefined || v === null || v === '') {
      if (spec.default !== undefined) {
        out[spec.name] = spec.default
        continue
      }
      if (spec.required) return { error: `${action.label}: ${spec.label} is required` }
      continue
    }
    const c = checkArg(spec, v)
    if ('error' in c) return { error: `${action.label}: ${c.error}` }
    out[spec.name] = c.value
  }
  return out
}
