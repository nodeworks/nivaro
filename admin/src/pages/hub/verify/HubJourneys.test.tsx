import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Browser journeys card on the Smoke checks tab: the list with its trend, a run's steps and
// picture, the production "only looks" rule in the editor, and what owners do not see.

const proto = Element.prototype as unknown as Record<string, unknown>
proto.scrollIntoView ??= vi.fn()
proto.hasPointerCapture ??= () => false
proto.releasePointerCapture ??= vi.fn()

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }))
vi.mock('@/lib/api', () => ({
  api: {
    get: (url: string) => h.get(url),
    post: (url: string, body?: unknown) => h.post(url, body),
    put: (url: string, body?: unknown) => h.put(url, body),
    delete: (url: string) => h.delete(url)
  }
}))

const { JourneysCard } = await import('./HubJourneys')

const journey = {
  id: 3,
  app_id: 1,
  environment_id: 9,
  name: 'Open projects',
  enabled: true,
  steps: [
    { id: 'aaaaaaaa', kind: 'goto', path: '/' },
    { id: 'bbbbbbbb', kind: 'sign_in' },
    { id: 'cccccccc', kind: 'wait_text', text: 'Projects' }
  ],
  viewport: 'desktop',
  max_seconds: 60,
  after_deploys: true,
  settle_seconds: 30,
  schedule_minutes: 15,
  on_fail: 'notify',
  alert: 'page',
  alert_after: 2,
  writes_allowed: false,
  writes_reason: null,
  read_only: true,
  writes_allowed_by: null,
  writes_allowed_at: null,
  fail_streak: 2,
  alerted_at: null,
  incident_id: null,
  updated_at: '2026-11-30T10:00:00Z'
}

const run = {
  id: 41,
  journey_id: 3,
  environment_id: 9,
  name: 'Open projects',
  trigger: 'schedule',
  version: null,
  status: 'failed',
  steps: [
    {
      id: 'aaaaaaaa',
      kind: 'goto',
      words: 'Go to /',
      ok: true,
      judged: true,
      ms: 900,
      reason: null,
      shot: null
    },
    {
      id: 'bbbbbbbb',
      kind: 'sign_in',
      words: 'Sign in as the smoke account',
      ok: true,
      judged: true,
      ms: 120,
      reason: null,
      shot: null
    },
    {
      id: 'cccccccc',
      kind: 'wait_text',
      words: 'Wait for “Projects”',
      ok: false,
      judged: true,
      ms: 10000,
      reason: '“Projects” did not show in 10 s',
      shot: 0
    }
  ],
  shots: 1,
  blocked_hosts: ['fonts.example.net'],
  sandbox: 'off',
  code: null,
  ms: 11200,
  failed_step: 3,
  reason: 'Step 3 of 3 (Wait for “Projects”): “Projects” did not show in 10 s — 2 passed before it',
  due_at: '2026-11-30T11:00:00Z',
  started_at: '2026-11-30T11:00:00Z',
  finished_at: '2026-11-30T11:00:11Z',
  created_at: '2026-11-30T11:00:00Z'
}

function answer(
  production: boolean,
  browser = { available: true, sandbox: 'required', runs_as: 'hub' }
) {
  h.get.mockImplementation(async () => ({
    data: {
      data: {
        production,
        max_journeys: 5,
        browser,
        journeys: [journey],
        trends: [
          {
            journey_id: 3,
            recent: [
              {
                id: 40,
                status: 'passed',
                ms: 4200,
                at: '2026-11-30T10:45:00Z',
                trigger: 'schedule'
              },
              {
                id: 41,
                status: 'failed',
                ms: 11200,
                at: '2026-11-30T11:00:11Z',
                trigger: 'schedule'
              }
            ],
            passed_24h: 1,
            total_24h: 2,
            passed_7d: 1,
            total_7d: 2,
            median_ms: 4200,
            slowest_ms: 4200
          }
        ],
        runs: [run]
      }
    }
  }))
}

function mount(props: Partial<Parameters<typeof JourneysCard>[0]> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <JourneysCard envId={9} isAdmin linked openJourney={null} openRun={null} {...props} />
    </QueryClientProvider>
  )
}

afterEach(() => vi.clearAllMocks())

describe('JourneysCard', () => {
  it('lists a journey with its schedule, trend and streak, and opens a run with its picture', async () => {
    answer(false)
    mount({ openJourney: 3, openRun: 41 })
    expect(await screen.findByText('Open projects')).toBeTruthy()
    expect(screen.getByText('3 steps, after deploys and every 15 min')).toBeTruthy()
    expect(screen.getByText('2 failed in a row')).toBeTruthy()
    expect(screen.getByText(/24 h 50% · 7 d 50% · median 4.2 s/)).toBeTruthy()
    expect(screen.getByText('“Projects” did not show in 10 s')).toBeTruthy()
    const img = screen.getByAltText('Page at step Wait for “Projects”') as HTMLImageElement
    expect(img.getAttribute('src')).toBe('/api/hub/journey-runs/41/screenshots/0')
    expect(screen.getByText(/fonts.example.net/)).toBeTruthy()
    expect(screen.getByText(/without its own sandbox/)).toBeTruthy()
  })

  it('owners see no add, run or edit controls', async () => {
    answer(false)
    mount({ isAdmin: false })
    await screen.findByText('Open projects')
    expect(screen.queryByText('Add a journey')).toBeNull()
    expect(screen.queryByText('Run now')).toBeNull()
    expect(screen.queryByText('Edit')).toBeNull()
  })

  it('on production, saves a read-only journey (no allowed mark) and sends steps without draft keys', async () => {
    answer(true)
    h.put.mockResolvedValue({ data: { data: journey } })
    mount()
    await screen.findByText(/journeys here only look/)
    fireEvent.click(screen.getByText('Edit'))
    // Turn the last step into a fill step.
    const stepKinds = screen.getAllByLabelText(/^Step \d kind$/)
    expect(stepKinds).toHaveLength(3)
    fireEvent.click(screen.getByText('Add a step'))
    const label = screen.getAllByLabelText('Its name')
    expect(label.length).toBe(1)
    // A click step does not type: saving is allowed.
    const save = screen.getByText('Save journey').closest('button') as HTMLButtonElement
    fireEvent.change(label[0], { target: { value: 'Projects' } })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1))
    const body = h.put.mock.calls[0][1] as {
      steps: Array<{ kind: string; key?: string }>
      writes_allowed: boolean
    }
    expect(body.steps.map((s) => s.kind)).toEqual(['goto', 'sign_in', 'wait_text', 'click'])
    expect(body.steps.every((s) => !('key' in s))).toBe(true)
    expect(body.writes_allowed).toBe(false)
  })

  it('says when journeys cannot run here and what the operator can do', async () => {
    answer(false, { available: true, sandbox: 'refused', runs_as: 'hub' })
    mount()
    expect(await screen.findByText(/HUB_JOURNEYS_UNSANDBOXED=on/)).toBeTruthy()
    expect(screen.getByText(/never run without it/)).toBeTruthy()
  })
})
