import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseDbUrl } from '../../../db/connection-url.js'
import {
  connectionFromInput,
  connectionUrl,
  DEFAULT_PORTS,
  type HubDbConnection,
  type HubDbEngine,
  knexConfigFor,
  PROVISION_ENGINES,
  scrubDbError,
  stackCaFor
} from '../../../services/hub/db/connection.js'
import {
  defaultDatabaseName,
  defaultLoginName,
  generateHexSecret,
  generatePassword,
  isDbIdentifier,
  isReservedDbName,
  maxLoginLength,
  mysqlGrantDb
} from '../../../services/hub/db/names.js'
import { TEST_RDS_CA } from '../../fixtures/rds-ca.js'

const CLIENT: Record<HubDbEngine, string> = {
  mssql: 'mssql',
  pg: 'pg',
  mysql2: 'mysql2',
  mariadb: 'mariadb'
}

const make = (engine: HubDbEngine, over: Partial<HubDbConnection> = {}): HubDbConnection => ({
  engine,
  host: 'db.example.com',
  port: DEFAULT_PORTS[engine] + 1,
  database: 'nivaro_app_prod',
  user: 'app_prod',
  password: 'p@ss/w#rd%25&?=:',
  ssl_mode: 'verify-full',
  trust_server_cert: false,
  ...over
})

describe('connectionUrl round trip', () => {
  for (const engine of PROVISION_ENGINES) {
    it(`${engine}: parseDbUrl returns the same parts`, () => {
      const c = make(engine)
      const p = parseDbUrl(connectionUrl(c))
      expect(p).toMatchObject({
        client: CLIENT[engine],
        host: c.host,
        port: c.port,
        user: c.user,
        password: c.password,
        database: c.database,
        sslMode: 'verify-full'
      })
    })
  }

  it('keeps other ssl modes and a trusted certificate', () => {
    expect(parseDbUrl(connectionUrl(make('pg', { ssl_mode: 'require' }))).sslMode).toBe('require')
    expect(parseDbUrl(connectionUrl(make('mysql2', { ssl_mode: 'disable' }))).sslMode).toBe(
      'disable'
    )
    const ms = parseDbUrl(
      connectionUrl(make('mssql', { ssl_mode: 'require', trust_server_cert: true }))
    )
    expect(ms.sslMode).toBe('require')
    expect(ms.trustServerCertificate).toBe(true)
    expect(parseDbUrl(connectionUrl(make('mssql', { ssl_mode: 'disable' }))).sslMode).toBe(
      'disable'
    )
  })

  it('omits the port and ssl when null', () => {
    const url = connectionUrl(make('pg', { port: null, ssl_mode: null }))
    expect(url).not.toContain('?')
    expect(parseDbUrl(url).port).toBeUndefined()
  })

  it('round trips through connectionFromInput', () => {
    const c = make('pg')
    const r = connectionFromInput({ url: connectionUrl(c) })
    expect(r).toEqual({ ok: true, conn: { ...c, trust_server_cert: false } })
  })
})

describe('connectionFromInput', () => {
  const parts = {
    engine: 'mariadb',
    host: 'h.example.com',
    database: 'd',
    user: 'u',
    password: 'pw'
  }
  it('accepts parts', () => {
    const r = connectionFromInput(parts)
    expect(r.ok && r.conn).toMatchObject({ engine: 'mariadb', port: null, ssl_mode: null })
  })
  it('refuses sqlite and unknown schemes', () => {
    for (const url of ['sqlite:///tmp/x.db', 'sqlite:x.db', 'oracle://u:p@h/d', 'nonsense']) {
      const r = connectionFromInput({ url })
      expect(r).toMatchObject({ ok: false, code: 'BAD_CONNECTION' })
    }
    expect(connectionFromInput({ ...parts, engine: 'sqlite' })).toMatchObject({ ok: false })
  })
  it('refuses bad parts', () => {
    for (const bad of [
      null,
      [],
      'x',
      { ...parts, host: '' },
      { ...parts, host: 'a b' },
      { ...parts, host: 'h\u0000' },
      // P3-32: an IPv6 zone id passes isIP but no URL can carry it.
      { ...parts, host: 'fe80::1%eth0' },
      { ...parts, host: '[fe80::1%25eth0]' },
      { ...parts, port: 70000 },
      { ...parts, port: 1.5 },
      { ...parts, ssl_mode: 'sometimes' },
      { ...parts, password: undefined },
      { ...parts, user: 'x'.repeat(500) },
      { ...parts, trust_server_cert: 'yes' }
    ]) {
      expect(connectionFromInput(bad)).toMatchObject({ ok: false, code: 'BAD_CONNECTION' })
    }
  })
  it('never repeats the password in a message', () => {
    const r = connectionFromInput({ url: 'postgres://u:Secr3t@@@h:notaport/db' })
    expect(JSON.stringify(r)).not.toContain('Secr3t')
  })
})

describe('knexConfigFor', () => {
  it('uses one pooled connection and bounded timeouts per engine', () => {
    const ms = knexConfigFor({ ...make('mssql'), database: null }) as any
    expect(ms.client).toBe('mssql')
    expect(ms.pool).toEqual({ min: 0, max: 1 })
    expect(ms.acquireConnectionTimeout).toBe(10_000)
    expect(ms.connection.options.requestTimeout).toBe(120_000)
    expect(ms.connection.database).toBeUndefined()
    const pg = knexConfigFor({ ...make('pg'), database: null }) as any
    expect(pg.connection.statement_timeout).toBe(120_000)
    expect(pg.connection.database).toBe('postgres')
    const my = knexConfigFor(make('mysql2')) as any
    expect(my.client).toBe('mysql2')
    expect(my.pool.max).toBe(1)
    const ma = knexConfigFor(make('mariadb')) as any
    expect(ma.client).toBe('mysql2')
  })
  it('default port when null, tls from ssl_mode', () => {
    const pg = knexConfigFor(make('pg', { port: null, ssl_mode: 'disable' })) as any
    expect(pg.connection.port).toBe(5432)
    expect(pg.connection.ssl).toBe(false)
    const ms = knexConfigFor(make('mssql', { ssl_mode: null, trust_server_cert: true })) as any
    expect(ms.connection.options).toMatchObject({ encrypt: true, trustServerCertificate: true })
  })
})

describe('an RDS endpoint is checked against AWS RDS certificate bundle (HUB_RDS_CA)', () => {
  const RDS = 'nvr-east-db.abc123.us-east-1.rds.amazonaws.com'
  const saved = process.env.HUB_RDS_CA
  beforeEach(() => {
    process.env.HUB_RDS_CA = TEST_RDS_CA
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.HUB_RDS_CA
    else process.env.HUB_RDS_CA = saved
  })

  it('pg: verify-full with the bundle as the only CA and the endpoint as the name', () => {
    const pg = knexConfigFor(make('pg', { host: RDS, ssl_mode: 'verify-full' })) as any
    expect(pg.connection.ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: TEST_RDS_CA,
      servername: RDS
    })
  })

  it('mysql and SQL Server carry the bundle too', () => {
    const my = knexConfigFor(make('mysql2', { host: RDS, ssl_mode: 'verify-full' })) as any
    expect(my.connection.ssl).toMatchObject({
      rejectUnauthorized: true,
      ca: TEST_RDS_CA,
      verifyIdentity: true
    })
    const ms = knexConfigFor(make('mssql', { host: RDS, ssl_mode: 'verify-full' })) as any
    expect(ms.connection.options).toMatchObject({
      encrypt: true,
      trustServerCertificate: false,
      cryptoCredentialsDetails: { ca: TEST_RDS_CA }
    })
  })

  it('require, unset, disable and trusted rows are exactly as before while the bundle is set', () => {
    process.env.HUB_RDS_CA = TEST_RDS_CA
    const req = knexConfigFor(make('pg', { host: RDS, ssl_mode: 'require' })) as any
    expect(req.connection.ssl).toEqual({ rejectUnauthorized: false })
    expect((knexConfigFor(make('pg', { host: RDS, ssl_mode: null })) as any).connection.ssl).toBe(
      false
    )
    expect(
      (knexConfigFor(make('pg', { host: RDS, ssl_mode: 'disable' })) as any).connection.ssl
    ).toBe(false)
    // A trusted SQL Server row that only asks for require stays trusted.
    const msReq = knexConfigFor(
      make('mssql', { host: RDS, ssl_mode: 'require', trust_server_cert: true })
    ) as any
    expect(msReq.connection.options.trustServerCertificate).toBe(true)
    expect(msReq.connection.options.cryptoCredentialsDetails).toBeUndefined()
    // verify-ca asks for verification too: the bundle, any host name.
    const ca = knexConfigFor(make('pg', { host: RDS, ssl_mode: 'verify-ca' })) as any
    expect(ca.connection.ssl).toMatchObject({ rejectUnauthorized: true, ca: TEST_RDS_CA })
  })

  it('a SQL Server verify row is verified even with trust_server_cert on the row', () => {
    for (const ssl_mode of ['verify-ca', 'verify-full'] as const) {
      const rds = knexConfigFor(
        make('mssql', { host: RDS, ssl_mode, trust_server_cert: true })
      ) as any
      expect(rds.connection.options).toMatchObject({
        encrypt: true,
        trustServerCertificate: false,
        cryptoCredentialsDetails: { ca: TEST_RDS_CA }
      })
      const other = knexConfigFor(make('mssql', { ssl_mode, trust_server_cert: true })) as any
      expect(other.connection.options).toMatchObject({
        encrypt: true,
        trustServerCertificate: false
      })
    }
    // trust_server_cert still means trust on an unset row.
    const unset = knexConfigFor(make('mssql', { ssl_mode: null, trust_server_cert: true })) as any
    expect(unset.connection.options.trustServerCertificate).toBe(true)
  })

  it('an RDS Proxy endpoint never gets the bundle', () => {
    const proxy = 'app.proxy-abc123.us-east-1.rds.amazonaws.com'
    const pg = knexConfigFor(make('pg', { host: proxy, ssl_mode: 'verify-full' })) as any
    expect(pg.connection.ssl.ca).toBeUndefined()
    expect(stackCaFor({ host: proxy, ssl_mode: 'verify-full' })).toBeNull()
  })

  it('without the bundle, verify-full on an RDS endpoint still verifies (fails closed)', () => {
    delete process.env.HUB_RDS_CA
    const pg = knexConfigFor(make('pg', { host: RDS, ssl_mode: 'verify-full' })) as any
    expect(pg.connection.ssl.rejectUnauthorized).toBe(true)
    expect(pg.connection.ssl.ca).toBeUndefined()
  })

  it('another host never gets the bundle', () => {
    const pg = knexConfigFor(make('pg', { ssl_mode: 'verify-full' })) as any
    expect(pg.connection.ssl.ca).toBeUndefined()
    const req = knexConfigFor(make('pg', { ssl_mode: 'require' })) as any
    expect(req.connection.ssl).toEqual({ rejectUnauthorized: false })
  })

  it("the app's DB_URL keeps verify-full; the stack carries the bundle", () => {
    for (const engine of ['pg', 'mysql2'] as const)
      expect(
        parseDbUrl(connectionUrl(make(engine, { host: RDS, ssl_mode: 'verify-full' }))).sslMode
      ).toBe('verify-full')
    expect(stackCaFor({ host: RDS, ssl_mode: 'verify-full' })).toEqual({ ca: TEST_RDS_CA })
    // Not needed for a require row or another host; refused without a bundle.
    expect(stackCaFor({ host: RDS, ssl_mode: 'require' })).toBeNull()
    expect(stackCaFor({ host: 'db.example.com', ssl_mode: 'verify-full' })).toBeNull()
    delete process.env.HUB_RDS_CA
    expect(stackCaFor({ host: RDS, ssl_mode: 'verify-full' })).toEqual({
      problem: 'RDS_CA_MISSING'
    })
  })

  it('a SQL Server verify row is never told to trust the certificate', () => {
    for (const trust_server_cert of [false, true]) {
      const ms = parseDbUrl(
        connectionUrl(make('mssql', { host: RDS, ssl_mode: 'verify-full', trust_server_cert }))
      )
      expect(ms.trustServerCertificate).toBe(false)
      expect(ms.sslMode).toBe('verify-full')
    }
    const req = parseDbUrl(connectionUrl(make('mssql', { ssl_mode: 'require' })))
    expect(req.trustServerCertificate).toBe(true)
  })
})

describe('scrubDbError', () => {
  it('removes secrets and connection string users', () => {
    const out = scrubDbError(new Error('connect postgres://u:Secr3t@h/db failed Secr3t'), [
      'Secr3t'
    ])
    expect(out).not.toContain('Secr3t')
    expect(out).not.toContain('u:')
  })
  it('handles encoded secrets, null secrets, jdbc and long text', () => {
    const pw = 'a@b/c#d'
    const out = scrubDbError(
      `bad ${encodeURIComponent(pw)} and ${pw} Password=hunter2;x=1 ${'z'.repeat(1000)}`,
      [pw, null, undefined, '']
    )
    expect(out).not.toContain(pw)
    expect(out).not.toContain(encodeURIComponent(pw))
    expect(out).not.toContain('hunter2')
    expect(out.length).toBeLessThanOrEqual(300)
  })
  it('copes with non-errors', () => {
    expect(scrubDbError({ a: 1 }, [])).toContain('a')
    expect(scrubDbError(undefined, [])).toBeTypeOf('string')
  })
})

describe('names', () => {
  it('database and login names', () => {
    expect(defaultDatabaseName('my-app', 'staging')).toBe('nivaro_my_app_staging')
    expect(defaultLoginName('my-app', 'staging', 'pg')).toBe('my_app_staging')
  })
  it('mysql login for a 40-char app key fits 32 and is stable', () => {
    const key = 'a'.repeat(40)
    for (const e of ['mysql2', 'mariadb'] as const) {
      const a = defaultLoginName(key, 'production', e)
      expect(a.length).toBeLessThanOrEqual(32)
      expect(a).toBe(defaultLoginName(key, 'production', e))
      expect(isDbIdentifier(a)).toBe(true)
    }
    expect(defaultLoginName(key, 'production', 'mysql2')).not.toBe(
      defaultLoginName(key, 'staging', 'mysql2')
    )
  })
  it('long and odd keys still give valid identifiers', () => {
    for (const [a, e] of [
      ['x'.repeat(200), 'y'.repeat(200)],
      ['9lives', '1'],
      ["x'; drop", 'a"b'],
      ['日本語', '[x]'],
      ['', '']
    ]) {
      expect(isDbIdentifier(defaultDatabaseName(a, e))).toBe(true)
      for (const eng of PROVISION_ENGINES) {
        const l = defaultLoginName(a, e, eng)
        expect(isDbIdentifier(l)).toBe(true)
        if (eng.startsWith('m') && eng !== 'mssql') expect(l.length).toBeLessThanOrEqual(32)
      }
    }
  })
  it('isDbIdentifier refuses hostile values', () => {
    for (const v of [
      "x'; drop",
      'a;b',
      '[x]',
      '"x"',
      'x`y',
      'Abc',
      '1abc',
      'a',
      'ünï',
      'a b',
      'a-b',
      'x'.repeat(64),
      '',
      null,
      undefined,
      42,
      'ab\n',
      'ab\u0000'
    ])
      expect(isDbIdentifier(v)).toBe(false)
    expect(isDbIdentifier('x'.repeat(63))).toBe(true)
    expect(isDbIdentifier('nivaro_my_app_2')).toBe(true)
  })
  it('generates strong passwords and hex secrets', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 200; i++) {
      const p = generatePassword()
      expect(p).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[-_.~])[A-Za-z0-9._~-]{32}$/)
      seen.add(p)
    }
    expect(seen.size).toBe(200)
    expect(generateHexSecret()).toMatch(/^[0-9a-f]{64}$/)
    expect(generateHexSecret(8)).toMatch(/^[0-9a-f]{16}$/)
  })
})

describe('fix round 1', () => {
  const parts = { engine: 'pg', database: 'd', user: 'u', password: 'pw', ssl_mode: 'verify-full' }
  it('refuses URL syntax in a host, accepts names and IPs', () => {
    for (const host of [
      'realhost/x?sslmode=disable#',
      'evil@realhost',
      'h\\SQLEXPRESS',
      'a:b',
      'a b',
      '-x.com',
      `${'a'.repeat(64)}.com`,
      'a..b',
      '[::1',
      'h?x'
    ])
      expect(connectionFromInput({ ...parts, host })).toMatchObject({ ok: false })
    for (const host of [
      'db.example.com',
      'localhost',
      '10.0.0.5',
      '::1',
      '[2001:db8::1]',
      'db-1.example.com.'
    ])
      expect(connectionFromInput({ ...parts, host })).toMatchObject({ ok: true })
    const r = connectionFromInput({ ...parts, host: '[2001:db8::1]' })
    expect(r.ok && r.conn.host).toBe('2001:db8::1')
    const url = connectionUrl((r as any).conn)
    expect(parseDbUrl(url).host).toBe('2001:db8::1')
  })
  it('mssql with null ssl_mode keeps encrypt and trust', () => {
    const p = parseDbUrl(connectionUrl(make('mssql', { ssl_mode: null, trust_server_cert: true })))
    expect(p.trustServerCertificate).toBe(true)
    expect(p.sslMode).toBe('require')
    const q = parseDbUrl(connectionUrl(make('mssql', { ssl_mode: null, trust_server_cert: false })))
    expect(q.sslMode).toBe('verify-full')
  })
  it('scrub replaces secrets before structural masks', () => {
    const out = scrubDbError('login Password=Sec;r3t failed', ['Sec;r3t'])
    expect(out).not.toContain('r3t')
    const knexShaped = scrubDbError(
      new Error("insert into x values ('it''s;S3c') - Login 'it''s;S3c' failed"),
      ["it's;S3c"]
    )
    expect(knexShaped).not.toContain('S3c')
    const tedious = scrubDbError(new Error("Login failed for user 'app_prod'."), ['app_prod'])
    expect(tedious).not.toContain('app_prod')
    expect(scrubDbError(new Error('x {"a":"q\\"w"}'), ['q"w'])).not.toContain('q\\"w')
  })
  it('scrub falls back for empty AggregateError and masks JSON password keys', () => {
    const agg = new AggregateError([new Error('connect ECONNREFUSED 10.0.0.1:5432')], '')
    expect(scrubDbError(agg, [])).toContain('ECONNREFUSED')
    const coded = Object.assign(new AggregateError([], ''), { code: 'ETIMEDOUT' })
    expect(scrubDbError(coded, [])).toContain('ETIMEDOUT')
    const out = scrubDbError({ user: 'u', password: 'hunter2' }, [])
    expect(out).not.toContain('hunter2')
  })
  it('mysql afterCreate tolerates errno 1193 and sets lock_wait_timeout', () => {
    for (const engine of ['mysql2', 'mariadb'] as const) {
      const cfg = knexConfigFor(make(engine)) as any
      const seen: string[] = []
      const conn = {
        query: (sql: string, cb: (e: any) => void) => {
          seen.push(sql)
          cb(/max_/.test(sql) ? Object.assign(new Error('unknown'), { errno: 1193 }) : null)
        }
      }
      let result: any = 'unset'
      cfg.pool.afterCreate(conn, (err: any) => {
        result = err
      })
      expect(result).toBeNull()
      expect(seen.some((q) => /lock_wait_timeout = 120/.test(q))).toBe(true)
    }
    const cfg = knexConfigFor(make('mysql2')) as any
    let result: any
    cfg.pool.afterCreate(
      { query: (_: string, cb: any) => cb(Object.assign(new Error('x'), { errno: 1045 })) },
      (e: any) => {
        result = e
      }
    )
    expect(result).toBeInstanceOf(Error)
  })
  it('reserved names and login lengths', () => {
    for (const n of [
      'sa',
      'root',
      'postgres',
      'master',
      'msdb',
      'model',
      'tempdb',
      'mysql',
      'sys',
      'information_schema',
      'performance_schema',
      'template0',
      'template1',
      'public',
      'dbo',
      'guest',
      'pg_catalog',
      'mysql_x',
      'ROOT'
    ])
      expect(isReservedDbName('pg', n)).toBe(true)
    expect(isReservedDbName('mssql', 'nivaro_app_prod')).toBe(false)
    // P3-32: what each engine reserves itself, refused only on that engine.
    const own: Record<string, string[]> = {
      pg: ['current_user', 'session_user', 'current_role', 'none', 'user', 'pg_monitor'],
      mssql: ['db_owner', 'db_datareader', 'db_anything', 'sysadmin', 'dbcreator', 'bulkadmin'],
      mysql2: ['mysql_sys', 'mariadb'],
      mariadb: ['mariadb_sys', 'mysql_session']
    }
    for (const [engine, names] of Object.entries(own))
      for (const n of names)
        expect(isReservedDbName(engine as never, n), `${engine} ${n}`).toBe(true)
    expect(isReservedDbName('mssql', 'current_user')).toBe(false)
    expect(isReservedDbName('pg', 'db_owner')).toBe(false)
    expect(isReservedDbName('mssql', 'sysco_prod')).toBe(false)
    expect(maxLoginLength('mysql2')).toBe(32)
    expect(maxLoginLength('mariadb')).toBe(32)
    expect(maxLoginLength('pg')).toBe(63)
    expect(maxLoginLength('mssql')).toBe(128)
  })
  it('mysqlGrantDb escapes wildcards', () => {
    expect(mysqlGrantDb('nivaro_a_b')).toBe('`nivaro\\_a\\_b`')
    expect(mysqlGrantDb('a%b`c')).toBe('`a\\%b``c`')
  })
})
