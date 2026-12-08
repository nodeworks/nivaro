import { coreProvidesApps } from '@nivaro/extension-kit'
import { describe, expect, it, vi } from 'vitest'
import { runWithTenantDb } from '../../../db/tenant-context.js'
import { registrationMembers } from '../../../extensions/loader.js'
import { forgetAppState } from '../../../services/app-state.js'
import { clearCacheWarmers, listCacheWarmers } from '../../../services/cache-warmers.js'
import {
  listTuningObservers,
  unregisterTuningObservers
} from '../../../services/db-tuning/observers/registry.js'

/** Every register… on the context stamps the ledger (#40) and the capability
 *  note — the builder is shared by the self-hosted and cloud context builds,
 *  so this holds for a tenant as well (#812). */
describe('registrationMembers', () => {
  it('stamps the ledger for every registration kind', () => {
    const owned: string[] = []
    const noted: string[] = []
    const cron = { schedule: vi.fn(), unschedule: vi.fn(), annotate: vi.fn() }
    const ctx = {
      app: { cron } as never,
      logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
      database: {} as never
    }
    const m = registrationMembers('t', ctx, {
      note: (c) => noted.push(c),
      own: (kind, label) => owned.push(`${kind}: ${label}`),
      cronPrefix: 'cloud-ext:t:'
    })
    m.bulkActions.register({ id: 'b', label: 'Bulk', execute: async () => ({ message: '' }) })
    m.itemActions.register({ id: 'i', label: 'Item', execute: async () => ({ message: '' }) })
    m.readiness.registerCheck({ id: 'r', label: 'Ready', run: async () => ({ status: 'pass' }) })
    m.integrity.registerCheck({
      id: 'x',
      collection: 'c',
      label: 'X',
      field: 'f',
      run: async () => []
    })
    m.flows.registerTrigger({ type: 'trig', label: 'Trigger' })
    m.digest.registerSection(async function mySection() {
      return null
    })
    m.cron.schedule('nightly', '0 3 * * *', async () => {})
    m.schema.step('watermarks', { description: 'two tables', up: async () => {} })
    m.tuning.registerObserver({ id: 't:hot', kind: 'index_create', observe: async () => [] })
    expect(listTuningObservers()).toContainEqual({ id: 't:hot', owner: 't', kind: 'index_create' })
    unregisterTuningObservers()
    expect(owned).toEqual([
      'bulk_actions: b · Bulk',
      'item_actions: i · Item',
      'readiness_checks: r · Ready',
      'integrity_checks: x · X',
      'flow_triggers: trig · Trigger',
      'digest_sections: mySection',
      'schema_steps: watermarks · two tables',
      'tuning_observers: t:hot · index_create'
    ])
    expect(noted).toEqual([
      'bulk-actions',
      'item-actions',
      'readiness',
      'integrity',
      'flows',
      'digest',
      'cron',
      'schema',
      'tuning'
    ])
    expect(cron.schedule).toHaveBeenCalledWith(
      'cloud-ext:t:nightly',
      '0 3 * * *',
      expect.any(Function),
      {
        extensionId: 't'
      }
    )
  })

  it('registers cache warmers under <extension>:<name> and skips a malformed one', () => {
    clearCacheWarmers()
    const owned: string[] = []
    const noted: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const m = registrationMembers(
      'efp',
      { app: {} as never, logger: {} as never, database: {} as never },
      {
        note: (c) => noted.push(c),
        own: (kind, label) => owned.push(`${kind}: ${label}`),
        cronPrefix: 'ext:efp:'
      }
    )
    m.cache.registerWarm('budget-summary', async () => {}, { budgetMs: 30_000 })
    // Never a throw out of register(): logged and skipped.
    expect(() => m.cache.registerWarm('bad name!', async () => {})).not.toThrow()
    expect(() => m.cache.registerWarm('x', 'nope' as never)).not.toThrow()
    expect(() => m.cache.registerWarm('y', async () => {}, { budgetMs: -1 })).not.toThrow()
    expect(listCacheWarmers().map((w) => [w.id, w.budgetMs])).toEqual([
      ['efp:budget-summary', 30_000]
    ])
    expect(owned).toEqual(['cache_warmers: efp:budget-summary'])
    expect(noted.every((n) => n === 'cache')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(3)
    warn.mockRestore()
    clearCacheWarmers()
  })

  it('ctx.apps names the app a request or job serves and forgets a keyed container on leave', async () => {
    const m = registrationMembers(
      'efp',
      { app: {} as never, logger: {} as never, database: {} as never },
      { note: () => {}, own: () => {}, cronPrefix: 'ext:efp:' }
    )
    const apps = m.apps
    if (!apps) throw new Error('ctx.apps missing')
    // Self-hosted / outside any app: one app, key ''.
    expect(apps.key()).toBe('')
    expect(apps.many()).toBe(false)
    const inApp = (id: string) =>
      new Promise<string>((resolve) =>
        runWithTenantDb({} as never, id, () => resolve(apps.key()), id)
      )
    expect(await inApp('app-a')).toBe('app-a')
    expect(await inApp('app-b')).toBe('app-b')
    const cache = apps.registerKeyed(new Map<string, number>())
    cache.set('app-a|x', 1)
    cache.set('app-b|x', 2)
    cache.set('x', 3)
    expect(forgetAppState('app-a')).toBeGreaterThanOrEqual(1)
    expect([...cache.keys()].sort()).toEqual(['app-b|x', 'x'])
    let dropped = ''
    apps.registerKeyed({
      forgetApp: (k) => {
        dropped = k
        return 1
      }
    })
    forgetAppState('app-b')
    expect(dropped).toBe('app-b')
    expect([...cache.keys()]).toEqual(['x'])
  })

  it("ctx.apps.origin is the app's own origin on a shared deployment, null self-hosted", async () => {
    const m = registrationMembers(
      'efp',
      { app: {} as never, logger: {} as never, database: {} as never },
      { note: () => {}, own: () => {}, cronPrefix: 'ext:efp:' }
    )
    const apps = m.apps
    if (!apps) throw new Error('ctx.apps missing')
    const originIn = (id: string, origin: string) =>
      new Promise<string | null>((resolve) =>
        runWithTenantDb({} as never, id, () => resolve(apps.origin()), id, origin)
      )
    expect(apps.origin()).toBeNull()
    expect(await originIn('app-a', 'https://efp-a.example')).toBeNull()
    vi.stubEnv('HUB_SHARED_DEPLOYMENT', 'shared-a')
    try {
      expect(await originIn('app-a', 'https://efp-a.example')).toBe('https://efp-a.example')
      expect(await originIn('app-b', 'https://efp-b.example')).toBe('https://efp-b.example')
      expect(apps.origin()).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('a trail label object that throws is logged and skipped, never thrown', () => {
    const warned: unknown[] = []
    const owned: string[] = []
    const ctx = {
      app: { cron: { schedule() {}, unschedule() {}, annotate() {} } } as never,
      logger: {
        info() {},
        warn: (...a: unknown[]) => warned.push(a),
        error() {},
        debug() {}
      } as never,
      database: {} as never
    }
    const m = registrationMembers('t', ctx, {
      note: () => {},
      own: (kind) => owned.push(kind),
      cronPrefix: 't:'
    })
    const hostile = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('boom')
        }
      }
    )
    expect(() => m.partners?.registerTrailLabels?.(hostile as never)).not.toThrow()
    expect(warned).toHaveLength(1)
    expect(owned).not.toContain('partner_trail_labels')
  })

  it('the loader says it provides ctx.apps before any extension is imported', () => {
    expect(coreProvidesApps()).toBe(true)
  })
})
