import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectedMailboxesCard } from '@/components/connected-mailboxes-card'

// The app-permission list editor on the Connected mailboxes card: read-only while the server's
// MAILBOX_APP_ALLOWLIST sets it, editable (add / remove / save with the list it started from)
// otherwise, and an app-mode mailbox off the list says it is not read.

const api = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  post: vi.fn(),
  patch: vi.fn()
}))
vi.mock('@/lib/api', () => ({ api }))

type Over = Record<string, unknown>
function status(allow: Over, over: Over = {}) {
  return {
    available: true,
    reason: null,
    configured: true,
    listeners: 1,
    app_allowlist: (allow.list as string[]) ?? [],
    app_allowlist_state: {
      list: [],
      source: 'none',
      locked: false,
      env_name: 'MAILBOX_APP_ALLOWLIST',
      env_invalid: [],
      env_no_valid: false,
      stored: [],
      unavailable: null,
      ...allow
    },
    app_mail_read: { state: 'granted', detail: null },
    app_reach: null,
    app_separate_registration: true,
    connections: [],
    ...over
  }
}

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ConnectedMailboxesCard />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('app-permission list', () => {
  it('set by the server: shown read-only, nothing to edit', async () => {
    api.get.mockResolvedValue({
      data: {
        data: status({
          list: ['env@example.com'],
          source: 'env',
          locked: true,
          stored: ['mine@example.com']
        })
      }
    })
    renderCard()
    expect(await screen.findByText(/Set by the server \(MAILBOX_APP_ALLOWLIST\)/)).toBeTruthy()
    expect(screen.getByText('env@example.com')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Remove env@example.com/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add to list' })).toBeNull()
    expect(screen.getByText(/applies again once the server setting is removed/)).toBeTruthy()
  })

  it('env set but naming no valid mailbox: app permission off, said plainly; partly valid names the skipped', async () => {
    api.get.mockResolvedValue({
      data: {
        data: status({
          list: [],
          source: 'env',
          locked: true,
          env_no_valid: true,
          env_invalid: ['*@example.com'],
          stored: ['mine@example.com']
        })
      }
    })
    const first = renderCard()
    expect(
      (
        await screen.findAllByText(
          /MAILBOX_APP_ALLOWLIST is set but names no valid mailbox, so app permission is off — fix the server setting/
        )
      ).length
    ).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Mailbox to list')).toBeNull()
    first.unmount()
    api.get.mockResolvedValue({
      data: {
        data: status({
          list: ['env@example.com'],
          source: 'env',
          locked: true,
          env_invalid: ['*@example.com']
        })
      }
    })
    renderCard()
    expect(await screen.findByText(/Skipped in MAILBOX_APP_ALLOWLIST/)).toBeTruthy()
    expect(screen.getByText('*@example.com')).toBeTruthy()
  })

  it('editable: refuses a wildcard inline, adds, removes, then saves with the base list', async () => {
    api.get.mockResolvedValue({
      data: {
        data: status(
          { list: ['a@example.com'], source: 'setting', stored: ['a@example.com'] },
          {
            connections: [
              {
                id: 1,
                mailbox_address: 'a@example.com',
                connected_user: null,
                connected_at: null,
                last_read_at: null,
                last_error: null,
                last_error_at: null,
                enabled: true,
                auth_mode: 'app',
                has_sign_in: false,
                failed_messages: 0
              }
            ]
          }
        )
      }
    })
    api.put.mockResolvedValue({
      data: {
        data: {
          state: { list: ['b@example.com'], source: 'setting', stored: ['b@example.com'] },
          stops_reading: ['a@example.com']
        }
      }
    })
    renderCard()
    const input = await screen.findByLabelText('Mailbox to list')
    fireEvent.change(input, { target: { value: '*@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to list' }))
    expect(screen.getByRole('alert').textContent).toMatch(/Wildcards are not allowed/)
    fireEvent.change(input, { target: { value: 'B@Example.com' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove a@example.com' }))
    // Removed: struck through with Undo, and the stop warning leads the pending panel.
    expect(document.querySelector('[data-allowlist-removed]')?.textContent).toMatch(/a@example.com/)
    const pending = document.querySelector('[data-allowlist-pending]') as HTMLElement
    expect(pending.firstElementChild?.hasAttribute('data-allowlist-stops')).toBe(true)
    expect(screen.getByText(/will stop being read/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save list' })).toBeNull()
    // Two presses: the first only arms.
    fireEvent.click(screen.getByRole('button', { name: /Save and stop reading 1 mailbox$/ }))
    expect(api.put).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Click again to stop reading it/ }))
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/mailboxes/app-allowlist', {
        app_allowlist: ['b@example.com'],
        base: ['a@example.com']
      })
    )
  })

  it('an app-mode mailbox off the list says it is not read', async () => {
    api.get.mockResolvedValue({
      data: {
        data: status(
          { list: [], source: 'none', stored: [] },
          {
            connections: [
              {
                id: 2,
                mailbox_address: 'gone@example.com',
                connected_user: null,
                connected_at: null,
                last_read_at: null,
                last_error: 'old error',
                last_error_at: null,
                enabled: true,
                auth_mode: 'app',
                has_sign_in: false,
                failed_messages: 0
              }
            ]
          }
        )
      }
    })
    renderCard()
    expect(
      await screen.findByText(
        /Not read: gone@example.com is not on the list of mailboxes the app's own permission may read/
      )
    ).toBeTruthy()
    expect(screen.getByText(/reads nothing/)).toBeTruthy()
  })

  it('a shared deployment says app permission is unavailable, no editor', async () => {
    api.get.mockResolvedValue({
      data: {
        data: status({
          locked: true,
          unavailable: 'App permission is not available on a shared deployment.'
        })
      }
    })
    renderCard()
    expect(
      (await screen.findAllByText(/not available on a shared deployment/)).length
    ).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Mailbox to list')).toBeNull()
  })

  it('remove then Undo, or re-add, is no change; at 20 the limit is said', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `m${i}@example.com`)
    api.get.mockResolvedValue({
      data: {
        data: status({ list: twenty, source: 'setting', stored: twenty })
      }
    })
    renderCard()
    expect(await screen.findByText(/At most 20 mailboxes may be listed/)).toBeTruthy()
    expect((screen.getByLabelText('Mailbox to list') as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove m3@example.com' }))
    expect(document.querySelector('[data-allowlist-pending]')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo removing m3@example.com' }))
    expect(document.querySelector('[data-allowlist-pending]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove m3@example.com' }))
    const input = screen.getByLabelText('Mailbox to list')
    fireEvent.change(input, { target: { value: 'm3@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add to list' }))
    // Same set in another order: nothing to save.
    expect(document.querySelector('[data-allowlist-pending]')).toBeNull()
  })

  it('the status line leaves unlisted app-mode mailboxes out of what is read', async () => {
    const conn = (id: number, mailbox: string, mode: string) => ({
      id,
      mailbox_address: mailbox,
      connected_user: null,
      connected_at: null,
      last_read_at: null,
      last_error: null,
      last_error_at: null,
      enabled: true,
      auth_mode: mode,
      has_sign_in: mode === 'connected',
      failed_messages: 0
    })
    api.get.mockResolvedValue({
      data: {
        data: status(
          { list: ['a@example.com'], source: 'setting', stored: ['a@example.com'] },
          {
            connections: [
              conn(1, 'a@example.com', 'app'),
              conn(2, 'gone@example.com', 'app'),
              conn(3, 'person@example.com', 'connected')
            ]
          }
        )
      }
    })
    renderCard()
    expect((await screen.findByText(/^Reading 2 mailboxes/)).textContent).toBe(
      'Reading 2 mailboxes: 1 with the app’s own permission, 1 as a signed-in account; 1 waiting to be listed.'
    )
    expect(screen.getByText('Needs attention')).toBeTruthy()
  })
})
