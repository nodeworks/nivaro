/**
 * The history row an administrator's forced move writes (services/pipeline-move-state.ts):
 * `transition` null and this comment prefix. The one definition both the writer and every
 * reader use — services/resubmission-diff.ts reads it as "not a send back".
 */
export const ADMIN_MOVE_PREFIX = 'Moved by an administrator: '

export function adminMoveComment(reason: string): string {
  return `${ADMIN_MOVE_PREFIX}${reason}`
}

/** True for the history row of a move an administrator forced. A row that names a transition
 *  never is (a person's own comment may start with the same words). */
export function isAdminMoveRow(row: { transition?: unknown; comment?: unknown }): boolean {
  if (row.transition != null && row.transition !== '') return false
  return String(row.comment ?? '').startsWith(ADMIN_MOVE_PREFIX)
}
