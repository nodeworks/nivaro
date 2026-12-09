import { db } from '../../db/index.js'
import { hasColumn } from '../../lib/column-probe.js'
import { appBox } from '../app-state.js'
import { onPermissionCacheReset } from '../permission-cache.js'
import { normalizePartnerTelemetry } from './telemetry-settings.js'
import type {
  PartnerCollectionView,
  PartnerConfig,
  PartnerHostRow,
  PartnerHostStatus,
  PartnerMay,
  PartnerSecondFactorRule,
  PartnerWorkspaceConfig
} from './types.js'

/**
 * The partner configuration of this app: its partner workspaces, partner hosts and per-collection
 * field views (migration 603), read once and kept for 30 s per app (appBox: one slot per app on a
 * shared deployment).
 *
 * Fail closed:
 *  - tables missing (an install before 603, SKIP_BOOT_MIGRATIONS) = no partner feature here: an
 *    EMPTY config, so every partner check refuses;
 *  - a read that fails REJECTS, and the failure is never cached: no caller ever gets an empty
 *    ("nothing configured") answer because the database was busy;
 *  - a workspace is configured only when its nivaro_workspaces row exists with kind 'partner';
 *    views of any other workspace are dropped;
 *  - a field list never carries '*', a dotted path or anything that is not a plain field name;
 *    writable and filterable are cut down to what is readable; an unparseable list reads empty;
 *  - a view whose share_field, owner_field or parent_field is set but not a plain field name is
 *    dropped whole (those names become SQL identifiers in the wall);
 *  - an unknown share_field_may reads 'read', an unknown second-factor rule 'app_only' and an
 *    unknown host status 'disabled'.
 *
 * Hosts are answered as stored (lower-cased names and workspace ids), whatever their workspace:
 * deciding what a host with no configured workspace gets is the host gate's job, and dropping the
 * row here could make a partner request look internal.
 *
 * Dropped on forgetPartnerConfig() (every admin write calls it) and on any permission-cache reset
 * (the partner tables are access inputs, services/permission-cache.ts ACCESS_TABLES).
 */

export const PARTNER_CONFIG_TTL_MS = 30_000

/** Every table (and nivaro_workspaces, which carries `kind`) the partner feature needs. */
const PARTNER_TABLES = [
  'nivaro_workspaces',
  'nivaro_partner_workspaces',
  'nivaro_partner_hosts',
  'nivaro_partner_orgs',
  'nivaro_partner_members',
  'nivaro_partner_invites',
  'nivaro_partner_collections',
  'nivaro_partner_shares',
  'nivaro_partner_file_shares',
  'nivaro_partner_activity'
] as const

/** Present stays cached until a forget (tables do not go away); absent is looked at again after
 *  the TTL (a migration may run later). */
const presence = appBox<{ at: number; has: boolean } | null>(() => null)
const cache = appBox<{ at: number; value: PartnerConfig } | null>(() => null)
/** The read under way; a forget clears it, so a read that started before the forget is used by
 *  its own callers but never stored. */
const inflight = appBox<Promise<PartnerConfig> | null>(() => null)

/** Whether this app has the partner tables (false = no partner feature here). Cached per app;
 *  throws when the check itself fails. */
export async function partnerTablesPresent(): Promise<boolean> {
  const hit = presence.value
  if (hit && (hit.has || Date.now() - hit.at < PARTNER_CONFIG_TTL_MS)) return hit.has
  let has = true
  for (const table of PARTNER_TABLES)
    if (!(await db.schema.hasTable(table))) {
      has = false
      break
    }
  if (has) has = await db.schema.hasColumn('nivaro_workspaces', 'kind')
  presence.value = { at: Date.now(), has }
  return has
}

/** This app's partner configuration: cached 30 s, empty when the tables are missing, and THROWS
 *  when a read fails. */
export function partnerConfig(): Promise<PartnerConfig> {
  const hit = cache.value
  if (hit && Date.now() - hit.at < PARTNER_CONFIG_TTL_MS) return Promise.resolve(hit.value)
  const running = inflight.value
  if (running) return running
  const p: Promise<PartnerConfig> = readPartnerConfig().then(
    (value) => {
      if (inflight.value === p) {
        cache.value = { at: Date.now(), value }
        inflight.value = null
      }
      return value
    },
    (err: unknown) => {
      if (inflight.value === p) inflight.value = null
      throw err
    }
  )
  inflight.value = p
  return p
}

/** Drops the cached config and table presence: this app's inside an app, every app's outside one. */
export function forgetPartnerConfig(): void {
  presence.reset()
  cache.reset()
  inflight.reset()
}

onPermissionCacheReset(() => forgetPartnerConfig())

/** The active partner hostnames of a configured partner workspace, lower-cased and trimmed. */
function activeHostnamesOf(cfg: PartnerConfig): Set<string> {
  const out = new Set<string>()
  for (const h of cfg.hosts)
    if (h.status === 'active' && h.workspaceId && cfg.workspaces.has(h.workspaceId.toLowerCase()))
      out.add(h.hostname)
  return out
}

/**
 * A synchronous peek at the ALREADY-cached partner config (never a database read): the active
 * partner hostnames of a configured partner workspace, or null when nothing has been cached on
 * this process yet.
 *
 * The host gate's no-proof refusal (services/partner-hosts.ts, finding F1) reads this to tell a
 * configured partner host from an internal one without paying a per-request config read. The
 * cache survives a transient database blip — a failed read never clears it, and any change to a
 * partner host forgets it — so once warm this peek stays authoritative. Null means "not warmed on
 * this process yet"; the gate then reads once with partnerActiveHosts() rather than guessing.
 */
export function partnerActiveHostsSync(): Set<string> | null {
  const hit = cache.value
  return hit ? activeHostnamesOf(hit.value) : null
}

/** The active partner hostnames, reading (and caching) the config when needed. Throws on a failed
 *  read — the caller (the no-proof host gate) must FAIL CLOSED, never serve the internal app to a
 *  host it could not judge. */
export async function partnerActiveHosts(): Promise<Set<string>> {
  return activeHostnamesOf(await partnerConfig())
}

/** The field view of `collection` in `workspaceId`; null when there is none. Throws on a failed read. */
export async function partnerViewFor(
  workspaceId: string,
  collection: string
): Promise<PartnerCollectionView | null> {
  const cfg = await partnerConfig()
  return (
    cfg.views.get(String(workspaceId).toLowerCase())?.get(String(collection).toLowerCase()) ?? null
  )
}

/** Whether `workspaceId` is a configured partner workspace. Throws on a failed read. */
export async function isPartnerWorkspace(workspaceId: string): Promise<boolean> {
  const cfg = await partnerConfig()
  return cfg.workspaces.has(String(workspaceId).toLowerCase())
}

// ─── reading ──────────────────────────────────────────────────────────────────

function emptyConfig(): PartnerConfig {
  return { workspaces: new Map(), hosts: [], views: new Map() }
}

const lower = (v: unknown) => String(v ?? '').toLowerCase()
const textOrNull = (v: unknown) => (v == null || String(v).trim() === '' ? null : String(v))

/** A plain field name: no '*', no dotted path, no whitespace. */
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

function parseJson(raw: unknown): unknown {
  if (raw == null) return null
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** A JSON array of field names, cleaned: plain names only, each once, in order. */
function fieldList(raw: unknown): string[] {
  const v = parseJson(raw)
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const f of v) if (typeof f === 'string' && FIELD_RE.test(f) && !out.includes(f)) out.push(f)
  return out
}

/** A JSON array of transition ids, as strings. */
function idList(raw: unknown): string[] {
  const v = parseJson(raw)
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const x of v) {
    if ((typeof x !== 'string' && typeof x !== 'number') || String(x).trim() === '') continue
    const id = String(x).trim()
    if (!out.includes(id)) out.push(id)
  }
  return out
}

function objectOf(raw: unknown): Record<string, unknown> {
  const v = parseJson(raw)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function mayOf(raw: unknown): PartnerMay {
  return raw === 'reply' || raw === 'edit' ? raw : 'read'
}

function secondFactorOf(raw: unknown): PartnerSecondFactorRule {
  return raw === 'app_or_email' ? 'app_or_email' : 'app_only'
}

function hostStatusOf(raw: unknown): PartnerHostStatus {
  return raw === 'pending' || raw === 'active' ? raw : 'disabled'
}

const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

async function readPartnerConfig(): Promise<PartnerConfig> {
  if (!(await partnerTablesPresent())) return emptyConfig()
  const out = emptyConfig()

  const partnerWorkspaces = (await db('nivaro_workspaces')
    .where('kind', 'partner')
    .select('id', 'name')) as Array<{ id: unknown; name: unknown }>
  const names = new Map(partnerWorkspaces.map((w) => [lower(w.id), String(w.name ?? '')]))

  // `telemetry` (migration 607) is read only where it exists: a database behind 607 keeps its
  // partner config, with the telemetry defaults.
  const withTelemetry = await hasColumn('nivaro_partner_workspaces', 'telemetry')
  const settings = (await db('nivaro_partner_workspaces').select(
    'workspace_id',
    'org_collection',
    'frontend_origin',
    'second_factor',
    'partner_role',
    'branding',
    ...(withTelemetry ? ['telemetry'] : [])
  )) as Array<Record<string, unknown>>
  for (const r of settings) {
    const id = lower(r.workspace_id)
    const name = names.get(id)
    if (name === undefined || !textOrNull(r.org_collection)) continue
    const ws: PartnerWorkspaceConfig = {
      workspaceId: id,
      name,
      orgCollection: String(r.org_collection),
      frontendOrigin: textOrNull(r.frontend_origin),
      secondFactor: secondFactorOf(r.second_factor),
      partnerRole: r.partner_role == null ? null : lower(r.partner_role),
      branding: objectOf(r.branding),
      ...(withTelemetry ? { telemetry: normalizePartnerTelemetry(r.telemetry) } : {})
    }
    out.workspaces.set(id, ws)
    out.views.set(id, new Map())
  }

  const hosts = (await db('nivaro_partner_hosts').select(
    'id',
    'workspace_id',
    'hostname',
    'origin',
    'proof_hash',
    'status'
  )) as Array<Record<string, unknown>>
  out.hosts = hosts.map(
    (r): PartnerHostRow => ({
      id: Number(r.id),
      workspaceId: lower(r.workspace_id),
      hostname: lower(r.hostname).trim(),
      origin: textOrNull(r.origin),
      proofHash: textOrNull(r.proof_hash),
      status: hostStatusOf(r.status)
    })
  )

  const views = (await db('nivaro_partner_collections').select(
    'workspace_id',
    'collection',
    'readable_fields',
    'writable_fields',
    'filterable_fields',
    'may_create',
    'share_field',
    'share_field_may',
    'owner_field',
    'parent_field',
    'transitions',
    'form_layout'
  )) as Array<Record<string, unknown>>
  for (const r of views) {
    const id = lower(r.workspace_id)
    const byCollection = out.views.get(id)
    const collection = textOrNull(r.collection)
    if (!byCollection || !collection) continue
    // These three are compiled into the wall's SQL as identifiers: one that is not a plain field
    // name drops the whole view (the collection is then unreadable), never just the field.
    const shareField = textOrNull(r.share_field)
    const ownerField = textOrNull(r.owner_field)
    const parentField = textOrNull(r.parent_field)
    if ([shareField, ownerField, parentField].some((f) => f !== null && !FIELD_RE.test(f))) continue
    const readable = fieldList(r.readable_fields)
    const view: PartnerCollectionView = {
      workspaceId: id,
      collection,
      readable,
      writable: fieldList(r.writable_fields).filter((f) => readable.includes(f)),
      filterable: fieldList(r.filterable_fields).filter((f) => readable.includes(f)),
      mayCreate: truthy(r.may_create),
      shareField,
      shareFieldMay: mayOf(r.share_field_may),
      ownerField,
      parentField,
      transitions: idList(r.transitions),
      formLayout: textOrNull(r.form_layout)
    }
    byCollection.set(collection.toLowerCase(), view)
  }
  return out
}
