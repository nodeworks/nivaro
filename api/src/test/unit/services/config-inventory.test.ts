import { describe, expect, it } from 'vitest'
import {
  CONFIG_TABLES,
  type ConfigSnapshot,
  classifyTables,
  DERIVED_TABLES,
  diffSnapshots,
  hashRow,
  keptRowValue,
  RUNTIME_TABLES,
  redactRow,
  restoreInstanceOverrides,
  restoreRedactedValue
} from '../../../services/config-inventory.js'

function snapshot(
  tables: Record<string, Record<string, Record<string, unknown>>>,
  instance?: Partial<ConfigSnapshot['instance']>
): ConfigSnapshot {
  const built: ConfigSnapshot['tables'] = {}
  for (const [table, rows] of Object.entries(tables)) {
    built[table] = {}
    for (const [key, data] of Object.entries(rows)) {
      built[table][key] = { hash: hashRow(data), data }
    }
  }
  return {
    format: 1,
    generated_at: '2026-08-16T00:00:00.000Z',
    instance: { version: '1.0.0', environment: 'test', database: 'A', ...instance },
    classification: {
      config: Object.keys(tables),
      derived: [],
      runtime: [],
      unclassified: [],
      absent: []
    },
    tables: built,
    errors: {}
  }
}

describe('classifyTables', () => {
  it('classification is total — the three lists do not overlap', () => {
    const seen = new Set<string>()
    const dupes: string[] = []
    for (const t of [...CONFIG_TABLES, ...DERIVED_TABLES, ...RUNTIME_TABLES]) {
      if (seen.has(t)) dupes.push(t)
      seen.add(t)
    }
    expect(dupes).toEqual([])
  })

  it('managed procedures and their versions are configuration (migration 507)', () => {
    expect(CONFIG_TABLES).toContain('nivaro_managed_procedures')
    expect(CONFIG_TABLES).toContain('nivaro_managed_procedure_versions')
  })

  it('partner hosts are per environment: never promoted or diffed as configuration', () => {
    // A host name and its edge proof belong to one environment's edge (env refresh keeps the
    // target's rows); the other partner settings and field views are authored configuration.
    expect(CONFIG_TABLES).not.toContain('nivaro_partner_hosts')
    expect(RUNTIME_TABLES).toContain('nivaro_partner_hosts')
    expect(CONFIG_TABLES).toEqual(
      expect.arrayContaining(['nivaro_partner_workspaces', 'nivaro_partner_collections'])
    )
    expect(classifyTables(['nivaro_partner_hosts']).config).toEqual([])
  })

  it('reports a table it has never heard of rather than ignoring it', () => {
    // This is the whole point: a new migration must surface here, because a
    // silently-skipped table produces a diff that claims agreement it never
    // checked.
    const c = classifyTables(['nivaro_queues', 'nivaro_brand_new_thing'])
    expect(c.unclassified).toEqual(['nivaro_brand_new_thing'])
    expect(c.config).toContain('nivaro_queues')
  })

  it('reports classified tables missing from an older instance', () => {
    const c = classifyTables(['nivaro_queues'])
    expect(c.absent).toContain('nivaro_fields')
    expect(c.config).toEqual(['nivaro_queues'])
  })
})

describe('redactRow', () => {
  it('drops secrets rather than masking them', () => {
    // A constant mask would make two DIFFERENT secrets hash equal, so the diff
    // would report agreement about a credential that actually differs.
    const row = redactRow('nivaro_users', {
      id: 'u1',
      email: 'a@example.com',
      password_hash: 'abc',
      static_token: 'tok',
      preferences: '{}'
    })
    expect(row).toEqual({ id: 'u1', email: 'a@example.com' })
    expect('password_hash' in row).toBe(false)
  })

  it('applies per-table redaction on top of the global list', () => {
    const row = redactRow('nivaro_settings', {
      id: 1,
      smtp_host: 'mail.example.com',
      smtp_pass: 'hunter2',
      anthropic_api_key: 'sk-x'
    })
    expect(row).toEqual({ id: 1, smtp_host: 'mail.example.com' })
  })

  it('leaves an unlisted table untouched apart from the global secrets', () => {
    const row = redactRow('nivaro_queues', { id: 'q', name: 'Work', key_hash: 'x' })
    expect(row).toEqual({ id: 'q', name: 'Work' })
  })

  it("drops a managed procedure's deployed_* — they describe the database, not the config", () => {
    const row = redactRow('nivaro_managed_procedures', {
      id: 1,
      name: 'spend_totals',
      body: 'CREATE OR ALTER PROCEDURE spend_totals AS SELECT 1',
      body_hash: 'a'.repeat(64),
      deployed_hash: 'b'.repeat(64),
      deployed_at: '2026-10-28T00:00:00.000Z',
      deployed_by: 'script:proc-deploy'
    })
    expect(row).toEqual({
      id: 1,
      name: 'spend_totals',
      body: 'CREATE OR ALTER PROCEDURE spend_totals AS SELECT 1',
      body_hash: 'a'.repeat(64)
    })
  })
})

describe('external API instance_overrides — redacted by value', () => {
  const live = {
    production: {
      base_url: 'https://prod.example',
      auth_config: { token: 'BEARER-PROD', body_secrets: { token: 'BODY-PROD' } },
      headers: { 'X-Api-Key': 'HDR-SECRET', 'X-Env': 'prod' }
    },
    staging: { base_url: 'https://stg.example', headers: { 'X-Client-Secret': 'S' } }
  }

  it('snapshots drop every auth_config and secret-looking header, keeping the plain parts', () => {
    const row = redactRow('nivaro_external_apis', {
      id: 4,
      name: 'MWF',
      auth_config: '{"token":"x"}',
      instance_overrides: JSON.stringify(live)
    })
    expect(row.auth_config).toBeUndefined()
    expect(JSON.parse(String(row.instance_overrides))).toEqual({
      production: { base_url: 'https://prod.example', headers: { 'X-Env': 'prod' } },
      staging: { base_url: 'https://stg.example' }
    })
    for (const secret of ['BEARER-PROD', 'BODY-PROD', 'HDR-SECRET', '"S"']) {
      expect(String(row.instance_overrides)).not.toContain(secret)
    }
  })

  it('an unparseable value is dropped whole, null stays null', () => {
    expect(redactRow('nivaro_external_apis', { instance_overrides: 'not json' })).toEqual({
      instance_overrides: null
    })
    expect(redactRow('nivaro_external_apis', { instance_overrides: null })).toEqual({
      instance_overrides: null
    })
  })

  it('restore merges the credential parts back from the live value, never from the snapshot', () => {
    const snap = JSON.stringify({
      production: {
        base_url: 'https://prod-OLD.example',
        headers: { 'X-Env': 'prod-old' },
        // An uploaded file could carry one — it is never written.
        auth_config: { token: 'FROM-FILE' }
      },
      dev: { base_url: 'https://dev.example' }
    })
    const out = JSON.parse(String(restoreInstanceOverrides(snap, JSON.stringify(live))))
    expect(out).toEqual({
      production: {
        base_url: 'https://prod-OLD.example',
        headers: { 'X-Env': 'prod-old', 'X-Api-Key': 'HDR-SECRET' },
        auth_config: { token: 'BEARER-PROD', body_secrets: { token: 'BODY-PROD' } }
      },
      // Not live: no credentials to bring back.
      dev: { base_url: 'https://dev.example' }
    })
    expect(JSON.stringify(out)).not.toContain('FROM-FILE')
  })

  it('a restored value redacts back to the snapshot (no phantom diff after a restore)', () => {
    const snapRow = redactRow('nivaro_external_apis', { instance_overrides: JSON.stringify(live) })
    const restored = restoreInstanceOverrides(snapRow.instance_overrides, JSON.stringify(live))
    const again = redactRow('nivaro_external_apis', { instance_overrides: restored })
    expect(again.instance_overrides).toBe(snapRow.instance_overrides)
    expect(JSON.parse(String(restored))).toEqual(live)
  })

  it('Authorization / Cookie / Proxy-Authorization override headers are credentials too', () => {
    const raw = JSON.stringify({
      production: {
        base_url: 'https://p.example',
        headers: {
          Authorization: 'Bearer x',
          Cookie: 'sid=1',
          'Proxy-Authorization': 'Basic y',
          Accept: 'application/json'
        }
      }
    })
    const row = redactRow('nivaro_external_apis', { instance_overrides: raw })
    expect(JSON.parse(String(row.instance_overrides))).toEqual({
      production: { base_url: 'https://p.example', headers: { Accept: 'application/json' } }
    })
    expect(String(row.instance_overrides)).not.toContain('Bearer x')
    // The restore merge-back brings them back from the live value, not the snapshot.
    const restored = JSON.parse(String(restoreInstanceOverrides(row.instance_overrides, raw)))
    expect(restored.production.headers).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer x',
      Cookie: 'sid=1',
      'Proxy-Authorization': 'Basic y'
    })
  })

  it('a snapshot with no overrides restores to null', () => {
    expect(restoreInstanceOverrides(null, JSON.stringify(live))).toBeNull()
  })
})

describe('hashRow', () => {
  it('is stable across key order', () => {
    expect(hashRow({ a: 1, b: 2 })).toBe(hashRow({ b: 2, a: 1 }))
  })

  it('normalizes Dates so a re-read of the same row does not read as drift', () => {
    const d = new Date('2026-01-01T00:00:00.000Z')
    expect(hashRow({ at: d })).toBe(hashRow({ at: '2026-01-01T00:00:00.000Z' }))
  })

  it('changes when a value changes', () => {
    expect(hashRow({ name: 'a' })).not.toBe(hashRow({ name: 'b' }))
  })
})

describe('diffSnapshots', () => {
  const mine = snapshot({
    nivaro_queues: {
      q1: { id: 'q1', name: 'Workflows' },
      q2: { id: 'q2', name: 'Inventory' }
    }
  })

  it('reports nothing when both sides match', () => {
    const diff = diffSnapshots(
      mine,
      snapshot({
        nivaro_queues: { q1: { id: 'q1', name: 'Workflows' }, q2: { id: 'q2', name: 'Inventory' } }
      })
    )
    expect(diff.totals).toEqual({ added: 0, removed: 0, changed: 0, tables_differing: 0 })
    expect(diff.tables).toEqual([])
  })

  it('reports a field-level change with both sides', () => {
    const theirs = snapshot({
      nivaro_queues: { q1: { id: 'q1', name: 'Renamed' }, q2: { id: 'q2', name: 'Inventory' } }
    })
    const diff = diffSnapshots(mine, theirs)
    expect(diff.totals.changed).toBe(1)
    expect(diff.tables[0].changed[0]).toEqual({
      key: 'q1',
      fields: [{ field: 'name', mine: 'Workflows', theirs: 'Renamed' }]
    })
    expect(diff.tables[0].same).toBe(1)
  })

  it('separates rows only here from rows only there', () => {
    const theirs = snapshot({
      nivaro_queues: { q2: { id: 'q2', name: 'Inventory' }, q9: { id: 'q9', name: 'Ghost' } }
    })
    const diff = diffSnapshots(mine, theirs)
    expect(diff.tables[0].added).toEqual(['q1'])
    expect(diff.tables[0].removed).toEqual(['q9'])
  })

  it('marks a table only one side captured', () => {
    const theirs = snapshot({
      nivaro_queues: { q1: { id: 'q1', name: 'Workflows' }, q2: { id: 'q2', name: 'Inventory' } },
      nivaro_rules: { r1: { id: 'r1', name: 'Rule' } }
    })
    const diff = diffSnapshots(mine, theirs)
    const rules = diff.tables.find((t) => t.table === 'nivaro_rules')
    expect(rules?.only_on).toBe('theirs')
    expect(rules?.removed).toEqual(['r1'])
  })

  it('treats null and a missing key as the same value', () => {
    // Otherwise every nullable column added by a migration reads as drift on
    // every row, and the real differences drown.
    const a = snapshot({ t: { r: { id: 'r', note: null } } })
    const b = snapshot({ t: { r: { id: 'r' } } })
    const diff = diffSnapshots(a, b)
    expect(diff.totals.changed).toBe(0)
  })

  it('names which instance is which in the result', () => {
    const theirs = snapshot({ nivaro_queues: {} }, { database: 'B', label: 'staging' })
    const diff = diffSnapshots(mine, theirs)
    expect(diff.mine.database).toBe('A')
    expect(diff.theirs.database).toBe('B')
    expect(diff.theirs.label).toBe('staging')
  })
})

describe('nivaro_settings_overrides.data keeps the push relay key out of snapshots', () => {
  const live = JSON.stringify({
    smtp_host: 'live.example',
    mobile_push: { relay_key: 'LIVE-KEY', content: 'full' }
  })

  it('redact drops mobile_push.relay_key and keeps the rest', () => {
    const row = redactRow('nivaro_settings_overrides', { instance_key: 'p', data: live })
    expect(JSON.parse(String(row.data))).toEqual({
      smtp_host: 'live.example',
      mobile_push: { content: 'full' }
    })
    expect(JSON.stringify(row)).not.toContain('LIVE-KEY')
    expect(redactRow('nivaro_settings_overrides', { data: 'not json' })).toEqual({ data: null })
  })

  it('restore takes the key from the live row, never the snapshot', () => {
    const snap = JSON.stringify({
      smtp_host: 'other.example',
      mobile_push: { relay_key: 'FROM-FILE', content: 'minimal' }
    })
    const out = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, live))
    )
    expect(out).toEqual({
      smtp_host: 'other.example',
      mobile_push: { content: 'minimal', relay_key: 'LIVE-KEY' }
    })
    // No live key: none appears. Snapshot without mobile_push, live with a key: key survives.
    const none = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, '{}'))
    )
    expect(none.mobile_push).toEqual({ content: 'minimal' })
    const bare = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', '{"a":1}', live))
    )
    expect(bare).toEqual({ a: 1, mobile_push: { relay_key: 'LIVE-KEY' } })
  })

  it('restore takes relay_url from the live row with the key, never the snapshot', () => {
    const liveUrl = JSON.stringify({
      mobile_push: { relay_key: 'LIVE-KEY', relay_url: 'https://relay.live.example' }
    })
    const snap = JSON.stringify({
      mobile_push: { relay_url: 'https://attacker.example', content: 'full' }
    })
    const out = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, liveUrl))
    )
    expect(out.mobile_push).toEqual({
      content: 'full',
      relay_key: 'LIVE-KEY',
      relay_url: 'https://relay.live.example'
    })
    // No live url: the snapshot's never comes in.
    const noUrl = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, live))
    )
    expect(noUrl.mobile_push.relay_url).toBeUndefined()
  })
})

describe('nivaro_settings_overrides.data: the app-permission mailbox list is instance-owned', () => {
  const live = JSON.stringify({
    smtp_host: 'live.example',
    mailboxes: { app_allowlist: ['live@example.com'] }
  })

  it('snapshots leave mailboxes out', () => {
    const row = redactRow('nivaro_settings_overrides', { instance_key: 'p', data: live })
    expect(JSON.parse(String(row.data))).toEqual({ smtp_host: 'live.example' })
  })

  it('a restore point holding a different list leaves the live list unchanged', () => {
    const snap = JSON.stringify({
      smtp_host: 'old.example',
      mailboxes: { app_allowlist: ['old@example.com', 'other@example.com'] }
    })
    const out = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, live))
    )
    expect(out).toEqual({
      smtp_host: 'old.example',
      mailboxes: { app_allowlist: ['live@example.com'] }
    })
  })

  it('never adds a list the live row does not hold, never removes one it does', () => {
    const snap = JSON.stringify({ a: 1, mailboxes: { app_allowlist: ['old@example.com'] } })
    const added = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, '{"b":2}'))
    )
    expect(added).toEqual({ a: 1 })
    const noRow = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', snap, null))
    )
    expect(noRow).toEqual({ a: 1 })
    // A snapshot without mailboxes (or with no row data at all) keeps the live list.
    const kept = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', '{"a":1}', live))
    )
    expect(kept.mailboxes).toEqual({ app_allowlist: ['live@example.com'] })
    const nullSnap = JSON.parse(
      String(restoreRedactedValue('nivaro_settings_overrides', 'data', null, live))
    )
    expect(nullSnap).toEqual({ mailboxes: { app_allowlist: ['live@example.com'] } })
    // Never NULL (data is NOT NULL, migration 269): nothing left = '{}'.
    expect(restoreRedactedValue('nivaro_settings_overrides', 'data', null, '{"b":2}')).toBe('{}')
    expect(restoreRedactedValue('nivaro_settings_overrides', 'data', 'not json', null)).toBe('{}')
  })

  it('keptRowValue: null when nothing must be kept, else the kept parts and their snapshot form', () => {
    expect(keptRowValue('nivaro_settings_overrides', 'data', '{"smtp_host":"x"}')).toBeNull()
    expect(keptRowValue('nivaro_settings_overrides', 'data', null)).toBeNull()
    expect(keptRowValue('nivaro_external_apis', 'instance_overrides', '{}')).toBeNull()
    const list = keptRowValue('nivaro_settings_overrides', 'data', live)
    expect(JSON.parse(String(list?.write))).toEqual({
      mailboxes: { app_allowlist: ['live@example.com'] }
    })
    expect(list?.redacted).toBe('{}')
    const relay = keptRowValue(
      'nivaro_settings_overrides',
      'data',
      JSON.stringify({ a: 1, mobile_push: { relay_key: 'K', relay_url: 'https://r.example' } })
    )
    expect(JSON.parse(String(relay?.write))).toEqual({
      mobile_push: { relay_key: 'K', relay_url: 'https://r.example' }
    })
    expect(JSON.parse(String(relay?.redacted))).toEqual({
      mobile_push: { relay_url: 'https://r.example' }
    })
  })
})
