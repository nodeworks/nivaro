import { db } from '../../../db/index.js'
import { checkFilesTarget, checkSchedule, nextTargetSecret } from '../data/policy.js'
import { HUB_MASK } from '../secrets.js'
import { dirAllowed } from './env.js'
import { DrError, type DrSettings, type DrTarget } from './types.js'

/**
 * The Hub's own backup settings: one JSON object in nivaro_extension_settings
 * ('nivaro-core', 'hub_dr_settings'). It is IN the backup on purpose: a promoted standby keeps
 * backing up to the same place on the same schedule. The S3 key pair is sealed with
 * ENCRYPTION_KEY (the standby has the same key) and only ever answered as the mask.
 */

export const SETTINGS_EXT = 'nivaro-core'
export const SETTINGS_KEY = 'hub_dr_settings'

export const DEFAULT_SCHEDULE = '0 * * * *'
export const DEFAULT_DRILL_SCHEDULE = '30 3 * * 0'
export const DEFAULT_KEEP = 48
export const MAX_KEEP = 1000

export const DEFAULT_SETTINGS: DrSettings = {
  enabled: false,
  schedule: DEFAULT_SCHEDULE,
  keep_count: DEFAULT_KEEP,
  target: null,
  target_secret: null,
  drill_enabled: false,
  drill_schedule: DEFAULT_DRILL_SCHEDULE,
  updated_at: null
}

function bad(
  message: string,
  code: 'BAD_SETTINGS' | 'BAD_SCHEDULE' | 'DIR_NOT_ALLOWED' = 'BAD_SETTINGS'
) {
  return new DrError(code, message, 400)
}

/** A target, or a refusal: a folder must be under HUB_SELF_BACKUP_DIRS. */
export function checkTarget(v: unknown): DrTarget {
  let t: DrTarget
  try {
    t = checkFilesTarget(v) as DrTarget
  } catch (e) {
    throw bad((e as Error).message)
  }
  if (t.kind === 'dir' && !dirAllowed(t.path))
    throw bad(
      'That folder is not under HUB_SELF_BACKUP_DIRS on this Hub. The operator lists the folders the Hub may write its backups to.',
      'DIR_NOT_ALLOWED'
    )
  return t
}

function fromRaw(raw: string | null | undefined, updatedAt: unknown): DrSettings {
  let v: Record<string, unknown> = {}
  try {
    v = JSON.parse(raw ?? '{}') as Record<string, unknown>
  } catch {
    v = {}
  }
  let target: DrTarget | null = null
  try {
    target = v.target ? (checkFilesTarget(v.target) as DrTarget) : null
  } catch {
    target = null
  }
  const keep = Number(v.keep_count)
  return {
    enabled: v.enabled === true,
    schedule: typeof v.schedule === 'string' && v.schedule ? v.schedule : DEFAULT_SCHEDULE,
    keep_count: Number.isInteger(keep) && keep >= 1 && keep <= MAX_KEEP ? keep : DEFAULT_KEEP,
    target,
    target_secret: typeof v.target_secret === 'string' ? v.target_secret : null,
    drill_enabled: v.drill_enabled === true,
    drill_schedule:
      typeof v.drill_schedule === 'string' && v.drill_schedule
        ? v.drill_schedule
        : DEFAULT_DRILL_SCHEDULE,
    updated_at:
      updatedAt instanceof Date
        ? updatedAt.toISOString()
        : updatedAt
          ? new Date(String(updatedAt)).toISOString()
          : null
  }
}

export async function readSettings(): Promise<DrSettings> {
  try {
    const row = (await db('nivaro_extension_settings')
      .where({ extension_id: SETTINGS_EXT, key: SETTINGS_KEY })
      .first('value', 'updated_at')) as { value: string | null; updated_at: unknown } | undefined
    return fromRaw(row?.value, row?.updated_at)
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

/** The settings as answered: the sealed key pair as the mask. */
export function publicSettings(s: DrSettings): DrSettings {
  return { ...s, target_secret: s.target_secret ? HUB_MASK : null }
}

/** Validates and saves a partial edit; answers the stored settings. */
export async function saveSettings(
  body: Record<string, unknown>,
  by: string | null
): Promise<DrSettings> {
  const now = await readSettings()
  const next: DrSettings = { ...now }
  const has = (k: string) => Object.hasOwn(body, k)
  for (const k of ['enabled', 'drill_enabled'] as const) {
    if (!has(k)) continue
    if (typeof body[k] !== 'boolean') throw bad(`${k} must be true or false.`)
    next[k] = body[k] as boolean
  }
  try {
    if (has('schedule')) next.schedule = checkSchedule(body.schedule, 'Backup schedule')
    if (has('drill_schedule'))
      next.drill_schedule = checkSchedule(body.drill_schedule, 'Drill schedule')
  } catch (e) {
    throw bad((e as Error).message, 'BAD_SCHEDULE')
  }
  if (has('keep_count')) {
    const n = Number(body.keep_count)
    if (!Number.isInteger(n) || n < 1 || n > MAX_KEEP)
      throw bad(`Keep must be a whole number from 1 to ${MAX_KEEP}.`)
    next.keep_count = n
  }
  if (has('target')) next.target = body.target == null ? null : checkTarget(body.target)
  try {
    if (has('target_secret'))
      next.target_secret = nextTargetSecret(body.target_secret, now.target_secret)
  } catch (e) {
    throw bad((e as Error).message)
  }
  if (next.target?.kind !== 's3') next.target_secret = null
  if (next.enabled && !next.target)
    throw bad('Choose where the backups go before switching the schedule on.')
  if (next.drill_enabled && !next.target)
    throw bad('Choose where the backups go before switching drills on.')
  if (next.target?.kind === 's3' && !next.target_secret)
    throw bad('An S3 target needs its access key id and secret access key.')
  const value = JSON.stringify({
    enabled: next.enabled,
    schedule: next.schedule,
    keep_count: next.keep_count,
    target: next.target,
    target_secret: next.target_secret,
    drill_enabled: next.drill_enabled,
    drill_schedule: next.drill_schedule
  })
  const at = new Date()
  const updated_by = by && /^[0-9a-f-]{36}$/i.test(by) ? by : null
  const existing = (await db('nivaro_extension_settings')
    .where({ extension_id: SETTINGS_EXT, key: SETTINGS_KEY })
    .first('id')) as { id: number } | undefined
  if (existing)
    await db('nivaro_extension_settings')
      .where({ id: existing.id })
      .update({ value, updated_at: at, updated_by })
  else
    await db('nivaro_extension_settings').insert({
      extension_id: SETTINGS_EXT,
      key: SETTINGS_KEY,
      value,
      updated_at: at,
      updated_by
    })
  return { ...next, updated_at: at.toISOString() }
}
