import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { s3Request } from '../../hub-data-app/s3-target.js'
import { openTargetSecret } from '../data/policy.js'
import { dirAllowed } from './env.js'
import { DrError, type DrTarget } from './types.js'

/**
 * Where the Hub's own backups go: a folder on the Hub's host (under HUB_SELF_BACKUP_DIRS) or an
 * S3-compatible bucket (SigV4 through safeFetch — the files-backup client, redirects refused,
 * private addresses refused unless SSRF_ALLOW_HOSTS lists them). Each backup is two objects:
 * `<name>.nhb` (encrypted) and `<name>.json` (its manifest and sha256, no secret).
 */

export const FILE_RE = /^nivaro-hub-backup-(\d{8}T\d{6}Z)-(\d+)\.nhb$/

/** `nivaro-hub-backup-20261130T101500Z-42.nhb` */
export function backupFileName(at: Date, runId: number): string {
  const stamp = at
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  return `nivaro-hub-backup-${stamp}-${runId}.nhb`
}

export const sidecarName = (file: string) => file.replace(/\.nhb$/, '.json')

/** The UTC time a backup's NAME carries (`20261130T101500Z`), or null for another name. */
export function nameStamp(name: string): string | null {
  return FILE_RE.exec(name)?.[1] ?? null
}

/** The same stamp from an ISO time (seconds; the name and the manifest share one clock read). */
export function isoStamp(iso: string): string | null {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

export interface TargetIO {
  put(name: string, body: Buffer): Promise<void>
  get(name: string): Promise<Buffer>
  remove(name: string): Promise<void>
}

function folderIO(path: string): TargetIO {
  const root = resolve(path)
  const full = (name: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new DrError('BAD_TARGET', 'Bad file name.', 400)
    return join(root, name)
  }
  return {
    async put(name, body) {
      if (!dirAllowed(root))
        throw new DrError('DIR_NOT_ALLOWED', 'The folder is not under HUB_SELF_BACKUP_DIRS.')
      await mkdir(root, { recursive: true })
      // A part file renamed over the name once every byte is written: never a half file.
      const part = `${full(name)}.part-${randomBytes(6).toString('hex')}`
      try {
        await writeFile(part, body, { flag: 'wx' })
        await rename(part, full(name))
      } catch (e) {
        await rm(part, { force: true }).catch(() => undefined)
        throw new DrError(
          'TARGET_UNREACHABLE',
          `The backup folder could not be written (${(e as NodeJS.ErrnoException).code ?? 'error'}).`,
          502
        )
      }
    },
    async get(name) {
      try {
        return await readFile(full(name))
      } catch {
        throw new DrError('NO_BACKUP', `Backup file ${name} is not in the folder.`, 404)
      }
    },
    async remove(name) {
      await rm(full(name), { force: true })
    }
  }
}

function s3IO(t: Extract<DrTarget, { kind: 's3' }>, sealed: string | null): TargetIO {
  const creds = openTargetSecret(sealed)
  if (!creds) throw new DrError('NO_TARGET', 'The S3 key pair of the backup target is not stored.')
  const key = (name: string) => `${t.prefix ? `${t.prefix}/` : ''}${name}`
  const s3 = { bucket: t.bucket, prefix: t.prefix, region: t.region, endpoint: t.endpoint }
  const fail = (what: string, status: number | string) =>
    new DrError('TARGET_UNREACHABLE', `The bucket refused the ${what} (${status}).`, 502)
  return {
    async put(name, body) {
      let res: Response
      try {
        res = await s3Request(s3, creds, 'PUT', key(name), body)
      } catch (e) {
        throw fail('upload', (e as Error).message.slice(0, 80))
      }
      await res.body?.cancel().catch(() => undefined)
      if (!res.ok) throw fail('upload', res.status)
    },
    async get(name) {
      let res: Response
      try {
        res = await s3Request(s3, creds, 'GET', key(name))
      } catch (e) {
        throw fail('download', (e as Error).message.slice(0, 80))
      }
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined)
        throw new DrError('NO_BACKUP', `Backup file ${name} is not in the bucket.`, 404)
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined)
        throw fail('download', res.status)
      }
      return Buffer.from(await res.arrayBuffer())
    },
    async remove(name) {
      const res = await s3Request(s3, creds, 'DELETE', key(name))
      await res.body?.cancel().catch(() => undefined)
      if (!res.ok && res.status !== 404) throw fail('delete', res.status)
    }
  }
}

export function targetIO(t: DrTarget, sealed: string | null): TargetIO {
  return t.kind === 'dir' ? folderIO(t.path) : s3IO(t, sealed)
}

/** A target as recorded on a run: where, never a secret. */
export function targetLabel(t: DrTarget): string {
  if (t.kind === 'dir') return t.path
  return `${t.endpoint ? `${t.endpoint}/` : 's3://'}${t.bucket}${t.prefix ? `/${t.prefix}` : ''}`
}

/** The backup files in a folder (a standby reading a mounted copy), newest first. */
export async function listFolderBackups(path: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(resolve(path))
  } catch {
    throw new DrError(
      'TARGET_UNREACHABLE',
      'The standby cannot read the backup folder HUB_STANDBY names.',
      502
    )
  }
  return names.filter((n) => FILE_RE.test(n)).sort((a, b) => sortKey(b).localeCompare(sortKey(a)))
}

/** Sorts by time, then run id (numerically). */
function sortKey(name: string): string {
  const m = FILE_RE.exec(name)
  return m ? `${m[1]}-${m[2].padStart(12, '0')}` : name
}

/** A backup's sidecar `.json` in a folder: the sha256 the writer recorded, or null. */
export async function readFolderSha(path: string, name: string): Promise<string | null> {
  if (!FILE_RE.test(name)) return null
  try {
    const j = JSON.parse(await readFile(join(resolve(path), sidecarName(name)), 'utf8')) as {
      file?: unknown
      sha256?: unknown
    }
    return j.file === name && typeof j.sha256 === 'string' && /^[0-9a-f]{64}$/.test(j.sha256)
      ? j.sha256
      : null
  } catch {
    return null
  }
}

/** A folder reader for the standby: no allow-list (the operator named it in HUB_STANDBY). */
export async function readFolderFile(path: string, name: string): Promise<Buffer> {
  if (!FILE_RE.test(name)) throw new DrError('BAD_TARGET', 'Bad file name.', 400)
  try {
    return await readFile(join(resolve(path), name))
  } catch {
    throw new DrError('NO_BACKUP', `Backup file ${name} is not in the folder.`, 404)
  }
}
