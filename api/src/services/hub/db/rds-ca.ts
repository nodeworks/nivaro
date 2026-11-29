// Hub AWS deploy locations: AWS's RDS certificate bundle, so the Hub checks the certificate of
// every RDS server it connects to (the master login travels over that connection, and RDS
// endpoints are public: "require" alone would hand it to anyone in the middle).
//
// The setting is HUB_RDS_CA_FILE = the path of the bundle PEM (AWS publishes it as
// global-bundle.pem). The process-wide _FILE convention (env-files.ts) reads that file into
// HUB_RDS_CA before config loads; HUB_RDS_CA may also hold the PEM text, or a path, itself. The
// bundle is public (not a secret) but it decides whom the Hub trusts, so it is checked once:
// CERTIFICATE blocks only, no private key, at most 512 KB, every certificate parses. A bad one
// counts as unset, with one boot warning — never a boot refusal.
//
// Which connections use it is decided by the server's HOST, not a stored flag: an RDS endpoint
// (*.rds.amazonaws.com) can only ever present an RDS certificate, a row copied anywhere keeps its
// host, and no schema change is needed. See connection.ts knexConfigFor.
//
// Leaf module (fs + crypto only): connection.ts and the planners import it.
import { X509Certificate } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

export const RDS_CA_MAX_BYTES = 512 * 1024
export const RDS_CA_MISSING_MESSAGE =
  "Set HUB_RDS_CA_FILE to AWS's RDS certificate bundle before using RDS on an AWS location."

export type RdsCaCheck = { ok: true; pem: string; count: number } | { ok: false; problem: string }

const BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g
const BASE64_BODY = /^[A-Za-z0-9+/=\s]+$/

/** A PEM bundle of CERTIFICATE blocks only, each one a certificate Node can read. */
export function checkRdsCaPem(text: string): RdsCaCheck {
  if (Buffer.byteLength(text, 'utf8') > RDS_CA_MAX_BYTES)
    return { ok: false, problem: 'the bundle is larger than 512 KB' }
  if (/PRIVATE KEY/.test(text)) return { ok: false, problem: 'the file holds a private key' }
  const blocks: string[] = []
  for (const m of text.matchAll(BLOCK)) {
    if (m[1] !== 'CERTIFICATE')
      return { ok: false, problem: `the file holds a ${m[1].toLowerCase()} block` }
    if (!BASE64_BODY.test(m[2])) return { ok: false, problem: 'a certificate block is damaged' }
    try {
      new X509Certificate(m[0])
    } catch {
      return { ok: false, problem: 'a certificate in the bundle cannot be read' }
    }
    blocks.push(m[0])
  }
  if (!blocks.length) return { ok: false, problem: 'the file holds no certificate' }
  if (text.replace(BLOCK, '').trim())
    return { ok: false, problem: 'the file holds text outside its certificates' }
  return { ok: true, pem: blocks.join('\n'), count: blocks.length }
}

function readBundle(path: string): RdsCaCheck {
  try {
    if (statSync(path).size > RDS_CA_MAX_BYTES)
      return { ok: false, problem: 'the bundle is larger than 512 KB' }
    return checkRdsCaPem(readFileSync(path, 'utf8'))
  } catch {
    return { ok: false, problem: `${path} cannot be read` }
  }
}

/** null = not set at all. */
function load(env: NodeJS.ProcessEnv): RdsCaCheck | null {
  const inline = env.HUB_RDS_CA?.trim()
  if (inline) return inline.startsWith('-----BEGIN') ? checkRdsCaPem(inline) : readBundle(inline)
  const path = env.HUB_RDS_CA_FILE?.trim()
  return path ? readBundle(path) : null
}

// One read per distinct setting (the process environment never changes on a running Hub; the
// tests change it, and a changed value is read again). Not per tenant: it is the process's own
// trust setting, the same for every app.
let cached: { key: string; result: RdsCaCheck | null } | null = null

function current(env: NodeJS.ProcessEnv = process.env): RdsCaCheck | null {
  const key = `${env.HUB_RDS_CA ?? ''}\u0000${env.HUB_RDS_CA_FILE ?? ''}`
  if (cached?.key !== key) cached = { key, result: load(env) }
  return cached.result
}

/** The checked bundle PEM, or null when HUB_RDS_CA_FILE is unset or not usable. */
export function rdsCaBundle(): string | null {
  const r = current()
  return r?.ok ? r.pem : null
}

/** True when the Hub can check RDS certificates (the plans refuse RDS otherwise). */
export function rdsCaReady(): boolean {
  return rdsCaBundle() !== null
}

/** One boot line when the setting is present but not usable; null otherwise. */
export function rdsCaBootWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = current(env)
  if (!r || r.ok) return null
  return `HUB_RDS_CA_FILE is not used: ${r.problem}. RDS on AWS deploy locations is refused until it names AWS's RDS certificate bundle.`
}

/** An RDS endpoint: <id>.<hash>.<region>.rds.amazonaws.com (or .com.cn in the China regions). */
export function isRdsHost(host: string): boolean {
  return /\.rds\.amazonaws\.com(\.cn)?$/i.test(host.trim().replace(/\.$/, ''))
}

// Server-side TLS: every RDS the Hub makes for a location runs this Postgres major with
// rds.force_ssl = 1, so no client (the Hub, an app, anyone the security group lets in) can sign in
// without TLS. The family must match the instance's major version, so the instance pins it too.
export const RDS_PG_MAJOR = '17'
export const RDS_PG_FAMILY = `postgres${RDS_PG_MAJOR}`

/** The fields of the `aws.rds_parameter_group` that turns rds.force_ssl on. */
export function rdsTlsParameterGroup(region: string, name: string): Record<string, unknown> {
  return {
    region,
    name,
    family: RDS_PG_FAMILY,
    description: 'Nivaro Hub: TLS connections only',
    // rds.force_ssl is dynamic on Postgres: it applies without a reboot.
    parameters: [{ name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }]
  }
}
