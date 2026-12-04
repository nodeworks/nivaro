import type { PartnerCaller } from './types.js'

/**
 * Partner membership: the core partner account check and the caller lookup. A placeholder until
 * membership lands: nothing is registered and nobody is a partner caller.
 */

/** Registers the core partner account check and lister (boot, server.ts). */
export function registerCorePartnerAccounts(): void {}

/** The partner caller behind `userId`; null = not an active member of an active organisation. */
export async function partnerCallerOf(_userId: string): Promise<PartnerCaller | null> {
  return null
}
