import { db } from '../db/index.js'

/**
 * Whether a junction already holds this exact (parent, related) pair.
 *
 * Writers that add links one row at a time (create_record actions, the M2M
 * mirror rules, alias writes) read the existing set once and then insert —
 * two of them on one record at the same time each added the same links
 * (project 8210 got every region twice, prod 2026-12-01). Each insert asks
 * again right before it writes.
 */
export async function linkExists(
  junction: string,
  parentFk: string,
  parentId: unknown,
  relatedFk: string,
  relatedId: unknown
): Promise<boolean> {
  const hit = await db(junction)
    .where({ [parentFk]: parentId as never, [relatedFk]: relatedId as never })
    .first('id')
  return hit != null
}
