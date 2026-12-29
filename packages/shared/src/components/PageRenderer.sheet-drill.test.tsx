// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { NivaroProvider } from '../context'
import { PageRenderer } from './PageRenderer'

// View Spend → Workflows tab: the workflow id opens the record on top of the sheet, and
// closing the record leaves the person on the tab they came from.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.mock('./RecordDrilldownSheet', () => ({
  RecordDrilldownSheet: (p: { collection: string; itemId: unknown; onClose: () => void }) => (
    <button type='button' data-record={`${p.collection}/${p.itemId}`} onClick={p.onClose}>
      close
    </button>
  )
}))

const page = {
  id: 1,
  slug: 'budget',
  name: 'Budget',
  layout: {
    columns: 12,
    widgets: [
      {
        id: 'w1',
        type: 'query',
        x: 0,
        y: 0,
        w: 12,
        h: 6,
        config: {
          query_slug: 'projects',
          table: { columns: [{ field: 'project', label: 'Project' }] },
          row_actions: [
            {
              label: 'View Spend',
              sheet: {
                title: 'Spend',
                tabs: [
                  {
                    label: 'Workflows',
                    config: {
                      query_slug: 'project-workflows',
                      params: { project: '$row.id' },
                      row_click: { drill: { collection: 'workflows', id_field: 'workflow' } },
                      table: { columns: [{ field: 'workflow_id', label: 'Workflow', link: true }] }
                    }
                  }
                ]
              }
            }
          ]
        }
      }
    ]
  }
}

it('a linked id opens the record over the sheet; closing returns to the same tab', async () => {
  const client = {
    request: vi.fn(async (cmd: { _path: string }) => {
      if (cmd._path.startsWith('/pages/')) return { data: page }
      if (cmd._path.includes('project-workflows'))
        return { data: [{ workflow: 373603, workflow_id: 'FU27-82054' }] }
      if (cmd._path.includes('projects')) return { data: [{ id: 5, project: '201825' }] }
      return { data: [] }
    })
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const until = async (find: () => Element | null | undefined) => {
    for (let i = 0; i < 200 && !find(); i++)
      await act(async () => void (await new Promise((r) => setTimeout(r, 10))))
    const el = find()
    if (!el) throw new Error(document.body.textContent ?? 'empty')
    return el as HTMLElement
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <PageRenderer slug='budget' />
        </NivaroProvider>
      </QueryClientProvider>
    )
  })
  const link = () => document.querySelector('[data-qt-link="workflow_id"]')
  const action = await until(() =>
    [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.includes('View Spend') || b.getAttribute('aria-label') === 'View Spend'
    )
  )
  await act(async () => action.click())
  await act(async () => (await until(link)).click())
  const record = await until(() => document.querySelector('[data-record]'))
  expect(record.dataset.record).toBe('workflows/373603')
  await act(async () => record.click())
  expect(document.querySelector('[data-record]')).toBeNull()
  expect(link()?.textContent).toBe('FU27-82054')
  act(() => root.unmount())
  host.remove()
})
