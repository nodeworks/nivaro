import type { DocSection } from '../types.js'

export const peopleExportDocs: DocSection = {
  id: 'people-export',
  label: 'People export',
  content: [
    { type: 'h1', id: 'people-export', text: 'People export' },
    {
      type: 'p',
      text: 'Administrators can download the people list as a CSV file and choose which columns go in it — any of the columns below, not only the ones the list shows — and in what order. On the Users page, click **Export** in the page header. The file follows the list as it is now: the same search, status and directory filters, and the same sort (name order when the list has none), minus non-person accounts unless you switch that off (see below).'
    },
    {
      type: 'ul',
      items: [
        'Tick columns in their groups (Name & contact, Access, Organisation, Activity). **Defaults** puts back First name, Last name, Email, Role and Status; **Select all** and **Clear** work on every column, **All** / **None** on one group.',
        'The **In the file, in this order** list is the column order of the file. Move a column with the up and down arrows, or remove it with ×. A newly ticked column goes to the end.',
        '**Leave out service, integration and bot accounts** is on by default, so the file leaves out every account that is not a person (placeholders included, `people=1`) even when the list shows them; turn it off to export them too. **Include suspended people** adds suspended accounts; the Users page starts with it on because its list shows them. In the Redacted / hidden view neither switch is offered: the file holds every hidden account the list shows.',
        'Your last column choice is remembered in this browser.',
        'Every export is logged in the activity log as `users-export`, with the columns, the number of people and the filters.'
      ]
    },
    { type: 'h2', id: 'people-export-columns', text: 'Columns' },
    {
      type: 'table',
      head: ['Group', 'Columns'],
      rows: [
        ['Name & contact', 'First name, Last name, Full name, Email, Phone, Preferred language'],
        [
          'Access',
          'Role, Status, Account type (Person / Service / Integration / Bot / Placeholder), Directory status, Directory checked, Two-step sign-in, Special permissions on, Special permissions off (switched for that person, not from their role; expired ones are left out), User ID'
        ],
        [
          'Organisation',
          'Job title, Department, Company, Office, City, State / region, Country, Employee ID, Manager, Manager email, Teams, Delegate, Delegate until, Out of office, Out from, Out until'
        ],
        [
          'Activity',
          'Last sign-in (from the sign-in log; View-as sessions do not count), Last active, Created, Last changed'
        ]
      ]
    },
    {
      type: 'note',
      text: "Dates are UTC, written `YYYY-MM-DD HH:MM` so spreadsheets read them as dates. Lists (teams, permissions) are separated by `; `. A value that starts with `=`, `+`, `-`, `@` or a tab gets a leading `'` so a spreadsheet shows it as text instead of running it as a formula. No password, token, two-step secret or sign-in identity is ever a column."
    },
    { type: 'h2', id: 'people-export-api', text: 'API' },
    {
      type: 'table',
      head: ['Route', 'Answer'],
      rows: [
        [
          '`GET /api/users/export/columns`',
          '`{ data: [{ key, label, group, default }] }` — every column, in order (administrators)'
        ],
        [
          '`GET /api/users/export?columns=email,first_name,…`',
          'The CSV (`text/csv; charset=utf-8`, UTF-8 BOM, CRLF lines, header row of labels, columns in the order named), `Content-Disposition: attachment; filename="people-YYYY-MM-DD.csv"`, headers `X-Export-Rows` and `X-Export-Truncated` (administrators)'
        ]
      ]
    },
    {
      type: 'p',
      text: 'The export takes the list’s own parameters: `search`, `filter[field][_eq|_neq|_in|_nin]=` or `filter=<JSON>`, `include_suspended=true`, `hidden=only`, `people=1` and `sort`. An unknown column answers 400 `UNKNOWN_EXPORT_COLUMN` naming it, no columns 400 `NO_EXPORT_COLUMNS`, a filter the list cannot apply 400 `INVALID_FILTER`. Every matching person is read (1,000 at a time), up to the instance’s export file row limit.'
    },
    {
      type: 'pre',

      code: 'curl -H "Authorization: Bearer $TOKEN" \\\n  "https://nivaro.example.com/api/users/export?columns=last_name,first_name,email,role,manager&people=1&filter%5Bstatus%5D%5B_eq%5D=active" \\\n  -o people.csv'
    },
    {
      type: 'p',
      text: 'Other apps embed the same picker with `PeopleExportButton` from `@nivaro/react` (props `search`, `filter`, `includeSuspended`, `hidden`, `peopleOnly`, `sort`, `className`); it downloads through the host’s Nivaro client.'
    }
  ]
}
