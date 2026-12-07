import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { following } from './follow-person'
import { followKeyOf, PartnerPortalsView, type PartnerPortalWorkspace } from './partner-portal'

const ws = (orgs: PartnerPortalWorkspace['traffic']['orgs']): PartnerPortalWorkspace[] => [
  {
    workspace_id: 'w1',
    workspace_name: 'Suppliers',
    noun: { one: 'Vendor', many: 'vendors' },
    traffic: { orgs }
  }
]
const ORG = {
  org_id: 'o1',
  org_name: 'Acme',
  people: 2,
  requests: 1234,
  p50_ms: 80,
  p95_ms: 1500,
  errors_4xx: 3,
  errors_5xx: 1,
  top_routes: [{ route: 'GET /api/partner/records/quotes/:id', n: 900, p95_ms: 300 }],
  persons: [
    {
      user_id: 'aaaaaaaa-0000-4000-8000-00000000000a',
      name: 'Ann Acme',
      requests: 1000,
      errors: 2,
      last_at: new Date().toISOString()
    }
  ]
}

afterEach(() => following.set(null))

describe('Partner portals lens', () => {
  it('lists organisations with request counts', () => {
    render(<PartnerPortalsView data={ws([ORG])} loading={false} span='5 min' />)
    expect(screen.getByText('Suppliers')).toBeTruthy()
    expect(screen.getByText('Acme')).toBeTruthy()
    expect(screen.getByText((1234).toLocaleString())).toBeTruthy()
    expect(screen.getByText(/1 5xx · 3 4xx/)).toBeTruthy()
  })

  it('Follow starts following u<ID>', () => {
    render(<PartnerPortalsView data={ws([ORG])} loading={false} span='5 min' />)
    fireEvent.click(screen.getByRole('button', { name: /Acme/ }))
    expect(screen.getByText('GET /api/partner/records/quotes/:id')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Follow Ann Acme' }))
    expect(following.get()).toEqual({
      key: 'uAAAAAAAA-0000-4000-8000-00000000000A',
      name: 'Ann Acme'
    })
    expect(followKeyOf('ab')).toBe('uAB')
  })

  it('empty window shows the empty state', () => {
    render(<PartnerPortalsView data={ws([])} loading={false} span='1 min' />)
    expect(screen.getByText('No requests from vendors in the last 1 min.')).toBeTruthy()
  })

  it('a frozen snapshot says the lens is not kept', () => {
    render(<PartnerPortalsView data={ws([ORG])} loading={false} frozen span='5 min' />)
    expect(screen.getByText(/Not kept in snapshots/)).toBeTruthy()
    expect(screen.queryByText('Acme')).toBeNull()
  })
})
