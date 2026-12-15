// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../context'
import { registerLayoutSlot } from '../lib/layout-slots'
import { ItemEditForm } from './ItemEditForm'
import type { ActiveLayoutData, CMSField, FieldGroup } from './item-edit/types'

// Extension slots (`__ext_<key>__`) placed IN a section or tab render inside it at their sort;
// group_key null stays a top-level card. Summary mode renders them too. A key no extension
// registered in this app renders nothing (FA program 2026-12-15: the PO reconcile panel sat
// first on every PO form and the FA vendors panel rendered below the tabs on every tab).
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

registerLayoutSlot({
  key: 'in-section',
  mount(el) {
    el.textContent = 'section panel'
  }
})
registerLayoutSlot({
  key: 'in-tab',
  mount(el) {
    el.textContent = 'tab panel'
  }
})
registerLayoutSlot({
  key: 'on-top',
  mount(el) {
    el.textContent = 'top panel'
  }
})

function field(name: string, group_key: string, sort: number): CMSField {
  return {
    field: name,
    type: 'string',
    interface: 'input',
    label: name,
    required: false,
    hidden: false,
    readonly: false,
    sort,
    group_key,
    options: null,
    computed_formula: null,
    computed_type: null,
    note: null,
    placeholder: null,
    repeater_schema: null,
    dependency_config: null,
    layout_assigned: true
  }
}

const GROUPS: FieldGroup[] = [
  { id: 1, key: 'main', label: 'Main', type: 'section', icon: null, sort: 0, is_collapsed: false },
  {
    id: 2,
    key: 'only_ext',
    label: null as unknown as string,
    type: 'section',
    icon: null,
    sort: 1,
    is_collapsed: false,
    hide_when_empty: true
  },
  {
    id: 3,
    key: 'holder',
    label: 'Holder',
    type: 'container',
    icon: null,
    sort: 2,
    is_collapsed: false
  },
  {
    id: 4,
    key: 'plan',
    label: 'Plan',
    type: 'tab',
    icon: null,
    sort: 0,
    is_collapsed: false,
    container_id: 3
  } as FieldGroup
]
const FIELDS = [
  field('a', 'main', 0),
  field('b', 'main', 2),
  field('c', 'plan', 0),
  field('d', 'plan', 2)
]
const LAYOUT: ActiveLayoutData = {
  layout: {
    id: 7,
    name: 'Order form',
    tab_mode: null,
    validate_before_next: false,
    summary_enabled: true,
    summary_show_all: false,
    ai_enabled: false
  },
  groups: GROUPS,
  assignments: [
    ...FIELDS.map((f) => ({
      field: f.field,
      sort: f.sort,
      group_key: f.group_key,
      is_visible: true
    })),
    { field: '__ext_in-section__', sort: 1, group_key: 'main', is_visible: true, col_span: 12 },
    { field: '__ext_nobody__', sort: 0, group_key: 'only_ext', is_visible: true, col_span: 12 },
    { field: '__ext_in-tab__', sort: 1, group_key: 'plan', is_visible: true, col_span: 12 },
    { field: '__ext_on-top__', sort: 5, group_key: null, is_visible: true, col_span: 12 }
  ] as ActiveLayoutData['assignments'],
  ungrouped_sort: 99
}

function makeClient(layout: ActiveLayoutData) {
  return {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: { _method?: string; _path: string }) => {
      const p = cmd._path
      if (p === '/collection-layouts/active') return { data: layout }
      if (p.startsWith('/field-config/orders')) return { data: FIELDS }
      if (p === '/collections/orders')
        return { data: { display_name: 'Orders', read_mode_toggle: true } }
      if (p.startsWith('/collection-layouts/summary/')) return { data: null }
      if (p === '/items/orders/1') return { data: { id: 1, a: 'A', b: 'B', c: 'C', d: 'D' } }
      if ((cmd._method ?? 'GET').toUpperCase() !== 'GET') return { data: null }
      return { data: [] }
    })
  }
}

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}
const g = globalThis as Record<string, unknown>
g.ResizeObserver ??= NoopObserver
g.IntersectionObserver ??= NoopObserver
window.matchMedia ??= ((q: string) => ({
  matches: false,
  media: q,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false
})) as typeof window.matchMedia
Element.prototype.scrollIntoView ??= () => {}
g.CSS ??= { escape: (v: string) => v }

let root: Root
let host: HTMLDivElement
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  window.localStorage.clear()
})

async function settle(until: () => boolean) {
  for (let i = 0; i < 100 && !until(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
}

async function mount(layout: ActiveLayoutData = LAYOUT) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={makeClient(layout) as never}>
          <ItemEditForm collection='orders' itemId='1' documentTitle={false} />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  await settle(() => !!host.querySelector('[data-ext-slot="in-section"]'))
}

const sectionOf = (el: Element | null) =>
  el?.closest('[data-section-key]')?.getAttribute('data-section-key')

describe('extension slots placed in a group', () => {
  it('render inside their section, between the fields at their sort', async () => {
    await mount()
    const slot = host.querySelector('[data-ext-slot="in-section"]')
    expect(slot?.textContent).toBe('section panel')
    expect(sectionOf(slot)).toBe('main')
    const main = host.querySelector('[data-section-key="main"]') as HTMLElement
    const html = main.innerHTML
    const at = (needle: string) => html.indexOf(needle)
    expect(at('data-ext-slot="in-section"')).toBeGreaterThan(at('data-field="a"'))
    expect(at('data-ext-slot="in-section"')).toBeLessThan(at('data-field="b"'))
  })

  it('render in the tab body of a container, among that tab’s fields', async () => {
    await mount()
    await settle(() => !!host.querySelector('[data-ext-slot="in-tab"]'))
    const slot = host.querySelector('[data-ext-slot="in-tab"]')
    expect(slot?.textContent).toBe('tab panel')
    // never a top-level card of its own
    expect(slot?.closest('[data-section-key], .rounded-xl')).not.toBeNull()
  })

  it('group_key null stays a top-level card', async () => {
    await mount()
    await settle(() => !!host.querySelector('[data-ext-slot="on-top"]'))
    const slot = host.querySelector('[data-ext-slot="on-top"]')
    expect(slot?.textContent).toBe('top panel')
    expect(slot?.closest('[data-section-key]')).toBeNull()
  })

  it('a key no extension registered renders nothing on the record page', async () => {
    await mount()
    expect(host.querySelector('[data-ext-slot-missing]')).toBeNull()
    expect(host.textContent).not.toContain('no extension has registered')
    // hide_when_empty counts registered slots only: a section holding only an unregistered
    // one is empty here, so it is not drawn as an empty card
    expect(host.querySelector('[data-section-key="only_ext"]')).toBeNull()
  })

  it('tab mode: a slot in a top-level section renders in the General tab', async () => {
    const layout: ActiveLayoutData = {
      ...LAYOUT,
      layout: { ...(LAYOUT.layout as ActiveLayoutData['layout'] & object), tab_mode: 'tabs' },
      groups: [GROUPS[0], { ...(GROUPS[3] as FieldGroup), container_id: null } as FieldGroup],
      assignments: LAYOUT.assignments.filter(
        (a) => a.field !== '__ext_nobody__' && a.field !== '__ext_on-top__'
      )
    }
    await mount(layout)
    await settle(() => !!host.querySelector('[data-tab-pane="__general__"]'))
    const pane = host.querySelector('[data-tab-pane="__general__"]') as HTMLElement
    expect(pane).not.toBeNull()
    const slot = pane.querySelector('[data-ext-slot="in-section"]')
    expect(slot?.textContent).toBe('section panel')
    const html = pane.innerHTML
    const at = (needle: string) => html.indexOf(needle)
    expect(at('data-ext-slot="in-section"')).toBeGreaterThan(at('data-field="a"'))
    expect(at('data-ext-slot="in-section"')).toBeLessThan(at('data-field="b"'))
  })

  it('a section holding only a registered slot is shown (hide_when_empty)', async () => {
    const layout = {
      ...LAYOUT,
      assignments: LAYOUT.assignments
        .map((a) => (a.field === '__ext_nobody__' ? { ...a, field: '__ext_on-top__' } : a))
        .filter((a, i, all) => all.findIndex((x) => x.field === a.field) === i)
    }
    await mount(layout)
    await settle(() => !!host.querySelector('[data-section-key="only_ext"] [data-ext-slot]'))
    expect(
      host.querySelector('[data-section-key="only_ext"] [data-ext-slot="on-top"]')
    ).not.toBeNull()
  })

  it('Summary mode renders slots in their group and at the top level', async () => {
    await mount()
    const toggle = host.querySelector('[data-summary-mode-option="summary"]') as HTMLElement | null
    expect(toggle).not.toBeNull()
    await act(async () => toggle?.click())
    await settle(() => !!host.querySelector('[data-read-live-slots] [data-ext-slot="in-section"]'))
    expect(host.querySelector('[data-ext-slot="in-section"]')?.textContent).toBe('section panel')
    expect(host.querySelector('[data-ext-slot="in-tab"]')?.textContent).toBe('tab panel')
    expect(host.querySelector('[data-ext-slot="on-top"]')?.textContent).toBe('top panel')
    expect(host.querySelector('[data-ext-slot-missing]')).toBeNull()
  })
})
