// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../../context'
import { cleanup, click, mount, waitFor } from '../collections-directory/test-kit'
import { PeopleExportButton, type PeopleExportButtonProps } from './PeopleExportButton'
import { moveKey, peopleExportQuery, readSavedPicks, toggleKey } from './people-export'

const COLUMNS = [
  { key: 'first_name', label: 'First name', group: 'Name & contact', default: true },
  { key: 'last_name', label: 'Last name', group: 'Name & contact', default: true },
  { key: 'email', label: 'Email', group: 'Name & contact', default: true },
  { key: 'phone', label: 'Phone', group: 'Name & contact', default: false },
  { key: 'role', label: 'Role', group: 'Access', default: true },
  { key: 'status', label: 'Status', group: 'Access', default: true },
  { key: 'teams', label: 'Teams', group: 'Organisation', default: false }
]

const client = {
  url: 'https://app.test',
  getToken: () => 'tok',
  request: vi.fn(async (cmd: { _path: string }) =>
    cmd._path === '/users/export/columns' ? { data: COLUMNS } : { data: null }
  )
}

const fetched: string[] = []

function render(props: PeopleExportButtonProps = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return mount(
    <QueryClientProvider client={qc}>
      <NivaroProvider client={client as never}>
        <ItemEditAuthContext.Provider value={{ isAdmin: true, userId: 'admin-1' }}>
          <PeopleExportButton {...props} />
        </ItemEditAuthContext.Provider>
      </NivaroProvider>
    </QueryClientProvider>
  )
}

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel)

async function openDialog() {
  click(q('[data-people-export]') as HTMLElement)
  await waitFor(() => q('[data-people-export-col="phone"]'))
}

beforeEach(() => {
  fetched.length = 0
  window.localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url)
      return new Response('﻿Email\r\n', {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="people-2026-12-02.csv"',
          'x-export-rows': '1'
        }
      })
    })
  )
  ;(URL as unknown as { createObjectURL: () => string }).createObjectURL = () => 'blob:x'
  ;(URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {}
  // jsdom cannot follow the download link.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const picked = () =>
  [...document.querySelectorAll('[data-people-export-picked]')].map((el) =>
    el.getAttribute('data-people-export-picked')
  )

describe('people-export helpers', () => {
  it('ticks append, unticks remove, moves swap', () => {
    expect(toggleKey(['a'], 'b', true)).toEqual(['a', 'b'])
    expect(toggleKey(['a', 'b'], 'a', false)).toEqual(['b'])
    expect(moveKey(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b'])
    expect(moveKey(['a', 'b'], 'a', -1)).toEqual(['a', 'b'])
  })

  it('maps the filters onto the list query parameters', () => {
    const qs = new URLSearchParams(
      peopleExportQuery(['email', 'role'], {
        search: ' ana ',
        filter: { status: { _eq: 'active' } },
        includeSuspended: true,
        peopleOnly: true,
        sort: '-created_at'
      })
    )
    expect(qs.get('columns')).toBe('email,role')
    expect(qs.get('search')).toBe('ana')
    expect(qs.get('filter')).toBe('{"status":{"_eq":"active"}}')
    expect(qs.get('include_suspended')).toBe('true')
    expect(qs.get('people')).toBe('1')
    expect(qs.get('sort')).toBe('-created_at')
    const hidden = new URLSearchParams(peopleExportQuery(['email'], { hidden: true }))
    expect(hidden.get('hidden')).toBe('only')
    expect(hidden.get('people')).toBeNull()
  })
})

describe('PeopleExportButton', () => {
  it('starts on the defaults and exports the picked columns in the order set', async () => {
    render({ search: 'ana' })
    await openDialog()
    expect(picked()).toEqual(['first_name', 'last_name', 'email', 'role', 'status'])
    expect(q('[data-people-export-count]')?.textContent).toBe('5 of 7 columns')

    click(q('[data-people-export-col="phone"]') as HTMLElement)
    await waitFor(() => picked().includes('phone'))
    click(q('[aria-label="Remove First name"]') as HTMLElement)
    click(q('[aria-label="Move Phone up"]') as HTMLElement)
    await waitFor(() => picked().join() === 'last_name,email,role,phone,status')

    click(q('[data-people-export-go]') as HTMLElement)
    await waitFor(() => fetched.length > 0)
    const url = new URL(fetched[0])
    expect(url.origin + url.pathname).toBe('https://app.test/api/users/export')
    expect(url.searchParams.get('columns')).toBe('last_name,email,role,phone,status')
    expect(url.searchParams.get('search')).toBe('ana')
    // "Leave out service, integration and bot accounts" is on by default.
    expect(url.searchParams.get('people')).toBe('1')
    expect(url.searchParams.get('include_suspended')).toBeNull()
    // The choice is remembered for this viewer.
    await waitFor(() => window.localStorage.getItem('nvr:people-export:admin-1'))
    expect(readSavedPicks('admin-1', COLUMNS)).toEqual([
      'last_name',
      'email',
      'role',
      'phone',
      'status'
    ])
  })

  it('maps the toggles: people off drops people=1, suspended on adds include_suspended', async () => {
    render({ includeSuspended: false })
    await openDialog()
    click(q('[data-people-export-toggle="people"]') as HTMLElement)
    click(q('[data-people-export-toggle="suspended"]') as HTMLElement)
    click(q('[data-people-export-go]') as HTMLElement)
    await waitFor(() => fetched.length > 0)
    const url = new URL(fetched[0])
    expect(url.searchParams.get('people')).toBeNull()
    expect(url.searchParams.get('include_suspended')).toBe('true')
  })

  it('hidden-accounts view: no toggles, people off, hidden=only', async () => {
    render({ hidden: true })
    await openDialog()
    expect(q('[data-people-export-toggle="people"]')).toBeNull()
    expect(q('[data-people-export-toggle="suspended"]')).toBeNull()
    click(q('[data-people-export-go]') as HTMLElement)
    await waitFor(() => fetched.length > 0)
    const url = new URL(fetched[0])
    expect(url.searchParams.get('hidden')).toBe('only')
    expect(url.searchParams.get('people')).toBeNull()
  })

  it('opens on the last choice and cannot export with no columns', async () => {
    window.localStorage.setItem(
      'nvr:people-export:admin-1',
      JSON.stringify(['teams', 'gone', 'email'])
    )
    render()
    await openDialog()
    expect(picked()).toEqual(['teams', 'email'])
    const clear = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Clear')
    click(clear as HTMLElement)
    await waitFor(() => picked().length === 0)
    expect((q('[data-people-export-go]') as HTMLButtonElement).disabled).toBe(true)
  })
})
