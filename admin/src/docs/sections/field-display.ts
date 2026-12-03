import type { DocSection } from '../types.js'

export const fieldDisplaySettingsGuide: DocSection = {
  id: 'field-display-settings',
  label: 'Field Display Settings',
  content: [
    { type: 'h1', id: 'field-display-settings', text: 'Field Display Settings' },
    {
      type: 'p',
      text: 'Every field in a registered collection has per-field display settings that control how it is labelled and rendered in the item editor — without changing the underlying database column. Open Collections → ✏ Edit on the collection → hover a field chip in the Table Editor and click the gear icon to open the Display Settings popover. A cyan gear indicates the field already has overrides.'
    },
    { type: 'h3', text: 'Available settings' },
    {
      type: 'table',
      head: ['Setting', 'Applies to', 'Behavior'],
      rows: [
        [
          'Label',
          'All fields',
          'Overrides the auto-generated label (title-cased field name). Leave blank to fall back to the default.'
        ],
        [
          'Interface',
          'All fields',
          'Overrides which input component renders the field. Options depend on the field\'s abstract type; choose "Default" to reset to auto-detection.'
        ],
        [
          'Placeholder',
          'Text + number + textarea fields',
          'Hint text shown inside the empty input. Stored as `placeholder`; presentation only — never saved as a value.'
        ],
        [
          'Note (helper text)',
          'All fields',
          'Short guidance for the field. Stored as `note` and surfaced as a tooltip info icon (ⓘ) next to the field label in the item editor.'
        ],
        ['Required', 'All fields', 'Marks the field as required in the editor.'],
        ['Hidden', 'All fields', 'Hides the field from the item editor entirely.'],
        ['Read-only', 'All fields', 'Renders the field as non-editable.'],
        [
          'Only administrators can change this',
          'All fields except choice fields',
          'Stored as `options.admin_only_edit`. Non-admin writes to the field are dropped on every route that takes a person\u2019s body (like a read-only field), and the form shows \u201cOnly administrators can change this field\u201d. Reads are unaffected.'
        ],
        [
          'Inline edit',
          'M2O relations',
          'On by default. When enabled, the related record can be opened and edited inline next to the relation picker; when disabled, the field is a plain pick-only combobox.'
        ],
        [
          'Max values',
          'M2M relations',
          'Integer limit on how many related records can be linked. Leave blank for unlimited. Setting it to 1 switches the field to a single-select combobox.'
        ]
      ]
    },
    { type: 'h3', text: 'Limits the server refuses too' },
    {
      type: 'p',
      text: 'Max values, and Unique rows by on an inline grid, are judged in the form. Each carries a switch, "Refuse on the server too", that makes the relation refuse the write wherever it comes from: another layout, an import through the items service, the API. The write answers `409` with `LINK_LIMIT_REACHED` or `DUPLICATE_ROW` and names the rule.'
    },
    {
      type: 'note',
      text: "The switch is off by default because a limit is often true of one layout only. A form that takes one region beside another form that takes several must not switch it on. Stored as `enforce_on_write: true` beside the option, on the field or on the assignment in the collection's active layout."
    },
    { type: 'h3', text: 'Picker rules the server refuses too' },
    {
      type: 'p',
      text: "A relation picker offers only what its rules allow: the cascade filters (a project of the chosen zone and funding year), the field's own option filter, the target collection's picker filter and its picker exclusions. Those rules shape the form only, so a script, an import or another application may store a value the form would never offer. A relation field's settings carry \"Enforce on API writes\": the server then judges every write that names the field against the same rules, with the record as it would be stored, and refuses a value outside them with `400` `PICKER_RULE_VIOLATED`. The answer names the `rule` (cascade, option_filter, picker_filter or picker_exclusion), the `field`, and for a cascade the `parents` it read."
    },
    {
      type: 'note',
      text: "Off by default: integrations write legacy combinations the form no longer offers, and a rule enforced on the field binds every writer. Only fields present in the write are judged; changing a parent alone never re-judges the children. On an update, a parent the write does not carry is read from the record's own links. Stored as `enforce_picker_rules: true` on the field, or on its assignment in the collection's active layout, where the layout's own option filter is the one judged."
    },
    { type: 'h3', text: 'Input masks' },
    {
      type: 'p',
      text: 'Text fields can carry an input mask that formats as the user types — e.g. `(###) ###-####` for a phone number or `AA-####` for a reference code. Three tokens: `#` accepts a digit, `A` a letter, `*` any character; everything else in the mask is a literal that inserts itself automatically. The mask shapes only what is on screen — the stored value is the clean characters with the literals stripped, so filters and integrations never see the punctuation. The mask also doubles as the input placeholder when the field has no explicit one.'
    },
    { type: 'h3', text: 'Display units on numbers' },
    {
      type: 'p',
      text: 'Numeric fields accept a display unit: `$` renders the value as currency, `%` appends a percent sign, and any other text becomes a suffix ("14 days"). Set it once on the field and it applies everywhere the shared display formatter renders that field. An explicit Format setting on the field wins over the unit.'
    },
    { type: 'h3', text: 'Freeze first column (inline grids)' },
    {
      type: 'p',
      text: 'Wide inline grids (O2M child tables) can pin their leading cells: the "Freeze first column" switch in the grid settings keeps the row handles and the first data column in place while the rest of the grid scrolls horizontally. Pinned cells need an opaque background, so they give up row tinting — the trade-off the switch’s help text spells out.'
    },
    { type: 'h3', text: 'Searching inside an inline grid' },
    {
      type: 'p',
      text: 'Inline grids holding more than ten rows get a search box in their toolbar. Press / while in the grid (after clicking a row or cell, or with focus on any of its controls — never while typing in a field) to jump to it; Esc clears it. It filters rows by the text their visible cells show — relation labels, choice labels, Yes/No, formatted dates and amounts — and every word must match, as in list search. Matches are highlighted and the box counts them ("12 of 2,341 rows").'
    },
    {
      type: 'p',
      text: 'A grid reads at most 200 child rows. Past that the toolbar says how many are loaded ("200 of 2,341 loaded") and a search also asks the server — the same search the collection lists use, run as the viewer — so rows beyond the first 200 are found too. Rows found that way can be edited like any other and are never counted in the grid’s totals; a found row with an unsaved change stays in the grid after the search is cleared. The server search covers the child collection’s text columns (and any related labels the collection’s list search is set up for), not formatted numbers.'
    },
    {
      type: 'p',
      text: 'Unsaved rows the person added, copied or imported stay in view while searching (dimmed when they do not match), the row being edited never disappears, and a row added during a search stays shown — adding keeps the search on. A prefilled addendum row is searched like a saved one. Dragging to reorder is off while a search is on.'
    },
    { type: 'h3', text: 'Select all and Clear all on multi-pick fields' },
    {
      type: 'p',
      text: 'A many-to-many picker can offer Select all and Clear all at the top of its dropdown. Turn it on per form: open the form in the layout editor, select the field, and switch on "Select all and Clear all" on its Picker tab (stored as `select_all: true` in the placement options). Select all picks every option the dropdown lists right now, so cascade filters and option filters still apply; while a search is typed, or when the list is cut at 200 options, the button says "Select all N shown" and picks only those. Clear all removes every pick. Both only stage the change, like picking by hand: nothing is saved until the form is saved. Single-pick fields (max_values 1) and file fields never show it.'
    },
    { type: 'h3', text: 'Storage and API' },
    {
      type: 'ul',
      items: [
        'Settings are stored on the nivaro_fields row for the collection + field — label, note, interface, required, hidden and readonly are real columns; max_values and inline_relation are merged into the options JSON column.',
        'Updates go through PATCH /api/field-config/:collection/:field (admin only). Send only the keys you want to change.',
        'GET /api/field-config/:collection (any authenticated user) returns the full per-field config, including label, note, interface and the parsed options object.',
        'In the SDK, use readFieldConfig(collection) and updateFieldConfig(collection, field, patch) — the FieldConfig type includes label.'
      ]
    },
    {
      type: 'pre',
      code: `// PATCH /api/field-config/orders/customer
{
  "label": "Customer Account",
  "note": "The billing account this order is invoiced to",
  "placeholder": "Search accounts…",
  "required": true,
  "inline_relation": false
}

// PATCH /api/field-config/orders/tags  (M2M)
{ "max_values": 1 }   // single-select combobox
{ "max_values": null } // back to unlimited`
    },
    {
      type: 'note',
      text: 'Display settings are presentation-layer only — Hidden and Read-only affect the admin item editor, not API access. Use roles/policies (field-level permissions) to actually restrict reads and writes, and Validation Rules for server-side enforcement of required values.'
    }
  ]
}
