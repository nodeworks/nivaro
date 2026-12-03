// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NivaroProvider } from '../../context'
import { M2MCombobox } from './M2MCombobox'
import { M2MStagingContext, type M2MStagingCtx } from './M2MStagingContext'
import type { CMSRelation } from './types'

// Select all / Clear all (2026-12-03): a placement option `select_all` adds a bar to the
// multi-pick list; Select all stages every listed option not yet picked, Clear all removes
// every pick (staged links dropped, saved links staged for removal). Off by default.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView ??= () => {}
;(globalThis as Record<string, unknown>).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const REGIONS = [
  { id: 1, name: 'Central' },
  { id: 2, name: 'Northeast' },
  { id: 3, name: 'West' }
]
const REL = {
  id: 1,
  many_collection: 'projects_regions',
  many_field: 'projects_id',
  one_collection: 'projects',
  one_field: 'regions',
  junction_field: 'regions_id'
} as unknown as CMSRelation
const OTHER = {
  id: 2,
  many_collection: 'projects_regions',
  many_field: 'regions_id',
  one_collection: 'regions',
  junction_field: 'projects_id'
} as unknown as CMSRelation

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 200 && !until(); i++)
    await act(async () => new Promise((r) => setTimeout(r, 10)))
}

async function mount(opts: {
  bulkSelect: boolean
  saved?: Array<{ id: number; regions_id: number }>
}) {
  const client = {
    url: 'http://test',
    getToken: () => null,
    request: vi.fn(async (cmd: { _path: string; _params?: Record<string, unknown> }) => {
      if (cmd._path === '/collections/regions') return { data: { display_template: '{{name}}' } }
      if (cmd._path === '/items/regions') return { data: REGIONS }
      if (cmd._path === '/items/projects_regions') return { data: opts.saved ?? [] }
      return { data: [] }
    })
  }
  const links: unknown[] = []
  const unlinks = new Set<unknown>()
  const calls: string[] = []
  const staging: M2MStagingCtx = {
    getStagedLinks: () => links,
    getStagedUnlinks: () => unlinks,
    stageLink: (_k, id) => {
      calls.push(`link ${id}`)
      links.push(id)
    },
    stageUnlink: (_k, id) => {
      calls.push(`unlink ${id}`)
      unlinks.add(id)
    },
    unstageLink: (_k, id) => {
      calls.push(`unstage ${id}`)
      links.splice(links.indexOf(id), 1)
    },
    unstageUnlink: (_k, id) => {
      calls.push(`restore ${id}`)
      unlinks.delete(id)
    }
  }
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <NivaroProvider client={client as never}>
          <M2MStagingContext.Provider value={staging}>
            <M2MCombobox
              relation={REL}
              parentId={opts.saved ? '7' : 'new'}
              allRelations={[REL, OTHER]}
              bulkSelect={opts.bulkSelect}
            />
          </M2MStagingContext.Provider>
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  const trigger = host.querySelector<HTMLElement>('[role="button"]')
  await act(async () =>
    trigger?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  )
  await settle(() => document.querySelectorAll('[cmdk-item]').length === REGIONS.length)
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[data-m2m-bulk] button')].find(
      (b) => b.textContent === text
    )
  return { calls, button }
}

describe('M2MCombobox Select all / Clear all', () => {
  it('is not there unless the field turns it on', async () => {
    await mount({ bulkSelect: false })
    expect(document.querySelectorAll('[cmdk-item]').length).toBe(3)
    expect(document.querySelector('[data-m2m-bulk]')).toBeNull()
  })

  it('Select all stages every option not yet picked', async () => {
    const { calls, button } = await mount({
      bulkSelect: true,
      saved: [{ id: 50, regions_id: 2 }]
    })
    await settle(() => !!button('Select all'))
    await act(async () => button('Select all')?.click())
    expect(calls).toEqual(['link 1', 'link 3'])
  })

  it('Clear all drops staged picks and stages saved links for removal', async () => {
    const { calls, button } = await mount({
      bulkSelect: true,
      saved: [{ id: 50, regions_id: 2 }]
    })
    await settle(() => !!button('Select all'))
    await act(async () => button('Select all')?.click())
    await act(async () => button('Clear all')?.click())
    expect(calls.slice(2)).toEqual(['unstage 1', 'unstage 3', 'unlink 50'])
  })
})
