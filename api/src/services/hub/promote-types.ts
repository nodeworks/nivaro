import type { HubApp, HubEnvironment } from './apps.js'
import type { StackRole } from './docker/agent-types.js'
import type { StackSize } from './docker/templates.js'
import type { HubEnvState } from './status.js'

/**
 * Shared shapes of Hub promotions (phase 2): components (nivaro_hub_components), deploy rows
 * (nivaro_hub_deploys), and the pure planner's input and answer (promote-plan.ts). Types only —
 * importing this file runs nothing.
 */

/** One ordered piece of a placement, deployed through its own driver (GitLab, or Docker for a stack). */
export interface HubComponent {
  /** null on the implicit component of a phase-1 placement (no stored row). */
  id: number | null
  placement_id: number
  position: number
  name: string
  /**
   * stack (phase 4): the one component of a Docker placement, deployed through the Hub agent.
   * github_actions / vercel / eas_update (Task 11a): deployed through a provider resource
   * (promote-providers.ts); driver_id is 0 for them.
   */
  kind: 'api' | 'frontend' | 'stack' | 'github_actions' | 'vercel' | 'eas_update'
  /** Task 11a: the managed resource a provider component deploys through (null otherwise). */
  resource_id?: number | null
  driver_id: number
  source_branch: string
  /** null = the driver config's branch. */
  target_branch: string | null
  before_job: string | null
  /** null = the driver config's deploy_job. */
  deploy_job: string | null
  verify_url: string | null
  verify_field: string
  /** A phase-1 placement with no component rows behaves as one api component on its driver. */
  implicit?: boolean
}

/** An environment row with the phase-2 flag (migration 543). */
export type HubEnvironmentRow = HubEnvironment & { hub_managed: boolean }

/**
 * promote / rollback = phase-2 promotion runs. Phase 6 adds mirror rows: `move` (one per move of
 * the environment, nivaro_hub_moves) and `shared` (one per environment a shared deploy reached,
 * nivaro_hub_shared_deploys). Phase-2 recover, heal and cancel act on promote / rollback rows
 * only (preflight R8); each mirror row is closed by its own runner.
 */
export type HubDeployKind = 'promote' | 'rollback' | 'move' | 'shared'
export type HubDeployStatus =
  | 'planned'
  | 'running'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

/** A nivaro_hub_deploys row. */
export interface HubDeployRow {
  id: number
  app_id: number
  environment_id: number
  kind: HubDeployKind
  version: string
  from_version: string | null
  status: HubDeployStatus
  /** The last step started. */
  step: string | null
  error: string | null
  /** JSON of the PromotionPlan at start. */
  plan: string | null
  job_run_id: number | null
  started_by: string | null
  started_at: string | Date
  finished_at: string | Date | null
  /** phase 4: an Apply now run (P4-30); absent otherwise. */
  apply?: true
}

/** The driver config fields the planner resolves a component's branch, job and pin file from. */
export interface PlanDriver {
  /** phase 4: absent = gitlab (phase-2 inputs carry none). A docker driver has '' branch/job/pin. */
  kind?: 'gitlab' | 'docker'
  branch: string
  deploy_job: string
  pin_file: string
  /** Which repository it deploys (GitLab base + project path): part of the plan hash. */
  identity?: string
  /** docker only: manual = a new name may not serve yet when the deploy ends. */
  dns_mode?: 'automatic' | 'manual'
}

/**
 * phase 4: what gather learned about one stack component (Docker placement) before planning —
 * the agent's health, the stack's settings (names only, never a value) and the swarm stack.
 */
export interface StackFacts {
  /** The placement's target.stack; null = none set (NO_STACK_NAME). */
  stackName: string | null
  agent: 'ok' | 'unreachable' | 'refused' | 'incompatible'
  /** hubImage() is in the agent's allow-list (GET /v1/health `images`). */
  imageAllowed: boolean
  /** The Nivaro image repository (hubImage(); a rollback's: the recorded image's). */
  imageRepo: string
  /** Extension ids whose repository is not in the agent's allow-list. */
  disallowedExtensions: string[]
  /** missingSettings(); ['(no settings)'] when the environment has no settings row. */
  settingsMissing: string[]
  /** Routing problems: the driver's wildcard rule, the agent's host_suffixes (traefik edge). */
  hostnameProblems: string[]
  /** Names another Hub environment already claims (hostnameRefusals HOSTNAME_TAKEN). */
  hostnameTaken: string[]
  /** The agent's edge mode; null when the agent did not answer. */
  edge: 'traefik' | 'publish' | null
  /** publish edge: the settings' publish_port is missing or outside the agent's range. */
  publishPortProblem: string | null
  /** A dry render (masked values) refused: TEMPLATE_NONE or a StackRenderError. */
  renderProblem: { code: string; text: string } | null
  stackState: 'none' | 'hub' | 'not_hub' | 'other_owner' | 'unknown'
  size: StackSize | null
  /** The roles the template runs at `size` for this version (null = no template / no size). */
  roles: StackRole[] | null
  /** The extension set this deploy installs (Decision 10): id → <repo>@sha256:<64 hex>. */
  extensions: Record<string, string>
  /** Why the stored pins this deploy must install cannot be read (fails closed); null = read. */
  extensionsUnreadable: string | null
  /** app.extensions with no pin in `extensions`. */
  missingExtensions: string[]
  /**
   * rollback / Apply now (P4-29, P4-30): the image the recorded deploy ran, as recorded
   * (<repo>@sha256:<64 hex>); null = recorded without one. The step deploys exactly this.
   */
  deployedImage?: string | null
  /**
   * rollback / Apply now: why the recorded image cannot be redeployed (ROLLBACK_NOT_RECORDED;
   * NOT_DEPLOYED for Apply now with no recorded deploy at all).
   */
  recordedImageProblem?: {
    code: 'ROLLBACK_NOT_RECORDED' | 'NOT_DEPLOYED' | 'STACK_STATE_UNKNOWN'
    text: string
  } | null
  agentOrigin: string | null
  /**
   * #15: a promotion of a stack whose settings name a private image repository (not the Hub
   * image): the version tag's digest read from that registry with the driver's credentials
   * (null = the tag is not there), or why it could not be read. Absent = the Hub image.
   */
  privateImage?: { digest: string | null; error: string | null }
  /** #15: the image is outside the driver's private-registry list (IMAGE_NOT_IN_REGISTRY_LIST). */
  registryProblem?: { code: 'IMAGE_NOT_IN_REGISTRY_LIST' | 'AGENT_TOO_OLD'; text: string } | null
  /**
   * Phase 6 (Task 5): what the plan should say but never blocks on — HUB_URL_PROBLEM when the
   * Hub's own HUB_URL is ignored (the stack then gets PUBLIC_URL's origin). Absent when none.
   */
  warnings?: { code: string; text: string }[]
}

/** Everything the planner needs, gathered beforehand (promote-gather.ts) so planning stays pure. */
export interface PlanInput {
  /**
   * phase 4, Apply now (P4-30): redeploy the version the stack runs with the image the Hub
   * recorded for it and the environment's own saved settings and extension pins. kind is
   * 'promote', version the environment's version_pin; no promotion checks apply.
   */
  apply?: boolean
  /**
   * Phase 6: the target environment is placed on a shared deployment. Its version is the
   * deployment's: it is never promoted on its own (SHARED_PLACEMENT; upgrade the deployment).
   */
  sharedPlacement?: boolean
  app: HubApp
  target: HubEnvironmentRow
  previous: HubEnvironmentRow | null
  components: HubComponent[]
  kind: HubDeployKind
  version: string
  /** From the status readers. */
  targetVersion: string | null
  previousVersion: string | null
  /** Previous environment: versions it deployed successfully. */
  previousDeployedVersions: string[]
  /**
   * Target environment: versions the Hub deployed here successfully with every component's
   * deployed commit recorded (rollback). Never versions from before the Hub.
   */
  targetDeployedVersions: string[]
  /**
   * The subset of targetDeployedVersions a rollback can redeploy: every component's build
   * (its deploy pipeline) is recorded. What /promotable offers for rollback.
   */
  rollbackVersions?: string[]
  /** Per component position (api): the newest source-branch commit naming `nivaro <version>`. */
  sources: Record<number, { sha: string; subject: string } | null>
  /** Per component position (frontend): short sha the previous environment serves. */
  frontendServed: Record<number, string | null>
  /** Per component position (frontend): the served commit is on the component's source_branch. Missing = not known = refused. */
  frontendOnSource: Record<number, boolean>
  /** Per component position (api): the source commit is already on the target branch. false = a re-stamp of the same version (allowed). */
  sourceOnTarget: Record<number, boolean>
  digest: string | 'present' | null
  slimDigest: string | 'present' | null
  /** A promotion of this environment is running now. */
  running: boolean
  /** The promotion lock could not be read (Redis unreachable): a plan line, never a blocker. */
  lockUnknown?: boolean
  /** Current status of the target. */
  targetState: HubEnvState | null
  /**
   * Per component position: the commits this environment's Hub runs recorded as deployed with
   * this version (step `deployedSha`, any run status). Missing = nothing recorded.
   */
  recordedDeploys?: Record<number, string[]>
  /**
   * Per component position (api, promote): the pin file's text on the target branch now (read
   * when the release commit is held or the target already answers the version).
   */
  pinOnTarget?: Record<number, string | null>
  /** Per component position (frontend, promote): the commit the TARGET serves now (short sha). */
  frontendOnTarget?: Record<number, string | null>
  /** Per component position (frontend, promote): the target branch already holds the commit. */
  frontendHeld?: Record<number, boolean>
  /** Per component position (frontend, promote, held): the target branch head at plan time. */
  frontendHead?: Record<number, string | null>
  /**
   * Per component position (rollback, every kind): the build the Hub recorded for this version
   * here — the commit its deploy job ran on, its pipeline — and why it cannot be rerun (null =
   * it can). A rollback redeploys exactly that build; it never commits a pin or merges.
   */
  rollbackBuild?: Record<
    number,
    { sha: string | null; pipelineId: number | null; problem: string | null }
  >
  /** Driver id → its config. */
  drivers: Record<number, PlanDriver>
  /** phase 4: per component position (stack) — what gather learned (stack-gather.ts). */
  stacks?: Record<number, StackFacts>
  /** Task 11a: per component position (provider kinds) — what the step would make live. */
  providers?: Record<number, import('./promote-providers.js').ProviderFact>
  /** phase 4: published x.y.z tags of the Nivaro image, newest first (first all-stack environment). */
  registryVersions?: string[]
  /** phase 4: why the published releases could not be read (registryVersions is then []). */
  registryError?: string
}

export type PromotionBlockerCode =
  | 'NOT_HUB_MANAGED'
  | 'PROMOTION_RUNNING'
  // X-6b: another holder of the environment's lock (a creation leg, a stack action)
  | 'CREATION_RUNNING'
  | 'STACK_BUSY'
  | 'NO_PREVIOUS_ENVIRONMENT'
  | 'PREVIOUS_NEVER_RAN'
  | 'ALREADY_RUNS'
  | 'OLDER_THAN_CURRENT'
  | 'NOT_DEPLOYED_BEFORE'
  | 'NO_SOURCE_COMMIT'
  | 'FRONTEND_UNKNOWN'
  | 'FRONTEND_NOT_ON_SOURCE'
  | 'FRONTEND_ROLLBACK_NO_BUILD'
  | 'ROLLBACK_NO_BUILD'
  | 'ROLLBACK_NOT_RECORDED'
  | 'ROLLBACK_BUILD_UNKNOWN'
  | 'PIN_CHANGED'
  | 'HEAD_UNKNOWN'
  | 'IMAGE_MISSING'
  | 'IMAGE_NO_DIGEST'
  | 'NO_COMPONENTS'
  | 'BAD_VERSION'
  | 'NO_DRIVER'
  // phase 4 (stack components)
  | 'AGENT_UNREACHABLE'
  /** #15: private registry images need Hub agent 0.2.8 (pull credentials, the image list). */
  | 'AGENT_TOO_OLD'
  | 'AGENT_REFUSED'
  | 'AGENT_INCOMPATIBLE'
  | 'IMAGE_NOT_ALLOWED'
  /** #15: the stack's private image is not on the driver's private-registry list. */
  | 'IMAGE_NOT_IN_REGISTRY_LIST'
  | 'EXTENSION_NOT_ALLOWED'
  | 'EXTENSION_UNPINNED'
  | 'STACK_SETTINGS_MISSING'
  | 'STACK_SETTINGS_INVALID'
  | 'HOSTNAME_NOT_ALLOWED'
  | 'HOSTNAME_TAKEN'
  | 'PUBLISH_PORT_NOT_ALLOWED'
  | 'TEMPLATE_NONE'
  | 'STACK_NOT_HUB'
  | 'NO_STACK_NAME'
  | 'KIND_DRIVER_MISMATCH'
  /** Apply now (P4-30): the environment has no recorded stack deploy to apply settings to. */
  | 'NOT_DEPLOYED'
  /** Apply now (P4-35): the newest recorded deploy is unreadable or ran another version. */
  | 'STACK_STATE_UNKNOWN'
  /** Phase 6: the environment runs on a shared deployment (upgrade the deployment instead). */
  | 'SHARED_PLACEMENT'
  /** Task 11a: a provider component cannot say what it would make live (see its text). */
  | 'PROVIDER_NOT_READY'

export interface PromotionBlocker {
  code: PromotionBlockerCode
  text: string
}

export interface PromotionStep {
  position: number
  component: string
  kind: HubComponent['kind']
  driverId: number
  /**
   * The repository the driver pointed at when the plan was made (GitLab base | project path,
   * repositoryIdentity). Every GitLab call of the run, and heal, refuses DRIVER_CHANGED when the
   * driver points elsewhere now.
   */
  driverIdentity?: string
  sourceSha: string | null
  targetBranch: string
  /** api promote only: the pin file's content and path on the target branch (null on rollback). */
  pinText: string | null
  pinFile: string | null
  beforeJob: string | null
  deployJob: string
  verifyUrl: string | null
  verifyField: string
  /** What verifyUrl's field must answer: the version (api) or the short sha (frontend). */
  want: string
  /**
   * phase 4: the executor — absent = gitlab (push + deploy job), docker = the Hub agent,
   * provider (Task 11a) = one change of the provider change engine.
   */
  driver?: 'gitlab' | 'docker' | 'provider'
  /**
   * Task 11a, provider steps: what the step makes live, bound in the plan hash. `ref` = the branch
   * (github_actions) or the resource id of the deployment (vercel) / branch (eas_update).
   */
  provider?: {
    kind: 'github_actions' | 'vercel' | 'eas_update'
    connectionId: number
    resourceId: number
    ref: string
    refLabel: string
    /** Task 11c, github_actions environment approval: the GitHub environment it approves… */
    approveEnvironment?: string
    /** …the one waiting run read while planning, and its head commit (bound in the hash). */
    approveRunId?: string
    approveSha?: string
  }
  /** Task 11a, provider steps: the resource change that made it live (written by the runner). */
  deployedChangeId?: number | null
  /** phase 4, docker steps: what the runner renders and applies. Never a setting or a secret. */
  stack?: {
    name: string
    /** <repo>@sha256:<64 hex> */
    image: string
    size: StackSize
    /** id → <repo>@sha256:<64 hex> */
    extensions: Record<string, string>
    agentOrigin: string
  }
  /**
   * api, promote: the target branch already holds the release commit and pins this version, and
   * the environment answers it — nothing is merged, committed or deployed (a promotion stopped
   * after this component and started again).
   */
  noop?: boolean
  /**
   * frontend, promote, target already holds the commit: the branch head the plan saw. The run
   * deploys the head and refuses (changing nothing) when the head moved since the plan.
   */
  expectHead?: string | null
  /**
   * api, promote of the version the target already runs: the pin file must already be there —
   * the run never creates a pin for the running version (PIN_CHANGED).
   */
  pinMustExist?: boolean
  /** frontend, rollback: the pipeline whose deploy job is rerun (the earlier build). */
  buildPipelineId?: number | null
  /** Written by the runner once the deploy passed: the commit the deploy job ran on. */
  deployedSha?: string | null
  /** Written by the runner once the deploy passed: the pipeline of that deploy job. */
  deployedPipelineId?: number | null
  /** phase 4, docker: written once swarm converged — the agent's spec hash (= deployedSha). */
  deployedSpecHash?: string
  /** phase 4, docker: written once swarm converged — the image the stack runs. */
  deployedImage?: string
}

export interface PromotionPlan {
  ok: boolean
  blockers: PromotionBlocker[]
  lines: string[]
  steps: PromotionStep[]
  /** sha256 of what the plan would do (planHash): a start must send the one it previewed. */
  plan_hash: string
  /** phase 4: an Apply now run (P4-30) — the saved stack settings onto the running version. */
  apply?: boolean
  /** Phase 6 (Task 5): the stack facts' warnings (HUB_URL_PROBLEM); absent when none. */
  warnings?: { code: string; text: string }[]
}
