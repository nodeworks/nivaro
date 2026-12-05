import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { PartnerShare } from './api'

// The By record view lists what the server sends, including rows a sharing field gives
// (source 'field', id null, removable false): they read "From the <field> field", offer no
// "Stop sharing", and never key on the null id.

vi.mock('@/lib/api', () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const { ShareTable, shareFieldLabel } = await import('./SharesTab')

const row = (over: Partial<PartnerShare>): PartnerShare => ({
  id: 1,
  collection: 'quotes',
  item: '1',
  orgId: 'org-a',
  orgName: 'Acme Supply',
  may: 'read',
  source: 'manual',
  sourceRef: null,
  expiresAt: null,
  expired: false,
  createdBy: null,
  createdAt: null,
  removable: true,
  ...over
})

function renderTable(data: PartnerShare[], show: 'org' | 'record' = 'record') {
  const qc = new QueryClient()
  return render(
    <QueryClientProvider client={qc}>
      <ShareTable
        query={{ data, isLoading: false, isError: false, error: null, refetch: () => {} }}
        show={show}
      />
    </QueryClientProvider>
  )
}

describe('SharesTab By record', () => {
  it('a field-driven row says which field and offers no removal', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderTable([
      row({ id: 5, orgId: 'org-a' }),
      row({
        id: null,
        orgId: 'org-c',
        orgName: 'Cobalt Co',
        source: 'field',
        sourceRef: 'logistics',
        removable: false,
        may: 'edit'
      })
    ])
    const rows = screen.getAllByRole('row').slice(1)
    expect(rows).toHaveLength(2)
    const field = rows[1]
    expect(field.textContent).toContain('Cobalt Co')
    expect(field.textContent).toContain('From Logistics')
    expect(field.textContent).not.toContain('By hand')
    expect(field.querySelector('button')).toBeNull()
    expect(field.querySelector('[data-share-field-why]')?.textContent).toMatch(/Logistics/)
    // The manual row keeps its action.
    expect(rows[0].querySelector('button')).not.toBeNull()
    // No duplicate-key warning from a null id.
    expect(err.mock.calls.flat().join(' ')).not.toMatch(/same key/i)
    err.mockRestore()
  })

  it('prefers the server field label over the title-cased key', () => {
    expect(shareFieldLabel({ fieldLabel: 'Preferred Supplier', sourceRef: 'supplier_id' })).toBe(
      'Preferred Supplier'
    )
    expect(shareFieldLabel({ fieldLabel: null, sourceRef: 'from_supplier' })).toBe('From Supplier')
    expect(shareFieldLabel({ sourceRef: null })).toBe('Sharing field')
  })

  it('two field rows with a null id for different orgs both render', () => {
    renderTable([
      row({
        id: null,
        orgId: 'o1',
        orgName: 'One',
        source: 'field',
        sourceRef: 'f',
        removable: false
      }),
      row({
        id: null,
        orgId: 'o2',
        orgName: 'Two',
        source: 'field',
        sourceRef: 'f',
        removable: false
      })
    ])
    expect(screen.getAllByRole('row')).toHaveLength(3)
  })

  it('the empty state no longer says field rows are hidden', () => {
    renderTable([], 'record')
    expect(document.body.textContent).not.toMatch(/do not show here/)
    expect(document.body.textContent).toMatch(/No organisation sees this record/)
  })
})
