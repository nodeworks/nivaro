/**
 * True when a database refused a DELETE (or an update of a key) because another row still points
 * at the row through a foreign key — on every database Nivaro runs on:
 *
 *   SQL Server  547 (the statement conflicted with a REFERENCE / FOREIGN KEY constraint) — on the
 *               error, on its tedious `originalError(.info)`, or on one of an AggregateError's
 *               `errors[]`
 *   Postgres    SQLSTATE 23503 (foreign_key_violation)
 *   MySQL / MariaDB  errno 1451 (ER_ROW_IS_REFERENCED_2) / 1217 (ER_ROW_IS_REFERENCED)
 *   SQLite      SQLITE_CONSTRAINT_FOREIGNKEY (better-sqlite3 `code`)
 *
 * No imports: safe for any module, tests included. (Twin of unique-violation.ts.)
 */
export function isForeignKeyViolation(err: unknown): boolean {
  return check(err, 0)
}

function check(err: unknown, depth: number): boolean {
  if (!err || typeof err !== 'object' || depth > 3) return false
  const e = err as {
    number?: unknown
    code?: unknown
    errno?: unknown
    errors?: unknown
    originalError?: { number?: unknown; info?: { number?: unknown } }
    cause?: unknown
  }
  const n = e.number ?? e.originalError?.info?.number ?? e.originalError?.number
  if (n === 547) return true
  if (e.code === '23503') return true
  if (e.code === 'ER_ROW_IS_REFERENCED_2' || e.code === 'ER_ROW_IS_REFERENCED') return true
  if (e.errno === 1451 || e.errno === 1217) return true
  if (e.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') return true
  if (Array.isArray(e.errors) && e.errors.some((x) => check(x, depth + 1))) return true
  return e.cause != null && check(e.cause, depth + 1)
}
