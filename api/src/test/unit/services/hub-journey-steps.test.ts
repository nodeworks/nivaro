import { describe, expect, it } from 'vitest'
import {
  MAX_STEPS,
  productionRefusal,
  stepsFromJson,
  stepWords,
  validateJourney,
  validateSteps,
  writeSteps
} from '../../../services/hub/verify/journey-steps.js'

// Hub browser journeys, the pure part: the closed list of step kinds, their plain-text fields,
// the journey's settings, and the production read-only rule.

const ok = (steps: unknown[], over: Record<string, unknown> = {}) => {
  const j = validateJourney({ name: 'Open projects', steps, ...over })
  if ('error' in j) throw new Error(j.error)
  return j
}
const err = (steps: unknown[], over: Record<string, unknown> = {}) => {
  const j = validateJourney({ name: 'Open projects', steps, ...over })
  return 'error' in j ? j.error : null
}

const WALK = [
  { kind: 'goto', path: '/' },
  { kind: 'sign_in' },
  { kind: 'goto', path: '/collections/projects' },
  { kind: 'click', target: { by: 'role', role: 'button', name: 'Filter' } },
  { kind: 'click', target: { by: 'text', name: 'Open projects' } },
  { kind: 'wait_text', text: 'Projects', timeout_ms: 15000 },
  { kind: 'expect_text', text: 'Something went wrong', absent: true },
  { kind: 'expect_url', path: '/collections/projects' },
  { kind: 'screenshot', label: 'List' }
]

describe('journey steps', () => {
  it('takes a read-only walk with defaults', () => {
    const j = ok(WALK)
    expect(j.steps).toHaveLength(WALK.length)
    expect(j.steps.every((s) => /^[a-f0-9]{8}$/.test(s.id))).toBe(true)
    expect(j).toMatchObject({
      enabled: true,
      viewport: 'desktop',
      max_seconds: 60,
      after_deploys: true,
      settle_seconds: 30,
      schedule_minutes: null,
      on_fail: 'notify',
      alert: 'notify',
      alert_after: 2,
      writes_allowed: false,
      writes_reason: null
    })
    expect(j.steps[7].match).toBe('starts')
    expect(writeSteps(j.steps)).toBe(0)
  })

  it('refuses unknown kinds, scripts in disguise and other hosts', () => {
    expect(err([{ kind: 'evaluate', script: 'alert(1)' }])).toMatch(/unknown kind/)
    expect(err([{ kind: 'goto', path: 'https://evil.example.com/' }])).toMatch(/stays on/)
    expect(err([{ kind: 'goto', path: '//evil.example.com/' }])).toMatch(/stays on/)
    expect(err([{ kind: 'goto', path: '/a/../../etc' }])).toMatch(/stays on/)
    // A click names a role from the list, never a selector.
    expect(
      err([
        { kind: 'goto', path: '/' },
        { kind: 'click', target: { by: 'css', name: '#x' } }
      ])
    ).toMatch(/role or its text/)
    expect(
      err([
        { kind: 'goto', path: '/' },
        { kind: 'click', target: { by: 'role', role: 'iframe', name: 'x' } }
      ])
    ).toMatch(/role is one of/)
    expect(err([{ kind: 'goto', path: '/' }, { kind: 'click' }])).toMatch(/say what to click/)
    expect(
      err([
        { kind: 'goto', path: '/' },
        { kind: 'wait_text', text: 'a\u0007b' }
      ])
    ).toMatch(/one line/)
    expect(
      err([
        { kind: 'goto', path: '/' },
        { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'a\nb' }
      ])
    ).toMatch(/one plain line/)
  })

  it('starts with a page, holds at most 25 steps, and bounds each wait', () => {
    expect(err([])).toMatch(/at least one step/)
    expect(err([{ kind: 'wait_text', text: 'x' }])).toMatch(/Go to/)
    expect(
      err([
        { kind: 'click', target: { by: 'text', name: 'x' } },
        { kind: 'goto', path: '/' }
      ])
    ).toMatch(/Start with/)
    expect(ok([{ kind: 'sign_in' }, { kind: 'goto', path: '/' }]).steps).toHaveLength(2)
    const many = Array.from({ length: MAX_STEPS + 1 }, () => ({ kind: 'goto', path: '/' }))
    expect(err(many)).toMatch(/at most 25/)
    expect(err([{ kind: 'goto', path: '/', timeout_ms: 100 }])).toMatch(/500 to 30000/)
  })

  it('bounds the journey settings', () => {
    const walk = [{ kind: 'goto', path: '/' }]
    expect(err(walk, { name: '' })).toMatch(/Name the journey/)
    expect(err(walk, { max_seconds: 300 })).toMatch(/10 to 120/)
    expect(err(walk, { schedule_minutes: 1 })).toMatch(/5 to 1440/)
    expect(ok(walk, { schedule_minutes: '15' }).schedule_minutes).toBe(15)
    expect(ok(walk, { schedule_minutes: '' }).schedule_minutes).toBeNull()
    expect(err(walk, { after_deploys: false })).toMatch(/after deploys, on a schedule, or both/)
    expect(err(walk, { alert: 'sms' })).toMatch(/notify, page or incident/)
    expect(err(walk, { alert_after: 0 })).toMatch(/1 to 10/)
    expect(err(walk, { viewport: 'tv' })).toMatch(/desktop or phone/)
  })

  it('marks fill and submit as steps that send what a person typed', () => {
    const j = ok([
      { kind: 'goto', path: '/' },
      { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'pump' },
      { kind: 'submit', target: { name: 'Search' } },
      { kind: 'submit' }
    ])
    expect(writeSteps(j.steps)).toBe(3)
    expect(j.steps[2].target).toEqual({ by: 'label', name: 'Search' })
    expect(j.steps[3].target).toBeUndefined()
  })

  it('refuses typing on production unless writes are allowed with a reason', () => {
    const typing = [
      { kind: 'goto', path: '/' },
      { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'pump' }
    ]
    const j = ok(typing)
    expect(productionRefusal(j, false)).toBeNull()
    expect(productionRefusal(j, true)?.code).toBe('JOURNEY_WRITES_ON_PRODUCTION')
    expect(productionRefusal(ok(WALK), true)).toBeNull()
    expect(err(typing, { writes_allowed: true })).toMatch(/Say why/)
    expect(err(typing, { writes_allowed: true, writes_reason: 'short' })).toMatch(/Say why/)
    const allowed = ok(typing, {
      writes_allowed: true,
      writes_reason: 'Search box only; the account cannot write'
    })
    expect(productionRefusal(allowed, true)).toBeNull()
  })

  it('reads stored steps back, dropping anything malformed', () => {
    const stored = JSON.stringify([
      { id: 'aaaaaaaa', kind: 'goto', path: '/' },
      { kind: 'evaluate' },
      { id: 'bbbbbbbb', kind: 'click', target: { by: 'role', role: 'link', name: 'Home' } }
    ])
    const steps = stepsFromJson(stored)
    expect(steps.map((s) => s.id)).toEqual(['aaaaaaaa', 'bbbbbbbb'])
    expect(stepsFromJson('not json')).toEqual([])
  })

  it('describes a step in plain words without a typed value', () => {
    const j = ok([
      { kind: 'goto', path: '/x' },
      { kind: 'fill', target: { by: 'label', name: 'Search' }, value: 'secret-ish words' },
      { kind: 'click', target: { by: 'role', role: 'button', name: 'Save' } },
      { kind: 'expect_url', path: '/x', match: 'exact' }
    ])
    const words = j.steps.map(stepWords)
    expect(words).toEqual([
      'Go to /x',
      'Fill “Search”',
      'Click button “Save”',
      'Expect the address to be /x'
    ])
    expect(words.join(' ')).not.toContain('secret-ish')
  })

  it('validates steps on their own as well', () => {
    expect(validateSteps('x')).toEqual({ error: 'Add at least one step' })
  })
})
