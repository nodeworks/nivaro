import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { StrictMode } from 'react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { getInspectSnapshot } from './inspect/stack'
import { inspectables } from './registry/inspectables'
import { register } from './registry/registry'

const handlers = new Map<string, (p: unknown) => void>()
const socketHandlers = new Map<string, () => void>()
// Administrators get every plug-in; a core.traffic_map.view holder (not an admin) reads only.
const tmUser = vi.hoisted(() => ({
  user: { id: 'admin-1', is_admin: true } as { id: string; is_admin: boolean }
}))
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: tmUser.user }) }))
vi.mock('@/lib/socket', () => ({
  joinWatchRoom: vi.fn(() => vi.fn()),
  adminRealtime: {
    on: vi.fn((event: string, cb: (p: unknown) => void) => {
      handlers.set(event, cb)
      return () => handlers.delete(event)
    }),
    emit: vi.fn(),
    subscribeCollections: vi.fn(() => vi.fn())
  },
  getSocket: vi.fn(() => ({
    connected: true,
    on: vi.fn((event: string, cb: () => void) => socketHandlers.set(event, cb)),
    off: vi.fn((event: string) => socketHandlers.delete(event))
  }))
}))
// Down nodes are only selectable on the canvas: the stub offers one button for the db node.
vi.mock('./MapCanvas', () => ({
  MapCanvas: ({ onSelect }: { onSelect: (s: { kind: 'down'; id: string }) => void }) => (
    <div data-testid='map-canvas'>
      <button type='button' onClick={() => onSelect({ kind: 'down', id: 'db' })}>
        pick db node
      </button>
    </div>
  )
}))

import { useTrafficMap } from './context'
import { HotEntities } from './HotEntities'
import { pagePanels } from './registry/pagePanels'
import { toolbarItems } from './registry/toolbarItems'
import { SummaryStrip } from './SummaryStrip'
import TrafficMap from './TrafficMap'

const T0 = 1_800_000_000

// The page writes its view (selection, window, filters) into the address bar 250 ms after a
// change (#1166) and reads it back on mount. jsdom keeps ONE location for the whole file, so a
// test that ran past those 250 ms (any test on a loaded machine, e.g. the full suite) handed its
// selection to the next test's mount: 'SQL Server' selected instead of the busiest entity.
beforeEach(() => {
  window.history.replaceState(null, '', '/')
})
const snapshot = {
  instance: 'test-node',
  node_scope: 'this API process only',
  at: new Date(T0 * 1000).toISOString(),
  window_s: 60,
  uptime_s: 1,
  frame: 1,
  lanes: [{ id: 'items', label: 'Items', route_hint: '/api/items/:collection' }],
  entities: [
    {
      key: 'items/workflows',
      lane: 'items',
      entity: 'workflows',
      label: 'workflows',
      system: false,
      req: 120,
      read: 100,
      create: 2,
      update: 10,
      delete: 0,
      error: 8,
      p50: 100,
      p95: 558,
      series: Array.from({ length: 60 }, () => 2),
      routes: [{ route: 'GET /api/items/workflows', n: 90 }],
      callers: [{ key: 'uA', n: 100 }],
      down: { db: 120 },
      recent_errors: [
        {
          at: new Date(T0 * 1000).toISOString(),
          status: 422,
          code: 'CHANGE_REASON_REQUIRED',
          route: 'PATCH /api/items/workflows/:id',
          caller: 'uA',
          record: '371407'
        }
      ],
      recent_writes: [
        {
          at: new Date(T0 * 1000).toISOString(),
          action: 'update',
          record: 'PW26-80323',
          fields: ['vendor'],
          caller: 'uA',
          via: 'items'
        }
      ]
    }
  ],
  callers: [{ key: 'uA', req: 100, error: 4 }],
  down: [{ id: 'db', label: 'SQL Server', kind: 'db', req: 120, error: 0, p95: 240 }],
  totals: {
    req: 120,
    read: 100,
    create: 2,
    update: 10,
    delete: 0,
    error: 8,
    p50: 100,
    p95: 558,
    outbound_req: 0,
    outbound_error: 0
  },
  sockets: { count: 3, users: 2 },
  journal_seq: 77
}
const catalog = {
  collections: { workflows: { label: 'Workflows', system: false } },
  widgets: {},
  pages: {},
  queries: {},
  inbound: {},
  extensions: {},
  partners: {},
  callers: {
    uA: { label: 'Robert Lee', kind: 'person' },
    cron: { label: 'Crons & flows', kind: 'cron' },
    anon: { label: 'Unauthenticated', kind: 'anon' }
  },
  down: { db: 'SQL Server', redis: 'Redis', store: 'File storage' }
}

/** R25: the inspector renders <Link>s and reads history through react-query. */
function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TrafficMap />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

// R21: the setup file mocks `api.get`; cast so admin tsc (which includes tests) accepts the shape.
const getMock = api.get as unknown as ReturnType<typeof vi.fn<(...args: any[]) => any>>
function mockApi() {
  getMock.mockImplementation(async (url: string) => {
    if (url.includes('/traffic-map/snapshot')) return { data: { data: snapshot } }
    if (url.includes('/traffic-map/catalog')) return { data: { data: catalog } }
    return { data: { data: {} } }
  })
}
const emptyFrame = (sec: number, frame: number, sockets: number) => ({
  v: 1,
  at: new Date(sec * 1000).toISOString(),
  instance: 'test-node',
  node_scope: 'x',
  frame,
  window_s: 1,
  entities: {},
  callers: {},
  down: {},
  edges_in: {},
  edges_out: {},
  events: [],
  sockets,
  journal_seq: 78
})

describe('TrafficMap page', () => {
  beforeEach(() => {
    handlers.clear()
    socketHandlers.clear()
    getMock.mockReset()
  })

  it('seeds from the snapshot, selects the busiest entity, and applies a frame', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    expect(screen.getByTestId('tm-instance').textContent).toBe('test-node')
    expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('3')
    // R22: people comes from the snapshot's users, never a ratio
    expect(screen.getAllByText(/2 people/).length).toBeGreaterThan(0)
    expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
    expect(screen.getAllByText('CHANGE_REASON_REQUIRED', { exact: false }).length).toBeGreaterThan(
      0
    )
    expect(screen.getAllByTestId('tm-hot-row')).toHaveLength(1)
    const onFrame = handlers.get('traffic-map:frame')
    expect(onFrame).toBeTypeOf('function')
    act(() => {
      onFrame?.({
        ...emptyFrame(T0 + 1, 2, 4),
        entities: { 'items/workflows': [3, 2, 0, 1, 0, 0, 510] },
        callers: { uA: [3, 0] },
        down: { db: [3, 0, 200] },
        edges_in: { 'uA>items': 3 },
        edges_out: { 'items>db': 3 },
        events: [
          {
            t: (T0 + 1) * 1000,
            lane: 'items',
            entity: 'workflows',
            kind: 'update',
            caller: 'uA',
            route: 'items write',
            record: '371407',
            fields: ['vendor', 'objective']
          }
        ]
      })
    })
    await waitFor(() => expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('4'))
    expect(screen.getAllByText(/371407/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/vendor, objective/).length).toBeGreaterThan(0)
    expect(document.querySelector('[data-tm-event="update"]')).not.toBeNull()
  })

  it('the kind chips filter the ticker and the pause button stops applying frames', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    act(() => {
      handlers.get('traffic-map:frame')?.({
        ...emptyFrame(T0 + 1, 2, 3),
        events: [
          {
            t: (T0 + 1) * 1000,
            lane: 'items',
            entity: 'workflows',
            kind: 'update',
            caller: 'uA',
            route: 'items write',
            record: 'PW26-1',
            fields: ['vendor']
          }
        ]
      })
    })
    await waitFor(() => expect(document.querySelector('[data-tm-event="update"]')).not.toBeNull())
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'update' }))
    })
    expect(document.querySelector('[data-tm-event="update"]')).toBeNull()

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /^pause$/i }))
    })
    act(() => {
      handlers.get('traffic-map:frame')?.(emptyFrame(T0 + 2, 3, 9))
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('3')
    expect(screen.getByRole('button', { name: /^resume$/i })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('applies a batch (post-mortem 3.1) and asks for a key batch when a delta has no base', async () => {
    const { adminRealtime } = await import('@/lib/socket')
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    act(() => {
      handlers.get('traffic-map:batch')?.({
        v: 2,
        key: true,
        frames: [{ ...emptyFrame(T0 + 1, 2, 5), ext: { mix: { a: 1 } } }]
      })
    })
    await waitFor(() => expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('5'))
    expect(adminRealtime.emit).not.toHaveBeenCalledWith('traffic-map:resync', {})
    act(() => {
      const { instance: _i, node_scope: _n, ...rest } = emptyFrame(T0 + 2, 3, 6)
      handlers.get('traffic-map:batch')?.({
        v: 2,
        frames: [{ ...rest, same: ['instance', 'node_scope'], ext_same: ['mix', 'other'] }]
      })
    })
    await waitFor(() => expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('6'))
    expect(adminRealtime.emit).toHaveBeenCalledWith('traffic-map:resync', {})
  })

  it('a hidden tab leaves the watch room and rejoins + re-seeds when visible again', async () => {
    const { joinWatchRoom } = await import('@/lib/socket')
    const join = vi.mocked(joinWatchRoom)
    const leave = vi.fn()
    join.mockClear()
    join.mockImplementation(() => leave)
    let hidden = false
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    try {
      mockApi()
      renderPage()
      await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
      expect(join).toHaveBeenCalledTimes(1)
      const snaps = () =>
        getMock.mock.calls.filter((c) => String(c[0]).includes('/snapshot')).length
      const before = snaps()
      hidden = true
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(leave).toHaveBeenCalledTimes(1)
      hidden = false
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(join).toHaveBeenCalledTimes(2)
      await waitFor(() => expect(snaps()).toBeGreaterThan(before))
    } finally {
      delete (document as { hidden?: boolean }).hidden
      if (desc) Object.defineProperty(Document.prototype, 'hidden', desc)
      join.mockImplementation(() => vi.fn())
    }
  })

  it('refetches the snapshot when the socket re-authenticates (R23)', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    const snapshotCalls = () =>
      getMock.mock.calls.filter((c) => String(c[0]).includes('/snapshot')).length
    expect(snapshotCalls()).toBe(1)
    act(() => {
      socketHandlers.get('auth:ok')?.()
    })
    await waitFor(() => expect(snapshotCalls()).toBe(2))
  })

  it('shows an inline error with Retry when the snapshot fails', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/snapshot')) throw new Error('boom')
      return { data: { data: catalog } }
    })
    renderPage()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/boom/))
    mockApi()
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders counts and rates as whole or fixed numbers, never raw floats (D8)', async () => {
    const odd = {
      ...snapshot,
      entities: [
        {
          ...snapshot.entities[0],
          req: 7,
          read: 3,
          create: 1,
          update: 2,
          delete: 1,
          error: 1,
          series: Array.from({ length: 60 }, (_, i) => (i % 7 === 0 ? 3 : i % 3))
        },
        {
          ...snapshot.entities[0],
          key: 'items/regions',
          entity: 'regions',
          label: 'regions',
          req: 13,
          read: 9,
          create: 1,
          update: 1,
          delete: 1,
          error: 1,
          series: Array.from({ length: 60 }, (_, i) => (i % 5) / 3)
        }
      ],
      totals: { ...snapshot.totals, req: 20, read: 12, create: 2, update: 3, delete: 2, error: 2 }
    }
    getMock.mockImplementation(async (url: string) => ({
      data: { data: url.includes('catalog') ? catalog : odd }
    }))
    renderPage()
    await waitFor(() => expect(screen.getAllByTestId('tm-hot-row')).toHaveLength(2))
    act(() => {
      handlers.get('traffic-map:frame')?.({
        ...emptyFrame(T0 + 1, 2, 3),
        entities: { 'items/regions': [1, 0, 1, 0, 0, 0, 300] }
      })
    })
    expect(screen.getByTestId('tm-strip-rps').textContent).toMatch(/^\d+\.\d$/)
    expect(screen.getByText(/ created · /).textContent).toMatch(
      /^\d+ created · \d+ updated · \d+ deleted$/
    )
    const strip = within(document.getElementById('tm-strip') as HTMLElement)
    expect(strip.getByText(/^[\d.,]+ in window/).textContent).toMatch(/^\d+ in window/)
    for (const row of screen.getAllByTestId('tm-hot-row')) {
      const cells = row.querySelectorAll('td')
      expect(cells[1].textContent).toMatch(/^\d+(\.\d)?$/)
      expect(cells[2].textContent).toMatch(/^\d+$/)
    }
    // no float artefacts like 9.999999999999998 anywhere on the page
    const texts: string[] = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) texts.push(walker.currentNode.textContent ?? '')
    expect(texts.filter((x) => /\d\.\d{3,}|NaN|Infinity/.test(x))).toEqual([])
  })

  it('announces only the selection, not every frame (no live region on the inspector)', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-inspector-name')).toBeInTheDocument())
    expect(document.getElementById('tm-inspector')?.getAttribute('aria-live')).toBeNull()
    expect(document.getElementById('tm-inspector-announce')?.textContent).toBe(
      'Inspecting workflows'
    )
  })

  it('drops frames while the tab is hidden and re-seeds on return (visibilitychange)', async () => {
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    try {
      mockApi()
      renderPage()
      await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
      const snapshotCalls = () =>
        getMock.mock.calls.filter((c) => String(c[0]).includes('/snapshot')).length
      hidden = true
      act(() => {
        handlers.get('traffic-map:frame')?.(emptyFrame(T0 + 1, 2, 9))
      })
      expect(screen.getByTestId('tm-strip-sockets').textContent).toBe('3')
      expect(snapshotCalls()).toBe(1)
      hidden = false
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(snapshotCalls()).toBe(2))
    } finally {
      delete (document as unknown as { hidden?: boolean }).hidden
    }
  })

  it('the empty ticker names the selected window', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByText(/No traffic in the last 60 s/)).toBeInTheDocument())
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '5m' }))
    })
    await waitFor(() =>
      expect(screen.getByText(/No traffic in the last 5 min/)).toBeInTheDocument()
    )
  })

  it('fades only newly arrived events, not older rows revealed by a filter', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'read' }))
    })
    const ev = (t: number, kind: string, record?: string) => ({
      t,
      lane: 'items',
      entity: 'workflows',
      kind,
      caller: 'uA',
      route: 'GET /api/items/workflows',
      record
    })
    act(() => {
      handlers.get('traffic-map:frame')?.({
        ...emptyFrame(T0 + 1, 2, 3),
        events: [ev((T0 + 1) * 1000, 'read')]
      })
    })
    expect(document.querySelector('[data-tm-event="read"]')).toBeNull()
    act(() => {
      handlers.get('traffic-map:frame')?.({
        ...emptyFrame(T0 + 2, 3, 3),
        events: [ev((T0 + 2) * 1000, 'update', 'PW26-9')]
      })
    })
    expect(document.querySelector('[data-tm-event="update"]')?.className).toMatch(/tm-ev-fresh/)
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'read' }))
    })
    const read = document.querySelector('[data-tm-event="read"]')
    expect(read).not.toBeNull()
    expect(read?.className).not.toMatch(/tm-ev-fresh/)
  })

  it('strip and hot table round fractional inputs (seeded counts are spread as fractions)', () => {
    const f = 9.999999999999998
    render(
      <>
        <SummaryStrip
          d={{
            rps: 1.4000000000000012,
            series: [1, 2],
            p95: 557.6,
            p50: 99.4,
            req: 120.00000000000001,
            errN: f,
            lastError: null,
            writesPerMin: 12.000000000000002,
            writesMix: { create: 1.4000000000000012, update: f, delete: 0.6000000000000001 },
            outboundPerMin: 2.3333333333333335,
            outboundErr: 1.0000000000000002,
            partners: ['MDSi'],
            sockets: 3,
            users: 2.0000000000000004,
            peak: 3
          }}
        />
        <HotEntities
          rows={[
            {
              key: 'items/workflows',
              lane: 'items',
              entity: 'workflows',
              rps: 0.23333333333333334,
              wpm: 1.4000000000000012,
              p95: 558.3,
              errPct: 2.857142857142857,
              series: [1]
            }
          ]}
          catalog={null}
          selectedKey={null}
          onSelect={() => {}}
          loading={false}
        />
      </>
    )
    expect(screen.getByTestId('tm-strip-rps').textContent).toBe('1.4')
    expect(screen.getByText(/ created · /).textContent).toBe('1 created · 10 updated · 1 deleted')
    expect(screen.getByText(/^[\d.,]+ in window/).textContent).toBe('10 in window')
    expect(screen.getByText(/failed/).textContent).toBe('1 failed')
    expect(screen.getByTestId('tm-strip-writes').textContent).toBe('12')
    const cells = screen.getByTestId('tm-hot-row').querySelectorAll('td')
    expect(cells[1].textContent).toBe('0.2')
    expect(cells[2].textContent).toBe('1')
    expect(cells[3].textContent).toBe('558 ms')
    expect(cells[4].textContent).toBe('2.9%')
  })
})

const historyBody = {
  key: 'items/workflows',
  hours: 6,
  bucket_s: 300,
  series: Array.from({ length: 72 }, (_, i) => ({
    t: new Date(T0 * 1000 + i * 300_000).toISOString(),
    req: 10,
    error: i === 71 ? 2 : 0,
    p95: 400
  })),
  totals: { req: 720, read: 600, write_requests: 100, error: 20, p50: 150, p95: 610 },
  status_codes: { '200': 700, '422': 20 },
  top_routes: [{ route: 'GET /api/items/workflows', n: 500 }],
  top_callers: [{ key: 'uA', n: 700 }],
  issues: [
    {
      id: 9120,
      title: '[server] GET /api/items/workflows: KnexTimeoutError',
      severity: 'high',
      status: 'open',
      occurrence_count: 4,
      last_seen_at: new Date(T0 * 1000).toISOString()
    }
  ],
  slow_traces: [
    {
      id: 't1',
      route: '/api/items/workflows',
      total_ms: 4120,
      ts: new Date(T0 * 1000).toISOString()
    }
  ],
  truncated: true
}

describe('inspector history', () => {
  beforeEach(() => {
    handlers.clear()
    socketHandlers.clear()
    getMock.mockReset()
  })

  it('switching to 6h fetches the entity history and shows issues and slow traces', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/traffic-map/snapshot')) return { data: { data: snapshot } }
      if (url.includes('/traffic-map/catalog')) return { data: { data: catalog } }
      if (url.includes('/traffic-map/entity/items/workflows?hours=6'))
        return { data: { data: historyBody } }
      return { data: { data: {} } }
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
    )
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true')
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '6h' }))
    })
    await waitFor(() => expect(screen.getByText(/KnexTimeoutError/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '6h' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('tm-inspector-req').textContent).toBe('720')
    expect(screen.getByRole('link', { name: /KnexTimeoutError/ })).toHaveAttribute(
      'href',
      '/issues/9120'
    )
    expect(screen.getByText(/4\.1 s/).closest('a')).toHaveAttribute('href', '/analytics/api')
    expect(screen.getByText('422')).toBeInTheDocument()
    expect(screen.getByText(/Requests per 5 minutes · last 6 hours/)).toBeInTheDocument()
    expect(document.getElementById('tm-history-truncated')).not.toBeNull()
    // live-only sections are replaced while a range is chosen
    expect(screen.queryByText('Recent writes')).toBeNull()
    expect(document.getElementById('tm-inspector-announce')?.textContent).toBe(
      'Inspecting workflows, last 6 hours'
    )
    // back to Live restores the ring view
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Live' }))
    })
    expect(screen.getByText('Recent writes')).toBeInTheDocument()
    expect(screen.queryByText(/KnexTimeoutError/)).toBeNull()
  })

  it('shows an inline error, and Retry shows the skeleton until the history lands', async () => {
    let fail = true
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/traffic-map/snapshot')) return { data: { data: snapshot } }
      if (url.includes('/traffic-map/catalog')) return { data: { data: catalog } }
      if (url.includes('/traffic-map/entity/items/workflows?hours=1')) {
        if (fail) throw new Error('boom')
        return { data: { data: { ...historyBody, hours: 1, bucket_s: 60 } } }
      }
      return { data: { data: {} } }
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
    )
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '1h' }))
    })
    await waitFor(() => expect(document.getElementById('tm-history-error')).not.toBeNull())
    expect(screen.getByRole('alert').textContent).toMatch(/boom/)
    fail = false
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const base = getMock.getMockImplementation() as (url: string) => Promise<unknown>
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/traffic-map/entity/')) await gate
      return base(url)
    })
    act(() => {
      fireEvent.click(document.getElementById('tm-history-retry') as HTMLElement)
    })
    await waitFor(() => expect(screen.getByTestId('tm-history-loading')).toBeInTheDocument())
    expect(document.getElementById('tm-history-error')).toBeNull()
    release()
    await waitFor(() => expect(screen.getByTestId('tm-inspector-req').textContent).toBe('720'))
    expect(screen.getByText(/Requests per minute · last hour/)).toBeInTheDocument()
  })
})

describe('inspector history — down nodes and live', () => {
  beforeEach(() => {
    handlers.clear()
    socketHandlers.clear()
    getMock.mockReset()
  })

  it('never asks for history while Live; a store node shows its note and a DB Health link', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/traffic-map/snapshot')) return { data: { data: snapshot } }
      if (url.includes('/traffic-map/catalog')) return { data: { data: catalog } }
      if (url.includes('/traffic-map/down/db?hours=6'))
        return {
          data: {
            data: {
              key: 'db',
              hours: 6,
              series: [],
              note: 'Per-request attribution only — see DB Health for server-side figures.'
            }
          }
        }
      return { data: { data: {} } }
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
    )
    const historyCalls = () =>
      getMock.mock.calls.filter((c) => /\/traffic-map\/(entity|down)\//.test(String(c[0]))).length
    expect(historyCalls()).toBe(0)
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'pick db node' }))
    })
    await waitFor(() =>
      expect(screen.getByTestId('tm-inspector-name').textContent).toBe('SQL Server')
    )
    // #1166: the selection reaches the address bar (and the next test must not inherit it)
    await waitFor(() => expect(window.location.search).toContain('sel=down%3Adb'))
    expect(historyCalls()).toBe(0)
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '6h' }))
    })
    await waitFor(() => expect(document.getElementById('tm-history-note')).not.toBeNull())
    expect(screen.getByText(/Per-request attribution only/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Database' })).toHaveAttribute('href', '/database')
    expect(screen.queryByTestId('tm-inspector-req')).toBeNull()
    expect(document.querySelector('#tm-inspector svg')).toBeNull()
    expect(historyCalls()).toBe(1)
  })
})

describe('history helpers', () => {
  it('builds entity and down urls and only offers history for entities and down nodes', async () => {
    const { historyAvailable, historyUrl } = await import('./Inspector')
    expect(historyUrl({ kind: 'entity', id: 'graphql/getWorkflow.v2' }, 24)).toBe(
      '/traffic-map/entity/graphql/getWorkflow.v2?hours=24'
    )
    expect(historyUrl({ kind: 'down', id: 'ext:12' }, 1)).toBe('/traffic-map/down/ext%3A12?hours=1')
    expect(historyAvailable({ kind: 'lane', id: 'items' })).toBe(false)
    expect(historyAvailable({ kind: 'caller', id: 'uA' })).toBe(false)
    expect(historyAvailable({ kind: 'entity', id: 'items/__other__' })).toBe(false)
    expect(historyAvailable({ kind: 'entity', id: 'other/__background__' })).toBe(false)
    expect(historyAvailable({ kind: 'down', id: 'db' })).toBe(true)
  })
})

describe('final-review fixes', () => {
  beforeEach(() => {
    handlers.clear()
    socketHandlers.clear()
    getMock.mockReset()
  })

  it('a 503 from the history route shows the error state with the server message', async () => {
    getMock.mockImplementation(async (url: string) => {
      if (url.includes('/traffic-map/snapshot')) return { data: { data: snapshot } }
      if (url.includes('/traffic-map/catalog')) return { data: { data: catalog } }
      if (url.includes('/traffic-map/entity/items/workflows?hours=1')) {
        throw Object.assign(new Error('Request failed with status code 503'), {
          response: {
            status: 503,
            data: {
              error: 'Traffic history could not be read right now',
              code: 'TRAFFIC_HISTORY_UNAVAILABLE'
            }
          }
        })
      }
      return { data: { data: {} } }
    })
    renderPage()
    await waitFor(() =>
      expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
    )
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: '1h' }))
    })
    await waitFor(() => expect(document.getElementById('tm-history-error')).not.toBeNull())
    expect(screen.getByRole('alert').textContent).toMatch(/could not be read/)
    expect(document.getElementById('tm-history-retry')).not.toBeNull()
  })

  it('refetches the catalog when a frame names an unknown caller, at most once a minute', async () => {
    let now = 1_000_000_000_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      mockApi()
      renderPage()
      await waitFor(() =>
        expect(screen.getByTestId('tm-inspector-name').textContent).toBe('workflows')
      )
      const catalogCalls = () =>
        getMock.mock.calls.filter((c) => String(c[0]).includes('/traffic-map/catalog')).length
      expect(catalogCalls()).toBe(1)
      const onFrame = handlers.get('traffic-map:frame')
      // A known caller never refetches.
      act(() => {
        onFrame?.({ ...emptyFrame(T0 + 1, 2, 1), callers: { uA: [1, 0] } })
      })
      now += 61_000
      act(() => {
        onFrame?.({ ...emptyFrame(T0 + 2, 3, 1), callers: { uA: [1, 0] } })
      })
      expect(catalogCalls()).toBe(1)
      // An unknown caller does…
      act(() => {
        onFrame?.({ ...emptyFrame(T0 + 3, 4, 1), callers: { uNEWPERSON: [1, 0] } })
      })
      await waitFor(() => expect(catalogCalls()).toBe(2))
      // …but not again inside the minute, even for another unknown partner.
      act(() => {
        onFrame?.({ ...emptyFrame(T0 + 4, 5, 1), down: { 'ext:42': [1, 0, 10] } })
      })
      expect(catalogCalls()).toBe(2)
      now += 61_000
      act(() => {
        onFrame?.({ ...emptyFrame(T0 + 5, 6, 1), down: { 'ext:42': [1, 0, 10] } })
      })
      await waitFor(() => expect(catalogCalls()).toBe(3))
    } finally {
      spy.mockRestore()
    }
  })

  it('catalogMissing checks callers and partners, and a null catalog is missing', async () => {
    const { catalogMissing } = await import('./TrafficMap')
    const cat = { ...catalog, partners: { '3': 'MDSi' } } as never
    expect(catalogMissing(null, [])).toBe(true)
    expect(catalogMissing(cat, ['uA', 'cron'], ['db', 'ext:3'])).toBe(false)
    expect(catalogMissing(cat, ['uB'])).toBe(true)
    expect(catalogMissing(cat, [], ['ext:9'])).toBe(true)
  })

  it('labels the background pseudo-entity', async () => {
    const { entityLabel } = await import('./EventTicker')
    expect(entityLabel(null, 'other', '__background__')).toBe('Background jobs')
    expect(entityLabel(catalog as never, 'other', '__background__')).toBe('Background jobs')
  })
})

describe('plug-in seams on the page', () => {
  beforeEach(() => {
    handlers.clear()
    socketHandlers.clear()
    getMock.mockReset()
  })
  it('toolbar items and page panels render inside the page context', async () => {
    function LensToggle() {
      const { win, setFilters } = useTrafficMap()
      return (
        <button type='button' onClick={() => setFilters((f) => ({ ...f, win: 300 }))}>
          Lens {win}
        </button>
      )
    }
    function InFlight() {
      const { ready, selection } = useTrafficMap()
      return <section>In flight {ready ? (selection?.id ?? 'none') : 'loading'}</section>
    }
    toolbarItems.push({ id: 'lens', Component: LensToggle })
    pagePanels.push({ id: 'inflight', Component: InFlight })
    try {
      mockApi()
      renderPage()
      await waitFor(() => expect(screen.getByText('In flight items/workflows')).toBeTruthy())
      fireEvent.click(screen.getByText('Lens 60'))
      await waitFor(() => expect(screen.getByText('Lens 300')).toBeTruthy())
      expect(document.querySelector('[data-tm-page-panels]')).not.toBeNull()
    } finally {
      toolbarItems.splice(0)
      pagePanels.splice(0)
    }
  })
  it('a holder (not an admin) gets the map with no plug-in controls, panels or history', async () => {
    const Act = () => <button type='button'>Pause this node</button>
    const Panel = () => <section>Admin panel</section>
    toolbarItems.push({ id: 'pause', Component: Act })
    pagePanels.push({ id: 'admin-panel', Component: Panel })
    tmUser.user = { id: 'holder-1', is_admin: false }
    try {
      mockApi()
      renderPage()
      await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
      expect(screen.queryByText('Pause this node')).toBeNull()
      expect(screen.queryByText('Admin panel')).toBeNull()
      expect(document.querySelector('[data-tm-page-panels]')).toBeNull()
      // Only holder routes were read (api routes/traffic-map.ts TRAFFIC_MAP_HOLDER_ROUTES).
      const holderRoutes = [
        '/snapshot',
        '/catalog',
        '/entity-detail',
        '/topology',
        '/source-detail',
        '/environment',
        '/node-info',
        '/platform-nodes',
        '/map-settings',
        '/cluster-snapshot',
        '/summary'
      ]
      for (const [url] of getMock.mock.calls as Array<[string]>) {
        if (!String(url).startsWith('/traffic-map')) continue
        const route = String(url).slice('/traffic-map'.length).split('?')[0]
        expect(holderRoutes, String(url)).toContain(route)
      }
    } finally {
      tmUser.user = { id: 'admin-1', is_admin: true }
      toolbarItems.splice(0)
      pagePanels.splice(0)
    }
  })
  it('no page-panel row while nothing is registered', async () => {
    mockApi()
    renderPage()
    await waitFor(() => expect(screen.getByTestId('tm-strip-rps').textContent).toBe('2.0'))
    expect(document.querySelector('[data-tm-page-panels]')).toBeNull()
  })
  it('restores an inspect= link under StrictMode and closes the stack on unmount', async () => {
    mockApi()
    register(inspectables, { id: 'entity', label: 'Entity', Panel: () => <p>Entity panel</p> })
    // the page writes the param through URLSearchParams, so the encoded id is encoded once more
    const qs = new URLSearchParams({ inspect: 'entity:items%2Fworkflows@5' }).toString()
    window.history.replaceState(null, '', `/traffic-map?${qs}`)
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const view = render(
        <StrictMode>
          <QueryClientProvider client={qc}>
            <MemoryRouter>
              <TrafficMap />
            </MemoryRouter>
          </QueryClientProvider>
        </StrictMode>
      )
      expect(await screen.findByText('Entity panel')).toBeTruthy()
      expect(getInspectSnapshot().levels).toEqual([
        { kind: 'entity', id: 'items/workflows', at: 5 }
      ])
      view.unmount()
      expect(getInspectSnapshot().levels).toEqual([])
    } finally {
      inspectables.splice(
        inspectables.findIndex((x) => x.id === 'entity'),
        1
      )
      window.history.replaceState(null, '', '/')
    }
  })
})
