// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ItemEditAuthContext, NivaroProvider } from '../context'
import { relayLiveEvent } from './live'
import {
  accessFromMe,
  permissionsChangeConcerns,
  roleListEntryLabel,
  useMyAccess,
  usePermission
} from './use-permission'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Cmd = { _path: string }

let root: ReturnType<typeof createRoot> | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
})

async function flush() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
}

function mount(me: () => unknown, probe: () => ReactNode, userId = 'U-1') {
  const request = vi.fn(async (cmd: Cmd) => {
    if (cmd._path === '/auth/me') return { data: me() }
    return { data: {} }
  })
  const client = { url: '', getToken: () => null, request }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const host = document.createElement('div')
  root = createRoot(host)
  function Probe() {
    return createElement('div', null, probe())
  }
  act(() =>
    root?.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          NivaroProvider,
          { client: client as never } as never,
          createElement(
            ItemEditAuthContext.Provider,
            { value: { isAdmin: false, userId } },
            createElement(Probe)
          )
        )
      )
    )
  )
  return { host, request }
}

describe('accessFromMe', () => {
  it('reads role, admin flag and keys, with or without the data envelope', () => {
    const a = accessFromMe({ data: { role: 'R1', is_admin: false, permissions: ['efp.x', 7, ''] } })
    expect(a.roleId).toBe('R1')
    expect(a.isAdmin).toBe(false)
    expect([...a.permissions]).toEqual(['efp.x'])
    expect(accessFromMe({ role: null, is_admin: true }).isAdmin).toBe(true)
    expect(accessFromMe(null).permissions.size).toBe(0)
    expect(a.known).toBe(true)
    // Missing or null = unknown (an older server, or a read that failed there).
    expect(accessFromMe({ role: 'R1' }).known).toBe(false)
    expect(accessFromMe({ role: 'R1', permissions: null }).known).toBe(false)
    expect(accessFromMe({ role: 'R1', permissions: [] }).known).toBe(true)
  })
})

describe('permissionsChangeConcerns', () => {
  it('matches the person case-insensitively; no ids means everyone', () => {
    expect(permissionsChangeConcerns({ user_ids: ['u-1'] }, 'U-1')).toBe(true)
    expect(permissionsChangeConcerns({ user_ids: ['U-2'] }, 'U-1')).toBe(false)
    expect(permissionsChangeConcerns({}, 'U-1')).toBe(true)
  })
})

describe('roleListEntryLabel', () => {
  const roles = [{ id: 'R1', name: 'Finance' }]
  const perms = [
    { key: 'efp.x', label: 'Create PUB Request' },
    { key: 'old', label: 'Old thing', retired_at: '2026-11-01' }
  ]
  it('names roles and permissions, and says so for an entry it does not know', () => {
    expect(roleListEntryLabel('r1', roles, perms)).toEqual({
      label: 'Finance',
      permission: false,
      retired: false
    })
    expect(roleListEntryLabel('perm:efp.x', roles, perms).label).toBe('Create PUB Request')
    expect(roleListEntryLabel('perm:old', roles, perms).retired).toBe(true)
    expect(roleListEntryLabel('perm:gone', roles, perms).label).toBe('Unknown permission')
    // Catalog not loaded (or not an admin): show the key rather than claim it is unknown.
    expect(roleListEntryLabel('perm:gone', roles, undefined).label).toBe('gone')
    expect(roleListEntryLabel('R9', roles, perms).label).toBe('Unknown role')
  })
})

describe('usePermission / useMyAccess', () => {
  it('holds what /auth/me lists, and re-reads when permissions:changed names the person', async () => {
    let perms = ['efp.create_pub_request']
    const seen: string[] = []
    const { request } = mount(
      () => ({ role: 'R1', is_admin: false, permissions: perms }),
      function Show() {
        const has = usePermission('efp.create_pub_request')
        seen.push(has ? 'yes' : 'no')
        return null
      } as unknown as () => ReactNode
    )
    await flush()
    expect(seen.at(-1)).toBe('yes')
    const reads = () => request.mock.calls.filter((c) => c[0]._path === '/auth/me').length
    expect(reads()).toBe(1)

    perms = []
    // Someone else's change: no re-read.
    act(() => relayLiveEvent('permissions:changed', { user_ids: ['U-2'] }))
    await flush()
    expect(reads()).toBe(1)
    expect(seen.at(-1)).toBe('yes')

    act(() => relayLiveEvent('permissions:changed', { user_ids: ['u-1'] }))
    await flush()
    await flush()
    expect(reads()).toBe(2)
    expect(seen.at(-1)).toBe('no')
  })

  it('an admin holds every key even when the list is empty', async () => {
    const seen: boolean[] = []
    mount(() => ({ role: 'ADMIN', is_admin: true, permissions: [] }), function Show() {
      seen.push(usePermission('anything'))
      return null
    } as unknown as () => ReactNode)
    await flush()
    expect(seen.at(-1)).toBe(true)
  })

  it('reads nothing when disabled', async () => {
    let access: ReturnType<typeof useMyAccess> | null = null
    const { request } = mount(() => ({ role: 'R1', permissions: ['x'] }), function Show() {
      access = useMyAccess({ enabled: false })
      return null
    } as unknown as () => ReactNode)
    await flush()
    expect(request).not.toHaveBeenCalled()
    expect(access).toEqual({ roleId: null, isAdmin: false, permissions: new Set(), known: false })
  })

  it('no `permissions` in the answer = unknown: every-role abilities show, nothing else (0.3.230)', async () => {
    const seen: Array<[boolean, boolean]> = []
    mount(() => ({ role: 'R1', is_admin: false }), function Show() {
      seen.push([usePermission('core.ai.ask'), usePermission('core.imports.run')])
      return null
    } as unknown as () => ReactNode)
    await flush()
    expect(seen.at(-1)).toEqual([true, false])
    // Also while the first read is under way (0.3.230 showed Start, New, Ask AI at once).
    expect(seen[0]).toEqual([true, false])
  })

  it('a real empty list is known: an every-role key taken away hides', async () => {
    const seen: boolean[] = []
    mount(() => ({ role: 'R1', is_admin: false, permissions: [] }), function Show() {
      seen.push(usePermission('core.ai.ask'))
      return null
    } as unknown as () => ReactNode)
    await flush()
    expect(seen.at(-1)).toBe(false)
  })

  it('one /auth/me re-read per permissions:changed, however many hooks are mounted', async () => {
    const { request } = mount(
      () => ({ role: 'R1', is_admin: false, permissions: ['x'] }),
      function Show() {
        useMyAccess()
        useMyAccess()
        usePermission('x')
        usePermission('y')
        return null
      } as unknown as () => ReactNode
    )
    await flush()
    const reads = () => request.mock.calls.filter((c) => c[0]._path === '/auth/me').length
    expect(reads()).toBe(1)
    act(() => relayLiveEvent('permissions:changed', { user_ids: ['U-1'] }))
    await flush()
    await flush()
    expect(reads()).toBe(2)
  })
})
