// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../context'
import { registerHostDisplay } from '../lib/host-displays'
import { firstTabOf, firstTabPatch, placeFirstTab } from '../lib/layout-resolve'
import { ItemEditForm } from './ItemEditForm'
import type { ActiveLayoutData, CMSField, FieldGroup } from './item-edit/types'

// Tab mode's first tab (conditions.first_tab): with `sections: true` the first tab
// renders the layout's section cards and panels as section mode does, under the
// layout's own name for it; every other tab holds its own fields only. Without the
// setting the first tab is today's "General": every section's fields in one grid, and
// the panels under every tab.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

function group(
  id: number,
  key: string,
  type: FieldGroup['type'],
  sort: number,
  over: Partial<FieldGroup> = {}
): FieldGroup {
  return { id, key, label: key, type, icon: null, sort, is_collapsed: false, ...over }
}

const GROUPS: FieldGroup[] = [
  group(1, 'round', 'section', 0, { label: 'Round', form_width: 'half' }),
  group(2, 'terms', 'section', 1, { label: 'Quote terms', form_width: 'half' }),
  group(3, 'lines_tab', 'tab', 5, { label: 'Lines' })
]
// `u` is an Ungrouped required field the record leaves empty.
const FIELDS = [
  field('a', 'round', 0),
  field('b', 'terms', 0),
  field('l', 'lines_tab', 0),
  // Empty on the record: a read-only note under the lines (EFP bid "Changes").
  field('c', 'lines_tab', 1),
  { ...field('u', '', 2), group_key: null, required: true }
]

// A host block placed on the Lines tab by a test (cleared after each).
let EXTRA: CMSField[] = []
// Groups a test adds (cleared after each).
let EXTRA_GROUPS: FieldGroup[] = []

function layout(
  conditions: unknown,
  overrides: Record<string, Record<string, unknown>> = {}
): ActiveLayoutData {
  return {
    layout: {
      id: 9,
      name: 'Bid form',
      tab_mode: 'tabs',
      validate_before_next: false,
      summary_enabled: false,
      summary_show_all: false,
      ai_enabled: false,
      conditions
    } as ActiveLayoutData['layout'],
    groups: [...GROUPS, ...EXTRA_GROUPS],
    assignments: [
      ...[...FIELDS, ...EXTRA].map((f) => ({
        field: f.field,
        sort: f.sort,
        group_key: f.group_key,
        is_visible: true,
        overrides: overrides[f.field] ? JSON.stringify(overrides[f.field]) : null
      })),
      {
        field: '__comments__',
        sort: 3,
        group_key: null,
        is_visible: true,
        label_override: 'Bid notes'
      }
    ] as ActiveLayoutData['assignments'],
    ungrouped_sort: 99
  }
}

let LAYOUT = layout(null)

function makeClient() {
  return {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: { _method?: string; _path: string }) => {
      const p = cmd._path
      if (p === '/collection-layouts/active') return { data: LAYOUT }
      if (p === '/users/me') return { data: { role: 'r-vendor-desk' } }
      if (p === '/field-config/bids' || p === '/field-config/bids/project')
        return { data: [...FIELDS, ...EXTRA] }
      if (p === '/collections/bids') return { data: { display_name: 'Bids' } }
      if (p === '/items/bids/1') return { data: { id: 1, a: 'A', b: 'B', l: 'L' } }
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

// Wide enough for half sections to pair (jsdom lays nothing out).
const realRect = HTMLElement.prototype.getBoundingClientRect
let root: Root
let host: HTMLDivElement
beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.hasAttribute('data-section-stack'))
      return { width: 1000, height: 0, top: 0, left: 0, right: 0, bottom: 0 } as DOMRect
    return realRect.call(this)
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  HTMLElement.prototype.getBoundingClientRect = realRect
  window.localStorage.clear()
  window.history.replaceState(null, '', '/')
  EXTRA = []
  EXTRA_GROUPS = []
  LAYOUT = layout(null)
})

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })

async function mount(props: Partial<Parameters<typeof ItemEditForm>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={makeClient() as never}>
          <ItemEditForm collection='bids' itemId='1' documentTitle={false} {...props} />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  for (let i = 0; i < 80 && !host.querySelector('[data-tab-key="lines_tab"]'); i++) await wait(10)
  await wait(300)
}

const tab = (key: string) => host.querySelector<HTMLButtonElement>(`[data-tab-key="${key}"]`)
const sectionCard = (key: string) => host.querySelector(`[data-section-key="${key}"]`)
const fieldEl = (name: string) => host.querySelector(`[data-field="${name}"]`)
const notesShown = () => (host.textContent ?? '').includes('Bid notes')

async function openTab(key: string) {
  await act(async () => tab(key)?.click())
  await wait(50)
}

describe('tab mode first tab', () => {
  it('without the setting: "General" flattens the sections and panels show under every tab', async () => {
    await mount()
    await openTab('__general__')
    expect(tab('__general__')?.textContent).toBe('General')
    expect(fieldEl('a')).not.toBeNull()
    expect(fieldEl('b')).not.toBeNull()
    // One grid: no section cards.
    expect(sectionCard('round')).toBeNull()
    expect(sectionCard('terms')).toBeNull()
    expect(notesShown()).toBe(true)
    await openTab('lines_tab')
    expect(fieldEl('l')).not.toBeNull()
    expect(notesShown()).toBe(true)
  })

  it('with sections: the first tab keeps its name, section cards and panels', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    await mount()
    await openTab('__general__')
    expect(tab('__general__')?.textContent).toBe('Details')
    expect(sectionCard('round')).not.toBeNull()
    expect(sectionCard('terms')).not.toBeNull()
    expect(sectionCard('round')?.contains(fieldEl('a'))).toBe(true)
    // Half sections pair as in section mode.
    const pair = sectionCard('round')?.closest('[data-form-row]')
    expect(pair).not.toBeNull()
    expect(sectionCard('terms')?.closest('[data-form-row]')).toBe(pair)
    expect(notesShown()).toBe(true)
    // The first tab is first in the strip.
    const keys = [...host.querySelectorAll('[data-tab-key]')].map((el) =>
      el.getAttribute('data-tab-key')
    )
    expect(keys).toEqual(['__general__', 'lines_tab'])
  })

  it('with sections: other tabs hold their own fields and no panels', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    await mount()
    await openTab('lines_tab')
    expect(fieldEl('l')).not.toBeNull()
    expect(fieldEl('a')).toBeNull()
    expect(sectionCard('round')).toBeNull()
    expect(notesShown()).toBe(false)
  })

  it('with sections: a failed save on another tab jumps to an Ungrouped field on the first tab', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    let save: (() => void) | null = null
    await mount({ registerSaveHandler: (fn) => (save = fn) })
    await openTab('lines_tab')
    expect(fieldEl('u')).toBeNull()
    await act(async () => save?.())
    await wait(700)
    expect(fieldEl('u')).not.toBeNull()
    expect(sectionCard('round')).not.toBeNull()
    expect(tab('__general__')?.className).toContain('text-primary')
    // The error dot sits on the first tab, not on Lines.
    expect(tab('__general__')?.querySelector('.bg-destructive')).not.toBeNull()
    expect(tab('lines_tab')?.querySelector('.bg-destructive')).toBeNull()
  })

  it("a name alone renames the first tab and keeps today's single grid", async () => {
    LAYOUT = layout({ first_tab: { label: 'Details' } })
    await mount()
    await openTab('__general__')
    expect(tab('__general__')?.textContent).toBe('Details')
    expect(sectionCard('round')).toBeNull()
    expect(fieldEl('a')).not.toBeNull()
  })
})

// first_tab.after (2026-12-10): the first tab may follow another tab, so a host's Overview
// tab can lead the strip (EFP bids: Overview | Vendor | Details | Lines).
describe('tab mode first tab position', () => {
  const active = (key: string) => tab(key)?.className.includes('text-primary') ?? false
  const order = () =>
    [...host.querySelectorAll('[data-tab-key]')].map((el) => el.getAttribute('data-tab-key'))

  it('after a tab: the strip puts it there and the form opens on the tab that leads', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true, after: 'lines_tab' } })
    window.localStorage.setItem('nvr_tab_bids', '__general__')
    await mount()
    expect(order()).toEqual(['lines_tab', '__general__'])
    expect(active('lines_tab')).toBe(true)
    await openTab('__general__')
    expect(sectionCard('round')).not.toBeNull()
  })

  it('after a tab the layout no longer has: it leads as before', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true, after: 'gone_tab' } })
    await mount()
    expect(order()).toEqual(['__general__', 'lines_tab'])
  })
})

describe('host blocks and onLayoutFields', () => {
  it('a host block draws bare across its tab: no label row, no input box', async () => {
    registerHostDisplay(
      'test-panel',
      ({ itemId }) => <div data-test-panel>{`panel for ${itemId}`}</div>,
      { block: true, label: 'Test panel' }
    )
    EXTRA = [
      {
        ...field('__host_test-panel__', 'lines_tab', 2),
        interface: 'host-display',
        label: 'Value',
        readonly: true,
        options: { col_span: 12, host_key: 'test-panel' }
      } as CMSField
    ]
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    await mount()
    await openTab('lines_tab')
    const block = host.querySelector('[data-host-block="__host_test-panel__"]')
    expect(block?.textContent).toBe('panel for 1')
    // No field chrome: no label row or the value box of a host display row.
    expect(block?.closest('[data-field-interface]')).toBeNull()
    expect(host.querySelector('[data-host-display="__host_test-panel__"]')).toBeNull()
    expect((host.textContent ?? '').includes('Value')).toBe(false)
  })

  it('a tab holding only blocks drops its own card; a mixed one keeps it', async () => {
    registerHostDisplay('test-panel', () => <div data-test-panel>panel</div>, {
      block: true,
      label: 'Test panel'
    })
    const block = (f: string, g: string, sort: number) =>
      ({
        ...field(f, g, sort),
        field: '__host_test-panel__',
        interface: 'host-display',
        readonly: true,
        options: { col_span: 12, host_key: 'test-panel' }
      }) as CMSField
    EXTRA_GROUPS = [group(4, 'panel_tab', 'tab', 6, { label: 'Panel' })]
    EXTRA = [block('__host_test-panel__', 'panel_tab', 0)]
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    await mount()
    await openTab('panel_tab')
    expect(host.querySelector('[data-tab-pane="panel_tab"]')?.className).not.toContain('border')
    await openTab('lines_tab')
    expect(host.querySelector('[data-tab-pane="lines_tab"]')?.className).toContain('border')
  })

  it('a section holding only blocks keeps its title, not its card', async () => {
    registerHostDisplay('test-panel', () => <div data-test-panel>panel</div>, {
      block: true,
      label: 'Test panel'
    })
    const block = (f: string, g: string, sort: number) =>
      ({
        ...field(f, g, sort),
        field: '__host_test-panel__',
        interface: 'host-display',
        readonly: true,
        options: { col_span: 12, host_key: 'test-panel' }
      }) as CMSField
    EXTRA_GROUPS = [group(5, 'panel_sec', 'section', 2, { label: 'Panel section' })]
    EXTRA = [block('__host_test-panel__', 'panel_sec', 0)]
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    await mount()
    const sec = host.querySelector('[data-section-key="panel_sec"]')
    expect(sec?.hasAttribute('data-blocks-only')).toBe(true)
    expect(sec?.className).not.toContain('border')
    expect(host.querySelector('[data-section-key="round"]')?.hasAttribute('data-blocks-only')).toBe(
      false
    )
  })

  it('onLayoutFields hands the host what the form places, once it is known', async () => {
    const seen: string[][] = []
    await mount({ onLayoutFields: (f) => seen.push(f) })
    expect(seen.at(-1)).toEqual(['__comments__', 'a', 'b', 'c', 'l', 'u'])
  })
})

describe('placeFirstTab', () => {
  const t = (key: string) => ({ key })
  it('leads without `after`, follows the named tab, leads when the name matches none', () => {
    expect(placeFirstTab([t('a'), t('b')], t('g'), null).map((x) => x.key)).toEqual(['g', 'a', 'b'])
    expect(placeFirstTab([t('a'), t('b')], t('g'), 'a').map((x) => x.key)).toEqual(['a', 'g', 'b'])
    expect(placeFirstTab([t('a'), t('b')], t('g'), 'b').map((x) => x.key)).toEqual(['a', 'b', 'g'])
    expect(placeFirstTab([t('a')], t('g'), 'zz').map((x) => x.key)).toEqual(['g', 'a'])
    expect(placeFirstTab([t('a')], null, 'a').map((x) => x.key)).toEqual(['a'])
  })
})

// A layout with first_tab opens a record on its first tab every time (Rob 2026-12-03:
// a reopened bid landed on Lines); only ?step= picks another. Other layouts remember.
describe('tab mode opening tab', () => {
  const active = (key: string) => tab(key)?.className.includes('text-primary') ?? false

  it('with first_tab: opens on the first tab although Lines was open last time', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    window.localStorage.setItem('nvr_tab_bids', 'lines_tab')
    await mount()
    expect(active('__general__')).toBe(true)
    expect(active('lines_tab')).toBe(false)
    expect(sectionCard('round')).not.toBeNull()
    // A click still switches, and is remembered as before.
    await openTab('lines_tab')
    expect(active('lines_tab')).toBe(true)
    expect(window.localStorage.getItem('nvr_tab_bids')).toBe('lines_tab')
  })

  it('with a first-tab name alone: also opens on the first tab', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details' } })
    window.localStorage.setItem('nvr_tab_bids', 'lines_tab')
    await mount()
    expect(active('__general__')).toBe(true)
  })

  it('with first_tab: an explicit ?step= still opens that tab', async () => {
    LAYOUT = layout({ first_tab: { label: 'Details', sections: true } })
    window.history.replaceState(null, '', '/?step=lines_tab')
    await mount()
    expect(active('lines_tab')).toBe(true)
    expect(fieldEl('l')).not.toBeNull()
  })

  it('without first_tab: the remembered tab opens, as today', async () => {
    window.localStorage.setItem('nvr_tab_bids', 'lines_tab')
    await mount()
    expect(active('lines_tab')).toBe(true)
    expect(active('__general__')).toBe(false)
  })
})

// Placement overrides.hide_when_empty (Rob 2026-12-03: a new bid's Lines tab showed
// "Changes" and two dashes under the grid): the field shows only while it has a value.
describe('placement hide_when_empty', () => {
  const FT = { first_tab: { label: 'Details', sections: true } }
  it('without it an empty field shows as today', async () => {
    LAYOUT = layout(FT)
    await mount()
    await openTab('lines_tab')
    expect(fieldEl('c')).not.toBeNull()
  })
  it('an empty field with it takes no space; a filled one still shows', async () => {
    LAYOUT = layout(FT, { c: { hide_when_empty: true }, l: { hide_when_empty: true } })
    await mount()
    await openTab('lines_tab')
    expect(fieldEl('c')).toBeNull()
    expect(fieldEl('l')).not.toBeNull()
  })
  it('a required field always shows, even empty', async () => {
    LAYOUT = layout(FT, { u: { hide_when_empty: true } })
    await mount()
    await openTab('__general__')
    expect(fieldEl('u')).not.toBeNull()
  })
})

// A lock condition may carry its own words (Rob 2026-12-03: "Lines are locked while the bid
// is with the vendor"); without them the generic sentence stays.
describe('lock condition reason', () => {
  const withLock = (cond: Record<string, unknown>) => {
    const l = layout({ first_tab: { label: 'Details', sections: true } })
    l.assignments = l.assignments.map((a) =>
      a.field === 'a' ? { ...a, lock_conditions: JSON.stringify([cond]) } : a
    )
    return l
  }
  const reasonOf = () =>
    fieldEl('a')
      ?.closest('[data-field]')
      ?.querySelector('[data-lock-reason]')
      ?.getAttribute('aria-label') ??
    host.querySelector('[data-lock-reason]')?.getAttribute('aria-label')
  it('a matching condition with a reason shows that reason', async () => {
    LAYOUT = withLock({
      type: 'role',
      role_ids: ['r-vendor-desk'],
      reason: ' Set by the vendor desk. '
    })
    await mount()
    await openTab('__general__')
    expect(reasonOf()).toBe('Set by the vendor desk.')
  })
  it('without a reason the generic sentence stays', async () => {
    LAYOUT = withLock({ type: 'role', role_ids: ['r-vendor-desk'] })
    await mount()
    await openTab('__general__')
    expect(reasonOf()).toBe('Locked for your role')
  })
})

describe('firstTabOf / firstTabPatch', () => {
  it('reads the setting, trimming the name; anything else reads as off', () => {
    expect(firstTabOf(null)).toEqual({ label: null, sections: false, after: null })
    expect(firstTabOf({ first_tab: { label: ' Details ', sections: true } })).toEqual({
      label: 'Details',
      sections: true,
      after: null
    })
    expect(firstTabOf('{"first_tab":{"sections":true}}')).toEqual({
      label: null,
      sections: true,
      after: null
    })
    expect(firstTabOf({ first_tab: { label: 3, sections: 'yes', after: 4 } })).toEqual({
      label: null,
      sections: false,
      after: null
    })
    expect(firstTabOf({ first_tab: { after: 'overview_tab' } }).after).toBe('overview_tab')
  })

  it('writes only what differs from today and keeps every other key', () => {
    expect(firstTabPatch({ role_ids: ['r'] }, { label: 'Details', sections: true })).toEqual({
      conditions: { role_ids: ['r'], first_tab: { label: 'Details', sections: true } }
    })
    expect(
      firstTabPatch({ first_tab: { sections: true } }, { label: '  ', sections: true })
    ).toEqual({ conditions: { first_tab: { sections: true } } })
    expect(
      firstTabPatch(
        { role_ids: ['r'], first_tab: { label: 'x' } },
        { label: null, sections: false }
      )
    ).toEqual({ conditions: { role_ids: ['r'] } })
    expect(firstTabPatch({ first_tab: { label: 'x' } }, { label: '', sections: false })).toEqual({
      conditions: null
    })
    // `after` alone is kept; clearing it drops it.
    expect(firstTabPatch(null, { label: null, sections: false, after: 'ov' })).toEqual({
      conditions: { first_tab: { after: 'ov' } }
    })
    expect(
      firstTabPatch(
        { first_tab: { after: 'ov', sections: true } },
        {
          label: null,
          sections: true,
          after: null
        }
      )
    ).toEqual({ conditions: { first_tab: { sections: true } } })
  })
})
