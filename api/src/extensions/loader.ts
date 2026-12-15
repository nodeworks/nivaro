import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  emitTrigger,
  type OpFieldSchema,
  type OpHandler,
  registerOp,
  registerTrigger
} from '../flows/registry.js'
import { hooks } from '../hooks/registry.js'
import {
  authenticate,
  isActiveAdmin,
  requireAdmin,
  requireAuth
} from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { registerPortalLinks } from '../services/app-links.js'
import { registerBriefLine } from '../services/approval-brief-lines.js'
import { hasBodySecret, scrubFailedValue, scrubSecretsFor } from '../services/body-secrets.js'
import { currentChain } from '../services/chain.js'
import { type ChainTable, chainFields } from '../services/chain-columns.js'
import { beginChainRoot } from '../services/chain-roots.js'
import { registerConfigSeed } from '../services/config-seeds.js'
import { registerDigestSection } from '../services/daily-digest.js'
import { registerTuningObserver } from '../services/db-tuning/observers/registry.js'
import { isMultiTenant, tenantSource } from '../services/deployment-mode.js'
import { registerRefreshDecl } from '../services/env-refresh/directions.js'
import { registerExtensionKeep } from '../services/env-refresh/registry.js'
import {
  publishExtensionEvent,
  registerExtensionEventHandler
} from '../services/extension-events.js'
import {
  declareSchemaStep,
  extensionsWithSchemaSteps,
  runSchemaChecks,
  runSchemaSteps
} from '../services/extension-schema-steps.js'
import { extensionSendMembers } from '../services/extension-sends.js'
import { type CallOptions, callExternalApi } from '../services/external-apis.js'
import { registerImportProcessor } from '../services/import-processors.js'
import { runRows } from '../services/import-run-rows.js'
import { registerEventSource } from '../services/integration-event-sources.js'
import { registerIntegrityCheck } from '../services/integrity-checks.js'
import {
  isBareAddress,
  registerMailTemplateRoot,
  renderMailTemplate,
  sendRawMail
} from '../services/mail.js'
import { registerMailType, renderViaFlow } from '../services/mail-types.js'
import { notifyUser } from '../services/notification-channels.js'
import { registerOpsSection } from '../services/ops-report/sections.js'
import { registerOpsTask } from '../services/ops-tasks.js'
import { endPartnerSessions, forgetPartnerAccount } from '../services/partner-accounts.js'
import { sendPartnerFile, storePartnerFile } from '../services/partner-files.js'
import { allowPartnerRoutes } from '../services/partner-hosts.js'
import {
  registerPayloadTemplate,
  renderPayloadTemplate
} from '../services/payload-templates/index.js'
import { registerReadinessCheck, retireReadinessCheck } from '../services/readiness.js'
import { registerAfterMove } from '../services/transition-after-move.js'
import { registerTransitionCheck } from '../services/transition-checks.js'
import { resolveExtensionBuild } from './build-identity.js'
import { type BulkActionDef, bulkActionRegistry } from './bulk-actions.js'
import { type CollectionViewDef, collectionViewRegistry } from './collection-views.js'
import { type DashboardWidgetDef, dashboardWidgetRegistry } from './dashboard-widgets.js'
import { type FieldTypeDef, fieldTypeRegistry } from './field-types.js'
import { type ImportParserDef, importParserRegistry } from './import-parsers.js'
import { type ItemActionDef, itemActionRegistry } from './item-actions.js'
import {
  type NotificationChannelDef,
  notificationChannelRegistry
} from './notification-channels.js'
import { notificationSourceRegistry } from './notification-sources.js'
import { relatedNoteRegistry } from './related-notes.js'
import { normalizeRunbooks as normalizeRunbookDecls } from './runbook-decls.js'
import { type StorageAdapter, storageAdapterRegistry } from './storage-adapters.js'
import { type ValidatorDef, validatorRegistry } from './validators.js'
import '../plugin-types.js'
import type { ReadinessResult } from '@nivaro/extension-kit'
import {
  CTX_APPS_MARKER,
  deprecationMessage,
  type ExtensionContext,
  type ExtensionDefinition,
  type ExtensionEnvDecl,
  type ExtensionRunbookDecl,
  type ExtensionSettingDecl,
  KIT_DEPRECATIONS,
  type KitDeprecation,
  watchDeprecatedMembers
} from '@nivaro/extension-kit'
import { registerAiAllowanceCheck } from '../services/ai-allowance.js'
import { registerCacheWarmer } from '../services/cache-warmers.js'
import {
  describeChatMessageActions,
  registerChatMessageAction,
  unregisterChatMessageActions
} from '../services/chat-message-actions.js'
import {
  registerCommentListener,
  unregisterCommentListeners
} from '../services/comment-listeners.js'
import { dropCustomQueryCache } from '../services/custom-query-cache.js'
import {
  describeExtensionTools,
  registerExtensionTool,
  unregisterExtensionTools
} from '../services/extension-tools.js'
import {
  forgetLayoutDependencies,
  registerLayoutDependency
} from '../services/layout-dependencies.js'
import {
  registerMailboxListener,
  unregisterMailboxListeners
} from '../services/mailboxes/listeners.js'
import { registerInsightMetrics, unregisterInsightMetrics } from '../services/partner/insights.js'
import { registerPartnerReach, unregisterPartnerReach } from '../services/partner/reach.js'
import { registerTrailLabels, unregisterTrailLabels } from '../services/partner/trail-words.js'
import { syncQueueRecords } from '../services/queue-sync-records.js'
import { clientGoneSignal, gateServerTiming, withReadGate } from '../services/read-gate.js'
import {
  forgetRecordChangeListeners,
  onRecordChangeNotice,
  setRecordChangeOwnerEnabled
} from '../services/record-change-notices.js'
import { announceRecordAspects } from '../services/record-events.js'
import { runLongSql } from '../services/run-long.js'
import { registerSearchScopes } from '../services/search-scopes.js'
import { registerSignInListener, unregisterSignInListeners } from '../services/signin-listeners.js'
import {
  declarePermission,
  forgetDeclaredPermissions,
  hasPermission,
  markExtensionLoaded
} from '../services/special-permissions.js'
import { registerExtensionSignal, registerExtensionSignalAction } from './signal-registration.js'

export type {
  ExtensionContext,
  ExtensionDefinition,
  ExtensionEnvDecl,
  ExtensionSettingDecl,
  ExtensionSettingValue,
  FlowOpRegistration,
  FlowTriggerRegistration
} from '@nivaro/extension-kit'

import { tenantOrigin } from '../db/tenant-context.js'
import { registerAppKeyed } from '../services/app-forget.js'
import { appMap } from '../services/app-state.js'
import {
  addHelpVideoStarterContexts,
  applyExtensionHelpVideos,
  clearHelpVideoRegistrations,
  declareHelpVideoPage,
  registerHelpVideoStarter
} from '../services/help-video-starters.js'
import {
  type IntegrationErrorRule,
  registerIntegrationErrorExplainers
} from '../services/integration-error-explain.js'
import { type JobRunFormatter, registerJobRunFormatter } from '../services/job-run-sentences.js'
import { currentTenantKey } from '../services/tenant-rooms.js'
import {
  registerExtensionLens,
  unregisterExtensionLenses
} from '../services/traffic-actions/ext-lenses.js'
import { registerTrafficNode, type TrafficNodeDef } from '../services/traffic-taps/nodes.js'

/** The partner account hooks removed with extension-managed accounts (partner workspaces replace
 *  them). Each throws, so the calling extension fails to load with a reason that names the fix. */
const REMOVED_PARTNER_HOOKS = [
  'registerAccountCheck',
  'registerSecondFactor',
  'registerAccountLister',
  'startSetupSession',
  'setPassword'
] as const

export function removedPartnerHooks(extId: string): Record<string, () => never> {
  const out: Record<string, () => never> = {}
  for (const name of REMOVED_PARTNER_HOOKS)
    out[name] = () => {
      throw new Error(
        `Extension ${extId} called ctx.partnerHosts.${name}, which was removed: extension-managed partner accounts are gone. Move its accounts to Partner workspaces (core membership) and drop the call.`
      )
    }
  return out
}
// This core hands extensions ctx.apps: say so before any extension module is imported, so one
// that keys its state on it may declare `shared: true` (extension-kit CTX_APPS_MARKER).
;(globalThis as Record<symbol, unknown>)[Symbol.for(CTX_APPS_MARKER)] = true

export type Extension = ExtensionDefinition

/** Every extension call lands in the external API's Call Logs. A caller that
 *  names its own trigger (`_log.triggeredBy`) keeps it; one that passes nothing
 *  is logged as `extension:<id>` rather than skipped — the log is how an admin
 *  sees what a scheduled job actually sent and got back. */
function withExtensionLog(extId: string, options?: CallOptions): CallOptions {
  const opts = options ?? {}
  return {
    ...opts,
    _log: { ...opts._log, triggeredBy: opts._log?.triggeredBy ?? `extension:${extId}` }
  }
}

/** Whether an external API has a body secret by this name; false when it cannot tell. */
async function extensionHasBodySecret(apiName: string, name: string): Promise<boolean> {
  try {
    return (await hasBodySecret(String(apiName), String(name))) === true
  } catch {
    return false
  }
}

/** A partner answer with every body secret of that API (instance-resolved) put back as its
 *  placeholder — what an extension STORES from a response. Fails CLOSED: when core cannot tell
 *  (the API's config cannot be read) it returns `{ _scrub_failed: true }` (a string value gets
 *  that marker as JSON text), never the raw value. Never throws. */
async function extensionScrubResponse<T>(apiName: string, value: T): Promise<T> {
  try {
    // scrubSecretsFor already fails closed; the cast is the kit's `Promise<T>` contract, whose
    // docstring names the marker.
    return (await scrubSecretsFor(String(apiName), value)) as T
  } catch {
    // Defensive only (scrubSecretsFor never throws): still never the raw value.
    return scrubFailedValue(value) as T
  }
}

export type {
  BulkActionDef,
  CollectionViewDef,
  DashboardWidgetDef,
  FieldTypeDef,
  ImportParserDef,
  ItemActionDef,
  NotificationChannelDef,
  OpFieldSchema,
  OpHandler,
  StorageAdapter,
  ValidatorDef
}

/** Runbooks every loaded extension declared (#720), by extension id. */
export const extensionRunbooks = new Map<string, ExtensionRunbookDecl[]>()

export { normalizeRunbooks } from './runbook-decls.js'

/** The runbook key each loaded extension declared as its quality re-run (`quality_rerun`). */
export const extensionQualityRerun = new Map<string, string>()

/** The declared environment of every loaded extension, by extension id. */
export const extensionEnvDecls = new Map<string, ExtensionEnvDecl[]>()

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,120}$/

function normalizeEnvDecls(raw: unknown): ExtensionEnvDecl[] {
  if (!Array.isArray(raw)) return []
  const out: ExtensionEnvDecl[] = []
  for (const d of raw.slice(0, 60)) {
    const name = typeof d?.name === 'string' ? d.name.trim() : ''
    if (!ENV_NAME.test(name)) continue
    out.push({
      name,
      required: d.required === true,
      description: typeof d.description === 'string' ? d.description.slice(0, 300) : undefined,
      secret: d.secret === true
    })
  }
  return out
}

/** What the environment holds for each declared variable, never the value. */
export function describeExtensionEnv(
  extId: string
): Array<ExtensionEnvDecl & { set: boolean; missing: boolean }> {
  return (extensionEnvDecls.get(extId) ?? []).map((d) => {
    const v = process.env[d.name]
    const set = v !== undefined && v !== ''
    return { ...d, set, missing: !set && d.required === true }
  })
}

/** Every required variable no loaded extension has, `<ext>: NAME`. */
export function missingExtensionEnv(): Array<{ extension: string; name: string }> {
  const out: Array<{ extension: string; name: string }> = []
  for (const [ext] of extensionEnvDecls) {
    for (const d of describeExtensionEnv(ext))
      if (d.missing) out.push({ extension: ext, name: d.name })
  }
  return out
}

export interface PluginManifest {
  uiBundle?: string // filename of the UI bundle, e.g. "ui.js"
  slots?: string[] // informational list of slot names used
  name?: string
  version?: string
}

export interface ExtensionEntry {
  id: string
  status: 'loaded' | 'error' | 'missing'
  enabled: boolean
  path: string
  error?: string
  manifest?: PluginManifest
  cloud?: boolean
  scopes?: string[]
  requires?: string[]
  palette?: Array<{ label: string; path: string }>
  has_settings?: boolean
  has_health_check?: boolean
  /** Capability manifest (#660) — declared list from the export; observed
   *  actuals live in the module map, composed by GET /extensions. */
  declared_capabilities?: string[]
  /** #1089 — which build of the extension is loaded: the export's `build`,
   *  else the `.release-sha` file a deploy writes beside it; null = unknown. */
  build?: string | null
}

// #1089 — lives in a leaf module; re-exported for existing importers.
export { resolveExtensionBuild }

// ─── Paths ────────────────────────────────────────────────────────────────────

// NIVARO_EXTENSIONS_DIR points a process at another extensions folder (absolute path). The local
// development Hub (scripts/hub-dev.sh) runs from the same checkout as an app's dev API and sets
// it to an empty folder, so that app's extensions never load into the Hub.
export const EXTENSIONS_DIR =
  process.env.NIVARO_EXTENSIONS_DIR || new URL('../../extensions', import.meta.url).pathname
const CONFIG_PATH = join(EXTENSIONS_DIR, '.config.json')

// Cloud-internal extensions — loaded only when CLOUD_META_DB_URL is set.
// This directory is not present in the OSS repo; it is injected by the cloud
// deployment pipeline from the private nivaro-cloud repo.
const CLOUD_EXTENSIONS_DIR = new URL('../../cloud-extensions', import.meta.url).pathname

// ─── Config persistence ───────────────────────────────────────────────────────

function readConfig(): Record<string, boolean> {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')) as Record<string, boolean>
  } catch {
    return {}
  }
}

function writeConfig(config: Record<string, boolean>): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2))
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export const extensionRegistry = new Map<string, ExtensionEntry>()

// ── Shared deployment allow-list (Hub phase 6) ───────────────────────────────
// One process serves many apps on a Hub shared deployment, so it runs only the extensions every
// app placed there was cleared for: HUB_SHARED_EXTENSIONS (comma list of ids; the Hub renders it,
// an operator sets it in registered mode). A folder not on the list is never imported, so on a
// shared deployment an extension's folder is named by its id. Self-hosted and Nivaro Cloud load
// every extension, as before.

/** The ids a Hub shared deployment may load, or null (not a shared deployment: no allow-list). */
export function sharedExtensionAllowList(env: NodeJS.ProcessEnv = process.env): string[] | null {
  if (tenantSource(env) !== 'hub') return null
  const ids = (env.HUB_SHARED_EXTENSIONS ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
  return [...new Set(ids)]
}

/** The extension folders this process may import: all of them, except on a shared deployment. */
export function allowedExtensionDirs(dirs: string[]): string[] {
  const allow = sharedExtensionAllowList()
  if (!allow) return dirs
  const set = new Set(allow)
  return dirs.filter((d) => set.has(d))
}

/** May an extension with this id load here (its module's own id, after import)? */
export function extensionIdAllowed(id: string): boolean {
  const allow = sharedExtensionAllowList()
  return !allow || allow.includes(id)
}

/** The listed extensions this shared deployment refused, with why (readiness names them). */
const sharedRefusals = new Map<string, string>()

/**
 * Why this extension may not load here, or null. Only on a Hub shared deployment: its id must be
 * listed in HUB_SHARED_EXTENSIONS and its definition must say `shared: true` (it keeps no state
 * that could carry one app's data into another, ruling P6-8 I-2). Self-hosted and Nivaro Cloud:
 * always null, the flag is ignored.
 */
export function sharedExtensionRefusal(ext: { id?: unknown; shared?: unknown }): string | null {
  if (!sharedExtensionAllowList()) return null
  const id = typeof ext.id === 'string' ? ext.id : ''
  if (!id || !extensionIdAllowed(id)) return 'not listed in HUB_SHARED_EXTENSIONS'
  if (ext.shared !== true)
    return 'it does not declare `shared: true`, so it may keep state that crosses apps'
  return null
}

/** Readiness `shared-extensions`: every listed extension loaded. Ids only (no app data). */
export function judgeSharedExtensions(
  listed: string[],
  loaded: string[],
  refused: ReadonlyMap<string, string> = new Map()
): ReadinessResult {
  const have = new Set(loaded)
  const missing = listed.filter((id) => !have.has(id))
  if (missing.length)
    return {
      status: 'fail',
      detail: `HUB_SHARED_EXTENSIONS lists ${missing.length === 1 ? 'an extension' : 'extensions'} this deployment did not load: ${missing
        .map((id) => (refused.has(id) ? `${id} (refused: ${refused.get(id)})` : id))
        .join(', ')}.`,
      blockers: missing.map((id) =>
        refused.has(id)
          ? `"${id}": refused on a shared deployment — ${refused.get(id)}. Only an extension built to serve many apps from one process may be listed.`
          : `"${id}": mount its build at api/extensions/${id} (the folder named by the id) and check the process log for a load error.`
      )
    }
  return {
    status: 'pass',
    detail: listed.length
      ? `Every listed extension loaded: ${listed.join(', ')}.`
      : 'No extension is listed for this deployment.'
  }
}

let sharedExtensionsReadinessRegistered = false
export function registerSharedExtensionsReadiness(): void {
  if (sharedExtensionsReadinessRegistered) return
  sharedExtensionsReadinessRegistered = true
  registerReadinessCheck({
    id: 'shared-extensions',
    label: 'Listed extensions are loaded',
    group: 'Deploy',
    description:
      'On a Hub shared deployment: every extension in HUB_SHARED_EXTENSIONS loaded. Fails naming a listed extension that is missing or failed to load.',
    run: async () => {
      const listed = sharedExtensionAllowList()
      if (!listed) return { status: 'skip', detail: 'Not a Hub shared deployment.' }
      const loaded = [...extensionRegistry.values()]
        .filter((e) => e.status === 'loaded')
        .map((e) => e.id)
      return judgeSharedExtensions(listed, loaded, sharedRefusals)
    }
  })
}

// ── Extension settings (#112/#505) ───────────────────────────────────────────

export const extensionSettingsDecls = new Map<string, NonNullable<Extension['settings']>>()

const CHAIN_TABLES: ReadonlySet<string> = new Set<ChainTable>([
  'nivaro_activity',
  'nivaro_api_logs',
  'nivaro_erp_submissions',
  'nivaro_erp_submission_attempts',
  'nivaro_external_api_logs',
  'nivaro_workflow_history',
  'nivaro_flow_runs',
  'nivaro_notifications',
  'nivaro_mail_log'
])

/** ctx.chain — shared by the self-hosted and cloud ctx builds. */
export function buildChainContext(): ExtensionContext['chain'] {
  return {
    begin: (root, fn) => beginChainRoot({ source: root.source, ref: root.ref }, fn),
    // A copy: the live store is the whole request's chain context, and an
    // extension that mutated it would re-parent every later write.
    current: () => {
      const cur = currentChain()
      return cur ? { ...cur } : null
    },
    fields: async (table, opts) =>
      CHAIN_TABLES.has(table) ? chainFields(table as ChainTable, opts) : {}
  }
}

/** The declared settings schema for an extension, types normalized (#505). */
export function getExtensionSettingsSchema(extId: string): ExtensionSettingDecl[] {
  return (extensionSettingsDecls.get(extId) ?? []).map((d) => ({
    key: d.key,
    label: d.label,
    type: d.type === 'secret' || d.secret ? 'secret' : (d.type ?? 'string'),
    ...(d.description ? { description: d.description } : {}),
    ...(d.default !== undefined ? { default: d.default } : {}),
    ...(d.production_expect !== undefined ? { production_expect: d.production_expect } : {}),
    has_validate: typeof d.validate === 'function',
    has_on_change: typeof d.on_change === 'function'
  }))
}

/** #13 — the live handlers a setting declared (never serialized). */
export function getSettingHandlers(
  extId: string,
  key: string
): {
  validate?: (value: string | number | boolean | null) => string | null | Promise<string | null>
  on_change?: (value: string | number | boolean | null) => void | Promise<void>
} {
  const d = (extensionSettingsDecls.get(extId) ?? []).find((x) => x.key === key)
  return { validate: d?.validate, on_change: d?.on_change }
}

type SettingValue = string | number | boolean | null

const settingsCache = appMap<string, { values: Record<string, SettingValue>; at: number }>()
export function bustExtensionSettingsCache(extId?: string): void {
  if (extId) settingsCache.delete(extId)
  else settingsCache.clear()
}

function parseSettingValue(raw: string | null, type: ExtensionSettingDecl['type']): SettingValue {
  if (raw == null) return null
  if (type === 'number') {
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }
  if (type === 'boolean') return raw === 'true' || raw === '1'
  return raw
}

export async function readExtensionSettings(extId: string): Promise<Record<string, SettingValue>> {
  const hit = settingsCache.get(extId)
  if (hit && Date.now() - hit.at < 30_000) return hit.values
  const { db } = await import('../db/index.js')
  const decls = getExtensionSettingsSchema(extId)
  const raw: Record<string, string | null> = {}
  for (const d of decls) raw[d.key] = d.default ?? null
  try {
    const rows = (await db('nivaro_extension_settings')
      .where({ extension_id: extId })
      .select('key', 'value')) as Array<{ key: string; value: string | null }>
    for (const r of rows) raw[r.key] = r.value
  } catch {
    /* table missing pre-migration — declared defaults stand */
  }
  const typeByKey = new Map(decls.map((d) => [d.key, d.type]))
  const values: Record<string, SettingValue> = {}
  for (const [key, value] of Object.entries(raw)) {
    values[key] = parseSettingValue(value, typeByKey.get(key) ?? 'string')
  }
  settingsCache.set(extId, { values, at: Date.now() })
  return values
}

// ── Capability manifest (#660) ───────────────────────────────────────────────
// Observed actuals — which ctx members register() (and later runtime code)
// actually touched, recorded by thin wrappers in loadExtension.
const observedCapabilities = new Map<string, Set<string>>()
export function getObservedCapabilities(extId: string): string[] {
  return Array.from(observedCapabilities.get(extId) ?? []).sort()
}
/** #40 — what each extension registered, by kind, for the registry page.
 *  Kept beside the observed-capability ledger: capabilities say WHICH ctx
 *  members were touched, this says WHAT they were given. */
const extensionRegistrations = new Map<string, Map<string, string[]>>()
// ── Extension routes (#813) — every route an extension registers, with the
// gate it carries. An extension's `app.register(plugin, {prefix})` is
// wrapped so an `onRoute` hook inside that scope attributes the plugin's
// routes; a route added straight on the root app is read off its arguments.
export type ExtensionRouteGate = 'public' | 'public-declared' | 'authenticated' | 'admin' | 'custom'

export interface ExtensionRouteRecord {
  method: string
  url: string
  gate: ExtensionRouteGate
  /** The custom gate's function name(s), when `gate` is custom. */
  detail?: string
  /** #770 — `config: { scope: 'enforced' | 'not-scoped' }` on the route: the
   *  extension's own word on whether its read applies User Scopes. Absent =
   *  not declared, listed as unreviewed by the raw-SQL scope coverage report. */
  scope?: 'enforced' | 'not-scoped'
}

export const extensionRoutes = new Map<string, ExtensionRouteRecord[]>()

/** Extension id → display label (the id is the honest label; manifests carry no separate name). */
export function loadedExtensionLabels(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of extensionRoutes.keys()) out[id] = id
  return out
}

type GateFn = (...a: unknown[]) => unknown
const GATE_HOOKS = new Set(['onRequest', 'preValidation', 'preHandler'])

function gateOf(
  route: {
    config?: unknown
    onRequest?: unknown
    preHandler?: unknown
    preValidation?: unknown
  },
  scopeGates: GateFn[] = []
): { gate: ExtensionRouteGate; detail?: string } {
  const list = (v: unknown): GateFn[] =>
    (Array.isArray(v) ? v : v ? [v] : []).filter((f) => typeof f === 'function')
  // A gate added at plugin scope (`f.addHook('preHandler', requireAuth)`)
  // guards every route of that scope and its children exactly like a
  // route-level one — most extensions gate a whole plugin that way.
  const fns = [
    ...scopeGates,
    ...list(route.onRequest),
    ...list(route.preValidation),
    ...list(route.preHandler)
  ]
  if ((route.config as { public?: unknown } | undefined)?.public === true)
    return { gate: 'public-declared' }
  if (fns.includes(requireAdmin as never)) return { gate: 'admin' }
  if (fns.includes(requireAuth as never) || fns.includes(authenticate as never))
    return { gate: 'authenticated' }
  if (fns.length > 0)
    return { gate: 'custom', detail: fns.map((f) => f.name || 'anonymous').join(', ') }
  return { gate: 'public' }
}

function recordRoute(
  extId: string,
  route: { method: string | string[]; url: string } & Parameters<typeof gateOf>[0],
  scopeGates: GateFn[] = []
): void {
  const list = extensionRoutes.get(extId) ?? []
  const { gate, detail } = gateOf(route, scopeGates)
  const declared = (route.config as { scope?: unknown } | undefined)?.scope
  const scope = declared === 'enforced' || declared === 'not-scoped' ? declared : undefined
  for (const m of Array.isArray(route.method) ? route.method : [route.method]) {
    const method = String(m).toUpperCase()
    if (method === 'HEAD') continue
    if (list.some((r) => r.method === method && r.url === route.url)) continue
    list.push({
      method,
      url: route.url,
      gate,
      ...(detail ? { detail } : {}),
      ...(scope ? { scope } : {})
    })
  }
  extensionRoutes.set(extId, list)
}

const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all'])

/**
 * The extension's view of a Fastify instance (or of one of its plugin
 * scopes): every route added through it is recorded with its gate. A
 * scope-level gate hook (`f.addHook('preHandler', requireAuth)`) is kept on
 * the scope and counts for the routes registered after it there and in the
 * scopes it registers; `register` hands the plugin a wrapped child scope;
 * `route()` and the direct route methods are read off their arguments.
 * Everything else passes through. `onRegister` (a capability note) is
 * optional.
 */
export function routeRecordingApp(
  extId: string,
  app: FastifyInstance,
  onRegister?: () => void,
  scopeGates: GateFn[] = []
): FastifyInstance {
  const gates = scopeGates
  return new Proxy(app, {
    get(target, prop) {
      if (prop === 'register') {
        return (plugin: unknown, opts?: unknown) => {
          onRegister?.()
          const wrapped = async (f: FastifyInstance, o: unknown) => {
            // A child scope inherits the gates in force here and keeps its own.
            const child = routeRecordingApp(extId, f, undefined, [...gates])
            await (plugin as (f: FastifyInstance, o: unknown) => unknown)(child, o)
          }
          return (target.register as (p: unknown, o?: unknown) => unknown).call(
            target,
            wrapped,
            opts
          )
        }
      }
      if (prop === 'addHook') {
        return (name: string, fn: unknown) => {
          if (GATE_HOOKS.has(name) && typeof fn === 'function') gates.push(fn as GateFn)
          return (target.addHook as (n: string, f: unknown) => unknown).call(target, name, fn)
        }
      }
      if (prop === 'route') {
        return (opts: { method: string | string[]; url: string }) => {
          recordRoute(extId, withPrefix(target, opts) as never, gates)
          return (target.route as (o: unknown) => unknown).call(target, opts)
        }
      }
      if (typeof prop === 'string' && ROUTE_METHODS.has(prop)) {
        return (url: string, a: unknown, b?: unknown) => {
          const routeOpts = typeof a === 'function' ? {} : ((a as object) ?? {})
          recordRoute(
            extId,
            withPrefix(target, {
              method: prop === 'all' ? ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] : prop,
              url,
              ...routeOpts
            }) as never,
            gates
          )
          return (target[prop as 'get'] as (...x: unknown[]) => unknown).call(target, url, a, b)
        }
      }
      return Reflect.get(target, prop)
    }
  }) as FastifyInstance
}

/** The scope's registered prefix folded onto a route read off its arguments. */
function withPrefix<T extends { url: string }>(scope: FastifyInstance, route: T): T {
  const prefix = (scope as unknown as { prefix?: string }).prefix ?? ''
  if (!prefix || route.url.startsWith(prefix)) return route
  return { ...route, url: `${prefix}${route.url}` }
}

/** Every route with no gate at all, `<ext>: METHOD /url`, for readiness. */
export function ungatedExtensionRoutes(): Array<{
  extension: string
  method: string
  url: string
}> {
  const out: Array<{ extension: string; method: string; url: string }> = []
  for (const [ext, list] of extensionRoutes)
    for (const r of list)
      if (r.gate === 'public') out.push({ extension: ext, method: r.method, url: r.url })
  return out
}

/**
 * The registration members of an extension's context — every `register…`
 * the core accepts, each stamping the capability note and the ledger (#40)
 * — shared by the self-hosted and cloud context builds so the two cannot
 * drift (#812: the cloud build used to skip the ledger entirely).
 */
/**
 * `ctx.integrations.registerTrafficNode` (#1114): an extension names the business system behind
 * its partner calls (MDSi, MWF, a warehouse) as its own Traffic Map node. Ledger kind
 * `traffic_nodes`. A malformed id is logged and skipped — never a throw out of register().
 */
function trafficNodeMembers(
  extId: string,
  note: (capability: string) => void,
  own: (kind: string, label: string) => void
): { registerTrafficNode: (def: TrafficNodeDef) => void } {
  return {
    registerTrafficNode: (def) => {
      note('integrations')
      try {
        const id = registerTrafficNode(extId, def)
        own('traffic_nodes', `${def.id} · ${def.label} (${id})`)
      } catch (err) {
        console.warn(`[extensions] ${extId}: traffic node skipped —`, (err as Error).message)
      }
    }
  }
}

/**
 * Readable ops (#18 / #21): partner error rules and job-run sentences. Spread into the context
 * (like trafficNodeMembers) so the members are typed by the kit source, not a kit build. A bad
 * registration is logged and skipped — never a throw out of register().
 */
function readableOpsMembers(
  extId: string,
  note: (capability: string) => void,
  own: (kind: string, label: string) => void
): { registerErrorExplainers: (rules: IntegrationErrorRule[]) => void } {
  return {
    registerErrorExplainers: (rules) => {
      note('integrations')
      try {
        const n = registerIntegrationErrorExplainers(rules, extId)
        for (const r of (rules ?? []).slice(0, n)) own('integration_error_rules', r.id)
      } catch (err) {
        console.warn(`[extensions] ${extId}: error explainers skipped —`, (err as Error).message)
      }
    }
  }
}

function runFormatterMembers(
  extId: string,
  cronPrefix: string
): {
  describeRun: (id: string, fn: JobRunFormatter, opts?: { exact?: boolean }) => void
} {
  return {
    describeRun: (id, fn, opts) => {
      if (typeof id !== 'string' || !id || typeof fn !== 'function') return
      registerJobRunFormatter(opts?.exact ? id : `${cronPrefix}${id}`, fn, extId)
    }
  }
}

/** Why a `ctx.mail.send` that did not go out did not, in a sentence for the person. */
const MAIL_NOT_SENT: Record<string, string> = {
  unconfigured: 'Email is not set up on this instance (no mail server).',
  dropped:
    'The email went to nobody: every To address was inactive, had bounced before, or was held back by mail test mode (copies are never sent alone).',
  deferred: 'The email was held for a daily summary instead of going out now.'
}

/**
 * ctx.mail.send (2026-12-02): one email to typed addresses through sendRawMail — the platform
 * sender, cc / reply-to / attachments, a mail-log row linked to the record. Never deferred
 * (skipDigest) and never stamped for an automatic retry, whatever the caller passes: the
 * extension decides what a failure means (a vendor send must not move a record on a later
 * retry). Never throws: a mail-server failure answers {ok:false, error, logId of the failed row}.
 * `logRedact` (one-time secrets) is passed through: the mail log masks them and marks the row
 * never to be resent.
 */
export async function extensionMailSend(
  opts: Parameters<NonNullable<ExtensionContext['mail']['send']>>[0]
): ReturnType<NonNullable<ExtensionContext['mail']['send']>> {
  try {
    // Every To / CC / Reply-To entry must be ONE bare address (isBareAddress): a display name or
    // two addresses in one entry would slip past the test-mode allowlist, the bounce list and
    // the inactive-person check, which judge the entry as a whole (review v-t1, 2026-12-02).
    const bad: { first: string | null } = { first: null }
    const list = (v: unknown): string[] => {
      if (v == null) return []
      const out: string[] = []
      for (const raw of Array.isArray(v) ? v : [v]) {
        if (typeof raw !== 'string') {
          bad.first ??= String(raw)
          continue
        }
        const a = raw.trim()
        if (!a) continue
        if (!isBareAddress(a)) bad.first ??= a
        else out.push(a)
      }
      return out
    }
    const to = list(opts.to)
    const cc = list(opts.cc)
    const replyTo = list(opts.replyTo)
    if (bad.first !== null)
      return {
        ok: false,
        status: 'invalid',
        logId: null,
        error: `"${bad.first.slice(0, 120)}" is not an email address (one plain address per entry).`
      }
    if (to.length === 0)
      return { ok: false, status: 'dropped', logId: null, error: 'No recipient address.' }
    const redact = Array.isArray(opts.logRedact)
      ? opts.logRedact.filter((v): v is string => typeof v === 'string' && v !== '')
      : []
    const r = await sendRawMail({
      to,
      ...(cc.length ? { cc } : {}),
      ...(replyTo.length ? { replyTo: replyTo.length === 1 ? replyTo[0] : replyTo } : {}),
      subject: String(opts.subject ?? ''),
      html: String(opts.html ?? ''),
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      collection: opts.collection ?? null,
      item: opts.item ?? null,
      template: opts.template ?? null,
      // One-time secrets: masked in the mail log, and that row is never resent (sendRawMail).
      ...(redact.length ? { logRedact: redact } : {}),
      skipDigest: true,
      // Migration 608: an extension's Message-ID (`<nvr.ext.…>`) — a human reply to it stays the
      // extension's to handle (ctx.mailboxes.onMessage); core inbound mail only tracks its delivery.
      messageIdKind: 'ext'
    })
    if (r.status === 'sent')
      return {
        ok: true,
        status: 'sent',
        logId: r.log_id,
        ...(r.message_id ? { messageId: r.message_id } : {})
      }
    // Test mode with a catch host (Mailpit): the To copy reached the catch inbox — the send
    // did what this environment allows, so the caller may go on as if it went out.
    if (r.caught) return { ok: true, status: 'caught', logId: r.log_id }
    return {
      ok: false,
      status: r.status,
      logId: r.log_id,
      error: MAIL_NOT_SENT[r.status] ?? 'The email was not sent.'
    }
  } catch (err) {
    const logId = (err as { mailLogId?: number | null } | null)?.mailLogId ?? null
    const message = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      status: 'failed',
      logId: typeof logId === 'number' ? logId : null,
      error: message.slice(0, 500) || 'The mail server refused the email.'
    }
  }
}

export function registrationMembers(
  extId: string,
  ctx: Pick<ExtensionContext, 'app' | 'logger' | 'database'>,
  opts: {
    note: (capability: string) => void
    own: (kind: string, label: string) => void
    cronPrefix: string
    /** Run long SQL on the handed-in (tenant) connection, not the default pool. */
    runLongOnTenant?: boolean
    /** The extension's folder — starter help-video packages resolve inside it. */
    extDir?: string
  }
): Omit<ExtensionContext, 'app' | 'database' | 'logger' | 'settings' | 'cloud'> {
  const { note, own, cronPrefix, runLongOnTenant, extDir } = opts
  return {
    events: {
      publish: (eventType, payload) => {
        note('events')
        return publishExtensionEvent(extId, eventType, payload)
      },
      on: (eventType, fn) => {
        note('events')
        own('event_handlers', eventType)
        registerExtensionEventHandler(extId, eventType, fn)
      }
    },
    callExternalApi: (nameOrId, options) => {
      note('external-apis')
      return callExternalApi(nameOrId, withExtensionLog(extId, options))
    },
    notifyUser: (userId, opts) => {
      note('notifications')
      return notifyUser(ctx.app, userId, opts).then(
        () => undefined,
        () => undefined
      )
    },
    chat: {
      registerCommand: (def) => {
        note('chat')
        void import('../services/chat-commands.js').then((m) => m.registerChatCommand(extId, def))
      },
      registerMessageAction: (def) => {
        note('chat')
        // Validated synchronously so register() learns of a bad action and
        // nothing half-registers; a bad one is logged, never thrown.
        const ok = registerChatMessageAction(extId, def)
        if (ok) own('chat_message_actions', `${def.id} · ${def.label}`)
        else
          ctx.logger.warn(`[extensions] ${extId}: chat message action skipped — bad id/label/when`)
        return ok
      },
      post: async (room, text, o) => {
        note('chat')
        try {
          const { parseRoom, channelByKey } = await import('../services/chat.js')
          const parsed = parseRoom(room)
          if (parsed.kind === 'dm' || parsed.kind === 'unknown') return null
          if (parsed.kind === 'channel') {
            const ch = await channelByKey(parsed.channelKey ?? '')
            if (!ch || ch.is_archived) return null
          }
          if (parsed.kind === 'entity') {
            const { roomTypes } = await import('../services/chat-records.js')
            if (!(await roomTypes()).some((t) => t.prefix === parsed.prefix)) return null
          }
          const { botUserId, chatBotName } = await import('../services/chat-bot.js')
          const botName = o?.as === 'system' ? null : await chatBotName()
          const botId = botName ? await botUserId().catch(() => null) : null
          const { postChatMessage } = await import('../services/chat-send.js')
          const row = await postChatMessage(
            ctx.app,
            botId
              ? { user: null, senderId: botId, senderName: botName, skipVisibility: true }
              : {
                  user: null,
                  senderId: null,
                  senderName: 'Nivaro',
                  system: true,
                  skipVisibility: true
                },
            { room, message: String(text ?? ''), parentId: o?.parent_id ?? null }
          )
          void logActivity({
            action: `${extId}:chat-post`,
            user: botId,
            collection: 'chat_messages',
            item: String(row.id),
            comment: `room ${room}`,
            origin: 'machine'
          })
          return row.id
        } catch {
          return null
        }
      }
    },
    sql: {
      runLong: (sql, o) =>
        runLongSql(sql, runLongOnTenant ? { ...o, knex: ctx.database as never } : o),
      // services/trigger-safe.ts: every core write that reads ids back works on a triggered table.
      triggerSafeReturning: true,
      // #1875 — raw writes announce themselves so open pages refresh.
      announceWrites: (collection, ids, o) =>
        import('../services/raw-write-announcer.js')
          .then(({ announceRawWrites, extensionAnnounceOpts }) =>
            announceRawWrites(collection, ids, extensionAnnounceOpts(o, extId))
          )
          .catch(() => {})
    },
    // S3 (realtime gaps 2026-11-17): `$` aspects (a pipeline move made outside the core
    // transition path, a task or comment written raw) — ids + aspect names, never values.
    realtime: {
      announceAspect: (collection, ids, aspects) => {
        note('realtime')
        return announceRecordAspects(collection, ids, aspects)
      }
    },
    // B1 fix round (efp-ops E1): a raw pipeline move keeps materialized queue rows current.
    queues: {
      syncRecord: async (collection, ids) => {
        note('queues')
        await syncQueueRecords(collection, ids, (msg, err) =>
          ctx.logger.warn({ err, extension: extId }, `queues.syncRecord: ${msg}`)
        )
      }
    },
    logActivity: (entry) => {
      note('activity')
      return logActivity({
        action: `${extId}:${entry.action}`,
        user: entry.user ?? null,
        collection: entry.collection,
        item: entry.item != null ? String(entry.item) : undefined,
        comment: entry.comment,
        // An extension row with no acting user is the extension itself (#518).
        origin: entry.origin ?? (entry.user ? 'person' : 'machine')
      })
    },
    auth: {
      authenticate,
      requireAuth,
      requireAdmin,
      isActiveAdmin,
      // Single sign-on sign-ins, after the session is made (services/signin-listeners.ts).
      onSignIn: (fn) => {
        note('auth')
        if (registerSignInListener(extId, fn)) own('signin_listeners', 'onSignIn')
      }
    },
    hooks: {
      before: (collection, action, fn) => {
        note('hooks')
        // The kit types `query` as a plain record (extensions cannot import core's ItemsQuery);
        // core hands the parsed ItemsQuery, which has no index signature.
        hooks.before(collection, action, fn as unknown as Parameters<typeof hooks.before>[2], {
          extensionId: extId
        })
      },
      after: (collection, action, fn) => {
        note('hooks')
        hooks.after(collection, action, fn as unknown as Parameters<typeof hooks.after>[2], {
          extensionId: extId
        })
      }
    },
    cron: {
      schedule: (id, expression, fn, opts) => {
        note('cron')
        // Hub phase 5 — `scope` ('app' default, 'process') reaches the cron manager only when it
        // is one it knows; self-hosted and cloud ignore it.
        const { scope, ...rest } = opts ?? {}
        ctx.app.cron.schedule(`${cronPrefix}${id}`, expression, fn, {
          extensionId: extId,
          ...rest,
          ...(scope === 'app' || scope === 'process' ? { scope } : {})
        })
      },
      unschedule: (id) => ctx.app.cron.unschedule(`${cronPrefix}${id}`),
      annotate: (id, meta) => ctx.app.cron.annotate(`${cronPrefix}${id}`, meta),
      ...runFormatterMembers(extId, cronPrefix)
    },
    bulkActions: {
      register: (def) => {
        note('bulk-actions')
        own('bulk_actions', `${def.id} · ${def.label}`)
        bulkActionRegistry.register(def)
      }
    },
    itemActions: {
      register: (def) => {
        note('item-actions')
        own('item_actions', `${def.id} · ${def.label}`)
        itemActionRegistry.register(def)
      }
    },
    payloadTemplates: {
      // Validates before any side effect (a bad definition rejects; nothing is registered,
      // seeded, noted or owned); a database failure while seeding is logged, never thrown.
      register: async (def) => {
        await registerPayloadTemplate(extId, def)
        note('payload-templates')
        own('payload_templates', `${def.key} · ${def.label}`)
      },
      render: async (key, scope) => {
        const r = await renderPayloadTemplate(key, scope)
        return { body: r.body, problems: r.problems, version: r.version }
      },
      hasBodySecret: (apiName, name) => extensionHasBodySecret(apiName, name),
      scrubResponse: (apiName, value) => extensionScrubResponse(apiName, value)
    },
    transitions: {
      registerCheck: (fn) => {
        note('transition-checks')
        registerTransitionCheck(extId, fn)
      },
      onAfterMove: (fn) => {
        note('transition-after-move')
        registerAfterMove(extId, fn)
      }
    },
    notificationChannels: {
      register: (def) => {
        note('notification-channels')
        own(
          'notification_channels',
          String(
            (def as { id?: string; key?: string }).id ?? (def as { key?: string }).key ?? 'channel'
          )
        )
        notificationChannelRegistry.register(def)
      }
    },
    notificationSources: {
      register: (provider) => {
        note('notification-sources')
        own(
          'notification_sources',
          String(
            (provider as { id?: string; key?: string }).id ??
              (provider as { key?: string }).key ??
              'source'
          )
        )
        notificationSourceRegistry.register(provider)
      }
    },
    notes: {
      registerSource: (provider) => {
        note('notes')
        own('note_sources', `${provider.id} · ${provider.collection}`)
        relatedNoteRegistry.register(provider)
      },
      registerMachineMarkers: (set) => {
        note('notes')
        own(
          'note_markers',
          [...(set.exact ?? []), ...(set.prefixes ?? []).map((p) => `${p}…`)].join(', ')
        )
        relatedNoteRegistry.registerMachineMarkers(extId, set)
      }
    },
    dashboardWidgets: {
      register: (def) => {
        note('dashboard-widgets')
        own(
          'dashboard_widgets',
          String(
            (def as { type?: string; id?: string }).type ?? (def as { id?: string }).id ?? 'widget'
          )
        )
        dashboardWidgetRegistry.register(def)
      }
    },
    storage: {
      register: (name, adapter) => {
        note('storage')
        own('storage_adapters', name)
        storageAdapterRegistry.register(name, adapter)
      },
      setActive: (name) => storageAdapterRegistry.setActive(name)
    },
    fieldTypes: {
      register: (def) => {
        note('field-types')
        own(
          'field_types',
          String(
            (def as { type?: string; id?: string }).type ??
              (def as { id?: string }).id ??
              'field type'
          )
        )
        fieldTypeRegistry.register(def)
      }
    },
    collectionViews: {
      register: (def) => {
        note('collection-views')
        own(
          'collection_views',
          String(
            (def as { id?: string; type?: string }).id ?? (def as { type?: string }).type ?? 'view'
          )
        )
        collectionViewRegistry.register(def)
      }
    },
    importProcessors: {
      register: (def) => {
        note('import-processors')
        own('import_processors', `${def.key} · ${def.label}`)
        registerImportProcessor(def)
      },
      runRows: (runId) => runRows(runId)
    },
    importParsers: {
      register: (def) => {
        note('import-parsers')
        own(
          'import_parsers',
          String(
            (def as { id?: string; name?: string }).id ??
              (def as { name?: string }).name ??
              'parser'
          )
        )
        importParserRegistry.register(def)
      }
    },
    validators: {
      register: (def) => {
        note('validators')
        own(
          'validators',
          String(
            (def as { id?: string; type?: string }).id ??
              (def as { type?: string }).type ??
              'validator'
          )
        )
        validatorRegistry.register(def)
      }
    },
    approvalBrief: {
      registerLine: (collection, fn) => {
        note('approvalBrief')
        own('approval_brief_lines', collection)
        registerBriefLine(extId, collection, fn)
      }
    },
    digest: {
      registerSection: (fn) => {
        note('digest')
        own(
          'digest_sections',
          fn.name ||
            `section ${(extensionRegistrations.get(extId)?.get('digest_sections')?.length ?? 0) + 1}`
        )
        registerDigestSection(fn)
      }
    },
    readiness: {
      registerCheck: (check) => {
        note('readiness')
        own('readiness_checks', `${check.id} · ${check.label}`)
        registerReadinessCheck(check)
      },
      retireCheck: (id) => {
        note('readiness')
        retireReadinessCheck(String(id))
      }
    },
    tasks: {
      register: (def) => {
        note('tasks')
        own('ops_tasks', `${def.key} · ${def.label}`)
        registerOpsTask(def, extId)
      }
    },
    tuning: {
      registerObserver: (def) => {
        note('tuning')
        own('tuning_observers', `${def.id} · ${def.kind}`)
        registerTuningObserver(def, extId)
      }
    },
    // #2445 — an extension's own expensive read, run by the cache warm (boot +
    // 06:30) after the core queries, inside its budget. A malformed call is
    // logged and skipped, never a throw out of register().
    cache: {
      registerWarm: (name, fn, o) => {
        note('cache')
        try {
          const id = registerCacheWarmer(extId, name, fn, o ?? {})
          own('cache_warmers', id)
        } catch (err) {
          console.warn(`[extensions] ${extId}: cache warmer skipped —`, (err as Error).message)
        }
      },
      // Cached runs of a custom query go after a write: all of them, or only the
      // ones a changed parameter value can be in (services/custom-query-cache.ts).
      dropQuery: async (slug, match) => {
        note('cache')
        try {
          return await dropCustomQueryCache(
            ctx.app.redis,
            String(slug),
            match && typeof match.param === 'string' && Array.isArray(match.values) ? match : null
          )
        } catch {
          return 0
        }
      },
      // The change notices open pages get, in process (services/record-change-notices.ts):
      // the writes a hook never sees — pipeline moves, announced raw writes — included.
      onRecordChange: (fn) => {
        note('cache')
        return onRecordChangeNotice(fn, extId)
      }
    },
    // Global-search prefix scopes (search program 2026-10-28): defaults under the
    // `search_scopes` settings layer (services/search-scopes.ts).
    search: {
      registerScopes: (map) => {
        try {
          registerSearchScopes(map)
        } catch (err) {
          console.warn(`[extensions] ${extId}: search scopes skipped —`, (err as Error).message)
        }
      }
    },
    // Special permissions (migration 600): declared here (no database); the boot writes them to
    // the catalog after every extension loaded (self-hosted), or each app's catalog when that
    // app is migrated (Hub shared deployment). A bad or taken key is logged and skipped.
    permissions: {
      register: (def) => {
        note('permissions')
        try {
          const key = declarePermission(def, { kind: 'extension', extensionId: extId })
          own('permissions', `${key} · ${def.label}`)
        } catch (err) {
          console.warn(`[extensions] ${extId}: permission skipped —`, (err as Error).message)
        }
      },
      has: (user, key) => hasPermission(user as never, key)
    },
    // The heavy-read gate for an extension's own expensive routes (staging
    // army test 2026-10-23: ~50 concurrent worksheet reads, none gated, took
    // every pool connection on every web replica for 30 s).
    reads: {
      route: (handler, o) => {
        const label = `${extId}:${o?.label ?? 'route'}`
        return async (req: any, reply: any) => {
          const who = req?.user?.id != null ? String(req.user.id) : null
          const signal = reply?.raw ? clientGoneSignal(reply.raw) : undefined
          try {
            return await withReadGate(who, () => handler(req, reply), {
              signal,
              label,
              // Runs once the slot is granted, before the handler answers.
              onWait: (waitedMs) => {
                if (reply?.header) gateServerTiming(reply, { waitedMs })
              }
            })
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' && reply && !reply.sent)
              return reply.code(499).send({ error: 'Client closed request' })
            throw err
          }
        }
      }
    },
    comments: {
      onCreated: (fn) => {
        note('comments')
        if (registerCommentListener(extId, fn)) own('comment_listeners', 'onCreated')
      }
    },
    // Connected mailboxes (migration 601): new inbox messages, read-only, once each.
    mailboxes: {
      onMessage: (fn) => {
        note('mailboxes')
        if (registerMailboxListener(extId, fn)) own('mailbox_listeners', 'onMessage')
      },
      coreTakesReply: async (message) => {
        const { coreTakesReply } = await import('../services/inbound-mail/listener.js')
        return coreTakesReply(message)
      }
    },
    opsReport: {
      registerSection: (key, title, build) => registerOpsSection(key, title, build)
    },
    // Environment refresh: what a refresh target keeps + the environments this extension refreshes.
    environments: {
      registerKeep: (entry) => {
        note('environments')
        own('env_keeps', entry?.label ?? String(entry?.id))
        registerExtensionKeep(extId, entry)
      },
      registerRefresh: (decl) => {
        note('environments')
        own('env_refresh', (decl?.directions ?? []).map((d) => `${d.from}→${d.to}`).join(', '))
        registerRefreshDecl(extId, decl)
      }
    },
    // Partner hosts: route prefixes this extension serves on every partner host.
    partnerHosts: {
      // Removed hooks (extension-managed partner accounts): an extension built for an older kit
      // that still calls one is refused loudly at load instead of running with accounts core no
      // longer judges. Not on the kit type; kept so an old build fails closed with a clear reason.
      ...removedPartnerHooks(extId),
      allowRoutes: (prefixes) => {
        note('partner_hosts')
        own('partner_routes', (Array.isArray(prefixes) ? prefixes : []).join(', '))
        allowPartnerRoutes(prefixes)
      },
      accountChanged: (userId) => {
        note('partner_hosts')
        forgetPartnerAccount(String(userId))
      },
      endSessions: (userId) => {
        note('partner_hosts')
        return endPartnerSessions(ctx.app.redis, String(userId))
      },
      // Files for partner-host routes (services/partner-files.ts): the extension judged access.
      sendFile: (reply, fileId, opts) => {
        note('partner_hosts')
        return sendPartnerFile(reply as FastifyReply, String(fileId), opts ?? {})
      },
      storeFile: (input, uploaderUserId) => {
        note('partner_hosts')
        return storePartnerFile(input, String(uploaderUserId))
      }
    },
    // Partner workspaces: code shares (services/partner/shares.ts), reference 'ext:<id>'.
    partners: {
      share: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionShare(ctx.app, extId, input)
      },
      unshare: async (input) => {
        note('partners')
        const { codeSharePartnerRecord } = await import('../services/partner/shares.js')
        const done = await codeSharePartnerRecord({
          action: 'unshare',
          collection: String(input.collection),
          item: String(input.item),
          orgItem: String(input.orgItem),
          workspace: input.workspace ?? null,
          sourceRef: `ext:${extId}`,
          by: null
        })
        return done.removed
      },
      // An explicit "this record changed" for the partner event streams (ids only; walled at
      // send time; coalesced per record). Never throws: answers 0 on any failure.
      touch: async (input) => {
        note('partners')
        try {
          const m = await import('../services/partner/extension-api.js')
          return await m.partnerExtensionTouch(ctx.app, input)
        } catch {
          return 0
        }
      },
      // Notifications in the extension's own words, organisation comment threads and file
      // shares (services/partner/extension-api.ts). Each fails closed with a coded error.
      notify: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionNotify(ctx.app, input)
      },
      comments: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionComments(input)
      },
      comment: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionComment(ctx.app, input)
      },
      editComment: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionEditComment(ctx.app, input)
      },
      shareFile: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionShareFile(ctx.app, input)
      },
      unshareFile: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionUnshareFile(ctx.app, input)
      },
      fileShares: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionFileShares(input)
      },
      // The partner caller, what its organisation sees, and staff management of an
      // organisation's people (services/partner/extension-api.ts). Each fails closed with a
      // coded error; the staff calls trust the extension's own permission check.
      caller: async (req) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionCaller(req as FastifyRequest)
      },
      visible: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionVisible(input)
      },
      members: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionMembers(input)
      },
      ensureOrg: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionEnsureOrg(input)
      },
      invites: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionInvites(input)
      },
      invite: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionInvite(ctx.app, input)
      },
      approveInvite: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionApproveInvite(ctx.app, input)
      },
      revokeInvite: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionRevokeInvite(input)
      },
      setMemberStatus: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionSetMemberStatus(ctx.app, input)
      },
      setOrgAdmin: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionSetOrgAdmin(input)
      },
      resetFactor: async (input) => {
        note('partners')
        const m = await import('../services/partner/extension-api.js')
        return m.partnerExtensionResetFactor(ctx.app, input)
      },
      // Partner chat: the staff an organisation may reach (services/partner/reach.ts).
      registerReachable: (fn) => {
        note('partners')
        if (typeof fn !== 'function') return
        registerPartnerReach(extId, fn)
        own('partner_reach', 'registerReachable')
      },
      // Team insights: extra figures about one organisation (services/partner/insights.ts).
      registerInsightMetrics: (fn) => {
        note('partners')
        if (typeof fn !== 'function') return
        registerInsightMetrics(extId, fn)
        own('partner_insights', 'registerInsightMetrics')
      },
      // Admin partner trail: plain words for the extension's own activity actions
      // (services/partner/trail-words.ts).
      registerTrailLabels: (labels) => {
        note('partners')
        if (!labels || typeof labels !== 'object') return
        try {
          registerTrailLabels(extId, labels)
        } catch (err) {
          // A label object that throws while read registers nothing; the extension keeps loading.
          ctx.logger.warn({ err, extension: extId }, 'partners.registerTrailLabels skipped')
          return
        }
        own('partner_trail_labels', 'registerTrailLabels')
      }
    },
    pipelines: {
      ownedItemIds: (userId, collection) =>
        import('../services/owned-items.js').then((m) => m.ownedItemIds(userId, collection))
    },
    access: {
      readFilter: (user, collection) =>
        import('../services/extension-access.js').then((m) => m.readFilterFor(user, collection))
    },
    // #2613 — layouts the extension's code opens, for the layout dependency diagram.
    layouts: {
      dependsOn: (dep) => {
        note('layouts')
        try {
          const d = registerLayoutDependency(extId, dep)
          own(
            'layout_dependencies',
            `${d.collection} · ${d.slug ?? `#${d.layout_id}`} · ${d.label}`
          )
        } catch (err) {
          console.warn(`[extensions] ${extId}: layout dependency skipped —`, (err as Error).message)
        }
      }
    },
    seeds: {
      register: (def) => {
        note('seeds')
        own('config_seeds', `${def.key} · ${def.collection} (${def.mode})`)
        registerConfigSeed(def, extId)
      }
    },
    schema: {
      step: (id, def) => {
        note('schema')
        own('schema_steps', `${id} · ${def.description}`)
        declareSchemaStep(extId, { id, ...def })
      }
    },
    // #1514: a bad declaration is logged and skipped, never a throw out of
    // register(); the writes happen after register() returns.
    helpVideos: {
      declarePage: (def) => {
        note('help-videos')
        try {
          const key = declareHelpVideoPage(extId, def)
          own('help_videos', `page ${key} · ${def.label}`)
        } catch (err) {
          console.warn(`[extensions] ${extId}: help-video page skipped —`, (err as Error).message)
        }
      },
      registerStarter: (def) => {
        note('help-videos')
        try {
          const file = registerHelpVideoStarter(extId, extDir, def)
          own('help_videos', `starter ${file}`)
        } catch (err) {
          console.warn(`[extensions] ${extId}: starter videos skipped —`, (err as Error).message)
        }
      },
      addContexts: (videoId, contexts) => {
        note('help-videos')
        try {
          const id = addHelpVideoStarterContexts(extId, videoId, contexts)
          own('help_videos', `screens for ${id} · ${contexts.length}`)
        } catch (err) {
          console.warn(
            `[extensions] ${extId}: help-video screens skipped —`,
            (err as Error).message
          )
        }
      }
    },
    chain: buildChainContext(),
    integrations: {
      // #1114 (spread: the member is typed in the kit source; a build of the kit is not needed)
      ...trafficNodeMembers(extId, note, own),
      ...readableOpsMembers(extId, note, own),
      // Write-ahead + the unanswered-send guard for partner calls an extension makes itself
      // (services/extension-sends.ts; spread so the kit source types them).
      ...extensionSendMembers(),
      registerObligationKind: (def) => {
        void import('../services/integration-obligations.js').then(({ registerObligationKind }) =>
          registerObligationKind(def)
        )
      },
      openObligation: async (ctx, opts) => {
        const { openObligationForTrigger } = await import('../services/integration-obligations.js')
        return openObligationForTrigger(ctx, opts)
      },
      resolveObligation: async (id, patch) => {
        const { resolveObligation } = await import('../services/integration-obligations.js')
        return resolveObligation(id, patch)
      },
      registerSignal: (def) => {
        note('integrations')
        own('integration_signals', `${def.id} · ${def.label}`)
        void registerExtensionSignal(def, extId, ctx.logger)
      },
      registerSignalAction: (def) => {
        void registerExtensionSignalAction(def, extId, ctx.logger)
      },
      registerEventSource: (def) => {
        note('integrations')
        own('event_sources', `${def.id} · ${def.label}`)
        registerEventSource(def)
      }
    },
    // #2229: a Traffic Map lens — badges + an inspector panel the map draws from `read`'s data.
    // A malformed lens is logged and skipped, never a throw out of register().
    traffic: {
      registerLens: (def) => {
        note('traffic')
        try {
          const key = registerExtensionLens(extId, def)
          own('traffic_lenses', `${def.id} · ${def.label} (${key})`)
        } catch (err) {
          console.warn(`[extensions] ${extId}: traffic lens skipped —`, (err as Error).message)
        }
      }
    },
    integrity: {
      registerCheck: (check) => {
        note('integrity')
        own('integrity_checks', `${check.id} · ${check.label}`)
        registerIntegrityCheck(check)
      }
    },
    links: {
      register: (reg) => {
        note('links')
        own('portal_links', (reg as { base?: string }).base ?? 'routes')
        registerPortalLinks(reg)
      }
    },
    mail: {
      registerType: (def) => {
        note('mail')
        own('mail_types', `${def.key} · ${def.label}`)
        registerMailType(def)
      },
      renderViaFlow: (flowName, payload) => renderViaFlow(flowName, payload),
      renderTemplate: (name, data) => renderMailTemplate(name, data),
      send: (opts) => {
        note('mail')
        return extensionMailSend(opts)
      }
    },
    flows: {
      registerOperation: (op) => {
        note('flows')
        own('flow_operations', `${op.type}${op.label ? ` · ${op.label}` : ''}`)
        registerOp(op)
      },
      registerTrigger: (trigger) => {
        note('flows')
        own('flow_triggers', `${trigger.type}${trigger.label ? ` · ${trigger.label}` : ''}`)
        registerTrigger(trigger)
      },
      emit: (triggerType, payload) => {
        note('flows')
        emitTrigger(triggerType, payload, ctx.logger)
      }
    },
    mcp: {
      registerTool: (...args: unknown[]) => {
        note('mcp')
        const r = registerExtensionTool('mcp', extId, args)
        if (r.ok) own('mcp_tools', r.name)
        else ctx.logger.warn(`[extensions] ${extId}: MCP tool skipped — ${r.error}`)
        return r.ok
      }
    } as NonNullable<ExtensionContext['mcp']>,
    ai: {
      registerTool: (...args: unknown[]) => {
        note('ai')
        const r = registerExtensionTool('ai', extId, args)
        if (r.ok) own('ai_tools', r.name)
        else ctx.logger.warn(`[extensions] ${extId}: Ask AI tool skipped — ${r.error}`)
        return r.ok
      },
      // Realtime round 9 follow-up: a hosting layer's AI allowance (services/ai-allowance.ts).
      registerAllowance: (check) => {
        note('ai-allowance')
        registerAiAllowanceCheck(check, extId)
      },
      // One model call for the person behind the request (services/extension-ai.ts): core's
      // client, limits, budgets and call log; no tools.
      complete: async (input: import('../services/extension-ai.js').ExtensionAiCompleteInput) => {
        note('ai-complete')
        const { extensionAiComplete } = await import('../services/extension-ai.js')
        return extensionAiComplete(input, extId)
      }
    } as NonNullable<ExtensionContext['ai']>,
    // Live usage figures (services/usage-live.ts) — what GET /api/usage/live answers, in the
    // caller's tenant. `maxAgeMs` lets a per-write check (a record limit) reuse an older answer.
    usage: {
      read: async (o) => {
        const [{ measureUsage, readLiveUsage }, { db }] = await Promise.all([
          import('../services/usage-live.js'),
          import('../db/index.js')
        ])
        return readLiveUsage(() => measureUsage(db), { maxAgeMs: o?.maxAgeMs })
      }
    },
    // Which app a request or job serves (Hub phase 6): a shared deployment runs register() once
    // for every app, so an extension keys its module state on key() (services/app-state.ts does
    // the same for core) and registers keyed containers so an app that leaves is forgotten.
    apps: {
      key: () => currentTenantKey(),
      many: () => isMultiTenant(),
      origin: () => (isMultiTenant() ? tenantOrigin() : null),
      registerKeyed: (container) => registerAppKeyed(container)
    },
    // A raw write (knex update, procedure) runs no hooks, so the stored rollups on the parent
    // go stale until the next app write there (rollup drift, prod 2026-11-17: MDSi shipment
    // quantities left inventory_request.mdsi_units_* empty on 226 of 500 requests).
    rollups: {
      recalc: async (collection, ids) => {
        const { recalcStoredRollupsForRecords } = await import('../services/rollups.js')
        const list = (ids ?? []).filter((i) => i != null && String(i) !== '')
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) || list.length === 0) return 0
        return (await recalcStoredRollupsForRecords(collection, list)).records
      }
    },
    chatBot: {
      registerTool: (def) => {
        note('chat-bot')
        own('chat_bot_tools', String((def as { name?: string }).name ?? 'tool'))
        void import('../services/chat-bot.js')
          .then(({ registerBotTool }) => registerBotTool(def))
          .catch(() => {})
      }
    }
  }
}

function recordRegistration(extId: string, kind: string, label: string): void {
  let kinds = extensionRegistrations.get(extId)
  if (!kinds) {
    kinds = new Map()
    extensionRegistrations.set(extId, kinds)
  }
  const list = kinds.get(kind) ?? []
  if (!list.includes(label)) list.push(label)
  kinds.set(kind, list)
}
export function getExtensionRegistrations(extId: string): Record<string, string[]> {
  return Object.fromEntries(extensionRegistrations.get(extId) ?? [])
}

// ── Deprecated kit members (#1303) ───────────────────────────────────────────
// The kit lists the ctx members on their way out (KIT_DEPRECATIONS — a JSDoc
// tag is invisible at runtime). The context handed to register() watches
// them: the first use per extension per boot logs a warning; every use is
// counted for the registry sheet and the readiness check.
export interface DeprecatedMemberUse {
  member: string
  replacement: string
  removed_in: string
  note: string | null
  message: string
  first_used_at: string
  uses: number
}
export const deprecatedMemberUses = new Map<string, Map<string, DeprecatedMemberUse>>()

export function withDeprecationWarnings<T extends object>(
  extId: string,
  ctx: T,
  logger?: { warn: (...args: unknown[]) => void },
  deprecations: readonly KitDeprecation[] = KIT_DEPRECATIONS
): T {
  deprecatedMemberUses.delete(extId)
  return watchDeprecatedMembers(ctx, deprecations, (d) => {
    let uses = deprecatedMemberUses.get(extId)
    if (!uses) {
      uses = new Map()
      deprecatedMemberUses.set(extId, uses)
    }
    const seen = uses.get(d.member)
    if (seen) {
      seen.uses++
      return
    }
    const message = deprecationMessage(extId, d)
    uses.set(d.member, {
      member: d.member,
      replacement: d.replacement,
      removed_in: d.removedIn,
      note: d.note ?? null,
      message,
      first_used_at: new Date().toISOString(),
      uses: 1
    })
    try {
      if (logger) logger.warn({ extension: extId, member: d.member }, message)
      else console.warn(`[extensions] ${message}`)
    } catch {
      // a logger failure must never break the extension using the member
    }
  })
}

export function describeDeprecatedUses(extId: string): DeprecatedMemberUse[] {
  return [...(deprecatedMemberUses.get(extId)?.values() ?? [])]
}

/** The readiness verdict over every extension's recorded uses. */
export function deprecatedMembersReadiness(deprecatedCount: number): {
  status: 'pass' | 'warn' | 'skip'
  detail: string
  blockers?: string[]
} {
  if (deprecatedCount === 0)
    return { status: 'skip', detail: 'The extension kit deprecates no context member.' }
  const blockers: string[] = []
  for (const uses of deprecatedMemberUses.values())
    for (const u of uses.values()) blockers.push(u.message)
  return blockers.length === 0
    ? {
        status: 'pass',
        detail: `${deprecatedCount} deprecated member(s); no loaded extension has used one since boot.`
      }
    : {
        status: 'warn',
        detail: `${blockers.length} use(s) of a deprecated kit member since boot.`,
        blockers
      }
}

/** `<id>.next` / `<id>.prev` hold staged and previous builds (#76) — never
 *  extensions of their own. */
function isParkedBuildDir(name: string): boolean {
  return name.endsWith('.next') || name.endsWith('.prev')
}

function noteCapability(extId: string, cap: string): void {
  const set = observedCapabilities.get(extId) ?? new Set<string>()
  set.add(cap)
  observedCapabilities.set(extId, set)
}

// ── Health probes (#262) ─────────────────────────────────────────────────────
export const extensionHealthChecks = new Map<
  string,
  () => Promise<{ ok: boolean; note?: string }>
>()

// ── Log channels (#427) ──────────────────────────────────────────────────────
// Per-extension ring buffer of recent log lines — served by
// GET /extensions/:id/logs so an extension's chatter is inspectable without
// grepping the server log.
const extensionLogs = new Map<string, Array<{ at: string; level: string; msg: string }>>()
export function getExtensionLogs(extId: string): Array<{ at: string; level: string; msg: string }> {
  return extensionLogs.get(extId) ?? []
}
function pushExtLog(extId: string, level: string, args: unknown[]): void {
  const list = extensionLogs.get(extId) ?? []
  const msg = args
    .map((a) =>
      typeof a === 'string'
        ? a
        : (() => {
            try {
              return JSON.stringify(a)
            } catch {
              return String(a)
            }
          })()
    )
    .join(' ')
    .slice(0, 500)
  list.push({ at: new Date().toISOString(), level, msg })
  if (list.length > 200) list.splice(0, list.length - 200)
  extensionLogs.set(extId, list)
}
function channelLogger(base: FastifyInstance['log'], extId: string): FastifyInstance['log'] {
  // pino child tags every server log line with {extension}; the wrapper also
  // mirrors info/warn/error/debug into the per-extension ring buffer.
  const child = base.child({ extension: extId })
  const wrapped = Object.create(child) as FastifyInstance['log']
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    ;(wrapped as unknown as Record<string, unknown>)[level] = (...args: unknown[]) => {
      pushExtLog(extId, level, args)
      ;(child[level] as (...a: unknown[]) => void)(...args)
    }
  }
  return wrapped
}

// ─── Load a single extension folder ──────────────────────────────────────────

async function resolveIndexPath(dir: string): Promise<string | null> {
  for (const name of ['index.ts', 'index.js']) {
    const p = join(dir, name)
    if (existsSync(p)) return p
  }
  return null
}

async function loadExtension(
  entry: string,
  ctx: Omit<
    ExtensionContext,
    | 'hooks'
    | 'chain'
    | 'cron'
    | 'logActivity'
    | 'sql'
    | 'notifyUser'
    | 'chat'
    | 'auth'
    | 'flows'
    | 'events'
    | 'chatBot'
    | 'traffic'
    | 'digest'
    | 'approvalBrief'
    | 'readiness'
    | 'tasks'
    | 'tuning'
    | 'cache'
    | 'seeds'
    | 'schema'
    | 'helpVideos'
    | 'integrations'
    | 'integrity'
    | 'mail'
    | 'links'
    | 'bulkActions'
    | 'itemActions'
    | 'payloadTemplates'
    | 'transitions'
    | 'notificationChannels'
    | 'notificationSources'
    | 'notes'
    | 'dashboardWidgets'
    | 'storage'
    | 'fieldTypes'
    | 'collectionViews'
    | 'importParsers'
    | 'importProcessors'
    | 'validators'
  >,
  config: Record<string, boolean>
): Promise<void> {
  const dirPath = join(EXTENSIONS_DIR, entry)

  try {
    const s = await stat(dirPath)
    if (!s.isDirectory()) return
  } catch {
    return
  }

  const indexPath = await resolveIndexPath(dirPath)
  if (!indexPath) {
    ctx.logger.warn({ entry }, 'Extension has no index.ts or index.js, skipping')
    return
  }

  const enabled = config[entry] !== false // enabled by default

  // Convention: <extension>/templates/mail holds Liquid mail templates that
  // override/extend the core set (including 'base' — how a deployment
  // rebrands every outgoing email). Registered before register() runs so an
  // extension's own startup sends already resolve its templates.
  if (enabled) {
    const mailDir = join(dirPath, 'templates', 'mail')
    try {
      const s = await stat(mailDir)
      if (s.isDirectory()) {
        registerMailTemplateRoot(mailDir)
        ctx.logger.info({ entry }, 'Registered extension mail templates')
      }
    } catch {
      // no templates dir — fine
    }
  }

  try {
    // Cache-bust with timestamp so hot-scan reloads fresh modules
    const mod = (await import(`${indexPath}?t=${Date.now()}`)) as { default: Extension }
    const ext = mod.default

    if (!ext?.id || typeof ext.register !== 'function') {
      ctx.logger.warn({ entry }, 'Extension missing id or register(), skipping')
      return
    }
    // A Hub shared deployment loads only listed extensions that declare `shared: true`.
    const sharedRefused = sharedExtensionRefusal(ext)
    if (sharedRefused) {
      ctx.logger.error(
        `Extension "${ext.id}" not loaded on this shared deployment: ${sharedRefused}`
      )
      sharedRefusals.set(ext.id, sharedRefused)
      return
    }

    const extId = ext.id
    extensionRoutes.delete(extId)
    clearHelpVideoRegistrations(extId)
    unregisterExtensionLenses(extId)
    void import('../services/chat-commands.js').then((m) => m.unregisterChatCommands(extId))
    unregisterChatMessageActions(extId)
    unregisterCommentListeners(extId)
    unregisterSignInListeners(extId)
    unregisterPartnerReach(extId)
    unregisterInsightMetrics(extId)
    unregisterTrailLabels(extId)
    unregisterMailboxListeners(extId)
    forgetDeclaredPermissions(extId)
    unregisterExtensionTools(extId)
    forgetRecordChangeListeners(extId)

    // Capability manifest (#660): the ctx members register() touches are noted
    // as observed capabilities, compared against the declared list in the UI.
    const note = (cap: string) => noteCapability(extId, cap)
    const own = (kind: string, label: string) => recordRegistration(extId, kind, label)
    // app.register → 'routes' (a capability note), and every route the
    // extension adds is recorded with its gate (#813).
    const observedApp = routeRecordingApp(extId, ctx.app, () => note('routes'))

    // Scoped hooks + cron context — all entries are tagged with this extension's id
    const scopedCtx: ExtensionContext = {
      ...ctx,
      app: observedApp,
      // Log channels (#427): every line tagged {extension} + ring-buffered.
      logger: channelLogger(ctx.logger, extId),
      settings: {
        get: async (key: string) => (await readExtensionSettings(extId))[key] ?? null,
        getAll: () => readExtensionSettings(extId)
      },
      ...registrationMembers(extId, ctx, {
        note,
        own,
        cronPrefix: `ext:${extId}:`,
        extDir: dirPath
      })
    }

    await ext.register(withDeprecationWarnings(extId, scopedCtx, scopedCtx.logger))
    // Its register() finished: special permissions it no longer declares may now retire (an
    // extension that failed above, or is absent, keeps its keys).
    markExtensionLoaded(extId)
    // Schema steps the extension declared run now, in order, under the
    // migration lock (#826) — a failure is recorded, logged and does not
    // stop the extension loading: its readiness check says what is wrong.
    // A Hub shared deployment has no database of its own: each app's steps run on that app's
    // database when it is migrated (services/tenancy/app-migrations.ts, ruling R5).
    if (tenantSource() !== 'hub')
      await runSchemaSteps(extId, ctx.database, { logger: scopedCtx.logger })
    // Help-video pages + starter videos (#1514): in the background — an
    // import probes media and must never hold up the boot.
    // Not on a Hub shared deployment: there it would run outside any app (review minor 7).
    if (enabled && tenantSource() !== 'hub') void applyExtensionHelpVideos(extId, scopedCtx.logger)

    // Respect initial enabled state from config
    if (!enabled) {
      hooks.setExtensionEnabled(extId, false)
      ctx.app.cron.setExtensionEnabled(extId, false)
      setRecordChangeOwnerEnabled(extId, false)
    }

    if (Array.isArray(ext.settings) && ext.settings.length > 0)
      extensionSettingsDecls.set(extId, ext.settings)
    const runbooks = normalizeRunbookDecls(extId, ext.runbooks)
    if (runbooks.length > 0) extensionRunbooks.set(extId, runbooks)
    else extensionRunbooks.delete(extId)
    const rerunKey = ext.quality_rerun
    if (typeof rerunKey === 'string' && runbooks.some((r) => r.key === rerunKey))
      extensionQualityRerun.set(extId, rerunKey)
    else extensionQualityRerun.delete(extId)
    const envDecls = normalizeEnvDecls(ext.env)
    if (envDecls.length > 0) extensionEnvDecls.set(extId, envDecls)
    else extensionEnvDecls.delete(extId)
    for (const d of envDecls) {
      if (d.required && !(process.env[d.name] ?? '')) {
      }
    }
    if (typeof ext.healthCheck === 'function')
      extensionHealthChecks.set(extId, ext.healthCheck.bind(ext))

    extensionRegistry.set(ext.id, {
      id: ext.id,
      status: 'loaded',
      enabled,
      path: dirPath,
      scopes: Array.isArray(ext.scopes) ? ext.scopes.map(String).slice(0, 30) : undefined,
      requires: Array.isArray(ext.requires) ? ext.requires.map(String) : undefined,
      palette: Array.isArray(ext.palette)
        ? ext.palette
            .filter((pp) => pp && typeof pp.label === 'string' && typeof pp.path === 'string')
            .slice(0, 20)
        : undefined,
      has_settings: Array.isArray(ext.settings) && ext.settings.length > 0,
      has_health_check: typeof ext.healthCheck === 'function',
      declared_capabilities: Array.isArray(ext.capabilities)
        ? ext.capabilities.map(String).slice(0, 30)
        : undefined,
      build: resolveExtensionBuild(ext.build, dirPath)
    })

    // Load optional manifest.json for UI plugin support
    const manifestPath = join(dirPath, 'manifest.json')
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
        const registryEntry = extensionRegistry.get(ext.id)
        if (registryEntry) {
          registryEntry.manifest = manifest
          // Register a route to serve the UI bundle if declared.
          // Validate ext.id is safe before embedding it in a route path.
          const SAFE_ID = /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/
          if (!SAFE_ID.test(extId)) {
            ctx.logger.warn(
              { extId },
              'Extension id contains unsafe characters — skipping UI bundle route'
            )
          } else if (manifest.uiBundle) {
            // Validate the bundle filename contains no path separators or traversal sequences.
            const SAFE_FILENAME = /^[a-zA-Z0-9._-]+$/
            if (!SAFE_FILENAME.test(manifest.uiBundle)) {
              ctx.logger.warn(
                { uiBundle: manifest.uiBundle },
                'Extension uiBundle filename is unsafe — skipping'
              )
            } else {
              const bundlePath = join(dirPath, manifest.uiBundle)
              if (existsSync(bundlePath)) {
                ctx.app.get(`/api/extensions/${extId}/ui.js`, async (_req, reply) => {
                  reply.type('application/javascript')
                  return reply.send(createReadStream(bundlePath))
                })
              }
            }
          }
        }
      } catch (err) {
        ctx.logger.warn({ entry, err }, 'Failed to parse extension manifest.json')
      }
    }

    ctx.logger.info({ id: ext.id, enabled }, 'Extension loaded')
  } catch (err) {
    ctx.logger.error({ err, entry }, 'Failed to load extension')
    extensionRegistry.set(entry, {
      id: entry,
      status: 'error',
      enabled: false,
      path: dirPath,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

// ─── Initial load ─────────────────────────────────────────────────────────────

export async function loadExtensions(
  ctx: Omit<
    ExtensionContext,
    | 'hooks'
    | 'chain'
    | 'cron'
    | 'logActivity'
    | 'sql'
    | 'notifyUser'
    | 'chat'
    | 'auth'
    | 'flows'
    | 'events'
    | 'chatBot'
    | 'traffic'
    | 'digest'
    | 'approvalBrief'
    | 'readiness'
    | 'tasks'
    | 'tuning'
    | 'cache'
    | 'seeds'
    | 'schema'
    | 'helpVideos'
    | 'integrations'
    | 'integrity'
    | 'mail'
    | 'links'
    | 'bulkActions'
    | 'itemActions'
    | 'payloadTemplates'
    | 'transitions'
    | 'notificationChannels'
    | 'notificationSources'
    | 'notes'
    | 'dashboardWidgets'
    | 'storage'
    | 'fieldTypes'
    | 'collectionViews'
    | 'importParsers'
    | 'importProcessors'
    | 'validators'
  >
) {
  registerExtensionSettingsReadiness()
  if (sharedExtensionAllowList()) registerSharedExtensionsReadiness()
  let entries: string[]
  try {
    entries = await readdir(EXTENSIONS_DIR)
  } catch {
    ctx.logger.debug('No extensions directory, skipping')
    return
  }

  const config = readConfig()
  // Filter out hidden files/dirs (like .config.json itself); a Hub shared deployment keeps only
  // the folders HUB_SHARED_EXTENSIONS lists (the rest are never imported).
  const present = entries.filter((e) => !e.startsWith('.') && !isParkedBuildDir(e))
  const dirs = allowedExtensionDirs(present)
  const leftOut = present.filter((d) => !dirs.includes(d) && !/\.(json|md|txt)$/i.test(d))
  if (leftOut.length)
    ctx.logger.info(
      `Extensions not loaded on this shared deployment (not in HUB_SHARED_EXTENSIONS): ${leftOut.join(', ')}`
    )

  // Dependencies (#426): pre-import every module to read `requires`, then
  // topologically order the load. A missing/failed dependency turns its
  // dependents into explicit errors instead of half-working extensions.
  const meta = new Map<string, { dir: string; requires: string[] }>()
  const dirById = new Map<string, string>()
  for (const dir of dirs) {
    try {
      const entryFile = await resolveIndexPath(join(EXTENSIONS_DIR, dir))
      if (!entryFile) continue
      const mod = (await import(entryFile)) as { default?: Extension }
      const id = mod.default?.id
      // A shared deployment: a listed folder whose module declares another id, or an extension
      // that does not declare `shared: true`, is not loaded (P6-8 I-2).
      const refusal = id ? sharedExtensionRefusal(mod.default ?? {}) : null
      if (id && refusal) {
        ctx.logger.error(
          `Extension "${id}" (folder "${dir}") not loaded on this shared deployment: ${refusal}`
        )
        sharedRefusals.set(id, refusal)
        extensionRegistry.set(id, {
          id,
          status: 'error',
          enabled: false,
          path: join(EXTENSIONS_DIR, dir),
          error: `Not loaded on this shared deployment: ${refusal}`
        })
        continue
      }
      if (id) {
        meta.set(id, {
          dir,
          requires: Array.isArray(mod.default?.requires) ? mod.default.requires.map(String) : []
        })
        dirById.set(id, dir)
      } else {
        meta.set(`__dir:${dir}`, { dir, requires: [] })
      }
    } catch {
      // Import error — loadExtension will surface it properly below.
      meta.set(`__dir:${dir}`, { dir, requires: [] })
    }
  }
  const ordered: string[] = []
  const visiting = new Set<string>()
  const done = new Set<string>()
  const failedDeps = new Map<string, string>()
  const visit = (id: string): void => {
    if (done.has(id)) return
    if (visiting.has(id)) {
      failedDeps.set(id, 'circular dependency')
      done.add(id)
      return
    }
    visiting.add(id)
    const m = meta.get(id)
    if (m) {
      for (const dep of m.requires) {
        if (!meta.has(dep)) {
          failedDeps.set(id, `missing dependency "${dep}"`)
        } else {
          visit(dep)
          if (failedDeps.has(dep)) failedDeps.set(id, `dependency "${dep}" failed`)
        }
      }
    }
    visiting.delete(id)
    done.add(id)
    if (m) ordered.push(m.dir)
  }
  for (const id of meta.keys()) visit(id)

  for (const dir of ordered) {
    const failedId = [...failedDeps.entries()].find(([fid]) => dirById.get(fid) === dir)?.[0]
    if (failedId) {
      const reason = failedDeps.get(failedId) ?? 'dependency failure'
      ctx.logger.error(`Extension "${failedId}" not loaded: ${reason}`)
      extensionRegistry.set(failedId, {
        id: failedId,
        status: 'error',
        enabled: false,
        path: join(EXTENSIONS_DIR, dir),
        error: reason
      })
      continue
    }
    await loadExtension(dir, ctx, config)
  }

  // Surface any IDs in config that didn't resolve to a real folder
  for (const id of Object.keys(config)) {
    if (!extensionRegistry.has(id)) {
      extensionRegistry.set(id, {
        id,
        status: 'missing',
        enabled: false,
        path: join(EXTENSIONS_DIR, id)
      })
    }
  }
}

// ─── Cloud extensions ─────────────────────────────────────────────────────────
// Loads internal cloud extensions from api/cloud-extensions/.
// Always-enabled — no .config.json, no extensionRegistry entries (hidden from
// the /api/extensions endpoint), no UI bundle routes (cloud-internal only).

export async function loadCloudExtensions(
  ctx: Omit<
    ExtensionContext,
    | 'hooks'
    | 'chain'
    | 'cron'
    | 'logActivity'
    | 'sql'
    | 'notifyUser'
    | 'chat'
    | 'auth'
    | 'flows'
    | 'events'
    | 'chatBot'
    | 'traffic'
    | 'bulkActions'
    | 'itemActions'
    | 'payloadTemplates'
    | 'transitions'
    | 'notificationChannels'
    | 'notificationSources'
    | 'notes'
    | 'dashboardWidgets'
    | 'storage'
    | 'fieldTypes'
    | 'collectionViews'
    | 'importParsers'
    | 'importProcessors'
    | 'validators'
    | 'digest'
    | 'approvalBrief'
    | 'readiness'
    | 'tasks'
    | 'tuning'
    | 'cache'
    | 'seeds'
    | 'schema'
    | 'helpVideos'
    | 'integrations'
    | 'integrity'
    | 'mail'
    | 'links'
  >
) {
  let entries: string[]
  try {
    entries = await readdir(CLOUD_EXTENSIONS_DIR)
  } catch {
    ctx.logger.debug('No cloud-extensions directory, skipping')
    return
  }

  const dirs = entries.filter((e) => !e.startsWith('.') && !isParkedBuildDir(e))

  for (const entry of dirs) {
    const dirPath = join(CLOUD_EXTENSIONS_DIR, entry)

    try {
      const s = await stat(dirPath)
      if (!s.isDirectory()) continue
    } catch {
      continue
    }

    let indexPath: string | null = null
    for (const name of ['index.js', 'index.ts']) {
      const p = join(dirPath, name)
      if (existsSync(p)) {
        indexPath = p
        break
      }
    }
    if (!indexPath) {
      ctx.logger.warn({ entry }, 'Cloud extension has no index file, skipping')
      continue
    }

    try {
      const mod = (await import(`${indexPath}?t=${Date.now()}`)) as { default: Extension }
      const ext = mod.default

      if (!ext?.id || typeof ext.register !== 'function') {
        ctx.logger.warn({ entry }, 'Cloud extension missing id or register(), skipping')
        continue
      }

      const extId = ext.id

      const scopedCtx: ExtensionContext = {
        ...ctx,
        app: routeRecordingApp(extId, ctx.app, () => noteCapability(extId, 'routes')),
        ...registrationMembers(extId, ctx, {
          note: (cap) => noteCapability(extId, cap),
          own: (kind, label) => recordRegistration(extId, kind, label),
          cronPrefix: `cloud-ext:${extId}:`,
          runLongOnTenant: true,
          extDir: dirPath
        })
      }

      await ext.register(withDeprecationWarnings(extId, scopedCtx, ctx.logger))
      markExtensionLoaded(extId)
      await runSchemaSteps(extId, ctx.database, { logger: ctx.logger })

      // Load optional manifest.json for UI bundle support
      const manifestPath = join(dirPath, 'manifest.json')
      if (existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as PluginManifest
          extensionRegistry.set(extId, {
            id: extId,
            status: 'loaded',
            enabled: true,
            path: dirPath,
            manifest,
            cloud: true
          })
          // Validate extId is safe before embedding it in a route path.
          const SAFE_ID = /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/
          if (!SAFE_ID.test(extId)) {
            ctx.logger.warn(
              { extId },
              'Cloud extension id contains unsafe characters — skipping UI bundle route'
            )
          } else if (manifest.uiBundle) {
            const SAFE_FILENAME = /^[a-zA-Z0-9._-]+$/
            if (!SAFE_FILENAME.test(manifest.uiBundle)) {
              ctx.logger.warn(
                { uiBundle: manifest.uiBundle },
                'Cloud extension uiBundle filename is unsafe — skipping'
              )
            } else {
              const bundlePath = join(dirPath, manifest.uiBundle)
              if (existsSync(bundlePath)) {
                ctx.app.get(`/api/extensions/${extId}/ui.js`, async (_req, reply) => {
                  reply.type('application/javascript')
                  return reply.send(createReadStream(bundlePath))
                })
              }
            }
          }
        } catch (err) {
          ctx.logger.warn({ entry, err }, 'Failed to parse cloud extension manifest.json')
        }
      }

      ctx.logger.info({ id: extId }, 'Cloud extension loaded')
    } catch (err) {
      ctx.logger.error({ err, entry }, 'Failed to load cloud extension')
    }
  }
}

// ─── Enable / disable ─────────────────────────────────────────────────────────

// Set by server.ts after app is built — gives loader access to app.cron
let _app: FastifyInstance | null = null
export function setApp(app: FastifyInstance) {
  _app = app
}

export function setExtensionEnabled(id: string, enabled: boolean): boolean {
  const entry = extensionRegistry.get(id)
  if (entry?.status !== 'loaded') return false

  entry.enabled = enabled
  hooks.setExtensionEnabled(id, enabled)
  _app?.cron.setExtensionEnabled(id, enabled)
  setRecordChangeOwnerEnabled(id, enabled)

  const config = readConfig()
  config[id] = enabled
  writeConfig(config)

  return true
}

// ─── Remove a missing/stale entry ────────────────────────────────────────────

export function removeExtension(id: string): boolean {
  const entry = extensionRegistry.get(id)
  if (!entry) return false

  extensionRegistry.delete(id)
  hooks.removeExtensionHooks(id)
  unregisterExtensionLenses(id)
  forgetLayoutDependencies(id)
  forgetRecordChangeListeners(id)
  void import('../services/chat-commands.js').then((m) => m.unregisterChatCommands(id))
  unregisterChatMessageActions(id)
  unregisterCommentListeners(id)
  unregisterSignInListeners(id)
  unregisterMailboxListeners(id)
  unregisterExtensionTools(id)
  unregisterPartnerReach(id)
  unregisterInsightMetrics(id)
  unregisterTrailLabels(id)

  const config = readConfig()
  delete config[id]
  writeConfig(config)

  return true
}

// ─── Hot-scan: load any NEW extensions added since startup ────────────────────

export async function scanNewExtensions(
  ctx: Omit<
    ExtensionContext,
    | 'hooks'
    | 'chain'
    | 'cron'
    | 'logActivity'
    | 'sql'
    | 'notifyUser'
    | 'chat'
    | 'auth'
    | 'flows'
    | 'events'
    | 'chatBot'
    | 'traffic'
    | 'bulkActions'
    | 'itemActions'
    | 'payloadTemplates'
    | 'transitions'
    | 'notificationChannels'
    | 'notificationSources'
    | 'notes'
    | 'dashboardWidgets'
    | 'storage'
    | 'fieldTypes'
    | 'collectionViews'
    | 'importParsers'
    | 'importProcessors'
    | 'validators'
    | 'digest'
    | 'approvalBrief'
    | 'readiness'
    | 'tasks'
    | 'tuning'
    | 'cache'
    | 'seeds'
    | 'schema'
    | 'helpVideos'
    | 'integrations'
    | 'integrity'
    | 'mail'
    | 'links'
  >
): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(EXTENSIONS_DIR)
  } catch {
    return []
  }

  const config = readConfig()
  const loaded: string[] = []

  for (const entry of allowedExtensionDirs(entries)) {
    if (entry.startsWith('.') || isParkedBuildDir(entry)) continue
    // Skip already registered extensions (by folder name match or id)
    const alreadyLoaded = [...extensionRegistry.values()].some(
      (e) => e.path === join(EXTENSIONS_DIR, entry)
    )
    if (alreadyLoaded) continue

    await loadExtension(entry, ctx, config)
    if (extensionRegistry.has(entry)) loaded.push(entry)
  }

  return loaded
}

// ── Readiness (#17) — declared settings vs their production expectation ─────
// Registered once, runs over every loaded extension's declarations at check
// time, so it needs no per-extension wiring.
let settingsReadinessRegistered = false
export function registerExtensionSettingsReadiness(): void {
  if (settingsReadinessRegistered) return
  settingsReadinessRegistered = true
  registerReadinessCheck({
    id: 'extension-environment',
    label: 'Extensions have the environment they declare',
    description:
      'Every variable an extension declares as required is set on this instance (values are never read here).',
    group: 'Configuration',
    run: async () => {
      const declared = [...extensionEnvDecls.values()].reduce((n, l) => n + l.length, 0)
      if (declared === 0)
        return { status: 'skip', detail: 'No extension declares its environment.' }
      const missing = missingExtensionEnv()
      return missing.length === 0
        ? { status: 'pass', detail: `${declared} declared variable(s); every required one is set.` }
        : {
            status: 'fail',
            detail: `${missing.length} required variable(s) missing.`,
            blockers: missing.map((m) => `${m.extension} needs ${m.name}`)
          }
    }
  })
  registerReadinessCheck({
    id: 'extension-deprecated-members',
    label: 'Extensions avoid deprecated kit members',
    description:
      'No loaded extension reads a context member the extension kit has deprecated — each one leaves the kit in a named version.',
    group: 'Configuration',
    run: async () => deprecatedMembersReadiness(KIT_DEPRECATIONS.length)
  })
  registerReadinessCheck({
    id: 'extension-route-gates',
    label: 'Extension routes carry a gate',
    description:
      'Every route an extension registered runs behind authenticate / requireAuth / requireAdmin or a custom handler; a route meant to be public says so with `config: { public: true }`.',
    group: 'Configuration',
    run: async () => {
      const total = [...extensionRoutes.values()].reduce((n, l) => n + l.length, 0)
      if (total === 0) return { status: 'skip', detail: 'No extension registered a route.' }
      const open = ungatedExtensionRoutes()
      return open.length === 0
        ? {
            status: 'pass',
            detail: `${total} route(s); every one carries a gate or is declared public.`
          }
        : {
            status: 'warn',
            detail: `${open.length} of ${total} route(s) have no gate and are not declared public.`,
            blockers: open.map((r) => `${r.extension}: ${r.method} ${r.url}`)
          }
    }
  })
  registerReadinessCheck({
    id: 'extension-schema-steps',
    label: 'Extension schema steps applied and intact',
    description:
      "Every schema step an extension declared (`ctx.schema.step`) has run on this database, and each step's check still finds what it built.",
    group: 'Configuration',
    run: async () => {
      const exts = extensionsWithSchemaSteps()
      if (exts.length === 0)
        return { status: 'skip', detail: 'No extension declared a schema step.' }
      const blockers: string[] = []
      const drift: string[] = []
      let total = 0
      for (const ext of exts) {
        for (const st of await runSchemaChecks(ext)) {
          total++
          if (st.status === 'error')
            blockers.push(`${ext}: ${st.step} failed — ${st.error ?? 'unknown error'}`)
          else if (st.status === 'pending')
            blockers.push(`${ext}: ${st.step} has not run on this database`)
          else if (st.check_ok === false)
            drift.push(`${ext}: ${st.step} — ${st.check_detail ?? 'check reports drift'}`)
        }
      }
      if (blockers.length)
        return {
          status: 'fail',
          detail: `${blockers.length} of ${total} step(s) not applied.`,
          blockers: [...blockers, ...drift]
        }
      if (drift.length)
        return {
          status: 'warn',
          detail: `${drift.length} of ${total} applied step(s) report drift.`,
          blockers: drift
        }
      return { status: 'pass', detail: `${total} step(s) applied; every check passes.` }
    }
  })
  registerReadinessCheck({
    id: 'extension-settings-expectations',
    label: 'Extension settings match their production expectations',
    description:
      'Every extension setting declared with production_expect holds that value on this instance.',
    group: 'Configuration',
    run: async () => {
      const expected: Array<{ ext: string; key: string; label: string; expect: string }> = []
      for (const [ext, decls] of extensionSettingsDecls) {
        for (const d of decls) {
          if (d.production_expect !== undefined) {
            expected.push({ ext, key: d.key, label: d.label, expect: d.production_expect })
          }
        }
      }
      if (expected.length === 0) {
        return { status: 'skip', detail: 'No extension declares a production expectation.' }
      }
      const blockers: string[] = []
      for (const e of expected) {
        const live = (await readExtensionSettings(e.ext))[e.key]
        const liveStr = live == null ? '' : String(live)
        if (liveStr !== e.expect) {
          blockers.push(`${e.ext} · ${e.key} = "${liveStr}" (production expects "${e.expect}")`)
        }
      }
      return blockers.length === 0
        ? { status: 'pass', detail: `${expected.length} expectation(s) hold.` }
        : {
            status: 'warn',
            detail: `${blockers.length} of ${expected.length} differ from production.`,
            blockers
          }
    }
  })
}

// ── Registry page (#40) — everything an extension registered, by kind ────────
export async function describeExtensionRegistry(
  extId: string,
  cron: {
    list(): Array<{
      id: string
      expression: string
      extensionId?: string
      nextRun: Date | null
      paused?: boolean
    }>
  }
): Promise<Record<string, unknown>> {
  const { hooks } = await import('../hooks/registry.js')
  return {
    hooks: hooks.listForExtension(extId),
    crons: cron
      .list()
      .filter((c) => c.extensionId === extId)
      .map((c) => ({
        id: c.id,
        expression: c.expression,
        next_run: c.nextRun,
        paused: !!c.paused
      })),
    registrations: getExtensionRegistrations(extId),
    // #2465 / #2735 / #2763 — assistant tools + message actions, with detail.
    ...describeExtensionTools(extId),
    chat_message_actions: describeChatMessageActions(extId),
    settings: getExtensionSettingsSchema(extId).map((d) => ({
      key: d.key,
      label: d.label,
      type: d.type,
      has_validate: !!d.has_validate,
      has_on_change: !!d.has_on_change,
      production_expect: d.production_expect ?? null
    })),
    env: describeExtensionEnv(extId),
    routes: extensionRoutes.get(extId) ?? [],
    schema_steps: await runSchemaChecks(extId),
    observed_capabilities: getObservedCapabilities(extId),
    deprecated_members: describeDeprecatedUses(extId),
    health_check: extensionHealthChecks.has(extId),
    staged: await stagedBuildStatus(extId)
  }
}

// ── Staged builds (#76, blue/green-lite) ─────────────────────────────────────
// A build dropped at api/extensions/<id>.next is validated in place (its
// entry module imports and exports the same id) and then SWAPPED with the
// live directory; the previous build is kept at <id>.prev for rollback. The
// running process keeps serving the OLD build until it restarts — hooks and
// crons registered by a module cannot be torn down safely mid-flight — so
// the switch is "validated now, live on the next restart", never a surprise.
export interface StagedBuildStatus {
  id: string
  live_dir: string
  live_entry: string | null
  live_mtime: string | null
  next_present: boolean
  next_entry: string | null
  next_mtime: string | null
  prev_present: boolean
  prev_mtime: string | null
}

async function dirMtime(dir: string): Promise<string | null> {
  try {
    const { stat } = await import('node:fs/promises')
    const entry = await resolveIndexPath(dir)
    if (!entry) return null
    return (await stat(entry)).mtime.toISOString()
  } catch {
    return null
  }
}

export async function stagedBuildStatus(id: string): Promise<StagedBuildStatus> {
  const live = join(EXTENSIONS_DIR, id)
  const next = `${live}.next`
  const prev = `${live}.prev`
  return {
    id,
    live_dir: live,
    live_entry: await resolveIndexPath(live),
    live_mtime: await dirMtime(live),
    next_present: existsSync(next),
    next_entry: existsSync(next) ? await resolveIndexPath(next) : null,
    next_mtime: existsSync(next) ? await dirMtime(next) : null,
    prev_present: existsSync(prev),
    prev_mtime: existsSync(prev) ? await dirMtime(prev) : null
  }
}

/** Import the staged entry in isolation and check it is the same extension. */
export async function validateStagedBuild(id: string): Promise<{ ok: boolean; detail: string }> {
  const next = join(EXTENSIONS_DIR, `${id}.next`)
  const entry = await resolveIndexPath(next)
  if (!entry) return { ok: false, detail: `No index.ts/index.js in ${id}.next` }
  try {
    const mod = (await import(`${entry}?staged=${Date.now()}`)) as {
      default?: { id?: string; register?: unknown }
    }
    const ext = mod.default
    if (!ext || typeof ext !== 'object')
      return { ok: false, detail: 'The staged module has no default export' }
    if (ext.id !== id)
      return {
        ok: false,
        detail: `The staged module declares id "${String(ext.id)}", expected "${id}"`
      }
    if (typeof ext.register !== 'function')
      return { ok: false, detail: 'The staged module has no register() function' }
    return {
      ok: true,
      detail: `${entry.endsWith('.ts') ? 'index.ts' : 'index.js'} imports cleanly and declares "${id}"`
    }
  } catch (err) {
    return { ok: false, detail: `Import failed: ${(err as Error).message}` }
  }
}

export async function promoteStagedBuild(
  id: string
): Promise<{ promoted: boolean; detail: string }> {
  const check = await validateStagedBuild(id)
  if (!check.ok) return { promoted: false, detail: check.detail }
  const { rename, rm } = await import('node:fs/promises')
  const live = join(EXTENSIONS_DIR, id)
  const next = `${live}.next`
  const prev = `${live}.prev`
  if (existsSync(prev)) await rm(prev, { recursive: true, force: true })
  if (existsSync(live)) await rename(live, prev)
  await rename(next, live)
  return {
    promoted: true,
    detail: `${check.detail}; the previous build is kept at ${id}.prev. Restart the API to run it.`
  }
}

export async function rollbackStagedBuild(
  id: string
): Promise<{ rolled_back: boolean; detail: string }> {
  const { rename, rm } = await import('node:fs/promises')
  const live = join(EXTENSIONS_DIR, id)
  const prev = `${live}.prev`
  const next = `${live}.next`
  if (!existsSync(prev)) return { rolled_back: false, detail: `No previous build kept for ${id}` }
  if (existsSync(next)) await rm(next, { recursive: true, force: true })
  if (existsSync(live)) await rename(live, next)
  await rename(prev, live)
  return {
    rolled_back: true,
    detail: `Previous build restored; the promoted one is parked at ${id}.next. Restart the API to run it.`
  }
}
