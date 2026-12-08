// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NivaroProvider } from '../../context'
import { PartnerInsightsView } from './PartnerInsightsView'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const WS = 'w1'
const ORG_A = 'a0000000-0000-4000-8000-00000000000a'
const ORG_B = 'b0000000-0000-4000-8000-00000000000b'
const ANN = 'aaaaaaaa-0000-4000-8000-000000000001'

interface Cmd {
  _method: string
  _path: string
  _params?: Record<string, unknown>
}

const summary = {
  window: { from: '', to: '' },
  orgs: [
    {
      org_id: ORG_A,
      org_name: 'Acme',
      status: 'active',
      active_people: 2,
      sessions: 3,
      page_views: 9,
      requests: 412,
      p50_ms: 80,
      p95_ms: 900,
      errors_4xx: 2,
      errors_5xx: 1,
      crashes: 1,
      replays: 2,
      last_active_at: new Date().toISOString()
    },
    {
      org_id: ORG_B,
      org_name: 'Bolt',
      status: 'active',
      active_people: 0,
      sessions: 0,
      page_views: 0,
      requests: 0,
      p50_ms: null,
      p95_ms: null,
      errors_4xx: 0,
      errors_5xx: 0,
      crashes: 0,
      replays: 0,
      last_active_at: null
    }
  ]
}
const orgView = {
  window: { from: '', to: '' },
  people: [
    {
      user_id: ANN,
      name: 'Ann Acme',
      status: 'active',
      is_org_admin: true,
      presence: 'online',
      last_active: new Date().toISOString(),
      sessions: 3,
      page_views: 9,
      email: 'ann@acme.example'
    },
    {
      user_id: 'aaaaaaaa-0000-4000-8000-000000000002',
      name: 'Ann Acme',
      status: 'active',
      is_org_admin: false,
      presence: 'offline',
      last_active: null,
      sessions: 0,
      page_views: 0,
      email: 'ann.two@acme.example'
    }
  ],
  activity: [{ action: 'partner_read', count: 4 }],
  activity_by_day: [{ day: '2026-12-07', count: 4 }],
  speed: { load_p75_ms: null, slowest: [] },
  crashes: [],
  extra: [{ key: 'bids_worked', label: 'Bids worked', value: 5, unit: 'count' }]
}

function fakeClient(fail?: string) {
  const calls: Cmd[] = []
  return {
    calls,
    request: async (cmd: Cmd) => {
      calls.push(cmd)
      const p = cmd._path
      if (fail && p.endsWith(fail)) throw Object.assign(new Error('HTTP 500 boom'), { status: 500 })
      if (p === `/admin/partner/workspaces/${WS}/insights`) return { data: summary }
      if (p.endsWith('/insights/org')) return { data: orgView }
      if (p.endsWith('/insights/traffic'))
        return {
          data: {
            window: { from: '', to: '' },
            orgs: [
              {
                org_id: ORG_A,
                org_name: 'Acme',
                people: 1,
                requests: 40,
                p95_ms: 300,
                errors_4xx: 1,
                errors_5xx: 0,
                persons: [{ user_id: ANN, name: 'Ann Acme', requests: 40, errors: 1, last_at: '' }]
              }
            ]
          }
        }
      if (p.endsWith('/insights/trail'))
        return {
          data: [
            {
              at: new Date().toISOString(),
              source: 'partner',
              action: 'read',
              user_id: ANN,
              user_name: 'Ann Acme',
              collection: 'vendor_bids',
              item: '7',
              summary: 'opened Vendor bid #7',
              text: null
            },
            {
              at: new Date().toISOString(),
              source: 'activity',
              action: 'login',
              user_id: ANN,
              user_name: 'Ann Acme',
              collection: null,
              item: null,
              summary: 'signed in with an emailed code',
              text: '{"method":"email"}'
            }
          ],
          // A short page (the sign-in fold) that is not the end: the server says so.
          meta: {
            next_before: cmd._params?.before ? null : '2026-11-01T00:00:00.000Z'
          }
        }
      if (p.endsWith('/insights/sessions'))
        return {
          data: {
            replays: [
              {
                id: 'rec-1',
                user_id: ANN,
                user_name: 'Ann Acme',
                started_at: new Date().toISOString(),
                ended_at: null,
                event_count: 120,
                clip: false
              }
            ],
            crashes: []
          }
        }
      if (p === '/presence/online')
        return {
          data: [
            {
              user_id: ANN,
              display_name: 'Ann Acme',
              is_idle: false,
              last_active: new Date().toISOString(),
              last_seen: new Date().toISOString(),
              partner: { org_id: ORG_A, org_name: 'Acme', noun: 'vendor' }
            },
            {
              user_id: 'staff-1',
              display_name: 'Sam Staff',
              is_idle: false,
              last_active: null,
              last_seen: null,
              partner: null
            }
          ]
        }
      return { data: [] }
    }
  }
}

let root: Root | null = null
beforeEach(() => {
  window.history.replaceState(null, '', '/workspaces/w1/partner/insights')
})
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

async function settle() {
  for (let i = 0; i < 15; i++) await act(async () => new Promise((r) => setTimeout(r, 0)))
}

async function mount(fail?: string, extra: { showTitle?: boolean } = {}) {
  const client = fakeClient(fail)
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () =>
    root?.render(
      <QueryClientProvider client={qc}>
        <NivaroProvider client={client as never}>
          <PartnerInsightsView
            workspaceId={WS}
            title='Vendor insights'
            replayHref={(id) => `/analytics/replays?recording=${id}`}
            crashHref={(id) => `/issues?view=crashes&issue=${id}`}
            {...extra}
          />
        </NivaroProvider>
      </QueryClientProvider>
    )
  )
  await settle()
  return { host, client }
}

const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await settle()
}
const tab = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent === label)

describe('PartnerInsightsView', () => {
  it('overview lists organisations from the summary', async () => {
    const { host } = await mount()
    expect(host.textContent).toContain('Vendor insights')
    expect(host.querySelector(`[data-pi-org="${ORG_A}"]`)?.textContent).toContain('Acme')
    expect(host.querySelector(`[data-pi-org="${ORG_B}"]`)?.textContent).toContain('Bolt')
    expect(host.textContent).toContain('412')
  })

  it('picking an organisation fills People and Trail', async () => {
    const { host, client } = await mount()
    await click(host.querySelector(`[data-pi-org="${ORG_A}"] button`))
    expect(new URLSearchParams(window.location.search).get('pi_org')).toBe(ORG_A)
    expect(host.querySelector(`[data-pi-person="${ANN}"]`)?.textContent).toContain('Ann Acme')
    await click(host.querySelector(`[data-pi-person="${ANN}"] button`))
    const trail = [...host.querySelectorAll('[data-pi-trail]')].map((li) => li.textContent)
    expect(trail[0]).toContain('Ann Acme opened Vendor bid #7')
    expect(trail[1]).toContain('Ann Acme signed in with an emailed code')
    expect(trail.join(' ')).not.toMatch(/vendor_bids|\{"method"/)
    const trailCall = client.calls.find((c) => c._path.endsWith('/insights/trail'))
    expect(trailCall?._params).toMatchObject({ org: ORG_A, user: ANN })
    // Two rows of a 50-row page, yet the server named where older rows start.
    const older = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Load older')
    await click(older)
    const calls = client.calls.filter((c) => c._path.endsWith('/insights/trail'))
    expect(calls.at(-1)?._params).toMatchObject({ before: '2026-11-01T00:00:00.000Z' })
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Load older')).toBe(
      false
    )
  })

  it('Online shows only partner rows', async () => {
    const { host } = await mount()
    await click(tab(host, 'Online'))
    expect(host.querySelector(`[data-pi-online="${ANN}"]`)).not.toBeNull()
    expect(host.textContent).not.toContain('Sam Staff')
  })

  it('a replay row links through replayHref', async () => {
    const { host } = await mount()
    await click(tab(host, 'Sessions & crashes'))
    const a = host.querySelector('[data-pi-replay="rec-1"] a') as HTMLAnchorElement | null
    expect(a?.getAttribute('href')).toBe('/analytics/replays?recording=rec-1')
  })

  it('a failed read shows QueryErrorState, never raw text', async () => {
    const { host } = await mount('/insights')
    expect(host.textContent).toMatch(/Couldn.t load partner insights/i)
    expect(host.textContent).not.toContain('HTTP 500 boom')
  })

  it('What the company sees shows its figures, extension rows included', async () => {
    const { host } = await mount()
    await click(tab(host, 'What the company sees'))
    expect(host.querySelector('[data-pi-figure="bids_worked"]')?.textContent).toContain('5')
    expect(host.textContent).toContain('Opened a record')
  })

  it('the picked tab and period use theme tokens, never slate-900 / white (efp-new re-points them)', async () => {
    const { host } = await mount()
    const picked = [
      ...host.querySelectorAll('[role="tab"][aria-selected="true"], [aria-pressed="true"]')
    ]
    expect(picked.length).toBeGreaterThan(1)
    for (const el of picked) {
      expect(el.className).toContain('bg-foreground')
      expect(el.className).toContain('text-background')
      expect(el.className).not.toMatch(/bg-slate-900|text-white/)
    }
  })

  it('a host with its own page header hides the heading, keeps the tab list named', async () => {
    const { host } = await mount(undefined, { showTitle: false })
    expect(host.querySelector('h2')).toBeNull()
    expect(host.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe(
      'Vendor insights'
    )
  })

  it('same-named people show their address; a period with no timings says so in words', async () => {
    const { host } = await mount()
    await click(host.querySelector(`[data-pi-org="${ORG_A}"] button`))
    const emails = [...host.querySelectorAll('[data-pi-person-email]')].map((e) => e.textContent)
    expect(emails).toEqual(['ann@acme.example', 'ann.two@acme.example'])
    await click(tab(host, 'What the company sees'))
    expect(host.textContent).toContain('No page timings arrived in this period.')
    expect(host.textContent).not.toMatch(/load in —/)
  })

  it('one period toggle covers both sessions and crashes, in words', async () => {
    const { host } = await mount()
    await click(tab(host, 'Sessions & crashes'))
    expect(host.querySelectorAll('fieldset[aria-label="Period"]')).toHaveLength(1)
    expect(host.textContent).toContain('No crashes in the last 7 days.')
  })
})
