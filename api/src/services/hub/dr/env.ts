import { isAbsolute, relative, resolve } from 'node:path'

/**
 * Hub disaster recovery — the environment it reads (`X_FILE` works for each, config.ts):
 *
 *   HUB_BACKUP_KEY         the key the Hub's own backups are encrypted with (≥ 32 characters).
 *                          Never ENCRYPTION_KEY: the sealed values inside a backup stay sealed
 *                          with that one, and a backup must not open with the same key twice.
 *   HUB_SELF_BACKUP_DIRS   comma list of absolute folders a folder target may be under (the
 *                          operator decides; unset = folder targets refused, DIR_NOT_ALLOWED)
 *   HUB_STANDBY            this Hub is a standby of …: the primary's https origin (pulls over the
 *                          feed with HUB_DR_TOKEN), or an absolute folder holding the primary's
 *                          backup files (a mounted copy of the target; also how a new Hub is
 *                          rebuilt when there is no primary at all)
 *   HUB_DR_TOKEN           ≥ 32 characters, the same on the primary and its standby: on the
 *                          primary it opens the feed, the fence and the peer question; on the
 *                          standby it is what it sends
 *   HUB_DR_PEER            on the primary (optional): its standby's https origin. The peer
 *                          question goes there with a plain authenticated fetch (an address the
 *                          operator set, private networks included). Unset: the origin the
 *                          standby names when it pulls is used, through the SSRF guard (a private
 *                          address then needs SSRF_ALLOW_HOSTS)
 */

export const MIN_KEY_CHARS = 32

export function backupKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const k = (env.HUB_BACKUP_KEY ?? '').trim()
  return k.length >= MIN_KEY_CHARS ? k : null
}

/** Why the backup key cannot be used, or null. */
export function backupKeyProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.HUB_BACKUP_KEY ?? '').trim()
  if (!raw)
    return 'Set HUB_BACKUP_KEY (at least 32 characters) on this Hub: its own backups are encrypted with it.'
  if (raw.length < MIN_KEY_CHARS) return 'HUB_BACKUP_KEY must be at least 32 characters.'
  if (raw === (env.ENCRYPTION_KEY ?? '').trim())
    return 'HUB_BACKUP_KEY must not be ENCRYPTION_KEY: use a key of its own.'
  return null
}

export function drToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const t = (env.HUB_DR_TOKEN ?? '').trim()
  return t.length >= MIN_KEY_CHARS ? t : null
}

export function selfBackupDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.HUB_SELF_BACKUP_DIRS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && isAbsolute(s))
    .map((s) => resolve(s))
}

export function dirAllowed(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isAbsolute(path)) return false
  const p = resolve(path)
  return selfBackupDirs(env).some((root) => {
    const rel = relative(root, p)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
}

export type StandbySource =
  | { kind: 'origin'; origin: string }
  | { kind: 'folder'; path: string }
  | { kind: 'bad'; problem: string }

/** HUB_STANDBY parsed, or null when this Hub is not a standby by configuration. */
export function standbySource(env: NodeJS.ProcessEnv = process.env): StandbySource | null {
  const raw = (env.HUB_STANDBY ?? '').trim()
  if (!raw) return null
  if (raw.startsWith('/')) {
    if (raw.includes('..') || /[\0\r\n]/.test(raw))
      return { kind: 'bad', problem: 'HUB_STANDBY must be an absolute folder without "..".' }
    return { kind: 'folder', path: resolve(raw) }
  }
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return {
      kind: 'bad',
      problem: 'HUB_STANDBY must be the primary Hub’s https address or an absolute folder.'
    }
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
  const okProto =
    u.protocol === 'https:' || (u.protocol === 'http:' && local && env.NODE_ENV !== 'production')
  if (
    !okProto ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.pathname !== '/' && u.pathname !== '')
  )
    return {
      kind: 'bad',
      problem:
        'HUB_STANDBY must be the primary Hub’s https origin (no path, query or user), or an absolute folder.'
    }
  return { kind: 'origin', origin: u.origin }
}

/** HUB_DR_PEER: the standby's origin the operator set on the primary, or null. */
export function drPeer(env: NodeJS.ProcessEnv = process.env): string | null {
  return cleanPeerOrigin(env.HUB_DR_PEER, env)
}

/**
 * Origins the OPERATOR configured (HUB_STANDBY on a standby or a promoted one, HUB_DR_PEER on a
 * primary): reached with a plain authenticated fetch. Any other origin was learned from a
 * request and goes through the SSRF guard.
 */
export function operatorOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const out = new Set<string>()
  const s = standbySource(env)
  if (s?.kind === 'origin') out.add(s.origin)
  const p = drPeer(env)
  if (p) out.add(p)
  return out
}

/** A peer origin another Hub told us about (the standby that pulls): same rules, https only. */
export function cleanPeerOrigin(v: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (typeof v !== 'string' || !v.trim() || v.length > 255) return null
  const s = standbySource({ HUB_STANDBY: v.trim(), NODE_ENV: env.NODE_ENV })
  return s?.kind === 'origin' ? s.origin : null
}
