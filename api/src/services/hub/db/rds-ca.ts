// Hub AWS deploy locations: AWS's RDS certificate bundle, so the Hub checks the certificate of
// every RDS server it connects to (the master login travels over that connection, and RDS
// endpoints are public: "require" alone would hand it to anyone in the middle).
//
// The setting is HUB_RDS_CA_FILE = the path of the bundle PEM (AWS publishes it as
// global-bundle.pem); HUB_RDS_CA may hold the PEM text, or a path, instead (it wins). The
// bundle is public (not a secret) but it decides whom the Hub trusts, so it is checked once:
// CERTIFICATE blocks only, no private key, at most 512 KB, every certificate parses. A bad one
// counts as unset, with one boot warning — never a boot refusal.
//
// Which connections use it: a server row that ASKS for verification (verify-ca / verify-full) on
// an RDS endpoint (*.rds.amazonaws.com, never an RDS Proxy endpoint, whose certificate comes from
// ACM). The host carries it, so a row copied anywhere keeps it and no schema change is needed;
// `require` / unset rows are untouched. The Hub's own connections (connection.ts knexConfigFor)
// and the app stacks the Hub deploys (stackRdsCa → the DB_SSL_CA stack secret) both get it.
//
// HUB_RDS_CA_FILE is read here, not by the process-wide _FILE loader (env-files.ts skips it): an
// unreadable file is a warning, never a stopped boot.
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

const RDS_SUFFIX = /\.rds\.amazonaws\.com(\.cn)?$/i

/**
 * An RDS endpoint: <id>.<hash>.<region>.rds.amazonaws.com (or .com.cn in the China regions). An
 * RDS Proxy endpoint (<name>.proxy-<hash>.<region>.rds.amazonaws.com) is not: its certificate is
 * an ACM one, which the RDS bundle does not hold.
 */
export function isRdsHost(host: string): boolean {
  const h = host.trim().replace(/\.$/, '')
  if (!RDS_SUFFIX.test(h)) return false
  // The first label is the instance's own name, which may itself start with proxy-.
  return !h
    .split('.')
    .slice(1)
    .some((label) => /^proxy-/i.test(label))
}

/** The region an RDS endpoint names (the label before `rds`), or null. */
export function rdsRegionOf(host: string): string | null {
  const labels = host.trim().replace(/\.$/, '').toLowerCase().split('.')
  const at = labels.lastIndexOf('rds')
  return at > 0 ? labels[at - 1] : null
}

/** What an app stack may carry as one secret (the Hub agent's MAX_SECRET_BYTES). */
export const STACK_CA_MAX_BYTES = 65536

/**
 * The CA an app stack gets for an RDS endpoint: the whole bundle when it fits one stack secret,
 * else the certificates naming the endpoint's region (AWS's global bundle is larger than a
 * secret; every current RDS CA names its region). `missing` = no usable bundle; `too_large` =
 * nothing for that region fits (point HUB_RDS_CA_FILE at the region's own bundle).
 */
export function stackRdsCa(
  host: string
): { ok: true; pem: string } | { ok: false; why: 'missing' | 'too_large' } {
  const pem = rdsCaBundle()
  if (!pem) return { ok: false, why: 'missing' }
  if (Buffer.byteLength(pem, 'utf8') <= STACK_CA_MAX_BYTES) return { ok: true, pem }
  const region = rdsRegionOf(host)
  const mine = region
    ? [...pem.matchAll(BLOCK)]
        .map((m) => m[0])
        .filter((b) => {
          try {
            return new X509Certificate(b).subject.toLowerCase().includes(region)
          } catch {
            return false
          }
        })
    : []
  const out = mine.join('\n')
  return mine.length && Buffer.byteLength(out, 'utf8') <= STACK_CA_MAX_BYTES
    ? { ok: true, pem: out }
    : { ok: false, why: 'too_large' }
}

// Server-side TLS: every RDS the Hub makes for a location runs this Postgres major with TLS forced
// by its parameter group, so no client (the Hub, an app, anyone the security group lets in) can
// sign in without TLS. The family is the engine plus the major the instance pins (the instance's
// `engine_version` = that major; the adapter matches it against the running 17.x).
export const RDS_PG_MAJOR = '17'
export const RDS_PG_FAMILY = rdsFamily('postgres', RDS_PG_MAJOR)

/** An RDS parameter group family: the engine and its major (postgres17, mysql8.0, mariadb10.11). */
export function rdsFamily(engine: 'postgres' | 'mysql' | 'mariadb', major: string): string {
  return `${engine}${major}`
}

/** The fields of the `aws.rds_parameter_group` that refuses plain connections for that engine. */
export function rdsTlsParameterGroup(o: {
  region: string
  name: string
  engine: 'postgres' | 'mysql' | 'mariadb'
  major: string
}): Record<string, unknown> {
  // Both are dynamic: they apply without a reboot.
  const param =
    o.engine === 'postgres'
      ? { name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }
      : { name: 'require_secure_transport', value: '1', apply_method: 'immediate' }
  return {
    region: o.region,
    name: o.name,
    family: rdsFamily(o.engine, o.major),
    description: 'Nivaro Hub: TLS connections only',
    parameters: [param]
  }
}
