import { randomBytes } from 'node:crypto'
import { httpPathOk } from './checks.js'

/**
 * Hub browser journeys, the pure part: what a journey may hold and how it is validated. A journey is
 * a short list of steps of a CLOSED set of kinds with plain-text fields — never a selector, a script
 * or a URL to another host. The Hub builds every locator itself from a role + name, a visible text
 * or a field label (journey-browser.ts), so nothing a person typed is ever run as code.
 *
 *  goto         open a path on the environment (`path`, starts with /)
 *  sign_in      from here on the browser acts as the environment's Hub smoke account
 *  click        click an element: by role + name (button, link, tab…) or by its visible text
 *  fill         type `value` into a field found by its label (or placeholder)
 *  submit       press Enter in a field found by its label (or in the field that has focus)
 *  wait_text    wait until a text shows on the page
 *  expect_text  the page shows a text now (or, with `absent`, does not)
 *  expect_url   the address is a path on the environment (exact, starts with, or contains)
 *  screenshot   keep a picture of the page (`label`)
 *
 * `fill` and `submit` are the steps that can send something a person typed; a journey with either
 * is not read-only (writeSteps) — on a production environment it needs an administrator's
 * "writes allowed" mark with a reason.
 */

export type StepKind =
  | 'goto'
  | 'sign_in'
  | 'click'
  | 'fill'
  | 'submit'
  | 'wait_text'
  | 'expect_text'
  | 'expect_url'
  | 'screenshot'

export const STEP_KINDS: readonly StepKind[] = [
  'goto',
  'sign_in',
  'click',
  'fill',
  'submit',
  'wait_text',
  'expect_text',
  'expect_url',
  'screenshot'
]

/** The roles a click may name (what people click in Nivaro's screens). */
export const CLICK_ROLES = [
  'button',
  'link',
  'tab',
  'menuitem',
  'checkbox',
  'radio',
  'option',
  'switch',
  'row',
  'cell',
  'heading',
  'combobox'
] as const
export type ClickRole = (typeof CLICK_ROLES)[number]

export interface StepTarget {
  /** role: an element of `role` named `name`; text: the element showing `name`; label: a field named `name`. */
  by: 'role' | 'text' | 'label'
  role?: ClickRole
  name: string
}

export interface JourneyStep {
  id: string
  kind: StepKind
  path?: string
  target?: StepTarget
  value?: string
  text?: string
  absent?: boolean
  match?: 'exact' | 'starts' | 'contains'
  label?: string
  /** How long this step may wait (ms); default STEP_TIMEOUT_MS. */
  timeout_ms?: number
}

export type OnFail = 'notify' | 'rollback'
export type AlertRule = 'notify' | 'page' | 'incident'
export type Viewport = 'desktop' | 'phone'

export interface JourneyInput {
  name: string
  enabled: boolean
  steps: JourneyStep[]
  viewport: Viewport
  max_seconds: number
  after_deploys: boolean
  settle_seconds: number
  schedule_minutes: number | null
  on_fail: OnFail
  alert: AlertRule
  alert_after: number
  writes_allowed: boolean
  writes_reason: string | null
}

export const MAX_STEPS = 25
export const MAX_JOURNEYS_PER_ENV = 5
export const STEP_TIMEOUT_MS = 10_000
export const MIN_SCHEDULE_MINUTES = 5
const TEXT_MAX = 200

export const newStepId = () => randomBytes(4).toString('hex')

type Fail = { error: string }

const intIn = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v
  return typeof n === 'number' && Number.isInteger(n) && n >= lo && n <= hi ? n : null
}

/** Plain one-line text: trimmed, inner whitespace folded, no control characters, ≤ max. */
export function plainText(v: unknown, max = TEXT_MAX): string | null {
  if (typeof v !== 'string') return null
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(v)) return null
  const t = v.replace(/\s+/g, ' ').trim()
  return t && t.length <= max ? t : null
}

function target(raw: unknown, kind: StepKind, at: string): StepTarget | Fail | null {
  if (raw == null) return null
  const t = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const name = plainText(t.name, 120)
  if (!name) return { error: `${at}: name what to find (at most 120 characters)` }
  const by = t.by
  if (kind === 'click') {
    if (by === 'text') return { by: 'text', name }
    if (by !== 'role') return { error: `${at}: a click finds an element by its role or its text` }
    if (!CLICK_ROLES.includes(t.role as ClickRole))
      return { error: `${at}: the role is one of ${CLICK_ROLES.join(', ')}` }
    return { by: 'role', role: t.role as ClickRole, name }
  }
  // fill / submit: a field by its label (or placeholder).
  if (by != null && by !== 'label') return { error: `${at}: a field is found by its label` }
  return { by: 'label', name }
}

function oneStep(raw: unknown, i: number): JourneyStep | Fail {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const at = `Step ${i + 1}`
  const kind = s.kind as StepKind
  if (!STEP_KINDS.includes(kind)) return { error: `${at}: unknown kind of step` }
  const id = typeof s.id === 'string' && /^[a-f0-9]{8}$/.test(s.id) ? s.id : newStepId()
  const out: JourneyStep = { id, kind }
  if (s.timeout_ms != null && s.timeout_ms !== '') {
    const ms = intIn(s.timeout_ms, 500, 30_000)
    if (ms == null) return { error: `${at}: the wait is 500 to 30000 ms` }
    out.timeout_ms = ms
  }
  switch (kind) {
    case 'goto': {
      const path = httpPathOk(s.path)
      if (!path) return { error: `${at}: the path starts with / and stays on the environment` }
      out.path = path
      return out
    }
    case 'sign_in':
      return out
    case 'click': {
      const t = target(s.target, kind, at)
      if (!t) return { error: `${at}: say what to click` }
      if ('error' in t) return t
      out.target = t
      return out
    }
    case 'fill': {
      const t = target(s.target, kind, at)
      if (!t) return { error: `${at}: name the field by its label` }
      if ('error' in t) return t
      out.target = t
      if (typeof s.value !== 'string' || s.value.length > TEXT_MAX)
        return { error: `${at}: the text to type is at most ${TEXT_MAX} characters` }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
      if (/[\u0000-\u001f\u007f]/.test(s.value))
        return { error: `${at}: the text to type is one plain line` }
      out.value = s.value
      return out
    }
    case 'submit': {
      const t = target(s.target, kind, at)
      if (t && 'error' in t) return t
      if (t) out.target = t
      return out
    }
    case 'wait_text':
    case 'expect_text': {
      const text = plainText(s.text)
      if (!text) return { error: `${at}: the text is one line of at most ${TEXT_MAX} characters` }
      out.text = text
      if (kind === 'expect_text' && s.absent === true) out.absent = true
      return out
    }
    case 'expect_url': {
      const match = s.match == null || s.match === '' ? 'starts' : s.match
      if (match !== 'exact' && match !== 'starts' && match !== 'contains')
        return { error: `${at}: the match is exact, starts or contains` }
      const p = match === 'contains' ? plainText(s.path, 300) : httpPathOk(s.path)
      if (!p) return { error: `${at}: the path starts with / (or, for contains, is short text)` }
      out.path = p
      out.match = match
      return out
    }
    case 'screenshot': {
      const label = s.label == null || s.label === '' ? null : plainText(s.label, 80)
      if (s.label != null && s.label !== '' && !label)
        return { error: `${at}: the picture's label is at most 80 characters` }
      if (label) out.label = label
      return out
    }
  }
}

/** Whether the steps can send something a person typed (fill or submit). */
export function writeSteps(steps: Pick<JourneyStep, 'kind'>[]): number {
  return steps.filter((s) => s.kind === 'fill' || s.kind === 'submit').length
}

/** Validates the steps of a journey. */
export function validateSteps(list: unknown): JourneyStep[] | Fail {
  if (!Array.isArray(list) || list.length === 0) return { error: 'Add at least one step' }
  if (list.length > MAX_STEPS) return { error: `A journey holds at most ${MAX_STEPS} steps` }
  const out: JourneyStep[] = []
  const ids = new Set<string>()
  for (const [i, raw] of list.entries()) {
    const s = oneStep(raw, i)
    if ('error' in s) return s
    if (ids.has(s.id)) s.id = newStepId()
    ids.add(s.id)
    out.push(s)
  }
  if (!out.some((s) => s.kind === 'goto'))
    return { error: 'A journey opens a page first: add a “Go to” step' }
  if (out[0].kind !== 'goto' && out[0].kind !== 'sign_in')
    return { error: 'Start with “Go to” (or “Sign in”, then “Go to”)' }
  return out
}

/** Validates a journey body (PUT / POST). */
export function validateJourney(b: Record<string, unknown>): JourneyInput | Fail {
  const name = plainText(b.name, 120)
  if (!name) return { error: 'Name the journey (at most 120 characters)' }
  const steps = validateSteps(b.steps)
  if ('error' in steps) return steps
  const viewport = b.viewport == null || b.viewport === '' ? 'desktop' : b.viewport
  if (viewport !== 'desktop' && viewport !== 'phone')
    return { error: 'viewport is desktop or phone' }
  const maxSeconds =
    b.max_seconds == null || b.max_seconds === '' ? 60 : intIn(b.max_seconds, 10, 120)
  if (maxSeconds == null) return { error: 'max_seconds is 10 to 120' }
  const settle =
    b.settle_seconds == null || b.settle_seconds === '' ? 30 : intIn(b.settle_seconds, 0, 600)
  if (settle == null) return { error: 'settle_seconds is 0 to 600' }
  let schedule: number | null = null
  if (b.schedule_minutes != null && b.schedule_minutes !== '' && b.schedule_minutes !== 0) {
    schedule = intIn(b.schedule_minutes, MIN_SCHEDULE_MINUTES, 1440)
    if (schedule == null)
      return { error: `schedule_minutes is ${MIN_SCHEDULE_MINUTES} to 1440, or empty for none` }
  }
  const afterDeploys = b.after_deploys !== false
  if (!afterDeploys && schedule == null)
    return { error: 'A journey runs after deploys, on a schedule, or both' }
  const onFail = b.on_fail == null || b.on_fail === '' ? 'notify' : b.on_fail
  if (onFail !== 'notify' && onFail !== 'rollback')
    return { error: 'on_fail is notify or rollback' }
  const alert = b.alert == null || b.alert === '' ? 'notify' : b.alert
  if (alert !== 'notify' && alert !== 'page' && alert !== 'incident')
    return { error: 'alert is notify, page or incident' }
  const alertAfter = b.alert_after == null || b.alert_after === '' ? 2 : intIn(b.alert_after, 1, 10)
  if (alertAfter == null) return { error: 'alert_after is 1 to 10 failed runs in a row' }
  const writesAllowed = b.writes_allowed === true
  let reason: string | null = null
  if (writesAllowed) {
    reason = plainText(b.writes_reason, 500)
    if (!reason || reason.length < 10)
      return { error: 'Say why this journey may type and submit (at least 10 characters)' }
  }
  return {
    name,
    enabled: b.enabled !== false,
    steps,
    viewport,
    max_seconds: maxSeconds,
    after_deploys: afterDeploys,
    settle_seconds: settle,
    schedule_minutes: schedule,
    on_fail: onFail,
    alert,
    alert_after: alertAfter,
    writes_allowed: writesAllowed,
    writes_reason: reason
  }
}

/**
 * Why a journey may not run (or be saved) against this environment, or null. A production
 * environment takes only read-only journeys unless an administrator marked it writes allowed.
 */
export function productionRefusal(
  j: Pick<JourneyInput, 'steps' | 'writes_allowed'>,
  production: boolean
): { code: string; message: string } | null {
  if (!production || j.writes_allowed) return null
  const n = writeSteps(j.steps)
  if (!n) return null
  return {
    code: 'JOURNEY_WRITES_ON_PRODUCTION',
    message: `This is a production environment: a journey here is read-only, and this one has ${n} step${
      n === 1 ? '' : 's'
    } that type or submit. Remove them, or have an administrator mark it “writes allowed” with a reason.`
  }
}

/** Parses stored steps; anything malformed is dropped (the save validated them). */
export function stepsFromJson(raw: unknown): JourneyStep[] {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(v)) return []
    const out: JourneyStep[] = []
    for (const [i, s] of v.entries()) {
      const ok = oneStep(s, i)
      if (!('error' in ok)) out.push(ok)
    }
    return out
  } catch {
    return []
  }
}

/** A short plain description of one step (run logs, notices). Never holds a fill value. */
export function stepWords(s: JourneyStep): string {
  const t = s.target
  const what = t ? (t.by === 'role' ? `${t.role} “${t.name}”` : `“${t.name}”`) : ''
  switch (s.kind) {
    case 'goto':
      return `Go to ${s.path}`
    case 'sign_in':
      return 'Sign in as the smoke account'
    case 'click':
      return `Click ${what}`
    case 'fill':
      return `Fill ${what}`
    case 'submit':
      return t ? `Submit ${what}` : 'Submit'
    case 'wait_text':
      return `Wait for “${s.text}”`
    case 'expect_text':
      return s.absent ? `Expect no “${s.text}”` : `Expect “${s.text}”`
    case 'expect_url':
      return `Expect the address ${s.match === 'exact' ? 'to be' : s.match === 'contains' ? 'to contain' : 'to start with'} ${s.path}`
    case 'screenshot':
      return s.label ? `Picture: ${s.label}` : 'Picture'
  }
}
