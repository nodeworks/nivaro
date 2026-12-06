import { describe, expect, it } from 'vitest'
import type { PartnerHost, PartnerOrg, PartnerView, PartnerWorkspace } from './api'
import { advancedSummary } from './CollectionsTab'
import { setupSteps } from './SetupTab'
import { shareCodeTip, shareSourceText } from './SharesTab'

const ws = (over: Partial<PartnerWorkspace> = {}): PartnerWorkspace => ({
  id: 'w1',
  name: 'Vendor portal',
  slug: 'vendor-portal',
  org_collection: 'vendors',
  frontend_origin: null,
  second_factor: 'app_or_email',
  partner_role: null,
  branding: {},
  ...over
})
const host = (over: Partial<PartnerHost> = {}): PartnerHost => ({
  id: 1,
  workspace_id: 'w1',
  hostname: 'portal.example.test',
  origin: null,
  status: 'pending',
  has_proof: false,
  created_at: null,
  ...over
})
const view = (over: Partial<PartnerView> = {}): PartnerView => ({
  collection: 'bids',
  readable: ['name'],
  writable: [],
  filterable: [],
  may_create: false,
  share_field: null,
  share_field_may: 'read',
  owner_field: null,
  parent_field: null,
  transitions: [],
  form_layout: null,
  ...over
})
const org = (status: 'active' | 'disabled' = 'active'): PartnerOrg => ({
  id: 'o1',
  workspace_id: 'w1',
  linked_item: '7',
  name: 'Cobalt Co',
  email_domains: [],
  status,
  created_at: null
})

describe('setup checklist', () => {
  it('a fresh portal has every step open, each pointing at the tab that fixes it', () => {
    const steps = setupSteps({ workspace: ws(), hosts: [], views: [], orgs: [], cloud: false })
    expect(steps.map((s) => [s.key, s.done, s.tab])).toEqual([
      ['address', false, 'hosts'],
      ['role', false, 'settings'],
      ['collections', false, 'collections'],
      ['companies', false, 'organisations']
    ])
  })

  it('an address is live only when active and keyed (or under Nivaro Cloud)', () => {
    const pending = setupSteps({
      workspace: ws(),
      hosts: [host({ status: 'active' })],
      views: [],
      orgs: [],
      cloud: false
    })
    expect(pending[0].done).toBe(false)
    expect(pending[0].detail).toMatch(/needs its security key/)
    const cloud = setupSteps({
      workspace: ws(),
      hosts: [host({ status: 'active' })],
      views: [],
      orgs: [],
      cloud: true
    })
    expect(cloud[0].done).toBe(true)
  })

  it('all done when live, role set, fields visible without warnings, and a company is active', () => {
    const steps = setupSteps({
      workspace: ws({ partner_role: 'r1' }),
      hosts: [host({ status: 'active', has_proof: true })],
      views: [view()],
      orgs: [org(), org('disabled')],
      cloud: false
    })
    expect(steps.every((s) => s.done)).toBe(true)
    expect(steps[3].title).toBe('1 company can use the portal')
  })

  it('a collection with warnings keeps its step open', () => {
    const steps = setupSteps({
      workspace: ws({ partner_role: 'r1' }),
      hosts: [],
      views: [view({ warnings: ['x'] })],
      orgs: [],
      cloud: false
    })
    expect(steps[2].done).toBe(false)
    expect(steps[2].detail).toMatch(/bids/)
  })
})

describe('plain share reasons', () => {
  it('says how a share came to be and when', () => {
    expect(shareSourceText({ source: 'code', createdAt: null })).toBe('Added automatically')
    expect(shareSourceText({ source: 'manual', createdAt: null })).toBe('Added by hand')
    expect(shareCodeTip('ext:efp-ops')).toBe('By the efp-ops extension')
    expect(shareCodeTip('flow:12')).toBe('By a flow')
  })
})

describe('Advanced summary', () => {
  it('reads as one plain line', () => {
    expect(advancedSummary(view(), 'manual')).toBe(
      "Shared by hand or automatically · partners can't change anything"
    )
    expect(
      advancedSummary(
        view({ share_field: 'vendor', writable: ['a', 'b'], may_create: true, transitions: ['t'] }),
        'field'
      )
    ).toBe('Shared by the vendor field · can change 2 fields · can add records · 1 step')
  })
})
