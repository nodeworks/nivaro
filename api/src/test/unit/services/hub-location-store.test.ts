import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Nivaro Hub deploy-location builds: the store round-trips the JSON columns (secrets stay sealed
// inside `made`), and the docker driver config takes the two location keys.

vi.mock('../../../db/index.js', () => ({ db: vi.fn() }))

import { up } from '../../../db/migrations/587_hub_location_builds.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'
import { checkDockerConfig } from '../../../services/hub/docker/driver-config.js'
import {
  insertLocationBuild,
  LOCATION_START_LOCK_KEY,
  listLocationBuilds,
  locationBuildSource,
  locationLockKey,
  patchLocationBuild,
  readLocationBuild
} from '../../../services/hub/location/store.js'
import type { LocationMade } from '../../../services/hub/location/types.js'

sqliteCompat()

const FP = `sha256:${'ab'.repeat(32)}`
const base = {
  agent_url: 'https://agent.example.com',
  dns_mode: 'manual',
  edge_target: 'edge.example.com'
}

describe('location build store', () => {
  let db: Knex
  beforeAll(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
      pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
    })
    await up(db)
  })
  afterAll(async () => {
    await db.destroy()
  })

  const made: LocationMade = {
    resources: { vpc: 11, subnet: 12 },
    adopted: [12],
    change_ids: { network: 3 },
    enrol_code_sealed: 'sealed:abc',
    token_sealed: 'sealed:def',
    instance_id: 'i-0123',
    elastic_ip: '203.0.113.9',
    fingerprint: FP
  }

  it('round-trips a row, made included, and keeps the sealed fields as written', async () => {
    const id = await insertLocationBuild(
      {
        key: 'loc-1',
        connection_id: 4,
        kind: 'build',
        driver_id: null,
        status: 'planned',
        plan: { region: 'us-east-1' },
        plan_hash: 'h'.repeat(64),
        made,
        steps: [{ key: 'network', status: 'pending', at: null, note: null }],
        created_by: null
      },
      db
    )
    const row = await readLocationBuild(id, db)
    expect(row?.made).toEqual(made)
    expect(row?.plan).toEqual({ region: 'us-east-1' })
    expect(row?.steps[0].key).toBe('network')
    expect(row?.status).toBe('planned')
    // The raw column holds the sealed text, never an opened value.
    const raw = await db('nivaro_hub_location_builds').where({ id }).first()
    expect(String(raw.made)).toContain('sealed:abc')
  })

  it('patches status, made and the heartbeat, and lists newest first', async () => {
    const [first] = await listLocationBuilds(db)
    const beat = new Date()
    await patchLocationBuild(
      first.id,
      { status: 'running', heartbeat_at: beat, made: { ...made, adopted: [] } },
      db
    )
    const row = await readLocationBuild(first.id, db)
    expect(row?.status).toBe('running')
    expect(row?.made.adopted).toEqual([])
    expect(row?.heartbeat_at?.getTime()).toBe(beat.getTime())
    const id2 = await insertLocationBuild(
      {
        key: 'loc-2',
        connection_id: 4,
        kind: 'removal',
        driver_id: 9,
        status: 'planned',
        plan: {},
        plan_hash: 'h'.repeat(64),
        made: { resources: {}, adopted: [], change_ids: {} },
        steps: [],
        created_by: null
      },
      db
    )
    expect((await listLocationBuilds(db)).map((r) => r.id)[0]).toBe(id2)
  })

  it('reads the made resource ids for the change engine and answers null for a missing row', async () => {
    const [, older] = await listLocationBuilds(db)
    const src = await locationBuildSource(older.id, db)
    expect(src?.made_resource_ids).toEqual([11, 12])
    expect(await locationBuildSource(99999, db)).toBeNull()
    expect(await readLocationBuild(99999, db)).toBeNull()
  })

  it('names the locks', () => {
    expect(locationLockKey(7)).toBe('nvr:hub:location:7')
    expect(LOCATION_START_LOCK_KEY).toBe('nvr:hub:location-start')
  })
})

describe('docker driver config: location keys', () => {
  it('accepts a valid fingerprint and CIDRs, anywhere included', () => {
    const r = checkDockerConfig({
      ...base,
      agent_fingerprint: FP,
      hub_cidrs: ['203.0.113.7/32', '0.0.0.0/0']
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.config.agent_fingerprint).toBe(FP)
      expect(r.config.hub_cidrs).toEqual(['203.0.113.7/32', '0.0.0.0/0'])
    }
  })

  it('leaves both unset on a config that does not name them', () => {
    const r = checkDockerConfig(base)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.config.agent_fingerprint).toBeUndefined()
      expect(r.config.hub_cidrs).toBeUndefined()
    }
  })

  it('refuses a malformed fingerprint', () => {
    for (const bad of ['sha256:abc', 'md5:' + 'a'.repeat(32), 'sha256:' + 'g'.repeat(64), 5]) {
      const r = checkDockerConfig({ ...base, agent_fingerprint: bad })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.code).toBe('BAD_CONFIG')
    }
  })

  it('refuses a non-IPv4 CIDR, a bad range or more than 10 entries', () => {
    const lists: unknown[] = [
      ['::1/128'],
      ['10.0.0.1'],
      ['300.0.0.1/32'],
      ['10.0.0.0/33'],
      'nope',
      Array.from({ length: 11 }, (_, i) => `10.0.0.${i}/32`)
    ]
    for (const hub_cidrs of lists) {
      const r = checkDockerConfig({ ...base, hub_cidrs })
      expect(r.ok, JSON.stringify(hub_cidrs)).toBe(false)
      if (!r.ok) expect(r.code).toBe('BAD_CONFIG')
    }
  })
})
