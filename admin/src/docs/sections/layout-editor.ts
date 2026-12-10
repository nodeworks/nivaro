import type { DocSection } from '../types'

export const layoutEditor: DocSection = {
  id: 'layout-editor',
  label: 'Layout Editor',
  content: [
    { type: 'h1', id: 'layout-editor', text: 'Layout Editor' },
    {
      type: 'p',
      text: 'Every form in Nivaro is a layout: which fields a record shows, in which sections, tabs or steps, with which panels and rules. The layout editor is where they are built. It opens from Data Model → a collection → Layout tab, and from any record page with Edit form (admins only, in Nivaro admin and in headless frontends such as efp-new). The canvas is the real record form, so what you arrange is exactly what people get.'
    },

    { type: 'h2', id: 'layout-editor-overview', text: 'Which form does each record get?' },
    {
      type: 'p',
      text: 'The Layout tab opens on an overview that answers one question in plain words: which form does each kind of record open with, and why. Rows are listed in the order the server checks them, so reading top to bottom is reading the resolution itself. A `?layout=<id>` link skips the overview and opens that layout in the editor.'
    },
    {
      type: 'table',
      head: ['Section', 'What it lists'],
      rows: [
        [
          'Forms people fill in — checked in this order',
          'One row per grouped layout. "When the record…" is the layout\'s record rules as a sentence with field and choice labels ("is not unit-specific and is sparing"), role restrictions by role name ("for Finance only"), and "anything else" on the default. "Opens" names the layout with a default or rule pill and a shape line ("4 steps · 34 fields"). "Also" shows the New-menu label or "hidden from New menu". A row that can never be reached (another layout always matches first) carries a quiet warning.'
        ],
        [
          'Opened by a link or button only',
          "Grouped layouts nothing resolves to on its own but that have a link name: reached by `?layout=<slug>`, a queue's item layout, a grid's layout_slug or a transition dialog. Known references are listed."
        ],
        [
          'Other views of the same record',
          'Summary (read mode), detail (drill-down panel), file (PDF), addendum and table (grid columns when the collection is shown inside another record), each with one line on what uses it.'
        ],
        [
          'Unused',
          'Layouts nothing resolves to or references, with Delete. A layout with a link name is never called unused — it may be used by URLs or code. Delete lists any references it finds before asking you to confirm.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Order among grouped forms is computed (layouts with more record rules first, then role preferences, then the default), so those rows are not draggable. Drag to reorder exists only where `sort` decides — the first-by-sort fallbacks for table, addendum, detail and summary layouts.'
    },
    {
      type: 'ul',
      items: [
        'The header holds Test a record, Find a field (on every form), Analyze ▾ (Check coverage, Worst first, Compare forms…), ⋯ (Every form) and New form. When people suggested changes, the line under the title says how many; click it for the forms they are about.',
        'One strip under the header gathers what needs a look across the forms: "4 things need a look" with a chip per kind — rule loops, placements that point at nothing, forms missing translations, fields labelled differently, near copies. A chip opens its rows; the heading opens them all. The last coverage check sits at the strip\'s end ("Coverage: 2 forms get no records") with Check again.',
        'New form — asks for the kind up front (form, summary, detail, PDF, addendum, grid columns), then opens it in the editor.',
        'Row menu — Open, Rename, Duplicate, Duplicate as summary, Make default, Delete.',
        'No layouts yet — the empty state explains what a form layout is and offers Create first form, which seeds one section "Main" holding every visible field of the collection.'
      ]
    },
    { type: 'h3', id: 'layout-editor-test-record', text: 'Test a record' },
    {
      type: 'p',
      text: 'Test a record… picks a saved record and lights up the row it resolves to, with the reason in words, and says for every other form why it was passed over ("Its record rules do not match", "A form with record rules matched first", "Restricted to other roles"). Optionally test as a role. The test runs the live `/active` resolution itself — there is no separate preview logic — so the answer is what that person would get.'
    },
    {
      type: 'p',
      text: 'Pick Tablet or Phone under Screen to see which form the record opens with on a tablet-width or small screen, and a day under On day to test active dates on another day.'
    },
    { type: 'h3', id: 'layout-editor-active-dates', text: 'Active dates' },
    {
      type: 'p',
      text: 'Form settings → Who gets this form → Active dates limits a form to the days between From and Until (both included, in the instance time zone). Outside them the form takes no part in choosing a form: records open with the next form that fits, as if the form were restricted to other roles. A link that names the form falls through the same way. The overview shows the dates beside the form and warns when they have not started or have passed. Scheduled changes publish edits to a form; active dates decide when the form is used at all.'
    },
    { type: 'h3', id: 'layout-editor-phone-version', text: 'Phone version' },
    {
      type: 'p',
      text: 'Form settings → Who gets this form → Phone version → Make a phone version copies the form as a lighter one for small screens (remove what a phone does not need). Record pages on a screen narrower than 640 px ask for the phone version (`viewport=phone` on `/collection-layouts/active`): after the usual rules pick a form, its phone version opens in its place. A phone version never opens on its own and needs no rules of its own; its roles and active dates still apply. On the overview it sits under the form it stands in for.'
    },
    {
      type: 'p',
      text: 'A Summary layout can have a phone (or tablet) version too: open the Summary layout and use the same setting. Summary mode then asks for it (`viewport=phone` on `/collection-layouts/summary/:collection`) and shows it in place of the desktop Summary on a small screen, so a record reads and edits from phone layouts in both modes. A Summary layout’s screen version must itself be a Summary layout, and a record form’s must be a record form. A desktop never gets a screen version, even an active one sorted first.'
    },
    { type: 'h3', id: 'layout-editor-summary-per-form', text: 'Summary per record form' },
    {
      type: 'p',
      text: 'A Summary layout can be pinned to record forms: open the Summary layout, Form settings → Use for these forms, and pick the record forms it belongs to (desktop record forms of the same collection; stored as `conditions.summary_for`). A Summary’s phone or tablet version follows the pins of its desktop Summary, and a copy of a Summary does not copy its pins.'
    },
    {
      type: 'p',
      text: 'In Summary mode a record gets: (1) the Summary pinned to the form the record opened with (a phone or tablet form counts as its desktop form), else (2) the default Summary (the active one, set with Make default; when none is active, the first Summary in sort order that is pinned to no form — an inactive Summary pinned elsewhere is never the default), else (3) the record form itself, read-only. A pinned Summary the reader’s role may not open falls back to the default. A record form running as an A/B test version gets the Summary pinned to its original form. If two Summaries are pinned to one form, the one that is active, then first in sort order, then the lower id, wins, and the editor says which one wins. The Summary’s own phone or tablet version still replaces it on small screens (when the reader’s role may open it and it is inside its active dates; it need not be the active one). In the editor, a Summary that is also the default says so, and pins that would leave forms with no Summary at all get a warning naming how many.'
    },
    {
      type: 'p',
      text: '`GET /collection-layouts/summary/:collection?for_layout=<form id>&viewport=phone|tablet` answers `data.layout.summary_reason` as `pinned` or `default`; without `for_layout` it answers the default Summary. `/collection-layouts/explain` adds `summary {layout_id, name, reason}`. On the layouts overview each form row shows `Summary: <name>` or `Default Summary`, and each Summary row shows `For: <forms>`.'
    },
    { type: 'h3', id: 'layout-editor-tablet-version', text: 'Tablet version' },
    {
      type: 'p',
      text: "Form settings → Who gets this form → Tablet version → Make a tablet version copies the form for tablet-width screens (for example two columns where the desktop form has three). Record pages ask for it (`viewport=tablet` on `/collection-layouts/active`) on a screen 640–1023 px wide, or on a touch screen (no hover, coarse pointer) up to 1366 px — an iPad in landscape. After the usual rules pick a form, its tablet version opens in its place. On a phone, a form with no phone version opens its tablet version when it has one. Like a phone version, a tablet version never opens on its own, needs no rules of its own, keeps its own roles and active dates, and sits under its form on the overview. A form is a phone version or a tablet version, never both, and a version cannot have versions of its own. The screen is read once when the record opens, so turning the device never swaps the form under someone's edits."
    },
    { type: 'h3', id: 'layout-editor-coverage', text: 'Check coverage and health' },
    {
      type: 'p',
      text: 'Check coverage runs the 500 newest records through the same matching the record page uses (as an administrator sees them) and says, under each form, how many of them open with it. A form nobody gets, and record rules that match none of the records, are flagged. Forms chosen by role are not counted. Check again samples afresh.'
    },
    {
      type: 'p',
      text: 'Each form carries a health score from 0 to 100. It loses points for many fields, many steps, fields nobody sees and what the Problems panel finds; it reads "Health 72" with a coloured dot, and hovering it shows what cost it points. Analyze → Worst first sorts each section by score — turn it off to read the matching order again. Analyze → Check coverage runs the coverage check; its result sits at the end of the strip under the header.'
    },

    { type: 'h2', id: 'layout-editor-editor', text: 'The editor' },
    {
      type: 'p',
      text: 'Three areas: on the left the layouts of the collection (grouped as on the overview, each with a one-line purpose) and an entry for Form settings; in the centre the canvas; on the right the inspector for whatever is selected. The top bar is one row: ‹ Forms, the form’s name and who else has it open, Undo / Redo, the view (Canvas, Table, States, Roles) and Rules, Preview ▾, Tools ▾, AI ▾, the Problems count, History, ⋯, the save status and Save ▾. Tools holds Auto-arrange, Find on this form, Find and replace, Outline, Zoom and Fit to screen, Compact / Expand all / Collapse all, Show how full each field is, Show where saves fail, Every form, Form map and Keyboard shortcuts. AI holds Rebuild or lighter version, Test as a role, Review the look, Tune from autofill, Ask…, Type a change… and Suggested changes (its count shows on AI). ⋯ holds Test, Share & watchers, Watch this form, Save as template, New form from this record and Download this form. On a narrow screen the view switch shows icons only and the Preview summary and the Rules, Tools and AI labels drop away, so the bar never wraps.'
    },
    { type: 'h3', id: 'layout-editor-canvas', text: 'Canvas' },
    {
      type: 'p',
      text: 'The canvas is the shared record form (ItemEditForm, or the read view for summary and detail layouts) running in design mode: same styles, spacing, steps or tabs, header strip and slot cards as a real record. Inputs are inert — nothing on the canvas writes to a record, takes a lock or runs a rule that saves. Click a field, section, tab, slot card, header strip item or widget to select it (from the keyboard: Tab to it, Enter). Empty sections show a drop zone; Show hidden reveals fields and sections the preview would hide, faintly, so they can still be selected.'
    },
    { type: 'h3', id: 'layout-editor-inspector', text: 'Inspector' },
    {
      type: 'table',
      head: ['Tab', 'What it holds'],
      rows: [
        [
          'Look',
          'Label on this form (or hidden), width, help text, placeholder, how the value is shown: input type, format, currency, unit, precision, input mask.'
        ],
        [
          'Rules',
          'Required, read-only, hidden, lock conditions, default value for new records, maximum number of values.'
        ],
        [
          'Picker',
          'Relation fields only: cascade filters, option field and sort, picker rules, pick or upload, inline editing, prefill from the parent, drill-down panel.'
        ],
        [
          'Grid / Table',
          'Child-record grids only: columns, row rules, parent cascades, parent context fields, the row-rule tester.'
        ],
        ['Advanced', 'Raw overrides and the keys that have no editor of their own.']
      ]
    },
    {
      type: 'p',
      text: 'Sections, tabs and steps, slot cards (pipeline, comments, tasks, owners, PDF, extension panels), header strip items, the subtitle and widgets each get an inspector of their own.'
    },
    {
      type: 'p',
      text: 'Owners in the header strip: a record form that shows the pipeline (or the Owners panel) gets an Owners tile first in its header automatically. The editor lists it like any header tile — in the outline, on the canvas, in the inspector — so you can drag it to another spot, rename it or switch off "Show on this form" (dragging it to the trash hides it too). The first save that moves, renames or hides it stores it in the layout as an `__owners__` placement in the header; a hidden one stops the automatic tile. On the record page the automatic tile is left out when the record\'s pipeline has no owner setup at all — no owner groups, no owner dimensions, no owner fallback field and nobody added by hand (`owners_configured` on `GET /api/pipelines/instance/:collection/:item`).'
    },
    {
      type: 'p',
      text: 'Pin settings you use: hover a setting and click the star at its left to pin it. Pinned settings show under Pinned at the top of their tab, for every field or section that has them, in the order you pinned them; click the star again to unpin. Pins are yours and kept in this browser. A read-only view of a parent layout’s part shows its settings in place.'
    },
    { type: 'h3', id: 'layout-editor-scope', text: 'This form only vs every form' },
    {
      type: 'p',
      text: 'Every setting says where it applies. Most are this form only: they save with the layout (on Save, or at once with Autosave on) and can be undone. Some live on the field itself (format, currency, unit, mask, cascade filters, column presets, grid totals, file options, deprecation) and change every form that shows the field; a widget\'s own settings change every form that places it. Those are marked "every form", sit outside Undo and History, and save only after an inline confirm ("Save for every form") that names what else they affect. Cascade filters can also be kept to one form: Picker tab → Narrowing rules for → This form only gives the form its own copy (Cascade Filters → Rules for one form only).'
    },
    {
      type: 'note',
      text: 'Row rules, row lints, picker enforcement, max values and line SLA are enforced on the server from the default grouped form only. On any other layout the inspector labels those keys "enforced on the default form only".'
    },
    { type: 'h3', id: 'layout-editor-form-settings', text: 'Form settings' },
    {
      type: 'p',
      text: "Layout-wide settings in short named sections, each control with a one-line effect, searchable from the box at the top: Who gets this form (kind, record rules, roles by name, link name, New-menu label and hiding) · How it's laid out (tabs or steps, check each step before Next, one section open at a time) · Buttons & panels (hide comments, tasks, revisions, clone, delete, banners; Show external requests; Schedule and Hide from pickers buttons for everyone) · Read view & summary · PDF (file layouts only) · Addendum · Defaults for new records · Entering data (keyboard, tab order, guided steps, badge, presets) · Inheritance · AI review, previews, version history. Only the settings that apply to the layout's kind are shown — addendum layouts get every setting that applies to them. This page calls that last section Form settings → Tools."
    },
    {
      type: 'p',
      text: '"Schedule button for everyone" and "Hide from pickers button for everyone" give people who may edit the record "Schedule a change…" and "Hide from pickers" (administrators always have both). Nivaro admin shows them in the record header; the shared record form shows them in its More menu when the host turns on `showGrantedTools` (efp-new does). The server checks the same grant for both. A non-admin must be able to see the record (otherwise the answer is Not found), the form that record opens with for them must have the setting on, and they must be allowed to update this record — the update rules of their role for the collection, its row filter and any tree permission, not just access to the collection. A form opened with a `?layout=` link counts only when it is a record form their role may open and its record rules match this record; naming any other form never grants the tool. Scheduling also checks every field in the change: each must be one the person may update, and a registered field with its own column that is not read-only, computed or an audit stamp; otherwise the request is refused naming the field. People who are not administrators see the scheduled changes on a record only when they can see the record, with values of fields they may not read left out, and may cancel only their own changes on records they can still update.'
    },
    {
      type: 'p',
      text: '"Show external requests" (Buttons & panels, on by default) keeps the External requests chip in the record header — the button that lists what the record sent to partner systems. Turned off, this form never shows it; the choice is stored in the layout\'s `entry_config` (`external_requests: false`). Even when on, the chip only appears where something can go to a partner: the collection\'s pipeline has a transition that pushes to an external API (`erp_submit`), an integration obligation kind is registered for the collection, or the record already has obligations or requests. A collection that sends nothing shows no chip (`partner_integration` on `GET /api/integration-obligations/record/:collection/:item`).'
    },
    { type: 'h3', id: 'layout-editor-add-panel', text: 'Add panel' },
    {
      type: 'p',
      text: 'Add a field, section, panel or widget opens a searchable list showing labels (the key as secondary text), the type and an "on this form" mark for what is already placed. Click a row to add it after the selection, or drag it onto the canvas. A field already on the form can be added again ("Add another copy") — the same field may sit in two places, such as the header strip and a section.'
    },
    {
      type: 'p',
      text: "On other forms lists, above the fields, the fields this collection's other forms of the same kind place and this one does not, most-carried first, with how many forms carry each and their names."
    },
    {
      type: 'h3',
      id: 'layout-editor-entry',
      text: 'Entering data: keyboard, steps, badge, presets'
    },
    {
      type: 'p',
      text: 'Form settings → Entering data holds what changes how people fill the form. Start on the first empty required field puts the cursor there when the form opens. Enter moves to the next field turns Enter into "next" (Ctrl or ⌘ + Enter saves; Enter still means a new line in long text and picks the highlighted item in an open list). Glossary tooltips in help text gives glossary terms in a field\'s help text a dotted underline with their definition from AI knowledge → Glossary (labels always have it).'
    },
    {
      type: 'p',
      text: 'Tab order: Tools → Set the tab order (or the button in Form settings) numbers the fields as you click them on the canvas. Click a number again to take that field out. Done stores the order as one undoable step; fields you skipped follow in page order. Tab and Shift+Tab then follow the order on the record form, while a field with two controls keeps its own order inside.'
    },
    {
      type: 'p',
      text: 'Guided steps for new people: the form shows as steps while a person has made fewer records of the collection than the number in Records before tabs (3 unless you change it), and as tabs after that. People can switch with the Guided steps / Tabs switch above the header; their choice is remembered in their browser. It needs a form with tabs or steps.'
    },
    {
      type: 'p',
      text: 'Form badge: a short tag (16 characters at most) in one of eight colours, shown above the record header, so people can tell which form they are in.'
    },
    {
      type: 'p',
      text: "Presets: select a field, open Presets in its inspector, tick what to keep (width, required, help text, placeholder, input and format, lock rule), name it and save. Select one or several fields and pick a preset to apply it; that is one undo step. Presets belong to the form and are deleted under Form settings → Entering data. They never change a field's label."
    },
    {
      type: 'p',
      text: "Theme preview: Tools → Preview in dark shows the canvas in the dark theme without changing the app's theme. When the app is already dark the tool is off, because a dark app cannot show a light canvas."
    },
    { type: 'h3', id: 'layout-editor-density', text: 'Form density' },
    {
      type: 'p',
      text: "Form settings → How it's laid out → Density sets how tightly the record form is spaced for the people filling it in, in the admin app and in efp-new. Comfortable is the usual spacing. Compact tightens section headings and bodies, the gaps between fields and between a label and its control, and, with a mouse, makes inputs a little shorter; touch screens keep full-size controls. It changes the record form and its summary view (and the canvas while you edit), not the editor's zoom."
    },
    { type: 'h3', id: 'layout-editor-tour', text: 'First-use tour' },
    {
      type: 'p',
      text: "Form settings → Entering data → First-use tour turns on a short guided tour for people opening the form for the first time. Each section on screen is one step, in page order: its name, then its help text, or, without help text, the fields it holds and how many are required. Sections in another tab, steps not reached yet and sections hidden by their rules are left out. Next, Back and Skip tour (Esc closes; the arrow keys move while the tour has focus); on a phone the tour sits at the bottom of the screen. Finishing or skipping it is remembered per person and form in the person's preferences (`form_tours_done`, on every device), so it starts by itself only once; a Tour button above the record header replays it. Write section help text for the best tour."
    },
    {
      type: 'note',
      text: 'These settings live in one JSON column, `nivaro_collection_layouts.entry_config` (migration 491): `{ focus_first, enter_next, tab_order, adaptive, adaptive_threshold, badge: { tag, color }, glossary, presets, density, tour }` (`density` is only ever `compact`; `tour` only `true`). It is a layout setting like the others (`layout_update` ops, `PATCH /collection-layouts/:id`) and is returned by `GET /collection-layouts/active`.'
    },
    { type: 'h3', id: 'layout-editor-drag', text: 'Drag and drop' },
    {
      type: 'ul',
      items: [
        'The whole element is the handle: field, section header, tab, step or slot card. Keyboard drag works too (focus, Space to lift, arrows to move, Space to drop, Escape to cancel).',
        'The drag preview is a copy of the element as it looks on the form, under the cursor at any scroll position; the canvas scrolls when you near its edge.',
        'While you drag a field, panel, header item or section, a trash zone rises at the bottom of the screen. Drop on it to take the thing off this form: a field keeps its data, a section goes with its tabs and fields. It is one Undo step and, with Autosave off, nothing changes until Save (Discard throws it away).',
        'The trash says what depends on what you are dragging, before you let go: "Region drives 3 rules", and over the trash what they do (shows or hides Billing, fills Tax code, narrows the choices of Site). It counts section conditions, step skips, picker cascades, field rules, grid cascades and row rules, calculated fields and starting values that read the field. A field still placed somewhere else on the form warns of nothing, and neither do rules about things leaving in the same drop.',
        'After a drop on the trash, a small chip shows where you dropped: "Removed Region · Undo". Undo there is the same as ⌘Z. The chip goes after a few seconds (not while the pointer is on it), when you press Escape, or as soon as another change becomes the last step.',
        'Select several fields (Shift- or ⌘-click) and drag one of them: they all move together and land one after another where the line shows, in the order they are on the form. The preview shows how many. Dropping them on the trash removes them all; pinned fields stay where they are.',
        'Hold Alt (Option on a Mac) while dragging to copy instead of move: the preview gets a + badge. A field is placed again where you drop it, with its width, label and settings, so it shows in both places (not in a section that already holds it). A section, tab or step is duplicated with its fields and the copy lands where you drop it. Header items and page cards show once and do not copy. Press or release Alt at any time during the drag.',
        "Drop a section on another section's header to join them: the header lights up and says Join into Basics. The dragged section's fields follow the other's, in order, and it goes; the section you dropped on keeps its settings, and a field both hold shows once. Tabs join tabs and steps join steps (drop on the middle of the tab). The very top edge of the header still reorders. Arrange → Join does the same for the section right below.",
        'On a touch screen, tap to select. Press and hold a field or section for a moment, then drag; a quick swipe still scrolls the canvas. The width handle on a selected field is finger-sized there.',
        'An insertion slot opens where the element will land, within a section or across sections, including into an empty section. Dropping on a section header puts the field first in that section; sections reorder by dropping anywhere on the target section.',
        "Widths change with the inspector's width control, snapping to the grid fractions.",
        'Alt+arrow moves the selected item in one keystroke, without picking it up. A field: Alt+↑ / Alt+↓ moves it one place in its section; Alt+← / Alt+→ moves it to the end of the previous section or the start of the next. A section moves up or down the page; a tab or step moves left or right. Each keystroke is one Undo step.'
      ]
    },
    { type: 'h3', id: 'layout-editor-multi-select', text: 'Several fields at once' },
    {
      type: 'p',
      text: 'Shift-click (or ⌘ / Ctrl-click) fields to select several; click one again to take it out. The inspector then shows what they share: width, Required, Read-only, Hidden and Section. Each change applies to all of them as one Undo step. "Section" moves them to the end of that section, in the order they are on the form; a field the section already holds stays where it is. Sections, header items and page cards are selected one at a time. Drag one of the selected fields to move them all, or use Section.'
    },
    { type: 'h3', id: 'layout-editor-auto-arrange', text: 'Auto-arrange' },
    {
      type: 'p',
      text: 'Auto-arrange packs fields into tidy rows of the 12-column grid. A row with room left takes the widest of the next few fields that fits, so the order mostly holds, and "Widen fields to fill rows" stretches the fields of a row that still has room. The popover lists what changes per section (rows, gaps closed, fields moved and widened) before you press Arrange; the whole change is one Undo step. The top bar arranges the whole form; a section\'s inspector arranges that section only. Hidden fields stay next to the field they followed.'
    },
    { type: 'h3', id: 'layout-editor-table-view', text: 'Table view' },
    {
      type: 'p',
      text: 'Canvas | Table in the top bar switches the centre to a table of every field on the form, grouped by section: the label on this form, section, width, Required, Read-only and Hidden, all editable in place. Shift- or ⌘-click rows (or tick their boxes) to select several and change them together in the inspector. Fields that come from a parent layout are not listed. Table and PDF layouts keep their own canvases.'
    },
    { type: 'h3', id: 'layout-editor-find', text: 'Finding your way on a long form' },
    {
      type: 'ul',
      items: [
        'Find on this form (⌘F / Ctrl+F in the editor, or Tools → Find on this form) finds a field, panel, step, tab or section by label or key. Picking a match opens the step or tab it sits on, unfolds its section, scrolls to it and selects it. Hidden fields and fields a rule hides are found too; picking one turns on Show hidden when the form would not show it.',
        'Outline (Tools → Outline) lists the header strip, steps, tabs, sections and their fields beside the canvas. Clicking a row selects it on the canvas, and selecting on the canvas marks its row. Drag rows to reorder: the same moves as dragging on the canvas, one Undo step each. Parts that come from a parent layout show but do not move. The outline stays open for you until you close it.',
        "The inspector's header shows where the selection sits, for example Field · Flow › Billing. Click a part to select that step, tab or section.",
        'Tools has Compact canvas (smaller spacing and inputs in the editor only, kept for you in this browser; the record page is unchanged), Expand all (every section open and every step and tab laid out one under another) and Collapse all (every section folded; steps and tabs back to one at a time).',
        'Zoom (Tools → Zoom): a slider from 30% to 150% in 5% steps, with − and +, Fit to screen and 100%. It zooms the canvas only, is kept for you in this browser and stacks with Compact canvas. Fit to screen fits the form’s width into the canvas: a tablet or phone frame, two roles side by side at a device width, or every device at once; never above 100%. While the canvas is zoomed, a small chip at its bottom right shows the zoom with the same controls.',
        'Press ? (when not typing) or the keyboard button for every shortcut, grouped by area: undo and redo, duplicate, moving with Alt+arrows or Space, find, the command palette and save.'
      ]
    },
    {
      type: 'h3',
      id: 'layout-editor-arrange',
      text: 'Arrange: duplicate, wrap, split, join, convert, pin'
    },
    {
      type: 'p',
      text: "Right-click anything on the canvas (or press the context-menu key on it), or press Arrange… in a section's inspector, to open the Arrange menu beside it. Every action in it is one Undo step."
    },
    {
      type: 'ul',
      items: [
        "Duplicate (⌘D / Ctrl+D) copies the selected section, tab, step or holder right after itself, with all its settings and every field's settings (label, width, rules). A holder brings its tabs. The copy's fields are the same fields, so they now show in both sections. A single field cannot be duplicated: a field shows once per section.",
        "Wrap puts the selected fields in a new section right after the first one's section. Fields in a tab or step get a new tab or step beside it, since a section cannot sit in a holder.",
        'Unwrap removes a section, tab or step and keeps its fields as ungrouped fields. When there are no ungrouped fields yet, they stay where the section was.',
        "Convert to… turns a section into a tab or step (it joins the holder just above it when that holder shows the same way, else a new holder takes its place), a tab or step into a section (an emptied holder goes), tabs into steps and back, or a holder's tabs into sections. Each choice lists what it would change before you press Convert. A holder shows all its tabs one way, so one tab becomes a step only with its siblings.",
        'Copy rules to other sections… copies Hidden for, Read-only for and (from a tab or step) Only when onto the sections you tick. Step conditions are skipped on plain sections, where they do nothing.',
        'Pin in the editor marks a section so it cannot be dragged and takes no drops, with its fields and tabs, while you arrange the rest. Alt+arrow skips it too. The pin only affects the editor; the form people see is unchanged.',
        "A single field, panel or header item can be pinned the same way: right-click it (or Arrange) → Pin in the editor. It keeps its spot: it does not drag, nothing drops on it, and Alt+arrow neither moves it nor swaps a neighbour past it. A Pinned tag shows on it. The flag is stored in the placement's overrides (`editor_pinned`, the same key a pinned section keeps in its swap settings), which the record form ignores; copies and duplicates are never pinned.",
        'Split the section here (on a selected field) moves that field and everything after it to a new section right below, named “… (continued)”, in the same order. The first part keeps all its settings; the new part takes its look, rules and visibility, but not its intro, collapsed summary or field swap. A split cannot fall inside a row of fields side by side.',
        'Join with … (on a section, tab or step) moves the fields of the section right below into this one, after its own, and removes the emptied section. This section keeps its settings; a field both hold shows once.',
        'Put side by side under one label (with two to six fields of one section selected) puts them in one row, such as Street / City / Zip or Qty / Unit. The row shows one label and one required marker; each input is captioned with its own name. Rename or take a row apart in the section’s inspector under Side by side; take one field out from its own inspector.'
      ]
    },
    {
      type: 'h3',
      id: 'layout-editor-placing',
      text: 'Copy, paste, put back and paint'
    },
    {
      type: 'p',
      text: 'These work from the keyboard (when you are not typing in a box) and from the Arrange menu. Each one is one Undo step, and nothing is saved until you save.'
    },
    {
      type: 'ul',
      items: [
        'Copy and paste (⌘C / ⌘V, Ctrl elsewhere): select a field, several fields or a section and copy it. Paste puts it after the selection, on this form or on another form of the same collection: open the other form in the Forms list and paste there. A field keeps every setting (label on this form, width, rules, help text); a section keeps its settings, its tabs and its fields. Pasting into a form of another collection is refused. Fields the other form’s collection does not have are skipped and listed, and a field already in the section you paste into is left alone.',
        'Paste field names: paste a list of field names, keys or labels (one per line, or with commas, straight out of a spreadsheet) onto the canvas and every field that matches is placed after the selection, in the list’s order. In the Add panel, paste the list into the search box, or use Place a list of fields, to see what matches before you place it. Names that match nothing are listed.',
        'Slash to add: point at the gap between two fields (or the end of a section) and type /, or type / on a focused field, to search for a field, panel or new section and add it right there.',
        'Put back as saved: right-click a field or section, or use the button at the top of its inspector, to put just that one back the way it is on the saved form: its settings, its section and its place. With autosave on, it goes back to how it was when you opened the form. Something that is not on the saved form comes off; a new section’s fields go back where they were.',
        'Recently removed: everything taken off the form while the editor is open (Remove, the trash, a join, a deleted section) is listed at the top of the Add panel. Put back returns it where it was, with its settings. A field whose section has gone since lands after the selection.',
        'Format painter: right-click a field and choose Copy look and rules (⌥⌘C), then select other fields and choose Paint the look (⌥⌘V). Width, required, read-only, hidden, lock rules and the rest of its look go onto them; each field keeps its own label, help text, placeholder and translations, and its input type unless the fields are of the same kind. With several fields selected, right-click one of them to give the others its look in one go.'
      ]
    },
    {
      type: 'h3',
      id: 'layout-editor-structure',
      text: 'Show more, sticky sections and empty text'
    },
    {
      type: 'ul',
      items: [
        'Behind “Show more” (a field’s Look tab) tucks an optional field under a “Show 4 more” button at the end of its section. The fold opens on its own as soon as one of its fields has a value, so nothing filled is ever hidden. Required fields and fields in a row always show. The read view and the PDF leave out an empty folded field.',
        'Stick to the top (a section’s inspector) keeps that section, such as totals or status, at the top of the form while people scroll the rest. A form has one sticky section: turning it on for one turns it off for the other. It does not stick on phone widths, nor on the canvas, where it is tagged “Sticks to the top”.',
        'Width on the form (a top-level section’s inspector, right above Width when reading) sets a section to Full or ½ on the record form people fill in. Two half sections next to each other share a row; a half with no half neighbour still takes half the row, and a full section, a tabs holder, a text block or a panel such as Pipeline, Comments or Tasks breaks the row. Pairs sit side by side once the form is at least 720 px wide (about a 1024 px screen) and stack below that, so phones always stack; the canvas’s phone and tablet frames show the same. A collapsed section keeps its width. It applies while the form shows its sections one under another — a form opening on tabs or steps folds them into one pane. Width when reading is separate: it shapes only the read view, the summary and detail panels, never the form.',
        'When nothing is filled (a section’s inspector) is the text the read view and the PDF show for a section none of whose fields has a value, such as “No shipping details yet”, instead of a list of dashes.',
        'Rows of fields side by side print the same way everywhere: one label on the record page, and on the read view and the PDF their values on one line, joined by a dot.',
        'Select a field to get a width handle on its right edge: drag it to make the field full, half, a third or a quarter wide (or focus it and press ← →). While you drag a field or a width, faint guides show the form’s 12 columns, so widths line up across sections.',
        'Even out a row: when the selected field shares a row with fields of other widths, Even out this row (under Width in its inspector, or in the Arrange menu) gives every field in the row the same width, filling it: two fields ½ each, three ⅓, four ¼. With several fields selected, every row they touch evens out. Hidden and folded fields take no room; a row of fields side by side under one label evens out its members. It is one Undo step, and no other row moves.'
      ]
    },
    { type: 'h3', id: 'layout-editor-find-replace', text: 'Find and replace in labels' },
    {
      type: 'p',
      text: "Find and replace (Tools) searches this form's field labels, section names, text blocks and help text, for example Oracle to Fusion. Where the form sets no label or help text of its own, the collection's is searched too; replacing it gives this form its own. Every match is listed with its before and after and a tick box; Replace changes the ticked ones as one Undo step."
    },
    { type: 'h3', id: 'layout-editor-outputs', text: 'Spreadsheets, paper and email' },
    {
      type: 'p',
      text: "The Outputs button (Tools) turns the saved form into files. Excel import template gives one column per field in the form's order: choice fields are dropdowns, number and date columns are checked, and required columns are amber. A Fields sheet explains every column. Export records to Excel writes up to the instance’s `form_records` export limit (10,000 records unless an administrator changed it) in the same columns, limited to what you may read; pointers to other records show their names. Blank printable form is a PDF with a ruled line, checkboxes or lines for every field, for people filling it in on paper."
    },
    {
      type: 'p',
      text: "Download as a sheet writes every label, help text and placeholder on the form, with your unsaved edits, to Excel. Edit the amber columns and upload the file back: the editor lists every difference with a tick box, and Apply changes the ticked ones as one Undo step. Clearing a cell removes the text this form set, so the field's own text shows again. Rows for fields or sections that were removed are left out."
    },
    {
      type: 'p',
      text: 'Layout file (Outputs): Download as YAML writes the saved form — its settings, every section, step, tab and slot card in page order, and each field with only the settings that differ from a new placement — as a text file to keep and review as code. Import a layout file reads one back into the form you have open: the editor shows what it would change (added, moved, removed and changed, form settings, and anything it could not keep: a parent form, widget or name that does not exist here, fields the collection does not have), and Apply to the draft makes every change as one Undo step. Nothing is written until you Save, through the same save as any edit. A field placed once in the file and once on the form but in another section moves (its history stays). Whether a form is active and its place in the order are never in the file; a name or link name another form here already uses is kept as it is. A file from another collection, or for another kind of layout, is refused with the reasons.'
    },
    {
      type: 'p',
      text: "Section for notification emails (Form settings, Tools) picks the section whose fields notification emails show as the record summary, in place of the header strip. Each email is cut to the person it goes to: a section hidden for their role, a field their role may not read, or a record they cannot open adds nothing. None keeps the header strip. It needs migration 493, and only the default form's choice counts."
    },
    { type: 'h3', id: 'layout-editor-inherited', text: 'Inherited layouts' },
    {
      type: 'p',
      text: 'A layout that inherits from a parent shows the parent\'s placements on its canvas marked "from <parent>" and locked (an inherited step or tab gets a small dot instead, with the parent\'s name in its tip). The inspector offers Override here (copies the placement into this layout as the parent last saved it, then editable) and Edit in <parent>.'
    },
    {
      type: 'p',
      text: "What this layout changes of the parent's is tagged \"Overrides parent\". Select it and the inspector offers Reset to parent: this layout's copy goes and the parent's shows again, as one Undo step. Resetting a section also resets the fields in it that the parent places; fields only this layout places move to Ungrouped. The States and Roles views mark rows the same way, with Reset or Override beside the name."
    },
    { type: 'h3', id: 'layout-editor-translations', text: 'Translations' },
    {
      type: 'p',
      text: "When Settings → Localization lists more than one language, the first is the one the form is written in and the others get a Translations section: a field's label and help text (Look tab) and a section's, tab's or step's name (its inspector). Translations save with the layout and version with it. The record form shows them to people reading in that language — their chosen admin language, else the page's, else the browser's — and the text as written where a translation is missing. A suggested translation (for example one drafted by AI) shows marked as a suggestion and stays off records until Approve; the overview counts it as missing until then. The overview counts the missing translations per form. Section names need migration 465; field labels and help text work without it. Record values are translated separately (field translations)."
    },
    { type: 'h3', id: 'layout-editor-other-kinds', text: 'Table and PDF layouts' },
    {
      type: 'ul',
      items: [
        'Table layouts (the columns a collection shows when it is a grid inside another record) edit on a columns strip that looks like the real grid header: column order and width, plus the Apply values and Create with defaults zones.',
        'File (PDF) layouts edit their sections in form style, labelled as the PDF prints them; Preview with sample values waits for the last change to save (unsaved changes are not in it — Save first), then renders the real PDF in a new tab. Theme, cover, logo, page size, orientation and button label live in Form settings → PDF, which has its own Preview PDF.',
        'Summary and detail layouts edit on the read view they render as, with the same selection and drag handles.'
      ]
    },
    { type: 'h3', id: 'layout-editor-record-page', text: 'Edit form from a record' },
    {
      type: 'p',
      text: "On a record page an admin finds Edit form in the record's More menu (Nivaro admin ItemEdit and efp-new RecordDetail). It switches that page's form into design mode on the layout this record resolved to, with the layouts list, inspector and add panel as side panels over the page. The editor keeps the layout it opened on even if a save changes which layout the record resolves to. Back to record closes it at once; the record re-reads its layout as soon as the last change has saved, so it never shows the form from before your last edit. When the collection has no layout yet, the same menu row reads Create the first form and opens the Layout tab. When the page's ?layout= link names a form that doesn't exist, it reads Form not found and opens the collection's forms instead."
    },
    {
      type: 'p',
      text: 'Edits are the same operations, saving and History as in the Layout tab. People who are not administrators never see the menu row and never download the editor: it is a separate chunk, loaded only when an admin turns the mode on (efp-new loads it through the `@nivaro/react/layout-editor` subpath export).'
    },

    { type: 'h2', id: 'layout-editor-saving-history', text: 'Saving and history' },
    { type: 'h3', id: 'layout-editor-saving', text: 'Saving, undo and conflicts' },
    {
      type: 'p',
      text: 'Changes wait for Save. The form shows each change at once, but nobody else sees it until you press Save (or ⌘S / Ctrl+S); the top bar counts them ("3 unsaved changes") and Save turns blue while there is something to save. The arrow beside Save opens the Save menu: Review changes on canvas, What changes, AI review, Schedule… and Autosave. One Save sends every change together, and History names them. **Discard** (beside Save while changes wait) throws them all away: click once to arm it ("Discard them?"), again to discard; it disarms on its own after a few seconds or on Escape. Discarded changes cannot be brought back.'
    },
    {
      type: 'p',
      text: 'Autosave (Save ▾ → Autosave) saves every change as you make it instead; the status chip reads Saving… then Saved. It is off each time the editor opens and stays as you set it until you close the editor. Turning it on saves anything unsaved straight away; the bar then shows only the save status, with the arrow beside it to turn Autosave off.'
    },
    {
      type: 'p',
      text: "Leaving with unsaved changes asks first, beside what you clicked: Save, Discard or Keep editing. That covers Back, Done, Escape, opening another layout in the rail and links elsewhere in the app; closing or reloading the browser tab gets the browser's own warning. If the editor closes some other way (the browser's back button), the changes stay with that layout: open it again to save or discard them."
    },
    {
      type: 'p',
      text: 'Undo and Redo (⌘Z / ⇧⌘Z, Ctrl+Y) step back through this session\'s changes, saved or not, each named ("Undo Move Status"). Undoing an unsaved change just takes it away; undoing a saved one is a new change to save (or saves at once with Autosave). Typing in one box counts as one change until you leave the box, and a refresh never overwrites what you are typing or anything unsaved.'
    },
    {
      type: 'p',
      text: 'Changes go to the server as small operations against the revision the editor last saw. If another admin (or you in another tab) saved in between, your changes are replayed on top of theirs instead of thrown away: with Save they stay unsaved for you to Save again; with Autosave they are sent again at once. A change that no longer fits (they removed what it changed) is dropped and listed in a banner above the form for you to redo by hand; the rest are kept. Undo keeps every change that was kept, and a saved setting change as long as nobody changed that setting since. Nothing is silently overwritten. A refused Save keeps your changes and says why. Restoring a version from History drops unsaved changes.'
    },
    {
      type: 'p',
      text: 'Every field or section an unsaved change touched shows a small blue dot until you save. Click the unsaved count in the top bar to list the changes; click one to select what it changed and scroll to it (a form-settings change opens Form settings).'
    },
    { type: 'h3', id: 'layout-editor-staged', text: 'Your draft is staged until you save' },
    {
      type: 'p',
      text: 'Unsaved changes are a private draft: only you see them, on the canvas and nowhere else. About a second after each change they are kept for you on the server (and in this browser), so a closed tab, a crash or a switch to another computer loses nothing. Opening the layout again offers Recover, which brings the changes back unsaved, and Discard, which drops them. The status chip\'s tip says where the draft stands ("Kept for you on the server").'
    },
    {
      type: 'p',
      text: "If the layout was saved by anyone since (or staging took the night's layouts from development), Recover lays your changes on top of the layout as it is now; a change that no longer fits is listed in a banner instead of applied, the rest are kept. Save is still one step: every change lands together against the layout's current revision, or none does."
    },
    {
      type: 'p',
      text: 'A small "Ana is drafting" chip beside the layout\'s name says who else has unsaved changes staged on it, and how many — never what they are. Saving, discarding or scheduling your changes clears your draft.'
    },
    { type: 'h3', id: 'layout-editor-presence', text: 'Who else is here' },
    {
      type: 'p',
      text: "The other admins who have the same layout open show as avatars beside the layout's name. What each has selected gets an outline in their colour with their first name; click an avatar to jump to it. Only names and what is selected are shared, never unsaved changes."
    },
    { type: 'h3', id: 'layout-editor-change-note', text: 'Ask why on every save' },
    {
      type: 'p',
      text: "Form settings → Tools → Ask why on every save makes Save ask for a short reason, or a reason and a ticket link. The reason and ticket lead the version's note in History. Autosave stays off for that layout, and the server refuses a save without them (turning the setting off needs a reason too)."
    },
    { type: 'h3', id: 'layout-editor-freeze', text: 'Freeze edits' },
    {
      type: 'p',
      text: 'Form settings → Tools → Freeze edits stops changes to a layout until a date (a go-live or an audit), with a reason people read. Until that day the server refuses every save, restore, settings change and delete of the layout with the reason (400 `LAYOUT_FROZEN`). An administrator can still save by giving an override note: the editor asks for it at Save, the note becomes the version note in History and an activity entry (`layout-freeze-override`). Lifting the freeze early is a save too, so it asks for a note. The freeze lifts by itself on its date; copies of a frozen layout are not frozen.'
    },
    {
      type: 'h3',
      id: 'layout-editor-collapsed-summary',
      text: 'Collapsed sections show key values'
    },
    {
      type: 'p',
      text: 'Select a section and, under When collapsed → Show these values in the heading, tick the fields whose values should show while it is closed — two or three read best. The record form shows them in a line under the closed heading; the summary view shows the first three in the heading itself (a grid or link list shows its row or item count). Leave out empty values drops blank ones. Only fields placed in the section can be picked.'
    },
    { type: 'h3', id: 'layout-editor-sections-on-open', text: 'Sections that load when opened' },
    {
      type: 'p',
      text: 'Select a section that starts collapsed and turn on Load when opened. Until someone opens it, the record page does not read what only that section holds: its grids\' rows, its relation-path values and its widgets. Fields the folded section shows in its summary still load. Test → Cost counts these requests apart ("more once someone opens…"). It changes when data loads on live records, so it is off unless you turn it on for a section.'
    },
    { type: 'h3', id: 'layout-editor-history', text: 'History' },
    {
      type: 'p',
      text: 'History lists the saved versions of the layout — one per editing burst, sections included — with who saved and the change\'s name. "What the last save changed" shows the newest difference first; any version can be compared with the layout now. Restore replaces the layout with that version exactly (sections added since are removed) after keeping the current one as a version first. Versions survive a layout delete.'
    },
    {
      type: 'p',
      text: 'Piece on a version restores one section or one field from it without rolling back the rest. It lists only what differs from the form now, each with what restoring does ("Back on the form · 2 settings", "1 field removed · Order"): a field comes back with its settings, in the version\'s section when it is elsewhere or gone (its place among its neighbours is kept as it is now); a section comes back exactly as the version had it — its settings, its tabs, its fields in that order, fields added since removed. Each restore is one change: one Undo step, one unsaved change to save (or one autosave). A field whose section is gone says so; restore the section instead.'
    },
    {
      type: 'p',
      text: 'This session (at the top of History) lists every Undo step since you opened the layout, oldest first, each marked saved or unsaved, and what Redo would bring back. Click a step to go back (or forward) to the layout right after it: that is the same as pressing Undo or Redo that many times, so it saves, or waits for Save, the same way.'
    },
    {
      type: 'p',
      text: 'Name a version to keep it: older unnamed versions are pruned (the newest 30 are kept), named ones never are. "Name the saved form…" keeps the form as it is saved now ("Go-live baseline"); Name / Rename on a version names that one, and clearing the name lets it be pruned again. Compare any later state against a named version like any other.'
    },
    {
      type: 'p',
      text: 'Show on canvas (from the comparison, or Canvas on a version) marks the difference on the form itself: added fields and sections are outlined green, moved ones amber with the section they came from, changed ones violet with the settings that differ, and removed ones come back faintly in their old place, tagged Removed (they cannot be selected or dragged). With unsaved changes, Save ▾ → Review changes on canvas does the same for what you are about to save. Close the comparison from the bar above the canvas.'
    },
    {
      type: 'p',
      text: 'Explain in words, under a comparison, says what the differences mean for the people filling the form, using the History notes of the saves in between (administrators, with AI set up). The exact differences and the notes stay one click away, and without AI they are what you get. Compare two forms and Merge two forms use the same explanation for two different layouts.'
    },
    {
      type: 'p',
      text: 'The selected section, or the one under the pointer, shows on its frame who last changed it and when. It is worked out from the versions the layout keeps, so a change older than the kept versions is not named.'
    },
    { type: 'h3', id: 'layout-editor-schedule', text: 'Scheduled changes' },
    {
      type: 'p',
      text: 'With unsaved changes, Save ▾ → Schedule… applies them at a time you pick instead of now (for example the morning of a release). They leave the editor at once and nobody sees them until then. At that time the server applies them like a Save, as a version named "Scheduled change by <you>". If someone changed the layout meanwhile, your changes still apply when every one of them fits; if one no longer fits, nothing is applied and you get a notification saying why.'
    },
    {
      type: 'p',
      text: "The overview shows each form's scheduled changes (when, who, how many) under its name; any administrator can cancel one. A change that could not be applied stays there with the reason until dismissed (or for a week)."
    },

    { type: 'h2', id: 'layout-editor-preview', text: 'Preview and test' },
    { type: 'h3', id: 'layout-editor-preview-as', text: 'Preview as' },
    {
      type: 'p',
      text: 'Preview as picks a record: the canvas shows its real values, its steps, and the fields its rules show or hide. "As a role" previews the form the way a role sees it — hidden and read-only fields are marked.'
    },
    {
      type: 'p',
      text: 'The same Preview as popover holds the other preview modes. A strip above the canvas says what each active mode changes; its × turns that mode off. Nothing in them changes a record.'
    },
    {
      type: 'ul',
      items: [
        'Compare with a second role: the canvas splits in two, the same record as each role. Fields one role can edit and the other only read (or never see), and sections only one of them sees, are ringed and tagged Differs; hover the tag for both answers. Both halves are preview only: select to edit, but drag on a single canvas.',
        'Workflow state: pick a state of a pipeline bound to the collection and the form shows it as if the record were there — the fields that state locks, and what each move out of it needs (tagged Needed to move on) — without finding a record in that state.',
        'What if: pick a field a step’s "Only when" condition reads, then one of the values the condition tests, Empty, or any value. The canvas lays it over the record and tags the steps that appear (Appears) or disappear (Hides, seen with Show hidden).',
        'Device: Desktop, Tablet (768 px) or Phone (390 px). The form measures its own width, so columns wrap exactly as on that screen.',
        'Device → All: desktop (1024 px), tablet and phone side by side, each a working canvas: select on any of them; drag on the desktop one and the others follow. Use Tools → Fit to screen to see all three at once. With two roles side by side, each role shows at full width instead.',
        'Sample record: under the record search, Use a sample record fills the form with made-up values built from each field’s type, its choices and its name (an email field gets an address, a date field a date near today); a picker gets one of the related records you can read. It is offered first when the collection has no records yet. New sample makes another; × goes back. Nothing is saved or sent: the values live in the preview only. Ids, system and computed columns, lists and files are left empty.',
        'Who sees each field: every field is tinted by how many roles see it (every role, most, some, few, none — legend in the strip) with a chip such as 3/5 roles; click the chip for the roles that can edit it, only read it, or never see it. It combines each role’s permissions with this form’s section and lock rules; administrators see everything and are not counted.'
      ]
    },
    {
      type: 'h3',
      id: 'layout-editor-testing',
      text: 'Test records, new-record walkthrough, form cost'
    },
    {
      type: 'p',
      text: "⋯ → Test in the top bar has three tabs. Test records: pin up to 5 records that cover the form's important cases, each as a role or as an administrator. They are stored with the layout (versioned with it, never sent to non-admins). Re-check runs the live resolver, the same one as Test a record, for each one against your draft and shows which form it gets, how many fields it sees and what changed: against the last save while changes wait for Save, otherwise against your previous check."
    },
    {
      type: 'p',
      text: 'New record acts out creating a record on this form as a role, step by step, and stops where the form would stop them: at Next when the form validates each step, otherwise at Save. A required field blocks when the role may not write it, it is locked or read-only, or its step or section is hidden for the values you pick under "Values they enter". Required fields the form never shows are listed under "Saves without". Nothing is written.'
    },
    {
      type: 'p',
      text: "Cost estimates how many requests a record page fires when it opens on this form: one per picker, three per inline grid, one per widget, panel, relation-path or remote-options field, plus the page's own reads. It warns above the Form cost limit (Form settings → Tools; default 40). It complements form-ready timing, which is measured after release."
    },
    {
      type: 'p',
      text: 'What changes (Save ▾ → What changes, while changes wait) runs the same check before you save and lists what changes for the pinned records ("Record 284212 loses the Zone field", "lands on another form") and the form cost against its limit. It only reads.'
    },
    {
      type: 'p',
      text: 'After each deploy the readiness scorecard (Configuration → "Pinned test records still see their forms as before") opens every pinned record the way its role would and compares it with what the previous version showed: which form it opens on, which fields it shows and which its role may edit. A difference is a warning naming the record and the change. Accept what test records see now makes the current view the one later checks compare with. Show-when rules on tabs are not judged.'
    },

    { type: 'h2', id: 'layout-editor-rules', text: 'Rules and checks' },
    { type: 'h3', id: 'layout-editor-rules-view', text: 'Rules on the canvas' },
    {
      type: 'p',
      text: "The Rules switch in the top bar (the branch icon; on by default, remembered per browser) puts small tags on the canvas that say why each field behaves as it does: Required here or Required field (this form or every form), Needed to Approve (a pipeline move requires it), Read-only here, Read-only field, Calculated, Locked for Finance, Locked in Approved, Hidden here, Hidden field, and Filled by a rule. Hover a tag for the whole sentence; click it to open what causes it: the field's Rules, Look or Advanced tab, the section, the pipeline or the field rules page."
    },
    {
      type: 'p',
      text: 'Sections carry their rules as sentences too, worded as on the overview: "Shows when Is Sparing is Yes", "Skipped when Project is filled", "Hidden for Finance", "Read-only for Finance".'
    },
    {
      type: 'p',
      text: 'Hover a field whose value decides something else: every section it shows or hides, picker it filters, field a rule fills and grid whose lines or row rules read it gets a dashed amber ring, and the field a "Controls n" tag.'
    },
    {
      type: 'p',
      text: 'Without a preview record, each input shows in grey the value a new record on this form starts with: "Default: Open" from the form\'s defaults, "By rule: …" when a field rule fills it from those defaults, "From Project: …" when a cross-record default copies it from a record a default picks. Yes/no and multi-pick fields show it as a tag. Nothing is saved; preview a record to see its real values instead.'
    },
    {
      type: 'p',
      text: 'Rule loops are flagged in a banner above the canvas and on the overview: a section that shows only by a field placed inside that same section (once hidden, nobody can change the field back), or fields whose rules, cascades and section rules decide each other in a circle. The fields involved get a Rule loop tag; Show selects the first one. A loop of field rules alone is the same on every form, so the overview says it once above the list.'
    },
    { type: 'h3', id: 'layout-editor-state-matrix', text: 'Fields by state' },
    {
      type: 'p',
      text: "States in the top bar shows every field against the states of the collection's pipeline (a switcher picks one when several run on it), with an Every state column first. Click a cell to set the field to Editable, Read-only, Required or Hidden. Every state writes the field's own Read-only, Required and Hidden on this form. Read-only in one state adds that state to the field's Read-only when. Required in one state makes the moves that leave the state ask for the value (a record-fields requirement on those moves); that is saved to the pipeline at once, for every form, and its toast has Undo. A field cannot be hidden in one state only, and a state nothing leaves cannot require anything: those choices stay greyed with the reason. A dot on a cell marks a field that is read-only but required, which nobody could fill in."
    },
    { type: 'h3', id: 'layout-editor-role-matrix', text: 'Sections by role' },
    {
      type: 'p',
      text: "Roles in the top bar shows every section and tab against every role. Click a cell to make the section Can edit, Read-only or Hidden for that role (the section's Hidden for and Read-only for). Each cell is one change to save. Administrator roles are greyed: they always see and edit everything. Field permissions still apply inside a section."
    },
    {
      type: 'h3',
      id: 'layout-editor-field-behaviour',
      text: 'How a field behaves on live records'
    },
    {
      type: 'p',
      text: 'Settings on a field that change what people see and do on a saved record. All of them are per placement (this form only) and off until you set them.'
    },
    {
      type: 'ul',
      items: [
        'Label and help by state or role (Look tab): different words in a workflow state or for a role, for example "Requested date" that reads "Delivered date" once Completed. Add a rule, pick the states or roles, and type the label and help text for that case; the first rule that matches wins. The record page, the read view and the PDF follow it, and Preview as a role or a state shows it on the canvas.',
        'Recommended (Rules tab): between optional and required. The field gets an amber dot beside its label; saving lists the recommended fields still empty but never stops the save. The record header counts them on their own ("2 recommended to fill"), apart from the required-fields percentage. Required wins when both are on.',
        'Confirm changes on saved records (Rules tab): changing the field on an existing record asks "Are you sure?" and a short reason before the save. The reason is stored with the change and shows in the record history. Tick states to ask only while the record is in them; with none ticked it asks in every state. New records are never asked. A transition button that would save the change asks first, then you start the move again.',
        'Read-only when, with a reason (Rules tab): each lock condition can carry its own sentence ("Lines are locked while the bid is with the vendor."); while that condition locks the field the form shows it on the lock icon and, for a lines grid, above the rows instead of the generic "Locked while the record is in …". A locked lines grid stays readable: it scrolls, rows open read-only and the column presets switch, but Add, blank rows, Copy from and delete are gone. Stored as `reason` on the placement\'s `lock_conditions` entry.',
        'Hide while empty (Rules tab, placement `hide_when_empty`): the field shows on the record form only while it has a value; empty, it takes no space at all, so a read-only note under a grid (a change summary, a list of removed lines) never reads as a label and a dash. A required field always shows, and the design canvas always shows it. A grid set to fill the screen takes the space back.',
        "Repeat last value (Rules tab): a Repeat last button beside the label fills in what this person entered for the field on their previous record of the collection, read from their own change history. It never offers another person's value, encrypted fields or system tables.",
        'Counter and limit (Look tab, text fields): a counter under the input in characters or words. The limit starts at the database column size; past the limit the form will not save. Leave the limit empty to count without one.',
        'Display formula (Add panel → Display formula): a read-only figure worked out on the page from fields already on the form, for example Remaining = {{budget}} - {{committed}}, shown as plain, whole, 0.00, money or a percent. It uses the same expression language as other client formulas, is never stored and creates no computed field. The inspector flags syntax errors, names that are not fields and fields that are not on this form (they read as empty there).',
        "Host display (a `__host_<key>__` placement, set up by a host app): a read-only row the app embedding the form draws itself, from the form's current values and the record id — for example EFP's Net terms row in a workflow's Details, which shows the linked PO's payment terms or, before a PO, the picked vendor's. The app registers it once with `registerHostDisplay('<key>', Component)` from @nivaro/react; the record form, the read view and the summary rail all show it. Nothing is stored. An app that registered nothing under that key shows a dash. A host display registered as a **block** (`registerHostDisplay('<key>', Component, { block: true, label, hint })`) is a whole panel instead of a row: it draws bare across the full width with no label or value box, stays out of the read view and the summary rail, and is listed by its label under **From this app** in the editor's Add panel, so an admin can put it on any tab or section. A tab or section that holds only blocks drops its own card (a section keeps its title row), so a panel never sits in a card inside a card. EFP registers its bid page's Overview and Vendor panels this way. The form tells its host which fields it placed through the `onLayoutFields(fields)` prop, so a host can show a panel outside the form when the layout leaves its block out."
      ]
    },
    { type: 'h3', id: 'layout-editor-problems', text: 'Problems' },
    {
      type: 'p',
      text: 'The Problems count in the top bar (the alert icon and a number) counts the errors and warnings on the form as you edit it; it opens the Problems panel listing them, worst first (Errors, Warnings, Tips). Click one to select it on the canvas. Many come with a fix that is one undo step.'
    },
    {
      type: 'ul',
      items: [
        'A required field the form hides, or one in a section hidden or locked for a role that can edit the record — or that must fill it to make a transition.',
        'A picker that narrows its choices by a field that is not on the form.',
        'Empty sections, steps and tabs holders.',
        'Steps and sections no record reaches (their show-when rules can never hold, or contradict the record rules of the form, or every role but administrators is hidden from them), and fields that sit only there or are hidden everywhere they are placed.',
        'Accessibility: fields without a label, a required field whose label (and so its required mark) is hidden, a half-width field that sits after a wider one although it would fit beside the field above it, and a chosen colour that reads below 3:1 on the light or dark background.',
        'Label style (tips): a label or section title not in sentence case (Change to … is one click; Change all N labels to sentence case fixes every one in one step), a label longer than the house limit, an abbreviation such as Qty or Dept (with the plain word as the fix), help text that only repeats the label (removed in one click when this form set it), and two fields showing the same label (a warning).'
      ]
    },
    {
      type: 'p',
      text: 'Label style is house style for every form on the instance. Turn off this check on a finding turns that check off for everyone; the Label style block at the end of the panel turns each check on or off, sets the longest label (40 characters unless you set one), adds abbreviations ("PM = project manager", one per line) and lists words that keep their capital (names such as Fusion; days and months always do). A fix on a field label sets this form\'s label; the field\'s own label in the data model stays. Style tips together cost a form at most 5 health points.'
    },
    {
      type: 'p',
      text: 'These checks are counted, never guessed. The AI review in Form settings → Tools also reads labels and help text.'
    },
    { type: 'h3', id: 'layout-editor-db-checks', text: 'Checks against the database' },
    {
      type: 'ul',
      items: [
        "Stored as (Look tab): the database type and size behind the field, for example nvarchar(50). A warning shows when this form's default value, the input mask or the label cannot fit: a default longer than the column or past its digits, a mask that stores more characters than the column holds, or a label longer than the field's width shows.",
        'Check the width against stored values (Look tab, single-line fields): reads the newest 5,000 stored values, never the whole table, and says how long 95% of them are and how much the current width shows. When the width cuts them off, or is far wider than needed, Use ⅓ (or the width it names) sets it in one Undo step.',
        "Options for a record (Picker tab): pick a saved record and see the options this picker would offer it — the cascade filters and option filter worked out as the record form works them out (the draft you are editing included), then the picker exclusions — with the count left after each step and the first 50 options. When the target collection has a picker filter, the count it would leave is shown too: the record form's picker does not apply it; enforced API writes do.",
        "Placements that point at nothing (overview): placements whose column was dropped, whose widget was deleted, whose grid's table or link column is gone (relations are a claim: the table and column must exist) or whose section no longer exists. Remove it / Remove N takes them off that layout in one save, with a version kept like any other edit."
      ]
    },

    { type: 'h2', id: 'layout-editor-ai', text: 'Commands and AI' },
    { type: 'h3', id: 'layout-editor-commands', text: 'Type a change (⌘K)' },
    {
      type: 'p',
      text: 'AI → Type a change… (⌘K or Ctrl+K) takes a change in plain words. Enter shows every change it will make, in sentences; nothing changes until Apply, and one Apply is one undo step that waits for Save like any other change. Names match by label or key, in any case, with partial words and small typos; a name that fits two things asks you to be more specific.'
    },
    {
      type: 'ul',
      items: [
        'move Shipping Location to Materials · move Notes after Zone · move section Details after Extras · move Notes to ungrouped',
        'make Zone required · make Notes optional · make Zone read-only / editable · hide Notes · show Notes',
        'rename Notes to "Comments" · rename section Details to Basics',
        'set width Zone 6 · set Zone width to half · make Zone a third',
        'add Region to Location (a field not on the form yet) · add step Review after Details · add section Extras',
        'remove Notes (the data is kept) · collapse Extras · expand Extras',
        'Several commands in one go: separate them with ";" — they apply as one change.'
      ]
    },
    {
      type: 'p',
      text: 'Required is set per form, not per role: "make Zone required for Finance" makes it required on this form and says so when the form is not limited to Finance (give Finance its own form to require it only there). Text the palette cannot read can go to the AI (admins, when AI is set up): it answers in the same commands, shown in the same preview before anything changes. Without AI the typed commands still work.'
    },
    { type: 'h3', id: 'layout-editor-ai-assists', text: 'AI assists (admins)' },
    {
      type: 'p',
      text: 'When AI is set up, administrators get five helpers. Each one only proposes: a change lands through the draft as one undo step, and nothing is applied without Apply. The AI reads field names, labels, help text, roles and the workflow — never record values.'
    },
    {
      type: 'ul',
      items: [
        'AI review (Save ▾ → AI review): after a Save the AI reads what changed next to the roles and the workflow and warns about likely mistakes, such as hiding Amount from Finance, who must fill it before Approve. It never blocks or delays the save; warnings open beside the Save menu (their count shows on its arrow) and Undo reverses a saved change. Picking AI review asks before saving. A change that only renames, rewrites help text or reorders inside a section is not sent.',
        'Help text that contradicts the form (Form settings → Tools → Review this layout): help text that says "optional" while a workflow move needs the field, or names a role that cannot edit it, is flagged with a rewrite. Use the rewrite changes only the help text on this form.',
        'Fields that mean the same thing (same review): two fields with different labels that hold the same information, such as Vendor and Supplier. Identical labels are a separate finding.',
        'Natural entry order: an order inside each section that follows how people fill the form in (who, what, when, cost), with fields that filter or show other fields first. Apply one section or Apply all — one undo step either way.',
        "Personal and financial fields: fields that look personal or financial and are seen on this form by a broad role (one holding a fifth of active people, or roles that together hold half). The suggestion hides the field's section from those roles, leaving out roles that edit the field or need it for a workflow move, and says which other fields go with it. This is advice, not a security control: the API still returns a field to every role whose permissions read it."
      ]
    },
    { type: 'h3', id: 'layout-editor-ai-tools', text: 'AI tools' },
    {
      type: 'p',
      text: 'The AI menu in the top bar (administrators) holds three reviews: Test as a role, Review the look and Tune from autofill. None of them changes the form by itself: every fix is shown in sentences first, and one Apply is one undo step that waits for Save like any other change. Findings appear as tags on the canvas; click one in the list to select that field or section, and Clear marks removes the tags.'
    },
    {
      type: 'ul',
      items: [
        "Test as a role: pick a role (and, if you like, what that person is trying to do). The AI plays someone in that role filling in a new record, step by step, and says where they would hesitate — a confusing step, label or field — with a suggestion; a clearer label can be applied with one click. Built-in checks run even without AI: a required field the role cannot see or change (the record could not be saved), a step with nothing for them to fill in, a label that reads like a database name, two fields with the same label. Only labels, help text, choices and the form's structure are sent, never stored data. Nothing is saved.",
        "Review the look: the AI reviews how the form looks — density, the order and nesting of sections, alignment of widths — and pins each comment to its section. It gets a picture of the canvas (typed values hidden) when the AI provider can read pictures; with a preview record on the canvas, or with a provider that cannot read pictures, it gets the sections' structure and measured sizes instead, and says so. Built-in checks flag long full-width stacks, ragged rows and one-field sections.",
        'Tune from autofill: for collections that use "Fill from document", the fields people most often change after the AI proposed a value (last 90 days, counts only). Fields changed in at least a quarter of their proposals start ticked. "Highlight after autofill" rings those fields with a Check this tag only when the form was filled from a document; "Add Check these section" moves them into a section at the top of the form (on a steps or tabs form, a first step).'
      ]
    },
    {
      type: 'p',
      text: "AI fill per field: in the inspector's Look tab, a text field can get its own AI fill button with a prompt. Write {{field_name}} in the prompt (or pick from Insert a field) to use another field's current value; nothing else from the record is sent. A field's own setting wins over the form-wide \"AI generate buttons\" switch (turned off, it hides the button on that field). Anyone who may change the field on that record can use the button — not only administrators — and fields they cannot read stay empty in the prompt. The value goes into the form like typing; it is saved with the record."
    },
    { type: 'h3', id: 'layout-editor-ai-rules', text: 'Write rules with AI' },
    {
      type: 'p',
      text: "Admins with AI set up can describe a rule in words beside the setting it changes. The AI answers in the form's own rule format; names it cannot match are left out and listed. It sees field names, labels, choices and the layout — never stored values."
    },
    {
      type: 'ul',
      items: [
        'A step\'s "Only when" and a field\'s "Read-only when" → Write with AI. "Hide this step when Is Sparing is yes or Warehouse is 3" becomes conditions the step checks. Before Apply you see how many of the newest 500 records it shows on (or locks on), next to today\'s count. Apply is one undo step and saves with the form.',
        "Steps can show and hide by a field's value; single fields cannot. A field locks by pipeline state or by role, not by another field's value. The AI says so instead of guessing.",
        'Picker tab → Narrow the options → Write with AI: "only regions of the record\'s zone" becomes a cascade filter or an option filter. Pick a record to see its options today and with the change, side by side. Use this adds it to the field\'s every-form change, which you confirm.',
        'Rules tab → Default for new records → Write a rule with AI: "Default Zone from the project\'s zone" becomes a field rule, tried on five records (now, after the rule, and what a new record gets). It is saved only when you confirm, and then runs on every form and API write.',
        'Rules tab → Checks → Suggest checks: patterns, ranges and lengths learned from the values stored today, each with how many existing values it would refuse. Nothing is applied until you pick a check and confirm the every-form change. Without AI the pattern-based checks still appear.'
      ]
    },
    { type: 'h3', id: 'layout-editor-ai-wording', text: 'AI wording' },
    {
      type: 'p',
      text: 'Form settings → Tools → AI wording (administrators) checks the words on the form. Each tool lists its changes as sentences with a checkbox; Apply sends the ticked ones through the editor as one undo step, and nothing is saved until Save. A change whose text was edited since you asked is greyed out — run the tool again.'
    },
    {
      type: 'ul',
      items: [
        "Glossary terms — every label, help text and section name that uses another word for a term in the AI knowledge glossary (CAR for PUB'd), listed with where it shows, and rewritten to the term on this form.",
        "Section intros — a one- or two-sentence note at the top of each step or section saying what to fill in and why. It is the section's Intro in the inspector, shown as a note or a warning.",
        'Placeholders — example text for empty inputs from the shape of stored values (PO-######, typical amounts). Values never reach the AI, and an example that equals or contains a stored value is refused.',
        "Choice labels — readable labels for coded choices such as $t:pending_approval or IN_PROGRESS. Per row, put them on this form only or on the field, which changes every form that uses the field's own list straight away (that one is not part of Undo).",
        'Plain language — a plain-language score from 0 to 100 for every label, help text and intro, worst first, with a simpler rewrite that must score higher. Glossary terms do not count as unexplained abbreviations.',
        'Translations — label and help drafts for a language set under Settings → Localization. Drafts are marked as drafts until someone approves them (Approve or Approve all); approved translations are never redrafted.'
      ]
    },
    {
      type: 'p',
      text: 'Without AI, Glossary terms, Placeholders, Choice labels and Plain language still work from rules; Section intros and Translations need AI.'
    },
    { type: 'h3', id: 'layout-editor-ai-forms', text: 'Build a form with AI' },
    {
      type: 'p',
      text: 'Admins, when AI is set up. New form → Start with AI makes a new form; AI → Rebuild or lighter version in the editor rebuilds the open one (the same AI menu holds the reviews above). Every proposal is listed in plain sentences first. Nothing is written until Apply (or Create form), it lands as one undo step, and it still waits for Save.'
    },
    {
      type: 'ul',
      items: [
        'Describe it: "a returns form with a manager approval step". The steps or sections are built from the fields this collection already has. Any name the AI makes up is left out and listed.',
        'From a paper form or PDF: a photo, scan, screenshot, PDF or spreadsheet of an old form — up to 6 files at once (10 MB each, 25 MB together), so a form of several pages can be photographed page by page. Its labels are matched to fields, and its order and grouping are kept. Photos are turned upright and shrunk before they are read. A scanned PDF (no text in it), and any form PDF where the AI provider cannot read PDFs, is read from pictures of its first four pages, drawn on this server or on the render server. Labels with no field are listed under Fields you may want to create, each with a suggested field key, and Copy the list copies them for the data model. They are never created for you.',
        'From a process document: one step per stage, with the passage each step came from. You also get suggested read-only fields per pipeline state (ticked) and required fields (unticked: Required counts for every state).',
        'Lighter version for a role: pick a role. You see the fields its people changed in the last 180 days, and the fields it would hide. Create lighter version makes a new form that inherits from this one, is shown only to that role, and hides the unused fields.',
        'Sections by meaning: at the top of the Add panel (and under AI). Each field not on the form gets a suggested section, based on what the field means. This helps on a new collection that has no usage history yet.'
      ]
    },
    {
      type: 'p',
      text: 'Each build is one AI call and counts against the per-person AI limits (AI_USER_CALLS_PER_MINUTE, AI_USER_DAILY_TOKENS); past them the panel says when to try again. iPhone photos (HEIC) are not read: share them as JPEG.'
    },
    {
      type: 'note',
      text: 'The AI gets field names, labels, descriptions and the form layout. It never gets record values. An uploaded file is read once and never stored. The lighter version reads only which fields were changed, never the values. If the AI rebuild leaves a step or section still holding fields, it is kept and named.'
    },
    { type: 'h3', id: 'layout-editor-ask', text: 'Ask about this form' },
    {
      type: 'p',
      text: 'AI → Ask… opens a panel on the right for questions such as "Why can\'t Finance see Zone on record 284212?" or "Which form does record 284212 get?". The AI answers with the same engines the editor shows: which form a record gets for a role (Test a record), the role\'s field permissions, where the field sits, the section rules (hidden or read-only for roles, shows when) and the checks. It reads your unsaved draft, changes nothing, and never sees record values: a section rule comes back as matched or not. Each answer lists the fields, records and forms it looked at; click one to select the field, preview the record or open the form. Administrators only; it needs AI to be set up.'
    },
    { type: 'h3', id: 'layout-editor-find-setting', text: 'Find a setting by asking' },
    {
      type: 'p',
      text: 'Ask "Where do I turn off comments?" in the Ask panel and it lists the matching controls, each with where it lives (Form settings section or inspector tab) and a Show me button. Show me opens that panel, selects a field or section the control applies to when it is an inspector control, switches to its tab and highlights the control. The words of the question are matched first; only when they do not place it does the AI pick from the same list. Without AI the closest word matches are shown. In Form settings, a search typed as a question, or one nothing matches, offers Look everywhere, which asks the same way.'
    },
    { type: 'h3', id: 'layout-editor-proposals', text: 'Suggested changes from assistants' },
    {
      type: 'p',
      text: 'A connected assistant (Claude or ChatGPT over the MCP connector, or Claude Code) can propose changes to a form with the propose_layout_ops tool. A suggested change never changes the form: AI → Suggested changes (the count shows on AI) lists them, who sent each one and through which app, the note, and every change in plain words. Try on canvas applies it to your draft as one undo step (nothing is saved until Save, unless Autosave is on); Keep marks it applied, Take back undoes it, and Reject closes it. A suggested change that no longer fits the form says why and cannot be tried.'
    },

    { type: 'h2', id: 'layout-editor-across-forms', text: 'Across forms' },
    {
      type: 'p',
      text: 'The overview looks across all the forms of a collection as well as at each one. Each form carries a small sketch: its sections as blocks, its fields as bars as wide as they are on the form, steps and tabs as a strip, page cards (pipeline, comments) as thin bars. The sketch is drawn from the saved layout and changes the next time the overview loads after a save.'
    },
    {
      type: 'ul',
      items: [
        'Fields labelled differently: a field that reads "Vendor" on one form and "Supplier" on another is listed with every label and the forms that use it. Pick the label to keep and every form gets it at once (one change per form, each in that form\'s History). The field\'s own label clears the label set on each form. A label hidden on purpose is left alone.',
        'Near copies: two forms of the same kind that are 90% or more the same (the same fields in the same sections with the same width, label and visibility) are listed with what differs. Compare side by side opens both; Make … the parent links the copy to the other form so fields added there later appear on it too. The copy keeps every field it has: remove the ones it repeats unchanged in its editor to let changes flow through.',
        'Analyze → Compare forms… puts two forms side by side, read only, each drawn as people see it. "Only here" marks fields and sections the other form lacks and "Differs" marks fields set up differently (its tip says how: section, width, label, visibility, other settings). Click a field to select it on both. List the differences gives the same as a table. Pick either side from its menu, or Swap.',
        'Find a field (on every form) searches every collection by field name or label and lists each form, summary, detail, PDF or grid that places the field, with its section and width there and its label when the form changes it, including forms that inherit it from a parent. Click one to open it in the editor.'
      ]
    },
    { type: 'h3', id: 'layout-editor-every-form', text: 'Every form at once' },
    {
      type: 'p',
      text: 'Every form (Tools → Every form in the editor, ⋯ → Every form on the overview) changes all layouts of the collection in one go. Each run shows a preview first: per form, what will change, what is already like that, and which forms are skipped and why. Untick a form to leave it out. A form with unsaved changes in the editor is left out until you save or discard them.'
    },
    {
      type: 'ul',
      items: [
        'Retire a field: takes it off every form — its placements, the header, section summaries, the quick picker, its form default, row order and PDF cover title. The preview counts the records that still hold a value; the values stay in the database. Rules that still read the field are named, not changed.',
        'One change: place a field after or before another (forms without that field are skipped and listed), set its width, make it required, read-only or hidden (or the reverse), or remove it.',
        'Macros: in the editor, Every form → Macros → Record writes down every change you make until Stop; name it and keep it. Replay previews it on the collection\'s forms: fields are matched by name and sections by label, a position becomes "after this field", and a step that does not fit a form is skipped and listed. Your macros are your own.'
      ]
    },
    {
      type: 'p',
      text: 'Each changed form saves its own version first (its History shows "Before <the change>"), so any one form can be put back from History. Right after a run, Undo this bulk change puts every changed form back at once — except a form someone changed since, which you restore from its History.'
    },
    { type: 'h3', id: 'layout-editor-merge', text: 'Merging two forms' },
    {
      type: 'p',
      text: 'Merge two forms (⋯ → Merge two forms on the overview, or Merge into one… on a near-copies finding) folds one form into another. Pick the form to keep and the form to fold in, then Preview. What only the folded form has is added to the kept one; what only one of them has becomes a section shown just for the records (or roles) that form used to open for, as a show-when rule or a hidden-for-roles list. The kept form takes over who the folded one opened for: its record rules, roles, the default and its link name when the kept form has none.'
    },
    {
      type: 'ul',
      items: [
        'The preview lists what the kept form gets, who will open the merged form and what happens to the folded one, then checks the newest 2,000 records: how many move to the merged form, how many keep it, and any that will open a different form instead.',
        "Worth a look lists what the merge cannot carry exactly: two forms picked in different ways (record rules and roles), record rules with nothing in common, fields set up differently on the two (the kept form's setup wins), page cards and header fields only the folded form has.",
        'The folded form is renamed "… (merged into …)" and no longer opens for any record. Its sections and fields stay, so a queue, share link or child form that opens it by id keeps working; the preview names those places.',
        'Apply changes both forms as one change: each saves a named "Before merge" version first. Undo the merge puts both back; either form can also be restored on its own from its History. A form someone changed since the preview is not touched: preview again.'
      ]
    },
    { type: 'h3', id: 'layout-editor-change-log', text: 'Change log for auditors' },
    {
      type: 'p',
      text: '⋯ → Change log on the overview exports every layout change in a period as a CSV: when, the form and collection, who made it (name and email), the change note and what it did (fields and sections added, removed or moved, settings changed). Pick 30 days, 90 days, this year or two dates, and this collection or every collection; Count changes shows how many first. History keeps the newest 30 versions of each form plus every named one, so the log cannot show older changes than that.'
    },

    { type: 'h2', id: 'layout-editor-reuse', text: 'Reusing forms and sections' },
    {
      type: 'ul',
      items: [
        'Copy a section to another layout: drag a section from the canvas onto a form in the Forms list, or select it and use Copy to layout… in the inspector (which also reaches other collections). It lands at the end of that layout with its tabs, fields and settings. Fields already on that form stay where they are.',
        'Section library: select a section and use Save to library…. Saved sections show under Add → Section library on every collection; a click adds one after the selection as one undo step. Remove one with the × beside it — forms keep their copies.',
        'Linked sections: the link button beside a library section adds it LINKED instead of as a copy. A linked section is tagged Linked on the canvas and is read-only on the form: its fields do not drag and its settings cannot change there (the section itself still moves, and can be removed from the form). Select it for Edit the shared section, Unlink and, when the copy differs from the library, Update from the library.',
        'Edit the shared section opens it for editing on this form. Publish saves the form and sends the section to the library and to every other form that links it: each form changes through its own save, with a History entry naming the library update. A form that is frozen, asks for a ticket link with every save or cannot take the section is skipped and listed; it shows Linked · differs until it is updated from its editor. Cancel puts the library version back.',
        "Unlink keeps the section on the form as an ordinary copy; library changes stop reaching it. Removing a section from the library unlinks every form that uses it (they keep their copies). A linked section from another collection keeps the field mapping chosen when it was added; publishing from that form keeps the library's own step and lock conditions.",
        'Layout templates: ⋯ → Save as template… in the editor saves the whole form (sections, panels, header, how it behaves). New form → Start with → Template makes a new form from one. Rules for who gets a form, defaults and links to other layouts stay behind.',
        "Another collection: fields with no field of the same name get their closest match (by name or label), which you can change or set to Leave out. Step conditions, skip-if-filled, field swaps, lock conditions and grid bindings are written in the other collection's terms and are left out.",
        'New form → Start with → Field list: paste names (one per line or separated by commas) or upload a CSV or text file. Names are matched to fields by name or label, with close spellings marked "?"; names with no match are left out. The form gets one section with the matched fields in that order.',
        "New form from this record: Test a record on the overview, or the editor's ⋯ while previewing a record (also from a record's Edit form), makes a form with one section holding the fields that record has filled in, in field order. New form → Start with → A record does the same."
      ]
    },

    { type: 'h2', id: 'layout-editor-usage', text: 'Usage: how a form is used' },
    {
      type: 'p',
      text: 'Turn on Show how full each field is (the Usage tab, or Tools) and each field on the canvas shows how often it is filled across the collection\'s records ("62% filled"; under 10% its tip says it is rarely filled). It is off until you turn it on, and remembered per browser. The Add panel shows the same figure under each field ("filled on 3%"). The numbers are the Table Editor\'s Field usage figures and refresh every five minutes.'
    },
    {
      type: 'p',
      text: 'The record form records one small event each time someone closes it: which form, which record, how long they spent on each step, whether they saved, and, for a new record, the step they left it on without creating it. Design mode records nothing.'
    },
    {
      type: 'ul',
      items: [
        'Edit form on a record page adds how many people used this form on how many records today (UTC day) to its banner.',
        "The editor's Usage tab shows today's opens, people and records; the last 30 days' opens, saves and new records left unfinished; the average time on each step with how many new records were left on it; and the fields changed most often within 24 hours of a record being created (last 90 days; on records opened with this form once 20 of them are known, otherwise across the collection).",
        'Suggested sections: fields people change in the same save (Jaccard over the last 90 days of revisions) that sit in different sections. Move into (the section) moves the strays next to the others in one step, which Undo reverses. Not now hides a suggestion until the editor reopens.',
        'Rarely opened sections: the form also counts, per visit, each section it showed and whether the person opened it (expanded it, clicked or typed in it). A section that starts open and was opened on 10% of visits or fewer (at least 20 visits) is suggested to start collapsed; the first section of the form or of a step is never suggested, nor any section on an accordion form. Start them collapsed is one change, which Undo reverses.'
      ]
    },
    { type: 'h3', id: 'layout-editor-refusals', text: 'Where saves fail' },
    {
      type: 'p',
      text: 'The record form also counts each save it refuses and the fields the refusal named: a required field left empty, or a value a rule turned down (a format, a range, a limit, or a refusal from the server that names the field). Show where saves fail (Tools, or the Usage tab) tints each field on the canvas by the share of save attempts refused on it over the last 30 days: amber from 5%, red from 20%, with a chip such as "12% refused" whose tip splits it into required and other rules. Fields with refusals below 5% get the chip only, and nothing is tinted until the form has 5 save attempts. The Usage tab lists the fields saves fail on most. Like the rest of usage, only counts are stored, and records saved outside the form (imports, the API) do not count.'
    },
    { type: 'h3', id: 'layout-editor-ab-test', text: 'A/B test two versions of a form' },
    {
      type: 'p',
      text: 'At the bottom of the Usage tab, Start test shows a new version of this form to half of one role: pick the role and either a copy of this form (it opens so you can change it) or another form of the collection that is not the default. Each person lands in the same half every time (a stable hash of their id), administrators always get the original, and a link name (?layout=) still opens either version. The new version never wins on its own: it only stands in for the original, so the overview lists it right after the original with an A/B pill, and Test a record shows the split.'
    },
    {
      type: 'p',
      text: 'The test compares the halves side by side: people in each half, visits, saves and save rate, average time from opening the form to saving, new records left unfinished, and records created by people in each half with how many were edited again within a day. The better side of each line is in bold once each half has 20 visits. End test asks which version everyone should get: Keep the original simply stops the test; Use the new version copies its sections, fields and settings onto the original (its name, link name and who gets it stay), so links and history are kept and History can put it back.'
    },
    {
      type: 'note',
      text: 'Usage is kept per form per day (nivaro_layout_usage_daily, nivaro_layout_usage_seen) and deleted after 180 days by the nightly layout-usage-prune job. Only counts are stored; people and records are counted, never listed.'
    },
    { type: 'h3', id: 'layout-editor-picker-misses', text: 'Searches that found nothing' },
    {
      type: 'p',
      text: 'When someone searches a relation picker on a record form and finds nothing, the form sends the words they typed when the picker closes. The server counts them per form and field for 14 days (in Redis); it never stores who typed them or on which record. Design mode sends nothing.'
    },
    {
      type: 'p',
      text: "Select the field in the editor and open its Picker tab: Searches that found nothing lists the top ten, how many times each was typed, and a suggested fix for the top five — the field's option filter leaves matching records out (loosen it), the picker filter or hidden records leave them out, or nothing matches at all (add the record, or turn on Quick create). Clear list empties it for that field."
    },

    { type: 'h2', id: 'layout-editor-ops', text: 'Suggestions, dependencies and environments' },
    { type: 'h3', id: 'layout-editor-suggestions', text: 'Suggested changes from people' },
    {
      type: 'p',
      text: "People who are not administrators get Suggest a form change in a record's More menu. They say what should change and can name a field. The suggestion becomes a Form change support request, so they follow it under My requests and it also shows on the Support desk. The overview's subtitle shows how many suggested changes are open and, on a click, for which forms. In the editor, Form settings → Tools → Suggested changes · from people lists them; Accept marks the request done and Decline cancels it, each with an optional note the person is told about. To turn suggestions off, deactivate the Form change type under Support → Request types. One person can send 10 suggestions an hour."
    },
    { type: 'h3', id: 'layout-editor-dependencies', text: 'What relies on a layout' },
    {
      type: 'p',
      text: 'A diagram shows everything that opens a layout: other layouts, queues, grids and drill-downs, share links and public forms, generated files and extension code. Each box says whether it finds the layout by its id or its link name. Before you delete a layout, change its link name or change its kind, the diagram turns red for what that change would break. Renaming keeps every link working. Open it from the row menu (What relies on this…) or Form settings → Tools.'
    },
    {
      type: 'p',
      text: 'Extension code cannot be read for layout names, so extensions declare what they open with `ctx.layouts?.dependsOn({ collection, slug | layout_id, label })` in register(). The diagram says so when no extension declares anything, rather than claiming nothing uses the layout.'
    },
    { type: 'h3', id: 'layout-editor-promote', text: 'Compare with another environment' },
    {
      type: 'p',
      text: "Row menu → Compare with another environment (or Form settings → Tools) reads another environment's copy of this layout and lists what would change here: settings, sections and tabs, fields and order. The other copy comes from an API in the Environments registry (read by this server with that component's token), or from an uploaded file: Download this layout on the other side, or a Config Diff snapshot. The copy is matched by link name, then by name, and you can pick another. Apply here saves a version of this layout first, so History → Restore undoes it. Which layout is the default and its place in the list stay as they are here. Settings that cannot be carried (a template or layout this environment does not have, a name already taken, a value this instance refuses) are listed and left alone. Nothing is ever sent from here to the other environment."
    },

    { type: 'h2', id: 'layout-editor-help', text: 'Help, notes and the form map' },
    {
      type: 'ul',
      items: [
        "Help videos on a field or section: a field's Help tab, or the bottom of a section's inspector, attaches a published help video. The record page then shows a small play button beside that field's label or on that section's header, to the roles the video is visible to. The attachment belongs to the video (it appears in its Where list), so it shows for that field or section on every form of the collection.",
        'Notes for editors: pin a short note to a field (Help tab) or a section (bottom of its inspector), such as "Finance asked for this in Q3". A sticky-note marker shows on the canvas with the note, its author and date. Notes save, undo and version like any other layout change, and record pages never receive them.',
        "Form map (Tools → Form map): a clean printable map of the form: its steps or tabs, sections and fields in order, each field's width, required and read-only marks, and the rules that hide or lock things, in plain words. Print / Save as PDF prints it on a light page whatever the app theme.",
        'Why can\'t I edit this? On a record, pointing at a locked field names the exact rule behind it: the role or pipeline step a lock rule lists, the section locked for the role and the form it is on, or the role\'s field permissions. Admins also see a "N fields hidden by rules" note above the form that lists each hidden field and the rule that hides it (step rules, sections hidden from roles, fields turned off on the form).'
      ]
    },

    { type: 'h2', id: 'layout-editor-follow', text: 'Owner, watching and sharing a form' },
    {
      type: 'ul',
      items: [
        'Watch: ⋯ → Watch this form in the editor top bar. While it is on you get a notification (your Profile → Notification rules decide the channels, category Watch) whenever someone saves a change to the form or restores one of its versions. It says who saved, what changed in counts (for example "2 fields moved, 1 section added") and the version note, and opens the editor with History showing. You never hear about your own saves. A watch is listed with your other notification subscriptions, where you can also remove it.',
        'Owner: Share → Owner names the business owner of a form. The overview shows "Owner: …" under the form. The owner hears about every saved change even without watching, and is told first; change requests about the form go to the owner first too.',
        "Review reminder: Share → Review reminder sets how long a form may stay unchanged before its owner is asked to review it: 3, 6 or 12 months, never, or the default (6 months). The reminder arrives on a weekday morning (category Watch) with the form's health score and its last 30 days of use (visits, people, saves, new records left unfinished), and comes again every that many months while the form stays unchanged. Any saved change starts the count over.",
        'Preview link: Share → Preview link makes a read-only link that lasts 7, 14, 30 or 90 days, for people who are not administrators. It shows the last saved version of the form, with only the fields you may read, and never shows record data. Anyone with the link can leave a comment on a field or on the whole form; comments appear under Share → Comments from previews (the count shows on the Share button), where Select this field finds the field on the canvas and Resolve removes the comment. Turn off ends a link for everyone.'
      ]
    },

    { type: 'h2', id: 'layout-editor-whats-new', text: "What's new on this form" },
    {
      type: 'p',
      text: 'The first time someone opens a record form after it changed, a short note at the top of the form lists what is new, what moved to another section and what is no longer on the form, with who changed it and when. It only names fields that person may read. Dismissing it hides it for that person until the next change; the person who saved the change never sees it, and nothing shows the very first time someone opens a form.'
    },

    { type: 'h2', id: 'layout-editor-flows', text: 'React to form changes in flows and webhooks' },
    {
      type: 'p',
      text: 'Every saved change fires the flow trigger Form Layout Changed (`layout.updated`), so a flow can, for example, post the change to a Teams channel. Webhooks receive it when they name the source Form layouts (saved changes): the delivery is an update event whose data carries `event: "layout.updated"`.'
    },
    {
      type: 'pre',
      code: `// layout.updated payload (flow trigger data; webhook body data)
{
  "layout_id": 12, "layout_name": "Purchase order", "collection": "orders",
  "op_summary": "2 fields moved, 1 section added", "op_count": 3,
  "note": "Group the dates",            // the version note, or null
  "user_id": "…", "user_name": "Ada Lovelace",
  "history_url": "https://…/data-model/orders?tab=groups&layout=12&history=1"
}`
    },

    { type: 'h2', id: 'layout-editor-warning', text: 'Instances whose layouts are replaced' },
    {
      type: 'p',
      text: 'Layout configuration travels one way: development → staging every night (promote:config copies the layout, section and placement tables), staging → production at go-live. An edit made on staging is therefore gone the next morning. Set `LAYOUT_EDIT_WARNING` on such an instance and every layout editing surface — the overview, the editor and record-page Edit form — shows it as an always-visible banner. Unset = no banner. The editor still works either way.'
    },
    {
      type: 'pre',
      code: `# staging .env
LAYOUT_EDIT_WARNING=Layouts here are replaced every night from development. Make lasting changes on development.`
    },

    { type: 'h2', id: 'layout-editor-api', text: 'API' },
    {
      type: 'p',
      text: 'Layout writes are admin-only. The older endpoints (PATCH a layout, PUT all placements, the field-groups routes) keep working for scripts; the editor uses the bundle + ops pair.'
    },
    {
      type: 'pre',
      code: `# Which form a record gets, checks and health (administrators)
GET  /api/collection-layouts/overview?collection=orders
     → { data: { rows: [...], warning: string | null } }   // sectioned, in /active order
GET  /api/collection-layouts/explain?collection=orders&item=42[&role_id=<uuid>][&slug=x]
     → { data: { layout_id, reason, checked: [{ layout_id, matched, why }] } }
GET  /api/collection-layouts/lint-context?collection=orders
     → { data: { fields, roles, requirements } }   // what the Problems panel reads
GET  /api/collection-layouts/lint-style
     → { data: { off: [rule], max_label_length: number | null, jargon: [{ term, say }], allow_words } }
PATCH /api/collection-layouts/lint-style  { off?, max_label_length?, jargon?, allow_words? }
     // label house style, per instance; style rules: label-sentence-case, label-too-long,
     // label-jargon, help-repeats-label, label-duplicate (400 names every bad field)
GET  /api/collection-layouts/:id/file[?download=1]
     → { data: { filename, text, rev } }   // the saved layout as YAML; download=1 answers the file
POST /api/collection-layouts/:id/file/parse  { text }
     → { data: { target: { layout, groups, placements }, warnings, source } }
     // read only; 400 { error, problems: [...] } for a file that cannot be used.
     // The editor plans ops from its draft to target and saves them through :id/ops
GET  /api/collection-layouts/health?collection=orders
     → { data: { rows: [{ layout_id, score, costs, counts, unreachable_fields }] } }
GET  /api/collection-layouts/coverage?collection=orders[&fresh=1]
     → { data: { sampled, limit, no_form, rule_error, rows: [{ layout_id, records, rule_matches }] } }
GET  /api/collection-layouts/field-access?collection=orders
     → { data: { roles: [{ role: { id, name, admin_access }, can_read, can_update,
                           hidden_fields, readonly_fields }] } }   // every role's field permissions
GET  /api/collection-layouts/:id/dependencies
     → { layout, groups, nodes, extensions }   // what relies on the layout
GET  /api/collection-layouts/:id/lint
     → { data: { layout, score, costs, counts, findings: [{ id, rule, severity, where, target,
                 message, fix? }] } }   // the Problems panel's checks on the SAVED form (MCP lint_layout)

# Form state and form image (anyone signed in, as themselves; role: administrators only)
POST /api/collection-layouts/form-state  { collection, item?, layout_id?, values?, role?, viewport? }
     → { data: { layout, as, can_update, derived, groups, fields: [{ field, label, section, visible,
                 required, locked, missing?, hidden_by?, locked_by?, why? }], summary } }
     // the form the record opens with (record rules read the values too), and what it
     // shows, requires and locks; derived = what its field rules would fill in (MCP form_state)
POST /api/collection-layouts/render-form  { …same, theme?: 'light'|'dark', show_hidden? }
     → { data: { mime: 'image/png', base64, bytes, width, layout, as, summary } }
     // a PNG of that form; values only where the caller (and the role) may read them.
     // Chromium runs locally or on the render server (RENDER_URL); 503 RENDER_UNAVAILABLE otherwise

# Create, read and change a layout (administrators)
POST /api/collection-layouts  { collection, name, layout_type?, slug?, seed_fields?: true | string[],
                                template_id?, field_map? }
     // seed_fields: one section "Main" holding every visible field ("Create first form"),
     // or exactly the named fields in that order; template_id: a saved form template
     // (field_map renames its fields, { source: target | null })
GET  /api/collection-layouts/:id/bundle
     → { layout, groups, placements, rev }
POST /api/collection-layouts/:id/ops  { ops: LayoutOp[], base_rev, note?, reason?, ticket? }
     → the new bundle (applied all or nothing, at most 5000 ops)
     409 { error: 'stale', bundle }       // someone saved since base_rev
     400 { error, op_index }              // an op was refused (also a rename onto a taken name)
     400 { error, code: 'CHANGE_NOTE_REQUIRED' }   // the layout's change_note asks for a reason (+ ticket)
POST /api/field-config/:collection/project  { assignments: [...] }
     // the field rows GET /field-config would return if these placements were saved
     // (read-only: the canvas renders unsaved drafts through it; flushes no cache, pushes nothing)
Socket (live operations topic): ops:join { topic: 'layout:<id>' }
     ops:signal { topic, kind: 'select', state: 'start' | 'stop', target: '<design target key>' }
     ← ops:changed { topic, viewers: [{ id, name, selected? }] }   // who has the layout open

# History and scheduled changes (administrators)
GET   /api/collection-layouts/:id/versions/:versionId/bundle   → { data: { bundle, version } }
PATCH /api/collection-layouts/:id/versions/:versionId  { name | null }   // named: kept beyond the 30
POST  /api/collection-layouts/:id/versions/name  { name }   // name the layout as saved now
GET   /api/collection-layouts/:id/section-changes
      → { data: { [section key]: { by, by_id, at } } }   // who last changed each section
GET   /api/collection-layouts/schedules?collection=orders[&layout_id=5]
      → { data: [{ id, layout_id, run_at, status, op_count, created_by_name, note, error }] }
POST  /api/collection-layouts/:id/schedules  { ops, base_rev, run_at, note? }
PATCH /api/collection-layouts/schedules/:sid  { run_at }   // pending only
DELETE /api/collection-layouts/schedules/:sid              // cancel (or dismiss a failed one)

# Test records and the new-record walkthrough (administrators; read only)
POST /api/collection-layouts/:id/test-records
     { records: [{ item, role_id? }], draft?: { record_conditions, conditions, is_active, sort, layout_type }, fields?: [...] }
     → { data: { results: [{ item, role_id, found, role, saved: { layout_id, name, why }, draft: {...},
                             values: { <field>: value }, access }] } }   // at most 10 records
POST /api/collection-layouts/:id/walkthrough-access  { role_id?, draft? }
     → { data: { role, role_may_open, can_create, create_fields, hidden_fields,
                 new_record_form: { layout_id, name, why }, column_defaults } }

# Inspector reads (administrators; read only)
GET  /api/layout-inspect/:collection/columns
     → { data: { <column>: { type, max_length, precision, scale, nullable } } }
GET  /api/layout-inspect/:collection/value-lengths?field=code
     → { data: { field, sampled, filled, p50, p95, max, capped } }   // newest 5,000 rows by id
GET  /api/layout-inspect/:collection/form-fields
     → { data: [{ layout_id, name, layout_type, fields: [...] }] }
GET  /api/layout-inspect/:collection/orphans
     → { data: [{ layout_id, name, layout_type, placements: [{ field, group_key, reason }] }] }
     // reason: column_dropped | widget_deleted | grid_missing | section_missing
GET  /api/layout-inspect/:collection/translations
     → { data: { base, locales, groups_supported, layouts: [{ layout_id, name, missing, total }] } }
POST /api/layout-inspect/picker-preview
     { collection: <target>, steps: [{ key, label, filter }], fields?, sort? }
     → { data: { total, steps: [{ key, label, count, applies }], excluded, offered,
                 picker_filter, with_picker_filter, rows } }
GET  /api/widgets-internal/:id/placements
     → { data: [{ layout_id, name, collection }] }   // every layout placing the widget

# Every form at once (administrators)
GET  /api/collection-layouts/bulk/fields?collection=orders
     → { data: [{ field, forms }] }   // every field placed on a form, with how many forms hold it
POST /api/collection-layouts/bulk/preview  { collection, action, labels?, layout_ids? }
     → { data: { label, forms: [{ layout_id, name, rev, status: 'change'|'same'|'skip',
                                  reason, changes, notes }], values } }
     // action: { kind: 'retire', field }
     //       | { kind: 'change', change: { type: 'place_after'|'place_before', field, anchor }
     //                                 | { type: 'set_width', field, width: 12|6|4|3 }
     //                                 | { type: 'set_flag', field, flag: 'required'|'readonly'|'hidden', on }
     //                                 | { type: 'remove', field } }
     //       | { kind: 'macro', name, steps }
     // values (retire only): { populated, total, note } — records that still hold a value
POST /api/collection-layouts/bulk/apply  { …same, revs: { [layout_id]: rev } }
     → { data: { label, forms: [{ layout_id, status: 'applied'|'same'|'skipped'|'failed',
                                  reason, version_id, rev }] } }
     // a form whose rev moved since the preview is skipped
POST /api/collection-layouts/bulk/undo  { collection, items: [{ layout_id, version_id, rev }] }
     // restores each form unless it changed since the bulk change
GET  /api/collection-layouts/macros              // your own macros
POST /api/collection-layouts/macros  { id?, name, collection, steps, source_layout_id? }
POST /api/collection-layouts/macros/:id/delete

# Merging two forms + the change log (administrators)
POST /api/collection-layouts/merge/preview  { collection, keep_id, fold_id }
     → { data: { keep: { id, name, rev }, fold: { id, name, rev }, changes, assignment, retire, notes,
                 counts, references, needs_note,
                 records: { sampled_newest, names, views: [{ label, plain, kept, carried, lost, gained }] } } }
POST /api/collection-layouts/merge/apply  { collection, keep_id, fold_id, revs: { keep, fold }, reason?, ticket? }
     → { data: { keep: { layout_id, version_id, rev }, fold: { layout_id, version_id, rev } } }
     // 409 when either form changed since the preview; the folded form is put back if the kept one fails
POST /api/collection-layouts/merge/undo  { collection, keep: { layout_id, version_id, rev }, fold: { … } }
GET  /api/collection-layouts/change-log?from=YYYY-MM-DD&to=YYYY-MM-DD&collection=&format=csv
     → { data: { rows: [{ at, collection, layout_id, layout, version, who, who_email, note, summary, … }], truncated } }
     // format=csv downloads the same rows; at most 366 days and 5,000 changes

# Across forms (administrators)
GET  /api/collection-layouts/crossform?collection=
     → { data: { thumbs: { <layout id>: { blocks, more } }, labels: [{ field, field_label, variants }],
                 duplicates: [{ a, b, similarity, identical, only_a, only_b, differing, parent_id, can_link }] } }
GET  /api/collection-layouts/field-search?q=&collection=   // q at least 2 characters
     → { data: { fields: [{ collection, field, label, placements: [{ layout_id, layout_name, layout_type,
                 section, width, visible, label, label_hidden, inherited_from }] }], truncated } }

# Reuse: templates, the section library, copying sections (administrators)
GET    /api/collection-layouts/templates?kind=form|section   → { data: [{ id, kind, name, fields, ... }] }
POST   /api/collection-layouts/templates  { kind, name, description?, layout_id, group_key?, bundle? }
PATCH  /api/collection-layouts/templates/:id  { name?, description? }
DELETE /api/collection-layouts/templates/:id
POST   /api/collection-layouts/blocks/plan  { source: { template_id } | { layout_id, group_key },
                                              target_collection, target_bundle, field_map?, index? }
       → { ops, already, unmapped, dropped }   // read only; the editor applies the ops
POST   /api/collection-layouts/:id/copy-section  { source_layout_id, group_key, field_map? }
       → { bundle, group_key, already, unmapped, dropped }   // applied through :id's ops

# Linked sections (administrators)
POST   /api/collection-layouts/blocks/plan  { source: { template_id }, …, linked: true }
       → { linked_key, ops, … }                 // the dropped section's root key, unique to this placement
GET    /api/collection-layouts/:id/section-links
       → { data: [{ id, template_id, template_name, group_key, field_map, confirmed, in_sync, linked_forms }] }
POST   /api/collection-layouts/:id/section-links  { template_id, group_key, field_map? }   // after the drop
DELETE /api/collection-layouts/:id/section-links/:group_key        // Unlink: the copy stays
POST   /api/collection-layouts/:id/section-links/:group_key/plan  { bundle? }
       → { ops, in_sync, already, unmapped, dropped }   // read only: back to the library version
PUT    /api/collection-layouts/templates/:id/content  { layout_id, group_key }
       → { data: { updated: [{ layout_id, name }], unchanged, skipped: [{ layout_id, name, reason }] } }
       // publishes the SAVED copy on layout_id, then updates every other linked form through its own ops

# Usage
POST /api/layout-usage/beacon  { events: [{ layout_id, collection, item, open, saved, abandoned_step, steps }] }
     → 204   // signed in; at most 20 events a call, 60 a minute per person; events for a form
             // your role cannot open, or a record you cannot read, are dropped
GET  /api/layout-usage/:layoutId/today            → { data: { ready, day, opens, people, records } }   (admin)
GET  /api/layout-usage/:layoutId/friction?days=30 → { data: { opens, saves, abandons, steps, changed_after_save } }   (admin)
GET  /api/layout-usage/co-changes/:collection     → { data: { revisions, fields, pairs: [{ a, b, together, jaccard }] } }   (admin)
GET  /api/layout-usage/:layoutId/refusals?days=30 → { data: { saves, refused, attempts, fields: [{ field, required, invalid, refusals, rate }] } }   (admin)
     // beacon events may also carry sections: { shown: [group key], opened: [group key] }, save_ms
     // and refused: { tries, fields: { <field>: { required, invalid } } };
     // friction answers sections: [{ key, shown, opened }]

# A/B test (administrators)
GET    /api/collection-layouts/:id/ab-test           → { data: { control, variant, role, started_at, started_by, side } | null }
GET    /api/collection-layouts/:id/ab-test/results   → { data: { since, a: {...}, b: {...} } }   // per half
POST   /api/collection-layouts/:id/ab-test  { variant_id, role_id }   // start, on the original
DELETE /api/collection-layouts/:id/ab-test?keep=control|variant      // end
GET    /api/collection-layouts/explain?collection=&item=&user_id=   // user_id: that person's half

# Owner, watching and preview links
GET  /api/layout-collab/:id                        // administrators
     → { data: { owner: { id, name } | null, watching, watchers: [{ id, name }], review } }
PUT  /api/layout-collab/:id/watch  { on }          // administrators: watch or stop watching
PUT  /api/layout-collab/:id/review { months }      // administrators: 0-36, 0 = never, null = default (6)
PUT  /api/layout-collab/:id/owner  { user_id }     // administrators: null clears the owner;
                                                   // the owner must be active and able to read the form's records
GET  /api/layout-collab/owners                     // administrators → { data: { <layout id>: { id, name } } }
GET  /api/layout-collab/:id/whats-new              // anyone who may read the collection
     → { data: { rev, lines: string[] | null, mark, changed_at?, changed_by? } }
POST /api/layout-collab/:id/whats-new/seen  { rev } // dismiss (or remember a first open)
GET|POST /api/layout-collab/:id/preview-links  { days }   // administrators; 201 { data: { token, path, expires_at, … } }
DELETE   /api/layout-collab/preview-links/:linkId         // administrators: turn a link off
GET      /api/layout-collab/:id/preview-comments          // administrators
DELETE   /api/layout-collab/:id/preview-comments/:commentId
GET  /api/form-preview/:token                      // public page (expiring token)
POST /api/form-preview/:token/comments  { field, name, text }   // public; 20 per 10 minutes per address
// Preview links are made, listed and revoked only here: /api/share-links refuses them.
// The page sends a strict Content-Security-Policy (one inline script, by nonce).

# Other environments and suggestions from people
GET  /api/collection-layouts/promote/sources       (admin) → other environments' APIs
GET  /api/collection-layouts/:id/export            (admin) → layout file
POST /api/collection-layouts/:id/promote/preview   (admin) { component_id | file, remote_layout_id? }
POST /api/collection-layouts/:id/promote/apply     (admin) { …same, base_rev }   409 = changed since
POST /api/layout-change-requests                   { collection, item, layout_id?, field?, message }
GET  /api/layout-change-requests?collection=&status=   (admin)
POST /api/layout-change-requests/:id/resolve       (admin) { decision: 'accept' | 'decline', note? }

# On the record page (as the viewer)
GET  /api/help-videos/for-form?collection=   → { data: { fields: { <field>: [video] }, sections: { <group key>: [video] } } }
GET  /api/collection-layouts/why?collection=&item=
     → { data: { layout: { id, name, why }, role, record_lock, locks: { <field>: { kind, text } }, hidden? } }
     // 404 when they cannot read the record; \`hidden\` for administrators only
POST /api/ai/field-fill  { collection, layout_id, field, item_id?, values? }   // record editors
     → { data: { value, missing } }   // the prompt is read from the layout, never sent
     403 when the field has no AI fill on that form, the role may not open the form,
         or the person may not change the record / field (a form with record rules has
         no AI fill before the record is saved); 429 past 30 fills in 5 minutes (all servers)
     Record pages never receive the prompt: placements carry ai_generate { enabled,
     has_prompt, tokens } for anyone who is not an administrator

# AI for layouts — administrators. Proposals only: nothing here writes a layout.
# Tools that need the model answer 503 when AI is not set up; rule-based checks answer without it.
POST /api/ai-design/layouts/:id/check-changes  { before?, after }
     → { data: { status: 'skipped', reason, changes } | { status: 'checked', changes,
                 warnings: [{ message, field, field_label, section, section_label, roles }], dropped } }
POST /api/ai-design/layouts/:id/entry-order  { bundle? }   // the draft
     → { data: { change_sets: [{ title, steps, ops, group_key, why }], dropped, checked } }
POST /api/ai-design/layouts/:id/sensitive  { bundle? }
     → { data: { findings: [{ field, class, seen_by, broad, suggest, section, change_set }], note } }
POST /api/ai-design/layouts/:id/persona-test  { role_id, goal? }
     → { data: { role, walkthrough, summary, steps, findings, dropped, ai_configured } }
POST /api/ai-design/layouts/:id/visual-critique  { sections, canvas, image? }
     → { data: { summary, comments, dropped, used_image, image_skipped, ai_configured } }
GET  /api/ai-design/layouts/:id/autofill-corrections?days=90
     → { data: { days, documents, fields: [{ field, proposed, corrected, kept, share, suggest }] } }

POST /api/ai-design/layouts/compose  { collection, text }
POST /api/ai-design/layouts/compose/file  multipart: collection, mode (picture | sop), note?, file
     → { data: { form: { name, layout: 'steps' | 'sections', groups: [{ label, fields, source }],
                         locks, requirements, candidates, dropped, explanation },
                 read_as?, states? } }    // the editor turns it into ops
POST /api/ai-design/layouts/:id/slim  { role_id }
     → { data: { role, parent, days, revisions, people, plan: { keep, drop, hide_groups } | null } }
POST /api/ai-design/layouts/:id/sections-by-meaning  { groups: [{ key, label, fields }], fields }
     → { data: { suggestions: [{ field, group_key, reason }], dropped } }

POST /api/ai-design/layouts/:id/rule  { text, target?: { kind: 'step', group } | { kind: 'lock', field } }
     → { data: { proposal, ops, sentence, replaces, dropped, notes,
                 test: { checked, matched, current, roles } } }   // newest 500 records
POST /api/ai-design/layouts/:id/cascade  { field, text }
     → { data: { related, cascade_filters, option_filter, sentences, dropped } }
POST /api/ai-design/layouts/:id/field-rule  { text, field? }
     → { data: { rule, sentence, dry_run: [{ id, label, before_label, after_label, new_record_label }] } }
     // save with POST /api/field-rules { ...rule }
POST /api/ai-design/layouts/:id/validation  { field, ai?: false }
     → { data: { checked, empty, capped, current, suggestions: [{ rule, sentence, source, fails }] } }
     // newest 5,000 values; the AI sees value shapes (masks, lengths, ranges), never values

GET  /api/ai-design/layouts/:id/text/locales
POST /api/ai-design/layouts/:id/text/:tool   // tool: glossary | intros | placeholders | choices | reading | translate ({ locale })
     // translations are stored on the placement as overrides.i18n[locale] = { label, help, draft: true }
POST /api/ai-design/layouts/:id/text/choices/field  { field, choices: [{ value, text }] }
     // the one write here: relabels the field's own choices (every form), logged with the old ones

GET  /api/ai-design/layouts/:id/describe              // the form in plain terms
GET  /api/ai-design/layouts/which-form?collection=orders&item=284212&role=Finance
GET  /api/ai-design/layouts/explain-field?collection=orders&field=zone&role=Finance&item=284212
     → { data: { verdict: 'shown' | 'shown read-only' | 'hidden' | 'not on the form' | 'cannot open the record',
                 reasons: [...], layout: { id, name } } }
POST /api/ai-design/layouts/:id/ask { question, history?, draft? }  → { data: { answer, cites } }
POST /api/ai-design/layouts/find-setting { question, candidates: [{ key, label, where }] }
POST /api/ai-design/layouts/explain-diff { a: { layout_id, version? }, b: { layout_id, version? }, ai? }
     → { data: { sentences, notes, summary, points } }   // version: id | 'newest'; none = now
POST /api/ai-design/layouts/:id/proposals { ops, note }   // store a proposal (201), never applied
     400 { error, dropped, op_index }                     // unknown names are dropped and listed
GET  /api/ai-design/layouts/:id/proposals[?status=all]
POST /api/ai-design/layouts/:id/proposals/:pid/resolve { outcome: 'applied' | 'rejected' }`
    },
    {
      type: 'table',
      head: ['Op', 'Shape'],
      rows: [
        ['place', '`{ op, field, group_key, index, patch? }` — add a placement'],
        ['move', '`{ op, from: { field, group_key }, to_group_key, index }`'],
        ['update_placement', '`{ op, at: { field, group_key }, patch }`'],
        ['remove', '`{ op, at: { field, group_key } }`'],
        [
          'group_create',
          '`{ op, key, label, group_type, parent_key, index, patch? }` — section, tab or step'
        ],
        [
          'group_update',
          '`{ op, key, patch }` — a group holding fields cannot become a container or a text block'
        ],
        ['group_move', '`{ op, key, parent_key, index }` — also moves slot cards on the page'],
        ['group_remove', "`{ op, key, placements: 'ungroup' | 'delete' }`"],
        ['layout_update', '`{ op, patch }` — any setting PATCH /collection-layouts/:id accepts']
      ]
    },
    {
      type: 'note',
      text: "Placements are keyed by (field, group_key), matching the database's unique (layout_id, field, group_key): a field placed twice keeps both placements through every op and save path. After each op `sort` is renumbered per container, and the record page's top level (sections, the Ungrouped zone and slot cards) shares one order. `GET /collection-layouts/active` now also returns each placement's `col_span`, so slot cards keep their width on records."
    }
  ]
}

export const layoutPersonalDefaults: DocSection = {
  id: 'layout-personal-defaults',
  label: 'Personal defaults',
  content: [
    { type: 'h1', id: 'layout-personal-defaults', text: 'Personal defaults' },
    {
      type: 'p',
      text: 'A personal default is a starting value a person saves for a field, so every new record of that collection opens with it already filled in. Each person keeps their own; nobody else sees or inherits them. An administrator opts a field in on the form, and each person then chooses their own values.'
    },
    { type: 'h2', id: 'layout-personal-defaults-enable', text: 'Opt a field in (layout editor)' },
    {
      type: 'p',
      text: 'Select the field on the canvas and turn on **Personal default** under Rules in the inspector. The switch is part of the placement, so it applies to that field on that form only, and it is offered for fields that hold a value (not computed fields). Only fields a person may set on create, and may read, can be saved.'
    },
    {
      type: 'p',
      text: 'Under it, **Make default on the form** (on by default) decides where people manage that default. On: the form shows Make default / Update default / Clear default beside the field. Off: they set and clear it only on their profile (My defaults); the form still fills it in on new records and shows "Your default · Undo", without Clear.'
    },
    {
      type: 'p',
      text: 'On the canvas, every field opted in carries a **Personal default** tag (a person icon), shown ahead of the plain rule tags. In Summary mode on a record, the field label carries a small person icon: grey when the field takes a personal default, accent when the value shown IS your own default; hover it for which.'
    },
    { type: 'h2', id: 'layout-personal-defaults-use', text: 'Saving and using a default' },
    {
      type: 'ul',
      items: [
        'Fill the field, then click **Make default** at the right end of its label row (on new and existing records, wherever the person can edit the field). A short confirmation lists exactly what will be stored, parents included ("Save Zone 2 · Boston · Cambridge as your defaults?"); Esc or Cancel saves nothing.',
        'When the value already is the saved default for the current parent values, the same spot reads **✓ Your default · Clear default**. When the person has changed the value it reads **Update default · Clear default**: Update replaces that saved default in place (same parent values, after a confirmation such as "Update your default for Zone 2 · Boston to Cambridge?"). With the field empty it reads **Your default · Clear default**.',
        '**Clear default** always means *forget the saved default*: the field keeps whatever it holds, and the toast offers Undo. **Undo** (only on a new record the default just filled) means *empty this field*: the saved default stays.',
        'On a **new** record the saved value is filled in automatically and the spot shows one control: **Your default · Undo · Clear default**.',
        "The control follows the field's width, not the screen's: in a narrow column (under 320px, e.g. one column of four, or a phone) Your default, Undo and Clear default fold to icons, and under 192px Make / Update default do too; every icon keeps its tooltip and spoken name. On touch screens each control's tap area is 44px tall, and the confirmation never runs off a phone screen.",
        'The field menu (the ⋯ beside the control, or right-click the field, or Shift+F10) offers the same actions in words: **Save as my default**, **Update my default** or **Clear my default**, matching what the control shows. It is the keyboard way in: Make default, Update default and Clear default are for pointer and touch and are not tab stops (Undo on a just-filled field is).',
        'If the person changes a parent field (for example the zone), children that still hold a default are re-picked for the new context. Anything the person typed or picked themselves is never touched.',
        'A default is saved together with the parent values it was chosen under (its context), so one person can keep a different default per zone. Up to 20 contexts per field.'
      ]
    },
    {
      type: 'note',
      text: 'Precedence on a new record: a restored draft, then an explicit prefill (a link or template that supplies the value), then the personal default, then the layout and rule defaults. A personal default only ever fills an empty field on a new record; it never overwrites an existing record, and the server never injects it.'
    },
    { type: 'h2', id: 'layout-personal-defaults-manage', text: 'My defaults and admin override' },
    {
      type: 'p',
      text: "Profile → **My defaults** lists every field some form lets the person keep a default for — the saved ones with Change and Clear, the rest as Not set with Set (a value with no parent context). It also lists everything a person has saved, grouped by collection, with Change and Clear. Administrators see a similar card on a person's page (Personal defaults) that also has Add, and can set or clear values for them; each change is written to the activity log with who, for whom and which field. A set is logged with the value; a clear is logged without it. Admin routes judge every value as the target person, so an admin cannot save something that person could not."
    },
    { type: 'h2', id: 'layout-personal-defaults-api', text: 'API' },
    {
      type: 'pre',
      code: `GET    /api/field-defaults/mine[?collection=&on_layout=1]
PUT    /api/field-defaults/mine { collection, field, value, context? }
DELETE /api/field-defaults/mine/:id
GET    /api/field-defaults/mine/allowed[?any=1]
GET    /api/field-defaults/users/:userId        (admin)
PUT    /api/field-defaults/users/:userId        (admin)
DELETE /api/field-defaults/users/:userId/:id    (admin)
GET    /api/field-defaults/users/:userId/allowed (admin)`
    },
    {
      type: 'note',
      text: 'Stored in nivaro_user_field_defaults (migration 506). The value is checked on save: the person must be able to create and read the collection, set the field on create, and (for relations) read the chosen record. One-to-many and any-collection (M2A) fields are not supported. Personal data: environment promotion must skip this table.'
    }
  ]
}
