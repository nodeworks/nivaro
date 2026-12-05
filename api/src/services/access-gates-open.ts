import type { AccessGates } from './record-access.js'

/**
 * Whether NOTHING narrows what this person sees of the collection: every row passes (a bypass,
 * or permitted with no strict scope, no row filter, no routed scope and no partner wall). The ONE
 * test every caller uses instead of reading the gate fields — a partner caller is always narrowed
 * (partner-gates.guard.test.ts fails on a caller that tests rowFilter + scopes itself).
 *
 * Kept apart from record-access.ts (which re-exports it) so a caller's tests that replace
 * record-access with a stub still run the real rule.
 */
export function gatesUnrestricted(
  g: Pick<AccessGates, 'bypass' | 'permitted' | 'strict' | 'rowFilter' | 'scopes' | 'partner'>
): boolean {
  return (
    !!g.bypass ||
    (!!g.permitted && !g.strict && !g.rowFilter && (g.scopes?.length ?? 0) === 0 && !g.partner)
  )
}
