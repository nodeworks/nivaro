import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkRdsCaPem,
  isRdsHost,
  RDS_CA_MAX_BYTES,
  RDS_PG_FAMILY,
  rdsCaBootWarning,
  rdsCaBundle,
  rdsCaReady,
  rdsTlsParameterGroup
} from '../../../services/hub/db/rds-ca.js'
import { TEST_RDS_CA } from '../../fixtures/rds-ca.js'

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
  })
})

describe('rdsTlsParameterGroup', () => {
  it('turns rds.force_ssl on for the pinned Postgres family', () => {
    expect(rdsTlsParameterGroup('us-east-1', 'nvr-east-db-tls')).toEqual({
      region: 'us-east-1',
      name: 'nvr-east-db-tls',
      family: RDS_PG_FAMILY,
      description: 'Nivaro Hub: TLS connections only',
      parameters: [{ name: 'rds.force_ssl', value: '1', apply_method: 'immediate' }]
    })
  })
})
