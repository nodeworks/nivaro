import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { db } from '../../../db/index.js'
import { connectionGroup } from '../create/targets.js'
import { openSecret, sealSecret } from '../secrets.js'
import { DELETABLE_KINDS, SAFE_KINDS } from './registry.js'
import { CodeError } from './types.js'

/**
 * Hub as code settings: where the repository is (a GitLab connection or GitLab target, the
 * project, the branch, the folder), which kinds an apply may delete, auto-apply (the safe kinds
 * it covers and the API key it acts with, sealed), and the webhook secret (only its SHA-256 is
 * kept; the secret is shown once). One JSON object in nivaro_extension_settings
 * ('nivaro-hub', 'code_sync'); the Hub's own bookkeeping (branch head seen, drift) beside it
 * under 'code_state'. A row that cannot be read is "not set up".
 */

const EXT = 'nivaro-hub'
const KEY = 'code_sync'
const STATE_KEY = 'code_state'

export interface CodeSettings {
  source: 'connection' | 'target' | null
  source_id: number | null
  project: string
  branch: string
  folder: string
  allow_delete: string[]
  auto_apply: boolean
  auto_apply_kinds: string[]
  /** Sealed API key (nvk_…) auto-apply acts with; never answered back. */
  auto_apply_key: string | null
  auto_apply_key_hint: string | null
  auto_apply_by: string | null
  webhook_secret_hash: string | null
  webhook_secret_hint: string | null
  updated_by: string | null
  updated_at: string | null
}

export interface CodeState {
  /** The branch head the Hub last saw, and when. */
  main_sha: string | null
  main_seen_at: string | null
  /** The newest drift check: counts and when (the page reads the full list live). */
  drift: {
    sha: string | null
    checked_at: string
    counts: Record<string, number>
    error?: string
  } | null
  last_webhook_at: string | null
}

const DEFAULTS: CodeSettings = {
  source: null,
  source_id: null,
  project: '',
  branch: 'main',
  folder: 'hub',
  allow_delete: [],
  auto_apply: false,
  auto_apply_kinds: [],
  auto_apply_key: null,
  auto_apply_key_hint: null,
  auto_apply_by: null,
  webhook_secret_hash: null,
  webhook_secret_hint: null,
  updated_by: null,
  updated_at: null
}

async function readJson(key: string): Promise<Record<string, unknown>> {
  try {
    const row = (await db('nivaro_extension_settings')
      .where({ extension_id: EXT, key })
      .first('value')) as { value: string | null } | undefined
    const v = JSON.parse(row?.value ?? '{}') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function writeJson(key: string, value: unknown, by: string | null): Promise<void> {
  const text = JSON.stringify(value)
  const updated_by = by && /^[0-9a-f-]{36}$/i.test(by) ? by : null
  const existing = (await db('nivaro_extension_settings')
    .where({ extension_id: EXT, key })
    .first('id')) as { id: number } | undefined
  if (existing)
    await db('nivaro_extension_settings')
      .where({ id: existing.id })
      .update({ value: text, updated_at: new Date(), updated_by })
  else
    await db('nivaro_extension_settings').insert({
      extension_id: EXT,
      key,
      value: text,
      updated_at: new Date(),
      updated_by
    })
}

const strList = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

export async function readSettings(): Promise<CodeSettings> {
  const v = await readJson(KEY)
  const s: CodeSettings = { ...DEFAULTS }
  if (v.source === 'connection' || v.source === 'target') s.source = v.source
  if (Number.isSafeInteger(v.source_id)) s.source_id = Number(v.source_id)
  if (typeof v.project === 'string') s.project = v.project
  if (typeof v.branch === 'string' && v.branch) s.branch = v.branch
  if (typeof v.folder === 'string' && v.folder) s.folder = v.folder
  s.allow_delete = strList(v.allow_delete).filter((k) => DELETABLE_KINDS.includes(k))
  s.auto_apply = v.auto_apply === true
  s.auto_apply_kinds = strList(v.auto_apply_kinds).filter((k) => SAFE_KINDS.includes(k))
  for (const k of [
    'auto_apply_key',
    'auto_apply_key_hint',
    'auto_apply_by',
    'webhook_secret_hash',
    'webhook_secret_hint',
    'updated_by',
    'updated_at'
  ] as const)
    if (typeof v[k] === 'string') s[k] = v[k] as string
  return s
}

export const configured = (s: CodeSettings) => !!(s.source && s.source_id && s.project)

/** What GET answers: no sealed key, no secret hash — only whether each is set. */
export function publicSettings(s: CodeSettings) {
  const { auto_apply_key, webhook_secret_hash, ...rest } = s
  return {
    ...rest,
    auto_apply_key: auto_apply_key ? 'set' : null,
    webhook_secret: webhook_secret_hash ? 'set' : null,
    configured: configured(s)
  }
}

const PROJECT_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+){1,9}$|^\d{1,12}$/
const BRANCH_RE = /^(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/
const FOLDER_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+){0,4}$/

/**
 * Validates a settings save. The auto-apply key (when sent) is sealed here; an empty string
 * clears it; leaving it out keeps the stored one. `checkKey` proves a new key is an admin's key
 * with hub:write before it is kept.
 */
export async function saveSettings(
  body: Record<string, unknown>,
  by: string,
  checkKey: (key: string) => Promise<string | null>
): Promise<CodeSettings> {
  const cur = await readSettings()
  const next: CodeSettings = { ...cur }
  if (body.source !== undefined) {
    if (body.source !== 'connection' && body.source !== 'target' && body.source !== null)
      throw new CodeError('BAD_SOURCE', 'source is connection or target.')
    next.source = body.source as CodeSettings['source']
  }
  if (body.source_id !== undefined) {
    const n = body.source_id === null ? null : Number(body.source_id)
    if (n !== null && (!Number.isSafeInteger(n) || n < 1))
      throw new CodeError('BAD_SOURCE', 'source_id names the connection or target.')
    next.source_id = n
  }
  if (next.source && next.source_id) {
    if (next.source === 'connection') {
      const c = (await db('nivaro_hub_connections')
        .where({ id: next.source_id })
        .first('provider', 'config')) as { provider: string; config: unknown } | undefined
      if (!c || c.provider !== 'gitlab')
        throw new CodeError('BAD_SOURCE', 'source_id names no GitLab connection.')
      // A connection pinned to a group reaches only projects inside it (as GitLab targets do).
      let config: Record<string, unknown> = {}
      try {
        const v = typeof c.config === 'string' ? JSON.parse(c.config) : c.config
        config = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
      } catch {
        config = {}
      }
      const group = connectionGroup(config)
      const project = (
        typeof body.project === 'string' ? body.project.trim() : next.project
      ).toLowerCase()
      if (group && project && !(project === group || project.startsWith(`${group}/`)))
        throw new CodeError(
          'BAD_PROJECT',
          `This connection reaches only the ${group} group: the project must be inside it (group/name, not an id).`
        )
    } else {
      const t = (await db('nivaro_hub_targets')
        .where({ id: next.source_id, kind: 'gitlab' })
        .first('id')) as { id: number } | undefined
      if (!t) throw new CodeError('BAD_SOURCE', 'source_id names no GitLab target.')
    }
  }
  if (body.project !== undefined) {
    const p = typeof body.project === 'string' ? body.project.trim() : ''
    if (p && !PROJECT_RE.test(p))
      throw new CodeError(
        'BAD_PROJECT',
        'project is the GitLab project path (group/name) or its id.'
      )
    next.project = p
  }
  if (body.branch !== undefined) {
    const b = typeof body.branch === 'string' ? body.branch.trim() : ''
    if (!BRANCH_RE.test(b) || b.startsWith('/') || b.endsWith('/') || b.endsWith('.lock'))
      throw new CodeError('BAD_BRANCH', 'branch is a branch name (letters, digits, . _ - /).')
    next.branch = b
  }
  if (body.folder !== undefined) {
    const f = typeof body.folder === 'string' ? body.folder.trim().replace(/^\/+|\/+$/g, '') : ''
    if (!FOLDER_RE.test(f))
      throw new CodeError(
        'BAD_FOLDER',
        'folder is a folder in the repository (letters, digits, _ -, up to 5 levels).'
      )
    next.folder = f
  }
  if (body.allow_delete !== undefined) {
    const list = strList(body.allow_delete)
    const bad = list.find((k) => !DELETABLE_KINDS.includes(k))
    if (!Array.isArray(body.allow_delete) || bad)
      throw new CodeError(
        'BAD_KINDS',
        `allow_delete lists kinds that can be deleted (${DELETABLE_KINDS.join(', ')}).`
      )
    next.allow_delete = [...new Set(list)].sort()
  }
  if (body.auto_apply_kinds !== undefined) {
    const list = strList(body.auto_apply_kinds)
    const bad = list.find((k) => !SAFE_KINDS.includes(k))
    if (!Array.isArray(body.auto_apply_kinds) || bad)
      throw new CodeError(
        'BAD_KINDS',
        `auto_apply_kinds lists safe kinds only (${SAFE_KINDS.join(', ')}).`
      )
    next.auto_apply_kinds = [...new Set(list)].sort()
  }
  if (body.auto_apply_key !== undefined) {
    if (body.auto_apply_key === null || body.auto_apply_key === '') {
      next.auto_apply_key = null
      next.auto_apply_key_hint = null
    } else {
      const k = typeof body.auto_apply_key === 'string' ? body.auto_apply_key.trim() : ''
      if (!/^nvk_[A-Za-z0-9_-]{16,200}$/.test(k))
        throw new CodeError('BAD_KEY', 'auto_apply_key is a named API key (nvk_…).')
      const refused = await checkKey(k)
      if (refused) throw new CodeError('KEY_REFUSED', refused)
      next.auto_apply_key = sealSecret(k)
      next.auto_apply_key_hint = k.slice(-4)
      next.auto_apply_by = by
    }
  }
  if (body.auto_apply !== undefined) {
    if (typeof body.auto_apply !== 'boolean')
      throw new CodeError('BAD_AUTO_APPLY', 'auto_apply is true or false.')
    next.auto_apply = body.auto_apply
  }
  if (next.auto_apply && (!next.auto_apply_key || !next.auto_apply_kinds.length))
    throw new CodeError(
      'AUTO_APPLY_INCOMPLETE',
      'Auto-apply needs the kinds it may apply and an API key with hub:write to act with.'
    )
  next.updated_by = by
  next.updated_at = new Date().toISOString()
  await writeJson(KEY, next, by)
  return next
}

/** A new webhook secret: kept as SHA-256 only, answered once. */
export async function rotateWebhookSecret(by: string): Promise<string> {
  const cur = await readSettings()
  const secret = `nvhc_${randomBytes(24).toString('base64url')}`
  await writeJson(
    KEY,
    {
      ...cur,
      webhook_secret_hash: createHash('sha256').update(secret).digest('hex'),
      webhook_secret_hint: secret.slice(-4),
      updated_by: by,
      updated_at: new Date().toISOString()
    },
    by
  )
  return secret
}

/** Constant-time check of X-Gitlab-Token against the stored hash. */
export function webhookTokenOk(s: CodeSettings, token: string | undefined): boolean {
  if (!s.webhook_secret_hash || !token) return false
  const a = Buffer.from(createHash('sha256').update(token).digest('hex'))
  const b = Buffer.from(s.webhook_secret_hash)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The auto-apply key, opened only to act with it. */
export function autoApplyKey(s: CodeSettings): string | null {
  try {
    return s.auto_apply_key ? openSecret(s.auto_apply_key) : null
  } catch {
    return null
  }
}

export async function readState(): Promise<CodeState> {
  const v = await readJson(STATE_KEY)
  return {
    main_sha: typeof v.main_sha === 'string' ? v.main_sha : null,
    main_seen_at: typeof v.main_seen_at === 'string' ? v.main_seen_at : null,
    drift: v.drift && typeof v.drift === 'object' ? (v.drift as CodeState['drift']) : null,
    last_webhook_at: typeof v.last_webhook_at === 'string' ? v.last_webhook_at : null
  }
}

export async function patchState(patch: Partial<CodeState>): Promise<CodeState> {
  const next = { ...(await readState()), ...patch }
  await writeJson(STATE_KEY, next, null)
  return next
}
