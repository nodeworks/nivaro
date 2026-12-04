/**
 * The columns an administrator may put in a people CSV (GET /api/users/export).
 *
 * One ordered registry: key (what the request names), label (the header row), group (how the
 * picker folds them), default (ticked the first time) and how the value is read. A value comes
 * from the person's own `nivaro_users` row (`cols`) or from ONE batched read per page of rows
 * for the whole group (`extra`: role names, manager/delegate names, teams, special-permission
 * switches, the sign-in log, the partner organisation) — never a read per person.
 *
 * Never a credential, secret, token, hash, avatar or preferences blob: a guard test
 * (user-export-columns.guard.test.ts) fails on a key, label or source column that looks like one.
 */

export type UserExportGroup = 'Name & contact' | 'Access' | 'Organisation' | 'Activity'

/** The groups in the order the picker shows them. */
export const USER_EXPORT_GROUPS: readonly UserExportGroup[] = [
  'Name & contact',
  'Access',
  'Organisation',
  'Activity'
]

/** A batched read one or more columns need, made once per page of people. */
export type UserExportExtra = 'roles' | 'people' | 'teams' | 'permissions' | 'signins' | 'partners'

export interface UserExportExtras {
  /** role id (lower case) → role name */
  roles: Map<string, string>
  /** user id (lower case) → name + email (managers and delegates) */
  people: Map<string, { name: string; email: string }>
  /** user id (lower case) → team names, sorted */
  teams: Map<string, string[]>
  /** user id (lower case) → special permissions switched on / off for that person */
  permissions: Map<string, { on: string[]; off: string[] }>
  /** user id (lower case) → newest real sign-in (View-as excluded) */
  signins: Map<string, Date>
  /** user id (lower case) → the partner organisation the person belongs to (partner workspaces) */
  partners: Map<string, string>
}

export type UserExportRow = Record<string, unknown>

export interface UserExportColumn {
  key: string
  label: string
  group: UserExportGroup
  default?: boolean
  /** `nivaro_users` columns the value is read from. */
  cols: readonly string[]
  extra?: UserExportExtra
  read: (row: UserExportRow, x: UserExportExtras) => unknown
}

const idKey = (v: unknown) => (v == null ? '' : String(v).toLowerCase())

const text = (v: unknown) => (v == null ? '' : String(v))

function fullName(row: UserExportRow): string {
  return [row.first_name, row.last_name]
    .map((v) => (v == null ? '' : String(v).trim()))
    .filter(Boolean)
    .join(' ')
}

/** A stored date-time as `YYYY-MM-DD HH:MM` (UTC) — a spreadsheet reads it as a date. */
export function exportDateTime(v: unknown): string {
  if (v == null || v === '') return ''
  const d = v instanceof Date ? v : new Date(typeof v === 'number' ? v : String(v))
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 16).replace('T', ' ')
}

/** bit / boolean / 'true' → Yes or No. */
export function exportYesNo(v: unknown): string {
  return v === true || v === 1 || v === '1' || v === 'true' ? 'Yes' : 'No'
}

const STATUS_LABEL: Record<string, string> = {
  active: 'Active',
  inactive: 'Inactive',
  suspended: 'Suspended'
}

const ACCOUNT_KIND_LABEL: Record<string, string> = {
  service: 'Service',
  integration: 'Integration',
  bot: 'Bot',
  placeholder: 'Placeholder'
}

const DIRECTORY_LABEL: Record<string, string> = {
  active: 'In the directory',
  disabled: 'Disabled in the directory',
  missing: 'Not in the directory'
}

/** The account type the list's "people only" filter uses: the column alone (NULL = a person). */
export function accountTypeLabel(kind: unknown): string {
  if (kind == null || kind === '') return 'Person'
  return ACCOUNT_KIND_LABEL[String(kind)] ?? String(kind)
}

export const USER_EXPORT_COLUMNS: readonly UserExportColumn[] = [
  // ── Name & contact ──────────────────────────────────────────────────────
  {
    key: 'first_name',
    label: 'First name',
    group: 'Name & contact',
    default: true,
    cols: ['first_name'],
    read: (r) => text(r.first_name)
  },
  {
    key: 'last_name',
    label: 'Last name',
    group: 'Name & contact',
    default: true,
    cols: ['last_name'],
    read: (r) => text(r.last_name)
  },
  {
    key: 'full_name',
    label: 'Full name',
    group: 'Name & contact',
    cols: ['first_name', 'last_name'],
    read: fullName
  },
  {
    key: 'email',
    label: 'Email',
    group: 'Name & contact',
    default: true,
    cols: ['email'],
    read: (r) => text(r.email)
  },
  {
    key: 'phone',
    label: 'Phone',
    group: 'Name & contact',
    cols: ['phone'],
    read: (r) => text(r.phone)
  },
  {
    key: 'preferred_language',
    label: 'Preferred language',
    group: 'Name & contact',
    cols: ['preferred_language'],
    read: (r) => text(r.preferred_language)
  },

  // ── Access ──────────────────────────────────────────────────────────────
  {
    key: 'role',
    label: 'Role',
    group: 'Access',
    default: true,
    cols: ['role'],
    extra: 'roles',
    read: (r, x) => (r.role ? (x.roles.get(idKey(r.role)) ?? '') : '')
  },
  {
    key: 'status',
    label: 'Status',
    group: 'Access',
    default: true,
    cols: ['status'],
    read: (r) => (r.status ? (STATUS_LABEL[String(r.status)] ?? String(r.status)) : 'Active')
  },
  {
    key: 'account_type',
    label: 'Account type',
    group: 'Access',
    cols: ['account_kind'],
    read: (r) => accountTypeLabel(r.account_kind)
  },
  {
    key: 'directory_status',
    label: 'Directory status',
    group: 'Access',
    cols: ['directory_status'],
    read: (r) =>
      r.directory_status
        ? (DIRECTORY_LABEL[String(r.directory_status)] ?? String(r.directory_status))
        : 'Not checked'
  },
  {
    key: 'directory_checked_at',
    label: 'Directory checked (UTC)',
    group: 'Access',
    cols: ['directory_checked_at'],
    read: (r) => exportDateTime(r.directory_checked_at)
  },
  {
    key: 'two_step',
    label: 'Two-step sign-in',
    group: 'Access',
    cols: ['totp_enabled'],
    read: (r) => exportYesNo(r.totp_enabled)
  },
  {
    key: 'permissions_on',
    label: 'Special permissions on',
    group: 'Access',
    cols: [],
    extra: 'permissions',
    read: (r, x) => (x.permissions.get(idKey(r.id))?.on ?? []).join('; ')
  },
  {
    key: 'permissions_off',
    label: 'Special permissions off',
    group: 'Access',
    cols: [],
    extra: 'permissions',
    read: (r, x) => (x.permissions.get(idKey(r.id))?.off ?? []).join('; ')
  },
  { key: 'user_id', label: 'User ID', group: 'Access', cols: ['id'], read: (r) => text(r.id) },

  // ── Organisation ────────────────────────────────────────────────────────
  {
    key: 'title',
    label: 'Job title',
    group: 'Organisation',
    cols: ['title'],
    read: (r) => text(r.title)
  },
  {
    key: 'department',
    label: 'Department',
    group: 'Organisation',
    cols: ['department'],
    read: (r) => text(r.department)
  },
  {
    key: 'company',
    label: 'Company',
    group: 'Organisation',
    cols: ['company'],
    read: (r) => text(r.company)
  },
  {
    key: 'office_location',
    label: 'Office',
    group: 'Organisation',
    cols: ['office_location'],
    read: (r) => text(r.office_location)
  },
  { key: 'city', label: 'City', group: 'Organisation', cols: ['city'], read: (r) => text(r.city) },
  {
    key: 'state',
    label: 'State / region',
    group: 'Organisation',
    cols: ['state'],
    read: (r) => text(r.state)
  },
  {
    key: 'country',
    label: 'Country',
    group: 'Organisation',
    cols: ['country'],
    read: (r) => text(r.country)
  },
  {
    key: 'employee_id',
    label: 'Employee ID',
    group: 'Organisation',
    cols: ['employee_id'],
    read: (r) => text(r.employee_id)
  },
  {
    key: 'manager',
    label: 'Manager',
    group: 'Organisation',
    cols: ['manager_id'],
    extra: 'people',
    read: (r, x) => x.people.get(idKey(r.manager_id))?.name ?? ''
  },
  {
    key: 'manager_email',
    label: 'Manager email',
    group: 'Organisation',
    cols: ['manager_id'],
    extra: 'people',
    read: (r, x) => x.people.get(idKey(r.manager_id))?.email ?? ''
  },
  {
    key: 'teams',
    label: 'Teams',
    group: 'Organisation',
    cols: [],
    extra: 'teams',
    read: (r, x) => (x.teams.get(idKey(r.id)) ?? []).join('; ')
  },
  {
    key: 'partner_organisation',
    label: 'Partner organisation',
    group: 'Organisation',
    cols: [],
    extra: 'partners',
    read: (r, x) => x.partners.get(idKey(r.id)) ?? ''
  },
  {
    key: 'delegate',
    label: 'Delegate',
    group: 'Organisation',
    cols: ['delegate_id'],
    extra: 'people',
    read: (r, x) => x.people.get(idKey(r.delegate_id))?.name ?? ''
  },
  {
    key: 'delegate_until',
    label: 'Delegate until (UTC)',
    group: 'Organisation',
    cols: ['delegate_expires_at'],
    read: (r) => exportDateTime(r.delegate_expires_at)
  },
  {
    key: 'out_of_office',
    label: 'Out of office',
    group: 'Organisation',
    cols: ['is_out_of_office'],
    read: (r) => exportYesNo(r.is_out_of_office)
  },
  {
    key: 'ooo_start',
    label: 'Out from (UTC)',
    group: 'Organisation',
    cols: ['ooo_start'],
    read: (r) => exportDateTime(r.ooo_start)
  },
  {
    key: 'ooo_end',
    label: 'Out until (UTC)',
    group: 'Organisation',
    cols: ['ooo_end'],
    read: (r) => exportDateTime(r.ooo_end)
  },

  // ── Activity ────────────────────────────────────────────────────────────
  {
    key: 'last_sign_in',
    label: 'Last sign-in (UTC)',
    group: 'Activity',
    cols: [],
    extra: 'signins',
    read: (r, x) => exportDateTime(x.signins.get(idKey(r.id)))
  },
  {
    key: 'last_active',
    label: 'Last active (UTC)',
    group: 'Activity',
    cols: ['last_access'],
    read: (r) => exportDateTime(r.last_access)
  },
  {
    key: 'created',
    label: 'Created (UTC)',
    group: 'Activity',
    cols: ['created_at'],
    read: (r) => exportDateTime(r.created_at)
  },
  {
    key: 'updated',
    label: 'Last changed (UTC)',
    group: 'Activity',
    cols: ['updated_at'],
    read: (r) => exportDateTime(r.updated_at)
  }
]

/** The column with this key, or undefined. */
export function userExportColumn(key: string): UserExportColumn | undefined {
  return USER_EXPORT_COLUMNS.find((c) => c.key === key)
}

/** What GET /api/users/export/columns answers. */
export function describeUserExportColumns(): Array<{
  key: string
  label: string
  group: UserExportGroup
  default: boolean
}> {
  return USER_EXPORT_COLUMNS.map((c) => ({
    key: c.key,
    label: c.label,
    group: c.group,
    default: c.default === true
  }))
}
