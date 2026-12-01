// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() })
}))

import { toast } from 'sonner'
import { NavigationContext, NivaroProvider } from '../../context'
import {
  allByRole,
  cleanup,
  click,
  getByRole,
  getByText,
  mount,
  queryByRole,
  queryByText,
  waitFor
} from '../collections-directory/test-kit'
import { summaryLine } from './api'
import { SpecialPermissionsView } from './SpecialPermissionsView'

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  Element.prototype.scrollIntoView ??= () => {}
  // Wide screen: the first permission opens by itself.
  window.matchMedia = ((q: string) => ({ matches: q.includes('min-width'), media: q })) as never
})

type Cmd = { _method: string; _path: string; _body?: unknown; _params?: unknown }
const calls: Cmd[] = []

const LIST = [
  {
    key: 'efp.pub_request',
    label: 'Create PUB Request',
    description: 'Start a PUB Request from New Workflow',
    unlocks: 'PUB Request in New Workflow',
    source: 'extension',
    extension_id: 'efp-ops',
    retired_at: null,
    role_count: 2,
    allow_count: 2,
    deny_count: 1
  },
  {
    key: 'custom.reviewers',
    label: 'Budget reviewers',
    description: null,
    unlocks: null,
    source: 'custom',
    extension_id: null,
    retired_at: null,
    role_count: 0,
    allow_count: 1,
    deny_count: 0
  },
  {
    key: 'core.old_thing',
    label: 'Old thing',
    description: null,
    unlocks: null,
    source: 'core',
    extension_id: null,
    retired_at: '2026-11-01T00:00:00Z',
    role_count: 1,
    allow_count: 0,
    deny_count: 0
  },
  {
    key: 'core.everyone',
    label: 'Everyone thing',
    description: null,
    unlocks: null,
    source: 'core',
    extension_id: null,
    retired_at: null,
    default_all_roles: true,
    role_count: 0,
    allow_count: 1,
    deny_count: 2
  },
  {
    key: 'core.records.merge',
    label: 'Merge records',
    description: null,
    unlocks: null,
    source: 'core',
    extension_id: null,
    retired_at: null,
    sensitive: true,
    role_count: 1,
    allow_count: 0,
    deny_count: 0
  },
  {
    key: 'core.ai.ask',
    label: 'Ask AI',
    description: null,
    unlocks: null,
    source: 'core',
    extension_id: null,
    retired_at: null,
    role_count: 3,
    allow_count: 0,
    deny_count: 0
  }
]

const PUB = {
  ...LIST[0],
  roles: [
    { id: 'R-CREATOR', name: 'Workflow Creator' },
    { id: 'R-APPROVER', name: 'Workflow Approver' }
  ],
  people: [
    {
      user_id: 'u1',
      name: 'Ana Lima',
      effect: 'allow',
      expires_at: null,
      note: null,
      granted_by: null,
      granted_at: null,
      expired: false
    },
    {
      user_id: 'u2',
      name: 'Ben Ode',
      effect: 'allow',
      expires_at: null,
      note: 'Covering Q4',
      granted_by: null,
      granted_at: null,
      expired: false
    },
    {
      user_id: 'u3',
      name: 'Cy Park',
      effect: 'deny',
      expires_at: null,
      note: null,
      granted_by: null,
      granted_at: null,
      expired: false
    },
    {
      user_id: 'u4',
      name: 'Dee Old',
      effect: 'allow',
      expires_at: '2026-01-05T23:59:59Z',
      note: null,
      granted_by: null,
      granted_at: null,
      expired: true
    }
  ],
  holders_total: 852,
  used_by: []
}

const CUSTOM = {
  ...LIST[1],
  roles: [],
  people: [],
  holders_total: 1,
  used_by: []
}

const OLD = {
  ...LIST[2],
  roles: [{ id: 'R1', name: 'Editor' }],
  people: [],
  holders_total: 0,
  used_by: []
}

const EVERY = {
  ...LIST[3],
  roles: [] as Array<{ id: string; name: string }>,
  people: [
    {
      user_id: 'u1',
      name: 'Ana Lima',
      effect: 'allow',
      expires_at: null,
      note: null,
      granted_by: null,
      granted_at: null,
      expired: false
    },
    {
      user_id: 'u3',
      name: 'Cy Park',
      effect: 'deny',
      expires_at: null,
      note: null,
      granted_by: null,
      granted_at: null,
      expired: false
    },
    {
      user_id: 'u5',
      name: 'Di Moe',
      effect: 'deny',
      expires_at: null,
      note: null,
      granted_by: null,
      granted_at: null,
      expired: false
    }
  ],
  holders_total: 640,
  used_by: []
}

let everyRoles: Array<{ id: string; name: string }> = []
let deleteRefuses = false
let usedByFailed = false

function inUse() {
  const err = new Error('in use') as Error & { status: number; code: string; response: unknown }
  err.status = 409
  err.code = 'PERMISSION_IN_USE'
  err.response = {
    code: 'PERMISSION_IN_USE',
    used_by: [{ kind: 'Form layout', label: 'PUB form', href: '/data-model/workflows?layout=21' }]
  }
  return err
}

const client = {
  url: '',
  getToken: () => null,
  request: vi.fn(async (cmd: Cmd) => {
    calls.push(cmd)
    const { _method: m, _path: p } = cmd
    if (m === 'DELETE' && p === '/special-permissions/custom.reviewers' && deleteRefuses)
      throw inUse()
    if (m !== 'GET') return { data: { key: 'custom.new_one' } }
    if (p === '/special-permissions') return { data: LIST }
    if (p === '/special-permissions/efp.pub_request') return { data: PUB }
    if (p === '/special-permissions/custom.reviewers') return { data: CUSTOM }
    if (p === '/special-permissions/core.records.merge')
      return { data: { ...LIST[4], roles: [], people: [], holders_total: 0, used_by: [] } }
    if (p === '/special-permissions/core.everyone') return { data: { ...EVERY, roles: everyRoles } }
    if (p === '/special-permissions/core.old_thing')
      return { data: usedByFailed ? { ...OLD, used_by_failed: true } : OLD }
    if (p.endsWith('/holders'))
      return {
        data: [
          { user_id: 'u9', name: 'Holder Nine', role_name: 'Workflow Creator', state: 'role' }
        ],
        total: 852
      }
    if (p === '/roles')
      return {
        data: [
          { id: 'R-CREATOR', name: 'Workflow Creator', app_access: true },
          { id: 'R-APPROVER', name: 'Workflow Approver', app_access: null },
          { id: 'R-PM', name: 'Project Manager', app_access: true },
          { id: 'R-ADMIN', name: 'Admin', app_access: true, admin_access: true },
          { id: 'R-KIOSK', name: 'Kiosk', app_access: false }
        ]
      }
    if (p === '/users')
      return { data: [{ id: 'u7', first_name: 'Eve', last_name: 'Ng', email: 'e@x' }] }
    return { data: null }
  })
}

const navigate = vi.fn()

function render(isAdmin = true, initialKey: string | null = null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return mount(
    <QueryClientProvider client={qc}>
      <NivaroProvider client={client as never}>
        <NavigationContext.Provider value={{ navigate }}>
          <SpecialPermissionsView isAdmin={isAdmin} initialKey={initialKey} />
        </NavigationContext.Provider>
      </NivaroProvider>
    </QueryClientProvider>
  )
}

// POST /users/cards is a batch read (person cards), not a write.
const writes = () =>
  calls
    .filter((c) => c._method !== 'GET' && c._path !== '/users/cards')
    .map((c) => `${c._method} ${c._path}`)

beforeEach(() => {
  calls.length = 0
  everyRoles = []
  localStorage.clear()
  deleteRefuses = false
  client.request.mockClear()
  vi.mocked(toast.success).mockClear()
})
afterEach(cleanup)

describe('summaryLine', () => {
  it('reads the roles, the exceptions and the head count in plain language', () => {
    expect(summaryLine(PUB as never)).toBe(
      'Workflow Creator and Workflow Approver, plus 2 people added, 1 removed — 852 people in all'
    )
    expect(
      summaryLine({ roles: [{ id: 'a', name: 'Editor' }], people: [], holders_total: 1 } as never)
    ).toBe('Editor — 1 person in all')
    expect(summaryLine({ roles: [], people: [], holders_total: 0 } as never)).toBe('No one yet')
  })

  it('reads an every-role key as every role that can sign in, never "No one yet"', () => {
    expect(summaryLine(EVERY as never)).toBe(
      'Every role that can sign in, plus 1 person added, 2 removed — 640 people in all'
    )
    expect(
      summaryLine({ default_all_roles: true, roles: [], people: [], holders_total: 12 } as never)
    ).toBe('Every role that can sign in — 12 people in all')
  })
})

describe('SpecialPermissionsView', () => {
  it('lists permissions with source chips and counts, retired folded away', async () => {
    render()
    await waitFor(() => document.querySelector('[data-sp-row="efp.pub_request"]'))
    const pub = document.querySelector('[data-sp-row="efp.pub_request"]') as HTMLElement
    expect(pub.textContent).toContain('2 roles · 3 people')
    // The group names the source, so the row carries no chip for it.
    expect(pub.querySelector('[data-sp-source]')).toBeNull()
    expect(document.querySelector('[data-sp-group="ext:efp-ops"]')?.textContent).toContain('EFP')
    const custom = document.querySelector('[data-sp-row="custom.reviewers"]') as HTMLElement
    expect(custom.textContent).toContain('0 roles · 1 person')
    // Other mixes sources: its rows keep the chip.
    expect(
      document.querySelector('[data-sp-row="core.everyone"] [data-sp-source]')?.textContent
    ).toBe('Core')
    // Retired sinks into a folded group.
    expect(document.querySelector('[data-sp-row="core.old_thing"]')).toBeNull()
    click(getByRole('button', /Retired \(1\)/))
    expect(document.querySelector('[data-sp-row="core.old_thing"]')?.textContent).toContain('Core')
  })

  it('opens a permission with the summary line, roles, exceptions and holders', async () => {
    render(true, 'efp.pub_request')
    const summary = await waitFor(() => document.querySelector('[data-sp-summary]'))
    expect(summary.textContent).toBe(
      'Workflow Creator and Workflow Approver, plus 2 people added, 1 removed — 852 people in all'
    )
    expect(getByText('efp.pub_request').tagName).toBe('CODE')
    expect(document.querySelector('[data-sp-role="R-CREATOR"]')).toBeTruthy()
    // The expired grant stays, struck, with its end date.
    const expired = document.querySelector('[data-sp-exception="u4"]') as HTMLElement
    expect(expired.hasAttribute('data-expired')).toBe(true)
    expect(expired.textContent).toContain('Ended Jan 5, 2026')
    await waitFor(() => document.querySelector('[data-sp-holder="u9"]'))
    expect(document.querySelector('[data-sp-holder="u9"]')?.textContent).toContain('From role')
    expect(document.querySelector('[data-sp-admin-note]')?.textContent).toBe(
      'Administrators hold every permission.'
    )
  })

  it('adds and removes a role through the role grant endpoints', async () => {
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-role="R-CREATOR"]'))
    click(getByRole('button', 'Remove Workflow Creator'))
    await waitFor(() =>
      writes().includes('DELETE /special-permissions/efp.pub_request/roles/R-CREATOR')
    )

    click(getByRole('button', /Add role/))
    const pm = await waitFor(() =>
      allByRole('option').find((o) => o.textContent === 'Project Manager')
    )
    // The roles already held are not offered.
    expect(allByRole('option').some((o) => o.textContent === 'Workflow Creator')).toBe(false)
    click(pm)
    await waitFor(() => writes().includes('PUT /special-permissions/efp.pub_request/roles/R-PM'))
  })

  it('switches an exception to Removed, adds a person as Added and clears one', async () => {
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-exception="u1"]'))
    const anaGroup = getByRole('group', 'Exception for Ana Lima')
    click(
      [...anaGroup.querySelectorAll('button')].find((b) => b.textContent === 'Removed') as Element
    )
    await waitFor(() => writes().includes('PUT /special-permissions/efp.pub_request/users/u1'))
    const put = calls.find((c) => c._method === 'PUT' && c._path.endsWith('/users/u1'))
    expect(put?._body).toEqual({ effect: 'deny', expires_at: null, note: null })

    // Add person: the picker asks Added or Removed (Added is the default).
    click(getByRole('button', /Select a user/))
    const eve = await waitFor(() =>
      allByRole('button').find((b) => b.textContent?.includes('Eve Ng'))
    )
    click(eve)
    await waitFor(() => writes().includes('PUT /special-permissions/efp.pub_request/users/u7'))
    expect(calls.find((c) => c._path.endsWith('/users/u7') && c._method === 'PUT')?._body).toEqual({
      effect: 'allow',
      expires_at: null,
      note: null
    })

    click(getByRole('button', 'Remove exception for Ben Ode'))
    await waitFor(() => writes().includes('DELETE /special-permissions/efp.pub_request/users/u2'))
  })

  it('keeps an ended exception read-only: no switch, date or note, removed without Undo', async () => {
    render(true, 'efp.pub_request')
    const ended = await waitFor(
      () => document.querySelector('[data-sp-exception="u4"]') as HTMLElement | null
    )
    expect(ended.querySelector('[data-sp-history]')?.textContent).toBe('Was Added')
    expect(queryByRole('group', 'Exception for Dee Old')).toBeNull()
    expect(ended.querySelectorAll('input').length).toBe(0)
    click(getByRole('button', 'Remove exception for Dee Old'))
    await waitFor(() => writes().includes('DELETE /special-permissions/efp.pub_request/users/u4'))
    await waitFor(() => vi.mocked(toast.success).mock.calls.length > 0)
    const [msg, opts] = vi.mocked(toast.success).mock.calls.at(-1) ?? []
    expect(msg).toBe("Removed Dee Old's ended exception")
    expect((opts as { action?: unknown } | undefined)?.action).toBeUndefined()
    // A live exception still offers Undo.
    click(getByRole('button', 'Remove exception for Ben Ode'))
    await waitFor(() => vi.mocked(toast.success).mock.calls.length > 1)
    const [, live] = vi.mocked(toast.success).mock.calls.at(-1) ?? []
    expect((live as { action?: { label: string } }).action?.label).toBe('Undo')
  })

  it('shows a retired permission muted, with why it no longer unlocks anything', async () => {
    render(true, 'core.old_thing')
    const note = await waitFor(() => document.querySelector('[data-sp-retired]'))
    expect(note.textContent).toContain('no longer registers it, so it unlocks nothing')
  })

  it("says it couldn't check where it's used when the server's scan failed", async () => {
    usedByFailed = true
    try {
      render(true, 'core.old_thing')
      const note = await waitFor(() => document.querySelector('[data-testid="used-by-failed"]'))
      expect(note.textContent).toContain('Couldn’t check where it’s used')
      // Never the "nothing names it" sentence next to an unknown answer.
      expect(document.body.textContent).not.toContain('No role list names it')
    } finally {
      usedByFailed = false
    }
  })

  it('refuses to delete a custom permission that is in use and lists where', async () => {
    deleteRefuses = true
    render(true, 'custom.reviewers')
    await waitFor(() => document.querySelector('[data-sp-detail="custom.reviewers"]'))
    const del = getByRole('button', 'Delete Budget reviewers')
    click(del)
    click(getByRole('button', 'Delete?'))
    const refusal = await waitFor(() => document.querySelector('[data-sp-refusal]'))
    expect(refusal.textContent).toContain('still in use')
    expect(refusal.textContent).toContain('PUB form')
    expect(refusal.querySelector('a')?.getAttribute('href')).toBe('/data-model/workflows?layout=21')
  })

  it('creates a custom permission inline', async () => {
    render()
    await waitFor(() => document.querySelector('[data-sp-row="custom.reviewers"]'))
    click(getByRole('button', /New permission/))
    const form = await waitFor(() => document.querySelector('form[data-sp-form]'))
    const name = form.querySelector('input') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    const { act } = await import('react')
    act(() => {
      setValue?.call(name, 'Approve big buys')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(getByRole('button', 'Create permission'))
    await waitFor(() => writes().includes('POST /special-permissions'))
    expect(calls.find((c) => c._method === 'POST')?._body).toEqual({
      label: 'Approve big buys',
      description: null,
      unlocks: null
    })
  })

  it('groups the list by purpose with a count per group, in purpose order', async () => {
    render()
    await waitFor(() => document.querySelector('[data-sp-group]'))
    const groups = [...document.querySelectorAll<HTMLElement>('[data-sp-group]')].map((g) =>
      g.getAttribute('data-sp-group')
    )
    expect(groups).toEqual(['records', 'ai', 'ext:efp-ops', 'custom', 'other'])
    expect(getByRole('button', 'EFP (1)').getAttribute('aria-expanded')).toBe('true')
    expect(getByRole('button', 'Other (1)')).toBeTruthy()
    // The first permission in that order opens on a wide screen.
    await waitFor(() => document.querySelector('[data-sp-detail="core.records.merge"]'))
    // A sensitive key keeps its chip.
    const merge = document.querySelector('[data-sp-row="core.records.merge"]') as HTMLElement
    expect(merge.querySelector('[data-sp-sensitive]')?.textContent).toBe('Sensitive')
    expect(document.querySelector('[data-sp-row="core.ai.ask"] [data-sp-sensitive]')).toBeNull()
  })

  it('folds a group and remembers it; the selected row’s group opens by itself', async () => {
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-row="core.ai.ask"]'))
    click(getByRole('button', 'AI (1)'))
    expect(document.querySelector('[data-sp-row="core.ai.ask"]')).toBeNull()
    expect(JSON.parse(localStorage.getItem('nvr:sp-groups-collapsed') ?? '[]')).toEqual(['ai'])
    // The open permission's group cannot hide it: folding EFP opens again on selection.
    cleanup()
    localStorage.setItem('nvr:sp-groups-collapsed', JSON.stringify(['ai', 'ext:efp-ops']))
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-row="efp.pub_request"]'))
    expect(document.querySelector('[data-sp-row="core.ai.ask"]')).toBeNull()
    expect(getByRole('button', 'EFP (1)').getAttribute('aria-expanded')).toBe('true')
  })

  it('searches across groups, hiding the groups with no match and opening the rest', async () => {
    localStorage.setItem('nvr:sp-groups-collapsed', JSON.stringify(['records']))
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-group]'))
    const input = document.querySelector('input[type="search"]') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    const { act } = await import('react')
    act(() => {
      setValue?.call(input, 'merge')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const groups = [...document.querySelectorAll<HTMLElement>('[data-sp-group]')].map((g) =>
      g.getAttribute('data-sp-group')
    )
    expect(groups).toEqual(['records'])
    // Folded before the search, opened by it.
    expect(document.querySelector('[data-sp-row="core.records.merge"]')).toBeTruthy()
    expect(document.querySelector('[data-sp-retired-group]')).toBeNull()
  })

  it('reads an every-role key as "Every role" in the list and the detail', async () => {
    render(true, 'core.everyone')
    const row = await waitFor(
      () => document.querySelector('[data-sp-row="core.everyone"]') as HTMLElement | null
    )
    expect(row.textContent).toContain('Every role · 3 people')
    expect(row.textContent).not.toContain('0 roles')
    const summary = await waitFor(() => document.querySelector('[data-sp-summary]'))
    expect(summary.textContent).toBe(
      'Every role that can sign in, plus 1 person added, 2 removed — 640 people in all'
    )
    const state = document.querySelector('[data-sp-every-role]') as HTMLElement
    expect(state.textContent).toContain('Every role that can sign in holds this')
    expect(document.body.textContent).not.toContain('No role holds it')
    // The role chips and Add role belong to the off state.
    expect(queryByRole('button', /Add role/)).toBeNull()
    expect(getByRole('switch', 'Every role').getAttribute('aria-checked')).toBe('true')
  })

  it('turns Every role off only after a confirm, listing the sign-in roles first', async () => {
    everyRoles = [{ id: 'R-CREATOR', name: 'Workflow Creator' }]
    render(true, 'core.everyone')
    await waitFor(() => document.querySelector('[data-sp-every-role]'))
    click(getByRole('switch', 'Every role'))
    const confirm = await waitFor(() => document.querySelector('[data-sp-every-role-confirm]'))
    expect(confirm.textContent).toContain('Only the roles listed here will hold it')
    expect(confirm.textContent).toContain('Listed now: Workflow Creator.')
    expect(writes()).toEqual([])
    // Sign-in roles not yet listed: Approver (app_access unset) and PM — never Admin or Kiosk.
    const keep = await waitFor(() =>
      allByRole('button').find((b) => b.textContent?.includes('List the 2 sign-in roles first'))
    )
    click(keep)
    await waitFor(() => writes().includes('PATCH /special-permissions/core.everyone'))
    expect(writes()).toEqual([
      'PUT /special-permissions/core.everyone/roles/R-APPROVER',
      'PUT /special-permissions/core.everyone/roles/R-PM',
      'PATCH /special-permissions/core.everyone'
    ])
    expect(calls.find((c) => c._method === 'PATCH')?._body).toEqual({ default_all_roles: false })
  })

  it('turns Every role off without listing roles, or leaves it on when cancelled', async () => {
    render(true, 'core.everyone')
    await waitFor(() => document.querySelector('[data-sp-every-role]'))
    click(getByRole('switch', 'Every role'))
    await waitFor(() => document.querySelector('[data-sp-every-role-confirm]'))
    expect(document.querySelector('[data-sp-every-role-confirm]')?.textContent).toContain(
      'No role is listed yet'
    )
    click(getByRole('button', 'Cancel'))
    expect(document.querySelector('[data-sp-every-role-confirm]')).toBeNull()
    expect(writes()).toEqual([])

    click(getByRole('switch', 'Every role'))
    const off = await waitFor(() =>
      allByRole('button').find((b) => b.textContent === 'Just turn off')
    )
    click(off)
    await waitFor(() => writes().includes('PATCH /special-permissions/core.everyone'))
    expect(writes()).toEqual(['PATCH /special-permissions/core.everyone'])
    expect(calls.find((c) => c._method === 'PATCH')?._body).toEqual({ default_all_roles: false })
  })

  it('gives a role-listed permission to every role after a second press', async () => {
    render(true, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-role="R-CREATOR"]'))
    click(getByRole('button', 'Give to every role'))
    expect(writes()).toEqual([])
    click(getByRole('button', 'Every role that can sign in?'))
    await waitFor(() => writes().includes('PATCH /special-permissions/efp.pub_request'))
    expect(calls.find((c) => c._method === 'PATCH')?._body).toEqual({ default_all_roles: true })
  })

  it('shows an every-role key read-only as text, with no switch', async () => {
    render(false, 'core.everyone')
    const state = await waitFor(() => document.querySelector('[data-sp-every-role]'))
    expect(state.textContent).toContain('Every role that can sign in holds this')
    expect(queryByRole('switch', 'Every role')).toBeNull()
  })

  it('shows nothing editable to a non-administrator', async () => {
    render(false, 'efp.pub_request')
    await waitFor(() => document.querySelector('[data-sp-summary]'))
    expect(queryByRole('button', /New permission/)).toBeNull()
    expect(queryByRole('button', 'Remove Workflow Creator')).toBeNull()
    expect(queryByRole('button', /Add role/)).toBeNull()
    expect(queryByRole('button', 'Give to every role')).toBeNull()
    expect(queryByRole('group', 'Exception for Ana Lima')).toBeNull()
    expect(document.querySelector('[data-sp-add-person]')).toBeNull()
    expect(queryByText('Read only')).toBeTruthy()
    const inputs = [...document.querySelectorAll<HTMLInputElement>('[data-sp-exception] input')]
    expect(inputs.length).toBeGreaterThan(0)
    expect(inputs.every((i) => i.disabled)).toBe(true)
  })
})
