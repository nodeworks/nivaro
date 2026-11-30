import type { RunbookDef, StepDef } from './validate.js'

/**
 * The built-in runbook library (Hub program 2, idea #18): always present on every app, read-only
 * (an administrator copies one to change it). Audience administrators + owners + on-call; every
 * step still meets its own action's rules as the person (an owner cannot scale, an on-call person
 * who owns nothing can run only what the route lets them). The smoke check after a restart,
 * rollback or apply is skipped for someone who may not run it (smokeAfter). No approval; 5 minutes between starts
 * on one environment, at most 6 an hour.
 */

const step = (
  action: StepDef['action'],
  args: StepDef['args'] = {},
  on_fail: StepDef['on_fail'] = 'stop'
): StepDef => ({
  action,
  args,
  on_fail
})

/**
 * The smoke checks after a restart / rollback / apply: administrators only (POST …/smoke/run is
 * hubRequireAdmin), so an owner or on-call person runs the rest and this step is skipped for them
 * (the plan says so). A failure goes on: the action before it already happened.
 */
const smokeAfter = (): StepDef => ({
  action: 'smoke',
  args: {},
  on_fail: 'continue',
  if_not_allowed: 'skip'
})

function builtin(
  key: string,
  name: string,
  description: string,
  steps: StepDef[],
  params: RunbookDef['params'] = []
): RunbookDef {
  return {
    id: null,
    key: `builtin-${key}`,
    name,
    description,
    app_id: null,
    environment_id: null,
    params,
    steps,
    audience: ['admins', 'owners', 'on_call'],
    approval: false,
    cooldown_minutes: 5,
    max_per_hour: 6,
    enabled: true,
    builtin: true,
    rev: 1
  }
}

export const BUILTIN_RUNBOOKS: readonly RunbookDef[] = [
  builtin(
    'restart',
    'Restart the stack',
    'Restarts every service of the environment with the same version and settings, then runs its smoke checks.',
    [step('restart_stack'), step('wait', { minutes: 1 }), smokeAfter()]
  ),
  builtin(
    'rollback-verify',
    'Roll back and check',
    'Rolls the environment back (to the previous version unless you pick one) and runs its smoke checks.',
    [step('rollback', { version: { param: 'version' } }), smokeAfter()],
    [
      {
        name: 'version',
        label: 'Version',
        type: 'version',
        required: false,
        default: 'previous',
        help: '"previous" = the newest version older than the one running'
      }
    ]
  ),
  builtin(
    'reapply',
    'Apply the saved settings again',
    'Re-deploys the running version with the saved settings and extension pins (Apply now), then runs the smoke checks.',
    [step('apply_now'), smokeAfter()]
  ),
  builtin(
    'scale-web',
    'Scale web',
    'Sets how many web replicas run (administrators).',
    [step('scale_role', { role: 'web', replicas: { param: 'replicas' } })],
    [{ name: 'replicas', label: 'Web replicas', type: 'int', required: true, min: 1, max: 20 }]
  ),
  builtin(
    'clear-caches',
    'Clear cached configuration',
    'Every process of the environment drops its cached configuration and reads it again — what a configuration change does.',
    [step('clear_caches')]
  ),
  builtin(
    'smoke',
    'Run the smoke checks',
    'Runs the environment’s smoke checks now and waits for the answer (administrators).',
    [step('smoke')]
  ),
  builtin(
    'contain',
    'Contain: freeze and tell people',
    'Freezes deploys for the app and shows a status banner (from an incident).',
    [step('freeze'), step('banner_on', { text: { param: 'text' } })],
    [
      {
        name: 'text',
        label: 'Banner text',
        type: 'text',
        required: true,
        max_length: 280,
        default: 'We are looking into a problem. Some things may be slow or unavailable.'
      }
    ]
  ),
  builtin(
    'resume-refresh',
    'Resume the interrupted refresh',
    'Resumes the environment’s interrupted data refresh (administrators).',
    [step('resume_data_run')]
  )
]

export function builtinRunbook(key: string): RunbookDef | null {
  return BUILTIN_RUNBOOKS.find((r) => r.key === key) ?? null
}
