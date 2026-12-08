/**
 * Inbound mail — settings (migration 608, docs/superpowers/specs/2026-12-08-inbound-mail-design.md).
 *
 * Per instance, under the `inbound_mail` key of THIS instance's `nivaro_settings_overrides` row
 * (INSTANCE_RESERVED_KEYS), so a database copied from another environment never turns it on.
 * Off by default. The switch: Nivaro Cloud (always off) > env INBOUND_MAIL on|off > the stored
 * `enabled` > off. On a Hub shared deployment the env belongs to the whole deployment: `off`
 * turns every app off, `on` switches none on (each app's stored switch decides), like
 * ISSUE_TRACKERS.
 *
 * Inbound mail reads nothing itself: it is a listener on the connected-mailbox reader
 * (services/mailboxes, Settings → Microsoft → Connected mailboxes). `mailbox` picks which
 * connected mailbox it acts on (null = the address mail is sent FROM, where replies, bounces and
 * out-of-office answers land).
 */
import { db } from '../../db/index.js'
import { appBox } from '../app-state.js'
import { isNivaroCloud, perAppJobs } from '../deployment-mode.js'
import { instanceKey } from '../instance-key.js'
import { bustInstanceOverridesCache } from '../settings-overrides.js'

export const INBOUND_MAIL_KEY = 'inbound_mail'

export type InboundMode = 'live' | 'dry_run'

export interface InboundMailSettings {
  /** The stored switch (the env / cloud may override it: see inboundMailState). */
  enabled: boolean
  /** dry_run = read, classify and record what it WOULD do (`would_*`), change nothing. */
  mode: InboundMode
  /** The connected mailbox it acts on (lower-case); null = the sender address (MAIL_FROM). */
  mailbox: string | null
  /** Record messages that match none of this environment's sends (one environment only — the
   *  one that owns the mailbox, usually production). They never change anything. */
  claim_unmatched: boolean
  /** Post human replies into the app (comments / chat). Off = bounces and auto-replies only. */
  post_replies: boolean
  /** Hard bounces within 7 days that suppress an address (1–10). */
  suppress_after: number
}

export const INBOUND_MAIL_DEFAULTS: InboundMailSettings = {
  enabled: false,
  mode: 'dry_run',
  mailbox: null,
  claim_unmatched: false,
  post_replies: true,
  suppress_after: 2
}

export type InboundSource = 'env' | 'setting' | 'default' | 'cloud'
export interface InboundMailState extends InboundMailSettings {
  /** What decides `active`. */
  source: InboundSource
  /** On now (the stored switch after the env / cloud rules). */
  active: boolean
  /** The env decides and the switch cannot be changed from the page. */
  locked: boolean
}

export class InboundSettingsError extends Error {
  constructor(readonly fields: Record<string, string>) {
    super(Object.values(fields).join('; '))
  }
}

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/

function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  return v && v.length <= 320 && ADDRESS_RE.test(v) ? v : null
}

/** Stored JSON → settings (pure; anything unreadable falls back to its default). */
export function normalizeInboundSettings(raw: unknown): InboundMailSettings {
  const s = obj(raw)
  const n = Number(s.suppress_after)
  return {
    enabled: s.enabled === true,
    mode: s.mode === 'live' ? 'live' : 'dry_run',
    mailbox: cleanAddress(s.mailbox),
    claim_unmatched: s.claim_unmatched === true,
    post_replies: s.post_replies === undefined ? true : s.post_replies === true,
    suppress_after:
      Number.isInteger(n) && n >= 2 && n <= 10 ? n : INBOUND_MAIL_DEFAULTS.suppress_after
  }
}

/** An admin's PATCH: every bad field is named, never silently dropped. */
export function mergeInboundPatch(
  stored: InboundMailSettings,
  patch: unknown
): InboundMailSettings {
  const p = { ...obj(patch) }
  // Read-only parts of the GET answer a form may send back.
  for (const k of ['source', 'active', 'locked']) delete p[k]
  const bad: Record<string, string> = {}
  for (const k of Object.keys(p))
    if (!(k in INBOUND_MAIL_DEFAULTS)) bad[k] = `${k} is not a setting`
  for (const k of ['enabled', 'claim_unmatched', 'post_replies'] as const)
    if (p[k] !== undefined && typeof p[k] !== 'boolean') bad[k] = 'Must be on or off'
  if (p.mode !== undefined && p.mode !== 'live' && p.mode !== 'dry_run')
    bad.mode = 'Pick live or dry run'
  if (p.mailbox !== undefined && p.mailbox !== null && p.mailbox !== '' && !cleanAddress(p.mailbox))
    bad.mailbox = 'Not an email address'
  if (p.suppress_after !== undefined) {
    const n = Number(p.suppress_after)
    if (!Number.isInteger(n) || n < 2 || n > 10)
      bad.suppress_after = 'A whole number from 2 to 10 (one email bouncing never stops mail)'
  }
  if (Object.keys(bad).length) throw new InboundSettingsError(bad)
  return normalizeInboundSettings({
    ...stored,
    ...p,
    mailbox: p.mailbox === '' ? null : p.mailbox === undefined ? stored.mailbox : p.mailbox
  })
}

function envValue(): boolean | null {
  const v = (process.env.INBOUND_MAIL ?? '').trim().toLowerCase()
  if (v === 'on' || v === 'true' || v === '1') return true
  if (v === 'off' || v === 'false' || v === '0') return false
  return null
}

/** Pure: the stored settings + env + deployment → the state (exported for tests). */
export function resolveInboundState(
  stored: InboundMailSettings,
  env: boolean | null,
  opts: { cloud: boolean; shared: boolean }
): InboundMailState {
  if (opts.cloud) return { ...stored, source: 'cloud', active: false, locked: true }
  // A shared deployment's env `on` is not any app's choice: only `off` applies there.
  if (env !== null && !(env && opts.shared))
    return { ...stored, source: 'env', active: env, locked: true }
  return {
    ...stored,
    source: stored.enabled ? 'setting' : 'default',
    active: stored.enabled,
    locked: false
  }
}

async function readRow(): Promise<{ id: number; data: Record<string, unknown> } | null> {
  const row = (await db('nivaro_settings_overrides')
    .where({ instance_key: instanceKey() })
    .first('id', 'data')) as { id: number; data?: unknown } | undefined
  if (!row) return null
  try {
    const raw = row.data
    const parsed = typeof raw === 'string' ? (raw ? JSON.parse(raw) : {}) : (raw ?? {})
    return { id: row.id, data: obj(parsed) }
  } catch {
    return { id: row.id, data: {} }
  }
}

const TTL_MS = 5000
const cache = appBox<{ at: number; value: InboundMailState } | null>(() => null)

export function bustInboundSettingsCache(): void {
  cache.reset()
}

/** This app's state (5 s cache). Never throws: unreadable = defaults (off). */
export async function inboundMailState(): Promise<InboundMailState> {
  const hit = cache.value
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  let stored = INBOUND_MAIL_DEFAULTS
  try {
    stored = normalizeInboundSettings((await readRow())?.data[INBOUND_MAIL_KEY])
  } catch {
    // table missing / unreadable: defaults
  }
  const value = resolveInboundState(stored, envValue(), {
    cloud: isNivaroCloud(),
    shared: perAppJobs()
  })
  cache.value = { at: Date.now(), value }
  return value
}

export async function saveInboundSettings(patch: unknown): Promise<InboundMailState> {
  const row = await readRow()
  const next = mergeInboundPatch(normalizeInboundSettings(row?.data[INBOUND_MAIL_KEY]), patch)
  const data = { ...(row?.data ?? {}), [INBOUND_MAIL_KEY]: next }
  if (row) {
    await db('nivaro_settings_overrides')
      .where({ id: row.id })
      .update({ data: JSON.stringify(data), updated_at: new Date() })
  } else {
    await db('nivaro_settings_overrides').insert({
      instance_key: instanceKey(),
      data: JSON.stringify(data),
      updated_at: new Date()
    })
  }
  bustInstanceOverridesCache()
  bustInboundSettingsCache()
  return inboundMailState()
}
