import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto'
import type { BackupManifest } from './types.js'
import { DrError } from './types.js'

/**
 * The Hub self-backup file (`.nhb`):
 *
 *   NVRHB1\n
 *   {"v":1,"alg":"aes-256-gcm","kdf":{"n":16384,"r":8,"p":1},"salt":…,"iv":…,"key_id":…,"manifest":{…}}\n
 *   <ciphertext of the gzip payload><16-byte GCM tag>
 *
 * The header line (magic included) is the GCM additional data: the manifest is readable without
 * the key (listing, the feed) but cannot be altered without the decrypt failing. The key is
 * derived per file with scrypt from HUB_BACKUP_KEY and a random salt. `key_id` names the key
 * (HMAC, never the key) so a wrong key is told apart from a damaged file before any decrypt.
 */

export const MAGIC = 'NVRHB1\n'
const KDF = { n: 16384, r: 8, p: 1 } as const
const TAG_BYTES = 16

export interface FileHeader {
  v: 1
  alg: 'aes-256-gcm'
  kdf: { n: number; r: number; p: number }
  salt: string
  iv: string
  key_id: string
  manifest: BackupManifest
}

export const sha256Hex = (b: Buffer | string): string =>
  createHash('sha256').update(b).digest('hex')

export function keyId(key: string): string {
  return createHmac('sha256', key).update('nivaro-hub-backup-key').digest('hex').slice(0, 16)
}

function derive(key: string, salt: Buffer, kdf: FileHeader['kdf']): Buffer {
  return scryptSync(key, salt, 32, { N: kdf.n, r: kdf.r, p: kdf.p, maxmem: 64 * 1024 * 1024 })
}

/** One encrypted file from a gzip payload and its manifest. */
export function sealBackup(payload: Buffer, manifest: BackupManifest, key: string): Buffer {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const header: FileHeader = {
    v: 1,
    alg: 'aes-256-gcm',
    kdf: { ...KDF },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    key_id: keyId(key),
    manifest
  }
  const head = Buffer.from(`${MAGIC}${JSON.stringify(header)}\n`, 'utf8')
  const cipher = createCipheriv('aes-256-gcm', derive(key, salt, KDF), iv)
  cipher.setAAD(head)
  const body = Buffer.concat([cipher.update(payload), cipher.final()])
  return Buffer.concat([head, body, cipher.getAuthTag()])
}

/** The header of a file (no key needed), or a refusal when it is not a Hub backup. */
export function readHeader(file: Buffer): { header: FileHeader; headBytes: number } {
  if (file.length < MAGIC.length || file.subarray(0, MAGIC.length).toString('utf8') !== MAGIC)
    throw new DrError('BACKUP_NOT_HUB', 'This file is not a Hub backup.', 400)
  const nl = file.indexOf(0x0a, MAGIC.length)
  if (nl < 0 || nl - MAGIC.length > 4 * 1024 * 1024)
    throw new DrError('BACKUP_DAMAGED', 'The backup file’s header is damaged.', 400)
  let header: FileHeader
  try {
    header = JSON.parse(file.subarray(MAGIC.length, nl).toString('utf8')) as FileHeader
  } catch {
    throw new DrError('BACKUP_DAMAGED', 'The backup file’s header is damaged.', 400)
  }
  if (
    header?.v !== 1 ||
    header.alg !== 'aes-256-gcm' ||
    typeof header.salt !== 'string' ||
    typeof header.iv !== 'string' ||
    typeof header.key_id !== 'string' ||
    !header.manifest ||
    !header.kdf ||
    header.kdf.n > 1 << 20 ||
    header.kdf.r > 32 ||
    header.kdf.p > 16
  )
    throw new DrError('BACKUP_DAMAGED', 'The backup file’s header is damaged.', 400)
  return { header, headBytes: nl + 1 }
}

/** The gzip payload of a file, after the key and the tag are proven. */
export function openBackup(file: Buffer, key: string): { header: FileHeader; payload: Buffer } {
  const { header, headBytes } = readHeader(file)
  const want = Buffer.from(keyId(key), 'utf8')
  const got = Buffer.from(header.key_id, 'utf8')
  if (want.length !== got.length || !timingSafeEqual(want, got))
    throw new DrError(
      'BACKUP_KEY_WRONG',
      'This backup was made with a different HUB_BACKUP_KEY than this Hub has.'
    )
  if (file.length < headBytes + TAG_BYTES)
    throw new DrError('BACKUP_DAMAGED', 'The backup file is cut short.', 400)
  const head = file.subarray(0, headBytes)
  const body = file.subarray(headBytes, file.length - TAG_BYTES)
  const tag = file.subarray(file.length - TAG_BYTES)
  try {
    const d = createDecipheriv(
      'aes-256-gcm',
      derive(key, Buffer.from(header.salt, 'base64'), header.kdf),
      Buffer.from(header.iv, 'base64')
    )
    d.setAAD(head)
    d.setAuthTag(tag)
    const payload = Buffer.concat([d.update(body), d.final()])
    if (sha256Hex(payload) !== header.manifest.payload_sha256) throw new Error('payload checksum')
    return { header, payload }
  } catch {
    throw new DrError(
      'BACKUP_DAMAGED',
      'The backup file did not pass its integrity check (damaged or altered).',
      400
    )
  }
}
