import type { FastifyRequest } from 'fastify'
import type { User } from '../../types.js'
import type { PartnerWall } from './types.js'

/**
 * The partner wall: who is a partner caller, and what they may see. A placeholder until the wall
 * lands: every caller is refused (`deny`), so no partner route answers anything yet.
 */
export async function partnerWallOf(
  _user: Pick<User, 'id'> | null | undefined,
  _req?: FastifyRequest
): Promise<PartnerWall> {
  return { kind: 'deny' }
}
