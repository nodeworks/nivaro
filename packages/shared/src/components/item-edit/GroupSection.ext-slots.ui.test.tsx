// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { registerLayoutSlot } from '../../lib/layout-slots'
import { GroupSection } from './GroupSection'
import type { CMSField, FieldGroup, RenderFieldProps, SlotAssignment } from './types'

// hide_when_empty counts only extension slots an extension registered in this app: an
// unregistered key draws nothing (ExtLayoutSlot), so it must not hold an empty section open.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

registerLayoutSlot({
  key: 'gs-live',
  mount(el) {
    el.textContent = 'live panel'
  }
})

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const client = { getToken: () => null, request: vi.fn(async () => ({ data: null })) }
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const group: FieldGroup = {
  id: 1,
  key: 'extra',
  label: 'Extra',
  type: 'section',
  icon: null,
  sort: 1,
  is_collapsed: false,
  hide_when_empty: true
}
const fields = [
  { field: 'note', type: 'string', hidden: false, options: null }
] as unknown as CMSField[]
const renderField = ({ field }: RenderFieldProps) => <span data-testid={`f-${field.field}`} />
const slot = (key: string) =>
  ({
    field: `__ext_${key}__`,
    sort: 1,
    group_key: 'extra',
    is_visible: true,
    col_span: 12
  }) as SlotAssignment

async function render(ext: SlotAssignment[]) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <NivaroProvider client={client as never}>
          <GroupSection
            group={group}
            fields={fields}
            draft={{ note: null }}
            onChange={() => {}}
            relations={[]}
            collection='orders'
            itemId='1'
            errors={{}}
            visibleFields={new Set(['note'])}
            lockedFields={new Set()}
            renderField={renderField}
            isNew={false}
            fieldValues={[null]}
            extAssignments={ext}
          />
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
}

describe('GroupSection hide_when_empty with extension slots', () => {
  it('an unregistered slot does not keep an empty section open', async () => {
    await render([slot('nobody-registered')])
    expect(host.textContent).not.toContain('Extra')
  })

  it('a registered slot does', async () => {
    await render([slot('gs-live')])
    expect(host.textContent).toContain('Extra')
    expect(host.querySelector('[data-ext-slot="gs-live"]')?.textContent).toBe('live panel')
  })
})
