import type { DocSection } from '../types.js'

export const lowCodePageBuilder: DocSection = {
  id: 'page-builder',
  label: 'Page Builder',
  content: [
    { type: 'h1', id: 'page-builder', text: 'Page Builder' },
    {
      type: 'p',
      text: 'Build internal pages without code: compose widgets on a grid and publish to a slug. Pages are stored in `nivaro_pages`, managed at /pages-admin, edited in the drag-and-drop builder at /pages-admin/:id/edit, and viewed at /p/:slug.'
    },
    { type: 'h3', text: 'Widgets' },
    {
      type: 'table',
      head: ['Widget', 'Renders'],
      rows: [
        ['table', 'A filtered, column-picked view of any collection'],
        ['kpi', 'A single aggregate number (count/sum/avg) with label'],
        ['markdown', 'Rich text / documentation blocks'],
        ['iframe', 'An embedded external page'],
        ['recent-activity', 'Latest activity entries, optionally scoped to a collection'],
        [
          'query',
          'A custom query rendered as a table, with optional filters, stat strip, row actions and drill sheets'
        ],
        ['matrix', 'A tuple-scoped value grid over a target collection'],
        ['record-grid', 'An editable grid over a collection, with scope pickers and month sets']
      ]
    },
    { type: 'h3', text: 'Admin-only widgets' },
    {
      type: 'p',
      text: 'Any widget whose config has `admin_only: true` is shown to administrators only (judged on the admin flag, not on role permissions). Use it for setup editors, such as budget targets or cost tables, that only administrators change. Hiding the widget does not secure the data: the server must still refuse writes from everyone else.'
    },
    { type: 'h3', text: 'Value formats on record widgets' },
    {
      type: 'p',
      text: 'A value pill on a record widget may carry `format`: `currency` (two decimals), `integer`, `percent` (a 0–100 figure, shown with one decimal and a % sign) or none (up to two decimals). A null value renders as —.'
    },
    { type: 'h3', text: 'Drill sheets' },
    {
      type: 'p',
      text: 'A query widget\'s `row_click.sheet` (and each `row_actions[].sheet`) takes `title`, `width`, `tabs` (each a nested query view or a matrix), an optional `header` — `{ query_slug, params, stats }`, a query of its own rendered as stat tiles above the tabs with the same `$row.` / `$param.` / `$filters.` tokens as a tab — and `initial_tab`, the zero-based tab to open first. The header and each tab may carry a `note`: one quiet line saying what the figures cover ("Project lifetime — every funding year" over the tiles, "Spend dated in {{funding_years}}" over a filtered tab), where `{{param}}` reads that view\'s resolved params and an unset one reads `all`.'
    },
    {
      type: 'p',
      text: 'With `row_click.drill` (`{ collection, id_field }`) a row opens its record in a sheet on top, and closing it returns to the same tab. Mark a column `link: true` to draw its value as a link.'
    },
    { type: 'h3', text: 'Month pivots' },
    {
      type: 'p',
      text: "A query table's `pivot` turns long rows (keys, a `yyyy-MM` date, a value) into one row per key with Jan–Dec of one year. By default every other year gets its own column, an `Undated` column appears when rows carry that key, and `Total` sums everything. These keys change that:"
    },
    {
      type: 'table',
      head: ['Key', 'Meaning'],
      rows: [
        [
          'year / year_param',
          'Which year is broken out by month: a fixed year, or the first value of a widget param. Without either, the current year'
        ],
        [
          'year_picker',
          'A row of year buttons above the table listing every year the rows hold. Picking one re-breaks the grid into that year’s months; nothing is re-queried'
        ],
        [
          'before_after',
          '`true` (or `{ before_label, after_label }`) sums every earlier year into one Prior years column before Jan and every later year into one Later years column after Dec, instead of a column per year'
        ],
        [
          "totals: 'year+all'",
          'Adds a total of the shown year beside the all-years total. `year_total_label` (`{year}` reads the year) and `total_label` name them'
        ],
        [
          'cell_drill',
          'Clicking an amount opens a side tray with what makes it up: `{ query_slug, params, title, note, width, table, row_click, empty_label }`. Section rows then expand from their label only'
        ]
      ]
    },
    {
      type: 'p',
      text: "A `cell_drill` param may read the clicked cell: `$cell.period` is the column's period — `yyyy-MM` (a month), `yyyy-Qn` (a quarter in the quarterly view), `year:yyyy`, `before:yyyy` (every earlier year), `after:yyyy` (every later year), `undated` or `all` — and `$cell.<key field>` the row's key value. A key the cell's rows do not share is left out, so a section or totals cell covers every value of it; a cell whose rows cannot be named that way (a sub-section, or a total under a search) is not clickable. `$param.`, `$row.` and `$filters.` tokens work as in a sheet. The title and note take `{{cell.row}}`, `{{cell.column}}`, `{{cell.period_label}}` and `{{cell.value}}`. Write the drill query so its rows add up to the cell: same sources, filters and date rule as the grid's query."
    },
    {
      type: 'pre',
      code: "pivot: { date_field: 'spend_date', value_field: 'spend', key_fields: ['category', 'core_group'], year_picker: true, before_after: true, totals: 'year+all', total_label: 'Project total', cell_drill: { query_slug: 'project-spend-detail', params: { projects: '$param.projects', category: '$cell.category', period: '$cell.period' } } }"
    },
    {
      type: 'p',
      text: "A tree table's `tree_section_order` lists section names to show first, in that order; any other section follows alphabetically."
    },
    { type: 'h3', text: 'Query widget filters' },
    {
      type: 'p',
      text: 'Each `filters` entry is a picker over a collection (`param`, `label`, `collection`, `value_field`, `label_field`, `sort`, `limit`). Options are one per value: two rows sharing a value (two regions with the same short name) list once.'
    },
    {
      type: 'table',
      head: ['Key', 'Meaning'],
      rows: [
        ['default_values', 'Pre-selected values on load; `$current_year` is this calendar year'],
        [
          'url_param',
          'Query-string key that pre-selects the filter (`?fy=2026`, a comma list for several). A change made on the page is written back to the address, so a reload or a shared link keeps it; an emptied filter writes `?fy=` and means All on purpose — no default or default scope refills it'
        ],
        [
          'single',
          'One value at a time: picking another replaces it. Use it for a per-year query that would otherwise sum two years without saying so'
        ]
      ]
    },
    {
      type: 'pre',
      code: "row_actions: [{ label: 'View budget', sheet: { title: '{{project_id}}', header: { query_slug: 'project-health', params: { projects: '$row.project_id' }, stats: [{ label: 'Remaining', field: 'remaining', format: 'currency' }] }, initial_tab: 1, tabs: [ … ] } }]"
    },
    { type: 'h3', text: 'Query widget stats' },
    {
      type: 'p',
      text: "A query widget can show a strip of stat tiles above its table. Each `stats` entry is computed over the query's rows (or its own query) and takes the keys below. Every formula counts only rows that hold all of its operands: a ratio over partially reported rows reads the reporting rows alone, and a sum formula likewise skips a row missing any operand."
    },
    {
      type: 'table',
      head: ['Key', 'Meaning'],
      rows: [
        ['label', 'Tile title'],
        ['field', 'Sum of this result column'],
        ['query', 'An independent stat: `{slug, param_from, value_field, label_field}`'],
        [
          'field_subtract',
          'Delta stat: `field` minus this column, shown with a leading + when positive'
        ],
        ['formula', '`{{a}} / {{b}}` arithmetic over the summed columns'],
        [
          'format',
          'currency, number, percent (0-100 scale, up to 1 decimal), date or text. Date and text render quieter and take the first row value only for a tile with a `query`; a row-field tile with these formats shows the empty label'
        ],
        ['empty_label', 'Shown when the value is null'],
        [
          'coverage',
          "Plural noun for a table row, for example `projects`. When only some rows report the figure, a quiet 'N of M projects' line appears under the value; when none do, the tile shows `empty_label`"
        ],
        [
          'requires_field / requires_label',
          "A context tile that only means something when the rows carry `requires_field` (an 'as of' date over Fusion columns): when no row has a value, the tile shows `requires_label` instead of its own value"
        ],
        ['accent / accent_negative', 'Colour roles for the tile value and for a negative delta']
      ]
    },
    {
      type: 'pre',
      code: "{ label: '% Remaining', formula: '{{remaining}} / {{budget}} * 100', format: 'percent', empty_label: 'no data yet', coverage: 'projects' }"
    },
    {
      type: 'p',
      text: 'Two query table column keys complement this: `empty_label` sets what a null cell prints (an empty string leaves it blank), and `max_width` caps a text column at that many pixels with an ellipsis.'
    },
    {
      type: 'note',
      text: "Widget data is fetched server-side through a widget-data endpoint that enforces the viewer's permissions — a page can never show a user rows they could not read through the API."
    }
  ]
}

export const lowCodeRuleBuilder: DocSection = {
  id: 'rule-builder',
  label: 'Rule Builder UI',
  content: [
    { type: 'h1', id: 'rule-builder', text: 'Rule Builder UI' },
    {
      type: 'p',
      text: 'The Rule editor gains a structured builder: conditions are composed with field/operator/value rows (AND/OR groups) and actions are configured with typed forms instead of raw JSON. A JSON toggle exposes the underlying definition for power users — both views stay in sync.'
    },
    {
      type: 'ul',
      items: [
        "Condition rows offer the collection's fields in a combobox with operators appropriate to the field type.",
        'Action forms cover notifications, webhooks, mail, and cross-collection writes with inline {{field}} template hints.',
        'Switch to JSON at any time; invalid JSON blocks saving with an inline error.'
      ]
    }
  ]
}

export const lowCodeFormulaBuilder: DocSection = {
  id: 'formula-builder',
  label: 'Formula Builder',
  content: [
    { type: 'h1', id: 'formula-builder', text: 'Formula Builder' },
    {
      type: 'p',
      text: 'Computed field formulas can be built visually in the Table Editor: a token-chip editor where fields, functions, and operators are inserted as chips with autocomplete, eliminating syntax errors. A Builder | Raw toggle switches between chips and the plain formula string.'
    },
    {
      type: 'ul',
      items: [
        "Field chips are picked from the collection's fields; function chips (CONCAT, UPPER, TODAY, …) show their signatures.",
        'The raw view always reflects the chips and vice versa — edits in either survive the toggle.',
        'Validation runs live, with the first error highlighted on the offending chip.'
      ]
    }
  ]
}
