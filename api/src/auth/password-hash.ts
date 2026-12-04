import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/**
 * The core password hash: scrypt (N=16384, r=8, p=1 — Node's defaults), 64-byte key, a random
 * 16-byte salt, stored as `<salt hex>:<hash hex>` in nivaro_users.password_hash. One place, so
 * the sign-in route and anything that sets a password (setup, a partner account's password)
 * hash the same way.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, hash) => {
      if (err) reject(err)
      else resolve(`${salt}:${hash.toString('hex')}`)
    })
  })
}

/** Whether `password` matches a stored hash (timing-safe); a malformed hash never matches. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hashHex] = stored.split(':')
  if (!salt || !hashHex) return false
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err)
      else {
        try {
          resolve(timingSafeEqual(Buffer.from(hashHex, 'hex'), derived))
        } catch {
          resolve(false)
        }
      }
    })
  })
}

/**
 * A well-formed hash nobody's password matches: an unknown email (or an account without a
 * password) is checked against it, so the answer takes as long as a real wrong password and
 * the timing no longer says which emails have accounts.
 */
let dummyHash: Promise<string> | null = null
export function timingDummyHash(): Promise<string> {
  if (!dummyHash) dummyHash = hashPassword(randomBytes(24).toString('hex'))
  return dummyHash
}

/** A short fingerprint of a stored password hash (never the hash itself) — kept on a pending
 *  second-factor sign-in so a password change since the password step ends it. Undefined for an
 *  account without a password (an identity-provider sign-in). */
export function passwordFingerprint(stored: unknown): string | undefined {
  if (typeof stored !== 'string' || !stored) return undefined
  return createHash('sha256').update(`pending-pw:${stored}`).digest('hex').slice(0, 32)
}
