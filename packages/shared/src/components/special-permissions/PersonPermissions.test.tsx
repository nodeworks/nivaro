// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NavigationContext, NivaroProvider } from '../../context'
import {
  cleanup,
  click,
  getByRole,
  mount,
  queryByRole,
  waitFor
} from '../collections-directory/test-kit'
import { PersonPermissions, whyText } from './PersonPermissions'

type Cmd = { _method: string; _path: string; _body?: unknown }
const calls: Cmd[] = []
let answer: unknown[] = []

const ROWS = [
  {
    key: 'efp.pub_request',
    label: 'Create PUB Request',
    source: 'extension',
    state: 'role',
    effect_by_role: true,
    expires_at: null,
    note: null,
    has: true
  },
  {
    key: 'custom.reviewers',
    label: 'Budget reviewers',
    source: 'custom',
    state: 'added',
    effect_by_role: false,
    expires_at: '2099-03-03T23:59:59Z',
    note: 'Covering Q4',
    has: true
  },
  {
    key: 'core.export',
    label: 'Export everything',
    source: 'core',
    state: 'removed',
    effect_by_role: true,
    expires_at: null,
    note: null,
    has: false
  },
  {
    key: 'core.zzz',
    label: 'Zed thing',
    source: 'core',
    state: 'none',
    effect_by_role: false,
    expires_at: null,
    note: null,
    has: false
  }
]

const client = {
  url: '',
  getToken: () => null,
  request: vi.fn(async (cmd: Cmd) => {
    calls.push(cmd)
    if (cmd._method !== 'GET') return { data: {} }
    if (cmd._path === '/special-permissions/users/u1') return { data: answer }
    return { data: null }
  })
}

function render(props: Partial<Parameters<typeof PersonPermissions>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return mount(
    <QueryClientProvider client={qc}>
      <NivaroProvider client={client as never}>
        <NavigationContext.Provider value={{ navigate: vi.fn() }}>
          <PersonPermissions userId='u1' editable roleName='Workflow Creator' {...props} />
        </NavigationContext.Provider>
      </NivaroProvider>
    </QueryClientProvider>
  )
}

const row = (key: string) => document.querySelector(`[data-sp-person-row="${key}"]`) as HTMLElement
const writes = () => calls.filter((c) => c._method !== 'GET')

beforeEach(() => {
  calls.length = 0
  answer = ROWS
})
afterEach(cleanup)

describe('whyText', () => {
  it('says why in words, with the role name kept as written', () => {
    const [role, added, removed, none] = ROWS as never[]
    const o = { roleName: 'Workflow Creator' }
    expect(whyText(role, o)).toBe('Their role (Workflow Creator) has it')
    expect(whyText(added, o)).toBe(
      'Added for them until Mar 3, 2099; their role (Workflow Creator) does not'
    )
    expect(whyText(removed, o)).toBe('Removed for them; overrides their role (Workflow Creator)')
    expect(whyText(none, o)).toBe('Their role (Workflow Creator) does not have it')
    expect(whyText(role, { self: true })).toBe('Your role has it')
  })

  it('names every role as the why on an every-role key', () => {
    const [role, added, removed, none] = ROWS as Array<Record<string, unknown>>
    const o = { roleName: 'Workflow Creator' }
    const every = (r: Record<string, unknown>) => ({ ...r, default_all_roles: true }) as never
    expect(whyText(every(role), o)).toBe('Every role has it')
    expect(whyText(every(role), { self: true })).toBe('Every role has it')
    expect(whyText(every(removed), o)).toBe('Removed for them; overrides every role')
    // Their role may not sign in: every role does not reach them, so their own role is why.
    expect(whyText(every(added), o)).toBe(
      'Added for them until Mar 3, 2099; their role (Workflow Creator) does not'
    )
    expect(whyText(every(none), o)).toBe('Their role (Workflow Creator) does not have it')
  })
})

describe('PersonPermissions', () => {
  it('shows each permission with its state pill and why', async () => {
    render()
    await waitFor(() => row('core.zzz'))
    expect(row('efp.pub_request').querySelector('[data-sp-state]')?.textContent).toBe('From role')
    expect(row('custom.reviewers').querySelector('[data-sp-state]')?.textContent).toBe('Added')
    expect(row('core.export').querySelector('[data-sp-state]')?.textContent).toBe('Removed')
    expect(row('core.zzz').querySelector('[data-sp-state]')?.textContent).toContain('—')
    expect(row('core.export').querySelector('[data-sp-why]')?.textContent).toBe(
      'Removed for them; overrides their role (Workflow Creator)'
    )
  })

  it('three-way control: On and Off PUT the grant, Role default DELETEs it', async () => {
    render()
    await waitFor(() => row('core.zzz'))
    const zed = getByRole('group', 'Zed thing for this person')
    click([...zed.querySelectorAll('button')].find((b) => b.textContent === 'On') as Element)
    await waitFor(() => writes().length === 1)
    expect(writes()[0]).toMatchObject({
      _method: 'PUT',
      _path: '/special-permissions/core.zzz/users/u1',
      _body: { effect: 'allow', expires_at: null, note: null }
    })

    const exp = getByRole('group', 'Export everything for this person')
    click(
      [...exp.querySelectorAll('button')].find((b) => b.textContent === 'Role default') as Element
    )
    await waitFor(() => writes().length === 2)
    expect(writes()[1]).toMatchObject({
      _method: 'DELETE',
      _path: '/special-permissions/core.export/users/u1'
    })

    // Switching an exception keeps its end date and note.
    const rev = getByRole('group', 'Budget reviewers for this person')
    click([...rev.querySelectorAll('button')].find((b) => b.textContent === 'Off') as Element)
    await waitFor(() => writes().length === 3)
    expect(writes()[2]._body).toEqual({
      effect: 'deny',
      expires_at: '2099-03-03T23:59:59Z',
      note: 'Covering Q4'
    })
  })

  it('end date and note save on an exception', async () => {
    render()
    await waitFor(() => row('custom.reviewers'))
    const date = getByRole('textbox', 'End date for Budget reviewers') as HTMLInputElement
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    act(() => {
      setValue?.call(date, '2099-04-10')
      date.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await waitFor(() => writes().length === 1)
    const body = writes()[0]._body as { effect: string; expires_at: string; note: string }
    expect(body.effect).toBe('allow')
    expect(body.note).toBe('Covering Q4')
    expect(new Date(body.expires_at).getDate()).toBe(10)

    const note = await waitFor(() => {
      const el = getByRole('textbox', 'Note for Budget reviewers') as HTMLInputElement
      return el.disabled ? null : el
    })
    act(() => {
      setValue?.call(note, 'Until the audit')
      note.dispatchEvent(new Event('input', { bubbles: true }))
    })
    act(() => {
      note.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    })
    await waitFor(() => writes().length === 2)
    expect((writes()[1]._body as { note: string }).note).toBe('Until the audit')
    // No end date / note on a row with no exception.
    expect(queryByRole('textbox', 'End date for Zed thing')).toBeNull()
  })

  it('the person themself sees state and why, with no controls', async () => {
    render({ editable: false, self: true, roleName: null })
    await waitFor(() => row('core.zzz'))
    expect(queryByRole('group', 'Zed thing for this person')).toBeNull()
    expect(
      document.querySelectorAll('[data-special-permissions] input, [data-sp-person-list] input')
        .length
    ).toBe(0)
    expect(row('efp.pub_request').querySelector('[data-sp-why]')?.textContent).toBe(
      'Your role has it'
    )
    expect(row('custom.reviewers').textContent).toContain('Covering Q4')
  })

  it('an administrator holds everything and cannot be switched off', async () => {
    render({ isAdminPerson: true })
    await waitFor(() => row('core.zzz'))
    expect(queryByRole('group', 'Zed thing for this person')).toBeNull()
    expect(document.body.textContent).toContain('This person is an administrator')
  })

  it('hides itself on the own profile when there is nothing to show', async () => {
    answer = []
    render({ editable: false, self: true, hideWhenEmpty: true })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(document.querySelector('[data-profile-card="special-permissions"]')).toBeNull()
  })
})
