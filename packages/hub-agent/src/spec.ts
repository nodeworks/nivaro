// The StackSpec: the only thing the Hub may ask the agent to run. The schema
// is CLOSED — any field not listed here is refused — because it is the safety
// line between the Hub and the Docker host: no binds, no privileged mode, no
// capabilities, no host network, no images outside the allow-list.
// Pure: no I/O. Answers never echo a value, only field paths and codes.
import { Buffer } from 'node:buffer'
import { checkEdgeTls, type EdgeTls } from './edge-tls.js'
import { repoAllowed } from './hub-images.js'
import { parsePinned } from './image-ref.js'
import { KNOWN_ENV_KEYS } from './known-env.js'
import { ENV_KEY_RE } from './names.js'
import { folderOk, nfsExport } from './volumes.js'

export type Role = 'all' | 'web' | 'worker' | 'realtime' | 'importer' | 'exporter'

export type RoleSpec = {
  role: Role
  replicas: number
  cpus?: number
  memory_mb?: number
  env?: Record<string, string>
}

export type StackSpec = {
  owner: { app: string } | { shared: string }
  environment: string
  image: string
  roles: RoleSpec[]
  env: Record<string, string>
  secrets: Record<string, string>
  hostnames: string[]
  redis: 'bundled' | 'external'
  /** 0.2.6: `bundled` = a Postgres service in this stack (the app's DB_* env points at it). */
  database?: 'bundled'
  extensions: Record<string, string>
  publish_port?: number
  /**
   * Phase 6: a shared deployment's catch-all name pattern, `*.<name>` with <name> equal to or
   * under one of the agent's host suffixes (traefik edge only, owner.shared only). Rendered as a
   * Traefik v3 HostRegexp router with priority=1, so any app's Host() router beats it. Not a host
   * claim: it never enters LABEL_HOSTS and never makes another stack's name HOSTNAME_TAKEN.
   */
  host_pattern?: string
  /**
   * 0.2.3: an EXISTING folder under the agent's NFS export (relative, 1–8 segments, no `..`)
   * the stack uses as its uploads instead of `<stack>/uploads`. Never created or changed by the
   * agent; needs an NFS export on the agent (NO_NFS_EXPORT).
   */
  uploads_folder?: string
  /**
   * 0.2.3: where the files sit inside the uploads volume (relative, same rule):
   * STORAGE_LOCAL_ROOT becomes `/app/uploads/<files_subfolder>`. Any volume driver.
   */
  files_subfolder?: string
  /**
   * 0.2.3: `app` = the app services run as uid 1000 (the image's `node` user, ContainerSpec.User
   * 1000:1000) from the start, never as root: for an NFS export with root squash, where root in
   * the container can do nothing on the files. Absent = the image decides (it steps down to 1000).
   */
  run_as?: 'app'
  /**
   * 0.2.5: the certificate Traefik serves for this stack's names (an ACME certificate the Hub
   * holds): the PEM chain and its unencrypted private key. Written to the stack's file in
   * HUB_AGENT_TRAEFIK_DYNAMIC_DIR (edge-tls.ts); the routers then carry `tls=true` and no cert
   * resolver. App owners on the traefik edge only; the leaf must cover every hostname.
   */
  edge_tls?: EdgeTls
  /**
   * 0.2.7: extra names that answer with a 301 to `https://<hostnames[0]>` (path and query kept).
   * App owners on the traefik edge only, at least one hostname, at most MAX_REDIRECT_HOSTNAMES,
   * each allowed like a hostname and none of the stack's own hostnames. Absent = no redirect
   * router: the spec (and its hash) is exactly what 0.2.6 made.
   */
  redirect_hostnames?: string[]
}

/** The part of AgentConfig validation reads (a full AgentConfig satisfies it). */
export type SpecConfig = {
  images: readonly string[]
  /** 0.2.8: the Hub's image list on a box it built (PUT /v1/self/images). Absent = none. */
  hubImages?: readonly string[] | null
  edge: 'traefik' | 'publish'
  hostSuffixes: readonly string[]
  publishPorts: readonly [number, number] | null
  redisImage: string | null
  /** HUB_AGENT_POSTGRES_IMAGE; absent/null = a bundled database is refused. */
  postgresImage?: string | null
  /**
   * HUB_AGENT_ENV_PREFIXES (ruling P4-23): env / secret keys under these prefixes are allowed on
   * top of the Nivaro app's known config keys. Absent = none.
   */
  envPrefixes?: readonly string[]
  /** HUB_AGENT_TRAEFIK_VERSION (P6-34); absent = 3. A host_pattern needs v3 (HostRegexp). */
  traefikVersion?: 2 | 3
  /** The uploads volume options: an NFS `device` makes `uploads_folder` possible. */
  volumeOpts?: Record<string, string> | null
  /** 0.2.5 HUB_AGENT_TRAEFIK_DYNAMIC_DIR: set = a stack may carry `edge_tls`. */
  traefikDynamicDir?: string | null
  /** HUB_AGENT_EDGE_TLS; false = a load balancer ends TLS, no stack certificate. Absent = true. */
  edgeTls?: boolean
  /**
   * 0.2.7: DNS zones the Hub declared for a box it built (PUT /v1/self/zones, self-update on
   * only): a name equal to a zone or under it is allowed beside the host suffixes. Absent/empty =
   * the host suffixes alone, as before.
   */
  hubZones?: readonly string[]
}

export type FieldCode =
  | 'UNKNOWN_FIELD'
  | 'REQUIRED'
  | 'BAD_KEY'
  | 'IMAGE_NOT_ALLOWED'
  | 'IMAGE_NOT_PINNED'
  | 'ENV_FORBIDDEN'
  | 'ENV_NOT_ALLOWED'
  | 'ROLE_BAD'
  | 'REPLICAS_BAD'
  | 'LIMIT_BAD'
  | 'HOSTNAME_NOT_ALLOWED'
  | 'TOO_MANY'
  | 'TOO_LONG'
  | 'PORT_NOT_ALLOWED'
  | 'REDIS_NOT_CONFIGURED'
  | 'POSTGRES_NOT_OFFERED'
  | 'SECRET_MISSING'
  | 'EXTENSION_ID_BAD'
  | 'SETTING_INVALID'
  | 'SHARED_KEY_MISMATCH'
  | 'ROLE_NOT_SHARED'
  | 'ROLE_NEEDS_TRAEFIK_V3'
  | 'FOLDER_BAD'
  | 'NO_NFS_EXPORT'
  | 'RUN_AS_BAD'
  | 'TLS_BAD'
  | 'TLS_KEY_MISMATCH'
  | 'TLS_NAME_NOT_COVERED'
  | 'TLS_NAME_OUTSIDE_STACK'
  | 'TLS_NOT_FOR_SHARED'
  | 'TLS_NEEDS_TRAEFIK'
  | 'TLS_NOT_CONFIGURED'

export type FieldError = { field: string; code: FieldCode }

export type SpecResult = { ok: true; spec: StackSpec } | { ok: false; fields: FieldError[] }

/** owner.app / owner.shared / environment. */
export const OWNER_KEY_RE = /^[a-z][a-z0-9-]{1,62}$/
export const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
// `exporter` (Nivaro NIVARO_ROLE=exporter, 0.3.184+): background exports only, never routed.
export const ROLES: readonly Role[] = ['all', 'web', 'worker', 'realtime', 'importer', 'exporter']
export const ROLE_ENV_KEYS: readonly string[] = [
  'SOCKETS',
  'CRON_TICKS',
  'IMPORT_WORKER',
  'MEDIA_WORKER',
  'VIDEO_RENDER'
]

const TOP_FIELDS = new Set([
  'owner',
  'environment',
  'image',
  'roles',
  'env',
  'secrets',
  'hostnames',
  'redis',
  'database',
  'extensions',
  'publish_port',
  'host_pattern',
  'uploads_folder',
  'files_subfolder',
  'run_as',
  'edge_tls',
  'redirect_hostnames'
])
const ROLE_FIELDS = new Set(['role', 'replicas', 'cpus', 'memory_mb', 'env'])

const MAX_REPLICAS = 10
const MAX_TOTAL_REPLICAS = 30
const MAX_ENV = 200
const MAX_SECRETS = 50
const MAX_HOSTNAMES = 10
/** 0.2.7: names a stack may redirect to its first hostname. */
export const MAX_REDIRECT_HOSTNAMES = 4
const MAX_EXTENSIONS = 20
const MAX_ENV_BYTES = 4096
const MAX_SECRET_BYTES = 65536

/**
 * Every env key renderServices sets itself — THE one list. The validator
 * refuses each from the spec as env, as a secret (Nivaro reads /run/secrets/X
 * in place of env X); every `<KEY>_FILE` is refused; only role env may carry the role
 * keys. REDIS_URL is the agent's only while redis is bundled.
 */
export const AGENT_SET_ENV_KEYS: readonly string[] = [
  'NIVARO_ROLE',
  'REDIS_URL',
  'STORAGE_LOCAL_ROOT',
  ...ROLE_ENV_KEYS
]

/**
 * The database settings the agent sets itself while `database` is `bundled` (0.2.6): refused from
 * the spec then, as env and as a secret except DB_PASSWORD, which the spec must carry as a secret
 * (the Postgres service and the app read the same one). Not refused otherwise: an external
 * database sets all of them.
 */
export const BUNDLED_DB_ENV_KEYS: readonly string[] = [
  'DB_CLIENT',
  'DB_HOST',
  'DB_PORT',
  'DB_DATABASE',
  'DB_USER'
]

/**
 * Keys only the Hub decides (ruling X-2): HUB_SHARED_DEPLOYMENT and HUB_DEPLOYMENT_TOKEN make a
 * process a shared deployment and name it to the Hub — the deployment's mode and identity, which
 * belong to the Hub (phase 6), never to a stack's settings. Refused as env and as a secret —
 * except on an `owner.shared` stack (phase 6, ruling R12), where the Hub's renderer sets them:
 * HUB_SHARED_DEPLOYMENT as env equal to owner.shared (else SHARED_KEY_MISMATCH) and
 * HUB_DEPLOYMENT_TOKEN as a secret only. There they pass both the deny and the allow check.
 */
export const HUB_OWNED_KEYS: readonly string[] = ['HUB_SHARED_DEPLOYMENT', 'HUB_DEPLOYMENT_TOKEN']
/** The Hub-owned key a shared stack carries as env (its value = owner.shared). */
export const SHARED_ENV_KEY = 'HUB_SHARED_DEPLOYMENT'
/** The Hub-owned key a shared stack carries as a secret (the deployment token). */
export const SHARED_SECRET_KEY = 'HUB_DEPLOYMENT_TOKEN'

/**
 * Credentials a spec may carry only as a secret, never as env (ruling X-2): the hub token (the
 * Hub's renderer sets it) and the Hub sign-in client secret.
 */
export const SECRET_ONLY_KEYS: readonly string[] = ['HUB_TOKEN', 'HUB_CLIENT_SECRET']

/**
 * The NIVARO_* keys a spec may set. Every other NIVARO_* key is refused: the
 * image entrypoint reads several (NIVARO_APP_UID/GID, NIVARO_RUN_AS,
 * NIVARO_CGROUP_ROOT, NIVARO_MEMINFO, NIVARO_RUNNING_AS_ROOT,
 * NIVARO_ROOT_REASON) to decide which user Node runs as.
 */
export const NIVARO_ENV_ALLOWED: readonly string[] = [
  'NIVARO_ENVIRONMENT',
  'NIVARO_INSTANCE',
  'NIVARO_EXPECTED_DB',
  'NIVARO_HEAP_FROM_CGROUP'
]

/**
 * Process and runtime keys (ruling P4-20: a spec never chooses a program to
 * run, or what a program reads as code): where code is loaded from (PATH,
 * LD_*, NODE_*, OPENSSL_*), whose files the entrypoint chowns while still
 * root (TMPDIR and its fallbacks), outbound TLS trust (NODE_*, SSL_CERT_*),
 * the programs Nivaro runs and what they read (FFMPEG_PATH, FFPROBE_PATH,
 * FFREPORT; Chromium: PUPPETEER_*, CHROMIUM_FLAGS, CHROMIUM_USER_FLAGS;
 * captions: HELP_VIDEO_WHISPER_*, whose command template is spawned), the
 * library loader paths Chromium, ffmpeg and Mesa read (LD_*, VK_*, __EGL_*,
 * LIBGL_*: ruling P4-22), the glibc and GLib/GTK/GStreamer module paths and the VA-API,
 * Mesa, GBM, VDPAU and OpenCL loader keys (GCONV_PATH, LOCPATH, GIO_MODULE_DIR, GTK_PATH,
 * LIBVA_*, MESA_*, GBM_*, VDPAU_*, OCL_ICD_*, GST_PLUGIN_*, GIO_EXTRA_MODULES, GTK_MODULES,
 * GDK_PIXBUF_MODULEDIR, GDK_PIXBUF_MODULE_FILE, GLIBC_TUNABLES, QT_PLUGIN_PATH, XDG_DATA_DIRS,
 * DYLD_*, and the PYTHONPATH / CLASSPATH / PERL5LIB interpreter paths: ruling P4-23 — a second
 * layer under the allow-list, see allowedEnvKey), and
 * SAMBA_SERVER_PATH, a path spliced into a BULK INSERT statement.
 */
const RUNTIME_KEYS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'FFMPEG_PATH',
  'FFPROBE_PATH',
  'FFREPORT',
  'CHROMIUM_FLAGS',
  'CHROMIUM_USER_FLAGS',
  'SAMBA_SERVER_PATH',
  'GCONV_PATH',
  'LOCPATH',
  'GIO_MODULE_DIR',
  'GTK_PATH',
  'GIO_EXTRA_MODULES',
  'GTK_MODULES',
  'GDK_PIXBUF_MODULEDIR',
  'GLIBC_TUNABLES',
  'QT_PLUGIN_PATH',
  'PYTHONPATH',
  'CLASSPATH',
  'PERL5LIB',
  'GDK_PIXBUF_MODULE_FILE',
  'XDG_DATA_DIRS'
])
// LD_* covers LD_PRELOAD / LD_LIBRARY_PATH / LD_AUDIT; VK_, __EGL_ and LIBGL_ are the Vulkan,
// EGL and Mesa loader paths Chromium and ffmpeg read (ruling P4-22). `__EGL_` keys already fail
// ENV_KEY_RE (they start with _); the prefix keeps the list complete if that rule ever widens.
// LIBVA_ … GST_PLUGIN_: the VA-API, Mesa, GBM, VDPAU, OpenCL and GStreamer loaders (ruling P4-23).
const RUNTIME_PREFIXES = [
  'LD_',
  'OPENSSL_',
  'SSL_CERT_',
  'PUPPETEER_',
  'HELP_VIDEO_WHISPER_',
  'VK_',
  '__EGL_',
  'LIBGL_',
  'LIBVA_',
  'MESA_',
  'GBM_',
  'VDPAU_',
  'OCL_ICD_',
  'GST_PLUGIN_',
  'DYLD_'
]

/**
 * An operator prefix (HUB_AGENT_ENV_PREFIXES) that overlaps the deny rules: a prefix of a deny
 * key (GIO_ vs GIO_MODULE_DIR, GTK_ vs GTK_PATH), or a prefix of, or prefixed by, a deny prefix
 * (GST_ vs GST_PLUGIN_, LD_X_ vs LD_). A prefix that merely starts with an exact deny key
 * (TEMPLATE_ vs TEMP, PATHWAY_ vs PATH) opens nothing denied and is fine. Refused at start
 * (ENV_PREFIX_DENIED) so a prefix never even looks like it opens a loader key; the deny rules
 * would still refuse each key.
 */
export function operatorPrefixConflict(prefix: string): boolean {
  const keys = [...RUNTIME_KEYS, ...AGENT_SET_ENV_KEYS, ...HUB_OWNED_KEYS]
  const prefixes = [...RUNTIME_PREFIXES, 'NODE_', 'NIVARO_']
  return (
    keys.some((k) => k.startsWith(prefix)) ||
    prefixes.some((d) => d.startsWith(prefix) || prefix.startsWith(d))
  )
}

function forbiddenBase(k: string, redis: unknown): boolean {
  if (RUNTIME_KEYS.has(k)) return true
  if (HUB_OWNED_KEYS.includes(k)) return true
  if (RUNTIME_PREFIXES.some((p) => k.startsWith(p))) return true
  if (k.startsWith('NODE_') && k !== 'NODE_ENV') return true
  if (k.startsWith('NIVARO_') && !NIVARO_ENV_ALLOWED.includes(k)) return true
  if (AGENT_SET_ENV_KEYS.includes(k)) return !(k === 'REDIS_URL' && redis === 'external')
  return false
}

/**
 * A key the spec may not set. Every `<KEY>_FILE` is refused: Nivaro reads X_FILE
 * as "read X from this path", and a spec never needs one — every secret is
 * mounted at /run/secrets/<KEY>, which Nivaro reads by itself — while an allowed
 * MAIL_FROM_FILE=/run/secrets/ENCRYPTION_KEY would copy one secret into another
 * setting.
 */
export function forbiddenEnvKey(key: string, redis: unknown, database?: unknown): boolean {
  if (key.endsWith('_FILE')) return true
  if (database === 'bundled' && BUNDLED_DB_ENV_KEYS.includes(key)) return true
  return forbiddenBase(key, redis)
}

const KNOWN_ENV = new Set(KNOWN_ENV_KEYS)

/**
 * The allow-list (ruling P4-23): a key the Nivaro app reads (KNOWN_ENV_KEYS, generated from the
 * API's sources by scripts/hub-known-env.mts) or a key under one of the operator's
 * HUB_AGENT_ENV_PREFIXES. Loader variables a child program reads can never be listed in full,
 * so a spec sets only what Nivaro itself reads; the deny rules (forbiddenEnvKey) stay as a
 * second layer.
 */
export function allowedEnvKey(key: string, prefixes: readonly string[] = []): boolean {
  return KNOWN_ENV.has(key) || prefixes.some((p) => key.startsWith(p))
}

/** A key a spec may carry as env or secret: allowed AND not refused by the deny rules. */
export function acceptedEnvKey(
  key: string,
  redis: unknown,
  prefixes: readonly string[] = []
): boolean {
  return allowedEnvKey(key, prefixes) && !forbiddenEnvKey(key, redis)
}

/**
 * Keys whose value Nivaro writes as ONE line of a file another program reads (staged-imports
 * writes SAMBA_USER / SAMBA_PASS / SAMBA_WORKGROUP into smbclient's auth file): a CR or LF
 * would add a line of its own (SETTING_INVALID).
 */
export const ONE_LINE_KEYS: readonly string[] = ['SAMBA_USER', 'SAMBA_PASS', 'SAMBA_WORKGROUP']

function multiLineRefused(key: string, value: string): boolean {
  return ONE_LINE_KEYS.includes(key) && /[\r\n]/.test(value)
}

/** A repository in the Docker reference grammar (no tag, no digest). */
const REPO_STRICT_RE =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\.[a-z0-9-]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/

/** `<repo>[:<tag>]@sha256:<64 lowercase hex>` (P4-34: the digest pins it, a tag is informational). */
function pinnedRepo(ref: string): string | null {
  const p = parsePinned(ref)
  return p && REPO_STRICT_RE.test(p.repo) ? p.repo : null
}

function repoOf(ref: string): string {
  const at = ref.indexOf('@')
  const noDigest = at === -1 ? ref : ref.slice(0, at)
  const slash = noDigest.lastIndexOf('/')
  const colon = noDigest.lastIndexOf(':')
  return colon > slash ? noDigest.slice(0, colon) : noDigest
}

function imageCode(ref: unknown, cfg: SpecConfig): FieldCode | null {
  if (typeof ref !== 'string') return 'REQUIRED'
  const pinned = pinnedRepo(ref)
  // 0.2.8: the operator's HUB_AGENT_IMAGES, or the Hub's list on a box it built (hub-images.ts).
  if (pinned) return repoAllowed(cfg, pinned) ? null : 'IMAGE_NOT_ALLOWED'
  return repoAllowed(cfg, repoOf(ref)) ? 'IMAGE_NOT_PINNED' : 'IMAGE_NOT_ALLOWED'
}

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

function isDnsName(h: string): boolean {
  if (h.length > 253) return false
  const labels = h.split('.')
  return labels.length >= 2 && labels.every((l) => DNS_LABEL_RE.test(l))
}

function underSuffix(h: string, suffixes: readonly string[]): boolean {
  return suffixes.some((s) => {
    const suffix = s.startsWith('.') ? s.toLowerCase() : `.${s.toLowerCase()}`
    return suffix.length > 1 && h.length > suffix.length && h.endsWith(suffix)
  })
}

/** 0.2.7: the name is one of the Hub's zones or sits under one (the zone's apex included). */
export function inHubZone(h: string, zones: readonly string[] | undefined): boolean {
  if (!zones?.length) return false
  return zones.some((z) => {
    const zone = z.toLowerCase()
    return h === zone || (h.length > zone.length + 1 && h.endsWith(`.${zone}`))
  })
}

/** A name the traefik edge may route: under a host suffix, or in a Hub zone (0.2.7). */
function nameAllowed(h: string, cfg: SpecConfig): boolean {
  return underSuffix(h, cfg.hostSuffixes) || inHubZone(h, cfg.hubZones)
}

/** The name is one of the suffixes itself (without its leading dot). */
function isSuffix(h: string, suffixes: readonly string[]): boolean {
  return suffixes.some((s) => (s.startsWith('.') ? s.slice(1) : s).toLowerCase() === h)
}

/**
 * A shared deployment's host pattern: `*.` + a DNS name (≥ 2 labels) that is one of the agent's
 * suffixes or sits under one, so every name the pattern matches is a name the agent may route.
 */
export function hostPatternOk(p: unknown, suffixes: readonly string[]): p is string {
  if (typeof p !== 'string' || !p.startsWith('*.')) return false
  const base = p.slice(2)
  return isDnsName(base) && (isSuffix(base, suffixes) || underSuffix(base, suffixes))
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

const own = (o: Record<string, unknown>) => Object.keys(o)

/** Key text from the caller, echoed in a field path: at most 64 characters. */
const KEY_ECHO_MAX = 64
const cap = (k: string) => (k.length > KEY_ECHO_MAX ? `${k.slice(0, KEY_ECHO_MAX)}…` : k)
/** At most this many field errors in one answer. */
export const MAX_FIELD_ERRORS = 100
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

export function validateStackSpec(body: unknown, cfg: SpecConfig): SpecResult {
  const errs: FieldError[] = []
  const bad = (field: string, code: FieldCode) => {
    if (errs.length < MAX_FIELD_ERRORS) errs.push({ field, code })
  }

  if (!isPlainObject(body)) return { ok: false, fields: [{ field: '', code: 'REQUIRED' }] }

  for (const k of own(body)) if (!TOP_FIELDS.has(k)) bad(cap(k), 'UNKNOWN_FIELD')
  const has = (k: string) => Object.hasOwn(body, k)

  // owner
  let owner: StackSpec['owner'] | null = null
  if (!isPlainObject(body.owner)) bad('owner', 'REQUIRED')
  else {
    const o = body.owner
    const keys = own(o)
    const which = keys.includes('app') ? 'app' : keys.includes('shared') ? 'shared' : null
    if (!which) bad('owner', 'REQUIRED')
    for (const k of keys) if (k !== which) bad(`owner.${cap(k)}`, 'UNKNOWN_FIELD')
    if (which) {
      const v = o[which]
      if (typeof v !== 'string' || !OWNER_KEY_RE.test(v)) bad(`owner.${which}`, 'BAD_KEY')
      else owner = which === 'app' ? { app: v } : { shared: v }
    }
  }

  // environment
  if (!has('environment')) bad('environment', 'REQUIRED')
  else if (typeof body.environment !== 'string' || !OWNER_KEY_RE.test(body.environment)) {
    bad('environment', 'BAD_KEY')
  }

  // image
  if (!has('image')) bad('image', 'REQUIRED')
  else {
    const c = imageCode(body.image, cfg)
    if (c) bad('image', c)
  }

  // redis (read before env: REDIS_URL is forbidden only when bundled)
  const redis = body.redis
  if (redis !== 'bundled' && redis !== 'external') bad('redis', 'REQUIRED')
  else if (redis === 'bundled' && !cfg.redisImage) bad('redis', 'REDIS_NOT_CONFIGURED')

  // database (0.2.6): only `bundled` exists; absent = the app's own DB_* settings
  let database: 'bundled' | undefined
  if (has('database')) {
    if (body.database !== 'bundled') bad('database', 'REQUIRED')
    else if (!cfg.postgresImage) bad('database', 'POSTGRES_NOT_OFFERED')
    else database = 'bundled'
  }

  // env + secrets: the allow-list (ruling P4-23), then the deny rules as a second layer.
  const prefixes = cfg.envPrefixes ?? []
  // R12: on a shared owner the two Hub-owned keys pass both checks, each in its one place.
  const sharedKey = owner && 'shared' in owner ? owner.shared : null

  // secrets
  const secrets: Record<string, string> = {}
  if (!isPlainObject(body.secrets)) bad('secrets', 'REQUIRED')
  else {
    const keys = own(body.secrets)
    if (keys.length > MAX_SECRETS) bad('secrets', 'TOO_MANY')
    for (const k of keys) {
      const v = body.secrets[k]
      const f = `secrets.${cap(k)}`
      const owned = sharedKey !== null && k === SHARED_SECRET_KEY
      if (!ENV_KEY_RE.test(k)) bad(f, 'BAD_KEY')
      else if (!owned && forbiddenEnvKey(k, redis, database)) bad(f, 'ENV_FORBIDDEN')
      else if (!owned && !allowedEnvKey(k, prefixes)) bad(f, 'ENV_NOT_ALLOWED')
      else if (typeof v !== 'string') bad(f, 'REQUIRED')
      else if (bytes(v) > MAX_SECRET_BYTES) bad(f, 'TOO_LONG')
      else if (multiLineRefused(k, v)) bad(f, 'SETTING_INVALID')
      else secrets[k] = v
    }
    // The Postgres service and the app read the one password; a bundled database needs it.
    if (database === 'bundled' && !Object.hasOwn(body.secrets, 'DB_PASSWORD'))
      bad('secrets.DB_PASSWORD', 'SECRET_MISSING')
  }

  // env
  const env: Record<string, string> = {}
  if (!isPlainObject(body.env)) bad('env', 'REQUIRED')
  else {
    const keys = own(body.env)
    if (keys.length > MAX_ENV) bad('env', 'TOO_MANY')
    const secretKeys = isPlainObject(body.secrets) ? own(body.secrets) : []
    for (const k of keys) {
      const v = body.env[k]
      const f = `env.${cap(k)}`
      const owned = sharedKey !== null && k === SHARED_ENV_KEY
      if (!ENV_KEY_RE.test(k)) bad(f, 'BAD_KEY')
      else if ((!owned && forbiddenEnvKey(k, redis, database)) || secretKeys.includes(k)) {
        bad(f, 'ENV_FORBIDDEN')
      }
      // X-2: a credential that may only ever be a secret (mounted at /run/secrets).
      else if (SECRET_ONLY_KEYS.includes(k)) bad(f, 'ENV_FORBIDDEN')
      else if (!owned && !allowedEnvKey(k, prefixes)) bad(f, 'ENV_NOT_ALLOWED')
      else if (typeof v !== 'string') bad(f, 'REQUIRED')
      // The deployment names itself to the Hub with this: it must be the stack's own key.
      else if (owned && v !== sharedKey) bad(f, 'SHARED_KEY_MISMATCH')
      else if (bytes(v) > MAX_ENV_BYTES) bad(f, 'TOO_LONG')
      else if (multiLineRefused(k, v)) bad(f, 'SETTING_INVALID')
      else env[k] = v
    }
  }

  // roles
  const roles: RoleSpec[] = []
  let hasWeb = false
  if (!Array.isArray(body.roles) || body.roles.length === 0) bad('roles', 'REQUIRED')
  else {
    const seen = new Set<string>()
    let total = 0
    body.roles.forEach((r: unknown, i: number) => {
      const p = `roles[${i}]`
      if (!isPlainObject(r)) {
        bad(p, 'REQUIRED')
        return
      }
      for (const k of own(r)) if (!ROLE_FIELDS.has(k)) bad(`${p}.${cap(k)}`, 'UNKNOWN_FIELD')
      const role = r.role
      let okRole = false
      if (typeof role !== 'string' || !(ROLES as readonly string[]).includes(role)) {
        bad(`${p}.role`, 'ROLE_BAD')
      } else if (seen.has(role)) bad(`${p}.role`, 'ROLE_BAD')
      // A shared deployment may run a realtime role (0.2.2: Nivaro's realtime process serves
      // every app of the deployment from 0.3.212; the Hub renders it on large stacks only).
      // Final review E-1: the realtime router's path rule is Traefik v3 PathRegexp syntax; v2
      // would never route it (realtime lost without a word). The publish edge routes no paths.
      else if (role === 'realtime' && cfg.edge === 'traefik' && cfg.traefikVersion === 2)
        bad(`${p}.role`, 'ROLE_NEEDS_TRAEFIK_V3')
      else {
        seen.add(role)
        okRole = true
      }
      const replicas = r.replicas
      const okReplicas =
        typeof replicas === 'number' &&
        Number.isInteger(replicas) &&
        replicas >= 0 &&
        replicas <= MAX_REPLICAS
      if (!okReplicas) bad(`${p}.replicas`, 'REPLICAS_BAD')
      else total += replicas as number

      const out: RoleSpec = { role: role as Role, replicas: replicas as number }
      if (Object.hasOwn(r, 'cpus')) {
        const c = r.cpus
        if (typeof c !== 'number' || !Number.isFinite(c) || c < 0.1 || c > 16) {
          bad(`${p}.cpus`, 'LIMIT_BAD')
        } else out.cpus = c
      }
      if (Object.hasOwn(r, 'memory_mb')) {
        const m = r.memory_mb
        if (typeof m !== 'number' || !Number.isInteger(m) || m < 128 || m > 65536) {
          bad(`${p}.memory_mb`, 'LIMIT_BAD')
        } else out.memory_mb = m
      }
      if (Object.hasOwn(r, 'env')) {
        if (!isPlainObject(r.env)) bad(`${p}.env`, 'REQUIRED')
        else {
          const renv: Record<string, string> = {}
          for (const k of own(r.env)) {
            const v = r.env[k]
            const f = `${p}.env.${cap(k)}`
            if (!ENV_KEY_RE.test(k)) bad(f, 'BAD_KEY')
            else if (!ROLE_ENV_KEYS.includes(k)) bad(f, 'ENV_FORBIDDEN')
            else if (typeof v !== 'string') bad(f, 'REQUIRED')
            else if (bytes(v) > MAX_ENV_BYTES) bad(f, 'TOO_LONG')
            else renv[k] = v
          }
          out.env = renv
        }
      }
      if (okRole && (role === 'web' || role === 'all')) hasWeb = true
      roles.push(out)
    })
    if (seen.has('all') && body.roles.length > 1) bad('roles', 'ROLE_BAD')
    // Task 14: a shared stack is `all` alone, or a split with a `web` (someone serves the apps)
    // and a `worker` (the role that ticks every app's crons: its scheduled jobs, its import
    // fan-out); `importer` and `exporter` are optional beside them (Task 15). Checked only when
    // every role was readable (a bad one has its own code).
    else if (
      sharedKey !== null &&
      seen.size === body.roles.length &&
      !seen.has('all') &&
      !(seen.has('web') && seen.has('worker'))
    )
      bad('roles', 'ROLE_NOT_SHARED')
    if (total > MAX_TOTAL_REPLICAS) bad('roles', 'REPLICAS_BAD')
  }

  // hostnames
  const hostnames: string[] = []
  if (!Array.isArray(body.hostnames)) bad('hostnames', 'REQUIRED')
  else {
    if (body.hostnames.length > MAX_HOSTNAMES) bad('hostnames', 'TOO_MANY')
    // B5: an empty list is a stack with no router (a move's drop_host, a target deployed before
    // its route step). A shared owner on the traefik edge needs a pattern or at least one name.
    if (
      cfg.edge === 'traefik' &&
      sharedKey !== null &&
      body.hostnames.length === 0 &&
      !has('host_pattern')
    ) {
      bad('hostnames', 'REQUIRED')
    }
    body.hostnames.forEach((h: unknown, i: number) => {
      const f = `hostnames[${i}]`
      if (typeof h !== 'string' || !isDnsName(h)) bad(f, 'HOSTNAME_NOT_ALLOWED')
      else if (cfg.edge === 'traefik' && !nameAllowed(h, cfg)) {
        bad(f, 'HOSTNAME_NOT_ALLOWED')
      } else if (hostnames.includes(h)) bad(f, 'HOSTNAME_NOT_ALLOWED')
      else hostnames.push(h)
    })
  }

  // redirect_hostnames (0.2.7): extra names that redirect to hostnames[0]. App owners on the
  // traefik edge only, with at least one hostname; never one of the stack's own names.
  const redirects: string[] = []
  if (has('redirect_hostnames')) {
    const list = body.redirect_hostnames
    if (!Array.isArray(list) || list.length === 0) bad('redirect_hostnames', 'REQUIRED')
    else if (sharedKey !== null || cfg.edge !== 'traefik')
      bad('redirect_hostnames', 'HOSTNAME_NOT_ALLOWED')
    else if (!Array.isArray(body.hostnames) || body.hostnames.length === 0)
      bad('hostnames', 'REQUIRED')
    else if (list.length > MAX_REDIRECT_HOSTNAMES) bad('redirect_hostnames', 'TOO_MANY')
    else
      list.forEach((h: unknown, i: number) => {
        const f = `redirect_hostnames[${i}]`
        if (typeof h !== 'string' || !isDnsName(h) || !nameAllowed(h, cfg))
          bad(f, 'HOSTNAME_NOT_ALLOWED')
        else if (redirects.includes(h) || (body.hostnames as unknown[]).includes(h))
          bad(f, 'HOSTNAME_NOT_ALLOWED')
        else redirects.push(h)
      })
  }

  // host_pattern: shared owners on the traefik edge only, inside the agent's suffixes, and only
  // for Traefik v3 (the pattern router is v3 HostRegexp syntax; v2 would never route it).
  let hostPattern: string | undefined
  if (has('host_pattern')) {
    const p = body.host_pattern
    if (
      sharedKey === null ||
      cfg.edge !== 'traefik' ||
      cfg.traefikVersion === 2 ||
      !hostPatternOk(p, cfg.hostSuffixes)
    ) {
      bad('host_pattern', 'HOSTNAME_NOT_ALLOWED')
    } else hostPattern = p
  }

  // extensions
  const extensions: Record<string, string> = {}
  if (!isPlainObject(body.extensions)) bad('extensions', 'REQUIRED')
  else {
    const keys = own(body.extensions)
    if (keys.length > MAX_EXTENSIONS) bad('extensions', 'TOO_MANY')
    for (const id of keys) {
      const f = `extensions.${cap(id)}`
      if (!EXTENSION_ID_RE.test(id)) {
        bad(f, 'EXTENSION_ID_BAD')
        continue
      }
      const c = imageCode(body.extensions[id], cfg)
      if (c) bad(f, c)
      else extensions[id] = body.extensions[id] as string
    }
  }

  // publish_port
  let publishPort: number | undefined
  if (has('publish_port')) {
    const port = body.publish_port
    const range = cfg.publishPorts
    if (
      cfg.edge !== 'publish' ||
      !range ||
      typeof port !== 'number' ||
      !Number.isInteger(port) ||
      port < range[0] ||
      port > range[1]
    ) {
      bad('publish_port', 'PORT_NOT_ALLOWED')
    } else publishPort = port
  } else if (cfg.edge === 'publish' && hasWeb) bad('publish_port', 'REQUIRED')

  // Files (0.2.3): an adopted folder on the export, the files' sub-folder, the run-as user.
  let uploadsFolder: string | undefined
  if (has('uploads_folder')) {
    const v = body.uploads_folder
    if (!folderOk(v)) bad('uploads_folder', 'FOLDER_BAD')
    else if (nfsExport({ volumeOpts: cfg.volumeOpts }) === null)
      bad('uploads_folder', 'NO_NFS_EXPORT')
    else uploadsFolder = v
  }
  let filesSubfolder: string | undefined
  if (has('files_subfolder')) {
    const v = body.files_subfolder
    if (!folderOk(v)) bad('files_subfolder', 'FOLDER_BAD')
    else filesSubfolder = v
  }
  let runAs: 'app' | undefined
  if (has('run_as')) {
    if (body.run_as !== 'app') bad('run_as', 'RUN_AS_BAD')
    else runAs = 'app'
  }

  // edge_tls (0.2.5): an app stack's own certificate, served by Traefik's file provider.
  let edgeTls: EdgeTls | undefined
  if (has('edge_tls')) {
    if (sharedKey !== null) bad('edge_tls', 'TLS_NOT_FOR_SHARED')
    // 0.2.7: a stack's own certificate covers its hostnames only, never redirect names.
    else if (has('redirect_hostnames')) bad('redirect_hostnames', 'TLS_NAME_NOT_COVERED')
    else if (cfg.edge !== 'traefik') bad('edge_tls', 'TLS_NEEDS_TRAEFIK')
    else if (!cfg.traefikDynamicDir || cfg.edgeTls === false) bad('edge_tls', 'TLS_NOT_CONFIGURED')
    else {
      // Names are checked against the certificate only once every one passed (indices match).
      const namesOk = Array.isArray(body.hostnames) && hostnames.length === body.hostnames.length
      const c = checkEdgeTls(body.edge_tls, namesOk ? hostnames : [], {
        hostSuffixes: cfg.hostSuffixes
      })
      if (c.ok) edgeTls = c.tls
      else for (const f of c.fields) bad(f.field, f.code)
    }
  }

  if (errs.length > 0 || !owner) return { ok: false, fields: errs }

  const spec: StackSpec = {
    owner,
    environment: body.environment as string,
    image: body.image as string,
    roles,
    env,
    secrets,
    hostnames,
    redis: redis as StackSpec['redis'],
    extensions
  }
  if (database !== undefined) spec.database = database
  if (publishPort !== undefined) spec.publish_port = publishPort
  if (hostPattern !== undefined) spec.host_pattern = hostPattern
  if (uploadsFolder !== undefined) spec.uploads_folder = uploadsFolder
  if (filesSubfolder !== undefined) spec.files_subfolder = filesSubfolder
  if (runAs !== undefined) spec.run_as = runAs
  if (edgeTls !== undefined) spec.edge_tls = edgeTls
  if (redirects.length > 0) spec.redirect_hostnames = redirects
  return { ok: true, spec }
}
