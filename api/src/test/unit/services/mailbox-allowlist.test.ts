import knex, { type Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'
import { instanceKey } from '../../../services/instance-key.js'
import {
  ALLOWLIST_MAX,
  AllowlistError,
  allowlistEntry,
  appAllowlistState,
  checkAllowlist,
  envAllowlist,
  resolveAllowlist,
  saveAppAllowlist,
  storedAllowlist
} from '../../../services/mailboxes/allowlist.js'
import { INSTANCE_RESERVED_KEYS } from '../../../services/settings-overrides.js'

// The app-permission mailbox list: env MAILBOX_APP_ALLOWLIST wins when it names an address, else
// the `mailboxes.app_allowlist` key of THIS instance's nivaro_settings_overrides row.

sqliteCompat()

let db: Knex
beforeAll(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await db.schema.createTable('nivaro_settings_overrides', (t) => {
    t.increments('id')
    t.string('instance_key', 100)
    t.text('data')
    t.timestamp('updated_at')
  })
})
afterAll(async () => {
  await db.destroy()
})
const saved = { ...process.env }
beforeEach(async () => {
  delete process.env.MAILBOX_APP_ALLOWLIST
  delete process.env.HUB_SHARED_DEPLOYMENT
  delete process.env.CLOUD_META_DB_URL
  await db('nivaro_settings_overrides').del()
})
afterEach(() => {
  process.env = { ...saved }
})

const rowData = async () =>
  JSON.parse(
    String(
      (await db('nivaro_settings_overrides').where({ instance_key: instanceKey() }).first()).data
    )
  )

describe('one entry = one plain mailbox address', () => {
  it('lower-cases a good address and refuses lists, wildcards, spaces and long ones', () => {
    expect(allowlistEntry(' Portal@Example.COM ')).toBe('portal@example.com')
    for (const bad of [
      '',
      '*@example.com',
      'por?al@example.com',
      'a%b@example.com',
      'a@example.com,b@example.com',
      'a@example.com b@example.com',
      'a@b',
      `${'a'.repeat(250)}@example.com`,
      42
    ])
      expect(allowlistEntry(bad), String(bad)).toBeNull()
  })

  it('a save names the bad entries, folds duplicates and caps the list at 20', () => {
    expect(checkAllowlist(['A@example.com', 'a@example.com', 'b@example.com'])).toEqual([
      'a@example.com',
      'b@example.com'
    ])
    try {
      checkAllowlist(['a@example.com', '*@example.com', 'x'])
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(AllowlistError)
      expect((err as AllowlistError).code).toBe('ALLOWLIST_INVALID')
      expect((err as AllowlistError).invalid).toEqual(['*@example.com', 'x'])
    }
    const many = Array.from({ length: ALLOWLIST_MAX + 1 }, (_, i) => `m${i}@example.com`)
    expect(() => checkAllowlist(many)).toThrow(/At most 20/)
    expect(() => checkAllowlist('a@example.com')).toThrow(AllowlistError)
    expect(checkAllowlist([])).toEqual([])
  })
})

describe('precedence', () => {
  it('a valid env list beats the stored one; the stored one is kept and shown', () => {
    const s = resolveAllowlist(
      ['stored@example.com'],
      envAllowlist({
        MAILBOX_APP_ALLOWLIST: 'env@example.com, *@example.com, ENV@example.com'
      }),
      { shared: false, cloud: false }
    )
    expect(s).toMatchObject({
      list: ['env@example.com'],
      source: 'env',
      locked: true,
      stored: ['stored@example.com'],
      env_ignored: false,
      unavailable: null
    })
  })

  it('an env naming no valid address is ignored (said so); the stored list counts', () => {
    const s = resolveAllowlist(
      ['stored@example.com'],
      envAllowlist({
        MAILBOX_APP_ALLOWLIST: '*@example.com'
      }),
      { shared: false, cloud: false }
    )
    expect(s).toMatchObject({ list: ['stored@example.com'], source: 'setting', locked: false })
    expect(s.env_ignored).toBe(true)
  })

  it('nothing anywhere = app mode off; shared and cloud = unavailable whatever is listed', () => {
    expect(resolveAllowlist([], envAllowlist({}), { shared: false, cloud: false })).toMatchObject({
      list: [],
      source: 'none',
      locked: false
    })
    const env = envAllowlist({ MAILBOX_APP_ALLOWLIST: 'env@example.com' })
    for (const opts of [
      { shared: true, cloud: false },
      { shared: false, cloud: true }
    ]) {
      const s = resolveAllowlist(['stored@example.com'], env, opts)
      expect(s.list).toEqual([])
      expect(s.unavailable).toBeTruthy()
    }
  })

  it('appAllowlistState reads this instance’s row; the env answers without a database read', async () => {
    await db('nivaro_settings_overrides').insert([
      {
        instance_key: instanceKey(),
        data: JSON.stringify({ mailboxes: { app_allowlist: ['Stored@example.com', '*@x.com'] } })
      },
      {
        instance_key: 'some-other-instance',
        data: JSON.stringify({ mailboxes: { app_allowlist: ['other-env@example.com'] } })
      }
    ])
    expect((await appAllowlistState(db)).list).toEqual(['stored@example.com'])
    const broken = (() => {
      throw new Error('no database')
    }) as unknown as Knex
    process.env.MAILBOX_APP_ALLOWLIST = 'env@example.com'
    const s = await appAllowlistState(broken)
    expect(s).toMatchObject({ list: ['env@example.com'], source: 'env' })
    // Unreadable stored list = empty (fail closed).
    delete process.env.MAILBOX_APP_ALLOWLIST
    expect(await storedAllowlist(broken)).toEqual([])
    expect((await appAllowlistState(broken)).list).toEqual([])
  })

  it('the key is reserved: Settings → This instance never overlays or edits it', () => {
    expect(INSTANCE_RESERVED_KEYS).toContain('mailboxes')
  })
})

describe('save', () => {
  it('creates the row, then updates it keeping every other key', async () => {
    const first = await saveAppAllowlist(db, ['A@example.com'])
    expect(first).toMatchObject({ before: [], after: ['a@example.com'] })
    expect(first.state).toMatchObject({ list: ['a@example.com'], source: 'setting' })
    await db('nivaro_settings_overrides')
      .where({ instance_key: instanceKey() })
      .update({
        data: JSON.stringify({
          ...(await rowData()),
          inbound_mail: { enabled: true },
          mailboxes: { app_allowlist: ['a@example.com'], other: 1 }
        })
      })
    const second = await saveAppAllowlist(db, ['b@example.com'], { base: ['a@example.com'] })
    expect(second).toMatchObject({ before: ['a@example.com'], after: ['b@example.com'] })
    expect(await rowData()).toEqual({
      inbound_mail: { enabled: true },
      mailboxes: { app_allowlist: ['b@example.com'], other: 1 }
    })
    expect(await db('nivaro_settings_overrides').count({ n: '*' })).toEqual([{ n: 1 }])
  })

  it('refused while the env owns the list, on a shared deployment, and on a stale base', async () => {
    await saveAppAllowlist(db, ['a@example.com'])
    const code = async (p: Promise<unknown>) => {
      try {
        await p
        return 'saved'
      } catch (err) {
        return (err as AllowlistError).code
      }
    }
    expect(
      await code(
        saveAppAllowlist(db, ['b@example.com'], {
          env: { MAILBOX_APP_ALLOWLIST: 'env@example.com' }
        })
      )
    ).toBe('ENV_OWNS_ALLOWLIST')
    expect(
      await code(
        saveAppAllowlist(db, ['b@example.com'], { env: { HUB_SHARED_DEPLOYMENT: 'shared-1' } })
      )
    ).toBe('APP_MODE_UNAVAILABLE')
    expect(await code(saveAppAllowlist(db, ['b@example.com'], { base: [] }))).toBe(
      'ALLOWLIST_STALE'
    )
    expect(await code(saveAppAllowlist(db, ['*@example.com']))).toBe('ALLOWLIST_INVALID')
    expect((await rowData()).mailboxes.app_allowlist).toEqual(['a@example.com'])
  })
})
