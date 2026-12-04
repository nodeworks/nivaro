/**
 * People CSV (GET /api/users/export): the rows the Users list shows for the same filters, the
 * columns the administrator picked, in the order they picked them.
 *
 * Rows come through `applyUsersListFilters` (services/users.ts) — the list's own WHERE, never a
 * copy — read 1,000 at a time in a stable order. Each page makes one read per extra the picked
 * columns need (role names, manager/delegate names, teams, special-permission switches, the
 * sign-in log, the partner organisation), on every database engine (id lists through whereInList).
 */
import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { orderByNullsLikeMssql } from '../db/sql-dialect.js'
import { csvFormulaSafe } from '../lib/csv-formula.js'
import { chunkArray, whereInList } from './db-batch.js'
import {
  USER_EXPORT_COLUMNS,
  type UserExportColumn,
  type UserExportExtra,
  type UserExportExtras,
  type UserExportRow,
  userExportColumn
} from './user-export-columns.js'
import { applyUsersListFilters, isSortableUserCol, type UsersListFilters } from './users.js'

/** A request the export cannot serve (400). */
export class UserExportError extends Error {
  readonly statusCode = 400
  constructor(
    message: string,
    readonly code: 'UNKNOWN_EXPORT_COLUMN' | 'NO_EXPORT_COLUMNS'
  ) {
    super(message)
  }
}

/** Rows read per page. */
export const USER_EXPORT_PAGE = 1000

/** Picked keys from `columns=a,b,c`, validated, in the order asked; a repeat counts once. */
export function parseExportColumns(raw: unknown): UserExportColumn[] {
  const list = (Array.isArray(raw) ? raw.join(',') : String(raw ?? ''))
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
  if (list.length === 0)
    throw new UserExportError('Pick at least one column to export', 'NO_EXPORT_COLUMNS')
  const out: UserExportColumn[] = []
  const seen = new Set<string>()
  for (const key of list) {
    const col = userExportColumn(key)
    if (!col)
      throw new UserExportError(
        `There is no people column called "${key.slice(0, 64)}"`,
        'UNKNOWN_EXPORT_COLUMN'
      )
    if (seen.has(key)) continue
    seen.add(key)
    out.push(col)
  }
  return out
}

/** One CSV cell: formula-guarded (lib/csv-formula.ts), quoted only when it has to be (RFC 4180). */
export function exportCsvCell(value: unknown): string {
  const s = csvFormulaSafe(value)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** A CSV line ending in CRLF. */
export function exportCsvLine(cells: unknown[]): string {
  return `${cells.map(exportCsvCell).join(',')}\r\n`
}

/** `people-2026-12-02.csv` */
export function userExportFileName(now = new Date()): string {
  return `people-${now.toISOString().slice(0, 10)}.csv`
}

const lower = (v: unknown) => String(v).toLowerCase()

function emptyExtras(): UserExportExtras {
  return {
    roles: new Map(),
    people: new Map(),
    teams: new Map(),
    permissions: new Map(),
    signins: new Map(),
    partners: new Map()
  }
}

/** Run `fn` over `ids` in chunks of 500 (well under any engine's parameter cap). */
async function eachChunk(ids: string[], fn: (chunk: string[]) => Promise<void>) {
  for (const chunk of chunkArray(ids, 500)) await fn(chunk)
}

async function loadRoles(x: UserExportExtras) {
  const rows = (await db('nivaro_roles').select('id', 'name')) as Array<{
    id: unknown
    name: unknown
  }>
  for (const r of rows) x.roles.set(lower(r.id), String(r.name ?? ''))
}

async function loadPeople(rows: UserExportRow[], x: UserExportExtras) {
  const ids = [
    ...new Set(
      rows
        .flatMap((r) => [r.manager_id, r.delegate_id])
        .filter((v) => v != null && v !== '')
        .map(lower)
    )
  ].filter((id) => !x.people.has(id))
  await eachChunk(ids, async (chunk) => {
    const found = (await whereInList(
      db('nivaro_users').select('id', 'first_name', 'last_name', 'email'),
      'id',
      chunk
    )) as Array<Record<string, unknown>>
    for (const p of found) {
      const name = [p.first_name, p.last_name]
        .map((v) => (v == null ? '' : String(v).trim()))
        .filter(Boolean)
        .join(' ')
      x.people.set(lower(p.id), {
        name: name || String(p.email ?? ''),
        email: String(p.email ?? '')
      })
    }
  })
}

async function loadTeams(ids: string[], x: UserExportExtras) {
  await eachChunk(ids, async (chunk) => {
    const found = (await whereInList(
      db('nivaro_user_group_members as m')
        .join('nivaro_user_groups as g', 'm.group_id', 'g.id')
        .select('m.user as user', 'g.name as name'),
      'm.user',
      chunk
    )) as Array<{ user: unknown; name: unknown }>
    for (const t of found) {
      const key = lower(t.user)
      const list = x.teams.get(key) ?? []
      list.push(String(t.name ?? ''))
      x.teams.set(key, list)
    }
  })
  for (const list of x.teams.values()) list.sort((a, b) => a.localeCompare(b))
}

/** Person-level switches only (a role's grants are the role's, not the person's). */
async function loadPermissions(ids: string[], x: UserExportExtras) {
  const now = Date.now()
  const labels = new Map<string, string>()
  const catalog = (await db('nivaro_permissions').select('key', 'label')) as Array<{
    key: unknown
    label: unknown
  }>
  for (const p of catalog) labels.set(String(p.key), String(p.label ?? p.key))
  await eachChunk(ids, async (chunk) => {
    const found = (await whereInList(
      db('nivaro_permission_grants')
        .where('subject_kind', 'user')
        .select('subject_id', 'permission_key', 'effect', 'expires_at'),
      'subject_id',
      chunk
    )) as Array<Record<string, unknown>>
    for (const g of found) {
      const ends = g.expires_at == null ? null : new Date(g.expires_at as string).getTime()
      if (ends != null && !Number.isNaN(ends) && ends <= now) continue
      const key = lower(g.subject_id)
      const entry = x.permissions.get(key) ?? { on: [], off: [] }
      const label = labels.get(String(g.permission_key)) ?? String(g.permission_key)
      if (g.effect === 'deny') entry.off.push(label)
      else if (g.effect === 'allow')
        entry.on.push(
          ends == null ? label : `${label} (until ${new Date(ends).toISOString().slice(0, 10)})`
        )
      x.permissions.set(key, entry)
    }
  })
  for (const e of x.permissions.values()) {
    e.on.sort((a, b) => a.localeCompare(b))
    e.off.sort((a, b) => a.localeCompare(b))
  }
}

/** Newest real sign-in per person; a View-as start is the administrator's, never the person's. */
async function loadSignins(ids: string[], x: UserExportExtras) {
  await eachChunk(ids, async (chunk) => {
    const found = (await whereInList(
      db('nivaro_login_events')
        .whereNot('method', 'masquerade')
        .select('user')
        .max({ last: 'created_at' })
        .groupBy('user'),
      'user',
      chunk
    )) as Array<{ user: unknown; last: unknown }>
    for (const s of found) {
      if (s.last == null) continue
      const d = s.last instanceof Date ? s.last : new Date(String(s.last))
      if (!Number.isNaN(d.getTime())) x.signins.set(lower(s.user), d)
    }
  })
}

/** The partner organisation of each person (partner workspaces, migration 603): its name, with
 *  "organisation admin" and any state other than active in brackets. */
async function loadPartners(ids: string[], x: UserExportExtras) {
  await eachChunk(ids, async (chunk) => {
    const found = (await whereInList(
      db('nivaro_partner_members as m')
        .join('nivaro_partner_orgs as o', 'm.org_id', 'o.id')
        .select(
          'm.user_id as user_id',
          'm.is_org_admin as is_org_admin',
          'm.status as status',
          'o.name as org_name',
          'o.status as org_status'
        ),
      'm.user_id',
      chunk
    )) as Array<Record<string, unknown>>
    for (const m of found) {
      const notes: string[] = []
      if (m.is_org_admin === true || m.is_org_admin === 1 || m.is_org_admin === '1')
        notes.push('organisation admin')
      if (m.status !== 'active') notes.push(String(m.status ?? 'unknown'))
      if (m.org_status !== 'active') notes.push(`organisation ${String(m.org_status ?? 'unknown')}`)
      const name = String(m.org_name ?? '')
      x.partners.set(lower(m.user_id), notes.length ? `${name} (${notes.join(', ')})` : name)
    }
  })
}

/** The `nivaro_users` columns a set of picked columns reads (id always). */
export function exportSourceColumns(cols: UserExportColumn[]): string[] {
  return [...new Set(['id', ...cols.flatMap((c) => c.cols)])]
}

export interface UserExportOptions extends Omit<UsersListFilters, 'directory'> {
  columns: UserExportColumn[]
  sort?: string
  /** Stop after this many rows (the export file limit); Infinity = every row. */
  maxRows?: number
}

export interface UserExportResult {
  csv: string
  rows: number
  truncated: boolean
}

function orderExport(qb: Knex.QueryBuilder, sort: string | undefined) {
  const col = sort ? (sort.startsWith('-') ? sort.slice(1) : sort) : ''
  if (col && isSortableUserCol(col)) {
    orderByNullsLikeMssql(db, qb, col, sort?.startsWith('-') ? 'desc' : 'asc')
  } else {
    orderByNullsLikeMssql(db, qb, 'last_name', 'asc')
    orderByNullsLikeMssql(db, qb, 'first_name', 'asc')
  }
  // A unique last key keeps OFFSET paging stable: no person twice, nobody skipped.
  qb.orderBy('id', 'asc')
}

/** The tables each optional extra reads (roles and people read tables every install has). */
const EXTRA_TABLES: ReadonlyArray<readonly [UserExportExtra, readonly string[]]> = [
  ['teams', ['nivaro_user_groups', 'nivaro_user_group_members']],
  ['permissions', ['nivaro_permissions', 'nivaro_permission_grants']],
  ['signins', ['nivaro_login_events']],
  ['partners', ['nivaro_partner_members', 'nivaro_partner_orgs']]
]

/** hasTable that THROWS on a failed check (never "missing" because the database was busy). */
async function allTablesExist(tables: readonly string[]): Promise<boolean> {
  for (const t of tables) if (!(await db.schema.hasTable(t))) return false
  return true
}

/** The whole file: BOM, header row of labels, one CRLF line per person. */
export async function buildUserExport(opts: UserExportOptions): Promise<UserExportResult> {
  const { columns, sort, maxRows = Number.POSITIVE_INFINITY } = opts
  const filters: UsersListFilters = {
    search: opts.search,
    filter: opts.filter,
    includeSuspended: opts.includeSuspended,
    hiddenOnly: opts.hiddenOnly,
    peopleOnly: opts.peopleOnly
  }
  const select = exportSourceColumns(columns)
  const needs = new Set<UserExportExtra>(
    columns.map((c) => c.extra).filter((e): e is UserExportExtra => !!e)
  )
  // An extra whose table this database does not have (an older install) leaves its columns
  // blank; any other failure (a lock timeout, a dropped connection) fails the export, so a file
  // never claims to be complete with columns quietly left empty.
  for (const [extra, tables] of EXTRA_TABLES)
    if (needs.has(extra) && !(await allTablesExist(tables))) needs.delete(extra)
  const x = emptyExtras()
  if (needs.has('roles')) await loadRoles(x)

  let out = `\ufeff${exportCsvLine(columns.map((c) => c.label))}`
  // `rows` is the offset: every page starts right after the last row written.
  let rows = 0
  let truncated = false
  for (;;) {
    const room = maxRows - rows
    if (room <= 0) {
      // One probe row just past what was written says whether the limit cut anything.
      const probe = db('nivaro_users').select('id')
      applyUsersListFilters(probe, filters)
      orderExport(probe, sort)
      truncated = ((await probe.limit(1).offset(rows)) as unknown[]).length > 0
      break
    }
    const take = Math.min(USER_EXPORT_PAGE, room)
    const q = db('nivaro_users').select(select)
    applyUsersListFilters(q, filters)
    orderExport(q, sort)
    const page = (await q.limit(take).offset(rows)) as UserExportRow[]
    if (page.length === 0) break
    const ids = page.map((r) => lower(r.id))
    if (needs.has('people')) await loadPeople(page, x)
    if (needs.has('teams')) await loadTeams(ids, x)
    if (needs.has('permissions')) await loadPermissions(ids, x)
    if (needs.has('signins')) await loadSignins(ids, x)
    if (needs.has('partners')) await loadPartners(ids, x)
    for (const r of page) out += exportCsvLine(columns.map((c) => c.read(r, x)))
    rows += page.length
    // Per-person extras of this page are done with; managers/delegates and roles repeat.
    x.teams.clear()
    x.permissions.clear()
    x.signins.clear()
    x.partners.clear()
    if (page.length < take) break
  }
  return { csv: out, rows, truncated }
}

/** Every key, for tests and docs. */
export const USER_EXPORT_KEYS: readonly string[] = USER_EXPORT_COLUMNS.map((c) => c.key)
