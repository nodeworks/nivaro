import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { compareGroups, extensionLabel, permissionGroupOf } from './groups'

// Every key core registers (api/src/services/core-permissions/*.ts declares each as
// `export const X = 'core.<area>.<name>'`), read as text so the shared package never imports
// API code.
const CORE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../api/src/services/core-permissions'
)

function coreKeys(): string[] {
  const keys = new Set<string>()
  for (const f of readdirSync(CORE_DIR)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue
    const src = readFileSync(join(CORE_DIR, f), 'utf8')
    for (const m of src.matchAll(/['`](core\.[a-z0-9_]+\.[a-z0-9_]+)['`]/g)) keys.add(m[1])
  }
  return [...keys].sort()
}

describe('permissionGroupOf', () => {
  it('puts every registered core key in a named purpose group, never Other', () => {
    const keys = coreKeys()
    expect(keys.length).toBeGreaterThan(40)
    const homeless = keys.filter((key) => permissionGroupOf({ key, source: 'core' }).id === 'other')
    expect(homeless).toEqual([])
  })

  it('groups core keys by area', () => {
    const g = (key: string) => permissionGroupOf({ key, source: 'core' }).label
    expect(g('core.records.merge')).toBe('Records & data')
    expect(g('core.exports.unlimited')).toBe('Records & data')
    expect(g('core.workflow.force_move')).toBe('Workflow & approvals')
    expect(g('core.ai.ask')).toBe('AI')
    expect(g('core.forms.create_public')).toBe('Communication')
    expect(g('core.traffic_map.view')).toBe('Reports & dashboards')
    expect(g('core.api_keys.create_own')).toBe('Integrations')
    expect(g('core.support.work_desk')).toBe('People & access')
    expect(g('core.help_videos.author')).toBe('Operations')
    expect(g('core.unheard_of.thing')).toBe('Other')
  })

  it('gives each extension its own group in plain words, custom keys Custom, the rest Other', () => {
    expect(
      permissionGroupOf({ key: 'efp.pub_request', source: 'extension', extension_id: 'efp-ops' })
    ).toEqual({ id: 'ext:efp-ops', label: 'EFP', order: 100 })
    expect(permissionGroupOf({ key: 'billing.view', source: 'extension' }).label).toBe('Billing')
    expect(permissionGroupOf({ key: 'custom.reviewers', source: 'custom' }).label).toBe('Custom')
    expect(permissionGroupOf({ key: 'odd', source: 'core' }).label).toBe('Other')
    expect(extensionLabel('cloud-billing-portal')).toBe('Cloud Billing Portal')
  })

  it('orders core purposes first, then extensions A–Z, Custom, Other', () => {
    const order = [
      permissionGroupOf({ key: 'x', source: 'core' }),
      permissionGroupOf({ key: 'custom.a', source: 'custom' }),
      permissionGroupOf({ key: 'z.a', source: 'extension', extension_id: 'zeta' }),
      permissionGroupOf({ key: 'e.a', source: 'extension', extension_id: 'efp-ops' }),
      permissionGroupOf({ key: 'core.ai.ask', source: 'core' }),
      permissionGroupOf({ key: 'core.records.merge', source: 'core' })
    ]
      .sort(compareGroups)
      .map((g) => g.label)
    expect(order).toEqual(['Records & data', 'AI', 'EFP', 'Zeta', 'Custom', 'Other'])
  })
})
