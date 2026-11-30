/**
 * Enrol mode: a machine the Hub builds (an AWS box) starts its agent without a token. The Hub
 * sends the token once, with a one-time code whose sha256 the machine was given at build time.
 * This file holds the pure parts: the code check, the body check and the file writes. The HTTP
 * side lives in server.ts.
 *
 * Writes go to a temp file and are renamed into place; the `enrolled` marker is written last, so
 * a crash half way leaves the agent in enrol mode and the Hub can send again.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import nodeFs from 'node:fs'
import path from 'node:path'
import {
  ConfigError,
  MIN_TOKEN_LENGTH,
  parseCaBundle,
  parseRegistryAuth,
  strongEnough
} from './config.js'

export type EnrolBody = {
  code: string
  token: string
  files?: { registry_auth?: string; ca_bundle?: string }
}

export type EnrolTargets = { stateDir: string; registryAuthFile: string; caBundleFile: string }

export type EnrolFs = {
  mkdir(dir: string): void
  writeFile(file: string, data: string, mode: number): void
  rename(from: string, to: string): void
  exists(file: string): boolean
}

export const realEnrolFs: EnrolFs = {
  mkdir: (dir) => nodeFs.mkdirSync(dir, { recursive: true, mode: 0o700 }),
  writeFile: (file, data, mode) => nodeFs.writeFileSync(file, data, { mode }),
  rename: (from, to) => nodeFs.renameSync(from, to),
  exists: (file) => nodeFs.existsSync(file)
}

/** A refusal with the HTTP status it answers with and a stable code. Never carries a value. */
export class EnrolError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(code)
  }
}

export const ENROLLED_MARKER = 'enrolled'

/** sha256 of the code against the stored hash, fixed length and timing-safe. */
export function checkEnrolCode(code: string, hash: string): boolean {
  const given = createHash('sha256').update(code, 'utf8').digest()
  const want = Buffer.from(hash, 'hex')
  return want.length === given.length && timingSafeEqual(given, want)
}

/**
 * Shape and content checks on a body whose code already passed. Returns what to write; throws
 * EnrolError 400 (BAD_BODY, TOKEN_WEAK, CA_BUNDLE_BAD, REGISTRY_AUTH_BAD) before anything is written.
 */
export function validateEnrolment(body: EnrolBody): {
  token: string
  registryAuth: string | null
  caBundle: string | null
} {
  const files = body.files ?? {}
  if (
    typeof body.token !== 'string' ||
    (body.files !== undefined && typeof body.files !== 'object')
  )
    throw new EnrolError(400, 'BAD_BODY')
  if (
    !/^\S+$/.test(body.token) ||
    body.token.length < MIN_TOKEN_LENGTH ||
    !strongEnough(body.token)
  )
    throw new EnrolError(400, 'TOKEN_WEAK')
  let registryAuth: string | null = null
  let caBundle: string | null = null
  try {
    if (files.registry_auth !== undefined) {
      if (typeof files.registry_auth !== 'string') throw new ConfigError('REGISTRY_AUTH_BAD')
      let parsed: unknown
      try {
        parsed = JSON.parse(files.registry_auth)
      } catch {
        throw new ConfigError('REGISTRY_AUTH_BAD')
      }
      parseRegistryAuth(parsed)
      registryAuth = files.registry_auth
    }
    if (files.ca_bundle !== undefined) caBundle = parseCaBundle(files.ca_bundle).pem
  } catch (err) {
    if (err instanceof ConfigError) throw new EnrolError(400, err.code)
    throw err
  }
  return { token: body.token.trim(), registryAuth, caBundle }
}

function put(fs: EnrolFs, file: string, data: string, mode: number): void {
  const tmp = `${file}.tmp`
  fs.mkdir(path.dirname(file))
  fs.writeFile(tmp, data, mode)
  fs.rename(tmp, file)
}

/** Writes the token, the optional files and, last, the marker. The body is already validated. */
export function writeEnrolment(
  targets: EnrolTargets,
  body: EnrolBody,
  fs: EnrolFs = realEnrolFs
): void {
  const v = validateEnrolment(body)
  if (fs.exists(path.join(targets.stateDir, ENROLLED_MARKER)))
    throw new EnrolError(409, 'ALREADY_ENROLLED')
  if (v.registryAuth !== null) put(fs, targets.registryAuthFile, v.registryAuth, 0o600)
  if (v.caBundle !== null) put(fs, targets.caBundleFile, v.caBundle, 0o644)
  put(fs, path.join(targets.stateDir, 'token'), v.token, 0o600)
  put(fs, path.join(targets.stateDir, ENROLLED_MARKER), '', 0o600)
}
