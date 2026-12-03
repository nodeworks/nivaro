// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../context'
import { ITEM_EDIT_PREVIEW, ItemEditForm } from './ItemEditForm'
import type { ActiveLayoutData, CMSField, CMSRelation } from './item-edit/types'

// `preview` (EFP Bids Task 12, "Preview PO Request"): a NEW record built elsewhere shows in its
// own form, every field locked, no Create (button or host save trigger), no draft stored or
// offered, and the errors it was handed shown on their fields — and kept.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function field(name: string, label: string, over: Partial<CMSField> = {}): CMSField {
  return {
    field: name,
    type: 'string',
    interface: 'input',
    label,
    required: false,
    hidden: false,
    readonly: false,
    sort: 0,
    group_key: 'main',
    options: null,
    computed_formula: null,
    computed_type: null,
    note: null,
    placeholder: null,
    repeater_schema: null,
    dependency_config: null,
    layout_assigned: true,
    ...over
  }
}

const LAYOUT: ActiveLayoutData = {
  layout: {
    id: 7,
    name: 'Order form',
    tab_mode: null,
    validate_before_next: false,
    summary_enabled: false,
    summary_show_all: false,
    ai_enabled: false
  },
  groups: [
    { id: 1, key: 'main', label: 'Main', type: 'section', icon: null, sort: 0, is_collapsed: false }
  ],
  assignments: [
    { field: 'title', sort: 0, group_key: 'main', is_visible: true },
    { field: 'notes', sort: 1, group_key: 'main', is_visible: true }
  ],
  ungrouped_sort: 99
}

const FIELD_CONFIG: CMSField[] = [
  field('title', 'Title', { sort: 0 }),
  field('notes', 'Notes', { sort: 1 })
]

type Cmd = {
  _method?: string
  _path: string
  _params?: Record<string, unknown>
  _body?: unknown
}

const TITLE_DEFAULT = {
  id: 1,
  collection: 'orders',
  field: 'title',
  value: 'Rush order',
  context: {},
  updated_at: '2026-10-28T10:00:00.000Z'
}
// Per-test fixture: what the form is configured with and extra server answers.
let fx: {
  layout?: ActiveLayoutData
  fieldConfig: CMSField[]
  relations: CMSRelation[]
  defaults: unknown[]
  fieldRules: unknown[]
  answer?: (cmd: Cmd) => unknown
} = { fieldConfig: FIELD_CONFIG, relations: [], defaults: [TITLE_DEFAULT], fieldRules: [] }
let serverDraft: unknown = null
function makeClient() {
  const calls: Cmd[] = []
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: Cmd) => {
      calls.push(cmd)
      const p = cmd._path
      const extra = fx.answer?.(cmd)
      if (extra !== undefined) return extra
      if (p === '/collection-layouts/active') return { data: fx.layout ?? LAYOUT }
      if (p === '/field-config/orders') return { data: fx.fieldConfig }
      if (p === '/data-model/relations/for/orders') return { data: fx.relations }
      if (p === '/field-rules') return { data: fx.fieldRules }
      if (p === '/collections/orders') return { data: { display_name: 'Orders' } }
      if (p === '/field-defaults/mine') return { data: fx.defaults }
      if (p === '/drafts/orders/new' && serverDraft) return { data: serverDraft }
      if ((cmd._method ?? 'GET').toUpperCase() !== 'GET') return { data: null }
      return { data: [] }
    })
  }
  return { client, calls }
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
  serverDraft = null
  fx = { fieldConfig: FIELD_CONFIG, relations: [], defaults: [TITLE_DEFAULT], fieldRules: [] }
  window.localStorage.clear()
})

async function settle(until: () => boolean) {
  for (let i = 0; i < 80 && !until(); i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
  }
  await act(async () => {
    await new Promise((r) => setTimeout(r, 1000))
  })
}

async function mountNew(
  initialValues: Record<string, unknown>,
  preview?: { errors?: Record<string, string> } | null
) {
  const { client, calls } = makeClient()
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let save: (() => void) | null = null
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <ItemEditAuthContext.Provider value={{ isAdmin: true, userId: 'u1' }}>
            <ItemEditForm
              collection='orders'
              documentTitle={false}
              initialValues={initialValues}
              registerSaveHandler={(fn) => {
                save = fn
              }}
              preview={preview}
            />
          </ItemEditAuthContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  return { calls, save: () => save?.() }
}

const input = (f: string) =>
  host.querySelector<HTMLInputElement>(`[data-field="${f}"] input, [data-field="${f}"] textarea`)
const createButton = () =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Create')
const writes = (calls: Cmd[]) =>
  calls.filter(
    (c) =>
      (c._method ?? 'GET').toUpperCase() !== 'GET' &&
      !/^\/(field-rules\/evaluate|collection-layouts\/)/.test(c._path)
  )

describe('ItemEditForm preview', () => {
  it('the package says it takes the prop', () => expect(ITEM_EDIT_PREVIEW).toBe(true))

  it('shows the values locked, no Create, and the errors it was handed', async () => {
    fx.defaults = []
    const { calls } = await mountNew(
      { title: 'BT26CR 139001 Rack add' },
      { errors: { notes: 'Required on the PO Request form, and Approve leaves it empty.' } }
    )
    await settle(() => input('title')?.value === 'BT26CR 139001 Rack add')
    const title = input('title')
    expect(title?.value).toBe('BT26CR 139001 Rack add')
    // locked fields render inert (no focus, no typing), as under another editor's lock
    expect(host.querySelector('[data-field="title"] [inert] input')).toBeTruthy()
    expect(
      host.querySelector(
        '[data-field="notes"] [inert] input, [data-field="notes"] [inert] textarea'
      )
    ).toBeTruthy()
    const create = createButton()
    expect(!create || create.className.split(/\s+/).includes('hidden')).toBe(true)
    expect(host.textContent).toContain(
      'Required on the PO Request form, and Approve leaves it empty.'
    )
    // nothing counts as unsaved work: leaving asks nothing
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(false)
    // no draft looked for or stored, nothing written
    expect(calls.some((c) => c._path.startsWith('/drafts'))).toBe(false)
    expect(writes(calls)).toEqual([])
  })

  it("a host's save trigger saves nothing", async () => {
    fx.defaults = []
    const { calls, save } = await mountNew({ title: 'X' }, { errors: {} })
    await settle(() => input('title')?.value === 'X')
    await act(async () => save())
    await settle(() => false)
    expect(writes(calls)).toEqual([])
  })

  it('without preview the same new form offers Create (control)', async () => {
    fx.defaults = []
    await mountNew({ title: 'X' }, null)
    await settle(() => input('title')?.value === 'X')
    // a prefilled new form IS unsaved work (the contrast with the preview)
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(true)
    const create = createButton()
    expect(create).toBeDefined()
    expect(create?.className.split(/\s+/).includes('hidden')).toBe(false)
    expect(host.querySelector('[data-field="title"] [inert] input')).toBeNull()
  })

  it('a steps form: no Save Progress on the last step (control: the same form without preview has it)', async () => {
    const STEPS: ActiveLayoutData = {
      ...LAYOUT,
      layout: { ...(LAYOUT.layout as NonNullable<ActiveLayoutData['layout']>), tab_mode: 'steps' },
      groups: [
        { id: 1, key: 'one', label: 'One', type: 'tab', icon: null, sort: 0, is_collapsed: false },
        { id: 2, key: 'two', label: 'Two', type: 'tab', icon: null, sort: 1, is_collapsed: false }
      ],
      assignments: [
        { field: 'title', sort: 0, group_key: 'one', is_visible: true },
        { field: 'notes', sort: 1, group_key: 'two', is_visible: true }
      ]
    }
    const lastStep = async () => {
      await settle(() => !!input('title'))
      const next = [...host.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Next'
      )
      // the form may reopen on the step it was left on (remembered per form)
      if (next) await act(async () => next.click())
      await settle(() => !!input('notes'))
      expect(host.textContent).toContain('Step 2 of 2')
    }
    const saveProgress = () =>
      [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save Progress')
    fx = { ...fx, defaults: [], layout: STEPS }
    await mountNew({ title: 'X' }, { errors: {} })
    await lastStep()
    expect(saveProgress()).toBeUndefined()
    act(() => root.unmount())
    root = createRoot(host)
    fx = { ...fx, defaults: [], layout: STEPS }
    await mountNew({ title: 'X' }, null)
    await lastStep()
    expect(saveProgress()).toBeDefined()
  }, 30_000)
})
