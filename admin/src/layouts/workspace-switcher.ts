/**
 * The workspace switcher's two lists. Staff switch only to internal workspaces; a partner
 * workspace (kind 'partner') is never worked in — the API refuses a switch to it — so the
 * switcher offers it as a link to its configuration page instead.
 */
export type SwitcherWorkspace = { id: string; kind?: string | null }

export function splitSwitcherWorkspaces<T extends SwitcherWorkspace>(
  list: readonly T[]
): { work: T[]; partner: T[] } {
  const work: T[] = []
  const partner: T[] = []
  for (const w of list) (w.kind === 'partner' ? partner : work).push(w)
  return { work, partner }
}

/** Where a partner workspace's entry in the switcher leads. */
export const partnerWorkspacePath = (id: string) =>
  `/workspaces/${encodeURIComponent(id)}/partner/hosts`
