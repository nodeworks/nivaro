// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { registerLayoutSlot } from '../../lib/layout-slots'
import { LayoutDesignContext } from '../layout-editor/design-context'
import { ExtLayoutSlot } from './ExtLayoutSlot'
import { GroupSection } from './GroupSection'
import type { CMSField, FieldGroup, RenderFieldProps, SlotAssignment } from './types'

// Extension slots placed in a group render inside it at their sort (FA program 2026-12-15:
// the PO reconcile panel and the FA vendors panel live in a section / tab of the record form).
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

const client = { getToken: () => null, request: vi.fn(async () => ({ data: null })) }
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const wrap = (node: React.ReactNode) => (
  <QueryClientProvider client={queryClient}>
    <NivaroProvider client={client as never}>{node}</NivaroProvider>
  </QueryClientProvider>
)

registerLayoutSlot({
  key: 'test-panel',
  mount(el, props) {
    el.textContent = `panel for ${props.collection} ${props.itemId}`
  }
})

const slot = (field: string, sort: number, group: string | null = 'fa'): SlotAssignment =>
  ({ field, group_key: group, sort, col_span: 12 }) as unknown as SlotAssignment

const renderField = ({ field }: RenderFieldProps) => (
  <span data-testid={`f-${field.field}`}>{field.field}</span>
)

function section(fields: CMSField[], exts: SlotAssignment[], g: Partial<FieldGroup> = {}) {
  return wrap(
    <GroupSection
      group={{
        id: 1,
        key: 'fa',
        label: null as unknown as string,
        type: 'section',
        icon: null,
        sort: 1,
        is_collapsed: false,
        ...g
      }}
      fields={fields}
      draft={{}}
      onChange={() => {}}
      relations={[]}
      collection='workflows'
      itemId='7'
      errors={{}}
      visibleFields={new Set(fields.map((f) => f.field))}
      lockedFields={new Set()}
      renderField={renderField}
      isNew={false}
      fieldValues={fields.map(() => null)}
      extAssignments={exts}
    />
  )
}

describe('extension slots in a group', () => {
  it('renders inside the section, at its sort among the fields', () => {
    const fields = [
      { field: 'a', type: 'string', hidden: false, options: null, sort: 0 },
      { field: 'b', type: 'string', hidden: false, options: null, sort: 2 }
    ] as unknown as CMSField[]
    act(() => root.render(section(fields, [slot('__ext_test-panel__', 1)])))
    const order = [...host.querySelectorAll('[data-testid], [data-ext-slot]')].map(
      (el) => el.getAttribute('data-testid') ?? el.getAttribute('data-ext-slot')
    )
    expect(order).toEqual(['f-a', 'test-panel', 'f-b'])
    expect(host.querySelector('[data-ext-slot]')?.textContent).toBe('panel for workflows 7')
  })

  it('a section holding only an extension slot is not hidden (hide_when_empty included)', () => {
    act(() => root.render(section([], [slot('__ext_test-panel__', 0)], { hide_when_empty: true })))
    expect(host.querySelector('[data-section-key="fa"]')).not.toBeNull()
    expect(host.querySelector('[data-ext-slot="test-panel"]')).not.toBeNull()
  })
})

describe('ExtLayoutSlot with no registered panel', () => {
  it('renders nothing on the record page', () => {
    act(() =>
      root.render(<ExtLayoutSlot slotKey='nobody-here' collection='c' itemId='1' draft={{}} />)
    )
    expect(host.innerHTML).toBe('')
  })

  it('keeps a placeholder in the layout editor', () => {
    act(() =>
      root.render(
        <LayoutDesignContext.Provider value={{} as never}>
          <ExtLayoutSlot slotKey='nobody-here' collection='c' itemId='1' draft={{}} />
        </LayoutDesignContext.Provider>
      )
    )
    expect(host.querySelector('[data-ext-slot-missing="nobody-here"]')).not.toBeNull()
  })
})
