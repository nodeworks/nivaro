import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkRdsCaPem,
  isRdsHost,
  RDS_CA_MAX_BYTES,
  RDS_PG_FAMILY,
  RDS_PG_MAJOR,
  rdsCaBootWarning,
  rdsCaBundle,
  rdsCaReady,
  rdsTlsParameterGroup,
  STACK_CA_MAX_BYTES,
  stackRdsCa
} from '../../../services/hub/db/rds-ca.js'
import { TEST_RDS_CA, TEST_RDS_CA_EU_WEST_1, TEST_RDS_CA_US_EAST_1 } from '../../fixtures/rds-ca.js'

const KEY =
  '-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----'
const saved = { ca: process.env.HUB_RDS_CA, file: process.env.HUB_RDS_CA_FILE }

afterEach(() => {
  for (const [k, v] of [
    ['HUB_RDS_CA', saved.ca],
    ['HUB_RDS_CA_FILE', saved.file]
  ] as const)
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
})

const tmpFile = (text: string) => {
  const p = join(mkdtempSync(join(tmpdir(), 'rdsca-')), 'bundle.pem')
  writeFileSync(p, text)
  return p
}

describe('checkRdsCaPem', () => {
  it('takes one or more certificate blocks', () => {
    expect(checkRdsCaPem(TEST_RDS_CA)).toMatchObject({ ok: true, count: 1 })
    expect(checkRdsCaPem(`${TEST_RDS_CA}\n\n${TEST_RDS_CA}\n`)).toMatchObject({
      ok: true,
      count: 2
    })
  })

  it('refuses a private key, another block, stray text, a broken certificate and nothing', () => {
    expect(checkRdsCaPem(`${TEST_RDS_CA}\n${KEY}`).ok).toBe(false)
    expect(checkRdsCaPem(KEY).ok).toBe(false)
    expect(
      checkRdsCaPem('-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQ==\n-----END PUBLIC KEY-----').ok
    ).toBe(false)
    expect(checkRdsCaPem(`hello\n${TEST_RDS_CA}`).ok).toBe(false)
    expect(checkRdsCaPem('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----').ok).toBe(
      false
    )
    expect(checkRdsCaPem('').ok).toBe(false)
  })

  it('refuses a bundle over 512 KB', () => {
    const big = `${TEST_RDS_CA}\n`.repeat(Math.ceil(RDS_CA_MAX_BYTES / TEST_RDS_CA.length) + 1)
    const r = checkRdsCaPem(big)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/512 KB/)
  })
})

describe('rdsCaBundle (HUB_RDS_CA / HUB_RDS_CA_FILE)', () => {
  it('is unset when neither is set', () => {
    delete process.env.HUB_RDS_CA
    delete process.env.HUB_RDS_CA_FILE
    expect(rdsCaBundle()).toBeNull()
    expect(rdsCaReady()).toBe(false)
    expect(rdsCaBootWarning()).toBeNull()
  })

  it('reads the PEM text the _FILE convention put in HUB_RDS_CA', () => {
    delete process.env.HUB_RDS_CA_FILE
    process.env.HUB_RDS_CA = TEST_RDS_CA
    expect(rdsCaBundle()).toBe(TEST_RDS_CA)
    expect(rdsCaReady()).toBe(true)
    expect(rdsCaBootWarning()).toBeNull()
  })

  it('reads a path in HUB_RDS_CA_FILE when nothing filled HUB_RDS_CA', () => {
    delete process.env.HUB_RDS_CA
    process.env.HUB_RDS_CA_FILE = tmpFile(`${TEST_RDS_CA}\n`)
    expect(rdsCaBundle()).toBe(TEST_RDS_CA)
  })

  it('a bad file counts as unset, with a boot warning naming the setting', () => {
    delete process.env.HUB_RDS_CA
    process.env.HUB_RDS_CA_FILE = tmpFile(`${TEST_RDS_CA}\n${KEY}\n`)
    expect(rdsCaBundle()).toBeNull()
    expect(rdsCaReady()).toBe(false)
    expect(rdsCaBootWarning()).toMatch(/HUB_RDS_CA_FILE/)
    // The key never reaches the warning.
    expect(rdsCaBootWarning()).not.toContain('MIGHAgEA')
    process.env.HUB_RDS_CA_FILE = '/nonexistent/rds-bundle.pem'
    expect(rdsCaBundle()).toBeNull()
    expect(rdsCaBootWarning()).toMatch(/cannot be read/)
    delete process.env.HUB_RDS_CA_FILE
    process.env.HUB_RDS_CA = 'not a certificate'
    expect(rdsCaBundle()).toBeNull()
  })
})

describe('isRdsHost', () => {
  it('knows RDS endpoints and nothing else', () => {
    expect(isRdsHost('nvr-east-db.abc123.us-east-1.rds.amazonaws.com')).toBe(true)
    expect(isRdsHost('NVR.abc.cn-north-1.rds.amazonaws.com.cn')).toBe(true)
    expect(isRdsHost('db.abc.us-east-1.rds.amazonaws.com.')).toBe(true)
    expect(isRdsHost('rds.amazonaws.com.evil.example')).toBe(false)
    expect(isRdsHost('evilrds.amazonaws.com')).toBe(false)
    expect(isRdsHost('db.example.com')).toBe(false)
    expect(isRdsHost('10.0.0.5')).toBe(false)
    // An RDS Proxy endpoint's certificate is an ACM one, not in the RDS bundle.
    expect(isRdsHost('app-proxy.proxy-abc123.us-east-1.rds.amazonaws.com')).toBe(false)
    // An instance may itself be named proxy-…: that is a real RDS endpoint.
    expect(isRdsHost('proxy-db.abc123.us-east-1.rds.amazonaws.com')).toBe(true)
  })
})

describe('stackRdsCa (what an app stack carries as DB_SSL_CA)', () => {
  const HOST = 'nvr-east-db.abc123.us-east-1.rds.amazonaws.com'

  it('is the whole bundle when it fits one stack secret', () => {
    process.env.HUB_RDS_CA = TEST_RDS_CA
    expect(stackRdsCa(HOST)).toEqual({ ok: true, pem: TEST_RDS_CA })
  })

  it("is the endpoint region's certificates when the bundle is larger than a secret", () => {
    const filler = Array(Math.ceil(STACK_CA_MAX_BYTES / TEST_RDS_CA_EU_WEST_1.length) + 1).fill(
      TEST_RDS_CA_EU_WEST_1
    )
    process.env.HUB_RDS_CA = [...filler, TEST_RDS_CA_US_EAST_1].join('\n')
    expect(rdsCaBundle()).not.toBeNull()
    expect(stackRdsCa(HOST)).toEqual({ ok: true, pem: TEST_RDS_CA_US_EAST_1 })
    // No certificate for the region: refused, never the whole (oversized) bundle.
    expect(stackRdsCa('db.abc.ap-south-2.rds.amazonaws.com')).toEqual({
      ok: false,
      why: 'too_large'
    })
  })

  it('is missing without a bundle', () => {
    delete process.env.HUB_RDS_CA
    delete process.env.HUB_RDS_CA_FILE
    expect(stackRdsCa(HOST)).toEqual({ ok: false, why: 'missing' })
  })
})

describe('rdsTlsParameterGroup', () => {
  it('turns rds.force_ssl on for the pinned Postgres family', () => {
    expect(
      rdsTlsParameterGroup({
        region: 'us-east-1',
        name: 'nvr-east-db-tls',
        engine: 'postgres',
        major: RDS_PG_MAJOR
      })
    ).toEqual({
      region: 'us-east-1',
      name: 'nvr-east-db-tls',
      family: RDS_PG_FAMILY,
      description: 'Nivaro Hub: TLS connections only',
      parameters: [{ name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }]
    })
    expect(RDS_PG_FAMILY).toBe(`postgres${RDS_PG_MAJOR}`)
  })

  it('derives the family from engine + major, with that engine’s TLS switch', () => {
    const my = rdsTlsParameterGroup({ region: 'r', name: 'n', engine: 'mysql', major: '8.0' })
    expect(my.family).toBe('mysql8.0')
    expect(my.parameters).toEqual([
      { name: 'require_secure_transport', value: '1', apply_method: 'immediate' }
    ])
    expect(
      rdsTlsParameterGroup({ region: 'r', name: 'n', engine: 'mariadb', major: '10.11' }).family
    ).toBe('mariadb10.11')
  })
})
