// The creation planner (phase 3, Task 8): validates a whole Create app request against the facts
// the Hub gathered (gather.ts) and previews what the runner will make — per environment the
// hostname, base URL, DNS ticket, redirect URI, branches, stack name and the database (made by
// the Hub, requested from a DBA with a checklist, or an existing row). Pure: no I/O, no clock.
//
// The plan is answered to the browser as it is, so it carries NAMES ONLY: never the OIDC client
// secret, a token, a sealed value, a password or a CI variable value. Blocker texts quote only
// what the person typed for names (hostnames, keys, database names), cut short.
//
// Database and login names given for a manual or adopted database are checked here as DATA
// (isDbIdentifier, reserved names, the engine's login length): they never reach DDL from here,
// and gather.ts probes a name on a server only when it passed these same checks.

import { dbaChecklist } from '../db/checklist.js'
import type { HubDbEngine } from '../db/connection.js'
import { PROVISION_ENGINES } from '../db/connection.js'
import {
  BUNDLED_DB_NAME,
  defaultDatabaseName,
  defaultLoginName,
  isDbIdentifier,
  isReservedDbName,
  maxLoginLength
} from '../db/names.js'
import { isCollation, isUserHost } from '../db/provisioner.js'
import { RDS_CA_MISSING_MESSAGE } from '../db/rds-ca.js'
import { type HubDbServerRow, publicServer } from '../db/servers.js'
import { edgeTlsAgentProblem, isEdgeTlsKey } from '../docker/edge-tls.js'
import {
  BUNDLED_DB_AGENT_MIN_VERSION,
  extraNamesProblem,
  hostnameRefusals
} from '../docker/render-spec.js'
import { publishPortProblem } from '../docker/stack-gather.js'
import { agentVersionAtLeast, StackTemplateError, stackRoles } from '../docker/templates.js'
import { DEFAULT_POOL_MAX, MAX_SHARED_POOL_MAX, MIN_SHARED_POOL_MAX } from '../drivers.js'
import { spotProductionMessage } from '../location/spot.js'
import { productionMap } from '../owner-access.js'
import { isRepositoryEntry } from '../registries/allow.js'
import { hubImage } from '../registry.js'
import {
  baseUrlFor,
  ciConfigPath,
  deployProjectVariables,
  hostnameFor,
  hubOwnHostnames,
  isCreatableKey,
  manualTicket,
  type NamingConfig,
  rdsIdentifier,
  redirectUriFor,
  stackName
} from './app-config.js'
import { namingForDocker, namingForShared, sharedHostname } from './dest.js'
import { dnsSuffix, httpAllowed } from './dns.js'
import {
  EXTRA_NAMES_AGENT_MIN_VERSION,
  extraNamesOf,
  locationNameVerdict,
  locationZoneCount,
  MAX_LOCATION_ZONES,
  zoneOf,
  zonesNeeded
} from './extra-names.js'
import type { LocationRules } from './location-rules.js'
import {
  type CreateProviderType,
  ENTRA_APP_TYPE,
  partLine,
  partsProblem,
  providerPartsOf
} from './provider-parts.js'
import { type HubTargetRow, knownHostsCover, parseKnownHosts, validTemplateRef } from './targets.js'
import type {
  CreateAppInput,
  CreationBlocker,
  CreationFacts,
  CreationPlan,
  CreationPlanDatabase,
  CreationPlanEnvironment
} from './types.js'
import { creationKindOf, databaseChoiceOf, githubTargetIdOf, gitlabTargetIdOf } from './types.js'

/** At most this many environments per created app. */
export const MAX_CREATE_ENVIRONMENTS = 6

const VERSION_RE = /^\d+\.\d+\.\d+$/
/** The RDS type's own rule for an instance class (providers/aws/rds.ts). */
const RDS_CLASS_RE = /^db\.[a-z0-9]+\.[a-z0-9]+$/
const RDS_MIN_GB = 20
const RDS_MAX_GB = 65536
// Twin of hub-link/first-admin.ts (the app refuses anything else, so refuse it before creating).
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/
const EMAIL_MAX = 255
const PERSON_NAME_MAX = 100
const APP_NAME_MAX = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const GITLAB_PATH = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters
const CONTROL = /[\u0000-\u001f\u007f]/

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const cut = (v: string, n = 80) => (v.length > n ? `${v.slice(0, n)}…` : v)
const hostKey = (h: string) => h.trim().toLowerCase().replace(/\.$/, '')

function isPlainText(v: unknown, max: number): v is string {
  return typeof v === 'string' && !!v.trim() && v.trim().length <= max && !CONTROL.test(v)
}

// ── names ────────────────────────────────────────────────────────────────────

/**
 * The default login for an environment, never a reserved name: `<app>_<env>`, and when that is
 * reserved (app key `pg…` or `mysql…` makes `pg_…` / `mysql…`) `u_<app>_<env>`, fitted to the
 * engine's login length by defaultLoginName.
 */
export function plannedLoginName(appKey: string, envKey: string, engine: HubDbEngine): string {
  const name = defaultLoginName(appKey, envKey, engine)
  if (!isReservedDbName(engine, name)) return name
  return defaultLoginName(`u_${appKey}`, envKey, engine)
}

/** The database and login names an environment on `server` gets (given ones trimmed). */
export function plannedDatabaseNames(
  appKey: string,
  envKey: string,
  engine: HubDbEngine,
  given: { database_name?: unknown; login_name?: unknown }
): { database_name: string; login_name: string } {
  const database_name =
    given.database_name === undefined || given.database_name === null
      ? defaultDatabaseName(appKey, envKey)
      : str(given.database_name)
  const login_name =
    given.login_name === undefined || given.login_name === null
      ? plannedLoginName(appKey, envKey, engine)
      : str(given.login_name)
  return { database_name, login_name }
}

/** Why a database name may not be used (as data), or null. */
export function databaseNameProblem(engine: HubDbEngine, name: string): string | null {
  // Spec 5.10 C: the record name of a stack's own Postgres on the box, never a real database.
  if (name.toLowerCase() === BUNDLED_DB_NAME)
    return `"${BUNDLED_DB_NAME}" is kept for a database on the box: pick another name.`
  if (!isDbIdentifier(name))
    return `"${cut(name, 40)}" is not a database name the Hub accepts (lower-case letters, digits and _, 2–63, starting with a letter).`
  if (isReservedDbName(engine, name)) return `"${name}" is a reserved name.`
  return null
}

/** Why a login name may not be used (as data), or null. */
export function loginNameProblem(engine: HubDbEngine, name: string): string | null {
  if (!isDbIdentifier(name))
    return `The login "${cut(name, 40)}" is not a name the Hub accepts (lower-case letters, digits and _, starting with a letter).`
  if (name.length > maxLoginLength(engine))
    return `The login "${name}" is longer than ${maxLoginLength(engine)} characters, the most this engine allows.`
  if (isReservedDbName(engine, name)) return `The login "${name}" is a reserved name.`
  return null
}

/** The database and login names a `database` field gives (whatever else it names). */
function namesOf(d: unknown): { database_name?: unknown; login_name?: unknown } {
  const o = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>
  return {
    ...(o.database_name !== undefined ? { database_name: o.database_name } : {}),
    ...(o.login_name !== undefined ? { login_name: o.login_name } : {})
  }
}

/**
 * The `database` field an environment's choice stands for (spec 5.10): the field itself without
 * a choice; `server` → that server; `rds_shared` → the location's shared server (null when the
 * location has none). The app's own RDS (A) and a database on the box (C) have no server yet:
 * null. The names (database_name, login_name) always come from the `database` field.
 */
export function databaseSpecOf(
  env: unknown,
  input: unknown,
  location: Pick<LocationRules, 'sharedDbServerId'> | null | undefined
): Record<string, unknown> | null {
  const e = (env && typeof env === 'object' ? env : {}) as { database?: unknown }
  const choice = databaseChoiceOf(env, input)
  if (!choice)
    return (e.database && typeof e.database === 'object' ? e.database : {}) as Record<
      string,
      unknown
    >
  if (choice.kind === 'server') return { ...namesOf(e.database), server_id: choice.db_server_id }
  if (choice.kind === 'rds_shared' && location?.sharedDbServerId)
    return { ...namesOf(e.database), server_id: location.sharedDbServerId }
  return null
}

/**
 * Spec 5.10 A: the addresses an app's own RDS lets in on 5432 besides the location's box — the
 * Hub's own (the location driver's `hub_cidrs`), so the Hub can create the database. Never the
 * whole internet: a `/0` (or no address at all) is refused DB_NEEDS_HUB_ADDRESS.
 */
export function hubDatabaseCidrs(
  raw: unknown
): { ok: true; cidrs: string[] } | { ok: false; message: string } {
  const list = Array.isArray(raw) ? raw.filter((c): c is string => typeof c === 'string') : []
  if (!list.length)
    return {
      ok: false,
      message:
        "This deploy location does not say which address the Hub has (hub_cidrs): an own RDS instance is opened to the Hub's address only."
    }
  if (list.some((c) => c.trim().endsWith('/0')))
    return {
      ok: false,
      message:
        "This deploy location's agent is open to the whole internet (0.0.0.0/0): an own RDS instance is opened to the Hub's address only. Give the location the Hub's address first."
    }
  return { ok: true, cidrs: list.map((c) => c.trim()) }
}

/** Why a server cannot take a new database, or null. */
export function serverProblem(s: HubDbServerRow): string | null {
  if (!PROVISION_ENGINES.includes(s.engine))
    return `${s.name} is a ${String(s.engine)} server: the Hub makes databases on SQL Server, Postgres, MySQL and MariaDB only.`
  if (s.provision_mode !== 'automatic' && s.provision_mode !== 'manual')
    return `${s.name} has no provisioning mode.`
  if (s.provision_mode === 'automatic' && !s.admin_secret)
    return `${s.name} makes databases automatically but has no provisioning login: enter one on the Databases tab.`
  if (s.collation !== null && s.collation !== undefined && !isCollation(s.collation))
    return `${s.name} has a collation the Hub cannot use: correct it on the Databases tab.`
  if (
    (s.engine === 'mysql2' || s.engine === 'mariadb') &&
    s.user_host !== null &&
    s.user_host !== undefined &&
    !isUserHost(s.user_host)
  )
    return `${s.name} has a login host the Hub cannot use: correct it on the Databases tab.`
  return null
}

// ── target ───────────────────────────────────────────────────────────────────

/** Why a target cannot take a new app, or null. Names only in the text. */
export function targetProblem(t: HubTargetRow): string | null {
  if (t.kind !== 'gitlab') return `${t.name} is not a GitLab target.`
  // G-A: a target that uses a GitLab connection gets its address and token from it.
  if (t.connection_id != null && t.connection?.problem) return `${t.name}: ${t.connection.problem}`
  if (t.connection_id != null && !t.secret)
    return `${t.name}'s GitLab connection gave no token: check it under Connections.`
  if (!t.secret) return `${t.name} has no GitLab token: enter one on the target.`
  const c = t.config
  if (!c || typeof c !== 'object') return `${t.name} has no settings.`
  if (typeof c.namespace !== 'string' || !GITLAB_PATH.test(c.namespace))
    return `${t.name} has no GitLab namespace to create the deploy repository in.`
  if (!validTemplateRef(c.template_ref))
    return `${t.name} pins its template to "${cut(String(c.template_ref ?? ''), 40)}", which is not a tag or commit sha.`
  const known = parseKnownHosts(c.manager_known_hosts)
  if (!known) return `${t.name} has no manager host keys (manager_known_hosts).`
  if (typeof c.deploy_host !== 'string' || !knownHostsCover(known, c.deploy_host))
    return `${t.name}'s manager host keys do not cover its deploy host: add the host key of ${cut(String(c.deploy_host ?? ''), 60)}.`
  if (
    c.dns_mode !== 'automatic' &&
    c.dns_mode !== 'manual' &&
    c.dns_mode !== 'route53' &&
    c.dns_mode !== 'cloudflare'
  )
    return `${t.name} has no DNS mode.`
  if (c.dns_mode !== 'manual' && !dnsSuffix(c.wildcard_domain))
    return `${t.name} makes names automatically but has no wildcard domain.`
  if (c.scheme !== 'https' && c.scheme !== 'http')
    return `${t.name} must use https (http only for localhost and .test).`
  try {
    ciConfigPath(c)
    deployProjectVariables(c)
  } catch (err) {
    return `${t.name}: ${err instanceof Error ? err.message : 'settings are incomplete'}`
  }
  return null
}

// ── Hub URL ──────────────────────────────────────────────────────────────────

const isLocalName = (h: string) =>
  h === 'localhost' || h.endsWith('.localhost') || h === '127.0.0.1' || h === '[::1]'

/** Why `hubUrl` cannot be given to the apps as HUB_URL, or null. */
export function hubUrlProblem(hubUrl: string | null, appHosts: string[]): string | null {
  if (!hubUrl)
    return 'The Hub has no address to give the apps (HUB_URL, else PUBLIC_URL): set one and restart the Hub.'
  let u: URL
  try {
    u = new URL(hubUrl)
  } catch {
    return 'The Hub address (HUB_URL, else PUBLIC_URL) is not a URL.'
  }
  const host = u.hostname.toLowerCase()
  if (
    u.protocol !== 'https:' &&
    !(u.protocol === 'http:' && (httpAllowed(host) || isLocalName(host)))
  )
    return `The Hub address ${u.origin} is not https: apps send their Hub link token to it (http only for localhost and .test).`
  if (isLocalName(host) && appHosts.some((h) => !httpAllowed(h)))
    return `The Hub address ${u.origin} is local to this machine: the apps could not reach it. Set HUB_URL to the address apps reach the Hub on.`
  return null
}

// ── plan ─────────────────────────────────────────────────────────────────────

export function buildCreationPlan(input: CreateAppInput, facts: CreationFacts): CreationPlan {
  const blockers: CreationBlocker[] = []
  const block = (code: string, text: string, env?: string) =>
    blockers.push(env ? { code, text, env } : { code, text })
  const i = (input && typeof input === 'object' ? input : {}) as Partial<CreateAppInput>

  // App
  const key = str(i.key)
  const keyOk = isCreatableKey(key)
  if (!keyOk)
    block(
      'BAD_KEY',
      `"${cut(key, 40)}" is not an app key: lower-case letters, digits and single dashes, starting with a letter (no "--").`
    )
  else if (facts.keyTaken) block('KEY_TAKEN', `An app with the key ${key} exists already.`)

  const name = str(i.name)
  if (!isPlainText(i.name, APP_NAME_MAX))
    block('BAD_NAME', `The app needs a name of one line, ${APP_NAME_MAX} characters at most.`)

  if (
    !Array.isArray(i.owners) ||
    i.owners.some((o) => typeof o !== 'string' || !UUID_RE.test(o.trim()))
  )
    block('BAD_OWNER', 'Owners must be a list of people.')
  else if (facts.unknownOwners.length)
    block('BAD_OWNER', `${facts.unknownOwners.length} owner(s) name no person.`)

  const fa = (i.first_admin && typeof i.first_admin === 'object' ? i.first_admin : null) as
    | CreateAppInput['first_admin']
    | null
  const email = str(fa?.email)
  if (!fa || !email || email.length > EMAIL_MAX || !EMAIL_RE.test(email))
    block('BAD_EMAIL', 'The first administrator needs an email address like ada@example.com.')
  else
    for (const part of ['first_name', 'last_name'] as const) {
      const v = fa[part]
      if (v !== undefined && v !== null && v !== '' && !isPlainText(v, PERSON_NAME_MAX))
        block('BAD_EMAIL', `The first administrator's ${part.replace('_', ' ')} must be one line.`)
    }

  // Target: a GitLab target, a Docker driver (the Hub agent) or a shared deployment.
  const kind = creationKindOf(i)
  const gitlab = kind === 'gitlab'
  const t = gitlab && facts.target && facts.target.id === gitlabTargetIdOf(i) ? facts.target : null
  const dk = kind === 'docker' ? (facts.docker ?? null) : null
  const sh = kind === 'shared' ? (facts.shared?.deployment ?? null) : null
  // Task 11a: a GitHub target (github-target.ts).
  const gh =
    kind === 'github' && facts.github?.target && facts.github.target.id === githubTargetIdOf(i)
      ? facts.github.target
      : null
  // #15: a private image repository must be one whole repository (never a prefix or a tag).
  if (kind === 'docker') {
    const st = (i.target as { stack?: { image_repository?: unknown } } | undefined)?.stack
    const raw = st?.image_repository
    if (raw != null && raw !== '') {
      const repo = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (!repo || repo.endsWith('/') || !isRepositoryEntry(repo))
        block(
          'BAD_IMAGE_REPOSITORY',
          'Name one image repository, such as registry.example.com/group/app (no tag, no digest).'
        )
    }
  }
  let targetOk = false
  let targetName: string | null = null
  if (kind === 'github') {
    if (!gh) block('BAD_TARGET', 'Pick the GitHub target the app is created on.')
    else {
      targetName = gh.name
      if (facts.github?.problem) block('BAD_TARGET', facts.github.problem)
      else targetOk = true
    }
  } else if (gitlab) {
    if (!t) block('BAD_TARGET', 'Pick the target the app is created on.')
    else {
      targetName = t.name
      const why = targetProblem(t)
      if (why) block('BAD_TARGET', why)
      else targetOk = true
    }
  } else if (kind === 'docker') {
    const d = dk?.driver ?? null
    targetName = d?.name ?? null
    if (!d) block('BAD_TARGET', 'Pick the Docker driver (the Hub agent) the app is deployed with.')
    else if (!d.secret)
      block('BAD_TARGET', `${d.name} has no agent token: enter one on the driver.`)
    else targetOk = true
  } else {
    targetName = sh?.name ?? null
    if (!sh) block('BAD_TARGET', 'Pick the shared deployment the app is placed on.')
    else if (sh.status === 'retired')
      block('SHARED_RETIRED', `${sh.key} is retired: nothing can be placed on it.`)
    else if (sh.status === 'upgrading')
      block('SHARED_BUSY', `${sh.key} is being upgraded or rolled back: wait for it to end.`)
    else if (sh.mode === 'docker' && (sh.status === 'new' || !sh.version_pin))
      block(
        'NOT_DEPLOYED',
        `${sh.key} has not been deployed yet: upgrade it to a version first, then create apps on it.`
      )
    else targetOk = true
  }
  if (targetOk && dk?.driver) dockerAppBlockers()
  // An AWS deploy location takes apps only once its build is ready; the location owns the TLS.
  const location = dk?.location ?? null
  if (targetOk && location && location.buildStatus !== 'ready')
    block(
      'LOCATION_NOT_READY',
      `${dk?.driver?.name ?? 'This deploy location'} is not ready (its build is ${location.buildStatus}): wait for the build to finish, or fix it, before creating apps on it.`
    )
  if (targetOk && location && dk?.secretKeys.some(isEdgeTlsKey))
    block(
      'TLS_BY_LOCATION',
      'This deploy location owns its certificates: do not set EDGE_TLS_CERT or EDGE_TLS_KEY on the stack.'
    )

  // Version + image (a shared deployment runs its own version: blank = that one)
  const version = sh && !str(i.version) ? (sh.version_pin ?? '') : str(i.version)
  if (kind === 'shared') {
    if (sh && version && sh.version_pin && version !== sh.version_pin)
      block(
        'VERSION_NOT_SHARED',
        `${sh.key} runs ${sh.version_pin}: an app placed on it runs that version. Leave the version empty.`
      )
    else if (version && !VERSION_RE.test(version))
      block('BAD_VERSION', `"${cut(version, 40)}" is not a version (x.y.z).`)
  } else if (!VERSION_RE.test(version))
    block('BAD_VERSION', `"${cut(version, 40)}" is not a version (x.y.z).`)
  else if (facts.digest === null)
    block(
      'IMAGE_MISSING',
      kind === 'docker' && facts.docker && facts.docker.imageRepo !== hubImage()
        ? `${version} is not on ${facts.docker.imageRepo}, or that registry did not answer the Hub (check its credentials on the driver).`
        : `The image for ${version} is not on Docker Hub, or Docker Hub did not answer.`
    )
  else if (facts.digest === 'present')
    block(
      'IMAGE_NO_DIGEST',
      `Docker Hub lists ${version} without a digest: the deploy pins images by digest only.`
    )

  // Sign-in (the secret is checked, never quoted)
  const si = (i.signin && typeof i.signin === 'object' ? i.signin : null) as
    | CreateAppInput['signin']
    | null
  const signinProblem = (() => {
    if (!si) return 'Sign-in needs the issuer, client id and client secret of the app registration.'
    let issuer: URL
    try {
      issuer = new URL(str(si.issuer))
    } catch {
      return 'The sign-in issuer must be a URL.'
    }
    if (
      issuer.username ||
      issuer.password ||
      issuer.hash ||
      !(
        issuer.protocol === 'https:' ||
        (issuer.protocol === 'http:' && httpAllowed(issuer.hostname.toLowerCase()))
      ) ||
      CONTROL.test(String(si.issuer)) ||
      String(si.issuer).length > 500
    )
      return 'The sign-in issuer must be an https URL.'
    const id = str(si.client_id)
    if (!id || id.length > 200 || /\s/.test(id) || CONTROL.test(id))
      return 'The sign-in client id must be one word.'
    const secret = si.client_secret
    if (
      typeof secret !== 'string' ||
      !secret.trim() ||
      secret.length > 1000 ||
      CONTROL.test(secret)
    )
      return 'The sign-in client secret is missing.'
    return null
  })()
  // Task 33: a Docker app whose every environment gets an Entra app registration part signs in
  // with those (the Hub makes them and binds them to each stack): sign-in is optional then.
  const rawEnvs = Array.isArray(i.environments) ? i.environments : []
  const entraEverywhere =
    kind === 'docker' &&
    rawEnvs.length > 0 &&
    rawEnvs.every((e) => {
      const p = providerPartsOf((e as { providers?: unknown } | null)?.providers)
      return p.ok && p.parts.some((x) => x.type === ENTRA_APP_TYPE)
    })
  const signinOmitted = i.signin === undefined || i.signin === null
  // On a shared deployment the app signs in with the deployment's own OIDC: optional there.
  if (signinProblem && !((kind === 'shared' || entraEverywhere) && signinOmitted))
    block('BAD_SIGNIN', signinProblem)

  const extensionIds: string[] = []
  if (i.extensions !== undefined && i.extensions !== null) {
    if (kind === 'shared') {
      if (
        !Array.isArray(i.extensions) ||
        i.extensions.some((x) => typeof x !== 'string' || !EXTENSION_ID_RE.test(x))
      )
        block('BAD_EXTENSIONS', 'Extensions are a list of extension ids.')
      else {
        for (const x of i.extensions) if (!extensionIds.includes(x)) extensionIds.push(x)
        const missing = sh ? extensionIds.filter((x) => !sh.extensions.includes(x)) : []
        if (missing.length)
          block(
            'EXTENSION_NOT_ALLOWED',
            `${sh?.key} does not load ${missing.slice(0, 10).join(', ')}.`
          )
      }
    } else if (!Array.isArray(i.extensions) || i.extensions.length)
      block(
        'EXTENSIONS_UNSUPPORTED',
        kind === 'docker'
          ? 'A Docker app gets its extensions as pinned images in the stack settings (extension_pins).'
          : 'Created apps start without extensions: add one in the deploy repository afterwards.'
      )
  }
  const pins: Record<string, string> =
    dk?.settings.ok && dk.settings.row.extension_pins ? dk.settings.row.extension_pins : {}

  // Shared: the pool each environment takes on the deployment.
  const tgt = (i.target && typeof i.target === 'object' ? i.target : {}) as { pool_max?: unknown }
  let poolMax = DEFAULT_POOL_MAX
  if (kind === 'shared' && tgt.pool_max !== undefined && tgt.pool_max !== null) {
    const n = tgt.pool_max
    if (typeof n !== 'number' || !Number.isInteger(n) || n > MAX_SHARED_POOL_MAX)
      block(
        'BAD_POOL',
        `pool_max must be a whole number of connections, at most ${MAX_SHARED_POOL_MAX}.`
      )
    else if (n < MIN_SHARED_POOL_MAX)
      block(
        'POOL_TOO_SMALL',
        `An app on a shared deployment needs at least ${MIN_SHARED_POOL_MAX} database connections.`
      )
    else poolMax = n
  }

  // Task 11a: names made in Route 53 need the hosted zone the config names.
  if (facts.dnsZone && !facts.dnsZone.ok)
    block('DNS_ZONE_MISSING', facts.dnsZone.message ?? 'The Route 53 hosted zone is not usable.')
  if (!facts.encryptionKey)
    block(
      'NEEDS_ENCRYPTION_KEY',
      'Set ENCRYPTION_KEY (64 hex characters) on the Hub: it seals the new apps’ tokens and connections.'
    )

  // Environments
  const envs = Array.isArray(i.environments) ? i.environments : []
  if (!envs.length) block('NO_ENVIRONMENTS', 'Add at least one environment.')
  else if (envs.length > MAX_CREATE_ENVIRONMENTS)
    block(
      'TOO_MANY_ENVIRONMENTS',
      `An app is created with ${MAX_CREATE_ENVIRONMENTS} environments at most.`
    )

  const taken = new Set([
    ...facts.takenHostnames.map(hostKey),
    ...hubOwnHostnames([facts.hubUrl]).map(hostKey)
  ])
  const takenStacks = new Set(facts.takenStackNames)
  const seenEnv = new Set<string>()
  const seenHost = new Set<string>()
  const seenStack = new Set<string>()
  const seenDbName = new Set<string>()
  const seenLogin = new Set<string>()
  const seenDbId = new Set<number>()
  const planned: CreationPlanEnvironment[] = []
  const appHosts: string[] = []
  const naming: NamingConfig | null = !targetOk
    ? null
    : gh
      ? gh.config
      : t
        ? t.config
        : dk?.driver
          ? namingForDocker(dk.driver.config)
          : sh
            ? namingForShared(sh)
            : null
  const edge = dk?.health?.edge === 'publish' ? 'publish' : 'traefik'
  const seenPort = new Set<number>()
  /** Environments on an AWS location whose database server the location did not make. */
  const mayNotReach: string[] = []
  /** Environments whose own RDS opens its port to the Hub's address (an exposure line). */
  const dbOpenToHub: string[] = []
  /** Full domains: the zones an AWS location's agent may be told (its domain, managed zones). */
  const locZones: string[] | null = dk?.location?.domain
    ? [...new Set([dk.location.domain, ...(dk.location.zones ?? []).map((z) => z.name)])]
    : null
  /** Full domains, load balancer mode: other domains whose certificate the listener needs. */
  const locationCerts: Array<{ domain: string; zone_resource_id: number }> = []
  /** Zone apex names (an A record, or an alias to the load balancer). */
  const apexNames: Array<{ name: string; label: string }> = []
  const wantCert = (domain: string, label: string) => {
    const loc = dk?.location
    if (!loc || (loc.certDomains ?? (loc.domain ? [loc.domain] : [])).includes(domain)) return
    if (domain === loc.domain || locationCerts.some((c) => c.domain === domain)) return
    const z = zoneOf(domain, loc.zones ?? [])
    if (!z) {
      block(
        'HOSTNAME_NOT_ALLOWED',
        `${domain} has no Route 53 zone the Hub manages to validate its certificate in.`,
        label
      )
      return
    }
    locationCerts.push({ domain, zone_resource_id: z.resourceId })
  }
  const stackSize = dk?.settings.ok ? dk.settings.row.fields.size : 'small'
  const stackRedis = dk?.settings.ok ? dk.settings.row.fields.redis : 'bundled'

  envs.slice(0, MAX_CREATE_ENVIRONMENTS).forEach((raw, position) => {
    const e = (raw && typeof raw === 'object' ? raw : {}) as CreateAppInput['environments'][number]
    const envKey = str(e.key)
    const envKeyOk = isCreatableKey(envKey)
    const label = envKeyOk ? envKey : `environment ${position + 1}`
    if (!envKeyOk)
      block(
        'BAD_ENV_KEY',
        `"${cut(envKey, 40)}" is not an environment key: lower-case letters, digits and single dashes (no "--").`,
        label
      )
    else if (seenEnv.has(envKey)) block('DUPLICATE_ENV', `${envKey} is listed twice.`, envKey)
    if (envKeyOk) seenEnv.add(envKey)
    const prev = position > 0 ? str(envs[position - 1]?.key) : envKey
    const namesOk = keyOk && envKeyOk

    // Hostname, base URL, ticket
    let hostname: string | null = null
    let base_url: string | null = null
    let ticket: string | null = null
    let redirect_uri: string | null = null
    const loc = dk?.location ?? null
    /** Full domains: names this environment uses that need the agent to learn a zone. */
    const zoneNames: string[] = []
    if (naming && namesOk) {
      const typed = typeof e.hostname === 'string' ? e.hostname.trim() : ''
      // Full domains: a name typed for an AWS location is judged by the location's zone rules
      // below (the bare domain, another managed zone), not by the one-label wildcard rule.
      const h = sh
        ? sharedHostname(sh, facts.shared?.routed ?? [], key, envKey, e.hostname ?? null)
        : loc && typed
          ? hostnameFor(
              { ...naming, dns_mode: 'manual', wildcard_domain: null },
              key,
              envKey,
              typed
            )
          : hostnameFor(naming, key, envKey, e.hostname ?? null)
      if (!h.ok) block(h.code, h.message, label)
      else {
        try {
          // Docker / shared: http only for the local names that allow it (namingFor*).
          const forUrl = dk?.driver
            ? namingForDocker(dk.driver.config, h.hostname)
            : sh
              ? namingForShared(sh, h.hostname)
              : naming
          base_url = baseUrlFor(forUrl, h.hostname)
          hostname = h.hostname
        } catch (err) {
          block('HOSTNAME_INVALID', err instanceof Error ? err.message : 'Not a hostname.', label)
        }
      }
      // An AWS deploy location (location-rules.ts, extra-names.ts): a name under its domain (the
      // bare domain included) or in another managed public zone of its connection (that zone's
      // apex included); behind a load balancer at most one label under the domain its
      // certificate covers.
      const cand =
        hostname ?? (typeof e.hostname === 'string' ? e.hostname.trim().toLowerCase() : '')
      if (cand && loc?.domain) {
        const v = locationNameVerdict(cand, loc)
        if (!v.ok) block(v.code, v.message, label)
        else if (hostname) {
          zoneNames.push(hostname)
          if (loc.tlsMode === 'load_balancer') wantCert(v.certDomain, label)
          if (v.zone && hostname === v.zone.name) apexNames.push({ name: hostname, label })
        }
      }
      if (hostname) {
        appHosts.push(hostname)
        if (taken.has(hostname))
          block(
            'HOSTNAME_TAKEN',
            `${hostname} is already used by another environment or by the Hub itself.`,
            label
          )
        else if (seenHost.has(hostname))
          block('HOSTNAME_TAKEN', `${hostname} is given to two environments.`, label)
        seenHost.add(hostname)
        redirect_uri = base_url ? redirectUriFor(base_url) : null
        if (naming.dns_mode === 'manual' && !sh) ticket = manualTicket(naming, hostname)
        // The agent's own rules for the name: under the wildcard, under a host suffix (on an
        // AWS location, or in a zone the Hub tells the agent: full domains).
        if (dk?.driver && dk.health)
          for (const p of hostnameRefusals([hostname], dk.driver.config, {
            hostSuffixes: edge === 'traefik' ? dk.health.host_suffixes : undefined,
            edge,
            ...(locZones ? { zones: locZones } : {})
          }))
            block(
              p.code === 'HOSTNAME_INVALID' ? 'HOSTNAME_INVALID' : 'HOSTNAME_NOT_ALLOWED',
              p.message,
              label
            )
      }
    }

    // Full domains: extra names that answer 301 to the main name over https (agent 0.2.7).
    const extraIn = extraNamesOf((e as { extra_hostnames?: unknown }).extra_hostnames, hostname)
    const extras: string[] = []
    if (!extraIn.ok) block('BAD_EXTRA_NAMES', extraIn.message, label)
    else if (extraIn.names.length) {
      if (kind !== 'docker')
        block(
          'EXTRA_NAMES_UNSUPPORTED',
          'Extra names (redirects to the main name) are offered on Docker deploy locations only.',
          label
        )
      else if (hostname && base_url && naming && namesOk) {
        const why = extraNamesProblem(base_url, edge)
        if (why) block('EXTRA_NAMES_UNSUPPORTED', why, label)
        if (
          dk?.health &&
          !agentVersionAtLeast(dk.health.agent_version, EXTRA_NAMES_AGENT_MIN_VERSION)
        )
          block(
            'AGENT_TOO_OLD',
            `Extra names need Hub agent ${EXTRA_NAMES_AGENT_MIN_VERSION} or later (${dk.driver?.name ?? 'this location'} runs ${dk.health.agent_version ?? 'an unknown version'}): update the agent first.`,
            label
          )
        for (const x of extraIn.names) {
          if (loc?.domain) {
            const v = locationNameVerdict(x, loc)
            if (!v.ok) {
              block(v.code, v.message, label)
              continue
            }
            zoneNames.push(x)
            if (loc.tlsMode === 'load_balancer') wantCert(v.certDomain, label)
            if (v.zone && x === v.zone.name) apexNames.push({ name: x, label })
          } else {
            // A plain Docker driver: the same rule as a typed main name (under its wildcard).
            const hx = hostnameFor(naming, key, envKey, x)
            if (!hx.ok) {
              block(hx.code, `${x}: ${hx.message}`, label)
              continue
            }
          }
          if (taken.has(x))
            block(
              'HOSTNAME_TAKEN',
              `${x} is already used by another environment or by the Hub itself.`,
              label
            )
          else if (seenHost.has(x))
            block('HOSTNAME_TAKEN', `${x} is given to two environments (or twice).`, label)
          seenHost.add(x)
          if (dk?.driver && dk.health)
            for (const p of hostnameRefusals([x], dk.driver.config, {
              hostSuffixes: edge === 'traefik' ? dk.health.host_suffixes : undefined,
              edge,
              ...(locZones ? { zones: locZones } : {})
            }))
              block(
                p.code === 'HOSTNAME_INVALID' ? 'HOSTNAME_INVALID' : 'HOSTNAME_NOT_ALLOWED',
                p.message,
                label
              )
          extras.push(x)
        }
        if (naming.dns_mode === 'manual' && extras.length && ticket)
          ticket = `${ticket}\nAlso point ${extras.join(', ')} at the same edge (they redirect to ${hostname}).`
      }
    }
    // Full domains: a name the agent routes only once it learns the zone (the bare domain, another
    // zone) needs an agent that takes the Hub's zones (0.2.7 on a box the Hub built).
    if (loc && locZones && dk?.health && zoneNames.length) {
      const need = zonesNeeded(zoneNames, dk.health.host_suffixes ?? [], locZones)
      if (need.length && !Array.isArray(dk.health.hub_zones))
        block(
          'AGENT_TOO_OLD',
          `${need.join(', ')} ${need.length === 1 ? 'is' : 'are'} outside the agent's own domain: this needs Hub agent ${EXTRA_NAMES_AGENT_MIN_VERSION} or later on the location (Update agent on its page).`,
          label
        )
    }

    // Docker: the published port of a publish edge (one per environment, in the agent's range).
    let publishPort: number | null = null
    if (dk?.health) {
      const raw = e.publish_port
      if (raw !== undefined && raw !== null) {
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 65535)
          block('BAD_PUBLISH_PORT', 'The publish port must be a port number (1–65535).', label)
        else publishPort = raw
      }
      if (edge === 'publish') {
        const why = publishPortProblem(dk.health, { publish_port: publishPort } as never)
        if (why) block('PUBLISH_PORT_NOT_ALLOWED', `${label}: ${why}.`, label)
        else if (publishPort !== null && (dk.takenPorts ?? []).includes(publishPort))
          block(
            'PUBLISH_PORT_NOT_ALLOWED',
            `Port ${publishPort} is already published by another stack on ${dk.driver?.name ?? 'this driver'}.`,
            label
          )
        else if (publishPort !== null && seenPort.has(publishPort))
          block(
            'PUBLISH_PORT_NOT_ALLOWED',
            `Port ${publishPort} is given to two environments.`,
            label
          )
        if (publishPort !== null) seenPort.add(publishPort)
      } else publishPort = null
    }

    // Stack
    let stack: string | null = null
    if (namesOk && kind !== 'shared') {
      stack = stackName(key, envKey)
      if (takenStacks.has(stack) || seenStack.has(stack))
        block(
          'STACK_NAME_TAKEN',
          `The swarm stack ${stack} is already another environment's: pick another environment key.`,
          label
        )
      else if (dk?.placementStacks.includes(stack))
        block(
          'STACK_NAME_TAKEN',
          `Another placement on ${dk.driver?.name ?? 'this driver'} already deploys stack ${stack}.`,
          label
        )
      else if (dk?.health) {
        const held = dk.stacks[stack]
        if (held === 'hub' || held === 'other')
          block(
            'STACK_EXISTS',
            `The swarm already runs a stack named ${stack}: remove it first, or pick another environment key.`,
            label
          )
        else if (held !== 'none')
          block('AGENT_UNREACHABLE', `The Hub agent did not say whether ${stack} exists.`, label)
      }
      seenStack.add(stack)
    }

    // Database (spec 5.10: on an AWS deploy location, a choice of where it lives)
    const database = planEnvDatabase(e, label, key, envKey, namesOk)
    // place-shared makes an app key only for an empty database (an install there has its own).
    if (kind === 'shared' && database.holds_nivaro)
      block(
        'DATABASE_HOLDS_NIVARO',
        `${database.database_name} already holds a Nivaro install: an app that has served moves to a shared deployment instead.`,
        label
      )
    // Task 11a: the environment's provider parts (provider-parts.ts), shape only — the change
    // engine judges each when the providers step plans it.
    const parts = providerPartsOf((e as { providers?: unknown }).providers)
    if (!parts.ok) block('BAD_PROVIDER_PART', parts.text, label)
    else {
      const problem = partsProblem(parts.parts, { kind, stackRedis })
      if (problem) block('BAD_PROVIDER_PART', problem, label)
    }
    if (location && parts.ok && parts.parts.some((p) => p.type === 'acme.certificate'))
      block(
        'TLS_BY_LOCATION',
        'This deploy location owns its certificates (Traefik, or the load balancer): an ACME certificate part is not offered here.',
        label
      )
    // Task 43: an ACME certificate only where Traefik cannot get one itself (a Docker driver whose
    // names are made by hand).
    if (
      parts.ok &&
      parts.parts.some((p) => p.type === 'acme.certificate') &&
      !(kind === 'docker' && naming?.dns_mode === 'manual')
    )
      block(
        'BAD_PROVIDER_PART',
        'An ACME certificate is offered only on a Docker driver whose DNS names are made by hand: elsewhere the edge gets its own certificate.',
        label
      )
    // Gap G-D: the certificate reaches Traefik through the agent (agent 0.2.5 with
    // HUB_AGENT_TRAEFIK_DYNAMIC_DIR): say so here, not when the first deploy is refused.
    else if (
      parts.ok &&
      parts.parts.some((p) => p.type === 'acme.certificate') &&
      kind === 'docker' &&
      dk?.health
    ) {
      const why = edgeTlsAgentProblem(dk.health)
      if (why) block(why.code, why.message, label)
    }
    planned.push({
      key: envKey,
      position,
      hostname,
      base_url,
      dns_mode: naming?.dns_mode === 'manual' ? 'manual' : 'automatic',
      ticket,
      redirect_uri,
      branch: envKey,
      source_branch: prev || envKey,
      stack_name: stack,
      ...(kind === 'docker'
        ? { stack: { size: stackSize, redis: stackRedis, publish_port: publishPort } }
        : {}),
      ...(kind === 'shared' ? { pool_max: poolMax } : {}),
      ...(parts.ok && parts.parts.length
        ? { providers: parts.parts.map((p) => ({ type: p.type, connection_id: p.connection_id })) }
        : {}),
      ...(facts.dnsZone ? { dns_record: true } : {}),
      ...(extras.length ? { extra_hostnames: extras } : {}),
      ...(typeof e.production === 'boolean' ? { production: e.production } : {}),
      database
    })
  })

  // loccost: a spot location (AWS may stop its machine) never carries production. Judged with
  // THE production rule over the new app's environments (the last one counts as production
  // unless it is marked "not production").
  const spotName = location?.spot
    ? (dk?.driver?.name ?? 'this location')
    : (facts.shared?.spotLocation ?? null)
  if (targetOk && spotName && planned.length) {
    const prod = productionMap(
      planned.map((p, i) => ({
        id: -(i + 1),
        key: p.key,
        position: p.position,
        production: p.production ?? null
      }))
    )
    const hits = planned.filter((_, i) => prod.get(-(i + 1)) !== false).map((p) => p.key)
    if (hits.length) block('SPOT_PRODUCTION', spotProductionMessage(spotName, hits))
  }

  // Full domains: the agent holds at most MAX_LOCATION_ZONES zones, the ones the names of every
  // live environment on the location use (this creation's included): locationZoneCount, the
  // same count the deploy makes. Unknown names count in no zone, here as there.
  if (location?.domain) {
    const mine = planned.flatMap((p) => [
      ...(p.hostname ? [p.hostname] : []),
      ...(p.extra_hostnames ?? [])
    ])
    const used = locationZoneCount(location, location.driverNames ?? [], mine)
    if (location.driverNames === null && used.zones.length)
      block(
        'ZONES_UNKNOWN',
        'The Hub could not read the names already in use on this deploy location, so it cannot tell whether its agent takes these zones: try again.'
      )
    else if (used.zones.length > MAX_LOCATION_ZONES)
      block(
        'ZONES_TOO_MANY',
        `The apps on ${dk?.driver?.name ?? 'this deploy location'} would use ${used.zones.length} DNS zones; its agent takes at most ${MAX_LOCATION_ZONES}. Use names in a zone already in use there (or under the location's domain).`
      )
  }
  // Full domains: another domain's certificate on the location is a shared part, made by Hub
  // administrators only: say so before anything is made (the engine refuses it at run time too).
  if (locationCerts.length && facts.actorIsAdmin === false)
    block(
      'SHARED_ADMIN_ONLY',
      `${locationCerts.map((c) => c.domain).join(', ')} ${locationCerts.length === 1 ? 'needs' : 'need'} a certificate on the location's load balancer, a shared part only a Hub administrator makes: ask one to create this app, or to add the first name in that domain.`
    )
  // A zone apex cannot be a CNAME: behind a load balancer it is an alias record to it.
  if (location?.tlsMode === 'load_balancer' && apexNames.length && !location.loadBalancer)
    for (const a of apexNames)
      block(
        'DNS_ZONE_MISSING',
        `${a.name} is a zone apex: its record is an alias to the location's load balancer, whose address the Hub has not read yet. Open the location page (Retry reads it again), then plan again.`,
        a.label
      )

  /** The agent's limits, the image and the stack settings of a Docker creation. */
  function dockerAppBlockers(): void {
    const d = dk as NonNullable<typeof dk>
    if (d.agentState !== 'ok' || !d.health) {
      block(
        d.agentState === 'incompatible'
          ? 'AGENT_INCOMPATIBLE'
          : d.agentState === 'refused'
            ? 'AGENT_REFUSED'
            : 'AGENT_UNREACHABLE',
        d.agentState === 'incompatible'
          ? `The Hub agent of ${d.driver?.name} speaks another API version: upgrade the agent.`
          : d.agentState === 'refused'
            ? `The Hub agent of ${d.driver?.name} refused the Hub (check the driver's token and address).`
            : `The Hub agent of ${d.driver?.name} did not answer.`
      )
      return
    }
    const images = Array.isArray(d.health.images) ? d.health.images : []
    // #15: a private repository must be on the driver's list; the agent takes it from its own
    // HUB_AGENT_IMAGES or (a box the Hub built) the driver's list.
    if (d.registryProblem) block('IMAGE_NOT_IN_REGISTRY_LIST', d.registryProblem)
    else if (d.pullAgentProblem) block('AGENT_TOO_OLD', d.pullAgentProblem)
    else if (!(d.imageAllowed ?? images.includes(d.imageRepo)))
      block(
        'IMAGE_NOT_ALLOWED',
        `The agent does not allow ${d.imageRepo}: add it to HUB_AGENT_IMAGES on the agent.`
      )
    if (!d.settings.ok) {
      block(d.settings.code, d.settings.message)
      return
    }
    const row = d.settings.row
    for (const [id, pin] of Object.entries(row.extension_pins ?? {}).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      const repo = pin.slice(0, pin.indexOf('@'))
      if (!images.includes(repo))
        block(
          'EXTENSION_NOT_ALLOWED',
          `The agent does not allow extension ${id} (${repo}): add it to HUB_AGENT_IMAGES.`
        )
    }
    if (row.fields.redis === 'bundled' && d.health.redis_bundled === false)
      block(
        'REDIS_NOT_OFFERED',
        'The agent offers no bundled Redis (HUB_AGENT_REDIS_IMAGE is not set): pick external Redis and give REDIS_URL.'
      )
    if (
      row.fields.redis === 'external' &&
      !row.fields.settings.REDIS_URL?.trim() &&
      !d.secretKeys.includes('REDIS_URL')
    )
      block('STACK_SETTINGS_MISSING', 'External Redis needs REDIS_URL (a setting or a secret).')
    const v = str(i.version)
    if (VERSION_RE.test(v))
      try {
        stackRoles(v, row.fields.size, d.health.agent_version)
      } catch (err) {
        if (!(err instanceof StackTemplateError)) throw err
        block(err.code, err.message)
      }
  }

  /**
   * Spec 5.10: an environment's database by its choice. A (rds_own): the app's own RDS, made by the
   * providers step before the database step creates the database on it. B (rds_shared): the
   * location's shared server, not probed (it takes connections from the location's box). C
   * (bundled): a Postgres service in the stack (agent 0.2.6). A server elsewhere stays allowed on
   * a location, with the DB_MAY_NOT_REACH warning.
   */
  function planEnvDatabase(
    e: CreateAppInput['environments'][number],
    label: string,
    appKey: string,
    envKey: string,
    namesOk: boolean
  ): CreationPlanDatabase {
    const none: CreationPlanDatabase = {
      mode: 'automatic',
      server_name: null,
      database_name: '',
      login_name: null,
      engine: 'pg',
      checklist: null
    }
    const choice = databaseChoiceOf(e, i)
    if (choice?.kind === 'bad') {
      block(
        'BAD_DATABASE_CHOICE',
        'The database choice must be rds_own, rds_shared, bundled or server.',
        label
      )
      return none
    }
    if (choice && choice.kind !== 'server' && !location) {
      block(
        'DATABASE_CHOICE_NOT_OFFERED',
        'An own RDS instance, the shared RDS and a database on the box are offered on an AWS deploy location only.',
        label
      )
      return none
    }
    if (choice?.kind === 'rds_own') {
      if (!RDS_CLASS_RE.test(choice.instance_class))
        block('BAD_DATABASE_CHOICE', 'The RDS instance class must look like db.t4g.micro.', label)
      if (
        !Number.isInteger(choice.storage_gb) ||
        choice.storage_gb < RDS_MIN_GB ||
        choice.storage_gb > RDS_MAX_GB
      )
        block(
          'BAD_DATABASE_CHOICE',
          `RDS storage is a whole number of GiB, ${RDS_MIN_GB} to ${RDS_MAX_GB}.`,
          label
        )
      const hubCidrs = hubDatabaseCidrs(dk?.driver?.config.hub_cidrs)
      if (!hubCidrs.ok) block('DB_NEEDS_HUB_ADDRESS', hubCidrs.message, label)
      else dbOpenToHub.push(label)
      if (!location?.rdsCa) block('RDS_CA_MISSING', RDS_CA_MISSING_MESSAGE, label)
      if (!location?.rdsSubnetGroup)
        block(
          'RDS_NOT_OFFERED',
          `${dk?.driver?.name ?? 'This deploy location'} has no RDS subnet group: an own RDS instance cannot be made in its network.`,
          label
        )
      const given = (e.database && typeof e.database === 'object' ? e.database : {}) as Record<
        string,
        unknown
      >
      const names = plannedDatabaseNames(appKey, envKey, 'pg', {
        database_name: given.database_name,
        login_name: given.login_name
      })
      if (namesOk || given.database_name !== undefined) {
        const dbWhy = databaseNameProblem('pg', names.database_name)
        if (dbWhy) block('DATABASE_NAME_INVALID', dbWhy, label)
      }
      if (keyOk || (given.login_name !== undefined && given.login_name !== null)) {
        const loginWhy = loginNameProblem('pg', names.login_name)
        if (loginWhy) block('DATABASE_NAME_INVALID', loginWhy, label)
      }
      return {
        mode: 'rds',
        server_name: namesOk ? rdsIdentifier(appKey, envKey) : null,
        database_name: names.database_name,
        login_name: names.login_name,
        engine: 'pg',
        checklist: null,
        rds: { instance_class: choice.instance_class, storage_gb: choice.storage_gb }
      }
    }
    if (choice?.kind === 'bundled') {
      const h = dk?.health ?? null
      if (h && !agentVersionAtLeast(h.agent_version, BUNDLED_DB_AGENT_MIN_VERSION))
        block(
          'AGENT_TOO_OLD',
          `A database on the box needs Hub agent ${BUNDLED_DB_AGENT_MIN_VERSION} or later (${dk?.driver?.name ?? 'this location'} runs ${h.agent_version ?? 'an unknown version'}): update the agent first.`,
          label
        )
      else if (h?.postgres_offered === false)
        block(
          'POSTGRES_NOT_OFFERED',
          'The agent offers no database on the box (HUB_AGENT_POSTGRES_IMAGE is not set).',
          label
        )
      return { ...none, mode: 'bundled', database_name: BUNDLED_DB_NAME }
    }
    if (choice?.kind === 'rds_shared' && !location?.sharedDbServerId) {
      block(
        'NO_SHARED_DATABASE',
        `${dk?.driver?.name ?? 'This deploy location'} has no shared database: pick another database.`,
        label
      )
      return none
    }
    const spec = databaseSpecOf(e, i, location) ?? {}
    // A server the location did not make: the location's box may not reach it (a warning only;
    // the creation's database check then fails clearly when it cannot).
    if (location && Number(spec.server_id) !== location.sharedDbServerId) mayNotReach.push(label)
    // The location's own shared server takes connections from its box (and the Hub's address):
    // never looked up from here, whichever shape picked it.
    const shared =
      !!location?.sharedDbServerId && Number(spec.server_id) === location.sharedDbServerId
    // The Hub signs in to the shared RDS with its master login: only with the RDS bundle (a Neon
    // shared database chains to public roots and needs none).
    if (shared && !location?.sharedDbNeon && !location?.sharedDbPublicTls && !location?.rdsCa)
      block('RDS_CA_MISSING', RDS_CA_MISSING_MESSAGE, label)
    return planDatabase(spec, label, appKey, envKey, namesOk, !shared)
  }

  function planDatabase(
    d: unknown,
    label: string,
    appKey: string,
    envKey: string,
    namesOk: boolean,
    /** Look the name up on an automatic server (not on a location's private shared RDS). */
    probe = true
  ): CreationPlanDatabase {
    const spec = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>
    const none: CreationPlanDatabase = {
      mode: 'automatic',
      server_name: null,
      database_name: '',
      login_name: null,
      engine: 'mssql',
      checklist: null
    }

    if (spec.database_id !== undefined) {
      const id = Number(spec.database_id)
      const row = Number.isInteger(id) ? facts.existing[id] : undefined
      if (!row) {
        block(
          'DATABASE_NOT_READY',
          `There is no Hub database #${cut(String(spec.database_id), 12)}.`,
          label
        )
        return { ...none, mode: 'existing' }
      }
      if (seenDbId.has(id))
        block('DATABASE_IN_USE', `${row.database_name} is given to two environments.`, label)
      else if (row.environment)
        block(
          'DATABASE_IN_USE',
          `${row.database_name} already belongs to ${row.environment.app_key}/${row.environment.env_key}.`,
          label
        )
      seenDbId.add(id)
      // 0.3.215: a SQLite record is a file a shared deployment keeps for an app it places; a new
      // app's own stack keeps its SQLite file in its stack settings instead.
      if (row.engine === 'sqlite') {
        block(
          'SQLITE_PLACE_ONLY',
          `${row.database_name} is a SQLite record: it is used by placing an environment on a shared deployment of size small, not by a new app's own stack.`,
          label
        )
        return { ...none, mode: 'existing' }
      }
      if (row.status !== 'ready')
        block(
          'DATABASE_NOT_READY',
          `${row.database_name} is ${row.status}: only a ready database can be used.`,
          label
        )
      const holds =
        row.last_check?.state === 'nivaro'
          ? {
              migrations: row.last_check.migrations ?? null,
              last_migration: row.last_check.last_migration ?? null
            }
          : null
      return {
        mode: 'existing',
        server_name: row.server_name,
        database_name: row.database_name,
        login_name: row.login_name,
        engine: row.engine,
        checklist: null,
        ...(holds ? { holds_nivaro: holds } : {})
      }
    }

    const sid = Number(spec.server_id)
    const server = Number.isInteger(sid) ? facts.servers[sid] : undefined
    if (!server) {
      block(
        'BAD_SERVER',
        'Pick the database server for this environment, or an existing database.',
        label
      )
      return none
    }
    const serverWhy = serverProblem(server)
    if (serverWhy) block('BAD_SERVER', serverWhy, label)
    const automatic = server.provision_mode === 'automatic'
    if (!namesOk && spec.database_name === undefined)
      return {
        ...none,
        mode: automatic ? 'automatic' : 'manual',
        server_name: server.name,
        engine: server.engine
      }

    const names = plannedDatabaseNames(appKey, envKey, server.engine, spec)
    const dbWhy = databaseNameProblem(server.engine, names.database_name)
    // A bad app key makes no default login worth judging (BAD_KEY already says it); a login
    // typed for the environment is still checked.
    const loginGiven = spec.login_name !== undefined && spec.login_name !== null
    const loginWhy = keyOk || loginGiven ? loginNameProblem(server.engine, names.login_name) : null
    if (dbWhy) block('DATABASE_NAME_INVALID', dbWhy, label)
    if (loginWhy) block('DATABASE_NAME_INVALID', loginWhy, label)

    if (!dbWhy) {
      const host = hostKey(server.host)
      const dbKey = `${host}\u0000${names.database_name.toLowerCase()}`
      if (
        facts.recordedNames.some(
          (r) =>
            hostKey(r.host) === host &&
            r.database_name.toLowerCase() === names.database_name.toLowerCase()
        )
      )
        block(
          'DATABASE_RECORDED',
          `The Hub already records ${names.database_name} on ${server.name}.`,
          label
        )
      else if (seenDbName.has(dbKey))
        block('DATABASE_RECORDED', `${names.database_name} is given to two environments.`, label)
      seenDbName.add(dbKey)

      // gather.ts probes only with a good app key: without one there is no verdict to read.
      if (automatic && !serverWhy && keyOk && probe) {
        const has = facts.serverHas[`${server.id}:${names.database_name}`]
        if (has === true)
          block(
            'DATABASE_EXISTS',
            `${server.name} already has a database ${names.database_name}: pick another name or adopt it.`,
            label
          )
        else if (has !== false) block('SERVER_UNREACHABLE', `${server.name} did not answer.`, label)
      }
    }
    if (!loginWhy && (keyOk || loginGiven)) {
      const loginKey = `${hostKey(server.host)}\u0000${names.login_name.toLowerCase()}`
      if (seenLogin.has(loginKey))
        block(
          'DATABASE_RECORDED',
          `The login ${names.login_name} is given to two environments.`,
          label
        )
      seenLogin.add(loginKey)
    }

    return {
      mode: automatic ? 'automatic' : 'manual',
      server_name: server.name,
      database_name: names.database_name,
      login_name: names.login_name,
      engine: server.engine,
      checklist:
        automatic || dbWhy || loginWhy
          ? null
          : dbaChecklist(publicServer(server), names.database_name, names.login_name)
    }
  }

  // GitLab project + Hub address (after the environments: the Hub address check needs their names)
  const projectPath = gitlab
    ? `${t?.config?.namespace ?? ''}${t?.config?.namespace ? '/' : ''}${key}-deploy`
    : ''
  if (gitlab && targetOk && keyOk) {
    if (facts.projectExists === true)
      block(
        'PROJECT_EXISTS',
        `GitLab already has a project ${projectPath}: the Hub creates the deploy repository itself.`
      )
    else if (facts.projectExists === 'unreachable')
      block('GITLAB_UNREACHABLE', `GitLab did not answer for ${projectPath}.`)
  }
  // A shared app is not told HUB_URL by the creation (the deployment carries it); its hub token
  // is issued by the placement when the app serves.
  const hubWhy = kind === 'shared' ? null : hubUrlProblem(facts.hubUrl, appHosts)
  if (hubWhy) block('NO_HUB_URL', hubWhy)

  // Shared: the deployment's connection budget takes every new environment's pool.
  if (sh && targetOk && planned.length) {
    const want = poolMax * planned.length
    const used = facts.shared?.poolUsed ?? 0
    if (used + want > sh.pool_budget)
      block(
        'POOL_BUDGET',
        `${sh.key} has ${Math.max(0, sh.pool_budget - used)} of its ${sh.pool_budget} database connections left; ${planned.length} environment(s) at ${poolMax} each need ${want}.`
      )
  }

  // Plain warnings (never blockers): an existing database that already holds a Nivaro install
  // is legitimate (an app re-created on its old data) but must not surprise anyone.
  const warnings: string[] = []
  for (const p of planned) {
    const d = p.database
    if (d.mode !== 'existing' || !d.holds_nivaro) continue
    const n = d.holds_nivaro
    const ledger =
      n.migrations != null
        ? ` (${n.migrations} migrations${n.last_migration ? `, last ${n.last_migration}` : ''})`
        : ''
    warnings.push(
      `${p.key}: ${d.database_name} already holds a Nivaro install${ledger}: the app starts on that data and its users, and the first administrator is made only if it has none. Make sure no other app still uses it.`
    )
  }

  const warningCodes: string[] = []
  if (mayNotReach.length) {
    warningCodes.push('DB_MAY_NOT_REACH')
    for (const label of mayNotReach)
      warnings.push(
        `${label}: the database server is not one this deploy location made, so its box may not reach it. Open the server to the location's address, or the creation's database step fails.`
      )
  }

  if (dbOpenToHub.length) {
    warningCodes.push('DB_OPEN_TO_HUB')
    for (const label of dbOpenToHub)
      warnings.push(
        `${label}: database port open to the Hub's address (and the location's box) on the app's own RDS instance, TLS required.`
      )
  }

  if (dk?.health) {
    const nodes = dk.health.swarm?.nodes
    if (typeof nodes === 'number' && nodes > 1 && (dk.health.volume_driver ?? 'local') === 'local')
      warnings.push(
        `The swarm has ${nodes} nodes and the agent keeps volumes on each node (local): a stack's uploads stay on the node a task ran on. Set a shared volume driver on the agent before you rely on uploads.`
      )
    if (planned.some((p) => p.database.holds_nivaro) && !dk.secretKeys.includes('ENCRYPTION_KEY'))
      warnings.push(
        'A new ENCRYPTION_KEY is generated: values the old install sealed with its own key stay unreadable unless you enter that key as the secret ENCRYPTION_KEY.'
      )
  }

  // Preview lines: names only.
  const lines: string[] = []
  if (t) lines.push(`Fork ${t.config.template_project} into ${projectPath} (target ${t.name}).`)
  if (gh)
    lines.push(
      `Create the GitHub repository ${key} from ${gh.config.template} (target ${gh.name}); each environment gets a GitHub environment with its secrets, and ${gh.config.deploy_workflow} deploys it.`
    )
  if (dk?.driver) {
    lines.push(
      `Deploy through the Hub agent of ${dk.driver.name}${dk.health ? ` (${edge === 'publish' ? 'published port' : 'traefik'} edge)` : ''}.`
    )
    const ids = Object.keys(pins).sort()
    lines.push(
      `Install Nivaro ${version || '(no version)'} (${dk.imageRepo})${ids.length ? ` with ${ids.join(', ')}` : ' with no extensions'}.`
    )
    lines.push(
      `Stack settings: size ${stackSize}, Redis ${stackRedis}; SESSION_SECRET and ENCRYPTION_KEY${dk.secretKeys.includes('ENCRYPTION_KEY') ? ' (as entered)' : ' generated and'} sealed for each environment.`
    )
  } else if (sh) {
    lines.push(
      `Place every environment on the shared deployment ${sh.key} (Nivaro ${sh.version_pin ?? 'its version'}), ${poolMax} database connections each.`
    )
    if (extensionIds.length) lines.push(`Extensions: ${extensionIds.join(', ')}.`)
  } else lines.push(`Install Nivaro ${version || '(no version)'} with no extensions.`)
  // Full domains, load balancer mode: a certificate for each other domain the names need.
  for (const c of locationCerts)
    lines.push(
      `Ask ACM for a certificate for ${c.domain} (*.${c.domain} and ${c.domain}), validated in its Route 53 zone, and add it to the HTTPS listener of ${dk?.driver?.name ?? 'the location'}'s load balancer: a shared part of the location, made once and kept for later apps (Hub administrators only), $0.00 a month (public ACM certificates are free).`
    )
  for (const p of planned) {
    const d = p.database
    const dbLine =
      d.mode === 'existing'
        ? `use the existing database ${d.database_name}${d.server_name ? ` on ${d.server_name}` : ''}`
        : d.mode === 'rds'
          ? `make the app's own RDS instance ${d.server_name ?? ''} (Postgres ${d.rds?.instance_class ?? ''}, ${d.rds?.storage_gb ?? ''} GiB, billed to this app) in the location's network, with a security group that lets the location's box in; then create database ${d.database_name} and login ${d.login_name} on it`
          : d.mode === 'bundled'
            ? 'a Postgres database on the box, in the stack: no managed backups, it lives and dies with the box'
            : d.mode === 'automatic'
              ? `create database ${d.database_name} and login ${d.login_name} on ${d.server_name}`
              : `ask the DBA for database ${d.database_name} and login ${d.login_name} on ${d.server_name}`
    lines.push(`${p.key}: ${dbLine}.`)
    if (gitlab)
      lines.push(
        `${p.key}: branch ${p.branch} (promoted from ${p.source_branch}), stack ${p.stack_name ?? '—'}.`
      )
    else if (kind === 'docker')
      lines.push(
        `${p.key}: stack ${p.stack_name ?? '—'} (promoted from ${p.source_branch})${p.stack?.publish_port ? `, published on port ${p.stack.publish_port}` : ''}.`
      )
    if (p.hostname)
      lines.push(
        p.dns_mode === 'manual'
          ? `${p.key}: ${p.base_url} — the DNS name is requested by ticket; the Hub waits until it answers.`
          : `${p.key}: ${p.base_url}.`
      )
    if (p.hostname && p.extra_hostnames?.length)
      lines.push(
        `${p.key}: ${p.extra_hostnames.join(', ')} answer 301 to https://${p.hostname} (path and query kept).`
      )
    // Task 33: an Entra part's registration gets the redirect URI from the Hub itself.
    const entraPart = (p.providers ?? []).some((x) => x.type === ENTRA_APP_TYPE)
    if (p.redirect_uri && !entraPart)
      lines.push(
        sh
          ? `${p.key}: add the redirect URI ${p.redirect_uri} to the deployment's app registration.`
          : `${p.key}: add the redirect URI ${p.redirect_uri} to the app registration.`
      )
    // Task 11a: provider parts and a Route 53 name record (the providers step).
    if (p.dns_record && p.hostname)
      for (const n of [p.hostname, ...(p.extra_hostnames ?? [])]) {
        const apex = apexNames.some((a) => a.name === n)
        lines.push(
          naming?.dns_mode === 'cloudflare'
            ? `${p.key}: the Hub makes the Cloudflare DNS record ${n} in the zone.`
            : apex
              ? `${p.key}: the Hub makes the Route 53 record ${n} at its zone apex (${location?.tlsMode === 'load_balancer' ? "an alias A record to the location's load balancer" : "an A record to the location's elastic IP"}).`
              : `${p.key}: the Hub makes the Route 53 record ${n} in its hosted zone.`
        )
      }
    for (const part of p.providers ?? [])
      lines.push(
        partLine(p.key, {
          type: part.type as CreateProviderType,
          connection_id: part.connection_id
        })
      )
  }
  if (email && EMAIL_RE.test(email)) lines.push(`First administrator: ${email}.`)

  return {
    ok: blockers.length === 0,
    blockers,
    lines,
    warnings,
    ...(warningCodes.length ? { warning_codes: warningCodes } : {}),
    app: { key, name, project_path: projectPath },
    target: { kind, name: targetName },
    environments: planned,
    ...(locationCerts.length ? { location_certs: locationCerts } : {})
  }
}
