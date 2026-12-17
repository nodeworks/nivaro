// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { cellDrillView } from './PageRenderer'
import {
  type PivotCellClick,
  pivotQueryRows,
  QueryTable,
  type QueryTableConfig,
  UNDATED_KEY
} from './QueryTable'

// Budget Performance → View Spend: every year of a project's spend, one
// year's months broken out, Prior / Later years around them, a year total and
// a project total, and an amount opens what makes it up.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const long = [
  { core_group: 'ISP', category: 'ISP - Labor', spend_date: '2024-05', v: 100 },
  { core_group: 'ISP', category: 'ISP - Labor', spend_date: '2025-11', v: 50 },
  { core_group: 'ISP', category: 'ISP - Labor', spend_date: '2026-03', v: 10 },
  { core_group: 'ISP', category: 'ISP - Materials', spend_date: '2026-03', v: 5 },
  { core_group: 'ISP', category: 'ISP - Materials', spend_date: '2027-01', v: 7 },
  { core_group: 'ISP', category: 'ISP - Materials', spend_date: '2028-02', v: 3 },
  { core_group: 'Other', category: 'Other - Fees', spend_date: UNDATED_KEY, v: 2 }
]
const pivot = {
  date_field: 'spend_date',
  value_field: 'v',
  key_fields: ['category', 'core_group'],
  year_picker: true,
  before_after: true,
  totals: 'year+all' as const,
  year_total_label: 'Year total',
  total_label: 'Project total'
}

describe('pivotQueryRows: before_after + year+all', () => {
  it('folds other years into Prior / Later and adds a year total beside the project total', () => {
    const { rows, columns, years } = pivotQueryRows(long, pivot, 2026)
    expect(columns.map((c) => c.label)).toEqual([
      'Prior years',
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
      'Later years',
      'Undated',
      'Year total',
      'Project total'
    ])
    const labor = rows.find((r) => r.category === 'ISP - Labor')!
    expect(labor).toMatchObject({ prior: 150, mar: 10, year_total: 10, total: 160 })
    const mat = rows.find((r) => r.category === 'ISP - Materials')!
    expect(mat).toMatchObject({ mar: 5, later: 10, year_total: 5, total: 15 })
    const fees = rows.find((r) => r.category === 'Other - Fees')!
    expect(fees).toMatchObject({ undated: 2, total: 2 })
    expect(fees.year_total).toBeUndefined()
    expect(years).toEqual([2024, 2025, 2026, 2027, 2028])
  })

  it('names every generated column’s period for drills', () => {
    const { periods } = pivotQueryRows(long, pivot, 2026, 'quarter')
    expect(periods.prior.period).toBe('before:2026')
    expect(periods.later.period).toBe('after:2026')
    expect(periods.mar.period).toBe('2026-03')
    expect(periods.q1.period).toBe('2026-Q1')
    expect(periods.year_total.period).toBe('year:2026')
    expect(periods.total.period).toBe('all')
    expect(periods.undated.period).toBe('undated')
  })

  it('leaves an old config exactly as it was', () => {
    const old = { date_field: 'spend_date', value_field: 'v', key_fields: ['category'] }
    const { columns } = pivotQueryRows(long, old, 2026)
    expect(columns.map((c) => c.field)).toEqual([
      'y2024',
      'y2025',
      'jan',
      'feb',
      'mar',
      'apr',
      'may',
      'jun',
      'jul',
      'aug',
      'sep',
      'oct',
      'nov',
      'dec',
      'y2027',
      'y2028',
      'undated',
      'total'
    ])
    expect(columns.at(-1)?.label).toBe('Total')
  })
})

let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
})

async function mount(config: QueryTableConfig, clicks: PivotCellClick[]) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(<QueryTable rows={long} config={config} onCellClick={(c) => clicks.push(c)} />)
  )
  return host
}

const tableConfig = (extra: Partial<QueryTableConfig['pivot']> = {}): QueryTableConfig => ({
  tree_group_by: 'core_group',
  totals: true,
  columns: [{ field: 'category', label: 'Category' }],
  pivot: { ...pivot, year: 2026, cell_drill: { query_slug: 'detail' }, ...extra }
})

describe('QueryTable: amount drills', () => {
  it('opens a leaf amount with its keys and month', async () => {
    const clicks: PivotCellClick[] = []
    const host = await mount(tableConfig(), clicks)
    const leaf = [...host.querySelectorAll<HTMLButtonElement>('[data-qt-cell-drill="mar"]')].find(
      (b) => b.closest('tr')?.textContent?.includes('ISP - Labor')
    )!
    await act(async () => leaf.click())
    expect(clicks[0]).toMatchObject({
      period: '2026-03',
      periodLabel: 'Mar 2026',
      keys: { category: 'ISP - Labor', core_group: 'ISP' },
      value: 10
    })
  })

  it('a section amount names only the section key; the label toggles, the amount does not', async () => {
    const clicks: PivotCellClick[] = []
    const host = await mount(tableConfig(), clicks)
    const before = host.querySelectorAll('tbody tr').length
    const prior = [
      ...host.querySelectorAll<HTMLButtonElement>('[data-qt-cell-drill="prior"]')
    ].find((b) => b.closest('tr')?.querySelector('[data-qt-tree-label]'))!
    await act(async () => prior.click())
    expect(clicks[0]).toMatchObject({
      period: 'before:2026',
      keys: { core_group: 'ISP' },
      value: 150
    })
    expect(host.querySelectorAll('tbody tr').length).toBe(before)
    const label = host.querySelector<HTMLButtonElement>('[data-qt-tree-label]')!
    await act(async () => label.click())
    expect(host.querySelectorAll('tbody tr').length).toBeLessThan(before)
  })

  it('the totals row drills with no keys; zero cells stay plain', async () => {
    const clicks: PivotCellClick[] = []
    const host = await mount(tableConfig(), clicks)
    const foot = host.querySelector<HTMLButtonElement>('tfoot [data-qt-cell-drill="total"]')!
    await act(async () => foot.click())
    expect(clicks[0]).toMatchObject({ period: 'all', keys: {}, value: 177 })
    expect(host.querySelector('tfoot [data-qt-cell-drill="feb"]')).toBeNull()
  })

  it('the year picker lists every year with spend and re-pivots', async () => {
    const clicks: PivotCellClick[] = []
    const host = await mount(tableConfig(), clicks)
    const years = [...host.querySelectorAll('[data-qt-year]')].map((b) => b.textContent)
    expect(years).toEqual(['2024', '2025', '2026', '2027', '2028'])
    const y2027 = host.querySelector<HTMLButtonElement>('[data-qt-year="2027"]')!
    await act(async () => y2027.click())
    const jan = host.querySelector<HTMLButtonElement>('tfoot [data-qt-cell-drill="jan"]')!
    await act(async () => jan.click())
    expect(clicks[0]).toMatchObject({ period: '2027-01', value: 7 })
    expect(host.textContent).toContain('Year total')
  })

  it('without cell_drill a section row still toggles from anywhere', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () =>
      root?.render(
        <QueryTable rows={long} config={{ ...tableConfig(), pivot: { ...pivot, year: 2026 } }} />
      )
    )
    expect(host.querySelector('[data-qt-cell-drill]')).toBeNull()
    const before = host.querySelectorAll('tbody tr').length
    const section = host.querySelector<HTMLTableRowElement>('tbody tr.cursor-pointer')!
    await act(async () => section.click())
    expect(host.querySelectorAll('tbody tr').length).toBeLessThan(before)
  })
})

describe('cellDrillView', () => {
  it('resolves $cell tokens, drops unshared keys and fills the title', () => {
    const view = cellDrillView(
      {
        query_slug: 'project-spend-detail',
        params: {
          projects: '$param.projects',
          category: '$cell.category',
          core_group: '$cell.core_group',
          period: '$cell.period'
        },
        title: '{{cell.row}} · {{cell.period_label}}',
        note: 'Adds up to {{cell.value}}'
      },
      {
        period: '2026-03',
        periodLabel: 'Mar 2026',
        columnLabel: 'Mar',
        rowLabel: 'ISP',
        keys: { core_group: 'ISP' },
        value: 15,
        row: null
      },
      (v) => (v === '$param.projects' ? '131001' : undefined)
    )
    expect(view.config.params).toEqual({ projects: '131001', core_group: 'ISP', period: '2026-03' })
    expect(view.title).toBe('ISP · Mar 2026')
    expect(view.note).toBe('Adds up to $15.00')
  })
})
