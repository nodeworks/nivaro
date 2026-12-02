/**
 * People CSV export (administrators): GET /api/users/export/columns + GET /api/users/export.
 *
 * The file holds the rows the Users list shows for the same query (search, filter[...] /
 * filter=<JSON>, include_suspended, hidden=only, people=1 — read exactly as GET /api/users reads
 * them) and the columns the administrator picked, in their order. Every export writes one
 * `users-export` activity entry (columns, row count, filters): a people list leaving the app is
 * auditable.
 */
import type { FastifyInstance } from 'fastify'
import { readUsersFilter, UsersFilterError } from '../lib/users-filter.js'
import { requireAdmin } from '../middleware/authenticate.js'
import { logActivity } from '../services/activity.js'
import { inMemoryExportRows, readExportLimit } from '../services/export-limits.js'
import {
  buildUserExport,
  parseExportColumns,
  UserExportError,
  userExportFileName
} from '../services/user-export.js'
import { describeUserExportColumns } from '../services/user-export-columns.js'
import { FILTERABLE_USER_COLS } from '../services/users.js'

interface ExportQuery {
  columns?: string | string[]
  search?: string
  sort?: string
  include_suspended?: string
  hidden?: string
  people?: string
}

const truthy = (v: unknown) => v === 'true' || v === '1'

export async function usersExportRoutes(app: FastifyInstance) {
  app.get('/export/columns', { preHandler: requireAdmin }, async () => ({
    data: describeUserExportColumns()
  }))

  app.get('/export', { preHandler: requireAdmin, compress: false }, async (req, reply) => {
    const q = req.query as ExportQuery
    let columns: ReturnType<typeof parseExportColumns>
    let filter: Record<string, unknown> = {}
    try {
      columns = parseExportColumns(q.columns)
      filter = readUsersFilter(req.query as Record<string, unknown>, FILTERABLE_USER_COLS) ?? {}
    } catch (err) {
      if (err instanceof UserExportError || err instanceof UsersFilterError)
        return reply.code(400).send({ error: err.message, code: err.code })
      throw err
    }
    const search = typeof q.search === 'string' && q.search.trim() ? q.search : undefined
    const includeSuspended = q.include_suspended === 'true'
    const hiddenOnly = q.hidden === 'only'
    const peopleOnly = truthy(q.people)
    // The file is built in this process's memory and sent in one response: the in-memory
    // limit (request_rows, or file_rows when smaller) applies, not the streamed file limit.
    await readExportLimit('request_rows')
    const maxRows = inMemoryExportRows()
    const result = await buildUserExport({
      columns,
      search,
      sort: typeof q.sort === 'string' ? q.sort : undefined,
      filter,
      includeSuspended,
      hiddenOnly,
      peopleOnly,
      maxRows
    })
    await logActivity({
      action: 'users-export',
      user: req.user?.id,
      collection: 'nivaro_users',
      comment: JSON.stringify({
        columns: columns.map((c) => c.key),
        rows: result.rows,
        truncated: result.truncated || undefined,
        filters: {
          ...(search ? { search: search.slice(0, 200) } : {}),
          ...(Object.keys(filter).length ? { filter } : {}),
          include_suspended: includeSuspended,
          hidden: hiddenOnly ? 'only' : undefined,
          people: peopleOnly
        }
      }).slice(0, 4000),
      req
    })
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${userExportFileName()}"`)
      .header('cache-control', 'no-store')
      .header('x-export-rows', String(result.rows))
      .header('x-export-truncated', result.truncated ? '1' : '0')
      .send(result.csv)
  })
}
